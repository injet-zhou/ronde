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
import { digestText } from "./files.ts";
import {
  autonomous,
  currentPolicy,
  deriveTaskState,
  eligible,
  newTask,
  setIntent,
  type AgentRun,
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
import { summarize } from "./coordinator-center.ts";
import { selectNonConflicting } from "./conflict-scheduler.ts";

export const SCHEMA_VERSION = 2;

const ARTIFACT_KINDS = [
  "checks",
  "review",
  "verification",
  "maintenance",
  "proposal",
  "ci",
  "feedback",
  "worker",
  "mcpRuns",
  "attempts",
] as const;
type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

const hydrateStatements = new WeakMap<
  DatabaseSync,
  { spec: StatementSync; runs: StatementSync; arts: StatementSync }
>();

function getHydrateStatements(db: DatabaseSync) {
  let cached = hydrateStatements.get(db);
  if (cached) return cached;
  cached = {
    spec: db.prepare("SELECT spec_json FROM task_specs WHERE repo=? AND number=? AND version=?"),
    runs: db.prepare("SELECT summary_json FROM task_runs WHERE repo=? AND number=? ORDER BY id"),
    arts: db.prepare("SELECT kind, summary_json FROM task_artifacts WHERE repo=? AND number=?"),
  };
  hydrateStatements.set(db, cached);
  return cached;
}

const MAX_COLD_CACHE = 256;

type ColdCacheEntry = {
  revision: number;
  specHash?: string;
  runs: Map<string, string>;
  arts: Map<string, string>;
};

function setColdCache(
  cache: Map<number, ColdCacheEntry> | undefined,
  n: number,
  entry: ColdCacheEntry,
) {
  if (!cache) return;
  if (cache.has(n)) cache.delete(n);
  cache.set(n, entry);
  while (cache.size > MAX_COLD_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

type TaskRow = {
  repo: string;
  number: number;
  revision: number;
  state_kind: string;
  status: string;
  phase: string;
  intent_mode: string | null;
  version: number;
  base: string | null;
  head: string | null;
  branch: string;
  pull_number: number | null;
  pull_state: string | null;
  pull_base: string | null;
  has_spec: number;
  has_confirmed: number;
  has_pending: number;
  has_feedback: number;
  tokens: number;
  unknown_usage: number;
  created_at: string;
  updated_at: string;
  state_json: string;
};

type Lease = { token: string; kind: string; ownerAlive: boolean };
export type Projection<T> = {
  event: number;
  workers: string;
  receipts: Map<number, { path: string; present: boolean }>;
  entries: Map<number, { revision: number; worker: number; value: T }>;
};

export function hydrateTaskRow(
  db: DatabaseSync,
  repo: string,
  row: TaskRow,
  coldCache?: Map<number, ColdCacheEntry>,
): Task {
  const n = Number(row.number);
  const stmts = getHydrateStatements(db);
  const compact = JSON.parse(String(row.state_json)) as Partial<Task>;
  const task = {
    ...compact,
    revision: Number(row.revision),
    version: Number(row.version),
    status: String(row.status) as Task["status"],
    phase: String(row.phase) as Task["phase"],
    branch: String(row.branch),
    base: row.base ?? undefined,
    head: row.head ?? undefined,
    tokens: Number(row.tokens),
    unknownUsage: Number(row.unknown_usage),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  } as Task;

  let specHash: string | undefined;
  if (row.has_spec && task.version > 0) {
    const specRow = stmts.spec.get(repo, n, task.version);
    if (specRow) {
      const specJson = String(specRow.spec_json);
      specHash = task.version + ":" + digestText(specJson);
      task.spec = JSON.parse(specJson) as NonNullable<Task["spec"]>;
    }
  }

  const runsCache = new Map<string, string>();
  const runRows = stmts.runs.all(repo, n);
  if (runRows.length) {
    task.agentRuns = runRows.map((r) => {
      const json = String(r.summary_json);
      const parsed = JSON.parse(json) as AgentRun;
      runsCache.set(parsed.dir, digestText(json));
      return parsed;
    });
  }

  const artsCache = new Map<string, string>();
  const artRows = stmts.arts.all(repo, n);
  for (const art of artRows) {
    const kind = String(art.kind) as ArtifactKind;
    const json = String(art.summary_json);
    artsCache.set(kind, digestText(json));
    const value = JSON.parse(json);
    if (kind === "checks") task.checks = value;
    else if (kind === "review") task.review = value;
    else if (kind === "verification") task.verification = value;
    else if (kind === "maintenance") task.maintenance = value;
    else if (kind === "proposal") task.proposal = value;
    else if (kind === "ci") task.ci = value;
    else if (kind === "feedback") task.feedback = value;
    else if (kind === "worker") task.worker = value;
    else if (kind === "mcpRuns") task.mcpRuns = value;
    else if (kind === "attempts") task.attempts = value;
  }

  setColdCache(coldCache, n, { revision: task.revision, specHash, runs: runsCache, arts: artsCache });
  task.state = deriveTaskState(task);
  return task;
}

function compactStateJson(t: Task) {
  const {
    spec: _spec,
    agentRuns: _runs,
    checks: _checks,
    review: _review,
    verification: _verify,
    maintenance: _maint,
    proposal: _prop,
    ci: _ci,
    feedback: _fb,
    worker: _worker,
    mcpRuns: _mcpRuns,
    attempts: _attempts,
    ...hot
  } = t;
  return JSON.stringify(hot);
}

export type { Ledger };
class Ledger {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly coldCache = new Map<number, ColdCacheEntry>();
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
      if (version !== 0 && version !== SCHEMA_VERSION)
        throw problem("本地数据库 Schema 版本不兼容，需要 v" + SCHEMA_VERSION + "（当前 v" + version + "）");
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
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        state_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        intent_mode TEXT,
        version INTEGER NOT NULL,
        base TEXT,
        head TEXT,
        branch TEXT NOT NULL,
        pull_number INTEGER,
        pull_state TEXT,
        pull_base TEXT,
        has_spec INTEGER NOT NULL DEFAULT 0,
        has_confirmed INTEGER NOT NULL DEFAULT 0,
        has_pending INTEGER NOT NULL DEFAULT 0,
        has_feedback INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        unknown_usage INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        state_json TEXT NOT NULL CHECK(json_valid(state_json)),
        PRIMARY KEY(repo, number)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tasks_state_idx ON tasks(repo, status, intent_mode, number);
      CREATE INDEX IF NOT EXISTS tasks_pending_idx ON tasks(repo, number) WHERE status <> 'done';
      CREATE INDEX IF NOT EXISTS tasks_queued_idx ON tasks(repo, number) WHERE status = 'queued';
      CREATE INDEX IF NOT EXISTS tasks_tracked_pulls_idx ON tasks(repo, number)
        WHERE status <> 'done' AND (pull_number IS NOT NULL OR phase = 'publish');
      CREATE INDEX IF NOT EXISTS tasks_manual_deps_idx ON tasks(repo, number)
        WHERE status <> 'done' AND has_confirmed = 1;
      CREATE INDEX IF NOT EXISTS tasks_merged_idx ON tasks(repo, pull_base, number)
        WHERE status = 'done' AND pull_state = 'merged';
      CREATE TABLE IF NOT EXISTS task_specs(
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        version INTEGER NOT NULL,
        spec_json TEXT NOT NULL CHECK(json_valid(spec_json)),
        PRIMARY KEY(repo, number, version),
        FOREIGN KEY(repo, number) REFERENCES tasks(repo, number)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS task_runs(
        id INTEGER PRIMARY KEY,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        stage TEXT NOT NULL,
        version INTEGER NOT NULL,
        repair INTEGER NOT NULL,
        run_key TEXT NOT NULL,
        dir TEXT NOT NULL,
        driver TEXT NOT NULL,
        model TEXT,
        summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
        UNIQUE(repo, number, dir),
        FOREIGN KEY(repo, number) REFERENCES tasks(repo, number)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_runs_task_idx ON task_runs(repo, number, id);
      CREATE TABLE IF NOT EXISTS task_artifacts(
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        base TEXT,
        head TEXT,
        summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
        PRIMARY KEY(repo, number, kind),
        FOREIGN KEY(repo, number) REFERENCES tasks(repo, number)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
        at TEXT NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        detail TEXT NOT NULL, FOREIGN KEY(repo, number) REFERENCES tasks(repo, number)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS repo_events ON events(repo,id);
      CREATE INDEX IF NOT EXISTS task_events ON events(repo,number,id);
      ${coordinationSchema}
      CREATE TABLE IF NOT EXISTS leases(
        repo TEXT NOT NULL, number INTEGER NOT NULL, token TEXT NOT NULL, owner INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('observe','worker')),
        stamp TEXT NOT NULL, child INTEGER NOT NULL DEFAULT 0, child_stamp TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(repo,number), FOREIGN KEY(repo,number) REFERENCES tasks(repo,number)
      ) STRICT;
      PRAGMA user_version=${SCHEMA_VERSION};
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
  // Hot-column projection: zero cold-table or blob reads for archived metrics.
  trials(): TrialSource[] {
    return this.statement(
      `SELECT number, revision, tokens, unknown_usage, created_at, state_json
      FROM tasks WHERE repo=? AND status='done' ORDER BY number`,
    )
      .all(this.repo)
      .map((row) => {
        const compact = JSON.parse(String(row.state_json)) as Partial<Task>;
        return {
          issue: { number: Number(row.number), title: compact.issue?.title ?? "" },
          pull: compact.pull ? { url: compact.pull.url } : undefined,
          status: "done" as const,
          revision: Number(row.revision),
          createdAt: String(row.created_at),
          mergedAt: compact.mergedAt,
          mergeWarning: compact.mergeWarning,
          trial: compact.trial,
          tokens: Number(row.tokens),
          unknownUsage: Number(row.unknown_usage),
        };
      });
  }
  queued(planOnly = false) {
    if (this.coordination.suspended()) return new Set<number>();
    const rows = this.statement(
      "SELECT number FROM tasks WHERE repo=? AND status='queued'" +
        (autonomous(this.project)
          ? " AND intent_mode='until-ready'"
          : " AND coalesce(intent_mode,'until-ready')='until-ready'") +
        (planOnly ? " AND phase IN ('assess','reframe','sharpen')" : "") +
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
  // Indexed hot-column queries only — never deserialize cold task artifacts here.
  knownDependencies(base: string) {
    const tracked = this.statement(
      `SELECT number, branch, pull_number AS pr FROM tasks WHERE repo=? AND status <> 'done'
      AND (pull_number IS NOT NULL OR phase='publish')`,
    ).all(this.repo);
    const unpublished =
      this.project.forge !== "local"
        ? this.statement(
            `SELECT number, created_at AS started FROM tasks WHERE repo=?
      AND status <> 'done' AND pull_number IS NULL`,
          ).all(this.repo)
        : [];
    const confirmed = this.statement(
      `SELECT number, json_extract(state_json,'$.confirmed') AS refs FROM tasks WHERE repo=?
      AND status <> 'done' AND has_confirmed = 1`,
    ).all(this.repo);
    const merged = this.statement(
      `SELECT number FROM tasks WHERE repo=? AND status='done'
      AND pull_state='merged' AND pull_base=?`,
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
    const rows = this.statement(
      activeOnly
        ? "SELECT * FROM tasks WHERE repo=? AND status <> 'done' ORDER BY number"
        : "SELECT * FROM tasks WHERE repo=? ORDER BY number",
    ).all(this.repo) as unknown as TaskRow[];
    return rows.map((row) => hydrateTaskRow(this.db, this.repo, row, this.coldCache));
  }
  get(n: number, expectedRevision?: string): Task | undefined {
    const row = this.statement("SELECT * FROM tasks WHERE repo=? AND number=?").get(
      this.repo,
      n,
    ) as unknown as TaskRow | undefined;
    const task = row ? hydrateTaskRow(this.db, this.repo, row, this.coldCache) : undefined;
    if (expectedRevision !== undefined && task?.revision !== Number(expectedRevision))
      throw problem("任务记录已变更，请执行 ronde show " + n + " 或重新生成报告");
    return task;
  }
  brief(n: number, version: number) {
    const row = this.statement(
      "SELECT spec_json FROM task_specs WHERE repo=? AND number=? AND version=?",
    ).get(this.repo, n, version);
    if (!row) throw problem("没有对应的任务说明版本");
    return JSON.parse(String(row.spec_json)) as NonNullable<Task["spec"]>;
  }
  private persistCold(t: Task, previousRevision?: number) {
    const n = t.issue.number;
    const prior =
      previousRevision !== undefined && this.coldCache.get(n)?.revision === previousRevision
        ? this.coldCache.get(n)
        : undefined;
    let specHash: string | undefined;
    if (t.spec) {
      const specJson = JSON.stringify(t.spec);
      specHash = t.version + ":" + digestText(specJson);
      if (prior?.specHash !== specHash) {
        this.statement(
          "INSERT OR REPLACE INTO task_specs(repo,number,version,spec_json) VALUES(?,?,?,?)",
        ).run(this.repo, n, t.version, specJson);
      }
    }
    const nextRuns = new Map<string, string>();
    if (t.agentRuns?.length) {
      const insertRun = this.statement(
        `INSERT INTO task_runs(repo,number,stage,version,repair,run_key,dir,driver,model,summary_json)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(repo,number,dir) DO UPDATE SET
           summary_json=excluded.summary_json,
           run_key=excluded.run_key`,
      );
      for (const run of t.agentRuns) {
        const json = JSON.stringify(run);
        const hash = digestText(json);
        nextRuns.set(run.dir, hash);
        if (prior?.runs.get(run.dir) !== hash) {
          insertRun.run(
            this.repo,
            n,
            run.stage,
            run.version,
            run.repair,
            run.key,
            run.dir,
            run.agent.driver,
            run.agent.model ?? null,
            json,
          );
        }
      }
    }
    const nextArts = new Map<string, string>();
    const upsertArt = this.statement(
      `INSERT INTO task_artifacts(repo,number,kind,version,base,head,summary_json)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(repo,number,kind) DO UPDATE SET
         version=excluded.version, base=excluded.base, head=excluded.head,
         summary_json=excluded.summary_json`,
    );
    const deleteArt = this.statement(
      "DELETE FROM task_artifacts WHERE repo=? AND number=? AND kind=?",
    );
    for (const kind of ARTIFACT_KINDS) {
      const value = t[kind];
      if (value === undefined) {
        if (!prior || prior.arts.has(kind)) deleteArt.run(this.repo, n, kind);
        continue;
      }
      const json = JSON.stringify(value);
      const hash = digestText(json);
      nextArts.set(kind, hash);
      if (prior?.arts.get(kind) !== hash) {
        const bound = value as { version?: number; base?: string; head?: string };
        upsertArt.run(
          this.repo,
          n,
          kind,
          bound.version ?? t.version,
          bound.base ?? t.base ?? null,
          bound.head ?? t.head ?? null,
          json,
        );
      }
    }
    setColdCache(this.coldCache, n, { revision: t.revision, specHash, runs: nextRuns, arts: nextArts });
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
      const pendingRow = this.statement(
        "SELECT has_pending, json_extract(state_json,'$.pending.dir') AS dir FROM tasks WHERE repo=? AND number=?",
      ).get(this.repo, Number(row.number));
      const pendingDir =
        pendingRow?.has_pending && pendingRow.dir ? String(pendingRow.dir) : undefined;
      if (
        ownerAlive ||
        alive(Number(row.child), String(row.child_stamp)) ||
        orphanAlive(pendingDir)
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
  private projectView(t: Task, lease?: Lease): TaskView {
    const running = lease?.kind === "worker";
    const view: TaskView = { ...t, running };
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
  projectQueue<T>(project: (t: TaskView) => T, prior?: Projection<T>) {
    return this.transaction(() => {
      const health = this.health();
      const event = this.latestEvent();
      const live = this.active();
      const workers = JSON.stringify(
        [...live].map(([id, lease]) => [id, lease.kind, lease.ownerAlive]),
      );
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
  observe(n: number, expectedRevision: number) {
    return this.transaction(() => {
      if (this.active(n).has(n)) return;
      const row = this.statement("SELECT revision, status FROM tasks WHERE repo=? AND number=?").get(
        this.repo,
        n,
      );
      if (!row || Number(row.revision) !== expectedRevision || row.status === "done") return;
      const task = this.get(n);
      return task ? this.lock(task, "observe") : undefined;
    });
  }
  claimNext(
    queue: Set<number>,
    planOnly: boolean,
    expectedRevision?: number,
    reserved?: ReadonlySet<number>,
  ) {
    const claimed = this.transaction(() => {
      // BEGIN IMMEDIATE keeps this decision stable throughout the claim.
      if (expectedRevision === undefined && this.coordination.suspended()) return;
      const active = this.active();
      if (expectedRevision !== undefined) {
        for (const n of queue) {
          const rev = this.statement("SELECT revision FROM tasks WHERE repo=? AND number=?").get(
            this.repo,
            n,
          )?.revision;
          if (active.has(n) || Number(rev) !== expectedRevision)
            throw problem("任务已被其他进程领取或修改，请刷新后再启动");
        }
      }
      const activeWorkers = [...active.entries()]
        .filter(([, lease]) => lease.kind === "worker")
        .map(([id]) => id);
      if (activeWorkers.length >= this.project.maxWorkers) return;

      // Read only compact hot columns for queue filtering (zero N+1 cold hydration).
      const eligibleIds = [...queue].filter((n) => !active.has(n) && !reserved?.has(n));
      const allIds = [...new Set([...activeWorkers, ...eligibleIds])];
      const hotRows = new Map<
        number,
        {
          status: string;
          phase: string;
          version: number;
          has_spec: number;
          compact: Partial<Task>;
        }
      >();
      if (allIds.length) {
        const idsJson = JSON.stringify(allIds);
        for (const r of this.statement(
          `SELECT number, status, phase, version, has_spec, state_json
           FROM tasks WHERE repo=? AND number IN (SELECT value FROM json_each(?))`,
        ).all(this.repo, idsJson)) {
          hotRows.set(Number(r.number), {
            status: String(r.status),
            phase: String(r.phase),
            version: Number(r.version),
            has_spec: Number(r.has_spec),
            compact: JSON.parse(String(r.state_json)) as Partial<Task>,
          });
        }
      }
      const scopeByIssue = new Map<number, string[]>();
      const checkConflicts =
        activeWorkers.length > 0 && expectedRevision === undefined && !planOnly;
      if (checkConflicts) {
        const idsJson = JSON.stringify(allIds);
        for (const r of this.statement(
          `SELECT s.number, json_extract(s.spec_json,'$.scope') AS scope
           FROM task_specs s
           JOIN tasks t ON t.repo=s.repo AND t.number=s.number AND t.version=s.version
           WHERE s.repo=? AND t.has_spec=1 AND s.number IN (SELECT value FROM json_each(?))`,
        ).all(this.repo, idsJson)) {
          if (r.scope) scopeByIssue.set(Number(r.number), JSON.parse(String(r.scope)) as string[]);
        }
      }
      const runningScopes: (readonly string[])[] = [];
      for (const activeId of activeWorkers) {
        const scope = scopeByIssue.get(activeId);
        if (scope?.length) runningScopes.push(scope);
      }

      const eligibleCandidates: { number: number; scope?: readonly string[] }[] = [];
      for (const n of queue) {
        if (active.has(n) || reserved?.has(n)) continue;
        const row = hotRows.get(n);
        if (
          !row ||
          (row.status !== "queued" && (row.status !== "incomplete" || !autonomous(this.project))) ||
          !row.compact.policy ||
          !row.compact.issue ||
          !eligible(this.project, row.compact.issue)
        ) {
          queue.delete(n);
          continue;
        }
        if (planOnly && !["assess", "reframe", "sharpen"].includes(row.phase)) {
          queue.delete(n);
          continue;
        }
        if (
          (autonomous(this.project) || row.compact.intent) &&
          row.compact.intent?.mode !== "until-ready" &&
          !(
            planOnly &&
            expectedRevision !== undefined &&
            row.compact.intent?.mode !== "paused" &&
            row.compact.intent?.mode !== "terminated"
          )
        ) {
          queue.delete(n);
          continue;
        }
        eligibleCandidates.push({ number: n, scope: scopeByIssue.get(n) });
      }
      const conflicts = checkConflicts ? this.coordination.conflictingPairs() : [];
      const { pick, deferred } =
        !runningScopes.length && !conflicts.length
          ? { pick: eligibleCandidates[0]?.number, deferred: new Map<number, string[]>() }
          : selectNonConflicting(eligibleCandidates, runningScopes, {
              activeIds: activeWorkers,
              conflictingPairs: conflicts,
            });
      for (const [deferredId, overlaps] of deferred) {
        const row = hotRows.get(deferredId);
        if (row?.status === "queued" && !(row.compact.message ?? "").startsWith("因文件冲突避让排队")) {
          const dt = this.get(deferredId);
          if (dt) {
            dt.message = "因文件冲突避让排队 · " + overlaps.join("、");
            this.write(dt, dt.message, false);
          }
        }
      }
      for (const pickId of pick !== undefined ? [pick] : []) {
        queue.delete(pickId);
        const task = this.get(pickId);
        if (!task) continue;
        if (task.pending && this.project.coordinator) {
          const trigger = this.statement(
            "SELECT max(id) AS id FROM events WHERE repo=? AND number=?",
          ).get(this.repo, pickId);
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
      const rev = this.statement("SELECT revision FROM tasks WHERE repo=? AND number=?").get(
        this.repo,
        n,
      )?.revision;
      if (
        this.active(n).get(n)?.token !== this.owned.get(n)?.token ||
        Number(rev) !== t.revision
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
    const pendingRow = this.statement(
      "SELECT has_pending, json_extract(state_json,'$.pending.dir') AS dir FROM tasks WHERE repo=? AND number=?",
    ).get(this.repo, n);
    const pendingDir =
      pendingRow?.has_pending && pendingRow.dir ? String(pendingRow.dir) : undefined;
    if (orphanAlive(pendingDir)) {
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
      const exists = this.statement("SELECT 1 FROM tasks WHERE repo=? AND number=?").get(
        this.repo,
        issue.number,
      );
      if (exists) return false;
      const task = newTask(this.project, issue, mcp);
      if (autonomous(this.project)) setIntent(task, authorizeRun ? "until-ready" : "intake");
      if (execution) setExecution(this.project, task, execution);
      task.state = deriveTaskState(task);
      this.statement(
        `INSERT INTO tasks(
          repo,number,revision,state_kind,status,phase,intent_mode,version,base,head,
          branch,pull_number,pull_state,pull_base,has_spec,has_confirmed,has_pending,has_feedback,
          tokens,unknown_usage,created_at,updated_at,state_json
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        this.repo,
        issue.number,
        0,
        task.state.kind,
        task.status,
        task.phase,
        task.intent?.mode ?? null,
        task.version,
        task.base ?? null,
        task.head ?? null,
        task.branch,
        task.pull?.number ?? null,
        task.pull?.state ?? null,
        task.pull?.base ?? null,
        task.spec ? 1 : 0,
        task.confirmed.length ? 1 : 0,
        task.pending ? 1 : 0,
        task.feedback ? 1 : 0,
        task.tokens,
        task.unknownUsage,
        task.createdAt,
        task.updatedAt,
        compactStateJson(task),
      );
      this.persistCold(task);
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
    });
  }
  activeWorkerCount() {
    return [...this.active().values()].filter((v) => v.kind === "worker").length;
  }
  private write(t: Task, detail: string, fault?: Fault | false): number {
    t.updatedAt = new Date().toISOString();
    t.state = deriveTaskState(t);
    const previous = t.revision;
    const revision = previous + 1;
    const next = { ...t, revision };
    const result = this.statement(
      `UPDATE tasks SET
        revision=?, state_kind=?, status=?, phase=?, intent_mode=?, version=?,
        base=?, head=?, branch=?, pull_number=?, pull_state=?, pull_base=?,
        has_spec=?, has_confirmed=?, has_pending=?, has_feedback=?, tokens=?, unknown_usage=?,
        updated_at=?, state_json=?
       WHERE repo=? AND number=? AND revision=?`,
    ).run(
      revision,
      next.state!.kind,
      next.status,
      next.phase,
      next.intent?.mode ?? null,
      next.version,
      next.base ?? null,
      next.head ?? null,
      next.branch,
      next.pull?.number ?? null,
      next.pull?.state ?? null,
      next.pull?.base ?? null,
      next.spec ? 1 : 0,
      next.confirmed.length ? 1 : 0,
      next.pending ? 1 : 0,
      next.feedback ? 1 : 0,
      next.tokens,
      next.unknownUsage,
      next.updatedAt,
      compactStateJson(next),
      this.repo,
      t.issue.number,
      previous,
    );
    if (result.changes !== 1) throw problem("任务已被其他进程修改");
    this.persistCold(next, previous);
    const event = this.event(next, detail);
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
    const mode = this.statement("SELECT intent_mode FROM tasks WHERE repo=? AND number=?").get(
      this.repo,
      t.issue.number,
    )?.intent_mode;
    return mode === "paused" || mode === "terminated";
  }
  uncheckedEvidence(id?: number) {
    return this.transaction(() => this.coordination.uncheckedUnknown(id));
  }
  recordEvidenceProbe(
    number: number,
    trigger: number,
    probe: NonNullable<Coordination["probe"]>,
    reason: string,
  ) {
    this.transaction(() => this.coordination.recordProbe(number, trigger, probe, reason));
  }
  patrol() {
    if (!this.project.coordinator) return;
    this.transaction(() => {
      this.coordination.checkQueue();
      const live = this.active();
      const pending = this.statement(
        `SELECT number,
        (SELECT max(id) FROM events e WHERE e.repo=t.repo AND e.number=t.number) AS trigger
        FROM tasks t WHERE repo=? AND status='queued' AND has_pending=1`,
      ).all(this.repo);
      for (const row of pending) {
        const n = Number(row.number);
        const lease = live.get(n);
        if (lease?.kind === "observe") continue;
        const task = this.get(n);
        if (task) this.coordination.patrol(task, Number(row.trigger), !!lease);
      }
    });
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
      if (holder && (autonomous(this.project) || t.intent)) {
        const latest = this.statement(
          "SELECT revision, intent_mode, json_extract(state_json,'$.intent') AS intent FROM tasks WHERE repo=? AND number=?",
        ).get(this.repo, t.issue.number);
        if (latest?.intent_mode === "paused" && Number(latest.revision) === t.revision + 1) {
          t.intent = JSON.parse(String(latest.intent));
          t.revision = Number(latest.revision);
        }
      }
      const prevIntent = this.statement("SELECT intent_mode FROM tasks WHERE repo=? AND number=?").get(
        this.repo,
        t.issue.number,
      )?.intent_mode;
      const terminated = t.intent?.mode === "terminated" && prevIntent !== "terminated";
      const event = this.write(t, detail, fault);
      if (intervention || terminated) this.human(t.issue.number, event);
    });
    if (this.owned.get(t.issue.number)?.worker) Queue.offerUnsafe(this.workerChanges, undefined);
  }
}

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
