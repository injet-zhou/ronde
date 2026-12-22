import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Task } from "../src/model.ts";
import { green, maintenance, review, verification, worker } from "./actors.ts";
import { lab, enableVerify, ticket, crashController } from "./fixture.ts";
import { setTimeout as wait } from "node:timers/promises";
import { digest, digestText, jsonText } from "../src/files.ts";

// Recreate the on-disk shape of a paused task from the preceding release.
function legacy(f: ReturnType<typeof lab>, change: (task: Task) => void) {
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  try {
    const row = db.prepare("SELECT document FROM tasks").get()!;
    const task: Task = JSON.parse(String(row.document));
    change(task);
    db.prepare("UPDATE tasks SET document=?").run(JSON.stringify(task));
  } finally {
    db.close();
  }
}

test("OpenCode starts with setup output, resumes only its verified legacy edits, then runs every real check", (t) => {
  const f = lab(t, [ticket(17)]);
  writeFileSync(join(f.repo, ".gitignore"), ".deps\n");
  f.git("add", ".gitignore");
  f.git("commit", "-qm", "ignore dependencies");
  enableVerify(f);
  const script = join(f.root, "opencode.mjs");
  const log = join(f.root, "checks");
  const install = `
    const fs=require("node:fs");
    if(process.env.GITLAB_TOKEN || process.env.OPENAI_API_KEY)process.exit(33);
    fs.appendFileSync(${JSON.stringify(log)}, "setup\\n");
    fs.writeFileSync(".deps","installed");
  `;
  writeFileSync(
    script,
    `
    import { strict as assert } from "node:assert";
    import { readFileSync,writeFileSync } from "node:fs";
    const input=JSON.parse(readFileSync(0,"utf8"));
    assert.equal(readFileSync(".deps","utf8"),"installed");
    assert.match(input.instructions,/Only file tools/);
    assert.doesNotMatch(input.instructions,/Report missing evidence as gaps/);
    assert.match(input.instructions,/browser measurements/);
    const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(config.permissions.some(p=>p.action==="bash"),false);
    if(!input.previousAttempt)writeFileSync("new-file","keep");
    else {
      assert.equal(readFileSync("new-file","utf8"),"keep");
      assert.deepEqual(input.previousAttempt.gaps,["waiting for browser"]);
    }
    const result={summary:"done",gaps:input.previousAttempt?[]:["waiting for browser"],needsRuleUpdate:false};
    for(const part of [{type:"step_start"},{type:"text",part:{text:JSON.stringify(result)}},
        {type:"step_finish",part:{reason:"stop",tokens:{input:3,output:2}}}])
      console.log(JSON.stringify(part));
  `,
  );
  f.env.GITLAB_TOKEN = "fixture";
  f.env.OPENAI_API_KEY = "fixture";
  f.configure({
    stageAgents: { implement: { driver: "opencode", command: [process.execPath, script] } },
    checks: [
      { name: "install", kind: "setup", command: [process.execPath, "-e", install] },
      ...green,
    ],
  });
  f.setup(review + verification);
  const [plan] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(plan.phase, "implement");
  assert.equal(existsSync(log), false);
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.equal(blocked.checks, undefined);
  assert.ok(blocked.worker.blocked.workspace);
  legacy(f, (task) => {
    delete task.worker!.blocked;
    delete task.agentRuns!.at(-1)!.gapEvidence;
  });
  const path = join(blocked.worktree, "new-file");
  const input = join(blocked.worker.dir, "input");
  const request = readFileSync(input, "utf8");
  writeFileSync(input, request + " ");
  assert.match(f.invoke("retry", "17").stderr, /记录已变化/);
  writeFileSync(input, request);
  writeFileSync(path, "foreign");
  assert.match(f.invoke("retry", "17").stderr, /未提交/);
  writeFileSync(path, "keep");
  f.cli("retry", "17", "--revision", String(blocked.revision));
  const queued = JSON.parse(f.cli("show", "17", "--json"));
  assert.equal(queued.tokens, blocked.tokens);
  assert.equal(queued.worker.blocked.workspace, blocked.worker.blocked.workspace);
  const [done] = JSON.parse(f.cli("run", "--json"));
  assert.equal(done.status, "ready", done.message);
  assert.equal(done.checks.items.length, 2);
  assert.equal(done.repairs, 0);
  assert.equal(readFileSync(log, "utf8"), "setup\nsetup\nsetup\n");
  assert.equal(f.git("show", done.head + ":new-file"), "keep");
  f.cli("audit", "17");
});

test("failed pre-implementation setup keeps the worktree uncommitted and does not start an agent", (t) => {
  const f = lab(t, [ticket(18)]);
  enableVerify(f);
  f.configure({
    stageAgents: { implement: { driver: "opencode", command: ["should-never-run"] } },
    checks: [
      { name: "install", kind: "setup", command: [process.execPath, "-e", "process.exit(31)"] },
      ...green,
    ],
  });
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.phase, "implement");
  assert.equal(blocked.status, "incomplete");
  assert.match(blocked.message, /实现前准备失败.*install.*31/);
  assert.equal(blocked.base, blocked.head);
  assert.equal(blocked.checks, undefined);
  assert.equal(blocked.repairs, 0);
  assert.equal(blocked.pending, undefined);
  assert.deepEqual(
    blocked.agentRuns.map((r: { stage: string }) => r.stage),
    ["assess"],
  );
});

async function interruptAgent(f: ReturnType<typeof lab>, stage: "maintain" | "implement") {
  const crash = (script: string) =>
    script.replace(
      "appendFileSync",
      'if(process.env.TEST_CLI_OWNER)process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");appendFileSync',
    );
  const start =
    stage === "implement"
      ? crash(worker)
      : worker.replace("gaps:[]", "gaps:[],needsRuleUpdate:true") + crash(maintenance);
  f.setup(start + review + verification);
  crashController(f);
  const get = () => JSON.parse(f.cli("show", "19", "--json"));
  const pending = get().pending;
  assert.equal(pending.stageGuidance, true);
  const dir = pending.dir;
  const limit = Date.now() + 8000;
  while (!existsSync(join(dir, "exit.json")) || get().running) {
    if (Date.now() > limit) assert.fail("no receipt");
    await wait(50);
  }
  return dir;
}

for (const interrupted of ["implement", "maintain"] as const)
  test(
    "an interrupted previous-release agent consumes its exact old instructions once · " +
      interrupted,
    async (t) => {
      const f = lab(t, [ticket(19)], { checks: green });
      enableVerify(f);
      const dir = await interruptAgent(f, interrupted);
      const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
      const input = read("input");
      input.instructions =
        interrupted === "maintain"
          ? input.instructions.split(" This session has a hard limit")[0]
          : input.instructions.split("Use gaps ONLY")[0] +
            "Report any missing environmental requirements or unresolved decisions as gaps.";
      const body = JSON.stringify(input, null, 2);
      const job = read("job.json");
      const {
        command,
        cwd,
        timeoutSeconds,
        kind,
        agent,
        repo,
        issue,
        stage,
        version,
        base,
        head,
        repairs,
        repair,
      } = job;
      const key = digest([
        { command, cwd, timeoutSeconds, kind, agent },
        body,
        read("schema.json"),
        { repo, issue, stage, version, base, head, repairs, repair },
      ]);
      const descriptor = jsonText({ ...job, key });
      writeFileSync(join(dir, "input"), body);
      writeFileSync(join(dir, "job.json"), descriptor);
      writeFileSync(join(dir, "exit.json"), jsonText({ ...read("exit.json"), key }));
      legacy(f, (task) => {
        delete task.pending!.stageGuidance;
        task.pending!.key = key;
        const run = task.agentRuns!.at(-1)!;
        run.key = key;
        run.jobHash = digestText(descriptor);
      });
      const [done] = JSON.parse(f.cli("run", "--json"));
      assert.equal(done.status, "ready", done.message);
      assert.equal(f.requests().filter((r) => r.stage === interrupted).length, 1);
      f.cli("audit", "19");
    },
  );

test("a changed maintenance timeout cannot replay a pending job or apply its edits", async (t) => {
  const f = lab(t, [ticket(19)], { checks: green, stageTimeoutSeconds: { maintain: 3600 } });
  enableVerify(f);
  const dir = await interruptAgent(f, "maintain");
  const interrupted = JSON.parse(f.cli("show", "19", "--json"));
  assert.equal(interrupted.pending.timeoutSeconds, 3600);
  f.configure({ stageTimeoutSeconds: { maintain: 3601 } });
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete");
  assert.match(blocked.message, /输入已失效/);
  assert.ok(blocked.message.includes(dir));
  assert.equal(blocked.head, interrupted.head);
  assert.equal(blocked.proposal, undefined);
  assert.equal(blocked.checks, undefined);
  assert.equal(f.requests().filter((r) => r.stage === "maintain").length, 1);
});

test("a blocked implementation keeps its rule request and rejects changes before retry and after enqueue", (t) => {
  const f = lab(t, [ticket(23)], { checks: green });
  enableVerify(f);
  f.setup(
    `
    if(stage==="implement"){
      if(!request.previousAttempt) {
        appendFileSync("README.md","work");
        reply({summary:"need tests",needsRuleUpdate:true,gaps:["deployment group missing"]});
      }
      if(!request.previousAttempt.needsRuleUpdate||!readFileSync("README.md","utf8").endsWith("work")) throw Error();
      reply({summary:"need tests",needsRuleUpdate:true,gaps:[]});
    }
  ` +
      maintenance +
      review +
      verification,
  );
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete");
  const report = join(paused.worker.dir, "report.json");
  const saved = readFileSync(report);
  writeFileSync(report, "{}");
  assert.match(f.invoke("retry", "23").stderr, /记录已变化/);
  assert.equal(JSON.parse(f.invoke("audit", "23", "--json").stdout).ok, false);
  writeFileSync(report, saved);
  f.cli("retry", "23");
  const file = join(paused.worktree, "README.md");
  const original = readFileSync(file);
  writeFileSync(file, "someone else");
  const [changed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(changed.status, "incomplete");
  assert.match(changed.message, /未提交/);
  assert.equal(f.requests().length, 2);
  writeFileSync(file, original);
  f.cli("retry", "23");
  const [done] = JSON.parse(f.cli("run", "--json"));
  assert.equal(done.status, "ready", done.message);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "implement", "maintain", "review", "verify"],
  );
  assert.equal(f.git("show", done.head + ":README.md"), "initial\nwork");
  f.cli("audit", "23");
  writeFileSync(report, "{}");
  assert.equal(JSON.parse(f.invoke("audit", "23", "--json").stdout).ok, false);
});

const mixed = `
  if(stage==="review"&&!request.previousGaps){
    const defect={steps:"read",expected:"fixed",actual:"missing"};
    reply({status:"failed",summary:"wrong",probes:[defect],features:[],
      gaps:["unavailable second platform"],findings:[defect],risks:[]});
  }
`;
for (const old of [false, true])
  test(
    "confirmed review defects survive ancillary gaps · " + (old ? "previous release" : "new run"),
    (t) => {
      const f = lab(t, [ticket(22)], { checks: green, maxRepairs: old ? 0 : 1 });
      enableVerify(f);
      f.setup(worker + mixed + review + verification);
      if (old) {
        const [manual] = JSON.parse(f.cli("run", "--json"));
        assert.equal(manual.status, "manual", manual.message);
        legacy(f, (task) => {
          task.status = "incomplete";
          task.review = { ...task.review!, status: "incomplete" };
          task.message = task.review.gaps.join("\n");
          delete task.feedback;
          delete task.agentRuns!.at(-1)!.gapEvidence;
        });
        f.configure({ maxRepairs: 1 });
        const file = join(manual.review.dir, "report.json");
        const original = readFileSync(file);
        writeFileSync(file, "{}");
        assert.match(f.invoke("retry", "22").stderr, /审查记录已变更/);
        writeFileSync(file, original);
        f.cli("retry", "22");
        const queued = JSON.parse(f.cli("show", "22", "--json"));
        assert.equal(queued.phase, "implement");
        assert.equal(queued.repairs, 0);
        assert.equal(queued.review, undefined);
        assert.equal(queued.pull.draft, true);
      }
      const [done] = JSON.parse(f.cli("run", "--json"));
      assert.equal(done.status, "ready", done.message);
      assert.equal(done.repairs, 1);
      const repairs = f.requests().filter((r) => r.stage === "implement" && r.feedback);
      assert.equal(repairs.length, 1);
      assert.equal(repairs[0]!.feedback.findings[0].actual, "missing");
      assert.deepEqual(repairs[0]!.feedback.gaps, ["unavailable second platform"]);
      const reviews = f.requests().filter((r) => r.stage === "review");
      assert.equal(reviews.length, 2);
      assert.notEqual(reviews[0]!.head, reviews[1]!.head);
      assert.deepEqual(reviews[1]!.previousGaps, repairs[0]!.feedback.gaps);
      assert.deepEqual(reviews[1]!.executedChecks, [{ name: "test", code: 0, status: "passed" }]);
      assert.equal(JSON.parse(f.cli("audit", "22", "--json")).ok, true);
    },
  );

test("an incomplete reviewer, a missing probe or a contradictory pass never authorize repair", (t) => {
  const f = lab(t, [ticket(81), ticket(82), ticket(83)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      mixed
        .replace(
          'status:"failed"',
          'status:issue.number===81?"incomplete":issue.number===82?"passed":"failed"',
        )
        .replace("probes:[defect]", "probes:issue.number===83?[]:[defect]"),
  );
  const results = JSON.parse(f.cli("run", "--json"));
  for (const task of results) {
    assert.equal(task.status, "incomplete", task.message);
    assert.equal(task.feedback, undefined);
    assert.equal(task.repairs, 0);
    assert.equal(task.pull.draft, true);
    f.cli("retry", String(task.issue.number));
    assert.equal(JSON.parse(f.cli("show", String(task.issue.number), "--json")).phase, "review");
  }
});
