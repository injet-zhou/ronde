import { ciUrl } from "./ci.ts";
import { stripVTControlCharacters } from "node:util";
import { problem } from "./errors.ts";
import { verificationSkipText, type Task } from "./model.ts";
import { requirements } from "./protocol.ts";

// Only the managed block is serialized. Raw execution logs stay on the user's machine.
function excerpt(value: string, limit: number) {
  const text = stripVTControlCharacters(value)
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[\w]{16,}|gl(?:pat|ptt|dt|rt|cbt)-[\w-]{8,}|sk-[A-Za-z0-9_-]{20,})/g,
      "[redacted]",
    )
    .replace(/\bBearer\s+\S+|\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/gi, "[redacted]")
    .replace(
      /(?:password|secret|token|api[_-]?key|authorization)["']?\s*[=:]\s*(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;]+)/gi,
      "[redacted]",
    )
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/([\\\x60*_[\]~|])/g, "\\$1");
  return text.length > limit ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
}

function renderBlock(t: Task, ready: boolean, start: string, end: string, width: number) {
  const line = (value: string, limit = width) => excerpt(value, limit);
  const spec = t.spec;
  const header = [
    start,
    "Closes #" + t.issue.number,
    "",
    "### Ronde · " + (ready ? "待人工合并" : "验证中"),
    "任务 v" +
      t.version +
      " · 基线 \x60" +
      (t.base ?? "—") +
      "\x60 · HEAD \x60" +
      (t.head ?? "—") +
      "\x60",
  ];
  if (width < 400)
    header.push(
      "",
      "> 以下为节选。本地执行 \x60ronde show " + t.issue.number + "\x60 可查看完整记录。",
    );
  if (spec) {
    header.push("", line(spec.goal), "", "- 范围 · " + line(spec.scope.join("、")));
    if (spec.nonGoals.length) header.push("- 范围外 · " + line(spec.nonGoals.join("、")));
    if (spec.dependencies.length)
      header.push("- 前置任务 · " + spec.dependencies.map((n) => "#" + n).join("、"));
    if (spec.choice) header.push("- 已选方向 · " + line(spec.choice.label));
  }
  if (t.checks) {
    header.push(
      "",
      "#### 仓库检查",
      ...t.checks.items.map((c) => "- " + line(c.name) + " · " + c.status),
    );
  }
  if (ready && spec && t.review && t.verification) {
    if (t.ci?.items.length) header.push("", "#### 远端必需检查");
    for (const ci of t.ci?.items ?? []) {
      const url = line(ciUrl(ci.link, t.pull) ?? "");
      header.push("- " + line(ci.name) + " · " + line(ci.state) + (url ? " " + url : ""));
    }
    header.push("", "#### 独立审查", line(t.review.summary));
    for (const probe of t.review.probes)
      header.push(
        "- " +
          line(probe.steps) +
          " · 预期 " +
          line(probe.expected) +
          " · 实际 " +
          line(probe.actual),
      );
    const verification = t.verification;
    const skipped = verification.status === "skipped";
    const risks = [...t.review.risks, ...(skipped ? [] : verification.risks)];
    for (const risk of risks) header.push("- 未证实风险 · " + line(risk));
    if (t.maintenance) {
      header.push("", "#### 验证规则", line(t.maintenance.summary));
      for (const c of t.maintenance.changes)
        header.push(
          "- " +
            line(c.path) +
            " · " +
            line(c.requirementIds.join(", ")) +
            " · " +
            line(c.description),
        );
      if (t.maintenance.approvalReasons?.length || t.maintenance.falsificationWarning) {
        header.push(
          "",
          "> **⚠️ 需合并前人工确认的验证规则变更**" +
            (t.maintenance.approvalMode === "evidence"
              ? "（`ruleApprovalMode: evidence`，未在流水线中段中断）"
              : ""),
        );
        for (const reason of t.maintenance.approvalReasons ?? []) {
          header.push("> - " + line(reason));
        }
        if (
          t.maintenance.falsificationWarning &&
          !t.maintenance.approvalReasons?.includes(t.maintenance.falsificationWarning)
        ) {
          header.push("> - " + line(t.maintenance.falsificationWarning));
        }
      }
      if (t.maintenance.approvedAt && t.maintenance.approvalMode !== "evidence")
        header.push("- 人工确认于 " + t.maintenance.approvedAt);
    }
    if (skipped) return [...header, "", "#### 独立验收", verificationSkipText, end].join("\n");
    header.push("", "#### 验收证据");
    const evidence = new Map(verification.items.map((i) => [i.id, i]));
    for (const r of requirements(spec)) {
      const item = evidence.get(r.id);
      if (!item) throw problem("验收证据缺少 " + r.id);
      header.push(
        "- **" + r.id + "** · " + line(r.criterion),
        "  - 方法 · " + line(item.method),
        "  - 观察 · " + line(item.observed),
        "  - 证据 · " + line(item.evidence, width * 2),
      );
    }
  }
  return [...header, end].join("\n");
}

export const claimsReadiness = (body: string) => /^### Ronde · 待人工合并\s*$/m.test(body);

function managed(number: number, existing: string) {
  const start = "<!-- ronde:issue-" + number + " -->";
  const end = "<!-- /ronde -->";
  const a = existing.indexOf(start),
    b = existing.indexOf(end);
  if (
    a < 0 !== b < 0 ||
    (a >= 0 &&
      (b < a ||
        existing.indexOf(start, a + start.length) >= 0 ||
        existing.indexOf(end, b + end.length) >= 0))
  )
    return undefined;
  if (a < 0 && existing.includes("### Ronde · ")) return undefined;
  const block = a < 0 ? "" : existing.slice(a, b + end.length).replaceAll("\r\n", "\n");
  return { a, b, start, end, block };
}

// Owners can annotate their PR on either side, and hosts can normalize
// line endings. The evidence inside the managed block must survive intact.
export function sameEvidence(number: number, expected: string | undefined, actual: string) {
  const block = expected && managed(number, expected)?.block;
  return !!block && block === managed(number, actual)?.block;
}

// Merge an edit made during the last status checks only when our previously
// observed section is unchanged. Never guess about conflicting marker edits.
export function retainNotes(number: number, previous: string, requested: string, latest: string) {
  if (previous === latest) return requested;
  const now = managed(number, latest);
  const next = managed(number, requested);
  if (!now || !next?.block || !sameEvidence(number, previous, latest))
    throw problem("更新期间合并请求的证据区发生冲突，请核对正文后重试");
  const merged = latest.slice(0, now.a) + next.block + latest.slice(now.b + now.end.length);
  if (merged.length > 65000) throw problem("合并请求新增备注后超出长度限制，请核对后重试");
  return merged;
}

export function pullBody(t: Task, existing = "", ready = false) {
  const section = managed(t.issue.number, existing);
  if (!section) throw problem("合并请求说明的 Ronde 标记异常，请人工核对");
  const { a, b, start, end } = section;
  const before = a < 0 ? (existing ? existing + "\n\n" : "") : existing.slice(0, a);
  const after = b < 0 ? "" : existing.slice(b + end.length);
  // A large checklist must not silently drop a criterion or overwrite a
  // maintainer's prose. Shorten each excerpt with the same budget.
  const budget = 65000 - before.length - after.length;
  for (const width of [400, 180, 100, 72, 48, 32, 18]) {
    const block = renderBlock(t, ready, start, end, width);
    if (block.length <= budget) return before + block + after;
  }
  throw problem(
    "合并请求正文无法容纳全部证据，请检查标记外的内容或拆分需求。完整证据见 ronde show " +
      t.issue.number,
  );
}
