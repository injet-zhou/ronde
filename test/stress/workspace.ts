import { strict as assert } from "node:assert";
import { once } from "node:events";
import { test } from "node:test";
import { chromium, webkit, firefox } from "playwright-core";
import { local, ticket } from "../fixture.ts";
import { load, locate } from "../../src/config.ts";
import { startUi } from "../../src/ui.ts";

const engines = process.argv.includes("--all")
  ? [chromium, firefox, webkit]
  : process.argv.includes("--webkit")
    ? [webkit]
    : [chromium];
const total = Number(process.argv.find((n, i) => i > 1 && /^\d+$/.test(n)) ?? 1000);

test("an idle live queue avoids retransmitting archived data and keeps the selection reachable after filtering", async (t) => {
  const f = local(
    t,
    Array.from({ length: total }, (_, i) =>
      ticket(i + 1, {
        title:
          (i % 4 ? "会话列表" : "交互回归") +
          " · " +
          (i + 1) +
          (i % 6 === 0 ? " · 在窄屏幕调整多语言收件箱里较长的消息标题并保留原有预览逻辑" : ""),
        body: "The report must not re-send the full issue, evidence or logs. ".repeat(30),
        dependencies: i % 2 ? [total + 5] : [],
      }),
    ),
  );
  f.cli("sync");
  const server = startUi(0, load(locate(f.repo)));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const first = await fetch(origin + "/api/status");
  const bytes = (await first.arrayBuffer()).byteLength;
  const tag = first.headers.get("etag");
  assert.ok(tag);
  const started = performance.now();
  for (let i = 0; i < 10; i++) {
    const same = await fetch(origin + "/api/status", { headers: { "If-None-Match": tag } });
    assert.equal(same.status, 304);
    assert.equal((await same.arrayBuffer()).byteLength, 0);
  }
  const idleMs = (performance.now() - started) / 10;
  for (const engine of engines) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({
        locale: "zh-CN",
        reducedMotion: "reduce",
        viewport: { width: 1360, height: 800 },
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const tick = performance.now();
      await page.goto(origin);
      await page.locator("#detail-body .context").waitFor();
      const loadMs = performance.now() - tick;
      const stats = (await page.evaluate(`(async()=>{
        const lane=document.querySelector("#lane");
        const query=document.querySelector("#query");
        const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
        const time=(func)=>{const start=performance.now();func();lane.getBoundingClientRect();return +(performance.now()-start).toFixed(1)};
        const searches=[],switches=[];
        for(const value of ["交","交互","交互回归","#96","#965","找不到","会话",""]){
          await frame();
          searches.push(time(()=>{
            query.value=value;
            query.dispatchEvent(new Event("input",{bubbles:true}));
          }));
          if(value==="找不到" && document.querySelector("#empty").hidden)throw new Error("empty state");
        }
        query.blur();
        await frame();
        const rendered=lane.children.length;
        for(const amount of [0,1,.45,.77,.21,0,1]){
          lane.scrollTop=(lane.scrollHeight-lane.clientHeight)*amount;
          await frame();await frame();
          const rect=lane.getBoundingClientRect();
          const cards=[...lane.querySelectorAll(".task-node")].filter(el=>{
            const {top,bottom}=el.getBoundingClientRect();return top>=rect.top&&bottom<=rect.bottom;
          });
          const button=cards.at(amount===1?-1:0);
          if(!button)throw new Error("missing visible target at "+amount+" "+JSON.stringify([lane.scrollTop,lane.scrollHeight,lane.clientHeight,lane.firstElementChild.dataset.id,lane.firstElementChild.getBoundingClientRect().top,lane.lastElementChild.dataset.id,lane.lastElementChild.getBoundingClientRect().bottom,rect.top,rect.bottom,lane.style.cssText]));
          switches.push(time(()=>button.click()));
          await frame();
          if(button.getAttribute("aria-pressed")!=="true"||!document.querySelector("#wires path"))throw new Error("lost connection or selection");
        }
        return {rendered,searches,switches,current:lane.querySelector("[aria-pressed=true]").dataset.id};
      })()`)) as { rendered: number; searches: number[]; switches: number[]; current: string };
      assert.equal(stats.current, "1");
      if (total > 60) assert.ok(stats.rendered < 50);
      const monitor = performance.now();
      await page.locator("[data-page=overview]").click();
      await page.locator(".progress-row").first().waitFor();
      const overviewMs = Math.round(performance.now() - monitor);
      assert.equal(await page.locator(".progress-row").count(), Math.min(40, total));
      if (total > 40) {
        await page.locator("[data-section=fleet]").click();
        assert.equal(await page.locator(".progress-row").count(), Math.min(80, total));
      }
      await page.locator("[data-page=retro]").click();
      await page.locator(".retro-tools [data-value=active]").click();
      await page.locator(".trial-active").first().waitFor();
      assert.equal(await page.locator(".trial-active").count(), Math.min(40, total));
      if (total > 40) {
        await page.locator("[data-section=trials]").click();
        assert.equal(await page.locator(".trial-active").count(), Math.min(80, total));
        await page.locator("#retro-query").fill("#" + total);
        assert.equal(await page.locator(".trial-active").count(), 1);
      }
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          engine: engine.name(),
          total,
          bytes,
          overviewMs,
          idleMs: Math.round(idleMs * 10) / 10,
          loadMs: Math.round(loadMs),
          ...stats,
        }),
      );
    } finally {
      await browser.close();
    }
  }
});
