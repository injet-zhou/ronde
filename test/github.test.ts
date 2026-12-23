import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { validate } from "@octokit/graphql-schema";
import { fakeApi, ghFlow, githubLab } from "./github-fixture.ts";

test("GitHub pagination and explicit blockedBy include a closed unlabeled prerequisite", (t) => {
  const f = githubLab(t);
  f.gh(`
    if(args[0]==="api"&&args[1]==="graphql"){
      if(request.query.includes("SelectedIssues") && request.variables.label==="pick-me")
        send(request.variables.cursor?pages([issue(3)]):pages([issue(2,[1])],"second"));
      if(request.variables.number===1)
        send({data:{repository:{issue:issue(1,[],[], "CLOSED")}}});
    }
  `);
  const tasks = JSON.parse(f.cli("sync", "--json"));
  const queries = readFileSync(join(f.root, "queries"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(queries.length, 3);
  for (const { query, variables } of queries) {
    assert.deepEqual(
      validate(query).map((error) => error.message),
      [],
    );
    assert.equal(variables.owner, "dev");
    assert.equal(variables.name, "notes");
  }
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].status, "waiting");
  assert.equal(tasks[1].issue.number, 3);
  assert.equal(tasks[1].status, "queued");
  const report = JSON.parse(f.cli("report", "--json"));
  const html = readFileSync(report.path, "utf8");
  assert.ok(html.includes('href="https://github.com/dev/notes/issues/1"'));
  assert.ok(html.includes('href="https://github.com/dev/notes/issues/2"'));
  assert.ok(!html.includes('href="#issue-1"'));
});

test("restart after GitHub creates a PR but before SQLite sees its number reuses the original", (t) => {
  const f = ghFlow(t);
  writeFileSync(join(f.root, "kill-after-create"), "");
  const first = f.invoke("run");
  assert.equal(first.signal, "SIGKILL", first.stderr + first.stdout);
  const [resumed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(resumed.status, "ready", resumed.message);
  assert.equal(resumed.pull.number, 42);
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
  f.assertStages("assess", "implement", ["review", "verify"]);
});

test("pending required checks keep the PR in draft and poll without repeating acceptance", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  const [pending] = JSON.parse(f.cli("run", "--json"));
  assert.equal(pending.status, "pending", pending.message);
  assert.equal(pending.pull.draft, true);
  assert.equal(pending.repairs, 0);
  f.gh(fakeApi);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.ci.head, ready.head);
  assert.match(ready.pull.body, /https:\/\/example.invalid\/ci/);
  assert.equal(f.requests().length, 4);
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
});

test("an unreported required ruleset check is never silently counted as green", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi.replace(
      "hasNextPage:false},nodes:[]",
      'hasNextPage:false},nodes:[{parameters:{requiredStatusChecks:[{context:"integration"}]}}]',
    ),
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "pending", task.message);
  assert.match(task.message, /integration/);
  assert.equal(task.pull.draft, true);
  for (const line of readFileSync(join(f.root, "queries"), "utf8").trim().split("\n")) {
    const { query } = JSON.parse(line);
    assert.deepEqual(
      validate(query).map((e) => e.message),
      [],
    );
  }
});

test("rerunning a required check withdraws an already ready PR while preserving independent reports", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  const [pending] = JSON.parse(f.cli("run", "--json"));
  assert.equal(pending.status, "pending", pending.message);
  assert.equal(pending.pull.draft, true);
  assert.doesNotMatch(pending.pull.body, /待人工合并/);
  assert.equal(f.requests().length, 4);
});

test("a successful CLI exit is insufficient if the remote still reports a draft", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('pr.draft=args.includes("--undo")', "pr.draft=true"));
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.equal(task.repairs, 0);
  const pr = JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8"));
  assert.equal(pr.draft, true);
  assert.doesNotMatch(pr.body, /待人工合并/);
});

test("the managed PR block carries criterion text and retains human notes on refresh", (t) => {
  const f = ghFlow(t);
  const [task] = JSON.parse(f.cli("run", "--json"));
  const path = join(f.root, "pr.json");
  const pr = JSON.parse(readFileSync(path, "utf8"));
  pr.body = "Human intro\n\n" + pr.body + "\n\nQA signed off";
  writeFileSync(path, JSON.stringify(pr));
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  f.cli("run");
  f.gh(fakeApi);
  const [updated] = JSON.parse(f.cli("run", "--json"));
  assert.equal(updated.status, "ready", updated.message);
  assert.equal(updated.pull.number, task.pull.number);
  assert.match(updated.pull.body, /^Human intro/);
  assert.match(updated.pull.body, /QA signed off$/);
  assert.match(updated.pull.body, /Item 7 exists/);
  assert.match(updated.pull.body, /Keep initial/);
  assert.equal(updated.pull.body.split("<!-- ronde:issue-7 -->").length, 2);
});

test("a surviving GitHub publish process holds the issue before the PR becomes visible", async (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi.replace(
      "fs.writeFileSync(file,JSON.stringify(value));",
      `
    if(!fs.existsSync(root+"/publishing")){
      fs.writeFileSync(root+"/publishing","1");
      process.kill(process.ppid,"SIGKILL");
      const deadline=Date.now()+8000;
      while(!fs.existsSync(root+"/publish-now")&&Date.now()<deadline)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    }
    fs.writeFileSync(file,JSON.stringify(value));`,
    ),
  );
  const first = f.invoke("run");
  assert.equal(first.signal, "SIGKILL", first.stdout + first.stderr);
  try {
    const [second] = JSON.parse(f.cli("run", "--json"));
    assert.equal(second.running, true, second.message);
    assert.equal(second.phase, "publish");
  } finally {
    writeFileSync(join(f.root, "publish-now"), "");
  }
  await wait(150);
  const [resumed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(resumed.status, "ready", resumed.message);
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
});

test("a confirmed merge also releases a dependent in later focused polls without a closing reference", (t) => {
  const f = ghFlow(t);
  const [task] = JSON.parse(f.cli("run", "--json"));
  const path = join(f.root, "pr.json");
  const pr = JSON.parse(readFileSync(path, "utf8"));
  f.git("merge", "--ff-only", task.branch);
  f.git("push", "-q", "origin", "main");
  writeFileSync(
    path,
    JSON.stringify({ ...pr, state: "closed", merged_at: new Date().toISOString() }),
  );
  const [done] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(done.status, "done", done.message);
  const log = join(f.root, "queries");
  writeFileSync(log, "");
  f.gh(
    fakeApi
      .replace("send(pages([issue(7)]))", "send(pages([issue(8,[7])]))")
      .replace(
        "issue:issue(request.variables.number)",
        "issue:request.variables.number===8?issue(8,[7]):issue(7,[],[],'CLOSED')",
      ),
  );
  f.setup(
    'if(stage==="implement")reply({summary:"needs new environment",gaps:["fixture missing"]});',
  );
  const [, downstream] = JSON.parse(f.cli("run", "--json"));
  assert.equal(downstream.status, "incomplete", downstream.message);
  assert.match(downstream.message, /fixture missing/);
  assert.equal(downstream.base, task.head);
  assert.deepEqual(
    f
      .requests()
      .filter((r) => r.issue.number === 8)
      .map((r) => r.stage),
    ["assess", "implement"],
  );
  assert.deepEqual(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).variables.number ?? "scan"),
    // Reconfirm #8 once before planning/execution without redundant per-step polls.
    // The stored merge must release it without querying the predecessor again.
    ["scan", 8],
  );
});

test("a conflicting PR source pauses only its owner while unrelated issues are planned", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  const file = join(f.root, "pr.json");
  const original = readFileSync(file, "utf8");
  const changed = JSON.parse(original);
  changed.head.repo.full_name = "unexpected/repository";
  writeFileSync(file, JSON.stringify(changed));
  f.gh(fakeApi.replace("pages([issue(7)])", "pages([issue(7),issue(12)])"));
  const [blocked, next] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(blocked.status, "paused");
  assert.match(blocked.message, /来源仓库/);
  assert.equal(blocked.pull.number, ready.pull.number);
  assert.equal(next.phase, "implement", next.message);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(changed));
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
  writeFileSync(file, original);
  const [recovered] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(recovered.status, "queued", recovered.message);
  assert.equal(recovered.pull.draft, true);
});

test("a malformed PR description cannot stop other issues from being observed", (t) => {
  const f = ghFlow(t);
  f.cli("run");
  const file = join(f.root, "pr.json");
  const pr = JSON.parse(readFileSync(file, "utf8"));
  pr.body = pr.body.replace("<!-- /ronde -->", "");
  writeFileSync(file, JSON.stringify(pr));
  f.gh(
    fakeApi
      .replace("pages([issue(7)])", "pages([issue(7),issue(9)])")
      .replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'),
  );
  const [blocked, next] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.match(blocked.message, /标记/);
  assert.ok(JSON.parse(readFileSync(file, "utf8")).draft);
  assert.equal(next.phase, "implement", next.message);
});

function editDuringGate(point: "checks" | "ready") {
  return fakeApi
    .replace(
      "if(request.variables.number)send({data:{repository:{issue:issue(request.variables.number)}}});",
      `if(request.variables.number){
     const live=issue(request.variables.number);
     if(fs.existsSync(root+"/changed"))live.body="Updated requirement from owner";
     send({data:{repository:{issue:live}}});
   }`,
    )
    .replace(
      'if(args[0]==="pr"&&args[1]==="ready"){',
      `
   if(args[0]==="pr"&&args[1]===${JSON.stringify(point)})fs.writeFileSync(root+"/changed","1");
   if(args[0]==="pr"&&args[1]==="ready"){
    if(!args.includes("--undo"))fs.appendFileSync(root+"/promoted","1");
 `,
    );
}

for (const point of ["checks", "ready"] as const) {
  test(
    "a change to the issue during remote " +
      point +
      " is caught before handing the PR to its owner",
    (t) => {
      const f = ghFlow(t);
      f.gh(editDuringGate(point));
      const [task] = JSON.parse(f.cli("run", "--json"));
      assert.notEqual(task.status, "ready");
      assert.equal(task.repairs, 0);
      const pr = JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8"));
      assert.equal(pr.draft, true);
      assert.doesNotMatch(pr.body, /待人工合并/);
      if (point === "checks") assert.equal(existsSync(join(f.root, "promoted")), false);
      assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
    },
  );
}

test("three failing required checks use two repairs on one PR and a successful manual rerun clears the defect", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi
      .replace('state:"SUCCESS",bucket:"pass"', 'state:"FAILURE",bucket:"fail"')
      .replace('description:"ok"}]);', 'description:"integration failed"}],1);'),
  );
  const [stopped] = JSON.parse(f.cli("run", "--json"));
  assert.equal(stopped.status, "manual", stopped.message);
  assert.equal(stopped.repairs, 2);
  assert.equal(stopped.feedback.stage, "ci");
  assert.match(stopped.message, /integration failed/);
  assert.equal(stopped.pull.draft, true);
  const workers = f.requests().filter((r) => r.stage === "implement");
  assert.equal(workers.length, 3);
  for (const repair of workers.slice(1)) {
    const ledger = repair.attemptLedger;
    assert.equal(ledger.length, repair.repair);
    const last = ledger.at(-1);
    assert.equal(last.stage, "ci");
    assert.match(last.errorExcerpt, /integration failed/);
    assert.match(last.diffStat, /README\.md/);
    assert.match(last.keyHunk, /item 7/);
  }
  assert.deepEqual(
    workers.map((r) => r.repair),
    [0, 1, 2],
  );
  assert.ok(
    workers
      .slice(1)
      .every(
        (r) =>
          r.feedback.stage === "ci" && r.feedback.summary.includes("https://example.invalid/ci"),
      ),
  );
  f.gh(fakeApi);
  f.cli("retry", "7");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.repairs, 2);
  assert.equal(ready.feedback, undefined);
  assert.equal(ready.pull.number, 42);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 3);
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
});

test("cancelled remote checks cannot trigger another Worker or allow merging", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"CANCELLED",bucket:"cancel"'));
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.equal(task.pull.draft, true);
  assert.equal(task.repairs, 0);
  assert.match(task.message, /取消/);
  assert.equal(f.requests().length, 4);
});

test("a required check triggered during promotion sends the PR back to draft and reuses the acceptance evidence", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi.replace(
      'state:"SUCCESS",bucket:"pass"',
      'state:pr.draft?"SUCCESS":"PENDING",bucket:pr.draft?"pass":"pending"',
    ),
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "pending", task.message);
  assert.match(task.message, /ci/);
  assert.equal(task.pull.draft, true);
  assert.equal(JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8")).draft, true);
  assert.doesNotMatch(task.pull.body, /待人工合并/);
  assert.equal(task.repairs, 0);
  assert.equal(f.requests().length, 4);
  f.gh(fakeApi);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, task.pull.number);
  assert.equal(f.requests().length, 4);
});

test("doctor checks the configured GitHub repository and reports read-only or archived access without starting sessions", (t) => {
  const f = ghFlow(t);
  const respond = (canPush: boolean, archived: boolean) =>
    f.gh(`
  if(args[0]==="auth")send({});
  if(args[0]==="api"&&args[1]==="repos/dev/notes")send({
    full_name:"Dev/Notes",has_issues:true,archived:${archived},permissions:{push:${canPush}}
  });
 `);
  respond(false, false);
  const blocked = f.invoke("doctor", "--json");
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stdout, /推送权限/);
  respond(true, true);
  const archived = f.invoke("doctor", "--json");
  assert.equal(archived.status, 1, archived.stdout);
  assert.match(archived.stdout, /归档/);
  respond(true, false);
  assert.equal(JSON.parse(f.cli("doctor", "--json")).ok, true);
  assert.equal(f.requests().length, 0);
});

test("nested label, blockedBy and closing PR pages are followed independently before scheduling", (t) => {
  const f = githubLab(t);
  f.gh(`
    const v=request.variables;
    const more=(cursor)=>({hasNextPage:true,endCursor:cursor});
    const pull=(base)=>({baseRefName:base,mergedAt:"2026-04-02T11:20:00Z",repository:{nameWithOwner:"dev/notes"}});
    if(request.query.includes("SelectedIssues")){
      const row=issue(10);
      row.labels={nodes:[{name:"urgent"}],pageInfo:more("l-1")};
      row.blockedBy.pageInfo=more("d-1");
      send(pages([row,issue(12)]));
    }
    if(v.number===10&&v.labelsAfter==="l-1"&&v.blockedByAfter==="d-1"){
      const row=issue(10,[8]);
      row.labels={nodes:[{name:"ui"}],pageInfo:more("l-2")};
      send({data:{repository:{issue:row}}});
    }
    if(v.number===10&&v.labelsAfter==="l-2"&&!v.blockedByAfter)send({data:{repository:{issue:issue(10)}}});
    if(v.number===8){
      const row=issue(8,[],[pull(v.closedAfter==="c-1"?"main":"other")],"CLOSED");
      if(!v.closedAfter)row.closedByPullRequestsReferences.pageInfo=more("c-1");
      send({data:{repository:{issue:row}}});
    }
  `);
  const tasks = JSON.parse(f.cli("sync", "--json"));
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks[0].issue.labels, ["urgent", "ui", "pick-me"]);
  assert.deepEqual(tasks[0].dependencies, [8]);
  assert.equal(tasks[0].status, "queued", tasks[0].message);
  assert.equal(tasks[1].status, "queued");
  const queries = readFileSync(join(f.root, "queries"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(queries.length, 5);
  for (const { query } of queries)
    assert.deepEqual(
      validate(query).map((e) => e.message),
      [],
    );
});

test("a repeated nested cursor or changed Issue blocks only the affected rows", (t) => {
  const f = githubLab(t);
  f.gh(`
    const row=n=>{
      const node=issue(n);
      node.blockedBy.pageInfo={hasNextPage:true,endCursor:"same"};
      return node;
    };
    if(request.query.includes("SelectedIssues"))send(pages([row(1),row(2),issue(3)]));
    if(request.variables.number===1)send({data:{repository:{issue:row(1)}}});
    if(request.variables.number===2)send({data:{repository:{issue:{...issue(2),body:"new body"}}}});
  `);
  const [a, b, c] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(a.status, "waiting", a.message);
  assert.match(a.message, /分页游标/);
  assert.equal(b.status, "waiting", b.message);
  assert.match(b.message, /变化/);
  assert.equal(c.status, "queued");
  assert.equal(readFileSync(join(f.root, "queries"), "utf8").trim().split("\n").length, 3);
});

test("a partial GitHub dependency page withdraws readiness without replacing a confirmed brief", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const partial = fakeApi
    .replace(
      "send(pages([issue(7)]));",
      `
 const row=issue(7,[8]);
 row.blockedBy.pageInfo={hasNextPage:true,endCursor:null};
 send(pages([row]));
 `,
    )
    .replace("issue(request.variables.number)", 'issue(request.variables.number,[],[],"CLOSED")');
  f.gh(partial);
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "waiting", held.message);
  assert.match(held.message, /分页游标/);
  assert.equal(held.pull.draft, true);
  assert.deepEqual(held.spec, ready.spec);
  assert.deepEqual(held.dependencies, []);
  assert.deepEqual(held.issue, ready.issue);
  assert.equal(held.review.dir, ready.review.dir);
  assert.equal(held.verification.dir, ready.verification.dir);
  f.gh(fakeApi);
  const [resumed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(resumed.status, "ready", resumed.message);
  assert.equal(resumed.pull.number, ready.pull.number);
  assert.equal(resumed.version, ready.version);
  assert.equal(f.requests().length, 4);
});

test("the final branch rule page can keep an otherwise green PR in draft", (t) => {
  const f = ghFlow(t);
  const rules = `
 if(args[1]==="graphql" && request.query.includes("RequiredChecks")){
   const last=request.variables.cursor==="more-rules";
   const context=last?"integration":"ci";
   send({data:{repository:{ref:{branchProtectionRule:null,
     rules:{nodes:[{parameters:{requiredStatusChecks:[{context}]}}],pageInfo:{hasNextPage:!last,endCursor:"more-rules"}}
   }}}});
 }
 `;
  f.gh(rules + fakeApi);
  const [waiting] = JSON.parse(f.cli("run", "--json"));
  assert.equal(waiting.status, "pending", waiting.message);
  assert.match(waiting.message, /integration/);
  assert.equal(waiting.pull.draft, true);
  assert.equal(waiting.repairs, 0);
  const requests = readFileSync(join(f.root, "queries"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((r) => r.query.includes("RequiredChecks"));
  assert.deepEqual(
    requests.map((r) => r.variables.cursor),
    [null, "more-rules"],
  );
  for (const r of requests)
    assert.deepEqual(
      validate(r.query).map((e) => e.message),
      [],
    );
  f.gh(rules.replace("hasNextPage:!last", "hasNextPage:true") + fakeApi);
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.match(paused.message, /分页游标/);
  assert.equal(paused.pull.draft, true);
  f.gh(fakeApi);
  f.cli("retry", "7");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.verification.dir, waiting.verification.dir);
  assert.equal(f.requests().length, 4);
});

test("a missing acceptance section withdraws readiness even when the commit and CI are unchanged", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const file = join(f.root, "pr.json");
  const remote = JSON.parse(readFileSync(file, "utf8"));
  remote.body = "Keep owner notes\n\n" + remote.body.replaceAll("\n", "\r\n") + "\n\nKeep footer";
  writeFileSync(file, JSON.stringify(remote));
  const [unchanged] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(unchanged.status, "ready", unchanged.message);
  remote.body = remote.body.replace(/#### 验收证据[\s\S]*?<!-- \/ronde -->/, "<!-- /ronde -->");
  assert.doesNotMatch(remote.body, /验收证据/);
  writeFileSync(file, JSON.stringify(remote));
  const [withdrawn] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(withdrawn.status, "queued", withdrawn.message);
  assert.equal(withdrawn.phase, "gate");
  assert.equal(withdrawn.pull.draft, true);
  const [repaired] = JSON.parse(f.cli("run", "--json"));
  assert.equal(repaired.status, "ready", repaired.message);
  assert.match(repaired.pull.body, /^Keep owner notes[\s\S]*验收证据[\s\S]*Keep footer$/);
  assert.equal(repaired.verification.dir, ready.verification.dir);
  assert.equal(repaired.pull.number, ready.pull.number);
  assert.equal(f.requests().length, 4);
});

for (const point of ["patch", "ready"])
  test("GitHub must return the managed evidence before handoff · " + point, (t) => {
    const f = ghFlow(t);
    const remove = 'pr.body=pr.body.replace("#### 验收证据","");';
    const stub =
      point === "patch"
        ? fakeApi.replace("Object.assign(pr,request);", "Object.assign(pr,request);" + remove)
        : fakeApi.replace(
            'pr.draft=args.includes("--undo");',
            'pr.draft=args.includes("--undo");if(!pr.draft){' + remove + "}",
          );
    f.gh(stub);
    const [paused] = JSON.parse(f.cli("run", "--json"));
    assert.equal(paused.status, "incomplete", paused.message);
    assert.match(paused.message, /PR.*证据/);
    assert.equal(paused.pull.draft, true);
    assert.equal(JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8")).draft, true);
    assert.equal(paused.repairs, 0);
    f.gh(fakeApi);
    f.cli("retry", "7");
    const [ready] = JSON.parse(f.cli("run", "--json"));
    assert.equal(ready.status, "ready", ready.message);
    assert.equal(ready.pull.number, paused.pull.number);
    assert.equal(ready.review.dir, paused.review.dir);
    assert.match(ready.pull.body, /验收证据/);
    assert.equal(f.requests().length, 4);
  });

test("a concurrent owner edit outside the managed PR block survives the final evidence update", (t) => {
  const f = ghFlow(t);
  const stub = fakeApi
    .replace(
      'if(args[0]==="pr"&&args[1]==="checks"){',
      `if(args[0]==="pr"&&args[1]==="checks"){
    if(pr.draft)fs.writeFileSync(root+"/owner-edit","1");`,
    )
    .replace(
      'if(args[1].endsWith("/42"))send(pr);',
      `if(args[1].endsWith("/42")){
    if(fs.existsSync(root+"/owner-edit")){
      fs.unlinkSync(root+"/owner-edit");
      fs.writeFileSync(file,JSON.stringify({...pr,body:"New owner note\\n"+pr.body+"\\nQA checklist"}));
    }
    send(pr);
  }`,
    );
  f.gh(stub);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.match(ready.pull.body, /^New owner note[\s\S]*验收证据[\s\S]*QA checklist$/);
  assert.equal(JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8")).body, ready.pull.body);
  assert.equal(f.requests().length, 4);
});

test("concurrent edits inside the managed draft are preserved for inspection", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi
      .replace(
        'if(args[0]==="pr"&&args[1]==="checks"){',
        `if(args[0]==="pr"&&args[1]==="checks"){
    if(pr.draft)fs.writeFileSync(root+"/conflict","1");`,
      )
      .replace(
        'if(args[1].endsWith("/42"))send(pr);',
        `if(args[1].endsWith("/42")){
    if(fs.existsSync(root+"/conflict")){
      fs.unlinkSync(root+"/conflict");
      fs.writeFileSync(file,JSON.stringify({...pr,body:pr.body.replace("<!-- /ronde -->","Check export first\\n<!-- /ronde -->")}));
    }
    send(pr);
  }`,
      ),
  );
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "incomplete", held.message);
  assert.match(held.message, /证据区发生冲突/);
  const pr = JSON.parse(readFileSync(join(f.root, "pr.json"), "utf8"));
  assert.equal(pr.draft, true);
  assert.match(pr.body, /Check export first/);
  assert.equal(held.pull.body, pr.body);
  assert.equal(f.requests().length, 4);
});

test("label removal during draft creation pauses before spending a review session", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi.replace(
      "if(request.variables.number)send(",
      "if(request.variables.number&&pr){const revoked=issue(7);revoked.labels.nodes=[];send({data:{repository:{issue:revoked}}});}if(request.variables.number)send(",
    ),
  );
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "paused", held.message);
  assert.equal(held.phase, "review");
  assert.equal(held.pull.number, 42);
  assert.equal(held.pull.draft, true);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement"],
  );
  f.gh(fakeApi);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, 42);
  assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
  f.assertStages("assess", "implement", ["review", "verify"]);
});

test("a merged prerequisite shortens GitHub discovery without masking a still-open chain", (t) => {
  const f = githubLab(t);
  f.gh(`
  const v=request.variables;
  if(request.query.includes("SelectedIssues"))send(pages([issue(101,[102,103])]));
  if(v.number===102)send({data:{repository:{issue:issue(102,[104],[{baseRefName:"main",mergedAt:"2026-01-01T12:00:00Z",repository:{nameWithOwner:"dev/notes"}}],"CLOSED")}}});
  if(v.number===103)send({data:{repository:{issue:issue(103,[105],[],"CLOSED")}}});
  if(v.number===104||v.number===105)send({data:{repository:{issue:issue(v.number,[],[],"CLOSED")}}});
 `);
  const [task] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(task.status, "waiting", task.message);
  assert.match(task.message, /#101 → #103 → #105/);
  assert.doesNotMatch(task.message, /#102|#104/);
  const refs = readFileSync(join(f.root, "queries"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).variables.number)
    .filter(Boolean)
    .sort();
  assert.deepEqual(refs, [102, 103, 105]);
});

test("an older closing reference cannot release work while the tracked predecessor PR is open or unreadable", (t) => {
  const f = ghFlow(t);
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready", first.message);
  const old =
    'issue(7,[],[{baseRefName:"main",mergedAt:"2026-01-01T00:00:00Z",repository:{nameWithOwner:"dev/notes"}}])';
  const api = fakeApi
    .replace("send(pages([issue(7)]))", "send(pages([" + old + ",issue(8,[7])]))")
    .replace(
      "issue:issue(request.variables.number)",
      "issue:request.variables.number===8?issue(8,[7]):" + old,
    );
  f.gh(api);
  const [kept, waiting] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(kept.status, "ready", kept.message);
  assert.equal(waiting.status, "waiting", waiting.message);
  assert.equal(waiting.version, 0);
  assert.equal(existsSync(waiting.worktree), false);
  assert.match(waiting.message, /#8 → #7/);
  f.gh(
    api.replace(
      'if(args[1].endsWith("/42"))send(pr);',
      'if(args[1].endsWith("/42"))process.exit(1);',
    ),
  );
  const [unknown, still] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(unknown.status, "paused", unknown.message);
  assert.equal(unknown.hold.problem, "pull");
  assert.deepEqual(JSON.parse(f.cli("status", "--attention", "--json")), [unknown]);
  assert.equal(still.status, "waiting", still.message);
  assert.equal(f.requests().length, 4);
  f.gh(api);
  f.git("merge", "--ff-only", first.branch);
  f.git("push", "-q", "origin", "main");
  const path = join(f.root, "pr.json");
  const pr = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(
    path,
    JSON.stringify({ ...pr, state: "closed", merged_at: new Date().toISOString() }),
  );
  const [done, planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(done.status, "done", done.message);
  assert.equal(planned.phase, "implement", planned.message);
  assert.equal(planned.version, 1);
  assert.equal(planned.base, first.head);
});

test("unchanged waiting CI stays pending across sync, planning and execution without history churn", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  const [waiting] = JSON.parse(f.cli("run", "--json"));
  assert.equal(waiting.status, "pending", waiting.message);
  const history = f.cli("history", "7", "--json");
  assert.deepEqual(JSON.parse(f.cli("status", "--attention", "--json")), []);
  for (const command of [["sync"], ["run", "--plan"], ["run"]]) {
    const [same] = JSON.parse(f.cli(...command, "--json"));
    assert.equal(same.status, "pending", same.message);
    assert.equal(same.pull.draft, true);
    assert.equal(same.revision, waiting.revision);
    assert.equal(same.verification.dir, waiting.verification.dir);
    assert.equal(same.updatedAt, waiting.updatedAt);
  }
  assert.equal(f.cli("history", "7", "--json"), history);
  assert.equal(f.requests().length, 4);
  f.gh(fakeApi);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.verification.dir, waiting.verification.dir);
  assert.equal(ready.pull.draft, false);
  assert.equal(f.requests().length, 4);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  const [restarted] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(restarted.status, "pending", restarted.message);
  assert.equal(restarted.pull.draft, true);
  assert.doesNotMatch(restarted.pull.body, /待人工合并/);
});

test("a local commit during slow CI cannot keep waiting on the previous head", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('state:"SUCCESS",bucket:"pass"', 'state:"PENDING",bucket:"pending"'));
  const [waiting] = JSON.parse(f.cli("run", "--json"));
  assert.equal(waiting.status, "pending", waiting.message);
  writeFileSync(join(waiting.worktree, "owner.txt"), "new context\n");
  f.git("-C", waiting.worktree, "add", "owner.txt");
  f.git("-C", waiting.worktree, "commit", "-qm", "owner context");
  const [stale] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(stale.status, "queued", stale.message);
  assert.equal(stale.phase, "check");
  assert.equal(stale.verification, undefined);
  f.gh(fakeApi);
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.notEqual(again.head, waiting.head);
  assert.notEqual(again.verification.dir, waiting.verification.dir);
  assert.equal(again.pull.head, again.head);
  assert.equal(again.pull.number, waiting.pull.number);
});

test("CI evidence separates the local result, missing contexts and safe external log links", (t) => {
  const f = ghFlow(t);
  f.configure({ requiredContexts: ["ci", "e2e"] });
  const [waiting] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(waiting.status, "pending", waiting.message);
  assert.deepEqual(
    waiting.ci.items.map((i: { name: string; state: string }) => [i.name, i.state]),
    [
      ["ci", "SUCCESS"],
      ["e2e", "EXPECTED"],
    ],
  );
  const page = () => readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  assert.ok(/仓库检查 · 通过<\/summary>/.test(page()));
  assert.ok(/<details\s+open>\s*<summary>远端必需检查 · 1\s*\/\s*2 通过<\/summary>/.test(page()));
  assert.ok(/e2e[\s\S]*等待上报/.test(page()));
  assert.ok(page().includes('href="https://example.invalid/ci"'));
  assert.ok(page().indexOf("远端必需检查 · 1 / 2 通过") < page().indexOf("验收证据 · 通过"));
  assert.ok(page().includes('<p class="multiline">等待远端必需检查 e2e</p>'));
  assert.match(f.cli("show", "7"), /远端必需检查 · 1 \/ 2 通过[\s\S]*e2e\s+EXPECTED.*等待上报/);
  const checks = [
    {
      name: "ci",
      state: "SUCCESS",
      bucket: "pass",
      link: "javascript:alert(42)",
      description: "<script>oops</script>",
    },
    {
      name: "e2e",
      state: "SUCCESS",
      bucket: "pass",
      link: "https://user:password@private.invalid/log",
      description: "green",
    },
  ];
  f.gh(fakeApi.replace(/send\(\[\{name:"ci".*\}\]\);/, "send(" + JSON.stringify(checks) + ");"));
  const [ready] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.ok(/远端必需检查 · 2\s*\/\s*2 通过/.test(page()));
  for (const output of [page(), f.cli("show", "7"), ready.pull.body])
    assert.ok(!/javascript:|user:password@private/.test(output));
  assert.ok(!page().includes("<script>oops"));
  assert.ok(page().includes("&lt;script&gt;oops"));
  assert.match(ready.pull.body, /#### 远端必需检查[\s\S]*e2e · SUCCESS/);
});

test("a new required result on a ready PR refreshes the evidence without rerunning an Agent", (t) => {
  const f = ghFlow(t);
  const [initial] = JSON.parse(f.cli("run", "--json"));
  assert.equal(initial.status, "ready", initial.message);
  const issued = f.requests().length;
  const path = join(f.root, "pr.json");
  const pr = JSON.parse(readFileSync(path, "utf8"));
  pr.body = "Owner notes\n" + pr.body + "\nRelease checklist";
  writeFileSync(path, JSON.stringify(pr));
  f.gh(fakeApi.replace('name:"ci"', 'name:"new suite"').replace("invalid/ci", "invalid/run/2"));
  const [refreshed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(refreshed.status, "ready", refreshed.message);
  assert.equal(refreshed.pull.number, initial.pull.number);
  assert.equal(refreshed.pull.draft, false);
  assert.match(
    refreshed.pull.body,
    /^Owner notes[\s\S]*new suite · SUCCESS https:\/\/example.invalid\/run\/2[\s\S]*Release checklist$/,
  );
  assert.doesNotMatch(refreshed.pull.body, /example.invalid\/ci/);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).body, refreshed.pull.body);
  const [next] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(next.revision, refreshed.revision);
  assert.equal(f.requests().length, issued);
});

test("promotion updates the receipt if a successful check appears only on non-drafts", (t) => {
  const f = ghFlow(t);
  f.gh(fakeApi.replace('send([{name:"ci"', 'if(pr.draft)send([]);send([{name:"ci"'));
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.match(ready.pull.body, /ci · SUCCESS https:\/\/example.invalid\/ci/);
  assert.equal(ready.pull.draft, false);
  const [stable] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(stable.revision, ready.revision);
});

test("changing checks during the evidence update cannot bypass the final recheck or loop", (t) => {
  const f = ghFlow(t);
  f.gh(
    fakeApi.replace(
      'name:"ci"',
      'name:pr.draft?"ci":pr.body.includes("first extra")?"second extra":"first extra"',
    ),
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.match(task.message, /远端检查记录持续变化/);
  assert.equal(task.pull.draft, true);
  assert.equal(task.repairs, 0);
  assert.doesNotMatch(task.pull.body, /待人工合并/);
  const agents = f.requests().length;
  f.gh(fakeApi);
  f.cli("retry", "7");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, task.pull.number);
  assert.equal(f.requests().length, agents);
});

test("a reopened labelled prerequisite cannot release another task on a historical merge before publishing", (t) => {
  const f = githubLab(t);
  const api = (state: "OPEN" | "CLOSED", latest?: string) =>
    f.gh(`
    const when=${JSON.stringify(latest ?? "2026-01-01T01:00:00Z")};
    const ref={baseRefName:"main",mergedAt:when,repository:{nameWithOwner:"dev/notes"}};
    const first=issue(7,[],[ref],${JSON.stringify(state)});
    const second=issue(8,[7]);
    if(request.query.includes("SelectedIssues"))send(pages([...(first.state==="OPEN"?[first]:[]),second,issue(9)]));
    if(request.variables.number)send({data:{repository:{issue:[first,second,issue(9)].find(i=>i.number===request.variables.number)}}});
  `);
  api("OPEN");
  const [a, b, c] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(a.version, 1);
  assert.equal(b.status, "waiting", b.message);
  assert.equal(b.version, 0);
  assert.equal(existsSync(b.worktree), false);
  assert.equal(c.version, 1);
  api("CLOSED");
  const [, still] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(still.status, "waiting", still.message);
  assert.equal(existsSync(still.worktree), false);
  const revision = Date.now();
  writeFileSync(join(f.repo, "upstream.txt"), "replacement");
  f.git("add", "upstream.txt");
  f.git("commit", "-qm", "deliver replacement");
  f.git("push", "-q", "origin", "main");
  api("CLOSED", new Date(revision).toISOString());
  const [, released] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(released.phase, "implement", released.message);
  assert.equal(released.base, f.git("rev-parse", "main"));
  assert.equal(f.requests().filter((r) => r.issue.number === 8).length, 1);
});

test("conflicting selected pages or a label change during expansion pause only the affected issues", (t) => {
  const f = githubLab(t);
  f.gh(`
    const v=request.variables;
    const moved=(id,labels,updatedAt)=>({...issue(id),labels:{nodes:labels.map(name=>({name})),pageInfo:{hasNextPage:false}},updatedAt});
    const first=moved(33,["pick-me"],"2026-03-02T02:00:00Z");
    first.blockedBy.pageInfo={hasNextPage:true,endCursor:"more"};
    if(request.query.includes("SelectedIssues"))send(v.cursor?pages([issue(32),issue(34)]):pages([issue(32,[99]),first],"other"));
    if(v.number===34)send({data:{repository:{issue:issue(34)}}});
    if(v.number===33)send({data:{repository:{issue:moved(33,[],"2026-03-02T02:01:00Z")}}});
    if(v.number===99)send({data:{repository:{issue:null}}});
  `);
  const [duplicate, relabeled, independent] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(duplicate.status, "waiting", duplicate.message);
  assert.match(duplicate.message, /重复/);
  assert.equal(relabeled.status, "waiting", relabeled.message);
  assert.match(relabeled.message, /分页期间/);
  assert.equal(relabeled.hold.problem, "issue");
  assert.equal(duplicate.hold.problem, "issue");
  assert.deepEqual(JSON.parse(f.cli("status", "--attention", "--json")), [duplicate, relabeled]);
  assert.equal(independent.version, 1);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [34],
  );
  f.gh(`
    if(request.query.includes("SelectedIssues"))send(pages([issue(32),issue(33),issue(34)]));
    if([32,33,34].includes(request.variables.number))send({data:{repository:{issue:issue(request.variables.number)}}});
  `);
  const [a, b, c] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.deepEqual([a.version, b.version, c.version], [1, 1, 1]);
});

for (const rewrite of ["insteadOf", "pushInsteadOf"]) {
  test("GitHub validates the effective " + rewrite + " destination before reading issues", (t) => {
    const f = githubLab(t);
    f.gh(fakeApi);
    const url = f.git("config", "--get", "remote.origin.url");
    f.git("config", "url." + f.remote + "." + rewrite, url);
    assert.equal(f.git("remote", "get-url", "--push", "origin"), f.remote);
    const blocked = f.invoke("sync", "--json");
    assert.equal(blocked.status, 1, blocked.stdout);
    assert.match(JSON.parse(blocked.stderr).error, /远端.*不匹配/);
    assert.equal(existsSync(join(f.root, "queries")), false);
    assert.deepEqual(JSON.parse(f.cli("status", "--json")), []);
  });
}

test("a GitHub protocol rewrite within the configured repository is accepted", (t) => {
  const f = githubLab(t);
  f.gh(fakeApi);
  f.git("config", "url.git@github.com:.insteadOf", "https://github.com/");
  f.git("remote", "set-url", "origin", "https://github.com/dev/notes.git");
  assert.equal(f.git("remote", "get-url", "origin"), "git@github.com:dev/notes.git");
  const [issue] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(issue.status, "queued", issue.message);
});

test("a worktree-specific push override never redirects a validated GitHub task", (t) => {
  const f = ghFlow(t);
  f.git("config", "extensions.worktreeConfig", "true");
  const [plan] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(plan.phase, "implement", plan.message);
  const other = join(f.root, "other.git");
  f.git("init", "-q", "--bare", "-b", "main", other);
  f.git("-C", plan.worktree, "config", "--worktree", "remote.origin.pushurl", other);
  assert.equal(f.git("remote", "get-url", "--push", "origin"), "git@github.com:dev/notes.git");
  assert.equal(f.git("-C", plan.worktree, "remote", "get-url", "--push", "origin"), other);
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(f.git("ls-remote", "--heads", other), "");
  assert.equal(held.status, "incomplete");
  assert.match(held.message, /远端.*不匹配/);
  assert.equal(held.pull, undefined);
  assert.equal(f.git("ls-remote", "--heads", f.remote, "refs/heads/" + plan.branch), "");
  assert.equal(existsSync(join(f.root, "created")), false);
  f.git("-C", plan.worktree, "config", "--worktree", "--unset", "remote.origin.pushurl");
  f.cli("retry", "7");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.head, held.head);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("GitHub form dependencies and native blockers require each linked PR on the target branch", (t) => {
  const f = githubLab(t);
  const form = "### Dependencies\n\n- [x] #3\n- [ ] #4\n\n### Related\n- #5";
  const setMerges = (phase: number) =>
    f.gh(`
    if(args[0]==="api" && args[1]==="graphql"){
      if(request.query.includes("SelectedIssues"))
        send(pages([{...issue(13,[2]),body:${JSON.stringify(form)}},issue(14)]));
      const n=request.variables.number;
      if([2,3,4].includes(n)){
        const mergedAt=n===3 && ${phase}===0?null:"2026-10-01T08:04:15Z";
        const baseRefName=n===4 && ${phase}<2?"release":"main";
        const merged={baseRefName,mergedAt,repository:{nameWithOwner:"dev/notes"}};
        send({data:{repository:{issue:issue(n,[],[merged],"CLOSED")}}});
      }
    }
  `);
  const sync = (i: number) => {
    setMerges(i);
    const [b, c] = JSON.parse(f.cli("sync", "--json"));
    assert.equal(c.status, "queued");
    assert.deepEqual(b.dependencies, [2, 3, 4]);
    assert.equal(b.issue.body, form);
    return b;
  };
  const blocked = sync(0);
  assert.equal(blocked.status, "waiting");
  assert.match(blocked.message, /#13 → #3/);
  assert.match(blocked.message, /#13 → #4/);
  const partial = sync(1);
  assert.equal(partial.status, "waiting");
  assert.doesNotMatch(partial.message, /#13 → #3/);
  assert.match(partial.message, /#13 → #4/);
  assert.equal(sync(2).status, "queued");
  const queries = readFileSync(join(f.root, "queries"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    queries.some((q) => q.variables.number === 5),
    false,
  );
});

for (const change of ["issue", "head", "base"] as const) {
  test(
    "a change to the " +
      change +
      " during a later CI poll withdraws existing readiness in the same sync",
    (t) => {
      const f = ghFlow(t);
      if (change === "base") f.configure({ strictBaseRevalidation: true });
      const [ready] = JSON.parse(f.cli("run", "--json"));
      assert.equal(ready.status, "ready", ready.message);
      const file = join(f.root, "pr.json");
      const next = change === "head" ? ready.head : ready.base;
      const ref = "refs/heads/" + (change === "head" ? ready.branch : "main");
      const commit = f.git(
        "commit-tree",
        f.git("rev-parse", next + "^{tree}"),
        "-p",
        next,
        "-m",
        "intervening revision",
      );
      f.git("push", "-q", "origin", commit + ":refs/heads/staging");
      const update =
        change === "issue"
          ? 'fs.writeFileSync(root+"/edited","1");'
          : 'require("node:child_process").execFileSync("git",["--git-dir",root+"/remote.git","update-ref",' +
            JSON.stringify(ref) +
            "," +
            JSON.stringify(commit) +
            "," +
            JSON.stringify(next) +
            '],{stdio:"ignore"});';
      f.gh(
        fakeApi
          .replace(
            "send(pages([issue(7)]));",
            'const node=issue(7);if(fs.existsSync(root+"/edited"))node.body="Edited during CI";send(pages([node]));',
          )
          .replace(
            'if(args[0]==="pr"&&args[1]==="checks"){',
            'if(args[0]==="pr"&&args[1]==="checks"){' + update,
          ),
      );
      const [stale] = JSON.parse(f.cli("sync", "--json"));
      assert.equal(stale.status, "queued", stale.message);
      assert.equal(stale.phase, change === "issue" ? "assess" : "check");
      assert.equal(stale.review, undefined);
      assert.equal(stale.ci, undefined);
      assert.equal(stale.verification, undefined);
      assert.equal(stale.repairs, 0);
      assert.equal(stale.pull.draft, true);
      assert.equal(stale.pull.number, ready.pull.number);
      const draft = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(draft.draft, true);
      assert.doesNotMatch(draft.body, /待人工合并/);
      if (change === "issue") assert.equal(stale.issue.body, "Edited during CI");
      if (change === "head") assert.equal(stale.incoming, commit);
      assert.equal(f.requests().length, 4);
    },
  );
}

for (const point of ["first", "promotion", "poll"] as const)
  test(
    "a temporary CI outage at " +
      point +
      " keeps a draft and recovers without repeating the local checks",
    (t) => {
      const f = ghFlow(t);
      if (point === "poll") {
        const [first] = JSON.parse(f.cli("run", "--json"));
        assert.equal(first.status, "ready", first.message);
      }
      const atPolicy = point === "first";
      const hook = atPolicy
        ? 'if(request.query.includes("RequiredChecks"))'
        : 'if(args[0]==="pr"&&args[1]==="checks"){';
      const temporary = atPolicy
        ? 'fs.writeSync(2,"gh: HTTP 503: service unavailable");process.exit(1);'
        : point === "promotion"
          ? 'if(!pr.draft){fs.writeSync(2,"gh: TLS handshake timeout");process.exit(1);}'
          : 'fs.writeSync(2,"gh: HTTP 429: too many requests");process.exit(1);';
      f.gh(
        fakeApi.replace(hook, atPolicy ? hook + "{" + temporary + "}" + hook : hook + temporary),
      );
      const [waiting] = JSON.parse(f.cli(point === "poll" ? "sync" : "run", "--json"));
      assert.equal(waiting.status, "pending", waiting.message);
      assert.equal(waiting.phase, "gate");
      assert.match(waiting.message, /等待下轮同步/);
      assert.equal(waiting.repairs, 0);
      assert.equal(waiting.pull.draft, true);
      assert.doesNotMatch(waiting.pull.body, /待人工合并/);
      assert.equal(waiting.ci, undefined);
      if (point !== "promotion") {
        const [same] = JSON.parse(f.cli("run", "--json"));
        assert.equal(same.status, "pending");
        assert.equal(same.revision, waiting.revision);
      }
      f.gh(fakeApi);
      const [ready] = JSON.parse(f.cli("run", "--json"));
      assert.equal(ready.status, "ready", ready.message);
      assert.equal(ready.ci.head, ready.head);
      assert.equal(ready.pull.number, waiting.pull.number);
      assert.equal(ready.checks.items[0].dir, waiting.checks.items[0].dir);
      assert.equal(ready.verification.dir, waiting.verification.dir);
      assert.equal(ready.review.dir, waiting.review.dir);
      assert.equal(f.requests().length, 4);
      assert.equal(readFileSync(join(f.root, "created"), "utf8"), "1");
    },
  );

test("permanent CI access errors pause for the operator and drop any earlier success", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready");
  f.gh(
    fakeApi.replace(
      'if(args[0]==="pr"&&args[1]==="checks"){',
      '$&fs.writeSync(2,"gh: HTTP 403: forbidden");process.exit(1);',
    ),
  );
  const [held] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(held.status, "incomplete", held.message);
  assert.match(held.message, /403/);
  assert.equal(held.ci, undefined);
  assert.equal(held.pull.draft, true);
  assert.equal(held.repairs, 0);
  f.gh(fakeApi);
  assert.equal(JSON.parse(f.cli("run", "--json"))[0].status, "incomplete");
  f.cli("retry", "7");
  assert.equal(JSON.parse(f.cli("run", "--json"))[0].status, "ready");
  assert.equal(f.requests().length, 4);
});

test("a successful GitHub push with a custom fetch mapping leaves the owner's local branch untouched", (t) => {
  const f = ghFlow(t);
  const start = f.git("rev-parse", "main");
  f.git("branch", "personal-issue-7", start);
  const spec = "+refs/heads/ronde/*:refs/heads/personal-*";
  f.git("config", "--replace-all", "remote.origin.fetch", spec);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
  assert.notEqual(ready.head, start);
  assert.equal(f.git("rev-parse", "personal-issue-7"), start);
  assert.equal(f.git("config", "--get-all", "remote.origin.fetch"), spec);
});

for (const mode of ["alias", "rewrite"] as const) {
  test("custom tracking keeps a second GitHub URL " + mode + " from redirecting a push", (t) => {
    const f = ghFlow(t);
    const other = join(f.root, "unnamed.git");
    f.git("init", "--bare", "-b", "main", other);
    const url = "git@github.com:dev/notes.git";
    f.git(
      "config",
      "--replace-all",
      "remote.origin.fetch",
      "+refs/heads/ronde/*:refs/heads/personal-*",
    );
    if (mode === "alias") {
      f.git("config", "remote." + url + ".url", other);
      assert.equal(f.git("remote", "get-url", "--push", url), other);
    } else {
      f.git("remote", "set-url", "origin", "https://github.com/dev/notes.git");
      f.git("config", "url.git@github.com:.insteadOf", "https://github.com/");
      f.git("config", "url." + other + ".pushInsteadOf", url);
    }
    assert.equal(f.git("remote", "get-url", "--push", "origin"), url);
    const [held] = JSON.parse(f.cli("run", "--json"));
    assert.equal(f.git("ls-remote", "--heads", other), "");
    assert.equal(f.git("ls-remote", "--heads", f.remote, "refs/heads/" + held.branch), "");
    assert.equal(held.status, "incomplete", held.message);
    assert.match(held.message, /推送地址/);
    assert.equal(held.pull, undefined);
  });
}

test("CI action, timeout, stale, startup and service errors pause a ready PR without invoking repair", (t) => {
  const f = ghFlow(t);
  const [ready] = JSON.parse(f.cli("run", "--report", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  for (const [state, bucket] of [
    ["ACTION_REQUIRED", "fail"],
    ["TIMED_OUT", "fail"],
    ["STALE", "pending"],
    ["STARTUP_FAILURE", "pending"],
    ["ERROR", "fail"],
    ["NEUTRAL", "skipping"],
    ["SKIPPED", "skipping"],
    ["UNRECOGNIZED", "pass"],
    ["FAILURE", "pass"],
  ] as const) {
    f.gh(
      fakeApi.replace(
        'state:"SUCCESS",bucket:"pass"',
        'state:"' + state + '",bucket:"' + bucket + '"',
      ),
    );
    const [blocked] = JSON.parse(f.cli("run", "--report", "--json"));
    assert.equal(blocked.status, "incomplete", state + " · " + blocked.message);
    assert.equal(blocked.pull.draft, true);
    assert.equal(blocked.pull.number, ready.pull.number);
    assert.doesNotMatch(blocked.pull.body, /待人工合并/);
    assert.ok(blocked.message.includes(state), blocked.message);
    assert.equal(blocked.ci.items[0].state, state);
    assert.equal(blocked.repairs, 0);
    assert.equal(blocked.feedback, undefined);
    assert.equal(blocked.verification.dir, ready.verification.dir);
    assert.equal(f.requests().length, 4);
    assert.match(f.cli("show", "7"), /远端必需检查 · 0 \/ 1 通过/);
    const page = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
    assert.ok(page.includes(state));
    assert.ok(page.includes("远端必需检查 · 0 / 1 通过"));
    f.cli("retry", "7");
  }
  f.gh(fakeApi);
  const [final] = JSON.parse(f.cli("run", "--json"));
  assert.equal(final.status, "ready", final.message);
  assert.equal(final.pull.number, ready.pull.number);
  assert.equal(final.verification.dir, ready.verification.dir);
  assert.equal(final.repairs, 0);
  assert.equal(f.requests().length, 4);
});

test("a symbolic tracking ref cannot turn a GitHub push into an update of a personal branch", (t) => {
  const f = ghFlow(t);
  const before = f.git("rev-parse", "main");
  f.git("branch", "owner-notes", before);
  const ref = "refs/remotes/origin/ronde/issue-7";
  f.git("symbolic-ref", ref, "refs/heads/owner-notes");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.notEqual(ready.head, before);
  assert.equal(f.git("--git-dir=" + f.remote, "rev-parse", ready.branch), ready.head);
  assert.equal(f.git("rev-parse", "owner-notes"), before);
  assert.equal(f.git("symbolic-ref", ref), "refs/heads/owner-notes");
});

test("GitHub label removal between intake and the first prompt pauses just the withdrawn Issue", (t) => {
  const f = githubLab(t);
  f.gh(`
    if(request.query.includes("SelectedIssues"))send(pages([issue(77),issue(78)]));
    const n=request.variables.number;
    if(n===77||n===78){
      const item=issue(n);
      if(n===77)item.labels.nodes=[];
      send({data:{repository:{issue:item}}});
    }
  `);
  const [paused, independent] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(paused.status, "paused", paused.message);
  assert.equal(paused.tokens, 0);
  assert.equal(paused.version, 0);
  assert.equal(independent.version, 1);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [78],
  );
  f.gh(`
    if(request.query.includes("SelectedIssues"))send(pages([issue(77),issue(78)]));
    if(request.variables.number)send({data:{repository:{issue:issue(request.variables.number)}}});
  `);
  const [planned] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(planned.version, 1);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [78, 77],
  );
});
