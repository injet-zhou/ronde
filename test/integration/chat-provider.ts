import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
export const model = "deepseek-v4.1-flash";
const write = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data));

export function provider(root: string, baseURL: string, driver: string) {
  const home = join(root, "isolated-home");
  const pi = join(home, ".pi", "agent");
  const config = join(home, ".config");
  mkdirSync(pi, { recursive: true });
  mkdirSync(join(config, "opencode"), { recursive: true });
  write(join(pi, "models.json"), {
    providers: {
      ronde: {
        apiKey: "fixture",
        api: "openai-completions",
        baseUrl: baseURL,
        models: [{ id: model }],
      },
    },
  });
  write(join(config, "opencode", "opencode.json"), {
    enabled_providers: ["ronde"],
    provider: {
      ronde: {
        npm: "@ai-sdk/openai-compatible",
        name: "Ronde",
        options: { baseURL, apiKey: "fixture" },
        models: { [model]: { name: model, limit: { context: 128000, output: 8192 } } },
      },
    },
  });
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PI_CODING_AGENT_DIR: pi,
    PI_OFFLINE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
  };
  // OpenCode 2.6.6 races CREATE TABLE account_state on simultaneous first
  // use of an empty HOME. Initialize the fixture before launching both workers.
  if (driver === "opencode")
    execFileSync("opencode", ["session", "list", "--standalone", "--format", "json"], {
      cwd: root,
      env,
      stdio: "ignore",
      timeout: 10000,
    });
  return env;
}

export function respond(res: ServerResponse, answer: object, tool?: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (delta: object, finish_reason: string | null = null, usage?: object) =>
    res.write(
      "data: " +
        JSON.stringify({
          id: "chatcmpl-ronde",
          object: "chat.completion.chunk",
          model,
          created: Math.floor(Date.now() / 1000),
          choices: [{ index: 0, delta, finish_reason }],
          usage,
        }) +
        "\n\n",
    );
  send(
    tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: tool, arguments: JSON.stringify(answer) },
            },
          ],
        }
      : { role: "assistant", content: JSON.stringify(answer) },
  );
  send({}, tool ? "tool_calls" : "stop", {
    prompt_tokens: 23,
    completion_tokens: 5,
    total_tokens: 28,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 2 },
  });
  res.end("data: [DONE]\n\n");
}
