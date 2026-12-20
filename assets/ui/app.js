import { icon, escape } from "./icons.js";
import { demoTasks, answerDemo, tickDemo, samples } from "./demo.js";
import { View } from "./views.js";

const $ = (selector) => document.querySelector(selector);
const panels = $("#panels");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const kinds = ["tree", "inbox", "monitor"];
const tags = ["清晰", "流畅", "实用", "拥挤", "难上手"];
const storage = "ronde.ui.feedback.v1";
const feedback = Object.fromEntries(kinds.map((k) => [k, { tags: [], comment: "" }]));
let order = [...kinds],
  favorite = null,
  focused = null;
let writable = true;
try {
  const saved = JSON.parse(localStorage.getItem(storage));
  if (saved) {
    if (saved.order?.length === 3 && kinds.every((k) => saved.order.includes(k)))
      order = saved.order;
    if (kinds.includes(saved.favorite)) favorite = saved.favorite;
    for (const k of kinds) {
      const row = saved.feedback[k];
      if (
        Array.isArray(row.tags) &&
        row.tags.every((tag) => typeof tag === "string") &&
        typeof row.comment === "string"
      )
        feedback[k] = { tags: row.tags, comment: row.comment };
    }
  }
} catch {
  writable = false;
}

function savedStatus() {
  $("#saved").innerHTML = writable
    ? icon("disk") + "反馈自动保存在本机"
    : icon("attention") + " 浏览器存储不可用，请导出反馈";
}
function save() {
  try {
    localStorage.setItem(storage, JSON.stringify({ order, favorite, feedback }));
    writable = true;
  } catch {
    writable = false;
  }
  savedStatus();
}
let timer;
function notice(text) {
  const box = $("#notice");
  box.textContent = text;
  box.classList.add("show");
  clearTimeout(timer);
  timer = setTimeout(() => box.classList.remove("show"), 2100);
}
function decorate(id, name, title) {
  const button = $("#" + id);
  button.insertAdjacentHTML("afterbegin", icon(name, 17));
  button.title = title || button.getAttribute("aria-label");
}
decorate("shuffle", "shuffle");
decorate("export", "export");
decorate("back", "back", "返回对比 (Esc)");
decorate("prev", "prev", "上一个界面 (←)");
decorate("next", "next", "下一个界面 (→)");
savedStatus();

const views = new Map();
function createPanel(kind) {
  const column = document.createElement("section");
  column.dataset.kind = kind;
  column.innerHTML = `
    <div class="surface">
      <div class="toolbar">
        <div class="repo"></div>
        <button class="expand" aria-label="放大查看" title="放大查看">${icon("expand", 18)}</button>
      </div>
      <div class="view"></div>
    </div>
    <div class="ratings">
      <div class="choices">
        <button class="favorite" aria-label="最喜欢" title="选为最喜欢的界面">${icon("heart")}<span>最喜欢</span></button>
        <div class="tags"></div>
        <button class="add" title="自定义标签" aria-label="自定义标签">${icon("plus", 15)}</button>
        <form class="custom" hidden>
          <input placeholder="新标签" aria-label="新标签" maxlength="12" autocomplete="off" required />
          <button class="primary" aria-label="确认添加">${icon("check")}</button>
        </form>
      </div>
      <label class="comment">${icon("comment", 17)}<textarea rows="2" aria-label="补充反馈" placeholder="补充反馈…"></textarea></label>
    </div>`;
  const find = (sel) => column.querySelector(sel);
  const row = feedback[kind];
  const favoriteButton = find(".favorite");
  favoriteButton.onclick = () => {
    favorite = favorite === kind ? null : kind;
    save();
    markFavorites();
  };
  function renderTags() {
    const options = [...new Set([...tags, ...row.tags])];
    find(".tags").innerHTML = options
      .map(
        (tag, i) =>
          `<button aria-pressed="${row.tags.includes(tag)}" data-tag="${i}">${escape(tag)}</button>`,
      )
      .join("");
    find(".tags").onclick = (event) => {
      const button = event.target.closest("[data-tag]");
      if (!button) return;
      const tag = options[button.dataset.tag];
      if (row.tags.includes(tag)) row.tags = row.tags.filter((t) => t !== tag);
      else row.tags.push(tag);
      save();
      const index = button.dataset.tag;
      renderTags();
      (find(`[data-tag="${index}"]`) || find(".add")).focus({ preventScroll: true });
    };
  }
  renderTags();
  const form = find(".custom");
  const tagInput = form.querySelector("input");
  find(".add").onclick = () => {
    form.hidden = false;
    tagInput.focus();
  };
  form.querySelector("button").onmousedown = (e) => e.preventDefault();
  form.onfocusout = (e) => {
    if (!form.contains(e.relatedTarget)) form.hidden = true;
  };
  form.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      find(".add").focus();
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const value = tagInput.value.trim();
    if (!value) return tagInput.focus();
    if (!row.tags.includes(value)) row.tags.push(value);
    save();
    renderTags();
    tagInput.value = "";
    find(".add").focus();
  };
  const comment = find("textarea");
  comment.value = row.comment;
  comment.oninput = () => {
    row.comment = comment.value;
    save();
  };
  find(".expand").onclick = () => focusOn(focused ? null : kind);
  panels.append(column);
  views.set(kind, new View(kind, column, decide));
}
function markFavorites() {
  for (const [key, view] of views) {
    view.column.querySelector(".favorite").setAttribute("aria-pressed", String(key === favorite));
  }
}
order.forEach(createPanel);
markFavorites();

function focusOn(kind) {
  const target = kind ?? focused;
  focused = kind;
  $("#focus-nav").hidden = !kind;
  $("#shuffle").hidden = !!kind;
  panels.classList.toggle("single", !!kind);
  for (const [id, { column }] of views) {
    column.hidden = !!kind && kind !== id;
    const button = column.querySelector(".expand");
    button.innerHTML = icon(kind ? "collapse" : "expand", 18);
    button.title = kind ? "返回对比" : "放大查看";
    button.setAttribute("aria-label", button.title);
  }
  for (const view of views.values()) if (view.tasks && !view.column.hidden) view.update(history);
  const column = views.get(target).column;
  if (!reduced.matches)
    column.animate(
      [
        { opacity: 0.35, transform: "translateY(6px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 300, easing: "ease-out" },
    );
  if (kind || innerWidth >= 1000) window.scrollTo(0, 0);
  else column.scrollIntoView({ block: "nearest" });
  (kind ? $("#back") : column.querySelector(".expand")).focus({ preventScroll: true });
}
function stepFocus(offset) {
  focusOn(order[(order.indexOf(focused) + offset + 3) % 3]);
}
$("#back").onclick = () => focusOn(null);
$("#prev").onclick = () => stepFocus(-1);
$("#next").onclick = () => stepFocus(1);
document.addEventListener("keydown", (e) => {
  if (
    !focused ||
    e.defaultPrevented ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    e.target.matches("input,textarea,select")
  )
    return;
  if (e.key === "Escape") focusOn(null);
  if (e.key === "ArrowLeft") stepFocus(-1);
  if (e.key === "ArrowRight") stepFocus(1);
});

$("#shuffle").onclick = () => {
  const before = order.map((k) => views.get(k).column.getBoundingClientRect());
  const original = order.join();
  do {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  } while (original === order.join());
  const columns = [...panels.children];
  panels.append(...order.map((k) => views.get(k).column));
  if (!reduced.matches)
    columns.forEach((col, i) => {
      const rect = col.getBoundingClientRect();
      col.animate(
        [
          {
            transform: `translate(${before[i].x - rect.x}px,${before[i].y - rect.y}px) scale(.98)`,
            opacity: 0.48,
          },
          { transform: "none", opacity: 1 },
        ],
        { duration: 460, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    });
  save();
  notice("顺序已打乱，反馈随界面保留");
};
$("#export").onclick = () => {
  const data = order.map((id, i) => ({
    position: i + 1,
    view: id,
    favorite: favorite === id,
    ...feedback[id],
  }));
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "ronde-feedback.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  notice("已导出三份反馈");
};

let source,
  paused = false,
  second = 0,
  history = [],
  polling = false,
  stale = false;
const pause = $("#pause"),
  reset = $("#reset");
function updatePlayer() {
  const live = !source?.demo;
  const label = live ? "刷新" : "演示";
  const state = $("#status");
  state.textContent = stale
    ? "连接中断"
    : paused
      ? label + "已暂停"
      : live
        ? "本地只读"
        : "演示运行中";
  state.classList.toggle("off", paused || stale);
  pause.innerHTML = icon(paused ? "play" : "pause");
  pause.title = (paused ? "继续" : "暂停") + label;
  pause.setAttribute("aria-label", pause.title);
  reset.innerHTML = icon(live ? "refresh" : "reset");
  reset.title = live ? "立即刷新" : "重新演示";
  reset.setAttribute("aria-label", reset.title);
  document.body.classList.toggle("paused", paused || stale);
}
function render(resetViews = false) {
  const slash = source.repo.lastIndexOf("/");
  const owner = source.repo.slice(0, slash);
  const repo = source.repo.slice(slash + 1);
  for (const view of views.values()) {
    const heading = view.column.querySelector(".repo");
    heading.title = source.repo + " · " + source.base;
    heading.innerHTML = `${icon("repo", 18)}<span>${escape(owner)}<i>/</i><b>${escape(repo)}</b></span><small>${icon("branch", 14)}${escape(source.base)}</small>`;
    view.render(source.tasks, source.demo, resetViews);
    view.update(history);
  }
}
function decide(task, index) {
  if (!source.demo || task.state !== "attention") return;
  const fold = $(".issue[aria-expanded=true] + .fold");
  const height = fold?.offsetHeight;
  answerDemo(task, index);
  render();
  if (!reduced.matches) {
    const next = $(".issue[aria-expanded=true] + .fold");
    if (next && height && next.offsetHeight !== height) {
      next.animate(
        [
          { height: height + "px", opacity: 0.35 },
          { height: next.offsetHeight + "px", opacity: 1 },
        ],
        { duration: 340, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    }
    for (const el of document.querySelectorAll(
      `[data-source="${task.id}"] .badge,[data-issue="${task.id}"] .badge,[data-track="${task.id}"] small`,
    )) {
      el.animate(
        [
          { opacity: 0.2, transform: "translateY(5px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 350, easing: "ease-out" },
      );
    }
  }
  notice(`已模拟确认，#${task.id} 开始实现`);
}
function replay() {
  second = 0;
  history = [...samples];
  paused = false;
  source = { demo: true, repo: "ronde/inbox", base: "main", tasks: demoTasks() };
  updatePlayer();
  render(true);
}
function knownTokens(tasks) {
  return tasks.reduce((sum, task) => sum + task.tokens, 0);
}
async function read() {
  if (polling) return;
  polling = true;
  const warning = $("#warning");
  try {
    const res = await fetch("/api/status", { signal: AbortSignal.timeout(8000) });
    const next = await res.json();
    if (!res.ok) throw Error(next.error);
    warning.textContent = next.warning ?? "";
    warning.hidden = !next.warning;
    stale = false;
    if (next.demo) return replay();
    const fresh = !source || source.demo || source.repo !== next.repo;
    if (fresh) history = [0];
    else
      history = [
        ...history.slice(-60),
        Math.max(0, knownTokens(next.tasks) - knownTokens(source.tasks)),
      ];
    const changed = fresh || JSON.stringify(next) !== JSON.stringify(source);
    source = next;
    if (changed) render(fresh);
    else for (const view of views.values()) view.update(history);
  } catch (error) {
    stale = true;
    warning.textContent = error.message.startsWith("读取失败")
      ? error.message
      : "暂时无法连接本机服务，请检查 Ronde 是否仍在运行。";
    if (source) warning.textContent += " 当前显示上次读取的状态。";
    warning.hidden = false;
  } finally {
    polling = false;
    updatePlayer();
  }
}
pause.onclick = () => {
  paused = !paused;
  updatePlayer();
  if (!paused && !source?.demo) read();
};
reset.onclick = async () => {
  if (source?.demo) {
    replay();
    notice("已重置演示，保留所有反馈");
  } else {
    await read();
    if (!stale) notice("已读取本地记录");
  }
};
await read();
setInterval(() => {
  if (paused || document.hidden) return;
  second++;
  if (source?.demo) {
    history = [...history.slice(-60), tickDemo(source.tasks, second)];
    for (const view of views.values()) view.update(history);
  } else if (second % 3 === 0) read();
}, 1000);
