import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { attempt, problem } from "./errors.ts";
import { checked } from "./process.ts";

type Entry = { name: string; oid: string; flag: string; link?: string };
function changed(entry: Entry) {
  return problem(
    "Git 索引标记 " + entry.flag + " 隐藏了未提交的改动或无法核对的文件，请检查 " + entry.name,
  );
}

function inspect(root: string, row: string, absent: Entry[]): Entry | undefined {
  const match = /^([hSs]) (\d+) ([0-9a-f]+) 0\t(.+)$/s.exec(row);
  if (!match) throw problem("无法核对 Git 索引记录");
  const [, tag, mode, oid, name] = match;
  const entry: Entry = {
    name: name!,
    oid: oid!,
    flag:
      tag === "h"
        ? "assume-unchanged"
        : tag === "S"
          ? "skip-worktree"
          : "skip-worktree 和 assume-unchanged",
  };
  const file = join(root, entry.name);
  try {
    // An omitted sparse path has no working copy to compare. Never
    // follow a replaced directory outside the checkout or hash its files.
    const parent = dirname(file);
    if (realpathSync(parent) !== parent) throw changed(entry);
    const stat = lstatSync(file);
    if (mode === "120000" && stat.isSymbolicLink()) return { ...entry, link: readlinkSync(file) };
    if (!stat.isFile() || !["100644", "100755"].includes(mode!)) throw changed(entry);
    if (process.platform !== "win32" && !!(stat.mode & 0o100) !== (mode === "100755"))
      throw changed(entry);
    return entry;
  } catch (e) {
    if (tag !== "h" && (e as NodeJS.ErrnoException).code === "ENOENT") {
      absent.push(entry);
      return;
    }
    throw changed(entry);
  }
}

// Git status and git add both trust assume-unchanged and skip-worktree.
// Verify the bytes Git would store, including clean filters, without
// clearing either bit in a user's index. Only retain exceptional paths.
export const verifyIndex = Effect.fn("git.verifyIndex")(function* (cwd: string) {
  const flagged = yield* checked(["git", "ls-files", "-v", "--stage", "-z"], {
    cwd,
    keepNulRecord: (line) => /^[hSs] /.test(line),
  });
  if (!flagged) return;
  const absent: Entry[] = [];
  const entries = yield* attempt(() => {
    const root = realpathSync(cwd);
    return flagged
      .split("\0")
      .filter(Boolean)
      .map((row) => inspect(root, row, absent))
      .filter((e) => e !== undefined);
  });
  if (absent.length) {
    const sparse = yield* checked(
      ["git", "config", "--bool", "--default=false", "core.sparseCheckout"],
      { cwd },
    );
    if (sparse !== "true") return yield* changed(absent[0]!);
    // A missing path is normal only if the current sparse definition
    // actually excludes it. A manually hidden deletion still needs attention.
    const expected = yield* checked(["git", "sparse-checkout", "check-rules", "-z"], {
      cwd,
      input: absent.map((e) => e.name + "\0").join(""),
    }).pipe(
      // Git < 2.40 lacks check-rules; cone mode returns the included top-level
      // paths, which is enough to distinguish omitted paths from deletions.
      Effect.catch(() =>
        Effect.gen(function* () {
          const cone = yield* checked(
            ["git", "config", "--bool", "--default=false", "core.sparseCheckoutCone"],
            { cwd },
          );
          if (cone !== "true") {
            return yield* problem("无法核对稀疏检出范围，请检查 git sparse-checkout check-rules");
          }
          const listed = yield* checked(["git", "sparse-checkout", "list"], { cwd });
          const dirs = listed.split(/\r?\n/).filter(Boolean);
          const atRisk = absent.filter((entry) =>
            dirs.some((dir) => entry.name === dir || entry.name.startsWith(dir + "/")),
          );
          return atRisk.map((entry) => entry.name + "\0").join("");
        }),
      ),
    );
    if (expected) {
      const first = expected.split("\0", 1)[0];
      return yield* changed(absent.find((e) => e.name === first) ?? absent[0]!);
    }
  }
  const regular: Entry[] = [];
  for (const entry of entries) {
    if (entry.link === undefined) {
      regular.push(entry);
      continue;
    }
    const actual = yield* checked(["git", "hash-object", "--stdin"], { cwd, input: entry.link });
    if (actual !== entry.oid) return yield* changed(entry);
  }
  for (let i = 0; i < regular.length; i += 64) {
    const batch = regular.slice(i, i + 64);
    const hashes = yield* checked(
      ["git", "hash-object", "--", ...batch.map((entry) => entry.name)],
      { cwd },
    );
    const rows = hashes.split("\n");
    for (const [index, entry] of batch.entries())
      if (rows[index] !== entry.oid) return yield* changed(entry);
  }
});
