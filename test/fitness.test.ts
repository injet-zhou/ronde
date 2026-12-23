import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentCommand, agentEnvironment, executionEnvironment } from "../src/harness.ts";
import { green, review, verification, worker } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("fitness: constitution files exist, stay concise, and share one source of truth", () => {
  const agentsPath = join(repoRoot, "AGENTS.md");
  const claudePath = join(repoRoot, "CLAUDE.md");
  assert.equal(existsSync(agentsPath), true, "missing root AGENTS.md constitution");
  assert.equal(existsSync(claudePath), true, "missing root CLAUDE.md pointer");

  const agents = readFileSync(agentsPath, "utf8");
  const lines = agents.split(/\r?\n/).length;
  assert.ok(lines <= 160, `AGENTS.md grew too long (${lines} lines > 160); keep rules sharp`);
  assert.match(agents, /最大化交付正确性/);
  assert.match(agents, /最小化人类注意力打断/);
  assert.match(agents, /最小化端到端延迟与 Token 消耗/);

  const claude = readFileSync(claudePath, "utf8");
  assert.match(claude, /AGENTS\.md/);
});

test("fitness: security boundary — no host bash for file-tools-only drivers and secrets stripped from checks", () => {
  const pi = { driver: "pi" as const, command: ["pi"] as const };
  const oc = { driver: "opencode" as const, command: ["opencode"] as const };

  for (const writable of [false, true]) {
    for (const flag of [false, true]) {
      const piCmd = agentCommand(pi, writable, [], flag);
      const tools = piCmd[piCmd.indexOf("--tools") + 1] ?? "";
      assert.equal(tools.split(",").includes("bash"), false, "Pi must never receive host bash");

      const ocEnv = agentEnvironment(oc, writable, flag);
      const ocCfg = JSON.parse(ocEnv!.OPENCODE_CONFIG_CONTENT!);
      assert.equal(
        ocCfg.permissions.some((entry: { action: string }) => entry.action === "bash"),
        false,
        "OpenCode must never receive host bash",
      );
    }
  }

  const prev = { ...process.env };
  try {
    process.env.GH_TOKEN = "gh-secret";
    process.env.GITLAB_TOKEN = "gl-secret";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh.sock";
    process.env.OPENAI_API_KEY = "oa-secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    const env = executionEnvironment("check");
    for (const key of [
      "GH_TOKEN",
      "GITLAB_TOKEN",
      "SSH_AUTH_SOCK",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      assert.equal(env[key], undefined, `check env leaked ${key}`);
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
    Object.assign(process.env, prev);
  }
});

test("fitness: human interruption & session budget — clear task reaches ready with 0 interruptions and <= 4 LLM sessions", (t) => {
  const f = lab(t, [ticket(1)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);

  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.proposal, undefined, "clear non-rule task must not pause for approval");

  const stages = f.requests().map((r) => r.stage);
  assert.ok(
    stages.length <= 4,
    `clear task exceeded 4-session ceiling (${stages.length}): ${stages.join(", ")}`,
  );
  assert.deepEqual([...new Set(stages)].sort(), ["assess", "implement", "review", "verify"]);
});

test("fitness: correctness vs human friction — non-breaking test refactor causes 0 approvals while broken contract is blocked", (t) => {
  // Case A: refactoring test helper + adding if/for while old contract holds -> 0 human interruptions
  const f1 = lab(t, [ticket(1)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "calc.test.mjs"] }],
    verificationPaths: ["calc.test.mjs"],
  });
  writeFileSync(join(f1.repo, "calc.mjs"), "export const inc = (x) => x + 1;\n");
  writeFileSync(
    join(f1.repo, "calc.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { inc } from "./calc.mjs";',
      'test("inc", () => { assert.equal(inc(1), 2); });',
    ].join("\n") + "\n",
  );
  f1.git("add", ".");
  f1.git("commit", "-qm", "seed calc");
  f1.git("push", "-q", "origin", "main");
  enableVerify(f1);
  f1.setup(
    `
    if (stage === "implement") {
      writeFileSync("calc.mjs", "export const inc = (x) => x + 1;\\nexport const dec = (x) => x - 1;\\n");
      reply({ summary: "add dec", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      writeFileSync("calc.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { inc, dec } from "./calc.mjs";',
        'const eq = (a, b) => assert.equal(a, b);',
        'test("inc", () => { eq(inc(1), 2); });',
        'test("dec", () => { for (const [x, y] of [[2, 1]]) { if (y > 0) eq(dec(x), y); } });',
      ].join("\\n") + "\\n");
      reply({
        summary: "refactor helper and add dec coverage",
        gaps: [],
        changes: [{ path: "calc.test.mjs", requirementIds: ["A1"], description: "dec", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [okTask] = JSON.parse(f1.cli("run", "--json"));
  assert.equal(okTask.status, "ready", okTask.message);

  // Case B: breaking old contract -> MUST intercept with decision
  const f2 = lab(t, [ticket(2)], {
    checks: [{ name: "unit", command: [process.execPath, "--test", "calc.test.mjs"] }],
    verificationPaths: ["calc.test.mjs"],
  });
  writeFileSync(join(f2.repo, "calc.mjs"), "export const inc = (x) => x + 1;\n");
  writeFileSync(
    join(f2.repo, "calc.test.mjs"),
    [
      'import { strict as assert } from "node:assert";',
      'import { test } from "node:test";',
      'import { inc } from "./calc.mjs";',
      'test("inc", () => { assert.equal(inc(1), 2); });',
    ].join("\n") + "\n",
  );
  f2.git("add", ".");
  f2.git("commit", "-qm", "seed calc");
  f2.git("push", "-q", "origin", "main");
  enableVerify(f2);
  f2.setup(
    `
    if (stage === "implement") {
      writeFileSync("calc.mjs", "export const inc = (x) => x + 2;\\n");
      reply({ summary: "changed inc behavior", needsRuleUpdate: true, gaps: [] });
    }
    if (stage === "maintain") {
      writeFileSync("calc.test.mjs", [
        'import { strict as assert } from "node:assert";',
        'import { test } from "node:test";',
        'import { inc } from "./calc.mjs";',
        'test("inc", () => { assert.equal(inc(1), 3); });',
      ].join("\\n") + "\\n");
      reply({
        summary: "weakened inc contract",
        gaps: [],
        changes: [{ path: "calc.test.mjs", requirementIds: ["A1"], description: "new expectation", relaxes: false }],
      });
    }
    ` +
      review +
      verification,
  );
  const [blockedTask] = JSON.parse(f2.cli("run", "--json"));
  assert.equal(blockedTask.status, "decision", blockedTask.message);
  assert.match(blockedTask.message, /既有测试在 HEAD 实现上失败/);
});

test("fitness: latency & token scaling — merging 1 of 3 disjoint PRs triggers 0 extra LLM review/verify sessions", (t) => {
  const issues = [1, 2, 3].map((n) =>
    ticket(n, { title: `Isolated file ${n}`, body: `Modify only iso-${n}.txt` }),
  );
  const f = lab(t, issues, { checks: green, maxWorkers: 3 });
  enableVerify(f);
  f.setup(
    `
    if (stage === "assess") {
      reply({ ...assessment, draft: { ...draft, scope: ["iso-" + issue.number + ".txt"] } });
    }
    if (stage === "implement") {
      writeFileSync("iso-" + issue.number + ".txt", "v" + issue.number + "\\n");
      reply({ summary: "isolated edit " + issue.number, gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const before = JSON.parse(f.cli("run", "--json"));
  assert.ok(before.every((item: { status: string }) => item.status === "ready"));
  const llmBefore = f.requests().filter((r) => r.stage === "review" || r.stage === "verify").length;
  assert.equal(llmBefore, 6);

  const first = before.find((item: { issue: { number: number } }) => item.issue.number === 1);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", first.head, first.base);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...first.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );

  const after = JSON.parse(f.cli("run", "--json"));
  assert.equal(
    after.filter((item: { status: string }) => item.status === "ready").length,
    2,
  );
  const llmAfter = f.requests().filter((r) => r.stage === "review" || r.stage === "verify").length;
  assert.equal(llmAfter, llmBefore, "disjoint base advance regressed into redundant LLM re-reviews");
});

test("fitness: anti-drift static guards — removed dead-weight modules stay deleted and advance loop avoids per-step fresh()", () => {
  for (const forbidden of [
    "src/guardian.ts",
    "src/guardian-opencode.ts",
    "src/coordinator-agent.ts",
  ]) {
    assert.equal(
      existsSync(join(repoRoot, forbidden)),
      false,
      `removed low-ROI module must not be resurrected: ${forbidden}`,
    );
  }

  const engine = readFileSync(join(repoRoot, "src/engine.ts"), "utf8");
  const loopMatch = /while \(t\.status === "queued" && !stop\.aborted\) \{([\s\S]*?)^\s*\}/m.exec(
    engine,
  );
  assert.ok(loopMatch, "could not locate advance() main loop in src/engine.ts");
  assert.equal(
    /\bfresh\s*\(/.test(loopMatch[1]!),
    false,
    "advance() loop must not re-introduce per-step remote fresh() polling",
  );

  const verifySkill = readFileSync(join(repoRoot, "skills/verify-ronde/SKILL.md"), "utf8");
  assert.equal(
    /test:guardian/.test(verifySkill),
    false,
    "skills/verify-ronde/SKILL.md still references deleted test:guardian",
  );
  assert.match(verifySkill, /AGENTS\.md/);
});
