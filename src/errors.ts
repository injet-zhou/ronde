import { Effect, Schema } from "effect";

export class Problem extends Schema.TaggedError<Problem>()("Problem", {
  message: Schema.String,
  retryable: Schema.optionalKey(Schema.Literal(true)),
  fault: Schema.optionalKey(
    Schema.Literals([
      "read",
      "report-format",
      "setup",
      "maintenance-timeout",
      "write",
      "integrity",
      "budget",
    ]),
  ),
}) {}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function problem(message: string, fault?: Problem["fault"]) {
  return new Problem({ message, ...(fault ? { fault } : {}) });
}

export function transient(message: string) {
  return new Problem({ message, retryable: true });
}

// Only an adapter that knows the operation was read-only may authorize a read retry.
export function transientRead(message: string) {
  return new Problem({ message, retryable: true, fault: "read" });
}

export function attempt<A>(run: () => A) {
  return Effect.try({ try: run, catch: (e) => (e instanceof Problem ? e : problem(messageOf(e))) });
}
