// Reorder real user interventions on the same PR. Every run has a stable
// seed, so an unexpected transition can be replayed in an isolated repo.
import { strict as assert } from "node:assert";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { enableVerify, lab, ticket } from "../fixture.ts";
import type { Task } from "../../src/model.ts";

const cycles = Number(process.argv[2] ?? 2);
const seed = Number(process.argv[3] ?? 127);
assert.ok(Number.isSafeInteger(cycles) && cycles >= 1 && cycles <= 200);
assert.ok(Number.isSafeInteger(seed) && seed > 0 && seed < 0x80000000);
function order<T>(events: T[], start: number) {
  let random = start;
  const result = events.slice();
  for (let i = result.length - 1; i > 0; i--) {
    random = (random * 48271) % 2147483647;
    const j = random % (i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

test("repeated human interventions never leave old proof on a new PR revision", (t) => {
  const f = lab(t, []);
  enableVerify(f);
  const fail = join(f.root, "simulate-check-failure");
  const policy = (name: string) =>
    f.configure({
      checks: [
        {
          name,
          command: [
            process.execPath,
            "-e",
            `
      const fs=require("fs");
      const file=${JSON.stringify(fail)};
      if(fs.existsSync(file)&&fs.readFileSync(file,"utf8")==="fail"){
        fs.writeFileSync(file,"retry");console.error("fixture: invalid default");process.exit(1);
      }
      console.log("ok");
    `,
          ],
        },
      ],
    });
  policy("product");
  f.setup(`
    const file="item-"+issue.number+".txt";
    if(stage==="implement"){
      writeFileSync(file,issue.body+"\\n"+(request.feedback?"fixed":"initial")+"\\n");
      reply({summary:"update "+file,gaps:[]});
    }
    const content=existsSync(file)?readFileSync(file,"utf8"):"";
    const result={summary:"confirmed",gaps:[],risks:[],findings:[],status:"passed"};
    if(stage==="review"&&content.startsWith(issue.body))reply({...result,probes:[{steps:"cat "+file,expected:issue.body,actual:content}],features:[]});
    if(stage==="verify"&&content.startsWith(issue.body))reply({...result,items:request.requirements.map(({id})=>({id,status:"passed",method:"cat "+file,observed:content,evidence:content}))});
  `);
  const run = (cmd = "run") => JSON.parse(f.cli(cmd, "--active", "--json")) as Task[];
  const prPath = (n: number) => join(f.forge, "pulls", n + ".json");
  const put = (task: Task, patch: Partial<NonNullable<Task["pull"]>>) => {
    const path = prPath(task.issue.number);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }));
  };
  const merge = (task: Task) => {
    f.git("merge", "--ff-only", task.branch);
    f.git("push", "-q", "origin", "main");
    put(task, { state: "merged", mergedAt: new Date().toISOString() });
  };
  let eventCount = 0;
  for (let cycle = 0; cycle < cycles; cycle++) {
    const start = seed + cycle;
    const n = 2 * cycle + 1;
    const original = ticket(n);
    let source = original;
    const dependent = ticket(n + 1, { dependencies: [n] });
    const update = (labels = source.labels) => f.update([{ ...source, labels }, dependent]);
    update();
    const first = run()[0]!;
    let current = first;
    let note = "";
    let repairs = 0;
    const actions = {
      requirements() {
        source = ticket(n, { body: "Updated requirement " + n + "\n- [ ] preserve title" });
        update();
      },
      labels() {
        update([]);
        const task = run()[0]!;
        assert.equal(task.status, "paused", task.message);
        assert.equal(task.pull?.draft, true);
        update();
      },
      branch() {
        writeFileSync(join(current.worktree, "owner-" + n + ".txt"), "local edit\n");
        f.git("-C", current.worktree, "add", ".");
        f.git("-C", current.worktree, "commit", "-qm", "owner edit");
      },
      remote() {
        const dir = join(f.root, "second-owner-" + n);
        f.git("worktree", "add", "--detach", dir, current.head!);
        writeFileSync(join(dir, "other-" + n + ".txt"), "new commit from another checkout\n");
        f.git("-C", dir, "add", ".");
        f.git("-C", dir, "commit", "-qm", "second owner edit");
        f.git("-C", dir, "push", "-q", "origin", "HEAD:refs/heads/" + current.branch);
        f.git("worktree", "remove", dir);
      },
      upstream() {
        writeFileSync(join(f.repo, "upstream-" + n + ".txt"), "new base\n");
        f.git("add", ".");
        f.git("commit", "-qm", "advance upstream");
        f.git("push", "-q", "origin", "main");
      },
      humanNotes() {
        note = "Personal note #" + n + " — do not replace.\n\n";
        put(current, { body: note + current.pull!.body });
      },
      evidence() {
        assert.equal(current.verification?.status, "passed");
        appendFileSync(join(current.verification.dir, "report.json"), " ");
        const task = run("sync")[0]!;
        assert.equal(task.status, "incomplete");
        assert.equal(task.phase, "verify");
        assert.equal(task.pull?.draft, true);
        assert.equal(task.verification, undefined);
        f.cli("retry", String(n));
      },
      missingDependency() {
        f.cli("depend", String(n), "9000");
        const task = run()[0]!;
        assert.equal(task.status, "waiting", task.message);
        assert.equal(task.pull?.draft, true);
        assert.match(task.message, /#9000/);
        f.cli("depend", String(n), "9000", "--remove");
      },
      withdrawnDraft() {
        put(current, { draft: true });
        const task = run("sync")[0]!;
        assert.equal(task.status, "manual", task.message);
        f.cli("retry", String(n));
      },
      missingCheckout() {
        f.git("worktree", "remove", current.worktree);
        assert.equal(existsSync(current.worktree), false);
      },
      recheck() {
        // A changed policy invalidates the existing check receipt, including
        // one with a successful result on this exact SHA.
        policy("quality-" + n);
        writeFileSync(fail, "fail");
        repairs++;
      },
    };
    type Name = keyof typeof actions;
    const transitions = order(Object.keys(actions) as Name[], start);
    const verifyReady = (task: Task) => {
      assert.equal(task.status, "ready", task.message);
      assert.equal(task.pull?.number, 1000 + n);
      assert.equal(task.pull?.draft, false);
      assert.equal(task.issue.body, source.body);
      assert.equal(task.spec!.original.body, original.body);
      assert.equal(task.spec!.version, task.version);
      assert.equal(task.repairs, repairs);
      assert.equal(task.unknownUsage, 0);
      assert.equal(task.base, f.git("rev-parse", "main"));
      assert.equal(task.head, f.git("--git-dir", f.remote, "rev-parse", task.branch));
      assert.equal(task.pull!.head, task.head);
      assert.ok(task.pull!.body.startsWith(note));
      assert.match(task.pull!.body, /#### 验收证据/);
      assert.ok(task.pull!.body.includes(task.head!));
      assert.ok(task.pull!.body.includes(task.base!));
      assert.equal(f.git("-C", task.worktree, "status", "--porcelain"), "");
      for (const proof of [task.checks, task.review, task.verification]) {
        assert.equal(proof?.status, "passed");
        assert.equal(proof!.head, task.head);
        assert.equal(proof!.base, task.base);
        assert.equal(proof!.version, task.version);
      }
    };
    verifyReady(current);
    for (const action of transitions) {
      try {
        actions[action]();
        const [next, child] = run();
        verifyReady(next!);
        assert.equal(child!.status, "waiting");
        assert.equal(child!.head, undefined);
        if (["labels", "humanNotes", "withdrawnDraft"].includes(action)) {
          assert.equal(next!.verification!.dir, current.verification!.dir);
          assert.equal(next!.tokens, current.tokens);
        } else {
          assert.notEqual(next!.verification!.dir, current.verification!.dir);
        }
        current = next!;
        eventCount++;
      } catch (error) {
        t.diagnostic("Failed seed " + start + " at " + action + " in " + transitions.join(", "));
        throw error;
      }
    }
    assert.ok(current.version >= 3);
    assert.equal(current.tokens, f.requests().filter((r) => r.issue.number === n).length * 17);
    for (const key of ["owner", "other", "upstream"])
      assert.ok(existsSync(join(current.worktree, key + "-" + n + ".txt")), key);
    merge(current);
    const active = run();
    assert.equal(active.length, 1);
    const child = active[0]!;
    assert.equal(child.status, "ready", child.message);
    assert.equal(child.base, current.head);
    merge(child);
    assert.deepEqual(run("sync"), []);
    f.cli("record", String(n), "--minutes", "5", "--baseline", "18", "--regression", "no");
    console.log(
      new Date().toISOString() +
        " · seed " +
        start +
        " · " +
        eventCount +
        " transitions · " +
        (n + 1) +
        " merged",
    );
  }
  const summary = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(summary.merged, cycles * 2);
  assert.equal(summary.paired, cycles);
  assert.equal(summary.savedMinutes, cycles * 13);
  assert.equal(summary.usage.tokens, f.requests().length * 17);
  assert.ok(summary.tasks.every((item: { mergeWarning?: string }) => !item.mergeWarning));
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 0);
  } finally {
    db.close();
  }
});
