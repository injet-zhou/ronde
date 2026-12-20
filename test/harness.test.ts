import { strict as assert } from "node:assert";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { green, verification } from "./actors.ts";
import { enableVerify, fixture, lab, local, ticket } from "./fixture.ts";

const model = "opencode-go/deepseek-v4.1-flash";

test("init selects Pi or OpenCode and persists the exact model without changing the Codex default", (t) => {
  for (const driver of ["pi", "opencode"]) {
    const f = fixture(t);
    const result = JSON.parse(
      f.cli("init", "--repo", "dev/notes", "--agent", driver, "--model", model, "--json"),
    );
    assert.equal(result.agent.driver, driver);
    assert.deepEqual(f.readConfig().agent, { driver, command: [driver], model });
  }
  const f = fixture(t);
  assert.equal(f.invoke("init", "--repo", "dev/notes", "--agent", "unknown").status, 1);
  f.cli("init", "--repo", "dev/notes");
  assert.deepEqual(f.readConfig().agent, { driver: "codex", command: ["codex"] });
});

const assessment = {
  goalClear: true,
  changeClear: true,
  visual: false,
  sources: ["README.md"],
  suggestedDependencies: [],
  draft: {
    goal: "Add a row",
    scope: ["README.md"],
    nonGoals: [],
    questions: [],
    acceptance: [{ criterion: "Row exists", method: "Read README.md" }],
    preserve: [],
  },
};

test("Pi uses a fresh read-only planning session and counts each assistant turn only once", (t) => {
  const f = local(t, [ticket(1)]);
  const script = join(f.root, "pi.mjs");
  writeFileSync(
    script,
    `
    import {strict as assert} from "node:assert";
    import { readFileSync } from "node:fs";
    const args=process.argv.slice(2);
    const value=flag=>args[args.indexOf(flag)+1];
    assert.equal(value("--model"),${JSON.stringify(model)});
    assert.equal(value("--mode"),"json");
    for(const flag of ["--print","--no-session","--no-mcp","--no-extensions"]) assert.ok(args.includes(flag));
    assert.deepEqual(value("--tools").split(",").sort(),["find","grep","ls","read"]);
    assert.equal(JSON.parse(readFileSync(0,"utf8")).stage,"assess");
    const emit=(event)=>console.log(JSON.stringify(event));
    const first={role:"assistant",stopReason:"toolUse",usage:{totalTokens:12},content:[{type:"text",text:"checking"}]};
    const last={role:"assistant",stopReason:"stop",usage:{input:13,output:7,cacheRead:3,cacheWrite:1},
      content:[{type:"thinking",thinking:"private"},{type:"text",text:JSON.stringify(${JSON.stringify(assessment)})}]};
    for(const message of [first,{role:"toolResult",content:"{}"},last]){
      emit({type:"message_end",message});
      emit({type:"turn_end",message});
    }
    emit({type:"agent_end",messages:[first,last],willRetry:false});
    emit({type:"agent_settled",aborted:false});
  `,
  );
  f.configure({ agent: { driver: "pi", command: [process.execPath, script], model } });
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.phase, "implement", task.message);
  assert.equal(task.spec.goal, "Add a row");
  assert.equal(task.tokens, 36);
  assert.equal(task.unknownUsage, 0);
});

test("OpenCode reads only final assistant text and counts tool steps, reasoning and cached input", (t) => {
  const f = local(t, [ticket(2)]);
  const script = join(f.root, "opencode.mjs");
  writeFileSync(
    script,
    `
    import {strict as assert} from "node:assert";
    const args=process.argv.slice(2);
    const value=flag=>args[args.indexOf(flag)+1];
    assert.equal(args[0],"run");
    assert.equal(value("--model"),${JSON.stringify(model)});
    assert.equal(value("--format"),"json");
    assert.ok(args.includes("--standalone"));
    assert.equal(process.env.OPENCODE_DB,"user-profile.db");
    assert.ok(args.includes("--archived"));
    assert.ok(!args.includes("--continue") && !args.includes("--session"));
    const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(config.small_model, ${JSON.stringify(model)});
    assert.deepEqual(config.permissions.filter(p=>p.effect==="ask").map(p=>p.action).sort(),["glob","grep","read"]);
    const emit=(type,part)=>console.log(JSON.stringify({type,sessionID:"primary",part}));
    emit("step_start",{});
    emit("text",{text:"I will read the README first."});
    emit("tool_use",{output:"{}"});
    emit("step_finish",{reason:"tool-calls",tokens:{input:20,output:3,reasoning:2,cache:{read:3,write:0}}});
    emit("step_start",{});
    const reply=JSON.stringify(${JSON.stringify(assessment)});
    emit("text",{text:reply.slice(0,5)});
    emit("text",{text:reply.slice(5)});
    emit("step_finish",{reason:"stop",tokens:{input:20,output:6,reasoning:1,cache:{read:1,write:2}}});
  `,
  );
  f.env.OPENCODE_DB = "user-profile.db";
  f.configure({ agent: { driver: "opencode", command: [process.execPath, script], model } });
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.phase, "implement", task.message);
  assert.equal(task.tokens, 58);
  assert.equal(task.unknownUsage, 0);
});

test("the worker and independent reviewer can use different harnesses without changing planning or verification", (t) => {
  const f = lab(t, [ticket(3)], { checks: green });
  enableVerify(f);
  f.setup(verification);
  const script = join(f.root, "stages.mjs");
  writeFileSync(
    script,
    `
    import {strict as assert} from "node:assert";
    import {readFileSync,appendFileSync} from "node:fs";
    const {stage}=JSON.parse(readFileSync(0,"utf8"));
    const args=process.argv.slice(2);
    const emit=e=>console.log(JSON.stringify(e));
    if (stage==="implement"){
      assert.match(args[args.indexOf("--tools")+1],/edit,write/);
      appendFileSync("README.md","item 3");
      const message={role:"assistant",stopReason:"stop",usage:{totalTokens:6},
        content:[{type:"text",text:JSON.stringify({summary:"added",gaps:[],needsRuleUpdate:false})}]};
      emit({type:"message_end",message});
      emit({type:"agent_end",messages:[message]});
    } else {
      assert.equal(stage,"review");
      assert.equal(args[0],"run");
      const answer={status:"passed",summary:"tested",gaps:[],risks:[],findings:[],features:[],
        probes:[{steps:"count",expected:"once",actual:"once"}]};
      emit({type:"step_start"});
      emit({type:"text",part:{text:JSON.stringify(answer)}});
      emit({type:"step_finish",part:{reason:"stop",tokens:{input:10,output:2}}});
    }
  `,
  );
  const stageAgents = {
    implement: { driver: "pi", command: [process.execPath, script], model },
    review: { driver: "opencode", command: [process.execPath, script], model },
  };
  f.configure({ stageAgents });
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "verify"],
  );
  assert.equal(task.tokens, 52);
  assert.equal(JSON.parse(f.cli("audit", "3", "--json")).ok, true);
  f.configure({ stageAgents: { ...stageAgents, review: stageAgents.implement } });
  assert.equal(JSON.parse(f.cli("status", "--json"))[0].status, "paused");
});

test("doctor checks the actual flags for both the default and stage-specific CLIs without starting a session", (t) => {
  const f = lab(t, [], { checks: green });
  enableVerify(f);
  f.env.PATH = f.root + ":" + f.env.PATH;
  f.env.GITLAB_TOKEN = "private-fixture";
  f.env.DEEPSEEK_API_KEY = "private-fixture";
  f.configure({
    agent: { driver: "pi", command: ["pi"], model },
    stageAgents: { implement: { driver: "opencode", command: ["opencode"], model } },
  });
  for (const driver of ["pi", "opencode"]) {
    const file = join(f.root, driver);
    writeFileSync(
      file,
      '#!/bin/sh\n[ -z "$GITLAB_TOKEN$DEEPSEEK_API_KEY" ] || exit 2\ncase "$*" in *--help) echo --model ;; *) exit 1 ;; esac\n',
    );
    chmodSync(file, 0o700);
  }
  const result = f.invoke("doctor", "--json");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /--no-session/);
  assert.match(result.stdout, /--standalone/);
  assert.match(result.stdout, /implement/);
  assert.equal(f.requests().length, 0);
});

for (const driver of ["pi", "opencode"]) {
  test(
    driver + " never promotes partial turns or failed sessions and preserves known usage",
    (t) => {
      const f = local(
        t,
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ticket(n)),
      );
      const script = join(f.root, "events.mjs");
      writeFileSync(
        script,
        `
      import {readFileSync} from "node:fs";
      const n=JSON.parse(readFileSync(0,"utf8")).issue.number;
      const text=JSON.stringify(${JSON.stringify(assessment)})+(n===9?" ".repeat(8*1024*1024):"");
      const emit=e=>console.log(JSON.stringify(e));
      if(${JSON.stringify(driver)}==="pi"){
        emit({type:"session",id:"first"});
        const message={role:"assistant",content:[{type:"text",text:n===7?[text]:text}],stopReason:n===2?"length":"stop",
          usage:n===4?undefined:{totalTokens:9}};
        emit({type:"message_end",message});
        if(n!==1)emit({type:"agent_end",messages:[message]});
        if(n===3)emit({type:"agent_settled",aborted:true});
        if(n===8)emit({type:"message_start",message:{role:"assistant"}});
        if(n===10)emit({type:"session",id:"second"});
      }else{
        emit({type:"step_start",sessionID:"a",part:{messageID:"same"}});
        emit({type:"text",sessionID:"a",part:{text,messageID:n===7?"other":"same"}});
        if(n===8)emit({type:"step_start",sessionID:"b"});
        if(n!==1)emit({type:"step_finish",part:{reason:n===2?"length":"stop",
          tokens:n===4?undefined:{input:7,output:2}}});
        if(n===3)emit({type:"error",error:{type:"provider.no-route"}});
        if(n===10)emit({type:"text",sessionID:"b",part:{text:"unrelated"}});
      }
      if(n===5)process.exitCode=1;
      if(n===6)console.log("truncated");
    `,
      );
      f.configure({ agent: { driver, command: [process.execPath, script], model } });
      const tasks = JSON.parse(f.cli("run", "--plan", "--json"));
      assert.deepEqual(
        tasks.map((r: { status: string; tokens: number; unknownUsage: number }) => [
          r.status,
          r.tokens,
          r.unknownUsage,
        ]),
        [
          ["incomplete", driver === "pi" ? 9 : 0, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
          ["queued", 0, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
          ["incomplete", 9, 1],
        ],
      );
    },
  );
}
