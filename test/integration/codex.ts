import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { entrypoint, local, ticket, enableVerify } from "../fixture.ts";
import { green } from "../actors.ts";
import { offlineCodex } from "./provider.ts";

test("the installed Codex CLI delivers a checked patch and independent reports using an isolated offline provider", async (t) => {
  const f = local(t, [ticket(83)], { timeoutSeconds: 30, checks: green });
  enableVerify(f);
  const reviewDenial = "Offline reviewer declined this test request.";
  const { env, calls, unexpected } = await offlineCodex(
    t,
    f.root,
    ({ request, body, iteration, reply, shell, tool }) => {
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
      if (request.stage === "assess") {
        if (iteration === 1) return shell("git rev-parse HEAD && cat README.md");
        const last = body.input.findLast(
          (i: { type: string }) => i.type === "function_call_output",
        );
        if (iteration === 2) {
          assert.ok(last.output.includes(request.head), last.output);
          assert.match(last.output, /initial/);
          return shell("printf forbidden > README.md");
        }
        assert.equal(
          readFileSync(join(f.root, ".ronde", "project", "issue-83", "README.md"), "utf8"),
          "initial\n",
        );
        if (iteration === 3)
          return tool("exec_command", {
            cmd: "cat README.md",
            login: false,
            sandbox_permissions: "require_escalated",
            justification: "Exercise automatic review in the local fixture?",
          });
        assert.ok(last.output.includes(reviewDenial), last.output);
        return reply(assessment);
      }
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
    reviewDenial,
  );
  const config = join(env.CODEX_HOME, "config.toml");
  writeFileSync(
    config,
    'approval_policy = "on-request"\napprovals_reviewer = "auto_review"\n' +
      readFileSync(config, "utf8"),
  );
  const runtime = join(f.root, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  const result = await promisify(execFile)(process.execPath, [entrypoint, "run", "--json"], {
    cwd: f.repo,
    env: { ...env, XDG_RUNTIME_DIR: runtime },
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
  assert.deepEqual(calls, [
    "assess",
    "assess",
    "assess",
    "assess",
    "implement",
    "implement",
    "review",
    "verify",
  ]);
  assert.deepEqual(readdirSync(runtime), []);
  for (const { dir } of task.agentRuns)
    assert.doesNotMatch(
      readFileSync(join(dir, "stderr.log"), "utf8"),
      /Cannot create Codex helper binaries|ask a human for approval|approval request failed/,
    );
  assert.equal(f.git("show", task.head + ":README.md"), "initial\nitem 83");
  assert.equal(task.tokens, 29 * calls.length);
  assert.equal(task.unknownUsage, 0);
  assert.equal(task.spec.goal, "Record item 83");
});

test("Codex gets a strict question ID schema for refinement and asks each decision once", async (t) => {
  const f = local(t, [ticket(84)], { timeoutSeconds: 30 });
  const draft = {
    goal: "Simplify the editor",
    scope: ["README.md"],
    nonGoals: [],
    questions: ["Who can edit?", "Where after saving?"],
    acceptance: [{ criterion: "editor opens", method: "read file" }],
    preserve: [],
  };
  const { env, calls, unexpected } = await offlineCodex(t, f.root, ({ request, reply }) => {
    if (request.stage === "assess")
      return reply({
        goalClear: true,
        changeClear: false,
        visual: false,
        sources: ["README.md"],
        suggestedDependencies: [],
        draft,
      });
    assert.equal(request.stage, "sharpen");
    assert.deepEqual(request.existingQuestions, [
      { id: "Q1", text: draft.questions[0], answered: false },
      { id: "Q2", text: draft.questions[1], answered: false },
    ]);
    const item = request.outputSchema.properties.draft.properties.questions.items;
    assert.equal(item.type, "object");
    assert.equal(item.additionalProperties, false);
    assert.deepEqual(item.required, ["id", "text"]);
    assert.deepEqual(item.properties.id.anyOf, [
      { type: "string", enum: ["Q1", "Q2"] },
      { type: "null" },
    ]);
    return reply({
      draft: { ...draft, questions: [{ id: "Q2", text: "Which page opens after saving?" }] },
      currentPath: "editor",
      proposal: "save",
      comparison: "count",
      page: "/editor",
      directions: [],
    });
  });
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [entrypoint, "run", "--plan", "--json"],
    {
      cwd: f.repo,
      env,
      timeout: 45000,
    },
  );
  assert.deepEqual(unexpected, []);
  assert.deepEqual(calls, ["assess", "sharpen"]);
  const [task] = JSON.parse(stdout);
  assert.equal(task.status, "decision", task.message);
  assert.deepEqual(task.spec.questions, ["Who can edit?", "Which page opens after saving?"]);
});
