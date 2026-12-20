import { readFileSync } from "node:fs";
import { join } from "node:path";
export function birth(pid: number) {
  if (process.platform !== "linux") return "";
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? "zombie" : (fields[19] ?? "");
  } catch {
    return "";
  }
}

export function alive(pid: number, stamp: string) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  const now = birth(pid);
  return now !== "zombie" && (!stamp || now === stamp);
}

export function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

// Only used for lease liveness. Never signal a PID read from a file.
export function orphanAlive(dir?: string) {
  if (!dir) return false;
  try {
    const { pid, stamp } = JSON.parse(readFileSync(join(dir, "command.json"), "utf8"));
    return typeof stamp === "string" && alive(pid, stamp);
  } catch {
    return false;
  }
}
