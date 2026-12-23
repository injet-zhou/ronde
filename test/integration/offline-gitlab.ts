import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { local } from "../fixture.ts";
import { fixtureTransport } from "../transport.ts";

type MergeRequest = {
  iid: number;
  title: string;
  description: string;
  source_branch: string;
  target_branch: string;
  state: "opened" | "merged";
  draft: boolean;
  merged_at: string | null;
};

// A local, paginated REST v4 project. The owner alone can merge an MR by
// advancing the bare Git repository and updating the corresponding record.
export async function offlineGitlab(t: TestContext, f: ReturnType<typeof local>, tls = false) {
  const project = "org/engineering/manual";
  const token = "glpat-synthetic-local-token";
  const api = "/internal/gitlab/api/v4/projects/" + encodeURIComponent(project);
  const mrs = new Map<number, MergeRequest>();
  const calls: string[] = [];
  const network = { dropLinks: 0, lostCreate: false, hideNew: false, unavailableJobs: 0 };
  const errors: unknown[] = [];
  const pipeline = { status: "success", failedHead: undefined as string | undefined, rerun: false };
  const tip = (branch: string) => f.git("--git-dir", f.remote, "rev-parse", branch);
  const issue = (iid: number) => ({
    project_id: 18,
    iid,
    id: 1000 + iid,
    title: "Task " + iid,
    description: "Update item " + iid,
    state: mrs.get(iid + 40)?.state === "merged" ? "closed" : "opened",
    labels: ["pick-me"],
  });
  const remote = (mr: MergeRequest) => {
    const sha = tip(mr.source_branch);
    if (mr.iid === 41 && pipeline.failedHead && sha !== pipeline.failedHead)
      pipeline.status = "success";
    return {
      ...mr,
      id: mr.iid + 1000,
      source_project_id: 18,
      target_project_id: 18,
      sha,
      head_pipeline: { id: mr.iid + 800, project_id: 18, sha, status: pipeline.status },
    };
  };
  const cert = join(f.root, "loopback.crt");
  const key = join(f.root, "loopback.key");
  if (tls)
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "pipe" },
    );
  const server = tls
    ? createTlsServer({ cert: readFileSync(cert), key: readFileSync(key) })
    : createServer();
  server.on("request", async (req, res) => {
    const send = (data: unknown, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      assert.equal(req.headers["private-token"], token);
      const url = new URL(req.url!, "http://127.0.0.1");
      assert.ok(url.pathname.startsWith(api), url.pathname);
      const path = url.pathname.slice(api.length);
      const method = req.method!;
      calls.push(method + " " + path);
      const params = url.searchParams;
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
      if (method === "GET") {
        if (!path)
          return send({
            id: 18,
            path_with_namespace: project,
            archived: false,
            only_allow_merge_if_pipeline_succeeds: true,
            permissions: { project_access: { access_level: 30 } },
          });
        if (path === "/issues") {
          assert.equal(params.get("labels"), "pick-me");
          assert.equal(params.get("state"), "opened");
          const first = issue(1);
          if (first.state === "opened" && params.get("page") === "1") {
            res.setHeader("X-Next-Page", "2");
            return send([first]);
          }
          return send([issue(2)]);
        }
        if (/^\/issues\/[12]$/.test(path)) return send(issue(Number(path.at(-1))));
        if (path === "/issues/1/links") return send([]);
        if (path === "/issues/1/closed_by")
          return send(
            [...mrs.values()].filter((mr) => mr.description.includes("Closes #1")).map(remote),
          );
        if (path === "/issues/2/closed_by") return send([]);
        if (path === "/issues/2/links") {
          if (network.dropLinks > 0) {
            network.dropLinks--;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.write("[");
            setImmediate(() => res.destroy());
            return;
          }
          return send([{ ...issue(1), link_type: "is_blocked_by" }]);
        }
        if (path === "/merge_requests") {
          if (network.hideNew) return send([]);
          const branch = params.get("source_branch");
          return send([...mrs.values()].filter((row) => row.source_branch === branch).map(remote));
        }
        if (path === "/pipelines/841/jobs" && network.unavailableJobs > 0) {
          network.unavailableJobs--;
          return send({}, 503);
        }
        if (/^\/pipelines\/84[12]\/jobs$/.test(path))
          return send([
            {
              id: 704,
              name: "lint",
              status: pipeline.status,
              failure_reason: pipeline.status === "failed" ? "script_failure" : null,
            },
          ]);
      }
      if (path === "/merge_requests" && method === "POST") {
        const issue = Number(body.source_branch.match(/^ronde\/issue-([12])$/)?.[1]);
        const iid = issue + 40;
        assert.ok(issue);
        assert.equal(body.target_branch, "main");
        assert.equal(mrs.has(iid), false);
        assert.match(body.title, /^Draft: /);
        assert.ok(body.description.includes("Closes #" + issue));
        assert.ok(!body.description.includes(token));
        const created = { ...body, iid, state: "opened", draft: true, merged_at: null };
        mrs.set(iid, created);
        if (network.lostCreate) {
          network.hideNew = true;
          return send({}, 502);
        }
        return send(remote(created), 201);
      }
      if (/^\/merge_requests\/\d+$/.test(path)) {
        const mr = mrs.get(Number(path.split("/").at(-1)))!;
        assert.ok(mr);
        if (method === "PUT") {
          assert.equal(mr.state, "opened");
          assert.equal(Object.keys(body).length, 1);
          if ("title" in body) {
            mr.title = body.title;
            mr.draft = body.title.startsWith("Draft: ");
            if (!mr.draft && pipeline.rerun) {
              pipeline.status = "pending";
              pipeline.rerun = false;
            }
          } else {
            assert.equal(typeof body.description, "string");
            mr.description = body.description;
          }
        } else assert.equal(method, "GET");
        return send(remote(mr));
      }
      assert.fail(method + " " + path);
    } catch (error) {
      errors.push(error);
      send({}, 400);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const instance = (tls ? "https" : "http") + "://127.0.0.1:" + address.port + "/internal/gitlab";
  const sshHost = "ssh.gitlab.test";
  f.configure({
    forge: "gitlab",
    repo: project,
    gitlabUrl: instance,
    gitlabSshHost: sshHost,
    requiredContexts: ["lint"],
  });
  const env = {
    ...fixtureTransport(f, sshHost, project),
    GITLAB_TOKEN: token,
    ...(tls ? { NODE_EXTRA_CA_CERTS: cert } : {}),
  };
  Object.assign(f.env, env);
  return { env, token, project, instance, sshHost, calls, tip, pipeline, mrs, network };
}
