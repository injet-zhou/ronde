import { app, tasks, h, stamp, format, clockLabel, icon } from "./common.js";

const modes = { off: "未启用", observe: "仅观察", pilot: "试点恢复", adaptive: "自适应恢复" };
const status = {
  observed: "仅记录",
  waiting: "等待",
  pending: "待诊断",
  diagnosing: "诊断中",
  scheduled: "待派发",
  running: "验证中",
  verified: "复核通过",
  failed: "复核失败",
  handoff: "转人工",
  stale: "已失效",
};
const action = {
  wait: "等待",
  handoff: "人工核对",
  resume: "接续",
  "retry-read": "退避重读",
  "retry-report": "重做只读报告",
  prepare: "环境准备",
  reconcile: "核对现场",
  isolate: "隔离旧产物",
  repair: "修复反例",
  focus: "缩小复现范围",
  split: "拆分修复",
  inspect: "只读检查",
};
const intent = {
  intake: "仅领取",
  "until-ready": "执行到就绪",
  paused: "已暂停",
  terminated: "已终止",
};
export const intentLabel = (value) => intent[value] ?? "未授权";
const elapsed = (ms) => (ms == null ? "—" : ms > 0 && ms < 1000 ? "< 1 秒" : clockLabel(ms / 1000));
const rate = (value) => (value == null ? "—" : format(100 * value) + "%");
const phase = (key) => h(app.project.stages[key] ?? key);
const link = (id, text = "#" + id) => {
  const t = tasks().find((t) => t.id === id);
  return `<a class="link" href="#task/${id}/${t?.stage ?? 0}/history">${h(text)}</a>`;
};
function section(name, caption, body) {
  return `<section class="coord-section"><div class="coord-heading"><h2>${name}</h2><span>${caption}</span></div>${body}</section>`;
}
const stat = (label, value, caption) =>
  `<div><dt>${label}</dt><dd>${h(value)}</dd><dd>${h(caption)}</dd></div>`;

function summary(m) {
  return `<dl class="coord-summary">
    ${stat("自动恢复", rate(m.recoveryRate), m.recovered + " / " + m.incidents + " 次异常已复核")}
    ${stat("每任务人工介入", m.interventionsPerTask ?? "—", "共 " + m.interventions + " 次 · " + m.tasks + " 项任务")}
    ${stat("领取到就绪中位数", elapsed(m.readyMedianMs), m.unready + " 项未就绪 · " + m.withoutReady + " 项直接合入")}
    ${stat("模型用量", format(m.tokens) + " tokens", m.missing ? "另有 " + m.missing + " 次缺报" : "无缺报")}
    ${stat("合并后回归", m.regressions + " 项", m.unknownRegressions + " 项待核实")}
  </dl>`;
}
export function center(data) {
  const { mode, heartbeat, metrics, groups, conflicts, improvements, releases, suspended } = data;
  const total = groups[0]?.occurrences ?? 1;
  const cases = groups
    .map(
      (g) => `<div class="coord-case">
      <div class="coord-count">${g.occurrences} 次<progress aria-label="异常次数" max="${total}" value="${g.occurrences}"></progress></div>
      <div><b>${h(g.judgment)}</b><small>${phase(g.phase)} · ${g.issues.length} 项任务 · ${g.verified} 次复核通过 · <code>${h(g.signature.slice(0, 10))}</code></small></div>
      <div class="coord-links">${g.issues.map((id) => link(id)).join(" ")}</div>
      <div class="coord-time">${g.waitingMs ? "已等待 " + elapsed(g.waitingMs) : "无等待"}<small>最近 ${stamp(g.lastAt, "short")}</small></div>
    </div>`,
    )
    .join("");
  const queue = data.tasks
    .map((t) => {
      const title = tasks().find((row) => row.id === t.number)?.title;
      return `<div class="coord-task">
      <div>${link(t.number)} <b>${h(title ?? "")}</b><small>${phase(t.phase)} · ${intentLabel(t.intent)}</small></div>
      <div>${h(t.waiting)}<small>${t.nextAt ? "下次重试 " + stamp(t.nextAt) : "更新于 " + stamp(t.since, "short")}</small></div>
      <div class="coord-time">${format(t.tokens)} tokens${t.missing ? " + " + t.missing + " 次缺报" : ""}<small>人工介入 ${t.interventions} 次</small></div>
    </div>`;
    })
    .join("");
  const pairs = conflicts
    .map(
      (c) =>
        `<div class="coord-note">${c.order.map((id) => link(id)).join(" → ")} · ${c.unavailable ? "暂时无法试合并" : "建议按此顺序集成，后者更新基线后重新验证"}<small>${c.files.map(h).join(" · ")}</small></div>`,
    )
    .join("");
  const changes = improvements
    .map(
      (i) =>
        `<div class="coord-note"><code>${h(i.fault)}</code> · ${h(i.path)} · ${h(i.status)}<small>${stamp(i.at)} ${h(i.reason ?? i.hash ?? "")}</small></div>`,
    )
    .join("");
  const cohort = (s) => `${rate(s.rate)}（${s.affected}/${s.tasks}）`;
  const tracking = releases
    .map(
      (r) =>
        `<div class="coord-note"><code>${h(r.signature.slice(0, 10))}</code> · ${h(r.revision)} · ${stamp(r.at)}<small>受影响任务占比　发布前 ${cohort(r.before)}　发布后 ${cohort(r.after)}</small></div>`,
    )
    .join("");
  return `<div class="coord-page">
    <div class="coord-heading"><h1>协调中心</h1><span>${modes[mode]}　${icon("activity", 15)} 调度心跳 ${heartbeat ? stamp(heartbeat) : "暂无记录"}</span></div>
    ${suspended ? `<p class="coord-stop">自动处置已暂停 · ${link(suspended.number)} 事件 #${suspended.trigger} · ${h(suspended.reason)}</p>` : ""}
    ${(data.damaged ?? []).map((r) => `<p class="coord-stop">记录失配 · ${link(r.number)} 事件 #${r.trigger} · 已从统计中剔除</p>`).join("")}
    ${mode === "off" ? '<p class="coord-note">当前仓库沿用原有调度方式。可在仓库配置中启用协调器的观察模式。</p>' : ""}
    ${metrics ? summary(metrics) : ""}
    ${pairs ? section("分支集成建议", "试合并不会改动工作区", pairs) : ""}
    ${section("异常归组", "按发生次数、影响范围及等待时长排序", cases || '<p class="coord-note">尚未记录异常。</p>')}
    ${section("任务进度", "点击编号查看决策与回执", queue || '<p class="coord-note">尚未领取任务。</p>')}
    ${changes || tracking ? section("持续改进", "独立验证与发布后追踪", changes + tracking) : ""}
  </div>`;
}
export function coordinationRecord(r) {
  const d = r.decision;
  const go = (id, label) =>
    `<button class="link" data-do="evidence-event" data-event-id="${id}">${label} #${id}</button>`;
  return `<div class="coord-record">
    <b>${status[r.status]} · ${action[d.action]}</b>
    <p>${h(d.judgment)}</p>
    ${r.reason ? `<p class="coord-reason">${h(r.reason)}</p>` : ""}
    <dl>
      <dt>预期</dt><dd>${h(d.expected)}</dd>
      <dt>复核</dt><dd>${h(d.verify)}</dd>
      <dt>停止</dt><dd>${h(d.stop)}</dd>
      <dt>证据</dt><dd><code>${d.evidence.map(h).join(" · ")}</code></dd>
      ${r.nextAt && r.status === "scheduled" ? `<dt>重试</dt><dd>${stamp(r.nextAt)}</dd>` : ""}
      ${r.dispatch?.event ? `<dt>动作</dt><dd>${go(r.dispatch.event, "派发")} · <code>${h(r.dispatch.id.slice(0, 10))}</code></dd>` : ""}
      ${r.retest ? `<dt>复测</dt><dd>${h(r.retest.name)} · ${h(r.retest.status)}</dd>` : ""}
      ${r.receipt ? `<dt>结果</dt><dd>${go(r.receipt.event, "回执")} · ${h(r.receipt.outcome)} · ${elapsed(r.receipt.elapsedMs)} · ${format(r.receipt.tokens)} tokens${r.receipt.unknown ? " · " + r.receipt.unknown + " 次缺报" : ""}</dd>` : ""}
      <dt>诊断</dt><dd>${r.diagnostic?.finishedAt ? elapsed(Date.parse(r.diagnostic.finishedAt) - Date.parse(r.diagnostic.startedAt)) + " · " : ""}${format(r.usage.tokens)} tokens${r.usage.unknown ? " · " + r.usage.unknown + " 次缺报" : ""}</dd>
    </dl>
  </div>`;
}
