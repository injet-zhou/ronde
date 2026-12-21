import { Schema as S } from "effect";
import type { Config, AgentConfig } from "./config.ts";
import type { Task } from "./model.ts";
import { problem, messageOf } from "./errors.ts";

export const agentStage = S.Literals([
  "assess",
  "reframe",
  "sharpen",
  "implement",
  "review",
  "maintain",
  "verify",
]);
export type AgentStage = typeof agentStage.Type;
export const driver = S.Literals(["codex", "pi", "opencode", "json"]);
export const model = S.NullOr(S.String.check(S.isPattern(/^(?!-)[^\s\x00-\x1f\x7f]+$/)));
// Operator input is an identifier. It can also reach an embedded provider
// config (OpenCode small_model), so exclude paths, options and interpolation.
const taskModel = S.String.check(
  S.isPattern(/^[\p{L}\p{N}_][\p{L}\p{N}_.+:@-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}_.+:@-]*)*$/u),
);
const override = S.Struct({
  driver: S.optionalKey(driver),
  model: S.optionalKey(S.NullOr(taskModel)),
});
export const executionChange = S.Struct({
  stage: S.optionalKey(agentStage),
  // Replace just this layer. null clears the layer, {model:null} delegates to the driver.
  value: S.NullOr(override),
});
export type ExecutionChange = typeof executionChange.Type;
type Override = typeof override.Type;
export type Execution = {
  default?: Override;
  stages?: Partial<Record<AgentStage, Override>>;
};

export const sourceLabels = {
  taskStage: "任务阶段",
  taskDefault: "任务默认",
  repoStage: "仓库阶段",
  repoDefault: "仓库默认",
  driverDefault: "驱动默认",
};
type Source = keyof typeof sourceLabels;
export type AgentSnapshot = {
  driver: AgentConfig["driver"];
  model: string | null;
  sources: Record<keyof AgentConfig, Source>;
};
export type ResolvedAgent = AgentSnapshot & { command: AgentConfig["command"] };

// Defaults must be valid even when all seven stages override them.
export function validateAgentModel({ driver, model }: Partial<AgentConfig>, stage?: AgentStage) {
  if (driver === "json" && model != null)
    throw problem((stage ? stage + " · " : "") + "自定义 JSON 执行器请在仓库 command 中指定模型");
}

function resolveAgent(
  p: Config,
  stage: AgentStage,
  execution: Execution | undefined,
): ResolvedAgent {
  const base = p.agent;
  const repo = p.stageAgents?.[stage];
  let driver = base.driver;
  let model = base.model ?? null;
  const sources: AgentSnapshot["sources"] = {
    driver: "repoDefault",
    command: "repoDefault",
    model: base.model === undefined ? "driverDefault" : "repoDefault",
  };
  // Model inheritance stops at each driver transition, even when a higher
  // layer switches back. Commands can only come from trusted repo settings.
  for (const [source, layer] of [
    ["repoStage", repo],
    ["taskDefault", execution?.default],
    ["taskStage", execution?.stages?.[stage]],
  ] as const) {
    if (!layer) continue;
    if (layer.driver !== undefined) {
      if (layer.driver !== driver) {
        model = null;
        sources.model = "driverDefault";
      }
      driver = layer.driver;
      sources.driver = source;
    }
    if (layer.model !== undefined) {
      model = layer.model;
      sources.model = source;
    }
  }
  validateAgentModel({ driver, model }, stage);
  let command = base.command;
  if (repo?.command && (repo.driver ?? base.driver) === driver) {
    command = repo.command;
    sources.command = "repoStage";
  } else if (driver !== base.driver) {
    if (driver === "json") throw problem(stage + " · 仓库未为该阶段配置 JSON 执行器命令");
    command = [driver];
    sources.command = "driverDefault";
  }
  return { driver, command, model, sources };
}

export function agentFor(p: Config, t: Task, stage: AgentStage) {
  return resolveAgent(p, stage, t.execution);
}

// Only repository diagnostics and config validation have no task.
export function repositoryAgent(p: Config, stage: AgentStage): AgentConfig {
  return resolveAgent(p, stage, undefined);
}

export function snapshot({ driver, model, sources }: ResolvedAgent): AgentSnapshot {
  return { driver, model, sources };
}

export function previewAgent(p: Config, t: Task, stage: AgentStage) {
  try {
    return { stage, ...snapshot(agentFor(p, t, stage)) };
  } catch (e) {
    // A changed repository can remove an adapter. Keep history and the
    // editor available so the operator can correct the affected override.
    return { stage, error: messageOf(e) };
  }
}

export function previewAgents(p: Config, t: Task) {
  return agentStage.literals.map((stage) => previewAgent(p, t, stage));
}

export function canConfigureAgent(t: Task) {
  return (
    !t.pending &&
    !t.proposal &&
    ![t.status, t.hold?.status].some((s) => s === "ready" || s === "pending" || s === "done")
  );
}

export function setExecution(p: Config, t: Task, { stage, value }: ExecutionChange) {
  if (!canConfigureAgent(t))
    throw problem("执行记录待核对、等待规则审批、等待 CI、待合并或已合并时不能修改执行配置");
  if (value && value.driver === undefined && value.model === undefined)
    throw problem("请指定执行器或模型，或清除该层配置");
  if (value) validateAgentModel(value, stage);
  const next = { ...t.execution };
  if (stage) {
    const stages = { ...next.stages };
    if (value) stages[stage] = value;
    else delete stages[stage];
    if (Object.keys(stages).length) next.stages = stages;
    else delete next.stages;
  } else if (value) next.default = value;
  else delete next.default;
  const candidate = { ...t, execution: next };
  // A removed repo adapter may break multiple stages. Keep individual
  // stages editable so they can be repaired one at a time.
  for (const step of stage ? [stage] : agentStage.literals) agentFor(p, candidate, step);
  if (next.default || next.stages) t.execution = next;
  else delete t.execution;
}

export function changeText({ stage, value }: ExecutionChange) {
  const setting = value
    ? [value.driver, value.model === null ? "驱动默认模型" : value.model]
        .filter(Boolean)
        .join(" · ")
    : "清除覆盖";
  return "执行配置 · " + (stage ?? "任务默认") + " · " + setting;
}
