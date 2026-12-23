const normalize = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");

export function scopesOverlap(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] {
  if (!a?.length || !b?.length) return [];
  const hits = new Set<string>();
  for (const left of a) {
    const la = normalize(left);
    if (!la) continue;
    for (const right of b) {
      const rb = normalize(right);
      if (!rb) continue;
      if (la === rb || la.startsWith(rb + "/") || rb.startsWith(la + "/")) {
        hits.add(la.length <= rb.length ? rb : la);
      }
    }
  }
  return [...hits].sort();
}

export type SchedulableCandidate = {
  number: number;
  scope?: readonly string[];
};

/**
 * Pick the next non-overlapping queued task relative to currently running/claimed tasks.
 * Checks both static `spec.scope` overlap and real `integration_order` merge-tree conflicts.
 */
export function selectNonConflicting(
  candidates: readonly SchedulableCandidate[],
  runningScopes: readonly (readonly string[])[],
  options?: {
    activeIds?: readonly number[];
    conflictingPairs?: readonly [number, number][];
  },
): { pick?: number; deferred: Map<number, string[]> } {
  const active = new Set(options?.activeIds ?? []);
  const conflictWithActive = (id: number) => {
    const hits: string[] = [];
    for (const [a, b] of options?.conflictingPairs ?? []) {
      if (a === id && active.has(b)) hits.push("#" + b);
      else if (b === id && active.has(a)) hits.push("#" + a);
    }
    return hits;
  };
  const deferred = new Map<number, string[]>();
  for (const candidate of candidates) {
    const overlaps = new Set<string>();
    for (const activeScope of runningScopes) {
      for (const path of scopesOverlap(candidate.scope, activeScope)) overlaps.add(path);
    }
    for (const peer of conflictWithActive(candidate.number)) overlaps.add("merge-conflict " + peer);
    if (overlaps.size === 0) return { pick: candidate.number, deferred };
    deferred.set(candidate.number, [...overlaps].sort());
  }
  return { pick: undefined, deferred };
}
