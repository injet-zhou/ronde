import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  fsyncSync,
  openSync,
  unlinkSync,
  lstatSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";

export function digest(data: unknown) {
  return digestText(JSON.stringify(data));
}
export function digestText(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function jsonText(data: unknown) {
  return JSON.stringify(data, null, 2) + "\n";
}
export function writeJson(path: string, data: unknown) {
  writePrivate(path, jsonText(data));
}

// A report can contain thousands of items. Publish complete files only and
// never require one contiguous buffer for every task's evidence.
export function writePrivate(path: string, content: string | Iterable<string>) {
  const tmp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      if (typeof content === "string") writeFileSync(fd, content);
      else {
        let batch = "";
        for (const part of content) {
          batch += part;
          if (batch.length >= 64 * 1024) {
            writeFileSync(fd, batch);
            batch = "";
          }
        }
        if (batch) writeFileSync(fd, batch);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* The original write or rename error is more useful. */
    }
    throw error;
  }
}
export function readText(path: string, limit = 8 * 1024 * 1024) {
  if (statSync(path).size > limit) throw new Error("文件过大 " + path);
  return readFileSync(path, "utf8");
}

// Hash logs incrementally. Bound the watcher's cache and include ctime so even
// same-size edits with restored modification dates are detected.
const cache = new Map<string, { id: string; hash: string }>();
function fileId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("不是常规文件 " + path);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

export async function checksum(path: string) {
  const id = fileId(path);
  const known = cache.get(path);
  if (known?.id === id) return known.hash;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (fileId(path) !== id) throw new Error("取证期间文件有变更 " + path);
  const value = hash.digest("hex");
  if (cache.size >= 2048) cache.clear();
  cache.set(path, { id, hash: value });
  return value;
}
