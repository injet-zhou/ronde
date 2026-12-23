import { strict as assert } from "node:assert";
import fs, { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { selectNonConflicting } from "../src/conflict-scheduler.ts";
import { newTask, type Issue } from "../src/model.ts";
import { structuredExcerpt } from "../src/work.ts";
import { load, locate } from "../src/config.ts";
import { green, review, verification, worker } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

test("maintenance auto-approves helper refactors and if/for in tests when old assertions pass on HEAD", (t) => {
  const f = lab(t, [ticket(1)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "app.test.mjs"] }],
    verificationPaths: ["app.test.mjs"],
  });
  writeFileSync(join(f.repo, "app.mjs"), "export const add = (a, b) => a + b;\n");
  writeFileSync(
    join(f.repo, "app.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { add } from "./app.mjs";',
      'test("adds", () => { assert.equal(add(1, 2), 3); });',
    ].join("\n") + "\n",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed app and test");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("app.mjs", "export const add = (a, b) => a + b;\\nexport const mul = (a, b) => a * b;\\n");
      reply({ summary: "added mul", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      // Refactor helper AND use if/for inside a new test while keeping old assertions intact.
      writeFileSync("app.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { add, mul } from "./app.mjs";',
        'const check = (actual, expected) => assert.equal(actual, expected);',
        'test("adds", () => { check(add(1, 2), 3); });',
        'test("muls", () => { for (const [a, b, c] of [[2, 3, 6]]) { if (c > 0) check(mul(a, b), c); } });',
      ].join("\\n") + "\\n");
      reply({
        summary: "Refactored helper and added mul loop test",
        gaps: [],
        changes: [{ path: "app.test.mjs", requirementIds: ["A1"], description: "add mul coverage", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  // ZERO human approval interruptions!
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.proposal, undefined);
  assert.equal(task.maintenance.changes[0].path, "app.test.mjs");
});

test("maintenance intercepts genuinely broken old assertions on HEAD and flags unfalsified new tests", (t) => {
  const f = lab(t, [ticket(2)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "app.test.mjs"] }],
    verificationPaths: ["app.test.mjs"],
  });
  writeFileSync(join(f.repo, "app.mjs"), "export const val = () => 1;\n");
  writeFileSync(
    join(f.repo, "app.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { val } from "./app.mjs";',
      'test("old contract", () => { assert.equal(val(), 1); });',
    ].join("\n") + "\n",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed contract");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("app.mjs", "export const val = () => 2;\\n");
      reply({ summary: "changed return value", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      writeFileSync("app.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { val } from "./app.mjs";',
        'test("relaxed contract", () => { assert.equal(val(), 2); });',
      ].join("\\n") + "\\n");
      reply({
        summary: "Updated contract to 2",
        gaps: [],
        changes: [{ path: "app.test.mjs", requirementIds: ["A1"], description: "update expected", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "decision", task.message);
  assert.match(task.message, /既有测试在 HEAD 实现上失败/);
});

test("structuredExcerpt preserves head error, failed cases and tail within budget", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ronde-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "big.log");
  const head = "FIRST_ERROR: TypeError: cannot read properties of undefined\n";
  const mid = "ok 1 - filler line\n".repeat(300) + "not ok 42 - boundary case 99+\n";
  const tail = "SUMMARY: 1 failed, 300 passed\n";
  writeFileSync(log, head + mid + tail);
  const excerpt = structuredExcerpt(log, 1024);
  assert.ok(Buffer.byteLength(excerpt) <= 1024);
  assert.match(excerpt, /FIRST_ERROR/);
  assert.match(excerpt, /not ok 42 - boundary case 99\+/);
  assert.match(excerpt, /SUMMARY: 1 failed/);
});

test("structuredExcerpt counts UTF-8 bytes including separators and never splits a character", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ronde-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "check.log");
  assert.throws(() => structuredExcerpt(path), { code: "ENOENT" });
  for (const text of ["", "  \n", " 🧪错误\r\n"]) {
    writeFileSync(path, text);
    assert.equal(structuredExcerpt(path, Buffer.byteLength(text)), text.trim());
  }
  writeFileSync(
    path,
    "错🛑".repeat(400) + "\r\n✖ " + "坏🧪".repeat(500) + "\n" + "é结".repeat(600),
  );
  for (let bytes = 0; bytes <= 1024; bytes++) {
    const text = structuredExcerpt(path, bytes);
    assert.ok(Buffer.byteLength(text) <= bytes, "budget " + bytes);
    assert.ok(text.isWellFormed());
    assert.doesNotMatch(text, /\uFFFD/);
  }
  const first = "Error: 编译失败 🚨\n";
  const noise = "中🌍".repeat(80);
  writeFileSync(
    path,
    first + noise + "\n" + first.repeat(15) + "not ok 42 - 边界测试\n" + noise + "\n结束",
  );
  const small = structuredExcerpt(path, 256);
  assert.equal(small.split("编译失败").length, 2);
  assert.match(small, /not ok 42 - 边界测试[\s\S]*结束$/);
  assert.ok(Buffer.byteLength(small) <= 256);
  writeFileSync(path, "首错🛑\n" + "中".repeat(60000) + "\r\nnot ok 42 - 边界🧪\r\n");
  truncateSync(path, 64 * 1024 * 1024);
  appendFileSync(path, "\n总结 🎯");
  const reads = t.mock.method(fs, "readSync");
  const whole = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    const result = structuredExcerpt(path);
    assert.ok(Buffer.byteLength(result) <= 4096);
    assert.match(result, /^首错🛑[\s\S]*not ok 42 - 边界🧪[\s\S]*总结 🎯$/);
    const bytes = reads.mock.calls.reduce((sum, call) => sum + (call.result ?? 0), 0);
    assert.ok(bytes > 0 && bytes <= 1024 * 1024, "bytes read " + bytes);
    assert.equal(whole.mock.callCount(), 0);
  } finally {
    reads.mock.restore();
    whole.mock.restore();
    syncBuiltinESMExports();
  }
});

test("repair loop injects attempt ledger with head error and diff, and resets on repeated failure signature", (t) => {
  const f = lab(t, [ticket(5)], {
    checks: [
      {
        name: "bigcheck",
        command: [
          process.execPath,
          "-e",
          'console.log("HEAD_FIRST_ERROR: bad calc");console.log("x".repeat(4000));console.log("not ok 9 - 加法");console.log("y".repeat(4000));console.log("TAIL_END");process.exitCode=1',
        ],
      },
    ],
    maxRepairs: 3,
  });
  f.setup(worker + review);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual", task.message);
  const repairs = f.requests().filter((r) => r.stage === "implement" && r.repair > 0);
  assert.ok(repairs.length >= 2);
  // Round 2 receives Round 1's attempt ledger with head error and diff stat!
  assert.ok(repairs[0]!.attemptLedger?.length === 1);
  assert.match(repairs[0]!.attemptLedger![0]!.errorExcerpt, /HEAD_FIRST_ERROR/);
  assert.match(repairs[0]!.attemptLedger![0]!.errorExcerpt, /not ok 9 - 加法[\s\S]*TAIL_END/);
  assert.match(repairs[0]!.attemptLedger![0]!.diffStat, /README\.md/);
  // Oscillation / repeated identical failure triggers branch reset to clean baseline.
  const events = JSON.parse(f.cli("history", "5", "--json"));
  assert.ok(
    events.some((e: { detail: string }) => /回退到干净基线/.test(e.detail)),
    JSON.stringify(events.map((e: { detail: string }) => e.detail)),
  );
});

test("conflict-aware scheduler defers overlapping spec.scope tasks while running disjoint work", (t) => {
  const f = lab(t, [ticket(1), ticket(2), ticket(3)], { checks: green, maxWorkers: 2 });
  const p = load(locate(f.repo));
  const i1 = ticket(1) as Issue;
  const i2 = ticket(2) as Issue;
  const i3 = ticket(3) as Issue;
  const t1 = newTask(p, i1);
  const spec1 = {
    goal: "g",
    scope: ["src/core"],
    nonGoals: [],
    acceptance: [{ criterion: "c", method: "m" }],
    preserve: [],
    questions: [],
    original: i1,
    issue: i1,
    version: 1,
    dependencies: [],
    suggestedDependencies: [],
    sources: ["README.md"],
    base: "main",
    answers: [],
  };
  t1.spec = spec1;
  const t2 = newTask(p, i2);
  t2.spec = { ...spec1, issue: i2, original: i2, scope: ["src/core/engine.ts"] };
  const t3 = newTask(p, i3);
  t3.spec = { ...spec1, issue: i3, original: i3, scope: ["docs/readme.md"] };

  const chosen = selectNonConflicting(
    [
      { number: 2, scope: t2.spec.scope },
      { number: 3, scope: t3.spec.scope },
    ],
    [spec1.scope],
  );
  assert.equal(chosen.pick, 3);
  assert.deepEqual(chosen.deferred.get(2), ["src/core/engine.ts"]);

  const allBlocked = selectNonConflicting([{ number: 2, scope: t2.spec.scope }], [spec1.scope]);
  assert.equal(allBlocked.pick, undefined);
  assert.ok(allBlocked.deferred.has(2));

  // Real git merge-tree conflict pair defers task #4 even with disjoint declared scope.
  const byConflict = selectNonConflicting(
    [
      { number: 4, scope: ["docs/a.md"] },
      { number: 5, scope: ["docs/b.md"] },
    ],
    [],
    { activeIds: [1], conflictingPairs: [[1, 4]] },
  );
  assert.equal(byConflict.pick, 5);
  assert.deepEqual(byConflict.deferred.get(4), ["merge-conflict #1"]);
});

test("evidence mode renders pre-merge rule approval banner in PR body", (t) => {
  const f = lab(t, [ticket(7)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "app.test.mjs"] }],
    verificationPaths: ["app.test.mjs"],
    ruleApprovalMode: "evidence",
  });
  writeFileSync(join(f.repo, "app.mjs"), "export const val = () => 1;\n");
  writeFileSync(
    join(f.repo, "app.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { val } from "./app.mjs";',
      'test("old contract", () => { assert.equal(val(), 1); });',
    ].join("\n") + "\n",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed contract");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("app.mjs", "export const val = () => 2;\\n");
      reply({ summary: "changed return value", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      writeFileSync("app.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { val } from "./app.mjs";',
        'test("relaxed contract", () => { assert.equal(val(), 2); });',
      ].join("\\n") + "\\n");
      reply({
        summary: "Updated contract to 2",
        gaps: [],
        changes: [{ path: "app.test.mjs", requirementIds: ["A1"], description: "update expected", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.maintenance.approvalMode, "evidence");
  assert.match(task.pull.body, /需合并前人工确认的验证规则变更/);
  assert.match(task.pull.body, /既有测试在 HEAD 实现上失败/);
});

test("unfalsified new test is bounced back to Worker for stronger assertions instead of human approval", (t) => {
  const f = lab(t, [ticket(8)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "app.test.mjs"] }],
    verificationPaths: ["app.test.mjs"],
  });
  writeFileSync(join(f.repo, "app.mjs"), "export const val = () => 1;\n");
  writeFileSync(
    join(f.repo, "app.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { val } from "./app.mjs";',
      'test("base contract", () => { assert.equal(val(), 1); });',
    ].join("\n") + "\n",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("app.mjs", "export const val = () => 1;\\nexport const extra = () => 42;\\n");
      reply({ summary: "added extra", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      // Weak test that passes identically on base without even exercising extra().
      writeFileSync("app.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { val } from "./app.mjs";',
        'test("base contract", () => { assert.equal(val(), 1); });',
        'test("tautology", () => { assert.equal(1 + 1, 2); });',
      ].join("\\n") + "\\n");
      reply({
        summary: "Added tautology",
        gaps: [],
        changes: [{ path: "app.test.mjs", requirementIds: ["A1"], description: "weak test", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual", task.message);
  assert.match(task.message, /未复现失败/);
  const maintainRequests = f.requests().filter((r) => r.stage === "maintain");
  assert.equal(maintainRequests.length, 2, "weak test should trigger an automatic maintain rework");
  assert.match(maintainRequests[1]!.ruleFeedback?.reason ?? "", /未复现失败/);
  const history = JSON.parse(f.cli("history", "8", "--json"));
  assert.ok(history.some((e: { detail: string }) => /自动打回 Worker 补强测试/.test(e.detail)));
});

test("a bounced unfalsified test is strengthened by Worker and reaches ready with zero decisions", (t) => {
  const f = lab(t, [ticket(9)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "app.test.mjs"] }],
    verificationPaths: ["app.test.mjs"],
  });
  writeFileSync(join(f.repo, "app.mjs"), "export const val = () => 1;\n");
  writeFileSync(
    join(f.repo, "app.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { val } from "./app.mjs";',
      'test("base contract", () => { assert.equal(val(), 1); });',
    ].join("\n") + "\n",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("app.mjs", "export const val = () => 1;\\nexport const extra = () => 42;\\n");
      reply({ summary: "added extra", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      if (!request.ruleFeedback) {
        writeFileSync("app.test.mjs", [
          'import { strict as assert } from "node:assert";',
          'import { test } from "node:test";',
          'import { val } from "./app.mjs";',
          'test("base contract", () => { assert.equal(val(), 1); });',
          'test("tautology", () => { assert.equal(1 + 1, 2); });',
        ].join("\\n") + "\\n");
      } else {
        writeFileSync("app.test.mjs", [
          'import { strict as assert } from "node:assert";',
          'import { test } from "node:test";',
          'import { val, extra } from "./app.mjs";',
          'test("base contract", () => { assert.equal(val(), 1); });',
          'test("extra", () => { assert.equal(extra(), 42); });',
        ].join("\\n") + "\\n");
      }
      reply({
        summary: "added extra coverage",
        gaps: [],
        changes: [{ path: "app.test.mjs", requirementIds: ["A1"], description: "extra", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.proposal, undefined);
});
