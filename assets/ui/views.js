import { icon, escape, bot } from "./icons.js";
import { phases, labels, answers } from "./demo.js";

const phaseIcons = ["sheet", "code", "tests", "review", "verify", "merge"];
const taskIcons = ["layers", "inbox", "search", "tests", "verify"];
const states = Object.keys(labels);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const number = (n) => n.toLocaleString("en-US");
const time = (seconds) => {
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map((n) => String(n).padStart(2, "0")).join(":");
};
function duration(t) {
  if (t.seconds !== undefined) return t.seconds;
  const stop = t.state === "running" ? Date.now() : Date.parse(t.end);
  return Math.max(0, Math.floor((stop - Date.parse(t.start)) / 1000));
}
function clock(t) {
  return `<span data-clock="${t.id}">${time(duration(t))}</span>`;
}
function badge(t) {
  return `<span class="badge ${t.state}">${icon(t.state, 14)}${escape(t.label)}</span>`;
}
function stepState(t, i) {
  if (i === t.stage && t.state !== "done") return t.state;
  return t.passed[i] ? "done" : "later";
}
function phaseName(t, i) {
  return i === t.stage && (t.state === "running" || t.question) ? t.phase : phases[i];
}
function phaseStatus(t, i) {
  const state = stepState(t, i);
  if (state === "later") return "未开始";
  if (state === "done") return "已完成";
  return t.label;
}
function summary(t, i = t.stage) {
  if (i === t.stage && (t.question || t.message)) return t.question || t.message;
  return t.details[i] || phaseName(t, i) + " · " + phaseStatus(t, i);
}
function progress(t) {
  return `<span class="segments ${t.state}">${phases.map((name, i) => `<i class="${stepState(t, i)}" title="${escape(name + " · " + phaseStatus(t, i))}"></i>`).join("")}</span>`;
}
const empty = (msg) => `<div class="empty">${icon("inbox", 28)}${msg}</div>`;
function actions(task, demo) {
  if (task.question && demo) {
    return `<div class="answers">${answers.map((answer, i) => `<button class="${i ? "primary" : ""}" data-answer="${i}" data-id="${task.id}">${answer}</button>`).join("")}</div>`;
  }
  if (!demo)
    return `<div class="command"><code>ronde show ${task.id}</code><button data-copy="${task.id}">复制命令</button></div>`;
  return "";
}
function info(t, demo) {
  const dependencies = t.dependencies?.length
    ? `<small class="depends">${icon("branch", 13)}前置任务 ${t.dependencies.map((n) => "#" + Number(n)).join("、")}</small>`
    : "";
  return `<p>${escape(summary(t))}</p>${dependencies}${actions(t, demo)}`;
}
function stageRows(t) {
  return phases
    .map(
      (_, i) => `
    <li><span class="${stepState(t, i)}">${icon(stepState(t, i) === "later" ? "waiting" : stepState(t, i), 15)}
    ${escape(phaseName(t, i))}</span><small>${escape(phaseStatus(t, i))}</small></li>`,
    )
    .join("");
}

function tree(tasks, selected) {
  const task = tasks.find((t) => t.id === selected) || tasks[0];
  const legend = states
    .map((state) => {
      const count = tasks.filter((t) => t.state === state).length;
      if (!count) return "";
      const text =
        state === "attention" && tasks.some((t) => t.state === state && t.label !== "待确认")
          ? "需关注"
          : labels[state];
      return `<span><i class="${state}"></i>${count} ${text}</span>`;
    })
    .join("");
  return `<div class="legend">${legend}</div>
    <div class="map">
      <div class="sources">
        ${tasks
          .map(
            (t, i) => `
          <button class="source" data-source="${t.id}" aria-pressed="${t === task}" title="${escape(t.title)}">
            <span class="nodeTitle">${bot(i % 5)}<b>${escape(t.title)}</b></span>
            <span class="snippet">${escape(summary(t))}</span>
            <span class="nodeMeta"><span class="mono">#${t.id}</span>${badge(t)}<span class="nodeUsage">${number(t.tokens)} tokens · ${clock(t)}</span></span>
          </button>`,
          )
          .join("")}
      </div>
      <svg class="connections" aria-hidden="true"></svg>
      <div class="branches">${branch(task)}</div>
    </div>`;
}
function branch(t) {
  return phases
    .map((_, i) => {
      const state = stepState(t, i);
      return `<button class="phase ${state}" data-phase="${i}" title="${escape(summary(t, i))}">
      <span class="glyph">${icon(phaseIcons[i], 17)}</span>
      <span><b>${escape(phaseName(t, i))}</b><small>${escape(phaseStatus(t, i))}</small></span>
      ${state !== "later" ? icon(state, 15) : ""}
    </button>`;
    })
    .join("");
}

// Route each outgoing edge using the actual element centers. Clipping to the
// scrolling source column keeps the stage tree in place with large queues.
function connect(root, animate = false) {
  const svg = root.querySelector(".connections");
  if (!svg || !svg.clientWidth) return;
  const rect = svg.getBoundingClientRect();
  const source = root.querySelector(".source[aria-pressed=true]").getBoundingClientRect();
  const y0 = source.y + source.height / 2 - rect.y;
  // A previous branch may still be scaling out. Its transform must not
  // affect the measured width of the next set of paths.
  const mid = svg.clientWidth / 2;
  const out = svg.clientWidth - 6;
  let paths = "";
  if (y0 > 0 && y0 < rect.height) {
    const phases = [...root.querySelectorAll(".phase")];
    // Pending paths go behind completed ones on the shared trunk.
    for (const el of phases.reverse()) {
      const r = el.getBoundingClientRect();
      const y = r.y + r.height / 2 - rect.y;
      const h = Math.min(9, Math.abs(y - y0) / 2, mid / 2);
      const dy = Math.sign(y - y0) * h;
      const path = `M6 ${y0} H${mid - h} Q${mid} ${y0} ${mid} ${y0 + dy} V${y - dy} Q${mid} ${y} ${mid + h} ${y} H${out}`;
      const active = !el.classList.contains("later");
      paths += `<path class="${active ? "wired" : "future"}" pathLength="1" d="${path}" />`;
      if (el.classList.contains("running") && !reduced.matches)
        paths += `<circle class="signal" r="2.5"><animateMotion dur="2.8s" begin="${animate ? 0.35 : 0}s" repeatCount="indefinite" path="${path}"/></circle>`;
    }
    paths += `<circle cx="6" cy="${y0}" r="3" class="plug"/>`;
  }
  svg.innerHTML = paths;
  if (animate && !reduced.matches) {
    for (const path of svg.querySelectorAll("path")) {
      path.animate(
        [
          { strokeDasharray: "1", strokeDashoffset: 1 },
          { strokeDasharray: "1", strokeDashoffset: 0 },
        ],
        { duration: 360, easing: "ease-out" },
      );
    }
    root.querySelectorAll(".phase").forEach((el, i) => {
      el.animate(
        [
          { opacity: 0, transform: "translateX(-9px) scale(.965)" },
          { opacity: 1, transform: "none" },
        ],
        {
          duration: 310,
          delay: 80 + i * 32,
          fill: "backwards",
          easing: "cubic-bezier(.2,.85,.25,1)",
        },
      );
    });
  }
}

function inbox(tasks, filter, query, searching, expanded, demo) {
  const filters = [
    ["all", "全部"],
    ["running", "运行中"],
    ["attention", "需关注"],
    ["done", "已合并"],
  ];
  return `<div class="filters">
    ${
      searching
        ? `<label class="searchBox">${icon("search", 17)}<input aria-label="搜索任务" type="search" placeholder="搜索任务或编号" value="${escape(query)}"></label>`
        : filters
            .map(([id, label]) => {
              const count =
                id === "all" ? tasks.length : tasks.filter((t) => t.state === id).length;
              return `<button data-filter="${id}" aria-pressed="${filter === id}">${label} <span>${count}</span></button>`;
            })
            .join("")
    }
    <button class="icon-btn" data-search aria-label="${searching ? "关闭搜索" : "搜索任务"}">${icon(searching ? "close" : "search", 17)}</button>
  </div><div class="rows">${rows(tasks, filter, query, expanded, demo)}</div>`;
}
function rows(tasks, filter, query, expanded, demo) {
  return (
    tasks
      .map((t, i) => {
        if (filter !== "all" && filter !== t.state) return "";
        if (
          query &&
          !("#" + t.id + " " + t.title).toLowerCase().includes(query.trim().toLowerCase())
        )
          return "";
        const open = expanded === t.id;
        return `<div class="row">
      <button class="issue" aria-expanded="${open}" data-issue="${t.id}" title="${escape(t.title)}">
        <span class="tile tone-${i % 5}">${icon(taskIcons[i % 5], 19)}</span>
        <span class="subject"><b>${escape(t.title)}</b>
          <small><span class="mono">#${t.id}</span><i>·</i>${escape(t.phase)}<i>·</i>${clock(t)}</small>
        </span>
        ${badge(t)}${icon("down", 15)}
      </button>
      <div class="fold" ${open ? "" : "inert"}><div><div class="detail ${t.state}">
        ${!t.question ? progress(t) : ""}${info(t, demo)}
      </div></div></div>
    </div>`;
      })
      .join("") || empty("没有匹配的任务")
  );
}

function monitor(tasks, range, demo) {
  const step = demo ? 1 : 3;
  return `<div class="metrics">
    <div class="metric-head">
      <span>${icon("activity", 16)}Token 用量</span>
      <label class="period">
        <select aria-label="统计时段">${[60, 30, 15].map((n) => `<option value="${n}" ${range === n ? "selected" : ""}>近 ${n * step} 秒</option>`).join("")}</select>
        ${icon("down", 13)}
      </label>
    </div>
    <div class="value"><b></b><span></span></div>
    <div class="chart">
      <svg viewBox="0 0 400 105" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="ink"><stop stop-color="#8375ff"/><stop offset=".55" stop-color="#a98bff"/><stop offset="1" stop-color="#99abff"/></linearGradient>
          <linearGradient id="wash" x2="0" y2="1">
            <stop stop-color="#9376ff" stop-opacity=".43"/><stop offset=".98" stop-color="#7665fd" stop-opacity=".015"/>
          </linearGradient>
        </defs>
        <path class="grid" d="M0 14H400M0 55H400M0 96H400"/>
        <path class="area" fill="url(#wash)"/>
        <path class="line" stroke="url(#ink)" stroke-width="2.2" fill="none" stroke-linecap="round"/>
        <g class="tip"><circle r="8" fill="#aea0ff" opacity=".18"/><circle r="3.5" fill="#b5baff"/></g>
      </svg>
      <div class="hair" hidden></div><output hidden></output>
    </div>
    <div class="scale">${[1, 0.75, 0.5, 0.25, 0].map((frac) => `<span>${frac ? `−${Math.round(range * step * frac)}s` : "现在"}</span>`).join("")}</div>
  </div>
  <div class="progress-head">任务进度 <span>${tasks.length}</span></div>
  <div class="tracks">${tasks
    .map(
      (t) => `
    <button data-track="${t.id}" class="track ${t.state}">
      <span class="track-head">
        <span class="mono">#${t.id}</span><b>${escape(t.title)}</b>
        <small>${icon(t.state, 14)}${escape(t.state === "running" ? t.phase : t.label)}</small>
      </span>
      ${progress(t)}
    </button>`,
    )
    .join("")}
  </div>`;
}
function chart(root, tasks, history, range, demo) {
  const data = history.slice(-range - 1);
  const chart = root.querySelector(".chart");
  if (!chart) return;
  const total = tasks.reduce((sum, t) => sum + t.tokens, 0);
  const partial = tasks.some((t) => t.missing);
  root.querySelector(".value b").textContent = number(total);
  root.querySelector(".value span").textContent = partial
    ? "仅已知用量"
    : "+" + number(data.at(-1)) + " / " + (demo ? "s" : "3s");
  const high = Math.max(...data, 1) * 1.07;
  const points = data.map((value, i) => [
    395 - ((data.length - 1 - i) * 390) / range,
    95 - (value / high) * 90,
  ]);
  const [startX, startY] = points[0];
  const [, endY] = points.at(-1);
  let path = `M${startX} ${startY}`;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i],
      [prevX, prevY] = points[i - 1];
    const [leftX, leftY] = points[Math.max(0, i - 2)],
      [rightX, rightY] = points[Math.min(points.length - 1, i + 1)];
    path += ` C ${prevX + (x - leftX) / 6} ${prevY + (y - leftY) / 6} ${x - (rightX - prevX) / 6} ${y - (rightY - prevY) / 6} ${x} ${y}`;
  }
  const area = chart.querySelector(".area"),
    line = chart.querySelector(".line");
  // Tween consecutive samples without remounting the chart or the task list.
  for (const [el, d] of [
    [line, path],
    [area, path + ` L395 101 H${startX} Z`],
  ]) {
    const old = el.getAttribute("d");
    el.setAttribute("d", d);
    if (
      old &&
      old !== d &&
      !reduced.matches &&
      data.length === range + 1 &&
      CSS.supports("d", 'path("M0 0")')
    ) {
      el.animate([{ d: 'path("' + old + '")' }, { d: 'path("' + d + '")' }], {
        duration: 540,
        easing: "cubic-bezier(.35,0,.22,1)",
      });
    }
  }
  chart.querySelector(".tip").style.transform = `translate(395px,${endY}px)`;
  const output = chart.querySelector("output"),
    hair = chart.querySelector(".hair");
  const inspect = (pos) => {
    const i = Math.min(
      data.length - 1,
      Math.max(0, Math.round(((pos * 400 - startX) * range) / 390)),
    );
    const left = points[i][0] / 4;
    const age = (data.length - 1 - i) * (demo ? 1 : 3);
    output.textContent = `${age ? age + " 秒前" : "现在"} · +${data[i]} tokens`;
    hair.style.left = left + "%";
    output.style.left = Math.min(76, Math.max(24, left)) + "%";
    output.hidden = hair.hidden = false;
  };
  chart.onpointermove = (e) =>
    inspect((e.clientX - chart.getBoundingClientRect().left) / chart.clientWidth);
  chart.onpointerleave = () => {
    output.hidden = hair.hidden = true;
  };
}

export class View {
  constructor(kind, column, decide) {
    this.kind = kind;
    this.column = column;
    this.root = column.querySelector(".view");
    this.decide = decide;
    this.root.addEventListener("click", (e) => this.click(e));
    this.root.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (this.popup) this.dismiss();
        else if (this.searching) this.toggleSearch();
        else if (this.kind === "inbox" && this.expanded) this.toggle(this.expanded);
        else return;
        e.preventDefault();
      }
    });
    if (kind === "tree") {
      new ResizeObserver(() => connect(this.root)).observe(this.root);
    }
  }
  render(tasks, demo, reset) {
    this.demo = demo;
    this.tasks = tasks;
    this.lookup = new Map(tasks.map((task) => [task.id, task]));
    const root = this.root;
    const scroller = root.querySelector(".sources,.rows,.tracks");
    const scroll = scroller?.scrollTop || 0;
    const searchFocus = root.querySelector("input:focus");
    const popup = this.popup;
    this.outgoing?.cancel();
    this.popup = null;
    if (reset) {
      this.filter = "all";
      this.query = "";
      this.searching = false;
      this.expanded = tasks.find((t) => t.state === "attention")?.id;
      this.selected = tasks[0]?.id;
      this.range = 60;
    }
    if (!tasks.length) {
      root.innerHTML = empty("本地还没有任务");
      return;
    }
    if (this.kind === "tree") {
      if (!this.task(this.selected)) this.selected = tasks[0].id;
      root.innerHTML = tree(tasks, this.selected);
      root.querySelector(".sources").onscroll = () => connect(root);
    } else if (this.kind === "inbox") {
      root.innerHTML = inbox(tasks, this.filter, this.query, this.searching, this.expanded, demo);
      const input = root.querySelector("input");
      if (input) {
        input.oninput = () => {
          this.query = input.value;
          this.renderRows();
        };
        if (searchFocus) {
          input.focus({ preventScroll: true });
          input.setSelectionRange(searchFocus.selectionStart, searchFocus.selectionEnd);
        }
      }
    } else {
      root.innerHTML = monitor(tasks, this.range, demo);
      root.querySelector("select").onchange = (e) => {
        this.range = Number(e.target.value);
        this.render(tasks, demo, false);
        this.update(this.history);
        root.querySelector("select").focus({ preventScroll: true });
      };
    }
    root.querySelector(".sources,.rows,.tracks").scrollTop = reset ? 0 : scroll;
    if (this.kind === "tree") connect(root, reset);
    if (!reset && popup && this.task(popup.id)) this.show(popup.id, popup.phase, false);
  }
  task(id) {
    return this.lookup.get(id);
  }
  update(history) {
    this.history = history;
    if (!this.tasks.length || this.column.hidden) return;
    if (this.kind === "monitor") chart(this.root, this.tasks, history, this.range, this.demo);
    for (const clock of this.root.querySelectorAll("[data-clock]")) {
      const t = this.task(Number(clock.dataset.clock));
      if (t?.state === "running") clock.textContent = time(duration(t));
    }
  }
  renderRows() {
    this.root.querySelector(".rows").classList.add("filtered");
    this.root.querySelector(".rows").innerHTML = rows(
      this.tasks,
      this.filter,
      this.query,
      this.expanded,
      this.demo,
    );
  }
  toggleSearch() {
    this.searching = !this.searching;
    this.query = "";
    this.filter = "all";
    this.render(this.tasks, this.demo, false);
    this.root
      .querySelector(this.searching ? "input" : "[data-search]")
      .focus({ preventScroll: true });
  }
  toggle(id) {
    this.expanded = this.expanded === id ? null : id;
    for (const el of this.root.querySelectorAll(".issue")) {
      const open = Number(el.dataset.issue) === this.expanded;
      el.setAttribute("aria-expanded", String(open));
      el.nextElementSibling.inert = !open;
    }
    clearTimeout(this.scrollTimer);
    if (this.expanded)
      this.scrollTimer = setTimeout(
        () => {
          const row = this.root.querySelector(`[data-issue="${id}"]`)?.parentElement;
          if (!row) return;
          const list = row.parentElement;
          const dy = row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;
          if (dy > 0) list.scrollBy({ top: dy, behavior: reduced.matches ? "instant" : "smooth" });
        },
        reduced.matches ? 0 : 320,
      );
  }
  select(id) {
    this.dismiss(false);
    if (this.selected === id) return this.show(id);
    this.selected = id;
    const root = this.root;
    for (const button of root.querySelectorAll(".source")) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.source) === id));
    }
    const branches = root.querySelector(".branches");
    const wires = root.querySelector(".connections");
    this.outgoing?.cancel();
    const swap = () => {
      branches.innerHTML = branch(this.task(id));
      branches.inert = false;
      connect(root, true);
    };
    if (reduced.matches) return swap();
    branches.inert = true;
    this.outgoing = branches.animate(
      [{ opacity: 1 }, { opacity: 0, transform: "translateX(-9px) scale(.96)" }],
      { duration: 150, easing: "ease-in" },
    );
    wires.animate([{ opacity: 1 }, { opacity: 0, transform: "scaleX(.2)" }], {
      duration: 150,
      easing: "ease-in",
    });
    this.outgoing.onfinish = swap;
  }
  show(id, phase, focus = true) {
    const root = this.root;
    const task = this.task(id);
    this.dismiss(false);
    const monitor = this.kind === "monitor";
    this.popup = { id, phase };
    const trigger = monitor
      ? `[data-track="${id}"]`
      : phase === undefined
        ? `[data-source="${id}"]`
        : `[data-phase="${phase}"]`;
    this.trigger = trigger;
    const heading = phase === undefined ? task.title : phaseName(task, phase);
    const layer = document.createElement("div");
    layer.className = "layer";
    layer.innerHTML = `<div class="popover" role="dialog" aria-label="${escape(heading)}">
      <div class="pop-head"><span class="mono">#${id}</span><b>${escape(heading)}</b>
        <button class="icon-btn" data-close aria-label="关闭">${icon("close")}</button>
      </div>
      <div class="meta">${badge(task)}${clock(task)}<span>${number(task.tokens)} tokens${task.missing ? "（已知）" : ""}</span></div>
      ${phase === undefined ? info(task, this.demo) : `<p>${escape(summary(task, phase))}</p>${phase === task.stage ? actions(task, this.demo) : ""}`}
      ${monitor ? `<ul>${stageRows(task)}</ul>` : phase === undefined ? progress(task) : ""}
    </div>`;
    root.append(layer);
    const pop = layer.firstElementChild;
    if (!monitor) {
      const target = root.querySelector(trigger).getBoundingClientRect();
      const top = target.bottom - root.getBoundingClientRect().top + 6;
      const y =
        top + pop.offsetHeight > root.clientHeight - 12
          ? top - target.height - 12 - pop.offsetHeight
          : top;
      pop.style.top = Math.max(10, y) + "px";
      if (phase === undefined) pop.style.left = "12px";
      if (y < top) pop.style.transformOrigin = "bottom";
    }
    if (focus) pop.querySelector("button").focus({ preventScroll: true });
    layer.onkeydown = (e) => {
      if (e.key !== "Tab") return;
      const buttons = pop.querySelectorAll("button");
      if (e.shiftKey && e.target === buttons[0]) {
        e.preventDefault();
        buttons[buttons.length - 1].focus();
      } else if (!e.shiftKey && e.target === buttons[buttons.length - 1]) {
        e.preventDefault();
        buttons[0].focus();
      }
    };
  }
  dismiss(focus = true) {
    if (!this.popup) return;
    this.popup = null;
    this.root.querySelector(".layer")?.remove();
    if (focus) this.root.querySelector(this.trigger)?.focus({ preventScroll: true });
  }
  async click(e) {
    if (e.target.classList.contains("layer")) return this.dismiss();
    const button = e.target.closest("button");
    if (!button) return;
    const data = button.dataset;
    if ("close" in data) return this.dismiss();
    if (data.source) return this.select(Number(data.source));
    if (data.phase) return this.show(this.selected, Number(data.phase));
    if (data.track) return this.show(Number(data.track));
    if (data.issue) return this.toggle(Number(data.issue));
    if (data.filter) {
      this.filter = data.filter;
      this.root
        .querySelectorAll("[data-filter]")
        .forEach((el) => el.setAttribute("aria-pressed", String(el === button)));
      this.renderRows();
      this.root.querySelector(".rows").scrollTop = 0;
    }
    if ("search" in data) return this.toggleSearch();
    if (data.answer) {
      this.dismiss(false);
      this.decide(this.task(Number(data.id)), Number(data.answer));
      this.root
        .querySelector(
          `[data-issue="${data.id}"],[data-source="${data.id}"],[data-track="${data.id}"]`,
        )
        ?.focus({ preventScroll: true });
    }
    if (data.copy) {
      try {
        await navigator.clipboard.writeText("ronde show " + data.copy);
        button.textContent = "已复制";
      } catch {
        button.textContent = "请手动复制";
      }
    }
  }
}
