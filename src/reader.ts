import { ciPassed, ciTitle, ciUrl } from "./ci.ts";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Project } from "./config.ts";
import { forgeLinks, pullLabel } from "./hosting.ts";
import { writePrivate } from "./files.ts";
import {
  comparison,
  copy,
  documentPage,
  form,
  effortField,
  html,
  layout,
  icon,
  projectButton,
  wordmark,
} from "./html.ts";
import { metrics } from "./metrics.ts";
import type { Ledger } from "./store.ts";
import {
  verificationSkipText,
  type RuleProposal,
  type SyncHealth,
  type TaskView as Row,
  type Verdict,
} from "./model.ts";
import {
  stateLabel as state,
  recoveryHelp,
  stages,
  savingsText,
  usageText,
  dependencyActions,
  syncWarning,
  needsAttention,
} from "./presentation.ts";
import { requirements, type Brief } from "./protocol.ts";
import { checkedPatch } from "./rules.ts";
import { mcpText, mcpRunText } from "./mcp-policy.ts";

const labels = { passed: "通过", failed: "发现缺陷", incomplete: "不完整" } satisfies Record<
  Verdict,
  string
>;
// Reuse the formatter across all timestamps in a queue snapshot.
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const relativeTime = (date: string) => timeFormat.format(new Date(date));
const local = (...path: string[]) => pathToFileURL(join(...path)).href;
const hidden = html` hidden`;
const severity = (t: Row) =>
  t.running ? "running" : t.hold?.problem || t.recordedStatus ? "blocked" : t.status;
const group = (t: Row) => {
  if (t.running) return 2;
  if (t.status === "ready") return 1;
  if (needsAttention(t)) return 0;
  if (t.status === "done") return 3;
  return 2;
};

function progress(t: Row) {
  const steps: [
    string,
    boolean,
    "assess" | "implement" | "check" | "review" | "maintain" | "verify" | "gate",
  ][] = [
    [
      "需求",
      Boolean(
        t.spec && !t.spec.questions.length && (!t.spec.design?.directions.length || t.spec.choice),
      ),
      "assess",
    ],
    ["实现", Boolean(t.worker && (t.head !== t.base || t.ruleRequest)), "implement"],
    ["检查", t.checks?.status === "passed", "check"],
    ["审查", t.review?.status === "passed", "review"],
  ];
  const updating = t.proposal || t.ruleRequest || t.phase === "maintain";
  if (updating || t.maintenance) {
    // A new rules commit precedes its own checks and fresh review.
    const beforeChecks = updating ? !t.review : t.maintenance?.candidate !== t.maintenance?.head;
    steps.splice(beforeChecks ? 2 : steps.length, 0, [
      "规则",
      !!t.maintenance && !updating,
      "maintain",
    ]);
  }
  steps.push(
    [
      t.verification?.status === "skipped" ? "验收已跳过" : "验收",
      t.verification?.status === "passed",
      "verify",
    ],
    ["合并", t.status === "done", "gate"],
  );
  const current =
    t.status === "decision" && !t.proposal
      ? "assess"
      : ["sharpen", "reframe"].includes(t.phase)
        ? "assess"
        : t.phase === "publish"
          ? "check"
          : t.phase;
  return html`<ol class="rail" aria-label="执行进度">
    ${steps.map(([label, done, phase]) => {
      const live = current === phase && t.status !== "done";
      return html`<li
        class="${live ? "current" : done ? "complete" : "future"}"
        ${live && html`aria-current="step"`}
      >
        <span>${done && !live && icon("check")}</span>${label}
      </li>`;
    })}
  </ol>`;
}

function links(t: Row) {
  return [
    t.checks?.items.map((i) => [i.name, local(i.dir, "stdout.log")]),
    t.review && [["审查记录", local(t.review.dir, "report.json")]],
    t.verification?.dir ? [["验收记录", local(t.verification.dir, "report.json")]] : undefined,
  ].flatMap((item) => item ?? []);
}

function ruleChanges(rule: RuleProposal, spec: Brief | undefined) {
  const confirmed = new Map(
    spec ? requirements(spec).map((item) => [item.id, item.criterion]) : [],
  );

  return html`${rule.changes.map(
    (c) =>
      html`<div class="rule-edit">
        <code>${c.path}</code> · ${c.description}
        ${c.requirementIds.map((id) => html`<p>${id} · ${confirmed.get(id)}</p>`)}
      </div>`,
  )}`;
}

function maintainedRules(t: Row) {
  const rule = t.maintenance;
  if (!rule || t.proposal) return;
  const files = new Set(rule.changes.map((c) => c.path)).size;
  return html`<details>
    <summary>验证规则 · ${files ? files + " 个文件" : "无需改动"}</summary>
    <div class="expand">
      <p>${rule.summary}</p>
      <p>
        核对版本 v${rule.version} ·
        <code>${rule.candidate.slice(0, 8)}</code
        >${rule.approvedAt && " · 人工确认于 " + relativeTime(rule.approvedAt)}
      </p>
      ${rule.approvalReasons?.map((reason) => html`<p>已确认 · ${reason}</p>`)}
      ${ruleChanges(rule, t.spec)}
      <div class="artifacts">
        <a href="${local(rule.dir, "report.json")}" target="_blank" rel="noreferrer"
          >维护记录 ${icon("external")}</a
        >
        ${files > 0 && html`<a href="${local(rule.patch)}" target="_blank" rel="noreferrer">规则补丁 ${icon("external")}</a>`}
      </div>
    </div>
  </details>`;
}

function rulePreview(t: Row) {
  const rule = t.proposal!;
  let patch: string;
  try {
    patch = checkedPatch(t, rule);
  } catch {
    return html`<p class="failed">补丁无法核对，已停用确认命令。请检查本地文件或要求重新核对。</p>`;
  }
  const limit = 32768;
  const rows = patch.slice(0, limit).trimEnd().split("\n");
  const clipped = patch.length > limit || rows.length > 160;
  const color = (line: string) => {
    if (
      line.startsWith("+++ ") ||
      line.startsWith("--- ") ||
      line.startsWith("# Ronde · ") ||
      line.startsWith("diff --git ") ||
      line.startsWith("@@ ")
    )
      return "file";
    return line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "context";
  };
  return html`
    <div class="section-title">
      <h3>规则补丁</h3>
      <a href="${local(rule.patch)}" rel="noreferrer" target="_blank"
        >打开完整补丁 ${icon("external")}</a
      >
    </div>
    <pre class="rule-diff" role="region" aria-label="规则补丁" tabindex="0">
${rows.slice(0, 160).map((line) => html`<span class="${color(line)}">${line || " "}</span>`)}</pre>
    <p>
      ${clipped ? "补丁较长，页面只显示开头。请打开完整补丁核对后再确认。" : "核对差异后，复制确认命令并在终端执行。"}
    </p>
    ${copy("ronde approve " + t.issue.number + " " + rule.approval)}
  `;
}

function executionLogs(dir: string) {
  const logs = [
    ["命令", "job.json"],
    ["标准输出", "stdout.log"],
    ["标准错误", "stderr.log"],
    ["退出记录", "exit.json"],
  ] as const;
  return html`<div class="artifacts">
    ${logs
      .filter(([, file]) => existsSync(join(dir, file)))
      .map(
        ([label, file]) =>
          html`<a href="${local(dir, file)}" rel="noreferrer" target="_blank"
            >${icon("folder")}${label}</a
          >`,
      )}
  </div>`;
}

function execution(t: Row) {
  const pending = t.pending;
  const label = t.running ? "正在" : "上次执行 · ";
  return html`<section class="action">
    <h2>${label}${stages[t.phase]}${pending?.checkName && " · " + pending.checkName}</h2>
    ${t.recovery && html`<p>${recoveryHelp[t.recovery]}</p>`}
    ${pending?.dispatchedAt && html`<p>派发于 ${relativeTime(pending.dispatchedAt)}${pending.timeoutSeconds && " · 时限 " + pending.timeoutSeconds + " 秒"}</p>`}
    ${pending && executionLogs(pending.dir)}
    ${!t.running && t.status === "queued" && copy("ronde run")}
  </section>`;
}

type QueueContext = { visible: ReadonlySet<number>; syncCommand: string };
function action(p: Project, t: Row, { visible, syncCommand }: QueueContext) {
  const links = forgeLinks(p);
  if (t.mergeWarning)
    return html`<section class="action">
      <h2>合并记录需复核</h2>
      <p>${t.mergeWarning}</p>
      <p>${pullLabel(p)} HEAD <code>${t.pull?.head}</code></p>
    </section>`;
  const n = t.issue.number;
  const spec = t.spec;
  if (t.running || (t.status === "queued" && t.pending)) return execution(t);
  if (t.status === "decision" && t.proposal?.approval) {
    const rule = t.proposal;
    return html`<section class="action">
      <h2>核对验证规则</h2>
      <p>${rule.summary}</p>
      ${rule.approvalReasons?.map((reason) => html`<p>需要确认 · ${reason}</p>`)}
      ${ruleChanges(rule, spec)} ${rulePreview(t)}
      ${form("说明需要保留的断言", "ronde reject " + n + " " + rule.approval + " --reason=")}
    </section>`;
  }
  if (t.status === "decision" && spec) {
    return html`${
      spec.questions.length > 0 &&
      html`<section class="action">
        <h2>确认需求</h2>
        ${spec.questions.length > 1 && html`<p>请逐项填写，答完后复制一条命令确认全部答复。</p>`}
        ${form(
          spec.questions.map((q, i) => (spec.questions.length > 1 ? i + 1 + ". " + q : q)),
          "ronde answer " + n + " --version " + t.version + " --",
        )}
      </section>`
    }
    ${!!spec.design?.directions.length && !spec.choice && comparison(n, t.version, spec.design)}`;
  }
  if (t.recordedStatus)
    return html`<section class="action">
      <h2>等待重新同步</h2>
      <p>${t.message}</p>
      ${copy(syncCommand)}
    </section>`;
  if (t.status === "waiting") {
    return html`<section class="action">
      <h2>
        ${t.hold?.problem === "dependency" ? "核对依赖声明" : t.hold?.problem === "issue" ? "核对 Issue 信息" : "等待前置任务"}
      </h2>
      <p class="multiline">${t.message}</p>
      ${
        t.hold?.problem &&
        html`<p>
            ${t.hold.problem === "dependency" ? "请检查链路中的 Issue 编号和依赖方向。修改声明后重新同步。" : "暂时无法读取完整的 Issue。请核对访问权限，稍后重新同步。"}
          </p>
          ${copy(syncCommand)}`
      }
      ${t.dependencies.map((id) =>
        visible.has(id)
          ? html`<a class="dependency" href="#issue-${id}">查看 #${id} ${icon("arrow")}</a>`
          : links &&
            html`<a class="dependency" href="${links.issues + id}" target="_blank" rel="noreferrer"
              >${links.name} #${id} ${icon("external")}</a
            >`,
      )}
    </section>`;
  }
  if (
    t.status === "incomplete" ||
    t.status === "manual" ||
    t.status === "paused" ||
    t.status === "pending"
  ) {
    const reason = t.phase === "check" ? t.message.split("\n")[0] : t.message;
    const failed = t.phase === "check" && t.checks?.items.find((i) => i.status !== "passed");
    const showLogs = failed && t.message.includes(failed.command.join(" "));
    return html`<section class="action">
      <h2>${stages[t.phase]} · ${state(t)}</h2>
      ${
        showLogs
          ? html`<p>
                ${failed.name} ·
                ${failed.code === null ? "命令未正常结束" : "退出码 " + failed.code}
              </p>
              ${executionLogs(failed.dir)}`
          : html`<p class="multiline">${reason}</p>`
      }
      ${
        t.status === "paused" &&
        t.hold?.problem &&
        html`<p>
            ${t.hold.problem === "pull" ? "请核对原 " + pullLabel(p) + " 的状态、目标分支和访问权限。" : "请核对 Issue 的访问权限。"}确认后重新同步。
          </p>
          ${copy(syncCommand)}`
      }
      ${
        (t.status === "incomplete" || t.status === "manual") &&
        html`<p>在仓库中核对任务详情，解决问题后重试。</p>
          ${copy("ronde show " + n)}${copy("ronde retry " + n + " --revision " + t.revision)}`
      }
    </section>`;
  }
  if (t.status === "queued")
    return html`<section class="action">
      <h2>下一步 · ${stages[t.phase]}</h2>
      <p>执行一轮队列，或等待下一次轮询。</p>
      ${copy("ronde run")}
    </section>`;
  return null;
}

function briefCommand(n: number, version: number) {
  return "ronde show " + n + " --version " + version + " --html";
}
function briefContent(t: Pick<Row, "original" | "issue" | "spec">, archive = false) {
  const s = t.spec;
  return html`
    <h3>原始 Issue${archive && html` · <code>I0</code>`}</h3>
    <p class="multiline">${t.original.title + "\n" + t.original.body}</p>
    ${
      (t.issue.body !== t.original.body || t.issue.title !== t.original.title) &&
      html`<h3>${archive ? "本版 Issue · R0" : "当前 Issue"}</h3>
        <p class="multiline">${t.issue.title + "\n" + t.issue.body}</p>`
    }
    ${
      s &&
      html`<h3>目标</h3>
        <p>${s.goal}</p>
        <dl>
          <dt>范围</dt>
          <dd>${s.scope.join("、")}</dd>
          <dt>范围外</dt>
          <dd>${s.nonGoals.join("、") || "—"}</dd>
          <dt>依据</dt>
          <dd>
            ${s.sources.join("、")}${s.sourceHead && html` · <code title="${s.sourceHead}">${s.sourceHead.slice(0, 10)}</code>`}
          </dd>
          <dt>依赖</dt>
          <dd>${s.dependencies.map((n) => "#" + n).join("、") || "—"}</dd>
          ${
            s.suggestedDependencies.length > 0 &&
            html`<dt>候选依赖</dt>
              <dd>${s.suggestedDependencies.map((n) => "#" + n).join("、")} · 仅为建议</dd>`
          }
          ${
            s.problem &&
            html`<dt>问题</dt>
              <dd>${s.problem.problem}</dd>
              <dt>观察</dt>
              <dd class="multiline">${s.problem.observations.join("\n")}</dd>`
          }
          ${
            s.design &&
            html`<dt>现状</dt>
              <dd>${s.design.currentPath}</dd>
              <dt>改法</dt>
              <dd>${s.design.proposal}</dd>
              <dt>对比</dt>
              <dd>${s.design.comparison}</dd>`
          }
          ${
            s.choice &&
            html`<dt>已选方向</dt>
              <dd>${s.choice.label}</dd>`
          }
          ${s.answers.map(
            (a) =>
              html`<dt>已确认</dt>
                <dd>${a.questions.join(" ")} · ${a.answer}</dd>`,
          )}
        </dl>
        ${
          archive &&
          s.questions.length > 0 &&
          html`<h3>本版待确认</h3>
            ${s.questions.map((q, i) => html`<p>${i + 1}. ${q}</p>`)}`
        }
        <h3>验收与取证</h3>
        ${archive && html`<p>I0 · 按原始要求复现用户路径</p>`}
        ${requirements(s)
          .slice(1)
          .map((r) => html`<p><code>${r.id}</code> ${r.criterion}<br />${r.method}</p>`)} `
    }
  `;
}

function brief(t: Row) {
  const s = t.spec;
  const options = dependencyActions(t);
  return html`<details ${!t.review && t.status !== "decision" && html`open`}>
    <summary>任务说明${s ? " · v" + s.version : ""}</summary>
    <div class="expand">
      ${briefContent(t)}
      ${
        s &&
        html`<h3>只读任务说明</h3>
          ${copy(briefCommand(t.issue.number, s.version))}`
      }
      ${
        options.length > 0 &&
        html`<h3>调整前置任务</h3>
          <p>
            建议不会阻塞派工。确认后会等待前置改动合入，并重新生成说明。仓库声明的依赖始终有效。
          </p>
          ${options.map(
            ({ label, command }) =>
              html`<p>${label}</p>
                ${copy(command)}`,
          )}`
      }
    </div>
  </details>`;
}

function proof(t: Row) {
  const checkLabel = t.checks && (t.pending?.kind === "check" ? state(t) : labels[t.checks.status]);
  const priority = t.ci?.items.some((i) => !ciPassed(i));
  const remote = t.ci?.items.length
    ? html`<details ${priority && html`open`}>
        <summary>${ciTitle(t.ci.items)}</summary>
        <div class="expand remote-checks">
          ${t.ci.items.map((ci) => {
            const url = ciUrl(ci.link, t.pull);
            return html`<p>
              <strong>${ci.name}</strong> · ${ci.state}
              ${ci.description && html` · ${ci.description}`}
              ${url && html`<a href="${url}" target="_blank" rel="noreferrer" aria-label="查看记录 · ${ci.name}">查看记录 ${icon("external")}</a>`}
            </p>`;
          })}
        </div>
      </details>`
    : undefined;
  const report = t.verification?.status === "skipped" ? undefined : t.verification;
  const review = t.review;
  const items = t.spec ? requirements(t.spec) : [];
  const observed = new Map<string, NonNullable<typeof report>["items"][number] | null>();
  for (const item of report?.items ?? []) {
    observed.set(item.id, observed.has(item.id) ? null : item);
  }
  return html`
    ${priority && html`<section class="proof">${remote}</section>`}
    ${t.verification?.status === "skipped" && html`<section class="proof"><p>${verificationSkipText}</p></section>`}
    ${
      report &&
      html`<section class="proof">
        <div class="section-title">
          <h2>验收证据 · ${labels[report.status]}</h2>
          <span
            >${items.filter((i) => observed.get(i.id)?.status === "passed").length} /
            ${items.length} 项通过</span
          >
        </div>
        <p>${report.summary}</p>
        ${items.map((r) => {
          const result = observed.get(r.id);
          return html`<section class="criterion">
            <code>${r.id}</code>
            <div>
              <h3>${r.id === "I0" ? "原始需求" : r.criterion}</h3>
              ${r.id === "I0" && html`<p class="multiline">${r.criterion}</p>`}
              ${
                result
                  ? html`<dl>
                      <dt>方法</dt>
                      <dd>${result.method}</dd>
                      <dt>观察</dt>
                      <dd>${result.observed}</dd>
                      <dt>证据</dt>
                      <dd class="multiline">${result.evidence}</dd>
                    </dl>`
                  : html`<p>${result === null ? "证据编号重复，请核对验收记录" : "缺少证据"}</p>`
              }
            </div>
            <strong class="${result?.status ?? "incomplete"}"
              >${labels[result?.status ?? "incomplete"]}</strong
            >
          </section>`;
        })}
      </section>`
    }
    ${
      review &&
      html`<details open>
        <summary>独立审查 · ${labels[review.status]}</summary>
        <div class="expand">
          <p>${review.summary}</p>
          ${review.probes.map(
            (probe) =>
              html`<dl>
                <dt>复现</dt>
                <dd>${probe.steps}</dd>
                <dt>预期</dt>
                <dd>${probe.expected}</dd>
                <dt>实际</dt>
                <dd>${probe.actual}</dd>
              </dl>`,
          )}
        </div>
      </details>`
    }
    ${[review, report].map(
      (result) =>
        result &&
        html` ${result.findings.map((f) => html`<p class="failed">${f.steps} · 预期 ${f.expected} · 实际 ${f.actual}</p>`)}
        ${result.gaps.map((g) => html`<p class="incomplete">缺口 · ${g}</p>`)}
        ${result.risks.map((risk) => html`<p>未证实风险 · ${risk}</p>`)}`,
    )}
    ${
      !!t.checks?.items.length &&
      html`<details>
        <summary>仓库检查 · ${checkLabel}</summary>
        <div class="expand">
          ${t.checks.items.map((item) => html`<p>${item.name} · ${labels[item.status]}</p>`)}
        </div>
      </details>`
    }
    ${maintainedRules(t)} ${!priority && remote}
  `;
}

function article(p: Project, t: Row, selected: boolean, context: QueueContext) {
  const n = t.issue.number;
  const forge = forgeLinks(p);
  const url =
    t.pull && (forge ? forge.pull + t.pull.number : local(p.data, "forge", "pulls", n + ".json"));
  const artifacts = links(t);
  const hasEvidence =
    artifacts.length ||
    t.mcpRuns?.length ||
    t.proposal ||
    t.maintenance ||
    t.feedback?.checks?.length ||
    t.ruleRequest?.feedback?.checks?.length;
  return html`<article
    class="task"
    data-issue="${n}"
    data-status="${severity(t)}"
    ${!selected && hidden}
  >
    <div class="topline">
      <span class="state">${state(t)}</span
      ><code
        >${
          forge
            ? html`<a
                href="${forge.issues + n}"
                target="_blank"
                rel="noreferrer"
                aria-label="在 ${forge.name} 查看 Issue #${n}"
                >#${n}</a
              >`
            : "#" + n
        }${t.version ? " · v" + t.version : ""}</code
      >
      ${t.pull && html`<a class="pr" href="${url}" target="_blank" rel="noreferrer">${icon("request")}${t.pull.draft ? "草稿 " : ""}${pullLabel(p, t.pull.number)} ${icon("external")}</a>`}
      ${!t.running && (["decision", "incomplete", "manual"].includes(t.status) || dependencyActions(t).length > 0) && effortField}
    </div>
    <h1 tabindex="-1">${t.issue.title}</h1>
    <div class="meta">
      ${icon("branch")}<code>${t.branch}</code>${t.head && html`<span>·</span><code>${t.head.slice(0, 8)}</code>`}
    </div>
    ${progress(t)} ${action(p, t, context)}
    ${t.pending && !t.running && t.status !== "queued" && execution(t)}
    ${t.spec?.choice && t.spec.design && comparison(n, t.version, t.spec.design, { choice: t.spec.choice })}
    ${proof(t)} ${brief(t)}
    <details>
      <summary>执行记录</summary>
      <div class="expand">
        <dl>
          <dt>基线</dt>
          <dd><code>${t.base || "—"}</code></dd>
          <dt>HEAD</dt>
          <dd><code>${t.head || "—"}</code></dd>
          <dt>目录</dt>
          <dd><code>${t.worktree}</code></dd>
          ${
            t.trial?.humanMinutes !== undefined &&
            html`<dt>累计人工</dt>
              <dd>${t.trial.humanMinutes} 分钟</dd>`
          }
          <dt>修复</dt>
          <dd>${t.repairs} 轮</dd>
          <dt>Worker</dt>
          <dd>${mcpText(t.mcp)}</dd>
          ${t.mcpRuns?.map(
            (run) =>
              html`<dt>MCP 会话</dt>
                <dd>${mcpRunText(run)}</dd>`,
          )}
          <dt>Token</dt>
          <dd>
            ${t.tokens.toLocaleString("zh-CN")}${t.unknownUsage ? " · 另有 " + t.unknownUsage + " 次未知" : ""}
          </dd>
          <dt>创建</dt>
          <dd>${relativeTime(t.createdAt)}</dd>
          <dt>更新</dt>
          <dd>${relativeTime(t.updatedAt)}</dd>
        </dl>
        ${artifacts.length > 0 && html`<div class="artifacts">${artifacts.map(([label, href]) => html`<a href="${href}" target="_blank" rel="noreferrer">${icon("folder")}${label}</a>`)}</div>`}
        ${copy("ronde history " + n)} ${!!hasEvidence && copy("ronde audit " + n)}
      </div>
    </details>
  </article>`;
}

function queue(p: Project, tasks: Row[]) {
  const groups = ["等你处理", "等待合并", "队列中", "已合并"];
  return html`<aside>
    <label class="search"
      >${icon("search")}<input type="search" placeholder="搜索标题或编号" aria-label="搜索任务"
    /></label>
    <nav aria-label="任务列表" class="tasks">
      ${groups.map((label, i) => {
        const rows = tasks.filter((t) => group(t) === i);
        if (!rows.length) return null;
        return html`<section class="group">
          <h2>${label}<span>${rows.length}</span></h2>
          ${rows.map(
            (t) =>
              html`<a
                href="#issue-${t.issue.number}"
                data-status="${severity(t)}"
                data-pull="${t.pull ? pullLabel(p, t.pull.number) : ""}"
                class="row"
                aria-current="${t === tasks[0] ? "page" : "false"}"
              >
                <span class="row-heading"
                  ><code>#${t.issue.number}</code><span class="state">${state(t)}</span></span
                >
                <strong>${t.issue.title}</strong></a
              >`,
          )}
        </section>`;
      })}
      <p id="no-matches" hidden>没有匹配的任务。</p>
    </nav>
    <div class="aside-note">
      <button type="button" aria-haspopup="dialog" aria-controls="terminal-tools">
        终端命令与仓库路径 ${icon("arrow")}
      </button>
    </div>
  </aside>`;
}

function banner(sync: SyncHealth) {
  return sync.failedSince && html`<p class="sync-warning" role="status">${syncWarning(sync)}</p>`;
}

type TrialReport = ReturnType<typeof metrics>;
function trialSummary(data: TrialReport) {
  const paired = data.comparison;
  const d = data.distribution;
  return html`
    <div class="trial-summary">
      <span>已合并 <b>${data.merged}</b> 项</span>
      <span>${data.paired} 项有对照</span>
      <span>已观察 ${data.observed} 项，发现 ${data.regressions} 项回归</span>
      ${data.merged > 0 && html`<span>全部任务 · Token ${usageText(data.usage)}</span>`}
    </div>
    ${
      paired && d
        ? html`<section class="trial-analysis" aria-label="有对照任务的人工用时">
            <div>
              <div class="trial-caption">有对照的 ${data.paired} 项任务</div>
              <strong class="trial-total"
                >${savingsText(data.savedMinutes, paired.savedPercent)}</strong
              >
              <p>实际人工 ${paired.humanMinutes} 分钟，对照 ${paired.baselineMinutes} 分钟</p>
            </div>
            <div>
              <div>每项用时变化中位数 · <strong>${savingsText(d.medianSavedMinutes)}</strong></div>
              <svg
                class="trial-bar"
                aria-hidden="true"
                viewBox="0 0 ${data.paired} 10"
                preserveAspectRatio="none"
              >
                <rect class="saved" width="${d.faster}" height="10" />
                <rect class="same" x="${d.faster}" width="${d.unchanged}" height="10" />
                <rect class="extra" x="${d.faster + d.unchanged}" width="${d.slower}" height="10" />
              </svg>
              <div class="trial-legend">
                <span class="saved">节省 ${d.faster} 项</span>
                <span class="same">持平 ${d.unchanged} 项</span>
                <span class="extra">多用 ${d.slower} 项</span>
              </div>
            </div>
          </section>`
        : data.merged > 0 &&
          html`<p>暂无可比耗时。记录同一任务的累计人工分钟和对照分钟后，即可查看节省时间。</p>`
    }
  `;
}

function trialFilters(data: TrialReport) {
  return html`<div class="trial-tools">
      <label class="search"
        >${icon("search")}<input
          type="search"
          placeholder="搜索编号、标题或备注"
          aria-label="搜索试运行记录"
          autocomplete="off"
      /></label>
      <select aria-label="筛选试运行记录" id="trial-filter">
        <option value="all">全部记录</option>
        <option value="human">待补人工用时</option>
        <option value="baseline">待补对照用时</option>
        <option value="increase">人工用时增加</option>
        <option value="unknown">未观察回归</option>
        <option value="yes">发现回归</option>
        <option value="warning">合并记录需复核</option>
      </select>
      <output id="trial-count">${data.merged} / ${data.merged} 项</output>
    </div>
    <p id="trial-empty" hidden>没有符合条件的记录。请调整筛选或搜索内容。</p>`;
}

// The record command accepts decimal notation. JS stringifies very small
// numbers with an exponent, which would make an unchanged input invalid.
function inputMinutes(value: number | null) {
  return String(value ?? "").replace(
    /^([\d.]+)e-(\d+)$/,
    (_, digits: string, places: string) =>
      "0." + "0".repeat(Number(places) - 1) + digits.replace(".", ""),
  );
}

function trials(data: TrialReport, sync: SyncHealth, visible: ReadonlySet<number>) {
  const duration = (minutes: number | null) => (minutes === null ? "—" : minutes + " 分钟");
  return html`<main class="trial" id="trial" hidden>
    ${banner(sync)}
    <h1 tabindex="-1">试运行记录</h1>
    ${trialSummary(data)}
    ${
      data.merged > 0
        ? html`${trialFilters(data)}
            <div class="table">
              <table>
                <thead>
                  <tr>
                    ${["任务", "人工耗时", "对照耗时", "人工变化", "总耗时", "Token", "回归", "操作"].map((s) => html`<th>${s}</th>`)}
                  </tr>
                </thead>
                <tbody>
                  ${data.tasks.map(
                    (t) =>
                      html`<tr
                        data-increase="${t.savedMinutes !== null && t.savedMinutes < 0 ? "yes" : "no"}"
                        data-warning="${t.mergeWarning ? "yes" : "no"}"
                      >
                        <th scope="row">
                          ${
                            visible.has(t.number)
                              ? html`<a class="trial-name" href="#issue-${t.number}"
                                  >#${t.number} ${t.title}</a
                                >`
                              : html`<span class="trial-name">#${t.number} ${t.title}</span>
                                  <details class="trial-proof">
                                    <summary>查看证据</summary>
                                    ${copy("ronde show " + t.number)}
                                  </details>`
                          }
                          ${t.mergeWarning && html`<p>${t.mergeWarning}</p>`}
                        </th>
                        <td data-field="人工耗时">${duration(t.humanMinutes)}</td>
                        <td data-field="对照耗时">${duration(t.baselineMinutes)}</td>
                        <td
                          data-field="人工变化"
                          class="${t.savedMinutes ? (t.savedMinutes > 0 ? "saved" : "extra") : "same"}"
                        >
                          ${t.savedMinutes === null ? "—" : savingsText(t.savedMinutes)}
                        </td>
                        <td data-field="总耗时">${duration(t.elapsedMinutes)}</td>
                        <td data-field="Token">${usageText(t)}</td>
                        <td data-field="回归" class="${t.regression === "yes" ? "regressed" : ""}">
                          ${{ yes: "有", no: "无", unknown: "未观察" }[t.regression]}
                        </td>
                        <td>
                          <button
                            type="button"
                            class="edit-trial"
                            aria-label="记录 #${t.number}"
                            aria-haspopup="dialog"
                            data-number="${t.number}"
                            data-revision="${t.revision}"
                            data-minutes="${inputMinutes(t.humanMinutes)}"
                            data-baseline="${inputMinutes(t.baselineMinutes)}"
                            data-regression="${t.regression}"
                            data-note="${t.note}"
                          >
                            记录
                          </button>
                        </td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>
            <dialog id="edit-trial" aria-labelledby="edit-heading">
              <div class="dialog-header">
                <h2 id="edit-heading"></h2>
                <button type="button" class="close">关闭</button>
              </div>
              <p>只记录改动的字段。清空已有分钟数会恢复为未知。复制命令到仓库执行后再刷新报告。</p>
              <div class="trial-fields">
                <label
                  >累计人工分钟<input
                    name="minutes"
                    inputmode="decimal"
                    autocomplete="off"
                    placeholder="例如 6.5"
                /></label>
                <label
                  >对照分钟<input
                    name="baseline"
                    inputmode="decimal"
                    autocomplete="off"
                    placeholder="同类任务人工用时"
                /></label>
                <label
                  >回归情况<select name="regression">
                    <option value="unknown">未观察</option>
                    <option value="no">未发现回归</option>
                    <option value="yes">发现回归</option>
                  </select></label
                >
                <label
                  >备注<textarea
                    rows="2"
                    name="note"
                    autocomplete="off"
                    placeholder="可选"
                  ></textarea>
                </label>
              </div>
              <p role="alert" class="edit-error" hidden>请填写非负分钟数。</p>
              ${copy("ronde record")}
            </dialog>`
        : html`<p>
            合并第一项改动后，运行 <code>ronde sync</code>，再用
            <code>ronde record</code> 记录人工投入和回归情况。
          </p>`
    }
  </main>`;
}

// Single and global watches use the same invalidation rules. Capture the
// event cursor before reading rows so an update during a render isn't lost.
export function reportWriter(p: Project, db: Ledger, active = false) {
  let last: { revision: string; path: string } | undefined;
  const generate = (tasks = db.views(active), health = db.health()) =>
    writeReport(p, tasks, metrics(active ? db.trials() : tasks), health, active);
  const refresh = (event = db.latestEvent(), tasks = db.views(active), health = db.health()) => {
    const revision = JSON.stringify([
      event,
      p.configChanged.aborted,
      health.failedSince,
      tasks
        .filter((t) => t.running || t.recovery)
        .map((t) => [
          t.issue.number,
          t.running,
          t.recovery,
          // A worker may still be opening its logs during the first render.
          t.pending && existsSync(join(t.pending.dir, "stderr.log")),
        ]),
    ]);
    if (last?.revision === revision && existsSync(last.path)) return;
    const report = generate(tasks, health);
    last = { revision, path: report.path };
    return report;
  };
  return { generate, refresh };
}

export function writeReport(
  p: Project,
  rows: Row[],
  results: ReturnType<typeof metrics>,
  sync: SyncHealth,
  activeOnly = false,
) {
  const tasks = rows.toSorted((a, b) => group(a) - group(b) || b.issue.number - a.issue.number);
  const visible = new Set(rows.map((r) => r.issue.number));
  const context = { visible, syncCommand: "ronde sync --report" + (activeOnly ? " --active" : "") };
  const at = new Date().toISOString();
  function* articles() {
    if (tasks.length) {
      for (const [i, task] of tasks.entries()) yield article(p, task, i === 0, context);
    } else {
      yield html`<div class="empty">
        <h1>${activeOnly ? "没有未完成任务" : "暂无任务"}</h1>
        <p>给目标 Issue 添加 <code>${p.label}</code> 标签后，在仓库同步并刷新报告。</p>
        ${copy(context.syncCommand)}
      </div>`;
    }
  }
  const page = documentPage(
    p,
    p.repo,
    layout`
      <header>
        ${wordmark} ${projectButton(p)}
        <nav aria-label="报告">
          <a href="#queue" aria-current="page">工作队列</a><a href="#trial">试运行</a>
        </nav>
        <div class="timestamp">
          ${icon("time")}本地快照 <time datetime="${at}">${relativeTime(at)}</time>
        </div>
      </header>
      <div id="queue" class="workspace">
        ${queue(p, tasks)}
        <main class="reader">
          ${banner(sync)}
          ${articles()}
        </main>
      </div>
      ${trials(results, sync, visible)}
    `,
    { activeOnly },
  );
  const dir = join(p.data, "reports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "overview.html");
  writePrivate(path, page);
  return { path, url: local(path), tasks: tasks.length, generatedAt: at, sync };
}

export function writeBrief(p: Project, spec: Brief, latestVersion: number) {
  const { issue, original, design, version } = spec;
  const number = issue.number;
  const dir = join(p.data, "reports", "briefs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "issue-" + number + "-v" + version + ".html");
  const page = documentPage(
    p,
    "#" + number + " · v" + version + " · " + issue.title,
    html`<header>${wordmark}${projectButton(p, number)}</header>
      <main class="standalone archive">
        <div class="topline">
          <strong>只读任务说明</strong><code>#${number} · v${version}</code>
        </div>
        <h1>${issue.title}</h1>
        <div class="meta">
          ${icon("branch")}规划基线 <code title="${spec.base}">${spec.base.slice(0, 10)}</code>
        </div>
        ${design?.directions.length ? comparison(number, version, design, { choice: spec.choice, readOnly: true }) : null}
        <section class="brief-content">
          <h2>需求与验收方法</h2>
          <div class="expand">${briefContent({ spec, issue, original }, true)}</div>
        </section>
        <section class="brief-links">
          <h2>查阅其他记录</h2>
          ${
            version > 1 &&
            html`<h3>上一版 · v${version - 1}</h3>
              ${copy(briefCommand(number, version - 1))}`
          }
          ${
            version < latestVersion &&
            html`<h3>下一版 · v${version + 1}</h3>
              ${copy(briefCommand(number, version + 1))}`
          }
          <h3>查看当前任务和验收结果</h3>
          ${copy("ronde show " + number)}
        </section>
      </main>`,
    { readOnly: true },
  );
  writePrivate(path, page);
  return { number, version, path, url: local(path) };
}
