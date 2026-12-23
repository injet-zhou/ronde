// Controlled command bridge for file-tools-only Workers (Pi / OpenCode).
// The model may only name a configured repository check; argv, environment,
// filesystem and network boundaries stay owned by the controller. Every call
// runs through the same OS sandbox used by scheduled checks.
import { Effect } from "effect";
import type { Project } from "./config.ts";
import { executionEnvironment } from "./harness.ts";
import { runProcess } from "./process.ts";
import { wrapWithSandbox, type SandboxMode } from "./sandbox.ts";

export const BRIDGE_SERVER_NAME = "ronde_sandbox";
export const BRIDGE_TOOL_NAME = "run_check";

export type BridgeServer = {
  name: typeof BRIDGE_SERVER_NAME;
  description: string;
  tools: readonly string[];
  builtin: "sandbox-check";
  checks: readonly { name: string; command: readonly string[] }[];
  sandbox: SandboxMode;
  timeoutSeconds: number;
};

export type ToolServer = import("./mcp-policy.ts").McpServer | BridgeServer;

export function isBridgeServer(server: object): server is BridgeServer {
  return (server as { builtin?: unknown }).builtin === "sandbox-check";
}

export function sandboxBridgeServer(p: Project, enabled: boolean): BridgeServer | undefined {
  if (!enabled) return;
  const checks = p.checks
    .filter((check) => check.kind !== "setup")
    .map(({ name, command }) => ({ name, command }));
  if (!checks.length) return;
  return {
    name: BRIDGE_SERVER_NAME,
    description: "Run configured repository checks inside the OS sandbox",
    tools: [BRIDGE_TOOL_NAME],
    builtin: "sandbox-check",
    checks,
    sandbox: p.sandbox ?? "auto",
    timeoutSeconds: Math.min(p.timeoutSeconds, 300),
  };
}

function excerpt(text: string, limit = 6000) {
  const trimmed = text.trim();
  if (Buffer.byteLength(trimmed) <= limit) return trimmed;
  const half = Math.floor(limit / 2);
  return trimmed.slice(0, half) + "\n…\n" + trimmed.slice(-half);
}

export function bridgeTools(server: BridgeServer, cwd: string, signal: AbortSignal) {
  const names = server.checks.map((check) => check.name);
  const list = [
    {
      name: BRIDGE_TOOL_NAME,
      description:
        "Run one configured repository build/test check in the Worktree under the OS sandbox " +
        "(no network, Git metadata read-only, host credentials removed). Returns exit code and logs.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", enum: names },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  ];
  return {
    list,
    async call(tool: string, args: Record<string, unknown>) {
      if (tool !== BRIDGE_TOOL_NAME) throw Error("Only the controlled check tool is available");
      const name = args.name;
      const check =
        typeof name === "string" ? server.checks.find((item) => item.name === name) : undefined;
      if (!check) throw Error("未知的受控检查名称");
      if (signal.aborted) throw Error("会话已取消");
      const wrapped = wrapWithSandbox(server.sandbox, check.command, {
        worktree: cwd,
        writable: true,
        env: { CI: "true", GIT_TERMINAL_PROMPT: "0" },
      });
      const result = await Effect.runPromise(
        runProcess(wrapped.command, {
          cwd,
          env: executionEnvironment("check"),
          timeoutMs: server.timeoutSeconds * 1000,
          track: false,
        }).pipe(
          Effect.map((output) => ({
            code: output.code,
            output: output.stdout + "\n" + output.stderr,
          })),
          Effect.catch((error) => Effect.succeed({ code: null, output: error.message })),
        ),
      );
      const text = [
        "check: " + check.name,
        "isolation: " + wrapped.level,
        "exit: " + (result.code ?? "error"),
        excerpt(result.output),
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        isError: result.code !== 0,
      };
    },
  };
}
