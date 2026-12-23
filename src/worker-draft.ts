import { Effect } from "effect";
import { join } from "node:path";
import type { Project } from "./config.ts";
import { changesSince } from "./changes.ts";
import { problem } from "./errors.ts";
import { mismatch } from "./evidence.ts";
import { readText } from "./files.ts";
import { repositoryKey } from "./hosting.ts";
import { currentPolicy, type Task } from "./model.ts";

// A successful Worker may have left edits while reporting a blocker. They
// may seed another implementation, never a commit or a passing verdict.
export const checkDraft = Effect.fn("worker.checkDraft")(function* (p: Project, t: Task) {
  const w = t.worker;
  const run = t.agentRuns?.at(-1);
  if (
    !w ||
    !run ||
    run.dir !== w.dir ||
    run.stage !== "implement" ||
    run.version !== t.version ||
    run.repair !== t.repairs + (t.feedback ? 1 : 0) ||
    t.phase !== "implement" ||
    !t.head ||
    !currentPolicy(p, t) ||
    !w.blocked
  )
    return yield* problem("无法确认未提交改动属于本次实现，请核对工作目录 " + t.worktree);
  const { dir } = w;
  const draft = w.blocked;
  const invalid = () => problem("未提交的修改或实现记录已变化，已保留现场 " + t.worktree);
  const head = t.head;
  yield* Effect.tryPromise({
    try: async () => {
      const job = JSON.parse(readText(join(dir, "job.json")));
      if (
        job.key !== run.key ||
        job.repo !== repositoryKey(p) ||
        job.issue !== t.issue.number ||
        job.stage !== "implement" ||
        job.kind !== "agent" ||
        job.version !== t.version ||
        job.base !== t.base ||
        job.head !== head ||
        job.cwd !== t.worktree
      )
        throw invalid();
      if (
        (await mismatch({ dir, evidence: run.gapEvidence })) ||
        draft.workspace !== (await changesSince(t.worktree, head))
      )
        throw invalid();
    },
    catch: invalid,
  });
});
