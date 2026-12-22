import { forgeLinks } from "./hosting.ts";
import { dirname, join } from "node:path";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import type { Project } from "./config.ts";
import { verificationSkipText, type TaskView, type RuleProposal, type CheckItem } from "./model.ts";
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
        maintain: 3,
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
  let previous: Projection<ReturnType<typeof present>> | undefined;
  let tasks: ReturnType<typeof present>[] = [];
  let generation = 0;
  return () => {
    const data = readLedger(project, (db) => db?.projectQueue(present, previous));
    const health = data?.health ?? { lastSuccessAt: null, failedSince: null };
    const queue = data?.queue;
    if (previous !== queue) {
      previous = queue;
      generation++;
      tasks = queue
        ? [...queue.entries.values()]
            .map((row) => row.value)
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
      generation,
    };
  };
}

export function configuration(p: Project) {
  return {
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
    at: row.at,
    number: row.number,
    step: row.phase,
    status: row.status,
    version: row.version,
    detail: safe(String(row.detail)),
  };
}

function evidenceFolder(p: Project, n: number, dir: string) {
  const root = join(p.data, "evidence", String(n));
  return (
    dirname(dir) === root &&
    [dirname(root), root, dir].every((path) => lstatSync(path).isDirectory())
  );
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
    issue,
    original,
    branch,
    worktree,
    base,
    head,
    confirmed: t.confirmed,
    message: t.recovery ? recoveryHelp[t.recovery] : safe(t.message),
    recordedStatus: t.recordedStatus,
    execution: t.execution,
    agentPreview: previewAgents(p, t),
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
    const file = join(dir, name);
    try {
      if (!lstatSync(file).isFile()) return;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) return;
        const buf = Buffer.alloc(Math.min(16384, stat.size));
        const offset = stat.size - buf.length;
        const bytes = readSync(fd, buf, 0, buf.length, offset);
        return { clipped: offset > 0, text: safe(buf.toString("utf8", 0, bytes)) };
      } finally {
        closeSync(fd);
      }
    } catch {
      return;
    }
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
