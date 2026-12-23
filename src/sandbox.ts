import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { problem } from "./errors.ts";

export type SandboxMode = "auto" | "bwrap" | "off";
export type IsolationLevel = "bwrap" | "env-only";

export type SandboxProbe = {
  level: IsolationLevel;
  reason: string;
};

const BWRAP = "/usr/bin/bwrap";
let cachedProbe: SandboxProbe | undefined;

export function probeSandbox(mode: SandboxMode = "auto"): SandboxProbe {
  if (mode === "off")
    return { level: "env-only", reason: '配置显式关闭了 OS 沙箱 (sandbox: "off")' };
  if (process.platform !== "linux") {
    const info: SandboxProbe = {
      level: "env-only",
      reason: `当前平台 (${process.platform}) 无 Bubblewrap，降级为环境变量隔离`,
    };
    if (mode === "bwrap") throw problem(info.reason);
    return info;
  }
  if (!cachedProbe) {
    if (!existsSync(BWRAP)) {
      cachedProbe = { level: "env-only", reason: "未找到 /usr/bin/bwrap，降级为环境变量隔离" };
    } else {
      const check = spawnSync(
        BWRAP,
        ["--die-with-parent", "--unshare-all", "--new-session", "--ro-bind", "/", "/", "true"],
        { timeout: 3000, stdio: "ignore" },
      );
      cachedProbe =
        check.status === 0
          ? {
              level: "bwrap",
              reason: "Linux Bubblewrap (独立网络命名空间 / 仅 Worktree 可写 / .git 只读)",
            }
          : {
              level: "env-only",
              reason: "Bubblewrap 用户命名空间不可用，降级为环境变量隔离",
            };
    }
  }
  if (mode === "bwrap" && cachedProbe.level !== "bwrap") throw problem(cachedProbe.reason);
  return cachedProbe;
}

export function resolveGitDirs(
  worktree: string,
): { gitFileOrDir: string; commonDir?: string } | undefined {
  const dotGit = join(worktree, ".git");
  if (!existsSync(dotGit)) return undefined;
  const stat = lstatSync(dotGit);
  if (stat.isDirectory()) return { gitFileOrDir: realpathSync(dotGit) };
  if (stat.isFile()) {
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match) return { gitFileOrDir: realpathSync(dotGit) };
    const rawDir = match[1]!.trim();
    const gitDir = isAbsolute(rawDir) ? rawDir : resolve(worktree, rawDir);
    const commonFile = join(gitDir, "commondir");
    let commonDir: string | undefined;
    if (existsSync(commonFile)) {
      const rel = readFileSync(commonFile, "utf8").trim();
      const target = isAbsolute(rel) ? rel : resolve(gitDir, rel);
      if (existsSync(target)) commonDir = realpathSync(target);
    }
    return { gitFileOrDir: realpathSync(dotGit), commonDir };
  }
  return undefined;
}

export type BwrapOptions = {
  worktree: string;
  writable?: boolean;
  readOnlyPaths?: readonly string[];
  env?: Record<string, string>;
  network?: boolean;
};

/**
 * Construct a strict Bubblewrap invocation isolating a command to one worktree:
 * - Unshared IPC, PID, mount, UTS, user, and (by default) network namespaces
 * - No host $HOME, SSH keys, forge tokens, or unrelated paths mounted
 * - Worktree is the only writable mount; .git metadata and common gitdir are read-only
 */
export function bwrapCommand(command: readonly string[], options: BwrapOptions): string[] {
  const worktree = realpathSync(options.worktree);
  const runtime = dirname(dirname(realpathSync(process.execPath)));
  const args: string[] = [
    BWRAP,
    "--die-with-parent",
    ...(options.network
      ? ["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try"]
      : ["--unshare-all"]),
    "--new-session",
    "--clearenv",
    "--setenv",
    "GIT_CONFIG_NOSYSTEM",
    "1",
    "--setenv",
    "GIT_TERMINAL_PROMPT",
    "0",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "CI",
    "true",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];

  for (const sys of ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl"]) {
    if (existsSync(sys)) args.push("--ro-bind", sys, sys);
  }
  args.push("--ro-bind", runtime, "/opt/node");
  // Node installations frequently live outside /usr (e.g. nvm/fnm). Keep the
  // real path readable so absolute interpreters configured in checks work.
  if (runtime !== "/opt/node" && runtime !== "/usr") args.push("--ro-bind", runtime, runtime);
  args.push("--setenv", "PATH", "/opt/node/bin:" + runtime + "/bin:/usr/bin:/bin");

  for (const [k, v] of Object.entries(options.env ?? {})) {
    args.push("--setenv", k, v);
  }

  args.push(options.writable ? "--bind" : "--ro-bind", worktree, worktree);

  const git = resolveGitDirs(worktree);
  if (git) {
    args.push("--ro-bind", git.gitFileOrDir, join(worktree, ".git"));
    if (git.commonDir) args.push("--ro-bind", git.commonDir, git.commonDir);
  }

  for (const rel of options.readOnlyPaths ?? []) {
    const abs = resolve(worktree, rel);
    if (existsSync(abs)) args.push("--ro-bind", abs, abs);
  }

  args.push("--chdir", worktree, "--", ...command);
  return args;
}

export function wrapWithSandbox(
  mode: SandboxMode,
  command: readonly string[],
  options: BwrapOptions,
): { command: readonly string[]; level: IsolationLevel } {
  const probe = probeSandbox(mode);
  if (probe.level === "bwrap") {
    return { command: bwrapCommand(command, options), level: "bwrap" };
  }
  return { command, level: "env-only" };
}
