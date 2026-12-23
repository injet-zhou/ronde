// Exercise the shipped watcher against the gh CLI and the same private socket as
// the single-run integration test. Only the fixture changes the upstream state.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import type { Task } from "../../src/model.ts";
import { hydrateTaskRow } from "../../src/store.ts";
import { entrypoint, type lab } from "../fixture.ts";

export function watchOptions(argv: string[]) {
  const pos = argv.indexOf("--watch");
  if (pos === -1) return;
  const cycles = Number(argv[pos + 1] ?? 2);
  const seconds = Number(argv[pos + 2] ?? 1);
  assert.ok(Number.isSafeInteger(cycles) && cycles >= 1 && cycles <= 200);
  assert.ok(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 300);
  return { cycles, seconds };
}

type Upstream = {
  pauseOnce: () => void;
  check: (state: "waiting" | "passed") => void;
  label: (present: boolean) => void;
  pr: { body: string; draft: boolean; head: { sha: string } };
  changes: string[];
  errors: unknown[];
};

export async function hold(
  options: { cycles: number; seconds: number },
  f: ReturnType<typeof lab>,
  env: NodeJS.ProcessEnv,
  ready: Task,
  upstream: Upstream,
) {
  const { cycles, seconds } = options;
  const { pr, changes, errors } = upstream;
  f.configure({ pollSeconds: seconds });
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const view = db.prepare(
    "SELECT *, (SELECT count(*) FROM leases) AS active FROM tasks WHERE number=7",
  );
  const snapshot = () => {
    const row = view.get()!;
    return {
      task: hydrateTaskRow(
        db,
        String(row.repo),
        row as unknown as Parameters<typeof hydrateTaskRow>[2],
      ),
      active: row.active,
    };
  };
  const report = join(f.data, "reports", "overview.html");
  const log = join(f.root, "watch-errors.ndjson");
  const fd = openSync(log, "w", 0o600);
  const diagnostics = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const notes = "Notes kept by the PR author.";
  pr.body = notes + "\n\n" + pr.body;
  const initial = changes.length;
  upstream.check("waiting");
  upstream.pauseOnce();
  const child = spawn(
    process.execPath,
    [entrypoint, "run", "--active", "--watch", "--report", "--json"],
    {
      cwd: f.repo,
      env,
      stdio: ["ignore", "ignore", fd],
    },
  );
  closeSync(fd);
  const stopped = once(child, "exit");
  const until = async (label: string, done: () => boolean) => {
    const limit = Date.now() + seconds * 3000 + 30000;
    while (!done()) {
      if (errors.length) throw errors[0];
      if (child.exitCode !== null || child.signalCode || Date.now() > limit) {
        const { task } = snapshot();
        assert.fail(
          "waiting for " +
            label +
            " · " +
            task.status +
            " · " +
            task.message +
            " · " +
            diagnostics().slice(-3).join("\n"),
        );
      }
      await wait(Math.min(3000, seconds * 120));
    }
  };
  const expect = async (status: Task["status"]) => {
    await until(status, () => {
      const { task, active } = snapshot();
      return (
        !active &&
        task.status === status &&
        existsSync(report) &&
        readFileSync(report, "utf8").includes('data-status="' + status + '"') &&
        !readFileSync(report, "utf8").includes("远端同步未完成")
      );
    });
    const { task } = snapshot();
    assert.equal(task.pull?.number, ready.pull?.number);
    assert.equal(task.pull?.draft, status !== "ready");
    assert.equal(task.pull?.draft, pr.draft);
    assert.equal(task.head, ready.head);
    assert.equal(task.pull?.head, pr.head.sha);
    assert.equal(task.review?.dir, ready.review?.dir);
    assert.equal(task.verification?.dir, ready.verification?.dir);
    assert.equal(task.tokens, ready.tokens);
    assert.equal(task.repairs, 0);
    assert.equal(task.pending, undefined);
    assert.ok(pr.body.startsWith(notes));
    assert.equal(pr.body.includes("待人工合并"), status === "ready");
    if (status === "pending")
      assert.equal(task.ci?.items.find((i) => i.name === "external")?.bucket, "pending");
  };
  let outages = 1;
  try {
    for (let i = 0; i < cycles; i++) {
      if (i > 0) {
        if (i % 10 === 0) {
          upstream.pauseOnce();
          outages++;
        }
        upstream.check("waiting");
      }
      if (i % 10 === 0) {
        await until(
          "temporary API outage",
          () =>
            diagnostics().length === outages &&
            existsSync(report) &&
            readFileSync(report, "utf8").includes("远端同步未完成"),
        );
        const event = JSON.parse(diagnostics().at(-1)!);
        assert.equal(event.retrying, true);
        assert.match(event.error, /GitHub/);
        assert.equal(snapshot().task.status, "ready");
      }
      await expect("pending");
      upstream.check("passed");
      await expect("ready");
      upstream.label(false);
      await expect("paused");
      upstream.label(true);
      await expect("ready");
      assert.deepEqual(changes.slice(initial + i * 4), [
        "convertPullRequestToDraft",
        "markPullRequestReadyForReview",
        "convertPullRequestToDraft",
        "markPullRequestReadyForReview",
      ]);
      const rss =
        process.platform === "linux"
          ? readFileSync("/proc/" + child.pid + "/status", "utf8").match(/VmRSS:\s*(.*)/)?.[1]
          : "";
      console.log(
        new Date().toISOString() +
          " · gh cycle " +
          (i + 1) +
          "/" +
          cycles +
          " · " +
          (changes.length - initial) +
          " transitions · RSS " +
          rss,
      );
    }
  } finally {
    child.kill("SIGTERM");
    const [exit, signal] = await stopped;
    db.close();
    assert.equal(exit, 0, "watch stopped " + signal + " " + diagnostics().slice(-2));
  }
  assert.equal(diagnostics().length, outages);
  assert.deepEqual(errors, []);
}
