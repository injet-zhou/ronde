import { explicitCriteria } from "./dependencies.ts";
import { Schema as S } from "effect";
import { text } from "./config.ts";
import { issueNumber, type Issue } from "./model.ts";

const requirement = S.Struct({ criterion: text, method: text });
export const draftSchema = S.Struct({
  goal: text,
  scope: S.Array(text).check(S.isMinLength(1)),
  nonGoals: S.Array(text),
  acceptance: S.Array(requirement).check(S.isMinLength(1)),
  preserve: S.Array(requirement),
  questions: S.Array(text),
});
export type Question = {
  id: string;
  text: string;
  aliases?: readonly string[];
  // Zero-based position in this brief's answers. Display positions change after each reply.
  answerIndex?: number;
};

export function planningDraft(questions: readonly Question[], allowStrings: boolean) {
  if (!questions.length) return draftSchema;
  const update = S.Struct({ id: S.NullOr(S.Literals(questions.map((q) => q.id))), text });
  return S.Struct({
    ...draftSchema.fields,
    // Older custom JSON adapters only return strings.
    questions: S.Array(allowStrings ? S.Union([update, text]) : update),
  });
}
type Draft = ReturnType<typeof planningDraft>;
export const assessmentSchema = (draft: Draft) =>
  S.Struct({
    goalClear: S.Boolean,
    changeClear: S.Boolean,
    visual: S.Boolean,
    sources: S.Array(text).check(S.isMinLength(1)),
    suggestedDependencies: S.Array(issueNumber),
    draft,
  });
export type Assessment = ReturnType<typeof assessmentSchema>["Type"];
export const autoAssessmentSchema = (draft: Draft) =>
  S.Struct({
    ...assessmentSchema(draft).fields,
    mcp: S.Struct({
      servers: S.Array(text),
      reason: text.check(S.isPattern(/^[^\x00-\x1f]{1,500}$/)),
    }),
  });
export type Brief = typeof draftSchema.Type & {
  questionCatalog?: readonly Question[];
  original: Issue;
  checklists?: { original: readonly string[]; revised?: readonly string[] };
  issue: Issue;
  version: number;
  dependencies: number[];
  suggestedDependencies: readonly number[];
  sources: readonly string[];
  sourceHead?: string;
  base: string;
  problem?: Reframed;
  design?: Omit<Proposal, "draft">;
  choice?: { index: number; label: string };
  answers: { questions: readonly string[]; answer: string }[];
};

export const reframeSchema = S.Struct({
  page: text,
  problem: text,
  observations: S.Array(text).check(S.isMinLength(1)),
});
export const sharpenSchema = (draft: Draft) =>
  S.Struct({
    draft,
    currentPath: text,
    proposal: text,
    comparison: text,
    page: S.String,
    directions: S.Array(S.Struct({ label: text, rationale: text, svg: text })),
  });
export type Reframed = typeof reframeSchema.Type;
export type Proposal = ReturnType<typeof sharpenSchema>["Type"];
const work = { summary: text, gaps: S.Array(text) };
// Codex structured output requires an explicit value. Existing JSON
// adapters may omit the flag when the worker did all the requested work.
export const codexWorkerSchema = S.Struct({ ...work, needsRuleUpdate: S.Boolean });
export const workerSchema = S.Struct({ ...work, needsRuleUpdate: S.optionalKey(S.Boolean) });

const finding = S.Struct({ steps: text, expected: text, actual: text });
const reportFields = {
  status: S.Literals(["passed", "failed", "incomplete"]),
  summary: text,
  findings: S.Array(finding),
  gaps: S.Array(text),
  risks: S.Array(text),
};
export const reviewSchema = S.Struct({
  ...reportFields,
  probes: S.Array(finding),
  features: S.Array(text),
});
export type Review = typeof reviewSchema.Type;

export const verificationSchema = S.Struct({
  ...reportFields,
  items: S.Array(
    S.Struct({
      id: text,
      status: S.Literals(["passed", "failed", "incomplete"]),
      method: text,
      observed: text,
      evidence: text,
    }),
  ),
});
export type Verification = typeof verificationSchema.Type;
export function requirements(spec: Brief) {
  const revised =
    spec.issue.title !== spec.original.title || spec.issue.body !== spec.original.body;
  // Keep the original numbering in historical briefs. Older SQLite
  // records predate plain-text acceptance fields and have no snapshot.
  const criteria = (prefix: "I" | "R") => {
    const original = prefix === "I" || spec.issue.body === spec.original.body;
    const rows = original ? spec.checklists?.original : spec.checklists?.revised;
    const source = original ? spec.original.body : spec.issue.body;
    return (rows ?? explicitCriteria(source, false)).map((criterion, i) => ({
      id: prefix + (i + 1),
      criterion,
      method: "逐项核对 Issue 中列出的条件并记录证据",
    }));
  };
  return [
    {
      id: "I0",
      criterion: spec.original.title + "\n" + spec.original.body,
      method: "按原始要求复现用户路径",
    },
    ...criteria("I"),
    ...(revised
      ? [
          {
            id: "R0",
            criterion: spec.issue.title + "\n" + spec.issue.body,
            method: "对照最新修订，说明与原始要求的差异",
          },
          ...criteria("R"),
        ]
      : []),
    ...spec.acceptance.map((r, i) => ({ id: "A" + (i + 1), ...r })),
    ...spec.preserve.map((r, i) => ({ id: "P" + (i + 1), ...r })),
    ...spec.answers.map((a, i) => ({
      id: "D" + (i + 1),
      criterion: a.questions.join("\n") + "\n" + a.answer,
      method: "核对用户确认项",
    })),
    ...(spec.choice
      ? [{ id: "V1", criterion: spec.choice.label, method: "对照已选页面样例" }]
      : []),
  ];
}

export const maintenanceSchema = S.Struct({
  summary: text,
  gaps: S.Array(text),
  changes: S.Array(
    S.Struct({
      path: text,
      requirementIds: S.Array(text).check(S.isMinLength(1)),
      description: text,
      relaxes: S.Boolean,
    }),
  ),
});
export type Maintenance = typeof maintenanceSchema.Type;
