import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Schema as S } from "effect";
import { executionChange } from "./execution.ts";
import { problem } from "./errors.ts";

export const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  .version as string;

export const help = [
  "Ronde " + version + "   从 Issue 到带验收证据的 PR 或 MR",
  "",
  "开始",
  "  ronde demo                            在临时仓库运行离线示例",
  "  ronde init [--repo owner/name] [--base main] [--label agent-ready] [--verify 路径]",
  "             [--forge github|gitlab] [--gitlab-url https://gitlab.example.com]",
  "             [--gitlab-ssh-host ssh.example.com]",
  "             [--agent codex|pi|opencode] [--model 模型标识] [--coordinator observe|pilot|adaptive]",
  "  ronde doctor [--issue N]              检查仓库环境，指定编号时仅预检任务各阶段执行器",
  "  ronde repos add ID [-C 目录] [--config 文件]    登记已初始化的本地仓库",
  "  ronde repos list | repos remove ID            列出仓库或仅取消登记",
  "  ronde ui --global [--manage] [--max-workers N]  打开全局工作台，默认只读",
  "  ronde ui --global --example            在两个临时仓库体验调度和 MCP 授权",
  "  管理模式可加 --discover 可信父目录，在网页接入其中已初始化的直属仓库。",
  "  ronde status|sync|run --global        汇总或统一调度登记仓库，run 支持 --watch、--plan 和 --max-workers",
  "  全局 run --watch 会自动调度后续登记的仓库。全局 UI 仅调度明确选中的仓库。",
  "  注册表默认使用 ~/.config/ronde/repositories.json，可用 --registry 文件指定。",
  "  ronde sync                            同步 Issue、依赖与合并状态",
  "  ronde run [--once | --watch] [--plan]  执行一轮或持续轮询，--plan 仅规划",
  "  ronde run --issue N [--new] [--mcp off|auto|名称,名称]   只派发一项，sync 也可在领取时指定 MCP",
  "  试点仓库中 run --issue N 授权该项执行到就绪，sync 或 --plan 不授予持续执行权限。",
  "  ronde pause N [--revision R]          停止该项后续派发，保留在途步骤的回执",
  "  --new 仅允许首次领取该 Issue，避免覆盖已有授权。",
  "  ronde agent N [--stage 阶段] [--agent 驱动] [--model 模型 | --driver-default] [--revision R]",
  "  替换任务默认或单个阶段的执行配置。--clear 清除该层，--driver-default 交给驱动选模型。",
  "  run/sync --issue N 也可指定以上选项。show N 查看各阶段来源和派发历史。",
  "  ronde mcp N off|auto|名称,名称 [--revision R]    为任务设置 Worker MCP，默认关闭",
  "  auto 仅从允许自主选择的服务器中决策，可用 auto:名称,名称 进一步限定范围。",
  "",
  "查看",
  "  ronde ui [--live | --manage] [--port 4317]  本机工作台，默认只读。--manage 可提交决策和调度",
  "  ronde ui --example                     在隔离的临时仓库体验工作台",
  "  ronde ui --compare                     打开三版界面对比和反馈工具",
  "  ronde report [--active]               生成本地 HTML 快照。sync 和 run 可加 --report",
  "  ronde status [--active]               本地状态一览，--active 隐藏已合并任务",
  "  ronde status --attention              只看待决策、需排障和待合并的任务",
  "  ronde show N [--version V] [--html]   查看版本，--html 生成只读任务说明",
  "  ronde audit [N]                       离线核对已留存的检查、规则、审查与验收证据",
  "  ronde history N                       阶段记录和取证目录",
  "  ronde coordinator [N]                 协调中心，查看异常、建议和处置结果",
  "  ronde daemon status|stop              查询或优雅停止当前仓库的单写入 Daemon",
  "  ronde coordinator --acknowledge 事件号  核对证据后解除该仓库的自动处置暂停",
  "",
  "决策",
  "  ronde answer N '答复' … [--version V]   按问题顺序确认需求，可用 --question 序号 单独答一项",
  "  ronde choose N 序号 [--version V]      选定候选页面",
  "  ronde revise N '调整意见' [--version V]  按反馈重新生成同页候选样例",
  "  ronde depend N 前置编号 [--remove] [--version V]  确认或撤回人工依赖",
  "  ronde approve N 审批标识                确认已核对的断言变更",
  "  ronde reject N 审批标识 --reason '理由'  保留原规则，要求重新核对",
  "  ronde retry N [--revision R]           缺口补齐或人工修复后重试",
  "  上述决策命令可加 --add-minutes 分钟，累加本次人工用时",
  "",
  "复盘",
  "  ronde record N [--minutes 总计 | --add-minutes 本次] [--baseline 对照分钟]",
  "                 [--regression yes|no|unknown] [--note 说明] [--revision R]",
  "  --minutes 和 --baseline 可用 unknown 清除记录。--revision 核对任务的最新修订号。",
  "  ronde metrics                         已合并任务的耗时、Token 和回归",
  "",
  "通用选项   -C 仓库目录   --config 文件   --json   --help   --version",
  "Ronde 不会自动合并 PR 或 MR。",
].join("\n");

const executionFlags = ["stage", "agent", "model", "driver-default", "clear"];
const commands: Record<string, { args: number; max?: number; flags?: string[] }> = {
  demo: { args: 0 },
  init: {
    args: 0,
    flags: [
      "repo",
      "base",
      "label",
      "verify",
      "coordinator",
      "agent",
      "model",
      "forge",
      "gitlab-url",
      "gitlab-ssh-host",
    ],
  },
  doctor: { args: 0, flags: ["issue"] },
  repos: { args: 1, max: 2, flags: ["registry"] },
  report: { args: 0, flags: ["active"] },
  agent: { args: 1, flags: [...executionFlags, "revision"] },
  mcp: { args: 2, flags: ["revision"] },
  sync: {
    args: 0,
    flags: [
      ...executionFlags,
      "active",
      "report",
      "issue",
      "new",
      "mcp",
      "revision",
      "global",
      "registry",
    ],
  },
  run: {
    args: 0,
    flags: [
      ...executionFlags,
      "plan",
      "once",
      "watch",
      "active",
      "report",
      "issue",
      "new",
      "mcp",
      "revision",
      "global",
      "registry",
      "max-workers",
    ],
  },
  status: { args: 0, flags: ["active", "attention", "global", "registry"] },
  ui: {
    args: 0,
    flags: [
      "live",
      "manage",
      "example",
      "compare",
      "port",
      "global",
      "registry",
      "max-workers",
      "discover",
    ],
  },
  show: { args: 1, flags: ["version", "html"] },
  history: { args: 1 },
  audit: { args: 0, max: 1 },
  coordinator: { args: 0, max: 1, flags: ["acknowledge"] },
  daemon: { args: 1, flags: ["global", "registry"] },
  choose: { args: 2, flags: ["add-minutes", "version"] },
  answer: { args: 2, max: Infinity, flags: ["add-minutes", "version", "question"] },
  revise: { args: 2, flags: ["add-minutes", "version"] },
  depend: { args: 2, flags: ["add-minutes", "remove", "version"] },
  approve: { args: 2, flags: ["add-minutes"] },
  reject: { args: 2, flags: ["add-minutes", "reason"] },
  retry: { args: 1, flags: ["revision", "add-minutes"] },
  pause: { args: 1, flags: ["revision"] },
  record: {
    args: 1,
    flags: ["revision", "add-minutes", "minutes", "baseline", "regression", "note"],
  },
  metrics: { args: 0 },
};

export function positive(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw problem("请使用正整数 " + value);
  return Number(value);
}
export function args(argv: string[]) {
  const {
    values,
    positionals: [cmd, ...rest],
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cwd: { type: "string", short: "C" },
      config: { type: "string" },
      issue: { type: "string" },
      acknowledge: { type: "string" },
      coordinator: { type: "string" },
      new: { type: "boolean" },
      mcp: { type: "string" },
      registry: { type: "string" },
      discover: { type: "string" },
      global: { type: "boolean" },
      "max-workers": { type: "string" },
      json: { type: "boolean" },
      html: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "string" },
      revision: { type: "string" },
      repo: { type: "string" },
      forge: { type: "string" },
      "gitlab-url": { type: "string" },
      "gitlab-ssh-host": { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      stage: { type: "string" },
      "driver-default": { type: "boolean" },
      clear: { type: "boolean" },
      label: { type: "string" },
      base: { type: "string" },
      verify: { type: "string" },
      plan: { type: "boolean" },
      watch: { type: "boolean" },
      live: { type: "boolean" },
      manage: { type: "boolean" },
      example: { type: "boolean" },
      compare: { type: "boolean" },
      port: { type: "string" },
      active: { type: "boolean" },
      attention: { type: "boolean" },
      report: { type: "boolean" },
      once: { type: "boolean" },
      remove: { type: "boolean" },
      minutes: { type: "string" },
      "add-minutes": { type: "string" },
      baseline: { type: "string" },
      regression: { type: "string" },
      note: { type: "string" },
      reason: { type: "string" },
      question: { type: "string" },
    },
  });
  if (!cmd || values.help || cmd === "help")
    return { command: "help", id: 0, value: "", inputs: [], values };
  const def = commands[cmd];
  if (!Object.hasOwn(commands, cmd) || !def)
    throw problem("未知命令 " + cmd + "，请查看 ronde --help");
  if (rest.length < def.args || rest.length > (def.max ?? def.args))
    throw problem(
      "ronde " +
        cmd +
        " 需要 " +
        (def.max === Infinity ? "至少 " : "") +
        def.args +
        (def.max !== undefined && Number.isFinite(def.max) ? " 到 " + def.max : "") +
        " 个参数，请查看 ronde --help",
    );
  for (const key of Object.keys(values)) {
    if (!["cwd", "config", "json"].includes(key) && !def.flags?.includes(key))
      throw problem("ronde " + cmd + " 不支持 --" + key);
  }
  if (values.once && values.watch) throw problem("请选择 --once 或 --watch");
  if (values.issue !== undefined) {
    positive(values.issue);
    if (values.watch) throw problem("--issue 仅用于单次派发");
    if (values.new && values.revision !== undefined)
      throw problem("首次领取不能指定已有任务的修订号");
  } else if (
    values.new ||
    values.mcp !== undefined ||
    (["run", "sync"].includes(cmd) &&
      (values.revision !== undefined || executionFlags.some((k) => Object.hasOwn(values, k))))
  )
    throw problem("请用 --issue 指定一个任务");
  if (values.registry !== undefined && !values.registry.trim()) throw problem("请指定注册表文件");
  if (cmd === "daemon" && !["status", "stop"].includes(rest[0]!))
    throw problem("请使用 daemon status 或 daemon stop");
  if (cmd === "repos") {
    const [operation, name] = rest;
    if (
      (operation === "list" && rest.length === 1) ||
      ((operation === "add" || operation === "remove") && name)
    ) {
      if (operation !== "add" && (values.cwd !== undefined || values.config !== undefined))
        throw problem("只有 repos add 可以指定仓库目录和配置");
      return { command: cmd, id: 0, value: operation, inputs: rest.slice(1), values };
    }
    throw problem("请使用 repos list、repos add ID 或 repos remove ID");
  }
  if (values.registry !== undefined) values.global = true;
  if (
    values.discover !== undefined &&
    (!values.global || !values.manage || !values.discover.trim())
  )
    throw problem("--discover 需要指定可信父目录并使用 ui --global --manage");
  if (values.global && values.issue !== undefined)
    throw problem("全局模式不能指定单个 Issue 或 MCP，请先用 -C 选择仓库");
  if (values.global && (values.compare || values.cwd !== undefined || values.config !== undefined))
    throw problem("全局模式不能指定单个仓库或界面对比");
  if (values.example && values.registry !== undefined) throw problem("离线示例不能连接真实注册表");
  if (
    values["max-workers"] !== undefined &&
    (!values.global || positive(values["max-workers"]) > 100)
  )
    throw problem("--max-workers 仅用于全局模式，范围为 1 到 100");
  if ([values.live, values.manage, values.example, values.compare].filter(Boolean).length > 1)
    throw problem("请选择一种网页模式 --live、--manage、--example 或 --compare");
  if (
    (values.compare || values.example) &&
    (values.cwd !== undefined || values.config !== undefined)
  )
    throw problem("示例和界面对比不使用指定的仓库或配置");
  if (values.minutes !== undefined && values["add-minutes"] !== undefined)
    throw problem("请选择 --minutes 或 --add-minutes");
  if (cmd === "reject" && !values.reason?.trim())
    throw problem("请用 --reason 说明需要保留的验证要求");
  if (values.question !== undefined) positive(values.question);
  if (values.version !== undefined) positive(values.version);
  if (values.revision !== undefined) positive(values.revision);
  if (
    values.coordinator !== undefined &&
    !["observe", "pilot", "adaptive"].includes(values.coordinator)
  )
    throw problem("--coordinator 请选择 observe、pilot 或 adaptive");
  if (values.acknowledge !== undefined) {
    positive(values.acknowledge);
    if (rest.length) throw problem("请单独指定已核对的暂停事件编号");
  }
  const id = rest.length && cmd !== "daemon" ? positive(rest[0]!.replace(/^#/, "")) : 0;
  const value = cmd === "daemon" ? rest[0]! : (rest[1] ?? "");
  if (["choose", "depend"].includes(cmd)) positive(value);
  return { command: cmd, id, value, inputs: rest.slice(1), values };
}

export function executionOption(values: ReturnType<typeof args>["values"]) {
  const { stage, agent, model, clear, "driver-default": fallback } = values;
  if (!executionFlags.some((k) => Object.hasOwn(values, k))) return;
  if (
    (clear && (agent !== undefined || model !== undefined || fallback)) ||
    (model !== undefined && fallback)
  )
    throw problem("--clear 不能同时指定配置，--model 和 --driver-default 只能选一个");
  if (!clear && agent === undefined && model === undefined && !fallback)
    throw problem("请指定 --agent、--model、--driver-default 或 --clear");
  try {
    return S.decodeUnknownSync(executionChange)(
      {
        ...(stage !== undefined ? { stage } : {}),
        value: clear
          ? null
          : {
              ...(agent !== undefined ? { driver: agent } : {}),
              ...(fallback || model !== undefined ? { model: fallback ? null : model } : {}),
            },
      },
      { onExcessProperty: "error" },
    );
  } catch {
    throw problem("请核对 Agent 阶段、执行器和模型标识");
  }
}
