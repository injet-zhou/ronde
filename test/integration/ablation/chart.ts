// Render a portable chart from the same counters as the published table.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

type Timing = {
  arm: "solo" | "ronde";
  elapsedMs: number;
  round: string;
  success: boolean;
  interrupted?: boolean;
  sessions?: number;
  runner?: string;
  sourceDigest?: string;
  checkpoints: Record<string, number>;
  stages?: { stage: string; repair: number; receiptMs: number }[];
};
const file = process.argv[2];
if (!file) throw Error("Expected a path to the published measurements");
const { runs, pairs }: { runs: Timing[]; pairs: { round: string }[] } = JSON.parse(
  readFileSync(file, "utf8"),
);
const complete = runs.filter(
  (r) => r.success && !r.interrupted && pairs.some((p) => p.round === r.round),
);
assert.ok(complete.length > 0 && complete.length === pairs.length * 2);
const rounds = [...Map.groupBy(complete, (t) => t.round)];
const scale = 30 * Math.ceil(Math.max(...complete.map((t) => t.elapsedMs / 1000)) / 30);
const width = (ms: number) => (760 * ms) / (scale * 1000);
const fmt = (ms: number) => (ms / 1000).toFixed(2);
const x = 159;
const height = 125 + rounds.length * 105;
const colors = new Map([
  ["需求分析", "#6899d4"],
  ["实现", "#1761ad"],
  ["修复", "#7947be"],
  ["独立审查", "#008374"],
  ["独立验收", "#54b8a4"],
  ["单 Agent 首轮", "#c47923"],
  ["其他步骤", "#c7cdd6"],
]);
const out = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="1040" height="${height}" viewBox="0 0 1040 ${height}" role="img" aria-labelledby="title desc">
<title id="title">同一 Issue 的交付耗时，按模型会话职责拆分</title>
<desc id="desc">每组两条横向条形。同组按实际运行顺序，从上至下。灰色为检查、提交、网络及其他开销。各组精确数值见正文表格。</desc>
<rect width="1040" height="${height}" fill="#fff"/>
<g font-family="'Noto Sans CJK SC','PingFang SC',system-ui,sans-serif" font-size="15" fill="#243344">
<text x="18" y="28" font-size="19" font-weight="700">交付耗时（秒）</text>`,
];
let lx = 212;
for (const [label, color] of colors) {
  out.push(
    `<rect x="${lx}" y="16" width="12" height="12" rx="2" fill="${color}"/><text x="${lx + 20}" y="28">${label}</text>`,
  );
  lx += label.length * 15 + 42;
}
for (let mark = 0; mark <= scale; mark += 30) {
  const pos = x + width(mark * 1000);
  out.push(
    `<text x="${pos}" y="62" text-anchor="middle" fill="#46596c">${mark}</text><path d="M${pos} 74V${height - 36}" stroke="#dce3ec"/>`,
  );
}
for (const [i, [round, samples]] of rounds.entries()) {
  assert.match(round, /^pair[0-9]+$/);
  const y = 80 + 105 * i;
  const batch =
    samples[0]!.runner === "bounded-v5" ? "终版" : samples[0]!.sourceDigest ? "前版" : "探索";
  out.push(`<text x="18" y="${y + 25}" font-weight="600">${round.slice(-2)}</text>
    <text x="18" y="${y + 51}" fill="#46596c" font-size="13">${batch}</text>`);
  for (const [row, r] of samples.entries()) {
    const top = y + row * 36;
    const label = r.arm === "solo" ? "单 Agent" : "Ronde";
    const segments: [string, number][] =
      r.arm === "solo"
        ? Array.from({ length: r.sessions! }, (_, index) => [
            index ? "修复" : "单 Agent 首轮",
            r.checkpoints["agent" + (index + 1)]! -
              r.checkpoints[index ? "agent" + index : "issue"]!,
          ])
        : r.stages!.map((s) => [
            s.stage === "assess"
              ? "需求分析"
              : s.stage === "implement"
                ? s.repair
                  ? "修复"
                  : "实现"
                : s.stage === "review"
                  ? "独立审查"
                  : "独立验收",
            s.receiptMs,
          ]);
    const other = r.elapsedMs - segments.reduce((n, [, ms]) => n + ms, 0);
    assert.ok(other >= 0);
    segments.push(["其他步骤", other]);
    let offset = x;
    out.push(`<text x="${x - 14}" y="${top + 19}" text-anchor="end">${label}</text>`);
    for (const [name, ms] of segments) {
      assert.ok(Number.isFinite(ms) && ms >= 0);
      out.push(
        `<rect x="${offset.toFixed(3)}" y="${top}" width="${width(ms).toFixed(3)}" height="26" fill="${colors.get(name)}"><title>${name} ${fmt(ms)} 秒</title></rect>`,
      );
      offset += width(ms);
    }
    out.push(
      `<text x="${offset + 9}" y="${top + 19}" font-weight="600">${fmt(r.elapsedMs)}</text>`,
    );
  }
  if (i < rounds.length - 1) out.push(`<path d="M16 ${y + 84}H1020" stroke="#e9edf2"/>`);
}
out.push(
  `<text x="18" y="${height - 13}" fill="#46596c" font-size="14">同组按实际执行顺序排列。各色区段按职责汇总，灰色包含检查、提交、远端确认和进程开销。</text></g></svg>`,
);
console.log(out.join("\n"));
