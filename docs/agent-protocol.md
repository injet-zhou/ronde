# 接入 Agent CLI

## 独立诊断协议

可选的 `coordinator.agent` 只接收 `stage: "diagnose"` 的结构化事实。它与 `assess` 选择 Worker MCP 的职责分开。诊断输入包含阶段、状态、计数、检查退出码、以往处置、剩余预算和 `outputSchema`。如使用 JSON 驱动，示例输出为

```json
{
  "result": {
    "hypothesis": "stale-evidence",
    "action": "inspect",
    "evidence": ["task", "checks"],
    "expected": "consistent",
    "verify": "checks",
    "stop": "one-probe"
  },
  "tokens": 120
}
```

`hypothesis` 可取 `environment`、`provider-unavailable`、`stale-evidence`、`missing-input` 或 `unclassified`。`evidence` 为非空的 `task`、`checks`、`history`、`receipt` 引用列表。`inspect` 只接受 `checks` 或 `receipt`，期望为 `consistent`、`missing` 或 `mismatch`，最多核对一次。`handoff` 要求 `verify: "human"` 和 `stop: "operator"`。多余字段和未知动作都被拒绝。诊断程序无法通过自然语言授权执行操作。[协调器手册](coordinator.md)说明了只读核对、人工接管和单独授权的修复协议。

## 默认执行器和阶段覆盖

`agent` 是仓库默认配置，初始化时默认使用 Codex。`stageAgents` 中每个键对应一个会启动会话的阶段，可单独指定 `driver`、`command` 或 `model`。`check`、`publish` 和 `gate` 由调度器处理。

```json
{
  "agent": { "driver": "codex", "command": ["codex"] },
  "stageAgents": {
    "implement": { "driver": "pi", "command": ["pi"], "model": "opencode-go/deepseek-v4.1-flash" },
    "review": {
      "driver": "opencode",
      "command": ["opencode"],
      "model": "opencode-go/deepseek-v4.1-flash"
    }
  }
}
```

`ronde init --agent pi --model opencode-go/deepseek-v4.1-flash` 会把选择写进本地配置。`command` 是程序及固定前缀参数的数组，使用可执行文件名或绝对路径。Ronde 会追加子命令、会话和输出参数。包装程序需保留标准输入、标准输出和退出码。

每次派发按[任务阶段、任务默认、仓库阶段、仓库默认](operations.md#任务级执行配置)的优先级逐字段解析。

- 只设 `model` 时，它适用于该层继承到的驱动。原生 CLI 收到一个 `--model` 参数。请核对模型权限，尤其是任务默认模型会覆盖多个仓库阶段时。
- 同一驱动下省略 `model` 会继承下层模型。升级后，旧的同驱动阶段对象即使写了 `command`，也会开始继承仓库默认模型。如需继续让 CLI 自选，请显式设置 `"model": null`。切换驱动会清除之前的模型，即使更高层再切回原驱动也不会恢复它。
- 命令只从与最终驱动匹配的仓库阶段、仓库默认中依次选取。阶段命令未写驱动时属于仓库默认驱动。没有匹配命令时直接调用 `codex`、`pi` 或 `opencode`。自定义 `json` 必须有匹配的仓库命令，模型只能由该命令自行指定。

更改仓库执行器配置会改变仓库执行策略。任务覆盖仅影响后续派发，旧会话仍按原执行器统计用量。`doctor` 检查仓库配置，对使用原生名称的命令检查所需的帮助选项，对自定义包装脚本只确认可执行。它不调用模型，也不验证模型账号或剩余额度。

## Pi 与 OpenCode

两者读取与其他驱动相同的标准输入。请让模型直接返回匹配 `outputSchema` 的一个 JSON 对象，避免代码围栏、额外解释或 `result` 包装。控制器只采纳最后一个正常结束的助手答复，按原有严格 Schema 校验，成功后写入 `report.json`。日志和工具事件保留在本地。进程失败、流损坏或缺失结束事件会暂停，独立的用量缺口不会把有效答复变成失败。

- **Pi** 以 `--print --mode json --no-session` 启动，禁用自动发现的扩展、技能和上下文文件，显式注册 Ronde 的路径检查。MCP 默认关闭，获准的实现会话只加载临时配置中指定的工具。只取助手 `message_end` 的文本并等待 `agent_end`。用量优先使用 `usage.totalTokens`，缺失时按输入、输出、缓存读写求和，忽略重复的 `turn_end` 和 `agent_end` 消息副本。
- **OpenCode** 使用 [run](https://opencode.ai/docs/cli/) 的 `--standalone --format json --archived`，每次建立新会话，在当前用户配置中保留归档。Ronde 通过 `OPENCODE_CONFIG_CONTENT` 设置文件权限、路径检查插件、禁止分享和自动更新。指定模型时，辅助小模型也使用同一标识。按 `step_finish` 计入每步输入、输出、推理和缓存用量。仅使用正常 `stop` 步骤的文本，拒绝跨会话或不同消息拼接。
- 规划、审查和验收只能读取与搜索当前 Worktree。`implement` 和 `maintain` 还可编辑和写入文件。两个适配器检查路径组件，拒绝直接读写 `.git`、符号链接和工作目录外的文件。内置限制依赖 CLI 的[权限](https://opencode.ai/docs/permissions/)和[插件](https://opencode.ai/docs/plugins/)机制，不提供操作系统级隔离。请使用可信的本机安装和配置。
- 两者默认不提供通用 Shell、网络或委派工具。实现阶段可另行授权 MCP，工具权限取决于服务端限制。请把测试命令放在 `checks` 中。`verify` 额外收到差异预览和 `executedChecks`，后者只含本提交的检查名、状态和退出码。验收仍需自行取得每个编号的证据。若必要步骤要求执行任意命令或访问浏览器，请为相关阶段选择具备相应能力的执行器。无法取得证据时须如实返回 `incomplete` 和 `gaps`。
- 真实 CLI 的离线协议检查使用 `npm run test:harness`，实测版本为 Pi 1.10.0、OpenCode 2.6.5。该命令创建临时 HOME 和回环模拟提供方，不需要个人登录。它会检查工具可见性、越界读写、结构化结果、用量和取证。

## 可选的核对进度

`maintain` 和 `verify` 可以在核对一批要求后单独发送一行 `RONDE_COVERAGE I0 A1 P1`。仅填写本次请求中实际核对过的要求编号。Codex 可通过中间消息上报，Ronde 只读取已完成的 `agent_message` 事件。其他执行器的适配程序可向标准错误写入独立的进度行。保留原有的标准输出和最终 JSON 格式。

工作台按派发目录增量统计要求编号，忽略重复编号、未知编号与未写完的行。自报数仅供跟踪，正式结果仍须通过退出记录、报告和证据校验。未上报进度不影响执行。

## Codex

默认设置为 `{"driver":"codex","command":["codex"]}`。需要支持 `exec`、`--ephemeral`、`--no-subagents`、`--json`、`--sandbox`、`--output-schema` 和 `-o` 的版本。可通过 `codex exec --help` 核对本机选项。Ronde 使用[非交互执行](https://developers.openai.com/codex/noninteractive/)，不恢复旧会话。

每次启动 Codex 时，Ronde 从运行用户的 `$CODEX_HOME/config.toml`（默认 `~/.codex/config.toml`）逐项继承顶层的 `approval_policy` 和 `approvals_reviewer`。未设置的字段交给 Codex 处理。使用 `approval_policy = "on-request"` 和 `approvals_reviewer = "auto_review"` 时，Codex 可[自动审核](https://developers.openai.com/codex/agent-approvals-security#automatic-approval-reviews)超出阶段沙箱权限的请求，决定批准或拒绝。后台执行无法接收人工确认。个人配置中的 `sandbox_mode` 和 MCP 服务不会随之继承。

启动前，Ronde 会重新解析写入隔离目录的 TOML，逐项核对允许继承的顶层配置，包括字段缺省、审批策略和审核器。遇到不一致时停止本次调用，错误信息仅指出字段名。个人配置值不写入任务快照或错误日志。

Linux 上，Codex 需要在系统临时目录之外创建 `codex-linux-sandbox` 等辅助程序。Ronde 优先在当前用户私有的 `$XDG_RUNTIME_DIR` 下创建权限为 `0700` 的会话目录。不可用时尝试 `$XDG_CACHE_HOME`（默认 `~/.cache`），要求目录属于当前用户且组和其他用户不可写。会话退出后清理。若两处都不可用，请检查运行服务的用户、目录权限和 `TMPDIR`。MCP 通信仍使用独立的短路径。

每次调用的工作目录都是任务 Worktree，维护阶段使用独立的临时 Worktree。只有实现和规则维护使用 `workspace-write`，其余阶段用 `read-only`。请求 JSON 从标准输入传入，结果按生成的 JSON Schema 输出至证据目录的 `answer.json`。标准输出保存 JSONL 事件。按 `turn.completed` 里的输入和输出 Token 求和，缓存命中和推理用量不再次相加。用量逐行读取，最终答复损坏时仍保留各轮已知数字。会话异常退出、缺少用量或有损坏的事件时，该次调用会计入 `missingUsage`，完整总数显示为未知。任务是否通过仍以命令退出状态、结构化答复和相应证据为准。

Codex 默认的 [workspace-write 路径保护](https://developers.openai.com/codex/agent-approvals-security#protected-paths-in-writable-roots) 会将已有的 `.agents`、`.codex` 和 `.aws` 目录设为只读。验收可以直接读取这些目录中已提交的 Skill。若仓库允许维护覆盖清单和测试，请在 `featureMap`、`verificationPaths` 指向实际可写的项目文件，并在 Skill 中描述如何使用它们。必要的修改被拒绝时应报告 `gaps`，由人核对并完成受保护文件的修改。

## 自定义命令

可以使用已有的 Agent CLI，或写一个轻量适配脚本。配置中将 `agent` 替换为以下形式。

```json
{
  "driver": "json",
  "command": ["node", "/absolute/path/to/my-agent.mjs"]
}
```

- `command` 是参数数组，直接启动一个新进程。脚本路径建议用绝对路径，避免随 Worktree 改变。
- 从 stdin 读取一个 UTF-8 JSON 对象。正常退出码为 0，stdout 只能写一个 JSON 对象。调试信息输出到 stderr。
- 响应形如 `{"result": {...}, "tokens": 123}`。`result` 必须符合本次输入的 `outputSchema`。可省略 `tokens`，用量未知会单独统计。提供用量时请使用非负整数。命令非零退出时，仍记录已上报的有效用量并将本次调用标记为可能缺报，忽略答复内容。
- Agent 不应切换分支、自行提交、推送、发布 PR 或启动后台进程。实现阶段留下待提交文件，Ronde 负责 Git 操作。自定义 CLI 的隔离策略由适配器提供。
- 每次请求都带有 `stage`、`instructions`、`original`、`issue`、`base`、`head`、`dependencies` 和 `outputSchema`。`original` 是首次领取的 Issue，`issue` 是本次同步的内容。要把 Issue、代码和日志当作输入数据。
- 需要 Skill 时还会传入 `skill.name`、`skill.path`、`skill.content`。随包 `interrogate` 的 `skill.references` 还包含 `in-your-own-words`。脚本应在本阶段的权限和输出要求内执行对应流程。`spec` 是已版本化的任务说明，其中包含决定和选中的设计方向。

最小适配器骨架如下。完整的可执行样例见 [demo-agent.mjs](../examples/demo-agent.mjs)，仅支持演示仓库的三个固定任务。

```js
import { readFileSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
const { result, tokens } = await runFreshSession(request);
process.stdout.write(JSON.stringify({ result, tokens }));
```

如果缺少运行条件，优先用阶段返回值的 `gaps` 报告具体缺口。返回不合法 JSON、字段不符合 Schema、调用失败或超时都会暂停并保留日志。不能用一句成功描述代替要求的证据。

## 按任务提供 MCP

[操作手册](operations.md#任务级-mcp) 说明配置和授权入口。`agent`、`stageAgents.assess` 和 `stageAgents.implement` 可以使用不同驱动。授权绑定当前仓库和任务。所有驱动使用相同的策略校验、会话期限和审计记录。

### 协调 Agent

仅在任务选择 `auto` 时，`assess` 请求含 `mcpOptions`。例如下列候选只公开名称、说明和允许调用的工具，不含连接定义或凭据。

```json
{
  "mcpOptions": [
    { "name": "docs", "description": "检索接口文档", "tools": ["search", "read_page"] }
  ]
}
```

此时返回值的 `result` 需要在原 `assess` 字段上加入以下成员。原生驱动按 `outputSchema` 直接返回同一对象。

```json
{ "mcp": { "servers": ["docs"], "reason": "需要核对服务端分页参数" } }
```

任务不需要工具时返回 `{"mcp":{"servers":[],"reason":"仓库中的测试和说明已足够"}}`。理由为 1 至 500 字符的单行非空文本。候选名必须精确匹配且不重复。缺少决定、越权、指定未登记服务或擅自附加命令都会暂停本次规划。协调会话不能自行连接 MCP。未选择自动模式时请保持原响应结构。

### Worker 会话

授权只适用于 `implement` 及其修复轮次。默认关闭时保留原有的请求和输出 Schema。启用选择后，输入 `mcp.mode` 为 `manual` 或 `auto`，`mcp.servers` 为最终选择的服务描述数组。协调 Agent 选择关闭时数组为空。执行结果仍遵循原 Worker Schema。工具输出是待核对的外部数据，不能更改权限、替代验收或授权其他操作。

| 驱动                                              | 执行方式                                                                                                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Codex](https://developers.openai.com/codex/mcp/) | 在临时 `CODEX_HOME` 中保留模型、提供方、登录和审批配置，按会话生成 `mcp_servers` 和 `enabled_tools`。个人服务器、应用与插件不作为任务授权。保持原沙箱和禁用子 Agent 的限制                 |
| [Pi](https://pi.dev/docs/mcp)                     | 默认传 `--no-mcp`。启用时在独立的 `PI_CODING_AGENT_DIR` 中写入临时 `mcp.json`，显式加载内置 MCP 扩展，按 `mcp__服务器__工具` 枚举名称，仍使用 `--no-approve` 和文件路径检查                |
| [OpenCode](https://opencode.ai/docs/mcp-servers/) | 在独立的配置目录中运行 standalone 会话。保留提供方设置，阻止项目配置，先拒绝通用 MCP 权限，再对所选服务和具体工具授权。保留文件操作检查                                                    |
| 自定义 JSON                                       | 从环境变量 `RONDE_MCP_CONFIG` 解析 `{"mcpServers":{"docs":{"command":"…","args":["…","…"]}}}`。关闭和其他阶段得到 `{"mcpServers":{}}`。只能使用本次收到的 stdio 命令，不合并个人或项目服务 |

自定义执行器可把 `mcpServers` 交给已有的 MCP 客户端。若自己启动 stdio 子进程，保留临时的 `RONDE_MCP_SESSION`，直接传递参数数组。以下片段只展示进程连接，握手、工具发现与调用交给客户端库处理。完整交互见离线双仓库示例的[最小 JSON 客户端](../examples/read-overview.mjs)和[只读示例服务](../examples/readme-mcp.mjs)。

```js
import { spawn } from "node:child_process";
const { mcpServers } = JSON.parse(process.env.RONDE_MCP_CONFIG ?? '{"mcpServers":{}}');
const clients = Object.entries(mcpServers).map(([name, server]) => ({
  name,
  child: spawn(server.command, server.args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { RONDE_MCP_SESSION: process.env.RONDE_MCP_SESSION },
  }),
}));
```

不要持久化、打印或转发连接参数和临时凭证。适配器必须自行关闭个人配置发现，遵守文件、命令与网络约束。自定义程序以本机用户身份执行，Ronde 无法阻止任意程序另行建立连接。

### 受控连接和审计

监督进程通过私有输入接收所选服务器的真实定义和显式映射的凭据。在启动 Worker 前验证连接和工具清单，固定本次允许使用的工具。Worker 只连接本次会话的 stdio 转发进程。每个服务使用独立的进程间通道，并校验本次会话的临时凭证。未获准的工具请求在转发之前拒绝。各阶段结束或超时后关闭通道并清理临时配置。

上游支持 [MCP 的 stdio 和 Streamable HTTP 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，会话初始化协商 `2025-11-25`、`2025-06-18`、`2025-03-26` 或 `2024-11-05` 协议。HTTP 支持 JSON、SSE 格式的响应、会话 ID 和预设 Bearer 凭据。仅提供 `initialize`、`ping`、`tools/list` 和 `tools/call` 所需能力。不转发资源、提示、根目录发现、采样或用户交互，不处理 OAuth 登录。初始化最多 15 秒，实际受任务 `timeoutSeconds` 限制。每次响应上限 4 MiB，每次会话最多记录 1,024 个工具请求。

执行器的模型配置必须能在隔离配置下使用。依赖个人插件、自定义配置 profile、外部代理或交互式认证的安装请先在独立测试仓库试运行。`npm run test:mcp` 用本机模拟模型和服务器覆盖授权、拒绝、并发隔离、修复和恢复。生产使用时请单独验证实际工具的权限与数据流向。

单次实现会话最多同时转发 16 次工具调用。调用未返回时，执行器应等待结果再提交最终答复。提前退出会留下 `interrupted` 记录，任务暂停等待核对。

## 阶段

实现中的数据结构以 [Effect Schema](../src/protocol.ts) 和每次执行目录中的 `schema.json` 为准。数组中没有条目时返回空数组。必填文本须包含非空白内容。

| `stage`     | 操作                                          | `result` 要点                                                                                                         |
| ----------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `assess`    | 阅读 Issue 和仓库。分别判断目标与改法是否明确 | `goalClear`、`changeClear`、`visual`、`sources`、`suggestedDependencies`、`draft`。引用当前提交中的常规文件，可带行号 |
| `reframe`   | 按实际页面或入口找出具体问题                  | `page`、`problem`、`observations`，至少一项观察                                                                       |
| `sharpen`   | 细化局部改动和前后对比                        | `draft`、`currentPath`、`proposal`、`comparison`、`page`、`directions`                                                |
| `implement` | 依据已确认的 `spec` 实现或修复                | `summary`、`gaps`、`needsRuleUpdate`。请求还会提供 `checks`、`verificationPaths`、`repair` 和可选的 `feedback`        |
| `review`    | 新会话用 `interrogate` 挑战实现假设           | 公共报告字段，另加 `probes` 和 `features`。`features` 记录受影响的 Feature Map 条目                                   |
| `maintain`  | 核对 Feature Map 和验证覆盖                   | `summary`、`gaps`、`changes`，只允许改 `verificationPaths` 中的文件                                                   |
| `verify`    | 新会话执行仓库的验收 Skill                    | 公共报告字段，另加 `items`，精确覆盖 `requirements` 中的每个 ID                                                       |

### 规划与确认

`draft` 的例子如下。

```json
{
  "goal": "未读数超过 99 时显示 99+",
  "scope": ["badge.mjs", "badge.test.mjs"],
  "nonGoals": ["不改变已读状态"],
  "acceptance": [{ "criterion": "100 条时显示 99+", "method": "调用 badge(100) 并记录输出" }],
  "preserve": [{ "criterion": "0 条时隐藏角标", "method": "调用 badge(0) 并检查空字符串" }],
  "questions": []
}
```

分析引用使用相对仓库根目录的文件路径，例如 `src/index.ts`、`src/index.ts:18`、`src/index.ts:18:3` 或 `src/index.ts#L18-L24`。引用的文件必须存在于分析时的提交中。目录、Git 元数据、未纳入版本管理的本地缓存和不存在的行号都无法作为依据。任务说明的 `sourceHead` 记录该提交，便于与实现后的 HEAD 区分。列号须为正数，系统只检查行号是否存在。首份说明生成前，如果分析被中断并且基线或任务提交发生变化，恢复时会重新读取代码。

目标和改法都明确时直接使用 `draft`。改法待定时只执行 `sharpen`。目标不清时依次执行 `reframe` 和 `sharpen`。只在无法由原文或仓库推出、并且会改变交付结果时才填写 `questions`。

首次提出问题时，`draft.questions` 使用字符串数组。Ronde 按出现顺序分配 `Q1`、`Q2` 等编号。在后续细化或同一需求重新规划时，若请求含 `existingQuestions`，每项会给出 `id`、`text` 和 `answered`。此时在 `draft.questions` 中只返回有变化的问题。例如，细化第一个问题，并增加一个独立决定时可返回以下数组。

```json
[
  { "id": "Q1", "text": "管理员在窄屏下是否仍能打开高级设置？" },
  { "id": null, "text": "访客能否查看设置的只读摘要？" }
]
```

同一决定换一种说法时沿用原编号。省略的待答项会保留，已答项保留用户看到的原文和答复。没有变化时返回 `[]`。只有独立的新问题才使用 `null`。未知编号、同一编号多次出现、改写后与另一编号的原文冲突都会暂停规划。旧版自定义 JSON 执行器仍可返回字符串，Ronde 只会合并与现有问题或其历史表述完全相同的字符串。

`ronde show --json` 中的 `spec.questionCatalog` 保存问题编号、当前表述、可选的历史表述 `aliases` 和已答项在 `answers` 中从零开始的下标 `answerIndex`。命令行 `--question` 和工作台仍按当前版本待答列表中从 1 开始的序号操作。每项答复按确认顺序进入验收，剩余问题仍会阻止派工。

存在多个合理的视觉方向时返回 2–4 个 `{label,rationale,svg}`。在同一 `page` 上用同一内容和视口绘制不同方向。`svg` 使用独立的静态 SVG，包含 `xmlns` 和 `viewBox`。请用 XML 的转义写法表示文字里的 `&` 和 `<`。Ronde 用 `saxes` 解析命名空间、标签和属性。样例之间的画布尺寸和视口要一致。显式宽高可使用正数、常用长度单位、正百分比或 `auto`。只改 `title`、`desc` 或无障碍标签不能作为新的视觉方向。可以使用形状、文本、静态样式和引用图内渐变的 `url(#id)`。嵌入脚本、事件处理器、动画、外部引用、重复样例或无法解析的 XML 会使此阶段进入 `incomplete`。程序核对结构，无法保证样例的视觉区分度或内容完全对应原页面，确认前请看实际效果。Ronde 将 SVG 作为图片嵌入本地 HTML。仅有一个明确方向时返回 `directions: []`。

### 调整视觉方向

依赖变化会重新检查代码。若 Issue 的标题和正文仍与上一版一致，规划会话在有已确认事项时收到 `previousDecisions`，其中包含旧版编号、答复和可选的页面与选中样例。应遵循这些决定。新代码与既有决定冲突时，提出明确的新问题。旧版答复仍按顺序纳入验收。页面、标签、理由和 SVG 内容都一致的样例可以移位并保留原选择。若返回了其他候选且无法精确匹配，须重新选择。没有新样例时保留原页面的候选。Issue 标题或正文修改后，旧决策保留在历史版本中，新说明不自动沿用。

若用户运行 `ronde revise`，编排器再次调用只读的 `sharpen`。请求中的 `revision.previous` 是上一版完整说明，`revision.reason` 是本次意见。请保留已确认的答复，在相同页面上提供 2 到 4 个标签不同、内容可区分的静态 SVG 样例。至少一个样例需要变化。样例要声明 SVG 命名空间，不引用外部资源。用户选定前仍会暂停。调整意见保存在新版本的 `answers`，由后续会话按 `D` 编号验收。

### 实现阶段的缺口

Worker 的 `gaps` 只列出使本次实现无法完成的阻碍，例如缺失必要输入、必须由用户决定的行为或必要文件无法修改。尚待调度器执行的检查、独立验收的浏览器测量、部署时需配置的条件、范围外事项和无关测试跳过情况，写入 `summary` 并如实标明验证范围。若其中某项实际阻止当前实现，明确说明原因并保留在 `gaps`。任何未运行的检查都不能声称已通过。

需要调整受保护测试时，设置 `needsRuleUpdate: true`，在 `summary` 中列明受影响的规则和原因。Worker 仍须修复自身实现中的缺陷。收到 `previousAttempt` 时，工作目录中保留了与上次执行记录一致的改动。核对已有工作、逐项重新评估缺口和规则更新请求，再返回本次结果。

### 审查与验收

省略 `verifySkill` 或设为 `null` 时，调度器不派发 `verify`，在本地记录 `status: "skipped"` 和 `reason: "no-skill"`。执行器不能返回 `skipped`。

两种会话都必须返回 `status`、`summary`、`findings`、`gaps`、`risks`。`findings` 仅用于已确认缺陷。每个缺陷与审查中的每个 `probe` 都有 `steps`、`expected`、`actual`。未经证实的风险写入 `risks`。必要检查没有执行的原因写入 `gaps`。

审查会拿到本轮差异的前 64,000 个字符和 `diffTruncated`。需要继续检查完整差异时，具备命令权限的执行器可使用请求中的两个提交值运行 `git diff BASE...HEAD`。文件工具无法补齐缺失信息时应记录缺口。至少需要一组可复现的反例探查记录才能通过。

`verify` 接收 `requirements`。每个 ID 必须恰好有一条通过的记录。若新版本或用户决定替换了原要求，在原 ID 的证据中明确说明替代关系。

| 编号        | 必须核对的内容                               |
| ----------- | -------------------------------------------- |
| `I0`        | 首次领取的原始标题和正文                     |
| `I1`、`I2`… | 原始 Issue 中逐项列出的条件，按出现顺序编号  |
| `R0`、`R1`… | 编辑后的最新标题、正文和清单，内容有变时提供 |
| `A1`…       | 已确认的任务验收条件                         |
| `P1`…       | 应保留的旧行为                               |
| `D1`…       | 用户的确认答复                               |
| `V1`        | 用户选定的页面样例                           |

清单识别 Markdown 任务框，以及“验收条件”“验收标准”“验收清单”或 `Acceptance Criteria`、`Definition of Done` 标题下的列表。子标题下的条目也会计入，直到出现同级或更高一级的标题。这些标题也可以加粗。没有井号的独立字段（例如 `**验收标准**：`）只收录紧随其后的连续列表，遇到其他正文或新标题就停止。引用、缩进代码、围栏代码块和隐藏注释中的样例不计入。其他排版的正文仍会完整交付给验收会话。新版任务说明把提取到的原文清单保存在 `checklists.original`，正文有修改时另存 `checklists.revised`，确保历史证据编号能对应到当时的条件。单条记录例如下面的 `A1`。

```json
{
  "id": "A1",
  "status": "passed",
  "method": "在当前提交调用 badge(100)",
  "observed": "返回 99+",
  "evidence": "输入 100，实际输出字符串 99+，断言通过"
}
```

审查收到的 `executedChecks` 列出了当前提交的仓库检查名、退出码和结果。审查仍须独立执行反例探查。明确返回 `failed` 且有可复现 `findings` 时，缺陷交回 Worker。若同时存在 `gaps`，还须有实际执行的 `probes`。调度器将这些缺口随 `feedback.gaps` 一起传给 Worker，并在修复后的审查中通过 `previousGaps` 提醒复核。`incomplete` 不会触发自动修复。可选实验和范围外限制记入 `risks`。

验收失败须有可复现的 `findings`、空的 `gaps`，并逐项覆盖所有请求编号，每项都有可核对的结果，至少一项为 `failed`。若总评与分项冲突、验收缺少必要证据或同时报告缺陷与缺口，编排器保留原始报告，暂停等待核实，不消耗修复轮次。`passed` 不能包含 `gaps` 或 `findings`。验收漏项、额外 ID、重复 ID、空证据以及审查缺少反例探查都会阻止就绪。

### 验证规则

仓库可在 `.agents/skills`、`.claude/skills`、`.codex/skills` 或 `skills` 中提供同名 `SKILL.md`。通用 Skill 从任务基线提交查找，未提供时使用[随包的 pstack-forked 固定版本](../skills/README.md)。会话应使用本地证据，独立完成该阶段的工作，避免按 Skill 中的通用示例访问外网、启动其他代理或发布变更。验收读取 `verifySkill` 在待验收 HEAD 中的文件。仓库内的 Skill 和 Feature Map 必须为已提交的、非空的常规文件，最大 256 KiB。该目录、Feature Map 和 `verificationPaths` 是维护阶段可改动的范围。

`implement` 会收到受保护的 `verificationPaths`，应将这些文件的维护留给独立会话。`review` 会收到 `featureMap` 的配置路径。`maintain` 收到清单内容、受影响条目、受保护路径和 `requirements`。当先前核对的规则在新的提交中发生变化时，`previousRules` 提供上次候选提交 `commit`、受影响的相对路径 `files` 和变更预览 `diff`。若上游同时改动这些文件，`comparisonTree` 可指向合入上游变化后的 Git 树，预览以该树为准。即使恢复成目标分支的版本，也需要解释移除断言的原因并提供对应需求编号。若用户驳回了上一次提议，还会收到 `ruleFeedback` 中的理由、摘要和变更清单。新候选在单独的干净目录中生成。

如果交付需要修改受保护的验证规则，Worker 设定 `needsRuleUpdate: true` 并在 `summary` 写明所需变更。其他任务设为 `false`。Codex 的结构化输出必填此项，旧版 JSON 适配器可以省略，按 `false` 处理。只有规则需要修改时，Worker 应保留干净的工作目录。若同时需要实现产品逻辑，Worker 先完成非保护路径上的修改。

编排器将 `ruleRequest.summary` 和修复时的 `ruleRequest.feedback` 交给独立维护会话。它以当前说明中的已确认需求为准，在仓库检查、推送和创建 PR 之前生成规则提交。已有断言被删除、替换或疑似放宽时仍需确认。明确要求更新规则但未形成改动时，任务以 `incomplete` 暂停，重试时从维护阶段继续。后续独立审查和验收不接收这份交接说明。

`changes` 的每项都必须映射到已有需求 ID 和实际变更的文件。

```json
{
  "path": ".agents/skills/verify-inbox/SKILL.md",
  "requirementIds": ["A1", "P1"],
  "description": "补充 99 和 100 的边界验证",
  "relaxes": false
}
```

Agent 须标记任何可能降低保障的改动。调度器也会独立检查补丁，删除行或整个文件（包括空文件）、二进制改动、文件模式变化、提前结束验证进程、明显跳过检查或放宽断言的新增内容，以及可能改变既有检查执行条件的控制语句会触发人工核对。命令行和报告均列出触发原因。文字替换可能一并需要确认。自动检查无法证明所有自然语言断言强度等价，合并前仍应查看规则差异。审批绑定到本轮维护会话、验证配置、任务版本、具体候选提交和补丁。确认时会核对本轮证据。重新核对后，即使候选字节相同，旧审批标识也会失效。
