import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

export const entrypoint = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

export function fixture(t: TestContext, cliEntry = entrypoint) {
  const root = mkdtempSync(join(tmpdir(), "ronde-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project");
  const remote = join(root, "remote.git");
  const data = join(repo, ".git", "ronde");
  const config = join(data, "config.json");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: repo,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ronde@example.invalid");
  git("config", "user.name", "Ronde Tests");
  git("init", "--bare", "-q", "-b", "main", remote);
  git("remote", "add", "origin", remote);
  writeFileSync(join(repo, "README.md"), "initial\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("push", "-qu", "origin", "main");
  function invoke(...args: string[]) {
    const out = join(root, "stdout");
    const err = join(root, "stderr");
    const stdout = openSync(out, "w");
    const stderr = openSync(err, "w");
    try {
      const result = spawnSync(process.execPath, [cliEntry, ...args], {
        cwd: repo,
        env,
        stdio: ["ignore", stdout, stderr],
        timeout: 30000,
      });
      return { ...result, stdout: readFileSync(out, "utf8"), stderr: readFileSync(err, "utf8") };
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
  }
  function cli(...args: string[]) {
    const r = invoke(...args);
    if (r.status !== 0) throw new Error([args.join(" "), r.error, r.stderr, r.stdout].join("\n"));
    return r.stdout;
  }
  function readConfig() {
    return JSON.parse(readFileSync(config, "utf8"));
  }
  return { root, repo, remote, data, config, env, git, invoke, cli, readConfig, cliEntry };
}
export type Ticket = {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  dependencies: number[];
};
export function ticket(number: number, patch: Partial<Ticket> = {}) {
  return {
    number,
    title: "Task " + number,
    body: "Update item " + number,
    state: "open",
    labels: ["pick-me"],
    dependencies: [],
    ...patch,
  };
}

export function local(
  t: TestContext,
  issues: Ticket[],
  options: Record<string, unknown> = {},
  cliEntry = entrypoint,
) {
  const f = fixture(t, cliEntry);
  f.cli("init", "--repo", "dev/notes", "--label", "pick-me");
  const forge = join(f.data, "forge");
  mkdirSync(join(forge, "pulls"), { recursive: true });
  function update(tickets: Ticket[]) {
    writeFileSync(join(forge, "issues.json"), JSON.stringify(tickets));
  }
  update(issues);
  const configure = (patch: Record<string, unknown>) =>
    writeFileSync(f.config, JSON.stringify({ ...f.readConfig(), ...patch }));
  configure({ forge: "local", ...options });
  return { ...f, forge, update, configure };
}

export function lab(
  t: TestContext,
  issues: Ticket[],
  policy: Record<string, unknown> = {},
  cliEntry = entrypoint,
) {
  const f = local(t, issues, policy, cliEntry);
  const script = join(f.root, "agent.mjs");
  const trace = join(f.root, "trace.ndjson");
  const setup = (body: string) =>
    writeFileSync(
      script,
      `
    import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
    const request=JSON.parse(readFileSync(0,"utf8"));
    const {stage,issue}=request;
    const trace=${JSON.stringify(trace)};
    appendFileSync(trace,JSON.stringify({ ...request, pid:process.pid,cwd:process.cwd() })+"\\n");
    const draft={
      goal:issue.title,scope:["README.md"],nonGoals:["No API changes"],
      acceptance:[{criterion:"Item "+issue.number+" exists",method:"Inspect README"}],
      preserve:[{criterion:"Keep initial",method:"grep initial README.md"}],
      questions:[],
    };
    const assessment={goalClear:true,changeClear:true,visual:false,sources:["README.md"],suggestedDependencies:[909],draft};
    function reply(result, tokens=17){ console.log(JSON.stringify({result,tokens}));process.exit(0); }
    ${body}
    if(stage==="assess") reply(assessment);
    throw new Error("unexpected stage "+stage);
  `,
    );
  setup("");
  f.configure({ agent: { driver: "json", command: [process.execPath, script] } });
  const requests = (): Array<Record<string, any>> => {
    try {
      return readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  // Concurrent readers can reach the trace in either order, on the same revision.
  function assertStages(...expected: (string | ["review", "verify"])[]) {
    const trace = requests();
    let index = 0;
    for (const step of expected) {
      if (typeof step === "string") {
        assert.equal(trace[index++]?.stage, step);
        continue;
      }
      const pair = trace.slice(index, index + 2);
      assert.deepEqual(pair.map((r) => r.stage).sort(), step);
      assert.ok(pair[0]!.head && pair[0]!.base);
      assert.equal(pair[0]!.head, pair[1]!.head);
      assert.equal(pair[0]!.base, pair[1]!.base);
      assert.equal(pair[0]!.issue.number, pair[1]!.issue.number);
      index += 2;
    }
    assert.equal(trace.length, index);
  }
  return { ...f, setup, requests, assertStages, trace };
}

export function enableVerify(f: ReturnType<typeof local>) {
  const dir = ".agents/skills/verify-readme";
  mkdirSync(join(f.repo, dir), { recursive: true });
  writeFileSync(
    join(f.repo, dir, "SKILL.md"),
    "Read README.md. Verify the requested item and retained content.\n",
  );
  f.git("add", dir);
  f.git("commit", "-qm", "add verification");
  f.git("push", "-q", "origin", "main");
  f.configure({ verifySkill: dir + "/SKILL.md" });
}

export function controlledRun(f: ReturnType<typeof lab>, ...args: string[]) {
  const bootstrap = `process.env.TEST_CLI_OWNER=String(process.pid);
    process.argv=[process.execPath,"ronde","run",...${JSON.stringify(args)}];await import(${JSON.stringify(pathToFileURL(f.cliEntry).href)});`;
  const file = join(f.root, "controller-error");
  const fd = openSync(file, "w");
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", bootstrap], {
      cwd: f.repo,
      env: f.env,
      stdio: ["ignore", "ignore", fd],
      killSignal: "SIGKILL",
      timeout: 10000,
    });
    return { ...result, stderr: readFileSync(file, "utf8") };
  } finally {
    closeSync(fd);
  }
}

export function crashController(f: ReturnType<typeof lab>) {
  const result = controlledRun(f);
  assert.equal(result.signal, "SIGKILL");
}
