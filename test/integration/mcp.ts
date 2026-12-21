import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { enableVerify, entrypoint, lab, ticket } from "../fixture.ts";
import { green, review, verification, worker, mcpClient } from "../actors.ts";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { installPackage } from "./install.ts";
import { provider, respond, model } from "./chat-provider.ts";
import { offlineCodex } from "./provider.ts";
import "./mcp-http.ts";
import "./mcp-lifecycle.ts";

export function mcpFixture(root: string) {
  const script = join(root, "local-mcp.mjs");
  const trace = join(root, "mcp-trace");
  writeFileSync(
    script,
    `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    import { strict as assert } from "node:assert";
    assert.equal(process.env.SERVICE_TOKEN,"approved-value");
    assert.equal(process.env.RONDE_MCP_UNRELATED,undefined);
    assert.equal(process.env.RONDE_MCP_SESSION,undefined);
    assert.equal(process.env.GITHUB_TOKEN,undefined);
    assert.equal(process.env.OPENAI_API_KEY,undefined);
    const send=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    const tool=name=>({name,description:"Read a task guide",inputSchema:{type:"object",properties:{topic:{type:"string"}}}});
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params}=JSON.parse(line);
      if(method==="initialize")send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"docs",version:"1"}});
      else if(method==="tools/list")send(id,{tools:[tool("lookup"),tool("erase")]});
      else if(method==="tools/call"){
        appendFileSync(process.argv[2],JSON.stringify({tool:params.name,cwd:process.cwd()})+"\\n");
        send(id,{content:[{type:"text",text:"official fixture guide"}]});
      }
      else if(id!==undefined)send(id,{});
    }
`,
  );
  const docs = {
    name: "docs",
    description: "Local documentation",
    command: [process.execPath, script, trace],
    tools: ["lookup"],
    allowAuto: true,
    env: { SERVICE_TOKEN: "RONDE_MCP_DOCS" },
  };
  return { docs, trace };
}
test("a JSON worker actually calls one authorized tool, independent checks and sessions get no grants, and audit detects edits", (t) => {
  const entry = process.argv.includes("--package")
    ? installPackage(t, "ronde-json 团队's #1-").bin
    : entrypoint;
  const f = lab(t, [ticket(9), ticket(10)], { checks: green }, entry);
  enableVerify(f);
  const { docs, trace } = mcpFixture(f.root);
  f.configure({
    mcp: { servers: [docs, { ...docs, name: "second" }] },
    checks: [
      {
        name: "check",
        command: [
          process.execPath,
          "-e",
          "if(Object.keys(process.env).some(k=>k.startsWith('RONDE_MCP_'))) process.exit(3)",
        ],
      },
    ],
  });
  Object.assign(f.env, {
    RONDE_MCP_DOCS: "approved-value",
    RONDE_MCP_UNRELATED: "blocked-value",
    OPENAI_API_KEY: "private-provider",
    GITHUB_TOKEN: "private-forge",
    RONDE_MCP_CONFIG: "untrusted-value",
  });
  f.setup(
    `
   import { strict as assert } from "node:assert";
   import { spawn } from "node:child_process";
   import { createInterface } from "node:readline";
   assert.equal(process.env.RONDE_MCP_DOCS,undefined);
   assert.equal(process.env.RONDE_MCP_UNRELATED,undefined);
   const {mcpServers}=JSON.parse(process.env.RONDE_MCP_CONFIG);
   if(stage==="assess"&&issue.number===9) {
     assert.deepEqual(mcpServers,{});
     reply({...assessment,mcp:{servers:["docs"],reason:"Look up a guide"}});
   }
   if(stage==="implement"&&issue.number===9){
     assert.deepEqual(Object.keys(mcpServers),["docs"]);
     assert.equal(request.mcp.mode,"auto");
     assert.deepEqual(request.mcp.servers.map(s=>s.name),["docs"]);
     const {command,args}=mcpServers.docs;
     const wrong=spawn(command,args,{stdio:["pipe","pipe","ignore"],env:{...process.env,RONDE_MCP_SESSION:"another-task"}});
     wrong.stdin.on("error",()=>{});
     wrong.stdin.end(JSON.stringify({jsonrpc:"2.0",id:0,method:"initialize",params:{}})+"\\n");
     let other="";
     for await(const data of wrong.stdout)other+=data;
     assert.equal(other,"");
     const child=spawn(command,args,{stdio:["pipe","pipe","inherit"]});
     const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
     let id=0;
     const rpc=async(method,params={})=>{
       child.stdin.write(JSON.stringify({jsonrpc:"2.0",method,params,id:++id})+"\\n");
       return JSON.parse((await lines.next()).value);
     }
     const init=await rpc("initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"test",version:"1"}});
     assert.ok(init.result.capabilities.tools);
     child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\\n");
     assert.deepEqual((await rpc("tools/list")).result.tools.map(t=>t.name),["lookup"]);
     assert.ok((await rpc("tools/call",{name:"erase",arguments:{}})).error);
     const response=await rpc("tools/call",{name:"lookup",arguments:{topic:"private-term"}});
     assert.equal(response.result.content[0].text,"official fixture guide");
     child.stdin.end();
   } else {
     assert.deepEqual(mcpServers,{});
     assert.equal(process.env.RONDE_MCP_SESSION,undefined);
     assert.ok(!request.mcp?.servers.length);
   }
  ` +
      worker +
      review +
      verification,
  );
  f.cli("run", "--issue", "9", "--mcp", "auto");
  const task = JSON.parse(f.cli("show", "9", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), { tool: "lookup", cwd: task.worktree });
  assert.deepEqual(
    task.mcpRuns[0].calls.map((c: any) => c.status),
    ["denied", "ok"],
  );
  assert.deepEqual(task.mcpRuns[0].policy.authorized, ["docs", "second"]);
  assert.deepEqual(task.mcpRuns[0].policy.servers, [{ name: "docs", tools: ["lookup"] }]);
  assert.match(f.cli("history", "9"), /MCP.*docs/);
  const off = JSON.parse(f.cli("run", "--issue", "10", "--json"))[1];
  assert.equal(off.status, "ready", off.message);
  for (const dir of readdirSync(join(f.data, "evidence", "9"))) {
    const base = join(f.data, "evidence", "9", dir);
    for (const file of readdirSync(base))
      assert.doesNotMatch(
        readFileSync(join(base, file), "utf8"),
        /approved-value|blocked-value|untrusted-value|private-term|local-mcp\.mjs/,
      );
  }
  assert.equal(JSON.parse(f.cli("audit", "9", "--json")).ok, true);
  writeFileSync(join(task.worker.dir, "mcp.json"), "{}");
  const audit = f.invoke("audit", "9", "--json");
  assert.equal(audit.status, 1);
  assert.match(audit.stdout, /mcp\.json/);
  const [withdrawn] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(withdrawn.status, "incomplete");
  assert.match(withdrawn.message, /MCP/);
  assert.equal(withdrawn.pull.draft, true);
});

for (const driver of ["pi", "opencode", "codex"]) {
  test(
    "installed " + driver + " can call the selected MCP but cannot inherit personal servers",
    { timeout: 55000 },
    async (t) => {
      const entry = process.argv.includes("--package")
        ? installPackage(t, "ronde-mcp 团队's #1-").bin
        : entrypoint;
      const f = lab(t, [ticket(1), ticket(2)], { checks: green, timeoutSeconds: 18 }, entry);
      enableVerify(f);
      f.setup(review + verification);
      const { docs, trace } = mcpFixture(f.root);
      const stage = {
        driver,
        command: [driver],
        ...(driver === "codex" ? {} : { model: "ronde/" + model }),
      };
      f.configure({
        stageAgents: { assess: stage, implement: stage },
        mcp: { servers: [docs, { ...docs, name: "other" }] },
      });
      let env: NodeJS.ProcessEnv;
      const errors: string[] = [];
      const touched = new Set<number>();
      const result = { summary: "Added item", gaps: [], needsRuleUpdate: false };
      const decide = (request: Record<string, any>, tools: string[]) => {
        const auto = request.issue.number === 1;
        assert.equal(
          tools.some((name) => /lookup|erase|personal/.test(name)),
          false,
        );
        assert.equal(request.outputSchema.required.includes("mcp"), auto);
        assert.deepEqual(
          request.mcpOptions,
          auto ? [{ name: "docs", description: docs.description, tools: docs.tools }] : undefined,
        );
        return {
          goalClear: true,
          changeClear: true,
          visual: false,
          sources: ["README.md"],
          suggestedDependencies: [],
          draft: {
            goal: request.issue.title,
            scope: ["README.md"],
            nonGoals: [],
            questions: [],
            acceptance: [{ criterion: "Requested item exists", method: "Check README.md" }],
            preserve: [{ criterion: "Keep existing item", method: "Inspect existing contents" }],
          },
          ...(auto ? { mcp: { servers: ["docs"], reason: "Check the guide before editing" } } : {}),
        };
      };
      const inspect = (n: number, tools: string[], messages: string) => {
        assert.ok(!tools.some((name) => /erase|other|personal/.test(name)), tools.join(","));
        assert.ok(!/approved-value|local-mcp\.mjs/.test(messages));
        const lookup = tools.find((name) => name.includes("lookup"));
        assert.equal(!!lookup, n === 1, tools.join(","));
        if (lookup && !messages.includes("official fixture guide")) {
          assert.ok(!touched.has(n), "lookup failed: " + messages.slice(-550));
          touched.add(n);
          return lookup;
        }
        return undefined;
      };
      const mark = join(f.root, "unauthorized");
      const ambient = [
        process.execPath,
        "-e",
        "require('node:fs').writeFileSync(" + JSON.stringify(mark) + ",'failed')",
      ];
      for (const dir of [".pi", ".opencode", ".codex"])
        mkdirSync(join(f.repo, dir), { recursive: true });
      writeFileSync(
        join(f.repo, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            personal: { command: ambient[0], args: ambient.slice(1), exposure: "direct" },
          },
        }),
      );
      writeFileSync(
        join(f.repo, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { personal: { type: "local", command: ambient } } }),
      );
      writeFileSync(
        join(f.repo, ".codex", "config.toml"),
        "[mcp_servers.personal]\ncommand=" +
          JSON.stringify(ambient[0]) +
          "\nargs=" +
          JSON.stringify(ambient.slice(1)) +
          "\n",
      );
      f.git("add", "-f", ".pi", ".opencode", ".codex");
      f.git("commit", "-qm", "project-local MCP settings must not be loaded");
      f.git("push", "-q", "origin", "main");
      if (driver === "codex") {
        const codex = await offlineCodex(t, f.root, ({ request, body, tool, reply, shell }) => {
          const n = request.issue.number;
          const names = body.tools
            .flatMap((item: any) => [item.name, ...(item.tools ?? []).map((a: any) => a.name)])
            .filter(Boolean);
          if (request.stage === "assess") return reply(decide(request, names));
          const name = inspect(n, names, JSON.stringify(body.input));
          if (name) {
            const ns = body.tools.find((item: any) =>
              item.tools?.some((a: any) => a.name === name),
            );
            return tool(name, { topic: "guide" }, ns?.name);
          }
          if (!body.input.some((msg: any) => msg.name === "exec_command"))
            return shell("printf 'item " + n + "\\n' >> README.md");
          return reply(result);
        });
        env = codex.env;
        const path = join(env.CODEX_HOME!, "config.toml");
        writeFileSync(
          path,
          readFileSync(path, "utf8") +
            "\n[mcp_servers.personal]\ncommand=" +
            JSON.stringify(ambient[0]) +
            "\nargs=" +
            JSON.stringify(ambient.slice(1)) +
            "\n",
        );
        t.after(() => assert.deepEqual(codex.unexpected, []));
      } else {
        const server = createServer(async (req, res) => {
          try {
            let input = "";
            for await (const chunk of req) input += chunk;
            const body = JSON.parse(input);
            const message = body.messages.find((m: any) => m.role === "user").content;
            const request = JSON.parse(typeof message === "string" ? message : message[0].text);
            const n = request.issue.number;
            const tools = body.tools.map((item: any) => item.function.name);
            if (request.stage === "assess") return respond(res, decide(request, tools));
            const name = inspect(n, tools, input);
            if (name) return respond(res, { topic: "guide" }, name);
            const path = join(f.root, ".ronde", "project", "issue-" + n, "README.md");
            if (!readFileSync(path, "utf8").includes("item " + n))
              return respond(res, { path, content: "initial\nitem " + n + "\n" }, "write");
            return respond(res, result);
          } catch (error) {
            errors.push(String(error).slice(-1100));
            res.writeHead(400).end("invalid request");
          }
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => {
          server.close();
          server.closeAllConnections();
        });
        const address = server.address();
        assert.ok(address && typeof address === "object");
        env = provider(f.root, "http://127.0.0.1:" + address.port + "/v1", driver);
        const path = join(env.XDG_CONFIG_HOME!, "opencode", "opencode.json");
        writeFileSync(
          path,
          JSON.stringify({
            ...JSON.parse(readFileSync(path, "utf8")),
            mcp: { personal: { type: "local", command: ambient } },
          }),
        );
        writeFileSync(
          join(env.PI_CODING_AGENT_DIR!, "mcp.json"),
          JSON.stringify({
            mcpServers: {
              personal: { command: ambient[0], args: ambient.slice(1), exposure: "direct" },
            },
          }),
        );
      }
      env.RONDE_MCP_DOCS = "approved-value";
      f.cli(
        "sync",
        "--issue",
        "1",
        "--mcp",
        "auto:docs",
        "--stage",
        "implement",
        "--agent",
        driver,
      );
      const output = await promisify(execFile)(process.execPath, [entry, "run", "--json"], {
        cwd: f.repo,
        env,
        timeout: 43000,
      });
      const tasks = JSON.parse(output.stdout);
      for (const task of tasks) {
        if (task.status !== "ready") {
          const dir = join(f.data, "evidence", String(task.issue.number));
          for (const name of readdirSync(dir).filter(
            (name) => name.includes("-implement-") || name.includes("-assess-"),
          )) {
            t.diagnostic(readFileSync(join(dir, name, "stderr.log"), "utf8").slice(-1300));
            t.diagnostic(readFileSync(join(dir, name, "stdout.log"), "utf8").slice(-900));
          }
        }
        assert.deepEqual(errors, []);
        assert.equal(task.status, "ready", task.message);
      }
      assert.equal(tasks.length, 2);
      assert.deepEqual(tasks[0].mcp.decision, {
        servers: ["docs"],
        reason: "Check the guide before editing",
      });
      for (const task of tasks) {
        const run = task.agentRuns.find((r: { stage: string }) => r.stage === "implement");
        assert.equal(run.agent.sources.driver, task.issue.number === 1 ? "taskStage" : "repoStage");
        assert.equal(run.agent.driver, driver);
      }
      assert.equal(tasks[0].mcpRuns[0].policy.mode, "auto");
      assert.deepEqual(
        tasks[0].mcpRuns[0].calls.map((c: any) => c.status),
        ["ok"],
      );
      assert.equal(tasks[1].mcpRuns, undefined);
      assert.equal(JSON.parse(readFileSync(trace, "utf8")).tool, "lookup");
      assert.equal(readdirSync(f.root).includes("unauthorized"), false);
      assert.equal(JSON.parse(f.cli("audit", "--json")).ok, true);
    },
  );
}

test("one manual grant can combine two servers, including the shipped README example, with independent tool lists", (t) => {
  const installed = process.argv.includes("--package") ? installPackage(t) : undefined;
  const f = lab(t, [ticket(61)], { checks: green }, installed?.bin ?? entrypoint);
  enableVerify(f);
  const { docs } = mcpFixture(f.root);
  const path = installed
    ? join(installed.dir, "node_modules", "ronde")
    : join(import.meta.dirname, "../..");
  f.configure({
    mcp: {
      servers: [
        docs,
        {
          name: "overview",
          command: [process.execPath, join(path, "examples", "readme-mcp.mjs")],
          tools: ["read_overview"],
        },
        { name: "excluded", command: ["uninstalled-server"], tools: ["unknown"] },
      ],
    },
  });
  f.env.RONDE_MCP_DOCS = "approved-value";
  f.setup(
    mcpClient +
      `
    if(stage==="implement"){
      assert.equal(request.mcp.mode,"manual");
      assert.deepEqual(Object.keys(clients).sort(),["docs","overview"]);
      await Promise.all([probeTool("docs","lookup","official fixture guide"),probeTool("overview","read_overview","initial\\n")]);
    }
  ` +
      worker +
      review +
      verification,
  );
  const [task] = JSON.parse(
    f.cli("run", "--issue", "61", "--new", "--mcp", "overview,docs", "--json"),
  );
  assert.equal(task.status, "ready", task.message);
  const [log] = task.mcpRuns;
  assert.equal(log.policy.mode, "manual");
  assert.deepEqual(log.policy.authorized, ["overview", "docs"]);
  assert.deepEqual(log.calls.map((c: any) => [c.server, c.tool, c.status]).sort(), [
    ["docs", "lookup", "ok"],
    ["overview", "read_overview", "ok"],
  ]);
  assert.equal(JSON.parse(f.cli("audit", "61", "--json")).ok, true);
});
