// A real brief / answer / verify cycle without a model or remote API. User
// answers are serialized as plain JSON strings and never executed.
import { readFileSync, writeFileSync } from "node:fs";

export function handleCopy({ issue, stage, spec, requirements }, reply) {
  const copy = issue.number === 4;
  const path = copy ? "messages.json" : "THEME.md";
  const questions = ["收件箱没有邮件时，显示什么提示？", "搜索无结果时，显示什么提示？"];
  const theme = JSON.parse(readFileSync("theme.json", "utf8"));
  const inbox = readFileSync("inbox.mjs", "utf8");
  const method = "读取 " + path + "，逐项比较内容";
  const goal = copy
    ? "记录两种空状态下应显示的完整提示"
    : "记录收件箱使用的实际强调色和页面预览命令";
  if (stage === "assess")
    reply({
      goalClear: true,
      changeClear: true,
      visual: false,
      sources: ["inbox.mjs", "theme.json"],
      suggestedDependencies: [],
      draft: {
        goal,
        scope: [path],
        nonGoals: ["保留收件箱的渲染和角标逻辑"],
        questions: copy ? questions : [],
        acceptance: [{ criterion: goal, method }],
        preserve: [],
      },
    });
  const answer = (q) => spec.answers.find((a) => a.questions.includes(q))?.answer;
  const expected = copy
    ? JSON.stringify({ empty: answer(questions[0]), noResults: answer(questions[1]) }, null, 2) +
      "\n"
    : "# 收件箱主题\n\n当前强调色为 `" +
      theme.accent +
      "`。\n\n运行 `node inbox.mjs > inbox.svg` 预览收件箱。\n";
  if (stage === "implement") {
    writeFileSync(path, expected);
    reply({ summary: "已生成 " + path, gaps: [], needsRuleUpdate: false });
  }
  const actual = readFileSync(path, "utf8");
  const valid = actual === expected && inbox.includes("theme.accent");
  const status = valid ? "passed" : "failed";
  const probe = { steps: method, expected, actual };
  const report = {
    status,
    summary: valid ? path + " 与任务说明一致" : "内容与任务说明不符",
    gaps: [],
    findings: valid ? [] : [probe],
    risks: [],
  };
  if (stage === "review") reply({ ...report, features: [], probes: [probe] });
  if (stage === "verify")
    reply({
      ...report,
      items: requirements.map(({ id }) => ({
        id,
        status,
        method,
        observed: "核对 " + path,
        evidence: actual,
      })),
    });
  throw Error("Unsupported inbox copy stage " + stage);
}
