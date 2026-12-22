---
name: verify-ronde
description: Independently verify changes to the Ronde CLI against the original issue, user decisions, preserved behavior and exact candidate revision.
---

# 验收 Ronde

在本次任务的 Worktree 中独立验收。只读取仓库并执行与改动相关的只读核对。不要使用个人身份、真实 GitHub 或 GitLab 仓库、在线模型、外部网络或其他任务的工作目录。不要修改源码、重建产物、提交、推送或合并。检查依赖或产物缺失时，说明缺口。

1. 读原始 Issue、当前修订、任务说明和每个验收编号。对照 `docs/FEATURE_MAP.md` 定位受影响行为。核对当前 Git HEAD 与请求中的 HEAD，使用基线到 HEAD 的实际差异定位实现。
2. 从用户入口复现。CLI 输出改动应分别运行文本与 `--json` 形式，核对退出码和实际内容。可使用 `node dist/cli.js --help`、`node dist/cli.js --help --json` 和 `node dist/cli.js --version`，同时核对 `package.json` 与相关源码。
3. 对调度、发布和恢复改动，检查临时仓库用例的前置状态、真实 CLI 操作及结束断言。只有在当前权限允许使用隔离临时目录时才运行相关离线用例。不得对用户仓库调用 `run`、`sync` 或变更 PR 或 MR 的命令。无法执行必要操作时返回 `incomplete`。
   - 涉及 GitLab 时，用 `npm run test:gitlab` 的本机 API 核对项目路径、草稿撤回、人工合并与解锁。涉及执行器时，用 `npm run test:harness` 的临时配置和模拟提供方核对 Pi、OpenCode 的会话隔离和读写边界。只在本机 CLI 及回环访问可用时运行，缺少条件要记录缺口。
   - 涉及全局工作台时，用 `npm run test:global -- --all` 检查仓库切换、同号任务隔离、登记变化和调度上限。涉及 Worker MCP 时，用 `npm run test:mcp` 的临时配置、回环服务与模拟模型检查默认关闭、授权范围、调用记录和中断恢复。不要向临时服务注入个人凭据。
   - 涉及单项授权、协调和自我修复时，核对 `test/coordinator.test.ts` 中的并发重启、停止、回执失配与审计。隔离环境可用时，运行 `npm run test:coordinator-ui -- --all` 和 `npm run test:guardian`，核对监护的独立授权、一次尝试、红绿回归、复核及回退。保持在线模型演练关闭。
4. 对界面改动，在可用的离线浏览器中核对选定样例、窄屏、键盘操作和证据内容。缺少浏览器或可复现页面时记录缺口。只读环境无法完成的检查不能视为通过。
5. 逐项填写请求列出的全部编号。每项写明实际方法、观察结果和能复核的输出。保留项需要独立证据。区分已证实缺陷和未证实风险，避免用其他会话的结论代替观察。已证实的缺陷应给出复现步骤、预期和实际值。若修订取代旧要求，在原要求的对应项说明依据。
