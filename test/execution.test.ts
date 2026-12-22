import { strict as assert } from "node:assert";
import { test } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { agentFor, load, locate, type Config } from "../src/config.ts";
import {
  agentStage,
  canConfigureAgent,
  repositoryAgent,
  setExecution,
  type AgentSnapshot,
  type ResolvedAgent,
} from "../src/execution.ts";
import { digest, jsonText } from "../src/files.ts";
import { newTask, type Task, type AgentRun } from "../src/model.ts";
import type { Job } from "../src/runner.ts";
import { controller } from "../src/ui-actions.ts";
import { readTask } from "../src/ui-data.ts";
import { crashController, enableVerify, lab, ticket } from "./fixture.ts";
import { green, review, verification, worker } from "./actors.ts";

// These calls must stay ill-typed even for a task with no stored overrides.
function contracts(p: Config, t: Task) {
  // @ts-expect-error Task is required, even at repository defaults.
  agentFor(p, "review");
  // @ts-expect-error No optional context or empty all-optional Pick<Task,...>.
  agentFor(p, {}, "review");
  // @ts-expect-error A caller cannot opt out of the task.
  agentFor(p, undefined, "review");
  // @ts-expect-error Checks do not launch model sessions.
  agentFor(p, t, "check");
  // @ts-expect-error Every field has a source, including implicit model selection.
  const incomplete: AgentSnapshot["sources"] = { driver: "repoDefault", command: "repoDefault" };
  // @ts-expect-error Repository diagnostics lack the sources required by ask().
  const unbound: ResolvedAgent = repositoryAgent(p, "review");
  // @ts-expect-error A new agent dispatch must include the execution snapshot.
  const job: Job = { kind: "agent", command: ["pi"], cwd: ".", timeoutSeconds: 30 };
  return [incomplete, unbound, job];
}
void contracts;

const read = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));

test("driver transitions isolate models and wrappers, same-driver inheritance and null are distinct", (t) => {
  const f = lab(t, [ticket(1)]);
  f.configure({
    agent: { driver: "codex", command: ["codex-wrapper"], model: "repo" },
    stageAgents: {
      review: { driver: "pi", command: ["pi-wrapper"], model: "pi-model" },
      verify: { driver: "codex", command: ["verify-wrapper"] },
      assess: { model: null },
      sharpen: { model: "small" },
    },
  });
  const p = load(locate(f.repo));
  const task = newTask(p, { ...ticket(1), state: "open" });
  assert.equal(agentFor(p, task, "verify").sources.model, "repoDefault");
  assert.equal(agentFor(p, task, "sharpen").model, "small");
  assert.equal(agentFor(p, task, "assess").model, null);
  assert.equal(agentFor(p, task, "assess").sources.model, "repoStage");
  setExecution(p, task, { value: { driver: "pi" } });
  assert.deepEqual(agentFor(p, task, "review"), {
    driver: "pi",
    command: ["pi-wrapper"],
    model: "pi-model",
    sources: { driver: "taskDefault", command: "repoStage", model: "repoStage" },
  });
  assert.deepEqual(agentFor(p, task, "verify"), {
    driver: "pi",
    command: ["pi"],
    model: null,
    sources: { driver: "taskDefault", command: "driverDefault", model: "driverDefault" },
  });
  setExecution(p, task, { stage: "verify", value: { driver: "codex" } });
  assert.deepEqual(agentFor(p, task, "verify"), {
    driver: "codex",
    command: ["verify-wrapper"],
    model: null,
    sources: { driver: "taskStage", command: "repoStage", model: "driverDefault" },
  });
  setExecution(p, task, { stage: "review", value: { model: null } });
  assert.equal(agentFor(p, task, "review").sources.model, "taskStage");
  assert.equal(agentFor(p, task, "review").model, null);
  assert.throws(
    () => setExecution(p, task, { stage: "verify", value: { driver: "json" } }),
    /JSON/,
  );
  for (const status of ["pending", "ready", "done"] as const) {
    assert.equal(canConfigureAgent({ ...task, status }), false);
    assert.equal(canConfigureAgent({ ...task, hold: { status, message: "" } }), false);
  }
  // A fully masked default still cannot store a model for a JSON adapter.
  const json = load(locate(lab(t, [ticket(2)]).repo));
  const masked = newTask(json, { ...ticket(2), state: "open" });
  for (const stage of agentStage.literals)
    setExecution(json, masked, { stage, value: { driver: "pi" } });
  assert.throws(
    () => setExecution(json, masked, { value: { driver: "json", model: "invalid" } }),
    /JSON/,
  );
  assert.equal(masked.execution?.default, undefined);
});

// Emulate three actual wire protocols. This process sees only stdin, argv,
// cwd and its own environment, never the orchestrator's internal Task.
const harness =
  `
  const [wrapper,...args]=process.argv.slice(2);
  const env=process.env;
  const config=env.OPENCODE_CONFIG_CONTENT && JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  appendFileSync(trace+".args",JSON.stringify({stage,wrapper,args,config,home:env.CODEX_HOME})+"\\n");
  const emit=event=>console.log(JSON.stringify(event));
  const answer=result=>{
    const text=JSON.stringify(result);
    if(args[0]==="exec"){
      writeFileSync(args[args.indexOf("-o")+1],text);
      emit({type:"turn.completed",usage:{input_tokens:4,output_tokens:3}});
    } else if(args[0]==="run"){
      emit({type:"step_start"});
      emit({type:"text",part:{text}});
      emit({type:"step_finish",part:{tokens:{input:4,output:3},reason:"stop"}});
    } else {
      const message={role:"assistant",stopReason:"stop",content:[{type:"text",text}],usage:{totalTokens:7}};
      emit({type:"message_end",message});emit({type:"agent_end",messages:[message]});
    }
    process.exit(0);
  };
  if(stage==="assess") answer(assessment);
  if(stage==="review"&&!existsSync(trace+".again")){
    writeFileSync(trace+".again","");
    answer({status:"incomplete",summary:"missing",gaps:["retry"],risks:[],findings:[],features:[],probes:[]});
  }
` +
  (worker.replace("gaps:[]", "gaps:[],needsRuleUpdate:false") + review + verification).replaceAll(
    "reply(",
    "answer(",
  );

test("the CLI preview, dispatched argv, environment, schemas and audited history agree across four layers", (t) => {
  const f = lab(t, [ticket(10)], { checks: green });
  enableVerify(f);
  f.setup(harness);
  const prefix = f.readConfig().agent.command;
  f.configure({
    agent: { driver: "codex", command: [...prefix, "base"], model: "base-model" },
    stageAgents: {
      assess: { driver: "pi", command: [...prefix, "plan"], model: "pi-model" },
      review: { driver: "opencode", command: [...prefix, "critic"], model: "review-model" },
      verify: { command: [...prefix, "accept"] },
    },
  });
  const [fresh] = JSON.parse(
    f.cli("sync", "--issue", "10", "--new", "--model", "task-model", "--json"),
  );
  const configured = JSON.parse(
    f.cli(
      "agent",
      "10",
      "--stage",
      "implement",
      "--model",
      "answer.json",
      "--revision",
      String(fresh.revision),
      "--json",
    ),
  );
  assert.equal(configured.agentPreview.length, 7);
  assert.match(
    f.invoke("agent", "10", "--clear", "--revision", String(fresh.revision)).stderr,
    /已变更/,
  );
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.phase, "implement", planned.message);
  const [partial] = JSON.parse(f.cli("run", "--issue", "10", "--model", "new-model", "--json"));
  assert.equal(partial.status, "incomplete", partial.message);
  assert.equal(partial.phase, "review");
  assert.equal(partial.version, planned.version);
  const changed = JSON.parse(f.cli("agent", "10", "--clear", "--json"));
  assert.deepEqual(changed.worker, partial.worker);
  assert.deepEqual(changed.checks, partial.checks);
  assert.deepEqual(changed.agentRuns, partial.agentRuns);
  assert.equal(
    changed.agentPreview.find((a: { stage: string }) => a.stage === "assess").model,
    "pi-model",
  );
  assert.match(f.cli("status"), /任务执行配置/);
  f.cli("retry", "10");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.tokens, 35);
  assert.equal(ready.unknownUsage, 0);
  const actual = readFileSync(f.trace + ".args", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const runs: AgentRun[] = ready.agentRuns;
  assert.deepEqual(
    runs.map(({ stage, agent: { driver, model, sources } }) => [
      stage,
      driver,
      model,
      sources.driver,
      sources.command,
      sources.model,
    ]),
    [
      ["assess", "pi", "task-model", "repoStage", "repoStage", "taskDefault"],
      ["implement", "codex", "answer.json", "repoDefault", "repoDefault", "taskStage"],
      ["review", "opencode", "new-model", "repoStage", "repoStage", "taskDefault"],
      ["review", "opencode", "review-model", "repoStage", "repoStage", "repoStage"],
      ["verify", "codex", "base-model", "repoDefault", "repoStage", "repoDefault"],
    ],
  );
  assert.equal(actual.length, runs.length);
  for (const [i, run] of runs.entries()) {
    const { stage, wrapper, args, config, home } = actual[i];
    assert.equal(stage, run.stage);
    const job = read(run.dir, "job.json");
    assert.equal(job.key, read(run.dir, "exit.json").key);
    assert.deepEqual(job.agent, run.agent);
    assert.deepEqual(job.command, [...prefix, wrapper, ...args]);
    assert.equal(args[args.indexOf("--model") + 1], run.agent.model);
    const input = read(run.dir, "input");
    assert.deepEqual(input.outputSchema, read(run.dir, "schema.json"));
    if (stage === "implement") {
      assert.ok(input.outputSchema.required.includes("needsRuleUpdate"));
      assert.equal(args[args.indexOf("--output-schema") + 1], join(run.dir, "schema.json"));
      assert.equal(args[args.indexOf("-o") + 1], join(run.dir, "answer.json"));
      assert.ok(home.endsWith("/profile"));
    }
    if (stage === "review") {
      assert.equal(config.small_model, run.agent.model);
      assert.equal(JSON.parse(job.env.OPENCODE_CONFIG_CONTENT).small_model, config.small_model);
      assert.match(input.instructions, /cannot inspect all changes/);
    }
    if (stage === "assess") assert.match(input.instructions, /without line numbers/);
    if (stage === "verify") assert.equal(input.executedChecks, undefined);
  }
  assert.match(f.invoke("agent", "10", "--clear").stderr, /待合并/);
  assert.match(f.cli("show", "10"), /模型 base-model（仓库默认）/);
  f.configure({ agent: { driver: "pi", command: ["unused"], model: "later" } });
  const shown = JSON.parse(f.cli("show", "10", "--json"));
  assert.deepEqual(shown.agentRuns, runs);
  assert.equal(shown.agentPreview.at(-1).model, "later");
  assert.equal(JSON.parse(f.cli("audit", "10", "--json")).tasks[0].dispatches, 5);
  const first = runs[0]!;
  const job = read(first.dir, "job.json");
  job.agent.sources.model = "repoDefault";
  writeFileSync(join(first.dir, "job.json"), jsonText(job));
  assert.match(f.invoke("audit", "10").stdout, /assess.*来源/);
});

function builtins(f: ReturnType<typeof lab>, ...names: string[]) {
  const prefix = f.readConfig().agent.command;
  f.env.PATH = f.root + ":" + f.env.PATH;
  for (const name of names)
    writeFileSync(
      join(f.root, name),
      '#!/bin/sh\nexec "' + prefix[0] + '" "' + prefix[1] + '" builtin "$@"\n',
      { mode: 0o700 },
    );
}

test("a driver-only task stage uses a built-in executable without sending a foreign model", (t) => {
  const f = lab(t, [ticket(9)]);
  f.setup(harness);
  builtins(f, "pi");
  f.configure({ agent: { driver: "codex", command: ["wrong"], model: "foreign" } });
  const [task] = JSON.parse(
    f.cli("run", "--issue", "9", "--new", "--plan", "--stage", "assess", "--agent", "pi", "--json"),
  );
  assert.equal(task.phase, "implement", task.message);
  assert.match(f.requests()[0]!.instructions, /without line numbers/);
  const run = task.agentRuns[0];
  const job = read(run.dir, "job.json");
  const { args } = JSON.parse(readFileSync(f.trace + ".args", "utf8"));
  assert.deepEqual(job.command, ["pi", ...args]);
  assert.equal(args.includes("--model"), false);
  assert.equal(job.env, undefined);
  assert.deepEqual(job.agent, {
    driver: "pi",
    model: null,
    sources: { driver: "taskStage", command: "driverDefault", model: "driverDefault" },
  });
  const reset = JSON.parse(f.cli("agent", "9", "--driver-default", "--json"));
  assert.equal(reset.agentPreview.at(-1).sources.model, "taskDefault");
  assert.equal(reset.agentPreview.at(-1).model, null);
});

test("task-selected drivers control the worker schema and file-only verification", (t) => {
  const f = lab(t, [ticket(14)], { checks: green });
  enableVerify(f);
  f.setup('if(stage==="implement"||stage==="verify"){' + harness + "}" + review);
  builtins(f, "codex", "opencode");
  f.env.XDG_CONFIG_HOME = f.root;
  delete f.env.OPENCODE_CONFIG;
  f.cli("sync", "--issue", "14", "--stage", "implement", "--agent", "codex", "--model", "task");
  const [task] = JSON.parse(
    f.cli(
      "run",
      "--issue",
      "14",
      "--stage",
      "verify",
      "--agent",
      "opencode",
      "--driver-default",
      "--json",
    ),
  );
  assert.equal(task.status, "ready", task.message);
  const worker = read(task.worker.dir, "job.json");
  assert.equal(worker.agent.sources.driver, "taskStage");
  assert.equal(worker.command[0], "codex");
  assert.equal(worker.command[worker.command.indexOf("--model") + 1], "task");
  assert.ok(read(task.worker.dir, "schema.json").required.includes("needsRuleUpdate"));
  const verify = read(task.verification.dir, "job.json");
  assert.equal(verify.command[0], "opencode");
  assert.equal(verify.agent.sources.model, "taskStage");
  assert.equal(verify.command.includes("--model"), false);
  assert.equal(JSON.parse(verify.env.OPENCODE_CONFIG_CONTENT).small_model, undefined);
  assert.ok(read(task.verification.dir, "input").executedChecks.length);
  f.cli("audit", "14");
});

test("Web and CLI reject untrusted commands, JSON models, stale revisions and live leases", async (t) => {
  const f = lab(t, [ticket(12)]);
  const rejected = f.invoke("sync", "--issue", "12", "--new", "--model", "bad");
  assert.match(rejected.stderr, /JSON/);
  assert.doesNotMatch(f.cli("status"), /远端同步未完成|#12/);
  const [task] = JSON.parse(f.cli("sync", "--json"));
  const p = load(locate(f.repo));
  const api = controller(p);
  const base = { action: "agent", id: 12, revision: task.revision };
  const change = (execution: unknown) => api.change({ ...base, execution });
  for (const execution of [
    { stage: "review", value: { driver: "json", command: ["evil"] } },
    { stage: "review", value: { driver: "pi" }, command: ["evil"] },
    { stage: "check", value: { driver: "pi" } },
    { value: { model: "x" } },
    { value: { driver: "pi", model: "--help" } },
    { value: { driver: "pi", model: "arg two" } },
    { value: { driver: "opencode", model: "{file:/tmp/untrusted}" } },
    { value: { driver: "opencode", model: "../x" } },
    { value: { driver: "./evil" } },
    { value: {} },
  ])
    await assert.rejects(change(execution), /无效|指定/);
  for (const flags of [
    ["--command", "evil"],
    ["--model", "bad"],
    ["--stage", "gate", "--agent", "pi"],
    ["--model", "-bad"],
    ["--agent", "./evil"],
  ])
    assert.equal(f.invoke("agent", "12", ...flags).status, 1);
  assert.equal(f.invoke("run", "--agent", "codex").status, 1);
  assert.equal(readTask(p, 12)!.revision, task.revision);
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  db.prepare(
    "INSERT INTO leases(repo,number,token,owner,stamp,kind) VALUES(?,12,'worker',?,'','worker')",
  ).run(p.repo, process.pid);
  try {
    await assert.rejects(change({ value: { driver: "pi" } }), /正在运行/);
    assert.match(f.invoke("agent", "12", "--agent", "pi").stderr, /正在运行/);
    assert.equal(f.invoke("sync", "--issue", "12", "--agent", "pi").status, 1);
    assert.equal(readTask(p, 12)!.revision, task.revision);
  } finally {
    db.exec("DELETE FROM leases WHERE token='worker'");
    db.close();
  }
  await change({ stage: "review", value: { driver: "opencode", model: "team/small" } });
  await assert.rejects(change({ value: null }), /已变更/);
  const next = readTask(p, 12)!;
  assert.equal(next.execution?.stages?.review?.model, "team/small");
  assert.ok(!JSON.stringify(next).includes("agent.mjs"));
  const row = next.agentPreview.find((r) => r.stage === "review")!;
  assert.ok("sources" in row);
  assert.equal(row.sources.model, "taskStage");
  assert.equal(
    f.invoke("run", "--issue", "12", "--revision", String(task.revision), "--agent", "codex")
      .status,
    1,
  );
  f.cli("agent", "12", "--stage", "review", "--clear");
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.execution, undefined);
  const job = read(planned.agentRuns[0].dir, "job.json");
  assert.deepEqual(job.command, f.readConfig().agent.command);
  assert.equal(job.agent.sources.model, "driverDefault");
  assert.equal(job.agent.model, null);
  assert.ok(!JSON.stringify(readTask(p, 12)).includes("agent.mjs"));
});

for (const mode of ["current", "legacy", "source changed"] as const)
  test(
    "pending dispatch verifies provenance and never replays the process · " + mode,
    async (t) => {
      const f = lab(t, [ticket(7)]);
      f.setup(
        'if(process.env.TEST_CLI_OWNER)process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");reply(assessment);',
      );
      if (mode !== "legacy") f.cli("sync", "--issue", "7", "--agent", "json");
      crashController(f);
      const get = () => JSON.parse(f.cli("show", "7", "--json"));
      const dir = get().pending.dir;
      const until = Date.now() + 8000;
      while (!existsSync(join(dir, "exit.json")) || get().running) {
        if (Date.now() > until) assert.fail("missing receipt");
        await pause(50);
      }
      assert.match(f.invoke("agent", "7", "--clear").stderr, /待核对/);
      const db = new DatabaseSync(join(f.data, "state.sqlite"));
      try {
        const task = JSON.parse(
          String(db.prepare("SELECT document FROM tasks WHERE number=7").get()!.document),
        );
        if (mode === "source changed") {
          // Same argv, driver and input. Only the winning layer changes.
          task.execution = { stages: { assess: { driver: "json" } } };
        }
        if (mode === "legacy") {
          // Recreate the original off-mode input digest and exact job/receipt bytes.
          const old = read(dir, "job.json");
          delete old.agent;
          delete old.repair;
          const {
            command,
            cwd,
            timeoutSeconds,
            kind,
            repo,
            issue,
            stage,
            version,
            base,
            head,
            repairs,
          } = old;
          const key = digest([
            { command, cwd, timeoutSeconds, kind },
            readFileSync(join(dir, "input"), "utf8"),
            read(dir, "schema.json"),
            { repo, issue, stage, version, base, head, repairs },
          ]);
          writeFileSync(join(dir, "job.json"), jsonText({ ...old, key }));
          writeFileSync(join(dir, "exit.json"), jsonText({ ...read(dir, "exit.json"), key }));
          task.pending.key = key;
          delete task.agentRuns;
          delete task.execution;
        }
        db.prepare("UPDATE tasks SET document=? WHERE number=7").run(JSON.stringify(task));
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
      } finally {
        db.close();
      }
      const [resumed] = JSON.parse(f.cli("run", "--plan", "--json"));
      assert.equal(resumed.pending, undefined);
      assert.equal(f.requests().length, 1);
      if (mode === "source changed") {
        assert.equal(resumed.status, "incomplete");
        assert.match(resumed.message, /输入已失效/);
        assert.equal(resumed.spec, undefined);
      } else {
        assert.equal(resumed.phase, "implement", resumed.message);
        assert.equal(resumed.tokens, 17);
        assert.equal(resumed.agentRuns?.length, mode === "legacy" ? undefined : 1);
        assert.equal(
          get().agentPreview[0].sources.driver,
          mode === "legacy" ? "repoDefault" : "taskDefault",
        );
      }
    },
  );

test("doctor --issue checks the effective task drivers in the launching PATH and never runs a wrapper", (t) => {
  const f = lab(t, [ticket(77)]);
  f.setup(harness);
  f.cli(
    "sync",
    "--issue",
    "77",
    "--new",
    "--stage",
    "assess",
    "--agent",
    "opencode",
    "--model",
    "team/small",
  );
  f.env.PATH = "/usr/bin:/bin";
  const report = f.invoke("doctor", "--issue", "77", "--json");
  assert.equal(report.status, 1);
  const result = JSON.parse(report.stdout);
  assert.equal(result.issue, 77);
  assert.equal(result.results.length, 7);
  assert.deepEqual(
    result.results.filter((r: { ok: boolean }) => !r.ok).map((r: { stage: string }) => r.stage),
    ["assess"],
  );
  assert.doesNotMatch(report.stdout, /agent\.mjs/);
  assert.match(f.invoke("doctor", "--issue", "777").stderr, /没有任务/);
  const [stopped] = JSON.parse(f.cli("run", "--issue", "77", "--plan", "--json"));
  assert.equal(stopped.status, "incomplete");
  assert.match(stopped.message, /预检失败.*assess.*opencode.*PATH/);
  assert.equal(stopped.pending, undefined);
  assert.equal(stopped.agentRuns, undefined);
  builtins(f, "opencode");
  assert.match(f.cli("doctor", "--issue", "77"), /assess.*opencode.*已找到/);
  assert.deepEqual(f.requests(), []);
  f.cli("retry", "77");
  const [planned] = JSON.parse(f.cli("run", "--issue", "77", "--plan", "--json"));
  assert.equal(planned.phase, "implement", planned.message);
  assert.equal(read(planned.agentRuns[0].dir, "job.json").command[0], "opencode");
  assert.equal(f.requests().length, 1);
  assert.match(f.invoke("audit", "77").stdout, /已核对 1 次 Agent 派发配置/);
});
