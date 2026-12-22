import { Effect, Schema as S } from "effect";
import { attempt, problem } from "./errors.ts";
import type { Task } from "./model.ts";
import { Store } from "./store.ts";

export type Trial = {
  humanMinutes?: number;
  baselineMinutes?: number;
  regression?: "unknown" | "yes" | "no";
  note?: string;
};

export function minutes(input: string) {
  const value = Number(input);
  if (
    !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input.trim()) ||
    !Number.isSafeInteger(Math.round(value * 100))
  )
    throw problem("分钟数须为非负十进制数");
  return value;
}

export const record = Effect.fn("record")(function* (
  n: number,
  options: {
    revision?: string;
    minutes?: string;
    baseline?: string;
    regression?: string;
    note?: string;
  },
  addedMinutes?: number,
) {
  const db = yield* Store;
  yield* attempt(() => {
    const t = db.get(n, options.revision);
    if (!t) throw problem("没有对应任务");
    if (
      [addedMinutes, options.minutes, options.baseline, options.regression, options.note].every(
        (v) => v === undefined,
      )
    )
      throw problem("请至少记录一项指标");
    const trial: Trial = { ...t.trial };
    if (options.minutes === "unknown") delete trial.humanMinutes;
    else if (options.minutes !== undefined) trial.humanMinutes = minutes(options.minutes);
    if (options.baseline === "unknown") delete trial.baselineMinutes;
    else if (options.baseline !== undefined) trial.baselineMinutes = minutes(options.baseline);
    if (options.regression !== undefined) {
      if (t.status !== "done") throw problem("请在确认合并后记录回归情况");
      trial.regression = S.decodeUnknownSync(S.Literals(["yes", "no", "unknown"]))(
        options.regression,
      );
    }
    if (options.note !== undefined) trial.note = options.note;
    t.trial = trial;
    db.saveAction(t, "更新试运行记录", addedMinutes, false);
  });
});

const round = (n: number) => Math.round(n * 100) / 100;
// Keep the supplied minute precision for paired comparisons. Rounding the
// two totals independently can turn small savings into a 100% improvement.
const decimal = (n: number) => Number(n.toPrecision(15));
function sumMinutes(values: number[]) {
  let total = 0,
    correction = 0;
  for (const value of values) {
    const delta = value - correction;
    const next = total + delta;
    correction = next - total - delta;
    total = next;
  }
  return decimal(total);
}

function distribution(deltas: number[]) {
  if (!deltas.length) return null;
  const sorted = deltas.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 ? sorted[middle]! : decimal((sorted[middle - 1]! + sorted[middle]!) / 2);
  return {
    faster: deltas.filter((d) => d > 0).length,
    unchanged: deltas.filter((d) => d === 0).length,
    slower: deltas.filter((d) => d < 0).length,
    medianSavedMinutes: median,
  };
}

export type TrialSource = Pick<
  Task,
  | "revision"
  | "status"
  | "tokens"
  | "unknownUsage"
  | "trial"
  | "createdAt"
  | "mergedAt"
  | "mergeWarning"
> & {
  issue: Pick<Task["issue"], "number" | "title">;
  pull?: Pick<NonNullable<Task["pull"]>, "url">;
};
export function metrics(all: TrialSource[]) {
  const tasks = all
    .filter((t) => t.status === "done")
    .map((t) => {
      const trial = t.trial ?? {};
      const elapsed = Date.parse(t.mergedAt!) - Date.parse(t.createdAt);
      const paired = trial.humanMinutes !== undefined && trial.baselineMinutes !== undefined;
      return {
        number: t.issue.number,
        revision: t.revision,
        title: t.issue.title,
        url: t.pull?.url,
        mergedAt: t.mergedAt,
        mergeWarning: t.mergeWarning ?? null,
        elapsedMinutes: Number.isFinite(elapsed) && elapsed >= 0 ? round(elapsed / 60000) : null,
        humanMinutes: trial.humanMinutes ?? null,
        baselineMinutes: trial.baselineMinutes ?? null,
        savedMinutes: paired ? decimal(trial.baselineMinutes! - trial.humanMinutes!) : null,
        tokens: t.unknownUsage ? null : t.tokens,
        knownTokens: t.tokens,
        missingUsage: t.unknownUsage,
        regression: trial.regression ?? "unknown",
        note: trial.note ?? "",
      };
    });
  const paired = tasks.filter((t) => t.savedMinutes !== null);
  const human = sumMinutes(paired.map((t) => t.humanMinutes!));
  const baseline = sumMinutes(paired.map((t) => t.baselineMinutes!));
  const deltas = paired.map((t) => t.savedMinutes!);
  const saved = sumMinutes(deltas);
  const rate = baseline > 0 ? round((100 * saved) / baseline) : NaN;
  const knownTokens = tasks.reduce((n, t) => n + t.knownTokens, 0);
  const missingUsage = tasks.reduce((n, t) => n + t.missingUsage, 0);
  return {
    merged: tasks.length,
    paired: paired.length,
    distribution: distribution(deltas),
    savedMinutes: paired.length ? saved : null,
    comparison: paired.length
      ? {
          humanMinutes: human,
          baselineMinutes: baseline,
          savedPercent: Number.isFinite(rate) ? rate : null,
        }
      : null,
    usage: { tokens: missingUsage ? null : knownTokens, knownTokens, missingUsage },
    observed: tasks.filter((t) => t.regression !== "unknown").length,
    regressions: tasks.filter((t) => t.regression === "yes").length,
    tasks,
  };
}
