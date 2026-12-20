// OpenCode v2 plugin. Only grant file requests after checking the concrete
// target. The CLI's external_directory permission does not cover symlinks
// inside the checkout. MCP tools have separate, per-session permissions.
import { worktreePath } from "../file-tools.ts";

interface Evaluation {
  action: string;
  resources: string[];
  metadata?: { path?: string };
  effect: "deny" | "ask" | "allow";
  message?: string;
}
interface Context {
  location: { directory: string };
  permission: {
    hook: (name: "evaluate", callback: (event: Evaluation) => void) => Promise<unknown>;
  };
}

export default {
  id: "ronde.paths",
  async setup(ctx: Context) {
    await ctx.permission.hook("evaluate", (event) => {
      if (event.effect === "deny") return;
      const { action } = event;
      if (!["read", "edit", "grep", "glob"].includes(action)) return;
      const targets =
        action === "read" || action === "edit" ? event.resources : [event.metadata?.path ?? "."];
      if (targets.length && targets.every((path) => worktreePath(ctx.location.directory, path))) {
        event.effect = "allow";
      } else {
        event.effect = "deny";
        event.message = "Blocked. Use only ordinary files in this worktree.";
      }
    });
  },
};
