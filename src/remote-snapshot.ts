import { Effect } from "effect";
import type { Project } from "./config.ts";
import { dependencies } from "./dependencies.ts";
import type { Problem } from "./errors.ts";
import type { Repository } from "./forge.ts";
import {
  eligible,
  type Issue,
  type KnownDependencies,
  type Pull,
  type Snapshot,
  type Task,
} from "./model.ts";

// Both remote forges follow the same graph. A partial page may invalidate a
// single issue but must not let us pick one of two conflicting snapshots.
export function issueQueue(p: Project, tracked: Task[], prior: KnownDependencies) {
  const issues = new Map<number, Issue>();
  const merged = new Set(prior.merged);
  const issueErrors = new Map<number, string>();
  const need = new Set(tracked.filter((t) => t.status !== "done").map((t) => t.issue.number));
  function record(issue: Issue, mergedAt: readonly (string | null)[], error?: string) {
    const n = issue.number;
    const previous = issues.get(n);
    if (previous) {
      const name = p.forge === "gitlab" ? "GitLab" : "GitHub";
      const reason = name + " 分页期间 Issue 编号重复，等待下一轮完整列表";
      issueErrors.set(n, reason);
      if (!prior.merged.has(n)) merged.delete(n);
      issues.set(n, { ...previous, blockers: [reason] });
      return;
    }
    if (error) issueErrors.set(n, error);
    issues.set(n, issue);
    // Historical delivery of a reopened issue does not complete this task.
    // Once we own a PR/MR, only its observed merge can release dependents.
    const since = prior.unpublishedSince.get(n);
    if (
      !error &&
      !eligible(p, issue) &&
      !prior.trackedPulls.has(n) &&
      mergedAt.some((time) => time && Date.parse(time) > (since ? Date.parse(since) : -Infinity))
    )
      merged.add(n);
    if (merged.has(n) && !eligible(p, issue)) return;
    for (const dep of dependencies(issue, prior.confirmed.get(n)))
      if (!merged.has(dep)) need.add(dep);
  }
  const finish = (fetchIssue: (n: number) => Effect.Effect<void, Problem>) =>
    Effect.gen(function* () {
      const seen = new Set<number>();
      while (need.size) {
        const ids = Array.from(need).filter((n) => !issues.has(n) && !seen.has(n));
        need.clear();
        yield* Effect.forEach(
          ids,
          (n) => {
            seen.add(n);
            if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) return Effect.void;
            return fetchIssue(n).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  issueErrors.set(n, error.message);
                }),
              ),
            );
          },
          { concurrency: 4, discard: true },
        );
      }
      return { issues, merged, issueErrors, pulls: [] } satisfies Snapshot;
    });
  return { record, finish };
}

export function remoteSnapshot(
  readIssues: Repository["snapshot"],
  find: Repository["find"],
  findUnpublished?: (t: Task, closing?: number) => ReturnType<Repository["find"]>,
): Repository["snapshot"] {
  return Effect.fn("forge.snapshot")(function* (
    tracked: Task[],
    prior: KnownDependencies,
    focused = false,
  ) {
    const state = yield* readIssues(tracked, prior, focused);
    const active = tracked.filter(
      (t) =>
        t.status !== "done" &&
        (t.pull ||
          t.phase === "publish" ||
          (findUnpublished &&
            state.issues.has(t.issue.number) &&
            !state.issueErrors?.has(t.issue.number))),
    );
    const pullErrors = new Map<number, string>();
    const pulls = yield* Effect.forEach(
      active,
      (t) => {
        const read =
          !t.pull && findUnpublished
            ? findUnpublished(t, state.closingPulls?.get(t.issue.number))
            : find(t);
        return read.pipe(
          Effect.catch((error) => {
            pullErrors.set(t.issue.number, error.message);
            return Effect.succeed(undefined);
          }),
        );
      },
      { concurrency: 4 },
    );
    return { ...state, pullErrors, pulls: pulls.filter((pr): pr is Pull => !!pr) };
  });
}
