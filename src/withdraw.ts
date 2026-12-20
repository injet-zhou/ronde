import { Effect } from "effect";
import { attempt, problem } from "./errors.ts";
import { Forge } from "./forge.ts";
import type { Pull, Task } from "./model.ts";
import { incomingHead, reconcile } from "./reconcile.ts";
import { claimsReadiness, pullBody } from "./report.ts";

// Every read after polling can see a newer PR. Record branch movement
// before replacing t.pull. Otherwise a rewind looks like a normal local
// fast-forward and a restart can publish commits the owner just removed.
const remember = Effect.fn("withdraw.remember")(function* (t: Task, pr: Pull) {
  if (pr.state === "open" && incomingHead(t, pr)) {
    t.incoming = pr.head;
    yield* reconcile(t, t.dependencies, false, true);
  }
  t.pull = pr;
  return pr;
});

export const withdraw = Effect.fn("withdraw")(function* (t: Task, pr: Pull) {
  const forge = yield* Forge;
  if (pr.state !== "open") return pr;
  // The owner might merge or edit while we fetch the base or query CI.
  const latest = yield* forge.find(t);
  if (!latest || latest.number !== pr.number) return yield* problem("撤回前无法确认原合并请求");
  if (latest.state !== "open") return latest;
  if (!latest.draft) yield* forge.draft(latest, true);
  const draft = latest.draft ? latest : yield* forge.find(t);
  if (!draft || draft.number !== pr.number) return yield* problem("撤回后无法确认原合并请求");
  if (draft.state !== "open") return draft;
  if (!draft.draft) return yield* problem("远端未能转回草稿，请检查 " + draft.url);
  // The draft transition is real even if the editor cannot reconcile damaged markers.
  yield* remember(t, draft);
  if (!claimsReadiness(draft.body)) return draft;
  const body = yield* attempt(() =>
    pullBody(t.incoming ? { ...t, head: draft.head } : t, draft.body),
  );
  if (body === draft.body) return draft;
  return yield* remember(t, yield* forge.publish(t, body, draft));
});
