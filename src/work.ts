import { protectedPaths } from "./maintenance.ts";
import { repairInput } from "./coordination.ts";
import { isDeepStrictEqual } from "node:util";
import { readText } from "./files.ts";
import { mismatch, seal, sealReport } from "./evidence.ts";
import { Effect } from "effect";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { ask, sessionAgent, stageGuidance } from "./agent.ts";
import { checkGap, type Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { clean, commit, git, verifyDraft } from "./git.ts";
import { fileToolsOnly } from "./harness.ts";
import { execute, executionStarted } from "./jobs.ts";
import {
  autonomous,
  binding,
  current,
  failed,
  invalidate,
  type Task,
  type CheckItem,
} from "./model.ts";
import { codexWorkerSchema, workerSchema } from "./protocol.ts";
import { Store } from "./store.ts";
import { fresh } from "./sync.ts";

// File-only Workers cannot bootstrap an empty worktree. Run only the leading
// trusted setup commands, under the check environment and normal supervision.
// A pre-edit install is never evidence for the resulting commit.
const prepareFiles = Effect.fn("work.prepareFiles")(function* (
  p: Project,
  t: Task,
  stop: AbortSignal,
) {
  const db = yield* Store;
  const start = t.pending ? p.checks.findIndex((c) => c.name === t.pending?.checkName) : 0;
  if (start < 0 || (t.pending && p.checks.slice(0, start + 1).some((c) => c.kind !== "setup")))
    return yield* problem("无法核对实现前的环境准备记录");
  for (const check of p.checks.slice(start)) {
    if (check.kind !== "setup") break;
    if (stop.aborted) return false;
    const { dir, exit } = yield* execute(
      p,
      t,
      { cwd: t.worktree, timeoutSeconds: p.timeoutSeconds, command: check.command, kind: "check" },
      "",
      { checkName: check.name },
    );
    if (exit.error || exit.signal || exit.code !== 0)
      return yield* problem(
        "实现前准备失败 · " +
          check.name +
          " · " +
          (exit.error || exit.signal || "退出码 " + exit.code) +
          "\n" +
          dir,
        exit.expired ? "budget" : "setup",
      );
    if (t.worker?.blocked) yield* verifyDraft(p, t);
    else yield* clean(t, t.head);
    yield* attempt(() => db.save(t, "实现前环境准备 · " + check.name + " · " + dir));
    if (stop.aborted || !(yield* fresh(p, t))) return false;
  }
  return !stop.aborted;
});

export const implement = Effect.fn("implement")(function* (p: Project, t: Task, stop: AbortSignal) {
  const db = yield* Store;
  const repair = t.repairs + (t.feedback ? 1 : 0);
  // A restart can lower the limit between a failed check and dispatch.
  // Still consume an earlier session's receipt instead of running it again.
  if (t.feedback && repair > p.maxRepairs && !executionStarted(t)) {
    delete t.pending;
    t.phase = "check";
    failed(p, t, t.feedback);
    return yield* attempt(() => db.save(t, t.message));
  }
  const agent = yield* sessionAgent(p, t, "implement");
  const previous = t.worker?.blocked;
  if (fileToolsOnly(agent) && t.pending?.kind !== "agent" && !(yield* prepareFiles(p, t, stop)))
    return;
  if (previous && !t.pending) yield* verifyDraft(p, t);
  if (stop.aborted && !t.pending) return;
  yield* attempt(p.assertConfig);
  const guided = stageGuidance(t);
  const { result, dir, driver, workspace } = yield* ask(
    p,
    t,
    agent,
    agent.driver === "codex" ? codexWorkerSchema : workerSchema,
    "Implement the brief in this worktree. Honor the user's answers and selected direction. " +
      "Read the raw issue and repository instructions. Address the concrete feedback if supplied. " +
      (t.feedback?.strategy === "focus"
        ? "The same counterexample survived a repair. Minimize its reproduction, propose a DIFFERENT falsifiable cause and explain the discriminating test in summary. Do not repeat the old fix. "
        : t.feedback?.strategy === "split"
          ? "A cycle was detected. Split independent failure cases, fix their shared invariant first, add regression coverage for each and describe the new hypothesis. "
          : "") +
      "Leave edits uncommitted. Do not weaken tests or edit verificationPaths. Rule updates have a dedicated stage. The scheduler runs required checks. " +
      "If fulfilling the issue or repair specifically requires updating verificationPaths, set needsRuleUpdate to true and describe the necessary change in summary. If only those files need to change, leave the tree clean. Otherwise set needsRuleUpdate to false. " +
      (guided
        ? "Use gaps ONLY for blockers that prevent completing the requested implementation, such as a required decision or a missing input. " +
          "Put limitations, deployment prerequisites, unrelated skipped tests, known risks and explicit non-goals in summary. " +
          "The scheduler runs setup and required checks after implementation. Independent acceptance owns the evidence for each requirement, including browser measurements. Do not count these later steps as implementation gaps. Never claim unexecuted checks passed. " +
          "If tests need authorized changes, set needsRuleUpdate and identify the affected checks in summary. Fix defects in the implementation itself. " +
          (previous
            ? "Continue from the existing edits in this worktree. Reassess the previous report under these rules, preserve completed work and resolve any remaining blockers."
            : "")
        : "Report any missing environmental requirements or unresolved decisions as gaps."),
    {
      spec: t.spec,
      feedback: t.feedback,
      repair,
      checks: p.checks,
      verificationPaths: protectedPaths(p),
      ...(guided && previous
        ? {
            previousAttempt: {
              summary: t.worker!.summary,
              gaps: previous.gaps,
              needsRuleUpdate: previous.needsRuleUpdate,
            },
          }
        : {}),
    },
  );
  t.worker = { dir, summary: result.summary, reviewGaps: t.feedback?.gaps ?? t.worker?.reviewGaps };
  if (result.gaps.length) {
    const run = t.agentRuns?.at(-1);
    if (workspace && run?.dir === dir) {
      run.gapEvidence = yield* sealReport(dir, driver);
      t.worker.blocked = {
        workspace,
        gaps: result.gaps,
        needsRuleUpdate: !!result.needsRuleUpdate,
      };
    }
    return yield* problem(result.gaps.join("\n"));
  }
  const head = yield* commit(
    t,
    "Implement #" + t.issue.number + " · v" + t.version + " · " + repair,
    dir,
  );
  if (head === t.base && !result.needsRuleUpdate)
    return yield* problem("本次执行没有形成可交付的变更");
  t.head = head;
  if (p.coordinator) t.contentTree = yield* git(t.worktree, "rev-parse", head + "^{tree}");
  if (result.needsRuleUpdate) t.ruleRequest = { summary: result.summary, feedback: t.feedback };
  else delete t.ruleRequest;
  t.repairs = repair;
  invalidate(t);
  // A no-op repair cannot invalidate a reproduced negative result. Only a
  // matching, intact failure can save a review. A pass is always obtained anew.
  if (autonomous(p) && t.feedback?.stage === "review" && !result.needsRuleUpdate) {
    const run = t.agentRuns?.findLast((r) => r.stage === "review");
    const prior = run?.counterexample;
    if (run && prior && current(t, prior) && prior.input === repairInput(t)) {
      if (
        (yield* Effect.promise(() => mismatch({ dir: run.dir, evidence: prior.evidence }))) ||
        !isDeepStrictEqual(
          (yield* attempt(() => JSON.parse(readText(join(run.dir, "report.json"))))).findings,
          t.feedback.findings,
        )
      )
        return yield* problem("原审查反例与留存证据不符", "integrity");
      failed(p, t, t.feedback);
      return yield* attempt(() =>
        db.save(t, "代码与执行环境未变，沿用已核对的审查反例 · " + run.dir),
      );
    }
  }
  const failedCheck = t.feedback?.checks?.[0]?.name;
  if (autonomous(p) && failedCheck && p.checks.some((c) => c.name === failedCheck && c.retest))
    t.retest = { name: failedCheck, head };
  delete t.feedback;
  t.phase = t.ruleRequest ? "maintain" : "check";
  yield* attempt(() =>
    db.save(t, t.ruleRequest ? "Worker 请求维护验证规则 · " + dir : "Worker 提交 " + t.head),
  );
});

function tail(path: string) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 4096));
    const n = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return (size > buffer.length ? "…\n" : "") + buffer.subarray(0, n).toString("utf8").trim();
  } finally {
    closeSync(fd);
  }
}

export const checks = Effect.fn("checks")(function* (p: Project, t: Task, stop: AbortSignal) {
  const db = yield* Store;

  if (!t.checks || !current(t, t.checks))
    t.checks = { ...binding(t), status: "incomplete", items: [] };
  let completed = false;
  // A targeted command is feedback only. It has its own receipt, after
  // prerequisite setup and before the ordered, unmodified full pipeline.
  const target =
    t.retest?.head === t.head && !t.retest?.result
      ? p.checks.find((c) => c.name === t.retest?.name)
      : undefined;
  const quick = target?.retest ? { ...target, command: target.retest } : undefined;
  const pipeline = [...p.checks];
  if (quick)
    pipeline.splice(
      pipeline.findIndex((c) => c.kind !== "setup"),
      0,
      quick,
    );
  for (const check of pipeline) {
    if (t.checks.items.some((i) => i.name === check.name && i.status === "passed")) continue;
    if (stop.aborted || (completed && !(yield* fresh(p, t)))) return;
    if (!t.pending) yield* clean(t, t.head);
    if (stop.aborted) return;
    const { dir, exit } = yield* execute(
      p,
      t,
      { cwd: t.worktree, timeoutSeconds: p.timeoutSeconds, command: check.command, kind: "check" },
      "",
      { checkName: check.name },
    );
    const output = yield* attempt(() =>
      [exit.error, exit.signal, tail(join(dir, "stdout.log")), tail(join(dir, "stderr.log"))]
        .filter(Boolean)
        .join("\n"),
    );
    const status =
      exit.error ||
      exit.signal ||
      exit.code === null ||
      exit.code === 126 ||
      exit.code === 127 ||
      (exit.code !== 0 && check.kind === "setup") ||
      check.incompleteExitCodes?.includes(exit.code)
        ? "incomplete"
        : exit.code === 0
          ? "passed"
          : "failed";
    const item: CheckItem = {
      ...check,
      dir,
      // The exit code only applies to the recorded revision if the working
      // tree remained clean. Preserve the logs while withholding the pass.
      status: "incomplete",
      output,
      code: exit.code,
      evidence: yield* seal(dir),
    };
    if (check === quick) t.retest!.result = item;
    else {
      t.checks.items = t.checks.items.filter((i) => i.name !== check.name);
      t.checks.items.push(item);
    }
    t.checks.status = "incomplete";
    yield* clean(t, t.head);
    item.status = status;
    if (status === "failed") t.checks.status = status;
    const description =
      (check === quick ? "定向复测 " : "") +
      check.name +
      " · " +
      check.command.join(" ") +
      " · " +
      exit.code;
    if (status === "incomplete")
      return yield* problem(
        description + "\n" + output + "\n" + dir,
        exit.expired
          ? "budget"
          : check.kind === "setup" && !exit.error && !exit.signal
            ? "setup"
            : undefined,
      );
    if (status === "failed") {
      const retest = t.retest;
      failed(p, t, { stage: "check", summary: description + "\n" + output, checks: [item] });
      if (check === quick) t.retest = retest;
      yield* attempt(() => db.save(t, "检查失败 · " + dir));
      return;
    }
    yield* attempt(() => db.save(t, "检查通过 · " + description + " · " + dir));
    completed = true;
  }
  const gap = checkGap(p);
  if (gap) return yield* problem(gap);
  t.checks.status = "passed";
  t.phase = "publish";
  yield* attempt(() => db.save(t, "仓库检查通过"));
});
