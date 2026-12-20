// An offline stdio MCP server for a trusted checkout. No dependencies, network,
// credentials or arbitrary file names. Run from the worker's working directory.
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline";

const tool = {
  name: "read_overview",
  description: "Read the first 8 KiB of this checkout's README.md.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

function overview() {
  const fd = openSync(
    "README.md",
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!fstatSync(fd).isFile()) throw Error("Not a regular file");
    const bytes = Buffer.alloc(8192);
    return bytes.toString("utf8", 0, readSync(fd, bytes));
  } finally {
    closeSync(fd);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "readme", version: "1.0.0" },
    });
  } else if (method === "ping") reply({});
  else if (method === "tools/list") reply({ tools: [tool] });
  else if (
    method === "tools/call" &&
    params?.name === tool.name &&
    !Object.keys(params.arguments ?? {}).length
  ) {
    try {
      reply({ content: [{ type: "text", text: overview() }] });
    } catch {
      reply({ isError: true, content: [{ type: "text", text: "README.md unavailable" }] });
    }
  } else {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unsupported request" },
      }),
    );
  }
}
