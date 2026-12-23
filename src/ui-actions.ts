import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Layer, Schema as S, Semaphore } from "effect";
import type { Project } from "./config.ts";
import { attempt, problem, messageOf } from "./errors.ts";
import { Forge } from "./forge.ts";
import { diagnose, taskDiagnostics } from "./doctor.ts";
import { newTask } from "./model.ts";
import { depend } from "./sync.ts";
import { retry, run, watch, pollRepository } from "./engine.ts";
import { decideRules } from "./maintenance.ts";
import { answer, choose, revise } from "./planning.ts";
import { record, minutes } from "./metrics.ts";
import { safe } from "./presentation.ts";
import { Store, readLedger } from "./store.ts";
import { StepControl, StepRegistry } from "./step-control.ts";
import { DispatchControl, WorkerPool } from "./worker-pool.ts";
import { executionChange, previewAgents, setExecution } from "./execution.ts";
import { authorize, mcpRequest, setGrant } from "./mcp-policy.ts";
import { daemonAvailable, sendDaemon, type DaemonCommand } from "./daemon.ts";

// This is an operator API, not a command line. No command strings,
// executables, file names, remote names or project paths from the browser.
const positive = S.Int.check(S.isGreaterThan(0));
const nonnegative = S.Int.check(S.isGreaterThanOrEqualTo(0));
const input = S.String.check(S.isPattern(/^[^\0]*$/), S.isPattern(/\S/));
const task = { id: positive, revision: nonnegative };
const decision = { ...task, added: S.optionalKey(S.String) };
const plan = { ...decision, version: positive };
const actions = S.Union([
  S.Struct({ action: S.Literal("pause"), ...task }),
  S.Struct({ action: S.Literal("agent"), ...task, execution: executionChange }),
  S.Struct({ action: S.Literal("mcp"), ...task, mcp: mcpRequest }),
  S.Struct({ action: S.Literal("choose"), ...plan, index: positive }),
  S.Struct({
    action: S.Literal("answer"),
    ...plan,
    answers: S.NonEmptyArray(input),
    question: S.optionalKey(positive),
  }),
  S.Struct({ action: S.Literal("revise"), ...plan, reason: input }),
  S.Struct({
    action: S.Literal("depend"),
    ...decision,
    version: nonnegative,
    on: positive,
    remove: S.Boolean,
  }),
  S.Struct({ action: S.Literal("approve"), ...decision, token: input }),
  S.Struct({ action: S.Literal("reject"), ...decision, token: input, reason: input }),
  S.Struct({ action: S.Literal("retry"), ...decision }),
  S.Struct({
    action: S.Literal("record"),
    ...task,
    minutes: S.optionalKey(S.String),
    baseline: S.optionalKey(S.String),
    note: S.optionalKey(S.String),
    regression: S.optionalKey(S.Literals(["unknown", "yes", "no"])),
  }),
]);

const taskRequest = S.Union([
  actions,
  S.Struct({ action: S.Literal("terminate"), ...task, run: input }),
]);

const intake = S.Struct({ id: positive, execution: S.optionalKey(executionChange) });
const jobRequest = S.Union([
  S.Struct({
    action: S.Literals(["sync", "run"]),
    ...intake.fields,
    create: S.Literal(true),
    mcp: mcpRequest,
  }),
  S.Struct({ action: S.Literal("run"), ...task, mcp: mcpRequest }),
  S.Struct({ action: S.Literals(["run", "plan"]), ...task }),
  S.Struct({ action: S.Literals(["sync", "plan", "run", "watch", "doctor"]) }),
  S.Struct({ action: S.Literal("stop"), job: input }),
]);

export function parse<A>(schema: S.Codec<A>, data: unknown) {
  try {
    return S.decodeUnknownSync(schema)(data, { onExcessProperty: "error" });
  } catch {
    throw problem("操作参数不完整或无效，请检查输入。");
  }
}

function perform(p: Project, a: typeof actions.Type) {
  const rev = String(a.revision);
  const id = a.id;
  const added = "added" in a && a.added !== undefined ? minutes(a.added) : undefined;
  switch (a.action) {
    case "pause":
      return Effect.gen(function* () {
        const db = yield* Store;
        yield* attempt(() => db.pause(id, rev));
      });
    case "agent":
      return Effect.gen(function* () {
        const db = yield* Store;
        yield* attempt(() => db.configureAgent(id, a.execution, rev));
      });
    case "mcp":
      return Effect.gen(function* () {
        const db = yield* Store;
        yield* attempt(() => db.configureMcp(id, a.mcp, rev));
      });
    case "choose":
      return choose(id, a.index, String(a.version), added, rev);
    case "answer":
      return answer(
        p,
        id,
        a.answers,
        String(a.version),
        a.question ? String(a.question) : undefined,
        added,
        rev,
      );
    case "revise":
      return revise(id, a.reason, String(a.version), added, rev);
    case "depend":
      return depend(p, id, a.on, a.remove, a.version ? String(a.version) : undefined, added, rev);
    case "approve":
    case "reject":
      return decideRules(p, id, a.token, a.action === "reject" ? a.reason : undefined, added, rev);
    case "retry":
      return retry(p, id, added, rev);
    case "record":
      return record(id, {
        revision: rev,
        minutes: a.minutes,
        baseline: a.baseline,
        note: a.note,
        regression: a.regression,
      });
  }
}

function daemonCommand(a: typeof actions.Type): DaemonCommand {
  const revision = String(a.revision);
  const added = "added" in a && a.added !== undefined ? minutes(a.added) : undefined;
  switch (a.action) {
    case "pause":
      return { kind: "pause", issue: a.id, revision };
    case "agent":
      return { kind: "agent", issue: a.id, change: a.execution, revision };
    case "mcp":
      return { kind: "mcp", issue: a.id, request: a.mcp, revision };
    case "choose":
      return {
        kind: "choose",
        issue: a.id,
        index: a.index,
        version: String(a.version),
        addedMinutes: added,
        revision,
      };
    case "answer":
      return {
        kind: "answer",
        issue: a.id,
        answers: [...a.answers],
        version: String(a.version),
        ...(a.question !== undefined ? { question: String(a.question) } : {}),
        addedMinutes: added,
        revision,
      };
    case "revise":
      return {
        kind: "revise",
        issue: a.id,
        reason: a.reason,
        version: String(a.version),
        addedMinutes: added,
        revision,
      };
    case "depend":
      return {
        kind: "depend",
        issue: a.id,
        on: a.on,
        remove: a.remove,
        version: String(a.version),
        addedMinutes: added,
        revision,
      };
    case "approve":
    case "reject":
      return {
        kind: a.action,
        issue: a.id,
        token: a.token,
        ...(a.action === "reject" ? { reason: a.reason } : {}),
        addedMinutes: added,
        revision,
      };
    case "retry":
      return { kind: "retry", issue: a.id, addedMinutes: added, revision };
    case "record":
      return {
        kind: "record",
        issue: a.id,
        options: {
          revision,
          minutes: a.minutes,
          baseline: a.baseline,
          regression: a.regression,
          note: a.note,
        },
        addedMinutes: added,
      };
  }
}

type Job = {
  id: string;
  issue?: number;
  action: "sync" | "run" | "plan" | "watch" | "doctor";
  started: string;
  finished?: string;
  stopping?: boolean;
  warning?: string;
  error?: string;
};

// Only track jobs launched by this UI instance. An existing CLI worker
// owns its own Stop signal and is visible through the usual task leases.
export function controller(p: Project, slots = new WorkerPool(p.maxWorkers)) {
  const steps = new StepRegistry();
  const running = new Map<string, { job: Job; stop: AbortController }>();
  const issues = new Set<number>();
  const control = { issues, poll: Semaphore.makeUnsafe(1) };
  const recent: Job[] = [];
  const jobs = () => [...Array.from(running.values(), ({ job }) => job), ...recent];
  const repositoryJob = () => jobs().find((j) => j.issue === undefined);
  let diagnostics:
    | {
        id: string;
        at: string;
        results: Array<{ name: string; ok: boolean; warning?: true; message: string }>;
      }
    | undefined;
  let closed = false;
  const writing = new Set<number>();
  // No remote sync or persistence during preview. Ingest will apply the same
  // validation against the actual Issue inside its transaction.
  const candidate = ({ id, execution }: typeof intake.Type) => {
    const task = newTask(p, {
      number: id,
      title: "",
      body: "",
      state: "open",
      labels: [],
      dependencies: [],
    });
    if (execution) setExecution(p, task, execution);
    return task;
  };
  const provide = () =>
    Effect.provide(
      Layer.mergeAll(Store.layer(p), Forge.layer(p), Layer.succeed(DispatchControl, control)),
    );
  const shutdown = () => {
    closed = true;
    for (const { stop } of running.values()) stop.abort();
  };
  const check = (data: unknown) => {
    const a = parse(jobRequest, data);
    if (closed) throw problem("仓库已断开，请重新加载网页。");
    if (a.action === "stop") {
      const job = running.get(a.job)?.job;
      if (!job || job.stopping || job.action === "sync" || job.action === "doctor")
        throw problem("该轮执行已结束或无法停止。");
    } else {
      p.assertConfig();
      if ("id" in a) {
        if (issues.has(a.id) || writing.has(a.id))
          throw problem("该任务已有操作在执行，请稍后再试。");
        const t = readLedger(p, (db) => db?.view(a.id));
        const grant = "mcp" in a ? authorize(p, a.mcp) : undefined;
        if ("create" in a) {
          if (t) throw problem("该 Issue 已领取，请打开已有任务核对授权。");
          if (a.execution) candidate(a);
        } else {
          if (
            !t ||
            t.revision !== a.revision ||
            t.running ||
            t.status !== "queued" ||
            (a.action === "plan" && !["assess", "reframe", "sharpen"].includes(t.phase))
          )
            throw problem("任务已变化或当前不能执行，请刷新后重新核对。");
          if (grant) setGrant(t, grant);
        }
      } else if (Array.from(running.values()).some(({ job }) => job.issue === undefined)) {
        throw problem("已有一轮仓库操作在执行，请稍后再试。");
      }
    }
    return a;
  };
  return {
    shutdown,
    check,
    preview(data: unknown) {
      p.assertConfig();
      const task = candidate(parse(intake, data));
      return { agentPreview: previewAgents(p, task), preflight: taskDiagnostics(p, task).results };
    },
    jobs,
    repositoryJob,
    taskCount: () => issues.size,
    current: () => {
      const job = jobs()[0];
      return job && { ...job, steps: steps.snapshot() };
    },
    diagnostics: () => diagnostics,
    async change(data: unknown) {
      const a = parse(taskRequest, data);
      if (closed || writing.has(a.id)) throw problem("操作正在进行，请稍后刷新。");
      const t = readLedger(p, (db) => db?.view(a.id));
      if (!t || t.revision !== a.revision || ("version" in a && a.version !== t.version))
        throw problem("任务已变更，请刷新后重新核对再提交。");
      if (a.action === "terminate") {
        await steps.terminate(t, a.run);
        return { ok: true };
      }
      if (a.action !== "pause" && (t.running || issues.has(a.id)))
        throw problem("任务正在运行，请等待当前阶段结束。");
      if (a.action === "depend" && (a.id === a.on || t.proposal || t.pending || t.recordedStatus))
        throw problem("当前无法调整这个依赖，请先核对任务状态。");
      writing.add(a.id);
      try {
        const command = daemonCommand(a);
        const response = await sendDaemon(
          p.data,
          { op: "command", command },
          command.kind === "sync" || command.kind === "run" ? 0 : 30_000,
        );
        if (response) {
          if (!response.ok) throw problem(response.error);
          return { ok: true };
        }
        const exit = await Effect.runPromiseExit(perform(p, a).pipe(provide()));
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return { ok: true };
      } finally {
        writing.delete(a.id);
      }
    },
    launch(data: unknown) {
      const a = check(data);
      if (a.action === "stop") {
        const { job, stop } = running.get(a.job)!;
        job.stopping = true;
        stop.abort(job.issue ? "pause-issue" : undefined);
        return job;
      }
      const start =
        "id" in a
          ? {
              id: a.id,
              ...("create" in a
                ? { create: true, execution: a.execution }
                : { revision: a.revision }),
              mcp: "mcp" in a ? authorize(p, a.mcp) : undefined,
            }
          : undefined;
      const active: Job = {
        id: randomUUID(),
        action: a.action,
        issue: start?.id,
        started: new Date().toISOString(),
      };
      if (
        a.action !== "watch" &&
        a.action !== "doctor" &&
        daemonAvailable(p.data) &&
        running.size === 0
      ) {
        const command: DaemonCommand =
          a.action === "sync"
            ? { kind: "sync", start }
            : { kind: "run", planOnly: a.action === "plan", start };
        if (start) issues.add(start.id);
        running.set(active.id, { job: active, stop: new AbortController() });
        void sendDaemon(p.data, { op: "command", command }, 0).then((response) => {
          if (!response) active.error = "本地 Daemon 未响应";
          else if (!response.ok) active.error = safe(response.error).slice(0, 1600);
          active.finished = new Date().toISOString();
          running.delete(active.id);
          if (start) issues.delete(start.id);
          recent.unshift(active);
          if (recent.length > 10) recent.pop();
        });
        return active;
      }
      const stop = new AbortController();
      const { signal } = stop;
      const action =
        a.action === "doctor"
          ? Effect.map(diagnose(p), (report) => {
              const results = report.results.map((row) => ({
                ...row,
                name: safe(row.name),
                message: safe(row.message).slice(0, 4096),
              }));
              diagnostics = { id: active.id, at: new Date().toISOString(), results };
              const failures = results.filter((row) => !row.ok).length;
              const warnings = results.filter((row) => row.warning).length;
              if (failures || warnings)
                active.warning = [
                  failures ? failures + " 项未通过" : "",
                  warnings ? warnings + " 项提醒" : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
            })
          : (a.action === "sync"
              ? Effect.asVoid(pollRepository(p, signal, slots, start))
              : a.action === "watch"
                ? Effect.scoped(
                    watch(
                      p,
                      false,
                      signal,
                      Effect.void,
                      (message) => {
                        active.warning = safe(message).slice(0, 1600);
                      },
                      slots,
                      () => {
                        delete active.warning;
                      },
                    ),
                  )
                : run(p, a.action === "plan", signal, slots, start)
            ).pipe(Effect.provideService(StepControl, steps), provide());
      if (start) issues.add(start.id);
      running.set(active.id, { job: active, stop });
      void Effect.runPromiseExit(action).then((result) => {
        if (Exit.isFailure(result))
          active.error = safe(messageOf(Cause.squash(result.cause))).slice(0, 1600);
        active.finished = diagnostics?.id === active.id ? diagnostics.at : new Date().toISOString();
        running.delete(active.id);
        if (start) issues.delete(start.id);
        recent.unshift(active);
        if (recent.length > 10) recent.pop();
      });
      return active;
    },
  };
}
