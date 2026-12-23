import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classifyRisk } from "../src/risk.ts";
import { green, review, verification } from "./actors.ts";
import { enableVerify, lab, ticket } from "./fixture.ts";

test("merging an unrelated PR across 5 concurrent tasks keeps LLM review/verify intact on the other 4", (t) => {
  const issues = [1, 2, 3, 4, 5].map((n) =>
    ticket(n, { title: `Edit file-${n}.txt`, body: `Write file-${n}.txt only.` }),
  );
  const f = lab(t, issues, { checks: green, maxWorkers: 5 });
  enableVerify(f);
  f.setup(
    `
    if (stage === "assess") {
      reply({
        ...assessment,
        draft: { ...draft, scope: ["file-" + issue.number + ".txt"] },
      });
    }
    if (stage === "implement") {
      writeFileSync("file-" + issue.number + ".txt", "change " + issue.number + "\\n");
      reply({ summary: "wrote file-" + issue.number, gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const initial = JSON.parse(f.cli("run", "--json"));
  assert.equal(initial.length, 5);
  assert.ok(
    initial.every((x: any) => x.status === "ready"),
    JSON.stringify(initial.map((x: any) => [x.issue.number, x.status, x.message])),
  );
  const reviewCountBefore = f.requests().filter((r) => r.stage === "review").length;
  const verifyCountBefore = f.requests().filter((r) => r.stage === "verify").length;
  assert.equal(reviewCountBefore, 5);
  assert.equal(verifyCountBefore, 5);

  // Merge task #1 on the remote bare repo.
  const first = initial.find((x: any) => x.issue.number === 1);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", first.head, first.base);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...first.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );

  const after = JSON.parse(f.cli("run", "--json"));
  const merged = after.find((x: any) => x.issue.number === 1);
  assert.equal(merged.status, "done");
  const others = after.filter((x: any) => x.issue.number !== 1);
  assert.equal(others.length, 4);
  for (const task of others) {
    assert.equal(task.status, "ready", task.message);
    assert.equal(task.base, first.head);
    assert.equal(task.review.reboundFrom, first.base);
    assert.equal(task.verification.reboundFrom, first.base);
    assert.equal(task.checks.base, first.head);
  }
  // ZERO extra LLM review or verify calls for all 4 disjoint tasks!
  assert.equal(f.requests().filter((r) => r.stage === "review").length, 5);
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 5);
  assert.equal(JSON.parse(f.cli("audit", "--json")).ok, true);
});

test("incremental base rebind keeps an existing ready PR out of draft during sync and revalidation", (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { checks: green, maxWorkers: 2 });
  enableVerify(f);
  f.setup(
    `
    if (stage === "assess") {
      reply({ ...assessment, draft: { ...draft, scope: ["file-" + issue.number + ".txt"] } });
    }
    if (stage === "implement") {
      writeFileSync("file-" + issue.number + ".txt", "change " + issue.number + "\\n");
      reply({ summary: "wrote file-" + issue.number, gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const initial = JSON.parse(f.cli("run", "--json"));
  assert.ok(initial.every((x: any) => x.status === "ready"));
  const first = initial.find((x: any) => x.issue.number === 1);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", first.head, first.base);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...first.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  // A sync-only pass must not withdraw the ready PR into draft.
  f.cli("sync");
  const afterSync = JSON.parse(f.cli("show", "2", "--json"));
  assert.equal(afterSync.status, "queued", afterSync.message);
  assert.equal(afterSync.pull.draft, false, "sync withdraw converted ready PR to draft");
  assert.equal(
    JSON.parse(readFileSync(join(f.forge, "pulls", "2.json"), "utf8")).draft,
    false,
    "ready PR was withdrawn to draft before deterministic checks",
  );
  const final = JSON.parse(f.cli("run", "--json"));
  const second = final.find((x: any) => x.issue.number === 2);
  assert.equal(second.status, "ready", second.message);
  assert.equal(second.pull.draft, false);
  assert.equal(second.review.reboundFrom, first.base);
  assert.equal(f.requests().filter((r) => r.stage === "review").length, 2);
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 2);
});

test("merging an overlapping PR triggers full invalidation and LLM re-review", (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { checks: green, maxWorkers: 2 });
  writeFileSync(join(f.repo, "shared.txt"), "top\n\n\n\n\n\n\n\n\n\nbottom\n");
  f.git("add", "shared.txt");
  f.git("commit", "-qm", "seed shared.txt");
  f.git("push", "-q", "origin", "main");
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      const lines = readFileSync("shared.txt", "utf8").split("\\n");
      if (issue.number === 1) lines[0] = "top-edited-by-1";
      else lines[lines.length - 2] = "bottom-edited-by-2";
      writeFileSync("shared.txt", lines.join("\\n"));
      reply({ summary: "edited shared.txt", gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const initial = JSON.parse(f.cli("run", "--json"));
  assert.ok(initial.every((x: any) => x.status === "ready"));
  const first = initial.find((x: any) => x.issue.number === 1);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", first.head, first.base);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...first.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const after = JSON.parse(f.cli("run", "--json"));
  const second = after.find((x: any) => x.issue.number === 2);
  assert.equal(second.status, "ready", second.message);
  assert.equal(second.review.reboundFrom, undefined);
  assert.equal(f.requests().filter((r) => r.stage === "review").length, 3);
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 3);
});

test("merging a conflicting PR stops cleanly with invalidation instead of keeping stale approval", (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { checks: green, maxWorkers: 2 });
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      writeFileSync("README.md", "branch-" + issue.number + "\\n");
      reply({ summary: "edited README", gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const initial = JSON.parse(f.cli("run", "--json"));
  assert.ok(initial.every((x: any) => x.status === "ready"));
  const first = initial.find((x: any) => x.issue.number === 1);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", first.head, first.base);
  writeFileSync(
    join(f.forge, "pulls", "1.json"),
    JSON.stringify({ ...first.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const after = JSON.parse(f.cli("run", "--json"));
  const second = after.find((x: any) => x.issue.number === 2);
  assert.equal(second.status, "incomplete");
  assert.match(second.message, /CONFLICT/);
  assert.equal(second.review, undefined);
});

test("parallel verify runs publish, review and verify concurrently and cancels verify early on review defect", (t) => {
  const f = lab(t, [ticket(9)], { checks: green, maxRepairs: 0, parallelVerify: true });
  enableVerify(f);
  const reviewStarted = join(f.root, "review-started");
  const verifyStarted = join(f.root, "verify-started");
  const verifyFinished = join(f.root, "verify-finished");
  f.setup(
    `
    if (stage === "implement") {
      appendFileSync("README.md", "item 9");
      reply({ summary: "done", gaps: [] });
    }
    if (stage === "review") {
      writeFileSync(${JSON.stringify(reviewStarted)}, String(Date.now()));
      const limit = Date.now() + 8000;
      while (!existsSync(${JSON.stringify(verifyStarted)}) && Date.now() < limit) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
      if (!existsSync(${JSON.stringify(verifyStarted)})) throw Error("verify never ran concurrently");
      reply({
        status: "failed",
        summary: "confirmed bug",
        findings: [{ steps: "open", expected: "ok", actual: "bad" }],
        probes: [{ steps: "open", expected: "ok", actual: "bad" }],
        gaps: [],
        risks: [],
        features: [],
      });
    }
    if (stage === "verify") {
      writeFileSync(${JSON.stringify(verifyStarted)}, String(Date.now()));
      await new Promise(r => setTimeout(r, 8000));
      writeFileSync(${JSON.stringify(verifyFinished)}, "should-have-been-cancelled");
      reply({
        status: "passed",
        summary: "late",
        findings: [],
        gaps: [],
        risks: [],
        items: request.requirements.map(({ id }) => ({ id, status: "passed", method: "m", observed: "o", evidence: "e" })),
      });
    }
    `,
  );
  const start = Date.now();
  const [task] = JSON.parse(f.cli("run", "--json"));
  const elapsed = Date.now() - start;
  assert.equal(task.status, "manual", task.message);
  assert.ok(task.pull, "publish lane should still have produced the draft PR");
  assert.ok(existsSync(reviewStarted) && existsSync(verifyStarted));
  assert.equal(
    existsSync(verifyFinished),
    false,
    "verify should be cancelled early when review fails",
  );
  assert.ok(elapsed < 6000, "early cancellation took too long: " + elapsed + "ms");
  assert.ok(readFileSync(f.trace, "utf8").includes('"review"'));
});

test("risk tiering classifies low, standard and high deterministically and supports lowFastTrack", (t) => {
  assert.equal(
    classifyRisk(
      {
        files: ["src/a.ts"],
        lines: 10,
        touchesProtected: false,
        touchesHighPath: false,
        visual: false,
        touchesTests: true,
      },
      {},
    ),
    "low",
  );
  // Small code edits WITHOUT tests must NOT qualify as low risk.
  assert.equal(
    classifyRisk(
      {
        files: ["src/auth.ts"],
        lines: 5,
        touchesProtected: false,
        touchesHighPath: false,
        visual: false,
        touchesTests: false,
      },
      {},
    ),
    "standard",
  );
  assert.equal(
    classifyRisk(
      {
        files: ["src/a.ts", "src/b.ts", "src/c.ts"],
        lines: 80,
        touchesProtected: false,
        touchesHighPath: false,
        visual: false,
        touchesTests: false,
      },
      {},
    ),
    "standard",
  );
  assert.equal(
    classifyRisk(
      {
        files: ["test/a.test.ts"],
        lines: 5,
        touchesProtected: true,
        touchesHighPath: false,
        visual: false,
        touchesTests: true,
      },
      {},
    ),
    "high",
  );

  const f = lab(t, [ticket(3)], {
    checks: green,
    riskPolicy: { lowFastTrack: true, lowMaxFiles: 2, lowMaxLines: 40 },
  });
  enableVerify(f);
  f.setup(
    `
    if (stage === "implement") {
      appendFileSync("README.md", "tiny");
      reply({ summary: "tiny change", gaps: [] });
    }
    ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.riskTier, "low");
  assert.equal(task.verification.status, "skipped");
  assert.equal(task.verification.reason, "low-risk-fast-track");
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 0);
});
