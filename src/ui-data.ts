import { forgeLinks } from "./hosting.ts";
import { join } from "node:path";
import { readSync } from "node:fs";
import { coverageReader, evidenceFolder, withLog } from "./live-coverage.ts";
import type { Project } from "./config.ts";
import {
  autonomous,
  manualDefect,
  reviewed,
  verificationSkipText,
  type TaskView,
  type RuleProposal,
  type CheckItem,
} from "./model.ts";
import { ciPassed, ciUrl } from "./ci.ts";
import { metrics } from "./metrics.ts";
import { requirements, type Brief } from "./protocol.ts";
import { checkedPatch } from "./rules.ts";
import {
  cliCommand,
  localCommand,
  needsAttention,
  recoveryHelp,
  safe,
  stages,
  stateLabel,
  statuses,
  syncWarning,
} from "./presentation.ts";
import { readLedger, type Projection } from "./store.ts";
import {
  agentStage,
  driver,
  canConfigureAgent,
  previewAgents,
  repositoryAgent,
  sourceLabels,
} from "./execution.ts";
import { disabled, mcpText, publicServer } from "./mcp-policy.ts";
import { taskDiagnostics } from "./doctor.ts";

const excerpt = (value?: string) => value && safe(value).slice(0, 600);

// A batch operator needs to know which integrations can be used. Keep the
// coordinator's reason, server descriptions and tool receipts in the detail.
function mcpSummary(grant: TaskView["mcp"]) {
  if (!grant || grant.mode === "off") return;
  const { mode, servers, decision } = grant;
  const selected = decision?.servers;
  const label =
    mode === "manual"
      ? mcpText(grant)
      : selected
        ? "MCP 自动 · " + (selected.join("、") || "关闭")
        : "MCP 待决策 · " + servers.join("、");
  return { mode, servers, selected, label };
}

// The queue is polled frequently. Keep documents, logs, file paths and
// command arguments out of this projection, even for a selected task.
function present(t: TaskView) {
  // A decision can block the next recorded executable phase.
  const deciding = t.status === "decision" && !t.proposal;
  const phase = deciding ? "assess" : t.phase;
  const gate = ["ready", "pending", "done"].includes(t.status);
  const stage = gate
    ? 5
    : {
        assess: 0,
        reframe: 0,
        sharpen: 0,
        implement: 1,
        check: 2,
        publish: 2,
        review: 3,
        maintain: reviewed(t) ? 3 : 2,
        verify: 4,
        gate: 5,
      }[phase];
  const state = t.running
    ? "running"
    : needsAttention(t)
      ? "attention"
      : t.status === "done"
        ? "done"
        : "waiting";
  return {
    id: Number(t.issue.number),
    title: excerpt(t.issue.title),
    state,
    status: t.status,
    intent: t.intent?.mode,
    label: stateLabel(t),
    stage,
    phase: deciding
      ? t.spec?.questions.length
        ? "确认需求"
        : "选择方案"
      : t.status === "decision"
        ? "核对规则"
        : stages[phase],
    step: phase,
    tokens: Number(t.tokens),
    missing: t.unknownUsage,
    start: t.createdAt,
    end: t.mergedAt ?? t.updatedAt,
    updated: t.updatedAt,
    dependencies: t.dependencies,
    revision: t.revision,
    version: t.version,
    pull: t.pull?.number,
    mcp: mcpSummary(t.mcp),
    running: t.running,
    recovery: t.recovery,
    dispatched: t.running ? t.pending?.dispatchedAt : undefined,
    repairs: t.repairs,
    warning: !!t.mergeWarning,
    verificationSkipped: t.verification?.status === "skipped",
    passed: [
      !!t.spec &&
        !t.spec.questions.length &&
        (!t.spec.design?.directions.length || !!t.spec.choice),
      !!t.worker && (t.head !== t.base || !!t.ruleRequest),
      t.checks?.status === "passed",
      t.review?.status === "passed",
      t.verification?.status === "passed",
      t.status === "done",
    ],
  };
}

export function queueReader(project: Project) {
  const projectTask = (t: TaskView) => ({ row: present(t), progress: coverageReader(project, t) });
  let previous: Projection<ReturnType<typeof projectTask>> | undefined;
  let readers: NonNullable<ReturnType<typeof coverageReader>>[] = [];
  let tasks: ReturnType<typeof present>[] = [];
  let generation = 0;
  return () => {
    const data = readLedger(project, (db) => db?.projectQueue(projectTask, previous));
    const health = data?.health ?? { lastSuccessAt: null, failedSince: null };
    const queue = data?.queue;
    if (previous !== queue) {
      previous = queue;
      generation++;
      const entries = queue ? [...queue.entries.values()] : [];
      readers = entries.flatMap(({ value }) => (value.progress ? [value.progress] : []));
      tasks = queue
        ? entries
            .map((entry) => entry.value.row)
            .sort((a, b) => Number(a.state === "done") - Number(b.state === "done") || b.id - a.id)
        : [];
    }
    return {
      demo: false,
      repo: project.repo,
      base: project.base,
      warning: syncWarning(health),
      health,
      tasks,
      coverage: readers.map((read) => read()).filter(Boolean),
      generation,
    };
  };
}

export function configuration(p: Project) {
  return {
    coordinator: p.coordinator?.mode,
    autonomous: autonomous(p),
    root: p.root,
    config: p.configPath,
    command: localCommand(p),
    cli: cliCommand(),
    repo: p.repo,
    base: p.base,
    label: p.label,
    forge: p.forge,
    gitlabSshHost: p.gitlabSshHost,
    links: forgeLinks(p),
    driver: p.agent.driver,
    mcp: (p.mcp?.servers ?? []).map((server) => ({
      ...publicServer(server),
      allowAuto: !!server.allowAuto,
    })),
    model: p.agent.model,
    drivers: driver.literals,
    agentStages: agentStage.literals,
    sourceLabels,
    stageAgents: agentStage.literals
      .filter((stage) => p.stageAgents?.[stage])
      .map((stage) => {
        const { driver, model } = repositoryAgent(p, stage);
        return { stage, driver, model };
      }),
    maxWorkers: p.maxWorkers,
    maxRepairs: p.maxRepairs,
    pollSeconds: p.pollSeconds,
    timeoutSeconds: p.timeoutSeconds,
    stageTimeoutSeconds: p.stageTimeoutSeconds,
    checks: p.checks.map((c) => c.name),
    remoteChecks: p.remoteChecks,
    verify: p.verifySkill,
    featureMap: p.featureMap,
    requiredContexts: p.requiredContexts,
    stages,
    statuses,
  };
}

function brief(s: Brief) {
  // No inline SVG in the application DOM. Use the same isolated image
  // context as the static report, including historical versions.
  return {
    version: s.version,
    goal: s.goal,
    scope: s.scope,
    nonGoals: s.nonGoals,
    original: s.original,
    issue: s.issue,
    sources: s.sources,
    base: s.base,
    sourceHead: s.sourceHead,
    problem: s.problem,
    choice: s.choice,
    answers: s.answers,
    questions: s.questions,
    dependencies: s.dependencies,
    suggested: s.suggestedDependencies,
    design: s.design && {
      page: s.design.page,
      proposal: s.design.proposal,
      comparison: s.design.comparison,
      currentPath: s.design.currentPath,
      directions: s.design.directions.map((d) => ({
        label: d.label,
        rationale: d.rationale,
        image: Buffer.from(d.svg).toString("base64"),
      })),
    },
    requirements: requirements(s),
  };
}

export function readVersion(p: Project, id: number, version: number) {
  return readLedger(p, (db) => {
    if (!db) return;
    return brief(db.brief(id, version));
  });
}

function rule(r: RuleProposal) {
  return {
    afterReview: r.afterReview,
    summary: r.summary,
    changes: r.changes,
    reasons: r.approvalReasons,
    approvedAt: r.approvedAt,
    candidate: r.candidate,
    dir: r.dir,
    head: r.head,
    base: r.base,
    version: r.version,
  };
}

function maintenanceContext(p: Project, t: TaskView) {
  if (t.phase !== "maintain") return;
  const after = reviewed(t);
  const changed = t.proposal && t.proposal.candidate !== t.head;
  const reason = t.ruleFeedback
    ? "按驳回意见重新维护规则"
    : t.ruleRequest
      ? "实现阶段请求更新验证规则"
      : after
        ? "独立审查后核对功能与验证规则"
        : "检查前核对本次变更涉及的验证规则";
  const destination = p.verifySkill ? "独立验收" : "合并核对（未配置验收 Skill）";
  const next =
    !after || changed
      ? "维护完成后运行仓库检查"
      : t.proposal
        ? "规则未改变提交，接下来" + destination
        : "若提交变化将重新运行仓库检查，否则进入" + destination;
  return { reason, next };
}

function handoff(t: TaskView) {
  if (t.status !== "manual") return;
  const stage = t.feedback?.stage;
  const report = stage === "review" ? t.review : stage === "verify" ? t.verification : undefined;
  const needsCommit = manualDefect(t);
  return {
    needsCommit,
    report: report?.dir && join(report.dir, "report.json"),
    next: needsCommit
      ? "在任务目录修复并提交，保持工作区干净。重试会核对新提交，执行时从仓库检查重新开始。无需手动推送。"
      : stage === "ci"
        ? "核对远端 CI，修复或重新运行失败项后再重试。"
        : stage === "check"
          ? "查看失败检查及输出，提交代码修复或排除环境故障后重试。"
          : "核对远端草稿和任务记录，确认可以继续后重试。",
  };
}
function check(c: CheckItem) {
  return {
    name: c.name,
    code: c.code,
    status: c.status,
    output: safe(c.output).slice(-16384),
    dir: c.dir,
  };
}
function event(row: Record<string, unknown>) {
  return {
    id: row.id,
    at: row.at,
    number: row.number,
    step: row.phase,
    status: row.status,
    version: row.version,
    detail: safe(String(row.detail)),
  };
}

function approval(p: Project, t: TaskView) {
  const r = t.proposal;
  if (!r) return;
  const info = rule(r);
  if (
    !r.approval ||
    t.recordedStatus ||
    t.running ||
    !["decision", "incomplete"].includes(t.status)
  )
    return info;
  const token = r.approval;
  try {
    if (!evidenceFolder(p, t.issue.number, r.dir) || r.patch !== join(r.dir, "verification.patch"))
      throw Error();
    const patch = checkedPatch(t, r);
    // Never offer to approve an abbreviated or visually ambiguous diff.
    if (patch.length > 1024 * 1024 || safe(patch) !== patch)
      return { ...info, token, problem: "补丁过大或含控制字符，请在终端核对原件。" };
    return { ...info, token, patch };
  } catch {
    return { ...info, token, problem: "无法核对补丁与审批标识。请检查本地原件或驳回重做。" };
  }
}

export function readTask(p: Project, id: number) {
  const data = readLedger(p, (db) => db?.inspect(id));
  if (!data) return;
  const { task: t, history } = data;
  const {
    issue,
    original,
    branch,
    worktree,
    base,
    head,
    pending,
    pull,
    checks,
    review,
    verification,
    feedback,
  } = t;
  return {
    ...present(t),
    coordination: data.coordination.map(({ diagnostic, retest, ...r }) => ({
      ...r,
      diagnostic: diagnostic && {
        startedAt: diagnostic.startedAt,
        finishedAt: diagnostic.finishedAt,
      },
      retest: retest && { head: retest.head, name: retest.name, status: retest.status },
    })),
    issue,
    original,
    branch,
    worktree,
    base,
    head,
    confirmed: t.confirmed,
    handoff: handoff(t),
    maintenanceContext: maintenanceContext(p, t),
    message: t.recovery ? recoveryHelp[t.recovery] : safe(t.message),
    recordedStatus: t.recordedStatus,
    execution: t.execution,
    agentPreview: previewAgents(p, t),
    preflight: taskDiagnostics(p, t).results,
    agentRuns: t.agentRuns?.map(({ stage, version, repair, agent }) => ({
      stage,
      version,
      repair,
      agent,
    })),
    canConfigureAgent: !t.running && !t.recordedStatus && canConfigureAgent(t),
    mcp: t.mcp ?? disabled,
    mcpText: mcpText(t.mcp),
    mcpRuns: t.mcpRuns?.map(({ driver, policy, calls, initialized }) => ({
      driver,
      mode: policy.mode,
      version: policy.version,
      repair: policy.repair,
      authorized: policy.authorized,
      servers: policy.servers,
      calls,
      initialized,
    })),
    mergeWarning: t.mergeWarning,
    trial: t.trial,
    worker: t.worker,
    directionRequest: t.directionRequest,
    ruleRequest: t.ruleRequest?.summary,
    proposal: approval(p, t),
    maintenance: t.maintenance && rule(t.maintenance),
    pending: pending && {
      dir: pending.dir,
      kind: pending.kind,
      checkName: pending.checkName,
      dispatchedAt: pending.dispatchedAt,
      timeoutSeconds: pending.timeoutSeconds,
    },
    pr: pull && {
      number: pull.number,
      draft: pull.draft,
      state: pull.state,
      base: pull.base,
      head: pull.head,
      mergedAt: pull.mergedAt,
    },
    ci: t.ci?.items.map((item) => ({
      ...item,
      link: ciUrl(item.link, t.pull),
      passed: ciPassed(item),
    })),
    brief: t.spec && brief(t.spec),
    checks: checks && {
      status: checks.status,
      base: checks.base,
      head: checks.head,
      version: checks.version,
      items: checks.items.map(check),
    },
    review: review && { ...review, evidence: undefined },
    verification:
      verification?.status === "skipped"
        ? { ...verification, summary: verificationSkipText }
        : verification && { ...verification, evidence: undefined },
    feedback: feedback && { ...feedback, checks: feedback.checks?.map(check) },
    history: history.map(event),
  };
}

// The browser chooses a stage, never a path or filename. No prompts, job
// definitions, environment files or arbitrary files are made downloadable.
export function readLog(p: Project, id: number, target: string) {
  const t = readLedger(p, (db) => db?.view(id));
  if (!t) return;
  if (target === "pending" && !t.pending) return { revision: t.revision, closed: true };
  const dir =
    target === "pending"
      ? t.pending?.dir
      : target === "worker"
        ? t.worker?.dir
        : target === "review"
          ? t.review?.dir
          : target === "verify"
            ? t.verification?.dir
            : target === "maintain"
              ? (t.proposal ?? t.maintenance)?.dir
              : t.checks?.items[Number(target)]?.dir;
  if (!dir) return;
  try {
    if (!evidenceFolder(p, id, dir)) return;
  } catch {
    return;
  }
  function tail(name: string) {
    if (!dir) return;
    return withLog(dir, name, (fd, size) => {
      const buf = Buffer.alloc(Math.min(16384, size));
      const offset = size - buf.length;
      const bytes = readSync(fd, buf, 0, buf.length, offset);
      return { clipped: offset > 0, text: safe(buf.toString("utf8", 0, bytes)) };
    });
  }
  return { revision: t.revision, stdout: tail("stdout.log"), stderr: tail("stderr.log") };
}

export function activity(project: Project, range: string) {
  const interval = range === "1h" ? 150 : range === "24h" ? 3600 : 21600;
  const count = range === "7d" ? 28 : 24;
  const now = Date.now();
  const start = (Math.floor(now / (interval * 1000)) - count + 1) * interval * 1000;
  return readLedger(project, (db) => ({
    start,
    interval,
    count,
    now,
    buckets: db?.activity(new Date(start).toISOString(), interval) ?? [],
    recent: db?.recent().map(event) ?? [],
  }));
}

export function trialMetrics(project: Project) {
  const result = readLedger(project, (db) => metrics(db?.trials() ?? []));
  return { ...result, tasks: result.tasks.map((t) => ({ ...t, url: undefined })) };
}
export function coordinationCenter(p: Project) {
  return readLedger(p, (db) => {
    if (!db)
      return {
        mode: p.coordinator?.mode ?? "off",
        groups: [],
        tasks: [],
        conflicts: [],
        improvements: [],
        releases: [],
      };
    const { records, improvements, ...center } = db.center();
    return {
      ...center,
      improvements: improvements.map(({ status, fault, path, at, reason, hash }) => ({
        status,
        fault,
        path,
        at,
        reason,
        hash,
      })),
    };
  });
}
