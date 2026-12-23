import { createConnection, createServer, type Server, type Socket } from "node:net";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestText } from "./files.ts";
import { alive, birth } from "./pids.ts";
import { problem } from "./errors.ts";
import type { ExecutionChange } from "./execution.ts";
import type { TaskStart } from "./model.ts";

export type DaemonCommand =
  | { kind: "pause"; issue: number; revision?: string }
  | { kind: "sync"; start?: TaskStart }
  | { kind: "run"; planOnly: boolean; start?: TaskStart }
  | { kind: "retry"; issue: number; addedMinutes?: number; revision?: string }
  | {
      kind: "choose";
      issue: number;
      index: number;
      version?: string;
      addedMinutes?: number;
      revision?: string;
    }
  | {
      kind: "answer";
      issue: number;
      answers: string[];
      version?: string;
      question?: string;
      addedMinutes?: number;
      revision?: string;
    }
  | {
      kind: "revise";
      issue: number;
      reason: string;
      version?: string;
      addedMinutes?: number;
      revision?: string;
    }
  | {
      kind: "depend";
      issue: number;
      on: number;
      remove: boolean;
      version?: string;
      addedMinutes?: number;
      revision?: string;
    }
  | {
      kind: "approve" | "reject";
      issue: number;
      token: string;
      reason?: string;
      addedMinutes?: number;
      revision?: string;
    }
  | {
      kind: "record";
      issue: number;
      options: {
        revision?: string;
        minutes?: string;
        baseline?: string;
        regression?: string;
        note?: string;
      };
      addedMinutes?: number;
    }
  | { kind: "agent"; issue: number; change: ExecutionChange; revision?: string }
  | {
      kind: "mcp";
      issue: number;
      value?: string;
      request?: import("./mcp-policy.ts").McpRequest;
      revision?: string;
    }
  | {
      kind: "global";
      action: "sync" | "run" | "plan";
      planOnly: boolean;
      json?: boolean;
      report?: boolean;
      active?: boolean;
    };

export type DaemonRequest =
  | { op: "ping" }
  | { op: "status" }
  | { op: "pause"; issue: number; revision?: string }
  | { op: "command"; command: DaemonCommand }
  | { op: "stop" };

export type DaemonResponse =
  | {
      ok: true;
      pid: number;
      active: number;
      limit: number;
      startedAt: string;
      heartbeatAt: string;
    }
  | { ok: true; stopped: true }
  | { ok: true; paused: number }
  | { ok: true; result?: unknown }
  | { ok: false; error: string };

export type DaemonPaths = {
  lockPath: string;
  socketPath: string;
};

export function daemonPaths(dataDir: string): DaemonPaths {
  const lockPath = join(dataDir, "daemon.lock");
  const local = join(dataDir, "daemon.sock");
  // Unix domain socket paths are capped around 104-108 bytes on macOS/Linux.
  const socketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\ronde-" + digestText(dataDir).slice(0, 24)
      : Buffer.byteLength(local) <= 92
        ? local
        : join(tmpdir(), "ronde-" + digestText(dataDir).slice(0, 24) + ".sock");
  return { lockPath, socketPath };
}

function readLock(lockPath: string): { pid: number; stamp: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown; stamp?: unknown };
    return typeof parsed.pid === "number" && parsed.pid > 0
      ? { pid: parsed.pid, stamp: typeof parsed.stamp === "string" ? parsed.stamp : "" }
      : undefined;
  } catch {
    return undefined;
  }
}

export function acquireDaemonLock(lockPath: string, socketPath: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            stamp: birth(process.pid),
            socketPath,
            startedAt: new Date().toISOString(),
          }) + "\n",
        );
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (readLock(lockPath)?.pid === process.pid) unlinkSync(lockPath);
        } catch {
          /* already removed */
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const existing = readLock(lockPath);
      if (existing && alive(existing.pid, existing.stamp)) {
        throw problem("已有运行中的 Ronde Daemon（PID " + existing.pid + "）");
      }
      // Recover a stale lock left behind by a crashed process.
      try {
        unlinkSync(lockPath);
      } catch {
        /* raced another starter */
      }
      if (process.platform !== "win32" && existsSync(socketPath)) {
        try {
          unlinkSync(socketPath);
        } catch {
          /* already cleaned */
        }
      }
    }
  }
  throw problem("无法获取 Daemon 单写入锁 " + lockPath);
}

export type DaemonHandlers = {
  active: () => number;
  limit: () => number;
  pause?: (issue: number, revision?: string) => void;
  command?: (command: DaemonCommand) => Promise<unknown>;
  stop: () => void;
};

export type DaemonHandle = {
  paths: DaemonPaths;
  touch: () => void;
  close: () => Promise<void>;
};

export async function startDaemon(
  dataDir: string,
  handlers: DaemonHandlers,
): Promise<DaemonHandle> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const paths = daemonPaths(dataDir);
  const releaseLock = acquireDaemonLock(paths.lockPath, paths.socketPath);
  const startedAt = new Date().toISOString();
  let heartbeatAt = startedAt;
  if (process.platform !== "win32" && existsSync(paths.socketPath)) {
    try {
      unlinkSync(paths.socketPath);
    } catch {
      /* ignore stale socket race */
    }
  }
  const server: Server = createServer((socket: Socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const reply = (value: DaemonResponse) => {
        if (!socket.destroyed) socket.end(JSON.stringify(value) + "\n");
      };
      try {
        const req = JSON.parse(line) as DaemonRequest;
        if (req.op === "ping" || req.op === "status") {
          reply({
            ok: true,
            pid: process.pid,
            active: handlers.active(),
            limit: handlers.limit(),
            startedAt,
            heartbeatAt,
          });
        } else if (req.op === "pause") {
          if (handlers.command) {
            void handlers
              .command({ kind: "pause", issue: req.issue, revision: req.revision })
              .then(() => reply({ ok: true, paused: req.issue }))
              .catch((error) =>
                reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
              );
            return;
          }
          if (!handlers.pause) return reply({ ok: false, error: "当前 Daemon 不支持单任务暂停" });
          handlers.pause(req.issue, req.revision);
          reply({ ok: true, paused: req.issue });
        } else if (req.op === "command") {
          if (!handlers.command) return reply({ ok: false, error: "当前 Daemon 不支持命令路由" });
          void handlers
            .command(req.command)
            .then((result) => reply({ ok: true, ...(result === undefined ? {} : { result }) }))
            .catch((error) =>
              reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
            );
          return;
        } else if (req.op === "stop") {
          reply({ ok: true, stopped: true });
          handlers.stop();
        } else {
          reply({ ok: false, error: "未知的 Daemon 指令" });
        }
      } catch (error) {
        reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
    socket.on("error", () => {
      /* client disconnected */
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  }).catch((error) => {
    releaseLock();
    throw error;
  });

  let closed = false;
  return {
    paths,
    touch() {
      heartbeatAt = new Date().toISOString();
    },
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32" && existsSync(paths.socketPath)) {
        try {
          unlinkSync(paths.socketPath);
        } catch {
          /* ignore */
        }
      }
      releaseLock();
    },
  };
}

export function daemonAvailable(dataDir: string) {
  const { socketPath } = daemonPaths(dataDir);
  return process.platform === "win32" || existsSync(socketPath);
}

export function sendDaemon(
  dataDir: string,
  request: DaemonRequest,
  timeoutMs = 3000,
): Promise<DaemonResponse | undefined> {
  const { socketPath } = daemonPaths(dataDir);
  if (process.platform !== "win32" && !existsSync(socketPath)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const done = (value: DaemonResponse | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => done(undefined), timeoutMs) : undefined;
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      try {
        done(JSON.parse(buffer.slice(0, nl)) as DaemonResponse);
      } catch {
        done(undefined);
      }
    });
    socket.on("error", () => done(undefined));
    socket.on("close", () => done(undefined));
  });
}
