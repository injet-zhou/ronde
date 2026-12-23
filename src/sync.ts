import { pullLabel } from "./hosting.ts";
import { ciVerdict, sameCiEvidence, unavailableChecks } from "./ci.ts";
import { audit } from "./evidence.ts";
import { Effect } from "effect";
import type { Project } from "./config.ts";
import { attempt, problem, Problem } from "./errors.ts";
import { Forge } from "./forge.ts";
import { isDeepStrictEqual } from "node:util";
import { existsSync } from "node:fs";
import { assessBaseAdvance } from "./base-invalidation.ts";
import { observedHead, ensureBase, fetchBase, remoteBase, validateRemote } from "./git.ts";
import { queue, reconcile, incomingHead } from "./reconcile.ts";
import { withdraw } from "./withdraw.ts";
import { claimsReadiness, sameEvidence } from "./report.ts";
import { dependencies, dependencyState } from "./dependencies.ts";
import { discardStale } from "./jobs.ts";
import {
  autonomous,
  binding,
  current,
  setIntent,
  currentPolicy,
  type CiItem,
  eligible,
  type Issue,
  invalidate,
  type Task,
  type TaskStart,
  type Pull,
  type Snapshot,
  preservedRebind,
} from "./model.ts";
import { RegisterChild } from "./process.ts";
import { Store } from "./store.ts";
import { DispatchControl } from "./worker-pool.ts";
import { setExecution, changeText } from "./execution.ts";
import { disabled, mcpText, setGrant } from "./mcp-policy.ts";

// A user can merge directly between polls, including after a push that the
// orchestrator never saw. Preserve the fact of the merge without claiming
// that a different commit, requirement, or policy passed the recorded gates.
const complete = Effect.fn("merge.confirm")(function* (
  p: Project,
  t: Task,
  pr: Pull,
  issue?: Issue,
) {
  yield* audit(t);
  const changed =
    pr.head !== t.head
      ? `${pullLabel(p)} HEAD 在合入前已变化`
      : issue &&
          (issue.title !== t.issue.title ||
            issue.body !== t.issue.body ||
            String(dependencies(issue, t.confirmed)) !== String(t.dependencies))
        ? "Issue 或依赖在合入前有变化"
        : p.policyKey !== t.policy
          ? "检查策略在合入前有变化"
          : undefined;
  if (changed) {
    t.mergeWarning = changed + "，旧验收结果不适用于本次合并。";
    invalidate(t);
    delete t.maintenance;
    delete t.feedback;
  } else if (t.status === "ready" && !sameEvidence(t.issue.number, t.pull?.body, pr.body)) {
    t.mergeWarning = `合入时 ${pullLabel(p)} 正文的验收证据与本地记录不符，请人工复核。`;
  } else if (t.status !== "ready" || t.pending || !issue) {
    t.mergeWarning = "远端已合并，未能确认合入前的完整就绪状态，请人工复核。";
  }
  if (issue) t.issue = issue;
  yield* discardStale(t);
  t.pull = pr;
  t.status = "done";
  t.mergedAt = pr.mergedAt ?? new Date().toISOString();
  t.message = "已合入 " + pr.base + (t.mergeWarning ? " · " + t.mergeWarning : "");
  delete t.pendingCreate;
  delete t.hold;
});

function hold(
  t: Task,
  status: "waiting" | "paused",
  message: string,
  problem?: NonNullable<Task["hold"]>["problem"],
) {
  if (t.status === "ready") queue(t);
  t.hold = { status: t.status, message: t.message, problem };
  t.status = status;
  t.message = message;
}

type CheckPoll = Effect.Effect<readonly CiItem[], Problem>;

// A required-check query can take several network round trips. Read it
// before the Issue, PR and base so a concurrent edit can revoke the old
// verdict within this poll. The revision lease discards stale snapshots.
const pollChecks = Effect.fn("pollChecks")(function* (p: Project, tracked: Task[]) {
  const forge = yield* Forge;
  if (!p.remoteChecks || !forge.ciForPoll) return new Map<number, CheckPoll>();
  const check = yield* forge.ciForPoll;
  const pulls = tracked.flatMap((t) =>
    (t.status === "ready" || t.status === "pending") &&
    t.pull?.state === "open" &&
    currentPolicy(p, t)
      ? [t.pull]
      : [],
  );
  const results = yield* Effect.forEach(
    pulls,
    (pr) =>
      check(pr).pipe(
        Effect.result,
        Effect.map((result) => [pr.issue, Effect.fromResult(result)] as const),
      ),
    { concurrency: 4 },
  );
  return new Map(results);
});

const observe = Effect.fn("observe")(function* (
  p: Project,
  t: Task,
  snapshot: Snapshot,
  base: string,
  confirmed: Map<number, number[]>,
  polled?: CheckPoll,
) {
  const forge = yield* Forge;
  const db = yield* Store;
  // state is derived on persist; compare deep equality so key ordering from
  // SQLite or forge Schema decoding never triggers spurious revisions.
  const withoutState = (task: Task) => {
    const { state: _state, ...rest } = task;
    return rest;
  };
  const before = structuredClone(withoutState(t));
  const changedSinceStart = () => !isDeepStrictEqual(withoutState(t), before);
  let readFailure = false;
  const n = t.issue.number;
  // A truncated connection can hide native dependencies or the selected
  // label. Withdraw readiness, but keep the last coherent plan and answers.
  const partial = snapshot.issues.has(n) && snapshot.issueErrors?.get(n);
  const issue = partial ? undefined : snapshot.issues.get(n);
  const observed = snapshot.pulls.find(
    (r) =>
      r.issue === n &&
      (!t.pull || t.pull.number === r.number) &&
      (r.branch === t.branch ||
        (!t.pull && r.state === "merged" && snapshot.closingPulls?.get(n) === r.number)),
  );
  // The base is fetched after PRs so downstream work starts at the merged
  // revision. That same ordering can show a still-open PR beside its own
  // merge. Confirm it first, before invalidating this PR's reviewed evidence.
  // A paused draft may also be merged manually. Its records still belong
  // to the historical revision, even though the merge must carry a warning.
  const pr =
    (t.status === "ready" || t.checks || t.review || t.verification) &&
    t.base !== base &&
    observed?.state === "open" &&
    observed.base === p.base
      ? yield* forge.find(t)
      : observed;
  if (pr?.state === "merged" && pr.base === p.base) {
    yield* complete(p, t, pr, issue);
    return yield* attempt(() => db.save(t, t.message));
  }
  if (t.hold) {
    const { status, message } = t.hold;
    t.status = status;
    t.message = message;
    delete t.hold;
  }
  const pullError = snapshot.pullErrors?.get(n);
  if (pullError) {
    hold(t, "paused", `无法确认原 ${pullLabel(p)}，暂停同步 · ` + pullError, "pull");
    if (changedSinceStart()) yield* attempt(() => db.save(t, t.message));
    return;
  }
  const wasPending = t.status === "pending";
  if (wasPending) queue(t);
  const incoming = pr && incomingHead(t, pr);
  const evidenceChanged =
    pr?.state === "open" &&
    !pr.draft &&
    t.status === "ready" &&
    !sameEvidence(n, t.pull?.body, pr.body);
  // An eventually consistent draft is the expected result of a delayed
  // create. Let publish() re-read and bind it under the recovery lease.
  // Saving that one field during polling would invalidate the very action
  // that must verify it. All other remote changes still invalidate the plan.
  const deferDraft =
    pr?.state === "open" &&
    pr.draft &&
    !t.pull &&
    pr.base === p.base &&
    pr.head === t.head &&
    pr.branch === t.pendingCreate?.branch &&
    current(t, t.pendingCreate) &&
    (yield* attempt(() => db.coordination.reconcilingCreate(t)));
  if (pr && !deferDraft) t.pull = pr;
  const deps = issue ? dependencies(issue, t.confirmed) : t.dependencies;
  const edited = issue && (issue.title !== t.issue.title || issue.body !== t.issue.body);
  const revoke = edited && t.mcp && t.mcp.mode !== "off";
  if (revoke) t.mcp = disabled;
  const policy = p.policyKey;
  const baseMoved = !!t.base && base !== t.base;
  const changed = t.base && (baseMoved || incoming || t.policy !== policy);
  if (issue) t.issue = issue;
  if (incoming) t.incoming = pr.head;
  let incrementalClean = false;
  const priorBase = t.base;
  const priorReview = t.review;
  const priorVerification = t.verification;
  if (
    baseMoved &&
    !incoming &&
    t.policy === policy &&
    !edited &&
    String(deps) === String(t.dependencies) &&
    !t.pending &&
    !p.strictBaseRevalidation &&
    t.head &&
    priorReview?.status === "passed" &&
    current(t, priorReview)
  ) {
    const check = yield* assessBaseAdvance(
      existsSync(t.worktree) ? t.worktree : p.root,
      p.data,
      t.base!,
      t.head,
      base,
      t.spec?.scope,
    );
    incrementalClean = check.clean;
  }
  yield* reconcile(t, deps, !!edited, !!changed, {
    incrementalClean,
    newBase: incrementalClean ? base : undefined,
  });
  if (incrementalClean && priorBase && t.base === base) {
    if (priorReview?.status === "passed") {
      t.review = {
        ...priorReview,
        base,
        reboundFrom: priorReview.reboundFrom ?? priorBase,
      };
    }
    if (priorVerification?.status === "passed" || priorVerification?.status === "skipped") {
      t.verification = {
        ...priorVerification,
        base,
        reboundFrom: priorVerification.reboundFrom ?? priorBase,
      };
    }
  }
  t.policy = policy;
  if (t.pull && (!pr || pr.state !== "open" || pr.base !== p.base)) {
    hold(t, "paused", `原 ${pullLabel(p)} 缺失、已关闭或目标分支不匹配`, "pull");
  } else if (partial) {
    hold(t, "waiting", "#" + n + " " + partial, "issue");
  } else if (!issue || !eligible(p, issue)) {
    const reason = snapshot.issueErrors?.get(n);
    hold(
      t,
      "paused",
      reason ?? "Issue 已关闭、不可用或缺少标签 " + p.label,
      reason ? "issue" : undefined,
    );
  } else {
    const block = dependencyState(n, snapshot, p.base, confirmed, pullLabel(p));
    if (block.message) hold(t, "waiting", block.message, block.problem ? "dependency" : undefined);
  }

  if (evidenceChanged && t.status === "ready") {
    queue(t);
    t.message = `${pullLabel(p)} 正文中的验收证据已变化，等待重新核对`;
  }
  // Reconcile a pending task just like a ready one. If the required
  // contexts are unchanged it needs neither a worker nor a new event.
  const stillWaiting = () =>
    wasPending && t.status === "queued" && t.phase === "gate" && t.head === pr?.head;
  if ((t.status === "ready" && !pr?.draft) || stillWaiting()) {
    yield* observedHead(t).pipe(
      Effect.match({
        onFailure: (error) => {
          t.status = "incomplete";
          t.message = error.message;
        },
        onSuccess: (head) => {
          if (head !== t.head) {
            invalidate(t);
            t.phase = "check";
            queue(t);
          }
        },
      }),
    );
  }
  yield* audit(t);
  if (pr?.state === "open" && (t.status === "ready" || stillWaiting())) {
    if (pr.draft && t.status === "ready") {
      t.status = "manual";
      t.message = `${pullLabel(p)} 已在远端转为草稿。确认可以重新提交后再重试。`;
    } else if (p.remoteChecks) {
      yield* (polled ?? forge.ci(pr)).pipe(
        Effect.match({
          onFailure: (error) => {
            unavailableChecks(t, error);
            if (autonomous(p) && t.intent?.mode === "until-ready" && error.fault === "read") {
              readFailure = true;
              t.status = "incomplete";
              t.message = error.message;
            }
          },
          onSuccess: (items) => {
            const changed = t.status === "ready" && !sameCiEvidence(t.ci?.items, items, t.pull);
            t.ci = { ...binding(t), items };
            const { status, summary } = ciVerdict(items, t.pull);
            if (status === "failed") queue(t);
            else if (status !== "passed") {
              t.status = status;
              t.message = summary;
            } else if (changed) {
              queue(t);
              t.message = `远端必需检查的记录已变化，等待更新 ${pullLabel(p)} 验收证据`;
            }
          },
        }),
      );
    }
  }
  const keepReadyPull = incrementalClean && !pr?.draft && preservedRebind(t);
  if (
    pr?.state === "open" &&
    t.status !== "ready" &&
    !keepReadyPull &&
    (!pr.draft || claimsReadiness(pr.body))
  ) {
    if (changedSinceStart())
      yield* attempt(() => db.save(t, "撤销待合并状态", readFailure ? false : undefined));
    t.pull = yield* withdraw(t, pr);
    if (t.pull.state === "merged" && t.pull.base === p.base) yield* complete(p, t, t.pull, issue);
  }
  if (changedSinceStart())
    yield* attempt(() =>
      db.save(
        t,
        (revoke ? "Issue 标题或正文已变更，撤销原 MCP 授权 · " : "") +
          (t.message || "同步远端状态"),
        readFailure ? "read" : undefined,
      ),
    );
});

// GitHub can omit closing references, notably for non-default target
// branches. A merge already observed on our PR remains valid for that base.
function withConfirmedMerges(
  snapshot: Snapshot,
  known: ReadonlySet<number>,
  base: string,
): Snapshot {
  const merged = new Set([...(snapshot.merged ?? []), ...known]);
  for (const pr of snapshot.pulls) {
    if (pr.state === "merged" && pr.base === base) merged.add(pr.issue);
  }
  return { ...snapshot, merged };
}

const synchronize = Effect.fn("synchronize")(function* (p: Project, start?: TaskStart) {
  const control = yield* DispatchControl;
  const reserved = (n: number) => n !== start?.id && control?.issues.has(n);
  yield* attempt(p.assertConfig);
  yield* validateRemote(p);
  const forge = yield* Forge;
  const db = yield* Store;
  const tracked = yield* attempt(() => db.all(true));
  const revisions = new Map(tracked.map((t) => [t.issue.number, t.revision]));
  const observed = new Map<number, number>();
  const known = yield* attempt(() => db.knownDependencies(p.base));
  const checks = yield* pollChecks(p, tracked);
  yield* attempt(p.assertConfig);
  const snapshot = withConfirmedMerges(yield* forge.snapshot(tracked, known), known.merged, p.base);
  const base = yield* fetchBase(p);
  yield* attempt(p.assertConfig);
  const existing = start && revisions.has(start.id);
  let created = false;
  let rejected: Problem | undefined;
  yield* attempt(() => {
    for (const issue of snapshot.issues.values()) {
      if (!eligible(p, issue) || revisions.has(issue.number) || reserved(issue.number)) continue;
      if (start?.id === issue.number && start.revision !== undefined) continue;
      const options = issue.number === start?.id ? start : undefined;
      try {
        const added = db.ingest(issue, options);
        if (options) created = added;
        revisions.set(issue.number, 0);
      } catch (error) {
        // Invalid intake overrides roll back that insert, not a successful poll.
        if (!options?.execution || !(error instanceof Problem)) throw error;
        rejected = error;
      }
    }
  });
  for (const [n, revision] of revisions) {
    yield* Effect.acquireUseRelease(
      attempt(() => (reserved(n) ? undefined : db.observe(n, revision))),
      (t) =>
        t
          ? observe(p, t, snapshot, base, known.confirmed, checks.get(n))
              .pipe(
                Effect.provideService(RegisterChild, (pid) => db.attach(n, pid)),
                Effect.catch((error) =>
                  attempt(() => {
                    t.status = "incomplete";
                    t.message = `同步 ${pullLabel(p)} 失败 · ` + error.message;
                    db.save(t, t.message, error.fault);
                  }),
                ),
              )
              .pipe(
                Effect.andThen(() => {
                  if (start?.id !== n || created) return Effect.void;
                  if (
                    start.create ||
                    !existing ||
                    (start.revision !== undefined && t.revision !== start.revision)
                  ) {
                    rejected = problem("任务记录已变更，请刷新后重试");
                    return Effect.void;
                  }
                  const { mcp, execution } = start;
                  const authorizeRun =
                    start.authorizeRun &&
                    (autonomous(p) || !!t.intent) &&
                    t.intent?.mode !== "until-ready";
                  if (!mcp && !execution && !authorizeRun) return Effect.void;
                  const intervention = !!(
                    execution ||
                    mcp ||
                    t.intent?.mode === "paused" ||
                    t.intent?.mode === "terminated"
                  );
                  // Both edits share the observation lease and one revision.
                  // A local rejection does not make a good poll an outage.
                  return attempt(() => {
                    p.assertConfig();
                    if (execution) setExecution(p, t, execution);
                    if (mcp) setGrant(t, mcp);
                    if (authorizeRun) {
                      if (t.status === "done") throw problem("任务已合并");
                      setIntent(t, "until-ready");
                    }
                  }).pipe(
                    Effect.matchEffect({
                      onFailure: (error) =>
                        Effect.sync(() => {
                          rejected = error;
                        }),
                      onSuccess: () =>
                        attempt(() =>
                          db.save(
                            t,
                            "用户配置 " +
                              [
                                authorizeRun && "执行到就绪",
                                mcp && mcpText(mcp),
                                execution && changeText(execution),
                              ]
                                .filter(Boolean)
                                .join(" · "),
                            undefined,
                            intervention,
                          ),
                        ),
                    }),
                  );
                }),
              )
          : Effect.void,
      (t) =>
        Effect.sync(() => {
          if (t) {
            observed.set(n, t.revision);
            db.release(n);
          }
        }),
    );
  }
  if (start && !rejected && !observed.has(start.id))
    rejected = problem("未能领取指定的任务，请核对标签、任务修订和运行状态");
  yield* attempt(p.assertConfig);
  return { observed, base, rejected };
});

// Keep outages separate from task evidence. A failed poll cannot prove
// anything about changes on a particular PR or its target branch.
export const sync = Effect.fn("sync")(function* (p: Project, start?: TaskStart) {
  const db = yield* Store;
  if (start?.revision !== undefined) yield* attempt(() => db.get(start.id, String(start.revision)));
  if (start?.create && (yield* attempt(() => db.get(start.id))))
    return yield* problem("该 Issue 已领取，请打开已有任务核对授权");
  const result = yield* synchronize(p, start).pipe(
    Effect.tapError((error) =>
      error === p.configChanged.reason ? Effect.void : attempt(() => db.markSync(false)),
    ),
    Effect.tap(() => attempt(() => db.markSync(true))),
  );
  if (result.rejected) return yield* result.rejected;
  return result;
});

export const depend = Effect.fn("depend")(function* (
  p: Project,
  n: number,
  on: number,
  remove: boolean,
  version?: string,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  const t = yield* attempt(() => {
    const t = db.get(n, revision);
    if (!t || t.status === "done") throw problem("未找到可修改依赖的任务");
    if (version && (t.version !== Number(version) || (!remove && !t.spec)))
      throw problem("任务说明版本已变更，请先执行 ronde show " + n + " 或重新生成报告");
    if (!Number.isSafeInteger(on) || on <= 0) throw problem("请指定前置 Issue 编号");
    if (remove && !t.confirmed.includes(on)) throw problem("只能撤回用户确认的依赖");
    if (!remove && addedMinutes !== undefined && t.confirmed.includes(on))
      throw problem("已经确认该依赖，未重复记录用时");
    const confirmed = new Set(t.confirmed);
    if (remove) confirmed.delete(on);
    else confirmed.add(on);
    t.confirmed = Array.from(confirmed);
    return t;
  });
  // Keep the dependency and the loss of local readiness in one transaction.
  // A network error must not leave an obsolete decision open for merging.
  const next = dependencies(t.issue, t.confirmed);
  if (String(next) !== String(t.dependencies)) {
    yield* reconcile(t, next, false, false);
    hold(t, "waiting", `人工依赖已保存，等待同步前置 ${pullLabel(p)} 状态`);
  }
  yield* attempt(() => db.saveAction(t, (remove ? "撤销" : "确认") + "依赖 #" + on, addedMinutes));
  yield* sync(p).pipe(
    Effect.mapError((error) =>
      problem(
        `人工依赖已保存，远端同步未完成。请核对 ${pullLabel(p)} 并执行 ronde sync。\n` +
          error.message,
      ),
    ),
  );
});

export const liveContext = Effect.fn("liveContext")(function* (p: Project, t: Task) {
  const forge = yield* Forge;
  const db = yield* Store;
  const known = yield* attempt(() => db.knownDependencies(p.base));
  yield* attempt(p.assertConfig);
  const snapshot = yield* forge.snapshot([t], known, true);
  const base = yield* remoteBase(p);
  yield* attempt(p.assertConfig);
  return {
    snapshot: withConfirmedMerges(snapshot, known.merged, p.base),
    base,
    confirmed: known.confirmed,
  };
});

// A one-shot run can spend hours draining the queue. The original poll
// only covers the first wave. Reconfirm consent and the base before a
// delayed task creates a worktree or starts even a read-only session.
export const refreshClaim = Effect.fn("refreshClaim")(function* (
  p: Project,
  t: Task,
  previousBase: string,
) {
  const { snapshot, base, confirmed } = yield* liveContext(p, t);
  yield* observe(p, t, snapshot, base, confirmed);
  if (t.status === "queued" && base !== previousBase) yield* ensureBase(p, base);
  return base;
});

export const fresh = Effect.fn("fresh")(function* (p: Project, t: Task) {
  const phase = t.phase;
  const { snapshot, base, confirmed } = yield* liveContext(p, t);
  yield* observe(p, t, snapshot, base, confirmed);
  return base === t.base && !t.incoming && t.phase === phase && t.status === "queued";
});
