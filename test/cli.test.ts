import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { green, review, verification, worker } from "./actors.ts";
import { enableVerify, fixture, lab, local, ticket } from "./fixture.ts";

test("init saves the local policy outside tracked files and never overwrites it", (t) => {
  const f = fixture(t);
  assert.match(f.cli("init", "--repo", "dev/notes", "--label", "pick-me"), /config.json/);
  const c = f.readConfig();
  assert.equal(c.repo, "dev/notes");
  assert.equal(c.base, "main");
  assert.equal(c.label, "pick-me");
  assert.equal(c.maxWorkers, 10);
  assert.equal(c.maxRepairs, 2);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.notEqual(f.invoke("init", "--repo", "dev/other").status, 0);
  assert.deepEqual(f.readConfig(), c);
});

test("sync only imports open labeled issues once and retains the original text after edits", (t) => {
  const one = ticket(1, { body: "first version \n  原文保留" });
  const f = local(t, [one, ticket(2, { labels: [] }), ticket(3, { state: "closed" })]);
  f.cli("sync");
  f.update([{ ...one, body: "second version" }]);
  f.cli("sync");
  const tasks = JSON.parse(f.cli("status", "--json"));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].original.body, one.body);
  assert.equal(tasks[0].issue.body, "second version");
  assert.equal(tasks[0].issue.number, 1);
  assert.equal(tasks[0].phase, "assess");
});

test("help and version work before configuration and malformed commands never start a run", (t) => {
  const f = fixture(t);
  assert.match(f.cli("--help"), /ronde run/);
  assert.match(f.cli("help"), /--watch/);
  assert.match(f.cli("--version"), /^0\.1\.0/);
  assert.notEqual(f.invoke("run", "--watch", "--once").status, 0);
  assert.notEqual(f.invoke("run", "--repo", "elsewhere/test").status, 0);
  assert.notEqual(f.invoke("choose", "2", "3", "extra").status, 0);
});

test("doctor reports specific missing prerequisites without launching an agent", (t) => {
  const f = lab(t, [ticket(1)]);
  const doctor = f.invoke("doctor", "--json");
  assert.equal(doctor.status, 1);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.ok, false);
  assert.match(doctor.stdout, /verifySkill/);
  assert.match(doctor.stdout, /checks/);
  enableVerify(f);
  f.configure({ checks: [{ name: "test", command: [process.execPath, "-v"] }] });
  const green = JSON.parse(f.cli("doctor", "--json"));
  assert.equal(green.ok, true);
  assert.equal(f.requests().length, 0);
});

test("status, detail and history explain the current blocker and link to the evidence", (t) => {
  const f = lab(t, [ticket(7, { title: "\u001b[31m原始标题\u001b[0m" })]);
  f.setup(`if(stage==="implement")reply({summary:"cannot run",gaps:["缺少依赖缓存"]});`);
  f.cli("run", "--once");
  const status = f.cli("status");
  assert.match(status, /原始标题/);
  assert.ok(!status.includes("\u001b"));
  assert.match(status, /缺少依赖缓存/);
  assert.match(status, /ronde retry 7/);
  const details = f.cli("show", "7");
  assert.match(details, /Update item 7/);
  assert.match(details, /Inspect README/);
  assert.match(details, /issue-7/);
  const events = JSON.parse(f.cli("history", "7", "--json"));
  assert.equal(events[0].phase, "assess");
  assert.equal(events.at(-1).status, "incomplete");
  assert.ok(events.some((event: { detail: string }) => event.detail.includes("evidence")));
  assert.equal(f.invoke("show", "99").status, 1);
});

test("offline demo uses a throwaway remote and leaves a real reviewed patch, a blocked issue and a visual decision", (t) => {
  const f = fixture(t);
  f.env.TMPDIR = f.root;
  const { root, tasks } = JSON.parse(f.cli("demo", "--json"));
  assert.ok(root.startsWith(f.root + "/"));
  assert.equal(tasks[0].status, "ready", tasks[0].message);
  assert.equal(tasks[1].status, "waiting");
  assert.equal(tasks[2].status, "decision", tasks[2].message);
  const brief = tasks[2].spec;
  assert.ok(brief.sources.includes("inbox.mjs"));
  assert.notEqual(brief.goal, brief.issue.title);
  assert.ok(brief.problem.observations.some((line: string) => line.includes("42")));
  assert.equal(f.git("-C", root, "status", "--porcelain"), "");
  assert.match(f.git("-C", root, "show", "ronde/issue-1:badge.mjs"), /99\+/);
  f.cli("-C", root, "choose", "3", "2");
  const second = JSON.parse(f.cli("-C", root, "run", "--json"));
  assert.equal(second[2].status, "ready", second[2].message);
  const file = join(f.root, "actual.svg");
  const output = openSync(file, "wx");
  try {
    const actual = spawnSync(process.execPath, ["inbox.mjs"], {
      cwd: second[2].worktree,
      env: f.env,
      stdio: ["ignore", output, "inherit"],
    });
    assert.ifError(actual.error);
    assert.equal(actual.status, 0);
  } finally {
    closeSync(output);
  }
  assert.equal(readFileSync(file, "utf8").trim(), brief.design.directions[1].svg);
  assert.match(
    second[2].verification.items.find((r: { id: string }) => r.id === "V1").evidence,
    /SVG/,
  );
  assert.equal(f.git("status", "--porcelain"), "");
});

test("unsafe repository policy paths and malformed commands fail validation before any agent runs", (t) => {
  const f = lab(t, [ticket(6)]);
  f.configure({ verificationPaths: ["../outside"] });
  assert.notEqual(f.invoke("run", "--plan").status, 0);
  f.configure({ verificationPaths: [], verifySkill: "/tmp/verify-any/SKILL.md" });
  assert.notEqual(f.invoke("run", "--plan").status, 0);
  f.configure({ verifySkill: null, checks: [{ name: "bad", command: ["bad\0arg"] }] });
  assert.notEqual(f.invoke("run", "--plan").status, 0);
  assert.equal(f.requests().length, 0);
});

test("JSON mode works for initialization, usage and diagnostics including malformed commands", (t) => {
  const f = fixture(t);
  const help = JSON.parse(f.cli("--help", "--json"));
  assert.equal(help.name, "ronde");
  assert.match(help.usage, /ronde run/);
  assert.equal(JSON.parse(f.cli("--version", "--json")).version, help.version);
  const setup = JSON.parse(f.cli("init", "--repo", "Dev/Notes", "--json"));
  assert.equal(setup.config, f.config);
  assert.equal(setup.repo, "dev/notes");
  assert.equal(setup.base, "main");
  assert.equal(setup.label, "agent-ready");
  const malformed = f.invoke("run", "--once", "--watch", "--json");
  assert.equal(malformed.status, 1);
  assert.equal(malformed.stdout, "");
  assert.match(JSON.parse(malformed.stderr).error, /--once/);
  const missing = f.invoke("show", "97", "--json");
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stderr).error, /#97/);
});

test("Git directory overrides from a calling hook cannot redirect the selected repository", (t) => {
  const f = lab(t, [ticket(68)]);
  enableVerify(f);
  f.configure({ checks: green });
  f.setup(worker + review + verification);
  f.env.GIT_DIR = join(f.root, "unrelated-missing-dir");
  f.env.GIT_INDEX_FILE = join(f.root, "wrong-index");
  f.env.GIT_WORK_TREE = f.root;
  f.env.GIT_COMMON_DIR = join(f.root, "irrelevant-common");
  const [task] = JSON.parse(f.cli("-C", f.repo, "run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.ok(!existsSync(f.env.GIT_INDEX_FILE));
  assert.ok(!existsSync(f.env.GIT_DIR));
});

test("the issue view distinguishes an upcoming choice from implementation and shows the actual review probes", (t) => {
  const f = lab(t, [ticket(71), ticket(72)], { checks: green });
  enableVerify(f);
  f.setup(
    'if(stage==="assess"&&issue.number===72)reply({...assessment,draft:{...draft,questions:["Keep API?"]}});' +
      worker +
      review +
      verification,
  );
  const run = f.cli("run");
  assert.match(run, /ronde answer 72/);
  assert.doesNotMatch(run, /等待确认 · 实现/);
  assert.doesNotMatch(run, /待人工合并 · 合并核对/);
  const detail = f.cli("show", "71");
  assert.match(detail, /Inspect duplicate/);
  assert.match(detail, /One match/);
  assert.equal(detail.split("待人工合并").length, 2);
});

test("init discovers a project feature map stored beside its only verify skill", (t) => {
  const f = fixture(t);
  const path = "skills/verify-checkout";
  mkdirSync(join(f.repo, path), { recursive: true });
  writeFileSync(join(f.repo, path, "SKILL.md"), "verify checkout");
  writeFileSync(join(f.repo, path, "FEATURE_MAP.md"), "F1 Checkout");
  f.cli("init", "--repo", "dev/notes");
  assert.equal(f.readConfig().featureMap, path + "/FEATURE_MAP.md");
  assert.equal(f.readConfig().verifySkill, path + "/SKILL.md");
});

test("active views omit archived tasks while retaining their confirmed merge for dependencies and metrics", (t) => {
  const f = lab(t, [ticket(73), ticket(74, { dependencies: [73] })], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [a] = JSON.parse(f.cli("run", "--json"));
  f.git("merge", "--ff-only", a.branch);
  f.git("push", "-q", "origin", "main");
  writeFileSync(
    join(f.forge, "pulls", "73.json"),
    JSON.stringify({ ...a.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const active = JSON.parse(f.cli("sync", "--active", "--json"));
  assert.equal(active.length, 1);
  assert.equal(active[0].issue.number, 74);
  assert.equal(active[0].status, "queued");
  const [next] = JSON.parse(f.cli("run", "--active", "--json"));
  assert.equal(next.status, "ready", next.message);
  assert.equal(next.base, a.head);
  assert.equal(JSON.parse(f.cli("status", "--active", "--json")).length, 1);
  assert.equal(JSON.parse(f.cli("status", "--json")).length, 2);
  assert.equal(JSON.parse(f.cli("show", "73", "--json")).status, "done");
  assert.equal(JSON.parse(f.cli("metrics", "--json")).merged, 1);
});

test("an explicit local demo merge unlocks the dependent at the merged revision and enables trial recording", (t) => {
  const f = fixture(t);
  f.env.TMPDIR = f.root;
  const { root, tasks, mergeScript } = JSON.parse(f.cli("demo", "--json"));
  assert.ok(typeof mergeScript === "string" && mergeScript.startsWith(f.root + "/"));
  const merge = (n: string) =>
    spawnSync(process.execPath, [mergeScript, n], {
      cwd: f.repo,
      env: f.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  const remote = join(root, "..", "origin.git");
  const baseline = () => f.git("--git-dir", remote, "rev-parse", "main");
  const before = baseline();
  assert.notEqual(merge("2").status, 0);
  assert.notEqual(merge("../target").status, 0);
  assert.equal(baseline(), before);
  assert.deepEqual(tasks[0].spec.scope, ["badge.mjs", "badge.test.mjs"]);
  const attention = () => JSON.parse(f.cli("-C", root, "status", "--attention", "--json"));
  assert.deepEqual(attention(), [tasks[0], tasks[2]]);
  const first = merge("1");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(baseline(), tasks[0].head);
  assert.notEqual(merge("1").status, 0);
  assert.equal(JSON.parse(f.cli("-C", root, "show", "1", "--json")).status, "ready");
  const [merged, dependent] = JSON.parse(f.cli("-C", root, "run", "--report", "--json"));
  assert.equal(merged.status, "done", merged.message);
  assert.equal(dependent.base, merged.head);
  assert.deepEqual(
    attention().map((t: { issue: { number: number } }) => t.issue.number),
    [2, 3],
  );
  assert.equal(dependent.status, "ready", dependent.message);
  assert.ok(dependent.spec.acceptance[0].criterion.includes("1200"));
  assert.equal(merged.maintenance?.candidate, merged.head);
  assert.equal(dependent.maintenance?.candidate, dependent.head);
  assert.equal(
    f.git("-C", root, "diff", "--name-only", merged.head + "..." + dependent.head),
    "badge.test.mjs",
  );
  assert.equal(f.git("-C", root, "rev-list", "--count", merged.head + ".." + dependent.head), "1");
  assert.equal(f.git("-C", root, "rev-list", "--count", merged.base + ".." + merged.head), "2");
  assert.equal(
    f.git("-C", root, "diff", "--name-only", merged.base + "..." + merged.head + "^"),
    "badge.mjs",
  );
  assert.equal(
    f.git("-C", root, "diff", "--name-only", merged.head + "^", merged.head),
    "badge.test.mjs",
  );
  assert.equal(dependent.maintenance.changes[0].path, "badge.test.mjs");
  assert.deepEqual(dependent.maintenance.changes[0].requirementIds, ["A1"]);
  assert.ok(dependent.pull.body.includes("badge.test.mjs"));
  const evidence = dependent.verification.items.map((i: { evidence: string }) => i.evidence);
  assert.equal(new Set(evidence).size, evidence.length);
  assert.ok(evidence.some((text: string) => text.includes("1200")));
  f.cli("-C", root, "record", "1", "--minutes", "2", "--baseline", "15", "--regression", "no");
  const stats = JSON.parse(f.cli("-C", root, "metrics", "--json"));
  assert.equal(stats.savedMinutes, 13);
  assert.equal(stats.tasks[0].tokens, 0);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("doctor checks the actual remote base, not the user's current branch", (t) => {
  const f = lab(t, [ticket(96)], { checks: green });
  const skill = "skills/verify-base/SKILL.md";
  mkdirSync(join(f.repo, "skills", "verify-base"), { recursive: true });
  writeFileSync(join(f.repo, skill), "Verify all rows");
  f.git("add", skill);
  f.git("commit", "-qm", "local only");
  f.configure({ verifySkill: skill });
  const localOnly = f.invoke("doctor", "--json");
  assert.equal(localOnly.status, 1, localOnly.stdout);
  assert.ok(
    JSON.parse(localOnly.stdout).results.some(
      (r: { name: string; ok: boolean }) => r.name === "verifySkill" && !r.ok,
    ),
  );
  f.git("push", "-q", "origin", "main");
  f.git("switch", "-q", "--detach", "HEAD~1");
  const original = f.git("rev-parse", "HEAD");
  const healthy = JSON.parse(f.cli("doctor", "--json"));
  assert.equal(healthy.ok, true);
  assert.equal(f.git("rev-parse", "HEAD"), original);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.requests().length, 0);
});

test("doctor can inspect a new remote revision without updating the user's worktree or branches", (t) => {
  const f = lab(t, [ticket(97)], { checks: green });
  const initial = f.git("rev-parse", "HEAD");
  const peer = join(f.root, "other");
  f.git("clone", "-q", f.remote, peer);
  const skill = "skills/verify-remote/SKILL.md";
  mkdirSync(join(peer, "skills", "verify-remote"), { recursive: true });
  writeFileSync(join(peer, skill), "Read the new skill");
  f.git("-C", peer, "add", skill);
  f.git(
    "-C",
    peer,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "add remote skill",
  );
  f.git("-C", peer, "push", "-q", "origin", "main");
  f.configure({ verifySkill: skill });
  const report = JSON.parse(f.cli("doctor", "--json"));
  assert.equal(report.ok, true);
  assert.ok(
    report.results.some(
      (r: { name: string; message: string }) =>
        r.name === "base" &&
        r.message.includes(f.git("-C", peer, "rev-parse", "HEAD").slice(0, 12)),
    ),
  );
  assert.equal(f.git("rev-parse", "HEAD"), initial);
  assert.equal(f.git("rev-parse", "origin/main"), initial);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("doctor explains the read-only Codex skill location without treating a usable verification file as missing", (t) => {
  const f = lab(t, [ticket(114)], { checks: green });
  enableVerify(f);
  f.configure({ agent: { driver: "codex", command: [process.execPath] } });
  const report = JSON.parse(f.cli("doctor", "--json"));
  assert.equal(report.ok, true);
  const file = report.results.find((item: { name: string }) => item.name === "verifySkill");
  assert.ok(file.ok);
  assert.match(file.message, /只读/);
  assert.equal(f.requests().length, 0);
});

test("doctor checks the default Codex flags via help only and rejects a binary missing an isolation option", (t) => {
  const f = lab(t, [ticket(119)], { checks: green });
  enableVerify(f);
  f.configure({ agent: { driver: "codex", command: ["codex"] } });
  f.env.PATH = f.root + ":" + process.env.PATH;
  const cli = join(f.root, "codex");
  const help = (extra: string) => {
    writeFileSync(
      cli,
      '#!/bin/sh\nif [ "$*" != "exec --help" ]; then touch ' +
        join(f.root, "unexpected") +
        ';exit 1;fi\nprintf "%s\\n" "Usage: codex exec [OPTIONS] --sandbox --ephemeral --json --output-schema -o, --output-last-message ' +
        extra +
        '"\n',
    );
    chmodSync(cli, 0o700);
  };
  help("");
  const old = f.invoke("doctor", "--json");
  assert.equal(old.status, 1, old.stdout);
  assert.match(old.stdout, /--no-subagents/);
  help("--no-subagents");
  const good = JSON.parse(f.cli("doctor", "--json"));
  assert.equal(good.ok, true);
  assert.equal(existsSync(join(f.root, "unexpected")), false);
  assert.equal(f.requests().length, 0);
});

test("doctor lists ambiguous verification candidates on the actual target and ignores uncommitted entries", (t) => {
  const f = lab(t, [ticket(120)], { checks: green });
  for (const name of ["product", "billing", "draft"]) {
    const dir = join(f.repo, "skills", "verify-" + name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "test");
    if (name !== "draft") f.git("add", dir);
  }
  f.git("commit", "-qm", "add skills");
  f.git("push", "-q", "origin", "main");
  const result = f.invoke("doctor", "--json");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /将跳过独立验收/);
  assert.match(result.stdout, /skills\/verify-product\/SKILL.md/);
  assert.match(result.stdout, /skills\/verify-billing\/SKILL.md/);
  assert.doesNotMatch(result.stdout, /verify-draft/);
  assert.equal(f.requests().length, 0);
});

test("doctor rejects an invalid local issue source before dispatch", (t) => {
  const f = lab(t, [ticket(121)], { checks: green });
  enableVerify(f);
  writeFileSync(join(f.forge, "issues.json"), JSON.stringify([{ number: 121 }]));
  const result = f.invoke("doctor", "--json");
  assert.equal(result.status, 1);
  assert.equal(
    JSON.parse(result.stdout).results.find((r: { name: string }) => r.name === "local").ok,
    false,
  );
  assert.equal(f.requests().length, 0);
});

test("human effort is charged once with a successful decision, can be corrected and survives merge", (t) => {
  const f = fixture(t);
  f.env.TMPDIR = f.root;
  const { root, mergeScript } = JSON.parse(f.cli("demo", "--json"));
  const cli = (...args: string[]) => f.cli("-C", root, ...args);
  const fail = (...args: string[]) => {
    const r = f.invoke("-C", root, ...args);
    assert.equal(r.status, 1, r.stderr);
    return r.stderr;
  };
  const get = () => JSON.parse(cli("show", "3", "--json"));
  cli("record", "3", "--minutes", "1.25");
  for (const input of ["-1", "NaN", "1e6", "0x4", ""])
    assert.match(fail("choose", "3", "2", "--version", "1", "--add-minutes=" + input), /分钟/);
  assert.match(fail("run", "--add-minutes", "1"), /不支持/);
  assert.equal(get().trial.humanMinutes, 1.25);
  const choose = ["--add-minutes", "0.5", "choose", "3", "2", "--version", "1"];
  cli(...choose);
  assert.match(fail(...choose), /版本/);
  assert.equal(get().trial.humanMinutes, 1.75);
  assert.match(cli("history", "3"), /选择方向 .*人工 \+0.5 分钟/);
  assert.match(
    fail("record", "3", "--minutes", "2", "--add-minutes", "1"),
    /--minutes.*--add-minutes/,
  );
  cli("record", "3", "--add-minutes", "0.25", "--baseline", "10");
  assert.equal(get().trial.humanMinutes, 2);
  cli("run", "--report");
  const merged = spawnSync(process.execPath, [mergeScript, "3"], {
    cwd: root,
    env: f.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(merged.status, 0, merged.stderr);
  cli("sync");
  const stats = () => JSON.parse(cli("metrics", "--json"));
  assert.equal(stats().merged, 1);
  assert.equal(stats().savedMinutes, 8);
  cli("record", "3", "--add-minutes", "1.3", "--regression", "no");
  assert.equal(stats().savedMinutes, 6.7);
  cli("record", "3", "--minutes", "3");
  assert.equal(stats().savedMinutes, 7);
  assert.equal(stats().observed, 1);
});

test("init detects checks and verification in the selected base without switching branches", (t) => {
  const f = fixture(t);
  const skill = "skills/verify-base";
  mkdirSync(join(f.repo, skill), { recursive: true });
  writeFileSync(join(f.repo, skill, "SKILL.md"), "Run the base flow");
  writeFileSync(join(f.repo, skill, "FEATURE_MAP.md"), "F1 Core flow");
  writeFileSync(
    join(f.repo, "package.json"),
    JSON.stringify({ scripts: { check: "node test.js" } }),
  );
  f.git("add", ".");
  f.git("commit", "-qm", "Default verification");
  f.git("push", "-q", "origin", "main");
  f.git("switch", "-qc", "local-experiment");
  f.git("mv", skill, "skills/verify-local");
  writeFileSync(join(f.repo, "package.json"), JSON.stringify({ scripts: { test: "node try.js" } }));
  writeFileSync(join(f.repo, "FEATURE_MAP.md"), "F2 Partial flow");
  const before = f.git("status", "--porcelain");
  const output = f.cli("init", "--base", "main", "--repo", "Dev/Notes");
  const policy = f.readConfig();
  assert.deepEqual(policy.checks, [{ name: "check", command: ["npm", "run", "check"] }]);
  assert.equal(policy.verifySkill, skill + "/SKILL.md");
  assert.equal(policy.featureMap, skill + "/FEATURE_MAP.md");
  for (const expected of [
    "dev/notes",
    "main",
    "check",
    policy.verifySkill,
    policy.featureMap,
    "origin/main",
  ])
    assert.ok(output.includes(expected), output);
  assert.equal(f.git("status", "--porcelain"), before);
  assert.equal(f.git("branch", "--show-current"), "local-experiment");
});

test("init will not borrow config from an unrelated checkout if the base has not been fetched", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, "package.json"), "unfinished JSON");
  writeFileSync(join(f.repo, "FEATURE_MAP.md"), "unrelated");
  const result = JSON.parse(
    f.cli("init", "--repo", "dev/notes", "--base", "release/next", "--json"),
  );
  assert.deepEqual(result.checks, []);
  assert.equal(result.detectedFrom, null);
  assert.equal(result.featureMap, null);
  assert.equal(result.verifySkill, null);
  assert.equal(result.base, "release/next");
});

test("init never derives a GitHub repository from a hostname suffix", (t) => {
  const f = fixture(t);
  f.git("remote", "set-url", "origin", "https://notgithub.com/company/project.git");
  const result = f.invoke("init", "--json");
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stderr).error, /--repo/);
  assert.ok(!existsSync(f.config));
  f.git("remote", "set-url", "origin", "ssh://git@GitHub.com/Company/Project.git");
  assert.equal(JSON.parse(f.cli("init", "--json")).repo, "company/project");
});

test("init uses the full origin HEAD ref even when a local branch shadows its short name", (t) => {
  const f = fixture(t);
  f.git("remote", "set-head", "origin", "main");
  f.git("branch", "origin/main");
  f.git("switch", "--detach", "-q");
  const setup = JSON.parse(f.cli("init", "--repo", "dev/notes", "--json"));
  assert.equal(setup.base, "main");
  assert.equal(setup.detectedFrom, "refs/remotes/origin/main");
  assert.equal(f.git("branch", "--show-current"), "");
});

test("init can discover a local-only base's custom verification map and ignores symlink manifests", (t) => {
  const f = fixture(t);
  f.git("switch", "-qc", "next");
  const verify = "custom/verify-next";
  mkdirSync(join(f.repo, verify), { recursive: true });
  writeFileSync(join(f.repo, verify, "SKILL.md"), "Local checks");
  writeFileSync(join(f.repo, verify, "FEATURE_MAP.md"), "F1 Next");
  symlinkSync("README.md", join(f.repo, "package.json"));
  f.git("add", ".");
  f.git("commit", "-qm", "Prepare next");
  f.git("switch", "-q", "main");
  const setup = JSON.parse(
    f.cli(
      "init",
      "--base",
      "next",
      "--repo",
      "dev/notes",
      "--verify",
      verify + "/SKILL.md",
      "--json",
    ),
  );
  assert.equal(setup.featureMap, verify + "/FEATURE_MAP.md");
  assert.deepEqual(setup.checks, []);
  assert.equal(setup.detectedFrom, "refs/heads/next");
});

test("init preserves a trailing space in the chosen checkout and cannot select its sibling", (t) => {
  const f = fixture(t);
  const second = f.repo + " ";
  f.git("clone", "-q", f.remote, second);
  const init = JSON.parse(f.cli("-C", second, "init", "--repo", "dev/other", "--json"));
  assert.equal(init.config, join(second, ".git", "ronde", "config.json"));
  assert.ok(!existsSync(f.config));
  assert.ok(existsSync(init.config));
});

test("doctor identifies test directories on the target and checks literal verification paths without changing policy", (t) => {
  const f = lab(t, [ticket(204)], { checks: green });
  enableVerify(f);
  mkdirSync(join(f.repo, "tests"));
  writeFileSync(join(f.repo, "tests", "button[open].ts"), "assert(button.open)\n");
  symlinkSync("tests", join(f.repo, "shortcut"));
  f.git("add", "tests", "shortcut");
  f.git("commit", "-qm", "Tracked assertions");
  f.git("push", "-q", "origin", "main");
  f.git("switch", "-q", "--detach", "HEAD~1");
  mkdirSync(join(f.repo, "e2e"));
  writeFileSync(join(f.repo, "e2e", "local.js"), "not on remote\n");
  const check = () => {
    const report = JSON.parse(f.cli("doctor", "--json"));
    assert.equal(report.ok, true);
    const field = report.results.find((r: { name: string }) => r.name === "verificationPaths");
    assert.ok(field, "verificationPaths coverage should be visible");
    return field;
  };
  const hint = check();
  assert.equal(hint.warning, true);
  assert.match(hint.message, /tests/);
  assert.doesNotMatch(hint.message, /e2e/);
  assert.deepEqual(f.readConfig().verificationPaths, []);
  f.configure({ verificationPaths: ["tests", "tests/button[open].ts"] });
  const exact = check();
  assert.equal(exact.ok, true);
  assert.ok(!exact.warning);
  assert.ok(exact.message.includes("tests/button[open].ts"));
  f.configure({ verificationPaths: ["tests/*.ts", "e2e", "shortcut"] });
  const empty = check();
  assert.equal(empty.warning, true);
  assert.match(empty.message, /字面路径/);
  assert.ok(empty.message.includes("tests/*.ts"));
  assert.match(empty.message, /e2e/);
  assert.match(empty.message, /shortcut/);
  assert.match(f.cli("doctor"), /! verificationPaths/);
  assert.deepEqual(f.readConfig().verificationPaths, ["tests/*.ts", "e2e", "shortcut"]);
  assert.equal(f.requests().length, 0);
});
