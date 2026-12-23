import { existsSync } from "node:fs";
import { mismatch } from "./evidence.ts";
import { decideRules, maintain, needsMaintenance, removeCandidate } from "./maintenance.ts";
import { gate, publish } from "./publish.ts";
import { review, skipUnconfiguredVerification, verify } from "./review.ts";
import { Duration, Effect, FiberSet, Layer, Queue } from "effect";
import { answer, choose, plan, revise } from "./planning.ts";
import { Forge } from "./forge.ts";
import { record } from "./metrics.ts";
import { parseMcp } from "./mcp-policy.ts";
import type { DaemonCommand, DaemonHandle } from "./daemon.ts";
import type { Project } from "./config.ts";
import { attempt, problem, type Problem } from "./errors.ts";
import {
  checkoutIdentity,
  checkCorrection,
  clean,
  git,
  prepare,
  recordedCommit,
  validateCheckout,
  verifyDraft,
} from "./git.ts";
import { discardStale } from "./jobs.ts";
import {
  invalidate,
  manualDefect,
  verificationSkipText,
  type Task,
  type TaskStart,
} from "./model.ts";
import { Store } from "./store.ts";
import { RegisterChild } from "./process.ts";
import { depend, refreshClaim, sync } from "./sync.ts";
import { checks, implement } from "./work.ts";
import { DispatchControl, type WorkerPool } from "./worker-pool.ts";
import { checkIntegrationOrder } from "./integration-order.ts";
import { startDaemon } from "./daemon.ts";
import { assessBaseAdvance } from "./base-invalidation.ts";
import { parallelVerify } from "./parallel-verify.ts";

const advance = Effect.fn("advance")(function* (
  p: Project,
  t: Task,
  planOnly: boolean,
  initialBase: string,
  stop: AbortSignal,
  recheck: boolean,
) {
  yield* attempt(p.assertConfig);
  const base = recheck ? yield* refreshClaim(p, t, initialBase) : initialBase;
  if (stop.aborted || t.status !== "queued") return;
  const missing = !!t.head && !existsSync(t.worktree);
  const head = yield* prepare(p, t, base);
  const checkoutId = yield* checkoutIdentity(t);
  const replaced = missing || (t.checkoutId && t.checkoutId !== checkoutId);
  t.checkoutId = checkoutId;
  // A restored commit does not restore ignored environment state such as
  // node_modules. Re-run setup even if all the Git identifiers still match.
  if (replaced && t.checks) {
    const stale = t.pending?.dir;
    yield* discardStale(t);
    invalidate(t);
    if (t.phase !== "maintain" && t.phase !== "implement") {
      delete t.feedback;
      t.phase = "check";
    }
    if (stale) return yield* problem("执行期间工作目录已重建，请核对上次执行目录 " + stale);
  }
  if (
    t.pending &&
    head !== t.head &&
    (t.phase !== "implement" || !(yield* recordedCommit(t.worktree, t.head!, t.pending.dir)))
  ) {
    const dir = t.pending.dir;
    yield* discardStale(t);
    invalidate(t);
    return yield* problem("中断期间出现无法确认归属的新提交，请核对执行记录 " + dir);
  }
  // Replaying a completed fast-forward is safe only for the saved, approved candidate.
  const finishingMaintenance =
    t.phase === "maintain" &&
    t.proposal?.candidate === head &&
    t.proposal.base === base &&
    (!t.proposal.approval || !!t.proposal.approvedAt);
  if (t.head && (head !== t.head || t.base !== base) && !t.pending && !finishingMaintenance) {
    let incrementalClean = false;
    const priorBase = t.base;
    const priorHead = t.head;
    const priorReview = t.review;
    const priorVerification = t.verification;
    const alreadyRebound =
      !!priorReview?.reboundFrom &&
      priorReview.status === "passed" &&
      priorReview.base === base &&
      priorReview.head === priorHead &&
      !p.strictBaseRevalidation;
    if (alreadyRebound) {
      incrementalClean = true;
    } else if (
      priorBase &&
      priorBase !== base &&
      !p.strictBaseRevalidation &&
      priorReview?.status === "passed" &&
      t.spec
    ) {
      const probe = yield* assessBaseAdvance(
        t.worktree,
        p.data,
        priorBase,
        priorHead,
        base,
        t.spec.scope,
      );
      incrementalClean = probe.clean;
    }
    if (incrementalClean && priorBase) {
      delete t.retest;
      delete t.ci;
      delete t.checks;
      t.review = {
        ...priorReview!,
        base,
        head,
        reboundFrom: priorReview!.reboundFrom ?? priorBase,
        reboundFromHead: priorReview!.reboundFromHead ?? priorHead,
      };
      if (priorVerification?.status === "passed" || priorVerification?.status === "skipped") {
        t.verification = {
          ...priorVerification,
          base,
          head,
          reboundFrom: priorVerification.reboundFrom ?? priorBase,
          reboundFromHead: priorVerification.reboundFromHead ?? priorHead,
        };
      }
      t.phase = "check";
    } else {
      invalidate(t);
      delete t.proposal;
      delete t.ruleTree;
      if (!t.spec && t.assessment && (!t.directionRequest || t.directionRequest.reassess)) {
        delete t.assessment;
        delete t.reframed;
        t.phase = "assess";
      }
      if (t.feedback) {
        delete t.feedback;
        t.phase = "check";
      }
      if (t.spec && t.phase !== "implement") t.phase = "check";
    }
  }
  if (!t.pending && !finishingMaintenance) {
    t.head = head;
    delete t.initialCheckout;
    t.base = base;
    if (!(t.phase === "implement" && t.worker?.blocked)) yield* clean(t, t.head);
  }
  yield* plan(p, t, stop);
  if (planOnly) return;
  const db = yield* Store;
  while (t.status === "queued" && !stop.aborted) {
    if (yield* attempt(() => db.stopped(t))) return;
    yield* attempt(() => db.assertStep(t));
    yield* attempt(p.assertConfig);
    // Remote refresh is owned by the Sync Loop and targeted checks immediately
    // before external side effects (push, publish, gate). Never hit the forge per step.
    if (stop.aborted) return;
    switch (t.phase) {
      case "implement":
        if (!(yield* attempt(() => db.continueRepair(t)))) return;
        yield* implement(p, t, stop);
        break;
      case "check":
        if (yield* needsMaintenance(p, t, true)) t.phase = "maintain";
        else yield* checks(p, t, stop);
        break;
      case "maintain":
        yield* maintain(p, t);
        break;
      case "publish":
        if (
          p.parallelVerify !== false &&
          !t.pending &&
          !t.review &&
          !t.verification &&
          !t.ruleRequest &&
          !t.pendingCreate &&
          t.checks?.status === "passed" &&
          !(yield* needsMaintenance(p, t))
        ) {
          yield* parallelVerify(p, t, stop);
        } else {
          yield* publish(p, t);
        }
        break;
      case "review":
        yield* review(p, t);
        break;
      case "verify":
        yield* verify(p, t);
        break;
      case "gate":
        yield* gate(p, t);
        if (!t.feedback) return;
        break;
      default:
        return;
    }
  }
});

const verifyUnknownEvidence = Effect.fn("coordinator.verifyEvidence")(function* (
  p: Project,
  stop: AbortSignal,
  id?: number,
) {
  if (!p.coordinator || stop.aborted || p.configChanged.aborted) return;
  const db = yield* Store;
  const pending = yield* attempt(() => db.uncheckedEvidence(id));
  for (const { number, trigger } of pending) {
    if (stop.aborted || p.configChanged.aborted) return;
    const t = yield* attempt(() => db.get(number));
    if (!t) continue;
    const items = [
      ...(t.checks?.items ?? []),
      ...[
        t.review,
        t.verification?.status !== "skipped" ? t.verification : undefined,
        t.proposal,
      ].filter((v) => !!v),
    ];
    let probe: "missing" | "mismatch" | "consistent" = "missing";
    let reason = "尚无完整证据，请核对环境和缺少的输入";
    if (items.length) {
      probe = "consistent";
      reason = "留存证据摘要一致，请核对触发事件并确认是否重试";
      for (const item of items) {
        if (yield* Effect.promise(() => mismatch(item))) {
          probe = "mismatch";
          reason = "证据文件与留存摘要不符，请核对现场";
          break;
        }
      }
    }
    yield* attempt(() => db.recordEvidenceProbe(number, trigger, probe, reason));
  }
});

const dispatch = Effect.fn("dispatch")(function* (
  p: Project,
  { base, observed }: { base: string; observed: ReadonlyMap<number, number> },
  planOnly: boolean,
  stop: AbortSignal,
  slots?: WorkerPool,
  start?: TaskStart,
  polling = false,
) {
  const db = yield* Store;
  const control = yield* DispatchControl;
  yield* attempt(() => db.patrol());
  const queue = yield* attempt(() => (start ? new Set([start.id]) : db.queued(planOnly)));
  const reserved = start ? undefined : control?.issues;
  reserved?.forEach((id) => queue.delete(id));
  const worker = Effect.gen(function* () {
    let delayed = false;
    while (queue.size && !stop.aborted && !p.configChanged.aborted) {
      // A concurrent sync can change the policy, intake label or
      // dependency set between polling and our first available slot.
      const claim = Effect.acquireUseRelease(
        attempt(() =>
          stop.aborted || p.configChanged.aborted
            ? undefined
            : db.claimNext(queue, planOnly, start ? observed.get(start.id) : undefined, reserved),
        ),
        (t) =>
          t
            ? advance(
                p,
                t,
                planOnly,
                base,
                stop,
                delayed || observed.get(t.issue.number) !== t.revision,
              ).pipe(
                Effect.provideService(RegisterChild, (pid) => db.attach(t.issue.number, pid)),
                Effect.catch((e) =>
                  attempt(() => {
                    if (e !== p.configChanged.reason) t.status = "incomplete";
                    t.message = e.message;
                    db.save(t, e.message, e.fault);
                  }),
                ),
                Effect.as(true),
              )
            : Effect.succeed(false),
        (t) =>
          Effect.sync(() => {
            if (t) db.release(t.issue.number);
          }),
      );
      const claimed = yield* slots
        ? Effect.acquireUseRelease(
            slots.acquire(p, stop, !!control && !polling),
            (permit) => {
              if (!permit) return Effect.succeed(false);
              delayed ||= permit.delayed;
              return claim;
            },
            (permit) => Effect.sync(() => permit?.release()),
          )
        : claim;
      if (!claimed) {
        // Other processes also count towards SQLite's repository limit.
        // Leave both the global permit and the task lease free while waiting.
        if (!control || !start || !queue.size || stop.aborted || p.configChanged.aborted) return;
        if ((yield* attempt(() => db.get(start.id)))?.status !== "queued") return;
        yield* Effect.raceFirst(
          Queue.take(db.workerChanges),
          Effect.raceFirst(untilStopped(stop), Effect.sleep(Duration.seconds(5))),
        );
      }
      delayed = true;
    }
  });
  const workers = Effect.forEach(
    Array.from({ length: Math.min(p.maxWorkers, queue.size) }),
    () => worker,
    {
      concurrency: p.maxWorkers,
      discard: true,
    },
  );
  yield* workers;
  yield* verifyUnknownEvidence(p, stop, start?.id);
  if (!planOnly) yield* checkIntegrationOrder(p, stop);
});

export const retry = Effect.fn("retry")(function* (
  p: Project,
  n: number,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  const t = yield* attempt(() => db.get(n, revision));
  if (!t || !["incomplete", "manual"].includes(t.status))
    return yield* problem("仅可重试验证不完整或已转人工的任务");
  const correction = manualDefect(t) ? yield* checkCorrection(p, t) : undefined;
  if (!t.pending && t.phase === "implement" && t.worker && existsSync(t.worktree)) {
    yield* validateCheckout(p, t.worktree, t.branch);
    const dirty = yield* git(t.worktree, "status", "--porcelain", "--untracked-files=all");
    if (!dirty) delete t.worker.blocked;
    else if (t.worker.dir === t.agentRuns?.at(-1)?.dir) yield* verifyDraft(p, t);
  }
  const skipped = t.status === "incomplete" && skipUnconfiguredVerification(p, t);
  // A failed maintainer may have left partial rule edits. Never carry those
  // edits into a session that is asked to reconsider the original coverage.
  let stale: { dir: string; candidate: string } | undefined;
  if (
    t.phase === "maintain" &&
    t.ruleTree &&
    !t.pending &&
    (!t.proposal || (yield* Effect.promise(() => mismatch(t.proposal!))))
  ) {
    stale = { dir: t.ruleTree, candidate: t.proposal?.candidate ?? t.head! };
    delete t.proposal;
    delete t.ruleTree;
  }
  t.status = "queued";
  delete t.integrityFault;
  // A manual retry explicitly authorizes a new create after the usual remote lookup.
  delete t.pendingCreate;
  t.message = "";
  yield* attempt(() =>
    db.saveAction(
      t,
      (skipped
        ? verificationSkipText + "，等待合并核对"
        : correction
          ? "已核对人工修复提交 · " + correction
          : t.worker?.blocked
            ? "核对并继续上次实现 · " + t.worker.dir
            : "用户要求重试当前阶段") + (stale ? " · 原维护目录 " + stale.dir : ""),
      addedMinutes,
    ),
  );
  if (stale) yield* removeCandidate(p, stale.dir, stale.candidate);
});

export function pollRepository(
  p: Project,
  stop: AbortSignal,
  slots?: WorkerPool,
  start?: TaskStart,
) {
  return Effect.gen(function* () {
    if (!slots) return yield* sync(p, start);
    const control = yield* DispatchControl;
    const poll = slots.polls.withPermits(1)(
      Effect.gen(function* () {
        if (stop.aborted) return;
        return yield* sync(p, start);
      }),
    );
    // Serialize only repository refreshes, never a worker's lifetime.
    return yield* control ? control.poll.withPermits(1)(poll) : poll;
  });
}

export const executeDaemonCommand = Effect.fn("daemon.command")(function* (
  p: Project,
  command: DaemonCommand,
  slots?: WorkerPool,
  stop = new AbortController().signal,
) {
  switch (command.kind) {
    case "pause": {
      const db = yield* Store;
      yield* attempt(() => db.pause(command.issue, command.revision));
      return;
    }
    case "sync":
      return yield* sync(p, command.start);
    case "run":
      return yield* run(p, command.planOnly, stop, slots, command.start);
    case "retry":
      return yield* retry(p, command.issue, command.addedMinutes, command.revision);
    case "choose":
      return yield* choose(
        command.issue,
        command.index,
        command.version,
        command.addedMinutes,
        command.revision,
      );
    case "answer":
      return yield* answer(
        p,
        command.issue,
        command.answers,
        command.version,
        command.question,
        command.addedMinutes,
        command.revision,
      );
    case "revise":
      return yield* revise(
        command.issue,
        command.reason,
        command.version,
        command.addedMinutes,
        command.revision,
      );
    case "depend":
      return yield* depend(
        p,
        command.issue,
        command.on,
        command.remove,
        command.version,
        command.addedMinutes,
        command.revision,
      );
    case "approve":
    case "reject":
      return yield* decideRules(
        p,
        command.issue,
        command.token,
        command.kind === "reject" ? command.reason : undefined,
        command.addedMinutes,
        command.revision,
      );
    case "record":
      return yield* record(command.issue, command.options, command.addedMinutes);
    case "agent": {
      const db = yield* Store;
      return yield* attempt(() =>
        db.configureAgent(command.issue, command.change, command.revision),
      );
    }
    case "mcp": {
      const db = yield* Store;
      const request = command.request ?? (command.value ? parseMcp(command.value) : undefined);
      if (!request) return yield* problem("缺少 MCP 配置");
      return yield* attempt(() => db.configureMcp(command.issue, request, command.revision));
    }
    case "global":
      return yield* problem("该 Daemon 仅管理单个仓库，全局指令请发送给全局 Daemon");
  }
});

function daemonExecutor(p: Project, slots?: WorkerPool, stop?: AbortSignal) {
  return (command: DaemonCommand) =>
    Effect.runPromise(
      executeDaemonCommand(p, command, slots, stop).pipe(
        Effect.provide(Layer.merge(Store.layer(p), Forge.layer(p))),
      ),
    );
}

export const run = Effect.fn("run")(function* (
  p: Project,
  planOnly: boolean,
  stop: AbortSignal,
  slots?: WorkerPool,
  start?: TaskStart,
) {
  if (start && !planOnly) start = { ...start, authorizeRun: true };
  const poll = yield* pollRepository(p, stop, slots, start);
  if (!poll) return;
  yield* dispatch(p, poll, planOnly, stop, slots, start);
  if (start && stop.reason === "pause-issue") {
    const db = yield* Store;
    const n = start.id;
    yield* attempt(() => {
      if (db.get(n)?.intent?.mode === "until-ready") db.pause(n);
    });
  }
  yield* attempt(p.assertConfig);
});

export function untilStopped(signal: AbortSignal) {
  return Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
}

export const watch = Effect.fn("watch")(function* (
  p: Project,
  planOnly: boolean,
  stop: AbortSignal,
  render: Effect.Effect<void, Problem>,
  onError: (message: string) => void,
  slots?: WorkerPool,
  onPoll?: () => void,
) {
  const daemonStop = new AbortController();
  stop = AbortSignal.any([stop, p.configChanged, daemonStop.signal]);
  const pool = yield* FiberSet.make<void, never>();
  let delay = 500;
  const display = render.pipe(
    Effect.catch((error) => Effect.sync(() => onError(error.message))),
    Effect.timed,
    Effect.map(([elapsed]) => {
      // Leave most of the event loop available for workers on large backlogs.
      // Remote polls, batch completion and shutdown still render immediately.
      delay = Math.max(500, Math.min(10_000, Math.ceil(Duration.toMillis(elapsed) * 8)));
    }),
  );
  // Publish local progress even when the next network poll is a minute
  // away. Coalesce concurrent commits and never queue old task snapshots.
  const db = yield* Store;
  let daemon: DaemonHandle | undefined;
  if (!slots) {
    daemon = yield* Effect.tryPromise({
      try: () =>
        startDaemon(p.data, {
          active: () => db.activeWorkerCount(),
          limit: () => p.maxWorkers,
          command: daemonExecutor(p, slots, stop),
          stop: () => daemonStop.abort("daemon-stop"),
        }),
      catch: (e) => problem(e instanceof Error ? e.message : String(e)),
    });
    const handle = daemon;
    yield* Effect.addFinalizer(() => Effect.promise(() => handle.close()));
  }
  yield* Effect.forkScoped(
    Queue.take(db.workerChanges).pipe(
      Effect.andThen(() => Effect.sleep(delay)),
      Effect.andThen(display),
      Effect.forever,
    ),
  );
  while (!stop.aborted) {
    const polling = Effect.gen(function* () {
      daemon?.touch();
      const poll = yield* pollRepository(p, stop, slots);
      if (!poll) return;
      onPoll?.();
      yield* FiberSet.run(
        pool,
        dispatch(p, poll, planOnly, stop, slots, undefined, true).pipe(
          Effect.matchEffect({
            onSuccess: () => display,
            onFailure: (error) => Effect.sync(() => onError(error.message)),
          }),
        ),
      );
      yield* display;
    });
    yield* polling.pipe(
      Effect.catch((e) =>
        e === p.configChanged.reason
          ? Effect.void
          : Effect.sync(() => onError(e.message)).pipe(Effect.andThen(display)),
      ),
    );
    yield* Effect.raceFirst(Effect.sleep(p.pollSeconds * 1000), untilStopped(stop));
  }
  yield* FiberSet.awaitEmpty(pool);
  // A stop signal can arrive before the next poll. Project the final
  // snapshot against any policy change before returning the error.
  yield* attempt(p.assertConfig).pipe(Effect.ensuring(display));
});
