import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Task } from "../../../src/model.ts";
import type { Coordination } from "../../../src/coordination.ts";

// Read only the isolated task and its decisions. Never export the raw ledger.
export function receipt(dir: string) {
  const db = new DatabaseSync(join(dir, "repo/.git/ronde/state.sqlite"), { readOnly: true });
  try {
    const task = JSON.parse(
      String(db.prepare("SELECT document FROM tasks WHERE number=1").get()?.document),
    ) as Task;
    const events = db
      .prepare("SELECT document FROM coordination WHERE number=1 ORDER BY trigger")
      .all()
      .map((row) => {
        const r = JSON.parse(String(row.document)) as Coordination;
        return {
          kind: r.kind,
          action: r.decision.action,
          status: r.status,
          probe: r.probe,
          tokens: r.usage.tokens,
          unknownUsage: r.usage.unknown,
        };
      });
    return { task, events };
  } finally {
    db.close();
  }
}
