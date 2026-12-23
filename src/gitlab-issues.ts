import { Effect, Schema as S } from "effect";
import type { Project } from "./config.ts";
import { declarations } from "./dependencies.ts";
import { problem } from "./errors.ts";
import { gitlabProject, list, request } from "./gitlab-api.ts";
import { gitlabInstance } from "./hosting.ts";
import { eligible, issueNumber, type Issue, type KnownDependencies, type Task } from "./model.ts";
import { issueQueue } from "./remote-snapshot.ts";

const issue = S.Struct({
  iid: issueNumber,
  project_id: issueNumber,
  title: S.String,
  description: S.NullOr(S.String),
  state: S.Literals(["opened", "closed"]),
  labels: S.Array(S.String),
});
const link = S.Struct({
  iid: issueNumber,
  project_id: issueNumber,
  link_type: S.Literals(["relates_to", "blocks", "is_blocked_by"]),
});
const closing = S.Struct({
  iid: S.optionalKey(issueNumber),
  target_project_id: issueNumber,
  target_branch: S.String,
  state: S.String,
  merged_at: S.optionalKey(S.NullOr(S.String)),
});

export const gitlabIssues = Effect.fn("gitlab.issues")(function* (
  p: Project,
  tracked: Task[],
  prior: KnownDependencies,
  focused = false,
) {
  const queue = issueQueue(p, tracked, prior);
  const project = yield* gitlabProject(p);
  const instance = gitlabInstance(p.gitlabUrl);
  const closingPulls = new Map<number, number>();
  // A manual fix may use another branch and leave the Issue open. Only
  // look for these extra references on work already started in this poll's
  // scope, not every labelled Issue or dependency in the backlog.
  const started = new Set(tracked.filter((t) => t.head && !t.pull).map((t) => t.issue.number));
  const record = (row: typeof issue.Type) =>
    Effect.gen(function* () {
      if (row.project_id !== project.id) return yield* problem("GitLab 返回了其他项目的 Issue");
      const deps: number[] = [];
      const blockers: string[] = [];
      const item: Issue = {
        number: row.iid,
        title: row.title,
        body: row.description ?? "",
        labels: row.labels,
        state: row.state === "opened" ? "open" : "closed",
        dependencies: deps,
        blockers,
      };
      const path = "/issues/" + row.iid;
      const refs = Effect.gen(function* () {
        for (const ref of yield* list(p, path + "/links", link)) {
          if (ref.link_type !== "is_blocked_by") continue;
          if (ref.project_id === project.id) deps.push(ref.iid);
          else blockers.push("不支持跨仓库依赖 GitLab 项目 " + ref.project_id + "#" + ref.iid);
        }
        if (prior.trackedPulls.has(row.iid) || (eligible(p, item) && !started.has(row.iid)))
          return [];
        const closingMrs = yield* list(p, path + "/closed_by", closing);
        const matches = (mr: typeof closing.Type) =>
          mr.target_project_id === project.id &&
          mr.target_branch === p.base &&
          mr.state === "merged";
        const since = prior.unpublishedSince.get(row.iid);
        const times: string[] = [];
        const recent: number[] = [];
        for (const mr of closingMrs.filter(matches)) {
          // Some GitLab versions return only a basic MR in /closed_by.
          let time = mr.merged_at;
          if (!time && mr.iid) {
            const { data } = yield* request(p, "/merge_requests/" + mr.iid, closing);
            if (data.iid !== mr.iid || !matches(data) || !data.merged_at)
              return yield* problem("无法确认前置 MR 的合并记录 !" + mr.iid);
            time = data.merged_at;
          }
          if (!time) continue;
          // For our own tasks the closing reference is only a candidate.
          // Only a verified MR can release their dependents, even when a
          // focused read of another task skips the MR lookup.
          if (!since) times.push(time);
          else if (Date.parse(time) > Date.parse(since)) {
            if (!mr.iid) return yield* problem("无法确认关闭 Issue 的 MR 编号");
            recent.push(mr.iid);
          }
        }
        if (recent.length > 1) return yield* problem("多个 MR 关闭了同一任务，请人工核对");
        if (recent.length) closingPulls.set(row.iid, recent[0]!);
        return times;
      });
      const { times, error } = yield* refs.pipe(
        Effect.match({
          onSuccess: (times) => ({ times, error: undefined }),
          onFailure: (cause) => ({ times: [], error: "GitLab 依赖列表不完整 · " + cause.message }),
        }),
      );
      if (error) blockers.push(error);
      queue.record(declarations(item, p.repo, instance), times, error);
    });
  if (!focused) {
    const selected = yield* list(p, "/issues", issue, {
      state: "opened",
      labels: p.label,
      scope: "all",
      order_by: "created_at",
      sort: "asc",
    });
    yield* Effect.forEach(selected, record, { concurrency: 4, discard: true });
  }
  const state = yield* queue.finish((n) =>
    Effect.gen(function* () {
      const { data } = yield* request(p, "/issues/" + n, issue);
      if (data.iid !== n) return yield* problem("GitLab 返回了不同的 Issue 编号");
      yield* record(data);
    }),
  );
  return { ...state, closingPulls };
});
