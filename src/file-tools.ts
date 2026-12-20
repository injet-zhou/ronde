import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

// A lexical prefix alone does not constrain a file tool. Check each path
// component, including symlinks to directories and the worktree .git file.
// Missing paths are allowed so the worker can create new files.
export function worktreePath(cwd: string, input: unknown) {
  if (typeof input !== "string" || input.includes("\0")) return;
  try {
    const path = resolve(cwd, input);
    const rel = relative(cwd, path);
    if (isAbsolute(rel)) return;
    let dir = cwd;
    for (const part of rel.split(sep)) {
      if (part === ".." || part.toLowerCase() === ".git") return;
      dir = join(dir, part);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory() && !stat.isFile()) return;
    }
    return path;
  } catch {
    return;
  }
}
