import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { green, review, verification, worker, visual } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

const checks = [
  {
    name: "accept",
    command: [process.execPath, "-e", "console.error('missing widget'); process.exit(1)"],
  },
];

test("failed command output goes back to the worker and two failed repairs stop automatically", (t) => {
  const f = lab(t, [ticket(1)], { checks });
  f.setup(worker);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual", task.message);
  assert.equal(task.repairs, 2);
  assert.match(task.message, /missing widget/);
  const runs = f.requests().filter((req) => req.stage === "implement");
  assert.equal(runs.length, 3);
  assert.equal(runs[1]!.feedback.checks[0].command[0], process.execPath);
  assert.match(runs[1]!.feedback.checks[0].output, /missing widget/);
  const last = task.checks.items[0];
  assert.equal(last.code, 1);
  assert.match(readFileSync(join(last.dir, "stderr.log"), "utf8"), /missing widget/);
  assert.equal(f.git("rev-list", "--count", "main.." + task.branch), "3");
  assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "initial\n");
  f.cli("run");
  assert.equal(f.requests().length, 4);
});

test("without an acceptance skill a checked and independently reviewed patch records a skip without inventing evidence", (t) => {
  const f = lab(t, [ticket(5)], { checks: green });
  f.setup(worker + review);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.phase, "gate", task.message);
  assert.equal(task.status, "ready", task.message);
  assert.deepEqual(task.verification, {
    status: "skipped",
    reason: "no-skill",
    head: task.head,
    base: task.base,
    version: task.version,
  });
  assert.equal(task.repairs, 0);
  assert.equal(task.pull.draft, false);
  assert.match(
    task.pull.body,
    /仓库检查[\s\S]*独立审查[\s\S]*Inspect duplicate[\s\S]*已跳过独立验收/,
  );
  assert.doesNotMatch(task.pull.body, /验收证据|验收通过/);
  assert.match(f.cli("show", "5"), /已跳过独立验收/);
  const report = JSON.parse(f.cli("report", "--json"));
  assert.match(readFileSync(report.path, "utf8"), /已跳过独立验收/);
  const audit = JSON.parse(f.cli("audit", "5", "--json"));
  assert.equal(audit.records, 2);
  assert.equal(audit.tasks[0].verificationSkipped, true);
  assert.match(f.cli("audit", "5"), /已跳过独立验收/);
  assert.equal(task.checks.status, "passed");
  assert.equal(task.review.status, "passed");
  assert.deepEqual(task.review.risks, ["Large file not profiled"]);
  assert.equal(task.review.head, task.head);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", task.branch), task.head);
  const reqs = f.requests();
  assert.deepEqual(
    reqs.map((r) => r.stage),
    ["assess", "implement", "review"],
  );
  const reviewer = reqs.find((r) => r.stage === "review")!;
  assert.notEqual(reviewer.pid, reqs.find((r) => r.stage === "implement")!.pid);
  assert.equal(reviewer.skill.name, "interrogate");
  assert.equal(reviewer.original.body, "Update item 5");
  assert.match(reviewer.diff, /\+item 5/);
  assert.ok(!JSON.stringify(reviewer).includes("Updated README"));
  f.cli("sync");
  assert.equal(JSON.parse(f.cli("show", "5", "--json")).status, "ready");
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  db.exec("UPDATE tasks SET document=json_set(document, '$.verification.version', 99)");
  db.close();
  assert.match(f.invoke("audit", "5").stdout, /跳过记录与任务不符/);
});

test("retry resumes a pre-upgrade no-skill pause at the gate and a new skill policy revokes that skip", (t) => {
  const f = lab(t, [ticket(22)], { checks: green, verifySkill: undefined });
  f.setup(worker + review);
  const [a] = JSON.parse(f.cli("run", "--json"));
  assert.equal(a.status, "ready", a.message);
  // Reconstruct the old controller's state after review, before any verify dispatch.
  const draft = { ...a.pull, draft: true, body: "" };
  writeFileSync(join(f.forge, "pulls", "22.json"), JSON.stringify(draft));
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  db.prepare("UPDATE tasks SET document=? WHERE number=22").run(
    JSON.stringify({
      ...a,
      status: "incomplete",
      phase: "verify",
      message: "缺少仓库验收 Skill，请配置 verifySkill",
      verification: undefined,
      ci: undefined,
      pull: draft,
      running: undefined,
    }),
  );
  db.close();
  f.cli("retry", "22", "--revision", String(a.revision));
  const queued = JSON.parse(f.cli("show", "22", "--json"));
  assert.equal(queued.phase, "gate");
  assert.equal(queued.status, "queued");
  assert.equal(queued.verification.status, "skipped");
  assert.equal(queued.pull.draft, true);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, draft.number);
  assert.equal(ready.review.dir, a.review.dir);
  assert.equal(ready.checks.items[0].dir, a.checks.items[0].dir);
  assert.equal(f.requests().length, 3);
  f.configure({ verifySkill: "skills/verify-explicit/SKILL.md" });
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.match(blocked.message, /verify-explicit/);
  assert.equal(blocked.pull.draft, true);
  assert.equal(blocked.verification, undefined);
  assert.equal(f.requests().filter((r) => r.stage === "review").length, 2);
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 0);
});

test("readiness requires evidence for original, acceptance and preservation from a fresh verification session", (t) => {
  const f = lab(t, [ticket(8)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.pull.draft, false);
  assert.match(task.pull.body, /待人工合并/);
  assert.match(task.pull.body, /cat README.md/);
  assert.equal(task.verification.head, task.head);
  assert.equal(task.verification.version, task.version);
  assert.equal(task.verification.base, task.base);
  assert.deepEqual(
    task.verification.items.map((i: { id: string }) => i.id),
    ["I0", "A1", "P1"],
  );
  const sessions = f.requests();
  assert.equal(sessions.at(-1)!.skill.name, "verify-readme");
  assert.equal(new Set(sessions.map((r) => r.pid)).size, 4);
  assert.ok(!JSON.stringify(sessions.at(-1)).includes("Updated README"));
  assert.ok(!JSON.stringify(sessions.at(-1)).includes("Checked original and diff"));
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", "main"), task.base);
});

test("missing acceptance evidence pauses without a repair and retry only repeats verification", (t) => {
  const f = lab(t, [ticket(9)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      verification.replace("request.requirements.map", "request.requirements.slice(0,2).map"),
  );
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete");
  assert.match(paused.message, /P1/);
  assert.equal(paused.repairs, 0);
  f.setup(worker + review + verification);
  f.cli("retry", "9");
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.pull.number, paused.pull.number);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify", "verify"],
  );
});

function externalCommit(f: ReturnType<typeof lab>, branch: string) {
  const clone = join(f.root, "human");
  f.git("clone", "-q", "-b", branch, f.remote, clone);
  appendFileSync(join(clone, "README.md"), "from human\n");
  execFileSync(
    "git",
    [
      "-C",
      clone,
      "-c",
      "user.name=Dev",
      "-c",
      "user.email=human@local",
      "commit",
      "-qam",
      "external",
    ],
    { env: f.env, stdio: "ignore" },
  );
  f.git("-C", clone, "push", "-q", "origin", branch);
  return f.git("-C", clone, "rev-parse", "HEAD");
}
test("a remote commit withdraws readiness and forces checks and independent reports on the new head", (t) => {
  const f = lab(t, [ticket(4)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready");
  const head = externalCommit(f, first.branch);
  const [queued] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(queued.status, "queued", queued.message);
  assert.equal(queued.pull.draft, true);
  assert.doesNotMatch(queued.pull.body, /待人工合并/);
  assert.ok(!queued.review && !queued.verification && !queued.checks);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.pull.number, first.pull.number);
  assert.equal(task.head, head);
  assert.equal(task.review.head, head);
  assert.notEqual(task.checks.items[0].dir, first.checks.items[0].dir);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify", "review", "verify"],
  );
});

test("A and C progress concurrently, B starts at the merged baseline, and C revalidates after the base change", (t) => {
  const f = lab(t, [ticket(1), ticket(2, { dependencies: [1] }), ticket(3)], {
    checks: green,
    maxWorkers: 2,
  });
  enableVerify(f);
  f.setup(
    `
    if(stage==="implement"){
      if(issue.number!==2){
        const started=Date.now();
        writeFileSync(trace+"-ready-"+issue.number,"");
        while(!existsSync(trace+"-ready-"+(issue.number===1?3:1))){
          if(Date.now()-started>3000)throw Error("no concurrent worker");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
        }
      }
      writeFileSync("item-"+issue.number,"done");
      reply({summary:"added item",gaps:[]});
    }
  ` +
      review +
      verification,
  );
  const [a, b, c] = JSON.parse(f.cli("run", "--json"));
  assert.equal(a.status, "ready", a.message);
  assert.equal(c.status, "ready", c.message);
  assert.equal(b.status, "waiting");
  assert.equal(f.requests().filter((r) => r.issue.number === 2).length, 0);
  assert.notEqual(a.worktree, c.worktree);
  f.git("merge", "--ff-only", a.branch);
  f.git("push", "-q", "origin", "main");
  f.update([ticket(1, { state: "closed" }), ticket(2, { dependencies: [1] }), ticket(3)]);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...a.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const [done, downstream, independent] = JSON.parse(f.cli("run", "--json"));
  assert.equal(done.status, "done", done.message);
  assert.equal(downstream.status, "ready", downstream.message);
  assert.equal(downstream.base, a.head);
  assert.equal(f.git("show", downstream.branch + ":item-1"), "done");
  assert.equal(independent.status, "ready", independent.message);
  assert.equal(independent.verification.base, a.head);
  assert.notEqual(independent.review.dir, c.review.dir);
});

test("trial metrics count only merged tasks, preserve unknowns and estimate time savings using paired observations", (t) => {
  const f = lab(t, [ticket(18)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [a] = JSON.parse(f.cli("run", "--json"));
  assert.equal(JSON.parse(f.cli("metrics", "--json")).merged, 0);
  const mergedAt = new Date(Date.parse(a.createdAt) + 90 * 60 * 1000).toISOString();
  writeFileSync(
    join(f.forge, "pulls", "18.json"),
    JSON.stringify({ ...a.pull, state: "merged", mergedAt }),
  );
  f.cli("sync");
  const first = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(first.tasks[0].humanMinutes, null);
  assert.equal(first.tasks[0].regression, "unknown");
  assert.equal(first.tasks[0].elapsedMinutes, 90);
  assert.equal(first.savedMinutes, null);
  assert.equal(first.tasks[0].tokens, 68);
  assert.notEqual(f.invoke("record", "18", "--minutes", "-4").status, 0);
  f.cli(
    "record",
    "18",
    "--minutes",
    "6.5",
    "--baseline",
    "30",
    "--regression",
    "no",
    "--note",
    "checked release",
  );
  const metrics = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(metrics.merged, 1);
  assert.equal(metrics.tasks[0].humanMinutes, 6.5);
  assert.equal(metrics.tasks[0].regression, "no");
  assert.equal(metrics.savedMinutes, 23.5);
  assert.equal(metrics.paired, 1);
  assert.equal(metrics.regressions, 0);
  assert.equal(metrics.observed, 1);
});

test("edits to the live Issue during review retract the old brief before acceptance", (t) => {
  const f = lab(t, [ticket(12)], { checks: green });
  enableVerify(f);
  const next = ticket(12, { body: "new version requires a second item" });
  const edit = `
    if(stage==="review"&&issue.body!==${JSON.stringify(next.body)})
      writeFileSync(${JSON.stringify(join(f.forge, "issues.json"))},JSON.stringify([${JSON.stringify(next)}]));
  `;
  f.setup(worker + edit + review + verification);
  const [stale] = JSON.parse(f.cli("run", "--json"));
  assert.notEqual(stale.status, "ready");
  assert.equal(stale.pull.draft, true);
  assert.ok(!stale.review);
  assert.ok(!f.requests().some((r) => r.stage === "verify"));
  const [updated] = JSON.parse(f.cli("run", "--json"));
  assert.equal(updated.status, "ready", updated.message);
  assert.equal(updated.version, 2);
  assert.equal(updated.spec.original.body, ticket(12).body);
  assert.equal(updated.spec.issue.body, next.body);
  assert.equal(updated.pull.number, stale.pull.number);
});

test("removing the label pauses delivery and withdrawing then restoring consent does not skip a decision", (t) => {
  const f = lab(t, [ticket(24)], { checks: green });
  enableVerify(f);
  f.setup(
    `if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Confirm theme?"]}});` +
      worker +
      review +
      verification,
  );
  f.cli("run");
  f.update([ticket(24, { labels: [] })]);
  const [removed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(removed.status, "paused");
  assert.equal(f.requests().length, 1);
  f.update([ticket(24)]);
  const [decision] = JSON.parse(f.cli("run", "--json"));
  assert.equal(decision.status, "decision");
  assert.match(decision.message, /theme/);
  f.cli("answer", "24", "theme ok");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  f.update([ticket(24, { state: "closed" })]);
  const [closed] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(closed.status, "paused");
  assert.equal(closed.pull.draft, true);
});

test("a confirmed counterexample is repaired on the original PR with a new check and clean review", (t) => {
  const f = lab(t, [ticket(19)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      `
    if(stage==="review" && !existsSync(trace+".failed")){
      writeFileSync(trace+".failed","");
      reply({status:"failed",summary:"Missing second item",findings:[{steps:"Count rows",expected:"two",actual:"one"}],
        gaps:[],risks:[],features:[],probes:[]});
    }
  ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.repairs, 1);
  assert.equal(task.checks.head, task.review.head);
  assert.equal(task.checks.head, task.verification.head);
  assert.equal(task.pull.head, task.head);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "implement", "review", "verify"],
  );
  assert.equal(f.requests()[3]!.feedback.findings[0].expected, "two");
});
test("failed review without reproducible details is incomplete and never triggers a speculative edit", (t) => {
  const f = lab(t, [ticket(20)], { checks: green });
  f.setup(worker + review.replace('status:"passed"', 'status:"failed"'));
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete");
  assert.equal(task.repairs, 0);
  assert.equal(task.review.status, "incomplete");
  assert.match(task.message, /可复现/);
});

test("a defect reported against a superseded issue does not spend the new task's repair budget", (t) => {
  const f = lab(t, [ticket(21)], { checks: green });
  f.setup(
    worker +
      `
    if(stage==="review"){
      writeFileSync(${JSON.stringify(join(f.forge, "issues.json"))},JSON.stringify([{...issue,body:"new requirement"}]));
      reply({status:"failed",summary:"old requirement",findings:[{steps:"Count",expected:"two",actual:"one"}],
        gaps:[],risks:[],features:[],probes:[]});
    }
  `,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.phase, "assess");
  assert.equal(task.repairs, 0);
  assert.equal(task.feedback, undefined);
});

test("each durable command receipt can be attributed to the precise input after later repairs", (t) => {
  const f = lab(t, [ticket(35)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [task] = JSON.parse(f.cli("run", "--json"));
  for (const [stage, folder] of [
    ["check", task.checks.items[0].dir],
    ["review", task.review.dir],
    ["verify", task.verification.dir],
  ]) {
    const meta = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
    assert.equal(meta.stage, stage);
    assert.equal(meta.issue, 35);
    assert.equal(meta.repo, "dev/notes");
    assert.equal(meta.version, task.version);
    assert.equal(meta.head, task.head);
    assert.equal(meta.base, task.base);
  }
});

test("trial records keep partial updates, display extra effort and reject ambiguous or empty corrections", (t) => {
  const f = lab(t, [ticket(101)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.notEqual(f.invoke("record", "101", "--regression", "yes").status, 0);
  f.cli("record", "101", "--minutes", "0");
  writeFileSync(
    join(f.forge, "pulls", "101.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  f.cli("sync");
  f.cli("record", "101", "--baseline", "1.5", "--note", "Reviewed");
  f.cli("record", "101", "--minutes", "4", "--regression", "yes");
  for (const invalid of [[], ["--minutes", "0x10"], ["--baseline", "1e308"], ["--minutes", "NaN"]])
    assert.notEqual(f.invoke("record", "101", ...invalid).status, 0, JSON.stringify(invalid));
  const stats = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(stats.paired, 1);
  assert.equal(stats.observed, 1);
  assert.equal(stats.regressions, 1);
  assert.equal(stats.tasks[0].note, "Reviewed");
  assert.equal(stats.savedMinutes, -2.5);
  assert.match(f.cli("metrics"), /多用 2.5 分钟/);
  const detail = f.cli("show", "101");
  assert.match(detail, /Reviewed/);
  assert.match(detail, /人工 4 分钟/);
});

test("withdrawing the label between refinement sessions stops planning until consent returns", (t) => {
  const issue = ticket(161);
  const f = lab(t, [issue]);
  const withdraw = (stage: string) =>
    `if(stage==="${stage}")writeFileSync(${JSON.stringify(join(f.forge, "issues.json"))},JSON.stringify([{...issue,labels:[]}]))\n`;
  f.setup(withdraw("assess") + visual);
  const [first] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(first.status, "paused", first.message);
  assert.equal(first.phase, "reframe");
  assert.equal(first.version, 0);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess"],
  );
  f.update([issue]);
  f.setup(withdraw("reframe") + visual);
  const [second] = JSON.parse(f.cli("run", "--json"));
  assert.equal(second.status, "paused", second.message);
  assert.equal(second.phase, "sharpen");
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "reframe"],
  );
  f.update([issue]);
  f.setup(visual);
  const [choice] = JSON.parse(f.cli("run", "--json"));
  assert.equal(choice.status, "decision", choice.message);
  assert.equal(choice.version, 1);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "reframe", "sharpen"],
  );
});

test("withdrawal during implementation or setup preserves the receipt without starting the next command", (t) => {
  const issue = ticket(162);
  const f = lab(t, [issue]);
  enableVerify(f);
  const file = join(f.forge, "issues.json");
  const revoke = `(${JSON.stringify(file)},${JSON.stringify(JSON.stringify([{ ...issue, labels: [] }]))})`;
  f.configure({
    checks: [
      {
        name: "setup",
        kind: "setup",
        command: [process.execPath, "-e", "require('fs').writeFileSync" + revoke],
      },
      ...green,
    ],
  });
  f.setup('if(stage==="implement")writeFileSync' + revoke + ";\n" + worker + review + verification);
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "paused", held.message);
  assert.equal(held.phase, "check");
  assert.equal(held.pull, undefined);
  assert.equal(held.checks, undefined);
  assert.notEqual(held.base, held.head);
  f.update([issue]);
  const [prepared] = JSON.parse(f.cli("run", "--json"));
  assert.equal(prepared.status, "paused", prepared.message);
  assert.equal(prepared.phase, "check");
  assert.equal(prepared.pull, undefined);
  assert.equal(prepared.checks.items.length, 1);
  assert.equal(prepared.checks.items[0].status, "passed");
  f.update([issue]);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.head, held.head);
  assert.equal(ready.checks.items.length, 2);
  assert.equal(ready.checks.items[0].dir, prepared.checks.items[0].dir);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify"],
  );
});

test("same-sized Issue changes still revoke the next stage when timestamps are restored", (t) => {
  const issue = ticket(172);
  const f = lab(t, [issue], { checks: green });
  enableVerify(f);
  const input = join(f.forge, "issues.json");
  f.setup(
    `
 if(stage==="assess"){
    const {statSync,utimesSync}=await import("node:fs");
    const file=${JSON.stringify(input)};
    const stat=statSync(file);
    writeFileSync(file,readFileSync(file,"utf8").replace("pick-me","hold-me"));
    utimesSync(file,stat.atime,stat.mtime);
 }
 ` +
      worker +
      review +
      verification,
  );
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "paused", held.message);
  assert.equal(held.phase, "implement");
  assert.equal(f.requests().length, 1);
  f.update([issue]);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(f.requests().length, 4);
});

test("conflicting duplicate Issue numbers in a local feed fail before intake", (t) => {
  const f = lab(t, [ticket(173, { labels: [] }), ticket(173)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const check = f.invoke("doctor", "--json");
  assert.equal(check.status, 1);
  assert.match(check.stdout, /重复.*#173/);
  const run = f.invoke("run");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /重复.*#173/);
  assert.deepEqual(JSON.parse(f.cli("status", "--json")), []);
  assert.equal(f.requests().length, 0);
});

// Emulate a remote Issue changing as a large checkout finishes, before
// the first agent sees this task. The next checkout must not overwrite it.
function editDuringCheckout(f: ReturnType<typeof lab>, next: ReturnType<typeof ticket>) {
  const incoming = join(f.root, "updated-issue.json");
  writeFileSync(incoming, JSON.stringify([next]));
  f.env.TEST_FEED = join(f.forge, "issues.json");
  f.env.TEST_UPDATE = incoming;
  writeFileSync(
    join(f.repo, ".git", "hooks", "post-checkout"),
    '#!/bin/sh\nif [ -f "$TEST_UPDATE" ]; then mv "$TEST_UPDATE" "$TEST_FEED"; fi\n',
    { mode: 0o700 },
  );
}

test("a label withdrawn while checking out prevents even the first planning request", (t) => {
  const issue = ticket(176);
  const f = lab(t, [issue], { checks: green });
  enableVerify(f);
  editDuringCheckout(f, { ...issue, labels: [] });
  f.setup(worker + review + verification);
  const [paused] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(paused.status, "paused", paused.message);
  assert.equal(paused.phase, "assess");
  assert.equal(paused.version, 0);
  assert.equal(paused.tokens, 0);
  assert.deepEqual(f.requests(), []);
  f.update([issue]);
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(again.worktree, paused.worktree);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify"],
  );
});

test("dependencies added during checkout suspend planning, and removing the dependency releases the same task", (t) => {
  const issue = ticket(177);
  const f = lab(t, [issue]);
  editDuringCheckout(f, { ...issue, dependencies: [181] });
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "waiting", blocked.message);
  assert.match(blocked.message, /#177.*#181/);
  assert.equal(blocked.version, 0);
  assert.deepEqual(f.requests(), []);
  f.update([issue]);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.version, 1);
  assert.deepEqual(planned.dependencies, []);
  assert.equal(planned.worktree, blocked.worktree);
  assert.equal(f.requests().length, 1);
});

test("the first assessment sees an Issue revised during checkout alongside its immutable original", (t) => {
  const issue = ticket(178);
  const f = lab(t, [issue]);
  const next = { ...issue, body: "Changed while fetching\n- [ ] Verify today" };
  editDuringCheckout(f, next);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.status, "queued", planned.message);
  assert.equal(planned.version, 1);
  assert.equal(planned.spec.original.body, issue.body);
  assert.equal(planned.spec.issue.body, next.body);
  assert.deepEqual(planned.spec.checklists.revised, ["Verify today"]);
  assert.deepEqual(
    f.requests().map((r) => r.issue.body),
    [next.body],
  );
  assert.equal(f.requests()[0]!.original.body, issue.body);
});
