import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { worker, green, review, verification } from "./actors.ts";
import {
  controlledRun,
  crashController,
  entrypoint,
  lab,
  ticket,
  enableVerify,
} from "./fixture.ts";

async function eventually(predicate: () => boolean, message: string) {
  const until = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > until) assert.fail(message);
    await wait(30);
  }
}

test("a live orphan keeps its lease and a completed worker receipt is consumed only once", async (t) => {
  const f = lab(t, [ticket(1)], {
    checks: [{ name: "pass", command: [process.execPath, "-e", "process.exit(0)"] }],
  });
  const ready = join(f.root, "worker-started");
  const release = join(f.root, "finish-work");
  f.setup(`
    if(stage==="implement"){
      appendFileSync("README.md","one patch");
      writeFileSync(${JSON.stringify(ready)},"");
      const started=Date.now();
      while(!existsSync(${JSON.stringify(release)})){
        if(Date.now()-started>10000) throw Error("timeout");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
      }
      reply({summary:"implemented",gaps:[]});
    }
    if(stage==="review")reply({status:"incomplete",summary:"no data",findings:[],risks:[],probes:[],features:[],gaps:["missing demo"]});
  `);
  const child = spawn(process.execPath, [entrypoint, "run"], {
    cwd: f.repo,
    env: f.env,
    stdio: "ignore",
  });
  const closed = once(child, "exit");
  try {
    await eventually(() => existsSync(ready), "worker never started");
    child.kill("SIGKILL");
    await closed;
    const [locked] = JSON.parse(f.cli("run", "--report", "--json"));
    assert.equal(locked.recovery, "detached");
    assert.equal(locked.running, true);
    assert.equal(locked.pending.timeoutSeconds, 1800);
    assert.ok(Number.isFinite(Date.parse(locked.pending.dispatchedAt)));
    const path = join(f.data, "reports", "overview.html");
    const report = readFileSync(path, "utf8");
    assert.match(report, /调度器已退出/);
    assert.match(report, /<span class="state">后台运行<\/span>/);
    assert.ok(report.includes(locked.pending.dir + "/stdout.log"));
    assert.ok(report.includes(locked.pending.dir + "/stderr.log"));
    assert.doesNotMatch(report, /data-copy="ronde retry/);
    assert.match(f.cli("status"), /调度器已退出/);
    assert.equal(locked.phase, "implement", locked.message);
    assert.equal(f.requests().length, 2);
    writeFileSync(release, "");
    await eventually(
      () => existsSync(join(locked.pending.dir, "exit.json")),
      "worker did not leave a receipt",
    );
    const [recoverable] = JSON.parse(f.cli("status", "--json"));
    assert.equal(recoverable.running, false);
    assert.equal(recoverable.recovery, "receipt");
    assert.match(f.cli("show", "1"), /待核对 · 实现[\s\S]+退出记录待核对/);
    f.cli("report");
    assert.match(readFileSync(path, "utf8"), /退出记录待核对/);
    const [resumed] = JSON.parse(f.cli("run", "--json"));
    assert.equal(resumed.recovery, undefined);
    assert.equal(resumed.phase, "review", resumed.message);
    assert.equal(resumed.status, "incomplete");
    assert.match(resumed.message, /missing demo/);
    assert.equal(resumed.repairs, 0);
    assert.equal(f.git("rev-list", "--count", "main.." + resumed.branch), "1");
    assert.deepEqual(
      f.requests().map((r) => r.stage),
      ["assess", "implement", "review"],
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (!existsSync(release)) writeFileSync(release, "");
  }
});

test("two schedulers share one transactional cap and never double-assign an issue", async (t) => {
  const f = lab(
    t,
    [1, 2, 3, 4, 5, 6].map((n) => ticket(n)),
    { maxWorkers: 2 },
  );
  const activity = join(f.root, "timeline");
  f.setup(`
    const log=kind=>appendFileSync(${JSON.stringify(activity)},kind+" "+issue.number+"\\n");
    log("start");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,180);
    log("end");
  `);
  const run = async (idx: number) => {
    const log = join(f.root, "log" + idx);
    const fd = openSync(log, "w");
    try {
      const child = spawn(process.execPath, [entrypoint, "run", "--plan"], {
        cwd: f.repo,
        env: f.env,
        stdio: ["ignore", fd, fd],
      });
      const [code] = await once(child, "exit");
      assert.equal(code, 0, readFileSync(log, "utf8"));
    } finally {
      closeSync(fd);
    }
  };
  await Promise.all([run(1), run(2)]);
  const timeline = readFileSync(activity, "utf8").trim().split("\n");
  let max = 0,
    active = 0;
  for (const line of timeline) {
    active += line.startsWith("start") ? 1 : -1;
    max = Math.max(max, active);
  }
  assert.equal(max, 2);
  assert.equal(active, 0);
  const assigned = f
    .requests()
    .map((r) => r.issue.number)
    .sort();
  assert.deepEqual(
    assigned,
    [1, 2, 3, 4, 5, 6],
    assigned.length === 6 ? undefined : f.cli("status"),
  );
});

test("watch discovers a later issue while another session is busy and drains on SIGTERM", async (t) => {
  const f = lab(t, [ticket(1)], { maxWorkers: 2, pollSeconds: 1 });
  const release = join(f.root, "release");
  f.setup(`
    if(issue.number===1){
      const started=Date.now();
      while(!existsSync(${JSON.stringify(release)})){
        if(Date.now()-started>14000)throw Error("not released");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
      }
    }
  `);
  const child = spawn(process.execPath, [entrypoint, "run", "--watch", "--plan", "--json"], {
    cwd: f.repo,
    env: f.env,
    stdio: "ignore",
  });
  const closed = once(child, "exit");
  try {
    await eventually(() => f.requests().length > 0, "initial poll did not run");
    f.update([ticket(1), ticket(2)]);
    await eventually(
      () => f.requests().some((r) => r.issue.number === 2),
      "new poll blocked by the first worker",
    );
    child.kill("SIGTERM");
    writeFileSync(release, "");
    const [code] = await closed;
    assert.equal(code, 0);
    const tasks = JSON.parse(f.cli("status", "--json"));
    assert.ok(
      tasks.every(
        (t: { phase: string; running: boolean }) => !t.running && t.phase === "implement",
      ),
    );
    assert.equal(f.requests().length, 2);
  } finally {
    if (!existsSync(release)) writeFileSync(release, "");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

test("a lost checkout is recreated on its recorded branch without losing commits or duplicating work", (t) => {
  const f = lab(t, [ticket(17)]);
  f.setup(`
    if(stage==="implement"){
      appendFileSync("README.md","single change");
      reply({summary:"one fix",gaps:[]});
    }
  `);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.phase, "check");
  assert.equal(task.status, "incomplete");
  assert.ok(task.worktree.startsWith(f.root + "/.ronde/"));
  rmSync(task.worktree, { recursive: true });
  f.configure({ checks: [{ name: "test", command: [process.execPath, "-v"] }] });
  f.cli("retry", "17");
  const [resumed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(resumed.phase, "review", resumed.message);
  assert.equal(resumed.head, task.head);
  assert.equal(f.git("-C", task.worktree, "rev-parse", "HEAD"), task.head);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review"],
  );
});

test("a crash in the post-commit window consumes the receipt without making a second Worker commit", (t) => {
  const f = lab(t, [ticket(27)], { checks: [{ name: "test", command: [process.execPath, "-v"] }] });
  f.setup(`
    if(stage==="implement"){
      appendFileSync("README.md","change");
      reply({summary:"applied",gaps:[]});
    }
    if(stage==="review")reply({status:"incomplete",summary:"blocked",gaps:["fixture"],risks:[],findings:[],features:[],probes:[]});
  `);
  const hook = join(f.repo, ".git", "hooks", "post-commit");
  writeFileSync(
    hook,
    '#!/bin/sh\nif test -n "$TEST_CLI_OWNER"; then kill -9 "$TEST_CLI_OWNER"; fi\n',
  );
  chmodSync(hook, 0o700);
  crashController(f);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.phase, "review", task.message);
  assert.equal(f.git("rev-list", "--count", "main.." + task.head), "1");
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review"],
  );
});

test("a timed-out Agent pauses just its own issue and a later retry can start cleanly", (t) => {
  const f = lab(t, [ticket(41), ticket(42)], { timeoutSeconds: 1 });
  f.setup(`if(issue.number===41)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);`);
  const [stopped, other] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(stopped.status, "incomplete", stopped.message);
  assert.match(stopped.message, /超时/);
  assert.equal(stopped.repairs, 0);
  assert.equal(other.phase, "implement", other.message);
  f.setup("");
  f.cli("retry", "41");
  const [done] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(done.version, 1);
  assert.equal(done.running, false);
});

test("if the supervisor dies its live command still blocks reassignment and missing receipts require inspection", async (t) => {
  const f = lab(t, [ticket(64)]);
  const signal = join(f.root, "started");
  const finish = join(f.root, "finish");
  f.setup(`
    if(stage==="implement"){
      writeFileSync(${JSON.stringify(signal)},JSON.stringify({agent:process.pid,supervisor:process.ppid}));
      const end=Date.now()+15000;
      while(!existsSync(${JSON.stringify(finish)})&&Date.now()<end)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
      appendFileSync("README.md","worker edit");
      reply({summary:"done",gaps:[]});
    }`);
  const controller = spawn(process.execPath, [entrypoint, "run"], {
    cwd: f.repo,
    env: f.env,
    stdio: "ignore",
  });
  const stopped = once(controller, "exit");
  try {
    await eventually(() => existsSync(signal), "agent not launched");
    const { supervisor } = JSON.parse(readFileSync(signal, "utf8"));
    controller.kill("SIGKILL");
    await stopped;
    process.kill(supervisor, "SIGKILL");
    await wait(100);
    const leased = JSON.parse(f.cli("show", "64", "--json"));
    assert.equal(leased.running, true, "the orphan command is still working");
    assert.equal(leased.recovery, "detached");
    const [blocked] = JSON.parse(f.cli("run", "--json"));
    assert.equal(blocked.running, true);
    assert.equal(f.requests().length, 2);
    writeFileSync(finish, "");
    await eventually(
      () => !JSON.parse(f.cli("show", "64", "--json")).running,
      "lease did not expire",
    );
    const after = JSON.parse(f.cli("show", "64", "--json"));
    assert.equal(after.recovery, "unconfirmed");
    assert.match(f.cli("show", "64"), /待恢复 · 实现[\s\S]+尚未找到退出记录/);
    const [paused] = JSON.parse(f.cli("run", "--json"));
    assert.equal(paused.recovery, undefined);
    assert.equal(paused.status, "incomplete", paused.message);
    assert.match(paused.message, /退出记录/);
    assert.equal(paused.repairs, 0);
    assert.equal(f.requests().length, 2);
    assert.match(readFileSync(join(paused.worktree, "README.md"), "utf8"), /worker edit/);
    assert.equal(f.git("rev-list", "--count", "main.." + paused.branch), "0");
  } finally {
    if (controller.exitCode === null && controller.signalCode === null) controller.kill("SIGKILL");
    if (!existsSync(finish)) writeFileSync(finish, "");
    await wait(80);
  }
});

test("a command that ignores SIGTERM is forcibly stopped and leaves an attributable timeout receipt", (t) => {
  const f = lab(t, [ticket(65)], { timeoutSeconds: 1 });
  f.setup('process.on("SIGTERM",()=>{}); await new Promise(resolve=>setTimeout(resolve,10000))');
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete");
  assert.match(paused.message, /超时/);
  assert.equal(paused.running, false);
  assert.equal(paused.pending, undefined);
  const root = join(f.data, "evidence", "65");
  const [run] = readdirSync(root);
  const receipt = JSON.parse(readFileSync(join(root, run!, "exit.json"), "utf8"));
  assert.match(receipt.error, /超时/);
  assert.equal(receipt.signal, "SIGKILL");
  f.setup("");
  f.cli("retry", "65");
  const [resumed] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(resumed.version, 1);
  assert.equal(resumed.repairs, 0);
});

for (const damaged of ["exit.json", "key", "stdout.log", "directory"]) {
  test(
    "corrupt interrupted receipt is quarantined and retry starts a fresh session · " + damaged,
    async (t) => {
      const f = lab(t, [ticket(77)]);
      f.setup(`process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");reply(assessment)`);
      crashController(f);
      const task = JSON.parse(f.cli("show", "77", "--json"));
      const dir = task.pending.dir;
      await eventually(
        () =>
          existsSync(join(dir, "exit.json")) && !JSON.parse(f.cli("show", "77", "--json")).running,
        "supervisor never finished",
      );
      if (damaged === "directory") rmSync(dir, { recursive: true });
      else if (damaged === "key") {
        const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
        writeFileSync(join(dir, "exit.json"), JSON.stringify({ ...exit, key: "mismatch" }));
      } else if (damaged === "stdout.log") {
        const path = join(dir, damaged);
        const message = JSON.parse(readFileSync(path, "utf8"));
        message.result.draft.goal = "A different task";
        writeFileSync(path, JSON.stringify(message));
      } else writeFileSync(join(dir, damaged), "{broken");
      const [paused] = JSON.parse(f.cli("run", "--plan", "--json"));
      assert.equal(paused.status, "incomplete", paused.message);
      assert.equal(paused.pending, undefined);
      assert.equal(paused.unknownUsage, 1);
      assert.equal(paused.repairs, 0);
      assert.equal(paused.version, 0);
      assert.ok(paused.message.includes(dir), paused.message);
      assert.equal(f.requests().length, 1);
      f.setup("");
      f.cli("retry", "77");
      const [recovered] = JSON.parse(f.cli("run", "--plan", "--json"));
      assert.equal(recovered.version, 1, recovered.message);
      assert.equal(recovered.spec.goal, task.issue.title);
      assert.equal(f.requests().length, 2);
      assert.equal(recovered.unknownUsage, 1);
      assert.equal(recovered.tokens, 17);
    },
  );
}

for (const change of ["human edit", "untracked note", "staged before crash"]) {
  test("recovery binds the Worker receipt to the exact file contents · " + change, async (t) => {
    const f = lab(t, [ticket(85)]);
    f.setup(`
      if(stage==="implement"){
        appendFileSync("README.md","Worker result");
        writeFileSync("new file.md","first version");
        process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
        reply({summary:"patch",gaps:[]});
      }`);
    crashController(f);
    const task = JSON.parse(f.cli("show", "85", "--json"));
    const dir = task.pending.dir;
    await eventually(
      () =>
        existsSync(join(dir, "exit.json")) && !JSON.parse(f.cli("show", "85", "--json")).running,
      "supervisor never finished",
    );
    if (change === "human edit") writeFileSync(join(task.worktree, "new file.md"), "other version");
    if (change === "untracked note")
      writeFileSync(join(task.worktree, "private.txt"), "manual notes");
    if (change === "staged before crash") f.git("-C", task.worktree, "add", "--all", "--", ".");
    const [recovered] = JSON.parse(f.cli("run", "--json"));
    assert.equal(recovered.status, "incomplete", recovered.message);
    assert.equal(recovered.pending, undefined);
    assert.equal(recovered.repairs, 0);
    assert.equal(f.requests().length, 2);
    assert.equal(recovered.tokens, 34);
    assert.equal(recovered.unknownUsage, 0);
    if (change === "staged before crash") {
      assert.equal(recovered.phase, "check", recovered.message);
      assert.equal(f.git("show", recovered.head + ":new file.md"), "first version");
    } else {
      assert.equal(recovered.phase, "implement", recovered.message);
      assert.match(recovered.message, /工作目录/);
      assert.equal(f.git("rev-list", "--count", "main.." + task.branch), "0");
      assert.equal(recovered.pull, undefined);
      assert.ok(existsSync(join(task.worktree, "new file.md")));
      if (change === "untracked note")
        assert.equal(readFileSync(join(task.worktree, "private.txt"), "utf8"), "manual notes");
    }
  });
}

test("an interrupted later check cannot carry a prior pass across a change of verification policy", async (t) => {
  const f = lab(t, [ticket(88)]);
  enableVerify(f);
  const last = {
    name: "second",
    command: [
      process.execPath,
      "-e",
      'if(process.env.TEST_CLI_OWNER)process.kill(+process.env.TEST_CLI_OWNER,"SIGKILL")',
    ],
  };
  f.configure({ checks: [...green, last] });
  f.setup(worker + review + verification);
  crashController(f);
  const task = JSON.parse(f.cli("show", "88", "--json"));
  assert.equal(task.checks.items[0].status, "passed");
  const dir = task.pending.dir;
  await eventually(
    () => existsSync(join(dir, "exit.json")) && !JSON.parse(f.cli("show", "88", "--json")).running,
    "supervisor never finished",
  );
  const replacement = {
    name: "test",
    command: [process.execPath, "-e", 'console.log("new policy")'],
  };
  f.configure({ checks: [replacement, last] });
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.ok(paused.message.includes(dir), paused.message);
  assert.equal(paused.checks, undefined);
  assert.equal(paused.pending, undefined);
  assert.equal(paused.repairs, 0);
  assert.equal(paused.pull, undefined);
  assert.equal(paused.unknownUsage, 0);
  f.cli("retry", "88");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.checks.items[0].output, "new policy");
  assert.equal(ready.checks.items.length, 2);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("an existing checkout at the default path is never adopted on first claim", (t) => {
  const f = lab(t, [ticket(89)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [fresh] = JSON.parse(f.cli("sync", "--json"));
  f.git("worktree", "add", "-q", "-b", fresh.branch, fresh.worktree, "main");
  writeFileSync(join(fresh.worktree, "personal.md"), "private work");
  f.git("-C", fresh.worktree, "add", "personal.md");
  f.git("-C", fresh.worktree, "commit", "-qm", "private");
  const privateHead = f.git("-C", fresh.worktree, "rev-parse", "HEAD");
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.match(task.message, /归属/);
  assert.equal(task.pull, undefined);
  assert.equal(f.requests().length, 0);
  assert.equal(f.git("-C", fresh.worktree, "rev-parse", "HEAD"), privateHead);
  assert.equal(f.git("ls-remote", "--heads", f.remote, fresh.branch), "");
});

test("a crash during the initial checkout recovers only the registered starting commit", async (t) => {
  const f = lab(t, [ticket(90)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const hook = join(f.repo, ".git", "hooks", "post-checkout");
  writeFileSync(
    hook,
    '#!/bin/sh\nif test -n "$TEST_CLI_OWNER"; then kill -9 "$TEST_CLI_OWNER"; fi\n',
  );
  chmodSync(hook, 0o700);
  crashController(f);
  await eventually(
    () => !JSON.parse(f.cli("show", "90", "--json")).running,
    "checkout still active",
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(f.requests().length, 4);
  assert.equal(f.git("rev-list", "--count", "main.." + task.head), "1");
});

test("restoring a missing checkout replays its setup and checks before resuming acceptance", (t) => {
  const f = lab(t, [ticket(102)]);
  writeFileSync(join(f.repo, ".gitignore"), ".installed\n");
  f.git("add", ".gitignore");
  f.git("commit", "-qm", "ignore install output");
  enableVerify(f);
  f.configure({
    checks: [
      {
        name: "prepare",
        kind: "setup",
        command: [process.execPath, "-e", 'require("fs").writeFileSync(".installed","yes")'],
      },
      ...green,
    ],
  });
  const env = `
    if(stage==="verify"&&(!existsSync(".installed")||!existsSync(trace+".enabled")))
      reply({status:"incomplete",summary:"offline",risks:[],gaps:["environment not ready"],items:[],findings:[]});`;
  f.setup(worker + review + env + verification);
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.equal(paused.phase, "verify");
  assert.equal(paused.checks.status, "passed");
  assert.ok(existsSync(join(paused.worktree, ".installed")));
  rmSync(paused.worktree, { recursive: true });
  writeFileSync(f.trace + ".enabled", "");
  f.cli("retry", "102");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, paused.pull.number);
  assert.equal(ready.head, paused.head);
  assert.notEqual(ready.checks.items[0].dir, paused.checks.items[0].dir);
  assert.notEqual(ready.review.dir, paused.review.dir);
  assert.equal(ready.repairs, 0);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("the first interrupt saves the current planning result without starting another model call", (t) => {
  const f = lab(t, [ticket(103)]);
  f.setup(`
    if(stage==="assess"){
      process.kill(+process.env.TEST_CLI_OWNER,"SIGINT");
      reply({...assessment,changeClear:false});
    }
    if(stage==="sharpen")reply({draft,currentPath:"5 clicks",proposal:"3 clicks",comparison:"count",page:"/inbox",directions:[]});
  `);
  const run = controlledRun(f);
  assert.equal(run.status, 0);
  const saved = JSON.parse(f.cli("show", "103", "--json"));
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess"],
  );
  assert.equal(saved.phase, "sharpen");
  assert.equal(saved.status, "queued");
  assert.equal(saved.pending, undefined);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.version, 1);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "sharpen"],
  );
});

test("interrupted refinement reconstructs the same question IDs and consumes the receipt once", async (t) => {
  const f = lab(t, [ticket(113)]);
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:["Which role?"]}});
    if(stage==="sharpen"){
      process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
      reply({draft:{...draft,questions:[{id:"Q1",text:"Which role can edit?"}]},
        currentPath:"editor",proposal:"save",comparison:"count",page:"/editor",directions:[]});
    }
  `);
  crashController(f);
  const saved = JSON.parse(f.cli("show", "113", "--json"));
  assert.equal(saved.phase, "sharpen");
  assert.ok(saved.pending?.dir);
  await eventually(
    () =>
      existsSync(join(saved.pending.dir, "exit.json")) &&
      !JSON.parse(f.cli("show", "113", "--json")).running,
    "refinement receipt did not arrive",
  );
  const [resumed] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(resumed.status, "decision", resumed.message);
  assert.deepEqual(resumed.spec.questions, ["Which role can edit?"]);
  assert.equal(resumed.spec.questionCatalog[0].id, "Q1");
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "sharpen"],
  );
});

test("an interrupt after one check leaves subsequent commands for the next run", (t) => {
  const f = lab(t, [ticket(104)]);
  enableVerify(f);
  f.setup(worker + review + verification);
  const marker = join(f.root, "ran-second");
  f.configure({
    checks: [
      {
        name: "first",
        command: [
          process.execPath,
          "-e",
          'if(process.env.TEST_CLI_OWNER)process.kill(+process.env.TEST_CLI_OWNER,"SIGTERM")',
        ],
      },
      {
        name: "second",
        command: [
          process.execPath,
          "-e",
          'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ',"")',
        ],
      },
    ],
  });
  const run = controlledRun(f);
  assert.equal(run.status, 0);
  const paused = JSON.parse(f.cli("show", "104", "--json"));
  assert.equal(paused.phase, "check");
  assert.equal(paused.status, "queued");
  assert.equal(paused.checks.items[0].status, "passed");
  assert.equal(paused.checks.items.length, 1);
  assert.equal(existsSync(marker), false);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.checks.items[0].dir, paused.checks.items[0].dir);
  assert.equal(ready.checks.items.length, 2);
  assert.ok(existsSync(marker));
});

test("a second Ctrl+C stops the live Agent, reports an interruption and leaves the receipt for inspection", (t) => {
  const f = lab(t, [ticket(105)], { timeoutSeconds: 6 });
  f.setup(`
 if(stage==="assess"){
   const delay=(ms)=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
   process.kill(+process.env.TEST_CLI_OWNER,"SIGINT");
   delay(100);
   process.kill(+process.env.TEST_CLI_OWNER,"SIGINT");
   delay(5000);
   reply(assessment);
 }
 `);
  const result = controlledRun(f, "--watch", "--json");
  assert.equal(result.status, 130, result.stderr);
  assert.match(JSON.parse(result.stderr).error, /中断/);
  const [saved] = JSON.parse(f.cli("status", "--json"));
  assert.equal(saved.running, false);
  assert.equal(saved.phase, "assess");
  const receipt = JSON.parse(readFileSync(join(saved.pending.dir, "exit.json"), "utf8"));
  assert.match(receipt.error, /中断/);
  assert.equal(receipt.signal, "SIGTERM");
  const [paused] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.match(paused.message, /中断/);
  assert.equal(paused.pending, undefined);
  assert.equal(paused.unknownUsage, 1);
  assert.equal(paused.repairs, 0);
  assert.equal(f.requests().length, 1);
  f.setup("");
  f.cli("retry", "105");
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.phase, "implement");
  assert.equal(f.requests().length, 2);
});

test("a recreated checkout at the same path and commit withdraws readiness until setup and evidence are renewed", (t) => {
  const f = lab(t, [ticket(156)]);
  writeFileSync(join(f.repo, ".gitignore"), ".installed\n");
  f.git("add", ".gitignore");
  f.git("commit", "-qm", "ignore install result");
  enableVerify(f);
  f.configure({
    checks: [
      {
        name: "setup",
        kind: "setup",
        command: [process.execPath, "-e", 'require("node:fs").writeFileSync(".installed","yes")'],
      },
      {
        name: "installed",
        command: [process.execPath, "-e", 'require("node:fs").accessSync(".installed")'],
      },
    ],
  });
  f.setup(worker + review + verification);
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready", first.message);
  const installed = join(first.worktree, ".installed");
  assert.ok(existsSync(installed));
  f.git("worktree", "remove", first.worktree);
  f.git("worktree", "add", "-q", first.worktree, first.branch);
  assert.equal(f.git("-C", first.worktree, "rev-parse", "HEAD"), first.head);
  assert.ok(!existsSync(installed));
  const [changed] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(changed.status, "queued", changed.message);
  assert.equal(changed.phase, "check");
  assert.equal(changed.checks, undefined);
  assert.equal(changed.review, undefined);
  assert.equal(changed.verification, undefined);
  assert.equal(changed.pull.draft, true);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.ok(existsSync(installed));
  assert.equal(ready.pull.number, first.pull.number);
  assert.equal(ready.head, first.head);
  assert.notEqual(ready.checkoutId, first.checkoutId);
  assert.notEqual(ready.checks.items[0].dir, first.checks.items[0].dir);
  assert.notEqual(ready.verification.dir, first.verification.dir);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify", "review", "verify"],
  );
});

test("lowering the repair budget before restart prevents a queued but unstarted repair", (t) => {
  const f = lab(t, [ticket(164)], {
    checks: [
      {
        name: "boundary",
        command: [
          process.execPath,
          "-e",
          'if(process.env.TEST_CLI_OWNER)process.kill(+process.env.TEST_CLI_OWNER,"SIGTERM"); if(!require("node:fs").readFileSync("README.md","utf8").includes("corrected")){console.error("boundary case failed");process.exit(1)}',
        ],
      },
    ],
  });
  enableVerify(f);
  f.setup(worker + review + verification);
  assert.equal(controlledRun(f).status, 0);
  const queued = JSON.parse(f.cli("show", "164", "--json"));
  assert.equal(queued.phase, "implement");
  assert.equal(queued.feedback.stage, "check");
  assert.equal(queued.pending, undefined);
  assert.equal(queued.repairs, 0);
  f.configure({ maxRepairs: 0 });
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "manual", held.message);
  assert.equal(held.head, queued.head);
  assert.equal(held.repairs, 0);
  assert.equal(held.phase, "check");
  assert.match(held.message, /boundary case failed/);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
  writeFileSync(join(held.worktree, "README.md"), "initial\nitem 164 corrected\n");
  f.git("-C", held.worktree, "commit", "-qam", "Handle boundary");
  f.cli("retry", "164");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.repairs, 0);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("a lower budget still accepts a repair that finished during the restart and counts it once", async (t) => {
  const f = lab(t, [ticket(165)], {
    checks: [
      {
        name: "boundary",
        command: [
          process.execPath,
          "-e",
          'if(!require("node:fs").readFileSync("README.md","utf8").includes("corrected"))process.exit(1)',
        ],
      },
    ],
  });
  enableVerify(f);
  f.setup(
    `
    if(stage==="implement" && request.feedback) {
      appendFileSync("README.md","corrected");
      process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
      reply({summary:"Handled boundary",gaps:[]});
    }
  ` +
      worker +
      review +
      verification,
  );
  crashController(f);
  f.configure({ maxRepairs: 0 });
  const task = JSON.parse(f.cli("show", "165", "--json"));
  assert.equal(task.phase, "implement");
  assert.equal(task.feedback.stage, "check");
  const dir = task.pending.dir;
  await eventually(
    () => existsSync(join(dir, "exit.json")) && !JSON.parse(f.cli("show", "165", "--json")).running,
    "repair supervisor did not finish",
  );
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.repairs, 1);
  assert.equal(ready.worker.dir, dir);
  assert.equal(ready.tokens, 5 * 17);
  assert.equal(ready.unknownUsage, 0);
  assert.equal(f.git("rev-list", "--count", "main.." + ready.branch), "2");
  assert.equal(f.requests().filter((r) => r.stage === "implement" && r.feedback).length, 1);
});
test("the default watch interval shows an in-flight named check and links to its logs before the next remote poll", async (t) => {
  const f = lab(t, [ticket(333)]);
  const release = join(f.root, "finish-check");
  const started = join(f.root, "start-check");
  const name = "保留未读 & 预览";
  f.configure({
    checks: [
      {
        name,
        command: [
          process.execPath,
          "-e",
          `
    const fs = require("node:fs");
    console.log("checking current HEAD");
    console.error("test diagnostic");
    fs.writeFileSync(${JSON.stringify(started)},"");
    const end=Date.now()+20000;
    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now()<end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
  `,
        ],
      },
    ],
  });
  f.setup(worker);
  const lines = join(f.root, "watch-log");
  const fd = openSync(lines, "w");
  const child = spawn(process.execPath, [entrypoint, "run", "--watch", "--json", "--report"], {
    cwd: f.repo,
    env: f.env,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const closed = once(child, "exit");
  const report = join(f.data, "reports", "overview.html");
  try {
    await eventually(() => existsSync(started), "check never started");
    const active = JSON.parse(f.cli("show", "333", "--json"));
    assert.ok(active.running);
    assert.equal(active.recovery, undefined);
    assert.equal(active.pending.checkName, name);
    assert.match(f.cli("show", "333"), /仓库检查 · 保留未读 & 预览/);
    f.update([ticket(333), ticket(334)]);
    await eventually(
      () =>
        existsSync(report) &&
        readFileSync(report, "utf8").includes(active.pending.dir + "/stderr.log"),
      "report did not advance during the long check",
    );
    const page = readFileSync(report, "utf8");
    assert.match(page, /正在仓库检查 · 保留未读 &amp; 预览/);
    assert.match(page, /时限 1800 秒/);
    assert.doesNotMatch(page, /仓库检查 · 不完整/);
    assert.ok(page.includes(active.pending.dir + "/stdout.log"));
    assert.doesNotMatch(page, /test diagnostic|checking current HEAD|data-copy="ronde retry/);
    const events = readFileSync(lines, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(events.some((tasks) => tasks[0]?.pending?.checkName === name));
    assert.ok(
      events.every((tasks) => tasks.length === 1),
      "a report refresh must not start a fresh intake",
    );
    child.kill("SIGTERM");
    writeFileSync(release, "");
    assert.equal((await closed)[0], 0);
    assert.doesNotMatch(readFileSync(report, "utf8"), /正在仓库检查/);
  } finally {
    if (!existsSync(release)) writeFileSync(release, "");
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await closed;
    }
  }
});

for (const kind of ["json", "codex", "pi", "opencode", "damaged", "partial"]) {
  test("stale session usage is accounted once without adopting its answer · " + kind, async (t) => {
    const f = lab(t, [ticket(182)]);
    const initial = f.readConfig().agent;
    if (kind === "pi" || kind === "opencode") {
      f.configure({
        stageAgents: {
          assess: { ...initial, driver: kind, model: "opencode-go/deepseek-v4.1-flash" },
        },
      });
      f.setup(`
        process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
        const text=JSON.stringify(assessment);
        const emit=event=>console.log(JSON.stringify(event));
        if("${kind}"==="pi"){
          const message={role:"assistant",stopReason:"stop",content:[{type:"text",text}],usage:{totalTokens:22}};
          emit({type:"message_end",message});
          emit({type:"agent_end",messages:[message]});
        }else{
          emit({type:"step_start"});
          emit({type:"text",part:{text}});
          emit({type:"step_finish",part:{tokens:{input:13,output:9},reason:"stop"}});
        }
        process.exit(0);
      `);
    } else if (kind === "codex" || kind === "partial") {
      f.configure({ agent: { ...initial, driver: "codex" } });
      f.setup(
        'process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");' +
          'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:13,output_tokens:9}}));' +
          'writeFileSync(process.argv[process.argv.indexOf("-o")+1],JSON.stringify(assessment));' +
          (kind === "partial" ? 'console.log("truncated");process.exit(1);' : "process.exit(0);"),
      );
    } else {
      f.setup('process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");reply(assessment,31)');
    }
    crashController(f);
    const task = JSON.parse(f.cli("show", "182", "--json"));
    const dir = task.pending.dir;
    await eventually(
      () =>
        existsSync(join(dir, "exit.json")) && !JSON.parse(f.cli("show", "182", "--json")).running,
      "supervisor did not finish",
    );
    if (kind === "damaged")
      writeFileSync(join(dir, "stdout.log"), JSON.stringify({ tokens: 999, result: {} }));
    f.configure({ agent: initial, stageAgents: undefined });
    f.update([ticket(182, { title: "Different requirement" })]);
    const spent = kind === "damaged" ? 0 : kind === "json" ? 31 : 22;
    const missing = Number(kind === "damaged" || kind === "partial");
    for (let i = 0; i < 2; i++) {
      const [stale] = JSON.parse(f.cli("sync", "--json"));
      assert.equal(stale.status, "incomplete", stale.message);
      assert.equal(stale.spec, undefined);
      assert.equal(stale.phase, "assess");
      assert.equal(stale.pending, undefined);
      assert.equal(stale.tokens, spent);
      assert.equal(stale.unknownUsage, missing);
      assert.equal(f.requests().length, 1);
    }
    f.setup("");
    f.cli("retry", "182");
    const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
    assert.equal(planned.spec.goal, "Different requirement");
    assert.equal(planned.version, 1);
    assert.equal(planned.tokens, spent + 17);
    assert.equal(planned.unknownUsage, missing);
    assert.equal(f.requests().length, 2);
  });
}

test("a remote merge counts an orphaned review once and keeps the missing gate warning", async (t) => {
  const f = lab(t, [ticket(186)], { checks: green, parallelVerify: false });
  enableVerify(f);
  f.setup(
    worker +
      'if(stage==="review")process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");' +
      review,
  );
  crashController(f);
  const task = JSON.parse(f.cli("show", "186", "--json"));
  assert.equal(task.phase, "review");
  await eventually(
    () =>
      existsSync(join(task.pending.dir, "exit.json")) &&
      !JSON.parse(f.cli("show", "186", "--json")).running,
    "review never finished",
  );
  f.git("merge", "--ff-only", task.branch);
  f.git("push", "-q", "origin", "main");
  writeFileSync(
    join(f.forge, "pulls", "186.json"),
    JSON.stringify({ ...task.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  for (let i = 0; i < 2; i++) {
    const [merged] = JSON.parse(f.cli("sync", "--json"));
    assert.equal(merged.status, "done", merged.message);
    assert.match(merged.mergeWarning, /完整就绪/);
    assert.equal(merged.review, undefined);
    assert.equal(merged.pending, undefined);
    assert.equal(merged.tokens, 51);
    assert.equal(merged.unknownUsage, 0);
    const totals = JSON.parse(f.cli("metrics", "--json"));
    assert.equal(totals.usage.tokens, 51);
    assert.equal(totals.tasks[0].tokens, 51);
  }
  assert.equal(f.requests().length, 3);
});

test("a closed watch output pipe drains the active planning session and saves the last report", async (t) => {
  const f = lab(t, [ticket(191)], { pollSeconds: 1 });
  const release = join(f.root, "finish-reading");
  f.setup(
    "const end=Date.now()+14000;while(!existsSync(" +
      JSON.stringify(release) +
      ")&&Date.now()<end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);",
  );
  const child = spawn(
    process.execPath,
    [entrypoint, "run", "--plan", "--watch", "--json", "--report"],
    {
      cwd: f.repo,
      env: f.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "",
    errors = "";
  child.stdout.setEncoding("utf8").on("data", (data) => (output += data));
  child.stderr.setEncoding("utf8").on("data", (data) => (errors += data));
  const exit = once(child, "exit");
  try {
    await eventually(
      () => f.requests().length === 1 && output.includes("\n"),
      "watch failed to start",
    );
    assert.equal(JSON.parse(output.split("\n")[0]!)[0].issue.number, 191);
    child.stdout.destroy();
    await wait(600);
    writeFileSync(release, "");
    await eventually(
      () => child.exitCode !== null || child.signalCode !== null,
      "watch did not stop after its reader exited",
    );
    assert.equal((await exit)[0], 0, errors);
    assert.equal(errors, "");
    const saved = JSON.parse(f.cli("show", "191", "--json"));
    assert.equal(saved.version, 1);
    assert.equal(saved.phase, "implement");
    assert.equal(saved.running, false);
    assert.equal(saved.pending, undefined);
    assert.equal(f.requests().length, 1);
    const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
    assert.ok(page.includes("Task 191"));
    assert.ok(page.includes("Item 191 exists"));
  } finally {
    if (!existsSync(release)) writeFileSync(release, "");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
