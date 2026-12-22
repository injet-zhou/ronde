import { problem } from "./errors.ts";
import type { Task } from "./model.ts";
import { planningDraft, type Assessment, type Brief, type Question } from "./protocol.ts";

export function questionPrompt(t: Task, catalog: readonly Question[], allowStrings: boolean) {
  // A pending request must be reconstructed with its original instructions and schema.
  const known = t.pending && !t.pending.questionIds ? [] : catalog;
  const existingQuestions = known.map(({ id, text, answerIndex }) => ({
    id,
    text,
    answered: answerIndex !== undefined,
  }));
  return {
    draft: planningDraft(known, allowStrings),
    context: known.length ? { existingQuestions } : {},
    instructions: known.length
      ? " Use existingQuestions as the authoritative list across stages. Ronde keeps all unresolved questions automatically. " +
        "In draft.questions return only changes as {id,text}. Omit unchanged and answered decisions. " +
        "For the same decision, even if rephrased or made more specific, reuse its exact id at most once. " +
        "Use id:null only for a genuinely independent new decision, including a new conflict with a prior answer. " +
        "Do not combine distinct decisions. Return [] if nothing changed."
      : "",
  };
}

// Keep previous wordings so an exact echo from a prior stage cannot reopen a decision.
// Only an explicit ID can associate a different wording with an existing decision.
export function mergeQuestions(
  catalog: readonly Question[],
  updates: Assessment["draft"]["questions"],
): Question[] {
  const result = [...catalog];
  const seen = new Set<string>();
  for (const update of updates) {
    const { id, text } = typeof update === "string" ? { id: null, text: update } : update;
    const match = result.find((q) => q.text === text || q.aliases?.includes(text));
    if (id === null) {
      if (!match) result.push({ id: "Q" + (result.length + 1), text });
      continue;
    }
    const index = catalog.findIndex((q) => q.id === id);
    const prior = catalog[index];
    if (!prior || seen.has(id) || (match && match.id !== id))
      throw problem("确认问题编号无效、重复或与另一问题冲突 · " + id);
    seen.add(id);
    if (match) continue;
    const aliases = prior.aliases ?? [];
    // Never rewrite the wording the user actually answered.
    result[index] =
      prior.answerIndex === undefined
        ? { id, text, aliases: [...aliases, prior.text] }
        : { ...prior, aliases: [...aliases, text] };
  }
  return result;
}

export function questionState(questionCatalog: readonly Question[]) {
  return {
    questions: questionCatalog.filter((q) => q.answerIndex === undefined).map((q) => q.text),
    questionCatalog,
  };
}

export function priorQuestions(brief?: Brief): readonly Question[] {
  if (!brief) return [];
  if (brief.questionCatalog) return brief.questionCatalog;
  // Old SQLite documents contain just the pending and answered strings.
  const catalog = mergeQuestions(
    [],
    [...brief.questions, ...brief.answers.flatMap((a) => a.questions)],
  );
  return catalog.map((q) => {
    const answerIndex = brief.answers.findIndex((a) => a.questions.includes(q.text));
    return answerIndex === -1 ? q : { ...q, answerIndex };
  });
}

// The CLI and UI address a position within one version. Resolve that position
// once, then attach the answer by ID before projecting the remaining list.
export function answerQuestions(
  brief: Brief,
  selected: number | undefined,
  inputs: readonly string[],
) {
  const catalog = priorQuestions(brief);
  const open = catalog.filter((q) => q.answerIndex === undefined);
  const answers = brief.answers.slice();
  const indices = new Map<string, number>();
  for (const [index, input] of inputs.entries()) {
    const position = selected ?? index;
    const q = open[position];
    if (!q || q.text !== brief.questions[position]) throw problem("确认问题与当前版本不符");
    indices.set(q.id, answers.length);
    answers.push({ questions: [q.text], answer: input.trim() });
  }
  const next = catalog.map((q) =>
    indices.has(q.id) ? { ...q, answerIndex: indices.get(q.id) } : q,
  );
  return { ...questionState(next), answers };
}
