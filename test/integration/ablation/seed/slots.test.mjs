import assert from "node:assert/strict";
import { test } from "node:test";
import { freeSlots } from "./slots.mjs";

test("preserves whole windows, boundary gaps and the inclusive threshold", () => {
  assert.deepEqual(freeSlots([], 10, 50), [[10, 50]]);
  assert.deepEqual(freeSlots([[20, 30]], 10, 40, 10), [[10, 20], [30, 40]]);
  assert.deepEqual(freeSlots([[20, 30]], 10, 40, 11), []);
  assert.deepEqual(freeSlots([[10, 40]], 10, 40), []);
});
