import { existsSync, mkdirSync, realpathSync, statSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Schema as S } from "effect";
import { load, locate, type Project } from "./config.ts";
import { problem } from "./errors.ts";
import { digest, readText, writeJson } from "./files.ts";
import { repositoryKey } from "./hosting.ts";

const name = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const path = S.String.check(S.isPattern(/^[^\0\r\n]+$/));
const schema = S.Struct({
  version: S.Literal(1),
  repositories: S.Array(
    S.Struct({
      id: S.String.check(S.isPattern(name)),
      root: path,
      config: S.optionalKey(path),
    }),
  ),
});
export type Registration = (typeof schema.Type)["repositories"][number];
export type Repository =
  | { id: string; project: Project; error?: undefined }
  | { id: string; project?: undefined; error: string };

export function registryPath(file?: string) {
  return resolve(
    file ??
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ronde", "repositories.json"),
  );
}

export function registrations(file: string): Registration[] {
  if (!existsSync(file)) return [];
  let records;
  try {
    records = S.decodeUnknownSync(schema)(JSON.parse(readText(file)), {
      onExcessProperty: "error",
    }).repositories;
  } catch {
    throw problem("仓库注册表无效，请核对 " + file);
  }
  if (new Set(records.map((r) => r.id)).size !== records.length)
    throw problem("注册表中的仓库 ID 重复");
  return records.map((r) => ({
    id: r.id,
    root: resolve(dirname(file), r.root),
    ...(r.config ? { config: resolve(dirname(file), r.config) } : {}),
  }));
}

// Resolve symlinks even when the ledger or worktree directory does not exist yet.
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (path === parent) throw problem("无法解析仓库路径");
  return join(canonical(parent), basename(path));
}
// Resolve each Git directory and worktree root once per registry snapshot.
// A bad entry must not reserve an otherwise usable path.
export function repositories(records: Registration[]) {
  const ledgers = new Set<string>();
  const worktrees = new Set<string>();
  const hosts = new Set<string>();
  function connect(r: Registration) {
    const location = locate(r.root, r.config);
    if (realpathSync(r.root) !== realpathSync(location.root))
      throw problem("登记目录已经不是原仓库的根目录");
    const p = load(location);
    const ledger = canonical(p.data);
    const trees = canonical(p.trees);
    const host = p.forge === "local" ? undefined : p.forge + "/" + repositoryKey(p);
    if (ledgers.has(ledger)) throw problem("该 Git 仓库已经登记，共用目录的 Worktree 不能重复接入");
    if (worktrees.has(trees)) throw problem("多个仓库不能共用一个 Worktree 目录");
    if (host && hosts.has(host)) throw problem("同一个远端仓库已经登记，请避免从不同克隆重复派发");
    ledgers.add(ledger);
    worktrees.add(trees);
    if (host) hosts.add(host);
    return p;
  }
  const entries = records.map((r): Repository => {
    try {
      return { id: r.id, project: connect(r) };
    } catch {
      // Avoid reflecting command output or invalid policy source into the web page.
      return { id: r.id, error: "无法接入，请核对目录、配置和重复登记。" };
    }
  });
  return { entries, connect };
}

export function trustedDirectory(directory: string) {
  try {
    const path = realpathSync(directory);
    if (statSync(path).isDirectory()) return path;
  } catch {}
  throw problem("无法读取 --discover 指定的可信父目录");
}

// Enumerate only ordinary, initialized clones directly beneath a directory
// chosen at startup. Only validate the local configuration during discovery.
function candidate(root: string) {
  const data = join(root, ".git", "ronde");
  const configPath = join(data, "config.json");
  const stat = statSync(root, { bigint: true });
  if (
    realpathSync(configPath) !== configPath ||
    !statSync(configPath).isFile() ||
    existsSync(join(root, ".git", "commondir"))
  )
    throw problem("该目录不是可直接接入的克隆");
  const token = digest([root, String(stat.dev), String(stat.ino), readText(configPath)]);
  const project = load({ root, data, configPath });
  return {
    root,
    token,
    folder: basename(root),
    repo: project.repo,
    base: project.base,
    forge: project.forge,
  };
}
export function candidates(directory: string, records: Registration[]) {
  const existing = new Set(records.map((r) => r.root));
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((dir) => {
      const root = join(directory, dir.name);
      if (
        !dir.isDirectory() ||
        existing.has(root) ||
        !existsSync(join(root, ".git", "ronde", "config.json"))
      )
        return [];
      try {
        return [candidate(root)];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

export function register(
  file: string,
  operation: string,
  id: string | undefined,
  cwd: string,
  config?: string,
  selection?: { registry: string; candidate?: string },
) {
  if (operation === "list") return { file, repositories: registrations(file) };
  if (!id || !name.test(id))
    throw problem("仓库 ID 请使用 1 到 63 位字母、数字、短横线或下划线，首位为字母或数字");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // SQLite's OS-backed lock is automatically released after SIGKILL.
  // The sidecar contains no data. Never unlink it while writers may wait.
  const lock = new DatabaseSync(file + ".lock", { timeout: 3000 });
  try {
    lock.exec("BEGIN IMMEDIATE");
    const entries = registrations(file);
    if (selection && selection.registry !== JSON.stringify(entries))
      throw problem("仓库清单已变更，请刷新后重新选择");
    const index = entries.findIndex((r) => r.id === id);
    if (operation === "remove") {
      if (index < 0) throw problem("没有登记仓库 " + id);
      entries.splice(index, 1);
    } else {
      if (index >= 0) throw problem("仓库 ID 已存在 " + id);
      const { root, configPath } = locate(cwd, config);
      const entry = { id, root: realpathSync(root), ...(config ? { config: configPath } : {}) };
      const project = repositories(entries).connect(entry);
      if (
        selection &&
        (project.configPath !== join(cwd, ".git", "ronde", "config.json") ||
          candidate(cwd).token !== selection.candidate)
      )
        throw problem("仓库或配置已变更，请重新选择");
      entries.push(entry);
    }
    const next = { version: 1, repositories: entries };
    S.decodeUnknownSync(schema)(next);
    writeJson(file, next);
    return { file, repositories: entries };
  } finally {
    lock.close();
  }
}
