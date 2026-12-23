// Large backlog of labelled, blocked work. Only the independent tasks
// should acquire worktrees, launch sessions, publish and receive proof.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { hydrateTaskRow } from "../../src/store.ts";
import { green, review, verification, worker } from "../actors.ts";
import { enableVerify, entrypoint, lab, ticket } from "../fixture.ts";

const count = Number(process.argv[2] ?? 1000);
const active = Number(process.argv[3] ?? 12);
const watch = process.argv.includes("--watch");
assert.ok(Number.isSafeInteger(count) && count >= 3 && count <= 5000);
assert.ok(Number.isSafeInteger(active) && active >= 1 && active <= 100);

test("a large blocked backlog cannot starve independent work or cause repeated dispatch", (t) => {
  const before = Array.from({ length: count }, (_, i) =>
    ticket(i + 1, {
      body: "Original issue " + (i + 1) + "\n" + "Keep previous behavior. ".repeat(44),
      dependencies: [i % 3 === 0 ? i + 1 : i % 3 === 1 ? count + active + 1 : count + active + 2],
    }),
  );
  const ready = Array.from({ length: active }, (_, i) => ticket(count + i + 1));
  const closed = ticket(count + active + 2, { labels: [], state: "closed" });
  const f = lab(t, [...before, ...ready, closed], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const usage = join(f.root, "usage.json");
  const run = (...args: string[]) => {
    const start = performance.now();
    const entry = pathToFileURL(entrypoint).href;
    const watchProgress = !args.includes("--watch")
      ? ""
      : `
    import { DatabaseSync } from "node:sqlite";
    import { existsSync,statSync } from "node:fs";
    const db = new DatabaseSync(${JSON.stringify(join(f.data, "state.sqlite"))},{readOnly:true});
    db.exec("PRAGMA busy_timeout=5000");
    const tasks=db.prepare("SELECT count(*) AS n FROM tasks WHERE number>? AND status='ready'");
    const report=${JSON.stringify(join(f.data, "reports", "overview.html"))};
    let previous=0;
    const observe=()=>{
      if(!existsSync(report))return;
      const {size,ino}=statSync(report);
      if(ino!==previous){ snapshots++;bytes+=size;previous=ino; }
    };
    const tick=setInterval(()=>{
      observe();
      if(tasks.get(${count}).n===${active}){
        clearInterval(tick);
        db.close();
        process.kill(process.pid,"SIGTERM");
      }
    },100);
    tick.unref();
    process.on("exit",observe);
    `;
    const bootstrap = `
    import {writeFileSync} from "node:fs";
    let snapshots=0,bytes=0;
    ${watchProgress}
    process.on("exit",()=>writeFileSync(${JSON.stringify(usage)},JSON.stringify({...process.resourceUsage(),snapshots,bytes})));
    process.argv=[process.execPath,"ronde",...${JSON.stringify(args)}];
    await import(${JSON.stringify(entry)});
   `;
    const path = join(f.root, "command.log");
    const fd = openSync(path, "w");
    try {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", bootstrap], {
        cwd: f.repo,
        env: f.env,
        stdio: ["ignore", fd, fd],
        timeout: 180000,
      });
      assert.equal(child.status, 0, child.error?.message ?? readFileSync(path, "utf8").slice(-512));
      const { userCPUTime, systemCPUTime, maxRSS, snapshots, bytes } = JSON.parse(
        readFileSync(usage, "utf8"),
      );
      t.diagnostic(
        [
          args.join(" "),
          Math.round(performance.now() - start) + " ms elapsed",
          Math.round((userCPUTime + systemCPUTime) / 1000) + " ms controller CPU",
          maxRSS + " KiB maxRSS",
          ...(snapshots ? [snapshots + " observed reports", bytes + " report bytes"] : []),
        ].join(" · "),
      );
    } finally {
      closeSync(fd);
    }
  };
  run("sync", "--active");
  run("run", "--active", "--report", ...(watch ? ["--watch"] : []));
  const page = join(f.data, "reports", "overview.html");
  const checkReport = readFileSync(page, "utf8");
  assert.ok(checkReport.includes("循环依赖"));
  assert.ok(checkReport.includes("引用缺失"));
  assert.ok(checkReport.includes("等待前置 PR"));
  assert.equal(checkReport.match(/<article\b/g)?.length, count + active);
  t.diagnostic("report " + statSync(page).size + " bytes");
  run("run", "--active");
  const requests = f.requests();
  assert.equal(requests.length, active * 4);
  assert.ok(requests.every((r) => r.issue.number > count));
  assert.equal(readdirSync(join(f.forge, "pulls")).length, active);
  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 0);
    const tasks = db.prepare("SELECT * FROM tasks ORDER BY number").all();
    assert.equal(tasks.length, count + active);
    for (const row of tasks) {
      const task = hydrateTaskRow(
        db,
        String(row.repo),
        row as unknown as Parameters<typeof hydrateTaskRow>[2],
      );
      if (task.issue.number <= count) {
        assert.equal(task.status, "waiting", task.message);
        assert.equal(task.version, 0);
        assert.equal(existsSync(task.worktree), false);
      } else {
        assert.equal(task.status, "ready", task.message);
        assert.equal(task.head, task.verification?.head);
        assert.equal(task.pull?.draft, false);
      }
    }
  } finally {
    db.close();
  }
});
