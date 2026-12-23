import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Effect } from "effect";
import { agentCommand, executablePath, executionEnvironment } from "./harness.ts";
import { probeSandbox } from "./sandbox.ts";
import {
  type AgentConfig,
  checkGap,
  skillDirs,
  verificationCandidates,
  type Project,
} from "./config.ts";
import { agentFor, agentStage, repositoryAgent, type AgentStage } from "./execution.ts";
import type { Task } from "./model.ts";
import { readLedger } from "./store.ts";
import { localIssues } from "./forge.ts";
import { attempt, messageOf, problem, type Problem } from "./errors.ts";
import { githubAccess } from "./github.ts";
import { gitlabAccess } from "./gitlab-api.ts";
import { ensureBase, git, remoteBase, validateRemote } from "./git.ts";
import { runProcess } from "./process.ts";
import { committedFile } from "./skills.ts";
import { secretNames } from "./mcp-policy.ts";

type Advisory = { warning: true; message: string };
type Diagnostic = { name: string; ok: boolean; message: string; warning?: true };
const advise = (message: string): Advisory => ({ message, warning: true });

function binary(p: Project, name: string) {
  return attempt(() => {
    const path = executablePath(name, p.root, executionEnvironment("help"));
    if (path) return path;
    throw problem("找不到可执行文件 " + name);
  });
}

// A task can select a driver absent from repository-level diagnostics.
// This probe also runs from the Web reader. Expose neither argv nor PATH.
export function taskDiagnostics(p: Project, t: Task) {
  const env = executionEnvironment("agent");
  const results = agentStage.literals.map<Diagnostic & { stage: AgentStage }>((stage) => {
    const name = "Agent CLI · " + stage;
    if (stage === "verify" && !p.verifySkill)
      return { stage, name, ok: true, message: "未配置 verifySkill，将跳过独立验收" };
    try {
      const { command, driver } = agentFor(p, t, stage);
      const cwd = stage === "maintain" ? t.ruleTree : t.worktree;
      const entry = command[0];
      if (!isAbsolute(entry) && entry.includes("/") && (!cwd || !existsSync(cwd)))
        return { stage, name, ok: true, ...advise(driver + " · 工作目录创建后核对相对路径") };
      const ok = !!executablePath(entry, cwd ?? p.root, env);
      return {
        stage,
        name,
        ok,
        message:
          driver +
          (ok ? " · 已找到可执行文件" : " · 找不到可执行文件，请核对运行进程的 PATH 和仓库命令"),
      };
    } catch (error) {
      return { stage, name, ok: false, message: messageOf(error) };
    }
  });
  return {
    ok: results.every((r) => r.ok),
    config: p.configPath,
    issue: t.issue.number,
    revision: t.revision,
    results,
  };
}

const agentCheck = Effect.fn("doctor.agent")(function* (p: Project, agent: AgentConfig) {
  const { command, driver, model } = agent;
  const path = yield* binary(p, command[0]);
  const label = [path, model].filter(Boolean).join(" · ");
  // Never invoke an arbitrary wrapper with a task or a help option.
  if (driver === "json" || command.length !== 1 || command[0] !== driver) return label;
  const help =
    driver === "codex"
      ? ["exec"]
      : driver === "opencode"
        ? ["run"]
        : ["--offline", "--no-approve", "--no-extensions", "--no-mcp"];
  const args = [driver, ...help, "--help"];
  const result = yield* runProcess(args, {
    cwd: p.root,
    env: executionEnvironment("help"),
    timeoutMs: 10000,
  });
  if (result.code !== 0)
    return yield* problem("无法读取 " + args.join(" ") + " · " + result.stderr.slice(-400));
  const flags = new Set(result.stdout.split(/[\s,=]+/));
  const missing = agentCommand(agent, false).filter(
    (arg) => arg.startsWith("-") && arg.length > 1 && !flags.has(arg),
  );
  if (missing.length)
    return yield* problem("请核对 " + driver + " CLI 版本，帮助缺少 " + missing.join("、"));
  return (
    label +
    (driver === "codex"
      ? " · 支持独立会话、沙箱和结构化输出"
      : " · 独立会话，默认仅文件工具，命令请配置到 checks")
  );
});

const missingSkill = Effect.fn("doctor.missingSkill")(function* (p: Project, target?: string) {
  const message = "未配置 verifySkill，将跳过独立验收";
  if (!target) return message;
  const output = yield* git(
    p.root,
    "ls-tree",
    "-rz",
    "--name-only",
    target,
    "--",
    ...skillDirs.map((d) => ":(literal)" + d),
  );
  const candidates = verificationCandidates(output.split("\0"));
  return candidates.length ? message + "。可选路径\n" + candidates.join("\n") : message;
});

// Literal Git pathspecs can intentionally target a file that will be
// created later, so a missing path is useful advice, not a failed gate.
const verificationPaths = Effect.fn("doctor.verificationPaths")(function* (
  p: Project,
  target: string,
) {
  const configured = p.verificationPaths;
  const paths = configured.length
    ? [...new Set(configured)]
    : ["test", "tests", "__tests__", "e2e"];
  const entries = yield* git(
    p.root,
    "ls-tree",
    "-tz",
    target,
    "--",
    ...paths.map((path) => ":(literal)" + path),
  );
  const modes = new Map<string, string>();
  for (const row of entries.split("\0")) {
    const tab = row.indexOf("\t");
    if (tab >= 0) modes.set(row.slice(tab + 1), row.slice(0, 6));
  }
  if (!configured.length) {
    const candidates = paths.filter((path) => modes.get(path) === "040000");
    return candidates.length
      ? advise(
          "未配置其他验证路径。目标分支有 " +
            candidates.join("、") +
            " 目录，请核对是否需要独立维护。",
        )
      : "未配置其他验证路径";
  }
  const missing = paths.filter(
    (path) => !["040000", "100644", "100755"].includes(modes.get(path) ?? ""),
  );
  return missing.length
    ? advise(
        "目标分支尚无对应的常规文件或目录 " +
          missing.join("、") +
          "。按字面路径匹配，请检查拼写或确认用于新增规则。",
      )
    : paths.join("、");
});

export const diagnose = Effect.fn("diagnose")(function* (p: Project, issue?: number) {
  if (issue !== undefined)
    return yield* attempt(() => {
      const task = readLedger(p, (db) => db?.get(issue));
      if (!task) throw problem("没有任务 #" + issue);
      return taskDiagnostics(p, task);
    });
  const results: Diagnostic[] = [];
  const check = (name: string, test: Effect.Effect<string | Advisory, Problem>) =>
    test.pipe(
      Effect.match({
        onFailure: (e) => {
          results.push({ name, ok: false, message: e.message });
        },
        onSuccess: (message) => {
          results.push({
            name,
            ok: true,
            ...(typeof message === "string" ? { message } : message),
          });
        },
      }),
    );
  yield* check("Git", git(p.root, "--version"));
  yield* check(
    "sandbox",
    attempt(() => {
      const info = probeSandbox(p.sandbox ?? "auto");
      return info.level === "bwrap" ? info.reason : advise(info.reason);
    }),
  );
  yield* check("Git author", git(p.root, "var", "GIT_AUTHOR_IDENT").pipe(Effect.as("可创建提交")));
  yield* check("remote", validateRemote(p).pipe(Effect.as(p.remote + " → " + p.repo)));
  let target: string | undefined;
  const validRemote = results.at(-1)?.ok;
  if (validRemote) {
    yield* check(
      "base",
      remoteBase(p).pipe(
        Effect.flatMap((sha) => ensureBase(p, sha)),
        Effect.map((sha) => {
          target = sha;
          return p.base + " · " + sha.slice(0, 12);
        }),
      ),
    );
  }
  const checkFile = (path: string) =>
    target
      ? committedFile(p.root, target, path).pipe(
          Effect.as(
            repositoryAgent(p, "maintain").driver === "codex" &&
              /^\.(?:agents|codex|aws)\//.test(path)
              ? path + " · Codex 默认只读，规则文件本身的修改可能需人工处理"
              : path,
          ),
        )
      : Effect.fail(problem("目标分支不可用，无法核对 " + path));
  if (p.forge === "github") yield* check("gh", githubAccess(p));
  else if (p.forge === "gitlab") {
    if (validRemote) yield* check("GitLab", gitlabAccess(p));
  } else {
    yield* check(
      "local",
      attempt(() => {
        const path = join(p.data, "forge", "issues.json");
        const issues = localIssues(p);
        return path + " · " + issues.length + " 项";
      }),
    );
  }
  yield* check("Agent CLI", agentCheck(p, p.agent));
  for (const stage of agentStage.literals)
    if (p.stageAgents?.[stage] && (stage !== "verify" || p.verifySkill))
      yield* check("Agent CLI · " + stage, agentCheck(p, repositoryAgent(p, stage)));
  // MCP is opt-in. Missing optional dependencies should not stop tasks
  // which never request them. Never connect to a server during diagnosis.
  for (const server of p.mcp?.servers ?? []) {
    yield* check(
      "MCP · " + server.name,
      Effect.gen(function* () {
        const missing = secretNames(server).filter((key) => !process.env[key]);
        if (missing.length)
          return advise("缺少凭据变量 " + missing.join("、") + "，选择该服务器时将停止执行");
        if ("command" in server) {
          const found = yield* binary(p, server.command[0]).pipe(Effect.isSuccess);
          if (!found) return advise("未找到可执行的 MCP 程序，选择该服务器时将停止执行");
        }
        return [
          "默认关闭",
          server.allowAuto ? "允许协调 Agent 选择" : "仅手动授权",
          "url" in server ? "HTTP" : "stdio",
          server.tools.join("、"),
        ].join(" · ");
      }),
    );
  }
  const gap = checkGap(p);
  if (gap) results.push({ name: "checks", ok: false, message: gap });
  for (const item of p.checks) yield* check("checks · " + item.name, binary(p, item.command[0]));
  yield* check("verifySkill", p.verifySkill ? checkFile(p.verifySkill) : missingSkill(p, target));
  if (p.featureMap) yield* check("featureMap", checkFile(p.featureMap));
  if (target) yield* check("verificationPaths", verificationPaths(p, target));
  return { ok: results.every((r) => r.ok), config: p.configPath, results };
});
