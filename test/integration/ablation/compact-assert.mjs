// Preload only in the fixture's test process. Keep submitted tests byte-for-byte
// intact. Node 24 builds a quadratic diff even for a one-line failure message.
import assert from "node:assert";
import { syncBuiltinESMExports } from "node:module";
import { isDeepStrictEqual } from "node:util";

const original = assert.deepStrictEqual;
const large = (value) => Array.isArray(value) && value.length >= 256;
function compare(actual, expected, message) {
  if (!large(actual) && !large(expected)) return original.apply(this, arguments);
  if (Array.isArray(actual) && Array.isArray(expected)) {
    assert.strictEqual(actual.length, expected.length, message);
  }
  assert.ok(isDeepStrictEqual(actual, expected), message ?? "Large array comparison failed");
}

assert.deepStrictEqual = assert.strict.deepStrictEqual = assert.strict.deepEqual = compare;
syncBuiltinESMExports();
