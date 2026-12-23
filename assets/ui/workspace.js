import {
  $,
  $$,
  app,
  byId,
  h,
  icon,
  selected,
  tasks,
  button,
  api,
  readSnapshot,
  toast,
  copy,
  empty,
  reduced,
  placeIndicator,
  storage,
  stamp,
  narrow,
  sig,
  jobActive,
  jobLabel,
  jobName,
  jobs,
  pullLabel,
  stageNames,
  tabNames,
  relative,
  refreshElapsed,
  fill,
} from "./common.js";
import {
  filtered,
  filters,
  renderQueue,
  resetFilters,
  locate,
  observeQueue,
  sorts,
} from "./queue.js";
import { renderDetail, detailAction, updateDetailIndicator } from "./inspector.js";
import { renderMonitor, monitorAction, refreshClocks } from "./monitor.js";
import {
  openMenu,
  closeMenu,
  dialogAction,
  dialogSubmit,
  shortcuts,
  updateDialog,
} from "./dialogs.js";

const pages = {
  board: ["任务编排", "tree"],
  overview: ["运行概览", "activity"],
  coordinator: ["协调中心", "scope"],
  retro: ["复盘", "chart"],
};
const interval = () => (jobActive() || tasks().some((t) => t.running) ? 1100 : 3000);
const nav = byId("pages");
nav.innerHTML =
  `<i class="indicator"></i>` +
  Object.entries(pages)
    .map(
      ([id, [name, glyph]]) =>
        `<a href="#${id}" data-page="${id}" aria-label="${name}">${icon(glyph, 16)}${name}</a>`,
    )
    .join("");
for (const el of $$("i[data-icon]")) el.outerHTML = icon(el.dataset.icon);
const sort = storage.get("sort", "priority");
if (Object.hasOwn(sorts, sort)) app.sort = sort;

function highlightNav() {
  for (const link of $$("a", nav)) {
    if (link.dataset.page === app.page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  placeIndicator(nav, $("[aria-current]", nav));
}
function renderProject() {
  const p = app.project;
  if (p.repository) {
    const brand = $(".identity .brand");
    brand.href = "/";
    brand.setAttribute("aria-label", "Ronde · 返回全局工作台");
    brand.title = "返回全局工作台";
  }
  const slash = p.repo.lastIndexOf("/");
  const owner = p.repo.slice(0, slash);
  const repo = p.repo.slice(slash + 1);
  byId("query").setAttribute("aria-label", "搜索任务编号、标题或 " + pullLabel());
  const el = byId("repo");
  el.title =
    p.repo + " · " + (p.example ? "临时示例仓库" : p.manage ? "本地管理" : "只读") + " · 仓库设置";
  const name = p.repository
    ? `<b>${h(p.repository)}</b><span class="owner"> · ${h(p.repo)}</span>`
    : `<span class="owner">${h(owner)} / </span><b>${h(repo)}</b>`;
  el.innerHTML = `${icon("repo", 16)}<span class="repo-name">${name}</span>${p.example ? '<span class="repo-tag">示例</span>' : ""}${icon("down", 14)}`;
}

let closedJobs;
function renderStatus() {
  const p = app.project,
    d = app.data;
  const stale = app.error;
  const running = jobs().filter((j) => !j.finished);
  const job = running[0] ?? jobs()[0];
  const busy = running.length > 0;
  const submitting = running.some((j) => j.submitting);
  const syncing = running.some((j) => j.action === "sync" && !j.issue);
  const actions = byId("actions");
  const run = `<button class="primary" data-do="run-menu" aria-haspopup="true">${icon(busy ? "running" : "play", 14)}${submitting ? "提交中" : syncing ? "同步中" : p?.manage ? "运行" : "运行命令"}${icon("down", 14)}</button>`;
  const quick = p
    ? '<button class="plain palette-launch" data-do="palette" title="快速跳转" aria-keyshortcuts="Control+k Meta+k">' +
      icon("search", 15) +
      "<span>快速跳转</span><kbd>" +
      (/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K") +
      "</kbd></button>"
    : "";
  fill(
    actions,
    quick +
      button("refresh", "刷新本地状态", "refresh", "square", 'id="refresh"') +
      (p
        ? button("terminal", "常用命令", "terminal", "square terminal") +
          '<span class="separator"></span>' +
          run
        : ""),
  );
  const notice = byId("notice");
  const warning = stale || d?.warning;
  notice.hidden = !warning;
  if (warning)
    fill(
      notice,
      `<div class="banner" id="warning">${icon("alert")}<span>${h(warning)}${stale && d ? " 现保留上次读取的状态。" : ""}</span><button data-do="refresh" class="plain">${app.replaced ? "重新加载网页" : "重新读取"}</button></div>`,
    );
  if (!p) return;
  const active = tasks().filter((t) => t.running).length;
  const sync = d?.health?.lastSuccessAt;
  const mode = p.manage ? "本地管理" : "本地只读";
  const state = stale ? "连接异常" : app.paused ? "已暂停刷新" : "实时连接";
  fill(
    byId("connection"),
    `<button class="plain" data-do="project" title="${h(mode + " · " + p.repo)}"><span class="dot ${stale ? "error" : app.paused ? "attention" : "done"}"></span>${state}</button>
    <span class="separator local-sep"></span><span class="local-profile">${mode}</span>
    <span class="separator base-sep"></span><span class="row branch-name"><span class="row">${icon("branch", 14)}</span><span class="ellipsis" title="${h(p.base)}">${h(p.base)}</span></span>`,
  );
  const showJob =
    job && (busy || job.error || job.warning || Date.now() - Date.parse(job.finished) < 90000);
  const jobText = busy
    ? running.length > 1
      ? running.length + " 项操作中"
      : jobLabel(job)
    : job?.error
      ? "执行失败"
      : job?.stopping
        ? "已停止"
        : job
          ? jobName(job) + "完成"
          : "";
  fill(
    byId("progress"),
    `${showJob ? `<button class="plain job-alert ${job.error ? "error" : job.warning ? "attention" : busy ? "running" : "done"}" data-do="job-details">${icon(job.error || job.warning ? "alert" : busy ? "running" : "done", 14)}${h(jobText)}</button><span class="separator"></span>` : ""}
    <span class="row status-detail">${icon("layers", 14)}执行槽位 ${active} / ${p.maxWorkers}</span>
    <span class="separator"></span>
    <button class="plain sync-label" data-do="project" title="上次远端同步 · ${stamp(sync)}">${sync ? "仓库同步于 " + stamp(sync, "local") : "尚未同步仓库"}</button>`,
  );
  const when = app.lastRead ? "读取于 " + stamp(app.lastRead, "second") : "等待读取";
  const preferences = byId("preferences");
  const activePreference = preferences.contains(document.activeElement)
    ? document.activeElement.dataset.do
    : null;
  fill(
    preferences,
    `<span class="local-time">${app.paused ? when : "每 " + interval() / 1000 + " 秒刷新"}</span>` +
      button("pause", app.paused ? "继续自动刷新" : "暂停自动刷新", app.paused ? "play" : "pause") +
      button("shortcuts", "快捷键与操作帮助  ?", "keyboard", "square hotkeys"),
  );
  $(".local-time", preferences).title = "本地队列" + when;
  if (activePreference && !preferences.contains(document.activeElement))
    $(`[data-do="${activePreference}"]`, preferences)?.focus({ preventScroll: true });
  const completed = jobs().filter((j) => j.finished);
  const fresh = completed.filter((j) =>
    closedJobs ? !closedJobs.has(j.id) : Date.now() - Date.parse(j.finished) < 8000,
  );
  closedJobs = new Set(completed.map((j) => j.id));
  const last = fresh.find((j) => j.error) ?? fresh[0];
  if (last) {
    const result = last.error ? "失败，请查看执行记录" : last.stopping ? "已停止" : "完成";
    toast(jobName(last) + result, last.error ? "error" : "ok");
  }
}

function currentRoute() {
  if (app.page !== "board") return "#" + app.page;
  if (!app.selected) return "#board";
  const view = narrow() && !app.inspecting && !app.expanded ? "map" : "task";
  return `#${view}/${app.selected}/${app.step}/${app.tab}`;
}
export function putRoute(push = false) {
  const next = currentRoute();
  if (location.hash === next) return;
  const fromMap = push ? location.hash.startsWith("#map/") : history.state?.fromMap;
  const state = next.startsWith("#task/") && fromMap ? { fromMap: true } : null;
  history[push ? "pushState" : "replaceState"](state, "", next);
}
function setSelection(t, step = null, tab = "stage") {
  const changed = app.selected !== (t?.id ?? null);
  if (changed) {
    app.detailError = "";
    app.detail = null;
    app.choice = null;
    app.readingVersion = null;
  }
  app.selected = t?.id ?? null;
  app.step = step ?? t?.stage ?? null;
  app.tab = tab;
  if (!t) {
    app.expanded = false;
    app.inspecting = false;
  }
  app.follow = step == null || step === t?.stage;
}
function navigateHash(first = false) {
  if (!app.data) return;
  const hash = location.hash.slice(1);
  const match = /^(?:task|map)\/([1-9]\d*)(?:\/([0-5])\/(stage|brief|proof|history))?$/.exec(hash);
  app.page = Object.hasOwn(pages, hash) ? hash : "board";
  app.expanded = false;
  app.inspecting = false;
  if (match) {
    const t = tasks().find((t) => t.id === Number(match[1]));
    if (t) {
      if (!filtered().includes(t)) resetFilters();
      setSelection(t, match[2] === undefined ? null : Number(match[2]), match[3] ?? "stage");
      app.inspecting = narrow() && hash.startsWith("task/");
      app.hidePane = false;
    } else toast("当前仓库没有这项任务。", "info");
  }
  if (!selected()) {
    const rows = filtered();
    const focus =
      first === true && app.project.example ? rows.find((t) => t.phase === "选择方案") : null;
    setSelection(focus ?? rows[0]);
  }
  draw(true);
  if (app.page === "board" && (!first || match)) putRoute();
}
function chooseTask(id, step = null, { jump = false, open = false, tab = "stage" } = {}) {
  const t = tasks().find((t) => t.id === id);
  if (!t) {
    toast("本地尚未同步 #" + id + "，请先同步仓库。", "info");
    return;
  }
  if (!filtered().includes(t)) resetFilters();
  const fromPage = app.page !== "board";
  const opening = narrow() && !app.inspecting && open;
  if (!fromPage && (jump || opening) && !location.hash.startsWith("#task/")) putRoute();
  app.page = "board";
  app.inspecting = narrow() && (open || jump);
  if (open || jump) app.hidePane = false;
  setSelection(t, step, tab);
  putRoute(jump || fromPage || opening);
  draw(fromPage);
}
function filterChanged() {
  const rows = filtered();
  if (!rows.some((t) => t.id === app.selected)) setSelection(rows[0]);
  app.inspecting = false;
  app.expanded = false;
  putRoute();
  renderBoard();
  locate(false);
}
function draw(transition = false, recheck = false) {
  if (!app.data) return;
  highlightNav();
  for (const id in pages) {
    const page = byId(id);
    page.hidden = id !== app.page;
    if (!page.hidden && transition && !reduced())
      page.animate([{ transform: "translateY(7px)" }, { transform: "none" }], {
        duration: 270,
        easing: "cubic-bezier(.2,.75,.22,1)",
      });
  }
  if (app.page !== "overview" && document.body.classList.contains("focused"))
    $("[data-do=focus-monitor]")?.click();
  document.body.classList.toggle("dark", app.page === "overview");
  document.title = pages[app.page][0] + " · " + app.project.repo + " · Ronde";
  byId("starting").hidden = true;
  renderStatus();
  if (app.page === "board") renderBoard(recheck);
  else renderMonitor(transition || recheck);
  updateDialog();
}

let detailRequest;
function renderBoard(recheck = false) {
  renderQueue();
  const t = selected();
  if (!t) {
    detailRequest?.abort();
    app.detail = null;
    return;
  }
  const key = sig(t);
  if (sig(app.detail) === key && !recheck && !app.detailError) {
    renderDetail();
    return;
  }
  if (!detailRequest?.signal.aborted && detailRequest?.key === key) {
    renderDetail();
    return;
  }
  detailRequest?.abort();
  const req = (detailRequest = new AbortController());
  req.key = key;
  app.detailError = "";
  renderDetail();
  api("tasks/" + t.id, undefined, AbortSignal.any([req.signal, AbortSignal.timeout(16000)]))
    .then((data) => {
      if (req.signal.aborted || key !== sig(selected())) return;
      if (sig(data) !== key) {
        refresh(true);
        return;
      }
      if (!app.detail || app.detail.id !== data.id) app.readingVersion = null;
      if (app.detail?.version !== data.version || app.detail?.status !== data.status)
        app.choice = null;
      app.detail = data;
      app.detailError = "";
      renderDetail();
    })
    .catch((e) => {
      if (req.signal.aborted) return;
      app.detailError = e.message;
      renderDetail();
    })
    .finally(() => {
      if (detailRequest === req) detailRequest = null;
    });
}
let timer,
  loading,
  scheduled = false,
  first = true;
function planRefresh() {
  clearTimeout(timer);
  if (!app.paused && !document.hidden) timer = setTimeout(refresh, app.error ? 5000 : interval());
}

async function load(force) {
  try {
    if (!app.project) {
      app.project = await api("project");
      renderProject();
    }
    const data = await readSnapshot("status");
    if (data.repo !== app.project.repo || data.demo || data.instance !== app.project.instance) {
      app.replaced = true;
      throw Error("本机服务已重新启动或切换仓库，请重新加载网页。");
    }
    const restored = !!app.error;
    app.error = "";
    app.lastRead = new Date().toISOString();
    if (data === app.data && !force && !restored && !app.detailError) {
      renderStatus();
      if (app.page === "overview" || app.page === "coordinator") renderMonitor();
      if (app.page === "board" && app.project.coordinator && app.tab === "history")
        renderBoard(true);
      return;
    }
    const old = selected();
    if (app.data && app.data.generation !== undefined && app.data.generation === data.generation)
      data.tasks = app.data.tasks;
    app.data = data;
    if (first) {
      first = false;
      navigateHash(true);
    } else {
      const next = selected();
      if (next && app.follow && next.stage !== old?.stage) {
        app.step = next.stage;
        if (app.page === "board" && /^#(?:map|task)\//.test(location.hash)) putRoute();
      }
      if (!next || !filtered().includes(next)) {
        setSelection(filtered()[0]);
        if (old) toast("#" + old.id + " 已离开当前筛选范围。", "info");
        if (app.page === "board") putRoute();
      }
      draw(false, force || restored);
    }
  } catch (e) {
    app.error = e.message;
    if (!app.data)
      byId("starting").innerHTML = empty(
        "disk",
        "队列暂不可用",
        e.message,
        `<button class="secondary" data-do="refresh">重新连接</button>`,
      );
    renderStatus();
    updateDialog();
  }
}
function refresh(force = false) {
  clearTimeout(timer);
  if (loading) {
    if (force === true) scheduled = true;
    return loading;
  }
  if (force === true) byId("refresh")?.classList.add("working");
  loading = load(force === true).finally(() => {
    loading = null;
    if (force === true) setTimeout(() => byId("refresh")?.classList.remove("working"), 550);
    if (scheduled) {
      scheduled = false;
      refresh(true);
    } else planRefresh();
  });
  return loading;
}
const hooks = { refresh, draw, chooseTask, filterChanged, renderBoard, putRoute };
function act(el) {
  const { do: action, id, filter, sort, status, tab, step } = el.dataset;
  if (!action) return;
  if (action !== "filters" && action !== "run-menu" && action !== "task-menu") closeMenu();
  if (action === "refresh") {
    if (app.replaced) location.reload();
    else refresh(true);
    return;
  }
  if (!app.project) return;
  switch (action) {
    case "pause":
      app.paused = !app.paused;
      if (!app.paused) refresh(true);
      else planRefresh();
      renderStatus();
      return;
    case "run-menu":
    case "task-menu":
    case "filters":
      openMenu(action, el);
      return;
    case "filter":
      if (Object.hasOwn(filters, filter)) {
        app.filter = filter;
        app.status = "";
        filterChanged();
      }
      return;
    case "clear-criterion":
      if (el.dataset.key === "status") app.status = "";
      if (el.dataset.key === "stage") app.stageFilter = "";
      if (el.dataset.key === "sort") {
        app.sort = "priority";
        storage.set("sort", app.sort);
      }
      filterChanged();
      return;
    case "stage-filter":
      app.stageFilter = el.dataset.stage;
      filterChanged();
      return;
    case "status":
      app.filter = status === "running" ? "running" : "all";
      app.status = status === "running" ? "" : status;
      filterChanged();
      return;
    case "sort":
      if (Object.hasOwn(sorts, sort)) {
        app.sort = sort;
        storage.set("sort", sort);
        filterChanged();
      }
      return;
    case "reset-filters":
      resetFilters();
      app.sort = "priority";
      storage.set("sort", app.sort);
      filterChanged();
      return;
    case "density":
      app.compact = !app.compact;
      storage.set("compact", app.compact);
      renderQueue();
      locate(false);
      return;
    case "locate":
      locate();
      return;
    case "toggle-pane":
      if (narrow()) {
        putRoute();
        app.inspecting = true;
        app.hidePane = false;
        putRoute(true);
      } else {
        const board = byId("board");
        board.classList.add("folding");
        clearTimeout(board.finish);
        board.finish = setTimeout(() => board.classList.remove("folding"), 390);
        app.hidePane = !app.hidePane;
      }
      renderBoard();
      return;
    case "previous":
    case "next": {
      const rows = filtered();
      const t = rows[rows.indexOf(selected()) + (action === "next" ? 1 : -1)];
      if (t) chooseTask(t.id, null, { tab: app.tab });
      return;
    }
    case "task":
      chooseTask(Number(id), null, { open: app.selected === Number(id) });
      return;
    case "jump":
      chooseTask(Number(id), null, { jump: true, tab: tab ?? "stage" });
      return;
    case "step":
      chooseTask(app.selected, Number(step), { open: true });
      return;
    case "tab":
      if (Object.hasOwn(tabNames, tab)) {
        app.tab = tab;
        putRoute();
        renderDetail();
      }
      return;
    case "expand":
      app.expanded = !app.expanded;
      renderBoard();
      return;
    case "back":
      if (narrow() && history.state?.fromMap) {
        history.back();
        return;
      }
      app.expanded = false;
      app.inspecting = false;
      app.hidePane = false;
      putRoute();
      renderBoard();
      locate(false);
      $(".task-node[aria-pressed=true]")?.focus({ preventScroll: true });
      return;
    case "copy":
      copy(el.dataset.copy);
      return;
    case "permalink":
      putRoute();
      copy(location.href);
      return;
  }
  if (!detailAction(action, el, hooks) && !monitorAction(action, el, hooks))
    dialogAction(action, el, hooks);
}
document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-do]");
  if (el && !el.disabled) act(el);
  else if (event.target.closest(".skip")) {
    event.preventDefault();
    byId("content").focus();
  } else if (
    event.target.closest("a[href='#board']") &&
    app.page === "board" &&
    app.data &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey
  ) {
    event.preventDefault();
    app.expanded = false;
    app.inspecting = false;
    app.hidePane = false;
    putRoute();
    renderBoard();
  }
});
document.addEventListener("submit", (event) => {
  event.preventDefault();
  dialogSubmit(event.target, event.submitter, hooks);
});
byId("query").addEventListener("input", (event) => {
  app.search = event.target.value;
  filterChanged();
});
window.addEventListener("hashchange", () => {
  closeMenu();
  const returning = app.inspecting && location.hash.startsWith("#map/");
  navigateHash();
  if (returning) $(".task-node[aria-pressed=true]")?.focus({ preventScroll: true });
});
window.addEventListener("resize", () => {
  highlightNav();
  updateDetailIndicator();
  if (byId("popover").matches(":popover-open")) closeMenu();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(timer);
  else if (!app.paused) refresh();
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || !app.data || event.altKey) return;
  if (event.ctrlKey || event.metaKey) {
    if (event.key.toLowerCase() === "k" && !byId("modal").open) {
      event.preventDefault();
      closeMenu();
      dialogAction("palette", null, hooks);
    }
    return;
  }
  if (byId("modal").open) {
    shortcuts(event, hooks);
    return;
  }
  if (byId("popover").matches(":popover-open")) return;
  const key = event.key;
  if (key === "Escape") {
    if (document.body.classList.contains("focused")) {
      $("[data-do=focus-monitor]")?.click();
      return;
    }
    if (event.target === byId("query")) {
      app.search = "";
      byId("query").value = "";
      filterChanged();
      byId("query").blur();
      return;
    }
    if (event.target.closest("textarea,input,select")) return;
    if (app.expanded || app.inspecting) act({ dataset: { do: "back" } });
    return;
  }
  if (event.target.closest("textarea,input,select,[contenteditable=true]")) return;
  if (key === "?") {
    event.preventDefault();
    dialogAction("shortcuts", null, hooks);
    return;
  }
  if (key === "/") {
    event.preventDefault();
    if (app.page === "retro") {
      byId("retro-query")?.focus();
      return;
    }
    if (app.page !== "board") {
      app.page = "board";
      putRoute(true);
    }
    app.expanded = false;
    app.inspecting = false;
    draw();
    byId("query").focus();
    byId("query").select();
    return;
  }
  if (app.page !== "board") return;
  const arrows = key === "ArrowDown" || key === "ArrowUp";
  if ((arrows && event.target.closest(".task-node")) || key === "j" || key === "k") {
    event.preventDefault();
    const list = filtered();
    const idx = list.findIndex((t) => t.id === app.selected);
    const target = list[idx + (key === "j" || key === "ArrowDown" ? 1 : -1)];
    if (target) {
      chooseTask(target.id, null, { open: app.inspecting, tab: app.tab });
      if (arrows || event.target.closest(".task-node"))
        $(".task-node[aria-pressed=true]")?.focus({ preventScroll: true });
    }
  }
  if (arrows && event.target.closest(".phase")) {
    event.preventDefault();
    const index = app.step + (key === "ArrowUp" ? -1 : 1);
    if (index >= 0 && index < stageNames.length) {
      chooseTask(app.selected, index);
      $(".phase[aria-pressed=true]")?.focus({ preventScroll: true });
    }
  }
});
// Keep a proportion rather than an absolute width so a layout saved on
// an external display still fits when the window moves to a laptop.
function observePane() {
  const divider = byId("divider");
  const board = byId("board");
  const panel = byId("inspector");
  const stored = storage.get("readerRatio", null);
  let ratio = Number.isFinite(stored) && stored > 0 && stored < 1 ? stored : null;
  let pointer;
  const width = () => panel.getBoundingClientRect().width;
  function size(desired) {
    if (narrow()) return;
    const min = 360,
      max = Math.min(960, innerWidth - 585, Math.round(innerWidth * 0.6));
    const initial = ratio ? ratio * innerWidth : Math.max(395, Math.min(680, innerWidth * 0.36));
    const px = Math.round(Math.max(min, Math.min(max, desired ?? initial)));
    board.style.setProperty("--reader-width", px + "px");
    divider.setAttribute("aria-valuemax", max);
    divider.setAttribute("aria-valuenow", px);
    divider.setAttribute("aria-valuetext", px + " 像素");
  }
  function commit() {
    ratio = width() / innerWidth;
    storage.set("readerRatio", ratio);
  }
  function reset() {
    ratio = null;
    storage.set("readerRatio", null);
    size();
  }
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    board.classList.remove("folding");
    pointer = { id: event.pointerId, x: event.clientX, width: width() };
    divider.setPointerCapture(event.pointerId);
    board.classList.add("sizing");
  });
  divider.addEventListener("pointermove", (e) => {
    if (e.pointerId === pointer?.id) size(pointer.width + pointer.x - e.clientX);
  });
  divider.addEventListener("lostpointercapture", (e) => {
    if (pointer?.id !== e.pointerId) return;
    pointer = null;
    board.classList.remove("sizing");
    if (width() > 0 && !narrow()) commit();
  });
  divider.addEventListener("dblclick", reset);
  divider.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      reset();
      return;
    }
    const step = e.shiftKey ? 60 : 16;
    const delta = { ArrowLeft: step, ArrowRight: -step, Home: -innerWidth, End: innerWidth };
    if (!Object.hasOwn(delta, e.key)) return;
    e.preventDefault();
    size(width() + delta[e.key]);
    commit();
  });
  size();
  window.addEventListener("resize", () => size());
  let wasNarrow = narrow();
  const observer = new ResizeObserver(() => {
    updateDetailIndicator();
    if (narrow() === wasNarrow) return;
    wasNarrow = narrow();
    if (app.data && app.page === "board") {
      renderBoard();
      putRoute();
    }
  });
  observer.observe(panel);
  observer.observe(board);
}

observePane();
observeQueue();
highlightNav();
refresh();
setInterval(() => {
  if (!document.hidden && app.data) {
    for (const el of $$("[data-relative]")) el.textContent = relative(el.dataset.relative);
    refreshClocks();
  }
}, 15000);
setInterval(() => {
  if (!document.hidden && !app.paused && !app.error && app.data) refreshElapsed();
}, 1000);
