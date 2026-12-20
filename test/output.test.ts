import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Writable } from "node:stream";
import { once } from "node:events";
import { snapshotWriter } from "../src/output.ts";

test("a slow watch consumer receives the latest complete snapshot without a queue of outdated writes", async () => {
  const seen: string[] = [];
  let proceed: () => void;
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk, _, done) {
      seen.push(chunk.toString());
      proceed = done;
    },
  });
  const publish = snapshotWriter(stream);
  const drain = async () => {
    const flushed = once(stream, "drain");
    proceed!();
    await flushed;
  };
  publish("[0]");
  for (let n = 1; n <= 10000; n++) publish("[" + n + "]");
  assert.deepEqual(seen, ["[0]\n"]);
  assert.equal(stream.writableLength, 4);
  assert.equal(stream.listenerCount("drain"), 1);
  await drain();
  assert.deepEqual(seen, ["[0]\n", "[10000]\n"]);
  publish("[0]");
  publish("[10000]");
  await drain();
  assert.equal(stream.listenerCount("drain"), 0);
  publish("[10000]");
  assert.equal(seen.length, 2);
  publish("[10001]");
  await drain();
  assert.deepEqual(seen, ["[0]\n", "[10000]\n", "[10001]\n"]);
  stream.destroy();
  publish("[10002]");
  assert.equal(seen.length, 3);
});
