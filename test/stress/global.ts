import { strict as assert } from "node:assert";
import { once } from "node:events";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, firefox } from "playwright-core";
import { local, ticket } from "../fixture.ts";
import { startUi } from "../../src/ui.ts";
test("ten thousand issues across ten repositories", { timeout: 120000 }, async (t) => {
  const repos = Array.from({ length: 10 }, (_, i) =>
    local(
      t,
      Array.from({ length: 1000 }, (_, n) =>
        ticket(n + 1, {
          title: "r" + i + " · 搜索与排序 · " + (n + 1),
          body: "protected issue details ".repeat(20),
        }),
      ),
    ),
  );
  const file = join(repos[0]!.root, "global.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      repositories: repos.map((f, i) => ({ id: "repo" + i, root: f.repo })),
    }),
  );
  const time = performance.now();
  const sync = JSON.parse(repos[0]!.cli("sync", "--registry", file, "--json"));
  assert.equal(sync.totals.tasks, 10000);
  const load = performance.now();
  const srv = startUi(0, undefined, { registry: file, maxWorkers: 3 });
  t.after(() => {
    srv.close();
    srv.closeAllConnections();
  });
  await once(srv, "listening");
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://127.0.0.1:" + addr.port;
  const first = await fetch(origin + "/api/repositories");
  const etag = first.headers.get("ETag");
  assert.ok(etag);
  const snapshot = await first.text();
  assert.equal(JSON.parse(snapshot).tasks.length, 10000);
  assert.ok(!snapshot.includes("protected issue details"));
  const idle = performance.now();
  for (let i = 0; i < 15; i++) {
    const next = await fetch(origin + "/api/repositories", { headers: { "If-None-Match": etag } });
    assert.equal(next.status, 304);
    assert.equal((await next.arrayBuffer()).byteLength, 0);
  }
  t.diagnostic(
    JSON.stringify({
      syncMs: Math.round(load - time),
      firstMs: Math.round(idle - load),
      snapshotBytes: Buffer.byteLength(snapshot),
      idleMs: (performance.now() - idle) / 15,
    }),
  );
  for (const engine of process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ locale: "zh-CN" });
      const now = performance.now();
      await page.goto(origin);
      await page.locator("#task-list a").first().waitFor();
      assert.equal(await page.locator("#task-list a").count(), 60);
      const loaded = performance.now();
      await page.locator("#more").click();
      assert.equal(await page.locator("#task-list a").count(), 120);
      await page.locator("#query").fill("repo7#1000");
      assert.equal(await page.locator("#task-list a").count(), 1);
      assert.equal(
        await page.locator("#task-list a").first().getAttribute("href"),
        "/repos/repo7/#task/1000",
      );
      await page.locator("#task-list a").first().click();
      await page.waitForURL("**/repos/repo7/#task/1000/**");
      await page.locator("#detail-body .context").waitFor();
      assert.equal(
        await page.locator(".task-node[aria-pressed=true]").getAttribute("data-id"),
        "1000",
      );
      t.diagnostic(engine.name() + " · load " + Math.round(loaded - now) + "ms");
    } finally {
      await browser.close();
    }
  }
});
