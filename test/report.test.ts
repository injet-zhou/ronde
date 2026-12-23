import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { strict as assert } from "node:assert";
import {
  closeSync,
  openSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { writePrivate } from "../src/files.ts";
import { green, maintenance, review, verification, visual, worker } from "./actors.ts";
import { entrypoint, lab, enableVerify, ticket, fixture } from "./fixture.ts";

test("a local HTML report escapes untrusted content and does not launch agents or disclose the full logs", (t) => {
  const title = "</title><script>globalThis.malicious=true</script>";
  const f = lab(
    t,
    [
      ticket(81, { title, body: '<img src="https://invalid.example/no.png">' }),
      ticket(82, { dependencies: [81] }),
    ],
    {
      checks: [
        { name: "test", command: [process.execPath, "-e", "console.log('private-full-output')"] },
      ],
    },
  );
  enableVerify(f);
  f.setup(worker + review + verification);
  f.cli("run");
  const before = f.requests().length;
  const generated = JSON.parse(f.cli("report", "--json"));
  assert.equal(generated.tasks, 2);
  assert.equal(generated.path, join(f.data, "reports", "overview.html"));
  assert.equal(generated.url, pathToFileURL(generated.path).href);
  assert.equal(statSync(generated.path).mode & 0o777, 0o600);
  const page = readFileSync(generated.path, "utf8");
  assert.doesNotMatch(page, /<script>globalThis|<img src="https:|private-full-output/);
  assert.match(page, /&lt;script&gt;/);
  assert.match(page, /Content-Security-Policy/);
  assert.equal(page.match(/<\/html>/g)?.length, 1);
  assert.equal(page.match(/<\/body>/g)?.length, 1);
  assert.ok(/<main class="reader">\s*<article/.test(page));
  assert.ok(page.lastIndexOf("</article>") < page.indexOf("</main>"));
  assert.match(page, /default-src 'none'/);
  assert.match(page, /Inspect duplicate/);
  assert.match(page, /cat README/);
  assert.match(page, /Large file not profiled/);
  assert.match(page, /#82 → #81/);
  assert.equal(f.requests().length, before);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("demo includes a portable offline queue with visual choices, and refresh reflects a confirmed direction", (t) => {
  const f = fixture(t);
  f.env.TMPDIR = f.root;
  const { root, report } = JSON.parse(f.cli("demo", "--json"));
  assert.ok(existsSync(report.path));
  const before = readFileSync(report.path, "utf8");
  assert.ok(before.includes('data-launch="node &#39;'));
  assert.ok(before.includes("-C &#39;" + root + "&#39;"));
  assert.equal(before.match(/data:image\/svg\+xml;base64/g)?.length, 2);
  assert.match(before, /ronde choose 3 1/);
  assert.match(before, /ronde choose 3 2/);
  const primary = before.split('data-issue="1"').at(-1)!.split("</article>")[0]!;
  assert.match(primary, /<summary>验证规则 · 1 个文件<\/summary>/);
  assert.ok(primary.includes("A1 · 超过 99 条时显示 99+"));
  assert.ok(primary.includes("100 条未读消息时显示 99+"));
  assert.ok(primary.includes("维护记录"));
  const rail = primary.split('aria-label="执行进度"')[1]!.split("</ol>")[0]!;
  assert.ok(rail.includes("规则") && rail.indexOf("规则") < rail.indexOf("检查"));
  assert.doesNotMatch(primary, /ronde approve 1/);
  f.cli("-C", root, "report", "--active");
  assert.ok(readFileSync(report.path, "utf8").includes("ronde run --report --active"));
  f.cli("-C", root, "choose", "3", "1");
  f.cli("-C", root, "run", "--report");
  const after = readFileSync(report.path, "utf8");
  assert.match(after, /赤陶/);
  assert.doesNotMatch(after, /ronde choose 3 [12]/);
});

test("report filters merged issues while retaining trial observations", (t) => {
  const f = lab(t, [ticket(83)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  writeFileSync(
    join(f.forge, "pulls", "83.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  f.cli("sync");
  f.cli("record", "83", "--minutes", "3", "--baseline", "20", "--regression", "no");
  const { tasks, path } = JSON.parse(f.cli("report", "--active", "--json"));
  assert.equal(tasks, 0);
  const html = readFileSync(path, "utf8");
  assert.match(html, /17 分钟/);
  assert.match(html, /没有未完成任务/);
  assert.doesNotMatch(html, /data-issue="83"/);
  const trial = (body: string) => body.split('<main class="trial"')[1]!;
  assert.ok(trial(html).includes('data-copy="ronde show 83"'));
  assert.ok(!trial(html).includes('href="#issue-83"'));
  f.cli("report");
  assert.ok(trial(readFileSync(path, "utf8")).includes('href="#issue-83"'));
});

test("an active-only watcher refreshes the report after metrics change on an archived task", async (t) => {
  const f = lab(t, [ticket(84)], { checks: green, pollSeconds: 1 });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  writeFileSync(
    join(f.forge, "pulls", "84.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  f.cli("sync");
  const path = join(f.data, "reports", "overview.html");
  const output = join(f.root, "monitor.txt");
  const file = openSync(output, "w");
  const watch = spawn(process.execPath, [entrypoint, "run", "--watch", "--active", "--report"], {
    cwd: f.repo,
    env: f.env,
    stdio: ["ignore", file, "ignore"],
  });
  closeSync(file);
  const closed = once(watch, "exit");
  const waitFor = async (target: string) => {
    const timeout = Date.now() + 5000;
    while (!existsSync(path) || !readFileSync(path, "utf8").includes(target)) {
      if (Date.now() > timeout) assert.fail("watcher did not display " + target);
      await wait(60);
    }
  };
  try {
    await waitFor("暂无可比耗时");
    f.cli("record", "84", "--minutes", "1", "--baseline", "24", "--regression", "yes");
    await waitFor("节省 23 分钟");
    assert.match(readFileSync(path, "utf8"), /发现 1 项回归/);
    renameSync(path, join(f.root, "copy.html"));
    await waitFor("节省 23 分钟");
    assert.match(f.cli("status", "--active"), /没有未完成任务/);
    const stdout = readFileSync(output, "utf8");
    assert.ok(stdout.includes("本地报告  " + pathToFileURL(path).href), stdout);
    assert.equal(stdout.split(pathToFileURL(path).href).length, 2, "print the link once");
  } finally {
    watch.kill("SIGTERM");
    await closed;
  }
});

test("report links to failed command and error logs without embedding raw output", (t) => {
  const f = lab(t, [ticket(85)], {
    checks: [
      {
        name: "dependencies",
        kind: "setup",
        command: [
          process.execPath,
          "-e",
          'console.error("sensitive setup failure");process.exit(1)',
        ],
      },
    ],
  });
  f.setup(worker);
  const [task] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  for (const log of ["job.json", "stdout.log", "stderr.log", "exit.json"])
    assert.ok(page.includes(pathToFileURL(join(task.checks.items[0].dir, log)).href), log);
  assert.doesNotMatch(page, /sensitive setup failure/);
  assert.match(page, /标准错误/);
  assert.match(page, /ronde retry 85/);
});

test("a partial acceptance matrix cannot show a duplicate as a separate passed check", (t) => {
  const f = lab(t, [ticket(86)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      verification.replace(
        "request.requirements.map",
        "request.requirements.concat(request.requirements[0]).map",
      ),
  );
  const [task] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  assert.match(page, /2\s+\/\s+3/);
  assert.doesNotMatch(page, /4\s+\/\s+3/);
  assert.match(page, /证据编号重复/);
  assert.match(page, /验收记录/);
});

test("offline example accepts a sample revision, keeps the first pair and verifies the confirmed second set", (t) => {
  const f = fixture(t);
  f.env.TMPDIR = f.root;
  const { root, report, tasks } = JSON.parse(f.cli("demo", "--json"));
  const original = readFileSync(tasks[2].preview, "utf8");
  assert.match(original, /ronde revise 3 --version 1 --/);
  assert.match(readFileSync(report.path, "utf8"), /ronde revise 3 --version 1 --/);
  f.cli("-C", root, "revise", "3", "换一组配色", "--version", "1");
  const revised = JSON.parse(f.cli("-C", root, "run", "--report", "--json"))[2];
  assert.equal(revised.status, "decision", revised.message);
  assert.equal(revised.version, 2);
  const preview = readFileSync(revised.preview, "utf8");
  assert.match(preview, /靛蓝/);
  assert.doesNotMatch(preview, /松绿/);
  assert.equal(readFileSync(tasks[2].preview, "utf8"), original);
  f.cli("-C", root, "choose", "3", "1", "--version", "2");
  const ready = JSON.parse(f.cli("-C", root, "run", "--report", "--json"))[2];
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.spec.choice.label, "靛蓝");
  assert.equal(ready.spec.answers[0].answer, "换一组配色");
  assert.match(ready.pull.body, /D1/);
  assert.match(ready.pull.body, /靛蓝/);
  assert.doesNotMatch(readFileSync(report.path, "utf8"), /ronde revise 3 --version/);
});

test("an approval view relates protected edits to the requirement and hides approval after the patch drifts", (t) => {
  const f = lab(t, [ticket(136)], { checks: green, parallelVerify: false });
  enableVerify(f);
  f.setup(
    worker +
      review.replace("features:[]", 'features:["README"]') +
      maintenance
        .replace("appendFileSync", "writeFileSync")
        .replace("exact numbered", "</pre><script>window.injected=true</script>") +
      "\n" +
      verification,
  );
  const [pending] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(pending.status, "decision", pending.message);
  const file = join(f.data, "reports", "overview.html");
  const html = readFileSync(file, "utf8");
  assert.ok(html.includes('class="rule-diff"'));
  assert.ok(html.includes("A1 · Item 136 exists"));
  assert.ok(html.includes("-Read README.md. Verify the requested item and retained content."));
  assert.ok(html.includes("+Verify that the &lt;/pre&gt;&lt;script&gt;window.injected=true"));
  assert.ok(!html.includes("</pre><script>window.injected"));
  assert.ok(html.includes('data-copy="ronde approve 136 ' + pending.proposal.approval + '"'));
  writeFileSync(pending.proposal.patch, "changed-on-disk");
  f.cli("report");
  const changed = readFileSync(file, "utf8");
  assert.ok(changed.includes("补丁无法核对"));
  assert.ok(!changed.includes("changed-on-disk"));
  assert.ok(!changed.includes('data-copy="ronde approve 136 '));
  assert.ok(changed.includes("ronde reject 136 "));
  assert.notEqual(f.invoke("approve", "136", pending.proposal.approval).status, 0);
  assert.equal(f.requests().length, 4);
});

test("a failed remote sync is visible in snapshots across restarts without leaking errors or rewriting evidence", (t) => {
  const issue = ticket(164);
  const f = lab(t, [issue], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--report", "--json"));
  const path = join(f.data, "reports", "overview.html");
  const page = () => readFileSync(path, "utf8");
  const first = JSON.parse(f.cli("report", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.doesNotMatch(page(), /远端同步未完成/);
  writeFileSync(join(f.forge, "issues.json"), "sensitive-error-value: bad response");
  assert.equal(f.invoke("sync", "--report").status, 1);
  assert.match(page(), /远端同步未完成/);
  assert.match(page(), /上次成功同步/);
  assert.doesNotMatch(page(), /sensitive-error-value/);
  assert.match(f.cli("status"), /远端同步未完成/);
  assert.match(f.cli("show", "164"), /远端同步未完成/);
  const outage = JSON.parse(f.cli("report", "--json"));
  assert.ok(outage.sync.failedSince);
  assert.ok(first.sync.lastSuccessAt);
  assert.equal(outage.sync.lastSuccessAt, first.sync.lastSuccessAt);
  assert.equal(f.invoke("run", "--report").status, 1);
  assert.equal(JSON.parse(f.cli("report", "--json")).sync.failedSince, outage.sync.failedSince);
  f.update([issue]);
  const [resumed] = JSON.parse(f.cli("sync", "--json", "--report"));
  assert.equal(resumed.status, "ready", resumed.message);
  assert.equal(resumed.verification.dir, ready.verification.dir);
  assert.doesNotMatch(page(), /远端同步未完成/);
  assert.equal(JSON.parse(f.cli("report", "--json")).sync.failedSince, null);
  assert.equal(f.requests().length, 4);
});

test("a watcher publishes the first failed sync and clears the warning after recovery", async (t) => {
  const f = lab(t, [], { pollSeconds: 1 });
  const file = join(f.forge, "issues.json");
  const path = join(f.data, "reports", "overview.html");
  writeFileSync(file, "fail");
  const output = join(f.root, "monitor.jsonl");
  const fd = openSync(output, "w");
  const watch = spawn(
    process.execPath,
    [entrypoint, "run", "--watch", "--active", "--report", "--json"],
    { cwd: f.repo, env: f.env, stdio: ["ignore", fd, "ignore"] },
  );
  closeSync(fd);
  const closed = once(watch, "exit");
  const waitFor = async (outage: boolean) => {
    const timeout = Date.now() + 5500;
    while (!existsSync(path) || readFileSync(path, "utf8").includes("远端同步未完成") !== outage) {
      if (Date.now() > timeout) assert.fail("watch sync warning did not change to " + outage);
      await wait(60);
    }
  };
  try {
    await waitFor(true);
    assert.match(readFileSync(path, "utf8"), /尚未成功同步/);
    f.update([]);
    await waitFor(false);
    assert.doesNotMatch(f.cli("status"), /远端同步未完成/);
    assert.equal(readFileSync(output, "utf8").trim(), "[]");
  } finally {
    watch.kill("SIGTERM");
    await closed;
  }
});

test("acceptance evidence shows an incomplete verdict even if each item passed", (t) => {
  const f = lab(t, [ticket(87)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification.replace("gaps:[]", 'gaps:["Missing device"]'));
  const [task] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  assert.ok(/验收证据 · 不完整[\s\S]*3\s*\/\s*3 项通过/.test(page));
  assert.ok(page.includes("Missing device"));
});

test("a partial large report never replaces the previous snapshot or leaves incomplete content around", (t) => {
  const f = fixture(t);
  const dir = join(f.root, "snapshots");
  mkdirSync(dir);
  const path = join(dir, "queue.html");
  const body = "已验证🍵".repeat(32000);
  writePrivate(path, ["<main>", body, "</main>"]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const initial = "<main>" + body + "</main>";
  assert.equal(readFileSync(path, "utf8"), initial);
  function* interrupted() {
    yield "<main>";
    yield "wrong".repeat(36000);
    assert.equal(readFileSync(path, "utf8"), initial);
    throw new Error("interrupted report");
  }
  assert.throws(() => writePrivate(path, interrupted()), /interrupted report/);
  assert.equal(readFileSync(path, "utf8"), initial);
  assert.deepEqual(readdirSync(dir), ["queue.html"]);
});

test("old retry and trial commands cannot acknowledge a different pause or overwrite fresher observations", (t) => {
  const f = lab(t, [ticket(157)], {
    checks: green,
    verifySkill: ".agents/skills/verify-readme/SKILL.md",
  });
  f.setup(worker + review + verification);
  const [first] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(first.status, "incomplete", first.message);
  assert.match(first.message, /缺少必要文件.*verify-readme/);
  const html = () => readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  const retry = ["retry", "157", "--revision", String(first.revision), "--add-minutes", "0.5"];
  assert.ok(html().includes('data-copy="ronde retry 157 --revision ' + first.revision + '"'));
  f.cli(...retry);
  const [second] = JSON.parse(f.cli("run", "--json"));
  assert.equal(second.status, "incomplete");
  assert.equal(second.version, first.version);
  assert.match(f.invoke(...retry).stderr, /记录已变更/);
  const task = () => JSON.parse(f.cli("show", "157", "--json"));
  assert.equal(task().status, "incomplete");
  assert.equal(task().trial.humanMinutes, 0.5);
  enableVerify(f);
  f.cli("retry", "157", "--revision", String(second.revision));
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  writeFileSync(
    join(f.forge, "pulls", "157.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  f.cli("sync", "--active", "--report");
  const merged = task();
  assert.equal(merged.status, "done");
  assert.ok(html().includes('data-revision="' + merged.revision + '"'));
  const record = ["record", "157", "--revision", String(merged.revision)];
  f.cli(...record, "--baseline", "1", "--regression", "no");
  assert.match(f.invoke(...record, "--minutes", "0", "--regression", "yes").stderr, /记录已变更/);
  const stats = () => JSON.parse(f.cli("metrics", "--json"));
  assert.equal(stats().savedMinutes, 0.5);
  assert.equal(stats().regressions, 0);
  f.cli("record", "157", "--minutes", "unknown");
  assert.equal(stats().paired, 0);
  assert.equal(stats().tasks[0].humanMinutes, null);
  f.cli("record", "157", "--baseline", "unknown", "--minutes", "0");
  const final = stats().tasks[0];
  assert.equal(final.humanMinutes, 0);
  assert.equal(final.baselineMinutes, null);
  assert.equal(final.regression, "no");
});

test("read-only HTML briefs reconstruct old samples and decisions from the ledger without live commands or newer answers", (t) => {
  const f = lab(t, [ticket(197, { body: "original <strong>need</strong>" })]);
  f.setup(
    visual.replace("draft,currentPath", "draft:{...draft,questions:['Which team?']},currentPath"),
  );
  f.cli("sync");
  assert.match(f.invoke("show", "197", "--html").stderr, /说明/);
  const [initial] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(initial.version, 1);
  writeFileSync(initial.preview, "broken document");
  f.cli("answer", "197", "First group's answer", "--version", "1");
  f.cli("choose", "197", "2", "--version", "2");
  f.update([ticket(197, { body: "new request, other decision" })]);
  f.cli("run", "--plan", "--report");
  const requests = f.requests().length;
  const overview = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  const get = () => f.cli("show", "197", "--json");
  const before = get();
  const html = (...args: string[]) => {
    const meta = JSON.parse(f.cli("show", "197", "--html", "--json", ...args));
    assert.equal(meta.number, 197);
    assert.equal(meta.url, pathToFileURL(meta.path).href);
    assert.equal(statSync(meta.path).mode & 0o777, 0o600);
    const page = readFileSync(meta.path, "utf8");
    assert.match(page, /只读/);
    assert.match(page, /original &lt;strong&gt;need/);
    assert.match(page, /I0/);
    assert.doesNotMatch(
      page,
      /data-copy="ronde (?:run|choose|answer|revise|approve|retry|depend|reject|record)|broken document/,
    );
    assert.equal(page.match(/data:image\/svg\+xml;base64/g)?.length, 2);
    return { meta, page };
  };
  const early = html("--version", "1");
  assert.equal(early.meta.version, 1);
  assert.match(early.page, /Which team/);
  assert.doesNotMatch(early.page, /new request|First group|已选方向/);
  assert.match(early.page, /ronde show 197 --version 2 --html/);
  const selected = html("--version", "3");
  assert.match(selected.page, /First group&#39;s answer/);
  assert.match(selected.page, /V1/);
  assert.match(selected.page, /已选方向/);
  assert.doesNotMatch(selected.page, /new request/);
  const latest = html();
  assert.equal(latest.meta.version, 4);
  assert.match(latest.page, /new request/);
  assert.doesNotMatch(latest.page, /First group/);
  assert.equal(readFileSync(early.meta.path, "utf8"), early.page);
  assert.equal(readFileSync(initial.preview, "utf8"), "broken document");
  assert.equal(readFileSync(join(f.data, "reports", "overview.html"), "utf8"), overview);
  assert.equal(get(), before);
  assert.equal(f.requests().length, requests);
  assert.equal(f.invoke("show", "197", "--version", "999", "--html").status, 1);
  assert.equal(f.invoke("run", "--html").status, 1);
});
