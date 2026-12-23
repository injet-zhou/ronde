import type { AgentSnapshot, AgentStage, Execution, ExecutionChange } from "./execution.ts";
import type { Manifest } from "./evidence.ts";
import type { Trial } from "./metrics.ts";
import { Schema as S } from "effect";
import { join } from "node:path";
import type { Project } from "./config.ts";
import { disabled, type McpGrant } from "./mcp-policy.ts";
import type { Call, SessionPolicy } from "./mcp-session.ts";
import type { Assessment, Brief, Reframed, Review, Verification, Maintenance } from "./protocol.ts";

export const issueNumber = S.Int.check(S.isGreaterThan(0));
export const issueSchema = S.Struct({
  number: issueNumber,
  title: S.String,
  body: S.String,
  state: S.Literals(["open", "closed"]),
  labels: S.Array(S.String),
  dependencies: S.Array(issueNumber),
  blockers: S.optionalKey(S.Array(S.String)),
});
export type Issue = typeof issueSchema.Type;
export const pullSchema = S.Struct({
  number: issueNumber,
  issue: issueNumber,
  branch: S.String,
  base: S.String,
  head: S.String,
  state: S.Literals(["open", "closed", "merged"]),
  draft: S.Boolean,
  url: S.String,
  body: S.String,
  mergedAt: S.NullOr(S.String),
});
export type Pull = typeof pullSchema.Type;
export type SyncHealth = {
  lastSuccessAt: string | null;
  failedSince: string | null;
};
export type KnownDependencies = {
  trackedPulls: ReadonlyMap<number, { branch: string; number: number | null }>;
  unpublishedSince: ReadonlyMap<number, string>;
  confirmed: ReadonlyMap<number, number[]>;
  merged: ReadonlySet<number>;
};
export interface Snapshot {
  issues: ReadonlyMap<number, Issue>;
  pulls: ReadonlyArray<Pull>;
  merged?: ReadonlySet<number>;
  closingPulls?: ReadonlyMap<number, number>;
  issueErrors?: ReadonlyMap<number, string>;
  pullErrors?: ReadonlyMap<number, string>;
}
export interface Binding {
  version: number;
  base: string;
  head: string;
}
export type Verdict = "passed" | "failed" | "incomplete";
export type CheckItem = {
  name: string;
  command: readonly string[];
  code: number | null;
  dir: string;
  output: string;
  evidence: Manifest;
  status: Verdict;
};
export type CheckReport = Binding & { status: Verdict; items: CheckItem[] };
export type VerificationReport = Binding &
  Verification & {
    dir: string;
    evidence: Manifest;
    reboundFrom?: string;
    reboundFromHead?: string;
  };
// Only the scheduler can skip acceptance. The agent's verdict schema stays strict.
type VerificationSkip = Binding & {
  status: "skipped";
  reason: "no-skill" | "low-risk-fast-track";
  dir?: never;
  evidence?: never;
  reboundFrom?: string;
  reboundFromHead?: string;
};
export const verificationSkipText = "未配置 verifySkill，已跳过独立验收";
export type Feedback = {
  strategy?: "repair" | "focus" | "split";
  requirementIds?: string[];
  stage: string;
  summary: string;
  checks?: CheckItem[];
  findings?: readonly Finding[];
  gaps?: readonly string[];
};
export type Finding = { steps: string; expected: string; actual: string };
export type RuleProposal = Binding &
  Maintenance & {
    afterReview?: boolean;
    dir: string;
    candidate: string;
    key: string;
    patch: string;
    evidence: Manifest;
    approval?: string;
    approvalMode?: "gate" | "evidence";
    approvalReasons?: readonly string[];
    approvedAt?: string;
  };

export const ciItem = S.Struct({
  name: S.String,
  state: S.String,
  bucket: S.Literals(["pass", "pending", "fail", "cancel", "skipping"]),
  link: S.NullOr(S.String),
  description: S.NullOr(S.String),
});
export type CiItem = typeof ciItem.Type;

export type TaskStart = {
  id: number;
  authorizeRun?: boolean;
  mcp?: McpGrant;
  execution?: ExecutionChange;
  revision?: number;
  create?: boolean;
};
export type AgentRun = {
  stage: AgentStage;
  version: number;
  repair: number;
  dir: string;
  key: string;
  agent: AgentSnapshot;
  malformed?: Binding & { evidence: Manifest };
  gapEvidence?: Manifest;
  counterexample?: Binding & { input: string; evidence: Manifest };
};

import {
  transition,
  type AttemptRecord,
  type BlockedKind,
  type TaskState,
  type TaskStateKind,
  type TransitionPolicy,
  type TaskEvent,
  type DomainEvent,
  type SideEffect,
  type TransitionResult,
} from "./state-machine.ts";
export type {
  AttemptRecord,
  BlockedKind,
  TaskState,
  TaskStateKind,
  TransitionPolicy,
  TaskEvent,
  DomainEvent,
  SideEffect,
  TransitionResult,
};
export { transition };

export interface Task {
  // Canonical algebraic state machine representation.
  state: TaskState;
  // Attempt ledger for structured repair memory (Phase 6).
  attempts?: AttemptRecord[];
  // Risk tier determined from deterministic change metrics (Phase 5).
  riskTier?: "low" | "standard" | "high";
  // Persist before a create. Absence on a subsequent GET is not proof that a POST failed.
  pendingCreate?: Binding & { branch: string };
  integrityFault?: true;
  contentTree?: string;
  intent?: {
    mode: "intake" | "until-ready" | "paused" | "terminated";
    at: string;
    startedAt?: string;
  };
  execution?: Execution;
  agentRuns?: AgentRun[];
  mcp?: McpGrant;
  mcpRuns?: Array<{
    dir: string;
    key: string;
    driver: Project["agent"]["driver"];
    policy: SessionPolicy;
    initialized: boolean;
    calls: Call[];
    evidence: Manifest;
  }>;
  original: Issue;
  issue: Issue;
  revision: number;
  version: number;
  base?: string;
  head?: string;
  assessment?: Assessment;
  reframed?: Reframed;
  preview?: string;
  directionRequest?: { version: number; reason: string; reassess?: boolean };
  spec?: Brief;
  worker?: {
    dir: string;
    summary: string;
    reviewGaps?: readonly string[];
    blocked?: {
      workspace: string;
      gaps: readonly string[];
      needsRuleUpdate: boolean;
    };
  };
  ruleRequest?: { summary: string; feedback?: Feedback };
  checks?: CheckReport;
  retest?: { name: string; head: string; result?: CheckItem };
  feedback?: Feedback;
  ci?: Binding & { items: readonly CiItem[] };
  pull?: Pull;
  policy?: string;
  maintenance?: RuleProposal;
  priorRules?: { base: string; candidate: string; paths: string[] };
  proposal?: RuleProposal;
  ruleTree?: string;
  ruleFeedback?: { reason: string; summary: string; changes: Maintenance["changes"] };
  incoming?: string;
  hold?: { status: Task["status"]; message: string; problem?: "dependency" | "issue" | "pull" };
  mergedAt?: string;
  mergeWarning?: string;
  trial?: Trial;
  verification?: VerificationReport | VerificationSkip;
  review?: Binding &
    Review & { dir: string; evidence: Manifest; reboundFrom?: string; reboundFromHead?: string };
  pending?: {
    mcp?: SessionPolicy;
    dir: string;
    key: string;
    kind: "check" | "agent";
    driver?: Project["agent"]["driver"];
    dispatchedAt?: string;
    timeoutSeconds?: number;
    deadline?: number;
    checkName?: string;
  };
  tokens: number;
  unknownUsage: number;
  status:
    | "queued"
    | "pending"
    | "waiting"
    | "paused"
    | "incomplete"
    | "manual"
    | "decision"
    | "ready"
    | "done";
  phase: AgentStage | "check" | "publish" | "gate";
  branch: string;
  confirmed: number[];
  dependencies: number[];
  worktree: string;
  initialCheckout?: string;
  checkoutId?: string;
  repairs: number;
  message: string;
  createdAt: string;
  updatedAt: string;
}

export type TaskView = Task & {
  running: boolean;
  recovery?: "detached" | "receipt" | "unconfirmed";
  recordedStatus?: "ready" | "pending" | "decision";
};

export function deriveTaskState(t: Task): TaskState {
  if (t.status === "done" && t.pull) {
    return {
      kind: "Done",
      mergedAt: t.mergedAt ?? t.updatedAt,
      pull: t.pull,
      mergeWarning: t.mergeWarning,
    };
  }
  const coreState = (): TaskState => {
    if (["assess", "reframe", "sharpen"].includes(t.phase)) {
      return {
        kind: "Planning",
        substage: t.phase as "assess" | "reframe" | "sharpen",
        assessment: t.assessment,
        reframed: t.reframed,
        directionRequest: t.directionRequest,
      };
    }
    if (t.status === "decision" && t.spec) {
      return {
        kind: "WaitingDecision",
        specVersion: t.version,
        pendingQuestions: t.spec.questions,
        pendingDesign:
          t.spec.design?.directions.length && !t.spec.choice && t.preview
            ? {
                preview: t.preview,
                page: t.spec.design.page,
                directionsCount: t.spec.design.directions.length,
              }
            : undefined,
        pendingApproval: t.proposal?.approval
          ? {
              token: t.proposal.approval,
              candidate: t.proposal.candidate,
              reasons: t.proposal.approvalReasons ?? [],
            }
          : undefined,
        resumePhase: t.phase as Exclude<Task["phase"], "assess" | "reframe" | "sharpen">,
      };
    }
    if (t.status === "ready" && t.pull && t.base && t.head) {
      const evidenceIds = [
        ...(t.checks?.items.map((c) => c.dir) ?? []),
        ...(t.review?.dir ? [t.review.dir] : []),
        ...(t.verification && t.verification.status !== "skipped" ? [t.verification.dir] : []),
        ...(t.maintenance?.dir ? [t.maintenance.dir] : []),
      ];
      return {
        kind: "Ready",
        specVersion: t.version,
        base: t.base,
        head: t.head,
        pull: t.pull,
        evidenceIds,
      };
    }
    if (t.phase === "implement") {
      return {
        kind: "Implementing",
        specVersion: t.version,
        base: t.base ?? "",
        head: t.head ?? "",
        repair: t.repairs,
        attempts: t.attempts ?? [],
        feedback: t.feedback,
        ruleRequest: t.ruleRequest,
      };
    }
    return {
      kind: "Verifying",
      substage: t.phase as "check" | "publish" | "review" | "maintain" | "verify" | "gate",
      specVersion: t.version,
      base: t.base ?? "",
      head: t.head ?? "",
      checks: t.checks,
      review: t.review,
      verify: t.verification,
      ci: t.ci,
      pull: t.pull,
      pendingCreate: t.pendingCreate,
      proposal: t.proposal,
      maintenance: t.maintenance,
      ruleRequest: t.ruleRequest,
      feedback: t.feedback,
    };
  };
  if (t.status === "waiting") {
    return {
      kind: "WaitingDependency",
      blockers: t.hold?.message || t.message,
      problem: t.hold?.problem,
      resumeState: coreState(),
    };
  }
  if (t.status === "incomplete" || t.status === "manual" || t.status === "paused") {
    return {
      kind: "Blocked",
      reason: t.message,
      kindCode: t.status,
      problem: t.hold?.problem,
      integrityFault: t.integrityFault,
      resumeState: coreState(),
    };
  }
  return coreState();
}

export function newTask(p: Project, issue: Issue, mcp: McpGrant = disabled): Task {
  const now = new Date().toISOString();
  const task = {
    issue,
    original: issue,
    mcp,
    revision: 0,
    version: 0,
    phase: "assess",
    status: "queued",
    branch: "ronde/issue-" + issue.number,
    worktree: join(p.trees, "issue-" + issue.number),
    confirmed: [],
    dependencies: [],
    tokens: 0,
    unknownUsage: 0,
    repairs: 0,
    message: "",
    createdAt: now,
    updatedAt: now,
  } as unknown as Task;
  task.state = deriveTaskState(task);
  return task;
}
export function eligible(p: Project, issue: Issue) {
  return issue.state === "open" && issue.labels.includes(p.label);
}
export function autonomous(p: Project) {
  return p.coordinator?.mode === "pilot" || p.coordinator?.mode === "adaptive";
}

export function setIntent(t: Task, mode: NonNullable<Task["intent"]>["mode"]) {
  const at = new Date().toISOString();
  t.intent = {
    mode,
    at,
    startedAt: t.intent?.startedAt ?? (mode === "until-ready" ? at : undefined),
  };
}
export function currentPolicy(p: Project, t: Task) {
  return !p.configChanged.aborted && p.policyKey === t.policy && eligible(p, t.issue);
}
export function binding(t: Task): Binding {
  if (!t.head || !t.base || !t.version) throw new Error("缺少任务版本或提交");
  return { head: t.head, base: t.base, version: t.version };
}
export function current(t: Task, bound?: Binding) {
  return !!bound && bound.head === t.head && bound.base === t.base && bound.version === t.version;
}

export function reviewed(t: Task) {
  return current(t, t.review) && t.review?.status === "passed";
}

export function verified(t: Task) {
  return (
    current(t, t.verification) &&
    (t.verification?.status === "passed" || t.verification?.status === "skipped")
  );
}

// An incrementally rebound task keeps its prior review/verify verdicts while
// deterministic checks re-run on the new base. Its ready PR must not be
// withdrawn into draft and promoted again.
export function preservedRebind(t: Task) {
  return (
    reviewed(t) &&
    verified(t) &&
    (t.review?.reboundFrom !== undefined || t.verification?.reboundFrom !== undefined)
  );
}

// Remote CI and environment failures can be retried on the same commit.
// Only a confirmed review/acceptance defect calls for a local correction.
export function manualDefect(t: Task) {
  return (
    t.status === "manual" &&
    !t.pending &&
    (t.feedback?.stage === "review" || t.feedback?.stage === "verify")
  );
}
export function abandonPending(t: Task) {
  if (t.pending?.kind === "agent") t.unknownUsage++;
  delete t.pending;
}
// Invalid evidence can no longer approve a candidate. The commit ID and
// reviewed paths are still needed to find later reversions on this PR.
export function invalidateMaintenance(t: Task) {
  if (!t.maintenance) return;
  t.priorRules = {
    base: t.maintenance.base,
    candidate: t.maintenance.candidate,
    paths: t.maintenance.changes.map((c) => c.path),
  };
  delete t.maintenance;
}
export function invalidate(t: Task) {
  delete t.retest;
  delete t.ci;
  delete t.checks;
  delete t.review;
  delete t.verification;
}
export type TransitionContext = {
  replan?: boolean;
  edited?: boolean;
  incrementalClean?: boolean;
  newBase?: string;
  resume?: Pick<Task, "status" | "message">;
};

function applySideEffects(
  t: Task,
  effects: readonly SideEffect[],
  resume: Pick<Task, "status" | "message">,
) {
  for (const fx of effects) {
    if (fx.type === "clear_auto_mcp_decision" && t.mcp?.mode === "auto") delete t.mcp.decision;
    else if (fx.type === "clear_worker") delete t.worker;
    else if (fx.type === "clear_direction_request") {
      if (!fx.keepIfNotEdited) delete t.directionRequest;
      else if (t.directionRequest) t.directionRequest.reassess = true;
    } else if (fx.type === "clear_rule_feedback") delete t.ruleFeedback;
    else if (fx.type === "clear_feedback" && t.feedback) {
      delete t.feedback;
      if (t.spec && t.phase !== "assess") t.phase = "check";
    } else if (fx.type === "clear_rule_request") delete t.ruleRequest;
    else if (fx.type === "invalidate_maintenance") invalidateMaintenance(t);
    else if (fx.type === "remove_rule_tree" && (t.proposal || t.phase === "assess")) {
      delete t.proposal;
      delete t.ruleTree;
      if (t.spec) {
        resume.status = "queued";
        resume.message = "";
      }
    } else if (fx.type === "invalidate_artifacts") {
      if (fx.keepReviewAndVerify) {
        delete t.retest;
        delete t.ci;
        delete t.checks;
      } else {
        invalidate(t);
        if (t.ruleRequest?.feedback) delete t.ruleRequest;
      }
    }
  }
}

// Apply the pure algebraic transition and its explicit side effects to the
// persisted Task projection. Reconcile stays responsible only for async stale
// receipt disposal; no ad-hoc field deletions live there anymore.
export function applyTaskTransition(
  t: Task,
  event: TaskEvent,
  policy: TransitionPolicy,
  context: TransitionContext = {},
): TransitionResult {
  const result = transition(t.state ?? deriveTaskState(t), event, policy);
  const resume = context.resume ?? t;
  applySideEffects(t, result.sideEffects, resume);
  if (event.type === "IssueEdited" || event.type === "DependenciesChanged") {
    delete t.assessment;
    delete t.reframed;
    delete t.spec;
    delete t.preview;
    t.phase = "assess";
    t.status = "queued";
    t.message = "";
  } else if (event.type === "BaseChanged") {
    if (context.incrementalClean && t.spec) {
      if (context.newBase) t.base = context.newBase;
      t.phase = "check";
    } else if (t.spec && t.phase !== "implement") {
      t.phase = "check";
    }
    if (resume.status === "ready" || resume.status === "pending") {
      resume.status = "queued";
      resume.message = "";
    }
  }
  t.state = result.nextState;
  return result;
}

export function failed(p: Project, t: Task, feedback: Feedback) {
  t.feedback = feedback;
  if (t.repairs >= p.maxRepairs) {
    t.status = "manual";
    t.message =
      (p.maxRepairs ? "已用完 " + t.repairs + " 轮自动修复。" : "已停用自动修复。") +
      feedback.summary;
    t.state = deriveTaskState(t);
    return;
  }
  t.phase = "implement";
  t.message = "";
  invalidate(t);
  t.state = deriveTaskState(t);
}
