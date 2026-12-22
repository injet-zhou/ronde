import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { Project } from "./config.ts";
import { attempt } from "./errors.ts";
import { Store } from "./store.ts";
import { runProcess } from "./process.ts";
import { executionEnvironment } from "./harness.ts";

export type BranchPair = { order: [number, number]; heads: [string, string] };
export type Conflict = BranchPair & { at: string; files: string[]; unavailable?: true };

// merge-tree writes anonymous objects. Direct them to scratch, with access
// to the pinned commits but no changes to refs, indexes or working trees.
export const checkIntegrationOrder = Effect.fn("coordinator.integration")(function* (
  p: Project,
  stop: AbortSignal,
) {
  if (!p.coordinator || stop.aborted) return;
  const db = yield* Store;
  const pairs = yield* attempt(() => db.coordination.pairs());
  if (!pairs.length) return;
  yield* Effect.acquireUseRelease(
    attempt(() => mkdtempSync(join(tmpdir(), "ronde-objects-"))),
    (scratch) =>
      Effect.forEach(
        pairs,
        (pair) =>
          Effect.gen(function* () {
            if (stop.aborted || p.configChanged.aborted) return;
            const output = yield* runProcess(
              [
                "git",
                "merge-tree",
                "--write-tree",
                "--name-only",
                "--no-messages",
                "-z",
                ...pair.heads,
              ],
              {
                cwd: p.root,
                timeoutMs: 10000,
                env: {
                  ...executionEnvironment("check"),
                  GIT_OBJECT_DIRECTORY: scratch,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(
                    join(dirname(p.data), "objects"),
                  ),
                  GIT_NO_LAZY_FETCH: "1",
                },
              },
            ).pipe(Effect.catch(() => Effect.succeed({ code: -1, stdout: "" })));
            const files = output.stdout.split("\0").slice(1).filter(Boolean);
            const conflict: Conflict = {
              ...pair,
              at: new Date().toISOString(),
              files,
              ...(output.code === 0 || (output.code === 1 && files.length)
                ? {}
                : { unavailable: true }),
            };
            yield* attempt(() => db.coordination.integration(conflict));
          }),
        { concurrency: 2, discard: true },
      ),
    (dir) => Effect.sync(() => rmSync(dir, { force: true, recursive: true })),
  );
});
