import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentCommand, agentEnvironment, executionEnvironment } from "../src/harness.ts";
import { bwrapCommand, probeSandbox, resolveGitDirs } from "../src/sandbox.ts";
import { bridgeTools, sandboxBridgeServer } from "../src/tool-bridge.ts";
import { buildAgentInstructions } from "../src/agent.ts";
import { load, locate } from "../src/config.ts";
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
      assert.equal(
        ocCfg.permissions.some((p: { action: string }) => p.action === "bash"),
        false,
      );
    }
  }
});

test("Pi/OpenCode implementer gets one sandboxed check bridge instead of host bash", async (t) => {
  const f = lab(t, [], {
    checks: [
      { name: "setup", command: [process.execPath, "-e", "true"], kind: "setup" },
      { name: "unit", command: [process.execPath, "-e", 'console.log("BRIDGE_OK")'] },
      { name: "fail", command: [process.execPath, "-e", "process.exit(1)"] },
    ],
  });
  const p = load(locate(f.repo));
  const server = sandboxBridgeServer(p, true);
  assert.ok(server);
  assert.deepEqual(
    server!.checks.map((c) => c.name),
    ["unit", "fail"],
    "setup commands are not exposed to the implement Worker",
  );
  assert.equal(server!.tools.length, 1);
  const tools = bridgeTools(server!, f.repo, new AbortController().signal);
  assert.equal(tools.list[0]!.name, "run_check");
  assert.deepEqual(tools.list[0]!.inputSchema.properties.name.enum, ["unit", "fail"]);
  const ok = await tools.call("run_check", { name: "unit" });
  assert.equal(ok.isError, false);
  assert.match(ok.content[0]!.text, /BRIDGE_OK/);
  assert.match(ok.content[0]!.text, /check: unit/);
  const bad = await tools.call("run_check", { name: "fail" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /exit: 1/);
  await assert.rejects(() => tools.call("run_check", { name: "rm -rf /" }));
  await assert.rejects(() => tools.call("bash", {}));

  const instructions = buildAgentInstructions(
    { driver: "pi", command: ["pi"], model: null, sources: {} as never },
    "implement",
    "",
    { hasServers: true, sandboxCheck: true },
  );
  assert.match(instructions, /run_check/);
  assert.doesNotMatch(instructions, /host bash|host shell.*allowed/i);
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
