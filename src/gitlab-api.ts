import { Effect, Schema as S } from "effect";
import { setTimeout as wait } from "node:timers/promises";
import type { Project } from "./config.ts";
import { Problem, problem, transientRead } from "./errors.ts";
import { digest } from "./files.ts";
import { gitlabInstance } from "./hosting.ts";
import { issueNumber } from "./model.ts";

type Options = {
  query?: Record<string, string>;
  method?: "POST" | "PUT";
  body?: Record<string, unknown>;
};

// Only describe known transport failures. Raw fetch errors can contain
// credentials, server addresses and other connection details.
const networkErrors = new Map([
  ["UND_ERR_CONNECT_TIMEOUT", "连接超时"],
  ["ETIMEDOUT", "连接超时"],
  ["EAI_AGAIN", "域名解析暂时失败"],
  ["ECONNRESET", "连接被重置"],
  ["EPIPE", "连接中断"],
  ["UND_ERR_SOCKET", "连接中断"],
  ["UND_ERR_HEADERS_TIMEOUT", "等待响应头超时"],
  ["UND_ERR_BODY_TIMEOUT", "读取响应超时"],
]);

async function exchange(name: string, url: URL, init: RequestInit) {
  const response = await fetch(url, init);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    const message = name + " · HTTP " + status;
    if (status === 408 || status === 429 || status >= 500)
      throw init.method === "GET" ? transientRead(message) : problem(message, "write");
    if (status === 401 || status === 403)
      throw problem(message + "，请核对 GITLAB_TOKEN 与项目权限");
    if (status === 404) throw problem(message + "，资源缺失或无访问权限");
    throw problem(message);
  }
  if (!response.body) throw problem(name + " · 未返回数据");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.byteLength;
    if (bytes > 32 * 1024 * 1024) throw problem(name + " · 响应超过 32 MiB");
    chunks.push(part);
  }
  return { body: Buffer.concat(chunks).toString("utf8"), headers: response.headers };
}

// Retry only the failed GET page, including interrupted body reads. A lost
// write response must be reconciled by the MR workflow.
async function transfer(name: string, url: URL, init: RequestInit & { signal: AbortSignal }) {
  const { signal } = init;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await exchange(name, url, init);
    } catch (error) {
      if (error instanceof Problem) throw error;
      signal.throwIfAborted();
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
      const reason = typeof code === "string" && networkErrors.get(code);
      if (!reason) throw error;
      const message = name + " · " + reason + "（" + code + "）";
      if (init.method !== "GET") throw problem(message, "write");
      if (attempt === 3) throw transientRead(message + "，已尝试 " + attempt + " 次");
      await wait(250 * attempt, undefined, { signal });
    }
  }
}

// Never send credentials to a redirect, a URL returned in a page header,
// an agent, or a command line. Error bodies may contain sensitive data.
export function request<A>(p: Project, path: string, schema: S.Decoder<A>, options: Options = {}) {
  const method = options.method ?? "GET";
  const name = "GitLab " + method + " /projects/" + p.repo + path;
  return Effect.tryPromise({
    try: async (signal) => {
      const instance = gitlabInstance(p.gitlabUrl);
      const token = process.env.GITLAB_TOKEN || process.env.GLAB_TOKEN;
      if (!token?.trim()) throw problem("请为 " + instance + " 设置 GITLAB_TOKEN");
      const base = instance + "/api/v4/projects/" + encodeURIComponent(p.repo);
      const url = new URL(base + path);
      if (options.query) url.search = new URLSearchParams(options.query).toString();
      const response = await transfer(name, url, {
        method,
        redirect: "manual",
        headers: {
          "PRIVATE-TOKEN": token,
          Accept: "application/json",
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      try {
        const data = S.decodeUnknownSync(schema)(JSON.parse(response.body));
        return { data, headers: response.headers };
      } catch {
        throw problem(name + " · GitLab API 响应格式异常");
      }
    },
    catch: (error) => {
      if (error instanceof Problem) return error;
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" ||
          (error.cause instanceof Error && error.cause.name === "TimeoutError"));
      const message =
        name + (timedOut ? " · 请求超时" : " · 请求失败，请核对网络、站点地址与 TLS 证书");
      return method === "GET" ? transientRead(message) : problem(message, "write");
    },
  });
}

const access = S.optionalKey(S.NullOr(S.Struct({ access_level: S.Int })));
const project = S.Struct({
  id: issueNumber,
  path_with_namespace: S.String,
  archived: S.optionalKey(S.Boolean),
  issues_enabled: S.optionalKey(S.Boolean),
  merge_requests_enabled: S.optionalKey(S.Boolean),
  issues_access_level: S.optionalKey(S.String),
  merge_requests_access_level: S.optionalKey(S.String),
  only_allow_merge_if_pipeline_succeeds: S.optionalKey(S.Boolean),
  permissions: S.optionalKey(S.NullOr(S.Struct({ project_access: access, group_access: access }))),
});

export const gitlabProject = Effect.fn("gitlab.project")(function* (p: Project) {
  const { data } = yield* request(p, "", project);
  if (data.path_with_namespace.toLowerCase() !== p.repo.toLowerCase())
    return yield* problem("GitLab 项目路径与配置不符，请核对 " + p.repo);
  return data;
});

export const gitlabAccess = Effect.fn("gitlab.access")(function* (p: Project) {
  const data = yield* gitlabProject(p);
  if (data.archived) return yield* problem("GitLab 项目已归档");
  if (data.issues_enabled === false || data.issues_access_level === "disabled")
    return yield* problem("GitLab 项目未开启 Issue");
  if (data.merge_requests_enabled === false || data.merge_requests_access_level === "disabled")
    return yield* problem("GitLab 项目未开启合并请求");
  const levels = [
    data.permissions?.project_access?.access_level,
    data.permissions?.group_access?.access_level,
  ].filter((v): v is number => v !== undefined);
  if (levels.length && Math.max(...levels) < 30)
    return yield* problem("当前 GitLab 账号没有项目推送权限");
  const instance = gitlabInstance(p.gitlabUrl);
  const label = instance + "/" + data.path_with_namespace;
  const unknown: string[] = [];
  if (data.archived === undefined) unknown.push("归档状态");
  if (data.issues_enabled === undefined && data.issues_access_level === undefined)
    unknown.push("Issue 开关");
  if (data.merge_requests_enabled === undefined && data.merge_requests_access_level === undefined)
    unknown.push("合并请求开关");
  if (!levels.length) unknown.push("推送权限");
  const warnings: string[] = [];
  if (unknown.length) warnings.push("请另行核对" + unknown.join("、"));
  if (instance.startsWith("http:")) warnings.push("HTTP 会明文传输令牌，建议使用 HTTPS");
  return warnings.length
    ? { warning: true as const, message: [label, ...warnings].join(" · ") }
    : label + " · 角色具备推送权限";
});

// Retain only the next page number. Never replay an absolute Link URL with
// the user's token, even when a reverse proxy rewrites host or scheme.
function nextPage(headers: Headers, page: number, length: number) {
  const next = headers.get("x-next-page");
  const link = /(?:^|,)\s*<([^>]+)>;\s*rel="?next"?/i.exec(headers.get("link") ?? "");
  const linked = link
    ? URL.parse(link[1]!, "https://gitlab.invalid")?.searchParams.get("page")
    : null;
  const total = headers.get("x-total-pages");
  const reported = headers.get("x-page");
  if (reported !== null && reported !== String(page)) return "invalid";
  if (total !== null && (!/^\d+$/.test(total) || !Number.isSafeInteger(Number(total))))
    return "invalid";
  if (next === "" && (linked || Number(total) > page)) return "invalid";
  if (total !== null && (next || linked) && Number(total) <= page) return "invalid";
  if ((link && !linked) || (next && linked && next !== linked)) return "invalid";
  if (next || linked) return next || linked;
  if (total !== null && Number(total) > page) return String(page + 1);
  if (next === null && total === null && length === 100) return String(page + 1);
  return null;
}

export function list<A extends S.Decoder<unknown>>(
  p: Project,
  path: string,
  item: A,
  query: Record<string, string> = {},
) {
  return Effect.gen(function* () {
    const rows: A["Type"][] = [];
    let previous: string | undefined;
    for (let page = 1; ; page++) {
      const { data, headers } = yield* request(p, path, S.Array(item), {
        query: { ...query, page: String(page), per_page: "100" },
      });
      const next = nextPage(headers, page, data.length);
      if (next && (next !== String(page + 1) || !data.length))
        return yield* problem("GitLab 分页页码无效 · " + path);
      // Some older endpoints ignore page and per_page.
      if (next) {
        const fingerprint = digest(data);
        if (previous === fingerprint) return yield* problem("GitLab 分页内容重复 · " + path);
        previous = fingerprint;
      }
      for (const row of data) rows.push(row);
      if (!next) return rows;
    }
  });
}
