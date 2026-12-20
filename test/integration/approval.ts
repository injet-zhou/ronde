import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../../src/model.ts";
import type { lab } from "../fixture.ts";

export const rejection = "Keep the original Home target and verify its exact href.";
export const originalRule = "F1. Preserve the Home link target.";
export const revisedRule = "F1. Preserve the Home link target of /.";
export const colorRule = "F1. Check selected #185d58 link color.";

// Act as a repository owner through only the public CLI. Neither candidate
// may reach the task branch or remote before the matching approval.
export async function confirmAssertions(
  f: ReturnType<typeof lab>,
  cli: (command: string, ...args: string[]) => Promise<Task>,
  calls: string[],
  pr: { body: string; draft: boolean; number: number },
) {
  const first = await cli("run", "--report");
  const pending = (task: Task) => {
    assert.equal(task.status, "decision", task.message);
    assert.equal(task.phase, "maintain");
    assert.equal(task.head, first.head);
    assert.equal(task.pull?.number, pr.number);
    assert.equal(pr.draft, true);
    assert.ok(!task.verification);
    assert.equal(task.repairs, 0);
    assert.equal(f.git("--git-dir", f.remote, "rev-parse", task.branch), first.head);
    assert.equal(f.git("show", task.branch + ":FEATURE_MAP.md"), originalRule);
    assert.equal(
      f.git("--git-dir", f.remote, "show", task.branch + ":FEATURE_MAP.md"),
      originalRule,
    );
    const candidate = task.proposal!;
    assert.ok(candidate.approval);
    assert.ok(!candidate.changes[0]!.relaxes);
    assert.ok(candidate.approvalReasons!.some((r) => r.includes("删除或替换")));
    const report = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
    assert.ok(report.includes("ronde approve 7 " + candidate.approval));
    assert.ok(report.includes("ronde reject 7 " + candidate.approval));
    return candidate.approval;
  };
  const a = pending(first);
  assert.equal(f.git("show", first.proposal!.candidate + ":FEATURE_MAP.md"), colorRule);
  const attempts = calls.length;
  assert.equal((await cli("run")).proposal?.approval, a);
  assert.equal(calls.length, attempts);
  pr.body = "Review assignment\n" + pr.body + "\nShip checklist";
  const rejected = await cli("reject", "7", a, "--reason", rejection);
  assert.equal(rejected.ruleFeedback?.reason, rejection);
  const second = await cli("run", "--report");
  const b = pending(second);
  assert.notEqual(first.proposal!.dir, second.proposal!.dir);
  assert.notEqual(a, b);
  assert.equal(
    f.git("show", second.proposal!.candidate + ":FEATURE_MAP.md"),
    revisedRule + "\n" + colorRule,
  );
  await assert.rejects(cli("approve", "7", a), /审批标识不匹配/);
  assert.equal((await cli("status")).proposal?.approval, b);
  const confirmed = await cli("approve", "7", b);
  assert.ok(confirmed.proposal?.approvedAt);
  assert.equal(confirmed.status, "queued");
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", first.branch), first.head);
  return { first, second };
}

export function checkApproval(
  f: ReturnType<typeof lab>,
  merged: Task,
  decisions: Awaited<ReturnType<typeof confirmAssertions>>,
) {
  const { first, second } = decisions;
  assert.equal(merged.maintenance?.approval, second.proposal!.approval);
  assert.ok(merged.maintenance?.approvedAt);
  assert.equal(merged.head, second.proposal!.candidate);
  assert.equal(merged.checks?.head, merged.head);
  assert.notEqual(merged.checks?.items[0]!.dir, first.checks?.items[0]!.dir);
  assert.notEqual(merged.review?.dir, first.review?.dir);
  assert.equal(
    f.git("--git-dir", f.remote, "show", "main:FEATURE_MAP.md"),
    revisedRule + "\n" + colorRule,
  );
  assert.equal(f.git("rev-list", "--count", merged.base + ".." + merged.head), "2");
  assert.match(
    merged.pull!.body,
    /^Review assignment[\s\S]*人工确认于[\s\S]*验收证据[\s\S]*Ship checklist$/,
  );
  assert.doesNotMatch(merged.pull!.body, /Keep the original Home/);
}
