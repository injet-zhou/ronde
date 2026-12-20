// A repeatable workload, shared by all three views. No repository operations.
export const phases = ["需求分析", "代码实现", "仓库检查", "独立审查", "独立验收", "人工合并"];
export const labels = { running: "运行中", attention: "待确认", waiting: "等待中", done: "已合并" };
export const answers = ["显示实际数量", "显示 99+"];
export function demoTasks() {
  const tasks = [
    {
      id: 128,
      title: "收件箱虚拟滚动",
      state: "running",
      stage: 3,
      tokens: 24810,
      seconds: 822,
      details: [
        "长列表只渲染可见区域和相邻的邮件。",
        "列表已接入虚拟滚动，保留选中状态。",
        "18 项测试全部通过。",
        "正在核对快速滚动后的焦点位置。",
        "用一万封邮件复现滚动和键盘导航。",
        "等待审查和验收结果。",
      ],
    },
    {
      id: 127,
      title: "未读角标样式",
      state: "attention",
      stage: 0,
      tokens: 3460,
      seconds: 406,
      question: "未读邮件超过 99 封时，角标如何显示？",
      details: ["已确认小尺寸侧栏的可用宽度，等待决定数字的显示方式。"],
    },
    {
      id: 126,
      title: "邮件全文搜索",
      state: "running",
      stage: 1,
      tokens: 17200,
      seconds: 568,
      details: [
        "支持按邮件标题、正文和发件人搜索。",
        "正在建立本地全文索引，接入搜索框。",
        "验证中文、多词搜索和空结果。",
      ],
    },
    {
      id: 125,
      title: "长列表回归测试",
      state: "waiting",
      stage: 0,
      tokens: 0,
      seconds: 0,
      message: "等待 #128 合并后再从最新的 main 分支开始测试。",
      dependencies: [128],
      details: [],
    },
    {
      id: 124,
      title: "修复重复通知",
      state: "done",
      stage: 5,
      tokens: 38950,
      seconds: 1363,
      details: [
        "多个窗口不应重复推送同一封邮件。",
        "已按邮件 ID 去重。",
        "24 项测试全部通过。",
        "多窗口并发测试通过。",
        "刷新和重新登录后都只收到一次通知。",
        "PR #133 已合并到 main。",
      ],
    },
  ];
  return tasks.map((task) => ({
    ...task,
    label: labels[task.state],
    phase: phases[task.stage],
    passed: phases.map((_, i) => i < task.stage || task.state === "done"),
  }));
}
export function answerDemo(task, index) {
  task.state = "running";
  task.label = labels.running;
  task.stage = 1;
  task.phase = phases[1];
  task.question = "";
  task.details = ["已确认，" + answers[index] + "。", "正在更新角标组件和边界测试。"];
  task.passed[0] = true;
}

// Token increments, one sample per second.
export const samples = [
  22, 26, 37, 20, 24, 32, 45, 83, 75, 98, 85, 120, 70, 52, 55, 69, 50, 45, 42, 55, 41, 27, 35, 26,
  42, 54, 84, 105, 75, 83, 123, 155, 148, 105, 126, 99, 62, 68, 54, 63, 51, 38, 54, 47, 63, 51, 78,
  94, 108, 86, 73, 62, 78, 67, 55, 82, 90, 84, 107, 99, 124,
];
export function tickDemo(tasks, second) {
  const running = tasks.filter((task) => task.state === "running");
  const delta = samples[(second - 1) % samples.length];
  running.forEach((task, i) => {
    task.seconds++;
    task.tokens += Math.floor(delta / running.length) + Number(i < delta % running.length);
  });
  return delta;
}
