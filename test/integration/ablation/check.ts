import assert from "node:assert/strict";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// V8's heap limit excludes the typed arrays used by the assertion diff.
// Limit each fixture process, including descendants of npm, on Linux/WSL.
export function bounded(command: string[]) {
  return process.platform === "linux"
    ? ["prlimit", "--as=2147483648", "--core=0", "--", ...command]
    : command;
}

// There is just one test file. Without isolation, a crashed test process
// cannot be reported by an outer Node runner as one failed test file.
const preload = new URL("./compact-assert.mjs", import.meta.url).href;
export const checkCommand = bounded([
  "npm",
  `--node-options=--import=${preload} --test-isolation=none --test-reporter=tap`,
  "run",
  "check",
]);

type Output = { status: number | null; stdout: string };

export function regressionTests(green: Output, red: Output) {
  assert.equal(green.status, 0);
  assert.equal(red.status, 1);
  const tests = Number(green.stdout.match(/^# pass (\d+)$/m)?.[1]);
  assert.ok(tests > 0, "No passing candidate tests");
  const failed = Number(red.stdout.match(/^# fail (\d+)$/m)?.[1]);
  const passed = Number(red.stdout.match(/^# pass (\d+)$/m)?.[1]);
  assert.ok(failed > 0 && passed + failed === tests, "Incomplete regression run");
  assert.match(red.stdout, /^# cancelled 0$/m);
  assert.match(red.stdout, /^\s*failureType: 'testCodeFailure'$/m);
  return tests;
}

// Both arms and interrupted runs replay the exact tests in the submitted commit.
export function verifySlots(
  clean: string,
  run: (args: string[], allowFailure?: boolean) => Output,
) {
  const green = run(checkCommand);
  copyFileSync(join(import.meta.dirname, "oracle.mjs"), join(clean, "oracle.mjs"));
  const oracle = run(
    bounded([process.execPath, "--permission", "--allow-fs-read=.", "oracle.mjs"]),
  );
  assert.match(oracle.stdout, /2053 cases passed/);
  const file = join(clean, "slots.mjs");
  const candidate = readFileSync(file);
  try {
    copyFileSync(join(import.meta.dirname, "seed/slots.mjs"), file);
    const tests = regressionTests(green, run(checkCommand, true));
    return { tests, oracleCases: 2053, regression: "red-green" };
  } finally {
    writeFileSync(file, candidate);
  }
}
