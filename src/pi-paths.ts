// Explicit Pi extension. Pi's file tools otherwise accept paths outside cwd,
// including earlier sessions' evidence through a worktree's .git pointer.
import { worktreePath } from "./file-tools.ts";

interface Pi {
  on(
    name: "tool_call",
    hook: (
      event: { toolName: string; input: { path?: string } },
      context: { cwd: string },
    ) => { block: true; reason: string } | undefined,
  ): void;
}

export default function paths(pi: Pi) {
  const tools = new Set((process.env.RONDE_MCP_TOOLS ?? "").split(",").filter(Boolean));
  pi.on("tool_call", ({ toolName, input }, { cwd }) => {
    const deny = {
      block: true as const,
      reason: "Blocked. Use only ordinary files in this worktree.",
    };
    if (toolName.startsWith("mcp__") && tools.has(toolName)) return undefined;
    if (!["read", "ls", "find", "grep", "edit", "write"].includes(toolName)) return deny;
    const path = worktreePath(cwd, input.path ?? ".");
    if (!path) return deny;
    input.path = path;
    return undefined;
  });
}
