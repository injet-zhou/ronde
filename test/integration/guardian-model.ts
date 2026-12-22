import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../fixture.ts";

const agentModel = "opencode-go/deepseek-v4.1-flash";
const cli = join(import.meta.dirname, "../../src/guardian.ts");
const target = "src/repair-strategy.ts";
const regression = "test/repair-regression.mjs";
const red = `import {repairStrategy} from "./src/repair-strategy.ts";
const sample=(signature)=>({signature,input:"same",decision:{action:"repair"}});
const outcome=(items,now)=>repairStrategy(items.map(sample),sample(now),true).action;
if(outcome(["A","B"],"A")!=="split")process.exit(1);
if(outcome(["A"],"A")!=="focus"||outcome(["A","A"],"A")!=="split"||outcome(["B"],"A")!=="repair")process.exit(2);`;
const change = { index: 0, before: "false || same.length", after: "alternating || same.length" };
const answer = {
  changes: [change],
  regression: `import {repairStrategy} from "../src/repair-strategy.ts";
import {strict as assert} from "node:assert";
const A={signature:"A",input:"x",decision:{action:"repair"}};
const B={...A,signature:"B"};
assert.equal(repairStrategy([A,B],A,true).action,"split");`,
};

function mutation(
  t: TestContext,
  options: { live?: boolean; reply?: object; budget?: number; deny?: boolean } = {},
) {
  const f = fixture(t);
  const file = join(f.repo, target);
  mkdirSync(join(f.repo, "src"));
  const strategy = readFileSync(join(import.meta.dirname, "../../", target), "utf8");
  const broken = strategy.replace("alternating || same.length", "false || same.length");
  assert.notEqual(strategy, broken);
  writeFileSync(file, broken);
  writeFileSync(join(f.repo, "reproduce.mjs"), red);
  writeFileSync(join(f.repo, "private.txt"), "should-not-be-in-prompt");
  f.git("add", ".");
  f.git("commit", "-qm", "simulate an alternating defect regression");
  const heartbeat = join(f.root, "heartbeat.json");
  const trace = join(f.root, "calls");
  const config = join(f.root, "policy.json");
  const executor = options.live ? process.env.RONDE_TEST_OPENCODE : join(f.root, "opencode");
  assert.ok(executor, "Set RONDE_TEST_OPENCODE to the absolute path of opencode");
  if (!options.live)
    writeFileSync(
      executor,
      `#!${process.execPath}
    const fs=require("node:fs");
    const request=JSON.parse(fs.readFileSync(0,"utf8"));
    const policy=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    if(policy.permissions.some(x=>x.effect!=="deny") || process.env.RONDE_MCP_TEST || process.env.GITLAB_TOKEN ||
      JSON.stringify(request).includes("should-not-be-in-prompt") || fs.existsSync("src") ||
      !process.argv.includes("${agentModel}"))process.exit(7);
    fs.appendFileSync(${JSON.stringify(trace)},request.stage+"\\n");
    const reply=request.stage==="review"?{approved:${!options.deny},patch:request.patch}:${JSON.stringify(options.reply ?? answer)};
    const emit=(type,part={})=>console.log(JSON.stringify({type,sessionID:"one",part:{messageID:"a",...part}}));
    emit("step_start");
    emit("text",{text:JSON.stringify(reply)});
    emit("step_finish",{reason:"stop",tokens:{total:1700}});
  `,
      { mode: 0o700 },
    );
  writeFileSync(
    heartbeat,
    JSON.stringify({ service: "lab", status: "active", at: new Date(0).toISOString() }),
  );
  const policy = {
    service: "lab",
    enabled: true,
    fault: "dispatcher",
    source: f.repo,
    state: join(f.root, "history"),
    heartbeat,
    revision: f.git("rev-parse", "HEAD"),
    maxAgeSeconds: 10,
    timeoutSeconds: options.live ? 180 : 15,
    authorizeExternal: true,
    probe: [process.execPath, "-e", "process.exit(1)"],
    executor: "opencode",
    review: "opencode",
    agent: {
      executable: executor,
      model: agentModel,
      files: [target],
      maxTokens: options.budget ?? 50000,
      problem:
        "Node.js 24 directly imports .ts modules. In adaptive mode, when defects alternate A, B, A the third must split. The first repeat A, A should focus. Keep the existing limits and handling of new signatures. Add a deterministic regression as a plain ESM script using node:assert which exits 1 on assertion failure.",
    },
    repairPaths: [target],
    regression,
    reproduce: ["node", "reproduce.mjs"],
    test: ["node", regression],
    checks: [
      ["node", "reproduce.mjs"],
      ["node", "--test", regression],
    ],
  };
  writeFileSync(config, JSON.stringify(policy), { mode: 0o600 });
  const invoke = () => {
    const run = spawnSync(process.execPath, [cli, "--config", config, "--once"], {
      cwd: f.root,
      env: { ...f.env, GITLAB_TOKEN: "forbidden", RONDE_MCP_TEST: "forbidden" },
      timeout: (policy.timeoutSeconds + 10) * 1000,
      encoding: "utf8",
    });
    assert.ok(run.stdout, run.stderr || String(run.error));
    return JSON.parse(run.stdout);
  };
  return { f, trace, invoke, file, broken };
}

test("a fileless proposal can only change pinned source and is independently reviewed in another session", (t) => {
  const { f, trace, invoke, file, broken } = mutation(t);
  const result = invoke();
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.usage.tokens, 3400);
  assert.equal(readFileSync(file, "utf8"), broken);
  assert.deepEqual(invoke(), result);
  assert.equal(readFileSync(trace, "utf8"), "repair\nreview\n");
  assert.equal(f.git("status", "--porcelain"), "");
});

test("unlisted paths, arbitrary commands, budget exhaustion and a rejected review leave no verified patch", (t) => {
  for (const options of [
    { reply: { ...answer, changes: [{ ...change, index: 4 }] } },
    { reply: { ...answer, command: ["anything"] } },
    { reply: { ...answer, changes: [{ ...change, file: "private.txt" }] } },
    { budget: 1600 },
    { deny: true },
  ]) {
    const { f, trace, invoke } = mutation(t, options);
    const result = invoke();
    assert.equal(result.status, "alert");
    assert.equal(result.attempts, 1);
    assert.ok(!result.patch);
    assert.deepEqual(invoke(), result);
    assert.equal(readFileSync(trace, "utf8"), options.deny ? "repair\nreview\n" : "repair\n");
    assert.equal(f.git("status", "--porcelain"), "");
  }
});

test(
  "live DeepSeek repairs the isolated Ronde mutation, adds a new regression and independently reviews the exact diff",
  { skip: !process.argv.includes("--live") },
  (t) => {
    const { f, file, broken, invoke } = mutation(t, { live: true });
    const result = invoke();
    console.log({
      model: agentModel,
      status: result.status,
      reason: result.reason,
      steps: result.steps,
      hash: result.hash,
      usage: result.usage,
    });
    assert.equal(result.status, "verified");
    assert.equal(result.usage.unknown, 0);
    assert.ok(result.usage.tokens > 0);
    assert.ok(readFileSync(result.patch, "utf8").includes(regression));
    assert.equal(readFileSync(file, "utf8"), broken);
    assert.deepEqual(invoke(), result);
    assert.equal(f.git("status", "--porcelain"), "");
  },
);
