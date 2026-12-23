import { Schema as S } from "effect";
import type { Project } from "./config.ts";
import { problem } from "./errors.ts";
import { digest } from "./files.ts";
import type { Task } from "./model.ts";
import type { Call, SessionPolicy } from "./mcp-session.ts";
import { BRIDGE_SERVER_NAME, isBridgeServer, type ToolServer } from "./tool-bridge.ts";

const identifier = S.String.check(S.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/));
const tool = S.String.check(S.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/));
const secret = S.String.check(S.isPattern(/^RONDE_MCP_[A-Z][A-Z0-9_]{0,79}$/));
const common = {
  name: identifier,
  description: S.optionalKey(S.String.check(S.isPattern(/^[^\x00-\x1f]{1,400}$/))),
  tools: S.NonEmptyArray(tool),
  allowAuto: S.optionalKey(S.Boolean),
};
export const mcpPolicy = S.Struct({
  servers: S.Array(
    S.Union([
      S.Struct({
        ...common,
        command: S.NonEmptyArray(S.String.check(S.isPattern(/^[^\0\r\n]+$/))),
        env: S.optionalKey(S.Record(S.String, secret)),
      }),
      S.Struct({ ...common, url: S.String, bearerTokenEnv: S.optionalKey(secret) }),
    ]),
  ),
});
export type McpServer = (typeof mcpPolicy.Type)["servers"][number];

export const mcpRequest = S.Struct({
  mode: S.Literals(["off", "manual", "auto"]),
  servers: S.Array(identifier),
});
export type McpRequest = typeof mcpRequest.Type;
export type McpDecision = { servers: readonly string[]; reason: string };
export type McpGrant = McpRequest & { policy?: string; decision?: McpDecision };
export const disabled: McpGrant = { mode: "off", servers: [] };

const normalized = (value: string) => value.replaceAll(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
export function secretNames(server: ToolServer) {
  if ("url" in server) return server.bearerTokenEnv ? [server.bearerTokenEnv] : [];
  if ("env" in server) return Object.values(server.env ?? {});
  return [];
}
export function validateCatalog(servers: readonly McpServer[]) {
  const names = new Set<string>();
  const actions = new Set<string>();
  if (servers.length > 64) throw problem("MCP 服务器数量不能超过 64");
  for (const server of servers) {
    const id = normalized(server.name);
    if (
      names.has(id) ||
      ["off", "auto", "constructor", "prototype", BRIDGE_SERVER_NAME].includes(id) ||
      id.includes("__")
    )
      throw problem("MCP 服务器名称重复、冲突或为保留字");
    names.add(id);
    if (
      secretNames(server).some((name) =>
        ["RONDE_MCP_CONFIG", "RONDE_MCP_TOOLS", "RONDE_MCP_SESSION"].includes(name),
      )
    )
      throw problem("MCP 凭据变量不能使用执行器保留名称");
    if (
      server.tools.length > 64 ||
      new Set(server.tools.map(normalized)).size !== server.tools.length
    )
      throw problem("MCP 工具名冲突或超过 64 个");
    // Some clients flatten the server and tool into one permission name.
    // Reject ambiguity across server boundaries as well as within a list.
    for (const tool of server.tools) {
      const action = id + "_" + normalized(tool);
      if (actions.has(action)) throw problem("MCP 服务器和工具组合名称冲突");
      actions.add(action);
    }
    if ("url" in server) {
      const url = URL.parse(server.url);
      if (
        !url ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
      )
        throw problem("MCP 仅允许无凭据、无查询参数的 HTTPS 地址或本机回环 HTTP 地址");
    } else {
      const program = server.command[0];
      if (!program.startsWith("/") && !/^[a-zA-Z0-9_][\w.-]*$/.test(program))
        throw problem("MCP 程序请使用绝对路径或可执行文件名");
      for (const key of Object.keys(server.env ?? {}))
        if (
          !/^[A-Z][A-Z0-9_]*$/.test(key) ||
          /^(?:PATH|HOME|SHELL|ENV|BASH_ENV|TMPDIR|TMP|TEMP|LANG|IFS|CDPATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|NODE_.*|LD_.*|DYLD_.*|GIT.*|GH_.*|GLAB_.*|CI_.*|RONDE_.*)$/.test(
            key,
          )
        )
          throw problem("MCP 目标环境变量名无效或受保护");
    }
  }
}

export function parseMcp(value: string): McpRequest {
  if (value === "off") return disabled;
  if (value === "auto") return { mode: "auto", servers: [] };
  const auto = value.startsWith("auto:");
  return { mode: auto ? "auto" : "manual", servers: (auto ? value.slice(5) : value).split(",") };
}
export function authorize(p: Project, request: McpRequest): McpGrant {
  const catalog = p.mcp?.servers ?? [];
  const { mode } = request;
  if (mode === "off") {
    if (request.servers.length) throw problem("MCP 关闭模式不能指定服务器");
    return disabled;
  }
  const servers =
    mode === "auto" && !request.servers.length
      ? catalog.filter((s) => s.allowAuto).map((s) => s.name)
      : request.servers;
  if (!servers.length || servers.length > 16 || new Set(servers).size !== servers.length)
    throw problem("MCP 请选择 1 到 16 个不重复的授权服务器");
  const chosen = servers.map((name) => {
    const server = catalog.find((s) => s.name === name);
    if (!server || (mode === "auto" && !server.allowAuto))
      throw problem("MCP 服务器未登记或不允许自主决策，请核对仓库策略");
    return server;
  });
  return { mode, servers, policy: digest(chosen) };
}

export function mcpText(grant: McpGrant = disabled) {
  if (grant.mode === "off") return "MCP 关闭";
  if (grant.mode === "manual") return "MCP 手动 · " + grant.servers.join("、");
  return (
    "MCP 协调 Agent · " +
    (grant.decision
      ? (grant.decision.servers.join("、") || "关闭") + " · " + grant.decision.reason
      : "待选择 · " + grant.servers.join("、"))
  );
}
export function mcpRunText({
  driver,
  policy,
  calls,
  initialized,
}: NonNullable<Task["mcpRuns"]>[number]) {
  return (
    "v" +
    policy.version +
    (policy.repair ? " · 修复 " + policy.repair : " · 实现") +
    " · " +
    driver +
    " · " +
    policy.servers.map((server) => server.name).join("、") +
    " · " +
    (initialized
      ? calls.length +
        " 次请求，拒绝 " +
        calls.filter((c) => c.status === "denied").length +
        " 次，异常 " +
        calls.filter((c) => c.status === "error" || c.status === "interrupted").length +
        " 次"
      : "初始化失败")
  );
}
export function setGrant(t: Task, next: McpGrant) {
  if (
    t.pending ||
    t.proposal ||
    t.status === "done" ||
    !["assess", "reframe", "sharpen", "implement"].includes(t.phase)
  )
    throw problem("仅可在 Worker 启动前或等待修复时调整 MCP，请先核对任务和执行记录");
  if (next.mode === "auto" && t.phase !== "assess") {
    if (t.feedback || t.worker) throw problem("修复阶段请直接选择 MCP 或关闭");
    // Reassess against the new catalog. The previous immutable brief retains
    // confirmed answers and selections for the usual planning carry-forward.
    delete t.spec;
    delete t.assessment;
    delete t.reframed;
    delete t.preview;
    if (t.directionRequest) t.directionRequest.reassess = true;
    t.phase = "assess";
    const resume = t.hold ?? t;
    if (resume.status === "decision") {
      resume.status = "queued";
      resume.message = "";
    }
  }
  t.mcp = next;
}

export function publicServer(
  server: Pick<ToolServer, "name" | "tools"> & { description?: string },
) {
  return { name: server.name, description: server.description, tools: server.tools };
}
export function approvedServers(p: Project, grant: McpGrant, decision?: McpDecision) {
  if (grant.mode === "off") return [];
  if (
    !["manual", "auto"].includes(grant.mode) ||
    !grant.servers.length ||
    authorize(p, grant).policy !== grant.policy
  )
    throw problem("MCP 策略已变化，请重新确认本任务的授权");
  const names = decision?.servers ?? grant.servers;
  if (new Set(names).size !== names.length || names.some((name) => !grant.servers.includes(name)))
    throw problem("MCP 决策越过已授权范围或服务器名重复，未启动 Worker");
  return names.map((name) => p.mcp!.servers.find((s) => s.name === name)!);
}
export function workerServers(p: Project, t: Task) {
  const grant = t.mcp ?? disabled;
  if (t.phase !== "implement" || grant.mode === "off") return [];
  if (grant.mode === "auto" && !grant.decision)
    throw problem("尚无协调 Agent 的 MCP 决策，请重新规划");
  return approvedServers(p, grant, grant.mode === "auto" ? grant.decision : undefined);
}

export function sessionPolicy(t: Task, servers: ToolServer[]): SessionPolicy | undefined {
  if (!servers.length) return;
  const grant = t.mcp;
  const user = servers.filter((server) => !isBridgeServer(server));
  const builtin = servers.filter(isBridgeServer).map((server) => server.name);
  if (user.length && (!grant?.policy || grant.mode === "off" || t.phase !== "implement"))
    throw problem("MCP 授权缺失");
  if (t.phase !== "implement") throw problem("MCP 授权缺失");
  return {
    version: t.version,
    repair: t.repairs + (t.feedback ? 1 : 0),
    mode: user.length ? grant!.mode : (grant?.mode ?? "off"),
    authorized: user.length ? grant!.servers : [],
    authorization: grant?.policy ?? "",
    userHash: digest(user),
    hash: digest(servers),
    servers: servers.map(({ name, tools }) => ({ name, tools })),
    ...(builtin.length ? { builtin } : {}),
  };
}

const callsSchema = S.Array(
  S.Struct({
    at: S.String.check(S.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)),
    server: identifier,
    tool: S.optionalKey(tool),
    status: S.Literals(["ok", "denied", "interrupted", "error"]),
  }),
).check(S.isMaxLength(1024));

// Check against the original grant, never a newly installed server of the
// same name. Denied requests intentionally retain no caller-supplied string.
export function validCalls(policy: SessionPolicy, calls: unknown): calls is Call[] {
  if (!Array.isArray(calls)) return false;
  try {
    const observed = S.decodeUnknownSync(callsSchema)(calls, { onExcessProperty: "error" });
    const names = new Set(policy.authorized);
    const builtinList = policy.builtin ?? [];
    const builtin = new Set(builtinList);
    const allowed = new Map(policy.servers.map((s) => [s.name, s.tools]));
    if (
      !allowed.size ||
      allowed.size !== policy.servers.length ||
      names.size !== policy.authorized.length ||
      builtin.size !== builtinList.length ||
      !policy.servers.every(
        (server) =>
          names.has(server.name) !== builtin.has(server.name) &&
          (names.has(server.name) || builtin.has(server.name)),
      )
    )
      return false;
    const userAllowed = [...allowed.keys()].filter((name) => !builtin.has(name));
    if (
      policy.mode === "manual" &&
      (policy.authorization !== (policy.userHash ?? policy.hash) ||
        names.size !== userAllowed.length)
    )
      return false;
    if (policy.mode === "off" && (names.size || builtin.size !== allowed.size)) return false;
    return observed.every(
      (c) =>
        allowed.has(c.server) &&
        (c.status === "denied"
          ? c.tool === undefined
          : !!c.tool && allowed.get(c.server)!.includes(c.tool)),
    );
  } catch {
    return false;
  }
}
