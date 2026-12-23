import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentCommand, agentEnvironment, executionEnvironment } from "../src/harness.ts";
import { bwrapCommand, probeSandbox, resolveGitDirs } from "../src/sandbox.ts";
import { lab, ticket } from "./fixture.ts";

test("bwrapCommand enforces unshared namespaces, clean env, worktree-only writes and read-only .git", (t) => {
  const f = lab(t, [ticket(1)]);
  const wt = mkdtempSync(join(tmpdir(), "ronde-wt-test-"));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  // Simulate a linked worktree .git file pointing to the main repo's gitdir.
  f.git("worktree", "add", "--detach", wt, "HEAD");
  const dirs = resolveGitDirs(wt);
  assert.ok(dirs?.gitFileOrDir);
  assert.ok(dirs?.commonDir);

  const args = bwrapCommand(["node", "-e", "true"], {
    worktree: wt,
    writable: true,
    readOnlyPaths: ["README.md"],
    env: { FOO: "bar" },
  });
  assert.equal(args[0], "/usr/bin/bwrap");
  assert.ok(args.includes("--unshare-all"));
  assert.ok(args.includes("--clearenv"));
  assert.ok(args.includes("--new-session"));
  assert.ok(args.includes("--die-with-parent"));
  assert.ok(!args.includes(process.env.HOME ?? "/home/nonexistent"));
  // Worktree is writable; .git and commonDir are read-only; readOnlyPaths are read-only.
  const idxBind = args.indexOf("--bind");
  assert.ok(idxBind >= 0);
  assert.equal(args[idxBind + 1], args[idxBind + 2]);
  const roPairs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ro-bind") roPairs.push(args[i + 1] + "->" + args[i + 2]);
  }
  assert.ok(roPairs.some((p) => p.endsWith("/.git")));
  assert.ok(roPairs.some((p) => p.includes(dirs!.commonDir!)));
  assert.ok(roPairs.some((p) => p.endsWith("/README.md")));
  assert.deepEqual(args.slice(-4), ["--", "node", "-e", "true"]);
});

test("executionEnvironment strips forge tokens, MCP keys, SSH agents and cloud credentials", () => {
  const prev = { ...process.env };
  try {
    process.env.GH_TOKEN = "secret";
    process.env.GITLAB_TOKEN = "secret";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh.sock";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    process.env.OPENAI_API_KEY = "openai-secret";
    process.env.MCP_SECRET = "mcp-secret";
    const checkEnv = executionEnvironment("check");
    for (const k of [
      "GH_TOKEN",
      "GITLAB_TOKEN",
      "SSH_AUTH_SOCK",
      "AWS_SECRET_ACCESS_KEY",
      "OPENAI_API_KEY",
      "MCP_SECRET",
    ]) {
      assert.equal(checkEnv[k], undefined, "leaked " + k);
    }
    const agentEnv = executionEnvironment("agent");
    assert.equal(agentEnv.GH_TOKEN, undefined);
    assert.equal(agentEnv.SSH_AUTH_SOCK, undefined);
    assert.equal(agentEnv.OPENAI_API_KEY, "openai-secret");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
});

test("Pi and OpenCode never receive host bash until agent tool calls run inside bwrap", () => {
  const pi = { driver: "pi" as const, command: ["pi"] as const };
  const oc = { driver: "opencode" as const, command: ["opencode"] as const };

  for (const flag of [false, true]) {
    for (const writable of [false, true]) {
      const piCmd = agentCommand(pi, writable, [], flag);
      assert.equal(piCmd[piCmd.indexOf("--tools") + 1]!.includes("bash"), false);
      const ocCfg = JSON.parse(agentEnvironment(oc, writable, flag)!.OPENCODE_CONFIG_CONTENT!);
      assert.equal(ocCfg.permissions.some((p: { action: string }) => p.action === "bash"), false);
    }
  }
});

test("doctor reports actual OS sandbox isolation level honestly", (t) => {
  const f = lab(t, [], { checks: [{ name: "ok", command: [process.execPath, "-e", "true"] }] });
  writeFileSync(join(f.repo, "dummy"), "ok");
  const report = JSON.parse(f.cli("doctor", "--json"));
  const entry = report.results.find((r: { name: string }) => r.name === "sandbox");
  assert.ok(entry, "missing sandbox diagnostic entry");
  const expected = probeSandbox("auto");
  assert.equal(entry.ok, true);
  assert.equal(entry.message, expected.reason);
});
