import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join, dirname } from "node:path";
import type { Project } from "./config.ts";
import type { TaskView } from "./model.ts";
import { requirements } from "./protocol.ts";

export function evidenceFolder(p: Project, n: number, dir: string) {
  const root = join(p.data, "evidence", String(n));
  return (
    dirname(dir) === root &&
    [dirname(root), root, dir].every((path) => lstatSync(path).isDirectory())
  );
}

export function withLog<T>(
  dir: string,
  name: string,
  read: (fd: number, size: number, inode: number) => T,
) {
  const file = join(dir, name);
  try {
    if (!lstatSync(file).isFile()) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      return read(fd, stat.size, stat.ino);
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}

// A disposable projection, never a verdict. Only native commentary or a
// dedicated stderr line from an adapter may advance the counter. Ignore tool
// output, unknown IDs, repeated markers and incomplete or oversized lines.
export function coverageReader(p: Project, task: TaskView) {
  if (
    !task.running ||
    !task.spec ||
    task.pending?.kind !== "agent" ||
    (task.phase !== "maintain" && task.phase !== "verify")
  )
    return;
  const { dir, driver } = task.pending;
  const allowed = new Set(requirements(task.spec).map((r) => r.id));
  const id = task.issue.number;
  const reported = new Set<string>();
  let offset = 0,
    inode = 0;
  let partial: string | undefined = "";
  const consume = (line: string) => {
    if (!line.includes("RONDE_COVERAGE")) return;
    if (driver === "codex") {
      try {
        const event = JSON.parse(line);
        if (
          event?.type !== "item.completed" ||
          event.item?.type !== "agent_message" ||
          typeof event.item.text !== "string"
        )
          return;
        line = event.item.text;
      } catch {
        return;
      }
    }
    const marker = /^RONDE_COVERAGE ((?:[A-Z]\d+)(?: [A-Z]\d+)*)$/.exec(line.trim());
    if (marker) for (const item of marker[1]!.split(" ")) if (allowed.has(item)) reported.add(item);
  };
  return () => {
    try {
      if (!evidenceFolder(p, id, dir)) return;
    } catch {
      return;
    }
    return withLog(dir, driver === "codex" ? "stdout.log" : "stderr.log", (fd, size, ino) => {
      if (inode !== ino || size < offset) {
        inode = ino;
        offset = 0;
        partial = "";
        reported.clear();
      }
      if (offset < size) {
        const buf = Buffer.alloc(Math.min(size - offset, 256 * 1024));
        const bytes = readSync(fd, buf, 0, buf.length, offset);
        offset += bytes;
        const lines = buf.toString("utf8", 0, bytes).split("\n");
        for (const [i, part] of lines.entries()) {
          if (partial !== undefined)
            partial = partial.length + part.length > 8192 ? undefined : partial + part;
          if (i < lines.length - 1) {
            if (partial) consume(partial);
            partial = "";
          }
        }
      }
      return { id, total: allowed.size, reported: reported.size };
    });
  };
}
