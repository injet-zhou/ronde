import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { enableVerify, entrypoint, lab, ticket } from "./fixture.ts";
import { fakeApi, ghFlow } from "./github-fixture.ts";
import { green, maintenance, review, verification, worker } from "./actors.ts";

test("new intake policy between planning and implementation stops the rest of a long queue before dispatch", (t) => {
  const f = lab(t, [ticket(23), ticket(24)], { maxWorkers: 1, checks: green });
  enableVerify(f);
  const next = { ...f.readConfig(), label: "ready-next" };
  f.setup(
    `if(stage==="assess"&&issue.number===23)writeFileSync(${JSON.stringify(f.config)},${JSON.stringify(JSON.stringify(next))});` +
      worker +
      review +
      verification,
  );
  const exited = f.invoke("run", "--json", "--report");
  assert.equal(exited.status, 1);
  assert.match(JSON.parse(exited.stderr).error, /配置.*重新/);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess"],
  );
  const [first, later] = JSON.parse(f.cli("status", "--json"));
  assert.equal(first.phase, "implement");
  assert.equal(first.status, "queued");
  assert.equal(first.pending, undefined);
  assert.equal(existsSync(later.worktree), false);
  assert.equal(f.git("ls-remote", "--heads", f.remote, "refs/heads/ronde/*"), "");
  const paused = JSON.parse(f.cli("run", "--json"));
  assert.deepEqual(
    paused.map((t: { status: string }) => t.status),
    ["paused", "paused"],
  );
  f.update([ticket(23, { labels: ["ready-next"] })]);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify"],
  );
});

test("changing required checks during verification keeps the PR in draft and the next run uses the new checks", (t) => {
  const f = lab(t, [ticket(25)], { checks: green });
  enableVerify(f);
  const next = { ...f.readConfig(), checks: [{ ...green[0], name: "new suite" }] };
  f.setup(
    `if(stage==="verify")writeFileSync(${JSON.stringify(f.config)},${JSON.stringify(JSON.stringify(next))});` +
      worker +
      review +
      verification,
  );
  const exited = f.invoke("run", "--json");
  assert.equal(exited.status, 1);
  assert.match(JSON.parse(exited.stderr).error, /配置.*重新/);
  const [held] = JSON.parse(f.cli("status", "--json"));
  assert.equal(held.status, "queued");
  assert.equal(held.pull.draft, true);
  assert.equal(JSON.parse(readFileSync(join(f.forge, "pulls/25.json"), "utf8")).draft, true);
  assert.equal(held.repairs, 0);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, held.pull.number);
  assert.equal(ready.checks.items[0].name, "new suite");
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify", "review", "verify"],
  );
});

test("watch tolerates JSON formatting, drains in-flight work on policy change and exits without running the edited command", async (t) => {
  const f = lab(t, [ticket(26)], { maxWorkers: 2, pollSeconds: 1, checks: green });
  const release = join(f.root, "release");
  const errors = join(f.root, "watch-errors");
  const marker = join(f.root, "unexpected");
  f.setup(`
   if(stage==="assess"&&issue.number===26){
     const limit=Date.now()+12000;
     while(!existsSync(${JSON.stringify(release)})){
       if(Date.now()>limit)throw Error("no release");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
     }
   }
 `);
  const until = async (predicate: () => boolean, why: string) => {
    const end = Date.now() + 10000;
    while (!predicate()) {
      if (Date.now() > end) assert.fail(why + " " + readFileSync(errors, "utf8"));
      await wait(25);
    }
  };
  const fd = openSync(errors, "w");
  const child = spawn(
    process.execPath,
    [entrypoint, "run", "--watch", "--plan", "--json", "--report"],
    {
      cwd: f.repo,
      env: f.env,
      stdio: ["ignore", "ignore", fd],
    },
  );
  closeSync(fd);
  const exited = once(child, "exit");
  try {
    await until(() => f.requests().length === 1, "first poll missing");
    writeFileSync(
      f.config,
      JSON.stringify(Object.fromEntries(Object.entries(f.readConfig()).reverse()), null, 4),
    );
    f.update([ticket(26), ticket(27)]);
    await until(() => f.requests().length === 2, "formatting change interrupted polling");
    f.configure({
      agent: {
        driver: "json",
        command: [
          process.execPath,
          "-e",
          "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'')",
        ],
      },
    });
    f.update([ticket(26), ticket(27), ticket(28)]);
    // The saved policy changed while the first agent was blocked.
    // Let at least one complete poll pass before releasing its receipt.
    await wait(1600);
    assert.equal(child.exitCode, null);
    writeFileSync(release, "");
    await until(() => child.exitCode !== null, "stale watch was still running");
    assert.equal((await exited)[0], 1);
    const error = JSON.parse(readFileSync(errors, "utf8"));
    assert.match(error.error, /配置.*重新/);
    assert.equal(error.retrying, undefined);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(
      f.requests().map((r) => r.issue.number),
      [26, 27],
    );
    const tasks = JSON.parse(f.cli("status", "--json"));
    assert.equal(tasks.length, 2);
    assert.doesNotMatch(f.cli("status"), /远端同步未完成/);
    for (const task of tasks) {
      assert.equal(task.running, false);
      assert.equal(task.phase, "implement");
      assert.equal(task.pending, undefined);
      assert.equal(task.status, "queued");
    }
  } finally {
    if (!existsSync(release)) writeFileSync(release, "");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});

test("a policy change while GitHub switches out of draft rolls promotion back and never creates a second PR", (t) => {
  const f = ghFlow(t);
  const newConfig = {
    ...f.readConfig(),
    checks: [...green, { name: "after", command: [process.execPath, "-v"] }],
  };
  f.gh(
    fakeApi.replace(
      'pr.draft=args.includes("--undo");',
      `
   pr.draft=args.includes("--undo");
   fs.appendFileSync(root+"/events",pr.draft?"undo ":"ready ");
   if(!pr.draft)fs.writeFileSync(${JSON.stringify(f.config)},${JSON.stringify(JSON.stringify(newConfig))});
 `,
    ),
  );
  const exited = f.invoke("run", "--json");
  assert.equal(exited.status, 1, exited.stderr);
  assert.match(JSON.parse(exited.stderr).error, /配置.*重新/);
  const [held] = JSON.parse(f.cli("status", "--json"));
  assert.equal(held.status, "queued", held.message);
  assert.equal(held.pull.draft, true);
  const remote = JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8"));
  assert.equal(remote.draft, true);
  assert.doesNotMatch(remote.body, /待人工合并/);
  assert.equal(readFileSync(join(f.root, "events"), "utf8"), "ready undo ");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, held.pull.number);
  assert.equal(ready.checks.items[1].name, "after");
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
  assert.equal(readFileSync(join(f.root, "events"), "utf8"), "ready undo ready ");
});

test("status, show and report flag outdated readiness before the next sync without editing evidence or the PR", (t) => {
  const f = lab(t, [ticket(88)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const history = f.cli("history", "88", "--json");
  const pull = join(f.forge, "pulls/88.json");
  const published = readFileSync(pull, "utf8");
  const original = f.readConfig();
  for (const setting of [
    { label: "new-policy" },
    { checks: [{ name: "extra", command: [process.execPath, "-v"] }] },
  ]) {
    f.configure({ ...original, ...setting });
    const [shown] = JSON.parse(f.cli("status", "--json"));
    assert.equal(shown.status, "paused", shown.message);
    assert.equal(shown.recordedStatus, "ready");
    assert.equal(shown.revision, ready.revision);
    assert.deepEqual(JSON.parse(f.cli("status", "--attention", "--json")), [shown]);
    assert.deepEqual(JSON.parse(f.cli("show", "88", "--json")), shown);
    assert.match(f.cli("show", "88"), /配置.*ronde sync/);
    const page = readFileSync(JSON.parse(f.cli("report", "--json")).path, "utf8");
    assert.match(page, /配置与上次核对/);
    assert.match(page, /ronde sync --report/);
    assert.doesNotMatch(page, /ronde depend 88 909/);
    assert.equal(f.cli("history", "88", "--json"), history);
    assert.equal(readFileSync(pull, "utf8"), published);
  }
  f.configure(original);
  assert.deepEqual(JSON.parse(f.cli("show", "88", "--json")), ready);
});

test("a rule approval from a different verification policy cannot charge time or authorize a candidate", (t) => {
  const f = lab(t, [ticket(89)], { checks: green });
  enableVerify(f);
  f.setup(
    worker +
      review.replace("features:[]", 'features:["README"]') +
      maintenance.replace("appendFileSync", "writeFileSync") +
      verification,
  );
  const [pending] = JSON.parse(f.cli("run", "--json"));
  assert.equal(pending.status, "decision", pending.message);
  const approval = pending.proposal.approval;
  const history = f.cli("history", "89", "--json");
  f.configure({ verificationPaths: ["test"] });
  const out = f.invoke("approve", "89", approval, "--add-minutes", "3");
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /配置.*ronde sync/);
  assert.equal(
    f.invoke("reject", "89", approval, "--reason", "redo", "--add-minutes", "3").status,
    1,
  );
  const stale = JSON.parse(f.cli("show", "89", "--json"));
  assert.equal(stale.status, "paused");
  assert.equal(stale.recordedStatus, "decision");
  assert.equal(stale.proposal.approvedAt, undefined);
  assert.equal(stale.trial, undefined);
  assert.equal(f.cli("history", "89", "--json"), history);
  const page = readFileSync(JSON.parse(f.cli("report", "--json")).path, "utf8");
  assert.doesNotMatch(page, /data-copy="ronde (approve|reject) 89 /);
  assert.match(page, /配置与上次核对/);
  const [next] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(next.status, "queued", next.message);
  assert.equal(next.proposal, undefined);
  assert.equal(next.trial, undefined);
  assert.equal(next.pull.draft, true);
  assert.equal(next.head, pending.head);
});

test("a repeated rule patch at the same HEAD still gets a fresh approval after a policy change", (t) => {
  const f = lab(t, [ticket(90)], { checks: green });
  enableVerify(f);
  f.setup(
    `
   if(stage==="implement")writeFileSync(".agents/skills/verify-readme/SKILL.md","Replacement rule.\\n");
   if(stage==="maintain")reply({summary:"Review replacement",gaps:[],changes:[{
     path:".agents/skills/verify-readme/SKILL.md",requirementIds:["A1"],description:"Replacement",relaxes:true
   }]});
 ` +
      worker +
      review +
      verification,
  );
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "decision", first.message);
  f.configure({ checks: [{ ...green[0], name: "with new checks" }] });
  const [second] = JSON.parse(f.cli("run", "--json"));
  assert.equal(second.status, "decision", second.message);
  assert.equal(second.head, first.head);
  assert.equal(second.version, first.version);
  assert.equal(second.proposal.candidate, first.proposal.candidate);
  assert.equal(
    readFileSync(second.proposal.patch, "utf8"),
    readFileSync(first.proposal.patch, "utf8"),
  );
  assert.notEqual(second.proposal.approval, first.proposal.approval);
  assert.notEqual(
    f.invoke("approve", "90", first.proposal.approval, "--add-minutes", "1").status,
    0,
  );
  f.cli("approve", "90", second.proposal.approval, "--add-minutes", "2");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.trial.humanMinutes, 2);
  assert.equal(ready.checks.items[0].name, "with new checks");
});

test("stopping an idle watcher after editing its policy retires the last ready report", async (t) => {
  const f = lab(t, [ticket(29)], { checks: green, pollSeconds: 60 });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const report = join(f.data, "reports", "overview.html");
  const errors = join(f.root, "watch-errors");
  const fd = openSync(errors, "w");
  const child = spawn(process.execPath, [entrypoint, "run", "--watch", "--report", "--json"], {
    cwd: f.repo,
    env: f.env,
    stdio: ["ignore", "ignore", fd],
  });
  closeSync(fd);
  const exited = once(child, "exit");
  try {
    const deadline = Date.now() + 8000;
    while (!existsSync(report)) {
      if (Date.now() > deadline)
        assert.fail(readFileSync(errors, "utf8") || "waiting for first report");
      await wait(25);
    }
    assert.doesNotMatch(readFileSync(report, "utf8"), /配置与上次核对/);
    f.configure({ checks: [{ ...green[0], name: "new suite" }] });
    child.kill("SIGINT");
    assert.equal((await exited)[0], 1);
    assert.match(JSON.parse(readFileSync(errors, "utf8")).error, /配置.*重新/);
    const page = readFileSync(report, "utf8");
    assert.ok(page.includes("配置与上次核对"), "last snapshot still presents stale readiness");
    assert.ok(page.includes("ronde sync --report"));
    assert.ok(!page.includes("远端同步未完成"));
    const [held] = JSON.parse(f.cli("status", "--json"));
    assert.equal(held.status, "paused");
    assert.equal(held.recordedStatus, "ready");
    assert.equal(held.verification.dir, ready.verification.dir);
    assert.equal(held.revision, ready.revision);
    assert.equal(f.requests().length, 4);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});

test("local replacement objects cannot substitute different code or verification material for the target SHA", (t) => {
  const f = lab(t, [ticket(51)], { checks: green });
  delete f.env.GIT_NO_REPLACE_OBJECTS;
  enableVerify(f);
  const base = f.git("rev-parse", "HEAD");
  const skill = ".agents/skills/verify-readme/SKILL.md";
  f.git("switch", "-q", "-c", "personal-copy");
  writeFileSync(join(f.repo, skill), "Unsupported local rule\n");
  writeFileSync(join(f.repo, "README.md"), "personal draft\n");
  f.git("commit", "--amend", "-qam", "Personal overrides");
  const substitute = f.git("rev-parse", "HEAD");
  f.git("switch", "-q", "main");
  f.git("replace", base, substitute);
  assert.equal(f.git("show", base + ":README.md"), "personal draft");
  f.setup(worker + review + verification);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.base, base);
  assert.equal(f.git("--git-dir", f.remote, "show", task.head + ":README.md"), "initial\nitem 51");
  assert.match(f.requests().at(-1)!.skill.content, /retained content/);
  assert.equal(f.git("show", base + ":README.md"), "personal draft");
  assert.equal(f.git("rev-parse", "refs/replace/" + base), substitute);
});

test("caller pathspec and diff display settings cannot hide a guard around protected assertions", (t) => {
  const f = lab(t, [ticket(52)], { checks: green });
  enableVerify(f);
  const file = "preserve[2].mjs";
  writeFileSync(join(f.repo, file), "assert.equal(actual, expected);\n");
  f.git("add", "--all");
  f.git("commit", "-qm", "verification example");
  f.git("push", "-q", "origin", "main");
  f.configure({ verificationPaths: [file] });
  f.setup(
    worker +
      review.replace("features:[]", 'features:["exports"]') +
      `
    if(stage==="maintain"){
      const file=${JSON.stringify(file)};
      writeFileSync(file,"if (false) {\\n"+readFileSync(file,"utf8")+"}\\n");
      reply({summary:"Guard",gaps:[],changes:[{path:file,requirementIds:["A1"],description:"Wrap",relaxes:false}]});
    }
  ` +
      verification,
  );
  f.env.GIT_DIFF_OPTS = "--unified=0";
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "decision", task.message);
  f.env.GIT_LITERAL_PATHSPECS = "1";
  assert.equal(JSON.parse(f.cli("doctor", "--json")).ok, true);
  assert.match(task.message, /控制语句/);
  assert.match(readFileSync(task.proposal.patch, "utf8"), / assert.equal/);
  assert.equal(task.pull.draft, true);
});
