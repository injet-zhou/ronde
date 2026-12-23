import { repositoryKey } from "./hosting.ts";
import { Effect, Schema } from "effect";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changesSince } from "./changes.ts";
import { agentStage } from "./execution.ts";
import { executablePath, executionEnvironment } from "./harness.ts";
import type { Project } from "./config.ts";
import { attempt, problem, type Problem } from "./errors.ts";
import { checksum, digest, jsonText, readText, writeJson, writePrivate } from "./files.ts";
import { abandonPending, autonomous, setIntent, type Task } from "./model.ts";
import { runProcess } from "./process.ts";
import { StepControl } from "./step-control.ts";
import type { Job } from "./runner.ts";
import { secretNames, validCalls } from "./mcp-policy.ts";
import type { ToolServer } from "./tool-bridge.ts";
import { isDeepStrictEqual } from "node:util";
import { recordUsage } from "./usage.ts";
import { deadline } from "./coordination.ts";
import { Store } from "./store.ts";

const runner = fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "./runner.ts" : "./runner.js", import.meta.url),
);
const receiptSchema = Schema.Struct({
  run: Schema.String,
  key: Schema.String,
  out: Schema.String,
  err: Schema.String,
  answer: Schema.NullOr(Schema.String),
  workspace: Schema.NullOr(Schema.String),
  mcp: Schema.optionalKey(Schema.String),
  code: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
  error: Schema.String,
  terminated: Schema.optionalKey(Schema.Literal(true)),
  expired: Schema.optionalKey(Schema.Literal(true)),
});

export function runKey(parts: {
  repo: string;
  issue: number;
  stage: string;
  version: number;
  base: string | undefined;
  head: string | undefined;
  repair: number;
  driver: string | undefined;
  model: string | undefined;
  checkName?: string;
}) {
  return digest([
    parts.repo,
    parts.issue,
    parts.stage,
    parts.version,
    parts.base ?? null,
    parts.head ?? null,
    parts.repair,
    parts.driver ?? null,
    parts.model ?? null,
    ...(parts.checkName ? [parts.checkName] : []),
  ]);
}

// The dispatch key uses portable file names. Only the recorded Codex
// invocation expands the two output paths into the evidence directory.
export function codexFiles(command: readonly string[], dir: string, restore = false) {
  return command.map((arg, i) => {
    const option = command[i - 1];
    const file =
      option === "--output-schema" ? "schema.json" : option === "-o" ? "answer.json" : undefined;
    if (!file) return arg;
    const path = join(dir, file);
    return arg === (restore ? path : file) ? (restore ? file : path) : arg;
  });
}

async function readReceipt(dir: string, key: string) {
  const receipt = join(dir, "exit.json");
  const result = Schema.decodeUnknownSync(receiptSchema)(JSON.parse(readText(receipt)));
  if (result.run !== basename(dir) || result.key !== key) throw new Error("退出记录与任务不匹配");
  if (
    (await checksum(join(dir, "stdout.log"))) !== result.out ||
    (await checksum(join(dir, "stderr.log"))) !== result.err ||
    (existsSync(join(dir, "answer.json")) ? await checksum(join(dir, "answer.json")) : null) !==
      result.answer
  )
    throw new Error("执行输出已变更");
  return result;
}

export async function verifiedExit(t: Task, dir: string, key: string) {
  const receipt = join(dir, "exit.json");
  const result = await readReceipt(dir, key);
  const policy = t.pending?.mcp;
  if (policy || result.mcp) {
    const path = join(dir, "mcp.json");
    if (!policy || !t.pending?.driver || !result.mcp || (await checksum(path)) !== result.mcp)
      throw new Error("MCP 审计记录已变更");
    const record = JSON.parse(readText(path));
    if (
      record.key !== key ||
      !isDeepStrictEqual(record.policy, policy) ||
      !validCalls(policy, record.calls) ||
      typeof record.initialized !== "boolean" ||
      (!record.initialized && (!result.error || record.calls.length))
    )
      throw new Error("MCP 授权记录不符");
    const evidence: Record<string, string> = {
      "mcp.json": result.mcp,
      "job.json": await checksum(join(dir, "job.json")),
      "exit.json": await checksum(receipt),
      input: await checksum(join(dir, "input")),
      "schema.json": await checksum(join(dir, "schema.json")),
      "stdout.log": result.out,
      "stderr.log": result.err,
    };
    if (result.answer) evidence["answer.json"] = result.answer;
    if (!t.mcpRuns?.some((run) => run.dir === dir))
      (t.mcpRuns ??= []).push({
        dir,
        key,
        driver: t.pending.driver,
        policy,
        initialized: record.initialized,
        calls: record.calls,
        evidence,
      });
  }

  return result;
}

// A stale answer may not authorize any work, but its verified telemetry
// still belongs to this Issue. Use the original driver even if the policy
// has changed. Consume the receipt and usage in the same task revision.
export const discardStale = (t: Task) =>
  Effect.promise(async () => {
    const pending = t.pending;
    if (!pending) return;
    if (pending.kind === "agent" && pending.driver) {
      const { dir, key, driver } = pending;
      try {
        const exit = await verifiedExit(t, dir, key);
        await recordUsage(t, dir, driver, exit);
      } catch {
        return abandonPending(t);
      }
      delete t.pending;
    } else abandonPending(t);
  });

function started(dir: string) {
  return readdirSync(dir).some(
    (file) => file.startsWith("start-") || file === "command.json" || file === "exit.json",
  );
}

// Before the start handshake there cannot be command side effects. If the
// directory is missing or unreadable, let execute report the damaged record.
export function executionStarted(t: Task) {
  if (!t.pending) return false;
  try {
    return started(t.pending.dir);
  } catch {
    return true;
  }
}

export const spawnSupervised = Effect.fn("jobs.spawnSupervised")(function* (
  t: Task,
  dir: string,
  driver: string | undefined,
  timeoutSeconds: number,
  options?: {
    stdin?: string;
    track?: boolean;
    signal?: AbortSignal;
  },
) {
  const db = yield* Store;
  const control = yield* StepControl;
  const number = t.issue.number;
  const track = options?.track !== false;
  const signal = options?.signal;
  let ipcChild: import("node:child_process").ChildProcess | undefined;
  yield* Effect.acquireUseRelease(
    attempt(() => openSync(join(dir, "supervisor.log"), "a", 0o600)),
    (outputFd) => {
      const proc = runProcess([process.execPath, runner, dir, ...(driver ? [driver] : [])], {
        cwd: dir,
        input: options?.stdin,
        outputFd,
        timeoutMs: timeoutSeconds * 1000 + 10000,
        onIpc: (child) => {
          ipcChild = child;
          if (track) control?.track(t, dir, child);
        },
        onSpawn: (pid) => {
          if (db.stopped(t)) throw problem("用户已暂停派发");
          if (track) db.attach(number, pid);
          writeFileSync(join(dir, "start-" + pid), "", { flag: "wx", mode: 0o600 });
          if (ipcChild?.connected) ipcChild.send("start", () => {});
        },
      });
      if (!signal) return proc;
      return Effect.raceFirst(
        proc,
        Effect.callback<never, Problem>((resume) => {
          const onAbort = () => resume(Effect.fail(problem("并行验证已提前取消")));
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", onAbort));
        }),
      );
    },
    (fd) =>
      Effect.sync(() => {
        closeSync(fd);
        if (track) db.attach(number, 0);
      }),
  );
});

export const execute = Effect.fn("jobs.execute")(function* (
  p: Project,
  t: Task,
  request: Job,
  input: string,
  {
    schema,
    checkName,
    servers,
  }: {
    schema?: unknown;
    checkName?: string;
    servers?: ToolServer[];
  },
) {
  const db = yield* Store;
  const number = t.issue.number;
  const agent = request.agent;
  const driver = agent?.driver;
  const pending = t.pending;
  const prior = pending && t.agentRuns?.find((run) => run.dir === pending.dir);
  const limit = pending ? pending.deadline : deadline(p, t);
  const job = limit === undefined ? request : { ...request, deadline: limit };
  const repair = t.repairs + (t.phase === "implement" && t.feedback ? 1 : 0);
  const meta = {
    repo: repositoryKey(p),
    issue: number,
    stage: t.phase,
    version: t.version,
    base: t.base,
    head: t.head,
    repairs: t.repairs,
    ...(agent ? { repair } : {}),
  };
  const key = runKey({
    repo: meta.repo,
    issue: number,
    stage: t.phase,
    version: t.version,
    base: t.base,
    head: t.head,
    repair,
    driver,
    model: agent?.model ?? undefined,
    checkName,
  });
  const resuming = !!t.pending;
  const record = (path: string) => ({
    ...job,
    ...meta,
    key,
    command: schema && driver === "codex" ? codexFiles(job.command, path) : job.command,
  });
  const invalid = (dir: string, why: unknown) => {
    abandonPending(t);
    return problem(
      "上次执行记录无法核对，已保留现场，请先检查 " + dir + " · " + String(why),
      "integrity",
    );
  };
  const dir = yield* attempt(() => {
    if (pending) {
      const { dir } = pending;
      try {
        if (
          pending.key !== key ||
          pending.kind !== job.kind ||
          pending.driver !== driver ||
          (agent && !prior) ||
          (prior &&
            (prior.key !== key ||
              prior.stage !== t.phase ||
              prior.version !== t.version ||
              prior.repair !== repair ||
              prior.agent.driver !== agent?.driver ||
              prior.agent.model !== agent?.model))
        )
          throw new Error("执行语义键不匹配");
      } catch (e) {
        throw invalid(dir, e);
      }
      return dir;
    }
    p.assertConfig();
    db.assertStep(t);
    // Completed receipts must still be recoverable after a CLI is removed.
    // Only fresh dispatches need a runnable entry point.
    if (agent && !executablePath(job.command[0]!, job.cwd, executionEnvironment("agent", job.env)))
      throw problem(
        "执行器预检失败 · " +
          t.phase +
          " · " +
          agent.driver +
          " · 找不到可执行文件，请核对运行进程的 PATH 和仓库命令",
      );
    const parent = join(p.data, "evidence", String(number));
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const path = mkdtempSync(join(parent, Date.now() + "-" + t.phase + "-"));
    writeFileSync(join(path, "input"), input, { mode: 0o600 });
    if (schema) writeJson(join(path, "schema.json"), schema);
    const descriptor = jsonText(record(path));
    writePrivate(join(path, "job.json"), descriptor);
    if (agent) {
      (t.agentRuns ??= []).push({
        stage: Schema.decodeUnknownSync(agentStage)(t.phase),
        version: t.version,
        repair,
        dir: path,
        key,
        agent,
      });
    }
    t.pending = {
      dir: path,
      key,
      kind: job.kind,
      mcp: job.mcp,
      driver,
      dispatchedAt: new Date().toISOString(),
      timeoutSeconds: job.timeoutSeconds,
      ...(limit !== undefined ? { deadline: limit } : {}),
      checkName,
    };
    db.save(
      t,
      "启动 " +
        t.phase +
        (job.kind === "check" && t.phase === "implement"
          ? " · 环境准备 " + checkName
          : t.phase === "implement"
            ? " · MCP " + (job.mcp?.servers.map((s) => s.name).join("、") || "关闭")
            : "") +
        " · " +
        path,
    );
    return path;
  });
  const receipt = join(dir, "exit.json");
  if (!existsSync(receipt)) {
    // A committed start handshake means a command may have edited the tree.
    // Never replay a side effect whose outcome we cannot prove.
    if (
      resuming &&
      (yield* attempt(() => started(dir)).pipe(Effect.mapError((e) => invalid(dir, e))))
    ) {
      abandonPending(t);
      return yield* problem("上次执行缺少退出记录，已保留现场，请先核对 " + dir);
    }
    if (yield* attempt(() => db.stopped(t))) return yield* problem("用户已暂停派发，保留执行记录");
    if (resuming) yield* attempt(() => db.assertStep(t, true));
    yield* spawnSupervised(t, dir, driver, job.timeoutSeconds, {
      stdin:
        job.mcp && servers
          ? JSON.stringify({
              servers,
              secrets: Object.fromEntries(
                servers.flatMap(secretNames).map((name) => [name, process.env[name]]),
              ),
            })
          : undefined,
      track: true,
    });
  }
  const exit = yield* Effect.tryPromise({
    try: () => verifiedExit(t, dir, key),
    catch: (e) => invalid(dir, e),
  });
  if (!exit.error && exit.code === 0 && ["implement", "maintain"].includes(t.phase)) {
    yield* Effect.tryPromise({
      try: async () => {
        if (!exit.workspace || exit.workspace !== (await changesSince(job.cwd, t.head!)))
          throw new Error("执行结束后工作目录有新的改动，未提交 " + job.cwd);
      },
      catch: (e) =>
        problem(
          "上次执行记录无法核对，已保留现场，请先检查 " + dir + " · " + String(e),
          "integrity",
        ),
    }).pipe(Effect.tapError(() => discardStale(t)));
  }
  delete t.pending;
  if ((autonomous(p) || t.intent) && (exit.terminated || exit.error === "用户强制终止当前步骤"))
    setIntent(t, "terminated");
  return { dir, exit };
});
