import { Effect, Schema as S } from "effect";
import type { Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { gitlabProject, list, request } from "./gitlab-api.ts";
import { gitlabInstance } from "./hosting.ts";
import { issueNumber, type Pull, type Task } from "./model.ts";
import { retainNotes, sameEvidence } from "./report.ts";

export const sha = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i));
export const mrSchema = S.Struct({
  iid: issueNumber,
  title: S.String,
  description: S.NullOr(S.String),
  state: S.Literals(["opened", "closed", "merged"]),
  source_branch: S.String,
  target_branch: S.String,
  source_project_id: S.NullOr(issueNumber),
  target_project_id: issueNumber,
  sha,
  draft: S.optionalKey(S.Boolean),
  work_in_progress: S.optionalKey(S.Boolean),
  merged_at: S.optionalKey(S.NullOr(S.String)),
});
type RemoteMR = typeof mrSchema.Type;
const draftPrefix = /^(?:\[(?:draft|wip)\]|\((?:draft|wip)\)|(?:draft|wip):)\s*/i;
const path = "/merge_requests";

export function asPull(
  p: Project,
  id: number,
  mr: RemoteMR,
  expected: { issue: number; branch: string; number?: number },
): Pull {
  if (
    mr.target_project_id !== id ||
    mr.source_project_id !== id ||
    mr.source_branch !== expected.branch
  )
    throw problem("GitLab MR 的项目或来源分支与任务不符");
  if (expected.number !== undefined && expected.number !== mr.iid)
    throw problem("GitLab 返回的 MR 编号与原 MR 不符");
  const body = mr.description ?? "";
  if (!expected.number && !body.includes("<!-- ronde:issue-" + expected.issue + " -->"))
    throw problem("该分支已有非 Ronde 管理的 MR !" + mr.iid + "，请人工核对");
  const draft = mr.draft ?? mr.work_in_progress;
  if (draft === undefined) throw problem("无法确认 GitLab MR 草稿状态");
  if (
    (mr.state === "merged") !== !!mr.merged_at ||
    (mr.merged_at && !Number.isFinite(Date.parse(mr.merged_at)))
  )
    throw problem("无法确认 GitLab MR 合并时间");
  return {
    issue: expected.issue,
    number: mr.iid,
    branch: mr.source_branch,
    head: mr.sha,
    base: mr.target_branch,
    body,
    draft,
    state: mr.state === "opened" ? "open" : mr.state,
    mergedAt: mr.merged_at ?? null,
    url: gitlabInstance(p.gitlabUrl) + "/" + p.repo + "/-/merge_requests/" + mr.iid,
  };
}

export function mergeRequests(p: Project) {
  // Pin the numeric project identity on first use. Never treat the same
  // branch name in a fork as a branch that Ronde is allowed to publish.
  let projectId: number | undefined;
  const identity = Effect.gen(function* () {
    if (projectId === undefined) projectId = (yield* gitlabProject(p)).id;
    return projectId;
  });
  const lookup = Effect.fn("gitlab.find")(function* (t: Task, observe = false, closing?: number) {
    const id = yield* identity;
    const expected = { issue: t.issue.number, branch: t.branch, number: t.pull?.number };
    const mergedOnly = observe && t.phase !== "publish";
    let number = t.pull?.number ?? closing;
    if (!number) {
      const matches = yield* list(p, path, S.Struct({ iid: issueNumber }), {
        scope: "all",
        state: mergedOnly ? "merged" : "all",
        source_branch: t.branch,
        ...(mergedOnly ? { target_branch: p.base } : {}),
      });
      if (matches.length > 1) return yield* problem("同一任务分支有多个 MR，请人工核对");
      if (!matches.length) return;
      number = matches[0]!.iid;
    }
    const { data } = yield* request(p, path + "/" + number, mrSchema);
    if (data.iid !== number) return yield* problem("GitLab 返回了不同的 MR 编号");
    // An owner can finish an interrupted task without our draft marker.
    // This exception is read-only and can never authorize editing an open MR.
    if (observe && data.state === "merged" && data.target_branch === p.base) {
      if (!data.merged_at || !Number.isFinite(Date.parse(data.merged_at)))
        return yield* problem("无法确认 GitLab MR 合并时间");
      if (!(Date.parse(data.merged_at) > Date.parse(t.createdAt))) {
        if (mergedOnly && !closing) return;
        return yield* problem("无法确认 MR 在本次领取后合入，请人工核对");
      }
      for (const marker of (data.description ?? "").matchAll(/<!-- ronde:issue-(\d+) -->/g))
        if (Number(marker[1]) !== expected.issue)
          return yield* problem("合入的 MR 标记属于其他任务，请人工核对");
      return yield* attempt(() =>
        asPull(p, id, data, {
          ...expected,
          branch: closing ? data.source_branch : t.branch,
          number,
        }),
      );
    }
    if (closing) return yield* problem("无法确认关闭 Issue 的 MR 已合入目标分支");
    if (mergedOnly) return;
    return yield* attempt(() => asPull(p, id, data, expected));
  });
  const find = (t: Task) => lookup(t);
  const findUnpublished = (t: Task, closing?: number) => lookup(t, true, closing);
  const publish = Effect.fn("gitlab.publish")(function* (t: Task, body: string, existing?: Pull) {
    if (!existing && t.pull) return yield* problem("原 MR 缺失，已停止重建");
    const id = yield* identity;
    if (existing) {
      if (existing.body === body) return existing;
      const latest = yield* find(t);
      if (!latest || latest.number !== existing.number)
        return yield* problem("更新前无法确认原 MR");
      if (latest.state !== "open") return latest;
      if (
        latest.head !== existing.head ||
        latest.base !== existing.base ||
        latest.draft !== existing.draft
      )
        return yield* problem("MR 状态在更新正文前已变化，请重新同步");
      if (latest.body === body) return latest;
      const description = yield* attempt(() =>
        retainNotes(t.issue.number, existing.body, body, latest.body),
      );
      const { data } = yield* request(p, path + "/" + latest.number, mrSchema, {
        method: "PUT",
        body: { description },
      });
      return yield* attempt(() => asPull(p, id, data, latest));
    }
    const subject = t.issue.title
      .trim()
      .replace(draftPrefix, "")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 220);
    return yield* request(p, path, mrSchema, {
      method: "POST",
      body: {
        title: "Draft: " + subject + " (#" + t.issue.number + ")",
        source_branch: t.branch,
        target_branch: p.base,
        description: body,
      },
    }).pipe(
      Effect.flatMap(({ data }) =>
        attempt(() => asPull(p, id, data, { issue: t.issue.number, branch: t.branch })),
      ),
      // A POST can succeed even if its response is lost. Recover, never retry blindly.
      Effect.catch((error) =>
        Effect.flatMap(find(t), (pr) => (pr ? Effect.succeed(pr) : Effect.fail(error))),
      ),
    );
  });
  const draft = Effect.fn("gitlab.draft")(function* (pr: Pull, desired: boolean) {
    const id = yield* identity;
    const endpoint = path + "/" + pr.number;
    const { data } = yield* request(p, endpoint, mrSchema);
    const latest = yield* attempt(() => asPull(p, id, data, pr));
    if (latest.state !== "open" || latest.draft === desired) return latest;
    if (
      !desired &&
      (latest.head !== pr.head ||
        latest.base !== pr.base ||
        !sameEvidence(pr.issue, pr.body, latest.body))
    )
      return yield* problem("切换草稿状态前 MR 提交、目标或证据有变化");
    // GitLab supports the Draft: convention on self-managed versions too.
    // Only touch the prefix of the latest title, never the owner's notes.
    const title = desired ? "Draft: " + data.title : data.title.replace(draftPrefix, "");
    if (!title.trim() || title === data.title || (!desired && draftPrefix.test(title)))
      return yield* problem("无法安全更新 MR 草稿标题，请人工核对");
    const updated = yield* request(p, endpoint, mrSchema, { method: "PUT", body: { title } });
    const result = yield* attempt(() => asPull(p, id, updated.data, pr));
    if (result.state === "open" && result.draft !== desired)
      return yield* problem("GitLab 未确认 MR 草稿状态");
    return result;
  });
  return { find, findUnpublished, publish, draft };
}
