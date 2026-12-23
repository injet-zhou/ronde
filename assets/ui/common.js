import { icon, escape as h, bot } from "./icons.js";
export { h, icon, bot };

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
export const byId = (id) => document.getElementById(id);
export const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const narrow = () => matchMedia("(max-width: 1000px)").matches;
export const small = () => matchMedia("(max-width: 660px)").matches;
export const format = (n) => Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
export const storage = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem("ronde.work." + key) ?? "null") ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("ronde.work." + key, JSON.stringify(value));
    } catch {
      /* Usable without persistent storage. */
    }
  },
};
export const app = {
  project: null,
  data: null,
  detail: null,
  detailError: "",
  page: "board",
  selected: null,
  step: null,
  tab: "stage",
  filter: "all",
  status: "",
  stageFilter: "",
  search: "",
  sort: "priority",
  expanded: false,
  inspecting: false,
  hidePane: false,
  compact: !!storage.get("compact", false),
  paused: false,
  error: "",
  lastRead: null,
  range: "1h",
  activity: null,
  metrics: null,
  metricsFilter: "all",
  metricsSearch: "",
  choice: null,
  readingVersion: null,
};
export const tasks = () => app.data?.tasks ?? [];
export const selected = () => tasks().find((t) => t.id === app.selected);
export const stageNames = ["需求分析", "代码实现", "仓库检查", "独立审查", "独立验收", "人工合并"];
export const stageIcons = ["sheet", "code", "tests", "review", "verify", "merge"];
export const tabNames = {
  stage: "阶段详情",
  brief: "任务说明",
  proof: "验收证据",
  history: "活动记录",
};
export const jobNames = {
  sync: "同步仓库",
  plan: "仅做规划",
  run: "执行一轮",
  watch: "持续调度",
  doctor: "环境自检",
};
// Keep local submissions out of the ETag-backed snapshot. One request may
// own an Issue, a whole workspace, or a repository on the global dashboard.
const submissions = new Map();
const recordedJobs = () => app.data?.jobs ?? (app.data?.job ? [app.data.job] : []);
export function jobs() {
  const recorded = recordedJobs();
  if (!submissions.size || app.data?.repositories) return recorded;
  const local = [...submissions.values()];
  return [
    ...local,
    ...recorded.filter((j) => {
      const pending = submissions.get(j.issue);
      return !pending || (j.finished && pending.id !== j.id);
    }),
  ];
}
export const repositoryJob = (r) => submissions.get(r.id) ?? r.job;
export const jobActive = () => jobs().some((j) => !j.finished);
export const activeJob = (issue) =>
  submissions.get(issue) ?? recordedJobs().find((j) => !j.finished && j.issue === issue);
export async function submitJobs(body, draw, repositories) {
  const stop = body.action === "stop";
  const current = stop && !repositories ? jobs().find((j) => j.id === body.job) : undefined;
  const issue = current?.issue ?? body.id;
  const targets = repositories ?? [{ id: issue, job: current }];
  if (targets.some((r) => submissions.get(r.id)?.submitting || (stop && !r.job)))
    throw Error("操作状态已变化，请核对执行记录。");
  for (const { id, job } of targets) {
    const next = stop
      ? { ...job, stopping: true }
      : { action: body.action, issue, started: new Date().toISOString() };
    submissions.set(id, { ...next, submitting: true });
  }
  try {
    draw();
    const result = await api("jobs", body);
    const accepted = repositories ? result : [{ id: issue, job: result }];
    for (const { id, job } of accepted) {
      // A fast job can already have finished in a concurrent status read.
      const seen = repositories
        ? app.data.repositories.find((r) => r.id === id)?.job
        : recordedJobs().find((j) => j.id === job.id);
      if (seen?.id === job.id && seen.finished) submissions.delete(id);
      else submissions.set(id, job);
    }
    return result;
  } catch (error) {
    for (const { id } of targets) submissions.delete(id);
    throw error;
  } finally {
    draw();
  }
}
export async function readSnapshot(path) {
  // A poll already in flight when a POST succeeds may still describe the
  // previous job. Only retire acknowledgements that predate this read.
  const accepted = [...submissions].filter(([, j]) => !j.submitting);
  const data = await api(path);
  for (const [id, job] of accepted) {
    if (submissions.get(id) === job) submissions.delete(id);
  }
  return data;
}
export const jobName = (j) =>
  j.issue
    ? "#" + j.issue + " · " + { sync: "领取 Issue", run: "执行任务", plan: "仅做规划" }[j.action]
    : jobNames[j.action];
export const activeStep = (t) =>
  app.project.manage && t?.running && !t.recovery
    ? app.data.job?.steps?.find((s) => s.id === t.id && s.revision === t.revision)
    : undefined;
export function jobLabel(job) {
  if (job.stopping) return job.finished ? "已停止" : "正在收尾";
  if (job.submitting) return jobName(job) + " · 提交中";
  if (job.action === "sync" && !job.issue && !job.finished) return "正在同步仓库";
  return jobName(job);
}
export function taskJobLabel(t) {
  if (t.running || t.status !== "queued" || t.repository) return "";
  const job = activeJob(t.id);
  if (job) {
    if (job.stopping) return "正在收尾";
    if (job.submitting) return "提交中";
    return job.action === "sync" ? "同步中" : "排队中";
  }
  // A one-shot batch has yet to select its workers. It doesn't reserve an
  // individual task, and planning never dispatches implementation stages.
  const batch = activeJob();
  if (!batch || batch.stopping || t.recovery) return "";
  if ((app.project.autonomous || t.intent) && t.intent !== "until-ready") return "";
  if (batch.action === "run" || (batch.action === "plan" && t.stage === 0))
    return batch.submitting ? "提交中" : "等待调度";
  return "";
}
export const sig = (t) => (t ? [t.id, t.revision, t.status, t.running, t.recovery].join(".") : "");
export const isCurrent = () =>
  app.detail &&
  sig(app.detail) === sig(selected()) &&
  !app.replaced &&
  !app.error &&
  !app.detailError;
export const tokenText = (t) => format(t.tokens) + (t.missing ? " +" : "") + " tokens";
export const pad = (n) => String(n).padStart(2, "0");
export function stamp(value, style = "date") {
  if (!value) return "—";
  const d = new Date(value);
  if (!Number.isFinite(+d)) return "—";
  const hour = pad(d.getHours()) + ":" + pad(d.getMinutes());
  const date = pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  if (style === "clock") return hour;
  if (style === "local" && d.toDateString() !== new Date().toDateString()) return date + " " + hour;
  if (style === "local" || style === "second") return hour + ":" + pad(d.getSeconds());
  if (style === "day") return date;
  if (style === "short") return date + " " + hour;
  return d.getFullYear() + "-" + date + " " + hour + ":" + pad(d.getSeconds());
}
export function relative(value) {
  if (!value) return "尚未同步";
  const n = Math.floor((Date.now() - Date.parse(value)) / 1000);
  if (n < 60) return "刚刚";
  if (n < 3600) return Math.floor(n / 60) + " 分钟前";
  if (n < 86400) return Math.floor(n / 3600) + " 小时前";
  if (n < 86400 * 7) return Math.floor(n / 86400) + " 天前";
  return stamp(value, "day");
}
export function duration(from, to) {
  const s = Math.max(0, Math.floor(((to ? +new Date(to) : Date.now()) - Date.parse(from)) / 1000));
  if (!Number.isFinite(s)) return "—";
  if (s >= 86400) return Math.floor(s / 86400) + " 天 " + Math.floor((s % 86400) / 3600) + " 小时";
  if (s >= 3600) return Math.floor(s / 3600) + " 时 " + Math.floor((s % 3600) / 60) + " 分";
  if (s < 60) return s + " 秒";
  return Math.floor(s / 60) + " 分 " + (s % 60) + " 秒";
}
export function clockLabel(seconds) {
  const n = Math.max(0, Math.floor(seconds));
  return (
    (n >= 3600 ? pad(Math.floor(n / 3600)) + ":" : "") +
    pad(Math.floor(n / 60) % 60) +
    ":" +
    pad(n % 60)
  );
}
export const elapsed = (start) =>
  `<time class="elapsed" data-clock="${h(start)}" title="开始于 ${stamp(start)}">--:--</time>`;
export function refreshElapsed(root = document) {
  const now = (app.paused || app.error) && app.lastRead ? Date.parse(app.lastRead) : Date.now();
  for (const clock of $$("[data-clock]", root)) {
    const n = Math.max(0, (now - Date.parse(clock.dataset.clock)) / 1000);
    if (!Number.isFinite(n)) continue;
    const value = clockLabel(n);
    if (clock.textContent !== value) clock.textContent = value;
    const wrap = clock.closest(".run-time");
    const meter = wrap?.querySelector("progress");
    if (meter) {
      meter.value = Math.min(n, meter.max);
      wrap.classList.toggle("overtime", n >= meter.max);
      const remaining = wrap.querySelector("[data-remaining]");
      if (remaining) remaining.textContent = clockLabel(Math.ceil(meter.max - n));
    }
  }
}
export function tone(t) {
  if (t.running) return "running";
  if (t.status === "ready") return "ready";
  if (t.status === "done") return "done";
  if (t.status === "decision") return "attention";
  if (t.state === "attention" || t.recovery) return "error";
  return "waiting";
}
export const toneIcon = {
  skipped: "next",
  running: "running",
  attention: "attention",
  done: "done",
  ready: "pull",
  error: "alert",
  waiting: "waiting",
};
export function stateBadge(t) {
  const label = taskJobLabel(t);
  const color = label ? "waiting" : tone(t);
  return `<span class="badge ${color}">${icon(toneIcon[color], 13)}${h(label || t.label)}</span>`;
}
export const dot = (color) => `<span class="dot ${color}" aria-hidden="true"></span>`;
export const button = (action, label, name, cls = "square", data = "") =>
  `<button type="button" class="${cls}" data-do="${action}" title="${h(label)}" aria-label="${h(label)}" ${data}>${icon(name)}</button>`;
export const copyButton = (text, label = "复制") =>
  button("copy", label, "copy", "square mini", `data-copy="${h(text)}"`);
export const command = (text) =>
  `<div class="command"><code>${h(text)}</code>${copyButton(text, "复制命令")}</div>`;
export const external = (url, label) =>
  `<a class="link" rel="noreferrer noopener" target="_blank" href="${h(url)}">${h(label)}${icon("external", 13)}</a>`;
export const pullLabel = (number) => {
  const gitlab = app.project.forge === "gitlab";
  return (gitlab ? "MR" : "PR") + (number == null ? "" : (gitlab ? " !" : " #") + number);
};
export const gitLink = (kind, id, label) => {
  const prefix = app.project.links?.[kind];
  return prefix ? external(prefix + Number(id), label) : h(label);
};
export const taskLink = (id, title = "") =>
  `<button type="button" class="link task-link" data-do="jump" data-id="${Number(id)}"><span${title ? ` title="${h(title)}"` : ""}>#${Number(id)}${title ? " " + h(title) : ""}</span>${icon("diagonal", 13)}</button>`;
export const loader = (text = "正在读取…") =>
  `<div class="loader" role="status">${icon("running", 18)}${h(text)}</div>`;
export const empty = (glyph, title, desc, extra = "") =>
  `<div class="empty-state"><div class="empty-icon">${icon(glyph, 25)}</div><h2>${h(title)}</h2><p>${h(desc)}</p>${extra}</div>`;
export const fill = (el, markup) => {
  if (el._markup === markup) return false;
  el._markup = markup;
  el.innerHTML = markup;
  return true;
};
export function appear(el, offset = 6, delay = 0) {
  if (!el || reduced()) return;
  el.animate(
    [
      { opacity: 0, transform: "translateY(" + offset + "px)" },
      { opacity: 1, transform: "translateY(0)" },
    ],
    { duration: 260, delay, fill: "backwards", easing: "cubic-bezier(.2,.75,.22,1)" },
  );
}
export function placeIndicator(el, active) {
  const indicator = $(".indicator", el);
  if (!active || !indicator || !el.offsetWidth) return;
  indicator.style.transform = "translateX(" + active.offsetLeft + "px)";
  indicator.style.width = active.offsetWidth + "px";
}

const scope = /^\/repos\/([a-zA-Z0-9_-]+)\/$/.exec(location.pathname);
const prefix = scope ? "/api/repos/" + scope[1] + "/" : "/api/";
export async function api(path, body, signal) {
  const options = {
    signal: signal ?? AbortSignal.timeout(body ? 120000 : 15000),
    cache: "no-store",
  };
  const snapshot = path === "status" || path === "repositories";
  if (snapshot && app.data?.etag) options.headers = { "If-None-Match": app.data.etag };
  if (body) {
    if (!app.project?.key) throw Error("当前工作台只读。");
    Object.assign(options, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ronde-Key": app.project.key },
      body: JSON.stringify(body),
    });
  }
  let response;
  try {
    response = await fetch(prefix + path, options);
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw Error(
      body
        ? "连接中断，请刷新状态确认操作是否已保存。"
        : "未连接到本机服务，请检查 Ronde 是否正在运行。",
    );
  }
  const instance = response.headers.get("X-Ronde-Instance");
  if (instance && app.project && app.project.instance !== instance) {
    app.replaced = true;
    throw Error("本机服务已重新启动或切换仓库，请重新加载网页。");
  }
  if (response.status === 304 && snapshot && app.data) return app.data;
  const value = await response.json().catch(() => null);
  if (!response.ok || !value) throw Error(value?.error ?? "暂时无法读取，请刷新重试。");
  if (snapshot) value.etag = response.headers.get("etag");
  return value;
}

let hide;
export function toast(text, kind = "ok") {
  const el = byId("toast");
  el.innerHTML =
    icon(kind === "ok" ? "done" : kind === "error" ? "alert" : "info", 17) +
    "<span>" +
    h(text) +
    "</span>";
  el.dataset.kind = kind;
  el.classList.add("show");
  clearTimeout(hide);
  hide = setTimeout(() => el.classList.remove("show"), kind === "error" ? 5500 : 2800);
}
export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.className = "offscreen";
    (byId("modal").open ? byId("modal") : document.body).append(area);
    const active = document.activeElement;
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    active?.focus({ preventScroll: true });
    if (!ok) {
      toast("浏览器限制了复制，请手动选择文本。", "error");
      return;
    }
  }
  const live = byId("copied");
  if (live && byId("modal").open) {
    live.textContent = "已复制";
    setTimeout(() => {
      live.textContent = "";
    }, 1700);
  } else toast("已复制到剪贴板");
}
export function saveFile(name, content, type = "application/json") {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
