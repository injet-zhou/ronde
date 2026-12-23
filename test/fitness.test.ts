import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentCommand, agentEnvironment, executionEnvironment } from "../src/harness.ts";
import { green, review, verification, worker } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";
import { ghFlow } from "./github-fixture.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("fitness: keep strict compiler checks enabled in the check and build targets", () => {
  const read = (name: string) => JSON.parse(readFileSync(join(repoRoot, name), "utf8"));
  const config = read("tsconfig.json");
  const build = read("tsconfig.build.json");
  assert.equal(build.extends, "./tsconfig.json");
  for (const flag of [
    "strict",
    "noUncheckedIndexedAccess",
    "noImplicitOverride",
    "noImplicitReturns",
    "noFallthroughCasesInSwitch",
    "noUnusedLocals",
    "noUnusedParameters",
  ]) {
    assert.equal(config.compilerOptions[flag], true, flag);
    assert.equal(build.compilerOptions[flag] ?? config.compilerOptions[flag], true, flag);
  }
});

test("fitness: a sequence of local checks never polls the forge between stages", (t) => {
  const f = ghFlow(t);
  f.configure({
    maxRepairs: 0,
    checks: Array.from({ length: 6 }, (_, i) => ({
      name: "check-" + i,
      command: [process.execPath, "-e", i === 5 ? "process.exit(1)" : "process.exit(0)"],
    })),
  });
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual", task.message);
  assert.equal(task.checks.items.length, 6);
  const queries = readFileSync(join(f.root, "queries"), "utf8").trim().split("\n");
  assert.deepEqual(
    queries.map((line) => JSON.parse(line).variables.number ?? "scan"),
    ["scan", 7],
  );
  assert.equal(existsSync(join(f.root, "pr.json")), false);
});

test("fitness: root guidance fits the measured minimal context budget", () => {
  const root = readFileSync(join(repoRoot, "AGENTS.md"));
  const { arms, selected } = JSON.parse(
    readFileSync(join(repoRoot, "docs/benchmarks/instructions/results.json"), "utf8"),
  );
  assert.ok(root.toString().trim());
  assert.ok(root.length <= arms[selected].rootBytes, `AGENTS.md uses ${root.length} bytes`);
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
  assert.equal(task.pull.state, "open");
  assert.equal(task.pull.mergedAt, null);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", "main"), task.base);
  for (const report of [task.checks, task.review, task.verification]) {
    assert.equal(report.status, "passed");
    assert.deepEqual(
      [report.base, report.head, report.version],
      [task.base, task.head, task.version],
    );
  }
  assert.equal(JSON.parse(f.cli("audit", "1", "--json")).ok, true);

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

test("fitness: retired orchestration entry points stay removed", () => {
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

  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(pkg.scripts["test:guardian"], undefined);
  assert.equal(pkg.bin.guardian, undefined);
});
