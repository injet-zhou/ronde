import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireDaemonLock, daemonPaths, sendDaemon, startDaemon, type DaemonCommand } from "../src/daemon.ts";
import { lab, ticket } from "./fixture.ts";

test("only a confirmed dead daemon permits reclaiming its lock", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ronde-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { lockPath, socketPath } = daemonPaths(dir);
  const acquire = () => acquireDaemonLock(lockPath, socketPath);
  for (const partial of ["", '{"pid":', "{}", '{"pid":0}']) {
    writeFileSync(lockPath, partial);
    assert.throws(acquire);
    assert.equal(readFileSync(lockPath, "utf8"), partial);
  }
  writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, stamp: "dead" }));
  const release = acquire();
  assert.throws(acquire, /PID/);
  release();
  assert.equal(existsSync(lockPath), false);
});

function invokeAsync(f: ReturnType<typeof lab>, ...args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [f.cliEntry, ...args], {
      cwd: f.repo,
      env: f.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("daemon exposes a single-writer socket and routes commands with results/errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ronde-daemon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen: DaemonCommand[] = [];
  const daemon = await startDaemon(dir, {
    active: () => 0,
    limit: () => 4,
    stop: () => {},
    command: async (command) => {
      seen.push(command);
      if (command.kind === "retry" && command.issue === 99) throw Error("retry blocked");
      return { handled: command.kind };
    },
  });
  t.after(() => daemon.close());
  assert.deepEqual(daemonPaths(dir).socketPath, daemon.paths.socketPath);
  const ping = await sendDaemon(dir, { op: "ping" });
  assert.equal(ping?.ok, true);
  const routed = await sendDaemon(dir, {
    op: "command",
    command: { kind: "pause", issue: 3, revision: "7" },
  });
  assert.equal(routed?.ok, true);
  assert.deepEqual(seen[0], { kind: "pause", issue: 3, revision: "7" });
  const failed = await sendDaemon(dir, {
    op: "command",
    command: { kind: "retry", issue: 99 },
  });
  assert.equal(failed?.ok, false);
  if (failed && !failed.ok) assert.match(failed.error, /retry blocked/);
  await assert.rejects(() => startDaemon(dir, { active: () => 0, limit: () => 1, stop: () => {} }));
});

test("CLI mutation commands route through a running daemon socket instead of opening SQLite", async (t) => {
  const f = lab(t, [ticket(1)]);
  const seen: DaemonCommand[] = [];
  const daemon = await startDaemon(f.data, {
    active: () => 0,
    limit: () => 2,
    stop: () => {},
    command: async (command) => {
      seen.push(command);
      if (command.kind === "pause" && command.issue === 2) throw Error("pause denied");
      return undefined;
    },
  });
  t.after(() => daemon.close());
  assert.equal((await invokeAsync(f, "pause", "1", "--revision", "4")).status, 0);
  assert.equal((await invokeAsync(f, "answer", "1", "yes", "--version", "2")).status, 0);
  assert.deepEqual(seen[0], { kind: "pause", issue: 1, revision: "4" });
  assert.equal(seen[1]?.kind, "answer");
  if (seen[1]?.kind === "answer") {
    assert.deepEqual(seen[1].answers, ["yes"]);
    assert.equal(seen[1].version, "2");
  }
  const failed = await invokeAsync(f, "pause", "2", "--revision", "4");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /pause denied/);
});

test("a watching daemon executes routed CLI mutations against its live project", async (t) => {
  const f = lab(t, [ticket(1)], { coordinator: { mode: "pilot" } });
  const child = spawn(process.execPath, [f.cliEntry, "run", "--watch", "--plan", "--json"], {
    cwd: f.repo,
    env: f.env,
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  const { daemonPaths } = await import("../src/daemon.ts");
  const socket = daemonPaths(f.data).socketPath;
  for (let i = 0; i < 200 && !existsSync(socket); i++) await pause(25);
  assert.ok(existsSync(socket), "watch daemon socket did not appear");
  let task;
  for (let i = 0; i < 200; i++) {
    const shown = await invokeAsync(f, "show", "1", "--json");
    if (shown.status === 0 && shown.stdout.trim()) {
      task = JSON.parse(shown.stdout);
      break;
    }
    await pause(25);
  }
  assert.ok(task, "watch did not sync the issue");
  const paused = await invokeAsync(f, "pause", "1", "--revision", String(task.revision));
  assert.equal(paused.status, 0, paused.stderr);
  const after = JSON.parse((await invokeAsync(f, "show", "1", "--json")).stdout);
  assert.equal(after.intent?.mode, "paused");
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
});
