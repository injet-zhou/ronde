import { Effect } from "effect";
import { discardStale } from "./jobs.ts";
import {
  deriveTaskState,
  invalidate,
  invalidateMaintenance,
  transition,
  type Task,
  type Pull,
} from "./model.ts";

export const incomingHead = (t: Task, pr: Pull) => pr.head !== t.pull?.head && pr.head !== t.head;

export function queue(t: Pick<Task, "status" | "message">) {
  t.status = "queued";
  t.message = "";
}

export const reconcile = Effect.fn("reconcile")(function* (
  t: Task,
  deps: number[],
  edited: boolean,
  changed: boolean,
  options?: { incrementalClean?: boolean; newBase?: string },
) {
  const replan = edited || String(deps) !== String(t.dependencies);
  const resume = !replan && t.hold ? t.hold : t;
  const stale = (replan || changed) && t.pending?.dir;
  if (stale) yield* discardStale(t);

  const event = edited
    ? ({ type: "IssueEdited" } as const)
    : replan
      ? ({ type: "DependenciesChanged", dependencies: deps } as const)
      : changed
        ? ({
            type: "BaseChanged",
            base: options?.newBase ?? t.base ?? "",
            head: t.head ?? "",
            hasPending: !!stale,
            incrementalClean: options?.incrementalClean,
          } as const)
        : undefined;

  if (event) {
    const result = transition(deriveTaskState(t), event, { maxRepairs: 0 });
    for (const fx of result.sideEffects) {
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
        if (t.spec) queue(resume);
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
    if (replan) {
      delete t.assessment;
      delete t.reframed;
      delete t.spec;
      delete t.preview;
      t.phase = "assess";
      queue(t);
    } else if (changed) {
      if (options?.incrementalClean && t.spec) {
        if (options.newBase) t.base = options.newBase;
        t.phase = "check";
      } else if (t.spec && t.phase !== "implement") {
        t.phase = "check";
      }
      if (resume.status === "ready" || resume.status === "pending") queue(resume);
    }
    t.state = result.nextState;
  }

  if (stale) {
    resume.status = "incomplete";
    resume.message = "中断期间需求、提交或检查策略已变化，请核对上次执行目录 " + stale;
  }
  t.dependencies = deps;
  if (event || stale) t.state = deriveTaskState(t);
});
