import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { entrypoint, local, ticket, enableVerify } from "../fixture.ts";
import { green } from "../actors.ts";
import { offlineCodex } from "./provider.ts";

test("the installed Codex CLI delivers a checked patch and independent reports using an isolated offline provider", async (t) => {
  const f = local(t, [ticket(83)], { timeoutSeconds: 30, checks: green });
  enableVerify(f);
  const { env, calls, unexpected } = await offlineCodex(
    t,
    f.root,
    ({ request, body, iteration, reply, shell }) => {
      assert.equal(request.issue.number, 83);
      const assessment = {
        goalClear: true,
        changeClear: true,
        visual: false,
        sources: ["README.md"],
        suggestedDependencies: [],
        draft: {
          goal: "Record item 83",
          scope: ["README.md"],
          nonGoals: [],
          questions: [],
          acceptance: [{ criterion: "row 83 exists", method: "read file" }],
          preserve: [],
        },
      };
      const report = {
        status: "passed",
        summary: "verified item 83",
        findings: [],
        risks: [],
        gaps: [],
      };
      if (request.stage === "assess") return reply(assessment);
      if (request.stage === "implement") {
        if (iteration === 1) return shell("printf 'item 83\\n' >> README.md");
        assert.equal(
          readFileSync(join(f.root, ".ronde", "project", "issue-83", "README.md"), "utf8"),
          "initial\nitem 83\n",
        );
        return reply({ summary: "added row 83", gaps: [], needsRuleUpdate: false });
      }
      if (request.stage === "review") {
        assert.ok(!JSON.stringify(body.input).includes("added row 83"));
        assert.match(request.diff, /\+item 83/);
        return reply({
          ...report,
          features: [],
          probes: [{ steps: "count", expected: "one", actual: "one" }],
        });
      }
      if (request.stage === "verify") {
        assert.ok(!JSON.stringify(body.input).includes("verified item 83"));
        return reply({
          ...report,
          items: request.requirements.map(({ id }: { id: string }) => ({
            id,
            status: "passed",
            method: "read README",
            observed: "item 83",
            evidence: "initial and item 83",
          })),
        });
      }
      throw new Error("unexpected stage " + request.stage);
    },
  );
  const result = await promisify(execFile)(process.execPath, [entrypoint, "run", "--json"], {
    cwd: f.repo,
    env,
    timeout: 45000,
  });
  assert.deepEqual(unexpected, []);
  const [task] = JSON.parse(result.stdout);
  if (task.status === "incomplete") {
    const dir = join(f.data, "evidence", "83");
    for (const item of readdirSync(dir))
      t.diagnostic(readFileSync(join(dir, item, "stderr.log"), "utf8").slice(-1000));
  }
  assert.equal(task.status, "ready", task.message);
  assert.deepEqual(calls, ["assess", "implement", "implement", "review", "verify"]);
  assert.equal(f.git("show", task.head + ":README.md"), "initial\nitem 83");
  assert.equal(task.tokens, 29 * 5);
  assert.equal(task.unknownUsage, 0);
  assert.equal(task.spec.goal, "Record item 83");
});
