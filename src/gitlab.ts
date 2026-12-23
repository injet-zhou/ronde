import { Effect, Schema as S } from "effect";
import { withExpectedChecks } from "./ci.ts";
import type { Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import type { Repository } from "./forge.ts";
import { gitlabProject, list, request } from "./gitlab-api.ts";
import { gitlabIssues } from "./gitlab-issues.ts";
import { asPull, mergeRequests, mrSchema, sha } from "./gitlab-merge.ts";
import { gitlabInstance } from "./hosting.ts";
import { issueNumber, type CiItem, type Pull } from "./model.ts";
import { remoteSnapshot } from "./remote-snapshot.ts";

const pipeline = S.Struct({
  id: issueNumber,
  project_id: S.optionalKey(issueNumber),
  status: S.String,
  source: S.optionalKey(S.String),
  sha,
});
const checkSchema = S.Struct({
  ...mrSchema.fields,
  head_pipeline: S.optionalKey(S.NullOr(pipeline)),
  pipeline: S.optionalKey(S.NullOr(pipeline)),
});
const job = S.Struct({
  id: issueNumber,
  name: S.String,
  status: S.String,
  failure_reason: S.optionalKey(S.NullOr(S.String)),
  allow_failure: S.optionalKey(S.Boolean),
  pipeline: S.optionalKey(
    S.Struct({ id: issueNumber, project_id: S.optionalKey(issueNumber), sha: S.optionalKey(sha) }),
  ),
});

function check(name: string, status: string, link: string, reason?: string | null): CiItem {
  const item = { name, link, description: reason ?? status };
  switch (status) {
    case "success":
      return { ...item, bucket: "pass", state: "SUCCESS" };
    case "failed":
      if (reason?.includes("timeout")) return { ...item, bucket: "fail", state: "TIMED_OUT" };
      if (reason && reason !== "script_failure") return { ...item, bucket: "fail", state: "ERROR" };
      return { ...item, bucket: "fail", state: "FAILURE" };
    case "running":
      return { ...item, bucket: "pending", state: "IN_PROGRESS" };
    case "created":
    case "waiting_for_resource":
    case "preparing":
    case "pending":
    case "scheduled":
      return { ...item, bucket: "pending", state: "PENDING" };
    case "manual":
      return { ...item, bucket: "pending", state: "ACTION_REQUIRED" };
    case "canceled":
    case "canceling":
      return { ...item, bucket: "cancel", state: "CANCELLED" };
    case "skipped":
      return { ...item, bucket: "skipping", state: "SKIPPED" };
    default:
      return { ...item, bucket: "fail", state: "ERROR" };
  }
}

// Merged results pipelines test a temporary commit. Never credit an earlier
// run or a merge train that includes a different base or unrelated changes.
const current = Effect.fn("gitlab.pipelineHead")(function* (
  p: Project,
  pr: Pull,
  run: typeof pipeline.Type,
) {
  if (run.sha === pr.head) return true;
  if (run.source !== "merge_request_event") return false;
  const { data: commit } = yield* request(
    p,
    "/repository/commits/" + run.sha,
    S.Struct({ id: sha, parent_ids: S.Array(sha) }),
  );
  if (
    commit.id !== run.sha ||
    commit.parent_ids.length !== 2 ||
    !commit.parent_ids.includes(pr.head)
  )
    return false;
  const { data: branch } = yield* request(
    p,
    "/repository/branches/" + encodeURIComponent(pr.base),
    S.Struct({ name: S.String, commit: S.Struct({ id: sha }) }),
  );
  return (
    branch.name === pr.base &&
    branch.commit.id !== pr.head &&
    commit.parent_ids.includes(branch.commit.id)
  );
});

export function gitlab(p: Project): Repository {
  const { find, findUnpublished, draft, publish } = mergeRequests(p);
  const snapshot = remoteSnapshot((...args) => gitlabIssues(p, ...args), find, findUnpublished);
  const policy = gitlabProject(p);
  const required = new Set(p.requiredContexts);
  const root = gitlabInstance(p.gitlabUrl) + "/" + p.repo + "/-/";
  const read = Effect.fn("gitlab.ci")(function* (pr: Pull, settings: typeof policy) {
    const project = yield* settings;
    const { data } = yield* request(p, "/merge_requests/" + pr.number, checkSchema);
    const latest = yield* attempt(() => asPull(p, project.id, data, pr));
    if (latest.state !== "open" || latest.base !== pr.base || latest.head !== pr.head)
      return yield* problem("读取流水线时 GitLab MR 状态、分支或提交已变化");
    if (data.head_pipeline === undefined && data.pipeline === undefined)
      return yield* problem("无法确认 GitLab 流水线，请核对 CI 读取权限");
    const run = data.head_pipeline ?? data.pipeline;
    const name = "GitLab pipeline";
    if (!run) {
      if (project.only_allow_merge_if_pipeline_succeeds === undefined)
        return yield* problem("无法确认 GitLab 项目的流水线要求");
      return withExpectedChecks(
        [],
        project.only_allow_merge_if_pipeline_succeeds ? [name, ...required] : required,
      );
    }
    if (run.project_id !== undefined && run.project_id !== project.id)
      return yield* problem("GitLab 流水线属于其他项目");
    if (!(yield* current(p, latest, run))) return withExpectedChecks([], [name, ...required]);
    const jobs: CiItem[] = [];
    if (required.size || run.status === "failed") {
      for (const row of yield* list(p, "/pipelines/" + run.id + "/jobs", job)) {
        const parent = row.pipeline;
        if (
          parent &&
          (parent.id !== run.id ||
            (parent.project_id !== undefined && parent.project_id !== project.id) ||
            (parent.sha !== undefined && parent.sha !== run.sha))
        )
          return yield* problem("GitLab 任务属于其他流水线");
        const item = check(row.name, row.status, root + "jobs/" + row.id, row.failure_reason);
        const failed = row.status === "failed" && !row.allow_failure;
        if (required.has(row.name) || (failed && run.status === "failed")) jobs.push(item);
      }
    }
    // Failed pipelines may have no visible jobs, an infrastructure error,
    // or only optional failures. Only an actionable job can trigger a repair.
    const unconfirmed = run.status === "failed" && !jobs.some((item) => item.state === "FAILURE");
    const result = check(
      name,
      run.status,
      root + "pipelines/" + run.id,
      unconfirmed ? "未确认必需任务的脚本失败" : null,
    );
    return [result, ...withExpectedChecks(jobs, required)];
  });
  const ci: Repository["ci"] = (pr) => read(pr, policy);
  const ciForPoll = Effect.map(
    Effect.cached(policy),
    (cached): Repository["ci"] =>
      (pr) =>
        read(pr, cached),
  );
  return { find, draft, publish, snapshot, ci, ciForPoll };
}
