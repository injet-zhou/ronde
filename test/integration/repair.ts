import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Task } from "../../src/model.ts";
import type { lab } from "../fixture.ts";
import { offlineCodex } from "./provider.ts";

export const repairIssue = {
  title: "Cap the message counter",
  body: "Show 99+ for counts over 99.\n\n## Acceptance criteria\n- Show 99 at 99\n- Show 99+ at 100",
};
const probe = `node --input-type=module -e 'import {badge} from "./badge.mjs"; console.log([0,99,100,101].map(badge).join("|"))'`;
const verify = `node --input-type=module -e 'import {readFileSync} from "node:fs"; import {badge} from "./badge.mjs"; const values=JSON.parse(readFileSync("acceptance-counts.json","utf8")); console.log(values.map(badge).join("|"))'`;
const rules = "skills/verify-badge/SKILL.md";

export async function repairWorkflow(t: TestContext, f: ReturnType<typeof lab>) {
  mkdirSync(join(f.repo, "skills", "verify-badge"), { recursive: true });
  writeFileSync(
    join(f.repo, rules),
    "Check badge.mjs against the local acceptance-counts.json sample. Missing data means incomplete.\n",
  );
  writeFileSync(join(f.repo, ".gitignore"), "/acceptance-counts.json\n");
  writeFileSync(join(f.repo, "badge.mjs"), "export const badge = count => String(count);\n");
  // The required test misses exactly 100. An independent session must find it.
  writeFileSync(
    join(f.repo, "check.mjs"),
    `
    import {badge} from "./badge.mjs";
    for(const [n,expected] of [[0,"0"],[99,"99"],[101,"99+"]]) {
      if (badge(n)!==expected) throw Error("Boundary failure "+n+" expected "+expected+" got "+badge(n));
    }
    console.log("0, 99, 101 passed");
  `,
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed badge and check");
  f.git("push", "-q", "origin", "main");
  f.configure({
    agent: { driver: "codex", command: ["codex"] },
    verifySkill: rules,
    timeoutSeconds: 45,
    checks: [{ name: "bounds", command: [process.execPath, "check.mjs"] }],
  });
  const report = {
    status: "passed",
    summary: "Boundary verified",
    risks: [],
    gaps: [],
    findings: [],
  };
  return await offlineCodex(t, f.root, ({ request, body, iteration, shell, reply }) => {
    assert.equal(request.issue.number, 7);
    assert.equal(request.original.body, repairIssue.body);
    const results = body.input.filter(
      (message: { type: string }) => message.type === "function_call_output",
    );
    const transcript = JSON.stringify(results);
    const useTool = iteration % 2 === 1;
    const n = Math.floor((iteration - 1) / 2);
    // All commands and candidate code are fixed by the local fixture.
    switch (request.stage) {
      case "assess":
        if (useTool) return shell("cat badge.mjs check.mjs");
        assert.match(transcript, /String\(count\)/);
        return reply({
          goalClear: true,
          changeClear: true,
          visual: false,
          sources: ["badge.mjs:1", "check.mjs:3"],
          suggestedDependencies: [],
          draft: {
            goal: repairIssue.title,
            scope: ["badge.mjs"],
            nonGoals: ["No localization changes"],
            questions: [],
            acceptance: [
              { criterion: "Cap only values above 99", method: "Check boundary values" },
            ],
            preserve: [{ criterion: "Show zero", method: "Check 0" }],
          },
        });
      case "implement": {
        assert.equal(request.repair, n);
        if (n === 0) assert.equal(request.feedback, undefined);
        else if (n === 1) {
          assert.equal(request.feedback.stage, "check");
          const [failed] = request.feedback.checks;
          assert.equal(failed.code, 1);
          assert.deepEqual(failed.command, [process.execPath, "check.mjs"]);
          assert.match(failed.output, /Boundary failure 99 expected 99 got 99\+/);
          assert.match(readFileSync(join(failed.dir, "stderr.log"), "utf8"), /Boundary failure 99/);
        } else {
          assert.equal(n, 2);
          assert.equal(request.feedback.stage, "review");
          assert.deepEqual(request.feedback.findings, [
            { steps: probe, expected: "0|99|99+|99+", actual: "0|99|100|99+" },
          ]);
        }
        const predicate = [">= 99", "> 100", "> 99"][n]!;
        if (useTool)
          return shell(
            `printf '%s\\n' 'export const badge = count => count ${predicate} ? "99+" : String(count);' > badge.mjs`,
          );
        return reply({
          summary: "Isolated counter attempt " + n,
          gaps: [],
          needsRuleUpdate: false,
        });
      }
      case "review": {
        assert.equal(request.skill.name, "interrogate");
        assert.ok(!JSON.stringify(body.input).includes("Isolated counter attempt"));
        if (useTool) return shell(probe);
        const expected = "0|99|99+|99+";
        const actual = n === 0 ? "0|99|100|99+" : expected;
        assert.ok(transcript.includes(actual), transcript);
        const observation = { steps: probe, expected, actual };
        return reply({
          ...report,
          status: n === 0 ? "failed" : "passed",
          summary: n === 0 ? "100 was uncapped" : "Boundary verified",
          probes: [observation],
          findings: n === 0 ? [observation] : [],
          features: [],
        });
      }
      case "verify": {
        assert.equal(request.skill.name, "verify-badge");
        assert.ok(!JSON.stringify(body.input).includes("Boundary verified"));
        assert.deepEqual(
          request.requirements.map((r: { id: string }) => r.id),
          ["I0", "I1", "I2", "A1", "P1"],
        );
        if (useTool) return shell(verify);
        const observed = n === 0 ? "ENOENT" : "0|99|99+|99+|99+";
        assert.ok(transcript.includes(observed), transcript);
        const status = n === 0 ? "incomplete" : "passed";
        return reply({
          ...report,
          status,
          summary: n === 0 ? "Input fixture missing" : "Counter samples verified",
          gaps: n === 0 ? ["Missing acceptance-counts.json"] : [],
          items: request.requirements.map(({ id }: { id: string }) => ({
            id,
            status,
            method: verify,
            observed,
            evidence: observed,
          })),
        });
      }
      default:
        throw Error("unexpected stage " + request.stage);
    }
  });
}

export function supplySample(f: ReturnType<typeof lab>, held: Task) {
  assert.equal(held.status, "incomplete", held.message);
  assert.equal(held.phase, "verify");
  assert.equal(held.repairs, 2);
  assert.match(held.message, /Missing acceptance-counts\.json/);
  assert.equal(held.checks?.status, "passed");
  assert.equal(held.review?.status, "passed");
  assert.equal(held.verification?.status, "incomplete");
  assert.equal(held.pull?.draft, true);
  assert.equal(held.pull?.number, 42);
  assert.equal(f.git("rev-list", "--count", "main.." + held.branch), "3");
  writeFileSync(join(held.worktree, "acceptance-counts.json"), "[0,99,100,101,1200]\n");
}

export function assertRepairResult(
  f: ReturnType<typeof lab>,
  merged: Task,
  held: Task,
  calls: string[],
) {
  assert.equal(merged.repairs, 2);
  assert.equal(merged.head, held.head);
  assert.equal(merged.review?.dir, held.review?.dir);
  assert.equal(merged.checks?.items[0]?.dir, held.checks?.items[0]?.dir);
  assert.notEqual(merged.verification?.dir, held.verification?.dir);
  assert.equal(merged.verification?.items.length, 5);
  assert.equal(merged.verification?.status, "passed");
  assert.equal(merged.tokens, 16 * 29);
  assert.deepEqual(
    calls,
    [
      "assess",
      "implement",
      "implement",
      "review",
      "implement",
      "review",
      "verify",
      "verify",
    ].flatMap((s) => [s, s]),
  );
  assert.match(f.git("show", merged.head + ":badge.mjs"), /count > 99 /);
  assert.equal(f.git("-C", held.worktree, "status", "--porcelain"), "");
}
