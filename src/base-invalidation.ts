import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { attempt } from "./errors.ts";
import { executionEnvironment } from "./harness.ts";
import { runProcess } from "./process.ts";

export type BaseAdvanceResult =
  | { clean: true; upstreamFiles: string[]; branchFiles: string[] }
  | { clean: false; reason: "conflict" | "overlap" | "rewritten" | "unavailable"; files: string[] };

const pathsOverlap = (a: string, b: string) => {
  const norm = (s: string) => s.replace(/\/+$/, "").replace(/^\.\//, "");
  const pa = norm(a);
  const pb = norm(b);
  if (!pa || !pb) return false;
  return pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/");
};

function splitNul(output: string) {
  return output.split("\0").filter(Boolean);
}

/**
 * Determine whether advancing base from `oldBase` -> `newBase` can safely retain
 * previously approved LLM review/verification verdicts for `head`:
 * - Performs a three-way `git merge-tree --write-tree` in a temporary object directory
 *   (no mutations to refs, index, or working trees).
 * - Checks file intersection between `oldBase..newBase` and `oldBase..head` (plus optional `specScope`).
 */
export const assessBaseAdvance = Effect.fn("base.assessAdvance")(function* (
  cwd: string,
  dataDir: string,
  oldBase: string,
  head: string,
  newBase: string,
  specScope: readonly string[] = [],
) {
  const gitObjectsDir = join(dirname(dataDir), "objects");
  return yield* Effect.acquireUseRelease(
    attempt(() => mkdtempSync(join(tmpdir(), "ronde-merge-check-"))),
    (scratch) =>
      Effect.gen(function* () {
        const env = {
          ...executionEnvironment("check"),
          GIT_OBJECT_DIRECTORY: scratch,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: gitObjectsDir,
          GIT_NO_LAZY_FETCH: "1",
        };
        const ancestor = yield* runProcess(
          ["git", "merge-base", "--is-ancestor", oldBase, newBase],
          { cwd, env, timeoutMs: 10000 },
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (!ancestor) {
          return { clean: false, reason: "unavailable", files: [] } as BaseAdvanceResult;
        }
        if (ancestor.code === 1) {
          return { clean: false, reason: "rewritten", files: [] } as BaseAdvanceResult;
        }
        if (ancestor.code !== 0) {
          return { clean: false, reason: "unavailable", files: [] } as BaseAdvanceResult;
        }

        const merge = yield* runProcess(
          ["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, newBase],
          { cwd, env, timeoutMs: 10000 },
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));

        if (!merge) {
          return { clean: false, reason: "unavailable", files: [] } as BaseAdvanceResult;
        }
        if (merge.code !== 0) {
          const conflicts = splitNul(merge.stdout).slice(1);
          return {
            clean: false,
            reason: merge.code === 1 ? "conflict" : "unavailable",
            files: conflicts,
          } as BaseAdvanceResult;
        }

        const pair = yield* Effect.all(
          [
            runProcess(
              ["git", "diff", "--name-only", "--no-renames", "-z", oldBase, newBase],
              { cwd, env, timeoutMs: 10000 },
            ),
            runProcess(
              ["git", "diff", "--name-only", "--no-renames", "-z", oldBase, head],
              { cwd, env, timeoutMs: 10000 },
            ),
          ],
          { concurrency: 2 },
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));

        if (!pair) {
          return { clean: false, reason: "unavailable", files: [] } as BaseAdvanceResult;
        }
        const [upstreamRes, branchRes] = pair;
        if (upstreamRes.code !== 0 || branchRes.code !== 0) {
          return { clean: false, reason: "unavailable", files: [] } as BaseAdvanceResult;
        }

        const upstreamFiles = splitNul(upstreamRes.stdout);
        const branchFiles = splitNul(branchRes.stdout);
        const watched = new Set([...branchFiles, ...specScope]);
        const overlap = upstreamFiles.filter((file) =>
          [...watched].some((target) => pathsOverlap(file, target)),
        );
        if (overlap.length) {
          return { clean: false, reason: "overlap", files: overlap } as BaseAdvanceResult;
        }
        return { clean: true, upstreamFiles, branchFiles } as BaseAdvanceResult;
      }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
});
