import { randomUUID } from "node:crypto";
import { repositoryKey, pullLabel } from "./hosting.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Queue, Schedule } from "effect";
import type { Project } from "./config.ts";
import { setExecution, changeText, type ExecutionChange } from "./execution.ts";
import { authorize, mcpText, setGrant, type McpRequest } from "./mcp-policy.ts";
import { attempt, problem } from "./errors.ts";
import {
  autonomous,
  currentPolicy,
  eligible,
  newTask,
  setIntent,
  type Issue,
  type SyncHealth,
  type Task,
  type TaskView,
  type TaskStart,
} from "./model.ts";
import type { TrialSource } from "./metrics.ts";
import { alive, birth, orphanAlive } from "./pids.ts";
import { CoordinationLog, coordinationSchema } from "./coordination-store.ts";
import { budget, type Coordination, type Fault } from "./coordination.ts";
import type { Diagnosis } from "./coordinator-agent.ts";
import { summarize } from "./coordinator-center.ts";

type Lease = { token: string; kind: string; ownerAlive: boolean };
export type Projection<T> = {
  event: number;
  workers: string;
  receipts: Map<number, { path: string; present: boolean }>;
  entries: Map<number, { revision: number; worker: number; value: T }>;
};

export type { Ledger };
class Ledger {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string) {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }
  private readonly project: Project;
  private readonly repo: string;
  private readonly owned = new Map<number, { token: string; worker: boolean; explicit: boolean }>();
  readonly workerChanges: Queue.Queue<void>;
  readonly coordination: CoordinationLog;
  private readonly readOnly: boolean;
  constructor(project: Project, changes: Queue.Queue<void>, readOnly = false) {
    this.workerChanges = changes;
    this.project = project;
    this.repo = repositoryKey(project);
    this.readOnly = readOnly;
    if (!readOnly) mkdirSync(project.data, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(project.data, "state.sqlite"), { readOnly });
    try {
      this.db.exec("PRAGMA busy_timeout=5000");
      const version = Number(this.statement("PRAGMA user_version").get()?.user_version);
      if (version > 1) throw problem("本地数据库需要更高版本的 Ronde");
      this.coordination = new CoordinationLog(this.db, project, this.repo, readOnly);
      if (readOnly) return;
      this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS sync_state(
        repo TEXT PRIMARY KEY, last_success_at TEXT, failed_since TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tasks(
        repo TEXT NOT NULL, number INTEGER NOT NULL, revision INTEGER NOT NULL,
        document TEXT NOT NULL CHECK(json_valid(document)),
        PRIMARY KEY(repo,number)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending_tasks ON tasks(repo,number)
        WHERE json_extract(document,'$.status') <> 'done';
      CREATE INDEX IF NOT EXISTS queued_tasks ON tasks(repo,number)
        WHERE json_extract(document,'$.status') = 'queued';
      CREATE INDEX IF NOT EXISTS tracked_pulls ON tasks(repo,number)
        WHERE json_extract(document,'$.status') <> 'done' AND
          (json_type(document,'$.pull')='object' OR json_extract(document,'$.phase')='publish');
      CREATE INDEX IF NOT EXISTS manual_dependencies ON tasks(repo,number)
        WHERE json_extract(document,'$.status') <> 'done' AND json_array_length(document,'$.confirmed') > 0;
      CREATE INDEX IF NOT EXISTS merged_tasks ON tasks(repo,json_extract(document,'$.pull.base'),number)
        WHERE json_extract(document,'$.status') = 'done' AND json_extract(document,'$.pull.state')='merged';
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
        at TEXT NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        detail TEXT NOT NULL, FOREIGN KEY(repo, number) REFERENCES tasks(repo, number)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS repo_events ON events(repo,id);
      CREATE INDEX IF NOT EXISTS task_events ON events(repo,number,id);
      ${coordinationSchema}
      CREATE TABLE IF NOT EXISTS versions(
        repo TEXT NOT NULL, number INTEGER NOT NULL, version INTEGER NOT NULL, document TEXT NOT NULL,
        PRIMARY KEY(repo,number,version), FOREIGN KEY(repo,number) REFERENCES tasks(repo,number)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS leases(
        repo TEXT NOT NULL, number INTEGER NOT NULL, token TEXT NOT NULL, owner INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('observe','worker')),
        stamp TEXT NOT NULL, child INTEGER NOT NULL DEFAULT 0, child_stamp TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(repo,number), FOREIGN KEY(repo,number) REFERENCES tasks(repo,number)
      ) STRICT;
      PRAGMA user_version=1;
      COMMIT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  health(): SyncHealth {
    const row = this.statement(
      "SELECT last_success_at, failed_since FROM sync_state WHERE repo=?",
    ).get(this.repo);
    return {
      lastSuccessAt: row?.last_success_at ? String(row.last_success_at) : null,
      failedSince: row?.failed_since ? String(row.failed_since) : null,
    };
  }
  markSync(ok: boolean) {
    const now = new Date().toISOString();
    this.statement(
      `
      INSERT INTO sync_state(repo,last_success_at,failed_since) VALUES(?,?,?)
      ON CONFLICT(repo) DO UPDATE SET
        last_success_at=coalesce(excluded.last_success_at,sync_state.last_success_at),
        failed_since=CASE WHEN excluded.failed_since IS NULL THEN NULL
          ELSE coalesce(sync_state.failed_since,excluded.failed_since) END
    `,
    ).run(this.repo, ok ? now : null, ok ? null : now);
  }
  private transaction<A>(operation: () => A): A {
    this.db.exec(this.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  latestEvent() {
    return Number(
      this.statement("SELECT id FROM events WHERE repo=? ORDER BY id DESC LIMIT 1").get(this.repo)
        ?.id ?? 0,
    );
  }
  // A large archived task may contain many pages of evidence. Project only
  // fields used for trial metrics so an active-only report stays small.
  trials(): TrialSource[] {
    return this.statement(
      `SELECT json_object(
      'issue',json_object('number',number,'title',json_extract(document,'$.issue.title')),
      'pull',json_object('url',json_extract(document,'$.pull.url')),
      'status','done','revision',revision,'createdAt',json_extract(document,'$.createdAt'),
      'mergedAt',json_extract(document,'$.mergedAt'),'mergeWarning',json_extract(document,'$.mergeWarning'),
      'trial',json_extract(document,'$.trial'),'tokens',json_extract(document,'$.tokens'),
      'unknownUsage',json_extract(document,'$.unknownUsage')
    ) AS sample FROM tasks WHERE repo=? AND json_extract(document,'$.status')='done' ORDER BY number`,
    )
      .all(this.repo)
      .map((row) => JSON.parse(String(row.sample)) as TrialSource);
  }
  queued(planOnly = false) {
    if (this.coordination.suspended()) return new Set<number>();
    const rows = this.statement(
      "SELECT number FROM tasks WHERE repo=? AND json_extract(document,'$.status')='queued'" +
        (autonomous(this.project)
          ? " AND json_extract(document,'$.intent.mode')='until-ready'"
          : " AND coalesce(json_extract(document,'$.intent.mode'),'until-ready')='until-ready'") +
        (planOnly
          ? " AND json_extract(document,'$.phase') IN ('assess','reframe','sharpen')"
          : "") +
        " ORDER BY number",
    ).all(this.repo);
    const ids = new Set<number>();
    if (autonomous(this.project) && !planOnly) {
      for (const row of this.statement(
        `SELECT number FROM coordination WHERE repo=? AND
        json_extract(document,'$.status')='scheduled' AND (json_extract(document,'$.nextAt') IS NULL OR json_extract(document,'$.nextAt')<=?) ORDER BY trigger`,
      ).all(this.repo, new Date().toISOString()))
        ids.add(Number(row.number));
    }
    for (const row of rows) ids.add(Number(row.number));
    return ids;
  }
  // Focused checks run before each new command. Loading every other task's
  // full report here can cost more than the checks themselves.
  knownDependencies(base: string) {
    const tracked = this.statement(
      `SELECT number, json_extract(document,'$.branch') AS branch,json_extract(document,'$.pull.number') AS pr FROM tasks WHERE repo=? AND json_extract(document,'$.status') <> 'done'
      AND (json_type(document,'$.pull')='object' OR json_extract(document,'$.phase')='publish')`,
    ).all(this.repo);
    // An old closing reference on a reopened Issue should not count as
    // delivery of the current task, even if the label is removed later.
    const unpublished =
      this.project.forge !== "local"
        ? this.statement(
            `SELECT number,json_extract(document,'$.createdAt') AS started FROM tasks WHERE repo=?
      AND json_extract(document,'$.status') <> 'done' AND json_type(document,'$.pull') IS NULL`,
          ).all(this.repo)
        : [];
    const confirmed = this.statement(
      `SELECT number,json_extract(document,'$.confirmed') AS refs FROM tasks WHERE repo=?
      AND json_extract(document,'$.status') <> 'done' AND json_array_length(document,'$.confirmed') > 0`,
    ).all(this.repo);
    const merged = this.statement(
      `SELECT number FROM tasks WHERE repo=? AND json_extract(document,'$.status')='done'
      AND json_extract(document,'$.pull.state')='merged' AND json_extract(document,'$.pull.base')=?`,
    ).all(this.repo, base);
    return {
      trackedPulls: new Map(
        tracked.map((row) => [
          Number(row.number),
          { branch: String(row.branch), number: row.pr === null ? null : Number(row.pr) },
        ]),
      ),
      unpublishedSince: new Map(
        unpublished.map((row) => [Number(row.number), String(row.started)]),
      ),
      confirmed: new Map(
        confirmed.map((row) => [Number(row.number), JSON.parse(String(row.refs)) as number[]]),
      ),
      merged: new Set(merged.map((row) => Number(row.number))),
    };
  }
  all(activeOnly = false): Task[] {
    return this.statement(
      activeOnly
        ? "SELECT document FROM tasks WHERE repo=? AND json_extract(document,'$.status') <> 'done' ORDER BY number"
        : "SELECT document FROM tasks WHERE repo=? ORDER BY number",
    )
      .all(this.repo)
      .map((row) => JSON.parse(String(row.document)) as Task);
  }
  get(n: number, expectedRevision?: string): Task | undefined {
    const row = this.statement("SELECT document FROM tasks WHERE repo=? AND number=?").get(
      this.repo,
      n,
    );
    const task = row ? (JSON.parse(String(row.document)) as Task) : undefined;
    if (expectedRevision !== undefined && task?.revision !== Number(expectedRevision))
      throw problem("任务记录已变更，请执行 ronde show " + n + " 或重新生成报告");
    return task;
  }
  brief(n: number, version: number) {
    const row = this.statement(
      "SELECT document FROM versions WHERE repo=? AND number=? AND version=?",
    ).get(this.repo, n, version);
    if (!row) throw problem("没有对应的任务说明版本");
    return JSON.parse(String(row.document)) as NonNullable<Task["spec"]>;
  }
  private event(t: Task, detail: string) {
    return Number(
      this.statement(
        "INSERT INTO events(repo,number,at,version,phase,status,detail) VALUES(?,?,?,?,?,?,?)",
      ).run(this.repo, t.issue.number, t.updatedAt, t.version, t.phase, t.status, detail)
        .lastInsertRowid,
    );
  }
  private active(n?: number) {
    const leases =
      n === undefined
        ? this.statement("SELECT * FROM leases WHERE repo=?").all(this.repo)
        : this.statement("SELECT * FROM leases WHERE repo=? AND number=?").all(this.repo, n);
    const live = new Map<number, Lease>();
    for (const row of leases) {
      const ownerAlive = alive(Number(row.owner), String(row.stamp));
      if (
        ownerAlive ||
        alive(Number(row.child), String(row.child_stamp)) ||
        orphanAlive(this.get(Number(row.number))?.pending?.dir)
      ) {
        live.set(Number(row.number), {
          token: String(row.token),
          kind: String(row.kind),
          ownerAlive,
        });
      } else if (!this.readOnly) {
        this.statement("DELETE FROM leases WHERE token=?").run(row.token!);
      }
    }
    return live;
  }
  // Looking at a stale result must not advertise it as current or mutate
  // the stored PR. A later sync will reconcile it with the effective policy.
  private projectView(t: Task, lease?: Lease): TaskView {
    const running = lease?.kind === "worker";
    const view: TaskView = { ...t, running };
    // Receipt presence is a hint for the operator. Only execute() may
    // authenticate a receipt against the original job, inputs and outputs.
    if (running && !lease.ownerAlive) view.recovery = "detached";
    if (!running && t.pending)
      view.recovery = existsSync(join(t.pending.dir, "exit.json")) ? "receipt" : "unconfirmed";
    const p = this.project;
    if (
      (t.status === "ready" ||
        t.status === "pending" ||
        (t.status === "decision" && t.proposal?.approval)) &&
      !currentPolicy(p, t)
    ) {
      return {
        ...view,
        recordedStatus: t.status,
        status: "paused",
        message:
          t.status === "decision"
            ? "配置与上次核对时不一致。已停用旧审批命令，请先执行 ronde sync --report。"
            : `配置与上次核对时不一致。原 ${pullLabel(p)} 可能仍可合并，旧证据仅供查阅。请先执行 ronde sync --report，再核对 ${pullLabel(p)}。`,
      };
    }
    return view;
  }
  view(n: number) {
    return this.transaction(() => {
      const live = this.active(n);
      const task = this.get(n);
      return task ? this.projectView(task, live.get(n)) : undefined;
    });
  }
  views(activeOnly = false) {
    return this.transaction(() => {
      const live = this.active();
      return this.all(activeOnly).map((task) =>
        this.projectView(task, live.get(task.issue.number)),
      );
    });
  }
  // Queue documents may contain megabytes of proofs and screenshots. On
  // idle polls check only the event cursor and the independently changing
  // worker leases. Reuse the compact projection, never the raw document.
  projectQueue<T>(project: (t: TaskView) => T, prior?: Projection<T>) {
    return this.transaction(() => {
      const health = this.health();
      const event = this.latestEvent();
      const live = this.active();
      const workers = JSON.stringify(
        [...live].map(([id, lease]) => [id, lease.kind, lease.ownerAlive]),
      );
      // A detached worker can leave a receipt without another ledger event.
      // Recheck just these paths until the scheduler has verified them.
      const changed = new Set<number>();
      if (prior)
        for (const [id, receipt] of prior.receipts) {
          if (existsSync(receipt.path) !== receipt.present) changed.add(id);
        }
      if (prior?.event === event && prior.workers === workers && !changed.size)
        return { health, queue: prior };
      const queue: Projection<T> = { event, workers, entries: new Map(), receipts: new Map() };
      const rows = this.statement(
        "SELECT number,revision FROM tasks WHERE repo=? ORDER BY number DESC",
      ).all(this.repo);
      for (const row of rows) {
        const id = Number(row.number);
        const lease = live.get(id);
        const worker = lease?.kind !== "worker" ? 0 : lease.ownerAlive ? 1 : 2;
        const cached = prior?.entries.get(id);
        if (
          cached &&
          cached.revision === row.revision &&
          cached.worker === worker &&
          !changed.has(id)
        ) {
          const receipt = prior?.receipts.get(id);
          if (receipt) queue.receipts.set(id, receipt);
          queue.entries.set(id, cached);
          continue;
        }
        const view = this.projectView(this.get(id)!, lease);
        if (!view.running && view.pending) {
          queue.receipts.set(id, {
            path: join(view.pending.dir, "exit.json"),
            present: view.recovery === "receipt",
          });
        }
        queue.entries.set(id, {
          revision: view.revision,
          worker,
          value: project(view),
        });
      }
      return { health, queue };
    });
  }
  history(n: number) {
    return this.statement(
      "SELECT id,at,version,phase,status,detail FROM events WHERE repo=? AND number=? ORDER BY id",
    ).all(this.repo, n);
  }
  // Use one SQLite snapshot for a task and its timeline. Another process
  // can finish a stage between two independent reads.
  inspect(n: number) {
    return this.transaction(() => {
      const task = this.get(n);
      if (!task) return;
      return {
        task: this.projectView(task, this.active(n).get(n)),
        history: this.history(n),
        coordination: this.coordination.records(n),
      };
    });
  }
  center(id?: number) {
    return this.transaction(() => {
      const active = new Set(
        [...this.active()].filter(([, l]) => l.kind === "worker").map(([n]) => n),
      );
      const info = this.coordination.center(id);
      return { ...info, ...summarize(this.db, this.project, info.records, active, id) };
    });
  }
  activity(since: string, intervalSeconds: number) {
    return this.statement(
      `SELECT CAST((unixepoch(at)-unixepoch(?)) / ? AS INTEGER) AS bucket,
        COUNT(*) AS events, COUNT(DISTINCT number) AS issues
      FROM events WHERE repo=? AND at>=? GROUP BY bucket ORDER BY bucket`,
    ).all(since, intervalSeconds, this.repo, since);
  }
  recent() {
    return this.statement(
      "SELECT number,at,version,phase,status,detail FROM events WHERE repo=? ORDER BY id DESC LIMIT 12",
    ).all(this.repo);
  }
  private lock(task: Task, kind: "worker" | "observe", explicit = false) {
    const n = task.issue.number;
    const token = randomUUID();
    this.statement(
      "INSERT INTO leases(repo,number,token,owner,stamp,kind) VALUES(?,?,?,?,?,?)",
    ).run(this.repo, n, token, process.pid, birth(process.pid), kind);
    this.owned.set(n, { token, worker: kind === "worker", explicit });
    return task;
  }
  // Do not overwrite a newer worker result with a pre-lease remote snapshot.
  observe(n: number, expectedRevision: number) {
    return this.transaction(() => {
      if (this.active(n).has(n)) return;
      const task = this.get(n);
      return task && task.revision === expectedRevision && task.status !== "done"
        ? this.lock(task, "observe")
        : undefined;
    });
  }
  claimNext(
    queue: Set<number>,
    planOnly: boolean,
    expectedRevision?: number,
    reserved?: ReadonlySet<number>,
  ) {
    const claimed = this.transaction(() => {
      if (expectedRevision === undefined && this.coordination.suspended()) return;
      const active = this.active();
      if (expectedRevision !== undefined) {
        for (const n of queue) {
          if (active.has(n) || this.get(n)?.revision !== expectedRevision)
            throw problem("任务已被其他进程领取或修改，请刷新后再启动");
        }
      }
      if (
        [...active.values()].filter((v) => v.kind === "worker").length +
          this.coordination.occupied() >=
        this.project.maxWorkers
      )
        return;
      for (const n of queue) {
        if (expectedRevision === undefined && this.coordination.suspended()) return;
        if (active.has(n) || reserved?.has(n)) continue;
        queue.delete(n);
        const task = this.get(n);
        if (
          !task ||
          (task.status !== "queued" &&
            (task.status !== "incomplete" || !autonomous(this.project))) ||
          !task.policy ||
          !eligible(this.project, task.issue)
        )
          continue;
        if (planOnly && !["assess", "reframe", "sharpen"].includes(task.phase)) continue;
        if (
          (autonomous(this.project) || task.intent) &&
          task.intent?.mode !== "until-ready" &&
          !(
            planOnly &&
            expectedRevision !== undefined &&
            task.intent?.mode !== "paused" &&
            task.intent?.mode !== "terminated"
          )
        )
          continue;
        // A poll may have skipped this row while a second process held
        // its observation lease. Reconcile again under the actual claim.
        if (task.pending && this.project.coordinator) {
          const trigger = this.statement(
            "SELECT max(id) AS id FROM events WHERE repo=? AND number=?",
          ).get(this.repo, n);
          if (trigger?.id) this.coordination.patrol(task, Number(trigger.id), false);
        }
        const recovery = this.recover(task);
        if (recovery === false || (task.status !== "queued" && !recovery)) continue;
        return this.lock(task, "worker", expectedRevision !== undefined);
      }
      return undefined;
    });
    if (claimed) Queue.offerUnsafe(this.workerChanges, undefined);
    return claimed;
  }
  private recover(task: Task) {
    const recovery = this.coordination.dispatch(task);
    if (recovery === "invalidated") {
      task.status = "incomplete";
      task.message = "派发后策略或任务输入已变化，请先核对上次操作";
      this.write(task, task.message, "unknown");
      return false;
    }
    if (recovery === false && task.status === "queued") {
      const reason = this.coordination.blockedReason(task);
      if (reason) {
        task.status = "incomplete";
        task.message = reason;
        this.write(task, reason, false);
      }
    }
    if (recovery) {
      const previous = task.ruleTree;
      if (recovery.decision.action === "isolate") delete task.ruleTree;
      const strategy = recovery.decision.action;
      if (task.feedback && (strategy === "repair" || strategy === "focus" || strategy === "split"))
        task.feedback.strategy = strategy;
      task.status = "queued";
      task.message = "";
      const event = this.write(
        task,
        "协调派发 · " +
          recovery.dispatch!.id +
          (previous && !task.ruleTree ? " · 隔离原维护目录 " + previous : ""),
        false,
      );
      this.coordination.bindDispatch(recovery, event);
    }
    return recovery;
  }
  continueRepair(t: Task) {
    if (!autonomous(this.project) || !t.feedback || t.pending) return true;
    return this.transaction(() => {
      const n = t.issue.number;
      if (
        this.active(n).get(n)?.token !== this.owned.get(n)?.token ||
        this.get(n)?.revision !== t.revision
      )
        return false;
      return this.recover(t) !== false;
    });
  }
  attach(n: number, pid: number) {
    const res = this.statement("UPDATE leases SET child=?,child_stamp=? WHERE token=?").run(
      pid,
      pid ? birth(pid) : "",
      this.owned.get(n)?.token ?? "",
    );
    if (!res.changes) throw problem("任务锁已失效");
  }
  release(n: number) {
    const lease = this.owned.get(n);
    if (!lease) return;
    const { token, worker } = lease;
    if (orphanAlive(this.get(n)?.pending?.dir)) {
      this.statement("UPDATE leases SET owner=0,stamp='' WHERE token=?").run(token);
    } else this.statement("DELETE FROM leases WHERE token=?").run(token);
    this.owned.delete(n);
    if (worker) Queue.offerUnsafe(this.workerChanges, undefined);
  }
  ingest(
    issue: Issue,
    { mcp, execution, authorizeRun }: Pick<TaskStart, "mcp" | "execution" | "authorizeRun"> = {},
  ) {
    return this.transaction(() => {
      const t = this.get(issue.number);
      if (!t) {
        const task = newTask(this.project, issue, mcp);
        if (autonomous(this.project)) setIntent(task, authorizeRun ? "until-ready" : "intake");
        if (execution) setExecution(this.project, task, execution);
        this.statement("INSERT INTO tasks(repo,number,revision,document) VALUES(?,?,?,?)").run(
          this.repo,
          issue.number,
          0,
          JSON.stringify(task),
        );
        this.event(
          task,
          [
            "领取 Issue",
            task.intent?.mode === "until-ready" && "执行到就绪",
            mcp && mcpText(mcp),
            execution && changeText(execution),
          ]
            .filter(Boolean)
            .join(" · "),
        );
        return true;
      }
      return false;
    });
  }
  private write(t: Task, detail: string, fault?: Fault | false): number {
    t.updatedAt = new Date().toISOString();
    const previous = t.revision;
    const revision = previous + 1;
    const result = this.statement(
      "UPDATE tasks SET revision=?, document=? WHERE repo=? AND number=? AND revision=?",
    ).run(revision, JSON.stringify({ ...t, revision }), this.repo, t.issue.number, previous);
    if (result.changes !== 1) throw problem("任务已被其他进程修改");
    if (t.spec)
      this.statement(
        "INSERT OR IGNORE INTO versions(repo,number,version,document) VALUES(?,?,?,?)",
      ).run(this.repo, t.issue.number, t.version, JSON.stringify(t.spec));
    const event = this.event(t, detail);
    t.revision = revision;
    if (fault !== false) {
      const action = this.coordination.capture(t, event, fault);
      if (action?.status === "handoff" && t.status === "queued" && t.feedback) {
        t.status = "manual";
        t.message = action.reason + " · " + t.feedback.summary;
        this.write(t, t.message, false);
      }
    }
    return event;
  }
  configureAgent(id: number, change: ExecutionChange, revision?: string) {
    this.project.assertConfig();
    const t = this.get(id, revision);
    if (!t) throw problem("没有任务 #" + id);
    setExecution(this.project, t, change);
    this.saveAction(t, changeText(change));
    return t;
  }
  stopped(t: Task) {
    if (!autonomous(this.project) && !t.intent) return false;
    if (!this.owned.get(t.issue.number)?.explicit && this.coordination.suspended()) return true;
    const mode = this.get(t.issue.number)?.intent?.mode;
    return mode === "paused" || mode === "terminated";
  }
  nextDiagnosis(id?: number) {
    return this.transaction(() =>
      this.coordination.beginDiagnosis(
        (n) => this.get(n),
        (n) => this.active(n).has(n),
        id,
      ),
    );
  }
  reserveImprovement() {
    return this.transaction(() => {
      this.project.assertConfig();
      const active = this.active();
      const busy = [...active.values()].filter((l) => l.kind === "worker").length;
      if (busy + this.coordination.occupied() >= this.project.maxWorkers) return;
      const request = this.coordination.reserveImprovement();
      if (request?.examples.some((e) => active.has(e.number)))
        throw problem("改进来源任务仍在运行");
      return request;
    });
  }
  patrol() {
    if (!this.project.coordinator) return;
    this.transaction(() => {
      this.coordination.checkQueue();
      const live = this.active();
      const pending = this.statement(
        `SELECT number,document,
        (SELECT max(id) FROM events e WHERE e.repo=t.repo AND e.number=t.number) AS trigger
        FROM tasks t WHERE repo=? AND json_extract(document,'$.status')='queued'
        AND json_type(document,'$.pending')='object'`,
      ).all(this.repo);
      for (const row of pending) {
        const lease = live.get(Number(row.number));
        if (lease?.kind === "observe") continue;
        this.coordination.patrol(JSON.parse(String(row.document)), Number(row.trigger), !!lease);
      }
    });
  }
  finishDiagnosis(record: Coordination, result: Diagnosis, stopped: boolean) {
    this.transaction(() =>
      this.coordination.finishDiagnosis(record, this.get(record.number), result, stopped),
    );
  }
  assertStep(t: Task, aboutToStart = false) {
    if (!autonomous(this.project) || (t.pending && !aboutToStart)) return;
    if (this.stopped(t)) throw problem("用户已暂停派发");
    const limit = budget(this.project, t, this.coordination.records(t.issue.number));
    if (limit) throw problem(limit, "budget");
  }
  pause(id: number, revision?: string) {
    this.project.assertConfig();
    this.transaction(() => {
      const task = this.get(id, revision);
      if (!task || task.status === "done") throw problem("没有可暂停的任务 #" + id);
      if (!autonomous(this.project) && !task.intent) throw problem("请先启用仓库协调试点");
      if (task.intent?.mode === "paused" || task.intent?.mode === "terminated") return;
      setIntent(task, "paused");
      this.human(id, this.write(task, "用户暂停持续执行"));
    });
    Queue.offerUnsafe(this.workerChanges, undefined);
  }
  configureMcp(id: number, request: McpRequest, revision?: string) {
    this.project.assertConfig();
    const t = this.get(id, revision);
    if (!t) throw problem("没有任务 #" + id);
    setGrant(t, authorize(this.project, request));
    this.saveAction(t, "用户配置 " + mcpText(t.mcp));
    return t;
  }
  private human(id: number, event: number) {
    if (this.project.coordinator)
      this.statement("INSERT INTO coordination_human VALUES(?,?,?)").run(this.repo, id, event);
  }
  // Charge time on the same revision as the decision. A rejected or stale
  // action never writes a separate trial record.
  saveAction(t: Task, detail: string, addedMinutes?: number, intervention = true) {
    if (addedMinutes === undefined) return this.save(t, detail, undefined, intervention);
    const total = Number(((t.trial?.humanMinutes ?? 0) + addedMinutes).toPrecision(15));
    if (!Number.isSafeInteger(Math.round(total * 100))) throw problem("累计分钟数过大");
    t.trial = { ...t.trial, humanMinutes: total };
    this.save(t, detail + " · 人工 +" + addedMinutes + " 分钟", undefined, intervention);
  }
  save(t: Task, detail: string, fault?: Fault | false, intervention = false) {
    this.transaction(() => {
      const holder = this.active(t.issue.number).get(t.issue.number);
      if (holder && this.owned.get(t.issue.number)?.token !== holder.token)
        throw problem("任务正在运行");
      // A stop is the only edit allowed through a live lease. Preserve it
      // when saving the receipt of the stage already in flight.
      if (holder && (autonomous(this.project) || t.intent)) {
        const latest = this.get(t.issue.number);
        if (latest?.intent?.mode === "paused" && latest.revision === t.revision + 1) {
          t.intent = latest.intent;
          t.revision = latest.revision;
        }
      }
      const terminated =
        t.intent?.mode === "terminated" && this.get(t.issue.number)?.intent?.mode !== "terminated";
      const event = this.write(t, detail, fault);
      if (intervention || terminated) this.human(t.issue.number, event);
    });
    if (this.owned.get(t.issue.number)?.worker) Queue.offerUnsafe(this.workerChanges, undefined);
  }
}
// Reuse the CLI's lease and policy checks without initializing a database,
// acquiring a write lock or cleaning up stale leases in the web reader.
export function readLedger<T>(project: Project, read: (db: Ledger | undefined) => T): T {
  project.assertConfig();
  if (!existsSync(join(project.data, "state.sqlite"))) return read(undefined);
  const db = new Ledger(project, Effect.runSync(Queue.dropping<void>(1)), true);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

export class Store extends Context.Service<Store, Ledger>()("ronde/Store") {
  static layer(p: Project) {
    // Two processes can race the first WAL conversion before SQLite applies its busy timeout.
    return Layer.effect(
      Store,
      Effect.gen(function* () {
        const changes = yield* Queue.dropping<void>(1);
        const open = attempt(() => new Ledger(p, changes)).pipe(
          Effect.retry({
            while: (e) => /database is (locked|busy)/.test(e.message),
            times: 6,
            schedule: Schedule.exponential("20 millis"),
          }),
        );
        return yield* Effect.acquireRelease(open, (db) => Effect.sync(() => db.close()));
      }),
    );
  }
}
