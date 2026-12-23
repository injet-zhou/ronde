import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, lstatSync, writeFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { Schema as S } from "effect";
import { isDeepStrictEqual } from "node:util";
import { digest } from "./files.ts";
import { lineOutput } from "./process.ts";
import { problem } from "./errors.ts";
import { gitlabInstance, gitlabSettings, gitlabSshHost } from "./hosting.ts";
import { agentStage, driver, model, repositoryAgent, validateAgentModel } from "./execution.ts";
import { mcpPolicy, validateCatalog } from "./mcp-policy.ts";
import { withoutMcpEnvironment } from "./harness.ts";

export { agentFor } from "./execution.ts";

export const text = S.String.check(S.isPattern(/\S/));
const positive = S.Int.check(S.isBetween({ minimum: 1, maximum: 86400 }));
const command = S.NonEmptyArray(text.check(S.isPattern(/^[^\0]*$/)));
const agentSchema = S.Struct({ driver, command, model: S.optionalKey(model) });
const coordinator = S.Struct({
  mode: S.Literals(["observe", "pilot", "adaptive"]),
  maxSeconds: S.optionalKey(S.Int.check(S.isBetween({ minimum: 1, maximum: 31_536_000 }))),
  maxTokens: S.optionalKey(S.Int.check(S.isBetween({ minimum: 1, maximum: 1_000_000_000 }))),
  backoffSeconds: S.optionalKey(positive),
  stallSeconds: S.optionalKey(positive),
  releases: S.optionalKey(
    S.Array(
      S.Struct({
        signature: S.String.check(S.isPattern(/^[a-f0-9]{64}$/)),
        revision: S.String.check(S.isPattern(/^[a-f0-9]{40}([a-f0-9]{24})?$/)),
        at: text,
      }),
    ),
  ),
});
const stageSchema = S.Struct({
  driver: S.optionalKey(driver),
  command: S.optionalKey(command),
  model: S.optionalKey(model),
});
export type AgentConfig = typeof agentSchema.Type;
const configSchema = S.Struct({
  repo: S.String.check(S.isPattern(/^[\w.-]+(?:\/[\w.-]+)+$/)),
  base: text,
  remote: S.String.check(S.isPattern(/^[a-zA-Z0-9][\w.-]*$/)),
  label: text,
  forge: S.Literals(["github", "gitlab", "local"]),
  gitlabUrl: S.optionalKey(text),
  gitlabSshHost: S.optionalKey(text),
  maxWorkers: S.Int.check(S.isBetween({ minimum: 1, maximum: 100 })),
  maxRepairs: S.Int.check(S.isBetween({ minimum: 0, maximum: 100 })),
  pollSeconds: positive,
  timeoutSeconds: positive,
  stageTimeoutSeconds: S.optionalKey(S.Record(agentStage, S.optionalKey(positive))),
  agent: agentSchema,
  coordinator: S.optionalKey(coordinator),
  mcp: S.optionalKey(mcpPolicy),
  stageAgents: S.optionalKey(S.Record(agentStage, S.optionalKey(stageSchema))),
  checks: S.Array(
    S.Struct({
      name: text,
      command,
      retest: S.optionalKey(command),
      kind: S.optionalKey(S.Literals(["setup", "check"])),
      incompleteExitCodes: S.optionalKey(
        S.Array(S.Int.check(S.isBetween({ minimum: 1, maximum: 255 }))),
      ),
    }),
  ),
  verifySkill: S.optionalKey(S.NullOr(text)),
  featureMap: S.NullOr(text),
  verificationPaths: S.Array(text),
  worktreeRoot: S.optionalKey(text),
  sandbox: S.optionalKey(S.Literals(["auto", "bwrap", "off"])),
  strictBaseRevalidation: S.optionalKey(S.Boolean),
  parallelVerify: S.optionalKey(S.Boolean),
  ruleApprovalMode: S.optionalKey(S.Literals(["gate", "evidence"])),
  riskPolicy: S.optionalKey(
    S.Struct({
      lowMaxFiles: S.optionalKey(S.Int.check(S.isBetween({ minimum: 0, maximum: 50 }))),
      lowMaxLines: S.optionalKey(S.Int.check(S.isBetween({ minimum: 0, maximum: 1000 }))),
      highPaths: S.optionalKey(S.Array(text)),
      lowFastTrack: S.optionalKey(S.Boolean),
    }),
  ),
  remoteChecks: S.Boolean,
  requiredContexts: S.optionalKey(S.Array(text)),
});
export type Config = typeof configSchema.Type;
export type Project = Config & {
  root: string;
  data: string;
  configPath: string;
  trees: string;
  policyKey: string;
  configChanged: AbortSignal;
  assertConfig: () => void;
};

function localGit(cwd: string, ...args: string[]) {
  return lineOutput(
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
      env: { ...withoutMcpEnvironment(), GIT_NO_LAZY_FETCH: "1" },
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
}

export function locate(cwd: string, config?: string) {
  const root = localGit(cwd, "rev-parse", "--show-toplevel");
  const data = join(
    localGit(root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "ronde",
  );
  return { root, data, configPath: config ? resolve(cwd, config) : join(data, "config.json") };
}
type Location = ReturnType<typeof locate>;

function readPolicy(raw: unknown, root: string): Config {
  let policy: Config;
  try {
    policy = S.decodeUnknownSync(configSchema)(raw, { onExcessProperty: "error" });
  } catch (error) {
    if (raw && typeof raw === "object" && "mcp" in raw)
      throw problem("仓库配置不符合格式，请核对 mcp.servers 和其他策略字段");
    throw error;
  }
  if (policy.mcp) validateCatalog(policy.mcp.servers);
  validateAgentModel(policy.agent);
  if (policy.coordinator?.releases?.some((r) => !Number.isFinite(Date.parse(r.at))))
    throw problem("改进发布时间无效");
  for (const stage of agentStage.literals) repositoryAgent(policy, stage);
  if (
    policy.forge !== "gitlab" &&
    (policy.repo.split("/").length !== 2 ||
      policy.gitlabUrl !== undefined ||
      policy.gitlabSshHost !== undefined)
  )
    throw problem("多级命名空间、gitlabUrl 和 gitlabSshHost 仅适用于 GitLab");
  const sshHost = gitlabSshHost(policy.gitlabSshHost, policy.gitlabUrl);
  if (policy.repo.split("/").some((s) => s === "." || s === "..")) throw problem("仓库名无效");
  if (localGit(root, "check-ref-format", "--branch", policy.base) !== policy.base)
    throw problem("使用具体的目标分支名");
  if (new Set(policy.checks.map((c) => c.name)).size !== policy.checks.length)
    throw problem("检查名称不能重复");
  if (policy.checks.some((c) => c.kind === "setup" && c.retest))
    throw problem("准备步骤不能配置定向复测");
  if (!policy.remoteChecks && policy.requiredContexts?.length)
    throw problem("requiredContexts 需要启用 remoteChecks");
  const path = (file: string) => {
    const normalized = posix.normalize(file).replace(/\/$/, "");
    if (
      isAbsolute(file) ||
      /[\x00-\x1f\\]/.test(file) ||
      normalized === "." ||
      normalized.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
    )
      throw problem("配置中的验证文件必须位于仓库内 " + file);
    return normalized;
  };
  const verifySkill = policy.verifySkill ? path(policy.verifySkill) : null;
  if (verifySkill && !/(^|\/)verify-[^/]+\/SKILL\.md$/.test(verifySkill))
    throw problem("verifySkill 必须指向仓库内的 verify-xxx/SKILL.md");
  return {
    ...policy,
    ...(sshHost ? { gitlabSshHost: sshHost } : {}),
    ...(policy.forge === "gitlab"
      ? { gitlabUrl: gitlabInstance(policy.gitlabUrl) }
      : { repo: policy.repo.toLowerCase() }),
    verifySkill,
    verificationPaths: policy.verificationPaths.map(path),
    featureMap: policy.featureMap ? path(policy.featureMap) : null,
  };
}

export function checkGap(p: Config) {
  if (!p.checks.length) return "尚未配置仓库必需检查 checks";
  if (p.checks.every((check) => check.kind === "setup"))
    return "仅配置了 setup 准备步骤，请至少添加一项仓库必需检查";
  return undefined;
}

function policyKey(p: Config) {
  // Time limits belong to the individual dispatch key. Changing them
  // doesn't invalidate completed checks or a previously approved patch.
  // Only old policies whose stage now inherits a previously omitted model
  // need a new key. Unchanged policies can still recover old receipts.
  const inheritsStageModel =
    p.agent.model &&
    Object.values(p.stageAgents ?? {}).some(
      (a) => a?.driver === p.agent.driver && a.model === undefined,
    );
  return digest([
    p.base,
    p.remote,
    p.forge,
    ...(p.gitlabUrl ? [p.gitlabUrl] : []),
    ...(p.gitlabSshHost ? [p.gitlabSshHost] : []),
    p.agent.driver,
    p.agent.command,
    ...(p.agent.model !== undefined ? [p.agent.model] : []),
    ...(inheritsStageModel ? ["inherit-stage-model"] : []),
    ...(p.stageAgents ? [p.stageAgents] : []),
    ...(p.mcp ? [p.mcp] : []),
    p.checks,
    p.verifySkill,
    p.featureMap,
    p.verificationPaths,
    p.remoteChecks,
    p.requiredContexts,
  ]);
}

export function load(location: Location): Project {
  if (!existsSync(location.configPath)) throw problem("尚未配置，请先执行 ronde init");
  // A long-lived controller must not follow a directory replacement merely
  // because another clone has the same policy file at the same path.
  const directories = [location.root, dirname(location.data)];
  if (existsSync(location.data)) directories.push(location.data);
  const identity = () =>
    directories
      .map((path) => {
        const { dev, ino } = statSync(path, { bigint: true });
        return dev + "/" + ino;
      })
      .join(" ");
  const original = identity();
  let source = readFileSync(location.configPath, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    // A JSON syntax error can quote credentials or part of a server command.
    throw problem("仓库配置不是有效的 JSON，请核对 " + location.configPath);
  }
  const policy = readPolicy(raw, location.root);
  // Each controller uses one immutable policy. Never pick up a different
  // command or repository half way through a run. Reformatting is harmless.
  const changed = new AbortController();
  const assertConfig = () => {
    if (!changed.signal.aborted) {
      try {
        if (identity() !== original) throw Error();
        const next = readFileSync(location.configPath, "utf8");
        if (next === source) return;
        if (isDeepStrictEqual(raw, JSON.parse(next))) {
          source = next;
          return;
        }
      } catch {
        // Missing or temporarily invalid files cannot confirm the old policy.
      }
      changed.abort(
        problem("配置已变更或无法读取，已停止派发。请核对配置并重新运行 · " + location.configPath),
      );
    }
    throw changed.signal.reason;
  };
  const trees = policy.worktreeRoot
    ? resolve(location.root, policy.worktreeRoot)
    : join(dirname(location.root), ".ronde", basename(location.root));
  return {
    ...location,
    ...policy,
    trees,
    policyKey: policyKey(policy),
    assertConfig,
    configChanged: changed.signal,
  };
}

export const githubRepository = (url: string) =>
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(url)?.[1]
    ?.toLowerCase();

function inferRepository(
  root: string,
  options: { repo?: string; forge?: string; "gitlab-url"?: string; "gitlab-ssh-host"?: string },
) {
  let origin = "";
  try {
    origin = localGit(root, "remote", "get-url", "origin");
  } catch {
    // A repository may not yet have a configured remote.
  }
  const gitlab = gitlabSettings(origin, {
    forge: options.forge,
    repo: options.repo,
    gitlabUrl: options["gitlab-url"],
    gitlabSshHost: options["gitlab-ssh-host"],
  });
  if (gitlab) return gitlab;
  const repo = options.repo ?? githubRepository(origin);
  if (!repo) throw problem("无法从 origin 推断仓库，请指定 --repo owner/name 或 --forge gitlab");
  return { forge: "github", repo };
}

function inferBase(root: string) {
  try {
    const prefix = "refs/remotes/origin/";
    const ref = localGit(root, "symbolic-ref", prefix + "HEAD");
    if (ref.startsWith(prefix)) return ref.slice(prefix.length);
  } catch {
    // Locally created repositories often have no origin/HEAD.
  }
  return localGit(root, "branch", "--show-current") || "main";
}

export const skillDirs = [".agents/skills", ".claude/skills", ".codex/skills", "skills"];
export const verificationCandidates = (paths: string[]) =>
  paths.filter((path) =>
    skillDirs.some(
      (dir) =>
        path.startsWith(dir + "/") && /^verify-[^/]+\/SKILL\.md$/.test(path.slice(dir.length + 1)),
    ),
  );

// Never check out another branch or interpret a work-in-progress manifest
// from an unrelated feature branch as the target's commands.
function discover(root: string, base: string, verify?: string) {
  const current = localGit(root, "branch", "--show-current") === base;
  const maps = ["FEATURE_MAP.md", "docs/FEATURE_MAP.md"];
  if (verify) maps.push(join(dirname(verify), "FEATURE_MAP.md"));
  const paths = ["package.json", ...skillDirs, ...maps].map((p) => ":(literal)" + p);
  let detectedFrom: string | null = current ? "worktree" : null;
  let files: string[] = [];
  let manifest: string | undefined;
  if (current) {
    files = localGit(
      root,
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...paths,
    )
      .split("\0")
      .filter((p) => p && lstatSync(join(root, p), { throwIfNoEntry: false })?.isFile());
    if (files.includes("package.json")) manifest = readFileSync(join(root, "package.json"), "utf8");
  } else {
    for (const ref of ["refs/remotes/origin/" + base, "refs/heads/" + base]) {
      let hash: string;
      try {
        hash = localGit(root, "show-ref", "--verify", "--hash", ref);
      } catch {
        continue;
      }
      const entries = localGit(root, "ls-tree", "-rz", hash, "--", ...paths)
        .split("\0")
        .filter((row) => /^100(?:644|755) blob /.test(row));
      files = entries.map((row) => row.slice(row.indexOf("\t") + 1));
      if (files.includes("package.json"))
        manifest = localGit(root, "cat-file", "blob", hash + ":package.json");
      detectedFrom = ref;
      break;
    }
  }
  const scripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts;
  const checks = scripts?.check
    ? [{ name: "check", command: ["npm", "run", "check"] }]
    : scripts?.test
      ? [{ name: "test", command: ["npm", "test"] }]
      : [];
  const skills = verificationCandidates(files);
  const verifySkill = verify ?? (skills.length === 1 ? skills[0]! : null);
  if (!verify && verifySkill) maps.push(join(dirname(verifySkill), "FEATURE_MAP.md"));
  const featureMap = maps.find((path) => files.includes(path)) ?? null;
  return { checks, verifySkill, featureMap, detectedFrom };
}

export function initialize(
  loc: Location,
  options: {
    repo?: string;
    base?: string;
    label?: string;
    verify?: string;
    coordinator?: string;
    forge?: string;
    "gitlab-url"?: string;
    "gitlab-ssh-host"?: string;
    agent?: string;
    model?: string;
  },
) {
  const { root, configPath } = loc;
  const driver = options.agent ?? "codex";
  if (!["codex", "pi", "opencode"].includes(driver))
    throw problem("--agent 请选择 codex、pi 或 opencode");
  const base = options.base ?? inferBase(root);
  const { checks, verifySkill, featureMap, detectedFrom } = discover(root, base, options.verify);
  const config = readPolicy(
    {
      ...inferRepository(root, options),
      base,
      remote: "origin",
      label: options.label ?? "agent-ready",
      ...(options.coordinator ? { coordinator: { mode: options.coordinator } } : {}),
      maxWorkers: 10,
      maxRepairs: 2,
      pollSeconds: 60,
      timeoutSeconds: 1800,
      agent: {
        driver,
        command: [driver],
        ...(options.model !== undefined ? { model: options.model } : {}),
      },
      checks,
      verifySkill,
      featureMap,
      verificationPaths: [],
      remoteChecks: true,
      requiredContexts: [],
    },
    root,
  );
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return {
    config: configPath,
    detectedFrom,
    repo: config.repo,
    forge: config.forge,
    gitlabUrl: config.gitlabUrl,
    gitlabSshHost: config.gitlabSshHost,
    base: config.base,
    label: config.label,
    agent: config.agent,
    coordinator: config.coordinator?.mode,
    verifySkill: config.verifySkill,
    featureMap: config.featureMap,
    checks: config.checks.map((c) => c.name),
  };
}
