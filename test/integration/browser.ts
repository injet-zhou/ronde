import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import axe from "axe-core";
import { chromium, firefox, webkit } from "playwright-core";
import { trialFixture } from "./trial.ts";
import { ghFlow } from "../github-fixture.ts";
import { green, worker, review, maintenance } from "../actors.ts";
import { crashController, enableVerify, entrypoint, fixture, lab, ticket } from "../fixture.ts";

const capture = process.argv.includes("--screenshots")
  ? mkdtempSync(join(tmpdir(), "ronde-ui-"))
  : null;
if (capture) console.log("Screenshots " + capture);
const browsers = process.argv.includes("--all") ? [chromium, firefox, webkit] : [chromium];

for (const engine of browsers)
  test(
    engine.name() +
      " loads a local report offline, filters tasks and copies only explicit commands",
    async (t) => {
      const f = fixture(t);
      f.env.TMPDIR = f.root;
      const { report, tasks, root, mergeScript } = JSON.parse(f.cli("demo", "--json"));
      const browser = await engine.launch({ headless: true });
      t.after(async () => {
        await browser.close();
      });
      const page = await browser.newPage({
        viewport: { width: 1440, height: 960 },
        locale: "zh-CN",
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      const outgoing: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (line) => {
        if (line.type() === "error") errors.push(line.text());
      });
      page.on("request", (request) => {
        if (!/^(file:|data:)/.test(request.url())) outgoing.push(request.url());
      });
      await page.route(/^https?:/, (route) => route.abort());
      await page.addInitScript(
        `Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text}}})`,
      );
      page.setDefaultTimeout(5000);
      const shoot = async (name: string) => {
        // Playwright's WebKit screenshot path injects an unsigned style element.
        // Keep that browser's CSP checks intact and capture in the other engines.
        if (capture && engine.name() !== "webkit")
          await page.screenshot({
            path: join(capture, engine.name() + "-" + name + ".png"),
            fullPage: true,
            caret: "initial",
          });
      };
      const audit = async (screen: string) => {
        if (!(await page.evaluate("!!window.axe"))) await page.evaluate(axe.source);
        const issues = await page.evaluate(`(async()=>{
          const results=await axe.run(document,{resultTypes:["violations"]});
          return results.violations.map(v=>({
            rule:v.id,elements:v.nodes.map(n=>[n.target,n.failureSummary]).slice(0,4)
          }));
        })()`);
        assert.deepEqual(issues, [], screen + " · " + JSON.stringify(issues));
      };
      const noOverflow = async () =>
        assert.equal(
          await page.evaluate(
            "document.documentElement.scrollWidth - document.documentElement.clientWidth",
          ),
          0,
          page.url(),
        );
      await page.goto(report.url);
      assert.equal(
        await page.evaluate("getComputedStyle(document.querySelector('.workspace')).display"),
        "grid",
      );
      assert.equal(await page.locator("article:visible h1").innerText(), "收件箱看起来不太对");
      assert.equal(await page.locator("figure img:visible").count(), 2);
      assert.equal(
        await page.evaluate("[...document.images].every(img=>img.naturalWidth>0)"),
        true,
        errors.join("\n"),
      );
      await noOverflow();
      await shoot("queue");
      await audit("queue");
      const preview = page.getByRole("dialog", { name: "/inbox · 松绿" });
      await page.getByRole("button", { name: "放大 /inbox · 松绿" }).click();
      await preview.waitFor();
      await audit("sample preview");
      assert.equal(await preview.locator("img").getAttribute("alt"), "/inbox · 松绿");
      await noOverflow();
      await page.keyboard.press("Escape");
      assert.equal(await preview.isVisible(), false);
      await page.locator("[data-copy='ronde choose 3 2 --version 1']").click();
      assert.equal(await page.evaluate("window.copied"), "ronde choose 3 2 --version 1");
      const terminal = page.getByRole("dialog", { name: "终端命令" });
      const launcher = page.getByRole("button", { name: /local\/inbox.*终端命令/ });
      await launcher.click();
      await terminal.waitFor();
      assert.equal(await page.locator("#notice").isVisible(), false);
      await terminal.getByRole("checkbox").check();
      const full = "node '" + entrypoint.replaceAll("'", "'\\''") + "' -C '" + root + "'";
      const status = terminal.locator("button.copy").first();
      assert.equal(await status.locator("code").textContent(), full + " status");
      assert.equal(
        await terminal.locator("button.copy").nth(1).getAttribute("data-copy"),
        full + " status --attention",
      );
      await audit("terminal");
      await shoot("terminal");
      await status.click();
      assert.equal(await page.evaluate("window.copied"), full + " status");
      await page.keyboard.press("Escape");
      const choice = page.locator("figcaption .copy:visible").last();
      await choice.click();
      assert.equal(await page.evaluate("window.copied"), full + " choose 3 2 --version 1");
      assert.equal(
        await choice.locator("code").textContent(),
        await page.evaluate("window.copied"),
      );
      const effort = page.getByLabel(/本次用时/);
      await effort.fill("0; exit");
      assert.ok(await choice.isDisabled());
      assert.equal(await choice.getAttribute("data-copy"), "");
      assert.equal(await effort.getAttribute("aria-invalid"), "true");
      assert.ok(!(await page.locator(".revise button").first().isEnabled()));
      await audit("invalid effort");
      await effort.fill("0.25");
      assert.ok(await choice.isEnabled());
      assert.ok(!(await page.locator(".revise button").first().isEnabled()));
      await choice.click();
      assert.equal(
        await page.evaluate("window.copied"),
        full + " --add-minutes 0.25 choose 3 2 --version 1",
      );
      await launcher.click();
      await terminal.getByRole("checkbox").uncheck();
      await terminal.locator(".close").click();
      assert.equal(
        await choice.getAttribute("data-copy"),
        "ronde --add-minutes 0.25 choose 3 2 --version 1",
      );
      await effort.fill("");
      assert.equal(await choice.getAttribute("data-copy"), "ronde choose 3 2 --version 1");
      await effort.fill("0.5");
      const adjustment = page.locator(".revise");
      await adjustment.locator("summary").click();
      await adjustment.locator("textarea").fill("保留标题，换一组色板");
      const draft = await adjustment.locator(".copy").getAttribute("data-copy");
      assert.match(draft!, /--add-minutes 0\.5 revise 3/);
      await page.getByRole("searchbox").fill("99");
      assert.equal(await page.locator(".row:visible").count(), 1);
      await page.getByRole("searchbox").press("Enter");
      await page.locator("article[data-issue='1']").waitFor({ state: "visible" });
      assert.equal(await page.locator(".criterion:visible").count(), 3);
      await page.getByRole("searchbox").fill("");
      await shoot("acceptance");
      await audit("evidence");
      const appliedRules = page
        .locator("article:visible details")
        .filter({ has: page.locator("summary").filter({ hasText: "验证规则 · 1 个文件" }) });
      assert.equal(await appliedRules.count(), 1);
      await appliedRules.locator("summary").click();
      const details = await appliedRules.innerText();
      assert.match(details, /badge\.test\.mjs/);
      assert.match(details, /100 条未读消息时显示 99\+/);
      assert.match(details, /A1 · 超过 99 条时显示 99\+/);
      assert.equal(await appliedRules.locator("button").count(), 0);
      const recordUrl = await appliedRules
        .getByRole("link", { name: "维护记录" })
        .getAttribute("href");
      assert.equal(recordUrl, pathToFileURL(join(tasks[0].maintenance.dir, "report.json")).href);
      await audit("rule evidence");
      await noOverflow();
      await appliedRules.locator("summary").click();
      const record = page
        .locator("article:visible details")
        .filter({ has: page.locator("summary").filter({ hasText: "执行记录" }) });
      await record.locator("summary").click();
      assert.ok(await record.evaluate((el) => el.hasAttribute("open")));
      await record.locator('[data-copy="ronde audit 1"]').click();
      assert.equal(await page.evaluate("window.copied"), "ronde audit 1");
      await page.getByRole("link", { name: "试运行" }).click();
      await page.locator("#trial").waitFor({ state: "visible" });
      await page.getByRole("link", { name: "工作队列" }).click();
      await page.locator(".row[href='#issue-2']").click();
      await page.locator("a.dependency").click();
      await page.locator("article[data-issue='1']").waitFor({ state: "visible" });
      assert.ok(await record.evaluate((el) => el.hasAttribute("open")));
      await page.locator(".row[href='#issue-3']").click();
      await page.locator("article[data-issue='3']").waitFor({ state: "visible" });
      assert.equal(await effort.inputValue(), "0.5");
      assert.ok(await adjustment.locator("textarea").isVisible());
      assert.equal(await adjustment.locator("textarea").inputValue(), "保留标题，换一组色板");
      assert.equal(await adjustment.locator(".copy").getAttribute("data-copy"), draft);
      await adjustment.locator("textarea").fill("");
      await adjustment.locator("summary").click();
      await effort.fill("");
      await page.evaluate("document.activeElement.blur();scrollTo(0,0)");
      for (const width of [1024, 900, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await noOverflow();
        if (width === 390) await audit("mobile choices");
        if (width === 390 || width === 1024) await shoot("width-" + width);
      }
      await launcher.click();
      await terminal.getByRole("checkbox").check();
      await noOverflow();
      assert.equal(await terminal.evaluate((el) => el.scrollWidth - el.clientWidth), 0);
      await audit("mobile terminal");
      await terminal.locator(".close").click();
      await noOverflow();
      // A mobile deep link can address a card far outside the visible strip.
      // Returning to the queue should show the task that the article describes.
      await page.goto(report.url + "#issue-2");
      await page.reload();
      const selectedCard = page.locator('.tasks [aria-current="page"]');
      const selectedVisible = async () => {
        assert.equal(await selectedCard.getAttribute("href"), "#issue-2");
        assert.ok(
          await selectedCard.evaluate((row) => {
            const card = row.getBoundingClientRect();
            const strip = row.closest(".tasks")!.getBoundingClientRect();
            return card.left >= strip.left - 1 && card.right <= strip.right + 1;
          }),
          "selected mobile task is clipped or scrolled out of view",
        );
      };
      await selectedVisible();
      await page.getByRole("link", { name: "试运行" }).click();
      await page.locator("#trial").waitFor({ state: "visible" });
      await page.getByRole("link", { name: "工作队列" }).click();
      await page.locator("#queue").waitFor({ state: "visible" });
      await selectedVisible();
      await page.goto(pathToFileURL(tasks[2].preview).href);
      assert.ok(await launcher.isVisible());
      assert.equal(await page.locator("figure:visible").count(), 2);
      await noOverflow();
      await page.setViewportSize({ width: 1280, height: 830 });
      await shoot("choices");
      await audit("standalone samples");

      await page.getByRole("button", { name: "放大 /inbox · 赤陶" }).click();
      await page.getByRole("button", { name: "关闭" }).click();
      await page.evaluate(
        `document.querySelector("figure img").src="data:image/svg+xml;base64,Yg=="`,
      );
      await page.getByRole("alert").waitFor();
      assert.ok(await page.locator("figcaption .copy").first().isDisabled());
      assert.ok(await page.locator("figcaption .copy").last().isDisabled());
      await effort.fill("1.5");
      assert.ok(await page.locator("figcaption .copy").last().isDisabled());
      await page.locator(".revise summary").click();
      await page.locator(".revise textarea").fill("换一组配色");
      await audit("revision");
      await page.locator(".revise button").click();
      assert.equal(
        await page.evaluate("window.copied"),
        "ronde --add-minutes 1.5 revise 3 --version 1 -- '换一组配色'",
      );
      await noOverflow();
      execFileSync(process.execPath, [mergeScript, "1"], {
        cwd: root,
        env: f.env,
        stdio: "ignore",
      });
      f.cli("-C", root, "sync");
      f.cli("-C", root, "record", "1", "--minutes", "4");
      const revision = JSON.parse(f.cli("-C", root, "show", "1", "--json")).revision;
      f.cli("-C", root, "report", "--active");
      await page.goto(report.url + "#trial");
      await launcher.click();
      assert.equal(
        await terminal.locator(".copy").last().getAttribute("data-copy"),
        "ronde run --report --active",
      );
      await terminal.locator(".close").click();
      const edit = page.getByRole("button", { name: "记录 #1" });
      await audit("trial");
      await page.locator(".trial-proof summary").click();
      await page.locator(".trial-proof .copy").click();
      assert.equal(await page.evaluate("window.copied"), "ronde show 1");
      await audit("archived evidence");
      await page.locator(".trial-proof summary").click();
      await edit.click();
      const dialog = page.getByRole("dialog", { name: "记录 #1" });
      assert.equal(await dialog.getByLabel("累计人工分钟").inputValue(), "4");
      const command = dialog.locator("[data-copy]");
      assert.ok(await command.isDisabled());
      await dialog.getByLabel("累计人工分钟").fill("");
      assert.equal(
        await command.getAttribute("data-copy"),
        "ronde record 1 --revision " + revision + " --minutes unknown",
      );
      await dialog.getByLabel("累计人工分钟").fill("4");
      await dialog.getByLabel("对照分钟").fill("-1");
      assert.ok(await command.isDisabled());
      await dialog.getByLabel("对照分钟").fill("25.5");
      await dialog.getByLabel("回归情况").selectOption("no");
      await dialog.getByLabel("备注").fill("owner's notes");
      await shoot("trial");
      await audit("trial entry");
      await command.click();
      assert.equal(
        await page.evaluate("window.copied"),
        "ronde record 1 --revision " +
          revision +
          " --baseline 25.5 --regression no --note='owner'\\''s notes'",
      );
      await noOverflow();
      await page.setViewportSize({ width: 320, height: 640 });
      await noOverflow();
      await page.keyboard.press("Escape");
      assert.equal(await dialog.isVisible(), false);
      await page.setViewportSize({ width: 1280, height: 830 });
      assert.equal(JSON.parse(f.cli("-C", root, "metrics", "--json")).paired, 0);
      f.cli("-C", root, "record", "1", "--minutes", "0.000000125");
      f.cli("-C", root, "report");
      await page.reload();
      await edit.click();
      assert.equal(await dialog.getByLabel("累计人工分钟").inputValue(), "0.000000125");
      assert.ok(await command.isDisabled());
      await dialog.getByLabel("备注").fill("observer's updated notes");
      assert.ok(await command.isEnabled());
      assert.doesNotMatch((await command.getAttribute("data-copy"))!, /--minutes/);
      await page.keyboard.press("Escape");
      await page.locator('#trial a[href="#issue-1"]').click();
      await page.locator('article[data-issue="1"]:visible').waitFor();
      await audit("open archived evidence");
      f.cli("-C", root, "choose", "3", "2", "--version", "1");
      const archive = JSON.parse(f.cli("-C", root, "show", "3", "--html", "--json"));
      assert.equal(archive.version, 2);
      await page.goto(archive.url);
      assert.equal(await page.locator(".archive figure").count(), 2);
      assert.equal(await page.locator(".archive .selected-direction").innerText(), "已选");
      assert.equal(await page.locator(".archive figcaption .copy").count(), 0);
      await audit("read-only brief");
      await shoot("archive");
      await page.getByRole("button", { name: "放大 /inbox · 松绿" }).click();
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 320, height: 700 });
      await noOverflow();
      await audit("mobile brief");
      await page.locator(".brief-links button").first().click();
      assert.equal(await page.evaluate("window.copied"), "ronde show 3 --version 1 --html");
      await page.setViewportSize({ width: 1280, height: 830 });
      const x = lab(t, [
        ticket(99, {
          title: "</title><script>window.attack=true</script>",
          body: '<img src="https://example.invalid/track">',
        }),
      ]);
      x.setup(
        'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Clarify priority?"]}});',
      );
      x.cli("run", "--plan");
      const question = JSON.parse(x.cli("report", "--json"));
      await page.goto(question.url);
      assert.equal(await page.evaluate("!!window.attack"), false);
      const button = page.locator(".answer button");
      assert.ok(await button.isDisabled());
      await page.locator("textarea").fill("team's choice");
      await audit("answer");
      await button.click();
      assert.equal(
        await page.evaluate("window.copied"),
        "ronde answer 99 --version 1 -- 'team'\\''s choice'",
      );
      await noOverflow();
      const custom = join(x.root, "owner's config.json");
      copyFileSync(x.config, custom);
      x.cli("--config", custom, "report");
      await page.reload();
      await page.locator(".answer textarea").fill("team's choice");
      await page.locator(".answer button").click();
      const copied = await page.evaluate<string>("window.copied");
      assert.equal(
        copied,
        "node '" +
          entrypoint.replaceAll("'", "'\\''") +
          "' -C '" +
          x.repo +
          "' --config '" +
          x.root +
          "/owner'\\''s config.json' answer 99 --version 1 -- 'team'\\''s choice'",
      );
      await page.locator("header .project").click();
      await terminal.getByRole("checkbox").uncheck();
      await terminal.locator(".close").click();
      const shorter = copied.replace(/^node .*? --config /, "ronde --config ");
      assert.equal(await button.getAttribute("data-copy"), shorter);
      await page.evaluate(
        'navigator.clipboard.writeText=async()=>{throw new Error("clipboard denied")}',
      );
      await button.click();
      await page.getByText(/已选中命令/).waitFor();
      const manual = page.getByRole("textbox", { name: "手动复制命令" });
      assert.equal(await manual.inputValue(), shorter);
      assert.equal(
        await manual.evaluate((el) => el.value.substring(el.selectionStart, el.selectionEnd)),
        shorter,
      );
      await audit("manual clipboard");
      await manual.press("Escape");
      assert.ok(await manual.isHidden());
      assert.ok(await button.evaluate((el) => el === el.ownerDocument.activeElement));
      execFileSync("/bin/sh", ["-c", copied], { cwd: f.repo, env: x.env, stdio: "ignore" });
      assert.equal(
        JSON.parse(x.cli("show", "99", "--json")).spec.answers[0].answer,
        "team's choice",
      );
      x.update([ticket(99, { title: "简化项目的首次配置" })]);
      x.setup(
        'if(stage==="assess")reply({...assessment,draft:{...draft,questions:["默认展开哪个面板？","哪些角色有权切换？","窄屏是否保留高级入口？"]}});',
      );
      x.cli("--config", custom, "run", "--plan", "--report");
      await page.reload();
      const fields = page.locator(".answer textarea");
      assert.equal(await fields.count(), 3);
      await page.getByLabel(/默认展开/).fill("Project's settings");
      await page.getByLabel(/角色有权/).fill("项目管理员");
      assert.ok(await button.isDisabled());
      await effort.fill("2.5");
      assert.ok(await button.isDisabled());
      await page.getByLabel(/高级入口/).fill("--compact");
      assert.ok(await button.isEnabled());
      await button.click();
      const answers = await page.evaluate<string>("window.copied");
      assert.ok(
        answers.endsWith(
          "--add-minutes 2.5 answer 99 --version 3 -- 'Project'\\''s settings' '项目管理员' '--compact'",
        ),
        answers,
      );
      await audit("multiple questions");
      await shoot("questions");
      await page.setViewportSize({ width: 320, height: 700 });
      await noOverflow();
      await page.setViewportSize({ width: 1280, height: 830 });
      execFileSync("/bin/sh", ["-c", answers], { cwd: f.repo, env: x.env, stdio: "ignore" });
      const answered = JSON.parse(x.cli("show", "99", "--json"));
      assert.equal(answered.trial.humanMinutes, 2.5);
      assert.deepEqual(
        answered.spec.answers.map((a: { answer: string }) => a.answer),
        ["Project's settings", "项目管理员", "--compact"],
      );

      writeFileSync(join(x.forge, "issues.json"), "broken upstream data");
      assert.equal(x.invoke("sync", "--report").status, 1);
      await page.reload();
      const warning = page.locator(".sync-warning:visible");
      assert.match(await warning.innerText(), /远端同步未完成.*上次成功同步/);

      const warningVisible = async () => {
        const bounds = await warning.boundingBox();
        const header = await page.locator("header").boundingBox();
        assert.ok(bounds && header);
        assert.ok(
          bounds.y >= header.y + header.height - 1,
          "warning hidden behind header " + JSON.stringify({ bounds, header }),
        );
        assert.ok(bounds.y + bounds.height <= page.viewportSize()!.height);
      };
      await page.evaluate("scrollTo(0,480)");
      await warningVisible();
      await page.evaluate("scrollTo(0,0)");
      await warningVisible();
      await audit("outage");
      await shoot("outage");
      await page.setViewportSize({ width: 320, height: 700 });
      await noOverflow();
      await page.getByRole("link", { name: "试运行" }).click();
      await page.locator("#trial .sync-warning").waitFor();
      await warningVisible();
      await noOverflow();
      await audit("trial outage");
      x.update([ticket(99, { title: "简化项目的首次配置" })]);
      x.cli("sync", "--report");
      await page.reload();
      assert.equal(await page.locator(".sync-warning").count(), 0);
      await page.setViewportSize({ width: 1280, height: 830 });
      const linked = lab(t, [
        ticket(201, { title: "增加默认工作区", dependencies: [202] }),
        ticket(202, { title: "实现工作区切换" }),
        ticket(203, { title: "更新登录后的首屏", dependencies: [204] }),
        ticket(204, { title: "调整首次登录的引导", dependencies: [203, 902] }),
      ]);
      linked.cli("sync");
      await page.goto(JSON.parse(linked.cli("report", "--active", "--json")).url);
      const group = page.locator("aside .group");
      assert.equal(await group.count(), 2);
      assert.match(await group.first().innerText(), /等你处理\s*2/);
      assert.match(await group.last().innerText(), /队列中\s*2/);
      const current = page.locator("article:visible .action");
      assert.match(
        await current.innerText(),
        /核对依赖声明[\s\S]*#204 → #203 → #204 循环依赖[\s\S]*#204 → #902 引用缺失/,
      );
      await current.locator("button.copy").click();
      assert.equal(await page.evaluate("window.copied"), "ronde sync --report --active");
      await audit("missing dependency and cycle");
      await shoot("blocked");
      await current.locator("a.dependency").click();
      await page.locator("article[data-issue='203']").waitFor({ state: "visible" });
      await page.locator("a.row[href='#issue-201']").click();
      await page.locator("article[data-issue='201']").waitFor({ state: "visible" });
      assert.match(await current.innerText(), /等待前置任务/);
      assert.equal(await current.locator("button.copy").count(), 0);
      await page.locator("a.row[href='#issue-204']").click();
      await page.locator("article[data-issue='204']").waitFor({ state: "visible" });
      assert.match(await current.innerText(), /#204 → #902 引用缺失/);
      await page.setViewportSize({ width: 320, height: 680 });
      await noOverflow();
      await audit("narrow dependency problem");
      await page.setViewportSize({ width: 1280, height: 830 });
      const rules = lab(t, [ticket(92)], { checks: green });
      enableVerify(rules);
      rules.setup(
        worker +
          review.replace("features:[]", 'features:["README"]') +
          maintenance.replace("appendFileSync", "writeFileSync"),
      );
      const [proposal] = JSON.parse(rules.cli("run", "--report", "--json"));
      assert.equal(proposal.status, "decision", proposal.message);
      await page.goto(JSON.parse(rules.cli("report", "--json")).url);
      const patch = page.getByRole("region", { name: "规则补丁" });
      assert.match(await patch.innerText(), /-Read README/);
      assert.match(await patch.innerText(), /\+Verify that the exact numbered/);
      assert.match(await page.locator(".rule-edit").innerText(), /A1 · Item 92 exists/);
      await noOverflow();
      await shoot("rules");
      await page.setViewportSize({ width: 320, height: 680 });
      await noOverflow();
      await audit("narrow approval");
      await page.setViewportSize({ width: 1280, height: 830 });
      const reason = "- Keep user's assertion";
      await page.locator(".answer textarea").fill(reason);
      const feedback = page.locator(".answer button");
      await audit("rule feedback");
      await feedback.click();
      const token = proposal.proposal.approval;
      assert.equal(
        await page.evaluate("window.copied"),
        "ronde reject 92 " + token + " --reason='- Keep user'\\''s assertion'",
      );
      const [rejected] = JSON.parse(
        rules.cli("reject", "92", token, "--reason=" + reason, "--json"),
      );
      assert.equal(rejected.ruleFeedback.reason, reason);
      await page.setViewportSize({ width: 320, height: 640 });
      await noOverflow();
      const remote = ghFlow(t);
      remote.configure({ requiredContexts: ["ci", "End-to-end / chromium"] });
      const [pending] = JSON.parse(remote.cli("run", "--report", "--json"));
      assert.equal(pending.status, "pending", pending.message);
      await page.goto(JSON.parse(remote.cli("report", "--json")).url);
      assert.equal(
        await page
          .locator("article:visible summary")
          .filter({ hasText: /^\s*仓库检查 · 通过\s*$/ })
          .count(),
        1,
      );
      const checks = page.locator(".remote-checks:visible");
      assert.match(await checks.innerText(), /SUCCESS[\s\S]*等待上报/);
      const log = checks.getByRole("link", { name: "查看记录 · ci" });
      assert.equal(await log.getAttribute("href"), "https://example.invalid/ci");
      assert.equal(await log.getAttribute("rel"), "noreferrer");
      await noOverflow();
      await audit("narrow remote checks");
      await page.setViewportSize({ width: 1280, height: 830 });
      await noOverflow();
      await audit("remote checks");
      await shoot("ci");
      // Interrupt only the temporary test scheduler. Its check leaves an
      // actual receipt, and its output must remain outside the HTML report.
      const interrupted = lab(t, [ticket(93, { title: "核对收件箱未读消息的数量上限" })], {
        checks: [
          {
            name: "收件箱边界检查",
            command: [
              process.execPath,
              "-e",
              `console.error("private check diagnostic");process.kill(Number(process.env.TEST_CLI_OWNER), "SIGKILL")`,
            ],
          },
        ],
      });
      interrupted.setup(worker);
      crashController(interrupted);
      const deadline = Date.now() + 10000;
      let task = JSON.parse(interrupted.cli("show", "93", "--json"));
      while (task.running && Date.now() < deadline)
        task = JSON.parse(interrupted.cli("show", "93", "--json"));
      assert.equal(task.recovery, "receipt");
      await page.goto(JSON.parse(interrupted.cli("report", "--json")).url);
      const activity = page.locator(".action:visible");
      assert.match(await activity.innerText(), /退出记录待核对/);
      assert.equal(await page.locator(".row .state").innerText(), "待核对");
      assert.doesNotMatch(await page.locator("article:visible").innerText(), /仓库检查 · 不完整/);
      assert.match(await activity.innerText(), /收件箱边界检查/);
      assert.doesNotMatch(await page.content(), /private check diagnostic/);
      assert.equal(
        await activity.getByRole("link", { name: "标准错误" }).getAttribute("href"),
        pathToFileURL(join(task.pending.dir, "stderr.log")).href,
      );
      await noOverflow();
      await audit("recovery");
      await shoot("recovery");
      await page.setViewportSize({ width: 320, height: 640 });
      await noOverflow();
      await audit("narrow recovery");
      await activity.getByRole("button").click();
      assert.equal(await page.evaluate("window.copied"), "ronde run");
      await page.setViewportSize({ width: 1280, height: 830 });
      const records = trialFixture(root);
      await page.goto(records.url + "#trial");
      const filters = page.getByLabel("筛选试运行记录");
      const searchTrials = page.getByRole("searchbox", { name: "搜索试运行记录" });
      const matches = page.locator("#trial tbody tr:visible");
      assert.equal(await matches.count(), 6);
      assert.match(await page.locator("#trial").innerText(), /中位数.*节省 5 分钟/);
      assert.match(await page.locator("#trial").innerText(), /节省 23 分钟/);
      await audit("paired human time");
      await shoot("savings");
      assert.equal(
        await page.evaluate(
          'document.querySelector("#trial h1").getBoundingClientRect().top >= document.querySelector("header").getBoundingClientRect().bottom',
        ),
        true,
      );
      for (const [value, ids] of Object.entries({
        human: [26],
        baseline: [25],
        increase: [22],
        unknown: [24, 26],
        yes: [22],
        warning: [26],
      })) {
        await filters.selectOption(value);
        assert.deepEqual(
          (
            await matches
              .locator(".edit-trial")
              .evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-number"))))
          ).sort(),
          ids,
        );
      }
      await searchTrials.fill("safari");
      assert.equal(await matches.count(), 0);
      assert.equal(await page.locator("#trial-empty").isVisible(), true);
      await audit("empty trial selection");
      await filters.selectOption("all");
      assert.equal(await matches.count(), 1);
      await page.getByRole("button", { name: "记录 #22" }).click();
      assert.equal(
        await page.getByRole("dialog").getByLabel("备注").inputValue(),
        "  Safari 下重复触发  ",
      );
      await page.keyboard.press("Escape");
      await searchTrials.fill("ronde show");
      assert.equal(await matches.count(), 0);
      await searchTrials.fill("#26");
      assert.equal(await matches.count(), 1);
      await searchTrials.fill("");
      for (const width of [1024, 900, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 780 });
        await noOverflow();
        assert.equal(
          await page.locator("#trial .table").evaluate((el) => el.scrollWidth - el.clientWidth),
          0,
        );
        if (width === 390) await shoot("savings-mobile");
      }
      await audit("trial on narrow screen");
      await filters.selectOption("increase");
      assert.equal(await matches.count(), 1);
      await matches.locator(".edit-trial").click();
      const mobileEntry = page.getByRole("dialog");
      assert.ok(await mobileEntry.locator(".copy").isDisabled());
      await mobileEntry.getByLabel("累计人工分钟").fill("17.5");
      await mobileEntry.locator(".copy").click();
      assert.equal(
        await page.evaluate("window.copied"),
        "ronde record 22 --revision 11 --minutes 17.5",
      );
      await page.keyboard.press("Escape");
      await noOverflow();
      assert.deepEqual(outgoing, []);
      assert.deepEqual(errors, []);
    },
  );
