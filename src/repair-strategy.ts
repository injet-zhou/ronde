// Distinct failures have independent progress. Only dispatches from the
// current brief, in chronological order, belong in this decision.
export type Attempt = {
  signature: string;
  input: string;
  decision: { action: string };
};
export function repairStrategy(
  history: readonly Attempt[],
  current: Pick<Attempt, "signature" | "input">,
  adaptive: boolean,
) {
  const same = history.filter((previous) => previous.signature === current.signature);
  if (!same.length) return { action: "repair" } as const;
  if (!adaptive)
    return { action: "handoff", reason: "同一反例未通过，需提供新的修复假设" } as const;
  if (same.some((previous) => previous.decision.action === "split"))
    return { action: "handoff", reason: "缩小复现范围和拆分修复后反例仍在，请人工核对" } as const;
  const alternating =
    history.at(-2)?.signature === current.signature &&
    history.at(-1)?.signature !== current.signature;
  const split = alternating || same.length >= 2;
  return {
    action: split ? "split" : "focus",
    judgment: alternating
      ? "两个反例交替出现"
      : same.at(-1)!.input === current.input
        ? "输入未实质变化"
        : "相同反例仍然失败",
    expected: split ? "拆分修复，分别覆盖历史反例" : "缩小复现范围，验证不同的修复假设",
  } as const;
}
