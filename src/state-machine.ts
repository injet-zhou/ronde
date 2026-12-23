import type { Assessment, Reframed } from "./protocol.ts";
import type {
  Binding,
  CheckReport,
  CiItem,
  Feedback,
  Pull,
  RuleProposal,
  VerificationReport,
} from "./model.ts";

export type VerificationSkip = Binding & {
  status: "skipped";
  reason: "no-skill" | "low-risk-fast-track";
  dir?: never;
  evidence?: never;
};

export type ReviewReport = Binding &
  import("./protocol.ts").Review & { dir: string; evidence: import("./evidence.ts").Manifest };

export type CiReport = Binding & { items: readonly CiItem[] };

export type WorkerInfo = {
  dir: string;
  summary: string;
  reviewGaps?: readonly string[];
  blocked?: {
    workspace: string;
    gaps: readonly string[];
    needsRuleUpdate: boolean;
  };
};

export type RuleRequest = { summary: string; feedback?: Feedback };
export type HoldProblem = "dependency" | "issue" | "pull";
export type BlockedKind = "incomplete" | "manual" | "paused" | "policy-drift";

export type AttemptRecord = {
  repair: number;
  at: string;
  base: string;
  head: string;
  stage: "check" | "review" | "verify" | "ci";
  signature?: string;
  summary: string;
  diffStat: string;
  keyHunk?: string;
  errorExcerpt: string;
  passedChecks: string[];
  strategy?: "repair" | "focus" | "split";
  checkpointHead?: string;
};

export type PlanningState = {
  kind: "Planning";
  substage: "assess" | "reframe" | "sharpen";
  assessment?: Assessment;
  reframed?: Reframed;
  directionRequest?: { version: number; reason: string; reassess?: boolean };
};

export type WaitingDecisionState = {
  kind: "WaitingDecision";
  specVersion: number;
  pendingQuestions: readonly string[];
  pendingDesign?: { preview: string; page: string; directionsCount: number };
  pendingApproval?: { token: string; candidate: string; reasons: readonly string[] };
  resumePhase:
    | "implement"
    | "check"
    | "publish"
    | "review"
    | "maintain"
    | "verify"
    | "gate";
};

export type WaitingDependencyState = {
  kind: "WaitingDependency";
  blockers: string;
  problem?: HoldProblem;
  resumeState: TaskState;
};

export type ImplementingState = {
  kind: "Implementing";
  specVersion: number;
  base: string;
  head: string;
  repair: number;
  attempts: readonly AttemptRecord[];
  feedback?: Feedback;
  ruleRequest?: RuleRequest;
};

export type VerifyingState = {
  kind: "Verifying";
  substage: "check" | "publish" | "review" | "maintain" | "verify" | "gate";
  specVersion: number;
  base: string;
  head: string;
  checks?: CheckReport;
  review?: ReviewReport;
  verify?: VerificationReport | VerificationSkip;
  ci?: CiReport;
  pull?: Pull;
  pendingCreate?: Binding & { branch: string };
  proposal?: RuleProposal;
  maintenance?: RuleProposal;
  ruleRequest?: RuleRequest;
  feedback?: Feedback;
};

export type ReadyState = {
  kind: "Ready";
  specVersion: number;
  base: string;
  head: string;
  pull: Pull;
  evidenceIds: readonly string[];
};

export type BlockedState = {
  kind: "Blocked";
  reason: string;
  kindCode: BlockedKind;
  problem?: HoldProblem;
  integrityFault?: true;
  resumeState: TaskState;
};

export type DoneState = {
  kind: "Done";
  mergedAt: string;
  pull: Pull;
  mergeWarning?: string;
};

// Structured projection persisted as `state_kind` in SQLite hot table.
// Operational fields remain on Task until a full single-source migration.
export type TaskState =
  | PlanningState
  | WaitingDecisionState
  | WaitingDependencyState
  | ImplementingState
  | VerifyingState
  | ReadyState
  | BlockedState
  | DoneState;

export type TaskStateKind = TaskState["kind"];

export type TransitionPolicy = {
  maxRepairs: number;
  strictBaseRevalidation?: boolean;
};

// Events actually driven through `reconcile.ts` today (no dead speculative variants).
export type TaskEvent =
  | { type: "IssueEdited" }
  | { type: "DependenciesChanged"; dependencies: readonly number[] }
  | {
      type: "BaseChanged";
      base: string;
      head: string;
      hasPending: boolean;
      incrementalClean?: boolean;
    };

export type DomainEvent = {
  type: "plan_reset" | "artifacts_invalidated" | "base_rebound" | "rule_proposal_cleared" | "pending_stale";
  detail: string;
};

export type SideEffect =
  | { type: "discard_pending"; reason: string }
  | { type: "invalidate_maintenance" }
  | { type: "remove_rule_tree" }
  | { type: "clear_worker" }
  | { type: "clear_direction_request"; keepIfNotEdited?: boolean }
  | { type: "clear_rule_feedback" }
  | { type: "clear_feedback" }
  | { type: "clear_rule_request" }
  | { type: "clear_auto_mcp_decision" }
  | { type: "invalidate_artifacts"; keepReviewAndVerify?: boolean };

export type TransitionResult = {
  nextState: TaskState;
  domainEvents: DomainEvent[];
  sideEffects: SideEffect[];
};

const unwrapResume = (state: TaskState): TaskState =>
  state.kind === "WaitingDependency" || state.kind === "Blocked"
    ? unwrapResume(state.resumeState)
    : state;

function resetToPlanning(edited: boolean, detail: string): TransitionResult {
  return {
    nextState: { kind: "Planning", substage: "assess" },
    domainEvents: [{ type: "plan_reset", detail }],
    sideEffects: [
      ...(edited ? [{ type: "clear_auto_mcp_decision" as const }] : []),
      { type: "clear_worker" },
      { type: "clear_direction_request", keepIfNotEdited: !edited },
      { type: "clear_rule_feedback" },
      { type: "clear_feedback" },
      { type: "clear_rule_request" },
      { type: "invalidate_maintenance" },
      { type: "remove_rule_tree" },
      { type: "invalidate_artifacts" },
    ],
  };
}

export function transition(
  state: TaskState,
  event: TaskEvent,
  policy: TransitionPolicy,
): TransitionResult {
  if (state.kind === "Done") return { nextState: state, domainEvents: [], sideEffects: [] };
  if (event.type === "IssueEdited") return resetToPlanning(true, "需求文本已变更，重新规划");
  if (event.type === "DependenciesChanged") return resetToPlanning(false, "任务依赖已变更，重新规划");

  const core = unwrapResume(state);
  const keepReviewAndVerify = !!event.incrementalClean && !policy.strictBaseRevalidation;
  const sideEffects: SideEffect[] = [];
  const domainEvents: DomainEvent[] = [];

  if (event.hasPending) {
    sideEffects.push({ type: "discard_pending", reason: "基线已前进，丢弃过期在途回执" });
    domainEvents.push({ type: "pending_stale", detail: "基线已前进，保留旧执行记录待核对" });
  }
  sideEffects.push({
    type: "invalidate_artifacts",
    keepReviewAndVerify: keepReviewAndVerify ? true : undefined,
  });
  domainEvents.push({
    type: keepReviewAndVerify ? "base_rebound" : "artifacts_invalidated",
    detail: keepReviewAndVerify
      ? "基线前进且无文件冲突，保留审查结论并重跑检查"
      : "基线已前进，使旧验证结果失效",
  });

  if (core.kind === "Planning") {
    sideEffects.push({ type: "remove_rule_tree" });
    return { nextState: { kind: "Planning", substage: "assess" }, domainEvents, sideEffects };
  }
  if (core.kind === "WaitingDecision" && core.pendingApproval) {
    sideEffects.push({ type: "remove_rule_tree" });
    return {
      nextState: {
        kind: "Verifying",
        substage: "check",
        specVersion: core.specVersion,
        base: event.base,
        head: event.head,
      },
      domainEvents: [...domainEvents, { type: "rule_proposal_cleared", detail: "基线变化清除待审批规则候选" }],
      sideEffects,
    };
  }
  if (core.kind === "Verifying" || core.kind === "Ready") {
    if (!keepReviewAndVerify) sideEffects.push({ type: "remove_rule_tree" });
    return {
      nextState: {
        kind: "Verifying",
        substage: "check",
        specVersion: core.specVersion,
        base: event.base,
        head: event.head,
        ...(keepReviewAndVerify && core.kind === "Verifying"
          ? { review: core.review, verify: core.verify, maintenance: core.maintenance, pull: core.pull }
          : {}),
      },
      domainEvents,
      sideEffects,
    };
  }
  return { nextState: state, domainEvents, sideEffects };
}
