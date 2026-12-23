import { strict as assert } from "node:assert";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyTaskTransition, newTask, type Issue, type Task } from "../src/model.ts";
import { load, locate } from "../src/config.ts";
import { transition, type TaskState } from "../src/state-machine.ts";
import { Store } from "../src/store.ts";
import { green, review, worker } from "./actors.ts";
import { lab, ticket } from "./fixture.ts";

test("a claim above SQLite's variable limit checks suspension once and hydrates only the winner", async (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { checks: green });
  f.cli("sync");
  const p = load(locate(f.repo));
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Store;
      const suspended = t.mock.method(db.coordination, "suspended");
      const hydrate = t.mock.method(db, "get");
      const queue = new Set(Array.from({ length: 40_000 }, (_, i) => i + 1));
      const task = db.claimNext(queue, false);
      assert.equal(task?.issue.number, 1);
      assert.deepEqual(
        hydrate.mock.calls.map((call) => call.arguments[0]),
        [1],
      );
      assert.equal(suspended.mock.callCount(), 1);
      assert.deepEqual([...queue], [2]);
      db.release(1);
    }).pipe(Effect.provide(Store.layer(p))),
  );
});

test("reconcile transition enforces incremental vs strict base invalidation and plan reset", () => {
  const ready: TaskState = {
    kind: "Ready",
    specVersion: 1,
    base: "base1",
    head: "head1",
    pull: {
      number: 1,
      issue: 1,
      branch: "ronde/issue-1",
      base: "main",
      head: "head1",
      state: "open",
      draft: false,
      url: "https://example.invalid/pr/1",
      body: "",
      mergedAt: null,
    },
    evidenceIds: ["e1"],
  };

  // Incremental clean base advance preserves review/verify via keepReviewAndVerify side effect.
  const inc = transition(
    ready,
    {
      type: "BaseChanged",
      base: "base2",
      head: "head1",
      hasPending: false,
      incrementalClean: true,
    },
    { maxRepairs: 2, strictBaseRevalidation: false },
  );
  assert.equal(inc.nextState.kind, "Verifying");
  assert.equal(inc.nextState.base, "base2");
  assert.deepEqual(
    inc.domainEvents.map((e) => e.type),
    ["base_rebound"],
  );
  assert.equal(inc.sideEffects[0]?.type, "invalidate_artifacts");
  assert.equal(inc.sideEffects[0]?.keepReviewAndVerify, true);

  // Strict mode forces full invalidation.
  const strict = transition(
    ready,
    {
      type: "BaseChanged",
      base: "base2",
      head: "head1",
      hasPending: false,
      incrementalClean: true,
    },
    { maxRepairs: 2, strictBaseRevalidation: true },
  );
  assert.equal(strict.sideEffects[0]?.type, "invalidate_artifacts");
  assert.equal(strict.sideEffects[0]?.keepReviewAndVerify, undefined);

  // Editing an issue resets to Planning and clears auto MCP decision.
  const edited = transition(ready, { type: "IssueEdited" }, { maxRepairs: 2 });
  assert.equal(edited.nextState.kind, "Planning");
  assert.ok(edited.sideEffects.some((fx) => fx.type === "clear_auto_mcp_decision"));
  assert.ok(edited.sideEffects.some((fx) => fx.type === "invalidate_maintenance"));
});

test("Task state is canonical and transition side effects apply through one model entry point", (ctx) => {
  const f = lab(ctx, []);
  const p = load(locate(f.repo));
  const task = newTask(p, ticket(1) as Issue) as Task;
  task.spec = {
    goal: "g",
    scope: ["README.md"],
    nonGoals: [],
    acceptance: [{ criterion: "c", method: "m" }],
    preserve: [],
    questions: [],
    original: task.issue,
    issue: task.issue,
    version: 1,
    dependencies: [],
    suggestedDependencies: [],
    sources: ["README.md"],
    base: "main",
    answers: [],
  };
  task.phase = "check";
  task.status = "ready";
  task.base = "base1";
  task.head = "head1";
  task.assessment = {
    goalClear: true,
    changeClear: true,
    visual: false,
    sources: [],
    suggestedDependencies: [],
    draft: task.spec,
  } as NonNullable<Task["assessment"]>;
  task.directionRequest = { version: 1, reason: "revise" };
  task.state = { kind: "Planning", substage: "assess" };
  const result = applyTaskTransition(task, { type: "IssueEdited" }, { maxRepairs: 2 });
  assert.equal(result.nextState.kind, "Planning");
  assert.equal(task.phase, "assess");
  assert.equal(task.status, "queued");
  assert.equal(task.spec, undefined);
  assert.equal(task.assessment, undefined);
  assert.equal(task.directionRequest, undefined);

  const reconcile = readFileSync(
    fileURLToPath(new URL("../src/reconcile.ts", import.meta.url)),
    "utf8",
  );
  assert.equal(
    /\bdelete\s+t\./.test(reconcile),
    false,
    "reconcile must not hand-apply side effects",
  );
  const coordination = readFileSync(
    fileURLToPath(new URL("../src/coordination.ts", import.meta.url)),
    "utf8",
  );
  assert.match(coordination, /state\.kind === "Blocked"/);
});

test("SQLite Schema v2 separates hot columns from cold specs, runs, artifacts and attempts", (t) => {
  const f = lab(t, [ticket(1)], {
    checks: [{ name: "fail", command: [process.execPath, "-e", "process.exit(1)"] }],
    maxRepairs: 0,
  });
  f.setup(worker + review);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "manual");
  assert.ok(task.attempts?.length === 1);

  const db = new DatabaseSync(join(f.data, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    const hot = db
      .prepare(
        "SELECT state_kind, status, version, base, head, state_json FROM tasks WHERE number=1",
      )
      .get()!;
    assert.equal(hot.state_kind, "Blocked");
    assert.equal(hot.status, "manual");
    const compact = JSON.parse(String(hot.state_json));
    for (const cold of [
      "spec",
      "agentRuns",
      "checks",
      "review",
      "verification",
      "mcpRuns",
      "attempts",
    ]) {
      assert.equal(Object.hasOwn(compact, cold), false, "cold key leaked into hot row: " + cold);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_specs WHERE number=1").get()?.n, 1);
    assert.ok(
      Number(db.prepare("SELECT count(*) AS n FROM task_runs WHERE number=1").get()?.n) >= 2,
    );
    const kinds = db
      .prepare("SELECT kind FROM task_artifacts WHERE number=1 ORDER BY kind")
      .all()
      .map((r) => String(r.kind));
    assert.ok(kinds.includes("checks"));
    assert.ok(kinds.includes("attempts"));
  } finally {
    db.close();
  }
});

test("SQLite Schema v2 round-trips ready task across cold tables cleanly", (t) => {
  const f = lab(t, [ticket(2)], { checks: green });
  f.setup(worker + review);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready");
  assert.equal(ready.state.kind, "Ready");
  const shown = JSON.parse(f.cli("show", "2", "--json"));
  assert.equal(shown.spec.version, ready.spec.version);
  assert.equal(shown.review.dir, ready.review.dir);
  assert.equal(shown.verification.status, "skipped");
});
