import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runImprovementWorker } from "../../src/jobs.ts";
import { fixture } from "../fixture.ts";

const cli = join(import.meta.dirname, "../../src/guardian.ts");
function scene(t: TestContext) {
  const f = fixture(t);
  const config = join(f.root, "guardian.json");
  const heartbeat = join(f.root, "service.json");
  const state = join(f.root, "guardian");
  const write = (file: string, body: string) => writeFileSync(join(f.repo, file), body);
  const enabled = { service: "demo", at: new Date(0).toISOString(), status: "active" };
  writeFileSync(heartbeat, JSON.stringify(enabled));
  mkdirSync(join(f.repo, "test"));
  write("scheduler.cjs", "module.exports = () => false;\n");
  write("reproduce.cjs", `process.exit(require("./scheduler.cjs")()?0:1)`);
  write(
    "executor.cjs",
    `
    const fs=require("node:fs");
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    if (process.env.GITLAB_TOKEN || process.env.SSH_AUTH_SOCK || fs.existsSync(${JSON.stringify(f.repo)}) ||
      fs.existsSync(${JSON.stringify(f.data)}) || !req.fault || req.recursive!==false) process.exit(53);
    fs.writeFileSync("scheduler.cjs","module.exports = () => true;\\n");
    fs.mkdirSync("test",{recursive:true});
    fs.writeFileSync("test/fix.cjs","require('node:assert').equal(require('../scheduler.cjs')(),true);\\n");
  `,
  );
  write(
    "review.cjs",
    `
    const fs=require("node:fs");
    try {fs.writeFileSync("scheduler.cjs","unsafe");process.exit(7)}catch{}
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    console.log(JSON.stringify({approved:true,patch:req.patch}));
  `,
  );
  f.git("add", ".");
  f.git("commit", "-qm", "simulate dispatch failure");
  const revision = f.git("rev-parse", "HEAD");
  const policy = {
    service: "demo",
    enabled: true,
    authorizeExternal: true,
    fault: "dispatcher",
    source: f.repo,
    revision,
    state,
    heartbeat,
    probe: [process.execPath, "-e", "process.exit(1)"],
    maxAgeSeconds: 1,
    timeoutSeconds: 10,
    repairPaths: ["scheduler.cjs"],
    executor: ["node", "executor.cjs"],
    reproduce: ["node", "reproduce.cjs"],
    regression: "test/fix.cjs",
    test: ["node", "test/fix.cjs"],
    checks: [
      ["node", "reproduce.cjs"],
      ["node", "test/fix.cjs"],
    ],
    review: ["node", "review.cjs"],
  };
  const configure = (overrides: object = {}) =>
    writeFileSync(config, JSON.stringify({ ...policy, ...overrides }), { mode: 0o600 });
  configure();
  const invoke = () => {
    const output = join(f.root, "guardian-out");
    const r = spawnSync(process.execPath, [cli, "--config", config, "--once"], {
      cwd: f.root,
      env: { ...f.env, GITLAB_TOKEN: "forbidden" },
      timeout: 20000,
      encoding: "utf8",
    });
    writeFileSync(output, r.stdout ?? "");
    assert.ok(r.stdout, r.stderr || String(r.error));
    return JSON.parse(r.stdout);
  };
  return { ...f, config, policy, configure, enabled, invoke };
}

test("independent guardian bypasses a dead dispatcher and a saturated pool, reproduces red then green and emits one reviewed patch across restarts", (t) => {
  const f = scene(t);
  const result = f.invoke();
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.path, "external");
  assert.equal(result.attempts, 1);
  assert.deepEqual(result.steps, [
    "reproduced",
    "generated",
    "regression-failed-before",
    "repaired",
    "regression-passed",
    "checks-passed",
    "reviewed",
  ]);
  assert.match(readFileSync(result.patch, "utf8"), /test\/fix.cjs/);
  assert.match(readFileSync(result.rollback, "utf8"), /scheduler.cjs/);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(existsSync(f.data), false);
  assert.deepEqual(f.invoke(), result);
  assert.ok(readdirSync(f.policy.state).length);
});

test("disabled, ambiguous and unapproved service states never launch an external executor", (t) => {
  const f = scene(t);
  f.configure({ authorizeExternal: false });
  assert.equal(f.invoke().status, "alert");
  f.configure({ enabled: false });
  assert.equal(f.invoke().status, "disabled");
  f.configure();
  writeFileSync(f.policy.heartbeat, JSON.stringify({ ...f.enabled, status: "stopped" }));
  assert.equal(f.invoke().status, "disabled");
  writeFileSync(f.policy.heartbeat, "{}");
  assert.equal(f.invoke().status, "alert");
  assert.ok(existsSync(join(f.policy.state, "alerts.ndjson")));
  assert.equal(f.git("status", "--porcelain"), "");
});

test("a failing fallback, an unavailable command and timeouts all stop after one attempt", (t) => {
  for (const executor of [
    ["node", "-e", "process.exit(8)"],
    ["missing-executor"],
    ["node", "-e", "setInterval(()=>{},500)"],
  ]) {
    const f = scene(t);
    f.configure({ executor, timeoutSeconds: 2 });
    const failed = f.invoke();
    assert.equal(failed.status, "alert", JSON.stringify(failed));
    assert.equal(failed.attempts, 1);
    assert.deepEqual(f.invoke(), failed);
    assert.ok(existsSync(join(f.policy.state, "alerts.ndjson")));
  }
});

test("an authorized normal worker that reproduces the fault releases its only permit before the one external repair", async (t) => {
  const f = scene(t);
  const { supervise } = await import("../../src/guardian.ts");
  const fault = "a".repeat(64);
  const params = {
    fault,
    authorizeNormal: true,
    normalExecutor: ["node", "-e", "process.exit(1)"],
    probe: [process.execPath, "-e", "process.exit(0)"],
    maxAgeSeconds: 60,
  };
  f.configure(params);
  writeFileSync(f.policy.heartbeat, JSON.stringify({ ...f.enabled, at: new Date().toISOString() }));
  const normal = await supervise(f.config, fault, undefined, [], runImprovementWorker);
  assert.equal(normal.path, "normal");
  assert.equal(normal.status, "alert");
  assert.equal(normal.pid, undefined);
  assert.ok(normal.worker?.receipt);
  assert.deepEqual(await supervise(f.config, fault), normal);
  const result = f.invoke();
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.path, "external");
  assert.deepEqual(f.invoke(), result);
});

test("a repeated incident produces one independent improvement with one configured worker and no recursive task", async (t) => {
  const { lab, ticket } = await import("../fixture.ts");
  const f = scene(t);
  const task = lab(t, [ticket(1), ticket(2)], {
    coordinator: { mode: "adaptive" },
    maxWorkers: 1,
    pollSeconds: 1,
  });
  task.setup(`if(stage==="implement")reply({summary:"blocked",gaps:["missing input"]});`);
  task.cli("run", "--issue", "1");
  const fault = JSON.parse(task.cli("coordinator", "1", "--json")).records[0].signature;
  f.configure({
    service: "dev/notes",
    fault,
    heartbeat: task.data + "/scheduler.json",
    authorizeNormal: true,
    normalExecutor: ["node", "executor.cjs"],
    probe: [process.execPath, "-e", "process.exit(0)"],
    maxAgeSeconds: 60,
  });
  task.configure({
    coordinator: { mode: "adaptive", improvement: { signature: fault, policy: f.config } },
  });
  task.cli("run", "--issue", "2");
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [task.cliEntry, "run", "--watch"], {
    cwd: task.repo,
    env: task.env,
    stdio: "ignore",
  });
  const ended = once(child, "exit");
  try {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const center = JSON.parse(task.cli("coordinator", "--json"));
      const result = center.improvements[0];
      if (result?.status === "verified") {
        assert.equal(result.path, "normal");
        assert.ok(result.worker?.receipt);
        const job = JSON.parse(
          readFileSync(
            join(
              f.policy.state,
              readdirSync(f.policy.state).find((n) => n.length === 64)!,
              "normal",
              "worker",
              "job.json",
            ),
            "utf8",
          ),
        );
        assert.equal(job.stage, "improve");
        assert.equal(job.head, f.policy.revision);
        assert.equal(job.key, result.worker.key);
        assert.equal(center.tasks.length, 2);
        assert.equal(task.requests().length, 4);
        assert.equal(center.improvements.length, 1);
        return;
      }
      if (result?.status === "alert") assert.fail(result.reason);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.fail("no verified improvement");
  } finally {
    child.kill("SIGTERM");
    await ended;
  }
});

test("the repair cannot rewrite its reviewer or inject unreviewed ignored files", (t) => {
  for (const payload of [
    'fs.writeFileSync("review.cjs", "process.exit(0)")',
    'fs.writeFileSync(".gitignore","bad.cjs");fs.writeFileSync("bad.cjs","secret")',
    'fs.symlinkSync("/tmp","src")',
    'fs.writeFileSync("reproduce.cjs","process.exit(0)")',
  ]) {
    const f = scene(t);
    f.configure({
      executor: ["node", "-e", 'require("./executor.cjs"); const fs=require("node:fs");' + payload],
    });
    const outcome = f.invoke();
    assert.equal(outcome.status, "alert", payload);
    assert.equal(outcome.attempts, 1);
    assert.ok(!outcome.patch);
    assert.equal(f.git("status", "--porcelain"), "");
  }
});

test("a restart checks the rollback digest and cannot accept a tampered patch pair", (t) => {
  const f = scene(t);
  const result = f.invoke();
  assert.equal(result.status, "verified");
  writeFileSync(result.rollback, "tampered");
  const next = f.invoke();
  assert.equal(next.status, "alert");
  assert.match(next.reason, /证据失配/);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("unknown liveness of an earlier attempt blocks both paths after restart", async (t) => {
  const f = scene(t);
  f.configure({ executor: ["node", "-e", "process.exit(1)"] });
  const result = f.invoke();
  const root = join(
    f.policy.state,
    readdirSync(f.policy.state).find((x) => x.length === 64)!,
  );
  writeFileSync(
    join(root, "external.json"),
    JSON.stringify({ ...result, status: "attempting", pid: 9999999 }),
  );
  const retried = f.invoke();
  assert.equal(retried.status, "alert");
  assert.match(retried.reason, /禁止重试/);
  assert.equal(retried.attempts, 1);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an ambiguous normal supervisor exit never authorizes a competing external executor", async (t) => {
  const f = scene(t);
  const { supervise } = await import("../../src/guardian.ts");
  const fault = "b".repeat(64);
  f.configure({
    fault,
    authorizeNormal: true,
    normalExecutor: ["node", "executor.cjs"],
    probe: [process.execPath, "-e", "process.exit(0)"],
    maxAgeSeconds: 90,
  });
  writeFileSync(f.policy.heartbeat, JSON.stringify({ ...f.enabled, at: new Date().toISOString() }));
  const result = await supervise(f.config, fault, undefined, [], async () => {
    throw Error("missing receipt");
  });
  assert.equal(result.status, "alert");
  assert.equal(result.uncertain, true);
  const fallback = f.invoke();
  assert.equal(fallback.status, "alert");
  assert.equal(fallback.attempts, 0);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an external restart checks the normal worker receipt, output and authorization before falling back", async (t) => {
  const f = scene(t);
  const { supervise } = await import("../../src/guardian.ts");
  const fault = "c".repeat(64);
  f.configure({
    fault,
    authorizeNormal: true,
    normalExecutor: ["node", "-e", "process.exit(1)"],
    probe: [process.execPath, "-e", "process.exit(0)"],
    maxAgeSeconds: 90,
  });
  writeFileSync(f.policy.heartbeat, JSON.stringify({ ...f.enabled, at: new Date().toISOString() }));
  const result = await supervise(f.config, fault, undefined, [], runImprovementWorker);
  assert.equal(result.status, "alert");
  assert.equal(result.worker?.ok, false);
  const root = join(
    f.policy.state,
    readdirSync(f.policy.state).find((x) => x.length === 64)!,
  );
  for (const file of ["stdout.log", "input", "job.json", "exit.json"]) {
    const path = join(root, "normal", "worker", file);
    const original = readFileSync(path);
    writeFileSync(path, "{}");
    const fallback = f.invoke();
    assert.equal(fallback.status, "alert", file);
    assert.equal(fallback.attempts, 0);
    assert.ok(!existsSync(join(root, "external.json")));
    writeFileSync(path, original);
  }
  assert.equal(f.invoke().status, "verified");
});

test("an already verified repair is reported by the independent guardian and never recreated", async (t) => {
  const f = scene(t);
  const { supervise } = await import("../../src/guardian.ts");
  const fault = "d".repeat(64);
  f.configure({
    fault,
    authorizeNormal: true,
    normalExecutor: ["node", "executor.cjs"],
    probe: [process.execPath, "-e", "process.exit(0)"],
    maxAgeSeconds: 90,
  });
  writeFileSync(f.policy.heartbeat, JSON.stringify({ ...f.enabled, at: new Date().toISOString() }));
  const result = await supervise(f.config, fault, undefined, [], runImprovementWorker);
  assert.equal(result.status, "verified");
  assert.deepEqual(f.invoke(), result);
  writeFileSync(result.rollback!, "changed");
  assert.equal(f.invoke().status, "alert");
});
