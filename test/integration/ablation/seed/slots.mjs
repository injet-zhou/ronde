// Half-open intervals, measured in minutes from the start of the day.
export function freeSlots(busy, start, end, minMinutes = 1) {
  const gaps = [];
  let cursor = start;
  for (const [from, to] of busy) {
    if (from - cursor >= minMinutes) gaps.push([cursor, from]);
    cursor = to;
  }
  if (end - cursor >= minMinutes) gaps.push([cursor, end]);
  return gaps;
}
