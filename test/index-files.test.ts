import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { verifyIndex } from "../src/index-files.ts";
import { fixture } from "./fixture.ts";

test("the index audit compares Git-normalized contents and exact filenames across multiple batches", async (t) => {
  const f = fixture(t);
  const files = Array.from({ length: 71 }, (_, i) =>
    i === 70 ? "-末尾\n带\t空格 .txt" : i + ".txt",
  );
  writeFileSync(join(f.repo, ".gitattributes"), "*.txt text eol=lf\n");
  for (const name of files) writeFileSync(join(f.repo, name), "first\r\nsecond\r\n");
  f.git("add", "--all");
  f.git("commit", "-qm", "normalize files");
  f.git("update-index", "--assume-unchanged", "--", ...files);
  assert.match(readFileSync(join(f.repo, files[0]!), "utf8"), /\r\n/);
  await Effect.runPromise(verifyIndex(f.repo));
  const last = files.at(-1)!;
  writeFileSync(join(f.repo, last), "changed\n");
  assert.equal(f.git("status", "--porcelain"), "");
  await assert.rejects(Effect.runPromise(verifyIndex(f.repo)), (e: Error) =>
    e.message.includes(last),
  );
});

test("a deleted skip-worktree file is detected while paths outside a sparse selection remain optional", async (t) => {
  const f = fixture(t);
  for (const sub of ["source", "outside"]) {
    mkdirSync(join(f.repo, sub));
    writeFileSync(join(f.repo, sub, "file.txt"), sub);
  }
  f.git("add", "--all");
  f.git("commit", "-qm", "paths");
  f.git("update-index", "--skip-worktree", "--", "source/file.txt");
  unlinkSync(join(f.repo, "source", "file.txt"));
  await assert.rejects(Effect.runPromise(verifyIndex(f.repo)), /skip-worktree.*source\/file.txt/);
  f.git("update-index", "--no-skip-worktree", "--", "source/file.txt");
  writeFileSync(join(f.repo, "source", "file.txt"), "source");
  f.git("sparse-checkout", "set", "--cone", "source");
  assert.match(f.git("ls-files", "-v", "outside/file.txt"), /^S /);
  await Effect.runPromise(verifyIndex(f.repo));
  f.git("update-index", "--skip-worktree", "--", "source/file.txt");
  unlinkSync(join(f.repo, "source", "file.txt"));
  await assert.rejects(Effect.runPromise(verifyIndex(f.repo)), /skip-worktree.*source\/file.txt/);
});

test("flagged symbolic links are checked by link target and a regular file cannot become a link", async (t) => {
  const f = fixture(t);
  const link = join(f.repo, "ref");
  symlinkSync("README.md", link);
  f.git("add", "ref");
  f.git("commit", "-qm", "link");
  f.git("update-index", "--assume-unchanged", "--", "ref", "README.md");
  await Effect.runPromise(verifyIndex(f.repo));
  unlinkSync(link);
  symlinkSync("missing", link);
  await assert.rejects(Effect.runPromise(verifyIndex(f.repo)), /assume-unchanged.*ref/);
  unlinkSync(link);
  symlinkSync("README.md", link);
  const original = join(f.repo, "README.md");
  unlinkSync(original);
  symlinkSync("ref", original);
  await assert.rejects(Effect.runPromise(verifyIndex(f.repo)), /assume-unchanged.*README/);
});
