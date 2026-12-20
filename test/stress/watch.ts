// Long-running end-to-end exercise for the real watcher. The simulated
// repository owner controls labels, decisions and merges in a bare local Git repo.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import type { Task } from "../../src/model.ts";
import { review, verification } from "../actors.ts";
import { installPackage } from "../integration/install.ts";
import { lab, ticket, entrypoint, enableVerify } from "../fixture.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--installed");
const cycles = Number(args[0] ?? 3);
const seconds = Number(args[1] ?? 1);
const report = args[2] === "report";
const controllers = Number(args[3] ?? 1);
assert.ok(Number.isSafeInteger(controllers) && controllers >= 1 && controllers <= 4);
assert.ok(Number.isSafeInteger(cycles) && cycles >= 1 && cycles <= 100);
assert.ok(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 300);

function setJSON(path: string, value: unknown) {
  writeFileSync(path + ".next", JSON.stringify(value));
  renameSync(path + ".next", path);
}

test("watch handles repeated waves of decisions, repairs, label changes and independent merges", async (t) => {
  const checks = [
    {
      name: "items",
      command: [
        process.execPath,
        "-e",
        'const fs=require("node:fs");for(const p of fs.readdirSync(".").filter(p=>p.startsWith("part-")))if(fs.readFileSync(p,"utf8")!=="ready"){console.error(p,"does not work");process.exit(1)}',
      ],
    },
  ];
  const installed = process.argv.includes("--installed") ? installPackage(t) : undefined;
  const cli = installed?.bin ?? entrypoint;
  const f = lab(t, [], { pollSeconds: seconds, checks }, cli);
  if (installed) {
    Object.assign(f.env, { HOME: installed.env.HOME, TMPDIR: installed.env.TMPDIR });
    delete f.env.NODE_PATH;
    delete f.env.NODE_OPTIONS;
    t.diagnostic("Running the offline release with a fresh installation");
  }
  enableVerify(f);
  f.setup(
    `
    if(stage==="assess"&&issue.number%4===3)
      reply({...assessment,draft:{...draft,questions:["Keep the existing navigation?"]}});
    if(stage==="implement"){
      const first=issue.number%4===1&&!request.feedback;
      writeFileSync("part-"+issue.number,first?"needs repair":"ready");
      reply({summary:"Added part",gaps:[]});
    }
 ` +
      review +
      verification.replace('readFileSync("README.md"', 'readFileSync("part-"+issue.number'),
  );
  const err = join(f.root, "watch.err");
  const fd = openSync(err, "w");
  const watchers = Array.from({ length: controllers }, () =>
    spawn(process.execPath, [cli, "run", "--watch", "--active", ...(report ? ["--report"] : [])], {
      cwd: f.repo,
      env: f.env,
      stdio: ["ignore", "ignore", fd],
    }),
  );
  closeSync(fd);
  const closed = Promise.all(watchers.map((w) => once(w, "exit")));
  type View = Task & { running: boolean };
  const waitFor = async (start: number, expected: string[]) => {
    const timeout = Date.now() + seconds * 4000 + 25000;
    for (;;) {
      for (const watcher of watchers)
        assert.equal(watcher.exitCode, null, readFileSync(err, "utf8"));
      const snapshot = JSON.parse(f.cli("status", "--json")) as View[];
      const active = snapshot.filter((task) => task.issue.number >= start);
      const states = active.map((task) => (task.running ? "running" : task.status));
      if (states.join(",") === expected.join(",")) return active;
      if (states.includes("incomplete") || states.includes("manual") || Date.now() > timeout) {
        assert.fail(
          "expected " +
            expected.join(",") +
            " got " +
            JSON.stringify(
              active.map((task) => [task.issue.number, task.status, task.phase, task.message]),
            ) +
            " " +
            readFileSync(err, "utf8"),
        );
      }
      await wait(Math.min(15000, seconds * 250));
    }
  };
  const merge = (tasks: View[]) => {
    for (const task of tasks) f.git("merge", "--no-edit", task.branch);
    f.git("push", "-q", "origin", "main");
    for (const task of tasks)
      setJSON(join(f.forge, "pulls", task.issue.number + ".json"), {
        ...task.pull,
        state: "merged",
        mergedAt: new Date().toISOString(),
      });
  };
  try {
    for (let i = 0; i < cycles; i++) {
      const start = i * 4 + 1;
      const a = ticket(start);
      const b = ticket(start + 1, { dependencies: [start] });
      const c = ticket(start + 2);
      const d = ticket(start + 3);
      const issues = join(f.forge, "issues.json");
      setJSON(issues, [a, b, c, { ...d, labels: [] }]);
      const planned = await waitFor(start, ["ready", "waiting", "decision"]);
      assert.equal(planned[0]!.repairs, 1);
      assert.equal(planned[1]!.version, 0);
      assert.equal(planned[2]!.version, 1);
      f.cli("answer", String(c.number), "Keep navigation");
      setJSON(issues, [{ ...a, state: "closed" }, b, c, d]);
      const paused = await waitFor(start, ["paused", "waiting", "ready", "ready"]);
      assert.equal(paused[0]!.pull?.draft, true);
      assert.equal(paused[1]!.head, undefined);
      assert.equal(paused[2]!.version, 2);
      merge([paused[0]!]);
      const ready = await waitFor(start, ["done", "ready", "ready", "ready"]);
      for (const child of ready.slice(1)) {
        assert.equal(child.base, ready[0]!.head, child.message);
        assert.equal(child.base, child.review?.base);
        assert.equal(child.base, child.verification?.base);
        assert.equal(child.head, child.verification?.head);
        assert.equal(child.head, child.pull?.head);
        assert.equal(child.repairs, 0);
      }
      assert.notEqual(ready[2]!.review?.dir, paused[2]!.review?.dir);
      merge(ready.slice(1));
      const merged = await waitFor(start, ["done", "done", "done", "done"]);
      // This fixture deliberately merges A after its Issue was closed and the
      // PR returned to draft. The other three must retain their exact proof.
      assert.match(merged[0]!.mergeWarning ?? "", /未能确认/);
      for (const task of merged.slice(1)) {
        assert.equal(task.mergeWarning, undefined);
        assert.equal(task.pull?.state, "merged");
        assert.ok(task.pull?.body.includes("#### 验收证据"));
        assert.equal(task.head, task.pull?.head);
        assert.equal(task.head, task.verification?.head);
        assert.equal(task.base, task.verification?.base);
        assert.equal(task.version, task.verification?.version);
      }
      const requests = f.requests().filter((r) => r.issue.number >= start);
      assert.equal(requests.filter((r) => r.stage === "implement").length, 5);
      assert.equal(requests.filter((r) => r.stage === "assess").length, 4);
      assert.equal(requests.filter((r) => r.stage === "review").length, 6);
      assert.equal(requests.filter((r) => r.stage === "verify").length, 6);
      assert.equal(requests.length, 21);
      for (const task of merged) {
        const count = requests.filter((r) => r.issue.number === task.issue.number).length;
        assert.equal(task.unknownUsage, 0);
        assert.equal(task.tokens, count * 17);
      }
      assert.equal(f.git("status", "--porcelain"), "");
      const mem =
        process.platform === "linux"
          ? watchers
              .map(
                (w) =>
                  readFileSync("/proc/" + w.pid + "/status", "utf8").match(/VmRSS:\s*(.*)/)?.[1],
              )
              .join(" / ")
          : "";
      console.log(
        new Date().toISOString() +
          " · cycle " +
          (i + 1) +
          "/" +
          cycles +
          " · " +
          (start + 3) +
          " merged · RSS " +
          mem,
      );
    }
  } finally {
    for (const w of watchers) w.kill("SIGTERM");
    for (const [code] of await closed) assert.equal(code, 0, readFileSync(err, "utf8"));
  }
  const tasks = JSON.parse(f.cli("status", "--json")) as View[];
  assert.equal(tasks.length, cycles * 4);
  assert.equal(new Set(tasks.map((t) => t.pull?.number)).size, cycles * 4);
  assert.ok(tasks.every((t) => !t.running && !t.pending && t.status === "done"));
  const metrics = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(metrics.merged, cycles * 4);
  assert.equal(metrics.usage.tokens, f.requests().length * 17);
  assert.equal(metrics.usage.missingUsage, 0);
  const audit = JSON.parse(f.cli("audit", "--json"));
  assert.equal(audit.records, cycles * 12);
  assert.equal(audit.files, cycles * 76);
  assert.equal(audit.legacyReceipts, 0);
  assert.equal(audit.empty + audit.affected, 0);
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT count(*) AS count FROM leases").get()?.count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM versions").get()?.count, cycles * 5);
  } finally {
    db.close();
  }
  if (report) {
    const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
    assert.match(page, /没有未完成任务/);
    assert.match(page, new RegExp("已合并 <b>" + cycles * 4 + "</b>"));
  }
  assert.equal(readFileSync(err, "utf8"), "");
});
