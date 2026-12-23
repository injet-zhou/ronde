import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { Effect, Schema as S } from "effect";
import { load, locate } from "../src/config.ts";
import { validateRemote } from "../src/git.ts";
import { diagnose } from "../src/doctor.ts";
import { request } from "../src/gitlab-api.ts";
import { gitlabIssues } from "../src/gitlab-issues.ts";
import { gitlab } from "../src/gitlab.ts";
import { ciVerdict, ciUrl, sameCiEvidence } from "../src/ci.ts";
import { mergeRequests } from "../src/gitlab-merge.ts";
import { pullBody } from "../src/report.ts";
import { newTask, type KnownDependencies } from "../src/model.ts";
import { green } from "./actors.ts";
import { fixtureTransport } from "./transport.ts";
import { enableVerify, fixture, lab, local, ticket } from "./fixture.ts";

const instance = "https://forge.lan:8443/git";
const repo = "team/sub/demo";
const api = instance + "/api/v4/projects/team%2Fsub%2Fdemo";
const token = "glpat-local-fixture-test-01234";
const project = {
  id: 73,
  path_with_namespace: repo,
  archived: false,
  issues_enabled: true,
  merge_requests_enabled: true,
  permissions: { group_access: { access_level: 30 }, project_access: null },
  only_allow_merge_if_pipeline_succeeds: true,
};

const head = "c".repeat(40);
const mr = {
  id: 7001,
  iid: 23,
  source_project_id: 73,
  target_project_id: 73,
  project_id: 73,
  title: "Draft: Team task",
  draft: true,
  state: "opened",
  source_branch: "ronde/issue-10",
  target_branch: "main",
  description: "<!-- ronde:issue-10 -->\nCloses #10\n<!-- /ronde -->",
  sha: head,
  merged_at: null,
};

function gitlabLab(t: TestContext) {
  const f = lab(t, [], { checks: green, forge: "gitlab", repo, gitlabUrl: instance });
  enableVerify(f);
  // diagnose() runs in this process. Keep the local GitLab transport even
  // when a parent Ronde check has its own per-repository SSH command.
  const isolated = { ...fixtureTransport(f, "forge.lan", repo), GITLAB_TOKEN: token };
  const prior = Object.keys(isolated).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, isolated);
  t.after(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { ...f, p: load(locate(f.repo)) };
}

const known = (): KnownDependencies => ({
  trackedPulls: new Map(),
  unpublishedSince: new Map(),
  confirmed: new Map(),
  merged: new Set(),
});
const issue = (iid: number, description: string | null = null, labels = ["pick-me"]) => ({
  id: 1000 + iid,
  iid,
  project_id: 73,
  title: "Item " + iid,
  state: "opened",
  description,
  labels,
});
function routes(
  t: TestContext,
  handle: (path: string, query: URLSearchParams, options: RequestInit) => Response,
  settings: object = project,
) {
  const visited: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get("PRIVATE-TOKEN"), token);
    assert.equal(options.redirect, "manual");
    const url = new URL(input);
    const base = url.origin + url.pathname;
    assert.ok(base.startsWith(api), base);
    const path = base.slice(api.length);
    visited.push(path);
    if (path === "") return Response.json(settings);
    return handle(path, url.searchParams, options);
  });
  return visited;
}

test("GitLab pages issues and native blockers by IID, follows unlabelled prerequisites and only accepts matching merged MRs", async (t) => {
  const { p } = gitlabLab(t);
  const first = issue(10, "Depends on: #2, " + instance + "/" + repo + "/-/issues/4");
  const calls = routes(t, (path, query) => {
    const page = query.get("page");
    if (path === "/issues") {
      assert.equal(query.get("state"), "opened");
      assert.equal(query.get("labels"), "pick-me");
      return page === "1"
        ? Response.json([first], { headers: { "X-Next-Page": "2" } })
        : Response.json([issue(11)]);
    }
    if (path === "/issues/10/links") {
      return page === "1"
        ? Response.json(
            [
              { ...issue(3), link_type: "is_blocked_by" },
              { ...issue(8), link_type: "blocks" },
            ],
            { headers: { "X-Next-Page": "2" } },
          )
        : Response.json([{ ...issue(5), link_type: "is_blocked_by" }]);
    }
    if (path === "/issues/11/links")
      return Response.json([{ ...issue(7), project_id: 99, link_type: "is_blocked_by" }]);
    if (path.endsWith("/links")) return Response.json([]);
    if (path.endsWith("/closed_by")) {
      const mr = {
        state: "merged",
        target_project_id: 73,
        target_branch: "main",
        merged_at: "2026-10-01T00:00:00Z",
      };
      if (path === "/issues/2/closed_by") return Response.json([{ ...mr, target_branch: "next" }]);
      if (path === "/issues/3/closed_by") return Response.json([{ ...mr, target_project_id: 12 }]);
      if (path === "/issues/4/closed_by")
        return Response.json([{ ...mr, state: "closed", merged_at: null }]);
      return Response.json([mr]);
    }
    if (path === "/issues/3") return Response.json(issue(3, "Depends on: #6", []));
    return Response.json({ ...issue(Number(path.split("/").at(-1)), null, []), state: "closed" });
  });
  const snapshot = await Effect.runPromise(gitlabIssues(p, [], known()));
  assert.deepEqual(snapshot.issues.get(10)?.dependencies, [2, 3, 4, 5]);
  assert.deepEqual(snapshot.issues.get(3)?.dependencies, [6]);
  assert.deepEqual([...snapshot.merged!].sort(), [5, 6]);
  assert.match(snapshot.issues.get(11)?.blockers?.join("") ?? "", /跨仓库/);
  assert.equal(snapshot.issueErrors?.size, 0);
  assert.ok(!calls.includes("/issues/8"));
});

test("focused GitLab reads exclude the backlog, verify sparse closing references and ignore historic deliveries on reopened issues", async (t) => {
  const { p } = gitlabLab(t);
  const tracked = newTask(p, { ...ticket(10), state: "open" });
  const prior = {
    ...known(),
    unpublishedSince: new Map([
      [2, "2026-05-01T00:00:00Z"],
      [4, "2025-01-01T00:00:00Z"],
    ]),
    confirmed: new Map([[10, [3, 4]]]),
  };
  const calls = routes(t, (path) => {
    if (path === "/issues/10") return Response.json(issue(10, "Depends on: #2"));
    if (path.endsWith("/links")) return Response.json([]);
    const number = Number(path.split("/")[2]);
    const mr = { iid: number, state: "merged", target_project_id: 73, target_branch: "main" };
    if (path.endsWith("/closed_by"))
      return Response.json([mr, { ...mr, iid: 999, state: "opened" }]);
    if (path.startsWith("/merge_requests/"))
      return Response.json({ ...mr, merged_at: "2025-07-07T00:00:00Z" });
    return Response.json({ ...issue(number, null, []), state: "closed" });
  });
  const snapshot = await Effect.runPromise(gitlabIssues(p, [tracked], prior, true));
  assert.deepEqual([...snapshot.merged!], [3]);
  assert.deepEqual([...snapshot.closingPulls], [[4, 4]]);
  assert.ok(!calls.includes("/issues"));
  assert.ok(!calls.includes("/merge_requests/999"));
  assert.equal(snapshot.issueErrors?.size, 0);
});

function transportError(code: string) {
  return new TypeError("fetch failed " + token, {
    cause: Object.assign(new Error(token), { code }),
  });
}

test("GitLab retries only the interrupted links page under the original deadline", async (t) => {
  const { p } = gitlabLab(t);
  const tracked = newTask(p, { ...ticket(23), state: "open" });
  const pages: string[] = [];
  const signals = new Set<AbortSignal | undefined | null>();
  routes(t, (path, query, opts) => {
    if (path === "/issues/23") return Response.json(issue(23));
    if (path === "/issues/7") return Response.json(issue(7));
    if (path === "/issues/7/links") return Response.json([]);
    assert.equal(path, "/issues/23/links");
    const page = query.get("page")!;
    pages.push(page);
    if (page === "1")
      return Response.json([{ ...issue(5), link_type: "blocks" }], {
        headers: { "X-Next-Page": "2" },
      });
    signals.add(opts.signal);
    if (pages.length === 2) throw transportError("UND_ERR_CONNECT_TIMEOUT");
    if (pages.length === 3) throw transportError("EAI_AGAIN");
    return Response.json([{ ...issue(7), link_type: "is_blocked_by" }]);
  });
  const result = await Effect.runPromise(gitlabIssues(p, [tracked], known(), true));
  assert.deepEqual(pages, ["1", "2", "2", "2"]);
  assert.equal(signals.size, 1);
  assert.ok([...signals][0] instanceof AbortSignal);
  assert.deepEqual(result.issues.get(23)?.dependencies, [7]);
  assert.equal(result.issueErrors?.size, 0);
});

test("persistent GitLab timeouts withhold dependency evidence without exposing the cause", async (t) => {
  const { p } = gitlabLab(t);
  const tracked = newTask(p, { ...ticket(23), state: "open" });
  const calls = routes(t, (path) => {
    if (path === "/issues/23") return Response.json(issue(23));
    throw transportError("UND_ERR_CONNECT_TIMEOUT");
  });
  const result = await Effect.runPromise(gitlabIssues(p, [tracked], known(), true));
  const message = result.issueErrors?.get(23) ?? "";
  assert.match(message, /依赖列表不完整.*连接超时.*UND_ERR_CONNECT_TIMEOUT.*3 次/);
  assert.ok(!message.includes(token));
  assert.deepEqual(result.issues.get(23)?.blockers, [message]);
  assert.equal(calls.filter((path) => path === "/issues/23/links").length, 3);
});

test("the GitLab request deadline also cancels retry backoff", async (t) => {
  const { p } = gitlabLab(t);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 120_000);
    return deadline.signal;
  });
  const calls = routes(t, () => {
    setImmediate(() => deadline.abort(new DOMException(token, "TimeoutError")));
    throw transportError("UND_ERR_CONNECT_TIMEOUT");
  });
  await assert.rejects(Effect.runPromise(request(p, "/issues", S.Array(S.String))), (e: Error) => {
    assert.match(e.message, /请求超时/);
    assert.ok(!e.message.includes(token));
    return true;
  });
  assert.deepEqual(calls, ["/issues"]);
});

test("GitLab never replays writes, unrecognized failures, HTTP errors or invalid responses", async (t) => {
  const { p } = gitlabLab(t);
  let code = "ECONNRESET";
  const calls = routes(t, () => {
    if (code === "invalid") return Response.json(token);
    if (code === "403" || code === "429") return new Response(token, { status: Number(code) });
    throw transportError(code);
  });
  const check = async (reason: RegExp, method?: "POST" | "PUT") => {
    const before = calls.length;
    const api = request(p, "/merge_requests", S.Array(S.String), method ? { method } : {});
    await assert.rejects(Effect.runPromise(api), (e: Error) => {
      assert.match(e.message, reason);
      assert.ok(!e.message.includes(token));
      return true;
    });
    assert.equal(calls.length - before, 1);
  };
  await check(/ECONNRESET/, "POST");
  await check(/ECONNRESET/, "PUT");
  for (code of ["CERT_HAS_EXPIRED", token]) await check(/TLS/);
  for (code of ["403", "429"]) await check(/HTTP/);
  code = "invalid";
  await check(/响应格式异常/);
});

test("a lost GitLab create response recovers the same draft by branch and updates only managed evidence or the draft prefix", async (t) => {
  const { p } = gitlabLab(t);
  const task = newTask(p, { ...ticket(10), state: "open" });
  task.head = head;
  const body = pullBody(task);
  let current: typeof mr | undefined;
  const writes: string[] = [];
  routes(t, (path, query, opts) => {
    const update = JSON.parse(String(opts.body ?? "{}"));
    if (opts.method === "POST") {
      assert.equal(path, "/merge_requests");
      assert.match(update.title, /^Draft: /);
      assert.equal(update.target_branch, "main");
      assert.equal(update.source_branch, task.branch);
      assert.equal(update.description, body);
      current = { ...mr, title: update.title, description: body };
      writes.push("create");
      return new Response("", { status: 502 });
    }
    if (path === "/merge_requests") {
      assert.equal(query.get("source_branch"), task.branch);
      assert.equal(query.get("state"), "all");
      return Response.json(current ? [current] : []);
    }
    assert.equal(path, "/merge_requests/23");
    assert.ok(current);
    if (opts.method === "PUT") {
      writes.push(Object.keys(update).join(","));
      current = {
        ...current,
        ...update,
        draft: (update.title ?? current.title).startsWith("Draft: "),
      };
    }
    return Response.json(current);
  });
  const forge = mergeRequests(p);
  const draft = await Effect.runPromise(forge.publish(task, body));
  assert.equal(draft.number, 23);
  assert.equal(draft.url, instance + "/" + repo + "/-/merge_requests/23");
  assert.equal(draft.draft, true);
  task.pull = draft;
  assert.ok(current);
  current.title = "Draft: Edited by owner";
  current.description = "manual note\n" + body;
  const updated = await Effect.runPromise(forge.publish(task, pullBody(task, body, true), draft));
  assert.match(updated.body, /^manual note\n.*\nCloses #10/);
  const ready = await Effect.runPromise(forge.draft(updated, false));
  assert.equal(ready.draft, false);
  assert.equal(current.title, "Edited by owner");
  const withdrawn = await Effect.runPromise(forge.draft(ready, true));
  assert.equal(withdrawn.draft, true);
  assert.equal(current.title, "Draft: Edited by owner");
  assert.deepEqual(writes, ["create", "description", "title", "title"]);
});

test("doctor checks the GitLab project, feature access and inherited push permission without following redirects or exposing the token", async (t) => {
  const { p } = gitlabLab(t);
  const requests: string[] = [];
  let reply = () => Response.json(project);
  t.mock.method(globalThis, "fetch", async (input: string | URL, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get("PRIVATE-TOKEN"), token);
    assert.equal(options.redirect, "manual");
    requests.push(String(input));
    return reply();
  });
  const check = () => Effect.runPromise(diagnose(p));
  const ok = await check();
  assert.equal(ok.ok, true, JSON.stringify(ok.results));
  assert.deepEqual(requests, [api]);
  assert.match(JSON.stringify(ok.results), /GitLab.*推送/);
  reply = () => Response.json({ id: project.id, path_with_namespace: repo });
  const limited = (await check()).results.find((r) => r.name === "GitLab");
  assert.equal(limited?.warning, true);
  assert.match(limited!.message, /归档.*推送权限/);
  for (const patch of [
    { archived: true },
    { issues_enabled: false },
    { merge_requests_enabled: false },
    { permissions: { group_access: null, project_access: { access_level: 20 } } },
    { path_with_namespace: "other/demo" },
  ]) {
    reply = () => Response.json({ ...project, ...patch });
    assert.equal((await check()).ok, false);
  }
  reply = () => new Response(token, { status: 302, headers: { Location: "https://other.lan/" } });
  const bad = await check();
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes(token));
  assert.match(JSON.stringify(bad), /302/);
});

test("init distinguishes GitLab.com, private HTTPS prefixes and nonstandard SSH ports without contacting the host", (t) => {
  for (const [origin, instance, args] of [
    ["git@gitlab.com:Acme/Tools/Demo.git", "https://gitlab.com", []],
    ["git@GITLAB.COM:Acme/Tools/Demo.git", "https://gitlab.com", []],
    [
      "https://forge.lan:8443/office/Acme/Tools/Demo.git",
      "https://forge.lan:8443/office",
      ["--forge", "gitlab", "--repo", "Acme/Tools/Demo"],
    ],
    ["https://gitlab.com/Acme/Tools/Demo.git/", "https://gitlab.com", []],
    ["ssh://git@forge.lan:2222/Acme/Tools/Demo.git", "https://forge.lan", ["--forge", "gitlab"]],
    [
      "https://forge.lan:8443/office/Acme/Tools/Demo.git",
      "https://forge.lan:8443/office",
      ["--gitlab-url", "https://forge.lan:8443/office/"],
    ],
    [
      "git@forge.lan:Acme/Tools/Demo.git",
      "https://forge.lan:8443/office",
      ["--forge", "gitlab", "--gitlab-url", "https://forge.lan:8443/office"],
    ],
  ] as const) {
    const f = fixture(t);
    f.git("remote", "set-url", "origin", origin);
    const setup = JSON.parse(f.cli("init", "--json", ...args));
    assert.equal(setup.repo, "Acme/Tools/Demo");
    assert.equal(setup.forge, "gitlab");
    assert.equal(setup.gitlabUrl, instance);
    assert.equal(f.readConfig().gitlabUrl, instance);
  }
});

test("GitLab accepts SSH and HTTPS for the configured instance and rejects other fetch, push and rewritten URLs", async (t) => {
  const f = fixture(t);
  const remote = "https://forge.lan:8443/git/team/sub/demo.git";
  f.git("remote", "set-url", "origin", remote);
  f.cli("init", "--gitlab-url", "https://forge.lan:8443/git");
  const project = load(locate(f.repo));
  const validate = () => Effect.runPromise(validateRemote(project));
  assert.equal(await validate(), "origin");
  f.git("remote", "set-url", "--push", "origin", "ssh://git@forge.lan:2222/team/sub/demo.git");
  assert.equal(await validate(), "origin");
  for (const push of [
    "git@elsewhere.lan:team/sub/demo.git",
    "git@forge.lan:team/other/demo.git",
    "https://forge.lan/git/team/sub/demo.git",
    "https://forge.lan:8443/team/sub/demo.git",
    "git@forge.lan:../team/sub/demo.git",
    "ssh://git@fake@forge.lan/team/sub/demo.git",
    "https://token@forge.lan:8443/git/team/sub/demo.git",
  ]) {
    f.git("remote", "set-url", "--push", "origin", push);
    await assert.rejects(validate(), /GitLab.*不匹配/);
  }
  f.git("remote", "set-url", "--push", "origin", remote);
  f.git("config", "url.git@other.lan:.insteadOf", "https://forge.lan:8443/git/");
  await assert.rejects(validate(), /GitLab.*不匹配/);
});

test("a separate GitLab SSH hostname must be explicitly paired with the web instance", async (t) => {
  const f = fixture(t);
  f.git("remote", "set-url", "origin", "ssh://git@ssh.lan:2222/" + repo + ".git");
  const init = (...args: string[]) => f.invoke("init", "--json", ...args);
  assert.equal(init("--gitlab-url", instance).status, 1);
  assert.equal(init("--gitlab-ssh-host", "ssh.lan").status, 1);
  for (const host of ["https://ssh.lan", "git@ssh.lan", "ssh.lan:2222", "ssh.lan/path", "a b"])
    assert.equal(
      init("--gitlab-url", instance, "--gitlab-ssh-host", host, "--repo", repo).status,
      1,
    );
  const setup = JSON.parse(
    f.cli("init", "--json", "--gitlab-url", instance, "--gitlab-ssh-host", "SSH.LAN"),
  );
  assert.equal(setup.gitlabUrl, instance);
  assert.equal(setup.gitlabSshHost, "ssh.lan");
  assert.equal(setup.repo, repo);
  const project = load(locate(f.repo));
  const validate = () => Effect.runPromise(validateRemote(project));
  assert.equal(await validate(), "origin");
  for (const url of [instance + "/" + repo + ".git", "git@ssh.lan:" + repo + ".git"]) {
    f.git("remote", "set-url", "--push", "origin", url);
    assert.equal(await validate(), "origin");
  }
  for (const url of [
    "git@other.lan:" + repo,
    "https://ssh.lan:8443/git/" + repo,
    "git@ssh.lan:other/repo",
  ]) {
    f.git("remote", "set-url", "--push", "origin", url);
    await assert.rejects(validate(), /GitLab.*不匹配/);
  }
});

test("a same-named project on another forge cannot reuse the local queue or archived evidence", (t) => {
  const f = local(t, [ticket(19)]);
  f.cli("sync");
  f.configure({ forge: "gitlab", gitlabUrl: "https://forge.lan" });
  assert.deepEqual(JSON.parse(f.cli("status", "--json")), []);
  const audit = f.invoke("audit", "--json");
  assert.equal(audit.status, 1);
  assert.deepEqual(JSON.parse(audit.stdout).tasks, []);
});

test("GitLab config rejects ambiguous instance URLs and paths without weakening GitHub policy", (t) => {
  const f = fixture(t);
  const bad = (...args: string[]) =>
    assert.equal(f.invoke("init", "--json", ...args).status, 1, args.join(" "));
  for (const url of [
    "https://user:key@gitlab.com",
    "https://example.org/?token=X",
    "http://bad/a/../b",
    "https://host/#frag",
    "file:///tmp",
    "https://host/api/v4",
  ])
    bad("--repo", "a/b", "--gitlab-url", url);
  bad("--forge", "github", "--repo", "org/sub/project");
  bad("--forge", "github", "--repo", "org/project", "--gitlab-url", "https://gitlab.com");
  for (const name of [
    "team/../repo",
    "group/sub//project",
    "/sub/project",
    "nested/path/./project",
  ])
    bad("--forge", "gitlab", "--repo", name);
  const setup = JSON.parse(
    f.cli("init", "--forge", "gitlab", "--repo", "group/sub/project", "--json"),
  );
  assert.equal(setup.gitlabUrl, "https://gitlab.com");
});

const pull = {
  issue: 10,
  number: 23,
  head,
  base: "main",
  branch: mr.source_branch,
  body: mr.description,
  state: "open" as const,
  draft: true,
  mergedAt: null,
  url: instance + "/" + repo + "/-/merge_requests/23",
};
const pipeline = { id: 12345, iid: 88, sha: head, project_id: 73, status: "success" };

test("GitLab gates the latest MR head and named jobs, never a stale or unrelated green pipeline", async (t) => {
  const { p } = gitlabLab(t);
  let latest: unknown = null;
  let second = "pending";
  let details: object = {};
  const calls = routes(t, (path, query) => {
    if (path === "/merge_requests/23")
      return Response.json({ ...mr, head_pipeline: latest, ...details });
    assert.equal(path, "/pipelines/12345/jobs");
    if (query.get("page") === "1")
      return Response.json(
        [
          { id: 9, name: "unit", status: "success" },
          { id: 10, name: "optional", status: "failed", allow_failure: true },
        ],
        { headers: { Link: '<https://other.example/ignore?page=2>; rel="next"' } },
      );
    assert.equal(query.get("page"), "2");
    return Response.json([{ id: 11, name: "test:node", status: second }]);
  });
  const forge = gitlab({ ...p, requiredContexts: ["unit", "test:node"] });
  const ci = () => Effect.runPromise(forge.ci(pull));
  assert.equal(ciVerdict(await ci()).status, "pending");
  latest = { ...pipeline, sha: "f".repeat(40) };
  assert.equal(ciVerdict(await ci()).status, "pending");
  assert.ok(!calls.includes("/pipelines/12345/jobs"));
  latest = pipeline;
  const items = await ci();
  assert.equal(ciVerdict(items).status, "pending");
  assert.deepEqual(
    items.map((i) => i.link).sort(),
    ["jobs/11", "jobs/9", "pipelines/12345"].map((s) => instance + "/" + repo + "/-/" + s),
  );
  second = "success";
  assert.equal(ciVerdict(await ci()).status, "passed");
  second = "failed";
  assert.equal(ciVerdict(await ci()).status, "failed");
  second = "manual";
  assert.equal(ciVerdict(await ci()).status, "incomplete");
  latest = { ...pipeline, project_id: 88 };
  await assert.rejects(ci(), /项目/);
  latest = pipeline;
  for (const changes of [
    { source_project_id: 92 },
    { iid: 45 },
    { state: "closed" },
    { sha: "b".repeat(40) },
    { target_branch: "release" },
  ]) {
    details = changes;
    await assert.rejects(ci());
  }
});

test("GitLab polls share only project policy, classify non-success and reject absent CI visibility", async (t) => {
  const { p } = gitlabLab(t);
  let fields: object = {};
  const calls = routes(t, (path) => {
    if (path === "/pipelines/12345/jobs") return Response.json([]);
    assert.equal(path, "/merge_requests/23");
    return Response.json({ ...mr, ...fields });
  });
  const forge = gitlab(p);
  const check = await Effect.runPromise(forge.ciForPoll!);
  const read = () => Effect.runPromise(check(pull));
  await assert.rejects(read(), /流水线/);
  for (const [status, expected] of [
    ["created", "pending"],
    ["waiting_for_resource", "pending"],
    ["pending", "pending"],
    ["running", "pending"],
    ["scheduled", "pending"],
    ["canceled", "incomplete"],
    ["manual", "incomplete"],
    ["skipped", "incomplete"],
    ["unknown", "incomplete"],
    ["failed", "incomplete"],
    ["success", "passed"],
  ]) {
    fields = { pipeline: { ...pipeline, status } };
    assert.equal(ciVerdict(await read()).status, expected, status);
  }
  assert.equal(calls.filter((x) => x === "").length, 1);
  assert.equal(ciVerdict(await Effect.runPromise(forge.ci(pull))).status, "passed");
  assert.equal(calls.filter((x) => x === "").length, 2);
});

test("GitLab merged results must actually combine this tip with the current target branch", async (t) => {
  const { p } = gitlabLab(t);
  const merge = "e".repeat(40),
    base = "b".repeat(40);
  let parents = [base, head];
  routes(t, (path) => {
    if (path === "/merge_requests/23")
      return Response.json({
        ...mr,
        head_pipeline: {
          ...pipeline,
          sha: merge,
          source: "merge_request_event",
          ref: "refs/merge-requests/23/merge",
        },
      });
    if (path === "/repository/commits/" + merge)
      return Response.json({ id: merge, parent_ids: parents });
    assert.equal(path, "/repository/branches/main");
    return Response.json({ name: "main", commit: { id: base } });
  });
  const forge = gitlab(p);
  const read = async () => ciVerdict(await Effect.runPromise(forge.ci(pull))).status;
  assert.equal(await read(), "passed");
  parents = [base, "a".repeat(40)];
  assert.equal(await read(), "pending");
  parents = ["a".repeat(40), head];
  assert.equal(await read(), "pending");
});

test("GitLab can confirm an owner's merge without granting write access to their MR", async (t) => {
  const { p } = gitlabLab(t);
  const task = newTask(p, { ...ticket(10), state: "open" });
  task.createdAt = "2026-01-01T00:00:00Z";
  const manual = {
    ...mr,
    draft: false,
    state: "merged",
    merged_at: "2026-01-02T01:00:00Z",
    description: "Manual fix",
  };
  let data: object = manual;
  let matches = [manual];
  const writes: string[] = [];
  routes(t, (path, query, options) => {
    if (options.method !== "GET") writes.push(path);
    if (path === "/issues/10") return Response.json(issue(10));
    if (path === "/issues/10/links") return Response.json([]);
    if (path === "/merge_requests") {
      assert.equal(query.get("source_branch"), task.branch);
      return Response.json(matches);
    }
    assert.equal(path, "/merge_requests/23");
    return Response.json(data);
  });
  const forge = gitlab(p);
  const snapshot = () => Effect.runPromise(forge.snapshot([task], known(), true));
  for (const change of [
    { state: "opened", merged_at: null },
    { state: "closed", merged_at: null },
    { merged_at: task.createdAt },
    { merged_at: "invalid" },
    { target_branch: "next" },
    { source_branch: "unrelated" },
    { target_project_id: 101 },
    { source_project_id: 101 },
    { description: "<!-- ronde:issue-45 -->" },
    { iid: 24 },
  ]) {
    data = { ...manual, ...change };
    assert.deepEqual((await snapshot()).pulls, [], JSON.stringify(change));
  }
  data = manual;
  matches = [manual, { ...manual, iid: 24 }];
  assert.match((await snapshot()).pullErrors?.get(10) ?? "", /多个 MR/);
  matches = [manual];
  assert.equal((await snapshot()).pulls[0]?.state, "merged");
  task.phase = "publish";
  assert.equal((await snapshot()).pulls[0]?.state, "merged");
  await assert.rejects(Effect.runPromise(forge.find(task)), /非 Ronde/);
  data = { ...manual, state: "opened", merged_at: null };
  assert.match((await snapshot()).pullErrors?.get(10) ?? "", /非 Ronde/);
  assert.deepEqual(writes, []);
});

test("GitLab refuses to adopt fork branches, wrong IIDs, unmanaged or ambiguous MRs", async (t) => {
  const { p } = gitlabLab(t);
  const task = newTask(p, { ...ticket(10), state: "open" });
  let rows = [mr];
  let current: object = mr;
  const writes: string[] = [];
  routes(t, (path, _query, options) => {
    if (options.method !== "GET") writes.push(path);
    return Response.json(path === "/merge_requests" ? rows : current);
  });
  const forge = gitlab(p);
  const find = () => Effect.runPromise(forge.find(task));
  for (const changed of [
    { source_project_id: null },
    { source_project_id: 42 },
    { target_project_id: 42 },
    { source_branch: "feature" },
    { iid: 24 },
    { description: "owner note" },
    { description: "<!-- ronde:issue-11 -->" },
    { state: "merged", merged_at: null },
    { state: "opened", merged_at: "2022-01-01T00:00:00Z" },
  ]) {
    current = { ...mr, ...changed };
    await assert.rejects(find());
  }
  rows = [mr, { ...mr, iid: 24 }];
  await assert.rejects(find(), /多个 MR/);
  task.pull = pull;
  current = { ...mr, description: "Owner deleted marker" };
  const found = await find();
  assert.equal(found?.number, 23);
  await assert.rejects(Effect.runPromise(forge.draft(pull, false)), /证据/);
  current = { ...mr, sha: "d".repeat(40) };
  await assert.rejects(Effect.runPromise(forge.draft(pull, false)), /提交/);
  await assert.rejects(Effect.runPromise(forge.publish(task, "rewrite", pull)), /变化/);
  await assert.rejects(Effect.runPromise(forge.publish(task, "new")), /重建/);
  assert.deepEqual(writes, []);
});

test("GitLab scopes partial dependency failures and duplicate IIDs to affected issues and fails closed on broken page numbering", async (t) => {
  const { p } = gitlabLab(t);
  let malformed: Record<string, string> | undefined;
  routes(t, (path, query) => {
    const page = query.get("page");
    if (path === "/issues") {
      if (malformed) return Response.json([issue(9)], { headers: malformed });
      if (page === "1")
        return Response.json([issue(9), issue(10), issue(11)], { headers: { "x-next-page": "2" } });
      return Response.json([issue(9, "different")]);
    }
    if (path === "/issues/10/links") return new Response(token, { status: 403 });
    return Response.json([]);
  });
  const read = () => Effect.runPromise(gitlabIssues(p, [], known()));
  const result = await read();
  assert.equal(result.issueErrors.size, 2);
  assert.match(result.issueErrors.get(9)!, /重复/);
  assert.match(result.issueErrors.get(10)!, /403/);
  assert.ok(!result.issueErrors.get(10)!.includes(token));
  assert.equal(result.issues.get(11)?.blockers?.length, 0);
  for (const headers of [
    { "X-Next-Page": "3" },
    { "X-Page": "2" },
    { "X-Total-Pages": "bad" },
    { "X-Next-Page": "", "X-Total-Pages": "2" },
    { Link: "<https://other.lan/x?cursor=1>; rel=next" },
  ] as Record<string, string>[]) {
    malformed = headers;
    await assert.rejects(read(), /分页/);
  }
});

test("GitLab distinguishes an optional empty pipeline from required, missing, and unavailable CI", async (t) => {
  const { p } = gitlabLab(t);
  let data: unknown = { ...mr, head_pipeline: null };
  let code = 200;
  routes(t, () => Response.json(data, { status: code }), {
    ...project,
    only_allow_merge_if_pipeline_succeeds: false,
  });
  const check = async (requiredContexts: string[] = []) =>
    ciVerdict(await Effect.runPromise(gitlab({ ...p, requiredContexts }).ci(pull)));
  assert.equal((await check()).status, "passed");
  assert.equal((await check(["lint"])).status, "pending");
  data = { ...mr, head_pipeline: null, pipeline: { ...pipeline, status: "running" } };
  assert.equal((await check()).status, "pending");
  data = token;
  for (code of [408, 429, 500, 503, 403, 404]) {
    await assert.rejects(check(), (e) => {
      const err = e as { message: string; retryable?: boolean };
      assert.ok(!err.message.includes(token));
      assert.equal(!!err.retryable, ![403, 404].includes(code));
      return true;
    });
  }
});

test("a failing GitLab runner does not spend a code repair, a failing script does", async (t) => {
  const { p } = gitlabLab(t);
  let reason = "runner_system_failure";
  let optional = false;
  const forge = gitlab({ ...p, requiredContexts: ["unit"] });
  routes(t, (path) => {
    if (path === "/merge_requests/23")
      return Response.json({ ...mr, head_pipeline: { ...pipeline, status: "failed" } });
    return Response.json([
      { name: "unit", id: 88, status: "failed", failure_reason: reason, allow_failure: optional },
    ]);
  });
  const check = async () => ciVerdict(await Effect.runPromise(forge.ci(pull)));
  assert.equal((await check()).status, "incomplete");
  reason = "job_execution_timeout";
  assert.equal((await check()).status, "incomplete");
  reason = "script_failure";
  const verdict = await check();
  assert.equal(verdict.status, "failed");
  assert.match(verdict.summary, /unit/);
  optional = true;
  assert.equal((await check()).status, "failed", "explicitly required jobs still gate delivery");
  const withoutRequired = await Effect.runPromise(gitlab(p).ci(pull));
  assert.equal(ciVerdict(withoutRequired).status, "incomplete", "no confirmed blocking failure");
});

test("only a self-managed HTTP GitLab MR permits matching HTTP pipeline or job links", () => {
  const base = "http://host.lan:8080/gl/" + repo + "/-/";
  const pr = { ...pull, url: base + "merge_requests/23" };
  for (const path of ["pipelines/8", "jobs/24"]) {
    assert.equal(ciUrl(base + path), undefined);
    assert.equal(ciUrl(base + path, pr), base + path);
  }
  for (const path of ["jobs/8?secret", "../jobs/8", "jobs/8#frag", "jobs/1/extra"]) {
    assert.equal(ciUrl(base + path, pr), undefined);
  }
  assert.equal(ciUrl("http://other.lan/other/-/jobs/8", pr), undefined);
  const item = {
    name: "unit",
    link: base + "jobs/8",
    description: null,
    bucket: "pass" as const,
    state: "SUCCESS",
  };
  assert.equal(sameCiEvidence([item], [{ ...item, link: base + "jobs/9" }], pr), false);
});
