import type { AgentConfig } from "./config.ts";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Follow spawn's child cwd, including empty and relative PATH entries. Never
// execute an adapter just to check whether its entry point is available.
export function executablePath(name: string, cwd: string, env: NodeJS.ProcessEnv) {
  const windows = process.platform === "win32";
  const direct = name.includes("/") || (windows && name.includes("\\"));
  const dirs = direct ? [""] : (env.PATH ?? (windows ? "" : "/usr/bin:/bin")).split(delimiter);
  for (const dir of dirs) {
    const path = resolve(cwd, dir, name);
    for (const candidate of windows ? [path, path + ".exe", path + ".com"] : [path]) {
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue looking for a runnable copy.
      }
    }
  }
  return undefined;
}

export const fileToolsOnly = (agent: AgentConfig) =>
  agent.driver === "pi" || agent.driver === "opencode";

export function piTools(servers: readonly { name: string; tools: readonly string[] }[]) {
  const normalize = (value: string) => value.replaceAll(/[^a-zA-Z0-9_]/g, "_");
  return servers.flatMap(({ name, tools }) =>
    tools.map((tool) => "mcp__" + normalize(name) + "__" + normalize(tool)),
  );
}
export function agentCommand(
  agent: AgentConfig,
  writable: boolean,
  mcp: string[] = [],
  _sandboxedBash = false,
) {
  const model = agent.model ? ["--model", agent.model] : [];
  const prefix = agent.command;
  switch (agent.driver) {
    case "codex":
      return [
        ...prefix,
        "exec",
        ...model,
        "--ephemeral",
        "--json",
        "--no-subagents",
        "--sandbox",
        writable ? "workspace-write" : "read-only",
        "--output-schema",
        "schema.json",
        "-o",
        "answer.json",
        "-",
      ];
    case "pi":
      return [
        ...prefix,
        "--print",
        "--mode",
        "json",
        "--no-session",
        "--offline",
        "--no-approve",
        "--no-extensions",
        "--extension",
        fileURLToPath(
          new URL(
            import.meta.url.endsWith(".ts") ? "./pi-paths.ts" : "./pi-paths.js",
            import.meta.url,
          ),
        ),
        ...(mcp.length ? ["--extension", "builtin:mcp"] : ["--no-mcp"]),
        "--no-skills",
        "--no-context-files",
        "--tools",
        [
          "read",
          "find",
          "grep",
          "ls",
          ...(writable ? ["edit", "write"] : []),
          ...mcp,
        ].join(","),
        ...model,
      ];
    case "opencode":
      return [
        ...prefix,
        "run",
        "--standalone",
        "--format",
        "json",
        "--archived",
        "--title",
        "Ronde",
        ...model,
      ];
    case "json":
      return prefix;
  }
}

// Only generated, non-secret settings belong in the durable job descriptor.
// OpenCode's background service would otherwise share permissions and sessions.
// Host bash is NEVER granted to file-tools-only drivers; checks run inside bwrap.
export function agentEnvironment(agent: AgentConfig, writable: boolean, _sandboxedBash = false) {
  if (agent.driver !== "opencode") return undefined;
  const actions = ["read", "glob", "grep"];
  if (writable) actions.push("edit");
  return {
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DISABLE_CLAUDE_CODE: "true",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      share: "disabled",
      autoupdate: false,
      snapshot: false,
      small_model: agent.model ?? undefined,
      // OpenCode also gates its worktree removal tool on "edit". Exclude
      // the session-management plugin even for a writable implementation.
      plugins: ["-opencode.tools", fileURLToPath(new URL("./opencode-paths/", import.meta.url))],
      policies: [
        { action: "mcp.use", resource: "*", effect: "deny" },
        { action: "skill.use", resource: "*", effect: "deny" },
      ],
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...actions.map((action) => ({ action, resource: "*", effect: "ask" })),
        { action: "edit", resource: ".", effect: "deny" },
        { action: "edit", resource: ".git", effect: "deny" },
        { action: "edit", resource: ".git/*", effect: "deny" },
        { action: "read", resource: ".git", effect: "deny" },
        { action: "read", resource: ".git/*", effect: "deny" },
      ],
    }),
  };
}

// Keep the controller's credential namespace out of Git hooks, providers,
// supervisors and workers. Only the selected server receives a mapped value.
export function withoutMcpEnvironment(source = process.env) {
  const env = { ...source };
  for (const name of Object.keys(env)) if (/^(?:RONDE_MCP_|MCP_)/i.test(name)) delete env[name];
  return env;
}

// Help probes and repository checks need neither the forge token nor
// provider credentials. Actual model sessions still use provider logins.
export function executionEnvironment(
  kind: "agent" | "check" | "help",
  settings?: Record<string, string>,
) {
  const env = withoutMcpEnvironment({
    ...process.env,
    ...settings,
    GIT_TERMINAL_PROMPT: "0",
    CI: "true",
  });
  if (!settings?.OPENCODE_CONFIG_CONTENT) delete env.OPENCODE_CONFIG_CONTENT;
  for (const k of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_REPO",
    "GITLAB_TOKEN",
    "GLAB_TOKEN",
    "GITLAB_ACCESS_TOKEN",
    "GITLAB_PRIVATE_TOKEN",
    "GITLAB_API_TOKEN",
    "CI_JOB_TOKEN",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
  ])
    delete env[k];
  if (kind !== "agent") {
    for (const k of [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "ANTHROPIC_API_KEY",
      "DEEPSEEK_API_KEY",
      "OPENCODE_API_KEY",
      "OPENCODE_GO_API_KEY",
      "OPENCODE_CONFIG_CONTENT",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "NPM_TOKEN",
      "NODE_AUTH_TOKEN",
      "DOCKER_AUTH_CONFIG",
      "KUBECONFIG",
      "NODE_TEST_CONTEXT",
    ])
      delete env[k];
  }

  return env;
}
