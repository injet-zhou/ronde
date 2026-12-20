import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Issue } from "../src/model.ts";
import { blockers, declarations, explicitCriteria } from "../src/dependencies.ts";
import { green, worker, review, verification } from "./actors.ts";
import { enableVerify, lab, local, ticket } from "./fixture.ts";

test("GitLab references respect the configured web root, nested namespace and Issue IID", () => {
  const site = "https://git.example.org:8443/team/gitlab";
  const repo = "org/group/demo";
  const issue = (body: string) => declarations({ ...ticket(1), state: "open", body }, repo, site);
  const url = site + "/" + repo + "/-/issues/9";
  const result = issue(
    "## Dependencies\n- [x] org/group/demo#7\n- [ ] #8\n- [#9](" +
      url +
      ")\n- <" +
      site +
      "/" +
      repo +
      "/-/work_items/10>",
  );
  assert.deepEqual(result.dependencies, [7, 8, 9, 10]);
  assert.equal(result.blockers, undefined);
  for (const ref of [
    "[#7](" + url + ")",
    "other/team/demo#7",
    url.replace("8443", "8888"),
    url.replace("/team/", "/other/"),
    "https://github.com/org/demo/issues/9",
    url.replace("git.example.org", "git.example.org.bad"),
  ]) {
    const invalid = issue("Depends on: " + ref);
    assert.deepEqual(invalid.dependencies, [], ref);
    assert.equal(invalid.blockers?.length, 1, ref);
  }
});

test("only merged PRs targeting the configured base release dependents", (t) => {
  const first = ticket(1, { state: "closed" });
  const second = ticket(2, { body: "Depends on: #1\nMay also touch #3." });
  const f = local(t, [first, second, ticket(3)]);
  const sync = () => JSON.parse(f.cli("sync", "--json"));
  const [b, c] = sync();
  assert.equal(b.status, "waiting");
  assert.match(b.message, /#2 → #1/);
  assert.equal(c.status, "queued");
  function pull(base: string, merged: boolean) {
    writeFileSync(
      join(f.forge, "pulls", "1.json"),
      JSON.stringify({
        number: 11,
        issue: 1,
        branch: "elsewhere",
        base,
        head: f.git("rev-parse", "HEAD"),
        state: merged ? "merged" : "closed",
        draft: false,
        url: "local://pull/11",
        body: "",
        mergedAt: merged ? new Date().toISOString() : null,
      }),
    );
  }
  pull("main", false);
  assert.equal(sync()[0].status, "waiting");
  pull("release", true);
  assert.equal(sync()[0].status, "waiting");
  pull("main", true);
  assert.equal(sync()[0].status, "queued");
});

test("cycles and missing issues show the chain and do not starve unrelated work", (t) => {
  const f = local(t, [
    ticket(1, { dependencies: [2] }),
    ticket(2, { body: "依赖：#3，#99" }),
    ticket(3, { dependencies: [2] }),
    ticket(4, { body: "Not a dependency: #99\n```\nDepends on: #99\n```" }),
  ]);
  const [a, b, c, d] = JSON.parse(f.cli("sync", "--json"));
  assert.match(a.message, /#1 → #2 → #3 → #2.*循环/);
  assert.match(a.message, /#1 → #2 → #99.*缺失/);
  assert.equal(b.status, "waiting");
  assert.equal(c.status, "waiting");
  assert.equal(d.status, "queued");
});

test("a user's explicit dependency is binding, and its removal cannot erase a repository dependency", (t) => {
  const f = local(t, [ticket(1), ticket(2, { dependencies: [1] }), ticket(3)]);
  f.cli("sync");
  f.cli("depend", "3", "1", "--add-minutes", "0.1");
  assert.equal(f.invoke("depend", "3", "1", "--add-minutes", "1").status, 1);
  const tasks = JSON.parse(f.cli("status", "--json"));
  assert.deepEqual(tasks[2].dependencies, [1]);
  assert.equal(tasks[2].status, "waiting");
  assert.notEqual(f.invoke("depend", "2", "1", "--remove").status, 0);
  f.cli("depend", "3", "1", "--remove", "--add-minutes", "0.2");
  const after = JSON.parse(f.cli("status", "--json"));
  assert.equal(after[2].status, "queued");
  assert.equal(after[2].trial.humanMinutes, 0.3);
  assert.equal(after[1].status, "waiting");
});

test("fully qualified local links block by number, foreign references explain the chain, and examples remain inert", (t) => {
  const f = local(t, [
    ticket(1, {
      body: "Depends on: dev/notes#2, https://github.com/Dev/Notes/issues/3",
      dependencies: [5],
    }),
    ticket(2, { body: "Blocked by #5" }),
    ticket(3, { body: "依赖：other/docs#27" }),
    ticket(4, {
      body: "> Depends on: #1\n<!-- Depends on: #2 -->\n~~~markdown\nDepends on: #3\n~~~\n    Depends on: #5\n<!--\nDepends on: #7",
    }),
    ticket(5),
    ticket(6, { body: "Depends on: #0" }),
    ticket(7, { body: "Depends on: #9999999999999999999999999999999999999999" }),
  ]);
  const [a, b, c, d, e, bad, big] = JSON.parse(f.cli("sync", "--json"));
  assert.deepEqual(a.dependencies, [2, 3, 5]);
  assert.match(a.message, /#1 → #3.*other\/docs#27/);
  assert.deepEqual(b.dependencies, [5]);
  assert.equal(c.status, "waiting");
  assert.match(c.message, /跨仓库/);
  assert.deepEqual(d.dependencies, []);
  assert.equal(d.status, "queued");
  assert.equal(e.status, "queued");
  assert.equal(bad.status, "waiting");
  assert.equal(big.status, "waiting");
  assert.match(big.message, /编号/);
});

test("deep transitive cycles, shared dependencies and unrelated work do not depend on the JS call stack", () => {
  const issues = new Map<number, Issue>();
  const count = 5000;
  for (let i = 1; i <= count; i++) {
    issues.set(i, {
      ...ticket(i),
      state: "open",
      labels: [],
      dependencies: [i === count ? 2000 : i + 1],
    });
  }
  issues.set(count + 1, { ...ticket(count + 1), state: "open" });
  issues.set(count + 2, { ...ticket(count + 2), state: "open", dependencies: [1, 2] });
  const shared = { issues, pulls: [] };
  const reason = blockers(count + 2, shared, "main", new Map());
  assert.match(reason, /^#5002 → #1 → #2 → #3/);
  assert.match(reason, /#5000 → #2000 循环依赖$/);
  assert.equal(reason.split("\n").length, 1);
  assert.equal(blockers(count + 1, shared, "main", new Map()), "");
  const merged = { ...shared, merged: new Set([2000]) };
  assert.match(blockers(1, merged, "main", new Map()), /#1999 等待前置 PR 合入 main$/);
  assert.equal(blockers(1999, merged, "main", new Map()), "");
  assert.match(blockers(1999, merged, "main", new Map([[1999, [9000]]])), /#1999 → #9000 引用缺失/);
});

test("a queued issue is rechecked after a long slot wait, before checkout and even read-only planning", (t) => {
  const first = ticket(110);
  const later = ticket(113);
  const f = lab(t, [first, ticket(111), ticket(112), later], { maxWorkers: 1 });
  const initial = f.git("rev-parse", "HEAD");
  const peer = join(f.root, "upstream");
  f.git("clone", "-q", f.remote, peer);
  f.git("-C", peer, "config", "user.name", "Upstream");
  f.git("-C", peer, "config", "user.email", "upstream@example.invalid");
  const next = [first, ticket(111, { labels: [] }), ticket(112, { dependencies: [110] }), later];
  // Simulate an independent owner editing the queue and advancing the base
  // while the sole slot is occupied. The test remote is a local bare repo.
  f.setup(`
  import {execFileSync} from "node:child_process";
  if(stage==="assess" && issue.number===110){
    writeFileSync(${JSON.stringify(join(f.forge, "issues.json"))},${JSON.stringify(JSON.stringify(next))});
    const change=(...args)=>execFileSync("git",args,{cwd:${JSON.stringify(peer)},stdio:"ignore"});
    change("commit","--allow-empty","-qm","arrival");
    change("push","-q","origin","main");
  }
 `);
  const [a, paused, waiting, d] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(a.base, initial, a.message);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [110, 113],
  );
  assert.equal(paused.status, "paused", paused.message);
  assert.equal(waiting.status, "waiting", waiting.message);
  assert.match(waiting.message, /#112 → #110/);
  assert.equal(existsSync(paused.worktree), false);
  assert.equal(existsSync(waiting.worktree), false);
  const advanced = f.git("-C", peer, "rev-parse", "HEAD");
  assert.equal(f.git("rev-parse", "HEAD"), initial);
  assert.equal(f.git("rev-parse", "origin/main"), initial);
  assert.notEqual(advanced, initial);
  assert.equal(d.base, advanced, d.message);
  assert.equal(d.spec.base, advanced);
  assert.equal(f.requests().at(-1)?.base, advanced);
});

test("an explicit list honors Chinese and English conjunctions and never guesses between alternatives", (t) => {
  const f = local(t, [
    ticket(1, {
      body: "Depends on #11 and #12\n- Blocked by: #12, dev/notes#13, and https://github.com/dev/notes/issues/14.",
    }),
    ticket(2, { body: "依赖：#21和#22、#23 与 #24；#25。" }),
    ticket(3, { body: "Depends on #31 or #32" }),
    ticket(4, {
      body: "The rollout depends on #41 and #42.\n> 依赖：#43、#44\nDepends on API design discussed in #45",
    }),
    ticket(5, { body: "Depends on: candy/and#51 and #52" }),
  ]);
  const [a, b, c, d, e] = JSON.parse(f.cli("sync", "--json"));
  assert.deepEqual(a.dependencies, [11, 12, 13, 14]);
  assert.deepEqual(b.dependencies, [21, 22, 23, 24, 25]);
  assert.equal(c.status, "waiting");
  assert.match(c.message, /无法解析/);
  assert.deepEqual(c.dependencies, []);
  assert.equal(d.status, "queued");
  assert.deepEqual(d.dependencies, []);
  assert.match(e.message, /跨仓库依赖 candy\/and#51/);
  assert.deepEqual(e.dependencies, [52]);
});

test("saving a new dependency revokes local readiness even when the immediate sync fails", (t) => {
  const issue = ticket(125);
  const f = lab(t, [issue], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  writeFileSync(join(f.forge, "issues.json"), "{");
  const command = f.invoke("depend", "125", "129");
  assert.notEqual(command.status, 0);
  const held = JSON.parse(f.cli("show", "125", "--json"));
  assert.equal(held.status, "waiting", held.message);
  assert.match(held.message, /同步/);
  assert.match(command.stderr, /依赖已保存/);
  assert.deepEqual(held.confirmed, [129]);
  assert.deepEqual(held.dependencies, [129]);
  assert.equal(held.spec, undefined);
  assert.equal(held.review, undefined);
  assert.equal(held.verification, undefined);
  assert.equal(JSON.parse(f.cli("show", "125", "--version", "1", "--json")).version, 1);
  f.update([issue, ticket(129, { state: "closed" })]);
  const [waiting] = JSON.parse(f.cli("run", "--json"));
  assert.equal(waiting.status, "waiting", waiting.message);
  assert.match(waiting.message, /#125 → #129/);
  assert.equal(waiting.pull.draft, true);
  assert.equal(f.requests().length, 4);
  f.cli("depend", "125", "129", "--remove");
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.status, "queued", planned.message);
  assert.equal(planned.version, 2);
  assert.equal(planned.phase, "implement");
  assert.deepEqual(planned.dependencies, []);
});

test("a suggestion remains optional and can be accepted from a current report and withdrawn while waiting", (t) => {
  const f = lab(t, [ticket(61), ticket(62, { labels: [] })]);
  f.setup('if(stage==="assess")reply({...assessment,suggestedDependencies:[61,62,62]});');
  const [v1] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(v1.status, "queued");
  assert.deepEqual(v1.dependencies, []);
  assert.deepEqual(v1.spec.suggestedDependencies, [62]);
  const page = () => readFileSync(JSON.parse(f.cli("report", "--json")).path, "utf8");
  assert.match(page(), /ronde depend 61 62 --version 1/);
  assert.match(f.cli("show", "61"), /ronde depend 61 62 --version 1/);
  f.update([ticket(61, { title: "Revised title" }), ticket(62, { labels: [] })]);
  f.cli("run", "--plan");
  const stale = f.invoke("depend", "61", "62", "--version", "1");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /版本/);
  assert.deepEqual(JSON.parse(f.cli("show", "61", "--json")).confirmed, []);
  f.cli("depend", "61", "62", "--version", "2");
  const [waiting] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(waiting.status, "waiting", waiting.message);
  assert.deepEqual(waiting.confirmed, [62]);
  assert.match(waiting.message, /#61 → #62/);
  assert.match(page(), /ronde depend 61 62 --remove --version 2/);
  assert.doesNotMatch(page(), /ronde depend 61 62 --version 2/);
  assert.equal(f.invoke("depend", "61", "62", "--version", "2").status, 1);
  assert.equal(f.invoke("depend", "61", "62", "--remove", "--version", "1").status, 1);
  f.cli("depend", "61", "62", "--remove", "--version", "2");
  const [v3] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(v3.status, "queued", v3.message);
  assert.equal(v3.version, 3);
  assert.deepEqual(v3.confirmed, []);
  assert.deepEqual(v3.dependencies, []);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "assess", "assess"],
  );
});

test("a merged local PR belonging to a different branch or number never releases tracked dependents", (t) => {
  const f = lab(t, [ticket(44), ticket(45, { dependencies: [44] })], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [a, b] = JSON.parse(f.cli("run", "--json"));
  assert.equal(a.status, "ready", a.message);
  assert.equal(b.status, "waiting", b.message);
  const path = join(f.forge, "pulls", "44.json");
  const merged = { ...a.pull, state: "merged", mergedAt: new Date().toISOString() };
  for (const change of [{ number: 944 }, { branch: "unrelated" }]) {
    writeFileSync(path, JSON.stringify({ ...merged, ...change }));
    const [parent, child] = JSON.parse(f.cli("run", "--plan", "--json"));
    assert.notEqual(parent.status, "done");
    assert.equal(child.status, "waiting", child.message);
    assert.equal(existsSync(child.worktree), false);
  }
  f.git("merge", "--ff-only", a.branch);
  f.git("push", "-q", "origin", "main");
  writeFileSync(path, JSON.stringify(merged));
  const [done, child] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(done.status, "done");
  assert.equal(child.base, done.head);
  assert.equal(child.version, 1);
});

test("inline XML examples never swallow real dependencies, acceptance subheadings or hidden template notes", () => {
  const body = [
    "Use `<!--` for the start and the longer delimiter ``` `literal` ``` for embedded examples.",
    "Depends on: #2 <!-- note: #9 -->",
    "## 验收条件： ##",
    "### 编辑器",
    "- Make `<!--` visible as text",
    "#### 子操作",
    "1. Preserve ``a`b``",
    "### 浏览器",
    "- [ ] Render the sample as text",
    "## Examples",
    "- ```md",
    "  Depends on: #4",
    "  - [x] ignore me",
    "  ```",
    "<!--",
    "Depends on: #5",
    "- [x] ignore me too",
    "-->",
    "- This item describes a later phase",
    "Escaped \\<!-- stays visible",
    "依赖：#3",
    "- [X] Backwards compatibility",
  ].join("\n");
  const data = declarations({ ...ticket(1, { body }), state: "open" }, "dev/notes");
  assert.deepEqual(data.dependencies, [2, 3]);
  assert.deepEqual(explicitCriteria(body), [
    "Make `<!--` visible as text",
    "Preserve ``a`b``",
    "Render the sample as text",
    "Backwards compatibility",
  ]);
});

test("formatted declarations and explicit Issue links wait for the referenced PRs, ambiguous links stay blocked", (t) => {
  const f = local(t, [
    ticket(71, {
      body: "- **Depends on:** [#72](https://github.com/Dev/Notes/issues/72), <https://github.com/dev/notes/issues/73>",
    }),
    ticket(72, { body: "**Blocked by**: #75\n__依赖：__#74" }),
    ticket(73, { body: "Depends on: [#76](https://github.com/dev/notes/issues/77)" }),
    ticket(74, { body: "**Depends on** [external task](https://github.com/other/repo/issues/90)" }),
    ticket(75, {
      body: "`Depends on: #80`\n> **Blocked by:** #81\n**Depends on** the final decision at #82",
    }),
    ticket(76, { body: "Use `<!--` before the dependency block\n\nDepends on #71" }),
  ]);
  const [a, b, c, d, e, g] = JSON.parse(f.cli("sync", "--json"));
  assert.deepEqual(a.dependencies, [72, 73]);
  assert.deepEqual(b.dependencies, [74, 75]);
  assert.equal(c.status, "waiting");
  assert.match(c.message, /无法解析/);
  assert.match(d.message, /跨仓库依赖 other\/repo#90/);
  assert.deepEqual(e.dependencies, []);
  assert.equal(e.status, "queued");
  assert.equal(g.status, "waiting");
  assert.match(g.message, /#76 → #71 → #72 → #74/);
});

test("dependency formatting only unwraps unambiguous declarations, keeping fenced and indented examples inert", () => {
  const read = (body: string) =>
    declarations({ ...ticket(5, { body }), state: "open" }, "dev/notes");
  const examples = [
    "  \tDepends on #99",
    "  \t- [x] ignored",
    "12. ```md",
    "    Depends on: #98",
    "    ```",
    "  __Depends on: #1, #2__",
    "* **Blocked by #3**",
    "依赖：[dev/notes#4](https://github.com/dev/notes/issues/4/)",
    "- [ ] broken ` mask <!-- note",
    "Depends on: #10",
    "-->",
    "- [ ] In the ```literal``` sample <!-- show --> retain spaces",
    "```inline ` code```",
    "Blocked by: #6",
  ].join("\r\n");
  assert.deepEqual(read(examples).dependencies, [1, 2, 3, 4, 6]);
  assert.deepEqual(explicitCriteria(examples), [
    "broken ` mask",
    "In the ```literal``` sample  retain spaces",
  ]);
  for (const reference of [
    "[other/repo#2](https://github.com/dev/notes/issues/2)",
    "[#2](https://github.com/dev/notes/issues/4)",
    "[#2 and #4](https://github.com/dev/notes/issues/2)",
    "[dev/notes#2](https://example.org/issues/2)",
    "<https://github.com/dev/notes/issues/2> or #4",
  ]) {
    const issue = read("**Depends on** " + reference);
    assert.deepEqual(issue.dependencies, [], reference);
    assert.match(issue.blockers?.[0] ?? "", /无法解析/, reference);
  }
});

test("an Issue template can list explicit prerequisites without turning later references into dependencies", (t) => {
  const form = [
    "### Dependencies",
    "",
    "<!-- one dependency per line -->",
    "- [x] #42",
    "- [ ] [#43](https://github.com/Dev/Notes/issues/43)",
    "1. <https://github.com/dev/notes/issues/44>",
    "### Other work",
    "- #41",
    "**依赖：**",
    "  - #45、#46",
    "另见 #47",
    "- #48",
    "3. **Blocked by:** #49",
  ].join("\n");
  const f = local(t, [
    ticket(40, { body: form, dependencies: [50] }),
    ticket(41, { body: "Other references:\n- #40\nSee #44" }),
    ticket(42, { state: "closed", labels: [] }),
    ticket(43, { labels: [], body: "## 依赖 ##\n\n#40" }),
    ticket(44, { labels: [] }),
    ticket(45, { labels: [] }),
    ticket(46, { labels: [] }),
    ticket(49, { labels: [] }),
    ticket(50, { labels: [] }),
  ]);
  const [blocked, free] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(blocked.status, "waiting", blocked.message);
  assert.deepEqual(blocked.dependencies, [42, 43, 44, 45, 46, 49, 50]);
  assert.match(blocked.message, /#40 → #42 等待前置 PR/);
  assert.match(blocked.message, /#40 → #43 → #40 循环依赖/);
  assert.equal(blocked.original.body, form);
  assert.equal(free.status, "queued");
  assert.deepEqual(free.dependencies, []);
});

test("multiline dependency fields reject ambiguity and skip example blocks and unrelated lists", () => {
  const read = (body: string) =>
    declarations({ ...ticket(1, { body }), state: "open" }, "dev/notes");
  const partial = read(
    [
      "Depends on:",
      "- #2 or #3",
      "- other/product#4",
      "- [#5](https://github.com/dev/notes/issues/6)",
      "- #7",
      "## 参考资料",
      "- #8",
    ].join("\n"),
  );
  assert.deepEqual(partial.dependencies, [7]);
  assert.match(partial.blockers?.join("\n") ?? "", /无法解析 #2 or #3/);
  assert.match(partial.blockers?.join("\n") ?? "", /跨仓库.*#4/);
  assert.match(partial.blockers?.join("\n") ?? "", /无法解析.*#5/);
  for (const body of [
    "### Dependencies\nNo dependencies\n- #2",
    "### 依赖说明\n- #3",
    "```md\n### 依赖\n- #4\n```\n- #5",
    "> ### Blocked by\n> - #6\n- #7",
    "<!-- Depends on:\n- #8 -->\n- #9",
    "### Dependencies\n- See design note #10\n- #11",
    "depends on the notes from #12\n- #13",
    "## 依赖\n    #14\n> #15\n### 场景\n#16",
  ]) {
    const issue = read(body);
    assert.deepEqual(issue.dependencies, [], body);
    assert.deepEqual(issue.blockers ?? [], [], body);
  }
});

test("the attention list and queue separate dependency problems from normal waits and update after correction", (t) => {
  const downstream = ticket(41, { dependencies: [42] });
  const branch = ticket(42, { labels: [], dependencies: [43, 404] });
  const waiting = ticket(44, { dependencies: [43] });
  const cycle = [ticket(45, { dependencies: [46] }), ticket(46, { dependencies: [45] })];
  const missing = ticket(47, { body: "Depends on: other/repo#7" });
  const upstream = ticket(43, { labels: [] });
  const f = lab(t, [downstream, branch, upstream, waiting, ...cycle, missing, ticket(48)]);
  f.cli("sync", "--report");
  const page = () => readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  const attention = () => JSON.parse(f.cli("status", "--attention", "--json"));
  const abnormal = attention();
  assert.deepEqual(
    abnormal.map((t: { issue: Issue }) => t.issue.number),
    [41, 45, 46, 47],
  );
  for (const task of abnormal) {
    assert.equal(task.status, "waiting");
    assert.equal(task.hold.problem, "dependency");
  }
  assert.match(abnormal[0].message, /#41 → #42 → #404 引用缺失/);
  assert.match(abnormal[0].message, /#41 → #42 → #43 等待前置 PR/);
  const summary = f.cli("status", "--attention");
  assert.match(summary, /#45\s+依赖异常/);
  assert.doesNotMatch(summary, /#44\s|#48\s/);
  const html = page();
  assert.ok(html.includes("等你处理<span>4</span>"));
  assert.ok(html.includes("队列中<span>2</span>"));
  assert.ok(html.includes("核对依赖声明"));
  assert.ok(html.includes("等待前置任务"));
  assert.ok(html.includes("ronde status --attention"));
  f.cli("report", "--active");
  assert.ok(page().includes("ronde sync --report --active"));
  assert.equal(JSON.parse(f.cli("show", "44", "--json")).hold.problem, undefined);
  assert.equal(f.requests().length, 0);
  f.update([
    downstream,
    upstream,
    waiting,
    ticket(42, { labels: [], dependencies: [43] }),
    ticket(45),
    ticket(46),
    ticket(47),
    ticket(48),
  ]);
  f.cli("sync", "--report");
  assert.deepEqual(attention(), []);
  assert.match(f.cli("status", "--attention"), /没有需要人工处理或合并的任务/);
  assert.equal(page().includes("核对依赖声明"), false);
  f.update([ticket(48, { labels: [] })]);
  f.cli("sync");
  assert.deepEqual(attention(), []);
  assert.equal(f.requests().length, 0);
});

test("standalone acceptance labels and bold headings give each requirement a stable position", () => {
  const body = [
    "验收条件：",
    "1. 第一次打开显示提示",
    "2) 关闭后不再显示",
    "另有计划：",
    "- 这一项还没有确定",
    "**Acceptance Criteria:**",
    "- Works with the keyboard",
    "+ [ ] Preserve selection",
    "### Other plans",
    "- An unrelated paragraph",
    "## **验收清单** ##",
    "### 平板",
    "- 支持横屏",
    "## 说明",
    "- 不要收入清单",
    "__Definition of Done__:",
    "* Compact layout",
    "More notes",
    "- skip this",
    "### Reference",
    "- [x] Still required",
  ].join("\r\n");
  assert.deepEqual(explicitCriteria(body), [
    "第一次打开显示提示",
    "关闭后不再显示",
    "Works with the keyboard",
    "Preserve selection",
    "支持横屏",
    "Compact layout",
    "Still required",
  ]);
  for (const text of [
    "> 验收标准：\n- not requested",
    "    **验收清单**\n- ignored",
    "~~~md\n验收条件：\n- illustrative\n~~~\n- ignored",
    "<!-- Acceptance Criteria:\n- illustrative -->\n- ignored",
    "我们还没确定验收条件：\n- not confirmed",
    "验收标准：\n## 说明\n- ignored",
    "- **验收条件：**\n- not the field itself",
  ])
    assert.deepEqual(explicitCriteria(text), [], text);
});
