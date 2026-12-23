import { randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { Schema as S } from "effect";
import type { Project } from "./config.ts";
import { problem } from "./errors.ts";
import {
  candidates,
  register,
  registrations,
  repositories,
  trustedDirectory,
  type Registration,
} from "./repositories.ts";
import { controller, parse } from "./ui-actions.ts";
import { queueReader } from "./ui-data.ts";
import { WorkerPool } from "./worker-pool.ts";
import { cliCommand, quote } from "./presentation.ts";

export function mount(project: Project, manage?: boolean, slots?: WorkerPool) {
  const operations = manage ? controller(project, slots) : undefined;
  const read = queueReader(project);
  let previous = "",
    etag = "";
  return {
    project,
    operations,
    key: manage ? randomUUID() : undefined,
    instance: randomUUID(),
    status() {
      const state = read();
      const job = operations?.current();
      const jobs = operations?.jobs();
      const signature = JSON.stringify([state.generation, state.health, state.coverage, job, jobs]);
      if (signature !== previous) {
        previous = signature;
        etag = '"' + randomUUID() + '"';
      }
      return { state, job, jobs, etag };
    },
  };
}

type Mount = ReturnType<typeof mount>;
const group = S.Union([
  S.Struct({
    action: S.Literals(["sync", "run", "watch", "plan", "doctor"]),
    repositories: S.NonEmptyArray(S.String),
  }),
  S.Struct({
    action: S.Literal("stop"),
    jobs: S.NonEmptyArray(S.Struct({ id: S.String, job: S.String })),
  }),
]);
const registration = S.Union([
  S.Struct({ action: S.Literal("add"), id: S.String, candidate: S.String }),
  S.Struct({ action: S.Literal("remove"), id: S.String }),
]);
type Row = ReturnType<Mount["status"]>["state"]["tasks"][number];
function compact(repository: string, t: Row) {
  const {
    id,
    title,
    state,
    status,
    label,
    stage,
    phase,
    step,
    revision,
    pull,
    mcp,
    running,
    tokens,
    missing,
    updated,
  } = t;
  return {
    repository,
    id,
    title,
    state,
    status,
    label,
    stage,
    phase,
    step,
    revision,
    pull,
    mcp,
    running,
    tokens,
    missing,
    updated,
  };
}
function counts(tasks: Pick<Row, "state" | "status" | "running" | "tokens" | "missing" | "mcp">[]) {
  const data = {
    tasks: tasks.length,
    running: 0,
    attention: 0,
    queued: 0,
    ready: 0,
    done: 0,
    tokens: 0,
    missing: 0,
    mcpConfigured: 0,
  };
  for (const t of tasks) {
    if (t.running) data.running++;
    if (t.mcp) data.mcpConfigured++;
    if (t.state === "attention") data.attention++;
    if (t.status === "queued" && !t.running) data.queued++;
    if (t.status === "ready") data.ready++;
    if (t.status === "done") data.done++;
    data.tokens += t.tokens;
    data.missing += t.missing;
  }
  return data;
}

export type Connection = {
  connection?: Mount;
  error?: string;
  report?: string;
  retire?: AbortController;
};

function statuses(mounts: Map<string, Connection>) {
  return [...mounts].map(([id, { connection, error, report }]) => {
    const p = connection?.project;
    const info = {
      id,
      repo: p?.repo,
      base: p?.base,
      forge: p?.forge,
      maxWorkers: p?.maxWorkers,
      job: connection?.operations?.repositoryJob(),
      taskJobs: connection?.operations?.taskCount(),
      error,
      report,
    };
    try {
      const snapshot = connection?.status();
      return { info, snapshot };
    } catch {
      info.error = p?.configChanged.aborted
        ? "配置已变更，请核对后重启服务。"
        : "无法读取本地任务库。";
      return { info, snapshot: undefined };
    }
  });
}

type Filter = { active?: boolean; attention?: boolean };
function aggregate(current: ReturnType<typeof statuses>, slots: WorkerPool, filter: Filter = {}) {
  const tasks: ReturnType<typeof compact>[] = [];
  const repositories = current.map(({ info, snapshot }) => {
    if (!snapshot) return info;
    const { state } = snapshot;
    const selected = filter.attention
      ? state.tasks.filter((t) => t.state === "attention")
      : filter.active
        ? state.tasks.filter((t) => t.status !== "done")
        : state.tasks;
    for (const t of selected) tasks.push(compact(info.id, t));
    return { ...info, health: state.health, warning: state.warning, counts: counts(selected) };
  });
  return {
    maxWorkers: slots.limit,
    active: slots.active,
    repositories,
    tasks,
    totals: counts(tasks),
  };
}
export function summary(mounts: Map<string, Connection>, slots: WorkerPool, filter?: Filter) {
  return aggregate(statuses(mounts), slots, filter);
}

// CLI watchers and the Web UI keep the same mount for unchanged entries.
// Retiring a mount cancels waiting permits and drains any active stage.
// Examples pass a fixed in-memory list. Never read or edit the user's registry.
export type Registry = string | Registration[];
export function connections(file: Registry, slots: WorkerPool, manage = false) {
  const mounts = new Map<string, Connection>();
  let signature = "";
  let generation = randomUUID();
  const close = (entry: Connection) => {
    entry.connection?.operations?.shutdown();
    entry.retire?.abort();
  };
  const shutdown = () => {
    for (const entry of mounts.values()) close(entry);
    mounts.clear();
    signature = "";
    generation = randomUUID();
  };
  const reload = () => {
    try {
      const records = typeof file === "string" ? registrations(file) : file;
      const next = JSON.stringify(records);
      if (signature === next) return;
      const current = new Map<string, Connection>();
      const added: Connection[] = [];
      for (const { id, project, error } of repositories(records).entries) {
        const old = mounts.get(id);
        const prior = old?.connection?.project;
        if (
          old &&
          project &&
          prior &&
          prior.root === project.root &&
          prior.configPath === project.configPath &&
          prior.data === project.data
        ) {
          current.set(id, old);
        } else {
          const entry = project ? { connection: mount(project, manage, slots) } : { error };
          current.set(id, entry);
          if (project) added.push(entry);
        }
      }
      for (const [id, entry] of mounts) if (current.get(id) !== entry) close(entry);
      mounts.clear();
      for (const [id, entry] of current) mounts.set(id, entry);
      signature = next;
      generation = randomUUID();
      return added;
    } catch (error) {
      // A malformed registry cannot authorize more background work.
      shutdown();
      throw error;
    }
  };
  return {
    mounts,
    reload,
    shutdown,
    get generation() {
      return generation;
    },
    get signature() {
      return signature;
    },
  };
}

// Paths are accepted only by the local registration command. Browser tabs
// select an immutable mount by ID, never a process-wide "current directory".
export function hub(file: Registry, manage: boolean, maxWorkers = 10, discover?: string) {
  const directory =
    typeof file === "string" && manage && discover ? trustedDirectory(discover) : undefined;
  const slots = new WorkerPool(maxWorkers);
  const instance = randomUUID();
  const registry = connections(file, slots, manage);
  const { mounts, reload } = registry;
  let previous = "",
    etag = "";
  reload();
  const changed = () => {
    try {
      reload();
    } catch {
      // A subsequent read reports the error until the registry is repaired.
    }
  };
  let watcher: FSWatcher | undefined;
  if (typeof file === "string") {
    const dir = dirname(file);
    const target = basename(file);
    if (existsSync(dir)) {
      watcher = watch(dir, { persistent: false }, (_event, filename) => {
        if (!filename || String(filename) === target) changed();
      });
      watcher.on("error", () => {
        /* next read will surface any registry issue */
      });
    }
  }
  return {
    instance,
    get key() {
      return manage ? registry.generation : undefined;
    },
    links() {
      return [...mounts].flatMap(([id, { connection }]) =>
        connection ? [{ id, repo: connection.project.repo }] : [],
      );
    },
    get(id: string) {
      changed();
      return mounts.get(id)?.connection;
    },
    discover() {
      if (!directory || typeof file !== "string") return;
      return {
        candidates: candidates(directory, registrations(file)).map(({ root, ...item }) => item),
      };
    },
    change(data: unknown, expected: string) {
      if (typeof file !== "string") throw problem("离线示例不能更改仓库清单");
      reload();
      if (!manage || expected !== registry.generation)
        throw problem("仓库清单已变更，请重新加载工作台。");
      const request = parse(registration, data);
      const selection = { registry: registry.signature };
      if (request.action === "add") {
        const chosen =
          directory &&
          candidates(directory, registrations(file)).find((r) => r.token === request.candidate);
        if (!chosen) throw problem("仓库未在接入范围内或配置已变化，请重新选择。");
        register(file, "add", request.id, chosen.root, undefined, {
          ...selection,
          candidate: chosen.token,
        });
      } else register(file, "remove", request.id, "", undefined, selection);
      reload();
      return { ok: true };
    },
    assertMounted(id: string, connection: Mount) {
      reload();
      if (mounts.get(id)?.connection !== connection)
        throw problem("仓库登记已变更，请重新加载工作台。");
    },
    shutdown() {
      watcher?.close();
      registry.shutdown();
    },
    snapshot(ifNoneMatch?: string) {
      reload();
      const current = statuses(mounts);
      const state = JSON.stringify([
        registry.generation,
        slots.active,
        current.map(({ info, snapshot }) => [info.error, snapshot?.etag, info.job]),
      ]);
      if (state !== previous) {
        previous = state;
        etag = '"' + randomUUID() + '"';
      }
      // Keep an unchanged poll proportional to the number of repositories.
      if (etag === ifNoneMatch) return { etag };
      return {
        etag,
        value: {
          instance,
          key: manage ? registry.generation : undefined,
          manage,
          discover: directory,
          ...aggregate(current, slots),
          example: typeof file !== "string",
          command:
            typeof file === "string" ? cliCommand() + " --registry " + quote(file) : cliCommand(),
        },
      };
    },
    launch(data: unknown, expected: string) {
      reload();
      if (!manage || expected !== registry.generation)
        throw problem("仓库清单已变更，请刷新后重新选择。");
      const request = parse(group, data);
      const selected =
        request.action === "stop"
          ? request.jobs.map(({ id, job }) => ({ id, body: { action: "stop", job } }))
          : request.repositories.map((id) => ({ id, body: { action: request.action } }));
      const seen = new Set<string>();
      const commands = selected.map(({ id, body }) => {
        const ops = mounts.get(id)?.connection?.operations;
        if (!ops || seen.has(id)) throw problem("仓库不存在、不可用或重复选择。");
        seen.add(id);
        if ("job" in body && ops.repositoryJob()?.id !== body.job)
          throw problem("该仓库调度已结束，请刷新后重试。");
        ops.check(body);
        return { id, ops, body };
      });
      return commands.map(({ id, ops, body }) => ({ id, job: ops.launch(body) }));
    },
  };
}
