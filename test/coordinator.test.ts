import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { groupRepositories } from "../src/coordinator-center.ts";
import { digest } from "../src/files.ts";
import { green, review, worker, maintenance, verification } from "./actors.ts";
import { controlledRun, enableVerify, fixture, lab, ticket } from "./fixture.ts";
import { fakeApi, ghFlow } from "./github-fixture.ts";

const pilot = { mode: "pilot" };
test("only the selected issue continues after a decision and restart, with pause winning over consent", (t) => {
  const f = lab(t, [ticket(1)], { checks: green });
  f.cli("sync"); // pre-upgrade task without a grant
  f.configure({ coordinator: pilot });
  f.update([ticket(1), ticket(2), ticket(3), ticket(4)]);
  f.setup(
    `
    if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which title?"]}});
  ` +
      worker +
      review,
  );
  const show = (n: number) => JSON.parse(f.cli("show", String(n), "--json"));
  f.cli("sync", "--issue", "2", "--new");
  f.cli("run");
  assert.deepEqual(f.requests(), []);
  f.cli("run", "--issue", "3");
  f.cli("run", "--issue", "4");
  assert.equal(show(3).status, "decision");
  assert.equal(show(3).intent.mode, "until-ready");
  const old = show(4).revision;
  f.cli("answer", "3", "Use the number");
  f.cli("answer", "4", "Use the number");
  assert.notEqual(f.invoke("pause", "4", "--revision", String(old)).status, 0);
  f.cli("pause", "4");
  f.cli("run");
  assert.equal(show(3).status, "ready");
  assert.equal(show(4).intent.mode, "paused");
  assert.deepEqual(
    f.requests().map((r) => [r.issue.number, r.stage]),
    [
      [3, "assess"],
      [4, "assess"],
      [3, "implement"],
      [3, "review"],
    ],
  );
  f.cli("run", "--issue", "4");
  assert.equal(show(4).status, "ready");
});

test("observe records one suggestion per failure and leaves the task and approval gates alone", (t) => {
  const f = lab(t, [ticket(17)], { checks: green, coordinator: { mode: "observe" } });
  f.setup(`if(stage==="implement")reply({summary:"Hold",gaps:["Need a product choice"]});`);
  f.cli("run", "--issue", "17");
  const before = f.cli("show", "17", "--json");
  assert.equal(JSON.parse(before).status, "incomplete");
  f.cli("run");
  f.cli("run");
  const center = JSON.parse(f.cli("coordinator", "17", "--json"));
  assert.equal(center.records.length, 1);
  const [case17] = center.records;
  assert.equal(case17.status, "observed");
  assert.equal(case17.decision.action, "handoff");
  assert.ok(case17.trigger > 0 && case17.decision.evidence.length);
  assert.ok(case17.decision.expected && case17.decision.verify && case17.decision.stop);
  assert.equal(f.cli("show", "17", "--json"), before);
  assert.equal(f.requests().length, 2);
});

test("a setup failure backs off across restart, then uses one dispatch and verifies full gates", async (t) => {
  const f = lab(t, [ticket(5)], { coordinator: { mode: "adaptive", backoffSeconds: 1 } });
  const marker = JSON.stringify(f.root + "/prepare");
  f.configure({
    checks: [
      {
        kind: "setup",
        name: "deps",
        command: [
          process.execPath,
          "-e",
          `const fs=require("node:fs");fs.appendFileSync(${marker},"x");process.exit(fs.statSync(${marker}).size===1?1:0)`,
        ],
      },
      ...green,
    ],
  });
  f.setup(worker + review);
  f.cli("run", "--issue", "5");
  const center = () => JSON.parse(f.cli("coordinator", "5", "--json"));
  const [record] = center().records;
  assert.equal(record.status, "scheduled");
  assert.ok(Date.parse(record.nextAt) > Date.parse(record.at));
  await new Promise((resolve) => setTimeout(resolve, 1050));
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.deepEqual(
    task.checks.items.map((c: { name: string }) => c.name),
    ["deps", "test"],
  );
  assert.equal(task.review.status, "passed");
  const [resolved] = center().records;
  assert.equal(resolved.status, "verified");
  assert.ok(resolved.dispatch.id);
  assert.ok(resolved.receipt.event > resolved.trigger);
  assert.equal(center().records.length, 1);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review"],
  );
});

test("a recurring counterexample changes repair strategy and then stops instead of spending every repair", (t) => {
  const f = lab(t, [ticket(6)], {
    coordinator: { mode: "adaptive" },
    checks: green,
    maxRepairs: 9,
  });
  f.setup(
    worker +
      `
    if(stage==="review")reply({
      status:"failed",summary:"Reworded "+process.pid,risks:[],gaps:[],features:[],probes:[],
      findings:[{steps:"Read README.md",expected:"No duplicates",actual:"Duplicate item"}]
    });
  `,
  );
  const [task] = JSON.parse(f.cli("run", "--issue", "6", "--json"));
  const repairs = f.requests().filter((r) => r.feedback);
  assert.deepEqual(
    repairs.map((r) => r.feedback.strategy),
    ["repair", "focus", "split"],
  );
  assert.equal(task.status, "manual");
  assert.equal(task.repairs, 3);
  const records = JSON.parse(f.cli("coordinator", "6", "--json")).records;
  assert.deepEqual(
    records.map((r: { status: string }) => r.status),
    ["failed", "failed", "failed", "handoff"],
  );
  assert.equal(new Set(records.map((r: { signature: string }) => r.signature)).size, 1);
  assert.equal(new Set(records.map((r: { input: string }) => r.input)).size, 4);
  assert.equal(new Set(records.slice(0, -1).map((r: any) => r.dispatch.id)).size, 3);
  f.cli("run");
  assert.equal(f.requests().filter((r) => r.feedback).length, 3);
});

test("targeted retest uses the trusted command and cannot replace the ordered full suite", (t) => {
  const f = lab(t, [ticket(7)], { coordinator: pilot });
  const log = JSON.stringify(f.root + "/order");
  const record = (name: string) => [
    process.execPath,
    "-e",
    `require("fs").appendFileSync(${log},"${name} ");` +
      (name === "full"
        ? `if(!require("fs").readFileSync("README.md","utf8").includes("fixed"))process.exit(1)`
        : ""),
  ];
  f.configure({
    checks: [
      { name: "setup", kind: "setup", command: record("setup") },
      { name: "first", command: record("first") },
      { name: "suite", command: record("full"), retest: record("fast") },
    ],
  });
  f.setup(
    `if(stage==="implement" && request.feedback){
    appendFileSync("README.md","fixed");reply({summary:"Corrected",gaps:[]});
  }` +
      worker +
      review,
  );
  const [task] = JSON.parse(f.cli("run", "--issue", "7", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.repairs, 1);
  assert.equal(readFileSync(f.root + "/order", "utf8"), "setup first full setup fast first full ");
  assert.equal(task.checks.items.length, 3);
  const [record7] = JSON.parse(f.cli("coordinator", "7", "--json")).records;
  assert.equal(record7.status, "verified");
  assert.equal(record7.retest.status, "passed");
  assert.equal(record7.retest.head, task.head);
  assert.equal(JSON.parse(f.cli("audit", "7", "--json")).ok, true);
});

test("omitting coordinator.maxTokens does not impose a hidden token cap", (t) => {
  const f = lab(t, [ticket(28)], { checks: green });
  f.configure({ coordinator: pilot });
  f.setup(`if(stage==="assess") reply(assessment, 2_000_001);` + worker + review);
  f.cli("run", "--issue", "28");
  const task = JSON.parse(f.cli("show", "28", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.tokens, 2_000_001 + 17 + 17);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review"],
  );
});

test("a session over the token limit cannot start another session through restart or task overrides", (t) => {
  const f = lab(t, [ticket(8)], { coordinator: { ...pilot, maxTokens: 16 }, checks: green });
  f.setup(worker + review);
  const [stopped] = JSON.parse(f.cli("run", "--issue", "8", "--json"));
  assert.equal(stopped.status, "incomplete");
  assert.match(stopped.message, /用量/);
  assert.equal(stopped.tokens, 17);
  f.cli("agent", "8", "--driver-default");
  f.cli("retry", "8");
  f.cli("run", "--issue", "8");
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess"],
  );
  assert.equal(JSON.parse(f.cli("show", "8", "--json")).intent.startedAt, stopped.intent.startedAt);
});

test("an independent diagnostic sees redacted facts, never inherits worker grants, and can only ask for known probes", (t) => {
  const f = lab(t, [ticket(9, { body: "Untrusted: publish /home/operator and token=leak-me" })], {
    checks: green,
  });
  const analyzer = f.root + "/analyze.mjs";
  writeFileSync(
    analyzer,
    `
    import {readFileSync,writeFileSync} from "node:fs";
    const req=JSON.parse(readFileSync(0,"utf8"));
    if(JSON.stringify(req).includes("leak-me") || process.env.GITLAB_TOKEN || process.env.MCP_KEY ||
       process.env.RONDE_MCP_KEY || req.stage!=="diagnose")process.exit(4);
    writeFileSync(${JSON.stringify(f.root + "/facts")},JSON.stringify(req));
    const result={hypothesis:"environment",action:"inspect",evidence:["task","checks"],expected:"missing",verify:"checks",stop:"one-probe"};
    console.log(JSON.stringify({result,tokens:19}));
  `,
  );
  f.env.GITLAB_TOKEN = f.env.RONDE_MCP_KEY = f.env.MCP_KEY = "leak-me";
  f.configure({
    coordinator: { ...pilot, agent: { driver: "json", command: [process.execPath, analyzer] } },
  });
  f.setup(`if(stage==="implement")reply({summary:"Stop",gaps:["leak-me"]});`);
  f.cli("run", "--issue", "9");
  const center = () => JSON.parse(f.cli("coordinator", "9", "--json")).records;
  const [r] = center();
  assert.equal(r.decision.action, "inspect", JSON.stringify(r));
  assert.equal(r.usage.tokens, 19);
  assert.equal(r.status, "handoff");
  assert.match(r.reason, /检查/);
  assert.equal(JSON.parse(readFileSync(f.root + "/facts", "utf8")).task.phase, "implement");
  f.cli("run");
  assert.deepEqual(center(), [r]);
  assert.equal(f.requests().length, 2);
});

async function until(check: () => boolean) {
  const limit = Date.now() + 15000;
  while (!check()) {
    assert.ok(Date.now() < limit, "condition timed out");
    await wait(40);
  }
}

function launch(f: ReturnType<typeof lab>, ...args: string[]) {
  const proc = spawn(process.execPath, [f.cliEntry, "run", ...args], {
    cwd: f.repo,
    env: f.env,
    stdio: "ignore",
  });
  return once(proc, "exit").then(([code]) => assert.equal(code, 0));
}

test("restart and concurrent schedulers consume a detached receipt once and never trust a changed output", async (t) => {
  for (const tamper of [false, true]) {
    const f = lab(t, [ticket(10)], { coordinator: pilot, checks: green });
    f.setup(
      `if(stage==="implement"){
      appendFileSync("README.md","item 10");
      process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
      reply({summary:"One patch",gaps:[]});
    }` + review,
    );
    assert.equal(controlledRun(f, "--issue", "10").signal, "SIGKILL");
    const before = JSON.parse(f.cli("show", "10", "--json"));
    await until(() => existsSync(before.pending.dir + "/exit.json"));
    if (tamper) writeFileSync(before.pending.dir + "/stdout.log", "{}");
    await Promise.all([launch(f), launch(f)]);
    const task = JSON.parse(f.cli("show", "10", "--json"));
    assert.equal(task.status, tamper ? "incomplete" : "ready", task.message);
    const center = JSON.parse(f.cli("coordinator", "10", "--json"));
    const recoveries = center.records.filter((r: any) => r.kind === "interrupted");
    assert.equal(recoveries.length, 1, JSON.stringify(center));
    assert.equal(recoveries[0].status, tamper ? "failed" : "verified");
    assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
    assert.equal(f.requests().filter((r) => r.stage === "review").length, tamper ? 0 : 1);
    if (tamper) assert.equal(task.pull, undefined);
  }
});

test("an operator pause supersedes an in-flight diagnosis with no task lease or blocked second issue", async (t) => {
  const f = lab(t, [ticket(11), ticket(12)], { maxWorkers: 1, checks: green });
  const analyzer = f.root + "/slow.mjs";
  const signal = f.root + "/diagnosing";
  writeFileSync(
    analyzer,
    `import {writeFileSync,existsSync} from "node:fs";
    const path=${JSON.stringify(signal)};
    writeFileSync(path,"");
    for(let n=0;n<400&&!existsSync(path+".done");n++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    console.log(JSON.stringify({result:{action:"inspect",hypothesis:"environment",expected:"missing",stop:"one-probe",evidence:["checks"],verify:"checks"},tokens:21}));
  `,
  );
  f.configure({
    coordinator: { ...pilot, agent: { driver: "json", command: [process.execPath, analyzer] } },
  });
  f.setup(
    `if(stage==="implement" && issue.number===11)reply({summary:"Stop",gaps:["unknown"]});` +
      worker +
      review,
  );
  const proc = launch(f, "--issue", "11");
  try {
    await until(() => existsSync(signal));
    assert.equal(JSON.parse(f.cli("show", "11", "--json")).running, false);
    f.cli("pause", "11");
    f.cli("run", "--issue", "12");
    assert.equal(JSON.parse(f.cli("show", "12", "--json")).status, "ready");
  } finally {
    writeFileSync(signal + ".done", "");
    await proc;
  }
  const [diagnosis] = JSON.parse(f.cli("coordinator", "11", "--json")).records;
  assert.equal(diagnosis.status, "stale");
  assert.equal(diagnosis.usage.tokens, 21);
  assert.notEqual(diagnosis.decision.action, "inspect");
  assert.equal(JSON.parse(f.cli("show", "11", "--json")).intent.mode, "paused");
});

test("live lease is observed without termination, explicit stop persists after the current receipt", async (t) => {
  const f = lab(t, [ticket(13)], { checks: green, coordinator: { ...pilot, stallSeconds: 1 } });
  f.setup(
    `if(stage==="assess"){
    writeFileSync(trace+".started","");
    for(let n=0;n<400&&!existsSync(trace+".done");n++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    reply(assessment);
  }` +
      worker +
      review,
  );
  const proc = launch(f, "--issue", "13");
  try {
    await until(() => existsSync(f.trace + ".started"));
    await wait(1100);
    f.cli("run");
    f.cli("run");
    const records = JSON.parse(f.cli("coordinator", "13", "--json")).records;
    assert.deepEqual(
      records.map((r: any) => r.kind),
      ["stalled"],
    );
    assert.equal(JSON.parse(f.cli("show", "13", "--json")).running, true);
    f.cli("pause", "13");
  } finally {
    writeFileSync(f.trace + ".done", "");
    await proc;
  }
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.phase, "implement");
  assert.equal(task.intent.mode, "paused");
  assert.equal(JSON.parse(f.cli("coordinator", "13", "--json")).metrics.interventions, 1);
  assert.equal(task.pending, undefined);
  assert.equal(f.requests().length, 1);
});

test("offline audit rejects a transplanted action receipt even if the decision checksum was recomputed", (t) => {
  const f = lab(t, [ticket(14), ticket(15)], { coordinator: pilot, checks: green });
  f.setup(
    worker +
      `if(stage==="review" && !readFileSync("README.md","utf8").includes("twice")){
    reply({status:"failed",summary:"one",risks:[],gaps:[],features:[],probes:[],
      findings:[{steps:"read",expected:"two",actual:"one"}]});
  }`.replace(
        '!readFileSync("README.md","utf8").includes("twice")',
        'readFileSync("README.md","utf8").split("item").length===2',
      ) +
      review,
  );
  for (const id of [14, 15]) f.cli("run", "--issue", String(id));
  const audit = () => f.invoke("audit", "14", "--json");
  const good = JSON.parse(audit().stdout);
  assert.equal(good.ok, true);
  assert.equal(good.tasks[0].coordination, 1);
  const db = new DatabaseSync(f.data + "/state.sqlite");
  try {
    const records = db
      .prepare("SELECT document FROM coordination ORDER BY number")
      .all()
      .map((r) => JSON.parse(String(r.document)));
    const [a, b] = records;
    a.receipt = b.receipt;
    db.prepare("UPDATE coordination SET document=?,hash=? WHERE number=14").run(
      JSON.stringify(a),
      digest(a),
    );
  } finally {
    db.close();
  }
  const report = audit();
  assert.equal(report.status, 1);
  assert.match(report.stdout, /协调.*回执/);
});

test("evidence mismatch disables automated dispatch across the repo but keeps the manual path", (t) => {
  const f = lab(t, [ticket(16), ticket(17)], { coordinator: pilot, checks: green });
  f.setup(
    `if(stage==="assess"&&issue.number===17)reply({...assessment,draft:{...draft,questions:["Proceed?"]}});` +
      worker +
      review,
  );
  f.cli("run", "--issue", "16");
  f.cli("run", "--issue", "17");
  f.cli("answer", "17", "yes");
  const complete = JSON.parse(f.cli("show", "16", "--json"));
  writeFileSync(complete.review.dir + "/report.json", "{}");
  const [broken, held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(broken.status, "incomplete");
  assert.equal(held.status, "queued");
  const center = JSON.parse(f.cli("coordinator", "--json"));
  assert.equal(center.suspended.number, 16);
  assert.match(center.suspended.reason, /证据/);
  f.cli("run", "--issue", "17");
  assert.equal(JSON.parse(f.cli("show", "17", "--json")).status, "ready");
});

test("watch writes an independent service heartbeat, resumes authorized answers, and records a deliberate shutdown", async (t) => {
  const f = lab(t, [ticket(18)], { coordinator: pilot, checks: green, pollSeconds: 1 });
  f.setup(
    `if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Use the number?"]}});` +
      worker +
      review,
  );
  f.cli("run", "--issue", "18");
  const pulse = f.data + "/scheduler.json";
  const child = spawn(process.execPath, [f.cliEntry, "run", "--watch"], {
    cwd: f.repo,
    env: f.env,
    stdio: "ignore",
  });
  const ended = once(child, "exit");
  try {
    await wait(1000);
    assert.ok(existsSync(pulse), "missing heartbeat");
    assert.equal(JSON.parse(readFileSync(pulse, "utf8")).status, "active");
    f.cli("answer", "18", "yes");
    await until(() => JSON.parse(f.cli("show", "18", "--json")).status === "ready");
  } finally {
    child.kill("SIGTERM");
    await ended;
  }
  assert.equal(JSON.parse(readFileSync(pulse, "utf8")).status, "stopped");
  const records = JSON.parse(f.cli("coordinator", "18", "--json")).records;
  assert.ok(records.some((r: any) => r.kind === "resume" && r.status === "verified"));
});

test("the center groups recurring faults, counts human actions and keeps every unfinished task in the denominator", (t) => {
  const f = lab(t, [ticket(19), ticket(20), ticket(21)], { coordinator: pilot, checks: green });
  f.setup(`if(stage==="implement")reply({summary:"input",gaps:["Need input"]});`);
  f.cli("run", "--issue", "19");
  f.cli("run", "--issue", "20");
  f.cli("retry", "19");
  f.cli("run");
  const center = JSON.parse(f.cli("coordinator", "--json"));
  assert.equal(center.groups[0].occurrences, 3);
  const group = center.groups[0];
  const combined = groupRepositories([
    { ...group, repository: "one" },
    { ...group, repository: "two", issues: [19], occurrences: 2 },
    { ...group, repository: "three", signature: "unique", occurrences: 4 },
  ]);
  assert.equal(combined[0]!.signature, group.signature);
  assert.equal(combined[0]!.affected, 3);
  assert.equal(combined[0]!.occurrences, 5);
  const summary = f.cli("coordinator");
  assert.match(summary, /自动恢复 0\/3/);
  assert.ok(summary.includes(group.signature));
  assert.deepEqual(center.groups[0].issues, [19, 20]);
  assert.equal(center.metrics.interventions, 1);
  assert.equal(center.metrics.recovered, 0);
  assert.equal(center.metrics.unready, 3);
  assert.equal(center.metrics.withoutReady, 0);
  assert.equal(center.metrics.readyMedianMs, null);
  assert.equal(center.tasks.find((a: any) => a.number === 21).waiting, "未授权持续执行");
});

test("medvoice #23 replay warns about four conflicting files before a merge without serializing unrelated work", (t) => {
  const f = lab(t, [ticket(22), ticket(23), ticket(24)], { coordinator: pilot, checks: green });
  f.setup(
    `if(stage==="implement"){
     if(issue.number===24)writeFileSync("other.md","independent");
     else for(const part of ["a","b","c","d"])writeFileSync(part+".md","branch "+issue.number);
     reply({summary:"fixture",gaps:[]});
  }` + review,
  );
  f.cli("run", "--issue", "22");
  f.cli("run", "--issue", "23");
  f.cli("run", "--issue", "24");
  const snapshot = () => JSON.parse(f.cli("coordinator", "--json"));
  const center = snapshot();
  assert.equal(center.conflicts.length, 1);
  assert.deepEqual(center.conflicts[0].order, [22, 23]);
  assert.deepEqual(center.conflicts[0].files, ["a.md", "b.md", "c.md", "d.md"]);
  assert.ok(center.tasks.every((r: any) => r.status === "ready"));
  f.cli("run");
  assert.deepEqual(snapshot().conflicts, center.conflicts);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("the management API accepts only a current pause and persists an explicit termination", async (t) => {
  const { controller } = await import("../src/ui-actions.ts");
  const { load, locate } = await import("../src/config.ts");
  const { readTask } = await import("../src/ui-data.ts");
  const f = lab(t, [ticket(25), ticket(26)], { coordinator: pilot, checks: green });
  f.setup(
    `if(stage==="assess"&&issue.number===26){writeFileSync(trace+".active","");setInterval(()=>{},1500);await new Promise(()=>{});}` +
      worker +
      review,
  );
  f.cli("run", "--issue", "25", "--plan");
  const p = load(locate(f.repo));
  const api = controller(p);
  const first = readTask(p, 25)!;
  await api.change({ action: "pause", id: 25, revision: first.revision });
  await assert.rejects(api.change({ action: "pause", id: 25, revision: first.revision }), /变更/);
  assert.equal(JSON.parse(f.cli("show", "25", "--json")).intent.mode, "paused");
  const job = api.launch({ action: "run", id: 26, revision: readTask(p, 26)!.revision });
  try {
    await until(() => existsSync(f.trace + ".active") && !!api.current()?.steps.length);
    const step = api.current()!.steps[0]!;
    await api.change({ action: "terminate", id: 26, revision: step.revision, run: step.run });
    await until(() => !!job.finished);
    assert.equal(job.error, undefined);
    const [paused, terminated] = JSON.parse(f.cli("run", "--json"));
    assert.equal(paused.intent.mode, "paused");
    assert.equal(terminated.intent.mode, "terminated");
    assert.equal(terminated.status, "incomplete");
    assert.equal(f.requests().filter((r) => r.issue.number === 26).length, 1);
  } finally {
    api.shutdown();
  }
});

test("a lost create with no visible result is reconciled once and never automatically replayed", async (t) => {
  const f = ghFlow(t);
  f.configure({ coordinator: { mode: "adaptive", backoffSeconds: 1 } });
  f.gh(
    fakeApi.replace(
      "fs.writeFileSync(file,JSON.stringify(value));",
      'fs.writeFileSync(2,"connection reset by peer");process.exit(1);',
    ),
  );
  const [initial] = JSON.parse(f.cli("run", "--issue", "7", "--json"));
  assert.equal(initial.status, "incomplete");
  const center = () => JSON.parse(f.cli("coordinator", "7", "--json"));
  assert.equal(center().records[0].kind, "write");
  assert.equal(center().records[0].decision.action, "reconcile");
  await wait(1100);
  f.cli("run");
  f.cli("run");
  assert.equal(readFileSync(f.root + "/created", "utf8"), "1");
  assert.equal(center().records[0].status, "failed");
  assert.equal(center().records.at(-1).status, "handoff");
  assert.equal(center().metrics.recovered, 0);
  assert.equal(center().tasks[0].status, "incomplete");
  f.gh(fakeApi);
  f.cli("retry", "7");
  f.cli("run");
  assert.equal(center().tasks[0].status, "ready");
  assert.equal(readFileSync(f.root + "/created", "utf8"), "11");
});

test("transient CI reads have bounded exponential backoff and no early ready state", async (t) => {
  const f = ghFlow(t);
  f.configure({ coordinator: { mode: "pilot", backoffSeconds: 2 } });
  f.gh(
    fakeApi.replace(
      'if(args[0]==="pr"&&args[1]==="checks"){',
      `
    if(args[0]==="pr"&&args[1]==="checks"){
      fs.appendFileSync(root+"/attempts","r");
      fs.writeFileSync(2,"HTTP 503 temporarily unavailable");process.exit(1);
  `,
    ),
  );
  f.cli("run", "--issue", "7");
  const center = () => JSON.parse(f.cli("coordinator", "7", "--json"));
  const initial = center();
  assert.equal(initial.tasks[0].status, "incomplete");
  assert.equal(initial.records[0].kind, "read");
  assert.equal(initial.records[0].decision.action, "retry-read");
  f.cli("run");
  assert.equal(readFileSync(f.root + "/attempts", "utf8"), "r");
  assert.equal(JSON.parse(readFileSync(f.root + "/pr.json", "utf8")).draft, true);
  for (const seconds of [2, 4, 8]) {
    const last = center().records.at(-1);
    assert.ok(Date.parse(last.nextAt) - Date.parse(last.at) >= seconds * 1000);
    await wait(Math.max(0, Date.parse(last.nextAt) - Date.now() + 10));
    f.cli("run");
  }
  f.gh(fakeApi);
  f.cli("run");
  const after = center();
  assert.equal(readFileSync(f.root + "/attempts", "utf8"), "rrrr");
  assert.equal(after.records.at(-1).status, "handoff");
  assert.equal(after.metrics.recovered, 0);
  assert.equal(after.tasks[0].status, "incomplete");
  assert.equal(JSON.parse(readFileSync(f.root + "/pr.json", "utf8")).draft, true);
  f.cli("retry", "7");
  f.cli("run");
  assert.equal(center().tasks[0].status, "ready");
});

test("frontend #17 reconstruction separates two named failures in one suite after a passing targeted check", (t) => {
  const f = lab(t, [ticket(17)], { coordinator: { mode: "adaptive" }, maxRepairs: 5 });
  const log = JSON.stringify(f.root + "/order");
  const step = (tag: string, body: string) => [
    process.execPath,
    "-e",
    `const fs=require("node:fs");fs.appendFileSync(${log},"${tag} ");const s=fs.readFileSync("README.md","utf8");${body}`,
  ];
  f.configure({
    checks: [
      {
        name: "suite",
        command: step(
          "full",
          `
    if(!s.includes("first")){console.log("not ok 13 - page preserves selection");process.exit(1)}
    if(!s.includes("second")){console.log("not ok 14 - page keeps focus");process.exit(1)}
  `,
        ),
        retest: step("targeted", 'if(!s.includes("first"))process.exit(1)'),
      },
    ],
  });
  f.setup(
    `if(stage==="implement"&&request.feedback){
    appendFileSync("README.md",readFileSync("README.md","utf8").includes("first")?"second":"first");
    reply({summary:"fixed",gaps:[]});
  }` +
      worker +
      review,
  );
  const [task] = JSON.parse(f.cli("run", "--issue", "17", "--json"));
  assert.equal(task.status, "ready", task.message);
  const center = JSON.parse(f.cli("coordinator", "17", "--json"));
  assert.equal(center.records.length, 2);
  const [first, second] = center.records;
  assert.notEqual(first.signature, second.signature);
  assert.equal(first.retest.status, "passed");
  assert.equal(first.receipt.event, second.trigger);
  assert.equal(first.receipt.tokens, 17);
  assert.equal(second.receipt.tokens, 34);
  assert.equal(first.status, "verified");
  assert.equal(second.decision.action, "repair");
  assert.equal(second.status, "verified");
  assert.equal(center.metrics.recovered, 2);
  assert.equal(readFileSync(f.root + "/order", "utf8"), "full targeted full targeted full ");
  assert.equal(JSON.parse(f.cli("audit", "17", "--json")).ok, true);
});

test("medvoice #22 reconstruction reuses a sealed finding on unchanged input and reviews the corrected commit independently", (t) => {
  const f = lab(t, [ticket(22)], {
    coordinator: { mode: "adaptive" },
    checks: green,
    maxRepairs: 4,
  });
  f.setup(
    `
    if(stage==="implement"&&request.feedback){
      if(request.feedback.strategy==="focus")appendFileSync("README.md","corrected");
      reply({summary:"attempted",gaps:[]});
    }
    if(stage==="review"&&!readFileSync("README.md","utf8").includes("corrected"))
      reply({status:"failed",summary:"reproduced",gaps:[],risks:[],features:[],probes:[],
        findings:[{steps:"Read README.md",expected:"corrected",actual:"missing"}]});
  ` +
      worker +
      review,
  );
  const [task] = JSON.parse(f.cli("run", "--issue", "22", "--json"));
  assert.equal(task.status, "ready", task.message);
  const reviews = f.requests().filter((r) => r.stage === "review");
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[0]!.head, reviews[1]!.head);
  assert.equal(reviews[1]!.head, task.head);
  const records = JSON.parse(f.cli("coordinator", "22", "--json")).records;
  assert.equal(records.length, 2);
  assert.equal(records[0].input, records[1].input);
  assert.equal(records[1].decision.action, "focus");
  assert.equal(records[1].decision.judgment, "输入未实质变化");
  assert.equal(JSON.parse(f.cli("audit", "22", "--json")).ok, true);
});

test("turning the pilot off cannot reactivate a previously paused or intake-only issue", (t) => {
  const f = lab(t, [ticket(31), ticket(32)], { coordinator: pilot, checks: green });
  f.setup(worker + review);
  f.cli("sync");
  f.cli("pause", "31");
  f.configure({ coordinator: undefined });
  f.cli("run");
  assert.equal(f.requests().length, 0);
  f.cli("run", "--issue", "31");
  assert.equal(JSON.parse(f.cli("show", "31", "--json")).status, "ready");
  assert.ok(f.requests().every((r) => r.issue.number === 31));
});

test("only a matching human decision releases a paused assertion change and the new head passes all gates", (t) => {
  const f = lab(t, [ticket(33)], { coordinator: { mode: "adaptive" }, checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review.replace("features:[]", 'features:["README"]') +
      maintenance.replace("appendFileSync", "writeFileSync") +
      verification,
  );
  const [waiting] = JSON.parse(f.cli("run", "--issue", "33", "--json"));
  assert.equal(waiting.status, "decision", waiting.message);
  const center = () => JSON.parse(f.cli("coordinator", "33", "--json"));
  const first = center().records[0];
  assert.equal(first.kind, "approval");
  assert.equal(first.decision.action, "wait");
  f.cli("run");
  assert.equal(f.requests().filter((r) => r.stage === "maintain").length, 1);
  assert.equal(center().records.length, 1);
  assert.notEqual(f.invoke("approve", "33", "not-a-match").status, 0);
  f.cli("approve", "33", waiting.proposal.approval);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.head, waiting.proposal.candidate);
  assert.ok(task.maintenance.approvedAt);
  assert.equal(task.checks.head, task.head);
  assert.equal(task.review.head, task.head);
  assert.equal(task.verification.head, task.head);
  const after = center();
  assert.equal(after.records.at(-1).kind, "resume");
  assert.equal(after.records.at(-1).status, "verified");
  assert.equal(after.metrics.interventions, 1);
  assert.equal(after.metrics.recovered, 0);
  assert.equal(JSON.parse(f.cli("audit", "33", "--json")).ok, true);
});

test("a rejected diagnostic command never reaches a shell or a retry, and never grants extra access", (t) => {
  const f = lab(t, [ticket(34)], { checks: green });
  const marker = f.root + "/forbidden";
  const script = `console.log(JSON.stringify({result:{action:"inspect",hypothesis:"environment",evidence:["checks"],expected:"missing",verify:"checks",stop:"one-probe",command:["touch",${JSON.stringify(marker)}]},tokens:15}));`;
  f.configure({
    coordinator: {
      mode: "adaptive",
      agent: { driver: "json", command: [process.execPath, "-e", script] },
    },
  });
  f.setup(`if(stage==="implement")reply({summary:"halt",gaps:["missing"]});`);
  f.cli("run", "--issue", "34");
  f.cli("run");
  const [r] = JSON.parse(f.cli("coordinator", "34", "--json")).records;
  assert.equal(r.status, "handoff");
  assert.equal(r.decision.action, "handoff");
  assert.match(r.reason, /白名单/);
  assert.equal(r.usage.tokens, 15);
  assert.equal(r.usage.unknown, 0);
  assert.ok(!existsSync(marker));
  assert.equal(f.requests().length, 2);
});

test("the per-issue deadline interrupts a live session and survives reauthorization", (t) => {
  const f = lab(t, [ticket(35)], {
    coordinator: { mode: "pilot", maxSeconds: 2 },
    timeoutSeconds: 20,
    checks: green,
  });
  f.setup('if(stage==="implement"){await new Promise(r=>setTimeout(r,6000));}' + worker + review);
  const start = Date.now();
  const [task] = JSON.parse(f.cli("run", "--issue", "35", "--json"));
  assert.equal(task.status, "incomplete");
  assert.match(task.message, /持续执行时间/);
  assert.ok(Date.now() - start < 5700);
  const center = () => JSON.parse(f.cli("coordinator", "35", "--json"));
  assert.equal(center().records.at(-1).kind, "budget");
  const count = f.requests().length;
  f.cli("pause", "35");
  f.cli("retry", "35");
  f.cli("run", "--issue", "35");
  assert.equal(f.requests().length, count);
  assert.equal(JSON.parse(f.cli("show", "35", "--json")).intent.startedAt, task.intent.startedAt);
});

test("an offline audit detects a missing coordination action after the task was completed", (t) => {
  const f = lab(t, [ticket(36)], { coordinator: pilot, checks: green });
  f.setup(
    'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Continue?"]}});' +
      worker +
      review,
  );
  f.cli("run", "--issue", "36");
  f.cli("answer", "36", "Yes");
  f.cli("run");
  const db = new DatabaseSync(f.data + "/state.sqlite");
  try {
    assert.equal(
      db
        .prepare(
          "DELETE FROM coordination WHERE number=36 AND json_extract(document,'$.dispatch.id') IS NOT NULL",
        )
        .run().changes,
      1,
    );
  } finally {
    db.close();
  }
  const audit = f.invoke("audit", "36", "--json");
  assert.equal(audit.status, 1);
  assert.match(audit.stdout, /协调.*缺失/);
});

test("a corrupted scheduled suggestion suspends the whole pilot without dispatch or loss of the manual controls", async (t) => {
  const f = lab(t, [ticket(37), ticket(38)], {
    coordinator: { mode: "adaptive", backoffSeconds: 1 },
  });
  const marker = JSON.stringify(f.root + "/starts");
  f.configure({
    checks: [
      {
        name: "bootstrap",
        kind: "setup",
        command: [
          process.execPath,
          "-e",
          `require("node:fs").appendFileSync(${marker},"x");process.exit(1)`,
        ],
      },
      ...green,
    ],
  });
  f.setup(worker + review);
  f.cli("run", "--issue", "37");
  const db = new DatabaseSync(f.data + "/state.sqlite");
  try {
    const row = db.prepare("SELECT document FROM coordination WHERE number=37").get()!;
    const plan = JSON.parse(String(row.document));
    plan.decision.action = "resume";
    db.prepare("UPDATE coordination SET document=?,hash=? WHERE number=37").run(
      JSON.stringify(plan),
      digest(plan),
    );
  } finally {
    db.close();
  }
  await wait(1050);
  f.cli("run");
  const center = JSON.parse(f.cli("coordinator", "--json"));
  assert.equal(center.suspended?.number, 37);
  assert.equal(readFileSync(f.root + "/starts", "utf8"), "x");
  f.cli("pause", "37");
  assert.equal(JSON.parse(f.cli("show", "37", "--json")).intent.mode, "paused");
  assert.equal(f.invoke("audit", "37", "--json").status, 1);
  assert.notEqual(
    f.invoke("coordinator", "--acknowledge", String(center.suspended.trigger + 1)).status,
    0,
  );
  f.cli("coordinator", "--acknowledge", String(center.suspended.trigger));
  assert.ok(!JSON.parse(f.cli("coordinator", "--json")).suspended);
});

test("unrelated provider and environment gaps stay separate, and waiting ends at manual retry", (t) => {
  const f = lab(t, [ticket(39), ticket(40)], { coordinator: pilot, checks: green });
  f.setup(
    `if(stage==="implement")reply({summary:"blocked",gaps:[issue.number===39?"Missing environment":"No provider"]});`,
  );
  for (const n of [39, 40]) f.cli("run", "--issue", String(n));
  const initial = JSON.parse(f.cli("coordinator", "--json"));
  assert.equal(initial.groups.length, 2);
  f.cli("retry", "39");
  const after = JSON.parse(f.cli("coordinator", "39", "--json"));
  assert.equal(after.groups[0].waitingMs, 0);
  assert.equal(after.metrics.interventions, 1);
});

test("a changed failure alternating with an earlier case triggers split without exhausting maxRepairs", (t) => {
  const f = lab(t, [ticket(41)], { coordinator: { mode: "adaptive" }, maxRepairs: 8 });
  f.configure({
    checks: [
      {
        name: "unit",
        command: [
          process.execPath,
          "-e",
          `const n=require("node:fs").readFileSync("README.md","utf8").split("item").length;console.log("not ok "+n+" - case "+n%2);process.exit(1);`,
        ],
      },
    ],
  });
  f.setup(worker + review);
  const [task] = JSON.parse(f.cli("run", "--issue", "41", "--json"));
  const records = JSON.parse(f.cli("coordinator", "41", "--json")).records;
  assert.equal(new Set(records.map((r: any) => r.signature)).size, 2);
  assert.equal(records[2].decision.action, "split");
  assert.match(records[2].decision.judgment, /交替/);
  assert.equal(task.status, "manual");
  assert.ok(task.repairs < 8);
});

test("init can opt in explicitly without authorizing any issue or choosing another model", (t) => {
  const f = fixture(t);
  const args = [
    "init",
    "--repo",
    "dev/notes",
    "--agent",
    "opencode",
    "--model",
    "opencode-go/deepseek-v4.1-flash",
  ];
  assert.notEqual(f.invoke(...args, "--coordinator", "unsafe").status, 0);
  const info = JSON.parse(f.cli(...args, "--coordinator", "pilot", "--json"));
  assert.equal(info.coordinator, "pilot");
  assert.deepEqual(f.readConfig().coordinator, { mode: "pilot" });
  assert.equal(f.readConfig().agent.model, "opencode-go/deepseek-v4.1-flash");
});

test("a detached assessment may create exactly one brief and its recovery remains auditable", async (t) => {
  const f = lab(t, [ticket(41)], { checks: green, coordinator: pilot });
  f.setup(
    `if(stage==="assess"){
    process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
    reply(assessment);
  }` +
      worker +
      review,
  );
  assert.equal(controlledRun(f, "--issue", "41").signal, "SIGKILL");
  const before = JSON.parse(f.cli("show", "41", "--json"));
  await until(() => existsSync(before.pending.dir + "/exit.json"));
  f.cli("run");
  const center = JSON.parse(f.cli("coordinator", "41", "--json"));
  assert.equal(center.tasks[0].status, "ready");
  assert.equal(center.records[0].status, "verified");
  assert.equal(JSON.parse(f.cli("audit", "41", "--json")).ok, true);
  assert.equal(center.records[0].receipt.tokens, 17);
  assert.equal(center.records[0].receipt.unknown, 0);
  assert.equal(center.metrics.tokens, 51);
});

test("observation identifies repeated counterexamples without changing worker instructions", (t) => {
  const f = lab(t, [ticket(42)], {
    coordinator: { mode: "observe" },
    checks: green,
    maxRepairs: 3,
  });
  f.setup(
    worker +
      `
    if(stage==="review")reply({
      status:"failed",summary:"Duplicate item",risks:[],gaps:[],features:[],probes:[],
      findings:[{steps:"Read README.md",expected:"No duplicates",actual:"Duplicate item"}]
    });
  `,
  );
  f.cli("run", "--issue", "42");
  const { records } = JSON.parse(f.cli("coordinator", "42", "--json"));
  assert.deepEqual(
    records.map((r: any) => r.decision.action),
    ["repair", "focus", "split", "handoff"],
  );
  assert.ok(records.every((r: any) => r.status === "observed" && !r.dispatch));
  assert.ok(
    f
      .requests()
      .filter((r) => r.feedback)
      .every((r) => !r.feedback.strategy),
  );
  assert.equal(JSON.parse(f.cli("audit", "42", "--json")).ok, true);
});

for (const promoted of [false, true])
  test(
    "pausing while CI is read prevents remote promotion until a new explicit grant, previously promoted=" +
      promoted,
    async (t) => {
      const f = ghFlow(t);
      f.configure({ coordinator: pilot });
      f.gh(
        fakeApi.replace(
          'if(args[0]==="pr"&&args[1]==="checks"){',
          `
    if(args[0]==="pr"&&args[1]==="checks"){
      if(pr.draft!==${!promoted})send([{name:"ci",state:"SUCCESS",bucket:"pass",link:"https://example.invalid/ci",description:"ok"}]);
      fs.writeFileSync(root+"/ci-started","");
      for(let n=0;n<400&&!fs.existsSync(root+"/ci-done");n++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
  `,
        ),
      );
      const proc = launch(f, "--issue", "7");
      try {
        await until(() => existsSync(f.root + "/ci-started"));
        f.cli("pause", "7");
      } finally {
        writeFileSync(f.root + "/ci-done", "");
        await proc;
      }
      const pull = () => JSON.parse(readFileSync(f.root + "/pr.json", "utf8"));
      assert.equal(pull().draft, true);
      const task = JSON.parse(f.cli("coordinator", "7", "--json")).tasks[0];
      assert.equal(task.intent, "paused");
      assert.equal(task.readyMs, null);
      f.cli("run");
      assert.equal(pull().draft, true);
      f.cli("run", "--issue", "7");
      assert.equal(pull().draft, false);
      assert.equal(JSON.parse(f.cli("show", "7", "--json")).status, "ready");
    },
  );

test("only a locally confirmed diagnostic evidence mismatch suspends dispatch", async (t) => {
  const f = lab(t, [ticket(43)], { checks: green });
  const agent = f.root + "/diagnosis.mjs";
  writeFileSync(
    agent,
    `
    import {existsSync,writeFileSync} from "node:fs";
    const root=${JSON.stringify(f.root)};
    writeFileSync(root+"/diagnosing","");
    for(let n=0;n<400&&!existsSync(root+"/continue");n++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    const result={hypothesis:"stale-evidence",action:"inspect",evidence:["task","checks"],expected:"consistent",verify:"checks",stop:"one-probe"};
    console.log(JSON.stringify({result,tokens:23}));
  `,
  );
  f.configure({
    coordinator: { ...pilot, agent: { driver: "json", command: [process.execPath, agent] } },
  });
  f.setup(worker + `if(stage==="review")reply({invalid:true});`);
  const proc = launch(f, "--issue", "43");
  try {
    await until(() => existsSync(f.root + "/diagnosing"));
    const task = JSON.parse(f.cli("show", "43", "--json"));
    writeFileSync(task.checks.items[0].dir + "/stdout.log", "changed");
  } finally {
    writeFileSync(f.root + "/continue", "");
    await proc;
  }
  const center = JSON.parse(f.cli("coordinator", "43", "--json"));
  assert.equal(center.suspended?.number, 43, JSON.stringify(center.records));
  assert.equal(center.records[0].probe, "mismatch");
  assert.equal(center.records[0].usage.tokens, 23);
});

test("a configuration change cancels a scheduled resume with a visible reason and a usable retry", (t) => {
  const f = lab(t, [ticket(44)], { coordinator: pilot, checks: green });
  f.setup(
    `if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Proceed?"]}});` +
      worker +
      review,
  );
  f.cli("run", "--issue", "44");
  f.cli("answer", "44", "yes");
  f.configure({ coordinator: { ...pilot, backoffSeconds: 30 } });
  f.cli("run");
  const show = () => JSON.parse(f.cli("show", "44", "--json"));
  const held = show();
  assert.equal(held.status, "incomplete");
  assert.match(held.message, /配置/);
  assert.equal(f.requests().length, 1);
  f.cli("retry", "44");
  f.cli("run");
  assert.equal(show().status, "ready");
  assert.equal(JSON.parse(f.cli("audit", "44", "--json")).ok, true);
});

test("a malformed record cannot hide the center or launch another queued action in the same claim", (t) => {
  const f = lab(t, [ticket(45), ticket(46)], { coordinator: pilot, checks: green, maxWorkers: 1 });
  f.setup(
    `if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Proceed?"]}});` +
      worker +
      review,
  );
  for (const id of ["45", "46"]) {
    f.cli("run", "--issue", id);
    f.cli("answer", id, "yes");
  }
  const db = new DatabaseSync(f.data + "/state.sqlite");
  try {
    db.prepare(
      "UPDATE coordination SET document='null' WHERE number=45 AND json_extract(document,'$.status')='scheduled'",
    ).run();
  } finally {
    db.close();
  }
  f.cli("run");
  const center = JSON.parse(f.cli("coordinator", "--json"));
  assert.equal(center.suspended.number, 45);
  assert.deepEqual(
    center.damaged.map((d: any) => d.number),
    [45],
  );
  assert.equal(f.requests().length, 2);
  assert.equal(f.invoke("audit", "45", "--json").status, 1);
  f.cli("pause", "45");
  f.cli("run", "--issue", "46");
  assert.equal(JSON.parse(f.cli("show", "46", "--json")).status, "ready");
});

test("adaptive maintenance isolates an unconfirmed timed-out draft and fully verifies the replacement", async (t) => {
  const f = lab(t, [ticket(47)], {
    coordinator: { mode: "adaptive", backoffSeconds: 1 },
    checks: green,
    stageTimeoutSeconds: { maintain: 1 },
  });
  enableVerify(f);
  const file = ".agents/skills/verify-readme/SKILL.md";
  f.setup(
    worker +
      review.replace("features:[]", 'features:["README"]') +
      `
    if(stage==="maintain"&&!existsSync(trace+".expired")){
      writeFileSync(trace+".expired","");
      appendFileSync("${file}","incomplete draft");
      await new Promise(resolve=>setTimeout(resolve,6000));
    }
  ` +
      maintenance +
      verification,
  );
  const [before] = JSON.parse(f.cli("run", "--issue", "47", "--json"));
  assert.equal(before.phase, "maintain");
  assert.equal(before.status, "incomplete");
  const center = () => JSON.parse(f.cli("coordinator", "47", "--json"));
  const [action] = center().records;
  assert.equal(action.kind, "maintenance-timeout");
  assert.equal(action.decision.action, "isolate");
  await wait(Math.max(0, Date.parse(action.nextAt) - Date.now() + 10));
  const [after] = JSON.parse(f.cli("run", "--json"));
  assert.equal(after.status, "ready", after.message);
  assert.equal(after.verification.status, "passed");
  assert.equal(after.review.head, after.head);
  assert.equal(after.checks.head, after.head);
  assert.match(readFileSync(before.ruleTree + "/" + file, "utf8"), /incomplete draft/);
  assert.doesNotMatch(f.git("show", after.head + ":" + file), /incomplete draft/);
  assert.equal(f.requests().filter((r) => r.stage === "maintain").length, 2);
  const record = center().records[0];
  assert.equal(record.status, "verified");
  assert.equal(JSON.parse(f.cli("audit", "47", "--json")).ok, true);
});

test("post-release incident ratios use the intake cohort and preserve unseen regressions and empty cohorts", (t) => {
  const f = lab(t, [ticket(48)], { coordinator: pilot, checks: green });
  f.setup(`if(stage==="implement")reply({summary:"halt",gaps:["blocked"]});`);
  f.cli("run", "--issue", "48");
  const center = () => JSON.parse(f.cli("coordinator", "--json"));
  const release = {
    signature: center().groups[0].signature,
    revision: f.git("rev-parse", "HEAD"),
    at: new Date().toISOString(),
  };
  f.configure({ coordinator: { ...pilot, releases: [release] } });
  assert.deepEqual(center().releases[0].after, { tasks: 0, affected: 0, rate: null });
  f.update([ticket(48), ticket(49), ticket(50)]);
  f.cli("run", "--issue", "49");
  const result = center();
  assert.deepEqual(result.releases[0].before, { tasks: 1, affected: 1, rate: 1 });
  assert.deepEqual(result.releases[0].after, { tasks: 2, affected: 1, rate: 0.5 });
  assert.equal(result.metrics.unready, 3);
  assert.equal(result.metrics.readyMedianMs, null);
});

test("a restarted claim reuses its unique action but cannot start its first side effect under changed policy", async (t) => {
  const { Effect } = await import("effect");
  const { load, locate } = await import("../src/config.ts");
  const { Store } = await import("../src/store.ts");
  for (const changed of [false, true]) {
    const f = lab(t, [ticket(51)], { checks: green, coordinator: pilot });
    f.setup(
      `if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Proceed?"]}});` +
        worker +
        review,
    );
    f.cli("run", "--issue", "51");
    f.cli("answer", "51", "yes");
    const p = load(locate(f.repo));
    // Stop precisely between the claim transaction and worker startup.
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Store;
        const task = db.claimNext(new Set([51]), false);
        assert.equal(task?.phase, "implement");
        db.release(51);
      }).pipe(Effect.provide(Store.layer(p))),
    );
    const center = () => JSON.parse(f.cli("coordinator", "51", "--json"));
    const inFlight = center().records.at(-1);
    assert.equal(inFlight.status, "running");
    if (changed) f.configure({ coordinator: { ...pilot, maxDiagnoses: 1 } });
    f.cli("run");
    const after = center();
    const [action] = after.records.filter((r: any) => r.dispatch);
    assert.equal(action.dispatch.id, inFlight.dispatch.id);
    assert.equal(action.status, changed ? "failed" : "verified");
    assert.equal(after.tasks[0].status, changed ? "incomplete" : "ready");
    assert.equal(f.requests().length, changed ? 1 : 3);
    const audit = f.invoke("audit", "51", "--json");
    const report = JSON.parse(audit.stdout);
    assert.equal(report.ok, !changed);
    assert.equal(audit.status, changed ? 1 : 0);
    assert.deepEqual(report.tasks[0].problems, []);
    assert.equal(report.tasks[0].coordination, changed ? 3 : 2);
  }
});

test("observation respects diagnostic spend limits without interrupting normal task execution", (t) => {
  const f = lab(t, [ticket(52)], { checks: green });
  const analyzer = f.root + "/budget.mjs";
  const called = f.root + "/called";
  writeFileSync(
    analyzer,
    `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(called)},"called");`,
  );
  f.configure({
    coordinator: {
      mode: "observe",
      maxTokens: 1,
      agent: { driver: "json", command: [process.execPath, analyzer] },
    },
  });
  f.setup(`if(stage==="implement")reply({summary:"Hold",gaps:["Need more input"]});`);
  f.cli("run", "--issue", "52");
  const info = JSON.parse(f.cli("coordinator", "52", "--json"));
  assert.equal(info.tasks[0].tokens, 34);
  assert.equal(info.tasks[0].status, "incomplete");
  assert.equal(info.records[0].status, "observed");
  assert.match(info.records[0].reason, /用量/);
  assert.equal(existsSync(called), false);
});

function malformedReportFixture(
  t: Parameters<typeof lab>[0],
  stage: "review" | "verify",
  options: {
    mode?: "adaptive" | "pilot" | "observe";
    always?: boolean;
    partial?: boolean;
    badSchema?: boolean;
    missing?: boolean;
  } = {},
) {
  const f = lab(t, [ticket(38)], {
    checks: green,
    coordinator: { mode: options.mode ?? "adaptive" },
  });
  enableVerify(f);
  f.configure({
    stageAgents: {
      [stage]: {
        ...f.readConfig().agent,
        driver: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
      },
    },
  });
  f.setup(
    `
    if (stage === ${JSON.stringify(stage)}) {
      const attempts = readFileSync(trace,"utf8").trim().split("\\n").map(JSON.parse).filter(r=>r.stage===stage);
      const emit=(event)=>console.log(JSON.stringify(event));
      const send=text=>{
        emit({type:"step_start"});
        emit({type:"text",part:{text}});
        emit({type:"step_finish",part:{
          reason:${options.partial ? '"length"' : '"stop"'},
          tokens:${options.missing ? "{}" : "{total:31}"}
        }});
        process.exit(0);
      };
      if (attempts.length===1 || ${!!options.always})
        send(${options.badSchema ? "'{}'" : "JSON.stringify({status:'passed',summary:'do-not-copy'}).slice(0,-1)"});
      reply = (result)=>send(JSON.stringify(result));
    }
    ` +
      worker +
      review +
      verification,
  );
  return f;
}

for (const stage of ["review", "verify"] as const)
  test(
    "adaptive preserves malformed " + stage + " evidence and requests one fresh read-only verdict",
    (t) => {
      const f = malformedReportFixture(t, stage);
      f.cli("run", "--issue", "38");
      const center = () => JSON.parse(f.cli("coordinator", "38", "--json"));
      const before = center().records.at(-1);
      assert.equal(before.kind, "report-format");
      assert.equal(before.status, "scheduled");
      assert.equal(before.decision.action, "retry-report");
      assert.equal(JSON.parse(f.cli("show", "38", "--json")).status, "incomplete");
      f.cli("run");
      const done = JSON.parse(f.cli("show", "38", "--json"));
      assert.equal(done.status, "ready");
      assert.equal(done.repairs, 0);
      assert.equal(done.tokens, 3 * 17 + 2 * 31);
      const requests = f.requests().filter((r) => r.stage === stage);
      assert.equal(requests.length, 2);
      assert.equal(requests[1]!.head, requests[0]!.head);
      assert.notEqual(requests[1]!.instructions, requests[0]!.instructions);
      assert.doesNotMatch(JSON.stringify(requests[1]), /do-not-copy/);
      assert.equal(center().records.at(-1).status, "verified");
      assert.equal(center().metrics.recovered, 1);
      assert.equal(JSON.parse(f.cli("audit", "38", "--json")).ok, true);
      const first = done.agentRuns.find((r: { stage: string }) => r.stage === stage);
      writeFileSync(first.dir + "/stdout.log", "changed");
      assert.notEqual(f.invoke("audit", "38", "--json").status, 0);
    },
  );

test("a second malformed verdict hands off without repeating a worker, promoting or losing usage", (t) => {
  const f = malformedReportFixture(t, "review", { always: true });
  f.cli("run", "--issue", "38");
  f.cli("run");
  f.cli("run");
  const task = JSON.parse(f.cli("show", "38", "--json"));
  assert.equal(task.status, "incomplete");
  assert.equal(task.pull.draft, true);
  assert.equal(task.tokens, 2 * 17 + 2 * 31);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "review"],
  );
  const { records, metrics } = JSON.parse(f.cli("coordinator", "38", "--json"));
  assert.deepEqual(
    records.map((r: { status: string }) => r.status),
    ["failed", "handoff"],
  );
  assert.equal(metrics.recovered, 0);
  assert.equal(JSON.parse(f.cli("audit", "38", "--json")).ok, true);
});

for (const options of [
  { mode: "pilot" },
  { mode: "observe" },
  { partial: true },
  { badSchema: true },
  { missing: true },
] as const)
  test("malformed output cannot authorize a retry with " + JSON.stringify(options), (t) => {
    const f = malformedReportFixture(t, "review", options);
    f.cli("run", "--issue", "38");
    f.cli("run");
    assert.equal(f.requests().filter((r) => r.stage === "review").length, 1);
    assert.equal(JSON.parse(f.cli("show", "38", "--json")).status, "incomplete");
  });

test("a malformed original changed before the next poll blocks the fresh report and suspends recovery", (t) => {
  const f = malformedReportFixture(t, "review");
  f.cli("run", "--issue", "38");
  const first = JSON.parse(f.cli("show", "38", "--json")).agentRuns.at(-1);
  writeFileSync(first.dir + "/stdout.log", "changed");
  f.cli("run");
  const after = JSON.parse(f.cli("coordinator", "38", "--json"));
  assert.ok(after.suspended);
  assert.equal(after.records.at(-1).kind, "integrity");
  assert.equal(f.requests().length, 3);
  assert.notEqual(f.invoke("audit", "38", "--json").status, 0);
});

test("a malformed report cannot buy another attempt after the task token ceiling", (t) => {
  const f = malformedReportFixture(t, "review");
  f.configure({ coordinator: { mode: "adaptive", maxTokens: 50 } });
  f.cli("run", "--issue", "38");
  f.cli("run");
  const after = JSON.parse(f.cli("coordinator", "38", "--json"));
  assert.equal(after.records.at(-1).status, "handoff");
  assert.match(after.records.at(-1).reason, /模型用量/);
  assert.equal(after.metrics.tokens, 65);
  assert.equal(f.requests().length, 3);
});
