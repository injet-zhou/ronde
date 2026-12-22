// Fault-injection exercise against the real CLI, SQLite, worktree and bare
// remote. Every command and hook independently kills its own test controller.
// A durable marker prevents another signal at the same boundary.
import { strict as assert } from "node:assert";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Task } from "../../src/model.ts";
import { maintenance, review, verification, visual } from "../actors.ts";
import { controlledRun, enableVerify, lab, ticket } from "../fixture.ts";

test("one visual PR survives successive real controller kills, a repair and an approved rule edit", async (t) => {
  const coordinator = process.argv.includes("--coordinator");
  const f = lab(t, [ticket(501)], coordinator ? { coordinator: { mode: "adaptive" } } : {});
  enableVerify(f);
  const inject = join(f.root, "inject.mjs");
  const check = join(f.root, "check.mjs");
  const trace = join(f.root, "interrupted");
  writeFileSync(
    inject,
    `
   import {appendFileSync,existsSync,writeFileSync} from "node:fs";
   import {execFileSync} from "node:child_process";
   export function interrupt(point) {
     const owner=Number(process.env.TEST_CLI_OWNER);
     if(!Number.isSafeInteger(owner)||owner<=1)throw Error("missing test owner");
     const ref=point==="post-receive"?"refs/heads/ronde/issue-501":"HEAD";
     const head=execFileSync("git",["rev-parse",ref],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
     const trace=${JSON.stringify(trace)};
     const marker=trace+"-"+point+"-"+head;
     if(existsSync(marker))return;
     writeFileSync(marker,"",{flag:"wx"});
     appendFileSync(trace,point+" "+head+"\\n");
     process.kill(owner,"SIGKILL");
   }
   if(process.argv[2]?.startsWith("post-")) interrupt(process.argv[2]);
 `,
  );
  writeFileSync(
    check,
    `
   import {readFileSync,appendFileSync} from "node:fs";
   import {interrupt} from "./inject.mjs";
   const kind=process.argv[2];
   appendFileSync(${JSON.stringify(check + ".log")},kind+"\\n");
   interrupt(kind);
   if(kind==="test"&&!readFileSync("README.md","utf8").includes("ready")){
     console.error("expected a ready item");
     process.exit(1);
   }
 `,
  );
  f.configure({
    checks: ["setup", "test"].map((name) => ({
      name,
      kind: name === "setup" ? "setup" : "check",
      command: [process.execPath, check, name],
    })),
  });
  for (const name of ["post-checkout", "post-commit", "post-merge", "post-receive"]) {
    const file = join(name === "post-receive" ? f.remote : join(f.repo, ".git"), "hooks", name);
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    writeFileSync(
      file,
      "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(inject) + " " + name + "\n",
    );
    chmodSync(file, 0o700);
  }
  f.setup(
    `
    import {interrupt} from "./inject.mjs";
    interrupt(stage);
    if(stage==="implement"){
      if(request.spec.choice?.index!==2) throw Error("missing direction");
      const patch=request.repair?"ready":"unfinished";
      writeFileSync("README.md","initial\\n"+patch+"\\n");
      reply({summary:patch,gaps:[]});
    }
   ` +
      visual +
      review.replace("features:[]", 'features:["README"]') +
      maintenance.replace("appendFileSync", "writeFileSync") +
      verification,
  );
  type Row = Task & { running: boolean };
  const current = () => JSON.parse(f.cli("show", "501", "--json")) as Row;
  let choice = 0,
    approval = 0,
    crashes = 0;
  let task: Row | undefined;
  for (let i = 0; i < 40; i++) {
    const step = controlledRun(f, ...(coordinator && i === 0 ? ["--issue", "501"] : []));
    if (step.signal === "SIGKILL") crashes++;
    else assert.equal(step.status, 0, step.stderr);
    const until = Date.now() + 10000;
    task = current();
    while (task.running && Date.now() < until) {
      await wait(30);
      task = current();
    }
    assert.ok(!task.running, "test subprocess did not drain");
    if (task.status === "ready") break;
    if (task.status === "decision") {
      if (task.proposal?.approval) {
        assert.equal(++approval, 1);
        assert.equal(task.pull?.draft, true);
        f.cli("approve", "501", task.proposal.approval);
      } else {
        assert.equal(++choice, 1);
        assert.equal(task.version, 1);
        f.cli("choose", "501", "2", "--version", "1");
      }
    } else assert.equal(task.status, "queued", task.phase + " " + task.message);
  }
  const sequence = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[0]);
  assert.equal(task?.status, "ready", sequence.join(" "));
  assert.equal(sequence.length, crashes);
  assert.equal(choice, 1);
  assert.equal(approval, 1);
  assert.equal(task.repairs, 1);
  assert.equal(task.version, 2);
  assert.equal(task.pending, undefined);
  assert.ok(task.maintenance?.approvedAt);
  assert.equal(task.pull?.head, task.head);
  assert.equal(task.pull?.draft, false);
  assert.equal(task.checks?.head, task.head);
  assert.equal(task.review?.head, task.head);
  assert.equal(task.verification?.head, task.head);
  assert.deepEqual(readdirSync(join(f.forge, "pulls")), ["501.json"]);
  assert.equal(f.git("rev-list", "--count", "main.." + task.branch), "3");
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", task.branch), task.head);
  const stages = [
    "assess",
    "reframe",
    "sharpen",
    "implement",
    "implement",
    "review",
    "maintain",
    "review",
    "verify",
  ];
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    stages,
  );
  assert.equal(task.tokens, 17 * stages.length);
  assert.equal(task.unknownUsage, 0);
  assert.deepEqual(
    readFileSync(check + ".log", "utf8")
      .trim()
      .split("\n"),
    ["setup", "test", "setup", "test", "setup", "test"],
  );
  for (const [point, expected] of Object.entries({
    "post-checkout": 2,
    "post-commit": 3,
    "post-merge": 1,
    "post-receive": 2,
    setup: 3,
    test: 3,
  })) {
    assert.equal(sequence.filter((value) => value === point).length, expected, sequence.join(" "));
  }
  assert.equal(crashes, 23, sequence.join(" "));
  if (coordinator) {
    const { records, metrics, suspended } = JSON.parse(f.cli("coordinator", "501", "--json"));
    assert.ok(!suspended);
    const dispatches = records.filter((r: any) => r.dispatch);
    assert.ok(dispatches.some((r: any) => r.kind === "interrupted"));
    assert.equal(new Set(dispatches.map((r: any) => r.dispatch.id)).size, dispatches.length);
    assert.ok(dispatches.every((r: any) => r.receipt && r.binding.intent === "until-ready"));
    assert.equal(metrics.tokens, task.tokens);
    assert.equal(metrics.interventions, 2);
    assert.equal(metrics.missing, 0);
    assert.equal(JSON.parse(f.cli("audit", "501", "--json")).ok, true);
    t.diagnostic(
      dispatches.length +
        " unique coordinated dispatches, " +
        metrics.recovered +
        " verified recoveries",
    );
  }
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("SELECT count(*) AS count FROM leases").get()?.count, 0);
  } finally {
    db.close();
  }
  t.diagnostic(crashes + " verified SIGKILL restarts · " + sequence.join(" → "));
});
