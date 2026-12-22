// Render native profiles in a private temporary directory. Credentials and
// provider settings are runtime inputs only, never part of the job or prompt.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify } from "smol-toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { AgentConfig } from "./config.ts";
import { readText, writeJson, writePrivate } from "./files.ts";
import { piTools } from "./harness.ts";
import type { ClientConfig, SessionPolicy } from "./mcp-session.ts";

// Linux Codex refuses to install its sandbox helper under the system temp
// directory. A PATH inherited from another Codex session can mask this.
export function createCodexSession(env: NodeJS.ProcessEnv) {
  if (process.platform !== "linux") return mkdtempSync(join(tmpdir(), "ronde-codex-"));
  const tmp = realpathSync(tmpdir());
  const cache = env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache");
  for (const [root, runtime] of [
    [env.XDG_RUNTIME_DIR, true],
    [cache, false],
  ] as const) {
    if (!root || !isAbsolute(root)) continue;
    try {
      if (!runtime) mkdirSync(root, { recursive: true, mode: 0o700 });
      const base = realpathSync(root);
      if (base === tmp || base.startsWith(tmp + sep)) continue;
      const info = statSync(base);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        info.mode & (runtime ? 0o077 : 0o022)
      )
        continue;
      return mkdtempSync(join(base, "ronde-codex-"));
    } catch {
      // A service may have no runtime directory, or a read-only home.
    }
  }
  return undefined;
}

function pick(record: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
  );
}

const codexInherited = [
  "approval_policy",
  "approvals_reviewer",
  "model",
  "model_provider",
  "model_providers",
  "model_context_window",
  "model_reasoning_effort",
  "model_auto_compact_token_limit",
  "model_reasoning_summary",
  "model_verbosity",
  "service_tier",
  "cli_auth_credentials_store",
  "openai_base_url",
  "chatgpt_base_url",
];

// Read back the bytes the CLI will use. Never include profile values or
// parser diagnostics (which may quote credentials) in a durable receipt.
export class ProfileMismatch extends Error {}

export function verifyCodexProfile(source: Record<string, unknown>, file: string) {
  let rendered;
  try {
    rendered = parseToml(readText(file));
  } catch {
    throw new ProfileMismatch("无法核对 Codex 隔离配置");
  }
  for (const key of codexInherited) {
    if (!isDeepStrictEqual(source[key], rendered[key]))
      throw new ProfileMismatch("Codex 隔离配置与继承设置不一致 · " + key);
  }
}
function jsonc(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const errors: ParseError[] = [];
  const data = parseJsonc(readText(path), errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length) throw Error("配置不是有效的 JSONC");
  return data ?? {};
}
function link(source: string, destination: string, filename: string) {
  const file = join(source, filename);
  if (existsSync(file)) symlinkSync(file, join(destination, filename));
}
export function settings(
  driver: AgentConfig["driver"],
  env: NodeJS.ProcessEnv,
  dir: string | undefined,
  clients: ClientConfig,
  policy?: SessionPolicy,
) {
  const entries = Object.entries(clients);
  const home = env.HOME ?? homedir();
  if (driver === "json") {
    env.RONDE_MCP_CONFIG = JSON.stringify({ mcpServers: clients });
    return;
  }
  if (driver === "pi" && !policy) return;
  if (!dir) throw Error("没有隔离的执行器目录");
  const profile = join(dir, "profile");
  mkdirSync(profile, { mode: 0o700 });
  if (driver === "codex") {
    const source = env.CODEX_HOME ?? join(home, ".codex");
    const path = join(source, "config.toml");
    const config = existsSync(path) ? parseToml(readText(path)) : {};
    link(source, profile, "auth.json");
    env.CODEX_HOME = profile;
    const inherited = pick(config, codexInherited);
    writePrivate(
      join(profile, "config.toml"),
      stringify({
        ...inherited,
        check_for_update_on_startup: false,
        analytics: { enabled: false },
        features: {
          apps: false,
          plugins: false,
          mcp_connection_sharing: false,
          skill_mcp_dependency_install: false,
        },
        mcp_servers: Object.fromEntries(
          entries.map(([name, client]) => [
            name,
            {
              ...client,
              enabled: true,
              required: true,
              env_vars: ["RONDE_MCP_SESSION"],
              enabled_tools: policy!.servers.find((s) => s.name === name)!.tools,
              default_tools_approval_mode: "approve",
            },
          ]),
        ),
      }),
    );
    verifyCodexProfile(config, join(profile, "config.toml"));
    return;
  }
  if (driver === "pi") {
    const source = env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
    for (const file of ["auth.json", "models.json"]) link(source, profile, file);
    const config = jsonc(join(source, "settings.json"));
    writeJson(
      join(profile, "settings.json"),
      pick(config, ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels"]),
    );
    writeJson(join(profile, "mcp.json"), {
      mcpServers: Object.fromEntries(
        entries.map(([name, client]) => [name, { ...client, exposure: "direct" }]),
      ),
    });
    env.PI_CODING_AGENT_DIR = profile;
    env.RONDE_MCP_TOOLS = piTools(policy!.servers).join(",");
    return;
  }
  const root = join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "opencode");
  const provider: Record<string, unknown> = {};
  for (const path of [
    join(root, "config.json"),
    join(root, "opencode.json"),
    join(root, "opencode.jsonc"),
    env.OPENCODE_CONFIG,
  ]) {
    if (path)
      Object.assign(
        provider,
        pick(jsonc(path), [
          "provider",
          "enabled_providers",
          "disabled_providers",
          "model",
          "small_model",
        ]),
      );
  }
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  // Start with a deny policy. The native CLI only sees per-server relay
  // commands, and the supervisor checks every tools/call against policy.
  const mcp = {
    servers: Object.fromEntries(
      entries.map(([name, client]) => [
        name,
        { type: "local", command: [client.command, ...client.args], protocol: "legacy" },
      ]),
    ),
  };
  for (const [name] of entries) {
    config.policies.push({ action: "mcp.use", resource: name, effect: "allow" });
    for (const tool of policy!.servers.find((s) => s.name === name)!.tools)
      config.permissions.push({
        action: name + "_" + tool.replaceAll(/[^\w-]/g, "_"),
        resource: "*",
        effect: "allow",
      });
  }
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_DIR;
  env.XDG_CONFIG_HOME = profile;
  env.XDG_DATA_HOME ??= join(home, ".local", "share");
  env.HOME = profile;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...provider, ...config, mcp });
}
