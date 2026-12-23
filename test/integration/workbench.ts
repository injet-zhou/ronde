import { strict as assert } from "node:assert";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync, symlinkSync, renameSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, firefox, webkit, type Page } from "playwright-core";
import axe from "axe-core";
import { startUi } from "../../src/ui.ts";
import { load, locate } from "../../src/config.ts";
import { enableVerify, entrypoint, fixture, lab, local, ticket } from "../fixture.ts";
import { green, maintenance, review, verification, worker, visual } from "../actors.ts";

async function workspace(t: TestContext, repo: string, manage = true) {
  const server = startUi(0, load(locate(repo)), { manage });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return client("http://127.0.0.1:" + address.port);
}
async function client(origin: string) {
  const get = async (path: string) => {
    const result = await fetch(origin + "/api/" + path);
    const body = (await result.json()) as Record<string, any>;
    assert.equal(result.status, 200, JSON.stringify(body).slice(0, 300));
    return body;
  };
  const project = await get("project");
  const headers = { origin, "Content-Type": "application/json", "X-Ronde-Key": project.key ?? "" };
  const post = (data: unknown, endpoint = "actions", replace: Record<string, string> = {}) =>
    fetch(origin + "/api/" + endpoint, {
      method: "POST",
      headers: { ...headers, ...replace },
      body: JSON.stringify(data),
    });
  const change = async (data: unknown) => {
    const result = await post(data);
    assert.equal(result.status, 200, await result.text());
  };
  const job = async (action: string) => {
    const req = await post({ action }, "jobs");
    assert.equal(req.status, 202, await req.text());
    for (let i = 0; i < 150; i++) {
      const { job } = await get("status");
      if (job.finished) {
        assert.equal(job.error, undefined);
        return job;
      }
      await pause(100);
    }
    assert.fail("job did not finish");
  };
  return { origin, get, post, project, job, change };
}

test("workspace projects only the selected task and requires same-origin, per-service authority for changes", async (t) => {
  const f = local(t, [ticket(41, { body: "only the selected task should reveal this body" })]);
  const reader = await workspace(t, f.repo, false);
  assert.equal(reader.project.key, undefined);
  assert.equal(reader.project.manage, false);
  assert.equal((await fetch(reader.origin + "/api/diagnostics")).status, 404);
  assert.equal((await reader.post({ action: "sync" }, "jobs")).status, 405);
  const admin = await workspace(t, f.repo);
  const second = await workspace(t, f.repo);
  const data = { action: "sync" };
  assert.deepEqual((await admin.get("status")).tasks, []);
  assert.deepEqual((await admin.get("metrics")).tasks, []);
  assert.deepEqual((await admin.get("activity/24h")).recent, []);
  const forbidden: Record<string, string>[] = [
    { "X-Ronde-Key": second.project.key },
    { "X-Ronde-Key": "" },
    { origin: "" },
    { origin: "https://example.org" },
    { "Content-Type": "text/plain" },
  ];
  for (const headers of forbidden)
    assert.equal((await admin.post(data, "jobs", headers)).status, 403);
  for (const path of [
    "/app.js",
    "/demo.js",
    "/api/tasks/0",
    "/api/tasks/-1",
    "/api/tasks/41/logs/..%2Fjobs",
    "/api/tasks/41/versions/0",
    "/api/tasks/41/logs/input",
    "/api/activity/2h",
    "/api/tasks/9007199254740992",
    "/api/project?cwd=/",
  ]) {
    assert.equal((await fetch(admin.origin + path)).status, 404, path);
  }
  for (const body of [
    { action: "sync", cwd: "/tmp" },
    { action: "shell" },
    { action: "merge" },
    { action: "run", args: ["push"] },
  ]) {
    assert.equal((await admin.post(body, "jobs")).status, 409);
  }
  assert.equal(
    (await admin.post({ action: "record", id: 41, revision: 0, note: "x".repeat(70000) })).status,
    409,
  );
  await admin.job("sync");
  const status = await reader.get("status");
  assert.ok(!JSON.stringify(status).includes("only the selected"));
  assert.ok(!JSON.stringify(status).includes(f.root));
  const task = await reader.get("tasks/41");
  assert.ok(task.issue.body.includes("only the selected"));
  assert.ok(task.history.length);
  const request = { action: "record", id: 41, revision: task.revision, note: "记录‘用时’" };
  assert.equal((await admin.post({ ...request, command: "echo" })).status, 409);
  const reply = await Promise.all([admin.post(request), second.post(request)]);
  assert.deepEqual(reply.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await reader.get("tasks/41")).trial.note, request.note);
  assert.ok(
    (await reader.get("activity/7d")).buckets.some((b: { events: number }) => b.events >= 2),
  );
  f.configure({ label: "new-label" });
  assert.equal((await admin.post({ ...request, revision: task.revision + 1 })).status, 409);
  assert.equal((await fetch(admin.origin + "/api/status")).status, 503);
});

test(
  "management follows versions and revisions across questions, evidence, dependencies, stale answers and worker shutdown",
  { timeout: 45000 },
  async (t) => {
    const f = lab(t, [ticket(7), ticket(8, { dependencies: [7] })], {
      checks: green,
      pollSeconds: 1,
    });
    enableVerify(f);
    f.setup(
      'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Who?","Which tab?"]}});' +
        worker +
        review +
        verification,
    );
    const w = await workspace(t, f.repo);
    await w.job("plan");
    let task = await w.get("tasks/7");
    assert.equal(task.status, "decision");
    const answer = {
      action: "answer",
      id: 7,
      revision: task.revision,
      version: 1,
      answers: ["用户"],
      question: 1,
      added: "2.5",
    };
    for (const delta of [
      { answers: ["  "] },
      { answers: ["空字符\0后续"] },
      { added: "-1" },
      { version: 2 },
      { question: 0 },
      { revision: 0 },
      { id: 7.2 },
    ]) {
      assert.equal((await w.post({ ...answer, ...delta })).status, 409);
    }
    await w.change(answer);
    assert.equal((await w.post(answer)).status, 409);
    task = await w.get("tasks/7");
    assert.equal(task.trial.humanMinutes, 2.5);
    assert.equal(task.version, 2);
    assert.equal((await w.get("tasks/7/versions/1")).questions.length, 2);
    assert.deepEqual(task.brief.questions, ["Which tab?"]);
    await w.change({
      ...answer,
      revision: task.revision,
      version: 2,
      answers: ["--compact"],
      added: "1",
    });
    await w.job("run");
    task = await w.get("tasks/7");
    assert.equal(task.status, "ready", task.message);
    assert.equal(task.verification.status, "passed");
    assert.equal(task.trial.humanMinutes, 3.5);
    assert.ok((await w.get("tasks/7/audit")).ok);
    assert.equal((await w.get("tasks/7/logs/0")).stdout.text.trim(), "pass");
    const out = join(task.checks.items[0].dir, "stdout.log");
    renameSync(out, out + ".original");
    symlinkSync(f.config, out);
    assert.equal((await w.get("tasks/7/logs/0")).stdout, undefined);
    assert.equal((await w.get("tasks/7/audit")).ok, false);
    const next = await w.get("tasks/8");
    const dep = {
      action: "depend",
      id: 8,
      revision: next.revision,
      version: 0,
      on: 6,
      remove: false,
    };
    assert.equal((await w.post({ ...dep, on: 8 })).status, 409);
    await w.change(dep);
    const waiting = await w.get("tasks/8");
    assert.deepEqual(waiting.confirmed, [6]);
    await w.change({ ...dep, remove: true, revision: waiting.revision });
    assert.deepEqual((await w.get("tasks/8")).confirmed, []);
    const start = await w.post({ action: "watch" }, "jobs");
    assert.equal(start.status, 202);
    const job = (await start.json()) as { id: string };
    assert.equal((await w.post({ action: "run" }, "jobs")).status, 409);
    assert.equal((await w.post({ action: "stop", job: "stale" }, "jobs")).status, 409);
    assert.equal((await w.post({ action: "stop", job: job.id }, "jobs")).status, 202);
    for (let i = 0; i < 50 && !(await w.get("status")).job.finished; i++) await pause(100);
    assert.ok((await w.get("status")).job.finished);
  },
);

function ruleEdit(t: TestContext) {
  const f = lab(t, [ticket(18)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review.replace("features:[]", 'features:["README"]') +
      maintenance.replace("appendFileSync", "writeFileSync") +
      verification,
  );
  const [pending] = JSON.parse(f.cli("run", "--json"));
  return { f, pending };
}
test("a replaced rule patch cannot be viewed as approved or applied", async (t) => {
  const { f, pending } = ruleEdit(t);
  const w = await workspace(t, f.repo);
  const task = await w.get("tasks/18");
  assert.equal(task.stage, 3);
  assert.match(task.maintenanceContext.reason, /独立审查后/);
  assert.equal(task.proposal.afterReview, true);
  assert.match(task.proposal.patch, /-Read README/);
  assert.equal(task.canConfigureAgent, false);
  assert.equal(
    (
      await w.post({
        action: "agent",
        id: 18,
        revision: task.revision,
        execution: { value: { driver: "pi" } },
      })
    ).status,
    409,
  );
  assert.match(f.invoke("agent", "18", "--agent", "pi").stderr, /等待规则审批/);
  const action = { action: "approve", id: 18, revision: task.revision, token: task.proposal.token };
  assert.equal((await w.post({ ...action, token: "wrong" })).status, 409);
  writeFileSync(pending.proposal.patch, "do not show this text");
  const stale = await w.get("tasks/18");
  assert.ok(stale.proposal.problem);
  assert.equal(stale.proposal.patch, undefined);
  assert.equal((await w.post(action)).status, 409);
  await w.change({ ...action, action: "reject", reason: "保留全部断言" });
  assert.equal((await w.get("tasks/18")).status, "queued");
});

test("reviewing an exact rule patch requires confirmation and resumes through checks to a manual merge", async (t) => {
  const { f, pending } = ruleEdit(t);
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  await page.goto(w.origin);
  await page.locator("[data-do=diff]").first().click();
  const modal = page.locator("#modal");
  assert.match(await modal.locator(".diff").innerText(), /-Read README/);
  await accessible(page);
  await modal.locator("[data-do=approve]").click();
  await modal.locator("[type=submit]").click();
  assert.equal(await modal.locator("input:invalid").count(), 1);
  assert.equal((await w.get("tasks/18")).status, "decision");
  await modal.locator("[type=checkbox]").check();
  await modal.locator("[name=added]").fill("1.75");
  await modal.locator("[type=submit]").click();
  await modal.waitFor({ state: "hidden" });
  await w.job("run");
  const ready = await w.get("tasks/18");
  assert.equal(ready.head, pending.proposal.candidate);
  assert.equal(ready.trial.humanMinutes, 1.75);
  assert.equal(ready.status, "ready", ready.message);
  assert.deepEqual(errors, []);
});

test("reply drafts survive dismissal only for the same revision and question in this page", async (t) => {
  const f = lab(t, [ticket(51)]);
  f.setup(
    'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["What?","Where?"]}});',
  );
  f.cli("run", "--plan");
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  await page.goto(w.origin);
  const question = (number: number) =>
    page.locator('[data-do=answer][data-question="' + number + '"]').click();
  const dialog = page.locator("#modal");
  const reply = dialog.locator("textarea");
  await question(1);
  const before = await dialog.boundingBox();
  await reply.fill("草稿 <a> & 设施");
  await dialog.locator("[name=added]").fill("3.25");
  assert.deepEqual(await dialog.boundingBox(), before);
  await page.keyboard.press("Escape");
  await question(2);
  assert.equal(await reply.inputValue(), "");
  await reply.fill("另一个位置");
  await dialog.locator(".draft-notice button").click();
  assert.equal(await reply.inputValue(), "");
  await page.keyboard.press("Escape");
  await question(1);
  assert.equal(await reply.inputValue(), "草稿 <a> & 设施");
  assert.equal(await dialog.locator("[name=added]").inputValue(), "3.25");
  assert.equal(
    await page.evaluate("JSON.stringify([localStorage,sessionStorage]).includes('设施')"),
    false,
  );
  await dialog.locator("form [data-do=close]").click();
  await question(2);
  assert.equal(await reply.inputValue(), "");
  await reply.fill("目标地址");
  await dialog.locator("[type=submit]").click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator('[data-do=answer][data-question="2"]').waitFor({ state: "detached" });
  await question(1);
  assert.equal(await reply.inputValue(), "");
  assert.deepEqual((await w.get("tasks/51")).brief.questions, ["What?"]);
  assert.deepEqual(errors, []);
});

async function accessible(page: Page) {
  await page.evaluate(axe.source);
  await page.evaluate(
    "Promise.all(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})))",
  );
  const issues =
    await page.evaluate(`(async()=> (await axe.run(document,{resultTypes:["violations"]})).violations
    .map(v=>[v.id,v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary])]))()`);
  assert.deepEqual(issues, []);
}
function watchPage(page: Page, origin: string) {
  const errors: string[] = [];
  page.setDefaultTimeout(8000);
  page.on("request", (r) => {
    if (!r.url().startsWith("data:") && new URL(r.url()).origin !== origin) errors.push(r.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 200));
  });
  return errors;
}

const engines = process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium];
test("a fast change of chart range, a retry and a service restart preserve consistent data", async (t) => {
  const f = local(t, [
    ticket(61, { title: "aVeryLongUnbrokenTitle".repeat(10) }),
    ticket(62, { dependencies: [61], title: "otherLongText".repeat(18) }),
  ]);
  const w = await workspace(t, f.repo, false);
  f.cli("sync");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    locale: "zh-CN",
    reducedMotion: "reduce",
    viewport: { width: 340, height: 740 },
  });
  const errors = watchPage(page, w.origin);
  await page.goto(w.origin + "/#task/61");
  await page.locator(".dependency .task-link").waitFor();
  assert.equal(
    await page.evaluate(
      "document.querySelector('#detail-body').scrollWidth<=document.querySelector('#detail-body').clientWidth",
    ),
    true,
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator("[data-do=pause]").click();
  await page.locator("[data-page=overview]").click();
  const plot = page.locator("#chart .plot");
  await plot.waitFor();
  const delay = Promise.withResolvers<void>();
  await page.route("**/api/activity/24h", async (route) => {
    await delay.promise;
    await route.continue();
  });
  const requested = page.waitForRequest((req) => req.url().endsWith("/activity/24h"));
  await page.locator('[data-value="24h"]').click();
  await requested;
  await page.locator('[data-value="1h"]').click();
  delay.resolve();
  await plot.waitFor();
  await plot.press("Home");
  assert.equal(await plot.getAttribute("aria-valuenow"), "1");
  await plot.press("ArrowRight");
  assert.equal(await plot.getAttribute("aria-valuenow"), "2");
  await page.locator("[data-page=retro]").click();
  const download = page.locator("[data-do=metrics-export]:enabled");
  await download.waitFor();
  await page.route(
    "**/api/metrics",
    (route) => route.fulfill({ body: "unavailable", contentType: "text/plain" }),
    { times: 1 },
  );
  await page.locator("#refresh").click();
  await page.getByText("读取复盘数据失败").waitFor();
  assert.equal(await download.count(), 0);
  await page.locator("#refresh").click();
  await download.waitFor();
  await page.locator("#retro-summary .kpi").first().waitFor();
  await page.route(
    "**/api/status",
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), "x-ronde-instance": "other" },
      });
    },
    { times: 1 },
  );
  await page.locator("#refresh").click();
  await Promise.all([
    page.waitForEvent("load"),
    page.locator("#warning").getByRole("button", { name: "重新加载网页" }).click(),
  ]);
  await download.waitFor();
  assert.equal(await page.locator("#warning").count(), 0);
  assert.deepEqual(errors, []);
});
for (const engine of engines)
  test(
    engine.name() +
      " · a real workspace navigates branches, previews, history, audit, metrics and mobile without contacting another origin",
    { timeout: 60000 },
    async (t) => {
      const f = fixture(t);
      f.env.TMPDIR = f.root;
      const { root, mergeScript } = JSON.parse(f.cli("demo", "--json"));
      const w = await workspace(t, root);
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({
        locale: "zh-CN",
        viewport: { width: 1440, height: 900 },
      });
      const errors = watchPage(page, w.origin);
      const action = (key: string) => page.locator('[data-do="' + key + '"]:visible').first();
      const tab = (key: string) => page.locator('[data-tab="' + key + '"]:visible').first();
      const dialog = page.locator("#modal");
      const submit = dialog.locator("[type=submit]");
      await page.goto(w.origin);
      await action("compare").waitFor();
      assert.equal(await page.locator(".task-node").count(), 3);
      assert.equal(await page.locator(".phase").count(), 6);
      assert.equal(await page.locator("#wires path").count(), 6);
      assert.doesNotMatch(await page.locator("#wires").innerHTML(), /NaN|undefined/);
      if (engine === chromium) await accessible(page);
      const divider = page.locator("#divider");
      const panelWidth = () =>
        page.evaluate<number>("document.querySelector('#inspector').offsetWidth");
      const originalWidth = await panelWidth();
      await divider.press("ArrowLeft");
      assert.equal(await panelWidth(), originalWidth + 16);
      await divider.press("Home");
      assert.equal(await panelWidth(), 360);
      await divider.press("Enter");
      assert.equal(await panelWidth(), originalWidth);
      await page.keyboard.press("/");
      await page.keyboard.insertText("四位数");
      assert.equal(await page.locator(".task-node").count(), 1);
      await page.keyboard.press("Escape");
      await page.locator('[data-filter="attention"]').click();
      assert.equal(await page.locator(".task-node").count(), 2);
      await page.locator('[data-filter="all"]').click();
      await action("filters").click();
      await page.locator("#popover [data-status=decision]").click();
      assert.equal(await page.locator(".task-node").count(), 1);
      await action("filters").click();
      assert.equal(await page.locator('#popover [data-stage="0"] small').textContent(), "1");
      await page.locator('#popover [data-stage="0"]').click();
      assert.equal(await page.locator("#criteria .criterion").count(), 2);
      await page.locator("#criteria [data-key=stage]").click();
      assert.equal(await page.locator("#criteria .criterion").count(), 1);
      await action("reset-filters").click();
      await action("compare").click();
      assert.equal(await dialog.locator("figure").count(), 2);
      await dialog.locator("[data-do=pick]").nth(1).click();
      await action("choose").click();
      await dialog.locator("input[name=added]").fill("2.75");
      await submit.click();
      await dialog.waitFor({ state: "hidden" });
      await page.locator(".phase[data-step='1'][aria-pressed=true]").waitFor();
      const task = await w.get("tasks/3");
      assert.equal(task.trial.humanMinutes, 2.75);
      assert.equal(task.brief.choice.index, 2);
      await tab("brief").click();
      await action("version").click();
      await page.locator(".version-switch").getByText("历史说明", { exact: false }).waitFor();
      await tab("history").click();
      await page.getByText("选择方向 松绿", { exact: false }).waitFor();
      await page.locator(".task-node[data-id='1']").click();
      await tab("proof").click();
      await page.locator(".proof-row").first().waitFor();
      await action("audit").click();
      await dialog.getByText("已核对的本地记录一致。").waitFor();
      await page.keyboard.press("Escape");
      await page.locator('.phase[data-step="2"]').click();
      await page.locator("#detail-body summary").first().click();
      await action("logs").click();
      await dialog.locator("pre").first().waitFor();
      await page.keyboard.press("Escape");
      await page.locator("[data-page=overview]").click();
      await page.locator("#chart .plot").waitFor();
      await page.locator("[data-value='7d']").click();
      await page.locator(".plot[aria-valuemax='28']").waitFor();
      await action("focus-monitor").click();
      await page.keyboard.press("Escape");
      await page.locator(".mast").waitFor();
      if (engine === chromium) await accessible(page);
      await page.locator("#fleet-list [data-id='3']").click();
      assert.equal(
        await page.locator(".task-node[aria-pressed=true]").getAttribute("data-id"),
        "3",
      );
      await page.goBack();
      await page.locator("#overview").waitFor();
      execFileSync(process.execPath, [mergeScript, "1"], { env: f.env, stdio: "pipe" });
      await w.job("sync");
      await action("refresh").click();
      await page.locator("[data-page=retro]").click();
      await action("record-merged").click();
      await dialog.locator("[name=minutes]").fill("6");
      await dialog.locator("[name=baseline]").fill("14.5");
      await dialog.locator("[name=regression]").selectOption("no");
      await dialog.locator("[name=note]").fill("<b>只作文本显示</b>");
      await submit.click();
      await page.getByText("<b>只作文本显示</b>").waitFor();
      assert.equal((await w.get("metrics")).savedMinutes, 8.5);
      if (engine === chromium) await accessible(page);
      await page.locator("[data-page=board]").click();
      for (const [width, height] of [
        [1400, 900],
        [1080, 760],
        [820, 980],
        [390, 844],
        [320, 660],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.locator("#wires path").first().waitFor({ state: "attached" });
        assert.equal(await page.evaluate("document.documentElement.scrollWidth-innerWidth"), 0);
        await page.waitForFunction(
          "document.querySelector('.filters').clientWidth>0 && document.querySelector('.filters').scrollWidth===document.querySelector('.filters').clientWidth",
          undefined,
          { timeout: 2000 },
        );
        assert.ok(
          await page.evaluate(
            `[...document.querySelectorAll('#wires path')].every(p=>!p.getAttribute('d').includes('NaN'))`,
          ),
        );
      }
      await page.locator("#steps .phase").first().click();
      await page.locator(".inspector").waitFor();
      await page.goBack();
      await page.locator(".canvas").waitFor();
      assert.match(page.url(), /#map\//);
      await page.goForward();
      await page.locator(".inspector").waitFor();
      await action("back").click();
      await page.locator(".canvas").waitFor();
      await page.locator("[data-page=overview]").click();
      await page.locator("#chart .plot").waitFor();
      await page.waitForFunction(
        "document.querySelector('#overview').scrollWidth===document.querySelector('#overview').clientWidth",
        undefined,
        { timeout: 2000 },
      );
      assert.deepEqual(errors, []);
    },
  );

test("a UI decision must not replace a newer decision in another tab, even with automatic refresh paused", async (t) => {
  const f = lab(t, [ticket(38)]);
  f.setup(visual);
  f.cli("run", "--plan");
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  for (const page of pages) {
    page.setDefaultTimeout(5000);
    await page.goto(w.origin);
    await page.locator("[data-do=revise]").waitFor();
    await page.locator("[data-do=pause]").click();
  }
  const [a, b] = pages as [Page, Page];
  await a.locator("[data-do=revise]").click();
  await a.locator("#modal textarea").fill("再考虑一下间距");
  await b.locator("[data-do=option]").first().click();
  await b.locator("[data-do=choose]").click();
  await b.locator("#modal [type=submit]").click();
  await b.locator("#modal").waitFor({ state: "hidden" });
  await a.locator("#modal [type=submit]").click();
  await a.locator("#modal .form-error").waitFor();
  assert.match(await a.locator("#modal .form-error").innerText(), /任务已变更/);
  assert.equal(await a.locator("#modal textarea").inputValue(), "再考虑一下间距");
  assert.equal((await w.get("tasks/38")).brief.choice.index, 1);
});

test(
  "live dispatch time follows a real job and stops following its log when the stage changes",
  { timeout: 35000 },
  async (t) => {
    const f = lab(t, [ticket(13, { title: "检查需求与原始工单" })], { timeoutSeconds: 20 });
    const flag = join(f.root, "continue");
    f.setup(`if(stage==="assess"){
    console.error("Reading README");
    for(let i=0;i<300&&!existsSync(${JSON.stringify(flag)});i++)await new Promise(resolve=>setTimeout(resolve,50));
    reply({...assessment,draft:{...draft,questions:["Which language?"]}});
  }`);
    const w = await workspace(t, f.repo);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
    const errors = watchPage(page, w.origin);
    await page.goto(w.origin);
    await page.getByText("本地还没有任务").waitFor();
    const launched = await w.post({ action: "plan" }, "jobs");
    assert.equal(launched.status, 202);
    try {
      await page.locator("#refresh").click();
      const clock = page.locator(".run-time .elapsed");
      await clock.waitFor();
      await page.waitForFunction("document.querySelector('.run-time progress').value>0.8");
      assert.match((await clock.textContent()) ?? "", /^00:\d\d$/);
      assert.equal(await page.locator(".run-time progress").getAttribute("max"), "20");
      assert.equal(
        (await w.get("status")).tasks[0].dispatched,
        await clock.getAttribute("data-clock"),
      );
      await page.locator(".run-time [data-do=logs]").click();
      await page.locator("pre").getByText("Reading README").waitFor();
      const search = page.locator(".log-search input");
      await search.fill("read");
      assert.equal(await page.locator("#modal mark").count(), 2);
      await search.press("Enter");
      assert.equal(await page.locator("#modal mark.current").textContent(), "READ");
      await search.fill("[^]*");
      assert.equal(await page.locator("#modal mark").count(), 0);
      assert.equal(await page.locator(".log-follow").innerText(), "继续");
      await page.locator(".log-follow").click();
    } finally {
      writeFileSync(flag, "continue");
    }
    await page.locator("#modal").getByText("本阶段已结束", { exact: false }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("Which language?").waitFor();
    assert.equal(await page.locator(".run-time").count(), 0);
    assert.equal((await w.get("tasks/13")).status, "decision");
    assert.deepEqual(errors, []);
  },
);

test("a submission survives an older poll and follows the queued job into a real worker slot", async (t) => {
  const f = lab(t, [ticket(61), ticket(62)], { maxWorkers: 1, timeoutSeconds: 30 });
  f.cli("sync");
  f.setup(`
    if(stage==="assess"){
      while(!existsSync(trace+".release"+issue.number))await new Promise(r=>setTimeout(r,50));
      reply({...assessment,draft:{...draft,questions:["Which page?"]}});
    }
  `);
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  const launch = Promise.withResolvers<void>();
  const oldPoll = Promise.withResolvers<void>();
  const oldRead = Promise.withResolvers<void>();
  const newPoll = Promise.withResolvers<void>();
  try {
    const revision = (await w.get("tasks/62")).revision;
    assert.equal((await w.post({ action: "run", id: 62, revision }, "jobs")).status, 202);
    await page.goto(w.origin + "/#task/61");
    await page.locator('.task-node[data-id="62"] .badge.running').waitFor();
    await page.locator("[data-do=pause]").click();
    let polls = 0;
    await page.route("**/api/status", async (route) => {
      if (++polls === 1) {
        const response = await route.fetch();
        oldRead.resolve();
        await oldPoll.promise;
        await route.fulfill({ response });
      } else {
        await newPoll.promise;
        await route.continue();
      }
    });
    await page.route("**/api/jobs", async (route) => {
      await launch.promise;
      await route.continue();
    });
    await page.locator("#refresh").click();
    await oldRead.promise;
    await page.getByRole("button", { name: "执行此任务" }).click();
    await page.getByRole("button", { name: "确认执行此任务" }).click();
    const card = page.locator('.task-node[data-id="61"] .badge');
    const step = page.locator("#steps .current");
    const detail = page.locator("#detail-top .badge");
    await card.getByText("提交中").waitFor();
    assert.match(await step.innerText(), /提交中/);
    assert.equal(await detail.innerText(), "提交中");
    assert.equal(await page.locator("[data-do=task-job]").count(), 0);
    const next = page.waitForRequest("**/api/status");
    launch.resolve();
    await card.getByText("排队中").waitFor();
    oldPoll.resolve();
    await next;
    assert.equal(await card.innerText(), "排队中");
    assert.match(await step.innerText(), /排队中/);
    assert.equal(await detail.innerText(), "排队中");
    assert.match(await page.locator("#progress").innerText(), /执行槽位 1 \/ 1/);
    newPoll.resolve();
    await page.getByText("已提交，正在同步或等待执行槽位。").waitFor();
    writeFileSync(f.trace + ".release62", "");
    await card.getByText("运行中").waitFor();
    assert.equal(await detail.innerText(), "运行中");
    writeFileSync(f.trace + ".release61", "");
    await page.getByText("Which page?").waitFor();
    assert.equal(await card.innerText(), "等待确认");
    assert.deepEqual(errors, []);
  } finally {
    launch.resolve();
    oldPoll.resolve();
    newPoll.resolve();
    for (const n of [61, 62]) writeFileSync(f.trace + ".release" + n, "");
  }
});

test("sync rolls back on rejection and a subsequent run only marks eligible tasks", async (t) => {
  const f = lab(t, [ticket(11), ticket(12, { dependencies: [11] })]);
  f.setup('if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which page?"]}});');
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  page.setDefaultTimeout(7000);
  const release = Promise.withResolvers<void>();
  await page.route(
    "**/api/jobs",
    async (route) => {
      await release.promise;
      await route.fulfill({ status: 409, json: { error: "同步请求被拒绝" } });
    },
    { times: 1 },
  );
  await page.goto(w.origin);
  const sync = page.locator("#empty [data-job=sync]");
  await sync.click();
  await page.locator("#modal [type=submit]").click();
  try {
    await page.locator("#modal").waitFor({ state: "hidden" });
    assert.ok(await sync.isDisabled());
    assert.match(await sync.innerText(), /同步中/);
    assert.match(await page.locator("#progress").innerText(), /同步仓库.*提交中/);
    await page.locator("[data-do=run-menu]").click();
    assert.equal(await page.locator("#popover [data-job=sync]").count(), 0);
    await page.keyboard.press("Escape");
  } finally {
    release.resolve();
  }
  await page.locator("#toast").getByText("同步请求被拒绝").waitFor();
  assert.ok(await sync.isEnabled());
  await sync.click();
  await page.locator("#modal [type=submit]").click();
  await page.locator('.task-node[data-id="11"]').waitFor();
  await page.locator("#progress").getByText("同步仓库完成").waitFor();
  const run = Promise.withResolvers<void>();
  await page.route("**/api/jobs", async (route) => {
    await run.promise;
    await route.continue();
  });
  await page.locator("[data-do=run-menu]").click();
  await page.locator("#popover [data-job=run]").click();
  await page.locator("#modal [type=submit]").click();
  const card = page.locator('.task-node[data-id="11"] .badge');
  const blocked = page.locator('.task-node[data-id="12"] .badge');
  try {
    await card.getByText("提交中").waitFor();
    assert.equal(await blocked.innerText(), "等待依赖");
  } finally {
    run.resolve();
  }
  await card.getByText("等待确认").waitFor();
  assert.equal(await blocked.innerText(), "等待依赖");
});

test("task details launch only that Issue and the run menu still accepts another Issue", async (t) => {
  const f = lab(t, [ticket(61), ticket(64)], { maxWorkers: 2, timeoutSeconds: 30 });
  f.cli("sync");
  f.setup(`
    if(stage==="assess"){
      const end=Date.now()+25000;
      while(!existsSync(trace+".release"+issue.number)&&Date.now()<end)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
      reply({...assessment,draft:{...draft,questions:["Which page?"]}});
    }
  `);
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  const dialog = page.locator("#modal");
  const active = async (n: number) => {
    for (let i = 0; i < 120; i++) {
      const s = await w.get("status");
      if (s.job?.steps.length === n && s.jobs.filter((j: any) => !j.finished).length === n)
        return s;
      await pause(50);
    }
    assert.fail("unexpected number of active jobs");
  };
  try {
    await page.goto(w.origin + "/#task/61");
    await page.getByRole("button", { name: "执行此任务" }).click();
    const start = { action: "run", id: 61, revision: (await w.get("tasks/61")).revision };
    assert.match(await dialog.innerText(), /--issue 61 --revision/);
    assert.equal((await w.post({ ...start, command: "bad" }, "jobs")).status, 409);
    assert.equal((await w.post({ ...start, revision: start.revision - 1 }, "jobs")).status, 409);
    await dialog.getByRole("button", { name: "确认执行此任务" }).click();
    const first = (await active(1)).job;
    assert.equal(first.issue, 61);
    assert.equal((await w.post(start, "jobs")).status, 409);
    assert.equal((await w.get("tasks/64")).running, false);
    f.update([ticket(61), ticket(62), ticket(64)]);
    await page.locator("[data-do=run-menu]").click();
    await page.locator("[data-do=intake]").click();
    await page.getByLabel("Issue 编号").fill("62");
    await dialog.locator("[name=launch]").check();
    await dialog.getByRole("button", { name: "确认领取并执行" }).click();
    const both = await active(2);
    const second = both.jobs.find((j: any) => j.issue === 62);
    assert.equal(second.action, "run");
    assert.equal((await w.get("tasks/64")).running, false);
    await page.locator("#progress [data-do=job-details]").click();
    await dialog.getByText("#62 · 执行任务", { exact: true }).waitFor();
    await accessible(page);
    await dialog.getByRole("button", { name: /停止派发 #61/ }).click();
    await dialog.getByRole("button", { name: "确认停止" }).click();
    await dialog.waitFor({ state: "hidden" });
    writeFileSync(f.trace + ".release61", "");
    const remaining = await active(1);
    assert.equal(remaining.job.id, second.id);
    assert.equal(remaining.job.stopping, undefined);
    assert.equal(remaining.job.steps[0].id, 62);
    assert.equal((await w.post({ action: "stop", job: first.id }, "jobs")).status, 409);
    assert.deepEqual(
      f
        .requests()
        .map((r) => r.issue.number)
        .sort(),
      [61, 62],
    );
    assert.deepEqual(errors, []);
  } finally {
    for (const n of [61, 62, 64]) writeFileSync(f.trace + ".release" + n, "");
    await active(0);
  }
});

test("the step confirmation expires across dispatches and only the owning workbench can terminate", async (t) => {
  const f = lab(t, [ticket(43)], { timeoutSeconds: 25 });
  const release = join(f.root, "release");
  f.setup(`
    if(stage==="assess"){
      while(!existsSync(${JSON.stringify(release)}))await new Promise(r=>setTimeout(r,50));
    }
    if(stage==="implement")await new Promise(r=>setTimeout(r,20000));
  `);
  const w = await workspace(t, f.repo);
  const reader = await workspace(t, f.repo, false);
  const other = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  assert.equal((await w.post({ action: "run" }, "jobs")).status, 202);
  const button = page.getByRole("button", { name: "强制终止当前步骤" });
  const modal = page.locator("#modal");
  const confirm = modal.getByRole("button", { name: "确认终止" });
  try {
    await page.goto(w.origin);
    await button.click();
    await modal.getByText("理解需求", { exact: true }).waitFor();
    const { id, revision, run } = (await w.get("status")).job.steps[0];
    const request = { action: "terminate", id, revision, run };
    assert.equal((await reader.post(request)).status, 405);
    assert.equal((await other.post(request)).status, 409);
    assert.equal(
      (await w.post(request, "actions", { "X-Ronde-Key": other.project.key })).status,
      403,
    );
    assert.equal((await w.post({ ...request, command: "anything" })).status, 409);
    await modal.getByRole("button", { name: "取消" }).click();
    assert.equal((await w.get("tasks/43")).running, true);
    await button.click();
    writeFileSync(release, "");
    await modal.locator(".stale").waitFor();
    assert.ok(await confirm.isDisabled());
    assert.equal((await w.post(request)).status, 409);
    await page.keyboard.press("Escape");
    await page.getByText("实现进行中").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(w.origin + "/#task/43/1/stage");
    await button.click();
    await modal.getByText("实现", { exact: true }).waitFor();
    await confirm.click();
    await page.getByRole("button", { name: "修复后重试" }).waitFor();
    const stopped = await w.get("tasks/43");
    assert.equal(stopped.status, "incomplete");
    assert.equal(stopped.running, false);
    assert.match(stopped.message, /强制终止/);
    assert.equal(await button.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    writeFileSync(release, "");
  }
});

test("the reader keeps disclosures and position when updated, and read-only forms never post", async (t) => {
  const f = lab(t, [ticket(6, { title: "审查设置", body: "Text\n".repeat(100) })]);
  f.setup(visual);
  f.cli("run", "--plan");
  const admin = await workspace(t, f.repo);
  const w = await workspace(t, f.repo, false);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "GET") writes.push(req.method());
  });
  await page.goto(w.origin + "/#task/6/0/brief");
  const root = page.locator("#detail-body");
  await root.locator("summary").first().click();
  await page.evaluate("document.querySelector('#detail-body').scrollTop=315");
  const task = await admin.get("tasks/6");
  await admin.change({ action: "record", id: 6, minutes: "1.25", revision: task.revision });
  const refreshed = page.waitForResponse((res) => res.url().endsWith("/tasks/6"));
  await page.locator("#refresh").click();
  await refreshed;
  await page.waitForFunction("document.querySelector('#detail-body').ariaBusy==='false'");
  assert.ok((await root.locator("details").first().getAttribute("open")) !== null);
  assert.equal(await page.evaluate("document.querySelector('#detail-body').scrollTop"), 315);
  await page.keyboard.press("Control+k");
  const search = page.locator(".quick-search input");
  await search.fill("#6");
  await search.press("Enter");
  await root.locator("[data-do=revise]").click();
  const dialog = page.locator("#modal");
  await dialog.locator("textarea").fill("留白 · O'Brien $(echo) <b>");
  await dialog.locator("button[type=submit]").click();
  const command = await dialog.locator(".generated code").innerText();
  assert.match(command, /revise 6/);
  assert.ok(command.includes("O'\\''Brien $(echo) <b>"));
  assert.equal(await dialog.locator(".generated code b").count(), 0);
  assert.equal((await admin.get("tasks/6")).status, "decision");
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test(
  "the standalone workbench uses an isolated five-issue repository for actual decisions and dependent work",
  { timeout: 60000 },
  async (t) => {
    const f = fixture(t);
    const child = spawn(
      process.execPath,
      [entrypoint, "ui", "--example", "--port", "0", "--json"],
      { cwd: f.repo, env: { ...f.env, TMPDIR: f.root } },
    );
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    const closed = once(child, "close");
    const [line] = await once(child.stdout, "data");
    const { root, url, manage, example } = JSON.parse(line.toString());
    assert.ok(root.startsWith(f.root + "/ronde-demo-"));
    assert.ok(manage && example);
    const w = await client(new URL(url).origin);
    const tasks = (await w.get("status")).tasks;
    assert.equal(tasks.length, 5);
    assert.ok(w.project.example && w.project.manage);
    assert.equal((await w.get("diagnostics")).latest, null);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
    const errors = watchPage(page, w.origin);
    await page.goto(url);
    await page.locator("#repo").click();
    await page.locator("#modal [data-job=doctor]").click();
    const submit = page.locator("#modal [type=submit]");
    await submit.click();
    await page.locator(".diagnostic").first().waitFor();
    assert.equal(await page.locator(".diagnostic.error").count(), 0);
    const checks = await w.get("diagnostics");
    assert.ok(checks.latest.results.every((r: { ok: boolean }) => r.ok));
    assert.ok(!JSON.stringify(await w.get("status")).includes(root));
    await page.keyboard.press("Escape");
    await page.locator("[data-do=revise]").click();
    await page.locator("#modal textarea").fill("改用冷色，保留原布局");
    await submit.click();
    await page.locator("#modal").waitFor({ state: "hidden" });
    await w.job("plan");
    await page.locator("#refresh").click();
    await page.locator(".detail-tabs [data-tab=brief]").click();
    await page.locator("[data-do=version-diff]").click();
    await page.locator(".diff-samples").first().waitFor();
    assert.equal(await page.locator(".diff-samples img").count(), 4);
    assert.match(await page.locator("#modal-title").innerText(), /v1 → v2/);
    await accessible(page);
    await page.keyboard.press("Escape");
    await page.locator(".task-node[data-id='4']").click();
    await page.locator("#detail-body [data-do=answer]").last().click();
    const inputs = page.locator("#modal textarea");
    assert.equal(await inputs.count(), 2);
    await inputs.first().fill("暂时没有邮件");
    await inputs.last().fill("未找到匹配邮件");
    await submit.click();
    await page.locator("#modal").waitFor({ state: "hidden" });
    const design = await w.get("tasks/3");
    await w.change({ action: "choose", id: 3, revision: design.revision, version: 2, index: 1 });
    await w.job("run");
    const copy = await w.get("tasks/4");
    assert.equal(copy.status, "ready", copy.message);
    assert.match(copy.verification.items[0].evidence, /未找到匹配邮件/);
    assert.equal((await w.get("tasks/5")).status, "waiting");
    const theme = await w.get("tasks/3");
    assert.equal(theme.status, "ready", theme.message);
    const merge = (id: string) =>
      execFileSync(process.execPath, [join(root, "..", "merge.mjs"), id], {
        env: f.env,
        stdio: "pipe",
      });
    merge("3");
    await w.job("run");
    const downstream = await w.get("tasks/5");
    assert.equal(downstream.status, "ready", downstream.message);
    assert.equal(downstream.base, theme.head);
    assert.match(downstream.verification.items[0].evidence, /#374899/);
    merge("5");
    await w.job("sync");
    assert.equal((await w.get("metrics")).merged, 2);
    assert.deepEqual(errors, []);
    assert.equal(f.git("status", "--porcelain"), "");
    child.kill("SIGINT");
    assert.equal((await closed)[0], 0);
  },
);

test("an unconfigured acceptance stage is shown as skipped without a pass or an empty evidence matrix", async (t) => {
  const f = lab(t, [ticket(22)], {
    checks: green,
    stageAgents: { verify: { driver: "json", command: ["missing-verify-only"] } },
  });
  f.setup(worker + review);
  assert.equal(JSON.parse(f.cli("doctor", "--json")).ok, true);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const w = await workspace(t, f.repo);
  const task = await w.get("tasks/22");
  assert.equal(task.verification.status, "skipped");
  assert.equal(task.passed[4], false);
  assert.match(
    task.preflight.find((r: { stage: string }) => r.stage === "verify").message,
    /将跳过/,
  );
  assert.equal((await fetch(w.origin + "/api/tasks/22/logs/verify")).status, 404);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  const errors = watchPage(page, w.origin);
  await page.goto(w.origin + "/#task/22");
  const panel = page.locator("#detail-body");
  await panel
    .getByText(/已跳过独立验收/)
    .first()
    .waitFor();
  assert.doesNotMatch(await panel.innerText(), /本地验收已通过/);
  const phase = page.locator('.phase[data-step="4"]');
  assert.match(await phase.innerText(), /已跳过/);
  await phase.click();
  await panel.getByText("验收结论", { exact: true }).waitFor();
  assert.match(await panel.innerText(), /已跳过独立验收/);
  await page.locator('[data-tab="proof"]:visible').first().click();
  await panel.getByText("验收覆盖", { exact: true }).waitFor();
  const proof = await panel.innerText();
  assert.match(proof, /已跳过独立验收/);
  assert.match(proof, /独立审查/);
  assert.doesNotMatch(proof, /查看验收日志|条要求已通过|尚未生成独立验收报告/);
  assert.deepEqual(errors, []);
});

test("the execution editor saves a single layer, rejects command injection and shows dispatch provenance to read-only viewers", async (t) => {
  const f = lab(t, [ticket(71)]);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  const w = await workspace(t, f.repo);
  const reader = await workspace(t, f.repo, false);
  const request = {
    action: "agent",
    id: 71,
    revision: planned.revision,
    execution: { stage: "implement", value: { driver: "pi", model: "team/small" } },
  };
  assert.equal((await reader.post(request)).status, 405);
  assert.equal(
    (await w.post({ ...request, execution: { value: { driver: "pi", command: ["untrusted"] } } }))
      .status,
    409,
  );
  assert.equal(
    (await w.post({ ...request, execution: { value: { model: "wrong-for-json" } } })).status,
    409,
  );
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  await page.goto(w.origin);
  const summary = page.getByText("执行配置与来源", { exact: true });
  await summary.click();
  await page.getByRole("button", { name: "修改执行配置" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("配置层级").selectOption("implement");
  await dialog.getByLabel("执行器").selectOption("pi");
  await dialog.getByLabel("模型选择").selectOption("custom");
  await dialog.getByLabel("模型标识").fill("team/small");
  await dialog.getByRole("button", { name: "保存配置" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await w.post(request)).status, 409);
  const after = await reader.get("tasks/71");
  assert.equal(after.execution.stages.implement.model, "team/small");
  assert.equal(after.agentRuns[0].agent.driver, "json");
  assert.equal(after.agentPreview.length, 7);
  assert.ok(!JSON.stringify(after).includes("agent.mjs"));
  assert.deepEqual(errors, []);
  const view = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  await view.goto(reader.origin);
  await view.getByText("执行配置与来源", { exact: true }).click();
  assert.match(
    await view.locator("#detail-body").innerText(),
    /team\/small（任务阶段）[\s\S]*派发历史[\s\S]*json（仓库默认）/,
  );
  assert.equal(await view.locator("[data-do=agent]").count(), 0);
});

test("intake previews provenance and saves one override with the MCP grant only for the selected Issue", async (t) => {
  const f = lab(t, [ticket(72), ticket(73)], {
    mcp: { servers: [{ name: "docs", command: ["not-launched"], tools: ["lookup"] }] },
  });
  const w = await workspace(t, f.repo);
  const reader = await workspace(t, f.repo, false);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  const errors = watchPage(page, w.origin);
  const body = {
    id: 72,
    execution: { stage: "implement", value: { driver: "pi", model: "team/small" } },
  };
  assert.equal((await reader.post(body, "intake-preview")).status, 405);
  assert.equal((await w.post({ ...body, command: "whoami" }, "intake-preview")).status, 409);
  assert.equal(
    (
      await w.post(
        {
          ...body,
          execution: { value: { command: ["whoami"] } },
          action: "sync",
          create: true,
          mcp: { mode: "off", servers: [] },
        },
        "jobs",
      )
    ).status,
    409,
  );
  assert.equal((await w.post(body, "intake-preview", { "X-Ronde-Key": "bad" })).status, 403);
  await page.goto(w.origin);
  await page.locator("[data-do=run-menu]").click();
  await page.locator("[data-do=intake]").click();
  const modal = page.locator("#modal");
  await modal.getByLabel("Issue 编号").fill("72");
  await modal.getByLabel("配置层级").selectOption("implement");
  await modal.getByRole("combobox", { name: "执行器", exact: true }).selectOption("pi");
  await modal.getByLabel("模型选择").selectOption("custom");
  await modal.getByLabel("模型标识").fill("team/small");
  await modal.locator("#intake-preview summary").click();
  assert.match(await modal.locator("#intake-preview").innerText(), /team\/small（任务阶段）/);
  assert.deepEqual((await w.get("status")).tasks, []);
  await modal.getByLabel("授权方式").selectOption("manual");
  await modal.locator("[name=server]").check();
  assert.equal(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await accessible(page);
  await modal.getByRole("button", { name: "确认领取", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  await page.locator(".task-node").first().waitFor();
  const saved = await w.get("tasks/72");
  assert.deepEqual(saved.execution.stages.implement, body.execution.value);
  assert.deepEqual(saved.mcp.servers, ["docs"]);
  assert.equal((await w.get("tasks/73")).execution, undefined);
  assert.equal(f.requests().length, 0);
  assert.deepEqual(errors, []);

  const readonly = await browser.newPage();
  await readonly.goto(reader.origin);
  await readonly.locator("[data-do=run-menu]").click();
  await readonly.locator("[data-do=intake]").click();
  const form = readonly.locator("#modal");
  await form.getByLabel("Issue 编号").fill("85");
  await form.getByRole("combobox", { name: "执行器", exact: true }).selectOption("codex");
  await form.getByLabel("模型选择").selectOption("default");
  await form.getByRole("button", { name: "生成命令" }).click();
  assert.match(
    await form.locator(".generated").innerText(),
    /sync --issue 85 --new --mcp off --agent 'codex' --driver-default/,
  );
});

test("manual review shows the exact checkout and report and refuses an unchanged retry", async (t) => {
  const f = lab(t, [ticket(74)], { checks: green, maxRepairs: 0 });
  enableVerify(f);
  f.setup(
    worker +
      review
        .replace('status:"passed"', 'status:"failed"')
        .replace(
          "findings:[]",
          'findings:[{steps:"README.md:2 - inspect",actual:"bad item",expected:"fixed item"}]',
        ),
  );
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "manual", blocked.message);
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  await page.goto(w.origin + "/#task/74");
  const panel = page.locator("#detail-body");
  await panel.getByText("人工接手", { exact: true }).waitFor();
  const text = await panel.innerText();
  assert.ok(text.includes(blocked.worktree));
  assert.ok(text.includes(join(blocked.review.dir, "report.json")));
  assert.match(text, /README\.md:2/);
  const dialog = page.locator("#modal");
  await panel.getByRole("button", { name: "修复后重试" }).click();
  await dialog.locator("input[type=checkbox]").check();
  await dialog.locator("button[type=submit]").click();
  await dialog.getByText(/未检测到新的修复提交/).waitFor();
  assert.equal((await w.get("tasks/74")).revision, blocked.revision);
  writeFileSync(join(blocked.worktree, "README.md"), "initial\nitem 74 fixed\n");
  f.git("-C", blocked.worktree, "commit", "-qam", "correct item");
  await dialog.locator("button[type=submit]").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await w.get("tasks/74")).status, "queued");
  f.setup(review + verification);
  await w.job("run");
  const final = await w.get("tasks/74");
  assert.equal(final.status, "ready", final.message);
  assert.equal(final.checks.head, final.head);
  assert.notEqual(final.head, blocked.head);
  assert.ok((await w.get("tasks/74/audit")).ok);
});

test("maintenance before checks shows live requirement counts, remaining time and the next step", async (t) => {
  const f = lab(t, [ticket(75)], { checks: green, stageTimeoutSeconds: { maintain: 35 } });
  enableVerify(f);
  f.setup(
    worker.replace("gaps:[]", "gaps:[],needsRuleUpdate:true") +
      `
    if(stage==="maintain"){
      console.error("RONDE_COVERAGE A1 A1 F999");
      const end=Date.now()+25000;
      while(!existsSync(trace+".release") && Date.now()<end)
        await new Promise(r=>setTimeout(r,40));
    }` +
      maintenance +
      review +
      verification,
  );
  const w = await workspace(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = watchPage(page, w.origin);
  const job = w.job("run");
  try {
    await page.goto(w.origin);
    const panel = page.locator("#detail-body");
    await panel.getByText(/执行器自报已核对 1 \/ 3/).waitFor();
    assert.match(await panel.innerText(), /维护完成后运行仓库检查/);
    assert.equal(await panel.locator(".selected-stage h2").innerText(), "仓库检查");
    const clock = panel.locator("[data-remaining]");
    const prior = await clock.innerText();
    assert.match(prior, /^00:\d\d$/);
    await page.waitForFunction(
      '(v) => document.querySelector("[data-remaining]")?.textContent !== v',
      prior,
    );
    assert.equal((await w.get("tasks/75")).checks, undefined);
    await accessible(page);
  } finally {
    writeFileSync(f.trace + ".release", "");
    await job;
  }
  const final = await w.get("tasks/75");
  assert.equal(final.checks.status, "passed");
  assert.equal(final.status, "ready", final.message);
  assert.equal(final.maintenance.afterReview, false);
  assert.deepEqual(errors, []);
});
