// Exercise commands copied from a real offline installation. Validate every
// byte against fixed fixture inputs before executing it outside the checkout.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Locator } from "playwright-core";
import { installPackage } from "./install.ts";
import type { Task } from "../../src/model.ts";
import type { metrics } from "../../src/metrics.ts";

const quote = (value: string) => "'" + value.split("'").join("'\\''") + "'";

test("copied offline commands round-trip a revision, selection, local merge and trial record from outside the project", async (t) => {
  const { bin, dir, env, run } = installPackage(t, "ronde-体验 #3 & team's 空格 25%-");
  const demo = JSON.parse(run(bin, "demo", "--json"));
  const json = <T>(...args: string[]): T =>
    JSON.parse(run(bin, "-C", demo.root, "--json", ...args));
  const get = (n: number) => json<Task>("show", String(n));
  const cli = join(dir, "node_modules", "ronde", "dist", "cli.js");
  const prefix = "node " + quote(cli) + " -C " + quote(demo.root) + " ";
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(/^https?:/, (route) => {
    errors.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(
    'Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text}}})',
  );
  const launch = page.getByRole("button", { name: /local\/inbox.*终端命令/ });
  const tools = page.getByRole("dialog", { name: "终端命令" });
  const fullPath = async () => {
    await launch.click();
    await tools.getByRole("checkbox").check();
    await tools.locator(".close").click();
  };
  const copy = async (button: Locator, expected: string) => {
    await page.evaluate("window.copied=undefined");
    await button.click();
    const line = await page.evaluate<string>("window.copied");
    assert.equal(line, prefix + expected);
    return line;
  };
  const rerun = async () => {
    await launch.click();
    const command = await copy(tools.locator(".copy").last(), "run --report");
    await tools.locator(".close").click();
    run("/bin/sh", "-c", command);
    await page.reload();
    await fullPath();
  };
  const stale = (command: string, why: RegExp) => {
    const result = spawnSync("/bin/sh", ["-c", command], {
      env,
      cwd: dir,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, why);
  };
  await page.goto(demo.report.url);
  await fullPath();
  const choose = page.locator("article:visible figcaption .copy").last();
  const older = await copy(choose, "choose 3 2 --version 1");
  const reason = "--保留 O'Reilly & $HOME\n请调低对比度";
  await page.getByLabel(/本次用时/).fill("0.25");
  await page.locator("article:visible .revise summary").click();
  await page.locator("article:visible .revise textarea").fill(reason);
  const request = await copy(
    page.locator("article:visible .revise .copy"),
    "--add-minutes 0.25 revise 3 --version 1 -- " + quote(reason),
  );
  assert.equal(get(3).status, "decision");
  run("/bin/sh", "-c", request);
  assert.equal(get(3).directionRequest?.reason, reason);
  await rerun();
  const revised = get(3);
  assert.equal(revised.version, 2);
  assert.equal(revised.status, "decision");
  assert.equal(revised.spec?.answers.at(-1)?.answer, reason);
  stale(older, /版本已变更/);
  await page.getByLabel(/本次用时/).fill("0.5");
  const pick = await copy(choose, "--add-minutes 0.5 choose 3 2 --version 2");
  run("/bin/sh", "-c", pick);
  stale(pick, /版本已变更/);
  assert.equal(get(3).trial?.humanMinutes, 0.75);
  assert.equal(get(2).head, undefined);
  run(process.execPath, demo.mergeScript, "1");
  await rerun();
  const merged = get(1);
  assert.equal(merged.status, "done");
  assert.equal(get(2).base, merged.head);
  assert.equal(get(2).status, "ready");
  const chosen = get(3);
  assert.equal(chosen.status, "ready", chosen.message);
  assert.equal(chosen.spec?.choice?.index, 2);
  assert.equal(chosen.version, 3);
  assert.equal(chosen.verification?.status, "passed");
  assert.ok(
    chosen.verification?.items.some((item) => item.id === "D1" && item.status === "passed"),
  );
  assert.ok(
    chosen.verification?.items.some((item) => item.id === "V1" && item.status === "passed"),
  );

  await page.getByRole("link", { name: "试运行" }).click();
  await page.locator(".edit-trial").first().click();
  const dialog = page.getByRole("dialog", { name: "记录 #1" });
  await dialog.getByLabel("累计人工分钟").fill("2.75");
  await dialog.getByLabel("对照分钟").fill("12.25");
  await dialog.getByLabel("回归情况").selectOption("no");
  const note = "Owner's review · $HOME & 中文\n复测无回归";
  await dialog.getByLabel("备注").fill(note);
  const record = await copy(
    dialog.locator(".copy"),
    "record 1 --revision " +
      merged.revision +
      " --minutes 2.75 --baseline 12.25 --regression no --note=" +
      quote(note),
  );
  run("/bin/sh", "-c", record);
  stale(record, /记录已变更/);
  const trial = json<ReturnType<typeof metrics>>("metrics");
  assert.equal(trial.paired, 1);
  assert.equal(trial.observed, 1);
  assert.equal(trial.savedMinutes, 9.5);
  assert.equal(trial.tasks[0]?.note, note);
  await dialog.locator(".close").click();
  await launch.click();
  run("/bin/sh", "-c", await copy(tools.locator(".copy").nth(2), "report"));
  await page.reload();
  await page.locator(".edit-trial").first().click();
  assert.equal(await dialog.getByLabel("备注").inputValue(), note);
  assert.ok(await dialog.locator(".copy").isDisabled());
  assert.deepEqual(errors, []);
});
