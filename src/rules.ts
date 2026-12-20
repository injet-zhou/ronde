import { lstatSync } from "node:fs";
import { problem } from "./errors.ts";
import { digest, readText } from "./files.ts";
import { binding, current, type RuleProposal, type Task } from "./model.ts";

// An insertion can disable old checks without removing a single line. Inspect
// added statements and the unchanged context that follows them. These signals
// supplement the maintainer's judgment, which can also require approval.
function inspect(content: string, stats: string) {
  const reasons = new Set<string>();
  let removed = 0;
  for (const row of stats.split("\0").filter(Boolean)) {
    const deleted = row.split("\t")[1];
    if (!/^\d+$/.test(deleted ?? "")) reasons.add("涉及二进制规则文件或无法逐行核对的改动");
    else removed += Number(deleted);
  }
  if (removed > 0) reasons.add("补丁将删除或替换 " + removed + " 行既有内容");
  const skip =
    /\.(?:only|todo|fixme)\b|@Disabled\b|\b(?:xfail|xtest|xit|xdescribe|skip(?:if|unless|ped)?|disable|ignore)\b|\bpending\s*\(|跳过|忽略|不再检查/i;
  const relax =
    /放宽|(?:断言|检查|验收|验证).{0,10}(?:可选|非必需)|失败.{0,6}(?:通过|不阻塞)|\b(?:assertions?|checks?|tests?|rules?|verification)\b.{0,18}\boptional\b|\b(?:no longer required|allow[_-]?failure|continue-on-error)\b|\|\|\s*true\b/i;
  const terminate =
    /^\s*(?:(?:process|Bun|Deno|sys|os|System)\s*\.\s*(?:_?exit|abort)\s*\(|raise\s+SystemExit\b|exec\s+|quit\s*\()/i;
  const control =
    /^\s*(?:(?:if|unless|else|elif|return|continue|break|try|catch|except|pass|exit|throw|while|for)\b|#\s*(?:if|pragma)|\/\*|<!--|"""|'''|@)/;
  let inside = false;
  let possibleGuard = false;
  for (const line of content.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inside = false;
      possibleGuard = false;
    }
    if (!inside && line.startsWith("deleted file mode "))
      reasons.add("删除了验证文件，空文件也可能决定检查是否运行");
    if (!inside && line === "GIT binary patch")
      reasons.add("涉及二进制规则文件或无法逐行核对的改动");
    if (!inside && line.startsWith("old mode "))
      reasons.add("文件模式有变化，可能影响规则的执行权限");
    if (line.startsWith("@@ ")) {
      inside = true;
      possibleGuard = false;
      continue;
    }
    if (!inside) continue;
    if (line.startsWith("+")) {
      const value = line.slice(1);
      if (skip.test(value)) reasons.add("新增内容可能跳过已有检查");
      if (relax.test(value)) reasons.add("新增内容可能放宽验收条件");
      if (terminate.test(value)) reasons.add("新增语句可能提前结束验证进程");
      if (control.test(value)) possibleGuard = true;
    } else if (possibleGuard && line.startsWith(" ") && line.trim()) {
      reasons.add("既有规则前插入了控制语句、条件或注释");
    }
  }
  return reasons;
}

export function approvalReasons(
  proposal: RuleProposal,
  sections: ReadonlyMap<string, { label: string; stats: string }>,
) {
  const reasons: string[] = [];
  if (proposal.changes.some((c) => c.relaxes)) reasons.push("维护会话提示可能放宽原有断言");
  for (const [patch, section] of sections) {
    const prefix = sections.size > 1 ? "对照" + section.label + " · " : "";
    for (const reason of inspect(patch, section.stats)) reasons.push(prefix + reason);
  }
  return reasons;
}

export function approvalToken(t: Task, proposal: RuleProposal, patch: string) {
  // Two checks can propose identical bytes at the same commit. Approval
  // belongs to the reviewed proposal and policy, including after rejection.
  return digest([binding(t), t.policy, proposal.dir, proposal.candidate, proposal.changes, patch]);
}

export function checkedPatch(t: Task, proposal: RuleProposal) {
  if (!proposal.approval || !current(t, proposal)) throw problem("验证规则候选版本已失效");
  if (!lstatSync(proposal.patch).isFile()) throw problem("待审补丁不是常规文件");
  const patch = readText(proposal.patch, 32 * 1024 * 1024);
  if (approvalToken(t, proposal, patch) !== proposal.approval) throw problem("待审补丁已被修改");
  return patch;
}
