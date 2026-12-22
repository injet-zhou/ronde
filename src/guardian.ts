#!/usr/bin/env node
// Standalone by design. A broken scheduler, Effect installation, SQLite file
// or worker pool must not prevent diagnosis, alerting or offline patch review.
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Adviser } from "./guardian-opencode.ts";

type Command = readonly string[];
type Executor = Command | "opencode";
type Policy = {
  service: string;
  enabled: boolean;
  fault: string;
  source: string;
  revision: string;
  state: string;
  heartbeat: string;
  probe: Command;
  maxAgeSeconds: number;
  timeoutSeconds: number;
  authorizeExternal: boolean;
  authorizeNormal?: boolean;
  normalExecutor?: Executor;
  executor: Executor;
  agent?: Adviser;
  reproduce: Command;
  regression: string;
  test: Command;
  checks: Command[];
  review: Executor;
  dependencies?: boolean;
  repairPaths?: string[];
};
export type ImprovementWorker = (job: {
  root: string;
  command: Command;
  input: string;
  revision: string;
  until: number;
}) => Promise<{ key: string; receipt: string; ok: boolean }>;

export type RepairResult = {
  status: "healthy" | "disabled" | "alert" | "verified" | "attempting";
  fault: string;
  attempts: number;
  path?: "normal" | "external";
  at: string;
  reason?: string;
  steps?: string[];
  patch?: string;
  rollback?: string;
  hash?: string;
  worker?: Awaited<ReturnType<ImprovementWorker>>;
  uncertain?: boolean;
  rollbackHash?: string;
  usage?: { tokens: number; unknown: number };
  revision?: string;
  pid?: number;
};
type Result = RepairResult;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
function atomic(file: string, value: unknown) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  renameSync(tmp, file);
}
function json(path: string) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > 256 * 1024) throw Error("记录无效");
  return JSON.parse(readFileSync(path, "utf8"));
}
function command(cmd: unknown): cmd is Command {
  return (
    Array.isArray(cmd) &&
    !!cmd.length &&
    cmd.every((s) => typeof s === "string" && s.length > 0 && !s.includes("\0"))
  );
}
function policy(path: string): Policy {
  const config = lstatSync(path);
  if (config.mode & 0o022 || config.uid !== process.getuid?.())
    throw Error("监护配置必须由当前用户独占写入");
  const p = json(path);
  const roots = p?.repairPaths ?? ["src/"];
  if (
    !Array.isArray(roots) ||
    !roots.length ||
    roots.some(
      (s: unknown) =>
        typeof s !== "string" ||
        !/^[\w-][\w./-]*$/.test(s) ||
        s.split("/").some((v) => v.startsWith(".")) ||
        /^(?:test|node_modules|skills)(?:\/|$)/.test(s),
    )
  )
    throw Error("无效的修复范围");
  if ([p?.executor, p?.normalExecutor, p?.review].includes("opencode")) {
    const a = p?.agent;
    if (
      !a ||
      typeof a.model !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(a.model) ||
      typeof a.executable !== "string" ||
      !isAbsolute(a.executable) ||
      typeof a.problem !== "string" ||
      !a.problem.trim() ||
      a.problem.length > 8192 ||
      !Number.isSafeInteger(a.maxTokens) ||
      a.maxTokens <= 0 ||
      !Array.isArray(a.files) ||
      !a.files.length ||
      a.files.length > 16 ||
      new Set(a.files).size !== a.files.length ||
      a.files.some(
        (f: unknown) =>
          typeof f !== "string" ||
          !/^src\/(?:[\w-]+\/)*[\w-][\w.-]*\.[cm]?[jt]sx?$/.test(f) ||
          !roots.some((root: string) => (root.endsWith("/") ? f.startsWith(root) : f === root)),
      )
    )
      throw Error("改进模型需单独指定程序、模型、预算及源码范围");
  }
  const executor = (v: unknown) => v === "opencode" || command(v);
  const bounded = (v: unknown) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 86400;
  if (
    !p ||
    typeof p.service !== "string" ||
    !p.service.trim() ||
    typeof p.enabled !== "boolean" ||
    typeof p.fault !== "string" ||
    !/^(dispatcher|[a-f0-9]{64})$/.test(p.fault) ||
    ![p.source, p.state, p.heartbeat].every((f) => typeof f === "string" && isAbsolute(f)) ||
    typeof p.revision !== "string" ||
    !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(p.revision) ||
    !bounded(p.maxAgeSeconds) ||
    !bounded(p.timeoutSeconds) ||
    ![p.probe, p.test, p.reproduce].every(command) ||
    !executor(p.executor) ||
    !executor(p.review) ||
    (p.normalExecutor !== undefined && !executor(p.normalExecutor)) ||
    !Array.isArray(p.checks) ||
    !p.checks.length ||
    !p.checks.every(command) ||
    typeof p.regression !== "string" ||
    !/^test\/(?:[\w-]+\/)*[\w.-]+$/.test(p.regression) ||
    p.regression.split("/").some((s: string) => s.startsWith(".")) ||
    (p.review !== "opencode" &&
      (JSON.stringify(p.review) === JSON.stringify(p.executor) ||
        JSON.stringify(p.review) === JSON.stringify(p.normalExecutor)))
  )
    throw Error("请核对独立监护配置");
  if (!p.enabled) return { ...p, repairPaths: roots };
  // Never create the attempt ledger or patch inside the production checkout.
  const source = realpathSync(p.source);
  const state = resolve(p.state);
  if (state === source || state.startsWith(source + sep) || state.split(sep).includes(".git"))
    throw Error("监护记录须独立于生产仓库");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const folder = lstatSync(state);
  if (
    realpathSync(state) !== state ||
    !folder.isDirectory() ||
    folder.mode & 0o022 ||
    folder.uid !== process.getuid?.()
  )
    throw Error("监护目录不可共享写入");
  if (p.dependencies && realpathSync(join(source, "node_modules")) !== join(source, "node_modules"))
    throw Error("依赖目录异常");
  return { ...p, source, state, repairPaths: roots };
}

function run(
  cmd: Command,
  cwd: string,
  timeout: number,
  input = "",
  env?: NodeJS.ProcessEnv,
  limit = 2 * 1024 * 1024,
) {
  if (timeout <= 0) throw Error("已达到处置时限");
  return new Promise<{ code: number; out: string; expired: boolean }>((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        ...env,
        RONDE_REPAIR_GUARD: "1",
      },
    });
    let out = "",
      expired = false,
      overflow = false;
    const end = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* process already exited */
        }
    };
    const timer = setTimeout(() => {
      expired = true;
      end();
    }, timeout);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      if (overflow) return;
      out += s;
      if (Buffer.byteLength(out) > limit) {
        overflow = true;
        end();
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(Error("预设命令不可用"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (overflow) return reject(Error("输出超出上限"));
      resolve({ code: code ?? -1, out, expired });
    });
    child.stdin.end(input);
  });
}

// Bind only system runtime files and a disposable clone. There is no home,
// network, host process table, credential agent, upstream or production DB.
function sandbox(p: Policy, dir: string, cmd: Command, write = false) {
  const runtime = dirname(dirname(realpathSync(process.execPath)));
  const args = [
    "/usr/bin/bwrap",
    "--die-with-parent",
    "--unshare-all",
    "--new-session",
    "--clearenv",
    "--setenv",
    "RONDE_REPAIR_GUARD",
    "1",
    "--setenv",
    "GIT_CONFIG_NOSYSTEM",
    "1",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...["/usr", "/bin", "/lib", "/lib64"]
      .filter((path) => existsSync(path))
      .flatMap((path) => ["--ro-bind", path, path]),
    "--ro-bind",
    runtime,
    "/opt/node",
    "--setenv",
    "PATH",
    "/opt/node/bin:/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "CI",
    "true",
    write ? "--bind" : "--ro-bind",
    dir,
    "/work",
    "--ro-bind",
    join(dir, ".git"),
    "/work/.git",
  ];
  if (p.dependencies === true)
    args.push("--ro-bind", join(p.source, "node_modules"), "/work/node_modules");
  return [...args, "--chdir", "/work", "--", ...cmd];
}

type Example = { number: number; trigger: number; phase: string };
async function verify(
  p: Policy,
  root: string,
  result: Result,
  executor: Executor,
  stillAllowed: () => boolean,
  examples: Example[],
  worker?: ImprovementWorker,
) {
  const until = Date.now() + p.timeoutSeconds * 1000;
  const steps: string[] = (result.steps = []);
  const before = join(root, "before");
  const scratch = join(root, "scratch");
  const after = join(root, "candidate");
  const execute = async (
    cmd: Command,
    cwd: string,
    expected = 0,
    input = "",
    env?: NodeJS.ProcessEnv,
  ) => {
    if (!stillAllowed()) throw Error("授权或服务状态已变化");
    const response = await run(cmd, cwd, until - Date.now(), input, env);
    if (response.expired) throw Error("修复或验证超时");
    if (response.code !== expected) throw Error("预设步骤退出码与预期不符");
    return response.out;
  };
  const git = (cwd: string, ...args: string[]) =>
    execute(["git", "-c", "core.hooksPath=/dev/null", ...args], cwd);
  for (const dir of [before, scratch, after]) {
    await git(root, "clone", "--quiet", "--no-local", "--no-checkout", "--", p.source, dir);
    await git(dir, "checkout", "--quiet", "--detach", p.revision);
    await git(dir, "remote", "remove", "origin");
    if (
      (await git(dir, "rev-parse", "HEAD")).trim() !== p.revision ||
      existsSync(join(dir, p.regression))
    )
      throw Error("基线或回归用例不符");
    if (p.dependencies === true) mkdirSync(join(dir, "node_modules"), { recursive: true });
  }
  const check = (dir: string, cmd: Command, expected = 0) =>
    execute(sandbox(p, dir, cmd, true), root, expected);
  await check(before, p.reproduce, 1);
  if ((await git(before, "status", "--porcelain")).trim()) throw Error("复现改动了原始文件");
  steps.push("reproduced");
  const context = {
    fault: p.fault,
    revision: p.revision,
    regression: p.regression,
    recursive: false,
    examples,
  };
  const usage = () => (result.usage ??= { tokens: 0, unknown: 0 });
  const repair =
    executor === "opencode"
      ? await (
          await import("./guardian-opencode.ts")
        ).propose(p.agent!, scratch, p.regression, execute, usage())
      : { command: executor, input: JSON.stringify({ ...context, stage: "repair" }) };
  const command = sandbox(p, scratch, repair.command, true);
  const input = repair.input;
  if (result.path === "normal") {
    if (!worker || !stillAllowed()) throw Error("普通执行器未就绪");
    // An unverified exit cannot prove that the normal worker relinquished
    // control. No alternate executor can start in that case.
    try {
      result.worker = await worker({ root, command, input, revision: p.revision, until });
    } catch {
      result.uncertain = true;
      throw Error("普通修复进程状态未知");
    }
    if (!result.worker.ok) throw Error("普通修复执行失败");
  } else await execute(command, root, 0, input);
  const diff = async (dir: string, reverse = false) => {
    await git(dir, "add", "-A", "--", ".");
    return git(
      dir,
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      ...(reverse ? ["-R"] : []),
      "HEAD",
      "--",
    );
  };
  const patch = await diff(scratch);
  const changed = (
    await git(scratch, "diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--")
  )
    .split("\0")
    .filter(Boolean);
  const controlFiles = new Set(
    [p.review, p.reproduce, ...p.checks, p.executor, p.normalExecutor ?? []]
      .filter((commandArgs) => commandArgs !== "opencode")
      .flatMap((cmd) => cmd.map((s) => s.replace(/^\.\//, ""))),
  );
  const allowed = (file: string) =>
    p.repairPaths!.some((s) => (s.endsWith("/") ? file.startsWith(s) : file === s)) &&
    !controlFiles.has(file) &&
    !file.split("/").some((s) => s.startsWith(".") || s === "node_modules");
  if (
    !changed.includes(p.regression) ||
    !changed.some(allowed) ||
    changed.some((f) => f !== p.regression && !allowed(f)) ||
    changed.some(
      (f) =>
        !lstatSync(join(scratch, f)).isFile() ||
        realpathSync(join(scratch, f)) !== join(scratch, f),
    )
  )
    throw Error("补丁缺少实现或新增回归测试，或修改了受保护规则");
  // Run no generated or ignored working files from the repair process. The
  // verification tree is a third pinned clone containing just the exported diff.
  const apply = ["git", "-c", "core.hooksPath=/dev/null", "apply", "--index", "--binary", "-"];
  await execute(apply, after, 0, patch);
  if ((await diff(after)) !== patch) throw Error("复制补丁后内容不符");
  steps.push("generated");
  const original = join(before, p.regression);
  let parent = before;
  for (const name of p.regression.split("/").slice(0, -1)) {
    parent = join(parent, name);
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
    if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent)
      throw Error("回归路径无效");
  }
  copyFileSync(join(after, p.regression), original);
  await check(before, p.test, 1);
  steps.push("regression-failed-before");
  await check(after, p.reproduce);
  steps.push("repaired");
  await check(after, p.test);
  steps.push("regression-passed");
  for (const required of p.checks) await check(after, required);
  if ((await diff(after)) !== patch) throw Error("检查后补丁发生变化");
  steps.push("checks-passed");
  const fingerprint = hash(patch);
  const review =
    p.review === "opencode"
      ? await (
          await import("./guardian-opencode.ts")
        ).independentReview(p.agent!, fingerprint, patch, execute, usage())
      : JSON.parse(
          await execute(
            sandbox(p, after, p.review),
            root,
            0,
            JSON.stringify({ ...context, stage: "review", patch: fingerprint, diff: patch }),
          ),
        );
  if (review?.approved !== true || review.patch !== fingerprint || (await diff(after)) !== patch)
    throw Error("独立审查未确认相同补丁");
  steps.push("reviewed");
  const rollback = await diff(after, true);
  await execute([...apply.slice(0, -1), "--check", "-"], after, 0, rollback);
  // Exercise the rollback in the disposable repair checkout, keeping the
  // clean, reviewed candidate intact for inspection by the operator.
  await execute(apply, scratch, 0, rollback);
  if ((await diff(scratch)) !== "") throw Error("回退后与原始基线不符");
  if (!stillAllowed()) throw Error("授权或服务状态已变化");
  result.rollbackHash = hash(rollback);
  result.revision = p.revision;
  result.patch = join(root, "fix.patch");
  result.rollback = join(root, "rollback.patch");
  result.hash = fingerprint;
  writeFileSync(result.patch, patch, { flag: "wx", mode: 0o600, flush: true });
  writeFileSync(result.rollback, rollback, { flag: "wx", mode: 0o600, flush: true });
  result.status = "verified";
}

async function checksum(path: string) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw Error("回执路径无效");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// The independent process cannot assume that a failed database row proves
// the normal executor stopped. Recheck the supervisor's sealed local files.
async function workerStopped(root: string, prior: Result, p: Policy) {
  const proof = prior.worker;
  if (!proof || prior.pid !== undefined || prior.uncertain || prior.revision !== p.revision)
    return false;
  const dir = join(root, "normal", "worker");
  const exitFile = join(dir, "exit.json");
  const jobFile = join(dir, "job.json");
  const inputFile = join(dir, "input");
  if (
    (await checksum(exitFile)) !== proof.receipt ||
    realpathSync(jobFile) !== jobFile ||
    realpathSync(inputFile) !== inputFile ||
    !lstatSync(inputFile).isFile()
  )
    return false;
  const exit = json(exitFile);
  const { key, ...job } = json(jobFile);
  const input = readFileSync(inputFile, "utf8");
  return (
    job.kind === "check" &&
    job.stage === "improve" &&
    job.head === p.revision &&
    key === proof.key &&
    exit.key === key &&
    exit.run === "worker" &&
    hash(JSON.stringify([job, input])) === key &&
    proof.ok === (exit.code === 0 && !exit.signal && !exit.error) &&
    (await checksum(join(dir, "stdout.log"))) === exit.out &&
    (await checksum(join(dir, "stderr.log"))) === exit.err
  );
}

async function verifiedPatch(root: string, r: Result, p: Policy) {
  if (
    !r.path ||
    r.revision !== p.revision ||
    r.attempts !== 1 ||
    r.pid !== undefined ||
    r.uncertain ||
    r.patch !== join(root, r.path, "fix.patch") ||
    r.rollback !== join(root, r.path, "rollback.patch") ||
    (r.path === "normal" && (!r.worker?.ok || !(await workerStopped(root, r, p))))
  )
    return false;
  return (await checksum(r.patch)) === r.hash && (await checksum(r.rollback)) === r.rollbackHash;
}

function service(p: Policy) {
  const pulse = json(p.heartbeat);
  if (
    pulse?.service !== p.service ||
    !["active", "stopped"].includes(pulse.status) ||
    !Number.isFinite(Date.parse(pulse.at)) ||
    Date.parse(pulse.at) > Date.now() + 5000
  )
    throw Error("服务状态未知");
  return {
    stopped: pulse.status === "stopped",
    stale: Date.now() - Date.parse(pulse.at) > p.maxAgeSeconds * 1000,
  };
}

export async function supervise(
  path: string,
  normalFault?: string,
  serviceName?: string,
  examples: Example[] = [],
  worker?: ImprovementWorker,
): Promise<Result> {
  const p = policy(path);
  const normal = normalFault !== undefined;
  const pathName = normal ? "normal" : "external";
  const basic = { at: now(), fault: p.fault, attempts: 0 };
  const alert = (reason: string, attempt?: Result): Result => {
    const report: Result = { ...basic, ...attempt, status: "alert", reason };
    appendFileSync(join(p.state, "alerts.ndjson"), JSON.stringify(report) + "\n", {
      mode: 0o600,
      flush: true,
    });
    return report;
  };
  if (!p.enabled) return { ...basic, status: "disabled" };
  if (process.env.RONDE_REPAIR_GUARD) return alert("禁止递归创建修复任务");
  const root = join(p.state, hash(JSON.stringify([p.service, p.fault])));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (realpathSync(root) !== root || lstatSync(root).mode & 0o022) return alert("无法核对监护目录");
  const file = join(root, pathName + ".json");
  const other = join(root, (normal ? "external" : "normal") + ".json");
  try {
    const pulse = service(p);
    if (pulse.stopped) return { ...basic, status: "disabled" };
    if (existsSync(file)) {
      const prior = json(file) as Result;
      if (prior.status === "attempting")
        return alert("已有处置记录，进程结果未确认，禁止重试", prior);
      if (
        prior.fault !== p.fault ||
        prior.path !== pathName ||
        !["verified", "alert"].includes(prior.status)
      )
        return alert("无法核对上次修复");
      if (prior.status === "verified" && !(await verifiedPatch(root, prior, p)))
        return alert("补丁证据失配");
      return prior;
    }
    const prior = existsSync(other) ? (json(other) as Result) : undefined;
    if (prior) {
      if (prior.fault !== p.fault || prior.path !== (normal ? "external" : "normal"))
        return alert("无法核对上次修复");
      if (prior.status === "verified")
        return (await verifiedPatch(root, prior, p)) ? prior : alert("补丁证据失配");
      if (normal || prior.status !== "alert" || !(await workerStopped(root, prior, p)))
        return alert("未确认原修复已停止，禁止重复执行");
    }
    const probe = await run(p.probe, p.state, Math.min(5000, p.timeoutSeconds * 1000));
    if (!probe.expired && ![0, 1].includes(probe.code)) return alert("限时探测结果不明确");
    const failed = probe.expired || probe.code !== 0;
    if (normal) {
      if (
        normalFault !== p.fault ||
        (serviceName && p.service !== serviceName) ||
        p.fault === "dispatcher" ||
        failed ||
        pulse.stale ||
        p.authorizeNormal !== true ||
        !p.normalExecutor
      )
        return alert("普通修复路径不可用或未授权");
    } else {
      if (!prior && !failed && !pulse.stale) return { ...basic, status: "healthy" };
      if (!prior && (!pulse.stale || !failed)) return alert("心跳与探测结果不一致");
      if (p.authorizeExternal !== true) return alert("未单独授权外部修复");
    }
    const result: Result = {
      ...basic,
      path: pathName,
      revision: p.revision,
      attempts: 1,
      status: "attempting",
      pid: process.pid,
      steps: [],
    };
    // One exclusive slot across both paths. A crash leaves an explicit
    // unresolved attempt, never a time-based permission to try again.
    const lock = join(root, "claim");
    mkdirSync(lock, { mode: 0o700 });
    if (existsSync(file) || (existsSync(other) && !prior)) return alert("其他进程已领取");
    writeFileSync(file, JSON.stringify(result), { flag: "wx", mode: 0o600, flush: true });
    const work = join(root, pathName);
    mkdirSync(work, { mode: 0o700 });
    try {
      const valid = () => JSON.stringify(policy(path)) === JSON.stringify(p) && !service(p).stopped;
      await verify(
        p,
        work,
        result,
        normal ? p.normalExecutor! : p.executor,
        valid,
        examples,
        worker,
      );
    } catch (e) {
      delete result.pid;
      Object.assign(
        result,
        alert(
          "修复已停止 · " +
            (e instanceof Error && /^[\u4e00-\u9fff，、]+$/.test(e.message)
              ? e.message
              : "执行或隔离验证失败"),
          result,
        ),
      );
    }
    delete result.pid;
    atomic(file, result);
    renameSync(lock, join(root, pathName + "-closed"));
    return result;
  } catch {
    return alert("授权、心跳、探测或进程状态不明，请人工核对");
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        config: { type: "string" },
        once: { type: "boolean" },
        watch: { type: "boolean" },
      },
    });
    if (!values.config || !!values.once === !!values.watch) throw Error();
    let previous = "";
    do {
      const result = await supervise(values.config);
      const key = JSON.stringify([result.fault, result.status, result.reason]);
      if (previous !== key) console.log(JSON.stringify(result));
      if (result.status === "alert") {
        if (previous !== key) console.error("ronde-guardian · " + result.reason);
        process.exitCode = 1;
      }
      previous = key;
      if (values.watch) await wait(5000);
    } while (values.watch);
  } catch {
    console.error(
      "ronde-guardian · 无法读取可信配置或状态目录。用法为 --config 文件 --once 或 --watch",
    );
    process.exitCode = 1;
  }
}
