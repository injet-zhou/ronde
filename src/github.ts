import { withExpectedChecks } from "./ci.ts";
import { Effect, Schema as S } from "effect";
import type { Repository } from "./forge.ts";
import type { Project } from "./config.ts";
import { issueQueue, remoteSnapshot } from "./remote-snapshot.ts";
import { declarations } from "./dependencies.ts";
import { attempt, problem, transientRead } from "./errors.ts";
import {
  ciItem,
  issueNumber,
  type Issue,
  type KnownDependencies,
  type Pull,
  type Task,
} from "./model.ts";
import { runProcess } from "./process.ts";
import { retainNotes } from "./report.ts";

const fields = (paged = false) => `
  number title body state updatedAt
  labels(first:100${paged ? ",after:$labelsAfter" : ""}) { nodes { name } pageInfo { hasNextPage endCursor } }
  blockedBy(first:100${paged ? ",after:$blockedByAfter" : ""}) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage endCursor } }
  closedByPullRequestsReferences(first:100,includeClosedPrs:true${paged ? ",after:$closedAfter" : ""}) {
    nodes { baseRefName mergedAt repository { nameWithOwner } }
    pageInfo { hasNextPage endCursor }
  }`;
const selected = `query SelectedIssues($owner:String!, $name:String!, $label:String!, $cursor:String) {
  repository(owner:$owner,name:$name) {
    issues(first:50,states:[OPEN],labels:[$label],after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}) {
      pageInfo { hasNextPage endCursor } nodes { ${fields()} }
    }
  }
}`;
const one = `query ReferencedIssue($owner:String!, $name:String!, $number:Int!, $labelsAfter:String, $blockedByAfter:String, $closedAfter:String){
  repository(owner:$owner,name:$name) { issue(number:$number) { ${fields(true)} } }
}`;
const requiredQuery = `query RequiredChecks($owner:String!, $name:String!, $ref:String!, $cursor:String){
  repository(owner:$owner,name:$name) {
    ref(qualifiedName:$ref){
      branchProtectionRule { requiresStatusChecks requiredStatusCheckContexts }
      rules(first:100,after:$cursor){
        pageInfo { hasNextPage endCursor }
        nodes { parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } }
      }
    }
  }
}`;
const repository = S.Struct({ nameWithOwner: S.String });
const pageInfo = S.Struct({ hasNextPage: S.Boolean, endCursor: S.optionalKey(S.NullOr(S.String)) });
const connection = <A extends S.Top>(item: A) => S.Struct({ nodes: S.Array(item), pageInfo });
const issueNode = S.Struct({
  number: issueNumber,
  title: S.String,
  updatedAt: S.optionalKey(S.String),
  body: S.String,
  state: S.Literals(["OPEN", "CLOSED"]),
  labels: connection(S.Struct({ name: S.String })),
  blockedBy: connection(S.Struct({ number: issueNumber, repository })),
  closedByPullRequestsReferences: connection(
    S.Struct({ baseRefName: S.String, mergedAt: S.NullOr(S.String), repository }),
  ),
});
const issuePage = S.Struct({
  data: S.Struct({ repository: S.Struct({ issues: connection(issueNode) }) }),
});
const singleIssue = S.Struct({
  data: S.Struct({ repository: S.Struct({ issue: S.NullOr(issueNode) }) }),
});
const branchPolicy = S.Struct({
  data: S.Struct({
    repository: S.Struct({
      ref: S.Struct({
        branchProtectionRule: S.NullOr(
          S.Struct({
            requiresStatusChecks: S.Boolean,
            requiredStatusCheckContexts: S.NullOr(S.Array(S.String)),
          }),
        ),
        rules: connection(
          S.Struct({
            parameters: S.NullOr(
              S.Struct({
                requiredStatusChecks: S.optionalKey(S.Array(S.Struct({ context: S.String }))),
              }),
            ),
          }),
        ),
      }),
    }),
  }),
});

function remote(p: Project, args: string[], input?: unknown) {
  const flags = args[0] === "api" ? ["--hostname", "github.com"] : [];
  if (input !== undefined) flags.push("-H", "Content-Type: application/json");
  const track = args.includes("POST") || args.includes("PATCH") || args[1] === "ready";
  return runProcess(["gh", ...args, ...flags], {
    cwd: p.root,
    track,
    input: input === undefined ? undefined : JSON.stringify(input),
  }).pipe(
    Effect.mapError((e) =>
      e.retryable ? (track ? problem(e.message, "write") : transientRead(e.message)) : e,
    ),
  );
}
// Classify only transport errors reported by gh. A failed test whose
// description happens to mention an HTTP status is still a test failure.
function temporaryRead(stderr: string) {
  return /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?:408|429|500|502|503|504)\b|\b(?:ECONNRESET|ETIMEDOUT|TLS handshake timeout|i\/o timeout|connection reset by peer)\b/i.test(
    stderr,
  );
}
const rateLimited = S.Struct({
  errors: S.NonEmptyArray(S.Struct({ type: S.Literal("RATE_LIMITED") })),
});
const missingIssue = S.Struct({
  data: S.Struct({ repository: S.Struct({ issue: S.Null }) }),
  errors: S.NonEmptyArray(S.Struct({ type: S.Literal("NOT_FOUND") })),
});
const graph = Effect.fn("github.graph")(function* (
  p: Project,
  query: string,
  variables: Record<string, unknown>,
) {
  const [owner, name] = p.repo.split("/");
  const result = yield* remote(p, ["api", "graphql", "--input", "-"], {
    query,
    variables: { owner, name, ...variables },
  });
  if (result.code !== 0 && temporaryRead(result.stderr))
    return yield* transientRead("GitHub 查询暂时失败 " + result.stderr.slice(-1200));
  const value: unknown = result.stdout.trim()
    ? yield* attempt(() => JSON.parse(result.stdout))
    : null;
  if (result.code !== 0 || (value && typeof value === "object" && "errors" in value)) {
    if (query === one && S.is(missingIssue)(value)) return null;
    if (S.is(rateLimited)(value)) return yield* transientRead("GitHub 查询达到速率限制");
    return yield* problem("GitHub 查询失败 " + result.stderr.slice(-1200));
  }
  return value;
});

type IssueNode = typeof issueNode.Type;
type Page<T> = { nodes: readonly T[]; pageInfo: typeof pageInfo.Type };

function nextCursor(visited: Set<string>, name: string, page: typeof pageInfo.Type) {
  if (!page.hasNextPage) return null;
  const cursor = page.endCursor;
  const key = name + ":" + cursor;
  if (!cursor || visited.has(key)) throw problem("GitHub 分页游标无效 · " + name);
  visited.add(key);
  return cursor;
}

function combine<T>(prior: Page<T>, next: Page<T>): Page<T> {
  return prior.pageInfo.hasNextPage
    ? { nodes: [...prior.nodes, ...next.nodes], pageInfo: next.pageInfo }
    : prior;
}

// Each nested connection has its own cursor. Never append a repeated first
// page of one connection while advancing another one on the same issue.
const expand = Effect.fn("github.expand")(function* (p: Project, first: IssueNode) {
  let node = first;
  const visited = new Set<string>();
  while (
    node.labels.pageInfo.hasNextPage ||
    node.blockedBy.pageInfo.hasNextPage ||
    node.closedByPullRequestsReferences.pageInfo.hasNextPage
  ) {
    const variables = yield* attempt(() => ({
      number: node.number,
      labelsAfter: nextCursor(visited, "labels", node.labels.pageInfo),
      blockedByAfter: nextCursor(visited, "blockedBy", node.blockedBy.pageInfo),
      closedAfter: nextCursor(visited, "closedBy", node.closedByPullRequestsReferences.pageInfo),
    }));
    const response = yield* graph(p, one, variables);
    const page = response
      ? yield* attempt(() => S.decodeUnknownSync(singleIssue)(response).data.repository.issue)
      : null;
    if (
      !page ||
      page.number !== node.number ||
      page.state !== node.state ||
      page.updatedAt !== node.updatedAt ||
      page.title !== node.title ||
      page.body !== node.body
    )
      return yield* problem("分页期间 Issue 已变化");
    node = {
      ...node,
      labels: combine(node.labels, page.labels),
      blockedBy: combine(node.blockedBy, page.blockedBy),
      closedByPullRequestsReferences: combine(
        node.closedByPullRequestsReferences,
        page.closedByPullRequestsReferences,
      ),
    };
  }
  return node;
});

export const issues = Effect.fn("github.issues")(function* (
  p: Project,
  tracked: Task[],
  prior: KnownDependencies,
  focused = false,
) {
  const queue = issueQueue(p, tracked, prior);
  const sameRepo = (repo: typeof repository.Type) =>
    repo.nameWithOwner.toLowerCase() === p.repo.toLowerCase();
  function record(node: IssueNode, error?: string) {
    const blockers: string[] = error ? [error] : [];
    const deps: number[] = [];
    for (const ref of node.blockedBy.nodes) {
      if (sameRepo(ref.repository)) deps.push(ref.number);
      else blockers.push("不支持跨仓库依赖 " + ref.repository.nameWithOwner + "#" + ref.number);
    }
    const issue: Issue = declarations(
      {
        number: node.number,
        title: node.title,
        body: node.body,
        state: node.state === "OPEN" ? "open" : "closed",
        labels: node.labels.nodes.map((l) => l.name),
        dependencies: deps,
        blockers,
      },
      p.repo,
    );
    queue.record(
      issue,
      node.closedByPullRequestsReferences.nodes
        .filter((pr) => pr.baseRefName === p.base && sameRepo(pr.repository))
        .map((pr) => pr.mergedAt),
      error,
    );
  }
  const processNode = (node: IssueNode) =>
    expand(p, node).pipe(
      Effect.match({
        onSuccess: (full) => record(full),
        onFailure: (error) => record(node, "GitHub 列表不完整 · " + error.message),
      }),
    );
  const visited = new Set<string>();
  let cursor: string | null = null;
  if (!focused)
    do {
      const response: unknown = yield* graph(p, selected, { label: p.label, cursor });
      const page = yield* attempt(
        () => S.decodeUnknownSync(issuePage)(response).data.repository.issues,
      );
      yield* Effect.forEach(page.nodes, processNode, { concurrency: 4, discard: true });
      cursor = yield* attempt(() => nextCursor(visited, "issues", page.pageInfo));
    } while (cursor);
  return yield* queue.finish((n) =>
    Effect.gen(function* () {
      const response = yield* graph(p, one, { number: n });
      if (!response) return;
      const node = yield* attempt(
        () => S.decodeUnknownSync(singleIssue)(response).data.repository.issue,
      );
      if (node && node.number !== n) return yield* problem("GitHub 返回了不同的 Issue 编号");
      if (node) yield* processNode(node);
    }),
  );
});

const restPr = S.Struct({
  number: issueNumber,
  state: S.Literals(["open", "closed"]),
  draft: S.Boolean,
  base: S.Struct({ ref: S.String }),
  head: S.Struct({
    ref: S.String,
    sha: S.String,
    repo: S.NullOr(S.Struct({ full_name: S.String })),
  }),
  body: S.NullOr(S.String),
  html_url: S.String,
  merged_at: S.NullOr(S.String),
});

function toPull(p: Project, t: Task, raw: typeof restPr.Type): Pull {
  if (raw.head.ref !== t.branch || raw.head.repo?.full_name.toLowerCase() !== p.repo.toLowerCase())
    throw problem("PR 的来源仓库或分支与任务不符");
  if (t.pull && t.pull.number !== raw.number) throw problem("远端 PR 编号与原 PR 不符");
  const body = raw.body ?? "";
  if (!t.pull && !body.includes("<!-- ronde:issue-" + t.issue.number + " -->"))
    throw problem("该分支已有非 Ronde 管理的 PR #" + raw.number + "，请人工核对");
  return {
    issue: t.issue.number,
    number: raw.number,
    branch: raw.head.ref,
    head: raw.head.sha,
    base: raw.base.ref,
    body,
    state: raw.merged_at ? "merged" : raw.state,
    draft: raw.draft,
    url: raw.html_url,
    mergedAt: raw.merged_at,
  };
}

const api = Effect.fn("github.api")(function* (
  p: Project,
  path: string,
  method = "GET",
  body?: unknown,
) {
  const args = ["api", "repos/" + p.repo + "/" + path, "--method", method];
  if (body) args.push("--input", "-");
  const result = yield* remote(p, args, body);
  if (result.code !== 0) {
    if (method === "GET" && /HTTP 404\b/.test(result.stderr)) return null;
    const message = "GitHub " + method + " " + path + " " + result.stderr.slice(-1400);
    if (temporaryRead(result.stderr))
      return yield* method === "GET" ? transientRead(message) : problem(message, "write");
    return yield* problem(message);
  }
  return yield* attempt(() => JSON.parse(result.stdout) as unknown);
});

const repositoryAccess = S.Struct({
  full_name: S.String,
  has_issues: S.Boolean,
  archived: S.Boolean,
  disabled: S.optionalKey(S.Boolean),
  permissions: S.optionalKey(S.Struct({ push: S.Boolean })),
});

export const githubAccess = Effect.fn("github.access")(function* (p: Project) {
  const response = yield* remote(p, ["api", "repos/" + p.repo]);
  if (response.code !== 0)
    return yield* problem(
      "无法读取仓库，请核对 gh auth status 和仓库权限 · " + response.stderr.trim().slice(-600),
    );
  const repo = yield* attempt(() =>
    S.decodeUnknownSync(repositoryAccess)(JSON.parse(response.stdout)),
  );
  if (repo.full_name.toLowerCase() !== p.repo)
    return yield* problem("GitHub 仓库已更名，请核对 " + repo.full_name);
  if (repo.archived || repo.disabled) return yield* problem("GitHub 仓库已归档或停用");
  if (!repo.has_issues) return yield* problem("GitHub 仓库未开启 Issue");
  if (repo.permissions && !repo.permissions.push)
    return yield* problem("当前 GitHub 账号没有同仓库推送权限");
  return repo.permissions
    ? "可读取仓库，账号具有推送权限"
    : "可读取仓库，接口未返回推送权限，请另行核对";
});

export function github(p: Project): Repository {
  const find = Effect.fn("github.find")(function* (t: Task) {
    if (t.pull) {
      const value = yield* api(p, "pulls/" + t.pull.number);
      return value === null
        ? undefined
        : yield* attempt(() => toPull(p, t, S.decodeUnknownSync(restPr)(value)));
    }
    const head = encodeURIComponent(p.repo.split("/")[0] + ":" + t.branch);
    const data = yield* api(p, "pulls?state=all&head=" + head + "&per_page=100");
    const list = yield* attempt(() => S.decodeUnknownSync(S.Array(restPr))(data));
    if (list.length > 1) return yield* problem("同一任务分支有多个 PR，请人工核对");
    const first = list[0];
    return first ? yield* attempt(() => toPull(p, t, first)) : undefined;
  });
  const snapshot = remoteSnapshot((...args) => issues(p, ...args), find);
  const publish = Effect.fn("github.publish")(function* (t: Task, body: string, existing?: Pull) {
    if (existing?.body === body) return existing;
    if (!existing && t.pull) return yield* problem("原 PR 缺失，已停止重建");
    const create = {
      title: t.issue.title.slice(0, 240) + " (#" + t.issue.number + ")",
      head: t.branch,
      base: p.base,
      body,
      draft: true,
    };
    const decode = (value: unknown) =>
      attempt(() => toPull(p, t, S.decodeUnknownSync(restPr)(value)));
    if (existing) {
      const latest = yield* find(t);
      if (!latest || latest.number !== existing.number)
        return yield* problem("更新前无法确认原 PR");
      if (latest.state !== "open") return latest;
      if (
        latest.base !== existing.base ||
        latest.head !== existing.head ||
        latest.draft !== existing.draft
      )
        return yield* problem("PR 状态在更新正文前已变化，请重新同步");
      if (latest.body === body) return latest;
      const merged = yield* attempt(() =>
        retainNotes(t.issue.number, existing.body, body, latest.body),
      );
      return yield* api(p, "pulls/" + existing.number, "PATCH", { body: merged }).pipe(
        Effect.flatMap(decode),
      );
    }
    return yield* api(p, "pulls", "POST", create).pipe(
      Effect.flatMap(decode),
      // The server may have created a PR even when its response was lost.
      Effect.catch((error) =>
        Effect.flatMap(find(t), (pr) => (pr ? Effect.succeed(pr) : Effect.fail(error))),
      ),
    );
  });
  const draft = Effect.fn("github.draft")(function* (pr: Pull, desired: boolean) {
    if (pr.draft === desired) return pr;
    const args = ["pr", "ready", String(pr.number), "--repo", "github.com/" + p.repo];
    if (desired) args.push("--undo");
    const result = yield* remote(p, args);
    if (result.code !== 0)
      return yield* problem("无法切换 PR 草稿状态 " + result.stderr.slice(-1200));
    return { ...pr, draft: desired };
  });
  const policy = Effect.gen(function* () {
    const names = new Set(p.requiredContexts);
    const visited = new Set<string>();
    let cursor: string | null = null;
    do {
      const data: unknown = yield* graph(p, requiredQuery, { ref: "refs/heads/" + p.base, cursor });
      const { rules, branchProtectionRule } = yield* attempt(
        () => S.decodeUnknownSync(branchPolicy)(data).data.repository.ref,
      );
      if (branchProtectionRule?.requiresStatusChecks)
        for (const name of branchProtectionRule.requiredStatusCheckContexts ?? []) names.add(name);
      for (const rule of rules.nodes)
        for (const check of rule.parameters?.requiredStatusChecks ?? []) names.add(check.context);
      cursor = yield* attempt(() => nextCursor(visited, "rules", rules.pageInfo));
    } while (cursor);
    return names;
  });
  const readChecks = Effect.fn("github.checks")(function* (pr: Pull, required: typeof policy) {
    const names = yield* required;
    const args = [
      "pr",
      "checks",
      String(pr.number),
      "--repo",
      "github.com/" + p.repo,
      "--required",
      "--json",
      "name,state,bucket,link,description",
    ];
    const result = yield* remote(p, args);
    const empty = /^no (?:required )?checks reported on the /i.test(result.stderr.trim());
    if (result.code !== 0 && !empty && temporaryRead(result.stderr))
      return yield* transientRead("无法确认远程必需检查 " + result.stderr.slice(-1200));
    if (result.code !== 0 && !result.stdout.trim() && !empty) {
      return yield* problem("无法确认远程必需检查 " + result.stderr.slice(-1200));
    }
    const checks = empty
      ? []
      : yield* attempt(() => S.decodeUnknownSync(S.Array(ciItem))(JSON.parse(result.stdout)));
    if (result.code !== 0 && !empty && checks.every((c) => c.bucket === "pass"))
      return yield* problem("GitHub CLI 未能确认全部检查 " + result.stderr);
    return withExpectedChecks(checks, names);
  });
  const ci: Repository["ci"] = (pr) => readChecks(pr, policy);
  const ciForPoll = Effect.map(
    Effect.cached(policy),
    (cached): Repository["ci"] =>
      (pr) =>
        readChecks(pr, cached),
  );
  return { find, snapshot, publish, draft, ci, ciForPoll };
}
