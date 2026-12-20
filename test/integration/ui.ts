import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { test, type TestContext } from "node:test";
import { chromium, firefox, webkit } from "playwright-core";
import axe from "axe-core";
import { startUi } from "../../src/ui.ts";
import { load, locate } from "../../src/config.ts";
import { entrypoint, fixture, local, ticket } from "../fixture.ts";
import "./workbench.ts";

async function serve(t: TestContext, repo?: string) {
  const server = startUi(0, repo ? load(locate(repo)) : undefined);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  assert.equal(address.address, "127.0.0.1");
  return "http://127.0.0.1:" + address.port;
}

test("loopback UI only serves its own read-only routes", async (t) => {
  const origin = await serve(t);
  const root = await fetch(origin);
  assert.equal(root.status, 200);
  assert.match(root.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(origin + "/api/status", { method: "POST" })).status, 405);
  assert.equal(
    (await fetch(origin + "/api/status", { headers: { origin: "https://example.org" } })).status,
    403,
  );
  const host = await new Promise((resolve) =>
    get(origin + "/api/status", { headers: { host: "other.invalid" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }),
  );
  assert.equal(host, 403);
  for (const path of [
    "/.git/config",
    "/package.json",
    "/assets/reader.js",
    "/api/status?cwd=/tmp",
    "/../src/ui.ts",
  ])
    assert.equal((await fetch(origin + path)).status, 404);
  assert.deepEqual(await (await fetch(origin + "/api/status")).json(), { demo: true });
});

test(
  "ui --live distinguishes a pending choice from implementation and closes cleanly",
  { timeout: 20000 },
  async (t) => {
    const f = fixture(t);
    f.env.TMPDIR = f.root;
    const { root } = JSON.parse(f.cli("demo", "--json"));
    const child = spawn(
      process.execPath,
      [entrypoint, "ui", "--live", "-C", root, "--port", "0", "--json"],
      { cwd: f.root, env: f.env },
    );
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    const closed = once(child, "close");
    let errors = "";
    child.stderr.on("data", (data) => (errors += data));
    const [line] = await once(child.stdout, "data");
    const { url, demo } = JSON.parse(line.toString());
    assert.equal(demo, false);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const current = async () => {
      const { tasks } = (await (await fetch(url + "api/status")).json()) as {
        tasks: Array<{ id: number; phase: string; stage: number }>;
      };
      const issue = tasks.find((row) => row.id === 3);
      assert.ok(issue);
      return issue;
    };
    const decision = await current();
    assert.equal(decision.phase, "选择方案");
    assert.equal(decision.stage, 0);
    f.cli("-C", root, "choose", "3", "2", "--version", "1");
    assert.equal((await current()).phase, "实现");
    child.kill("SIGINT");
    assert.equal((await closed)[0], 0, errors);
    assert.equal(errors, "");
  },
);

const browsers = process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium];
for (const engine of browsers)
  test(
    engine.name() + " · compare, interact, shuffle, persist and export independent reviews",
    async (t) => {
      const origin = await serve(t);
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({
        locale: "zh-CN",
        viewport: { width: 1440, height: 900 },
      });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("request", (r) => {
        if (new URL(r.url()).origin !== origin) errors.push(r.url());
      });
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await page.goto(origin);
      const tree = page.locator("[data-kind=tree]");
      const inbox = page.locator("[data-kind=inbox]");
      const monitor = page.locator("[data-kind=monitor]");
      await page.locator(".map").waitFor();
      assert.equal(await page.locator(".surface:visible").count(), 3);
      const count = monitor.locator(".value b");
      await page.locator("#pause").click();
      const initial = await count.textContent();
      await page.waitForTimeout(1050);
      assert.equal(await count.textContent(), initial);
      await page.locator("#pause").click();
      assert.ok(initial);
      await count.filter({ hasNotText: initial }).waitFor();
      await page.evaluate(axe.source);
      const issues =
        await page.evaluate(`(async()=> (await axe.run(document,{resultTypes:["violations"]})).violations
    .map(v=>[v.id,v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary])]))()`);
      assert.deepEqual(issues, []);
      for (const [width, height] of [
        [1280, 720],
        [1024, 768],
        [390, 844],
        [320, 680],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height });
        assert.equal(
          await page.evaluate(
            "document.documentElement.scrollWidth-document.documentElement.clientWidth",
          ),
          0,
        );
        if (width >= 1024) {
          assert.equal(
            await page.evaluate(
              "new Set([...document.querySelectorAll('.surface')].map(el=>el.offsetTop)).size",
            ),
            1,
          );
          assert.deepEqual(
            await page.evaluate(
              "[...document.querySelectorAll('.sources,.rows,.tracks')].filter(el=>el.scrollHeight-el.clientHeight>1).map(el=>el.className)",
            ),
            [],
            String(width),
          );
        }
      }
      await tree.locator("[data-source='127']").click();
      await tree.locator(".phase.attention").click();
      await tree.getByRole("button", { name: "显示 99+" }).click();
      assert.equal(await page.locator(".source .running").count(), 3);
      assert.equal(await page.locator(".issue .running").count(), 3);
      assert.equal(await page.locator(".track.running").count(), 3);
      await page.locator("#reset").click();
      await inbox.locator("[data-filter=attention]").click();
      assert.equal(await inbox.locator(".issue").count(), 1);
      await inbox.locator("[data-search]").click();
      await inbox.locator("input[type=search]").fill("125");
      assert.equal(await inbox.locator(".issue").count(), 1);
      await inbox.locator(".issue").click();
      await inbox.locator(".issue[aria-expanded=true] + .fold").waitFor();
      assert.match((await inbox.locator(".detail p").textContent()) ?? "", /#128/);
      await page.keyboard.press("Escape");
      await monitor.locator("select").selectOption("15");
      assert.equal(await monitor.locator(".scale span").first().textContent(), "−15s");
      await monitor.locator("[data-track='127']").click();
      await monitor.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("dialog").count(), 0);

      await tree.locator(".expand").click();
      assert.equal(await page.locator(".surface:visible").count(), 1);
      await page.keyboard.press("ArrowRight");
      assert.ok(await inbox.isVisible());
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(".surface:visible").count(), 3);

      await tree.locator(".favorite").click();
      await inbox.getByRole("button", { name: "清晰", exact: true }).click();
      await inbox.locator(".add").click();
      await inbox.getByLabel("新标签").fill("简洁");
      await page.keyboard.press("Enter");
      await monitor.locator("textarea").fill("想看更多阶段细节\n<示例>");
      const order = () =>
        page.evaluate("[...document.querySelectorAll('section')].map(s=>s.dataset.kind)");
      const before = await order();
      await page.locator("#shuffle").click();
      const shuffled = await order();
      assert.notDeepEqual(shuffled, before);
      await page.reload();
      await page.locator(".map").waitFor();
      assert.deepEqual(await order(), shuffled);
      assert.equal(await tree.locator(".favorite").getAttribute("aria-pressed"), "true");
      assert.deepEqual(await inbox.locator(".tags [aria-pressed=true]").allTextContents(), [
        "清晰",
        "简洁",
      ]);
      assert.equal(await monitor.locator("textarea").inputValue(), "想看更多阶段细节\n<示例>");
      const download = page.waitForEvent("download");
      await page.locator("#export").click();
      const data = JSON.parse(readFileSync(await (await download).path(), "utf8"));
      assert.deepEqual(
        data.map((row: { view: string }) => row.view),
        shuffled,
      );
      for (const row of data) {
        assert.equal(row.favorite, row.view === "tree");
        assert.deepEqual(row.tags, row.view === "inbox" ? ["清晰", "简洁"] : []);
        assert.equal(row.comment, row.view === "monitor" ? "想看更多阶段细节\n<示例>" : "");
      }
      assert.deepEqual(errors, []);
    },
  );

test("live view polls an isolated repository, escapes issue titles, and flags stale data", async (t) => {
  const issue = ticket(1, { title: '<img src="x"> & 状态', body: "Private issue body" });
  const f = local(t, [issue]);
  const origin = await serve(t, f.repo);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce", locale: "zh-CN" });
  page.setDefaultTimeout(8500);
  await page.goto(origin);
  await page.getByText("本地还没有任务").first().waitFor();
  f.cli("sync");
  const title = page.locator(".task-node .subject b");
  await title.waitFor();
  assert.equal(await title.textContent(), issue.title);
  assert.equal(await page.locator(".workbench img").count(), 0);
  const text = await (await fetch(origin + "/api/status")).text();
  assert.ok(!text.includes(issue.body) && !text.includes(f.root));
  assert.equal(await page.locator("[data-answer]").count(), 0);
  await page.locator(".task-node").click();
  await page.locator("#detail-body").getByText(issue.body).waitFor();
  await page.locator("[data-do=task-command]").click();
  assert.match((await page.locator("#modal code").first().textContent())!, /show 1$/);
  await page.keyboard.press("Escape");
  f.configure({ label: "different" });
  await page.locator("#refresh").click();
  await page.locator("#warning").waitFor();
  assert.match(await page.locator("#warning").innerText(), /上次/);
  assert.equal(await title.textContent(), issue.title);
});
