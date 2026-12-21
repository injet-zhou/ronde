import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Layer, Schema as S } from "effect";
import type { Project } from "./config.ts";
import { attempt, problem, messageOf } from "./errors.ts";
import { Forge } from "./forge.ts";
import { diagnose } from "./doctor.ts";
import { depend } from "./sync.ts";
import { retry, run, watch, pollRepository } from "./engine.ts";
import { decideRules } from "./maintenance.ts";
import { answer, choose, revise } from "./planning.ts";
import { record, minutes } from "./metrics.ts";
import { safe } from "./presentation.ts";
import { Store, readLedger } from "./store.ts";
import type { WorkerPool } from "./worker-pool.ts";
import { executionChange } from "./execution.ts";
import { authorize, mcpRequest, setGrant } from "./mcp-policy.ts";

// This is an operator API, not a command line. No command strings,
// executables, file names, remote names or project paths from the browser.
const positive = S.Int.check(S.isGreaterThan(0));
const nonnegative = S.Int.check(S.isGreaterThanOrEqualTo(0));
const input = S.String.check(S.isPattern(/^[^\0]*$/), S.isPattern(/\S/));
const task = { id: positive, revision: nonnegative };
const decision = { ...task, added: S.optionalKey(S.String) };
const plan = { ...decision, version: positive };
const actions = S.Union([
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

const jobRequest = S.Union([
  S.Struct({
    action: S.Literals(["sync", "run"]),
    id: positive,
    create: S.Literal(true),
    mcp: mcpRequest,
  }),
  S.Struct({ action: S.Literal("run"), ...task, mcp: mcpRequest }),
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
export function controller(p: Project, slots?: WorkerPool) {
  let job: Job | undefined;
  let diagnostics:
    | {
        id: string;
        at: string;
        results: Array<{ name: string; ok: boolean; warning?: true; message: string }>;
      }
    | undefined;
  let stop: AbortController | undefined;
  let closed = false;
  const writing = new Set<number>();
  const provide = () => Effect.provide(Layer.merge(Store.layer(p), Forge.layer(p)));
  const shutdown = () => {
    closed = true;
    stop?.abort();
  };
  const check = (data: unknown) => {
    const a = parse(jobRequest, data);
    if (closed) throw problem("仓库已断开，请重新加载网页。");
    if (a.action === "stop") {
      if (
        !job ||
        job.finished ||
        job.id !== a.job ||
        job.action === "sync" ||
        job.action === "doctor"
      )
        throw problem("该轮执行已结束或无法停止。");
    } else {
      if (job && !job.finished) throw problem("已有一轮操作在执行，请稍后再试。");
      p.assertConfig();
      if ("mcp" in a) {
        const t = readLedger(p, (db) => db?.view(a.id));
        const grant = authorize(p, a.mcp);
        if ("create" in a) {
          if (t) throw problem("该 Issue 已领取，请打开已有任务核对授权。");
        } else {
          if (
            !t ||
            t.revision !== a.revision ||
            t.running ||
            t.status !== "queued" ||
            writing.has(a.id)
          )
            throw problem("任务已变化或当前不能执行，请刷新后重新核对。");
          setGrant(t, grant);
        }
      }
    }
    return a;
  };
  return {
    shutdown,
    check,
    current: () => job,
    diagnostics: () => diagnostics,
    async change(data: unknown) {
      const a = parse(actions, data);
      if (closed || writing.has(a.id)) throw problem("操作正在进行，请稍后刷新。");
      const t = readLedger(p, (db) => db?.view(a.id));
      if (!t || t.revision !== a.revision || ("version" in a && a.version !== t.version))
        throw problem("任务已变更，请刷新后重新核对再提交。");
      if (t.running) throw problem("任务正在运行，请等待当前阶段结束。");
      if (a.action === "depend" && (a.id === a.on || t.proposal || t.pending || t.recordedStatus))
        throw problem("当前无法调整这个依赖，请先核对任务状态。");
      writing.add(a.id);
      try {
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
        job!.stopping = true;
        stop?.abort();
        return job!;
      }
      const start =
        "mcp" in a
          ? {
              id: a.id,
              ...("create" in a ? { create: true } : { revision: a.revision }),
              mcp: authorize(p, a.mcp),
            }
          : undefined;
      const active: Job = {
        id: randomUUID(),
        action: a.action,
        issue: start?.id,
        started: new Date().toISOString(),
      };
      const signal = (stop = new AbortController()).signal;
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
            ).pipe(provide());
      job = active;
      void Effect.runPromiseExit(action).then((result) => {
        if (Exit.isFailure(result))
          active.error = safe(messageOf(Cause.squash(result.cause))).slice(0, 1600);
        active.finished = new Date().toISOString();
        stop = undefined;
      });
      return active;
    },
  };
}
