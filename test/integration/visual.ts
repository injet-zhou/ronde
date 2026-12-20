import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { lab } from "../fixture.ts";
import { rejection, originalRule, revisedRule, colorRule } from "./approval.ts";
import { offlineCodex } from "./provider.ts";

export async function visualWorkflow(t: TestContext, f: ReturnType<typeof lab>, approval = false) {
  const page = "profile.html";
  const map = "FEATURE_MAP.md";
  const skill = "skills/verify-profile/SKILL.md";
  const before = '<a href="/" style="color:#999">Home</a>';
  const after = before.replace("#999", "#185d58");
  mkdirSync(join(f.repo, "skills", "verify-profile"), { recursive: true });
  writeFileSync(join(f.repo, page), before + "\n");
  writeFileSync(join(f.repo, map), originalRule + "\n");
  writeFileSync(
    join(f.repo, skill),
    "Read profile.html and FEATURE_MAP.md. Check the Home link and compare its color to the selected sample.",
  );
  f.git("add", ".");
  f.git("commit", "-qm", "seed navigation fixture");
  f.git("push", "-q", "origin", "main");
  f.configure({
    agent: { driver: "codex", command: ["codex"] },
    featureMap: map,
    verifySkill: skill,
    timeoutSeconds: 45,
    checks: [
      {
        name: "link",
        command: [
          process.execPath,
          "-e",
          `require("node:assert").equal(require("node:fs").readFileSync("profile.html","utf8").trim(),${JSON.stringify(after)})`,
        ],
      },
    ],
  });
  const draft = {
    goal: "Make the Home action distinctive",
    scope: [page],
    nonGoals: ["no layout changes"],
    questions: [],
    acceptance: [{ criterion: "use selected link color", method: "compare to sample" }],
    preserve: [{ criterion: "keep Home target", method: "inspect href" }],
  };
  const report = {
    status: "passed",
    summary: "Verified navigation",
    findings: [],
    gaps: [],
    risks: [],
  };
  const result = await offlineCodex(t, f.root, ({ request, body, iteration, reply, shell }) => {
    const { stage } = request;
    assert.equal(request.issue.number, 7);
    const outputs = body.input.filter(
      (message: { type: string }) => message.type === "function_call_output",
    );
    const transcript = JSON.stringify(outputs);
    // These individual requests go through the actual Codex sandbox. The
    // responses service can never supply code based on a user-controlled issue.
    switch (stage) {
      case "assess":
        if (iteration === 1) return shell("cat profile.html");
        assert.match(transcript, /#999/);
        return reply({
          goalClear: false,
          changeClear: false,
          visual: true,
          sources: [page],
          suggestedDependencies: [],
          draft,
        });
      case "reframe":
        assert.equal(request.skill.name, "reframe");
        return reply({ page, problem: "weak action hierarchy", observations: ["Home uses #999"] });
      case "sharpen": {
        assert.equal(request.skill.name, "sharpen");
        assert.equal(request.problem.page, page);
        const directions = ["#22418d", "#185d58"].map((color, i) => ({
          label: i ? "Teal" : "Navy",
          rationale: "Use " + color + " for navigation",
          svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 40"><text x="16" y="27" fill="${color}">Home</text></svg>`,
        }));
        return reply({
          page,
          draft,
          currentPath: "Home in profile",
          proposal: "change only the link color",
          comparison: "compare the same link in both samples",
          directions,
        });
      }
      case "implement":
        assert.equal(request.spec.choice.label, "Teal");
        assert.equal(request.spec.version, 2);
        if (iteration === 1) return shell(`printf '%s\\n' '${after}' > profile.html`);
        return reply({
          summary: "Implemented selected link style",
          gaps: [],
          needsRuleUpdate: false,
        });
      case "maintain":
        assert.equal(request.skill.name, "maintain-verification-skill");
        assert.match(request.featureMap, /F1/);
        assert.ok(request.verificationPaths.includes(map));
        if (approval) {
          if (iteration <= 2) assert.equal(request.ruleFeedback, undefined);
          else assert.equal(request.ruleFeedback.reason, rejection);
          // Deliberately underestimate the first edit. The orchestrator
          // must still detect the removal using the detached Git diff.
          if (iteration === 1) return shell(`printf '%s\\n' '${colorRule}' > FEATURE_MAP.md`);
          if (iteration === 3)
            return shell(`printf '%s\\n' '${revisedRule}' '${colorRule}' > FEATURE_MAP.md`);
        } else if (iteration === 1) return shell(`printf '%s\\n' '${colorRule}' >> FEATURE_MAP.md`);
        return reply({
          summary: "Add the confirmed color to F1",
          changes: [
            {
              path: map,
              requirementIds: approval ? ["A1", "P1", "V1"] : ["A1", "V1"],
              description: "Anchor Home color to the chosen sample",
              relaxes: false,
            },
          ],
          gaps: [],
        });
      case "review":
        assert.equal(request.skill.name, "interrogate");
        assert.equal(request.featureMap, map);
        assert.ok(!JSON.stringify(body.input).includes("Implemented selected link style"));
        assert.ok(request.diff.includes(after));
        if (iteration === 2) assert.match(request.diff, /Check selected/);
        return reply({
          ...report,
          features: ["F1"],
          probes: [{ steps: "inspect code diff", expected: "target unchanged", actual: after }],
        });
      case "verify":
        assert.equal(request.skill.name, "verify-profile");
        assert.equal(request.spec.choice.index, 2);
        assert.deepEqual(
          request.requirements.map((r: { id: string }) => r.id),
          ["I0", "A1", "P1", "V1"],
        );
        assert.ok(!JSON.stringify(body.input).includes("Verified navigation"));
        if (iteration === 1) return shell("cat profile.html FEATURE_MAP.md");
        assert.match(transcript, /Check selected #185d58/);
        assert.match(transcript, /Home/);
        if (approval) assert.ok(transcript.includes(revisedRule));
        return reply({
          ...report,
          items: request.requirements.map(({ id }: { id: string }) => ({
            id,
            status: "passed",
            method: "cat profile.html FEATURE_MAP.md",
            observed: "Home is teal",
            evidence: after,
          })),
        });
      default:
        throw Error("unexpected stage " + stage);
    }
  });
  return result;
}
