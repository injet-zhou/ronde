import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { green, mcpClient, review, verification, worker } from "../actors.ts";
import { enableVerify, entrypoint, lab } from "../fixture.ts";
import { installPackage, openWorkbench } from "./install.ts";
import { offlineGitHub } from "./offline-github.ts";
import { offlineGitlab } from "./offline-gitlab.ts";

// One actual UI process owns both projects. The GitHub CLI uses a local
// socket, GitLab a loopback HTTP server, and each clone its own bare remote.
test(
  "one dashboard delivers GitHub #1 and GitLab #1 independently, with MCP enabled only on GitLab",
  { timeout: 120000 },
  async (t) => {
    const entry = process.argv.includes("--package") ? installPackage(t).bin : entrypoint;
    const a = lab(t, [], { forge: "github", checks: green, remoteChecks: true }, entry);
    const b = lab(t, [], { checks: green, remoteChecks: true }, entry);
    const guard =
      mcpClient +
      `
    assert.equal(process.env.GH_TOKEN,undefined);
    assert.equal(process.env.GITLAB_TOKEN,undefined);
  `;
    a.setup(guard + "assert.deepEqual(clients,{});" + worker + review + verification);
    b.setup(
      guard +
        `
    if(stage==="assess")reply({...assessment,mcp:{servers:["guide"],reason:"Read the checkout overview"}});
    if(stage==="implement")await probeTool("guide","read_overview","initial\\n");
  ` +
        worker +
        review +
        verification,
    );
    enableVerify(a);
    enableVerify(b);
    b.configure({
      mcp: {
        servers: [
          {
            name: "guide",
            allowAuto: true,
            command: [process.execPath, join(import.meta.dirname, "../../examples/readme-mcp.mjs")],
            tools: ["read_overview"],
          },
        ],
      },
    });
    const gh = await offlineGitHub(t, a, [
      { number: 1, title: "GitHub task", body: "Update item 1" },
    ]);
    const gl = await offlineGitlab(t, b);
    gh.check("passed");
    const registry = join(a.root, "repositories.json");
    a.cli("repos", "add", "github", "--registry", registry);
    b.cli("repos", "add", "gitlab", "--registry", registry);
    const env: NodeJS.ProcessEnv = { ...gh.env, ...gl.env };
    // Each repository sets core.sshCommand to its own local test transport.
    delete env.GIT_SSH_COMMAND;
    const { url } = await openWorkbench(t, entry, a.root, env, { registry, manage: true });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 920 } });
    const capture = async (name: string) => {
      if (process.env.RONDE_SCREENSHOTS)
        await page.screenshot({
          path: join(process.env.RONDE_SCREENSHOTS, name + ".png"),
          animations: "disabled",
        });
    };
    page.setDefaultTimeout(15000);
    await page.goto(url + "repos/gitlab/");
    await page.locator("[data-do=run-menu]").click();
    await page.locator("[data-do=intake]").click();
    await page.getByLabel("Issue 编号").fill("1");
    await page.getByLabel("授权方式").selectOption("auto");
    await page.locator("[name=server][value=guide]").check();
    await page.getByRole("button", { name: "确认领取", exact: true }).click();
    await page.locator(".task-node").first().waitFor();
    await page.getByRole("link", { name: "返回全局工作台" }).click();
    await page.getByText("MCP 待决策 · guide", { exact: true }).waitFor();
    await page.getByLabel("选择全部仓库").check();
    await page.getByLabel("调度操作").selectOption("run");
    await page.getByRole("button", { name: "调度所选仓库" }).click();
    assert.match(await page.locator("#modal").innerText(), /gitlab#1.*guide/);
    await capture("mixed-confirm");
    await page.locator("#confirm").click();
    await page.locator("#modal").waitFor({ state: "hidden" });
    const get = async (path: string) => {
      const response = await fetch(url + "api/" + path);
      assert.ok(response.ok, path);
      const text = await response.text();
      assert.ok(!text.includes(gl.token) && !text.includes(gh.env.GH_TOKEN));
      return JSON.parse(text);
    };
    for (let i = 0; i < 240; i++) {
      const result = await get("repositories");
      if (result.repositories.every((r: any) => r.job?.action === "run" && r.job.finished)) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.deepEqual(gh.errors, []);
    const result = await get("repositories");
    for (const row of result.repositories) {
      assert.equal(row.job?.action, "run");
      assert.equal(row.job.error, undefined);
      assert.ok(row.job.finished);
    }
    assert.equal(result.totals.tasks, 3);
    assert.equal(result.totals.mcpConfigured, 1);
    const github = await get("repos/github/tasks/1");
    const gitlab = await get("repos/gitlab/tasks/1");
    assert.equal(github.status, "ready", github.message);
    assert.equal(gitlab.status, "ready", gitlab.message);
    assert.equal(github.mcp.mode, "off");
    assert.equal(github.pr.number, 42);
    assert.equal(gh.rows[0]!.pr.draft, false);
    assert.equal(gitlab.pr.number, 41);
    assert.equal(gl.mrs.get(41)?.draft, false);
    assert.deepEqual(gitlab.mcp.decision.servers, ["guide"]);
    assert.equal(gitlab.mcpRuns[0].calls[0].status, "ok");
    assert.equal((await get("repos/gitlab/tasks/2")).status, "waiting");
    assert.equal((await get("repos/github/tasks/1/audit")).ok, true);
    assert.equal((await get("repos/gitlab/tasks/1/audit")).ok, true);
    assert.equal(result.totals.ready, 2);
    await page.getByRole("button", { name: "刷新本地状态" }).click();
    await page.getByText("MCP 自动 · guide", { exact: true }).waitFor();
    await page.locator("#task-list a[href='/repos/github/#task/1']").waitFor();
    await page.locator("#task-list").getByText("待人工合并", { exact: true }).nth(1).waitFor();
    await page.locator("#repositories").getByText("本轮完成", { exact: true }).nth(1).waitFor();
    await capture("mixed-ready");
    await page.locator("#task-list a[href='/repos/gitlab/#task/1']").click();
    await page.locator(".phase[data-step='1']").click();
    await page.getByText("MCP 调用记录", { exact: true }).click();
    await page.getByText(/guide\.read_overview · 成功/).waitFor();
    await capture("mixed-audit");
    await page.locator("#repo").click();
    await page.locator("#modal a[href='/repos/github/']").waitFor();
    await capture("mixed-switch");
    await page.locator("#modal a[href='/repos/github/']").click();
    await page.locator(".task-node").first().waitFor();
    assert.match(await page.locator(".task-node").first().innerText(), /GitHub task/);
  },
);
