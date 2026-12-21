import { protectedPaths } from "./maintenance.ts";
import { seal } from "./evidence.ts";
import { Effect } from "effect";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { ask, sessionAgent } from "./agent.ts";
import { checkGap, type Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { clean, commit } from "./git.ts";
import { execute, executionStarted } from "./jobs.ts";
import { binding, current, failed, invalidate, type Task, type CheckItem } from "./model.ts";
import { codexWorkerSchema, workerSchema } from "./protocol.ts";
import { Store } from "./store.ts";
import { fresh } from "./sync.ts";

export const implement = Effect.fn("implement")(function* (p: Project, t: Task) {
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
  const { result, dir } = yield* ask(
    p,
    t,
    agent,
    agent.driver === "codex" ? codexWorkerSchema : workerSchema,
    "Implement the brief in this worktree. Honor the user's answers and selected direction. " +
      "Read the raw issue and repository instructions. Address the concrete feedback if supplied. " +
      "Leave edits uncommitted. Do not weaken tests or edit verificationPaths. Rule updates have a dedicated stage. The scheduler runs required checks. " +
      "If fulfilling the issue or repair specifically requires updating verificationPaths, set needsRuleUpdate to true and describe the necessary change in summary. If only those files need to change, leave the tree clean. Otherwise set needsRuleUpdate to false. " +
      "Report any missing environmental requirements or unresolved decisions as gaps.",
    {
      spec: t.spec,
      feedback: t.feedback,
      repair,
      checks: p.checks,
      verificationPaths: protectedPaths(p),
    },
  );
  t.worker = { dir, summary: result.summary };
  if (result.gaps.length) return yield* problem(result.gaps.join("\n"));
  const head = yield* commit(
    t,
    "Implement #" + t.issue.number + " · v" + t.version + " · " + repair,
    dir,
  );
  if (head === t.base && !result.needsRuleUpdate)
    return yield* problem("本次执行没有形成可交付的变更");
  t.head = head;
  if (result.needsRuleUpdate) t.ruleRequest = { summary: result.summary, feedback: t.feedback };
  else delete t.ruleRequest;
  t.repairs = repair;
  invalidate(t);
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
  for (const check of p.checks) {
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
    t.checks.items = t.checks.items.filter((i) => i.name !== check.name);
    t.checks.items.push(item);
    t.checks.status = "incomplete";
    yield* clean(t, t.head);
    item.status = status;
    if (status === "failed") t.checks.status = status;
    const description = check.name + " · " + check.command.join(" ") + " · " + exit.code;
    if (status === "incomplete") return yield* problem(description + "\n" + output + "\n" + dir);
    if (status === "failed") {
      failed(p, t, { stage: "check", summary: description + "\n" + output, checks: [item] });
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
