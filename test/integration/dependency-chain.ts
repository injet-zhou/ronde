// Run concurrent real Codex processes at the same time. The only model server is
// our local provider and GitHub traffic stays on a private Unix socket.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lab } from "../fixture.ts";
import { offlineCodex } from "./provider.ts";
import { offlineGitHub } from "./offline-github.ts";
import type { metrics } from "../../src/metrics.ts";

const width = Number(process.argv[2] ?? 2);
assert.ok(
  Number.isSafeInteger(width) && width >= 2 && width <= 10,
  "Expected 2 to 10 simultaneous implementations",
);
const moreThemes = Array.from({ length: width - 2 }, (_, i) => {
  const number = 10 + i;
  const path = "theme-" + number + ".css";
  const rule = "--link-color: #28" + number + "45";
  return {
    number,
    path,
    depends: [],
    title: "Add theme " + number,
    body: "Set " + rule + " in " + path + ".",
    edit: "printf '%s\\n' ':root { " + rule + "; }' > " + path,
    probe: "cat " + path,
    expected: rule,
  };
});
const work = [
  {
    number: 7,
    depends: [],
    title: "Add a sample catalog",
    body: "Provide tea and coffee, with tea in stock and coffee sold out.",
    path: "products.json",
    edit: `printf '%s\\n' '[{"id":"tea","stock":2},{"id":"coffee","stock":0}]' > products.json`,
    probe: `node -e 'console.log(require("./products.json").map(p=>p.id+"="+p.stock).join("|"))'`,
    expected: "tea=2|coffee=0",
  },
  {
    number: 8,
    title: "List available products",
    body: "Read products.json. Print only the IDs of in-stock products.",
    path: "available.mjs",
    depends: [7],
    edit: `printf '%s\\n' 'import { readFileSync } from "node:fs";' 'const catalog=JSON.parse(readFileSync("products.json","utf8"));' 'console.log(catalog.filter(p=>p.stock>0).map(p=>p.id).join(","));' > available.mjs`,
    probe: "node available.mjs",
    expected: "tea",
  },
  {
    number: 9,
    depends: [],
    title: "Add a link color variable",
    body: "Set --link-color to #286545 in theme.css.",
    path: "theme.css",
    edit: `printf '%s\\n' ':root { --link-color: #286545; }' > theme.css`,
    probe: "cat theme.css",
    expected: "--link-color: #286545",
  },
  ...moreThemes,
];

const peers = work.slice(2).map(({ number }) => number);
const statuses = (a: string, b: string, c: string) => [a, b, ...peers.map(() => c)];

test("installed Codex and gh overlap A and C, hold B through a close and start B only on A's merged base", async (t) => {
  const f = lab(t, [], {
    forge: "github",
    ...(width === 10 ? {} : { maxWorkers: width }),
    remoteChecks: true,
  });
  assert.equal(f.readConfig().maxWorkers, width);
  mkdirSync(join(f.repo, "skills", "verify-shop"), { recursive: true });
  const skill = "skills/verify-shop/SKILL.md";
  writeFileSync(
    join(f.repo, skill),
    "Check the requested shop feature. Execute the corresponding probe and compare the output with the expected value.",
  );
  writeFileSync(
    join(f.repo, "check.mjs"),
    `
    import {existsSync,readFileSync} from "node:fs";
    import {execFileSync} from "node:child_process";
    import {strict as assert} from "node:assert";
    assert.equal(readFileSync("README.md","utf8").trim(),"initial");
    if(existsSync("products.json")) assert.deepEqual(JSON.parse(readFileSync("products.json","utf8")).map(p=>p.stock),[2,0]);
    if(existsSync("available.mjs")) assert.equal(execFileSync(process.execPath,["available.mjs"],{encoding:"utf8"}).trim(),"tea");
    if(existsSync("theme.css")) assert.match(readFileSync("theme.css","utf8"),/--link-color: #286545/);
    for(const [file,rule] of ${JSON.stringify(moreThemes.map((t) => [t.path, t.expected]))}){
      if(existsSync(file))assert.ok(readFileSync(file,"utf8").includes(rule));
    }
    console.log("shop checks passed");
  `,
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed shop checks");
  f.git("push", "-q", "origin", "main");
  const original = f.git("rev-parse", "HEAD");
  f.configure({
    agent: { driver: "codex", command: ["codex"] },
    verifySkill: skill,
    timeoutSeconds: 90,
    checks: [{ name: "shop", command: [process.execPath, "check.mjs"] }],
  });
  const arrived = new Set<number>();
  const overlap = Promise.withResolvers<void>();
  const sessions = new Map<number, string[]>();
  let expectedBase = original;
  let mergedA = false;
  const provider = await offlineCodex(t, f.root, async ({ request, body, reply, shell }) => {
    const item = work.find((w) => w.number === request.issue.number)!;
    assert.ok(item);
    const { number, depends, body: description, path, edit, probe, expected } = item;
    assert.deepEqual(request.dependencies, depends);
    assert.equal(request.original.body, description);
    assert.equal(request.base, expectedBase);
    assert.ok(number !== 8 || mergedA, "B ran before A was confirmed merged");
    const stage = request.stage;
    const output = body.input.filter(
      (message: { type: string }) => message.type === "function_call_output",
    );
    const transcript = JSON.stringify(output);
    if (!output.length) {
      const sequence = sessions.get(number) ?? [];
      sequence.push(stage);
      sessions.set(number, sequence);
      if (stage === "assess")
        return shell(number === 8 ? "cat README.md products.json" : "cat README.md");
      if (stage === "implement") {
        if (number !== 8) {
          assert.ok(!arrived.has(number));
          arrived.add(number);
          if (arrived.size === width) overlap.resolve();
          // With serial execution the first implementation cannot finish.
          const deadline = setTimeout(
            () =>
              overlap.reject(
                new Error("only " + arrived.size + " of " + width + " implementations overlapped"),
              ),
            45000,
          );
          try {
            await overlap.promise;
          } finally {
            clearTimeout(deadline);
          }
        }
        return shell(edit);
      }
      assert.ok(stage === "review" || stage === "verify");
      assert.ok(!JSON.stringify(body.input).includes("private implementation summary"));
      return shell(probe);
    }
    if (stage === "assess") {
      assert.match(transcript, /initial/);
      if (number === 8) assert.match(transcript, /coffee/);
      return reply({
        goalClear: true,
        changeClear: true,
        visual: false,
        suggestedDependencies: [],
        sources: [number === 8 ? "products.json" : "README.md"],
        draft: {
          goal: description,
          scope: [path],
          nonGoals: ["No changes to other features"],
          questions: [],
          acceptance: [{ criterion: description, method: probe }],
          preserve: [],
        },
      });
    }
    if (stage === "implement")
      return reply({ summary: "private implementation summary", gaps: [], needsRuleUpdate: false });
    assert.ok(transcript.includes(expected), transcript);
    const report = {
      status: "passed",
      summary: "Confirmed " + path,
      findings: [],
      risks: [],
      gaps: [],
    };
    if (stage === "review") {
      assert.equal(request.skill.name, "interrogate");
      assert.ok(request.diff.includes(path));
      if (peers.includes(number)) assert.ok(!request.diff.includes("products.json"));
      return reply({
        ...report,
        features: [],
        probes: [{ steps: probe, expected, actual: expected }],
      });
    }
    assert.equal(request.skill.name, "verify-shop");
    return reply({
      ...report,
      items: request.requirements.map(({ id }: { id: string }) => ({
        id,
        status: "passed",
        method: probe,
        observed: expected,
        evidence: expected,
      })),
    });
  });
  const server = await offlineGitHub(t, f, work, provider, 180000);
  const { json, rows } = server;
  server.check("passed");
  const start = await json("run", "--report");
  assert.deepEqual(
    start.map((t) => t.status),
    statuses("ready", "waiting", "ready"),
    JSON.stringify(start.map((t) => [t.issue.number, t.status, t.message])),
  );
  assert.deepEqual(
    [...arrived].sort((a, b) => a - b),
    [7, ...peers],
  );
  assert.equal(sessions.has(8), false);
  assert.equal(existsSync(start[1]!.worktree), false);
  assert.equal(new Set(start.map((t) => t.worktree)).size, width + 1);
  for (const task of start.filter((t) => t.status === "ready")) {
    for (const item of work) {
      assert.equal(
        existsSync(join(task.worktree, item.path)),
        item.number === task.issue.number,
        item.path,
      );
    }
  }
  // Promotions independently check policy before and after the transition.
  // A later poll needs one fresh policy and a separate result for each PR.
  assert.deepEqual(server.queries, { required: 2 * width, statuses: 2 * width });
  for (const poll of [1, 2]) {
    const stable = await json("sync");
    assert.deepEqual(
      stable.map((t) => t.status),
      statuses("ready", "waiting", "ready"),
    );
    assert.deepEqual(server.queries, { required: 2 * width + poll, statuses: width * (2 + poll) });
  }
  // One PR's transient query error should not take down a healthy peer.
  const a = rows[0]!;
  server.interruptStatus(a.pr.id);
  const offline = await json("sync");
  assert.deepEqual(
    offline.map((t) => t.status),
    statuses("pending", "waiting", "ready"),
    offline[0]!.message,
  );
  assert.equal(offline[0]!.ci, undefined);
  assert.ok(a.pr.draft);
  assert.ok(rows.slice(2).every((row) => !row.pr.draft));
  const retry = await json("run");
  assert.deepEqual(
    retry.map((t) => t.status),
    statuses("ready", "waiting", "ready"),
  );
  assert.equal(retry[0]!.review?.dir, start[0]!.review?.dir);

  // The target branch rules are shared only within one poll, even on error.
  server.throttleRules();
  const limited = await json("sync");
  assert.deepEqual(
    limited.map((t) => t.status),
    statuses("pending", "waiting", "pending"),
    limited[0]!.message,
  );
  assert.ok(a.pr.draft && rows.slice(2).every((row) => row.pr.draft));
  const healthy = await json("run");
  assert.deepEqual(
    healthy.map((t) => t.status),
    statuses("ready", "waiting", "ready"),
  );
  for (const [i, task] of healthy.entries()) {
    assert.equal(task.verification?.dir, start[i]!.verification?.dir);
    assert.equal(task.repairs, 0);
  }
  a.issue.state = "CLOSED";
  const closed = await json("run");
  assert.deepEqual(
    closed.map((t) => t.status),
    statuses("paused", "waiting", "ready"),
  );
  assert.ok(a.pr.draft);
  assert.ok(!sessions.has(8));
  a.issue.state = "OPEN";
  const reopened = await json("run");
  assert.deepEqual(
    reopened.map((t) => t.status),
    statuses("ready", "waiting", "ready"),
  );
  assert.ok(!a.pr.draft);
  const merge = (...indices: number[]) => {
    for (const i of indices) {
      const row = rows[i]!;
      assert.equal(row.created, 1);
      assert.equal(row.pr.draft, false);
      f.git("merge", "--no-edit", row.branch);
    }
    f.git("push", "-q", "origin", "main");
    for (const i of indices) {
      const row = rows[i]!;
      row.issue.state = "CLOSED";
      row.pr.state = "closed";
      row.pr.merged_at = new Date().toISOString();
    }
  };
  merge(0);
  mergedA = true;
  expectedBase = a.pr.head.sha;
  assert.equal(f.git("rev-parse", "main"), expectedBase);
  const resumed = await json("run", "--report");
  assert.deepEqual(
    resumed.map((t) => t.status),
    statuses("done", "ready", "ready"),
    JSON.stringify(resumed.map((t) => [t.issue.number, t.message])),
  );
  for (const current of resumed.slice(1)) {
    assert.equal(current.base, expectedBase);
    assert.equal(current.checks?.base, expectedBase);
    assert.equal(current.review?.base, expectedBase);
    assert.equal(current.verification?.base, expectedBase);
  }
  for (let i = 2; i < resumed.length; i++) {
    assert.equal(resumed[i]!.pull?.number, start[i]!.pull?.number);
    assert.notEqual(resumed[i]!.review?.dir, start[i]!.review?.dir);
  }
  assert.equal(
    readFileSync(join(resumed[1]!.worktree, "products.json"), "utf8"),
    readFileSync(join(f.repo, "products.json"), "utf8"),
  );
  const once = ["assess", "implement", "review", "verify"];
  assert.deepEqual(sessions.get(7), once);
  assert.deepEqual(sessions.get(8), once);
  for (const n of peers) assert.deepEqual(sessions.get(n), [...once, "review", "verify"]);
  merge(...rows.slice(1).map((_, i) => i + 1));
  const all = await json("sync", "--report");
  for (const [i, task] of all.entries()) {
    assert.equal(task.status, "done", task.message);
    assert.equal(task.mergeWarning, undefined);
    assert.equal(task.pull?.number, 42 + i);
    assert.ok(task.pull?.body.includes("Closes #" + task.issue.number));
    assert.ok(task.pull?.body.includes("#### 验收证据"));
    assert.equal(task.tokens, sessions.get(task.issue.number)!.length * 2 * 29);
  }
  await json("record", "7", "--minutes", "4", "--baseline", "15", "--regression", "no");
  await json("record", "8", "--minutes", "3", "--baseline", "10", "--regression", "no");
  const trial = await json<ReturnType<typeof metrics>>("metrics");
  assert.equal(trial.merged, width + 1);
  assert.equal(trial.paired, 2);
  assert.equal(trial.observed, 2);
  assert.equal(trial.savedMinutes, 18);
  const expectedSessions = 8 + 6 * peers.length;
  assert.equal(trial.usage.tokens, expectedSessions * 2 * 29);
  assert.equal(provider.calls.length, expectedSessions * 2);
  t.diagnostic(
    [
      width + " concurrent implementations",
      trial.merged + " PRs",
      expectedSessions + " isolated sessions",
      provider.calls.length + " local responses",
      JSON.stringify(server.queries),
    ].join(" · "),
  );
  assert.equal(f.git("status", "--porcelain"), "");
});
