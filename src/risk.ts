import { Effect } from "effect";
import type { Project } from "./config.ts";
import { git } from "./git.ts";
import { protectedPaths } from "./maintenance.ts";

export type RiskTier = "low" | "standard" | "high";

export type RiskStats = {
  files: readonly string[];
  lines: number;
  touchesProtected: boolean;
  touchesHighPath: boolean;
  visual: boolean;
  touchesTests: boolean;
};

const TEST_FILE = /(?:^|\/)(?:test|tests|__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const matchesPath = (file: string, entry: string) => {
  const norm = entry.replace(/\/+$/, "").replace(/^\.\//, "");
  return file === norm || file.startsWith(norm + "/");
};

export function classifyRisk(stats: RiskStats, p: Pick<Project, "riskPolicy">): RiskTier {
  const lowMaxFiles = p.riskPolicy?.lowMaxFiles ?? 2;
  const lowMaxLines = p.riskPolicy?.lowMaxLines ?? 40;
  if (
    stats.touchesProtected ||
    stats.touchesHighPath ||
    stats.visual ||
    stats.files.length > 8 ||
    stats.lines > 300
  ) {
    return "high";
  }
  const docsOnly =
    stats.files.length > 0 &&
    stats.files.every((f) => /\.(?:md|txt)$/i.test(f) || /^docs\//.test(f));
  if (
    (stats.touchesTests || docsOnly) &&
    stats.files.length <= lowMaxFiles &&
    stats.lines <= lowMaxLines
  ) {
    return "low";
  }
  return "standard";
}

export const computeRiskTier = Effect.fn("risk.compute")(function* (
  p: Project,
  worktree: string,
  base: string,
  head: string,
  visual: boolean,
) {
  const raw = yield* git(worktree, "diff", "--numstat", "--no-renames", "-z", base, head).pipe(
    Effect.catch(() => Effect.succeed("")),
  );
  const files: string[] = [];
  let lines = 0;
  for (const row of raw.split("\0").filter(Boolean)) {
    const parts = row.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 100 : Number(parts[0] || 0);
    const removed = parts[1] === "-" ? 100 : Number(parts[1] || 0);
    lines += added + removed;
    files.push(parts[2]!);
  }
  const protectedList = protectedPaths(p);
  const highPaths = p.riskPolicy?.highPaths ?? [];
  const stats: RiskStats = {
    files,
    lines,
    touchesProtected: files.some((f) => protectedList.some((entry) => matchesPath(f, entry))),
    touchesHighPath: files.some((f) => highPaths.some((entry) => matchesPath(f, entry))),
    visual,
    touchesTests: files.some((f) => TEST_FILE.test(f)),
  };
  return classifyRisk(stats, p);
});
