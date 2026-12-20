import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { green, worker, review, verification } from "../actors.ts";
import { enableVerify, entrypoint, lab, ticket } from "../fixture.ts";
import type { Task } from "../../src/model.ts";

test("three competing controllers deliver 24 independent Issues with ten workers", async (t) => {
  const count = 24;
  const f = lab(
    t,
    Array.from({ length: count }, (_, i) => ticket(i + 1)),
    { checks: green },
  );
  enableVerify(f);
  assert.equal(f.readConfig().maxWorkers, 10);
  const timeline = join(f.root, "timeline");
  f.setup(
    `
    const timeline=${JSON.stringify(timeline)};
    const log=kind=>appendFileSync(timeline,kind+" "+issue.number+" "+stage+"\\n");
    log("start");
    process.on("exit",()=>log("end"));
    if(stage==="implement"){
      const arrived=()=>readFileSync(timeline,"utf8").split("\\n").filter(row=>/^start [0-9]+ implement$/.test(row)).length;
      const end=Date.now()+15000;
      while(arrived()<10){
        if(Date.now()>end) throw new Error("worker pool did not reach ten");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
      }
    }
 ` +
      worker +
      review +
      verification,
  );
  const controller = async (n: number) => {
    const out = join(f.root, "controller-" + n);
    const fd = openSync(out, "w");
    try {
      const child = spawn(process.execPath, [entrypoint, "run"], {
        cwd: f.repo,
        env: f.env,
        stdio: ["ignore", fd, fd],
        timeout: 120000,
      });
      const [code, signal] = await once(child, "exit");
      assert.equal(code, 0, String(signal) + " " + readFileSync(out, "utf8"));
    } finally {
      closeSync(fd);
    }
  };
  const results = await Promise.allSettled([controller(1), controller(2), controller(3)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const tasks = JSON.parse(f.cli("status", "--json")) as (Task & { running: boolean })[];
  assert.equal(tasks.length, count);
  assert.deepEqual(
    tasks
      .filter((task) => task.status !== "ready")
      .map((task) => [task.issue.number, task.status, task.message]),
    [],
  );
  const active = new Set<string>();
  let peak = 0;
  for (const line of readFileSync(timeline, "utf8").trim().split("\n")) {
    const [event, n] = line.split(" ");
    assert.ok(n);
    if (event === "start") {
      assert.equal(active.has(n), false, "two sessions on issue " + n);
      active.add(n);
      peak = Math.max(peak, active.size);
    } else assert.equal(active.delete(n), true);
  }
  assert.equal(peak, 10);
  assert.equal(active.size, 0);
  const requests = f.requests();
  assert.equal(requests.length, 4 * count);
  for (const task of tasks) {
    assert.ok(!task.running && !task.pending);
    assert.equal(task.pull?.head, task.head);
    assert.equal(task.pull?.draft, false);
    assert.deepEqual(
      requests.filter((r) => r.issue.number === task.issue.number).map((r) => r.stage),
      ["assess", "implement", "review", "verify"],
    );
    assert.equal(f.git("rev-list", "--count", "main.." + task.branch), "1");
    assert.equal(f.git("--git-dir", f.remote, "rev-parse", task.branch), task.head);
  }
  assert.equal(new Set(tasks.map((t) => t.worktree)).size, count);
  assert.equal(new Set(tasks.map((t) => t.head)).size, count);
  assert.equal(readdirSync(join(f.forge, "pulls")).length, count);
  assert.equal(f.git("status", "--porcelain"), "");
  t.diagnostic(
    "peak " +
      peak +
      " concurrent agents, " +
      requests.length +
      " unique sessions, " +
      count +
      " complete PRs",
  );
});
