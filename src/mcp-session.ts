import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { secretNames } from "./mcp-policy.ts";
import { lines, object, openTools, protocols } from "./mcp-transport.ts";
import { bridgeTools, isBridgeServer, type ToolServer } from "./tool-bridge.ts";

const relay = fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "./mcp-stdio.ts" : "./mcp-stdio.js", import.meta.url),
);
export type ClientConfig = Record<string, { command: string; args: string[] }>;
export type Call = {
  at: string;
  server: string;
  tool?: string;
  status: "ok" | "error" | "denied" | "interrupted";
};
export type SessionPolicy = {
  mode: "off" | "manual" | "auto";
  version: number;
  repair: number;
  authorized: readonly string[];
  authorization: string;
  userHash?: string;
  builtin?: readonly string[];
  servers: { name: string; tools: readonly string[] }[];
  hash: string;
};
export function session(home: string, cwd: string) {
  const controller = new AbortController();
  const { signal } = controller;
  const token = randomUUID();
  const clients: ClientConfig = Object.create(null);
  const calls: Call[] = [];
  let pending = 0;
  const sockets = new Set<Socket>();
  function send(socket: Socket, value: object) {
    if (socket.destroyed) return;
    if (socket.writableLength > 4 * 1024 * 1024) {
      socket.destroy();
      return;
    }
    socket.write(JSON.stringify(value) + "\n");
  }

  async function open(server: ToolServer, index: number, secrets: Record<string, string>) {
    const dir = join(home, "server-" + index);
    mkdirSync(dir, { mode: 0o700 });
    const api = isBridgeServer(server)
      ? bridgeTools(server, cwd, signal)
      : await openTools(server, cwd, dir, signal, secrets);
    if (signal.aborted) throw Error();
    const path =
      process.platform === "win32" ? "\\\\.\\pipe\\ronde-" + randomUUID() : join(home, "m" + index);
    const listener = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.on("close", () => sockets.delete(socket));
      if (sockets.size >= 32) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.setTimeout(5000, () => socket.destroy());
      let authorized = false;
      let initialized = false;
      const respond = async (message: Record<string, unknown>) => {
        const { id, method } = message;
        if (socket.destroyed || signal.aborted) return;
        if (!authorized) {
          if (method !== "ronde/connect" || message.token !== token) {
            socket.destroy();
            return;
          }
          socket.setTimeout(0);
          authorized = true;
          return;
        }
        if (typeof id !== "number" && typeof id !== "string") return;
        const result = (result: object) => send(socket, { jsonrpc: "2.0", id, result });
        const error = (code: number, detail: string) =>
          send(socket, { jsonrpc: "2.0", id, error: { code, message: detail } });
        const params = object(message.params) ? message.params : {};
        if (method === "initialize" && !initialized) {
          initialized = true;
          const version = String(params.protocolVersion);
          return result({
            protocolVersion: protocols.includes(version) ? version : protocols[0],
            capabilities: { tools: {} },
            serverInfo: { name: server.name, version: "1" },
          });
        }
        if (method === "ping") return result({});
        if (!initialized) return error(-32600, "Initialize first");
        if (method === "tools/list") return result({ tools: api.list });
        if (method !== "tools/call") return error(-32601, "Only tools are available");
        if (calls.length >= 1024) return error(-32000, "Session call limit exceeded");
        const log: Call = { at: new Date().toISOString(), server: server.name, status: "denied" };
        calls.push(log);
        const { name, arguments: args = {} } = params;
        if (typeof name !== "string" || !server.tools.includes(name) || !object(args))
          return error(-32602, "Tool not authorized or invalid arguments");
        if (pending >= 16) return error(-32000, "Too many concurrent MCP calls");
        pending++;
        log.tool = name;
        log.status = "interrupted";
        try {
          const output = await api.call(name, args);
          log.status = output.isError ? "error" : "ok";
          result(output);
        } catch {
          if (!signal.aborted) log.status = "error";
          error(-32000, "MCP tool failed");
        } finally {
          pending--;
        }
      };
      void lines(socket, (message) => {
        void respond(message).catch(() => socket.destroy());
      }).catch(() => socket.destroy());
    });
    listener.listen(path);
    signal.addEventListener("abort", () => listener.close(), { once: true });
    await once(listener, "listening", { signal });
    clients[server.name] = { command: process.execPath, args: [relay, path] };
  }

  return {
    clients,
    calls,
    token,
    async start(servers: ToolServer[], secrets: Record<string, string>) {
      if (servers.flatMap(secretNames).some((name) => !secrets[name])) throw Error("MCP 凭据缺失");
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        await Promise.all(servers.map((server, index) => open(server, index, secrets)));
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      controller.abort();
      for (const socket of sockets) socket.destroy();
    },
  };
}
