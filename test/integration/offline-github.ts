// Real gh binary, isolated configuration, static fake identity. The only
// HTTP transport is the test's private Unix socket. Git pushes target the
// fixture's local bare repository through a private Git transport.
import { schema, validate } from "@octokit/graphql-schema";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { fixtureTransport } from "../transport.ts";
import { entrypoint, type lab } from "../fixture.ts";
import type { offlineCodex } from "./provider.ts";
import type { Task } from "../../src/model.ts";
const exec = promisify(execFile);

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: null } };
export function page<T>(nodes: T[]): Page<T> {
  return { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
}

// gh asks the server which fields are available before constructing the
// status checks request. Use the published schema, not hard-coded feature flags.
function introspection(query: string) {
  const types = schema.json.__schema.types as { name: string; fields?: { name: string }[] }[];
  return Object.fromEntries(
    [...query.matchAll(/(\w+):\s*__type\(name:\s*"(\w+)"\)/g)].map(([, key, name]) => [
      key,
      { fields: types.find((t) => t.name === name)?.fields?.map((f) => ({ name: f.name })) ?? [] },
    ]),
  );
}

type Seed = { number: number; title: string; body: string; depends?: number[] };
export async function offlineGitHub(
  t: TestContext,
  f: ReturnType<typeof lab>,
  seeds: Seed[],
  provider?: Awaited<ReturnType<typeof offlineCodex>>,
  timeout = 90000,
) {
  const home = join(f.root, "gh-home");
  mkdirSync(home);
  const socket = join(f.root, "github.sock");
  writeFileSync(
    join(home, "config.yml"),
    "http_unix_socket: " + JSON.stringify(socket) + "\ntelemetry: disabled\nprompt: disabled\n",
  );
  const token = "ronde-offline-gh-fixture";
  const options = {
    cwd: f.repo,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ...provider?.env,
      ...fixtureTransport(f),
      GH_CONFIG_DIR: home,
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_PROMPT_DISABLED: "1",
      GH_TOKEN: token,
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  };
  const config = await exec("gh", ["config", "get", "http_unix_socket"], options);
  assert.equal(config.stdout.trim(), socket);

  const rows = seeds.map(({ number, title, body, depends = [] }, i) => {
    const issue = {
      number,
      title,
      body,
      state: "OPEN",
      updatedAt: "2026-01-01T00:00:00Z",
      labels: page([{ name: "pick-me" }]),
      blockedBy: page(
        depends.map((number) => ({ number, repository: { nameWithOwner: "dev/notes" } })),
      ),
      closedByPullRequestsReferences: page([]),
    };
    const branch = "ronde/issue-" + number;
    const remoteHead = () => f.git("--git-dir", f.remote, "rev-parse", branch);
    const pr = {
      id: "PR_test_" + number,
      number: 42 + i,
      head: { ref: branch, sha: "", repo: { full_name: "dev/notes" } },
      base: { ref: "main" },
      body: "",
      html_url: "https://github.com/dev/notes/pull/" + (42 + i),
      state: "open",
      draft: true,
      merged_at: null as string | null,
    };
    return { issue, pr, branch, remoteHead, changes: [] as string[], created: 0 };
  });
  function rowById(id: unknown) {
    const row = rows.find((r) => r.pr.id === id);
    assert.ok(row?.created, "unknown PR id " + String(id));
    return row;
  }
  let checks: "waiting" | "passed" | "none" = "waiting";
  let conclusion = "SUCCESS",
    external = "SUCCESS";
  const errors: unknown[] = [];
  const queries = { required: 0, statuses: 0 };
  let interrupted = false;
  let unavailablePR: string | undefined;
  let policyThrottled = false;
  function graph(query: string, variables: Record<string, any>) {
    if (query.includes("__type(")) return introspection(query);
    if (
      query.includes("SelectedIssues") ||
      query.includes("ReferencedIssue") ||
      query.includes("RequiredChecks")
    ) {
      assert.deepEqual(
        validate(query).map((e) => e.message),
        [],
      );
      assert.equal(variables.owner, "dev");
      assert.equal(variables.name, "notes");
      if (query.includes("SelectedIssues")) {
        assert.equal(variables.label, "pick-me");
        return {
          repository: {
            issues: page(
              rows
                .map((r) => r.issue)
                .filter((issue) => issue.state === "OPEN" && issue.labels.nodes.length),
            ),
          },
        };
      }
      if (query.includes("ReferencedIssue")) {
        const issue = rows.find((r) => r.issue.number === variables.number)?.issue;
        assert.ok(issue, "unknown issue " + String(variables.number));
        return { repository: { issue } };
      }
      queries.required++;
      assert.equal(variables.ref, "refs/heads/main");
      return {
        repository: {
          ref: {
            branchProtectionRule:
              checks === "none"
                ? null
                : {
                    requiresStatusChecks: true,
                    requiredStatusCheckContexts: ["test", "external"],
                  },
            rules: page([]),
          },
        },
      };
    }
    if (query.includes("PullRequestByNumber")) {
      const row = rows.find((r) => r.pr.number === variables.pr_number);
      assert.ok(row?.created, "unknown PR number");
      const { pr, branch } = row;
      return {
        repository: {
          pullRequest: {
            number: pr.number,
            id: pr.id,
            isDraft: pr.draft,
            state: "OPEN",
            headRefName: branch,
          },
        },
      };
    }
    if (query.includes("PullRequestStatusChecks")) {
      queries.statuses++;
      rowById(variables.id);
      const contexts = page([
        {
          __typename: "CheckRun",
          name: "test",
          status: "COMPLETED",
          conclusion,
          detailsUrl: "https://example.invalid/tests",
          isRequired: checks !== "none",
          checkSuite: { workflowRun: { event: "pull_request", workflow: { name: "Build" } } },
        },
        {
          __typename: "StatusContext",
          context: "external",
          state: checks === "waiting" ? "PENDING" : external,
          isRequired: checks !== "none",
          description: "external fixture",
          targetUrl: "https://example.invalid/external",
        },
        {
          __typename: "StatusContext",
          context: "optional",
          state: "FAILURE",
          isRequired: false,
          description: "optional warning",
          targetUrl: "https://example.invalid/optional",
        },
      ]);
      return {
        node: { statusCheckRollup: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } },
      };
    }
    for (const op of ["markPullRequestReadyForReview", "convertPullRequestToDraft"]) {
      if (!query.includes(op)) continue;
      const { pr, changes } = rowById(variables.input.pullRequestId);
      changes.push(op);
      pr.draft = op === "convertPullRequestToDraft";
      return { [op]: { pullRequest: { id: pr.id } } };
    }
    throw Error("Unexpected query " + query);
  }

  const server = createServer(async (req, res) => {
    const send = (body: unknown, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };
    try {
      assert.ok(req.headers.authorization?.endsWith(token), "expected the temporary gh identity");
      const link = new URL(req.url!, "http://localhost");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const input = raw ? JSON.parse(raw) : {};
      if (link.pathname === "/graphql") {
        assert.equal(req.method, "POST");
        if (
          unavailablePR &&
          input.query.includes("PullRequestStatusChecks") &&
          input.variables.id === unavailablePR
        ) {
          unavailablePR = undefined;
          return send({ message: "temporarily unavailable" }, 503);
        }
        if (policyThrottled && input.query.includes("RequiredChecks")) {
          policyThrottled = false;
          return send({ errors: [{ type: "RATE_LIMITED", message: "temporary quota exceeded" }] });
        }
        if (interrupted && input.query.includes("SelectedIssues")) {
          interrupted = false;
          return send({
            errors: [{ type: "SERVICE_UNAVAILABLE", message: "temporary test outage" }],
          });
        }
        return send({ data: graph(input.query, input.variables ?? {}) });
      }
      if (link.pathname === "/repos/dev/notes") {
        assert.equal(req.method, "GET");
        return send({
          full_name: "dev/notes",
          has_issues: true,
          archived: false,
          permissions: { push: true },
        });
      }
      if (link.pathname === "/repos/dev/notes/pulls") {
        const row = rows.find((r) =>
          req.method === "GET"
            ? link.searchParams.get("head") === "dev:" + r.branch
            : input.head === r.branch,
        );
        assert.ok(row, "unexpected PR source");
        const { pr, branch, remoteHead } = row;
        if (req.method === "GET") {
          assert.equal(link.searchParams.get("state"), "all");
          return send(row.created ? [pr] : []);
        }
        assert.equal(req.method, "POST");
        assert.equal(++row.created, 1);
        assert.equal(input.draft, true);
        assert.equal(input.head, branch);
        assert.equal(input.base, "main");
        assert.ok(input.body.includes("<!-- ronde:issue-" + row.issue.number + " -->"));
        pr.head.sha = remoteHead();
        pr.body = input.body;
        return send(pr, 201);
      }
      const row = rows.find((r) => link.pathname === "/repos/dev/notes/pulls/" + r.pr.number);
      assert.ok(row?.created, "unexpected endpoint " + link.pathname);
      const { pr, remoteHead } = row;
      if (req.method === "PATCH") pr.body = input.body;
      else assert.equal(req.method, "GET");
      pr.head.sha = remoteHead();
      return send(pr);
    } catch (e) {
      errors.push(e);
      send({ message: String(e) }, 500);
    }
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(() => {
    server.close();
  });

  const json = async <A = Task[]>(...args: string[]) => {
    const response = await exec(process.execPath, [entrypoint, ...args, "--json"], options);
    if (errors.length) throw errors[0];
    if (provider) assert.deepEqual(provider.unexpected, []);
    return JSON.parse(response.stdout) as A;
  };
  const doctor = await json<{ ok: boolean }>("doctor");
  assert.ok(doctor.ok, JSON.stringify(doctor));
  assert.equal(f.requests().length, 0);
  return {
    rows,
    queries,
    errors,
    env: options.env,
    json,
    result: (run: string, context = "SUCCESS") => {
      conclusion = run;
      external = context;
    },
    check: (state: typeof checks) => {
      checks = state;
    },
    interruptStatus: (id: string) => {
      unavailablePR = id;
    },
    throttleRules: () => {
      policyThrottled = true;
    },
    pauseOnce: () => {
      interrupted = true;
    },
  };
}
