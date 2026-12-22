// Exercise the actual offline tarball on an isolated SQLite ledger and Git
// remote. The only process killed is a watcher spawned by this fixture.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Task } from "../../src/model.ts";
import { installPackage } from "../integration/install.ts";
import { enableVerify, lab, ticket } from "../fixture.ts";
import { visual } from "../actors.ts";

const earlyRules = process.argv.includes("--early-rules");
const callsPerTask = earlyRules ? 8 : 9;
const cycles = Number(process.argv[2] ?? 2);
const seconds = Number(process.argv[3] ?? 1);
assert.ok(Number.isSafeInteger(cycles) && cycles > 0 && cycles <= 200);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 300);

function put(path: string, value: unknown) {
  writeFileSync(path + ".next", JSON.stringify(value));
  renameSync(path + ".next", path);
}

test("installed watchers hand off a live implementation, an approval and a missing verification environment", async (t) => {
  const { bin, env } = installPackage(t);
  const f = lab(
    t,
    [],
    {
      pollSeconds: seconds,
      timeoutSeconds: 90,
      checks: [
        {
          name: "selected colors",
          command: [
            process.execPath,
            "-e",
            `const fs=require('node:fs'), rows=fs.readFileSync('README.md','utf8').trim().split('\\n');if(rows.shift()!=='initial'||!rows.length||!rows.every((r,i)=>r==='Item '+(i+1)+' '+(i%2?'冷色':'暖色')))process.exit(1);`,
          ],
        },
      ],
    },
    bin,
  );
  Object.assign(f.env, { HOME: env.HOME, TMPDIR: env.TMPDIR });
  delete f.env.NODE_PATH;
  delete f.env.NODE_OPTIONS;
  f.configure({ worktreeRoot: join(f.root, "Pat's inbox 任务") });
  enableVerify(f);
  f.setup(`
    draft.questions=["Keep old shortcut?"];
    ${visual}
    const n=issue.number;
    const chosen=n%2?"暖色":"冷色";
    const expected="Item "+n+" "+chosen;
    if(request.spec?.version!==3||request.spec?.answers[0]?.answer!=="Keep it"||request.spec?.choice?.label!==chosen) throw Error("lost decision");
    if(stage==="implement"){
      appendFileSync("README.md",expected+"\\n");
      writeFileSync(trace+".writing"+n,"",{flag:"wx"});
      const {setTimeout:wait}=await import("node:timers/promises");
      for(let i=0;!existsSync(trace+".release"+n);i++) {
        if(i>=3000)throw Error("live watcher did not hand off");
        await wait(20);
      }
      reply({summary:"Recorded "+expected,gaps:[],needsRuleUpdate:${earlyRules}});
    }
    const contents=readFileSync("README.md","utf8");
    if(contents.split("\\n").filter(line=>line===expected).length!==1)throw Error("duplicated or missing implementation");
    const ok={status:"passed",gaps:[],summary:expected,findings:[],risks:[]};
    if(stage==="review")reply({...ok,probes:[{steps:"grep for the selected color",expected,actual:contents.trim().split("\\n").at(-1)}],features:["profile"]});
    if(stage==="maintain"){
      if(${earlyRules} && request.ruleRequest?.summary!=="Recorded "+expected) throw Error("lost handoff");
      const path=".agents/skills/verify-readme/SKILL.md";
      const rule = readFileSync(path,"utf8").trim();
      writeFileSync(path,rule+" Verify "+expected+".\\n");
      reply({summary:"Update selected color rule",gaps:[],changes:[{path,requirementIds:["V1","A1"],description:expected,relaxes:false}]});
    }
    if(stage==="verify"){
      if(!request.skill.content.includes("Verify "+expected+"."))throw Error("missing accepted rule");
      if(!existsSync(trace+".login"+n)) reply({...ok,status:"incomplete",gaps:["test login missing"],items:[]});
      reply({...ok,items:request.requirements.map(({id})=>({id,status:"passed",method:"inspect README",observed:expected,evidence:contents.trim()}))});
    }
  `);
  f.cli("sync");
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const settled = db.prepare(
    "SELECT document FROM tasks WHERE number=? AND NOT EXISTS (SELECT 1 FROM leases WHERE number=tasks.number)",
  );
  const errors = join(f.root, "errors.log");
  let index = 0;
  const start = () => {
    const log = join(f.root, "watch-" + ++index + ".jsonl");
    const out = openSync(log, "w");
    const err = openSync(errors, "a");
    try {
      const watcher = spawn(bin, ["run", "--watch", "--json", "--report", "--active"], {
        cwd: f.repo,
        env: f.env,
        stdio: ["ignore", out, err],
      });
      const exited = once(watcher, "exit");
      const stop = async (signal: "SIGTERM" | "SIGKILL") => {
        watcher.kill(signal);
        const result = await exited;
        assert.deepEqual(
          result,
          signal === "SIGKILL" ? [null, "SIGKILL"] : [0, null],
          readFileSync(errors, "utf8"),
        );
      };
      return { watcher, log, stop };
    } finally {
      closeSync(out);
      closeSync(err);
    }
  };
  let controller: ReturnType<typeof start> | undefined;
  const until = async <A>(description: string, read: () => A | undefined) => {
    const limit = Date.now() + seconds * 3500 + 30000;
    for (;;) {
      const watcher = controller?.watcher;
      assert.ok(
        watcher && watcher.exitCode === null && watcher.signalCode === null && Date.now() < limit,
        description + " " + readFileSync(errors, "utf8"),
      );
      const value = read();
      if (value !== undefined) return value;
      await wait(Math.min(2000, seconds * 90));
    }
  };
  const phase = (n: number, status: Task["status"], phase: Task["phase"]) =>
    until(n + " " + status + " " + phase, () => {
      const row = settled.get(n);
      if (!row) return;
      const task = JSON.parse(String(row.document)) as Task;
      if (task.status === status && task.phase === phase) return task;
      if (["incomplete", "manual"].includes(task.status)) assert.fail(task.message);
      return undefined;
    });
  let active = 0;
  try {
    for (let n = 1; n <= cycles; n++) {
      const id = String(n);
      active = n;
      put(join(f.forge, "issues.json"), [ticket(n)]);
      controller ??= start();
      const choice = await phase(n, "decision", "implement");
      assert.equal(choice.version, 1);
      assert.ok(readFileSync(choice.preview!, "utf8").includes("ronde choose " + n));
      f.cli("answer", id, "--version", "1", "--add-minutes", ".5", "--", "Keep it");
      f.cli("choose", id, n % 2 ? "1" : "2", "--version", "2", "--add-minutes", ".25");
      await until("implementation", () =>
        existsSync(f.trace + ".writing" + n) ? true : undefined,
      );
      await controller.stop("SIGKILL");
      controller = start();
      await until("running orphan", () =>
        readFileSync(controller!.log, "utf8").includes('"running":true') ? true : undefined,
      );
      const during = JSON.parse(f.cli("show", id, "--json"));
      assert.ok(during.running && during.pending && during.phase === "implement");
      assert.equal(during.recovery, "detached");
      writeFileSync(f.trace + ".release" + n, "");
      const proposed = await phase(n, "decision", "maintain");
      const token = proposed.proposal?.approval;
      assert.ok(token);
      if (earlyRules) {
        assert.equal(proposed.pull, undefined);
        assert.equal(proposed.checks, undefined);
        assert.equal(proposed.review, undefined);
        assert.equal(f.git("--git-dir", f.remote, "branch", "--list", proposed.branch), "");
      } else assert.ok(proposed.pull?.draft);
      await controller.stop("SIGTERM");
      controller = undefined;
      f.cli("approve", id, token, "--add-minutes", "1");
      controller = start();
      const paused = await phase(n, "incomplete", "verify");
      assert.match(paused.message, /test login missing/);
      assert.equal(paused.repairs, 0);
      assert.equal(paused.head, proposed.proposal!.candidate);
      assert.notEqual(paused.review?.dir, proposed.review?.dir);
      assert.ok(paused.maintenance?.approvedAt);
      assert.equal(paused.ruleRequest, undefined);
      assert.equal(paused.pull?.draft, true);
      if (!earlyRules) assert.equal(paused.pull?.number, proposed.pull!.number);
      writeFileSync(f.trace + ".login" + n, "");
      f.cli("retry", id, "--revision", String(paused.revision), "--add-minutes", ".25");
      const ready = await phase(n, "ready", "gate");
      assert.equal(ready.trial?.humanMinutes, 2);
      assert.equal(ready.pull?.draft, false);
      assert.equal(ready.pull?.number, paused.pull?.number);
      assert.equal(ready.head, ready.pull?.head);
      assert.equal(ready.head, ready.verification?.head);
      assert.equal(ready.verification?.status, "passed");
      assert.equal(ready.verification?.items.find((i) => i.id === "D1")?.status, "passed");
      assert.equal(ready.verification?.items.find((i) => i.id === "V1")?.status, "passed");
      assert.equal(f.git("rev-list", "--count", "main.." + ready.branch), "2");
      assert.equal(ready.base, f.git("rev-parse", "main"));
      f.git("merge", "--ff-only", ready.branch);
      f.git("push", "-q", "origin", "main");
      put(join(f.forge, "pulls", n + ".json"), {
        ...ready.pull,
        state: "merged",
        mergedAt: new Date().toISOString(),
      });
      const merged = await phase(n, "done", "gate");
      assert.equal(merged.mergeWarning, undefined);
      assert.equal(merged.repairs, 0);
      assert.equal(merged.unknownUsage, 0);
      const work = f.requests().filter((r) => r.issue.number === n);
      assert.deepEqual(
        work.map((r) => r.stage),
        [
          "assess",
          "reframe",
          "sharpen",
          "implement",
          ...(earlyRules ? [] : ["review"]),
          "maintain",
          "review",
          "verify",
          "verify",
        ],
      );
      assert.equal(merged.tokens, work.length * 17);
      f.cli(
        "record",
        id,
        "--revision",
        String(merged.revision),
        "--baseline",
        "10",
        "--regression",
        "no",
      );
      console.log(
        new Date().toISOString() +
          " · handoff " +
          n +
          "/" +
          cycles +
          " · " +
          index +
          " controllers · " +
          n * callsPerTask +
          " sessions · " +
          n +
          " merged",
      );
    }
    await controller!.stop("SIGTERM");
    controller = undefined;
    const stats = JSON.parse(f.cli("metrics", "--json"));
    assert.equal(stats.merged, cycles);
    assert.equal(stats.observed, cycles);
    assert.equal(stats.paired, cycles);
    assert.equal(stats.savedMinutes, 8 * cycles);
    assert.equal(stats.usage.tokens, cycles * callsPerTask * 17);
    const audit = JSON.parse(f.cli("audit", "--json"));
    assert.equal(audit.records, cycles * 4);
    assert.equal(audit.files, cycles * 27);
    assert.equal(audit.legacyReceipts, 0);
    assert.equal(audit.empty + audit.affected, 0);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM versions").get()?.n, cycles * 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 0);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(readFileSync(errors, "utf8"), "");
  } finally {
    if (active) writeFileSync(f.trace + ".release" + active, "");
    if (controller && !controller.watcher.signalCode && controller.watcher.exitCode === null)
      await controller.stop("SIGTERM");
    db.close();
  }
});
