import { checksum } from "./files.ts";
import { join } from "node:path";
import { Effect } from "effect";
import { problem } from "./errors.ts";
import { invalidateMaintenance, type Task } from "./model.ts";

export type Manifest = Readonly<Record<string, string>>;

export const artifacts = ["input", "job.json", "exit.json", "stdout.log", "stderr.log"];
export const reportFiles = ["schema.json", "report.json"];
export function seal(dir: string, extra: string[] = []) {
  return Effect.tryPromise({
    try: async () => {
      const manifest: Record<string, string> = {};
      for (const name of [...artifacts, ...extra]) manifest[name] = await checksum(join(dir, name));
      return manifest;
    },
    catch: (e) => problem("无法保存执行证据 " + dir + " · " + String(e)),
  });
}

export function sealReport(dir: string, driver: string, ...files: string[]) {
  return seal(dir, [...reportFiles, ...(driver === "codex" ? ["answer.json"] : []), ...files]);
}

export async function mismatch({ dir, evidence }: { dir: string; evidence?: Manifest }) {
  if (!evidence || !Object.keys(evidence).length) return dir;
  for (const [name, expected] of Object.entries(evidence)) {
    const file = join(dir, name);
    try {
      if ((await checksum(file)) !== expected) return file;
    } catch {
      return file;
    }
  }
  return undefined;
}

// Checks are an ordered pipeline. A later command may have used the
// installation or build output of a step whose receipt was lost.
export function audit(t: Task) {
  return Effect.promise(async () => {
    if (t.pending || t.proposal || !(t.status === "queued" || t.status === "ready")) return;
    const pause = (file: string, phase: "check" | "review" | "maintain" | "verify") => {
      t.phase = phase;
      t.status = "incomplete";
      t.integrityFault = true;
      t.message = "证据缺失或内容已变更 " + file + "\n请核对后执行 ronde retry " + t.issue.number;
      delete t.ci;
      if (phase === "check" || phase === "review") delete t.review;
      delete t.verification;
    };
    const checks = t.checks?.items ?? [];
    for (const run of t.mcpRuns ?? []) {
      if (run.policy.version !== t.version || !run.initialized) continue;
      const file = await mismatch(run);
      if (file) {
        pause(file, "check");
        t.message =
          "MCP 会话证据缺失或已变更 " +
          file +
          "\n请从可信备份恢复原始记录，核对后执行 ronde retry " +
          t.issue.number;
        return;
      }
    }
    for (const [i, item] of checks.entries()) {
      if (item.status !== "passed") continue;
      const file = await mismatch(item);
      if (file) {
        item.status = "incomplete";
        checks.splice(i + 1);
        t.checks!.status = "incomplete";
        return pause(file, "check");
      }
    }
    if (t.review?.status === "passed") {
      const file = await mismatch(t.review);
      if (file) return pause(file, "review");
    }
    if (t.maintenance?.version === t.version && (t.phase === "verify" || t.phase === "gate")) {
      const file = await mismatch(t.maintenance);
      if (file) {
        invalidateMaintenance(t);
        return pause(file, "maintain");
      }
    }
    if (t.verification?.status === "passed") {
      const file = await mismatch(t.verification);
      if (file) return pause(file, "verify");
    }
  });
}
