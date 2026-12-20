import { strict as assert } from "node:assert";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { load, locate } from "../src/config.ts";
import { queueReader } from "../src/ui-data.ts";
import { args } from "../src/args.ts";
import { local, ticket } from "./fixture.ts";

test("ui --live reads new tasks without creating a ledger, taking a write lock or cleaning leases", (t) => {
  const f = local(t, [ticket(1), ticket(2)]);
  const project = load(locate(f.repo));
  const path = join(f.data, "state.sqlite");
  const read = queueReader(project);
  assert.deepEqual(read().tasks, []);
  assert.equal(existsSync(path), false);
  f.cli("sync");
  const db = new DatabaseSync(path);
  try {
    const add = db.prepare(
      "INSERT INTO leases(repo,number,token,owner,stamp,kind) VALUES(?,?,?,?,?,'worker')",
    );
    add.run(project.repo, 1, "stale", 0, "");
    add.run(project.repo, 2, "live", process.pid, "");
    db.exec("BEGIN IMMEDIATE");
    const snapshot = read();
    assert.deepEqual(
      snapshot.tasks.map((t) => [t.id, t.running]),
      [
        [2, true],
        [1, false],
      ],
    );
    assert.ok(snapshot.health.lastSuccessAt);
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 2);
    db.exec("ROLLBACK");
    assert.equal(read().tasks, snapshot.tasks);
    db.prepare("DELETE FROM leases WHERE token='live'").run();
    const stopped = read();
    assert.ok(stopped.generation > snapshot.generation);
    assert.equal(stopped.tasks[0]?.running, false);
    assert.equal(stopped.tasks[1], snapshot.tasks[1]);
    f.configure({ label: "changed" });
    assert.throws(() => read(), /配置已变更/);
  } finally {
    db.close();
  }
});

test("ui rejects invalid ports before listening", (t) => {
  const f = local(t, []);
  assert.match(f.invoke("ui", "--port", "65536").stderr, /端口/);
  assert.match(f.invoke("ui", "--port", "-1").stderr, /--port/);
  assert.match(f.invoke("ui", "--port=12abc").stderr, /端口/);
  assert.match(f.invoke("ui", "--host=0.0.0.0").stderr, /--host/);
});

test("ui mode and project selection are explicit", () => {
  for (const mode of ["live", "manage", "example", "compare"]) {
    for (const other of ["live", "manage", "example", "compare"]) {
      if (other !== mode)
        assert.throws(() => args(["ui", "--" + mode, "--" + other]), /一种网页模式/);
    }
  }
  for (const mode of ["example", "compare"]) {
    for (const key of ["-C", "--config"])
      assert.throws(() => args(["ui", "--" + mode, key, "./test"]), /不使用指定/);
  }
  assert.equal(args(["ui", "-C", "my project", "--manage"]).values.manage, true);
  assert.equal(args(["ui", "--port", "0"]).values.port, "0");
  assert.throws(() => args(["run", "--manage"]), /--manage/);
});

test("a detached attempt is rechecked without constantly retransmitting an otherwise idle queue", (t) => {
  const f = local(t, [ticket(9), ticket(10)]);
  f.cli("sync");
  const project = load(locate(f.repo));
  const db = new DatabaseSync(join(f.data, "state.sqlite"));
  try {
    // Reproduce a recorded dispatch without its owning lease. No scheduler
    // process remains to update the event cursor when the receipt arrives.
    const pending = JSON.stringify({ dir: f.root, kind: "agent", key: "test" });
    db.prepare(
      "UPDATE tasks SET document=json_set(document,'$.pending',json(?)) WHERE repo=? AND number=9",
    ).run(pending, project.repo);
    const read = queueReader(project);
    const before = read();
    assert.equal(before.tasks.find((t) => t.id === 9)?.recovery, "unconfirmed");
    assert.equal(read().tasks, before.tasks);
    writeFileSync(join(f.root, "exit.json"), "{}");
    const after = read();
    assert.ok(after.generation > before.generation);
    assert.equal(after.tasks.find((t) => t.id === 9)?.recovery, "receipt");
    assert.equal(
      after.tasks.find((t) => t.id === 10),
      before.tasks.find((t) => t.id === 10),
    );
    assert.equal(read().tasks, after.tasks);
    assert.ok(!JSON.stringify(after).includes(f.root));
  } finally {
    db.close();
  }
});
