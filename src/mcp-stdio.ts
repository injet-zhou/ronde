// This process holds no server definitions or credentials. Each private
// socket is scoped to one server and the lifetime of one supervisor.
import { connect } from "node:net";

const socket = connect(process.argv[2]!);
// A socket path alone does not authorize another task, even under the
// same local account. This ephemeral capability dies with the supervisor.
socket.write(
  JSON.stringify({
    jsonrpc: "2.0",
    method: "ronde/connect",
    token: process.env.RONDE_MCP_SESSION,
  }) + "\n",
);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => process.stdin.destroy());
socket.on("error", () => {
  process.exitCode = 1;
});
process.stdout.on("error", () => socket.destroy());
