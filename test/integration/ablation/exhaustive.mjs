// Post-trial only. This program never runs in an agent checkout or contributes
// to the timed endpoint. It is copied next to the committed implementation.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { freeSlots } from "./slots.mjs";

const requests = [];
for (let a = -1; a <= 4; a++) for (let b = a + 1; b <= 5; b++) requests.push([a, b]);
requests.push(
  null,
  [],
  [1],
  [1, 1],
  [2, 1],
  [0, 4, 5],
  ["1", 3],
  [0.5, 2],
  [1, Infinity],
  [NaN, 2],
  { 0: 1, 1: 4, length: 2 },
  [1, ,],
  [1n, 3],
);
for (const item of requests) if (item && typeof item === "object") Object.freeze(item);

let cases = 0;
function visit(busy) {
  const slots = [true, true, true, true];
  for (const entry of busy) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !Number.isInteger(entry[0]) ||
      !Number.isInteger(entry[1])
    )
      continue;
    for (let i = 0; i < slots.length; i++) if (i >= entry[0] && i < entry[1]) slots[i] = false;
  }
  const runs = [
    ...slots
      .map((open) => (open ? "1" : "0"))
      .join("")
      .matchAll(/1+/g),
  ];
  Object.freeze(busy);
  for (let min = 1; min <= slots.length + 1; min++) {
    const expected = runs
      .filter((r) => r[0].length >= min)
      .map((r) => [r.index, r.index + r[0].length]);
    assert.deepEqual(freeSlots(busy, 0, slots.length, min), expected);
    cases++;
  }
  if (busy.length < 3) for (const entry of requests) visit([...busy, entry]);
}
visit([]);
// Independently check the examples touched by each repair, including
// the original and revised inputs when a proposed test changed its data.
assert.deepEqual(
  freeSlots(
    [
      [0, 10],
      [50, 60],
    ],
    10,
    50,
  ),
  [[10, 50]],
);
assert.deepEqual(
  freeSlots(
    [
      [30, 35],
      [12, 18],
      [18, 22],
      [14, 16],
      [12, 18],
      [10, 12],
      [2, 8],
      [45, 60],
      [38, 40],
    ],
    10,
    40,
    1,
  ),
  [
    [22, 30],
    [35, 38],
  ],
);
assert.deepEqual(freeSlots([[20, 22]], 10, 40, 3), [
  [10, 20],
  [22, 40],
]);
assert.deepEqual(freeSlots([[11, 22]], 10, 40, 3), [[22, 40]]);
assert.deepEqual(freeSlots([[19, 30]], 10, 40, 10), [[30, 40]]);
assert.deepEqual(
  freeSlots(
    [
      [35, 50],
      [12, 18],
      [14, 16],
    ],
    10,
    40,
    2,
  ),
  [
    [10, 12],
    [18, 35],
  ],
);
assert.deepEqual(
  freeSlots(
    [
      [10, 20],
      [24, 30],
      [36, 40],
    ],
    10,
    40,
    5,
  ),
  [[30, 36]],
);
const n = 16384;
const descending = Object.freeze(
  Array.from({ length: n }, (_, i) => Object.freeze([2 * (n - i) - 1, 2 * (n - i)])),
);
const gaps = freeSlots(descending, 0, n * 2);
assert.equal(gaps.length, n);
assert.ok(
  isDeepStrictEqual(
    gaps,
    Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 1]),
  ),
  "Wrong gaps for descending intervals",
);
console.log(
  JSON.stringify({ choices: requests.length, cases, repairedExamples: 7, descending: n }),
);
