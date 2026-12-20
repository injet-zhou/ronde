import { strict as assert } from "node:assert";
import { test } from "node:test";
import { metrics, type TrialSource, type Trial } from "../src/metrics.ts";
import { trialText } from "../src/presentation.ts";

function sample(number: number, trial: Trial): TrialSource {
  return {
    status: "done",
    revision: 1,
    issue: { number, title: "Item " + number },
    createdAt: "2026-12-15T09:04:00Z",
    mergedAt: "2026-12-15T09:27:30Z",
    tokens: 150,
    unknownUsage: 0,
    trial,
  };
}

test("only paired human times enter the savings rate, while incomplete token usage remains visible", () => {
  const report = metrics([
    sample(1, { humanMinutes: 5, baselineMinutes: 10, regression: "yes" }),
    sample(2, { humanMinutes: 40, baselineMinutes: 50, regression: "no" }),
    { ...sample(3, { humanMinutes: 100 }), unknownUsage: 2 },
    sample(4, { baselineMinutes: 120 }),
    { ...sample(5, { humanMinutes: 0, baselineMinutes: 90 }), status: "ready" },
  ]);
  assert.equal(report.merged, 4);
  assert.equal(report.paired, 2);
  assert.equal(report.observed, 2);
  assert.equal(report.savedMinutes, 15);
  assert.deepEqual(report.comparison, { humanMinutes: 45, baselineMinutes: 60, savedPercent: 25 });
  assert.deepEqual(report.usage, { tokens: null, knownTokens: 600, missingUsage: 2 });
  assert.equal(report.tasks[0]?.elapsedMinutes, 23.5);
  const display = trialText(report);
  assert.match(display, /25%/);
  assert.match(display, /人工 45 分钟.*对照 60 分钟/);
  assert.match(display, /600.*2 次未知/);
  assert.match(display, /150.*2 次未知/);
});

test("unpaired tasks, zero baselines and extra human effort have distinct meanings", () => {
  const empty = metrics([sample(1, { humanMinutes: 15 })]);
  assert.equal(empty.comparison, null);
  assert.equal(empty.savedMinutes, null);
  assert.deepEqual(empty.usage, { tokens: 150, knownTokens: 150, missingUsage: 0 });
  const zero = metrics([sample(2, { humanMinutes: 10, baselineMinutes: 0 })]);
  assert.deepEqual(zero.comparison, { humanMinutes: 10, baselineMinutes: 0, savedPercent: null });
  assert.equal(zero.savedMinutes, -10);
  assert.doesNotMatch(trialText(zero), /NaN|Infinity|%/);
  const more = metrics([sample(3, { humanMinutes: 15, baselineMinutes: 12 })]);
  assert.equal(more.comparison?.savedPercent, -25);
  assert.match(trialText(more), /多用 3 分钟.*25%/);
  assert.doesNotMatch(trialText(more), /-25%/);
});

test("per-task savings show the typical result and count only paired tasks even when one outlier dominates", () => {
  const report = metrics([
    sample(1, { humanMinutes: 3, baselineMinutes: 123, regression: "no" }),
    sample(2, { humanMinutes: 0, baselineMinutes: 0 }),
    sample(3, { humanMinutes: 12, baselineMinutes: 9, regression: "yes" }),
    sample(4, { humanMinutes: 9, baselineMinutes: 8 }),
    sample(5, { humanMinutes: 10, baselineMinutes: 8 }),
    sample(6, { baselineMinutes: 70, regression: "yes" }),
    { ...sample(7, { humanMinutes: 1, baselineMinutes: 55 }), status: "queued" },
  ]);
  assert.equal(report.savedMinutes, 114);
  assert.deepEqual(report.distribution, {
    faster: 1,
    unchanged: 1,
    slower: 3,
    medianSavedMinutes: -1,
  });
  assert.equal(report.regressions, 2);
  const text = trialText(report);
  assert.match(text, /节省 1 项.*持平 1 项.*多用 3 项/);
  assert.match(text, /中位数.*多用 1 分钟/);
  assert.equal(metrics([sample(1, {})]).distribution, null);
});

test("savings use actual fractional minutes before rounding percentages or computing an even sample median", () => {
  const report = metrics([
    sample(1, { humanMinutes: 0.004, baselineMinutes: 0.006 }),
    sample(2, { humanMinutes: 0.1, baselineMinutes: 0.3 }),
  ]);
  assert.deepEqual(report.comparison, {
    humanMinutes: 0.104,
    baselineMinutes: 0.306,
    savedPercent: 66.01,
  });
  assert.equal(report.tasks[0]!.savedMinutes, 0.002);
  assert.equal(report.tasks[1]!.savedMinutes, 0.2);
  assert.equal(report.savedMinutes, 0.202);
  assert.deepEqual(report.distribution, {
    faster: 2,
    unchanged: 0,
    slower: 0,
    medianSavedMinutes: 0.101,
  });
  const single = metrics([sample(1, { humanMinutes: 0.004, baselineMinutes: 0.006 })]);
  assert.equal(single.comparison?.savedPercent, 33.33);
});
