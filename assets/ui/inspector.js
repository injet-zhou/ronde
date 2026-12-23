import { coordinationRecord, intentLabel } from "./coordinator.js";
import {
  $,
  $$,
  app,
  activeJob,
  taskJobLabel,
  activeStep,
  byId,
  selected,
  tasks,
  h,
  icon,
  button,
  empty,
  stateBadge,
  tone,
  toneIcon,
  dot,
  stamp,
  tabNames,
  stageIcons,
  format,
  copyButton,
  command,
  gitLink,
  pullLabel,
  taskLink,
  external,
  loader,
  tokenText,
  relative,
  api,
  fill,
  appear,
  placeIndicator,
  sig,
  isCurrent,
  narrow,
  toast,
  elapsed,
  refreshElapsed,
  clockLabel,
  duration,
  quote,
} from "./common.js";
import { phaseState, phaseName, phaseLabel } from "./queue.js";
import { renderMarkdown, renderInlineMarkdown } from "./markdown.js";

const verdicts = {
  passed: ["done", "通过"],
  failed: ["error", "未通过"],
  incomplete: ["attention", "不完整"],
};
function verdict(value) {
  const [color, title] = verdicts[value] ?? ["waiting", "未检查"];
  return `<span class="result ${color}">${icon(toneIcon[color], 14)}${title}</span>`;
}
const more = (title, body, open = false, extra = "") =>
  `<details class="disclosure" ${open ? "open" : ""}><summary>${h(title)}${extra}${icon("down", 15)}</summary><div class="fold">${body}</div></details>`;
const para = (text) => (text ? `<p class="prose">${h(text)}</p>` : "");
const md = (text) => (text ? `<div class="markdown">${renderMarkdown(text)}</div>` : "");
const mdList = (items) =>
  items?.length
    ? `<ul class="bullets md-list">${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</ul>`
    : "";
const sub = (title, inside, extra = "") =>
  inside
    ? `<section class="block"><div class="spread"><h3>${h(title)}</h3>${extra}</div>${inside}</section>`
    : "";
const bullets = (items) =>
  items?.length ? `<ul class="bullets">${items.map((i) => `<li>${h(i)}</li>`).join("")}</ul>` : "";
const alert = (text, color = "attention", glyph = "info") =>
  text ? `<div class="callout ${color}">${icon(glyph, 16)}${para(text)}</div>` : "";
const meta = (rows) =>
  `<dl class="meta">${rows
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `<div><dt>${h(k)}</dt><dd>${v}</dd></div>`)
    .join("")}</dl>`;
const codeValue = (value, short = false) =>
  value
    ? `<span class="code-value"><code title="${h(value)}">${h(short ? value.slice(0, 9) : value)}</code>${copyButton(value)}</span>`
    : "";
const logs = (target, label = "查看输出") =>
  `<button class="link" data-do="logs" data-target="${h(target)}">${icon("terminal", 14)}${h(label)}</button>`;
const go = (tab, text) =>
  `<button class="link" data-do="tab" data-tab="${tab}">${h(text)}${icon("next", 14)}</button>`;
const action = (key, text, name, cls = "secondary", more = "") =>
  `<button class="${cls}" data-do="${key}" ${more}>${name ? icon(name, 15) : ""}${h(text)}</button>`;
const job = (key, text) => {
  if (key === "sync" && activeJob()?.action === "sync")
    return action("job", "同步中", "running", "secondary", 'data-job="sync" disabled');
  return action(
    key === "sync" ? "job" : "task-job",
    text,
    key === "sync" ? "refresh" : "play",
    "secondary",
    `data-job="${key}"`,
  );
};
const pending = (s, i) => (s?.questions?.length && i === undefined ? s.questions.length : 0);
const prLink = (t) => (t.pr ? gitLink("pull", t.pr.number, pullLabel(t.pr.number)) : "");
const title = (str, extra = "") => `<div class="spread"><h2>${h(str)}</h2>${extra}</div>`;

function heading(t) {
  const top = byId("detail-top");
  const key = [sig(t), taskJobLabel(t), app.expanded, app.inspecting, narrow()].join("/");
  if (key !== top.dataset.key) {
    const old = top.dataset.id;
    top.dataset.key = key;
    top.dataset.id = t.id;
    top.innerHTML = `<div class="detail-heading">
      <div class="spread">
        <div class="row title-tags">
          ${narrow() || app.expanded ? action("back", "返回", "back", "plain return") : ""}
          <span class="issue-id">${gitLink("issues", t.id, "#" + t.id)}</span>
          ${stateBadge(t)}
          ${t.version ? `<span class="version mono">v${t.version}</span>` : ""}
        </div>
        <div class="row detail-actions">
          ${button("permalink", "复制任务链接", "link")}
          ${!narrow() ? button("expand", app.expanded ? "退出阅读模式" : "展开详情", app.expanded ? "collapse" : "expand") : ""}
          ${button("task-menu", "更多任务操作", "more", "square", 'aria-haspopup="true"')}
        </div>
      </div>
      <h1>${h(t.title)}</h1>
      <div class="headline-meta"><span>${icon("clock", 14)}<time title="${stamp(t.updated)}" data-relative="${h(t.updated)}">${relative(t.updated)}</time>更新</span>
        ${app.project.autonomous || t.intent ? `<span>${icon("scope", 14)}${intentLabel(t.intent)}</span>` : ""}
        ${t.pull ? `<span>${icon("pull", 14)}${gitLink("pull", t.pull, pullLabel(t.pull))}</span>` : ""}
        ${t.tokens || t.missing ? `<span>${icon("layers", 14)}${h(tokenText(t))}</span>` : ""}
        ${t.dependencies.length ? `<span>${icon("branch", 14)}${t.dependencies.length} 个前置任务</span>` : ""}
      </div>
    </div><div class="detail-tabs" role="group" aria-label="详情栏目"><i class="indicator"></i>${Object.entries(
      tabNames,
    )
      .map(([k, v]) => `<button data-do="tab" data-tab="${k}">${v}</button>`)
      .join("")}</div>`;
    if (Number(old) !== t.id) appear($(".detail-heading", top), 5);
  }
  for (const btn of $$(".detail-tabs button", top))
    btn.setAttribute("aria-pressed", btn.dataset.tab === app.tab);
  updateDetailIndicator();
}
export function updateDetailIndicator() {
  const tabs = $(".detail-tabs");
  if (tabs) placeIndicator(tabs, $("[aria-pressed=true]", tabs));
}

function choices(s, canChoose) {
  if (!s?.design?.directions.length) return "";
  const picked = s.choice?.index ?? (canChoose ? app.choice : null);
  const locked = !!s.choice;
  return `<div class="choices" role="group" aria-label="页面候选方案">${s.design.directions
    .map((d, i) => {
      const marked = picked === i + 1;
      return `<div class="option ${marked ? "picked" : ""}">
      <button class="preview-card" data-do="${canChoose ? "option" : "preview"}" data-index="${i + 1}" ${canChoose ? `aria-pressed="${marked}"` : ""}>
        <span class="sample"><img alt="${h(d.label)}页面样例" src="data:image/svg+xml;base64,${h(d.image)}"></span>
        <span class="option-copy"><b>${h(d.label)}${canChoose ? `<span class="radio">${icon("check", 11)}</span>` : marked && locked ? icon("done", 16) : ""}</b>
        <span>${h(d.rationale)}</span></span>
      </button>
      ${button("preview", "放大查看" + d.label, "expand", "square mini zoom", `data-index="${i + 1}"`)}
    </div>`;
    })
    .join("")}</div>`;
}
function designDecision(s) {
  const design = s.design;
  return `<div class="design-decision">
    ${title("选择页面方向", action("compare", "并排查看", "columns", "plain compact-action"))}
    ${md(s.problem?.problem ?? s.goal)}
    ${choices(s, true)}
    <div class="button-row choice-buttons">${action("revise", "提出调整", "comment")}
      ${action("choose", "确认选择", "check", "affirm", app.choice ? "" : "disabled")}</div>
    ${more(
      "设计依据",
      meta([
        ["当前路径", h(design.currentPath)],
        ["提议", h(design.proposal)],
        ["对照方法", h(design.comparison)],
      ]) + bullets(s.problem?.observations),
    )}
  </div>`;
}
function questions(s) {
  if (!pending(s)) return "";
  return `<div class="decision">
   ${title("需要确认", `<span class="muted">${s.questions.length} 个问题</span>`)}
   ${s.questions.map((q, i) => `<div class="question"><span class="serial">${i + 1}</span>${md(q)}${action("answer", "答复", null, "link", `data-question="${i + 1}"`)}</div>`).join("")}
   ${s.questions.length > 1 ? `<div class="button-row">${action("answer", "逐项答复全部问题", "comment", "affirm")}</div>` : ""}
   </div>`;
}
function dependencies(t) {
  const entries = t.dependencies.map((id) => {
    const upstream = tasks().find((row) => row.id === id);
    const tag = t.confirmed.includes(id) ? "人工" : "Issue";
    return `<div class="dependency">
      <div>${upstream ? taskLink(id, upstream.title) : gitLink("issues", id, "#" + id)}<small>${tag}指定</small></div>
      ${upstream ? stateBadge(upstream) : '<span class="muted">未跟踪</span>'}
    </div>`;
  });
  const suggested = t.brief?.suggested.filter((n) => !t.dependencies.includes(n) && n !== t.id);
  if (suggested?.length)
    entries.push(`<p class="muted">建议前置任务 · ${suggested.map((i) => "#" + i).join("、")}</p>`);
  if (!entries.length) return "";
  return sub(
    "前置任务",
    entries.join(""),
    canDepend(t) ? action("depend", "调整依赖", null, "link") : "",
  );
}
function downstream(t) {
  const children = tasks().filter((row) => row.dependencies.includes(t.id) && row.id !== t.id);
  if (!children.length) return "";
  const rows = children.map(
    (row) => `<div class="dependency">${taskLink(row.id, row.title)}${stateBadge(row)}</div>`,
  );
  const label = "依赖此任务 · " + children.length;
  return rows.length > 3 ? more(label, rows.join("")) : sub(label, rows.join(""));
}
export function canDepend(t) {
  return (
    t &&
    t.status !== "done" &&
    !t.running &&
    !activeJob(t.id) &&
    !t.pending &&
    !t.recordedStatus &&
    !t.proposal
  );
}
export function canConfigureMcp(t) {
  return canDepend(t) && ["implement", "assess", "reframe", "sharpen"].includes(t.step);
}
function workerMcp(t) {
  const calls = (t.mcpRuns ?? []).map(
    (run) =>
      `<p class="prose">v${run.version} · ${run.repair ? "修复 " + run.repair : "实现"} · ${h(run.driver)} · ${h(run.servers.map((s) => s.name).join("、"))} · ${run.initialized ? run.calls.length + " 次请求" : "初始化失败"}</p>` +
      bullets(
        run.calls.map(
          (c) =>
            stamp(c.at, "short") +
            " · " +
            [c.server, c.tool].filter(Boolean).join(".") +
            " · " +
            ({ ok: "成功", denied: "已拒绝", interrupted: "中断", error: "失败" }[c.status] ??
              "未知"),
        ),
      ),
  );
  return sub(
    "Worker 工具",
    para(t.mcpText) + (calls.length ? more("MCP 调用记录", calls.join("")) : ""),
    canConfigureMcp(t) ? action("mcp", "配置 MCP", "controls", "link") : "",
  );
}
function execution(t) {
  if (!t.agentPreview) return "";
  const { stages, sourceLabels } = app.project;
  const describe = ({ driver, model, sources, error }) =>
    error
      ? h(error)
      : h(driver + "（" + sourceLabels[sources.driver] + "）") +
        "<br>" +
        h("模型 " + (model ?? "由驱动选择") + "（" + sourceLabels[sources.model] + "）") +
        "<br>" +
        h("命令来自" + sourceLabels[sources.command]);
  const warnings = t.preflight?.filter((row) => !row.ok || row.warning) ?? [];
  const current = meta(t.agentPreview.map((a) => [stages[a.stage], describe(a)]));
  const preflight = warnings.length
    ? alert(warnings.map((r) => stages[r.stage] + " · " + r.message).join("\n"))
    : t.preflight
      ? para(
          app.project.verify
            ? "当前服务已找到各阶段的执行程序。预检不调用模型。"
            : "当前服务已找到所需执行程序。未配置验收 Skill，将跳过独立验收。",
        )
      : "";
  const history = t.agentRuns?.length
    ? meta(
        t.agentRuns.map(({ stage, version, repair, agent }) => [
          stages[stage] + " · v" + version + (repair ? " · 修复 " + repair : ""),
          describe(agent),
        ]),
      )
    : para("暂无留存的执行配置");
  return more(
    "执行配置与来源",
    sub(
      "当前配置",
      preflight + current,
      app.project.manage && t.canConfigureAgent && !activeJob(t.id)
        ? action("agent", "修改执行配置", "controls", "link")
        : "",
    ) + sub("派发历史", history),
  );
}
function context(t) {
  const data = meta([
    ["分支", codeValue(t.branch)],
    ["基线提交", codeValue(t.base, true)],
    ["当前提交", codeValue(t.head, true)],
    ["工作目录", codeValue(t.worktree)],
    ["创建时间", stamp(t.start)],
    ["更新时间", stamp(t.updated)],
    ["修复轮次", format(t.repairs) + " / " + app.project.maxRepairs],
    ["Worker 工具", h(t.mcpText)],
    ["Token 用量", format(t.tokens) + (t.missing ? " · " + Number(t.missing) + " 次未上报" : "")],
    ["任务历时", duration(t.start, t.end) + "（截至上次更新）"],
    ["任务修订", "r" + t.revision],
    [
      "人工用时",
      t.trial?.humanMinutes !== undefined ? format(t.trial.humanMinutes) + " 分钟" : "未记录",
    ],
  ]);
  return `<div class="context">${execution(t)}${more("运行信息", data)}
    <div class="tail-actions">${action("record", "记录用时", "clock", "plain")}
    ${action("task-command", "终端命令", "terminal", "plain")}</div></div>`;
}

function ruleInfo(rule) {
  return `${para(rule.summary)}${rule.approvedAt ? alert("已于 " + stamp(rule.approvedAt) + " 确认", "done", "done") : ""}
    ${rule.reasons?.length ? alert(rule.reasons.join("\n")) : ""}
    ${rule.changes
      .map(
        (change) => `<div class="rule"><code>${h(change.path)}</code>
      ${para(change.description)}<small>${h(change.requirementIds.join(" · "))}${change.relaxes ? " · 提示可能放宽断言" : ""}</small></div>`,
      )
      .join("")}
    ${rule.problem ? alert(rule.problem, "error", "alert") : ""}
    ${
      rule.token
        ? `<div class="button-row">${rule.patch ? action("diff", "核对补丁", "code", "primary") : ""}
      ${action("reject", "驳回重做", null)}</div>`
        : ""
    }`;
}

function runTime(t) {
  const run = t.pending;
  const limit = run.timeoutSeconds;
  const remaining = limit
    ? `<span>预计剩余 <time class="mono" data-remaining>--:--</time></span>`
    : "";
  const coverage = app.data.coverage?.find((row) => row.id === t.id);
  const progress =
    run.kind === "check" && t.step === "check"
      ? "本轮检查已通过 " +
        (t.checks?.items.filter((i) => i.status === "passed").length ?? 0) +
        " / " +
        app.project.checks.length
      : coverage
        ? coverage.reported
          ? "执行器自报已核对 " + coverage.reported + " / " + coverage.total + " 项要求，待正式验证"
          : "共 " + coverage.total + " 项要求，等待执行器上报进度"
        : "";
  return `<div class="run-time">
    <div class="spread">
      <span class="row">${icon("clock", 15)}已运行 ${elapsed(run.dispatchedAt)}</span>
      ${limit ? `<span class="limit">时限 <span class="mono">${clockLabel(limit)}</span></span>` : ""}
    </div>
    ${limit ? `<progress aria-label="已用时间占单步时限的比例" value="0" max="${limit}"></progress>` : ""}
    ${remaining || progress ? `<div class="spread run-estimate">${remaining}<span>${h(progress)}</span></div>` : ""}
    <div class="spread"><small>${stamp(run.dispatchedAt, "second")} 派发</small>${logs("pending", "查看实时输出")}</div>
    </div>`;
}

function handoff(t) {
  const info = t.handoff;
  if (!info) return "";
  const findingRows = (t.feedback?.findings ?? [])
    .map((f, i) =>
      more(
        "待修复 " + (i + 1) + " · " + f.actual.slice(0, 100),
        meta([
          ["定位与复现", h(f.steps)],
          ["预期", h(f.expected)],
          ["实际", h(f.actual)],
        ]),
        i === 0,
      ),
    )
    .join("");
  return sub(
    "人工接手",
    meta([
      ["任务目录", codeValue(t.worktree)],
      ["工作分支", codeValue(t.branch)],
      ["记录提交", codeValue(t.head, true)],
      [t.feedback?.stage === "verify" ? "验收报告" : "审查报告", codeValue(info.report)],
    ]) +
      para(info.next) +
      findingRows,
  );
}
function statusPanel(t) {
  const request = activeJob(t.id);
  if (request && !t.running && t.status === "queued")
    return (
      alert(
        request.stopping
          ? "正在停止派发"
          : request.submitting
            ? "正在提交任务…"
            : request.action === "sync"
              ? "正在同步任务"
              : "已提交，正在同步或等待执行槽位。",
        "running",
        "clock",
      ) + action("job-details", "查看执行记录", "history")
    );
  if (t.running || t.recovery) {
    const run = t.pending;
    const step = run && activeStep(t);
    const terminate = step
      ? step.terminating
        ? action("terminate", "正在终止…", "running", "secondary", "disabled")
        : action("terminate", "强制终止当前步骤", "stop", "secondary error-color")
      : "";
    return `${title(t.running ? t.phase + "进行中" : "等待恢复", terminate)}
      ${t.recovery ? alert(t.message) : ""}
      ${t.running && run?.dispatchedAt ? runTime(t) : ""}
      ${
        run
          ? meta([
              ["当前操作", h(run.checkName || t.phase)],
              ["取证目录", codeValue(run.dir)],
            ])
          : ""
      }
      ${run && (!t.running || !run.dispatchedAt) ? logs("pending", "查看执行输出") : ""}
      ${!t.running && t.status === "queued" ? job("run", "继续执行") : ""}`;
  }
  if (t.recordedStatus) return alert(t.message, "error", "alert") + job("sync", "重新同步");
  switch (t.status) {
    case "decision":
      if (t.proposal) return title("核对验证规则") + ruleInfo(t.proposal);
      if (t.brief)
        return (
          questions(t.brief) +
          (t.brief.design?.directions.length && !t.brief.choice ? designDecision(t.brief) : "")
        );
      return alert(t.message);
    case "incomplete":
    case "manual":
      return (
        alert(t.message, "error", "alert") +
        handoff(t) +
        (t.proposal ? ruleInfo(t.proposal) : "") +
        `<div class="button-row">${action("retry", "修复后重试", "reset", "primary")}</div>`
      );
    case "waiting":
    case "paused":
      return (
        alert(t.message || t.label, "waiting", "clock") +
        dependencies(t) +
        `<div class="button-row">${job("sync", "重新同步")}</div>`
      );
    case "queued":
      return (
        (t.preflight?.some((r) => !r.ok)
          ? alert(
              "执行器预检未通过 · " +
                t.preflight
                  .filter((r) => !r.ok)
                  .map((r) => app.project.stages[r.stage])
                  .join("、") +
                "。请查看「执行配置与来源」。",
            )
          : "") +
        alert(t.message || "任务已排队，下一阶段为“" + t.phase + "”。", "running", "clock") +
        (t.step === "implement" && t.worker?.blocked
          ? alert("上次实现的改动已保留。启动时会再次核对文件，再由执行器继续处理。")
          : "") +
        `<div class="button-row">${job("run", app.project.autonomous ? "执行到就绪" : "执行此任务")}${["assess", "reframe", "sharpen"].includes(t.step) ? job("plan", "仅做规划") : ""}</div>`
      );
    default:
      return "";
  }
}

function findings(rows) {
  return (rows ?? [])
    .map((r, i) =>
      more(
        "复现 " + (i + 1) + " · " + r.steps,
        meta([
          ["步骤", h(r.steps)],
          ["预期", h(r.expected)],
          ["实际", h(r.actual)],
        ]),
      ),
    )
    .join("");
}
function observations(r, shownInHandoff = false) {
  return (
    (shownInHandoff ? "" : sub("发现的问题", findings(r.findings))) +
    sub("未覆盖", bullets(r.gaps)) +
    sub("风险", bullets(r.risks))
  );
}
function feedback(f) {
  return f
    ? sub("修复反馈", para(f.summary) + findings(f.findings) + checks(f.checks, false)) +
        (f.gaps?.length ? sub("下次审查需复核", bullets(f.gaps)) : "")
    : "";
}
function checks(items, current = true) {
  if (!items?.length) return "";
  return items
    .map((c, i) =>
      more(
        c.name,
        meta([
          ["退出码", c.code == null ? "—" : String(c.code)],
          ["取证目录", codeValue(c.dir)],
        ]) +
          (c.output ? `<pre class="console">${h(c.output)}</pre>` : "") +
          (current ? logs(i, "查看检查日志") : ""),
        c.status !== "passed",
        verdict(c.status),
      ),
    )
    .join("");
}
function ci(items) {
  if (!items) return "";
  return sub(
    "远端必需检查",
    items.length
      ? items
          .map((c) =>
            more(
              c.name,
              para(c.description || c.state) + (c.link ? external(c.link, "打开检查详情") : ""),
              false,
              c.passed
                ? verdict("passed")
                : `<span class="result ${c.bucket === "pending" ? "waiting" : "error"}">${h(c.state)}</span>`,
            ),
          )
          .join("")
      : para("没有返回必需检查。"),
  );
}
function proofRows(s, verification) {
  if (!s?.requirements.length) return "";
  const observed = new Map(verification?.items.map((item) => [item.id, item]));
  return `<div class="proof-list">${s.requirements
    .map((r, i) => {
      const result = observed.get(r.id);
      const name = r.criterion.split("\n")[0];
      return `<details class="proof-row" ${result && result.status !== "passed" ? "open" : ""}>
      <summary><span class="rid">${h(r.id)}</span>
      <span class="criterion-title">${h(name)}</span>${verdict(result?.status)}${icon("down", 14)}</summary>
      <div class="fold">${i === 0 || r.criterion !== name ? para(r.criterion) : ""}${meta([
        ["验收方法", h(r.method)],
        ["实际操作", h(result?.method)],
        ["观测结果", h(result?.observed)],
        ["证据", h(result?.evidence)],
      ])}</div>
    </details>`;
    })
    .join("")}</div>`;
}

function gate(t) {
  const pr = t.pr;
  const warning = app.data.warning || t.mergeWarning;
  const msg =
    t.status === "done"
      ? "该任务已合并至 " + app.project.base + "。"
      : t.status === "ready"
        ? (t.verificationSkipped ? "仓库检查和独立审查已通过。" : "本地验收已通过。") +
          "合并前请再次核对远端检查和提交。"
        : t.status === "pending"
          ? t.message || "等待远端检查完成。"
          : null;
  const linked = pr && app.project.links?.pull;
  return (
    (warning ? alert(warning, "attention", "alert") : "") +
    (msg ? alert(msg, tone(t), toneIcon[tone(t)]) : "") +
    (pr
      ? sub(
          app.project.forge === "gitlab" ? "合并请求" : "拉取请求",
          meta([
            [
              pullLabel(),
              prLink(t) +
                " · " +
                (pr.state === "merged"
                  ? "已合并"
                  : pr.state === "closed"
                    ? "已关闭"
                    : pr.draft
                      ? "草稿"
                      : "开放"),
            ],
            ["目标分支", h(pr.base)],
            [pullLabel() + " 提交", codeValue(pr.head, true)],
            ["合并时间", pr.mergedAt ? stamp(pr.mergedAt) : ""],
          ]) +
            `<div class="button-row">${linked ? `<a class="primary" href="${h(linked + pr.number)}" target="_blank" rel="noopener noreferrer">打开 ${pullLabel()} ${icon("external", 14)}</a>` : ""}
    ${t.status === "done" ? action("record", "记录复盘", "chart") : job("sync", "同步状态")}</div>`,
        )
      : para("尚未关联 " + pullLabel() + "。")) +
    ci(t.ci) +
    (t.status === "ready" || t.status === "done"
      ? sub("本地验收", para(t.verification?.summary) + go("proof", "查看全部证据"))
      : "") +
    (app.project.example && t.status === "ready" && !warning
      ? more(
          "在临时仓库手动合并",
          para(
            "核对证据后，在终端执行下面的命令。它只更新这个临时仓库的本地 PR。回到这里同步状态，或执行一轮以继续处理后续任务。",
          ) + command("node " + quote(app.project.root + "/../merge.mjs") + " " + t.id),
        )
      : "")
  );
}
const stageHelp = [
  "完成需求分析后，这里会显示目标、问题与候选方案。",
  "确认需求并完成前置任务后，执行器会在独立工作目录中实现改动。",
  "代码实现后会按配置运行仓库检查。失败时可在这里查阅输出。",
  "独立审查会核对改动范围、复现过程和潜在回归。",
  "独立验收会逐项核对任务说明，并保存观测结果和证据。",
  "完成本地核对和远端必需检查后，由你在代码托管平台合并改动。",
];
function summaryFor(t, index) {
  const s = t.brief;
  switch (index) {
    case 0:
      return (
        (s
          ? sub(
              "任务目标",
              md(s.goal) +
                (s.choice
                  ? `<div class="row picked-summary">${icon("done", 15)}已选方向 · ${h(s.choice.label)}</div>`
                  : ""),
              go("brief", "完整说明"),
            ) + sub("改动范围", mdList(s.scope))
          : sub("原始需求", t.issue.body ? md(t.issue.body) : para(t.issue.title))) +
        (t.directionRequest ? sub("上次调整意见", md(t.directionRequest.reason)) : "")
      );
    case 1:
      return (
        (t.worker ? sub("实现摘要", para(t.worker.summary), logs("worker")) : "") +
        (t.worker?.blocked && t.status === "queued"
          ? sub("上次实现报告的缺口", bullets(t.worker.blocked.gaps))
          : "") +
        sub(
          "提交与工作目录",
          meta([
            ["工作分支", codeValue(t.branch)],
            ["基线提交", codeValue(t.base, true)],
            ["当前提交", codeValue(t.head, true)],
            ["工作目录", codeValue(t.worktree)],
          ]),
        ) +
        feedback(t.feedback)
      );
    case 2:
      return (
        (t.maintenance?.afterReview === false
          ? sub("验证规则变更", ruleInfo(t.maintenance), logs("maintain"))
          : "") +
        (t.checks
          ? sub("本地检查", checks(t.checks.items), verdict(t.checks.status))
          : sub("已配置的检查", bullets(app.project.checks))) +
        (t.pr
          ? sub(
              "草稿发布",
              meta([
                [app.project.forge === "gitlab" ? "合并请求" : "拉取请求", prLink(t)],
                [
                  "状态",
                  t.pr.draft
                    ? "草稿"
                    : t.pr.state === "merged"
                      ? "已合并"
                      : t.pr.state === "closed"
                        ? "已关闭"
                        : "已发布",
                ],
              ]),
            )
          : "") +
        (t.feedback?.checks ? feedback(t.feedback) : "")
      );
    case 3: {
      const r = t.review;
      return (
        (t.maintenance && t.maintenance.afterReview !== false
          ? sub("验证规则变更", ruleInfo(t.maintenance), logs("maintain"))
          : "") +
        (r
          ? sub("审查结论", para(r.summary), verdict(r.status)) +
            observations(r, t.handoff?.needsCommit && t.feedback?.stage === "review") +
            sub("测试路径", findings(r.probes)) +
            sub("关联功能", bullets(r.features)) +
            logs("review", "查看审查日志")
          : "")
      );
    }
    case 4: {
      const v = t.verification;
      if (t.verificationSkipped)
        return sub("验收结论", para(v.summary) + go("proof", "查看检查与审查记录"));
      return (
        (v
          ? sub("验收结论", para(v.summary), verdict(v.status)) +
            observations(v, t.handoff?.needsCommit && t.feedback?.stage === "verify")
          : "") +
        sub("逐项证据", proofRows(s, v), go("proof", "汇总核对")) +
        (v ? logs("verify", "查看验收日志") : "")
      );
    }
    case 5:
      return gate(t);
  }
}
function stage(t) {
  const i = app.step;
  const current = t.stage === i;
  const state = phaseState(t, i);
  const heading = `<div class="selected-stage ${state}"><span class="glyph">${icon(stageIcons[i], 17)}</span>
    <div><h2>${h(phaseName(t, i))}</h2><small>第 ${i + 1} / 6 阶段</small></div>
    <span class="phase-state">${dot(state)}${h(phaseLabel(t, i))}</span></div>`;
  const nav = `<div class="stage-nav">
    ${action("step", "上一阶段", "prev", "plain", `data-step="${i - 1}" ${i === 0 ? "disabled" : ""}`)}
    ${current ? "" : action("step", "回到当前阶段", "scope", "plain", `data-step="${t.stage}"`)}
    ${action("step", "下一阶段", "next", "plain", `data-step="${i + 1}" ${i === 5 ? "disabled" : ""}`)}
  </div>`;
  return (
    (current && t.status === "decision" && !t.running ? "" : heading) +
    (current && t.maintenanceContext
      ? sub(
          "维护验证规则",
          para(t.maintenanceContext.reason + "。" + t.maintenanceContext.next + "。") +
            para(t.ruleRequest),
        )
      : "") +
    (current ? statusPanel(t) : "") +
    (!current && state === "later" && t.status !== "done"
      ? para(i === 4 && !app.project.verify ? "未配置验收 Skill，将跳过独立验收。" : stageHelp[i])
      : "") +
    (i === 1 || (i === 0 && current && app.project.mcp.length) ? workerMcp(t) : "") +
    summaryFor(t, i) +
    (current && ["waiting", "paused"].includes(t.status) ? "" : dependencies(t)) +
    downstream(t) +
    context(t) +
    nav
  );
}

function versionControl(t, s) {
  if (!t.version) return "";
  const n = s?.version ?? t.version;
  return `<div class="version-switch">
    <span>${s?.version === t.brief?.version && s ? "当前说明" : "历史说明"} <b class="mono">v${n}</b> / ${t.version}</span>
    <div class="row">${button("version", "上一版", "prev", "square mini", `data-version="${n - 1}" ${n <= 1 ? "disabled" : ""}`)}
    ${button("version", "下一版", "next", "square mini", `data-version="${n + 1}" ${n >= t.version ? "disabled" : ""}`)}
    ${t.brief && n !== t.version ? action("version", "回到最新", null, "link", `data-version="${t.version}"`) : ""}
    ${s && t.version > 1 ? action("version-diff", "对比", "columns", "link") : ""}</div>
  </div>`;
}
function brief(t) {
  const s = app.readingVersion ?? t.brief;
  const header = versionControl(t, s);
  if (!s)
    return (
      (t.version
        ? alert("当前说明正在重新生成，可查阅上一版。", "waiting") +
          action(
            "version",
            "查看 v" + t.version,
            "history",
            "secondary",
            `data-version="${t.version}"`,
          )
        : alert("尚未完成规划，先查看原始 Issue。", "waiting")) +
      sub(
        "Issue #" + t.id,
        para(t.issue.title) + (t.issue.body ? md(t.issue.body) : para("无正文")),
      ) +
      dependencies(t)
    );
  const origin = s.original;
  const revised = origin.title !== s.issue.title || origin.body !== s.issue.body;
  return (
    header +
    (s.version !== t.brief?.version
      ? alert("仅查阅此版本，当前执行仍以最新说明为准。", "waiting")
      : "") +
    sub("任务目标", md(s.goal)) +
    more(
      "原始 Issue #" + t.id,
      para(origin.title) + (origin.body ? md(origin.body) : para("无正文")),
    ) +
    (revised
      ? more("修订后的 Issue", para(s.issue.title) + (s.issue.body ? md(s.issue.body) : ""))
      : "") +
    sub("改动范围", bullets(s.scope)) +
    sub("不在范围内", bullets(s.nonGoals)) +
    sub("待确认问题", bullets(s.questions)) +
    sub(
      "已确认事项",
      s.answers
        .map(
          (a, i) =>
            `<div class="answer"><b>D${i + 1} · ${h(a.questions.join(" / "))}</b>${md(a.answer)}</div>`,
        )
        .join(""),
    ) +
    (s.design
      ? sub(
          "页面方案" + (s.choice ? " · 已选" + s.choice.label : ""),
          para(s.problem?.problem) +
            md(s.design.proposal) +
            choices(s, false) +
            more(
              "设计依据",
              meta([
                ["页面", h(s.design.page)],
                ["当前路径", h(s.design.currentPath)],
                ["对照方法", h(s.design.comparison)],
              ]) + bullets(s.problem?.observations),
            ),
          action("compare", "并排查看", "columns", "link"),
        )
      : "") +
    sub(
      "验收条件",
      s.requirements
        .filter((r) => r.id !== "I0" && r.id !== "R0")
        .map(
          (r) =>
            `<div class="spec-rule"><span class="rid">${h(r.id)}</span><div>${para(r.criterion)}<small>${h(r.method)}</small></div></div>`,
        )
        .join(""),
    ) +
    sub("参考文件", bullets(s.sources)) +
    (s.dependencies.length
      ? sub("该版依赖", s.dependencies.map((id) => taskLink(id)).join(" "))
      : "") +
    meta([
      ["基线提交", codeValue(s.base, true)],
      ["来源提交", codeValue(s.sourceHead, true)],
    ])
  );
}
function proof(t) {
  const v = t.verificationSkipped ? undefined : t.verification,
    r = t.review;
  const passed = v?.items.filter((i) => i.status === "passed").length ?? 0;
  const total = t.brief?.requirements.length ?? 0;
  return (
    `<div class="evidence-heading"><div>${title("验收覆盖")}<p class="muted">${t.verificationSkipped ? h(t.verification.summary) : total ? `${passed} / ${total} 条要求已通过` : "尚无任务说明"}</p></div>
    ${action("audit", "核对存档", "verify")}</div>` +
    (t.mergeWarning ? alert(t.mergeWarning) : "") +
    (t.recordedStatus ? alert(t.message) : "") +
    (t.verificationSkipped
      ? ""
      : (v ? para(v.summary) + observations(v) : alert("尚未生成独立验收报告。", "waiting")) +
        proofRows(t.brief, v)) +
    (v ? logs("verify", "查看验收日志") : "") +
    (t.checks ? sub("仓库检查", checks(t.checks.items), verdict(t.checks.status)) : "") +
    (t.maintenance ? sub("验证规则变更", ruleInfo(t.maintenance), logs("maintain")) : "") +
    (r
      ? sub(
          "独立审查",
          para(r.summary) + observations(r) + findings(r.probes) + logs("review", "查看审查日志"),
          verdict(r.status),
        )
      : "") +
    ci(t.ci) +
    meta([
      ["基线提交", codeValue(t.base, true)],
      ["验证提交", codeValue(v?.head, true)],
      ["任务版本", v ? "v" + v.version : ""],
    ])
  );
}

export function splitEvent(ev) {
  const index = ev.detail.indexOf(" · /");
  const message = index < 0 ? ev.detail : ev.detail.slice(0, index);
  return {
    message: message
      .replace(/^(启动 )([a-z]+)$/, (_, prefix, key) => prefix + (app.project.stages[key] ?? key))
      .replace(
        /^(审查|验收|检查) (passed|failed|incomplete)/,
        (_, name, value) => name + " " + verdicts[value][1],
      ),
    path: index < 0 ? null : ev.detail.slice(index + 3),
  };
}
function history(t) {
  const records = new Map((t.coordination ?? []).map((r) => [r.trigger, r]));
  let day;
  const items = t.history
    .toReversed()
    .map((e, i) => {
      const date = stamp(e.at).split(" ")[0];
      const { message, path } = splitEvent(e);
      const html = `${day !== date ? `<li class="history-date">${h(date)}</li>` : ""}
    <li class="event ${!i ? "latest" : ""}" tabindex="-1" data-event-id="${e.id}" data-event="${h(e.step)}" data-sequence="${t.history.length - i}">
      <div class="event-label"><time title="${stamp(e.at)}">${stamp(e.at, "second")}</time>
       <span>${h(app.project.stages[e.step] ?? e.step)}</span>${e.version ? `<button data-do="version" data-version="${e.version}" class="link mono">v${e.version}</button>` : ""}</div>
      ${para(message)}
      ${path ? more("取证位置", codeValue(path)) : ""}
      ${records.has(e.id) ? coordinationRecord(records.get(e.id)) : ""}
    </li>`;
      day = date;
      return html;
    })
    .join("");
  return (
    title("活动记录", `<span class="muted">${t.history.length} 条 · 最新在前</span>`) +
    (items ? `<ol class="timeline">${items}</ol>` : para("还没有记录。"))
  );
}
let lastView = "";
let lastContent = "";
let waitingForDetail = false;
export function renderDetail() {
  const current = selected();
  if (!current) return;
  heading(current);
  const body = byId("detail-body");
  const view = [
    current.id,
    app.tab,
    app.tab === "stage" ? app.step : "",
    app.tab === "brief" ? app.readingVersion?.version : "",
  ].join("/");
  const loading = !app.detail || sig(app.detail) !== sig(current);
  body.setAttribute("aria-busy", loading && !app.detailError);
  // Keep the previous document in place while a fresh revision of this
  // task loads. A temporary spinner would reset scroll and disclosure state.
  if (loading && !app.detailError && view === lastView && app.detail?.id === current.id) return;
  const related = tasks()
    .filter((row) => row.dependencies.includes(current.id) || current.dependencies.includes(row.id))
    .map((row) => sig(row) + taskJobLabel(row));
  const step = activeStep(current);
  const next = [
    view,
    taskJobLabel(current),
    activeJob()?.action,
    activeJob(current.id)?.id,
    activeJob(current.id)?.stopping,
    step?.run,
    step?.terminating,
    app.data.coverage?.find((row) => row.id === current.id)?.reported,
    JSON.stringify(app.detail?.preflight),
    app.tab === "history" ? JSON.stringify(app.detail?.coordination) : "",
    sig(app.detail),
    app.detail?.proposal?.problem,
    sig(current),
    app.detailError,
    app.data.warning,
    ...related,
  ].join("/");
  if (lastContent === next) return;
  const was = lastView;
  const top = body.scrollTop;
  const same = was === view;
  const key = (el) =>
    (el.closest("[data-sequence]")?.dataset.sequence ?? "") +
    ":" +
    ($("summary", el)?.textContent ?? "");
  const open = same ? new Map($$("details", body).map((el) => [key(el), el.open])) : new Map();
  const focused = document.activeElement;
  const priorFocus = same && body.contains(focused) ? focused : null;
  const anchor =
    same && app.tab === "history" && top > 0
      ? $$("[data-sequence]", body).find(
          (row) => row.offsetTop + row.offsetHeight > body.offsetTop + top,
        )
      : null;
  const offset = anchor ? anchor.offsetTop - top : 0;
  let content;
  if (app.detailError)
    content = empty(
      "alert",
      "任务详情暂不可用",
      app.detailError,
      action("refresh", "重试", "refresh"),
    );
  else if (!app.detail || sig(app.detail) !== sig(current)) content = loader("读取任务详情…");
  else content = { stage, brief, proof, history }[app.tab](app.detail);
  body.innerHTML = `<div class="reader">${app.tab === "brief" ? `<h2 class="offscreen">任务说明</h2>` : ""}${content}</div>`;
  if (current.running) refreshElapsed(body);
  if (!loading && (!same || waitingForDetail)) appear(body.firstElementChild, 6);
  waitingForDetail = loading;
  let focus;
  if (same)
    for (const el of $$("details", body)) {
      const name = key(el);
      if (open.has(name)) el.open = open.get(name);
      if (priorFocus?.tagName === "SUMMARY" && key(priorFocus.parentNode) === name)
        focus = $("summary", el);
    }
  if (priorFocus?.dataset.do)
    focus = $$("[data-do]", body).find(
      (el) => JSON.stringify(el.dataset) === JSON.stringify(priorFocus.dataset),
    );
  focus?.focus({ preventScroll: true });
  const row = anchor && $('[data-sequence="' + anchor.dataset.sequence + '"]', body);
  if (row || top) body.scrollTop = row ? row.offsetTop - offset : same ? top : 0;
  lastView = view;
  lastContent = next;
}
let reading = 0;
export function detailAction(action, el, hooks) {
  const t = app.detail;
  if (action === "evidence-event") {
    const row = $(
      ".event[data-event-id='" + Number(el.dataset.eventId) + "']",
      byId("detail-body"),
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
    return true;
  }
  if (action === "option") {
    if (!isCurrent()) {
      toast("请先刷新任务状态。", "info");
      return true;
    }
    app.choice = Number(el.dataset.index);
    $$(".preview-card", byId("detail-body")).forEach((btn) => {
      const active = Number(btn.dataset.index) === app.choice;
      btn.setAttribute("aria-pressed", active);
      btn.closest(".option").classList.toggle("picked", active);
    });
    const confirm = $("[data-do=choose]", byId("detail-body"));
    if (confirm) confirm.disabled = false;
    return true;
  }
  if (action === "version") {
    const version = Number(el.dataset.version);
    const token = ++reading;
    const update = (s) => {
      if (token !== reading || t !== app.detail) return;
      app.readingVersion = s;
      app.tab = "brief";
      hooks.putRoute();
      renderDetail();
    };
    if (t.brief?.version === version) update(null);
    else
      api(`tasks/${t.id}/versions/${version}`)
        .then(update)
        .catch((e) => toast(e.message, "error"));
    return true;
  }
  return false;
}
