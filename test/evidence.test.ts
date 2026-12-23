import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { worker, green, review, verification } from "./actors.ts";
import { requirements } from "../src/protocol.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

test("losing a review receipt revokes readiness, then retry regenerates only downstream evidence", (t) => {
  const f = lab(t, [ticket(101)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const lost = join(ready.review.dir, "report.json");
  unlinkSync(lost);
  const [blocked] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.equal(blocked.phase, "review");
  assert.ok(blocked.message.includes(lost), blocked.message);
  assert.equal(blocked.pull.draft, true);
  assert.doesNotMatch(blocked.pull.body, /待人工合并/);
  assert.ok(!blocked.verification && !blocked.review);
  assert.equal(blocked.checks.status, "passed");
  assert.equal(blocked.repairs, 0);
  f.cli("retry", "101");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(again.checks.items[0].dir, ready.checks.items[0].dir);
  f.assertStages("assess", "implement", ["review", "verify"], ["review", "verify"]);
});

test("a changed log cannot be reused after a second gate, even when the file size is unchanged", (t) => {
  const f = lab(t, [ticket(102)], { checks: [...green, { ...green[0], name: "lint" }] });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  const log = join(ready.checks.items[1].dir, "stdout.log");
  const original = readFileSync(log, "utf8");
  writeFileSync(log, original.replace("pass", "fail"));
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.equal(blocked.pull.draft, true);
  assert.equal(blocked.phase, "check");
  assert.ok(blocked.message.includes(log), blocked.message);
  f.cli("retry", "102");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(again.head, ready.head);
  assert.equal(again.checks.items[0].dir, ready.checks.items[0].dir);
  assert.notEqual(again.checks.items[1].dir, ready.checks.items[1].dir);
  assert.equal(again.repairs, 0);
});

test("changes to evidence while acceptance is still running prevent promotion", (t) => {
  const f = lab(t, [ticket(103)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      `
    if(stage==="verify"){
      const {readdirSync}=await import("node:fs");
      const root=${JSON.stringify(join(f.data, "evidence", "103"))};
      let review;
      const limit=Date.now()+5000;
      while(!(review=readdirSync(root).find(s=>s.includes("-review-")))&&Date.now()<limit){
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
      }
      if(!review)throw Error("review evidence directory never appeared");
      writeFileSync(root+"/"+review+"/job.json","{}");
    }
 ` +
      verification,
  );
  const [result] = JSON.parse(f.cli("run", "--json"));
  assert.equal(result.status, "incomplete", result.message);
  assert.equal(result.phase, "review");
  assert.match(result.message, /job.json/);
  assert.equal(result.pull.draft, true);
  assert.equal(result.repairs, 0);
});

test("each real Issue checklist item and a later revision require separate evidence", (t) => {
  const initial = ticket(88, {
    body: [
      "Change the button",
      "- [ ] Keep keyboard navigation",
      "* [x] Preserve search",
      "<!--",
      "- [ ] sample",
      "-->",
      "~~~md",
      "- [ ] Ignore sample code",
      "~~~",
      "> - [ ] Ignore quotes",
    ].join("\n"),
  });
  const f = lab(t, [initial], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      verification.replace(
        "request.requirements.map",
        'request.requirements.filter(r=>r.id!=="I2").map',
      ),
  );
  const [missing] = JSON.parse(f.cli("run", "--json"));
  assert.equal(missing.status, "incomplete", missing.message);
  assert.match(missing.message, /I2/);
  assert.equal(missing.repairs, 0);
  const required = f.requests().findLast((r) => r.stage === "verify")!.requirements;
  assert.deepEqual(
    required.filter((r: { id: string }) => r.id.startsWith("I")).map((r: { id: string }) => r.id),
    ["I0", "I1", "I2"],
  );
  assert.equal(required[1].criterion, "Keep keyboard navigation");
  assert.equal(required[2].criterion, "Preserve search");
  f.setup(worker + review + verification);
  f.cli("retry", "88");
  const [passed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(passed.status, "ready", passed.message);
  assert.match(passed.pull.body, /\*\*I2\*\* · Preserve search/);
  f.update([
    { ...initial, body: "## 验收条件\n- 快捷键可用\n- 保留过滤条件\n## 补充说明\n- 普通示例" },
  ]);
  const [next] = JSON.parse(f.cli("run", "--json"));
  assert.equal(next.status, "ready", next.message);
  assert.deepEqual(
    next.verification.items.map((item: { id: string }) => item.id),
    ["I0", "I1", "I2", "R0", "R1", "R2", "A1", "P1"],
  );
  assert.equal(next.spec.original.body, initial.body);
});

test("a long acceptance list fits the managed PR block and keeps an entry for every ID, full local evidence and human notes", (t) => {
  const body = Array.from(
    { length: 135 },
    (_, idx) => "- [ ] Case " + (idx + 1) + " · " + "specified detail ".repeat(12),
  ).join("\n");
  const f = lab(t, [ticket(107, { body })], { checks: green });
  enableVerify(f);
  f.setup(worker + review);
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  const path = join(f.forge, "pulls", "107.json");
  const preamble = "Human notes\n" + "unchanged ".repeat(220) + "\n";
  const footer = "\nFooter left by maintainer";
  writeFileSync(
    path,
    JSON.stringify({ ...paused.pull, body: preamble + paused.pull.body + footer }),
  );
  f.setup(`if(stage==="verify") reply({
    status:"passed",summary:"Verified",gaps:[],findings:[],risks:[],
    items:request.requirements.map(r=>({id:r.id,status:"passed",method:"command-"+r.id,
      observed:"result-"+r.id,evidence:"evidence-"+r.id+" · "+"sample result ".repeat(90)}))
  });`);
  f.cli("retry", "107");
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  const description = task.pull.body;
  assert.ok(description.length <= 65000);
  assert.ok(description.startsWith(preamble));
  assert.ok(description.endsWith(footer));
  assert.match(description, /ronde show 107/);
  assert.equal(task.verification.items.length, 138);
  for (const item of task.verification.items) {
    assert.ok(description.includes("**" + item.id + "**"));
    assert.ok(description.includes("evidence-" + item.id));
    assert.ok(item.evidence.length > 1000);
  }
});

test("managed PR excerpts remove common credential formats, control characters and accidental mention syntax while keeping local evidence intact", (t) => {
  const confidential = [
    "Basic settings still work.",
    'Response {"api_key": "privateFixture-01 with spaces", "access_token":"privateFixture-02"}',
    "Authorization: Bearer privateFixture-03",
    "PASSWORD='privateFixture-04 trailing phrase'",
    "https://user:privateFixture-05@example.invalid/path",
    "GITHUB_TOKEN=privateFixture-06",
    "glpat-privateFixture-08-example",
    "GITLAB_TOKEN=privateFixture-09",
    "-----BEGIN PRIVATE KEY-----\nprivateFixture-07\n-----END PRIVATE KEY-----",
    "@sampleuser closes #808 ![image](https://example.invalid/x.png) <!-- /ronde -->",
    "\u001b[31mverified\u001b[0m",
  ].join("\n");
  const f = lab(t, [ticket(108)], {
    checks: [{ name: "qa", command: [process.execPath, "-e", "console.log('only-local-log')"] }],
  });
  enableVerify(f);
  f.setup(
    worker +
      review +
      verification.replace('readFileSync("README.md","utf8")', JSON.stringify(confidential)),
  );
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const body = ready.pull.body;
  assert.doesNotMatch(
    body,
    /privateFixture|trailing phrase|only-local-log|@sampleuser|closes #808|!\[image\]|\u001b/,
  );
  assert.match(body, /Basic settings still work/);
  assert.match(body, /verified/);
  assert.match(body, /Closes #108/);
  assert.equal(body.split("<!-- \/ronde -->").length, 2);
  assert.equal(ready.verification.items[0].evidence, confidential);
  assert.equal(ready.checks.items[0].output, "only-local-log");
});

test("GitLab API credentials stay out of agents and repository checks", (t) => {
  const guard =
    'if(process.env.GITLAB_TOKEN||process.env.GLAB_TOKEN||process.env.CI_JOB_TOKEN)throw Error("unexpected forge credential");';
  const checks =
    guard +
    'if(process.env.DEEPSEEK_API_KEY||process.env.OPENCODE_API_KEY||process.env.OPENCODE_GO_API_KEY)throw Error("unexpected model credential");';
  const f = lab(t, [ticket(193)], {
    checks: [{ name: "private", command: [process.execPath, "-e", checks] }],
  });
  enableVerify(f);
  for (const name of [
    "GITLAB_TOKEN",
    "GLAB_TOKEN",
    "CI_JOB_TOKEN",
    "DEEPSEEK_API_KEY",
    "OPENCODE_API_KEY",
    "OPENCODE_GO_API_KEY",
  ])
    f.env[name] = "privateFixture";
  f.setup(guard + worker + review + verification);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
});

test("a lost environment receipt invalidates its consumers while preserving the verified prefix", (t) => {
  const f = lab(t, [ticket(109)]);
  const stage = join(f.root, "prepared");
  const version = join(f.root, "version");
  const inspect =
    'console.log(require("node:fs").readFileSync(' + JSON.stringify(stage) + ',"utf8"))';
  const install =
    'require("node:fs").copyFileSync(' +
    JSON.stringify(version) +
    "," +
    JSON.stringify(stage) +
    ")";
  f.configure({
    checks: [
      ...green,
      { name: "install", kind: "setup", command: [process.execPath, "-e", install] },
      { name: "build", command: [process.execPath, "-e", inspect] },
      { name: "browser", command: [process.execPath, "-e", inspect] },
    ],
  });
  enableVerify(f);
  f.setup(worker + review + verification);
  writeFileSync(version, "environment-1");
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready", first.message);
  assert.equal(first.checks.items[3].output, "environment-1");
  unlinkSync(join(first.checks.items[1].dir, "exit.json"));
  writeFileSync(version, "environment-2");
  const [paused] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.equal(paused.pull.draft, true);
  assert.deepEqual(
    paused.checks.items
      .filter((i: { status: string }) => i.status === "passed")
      .map((i: { name: string }) => i.name),
    ["test"],
  );
  f.cli("retry", "109");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(again.pull.number, first.pull.number);
  assert.equal(again.head, first.head);
  assert.equal(again.repairs, 0);
  assert.equal(again.checks.items[0].dir, first.checks.items[0].dir);
  assert.deepEqual(
    again.checks.items.map((i: { name: string }) => i.name),
    ["test", "install", "build", "browser"],
  );
  for (const i of [2, 3]) {
    assert.equal(again.checks.items[i].output, "environment-2");
    assert.notEqual(again.checks.items[i].dir, first.checks.items[i].dir);
  }
  assert.notEqual(again.review.dir, first.review.dir);
  assert.notEqual(again.verification.dir, first.verification.dir);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("missing evidence for one numbered requirement in a plain acceptance field blocks promotion", (t) => {
  const before = ticket(189, {
    body: "Settings\n**验收标准**：\n1. 保留搜索\n2. 保留最近一次选择\n附注：\n- 以后再加图标",
  });
  const f = lab(t, [before], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      verification.replace(
        "request.requirements.map",
        'request.requirements.filter(r=>r.id!=="I2").map',
      ),
  );
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.equal(blocked.repairs, 0);
  assert.match(blocked.message, /I2/);
  assert.equal(blocked.pull.draft, true);
  f.setup(worker + review + verification);
  f.update([
    {
      ...before,
      body: "Acceptance Criteria:\n- Change the control\nNotes:\n- A future improvement",
    },
  ]);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const items = f.requests().findLast((r) => r.stage === "verify")!.requirements;
  assert.deepEqual(
    items.map((r: { id: string }) => r.id),
    ["I0", "I1", "I2", "R0", "R1", "A1", "P1"],
  );
  assert.equal(items[1].criterion, "保留搜索");
  assert.equal(items[2].criterion, "保留最近一次选择");
  assert.equal(items[4].criterion, "Change the control");
  assert.match(ready.pull.body, /\*\*I2\*\* · 保留最近一次选择/);
  assert.match(ready.pull.body, /\*\*R1\*\* · Change the control/);
  assert.equal(ready.pull.number, blocked.pull.number);
  const first = JSON.parse(f.cli("show", "189", "--version", "1", "--json"));
  assert.deepEqual(first.checklists.original, ["保留搜索", "保留最近一次选择"]);
  assert.equal(first.checklists.revised, undefined);
  assert.equal(requirements(first)[2]?.criterion, "保留最近一次选择");
});

test("a pre-snapshot task brief preserves its historical Issue IDs when replayed", (t) => {
  const f = lab(t, [
    ticket(190, {
      body: "验收标准：\n1. field\n- [ ] keep wording\n## 验收条件##\n- previous item",
    }),
  ]);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  const previous = { ...planned.spec };
  delete previous.checklists;
  const fromIssue = (brief: typeof previous) =>
    requirements(brief)
      .filter(({ id }) => /^I[1-9]/.test(id))
      .map(({ criterion }) => criterion);
  assert.deepEqual(fromIssue(previous), ["keep wording", "previous item"]);
  assert.deepEqual(fromIssue(planned.spec), ["field", "keep wording", "previous item"]);
  assert.deepEqual(fromIssue({ ...planned.spec, checklists: { original: ["preserved item"] } }), [
    "preserved item",
  ]);
});
