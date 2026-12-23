import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { installPackage, openWorkbench } from "./install.ts";
import { green, review, verification, worker } from "../actors.ts";
import { enableVerify, entrypoint, lab } from "../fixture.ts";
import { offlineGitlab } from "./offline-gitlab.ts";

for (const source of ["task branch", "closing reference", "reference on an open issue"]) {
  test("sync confirms a manual MR after implementation failed · " + source, async (t) => {
    const f = lab(t, [], { checks: green });
    const { mrs, calls, tip } = await offlineGitlab(t, f);
    const cli = async (action: string) => {
      const result = await promisify(execFile)(process.execPath, [entrypoint, action, "--json"], {
        cwd: f.repo,
        env: f.env,
        timeout: 30000,
      });
      return JSON.parse(result.stdout);
    };
    const [failed, blocked] = await cli("run");
    assert.equal(failed.phase, "implement");
    assert.equal(failed.status, "incomplete", failed.message);
    assert.equal(blocked.status, "waiting");
    assert.equal(mrs.size, 0);
    const closes = source === "closing reference";
    const branch = source === "task branch" ? failed.branch : "owner/fix";
    writeFileSync(join(failed.worktree, "README.md"), "initial\nmanual fix\n");
    f.git("-C", failed.worktree, "commit", "-qam", "manual fix");
    f.git("-C", failed.worktree, "push", "-q", "origin", "HEAD:refs/heads/" + branch);
    if (!closes) f.cli("retry", "1");
    const iid = closes ? 41 : 43;
    const merged_at = new Date().toISOString();
    mrs.set(iid, {
      iid,
      state: "merged",
      merged_at,
      source_branch: branch,
      target_branch: "main",
      title: "Owner's change",
      draft: false,
      description: source === "task branch" ? "Manual fix" : "Closes #1",
    });
    f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", tip(branch));
    if (closes) {
      const original = mrs.get(iid)!;
      mrs.set(iid, { ...original, description: "Closes #1\n<!-- ronde:issue-99 -->" });
      const [conflict, waiting] = await cli("sync");
      assert.match(conflict.message, /标记属于其他任务/);
      assert.equal(conflict.pull, undefined);
      assert.equal(waiting.status, "waiting");
      mrs.set(iid, original);
    }
    if (source === "task branch" && process.argv.includes("--browser")) {
      const { url } = await openWorkbench(t, entrypoint, f.repo, f.env, "--manage");
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
      page.setDefaultTimeout(8000);
      await page.goto(url + "#task/1");
      const badge = page.locator("#detail-top .badge");
      await badge.getByText("待处理").waitFor();
      await page.locator("[data-do=run-menu]").click();
      await page.locator("#popover [data-job=sync]").click();
      await page.getByRole("button", { name: "确认同步仓库" }).click();
      await badge.getByText("已合并").waitFor();
      await page.locator('.task-node[data-id="1"] .badge.done').waitFor();
      const link = page.getByRole("link", { name: "打开 MR" });
      await link.waitFor();
      assert.ok((await link.getAttribute("href"))?.endsWith("/merge_requests/" + iid));
    }
    const [done, next] = await cli("sync");
    assert.equal(done.status, "done", done.message);
    assert.equal(done.issue.state, closes ? "closed" : "open");
    assert.equal(done.pull.number, iid);
    assert.equal(done.pull.branch, branch);
    assert.equal(done.pull.head, tip("main"));
    assert.equal(done.mergedAt, merged_at);
    assert.ok(done.mergeWarning);
    assert.equal(done.verification, undefined);
    assert.equal(next.status, "queued", next.message);
    const [again, released] = await cli("sync");
    assert.equal(again.revision, done.revision);
    assert.equal(released.status, "queued");
    assert.ok(calls.every((call) => call.startsWith("GET ")));
    const audit = JSON.parse(f.invoke("audit", "1", "--json").stdout);
    assert.equal(audit.empty, 1);
    assert.equal(audit.affected, 0);
  });
}

test("an MR without verifySkill still waits for GitLab CI and reports exactly what was skipped", async (t) => {
  const f = lab(t, [], { checks: green });
  const { pipeline, mrs } = await offlineGitlab(t, f);
  f.setup(worker + review);
  const run = async () => {
    const result = await promisify(execFile)(
      process.execPath,
      [entrypoint, "run", "--issue", "1", "--json"],
      { cwd: f.repo, env: f.env, timeout: 30000 },
    );
    return JSON.parse(result.stdout)[0];
  };
  pipeline.status = "running";
  const pending = await run();
  assert.equal(pending.status, "pending", pending.message);
  assert.equal(pending.verification.status, "skipped");
  assert.equal(pending.pull.draft, true);
  pipeline.status = "success";
  const ready = await run();
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, pending.pull.number);
  const mr = mrs.get(ready.pull.number)!;
  assert.equal(mr.draft, false);
  assert.match(
    mr.description,
    /仓库检查[\s\S]*远端必需检查[\s\S]*lint[\s\S]*独立审查[\s\S]*已跳过独立验收/,
  );
  assert.doesNotMatch(mr.description, /验收通过|验收证据/);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review"],
  );
  assert.equal(JSON.parse(f.cli("audit", "1", "--json")).ok, true);
});

// Exercise the real Git transport, HTTP client and controller in separate
// processes. A real GitLab instance and user credentials are never contacted.
test("self-managed GitLab from labelled issues through MR checks, withdrawal, merge and dependent delivery", async (t) => {
  const entry = process.argv.includes("--package")
    ? installPackage(t, "ronde-团队's 测试 #3 & 20%-").bin
    : entrypoint;
  const f = lab(t, [], {}, entry);
  const original = f.git("--git-dir", f.remote, "rev-parse", "main");
  const tls = process.argv.includes("--tls");
  const { token, project, instance, sshHost, calls, tip, pipeline, mrs, network } =
    await offlineGitlab(t, f, tls);
  pipeline.status = "running";
  f.env.CI_JOB_TOKEN = "synthetic-job";
  const guard =
    'if(process.env.GITLAB_TOKEN||process.env.GLAB_TOKEN||process.env.CI_JOB_TOKEN)throw Error("GitLab token leaked");';
  const model = "opencode-go/deepseek-v4.1-flash";
  f.configure({
    stageTimeoutSeconds: { maintain: 3600 },
    stageAgents: {
      reframe: { driver: "pi", command: [process.execPath, "do-not-display"], model },
      sharpen: { driver: "opencode", command: [process.execPath, "do-not-display"], model },
    },
    checks: [{ name: "test", command: [process.execPath, "-e", guard] }],
  });
  f.setup(
    guard +
      `
    if(stage==="implement"&&request.feedback?.stage==="ci"){
      if(!request.feedback.summary.includes("lint"))throw Error("missing pipeline feedback");
      appendFileSync("README.md","lint fixed\\n");
      reply({summary:"Fixed lint",gaps:[]});
    }
  ` +
      worker +
      review +
      verification,
  );
  enableVerify(f);
  const base = tip("main");
  assert.notEqual(base, original);
  const cli = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, [entry, ...args, "--json"], {
      cwd: f.repo,
      env: f.env,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.ok(!result.stdout.includes(token));
    return JSON.parse(result.stdout);
  };
  const expectDiagnostic = (reason: RegExp) =>
    assert.rejects(cli("doctor"), (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stdout ?? "", reason);
      assert.ok(!error.stdout?.includes(token));
      return true;
    });
  if (tls) {
    assert.ok(instance.startsWith("https://"));
    const trusted = f.env.NODE_EXTRA_CA_CERTS;
    delete f.env.NODE_EXTRA_CA_CERTS;
    await expectDiagnostic(/TLS/);
    f.env.NODE_EXTRA_CA_CERTS = trusted;
  }
  delete f.env.GITLAB_TOKEN;
  delete f.env.GLAB_TOKEN;
  await expectDiagnostic(/GITLAB_TOKEN/);
  assert.equal(calls.length, 0);
  f.env.GLAB_TOKEN = token;
  assert.equal((await cli("doctor")).ok, true);
  f.env.GLAB_TOKEN = "glpat-unused";
  f.env.GITLAB_TOKEN = token;
  assert.equal((await cli("doctor")).ok, true);
  const [start, blocked] = await cli("sync");
  assert.equal(start.status, "queued");
  assert.equal(blocked.status, "waiting");
  assert.match(blocked.message, /等待前置 MR 合入 main/);
  // Break the actual HTTP response mid-page. An outage must preserve the
  // previous blocker, and the next successful read must lift only the outage.
  const linkReads = () => calls.filter((c) => c === "GET /issues/2/links").length;
  const before = linkReads();
  network.dropLinks = 3;
  const [other, outage] = await cli("sync");
  assert.equal(other.status, "queued");
  assert.equal(outage.status, "waiting");
  assert.deepEqual(outage.dependencies, [1]);
  assert.match(outage.message, /依赖列表不完整.*3 次/);
  assert.equal(linkReads() - before, 3);
  network.dropLinks = 1;
  const [, recovered] = await cli("sync");
  assert.equal(linkReads() - before, 5);
  assert.equal(recovered.message, blocked.message);
  assert.deepEqual(recovered.dependencies, [1]);
  const [pending] = await cli("run");
  assert.equal(pending.status, "pending", pending.message);
  assert.equal(pending.pull.number, 41);
  assert.equal(pending.pull.draft, true);
  assert.equal(mrs.size, 1);
  const first = mrs.get(41)!;
  assert.equal(tip("main"), base);
  first.title = "Draft: Owner title";
  first.description = "Keep manual note\n" + first.description;
  pipeline.status = "success";
  pipeline.rerun = true;
  const [interrupted] = await cli("run");
  assert.equal(interrupted.status, "pending", interrupted.message);
  assert.equal(first.draft, true);
  assert.doesNotMatch(first.description, /待人工合并/);
  pipeline.status = "success";
  const [ready] = await cli("run");
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.ci.items.length, 2);
  assert.equal(first.title, "Owner title");
  assert.match(first.description, /^Keep manual note/);
  assert.match(first.description, /待人工合并/);
  assert.ok(first.description.includes(instance + "/" + project + "/-/pipelines/841"));
  assert.ok(first.description.includes(instance + "/" + project + "/-/jobs/704"));
  assert.equal(first.draft, false);
  assert.equal(ready.pull.url, instance + "/" + project + "/-/merge_requests/41");
  pipeline.status = "running";
  const [withdrawn] = await cli("sync");
  assert.equal(withdrawn.status, "pending");
  assert.equal(first.draft, true);
  pipeline.status = "success";
  const [resumed] = await cli("run");
  assert.equal(resumed.status, "ready", resumed.message);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify"],
  );
  assert.equal(tip("main"), base);
  pipeline.failedHead = resumed.head;
  pipeline.status = "failed";
  const [repaired] = await cli("run");
  assert.equal(repaired.status, "ready", repaired.message);
  assert.notEqual(repaired.head, resumed.head);
  assert.equal(repaired.pull.number, 41);
  assert.equal(repaired.repairs, 1);
  assert.equal(repaired.review.head, repaired.head);
  assert.equal(repaired.verification.head, repaired.head);
  assert.match(first.description, /^Keep manual note/);
  assert.equal(first.title, "Owner title");
  assert.equal(first.draft, false);
  assert.equal(tip("main"), base);
  // Only the owner advances the target. No GitLab merge endpoint is exposed.
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", repaired.head, base);
  first.state = "merged";
  first.merged_at = new Date().toISOString();
  const [done, next] = await cli("run");
  assert.equal(done.status, "done", done.message);
  assert.equal(next.status, "ready", next.message);
  assert.equal(next.base, repaired.head);
  assert.equal(next.pull.number, 42);
  assert.equal(tip("main"), repaired.head);
  assert.equal(calls.filter((c) => c === "POST /merge_requests").length, 2);
  f.configure({ gitlabUrl: instance + "/other" });
  assert.deepEqual(
    await cli("status"),
    [],
    "the same namespace on a different instance is isolated",
  );
  f.configure({ gitlabUrl: instance + "/" });
  assert.equal((await cli("audit")).ok, true);
  assert.match(f.cli("status"), /MR !42/);
  assert.match(f.cli("show", "2"), /MR +https?:\/\/127\.0\.0\.1/);
  const report = await cli("report");
  const html = readFileSync(report.path, "utf8");
  assert.ok(html.includes('href="' + instance + "/" + project + '/-/issues/2"'));
  assert.ok(html.includes('href="' + instance + "/" + project + '/-/merge_requests/42"'));
  assert.ok(html.includes("MR !42"));
  assert.ok(!html.includes("github.com/" + project));
  assert.ok(!html.includes(token));
  const ui = await openWorkbench(t, entry, f.repo, f.env, "--live");
  assert.equal(ui.root, f.repo);
  const origin = new URL(ui.url).origin;
  const settings = await (await fetch(origin + "/api/project")).text();
  assert.ok(!settings.includes("do-not-display"));
  if (process.argv.includes("--package"))
    assert.ok(JSON.parse(settings).command.includes("/dist/cli.js"));
  assert.equal(JSON.parse(settings).links.pull, instance + "/" + project + "/-/merge_requests/");
  assert.deepEqual(JSON.parse(settings).stageTimeoutSeconds, { maintain: 3600 });
  assert.deepEqual(
    JSON.parse(settings).stageAgents.map((row: { driver: string }) => row.driver),
    ["pi", "opencode"],
  );
  if (!process.argv.includes("--browser")) return;
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const unexpected: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).origin !== origin) unexpected.push(r.url());
  });
  page.on("pageerror", (e) => unexpected.push(e.message));
  await page.goto(origin);
  const repoName = page.locator("#repo .repo-name");
  assert.equal(await repoName.locator("b").innerText(), "manual");
  assert.match(await repoName.locator(".owner").innerText(), /org\/engineering/);
  const search = page.getByRole("searchbox", { name: /MR/ });
  await search.fill("!42");
  await page.locator('.task-node[data-id="1"]').waitFor({ state: "hidden" });
  await page.locator('.task-node[data-id="2"]').click();
  await page.locator('.phase[data-step="5"]').click();
  assert.equal(
    await page.locator(".issue-id a").getAttribute("href"),
    instance + "/" + project + "/-/issues/2",
  );
  const link = page.getByRole("link", { name: "打开 MR" });
  assert.equal(await link.getAttribute("href"), next.pull.url);
  assert.match(await page.locator(".headline-meta a").innerText(), /MR !42/);
  await page.locator('[data-do="project"]:visible').first().click();
  const info = await page.locator("#modal").innerText();
  assert.ok(info.includes(instance) && info.includes("GitLab"));
  assert.ok(info.includes(sshHost));
  assert.ok(info.includes("pi · " + model) && info.includes("opencode · " + model));
  assert.ok(info.includes("单步超时") && info.includes("1800 秒"));
  assert.ok(info.includes("维护规则超时") && info.includes("3600 秒"));
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await repoName.innerText(), "manual");
  const filters = page.getByRole("group", { name: "按任务状态筛选", includeHidden: true });
  assert.equal(await filters.isVisible(), false, "expanded mobile search covers the status tabs");
  await search.fill("");
  await search.blur();
  await filters.waitFor({ state: "visible" });
  assert.deepEqual(unexpected, []);
  const snapshot = await browser.newPage();
  await snapshot.goto(report.url);
  await snapshot.getByRole("searchbox").fill("!42");
  const visible = snapshot.locator(".tasks .row:visible");
  assert.equal(await visible.count(), 1);
  assert.equal(await visible.getAttribute("href"), "#issue-2");
});

test("an adaptive pilot reconciles GitLab's delayed POST and transient CI without creating another MR", async (t) => {
  const entry = process.argv.includes("--package")
    ? installPackage(t, "ronde-gitlab-recovery-").bin
    : entrypoint;
  const f = lab(
    t,
    [],
    { checks: green, coordinator: { mode: "adaptive", backoffSeconds: 1 } },
    entry,
  );
  enableVerify(f);
  const { network, calls, mrs, pipeline } = await offlineGitlab(
    t,
    f,
    process.argv.includes("--tls"),
  );
  f.setup(worker + review + verification);
  const command = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args, "--json"], {
      cwd: f.repo,
      env: f.env,
      timeout: 45000,
    });
    return JSON.parse(stdout);
  };
  const center = () => command("coordinator", "1");
  const next = async () => {
    const action = (await center()).records.at(-1);
    assert.equal(action.status, "scheduled", JSON.stringify(action));
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Date.parse(action.nextAt) - Date.now() + 25)),
    );
    await command("run");
  };
  network.lostCreate = true;
  await command("run", "--issue", "1");
  assert.equal(mrs.get(41)?.draft, true);
  assert.equal((await center()).records.at(-1).kind, "write");
  network.hideNew = false;
  network.unavailableJobs = 1;
  await next();
  const ci = await center();
  assert.equal(ci.records[0].status, "verified", JSON.stringify(ci.records));
  assert.equal(ci.records.at(-1).kind, "read");
  assert.equal(mrs.get(41)?.draft, true);
  assert.equal(pipeline.status, "success");
  await next();
  const after = await center();
  assert.equal(after.tasks[0].status, "ready");
  assert.equal(after.metrics.recovered, 2);
  assert.equal(mrs.get(41)?.draft, false);
  assert.equal(mrs.size, 1);
  assert.equal(calls.filter((r) => r === "POST /merge_requests").length, 1);
  assert.equal((await command("audit", "1")).ok, true);
  assert.ok(f.requests().every((r) => r.issue.number === 1));
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify"],
  );
});
