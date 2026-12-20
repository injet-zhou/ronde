// The supervisor is the sole MCP client with access to server credentials.
// Support the request/response subset needed for tools. Never forward server
// requests for sampling, roots, workspace edits or elicitation to a worker.
import { spawn } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import type { McpServer } from "./mcp-policy.ts";
import { signalGroup } from "./pids.ts";

const maxBytes = 4 * 1024 * 1024;
type Json = Record<string, unknown>;
type Rpc = (method: string, params?: Json, notify?: boolean) => Promise<Json>;
const invalid = () => new Error("无效的 MCP 响应");
export function object(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export async function lines(stream: Readable, receive: (message: Json) => void) {
  stream.setEncoding("utf8");
  let partial = "";
  for await (const chunk of stream) {
    const split = (partial + chunk).split("\n");
    partial = split.pop()!;
    if (partial.length > maxBytes) throw invalid();
    for (const line of split) {
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > maxBytes) throw invalid();
      const message: unknown = JSON.parse(line);
      if (!object(message) || message.jsonrpc !== "2.0") throw invalid();
      receive(message);
    }
  }
}

function local(
  server: Extract<McpServer, { command: unknown }>,
  cwd: string,
  home: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Rpc {
  // A relative PATH entry would resolve inside the worker's checkout.
  const path = process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter);
  const env: NodeJS.ProcessEnv = {
    PATH: path || undefined,
    LANG: process.env.LANG,
    HOME: home,
    TMPDIR: home,
  };
  for (const [key, name] of Object.entries(server.env ?? {})) env[key] = secrets[name];
  const proc = spawn(server.command[0], server.command.slice(1), {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  let serial = 0,
    closed = false;
  const pending = new Map<
    number,
    { resolve: (message: Json) => void; reject: (error: Error) => void }
  >();
  const close = () => {
    if (closed) return;
    closed = true;
    proc.stdin.destroy();
    if (proc.pid) signalGroup(proc.pid, "SIGKILL");
    for (const request of pending.values()) request.reject(invalid());
    pending.clear();
  };
  proc.stdin.on("error", close);
  proc.on("error", close);
  proc.on("exit", close);
  signal.addEventListener("abort", close, { once: true });
  void lines(proc.stdout, (message) => {
    const { id, result } = message;
    if (typeof message.method === "string") {
      if (proc.stdin.writableLength > maxBytes) return close();
      if (id !== undefined)
        proc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported" } }) +
            "\n",
        );
      return;
    }
    if (typeof id !== "number") return;
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (object(result) && !message.error) request.resolve(result);
    else request.reject(invalid());
  }).then(close, close);
  return (method, params = {}, notify = false) =>
    new Promise<Json>((resolve, reject) => {
      if (closed || signal.aborted || pending.size >= 32 || proc.stdin.writableLength > maxBytes)
        return reject(invalid());
      const id = ++serial;
      const message = { jsonrpc: "2.0", method, params, id: notify ? undefined : id };
      if (!notify) pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify(message) + "\n");
      if (notify) resolve({});
    });
}

async function responseBody(response: Response, id: number) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim();
  const stream = type === "text/event-stream";
  if ((!stream && type !== "application/json") || !response.body) {
    await response.body?.cancel();
    throw invalid();
  }
  const decode = new TextDecoder();
  const reader = response.body.getReader();
  const result = (text: string) => {
    const value: unknown = JSON.parse(text);
    if (!object(value) || value.jsonrpc !== "2.0" || value.id !== id || value.method) return;
    if (!object(value.result) || value.error) throw invalid();
    return value.result;
  };
  let text = "",
    size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw invalid();
      text += decode.decode(value, { stream: true });
      if (stream) {
        const events = text.split(/\r?\n\r?\n/);
        text = events.pop()!;
        for (const event of events) {
          const data = event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          const reply = result(data);
          if (reply) return reply;
        }
      }
    }
    const reply = !stream && result(text + decode.decode());
    if (!reply) throw invalid();
    return reply;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function remote(
  server: Extract<McpServer, { url: string }>,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Rpc {
  let serial = 0;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (server.bearerTokenEnv) headers.Authorization = "Bearer " + secrets[server.bearerTokenEnv];
  signal.addEventListener(
    "abort",
    () => {
      if (headers["Mcp-Session-Id"])
        void fetch(server.url, {
          method: "DELETE",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => r.body?.cancel())
          .catch(() => {});
    },
    { once: true },
  );
  return async (method, params = {}, notify = false) => {
    const id = ++serial;
    const response = await fetch(server.url, {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : id, method, params }),
    });
    if (!response.ok || notify) {
      await response.body?.cancel();
      if (!response.ok) throw invalid();
      return {};
    }
    const reply = await responseBody(response, id);
    if (method === "initialize") {
      const session = response.headers.get("Mcp-Session-Id");
      if (session) headers["Mcp-Session-Id"] = session;
      headers["MCP-Protocol-Version"] = String(reply.protocolVersion);
    }
    return reply;
  };
}

export const protocols = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export async function openTools(
  server: McpServer,
  cwd: string,
  home: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
) {
  const rpc =
    "url" in server ? remote(server, signal, secrets) : local(server, cwd, home, signal, secrets);
  const info = await rpc("initialize", {
    protocolVersion: protocols[0],
    capabilities: {},
    clientInfo: { name: "ronde", version: "1" },
  });
  if (
    !protocols.includes(String(info.protocolVersion)) ||
    !object(info.capabilities) ||
    !object(info.capabilities.tools)
  )
    throw invalid();
  await rpc("notifications/initialized", {}, true);
  const tools = new Map<string, Json>();
  let catalogBytes = 0;
  let cursor: unknown;
  // Pin an exact catalog once. Later tool-list notifications never widen it.
  for (let page = 0; page < 32; page++) {
    const response = await rpc("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(response.tools)) throw invalid();
    for (const item of response.tools) {
      if (!object(item) || typeof item.name !== "string" || !server.tools.includes(item.name))
        continue;
      if (
        tools.has(item.name) ||
        !object(item.inputSchema) ||
        (item.description !== undefined && typeof item.description !== "string")
      )
        throw invalid();
      const definition = {
        name: item.name,
        description: item.description,
        inputSchema: item.inputSchema,
      };
      catalogBytes += Buffer.byteLength(JSON.stringify(definition));
      if (catalogBytes > maxBytes) throw invalid();
      tools.set(item.name, definition);
    }
    cursor = response.nextCursor;
    if (!cursor) break;
    if (typeof cursor !== "string" || page === 31) throw invalid();
  }
  if (tools.size !== server.tools.length) throw invalid();
  const list = [...tools.values()];
  const blocked = Object.values(secrets).map((value) =>
    value.length < 5 ? JSON.stringify(value) : JSON.stringify(value).slice(1, -1),
  );
  function check(value: object) {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > maxBytes || blocked.some((token) => text.includes(token)))
      throw invalid();
  }
  check(list);
  return {
    list,
    async call(name: string, args: Json) {
      if (!tools.has(name)) throw invalid();
      const response = await rpc("tools/call", { name, arguments: args });
      if (!Array.isArray(response.content)) throw invalid();
      check(response);
      return {
        content: response.content,
        structuredContent: response.structuredContent,
        isError: response.isError === true,
      };
    },
  };
}
