import { repositoryKey } from "./hosting.ts";
import { Effect } from "effect";
import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { AgentStage } from "./execution.ts";
import type { Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { artifacts, reportFiles, type Manifest } from "./evidence.ts";
import { checksum, readText } from "./files.ts";
import {
  current,
  verificationSkipText,
  type Binding,
  type CheckItem,
  type RuleProposal,
  type Task,
  type VerificationReport,
} from "./model.ts";
import { validCalls } from "./mcp-policy.ts";
import { auditCoordination } from "./coordination-audit.ts";
import { hydrateTaskRow, SCHEMA_VERSION } from "./store.ts";

type Stage = "check" | AgentStage;
type RecordSource =
  | CheckItem
  | { dir: string; evidence: Manifest; archivedGap: true }
  | { dir: string; evidence: Manifest; counterexample: Binding }
  | RuleProposal
  | NonNullable<Task["review"]>
  | VerificationReport
  | NonNullable<Task["mcpRuns"]>[number];
type Discrepancy = { stage: Stage | "coordinator"; file?: string; reason: string };
type Summary = {
  coordination?: number;
  number: number;
  revision: number;
  version: number;
  records: number;
  dispatches: number;
  files: number;
  verificationSkipped?: true;
  mcp?: Array<{
    mode: string;
    driver: string;
    version: number;
    repair: number;
    authorized: readonly string[];
    servers: string[];
    initialized: boolean;
    calls: number;
    denied: number;
    failures: number;
  }>;
  problems: Discrepancy[];
};

async function inspect(p: Project, number: number, t: Task) {
  const result: Summary = {
    number,
    revision: t.revision,
    version: t.version,
    records: 0,
    dispatches: 0,
    files: 0,
    problems: [],
  };
  const root = join(p.data, "evidence", String(number));
  const complete = t.status === "ready" || (t.status === "done" && !t.mergeWarning);
  const checks = new Set<string>();
  function validDirectory(dir: string) {
    return (
      dirname(dir) === root &&
      [dirname(root), root, dir].every((path) => lstatSync(path).isDirectory())
    );
  }
  // Dispatch records include planning, failed attempts and superseded runs.
  // They are not verdicts and cannot satisfy any evidence gate.
  for (const run of t.agentRuns ?? []) {
    const file = join(run.dir, "job.json");
    try {
      if (!validDirectory(run.dir)) throw Error();
      const job = JSON.parse(readText(file, 32 * 1024 * 1024));
      if (
        job.repo !== repositoryKey(p) ||
        job.issue !== number ||
        job.kind !== "agent" ||
        job.stage !== run.stage ||
        job.key !== run.key ||
        job.version !== run.version ||
        job.repair !== run.repair ||
        !isDeepStrictEqual(job.agent, run.agent)
      )
        throw Error();
      result.dispatches++;
      if (run.malformed) {
        if (
          (run.stage !== "review" && run.stage !== "verify") ||
          !["opencode", "pi"].includes(run.agent.driver) ||
          run.malformed.version !== job.version ||
          run.malformed.head !== job.head ||
          run.malformed.base !== job.base
        )
          throw Error();
        for (const name of [...artifacts, "schema.json"]) {
          const file = join(run.dir, name);
          result.files++;
          if ((await checksum(file)) !== run.malformed.evidence[name])
            result.problems.push({ stage: run.stage, file, reason: "原始只读报告与留存摘要不符" });
        }
      }
      if (run.counterexample && run.dir !== t.review?.dir)
        await examine(run.stage, {
          dir: run.dir,
          evidence: run.counterexample.evidence,
          counterexample: run.counterexample,
        });
      if (run.gapEvidence && run.dir !== t.review?.dir)
        await examine(run.stage, { dir: run.dir, evidence: run.gapEvidence, archivedGap: true });
    } catch {
      result.problems.push({ stage: run.stage, file, reason: "执行配置或来源与派发记录不符" });
    }
  }
  async function examine(stage: Stage, source: RecordSource, binding?: Binding) {
    const { dir, evidence } = source;
    const issue = (reason: string, file?: string) => result.problems.push({ stage, reason, file });
    result.records++;
    try {
      if (!validDirectory(dir)) {
        issue("取证目录与本任务不符", dir);
        return;
      }
    } catch {
      issue("取证目录缺失或不可读", dir);
      return;
    }
    const names = [...artifacts];
    if ("policy" in source) names.push("schema.json", "mcp.json");
    else if (stage !== "check") names.push(...reportFiles);
    if (stage === "maintain") names.push("verification.patch");
    // Derive the file list from the stage and receipt. Driver settings may
    // have changed since the task was merged. Never follow paths from a manifest.
    const valid = new Set<string>();
    async function verify(name: string) {
      const file = join(dir, name);
      result.files++;
      if (!evidence?.[name]) {
        issue("缺少文件摘要", file);
        return;
      }
      try {
        if ((await checksum(file)) !== evidence[name]) issue("内容与留存摘要不符", file);
        else valid.add(name);
      } catch {
        issue("文件缺失、不可读或非常规文件", file);
      }
    }
    for (const name of names) await verify(name);
    function read(name: string) {
      if (!valid.has(name)) return;
      const file = join(dir, name);
      try {
        const value: unknown = JSON.parse(readText(file, 32 * 1024 * 1024));
        if (value && typeof value === "object" && !Array.isArray(value))
          return value as Record<string, unknown>;
      } catch {
        /* Do not include excerpts from private evidence in diagnostics. */
      }
      issue("执行记录无法解析", file);
      return undefined;
    }
    const job = read("job.json");
    const expectedBase =
      binding && "reboundFrom" in source && source.reboundFrom
        ? source.reboundFrom
        : binding?.base;
    const expectedHead =
      binding && "reboundFromHead" in source && source.reboundFromHead
        ? source.reboundFromHead
        : binding?.head;
    if (
      job &&
      (job.repo !== repositoryKey(p) ||
        job.issue !== number ||
        job.stage !== stage ||
        (binding &&
          (job.head !== expectedHead ||
            job.base !== expectedBase ||
            job.version !== binding.version ||
            (complete && stage !== "maintain" && !current(t, binding)))) ||
        ("command" in source && !isDeepStrictEqual(job.command, source.command)))
    )
      issue("任务、命令或版本与执行记录不符", join(dir, "job.json"));
    const exit = read("exit.json");
    if (
      exit &&
      (exit.run !== basename(dir) ||
        (job && exit.key !== job.key) ||
        ("code" in source && exit.code !== source.code))
    )
      issue("退出记录与任务不符", join(dir, "exit.json"));
    if (exit) {
      for (const [file, fingerprint] of [
        ["stdout.log", exit.out],
        ["stderr.log", exit.err],
        ["answer.json", exit.answer],
      ] as const) {
        if (evidence?.[file] && evidence[file] !== fingerprint)
          issue("文件摘要与退出记录不符", join(dir, file));
      }
    }
    if (stage === "check") return;
    if (exit?.answer || evidence?.["answer.json"]) await verify("answer.json");
    if ("policy" in source) {
      const log = read("mcp.json");
      const input = read("input");
      const mcp = input?.mcp as
        { mode?: string; servers?: Array<{ name: string; tools: string[] }> } | undefined;
      const selected = Array.isArray(mcp?.servers)
        ? mcp.servers.map((s) => ({ name: s?.name, tools: s?.tools }))
        : undefined;
      if (
        job?.key !== source.key ||
        job?.driver !== source.driver ||
        job?.version !== source.policy.version ||
        input?.repair !== source.policy.repair ||
        mcp?.mode !== source.policy.mode ||
        !isDeepStrictEqual(selected, source.policy.servers) ||
        log?.initialized !== source.initialized ||
        !validCalls(source.policy, log?.calls) ||
        !isDeepStrictEqual(job?.mcp, source.policy) ||
        exit?.mcp !== evidence?.["mcp.json"] ||
        log?.key !== source.key ||
        !isDeepStrictEqual(log?.policy, source.policy) ||
        !isDeepStrictEqual(log?.calls, source.calls)
      )
        issue("MCP 授权或调用记录不符", join(dir, "mcp.json"));
      return;
    }
    const report = read("report.json");
    if ("counterexample" in source) {
      const prior = source.counterexample;
      if (
        stage !== "review" ||
        report?.status !== "failed" ||
        !Array.isArray(report.findings) ||
        !report.findings.length ||
        exit?.code !== 0 ||
        job?.head !== prior.head ||
        job?.base !== prior.base ||
        job?.version !== prior.version
      )
        issue("复用反例与原审查回执不符", join(dir, "report.json"));
      return;
    }
    if ("archivedGap" in source) {
      if (
        !Array.isArray(report?.gaps) ||
        !report.gaps.length ||
        exit?.code !== 0 ||
        (t.worker?.blocked &&
          dir === t.worker.dir &&
          (exit?.workspace !== t.worker.blocked.workspace ||
            !isDeepStrictEqual(report.gaps, t.worker.blocked.gaps)))
      )
        issue("缺口报告与执行记录不符", join(dir, "report.json"));
      return;
    }
    if (
      report &&
      Object.entries(report).some(([key, value]) => {
        // The scheduler can downgrade an inconsistent agent verdict.
        if (key === "status" && "status" in source && source.status === "incomplete") return false;
        return !isDeepStrictEqual(value, Reflect.get(source, key));
      })
    )
      issue("报告与本地任务记录不符", join(dir, "report.json"));
  }
  if (complete && !t.checks?.items.length)
    result.problems.push({ stage: "check", reason: "缺少仓库检查记录" });
  for (const run of t.mcpRuns ?? []) {
    await examine("implement", run);
    const { mode, authorized, version, repair, servers } = run.policy;
    (result.mcp ??= []).push({
      mode,
      authorized,
      version,
      repair,
      driver: run.driver,
      initialized: run.initialized,
      servers: servers.map((s) => s.name),
      calls: run.calls.length,
      denied: run.calls.filter((c) => c.status === "denied").length,
      failures: run.calls.filter((c) => c.status === "error" || c.status === "interrupted").length,
    });
  }
  for (const item of t.checks?.items ?? []) {
    checks.add(item.dir);
    await examine("check", item, t.checks);
  }
  for (const item of [...(t.feedback?.checks ?? []), ...(t.ruleRequest?.feedback?.checks ?? [])]) {
    if (checks.has(item.dir)) continue;
    checks.add(item.dir);
    await examine("check", item);
  }
  for (const record of [t.proposal, t.maintenance])
    if (record) await examine("maintain", record, record);
  for (const [stage, record] of [
    ["review", t.review],
    ["verify", t.verification],
  ] as const) {
    if (record?.status === "skipped") {
      // An exemption has no execution files. Later policy changes cannot
      // retroactively require an acceptance run on an archived commit.
      if (
        stage !== "verify" ||
        (record.reason !== "no-skill" && record.reason !== "low-risk-fast-track") ||
        !current(t, record) ||
        (record.reason === "no-skill" && t.policy === p.policyKey && p.verifySkill) ||
        "dir" in record ||
        "evidence" in record
      )
        result.problems.push({ stage, reason: "独立验收跳过记录与任务不符" });
      else result.verificationSkipped = true;
    } else if (record) await examine(stage, record, record);
    else if (complete) result.problems.push({ stage, reason: "缺少阶段记录" });
  }
  return result;
}

// No Store layer here. A retrospective audit must not initialize the schema,
// acquire a lease, clean up a stale owner, or run an agent. Read one revision
// at a time to avoid keeping the full queue or a long WAL snapshot open.
export const auditArchive = Effect.fn("archive.audit")(function* (p: Project, number: number) {
  const path = join(p.data, "state.sqlite");
  const tasks: Summary[] = !existsSync(path)
    ? []
    : yield* Effect.acquireUseRelease(
        attempt(() => new DatabaseSync(path, { readOnly: true })),
        (db) =>
          Effect.gen(function* () {
            const { ids, lookup, coordination } = yield* attempt(() => {
              db.exec("PRAGMA busy_timeout=5000");
              const uv = Number(db.prepare("PRAGMA user_version").get()?.user_version);
              if (uv !== SCHEMA_VERSION)
                throw problem("本地数据库需要 Schema v" + SCHEMA_VERSION + "（当前 v" + uv + "）");
              const ids = number
                ? [number]
                : db
                    .prepare("SELECT number FROM tasks WHERE repo=? ORDER BY number")
                    .all(repositoryKey(p))
                    .map((r) => Number(r.number));
              return {
                ids,
                coordination: !!db
                  .prepare("SELECT 1 FROM sqlite_master WHERE name='coordination' AND type='table'")
                  .get(),
                lookup: db.prepare("SELECT * FROM tasks WHERE repo=? AND number=?"),
              };
            });
            return yield* Effect.forEach(
              ids,
              (id) =>
                Effect.gen(function* () {
                  const row = yield* attempt(() => lookup.get(repositoryKey(p), id));
                  if (!row) return yield* problem("没有任务 #" + id);
                  return yield* Effect.tryPromise({
                    try: async () => {
                      const task = hydrateTaskRow(
                        db,
                        repositoryKey(p),
                        row as unknown as Parameters<typeof hydrateTaskRow>[2],
                      );
                      const summary = await inspect(p, id, task);
                      if (coordination) {
                        const check = await auditCoordination(db, p, task);
                        if (check.count) summary.coordination = check.count;
                        for (const reason of check.problems)
                          summary.problems.push({ stage: "coordinator", reason });
                      }
                      return summary;
                    },
                    catch: () => problem("任务记录异常，无法核对 #" + id),
                  });
                }),
              { concurrency: 4 },
            );
          }),
        (db) => Effect.sync(() => db.close()),
      );
  if (number && !tasks.length) return yield* problem("没有任务 #" + number);
  const records = tasks.reduce((n, t) => n + t.records, 0);
  const files = tasks.reduce((n, t) => n + t.files, 0);
  const affected = tasks.filter((t) => t.problems.length).length;
  const empty = tasks.filter((t) => !t.records && !t.problems.length).length;
  return {
    repo: p.repo,
    ok: records > 0 && !affected,
    records,
    files,
    affected,
    empty,
    tasks,
  };
});

export function auditText(r: Effect.Success<ReturnType<typeof auditArchive>>) {
  return [
    "本地证据核对 · " + r.repo + " · " + r.records + " 份记录 · " + r.files + " 个文件",
    "已核对 " + r.tasks.reduce((n, t) => n + t.dispatches, 0) + " 次 Agent 派发配置",
    ...r.tasks
      .filter((t) => t.coordination)
      .map((t) => "#" + t.number + " · " + t.coordination + " 条协调记录"),
    ...r.tasks
      .filter((t) => t.verificationSkipped)
      .map((t) => "#" + t.number + "  " + verificationSkipText),
    ...r.tasks.flatMap(
      (t) =>
        t.mcp?.map(
          (m) =>
            "#" +
            t.number +
            "  MCP · v" +
            m.version +
            (m.repair ? " 修复 " + m.repair : " 实现") +
            " · " +
            m.mode +
            " · " +
            m.driver +
            " · " +
            m.servers.join("、") +
            " · " +
            (m.initialized
              ? m.calls + " 次请求，拒绝 " + m.denied + " 次，异常 " + m.failures + " 次"
              : "初始化失败"),
        ) ?? [],
    ),
    ...r.tasks.flatMap((t) =>
      t.problems.map(
        (p) => "#" + t.number + "  " + p.stage + " · " + p.reason + (p.file ? "  " + p.file : ""),
      ),
    ),
    ...(r.empty ? [r.empty + " 项任务暂无留存证据"] : []),
    r.affected
      ? r.affected + " 项任务需要核对"
      : r.records
        ? "已核对的记录一致"
        : "暂无可核对的证据",
    "仅核对本地记录，合并前请同步远端。",
  ].join("\n");
}
