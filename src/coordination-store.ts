import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { problem } from "./errors.ts";
import { alive, birth } from "./pids.ts";
import type { Diagnosis } from "./coordinator-agent.ts";
import type { RepairResult } from "./guardian.ts";
import type { BranchPair, Conflict } from "./integration-order.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Project } from "./config.ts";
import {
  validRecord,
  decisionBinding,
  failureSignature,
  repairInput,
  incident,
  suggest,
  budget,
  route,
  validTransition,
  type Coordination,
  type Fault,
  type Incident,
} from "./coordination.ts";
import { digest } from "./files.ts";
import { autonomous, currentPolicy, type Task } from "./model.ts";

export const coordinationSchema = `
 CREATE TABLE IF NOT EXISTS coordination(
   repo TEXT NOT NULL, number INTEGER NOT NULL, trigger INTEGER NOT NULL,
   document TEXT NOT NULL CHECK(json_valid(document)), hash TEXT NOT NULL,
   PRIMARY KEY(repo,number,trigger), FOREIGN KEY(trigger) REFERENCES events(id),
   FOREIGN KEY(repo,number) REFERENCES tasks(repo,number)
 ) STRICT;
 CREATE INDEX IF NOT EXISTS coordination_events ON coordination(repo,trigger);
 CREATE TABLE IF NOT EXISTS coordination_actions(
   id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
   trigger INTEGER NOT NULL UNIQUE REFERENCES events(id),
   event INTEGER NOT NULL UNIQUE REFERENCES events(id), receipt INTEGER REFERENCES events(id),
   FOREIGN KEY(repo,number) REFERENCES tasks(repo,number)
 ) STRICT;
 CREATE INDEX IF NOT EXISTS action_task ON coordination_actions(repo,number);
 CREATE TABLE IF NOT EXISTS coordination_human(
   repo TEXT NOT NULL, number INTEGER NOT NULL, event INTEGER PRIMARY KEY REFERENCES events(id)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS improvements(
   repo TEXT NOT NULL, signature TEXT NOT NULL, owner INTEGER NOT NULL, stamp TEXT NOT NULL,
   document TEXT NOT NULL CHECK(json_valid(document)), PRIMARY KEY(repo,signature)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS integration_order(
   repo TEXT NOT NULL, first INTEGER NOT NULL, second INTEGER NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)),
   PRIMARY KEY(repo,first,second)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordination_stop(
   repo TEXT PRIMARY KEY, number INTEGER NOT NULL, trigger INTEGER NOT NULL, reason TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS scheduler_heartbeat(
   repo TEXT PRIMARY KEY, at TEXT NOT NULL
 ) STRICT;`;

// Ledger owns the transaction. Coordination never emits a task event of its own.
export class CoordinationLog {
  private db: DatabaseSync;
  private p: Project;
  private repo: string;
  private enabled: boolean;
  private readonly readOnly: boolean;
  constructor(db: DatabaseSync, p: Project, repo: string, readOnly = false) {
    this.db = db;
    this.readOnly = readOnly;
    this.p = p;
    this.repo = repo;
    this.enabled =
      !readOnly ||
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination'").get();
  }

  heartbeat() {
    if (this.p.coordinator)
      this.db
        .prepare("INSERT OR REPLACE INTO scheduler_heartbeat VALUES(?,?)")
        .run(this.repo, new Date().toISOString());
  }

  records(n?: number, damaged?: { number: number; trigger: number }[]): Coordination[] {
    if (!this.enabled) return [];
    const rows =
      n === undefined
        ? this.db
            .prepare(
              "SELECT number,trigger,document,hash FROM coordination WHERE repo=? ORDER BY trigger",
            )
            .all(this.repo)
        : this.db
            .prepare(
              "SELECT number,trigger,document,hash FROM coordination WHERE repo=? AND number=? ORDER BY trigger",
            )
            .all(this.repo, n);
    return rows.flatMap((row) => {
      const r: Coordination = JSON.parse(String(row.document));
      const number = Number(row.number),
        trigger = Number(row.trigger);
      if (validRecord(r, this.repo, number, trigger, String(row.hash))) return [r];
      damaged?.push({ number, trigger });
      return [];
    });
  }

  center(n?: number) {
    const damaged: { number: number; trigger: number }[] = [];
    return {
      damaged,
      mode: this.p.coordinator?.mode ?? "off",
      suspended: this.suspended(),
      conflicts: this.integrations().filter(
        (r) => (r.files.length || r.unavailable) && (!n || r.order.includes(n)),
      ),
      heartbeat: this.enabled
        ? (this.db.prepare("SELECT at FROM scheduler_heartbeat WHERE repo=?").get(this.repo)?.at ??
          null)
        : null,
      records: this.records(n, damaged),
      improvements: this.enabled
        ? this.db
            .prepare("SELECT document FROM improvements WHERE repo=?")
            .all(this.repo)
            .map((row) => JSON.parse(String(row.document)) as RepairResult)
        : [],
    };
  }
  private integrations(): Conflict[] {
    if (!this.enabled) return [];
    return this.db
      .prepare(
        `SELECT i.document FROM integration_order i
      JOIN tasks a ON a.repo=i.repo AND a.number=i.first
      JOIN tasks b ON b.repo=i.repo AND b.number=i.second
      WHERE i.repo=? AND json_extract(a.document,'$.head')=json_extract(i.document,'$.heads[0]')
      AND json_extract(b.document,'$.head')=json_extract(i.document,'$.heads[1]')
      AND json_extract(a.document,'$.status')<>'done' AND json_extract(b.document,'$.status')<>'done'`,
      )
      .all(this.repo)
      .map((r) => JSON.parse(String(r.document)));
  }
  pairs() {
    const heads = this.db
      .prepare(
        `SELECT number,json_extract(document,'$.head') head FROM tasks
      WHERE repo=? AND json_extract(document,'$.status')<>'done' AND
        json_extract(document,'$.head')<>json_extract(document,'$.base') AND
        json_extract(document,'$.phase') IN ('check','publish','maintain','review','verify','gate')
      ORDER BY json_extract(document,'$.createdAt'),number`,
      )
      .all(this.repo)
      .filter((row) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(String(row.head)));
    const known = new Set(this.integrations().map((row) => row.order.join("/")));
    const pairs: BranchPair[] = [];
    for (const [index, a] of heads.entries())
      for (const b of heads.slice(index + 1)) {
        const order: [number, number] = [Number(a.number), Number(b.number)];
        if (a.head === b.head || known.has(order.join("/"))) continue;
        pairs.push({ order, heads: [String(a.head), String(b.head)] });
        if (pairs.length === 24) return pairs;
      }
    return pairs;
  }
  integration(result: Conflict) {
    this.db
      .prepare("INSERT OR REPLACE INTO integration_order VALUES(?,?,?,?)")
      .run(this.repo, ...result.order, JSON.stringify(result));
  }
  occupied() {
    if (!this.p.coordinator?.improvement) return 0;
    return this.db
      .prepare("SELECT owner,stamp FROM improvements WHERE repo=? AND owner>0")
      .all(this.repo)
      .filter((r) => alive(Number(r.owner), String(r.stamp))).length;
  }
  reserveImprovement() {
    const grant = this.p.coordinator?.improvement;
    if (!grant || this.suspended() || process.env.RONDE_REPAIR_GUARD) return;
    const { signature } = grant;
    if (
      this.db
        .prepare("SELECT 1 FROM improvements WHERE repo=? AND signature=?")
        .get(this.repo, signature)
    )
      return;
    const cases = this.records().filter(
      (r) =>
        r.signature === signature &&
        r.binding.intent === "until-ready" &&
        ["read", "unknown", "setup", "maintenance-timeout", "write"].includes(r.kind) &&
        r.status !== "stale",
    );
    if (cases.length < 2) return;
    const examples = cases
      .slice(-3)
      .map((r) => ({ number: r.number, trigger: r.trigger, phase: r.binding.phase }));
    this.db.prepare("INSERT INTO improvements VALUES(?,?,?,?,?)").run(
      this.repo,
      signature,
      process.pid,
      birth(process.pid),
      JSON.stringify({
        fault: signature,
        status: "attempting",
        at: new Date().toISOString(),
        attempts: 1,
        path: "normal",
      }),
    );
    return { grant, examples };
  }
  finishImprovement(signature: string, result: RepairResult) {
    this.db
      .prepare(
        "UPDATE improvements SET document=?,owner=0 WHERE repo=? AND signature=? AND owner=?",
      )
      .run(JSON.stringify(result), this.repo, signature, process.pid);
  }
  suspended() {
    if (!this.enabled || !autonomous(this.p)) return;
    return this.db
      .prepare("SELECT number,trigger,reason FROM coordination_stop WHERE repo=?")
      .get(this.repo);
  }
  acknowledge(trigger: number) {
    this.p.assertConfig();
    if (
      !this.db
        .prepare("DELETE FROM coordination_stop WHERE repo=? AND trigger=?")
        .run(this.repo, trigger).changes
    )
      throw problem("没有对应的暂停记录，请重新核对协调中心");
  }

  private store(r: Coordination) {
    this.db
      .prepare("UPDATE coordination SET document=?,hash=? WHERE repo=? AND number=? AND trigger=?")
      .run(JSON.stringify(r), digest(r), this.repo, r.number, r.trigger);
  }
  beginDiagnosis(get: (n: number) => Task | undefined, busy: (n: number) => boolean, id?: number) {
    if (!this.p.coordinator?.agent || this.suspended()) return;
    const rows = this.db
      .prepare(
        `SELECT number,trigger FROM coordination WHERE repo=? AND
      json_extract(document,'$.status') IN ('pending','diagnosing') ORDER BY trigger`,
      )
      .all(this.repo);
    for (const row of rows) {
      const n = Number(row.number);
      if ((id !== undefined && n !== id) || busy(n)) continue;
      const record = this.latest(n);
      if (this.suspended()) return;
      if (!record || record.trigger !== row.trigger) continue;
      if (record.diagnostic) {
        if (alive(record.diagnostic.owner, record.diagnostic.stamp)) continue;
        record.status = "handoff";
        record.reason = "诊断进程中断，已保留现场";
        record.usage.unknown++;
        this.store(record);
        continue;
      }
      const task = get(n);
      const history = this.records(n);
      if (
        !task ||
        digest(decisionBinding(this.p, task)) !== digest(record.binding) ||
        !currentPolicy(this.p, task)
      ) {
        record.status = "stale";
        record.reason = "任务或策略已变化";
        this.store(record);
        continue;
      }
      const limit = budget(this.p, task, history);
      if (limit) {
        record.status = this.p.coordinator.mode === "observe" ? "observed" : "handoff";
        record.reason = limit;
        this.store(record);
        continue;
      }
      record.status = "diagnosing";
      record.diagnostic = {
        owner: process.pid,
        stamp: birth(process.pid),
        startedAt: new Date().toISOString(),
      };
      this.store(record);
      return { task, record, history };
    }
    return undefined;
  }
  finishDiagnosis(
    record: Coordination,
    task: Task | undefined,
    result: Diagnosis,
    stopped: boolean,
  ) {
    const existing = this.records(record.number).find((r) => r.id === record.id);
    if (!existing || existing.diagnostic?.finishedAt || !existing.diagnostic) return;
    existing.diagnostic.finishedAt = new Date().toISOString();
    existing.usage = result.usage;
    if (
      stopped ||
      existing.status !== "diagnosing" ||
      !task ||
      !currentPolicy(this.p, task) ||
      digest(decisionBinding(this.p, task)) !== digest(record.binding)
    ) {
      existing.status = "stale";
      existing.reason = "任务、策略或执行意图变化，已丢弃在途建议";
    } else {
      existing.status = this.p.coordinator?.mode === "observe" ? "observed" : "handoff";
      if (result.decision) existing.decision = result.decision;
      existing.reason = result.reason;
      if (result.probe) existing.probe = result.probe;
      if (result.probe === "mismatch") this.suspend(existing.number, existing.trigger);
    }
    this.store(existing);
  }

  private suspend(number: number, trigger: number) {
    if (this.readOnly || !autonomous(this.p)) return;
    this.db
      .prepare("INSERT OR IGNORE INTO coordination_stop VALUES(?,?,?,?)")
      .run(this.repo, number, trigger, "证据失配，已暂停本仓库的自动处置");
  }
  private latest(n: number): Coordination | undefined {
    const row = this.db
      .prepare(
        `SELECT c.trigger,c.document,c.hash,e.at,e.version,e.phase,e.status
      FROM coordination c LEFT JOIN events e ON e.id=c.trigger AND e.repo=c.repo AND e.number=c.number
      WHERE c.repo=? AND c.number=? ORDER BY c.trigger DESC LIMIT 1`,
      )
      .get(this.repo, n);
    if (!row) return;
    const r: Coordination = JSON.parse(String(row.document));
    if (
      !validRecord(r, this.repo, n, Number(row.trigger), String(row.hash)) ||
      row.at !== r.at ||
      row.version !== r.binding.version ||
      row.phase !== r.binding.phase ||
      row.status !== r.binding.status
    ) {
      this.suspend(n, Number(row.trigger));
      return;
    }
    return r;
  }

  // Check all eligible heads before sorting due actions. A damaged JSON
  // status must not move the incident to the back of the queue.
  checkQueue() {
    if (!autonomous(this.p) || this.suspended()) return;
    const active = this.db
      .prepare(
        `SELECT t.number,
      (SELECT max(e.id) FROM events e WHERE e.repo=t.repo AND e.number=t.number) AS last,
      json_type(t.document,'$.feedback') AS feedback
      FROM tasks t WHERE t.repo=? AND json_extract(t.document,'$.intent.mode')='until-ready'
      AND json_extract(t.document,'$.status') IN ('queued','incomplete') ORDER BY last`,
      )
      .all(this.repo);
    for (const row of active) {
      const n = Number(row.number);
      const r = this.latest(n);
      if (!r && row.feedback) this.suspend(n, Number(row.last));
      if (this.suspended()) return;
    }
    const mismatch = this.db
      .prepare(
        `SELECT a.number,a.trigger FROM coordination_actions a
      LEFT JOIN coordination c ON c.repo=a.repo AND c.number=a.number AND c.trigger=a.trigger
      WHERE a.repo=? AND (json_extract(c.document,'$.dispatch.id') IS NOT a.id OR
      json_extract(c.document,'$.dispatch.event') IS NOT a.event OR
      json_extract(c.document,'$.receipt.event') IS NOT a.receipt) ORDER BY a.trigger LIMIT 1`,
      )
      .get(this.repo);
    if (mismatch) this.suspend(Number(mismatch.number), Number(mismatch.trigger));
  }

  reconcilingCreate(t: Task) {
    if (
      !autonomous(this.p) ||
      t.phase !== "publish" ||
      t.status !== "incomplete" ||
      !t.pendingCreate
    )
      return false;
    const action = this.latest(t.issue.number);
    return (
      action?.status === "scheduled" &&
      (action.kind === "read" || action.kind === "write") &&
      action.binding.revision === t.revision
    );
  }

  blockedReason(t: Task) {
    const r = this.latest(t.issue.number);
    if (r && t.revision === r.binding.revision && ["stale", "handoff"].includes(r.status))
      return r.reason ?? "建议已失效，请核对任务后重试";
    return undefined;
  }

  // Only called within Ledger's claim transaction, before any side effects.
  dispatch(t: Task): Coordination | "invalidated" | false | undefined {
    if (!autonomous(this.p)) return;
    const r = this.latest(t.issue.number);
    if (!r) return this.suspended()?.number === t.issue.number ? false : undefined;
    if ((r.status === "handoff" || r.status === "stale") && t.revision === r.binding.revision)
      return false;
    if (r.status === "running") {
      // A process can die after the action transaction but before the first
      // pending handshake. A new claimant may finish an existing sealed
      // process, but must never start a stale action under a different policy.
      if (t.pending && existsSync(join(t.pending.dir, "exit.json"))) return;
      const live = decisionBinding(this.p, t);
      const beforeFirstStep = t.revision === r.dispatch!.revision + 1;
      if (
        live.policy !== r.binding.policy ||
        live.intent !== "until-ready" ||
        !currentPolicy(this.p, t) ||
        live.version !== r.binding.version ||
        (r.binding.base && live.base !== r.binding.base) ||
        (beforeFirstStep &&
          (live.phase !== r.binding.phase ||
            live.head !== r.binding.head ||
            live.pending !== r.binding.pending ||
            live.repairs !== r.binding.repairs ||
            live.tokens !== r.binding.tokens ||
            repairInput(t) !== r.input))
      )
        return "invalidated";
      return;
    }
    if (r.status !== "scheduled") return;
    if (
      digest(decisionBinding(this.p, t)) !== digest(r.binding) ||
      t.intent?.mode !== "until-ready" ||
      !currentPolicy(this.p, t) ||
      this.p.configChanged.aborted
    ) {
      r.status = "stale";
      r.reason = "授权、配置或任务修订已变更";
      this.store(r);
      return false;
    }
    if (r.nextAt && Date.parse(r.nextAt) > Date.now()) return false;
    const history = this.records(r.number).filter((item) => item.trigger < r.trigger);
    const exhausted = budget(this.p, t, history);
    if (exhausted && !(r.kind === "interrupted" && t.pending)) {
      r.status = "handoff";
      r.reason = exhausted;
      this.store(r);
      return false;
    }
    const expected: Coordination = {
      ...r,
      decision: suggest(r.kind, r.trigger, t),
      nextAt: undefined,
      status: "observed",
    };
    route(this.p, t, expected, history);
    if (
      expected.status !== "scheduled" ||
      digest(expected.decision) !== digest(r.decision) ||
      expected.nextAt !== r.nextAt ||
      repairInput(t) !== r.input ||
      failureSignature(t, r.kind) !== r.signature
    ) {
      this.suspend(r.number, r.trigger);
      return false;
    }
    r.dispatch = { id: randomUUID(), revision: t.revision, at: new Date().toISOString() };
    r.status = "running";
    this.store(r);
    return r;
  }

  private finish(r: Coordination, t: Task, event: number, success: boolean, outcome: string) {
    r.receipt = {
      event,
      revision: t.revision,
      at: t.updatedAt,
      outcome,
      elapsedMs: Date.parse(t.updatedAt) - Date.parse(r.dispatch!.at),
      tokens: t.tokens - r.binding.tokens,
      unknown: t.unknownUsage - r.binding.unknownUsage,
    };
    const saved = this.db
      .prepare(
        "UPDATE coordination_actions SET receipt=? WHERE id=? AND repo=? AND number=? AND trigger=? AND receipt IS NULL",
      )
      .run(event, r.dispatch!.id, this.repo, r.number, r.trigger);
    if (!saved.changes) throw problem("协调动作与回执不匹配", "integrity");
    r.status = success ? "verified" : "failed";
    this.store(r);
  }
  bindDispatch(r: Coordination, event: number) {
    this.db
      .prepare("INSERT INTO coordination_actions (id,repo,number,trigger,event) VALUES (?,?,?,?,?)")
      .run(r.dispatch!.id, this.repo, r.number, r.trigger, event);
    r.dispatch!.event = event;
    this.store(r);
  }

  patrol(t: Task, trigger: number, running: boolean) {
    if (!t.pending || t.status !== "queued" || !this.p.coordinator) return;
    const prior = this.latest(t.issue.number);
    if (
      prior?.status === "running" ||
      (prior?.trigger === trigger && (running || prior.kind !== "stalled"))
    )
      return;
    if (
      running &&
      Date.now() - Date.parse(t.pending.dispatchedAt ?? t.updatedAt) <
        (this.p.coordinator.stallSeconds ?? 900) * 1000
    )
      return;
    this.capture(t, trigger, undefined, running ? "stalled" : "interrupted");
  }
  capture(t: Task, trigger: number, fault?: Fault, found?: Incident) {
    if (!this.p.coordinator) return;
    const number = t.issue.number;
    const previous = this.latest(number);
    const resumed =
      previous &&
      ["approval", "product", "dependency", "hold", "stopped"].includes(previous.kind) &&
      previous.status === "waiting" &&
      t.intent?.mode === "until-ready" &&
      t.status === "queued" &&
      !t.pending;
    const kind = found ?? incident(t, fault) ?? (resumed ? "resume" : undefined);
    if (previous?.kind === kind && kind === "stopped") return;
    if (
      previous &&
      !previous.clearedAt &&
      (previous.status === "handoff" || previous.status === "waiting") &&
      (previous.kind !== kind || previous.binding.intent !== t.intent?.mode)
    ) {
      previous.clearedAt = t.updatedAt;
      this.store(previous);
    }
    if (previous?.status === "running") {
      if (
        t.retest?.result &&
        t.retest.head !== previous.binding.head &&
        !previous.retest &&
        previous.kind === "defect"
      ) {
        const { status, dir, evidence, name } = t.retest.result;
        previous.retest = { head: t.retest.head, run: basename(dir), name, status, evidence };
        this.store(previous);
      }
      if (t.pending && t.status === "queued" && !kind) return;
      // A file-only worker can checkpoint several successful setup steps
      // while the original feedback is still attached. That is not a new failure.
      if (
        previous.kind === "defect" &&
        kind === "defect" &&
        t.feedback?.strategy &&
        t.status === "queued" &&
        t.repairs === previous.binding.repairs
      )
        return;
      if (kind && kind !== "defect" && kind !== "approval" && kind !== "product") {
        this.finish(previous, t, trigger, false, "阶段未通过 · " + kind);
      } else if (kind === "defect") {
        const resolved =
          previous.retest?.status === "passed" &&
          previous.retest.head === t.head &&
          previous.signature !== failureSignature(t, kind) &&
          t.version === previous.binding.version &&
          t.base === previous.binding.base &&
          currentPolicy(this.p, t);
        this.finish(
          previous,
          t,
          trigger,
          resolved,
          resolved ? "原反例复测通过，完整检查发现另一缺陷" : "复测发现缺陷",
        );
      } else if (
        !t.pending &&
        (t.status === "ready" || (previous.kind !== "defect" && t.phase !== previous.binding.phase))
      ) {
        const bound =
          validTransition(previous, t.version, t.phase) &&
          currentPolicy(this.p, t) &&
          (!previous.binding.base || previous.binding.base === t.base) &&
          (["implement", "maintain"].includes(previous.binding.phase) ||
            previous.kind === "defect" ||
            !previous.binding.head ||
            previous.binding.head === t.head);
        this.finish(
          previous,
          t,
          trigger,
          bound,
          bound ? "已核对新阶段结果 · " + t.phase : "任务输入已变化，无法确认恢复",
        );
      } else if (!kind) return;
      else this.finish(previous, t, trigger, false, "等待人工决定");
    } else if (previous && ["scheduled", "diagnosing", "pending"].includes(previous.status)) {
      previous.status = "stale";
      previous.reason = "原修订已变更";
      this.store(previous);
    }
    if (!kind) return;
    const record: Coordination = {
      id: digest([this.repo, number, trigger]),
      number,
      trigger,
      at: t.updatedAt,
      kind,
      signature: failureSignature(t, kind),
      input: repairInput(t),
      binding: decisionBinding(this.p, t),
      decision: suggest(kind, trigger, t),
      status: "observed",
      usage: { tokens: 0, unknown: 0 },
    };
    if (autonomous(this.p)) {
      if (kind === "integrity") this.suspend(number, trigger);
      route(this.p, t, record, this.records(number));
      if (this.suspended() && record.status !== "waiting") {
        record.status = "handoff";
        record.reason = "请核对证据失配，自动处置已暂停";
      }
    } else if (kind === "defect") {
      route(this.p, t, record, this.records(number));
      record.status = "observed";
    } else if (
      kind === "unknown" &&
      this.p.coordinator.agent &&
      this.records(number).filter((r) => !!r.diagnostic).length <
        (this.p.coordinator.maxDiagnoses ?? 12)
    )
      record.status = "pending";
    if (previous?.trigger === trigger && previous.kind === "stalled") this.store(record);
    else
      this.db
        .prepare("INSERT OR IGNORE INTO coordination VALUES(?,?,?,?,?)")
        .run(this.repo, number, trigger, JSON.stringify(record), digest(record));
    return record;
  }
}
