import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Effect, Result } from "effect";
import { runProcess } from "../src/process.ts";

function capture(script: string, timeoutMs = 10000) {
  const job = runProcess([process.execPath, "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    timeoutMs,
  });
  return Effect.runPromise(Effect.result(job));
}

test("a process timeout is distinguishable from an ordinary check verdict", async () => {
  const timeout = await capture("setTimeout(()=>{},30000)", 100);
  assert.ok(Result.isFailure(timeout));
  assert.equal(timeout.failure.retryable, true);
  assert.match(timeout.failure.message, /超时/);
  const failed = await capture(
    'import { writeSync } from "node:fs"; writeSync(2,"HTTP 503 returned by tested code"); process.exitCode=1',
  );
  assert.ok(Result.isSuccess(failed));
  assert.equal(failed.success.code, 1);
  assert.match(failed.success.stderr, /HTTP 503/);
});

test("the 32 MiB limit applies to UTF-8 bytes collected from Git and CLI reads", async () => {
  const result = await capture(`
    import {writeFileSync} from "node:fs";
    const block=Buffer.from("收件箱".repeat(4096));
    for(let i=0;i<920;i++)writeFileSync(1,block);`);
  if (Result.isSuccess(result))
    assert.fail(
      "accepted " +
        Buffer.byteLength(result.success.stdout) +
        " bytes, exit " +
        result.success.code,
    );
  assert.match(result.failure.message, /32 MiB/);
  assert.ok(!result.failure.retryable);
});

test("NUL filtered Git output keeps partial records, newlines and split unicode, and rejects truncated records", async () => {
  const read = (last: string) =>
    Effect.runPromise(
      Effect.result(
        runProcess(
          [
            process.execPath,
            "-e",
            `
 const fs=require('node:fs');
 const block = Buffer.from('H ordinary file\\0'.repeat(12000));
 for(let i=0;i<185;i++) fs.writeFileSync(1,block);
 const tail = Buffer.from('S 多行\\n文件\\0H ordinary\\0'+${JSON.stringify(last)});
 for(const byte of tail) fs.writeFileSync(1,Buffer.from([byte]));
 `,
          ],
          { cwd: process.cwd(), keepNulRecord: (line) => !line.startsWith("H ") },
        ),
      ),
    );
  const first = await read("h end\0");
  assert.ok(Result.isSuccess(first));
  assert.equal(first.success.stdout, "S 多行\n文件\0h end\0");
  const truncated = await read("h cut");
  assert.ok(Result.isFailure(truncated));
  assert.match(truncated.failure.message, /完整/);
});
