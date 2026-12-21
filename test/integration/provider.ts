// Responses API fixture for the installed codex executable. Use only
// deterministic, local commands supplied by the test case.
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { basename, delimiter, join } from "node:path";
import type { TestContext } from "node:test";

function events(res: ServerResponse, n: number, answer: unknown, tool?: object) {
  const message = {
    type: "message",
    id: "msg_" + n,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: JSON.stringify(answer), annotations: [] }],
  };
  const base = {
    id: "resp_" + n,
    object: "response",
    model: "ronde-test",
    created_at: Math.floor(Date.now() / 1000),
  };
  const usage = {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 2 },
    output_tokens: 9,
    output_tokens_details: { reasoning_tokens: 2 },
    total_tokens: 29,
  };
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "close",
  });
  const send = (type: string, data: object) =>
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  send("response.created", { response: { ...base, status: "in_progress", output: [] } });
  if (tool) {
    send("response.output_item.added", { item: tool, output_index: 0 });
    send("response.output_item.done", { item: tool, output_index: 0 });
    send("response.completed", {
      response: { ...base, status: "completed", output: [tool], usage },
    });
    res.end();
    return;
  }
  send("response.output_item.added", {
    item: { ...message, status: "in_progress", content: [] },
    output_index: 0,
  });
  send("response.output_text.delta", {
    item_id: message.id,
    output_index: 0,
    content_index: 0,
    delta: JSON.stringify(answer),
  });
  send("response.output_item.done", { item: message, output_index: 0 });
  send("response.completed", {
    response: { ...base, status: "completed", output: [message], usage },
  });
  res.end();
}

type Route = (call: {
  request: Record<string, any>;
  body: Record<string, any>;
  iteration: number;
  reply: (answer: unknown) => void;
  shell: (cmd: string) => void;
  tool: (name: string, args: object, namespace?: string) => void;
}) => void | Promise<void>;

export async function offlineCodex(
  t: TestContext,
  root: string,
  route: Route,
  reviewDenial?: string,
) {
  const home = join(root, "agent-home");
  const codex = join(home, ".codex");
  mkdirSync(codex, { recursive: true });
  // Keep the isolated HOME outside this fixture's system temp directory.
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  const calls: string[] = [];
  const unexpected: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.writeHead(404).end();
        return;
      }
      assert.ok(!req.headers.authorization || req.headers.authorization === "Bearer ronde-test");
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      // Codex sends automatic reviews separately from the stage conversation.
      const fields = body.text?.format?.schema?.properties;
      if (reviewDenial && fields?.risk_level && fields.outcome) {
        events(res, 0, {
          risk_level: "medium",
          user_authorization: "low",
          outcome: "deny",
          rationale: reviewDenial,
        });
        return;
      }
      const messages = body.input.filter((msg: { role: string }) => msg.role === "user");
      const request = JSON.parse(messages.at(-1).content.at(-1).text);
      // Codex also sends a user-role environment preamble. Count only
      // orchestrator requests and disallow history from a previous stage.
      const prompts = messages.filter((msg: { content: Array<{ text: string }> }) =>
        msg.content.some((part) => /^\s*\{\s*"stage"\s*:/.test(part.text)),
      );
      assert.equal(prompts.length, 1, "unexpected orchestration history");
      calls.push(request.stage);
      const index = calls.length;
      assert.equal(body.text.format.type, "json_schema");
      assert.equal(body.text.format.strict, true);
      assert.deepEqual(body.text.format.schema, request.outputSchema);
      await route({
        request,
        body,
        iteration: calls.filter((stage) => stage === request.stage).length,
        reply: (answer) => events(res, index, answer),
        tool: (name, args, namespace) =>
          events(res, index, null, {
            type: "function_call",
            id: "fc_" + index,
            call_id: "call_" + index,
            name,
            namespace,
            arguments: JSON.stringify(args),
            status: "completed",
          }),
        shell: (cmd) => {
          const names = body.tools.map((item: { name: string }) => item.name);
          assert.ok(names.includes("exec_command"));
          events(res, index, null, {
            type: "function_call",
            id: "fc_" + index,
            call_id: "call_" + index,
            name: "exec_command",
            arguments: JSON.stringify({ cmd, login: false }),
            status: "completed",
          });
        },
      });
      if (!res.writableEnded) throw Error("unhandled stage " + request.stage);
    } catch (error) {
      unexpected.push(String(error));
      if (!res.writableEnded) res.writeHead(400).end("unexpected test request");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  writeFileSync(
    join(codex, "config.toml"),
    `
model = "ronde-test"
model_provider = "offline"
check_for_update_on_startup = false
[model_providers.offline]
name = "Local fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
env_key = "RONDE_TOKEN"
[analytics]
enabled = false
`,
  );
  const proxy = "http://127.0.0.1:1";

  return {
    calls,
    unexpected,
    env: {
      // A service has no parent Codex session supplying sandbox helpers.
      PATH: process.env.PATH?.split(delimiter)
        .filter((path) => !basename(path).startsWith("codex-arg0"))
        .join(delimiter),
      HOME: home,
      TMPDIR: tmp,
      CODEX_HOME: codex,
      TERM: "dumb",
      RONDE_TOKEN: "ronde-test",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: proxy,
      NO_PROXY: "127.0.0.1",
    },
  };
}
