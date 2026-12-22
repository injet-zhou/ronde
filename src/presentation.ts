import { ciTitle, ciUrl } from "./ci.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { pullLabel } from "./hosting.ts";
import type { Project } from "./config.ts";
import type { metrics } from "./metrics.ts";
import {
  verificationSkipText,
  type SyncHealth,
  type Task,
  type TaskView as View,
} from "./model.ts";
import { requirements, type Brief } from "./protocol.ts";
import {
  agentStage,
  previewAgent,
  previewAgents,
  sourceLabels,
  type AgentSnapshot,
} from "./execution.ts";
import { mcpRunText, mcpText } from "./mcp-policy.ts";

export const statuses = {
  queued: "待处理",
  waiting: "等待依赖",
  paused: "已暂停",
  pending: "等待 CI",
  incomplete: "验证不完整",
  manual: "转人工",
  decision: "等待确认",
  ready: "待人工合并",
  done: "已合并",
} satisfies Record<Task["status"], string>;
export const stages = {
  assess: "理解需求",
  reframe: "定位问题",
  sharpen: "细化方案",
  implement: "实现",
  check: "仓库检查",
  publish: "发布草稿",
  review: "独立审查",
  maintain: "维护规则",
  verify: "独立验收",
  gate: "合并核对",
} satisfies Record<Task["phase"], string>;

export function safe(input: string) {
  return stripVTControlCharacters(input).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
}
export const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
export const customConfig = (p: Project) => p.configPath !== join(p.data, "config.json");
export function cliCommand() {
  const cli = fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url),
  );
  return "node " + quote(cli);
}
export function localCommand(p: Project, short = false) {
  const start = short ? "ronde" : cliCommand() + " -C " + quote(p.root);
  return start + (customConfig(p) ? " --config " + quote(p.configPath) : "");
}

function list(values: readonly string[]) {
  return values.length ? values.join("、") : "—";
}
export function dependencyActions(t: View) {
  if (t.running || t.recordedStatus || t.pending || t.status === "done" || t.proposal) return [];
  const option = (id: number, remove: boolean) => ({
    label: (remove ? "撤回人工依赖 #" : "确认依赖 #") + id,
    command:
      "ronde depend " +
      t.issue.number +
      " " +
      id +
      (remove ? " --remove" : "") +
      (t.version ? " --version " + t.version : ""),
  });
  return [
    ...(t.spec?.suggestedDependencies ?? [])
      .filter((n) => n !== t.issue.number && !t.dependencies.includes(n))
      .map((n) => option(n, false)),
    ...t.confirmed.map((n) => option(n, true)),
  ];
}
export const recoveryHelp = {
  detached:
    "原调度器已退出，上次启动的进程仍在运行。请等它结束，再执行 ronde run 或等待下一次轮询。",
  receipt: "退出记录待核对。下次运行会检查提交、输入和输出，再决定能否采用上次的结果。",
  unconfirmed:
    "尚未找到退出记录。请保留工作目录和日志。下次运行会先核对命令是否已启动，无法确认结果时会暂停。",
} satisfies Record<NonNullable<View["recovery"]>, string>;

function next(t: View) {
  if (t.running) return t.recovery ? [recoveryHelp[t.recovery]] : [];
  const n = t.issue.number;
  if (t.status === "decision") {
    const actions = [];
    if (t.spec?.questions.length)
      actions.push(
        "ronde answer " +
          n +
          (t.spec.questions.length > 1 ? " --question 1" : "") +
          " '答复' --version " +
          t.version,
      );
    if (t.spec?.design?.directions.length && !t.spec.choice)
      actions.push(
        ...t.spec.design.directions.map(
          (d, i) =>
            "ronde choose " + n + " " + (i + 1) + " --version " + t.version + "  ·  " + d.label,
        ),
        "ronde revise " + n + " '调整意见' --version " + t.version,
      );
    return actions;
  }
  if (t.status === "incomplete" || t.status === "manual")
    return [
      (t.status === "manual" ? "人工修复后" : "补齐后") +
        "运行 ronde retry " +
        n +
        "，再执行 ronde run",
    ];
  if (t.recovery)
    return [recoveryHelp[t.recovery], ...(t.status === "queued" ? ["ronde run"] : [])];
  return [];
}
// Keep terminal triage and the first two groups of the report in sync.
export function needsAttention(t: View) {
  return (
    !t.running &&
    (t.status === "decision" ||
      t.status === "incomplete" ||
      t.status === "manual" ||
      t.status === "ready" ||
      !!t.recordedStatus ||
      !!t.hold?.problem)
  );
}
export function stateLabel(t: View) {
  if (t.running) return t.recovery === "detached" ? "后台运行" : "运行中";
  if (t.status === "queued" && t.recovery) return t.recovery === "receipt" ? "待核对" : "待恢复";
  if (t.status === "waiting" && t.hold?.problem === "dependency") return "依赖异常";
  if (t.status === "paused" || t.status === "waiting") {
    if (t.hold?.problem === "issue") return "核对 Issue";
    if (t.hold?.problem === "pull") return "核对合并请求";
  }
  return statuses[t.status];
}

function title(t: View) {
  const status = stateLabel(t);
  const stage =
    t.status === "decision"
      ? t.proposal
        ? "核对验证规则"
        : t.spec?.questions.length
          ? "确认需求"
          : "选择页面方向"
      : ["waiting", "paused", "ready", "done", "pending"].includes(t.status)
        ? ""
        : stages[t.phase];
  return (
    "#" +
    t.issue.number +
    "  " +
    status +
    (stage ? " · " + stage : "") +
    (t.pending?.checkName ? " · " + t.pending.checkName : "") +
    (t.version ? " · v" + t.version : "") +
    "  " +
    safe(t.issue.title).replace(/\s+/g, " ")
  );
}

export function syncWarning(health: SyncHealth) {
  if (!health.failedSince) return "";
  const last = health.lastSuccessAt
    ? "上次成功同步于 " + new Date(health.lastSuccessAt).toLocaleString("zh-CN", { hour12: false })
    : "尚未成功同步";
  return "远端同步未完成 · " + last + "。当前显示本地记录，请在合并前重新同步并核对远端状态。";
}

export function overview(
  project: Project,
  tasks: View[],
  health: SyncHealth,
  options: { active?: boolean; attention?: boolean } = {},
) {
  const lines = [
    "Ronde  " +
      project.repo +
      " → " +
      project.base +
      "   " +
      tasks.length +
      " 项  ·  并发上限 " +
      project.maxWorkers,
  ];
  if (health.failedSince) lines.push(syncWarning(health));
  if (!tasks.length)
    lines.push(
      options.attention
        ? "没有需要人工处理或合并的任务。"
        : options.active
          ? "没有未完成任务。"
          : "尚无任务。为 Issue 添加 " + project.label + " 标签后运行 ronde sync。",
    );
  for (const t of tasks) {
    lines.push("", title(t));
    if (t.execution) {
      const active = t.agentRuns?.find((run) => run.dir === t.pending?.dir)?.agent;
      const stage = agentStage.literals.find((s) => s === t.phase);
      const agent = active ?? (stage && previewAgent(project, t, stage));
      lines.push(
        "    任务执行配置 · " +
          (agent
            ? "error" in agent
              ? agent.error
              : [agent.driver, agent.model ?? "驱动默认"].join(" · ")
            : "详见 ronde show " + t.issue.number),
      );
    }
    if (t.pull)
      lines.push(
        "    " +
          (t.pull.draft ? "草稿 " : "") +
          pullLabel(project, t.pull.number) +
          "  " +
          t.pull.url,
      );
    if (t.mergeWarning) lines.push("    " + t.mergeWarning);
    if (t.message && t.status !== "done" && t.status !== "ready") {
      const note =
        t.message.length > 1200
          ? t.message.slice(0, 1150) + "… 详见 ronde show " + t.issue.number
          : t.message;
      lines.push(...note.split("\n").map((line) => "    " + line));
    }
    lines.push(...next(t).map((line) => "    " + line));
  }
  return safe(lines.join("\n"));
}

export function briefText(spec: Brief) {
  const lines = [
    "任务说明 v" + spec.version + "  ·  #" + spec.issue.number,
    "",
    spec.goal,
    "范围    " + list(spec.scope),
    "不做    " + list(spec.nonGoals),
    "依据    " + list(spec.sources),
    ...(spec.sourceHead ? ["取自    " + spec.sourceHead] : []),
    "依赖    " + list(spec.dependencies.map((n) => "#" + n)),
    "建议    " + list(spec.suggestedDependencies.map((n) => "#" + n + "（未确认）")),
  ];
  if (spec.problem) lines.push("问题    " + spec.problem.problem, ...spec.problem.observations);
  if (spec.design) {
    lines.push(
      "现状    " + spec.design.currentPath,
      "改法    " + spec.design.proposal,
      "对比    " + spec.design.comparison,
    );
    if (spec.choice) lines.push("已选    " + spec.choice.label);
    else
      lines.push(
        ...spec.design.directions.map((d, i) => i + 1 + ". " + d.label + " · " + d.rationale),
      );
  }
  if (spec.questions.length)
    lines.push("待确认", ...spec.questions.map((q, i) => i + 1 + ". " + q));
  if (spec.issue.body !== spec.original.body || spec.issue.title !== spec.original.title)
    lines.push("", "当前 Issue", spec.issue.title, spec.issue.body);
  lines.push("", "验收与取证");
  for (const r of requirements(spec)) lines.push(r.id + "  " + r.criterion, "    " + r.method);
  return safe(lines.join("\n"));
}

function agentText({ driver, model, sources }: AgentSnapshot) {
  return (
    driver +
    "（" +
    sourceLabels[sources.driver] +
    "） · 命令来自" +
    sourceLabels[sources.command] +
    " · 模型 " +
    (model ?? "由驱动选择") +
    "（" +
    sourceLabels[sources.model] +
    "）"
  );
}

export function executionText(p: Project, t: Task) {
  return [
    "当前执行配置 · 修订 " + t.revision,
    ...previewAgents(p, t).map(
      (a) => stages[a.stage] + " (" + a.stage + ")  " + ("error" in a ? a.error : agentText(a)),
    ),
    "派发历史",
    ...(t.agentRuns?.map(
      ({ stage, version, repair, agent, dir }) =>
        stages[stage] +
        " · v" +
        version +
        (repair ? " · 修复 " + repair : "") +
        "  " +
        agentText(agent) +
        "\n    " +
        dir,
    ) ?? ["暂无留存的执行配置"]),
  ].join("\n");
}

export function detail(t: View, health: SyncHealth, p: Project) {
  const lines = [
    ...(health.failedSince ? [syncWarning(health)] : []),
    title(t),
    ...(t.message && t.message !== statuses[t.status] ? [t.message] : []),
    ...next(t),
    "",
    "分支    " + t.branch,
    "目录    " + t.worktree,
    "基线    " + (t.base ?? "—"),
    "HEAD    " + (t.head ?? "—"),
    "修复    " + t.repairs + " 轮",
    mcpText(t.mcp),
    ...(t.mcpRuns ?? []).map((run) => "MCP 会话  " + mcpRunText(run)),
    "Token   " + t.tokens + (t.unknownUsage ? "（另有 " + t.unknownUsage + " 次用量未知）" : ""),
    "创建    " + t.createdAt,
    "更新    " + t.updatedAt,
  ];
  if (t.pull) lines.push(pullLabel(p) + "      " + t.pull.url);
  if (t.pull && t.pull.head !== t.head) lines.push(pullLabel(p) + " HEAD " + t.pull.head);
  if (t.trial) {
    const trial = t.trial;
    lines.push(
      "试运行  人工 " +
        (trial.humanMinutes ?? "—") +
        " 分钟 · 对照 " +
        (trial.baselineMinutes ?? "—") +
        " 分钟 · 回归 " +
        { yes: "有", no: "无", unknown: "未观察" }[trial.regression ?? "unknown"],
    );
    if (trial.note) lines.push("备注    " + trial.note);
  }
  if (t.pending) {
    if (t.pending.dispatchedAt) lines.push("派发    " + t.pending.dispatchedAt);
    if (t.pending.timeoutSeconds) lines.push("时限    " + t.pending.timeoutSeconds + " 秒");
    lines.push("执行    " + t.pending.dir);
  }
  lines.push("", executionText(p, t));
  if (t.spec) lines.push("", briefText(t.spec));
  else lines.push("", "原始 Issue", t.original.title, t.original.body);
  for (const action of dependencyActions(t))
    lines.push("", action.label + "（可选）", action.command);
  if (t.worker) lines.push("", "实现", t.worker.summary, t.worker.dir);
  if (t.status === "queued" && t.worker?.blocked)
    lines.push("继续已核对的工作目录", ...t.worker.blocked.gaps);
  if (t.checks?.items.length) {
    lines.push("", "仓库检查");
    for (const item of t.checks.items)
      lines.push(item.status + "  " + item.command.join(" "), "    " + item.dir);
  }
  for (const [name, report] of [
    ["独立审查", t.review],
    ["独立验收", t.verification],
  ] as const) {
    if (!report) continue;
    if (report.status === "skipped") {
      lines.push("", verificationSkipText);
      continue;
    }
    lines.push("", name + " · " + report.status, report.summary, report.dir);
    if ("probes" in report)
      for (const probe of report.probes)
        lines.push(
          "核查    " + probe.steps,
          "    预期 " + probe.expected,
          "    实际 " + probe.actual,
        );
    for (const f of report.findings)
      lines.push(f.steps, "    预期 " + f.expected, "    实际 " + f.actual);
    for (const gap of report.gaps) lines.push("缺口    " + gap);
    for (const risk of report.risks) lines.push("未证实  " + risk);
  }
  if (t.verification && t.verification.status !== "skipped")
    for (const item of t.verification.items)
      lines.push(item.id + "  " + item.method + " → " + item.observed, "    " + item.evidence);
  const rules = t.proposal ?? t.maintenance;
  if (rules)
    lines.push(
      "",
      "验证规则",
      rules.summary,
      ...(rules.approvalReasons ?? []).map(
        (reason) => (rules.approvedAt ? "已确认" : "需核对") + " · " + reason,
      ),
      rules.patch,
      ...rules.changes.map((c) => c.path + "  " + list(c.requirementIds) + " · " + c.description),
    );
  if (t.ci?.items.length)
    lines.push(
      "",
      ciTitle(t.ci.items),
      ...t.ci.items.map((c) =>
        [c.name, c.state, c.description, ciUrl(c.link, t.pull)].filter(Boolean).join("  "),
      ),
    );
  if (t.feedback) lines.push("", "待修复", t.feedback.summary);
  if (t.feedback?.gaps?.length) lines.push("", "下次审查需复核", ...t.feedback.gaps);
  return safe(lines.join("\n"));
}

export function savingsText(minutes: number | null, percent?: number | null) {
  if (minutes === null) return "暂无可比耗时";
  if (minutes === 0) return "人工耗时持平";
  return (
    (minutes < 0 ? "多用 " : "节省 ") +
    Math.abs(minutes) +
    " 分钟" +
    (percent != null ? "（" + Math.abs(percent) + "%）" : "")
  );
}

export function usageText(value: { knownTokens: number; missingUsage: number }) {
  const count = value.knownTokens.toLocaleString("zh-CN");
  return value.missingUsage ? "已知 " + count + "，另有 " + value.missingUsage + " 次未知" : count;
}

export function distributionText(data: NonNullable<ReturnType<typeof metrics>["distribution"]>) {
  return (
    "节省 " +
    data.faster +
    " 项 · 持平 " +
    data.unchanged +
    " 项 · 多用 " +
    data.slower +
    " 项 · 每项用时变化中位数 · " +
    savingsText(data.medianSavedMinutes)
  );
}

export function trialText(report: ReturnType<typeof metrics>) {
  const lines = [
    "已合并 " +
      report.merged +
      " 项 · " +
      report.paired +
      " 项有对照 · " +
      savingsText(report.savedMinutes, report.comparison?.savedPercent) +
      " · 回归 " +
      report.regressions +
      "/" +
      report.observed +
      " 项已观察任务",
  ];
  if (report.comparison)
    lines.push(
      "配对样本 · 人工 " +
        report.comparison.humanMinutes +
        " 分钟 · 对照 " +
        report.comparison.baselineMinutes +
        " 分钟",
    );
  if (report.distribution) lines.push(distributionText(report.distribution));
  if (report.merged) lines.push("全部已合并任务 · Token " + usageText(report.usage));
  for (const t of report.tasks) {
    lines.push(
      "",
      "#" + t.number + "  " + t.title,
      "人工 " +
        (t.humanMinutes ?? "—") +
        " 分钟 · 对照 " +
        (t.baselineMinutes ?? "—") +
        " 分钟 · 总耗时 " +
        (t.elapsedMinutes ?? "—") +
        " 分钟 · Token " +
        usageText(t) +
        " · 回归 " +
        { yes: "有", no: "无", unknown: "未观察" }[t.regression],
    );
    if (t.mergeWarning) lines.push(t.mergeWarning);
    if (t.note) lines.push(t.note);
  }
  return safe(lines.join("\n"));
}
