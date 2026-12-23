# Ronde 编排器第一性原理重构任务（v2）

你是本仓库（`ronde`）的首席架构重构工程师。请**彻底抛开历史包袱和向后兼容约束**，从第一性原理出发重构编排器核心架构。

## 核心目标函数

一切架构取舍服务于唯一目标：

> **最大化交付正确性（低回归），最小化人类注意力打断成本，最小化端到端延迟与 Token 消耗。**

## 不可妥协的基线不变量（必须保留）

1. **永远不自动合并**：Ronde 只交付草稿/就绪 PR/MR 与可核验的证据，最终合并权严格归属人类。
2. **Worktree 隔离**：每个任务使用独立分支与 Git Worktree，绝不污染主工作区。
3. **多平台与多执行器解耦**：继续支持 GitHub / GitLab / Local Forge，以及 Codex / Pi / OpenCode / 自定义 JSON 驱动；保留按任务最小权限授予 MCP 的安全模型。
4. **不轻信口头宣称**：任何「通过」结论必须绑定具体 `(base, head, version)` 与可核对的检查/执行产物，不得凭 LLM 自由文本放行。

## 明确允许打破的历史包袱（不要保留兼容垫片）

- 直接将 SQLite `PRAGMA user_version` 升级到 `2`，无需兼容旧版数据库迁移或旧版 `exit.json` / `job.json` 格式。
- 删除所有历史兼容补丁标志（如 `oldFormat`、`pending.stageGuidance`、`pending.questionIds`、`pending.coverageHint`、`retryReview` 等）。
- 允许调整 CLI / Config Schema（同步更新 `src/config.ts`、`docs/`、`examples/` 与全部测试）。

---

## 分阶段执行计划（每阶段结束必须保证 `npm run check` 全绿）

请严格按以下 7 个阶段顺序推进。每个阶段完成后先运行 `npm run check`（`typecheck && build && test`）验证通过，再进入下一阶段，禁止一次性大爆炸式重写导致长期不可编译。

---

### Phase 1：减负与清障（砍掉低 ROI 复杂度与字节级重放包袱）

1. **移除独立自愈系统 `guardian`**：
   - 删除 `src/guardian.ts`、`src/guardian-opencode.ts`、`examples/ronde.guardian.config.json`、`test/integration/guardian.ts`、`test/integration/guardian-model.ts`。
   - 从 `package.json` 移除 `ronde-guardian` bin、`build` 脚本里的 guardian chmod、以及 `test:guardian` 脚本。
   - 移除 `src/config.ts`、`src/engine.ts`、`src/jobs.ts`、`src/coordination-store.ts`、`src/coordinator-center.ts` 中与 `improvement` / `improvements` 表 / `guardian` 相关的全部代码。
   - **保留其中 Linux `bwrap` 隔离命令的构造经验**，留待 Phase 4 下沉给主业务 Worker 使用。

2. **移除被阉割的空壳 LLM 诊断器**：
   - 删除 `src/coordinator-agent.ts` 及其仅做「枚举决定是否跑 1ms 本地哈希校验再转人工」的无效 LLM 调用链路。
   - 将证据完整性核对直接改为确定性本地检查；保留 `src/coordination.ts` 中真正有价值的确定性退避重试（`read`）、定向复测（`retest`）与硬预算控制（`maxSeconds` / `maxTokens` / `maxRepairs`）。

3. **简化任务恢复校验，移除过度防篡改逻辑**：
   - 删除 `coordination` 表逐行重算 `hash` 的逻辑（SQLite 本身已有事务一致性，与本机进程同信任边界）。
   - 在 `src/jobs.ts` 与 `src/agent.ts` 中，移除 `job.json` / `input` / `schema.json` 的逐字节相等重放检查及所有历史兼容标记，改为基于核心语义幂等键 `runKey = hash(repo, issue, stage, version, base, head, repair, driver, model)` + 原子写入 `exit.json` 来识别与恢复中断任务。

---

### Phase 2：显式代数状态机 + 冷热分离 SQLite（Schema v2）

1. **重构 `src/model.ts` 的上帝对象 `Task`**：
   - 将当前 ~40 个隐式耦合的可选字段拆分为：
     - **不可变/核心标识字段**：`repo`, `issueNumber`, `branch`, `worktree`, `originalIssue`, `currentIssue`, `revision`, `createdAt`, `updatedAt`。
     - **显式代数状态（Discriminated Union）**：`TaskState`，例如：
       - `Planning`（`substage: "assess" | "reframe" | "sharpen"`，`assessment?`, `reframed?`）
       - `WaitingDecision`（`specVersion`, `pendingQuestions`, `pendingDesign?`）
       - `WaitingDependency`（`blockers`, `resumeState`）
       - `Implementing`（`specVersion`, `base`, `head`, `repair`, `attempts`）
       - `Verifying`（`specVersion`, `base`, `head`, `checks`, `review`, `verify`, `ci`, `pull`）
       - `Ready`（`specVersion`, `base`, `head`, `pull`, `evidenceIds`）
       - `Blocked`（`reason`, `kind: "incomplete" | "manual" | "paused" | "policy-drift"`, `resumeState`）
       - `Done`（`mergedAt`, `pull`, `mergeWarning?`）
   - 用 TypeScript 类型系统保证非法字段组合无法表达（例如 `proposal` / `pendingCreate` / `hold` 不再作为顶层游离字段四处散落）。

2. **显式事件驱动的状态迁移**：
   - 引入纯函数式转换器 `transition(state, event, policy) -> { nextState, domainEvents, sideEffects }`，彻底替代 `src/reconcile.ts` 里手写十几个 `delete t.xxx` 的脆弱写法，以及 `src/coordination-store.ts` 里 `capture()` 通过反推快照猜测发生了什么的隐式逻辑。

3. **SQLite Schema v2 冷热分离（`src/store.ts`）**：
   - `tasks` 表改为规范化热字段列：`repo`, `number`, `revision`, `state_kind`, `intent_mode`, `version`, `base`, `head`, `updated_at`, `state_json`（仅存紧凑调度状态）。
   - 将大体积冷数据拆分到独立表或内容寻址本地文件：`task_specs`（版本化规格与 SVG）、`task_runs`（历次 Agent/Check 执行元数据与日志引用）、`task_artifacts`（审查/验收报告摘要）。
   - 消灭查询中所有三表 `json_extract` Join 和每次修订序列化数 MB JSON 文档的开销。

---

### Phase 3：单本地 Daemon 控制面（取代多进程抢锁架构）

1. **引入轻量单写入 Daemon（`src/daemon.ts`）**：
   - 为单仓库与全局模式提供本地 Unix Domain Socket 控制面（单写入者文件锁，CLI 命令与 Web UI 均作为薄客户端通过 Socket 通信；若未启动 Daemon，单次命令可直接内嵌运行或按需拉起）。
   - 让 `WorkerPool` 成为真正的跨 CLI / Web UI 全局并发仲裁器，彻底解决当前多进程各自维护独立上限的问题。

2. **消除轮询空等与多进程竞争补丁**：
   - 用进程内事件总线替代 `src/engine.ts` 的 `Effect.sleep(500)` 忙等、`src/hub.ts` 的 `fs.watchFile(..., 1000)` 轮询、以及冗余的 `scheduler.json` 与 `scheduler_heartbeat` 双写。
   - 简化 `src/runner.ts`：保留子进程组隔离、超时强杀与崩溃后 `exit.json` 原子回执，移除不必要的 25ms `start-<pid>` 轮询握手（改用 IPC 通道握手）。

3. **收窄远端同步频率**：
   - 移除 `src/engine.ts` 每步循环、以及 `src/work.ts` 每条 `check` 之间高频调用 `fresh(p, t)` 触发全量 `forge.snapshot + git ls-remote` 的做法。
   - 远端状态刷新统一由 Sync Loop 负责，并在真正产生外部副作用前（`push`、`publish`、`gate` 晋升为 Ready）做定向轻量核对。

---

### Phase 4：执行层 OS 沙箱下沉 + 归还沙箱内紧闭环反馈

1. **构建统一的执行沙箱模块 `src/sandbox.ts`**：
   - 在 Linux 上默认使用 `/usr/bin/bwrap`（其他平台提供可配置的降级策略并在 `doctor` 中显式报告隔离级别）：
     - 独立网络命名空间（`checks` 与受控子命令默认无外网；需要联网访问模型 API 的 Agent CLI 进程在沙箱外或仅允许经受控代理/凭证边界通信，文件写入与命令执行严格限制在当前 Worktree 目录内）。
     - 仅挂载当前 `worktree` 可写，屏蔽宿主机 `$HOME`、SSH Key、Forge Token 与无关路径；`.git` 元数据目录对 Worker 只读或不可修改 refs/hooks。
     - 显式清理所有敏感环境变量（延续并强化 `src/harness.ts` 的环境过滤）。

2. **归还 Pi / OpenCode 的沙箱内测试与构建反馈**：
   - 在 OS 沙箱保护下，为 `implement` 阶段的 Pi / OpenCode 提供受限命令执行能力（允许运行项目构建、类型检查与定向单测命令，禁止 `git commit/push` 及越界写）。
   - 让编译错误和单测断言笔误在单次会话的秒级闭环内自我消化，避免浪费编排器级别的 `maxRepairs` 轮次和全量冷启动会话。

---

### Phase 5：消除 $O(N^2)$ 基线级联作废 + 并行验证管线 + 风险分层

1. **基线前进时的增量失效（打破 $O(N^2)$ 级联重审）**：
   - 当远端 `base` 前进时，不再无条件作废所有在途/就绪任务的 `review` 和 `verify`：
     - 先在临时对象目录执行 `git merge-tree <old_base> <head> <new_base>`（或三方试合并）。
     - 若存在合并冲突，或 `old_base..new_base` 改动的文件与当前分支改动文件/声明依赖模块存在交集 → 触发完整失效并重新走验证。
     - 若合并树干净且变更路径无语义交集 → **保留已通过的 LLM `review` / `verify` 结论**，仅在合并树上重跑确定性 `checks`（如全绿则仅更新基线绑定与证据，无需撤回草稿重烧 LLM Token）。
   - 在配置中提供 `strictBaseRevalidation?: boolean`（默认 `false`），允许高敏感仓库按需切回严格模式。

2. **同提交验证并行化**：
   - `checks` 通过后，针对同一不可变 `(base, head, version)`，将以下三个独立步骤改为**并行执行**（`Effect.all` with bounded concurrency）：
     1. `publish`（推送分支、创建/更新草稿 PR/MR 并触发远端 CI）；
     2. 只读 `review`（独立反例审查）；
     3. 只读 `verify`（若已配置 `verifySkill`）。
   - 任一发现已证实缺陷时通过 `AbortSignal` 尽早取消同轮冗余验证会话并进入修复，缩短失败与成功两条路径的端到端延迟。

3. **引入变更风险分层（Risk-Tiered Pipeline）**：
   - 在 `assess` 结束或 `implement` 提交后，根据确定性指标（改动文件数、diff 行数、是否触及受保护/核心路径、是否含视觉/多方案决策、是否有新增确定性测试）计算风险等级 `low | standard | high`（可在仓库配置中自定义阈值与策略）。
   - 对于明确、无视觉决策、改动极小的 `low` 风险任务，支持快速通道（例如精简规划步骤、允许合并审查或以确定性测试 + 轻量验收为主）；`standard` / `high` 走完整独立审查与逐项验收。

---

### Phase 6：确定性断言不变性证明 + 智能修复记忆 + 冲突感知排程

1. **用确定性行为检验替代高误报的 `rules.ts` 正则审批**：
   - 重构 `src/rules.ts` 与 `src/maintenance.ts`，废弃 `removed > 0` 和匹配 `if/for/try//*` 即强制人工审批的文本启发式。
   - 改为两项确定性自动检验：
     1. **旧断言不变性检验**：在临时只读 Worktree 中，将 `base` 提交里未经修改的测试/验证文件覆盖到 `HEAD` 实现上运行 `checks`。若全部通过，证明旧行为未被破坏，**自动放行无需打断人类**。
     2. **新断言反证检验（针对 Bugfix / 新增测试）**：将 `HEAD` 中新增/修改的测试文件覆盖到 `base` 实现上运行，验证其确实能复现失败（不通过说明测试未真正测到本次修复，直接反馈给 Worker 补强）。
   - 仅当「旧测试在 `HEAD` 实现上确实失败（意味着任务确实改变了既有契约或放宽了原有断言）」时，才生成结构化差异摘要并标记为需要人类审批；同时支持配置为「附带在 PR 就绪证据中供合并前一次确认」，而非在流水线中段强行卡死。

2. **升级修复闭环为带记忆的结构化迭代（Attempt Ledger）**：
   - 在 `src/work.ts` 中移除仅截取末尾 4096 字节的 `tail()`，改为提取**结构化错误摘要（头部首个错误 + 失败用例清单 + 尾部摘要，总预算上限可控）**。
   - 持久化每轮修复的 `AttemptRecord`（改动摘要、紧凑 `git diff --stat` + 关键 hunk、失败签名与错误摘录），在下一轮修复（尤其是 `focus` / `split` 策略）时显式注入给 Worker，彻底解决冷启动「失忆重复踩坑」。
   - 当检测到连续两轮同一失败签名无进展或两类失败交替震荡时，支持**自动从上一个干净基线（或上一次通过某部分检查的检查点）重置分支重试**，而不是在写歪的代码上继续堆补丁。

3. **冲突感知的任务调度**：
   - 将 `assess` 产出的 `spec.scope` 与 `src/integration-order.ts` 的 `git merge-tree` 探测接入 `WorkerPool` / 调度器：当待派发任务与当前运行中任务的预测修改文件集合高度重叠时，自动将其延后排程（优先派发无重叠任务），并在队列视图中明确展示「因文件冲突避让排队」，避免并行白烧 Token 后冲突返工。

---

### Phase 7：端到端验收、文档同步与量化对比

1. 更新 `docs/architecture.md`、`docs/FEATURE_MAP.md`、`docs/operations.md`、`README.md` 与 `examples/`，移除已废弃的 `guardian` 与空壳 `coordinator-agent` 文档，准确记录 v2 状态机、沙箱边界、增量基线失效与确定性断言检验机制。

2. 补齐并更新单元与集成测试，重点新增以下回归测试：
   - 并发 5 个任务时合并其中 1 个无关 PR，其余 4 个**不触发**全量 LLM 重审；合并冲突 PR 时准确触发失效。
   - 规则维护修改测试辅助函数或包含 `if/for` 的新增测试，旧测试在 `HEAD` 上通过 → **0 人工审批打断**；真正放宽既有断言 → 准确拦截。
   - 同提交 `publish`、`review`、`verify` 并行执行，且 `review` 提前发现缺陷时正确取消在途 `verify`。
   - 修复循环第 2 轮收到第 1 轮失败尝试的 diff 与头部报错摘要，且反复震荡时触发干净重置。
   - 两个 `spec.scope` 重叠的任务被调度器自动错峰排程，非重叠任务保持并行。

3. 运行全套校验并输出重构报告：
   - 执行 `npm run check`、`npm run demo`，以及适用的集成测试（`npm run test:mcp`、`npm run test:chain`、`npm run test:rules`、`npm run test:repair`、`npm run test:global`）。
   - 输出简洁的重构总结报告：
     - 净增/净删代码行数与模块变化清单；
     - 每个阶段的验证结果与实测指标对比（核心模块行数、单任务端到端会话数与延迟变化、多 PR 并发合入时的重审次数对比）；
     - 任何尚未自动覆盖的边界条件与后续演进建议（如实报告，不得隐瞒）。

## 工作纪律

- 严禁通过删除断言、跳过测试或放宽类型检查来让 `npm run check` 通过。
- 遇到无法在沙箱/当前环境执行的外部依赖测试（如缺少 Playwright 浏览器或 `bwrap` 权限），必须明确说明环境限制并用单元测试 + 协议替身覆盖核心逻辑，不得伪造测试通过。
- 先阅读 `package.json`、`docs/architecture.md`、`src/engine.ts`、`src/model.ts`、`src/store.ts`、`src/sync.ts`、`src/reconcile.ts`、`src/work.ts`、`src/review.ts`、`src/publish.ts`、`src/rules.ts`、`src/jobs.ts`、`src/harness.ts`，制定精确的文件级修改清单后立即从 Phase 1 开始执行。
