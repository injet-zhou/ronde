import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkCommand, regressionTests } from "./integration/ablation/check.ts";

test("instruction ablation has three independent scores per arm and applies the registered margin", () => {
  const file = join(import.meta.dirname, "../docs/benchmarks/instructions/results.json");
  const { scores, arms, selected } = JSON.parse(readFileSync(file, "utf8"));
  const candidates = new Set<number>();
  const sessions = new Set<string>();
  for (const arm of ["A", "B", "C"]) {
    const totals = [];
    for (const block of [1, 2, 3]) {
      const row = scores.find((s: { id: string }) => s.id === arm + block);
      const points = [...Object.values<number>(row.probes), row.regression, row.implementation];
      assert.equal(points.length, 10);
      assert.ok(points.every((p) => p === 0 || p === 1));
      assert.equal(
        row.score,
        points.reduce((a, b) => a + b),
      );
      totals.push(row.score);
      candidates.add(row.candidate);
      sessions.add(row.events);
    }
    assert.equal(arms[arm].median, totals.sort((a, b) => a - b)[1]);
  }
  assert.equal(scores.length, 9);
  assert.equal(sessions.size, 9);
  assert.deepEqual([...candidates].sort(), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const { A, B, C } = arms;
  const keepFull = A.median >= Math.max(B.median, C.median) + 2;
  assert.equal(selected, keepFull ? "A" : B.median >= C.median + 2 ? "B" : "C");
});

test("published ablation summary and chart reproduce from matching uninterrupted pairs", () => {
  const fixture = join(import.meta.dirname, "integration/ablation");
  const data = join(import.meta.dirname, "../docs/benchmarks/coordinator");
  const compute = (script: string) => {
    const result = spawnSync(process.execPath, [join(fixture, script + ".ts"), data + ".json"], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const { runs, pairs } = JSON.parse(compute("summarize"));
  const eligible = new Set(pairs.map((p: { round: string }) => p.round));
  assert.ok(eligible.size);
  for (const trial of runs) {
    if (trial.interrupted || !trial.success) assert.ok(!eligible.has(trial.round));
  }
  assert.equal(compute("chart"), readFileSync(data + ".svg", "utf8"));
});

function check(t: TestContext, tests: string) {
  const cwd = mkdtempSync(join(tmpdir(), "ronde-ablation-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const seed = join(import.meta.dirname, "integration/ablation/seed");
  for (const name of ["package.json", "slots.mjs"]) copyFileSync(join(seed, name), join(cwd, name));
  writeFileSync(
    join(cwd, "slots.test.mjs"),
    `import assert from "node:assert/strict";
     import { test } from "node:test";
     import { freeSlots } from "./slots.mjs";
     ${tests}`,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(checkCommand[0]!, checkCommand.slice(1), {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(result.error);
  return result;
}

test("the ablation check reports an incorrect gap count without printing the array diff", (t) => {
  // Keep even the unguarded reproduction small enough for a developer machine.
  const red = check(
    t,
    `
    test("scrambled intervals", () => {
      const busy = Array.from({length: 512}, (_, i) => {
        const start = 2 * ((i * 201) % 512);
        return [start, start + 3];
      });
      assert.deepEqual(freeSlots(busy, 0, 1034, 2), [[1025, 1034]]);
    });
  `,
  );
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stdout, /fail 1\b/);
  assert.ok(red.stdout.length < 4096, `unexpectedly large diff (${red.stdout.length} chars)`);
  assert.match(red.stdout, /312 !== 1/);
  const green = check(
    t,
    `test("correct result", () => assert.deepEqual(freeSlots([], 0, 1), [[0, 1]]));`,
  );
  assert.equal(regressionTests(green, red), 1);
});

test("large arrays still compare every value and failures stay compact", (t) => {
  const result = check(
    t,
    `
    import { deepStrictEqual } from "node:assert";
    const gaps = Array.from({length: 512}, (_, i) => [i, i + 1]);
    test("unchanged", () => deepStrictEqual(gaps, structuredClone(gaps)));
    test("wrong order", () => deepStrictEqual(gaps, gaps.toReversed()));
    test("missing", () => assert.deepEqual(undefined, gaps));
  `,
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /pass 1\b/);
  assert.match(result.stdout, /fail 2\b/);
  assert.ok(result.stdout.length < 4096);
});

test("an interrupted test run cannot qualify as a reproduced regression", (t) => {
  const green = check(t, `test("one", () => {}); test("two", () => {});`);
  const red = check(
    t,
    `
    test("one", () => { console.log("fail 1"); process.exit(1); });
    test("two", () => {});
  `,
  );
  assert.equal(red.status, 1);
  assert.throws(() => regressionTests(green, red));
});

test(
  "the Linux fixture process has a hard limit covering ArrayBuffers",
  {
    skip: process.platform !== "linux",
  },
  (t) => {
    const result = check(
      t,
      `
    import { readFileSync } from "node:fs";
    test("limit", () => {
      const line = readFileSync("/proc/self/limits", "utf8").split("\\n")
        .find((line) => line.startsWith("Max address space"));
      const hard = line.trim().split(/\\s+/).at(-2);
      assert.ok(Number(hard) <= 2 ** 31, line);
    });
  `,
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
  },
);
