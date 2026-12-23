import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Effect, Schema as S } from "effect";
import { buildAgentInstructions, sessionAgent, strictSchema } from "./agent.ts";
import { checkGap, type Project } from "./config.ts";
import { deadline } from "./coordination.ts";
import { attempt, problem, type Problem } from "./errors.ts";
import { mismatch, seal, sealReport } from "./evidence.ts";
import { snapshot } from "./execution.ts";
import { digestText, jsonText, writeJson, writePrivate } from "./files.ts";
import { clean, diff } from "./git.ts";
import {
  agentCommand,
  agentEnvironment,
  executablePath,
  executionEnvironment,
  fileToolsOnly,
} from "./harness.ts";
import { repositoryKey } from "./hosting.ts";
import { codexFiles, runKey, spawnSupervised, verifiedExit } from "./jobs.ts";
import { binding, current, type AgentRun, type Task } from "./model.ts";
import {
  requirements,
  reviewSchema,
  verificationSchema,
  type Review,
  type Verification,
} from "./protocol.ts";
import { publish } from "./publish.ts";
import {
  applyReviewVerdict,
  applyVerifyVerdict,
  diffPreview,
  executedChecks,
  isConfirmedReviewDefect,
  review,
  reviewInstructions,
  verifyInstructions,
} from "./review.ts";
import { skill } from "./skills.ts";
import { Store } from "./store.ts";
import { fresh } from "./sync.ts";
import { recordUsage } from "./usage.ts";

type LaneOutcome<A> = {
  stage: "review" | "verify";
  dir: string;
  driver: Project["agent"]["driver"];
  evidence: Record<string, string>;
  result: A;
  run: AgentRun;
  tokens: number;
  unknownUsage: number;
};

type LaneFailure = {
  stage: "review" | "verify";
  error: Problem;
  dir?: string;
  run?: AgentRun;
  driver?: Project["agent"]["driver"];
  tokens: number;
  unknownUsage: number;
  aborted?: boolean;
};

// Reuses agent.ts instructions/schema helpers, jobs.ts `spawnSupervised`
// (runner.ts IPC handshake, PID tracking, timeout, atomic exit.json, orphan
// survival) and review.ts verdict handlers so parallel & sequential modes
// share one single source of truth.
function runReadOnlyLane<A>(
  p: Project,
  t: Task,
  stage: "review" | "verify",
  schema: S.Decoder<A>,
  buildBaseInstructions: (filesOnly: boolean) => string,
  context: Record<string, unknown>,
  signal: AbortSignal,
  primary: boolean,
): Effect.Effect<LaneOutcome<A>, LaneFailure, Store> {
  return Effect.gen(function* () {
    const db = yield* Store;
    const laneTask = { ...t, phase: stage } as Task;
    const agent = yield* sessionAgent(p, laneTask, stage).pipe(
      Effect.mapError((error): LaneFailure => ({ stage, error, tokens: 0, unknownUsage: 0 })),
    );
    const streamed = fileToolsOnly(agent);
    const previous = [...(t.agentRuns ?? [])].reverse().find((r) => r.stage === stage);
    const repeat =
      p.coordinator?.mode === "adaptive" &&
      streamed &&
      previous?.stage === stage &&
      current(t, previous.malformed);
    if (
      repeat &&
      (yield* Effect.promise(() =>
        mismatch({ dir: previous.dir, evidence: previous.malformed!.evidence }),
      ))
    ) {
      return yield* Effect.fail<LaneFailure>({
        stage,
        error: problem("上次只读报告证据失配，请核对原始回执", "integrity"),
        tokens: 0,
        unknownUsage: 0,
      });
    }
    const outputSchema = strictSchema(schema as unknown as S.Constraint);
    const request = {
      stage,
      instructions: buildAgentInstructions(agent, stage, buildBaseInstructions(streamed), {
        repeat,
      }),
      issue: t.issue,
      original: t.original,
      base: t.base,
      head: t.head,
      dependencies: t.dependencies,
      ...context,
      outputSchema,
    };
    const input = JSON.stringify(request, null, 2);
    const rawCommand = agentCommand(agent, false, []);
    const envSettings = agentEnvironment(agent, false);
    if (!executablePath(rawCommand[0]!, t.worktree, executionEnvironment("agent", envSettings))) {
      return yield* Effect.fail<LaneFailure>({
        stage,
        error: problem("执行器预检失败 · " + stage + " · " + agent.driver + " · 找不到可执行文件"),
        tokens: 0,
        unknownUsage: 0,
      });
    }
    const repo = repositoryKey(p);
    const key = runKey({
      repo,
      issue: t.issue.number,
      stage,
      version: t.version,
      base: t.base,
      head: t.head,
      repair: t.repairs,
      driver: agent.driver,
      model: agent.model ?? undefined,
    });
    const limit = deadline(p, t);
    const runMeta = snapshot(agent);
    let dir = "";
    let run: AgentRun | undefined;
    let initialDigests: Record<string, string> = {};
    yield* attempt(() => {
      const parent = join(p.data, "evidence", String(t.issue.number));
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      dir = mkdtempSync(join(parent, Date.now() + "-" + stage + "-"));
      const schemaText = jsonText(outputSchema);
      const command = agent.driver === "codex" ? codexFiles(rawCommand, dir) : rawCommand;
      const jobText = jsonText({
        ...(limit !== undefined ? { deadline: limit } : {}),
        command,
        env: envSettings,
        cwd: t.worktree,
        timeoutSeconds: agent.timeoutSeconds,
        kind: "agent",
        agent: runMeta,
        repo,
        issue: t.issue.number,
        stage,
        version: t.version,
        base: t.base,
        head: t.head,
        repairs: t.repairs,
        repair: t.repairs,
        key,
      });
      writeFileSync(join(dir, "input"), input, { mode: 0o600 });
      writePrivate(join(dir, "schema.json"), schemaText);
      writePrivate(join(dir, "job.json"), jobText);
      initialDigests = {
        input: digestText(input),
        "schema.json": digestText(schemaText),
        "job.json": digestText(jobText),
      };
      run = { stage, version: t.version, repair: t.repairs, dir, key, agent: runMeta };
      if (primary) {
        t.phase = stage;
        (t.agentRuns ??= []).push(run);
        t.pending = {
          dir,
          key,
          kind: "agent",
          driver: agent.driver,
          dispatchedAt: new Date().toISOString(),
          timeoutSeconds: agent.timeoutSeconds,
          ...(limit !== undefined ? { deadline: limit } : {}),
        };
        db.save(t, "启动 " + stage + " · " + dir);
      }
    }).pipe(
      Effect.mapError((error): LaneFailure => ({
        stage,
        error,
        dir,
        run,
        driver: agent.driver,
        tokens: 0,
        unknownUsage: 0,
      })),
    );

    yield* spawnSupervised(t, dir, agent.driver, agent.timeoutSeconds, {
      track: primary,
      signal,
    }).pipe(
      Effect.mapError(
        (error): LaneFailure => ({
          stage,
          error,
          dir,
          run,
          driver: agent.driver,
          tokens: 0,
          unknownUsage: 0,
          aborted: signal.aborted,
        }),
      ),
    );
    if (signal.aborted) {
      return yield* Effect.fail<LaneFailure>({
        stage,
        error: problem("并行验证已提前取消"),
        dir,
        run,
        driver: agent.driver,
        tokens: 0,
        unknownUsage: 0,
        aborted: true,
      });
    }

    const exit = yield* Effect.tryPromise({
      try: () => verifiedExit({ ...t, pending: undefined }, dir, key),
      catch: (e) =>
        problem("上次执行记录无法核对，已保留现场，请先检查 " + dir + " · " + String(e), "integrity"),
    }).pipe(
      Effect.mapError((error): LaneFailure => ({
        stage,
        error,
        dir,
        run,
        driver: agent.driver,
        tokens: 0,
        unknownUsage: 0,
      })),
    );

    const usageBucket = { tokens: 0, unknownUsage: 0 };
    const { file, read } = yield* Effect.promise(() =>
      recordUsage(usageBucket, dir, agent.driver, exit),
    );
    const fail = (error: Problem): LaneFailure => ({
      stage,
      error,
      dir,
      run,
      driver: agent.driver,
      tokens: usageBucket.tokens,
      unknownUsage: usageBucket.unknownUsage,
    });
    if (exit.code !== 0 || exit.error) {
      const timedOut = exit.error === "命令超时";
      return yield* Effect.fail(
        fail(
          problem(
            "Agent " +
              stage +
              " " +
              (exit.error || "退出码 " + exit.code) +
              (timedOut ? "（" + agent.timeoutSeconds + " 秒）" : "") +
              " · " +
              join(dir, "stderr.log") +
              (streamed || timedOut ? " · " + join(dir, "stdout.log") : ""),
            exit.expired ? "budget" : undefined,
          ),
        ),
      );
    }
    const prefix = "Agent " + stage + " 返回格式异常 · " + file;
    const raw = yield* Effect.try({
      try: read,
      catch: (e) => {
        if (p.coordinator && streamed && e instanceof SyntaxError && usageBucket.unknownUsage === 0)
          return problem(prefix, "report-format");
        return problem(prefix + "\n" + String(e instanceof Error ? e.message : e).slice(0, 1000));
      },
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.fault === "report-format" && run) {
            const sealed = yield* seal(dir, ["schema.json"]).pipe(
              Effect.mapError((sealErr) => fail(sealErr)),
            );
            run.malformed = { ...binding(t), evidence: sealed };
          }
          return yield* Effect.fail(fail(error));
        }),
      ),
    );
    const decoded = yield* attempt(() => {
      const value = S.decodeUnknownSync(schema)(raw, { onExcessProperty: "error" });
      writeJson(join(dir, "report.json"), value);
      return value;
    }).pipe(Effect.mapError((e) => fail(problem(prefix + "\n" + e.message.slice(0, 1000)))));
    const evidence = yield* sealReport(dir, agent.driver).pipe(Effect.mapError(fail));
    for (const name of ["input", "schema.json", "job.json"] as const) {
      if (evidence[name] !== initialDigests[name]) {
        return yield* Effect.fail(
          fail(problem("执行期间证据文件被修改 · " + join(dir, name), "integrity")),
        );
      }
    }
    return {
      stage,
      dir,
      driver: agent.driver,
      evidence,
      result: decoded,
      run: run!,
      tokens: usageBucket.tokens,
      unknownUsage: usageBucket.unknownUsage,
    };
  });
}

// Publish the draft PR/MR first (enforcing pendingCreate, branch safety, and live
// issue freshness while kicking off remote CI), then execute read-only review and
// verify concurrently against the exact same immutable (base, head, version).
export const parallelVerify = Effect.fn("parallelVerify")(function* (
  p: Project,
  t: Task,
  stop: AbortSignal,
) {
  const db = yield* Store;
  if (checkGap(p) || !current(t, t.checks) || t.checks?.status !== "passed")
    return yield* problem("提交没有对应的必需检查");

  yield* publish(p, t);
  if (stop.aborted || (yield* attempt(() => db.stopped(t))) || t.status !== "queued") return;
  if (!(yield* fresh(p, t))) return;
  if (stop.aborted || (yield* attempt(() => db.stopped(t))) || t.status !== "queued") return;
  if (t.phase !== "review") return;

  const fastTrack = !!p.riskPolicy?.lowFastTrack && t.riskTier === "low";
  if (!p.verifySkill || fastTrack) return yield* review(p, t);
  const verifyName = basename(dirname(p.verifySkill));
  if (!verifyName.startsWith("verify-") || basename(p.verifySkill) !== "SKILL.md")
    return yield* review(p, t);
  const verifySkillInfo = yield* skill(t, verifyName, p.verifySkill).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (!verifySkillInfo) return yield* review(p, t);

  const patch = yield* diff(t);
  const reviewSkill = yield* skill(t, "interrogate");
  const required = requirements(t.spec!);
  const laneAbort = new AbortController();
  const combined = AbortSignal.any([stop, laneAbort.signal]);

  const reviewLane = runReadOnlyLane<Review>(
    p,
    t,
    "review",
    reviewSchema,
    reviewInstructions,
    {
      skill: reviewSkill,
      spec: t.spec,
      featureMap: p.featureMap,
      executedChecks: executedChecks(t),
      previousGaps: t.worker?.reviewGaps,
      ...diffPreview(patch),
    },
    combined,
    true,
  ).pipe(
    Effect.tap((outcome) =>
      Effect.sync(() => {
        if (isConfirmedReviewDefect(outcome.result)) laneAbort.abort("review-defect");
      }),
    ),
    Effect.result,
  );

  const verifyLane = runReadOnlyLane<Verification>(
    p,
    t,
    "verify",
    verificationSchema,
    verifyInstructions,
    {
      spec: t.spec,
      skill: verifySkillInfo,
      requirements: required,
      ...diffPreview(patch),
      executedChecks: executedChecks(t),
    },
    combined,
    false,
  ).pipe(
    Effect.tap((outcome) =>
      Effect.sync(() => {
        if (
          outcome.result.status === "failed" &&
          outcome.result.findings.length &&
          outcome.result.items.some((i) => i.status === "failed")
        ) {
          laneAbort.abort("verify-defect");
        }
      }),
    ),
    Effect.result,
  );

  const [revRes, verRes] = yield* Effect.all([reviewLane, verifyLane], { concurrency: 2 });
  delete t.pending;

  const recordRun = (run: AgentRun | undefined, tokens: number, unknownUsage: number) => {
    t.tokens += tokens;
    t.unknownUsage += unknownUsage;
    if (run && !t.agentRuns?.some((r) => r.dir === run.dir)) {
      (t.agentRuns ??= []).push(run);
    }
  };
  const recordLane = (res: typeof revRes | typeof verRes, alreadyPersisted: boolean) =>
    Effect.gen(function* () {
      if (res._tag === "Success") {
        recordRun(res.success.run, res.success.tokens, res.success.unknownUsage);
        return;
      }
      if (!res.failure.aborted) {
        recordRun(res.failure.run, res.failure.tokens, res.failure.unknownUsage);
        return;
      }
      // If a primary lane was already pushed into `t.agentRuns` and persisted
      // before being cancelled early, close out its accounting with real receipt
      // usage (if written) or explicit `unknownUsage++` — never leave it dangling.
      if (alreadyPersisted && res.failure.run && t.agentRuns?.some((r) => r.dir === res.failure.run!.dir)) {
        const dir = res.failure.dir;
        const driver = res.failure.driver;
        if (dir && driver && existsSync(join(dir, "exit.json"))) {
          const bucket = { tokens: 0, unknownUsage: 0 };
          yield* Effect.promise(() =>
            recordUsage(bucket, dir, driver, { code: null, error: "并行验证已提前取消" }),
          );
          t.tokens += bucket.tokens;
          t.unknownUsage += bucket.unknownUsage || (bucket.tokens ? 0 : 1);
        } else {
          t.unknownUsage += 1;
        }
      }
    });

  yield* recordLane(revRes, true);
  yield* recordLane(verRes, false);

  yield* clean(t, t.head).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        t.phase = "review";
        delete t.review;
        delete t.verification;
      }),
    ),
  );

  if (revRes._tag === "Failure") {
    if (laneAbort.signal.reason !== "verify-defect") {
      t.phase = "review";
      return yield* revRes.failure.error;
    }
  } else {
    const rev = revRes.success;
    const verdict = yield* applyReviewVerdict(p, t, rev.result, rev.dir, rev.evidence);
    if (verdict === "failed") {
      return yield* attempt(() => db.save(t, "并行审查发现缺陷 · " + rev.dir));
    }
    if (verdict === "maintain") {
      return yield* attempt(() => db.save(t, "并行审查通过，进入规则维护"));
    }
  }

  if (verRes._tag === "Failure") {
    t.phase = "verify";
    return yield* verRes.failure.error;
  }

  const ver = verRes.success;
  const verdict = yield* applyVerifyVerdict(p, t, required, ver.result, ver.dir, ver.evidence);
  return yield* attempt(() =>
    db.save(t, verdict === "failed" ? "并行验收发现缺陷 · " + ver.dir : "并行审查与验收完成"),
  );
});
