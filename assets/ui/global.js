import {
  $,
  $$,
  app,
  h,
  api,
  icon,
  stamp,
  format,
  relative,
  fill,
  stateBadge,
  jobNames,
  jobLabel,
  readSnapshot,
  repositoryJob,
  submitJobs,
  button,
  copy,
  command,
  toast,
  empty,
} from "./common.js";

const el = (id) => document.getElementById(id);
const modal = el("modal");
const chosen = new Set();
const limit = 60;
let data,
  timer,
  busy = false,
  pending = false,
  unavailable = false,
  visible = limit;
for (const src of $$("i[data-icon]")) src.outerHTML = icon(src.dataset.icon, 16);
function dialog(title, body) {
  modal.innerHTML = `<div class="modal-head"><h2 id="modal-title">${h(title)}</h2><div class="row">
    <small id="copied" role="status"></small>${button("close", "关闭", "close")}</div></div>
    <div class="modal-body">${body}</div>`;
  modal.showModal();
}
async function saveRegistration(body, key, submit) {
  submit.disabled = true;
  try {
    if (key !== data.key || unavailable) throw Error("仓库清单已变更，请关闭后重新选择。");
    await api("repositories", body);
    if (submit.isConnected) modal.close();
    chosen.clear();
    toast((body.action === "add" ? "已接入 " : "已取消登记 ") + body.id);
    await refresh();
  } catch (error) {
    if (submit.isConnected) {
      el("conflict").hidden = false;
      el("conflict").textContent = error.message;
      submit.disabled = false;
    } else toast(error.message, "error");
    await refresh();
  }
}

async function connect() {
  if (!data) return;
  const { key, command: cli, manage, discover, repositories } = data;
  if (data.example) {
    dialog(
      "接入自己的仓库",
      `<div class="registration">
      <p>当前示例只包含两个临时 Git 仓库。请在已初始化的真实仓库中执行登记命令，并在另一个端口打开只读总览。</p>
      ${command(cli + " repos add my-project")}
      ${command(cli + " ui --global --port 0")}
      <p>确认仓库可信后，可另行开启管理模式。</p>
      ${command(cli + " ui --global --manage --port 0")}
    </div>`,
    );
    return;
  }
  let candidates = [];
  if (discover) {
    try {
      ({ candidates } = await api("candidates"));
    } catch (e) {
      toast(e.message, "error");
      return;
    }
    if (data.key !== key) {
      toast("仓库清单已变更，请重新打开。", "error");
      return;
    }
  }
  const direct = !!candidates.length;
  const failure = '<p class="error-text" id="conflict" role="alert" hidden></p>';
  const select = direct
    ? `<label class="form-field"><span>待接入仓库</span>
    <select id="candidate"><option value="">选择已初始化的仓库</option>
      ${candidates.map((c) => `<option value="${c.token}">${h(c.folder)} · ${h(c.repo)} / ${h(c.base)}</option>`).join("")}
    </select></label>`
    : "";
  const detach = repositories.length
    ? `<section class="detach">
    <label class="form-field"><span>已登记仓库</span><select id="registered">
    <option value="">选择要移除的仓库</option>
    ${repositories.map((r) => `<option value="${r.id}">${h(r.id)} · ${h(r.repo || "连接不可用")}</option>`).join("")}</select></label>
    ${manage ? '<button class="secondary" id="remove" disabled>取消登记</button>' : ""}</section>`
    : "";
  dialog(
    "接入本地仓库",
    `<div class="registration">
    ${discover ? `<p>仅列出 <code>${h(discover)}</code> 下已初始化的直属仓库。${direct ? "" : "没有可接入的新仓库。"}</p>` : ""}
    ${direct ? select : "<p>在终端进入已执行过 <code>ronde init</code> 的可信仓库，给它起一个唯一 ID。登记后工作台会自动刷新。</p>"}
    <label class="form-field"><span>仓库 ID</span><input id="identifier" placeholder="my-project" maxlength="63" value="${direct ? "" : "my-project"}" autocomplete="off" spellcheck="false"></label>
    ${
      direct
        ? `<p class="hint">仅接入可信仓库。工作台不会自动派发任务。若有终端正在对本清单执行 <code>run --global --watch</code>，该进程会开始调度新仓库。</p>
    <button class="primary" id="add" disabled>确认接入</button>`
        : ""
    }
    ${failure}
    <div id="connect-command"></div>
    ${!direct && manage ? '<p class="hint">启动全局服务时加 <code>--discover 可信父目录</code>，可在这里直接选择仓库。</p>' : ""}
    ${detach}
    ${!manage && detach ? '<p>取消登记会停止该仓库的新派发，并保留原仓库、任务和证据。</p><div id="disconnect-command"></div>' : ""}
    </div>`,
  );
  const input = el("identifier");
  input.oninput = () => {
    const id = input.value;
    const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(id);
    const error = !valid
      ? "请使用字母、数字、短横线或下划线，首位为字母或数字。"
      : repositories.some((r) => r.id === id)
        ? "仓库 ID 已登记，请使用其他名称。"
        : "";
    if (direct) el("add").disabled = !!error || !el("candidate").value;
    fill(
      el("connect-command"),
      error && id ? error : valid && !direct ? command(cli + " repos add " + id) : "",
    );
  };
  if (direct) {
    const candidate = el("candidate");
    candidate.onchange = () => {
      const item = candidates.find((c) => c.token === candidate.value);
      input.value = item
        ? item.folder
            .replace(/[^A-Za-z0-9_-]/g, "-")
            .replace(/^[-_]+/, "")
            .slice(0, 63)
        : "";
      input.oninput();
    };
    el("add").onclick = (e) =>
      saveRegistration(
        { action: "add", candidate: candidate.value, id: input.value },
        key,
        e.currentTarget,
      );
    candidate.focus();
  } else input.select();
  input.oninput();
  if (el("disconnect-command")) {
    const registered = el("registered");
    registered.onchange = () =>
      fill(
        el("disconnect-command"),
        registered.value ? command(cli + " repos remove " + registered.value) : "",
      );
  }
  if (el("remove")) {
    const registered = el("registered");
    registered.onchange = () => {
      el("remove").disabled = !registered.value;
    };
    el("remove").onclick = () => {
      const id = registered.value;
      dialog(
        "取消登记 · " + id,
        `<p>工作台和使用这份清单的全局调度器将停止派发新任务，等待当前阶段结束。原仓库、任务和证据都会保留。</p>
        ${failure}<div class="button-row"><button class="secondary" data-do="close">返回</button>
        <button class="primary" id="detach">确认取消登记</button></div>`,
      );
      el("detach").onclick = (e) =>
        saveRegistration({ action: "remove", id }, key, e.currentTarget);
    };
  }
}
function controls() {
  const targets = data.repositories.filter((r) => chosen.has(r.id));
  const stop = el("action").value === "stop";
  const all = el("all");
  if (all) {
    const inputs = $$("[data-choice]:enabled");
    for (const input of $$("[data-choice]")) input.checked = chosen.has(input.dataset.choice);
    all.disabled = !inputs.length;
    all.checked = targets.length > 0 && targets.length === inputs.length;
    all.indeterminate = targets.length > 0 && !all.checked;
  }
  el("selection").textContent = targets.length ? "已选 " + targets.length + " 个" : "";
  const canStart =
    targets.length > 0 &&
    targets.every((r) => {
      const job = repositoryJob(r);
      const running = job && !job.finished;
      return stop
        ? running &&
            !job.submitting &&
            !job.stopping &&
            ["plan", "run", "watch"].includes(job.action)
        : !r.error && !running;
    });
  el("schedule").disabled = !canStart || unavailable;
  el("schedule").title = canStart
    ? "调度所选仓库"
    : !targets.length
      ? "请先勾选仓库"
      : stop
        ? "只能停止正在执行或轮询的仓库"
        : "请选择空闲且可用的仓库";
}
const explanations = {
  sync: "拉取远端状态并检查依赖。失效的就绪请求可能会退回草稿。",
  plan: "同步仓库，准备工作目录并调用规划 Agent。会消耗模型用量。",
  run: "同步并执行一轮。可能调用模型和已获授权的 MCP、运行本地命令、提交、推送和更新 PR 或 MR。",
  watch:
    "反复同步和执行，直至停止。关闭网页后仍会继续，可能调用模型和已授权的 MCP、推送和更新 PR 或 MR。",
  doctor: "检查各仓库的命令、配置与远端连接，不启动模型。",
  stop: "停止所选仓库的批量调度，等待当前阶段保存进度。单独启动的任务和其他终端的任务继续运行。",
};
function mcpNotice(action) {
  if (!["run", "watch", "plan"].includes(action)) return "";
  const tasks = data.tasks.filter((t) => chosen.has(t.repository) && t.status !== "done" && t.mcp);
  if (!tasks.length) return "";
  const listed = tasks
    .slice(0, 8)
    .map((t) => `<li><b>${h(t.repository)}#${t.id}</b> ${h(t.mcp.label)}</li>`);
  return `<p>当前有 ${format(tasks.length)} 个未合并任务配置了 MCP。${action === "plan" ? "仅规划不会连接工具。" : "执行时会重新校验授权。"}</p>
    <ul class="targets">${listed.join("")}</ul>
    ${tasks.length > listed.length ? '<p class="hint">其余任务可在总览筛选「已配置 MCP」查看。</p>' : ""}`;
}
function schedule() {
  const action = el("action").value;
  const targets = data.repositories
    .filter((r) => chosen.has(r.id))
    .map((r) => ({ ...r, job: repositoryJob(r) }));
  const body =
    action === "stop"
      ? { action, jobs: targets.map((r) => ({ id: r.id, job: r.job.id })) }
      : { action, repositories: targets.map((r) => r.id) };
  const key = data.key;
  dialog(
    (jobNames[action] ?? "停止调度") + " · " + targets.length + " 个仓库",
    `<p>${explanations[action]}</p>
    <ul class="targets">${targets.map((r) => `<li><b>${h(r.id)}</b> ${h(r.repo)} · ${h(r.base)}</li>`).join("")}</ul>
    ${mcpNotice(action)}
    <p class="error-text" role="alert" id="conflict" hidden></p>
    <div class="button-row"><button class="secondary" data-do="close">取消</button>
    <button id="confirm" class="primary">确认${jobNames[action] ?? "停止"}</button></div>`,
  );
  el("confirm").onclick = async () => {
    const confirm = el("confirm");
    confirm.disabled = true;
    try {
      if (data.key !== key || unavailable) throw Error("工作台状态已变更，请关闭后重新选择。");
      modal.close();
      await submitJobs(body, render, targets);
      for (const r of targets) chosen.delete(r.id);
      controls();
      toast("已提交 " + targets.length + " 个仓库的操作");
      await refresh();
    } catch (e) {
      if (modal.open && confirm.isConnected) {
        el("conflict").textContent = e.message;
        el("conflict").hidden = false;
      } else toast(e.message, "error");
      await refresh();
    }
  };
}
function repository(r) {
  const c = r.counts;
  const job = repositoryJob(r);
  const running = job && !job.finished;
  const warning = r.error || job?.error || job?.warning || r.warning;
  const completed = {
    sync: "同步完成",
    plan: "规划完成",
    run: "本轮完成",
    doctor: "自检完成",
    watch: "调度结束",
  };
  const label =
    r.taskJobs && !running
      ? r.taskJobs + " 项单独操作"
      : job?.error
        ? "操作失败"
        : job
          ? job.finished && !job.stopping
            ? completed[job.action]
            : jobLabel(job)
          : c?.running
            ? "运行中"
            : "空闲";
  const name = `<span class="repo-mark">${icon("repo", 17)}</span><span class="name"><b>${h(r.id)}</b>
    <small>${r.repo ? h(r.repo) + " · " + h(r.base) : "连接不可用"}</small></span>`;
  return `<div class="repo-row" data-repo="${r.id}">
    ${data.manage ? `<input data-choice="${r.id}" type="checkbox" aria-label="选择仓库 ${h(r.id)}" ${chosen.has(r.id) ? "checked" : ""} ${r.error && !running ? "disabled" : ""}>` : ""}
    ${r.error ? `<div class="identity">${name}</div>` : `<a class="identity" href="/repos/${r.id}/">${name}</a>`}
    <span class="digits">${c?.tasks ?? "—"}<small>任务</small></span>
    <span class="digits ${c?.attention ? "important" : ""}">${c?.attention ?? "—"}<small>需关注</small></span>
    <span class="digits">${c ? c.running + " / " + r.maxWorkers : "—"}<small>运行中</small></span>
    <span class="last" title="${stamp(r.health?.lastSuccessAt)}">${relative(r.health?.lastSuccessAt)}</span>
    <span class="job-state ${warning ? "alert" : running ? "active" : ""}">${icon(warning ? "alert" : running ? "running" : job ? "check" : "clock", 14)}${h(r.error ? "不可用" : label)}</span>
    ${r.error ? "" : `<a class="open" href="/repos/${r.id}/" aria-label="打开仓库 ${r.id}">进入${icon("next", 15)}</a>`}
    ${warning ? `<p class="error-text">${h(warning)}</p>` : ""}
  </div>`;
}
const order = { attention: 0, running: 1, waiting: 2, done: 3 };
function renderTasks() {
  const subset = el("subset").value;
  const query = el("query").value.trim().toLowerCase();
  const ref = /^([a-z0-9_-]+)\s*#(\d+)$/.exec(query);
  const names = new Map(data.repositories.map((r) => [r.id, r.repo]));
  const matches = data.tasks
    .filter((t) => {
      if (subset === "mcp") {
        if (!t.mcp) return false;
      } else if (subset === "queued") {
        if (t.status !== "queued" || t.running) return false;
      } else if (subset !== "all" && t.state !== subset && t.status !== subset) return false;
      if (ref) return t.repository.toLowerCase() === ref[1] && t.id === Number(ref[2]);
      return (
        !query ||
        [
          t.repository,
          names.get(t.repository),
          "#" + t.id,
          t.title,
          t.pull ? "!" + t.pull : "",
          t.mcp?.label,
        ]
          .join(" ")
          .toLowerCase()
          .includes(query)
      );
    })
    .sort((a, b) => order[a.state] - order[b.state] || b.updated.localeCompare(a.updated));
  el("total").textContent = format(matches.length);
  const links = matches.slice(0, visible).map(
    (t) => `<a href="/repos/${t.repository}/#task/${t.id}" class="work-row">
     <span class="ref">${h(t.repository)} <b>#${t.id}</b></span>
     <span class="title">${h(t.title)}${t.mcp ? `<small class="integration" title="${h(t.mcp.label)}">${h(t.mcp.label)}</small>` : ""}</span><span class="stage">${h(t.phase)}</span>
     ${stateBadge(t)}<time>${stamp(t.updated, "short")}</time>${icon("next", 15)}</a>`,
  );
  fill(
    el("task-list"),
    links.join("") ||
      empty(
        "list",
        data.tasks.length ? "没有匹配的任务" : "暂时没有任务",
        data.tasks.length
          ? "尝试其他关键词或任务状态。"
          : "同步仓库后，符合标签的 Issue 会显示在这里。",
      ),
  );
  el("more").hidden = matches.length <= visible;
}
function render() {
  const repos = data.repositories;
  const totals = data.totals;
  el("mode").textContent = data.example ? "离线示例" : data.manage ? "本地管理" : "本地只读";
  el("example").hidden = !data.example;
  if (data.example) {
    const first = data.tasks.find((t) => t.repository === "badges" && t.id === 1);
    const help =
      first?.status === "ready" || first?.status === "done"
        ? "，在「实现」阶段核对 Worker 的 MCP 配置和调用记录。"
        : "，在「配置 MCP」中试用只读工具，或让协调 Agent 决定。";
    fill(
      el("example"),
      '当前仅操作临时仓库。打开 <a class="link" href="/repos/badges/#task/1">badges #1</a>' + help,
    );
  }
  el("capacity").innerHTML =
    (totals.tasks
      ? `<span id="usage" title="已记录的用量 · ${format(totals.missing)} 次会话缺少统计">${format(totals.tokens)}${totals.missing ? "+" : ""} tokens</span>`
      : "") +
    icon("layers", 16) +
    " 全局并发 <b>" +
    data.active +
    " / " +
    data.maxWorkers +
    "</b>";
  el("count").textContent = repos.length;
  const metrics = [
    ["任务总数", totals.tasks],
    ["排队中", totals.queued],
    ["运行中", totals.running],
    ["需关注", totals.attention],
    ["待合并", totals.ready],
    ["已合并", totals.done],
  ];
  fill(
    el("numbers"),
    metrics
      .map(([label, value]) => `<div><span>${label}</span><strong>${format(value)}</strong></div>`)
      .join(""),
  );
  el("dispatch").hidden = !data.manage || !repos.length;
  el("work").hidden = !repos.length;
  for (const id of chosen)
    if (!repos.some((r) => r.id === id && (!r.error || (r.job && !r.job.finished))))
      chosen.delete(id);
  const before = document.activeElement;
  const focus = before.dataset.choice;
  const href = before.getAttribute("href");
  const head = `<div class="repo-row legend">${data.manage ? '<input id="all" aria-label="选择全部仓库" type="checkbox">' : ""}
   <span>仓库 / 分支</span><span>任务</span><span>需关注</span><span>运行 / 上限</span><span class="last">上次同步</span><span>调度状态</span></div>`;
  el("repositories").classList.toggle("managed", data.manage);
  fill(
    el("repositories"),
    repos.length
      ? head + repos.map(repository).join("")
      : empty(
          "folder",
          "还没有接入仓库",
          data.discover
            ? "从可信目录选择已初始化的 Git 仓库。"
            : "在本机终端登记已初始化的 Git 仓库。",
          '<button class="primary" data-do="connect">' +
            (data.discover ? "选择仓库" : "查看接入命令") +
            "</button>",
        ),
  );
  controls();
  renderTasks();
  if (!before.isConnected) {
    const next = focus
      ? $('[data-choice="' + focus + '"]')
      : before.id === "all"
        ? el("all")
        : href
          ? $$("a").find((a) => a.getAttribute("href") === href)
          : null;
    next?.focus({ preventScroll: true });
  }
}
let readingIncidents = false;
async function incidents() {
  if (readingIncidents || !el("global-coordinator").open || !app.project) return;
  readingIncidents = true;
  const root = el("global-incidents");
  try {
    const result = await api("coordinator");
    const rows = result.groups.flatMap((group) => [
      ...(group.repositories.length > 1
        ? [
            `<p><b>${h(group.judgment)}</b> · 共 ${group.occurrences} 次 · ${group.affected} 项任务 · ${group.repositories.length} 个仓库</p>`,
          ]
        : []),
      ...group.repositories.map(
        (g) => `<a href="/repos/${encodeURIComponent(g.repository)}/#coordinator">
      <b>${h(g.repository)}</b><span>${h(g.judgment)}</span><span>${g.occurrences} 次 · ${g.issues.length} 项任务 · ${g.waitingMs ? "等待 " + Math.floor(g.waitingMs / 60000) + " 分钟" : "无等待"}</span>${icon("next", 15)}</a>`,
      ),
    ]);
    fill(
      root,
      (result.unavailable?.length
        ? "<p>暂时无法核对 " + result.unavailable.map(h).join("、") + "</p>"
        : "") + (rows.join("") || "<p>已接入仓库暂无异常记录。</p>"),
    );
  } catch (error) {
    root.textContent = error.message;
  } finally {
    readingIncidents = false;
  }
}
el("global-coordinator").ontoggle = incidents;

async function refresh() {
  if (busy) {
    pending = true;
    return;
  }
  clearTimeout(timer);
  busy = true;
  try {
    const next = await readSnapshot("repositories");
    if (data && data.key !== next.key) chosen.clear();
    data = app.data = next;
    el("clock").textContent = "读取于 " + stamp(new Date(), "clock");
    app.project = { instance: data.instance, key: data.key };
    el("failure").hidden = true;
    unavailable = false;
    render();
    void incidents();
    if (location.hash === "#connect") {
      history.replaceState(null, "", "/");
      await connect();
    }
  } catch (e) {
    unavailable = true;
    el("failure").hidden = false;
    el("failure").textContent = e.message;
    el("schedule").disabled = true;
  } finally {
    busy = false;
    if (!document.hidden)
      timer = setTimeout(
        refresh,
        pending
          ? 0
          : data?.repositories.some((r) => r.taskJobs || (r.job && !r.job.finished))
            ? 1200
            : 4000,
      );
    pending = false;
  }
}
el("register").onclick = connect;
el("refresh").onclick = () => {
  if (app.replaced) return location.reload();
  const button = el("refresh");
  button.classList.add("working");
  refresh().finally(() => setTimeout(() => button.classList.remove("working"), 450));
};
el("repositories").onchange = (e) => {
  const box = e.target;
  for (const input of $$("[data-choice]")) {
    if (input.disabled || (input !== box && box.id !== "all")) continue;
    input.checked = box.checked;
    if (box.checked) chosen.add(input.dataset.choice);
    else chosen.delete(input.dataset.choice);
  }
  controls();
};
el("action").onchange = controls;
el("schedule").onclick = schedule;
el("query").oninput = el("subset").onchange = () => {
  visible = limit;
  renderTasks();
};
el("more").onclick = () => {
  visible += limit;
  renderTasks();
};
document.addEventListener("click", (e) => {
  const target = e.target.closest("[data-do]");
  if (target?.dataset.do === "close") modal.close();
  if (target?.dataset.do === "connect") connect();
  if (target?.dataset.do === "copy") copy(target.dataset.copy);
  const coordinator = el("global-coordinator");
  if (coordinator.open && !coordinator.contains(e.target)) coordinator.open = false;
});
document.addEventListener("keydown", (e) => {
  const coordinator = el("global-coordinator");
  if (e.key !== "Escape" || !coordinator.open) return;
  coordinator.open = false;
  $("summary", coordinator)?.focus();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(timer);
  else refresh();
});
refresh();
