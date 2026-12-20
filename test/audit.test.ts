import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { green, maintenance, review, verification, worker } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

test("offline audit checks all stored final evidence after merge and reports each changed path without writing", (t) => {
  const f = lab(t, [ticket(12), ticket(13, { dependencies: [99] })], { checks: green });
  enableVerify(f);
  f.setup(
    worker + review.replace("features:[]", 'features:["README"]') + maintenance + verification,
  );
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.notEqual(ready.maintenance.head, ready.head);
  writeFileSync(
    join(f.forge, "pulls", "12.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const [done] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(done.status, "done");
  assert.ok(!done.mergeWarning, done.mergeWarning);
  // A local check needs no credentials, forge, worktree, or running supervisor.
  unlinkSync(join(f.forge, "issues.json"));
  f.configure({ agent: { driver: "codex", command: ["unused"] } });
  const file = join(f.data, "state.sqlite");
  const original = readFileSync(file);
  const report = JSON.parse(f.cli("audit", "--json"));
  assert.equal(report.ok, true);
  assert.equal(report.records, 4);
  assert.equal(report.files, 27);
  assert.equal(report.empty, 1);
  assert.equal(report.affected, 0);
  assert.deepEqual(
    report.tasks.map((item: { number: number }) => item.number),
    [12, 13],
  );
  assert.equal(report.tasks[0].revision, done.revision);
  assert.equal(report.tasks[1].records, 0);
  assert.match(f.cli("audit", "#12"), /4 份记录.*27 个文件/);
  const missing = join(done.checks.items[0].dir, "exit.json");
  const changed = join(done.review.dir, "report.json");
  const replaced = join(done.verification.dir, "stderr.log");
  unlinkSync(missing);
  writeFileSync(changed, "private material that should not appear");
  unlinkSync(replaced);
  symlinkSync("/dev/null", replaced);
  writeFileSync(done.maintenance.patch, "bad patch");
  const result = f.invoke("audit", "12", "--json");
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /private material/);
  const bad = JSON.parse(result.stdout);
  assert.equal(bad.ok, false);
  assert.equal(bad.affected, 1);
  assert.equal(bad.tasks.length, 1);
  assert.deepEqual(
    bad.tasks[0].problems.map((p: { file: string }) => p.file).sort(),
    [missing, changed, replaced, done.maintenance.patch].sort(),
  );
  assert.deepEqual(readFileSync(file), original);
  assert.equal(f.requests().length, 6);
  const text = f.invoke("audit").stdout;
  assert.match(text, /#12.*review.*report.json/);
  assert.doesNotMatch(text, /private material/);
});

test("audit never initializes the store or marks a task with no sealed evidence as checked", (t) => {
  const f = lab(t, [ticket(7)]);
  const empty = f.invoke("audit", "--json");
  assert.equal(empty.status, 1);
  assert.equal(JSON.parse(empty.stdout).records, 0);
  assert.ok(!existsSync(join(f.data, "state.sqlite")));
  f.cli("run", "--plan");
  assert.match(f.invoke("audit", "7").stdout, /暂无.*证据/);
  assert.match(f.invoke("audit", "8").stderr, /没有任务 #8/);
  for (const args of [["0"], ["1", "2"], ["--version", "3"]])
    assert.equal(f.invoke("audit", ...args).status, 1);
});

test("a missing manifest entry and a verdict linked to the wrong revision cannot pass inspection", (t) => {
  const f = lab(t, [ticket(22)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  delete ready.checks.items[0].evidence["stdout.log"];
  ready.review.version++;
  ready.verification.items[0].evidence = "different local summary";
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  db.prepare("UPDATE tasks SET document=? WHERE number=22").run(JSON.stringify(ready));
  db.close();
  const result = f.invoke("audit", "--json");
  assert.equal(result.status, 1);
  assert.deepEqual(
    [
      ...new Set(
        JSON.parse(result.stdout).tasks[0].problems.map((p: { stage: string }) => p.stage),
      ),
    ].sort(),
    ["check", "review", "verify"],
  );
});

test("unconfirmed rule proposals are audited without applying their checks or accepting the change", (t) => {
  const f = lab(t, [ticket(11)], { checks: green });
  enableVerify(f);
  f.setup(
    worker.replace("gaps:[]", "needsRuleUpdate:true,gaps:[]") +
      maintenance.replace("appendFileSync", "writeFileSync"),
  );
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "decision", paused.message);
  const report = JSON.parse(f.cli("audit", "11", "--json"));
  assert.equal(report.records, 1);
  assert.equal(report.files, 8);
  unlinkSync(paused.proposal.patch);
  const result = f.invoke("audit", "11");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /#11.*maintain.*verification.patch/);
  const after = JSON.parse(f.cli("show", "11", "--json"));
  assert.equal(after.status, "decision");
  assert.equal(after.revision, paused.revision);
});

test("a legacy receipt is explicitly counted and still needs all archived file digests", (t) => {
  const f = lab(t, [ticket(17)], { checks: green, maxRepairs: 0 });
  f.configure({
    checks: [{ name: "legacy", command: [process.execPath, "-e", "process.exit(1)"] }],
  });
  f.setup(worker);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual");
  const check = task.checks.items[0];
  const receipt = join(check.dir, "exit.json");
  writeFileSync(receipt, JSON.stringify({ code: 1, signal: null, error: "" }));

  check.evidence["exit.json"] = createHash("sha256").update(readFileSync(receipt)).digest("hex");
  task.feedback.checks[0] = check;
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  db.prepare("UPDATE tasks SET document=? WHERE number=17").run(JSON.stringify(task));
  db.close();
  const result = JSON.parse(f.cli("audit", "17", "--json"));
  assert.equal(result.records, 1);
  assert.equal(result.files, 5);
  assert.equal(result.legacyReceipts, 1);
  assert.match(f.cli("audit", "17"), /旧版/);
  writeFileSync(join(check.dir, "stdout.log"), "changed");
  assert.equal(f.invoke("audit", "17").status, 1);
});
