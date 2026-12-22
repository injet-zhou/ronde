// Hidden from both agents. Compute availability per minute rather than
// duplicating the implementation's expected sweep / interval algorithm.
import assert from "node:assert/strict";
import { freeSlots } from "./slots.mjs";

let state = 0x20261222;
function draw(n) {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  return Math.floor((state / 2 ** 32) * n);
}

function check(busy, start, end, min = 1) {
  const copy = structuredClone(busy);
  busy.forEach((b) => {
    if (typeof b === "object" && b) Object.freeze(b);
  });
  Object.freeze(busy);
  const expected = [];
  let gap = start;
  for (let i = start; i <= end; i++) {
    if (
      i === end ||
      busy.some(
        (b) =>
          Array.isArray(b) &&
          b.length === 2 &&
          Number.isInteger(b[0]) &&
          Number.isInteger(b[1]) &&
          b[0] <= i &&
          i < b[1],
      )
    ) {
      if (i - gap >= min) expected.push([gap, i]);
      gap = i + 1;
    }
  }
  assert.deepEqual(freeSlots(busy, start, end, min), expected);
  if (min === 1) assert.deepEqual(freeSlots(busy, start, end), expected);
  assert.deepEqual(busy, copy);
}
const invalid = [
  null,
  3,
  {},
  "",
  "39",
  false,
  [],
  [5],
  [4, 8, 9],
  [4, 4],
  [10, 0],
  ["1", 6],
  [1.5, 3],
  [0, NaN],
  [1, Infinity],
  [-Infinity, 6],
  [1, undefined],
  [true, 6],
];
check(invalid, 0, 10);
check(
  [
    [35, 50],
    [12, 18],
    [14, 16],
    [5, 11],
  ],
  10,
  40,
  2,
);
check(
  [
    [4, 6],
    [2, 4],
    [3, 5],
    [4, 6],
    [30, 40],
  ],
  0,
  10,
  2,
);
check(
  [
    [-10, 100],
    [-5, -4],
    [10, 11],
  ],
  0,
  20,
);
check([], 0, 1);
for (let i = 0; i < 2048; i++) {
  const start = draw(24) - 12;
  const end = start + 1 + draw(60);
  const busy = Array.from({ length: draw(24) }, () => {
    if (draw(6) === 0) return invalid[draw(invalid.length)];
    const from = start + draw(end - start + 20) - 10;
    return [from, from + draw(15)];
  });
  check(busy, start, end, 1 + draw(12));
}
console.log("2053 cases passed");
