import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lab } from "../fixture.ts";
import { offlineGitHub } from "./offline-github.ts";
import { offlineCodex } from "./provider.ts";

// No product changes are needed. A faulty new assertion is caught by a
// real repository check. Replacing it still needs its owner's approval.
test("Codex hands a tests-only issue and one repair to independent maintainers before any push", async (t) => {
  const rule = "tests/bounds.mjs";
  const skill = "skills/verify-badge/SKILL.md";
  const f = lab(t, [], {
    forge: "github",
    verifySkill: skill,
    verificationPaths: ["tests"],
    checks: [{ name: "bounds", command: [process.execPath, rule] }],
    timeoutSeconds: 45,
  });
  f.configure({ agent: { driver: "codex", command: ["codex"] } });
  const issue = {
    number: 7,
    title: "补充超过 99 条未读消息的回归用例",
    body: "在 tests/bounds.mjs 确认 100 条时显示 99+。保留现有断言和产品实现。",
  };
  const initial = [
    'import { strict as assert } from "node:assert";',
    'import { badge } from "../badge.mjs";',
    'assert.equal(badge(0), "");',
    'assert.equal(badge(99), "99");',
    'console.log([0, 99, 100].map(badge).join("|"));',
  ];
  const wrong = 'assert.equal(badge(100), "100", "100 must be capped");';
  const right = 'assert.equal(badge(100), "99+", "100 must be capped");';
  const write = (lines: string[]) =>
    "printf '%s\\n' " + lines.map((line) => "'" + line + "'").join(" ") + " > tests/bounds.mjs";
  mkdirSync(join(f.repo, "tests"));
  mkdirSync(join(f.repo, "skills", "verify-badge"), { recursive: true });
  writeFileSync(join(f.repo, skill), "Run the bounds script. Check 0, 99 and 100.\n");
  writeFileSync(
    join(f.repo, "badge.mjs"),
    'export const badge = n => n === 0 ? "" : n > 99 ? "99+" : String(n);\n',
  );
  writeFileSync(join(f.repo, rule), initial.join("\n") + "\n");
  f.git("add", ".");
  f.git("commit", "-qm", "Seed covered behavior");
  f.git("push", "-q", "origin", "main");
  const summary = "Only the protected bounds script needs to change";
  const provider = await offlineCodex(t, f.root, ({ request, body, reply, shell, iteration }) => {
    const results = JSON.stringify(
      body.input.filter((message: { type: string }) => message.type === "function_call_output"),
    );
    const repairing = iteration > 2;
    const start = iteration % 2 === 1;
    const report = {
      status: "passed",
      summary: "Boundary verified",
      findings: [],
      gaps: [],
      risks: [],
    };
    const method = "node tests/bounds.mjs";
    const observed = "|99|99+";
    assert.equal(request.original.body, issue.body);
    switch (request.stage) {
      case "assess":
        if (start) return shell("cat badge.mjs tests/bounds.mjs");
        assert.match(results, /badge\(99\)/);
        return reply({
          goalClear: true,
          changeClear: true,
          visual: false,
          sources: ["badge.mjs:1", rule + ":4"],
          suggestedDependencies: [],
          draft: {
            goal: issue.title,
            scope: [rule],
            nonGoals: ["不改产品代码"],
            questions: [],
            acceptance: [{ criterion: "100 条消息封顶", method }],
            preserve: [{ criterion: "保留 0 与 99 的原有断言", method }],
          },
        });
      case "implement":
        assert.equal(request.repair, repairing ? 1 : 0);
        assert.ok(request.outputSchema.required.includes("needsRuleUpdate"));
        assert.ok(request.verificationPaths.includes("tests"));
        if (repairing) assert.match(request.feedback.summary, /100 must be capped/);
        if (start) return shell("cat tests/bounds.mjs");
        assert.match(results, /badge\(99\)/);
        return reply({ summary, gaps: [], needsRuleUpdate: true });
      case "maintain":
        assert.equal(request.skill.name, "maintain-verification-skill");
        assert.equal(request.ruleRequest.summary, summary);
        if (repairing) {
          assert.match(request.ruleRequest.feedback.checks[0].output, /100 must be capped/);
          assert.ok(request.diff.includes(wrong));
        } else {
          assert.equal(request.ruleRequest.feedback, undefined);
          assert.equal(request.diff, "");
        }
        if (start) return shell(write([...initial, repairing ? right : wrong]));
        return reply({
          summary: "Check the first three-digit count",
          gaps: [],
          changes: [
            {
              path: rule,
              requirementIds: ["A1", "P1"],
              description: "Add the boundary at 100",
              relaxes: false,
            },
          ],
        });
      case "review":
      case "verify":
        assert.equal(
          request.skill.name,
          request.stage === "review" ? "interrogate" : "verify-badge",
        );
        assert.ok(!JSON.stringify(body.input).includes(summary));
        if (start) return shell("cat tests/bounds.mjs && " + method);
        assert.ok(results.includes(observed), results);
        assert.match(results, /badge\(100\)/);
        if (request.stage === "review") {
          assert.ok(request.diff.includes(right));
          assert.ok(!request.diff.includes(wrong));
          return reply({
            ...report,
            features: [],
            probes: [{ steps: method, expected: observed, actual: observed }],
          });
        }
        return reply({
          ...report,
          items: request.requirements.map(({ id }: { id: string }) => ({
            id,
            status: "passed",
            method,
            observed,
            evidence: observed,
          })),
        });
      default:
        throw Error("Unexpected stage " + request.stage);
    }
  });
  const fixture = await offlineGitHub(t, f, [issue], provider);
  const row = fixture.rows[0]!;
  const cli = async (...args: string[]) => (await fixture.json(...args))[0]!;
  const held = await cli("run");
  assert.equal(held.status, "decision", held.message);
  assert.equal(held.repairs, 1);
  const pending = await fixture.json<{ records: number; files: number }>("audit", "7");
  assert.equal(pending.records, 3);
  assert.equal(pending.files, 23);
  assert.equal(held.phase, "maintain");
  assert.ok(held.proposal?.approval);
  const patch = readFileSync(held.proposal.patch, "utf8");
  assert.ok(patch.includes("-" + wrong));
  assert.ok(patch.includes("+" + right));
  assert.equal(row.created, 0);
  assert.equal(f.git("--git-dir", f.remote, "branch", "--list", held.branch), "");
  assert.ok(f.git("show", held.branch + ":" + rule).includes(wrong));
  await cli("approve", "7", held.proposal.approval, "--add-minutes", "2.5");
  fixture.check("passed");
  const ready = await cli("run");
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(row.created, 1);
  assert.equal(ready.repairs, 1);
  assert.equal(ready.ruleRequest, undefined);
  assert.equal(ready.head, held.proposal.candidate);
  assert.equal(ready.checks?.head, ready.head);
  assert.equal(ready.review?.head, ready.head);
  assert.equal(ready.verification?.head, ready.head);
  assert.ok(ready.maintenance?.approvedAt);
  assert.equal(f.git("diff", "--name-only", "main..." + ready.head), rule);
  assert.equal(f.git("show", ready.head + ":" + rule), [...initial, right].join("\n"));
  assert.equal(f.git("rev-list", "--count", "main.." + ready.head), "2");
  assert.equal(row.pr.head.sha, ready.head);
  assert.match(row.pr.body, /人工确认于/);
  assert.doesNotMatch(row.pr.body, /Only the protected/);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", row.pr.head.sha, ready.base!);
  row.issue.state = "CLOSED";
  row.pr.state = "closed";
  row.pr.merged_at = new Date().toISOString();
  const done = await cli("sync");
  assert.equal(done.status, "done", done.message);
  assert.equal(done.mergeWarning, undefined);
  assert.equal(done.trial?.humanMinutes, 2.5);
  const archived = await fixture.json<{ records: number; files: number }>("audit", "7");
  assert.equal(archived.records, 4);
  assert.equal(archived.files, 30);
  assert.deepEqual(
    provider.calls,
    ["assess", "implement", "maintain", "implement", "maintain", "review", "verify"].flatMap(
      (stage) => [stage, stage],
    ),
  );
  assert.equal(done.tokens, provider.calls.length * 29);
  assert.equal(done.unknownUsage, 0);
  t.diagnostic("2 rules commits · 1 repair · 1 approval · 1 PR · 7 fresh Codex sessions");
});
