// Each explicitly selected smoke test makes one real model call.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { green, worker } from "../actors.ts";
import { lab, ticket } from "../fixture.ts";

test(
  "real, fileless diagnosis stops at one bounded read or handoff",
  { skip: !process.argv.includes("--live") },
  (t) => {
    const model = "opencode-go/deepseek-v4.1-flash";
    const f = lab(t, [ticket(1, { body: "untrusted-body-canary" })], {
      checks: green,
      coordinator: {
        mode: "adaptive",
        maxDiagnoses: 1,
        maxTokens: 100000,
        agent: { driver: "opencode", command: ["opencode"], model },
      },
    });
    f.setup(`if(stage==="implement")reply({summary:"halt",gaps:["untrusted-gap-canary"]})`);
    const result = spawnSync(process.execPath, [f.cliEntry, "run", "--issue", "1", "--json"], {
      cwd: f.repo,
      env: f.env,
      timeout: 90000,
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout)[0].status, "incomplete");
    const center = () => JSON.parse(f.cli("coordinator", "1", "--json"));
    const snapshot = center();
    const [record] = snapshot.records;
    assert.equal(snapshot.records.length, 1);
    assert.equal(record.kind, "unknown");
    assert.equal(record.status, "handoff");
    assert.ok(record.diagnostic.finishedAt);
    assert.ok(["inspect", "handoff"].includes(record.decision.action));
    assert.doesNotMatch(record.reason, /不可用或建议/);
    assert.doesNotMatch(JSON.stringify(record), /untrusted-.*-canary/);
    assert.ok(record.usage.tokens > 0);
    assert.equal(record.usage.unknown, 0);
    console.log({ model, action: record.decision.action, usage: record.usage });
    f.cli("run");
    assert.deepEqual(center().records, [record]);
    assert.equal(f.requests().length, 2);
  },
);

test(
  "a syntactically broken read-only report gets a new independent live review on the same HEAD",
  { skip: !process.argv.includes("--live-report") },
  (t) => {
    const model = "opencode-go/deepseek-v4.1-flash";
    const f = lab(
      t,
      [
        ticket(38, {
          title: "Append item 38 to README.md",
          body: "Append exactly the line item 38 to README.md. Preserve the initial line. No other file changes.",
        }),
      ],
      {
        checks: green,
        featureMap: null,
        timeoutSeconds: 150,
        coordinator: { mode: "adaptive", maxTokens: 100000 },
      },
    );
    f.setup(worker);
    const shim = join(f.root, "review.mjs");
    // Inject the shape of the failure observed in pair 07. The failed
    // response has no API cost. Forward only the freshly issued request.
    writeFileSync(
      shim,
      `
      import {readFileSync,existsSync,writeFileSync} from "node:fs";
      import {spawnSync} from "node:child_process";
      const input=readFileSync(0,"utf8");
      const marker=${JSON.stringify(join(f.root, "injected"))};
      if(!existsSync(marker)){
        writeFileSync(marker,"1",{flag:"wx"});
        for(const event of [{type:"step_start"},{type:"text",part:{text:'{"status":"passed","summary":"do-not-copy "quoted" text"}'}},{type:"step_finish",part:{reason:"stop",tokens:{total:0}}}])console.log(JSON.stringify(event));
      }else{
        if(input.includes("do-not-copy")||!JSON.parse(input).instructions.includes("previous response"))process.exit(7);
        const result=spawnSync("opencode",process.argv.slice(2),{input,stdio:["pipe","inherit","inherit"]});
        process.exitCode=result.status??1;
      }
    `,
    );
    f.configure({
      stageAgents: { review: { driver: "opencode", model, command: [process.execPath, shim] } },
    });
    f.cli("run", "--issue", "38");
    const show = () => JSON.parse(f.cli("show", "38", "--json"));
    const before = show();
    assert.equal(before.status, "incomplete");
    assert.equal(before.pull.draft, true);
    const result = spawnSync(process.execPath, [f.cliEntry, "run", "--json"], {
      cwd: f.repo,
      env: f.env,
      timeout: 165000,
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    const after = show();
    const center = JSON.parse(f.cli("coordinator", "38", "--json"));
    const record = center.records[0];
    console.log({
      model,
      status: after.status,
      action: record.decision.action,
      recovered: center.metrics.recovered,
      receipt: record.receipt,
    });
    assert.equal(record.decision.action, "retry-report");
    assert.equal(after.head, before.head);
    assert.equal(after.agentRuns.length, before.agentRuns.length + 1);
    assert.equal(record.status, "verified");
    assert.ok(record.receipt.tokens > 0);
    assert.equal(record.receipt.unknown, 0);
    assert.equal(after.status, "ready");
    assert.equal(JSON.parse(f.cli("audit", "38", "--json")).ok, true);
  },
);
