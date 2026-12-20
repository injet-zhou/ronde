import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { crashController, enableVerify, entrypoint, lab, ticket } from "../fixture.ts";
import { green, review, verification, worker } from "../actors.ts";
import { installPackage } from "./install.ts";

function project(t: TestContext, entry: string, id: string, repair = false) {
  const f = lab(
    t,
    [ticket(51)],
    {
      checks: repair
        ? [
            {
              name: "requires correction",
              command: [
                process.execPath,
                "-e",
                "if(require('node:fs').readFileSync('README.md','utf8').split('item 51').length<3)process.exit(1)",
              ],
            },
          ]
        : green,
    },
    entry,
  );
  enableVerify(f);
  const trace = join(f.root, "tool-calls");
  const script = join(f.root, "docs.mjs");
  const secret = "RONDE_MCP_REPO_" + id;
  writeFileSync(
    script,
    `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    import { strict as assert } from "node:assert";
    assert.equal(process.env.ACCESS,"credential-for-${id}");
    assert.equal(process.env.RONDE_MCP_REPO_A,undefined);
    assert.equal(process.env.RONDE_MCP_REPO_B,undefined);
    const send=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params}=JSON.parse(line);
      if(method==="initialize")send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}}});
      if(method==="tools/list")send(id,{tools:[{name:"lookup",inputSchema:{type:"object"}}]});
      if(method==="tools/call"){
        assert.equal(params.name,"lookup");
        appendFileSync(process.argv[2],process.cwd()+"\\n");
        send(id,{content:[{type:"text",text:"response-from-${id}"}]});
      }
    }
  `,
  );
  f.configure({
    mcp: {
      servers: [
        {
          name: "docs",
          command: [process.execPath, script, trace],
          tools: ["lookup"],
          env: { ACCESS: secret },
        },
      ],
    },
  });
  f.setup(
    `
    import { strict as assert } from "node:assert";
    import { spawn } from "node:child_process";
    import { createInterface } from "node:readline";
    assert.equal(process.env.RONDE_MCP_REPO_A,undefined);
    assert.equal(process.env.RONDE_MCP_REPO_B,undefined);
    if(stage==="implement"){
      const {command,args}=JSON.parse(process.env.RONDE_MCP_CONFIG).mcpServers.docs;
      const client=spawn(command,args,{stdio:["pipe","pipe","inherit"]});
      const reader=createInterface({input:client.stdout})[Symbol.asyncIterator]();
      let id=0;
      const rpc=async(method,params={})=>{
        client.stdin.write(JSON.stringify({jsonrpc:"2.0",method,params,id:++id})+"\\n");
        return JSON.parse((await reader.next()).value).result;
      };
      await rpc("initialize",{protocolVersion:"2025-06-18"});
      const result=await rpc("tools/call",{name:"lookup"});
      assert.equal(result.content[0].text,"response-from-${id}");
      client.stdin.end();
      if(process.env.TEST_CLI_OWNER)process.kill(Number(process.env.TEST_CLI_OWNER),"SIGKILL");
    }else assert.deepEqual(JSON.parse(process.env.RONDE_MCP_CONFIG),{mcpServers:{}});
  ` +
      worker +
      review +
      verification,
  );
  f.env[secret] = "credential-for-" + id;
  f.cli("sync", "--issue", "51", "--mcp", "docs");
  return { ...f, calls: () => readFileSync(trace, "utf8").trim().split("\n") };
}

test("same-named servers and identical Issue numbers stay scoped through global dispatch, a repair and evidence withdrawal", (t) => {
  const entry = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
  const a = project(t, entry, "A", true);
  const b = project(t, entry, "B");
  const registry = join(a.root, "registration.json");
  a.env.RONDE_MCP_REPO_B = b.env.RONDE_MCP_REPO_B;
  a.cli("repos", "add", "a", "--registry", registry);
  b.cli("repos", "add", "b", "--registry", registry);
  const all = JSON.parse(a.cli("run", "--registry", registry, "--max-workers", "2", "--json"));
  for (const [f, count] of [
    [a, 2],
    [b, 1],
  ] as const) {
    const task = JSON.parse(f.cli("show", "51", "--json"));
    assert.equal(task.status, "ready", task.message);
    assert.deepEqual(f.calls(), Array(count).fill(task.worktree));
    assert.equal(task.mcpRuns.length, count);
    assert.deepEqual(
      task.mcpRuns.map((run: any) => run.policy.repair),
      Array.from({ length: count }, (_, i) => i),
    );
    assert.ok(
      task.mcpRuns.every(
        (run: any) => run.initialized && run.policy.version === 1 && run.calls[0].tool === "lookup",
      ),
    );
    assert.equal(JSON.parse(f.cli("audit", "51", "--json")).ok, true);
  }
  assert.equal(all.totals.ready, 2);
  const original = JSON.parse(a.cli("show", "51", "--json")).mcpRuns[0];
  writeFileSync(join(original.dir, "mcp.json"), "{}");
  const result = JSON.parse(a.cli("sync", "--registry", registry, "--json"));
  assert.equal(result.totals.ready, 1);
  assert.equal(result.tasks.find((t: any) => t.repository === "a").status, "incomplete");
  assert.equal(result.tasks.find((t: any) => t.repository === "b").status, "ready");
});

test("controller loss after an MCP side effect consumes the sealed receipt exactly once", async (t) => {
  const entry = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
  const f = project(t, entry, "A");
  crashController(f);
  const unfinished = JSON.parse(f.cli("show", "51", "--json"));
  assert.equal(unfinished.pending.mcp.mode, "manual");
  const dir = unfinished.pending.dir;
  for (let i = 0; i < 140 && !existsSync(join(dir, "exit.json")); i++) await wait(40);
  assert.ok(existsSync(join(dir, "mcp.json")));
  assert.equal(f.invoke("mcp", "51", "off").status, 1);
  const [resumed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(resumed.status, "ready", resumed.message);
  assert.equal(resumed.mcpRuns.length, 1);
  assert.equal(resumed.mcpRuns[0].dir, dir);
  assert.equal(resumed.mcpRuns[0].calls.length, 1);
  assert.equal(f.calls().length, 1);
  assert.equal(JSON.parse(f.cli("audit", "--json")).ok, true);
});

test(
  "a worker cannot finish while a tool request has an unknown outcome, and timed-out MCP startup leaves no running server",
  { timeout: 30000 },
  async (t) => {
    const entry = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
    const f = lab(t, [ticket(33), ticket(34)], { checks: green, timeoutSeconds: 3 }, entry);
    enableVerify(f);
    const pid = join(f.root, "server.pid");
    const received = join(f.root, "unfinished");
    const script = join(f.root, "slow.mjs");
    writeFileSync(
      script,
      `
    import { createInterface } from "node:readline";
    import { writeFileSync } from "node:fs";
    writeFileSync(process.argv[2],String(process.pid));
    const send=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params}=JSON.parse(line);
      if(process.argv[3]==="stall")continue;
      if(method==="initialize")send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}}});
      if(method==="tools/list")send(id,{tools:[{name:"action",inputSchema:{type:"object"}}]});
      if(method==="tools/call")writeFileSync(process.argv[3],"received");
    }
  `,
    );
    f.configure({
      mcp: {
        servers: [
          { name: "busy", tools: ["action"], command: [process.execPath, script, pid, received] },
          { name: "stall", tools: ["action"], command: [process.execPath, script, pid, "stall"] },
        ],
      },
    });
    f.setup(
      `
    import { spawn } from "node:child_process";
    import { createInterface } from "node:readline";
    if(stage==="implement"){
      const {command,args}=JSON.parse(process.env.RONDE_MCP_CONFIG).mcpServers.busy;
      const child=spawn(command,args,{stdio:["pipe","pipe","ignore"]});
      const reader=createInterface({input:child.stdout})[Symbol.asyncIterator]();
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18"}})+"\\n");
      await reader.next();
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"action"}})+"\\n");
      while(!existsSync(${JSON.stringify(received)}))await new Promise(resolve=>setTimeout(resolve,20));
    }
  ` +
        worker +
        review +
        verification,
    );
    let previous = "";
    for (const [id, server] of [
      [33, "busy"],
      [34, "stall"],
    ] as const) {
      const task = JSON.parse(f.cli("run", "--issue", String(id), "--mcp", server, "--json")).find(
        (t: any) => t.issue.number === id,
      );
      assert.equal(task.status, "incomplete", task.message);
      assert.equal(task.phase, "implement");
      assert.equal(task.pull, undefined);
      const [run] = task.mcpRuns;
      assert.equal(run.initialized, id === 33);
      if (id === 33) {
        assert.equal(run.calls[0].status, "interrupted");
        assert.match(task.message, /MCP.*未完成/);
      } else assert.match(task.message, /超时/);
      const current = readFileSync(pid, "utf8");
      assert.notEqual(current, previous);
      previous = current;
      assert.throws(() => process.kill(Number(current), 0), { code: "ESRCH" });
      assert.equal(JSON.parse(f.cli("audit", String(id), "--json")).ok, true);
    }
    assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
  },
);
