import { Effect, Schema } from "effect";

export class Problem extends Schema.TaggedError<Problem>()("Problem", {
  message: Schema.String,
  retryable: Schema.optionalKey(Schema.Literal(true)),
}) {}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function problem(message: string) {
  return new Problem({ message });
}

export function transient(message: string) {
  return new Problem({ message, retryable: true });
}

export function attempt<A>(run: () => A) {
  return Effect.try({ try: run, catch: (e) => (e instanceof Problem ? e : problem(messageOf(e))) });
}
