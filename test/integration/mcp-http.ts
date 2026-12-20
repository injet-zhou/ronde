import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { enableVerify, entrypoint, lab, ticket } from "../fixture.ts";
import { green, review, verification, worker } from "../actors.ts";
import { installPackage } from "./install.ts";

test(
  "HTTP MCP pins a paginated catalog, carries the negotiated session, handles streaming replies and refuses redirects or secret echoes",
  { timeout: 30000 },
  async (t) => {
    const entry = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
    const f = lab(
      t,
      [ticket(4), ticket(5), ticket(6)],
      { checks: green, timeoutSeconds: 8 },
      entry,
    );
    enableVerify(f);
    const token = "private-access-token";
    const trace: string[] = [];
    const errors: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        trace.push(req.method + " " + req.url);
        assert.equal(req.headers.authorization, "Bearer " + token);
        if (req.url === "/redirect") return res.writeHead(307, { Location: "/unexpected" }).end();
        assert.equal(req.url, "/mcp");
        if (req.method === "DELETE") return res.writeHead(204).end();
        let input = "";
        for await (const part of req) input += part;
        const { method, id, params } = JSON.parse(input);
        trace.push(method);
        const send = (result: object) =>
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ id, jsonrpc: "2.0", result }));
        if (method === "initialize") {
          res.setHeader("Mcp-Session-Id", "session-4");
          return send({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "search", version: "1" },
          });
        }
        assert.equal(req.headers["mcp-session-id"], "session-4");
        assert.equal(req.headers["mcp-protocol-version"], "2025-06-18");
        if (method === "notifications/initialized") return res.writeHead(202).end();
        if (method === "tools/list")
          return send(
            params.cursor === "next"
              ? { tools: [{ name: "lookup", inputSchema: { type: "object" } }] }
              : {
                  tools: [{ name: "unapproved", inputSchema: { type: "object" } }],
                  nextCursor: "next",
                },
          );
        assert.equal(method, "tools/call");
        assert.equal(params.name, "lookup");
        const text = params.arguments.echo ? token : "safe-result";
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(": keepalive\r\n\r\n");
        res.write("event: message\r\n");
        return res.end(
          "data: " +
            JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }) +
            "\r\n\r\n",
        );
      } catch (e) {
        errors.push(String(e));
        return res.writeHead(400).end();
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
    const base = "http://127.0.0.1:" + address.port;
    f.configure({
      mcp: {
        servers: [
          {
            name: "guide",
            url: base + "/mcp",
            tools: ["lookup"],
            bearerTokenEnv: "RONDE_MCP_ACCESS",
          },
          {
            name: "moved",
            url: base + "/redirect",
            tools: ["lookup"],
            bearerTokenEnv: "RONDE_MCP_ACCESS",
          },
        ],
      },
    });
    f.setup(
      `
    import { strict as assert } from "node:assert";
    import { spawn } from "node:child_process";
    import { createInterface } from "node:readline";
    if(stage==="implement"){
      assert.equal(issue.number,4);
      assert.ok(!process.env.RONDE_MCP_ACCESS);
      const config=JSON.parse(process.env.RONDE_MCP_CONFIG).mcpServers.guide;
      const proc=spawn(config.command,config.args,{stdio:["pipe","pipe","inherit"]});
      const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
      let id=0;
      const rpc=async(method,params={})=>{
        proc.stdin.write(JSON.stringify({id:++id,jsonrpc:"2.0",method,params})+"\\n");
        return JSON.parse((await lines.next()).value);
      };
      await rpc("initialize",{protocolVersion:"2025-06-18"});
      assert.ok((await rpc("resources/list")).error);
      assert.deepEqual((await rpc("tools/list")).result.tools.map(tool=>tool.name),["lookup"]);
      assert.equal((await rpc("tools/call",{name:"lookup",arguments:{}})).result.content[0].text,"safe-result");
      assert.equal((await rpc("tools/call",{name:"lookup",arguments:{echo:true}})).error.message,"MCP tool failed");
      proc.stdin.end();
    }
  ` +
        worker +
        review +
        verification,
    );
    async function run(n: number, mcp: string, env: NodeJS.ProcessEnv) {
      const output = await promisify(execFile)(
        process.execPath,
        [entry, "run", "--issue", String(n), "--mcp", mcp, "--json"],
        { cwd: f.repo, env, timeout: 20000 },
      );
      assert.ok(!output.stdout.includes(token));
      return JSON.parse(output.stdout).find((t: any) => t.issue.number === n);
    }
    const env = { ...f.env, RONDE_MCP_ACCESS: token };
    const ok = await run(4, "guide", env);
    assert.deepEqual(errors, []);
    assert.equal(ok.status, "ready", ok.message);
    assert.deepEqual(
      ok.mcpRuns[0].calls.map((c: any) => c.status),
      ["ok", "error"],
    );
    assert.equal(trace.filter((item) => item === "tools/list").length, 2);
    assert.ok(trace.includes("DELETE /mcp"));
    const redirected = await run(5, "moved", env);
    assert.equal(redirected.status, "incomplete");
    assert.match(redirected.message, /MCP/);
    assert.deepEqual(trace.slice(-1), ["POST /redirect"]);
    const count = trace.length;
    const missing = await run(6, "guide", { ...env, RONDE_MCP_ACCESS: "" });
    assert.equal(missing.status, "incomplete");
    assert.equal(missing.mcpRuns[0].initialized, false);
    assert.match(missing.message, /MCP/);
    assert.equal(trace.length, count);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      f
        .requests()
        .filter((r) => r.stage === "implement")
        .map((r) => r.issue.number),
      [4],
    );
  },
);
