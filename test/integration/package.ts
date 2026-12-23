import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Task } from "../../src/model.ts";
import { installPackage, openWorkbench } from "./install.ts";

test("packaged CLI installs with an empty cache and completes the demo outside the source tree", (t) => {
  const { bin, run, dir } = installPackage(t, "ronde-package-团队's 项目 #3 & 20%-");
  const installed = join(dir, "node_modules", "ronde");
  for (const path of [
    "dist/gitlab.js",
    "docs/coordinator.md",
    "dist/coordination-store.js",
    "assets/ui/coordinator.js",
    "dist/pi-paths.js",
    "dist/opencode-paths/index.js",
    "dist/file-tools.js",
    "dist/mcp-session.js",
    "dist/mcp-stdio.js",
    "dist/driver-settings.js",
    "dist/worker-pool.js",
    "assets/ui/global.html",
    "assets/ui/global.css",
    "assets/ui/global.js",
    "node_modules/smol-toml/LICENSE",
    "node_modules/jsonc-parser/LICENSE.md",
    "examples/readme-mcp.mjs",
    "examples/read-overview.mjs",
    "examples/ronde.repositories.json",
    "examples/ronde.gitlab.config.json",
  ]) {
    assert.ok(existsSync(join(installed, path)), path);
  }
  assert.deepEqual(readdirSync(join(installed, "skills")), ["LICENSE"]);
  assert.deepEqual(readFileSync(join(installed, "skills/LICENSE")), readFileSync("skills/LICENSE"));
  const manuals = readdirSync(join(installed, "docs"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs", name));
  for (const page of ["README.md", ...manuals]) {
    const base = pathToFileURL(join(installed, page));
    for (const [, href] of readFileSync(base, "utf8").matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      const target = new URL(href!, base);
      if (target.protocol === "file:") assert.ok(existsSync(target), page + " → " + href);
    }
  }
  const demo = JSON.parse(run(bin, "demo", "--json"));
  const names = new Set<string>();
  for (const task of demo.tasks as Task[]) {
    for (const run of task.agentRuns ?? []) {
      const { skill, outputSchema } = JSON.parse(readFileSync(join(run.dir, "input"), "utf8"));
      if (!skill?.path.startsWith("bundled/")) continue;
      assert.ok(outputSchema.required.length);
      for (const item of [skill, ...(skill.references ?? [])]) {
        assert.equal(item.path, "bundled/" + item.name);
        assert.ok(item.content.trim());
        names.add(item.name);
      }
    }
  }
  assert.deepEqual(
    names,
    new Set([
      "reframe",
      "sharpen",
      "interrogate",
      "in-your-own-words",
      "maintain-verification-skill",
    ]),
  );
  assert.equal(fileURLToPath(demo.report.url), demo.report.path);
  assert.ok(demo.report.path.includes("团队's 项目 #3 & 20%"));
  const [a, b, c] = demo.tasks as Task[];
  assert.equal(a?.status, "ready", a?.message);
  assert.equal(b?.status, "waiting", b?.message);
  assert.equal(c?.status, "decision", c?.message);
  assert.equal(c.spec?.design?.directions.length, 2);
  assert.ok(existsSync(c.preview!));
  const cli = (...args: string[]) => JSON.parse(run(bin, "-C", demo.root, "--json", ...args));
  assert.equal(cli("doctor").ok, true);
  assert.equal(cli("audit").empty, 2);
  run(process.execPath, demo.mergeScript, "1");
  cli("choose", "3", "2", "--version", "1", "--add-minutes", "0.75");
  const [merged, unblocked, chosen] = cli("run", "--report") as Task[];
  assert.equal(merged?.status, "done");
  assert.equal(unblocked?.status, "ready", unblocked?.message);
  assert.equal(unblocked.base, a.head);
  assert.equal(a.maintenance?.candidate, a.head);
  assert.equal(unblocked.maintenance?.candidate, unblocked.head);
  assert.equal(unblocked.maintenance?.changes[0]?.path, "badge.test.mjs");
  assert.equal(unblocked.verification?.head, unblocked.head);
  assert.equal(chosen?.status, "ready", chosen?.message);
  assert.equal(chosen.spec?.choice?.index, 2);
  assert.equal(chosen.version, 2);
  assert.equal(chosen.trial?.humanMinutes, 0.75);
  assert.equal(chosen.verification?.status, "passed");
  assert.ok(chosen.verification?.items.some((i) => i.id === "V1" && i.status === "passed"));
  const html = readFileSync(demo.report.path, "utf8");
  assert.match(html, /松绿/);
  assert.match(html, /ronde audit 1/);
  assert.equal(cli("audit").empty, 0);
  assert.equal(cli("audit", "1").ok, true);
  assert.doesNotMatch(html, /ronde choose 3/);
  const brief = cli("show", "3", "--version", "2", "--html");
  assert.equal(brief.version, 2);
  assert.equal(fileURLToPath(brief.url), brief.path);
  assert.equal(readFileSync(brief.path, "utf8").match(/data:image\/svg\+xml;base64/g)?.length, 2);
  assert.equal(
    run(process.execPath, join(chosen.worktree, "inbox.mjs")),
    chosen.spec?.design?.directions[1]?.svg,
  );
  assert.equal(cli("metrics").merged, 1);
  const registry = join(dir, "registry.json");
  run(bin, "repos", "add", "sample", "-C", demo.root, "--registry", registry);
  const all = JSON.parse(run(bin, "status", "--registry", registry, "--json"));
  assert.equal(all.totals.tasks, 3);
  assert.equal(all.totals.done, 1);
  assert.ok(all.tasks.every((t: { repository: string }) => t.repository === "sample"));
});

test(
  "installed UI serves its complete local module graph and example outside the source tree",
  { timeout: 45000 },
  async (t) => {
    const { bin, dir, env, run } = installPackage(t, "ronde-ui-团队's 示例-");
    const { url, root } = await openWorkbench(t, bin, dir, env, "--example");
    assert.ok(root.startsWith(dir));
    const paths = new Set(["/"]);
    for (const path of paths) {
      const asset = await fetch(new URL(path, url));
      assert.equal(asset.status, 200, path);
      if (path.endsWith(".js")) assert.match(asset.headers.get("content-type") ?? "", /javascript/);
      const body = await asset.text();
      for (const match of body.matchAll(
        /(?:src=|href=|from\s+)"((?:\.?\/)[\w.-]+\.(?:js|css|svg))"/g,
      )) {
        paths.add(new URL(match[1]!, url).pathname);
      }
    }
    for (const path of [
      "workspace.js",
      "queue.js",
      "dialogs.js",
      "monitor.css",
      "inspector.js",
      "mark.svg",
    ]) {
      assert.ok(paths.has("/" + path), "missing asset " + path);
    }
    const project = (await (await fetch(url + "api/project")).json()) as {
      command: string;
      root: string;
    };
    assert.ok(project.command.includes("/dist/cli.js"));
    assert.ok(project.command.includes("'\\''"));
    assert.equal(project.root, root);
    const state = (await (await fetch(url + "api/status")).json()) as { tasks: unknown[] };
    assert.equal(state.tasks.length, 5);
    const registry = join(dir, "global.json");
    run(bin, "repos", "add", "example", "-C", root, "--registry", registry);
    const global = await openWorkbench(t, bin, dir, env, { registry });
    assert.equal(global.registry, registry);
    assert.equal(global.root, undefined);
    for (const path of [
      "",
      "global.js",
      "global.css",
      "repos/example/",
      "api/repos/example/project",
    ])
      assert.equal((await fetch(global.url + path)).status, 200, path);
    const summary = (await (await fetch(global.url + "api/repositories")).json()) as {
      totals: { tasks: number };
      manage: boolean;
    };
    assert.equal(summary.totals.tasks, 5);
    assert.equal(summary.manage, false);
    assert.equal(existsSync(join(dir, "node_modules", "ronde", "ronde-feedback.json")), false);
  },
);
