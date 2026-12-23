import {
  $,
  $$,
  app,
  activeJob,
  taskJobLabel,
  byId,
  selected,
  tasks,
  h,
  icon,
  bot,
  button,
  empty,
  stateBadge,
  tone,
  toneIcon,
  format,
  stamp,
  relative,
  reduced,
  stageNames,
  pullLabel,
  stageIcons,
  fill,
  placeIndicator,
  tokenText,
  elapsed,
  refreshElapsed,
  appear,
  narrow,
} from "./common.js";

export const filters = {
  all: "全部",
  running: "运行中",
  attention: "需关注",
  waiting: "等待中",
  done: "已合并",
};
export const sorts = {
  priority: "需处理优先",
  recent: "最近更新",
  number: "编号从大到小",
  oldest: "最早创建",
  usage: "Token 用量",
};
const priority = (t) =>
  t.status === "decision"
    ? 0
    : t.state === "attention" && t.status !== "ready"
      ? 1
      : t.running
        ? 2
        : t.status === "ready"
          ? 3
          : t.status === "queued"
            ? 4
            : t.status === "done"
              ? 6
              : 5;
const order = {
  priority: (a, b) => priority(a) - priority(b),
  recent: (a, b) => b.updated.localeCompare(a.updated),
  oldest: (a, b) => a.start.localeCompare(b.start),
  number: (a, b) => b.id - a.id,
  usage: (a, b) => b.tokens - a.tokens,
};
export const statusKey = (t) => (t.running ? "running" : t.status);
const matchesState = (t) =>
  (app.filter === "all" || app.filter === t.state) && (!app.status || statusKey(t) === app.status);
const matchesStage = (t) => app.stageFilter === "" || String(t.stage) === app.stageFilter;
const terms = new WeakMap();
export function searchable(t) {
  if (!terms.has(t))
    terms.set(
      t,
      `#${t.id} ${t.title} ${t.phase} ${stageNames[t.stage]} ${t.label}${t.pull ? " " + pullLabel(t.pull) : ""}`.toLowerCase(),
    );
  return terms.get(t);
}
// A new queue generation replaces the rows. Selection, keyboard movement and
// detail updates can share the same ordered rows and facet counts in between.
let lastView;
function queueView() {
  const source = tasks();
  const search = app.search.trim().toLowerCase();
  const key = JSON.stringify([app.filter, app.status, app.stageFilter, app.sort, search]);
  if (lastView?.source === source && lastView.key === key) return lastView;
  const stages = { "": 0 },
    statuses = { "": 0 },
    counts = { all: 0 };
  const rows = [];
  for (const t of source) {
    if (search && !searchable(t).includes(search)) continue;
    const inState = matchesState(t);
    if (inState) {
      stages[""]++;
      stages[t.stage] = (stages[t.stage] ?? 0) + 1;
    }
    if (matchesStage(t)) {
      statuses[""]++;
      const status = statusKey(t);
      statuses[status] = (statuses[status] ?? 0) + 1;
      counts.all++;
      counts[t.state] = (counts[t.state] ?? 0) + 1;
      if (inState) rows.push(t);
    }
  }
  const compare = order[app.sort];
  rows.sort((a, b) => compare(a, b) || b.id - a.id);
  lastView = { source, key, rows, counts, stages, statuses };
  return lastView;
}
export function filtered() {
  return queueView().rows;
}
export function countsForMenu() {
  const { stages, statuses } = queueView();
  return { stages, statuses };
}
export function resetFilters() {
  app.filter = "all";
  app.search = "";
  app.status = "";
  app.stageFilter = "";
  byId("query").value = "";
}
function renderFilters(rows) {
  const el = $(".filters");
  if (!el.childElementCount)
    el.innerHTML =
      `<i class="indicator"></i>` +
      Object.entries(filters)
        .map(
          ([key, name]) =>
            `<button data-do="filter" data-filter="${key}">${name}<span></span></button>`,
        )
        .join("");
  const { counts } = queueView();
  for (const b of $$("button", el)) {
    const active = b.dataset.filter === app.filter;
    b.setAttribute("aria-pressed", active);
    const count = String(counts[b.dataset.filter] ?? 0);
    if ($("span", b).textContent !== count) $("span", b).textContent = count;
  }
  placeIndicator(el, $("[aria-pressed=true]", el));
  const extra = byId("criteria");
  const criteria = [
    ["status", app.status ? app.project.statuses[app.status] : ""],
    ["stage", app.stageFilter !== "" ? stageNames[Number(app.stageFilter)] : ""],
    ["sort", app.sort !== "priority" ? sorts[app.sort] : ""],
  ].filter(([, label]) => label);
  extra.hidden = !criteria.length && !app.search;
  $(".tools [data-do=filters]").classList.toggle("active", !!criteria.length);
  if (!extra.hidden)
    fill(
      extra,
      `<span>${rows.length} 项任务</span>${criteria
        .map(
          ([key, label]) =>
            `<button class="criterion" data-do="clear-criterion" data-key="${key}" aria-label="清除${h(label)}">${h(label)}${icon("close", 12)}</button>`,
        )
        .join("")}
    <button class="plain" data-do="reset-filters">重置</button>`,
    );
}
export function phaseState(t, i) {
  if (i === 4 && t.verificationSkipped) return "skipped";
  if (t.stage === i && t.status !== "done") return tone(t);
  if (t.passed[i]) return "done";
  return "later";
}
export function phaseLabel(t, i) {
  if (i === 4 && t.verificationSkipped) return "已跳过";
  if (i === t.stage && t.status !== "done") {
    const progress = taskJobLabel(t);
    if (progress) return t.phase + " · " + progress;
    if (t.running || t.status === "decision") return t.phase + " · " + t.label;
    if (t.status === "queued" && !t.recovery) return t.phase + " · 待执行";
    return t.label;
  }
  if (t.passed[i]) return i === 5 ? "已合并" : "已完成";
  if (t.status === "done") return "无通过记录";
  return "未开始";
}
export function phaseName(t, i) {
  if (i === 2 && t.step === "publish" && i === t.stage) return "发布草稿";
  if (i === 5 && t.status === "pending") return "远端 CI";
  return stageNames[i];
}

function node(t) {
  const sub =
    t.running || t.status === "decision"
      ? t.phase
      : t.status === "waiting" && t.dependencies.length
        ? "依赖 " +
          t.dependencies
            .slice(0, 3)
            .map((i) => "#" + i)
            .join("、")
        : t.pull
          ? pullLabel(t.pull)
          : t.phase;
  return `<span class="subject">${bot(t.id % 5)}<b>${h(t.title)}</b></span>
    <span class="task-meta"><span class="issue-id">#${t.id}</span>${stateBadge(t)}
      <span class="node-note" title="${h(sub)}">${h(sub)}</span>
      <span class="node-usage" title="${h(tokenText(t))}${t.missing ? " · " + Number(t.missing) + " 次用量未知" : ""}">${t.dispatched ? elapsed(t.dispatched) : t.tokens ? format(t.tokens) + " tokens" : t.missing ? "用量未知" : ""}</span>
    </span>`;
}
function step(t, i) {
  const state = phaseState(t, i);
  const label = phaseLabel(t, i);
  const name = phaseName(t, i);
  return `<span class="glyph">${icon(stageIcons[i], 19)}</span>
    <span class="phase-copy"><b>${h(name)}</b><small>${h(label.split(" · ")[0])}${label.includes(" · ") ? `<span> · ${h(label.split(" · ")[1])}</span>` : ""}</small></span>
    <span class="phase-mark">${state === "later" ? icon("next", 15) : icon(toneIcon[state], 16)}</span>`;
}

// Keep task elements stable while the workers advance. The selected card,
// scroll anchor and keyboard focus survive ordinary background polling.
function reconcile(rows) {
  const parent = byId("lane");
  const available = new Map([...parent.children].map((e) => [Number(e.dataset.id), e]));
  let i = 0;
  for (const t of rows) {
    let el = available.get(t.id);
    if (!el) {
      el = document.createElement("button");
      el.className = "task-node";
      el.dataset.do = "task";
      el.dataset.id = t.id;
    }
    available.delete(t.id);
    const current = app.selected === t.id;
    if (el.getAttribute("aria-pressed") !== String(current))
      el.setAttribute("aria-pressed", current);
    const progress = taskJobLabel(t);
    if (el._task !== t || el._progress !== progress) {
      el.title = t.title + " · " + stamp(t.updated, "short");
      fill(el, node(t));
      el._task = t;
      el._progress = progress;
    }
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] ?? null);
    i++;
  }
  for (const el of available.values()) el.remove();
  if (rows.some((t) => t.dispatched)) refreshElapsed(parent);
}

// Keep the full result set searchable while mounting only the visible
// cards and a few adjacent rows. Margins preserve the real scroll range.
let windowed = null;
function drawWindow(force = false, follow = false) {
  if (!windowed) return;
  const { rows, height, gap } = windowed;
  const lane = byId("lane");
  const stride = height + gap;
  const size = lane.clientHeight;
  const previousOffset = lane.scrollTop;
  let offset = previousOffset;
  if (follow) {
    const row = rows.findIndex((t) => t.id === app.selected);
    const top = 12 + row * stride;
    if (top < offset + 6 || top + height > offset + size - 6)
      offset = Math.max(0, top + (height - size) / 2);
  }
  const count = Math.ceil(size / stride) + 12;
  const start = Math.max(0, Math.min(rows.length - count, Math.floor(offset / stride) - 6));
  const sameSlice = windowed.start === start && windowed.count === count;
  if (!force && sameSlice) return;
  const end = Math.min(rows.length, start + count);
  if (!sameSlice) {
    windowed.start = start;
    windowed.count = count;
    lane.style.setProperty("--above", start * stride + "px");
    lane.style.setProperty("--below", (rows.length - end) * stride + "px");
  }
  reconcile(rows.slice(start, end));
  // WebKit may reset scrollTop when the first flex item is recycled.
  if ((!sameSlice || offset !== previousOffset) && Math.abs(lane.scrollTop - offset) > 1)
    lane.scrollTop = offset;
}
function updateLane(rows, changed) {
  const lane = byId("lane");
  lane.classList.toggle("virtual", rows.length > 60);
  if (rows.length <= 60) {
    windowed = null;
    reconcile(rows);
    return;
  }
  const height = app.compact ? 69 : 104;
  const gap = app.compact ? 9 : 12;
  if (windowed?.rows === rows && windowed.height === height) {
    drawWindow(true, changed);
    return;
  }
  const initial = changed || windowed?.height !== height || windowed?.rows.length !== rows.length;
  lane.style.setProperty("--row-height", height + "px");
  lane.style.setProperty("--row-gap", gap + "px");
  windowed = { rows, height, gap };
  drawWindow(true, initial);
}

function updateSteps(t, changed) {
  const parent = byId("steps");
  if (changed && !reduced() && parent.childElementCount && parent.offsetWidth) {
    $(".steps.outgoing")?.remove();
    const snapshot = parent.cloneNode(true);
    snapshot.removeAttribute("id");
    snapshot.removeAttribute("role");
    snapshot.removeAttribute("aria-label");
    snapshot.setAttribute("aria-hidden", "true");
    snapshot.inert = true;
    snapshot.classList.add("outgoing");
    for (const node of snapshot.children) {
      delete node.dataset.do;
      delete node.dataset.step;
    }
    parent.after(snapshot);
    snapshot.scrollTop = parent.scrollTop;
    const exit = snapshot.animate(
      [
        { opacity: 1, transform: "none" },
        { opacity: 0, transform: "translateX(-9px) scale(.976)" },
      ],
      { duration: 140, fill: "forwards", easing: "cubic-bezier(.4,0,.8,.5)" },
    );
    exit.onfinish = () => snapshot.remove();
  }
  for (let i = 0; i < stageNames.length; i++) {
    let el = parent.children[i];
    if (!el) {
      el = document.createElement("button");
      el.dataset.do = "step";
      el.dataset.step = i;
      parent.append(el);
    }
    el.className = "phase " + phaseState(t, i);
    el.setAttribute("aria-pressed", app.step === i);
    el.classList.toggle("current", t.stage === i);
    el.title = phaseName(t, i) + " · " + phaseLabel(t, i);
    fill(el, step(t, i));
  }
}
function animateIn(svg, delay) {
  if (reduced()) return;
  for (const path of $$("path", svg))
    path.animate(
      [
        { strokeDasharray: "1", strokeDashoffset: 1 },
        { strokeDasharray: "1", strokeDashoffset: 0 },
      ],
      { duration: 390, delay, fill: "backwards", easing: "cubic-bezier(.18,.64,.24,1)" },
    );
  $(".pulse", svg)?.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: 135,
    delay: delay + 270,
    fill: "backwards",
  });
  $$(".phase", byId("steps")).forEach((el, i) => {
    el.getAnimations().forEach((a) => {
      if (!a.transitionProperty) a.cancel();
    });
    el.animate(
      [
        { opacity: 0, transform: "translateX(-14px) scale(.967)" },
        { opacity: 1, transform: "none" },
      ],
      {
        duration: 320,
        delay: delay + 50 + i * 18,
        fill: "backwards",
        easing: "cubic-bezier(.16,.84,.3,1)",
      },
    );
  });
}
// Preserve the previous strokes just long enough to fold them back. They
// never participate in layout, hit testing or the next measurement.
function fold(svg) {
  $(".departing")?.remove();
  if (!svg.childElementCount || reduced()) return 0;
  const previous = svg.cloneNode(true);
  previous.removeAttribute("id");
  previous.classList.add("departing");
  previous.querySelectorAll("circle").forEach((el) => el.remove());
  svg.before(previous);
  for (const path of $$("path", previous))
    path.animate(
      [
        { strokeDasharray: "1", strokeDashoffset: 0 },
        { strokeDasharray: "1", strokeDashoffset: 1 },
      ],
      { duration: 145, easing: "ease-in", fill: "forwards" },
    );
  const out = previous.animate([{ opacity: 0.65 }, { opacity: 0 }], {
    duration: 150,
    fill: "forwards",
  });
  out.onfinish = () => previous.remove();
  return 58;
}
let layoutKey = "";
let frame;
function paint(animate = false) {
  const svg = byId("wires");
  const source = $("[aria-pressed=true]", byId("lane"));
  if (!source) {
    byId("field").classList.add("offscreen-task");
    svg.replaceChildren();
    layoutKey = "";
    return;
  }
  if (!svg.clientWidth) return;
  const rect = svg.getBoundingClientRect();
  const box = source.getBoundingClientRect();
  const start = Math.round(box.y + box.height / 2 - rect.y);
  const mid = svg.clientWidth * 0.51;
  const end = svg.clientWidth - 6;
  const stack = byId("steps");
  const origin = stack.getBoundingClientRect().top - rect.top - stack.scrollTop;
  const steps = [...stack.children];
  const routes = steps.map((el, index) => ({
    index,
    y: Math.round(el.offsetTop + el.offsetHeight / 2 + origin),
    active: !el.classList.contains("later"),
    selected: el.getAttribute("aria-pressed") === "true",
    running: el.classList.contains("running"),
  }));
  const key = JSON.stringify([start, end, routes, reduced()]);
  if (key === layoutKey && !animate) return;
  layoutKey = key;
  const clipped = start < 0 || start > rect.height;
  byId("field").classList.toggle("offscreen-task", clipped);
  if (clipped) {
    svg.replaceChildren();
    return;
  }
  let lines = "";
  let pulse = "";
  for (const r of routes.sort(
    (a, b) => (a.selected ? 2 : +a.active) - (b.selected ? 2 : +b.active),
  )) {
    const radius = Math.min(11, Math.abs(r.y - start) / 2, mid / 2);
    const dy = Math.sign(r.y - start) * radius;
    const d = `M6 ${start} H${mid - radius} Q${mid} ${start} ${mid} ${start + dy} V${r.y - dy} Q${mid} ${r.y} ${mid + radius} ${r.y} H${end}`;
    lines += `<path data-index="${r.index}" d="${d}" pathLength="1" class="${r.selected ? "chosen" : r.active ? "past" : "future"}"/>`;
    if ((r.running || r.selected) && !reduced())
      pulse = `<circle r="2.6" class="pulse"><animateMotion path="${d}" dur="${r.running ? 2.2 : 3.6}s" repeatCount="indefinite" keyTimes="0;.79;1" keyPoints="0;1;1" calcMode="linear"/></circle>`;
  }
  const delay = animate ? fold(svg) : 0;
  svg.innerHTML = lines + pulse + `<circle cx="6" cy="${start}" r="3.2" class="plug"/>`;
  if (animate) animateIn(svg, delay);
}
function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    drawWindow();
    paint();
  });
}
export function locate(smooth = true) {
  const lane = byId("lane");
  if (windowed) {
    const { height, gap, rows } = windowed;
    const index = rows.findIndex((t) => t.id === app.selected);
    const top = 12 + index * (height + gap) + (height - lane.clientHeight) / 2;
    lane.scrollTo({
      top,
      behavior:
        smooth && !reduced() && Math.abs(lane.scrollTop - top) < 2200 ? "smooth" : "instant",
    });
    schedule();
    return;
  }
  const el = $("[aria-pressed=true]", lane);
  if (!el) return;
  lane.scrollTo({
    top: el.offsetTop + (el.offsetHeight - lane.clientHeight) / 2,
    behavior: smooth && !reduced() ? "smooth" : "instant",
  });
  schedule();
}
// Animate changes in the result order, not ordinary scroll recycling.
// Measure all affected cards once before and once after reconciliation.
let previousOrder = "";
function captureOrder(rows) {
  const lane = byId("lane");
  const key = rows.length > 60 ? "" : app.compact + ":" + rows.map((t) => t.id).join(",");
  const before = previousOrder;
  previousOrder = key;
  if (!key || key === before || !before || app.search || reduced() || !lane.offsetWidth) return;
  const positions = new Map();
  for (const el of lane.children) {
    const rect = el.getBoundingClientRect();
    positions.set(el.dataset.id, rect.top + rect.height / 2);
  }
  for (const el of lane.children) el.reordering?.cancel();
  return positions;
}
function moveCards(before, changed) {
  if (!before) return;
  const lane = byId("lane");
  const slots = [...lane.children].map((el) => {
    const rect = el.getBoundingClientRect();
    return [el, rect.top + rect.height / 2];
  });
  for (const [el, center] of slots) {
    const delta = before.get(el.dataset.id) - center;
    const current = el.getAttribute("aria-pressed") === "true";
    if (Math.abs(delta) < 2) continue;
    if (!Number.isFinite(delta) || Math.abs(delta) > lane.clientHeight || (changed && current)) {
      appear(el, current ? 0 : 5);
      continue;
    }
    const motion = (el.reordering = el.animate(
      [{ translate: "0 " + delta + "px" }, { translate: "0 0" }],
      { duration: 320, easing: "cubic-bezier(.2,.75,.18,1)" },
    ));
    if (current) {
      const follow = () => {
        if (el.reordering !== motion || el.getAttribute("aria-pressed") !== "true") return;
        paint();
        if (motion.playState === "running") requestAnimationFrame(follow);
      };
      requestAnimationFrame(follow);
    }
  }
}

function locateStage() {
  const parent = byId("steps");
  const active = $('[aria-pressed="true"]', parent);
  if (!active || !parent.clientHeight || parent.scrollHeight <= parent.clientHeight) return;
  const y = active.offsetTop;
  if (
    y < parent.scrollTop + 2 ||
    y + active.offsetHeight > parent.scrollTop + parent.clientHeight - 2
  )
    parent.scrollTop = y + (active.offsetHeight - parent.clientHeight) / 2;
}
let priorStep;
let priorTask;
let instant = false;
export function renderQueue() {
  const rows = filtered();
  const t = selected();
  const board = byId("board");
  const before = captureOrder(rows);
  const opening = app.inspecting && narrow() && !board.classList.contains("drawer");
  const reading = app.expanded && !board.classList.contains("reading");
  board.classList.toggle("compact", app.compact);
  board.classList.toggle("reading", app.expanded);
  board.classList.toggle("drawer", app.inspecting);
  board.classList.toggle("map-only", app.hidePane);
  board.classList.toggle("no-selection", !t);
  if ((opening || reading) && !reduced())
    byId("inspector").animate(
      [
        { opacity: 0.35, translate: opening ? "20px 0" : "0 5px" },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: 235, easing: "cubic-bezier(.17,.74,.22,1)" },
    );
  $("[data-do=density]").setAttribute("aria-pressed", app.compact);
  $("[data-do=toggle-pane]").setAttribute("aria-pressed", !app.hidePane);
  $(".map-tools").hidden = !t;
  renderFilters(rows);
  const noTasks = !tasks().length;
  const none = byId("empty");
  none.hidden = !!t;
  $(".diagram").hidden = !t;
  if (!t) {
    windowed = null;
    const syncing = activeJob()?.action === "sync";
    fill(
      none,
      noTasks
        ? empty(
            "inbox",
            "本地还没有任务",
            "从 " + app.project.repo + " 同步带有 “" + app.project.label + "” 标签的开放 Issue。",
            `<button class="primary" data-do="job" data-job="sync" ${syncing ? "disabled" : ""}>${syncing ? icon("running") + "同步中" : icon("refresh") + "同步仓库"}</button><button class="plain" data-do="project">查看仓库设置</button>`,
          )
        : empty(
            "search",
            "没有符合条件的任务",
            "试试其他关键词或状态。",
            `<button class="secondary" data-do="reset-filters">清除筛选</button>`,
          ),
    );
    priorTask = null;
    return;
  }
  const changed = priorTask !== t.id;
  const previous = priorTask;
  const index = rows.indexOf(t);
  byId("position").textContent = index + 1 + " / " + rows.length;
  $("[data-do=previous]").disabled = index <= 0;
  $("[data-do=next]").disabled = index >= rows.length - 1;
  priorTask = t.id;
  updateLane(rows, changed);
  updateSteps(t, changed);
  if (changed || priorStep !== app.step) locateStage();
  priorStep = app.step;
  if (changed && !windowed) {
    const lane = byId("lane");
    const el = $("[aria-pressed=true]", lane);
    if (
      el.offsetTop < lane.scrollTop + 3 ||
      el.offsetTop + el.offsetHeight > lane.scrollTop + lane.clientHeight - 3
    )
      locate(false);
  }
  moveCards(before, changed);
  paint(changed || instant);
  instant = false;
  if (changed && previous && !reduced()) {
    const target = $(".task-node[aria-pressed=true] .bot");
    target?.animate(
      [
        { transform: "translateY(0)" },
        { transform: "translateY(-4px) rotate(-5deg)", offset: 0.39 },
        { transform: "translateY(0) rotate(0)" },
      ],
      { duration: 370, easing: "ease-out" },
    );
  }
}
export function observeQueue() {
  let previousHeight = 0;
  const resize = new ResizeObserver(() => {
    const height = byId("lane").clientHeight;
    if (height !== previousHeight) {
      previousHeight = height;
      if (height && height < 300) locate(false);
      locateStage();
    }
    placeIndicator($(".filters"), $(".filters [aria-pressed=true]"));
    schedule();
  });
  for (const id of ["lane", "steps", "field"]) resize.observe(byId(id));
  const preview = (event) => {
    const step = event.target.closest(".phase")?.dataset.step;
    if (step === undefined) return;
    const path = $('#wires [data-index="' + step + '"]');
    path?.classList.toggle("traced", ["pointerover", "focusin"].includes(event.type));
  };
  for (const name of ["pointerover", "pointerout", "focusin", "focusout"])
    byId("steps").addEventListener(name, preview);
  byId("lane").addEventListener("scroll", schedule, { passive: true });
  byId("steps").addEventListener("scroll", schedule, { passive: true });
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", schedule);
  instant = true;
}
