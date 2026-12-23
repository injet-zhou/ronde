import { Effect } from "effect";
import { discardStale } from "./jobs.ts";
import { applyTaskTransition, deriveTaskState, type Task, type Pull } from "./model.ts";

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
    applyTaskTransition(
      t,
      event,
      { maxRepairs: 0 },
      {
        replan,
        edited,
        incrementalClean: options?.incrementalClean,
        newBase: options?.newBase,
        resume,
      },
    );
  }

  if (stale) {
    resume.status = "incomplete";
    resume.message = "中断期间需求、提交或检查策略已变化，请核对上次执行目录 " + stale;
  }
  t.dependencies = deps;
  if (event || stale) t.state = deriveTaskState(t);
});
