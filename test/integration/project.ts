// Exercise Ronde against a copy of its own current source tree. The only
// changes made by the installed CLI are in disposable Git worktrees.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Task, TaskView } from "../../src/model.ts";
import { quote } from "../../src/presentation.ts";
import { entrypoint, type lab } from "../fixture.ts";
import type { offlineGitHub } from "./offline-github.ts";
import { offlineCodex } from "./provider.ts";

const root = resolve(import.meta.dirname, "../..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
const example = "ronde run --plan --report --active";
const featureMap = "docs/FEATURE_MAP.md";
const assertion = "test/first-planning-example.test.ts";
const skill = "skills/verify-ronde/SKILL.md";
const cli = "node dist/cli.js";
const evaluate = (program: string) => "node --input-type=module -e " + quote(program);
const regression = `import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("first planning example in both help formats", () => {
  const help = (...args: string[]) =>
    execFileSync(process.execPath, ["dist/cli.js", "--help", ...args], { encoding: "utf8" });
  assert.ok(help().includes("${example}"));
  assert.ok(JSON.parse(help("--json")).usage.includes("${example}"));
});
`;
export const projectIssue = {
  title: "在使用帮助里给出首次规划示例",
  body:
    "把首次规划示例加到 CLI 的使用帮助中，保持命令行参数兼容。\n- [ ] 文本与 JSON 帮助都包含 " +
    example +
    "\n- [ ] 保留原来的版本输出",
};

export async function projectWorkflow(t: TestContext, f: ReturnType<typeof lab>) {
  const paths = [
    "src",
    "scripts",
    "test",
    "examples",
    "skills",
    "assets",
    "docs",
    "README.md",
    "AGENTS.md",
    ".gitignore",
    ".prettierrc.json",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.build.json",
  ];
  for (const path of paths) cpSync(join(root, path), join(f.repo, path), { recursive: true });
  mkdirSync(join(f.repo, "skills/verify-ronde"), { recursive: true });
  writeFileSync(join(f.repo, skill), cli + " --help --json\n" + cli + " --version\n");
  writeFileSync(join(f.repo, featureMap), "CLI-01 · --help / --version\n");
  f.git("add", "--all");
  f.git("commit", "-qm", "Import the Ronde project fixture");
  f.git("push", "-q", "origin", "main");
  f.configure({
    agent: { driver: "codex", command: ["codex"] },
    verifySkill: skill,
    featureMap,
    verificationPaths: [assertion],
    timeoutSeconds: 360,
    checks: [
      {
        name: "prepare",
        kind: "setup",
        command: [
          process.execPath,
          "--input-type=module",
          "-e",
          `import {cpSync,existsSync,realpathSync,accessSync} from "node:fs";if(!existsSync("node_modules"))cpSync(realpathSync(${JSON.stringify(join(root, "node_modules"))}),"node_modules",{recursive:true,verbatimSymlinks:true});for(const file of [".bin/tsc","effect/package.json","saxes/package.json","xmlchars/package.json"])accessSync("node_modules/"+file);`,
        ],
      },
      { name: "check", command: ["npm", "run", "check"] },
    ],
  });
  const report = {
    status: "passed",
    summary: "命令输出符合需求",
    findings: [],
    risks: [],
    gaps: [],
  };
  return offlineCodex(t, f.root, ({ request, body, iteration, reply, shell }) => {
    const outputs = body.input.filter((m: { type: string }) => m.type === "function_call_output");
    const transcript = JSON.stringify(outputs);
    assert.equal(request.original.body, projectIssue.body);
    switch (request.stage) {
      case "assess":
        if (iteration === 1)
          return shell("grep -F 'ronde demo' src/args.ts && grep -F 'usage: help' src/cli.ts");
        assert.match(transcript, /ronde demo/);
        assert.match(transcript, /usage: help/);
        return reply({
          goalClear: true,
          changeClear: true,
          visual: false,
          sources: ["src/args.ts", "src/cli.ts"],
          suggestedDependencies: [],
          draft: {
            goal: projectIssue.title,
            scope: ["帮助文本"],
            nonGoals: ["修改默认参数"],
            questions: [],
            acceptance: [{ criterion: "文本和 JSON 帮助包含相同示例", method: "执行两种帮助命令" }],
            preserve: [{ criterion: "保留版本输出", method: "比对 package.json" }],
          },
        });
      case "implement":
        if (iteration === 1)
          return shell(
            evaluate(`
          import { readFileSync, writeFileSync } from "node:fs";
          const file="src/args.ts";
          const old=readFileSync(file,"utf8");
          const anchor='  "  ronde demo';
          if (!old.includes(anchor)) throw Error("help anchor not found");
          writeFileSync(file,old.replace(anchor,'  "  首次规划示例    ${example}",\\n'+anchor));
          console.log("example added");
        `),
          );
        assert.match(transcript, /example added/);
        return reply({ summary: "在帮助页增加一条示例", gaps: [], needsRuleUpdate: false });
      case "review":
        assert.equal(request.skill.name, "interrogate");
        assert.ok(request.diff.includes(example));
        if (iteration === 1 || iteration === 3)
          return shell(cli + " --help --json && " + cli + " --version");
        assert.ok(transcript.includes(example));
        assert.ok(transcript.includes(version));
        if (iteration === 4) assert.ok(request.diff.includes(assertion));
        return reply({
          ...report,
          features: ["CLI-01"],
          probes: [{ steps: "先加 --help 再加 --json", expected: example, actual: example }],
        });
      case "maintain":
        assert.equal(request.skill.name, "maintain-verification-skill");
        assert.ok(request.featureMap.includes("CLI-01"));
        if (iteration === 1)
          return shell(
            evaluate(`
          import {appendFileSync,writeFileSync} from "node:fs";
          appendFileSync("${featureMap}","\\nCLI-01 · 核对首次规划示例 ${example}。\\n");
          writeFileSync("${assertion}",${JSON.stringify(regression)});
          console.log("coverage recorded");
        `),
          );
        assert.match(transcript, /coverage recorded/);
        return reply({
          summary: "核对帮助示例并补充回归",
          gaps: [],
          changes: [featureMap, assertion].map((path) => ({
            path,
            requirementIds: ["I1", "A1"],
            description: "覆盖两种帮助格式",
            relaxes: false,
          })),
        });
      case "verify":
        assert.equal(request.skill.name, "verify-ronde");
        assert.deepEqual(
          request.requirements.map((r: { id: string }) => r.id),
          ["I0", "I1", "I2", "A1", "P1"],
        );
        if (iteration === 1)
          return shell(cli + " --help && " + cli + " --json --help && " + cli + " --version");
        assert.equal(transcript.split(example).length - 1, 2);
        assert.ok(transcript.includes(version));
        return reply({
          ...report,
          items: request.requirements.map(({ id }: { id: string }) => {
            const keep = ["I2", "P1"].includes(id);
            return {
              id,
              status: "passed",
              method: keep ? cli + " --version" : cli + " --help / --json --help",
              observed: keep ? "版本保持一致" : "两种帮助均含示例",
              evidence: keep ? version : example,
            };
          }),
        });
      default:
        throw Error("unexpected stage " + request.stage);
    }
  });
}

// Terminate only the test controller. The real project build, its
// supervisor and the two local API fixtures are kept alive.
export async function interruptProjectCheck(
  f: ReturnType<typeof lab>,
  fixture: Awaited<ReturnType<typeof offlineGitHub>>,
) {
  const { env, json } = fixture;
  await json("sync");
  const child = spawn(process.execPath, [entrypoint, "run"], { cwd: f.repo, env, stdio: "ignore" });
  const exited = once(child, "exit");
  const timeout = Date.now() + 90000;
  let dir: string;
  try {
    for (;;) {
      const task = await json<TaskView>("show", "7");
      if (
        task.phase === "check" &&
        task.checks?.items[0]?.status === "passed" &&
        task.pending &&
        existsSync(join(task.pending.dir, "command.json"))
      ) {
        dir = task.pending.dir;
        assert.deepEqual(JSON.parse(readFileSync(join(dir, "job.json"), "utf8")).command, [
          "npm",
          "run",
          "check",
        ]);
        break;
      }
      assert.ok(
        Date.now() < timeout && child.exitCode === null && !child.signalCode,
        task.message || "project check did not start",
      );
      await wait(150);
    }
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal((await exited)[1], "SIGKILL");
  } finally {
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGTERM");
      await exited;
    }
  }
  const [held] = await json<TaskView[]>("run");
  assert.equal(held?.pending?.dir, dir);
  assert.equal(held.running, true);
  assert.equal(held.recovery, "detached");
  assert.equal(held.pending?.checkName, "check");
  assert.equal(fixture.rows[0]!.created, 0);
  const limit = Date.now() + 380000;
  const receipt = join(dir, "exit.json");
  while (!existsSync(receipt) || (await json<TaskView>("show", "7")).running) {
    assert.ok(Date.now() < limit, "waiting for the detached check receipt");
    await wait(500);
  }
  assert.equal((await json<TaskView>("show", "7")).recovery, "receipt");
  const result = JSON.parse(readFileSync(receipt, "utf8"));
  if (result.code !== 0 || result.error) {
    const log = readFileSync(join(dir, "stdout.log"), "utf8");
    const stderr = readFileSync(join(dir, "stderr.log"), "utf8");
    const failure = log.match(/✖ failing tests:|not ok \d+/);
    const excerpt = failure ? log.slice(failure.index, failure.index! + 2000) : log.slice(-1500);
    assert.fail(
      [
        "Detached project check failed",
        result.error,
        result.code,
        excerpt,
        stderr.slice(-512),
      ].join("\n"),
    );
  }
  return dir;
}

export function assertProjectResult(
  t: TestContext,
  f: ReturnType<typeof lab>,
  task: Task,
  calls: string[],
  interrupted?: string,
) {
  assert.deepEqual(calls.slice(0, -4), [
    "assess",
    "assess",
    "implement",
    "implement",
    "review",
    "review",
    "maintain",
    "maintain",
  ]);
  assert.deepEqual(calls.slice(-4).sort(), ["review", "review", "verify", "verify"]);
  assert.equal(task.review?.head, task.head);
  assert.equal(task.verification?.head, task.head);
  assert.equal(task.repairs, 0);
  assert.equal(task.maintenance?.candidate, task.head);
  assert.equal(task.checks?.head, task.head);
  assert.equal(task.checks?.items.length, 2);
  const result = task.checks?.items.at(-1);
  assert.equal(result?.status, "passed");
  const history = JSON.parse(f.cli("history", String(task.issue.number), "--json")) as {
    detail: string;
  }[];
  if (interrupted) {
    assert.equal(history.filter((e) => e.detail.startsWith("启动 check · ")).length, 4);
    assert.ok(
      history.some(
        (e) => e.detail.startsWith("检查通过 · check · ") && e.detail.endsWith(interrupted),
      ),
    );
    t.diagnostic("The original project check was accepted once after SIGKILL");
  }
  const counts = history
    .filter((event) => event.detail.startsWith("检查通过 · check · "))
    .map((event) => {
      const dir = event.detail.split(" · ").at(-1)!;
      const log = readFileSync(join(dir, "stdout.log"), "utf8");
      const count = Number(log.match(/(?:ℹ|#) pass (\d+)/)?.[1]);
      assert.ok(count > 0, log.slice(-380));
      assert.match(log, /(?:ℹ|#) fail 0/);
      return count;
    });
  assert.equal(counts.length, 2);
  assert.equal(counts[1], counts[0]! + 1);
  t.diagnostic("npm run check passed twice, " + counts.join(" and ") + " tests");
  assert.ok(f.git("show", task.head + ":" + assertion).includes(example));
  assert.ok(f.git("show", task.head + ":src/args.ts").includes(example));
  assert.equal(f.git("rev-list", "--count", task.base + ".." + task.head), "2");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.match(task.pull!.body, /CLI|帮助/);
}
