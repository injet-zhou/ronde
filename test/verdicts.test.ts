import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { green, worker, review, verification } from "./actors.ts";
import { lab, enableVerify, ticket } from "./fixture.ts";

test("a setup failure or repository-specific environment code pauses only the affected check", (t) => {
  const f = lab(t, [ticket(61)]);
  enableVerify(f);
  f.setup(worker + review + verification);
  const ok = join(f.root, "dependencies");
  const display = join(f.root, "display");
  const cmd = (file: string, code: number) => [
    process.execPath,
    "-e",
    'if(!require("node:fs").existsSync(' +
      JSON.stringify(file) +
      ')){console.error("missing fixture");process.exit(' +
      code +
      ")}",
  ];
  f.configure({
    checks: [
      { name: "install", kind: "setup", command: cmd(ok, 1) },
      { name: "browser", incompleteExitCodes: [78], command: cmd(display, 78) },
    ],
  });
  const [setup] = JSON.parse(f.cli("run", "--json"));
  assert.equal(setup.status, "incomplete", setup.message);
  assert.equal(setup.repairs, 0);
  assert.match(setup.message, /install/);
  writeFileSync(ok, "");
  f.cli("retry", "61");
  const [browser] = JSON.parse(f.cli("run", "--json"));
  assert.equal(browser.status, "incomplete", browser.message);
  assert.equal(browser.repairs, 0);
  assert.match(browser.message, /browser/);
  writeFileSync(display, "");
  f.cli("retry", "61");
  const [done] = JSON.parse(f.cli("run", "--json"));
  assert.equal(done.status, "ready", done.message);
  assert.equal(done.repairs, 0);
  assert.equal(done.checks.items[0].dir, browser.checks.items[0].dir);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("an incomplete report with tentative findings does not count as a confirmed defect", (t) => {
  const f = lab(t, [ticket(62)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      `
   if(stage==="verify")reply({status:"incomplete",summary:"no browser",risks:[],gaps:["missing browser"],items:[],
     findings:[{steps:"Start browser",expected:"loaded",actual:"missing browser"}]});
 `,
  );
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.equal(paused.repairs, 0);
  assert.equal(paused.pull.draft, true);
  assert.match(paused.message, /missing browser/);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
  f.setup(worker + review + verification);
  f.cli("retry", "62");
  const [done] = JSON.parse(f.cli("run", "--json"));
  assert.equal(done.status, "ready", done.message);
  assert.equal(done.checks.items[0].dir, paused.checks.items[0].dir);
});

test("a passed review that lists a defect requires clarification without a speculative repair", (t) => {
  const f = lab(t, [ticket(63)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review.replace("findings:[]", 'findings:[{steps:"read",expected:"new",actual:"old"}]') +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.equal(task.repairs, 0);
  assert.equal(task.review.status, "incomplete");
  assert.match(task.message, /矛盾/);
  assert.equal(task.pull.draft, true);
});

const defect = `
  if(stage==="verify"){
    const items=request.requirements.map(({id})=>({
      id,status:id==="A1"?"failed":"passed",method:"cat README.md",observed:"missing delimiter",evidence:readFileSync("README.md","utf8")
    }));
    reply({status:"failed",summary:"Unexpected delimiter",risks:[],gaps:[],items,
     findings:[{steps:"Read item",expected:"end with period",actual:"missing trailing period"}]});
  }
`;

test("acceptance failure returns reproducible findings twice on the same PR and then requires a human", (t) => {
  const f = lab(t, [ticket(64)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + defect);
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "manual", blocked.message);
  assert.equal(blocked.pull.draft, true);
  assert.equal(blocked.verification.status, "failed");
  assert.equal(blocked.repairs, 2);
  assert.match(blocked.message, /missing trailing period/);
  const repairs = f.requests().filter((r) => r.stage === "implement" && r.feedback);
  assert.deepEqual(
    repairs.map((r) => r.repair),
    [1, 2],
  );
  for (const repair of repairs) {
    assert.equal(repair.feedback.stage, "verify");
    assert.equal(repair.attemptLedger.length, repair.repair);
    const last = repair.attemptLedger.at(-1);
    assert.equal(last.stage, "verify");
    assert.match(last.errorExcerpt, /Read item.*missing trailing period/);
    assert.match(last.diffStat, /README\.md/);
    assert.deepEqual(repair.feedback.findings, [
      { steps: "Read item", expected: "end with period", actual: "missing trailing period" },
    ]);
  }
  assert.equal(
    new Set(
      f
        .requests()
        .filter((r) => r.stage === "verify")
        .map((r) => r.head),
    ).size,
    3,
  );
  f.cli("run");
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 3);
  f.setup(worker + review + verification);
  assert.match(f.invoke("retry", "64", "--add-minutes", "3").stderr, /未检测到新的修复提交/);
  f.git("-C", blocked.worktree, "commit", "--allow-empty", "-qm", "empty");
  assert.match(f.invoke("retry", "64").stderr, /文件内容未变化/);
  writeFileSync(join(blocked.worktree, "README.md"), "initial\nitem 64.\n");
  assert.match(f.invoke("retry", "64").stderr, /未提交的修改/);
  const untouched = JSON.parse(f.cli("show", "64", "--json"));
  assert.equal(untouched.revision, blocked.revision);
  assert.equal(untouched.trial, undefined);
  f.git("-C", blocked.worktree, "commit", "-qam", "manual correction");
  f.cli("retry", "64");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.repairs, 2);
  assert.equal(ready.pull.number, blocked.pull.number);
  assert.notEqual(ready.verification.head, blocked.verification.head);
  assert.equal(ready.feedback, undefined);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 3);
});

test("failed acceptance with unsubstantiated, contradictory or missing items pauses without spending a repair", (t) => {
  const f = lab(t, [ticket(65), ticket(66), ticket(67), ticket(68)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review +
      defect.replace(
        "reply({status",
        `
    if(issue.number===65) items.forEach(i=>i.status="passed");
    if(issue.number===66) items.pop();
    if(issue.number===67) items[0].status="incomplete";
    if(issue.number===68) items.push(items[1]);
    reply({status`,
      ),
  );
  const tasks = JSON.parse(f.cli("run", "--json"));
  assert.equal(tasks.length, 4);
  for (const task of tasks) {
    assert.equal(task.status, "incomplete", task.message);
    assert.equal(task.verification.status, "incomplete");
    assert.equal(task.repairs, 0);
    assert.equal(task.pull.draft, true);
    assert.match(task.message, /验收/);
  }
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 4);
});

test("a zero exit with a dirty checkout cannot be cached as a pass on retry", (t) => {
  const f = lab(t, [ticket(69)]);
  enableVerify(f);
  const marker = join(f.root, "check.marker");
  const program = `
    const fs = require("node:fs");
    const marker=${JSON.stringify(marker)};
    if(!fs.existsSync(marker)){
      fs.writeFileSync(marker,"attempt");
      fs.writeFileSync("README.md","check ran against generated file");
      console.log("invalid result");
    } else {
      fs.appendFileSync(marker,"/retry");
      console.log(fs.readFileSync("README.md","utf8").trim());
    }`;
  f.configure({ checks: [...green, { name: "real", command: [process.execPath, "-e", program] }] });
  f.setup(worker + review + verification);
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.equal(paused.phase, "check");
  assert.equal(paused.pull, undefined);
  assert.equal(paused.repairs, 0);
  assert.match(paused.message, /未提交/);
  writeFileSync(join(paused.worktree, "README.md"), "initial\nitem 69\n");
  f.cli("retry", "69");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.checks.items[1].output, "initial\nitem 69");
  assert.equal(ready.checks.items[0].dir, paused.checks.items[0].dir);
  assert.notEqual(ready.checks.items[1].dir, paused.checks.items[1].dir);
  assert.equal(paused.checks.items[1].status, "incomplete");
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("a successful dependency install alone cannot replace a repository check", (t) => {
  const setup = { name: "install", kind: "setup", command: [process.execPath, "-e", "void 0"] };
  const f = lab(t, [ticket(108)], { checks: [setup] });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.match(blocked.message, /setup.*必需检查/);
  assert.equal(blocked.repairs, 0);
  assert.equal(blocked.pull, undefined);
  assert.equal(blocked.phase, "check");
  assert.equal(blocked.checks.status, "incomplete");
  assert.equal(blocked.checks.items[0].status, "passed");
  const doctor = f.invoke("doctor", "--json");
  assert.equal(doctor.status, 1);
  const report = JSON.parse(doctor.stdout);
  assert.ok(
    report.results.some(
      (r: { name: string; ok: boolean; message: string }) =>
        r.name === "checks" && !r.ok && /setup.*必需检查/.test(r.message),
    ),
  );
  f.configure({ checks: [setup, ...green] });
  assert.equal(JSON.parse(f.cli("doctor", "--json")).ok, true);
  f.cli("retry", "108");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.repairs, 0);
  assert.deepEqual(
    ready.checks.items.map((i: { name: string }) => i.name),
    ["install", "test"],
  );
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});
