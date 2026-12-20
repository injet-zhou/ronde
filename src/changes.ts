import { execFileSync } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { checksum, digest } from "./files.ts";
import { withoutMcpEnvironment } from "./harness.ts";

// A controller can crash between a Worker exit and git add/commit. Bind the
// receipt to file bytes relative to its starting revision, independent of
// whether some or all of those files have already been staged.
export async function changesSince(cwd: string, parent: string) {
  const files = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: withoutMcpEnvironment(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000,
    })
      .split("\0")
      .filter(Boolean);
  const names = new Set([
    ...files(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      parent,
      "--",
    ),
    ...files("ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  const root = realpathSync(cwd);
  const manifest = [];
  for (const name of [...names].sort()) {
    const file = join(root, name);
    try {
      // A formerly tracked directory can have been replaced by a symlink.
      // Never follow that link to read files outside this worktree.
      const folder = dirname(file);
      if (realpathSync(folder) !== folder || !file.startsWith(root + sep)) {
        manifest.push([name, null]);
        continue;
      }
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) manifest.push([name, "link", readlinkSync(file)]);
      else if (stat.isFile()) manifest.push([name, stat.mode & 0o111, await checksum(file)]);
      else if (stat.isDirectory()) manifest.push([name, "directory"]);
      else throw new Error("无法核对非常规文件 " + name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      manifest.push([name, null]);
    }
  }
  return digest(manifest);
}
