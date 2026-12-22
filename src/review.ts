import { repairInput } from "./coordination.ts";
import { mismatch, sealReport } from "./evidence.ts";
import { needsMaintenance } from "./maintenance.ts";
import { Effect } from "effect";
import { ask, sessionAgent, stageGuidance } from "./agent.ts";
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
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readText } from "./files.ts";
import { requirements, reviewSchema, verificationSchema, type Review } from "./protocol.ts";
import { skill } from "./skills.ts";
import { Store } from "./store.ts";

const preview = (patch: string) => ({
  diff: patch.slice(0, 64000),
  diffTruncated: patch.length > 64000,
});

const executedChecks = (t: Task) =>
  current(t, t.checks)
    ? t.checks?.items.map(({ name, code, status }) => ({ name, code, status }))
    : [];

// Repairing a reproduced failure cannot approve the change. Every repaired
// head still needs fresh checks, independent review and complete acceptance.
function requestRepair(p: Project, t: Task, report: Review) {
  if (
    report.status !== "failed" ||
    !report.findings.length ||
    (report.gaps.length && !report.probes.length)
  )
    return false;
  const run = t.agentRuns?.at(-1);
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

// Older controllers downgraded a failed review with gaps to incomplete.
// Only the sealed original verdict can authorize a repair on retry.
export const retryReview = Effect.fn("review.retry")(function* (p: Project, t: Task) {
  const r = t.review;
  if (
    t.phase !== "review" ||
    t.pending ||
    !r ||
    r.status !== "incomplete" ||
    !r.gaps.length ||
    !r.findings.length ||
    !r.probes.length ||
    !current(t, r) ||
    !currentPolicy(p, t) ||
    t.repairs >= p.maxRepairs
  )
    return false;
  if (!r.evidence?.["report.json"] || (yield* Effect.promise(() => mismatch(r))))
    return yield* problem("审查记录已变更，无法恢复修复 " + r.dir);
  const report = yield* attempt(() => JSON.parse(readText(join(r.dir, "report.json"))));
  if (
    !isDeepStrictEqual(report, {
      status: "failed",
      summary: r.summary,
      findings: r.findings,
      gaps: r.gaps,
      risks: r.risks,
      probes: r.probes,
      features: r.features,
    })
  )
    return false;
  return requestRepair(p, t, report);
});

export const review = Effect.fn("review")(function* (p: Project, t: Task) {
  const db = yield* Store;
  const patch = yield* diff(t);
  const agent = yield* sessionAgent(p, t, "review");
  const guided = stageGuidance(t);
  const { result, dir, driver } = yield* ask(
    p,
    t,
    agent,
    reviewSchema,
    "Apply interrogate independently to the entire diff. Read only. Summarize intent from the issue and spec. " +
      "Run the adversarial checks yourself in this session without arena, subagents or extra worktrees. " +
      "Include at least one executed counterexample in probes with steps, expected and actual. " +
      (guided
        ? "Return failed for reproduced defects, with steps, expected and actual in findings. Record only missing evidence required for this review in gaps. If blocked without a confirmed defect, return incomplete. " +
          "Use risks for optional experiments, deployment limitations and out-of-scope concerns. executedChecks lists scheduler results for this head. Do not repeat the entire suite. Revisit any previousGaps relevant to the diff. "
        : "Record reproduced defects in findings, unconfirmed risks in risks and missing evidence in gaps. Return incomplete if necessary checks cannot run. ") +
      "Inspect featureMap if specified and report affected " +
      "entries in features. " +
      (fileToolsOnly(agent)
        ? "If diffTruncated is true and you cannot inspect all changes, return incomplete and explain the gap."
        : "Use git diff base...head if the preview is truncated."),
    {
      skill: yield* skill(t, "interrogate"),
      spec: t.spec,
      featureMap: p.featureMap,
      ...(guided ? { executedChecks: executedChecks(t), previousGaps: t.worker?.reviewGaps } : {}),
      ...preview(patch),
    },
  );
  yield* clean(t, t.head);
  t.review = { ...binding(t), ...result, dir, evidence: yield* sealReport(dir, driver) };
  if (!requestRepair(p, t, result)) {
    if (
      result.status !== "passed" ||
      result.gaps.length ||
      result.findings.length ||
      !result.probes.length
    ) {
      t.review = { ...t.review, status: "incomplete" };
      return yield* problem(
        result.gaps.join("\n") ||
          (result.findings.length
            ? "审查状态与缺陷清单矛盾，请核对 " + dir
            : "审查缺少可复现步骤、预期与实际结果"),
      );
    } else {
      t.phase = (yield* needsMaintenance(p, t)) ? "maintain" : "verify";
    }
  }
  yield* attempt(() => db.save(t, "审查 " + result.status + " · " + dir));
});

// Also used when retrying a pre-upgrade task stopped before dispatch.
export function skipUnconfiguredVerification(p: Project, t: Task) {
  if (
    p.verifySkill ||
    t.phase !== "verify" ||
    t.pending ||
    t.verification ||
    !currentPolicy(p, t) ||
    !current(t, t.checks) ||
    t.checks?.status !== "passed" ||
    !reviewed(t)
  )
    return false;
  t.verification = { ...binding(t), status: "skipped", reason: "no-skill" };
  t.phase = "gate";
  return true;
}

export const verify = Effect.fn("verify")(function* (p: Project, t: Task) {
  const db = yield* Store;
  if (!p.verifySkill) {
    if (!skipUnconfiguredVerification(p, t))
      return yield* problem("无法跳过独立验收，请核对本次提交的检查、审查和执行记录");
    return yield* attempt(() => db.save(t, verificationSkipText));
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
    "Start an independent acceptance session. Run the repository skill against this exact checkout. " +
      "When an explicit revision or user decision supersedes an original requirement, document that change as evidence for the original ID. " +
      "For every requirement return its id, status, actual method, observation and concrete evidence such as command output. " +
      "List any confirmed defects with steps, expected and actual. A failed verdict needs at least one failed item and a reproducible finding. Return each required ID exactly once, even for failed runs. If the environment, evidence or skill is missing, return incomplete and describe gaps." +
      (filesOnly ? " Use the supplied base-to-head diff and read files independently." : "") +
      (filesOnly
        ? " executedChecks lists checks previously run by Ronde against this exact commit. It cannot replace the required item-by-item evidence."
        : "") +
      (stageGuidance(t)
        ? " Use gaps only for missing evidence needed by the required items. Put non-blocking deployment limitations, unrelated skips and explicitly excluded scope in risks."
        : ""),
    {
      spec: t.spec,
      skill: yield* skill(t, name, p.verifySkill),
      requirements: required,
      ...(filesOnly ? preview(yield* diff(t)) : {}),
      ...(filesOnly ? { executedChecks: executedChecks(t) } : {}),
    },
  );
  yield* clean(t, t.head);
  t.verification = {
    ...binding(t),
    ...result,
    dir,
    evidence: yield* sealReport(dir, driver),
  };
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
  } else if (
    result.status !== "passed" ||
    failures.length ||
    result.findings.length ||
    gaps.length
  ) {
    t.verification = { ...t.verification, status: "incomplete" };
    return yield* problem(
      gaps.join("\n") ||
        (result.status === "incomplete"
          ? "验收未完成，请核对 " + dir
          : "验收状态、分项证据与缺陷清单不一致，请核对 " + dir),
    );
  } else t.phase = "gate";
  yield* attempt(() => db.save(t, "验收 " + result.status + " · " + dir));
});
