// Recompute summaries from every attempted arm. Never pair different issues,
// base commits, runtimes or model IDs. No network or model calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { receipt } from "./ledger.ts";
import { recordUsage } from "../../../src/usage.ts";

const [location, option, file] = process.argv.slice(2);
if (!location || (option && (option !== "--refs" || !file)))
  throw Error("Expected a fixture directory or a published results file [--refs <ls-remote.txt>]");
const root = resolve(location);
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const expectedDigest = createHash("sha256")
  .update(JSON.stringify(json(join(import.meta.dirname, "issue.json"))))
  .digest("hex");
type Trial = {
  sourceDigest?: string;
  runner?: string;
  interrupted?: boolean;
  resumedAt?: string;
  arm: "ronde" | "solo";
  round: string;
  branch: string;
  issue: string;
  issueDigest: string;
  base: string;
  model: string;
  opencode: string;
  node: string;
  startedAt: string;
  finishedAt: string;
  success: boolean;
  elapsedMs: number;
  checkpoints: Record<string, number>;
  usage: { tokens: number; unknownUsage: number };
  verdicts?: string[];
  audit?: { ok: boolean };
  head?: string;
  taskStatus?: string;
  unpublishedHead?: string;
  decisions?: ReturnType<typeof receipt>["events"];
  tests?: number;
  oracleCases?: number;
  regression?: string;
  mr?: string;
  remoteRef?: string;
  stages?: {
    model: string;
    stage: string;
    tokens: number;
    receiptMs: number;
    unknownUsage: number;
  }[];
  sessions?: number;
  repairs?: number;
  incidents?: number;
  recovered?: number;
};
const archive = statSync(root).isFile() ? json(root) : null;
const runs: Trial[] = [];
const input: Trial[] = archive
  ? archive.runs
  : readdirSync(root)
      .sort()
      .filter((name) => /^[a-z0-9-]+-(ronde|solo)$/.test(name))
      .map((name) => {
        const path = join(root, name, "result.json");
        assert.ok(existsSync(path), "Incomplete run " + name);
        const trial: Trial = json(path);
        assert.equal(name, trial.round + "-" + trial.arm);
        return trial;
      });
for (const trial of input) {
  assert.ok(/^[a-z0-9-]{1,25}$/.test(trial.round));
  assert.ok(["ronde", "solo"].includes(trial.arm));
  assert.equal(trial.branch, "experiment/" + trial.round + "-" + trial.arm);
  assert.equal(trial.issueDigest, expectedDigest, "The Issue body must match the fixture");
  assert.match(trial.base, /^[a-f0-9]{40}$/);
  if (trial.sourceDigest !== undefined) assert.match(trial.sourceDigest, /^[a-f0-9]{64}$/);
  assert.ok(!runs.some((r) => r.round === trial.round && r.arm === trial.arm));
  assert.ok(trial.elapsedMs > 0 && trial.startedAt <= trial.finishedAt);
  if (trial.interrupted) {
    assert.ok(
      trial.resumedAt && trial.startedAt < trial.resumedAt && trial.resumedAt < trial.finishedAt,
    );
    assert.ok(trial.checkpoints.resumed! > trial.checkpoints.localReady!);
  }
  const dir = join(root, trial.round + "-" + trial.arm);
  assert.equal(trial.model, "opencode-go/deepseek-v4.1-flash");
  assert.ok(Number.isSafeInteger(trial.usage.tokens) && trial.usage.tokens >= 0);
  assert.ok(Number.isSafeInteger(trial.usage.unknownUsage) && trial.usage.unknownUsage >= 0);
  if (!archive && trial.arm === "solo" && trial.sessions) {
    const counters = { tokens: 0, unknownUsage: 0 };
    for (let i = 0; i < trial.sessions; i++)
      await recordUsage(counters, join(dir, "session-" + i), "opencode", { code: 0, error: "" });
    assert.deepEqual(counters, trial.usage);
  }
  for (const key of ["issue", "issueDigest", "base", "opencode", "node", "model"] as const)
    if (runs[0]) assert.equal(trial[key], runs[0][key]);
  if (trial.success) {
    assert.ok(trial.head && trial.head !== trial.base);
    assert.match(trial.head, /^[a-f0-9]{40}$/);
    assert.ok(trial.mr && trial.issue.endsWith("/-/issues/1"));
    assert.equal(trial.mr.split("/-/")[0], trial.issue.split("/-/")[0]);
    assert.match(trial.mr, /\/-\/merge_requests\/[1-9]\d*$/);
    const checkpoints = ["issue", "workflow", "localReady", "acceptance", "push", "verified"];
    let previous = 0;
    for (const key of checkpoints) {
      const ms = trial.checkpoints[key];
      assert.ok(
        ms !== undefined && Number.isSafeInteger(ms) && ms >= previous,
        "Missing or invalid " + key,
      );
      previous = ms;
    }
    assert.equal(trial.checkpoints.verified, trial.elapsedMs);
    assert.equal(trial.oracleCases, 2053);
    assert.equal(trial.regression, "red-green");
    assert.equal(trial.remoteRef, "refs/merge-requests/" + trial.mr?.split("/").at(-1) + "/head");
    if (trial.arm === "ronde") {
      assert.equal(trial.audit?.ok, true);
      assert.deepEqual(trial.verdicts, ["passed", "passed", "passed"]);
    } else assert.ok(trial.sessions && trial.sessions <= 3);
  } else assert.equal(trial.checkpoints.stopped, trial.elapsedMs);
  if (trial.arm === "ronde" && trial.stages?.length) {
    assert.ok(trial.stages?.every((s) => s.model === trial.model));
    if (!archive) {
      const proof = join(dir, "repo/.git/ronde/evidence/1");
      const sessions = [];
      for (const id of readdirSync(proof).sort()) {
        const jobDir = join(proof, id);
        const job = json(join(jobDir, "job.json"));
        if (job.kind !== "agent") continue;
        assert.equal(job.agent.model, trial.model);
        const file = join(jobDir, "exit.json");
        const exit = json(file);
        const counters = { tokens: 0, unknownUsage: 0 };
        await recordUsage(counters, jobDir, "opencode", exit);
        sessions.push({
          stage: job.stage,
          model: job.agent.model,
          repair: job.repair,
          receiptMs: Math.round(statSync(file).mtimeMs - Number(id.split("-")[0])),
          ...counters,
        });
      }
      assert.deepEqual(
        sessions.map((s) => s.stage),
        trial.stages?.map((s) => s.stage),
      );
      const { task, events } = receipt(dir);
      assert.equal(task.status, trial.taskStatus);
      assert.equal(
        task.tokens,
        sessions.reduce((n, s) => n + s.tokens, 0),
      );
      assert.deepEqual(
        task.agentRuns?.map((r) => r.stage),
        sessions.map((r) => r.stage),
      );
      if (trial.success) assert.equal(task.head, trial.head);
      else trial.unpublishedHead = task.head;
      trial.decisions = events;
      trial.stages = sessions;
    }
    assert.ok(trial.stages?.length && trial.stages.every((s) => s.receiptMs >= 0 && s.tokens >= 0));
    if (trial.success)
      for (const stage of ["assess", "implement", "review", "verify"])
        assert.ok(
          trial.stages.some((s) => s.stage === stage),
          "Missing stage " + stage,
        );
    const charges = [...trial.stages, ...(trial.decisions ?? [])];
    assert.equal(
      charges.reduce((n, s) => n + s.tokens, 0),
      trial.usage.tokens,
    );
    assert.equal(
      charges.reduce((n, s) => n + s.unknownUsage, 0),
      trial.usage.unknownUsage,
    );
  } else if (trial.success) assert.equal(trial.arm, "solo");
  runs.push(trial);
}
assert.ok(runs.length);
runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
for (let i = 1; i < runs.length; i++)
  assert.ok(runs[i]!.startedAt >= runs[i - 1]!.finishedAt, "Overlapping samples");
const complete = runs.filter((t) => t.success);
assert.equal(new Set(complete.map((t) => t.mr)).size, complete.length);
if (file) {
  const refs = new Set(readFileSync(file, "utf8").trim().split(/\r?\n/));
  assert.ok(refs.has(runs[0]!.base + "\trefs/heads/main"), "Unexpected main HEAD");
  for (const trial of complete) {
    for (const ref of ["refs/heads/" + trial.branch, trial.remoteRef!])
      assert.ok(refs.has(trial.head + "\t" + ref), "Unexpected or absent ref " + ref);
  }
}
const median = (ns: number[]) => {
  if (!ns.length) return null;
  const values = ns.toSorted((a, b) => a - b);
  return (
    (values[Math.floor(values.length / 2)]! + values[Math.floor((values.length - 1) / 2)]!) / 2
  );
};
function stats(runs: Trial[]) {
  const pairs = [];
  const paired = new Set<Trial>();
  for (const [round, entries] of Map.groupBy(runs, (t) => t.round)) {
    const a = entries.find((t) => t.arm === "ronde" && t.success && !t.interrupted);
    const b = entries.find((t) => t.arm === "solo" && t.success && !t.interrupted);
    if (a && b) {
      assert.equal(a.sourceDigest, b.sourceDigest, "Different Ronde builds in " + round);
      assert.equal(a.runner, b.runner, "Different test runners in " + round);
      paired.add(a);
      paired.add(b);
      pairs.push({
        round,
        first: entries[0]!.arm,
        extraMs: a.elapsedMs - b.elapsedMs,
        ratio: a.elapsedMs / b.elapsedMs,
      });
    }
  }
  const summary = ["ronde", "solo"].map((arm) => {
    const all = runs.filter((r) => r.arm === arm);
    const ok = all.filter((r) => paired.has(r));
    return {
      arm,
      attempted: all.length,
      completed: all.filter((r) => r.success).length,
      interrupted: all.filter((r) => r.interrupted).length,
      paired: ok.length,
      medianMs: median(ok.map((r) => r.elapsedMs)),
      medianLocalReadyMs: median(ok.map((r) => r.checkpoints.localReady!)),
      medianReportedTokens: median(ok.map((r) => r.usage.tokens)),
      unknownUsage: all.reduce((n, r) => n + r.usage.unknownUsage, 0),
    };
  });
  return {
    summary,
    pairedMedianExtraMs: median(pairs.map((p) => p.extraMs)),
    pairedMedianRatio: median(pairs.map((p) => p.ratio)),
    pairs,
  };
}
const builds = Array.from(
  Map.groupBy(runs, (r) => r.sourceDigest ?? null),
  ([sourceDigest, sample]) => ({ sourceDigest, ...stats(sample) }),
);
const protocols = Array.from(
  Map.groupBy(runs, (r) => (r.interrupted ? "resumed" : (r.runner ?? "original"))),
  ([runner, sample]) => ({ runner, ...stats(sample) }),
);
const output = { ...stats(runs), builds, protocols, runs };
if (archive)
  assert.deepEqual(output, archive, "Published statistics differ from the reported runs");
console.log(JSON.stringify(output, null, 2));
