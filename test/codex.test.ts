import { strict as assert } from "node:assert";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { enableVerify, lab, local, ticket } from "./fixture.ts";

test("Codex uses ephemeral sessions, strict schemas, scoped writes and JSONL token accounting", (t) => {
  const f = local(t, [ticket(17)]);
  enableVerify(f);
  const script = join(f.root, "codex.mjs");
  writeFileSync(
    script,
    `
    import {strict as assert} from "node:assert";
    import {readFileSync,writeFileSync} from "node:fs";
    import {isAbsolute} from "node:path";
    const args=process.argv.slice(2);
    const request=JSON.parse(readFileSync(0,"utf8"));
    assert.equal(args[0],"exec");
    assert.ok(args.includes("--ephemeral")&&args.includes("--json"));
    assert.ok(!args.includes("resume")&&!args.includes("--dangerously-bypass-approvals-and-sandbox"));
    const option=flag=>args[args.indexOf(flag)+1];
    const writable=request.stage==="implement";
    assert.equal(option("--sandbox"),writable?"workspace-write":"read-only");
    const schema=JSON.parse(readFileSync(option("--output-schema"),"utf8"));
    assert.equal(schema.type,"object");
    assert.equal(schema.additionalProperties,false);
    assert.ok(!JSON.stringify(schema).includes("prefixItems"));
    assert.ok(isAbsolute(option("-o")));
    let response;
    if(request.stage==="assess")response={
      goalClear:true,changeClear:true,visual:false,sources:["README.md"],suggestedDependencies:[],
      draft:{goal:"add new item",scope:["README.md"],nonGoals:[],questions:[],
        acceptance:[{criterion:"new item",method:"read file"}],preserve:[]}};
    if(writable){assert.ok(schema.required.includes("needsRuleUpdate"));writeFileSync("README.md","initial and new item");response={summary:"done",gaps:[],needsRuleUpdate:false};}
    const report={status:"passed",summary:"OK",risks:[],findings:[],gaps:[]};
    if(request.stage==="review")response={...report,probes:[{steps:"Read README",expected:"new item",actual:"new item"}],features:[]};
    if(request.stage==="verify")response={...report,items:request.requirements.map(({id})=>({
      id,status:"passed",method:"read file",observed:"new item",evidence:readFileSync("README.md","utf8")
    }))};
    writeFileSync(option("-o"),JSON.stringify(response));
    console.log(JSON.stringify({type:"thread.started",thread_id:"isolated"}));
    console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:30,cached_input_tokens:7,output_tokens:12,reasoning_output_tokens:8}}));
  `,
  );
  f.configure({
    agent: { driver: "codex", command: [process.execPath, script] },
    checks: [{ name: "run", command: [process.execPath, "-v"] }],
  });
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.tokens, 168);
  assert.equal(task.unknownUsage, 0);
});

test("Codex usage survives invalid answers, partial streams and failed sessions without authorizing a bad result", (t) => {
  const f = local(
    t,
    [1, 2, 3, 4, 5, 6].map((n) => ticket(n)),
  );
  const script = join(f.root, "usage.mjs");
  writeFileSync(
    script,
    `
    import {readFileSync, writeFileSync} from "node:fs";
    const {issue:{number:n}}=JSON.parse(readFileSync(0,"utf8"));
    const result={
      goalClear:true,changeClear:true,visual:false,sources:["README.md"],suggestedDependencies:[],
      draft:{goal:"add new item",scope:["README.md"],nonGoals:[],questions:[],
        acceptance:[{criterion:"new item",method:"read file"}],preserve:[]}};
    function completed(input,output) {
      console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:input,output_tokens:output,cached_input_tokens:7,reasoning_output_tokens:1}}));
    }
    if(n===2) console.log("truncated event");
    if(n===4) completed(-1,4);
    else if(n!==6) completed(31,4);
    if(n===2) completed(4,null);
    if(n===5) completed(2,8);
    if(n===3){
       console.log(JSON.stringify({type:"turn.failed",error:{message:"offline"}}));
       process.exitCode=1;
    }else writeFileSync(process.argv[process.argv.indexOf("-o")+1],n===1?"invalid":JSON.stringify(result));
  `,
  );
  f.configure({ agent: { driver: "codex", command: [process.execPath, script] } });
  const tasks = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.deepEqual(
    tasks.map((task: { status: string; tokens: number; unknownUsage: number }) => [
      task.status,
      task.tokens,
      task.unknownUsage,
    ]),
    [
      ["incomplete", 35, 0],
      ["queued", 35, 1],
      ["incomplete", 35, 1],
      ["queued", 0, 1],
      ["queued", 45, 0],
      ["queued", 0, 1],
    ],
  );
  assert.match(tasks[0].message, /answer.json/);
  assert.match(tasks[2].message, /退出码 1/);
  assert.deepEqual(JSON.parse(f.cli("run", "--plan", "--json")), tasks);
});

test("the JSON adapter accounts for reported tokens even when a command fails", (t) => {
  const f = lab(
    t,
    [7, 8, 9, 10].map((n) => ticket(n)),
  );
  f.setup(`
   if(issue.number===7){ console.log(JSON.stringify({result:assessment,tokens:37}));process.exitCode=3; }
   else if(issue.number===8)reply(assessment,"35");
   else if(issue.number===9)reply(assessment,0);
   else reply({},42);
   await new Promise(resolve=>process.stdout.write("",resolve));
   process.exit(3);
 `);
  const tasks = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.deepEqual(
    tasks.map((task: { status: string; tokens: number; unknownUsage: number }) => [
      task.status,
      task.tokens,
      task.unknownUsage,
    ]),
    [
      ["incomplete", 37, 1],
      ["queued", 0, 1],
      ["queued", 0, 0],
      ["incomplete", 42, 0],
    ],
  );
  assert.match(tasks[0].message, /退出码 3/);
});
