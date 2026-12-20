// Browser timing is diagnostic. The pass conditions are correct selection,
// filter scope and focus, regardless of the host's current load.
import { strict as assert } from "node:assert";
import { statSync } from "node:fs";
import { test } from "node:test";
import { chromium, firefox, webkit } from "playwright-core";
import { lab, ticket } from "../fixture.ts";

const total = Number(process.argv[2] ?? 1000);
const repetitions = Number(process.argv[3] ?? 1);
const browsers = process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium];
assert.ok(Number.isSafeInteger(total) && total >= 100 && total <= 5000);
assert.ok(Number.isSafeInteger(repetitions) && repetitions >= 1 && repetitions <= 20);

test("large local queue keeps selection, keyboard focus and result counts in sync", async (t) => {
  const f = lab(
    t,
    Array.from({ length: total }, (_, i) =>
      ticket(i + 1, {
        title: (i % 5 === 0 ? "优先处理" : "回归检查") + " · 收件箱 " + (i + 1),
        body: "保留现有的消息入口和未读提醒。".repeat(18),
        dependencies: i % 2 === 0 ? [total + 1] : [],
      }),
    ),
  );
  f.cli("sync");
  const { url, path, tasks } = JSON.parse(f.cli("report", "--json"));
  assert.equal(tasks, total);
  for (const engine of browsers) {
    const browser = await engine.launch({ headless: true });
    try {
      for (let run = 0; run < repetitions; run++) {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
          reducedMotion: "reduce",
          locale: "zh-CN",
        });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("request", (req) => {
          if (!req.url().startsWith("file:") && !req.url().startsWith("data:"))
            errors.push(req.url());
        });
        const started = performance.now();
        await page.goto(url, { timeout: 90000 });
        const elapsed = performance.now() - started;
        const metrics = (await page.evaluate(`(async()=>{
          const rows=Array.from(document.querySelectorAll("aside a.row"));
          const search=document.querySelector("aside input");
          const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
          const switches=[], filters=[];
          for(const index of [rows.length-1,0,11,35,rows.length-7,49,rows.length-2,3,2,1,0]){
            await frame();
            const row=rows[index];
            const before=performance.now();
            await new Promise((resolve,reject)=>{
              const timer=setTimeout(()=>reject(new Error("no navigation for "+row.hash)),5000);
              window.addEventListener("hashchange",()=>{clearTimeout(timer);resolve()}, {once:true});
              row.click();
            });
            const article=document.activeElement.closest("article");
            if(article?.dataset.issue!==row.hash.slice(7)) throw Error("unexpected selection at "+row.hash);
            const box=article.getBoundingClientRect();
            switches.push(performance.now()-before);
            if(row.getAttribute("aria-current")!=="page"||box.width<=0||article.hidden||document.activeElement!==article.querySelector("h1"))
              throw Error("selection or focus lost at "+row.hash);
            await frame();
            const item=row.getBoundingClientRect();
            const list=document.querySelector("aside .tasks").getBoundingClientRect();
            if(item.top<list.top-1||item.bottom>list.bottom+1)
              throw Error("selected row is outside list at "+row.hash+" "+JSON.stringify({item,list}));
          }
          for(const q of ["优先","优先处","优先处理","#99","#999","不匹配","回归",""]){
            await frame();
            const before=performance.now();
            search.value=q;
            search.dispatchEvent(new Event("input",{bubbles:true}));
            document.querySelector(".tasks").getBoundingClientRect();
            filters.push(performance.now()-before);
            const count=rows.filter(r=>!r.hidden).length;
            const expected=rows.filter(r=>r.textContent.includes(q)).length;
            const labels=Array.from(document.querySelectorAll("aside .group h2 span"));
            if(count!==expected||labels.reduce((n,el)=>n+Number(el.textContent),0)!==expected||document.querySelector("#no-matches").hidden!==(expected>0))
              throw Error("bad count for "+q);
          }
          return {switches,filters,rows:rows.length,current:rows.filter(r=>r.getAttribute("aria-current")==="page").length};
        })()`)) as { switches: number[]; filters: number[]; rows: number; current: number };
        assert.deepEqual(errors, []);
        assert.equal(metrics.current, 1);
        assert.equal(metrics.rows, total);
        await page.close();
        const round = (v: number) => Math.round(v * 100) / 100;
        console.log(
          JSON.stringify({
            engine: engine.name(),
            total,
            run: run + 1,
            bytes: statSync(path).size,
            loadMs: round(elapsed),
            switchMs: metrics.switches.map(round),
            filterMs: metrics.filters.map(round),
          }),
        );
      }
    } finally {
      await browser.close();
    }
  }
});
