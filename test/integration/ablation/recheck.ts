// Re-read the actual commits after the timed trials. Run candidate code in
// a separate restricted process, with a fresh directory and no ambient auth.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { receipt } from "./ledger.ts";
import { bounded } from "./check.ts";

const [location, extra] = process.argv.slice(2);
if (!location) throw Error("Expected the raw experiment directory");
if (extra && extra !== "--unpublished") throw Error("Unknown option");
const root = resolve(location);
const proof = join(import.meta.dirname, "exhaustive.mjs");
const [program, ...args] = bounded([
  process.execPath,
  "--permission",
  "--allow-fs-read=.",
  "exhaustive.mjs",
]);
function exercise(code: Buffer) {
  const cwd = mkdtempSync(join(tmpdir(), "ronde-post-trial-"));
  try {
    copyFileSync(proof, join(cwd, "exhaustive.mjs"));
    writeFileSync(join(cwd, "slots.mjs"), code);
    return spawnSync(program!, args, {
      cwd,
      timeout: 30000,
      encoding: "utf8",
      env: { CI: "true" },
      maxBuffer: 128 * 1024,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
const original = exercise(readFileSync(join(import.meta.dirname, "seed/slots.mjs")));
assert.equal(original.status, 1, "the additional oracle must detect the original bug");
let failures = 0;
for (const name of readdirSync(root)
  .sort()
  .filter((n) => /^[a-z0-9-]+-(ronde|solo)$/.test(n))) {
  const trial = JSON.parse(readFileSync(join(root, name, "result.json"), "utf8"));
  let code: Buffer;
  let label: string;
  const head = trial.success
    ? trial.head
    : extra && trial.arm === "ronde" && trial.stages?.length
      ? receipt(join(root, name)).task.head
      : undefined;
  if (head) {
    assert.match(head, /^[a-f0-9]{40}$/);
    code = execFileSync("git", ["show", head + ":slots.mjs"], {
      cwd: join(root, name, "repo"),
    });
    label = (trial.success ? "" : "unpublished ") + head.slice(0, 12);
  } else if (extra && trial.arm === "solo" && trial.sessions && !trial.head) {
    // Inspect an unpublished implementation separately. This cannot change a
    // failed trial into a delivery or cause a push.
    const path = join(root, name, "repo/slots.mjs");
    assert.ok(lstatSync(path).isFile());
    code = readFileSync(path);
    label = "unpublished sha256=" + createHash("sha256").update(code).digest("hex");
  } else {
    console.log(name, "not delivered");
    continue;
  }
  const check = exercise(code);
  if (check.status !== 0) {
    console.error(name, "failed", check.stderr?.split("\n").slice(0, 15).join("\n"));
    failures++;
    continue;
  }
  const result = JSON.parse(check.stdout);
  assert.deepEqual(result, {
    choices: 34,
    cases: 5 * (1 + 34 + 34 ** 2 + 34 ** 3),
    repairedExamples: 7,
    descending: 16384,
  });
  console.log(name, label, result);
}
if (failures) process.exitCode = 1;
