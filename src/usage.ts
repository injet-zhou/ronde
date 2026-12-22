import { open } from "node:fs/promises";
import { join } from "node:path";
import type { AgentConfig } from "./config.ts";
import { problem } from "./errors.ts";
import { readText } from "./files.ts";
import type { Task } from "./model.ts";

export function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sum(...values: unknown[]) {
  return values.every(count) ? values.reduce((a, b) => a + b, 0) : undefined;
}

// Keep scanning after a malformed line. We can still account for the other
// turns, but an incomplete stream cannot certify an assistant's final answer.
async function* events(path: string) {
  const stream = await open(path, "r");
  try {
    for await (const line of stream.readLines({ autoClose: false })) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        yield typeof event?.type === "string" ? event : undefined;
      } catch {
        yield undefined;
      }
    }
  } finally {
    await stream.close();
  }
}

// Codex writes its final answer to a separate file. Damaged usage telemetry
// is accounted for independently of the answer.
export async function codexUsage(path: string) {
  let tokens = 0;
  let reported = false;
  let partial = false;
  try {
    for await (const event of events(path)) {
      if (!event || event.type === "turn.failed") partial = true;
      if (event?.type !== "turn.completed") continue;
      const { input_tokens: input, output_tokens: output } = event.usage ?? {};
      const total = sum(tokens, input, output);
      if (!count(total)) partial = true;
      else {
        tokens = total;
        reported = true;
      }
    }
  } catch {
    partial = true;
  }
  return { tokens, complete: reported && !partial };
}

async function streamSession(file: string, driver: "pi" | "opencode") {
  let tokens = 0;
  let reported = false;
  let partial = false;
  let error: string | undefined;
  let answer = "";
  let bytes = 0;
  let finished = false;
  let stopped = false;
  let sessionID: string | undefined;
  let messageID: string | undefined;
  let inStep = false;
  const add = (total: unknown) => {
    if (!count(total) || !count(tokens + total)) partial = true;
    else {
      tokens += total;
      reported = true;
    }
  };
  function reset() {
    answer = "";
    bytes = 0;
    finished = false;
    stopped = false;
  }
  function append(text: unknown) {
    if (typeof text !== "string") {
      error = "Agent 事件流文本格式异常";
      return;
    }
    bytes += Buffer.byteLength(text);
    if (bytes > 8 * 1024 * 1024) error = "Agent 答复超过 8 MiB";
    else answer += text;
  }

  try {
    for await (const event of events(file)) {
      if (!event) {
        error = "Agent 事件流格式异常";
        continue;
      }
      if (event.type === "error") error = "Agent 会话失败或中断";
      if (driver === "opencode") {
        const part = event.part;
        for (const id of [event.sessionID, part?.sessionID]) {
          if (id === undefined) continue;
          sessionID ??= id;
          if (typeof id !== "string" || sessionID !== id) error = "OpenCode 返回了多个会话";
        }
        if (event.type === "step_start") {
          if (inStep) error = "OpenCode 步骤未结束";
          reset();
          inStep = true;
          messageID = part?.messageID;
        }
        if (event.type === "text" || event.type === "step_finish" || event.type === "tool_use") {
          messageID ??= part?.messageID;
          if (!inStep || (part?.messageID !== undefined && part.messageID !== messageID))
            error = "OpenCode 消息与步骤不匹配";
        }
        if (event.type === "text") append(part?.text);
        if (event.type === "step_finish") {
          const u = part?.tokens;
          add(
            u?.total ??
              sum(
                u?.input,
                u?.output,
                u?.reasoning ?? 0,
                u?.cache?.read ?? 0,
                u?.cache?.write ?? 0,
              ),
          );
          finished = part?.reason === "stop";
          inStep = false;
        }
        continue;
      }

      // Pi repeats each message in multiple events. Charge message_end once
      // and accept only its final assistant text after a matching agent_end.
      if (event.type === "session") {
        if (sessionID !== undefined || reported || stopped || typeof event.id !== "string")
          error = "Pi 会话标识异常或返回了多个会话";
        sessionID = event.id;
        continue;
      }
      if (["agent_start", "turn_start", "message_start"].includes(event.type)) reset();
      const message = event.message;
      if (event.type === "message_end" && message?.role === "assistant") {
        reset();
        const u = message.usage;
        add(u?.totalTokens ?? sum(u?.input, u?.output, u?.cacheRead ?? 0, u?.cacheWrite ?? 0));
        stopped = message.stopReason === "stop";
        if (["error", "aborted"].includes(message.stopReason)) partial = true;
        if (!stopped) continue;
        if (!Array.isArray(message.content)) error = "Pi 消息格式异常";
        else for (const part of message.content) if (part?.type === "text") append(part.text);
      }
      if (event.type === "agent_end") {
        if (event.willRetry) reset();
        else finished = stopped;
      }
      if (event.type === "agent_settled" && event.aborted) error = "Pi 会话中断";
    }
  } catch {
    error = "无法读取 Agent 事件流";
  }
  if (!finished || !answer.trim()) error ??= "未收到 Agent 完整的最终答复";
  return {
    tokens,
    complete: reported && !partial && !error,
    read: (): unknown => {
      if (error) throw problem(error);
      return JSON.parse(answer);
    },
  };
}

function jsonSession(file: string) {
  try {
    const output: unknown = JSON.parse(readText(file));
    const envelope = output && typeof output === "object" ? output : undefined;
    const usage = envelope && "tokens" in envelope ? envelope.tokens : undefined;
    return {
      tokens: count(usage) ? usage : 0,
      complete: count(usage),
      read: () => (envelope && "result" in envelope ? envelope.result : undefined),
    };
  } catch (error) {
    return {
      tokens: 0,
      complete: false,
      read: () => {
        throw error;
      },
    };
  }
}

// Consume telemetry exactly once, even for failed or stale jobs. Only the
// controller handling a current, successful job calls read() on its answer.
export async function recordUsage(
  t: Pick<Task, "tokens" | "unknownUsage">,
  dir: string,
  driver: AgentConfig["driver"],
  exit: { code: number | null; error: string },
) {
  const log = join(dir, "stdout.log");
  const file = driver === "codex" ? join(dir, "answer.json") : log;
  const session =
    driver === "json"
      ? jsonSession(file)
      : driver === "codex"
        ? { ...(await codexUsage(log)), read: (): unknown => JSON.parse(readText(file)) }
        : await streamSession(file, driver);
  const validTotal = count(t.tokens + session.tokens);
  if (validTotal) t.tokens += session.tokens;
  if (!validTotal || !session.complete || exit.code !== 0 || exit.error) t.unknownUsage++;
  return { file, read: session.read };
}
