import type { Writable } from "node:stream";

// Watch output is a set of current-state snapshots. The ledger keeps the
// complete history. A slow downstream reader should never starve polling
// or cause Node to buffer an unlimited number of complete task lists.
export function snapshotWriter(stream: Writable) {
  let last: string | undefined;
  let pending: string | undefined;
  let blocked = false;
  const publish = (snapshot: string) => {
    if (stream.destroyed || stream.writableEnded) return;
    if (blocked) {
      pending = snapshot === last ? undefined : snapshot;
      return;
    }
    if (snapshot === last) return;
    last = snapshot;
    if (!stream.write(snapshot + "\n")) {
      blocked = true;
      stream.once("drain", () => {
        blocked = false;
        const current = pending;
        pending = undefined;
        if (current !== undefined) publish(current);
      });
    }
  };
  return publish;
}
