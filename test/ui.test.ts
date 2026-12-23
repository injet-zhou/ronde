import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { load, locate } from "../src/config.ts";
import { controller } from "../src/ui-actions.ts";
import { WorkerPool } from "../src/worker-pool.ts";
import { queueReader, readTask } from "../src/ui-data.ts";
import { args } from "../src/args.ts";
import { alive } from "../src/pids.ts";
import { enableVerify, lab, local, ticket } from "./fixture.ts";
import { green, review, verification, worker } from "./actors.ts";

async function until(ready: () => boolean) {
  for (let n = 0; n < 300; n++) {
    if (ready()) return;
    await pause(50);
  }
  assert.fail("timed out waiting for the task");
}

test("independent Web launches reserve their own intake, preserve grants, and stop only the selected job", async (t) => {
  const f = lab(t, [ticket(31), ticket(32)], {
    maxWorkers: 2,
    mcp: { servers: [{ name: "docs", command: ["docs"], tools: ["search"] }] },
  });
  f.setup(`
    if(stage==="assess"){
      writeFileSync(trace+".started"+issue.number,"");
      const end=Date.now()+20000;
      while(!existsSync(trace+".release"+issue.number)&&Date.now()<end)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30);
      reply(assessment);
    }
  `);
  const p = load(locate(f.repo));
  const api = controller(p);
  const off = { mode: "off", servers: [] };
  const first = { action: "run", id: 31, create: true, mcp: off };
  const a = api.launch(first);
  assert.throws(() => api.launch(first), /已有操作/);
  const b = api.launch({ ...first, id: 32, mcp: { mode: "manual", servers: ["docs"] } });
  try {
    await until(
      () =>
        api.current()?.steps.length === 2 &&
        [31, 32].every((n) => existsSync(f.trace + ".started" + n)),
    );
    assert.equal(readTask(p, 31)!.mcp!.mode, "off");
    assert.equal(readTask(p, 32)!.mcp!.mode, "manual");
    assert.equal(api.jobs().filter((j) => !j.finished).length, 2);
    assert.throws(
      () => api.launch({ action: "run", id: 31, revision: readTask(p, 31)!.revision }),
      /已有操作/,
    );
    api.launch({ action: "stop", job: a.id });
    assert.equal(b.stopping, undefined);
    assert.throws(() => api.launch({ action: "stop", job: a.id }), /无法停止/);
    writeFileSync(f.trace + ".release31", "");
    await until(() => !!a.finished);
    assert.equal(a.error, undefined);
    assert.equal(api.current()?.id, b.id);
    assert.equal(api.current()?.steps.length, 1);
    assert.equal(readTask(p, 32)!.running, true);
    assert.throws(() => api.launch({ action: "stop", job: a.id }), /无法停止/);
    api.launch({ action: "stop", job: b.id });
  } finally {
    api.shutdown();
    for (const n of [31, 32]) writeFileSync(f.trace + ".release" + n, "");
    await until(() => api.taskCount() === 0);
  }
  assert.equal(b.error, undefined);
  assert.deepEqual(
    f
      .requests()
      .map((r) => r.issue.number)
      .sort(),
    [31, 32],
  );
  assert.deepEqual(api.current()?.steps, []);
});

for (const [localLimit, globalLimit] of [
  [1, 3],
  [3, 1],
] as const) {
  test(
    "targeted jobs wait for a free slot without a lease and can be cancelled · " +
      localLimit +
      "/" +
      globalLimit,
    async (t) => {
      const f = lab(t, [ticket(34), ticket(35), ticket(36)], { maxWorkers: localLimit });
      f.cli("sync");
      f.setup(`
      if(issue.number===34){
        const end=Date.now()+20000;
        while(!existsSync(trace+".release")&&Date.now()<end)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30);
      }
    `);
      const p = load(locate(f.repo));
      const pool = new WorkerPool(globalLimit);
      const api = controller(p, pool);
      const plan = (id: number) => ({ action: "plan", id, revision: readTask(p, id)!.revision });
      const a = api.launch(plan(34));
      try {
        await until(() => f.requests().length === 1);
        assert.throws(() => api.launch({ ...plan(35), revision: 0 }), /已变化/);
        const b = api.launch(plan(35));
        const c = api.launch(plan(36));
        await pause(500);
        assert.equal(pool.active, 1);
        assert.equal(readTask(p, 35)!.running, false);
        assert.equal(b.finished, undefined);
        assert.equal(c.finished, undefined);
        api.launch({ action: "stop", job: b.id });
        await until(() => !!b.finished);
        assert.equal(f.requests().length, 1);
        writeFileSync(f.trace + ".release", "");
        await until(() => !!a.finished && !!c.finished);
        assert.equal(c.error, undefined);
        assert.equal(pool.active, 0);
        assert.deepEqual(
          f.requests().map((r) => r.issue.number),
          [34, 36],
        );
        assert.equal(readTask(p, 35)!.step, "assess");
        assert.equal(readTask(p, 36)!.step, "implement");
      } finally {
        api.shutdown();
        writeFileSync(f.trace + ".release", "");
        await until(() => api.taskCount() === 0);
      }
    },
  );
}

test("a watch and a targeted launch can overlap and the watch cannot steal either the intake or the step", async (t) => {
  const f = lab(t, [ticket(41)], { maxWorkers: 2, pollSeconds: 1, timeoutSeconds: 20 });
  f.setup(`
    const end=Date.now()+18000;
    while(!existsSync(trace+".release"+issue.number)&&Date.now()<end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Keep layout?"]}});
  `);
  const p = load(locate(f.repo));
  const api = controller(p);
  const watch = api.launch({ action: "watch" });
  try {
    await until(() => f.requests().length === 1);
    assert.throws(() => api.launch({ action: "sync" }), /仓库操作/);
    f.update([ticket(41), ticket(42), ticket(43)]);
    const next = api.launch({
      action: "run",
      create: true,
      id: 42,
      mcp: { mode: "off", servers: [] },
    });
    await until(() => f.requests().length === 2 && api.current()?.steps.length === 2);
    assert.deepEqual(
      f.requests().map((r) => r.issue.number),
      [41, 42],
    );
    await pause(1150);
    assert.equal(f.requests().length, 2);
    assert.equal(readTask(p, 43)!.running, false);
    api.launch({ action: "stop", job: watch.id });
    writeFileSync(f.trace + ".release41", "");
    await until(() => !!watch.finished);
    assert.equal(watch.error, undefined);
    assert.equal(readTask(p, 42)!.running, true);
    const step = api.current()!.steps.find((s) => s.id === 42)!;
    await api.change({ action: "terminate", id: 42, revision: step.revision, run: step.run });
    await until(() => !!next.finished);
    assert.match(readTask(p, 42)!.message, /强制终止/);
    assert.equal(readTask(p, 41)!.status, "decision");
    assert.equal(f.requests().length, 2);
  } finally {
    api.shutdown();
    for (const n of [41, 42, 43]) writeFileSync(f.trace + ".release" + n, "");
    await until(() => !api.jobs().some((j) => !j.finished));
  }
});

test("a Web launch waiting on another controller's SQLite worker lease rechecks the requested revision", async (t) => {
  const f = lab(t, [ticket(71), ticket(72)], { maxWorkers: 1 });
  f.cli("sync");
  f.setup(`
    const end=Date.now()+15000;
    while(!existsSync(trace+".release")&&Date.now()<end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
  `);
  const p = load(locate(f.repo));
  const owner = controller(p),
    other = controller(p);
  const plan = (id: number) => ({ action: "plan", id, revision: readTask(p, id)!.revision });
  const first = owner.launch(plan(71));
  try {
    await until(() => f.requests().length === 1);
    const second = other.launch(plan(72));
    await pause(650);
    assert.equal(second.finished, undefined);
    assert.equal(readTask(p, 72)!.running, false);
    f.cli("mcp", "72", "off");
    writeFileSync(f.trace + ".release", "");
    await until(() => !!first.finished && !!second.finished);
    assert.match(second.error!, /领取或修改|变更/);
    assert.deepEqual(
      f.requests().map((r) => r.issue.number),
      [71],
    );
  } finally {
    owner.shutdown();
    other.shutdown();
    writeFileSync(f.trace + ".release", "");
    await until(() => owner.taskCount() + other.taskCount() === 0);
  }
});

test("a management controller interrupts only its selected live agent and preserves the worktree", async (t) => {
  const f = lab(t, [ticket(21), ticket(22)], { checks: green, timeoutSeconds: 20 });
  enableVerify(f);
  const ready = (n: number) => join(f.root, "running-" + n);
  const release = join(f.root, "release");
  f.setup(
    `
    if(stage==="implement"){
      if(issue.number===21){
        process.on("SIGTERM",()=>console.error("received TERM"));
        writeFileSync("README.md","unfinished");
      }
      writeFileSync(${JSON.stringify(f.root)}+"/running-"+issue.number,"ready");
      while(!existsSync(${JSON.stringify(release)}))await new Promise(r=>setTimeout(r,50));
    }
  ` +
      worker +
      review +
      verification,
  );
  const project = load(locate(f.repo));
  const api = controller(project);
  api.launch({ action: "run" });
  try {
    await until(
      () => existsSync(ready(21)) && existsSync(ready(22)) && api.current()?.steps.length === 2,
    );
    const task = readTask(project, 21)!;
    const dir = task.pending!.dir;
    const processInfo = JSON.parse(readFileSync(join(dir, "command.json"), "utf8"));
    const { run, revision } = api.current()!.steps.find((s) => s.id === 21)!;
    const request = { action: "terminate", id: 21, revision, run };
    assert.equal(revision, task.revision);
    await assert.rejects(controller(project).change(request), /不属于/);
    await assert.rejects(api.change({ ...request, pid: process.pid }), /无效/);
    await assert.rejects(api.change({ ...request, revision: revision - 1 }), /已变更/);
    await assert.rejects(api.change({ ...request, run: "stale" }), /步骤/);
    await assert.rejects(
      api.change({ ...request, id: 22, revision: readTask(project, 22)!.revision }),
      /步骤/,
    );
    await api.change(request);
    await assert.rejects(api.change(request), /终止|变更/);
    await until(() => !readTask(project, 21)!.running);
    const stopped = readTask(project, 21)!;
    assert.equal(stopped.status, "incomplete");
    assert.equal(stopped.step, "implement");
    assert.match(stopped.message, /强制终止/);
    assert.equal(stopped.pending, undefined);
    assert.equal(stopped.worker, undefined);
    assert.equal(readFileSync(join(stopped.worktree, "README.md"), "utf8"), "unfinished");
    assert.equal(alive(processInfo.pid, processInfo.stamp), false);
    const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
    assert.match(exit.error, /强制终止/);
    if (process.platform !== "win32") {
      assert.match(readFileSync(join(dir, "stderr.log"), "utf8"), /received TERM/);
      assert.equal(exit.signal, "SIGKILL");
    }
    assert.equal(readTask(project, 22)!.running, true);
  } finally {
    writeFileSync(release, "");
    await until(() => !!api.current()?.finished);
  }
  assert.deepEqual(api.current()?.steps, []);
  assert.equal(readTask(project, 22)!.status, "ready");
  // Dispatches are auditable even though a partial implementation cannot pass a gate.
  const audit = JSON.parse(f.cli("audit", "--json"));
  const record = audit.tasks.find((row: { number: number }) => row.number === 21);
  assert.equal(record.dispatches, 2);
  assert.equal(record.records, 0);
  assert.deepEqual(record.problems, []);
});

test("terminating a check overrides a clean exit and holds only that task for manual retry", async (t) => {
  const f = lab(t, [ticket(24)], { timeoutSeconds: 20, pollSeconds: 1 });
  enableVerify(f);
  const marker = join(f.root, "check");
  f.configure({
    checks: [
      {
        name: "build",
        command: [
          process.execPath,
          "-e",
          `
    const fs = require("node:fs"), path = ${JSON.stringify(marker)};
    if (!fs.existsSync(path)) {
      process.on("SIGTERM",()=>process.exit(0));
      fs.writeFileSync(path,"started");
      setTimeout(()=>{},15000);
    }
  `,
        ],
      },
    ],
  });
  f.setup(worker + review + verification);
  const project = load(locate(f.repo));
  const api = controller(project);
  const job = api.launch({ action: "watch" });
  try {
    await until(() => existsSync(marker) && !!api.current()?.steps.length);
    const task = readTask(project, 24)!;
    assert.equal(task.pending?.checkName, "build");
    const { id, revision, run } = api.current()!.steps[0]!;
    await api.change({ action: "terminate", id, revision, run });
    await until(() => !readTask(project, id)!.running);
    await pause(1200);
    const paused = readTask(project, id)!;
    assert.equal(paused.status, "incomplete");
    assert.equal(paused.checks?.items[0]?.status, "incomplete");
    if (process.platform !== "win32") assert.equal(paused.checks?.items[0]?.code, 0);
    assert.match(paused.message, /强制终止/);
    assert.equal(paused.repairs, 0);
    f.cli("audit", "24");
    assert.equal(api.current()?.finished, undefined);
    await api.change({ action: "retry", id, revision: paused.revision });
    await until(() => readTask(project, id)!.status === "ready");
    assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
  } finally {
    api.launch({ action: "stop", job: job.id });
    await until(() => !!api.current()?.finished);
  }
  f.cli("audit", "24");
});

test("ui --live reads new tasks without creating a ledger, taking a write lock or cleaning leases", (t) => {
  const f = local(t, [ticket(1), ticket(2)]);
  const project = load(locate(f.repo));
  const path = join(f.data, "state.sqlite");
  const read = queueReader(project);
  assert.deepEqual(read().tasks, []);
  assert.equal(existsSync(path), false);
  f.cli("sync");
  const db = new DatabaseSync(path);
  try {
    const add = db.prepare(
      "INSERT INTO leases(repo,number,token,owner,stamp,kind) VALUES(?,?,?,?,?,'worker')",
    );
    add.run(project.repo, 1, "stale", 0, "");
    add.run(project.repo, 2, "live", process.pid, "");
    db.exec("BEGIN IMMEDIATE");
    const snapshot = read();
    assert.deepEqual(
      snapshot.tasks.map((t) => [t.id, t.running]),
      [
        [2, true],
        [1, false],
      ],
    );
    assert.ok(snapshot.health.lastSuccessAt);
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 2);
    db.exec("ROLLBACK");
    assert.equal(read().tasks, snapshot.tasks);
    db.prepare("DELETE FROM leases WHERE token='live'").run();
    const stopped = read();
    assert.ok(stopped.generation > snapshot.generation);
    assert.equal(stopped.tasks[0]?.running, false);
    assert.equal(stopped.tasks[1], snapshot.tasks[1]);
    f.configure({ label: "changed" });
    assert.throws(() => read(), /配置已变更/);
  } finally {
    db.close();
  }
});

test("ui rejects invalid ports before listening", (t) => {
  const f = local(t, []);
  assert.match(f.invoke("ui", "--port", "65536").stderr, /端口/);
  assert.match(f.invoke("ui", "--port", "-1").stderr, /--port/);
  assert.match(f.invoke("ui", "--port=12abc").stderr, /端口/);
  assert.match(f.invoke("ui", "--host=0.0.0.0").stderr, /--host/);
});

test("ui mode and project selection are explicit", () => {
  for (const mode of ["live", "manage", "example", "compare"]) {
    for (const other of ["live", "manage", "example", "compare"]) {
      if (other !== mode)
        assert.throws(() => args(["ui", "--" + mode, "--" + other]), /一种网页模式/);
    }
  }
  for (const mode of ["example", "compare"]) {
    for (const key of ["-C", "--config"])
      assert.throws(() => args(["ui", "--" + mode, key, "./test"]), /不使用指定/);
  }
  assert.equal(args(["ui", "-C", "my project", "--manage"]).values.manage, true);
  assert.equal(args(["ui", "--port", "0"]).values.port, "0");
  assert.throws(() => args(["run", "--manage"]), /--manage/);
});

test("a detached attempt is rechecked without constantly retransmitting an otherwise idle queue", (t) => {
  const f = local(t, [ticket(9), ticket(10)]);
  f.cli("sync");
  const project = load(locate(f.repo));
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  try {
    // Reproduce a recorded dispatch without its owning lease. No scheduler
    // process remains to update the event cursor when the receipt arrives.
    const pending = JSON.stringify({ dir: f.root, kind: "agent", key: "test" });
    db.prepare(
      "UPDATE tasks SET has_pending=1, state_json=json_set(state_json,'$.pending',json(?)) WHERE repo=? AND number=9",
    ).run(pending, project.repo);
    const read = queueReader(project);
    const before = read();
    assert.equal(before.tasks.find((t) => t.id === 9)?.recovery, "unconfirmed");
    assert.equal(read().tasks, before.tasks);
    writeFileSync(join(f.root, "exit.json"), "{}");
    const after = read();
    assert.ok(after.generation > before.generation);
    assert.equal(after.tasks.find((t) => t.id === 9)?.recovery, "receipt");
    assert.equal(
      after.tasks.find((t) => t.id === 10),
      before.tasks.find((t) => t.id === 10),
    );
    assert.equal(read().tasks, after.tasks);
    assert.ok(!JSON.stringify(after).includes(f.root));
  } finally {
    db.close();
  }
});

test("first claim previews the selected stage, rejects extra config and binds execution and MCP atomically", async (t) => {
  const f = lab(t, [ticket(92), ticket(93)], {
    mcp: { servers: [{ name: "docs", command: ["not-started"], tools: ["lookup"] }] },
    stageAgents: {
      review: { driver: "pi", command: [join("/missing", "private-wrapper"), "private-argument"] },
    },
  });
  const p = load(locate(f.repo));
  const api = controller(p);
  const id = 92;
  const mcp = { mode: "manual", servers: ["docs"] };
  const create = { action: "run", create: true, id, mcp };
  const execution = { stage: "review", value: { driver: "pi", model: "team/small" } };
  for (const bad of [
    { value: { command: ["arbitrary"] } },
    { value: { driver: "json", model: "team" } },
    { value: { driver: "codex", model: "--flag" } },
    { stage: "check", value: { driver: "codex" } },
  ]) {
    assert.throws(() => api.preview({ id, execution: bad }), /无效|JSON/);
    assert.throws(() => api.launch({ ...create, execution: bad }), /无效|JSON/);
  }
  const preview = api.preview({ id, execution });
  assert.equal(preview.preflight.find((r) => r.stage === "review")!.ok, false);
  assert.doesNotMatch(JSON.stringify(preview), /private-wrapper|private-argument/);
  assert.equal(readTask(p, id), undefined);
  f.setup(
    'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Pick a layout"]}});',
  );
  const job = api.launch({ ...create, execution });
  await until(() => !!job.finished);
  assert.equal(job.error, undefined);
  const task = readTask(p, id)!;
  assert.deepEqual(task.agentPreview, preview.agentPreview);
  assert.equal(task.execution!.stages!.review!.model, "team/small");
  assert.equal(task.mcp.mode, "manual");
  assert.equal(task.agentRuns!.length, 1);
  assert.equal(readTask(p, 93)!.execution, undefined);
  assert.equal(readTask(p, 93)!.mcp.mode, "off");
  assert.throws(() => api.launch({ ...create, execution }), /已领取/);
});

test("only complete coverage reports for known requirements advance the live counter without changing the ledger", async (t) => {
  const f = lab(t, [ticket(88)], { checks: green });
  enableVerify(f);
  f.configure({
    stageAgents: { maintain: { driver: "codex", command: f.readConfig().agent.command } },
  });
  f.setup(
    worker.replace("gaps:[]", "gaps:[],needsRuleUpdate:true") +
      `
    if (stage === "maintain") {
      const message = (text,type="agent_message") => JSON.stringify({type:"item.completed",item:{type,text}});
      const wait = async (n) => {
        const end = Date.now() + 15000;
        while(!existsSync(trace+".go"+n) && Date.now()<end) await new Promise(r=>setTimeout(r,20));
      };
      if(!request.instructions.includes("RONDE_COVERAGE")) process.exit(9);
      console.log(message("RONDE_COVERAGE P1","command_execution"));
      console.log(message("RONDE_COVERAGE I0 I0 A700"));
      const line = message("RONDE_COVERAGE A1");
      process.stdout.write(line.slice(0,-3));
      writeFileSync(trace+".one","1");
      await wait(1);
      console.log(line.slice(-3));
      console.log(message("RONDE_COVERAGE I0"));
      await wait(2);
      writeFileSync(process.argv[process.argv.indexOf("-o")+1],JSON.stringify({summary:"not enough coverage",changes:[],gaps:["pending live evidence"]}));
      console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:2}}));
      process.exit(0);
    }
  `,
  );
  const p = load(locate(f.repo));
  const api = controller(p);
  const read = queueReader(p);
  const job = api.launch({ action: "run" });
  try {
    await until(() => existsSync(f.trace + ".one") || !!job.finished);
    const first = read();
    assert.equal(first.tasks[0]!.step, "maintain", readTask(p, 88)?.message);
    assert.equal(first.tasks[0]!.stage, 2);
    assert.equal(first.tasks[0]!.passed[2], false);
    assert.deepEqual(first.coverage, [{ id: 88, total: 3, reported: 1 }]);
    assert.match(readTask(p, 88)!.maintenanceContext!.next, /运行仓库检查/);
    writeFileSync(f.trace + ".go1", "");
    await until(() => read().coverage[0]?.reported === 2);
    assert.equal(first.generation, read().generation);
    assert.equal(first.tasks[0]!.revision, readTask(p, 88)!.revision);
    assert.doesNotMatch(JSON.stringify(read()), /RONDE_COVERAGE|pending live evidence/);
  } finally {
    writeFileSync(f.trace + ".go1", "");
    writeFileSync(f.trace + ".go2", "");
    await until(() => !!job.finished);
    api.shutdown();
  }
  assert.equal(readTask(p, 88)!.status, "incomplete");
  assert.deepEqual(read().coverage, []);
});
