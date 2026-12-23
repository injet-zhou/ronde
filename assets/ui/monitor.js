import {
  $,
  $$,
  app,
  byId,
  h,
  icon,
  tasks,
  jobs,
  stamp,
  relative,
  format,
  stateBadge,
  button,
  empty,
  loader,
  fill,
  api,
  bot,
  stageNames,
  saveFile,
  reduced,
  placeIndicator,
  elapsed,
  refreshElapsed,
} from "./common.js";
import { center } from "./coordinator.js";
import { phaseState } from "./queue.js";
import { splitEvent } from "./inspector.js";

let display = "active";
let overviewRows;
let overviewJobs;
const batch = 40;
const visible = { fleet: batch, trials: batch };
function moreRows(section, total) {
  const count = visible[section];
  if (count >= total) return "";
  return `<div class="more-rows"><span>已显示 ${format(count)} / ${format(total)} 项</span>
    <button class="plain" data-do="more-rows" data-section="${section}">再显示 ${Math.min(total - count, batch)} 项 ${icon("down", 14)}</button></div>`;
}
let request;
let lastActivity = "";
let lastTrials = "";
let showChartKey = "";
const ranges = { "1h": "1 小时", "24h": "24 小时", "7d": "7 天" };
const groups = { active: "未合并", attention: "需关注", running: "运行中", all: "全部" };
const filters = { all: "已合并", incomplete: "待补录", regressed: "有回归", active: "未合并" };
const rangeLabel = (key) => ranges[key];
const amount = (n) => (n === null ? "—" : format(n));
const minutes = (n) => (n === null ? "—" : format(n) + " 分钟");
const unknown = (n) => (n ? " · " + format(n) + " 次未上报" : "");
const pct = (n) => (n == null ? "—" : format(n) + "%");
const options = (labels, active) =>
  Object.entries(labels)
    .map(
      ([value, label]) =>
        `<option value="${value}" ${active === value ? "selected" : ""}>${h(label)}</option>`,
    )
    .join("");
const head = (name, total) =>
  `<div class="row"><h2>${name}</h2>${typeof total === "number" ? `<span class="num">${format(total)}</span>` : ""}</div>`;

export function refreshClocks() {
  const clock = byId("monitor-clock");
  if (clock) clock.textContent = stamp(app.lastRead, "second");
}

function bigNumber(name, glyph, value, note, extra = "") {
  return `<div class="kpi">
    <div class="kpi-label">${icon(glyph, 16)}${h(name)}</div>
    <div class="kpi-value">${h(value)}${extra}</div>
    <div class="kpi-note">${h(note)}</div>
  </div>`;
}
function switcher(labels, key, action) {
  return `<div class="switcher"><i class="indicator"></i>${Object.entries(labels)
    .map(
      ([id, label]) =>
        `<button aria-pressed="${key === id}" data-do="${action}" data-value="${id}">${h(label)}</button>`,
    )
    .join("")}</div>`;
}
function updateSwitch(selector, value) {
  const group = $(selector + " .switcher");
  if (!group) return;
  for (const b of $$("button", group)) b.setAttribute("aria-pressed", value === b.dataset.value);
  placeIndicator(group, $("[aria-pressed=true]", group));
}
function overview() {
  const root = byId("overview");
  if (!byId("monitor-numbers")) {
    root.innerHTML = `<div class="monitor-wrap">
      <div class="page-heading">
        <h1>运行概览</h1>
        <div class="row">
          <span class="read-time">本地读取 <span id="monitor-clock" class="mono"></span></span>
          ${button("focus-monitor", "专注看板", "expand")}
        </div>
      </div>
      <div id="monitor-numbers" class="kpis"></div>
      <div class="monitor-grid">
        <div class="telemetry">
          <section class="chart-block">
            <div class="spread chart-top">
              <h2>${icon("activity", 18)}执行事件</h2>
              ${switcher(ranges, app.range, "range")}
            </div>
            <div id="chart">${loader("读取事件…")}</div>
          </section>
          <section class="feed">
            <h2>最近活动</h2>
            <div id="events">${loader()}</div>
          </section>
        </div>
        <section class="fleet">
          <div class="spread fleet-top">
            <div id="fleet-head"></div>
            <label class="select-display"><select id="fleet-filter" aria-label="筛选进度任务">${options(groups, display)}</select>${icon("down", 14)}</label>
          </div>
          <div id="fleet-list"></div>
        </section>
      </div>
    </div>`;
    byId("fleet-filter").addEventListener("change", (e) => {
      display = e.target.value;
      visible.fleet = batch;
      byId("fleet-list").scrollTop = 0;
      fleet();
    });
  }
  updateSwitch(".chart-block", app.range);
  refreshClocks();
  const rows = tasks();
  const activeJobs = jobs()
    .filter((j) => !j.finished)
    .map((j) => [j.issue, j.action, j.submitting, j.stopping].join("."))
    .join("/");
  if (rows === overviewRows && activeJobs === overviewJobs) return;
  overviewRows = rows;
  overviewJobs = activeJobs;
  const active = rows.filter((t) => t.state !== "done");
  const running = rows.filter((t) => t.running);
  const confirm = rows.filter((t) => t.status === "decision" && !t.running).length;
  const waiting = rows.filter((t) => t.state === "waiting").length;
  const ready = rows.filter((t) => t.status === "ready" && !t.running).length;
  const needs = rows.filter((t) => t.state === "attention").length;
  const missing = rows.reduce((sum, t) => sum + t.missing, 0);
  const usage = rows.reduce((sum, t) => sum + t.tokens, 0);
  const slots = app.project.maxWorkers;
  const slotViz = `<span class="slots" aria-hidden="true">${Array.from(
    { length: Math.min(slots, 20) },
    (_, i) =>
      `<i class="${i < Math.ceil((running.length * Math.min(slots, 20)) / slots) ? "in-use" : ""}"></i>`,
  ).join("")}</span>`;
  fill(
    byId("monitor-numbers"),
    bigNumber(
      "未合并任务",
      "layers",
      format(active.length),
      format(waiting) + " 等待中 · " + format(rows.length - active.length) + " 已合并",
    ) +
      bigNumber(
        "需关注",
        "attention",
        format(needs),
        [
          confirm + " 待确认",
          ready + " 待合并",
          needs - ready - confirm ? needs - ready - confirm + " 需排查" : "",
        ]
          .filter(Boolean)
          .join(" · "),
      ) +
      bigNumber(
        "执行槽位",
        "activity",
        format(running.length),
        running.length
          ? "正在处理 " +
              running
                .slice(0, 3)
                .map((t) => "#" + t.id)
                .join(" · ")
          : "当前空闲",
        `<small> / ${slots}</small>${slotViz}`,
      ) +
      bigNumber(
        missing ? "已知 Token" : "累计 Token",
        "bolt",
        format(usage),
        "全部 " + rows.length + " 项任务" + unknown(missing),
      ),
  );
  fleet();
  if (app.activity?.range === app.range) drawActivity(app.activity);
}

function fleet() {
  const rows = tasks().filter(
    (t) => display === "all" || (display === "active" ? t.status !== "done" : t.state === display),
  );
  const rank = (t) => (t.running ? 0 : t.state === "attention" ? 1 : t.status === "done" ? 3 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || b.updated.localeCompare(a.updated));
  fill(byId("fleet-head"), head("任务进度", rows.length));
  const el = byId("fleet-list");
  if (!rows.length) {
    fill(
      el,
      empty(
        "layers",
        "没有" + (display === "all" ? "" : groups[display]) + "任务",
        tasks().length ? "可切换筛选范围查看其他任务。" : "同步仓库后可以在这里查看阶段进度。",
      ),
    );
    return;
  }
  const identity = document.activeElement?.closest("#fleet-list button")?.dataset.id;
  const content =
    rows
      .slice(0, visible.fleet)
      .map(
        (t) => `<button class="progress-row" data-do="jump" data-id="${t.id}">
      <span class="progress-top">${bot(t.id % 5)}<span class="issue-id">#${t.id}</span>
      <b class="ellipsis">${h(t.title)}</b>${stateBadge(t)}</span>
      <span class="segments" aria-hidden="true">${stageNames
        .map((name, i) => `<i class="${phaseState(t, i)}" title="${name}"></i>`)
        .join("")}</span>
      <span class="spread progress-foot">
       <span>${t.status === "done" ? "已合并" : h(t.phase)} · ${t.passed.filter(Boolean).length}/6</span>
       <span>${t.dispatched ? "已运行 " + elapsed(t.dispatched) : t.tokens || t.missing ? format(t.tokens) + (t.missing ? " +" : "") + " tokens" : "更新于 " + stamp(t.updated, "short")}</span>
      </span></button>`,
      )
      .join("") + moreRows("fleet", rows.length);
  if (fill(el, content) && identity)
    $(`button[data-id="${identity}"]`, el)?.focus({ preventScroll: true });
  refreshElapsed(el);
}

function pointsFor(data) {
  const events = Array.from({ length: data.count }, () => ({ events: 0, issues: 0 }));
  for (const b of data.buckets) if (b.bucket < events.length) events[b.bucket] = b;
  const max = Math.max(1, ...events.map((b) => b.events));
  return events.map((b, i) => ({
    x: (i * 600) / (events.length - 1),
    y: 114 - (100 * b.events) / max,
    from: data.start + i * data.interval * 1000,
    to: Math.min(data.now, data.start + (i + 1) * data.interval * 1000),
    ...b,
  }));
}
function chart(data) {
  const points = pointsFor(data);
  const total = points.reduce((sum, b) => sum + b.events, 0);
  const last = points.at(-1);
  let line = "M0 " + points[0].y;
  for (const [i, p] of points.entries()) {
    if (!i) continue;
    const prev = points[i - 1];
    const m = (prev.x + p.x) / 2;
    line += ` C${m} ${prev.y} ${m} ${p.y} ${p.x} ${p.y}`;
  }
  const times = Array.from({ length: 5 }, (_, i) =>
    i === 4
      ? "现在"
      : stamp(
          data.start + ((data.now - data.start) * i) / 4,
          data.range === "7d" ? "day" : "clock",
        ),
  );
  return `<div class="chart-summary"><b>${format(total)}</b><span>条记录</span></div>
    <div class="plot" role="slider" tabindex="0" aria-label="各时段的执行事件数" aria-valuemin="1" aria-valuemax="${points.length}" aria-valuenow="${points.length}" aria-valuetext="最近时段 ${last.events} 条">
    <svg role="img" aria-label="过去 ${rangeLabel(data.range)} 共 ${total} 条执行记录" viewBox="0 0 600 122" preserveAspectRatio="none">
      <defs><linearGradient id="activity-fill" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stop-color="#a896ff" stop-opacity=".32"/><stop offset="100%" stop-color="#9084ff" stop-opacity=".015"/>
      </linearGradient></defs>
      ${[14, 64, 114].map((y) => `<path class="grid-line" d="M0 ${y} H600" vector-effect="non-scaling-stroke"/>`).join("")}
      <path class="activity-fill" d="${line} V120 H0Z" fill="url(#activity-fill)"/>
      <path class="activity-line" pathLength="1" d="${line}" fill="none" vector-effect="non-scaling-stroke"/>
    </svg>
    <span class="rule-line"></span><span class="handle"></span><div class="chart-tip"></div>
    </div>
    <div class="axis">${times.map((t) => `<span>${t}</span>`).join("")}</div>`;
}
function interactChart(data, position) {
  const plot = $(".plot");
  if (!plot) return;
  const points = pointsFor(data);
  let index = position ?? points.length - 1;
  function point(i, visible = true) {
    index = Math.max(0, Math.min(points.length - 1, i));
    const p = points[index];
    const handle = $(".handle", plot);
    const x = p.x / 6 + "%";
    handle.style.left = x;
    handle.style.top = (p.y / 122) * 100 + "%";
    $(".rule-line", plot).style.left = x;
    plot.classList.toggle("peek", visible);
    const time = stamp(
      p.from,
      data.range === "7d" ? "short" : data.range === "1h" ? "second" : "clock",
    );
    const end =
      index === points.length - 1
        ? "现在"
        : stamp(p.to, data.range === "7d" ? "short" : data.range === "1h" ? "second" : "clock");
    const label = `${p.events} 条记录 · ${p.issues} 项任务`;
    const tip = $(".chart-tip", plot);
    tip.innerHTML = `<span>${time} – ${end}</span><b>${label}</b>`;
    tip.style.left =
      "clamp(0px, calc(" +
      x +
      " - " +
      tip.offsetWidth / 2 +
      "px), calc(100% - " +
      tip.offsetWidth +
      "px))";
    plot.setAttribute("aria-valuenow", index + 1);
    plot.setAttribute("aria-valuetext", time + " 到 " + end + " · " + label);
  }
  point(index, position !== undefined);
  if (position !== undefined) plot.focus({ preventScroll: true });
  const move = (e) =>
    point(
      Math.round(
        ((e.clientX - plot.getBoundingClientRect().left) / plot.clientWidth) * (points.length - 1),
      ),
    );
  plot.addEventListener("pointermove", move);
  plot.addEventListener("pointerdown", move);
  plot.addEventListener("pointerleave", () => point(points.length - 1, false));
  plot.addEventListener("focus", () => point(index));
  plot.addEventListener("blur", () => point(points.length - 1, false));
  plot.addEventListener("keydown", (e) => {
    const destination = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: points.length - 1,
    };
    if (Object.hasOwn(destination, e.key)) {
      e.preventDefault();
      point(destination[e.key]);
    }
  });
}
function drawActivity(data) {
  const key = JSON.stringify([data.range, data.start, data.buckets]);
  if (key !== showChartKey) {
    const animate = !showChartKey;
    const root = byId("chart");
    const position = document.activeElement?.matches(".plot")
      ? Number(document.activeElement.getAttribute("aria-valuenow")) - 1
      : undefined;
    showChartKey = key;
    root.innerHTML = chart(data);
    interactChart(data, position);
    if (animate && !reduced())
      $(".activity-line", root)?.animate(
        [
          { strokeDasharray: 1, strokeDashoffset: 1 },
          { strokeDasharray: 1, strokeDashoffset: 0 },
        ],
        { duration: 640, easing: "ease-out" },
      );
  }
  const events = byId("events");
  const markup = data.recent
    .map(
      (e) => `<button data-do="jump" data-tab="history" data-id="${e.number}">
    <time title="${stamp(e.at)}">${stamp(e.at, "local")}</time>
    <span class="issue-id">#${e.number}</span>
    <span class="ellipsis">${h(splitEvent(e).message)}</span>${icon("next", 14)}
  </button>`,
    )
    .join("");
  fill(events, markup || '<p class="no-activity">暂无本地活动记录</p>');
}

function comparison(m) {
  const c = m.comparison;
  if (!c)
    return `<div class="comparison-empty"><span class="empty-icon">${icon("chart", 22)}</span><div><h2>等待首组用时记录</h2>
    <p>给已合并的任务填写人工总计和对照用时后，这里会显示实际节省的时间。</p></div></div>`;
  const d = m.distribution;
  const max = Math.max(c.baselineMinutes, c.humanMinutes, 1);
  return `<div class="paired"><div class="paired-summary"><h2>人工用时对比</h2>
    <p>${m.paired} 项可对照 · 中位数${d.medianSavedMinutes < 0 ? "多用" : "节省"} ${minutes(Math.abs(d.medianSavedMinutes))}</p>
    <div class="outcomes"><span>${d.faster} 更快</span><span>${d.unchanged} 持平</span><span>${d.slower} 更慢</span></div></div>
    <div class="bars">
      ${[
        ["手动对照", c.baselineMinutes],
        ["实际人工", c.humanMinutes],
      ]
        .map(
          ([name, value]) => `<div>
      <span>${name}</span><svg role="img" aria-label="${name} ${minutes(value)}" viewBox="0 0 100 10" preserveAspectRatio="none">
      <rect width="${(value / max) * 100}" height="10"/></svg><b>${minutes(value)}</b></div>`,
        )
        .join("")}
    </div></div>`;
}
function retro() {
  const root = byId("retro");
  if (!byId("retro-summary")) {
    root.innerHTML = `<div class="retro-wrap">
      <div class="page-heading">
       <div><h1>任务复盘</h1><p>统计已合并任务，按有完整对照记录的任务计算节省用时。</p></div>
       <button class="secondary" data-do="metrics-export" disabled>${icon("export", 15)}导出 JSON</button>
      </div>
      <div id="retro-summary">${loader()}</div>
      <section class="trial-list">
       <div class="retro-tools">
        ${switcher(filters, app.metricsFilter, "metrics-filter")}
        <label class="search">${icon("search")}<input type="search" id="retro-query" autocomplete="off" placeholder="搜索任务或备注" aria-label="搜索复盘任务或备注"><kbd>/</kbd></label>
       </div>
       <div id="trials"></div>
      </section>
    </div>`;
    byId("retro-query").addEventListener("input", (e) => {
      app.metricsSearch = e.target.value;
      visible.trials = batch;
      drawTrials();
    });
  }
  if (!app.metrics) return;
  const m = app.metrics;
  const c = m.comparison;
  const summary = `<div class="kpis">${bigNumber("已合并", "merge", format(m.merged), m.paired + " 项有完整对照")}
    ${bigNumber(m.savedMinutes < 0 ? "额外用时" : "节省用时", "clock", m.savedMinutes === null ? "—" : format(Math.abs(m.savedMinutes)), c?.savedPercent != null ? "较手动对照" + (c.savedPercent < 0 ? "增加 " : "减少 ") + pct(Math.abs(c.savedPercent)) : "暂时无法计算比例", m.savedMinutes !== null ? "<small> 分钟</small>" : "")}
    ${bigNumber("合并后回归", "activity", m.observed ? format(m.regressions) : "—", "已跟踪 " + m.observed + " / " + m.merged + " 项")}
    ${bigNumber(m.usage.missingUsage ? "已知 Token" : "累计 Token", "bolt", m.merged ? format(m.usage.knownTokens) : "—", "仅已合并任务" + unknown(m.usage.missingUsage))}</div>
    <div class="time-comparison">${comparison(m)}</div>`;
  fill(byId("retro-summary"), summary);
  $("[data-do=metrics-export]", root).disabled = false;
  updateSwitch(".retro-tools", app.metricsFilter);
  drawTrials();
}
function drawTrials() {
  if (!app.metrics) return;
  const m = app.metrics;
  const el = byId("trials");
  const key = app.metricsFilter;
  const query = app.metricsSearch.trim().toLowerCase();
  if (key === "active") {
    const rows = tasks().filter(
      (t) => t.status !== "done" && ("#" + t.id + " " + t.title).toLowerCase().includes(query),
    );
    fill(
      el,
      rows.length
        ? `<p class="trial-intro">可以提前记录用时和备注。确认合并后，这些任务会计入上方统计。</p>` +
            rows
              .slice(0, visible.trials)
              .map(
                (
                  t,
                ) => `<div class="trial-active"><button data-do="jump" data-id="${t.id}"><span class="issue-id">#${t.id}</span><b>${h(t.title)}</b></button>${stateBadge(t)}
        <button class="plain" data-do="record-active" data-id="${t.id}" ${t.running ? "disabled" : ""}>${icon("edit", 14)}记录用时</button></div>`,
              )
              .join("") +
            moreRows("trials", rows.length)
        : empty(
            "archive",
            "没有匹配的未合并任务",
            query ? "试试其他关键词。" : "当前仓库没有未合并任务。",
          ),
    );
    return;
  }
  const rows = m.tasks
    .filter(
      (s) =>
        (key === "all" ||
          (key === "incomplete" && (s.savedMinutes === null || s.regression === "unknown")) ||
          (key === "regressed" && s.regression === "yes")) &&
        ("#" + s.number + " " + s.title + " " + s.note).toLowerCase().includes(query),
    )
    .sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
  if (!rows.length) {
    fill(
      el,
      !m.merged
        ? empty(
            "archive",
            "还没有已合并的任务",
            "合并改动并同步仓库后，记录会出现在这里。",
            tasks().length
              ? `<button class="secondary" data-do="metrics-filter" data-value="active">${icon("clock", 15)}为未合并任务记录用时</button>`
              : "",
          )
        : empty(
            "search",
            "没有匹配的复盘记录",
            "试试其他关键词或筛选条件。",
            `<button class="secondary" data-do="reset-metrics">清除筛选</button>`,
          ),
    );
    return;
  }
  const labels = { yes: "有回归", no: "无回归", unknown: "未跟踪" };
  const fields = ["任务", "总耗时", "人工 / 对照", "节省", "Token", "回归", ""];
  const text = (n) => (n == null ? "—" : format(n));
  fill(
    el,
    `<div class="trial-table"><div class="trial-heading">${fields.map((s) => `<span>${s}</span>`).join("")}</div>
    ${rows
      .slice(0, visible.trials)
      .map(
        (t) => `<div class="trial-row">
      <div class="trial-title"><button data-do="jump" data-id="${t.number}"><span class="issue-id">#${t.number}</span><b>${h(t.title)}</b></button>
        <small>${stamp(t.mergedAt, "short")} 合并</small>
        ${t.note ? `<p>${h(t.note)}</p>` : ""}
        ${t.mergeWarning ? `<p class="error-color">${h(t.mergeWarning)}</p>` : ""}
      </div>
      <span data-label="总耗时">${minutes(t.elapsedMinutes)}</span>
      <span data-label="人工 / 对照">${amount(t.humanMinutes)} / ${amount(t.baselineMinutes)} 分钟</span>
      <span data-label="节省" class="${t.savedMinutes < 0 ? "negative" : t.savedMinutes > 0 ? "positive" : ""}">${minutes(t.savedMinutes)}</span>
      <span data-label="Token" title="${t.missingUsage ? t.missingUsage + " 次未上报" : "用量完整"}">${text(t.knownTokens)}${t.missingUsage ? " +" : ""}</span>
      <span data-label="回归"><span class="badge ${{ yes: "error", no: "done", unknown: "waiting" }[t.regression]}">${labels[t.regression]}</span></span>
      ${button("record-merged", "编辑 #" + t.number + " 的复盘记录", "edit", "square", `data-id="${t.number}"`)}
    </div>`,
      )
      .join("")}</div>${moreRows("trials", rows.length)}`,
  );
}

function fetchData(path, done, onError) {
  if (request?.path === path) return;
  request?.abort();
  const ctrl = (request = new AbortController());
  ctrl.path = path;
  api(path, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(16000)]))
    .then((result) => {
      if (!ctrl.signal.aborted) done(result);
    })
    .catch((e) => {
      if (!ctrl.signal.aborted) onError(e.message);
    })
    .finally(() => {
      if (request === ctrl) request = null;
    });
}
export function renderMonitor(force = false) {
  if (app.page === "overview") {
    overview();
    const range = app.range;
    const key = app.data.generation + "/" + range;
    const path = "activity/" + range;
    // A fast switch back to a cached range must also cancel the superseded
    // request and replace its loading indicator, even with polling paused.
    if (request && request.path !== path) {
      request.abort();
      request = null;
    }
    const cached = app.activity;
    if (
      !force &&
      cached?.range === range &&
      lastActivity === key &&
      Date.parse(app.lastRead) < cached.start + cached.count * cached.interval * 1000
    ) {
      if (!showChartKey) drawActivity(cached);
      return;
    }
    if (!app.activity || app.activity.range !== range) {
      byId("chart").innerHTML = loader();
      showChartKey = "";
    }
    fetchData(
      path,
      (data) => {
        app.activity = { ...data, range };
        lastActivity = key;
        if (app.page === "overview" && range === app.range) drawActivity(app.activity);
      },
      (message) => {
        lastActivity = "";
        showChartKey = "";
        byId("chart").innerHTML = empty("alert", "事件读取失败", message);
      },
    );
  } else if (app.page === "coordinator") {
    const root = byId("coordinator");
    if (!root.firstElementChild) fill(root, loader("读取协调记录…"));
    fetchData(
      "coordinator",
      (data) => {
        if (app.page === "coordinator") fill(root, center(data));
      },
      (message) => fill(root, empty("alert", "读取协调记录失败", message)),
    );
  } else if (app.page === "retro") {
    retro();
    const fingerprint =
      tasks()
        .filter((t) => t.status === "done")
        .map((t) => t.id + "." + t.revision)
        .join(",") || "-";
    if (!force && lastTrials === fingerprint) return;
    fetchData(
      "metrics",
      (data) => {
        lastTrials = fingerprint;
        app.metrics = data;
        if (app.page === "retro") retro();
      },
      (message) => {
        lastTrials = "";
        app.metrics = null;
        fill(byId("retro-summary"), empty("alert", "读取复盘数据失败", message));
        fill(byId("trials"), "");
        $("[data-do=metrics-export]").disabled = true;
      },
    );
  }
}
export function monitorAction(action, el) {
  switch (action) {
    case "more-rows": {
      const section = el.dataset.section;
      const isFleet = section === "fleet";
      const selector = isFleet ? ".progress-row" : ".trial-row,.trial-active";
      const current = visible[section];
      visible[section] += batch;
      if (isFleet) fleet();
      else drawTrials();
      const first = $$(selector)[current];
      (isFleet ? first : $("button", first))?.focus({ preventScroll: true });
      first?.scrollIntoView({ block: "nearest" });
      return true;
    }
    case "range":
      app.range = el.dataset.value;
      renderMonitor();
      return true;
    case "metrics-filter":
      app.metricsFilter = el.dataset.value;
      visible.trials = batch;
      retro();
      return true;
    case "reset-metrics":
      visible.trials = batch;
      app.metricsFilter = "all";
      app.metricsSearch = "";
      byId("retro-query").value = "";
      retro();
      return true;
    case "metrics-export":
      saveFile(
        "ronde-metrics-" + new Date().toISOString().slice(0, 10) + ".json",
        JSON.stringify(app.metrics, null, 2),
      );
      return true;
    case "focus-monitor": {
      const fullscreen = document.body.classList.toggle("focused");
      const label = fullscreen ? "退出专注看板" : "专注看板";
      el.setAttribute("title", label);
      el.setAttribute("aria-label", label);
      el.innerHTML = icon(fullscreen ? "collapse" : "expand");
      return true;
    }
    default:
      return false;
  }
}
window.addEventListener("resize", () => {
  if (app.page === "overview") updateSwitch(".chart-block", app.range);
  if (app.page === "retro") updateSwitch(".retro-tools", app.metricsFilter);
});
