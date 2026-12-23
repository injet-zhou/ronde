import { repairInput } from "./coordination.ts";
import { sealReport } from "./evidence.ts";
import { needsMaintenance } from "./maintenance.ts";
import { Effect } from "effect";
import { ask, sessionAgent } from "./agent.ts";
import type { Project } from "./config.ts";
import { fileToolsOnly } from "./harness.ts";
import { attempt, problem } from "./errors.ts";
import { clean, diff } from "./git.ts";
import {
  autonomous,
  binding,
  current,
  currentPolicy,
  failed,
  reviewed,
  verificationSkipText,
  type Task,
} from "./model.ts";
import { basename, dirname } from "node:path";
import { requirements, reviewSchema, verificationSchema, type Review, type Verification } from "./protocol.ts";
import { skill } from "./skills.ts";
import { Store } from "./store.ts";
import { recordAttempt } from "./work.ts";

export const diffPreview = (patch: string) => ({
  diff: patch.slice(0, 64000),
  diffTruncated: patch.length > 64000,
});

export const executedChecks = (t: Task) =>
  current(t, t.checks)
    ? t.checks?.items.map(({ name, code, status }) => ({ name, code, status }))
    : [];

export const reviewInstructions = (filesOnly: boolean) =>
  "Apply interrogate independently to the entire diff. Read only. Summarize intent from the issue and spec. " +
  "Run the adversarial checks yourself in this session without arena, subagents or extra worktrees. " +
  "Include at least one executed counterexample in probes with steps, expected and actual. " +
  "Return failed for reproduced defects, with steps, expected and actual in findings. Record only missing evidence required for this review in gaps. If blocked without a confirmed defect, return incomplete. " +
  "Use risks for optional experiments, deployment limitations and out-of-scope concerns. executedChecks lists scheduler results for this head. Do not repeat the entire suite. Revisit any previousGaps relevant to the diff. " +
  "Inspect featureMap if specified and report affected " +
  "entries in features. " +
  (filesOnly
    ? "If diffTruncated is true and you cannot inspect all changes, return incomplete and explain the gap."
    : "Use git diff base...head if the preview is truncated.");

export const verifyInstructions = (filesOnly: boolean) =>
  "Start an independent acceptance session. Run the repository skill against this exact checkout. " +
  "When an explicit revision or user decision supersedes an original requirement, document that change as evidence for the original ID. " +
  "For every requirement return its id, status, actual method, observation and concrete evidence such as command output. " +
  "List any confirmed defects with steps, expected and actual. A failed verdict needs at least one failed item and a reproducible finding. Return each required ID exactly once, even for failed runs. If the environment, evidence or skill is missing, return incomplete and describe gaps." +
  (filesOnly ? " Use the supplied base-to-head diff and read files independently." : "") +
  (filesOnly
    ? " executedChecks lists checks previously run by Ronde against this exact commit. It cannot replace the required item-by-item evidence."
    : "") +
  " Use gaps only for missing evidence needed by the required items. Put non-blocking deployment limitations, unrelated skips and explicitly excluded scope in risks.";

export const isConfirmedReviewDefect = (report: Review) =>
  report.status === "failed" &&
  report.findings.length > 0 &&
  (!report.gaps.length || report.probes.length > 0);

// Repairing a reproduced failure cannot approve the change. Every repaired
// head still needs fresh checks, independent review and complete acceptance.
export function requestRepair(p: Project, t: Task, report: Review, runDir?: string) {
  if (!isConfirmedReviewDefect(report)) return false;
  const targetDir = runDir ?? t.review?.dir;
  const run = targetDir ? [...(t.agentRuns ?? [])].reverse().find((r) => r.dir === targetDir) : t.agentRuns?.at(-1);
  if (run && run.dir === t.review?.dir) {
    if (autonomous(p))
      run.counterexample = { ...binding(t), input: repairInput(t), evidence: t.review.evidence };
    else if (report.gaps.length) run.gapEvidence = t.review.evidence;
  }
  failed(p, t, {
    stage: "review",
    summary: report.summary + "\n" + report.findings.map((f) => f.actual).join("\n"),
    findings: report.findings,
    ...(report.gaps.length ? { gaps: report.gaps } : {}),
  });
  return true;
}

export const applyReviewVerdict = Effect.fn("review.applyVerdict")(function* (
  p: Project,
  t: Task,
  result: Review,
  dir: string,
  evidence: import("./evidence.ts").Manifest,
  nextPhase: "verify" | "maintain" = "verify",
) {
  t.review = { ...binding(t), ...result, dir, evidence };
  if (isConfirmedReviewDefect(result)) {
    yield* recordAttempt(t, {
      stage: "review",
      summary: result.summary,
      errorExcerpt: result.findings
        .map((f) => `${f.steps}: expected ${f.expected}, actual ${f.actual}`)
        .join("\n"),
      signatureSource: result.findings[0]!.actual,
      passedChecks: t.checks?.status === "passed" ? t.checks.items.map((i) => i.name) : [],
      checkpointHead: t.head,
    });
    requestRepair(p, t, result, dir);
    return "failed" as const;
  }
  if (
    result.status !== "passed" ||
    result.gaps.length ||
    result.findings.length ||
    !result.probes.length
  ) {
    t.phase = "review";
    t.review = { ...t.review, status: "incomplete" };
    return yield* problem(
      result.gaps.join("\n") ||
        (result.findings.length
          ? "审查状态与缺陷清单矛盾，请核对 " + dir
          : "审查缺少可复现步骤、预期与实际结果"),
    );
  }
  const needsMaint = yield* needsMaintenance(p, t);
  t.phase = needsMaint ? "maintain" : nextPhase;
  return needsMaint ? ("maintain" as const) : ("passed" as const);
});

export const applyVerifyVerdict = Effect.fn("verify.applyVerdict")(function* (
  p: Project,
  t: Task,
  required: readonly { id: string }[],
  result: Verification,
  dir: string,
  evidence: import("./evidence.ts").Manifest,
) {
  t.verification = { ...binding(t), ...result, dir, evidence };
  // A complete failed matrix is actionable. Preserve conflicting reports for
  // clarification without spending a repair on an unverified diagnosis.
  const missing = new Set(required.map((r) => r.id));
  const gaps = [...result.gaps];
  const failures: string[] = [];
  for (const item of result.items) {
    if (!missing.delete(item.id)) gaps.push("重复或未知的验收编号 " + item.id);
    if (item.status === "incomplete") gaps.push("验收证据不完整 " + item.id);
    if (item.status === "failed") failures.push(item.id);
  }
  if (missing.size) gaps.push("验收缺少证据 " + [...missing].join(", "));
  if (result.status === "failed" && failures.length && result.findings.length && !gaps.length) {
    yield* recordAttempt(t, {
      stage: "verify",
      summary: failures.join(", ") + " · " + result.summary,
      errorExcerpt: result.findings
        .map((f) => `${f.steps}: expected ${f.expected}, actual ${f.actual}`)
        .join("\n"),
      signatureSource: failures.join(",") + ":" + result.findings[0]!.actual,
      passedChecks: t.checks?.status === "passed" ? t.checks.items.map((i) => i.name) : [],
      checkpointHead: t.head,
    });
    failed(p, t, {
      stage: "verify",
      requirementIds: failures,
      summary:
        failures.join(", ") +
        " · " +
        result.summary +
        "\n" +
        result.findings.map((f) => f.actual).join("\n"),
      findings: result.findings,
    });
    return "failed" as const;
  }
  if (result.status !== "passed" || failures.length || result.findings.length || gaps.length) {
    t.phase = "verify";
    t.verification = { ...t.verification, status: "incomplete" };
    return yield* problem(
      gaps.join("\n") ||
        (result.status === "incomplete"
          ? "验收未完成，请核对 " + dir
          : "验收状态、分项证据与缺陷清单不一致，请核对 " + dir),
    );
  }
  t.phase = "gate";
  return "passed" as const;
});

export const review = Effect.fn("review")(function* (p: Project, t: Task) {
  const db = yield* Store;
  const patch = yield* diff(t);
  const agent = yield* sessionAgent(p, t, "review");
  const { result, dir, driver } = yield* ask(
    p,
    t,
    agent,
    reviewSchema,
    reviewInstructions(fileToolsOnly(agent)),
    {
      skill: yield* skill(t, "interrogate"),
      spec: t.spec,
      featureMap: p.featureMap,
      executedChecks: executedChecks(t),
      previousGaps: t.worker?.reviewGaps,
      ...diffPreview(patch),
    },
  );
  yield* clean(t, t.head);
  yield* applyReviewVerdict(p, t, result, dir, yield* sealReport(dir, driver));
  yield* attempt(() => db.save(t, "审查 " + result.status + " · " + dir));
});

// Also used when retrying a pre-upgrade task stopped before dispatch.
export function skipUnconfiguredVerification(p: Project, t: Task) {
  if (
    !t.pending &&
    !t.verification &&
    currentPolicy(p, t) &&
    current(t, t.checks) &&
    t.checks?.status === "passed" &&
    reviewed(t) &&
    t.phase === "verify"
  ) {
    if (!p.verifySkill) {
      t.verification = { ...binding(t), status: "skipped", reason: "no-skill" };
      t.phase = "gate";
      return true;
    }
    if (p.riskPolicy?.lowFastTrack && t.riskTier === "low") {
      t.verification = { ...binding(t), status: "skipped", reason: "low-risk-fast-track" };
      t.phase = "gate";
      return true;
    }
  }
  return false;
}

export const verify = Effect.fn("verify")(function* (p: Project, t: Task) {
  const db = yield* Store;
  if (!p.verifySkill || (p.riskPolicy?.lowFastTrack && t.riskTier === "low")) {
    if (!skipUnconfiguredVerification(p, t))
      return yield* problem("无法跳过独立验收，请核对本次提交的检查、审查和执行记录");
    return yield* attempt(() =>
      db.save(
        t,
        p.verifySkill ? "低风险快速通道，已跳过独立验收" : verificationSkipText,
      ),
    );
  }
  const name = basename(dirname(p.verifySkill));
  if (!name.startsWith("verify-") || basename(p.verifySkill) !== "SKILL.md")
    return yield* problem("请指定仓库 verify-xxx/SKILL.md");
  const required = requirements(t.spec!);
  const agent = yield* sessionAgent(p, t, "verify");
  const filesOnly = fileToolsOnly(agent);
  const { result, dir, driver } = yield* ask(
    p,
    t,
    agent,
    verificationSchema,
    verifyInstructions(filesOnly),
    {
      spec: t.spec,
      skill: yield* skill(t, name, p.verifySkill),
      requirements: required,
      ...(filesOnly ? diffPreview(yield* diff(t)) : {}),
      ...(filesOnly ? { executedChecks: executedChecks(t) } : {}),
    },
  );
  yield* clean(t, t.head);
  yield* applyVerifyVerdict(p, t, required, result, dir, yield* sealReport(dir, driver));
  yield* attempt(() => db.save(t, "验收 " + result.status + " · " + dir));
});
