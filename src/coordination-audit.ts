import type { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { validRecord, validTransition, type Coordination } from "./coordination.ts";
import type { Project } from "./config.ts";
import { artifacts } from "./evidence.ts";
import { checksum, readText } from "./files.ts";
import { repositoryKey } from "./hosting.ts";
import type { Task } from "./model.ts";

// The log is auxiliary to delivery evidence. Never let an observed decision,
// targeted check or diagnostic receipt count as a passed delivery gate.
export async function auditCoordination(db: DatabaseSync, p: Project, t: Task) {
  const problems: string[] = [];
  const repo = repositoryKey(p);
  const n = t.issue.number;
  const rows = db
    .prepare(
      "SELECT trigger,document,hash FROM coordination WHERE repo=? AND number=? ORDER BY trigger",
    )
    .all(repo, n);
  const actions = new Set<string>();
  const indexed = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_actions'")
    .get();
  const issued = new Map(
    indexed
      ? db
          .prepare(
            "SELECT id,trigger,event,receipt FROM coordination_actions WHERE repo=? AND number=?",
          )
          .all(repo, n)
          .map((row) => [String(row.id), row])
      : [],
  );
  const byTrigger = new Map(rows.map((r) => [Number(r.trigger), r]));
  const lookup = db.prepare(
    "SELECT version,at,phase,status,detail FROM events WHERE id=? AND repo=? AND number=?",
  );
  const event = (id: number) => lookup.get(id, repo, n);
  for (const row of rows) {
    try {
      const r: Coordination = JSON.parse(String(row.document));
      const trigger = event(r.trigger);
      if (
        !validRecord(r, repo, n, Number(row.trigger), String(row.hash)) ||
        !trigger ||
        trigger.version !== r.binding.version ||
        trigger.at !== r.at ||
        trigger.status !== r.binding.status ||
        trigger.phase !== r.binding.phase ||
        r.binding.revision > t.revision ||
        !r.decision.evidence.includes("events/" + r.trigger)
      )
        throw Error();
      for (const ref of r.decision.evidence) {
        if (["task", "checks", "history", "receipt"].includes(ref)) continue;
        const id = Number(ref.slice("events/".length));
        if (/^events\/\d+$/.test(ref) && id <= r.trigger && event(id)) continue;
        if (ref.startsWith("agent/") && t.agentRuns?.some((run) => run.key === ref.slice(6)))
          continue;
        throw Error();
      }
      if (
        r.kind === "report-format" &&
        !t.agentRuns?.some(
          (run) =>
            run.stage === r.binding.phase &&
            run.malformed?.version === r.binding.version &&
            run.malformed.head === r.binding.head &&
            run.malformed.base === r.binding.base &&
            r.decision.evidence.includes("agent/" + run.key),
        )
      )
        throw Error();
      const a = r.dispatch;
      if (a) {
        const dispatched = a.event && event(a.event);
        const index = issued.get(a.id);
        if (
          indexed &&
          (!index ||
            index.trigger !== r.trigger ||
            index.event !== a.event ||
            index.receipt !== (r.receipt?.event ?? null))
        )
          throw Error();
        if (
          actions.has(a.id) ||
          !dispatched ||
          a.event! <= r.trigger ||
          !String(dispatched.detail).startsWith("协调派发 · " + a.id) ||
          a.revision !== r.binding.revision ||
          r.binding.intent !== "until-ready" ||
          dispatched.version !== r.binding.version ||
          !["running", "verified", "failed"].includes(r.status)
        )
          throw Error();
        actions.add(a.id);
      }
      if ((r.status === "verified" || r.status === "failed") !== !!r.receipt) throw Error();
      if (r.receipt) {
        const end = event(r.receipt.event);
        const followUp = byTrigger.get(r.receipt.event);
        const next: Coordination | undefined = followUp
          ? JSON.parse(String(followUp.document))
          : undefined;
        const newFailure =
          r.retest?.status === "passed" &&
          next?.kind === "defect" &&
          next.binding.head === r.retest.head &&
          r.signature !== next.signature;
        const brief =
          end && end.version !== r.binding.version
            ? db
                .prepare("SELECT 1 FROM versions WHERE repo=? AND number=? AND version=?")
                .get(repo, n, Number(end.version))
            : true;
        if (
          !a ||
          !end ||
          r.receipt.event <= a.event! ||
          r.receipt.at !== end.at ||
          r.receipt.revision <= a.revision ||
          r.receipt.revision > t.revision ||
          Date.parse(r.receipt.at) - Date.parse(a.at) !== r.receipt.elapsedMs ||
          !Number.isSafeInteger(r.receipt.tokens) ||
          r.receipt.tokens < 0 ||
          r.receipt.tokens + r.binding.tokens > t.tokens ||
          !Number.isSafeInteger(r.receipt.unknown) ||
          r.receipt.unknown < 0 ||
          r.receipt.unknown + r.binding.unknownUsage > t.unknownUsage ||
          (r.status === "verified" &&
            (!validTransition(r, Number(end.version), String(end.phase)) ||
              !brief ||
              (r.kind === "defect" && end.status !== "ready" && !newFailure)))
        )
          throw Error();
      }
      if (r.retest) {
        const retest = r.retest;
        const root = join(p.data, "evidence");
        const parent = join(root, String(n));
        const dir = join(parent, retest.run);
        if (
          !a ||
          basename(dir) !== retest.run ||
          ![root, parent, dir].every((path) => lstatSync(path).isDirectory())
        )
          throw Error();
        for (const name of artifacts)
          if ((await checksum(join(dir, name))) !== retest.evidence[name]) throw Error();
        const job = JSON.parse(readText(join(dir, "job.json")));
        const exit = JSON.parse(readText(join(dir, "exit.json")));
        if (
          job.repo !== repo ||
          job.issue !== n ||
          job.stage !== "check" ||
          job.head !== retest.head ||
          job.version !== r.binding.version ||
          exit.run !== retest.run ||
          exit.key !== job.key ||
          (retest.status === "passed" && (exit.code !== 0 || exit.signal || exit.error))
        )
          throw Error();
      }
    } catch {
      problems.push("协调决策引用、动作回执或任务绑定不符 · 事件 " + row.trigger);
    }
  }
  for (const [id, row] of issued)
    if (!actions.has(id)) problems.push("协调动作引用缺失 · 事件 " + row.event);
  return { count: rows.length, problems };
}
