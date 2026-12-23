import type { Project } from "./config.ts";
import type { Problem } from "./errors.ts";
import { repairStrategy } from "./repair-strategy.ts";
import { digest } from "./files.ts";
import { current, type Task } from "./model.ts";

export type Fault = "unknown" | NonNullable<Problem["fault"]>;
export type Incident =
  | Fault
  | "defect"
  | "approval"
  | "product"
  | "dependency"
  | "hold"
  | "stopped"
  | "interrupted"
  | "resume"
  | "stalled"
  | "conflict";
export type Action =
  | "wait"
  | "handoff"
  | "resume"
  | "retry-read"
  | "retry-report"
  | "prepare"
  | "reconcile"
  | "isolate"
  | "repair"
  | "focus"
  | "split"
  | "inspect";
export type Decision = {
  evidence: string[];
  judgment: string;
  action: Action;
  expected: string;
  verify: string;
  stop: string;
};
export type Coordination = {
  id: string;
  number: number;
  trigger: number;
  at: string;
  kind: Incident;
  signature: string;
  input: string;
  binding: ReturnType<typeof decisionBinding>;
  decision: Decision;
  status:
    | "observed"
    | "waiting"
    | "pending"
    | "diagnosing"
    | "scheduled"
    | "running"
    | "verified"
    | "failed"
    | "handoff"
    | "stale";
  nextAt?: string;
  clearedAt?: string;
  probe?: "missing" | "mismatch" | "consistent";
  diagnostic?: { owner: number; stamp: string; startedAt: string; finishedAt?: string };
  dispatch?: { id: string; revision: number; at: string; event?: number };
  receipt?: {
    event: number;
    at: string;
    revision: number;
    outcome: string;
    elapsedMs: number;
    tokens: number;
    unknown: number;
  };
  usage: { tokens: number; unknown: number };
  reason?: string;
  retest?: {
    head: string;
    name: string;
    status: string;
    run: string;
    evidence: Record<string, string>;
  };
};

// Separate defect identity from the inputs of the attempted correction.
// Neither the commit id nor the agent's free-form summary identifies a bug.
function normalized(s: string) {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,64}\b/g, "#")
    .replace(/\s+/gu, " ")
    .trim();
}

// Extract stable test names where runners identify individual failed cases.
// Never execute or expose log text. Unstructured output falls back to the suite.
function failedCases(output: string) {
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(?:not ok\s+\d+\s*-\s*|[✖×]\s+|--- FAIL:\s+|FAILED\s+)(.+)$/iu.exec(line);
    if (match)
      names.add(
        normalized(match[1]!.replace(/\s+\([\d.]+\s*(?:ms|s)\)\s*$/i, "").split(" - ")[0]!),
      );
  }
  return [...names].sort();
}

export function repairInput(t: Task) {
  return digest([t.version, t.policy, t.base, t.contentTree, t.execution, t.checkoutId, t.mcp]);
}

export function failureSignature(t: Task, kind: Incident) {
  const f = t.feedback;
  if (kind !== "defect" || !f) {
    // Only a digest of the first error class is retained. Strip per-run
    // directories and IDs so one failed executable groups across checkouts.
    const component =
      kind === "setup" ? t.checks?.items.find((c) => c.status === "incomplete")?.name : undefined;
    const cause =
      kind === "unknown" || (kind === "setup" && !component)
        ? normalized(t.message.split("\n", 1)[0] ?? "")
            .replace(/(?:^|\s)\/\S+/g, " <path>")
            .replace(/#\d+\b/g, "#")
        : undefined;
    return digest([kind, t.phase, t.hold?.problem, component, cause]);
  }
  const cases = f.checks?.map((c) => [c.name, c.code, failedCases(c.output)]) ??
    f.findings?.map((r) => [normalized(r.steps), normalized(r.expected), normalized(r.actual)]) ?? [
      f.stage === "ci"
        ? t.ci?.items.filter((i) => i.bucket === "fail").map((i) => i.name)
        : f.stage,
    ];
  return digest([f.stage, f.requirementIds?.slice().sort(), cases.sort()]);
}

export function decisionBinding(p: Project, t: Task) {
  return {
    revision: t.revision,
    version: t.version,
    base: t.base ?? null,
    head: t.head ?? null,
    phase: t.phase,
    status: t.status,
    intent: t.intent?.mode ?? null,
    policy: digest([
      p.policyKey,
      p.coordinator,
      p.maxRepairs,
      t.policy,
      t.execution,
      t.mcp,
      t.intent,
    ]),
    pending: t.pending?.key ?? null,
    repairs: t.repairs,
    tokens: t.tokens,
    unknownUsage: t.unknownUsage,
  };
}

export function incident(t: Task, fault?: Fault): Incident | undefined {
  if (t.integrityFault || fault === "integrity") return "integrity";
  if (t.intent?.mode === "paused" || t.intent?.mode === "terminated") return "stopped";
  if (t.status === "decision") return t.proposal?.approval ? "approval" : "product";
  if (t.status === "waiting") return "dependency";
  if (t.status === "paused") return "hold";
  if (t.status === "incomplete") return fault ?? "unknown";
  if (t.feedback && !t.pending && (t.phase === "implement" || t.status === "manual"))
    return "defect";
  if (t.status === "manual") return "hold";
  return undefined;
}

export function suggest(kind: Incident, trigger: number, t: Task): Decision {
  const evidence = ["events/" + trigger];
  const run = t.agentRuns?.at(-1);
  if (run) evidence.push("agent/" + run.key);
  const d = (action: Action, judgment: string, expected: string, verify: string, stop: string) => ({
    action,
    judgment,
    expected,
    verify,
    stop,
    evidence,
  });
  switch (kind) {
    case "product":
      return d(
        "wait",
        "任务说明仍有产品选择",
        "用户确认未决项",
        "核对说明版本与答复",
        "不得替用户选择",
      );
    case "approval":
      return d(
        "wait",
        "受保护断言需人工核对",
        "用户批准或驳回候选",
        "核对审批标识与补丁摘要",
        "禁止自动批准",
      );
    case "dependency":
      return d("wait", "前置任务尚未就绪", "依赖合入目标分支", "同步远端依赖", "不得跳过依赖");
    case "stopped":
      return d(
        "wait",
        "持续执行已停止",
        "等待新的单项授权",
        "核对任务修订与执行意图",
        "禁止自动恢复",
      );
    case "stalled":
      return d(
        "wait",
        "步骤长时间未完成，进程仍存活",
        "等候退出回执",
        "核对租约、子进程和回执",
        "不得仅凭日志时间终止",
      );
    case "defect":
      return d(
        "repair",
        "已有可复现的反例",
        "修复并优先复测原失败项",
        "重新完成全部检查、审查及验收",
        "无进展或达到修复上限则停止",
      );
    case "read":
      return d(
        "retry-read",
        "临时读取失败",
        "退避后读取成功",
        "重新同步并验证阶段结果",
        "连续失败达到上限则转人工",
      );
    case "report-format":
      return d(
        "retry-report",
        "只读会话已正常结束，但报告不是有效 JSON",
        "以新的格式提示独立重做本阶段",
        "保留原始回执，重新校验完整报告和当前提交",
        "本阶段仅一次，仍无法解析则转人工",
      );
    case "setup":
      return d(
        "prepare",
        "仓库准备步骤失败",
        "重新运行已配置的准备步骤",
        "核对执行命令、退出码与工作区",
        "重复失败则暂停",
      );
    case "maintenance-timeout":
      return d(
        "isolate",
        "规则维护超时",
        "核对回执并隔离未确认的候选",
        "在新目录重新核对规则",
        "保留旧产物，仍须人工审批断言变更",
      );
    case "write":
    case "interrupted":
      return d(
        "reconcile",
        "写入或派发结果待确认",
        "先核对已有结果",
        "匹配输入指纹、退出回执与远端状态",
        "无法核对时不得重放",
      );
    case "resume":
      return d(
        "resume",
        "等待事项已解除",
        "继续原阶段",
        "核对最新修订和新回执",
        "授权或输入变化则取消",
      );
    default:
      return d(
        "handoff",
        kind === "budget" ? "任务预算已耗尽" : "没有足以支持自动操作的证据",
        "核对阻塞原因后由用户决定是否重试",
        "查看触发事件和对应的执行记录",
        "保持现场，停止自动派发",
      );
  }
}

// A recovered receipt may be read after expiry. A new process always uses
// the absolute deadline from the first grant, including on subsequent runs.
export function deadline(p: Project, t: Task) {
  if (!p.coordinator || p.coordinator.mode === "observe" || t.intent?.mode !== "until-ready")
    return;
  return Date.parse(t.intent.startedAt ?? t.createdAt) + (p.coordinator.maxSeconds ?? 86400) * 1000;
}

export function diagnosticDeadline(p: Project, t: Task) {
  return p.coordinator?.mode === "observe"
    ? Date.parse(t.intent?.startedAt ?? t.createdAt) + (p.coordinator.maxSeconds ?? 86400) * 1000
    : deadline(p, t);
}

export function budget(p: Project, t: Task, records: Coordination[], diagnosis = false) {
  const policy = p.coordinator;
  if (!policy) return;
  const until = diagnosticDeadline(p, t);
  if (until !== undefined && (!Number.isFinite(until) || Date.now() >= until))
    return "持续执行时间已达上限";
  const tokens = records.reduce((n, r) => n + r.usage.tokens, t.tokens);
  if (policy.maxTokens !== undefined && tokens >= policy.maxTokens) return "模型用量已达上限";
  if (policy.maxTokens !== undefined && (t.unknownUsage || records.some((r) => r.usage.unknown)))
    return "用量缺报，无法确认剩余模型预算";
  if (diagnosis && records.filter(isDiagnosis).length >= (policy.maxDiagnoses ?? 12))
    return "诊断次数已达上限";
  return undefined;
}

export function isDiagnosis(r: Coordination) {
  return ![
    "dependency",
    "hold",
    "product",
    "approval",
    "stopped",
    "stalled",
    "resume",
    "interrupted",
    "budget",
    "conflict",
  ].includes(r.kind);
}

export function compatibleDecision(r: Coordination) {
  const a = r.decision?.action;
  if (a === "handoff") return !r.dispatch && r.status !== "scheduled";
  if (r.kind === "defect") return a === "repair" || a === "focus" || a === "split";
  if (r.kind === "unknown") return a === "inspect" && !r.dispatch && r.status !== "scheduled";
  if (r.kind === "resume") return a === "resume";
  if (r.kind === "setup") return a === "prepare";
  if (r.kind === "maintenance-timeout") return a === "isolate";
  if (r.kind === "write" || r.kind === "interrupted") return a === "reconcile";
  if (r.kind === "read") return a === "retry-read";
  if (r.kind === "report-format") return a === "retry-report";
  return a === "wait" && !r.dispatch && r.status !== "scheduled";
}

// The ledger remains readable even when an individual auxiliary record
// fails validation. The dispatcher and the offline audit treat it as a fault.
export function validRecord(
  r: Coordination,
  repo: string,
  n: number,
  trigger: number,
  hash: string,
) {
  const count = (x: number) => Number.isSafeInteger(x) && x >= 0;
  return (
    !!r &&
    r.number === n &&
    r.trigger === trigger &&
    r.id === digest([repo, n, trigger]) &&
    digest(r) === hash &&
    !!r.binding &&
    count(r.binding.revision) &&
    count(r.binding.tokens) &&
    count(r.binding.unknownUsage) &&
    count(r.usage?.tokens) &&
    count(r.usage?.unknown) &&
    Number.isFinite(Date.parse(r.at)) &&
    [
      "observed",
      "waiting",
      "pending",
      "diagnosing",
      "scheduled",
      "running",
      "verified",
      "failed",
      "handoff",
      "stale",
    ].includes(r.status) &&
    typeof r.signature === "string" &&
    /^[0-9a-f]{64}$/.test(r.signature) &&
    typeof r.decision?.judgment === "string" &&
    Array.isArray(r.decision.evidence) &&
    r.decision.evidence.every((ref) => typeof ref === "string") &&
    r.decision.evidence.includes("events/" + r.trigger) &&
    !!r.dispatch === ["running", "verified", "failed"].includes(r.status) &&
    !!r.receipt === ["verified", "failed"].includes(r.status) &&
    (!r.dispatch ||
      (typeof r.dispatch.id === "string" &&
        !!r.dispatch.event &&
        r.dispatch.revision === r.binding.revision)) &&
    compatibleDecision(r)
  );
}

export function validTransition(r: Coordination, version: number, phase: string) {
  if (r.kind === "report-format")
    return (
      version === r.binding.version &&
      ((r.binding.phase === "review" && (phase === "maintain" || phase === "verify")) ||
        (r.binding.phase === "verify" && phase === "gate"))
    );
  if (version === r.binding.version) return true;
  return (
    version === r.binding.version + 1 &&
    phase === "implement" &&
    ["assess", "reframe", "sharpen"].includes(r.binding.phase) &&
    ["resume", "interrupted", "read"].includes(r.kind)
  );
}

export function route(p: Project, t: Task, r: Coordination, history: Coordination[]) {
  const policy = p.coordinator!;
  const handoff = (reason: string) => {
    r.reason = reason;
    r.status = "handoff";
    r.decision = { ...r.decision, action: "handoff", stop: reason };
  };
  if (r.decision.action === "wait") {
    r.status = "waiting";
    return;
  }
  const observe = policy.mode === "observe";
  if (!observe && t.intent?.mode !== "until-ready") return handoff("该项未授权持续执行");
  const exhausted = budget(p, t, history, isDiagnosis(r));
  if (exhausted && !(r.kind === "interrupted" && t.pending)) return handoff(exhausted);
  if (t.status === "manual" || r.kind === "budget")
    return handoff(t.repairs >= p.maxRepairs ? "修复次数已达上限" : "需人工确认");
  if (t.pending && r.kind !== "interrupted") return handoff("尚有执行记录待核对");
  if (r.kind === "unknown" && policy.agent) {
    r.status = "pending";
    return;
  }
  if (r.kind === "unknown" || r.kind === "integrity")
    return handoff("请核对最后一次执行及错误信息，确认是否可重试");
  if (r.kind === "report-format") {
    const last = t.agentRuns?.at(-1);
    if (
      policy.mode !== "adaptive" ||
      (t.phase !== "review" && t.phase !== "verify") ||
      last?.stage !== t.phase ||
      !["opencode", "pi"].includes(last.agent.driver) ||
      !current(t, last.malformed)
    )
      return handoff("未授权重做只读报告或执行证据已过期");
    if (history.some((x) => x.kind === r.kind && x.binding.phase === t.phase && x.dispatch))
      return handoff("本阶段已重做过一次报告，请人工核对执行器");
  }
  if (["setup", "maintenance-timeout", "write"].includes(r.kind) && policy.mode !== "adaptive")
    return handoff("当前试点未开放该操作");
  if (r.kind === "write" && t.phase !== "publish")
    return handoff("无法确认远端写入结果，请先核对远端");
  if (r.kind === "maintenance-timeout" && (t.proposal || !t.ruleTree))
    return handoff("无法确认原维护目录或候选状态");
  if (r.kind === "setup" && !p.checks.some((c) => c.kind === "setup"))
    return handoff("仓库没有预设准备步骤");
  if (r.kind === "defect") {
    if (t.repairs >= p.maxRepairs) return handoff("修复次数已达上限");
    const repairs = history.filter(
      (previous) =>
        previous.kind === "defect" &&
        (previous.dispatch || (observe && previous.status === "observed")) &&
        previous.binding.version === t.version,
    );
    const next = repairStrategy(repairs, r, policy.mode !== "pilot");
    if (next.action === "handoff") return handoff(next.reason);
    if (next.action !== "repair") {
      Object.assign(r.decision, next);
      r.decision.evidence.push(
        ...repairs.filter((s) => s.signature === r.signature).map((s) => "events/" + s.trigger),
      );
    }
  }
  if (["read", "write", "setup", "maintenance-timeout"].includes(r.kind)) {
    const attempts = history.filter(
      (previous) => previous.signature === r.signature && previous.dispatch,
    ).length;
    if (attempts >= (r.kind === "read" ? 3 : 1)) return handoff("当前恢复策略已耗尽");
    r.nextAt = new Date(
      Date.parse(r.at) + 1000 * Math.min(300, (policy.backoffSeconds ?? 5) * 2 ** attempts),
    ).toISOString();
  }
  r.status = "scheduled";
}
