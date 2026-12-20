// Offline contract for the built-in inbox and the two extra workbench tickets.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const request = JSON.parse(readFileSync(0, "utf8"));
const { issue, stage, spec } = request;
const theme = () => JSON.parse(readFileSync("theme.json", "utf8"));
const colors = { 赤陶: "#aa4528", 松绿: "#185d58", 靛蓝: "#374899", 桑紫: "#793775" };
const reply = (result) => {
  console.log(JSON.stringify({ result, tokens: 0 }));
  process.exit(0);
};
const method = "node --test badge.test.mjs";
if (issue.number === 4 || issue.number === 5) {
  const { handleCopy } = await import("./inbox-copy.mjs");
  handleCopy(request, reply);
}
const visual = issue.number === 3;
const { renderInbox } = await import(pathToFileURL(resolve("inbox.mjs")).href);
const draft = {
  goal: visual && stage !== "assess" ? "在原有布局下，让未读角标和写信按钮更易辨认" : issue.title,
  scope: visual
    ? ["theme.json"]
    : issue.number === 1
      ? ["badge.mjs", "badge.test.mjs"]
      : ["badge.test.mjs"],
  nonGoals: ["不改变消息计数和已读状态"],
  questions: [],
  acceptance: [
    {
      criterion: visual
        ? "强调色符合选定方向"
        : issue.number === 2
          ? "增加覆盖 1200 条消息的回归测试，预期显示 99+"
          : "超过 99 条时显示 99+",
      method: visual ? "用 42 条未读消息渲染收件箱，与所选样例比较" : method,
    },
  ],
  preserve: [
    {
      criterion: visual ? "保留收件箱标题和角标规则" : "0 条时隐藏角标，1 到 99 条时显示实际数量",
      method: visual ? "核对页面标题并比较角标模块与基线" : method,
    },
  ],
};

if (stage === "assess") {
  readFileSync("badge.mjs", "utf8");
  theme();
  readFileSync("badge.test.mjs", "utf8");
  reply({
    goalClear: !visual,
    ...(request.mcpOptions
      ? {
          mcp:
            issue.number === 1 && request.mcpOptions.some((server) => server.name === "guide")
              ? { servers: ["guide"], reason: "读取 README 中的角标上限和零值规则。" }
              : { servers: [], reason: "现有的本地测试已足够。" },
        }
      : {}),
    changeClear: !visual,
    visual,
    sources: ["badge.mjs", "badge.test.mjs", "theme.json", "inbox.mjs"],
    suggestedDependencies: [],
    draft,
  });
}
if (stage === "reframe") {
  const page = renderInbox();
  const original = theme().accent;
  const accents = page.split('fill="' + original + '"').length - 1;
  if (!page.includes(">42</text>") || !page.includes(">写信</text>"))
    throw Error("示例收件箱状态有变化");
  reply({
    page: "/inbox",
    problem: "写信按钮和未读角标的白字在灰蓝色背景上不够醒目",
    observations: [
      "收件箱中有 42 条未读消息",
      "写信按钮、未读圆点和数字角标共用 " + original + "，页面中有 " + accents + " 处使用此色",
    ],
  });
}
const sample = (accent) => renderInbox({ accent });
if (stage === "sharpen") {
  // The demo cycles between two fixed palettes. A real agent interprets the feedback.
  const alternative = request.revision?.previous.design.directions[0].label === "赤陶";
  reply({
    draft,
    currentPath: "打开收件箱，查看 42 条未读消息的角标和写信按钮",
    proposal: "保持原布局，仅修改强调色",
    comparison: "在同一封邮件上比较按钮和角标的可辨识度",
    page: "/inbox",
    directions: alternative
      ? [
          { label: "靛蓝", rationale: "用蓝色区分可操作区域", svg: sample(colors.靛蓝) },
          { label: "桑紫", rationale: "让未读角标更醒目", svg: sample(colors.桑紫) },
        ]
      : [
          { label: "赤陶", rationale: "暖色突出未读提醒", svg: sample(colors.赤陶) },
          { label: "松绿", rationale: "降低长时间阅读的干扰", svg: sample(colors.松绿) },
        ],
  });
}
if (stage === "implement") {
  if (visual) {
    writeFileSync(
      "theme.json",
      JSON.stringify({ ...theme(), accent: colors[spec.choice.label] }, null, 2) + "\n",
    );
  } else if (issue.number === 1) {
    if (request.mcp?.servers.some((server) => server.name === "guide")) {
      const { readOverview } = await import("./read-overview.mjs");
      const guide = await readOverview();
      if (!guide.includes("99+")) throw Error("示例规范中缺少角标上限");
    }
    const source = readFileSync("badge.mjs", "utf8").replace(
      "String(count)",
      'count > 99 ? "99+" : String(count)',
    );
    writeFileSync("badge.mjs", source);
  }
  reply({
    summary: visual
      ? issue.title
      : issue.number === 1
        ? "已实现 99+，请补充 100 条消息的边界断言"
        : "请为 1200 条未读消息补充回归用例",
    gaps: [],
    needsRuleUpdate: !visual,
  });
}
if (stage === "maintain" && request.ruleRequest && !visual) {
  const path = "badge.test.mjs";
  const first = issue.number === 1;
  const count = first ? 100 : 1200;
  const description = count + " 条未读消息时显示 99+";
  appendFileSync(
    path,
    first
      ? '\ntest("三位数封顶", () => assert.equal(badge(100), "99+"));\n'
      : '\ntest("四位数封顶", () => assert.equal(badge(1200), "99+"));\n',
  );
  reply({
    summary: "增加边界测试，保留原有角标和页面断言",
    gaps: [],
    changes: [{ path, requirementIds: ["A1"], description, relaxes: false }],
  });
}

const { badge } = await import(pathToFileURL(resolve("badge.mjs")).href);
const cases = [0, 1, 99, 100, 1200];
const existing = Array.from({ length: 100 }, (_, count) => badge(count));
const preserved = existing.every((value, n) => value === (n === 0 ? "" : String(n)));
const sampleCounts = cases.map(badge);
const proof = (id, valid, method, observed, evidence) => ({
  id,
  status: valid ? "passed" : "failed",
  method,
  observed,
  evidence,
});
const items = [];
if (visual) {
  const { accent, title } = theme();
  const selected = spec.choice;
  const color = colors[selected.label];
  const expected = spec.design.directions[selected.index - 1].svg;
  const actual = renderInbox();
  for (const [index] of spec.answers.entries()) {
    items.push(
      proof(
        "D" + (index + 1),
        accent === color,
        "固定演示仅核对换组后的最终选项和色值",
        "已选择 " + selected.label,
        "新一组样例中选定的颜色为 " + color + "，实际主题为 " + accent,
      ),
    );
  }
  const before = execFileSync("git", ["show", request.base + ":badge.mjs"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const retained = before === readFileSync("badge.mjs", "utf8") && title === "收件箱";
  items.push(
    proof(
      "I0",
      accent === color && retained,
      "对照收件箱主题和选定样例",
      title + " · " + selected.label,
      "theme.json 中的强调色为 " + accent,
    ),
    proof("A1", accent === color, "检查主题色值", accent, "期望 " + color + "，读取到 " + accent),
    proof(
      "P1",
      preserved && retained,
      "对照基线中的 badge.mjs，并运行 5 个边界值",
      title + " · " + JSON.stringify(sampleCounts),
      retained ? "标题和角标实现均保留" : "标题或角标实现变化",
    ),
    proof(
      "V1",
      accent === color && expected === actual,
      "调用 inbox.mjs 的 renderInbox()，逐字比较所选样例",
      selected.index + " · " + selected.label,
      expected === actual
        ? "收件箱 SVG 与所选样例一致，42 条未读消息，强调色 " + color
        : "实际 SVG 与所选样例不同",
    ),
  );
} else {
  const capped = badge(100) === "99+" && badge(1200) === "99+";
  const reads = "依次调用 badge(0)、badge(1)、badge(99)、badge(100)、badge(1200)";
  const testLine = readFileSync("badge.test.mjs", "utf8")
    .split("\n")
    .find((line) => line.includes("badge(1200)"));
  items.push(
    proof("I0", preserved && capped, reads, "读取五个边界值", JSON.stringify(sampleCounts)),
    issue.number === 1
      ? proof(
          "A1",
          capped,
          "比较三位数与四位数的角标",
          badge(100) + " / " + badge(1200),
          "100 → " + badge(100) + "，1200 → " + badge(1200),
        )
      : proof(
          "A1",
          capped && testLine?.includes('"99+"'),
          "检查新增用例并执行 badge(1200)",
          badge(1200),
          testLine ?? "缺少 1200 条消息的测试",
        ),
    proof(
      "P1",
      preserved,
      "依次调用 badge(0) 至 badge(99)",
      preserved ? "100 个值全部符合预期" : "旧行为发生变化",
      "0 → 空字符串，1 → " + badge(1) + "，99 → " + badge(99),
    ),
  );
}
const findings = items
  .filter((item) => item.status === "failed")
  .map((item) => ({
    steps: item.method,
    expected:
      request.requirements?.find((r) => r.id === item.id)?.criterion ?? "符合任务说明 " + item.id,
    actual: item.evidence,
  }));
const report = {
  status: findings.length ? "failed" : "passed",
  summary: findings.length
    ? "发现边界或保留行为异常"
    : visual
      ? "主题与选定样例一致，原有角标行为保留"
      : "角标边界值与保留行为均符合预期",
  risks: [],
  gaps: [],
  findings,
};
if (stage === "review")
  reply({
    ...report,
    features: [],
    probes: items.map((item) => ({
      steps: item.method,
      expected:
        item.id === "I0"
          ? issue.title
          : item.id === "P1"
            ? draft.preserve[0].criterion
            : item.id === "V1"
              ? spec.choice.label
              : draft.acceptance[0].criterion,
      actual: item.evidence,
    })),
  });
if (stage === "verify") reply({ ...report, items });
throw new Error("Unsupported example stage " + stage);
