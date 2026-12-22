import { sealReport } from "./evidence.ts";
import { needsMaintenance } from "./maintenance.ts";
import { Effect } from "effect";
import { ask, sessionAgent } from "./agent.ts";
import type { Project } from "./config.ts";
import { fileToolsOnly } from "./harness.ts";
import { attempt, problem } from "./errors.ts";
import { clean, diff } from "./git.ts";
import { binding, current, currentPolicy, failed, reviewed, verificationSkipText, type Task } from "./model.ts";
import { basename, dirname } from "node:path";
import { requirements, reviewSchema, verificationSchema } from "./protocol.ts";
import { skill } from "./skills.ts";
import { Store } from "./store.ts";

const preview = (patch: string) => ({
  diff: patch.slice(0, 64000),
  diffTruncated: patch.length > 64000,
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
    "Apply interrogate independently to the entire diff. Read only. Summarize intent from the issue and spec. " +
      "Run the adversarial checks yourself in this session without arena, subagents or extra worktrees. " +
      "Include at least one executed counterexample in probes with steps, expected and actual. " +
      "Record reproduced defects in findings, unconfirmed risks in risks and missing evidence in gaps. " +
      "Return incomplete if necessary checks cannot run. Inspect featureMap if specified and report affected " +
      "entries in features. " +
      (fileToolsOnly(agent)
        ? "If diffTruncated is true and you cannot inspect all changes, return incomplete and explain the gap."
        : "Use git diff base...head if the preview is truncated."),
    {
      skill: yield* skill(t, "interrogate"),
      spec: t.spec,
      featureMap: p.featureMap,
      ...preview(patch),
    },
  );
  yield* clean(t, t.head);
  t.review = { ...binding(t), ...result, dir, evidence: yield* sealReport(dir, driver) };
  if (result.status === "failed" && result.findings.length && !result.gaps.length) {
    failed(p, t, {
      stage: "review",
      summary: result.summary + "\n" + result.findings.map((f) => f.actual).join("\n"),
      findings: result.findings,
    });
  } else if (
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
      (filesOnly
        ? " Use the supplied base-to-head diff and read files independently. executedChecks lists checks previously run by Ronde against this exact commit. It cannot replace the required item-by-item evidence."
        : ""),
    {
      spec: t.spec,
      skill: yield* skill(t, name, p.verifySkill),
      requirements: required,
      ...(filesOnly
        ? {
            ...preview(yield* diff(t)),
            executedChecks: current(t, t.checks)
              ? t.checks?.items.map(({ name, code, status }) => ({ name, code, status }))
              : [],
          }
        : {}),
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
