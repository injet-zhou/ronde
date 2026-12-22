import { spawn, type ChildProcess } from "node:child_process";
import { signalGroup } from "./pids.ts";
import { withoutMcpEnvironment } from "./harness.ts";
import { Context, Effect } from "effect";
import { problem, transient, type Problem } from "./errors.ts";

export type Output = { code: number; stdout: string; stderr: string };
export const RegisterChild = Context.Reference<(pid: number) => void>("ronde/RegisterChild", {
  defaultValue: () => () => {},
});
export type ExecOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  outputFd?: number;
  stderrFd?: number | "ignore";
  onIpc?: (child: ChildProcess) => void;
  onSpawn?: (pid: number) => void;
  track?: boolean;
  keepNulRecord?: (record: string) => boolean;
};

export function runProcess(command: readonly string[], options: ExecOptions) {
  if (!options.track) return invoke(command, options);
  return Effect.gen(function* () {
    const register = yield* RegisterChild;
    return yield* invoke(command, { ...options, onSpawn: register }).pipe(
      Effect.ensuring(Effect.sync(() => register(0))),
    );
  });
}

function invoke(command: readonly string[], options: ExecOptions) {
  return Effect.callback<Output, Problem>((resume) => {
    const { cwd, input, timeoutMs = 120000, outputFd } = options;
    const child = spawn(command[0]!, command.slice(1), {
      cwd,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [
        input === undefined ? "ignore" : "pipe",
        outputFd ?? "pipe",
        options.stderrFd ?? outputFd ?? "pipe",
        ...(options.onIpc ? ["ipc" as const] : []),
      ],
      env: {
        ...withoutMcpEnvironment(options.env),
        // fetchBranch recognizes Git's lock diagnostic in the C locale.
        ...(command[0] === "git" && command[1] === "fetch" ? { LC_ALL: "C" } : {}),
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
      },
    });
    let stdout = "",
      stderr = "";
    let outputBytes = 0;
    let unfinished = "";
    let pendingBytes = 0;
    let failure: Problem | undefined;
    const failed = (detail: unknown) => problem(command[0] + " " + String(detail));
    let kill: NodeJS.Timeout | undefined;
    const stop = (why: Problem) => {
      if (failure) return;
      failure = why;
      if (child.pid) {
        signalGroup(child.pid, "SIGTERM");
        kill = setTimeout(() => signalGroup(child.pid!, "SIGKILL"), 3000);
        kill.unref();
      }
    };
    const timer = setTimeout(() => stop(transient(command[0] + " 超时")), timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (part: string) => {
      if (failure) return;
      // Keep memory bounded when inspecting an entire Git index. A path
      // can contain newlines and can cross OS pipe read boundaries.
      const keep = options.keepNulRecord;
      if (keep) {
        const end = part.lastIndexOf("\0");
        if (end < 0) {
          unfinished += part;
          pendingBytes += Buffer.byteLength(part);
          part = "";
        } else {
          const rows = (unfinished + part.slice(0, end)).split("\0");
          unfinished = part.slice(end + 1);
          pendingBytes = Buffer.byteLength(unfinished);
          try {
            const selected = rows.filter(keep);
            part = selected.length ? selected.join("\0") + "\0" : "";
          } catch (e) {
            return stop(failed(e));
          }
        }
      }
      outputBytes += Buffer.byteLength(part);
      if (outputBytes + pendingBytes > 32 * 1024 * 1024) return stop(failed("输出超过 32 MiB"));
      stdout += part;
    });
    child.stderr?.setEncoding("utf8").on("data", (part: string) => {
      stderr = (stderr + part).slice(-65536);
    });
    child.stdin?.on("error", () => {
      /* close reports the command exit */
    });
    child.on("error", (e) => {
      failure ??= failed(e.message);
    });
    const closed = new Promise<void>((resolve) => {
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (kill) clearTimeout(kill);
        resolve();
        if (!failure && code === 0 && unfinished) failure = failed("返回了不完整的路径记录");
        if (failure || code === null) resume(Effect.fail(failure ?? failed(signal)));
        else resume(Effect.succeed({ stdout, stderr, code }));
      });
    });
    try {
      if (child.pid) {
        options.onIpc?.(child);
        options.onSpawn?.(child.pid);
      }
      child.stdin?.end(input);
    } catch (e) {
      stop(failed(e));
    }
    return Effect.promise(() => {
      stop(failed("中断"));
      return closed;
    });
  });
}
// Git emits LF after a pathname. Any adjacent whitespace belongs to the path.
export const lineOutput = (value: string) => (value.endsWith("\n") ? value.slice(0, -1) : value);

export const checked = Effect.fn("checked")(function* (
  command: readonly string[],
  options: ExecOptions,
) {
  const result = yield* runProcess(command, options);
  if (result.code !== 0)
    return yield* problem(
      command.slice(0, 2).join(" ") +
        " (" +
        result.code +
        ") " +
        (result.stderr || result.stdout).trim().slice(-3000),
    );
  return lineOutput(result.stdout);
});
