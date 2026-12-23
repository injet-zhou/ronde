import { Effect } from "effect";
import { git } from "./git.ts";
import { skillDirs } from "./config.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { problem } from "./errors.ts";
import type { Task } from "./model.ts";

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
export function repoFile(root: string, name: string) {
  const path = resolve(root, name);
  if (!inside(root, path) || !existsSync(path) || !inside(realpathSync(root), realpathSync(path)))
    throw problem("仓库内缺少必要文件或路径无效 " + name);
  const content = readFileSync(path, "utf8");
  if (!content.trim()) throw problem("必要文件为空 " + name);
  return content;
}

// Read the trusted revision directly. An ignored, untracked file or a symlink
// in the working directory must not take the place of a committed skill.
const trackedText = Effect.fn("git.trackedText")(function* (
  root: string,
  commit: string,
  paths: string[],
) {
  const records = (yield* git(
    root,
    "ls-tree",
    "-zl",
    "--full-tree",
    commit,
    "--",
    ...paths.map((p) => ":(literal)" + p),
  )).split("\0");
  for (const path of paths) {
    const row = records.find((line) => line.slice(line.indexOf("\t") + 1) === path);
    if (!row) continue;
    const [mode, type, hash, size] = row.slice(0, row.indexOf("\t")).trim().split(/\s+/);
    if (
      !hash ||
      !["100644", "100755"].includes(mode!) ||
      type !== "blob" ||
      !(Number(size) > 0 && Number(size) <= 256 * 1024)
    ) {
      return yield* problem("文件须为非空且不超过 256 KiB 的已提交常规文件 " + path);
    }
    const content = yield* git(root, "cat-file", "blob", hash);
    if (!content.trim()) return yield* problem("必要文件为空 " + path);
    return { path, content };
  }
  return undefined;
});

export const committedFile = Effect.fn("git.committedFile")(function* (
  root: string,
  commit: string,
  path: string,
) {
  const file = yield* trackedText(root, commit, [path]);
  if (!file) return yield* problem("指定提交中缺少必要文件 " + path + " · " + commit);
  return file.content;
});

// Keep the adapter's skill payload. The stage schema owns the result contract.
const purposes = {
  reframe: "Use repository terminology to distinguish plausible interpretations of the issue.",
  sharpen: "Identify which unresolved choices would change the acceptance criteria.",
  interrogate: "Look for real inputs that disprove the proposed change.",
  "in-your-own-words": "Restate the user's goal independently of the proposed implementation.",
  "maintain-verification-skill": "Distinguish missing coverage from product regressions.",
};
const bundled = (name: keyof typeof purposes) => ({
  name,
  path: "bundled/" + name,
  content: purposes[name],
});

export const verificationSkill = Effect.fn("verificationSkill")(function* (t: Task, path: string) {
  const name = basename(dirname(path));
  if (!name.startsWith("verify-") || basename(path) !== "SKILL.md")
    return yield* problem("请指定仓库 verify-xxx/SKILL.md");
  return { name, path, content: yield* committedFile(t.worktree, t.head!, path) };
});

export const skill = Effect.fn("skill")(function* (
  t: Task,
  name: Exclude<keyof typeof purposes, "in-your-own-words">,
) {
  const override = yield* trackedText(
    t.worktree,
    t.base!,
    skillDirs.map((dir) => join(dir, name, "SKILL.md")),
  );
  if (override) return { name, ...override };
  return name === "interrogate"
    ? { ...bundled(name), references: [bundled("in-your-own-words")] }
    : bundled(name);
});
