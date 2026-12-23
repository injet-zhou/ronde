import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function installPackage(t: TestContext, prefix = "ronde-package-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  const run = (file: string, ...args: string[]) => {
    const path = join(dir, "command-output");
    const output = openSync(path, "w");
    try {
      execFileSync(file, args, {
        env,
        cwd: dir,
        stdio: ["ignore", output, "inherit"],
        timeout: 60000,
      });
      return readFileSync(path, "utf8").trim();
    } finally {
      closeSync(output);
    }
  };
  const cache = join(dir, "empty-cache");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const bundle = join(process.cwd(), "release", "ronde-" + pkg.version + ".tgz");
  assert.ok(existsSync(bundle), "Build the offline package first");
  const expected = readFileSync(bundle + ".sha256", "utf8").split(" ")[0];
  assert.equal(createHash("sha256").update(readFileSync(bundle)).digest("hex"), expected);
  run(
    "npm",
    "install",
    "--prefix",
    dir,
    "--cache",
    cache,
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    bundle,
  );
  const bin = join(dir, "node_modules", ".bin", "ronde");
  const dependency = join(dir, "node_modules", "ronde", "node_modules", "effect");
  assert.ok(existsSync(join(dependency, "LICENSE")));
  assert.ok(existsSync(join(dependency, "THIRD_PARTY_NOTICES.md")));
  for (const name of ["saxes", "xmlchars"])
    assert.ok(existsSync(join(dependency, "..", name, "LICENSE")), name);
  assert.equal(run(bin, "--version"), pkg.version);
  return { bin, run, env, dir };
}

export async function openWorkbench<
  M extends "--example" | "--live" | "--manage" | { registry: string; manage?: boolean },
>(t: TestContext, entry: string, cwd: string, env: NodeJS.ProcessEnv, mode: M) {
  const flags =
    typeof mode === "string"
      ? [mode]
      : ["--global", "--registry", mode.registry, ...(mode.manage ? ["--manage"] : [])];
  const child = spawn(entry, ["ui", ...flags, "--port", "0", "--json"], { env, cwd });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk.toString()));
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGINT");
    assert.equal((await closed)[0], 0, errors);
  });
  const [line] = await Promise.race([
    once(child.stdout, "data"),
    closed.then(() => {
      throw Error(errors || "workbench exited before opening a port");
    }),
  ]);
  const details: { url: string; root: M extends string ? string : undefined; registry?: string } =
    JSON.parse(line.toString());
  assert.match(details.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  return details;
}
