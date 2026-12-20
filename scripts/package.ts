import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Ship runtime code from the installed lockfile plus its license notices.
const runtimeFiles = new Map([
  ["effect", ["dist", "LICENSE", "THIRD_PARTY_NOTICES.md"]],
  ["smol-toml", ["dist", "LICENSE"]],
  ["jsonc-parser", ["lib/umd", "LICENSE.md"]],
  ["saxes", ["saxes.js"]],
  ["xmlchars", ["xmlchars.js", "xml", "xmlns", "LICENSE"]],
]);
const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const target = join(root, "release");
const scratch = mkdtempSync(join(tmpdir(), "ronde-pack-"));
try {
  const stage = join(scratch, "stage");
  mkdirSync(target, { recursive: true });
  for (const name of [...pkg.files, "README.md"])
    cpSync(join(root, name), join(stage, name), { recursive: true });
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const required = new Set(Object.keys(pkg.dependencies));
  for (const [name, files] of runtimeFiles) {
    const source = join(root, "node_modules", name);
    const dest = join(stage, "node_modules", name);
    const installed = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    if (
      installed.version !== lock.packages["node_modules/" + name]?.version ||
      (pkg.dependencies[name] && installed.version !== pkg.dependencies[name])
    )
      throw Error("离线包依赖版本不符 " + name);
    for (const key of Object.keys(installed.dependencies ?? {})) required.add(key);
    mkdirSync(dest, { recursive: true });
    for (const file of [...files, "package.json", "README.md"])
      cpSync(join(source, file), join(dest, file), {
        recursive: true,
        filter: (path) => !path.endsWith(".map") && !path.endsWith(".d.ts"),
      });
  }
  if (required.size !== runtimeFiles.size || [...required].some((name) => !runtimeFiles.has(name)))
    throw Error("运行依赖已变化，请核对离线包依赖清单");
  // The npm release omits https://github.com/lddubeau/saxes/blob/v6.0.0/LICENSE
  cpSync(
    join(root, "scripts/licenses/saxes-LICENSE"),
    join(stage, "node_modules", "saxes", "LICENSE"),
  );
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify(
      {
        ...pkg,
        scripts: undefined,
        devDependencies: undefined,
        bundleDependencies: Object.keys(pkg.dependencies),
      },
      null,
      2,
    ) + "\n",
  );
  execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--silent", "--offline", "--cache", join(scratch, "cache")],
    {
      cwd: stage,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const file = "ronde-" + pkg.version + ".tgz";
  const path = join(target, file);
  const bytes = readFileSync(join(stage, file));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const next = join(target, "." + file + ".tmp-" + process.pid);
  writeFileSync(next, bytes, { flag: "wx", flush: true });
  renameSync(next, path);
  writeFileSync(path + ".sha256", hash + "  " + file + "\n");
  console.log(path + " · " + (bytes.length / 1048576).toFixed(2) + " MiB");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
