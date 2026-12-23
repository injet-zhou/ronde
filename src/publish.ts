import { pullLabel } from "./hosting.ts";
import { ciVerdict, sameCiEvidence, unavailableChecks } from "./ci.ts";
import { audit } from "./evidence.ts";
import { Effect, Result } from "effect";
import { checkGap, type Project } from "./config.ts";
import { attempt, problem, type Problem } from "./errors.ts";
import { Forge } from "./forge.ts";
import { clean, push } from "./git.ts";
import {
  autonomous,
  binding,
  current,
  failed,
  invalidate,
  eligible,
  type CiItem,
  type Pull,
  type Task,
  preservedRebind,
  verified,
} from "./model.ts";
import { fresh, liveContext } from "./sync.ts";
import { blockers, dependencies } from "./dependencies.ts";
import { withdraw } from "./withdraw.ts";
import { Store } from "./store.ts";

import { pullBody, sameEvidence } from "./report.ts";

export const publish = Effect.fn("publish")(function* (p: Project, t: Task) {
  const forge = yield* Forge;
  const db = yield* Store;
  if (checkGap(p) || !current(t, t.checks) || t.checks?.status !== "passed")
    return yield* problem("提交没有对应的必需检查");
  const stopped = () => db.stopped(t);
  let existing = yield* forge.find(t);
  if (yield* attempt(stopped)) return;
  const keepReady =
    !!existing &&
    !existing.draft &&
    preservedRebind(t) &&
    current(t, t.checks) &&
    t.checks?.status === "passed";
  if (
    t.pendingCreate &&
    (!existing ||
      !current(t, t.pendingCreate) ||
      t.pendingCreate.branch !== t.branch ||
      existing.head !== t.pendingCreate.head ||
      existing.branch !== t.pendingCreate.branch)
  )
    return yield* problem("未能核对上次创建结果，已阻止重复创建，请检查远端后再手动重试", "write");
  if (!existing && t.pull) return yield* problem(`找不到原 ${pullLabel(p)}，已阻止重复创建`);
  if (existing) {
    if (existing.base !== p.base || existing.state !== "open")
      return yield* problem(`原 ${pullLabel(p)} 状态或目标分支已变化`);
    if (existing.head !== t.pull?.head && existing.head !== t.head)
      return yield* problem(`${pullLabel(p)} 分支在检查后已变化，请先同步并核对远端提交`);
    if (!existing.draft && !keepReady) existing = yield* forge.draft(existing, true);
  }
  if (yield* attempt(stopped)) return;
  yield* push(p, t, existing?.head, stopped);
  if (yield* attempt(stopped)) return;
  if (existing) {
    const updated = yield* forge.find(t);
    if (
      !updated ||
      updated.number !== existing.number ||
      updated.head !== t.head ||
      updated.state !== "open" ||
      updated.base !== p.base ||
      updated.draft !== existing.draft
    )
      return yield* problem(`推送后原 ${pullLabel(p)} 的状态已变化`);
    existing = updated;
  }
  yield* attempt(p.assertConfig);
  if (yield* attempt(stopped)) return;
  const body = yield* attempt(() => pullBody(t, existing?.body, keepReady));
  if (!existing && autonomous(p)) {
    t.pendingCreate = { ...binding(t), branch: t.branch };
    yield* attempt(() => db.save(t, "已记录草稿创建意图"));
  }
  if (yield* attempt(() => db.stopped(t))) return;
  t.pull = yield* forge.publish(t, body, existing);
  if (keepReady && !t.pull.draft) {
    // Incremental base rebind: keep the ready PR out of draft, update its
    // evidence in place and return it to ready after deterministic checks.
    if (
      t.pull.state !== "open" ||
      t.pull.head !== t.head ||
      t.pull.branch !== t.branch ||
      t.pull.base !== p.base ||
      !sameEvidence(t.issue.number, body, t.pull.body)
    )
      return yield* problem(`远端 ${pullLabel(p)} 与本次检查的提交不一致`);
    yield* audit(t);
    t.status = "ready";
    t.message = "待人工合并";
    yield* attempt(() =>
      db.save(
        t,
        t.verification?.status === "skipped"
          ? "基线已前进且无冲突，保留审查与验收结论，待人工合并"
          : "基线已前进且无冲突，保留审查结论并更新就绪证据",
      ),
    );
    return;
  }
  if (
    t.pull.state !== "open" ||
    !t.pull.draft ||
    t.pull.head !== t.head ||
    t.pull.branch !== t.branch ||
    t.pull.base !== p.base
  )
    return yield* problem(`远端 ${pullLabel(p)} 与本次检查的提交不一致`);
  delete t.pendingCreate;
  const reviewValid = current(t, t.review) && t.review?.status === "passed";
  const verifyValid = verified(t);
  t.phase = reviewValid ? (verifyValid ? "gate" : "verify") : "review";
  yield* attempt(() => db.save(t, `草稿 ${pullLabel(p)} ` + t.pull!.url));
});

// Apply remote results only after checking the PR and base they belong to.
function evaluateChecks(p: Project, t: Task, outcome: Result.Result<readonly CiItem[], Problem>) {
  if (Result.isFailure(outcome)) {
    if (autonomous(p) && outcome.failure.fault === "read") {
      delete t.ci;
      throw outcome.failure;
    }
    return unavailableChecks(t, outcome.failure);
  }
  const items = outcome.success;
  t.ci = { ...binding(t), items };
  const { status, summary } = ciVerdict(items, t.pull);
  if (status === "passed") return undefined;
  if (status === "incomplete") throw problem(summary);
  if (status === "failed") {
    const failedNames = items.filter((i) => i.bucket === "fail").map((i) => i.name);
    (t.attempts ??= []).push({
      repair: t.repairs,
      at: new Date().toISOString(),
      base: t.base ?? "",
      head: t.head ?? "",
      stage: "ci",
      signature: failedNames.join(",").slice(0, 16) || "ci-fail",
      summary,
      diffStat: "",
      errorExcerpt: summary.slice(0, 1500),
      passedChecks: items.filter((i) => i.bucket === "pass").map((i) => i.name),
    });
    if (t.attempts.length > 10) t.attempts = t.attempts.slice(-10);
    failed(p, t, {
      stage: "ci",
      summary,
      requirementIds: failedNames,
    });
    return "远程必需检查失败 " + summary;
  }
  t.status = "pending";
  t.message = summary;
  return summary;
}

export const gate = Effect.fn("gate")(function* (p: Project, t: Task) {
  const db = yield* Store;
  const forge = yield* Forge;
  const reports = [t.checks, t.review];
  const verification = t.verification;
  if (
    !t.spec ||
    t.spec.questions.length ||
    (t.spec.design?.directions.length && !t.spec.choice) ||
    checkGap(p) ||
    !verification ||
    !current(t, verification) ||
    (p.verifySkill
      ? verification.status !== "passed" &&
        !(verification.status === "skipped" && verification.reason === "low-risk-fast-track")
      : verification.status !== "skipped" ||
        (verification.reason !== "no-skill" && verification.reason !== "low-risk-fast-track")) ||
    reports.some((report) => report?.status !== "passed" || !current(t, report))
  )
    return yield* problem("仍有未决事项，或检查、审查、验收记录与当前提交或配置不符");
  yield* clean(t, t.head);
  if (!t.pull || t.pull.head !== t.head || t.pull.base !== p.base || t.pull.state !== "open")
    return yield* problem("远端或检出提交已变化，请重新核对");
  const query = (pr: Pull) => Effect.result(p.remoteChecks ? forge.ci(pr) : Effect.succeed([]));
  const items = yield* query(t.pull);
  // Checks may block on the provider. Re-read the Issue and PR before
  // interpreting a failure, recording pending checks or promoting the PR.
  if (!(yield* fresh(p, t))) return;
  if (yield* attempt(() => db.stopped(t))) return;
  const pr = t.pull;
  if ((!pr.draft && !preservedRebind(t)) || pr.head !== t.head)
    return yield* problem("待发布的草稿已变化");
  const blocked = yield* attempt(() => evaluateChecks(p, t, items));
  if (blocked) return yield* attempt(() => db.save(t, blocked));
  yield* audit(t);
  if (t.status === "incomplete") return yield* problem(t.message);
  const body = yield* attempt(() => pullBody(t, pr.body, true));
  const checkGrant = () =>
    attempt(() => {
      p.assertConfig();
      db.assertStep(t);
      if (db.stopped(t)) throw problem("已暂停发布");
    });
  const promote = Effect.gen(function* () {
    yield* checkGrant();
    const candidate = yield* forge.publish(t, body, pr);
    if (candidate.head !== t.head || candidate.state !== "open" || candidate.base !== p.base)
      return yield* problem(`${pullLabel(p)} 提交或合并目标已变化`);
    if (!sameEvidence(t.issue.number, body, candidate.body))
      return yield* problem(`远端 ${pullLabel(p)} 未返回本次验收证据，请核对正文`);
    yield* checkGrant();
    if (candidate.draft) yield* forge.draft(candidate, false);
    // Switching out of draft can itself start a new required check.
    // A successful new result also belongs in the owner's copy of the
    // evidence. Recheck after editing it, but never loop on a moving CI.
    let expected = body;
    for (let attemptIndex = 0; ; attemptIndex++) {
      const latest = yield* query(candidate);
      const live = yield* liveContext(p, t);
      const n = t.issue.number;
      const issue = live.snapshot.issues.get(n);
      if (
        !issue ||
        !eligible(p, issue) ||
        issue.title !== t.issue.title ||
        issue.body !== t.issue.body ||
        String(dependencies(issue, t.confirmed)) !== String(t.dependencies) ||
        blockers(n, live.snapshot, p.base, live.confirmed)
      )
        return yield* problem(`切换 ${pullLabel(p)} 状态期间 Issue 或依赖已变化`);
      const confirmed = live.snapshot.pulls.find(
        (pull) => pull.issue === n && pull.number === pr.number && pull.branch === t.branch,
      );
      if (
        !confirmed ||
        confirmed.draft ||
        confirmed.state !== "open" ||
        confirmed.head !== t.head ||
        confirmed.base !== p.base ||
        live.base !== t.base
      )
        return yield* problem(`无法确认远端 ${pullLabel(p)} 已在当前版本就绪`);
      if (!sameEvidence(n, expected, confirmed.body))
        return yield* problem(`${pullLabel(p)} 就绪期间验收证据已变化，请核对正文`);
      yield* clean(t, t.head);
      yield* audit(t);
      if (t.status === "incomplete") return yield* problem(t.message);
      yield* checkGrant();
      const changed =
        Result.isSuccess(latest) && !sameCiEvidence(t.ci?.items, latest.success, t.pull);
      const blocked = yield* attempt(() => evaluateChecks(p, t, latest));
      if (blocked || !changed) return { confirmed, blocked };
      const refreshed = yield* attempt(() => pullBody(t, confirmed.body, true));
      if (sameEvidence(n, refreshed, confirmed.body)) return { confirmed, blocked };
      if (attemptIndex > 0)
        return yield* problem(`切换 ${pullLabel(p)} 状态期间远端检查记录持续变化，请稳定后重试`);
      const updated = yield* forge.publish(t, refreshed, confirmed);
      if (
        updated.draft ||
        updated.state !== "open" ||
        updated.head !== t.head ||
        updated.base !== p.base ||
        !sameEvidence(n, refreshed, updated.body)
      )
        return yield* problem(`无法确认 ${pullLabel(p)} 已更新远端检查记录，请核对正文`);
      expected = refreshed;
    }
  });
  const promoted = yield* promote.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const observed = yield* forge.find(t);
        if (observed) {
          t.pull = yield* withdraw(t, observed);
          if (t.pull.head !== t.head) {
            invalidate(t);
            t.incoming = t.pull.head;
            t.phase = "check";
          }
        }
        if (observed && t.pull?.draft && !t.incoming && (yield* attempt(() => db.stopped(t)))) {
          yield* attempt(() => db.save(t, "发布已暂停，保留草稿"));
          return;
        }
        return yield* error;
      }),
    ),
  );
  if (!promoted) return;
  t.pull = promoted.confirmed;
  const reason = promoted.blocked;
  if (reason) {
    t.pull = yield* withdraw(t, promoted.confirmed);
    return yield* attempt(() => db.save(t, reason));
  }
  delete t.feedback;
  t.status = "ready";
  t.message = "待人工合并";
  yield* attempt(() =>
    db.save(
      t,
      verification.status === "skipped" ? "独立验收已跳过，待人工合并" : "验收通过，待人工合并",
    ),
  );
});
