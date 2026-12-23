import { sealReport, mismatch } from "./evidence.ts";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { ask, sessionAgent } from "./agent.ts";
import type { Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { digest } from "./files.ts";
import { approvalReasons, approvalToken, checkedPatch } from "./rules.ts";
import { verifyRuleInvariants } from "./invariants.ts";
import { verifyIndex } from "./index-files.ts";
import { clean, diff, git, recordedCommit, validateCheckout } from "./git.ts";
import {
  binding,
  current,
  currentPolicy,
  reviewed,
  invalidate,
  type RuleProposal,
  type Task,
  failed,
} from "./model.ts";
import { maintenanceSchema, requirements } from "./protocol.ts";
import { committedFile, skill } from "./skills.ts";
import { Store } from "./store.ts";

export function protectedPaths(p: Project) {
  return [
    ...new Set([
      ...(p.verifySkill ? [dirname(p.verifySkill)] : []),
      ...(p.featureMap ? [p.featureMap] : []),
      ...p.verificationPaths,
    ]),
  ];
}
const covered = (paths: string[], file: string) =>
  paths.some((path) => path === file || file.startsWith(path + "/"));
const literal = (path: string) => ":(literal)" + path;
const pathsOf = (output: string) => output.split("\0").filter(Boolean);

const fingerprint = Effect.fn("rules.fingerprint")(function* (p: Project, t: Task, head: string) {
  const paths = protectedPaths(p);
  const behavior = yield* git(
    t.worktree,
    "diff",
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    t.base + "..." + head,
    "--",
    ".",
    ...paths.map((path) => ":(exclude,literal)" + path),
  );
  const rules = paths.length
    ? yield* git(t.worktree, "ls-tree", "-rz", head, "--", ...paths.map(literal))
    : "";
  return digest([t.version, behavior, rules]);
});

function changedRules(t: Task, from: string, to: string, paths: string[]) {
  return git(
    t.worktree,
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    from,
    to,
    "--",
    ...paths.map(literal),
  ).pipe(Effect.map(pathsOf));
}

// A rule introduced by this PR may have been reverted to the base. Its
// deletion is invisible in the final PR diff. Keep the last reviewed
// content as a second reference, excluding changes made upstream itself.
const previousRules = Effect.fn("rules.previous")(function* (t: Task, paths: string[]) {
  const previous = t.maintenance ?? t.priorRules;
  if (!previous || previous.candidate === t.head) return;
  const reviewed = "paths" in previous ? previous.paths : previous.changes.map((c) => c.path);
  const files = [...new Set(reviewed.filter((file) => covered(paths, file)))];
  if (!files.length) return;
  let reference = previous.candidate;
  if (previous.base !== t.base && (yield* changedRules(t, previous.base, t.base!, files)).length) {
    // Reconstruct the reviewed version with only upstream edits applied.
    // Skipping an entire file touched upstream could conceal a separate
    // deletion by this branch. merge-tree never updates the index or refs.
    // Conflicts (or older Git) fall back to comparing the last known rules.
    reference = yield* git(
      t.worktree,
      "merge-tree",
      "--write-tree",
      "--merge-base=" + previous.base,
      previous.candidate,
      t.base!,
    ).pipe(
      // Older Git lacks --merge-base; the explicit merge base is normally the
      // branches' common ancestor, so retry with its default merge-base.
      Effect.catch(() =>
        git(t.worktree, "merge-tree", "--write-tree", previous.candidate, t.base!),
      ),
      Effect.map((tree) =>
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ? tree : previous.candidate,
      ),
      Effect.catch(() => Effect.succeed(previous.candidate)),
    );
  }
  const changed = yield* changedRules(t, reference, t.head!, files);
  return changed.length ? { commit: previous.candidate, reference, files: changed } : undefined;
});

export const needsMaintenance = Effect.fn("rules.required")(function* (
  p: Project,
  t: Task,
  beforeChecks = false,
) {
  if (t.ruleRequest) return true;
  const paths = protectedPaths(p);
  const changed = pathsOf(yield* diff(t, "--no-renames", "--name-only", "-z"));
  const rulesChanged = changed.some((path) => covered(paths, path));
  if (
    !rulesChanged &&
    (beforeChecks || (!p.featureMap && !t.review?.features.length)) &&
    !(yield* previousRules(t, paths))
  )
    return false;
  if (t.maintenance?.key === (yield* fingerprint(p, t, t.head!))) return false;
  return true;
});

function ruleDiff(t: Task, paths: string[], from: string, candidate: string) {
  return git(
    t.worktree,
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "--no-color",
    "--unified=3",
    from,
    candidate,
    "--",
    ...paths.map(literal),
  );
}

type Comparison = { label: string; from: string; paths: string[] };
const evidencePatch = Effect.fn("rules.patch")(function* (
  t: Task,
  candidate: string,
  comparisons: Comparison[],
) {
  const sections = new Map<string, { label: string; from: string; stats: string }>();
  for (const { label, from, paths } of comparisons) {
    if (!paths.length || from === candidate) continue;
    const patch = yield* ruleDiff(t, paths, from, candidate);
    if (!patch || sections.has(patch)) continue;
    const stats = yield* git(
      t.worktree,
      "diff",
      "--numstat",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "-z",
      from,
      candidate,
      "--",
      ...paths.map(literal),
    );
    sections.set(patch, { label, from, stats });
  }
  const content =
    Array.from(sections, ([patch, { label, from }]) =>
      sections.size === 1 && label === "目标分支"
        ? patch
        : "# Ronde · " + label + " " + from + " → " + candidate + "\n" + patch,
    ).join("\n\n") + "\n";
  if (Buffer.byteLength(content) > 32 * 1024 * 1024)
    return yield* problem("规则补丁过大，请拆分改动后重试");
  return { content, sections };
});

const propose = Effect.fn("rules.propose")(function* (p: Project, t: Task) {
  const db = yield* Store;
  const paths = protectedPaths(p);
  if (!paths.length)
    return yield* problem("需要维护验证规则，请配置 verifySkill、featureMap 或 verificationPaths");
  const map = p.featureMap ? yield* committedFile(t.worktree, t.head!, p.featureMap) : undefined;
  const dir = t.ruleTree ?? join(p.trees, ".rules-" + t.issue.number + "-" + randomUUID());
  if (!t.ruleTree) {
    t.ruleTree = dir;
    yield* attempt(() => db.save(t, "准备独立的验证规则目录 · " + dir));
  }
  if (!existsSync(dir)) yield* git(p.root, "worktree", "add", "--detach", dir, t.head!);
  yield* validateCheckout(p, dir, "");
  if (!t.pending && (yield* git(dir, "status", "--porcelain", "--untracked-files=all")))
    return yield* problem("维护会话开始前已有未提交的改动，请核对 " + dir);
  if (!t.pending) yield* verifyIndex(dir);
  const before = yield* git(dir, "rev-parse", "HEAD");
  const restored =
    before !== t.head && t.pending && (yield* recordedCommit(dir, t.head!, t.pending.dir));
  if (before !== t.head && !restored) return yield* problem("维护目录的 HEAD 与任务不符 " + dir);
  const required = requirements(t.spec!);
  const previous = yield* previousRules(t, paths);
  const priorDiff = previous && (yield* ruleDiff(t, previous.files, previous.reference, t.head!));
  const agent = yield* sessionAgent(p, t, "maintain");
  const {
    result,
    dir: evidence,
    driver,
  } = yield* ask(
    p,
    t,
    agent,
    maintenanceSchema,
    "Apply maintain-verification-skill. You may ONLY edit the listed verification paths. " +
      "Reconcile affected features in this session. Perform the source and live checks yourself. " +
      "Leave publication to Ronde. Map clean or changed to summary and changes, and blocked to gaps. " +
      "Respect sandbox restrictions, including protected directories. If a necessary edit is denied, report the path in gaps. " +
      "Trace all verification changes in this branch, including pre-existing edits, to the supplied requirement IDs. " +
      "If previousRules is present, account for changes to those reviewed rules even when they disappear from the diff against the base. " +
      "Flag every potential relaxation. Do not commit. If no coverage change is needed, leave files unchanged. " +
      "A ruleRequest records a specific update requested by the Worker. Validate it against confirmed requirements. An empty implementation diff is expected for verification-only tasks. If the requested change cannot be made, explain the gap. " +
      "When ruleFeedback is present, the user rejected a prior proposal. Follow their reason and preserve existing assertions." +
      ` This session has a hard limit of ${agent.timeoutSeconds} seconds. Reserve time for cleanup and the final JSON report. ` +
      "Use focused live checks for the required coverage and re-run affected probes after edits. " +
      "Ronde runs the configured repository checks after applying rule changes. Avoid repeating the full suite here. " +
      "Keep assertions that expose product defects and describe those failures in summary. Report any missing required coverage in gaps.",
    {
      skill: yield* skill(t, "maintain-verification-skill"),
      spec: t.spec,
      requirements: required,
      verificationPaths: paths,
      featureMap: map,
      ruleRequest: t.ruleRequest,
      ruleFeedback: t.ruleFeedback,
      previousRules: previous && {
        commit: previous.commit,
        ...(previous.reference !== previous.commit ? { comparisonTree: previous.reference } : {}),
        files: previous.files,
        diff: priorDiff!.slice(0, 64000),
      },
      features: t.review?.features ?? [],
      diff: (yield* diff(t)).slice(0, 64000),
    },
    dir,
  );
  if (result.gaps.length) return yield* problem(result.gaps.join("\n"));
  if (
    (yield* git(dir, "rev-parse", "HEAD")) !== before ||
    (yield* git(dir, "branch", "--show-current"))
  )
    return yield* problem("维护会话不得自行提交");
  yield* verifyIndex(dir);
  const files = [
    ...pathsOf(yield* git(dir, "diff", "--name-only", "-z", "--no-renames", "HEAD", "--")),
    ...pathsOf(yield* git(dir, "ls-files", "--others", "--exclude-standard", "-z")),
  ];
  if (files.some((file) => !covered(paths, file)))
    return yield* problem("维护会话越界修改，已隔离在 " + dir);
  if (restored && files.length) return yield* problem("维护提交后另有未提交改动，请核对 " + dir);
  const ids = new Set(required.map((r) => r.id));
  for (const change of result.changes) {
    if (!covered(paths, change.path) || change.requirementIds.some((id) => !ids.has(id)))
      return yield* problem("规则变更无法追溯到已确认需求 " + change.path);
  }
  if (files.length) yield* git(dir, "add", "--all", "--", ".");
  const changes = pathsOf(
    yield* git(
      dir,
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
      t.base!,
      "--",
      ...paths.map(literal),
    ),
  );
  for (const path of changes) {
    if (!result.changes.some((c) => c.path === path))
      return yield* problem("缺少规则变更的需求依据 " + path);
  }
  if (files.length)
    yield* git(
      dir,
      "commit",
      "-m",
      "Maintain verification for #" + t.issue.number + " · v" + t.version,
      "-m",
      "Ronde-Run: " + basename(evidence),
    );
  const candidate = yield* git(dir, "rev-parse", "HEAD");
  const applied = pathsOf(
    yield* git(dir, "diff", "--name-only", "-z", "--no-renames", t.head!, candidate, "--"),
  );
  if (t.ruleRequest && !applied.length)
    return yield* problem("已请求维护验证规则，但没有形成规则变更，请核对维护记录 " + evidence);
  if (applied.some((file) => !covered(paths, file) || !result.changes.some((c) => c.path === file)))
    return yield* problem("候选提交包含未经追溯的改动，已隔离在 " + dir);
  // A rule reverted to the base can appear in the delta to HEAD only.
  const relative = previous
    ? yield* changedRules(t, previous.reference, candidate, previous.files)
    : [];
  for (const file of relative)
    if (!result.changes.some((c) => c.path === file))
      return yield* problem("缺少对上次已核对规则变更的需求依据 " + file);
  const touched = new Set([...changes, ...applied, ...relative]);
  const phantom = result.changes.find((c) => !touched.has(c.path));
  if (phantom)
    return yield* problem("维护报告声称修改了未变更的文件 " + phantom.path + " · " + evidence);
  const patch = join(evidence, "verification.patch");
  const comparisons: Comparison[] = [{ label: "目标分支", from: t.base!, paths }];
  if (applied.length) comparisons.push({ label: "本轮维护前", from: t.head!, paths });
  if (previous && relative.length)
    comparisons.push({
      label: previous.reference === previous.commit ? "上次核对" : "上次核对及上游更新",
      from: previous.reference,
      paths: relative,
    });
  const { content, sections } = yield* evidencePatch(t, candidate, comparisons);
  yield* attempt(() => writeFileSync(patch, content, { mode: 0o600 }));
  const proposal: RuleProposal = {
    ...binding(t),
    afterReview: reviewed(t),
    ...result,
    candidate,
    dir: evidence,
    evidence: yield* sealReport(evidence, driver, "verification.patch"),
    patch,
    key: yield* fingerprint(p, t, candidate),
  };
  const invariants = yield* verifyRuleInvariants(p, t.base!, candidate, paths, t.worktree);
  if (invariants.newAssertionsUnfalsified.length) {
    // A new test that also passes on the base implementation proves nothing
    // about the change. Bounce it straight back to the Worker for stronger
    // assertions instead of turning a weak test into a human approval item.
    const note =
      "新增/修改的测试在旧基线实现上未复现失败，请补强断言使其能证伪本次改动: " +
      invariants.newAssertionsUnfalsified.join("、");
    t.ruleFeedback = { reason: note, summary: result.summary, changes: result.changes };
    delete t.proposal;
    delete t.ruleTree;
    yield* removeCandidate(p, dir, candidate);
    t.repairs += 1;
    if (t.repairs >= p.maxRepairs) {
      failed(p, t, { stage: "maintain", summary: note });
      yield* attempt(() => db.save(t, t.message + " · " + note));
      return;
    }
    t.phase = "maintain";
    yield* attempt(() => db.save(t, "新断言未反证失败，已自动打回 Worker 补强测试 · " + evidence));
    return;
  }
  const reasons = approvalReasons(proposal, sections, invariants);
  if (invariants.environmentMissing.length) {
    reasons.push(
      "临时验证目录缺少依赖，未能自动复核旧断言: " + invariants.environmentMissing.join("；"),
    );
  }
  if (reasons.length) {
    proposal.approvalReasons = reasons;
    const token = approvalToken(t, proposal, content);
    proposal.approval = token;
    if (p.ruleApprovalMode === "evidence") {
      // Explicitly tag evidence-mode approval so report.ts renders a prominent
      // pre-merge warning banner in the PR/MR body with every approvalReason.
      proposal.approvalMode = "evidence";
      proposal.approvedAt = new Date().toISOString();
    } else {
      proposal.approvalMode = "gate";
      t.status = "decision";
      t.message =
        "既有断言在 HEAD 实现上失败、新测试未反证失败或无法自动核对\n" +
        reasons.join("\n") +
        "\n核对补丁 " +
        patch +
        "\nronde approve " +
        t.issue.number +
        " " +
        token +
        "\nronde reject " +
        t.issue.number +
        " " +
        token +
        " --reason '需要保留的断言'";
    }
  }
  t.proposal = proposal;
  yield* attempt(() => db.save(t, "验证规则已核对 · " + patch));
});

export const maintain = Effect.fn("maintain")(function* (p: Project, t: Task) {
  const db = yield* Store;
  if (!t.proposal) {
    yield* propose(p, t);
    if (!t.proposal) return;
  }
  const proposal = t.proposal!;
  if (!current(t, proposal)) return yield* problem("验证规则候选版本已失效");
  if (proposal.approval && !proposal.approvedAt) {
    if (t.status !== "decision") return yield* problem("验证规则尚未获得确认");
    return;
  }
  const invalid = yield* Effect.promise(() => mismatch(proposal));
  if (invalid) return yield* problem("规则核对记录已变更，无法应用 " + invalid);
  // Older proposals lack placement metadata. Resolve it while the original
  // review is still attached, before a rule update invalidates that review.
  proposal.afterReview ??= reviewed(t);
  const dir = t.ruleTree!;
  if (proposal.candidate !== t.head) {
    const checkedHead = yield* clean(t);
    if (checkedHead !== t.head && checkedHead !== proposal.candidate)
      return yield* problem("应用规则前 HEAD 已变化");
    yield* attempt(p.assertConfig);
    yield* git(t.worktree, "merge", "--ff-only", proposal.candidate);
    t.head = yield* clean(t, proposal.candidate);
    invalidate(t);
  }
  t.maintenance = proposal;
  delete t.priorRules;
  delete t.ruleFeedback;
  delete t.ruleRequest;
  delete t.proposal;
  delete t.ruleTree;
  t.phase = reviewed(t) ? "verify" : "check";
  yield* attempt(() => db.save(t, "完成验证规则维护"));
  yield* removeCandidate(p, dir, proposal.candidate);
});

export const removeCandidate = Effect.fn("rules.cleanup")(function* (
  p: Project,
  dir: string,
  candidate: string,
) {
  if (!existsSync(dir)) return;
  const head = yield* git(dir, "rev-parse", "HEAD");
  const branch = yield* git(dir, "branch", "--show-current");
  if (head !== candidate || branch) return;
  if (yield* git(dir, "status", "--porcelain", "--ignored", "--untracked-files=normal")) return;
  if (!(yield* Effect.isSuccess(verifyIndex(dir)))) return;
  yield* git(p.root, "worktree", "remove", dir);
});

export const decideRules = Effect.fn("rules.decide")(function* (
  p: Project,
  n: number,
  token: string,
  reason?: string,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  const t = yield* attempt(() => db.get(n, revision));
  const proposal = t?.proposal;
  if (
    !t ||
    (t.status !== "decision" && !(reason && t.status === "incomplete")) ||
    !proposal?.approval ||
    proposal.approval !== token ||
    !current(t, proposal)
  )
    return yield* problem("没有对应的待确认补丁，或审批标识不匹配");
  if (!currentPolicy(p, t))
    return yield* problem("验证配置或标签已变化，请先执行 ronde sync 并重新核对规则");
  if (reason) {
    const dir = t.ruleTree!;
    t.ruleFeedback = { reason, summary: proposal.summary, changes: proposal.changes };
    delete t.proposal;
    delete t.ruleTree;
    t.status = "queued";
    t.message = "";
    yield* attempt(() =>
      db.saveAction(t, "已驳回验证规则 " + token + " · " + reason + " · " + dir, addedMinutes),
    );
    return yield* removeCandidate(p, dir, proposal.candidate);
  }
  yield* attempt(() => checkedPatch(t, proposal));
  const invalid = yield* Effect.promise(() => mismatch(proposal));
  if (invalid) return yield* problem("无法核对规则维护记录，请检查后驳回重做 · " + invalid);
  yield* attempt(p.assertConfig);
  proposal.approvedAt = new Date().toISOString();
  t.status = "queued";
  t.message = "";
  yield* attempt(() => db.saveAction(t, "已确认验证规则 " + token, addedMinutes));
});
