import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { Project } from "./config.ts";
import { attempt } from "./errors.ts";
import { git } from "./git.ts";
import { executionEnvironment } from "./harness.ts";
import { runProcess } from "./process.ts";
import { wrapWithSandbox } from "./sandbox.ts";

export type InvariantFailure = {
  check: string;
  code: number | null;
  summary: string;
};

export type InvariantReport = {
  oldAssertionsTested: boolean;
  oldAssertionsFailed: InvariantFailure[];
  newAssertionsTested: boolean;
  newAssertionsUnfalsified: string[];
  changedProtectedFiles: string[];
  deletedProtectedFiles: string[];
  binaryProtectedFiles: string[];
  environmentMissing: string[];
  provenFiles: string[];
};

const ENV_FAILURE_RE =
  /\b(?:ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|ModuleNotFoundError|No module named|command not found|ENOENT: no such file or directory, open '.*node_modules)/i;

const covered = (paths: readonly string[], file: string) =>
  paths.some((path) => path === file || file.startsWith(path + "/"));

const isExecutableCheckFile = (file: string) =>
  !/(?:\.md|\.txt|\.json|\.ya?ml)$/i.test(file) || /(?:package\.json)$/i.test(file);

const normPath = (value: string) => value.replace(/^\.\//, "").replace(/\/+$/, "");

// Only treat a protected test file as behaviorally proven when at least one
// non-setup check command actually executes it (directly by path/dir or via a
// standard test runner matching the file's test naming convention). A dummy
// check such as `node -e "console.log('pass')"` must never silence approval.
function checkExercisesFile(checks: Project["checks"], file: string): boolean {
  const target = normPath(file);
  const isJsTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(target);
  const isPyTest = /(?:^|\/)(?:test_[^/]*\.py|[^/]*_test\.py)$/i.test(target);
  const isGoTest = /_test\.go$/i.test(target);
  const isRsTest = /(?:^|\/)tests\/.*\.rs$/i.test(target);
  for (const check of checks) {
    if (check.kind === "setup") continue;
    const args = check.command;
    if (!args.length) continue;
    const bin = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1).map((a) => normPath(a));
    if (rest.some((a) => a === target)) return true;
    const joined = args.join(" ").toLowerCase();
    const jsRunner =
      /\b(?:vitest|jest|mocha|ava)\b/.test(joined) ||
      (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/.test(joined) && !args.includes("-e")) ||
      ((bin.endsWith("node") || bin.endsWith("node.exe")) &&
        (args.includes("--test") || args.includes("-t")));
    const pyRunner = /\bpytest\b|\bunittest\b/.test(joined);
    const goRunner = /\bgo\s+test\b/.test(joined);
    const rsRunner = /\bcargo\s+test\b/.test(joined);
    if (jsRunner && isJsTest) return true;
    if (pyRunner && isPyTest) return true;
    if (goRunner && isGoTest) return true;
    if (rsRunner && isRsTest) return true;
    if (
      (jsRunner || pyRunner || goRunner || rsRunner) &&
      rest.some((a) => a && target.startsWith(a + "/"))
    )
      return true;
  }
  return false;
}

function linkNodeModules(sources: readonly (string | undefined)[], targetDir: string) {
  const target = join(targetDir, "node_modules");
  if (existsSync(target)) return undefined;
  for (const base of sources) {
    if (!base) continue;
    const source = join(base, "node_modules");
    if (!existsSync(source)) continue;
    symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
    return { source, target };
  }
  return undefined;
}

function unlinkSafe(path: string) {
  try {
    if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
  } catch {
    /* already removed */
  }
}

function runChecksInTree(
  p: Project,
  worktree: string,
  readOnlyPaths: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const failures: InvariantFailure[] = [];
    const env = executionEnvironment("check");
    for (const check of p.checks) {
      if (check.kind === "setup") continue;
      const wrapped = wrapWithSandbox(p.sandbox ?? "auto", check.command, {
        worktree,
        writable: true,
        readOnlyPaths,
      });
      const res = yield* runProcess(wrapped.command, {
        cwd: worktree,
        env,
        timeoutMs: Math.min(p.timeoutSeconds * 1000, 60_000),
      }).pipe(Effect.catch(() => Effect.succeed({ code: -1, stdout: "", stderr: "check failed" })));
      if (res.code !== 0) {
        const excerpt = (res.stdout + "\n" + res.stderr).trim().slice(0, 1000);
        failures.push({ check: check.name, code: res.code, summary: excerpt });
      }
    }
    return failures;
  });
}

function addDetached(root: string, dir: string, commit: string) {
  return git(root, "worktree", "add", "--detach", "--quiet", dir, commit);
}

function removeDetached(root: string, dir: string) {
  return git(root, "worktree", "remove", "--force", dir).pipe(
    Effect.catch(() => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
  );
}

/**
 * Deterministic behavioral verification of rule/test changes:
 * 1. Old-assertion invariance: overlay `base`'s unchanged protected test files onto `candidate`'s
 *    implementation and run non-setup checks. Passing proves existing contracts remain intact.
 * 2. New-assertion falsification: overlay `candidate`'s modified/added test files onto `base`'s
 *    implementation and run non-setup checks. If checks still pass on `base`, the new test does not
 *    reproduce the defect (reported as feedback, never silently trusted as regression coverage).
 */
export const verifyRuleInvariants = Effect.fn("rules.invariants")(function* (
  p: Project,
  base: string,
  candidate: string,
  paths: readonly string[],
  mainWorktree?: string,
) {
  const report: InvariantReport = {
    oldAssertionsTested: false,
    oldAssertionsFailed: [],
    newAssertionsTested: false,
    newAssertionsUnfalsified: [],
    changedProtectedFiles: [],
    deletedProtectedFiles: [],
    binaryProtectedFiles: [],
    environmentMissing: [],
    provenFiles: [],
  };
  if (!paths.length || base === candidate) return report;

  const changedRaw = yield* git(
    p.root,
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    base,
    candidate,
    "--",
    ...paths.map((entry) => ":(literal)" + entry),
  ).pipe(Effect.catch(() => Effect.succeed("")));

  const tokens = changedRaw.split("\0").filter(Boolean);
  const changedFiles: { status: string; file: string }[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i]!;
    const file = tokens[i + 1];
    if (!file || !covered(paths, file)) continue;
    changedFiles.push({ status, file });
    report.changedProtectedFiles.push(file);
    if (status.startsWith("D")) report.deletedProtectedFiles.push(file);
  }

  const numstat = yield* git(
    p.root,
    "diff",
    "--numstat",
    "--no-renames",
    "-z",
    base,
    candidate,
    "--",
    ...paths.map((entry) => ":(literal)" + entry),
  ).pipe(Effect.catch(() => Effect.succeed("")));
  for (const row of numstat.split("\0").filter(Boolean)) {
    const parts = row.split("\t");
    if (parts[0] === "-" || parts[1] === "-") report.binaryProtectedFiles.push(parts[2] ?? "");
  }

  const testable = changedFiles.filter(({ file }) => isExecutableCheckFile(file));
  const hasChecks = p.checks.some((c) => c.kind !== "setup");
  if (!testable.length || !hasChecks) return report;

  const scratch = yield* attempt(() => mkdtempSync(join(tmpdir(), "ronde-invariants-")));
  const baseTree = join(scratch, "base");
  const headTree = join(scratch, "head");
  const overlayOnHead = join(scratch, "head-with-old-tests");
  const overlayOnBase = join(scratch, "base-with-new-tests");

  yield* Effect.ensuring(
    Effect.gen(function* () {
      yield* addDetached(p.root, baseTree, base);
      yield* addDetached(p.root, headTree, candidate);

      // 1. Old-assertion invariance: base tests overlaid onto HEAD implementation.
      yield* addDetached(p.root, overlayOnHead, candidate);
      let overlaidOld = false;
      for (const { status, file } of testable) {
        const src = join(baseTree, file);
        const dst = join(overlayOnHead, file);
        if (existsSync(src)) {
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(src, dst);
          overlaidOld = true;
        } else if (status.startsWith("A") && existsSync(dst)) {
          unlinkSync(dst);
        }
      }
      if (overlaidOld) {
        const linked = linkNodeModules([mainWorktree, p.root], overlayOnHead);
        const roPaths = linked ? [linked.source] : [];
        const failures = yield* runChecksInTree(p, overlayOnHead, roPaths);
        if (linked) unlinkSafe(linked.target);
        const envFailures = failures.filter((f) => ENV_FAILURE_RE.test(f.summary));
        if (envFailures.length) {
          // Missing dependencies in the scratch worktree must degrade to unproven
          // rather than falsely flagging old assertions as broken on HEAD.
          report.environmentMissing.push(
            ...envFailures.map((f) => f.check + ": " + (f.summary.split("\n")[0] ?? "")),
          );
        } else {
          report.oldAssertionsTested = true;
          report.oldAssertionsFailed = failures;
          if (report.oldAssertionsFailed.length === 0) {
            const binarySet = new Set(report.binaryProtectedFiles);
            report.provenFiles = testable
              .map((t) => t.file)
              .filter((file) => !binarySet.has(file) && checkExercisesFile(p.checks, file));
          }
        }
      }

      // 2. New-assertion falsification: candidate tests overlaid onto base implementation.
      // Only run when the branch actually changed non-protected implementation files too
      // AND only for test files genuinely exercised by configured non-setup checks.
      const exercised = testable.filter(({ file }) => checkExercisesFile(p.checks, file));
      const implDiff = yield* git(
        p.root,
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        base,
        candidate,
        "--",
        ".",
        ...paths.map((entry) => ":(exclude,literal)" + entry),
      ).pipe(Effect.catch(() => Effect.succeed("")));
      if (exercised.length && implDiff.split("\0").some(Boolean)) {
        yield* addDetached(p.root, overlayOnBase, base);
        let overlaidNew = false;
        for (const { file } of exercised) {
          const src = join(headTree, file);
          const dst = join(overlayOnBase, file);
          if (existsSync(src)) {
            mkdirSync(dirname(dst), { recursive: true });
            copyFileSync(src, dst);
            overlaidNew = true;
          }
        }
        if (overlaidNew) {
          const linked = linkNodeModules([mainWorktree, p.root], overlayOnBase);
          const roPaths = linked ? [linked.source] : [];
          const baseFailures = yield* runChecksInTree(p, overlayOnBase, roPaths);
          if (linked) unlinkSafe(linked.target);
          const envFailures = baseFailures.filter((f) => ENV_FAILURE_RE.test(f.summary));
          if (envFailures.length) {
            // Dependency errors must never masquerade as a valid falsification failure.
            report.environmentMissing.push(
              ...envFailures.map((f) => f.check + ": " + (f.summary.split("\n")[0] ?? "")),
            );
          } else {
            report.newAssertionsTested = true;
            if (baseFailures.length === 0) {
              report.newAssertionsUnfalsified.push(...exercised.map((t) => t.file));
            }
          }
        }
      }
    }),
    Effect.gen(function* () {
      for (const dir of [baseTree, headTree, overlayOnHead, overlayOnBase]) {
        if (existsSync(dir)) yield* removeDetached(p.root, dir);
      }
      rmSync(scratch, { recursive: true, force: true });
    }),
  );

  return report;
});
