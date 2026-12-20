// A minimal JSON worker consuming a task-scoped stdio relay. The real
// upstream command, URL and credentials are never passed to this client.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function readOverview() {
  const { command, args } = JSON.parse(process.env.RONDE_MCP_CONFIG).mcpServers.guide;
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { RONDE_MCP_SESSION: process.env.RONDE_MCP_SESSION },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method, params, notify = false) => {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : ++id, method, params }) + "\n",
    );
    if (notify) return;
    const { done, value } = await lines.next();
    if (done) throw Error("示例 MCP 会话已结束");
    const result = JSON.parse(value);
    if (result.id !== id || result.error || !result.result) throw Error("示例 MCP 请求失败");
    return result.result;
  };
  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "ronde-demo", version: "1" },
    });
    await rpc("notifications/initialized", {}, true);
    const { tools } = await rpc("tools/list", {});
    if (!tools.some((t) => t.name === "read_overview")) throw Error("未提供只读示例工具");
    const reply = await rpc("tools/call", { name: "read_overview", arguments: {} });
    if (reply.isError || reply.content?.[0]?.type !== "text") throw Error("读取示例规范失败");
    return reply.content[0].text;
  } finally {
    child.stdin.end();
  }
}
