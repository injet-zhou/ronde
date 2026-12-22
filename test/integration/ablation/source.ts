// Same byte-wise digest as the find / sha256sum command in docs/validation.md.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function sourceDigest() {
  const root = resolve(import.meta.dirname, "../../..");
  const files = ["src", "assets", "skills"]
    .flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .map((name) => join(dir, name))
        .filter((name) => lstatSync(join(root, name)).isFile()),
    )
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const sum = createHash("sha256");
  for (const file of files) {
    const blob = createHash("sha256")
      .update(readFileSync(join(root, file)))
      .digest("hex");
    sum.update(blob + "  " + file + "\n");
  }
  return sum.digest("hex");
}
if (import.meta.main) console.log(sourceDigest());
