import type { DatabaseSync } from "node:sqlite";
import type { Project } from "./config.ts";
import { isDiagnosis, type Coordination } from "./coordination.ts";
import { autonomous, type Task } from "./model.ts";
import { repositoryKey } from "./hosting.ts";

function median(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return (
    (values[Math.floor(values.length / 2)]! + values[Math.floor((values.length - 1) / 2)]!) / 2
  );
}

export function groupIncidents(records: Coordination[], now = Date.now()) {
  return [...Map.groupBy(records, (r) => r.signature)]
    .map(([signature, rows]) => {
      const last = rows.at(-1)!;
      const issues = Array.from(new Set(rows.map((r) => r.number)));
      return {
        signature,
        kind: last.kind,
        phase: last.binding.phase,
        judgment: last.decision.judgment,
        occurrences: rows.length,
        issues,
        firstAt: rows[0]!.at,
        lastAt: last.at,
        waitingMs: Math.max(
          0,
          ...rows
            .filter(
              (r) => !r.receipt && !r.clearedAt && r.status !== "stale" && r.status !== "observed",
            )
            .map((r) => now - Date.parse(r.at)),
        ),
        evidence: rows
          .slice(-3)
          .map((r) => ({ number: r.number, trigger: r.trigger, phase: r.binding.phase })),
        verified: rows.filter((r) => r.status === "verified").length,
      };
    })
    .sort(
      (a, b) =>
        b.occurrences - a.occurrences ||
        b.issues.length - a.issues.length ||
        b.waitingMs - a.waitingMs,
    );
}

export function summarize(
  db: DatabaseSync,
  p: Project,
  records: Coordination[],
  running: ReadonlySet<number>,
  id?: number,
) {
  const repo = repositoryKey(p);
  const now = Date.now();
  const byIssue = Map.groupBy(records, (r) => r.number);
  const rows = db
    .prepare(
      `SELECT number,json_extract(document,'$.status') status,
    json_extract(document,'$.intent.mode') intent,json_extract(document,'$.phase') phase,
    json_extract(document,'$.createdAt') created,json_extract(document,'$.updatedAt') updated,
    json_extract(document,'$.tokens') tokens,json_extract(document,'$.unknownUsage') missing,
    json_extract(document,'$.trial.regression') regression,
    (SELECT min(at) FROM events WHERE repo=t.repo AND number=t.number AND status='ready') ready
    FROM tasks t WHERE repo=? AND (? IS NULL OR number=?) ORDER BY number`,
    )
    .all(repo, id ?? null, id ?? null);
  const interventions = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_human'")
    .get()
    ? db
        .prepare(
          "SELECT number,event FROM coordination_human WHERE repo=? AND (? IS NULL OR number=?)",
        )
        .all(repo, id ?? null, id ?? null)
    : [];
  const actions = Map.groupBy(interventions, (row) => Number(row.number));
  const tasks = rows.map((row) => {
    const number = Number(row.number);
    const history = byIssue.get(number) ?? [];
    const current = history.at(-1);
    const status = String(row.status) as Task["status"];
    const waiting = running.has(number)
      ? current?.kind === "stalled"
        ? "进程存活，等待回执"
        : "执行中"
      : status === "done"
        ? "已合并"
        : status === "ready"
          ? "待人工合并"
          : row.intent === "paused"
            ? "已暂停"
            : row.intent === "terminated"
              ? "已强制终止"
              : autonomous(p) && row.intent !== "until-ready"
                ? "未授权持续执行"
                : status === "waiting"
                  ? "等待依赖"
                  : status === "pending"
                    ? "等待远端检查"
                    : status === "decision"
                      ? "等待人工决定"
                      : status === "paused"
                        ? "等待远端恢复"
                        : current?.status === "scheduled"
                          ? "等待协调动作"
                          : current?.status === "diagnosing"
                            ? "只读诊断中"
                            : status === "queued"
                              ? running.size >= p.maxWorkers
                                ? "等待执行名额"
                                : "等待调度"
                              : (current?.reason ?? "等待人工核对");
    return {
      number,
      phase: String(row.phase),
      status,
      waiting,
      intent: row.intent ? String(row.intent) : null,
      nextAt: current?.status === "scheduled" ? current.nextAt : undefined,
      readyMs: row.ready
        ? Math.max(0, Date.parse(String(row.ready)) - Date.parse(String(row.created)))
        : null,
      createdAt: String(row.created),
      since: String(row.updated),
      interventions: actions.get(number)?.length ?? 0,
      tokens: history.reduce((n, r) => n + r.usage.tokens, Number(row.tokens)),
      missing: history.reduce((n, r) => n + r.usage.unknown, Number(row.missing)),
      regression: row.regression === null ? null : String(row.regression),
    };
  });
  const incidents = records.filter((r) => isDiagnosis(r) || r.kind === "interrupted");
  const recovered = incidents.filter(
    (r) =>
      r.status === "verified" &&
      r.dispatch &&
      r.receipt &&
      !actions
        .get(r.number)
        ?.some((a) => Number(a.event) > r.trigger && Number(a.event) <= r.receipt!.event),
  ).length;
  const merged = tasks.filter((t) => t.status === "done");
  const releases = p.coordinator?.releases?.map((release) => {
    const after = (at: string) => Date.parse(at) >= Date.parse(release.at);
    const sample = (later: boolean) => {
      const cohort = tasks.filter((t) => after(t.createdAt) === later);
      const affected = cohort.filter((t) =>
        byIssue.get(t.number)?.some((r) => r.signature === release.signature),
      );
      return {
        tasks: cohort.length,
        affected: affected.length,
        rate: cohort.length ? affected.length / cohort.length : null,
      };
    };
    return { ...release, before: sample(false), after: sample(true) };
  });
  return {
    tasks,
    releases: releases ?? [],
    groups: groupIncidents(incidents, now),
    metrics: {
      tasks: tasks.length,
      incidents: incidents.length,
      recovered,
      recoveryRate: incidents.length ? recovered / incidents.length : null,
      interventions: interventions.length,
      interventionsPerTask: tasks.length ? interventions.length / tasks.length : null,
      unready: tasks.filter((t) => t.status !== "done" && t.status !== "ready").length,
      withoutReady: merged.filter((t) => t.readyMs === null).length,
      readyMedianMs: median(tasks.flatMap((t) => (t.readyMs === null ? [] : [t.readyMs]))),
      tokens: tasks.reduce((n, t) => n + t.tokens, 0),
      missing: tasks.reduce((n, t) => n + t.missing, 0),
      regressions: merged.filter((t) => t.regression === "yes").length,
      unknownRegressions: merged.filter((t) => !t.regression || t.regression === "unknown").length,
    },
  };
}

type RepositoryGroup = ReturnType<typeof groupIncidents>[number] & { repository: string };

// A repository-local issue number is not globally unique. Keep each source
// link while ranking repeated signatures by total impact across repositories.
export function groupRepositories(groups: RepositoryGroup[]) {
  return [...Map.groupBy(groups, (g) => g.signature)]
    .map(([signature, repositories]) => {
      repositories.sort(
        (a, b) =>
          b.occurrences - a.occurrences ||
          b.issues.length - a.issues.length ||
          b.waitingMs - a.waitingMs,
      );
      return {
        signature,
        repositories,
        judgment: repositories[0]!.judgment,
        occurrences: repositories.reduce((n, g) => n + g.occurrences, 0),
        affected: repositories.reduce((n, g) => n + g.issues.length, 0),
        waitingMs: Math.max(...repositories.map((g) => g.waitingMs)),
      };
    })
    .sort(
      (a, b) =>
        b.occurrences - a.occurrences || b.affected - a.affected || b.waitingMs - a.waitingMs,
    );
}

export function centerText(center: ReturnType<import("./store.ts").Ledger["center"]>) {
  const m = center.metrics;
  const usage = (tokens: number, missing: number) =>
    tokens + " tokens" + (missing ? " · 另有 " + missing + " 次缺报" : "");
  const suspension = center.suspended;
  return [
    "协调中心 · " + center.mode + " · 上次调度 " + (center.heartbeat ?? "暂无"),
    ...(suspension
      ? [
          suspension.reason + " · #" + suspension.number + " 事件 " + suspension.trigger,
          "请先核对 ronde audit " +
            suspension.number +
            "，确认后执行 ronde coordinator --acknowledge " +
            suspension.trigger,
        ]
      : []),
    ...center.damaged.map(
      (r) => "记录失配 · #" + r.number + " 事件 " + r.trigger + " · 已从统计中剔除",
    ),
    "自动恢复 " +
      m.recovered +
      "/" +
      m.incidents +
      " · 人工介入 " +
      m.interventions +
      " 次 · 未就绪 " +
      m.unready +
      " 项 · 无就绪记录合入 " +
      m.withoutReady +
      " 项 · " +
      usage(m.tokens, m.missing),
    ...center.groups.map(
      (g) =>
        g.occurrences +
        " 次 · " +
        g.judgment +
        " · " +
        g.issues.map((n) => "#" + n).join(" ") +
        " · " +
        g.signature,
    ),
    ...center.conflicts.map(
      (c) =>
        c.order.map((n) => "#" + n).join(" → ") +
        " · " +
        (c.unavailable ? "暂时无法试合并" : "建议集成顺序 · " + c.files.join("、")),
    ),
    ...center.tasks.map(
      (t) => "#" + t.number + " · " + t.waiting + (t.nextAt ? " · 下次重试 " + t.nextAt : ""),
    ),
    ...center.records.flatMap((r) => {
      const head =
        "#" +
        r.number +
        " · " +
        r.at +
        " · 事件 " +
        r.trigger +
        " · " +
        r.status +
        " · " +
        r.decision.action +
        " · " +
        r.decision.judgment;
      const receipt = r.receipt;
      return [
        head,
        "  " +
          (r.reason ?? r.decision.expected) +
          " · " +
          r.decision.verify +
          " · " +
          r.decision.stop,
        "  证据 " +
          r.decision.evidence.join("、") +
          (r.diagnostic ? " · 诊断 " + usage(r.usage.tokens, r.usage.unknown) : ""),
        ...(r.dispatch ? ["  派发 " + r.dispatch.id + " · 事件 " + r.dispatch.event] : []),
        ...(receipt
          ? [
              "  回执 " +
                receipt.event +
                " · " +
                receipt.outcome +
                " · " +
                receipt.elapsedMs +
                " ms · " +
                usage(receipt.tokens, receipt.unknown),
            ]
          : []),
      ];
    }),
    ...center.improvements.map(
      (i) =>
        "改进 " +
        i.fault +
        " · " +
        i.status +
        " · " +
        (i.reason ?? i.patch ?? i.at) +
        (i.rollback ? " · 回退 " + i.rollback : ""),
    ),
    ...center.releases.map(
      (r) =>
        "发布 " +
        r.revision +
        " · " +
        r.signature +
        " · 受影响任务 " +
        r.before.affected +
        "/" +
        r.before.tasks +
        " → " +
        r.after.affected +
        "/" +
        r.after.tasks,
    ),
  ].join("\n");
}
