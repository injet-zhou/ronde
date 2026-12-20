import { Effect } from "effect";
import { discardStale } from "./jobs.ts";
import { invalidate, invalidateMaintenance, type Task, type Pull } from "./model.ts";

export const incomingHead = (t: Task, pr: Pull) => pr.head !== t.pull?.head && pr.head !== t.head;

export function queue(t: Pick<Task, "status" | "message">) {
  t.status = "queued";
  t.message = "";
}

function resetPlan(t: Task, issueEdited: boolean) {
  if (t.mcp?.mode === "auto") delete t.mcp.decision;
  delete t.assessment;
  delete t.reframed;
  delete t.spec;
  delete t.preview;
  if (issueEdited) delete t.directionRequest;
  else if (t.directionRequest) t.directionRequest.reassess = true;
  delete t.feedback;
  delete t.worker;
  delete t.ruleRequest;
  invalidateMaintenance(t);
  if (issueEdited) delete t.ruleFeedback;
  delete t.proposal;
  delete t.ruleTree;
  t.phase = "assess";
  invalidate(t);
  queue(t);
}

export const reconcile = Effect.fn("reconcile")(function* (
  t: Task,
  deps: number[],
  edited: boolean,
  changed: boolean,
) {
  // A PR can move during withdrawal after the task was put on hold.
  // Revise its resume state without lifting the hold.
  const replan = edited || String(deps) !== String(t.dependencies);
  const resume = !replan && t.hold ? t.hold : t;
  // A receipt belongs to the entire policy, including checks that completed
  // before this command. Never resume an isolated step under new inputs.
  const stale = (replan || changed) && t.pending?.dir;
  if (stale) yield* discardStale(t);
  if (replan) resetPlan(t, edited);
  else if (changed) {
    invalidate(t);
    if (t.ruleRequest?.feedback) delete t.ruleRequest;
    if (t.feedback) {
      delete t.feedback;
      t.phase = "check";
    }
    if (t.proposal) {
      delete t.proposal;
      delete t.ruleTree;
      queue(resume);
    }
    if (t.spec && t.phase !== "implement") t.phase = "check";
    if (resume.status === "ready" || resume.status === "pending") queue(resume);
  }
  if (stale) {
    resume.status = "incomplete";
    resume.message = "中断期间需求、提交或检查策略已变化，请核对上次执行目录 " + stale;
  }
  t.dependencies = deps;
});
