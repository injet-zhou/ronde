import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { green, worker, review, verification, visual } from "./actors.ts";
import { controlledRun, enableVerify, lab, ticket } from "./fixture.ts";

test("a clear issue gets a versioned brief in its own worktree without refinement or inferred blockers", (t) => {
  const issue = ticket(7);
  const f = lab(t, [issue]);
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.phase, "implement", task.message);
  assert.equal(task.version, 1);
  assert.equal(task.spec.original.body, issue.body);
  assert.equal(task.spec.goal, issue.title);
  assert.deepEqual(task.spec.dependencies, []);
  assert.deepEqual(task.spec.suggestedDependencies, [909]);
  assert.equal(readFileSync(join(task.worktree, "README.md"), "utf8"), "initial\n");
  assert.equal(f.git("-C", task.worktree, "branch", "--show-current"), "ronde/issue-7");
  f.cli("run", "--plan");
  assert.deepEqual(
    f.requests().map((r) => [r.stage, r.cwd]),
    [["assess", task.worktree]],
  );
  assert.equal(task.tokens, 17);
});

test("an ambiguous visual issue asks for a choice using two samples of the same page before edits", (t) => {
  const f = lab(t, [ticket(8)]);
  f.setup(visual);
  const [a] = JSON.parse(f.cli("run", "--json"));
  assert.equal(a.status, "decision", a.message);
  assert.equal(a.spec.design.page, "/settings");
  const html = readFileSync(a.preview, "utf8");
  assert.match(html, /暖色/);
  assert.match(html, /冷色/);
  assert.equal(html.match(/data:image\/svg\+xml;base64/g)?.length, 2);
  f.cli("run");
  assert.deepEqual(
    f.requests().map((r) => r.skill?.name ?? r.stage),
    ["assess", "reframe", "sharpen"],
  );
  const [, reframe, sharpen] = f.requests();
  for (const request of [reframe!, sharpen!]) {
    assert.equal(request.skill.path, "bundled/" + request.stage);
    assert.ok(request.skill.content.trim());
  }
  assert.deepEqual(reframe!.outputSchema.required, ["page", "problem", "observations"]);
  assert.deepEqual(sharpen!.problem, a.spec.problem);
  assert.deepEqual(sharpen!.outputSchema.required, [
    "draft",
    "currentPath",
    "proposal",
    "comparison",
    "page",
    "directions",
  ]);
  assert.match(sharpen!.instructions, /static SVG/);
  assert.notEqual(f.invoke("choose", "8", "3").status, 0);
  f.cli("choose", "8", "2");
  const [b] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(b.status, "queued");
  assert.equal(b.spec.choice.label, "冷色");
  assert.equal(b.version, 2);
  assert.equal(b.phase, "implement");
  assert.equal(f.git("-C", a.worktree, "status", "--porcelain"), "");
});

test("a clear goal with an open implementation sharpens once and versions the material decision", (t) => {
  const f = lab(t, [ticket(3)]);
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false});
    if(stage==="sharpen")reply({
      draft:{...draft,questions:["Should admins keep advanced controls?"]},
      currentPath:"5 steps",proposal:"3 steps",comparison:"compare step count",page:"/wizard",directions:[]
    });
  `);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "decision", task.message);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "sharpen"],
  );
  f.cli("answer", "3", "Keep all admin controls");
  const [resolved] = JSON.parse(f.cli("status", "--json"));
  assert.equal(resolved.version, 2);
  assert.equal(resolved.spec.answers[0].answer, "Keep all admin controls");
  assert.equal(resolved.status, "queued");
  const first = JSON.parse(f.cli("show", "3", "--version", "1", "--json"));
  assert.equal(first.questions[0], "Should admins keep advanced controls?");
  assert.equal(first.answers.length, 0);
  assert.equal(first.design.proposal, "3 steps");
});

test("sharpen without a visual choice allows an empty page", (t) => {
  const f = lab(t, [ticket(4)]);
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false});
    if(stage==="sharpen")reply({
      draft,currentPath:"5 steps",proposal:"3 steps",comparison:"compare step count",page:"",directions:[]
    });
  `);
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.status, "queued", task.message);
  assert.equal(task.phase, "implement");
  assert.equal(task.spec.design.page, "");
});

test("malformed Agent output reports its evidence path and leaves unrelated issues running", (t) => {
  const f = lab(t, [ticket(14), ticket(15)]);
  f.setup(`if(issue.number===14){console.log("unstructured");process.exit(0);}`);
  const [bad, good] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(bad.status, "incomplete");
  assert.equal(bad.repairs, 0);
  assert.match(bad.message, /stdout.log/);
  assert.equal(bad.unknownUsage, 1);
  assert.equal(good.phase, "implement");
  assert.equal(good.version, 1);
});

test("sharpen cannot silently discard a material question raised by the initial assessment", (t) => {
  const f = lab(t, [ticket(28)]);
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:["Which role?"]}});
    if(stage==="sharpen")reply({draft,currentPath:"5 steps",proposal:"3 steps",comparison:"count",page:"/wizard",directions:[]});
  `);
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.status, "decision", task.message);
  assert.deepEqual(task.spec.questions, ["Which role?"]);
});

test("sharpen rephrases three decisions by ID and records one answer for each, even out of order", (t) => {
  const f = lab(t, [ticket(17)], { checks: green });
  enableVerify(f);
  const original = ["Which team?", "Where after saving?", "Where after cancelling?"];
  const refined = [
    "Which team can edit?",
    "Which page opens after saving?",
    "Which page opens after cancelling?",
  ];
  f.setup(
    `
    if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:${JSON.stringify(original)}}});
    if(stage==="sharpen"){
      const questions=request.existingQuestions.map(({id},i)=>({id,text:${JSON.stringify(refined)}[i]})).reverse();
      reply({draft:{...draft,questions},currentPath:"editor",proposal:"save",comparison:"count",page:"/editor",directions:[]});
    }
  ` +
      worker +
      review +
      verification,
  );
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.status, "decision", planned.message);
  assert.deepEqual(planned.spec.questions, refined);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "sharpen"],
  );
  const sharpen = f.requests()[1]!;
  assert.deepEqual(
    sharpen.existingQuestions,
    original.map((text, i) => ({ id: "Q" + (i + 1), text, answered: false })),
  );
  assert.match(sharpen.instructions, /reuse its exact id/);
  f.cli("answer", "17", "Dashboard", "--question", "3", "--version", "1");
  f.cli("answer", "17", "Owners", "Report", "--version", "2");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.deepEqual(ready.spec.questions, []);
  assert.deepEqual(
    ready.spec.questionCatalog,
    refined.map((text, i) => ({
      id: "Q" + (i + 1),
      text,
      aliases: [original[i]],
      answerIndex: [1, 2, 0][i],
    })),
  );
  assert.deepEqual(
    f
      .requests()
      .findLast((r) => r.stage === "verify" && r.head === ready.head)!
      .requirements.filter((r: { id: string }) => r.id.startsWith("D"))
      .map((r: { criterion: string }) => r.criterion),
    [refined[2] + "\nDashboard", refined[0] + "\nOwners", refined[1] + "\nReport"],
  );
  assert.deepEqual(JSON.parse(f.cli("show", "17", "--version", "1", "--json")).questions, refined);
  f.cli("audit", "17");
});

test("replanning preserves answers and omitted questions, and gives a similar new decision a fresh ID", (t) => {
  const f = lab(t, [ticket(18)]);
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:["Save path?","Cancel path?"]}});
    if(stage==="sharpen")reply({draft:{...draft,questions:[{id:"Q1",text:"Where after saving?"}]},
      currentPath:"editor",proposal:"save",comparison:"count",page:"/editor",directions:[]});
  `);
  f.cli("run", "--plan");
  f.cli("answer", "18", "Dashboard", "--question", "1", "--version", "1");
  f.cli("depend", "18", "909", "--version", "2");
  f.cli("depend", "18", "909", "--remove", "--version", "2");
  f.setup(`
    if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:[
      {id:"Q1",text:"After saving, which route?"},{id:null,text:"Save path?"},{id:null,text:"Where after saving a copy?"}
    ]}});
    if(stage==="sharpen")reply({draft:{...draft,questions:[{id:"Q3",text:"Where after saving a duplicate?"}]},
      currentPath:"editor",proposal:"save",comparison:"count",page:"/editor",directions:[]});
  `);
  const [next] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(next.status, "decision", next.message);
  assert.deepEqual(next.spec.questions, ["Cancel path?", "Where after saving a duplicate?"]);
  assert.deepEqual(next.spec.answers, [
    { questions: ["Where after saving?"], answer: "Dashboard" },
  ]);
  const prior = [
    { id: "Q1", text: "Where after saving?", answered: true },
    { id: "Q2", text: "Cancel path?", answered: false },
  ];
  assert.deepEqual(f.requests()[2]!.existingQuestions, prior);
  assert.deepEqual(f.requests()[3]!.existingQuestions, [
    ...prior,
    { id: "Q3", text: "Where after saving a copy?", answered: false },
  ]);
});

for (const [name, questions] of Object.entries({
  unknown: [{ id: "Q9", text: "New role?" }],
  repeated: [
    { id: "Q1", text: "Role A?" },
    { id: "Q1", text: "Role B?" },
  ],
  conflicting: [{ id: "Q1", text: "Tab?" }],
})) {
  test("sharpen refuses " + name + " question IDs before creating a brief", (t) => {
    const f = lab(t, [ticket(19)]);
    f.setup(`
      if(stage==="assess")reply({...assessment,changeClear:false,draft:{...draft,questions:["Role?","Tab?"]}});
      if(stage==="sharpen")reply({draft:{...draft,questions:${JSON.stringify(questions)}},
        currentPath:"editor",proposal:"save",comparison:"count",page:"/editor",directions:[]});
    `);
    const [paused] = JSON.parse(f.cli("run", "--plan", "--json"));
    assert.equal(paused.status, "incomplete", paused.message);
    assert.match(paused.message, /格式异常|确认问题编号/);
    assert.equal(paused.version, 0);
    assert.equal(paused.spec, undefined);
  });
}

test("planning cannot rely on a fabricated repository path", (t) => {
  const f = lab(t, [ticket(31)]);
  f.setup(
    `if(stage==="assess")reply({...assessment,sources:["not-present-in-this-checkout.ts"]});`,
  );
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.status, "incomplete");
  assert.match(task.message, /not-present/);
  assert.equal(task.version, 0);
});

test("a decision copied from an older snapshot cannot silently answer a different version", (t) => {
  const f = lab(t, [ticket(91)]);
  f.setup(
    visual.replace(
      "draft,currentPath",
      "draft:{...draft,questions:['Which default?']},currentPath",
    ),
  );
  const [first] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(first.status, "decision", first.message);
  const old = readFileSync(first.preview, "utf8");
  assert.match(old, /ronde choose 91 1 --version 1/);
  f.update([ticket(91, { body: "new direction" })]);
  const [revised] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(revised.version, 2);
  const stale = f.invoke("choose", "91", "1", "--version", "1");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /版本/);
  f.cli("choose", "91", "2", "--version", "2");
  const answer = f.invoke("answer", "91", "yesterday", "--version", "2");
  assert.equal(answer.status, 1);
  assert.match(answer.stderr, /版本/);
  f.cli("answer", "91", "today", "--version", "3");
  const done = JSON.parse(f.cli("show", "91", "--json"));
  assert.equal(done.spec.answers[0].answer, "today");
  assert.equal(done.spec.choice.index, 2);
  assert.equal(done.version, 4);
});

test("a declined direction set is revised on the same page without discarding answers or starting a worker", (t) => {
  const f = lab(t, [ticket(92)], { checks: green });
  enableVerify(f);
  const withQuestion = visual.replace(
    'if(stage==="assess")',
    'draft.questions=["Preserve the keyboard layout?"];if(stage==="assess")',
  );
  f.setup(withQuestion + worker + review + verification);
  const [original] = JSON.parse(f.cli("run", "--json"));
  assert.equal(original.status, "decision", original.message);
  f.cli("answer", "92", "Keep shortcuts", "--version", "1", "--add-minutes", ".75");
  const reason = "Lower the saturation";
  assert.notEqual(f.invoke("revise", "92", reason, "--version", "1").status, 0);
  f.cli("revise", "92", reason, "--version", "2", "--add-minutes", ".25");
  assert.notEqual(f.invoke("choose", "92", "1", "--version", "2").status, 0);
  f.setup(
    withQuestion.replace("tomato", "mistyrose").replace("navy", "lightslategray") +
      worker +
      review +
      verification,
  );
  const [newer] = JSON.parse(f.cli("run", "--json"));
  assert.equal(newer.status, "decision", newer.message);
  assert.equal(newer.version, 3);
  assert.equal(newer.trial.humanMinutes, 1);
  assert.notEqual(newer.preview, original.preview);
  assert.match(readFileSync(original.preview, "utf8"), /ronde choose 92 1 --version 1/);
  assert.deepEqual(newer.spec.questions, []);
  assert.deepEqual(
    newer.spec.answers.map((a: { answer: string }) => a.answer),
    ["Keep shortcuts", reason],
  );
  const requests = f.requests();
  assert.deepEqual(
    requests.map((r) => r.stage),
    ["assess", "reframe", "sharpen", "sharpen"],
  );
  const revision = requests.at(-1)!.revision;
  assert.equal(revision.reason, reason);
  assert.equal(revision.previous.answers[0].answer, "Keep shortcuts");
  assert.match(revision.previous.design.directions[0].svg, /tomato/);
  assert.equal(f.git("-C", newer.worktree, "status", "--porcelain"), "");
  f.cli("choose", "92", "2", "--version", "3");
  assert.notEqual(f.invoke("revise", "92", "declined").status, 0);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.version, 4);
  assert.match(ready.pull.body, /Lower the saturation/);
  assert.deepEqual(
    ready.verification.items.map((i: { id: string }) => i.id),
    ["I0", "A1", "P1", "D1", "D2", "V1"],
  );
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("the same rejected samples cannot silently become the new plan, and a retry preserves feedback", (t) => {
  const f = lab(t, [ticket(93)]);
  f.setup(visual);
  f.cli("run", "--plan");
  f.cli("revise", "93", "Show less contrast");
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.match(paused.message, /新.*样例/);
  assert.equal(paused.version, 1);
  assert.equal(paused.phase, "sharpen");
  f.setup(visual.replace("navy", "steelblue"));
  f.cli("retry", "93", "--add-minutes", "2");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "decision", again.message);
  assert.equal(again.version, 2);
  assert.equal(again.trial.humanMinutes, 2);
  assert.equal(again.spec.answers[0].answer, "Show less contrast");
  assert.equal(f.requests().at(-1)!.revision.reason, "Show less contrast");
});

test("static visual choices must be distinguishable and must not embed active or external content", (t) => {
  const f = lab(t, [ticket(94), ticket(95), ticket(96), ticket(97)]);
  f.setup(
    visual
      .replace('label:"冷色"', 'label:issue.number===94?"暖色":"冷色"')
      .replace(
        `svg:'<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="navy"/></svg>'`,
        `svg:issue.number===95?'<svg><rect/></svg>':issue.number===96?'<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://example.invalid";</style></svg>':'<svg xmlns="http://www.w3.org/2000/svg" onclick="bad()"><rect/></svg>'`,
      ),
  );
  const rows = JSON.parse(f.cli("run", "--json"));
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.status, "incomplete", row.message);
    assert.equal(row.phase, "sharpen");
    assert.equal(row.preview, undefined);
  }
});

test("each open assumption needs its own answer, with partial decisions tied to the current brief", (t) => {
  const f = lab(t, [ticket(98)], { checks: green });
  enableVerify(f);
  f.setup(
    `
    if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which role?","Default tab?","On mobile?"]}});
  ` +
      worker +
      review +
      verification,
  );
  const [pending] = JSON.parse(f.cli("run", "--json"));
  assert.equal(pending.status, "decision");
  const short = f.invoke("answer", "98", "Owner", "--version", "1");
  assert.equal(short.status, 1, "an incomplete answer must not clear other assumptions");
  assert.match(short.stderr, /3.*--question/);
  assert.notEqual(f.invoke("answer", "98", "X", "--question", "4").status, 0);
  assert.notEqual(f.invoke("answer", "98", "X", "--question", "0").status, 0);
  assert.notEqual(
    f.invoke("answer", "98", "Owner", "Notifications", " ", "--version", "1").status,
    0,
  );
  assert.notEqual(f.invoke("answer", "98", "Y", "Z", "--question", "1").status, 0);
  const show = f.cli("show", "98");
  assert.match(show, /2[.)] Default tab/);
  assert.match(show, /--question/);
  f.cli("answer", "98", "Notifications", "--question", "2", "--version", "1");
  const [partial] = JSON.parse(f.cli("run", "--json"));
  assert.equal(partial.status, "decision");
  assert.equal(partial.version, 2);
  assert.deepEqual(partial.spec.questions, ["Which role?", "On mobile?"]);
  assert.deepEqual(partial.spec.answers, [
    { questions: ["Default tab?"], answer: "Notifications" },
  ]);
  assert.equal(f.requests().length, 1);
  assert.notEqual(f.invoke("answer", "98", "Root", "--question", "2", "--version", "1").status, 0);
  f.cli("answer", "98", "--version", "2", "--", "Owner", "--compact");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.version, 3);
  assert.deepEqual(ready.spec.questions, []);
  assert.deepEqual(ready.spec.answers.slice(1), [
    { questions: ["Which role?"], answer: "Owner" },
    { questions: ["On mobile?"], answer: "--compact" },
  ]);
  assert.deepEqual(
    ready.verification.items.map((i: { id: string }) => i.id),
    ["I0", "A1", "P1", "D1", "D2", "D3"],
  );
  assert.match(ready.pull.body, /Notifications/);
  assert.match(ready.pull.body, /--compact/);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
  assert.equal(JSON.parse(f.cli("show", "98", "--version", "1", "--json")).questions.length, 3);
});

test("briefs cite actual versioned files and lines at the planning commit", (t) => {
  const f = lab(
    t,
    [151, 152, 153, 154, 155, 156, 157].map((n) => ticket(n)),
  );
  writeFileSync(join(f.repo, ".gitignore"), "cache.generated\n");
  writeFileSync(join(f.repo, "路径 with space.md"), "one\ntwo\nthree");
  f.git("add", ".");
  f.git("commit", "-qm", "source fixture");
  f.git("push", "-q", "origin", "main");
  const sha = f.git("rev-parse", "HEAD");
  f.setup(`
    if (stage==="assess") {
      const refs={
        151:["README.md:1:2","./路径 with space.md#L2-L3"],
        152:["README.md:999"],
        153:["README.md:0"],
        154:["."],
        155:[".git"],
        156:["cache.generated"],
        157:["路径 with space.md#L3-L2"]
      };
      if(issue.number===156)writeFileSync("cache.generated","private runtime output");
      reply({...assessment,sources:refs[issue.number]});
    }
  `);
  const [ok, ...invalid] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(ok.status, "queued", ok.message);
  assert.equal(ok.spec.sourceHead, sha);
  assert.deepEqual(ok.spec.sources, ["README.md:1:2", "./路径 with space.md#L2-L3"]);
  assert.match(f.cli("show", "151", "--version", "1"), new RegExp(sha));
  for (const row of invalid) {
    assert.equal(row.status, "incomplete", "#" + row.issue.number + " " + row.message);
    assert.match(row.message, /引用/);
    assert.equal(row.version, 0);
    assert.equal(row.repairs, 0);
  }
});

test("a change of baseline before the first brief refreshes an interrupted assessment", (t) => {
  const f = lab(t, [ticket(158)]);
  f.setup(
    `if(stage==="assess"){process.kill(Number(process.env.TEST_CLI_OWNER),"SIGTERM");reply({...assessment,changeClear:false})}`,
  );
  assert.equal(controlledRun(f, "--plan").status, 0);
  assert.equal(JSON.parse(f.cli("show", "158", "--json")).phase, "sharpen");
  f.git("mv", "README.md", "GUIDE.md");
  f.git("commit", "-qm", "rename relevant source");
  f.git("push", "-q", "origin", "main");
  f.setup('if(stage==="assess")reply({...assessment,sources:["GUIDE.md"]});');
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.status, "queued", task.message);
  assert.equal(task.version, 1);
  assert.equal(task.phase, "implement");
  assert.equal(task.spec.sourceHead, f.git("rev-parse", "main"));
  assert.deepEqual(task.spec.sources, ["GUIDE.md"]);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "assess"],
  );
});

test("a dependency-only replan keeps answers and verifies them together with new decisions", (t) => {
  const issue = ticket(167);
  const f = lab(t, [issue], { checks: green });
  enableVerify(f);
  f.setup(`
 if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which role?"]}});
 `);
  f.cli("run", "--plan");
  f.cli("answer", "167", "Project owner", "--version", "1");
  f.cli("depend", "167", "909", "--version", "2");
  assert.equal(JSON.parse(f.cli("show", "167", "--json")).status, "waiting");
  f.cli("depend", "167", "909", "--remove", "--version", "2");
  f.setup(
    `
 if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which role?","Which tab?"]}});
 ` +
      worker +
      review +
      verification,
  );
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "decision", again.message);
  assert.deepEqual(again.spec.questions, ["Which tab?"]);
  assert.deepEqual(again.spec.answers, [{ questions: ["Which role?"], answer: "Project owner" }]);
  assert.deepEqual(f.requests().at(-1)?.previousDecisions.answers, again.spec.answers);
  f.cli("answer", "167", "Overview", "--version", "3");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.deepEqual(
    ready.spec.answers.map((a: { answer: string }) => a.answer),
    ["Project owner", "Overview"],
  );
  const acceptance = f.requests().findLast((r) => r.stage === "verify")!;
  assert.equal(acceptance.stage, "verify");
  assert.deepEqual(
    acceptance.requirements
      .filter((r: { id: string }) => r.id.startsWith("D"))
      .map((r: { criterion: string }) => r.criterion),
    ["Which role?\nProject owner", "Which tab?\nOverview"],
  );
});

test("a dependency-only replan preserves the selected page by content and reopens a changed sample", (t) => {
  const f = lab(t, [ticket(168)]);
  f.setup(visual);
  f.cli("run", "--plan");
  f.cli("choose", "168", "2", "--version", "1");
  const replan = (version: string, script: string) => {
    f.cli("depend", "168", "900", "--version", version);
    f.cli("depend", "168", "900", "--remove", "--version", version);
    f.setup(script);
    return JSON.parse(f.cli("run", "--plan", "--json"))[0];
  };
  const reordered = visual.replace(/\]\}\);\s*$/, "].reverse()});");
  const same = replan("2", reordered);
  assert.equal(same.status, "queued", same.message);
  assert.deepEqual(same.spec.choice, { index: 1, label: "冷色" });
  for (const entry of f.requests().slice(3))
    assert.match(entry.previousDecisions.selected.svg, /navy/);
  const changed = replan("3", reordered.replace("navy", "indigo"));
  assert.equal(changed.status, "decision", changed.message);
  assert.equal(changed.spec.choice, undefined);
  assert.notEqual(f.invoke("choose", "168", "1", "--version", "3").status, 0);
  assert.match(readFileSync(changed.preview, "utf8"), /ronde choose 168 1 --version 4/);
});

test("material Issue edits do not answer a new planning question from an older version", (t) => {
  const f = lab(t, [ticket(169, { body: "Desktop" })]);
  f.setup('if(stage==="assess")reply({...assessment,draft:{...draft,questions:["Which tab?"]}});');
  f.cli("run", "--plan");
  f.cli("answer", "169", "Home", "--version", "1");
  f.update([ticket(169, { body: "Mobile only" })]);
  const [revised] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(revised.status, "decision", revised.message);
  assert.deepEqual(revised.spec.answers, []);
  assert.deepEqual(revised.spec.questions, ["Which tab?"]);
  assert.equal(
    JSON.parse(f.cli("show", "169", "--version", "2", "--json")).answers[0].answer,
    "Home",
  );
});

test("an unresolved visual revision survives dependency changes and is anchored to the fresh checkout", (t) => {
  const f = lab(t, [ticket(170)]);
  f.setup(visual);
  f.cli("run", "--plan");
  f.cli("revise", "170", "Try softer blues", "--version", "1");
  f.cli("depend", "170", "909");
  writeFileSync(join(f.repo, "new-base.txt"), "base update\n");
  f.git("add", "new-base.txt");
  f.git("commit", "-qm", "new base");
  f.git("push", "-q", "origin", "main");
  f.cli("depend", "170", "909", "--remove");
  f.setup(
    visual
      .replace("goalClear:false,changeClear:false", "goalClear:true,changeClear:true")
      .replace("navy", "lightblue"),
  );
  const [newer] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(newer.status, "decision", newer.message);
  assert.equal(newer.spec.answers.at(-1)?.answer, "Try softer blues");
  assert.equal(newer.spec.sourceHead, f.git("rev-parse", "HEAD"));
  assert.match(newer.spec.design.directions[1].svg, /lightblue/);
  assert.equal(f.requests().at(-1)?.revision.reason, "Try softer blues");
  assert.equal(newer.spec.choice, undefined);
});

test("a visual choice must use parseable static samples with matching viewports before a worker can start", (t) => {
  const svg = (content: string, viewport = "0 0 180 64") =>
    `<svg viewBox="${viewport}" xmlns="http://www.w3.org/2000/svg">${content}</svg>`;
  const base = svg('<rect width="180" height="64" fill="#222"/>');
  const square = '<rect width="64" height="64" fill="#fff"/>';
  const invalid = [
    svg('<g><rect width="64" height="64"></g>'),
    svg(square, "0 0 64 64"),
    svg(square, "0 0 -180 64"),
    svg(
      '<!-- different XML syntax, same image --><rect fill="#222" height="64" width="180"></rect>',
    ),
    svg('<rect x="1" width="64" height="64" fill="ur&#108;(../paint.svg)"/>'),
    svg('<s:script xmlns:s="http://www.w3.org/2000/svg">irrelevant</s:script>' + square),
    svg("<style>rect{animation: fade 1s linear;}</style>" + square),
    svg("<title>Only a title</title>"),
    svg('<text x="1" y="18">A & B</text>'),
  ];
  const good = svg(
    '<defs><linearGradient id="a"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient></defs><rect width="64" height="64" fill="url(#a)"/><text x="1" y="18">A &amp; B</text>',
    "0,0,180,64",
  );
  const options = [...invalid, good];
  const f = lab(
    t,
    options.map((_, i) => ticket(i + 181)),
  );
  const activity = visual
    .replace(/svg:'<svg [^']+?tomato[^']+?'/, "svg:" + JSON.stringify(base))
    .replace(
      /svg:'<svg [^']+?navy[^']+?'/,
      "svg:" + JSON.stringify(options) + "[issue.number-181]",
    );
  f.setup(activity);
  const tasks = JSON.parse(f.cli("run", "--json"));
  assert.equal(tasks.length, options.length);
  assert.equal(tasks.at(-1).status, "decision", tasks.at(-1).message);
  for (const row of tasks.slice(0, -1)) {
    assert.equal(row.status, "incomplete", "#" + row.issue.number + " " + row.message);
    assert.equal(row.phase, "sharpen");
    assert.match(row.message, /样例|方向/);
    assert.equal(row.preview, undefined);
    assert.equal(row.repairs, 0);
  }
  assert.ok(f.requests().every((r) => r.stage !== "implement"));
});

test("a visual decision requires usable canvas dimensions and more than new image captions", (t) => {
  const drawing = (label: string, fill: string, canvas = "", box = "0 0 120 60") =>
    '<svg xmlns="http://www.w3.org/2000/svg" aria-label="' +
    label +
    '" viewBox="' +
    box +
    '" ' +
    canvas +
    "><title>" +
    label +
    "</title><desc>Concept " +
    label +
    '</desc><rect width="120" height="60" fill="' +
    fill +
    '"/></svg>';
  const pair = (canvas: string) => [
    drawing("Day", "red", canvas),
    drawing("Night", "navy", canvas),
  ];
  const options = [
    [drawing("Day", "red"), drawing("Cloud", "red")],
    [drawing("Day", "red"), drawing("Day", "red", "", "0,0,120.00,60")],
    pair('width="0"'),
    pair('height="-1px"'),
    pair('width="0.0%"'),
    pair('height="1e380"'),
    pair('width="100%" height="72px"'),
  ];
  const f = lab(
    t,
    options.map((_, i) => ticket(i + 211)),
  );
  f.setup(
    "const pairs=" +
      JSON.stringify(options) +
      "[issue.number-211];\n" +
      visual
        .replace(/svg:'<svg [^']+?tomato[^']+?'/, "svg:pairs[0]")
        .replace(/svg:'<svg [^']+?navy[^']+?'/, "svg:pairs[1]"),
  );
  const tasks = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(tasks.length, options.length);
  assert.equal(tasks.at(-1).status, "decision", tasks.at(-1).message);
  for (const row of tasks.slice(0, -1)) {
    assert.equal(row.status, "incomplete", "#" + row.issue.number + " " + row.message);
    assert.equal(row.phase, "sharpen");
    assert.match(row.message, /样例/);
    assert.equal(row.preview, undefined);
  }
});
