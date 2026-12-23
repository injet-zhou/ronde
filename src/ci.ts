import type { CiItem, Pull, Task } from "./model.ts";
import type { Problem } from "./errors.ts";

// A failed read has no verdict. Withhold prior CI success while retaining
// the independently verified local work for the next confirmed read.
export function unavailableChecks(t: Task, error: Problem) {
  delete t.ci;
  t.status = error.retryable ? "pending" : "incomplete";
  t.message = error.retryable
    ? "远端必需检查暂不可用，等待下轮同步 · " + error.message
    : error.message;
  return t.message;
}

// A protected check can take time to start. Include it in the evidence
// before the first result arrives, and ignore the provider's display order.
export function withExpectedChecks(items: readonly CiItem[], names: Iterable<string> = []) {
  const missing = new Set(names);
  for (const { name } of items) missing.delete(name);
  const checks = [...items];
  for (const name of missing)
    checks.push({
      name,
      bucket: "pending",
      state: "EXPECTED",
      link: null,
      description: "等待上报",
    });
  return checks.sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.state.localeCompare(b.state) ||
      (a.link ?? "").localeCompare(b.link ?? ""),
  );
}

// gh groups timeouts and requests for approval with failures. A repair
// needs an actual failing result, not an unfinished or blocked CI run.
export const ciPassed = (item: CiItem) => item.bucket === "pass" && item.state === "SUCCESS";
const activeStates = new Set([
  "EXPECTED",
  "REQUESTED",
  "QUEUED",
  "WAITING",
  "PENDING",
  "IN_PROGRESS",
]);
const unavailable = new Map([
  ["TIMED_OUT", "运行超时，请核对环境或重新运行"],
  ["ACTION_REQUIRED", "需人工处理，请查看检查详情"],
  ["CANCELLED", "检查已取消"],
  ["SKIPPED", "检查已跳过"],
  ["NEUTRAL", "没有明确的通过结论"],
  ["STALE", "检查已过期，请重新运行"],
  ["STARTUP_FAILURE", "检查未能启动，请核对配置"],
  ["ERROR", "检查服务报告错误，请核对运行记录"],
]);

export function ciTitle(items: readonly CiItem[]) {
  return "远端必需检查 · " + items.filter(ciPassed).length + " / " + items.length + " 通过";
}

export function ciUrl(link: string | null, pr?: Pull) {
  if (!link || !/^https?:\/\//i.test(link) || /[\x00-\x20\x7f-\x9f\\]/.test(link)) return;
  const url = URL.parse(link);
  if (!url || url.username || url.password) return;
  if (url.protocol === "https:") return url.href;
  // An HTTP installation explicitly selected by the operator may link back
  // to its own GitLab jobs. Reject arbitrary HTTP URLs in remote metadata.
  const root = pr && /^(http:\/\/[^?#]+\/-\/)merge_requests\/\d+$/.exec(pr.url)?.[1];
  if (
    root &&
    url.href === link &&
    link.startsWith(root) &&
    /^(?:jobs|pipelines)\/\d+$/.test(link.slice(root.length))
  )
    return link;
  return undefined;
}

// Descriptions are for local diagnosis. Only a change in the facts shown
// to the PR owner requires replacing the managed section.
export function sameCiEvidence(
  previous: readonly CiItem[] | undefined,
  latest: readonly CiItem[],
  pr?: Pull,
) {
  return (
    (previous?.length ?? 0) === latest.length &&
    latest.every((item, index) => {
      const prior = previous?.[index];
      return (
        prior &&
        item.name === prior.name &&
        item.state === prior.state &&
        ciUrl(item.link, pr) === ciUrl(prior.link, pr)
      );
    })
  );
}

// Polling may keep waiting, but only the gate can spend a repair or hand
// a PR to its owner after rechecking the remote issue, base and head.
export function ciVerdict(
  items: readonly CiItem[],
  pr?: Pull,
):
  | { status: "failed"; summary: string; failedNames: string[] }
  | { status: "pending" | "passed" | "incomplete"; summary: string } {
  const broken = items.filter((i) => i.bucket === "fail" && i.state === "FAILURE");
  if (broken.length)
    return {
      status: "failed",
      failedNames: broken.map((i) => i.name),
      summary: broken
        .map((i) => [i.name, i.state, i.description, ciUrl(i.link, pr)].filter(Boolean).join(" "))
        .join("\n"),
    };
  const gaps: string[] = [];
  const pending = new Set<string>();
  for (const item of items) {
    if (ciPassed(item)) continue;
    if (item.bucket === "pending" && activeStates.has(item.state)) pending.add(item.name);
    else
      gaps.push(
        item.name +
          " · " +
          (item.state || "状态为空") +
          " · " +
          (unavailable.get(item.state) ?? "无法确认检查结论，请核对运行记录"),
      );
  }
  if (gaps.length)
    return { status: "incomplete", summary: "远端必需检查未完成\n" + gaps.join("\n") };
  return pending.size
    ? { status: "pending", summary: "等待远端必需检查 " + [...pending].join(", ") }
    : { status: "passed", summary: "" };
}
