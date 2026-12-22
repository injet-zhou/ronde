import { comparison, documentPage, effortField, html, projectButton, wordmark } from "./html.ts";
import { Effect } from "effect";
import { writePrivate } from "./files.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ask, assess, sessionAgent } from "./agent.ts";
import type { Project } from "./config.ts";
import { attempt, problem } from "./errors.ts";
import { clean } from "./git.ts";
import type { Task } from "./model.ts";
import {
  reframeSchema,
  sharpenSchema,
  type Brief,
  type Proposal,
  type Question,
} from "./protocol.ts";
import {
  answerQuestions,
  mergeQuestions,
  priorQuestions,
  questionPrompt,
  questionState,
} from "./questions.ts";
import { explicitCriteria } from "./dependencies.ts";
import { skill } from "./skills.ts";
import { validateSamples } from "./samples.ts";
import { validateSources } from "./sources.ts";
import { Store } from "./store.ts";
import { fresh } from "./sync.ts";
import { approvedServers, mcpText, publicServer } from "./mcp-policy.ts";

function preview(
  p: Project,
  t: Task,
  design: NonNullable<Brief["design"]>,
  version = t.version + 1,
) {
  const dir = join(p.data, "evidence", String(t.issue.number));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "directions-v" + version + ".html");
  const page = documentPage(
    p,
    t.issue.title,
    html` <header>${wordmark} ${projectButton(p, t.issue.number)}</header>
      <main class="standalone">
        <div class="topline">
          <h1>${t.issue.title}</h1>
          ${effortField}
        </div>
        ${comparison(t.issue.number, version, design)}
        <p>复制所选方向的命令，在仓库中运行即可确认。</p>
      </main>`,
  );
  writePrivate(path, page);
  return path;
}
function updateDecision(t: Task) {
  const spec = t.spec!;
  const pending = spec.questions.map((q, i) => i + 1 + ". " + q);
  if (spec.design?.directions.length && !spec.choice) pending.push("请选择页面方向 " + t.preview);
  t.status = pending.length ? "decision" : "queued";
  t.message = pending.join("\n");
}

function decided(brief?: Brief) {
  if (!brief || (!brief.answers.length && !brief.choice)) return {};
  const selected = brief.choice && brief.design?.directions[brief.choice.index - 1];
  return {
    previousDecisions: {
      version: brief.version,
      answers: brief.answers,
      page: brief.design?.page,
      selected,
    },
  };
}

// A position in the old list is not an approval of the same position in
// the new list. A new rendering or rationale needs a fresh choice.
function carryChoice(previous: Brief | undefined, design: Brief["design"]) {
  if (!design || !previous?.choice || design.page !== previous.design?.page) return;
  const selected = previous.design.directions[previous.choice.index - 1];
  if (!selected) return;
  const matched = design.directions.findIndex(
    (item) =>
      item.label === selected.label &&
      item.rationale === selected.rationale &&
      item.svg === selected.svg,
  );
  return matched === -1 ? undefined : { index: matched + 1, label: selected.label };
}

function finishPlan(
  p: Project,
  t: Task,
  catalog: readonly Question[],
  previous?: Brief,
  proposal?: Proposal,
) {
  const assessment = t.assessment!;
  const draft = proposal?.draft ?? assessment.draft;
  const answers = previous?.answers.slice() ?? [];
  const questionCatalog = proposal ? mergeQuestions(catalog, proposal.draft.questions) : catalog;
  if (t.directionRequest && previous?.design) {
    if (!proposal || proposal.page !== previous.design.page || !proposal.directions.length)
      throw problem("请按调整意见提供同一页面的新候选样例");
    answers.push({
      questions: ["对 v" + previous.version + " 页面方案的调整意见"],
      answer: t.directionRequest.reason,
    });
  }
  let design = proposal
    ? {
        currentPath: proposal.currentPath,
        proposal: proposal.proposal,
        comparison: proposal.comparison,
        page: proposal.page,
        directions: proposal.directions,
      }
    : undefined;
  if (!design?.directions.length && previous?.design?.directions.length) {
    if (design && design.page !== previous.design.page)
      throw problem("重新规划的页面已改变，请提供新的候选样例");
    design = { ...(design ?? previous.design), directions: previous.design.directions };
  }
  if (design?.directions.length) {
    if (t.reframed && design.page !== t.reframed.page)
      throw problem("候选样例与原问题的页面不一致");
    validateSamples(
      design.directions,
      t.directionRequest ? previous?.design?.directions : undefined,
    );
    t.preview = preview(p, t, design);
  }
  t.version++;
  t.spec = {
    ...draft,
    ...questionState(questionCatalog),
    original: t.original,
    issue: t.issue,
    checklists: {
      original: explicitCriteria(t.original.body),
      ...(t.issue.body !== t.original.body ? { revised: explicitCriteria(t.issue.body) } : {}),
    },
    version: t.version,
    base: t.base!,
    dependencies: t.dependencies,
    sources: assessment.sources,
    sourceHead:
      t.directionRequest && !t.directionRequest.reassess && previous ? previous.sourceHead : t.head,
    suggestedDependencies: [...new Set(assessment.suggestedDependencies)].filter(
      (n) => n !== t.issue.number && !t.dependencies.includes(n),
    ),
    problem: t.reframed,
    design,
    choice: carryChoice(previous, design),
    answers,
  };
  delete t.directionRequest;
  t.phase = "implement";
  updateDecision(t);
}

export const plan = Effect.fn("plan")(function* (p: Project, t: Task, stop: AbortSignal) {
  const db = yield* Store;
  if (stop.aborted || t.spec) return;
  // The checkout (including repository hooks) can take minutes. Refresh
  // before selecting previous decisions and sending the very first prompt.
  if (t.phase === "assess" && !t.pending && !(yield* fresh(p, t))) return;
  const prior = t.version ? yield* attempt(() => db.brief(t.issue.number, t.version)) : undefined;
  const previous =
    prior?.issue.title === t.issue.title && prior.issue.body === t.issue.body ? prior : undefined;
  const context = decided(previous);
  let catalog = priorQuestions(previous);
  if (!stop.aborted && t.phase === "assess") {
    const grant = t.mcp;
    const options =
      grant?.mode === "auto"
        ? yield* attempt(() => approvedServers(p, grant).map(publicServer))
        : undefined;
    const { result } = yield* assess(p, t, { ...context, mcpOptions: options }, catalog);
    yield* clean(t, t.head);
    yield* validateSources(t, result.sources);
    const { mcp, ...assessment } = result;
    catalog = yield* attempt(() => mergeQuestions(catalog, assessment.draft.questions));
    if (grant?.mode === "auto") {
      if (!mcp) return yield* problem("缺少协调 Agent 的 MCP 决策");
      yield* attempt(() => approvedServers(p, grant, mcp));
      t.mcp = { ...grant, decision: mcp };
    }
    t.assessment = assessment;
    if (!result.goalClear) t.phase = "reframe";
    else if (!result.changeClear || t.directionRequest) t.phase = "sharpen";
    else yield* attempt(() => finishPlan(p, t, catalog, previous));
    yield* attempt(() => db.save(t, "已分析需求" + (mcp ? " · " + mcpText(t.mcp) : "")));
  } else if (t.assessment && (!t.directionRequest || t.directionRequest.reassess)) {
    // A resumed plan needs the same IDs. A direction-only revision already
    // contains the assessed questions in its previous immutable brief.
    catalog = yield* attempt(() => mergeQuestions(catalog, t.assessment!.draft.questions));
  }
  if (!stop.aborted && t.phase === "reframe") {
    if ((!t.pending && !(yield* fresh(p, t))) || stop.aborted) return;
    const { result } = yield* ask(
      p,
      t,
      yield* sessionAgent(p, t, "reframe"),
      reframeSchema,
      "Apply the supplied reframe skill to the issue and actual repository. Read only. " +
        "Use local evidence only, omit external citations. Identify the page or entry point in page, " +
        "restate the problem in problem and ground the relevant terms and alternatives in observations with paths.",
      {
        ...context,
        skill: yield* skill(t, "reframe"),
        assessment: t.assessment,
      },
    );
    yield* clean(t, t.head);
    t.reframed = result;
    t.phase = "sharpen";
    yield* attempt(() => db.save(t, "已定位问题"));
  }
  if (!stop.aborted && t.phase === "sharpen") {
    if ((!t.pending && !(yield* fresh(p, t))) || stop.aborted) return;
    const request = t.directionRequest;
    if (request && request.version !== previous?.version)
      return yield* problem("页面调整所依据的说明已变更，请重新核对");
    const revision = request && { reason: request.reason, previous };
    const agent = yield* sessionAgent(p, t, "sharpen");
    const questions = questionPrompt(t, catalog, agent.driver === "json");
    const { result } = yield* ask(
      p,
      t,
      agent,
      sharpenSchema(questions.draft),
      "Apply the supplied sharpen skill. Read only. " +
        "Keep the existing scope and behavior. Put the refined task and testable criteria in draft. " +
        "Compare the actual user path to the proposed change. Put unresolved product choices in questions. " +
        "Use the reframed page when present. For multiple viable visual choices, supply 2-4 distinct static SVG " +
        "directions of that same page with identical content and viewport, xmlns and matching positive viewBoxes. " +
        "Escape XML, use local shapes and text only, without script, animation, HTML or external links. " +
        "Use an empty directions array when there is no visual decision. " +
        "Honor prior answers and any previousDecisions.selected. For a revision, incorporate the user's reason and return a fresh set of 2-4 alternatives for the same page." +
        (questions.instructions || " Keep existing material questions unless answered."),
      {
        ...(revision ? {} : context),
        ...questions.context,
        skill: yield* skill(t, "sharpen"),
        assessment: t.assessment,
        problem: t.reframed,
        revision,
      },
    );
    yield* clean(t, t.head);
    yield* attempt(() => {
      finishPlan(p, t, catalog, previous, result);
      db.save(t, "已生成任务说明");
    });
  }
});

export const choose = Effect.fn("choose")(function* (
  n: number,
  index: number,
  version?: string,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  yield* attempt(() => {
    const t = db.get(n, revision);
    if (version && t?.version !== Number(version))
      throw problem("版本已变更，请先执行 ronde show " + n + " 或重新生成报告");
    const direction = t?.spec?.design?.directions[index - 1];
    if (!t?.spec || t.status !== "decision" || !direction || t.spec.choice)
      throw problem("没有待选的对应方向");
    t.spec = { ...t.spec, version: ++t.version, choice: { index, label: direction.label } };
    updateDecision(t);
    db.saveAction(t, "选择方向 " + direction.label, addedMinutes);
  });
});

export const answer = Effect.fn("answer")(function* (
  p: Project,
  n: number,
  inputs: readonly string[],
  version?: string,
  question?: string,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  yield* attempt(() => {
    const t = db.get(n, revision);
    if (version && t?.version !== Number(version))
      throw problem("版本已变更，请先执行 ronde show " + n + " 或重新生成报告");
    if (!t?.spec?.questions.length || t.status !== "decision") throw problem("没有待答问题");
    const pending = t.spec.questions;
    const selected = question === undefined ? undefined : Number(question) - 1;
    if (selected !== undefined && !pending[selected])
      throw problem("请指定 v" + t.version + " 的问题序号 1 到 " + pending.length);
    if (inputs.length !== (selected === undefined ? pending.length : 1))
      throw problem(
        "当前有 " +
          pending.length +
          " 个待确认问题。请按顺序逐项填写答复，或用 --question 序号 单独确认一项。",
      );
    if (inputs.some((input) => !input.trim())) throw problem("每项答复都需要填写内容");
    t.spec = {
      ...t.spec,
      ...answerQuestions(t.spec, selected, inputs),
      version: ++t.version,
    };
    if (t.spec.design?.directions.length && !t.spec.choice)
      t.preview = preview(p, t, t.spec.design, t.version);
    updateDecision(t);
    db.saveAction(t, "已确认任务假设", addedMinutes);
  });
});

export const revise = Effect.fn("revise")(function* (
  n: number,
  reason: string,
  version?: string,
  addedMinutes?: number,
  revision?: string,
) {
  const db = yield* Store;
  yield* attempt(() => {
    const t = db.get(n, revision);
    if (version && t?.version !== Number(version))
      throw problem("版本已变更，请先执行 ronde show " + n + " 或重新生成报告");
    if (
      !t?.spec?.design?.directions.length ||
      t.spec.choice ||
      t.status !== "decision" ||
      t.proposal
    )
      throw problem("没有待选的页面方向");
    if (!reason.trim()) throw problem("请说明希望如何调整");
    t.directionRequest = { version: t.version, reason: reason.trim() };
    // The immutable previous version stays in the ledger. A pending revision
    // must never look like an approved brief to checkout or recovery.
    delete t.spec;
    delete t.preview;
    t.phase = "sharpen";
    t.status = "queued";
    t.message = "等待重新生成页面样例";
    db.saveAction(t, "要求调整 v" + t.version + " 页面样例 · " + reason.trim(), addedMinutes);
  });
});
