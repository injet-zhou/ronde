import { strict as assert } from "node:assert";
import { existsSync, statSync, writeFileSync, renameSync, cpSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lab, local, ticket } from "./fixture.ts";
import { load, locate } from "../src/config.ts";
import { register } from "../src/repositories.ts";
import { args } from "../src/args.ts";

test("a local registry identifies distinct clones even with identical issue numbers and rejects duplicate worktrees", (t) => {
  const a = local(t, [ticket(1)]);
  const b = local(t, [ticket(1)], { repo: "dev/site" });
  const registry = join(a.root, "registry", "repos.json");
  const cli = (...args: string[]) => a.cli("repos", ...args, "--registry", registry);
  assert.deepEqual(JSON.parse(cli("list", "--json")).repositories, []);
  assert.ok(!existsSync(registry));
  cli("add", "notes");
  cli("add", "web", "-C", b.repo);
  assert.equal(statSync(registry).mode & 0o077, 0);
  const repos = JSON.parse(cli("list", "--json")).repositories;
  assert.deepEqual(
    repos.map((r: { id: string; root: string }) => [r.id, r.root]),
    [
      ["notes", a.repo],
      ["web", b.repo],
    ],
  );
  for (const id of ["bad/name", "..", "notes", "alias"]) {
    assert.equal(a.invoke("repos", "add", id, "--registry", registry).status, 1, id);
  }
  assert.equal(existsSync(join(a.data, "state.sqlite")), false);
  a.cli("sync");
  cli("remove", "notes");
  assert.deepEqual(JSON.parse(cli("list", "--json")).repositories, [repos[1]]);
  assert.equal(JSON.parse(a.cli("show", "1", "--json")).issue.number, 1);
});

test("the global CLI runs once with a shared cap, keeps successes on partial failures and never guesses a target", (t) => {
  const a = lab(t, [ticket(1, { title: "One" })]);
  const b = lab(t, [ticket(1, { title: "Two" })]);
  const file = join(a.root, "registry.json");
  a.cli("repos", "add", "one", "--registry", file);
  b.cli("repos", "add", "two", "--registry", file);
  const all = (...args: string[]) =>
    JSON.parse(a.cli(...args, "--global", "--registry", file, "--json"));
  assert.equal(all("status").totals.tasks, 0);
  assert.ok(!existsSync(join(a.data, "state.sqlite")));
  const planned = all("run", "--plan", "--max-workers", "1");
  assert.equal(planned.maxWorkers, 1);
  assert.equal(planned.totals.tasks, 2);
  assert.deepEqual(
    planned.tasks.map((t: { repository: string; title: string }) => [t.repository, t.title]),
    [
      ["one", "One"],
      ["two", "Two"],
    ],
  );
  assert.equal(a.requests().length, 1);
  assert.equal(b.requests().length, 1);
  assert.equal(all("status", "--attention").tasks.length, 0);
  const text = a.cli("status", "--registry", file);
  assert.match(text, /2 个仓库 · 2 项 · 2 排队中/);
  assert.match(text, /one#1.*One/);
  assert.match(text, /two#1.*Two/);
  for (const args of [
    ["run", "--issue", "1"],
    ["run", "--max-workers", "0"],
    ["status", "-C", b.repo],
    ["sync", "--mcp", "auto"],
  ])
    assert.equal(a.invoke(...args, "--registry", file).status, 1);
  writeFileSync(a.config, "{}");
  b.update([ticket(2)]);
  const partial = a.invoke("sync", "--registry", file, "--json");
  assert.equal(partial.status, 1);
  const result = JSON.parse(partial.stdout);
  assert.ok(result.repositories[0].error);
  assert.ok(result.tasks.some((t: any) => t.id === 2 && t.repository === "two"));
});

test("the registry rejects linked worktrees, shared worktree roots and duplicate hosted clones, including alternate spelling", (t) => {
  const a = local(t, [], { forge: "github", repo: "Owner/Docs" });
  const b = local(t, [], { forge: "github", repo: "owner/docs" });
  const link = join(a.root, "linked");
  const file = join(a.root, "all.json");
  const add = (name: string, cwd: string) => register(file, "add", name, cwd);
  add("docs", a.repo);
  a.git("worktree", "add", "--detach", link, "main");
  assert.throws(() => add("linked", link), /Worktree/);
  assert.throws(() => add("other", b.repo), /远端仓库/);
  b.configure({ repo: "owner/other", worktreeRoot: load(locate(a.repo)).trees });
  assert.throws(() => add("other", b.repo), /Worktree/);
  assert.equal(register(file, "list", undefined, a.repo).repositories.length, 1);
  for (const argv of [
    ["ui", "--discover", a.root],
    ["ui", "--global", "--discover", a.root],
    ["ui", "--global", "--manage", "--discover", " "],
    ["ui", "--registry", file, "--example"],
    ["ui", "--global", "--example", "--discover", a.root],
    ["run", "--global", "--max-workers", "101"],
    ["ui", "--max-workers", "2"],
    ["repos", "remove", "docs", "-C", a.repo],
    ["repos", "add", "--registry", file],
  ])
    assert.throws(() => args(argv), Error, argv.join(" "));
});

test("an active connection stops using a replaced clone even when its configuration is byte-identical", (t) => {
  const f = local(t, []);
  const p = load(locate(f.repo));
  p.assertConfig();
  const old = join(f.root, "previous");
  renameSync(f.repo, old);
  cpSync(old, f.repo, { recursive: true });
  assert.throws(() => p.assertConfig(), /配置已变更/);
  assert.ok(p.configChanged.aborted);
  load(locate(f.repo)).assertConfig();
});

test("a leftover registry lock file cannot permanently block registrations after a crash", (t) => {
  const f = local(t, []);
  const file = join(f.root, "registry.json");
  writeFileSync(file + ".lock", "");
  const result = register(file, "add", "repo", f.repo);
  assert.equal(result.repositories.length, 1);
  assert.equal(result.repositories[0]!.root, f.repo);
});
