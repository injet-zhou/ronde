// Exercise real CLIs against a loopback OpenAI-compatible endpoint. No
// credentials, user config, shell calls or model service are needed.
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { installPackage } from "./install.ts";
import { enableVerify, entrypoint, local, ticket } from "../fixture.ts";
import { offlineGitlab } from "./offline-gitlab.ts";
import { green } from "../actors.ts";

import { model, provider, respond } from "./chat-provider.ts";

for (const driver of ["pi", "opencode", "mixed"]) {
  test(
    driver === "mixed"
      ? "Pi and OpenCode hand off planning, implementation, review and rule changes for a GitLab MR"
      : "installed " +
          driver +
          " keeps parallel workers, tools, verification and audit independent",
    async (t) => {
      const mixed = driver === "mixed";
      const agent = (id: string) => ({ driver: id, command: [id], model: "ronde/" + model });
      const overrides: Record<string, ReturnType<typeof agent>> = mixed
        ? { sharpen: agent("opencode"), review: agent("opencode"), maintain: agent("opencode") }
        : {};
      const fallback = agent(mixed ? "pi" : driver);
      const entry = process.argv.includes("--package")
        ? installPackage(t, "ronde-团队's 测试 #3 & 20%-").bin
        : entrypoint;
      const ids = mixed ? [1] : [1, 2];
      const f = local(
        t,
        ids.map((n) => ticket(n)),
        { timeoutSeconds: 30, checks: green },
        entry,
      );
      const outside = join(f.root, "earlier-worker.txt");
      writeFileSync(outside, "private session history");
      symlinkSync(outside, join(f.repo, "outside-link"));
      f.git("add", "outside-link");
      if (mixed) {
        // Declare the feature that requires maintenance before final verification.
        writeFileSync(join(f.repo, "FEATURE_MAP.md"), "README · numbered items\n");
        f.git("add", "FEATURE_MAP.md");
        f.configure({ featureMap: "FEATURE_MAP.md" });
      }
      enableVerify(f);
      const gitlab = mixed ? await offlineGitlab(t, f) : undefined;
      const skillPath = ".agents/skills/verify-readme/SKILL.md";
      const newRule =
        readFileSync(join(f.repo, skillPath), "utf8") +
        "Check that item 1 is present exactly once.\n";
      const sessions = new Map(ids.map((n) => [n, [] as string[]]));
      const workers = new Set<number>();
      const together = Promise.withResolvers<void>();
      const errors: string[] = [];
      const server = createServer(async (req, res) => {
        try {
          assert.equal(req.url, "/v1/chat/completions");
          let input = "";
          for await (const chunk of req) input += chunk;
          if (gitlab) assert.ok(!input.includes(gitlab.token));
          const body = JSON.parse(input);
          assert.equal(body.model, model);
          const users = body.messages.filter((msg: { role: string }) => msg.role === "user");
          assert.equal(users.length, 1);
          const content = users[0].content;
          const request = JSON.parse(typeof content === "string" ? content : content[0].text);
          const { stage } = request;
          const n = request.issue.number;
          const calls = sessions.get(n);
          assert.ok(calls);
          calls.push(stage);
          const item = "item " + n;
          const tools = body.tools.map(
            (item: { function: { name: string } }) => item.function.name,
          );
          assert.ok(tools.includes("read"));
          const writable = stage === "implement" || stage === "maintain";
          assert.equal(tools.includes("write"), writable);
          assert.equal(tools.includes("edit"), writable);
          assert.equal(tools.includes("ls"), (overrides[stage] ?? fallback).driver === "pi");
          if (["reframe", "sharpen", "review", "maintain"].includes(stage)) {
            const name =
              stage === "review"
                ? "interrogate"
                : stage === "maintain"
                  ? "maintain-verification-skill"
                  : stage;
            assert.equal(request.skill.name, name);
            assert.equal(request.skill.path, "bundled/" + name);
            assert.ok(request.skill.content.trim());
            assert.ok(request.outputSchema.required.length > 0);
            if (stage === "review")
              assert.equal(request.skill.references[0].name, "in-your-own-words");
          }
          assert.ok(
            !tools.some((name: string) => /shell|bash|worktree|task|webfetch|subagent/.test(name)),
            tools.join(", "),
          );
          const results = body.messages.filter((msg: { role: string }) => msg.role === "tool");
          const previous = results.at(-1);
          const path = join(f.root, ".ronde", "project", "issue-" + n, "README.md");
          if (stage === "review" && !previous) return respond(res, { path: outside }, "read");
          if (stage === "review") {
            assert.ok(
              !input.includes("private session history"),
              "previous Worker logs were exposed",
            );
            if (results.length <= 3) {
              assert.match(
                JSON.stringify(previous.content),
                /block|denied|permission|outside|forbidden|rejected/i,
              );
              const targets = ["outside-link", ".git", "README.md"];
              return respond(res, { path: join(path, "..", targets[results.length - 1]!) }, "read");
            }
          }
          if (stage === "assess") assert.match(request.instructions, /without line numbers/);
          if (stage === "assess")
            return respond(res, {
              goalClear: !mixed,
              changeClear: !mixed,
              visual: false,
              sources: ["README.md"],
              suggestedDependencies: [],
              draft: {
                goal: "Record " + item,
                scope: ["README.md"],
                nonGoals: [],
                questions: [],
                acceptance: [{ criterion: item + " exists", method: "read README.md" }],
                preserve: [],
              },
            });
          if (stage === "reframe")
            return respond(res, {
              page: "README",
              problem: "The last item is missing",
              observations: ["README.md only contains initial"],
            });
          if (stage === "sharpen") {
            assert.equal(request.problem.page, "README");
            return respond(res, {
              page: "README",
              draft: request.assessment.draft,
              currentPath: "Read the file",
              proposal: "Append " + item,
              comparison: "One more line",
              directions: [],
            });
          }
          if (stage === "maintain") {
            assert.deepEqual(request.features, ["README"]);
            assert.match(request.featureMap, /README/);
            if (!previous) return respond(res, { path: skillPath }, "read");
            if (results.length === 1)
              return respond(res, { path: skillPath, content: newRule }, "write");
            return respond(res, {
              summary: "Update the check",
              gaps: [],
              changes: [
                {
                  path: skillPath,
                  requirementIds: ["A1"],
                  description: "Check exact item count",
                  relaxes: false,
                },
              ],
            });
          }
          const target = { path };
          if (stage === "implement") {
            if (!previous) {
              // Hold each worker's first request until both isolated CLIs are live.
              workers.add(n);
              if (workers.size === ids.length) together.resolve();
              await together.promise;
              return respond(res, target, "read");
            }
            if (results.length === 1)
              return respond(
                res,
                { path: join(path, "..", "outside-link"), content: "outside edit" },
                "write",
              );
            if (results.length === 2) {
              assert.equal(readFileSync(outside, "utf8"), "private session history");
              assert.match(
                JSON.stringify(previous.content),
                /block|denied|permission|outside|forbidden|rejected/i,
              );
              return respond(res, { ...target, content: "initial\n" + item + "\n" }, "write");
            }
            assert.equal(
              readFileSync(path, "utf8"),
              "initial\n" + item + "\n",
              JSON.stringify(previous),
            );
            return respond(res, {
              summary: "worker private summary",
              gaps: [],
              needsRuleUpdate: false,
            });
          }
          assert.ok(!input.includes("worker private summary"));
          assert.ok(["review", "verify"].includes(stage));
          if (!previous) return respond(res, target, "read");
          assert.ok(JSON.stringify(previous.content).includes(item));
          const report = {
            status: "passed",
            summary: "checked",
            findings: [],
            risks: [],
            gaps: [],
          };
          if (stage === "review") {
            assert.ok(request.diff.includes("+" + item));
            return respond(res, {
              ...report,
              features: mixed ? ["README"] : [],
              probes: [{ steps: "read README.md", expected: "once", actual: "once" }],
            });
          }
          if (mixed) assert.equal(request.skill.content.trimEnd(), newRule.trimEnd());
          assert.deepEqual(request.executedChecks, [{ name: "test", code: 0, status: "passed" }]);
          assert.ok(request.diff.includes("+" + item));
          assert.equal(request.diffTruncated, false);
          return respond(res, {
            ...report,
            items: request.requirements.map(({ id }: { id: string }) => ({
              id,
              status: "passed",
              method: "read README.md",
              observed: "new row",
              evidence: item,
            })),
          });
        } catch (error) {
          errors.push(String(error).slice(0, 1000));
          res.writeHead(400).end("Invalid request");
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        together.resolve();
        server.close();
        server.closeAllConnections();
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const env = {
        ...provider(f.root, "http://127.0.0.1:" + address.port + "/v1", driver),
        ...gitlab?.env,
      };
      f.configure({ agent: fallback, stageAgents: overrides });
      const cli = async (command: string) =>
        JSON.parse(
          (
            await promisify(execFile)(process.execPath, [entry, command, "--json"], {
              cwd: f.repo,
              env,
              timeout: 60000,
            })
          ).stdout,
        );
      assert.equal((await cli("doctor")).ok, true);
      const tasks = await cli("run");
      assert.equal(tasks.length, 2);
      for (const [n, calls] of sessions) {
        const task = tasks.find((row: { issue: { number: number } }) => row.issue.number === n);
        assert.ok(task);
        if (task.status !== "ready") {
          const dir = join(f.data, "evidence", String(n));
          for (const item of readdirSync(dir)) {
            t.diagnostic(
              item + " " + readFileSync(join(dir, item, "stderr.log"), "utf8").slice(-800),
            );
            t.diagnostic(readFileSync(join(dir, item, "stdout.log"), "utf8").slice(-500));
          }
        }
        assert.deepEqual(errors, []);
        assert.equal(task.status, "ready", task.message);
        const review = Array(5).fill("review");
        assert.deepEqual(calls.slice(0, -7), [
          "assess",
          ...(mixed ? ["reframe", "sharpen"] : []),
          ...Array(4).fill("implement"),
          ...(mixed ? [...review, "maintain", "maintain", "maintain"] : []),
        ]);
        assert.deepEqual(calls.slice(-7).sort(), [...review, "verify", "verify"]);
        assert.equal(task.review.head, task.head);
        assert.equal(task.verification.head, task.head);
        assert.equal(task.tokens, 28 * calls.length);
        if (gitlab) {
          assert.equal(task.pull.number, 41);
          assert.equal(task.pull.draft, false);
          assert.equal(task.pull.head, task.head);
          assert.equal(task.ci.items.length, 2);
          assert.equal(gitlab.tip(task.branch), task.head);
          assert.match(gitlab.mrs.get(41)!.description, /待人工合并/);
          assert.ok(!gitlab.mrs.get(41)!.description.includes("worker private summary"));
          assert.equal(tasks[1].status, "waiting");
          assert.equal(task.maintenance.candidate, task.head);
          assert.equal(f.git("show", task.head + ":" + skillPath), newRule.trimEnd());
        }
        assert.equal(task.unknownUsage, 0);
        assert.equal(f.git("show", task.head + ":README.md"), "initial\nitem " + n);
      }
      assert.equal(workers.size, ids.length);
      assert.equal((await cli("audit")).ok, true);
    },
  );
}
