import {
  $,
  $$,
  app,
  activeStep,
  byId,
  selected,
  tasks,
  h,
  icon,
  button,
  stamp,
  format,
  stateBadge,
  loader,
  jobNames,
  jobName,
  jobs,
  submitJobs,
  activeJob,
  pullLabel,
  stageNames,
  bot,
  copyButton,
  copy,
  command,
  quote,
  api,
  toast,
  isCurrent,
  jobActive,
  sig,
  elapsed,
  refreshElapsed,
  duration,
  appear,
} from "./common.js";
import { sorts, filters, resetFilters, countsForMenu, searchable } from "./queue.js";
import { canDepend, canConfigureMcp } from "./inspector.js";

const pop = byId("popover"),
  modal = byId("modal");
let opener = null;
const menuItem = (key, name, text = "", data = "", on = false, sub = "") =>
  `<button data-do="${key}" ${data} ${on ? 'class="on"' : ""}>${name ? icon(name) : ""}<span>${h(text)}${sub ? `<small>${h(sub)}</small>` : ""}</span>${on ? icon("check", 15) : ""}</button>`;
function menuContent(which) {
  const p = app.project;
  if (which === "filters") {
    const { statuses, stages } = countsForMenu();
    const group = (name, options) =>
      `<div class="filter-group" role="group" aria-label="${name}"><div class="group-title">${name}</div>${options}</div>`;
    function option(key, field, value, label, counts, active) {
      return `<button data-do="${key}" data-${field}="${value}" aria-pressed="${active}">
        <span>${h(label)}</span>${counts ? `<small>${counts[value] ?? 0}</small>` : ""}${active ? icon("check", 14) : ""}</button>`;
    }
    return (
      group(
        "任务状态",
        Object.entries({ "": "不限状态", running: "运行中", ...p.statuses })
          .map(([key, label]) =>
            key === "running"
              ? option("status", "status", key, label, statuses, app.filter === "running")
              : option(
                  "status",
                  "status",
                  key,
                  label,
                  statuses,
                  app.status === key && app.filter === "all",
                ),
          )
          .join(""),
      ) +
      group(
        "当前执行阶段",
        ["不限阶段", ...stageNames]
          .map((label, index) => {
            const key = index ? String(index - 1) : "";
            return option("stage-filter", "stage", key, label, stages, key === app.stageFilter);
          })
          .join(""),
      ) +
      group(
        "排序方式",
        Object.entries(sorts)
          .map(([key, label]) => option("sort", "sort", key, label, null, key === app.sort))
          .join(""),
      )
    );
  }
  if (which === "task-menu") {
    const t = app.detail;
    return (
      (t?.intent === "until-ready" && !["done", "ready"].includes(t.status)
        ? menuItem("pause-task", "pause", "暂停持续执行")
        : "") +
      (t && !t.running && !activeJob(t.id) ? menuItem("record", "clock", "记录用时与复盘") : "") +
      (canDepend(t) ? menuItem("depend", "branch", "调整前置依赖") : "") +
      (p.manage && t?.canConfigureAgent && !activeJob(t.id)
        ? menuItem("agent", "controls", "修改执行配置")
        : "") +
      (canConfigureMcp(t) ? menuItem("mcp", "controls", "配置 Worker MCP") : "") +
      menuItem("audit", "verify", "核对留存证据") +
      "<hr>" +
      menuItem("task-command", "terminal", "任务命令") +
      menuItem("permalink", "link", "复制任务链接")
    );
  }
  return (
    `<h3>${p.manage ? "运行操作" : "只读模式 · 复制命令"}</h3>` +
    menuItem(
      "intake",
      "plus",
      "按编号领取 Issue",
      "",
      false,
      "首次领取时设置执行器、模型和 Worker MCP",
    ) +
    (jobs().length
      ? menuItem(
          "job-details",
          "history",
          "执行记录",
          "",
          false,
          jobActive()
            ? jobs().filter((j) => !j.finished).length + " 项操作进行中"
            : jobName(jobs()[0]) + " · " + stamp(jobs()[0].started, "short"),
        )
      : "") +
    "<hr>" +
    (activeJob()
      ? ""
      : menuItem(
          "job",
          "refresh",
          jobNames.sync,
          'data-job="sync"',
          false,
          "更新 Issue、依赖和 " + pullLabel(),
        ) +
        menuItem(
          "job",
          "sheet",
          jobNames.plan,
          'data-job="plan"',
          false,
          "生成任务说明与候选方案",
        ) +
        menuItem("job", "play", jobNames.run, 'data-job="run"', false, "同步并执行可运行的任务") +
        menuItem(
          "job",
          "activity",
          jobNames.watch,
          'data-job="watch"',
          false,
          "每 " + p.pollSeconds + " 秒同步一次",
        ) +
        menuItem("job", "tests", "环境自检", 'data-job="doctor"')) +
    "<hr>" +
    menuItem("terminal", "terminal", "常用命令") +
    menuItem("project", "repo", "仓库设置")
  );
}
export function closeMenu() {
  if (pop.matches(":popover-open")) pop.hidePopover();
}
pop.addEventListener("toggle", () => {
  if (pop.matches(":popover-open")) return;
  opener?.setAttribute("aria-expanded", "false");
  opener = null;
});
export function openMenu(which, el) {
  const same = opener === el && pop.matches(":popover-open");
  closeMenu();
  if (same) return;
  opener = el;
  el.setAttribute("aria-expanded", "true");
  pop.className = which + "-popup";
  pop.setAttribute("aria-label", el.getAttribute("aria-label") || el.textContent.trim());
  pop.innerHTML = menuContent(which);
  const rect = el.getBoundingClientRect();
  pop.showPopover();
  pop.style.top =
    Math.max(9, Math.min(innerHeight - pop.offsetHeight - 10, rect.bottom + 8)) + "px";
  pop.style.left =
    Math.max(9, Math.min(innerWidth - pop.offsetWidth - 9, rect.right - pop.offsetWidth)) + "px";
  $("button", pop)?.focus({ preventScroll: true });
  pop.scrollTop = 0;
}
pop.addEventListener("keydown", (e) => {
  if (["ArrowLeft", "ArrowRight"].includes(e.key) && pop.classList.contains("filters-popup")) {
    e.preventDefault();
    const columns = $$(".filter-group", pop);
    const index = columns.indexOf(e.target.closest(".filter-group"));
    const next =
      columns[(index + (e.key === "ArrowRight" ? 1 : -1) + columns.length) % columns.length];
    ($('[aria-pressed="true"]', next) ?? $("button", next))?.focus();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Escape"].includes(e.key)) return;
  e.preventDefault();
  if (e.key === "Escape") {
    closeMenu();
    opener?.focus();
    return;
  }
  const all = $$("button", pop);
  all[
    (all.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1) + all.length) %
      all.length
  ].focus();
});

let context = null;
let logTimer;
let locked = false;
function show(header, content, options = {}) {
  clearTimeout(logTimer);
  context = options;
  modal.className = options.size ?? "";
  modal.innerHTML = `<div class="modal-head"><h2 id="modal-title">${h(header)}</h2>
    <div class="row"><small id="copied" role="status"></small>${button("close", "关闭", "close")}</div></div>
    <div class="modal-body">${content}</div>`;
  if (!modal.open) modal.showModal();
  else {
    ($("[autofocus]", modal) ?? $(".modal-head button", modal)).focus({ preventScroll: true });
    appear($(".modal-body", modal), 5);
  }
  $(".modal-body", modal).scrollTop = 0;
  return context;
}
function hide() {
  if (!locked) modal.close();
}
modal.addEventListener("cancel", (e) => {
  if (locked) e.preventDefault();
});
modal.addEventListener("close", () => {
  if (!modal.open) {
    clearTimeout(logTimer);
    context = null;
  }
});
modal.addEventListener("click", (e) => {
  if (e.target !== modal) return;
  const rect = modal.getBoundingClientRect();
  if (e.clientX < rect.x || e.clientY < rect.y || e.clientX > rect.right || e.clientY > rect.bottom)
    hide();
});
export function shortcuts(event) {
  if (!context) return;
  if (context.mode === "preview" && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
    event.preventDefault();
    movePreview(event.key === "ArrowRight" ? 1 : -1);
  }
}
const pair = (name, value) => `<div><dt>${h(name)}</dt><dd>${h(value)}</dd></div>`;
const item = (name, content) =>
  `<section class="dialog-section"><h3>${h(name)}</h3>${content}</section>`;
const note = (value, color = "waiting") =>
  `<div class="callout ${color}">${icon("info")}<p>${h(value)}</p></div>`;
const secondary = (key, label, glyph = "", attributes = "") =>
  `<button type="button" data-do="${key}" class="secondary" ${attributes}>${glyph ? icon(glyph, 15) : ""}${h(label)}</button>`;
const picture = (d) => `<img src="data:image/svg+xml;base64,${h(d.image)}" alt="${h(d.label)}">`;
const cli = (tail) => app.project.command + " " + tail;
async function project() {
  const p = app.project;
  if (p.repository) {
    const current = show("当前仓库", loader("正在读取仓库清单…"));
    try {
      const latest = await api("project");
      if (context !== current || !modal.open) return;
      p.repositories = latest.repositories;
    } catch (error) {
      if (context === current && modal.open)
        show("无法读取仓库清单", note(error.message, "attention"));
      return;
    }
  }
  show(
    "当前仓库",
    `<div class="project-heading">${icon("repo", 22)}<strong>${h(p.repo)}</strong>
    <span class="badge ${p.example ? "attention" : "waiting"}">${p.example ? "示例仓库" : p.manage ? "本地管理" : "本地只读"}</span></div>` +
      (p.repository
        ? item(
            "切换仓库",
            `<nav class="switch-repos" aria-label="切换仓库"><a class="link" href="/">${icon("layers", 16)}全局工作台</a>${p.repositories.map((r) => `<a href="/repos/${r.id}/" ${p.repository === r.id ? 'aria-current="page"' : ""}>${icon("repo", 16)}<b>${h(r.id)}</b><span>${h(r.repo)}</span></a>`).join("")}</nav>`,
          )
        : "") +
      (p.example
        ? note("当前使用临时 Git 仓库、固定的离线执行器和本地 PR，所有操作仅影响这个示例。")
        : "") +
      `<div class="button-row">${p.example ? secondary("connect", "接入自己的仓库", "plus") : ""}
      ${secondary("job", "环境自检", "tests", 'data-job="doctor"')}
      ${app.data?.diagnosedAt ? `<button class="link" data-do="diagnostics">上次结果 · ${stamp(app.data.diagnosedAt, "clock")}</button>` : ""}
    </div>` +
      item(
        "仓库连接",
        `<dl class="meta">
      ${pair("工作目录", p.root)}${pair("配置文件", p.config)}${pair("目标分支", p.base)}${pair("任务标签", p.label)}
      ${pair("数据源", p.links?.name ?? "本地文件")}
      ${p.forge === "gitlab" ? pair("站点", p.links.host) : ""}
      ${p.gitlabSshHost ? pair("SSH 主机", p.gitlabSshHost) : ""}
      ${pair("上次同步", stamp(app.data?.health.lastSuccessAt))}
    </dl>`,
      ) +
      item(
        "执行设置",
        `<dl class="meta">
      ${pair("执行器", [p.driver, p.model].filter(Boolean).join(" · "))}
      ${pair("Worker MCP", p.mcp.map((s) => s.name).join("、") || "未登记服务器，默认关闭")}
      ${p.stageAgents.map(({ stage, driver, model }) => pair(p.stages[stage] ?? stage, [driver, model].filter(Boolean).join(" · "))).join("")}
      ${pair("并发上限", p.maxWorkers + " 个任务")}${pair("修复上限", p.maxRepairs + " 轮")}
      ${pair("调度间隔", p.pollSeconds + " 秒")}${pair("单步超时", p.timeoutSeconds + " 秒")}
      ${Object.entries(p.stageTimeoutSeconds ?? {})
        .map(([stage, seconds]) => pair((p.stages[stage] ?? stage) + "超时", seconds + " 秒"))
        .join("")}
      ${pair("仓库检查", p.checks.join("、") || "未配置")}${pair("验收技能", p.verify || "未配置，将跳过独立验收")}
      ${pair("功能清单", p.featureMap || "未配置")}${pair("远端检查", p.remoteChecks ? p.requiredContexts?.join("、") || "已开启" : "已关闭")}
    </dl>`,
      ) +
      (p.example
        ? item("重新打开这个临时仓库", command(cli("ui --manage --port 0")))
        : item(
            p.manage ? "启动只读工作台" : "启动管理工作台",
            (p.manage
              ? ""
              : `<p class="prose">仅对信任的仓库开启管理模式，即可直接提交决策和运行任务。</p>`) +
              command(cli("ui " + (p.manage ? "--live" : "--manage") + " --port 0")),
          )) +
      (!p.example ? secondary("connect", "接入其他仓库", "plus") : "") +
      note("仓库配置在启动时读取。修改配置后请重启服务。"),
  );
}
function connect() {
  if (app.project.repository) {
    location.assign("/#connect");
    return;
  }
  const cli = app.project.cli;
  show(
    "接入自己的仓库",
    note("先在终端进入目标 Git 仓库。以下命令使用本机安装路径，端口由系统分配。") +
      item(
        "1 · 准备工作目录",
        `<p class="prose">已初始化 Ronde 的仓库可跳过这一步。首次接入时，请先确认远端、目标分支与仓库的验收文件。</p>` +
          command(cli + " init") +
          command(cli + " doctor"),
      ) +
      item(
        "2 · 接入全局工作台",
        `<p class="prose">在目标仓库中执行登记命令。请将 my-project 换成唯一的仓库 ID。</p>` +
          command(cli + " repos add my-project") +
          command(cli + " ui --global --port 0"),
      ) +
      item("单仓库只读工作台", command(cli + " ui --live --port 0")) +
      item(
        "可选 · 管理工作台",
        `<p class="prose">仅在信任的仓库中使用。管理模式可以提交决策、执行本地命令和更新远端 ${pullLabel()}。</p>` +
          command(cli + " ui --manage --port 0"),
      ) +
      secondary("project", "返回当前仓库", "back"),
  );
}
function terminal(t) {
  const n = t?.id;
  const items = t
    ? [
        ["任务详情", "show " + n],
        ["阶段记录", "history " + n],
        ["核对留存证据", "audit " + n],
        ["生成说明页", "show " + n + " --html"],
      ]
    : [
        ["检查环境", "doctor"],
        ["同步仓库", "sync"],
        ["生成只读报告", "report"],
        ["只看需关注任务", "status --attention"],
        ["查看复盘数据", "metrics"],
      ];
  show(
    t ? "任务命令 · #" + t.id : "常用命令",
    note("以下命令适用于本机的 POSIX 终端，已指定当前工作目录。") +
      items
        .filter(([key]) => key !== "生成说明页" || t.version)
        .map(([key, tail]) => item(key, command(cli(tail))))
        .join("") +
      (t ? "" : secondary("shortcuts", "快捷键与操作帮助", "keyboard")),
  );
}
function help() {
  show(
    "快捷键与操作帮助",
    `<div class="keymap">${[
      ["快速跳转", [/Mac/.test(navigator.platform) ? "⌘" : "Ctrl", "K"]],
      ["搜索任务", ["/"]],
      ["上一项 / 下一项任务", ["K", "J"]],
      ["在当前列切换任务或阶段", ["↑", "↓"]],
      ["聚焦分隔线后调整宽度", ["←", "→"]],
      ["恢复默认宽度", ["Enter"]],
      ["切换放大的候选图", ["←", "→"]],
      ["关闭对话框或退出阅读", ["Esc"]],
      ["打开此面板", ["?"]],
    ]
      .map(
        ([label, keys]) =>
          `<div class="spread"><span>${label}</span><span class="row">${keys.map((key) => `<kbd>${key}</kbd>`).join("")}</span></div>`,
      )
      .join("")}</div>` +
      note(
        "自动刷新读取本地队列。同步仓库会更新 Issue 和 " +
          pullLabel() +
          " 状态，持续调度还会派发任务。暂停刷新不会中止正在执行的工作。",
      ) +
      `<div class="button-row">${secondary("terminal", "常用命令", "terminal")}${secondary("project", "仓库设置", "repo")}</div>`,
  );
}
function advance(t, index) {
  if (!isCurrent() || sig(t) !== sig(app.detail)) {
    toast("任务已更新，请重新核对。", "error");
    return;
  }
  app.choice = index;
  const button = $("button[data-do=option][data-index='" + index + "']");
  button?.click();
  hide();
}
function preview(t, s, index = 1, compare = false) {
  const directions = s.design.directions;
  const choose =
    s === t.brief && !s.choice && t.status === "decision" && app.tab === "stage" && !t.running;
  const focus = directions[index - 1];
  const select = (i) =>
    choose
      ? secondary("pick", "选择此方向", "check", `data-index="${i}"`)
      : s.choice?.index === i
        ? '<span class="badge done">已选方向</span>'
        : "";
  const card = (d, i) =>
    `<figure>${picture(d)}<figcaption><div><b>${h(d.label)}</b><p>${h(d.rationale)}</p></div>${select(i)}</figcaption></figure>`;
  const html = compare
    ? `<p class="prose">${h(s.design.comparison)}</p><div class="compare-grid">${directions.map((d, i) => card(d, i + 1)).join("")}</div>`
    : `${card(focus, index)}<div class="spread photo-controls">${secondary("compare", "并排查看", "columns")}
     <div class="row">${button("slide-prev", "上一张", "prev")}<span>${index} / ${directions.length}</span>${button("slide-next", "下一张", "next")}</div></div>`;
  show("页面方向 · v" + s.version, html, {
    mode: compare ? "compare" : "preview",
    t,
    s,
    index,
    size: compare ? "wide" : "medium",
  });
}
function movePreview(delta) {
  const { t, s, index } = context;
  const count = s.design.directions.length;
  preview(t, s, ((index - 1 + delta + count) % count) + 1);
}

export function dialogAction(action, el, hooks) {
  const t = app.detail;
  if (locked) return;
  // A polling update may switch the selected row behind an open dialog.
  // Never transfer a click on an old patch or sample to a different task.
  if (
    modal.open &&
    context?.t &&
    ["approve", "reject", "pick", "compare", "remove"].includes(action) &&
    (!isCurrent() || sig(context.t) !== sig(t))
  ) {
    show("任务已更新", note("打开弹窗后任务状态发生了变化，请返回任务详情重新核对。", "attention"));
    return;
  }
  switch (action) {
    case "palette":
      palette(hooks);
      return;
    case "project":
      project();
      return;
    case "connect":
      connect();
      return;
    case "diagnostics":
      showDiagnostics();
      return;
    case "terminal":
      terminal();
      return;
    case "shortcuts":
      help();
      return;
    case "close":
      hide();
      return;
    case "job":
      jobForm(el.dataset.job);
      return;
    case "intake":
      mcpForm();
      return;
    case "inspect-job-task":
      hide();
      hooks.chooseTask(Number(el.dataset.id), null, { jump: true });
      return;
    case "job-details":
      jobDetails();
      return;
    case "stop":
      stopJob(el.dataset.id);
      return;
    case "slide-prev":
      movePreview(-1);
      return;
    case "slide-next":
      movePreview(1);
      return;
    case "pick":
      advance(context.t, Number(el.dataset.index));
      return;
    case "task-command":
      if (t) terminal(t);
      return;
    case "record-merged":
      trialForm(el.dataset.id);
      return;
    case "record-active":
      api("tasks/" + Number(el.dataset.id))
        .then((t) => {
          if (app.page === "retro") recordForm(t);
        })
        .catch((e) => toast(e.message, "error"));
      return;
  }
  if (!isCurrent()) {
    toast("请先刷新任务状态。", "info");
    return;
  }
  switch (action) {
    case "task-job":
      jobForm(el.dataset.job, t);
      return;
    case "preview":
    case "compare":
      preview(
        t,
        app.tab === "brief" && app.readingVersion ? app.readingVersion : t.brief,
        Number(el.dataset.index) || 1,
        action === "compare",
      );
      return;
    case "logs":
      logs(t, el.dataset.target);
      return;
    case "version-diff":
      versionDiff(t, app.readingVersion ?? t.brief);
      return;
    case "audit":
      audit(t);
      return;
    case "agent":
      if (app.project.manage && t.canConfigureAgent) agentForm(t);
      return;
    case "pause-task":
      form(
        "暂停持续执行",
        note(
          "当前步骤完成并保存后，调度器将停止派发该任务。重新选择「执行到就绪」可恢复。",
          "attention",
        ),
        {
          t,
          pausing: true,
          submit: "确认暂停",
          success: "已暂停 #" + t.id,
          values: () => withTask(t, "pause"),
        },
      );
      return;
    case "terminate":
      terminateStep(t);
      return;
    case "mcp":
      if (canConfigureMcp(t)) mcpForm(t);
      return;
    case "diff":
      inspectPatch(t);
      return;
    case "record":
      recordForm(t);
      return;
    case "depend":
      dependencyForm(t);
      return;
    case "remove":
      dependencyForm(t, Number(el.dataset.on));
      return;
    case "revise":
    case "choose":
    case "answer":
    case "approve":
    case "reject":
    case "retry":
      decisionForm(t, action, Number(el.dataset.question));
      return;
  }
}
export async function dialogSubmit(form, submitter, hooks) {
  if (locked || !context || form !== $("form", modal)) return;
  submitter ??= $('button[type="submit"]', form);
  if (!submitter || submitter.disabled) return;
  const ctx = context;
  try {
    const body = ctx.values(new FormData(form));
    if (!app.project.manage) {
      const output = $(".generated", form);
      output.innerHTML = item("在本机终端执行", command(buildCommand(body)));
      output.scrollIntoView({ block: "nearest" });
      return;
    }
    const job = ctx.mode === "job" || body.action === "run";
    // Plain confirmations can close immediately. Keep forms with user input
    // available for correction if the server rejects the submission.
    const closeEarly = job && !body.mcp && body.action !== "doctor";
    if (closeEarly) hide();
    else locked = true;
    submitter.disabled = true;
    if (ctx.draft) for (const field of $$("[name]", form)) field.readOnly = true;
    const label = submitter.textContent;
    submitter.innerHTML = icon("running", 15) + "正在提交";
    try {
      const result = job ? await submitJobs(body, hooks.draw) : await api("actions", body);
      if (ctx.draft) drafts.delete(ctx.draft);
      if (!closeEarly) {
        locked = false;
        if (job && body.action === "doctor") {
          show("环境自检", loader("正在核对环境和目标分支…"), {
            mode: "diagnosing",
            job: result.id,
            started: result.started,
          });
        } else hide();
      }
      toast(
        job
          ? body.action === "stop"
            ? "正在等待当前操作收尾"
            : "已提交" + jobName(result)
          : (ctx.success ?? "已保存"),
      );
      if (job) app.paused = false;
      hooks.refresh(true);
    } finally {
      if (!closeEarly) locked = false;
      submitter.disabled = false;
      if (ctx.draft) for (const field of $$("[name]", form)) field.readOnly = false;
      submitter.textContent = label;
    }
  } catch (e) {
    const box = $(".form-error", form);
    if (box && modal.open && context === ctx) {
      box.textContent = e.message;
      box.hidden = false;
      box.scrollIntoView({ block: "nearest" });
    } else toast(e.message, "error");
    hooks.refresh(true);
  }
}
export function updateDialog() {
  if (locked || !modal.open || !context) return;
  if (context.mode === "job-status") renderJobStatus();
  if (context.mode === "diagnosing") {
    const j = jobs().find((j) => j.id === context.job);
    if (app.error) show("环境自检", note(app.error, "attention"));
    else if (j?.id === context.job && j.finished) {
      if (j.error) show("检查失败", note(j.error, "error"));
      else showDiagnostics();
    } else if (
      j?.id !== context.job &&
      app.data?.diagnosedAt &&
      Date.parse(app.data.diagnosedAt) >= Date.parse(context.started)
    )
      showDiagnostics();
  }
  const el = $(".stale", modal);
  if (!el) return;
  let stale = !!app.error || !!app.replaced;
  if (context.t) {
    const current = tasks().find((t) => t.id === context.t.id);
    if (context.targetRun) {
      const step = activeStep(current);
      stale ||= !step || step.run !== context.targetRun || step.terminating;
      el.textContent = "当前步骤已变化或暂时无法终止，请刷新后核对。";
    } else
      stale ||=
        !current ||
        current.revision !== context.t.revision ||
        (!context.pausing && (current.running || !!activeJob(current.id)));
  } else if (context.mode === "job" && !context.intake) {
    const stopping = context.targetJob;
    stale ||= stopping
      ? !jobs().some((j) => j.id === stopping && !j.finished && !j.stopping)
      : !!activeJob();
    el.textContent = app.error || "调度状态已变化，请返回工作台核对当前执行。";
  }
  el.hidden = !stale;
  const submit = $("button[type=submit]", modal);
  if (submit && !locked) submit.disabled = !!stale;
}

const jobTail = {
  doctor: "doctor",
  sync: "sync",
  plan: "run --once --plan",
  run: "run --once",
  watch: "run --watch",
};
const jobInfo = {
  doctor:
    "核对 Git 环境、目标分支、执行器、仓库检查命令和验收文件。可能连接远端并获取目标分支，检查过程不会派发任务。",
  sync: "核对开放 Issue、依赖和合并状态。同步可能更新远端草稿或验收说明。",
  plan: "同步仓库并调用执行器分析需求、生成任务说明。此轮只做规划。",
  run: "同步仓库并派发所有符合条件的任务。可能执行检查、推送分支和更新合并请求。",
};
function buildCommand(a) {
  const head = cli(a.action);
  if (a.mcp) {
    const { mode, servers } = a.mcp;
    const setting = mode === "off" ? "off" : (mode === "auto" ? "auto:" : "") + servers.join(",");
    if (a.create) {
      const { stage, value } = a.execution ?? {};
      return (
        head +
        " --issue " +
        a.id +
        " --new --mcp " +
        setting +
        (stage ? " --stage " + quote(stage) : "") +
        (value?.driver ? " --agent " + quote(value.driver) : "") +
        (value?.model === null
          ? " --driver-default"
          : value?.model
            ? " --model " + quote(value.model)
            : "")
      );
    }
    return (
      (a.action === "run" ? head + " --issue " + a.id + " --mcp " : head + " " + a.id + " ") +
      setting +
      " --revision " +
      a.revision
    );
  }
  if (Object.hasOwn(jobTail, a.action))
    return cli(jobTail[a.action] + (a.id ? " --issue " + a.id + " --revision " + a.revision : ""));
  const base = head + " " + a.id;
  const v = a.version ? " --version " + a.version : "";
  const r = a.revision ? " --revision " + a.revision : "";
  const added = a.added ? " --add-minutes " + quote(a.added) : "";
  switch (a.action) {
    case "pause":
      return base + r;
    case "choose":
      return base + " " + a.index + v + added;
    case "revise":
      return base + v + added + " -- " + quote(a.reason);
    case "answer":
      return (
        base +
        v +
        (a.question ? " --question " + a.question : "") +
        added +
        " -- " +
        a.answers.map(quote).join(" ")
      );
    case "depend":
      return base + " " + a.on + (a.remove ? " --remove" : "") + v + added;
    case "retry":
      return base + r + added;
    case "approve":
      return base + " " + quote(a.token) + added;
    case "reject":
      return base + " " + quote(a.token) + " --reason=" + quote(a.reason) + added;
    case "record":
      return (
        base +
        r +
        ["minutes", "baseline", "regression", "note"]
          .filter((k) => a[k] !== undefined)
          .map((k) => " --" + k + "=" + quote(a[k]))
          .join("")
      );
    default:
      throw Error("无法生成对应命令。");
  }
}
const withTask = (t, action) => ({ action, id: t.id, revision: t.revision });
const taskTitle = (t) =>
  `<div class="target-task"><span class="issue-id">#${t.id}</span><b>${h(t.title)}</b>${t.version ? `<span class="mono">v${t.version}</span>` : ""}</div>`;
const area = (
  label,
  name,
  hint,
  value = "",
  required = true,
  focus = false,
) => `<label class="form-field"><span>${h(label)}</span>
 <textarea name="${name}" rows="3" maxlength="12000" placeholder="${h(hint)}" ${required ? "required" : ""} ${focus ? "autofocus" : ""}>${h(value)}</textarea></label>`;
const number = (name, label, value = "", hint = "未记录") =>
  `<label class="form-field"><span>${h(label)}</span><input name="${name}" type="number" min="0" step="any" inputmode="decimal" value="${h(value)}" placeholder="${h(hint)}"></label>`;
// Draft decisions stay in this document. Switching tasks, questions or
// revisions must never pre-fill a different decision with the previous reply.
const drafts = new Map();
function keepDraft(form, key) {
  const feedback = $(".draft-notice", form);
  const close = $('[data-do="close"]', form);
  const saved = drafts.get(key);
  let state = "empty";
  function status(hasText, restored = false) {
    const next = restored ? "restored" : hasText ? "editing" : "empty";
    if (state === next) return;
    state = next;
    $("button", feedback).hidden = !hasText;
    $("span", feedback).textContent = restored ? "已恢复上次未提交的草稿" : "草稿仅暂存在当前页面";
    close.textContent = hasText ? "暂存并关闭" : "取消";
  }
  if (saved) {
    for (const [name, value] of saved) form.elements.namedItem(name).value = value;
    status(true, true);
  }
  form.addEventListener("input", () => {
    const data = new FormData(form);
    const hasText = Array.from(data.values()).some((value) => value.trim());
    drafts.delete(key);
    if (hasText) {
      drafts.set(key, data);
      if (drafts.size > 12) drafts.delete(drafts.keys().next().value);
    }
    status(hasText);
  });
  $("button", feedback).addEventListener("click", () => {
    if (locked) return;
    form.reset();
    form.dispatchEvent(new Event("input"));
    $("textarea", form).focus();
  });
}
function form(title, fields, options) {
  const {
    t,
    submit,
    values,
    minute = false,
    danger = false,
    success,
    mode = "change",
    size,
    draft,
  } = options;
  const canWrite = app.project.manage;
  const html = `<form>
    ${t ? taskTitle(t) : ""}
    ${fields}
    ${minute ? number("added", "本次人工用时（分钟）", "", "选填，累加到这项任务") : ""}
    ${draft ? '<div class="draft-notice"><span role="status">草稿仅暂存在当前页面</span><button type="button" class="plain" hidden>清除草稿</button></div>' : ""}
    ${!canWrite ? note("当前为只读模式。可生成命令并在终端执行，输入不会提交到仓库。") : ""}
    <div class="stale callout attention" hidden>任务已更新、正在执行或暂时离线。请保留输入，刷新后再核对。</div>
    <p class="form-error" role="alert" hidden></p>
    <div class="generated"></div>
    <div class="form-actions">${secondary("close", "取消")}<button type="submit" class="${canWrite ? (danger ? "danger" : "affirm") : "primary"}">${canWrite ? h(submit) : "生成命令"}</button></div>
    </form>`;
  show(title, html, {
    t,
    success,
    mode,
    draft,
    targetJob: options.targetJob,
    intake: options.intake,
    targetRun: options.targetRun,
    pausing: options.pausing,
    size,
    values: (data) => {
      const result = values(data);
      const value = String(data.get("added") ?? "").trim();
      if (value) result.added = decimal(value);
      return result;
    },
  });
  $("form", modal).addEventListener("input", () => {
    $(".generated", modal).replaceChildren();
    $(".form-error", modal).hidden = true;
  });
  if (draft) keepDraft($("form", modal), draft);
  updateDialog();
}
function decimal(value) {
  if (
    !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ||
    !Number.isSafeInteger(Math.round(Number(value) * 100))
  )
    throw Error("请输入非负的十进制分钟数。");
  return value;
}
function text(data, name) {
  const value = String(data.get(name) ?? "").trim();
  if (!value) throw Error("请先填写内容。");
  return value;
}
function agentFields(t) {
  const p = app.project;
  const stages = (p.agentStages ?? t.agentPreview.map((row) => row.stage))
    .map((stage) => `<option value="${h(stage)}">${h(p.stages[stage])}</option>`)
    .join("");
  const drivers = p.drivers.map((d) => `<option value="${h(d)}">${h(d)}</option>`).join("");
  return `<div class="form-pair">
    <label class="form-field"><span>配置层级</span>
      <select name="stage"><option value="">任务默认</option>${stages}</select></label>
    <label class="form-field"><span>执行器</span>
      <select name="driver"><option value="">继承</option>${drivers}</select></label></div>
    <label class="form-field"><span>模型选择</span>
      <select name="modelMode">
        <option value="inherit">继承</option><option value="default">使用驱动默认</option>
        <option value="custom">指定模型</option>
      </select></label>
    <label class="form-field" id="model-setting"><span>模型标识</span><input name="model" autocomplete="off"></label>
    <p class="hint">切换执行器时不继承原驱动的模型。JSON 只使用仓库配置的命令。</p>`;
}

function agentChange(data) {
  const stage = data.get("stage");
  const driver = data.get("driver");
  const mode = data.get("modelMode");
  const value = {};
  if (driver) value.driver = driver;
  if (mode === "custom") value.model = text(data, "model");
  if (mode === "default") value.model = null;
  return { ...(stage ? { stage } : {}), value: Object.keys(value).length ? value : null };
}

function bindAgent(t) {
  const editor = $("form", modal);
  const fields = editor.elements;
  const showModel = () => {
    fields.model.required = fields.modelMode.value === "custom";
    byId("model-setting").hidden = !fields.model.required;
  };
  fields.modelMode.addEventListener("change", showModel);
  if (t) {
    const select = () => {
      const stage = fields.stage.value;
      const saved = stage ? t.execution?.stages?.[stage] : t.execution?.default;
      fields.driver.value = saved?.driver ?? "";
      fields.modelMode.value =
        saved?.model === null ? "default" : saved?.model ? "custom" : "inherit";
      fields.model.value = saved?.model ?? "";
      showModel();
    };
    fields.stage.addEventListener("change", select);
    select();
    return;
  }
  showModel();
  if (!app.project.manage) return;
  const out = $("#intake-preview", editor);
  let timer, request;
  let expanded = false;
  editor.addEventListener("input", ({ target }) => {
    if (!["issue", "stage", "driver", "modelMode", "model"].includes(target.name)) return;
    clearTimeout(timer);
    request?.abort();
    const id = Number(fields.issue.value);
    expanded = $("details", out)?.open ?? expanded;
    out.replaceChildren();
    if (!Number.isSafeInteger(id) || id <= 0 || !fields.issue.validity.valid) return;
    if (fields.modelMode.value === "custom" && !fields.model.value.trim()) return;
    const execution = agentChange(new FormData(editor));
    const current = (request = new AbortController());
    timer = setTimeout(async () => {
      if (!editor.isConnected || !modal.open) return;
      try {
        const result = await api(
          "intake-preview",
          { id, execution: execution.value ? execution : undefined },
          AbortSignal.any([current.signal, AbortSignal.timeout(8000)]),
        );
        if (current.signal.aborted) return;
        const { stages, sourceLabels } = app.project;
        const warnings = result.preflight.filter((r) => !r.ok || r.warning);
        const rows = result.agentPreview
          .map(({ stage, driver, model, sources }) =>
            pair(
              stages[stage],
              driver +
                "（" +
                sourceLabels[sources.driver] +
                "） · " +
                (model ?? "驱动选择") +
                "（" +
                sourceLabels[sources.model] +
                "） · 命令来自" +
                sourceLabels[sources.command],
            ),
          )
          .join("");
        out.innerHTML =
          warnings.map((r) => note(stages[r.stage] + " · " + r.message, "attention")).join("") +
          `<details class="disclosure" ${expanded ? "open" : ""}><summary>各阶段执行配置与来源 · ${warnings.length ? "预检有提醒" : "预检通过"}</summary>${app.project.verify ? "" : note("未配置验收 Skill，将跳过独立验收。")}<dl class="meta">${rows}</dl></details>`;
      } catch (error) {
        if (!current.signal.aborted) out.textContent = error.message;
      }
    }, 180);
  });
}

function agentForm(t) {
  form(
    "修改执行配置",
    agentFields(t) +
      note("两项都选继承会清除该层配置。保存只影响以后派发的会话，已有结果和证据会保留。"),
    {
      t,
      submit: "保存配置",
      success: "已更新执行配置",
      values: (data) => ({ ...withTask(t, "agent"), execution: agentChange(data) }),
    },
  );
  bindAgent(t);
}
function mcpForm(t) {
  const creating = !t;
  // Static assets can update while an older controller finishes live work.
  const configure = creating && !!app.project.agentStages;
  const available = app.project.mcp;
  const canAuto = available.some((s) => s.allowAuto) && !t?.worker && !t?.feedback;
  const saved = t?.mcp ?? { mode: "off", servers: [] };
  const choices = available
    .map(
      (s) => `<label class="mcp-option">
    <input type="checkbox" name="server" value="${h(s.name)}" ${saved.servers.includes(s.name) ? "checked" : ""} data-auto="${s.allowAuto}">
    <span><b>${h(s.name)}</b> <small>${s.allowAuto ? "可交给协调 Agent" : "仅手动"}</small>
    ${s.description ? `<span>${h(s.description)}</span>` : ""}<code>${h(s.tools.join(" · "))}</code></span>
    </label>`,
    )
    .join("");
  const launch = creating || (t.status === "queued" && !activeJob(t.id));
  const submit = creating ? "确认领取" : "确认保存";
  form(
    creating ? "按编号领取 Issue" : "配置 Worker MCP",
    (creating
      ? `<label class="form-field"><span>Issue 编号</span><input name="issue" inputmode="numeric" required pattern="[1-9][0-9]*" placeholder="例如 42"></label>
    <p class="hint">仅限尚未领取且带有 ${h(app.project.label)} 标签的 Issue。将同步整个仓库，以下配置仅适用于该编号。</p>` +
        (configure ? agentFields() : "") +
        (configure && app.project.manage
          ? '<div id="intake-preview" class="hint" aria-live="polite"></div>'
          : "") +
        "<h3>Worker MCP</h3>"
      : "") +
      `<label class="form-field"><span>授权方式</span>
       <select name="mode" aria-label="授权方式">
        <option value="off">关闭（默认）</option>
        <option value="manual" ${available.length ? "" : "disabled"}>手动选择服务器</option>
        <option value="auto" ${canAuto ? "" : "disabled"}>由协调 Agent 决定</option>
       </select>
     </label>
     <p class="hint" id="mcp-help"></p>
     <fieldset id="mcp-choices"><legend>允许使用的服务器</legend>${choices}</fieldset>` +
      (!available.length
        ? note(
            "还没有登记服务器。请先在本机仓库配置的 mcp.servers 中声明服务器和允许的工具，再重启服务。",
          )
        : "") +
      (saved.decision ? note("上次决策 · " + t.mcpText) : "") +
      note(
        "仅对本任务的实现和修复生效。MCP 服务可能接收任务数据或修改外部系统，请只授权可信工具。",
        "attention",
      ) +
      (launch
        ? `<label class="mcp-option"><input type="checkbox" name="launch"><span><b>${creating ? "领取" : "保存"}并${app.project.autonomous ? "执行到就绪" : "执行这项任务"}</b><small>${app.project.autonomous ? "授权持续调度，在答复、审批或重启后可接续。" : ""}将同步仓库，可能调用模型、提交、推送和更新 ${pullLabel()}。</small></span></label>`
        : ""),
    {
      t,
      mode: creating ? "job" : "change",
      intake: creating,
      submit,
      success: "已更新 MCP 授权",
      values: (data) => {
        const mode = data.get("mode");
        const servers = mode === "off" ? [] : data.getAll("server");
        if (mode !== "off" && !servers.length) throw Error("请至少选择一个服务器，或选择关闭。");
        if (creating) {
          const id = Number(data.get("issue"));
          if (!Number.isSafeInteger(id) || id < 1) throw Error("请输入有效的 Issue 编号。");
          if (tasks().some((t) => t.id === id))
            throw Error("该 Issue 已领取，请打开已有任务核对授权。");
          const execution = agentChange(data);
          return {
            ...(execution.value ? { execution } : {}),
            action: data.has("launch") ? "run" : "sync",
            id,
            create: true,
            mcp: { mode, servers },
          };
        }
        return { ...withTask(t, data.has("launch") ? "run" : "mcp"), mcp: { mode, servers } };
      },
    },
  );
  if (configure) bindAgent();
  const mode = $("[name=mode]", modal);
  mode.value = saved.mode === "auto" && !canAuto ? "off" : saved.mode;
  const update = () => {
    byId("mcp-choices").hidden = mode.value === "off";
    byId("mcp-help").textContent = {
      off: "本任务的 Worker 不会加载 MCP。",
      manual: "Worker 仅能调用所选服务器中列出的工具。",
      auto: "勾选候选范围。协调 Agent 将在规划时选择必要的服务器，也可全部关闭。已有任务说明时会重新规划。",
    }[mode.value];
    for (const input of $$("[name=server]", modal))
      input.disabled =
        mode.value === "off" || (mode.value === "auto" && input.dataset.auto !== "true");
    if (app.project.manage)
      $("button[type=submit]", modal).textContent =
        submit + ($("[name=launch]", modal)?.checked ? "并执行" : "");
  };
  $("form", modal).addEventListener("change", update);
  update();
}
function decisionForm(t, action, question) {
  const base = withTask(t, action);
  const plan = { ...base, version: t.version };
  const s = t.brief;
  const opt = { t, minute: true, submit: "确认提交" };
  if (["answer", "revise", "reject"].includes(action))
    opt.draft = [t.id, t.revision, action, question || 0].join("/");
  if (action === "choose") {
    const index = app.choice;
    const d = s.design.directions[index - 1];
    if (!d) return;
    form(
      "确认页面方向",
      `<div class="confirmed-option">${picture(d)}<div><b>${h(d.label)}</b><p>${h(d.rationale)}</p></div></div>` +
        note(
          "提交后会生成新版本的任务说明。" +
            (s.questions.length ? "其余问题仍需确认。" : "下一轮调度可按所选方向执行。"),
        ),
      {
        ...opt,
        values: () => ({ ...plan, index }),
        submit: "确认选择",
        success: "已选择“" + d.label + "”",
      },
    );
    return;
  }
  if (action === "answer") {
    const qs = question ? [s.questions[question - 1]] : s.questions;
    form(
      "答复需求",
      qs.map((q, i) => area(q, "answer" + i, "填写你的决定…", "", true, !i)).join(""),
      {
        ...opt,
        values: (data) => ({
          ...plan,
          question: question || undefined,
          answers: qs.map((_, i) => text(data, "answer" + i)),
        }),
        submit: "提交答复",
        success: "已更新任务说明",
      },
    );
    return;
  }
  if (action === "revise") {
    form(
      "调整页面方向",
      area(
        "希望如何调整？",
        "reason",
        "例如：加强按钮和角标的对比，同时保留现有布局。",
        "",
        true,
        true,
      ) + note("本轮样例会保留在历史版本。下一轮调度会根据意见重新生成同一页面的候选方案。"),
      {
        ...opt,
        values: (data) => ({ ...plan, reason: text(data, "reason") }),
        submit: "提交调整意见",
        success: "已记录调整意见，等待下一轮调度",
      },
    );
    return;
  }
  if (action === "retry") {
    form(
      "重试当前阶段",
      note(t.message || "请核对本地执行记录。", "attention") +
        (t.handoff
          ? note(t.handoff.next)
          : t.step === "implement" && t.worker
            ? note(
                "如上次实现留下改动，工作台会核对执行记录和文件内容。只有核对一致的改动才能继续使用。",
              )
            : t.step === "review" && t.review?.findings?.length && t.review?.gaps?.length
              ? note("若原始审查明确判定失败且有反例记录，重试会将已复现的缺陷交给实现阶段修复。")
              : "") +
        `<label class="check-line"><input type="checkbox" required>我已核对原因，并完成必要的补充或修复。</label>`,
      { ...opt, values: () => base, submit: "重新排队", success: "已重新排队" },
    );
    return;
  }
  const token = t.proposal?.token;
  if (!token) return;
  if (action === "reject") {
    form(
      "驳回验证规则",
      area("需要保留的验证要求", "reason", "具体说明哪些断言需要保留…", "", true, true),
      {
        ...opt,
        danger: true,
        submit: "驳回重做",
        values: (data) => ({ ...base, token, reason: text(data, "reason") }),
        success: "已保留原规则，等待重新核对",
      },
    );
    return;
  }
  if (action === "approve" && t.proposal.patch && t.status === "decision") {
    form(
      "批准验证规则",
      note("这是对验证规则变更的批准，" + pullLabel() + " 仍需人工核对和合并。", "attention") +
        item("本次审批标识", `<code>${h(token)}</code>`) +
        `<label class="check-line"><input type="checkbox" required>我已审阅完整补丁，确认没有遗漏必须保留的验证要求。</label>`,
      { ...opt, values: () => ({ ...base, token }), submit: "确认批准", success: "已确认规则变更" },
    );
  }
}
function dependencyForm(t, remove) {
  if (!canDepend(t)) return;
  const known = t.confirmed
    .map(
      (n) =>
        `<div class="spread"><span>已确认依赖 #${n}</span>${secondary("remove", "撤回", "", "data-on='" + n + "'")}</div>`,
    )
    .join("");
  const suggested = t.brief?.suggested?.find((n) => n !== t.id && !t.dependencies.includes(n));
  const list = tasks().filter((row) => row.id !== t.id && !t.dependencies.includes(row.id));
  const fields = remove
    ? `<p>撤回人工确认的前置任务 <b>#${remove}</b>。Issue 本身声明的依赖仍会保留。</p>`
    : known +
      `<label class="form-field">前置 Issue 编号<input required type="number" min="1" step="1" name="on" list="upstreams" placeholder="输入正整数" value="${suggested ?? ""}" autofocus></label>
      <datalist id="upstreams">${list.map((row) => `<option value="${row.id}">${h(row.title)}</option>`).join("")}</datalist>`;
  form(
    remove ? "撤回依赖" : "调整前置依赖",
    fields +
      note("保存后会同步仓库并重新判断可执行状态。依赖变化可能撤销当前就绪状态。", "attention"),
    {
      t,
      minute: true,
      danger: !!remove,
      values: (data) => {
        const on = remove || Number(data.get("on"));
        if (!Number.isSafeInteger(on) || on <= 0 || t.id === on)
          throw Error("请选择其他 Issue 作为前置任务。");
        if (!remove && t.dependencies.includes(on)) throw Error("这项依赖已经存在。");
        return { ...withTask(t, "depend"), on, version: t.version, remove: !!remove };
      },
      submit: remove ? "确认撤回" : "添加依赖",
      success: "已更新前置依赖",
    },
  );
}
function recordForm(t) {
  const trial = t.trial ?? {};
  const done = t.status === "done";
  const options = { unknown: "尚未确认", no: "没有回归", yes: "发生回归" };
  form(
    done ? "记录复盘" : "记录人工用时",
    `<div class="form-pair">
    ${number("minutes", "人工总计（分钟）", trial.humanMinutes ?? "")}${number("baseline", "对照用时（分钟）", trial.baselineMinutes ?? "")}
    </div><p class="hint">人工总计包括之前的记录。对照用时为手动完成同类工作的预计分钟数，留空会清除原值。</p>
    ${
      done
        ? `<label class="form-field">合并后是否发生回归<select name="regression">${Object.entries(
            options,
          )
            .map(
              ([value, label]) =>
                `<option value="${value}" ${trial.regression === value ? "selected" : ""}>${label}</option>`,
            )
            .join("")}</select></label>`
        : ""
    }
    ${area("复盘备注", "note", "哪些步骤节省了时间？哪里仍需要人工处理？", trial.note ?? "", false)}`,
    {
      t,
      values: (data) => {
        const result = withTask(t, "record");
        for (const k of ["minutes", "baseline"]) {
          const value = String(data.get(k)).trim();
          const previous = k === "minutes" ? trial.humanMinutes : trial.baselineMinutes;
          if (value === "" && previous !== undefined) result[k] = "unknown";
          if (value !== "" && Number(value) !== previous) result[k] = decimal(value);
        }
        if (done && data.get("regression") !== (trial.regression ?? "unknown"))
          result.regression = data.get("regression");
        if (data.get("note") !== (trial.note ?? "")) result.note = data.get("note");
        if (Object.keys(result).length === 3) throw Error("请至少修改一项记录。");
        return result;
      },
      submit: "保存记录",
      success: "已保存复盘记录",
    },
  );
}
function trialForm(id) {
  const sample = app.metrics?.tasks.find((t) => t.number === Number(id));
  if (!sample) return;
  recordForm({
    id: sample.number,
    revision: sample.revision,
    title: sample.title,
    status: "done",
    trial: {
      humanMinutes: sample.humanMinutes ?? undefined,
      baselineMinutes: sample.baselineMinutes ?? undefined,
      regression: sample.regression,
      note: sample.note,
    },
  });
}

function jobForm(key, t) {
  if (activeJob(t?.id)) {
    jobDetails();
    return;
  }
  const p = app.project;
  const info = t
    ? key === "plan"
      ? "同步仓库，仅规划这项任务。生成任务说明后停止。"
      : "同步仓库，仅执行这项任务。沿用已保存的执行器和 MCP 授权，可能提交、推送和更新" +
        pullLabel() +
        "。执行槽位已满时将排队。" +
        (p.autonomous
          ? "单项授权将保存，持续调度可在答复、审批或重启后接续。可随时从任务菜单暂停。"
          : "")
    : key === "watch"
      ? "立即同步并派发可执行的任务，之后每隔 " +
        p.pollSeconds +
        " 秒继续同步。关闭浏览器后仍会运行，可在工作台或启动服务的终端中停止。"
      : jobInfo[key];
  if (!info) return;
  const body = t ? withTask(t, key) : { action: key };
  const name = t && key === "run" ? (p.autonomous ? "执行到就绪" : "执行此任务") : jobNames[key];
  form(
    name,
    `<div class="project-heading">${icon("repo", 19)}<b>${h(p.repo)}</b><span class="mono muted">${h(p.base)}</span></div>
    <p class="prose">${h(info)}</p>` +
      note(
        p.example
          ? "本次操作使用隔离的临时仓库与离线执行器，不会访问 GitHub 或调用模型。"
          : key === "doctor"
            ? "请确认已信任仓库配置和远端。自检不会启动模型会话。"
            : key === "sync"
              ? "同步不会调用执行器，也不会合并 " + pullLabel() + "。"
              : "会使用本地执行器，可能产生模型用量并修改工作目录。" +
                pullLabel() +
                " 始终需要人工合并。",
        p.example ? "waiting" : "attention",
      ) +
      (p.manage ? command(buildCommand(body)) : ""),
    { t, mode: "job", submit: "确认" + name, values: () => body },
  );
}
function jobDetails() {
  show("执行记录", '<div class="job-details"></div>', { mode: "job-status" });
  renderJobStatus();
}
function jobTasks() {
  const rows = tasks();
  if (!rows.length) return "";
  const active = rows.filter((t) => t.running).length;
  const needs = rows.filter((t) => t.state === "attention").length;
  const recent = rows
    .toSorted((a, b) => Number(b.running) - Number(a.running) || b.updated.localeCompare(a.updated))
    .slice(0, 6);
  return `<section class="job-tasks"><div class="spread"><h3>仓库动态</h3><small>${active} 运行中 · ${needs} 需关注</small></div>
    ${recent
      .map(
        (row) => `<button type="button" data-do="inspect-job-task" data-id="${row.id}">
        ${bot(row.id % 5)}<span class="run-subject"><b class="ellipsis">${h(row.title)}</b>
          <small>#${row.id} · ${h(row.phase)} · ${row.dispatched ? elapsed(row.dispatched) : stamp(row.updated, "second")}</small>
        </span>${stateBadge(row)}${icon("next", 14)}</button>`,
      )
      .join("")}
      <small>优先显示运行中的任务，其余按最近更新时间排列。包含其他终端的任务。</small></section>`;
}
function jobEntry(j) {
  const task = j.issue && tasks().find((t) => t.id === j.issue);
  const status = j.error
    ? "执行失败"
    : j.finished
      ? j.stopping
        ? "已停止"
        : "本轮已完成"
      : j.stopping
        ? "正在等待当前操作保存"
        : j.submitting
          ? "提交中"
          : j.issue && !task?.running
            ? "同步或排队中"
            : "执行中";
  return `<section class="job-entry"><div class="spread"><b>${h(jobName(j))}</b><span class="badge ${j.error ? "error" : j.finished ? "done" : "running"}">${icon(j.error ? "alert" : j.finished ? "done" : "running", 14)}${status}</span></div>
    <div class="spread"><small class="muted">${stamp(j.started, "second")} 开始 · ${j.finished ? duration(j.started, j.finished) : elapsed(j.started)}</small>
    <div class="row">
    ${task ? `<button class="link" data-do="inspect-job-task" data-id="${j.issue}">查看任务</button>` : ""}
    ${j.action === "doctor" && j.finished === app.data.diagnosedAt && !j.error ? secondary("diagnostics", "查看结果") : ""}
    ${!j.submitting && !j.finished && j.action !== "sync" && j.action !== "doctor" && !j.stopping ? secondary("stop", "停止派发", "stop", `data-id="${h(j.id)}" aria-label="停止派发 ${h(jobName(j))}"`) : ""}
    </div></div>
    ${j.warning ? note("最近一次调度异常 · " + j.warning, "attention") : ""}
    ${j.error ? note(j.error, "error") : ""}
    </section>`;
}
function renderJobStatus() {
  const el = $(".job-details", modal);
  if (!el) return;
  const active = jobs().filter((j) => !j.finished);
  const recent = jobs().filter((j) => j.finished);
  const content =
    active.map(jobEntry).join("") +
    jobTasks() +
    (recent.length ? "<h3>最近结束</h3>" + recent.map(jobEntry).join("") : "");
  if (content !== el._content) {
    const target = el.contains(document.activeElement) ? document.activeElement.dataset : null;
    el.innerHTML = content;
    el._content = content;
    if (target)
      $$("button", el)
        .find((btn) => btn.dataset.do === target.do && btn.dataset.id === target.id)
        ?.focus({ preventScroll: true });
    refreshElapsed(el);
  }
}
function terminateStep(t) {
  const step = activeStep(t);
  if (!step || step.terminating || !t.pending) return;
  const operation = t.pending.checkName || t.phase;
  form(
    "强制终止当前步骤",
    `<dl class="meta">${pair("当前步骤", operation)}${pair("派发时间", stamp(t.pending.dispatchedAt, "second"))}</dl>` +
      note(
        "仅终止此步骤，其他任务继续运行。已写入的文件和日志会保留，已发出的外部请求无法撤回。请检查现场后再重试。",
        "attention",
      ),
    {
      t,
      targetRun: step.run,
      danger: true,
      submit: "确认终止",
      success: "正在终止 #" + t.id + " 的当前步骤",
      values: () => ({ ...withTask(t, "terminate"), run: step.run }),
    },
  );
}
function stopJob(id) {
  const job = jobs().find((j) => j.id === id && !j.finished);
  if (!job) return;
  form(
    "停止派发 · " + jobName(job),
    note(
      (job.issue
        ? "仅停止本次针对 #" + job.issue + " 的派发，其他操作继续。"
        : "仅停止这轮仓库调度，单独启动的任务继续。") +
        (job.issue && app.project.autonomous
          ? "当前步骤完成并保存后将暂停该任务的持续执行。"
          : "当前步骤会先完成并保存。队列中的任务仍可由后续调度执行。"),
      "attention",
    ),
    {
      mode: "job",
      targetJob: id,
      submit: "确认停止",
      danger: true,
      values: () => ({ action: "stop", job: id }),
    },
  );
}
async function inspectPatch(t) {
  const ctx = show("核对验证规则 · #" + t.id, loader("核对补丁与任务版本…"));
  try {
    const now = await api("tasks/" + t.id);
    if (context !== ctx) return;
    if (sig(now) !== sig(t) || !now.proposal?.patch || now.proposal.token !== t.proposal.token) {
      show(
        "暂时无法审批",
        note(now.proposal?.problem || "审批标识或任务版本已变更，请刷新后核对。", "attention"),
      );
      return;
    }
    patch(now);
  } catch (e) {
    if (context === ctx) show("暂时无法审批", note(e.message, "attention"));
  }
}
function patch(t) {
  const rule = t.proposal;
  if (!rule.patch) return;
  const html = rule.patch
    .split("\n")
    .map(
      (line) =>
        `<span class="${line[0] === "+" ? "add" : line[0] === "-" ? "del" : line.startsWith("@@") ? "hunk" : ""}">${h(line)}</span>`,
    )
    .join("\n");
  show(
    "核对验证规则 · #" + t.id,
    `${note(rule.summary)}<pre class="console diff">${html}</pre>
    <div class="form-actions">${secondary("reject", "驳回重做")}
      ${t.status === "decision" ? '<button class="affirm" data-do="approve">继续审批</button>' : ""}</div>`,
    { size: "wide", t },
  );
}
async function audit(t) {
  const ctx = show("核对本地证据 · #" + t.id, loader("正在核对存档与文件摘要…"));
  try {
    const data = await api(`tasks/${t.id}/audit`);
    if (context !== ctx) return;
    const entry = data.tasks[0];
    const issue = entry.problems;
    show(
      "核对本地证据 · #" + t.id,
      note(
        issue.length
          ? "发现 " + issue.length + " 处需要核对的记录。"
          : data.ok
            ? "已核对的本地记录一致。"
            : "暂无可核对的本地证据。",
        issue.length ? "error" : data.ok ? "done" : "waiting",
      ) +
        `<dl class="meta">${pair("任务修订", "r" + entry.revision)}${pair("核对记录", data.records + " 份")}${pair("核对文件", data.files + " 个")}</dl>` +
        (entry.mcp ?? [])
          .map((m) =>
            item(
              "Worker MCP · v" +
                m.version +
                (m.repair ? " 修复 " + m.repair : " 实现") +
                " · " +
                m.driver,
              `<p>${h(m.servers.join("、"))} · ${m.initialized ? m.calls + " 次请求，拒绝 " + m.denied + " 次，异常 " + m.failures + " 次" : "初始化失败"}</p>`,
            ),
          )
          .join("") +
        issue
          .map((r) =>
            item(
              app.project.stages[r.stage] || r.stage,
              `<p class="prose">${h(r.reason)}</p>${r.file ? `<code>${h(r.file)}</code>` : ""}`,
            ),
          )
          .join("") +
        (data.legacyReceipts
          ? note(data.legacyReceipts + " 份旧版退出记录按留存的文件摘要核对。")
          : "") +
        '<p class="hint">这项检查只核对本地存档，合并前请同步远端。</p>',
    );
  } catch (e) {
    if (context === ctx) show("证据核对", note(e.message, "error"));
  }
}
async function logs(t, target) {
  const live = target === "pending" && t.running;
  const stage =
    {
      worker: "代码实现",
      review: "独立审查",
      verify: "独立验收",
      maintain: "规则维护",
      pending: t.pending?.checkName || t.phase,
    }[target] ?? t.checks?.items[Number(target)]?.name;
  const ctx = show(
    "执行输出 · #" + t.id + (stage ? " · " + stage : ""),
    `
    <div class="log-tools">
      <label class="log-search">${icon("search", 15)}<input type="search" aria-label="在输出中查找" placeholder="在输出中查找" autocomplete="off" spellcheck="false"><small aria-live="polite"></small></label>
      <button class="square" data-log="prev" aria-label="上一个匹配" title="上一个匹配  Shift + Enter">${icon("up")}</button>
      <button class="square" data-log="next" aria-label="下一个匹配" title="下一个匹配  Enter">${icon("down")}</button>
      ${live ? '<button class="plain log-follow" data-log="follow"></button>' : ""}
    </div>
    <div class="log-area">${loader()}</div><div class="log-message" role="status" hidden></div>
    <p class="hint">显示每个输出流的末尾 16 KiB。日志可能包含仓库信息，请谨慎分享。</p>`,
    { size: "medium", mode: "logs", t },
  );
  const root = $(".log-area", modal);
  const search = $(".log-search input", modal);
  const count = $(".log-search small", modal);
  const follow = $("[data-log=follow]", modal);
  const error = $(".log-message", modal);
  let source;
  let running = false;
  let paused = false;
  let matches = [];
  let index = -1;
  const limit = 300;
  function focusMatch(next, scroll = true) {
    if (matches[index]) matches[index].classList.remove("current");
    index = matches.length ? (next + matches.length) % matches.length : -1;
    count.textContent = search.value
      ? index < 0
        ? "无匹配"
        : index + 1 + " / " + matches.length + (matches.length === limit ? "+" : "")
      : "";
    for (const el of $$("[data-log=next],[data-log=prev]", modal)) el.disabled = !matches.length;
    if (index < 0) return;
    matches[index].classList.add("current");
    if (scroll) matches[index].scrollIntoView({ block: "nearest" });
  }
  function draw(scroll = false) {
    if (!source) return;
    const pos = $$("pre", root).map((el) =>
      el.scrollHeight - el.clientHeight - el.scrollTop > 12 ? el.scrollTop : -1,
    );
    const focused = root.contains(document.activeElement)
      ? document.activeElement.dataset.stream
      : null;
    const term = search.value;
    const pattern = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : null;
    let found = 0;
    function highlight(text) {
      if (!pattern) return h(text);
      let html = "",
        last = 0;
      for (const match of text.matchAll(pattern)) {
        if (found >= limit) break;
        html += h(text.slice(last, match.index)) + "<mark>" + h(match[0]) + "</mark>";
        last = match.index + match[0].length;
        found++;
      }
      return html + h(text.slice(last));
    }
    const output = [
      ["标准输出", "stdout"],
      ["错误输出", "stderr"],
    ]
      .map(([name, key]) => {
        const stream = source[key];
        return `<section class="dialog-section"><div class="spread">
        <h3>${name}${stream?.clipped ? " · 已截取" : ""}</h3>
        <button class="plain" data-stream="${key}" aria-label="复制${name}" ${!stream?.text ? "disabled" : ""}>${icon("copy", 14)}复制</button></div>
        <pre class="console" tabindex="0" data-stream="${key}">${stream?.text ? highlight(stream.text) : "暂无输出"}</pre></section>`;
      })
      .join("");
    if (ctx.content !== output) {
      root.innerHTML = output;
      ctx.content = output;
      $$("pre", root).forEach((el, i) => {
        el.scrollTop = pos[i] >= 0 ? pos[i] : el.scrollHeight;
        if (el.dataset.stream === focused) el.focus({ preventScroll: true });
      });
    }
    matches = $$("mark", root);
    focusMatch(scroll ? 0 : Math.max(index, 0), scroll);
  }
  function pause(value) {
    if (!follow) return;
    paused = value;
    clearTimeout(logTimer);
    follow.innerHTML = icon(paused ? "play" : "pause", 14) + (paused ? "继续" : "暂停");
    follow.title = paused ? "继续跟随实时输出" : "暂停跟随实时输出";
    follow.setAttribute("aria-label", follow.title);
    if (!paused) next();
  }
  async function next() {
    if (running || context !== ctx || !modal.open) return;
    if (document.hidden) {
      logTimer = setTimeout(next, 1800);
      return;
    }
    running = true;
    try {
      const data = await api(`tasks/${t.id}/logs/${target}`);
      if (context !== ctx || !modal.open) return;
      if (data.closed || data.revision !== t.revision)
        throw Error("任务已更新，请重新打开对应阶段的输出。");
      source = data;
      draw();
      if (live && !paused) logTimer = setTimeout(next, 1800);
    } catch (e) {
      if (context !== ctx) return;
      if (follow) follow.hidden = true;
      if (!source) root.replaceChildren();
      error.innerHTML = note(
        live && source ? "本阶段已结束或输出暂不可读，请在活动记录中核对结果。" : e.message,
        "attention",
      );
      error.hidden = false;
    } finally {
      running = false;
    }
  }
  search.addEventListener("input", () => {
    if (live && search.value && !paused) pause(true);
    draw(true);
  });
  search.addEventListener("keydown", (e) => {
    if (e.isComposing || e.key !== "Enter") return;
    e.preventDefault();
    focusMatch(index + (e.shiftKey ? -1 : 1));
  });
  $(".log-tools", modal).addEventListener("click", (event) => {
    const key = event.target.closest("button")?.dataset.log;
    if (key === "next" || key === "prev") focusMatch(index + (key === "next" ? 1 : -1));
    if (key === "follow") pause(!paused);
  });
  root.addEventListener("click", (event) => {
    const key = event.target.closest("button")?.dataset.stream;
    if (source?.[key]?.text) copy(source[key].text);
  });
  if (live) pause(false);
  else await next();
}

function palette(hooks) {
  const ctx = show(
    "快速跳转",
    `<label class="quick-search">${icon("search", 18)}
      <input type="search" role="combobox" aria-controls="quick-results" aria-expanded="true"
        aria-label="搜索任务、状态或操作" placeholder="输入任务编号、标题、状态或操作" autocomplete="off" autofocus></label>
    <div id="quick-results" role="listbox" aria-label="匹配结果"></div>
    <div class="quick-keys"><span><kbd>↑</kbd><kbd>↓</kbd> 切换</span><span><kbd>Enter</kbd> 打开</span>
      <span><kbd>Esc</kbd> 关闭</span></div>`,
    { size: "palette", mode: "palette" },
  );
  const search = $("input", modal);
  const list = byId("quick-results");
  let index = 0;
  let results = [];
  const navigate = (page, filter = "") => {
    hide();
    if (filter) {
      resetFilters();
      app.filter = filter;
    }
    if (page === "board") {
      if (app.page !== "board") history.pushState(null, "", "#board");
      app.page = "board";
      app.expanded = false;
      app.inspecting = false;
      app.hidePane = false;
      hooks.filterChanged();
      hooks.draw(true);
      return;
    }
    location.hash = page;
  };
  const pages = [
    { label: "任务编排", glyph: "tree", run: () => navigate("board") },
    { label: "运行概览", glyph: "activity", run: () => navigate("overview") },
    { label: "任务复盘", glyph: "chart", run: () => navigate("retro") },
    { label: "常用命令", glyph: "terminal", run: () => terminal() },
    { label: "仓库设置", glyph: "repo", run: project },
    { label: "接入自己的仓库", glyph: "plus", run: connect },
    { label: "快捷键", glyph: "keyboard", run: help },
    ...Object.entries(filters).map(([key, name]) => ({
      label: "筛选 · " + name,
      glyph: "controls",
      run: () => navigate("board", key),
    })),
    ...Object.entries(jobNames).map(([key, name]) => ({
      label: name,
      glyph: "play",
      run: () => jobForm(key),
    })),
  ];
  function draw() {
    const query = search.value.toLowerCase().trim();
    const score = (t) =>
      [String(t.id), "#" + t.id].includes(query)
        ? -2
        : t.state === "attention"
          ? 0
          : t.running
            ? 1
            : t.status === "done"
              ? 3
              : 2;
    const rows = tasks()
      .filter((t) => searchable(t).includes(query))
      .sort((a, b) => score(a) - score(b) || b.id - a.id);
    const actions = pages.filter((p) => p.label.toLowerCase().includes(query));
    results = [
      ...rows.slice(0, query ? 30 : 6).map((t) => ({
        label: t.title,
        task: t,
        run: () => {
          hide();
          hooks.chooseTask(t.id, null, { jump: true });
        },
      })),
      ...actions,
    ];
    list.innerHTML =
      results
        .map(
          (r, i) => `<div role="option" id="quick-${i}" data-position="${i}">
      ${r.task ? `<span class="issue-id">#${r.task.id}</span>` : icon(r.glyph)}
      <span class="ellipsis">${h(r.label)}</span>${r.task ? stateBadge(r.task) : icon("arrow", 15)}
    </div>`,
        )
        .join("") || "<p>没有匹配的任务或操作</p>";
    index = 0;
    highlight();
    list.scrollTop = 0;
  }
  function highlight() {
    for (const option of list.children)
      if (option.hasAttribute("data-position"))
        option.setAttribute("aria-selected", Number(option.dataset.position) === index);
    if (results.length) search.setAttribute("aria-activedescendant", "quick-" + index);
    else search.removeAttribute("aria-activedescendant");
  }
  search.addEventListener("input", draw);
  search.addEventListener("keydown", (e) => {
    if (e.isComposing || !results.length || context !== ctx) return;
    if (e.key === "Enter") {
      e.preventDefault();
      results[index].run();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    index = (index + results.length + (e.key === "ArrowDown" ? 1 : -1)) % results.length;
    highlight();
    list.children[index].scrollIntoView({ block: "nearest" });
  });
  list.addEventListener("pointermove", (e) => {
    const row = e.target.closest("[data-position]");
    if (row && Number(row.dataset.position) !== index) {
      index = Number(row.dataset.position);
      highlight();
    }
  });
  list.addEventListener("click", (e) => {
    const row = e.target.closest("[data-position]");
    if (row) results[Number(row.dataset.position)].run();
  });
  draw();
  search.focus();
}

// Compare immutable task briefs. The original ticket may have been edited
// and the current worktree may no longer represent either version.
async function versionDiff(t, viewed) {
  const left = viewed.version === t.version ? viewed.version - 1 : viewed.version;
  const right = t.version;
  const title = `任务说明 · v${left} → v${right}`;
  const ctx = show(title, loader("读取两个版本…"), { size: "wide" });
  const read = (n) =>
    n === viewed.version
      ? viewed
      : t.brief?.version === n
        ? t.brief
        : api(`tasks/${t.id}/versions/${n}`);
  try {
    const [a, b] = await Promise.all([read(left), read(right)]);
    if (context !== ctx) return;
    const changes = [];
    const field = (label, before, after, render = (value) => `<p>${h(value || "—")}</p>`) => {
      if (JSON.stringify(before) === JSON.stringify(after)) return;
      changes.push(`<section class="diff-row"><h3>${h(label)}</h3><div class="diff-grid">
        <div><small>v${left}</small>${render(before)}</div>
        <div><small>v${right}</small>${render(after)}</div></div></section>`);
    };
    field("任务目标", a.goal, b.goal);
    const list = (values) =>
      values?.length ? `<ul>${values.map((v) => `<li>${h(v)}</li>`).join("")}</ul>` : "<p>—</p>";
    for (const [key, name] of [
      ["scope", "改动范围"],
      ["nonGoals", "不在范围内"],
      ["questions", "待确认问题"],
      ["dependencies", "前置任务"],
      ["sources", "参考文件"],
    ]) {
      field(name, a[key], b[key], list);
    }
    const mapRequirements = (s) =>
      new Map(s.requirements.map((r) => [r.id, r.criterion + "\n" + r.method]));
    const first = mapRequirements(a),
      second = mapRequirements(b);
    for (const key of new Set([...first.keys(), ...second.keys()])) {
      field("验收要求 · " + key, first.get(key), second.get(key));
    }
    field("页面提议", a.design?.proposal, b.design?.proposal);
    field("选定方向", a.choice?.label, b.choice?.label);
    field("页面样例", a.design?.directions, b.design?.directions, (rows) =>
      rows?.length
        ? `<div class="diff-samples">${rows.map((r) => `<figure>${picture(r)}<b>${h(r.label)}</b><p>${h(r.rationale)}</p></figure>`).join("")}</div>`
        : "<p>—</p>",
    );
    field("基线提交", a.base, b.base);
    field("来源提交", a.sourceHead, b.sourceHead);
    show(
      title,
      changes.length
        ? `<p class="hint">#${t.id} · 以下 ${changes.length} 项有变化，未更改内容已折叠。</p>${changes.join("")}`
        : note("两个版本的目标、范围、验收要求和页面方案一致。"),
      { size: "wide", mode: "version-diff" },
    );
  } catch (e) {
    if (ctx === context) show(title, note(e.message, "error"));
  }
}

async function showDiagnostics() {
  const ctx = show("环境自检", loader("读取检查结果…"));
  try {
    const { latest } = await api("diagnostics");
    if (!modal.open || context !== ctx) return;
    if (!latest) {
      show("环境自检", note("本次服务还没有运行环境自检。"));
      return;
    }
    const labels = {
      "Git author": "提交身份",
      remote: "远端仓库",
      base: "目标分支",
      local: "本地任务源",
      gh: "GitHub 权限",
      GitLab: "GitLab 权限",
      "Agent CLI": "执行器",
      checks: "仓库检查",
      verifySkill: "验收技能",
      featureMap: "功能清单",
      verificationPaths: "验证路径",
    };
    const rows = latest.results;
    const failed = rows.filter((row) => !row.ok).length;
    const warned = rows.filter((row) => row.warning).length;
    const rank = (row) => (!row.ok ? 0 : row.warning ? 1 : 2);
    const count = rows.length;
    const info = [
      count - failed - warned + " 项通过",
      failed ? failed + " 项未通过" : "",
      warned ? warned + " 项提醒" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const body = rows
      .toSorted((a, b) => rank(a) - rank(b))
      .map((row) => {
        const tone = !row.ok ? "error" : row.warning ? "attention" : "done";
        const label = Object.hasOwn(labels, row.name)
          ? labels[row.name]
          : row.name.replace(/^checks · /, "仓库检查 · ");
        return `<li class="diagnostic ${tone}">
        ${icon(row.ok && !row.warning ? "done" : "alert", 16)}
        <div><b>${h(label)}</b><p>${h(row.message)}</p></div>
        <span>${!row.ok ? "未通过" : row.warning ? "提醒" : "通过"}</span>
      </li>`;
      })
      .join("");
    show(
      "环境自检",
      `<div class="spread"><strong>${h(info)}</strong><time class="hint">${stamp(latest.at, "short")}</time></div>
      <ul class="diagnostic-list">${body}</ul>` +
        (failed
          ? note("修复未通过的检查后，请重新自检。配置内容变更时需重启工作台。", "attention")
          : "") +
        `<div class="button-row">${secondary("project", "仓库设置", "repo")}
        ${secondary("job", "重新检查", "refresh", 'data-job="doctor"')}</div>`,
      { size: "medium" },
    );
  } catch (error) {
    if (context === ctx) show("环境自检", note(error.message, "attention"));
  }
}
