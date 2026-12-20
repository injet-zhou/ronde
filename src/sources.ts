import { Effect } from "effect";
import { lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { attempt, problem } from "./errors.ts";
import { git } from "./git.ts";
import type { Task } from "./model.ts";
import { inside } from "./skills.ts";

const invalid = (source: string) => problem("无法确认分析引用的文件或行号 " + source);

// Source locations are relative to the assessment checkout, not the
// eventual PR head. Accept editor and GitHub line notation.
function sourceRef(root: string, source: string) {
  const suffix = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L(\d+))?)$/.exec(source);
  const file = suffix ? source.slice(0, suffix.index) : source;
  const start = Number(suffix?.[1] ?? suffix?.[3] ?? 0);
  const last = Number(suffix?.[4] ?? start);
  const column = Number(suffix?.[2] ?? 1);
  const target = resolve(root, file);
  if (
    isAbsolute(file) ||
    !inside(root, target) ||
    file.includes("\0") ||
    (suffix &&
      (![start, last, column].every((n) => Number.isSafeInteger(n) && n > 0) || last < start))
  )
    throw invalid(source);
  try {
    if (!lstatSync(target).isFile() || !inside(realpathSync(root), realpathSync(target)))
      throw invalid(source);
  } catch {
    throw invalid(source);
  }
  return { file: relative(root, target), target, last, source };
}

export const validateSources = Effect.fn("plan.sources")(function* (
  t: Task,
  sources: readonly string[],
) {
  const files = yield* attempt(() => {
    const unique = new Map<string, ReturnType<typeof sourceRef>>();
    for (const source of sources) {
      const ref = sourceRef(t.worktree, source);
      if ((unique.get(ref.file)?.last ?? -1) < ref.last) unique.set(ref.file, ref);
    }
    return [...unique.values()];
  });
  const listing = yield* git(
    t.worktree,
    "ls-tree",
    "-z",
    "--full-tree",
    t.head!,
    "--",
    ...files.map(({ file }) => ":(literal)" + file),
  );
  const tracked = new Set(
    listing
      .split("\0")
      .filter((row) => /^100(?:644|755) blob /.test(row))
      .map((row) => row.slice(row.indexOf("\t") + 1)),
  );
  for (const ref of files) {
    if (!tracked.has(ref.file)) return yield* invalid(ref.source);
    if (!ref.last) continue;
    yield* Effect.tryPromise({
      try: async () => {
        const stream = await open(ref.target, "r");
        try {
          let line = 0;
          for await (const _ of stream.readLines({ autoClose: false }))
            if (++line === ref.last) return;
          throw invalid(ref.source);
        } finally {
          await stream.close();
        }
      },
      catch: () => invalid(ref.source),
    });
  }
});
