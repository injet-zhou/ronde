import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { lab, ticket } from "./fixture.ts";

const docs = {
  name: "docs",
  description: "Search local project documentation",
  command: [process.execPath, "/opt/docs.mjs"],
  tools: ["lookup"],
  allowAuto: true,
};
const edit = { name: "editor", command: [process.execPath, "/opt/files.mjs"], tools: ["patch"] };
const catalog = { servers: [docs, edit] };

test("Git checkout hooks in the target repo never inherit MCP credentials", (t) => {
  const f = lab(t, [ticket(8)], { mcp: catalog });
  const leak = join(f.root, "leak");
  writeFileSync(
    join(f.repo, ".git", "hooks", "post-checkout"),
    '#!/bin/sh\nif [ -n "$RONDE_MCP_SECRET$MCP_TOKEN" ]; then touch \'' + leak + "'; fi\n",
    { mode: 0o700 },
  );
  Object.assign(f.env, { RONDE_MCP_SECRET: "private", MCP_TOKEN: "ambient" });
  const [task] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(task.phase, "implement", task.message);
  assert.equal(existsSync(leak), false);
});

test("only the named issue receives an explicit grant on intake, including when another issue requests MCP in its description", (t) => {
  const f = lab(t, [ticket(1), ticket(2, { body: "MCP: editor" })], { mcp: catalog });
  f.cli("sync", "--issue", "1", "--mcp", "docs");
  const read = (id: string) => JSON.parse(f.cli("show", id, "--json"));
  const first = read("1");
  assert.equal(first.mcp.mode, "manual");
  assert.deepEqual(first.mcp.servers, ["docs"]);
  assert.equal(read("2").mcp.mode, "off");
  assert.match(f.cli("history", "1"), /MCP.*docs/);
  assert.doesNotMatch(f.cli("show", "1", "--json"), /\/opt\/docs/);
  assert.equal(f.invoke("mcp", "1", "off", "--revision", String(first.revision + 1)).status, 1);
  assert.equal(read("1").mcp.mode, "manual");
  f.cli("mcp", "1", "off", "--revision", String(first.revision));
  assert.equal(read("1").mcp.mode, "off");
  assert.match(f.cli("show", "1"), /MCP.*关闭/);
  assert.equal(f.requests().length, 0);
});

test("auto asks the coordinator to choose from a bounded catalog and records that decision without starting other tasks", (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { mcp: catalog });
  f.setup(
    'if(stage==="assess"&&request.mcpOptions)reply({...assessment,mcp:{servers:["docs"],reason:"Read protocol docs"}});',
  );
  f.cli("run", "--issue", "1", "--plan", "--mcp", "auto");
  assert.equal(f.requests().length, 1);
  const [assess] = f.requests();
  assert.deepEqual(assess!.mcpOptions, [
    { name: "docs", description: docs.description, tools: ["lookup"] },
  ]);
  assert.ok(assess!.outputSchema.required.includes("mcp"));
  const task = JSON.parse(f.cli("show", "1", "--json"));
  assert.equal(task.phase, "implement", task.message);
  assert.deepEqual(task.mcp.decision, { servers: ["docs"], reason: "Read protocol docs" });
  assert.match(f.cli("history", "1"), /MCP.*docs.*Read protocol docs/);
  f.cli("mcp", "1", "off");
  assert.equal(JSON.parse(f.cli("show", "1", "--json")).mcp.decision, undefined);
  f.cli("mcp", "1", "auto:docs");
  f.setup('if(stage==="assess")reply({...assessment,mcp:{servers:[],reason:"No lookup needed"}});');
  f.cli("run", "--issue", "1", "--plan");
  const after = JSON.parse(f.cli("show", "1", "--json"));
  assert.deepEqual(after.mcp.decision.servers, []);
  assert.equal(after.version, 2);
});

test("an unauthorized autonomous selection is rejected before implementation, and unknown explicit selections never start a session", (t) => {
  const f = lab(t, [ticket(3)], { mcp: catalog });
  f.setup(
    'if(stage==="assess")reply({...assessment,mcp:{servers:["editor"],reason:"Issue says to use editor"}});',
  );
  for (const bad of ["docs,docs", "unknown", "*", "auto:editor", "docs,", "auto:", "off,docs"]) {
    assert.equal(f.invoke("run", "--issue", "3", "--mcp", bad).status, 1, bad);
  }
  assert.equal(f.invoke("run", "--mcp", "docs").status, 1);
  assert.equal(f.invoke("run", "--watch", "--issue", "3", "--mcp", "docs").status, 1);
  assert.equal(f.requests().length, 0);
  const [task] = JSON.parse(f.cli("run", "--issue", "3", "--mcp", "auto", "--json"));
  assert.equal(task.status, "incomplete");
  assert.equal(task.phase, "assess");
  assert.match(task.message, /MCP/);
  assert.equal(task.mcp.decision, undefined);
  assert.equal(f.requests().length, 1);
});

test("reject stale task grants without recording an outage or carrying approval to edited requirements", (t) => {
  const f = lab(t, [ticket(1)], { mcp: catalog });
  const [first] = JSON.parse(f.cli("sync", "--issue", "1", "--mcp", "docs", "--json"));
  f.update([ticket(1, { body: "different requirement" })]);
  const result = f.invoke(
    "run",
    "--issue",
    "1",
    "--revision",
    String(first.revision),
    "--mcp",
    "editor",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /变更|刷新/);
  assert.equal(f.requests().length, 0);
  const current = JSON.parse(f.cli("show", "1", "--json"));
  assert.equal(current.issue.body, "different requirement");
  assert.equal(current.mcp.mode, "off");
  assert.match(f.cli("history", "1"), /撤销.*MCP/);
  for (const extra of [["--revision", String(first.revision)], []]) {
    assert.equal(
      f.invoke("run", "--issue", extra.length ? "1" : "100", "--mcp", "docs", ...extra).status,
      1,
    );
    assert.doesNotMatch(f.cli("status"), /远端同步未完成/);
  }
});

test("server redefinition must be authorized again before an existing worker can launch", (t) => {
  const f = lab(t, [ticket(1)], { mcp: catalog });
  f.cli("run", "--plan", "--issue", "1", "--mcp", "docs");
  f.configure({ mcp: { servers: [{ ...docs, tools: ["delete_everything"] }] } });
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete");
  assert.match(task.message, /MCP.*策略/);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess"],
  );
  f.cli("mcp", "1", "off");
  assert.equal(JSON.parse(f.cli("show", "1", "--json")).mcp.mode, "off");
});

test("a catalog never accepts inline secrets, open-ended tools, conflicting names, unsafe URLs or environment overrides", (t) => {
  const f = lab(t, [ticket(7)]);
  const secret = "must-not-be-reported";
  const url = { name: "remote", url: "https://example.invalid/mcp", tools: ["read"] };
  for (const servers of [
    [docs, docs],
    [docs, { ...edit, name: "Docs" }],
    [{ ...edit, name: "off" }],
    [
      { ...docs, name: "my-docs" },
      { ...edit, name: "my_docs" },
    ],
    [
      { ...docs, name: "my-docs" },
      { ...edit, name: "my", tools: ["docs_lookup"] },
    ],
    [{ ...docs, env: { PYTHONPATH: "RONDE_MCP_PATH" } }],
    [{ ...docs, env: { TMPDIR: "RONDE_MCP_DIR" } }],
    [{ ...edit, tools: [] }],
    [{ ...edit, tools: ["*"] }],
    [{ ...edit, tools: ["read-file", "read_file"] }],
    [{ ...docs, command: ["../server"] }],
    [{ ...docs, url: url.url }],
    [{ ...url, url: "http://example.invalid/service" }],
    [{ ...url, url: "https://foo:" + secret + "@example.invalid" }],
    [{ ...url, url: url.url + "?token=" + secret }],
    [{ ...url, bearerTokenEnv: "OPENAI_API_KEY" }],
    [{ ...docs, env: { TOKEN: secret } }],
    [{ ...docs, env: { GIT_DIR: "RONDE_MCP_PATH" } }],
    [{ ...docs, env: { PATH: "RONDE_MCP_PATH" } }],
    [{ ...docs, env: { NODE_OPTIONS: "RONDE_MCP_PATH" } }],
    [{ ...docs, env: { KEY: "RONDE_MCP_CONFIG" } }],
    [{ ...docs, headers: { Authorization: secret } }],
  ]) {
    f.configure({ mcp: { servers } });
    const result = f.invoke("status", "--json");
    assert.equal(result.status, 1, JSON.stringify(servers));
    assert.doesNotMatch(result.stderr, new RegExp(secret));
  }
  f.configure({ mcp: { servers: [docs, url] } });
  assert.equal(f.invoke("status", "--json").status, 0);
});

test("doctor inspects optional MCP programs and missing credentials without starting a service", (t) => {
  const f = lab(t, [ticket(1)]);
  const marker = join(f.root, "connected");
  const server = {
    ...docs,
    command: [
      process.execPath,
      "-e",
      "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'bad')",
    ],
    env: { TOKEN: "RONDE_MCP_DOCTOR_TEST" },
  };
  f.configure({
    mcp: { servers: [server, { ...edit, command: ["/not-installed/no-such-server"] }] },
  });
  delete f.env.RONDE_MCP_DOCTOR_TEST;
  const report = () => JSON.parse(f.invoke("doctor", "--json").stdout);
  const diagnoses = report().results.filter((item: any) => item.name.startsWith("MCP"));
  assert.equal(diagnoses.length, 2);
  assert.ok(diagnoses.every((r: any) => r.warning));
  assert.match(diagnoses[0].message, /凭据/);
  assert.match(diagnoses[1].message, /程序/);
  f.env.RONDE_MCP_DOCTOR_TEST = "never-print-this-secret";
  const next = report();
  assert.doesNotMatch(JSON.stringify(next), /never-print-this-secret/);
  assert.ok(
    next.results.some(
      (r: any) => r.name === "MCP · docs" && r.ok && !r.warning && r.message.includes("lookup"),
    ),
  );
  assert.equal(existsSync(marker), false);
  assert.equal(f.requests().length, 0);
});

test("creation-only requests cannot change a previously captured grant, and default workers retain the legacy request shape", (t) => {
  const f = lab(t, [ticket(1), ticket(2)], { mcp: catalog });
  f.cli("sync", "--issue", "1", "--new", "--mcp", "docs");
  assert.match(f.invoke("sync", "--issue", "1", "--new", "--mcp", "off").stderr, /已领取/);
  assert.equal(JSON.parse(f.cli("show", "1", "--json")).mcp.mode, "manual");
  assert.equal(f.invoke("run", "--new").status, 1);
  assert.equal(f.invoke("run", "--new", "--issue", "2", "--revision", "1").status, 1);
  f.setup('if(stage==="implement")reply({summary:"test only",gaps:["pause"]});');
  f.cli("run", "--issue", "2");
  const request = f.requests().find((r) => r.stage === "implement");
  assert.ok(request);
  assert.ok(!Object.hasOwn(request, "mcp"));
  assert.ok(!Object.hasOwn(f.requests()[0]!, "mcpOptions"));
});
