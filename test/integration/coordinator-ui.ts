import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import axe from "axe-core";
import { chromium, firefox, webkit } from "playwright-core";
import { entrypoint, lab, ticket } from "../fixture.ts";
import { worker, green } from "../actors.ts";
import { openWorkbench } from "./install.ts";

for (const engine of process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium])
  test(
    engine.name() +
      " global coordination links to scoped waits, original evidence and a revision-checked pause",
    async (t) => {
      const f = lab(
        t,
        [
          ticket(17, { title: "归档状态无法筛选已关闭任务" }),
          ticket(22, { title: "校验重复预约并保留已有断言" }),
          ticket(23, { title: "修正跨时区的日历日期" }),
        ],
        { checks: green, coordinator: { mode: "adaptive" }, maxRepairs: 5 },
      );
      f.setup(
        worker +
          `
    if(stage==="assess"&&issue.number===17)reply({...assessment,draft:{...draft,questions:["Which view?"]}});
    if(stage==="review")reply({
      status:"failed",summary:"duplicate",risks:[],gaps:[],features:[],probes:[],
      findings:[{steps:"Read README.md",expected:"Unique",actual:"Duplicate"}]
    });
  `,
      );
      f.cli("run", "--issue", "22");
      f.cli("run", "--issue", "17");
      const registry = join(f.root, "registry.json");
      f.cli("repos", "add", "pilot", "--registry", registry);
      const { url } = await openWorkbench(t, entrypoint, f.repo, f.env, { registry, manage: true });
      const browser = await engine.launch({ headless: true });
      t.after(() => browser.close());
      const page = await browser.newPage({
        viewport: { width: 1360, height: 840 },
        locale: "zh-CN",
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });
      page.setDefaultTimeout(6000);
      await page.goto(url);
      await page.locator("#global-coordinator summary").focus();
      await page.keyboard.press("Enter");
      await page.locator("#global-incidents a").first().click();
      await page.locator(".coord-case").first().waitFor();
      assert.match(await page.locator(".coord-case").first().innerText(), /4 次/);
      assert.match(await page.locator("#coordinator").innerText(), /等待人工决定/);
      assert.match(await page.locator("#coordinator").innerText(), /未授权持续执行/);
      await page.evaluate(axe.source);
      for (const width of [1360, 1040, 930, 768, 661, 660, 422, 390, 320]) {
        await page.setViewportSize({ width, height: 840 });
        await page.evaluate(
          "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",
        );
        const overflow = await page.evaluate(
          `[...document.querySelectorAll(".mast, .mast .switcher, #coordinator, .coord-case, .coord-task, .coord-summary")].filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>[n.className,n.scrollWidth,n.clientWidth])`,
        );
        assert.deepEqual(overflow, [], String(width) + " " + JSON.stringify(overflow));
        if (width === 1360 || width === 390) {
          // WebKit capture inserts an inline style blocked by the real workbench CSP.
          if (process.env.RONDE_UI_CAPTURE && engine.name() !== "webkit")
            await page.screenshot({
              path: join(
                process.env.RONDE_UI_CAPTURE,
                "coordinator-" + engine.name() + "-" + width + ".png",
              ),
            });
          const violations = await page.evaluate(
            `(async()=> (await axe.run(document,{resultTypes:["violations"]})).violations.map(v=>[v.id,v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary])]))()`,
          );
          assert.deepEqual(violations, [], JSON.stringify(violations));
        }
      }
      await page.locator(".coord-case .link").first().click();
      await page.locator(".coord-record").first().waitFor();
      assert.match(page.url(), /#task\/22\/\d\/history/);
      await page.locator(".coord-record [data-do=evidence-event]").first().focus();
      await page.keyboard.press("Enter");
      assert.ok(await page.locator(".event:focus").count());
      await page.locator('[data-page="coordinator"]').click();
      await page.locator(".coord-task a", { hasText: "#17" }).click();
      await page.locator(".coord-record").first().waitFor();
      await page.locator('[data-do="task-menu"]').click();
      await page.getByText("暂停持续执行", { exact: true }).click();
      await page.getByRole("button", { name: "确认暂停" }).click();
      await page.locator(".headline-meta", { hasText: "已暂停" }).waitFor();
      assert.equal(JSON.parse(f.cli("show", "17", "--json")).intent.mode, "paused");
      assert.deepEqual(errors, []);
    },
  );
