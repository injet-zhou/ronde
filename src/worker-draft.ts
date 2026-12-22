import { Effect, Schema } from "effect";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Project } from "./config.ts";
import { changesSince } from "./changes.ts";
import { problem } from "./errors.ts";
import { mismatch, sealReport } from "./evidence.ts";
import { checksum, digest, jsonText, readText } from "./files.ts";
import { repositoryKey } from "./hosting.ts";
import { codexFiles, verifiedExit } from "./jobs.ts";
import { currentPolicy, type Task } from "./model.ts";
import { workerSchema } from "./protocol.ts";
import { recordUsage } from "./usage.ts";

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
    !currentPolicy(p, t)
  )
    return yield* problem("无法确认未提交改动属于本次实现，请核对工作目录 " + t.worktree);
  const { dir } = w;
  const invalid = () => problem("未提交的修改或实现记录已变化，已保留现场 " + t.worktree);
  const head = t.head;
  const result = yield* Effect.tryPromise({
    try: async () => {
      const jobFile = join(dir, "job.json");
      if ((await checksum(jobFile)) !== run.jobHash) throw invalid();
      const job = JSON.parse(readText(jobFile));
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
      const draft = w.blocked;
      if (draft) {
        if (
          (await mismatch({ dir, evidence: run.gapEvidence })) ||
          draft.workspace !== (await changesSince(t.worktree, head))
        )
          throw invalid();
        return;
      }
      // Upgrade a pre-checkpoint record only on explicit retry. Re-read the
      // actual answer without charging it twice. Old MCP sessions cannot be
      // reconstructed without their original pending authorization.
      if (job.mcp || t.status !== "incomplete" || run.gapEvidence) throw invalid();
      const {
        repo,
        issue,
        stage,
        version,
        base,
        head: start,
        repairs,
        repair,
        key,
        ...request
      } = job;
      const meta = { repo, issue, stage, version, base, head: start, repairs, repair };
      if (run.agent.driver === "codex") request.command = codexFiles(request.command, dir, true);
      const input = readText(join(dir, "input"), 32 * 1024 * 1024);
      const schemaText = readText(join(dir, "schema.json"));
      const schema = JSON.parse(schemaText);
      if (schemaText !== jsonText(schema) || digest([request, input, schema, meta]) !== key)
        throw invalid();
      const exit = await verifiedExit(t, dir, run.key);
      if (
        exit.code !== 0 ||
        exit.error ||
        !exit.workspace ||
        exit.workspace !== (await changesSince(t.worktree, head))
      )
        throw invalid();
      const { read } = await recordUsage({ ...t }, dir, run.agent.driver, exit);
      const report = Schema.decodeUnknownSync(workerSchema)(read(), { onExcessProperty: "error" });
      if (
        !report.gaps.length ||
        report.gaps.join("\n") !== t.message ||
        report.summary !== w.summary ||
        !isDeepStrictEqual(report, JSON.parse(readText(join(dir, "report.json")))) ||
        !isDeepStrictEqual(t.spec, JSON.parse(input).spec)
      )
        throw invalid();
      return {
        workspace: exit.workspace,
        gaps: report.gaps,
        needsRuleUpdate: !!report.needsRuleUpdate,
      };
    },
    catch: invalid,
  });
  if (result) {
    run.gapEvidence = yield* sealReport(dir, run.agent.driver);
    w.blocked = result;
  }
});
