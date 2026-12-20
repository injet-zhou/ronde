import { load, locate } from "../../src/config.ts";
import { metrics, type TrialSource, type Trial } from "../../src/metrics.ts";
import { writeReport } from "../../src/reader.ts";

// Rendering fixture only. All entries are synthetic and separated from
// the demo's SQLite history.
export function trialFixture(root: string) {
  const samples: [string, Trial][] = [
    ["未读超过 99 时显示 99+", { humanMinutes: 4, baselineMinutes: 25, regression: "no" }],
    [
      "合并归档和取消归档的快捷键",
      { humanMinutes: 18, baselineMinutes: 10, regression: "yes", note: "  Safari 下重复触发  " },
    ],
    ["修正时区切换后的日期分组", { humanMinutes: 2, baselineMinutes: 12, regression: "no" }],
    ["设置页保留高级选项", { humanMinutes: 6, baselineMinutes: 6, regression: "unknown" }],
    ["导出收件箱筛选结果", { humanMinutes: 4.5, regression: "no" }],
    ["从搜索恢复草稿", { baselineMinutes: 15 }],
  ];
  const tasks: TrialSource[] = samples.map(([title, trial], i) => ({
    status: "done",
    revision: i + 10,
    issue: { number: i + 21, title },
    createdAt: "2026-12-16T14:00:00Z",
    mergedAt: "2026-12-16T14:" + (11 + i * 6) + ":30Z",
    tokens: 26590 + i * 1632,
    unknownUsage: i === 5 ? 2 : 0,
    trial,
    ...(i === 5 ? { mergeWarning: "合入前 PR 提交变化，请核对验收结果。" } : {}),
  }));
  return writeReport(
    load(locate(root)),
    [],
    metrics(tasks),
    { failedSince: null, lastSuccessAt: "2026-12-16T15:00:00Z" },
    true,
  );
}
