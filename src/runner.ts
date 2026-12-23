// A short-lived supervisor. It outlives its parent on a crash, owns the command's
// timeout and leaves an atomic receipt for recovery.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { executionEnvironment } from "./harness.ts";
import { changesSince } from "./changes.ts";
import { birth, signalGroup } from "./pids.ts";
import { checksum, digest, writeJson } from "./files.ts";
import type { AgentSnapshot } from "./execution.ts";
import type { ToolServer } from "./tool-bridge.ts";
import type { SessionPolicy } from "./mcp-session.ts";
import { createCodexSession, ProfileMismatch, settings } from "./driver-settings.ts";
import { wrapWithSandbox, type SandboxMode } from "./sandbox.ts";

type SandboxOptions = {
  mode: SandboxMode;
  worktree: string;
  writable?: boolean;
  readOnlyPaths?: readonly string[];
};

type Command = {
  deadline?: number;
  command: readonly string[];
  env?: Record<string, string>;
  cwd: string;
  timeoutSeconds: number;
  sandbox?: SandboxOptions;
};
export type Job = Command &
  (
    | { kind: "agent"; agent: AgentSnapshot; driver?: AgentSnapshot["driver"]; mcp?: SessionPolicy }
    | { kind: "check"; agent?: never; driver?: never; mcp?: never }
  );

const dir = process.argv[2]!;
const path = (file: string) => join(dir, file);
const job = JSON.parse(readFileSync(path("job.json"), "utf8")) as Omit<Job, "agent"> & {
  agent?: AgentSnapshot; // Absent in receipts prepared by older controllers.
  key: string;
  stage: string;
  head: string;
};
const env = executionEnvironment(job.kind, job.env);
const driver = process.argv[3] as Job["driver"];

// Wait for the parent to commit this supervisor's PID via IPC handshake
// before starting any side effect (zero polling).
let terminated = false;
let child: ChildProcess | undefined;
let error = "";
let force: NodeJS.Timeout | undefined;
const stop = (why: string) => {
  if (error) return;
  error = why;
  tools?.close();
  if (child?.pid) {
    const pid = child.pid;
    signalGroup(pid, "SIGTERM");
    force = setTimeout(() => signalGroup(pid, "SIGKILL"), 2000);
  }
};
if (process.send) {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("start handshake timeout")), 5000);
    const onStart = (message: unknown) => {
      if (message === "start") {
        clearTimeout(timer);
        process.removeListener("message", onStart);
        resolve();
      }
    };
    process.on("message", onStart);
    process.once("disconnect", () => {
      clearTimeout(timer);
      reject(Error("parent disconnected before start"));
    });
  }).catch(() => process.exit(1));
} else if (!existsSync(path("start-" + process.pid))) {
  process.exit(1);
}
const input = openSync(path("input"), "r");
const stdout = openSync(path("stdout.log"), "w", 0o600);
const stderr = openSync(path("stderr.log"), "w", 0o600);
// Keep socket paths within the short Unix-domain limit on macOS and Linux.
const scratch =
  process.platform !== "win32" && job.mcp && Buffer.byteLength(tmpdir()) > 72 ? "/tmp" : tmpdir();
const temporary =
  job.mcp || driver === "opencode" ? mkdtempSync(join(scratch, "ronde-session-")) : undefined;
const tools =
  job.mcp && temporary ? (await import("./mcp-session.ts")).session(temporary, job.cwd) : undefined;
let codexSession: string | undefined;
const remaining = (job.deadline ?? Infinity) - Date.now();
const bounded = remaining <= job.timeoutSeconds * 1000;
const expire = () => stop(bounded ? "持续执行时间已达上限" : "命令超时");
const timer = setTimeout(expire, Math.min(remaining, job.timeoutSeconds * 1000));
process.on("SIGTERM", () => stop("命令被中断"));
// The supervisor must still seal its receipt if the controller disappears.
const notify = (state: string) => {
  if (process.connected) process.send?.(state, () => {});
};
if (process.send) {
  process.on("message", (message) => {
    if (message !== "terminate" || error) return;
    terminated = true;
    stop("用户强制终止当前步骤");
    notify("terminating");
  });
  notify("ready");
}
let code: number | null = null;
let initialized = false;
let signal: NodeJS.Signals | null = null;
try {
  if (remaining <= 0) {
    expire();
    throw Error();
  }
  if (job.agent && job.agent.driver !== driver) throw Error("执行器与派发记录不符");
  if (driver === "codex") {
    codexSession = createCodexSession(env);
    if (!codexSession) throw Error();
  }
  if (tools) {
    // Only a digest and tool identifiers belong in job.json. The controller
    // passes the validated definitions privately at the start handshake.
    const { servers, secrets } = JSON.parse(readFileSync(0, "utf8")) as {
      servers: ToolServer[];
      secrets: Record<string, string>;
    };
    if (
      job.stage !== "implement" ||
      job.kind !== "agent" ||
      !driver ||
      job.driver !== driver ||
      digest(servers) !== job.mcp!.hash
    )
      throw Error();
    await tools.start(servers, secrets);
    initialized = true;
    env.RONDE_MCP_SESSION = tools.token;
  }
  if (driver) settings(driver, env, codexSession ?? temporary, tools?.clients ?? {}, job.mcp);
  if (job.deadline !== undefined && Date.now() >= job.deadline) expire();
  if (!error) {
    const launch =
      job.sandbox && job.kind === "check"
        ? wrapWithSandbox(job.sandbox.mode, job.command, {
            worktree: job.sandbox.worktree,
            writable: job.sandbox.writable ?? true,
            readOnlyPaths: job.sandbox.readOnlyPaths,
            env: {
              ...(job.env ?? {}),
              GIT_TERMINAL_PROMPT: "0",
              CI: "true",
            },
          }).command
        : job.command;
    const proc = (child = spawn(launch[0]!, launch.slice(1), {
      cwd: job.cwd,
      env,
      stdio: [input, stdout, stderr],
      windowsHide: true,
      detached: process.platform !== "win32",
    }));
    if (proc.pid) {
      try {
        writeJson(path("command.json"), { pid: proc.pid, stamp: birth(proc.pid) });
      } catch {
        stop("无法记录命令进程");
      }
    }
    await new Promise<void>((resolve) => {
      proc.on("error", (e) => {
        error ||= e.message;
      });
      proc.on("close", (exit, why) => {
        code = exit;
        signal = why;
        resolve();
      });
    });
  }
} catch (cause) {
  error ||=
    cause instanceof ProfileMismatch
      ? cause.message
      : driver === "codex" && !codexSession
        ? "无法创建 Codex 隔离目录，请检查系统临时目录之外的 XDG_RUNTIME_DIR 或用户缓存目录权限"
        : tools
          ? "MCP 初始化失败，请核对服务器、工具白名单、凭据和执行器配置"
          : "无法初始化执行器，请检查本机模型配置";
} finally {
  if (process.connected) process.disconnect();
  clearTimeout(timer);
  if (force) clearTimeout(force);
  for (const fd of [input, stdout, stderr]) closeSync(fd);
  if (error && child?.pid && process.platform !== "win32") signalGroup(child.pid, "SIGKILL");
  tools?.close();
  if (tools?.calls.some((call) => call.status === "interrupted"))
    error ||= "MCP 工具调用未完成，请核对外部操作结果后再重试";
  for (const directory of [codexSession, temporary]) {
    if (!directory) continue;
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      error ||= "无法清理临时会话目录";
    }
  }
}
// The controller can be gone when a command finishes. Bind the result to
// this run, including its output bytes, before making the receipt visible.
const [out, err, answer] = await Promise.all([
  checksum(path("stdout.log")),
  checksum(path("stderr.log")),
  existsSync(path("answer.json")) ? checksum(path("answer.json")) : null,
]);
let mcp: string | undefined;
if (tools) {
  writeJson(path("mcp.json"), { key: job.key, policy: job.mcp, initialized, calls: tools.calls });
  mcp = await checksum(path("mcp.json"));
}
let workspace: string | null = null;
if (code === 0 && !error && ["implement", "maintain"].includes(job.stage)) {
  try {
    workspace = await changesSince(job.cwd, job.head);
  } catch (cause) {
    error = "工作目录取证失败 " + String(cause);
  }
}
writeJson(path("exit.json"), {
  run: basename(dir),
  key: job.key,
  code,
  signal,
  ...(terminated ? { terminated: true } : {}),
  ...(bounded && error === "持续执行时间已达上限" ? { expired: true } : {}),
  error,
  out,
  err,
  answer,
  workspace,
  mcp,
});
