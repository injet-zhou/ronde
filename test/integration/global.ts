import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync, symlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { entrypoint, lab, ticket, enableVerify } from "../fixture.ts";
import { green, review, verification, worker, mcpClient } from "../actors.ts";
import { startUi } from "../../src/ui.ts";
import { installPackage } from "./install.ts";
import { chromium, firefox, webkit } from "playwright-core";
import axe from "axe-core";

async function serve(t: TestContext, registry: string, manage = true, discover?: string) {
  const server = startUi(0, undefined, { manage, registry, maxWorkers: 1, discover });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const url = (path: string) => origin + "/api/" + path;
  const get = async (path = "repositories") => {
    const res = await fetch(url(path));
    assert.equal(res.status, 200, path);
    return (await res.json()) as Record<string, any>;
  };
  const post = (key: string, path: string, body: unknown) =>
    fetch(url(path), {
      method: "POST",
      headers: { origin, "X-Ronde-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return { get, post, url, origin };
}

test("one workspace scopes reads, versions, writes and keys to registered repositories", async (t) => {
  const a = lab(t, [ticket(7, { title: "Alpha" })]);
  const b = lab(t, [ticket(7, { title: "Beta" })]);
  const file = join(a.root, "registry.json");
  a.cli("repos", "add", "one", "--registry", file);
  b.cli("repos", "add", "two", "--registry", file);
  const admin = await serve(t, file);
  const reader = await serve(t, file, false);
  const read = await reader.get();
  assert.equal(read.key, undefined);
  assert.equal(read.repositories.length, 2);
  assert.equal(existsSync(join(a.data, "state.sqlite")), false);
  assert.equal(
    (await reader.post("", "jobs", { action: "run", repositories: ["one"] })).status,
    405,
  );
  a.cli("sync");
  b.cli("sync");
  const global = await admin.get();
  assert.equal(global.totals.tasks, 2);
  assert.deepEqual(
    global.tasks.map((r: { repository: string; id: number }) => [r.repository, r.id]),
    [
      ["one", 7],
      ["two", 7],
    ],
  );
  assert.ok(!JSON.stringify(global.tasks).includes(a.root));
  const p = await admin.get("repos/one/project");
  const q = await admin.get("repos/two/project");
  assert.notEqual(p.key, q.key);
  const task = await admin.get("repos/one/tasks/7");
  assert.equal(task.title, "Alpha");
  const change = { action: "record", revision: task.revision, id: 7, note: "alpha note" };
  for (const key of [q.key, global.key])
    assert.equal((await admin.post(key, "repos/one/actions", change)).status, 403);
  assert.equal((await admin.post(p.key, "repos/one/actions", change)).status, 200);
  assert.equal((await admin.get("repos/one/tasks/7")).trial.note, "alpha note");
  assert.equal((await admin.get("repos/two/tasks/7")).trial, undefined);
  for (const path of [
    "project",
    "tasks/7",
    "repos/three/status",
    "repos/one/status?path=/",
    "repos/one%2F..%2Ftwo/tasks/7",
  ])
    assert.equal((await fetch(admin.url(path))).status, 404, path);
  for (const body of [
    { action: "run", repositories: ["one", "unknown"] },
    { action: "run", repositories: ["one", "one"] },
    { action: "run", repositories: [] },
    { action: "run", repositories: ["one"], cwd: b.repo },
  ])
    assert.equal((await admin.post(global.key, "jobs", body)).status, 409);
  assert.equal((await admin.get("repos/one/status")).job, undefined);
  writeFileSync(a.config, "{}");
  assert.ok((await admin.get()).repositories[0].error);
  assert.equal((await admin.get("repos/two/tasks/7")).title, "Beta");
});

test("global dispatch enforces one fair process limit across repositories and preserves per-project state", async (t) => {
  const a = lab(t, [ticket(1), ticket(2), ticket(3)]);
  const b = lab(t, [ticket(1), ticket(2), ticket(3)]);
  const file = join(a.root, "registry.json");
  for (const [id, f] of [
    ["one", a],
    ["two", b],
  ] as const) {
    f.cli("repos", "add", id, "--registry", file);
    f.setup(`await new Promise(resolve=>setTimeout(resolve,120));`);
  }
  const w = await serve(t, file);
  const start = await w.get();
  const response = await w.post(start.key, "jobs", {
    action: "plan",
    repositories: ["one", "two"],
  });
  assert.equal(response.status, 202);
  let peak = 0;
  const order: string[] = [];
  for (let i = 0; i < 450; i++) {
    const current = await w.get();
    peak = Math.max(peak, current.totals.running);
    for (const { repository, id, running } of current.tasks)
      if (running && !order.includes(repository + id)) order.push(repository + id);
    if (current.repositories.every((r: any) => r.job?.finished)) {
      for (const repo of current.repositories) assert.equal(repo.job.error, undefined);
      break;
    }
    await pause(30);
  }
  assert.equal(peak, 1);
  assert.equal(order.length, 6, order.join(","));
  assert.notEqual(order[0]!.slice(0, -1), order[1]!.slice(0, -1), order.join(","));
  for (const f of [a, b]) {
    assert.equal(f.requests().length, 3);
    assert.ok(f.requests().every((r) => r.stage === "assess"));
  }
});

for (const engine of process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium]) {
  test(
    engine.name() +
      " · operators add a registered project live, plan across repositories, switch and deep link without carrying over a selection",
    { timeout: 40000 },
    async (t) => {
      const a = lab(t, [ticket(4, { title: "Alfa <em>X</em>" })]);
      const b = lab(t, [ticket(4, { title: "Beta" })]);
      const file = join(a.root, "registry.json");
      const w = await serve(t, file);
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ locale: "zh-CN" });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.setDefaultTimeout(5000);
      await page.goto(w.origin);
      await page.getByText("还没有接入仓库").waitFor();
      a.cli("repos", "add", "one", "--registry", file);
      b.cli("repos", "add", "two", "--registry", file);
      await page.getByRole("button", { name: "刷新本地状态" }).click();
      await page.locator("[data-repo=two]").waitFor();
      await page.getByLabel("选择全部仓库").check();
      await page.getByLabel("调度操作").selectOption("plan");
      await page.getByRole("button", { name: "调度所选仓库" }).click();
      const submit = Promise.withResolvers<void>();
      await page.route(
        "**/api/jobs",
        async (route) => {
          await submit.promise;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        await page.locator("#confirm").click();
        await page.locator("#modal").waitFor({ state: "hidden" });
        assert.equal(
          await page.locator(".job-state.active").filter({ hasText: "提交中" }).count(),
          2,
        );
        assert.ok(await page.locator("#schedule").isDisabled());
      } finally {
        submit.resolve();
      }
      await page.locator("#task-list a").first().waitFor();
      await page.getByText("Beta", { exact: true }).waitFor();
      assert.equal(await page.locator("[data-choice]:checked").count(), 0);
      await page.getByRole("searchbox").fill("two#4");
      assert.equal(await page.locator("#task-list a").count(), 1);
      assert.equal(await page.locator("#task-list a").getAttribute("href"), "/repos/two/#task/4");
      await page.getByRole("searchbox").fill("Alfa");
      assert.equal(await page.locator("#task-list a").count(), 1);
      assert.equal(await page.locator("#task-list em").count(), 0);
      for (const width of [1440, 375]) {
        await page.setViewportSize({ width, height: 850 });
        if (process.env.RONDE_SCREENSHOTS)
          await page.screenshot({
            path: join(
              process.env.RONDE_SCREENSHOTS,
              "global-" + engine.name() + "-" + width + ".png",
            ),
            fullPage: true,
          });
        assert.equal(
          await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
          true,
        );
        assert.ok(
          await page
            .locator(".digits")
            .evaluateAll((items) => items.every((el) => el.getBoundingClientRect().width >= 44)),
        );
        const result = await page.evaluate(
          axe.source +
            ";axe.run({runOnly:['wcag2a','wcag2aa','wcag21aa']}).then(x=>x.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))",
        );
        assert.deepEqual(result, []);
      }
      await page.locator("#task-list a").first().click();
      await page.waitForURL("**/repos/one/#task/4/**");
      await page.locator("#detail-body [data-do=mcp]").waitFor();
      const c = lab(t, []);
      c.cli("repos", "add", "three", "--registry", file);
      await page.locator("#repo").click();
      await page.locator("#modal a[href='/repos/three/']").waitFor();
      await page.locator("#modal a[href='/repos/two/']").click();
      await page.locator(".task-node").first().waitFor();
      assert.match(await page.locator(".task-node").first().innerText(), /Beta/);
      await page.getByRole("link", { name: "返回全局工作台" }).click();
      await page.getByText("仓库总览", { exact: true }).first().waitFor();
      await page.locator("[data-repo=two] a").first().click();
      await page.locator("#repo").click();
      await page.getByRole("button", { name: "接入其他仓库" }).click();
      await page.getByRole("heading", { name: "接入本地仓库" }).waitFor();
      assert.match(await page.locator("#connect-command").innerText(), /--registry/);
      const read = await serve(t, file, false);
      await page.goto(read.origin);
      await page.locator("[data-repo=two]").waitFor();
      await page.locator("#register").click();
      assert.equal(await page.locator("#disconnect-command code").count(), 0);
      await page.locator("#registered").selectOption("two");
      assert.match(await page.locator("#disconnect-command code").innerText(), /repos remove two/);
      assert.equal(await page.locator("#remove").count(), 0);
      assert.deepEqual(errors, []);
    },
  );

  test(
    engine.name() +
      " · task MCP form and HTTP requests honor repo policy, revision, read-only mode and targeted dispatch",
    { timeout: 30000 },
    async (t) => {
      const docs = {
        name: "docs",
        description: "Internal docs",
        command: [process.execPath, "/secret-private/server.mjs"],
        tools: ["query"],
        allowAuto: true,
      };
      const f = lab(t, [ticket(5), ticket(6)], {
        mcp: { servers: [docs, { ...docs, name: "private", allowAuto: false }] },
      });
      const registry = join(f.root, "repos.json");
      f.cli("repos", "add", "a", "--registry", registry);
      f.cli("sync");
      const w = await serve(t, registry);
      const prefix = "repos/a/";
      const p = await w.get(prefix + "project");
      assert.doesNotMatch(JSON.stringify(p), /secret-private/);
      const task = await w.get(prefix + "tasks/5");
      assert.equal(task.mcp.mode, "off");
      const base = { action: "mcp", id: 5, revision: task.revision };
      for (const mcp of [
        { mode: "auto", servers: ["private"] },
        { mode: "manual", servers: ["missing"] },
        { mode: "off", servers: ["docs"] },
        { mode: "manual", servers: ["docs"], command: ["bad"] },
      ])
        for (const action of ["mcp", "run"])
          assert.equal(
            (
              await w.post(p.key, prefix + (action === "mcp" ? "actions" : "jobs"), {
                ...base,
                action,
                mcp,
              })
            ).status,
            409,
          );
      assert.equal(f.requests().length, 0);
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({
        locale: "zh-CN",
        viewport: { width: 390, height: 820 },
      });
      page.setDefaultTimeout(5000);
      await page.goto(w.origin + "/repos/a/#task/5");
      await page.locator("#detail-body [data-do=mcp]").click();
      await page.getByLabel("授权方式").selectOption("auto");
      if (process.env.RONDE_SCREENSHOTS)
        await page.screenshot({
          path: join(process.env.RONDE_SCREENSHOTS, "mcp-" + engine.name() + ".png"),
        });
      assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
      assert.deepEqual(
        await page.evaluate(
          axe.source +
            ";axe.run({runOnly:['wcag2a','wcag2aa','wcag21aa']}).then(x=>x.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))",
        ),
        [],
      );
      assert.equal(await page.locator("[name=server][value=private]").isDisabled(), true);
      await page.locator("[name=server][value=docs]").check();
      await page.locator("#modal button[type=submit]").click();
      await page.locator("#modal").waitFor({ state: "hidden" });
      const updated = await w.get(prefix + "tasks/5");
      assert.equal(updated.mcp.mode, "auto");
      const queue = await w.get();
      assert.equal(queue.totals.mcpConfigured, 1);
      assert.deepEqual(queue.tasks.find((task: any) => task.id === 5).mcp, {
        mode: "auto",
        servers: ["docs"],
        label: "MCP 待决策 · docs",
      });
      assert.doesNotMatch(JSON.stringify(queue), /secret-private|Internal docs/);
      assert.equal(
        (await w.post(p.key, prefix + "actions", { ...base, mcp: { mode: "off", servers: [] } }))
          .status,
        409,
      );
      const read = await serve(t, registry, false);
      await page.goto(read.origin + "/repos/a/#task/5");
      await page.locator("#detail-body [data-do=mcp]").click();
      await page.getByLabel("授权方式").selectOption("manual");
      await page.locator("[name=server][value=docs]").check();
      await page.locator("#modal button[type=submit]").click();
      assert.match(await page.locator(".generated code").innerText(), /mcp 5 docs --revision/);
      assert.equal((await w.get(prefix + "tasks/5")).mcp.mode, "auto");
      f.setup('if(stage==="implement")reply({summary:"missing",gaps:["stop here"]});');
      await page.goto(w.origin + "/repos/a/#task/5");
      await page.locator("#detail-body [data-do=mcp]").click();
      await page.getByLabel("授权方式").selectOption("off");
      await page.locator("[name=launch]").check();
      await page.locator("#modal button[type=submit]").click();
      await page.locator("#modal").waitFor({ state: "hidden" });
      for (let i = 0; i < 100; i++) {
        if ((await w.get(prefix + "status")).job?.finished) break;
        await pause(50);
      }
      assert.deepEqual(
        f.requests().map((r) => [r.issue.number, r.stage]),
        [
          [5, "assess"],
          [5, "implement"],
        ],
      );
      assert.equal((await w.get(prefix + "tasks/5")).mcp.mode, "off");
    },
  );
}
test("repository controls cannot stop a task job or replace its live step while the global pool is full", async (t) => {
  const f = lab(t, [ticket(51), ticket(52)], { maxWorkers: 2 });
  const file = join(f.root, "registry.json");
  f.cli("repos", "add", "site", "--registry", file);
  f.cli("sync");
  f.setup(`
    const end=Date.now()+15000;
    while(!existsSync(trace+".release")&&Date.now()<end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
  `);
  const w = await serve(t, file);
  const overview = await w.get();
  const project = await w.get("repos/site/project");
  const state = () => w.get("repos/site/status");
  const submit = (body: object) => w.post(overview.key, "jobs", body);
  const stop = (job: string) => submit({ action: "stop", jobs: [{ id: "site", job }] });
  const target = await w.post(project.key, "repos/site/jobs", {
    action: "plan",
    id: 51,
    revision: (await w.get("repos/site/tasks/51")).revision,
  });
  assert.equal(target.status, 202);
  const issue = (await target.json()) as { id: string };
  try {
    for (let n = 0; n < 100 && !f.requests().length; n++) await pause(50);
    assert.equal(f.requests().length, 1);
    const first = await state();
    assert.equal((await w.get()).repositories[0].taskJobs, 1);
    assert.equal((await stop(issue.id)).status, 409);
    assert.equal((await submit({ action: "plan", repositories: ["site"] })).status, 202);
    const batch = (await w.get()).repositories[0].job;
    assert.notEqual(batch.id, issue.id);
    const combined = await state();
    assert.equal(combined.jobs.filter((j: any) => !j.finished).length, 2);
    assert.deepEqual(combined.job.steps, first.job.steps);
    assert.equal((await stop(batch.id)).status, 202);
    for (let n = 0; n < 100 && !(await w.get()).repositories[0].job.finished; n++) await pause(50);
    assert.equal((await w.get()).repositories[0].job.stopping, true);
    assert.equal((await w.get("repos/site/tasks/51")).running, true);
  } finally {
    writeFileSync(f.trace + ".release", "");
    for (let n = 0; n < 100 && (await state()).jobs.some((j: any) => !j.finished); n++)
      await pause(50);
  }
  assert.equal((await w.get()).active, 0);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [51],
  );
});

test("global polling reuses an unchanged snapshot and re-registration revokes stale keys even before the next poll", async (t) => {
  const a = lab(t, [ticket(12, { title: "archive" })]);
  const b = lab(t, [ticket(12, { title: "current" })]);
  const file = join(a.root, "registry.json");
  a.cli("repos", "add", "same", "--registry", file);
  const ui = await serve(t, file);
  const global = await ui.get();
  const project = await ui.get("repos/same/project");
  const snapshot = await fetch(ui.url("repositories"));
  const tag = snapshot.headers.get("ETag");
  assert.ok(tag);
  const query = () => fetch(ui.url("repositories"), { headers: { "If-None-Match": tag } });
  assert.equal((await query()).status, 304);
  a.cli("sync");
  assert.equal((await query()).status, 200);
  writeFileSync(file, JSON.stringify({ version: 1, repositories: [{ id: "same", root: b.repo }] }));
  assert.equal((await ui.get("repos/same/project")).root, b.repo);
  const stale = await ui.post(project.key, "repos/same/jobs", { action: "sync" });
  assert.ok(!stale.ok);
  assert.ok(!(await ui.post(global.key, "jobs", { action: "sync", repositories: ["same"] })).ok);
  const next = await ui.get("repos/same/project");
  assert.notEqual(project.instance, next.instance);
  assert.notEqual(project.key, next.key);
  assert.equal(next.root, b.repo);
  assert.equal((await ui.get()).totals.tasks, 0);
  assert.ok(!existsSync(join(b.data, "state.sqlite")));
  assert.equal(a.requests().length + b.requests().length, 0);
});

test(
  "removing a watched repository cancels its queued permits without interrupting another repository",
  { timeout: 30000 },
  async (t) => {
    const a = lab(t, [ticket(1)], { pollSeconds: 1, maxWorkers: 1 });
    const b = lab(t, [ticket(2), ticket(3)], { pollSeconds: 1, maxWorkers: 2 });
    const file = join(a.root, "registry.json");
    const release = join(a.root, "release");
    t.after(() => {
      if (existsSync(a.root)) writeFileSync(release, "");
    });
    a.setup(
      "const end=Date.now()+12500;while(!existsSync(" +
        JSON.stringify(release) +
        ")&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,25));",
    );
    a.cli("repos", "add", "a", "--registry", file);
    b.cli("repos", "add", "b", "--registry", file);
    const ui = await serve(t, file);
    const wait = async (test: (s: any) => boolean) => {
      for (let i = 0; i < 220; i++) {
        const current = await ui.get();
        if (test(current)) return current;
        await pause(40);
      }
      assert.fail("timed out waiting for scheduler");
    };
    const key = (await ui.get()).key;
    assert.equal((await ui.post(key, "jobs", { action: "plan", repositories: ["a"] })).status, 202);
    await wait(() => a.requests().length === 1);
    assert.equal(
      (await ui.post(key, "jobs", { action: "watch", repositories: ["b"] })).status,
      202,
    );
    const full = await wait((s) => s.totals.tasks === 3);
    assert.equal(full.active, 1);
    assert.equal(full.totals.running, 1);
    const current = full.repositories[1].job;
    assert.ok(!current.finished);
    await pause(1150);
    assert.equal(b.requests().length, 0);
    b.cli("repos", "remove", "b", "--registry", file);
    const after = await ui.get();
    assert.equal(after.repositories.length, 1);
    assert.equal(after.active, 1);
    assert.equal(
      (await ui.post(key, "jobs", { action: "stop", jobs: [{ id: "b", job: current.id }] })).status,
      403,
    );
    writeFileSync(release, "");
    const done = await wait((s) => s.repositories[0].job?.finished);
    assert.equal(done.active, 0);
    assert.equal(done.repositories[0].job.error, undefined);
    assert.equal(a.requests().length, 1);
    assert.equal(b.requests().length, 0);
    assert.equal(JSON.parse(b.cli("show", "2", "--json")).running, false);
  },
);

test(
  "the global watch CLI follows a trusted registry, drains removals and reports only active repositories",
  { timeout: 35000 },
  async (t) => {
    const a = lab(t, [ticket(1)], { pollSeconds: 1 });
    const b = lab(t, [ticket(1)], { pollSeconds: 1 });
    const file = join(a.root, "live-registry.json");
    const child = spawn(
      process.execPath,
      [
        entrypoint,
        "run",
        "--registry",
        file,
        "--watch",
        "--plan",
        "--report",
        "--json",
        "--max-workers",
        "1",
      ],
      { cwd: a.root, env: a.env },
    );
    const exit = once(child, "exit");
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    });
    let output = "",
      errors = "";
    child.stdout.setEncoding("utf8").on("data", (data) => (output += data));
    child.stderr.setEncoding("utf8").on("data", (data) => (errors += data));
    const wait = async (check: (status: any) => boolean) => {
      for (let n = 0; n < 180; n++) {
        assert.equal(child.exitCode, null, errors);
        const last = output.split("\n").at(-2);
        if (last && check(JSON.parse(last))) return;
        await pause(50);
      }
      assert.fail(errors + output.slice(-1500));
    };
    await wait((s) => s.repositories.length === 0);
    a.cli("repos", "add", "first", "--registry", file);
    await wait((s) => s.tasks[0]?.step === "implement" && !s.active && s.repositories[0].report);
    b.cli("repos", "add", "second", "--registry", file);
    await wait(
      (s) =>
        s.tasks.length === 2 &&
        s.tasks.every((task: any) => task.step === "implement") &&
        !s.active,
    );
    const report = join(a.data, "reports", "overview.html");
    const previous = statSync(report).mtimeMs;
    await pause(1300);
    assert.equal(statSync(report).mtimeMs, previous, "unchanged polls must not rewrite reports");
    a.cli("repos", "remove", "first", "--registry", file);
    await wait((s) => s.repositories.length === 1 && s.tasks[0]?.repository === "second");
    a.update([ticket(1), ticket(2)]);
    b.update([ticket(1), ticket(2)]);
    await wait(
      (s) =>
        s.tasks.length === 2 &&
        s.tasks.every((task: any) => task.repository === "second" && task.step === "implement") &&
        !s.active,
    );
    child.kill("SIGTERM");
    assert.equal((await exit)[0], 0, errors);
    assert.equal(errors, "");
    assert.equal(a.requests().length, 1);
    assert.equal(b.requests().length, 2);
    assert.ok(existsSync(join(b.data, "reports", "overview.html")));
  },
);

test(
  "web onboarding only accepts configured child clones under an explicitly trusted directory and detaches without deleting data",
  { timeout: 25000 },
  async (t) => {
    const first = lab(t, [ticket(7)]);
    const outside = lab(t, [ticket(7)]);
    first.cli("sync");
    symlinkSync(outside.repo, join(first.root, "escaped"), "dir");
    const file = join(outside.root, "registration.json");
    const legacy = await serve(t, file);
    const reader = await serve(t, file, false);
    const ui = await serve(t, file, true, first.root);
    const key = (await ui.get()).key;
    for (const site of [legacy, reader])
      assert.equal((await fetch(site.url("candidates"))).status, 404);
    const { candidates } = await ui.get("candidates");
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].repo, "dev/notes");
    assert.equal(candidates[0].folder, "project");
    const add = { action: "add", id: "new", candidate: candidates[0].token };
    assert.ok(!(await reader.post(key, "repositories", add)).ok);
    assert.ok(!(await legacy.post((await legacy.get()).key, "repositories", add)).ok);
    for (const bad of [
      { ...add, root: outside.repo },
      { ...add, candidate: outside.repo },
      { ...add, id: "../escape" },
      { ...add, config: outside.config },
    ]) {
      assert.equal((await ui.post(key, "repositories", bad)).status, 409);
    }
    first.configure({ pollSeconds: 39 });
    assert.equal(
      (await ui.post(key, "repositories", add)).status,
      409,
      "an old selection cannot authorize a changed config",
    );
    assert.equal(existsSync(file), false);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 850 } });
    page.setDefaultTimeout(5500);
    await page.goto(ui.origin);
    await page.getByText("还没有接入仓库").waitFor();
    await page.locator("#register").click();
    await page.getByLabel("待接入仓库").selectOption({ index: 1 });
    await page.getByLabel("仓库 ID", { exact: true }).fill("notes");
    if (process.env.RONDE_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.RONDE_SCREENSHOTS, "onboard.png") });
    await page.getByRole("button", { name: "确认接入" }).click();
    await page.locator("[data-repo=notes]").waitFor();
    assert.equal((await ui.get()).totals.tasks, 1);
    assert.deepEqual((await ui.get("candidates")).candidates, []);
    const registered = JSON.parse(
      first.cli("repos", "list", "--registry", file, "--json"),
    ).repositories;
    assert.deepEqual(registered, [{ id: "notes", root: first.repo }]);
    assert.equal(
      (await ui.post(key, "repositories", { action: "remove", id: "notes" })).status,
      403,
    );
    await page.locator("#register").click();
    await page.getByLabel("已登记仓库").selectOption("notes");
    await page.getByRole("button", { name: "取消登记" }).click();
    await page.getByRole("button", { name: "确认取消登记" }).click();
    await page.getByText("还没有接入仓库").waitFor();
    assert.equal((await ui.get()).repositories.length, 0);
    assert.equal(JSON.parse(first.cli("show", "7", "--json")).issue.number, 7);
    assert.equal(first.requests().length, 0);
    assert.equal(existsSync(join(outside.data, "state.sqlite")), false);
  },
);

test(
  "a web operator can scope MCP to a new Issue at first intake and cannot reuse the creation form on an existing task",
  { timeout: 20000 },
  async (t) => {
    const f = lab(t, [ticket(7), ticket(8)], {
      mcp: {
        servers: [{ name: "docs", command: ["docs-server"], tools: ["search"], allowAuto: true }],
      },
    });
    const file = join(f.root, "registry.json");
    f.cli("repos", "add", "alpha", "--registry", file);
    const ui = await serve(t, file);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN" });
    page.setDefaultTimeout(5000);
    await page.goto(ui.origin + "/repos/alpha/");
    await page.locator("[data-do=run-menu]").click();
    await page.locator("[data-do=intake]").click();
    await page.getByLabel("Issue 编号").fill("7");
    await page.getByLabel("授权方式").selectOption("manual");
    await page.locator("[name=server][value=docs]").check();
    await page.getByRole("button", { name: "确认领取", exact: true }).click();
    await page.locator(".task-node").first().waitFor();
    const base = "repos/alpha/";
    const project = await ui.get(base + "project");
    assert.deepEqual((await ui.get(base + "tasks/7")).mcp.servers, ["docs"]);
    assert.equal((await ui.get(base + "tasks/8")).mcp.mode, "off");
    const body = { action: "sync", id: 7, create: true, mcp: { mode: "off", servers: [] } };
    assert.equal((await ui.post(project.key, base + "jobs", body)).status, 409);
    assert.equal((await ui.get(base + "tasks/7")).mcp.mode, "manual");
    const state = JSON.parse(f.cli("status", "--registry", file, "--json"));
    assert.equal(state.repositories[0].counts.mcpConfigured, 1);
    assert.match(f.cli("status", "--registry", file), /alpha#7.*MCP 手动 · docs/);
    await page.goto(ui.origin);
    await page.locator("#subset").selectOption("mcp");
    assert.equal(await page.locator("#task-list a").count(), 1);
    await page.getByText("MCP 手动 · docs", { exact: true }).waitFor();
    await page.locator("#query").fill("docs");
    assert.equal(await page.locator("#task-list a").count(), 1);
    await page.locator("[data-choice=alpha]").check();
    await page.locator("#action").selectOption("run");
    await page.locator("#schedule").click();
    assert.match(await page.locator("#modal").innerText(), /alpha#7.*MCP 手动 · docs/);
    assert.equal(f.requests().length, 0);
  },
);

test(
  "a one-shot run admits a ninth repository while the first eight have unfinished tasks",
  { timeout: 35000 },
  (t) => {
    const fixtures = Array.from({ length: 9 }, () => lab(t, [ticket(1)]));
    const last = fixtures.at(-1)!;
    const file = join(last.root, "many.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repositories: fixtures.map(({ repo }, i) => ({ id: "repo" + i, root: repo })),
      }),
    );
    for (const f of fixtures.slice(0, 8))
      f.setup(`const last=${JSON.stringify(join(last.data, "state.sqlite"))};
      for(let i=0;i<100&&!existsSync(last);i++)await new Promise(resolve=>setTimeout(resolve,20));
      if(!existsSync(last))throw Error("ninth repository still waiting");`);
    const result = JSON.parse(
      last.cli("run", "--registry", file, "--max-workers", "2", "--plan", "--json"),
    );
    assert.equal(result.totals.tasks, 9);
    for (const task of result.tasks) assert.equal(task.step, "implement", task.repository);
  },
);

test("concurrent CLI registrations preserve each successful addition and a malformed file revokes writes", async (t) => {
  const fixtures = Array.from({ length: 5 }, () => lab(t, []));
  const file = join(fixtures[0]!.root, "registry.json");
  const site = await serve(t, file);
  await Promise.all(
    fixtures.map(async (f, i) => {
      const child = spawn(
        process.execPath,
        [entrypoint, "repos", "add", "p" + i, "--registry", file],
        { cwd: f.repo, env: f.env },
      );
      let error = "";
      child.stderr.on("data", (part) => (error += part));
      assert.equal((await once(child, "exit"))[0], 0, error);
    }),
  );
  const summary = await site.get();
  assert.deepEqual(summary.repositories.map((r: { id: string }) => r.id).sort(), [
    "p0",
    "p1",
    "p2",
    "p3",
    "p4",
  ]);
  const before = await site.get("repos/p3/project");
  writeFileSync(file, "{broken");
  assert.ok(!(await site.post(before.key, "repos/p3/jobs", { action: "sync" })).ok);
  assert.ok(!(await fetch(site.url("repositories"))).ok);
  assert.equal(
    fixtures.some((f) => existsSync(join(f.data, "state.sqlite"))),
    false,
  );
  writeFileSync(
    file,
    JSON.stringify({ version: 1, repositories: [{ id: "p3", root: fixtures[3]!.repo }] }),
  );
  const restored = await site.get();
  assert.equal(restored.repositories.length, 1);
  assert.notEqual(restored.key, summary.key);
  assert.notEqual((await site.get("repos/p3/project")).key, before.key);
});

test(
  "from the dashboard to an audited automatic MCP call, only the chosen project and task run",
  { timeout: 30000 },
  async (t) => {
    const docs = {
      name: "guide",
      command: [process.execPath, join(import.meta.dirname, "../../examples/readme-mcp.mjs")],
      tools: ["read_overview"],
      allowAuto: true,
    };
    const a = lab(t, [ticket(37), ticket(38)], { mcp: { servers: [docs] }, checks: green });
    const b = lab(t, [ticket(37)], { mcp: { servers: [docs] }, checks: green });
    enableVerify(a);
    a.setup(
      mcpClient +
        `
    if(stage==="assess")reply({...assessment,mcp:{servers:["guide"],reason:"Read the project overview"}});
    if(stage==="implement")await probeTool("guide","read_overview","initial\\n");
  ` +
        worker +
        review +
        verification,
    );
    const file = join(a.root, "registry.json");
    a.cli("repos", "add", "frontend", "--registry", file);
    b.cli("repos", "add", "backend", "--registry", file);
    const ui = await serve(t, file);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN" });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(7000);
    await page.goto(ui.origin);
    await page.getByLabel("打开仓库 frontend").click();
    await page.locator("[data-do=run-menu]").click();
    await page.locator("[data-do=intake]").click();
    await page.getByLabel("Issue 编号").fill("37");
    await page.getByLabel("授权方式").selectOption("auto");
    await page.locator("[name=server][value=guide]").check();
    await page.locator("[name=launch]").check();
    await page.getByRole("button", { name: "确认领取并执行" }).click();
    await page.locator("#modal").waitFor({ state: "hidden" });
    for (let i = 0; i < 150; i++) {
      if ((await ui.get("repos/frontend/status")).job?.finished) break;
      await pause(60);
    }
    const task = await ui.get("repos/frontend/tasks/37");
    assert.equal(task.status, "ready", task.message);
    assert.equal(task.mcpRuns[0].calls[0].status, "ok");
    assert.ok(!JSON.stringify(task.mcpRuns).includes("readme-mcp.mjs"));
    const global = await ui.get();
    const summary = global.tasks.find(
      (task: any) => task.repository === "frontend" && task.id === 37,
    );
    assert.deepEqual(summary.mcp.selected, ["guide"]);
    assert.equal(summary.mcp.label, "MCP 自动 · guide");
    assert.doesNotMatch(
      JSON.stringify(global),
      /Read the project overview|read_overview|readme-mcp/,
    );
    assert.equal((await ui.get("repos/frontend/tasks/38")).mcp.mode, "off");
    assert.equal(existsSync(join(b.data, "state.sqlite")), false);
    assert.deepEqual(
      a.requests().map((r) => r.issue.number),
      [37, 37, 37, 37],
    );
    await page.locator(".task-node[data-id='37']").click();
    await page.locator(".phase[data-step='1']").click();
    await page.getByText("MCP 调用记录", { exact: true }).click();
    await page.getByText(/guide\.read_overview · 成功/).waitFor();
    await page.locator("[data-tab=proof]:visible").first().click();
    await page.locator("[data-do=audit]:visible").first().click();
    await page.locator("#modal").getByText("已核对的本地记录一致。").waitFor();
    await page
      .locator("#modal")
      .getByText(/guide · 1 次请求，拒绝 0 次，异常 0 次/)
      .waitFor();
    assert.deepEqual(errors, []);
  },
);

test(
  "the global UI example is isolated from real registrations and can demonstrate a scoped MCP call",
  { timeout: 45000 },
  async (t) => {
    const original = lab(t, [ticket(1)]);
    original.env.XDG_CONFIG_HOME = join(original.root, "config");
    original.env.TMPDIR = original.root;
    original.cli("repos", "add", "real");
    const cli = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
    const child = spawn(
      process.execPath,
      [cli, "ui", "--global", "--example", "--json", "--port", "0"],
      { cwd: original.repo, env: original.env },
    );
    const closed = once(child, "close");
    let error = "";
    child.stderr.on("data", (chunk) => (error += chunk));
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      await closed;
    });
    const [line] = await Promise.race([
      once(child.stdout, "data"),
      closed.then(() => assert.fail(error || "UI exited early")),
    ]);
    const { url, example, manage, registry } = JSON.parse(line.toString());
    assert.equal(registry, undefined);
    assert.ok(example && manage);
    const get = async (path: string) =>
      (await (await fetch(url + "api/" + path)).json()) as Record<string, any>;
    const summary = await get("repositories");
    assert.ok(summary.example);
    assert.deepEqual(
      summary.repositories.map((r: any) => r.id),
      ["inbox", "badges"],
    );
    assert.equal(summary.totals.tasks, 7);
    const deny = await fetch(url + "api/repositories", {
      method: "POST",
      headers: {
        Origin: new URL(url).origin,
        "Content-Type": "application/json",
        "X-Ronde-Key": summary.key,
      },
      body: JSON.stringify({ action: "remove", id: "badges" }),
    });
    assert.ok(!deny.ok);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(6500);
    await page.goto(url);
    await page.getByText("离线示例", { exact: true }).first().waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 960 });
      assert.equal(await page.evaluate("document.documentElement.scrollWidth<=innerWidth"), true);
      if (process.env.RONDE_SCREENSHOTS)
        await page.screenshot({
          path: join(process.env.RONDE_SCREENSHOTS, "example-" + width + ".png"),
          fullPage: true,
        });
    }
    await page.locator("#task-list a[href='/repos/badges/#task/1']").click();
    await page.locator("#detail-body [data-do=mcp]").click();
    await page.getByLabel("授权方式").selectOption("auto");
    await page.locator("[name=server][value=guide]").check();
    await page.locator("[name=launch]").check();
    if (process.env.RONDE_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.RONDE_SCREENSHOTS, "example-mcp.png") });
    await page.locator("#modal button[type=submit]").click();
    await page.locator("#modal").waitFor({ state: "hidden" });
    for (let i = 0; i < 200; i++) {
      if ((await get("repos/badges/status")).job?.finished) break;
      await pause(75);
    }
    const task = await get("repos/badges/tasks/1");
    assert.equal(task.status, "ready", task.message);
    assert.deepEqual(task.mcp.decision.servers, ["guide"]);
    assert.equal(task.mcpRuns[0].calls[0].status, "ok");
    assert.equal((await get("repos/inbox/tasks/1")).mcp.mode, "off");
    assert.equal((await get("repos/badges/tasks/1/audit")).ok, true);
    await page.goto(url);
    await page.getByText("MCP 自动 · guide", { exact: true }).waitFor();
    assert.match(await page.locator("#example").innerText(), /调用记录/);
    assert.equal(await page.evaluate("document.documentElement.scrollWidth<=innerWidth"), true);
    await page.locator("#subset").selectOption("mcp");
    assert.equal(await page.locator("#task-list a").count(), 1);
    if (process.env.RONDE_SCREENSHOTS) {
      await page.setViewportSize({ width: 1440, height: 820 });
      await page.screenshot({
        path: join(process.env.RONDE_SCREENSHOTS, "example-result.png"),
        fullPage: true,
      });
    }
    assert.equal(existsSync(join(original.data, "state.sqlite")), false);
    assert.deepEqual(JSON.parse(original.cli("repos", "list", "--json")).repositories, [
      { id: "real", root: original.repo },
    ]);
    child.kill("SIGTERM");
    assert.equal((await closed)[0], 0, error);
  },
);
