# 架构与验收

## 边界

Ronde 把 Agent 的产出当作受校验的输入。Agent 读取需求、提出方案、修改代码、寻找反例或提交验收证据。调度器决定领取、依赖、修复次数、发布和阶段转换。外部系统需要 Git 和 Agent CLI。GitHub 接入使用 gh，GitLab 使用 Node 内置的 HTTP 客户端。

```mermaid
flowchart TD
  Q[同步带标签的 Issue] --> D{依赖已合入目标分支}
  D -- 否 --> B[列出阻塞链并继续其他任务]
  D -- 是 --> A[准备 Worktree 并分析目标与改法]
  A -- 均明确 --> S[保存版本化说明]
  A -- 仅目标明确 --> H[sharpen]
  A -- 目标模糊 --> F[reframe] --> H
  H --> S
  S --> U{仍有产品决策}
  U -- 是 --> C[等待确认] --> S
  U -- 否 --> W[Worker 实现或请求规则更新]
  W --> K[必需检查]
  W -- 需要修改受保护的规则 --> X
  K --> P[创建或更新草稿 PR 或 MR]
  P --> R[并行: 独立审查]
  P --> V[并行: 独立验收]
  R --> M{需维护验证覆盖}
  M -- 是 --> X[核对规则与断言不变性]
  X -- 有新提交 --> K
  M -- 否 --> E{已配置验收 Skill 且未走快速通道}
  X -- 无新提交 --> E
  E -- 是 --> V
  E -- 否 --> J[记录跳过原因]
  J --> G[核对远端检查与版本]
  V --> G
  G --> Y[待人工合并]
  Y -- 远端确认合入 --> Z[完成]
  Y -- 版本或提交变化 --> Q
  R -- 已证实缺陷并取消验收 --> W
  K -- 检查失败 --> W
  V -- 已证实缺陷并取消审查 --> W
```

图中省略了环境缺失时的暂停和超出修复预算后的人工处理。只需改验证规则时，Worker 留下干净目录，维护会话在独立目录生成提交。如果同时涉及产品和规则，先记录 Worker 的实现，再处理规则。若 Worker 或外部提交已经改动受保护的验证文件，会在检查及推送前先核对这些变更。

## 实现分工

| 文件                                                                                            | 职责                                                                                                                              |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/repositories.ts`、`hub.ts`、`global.ts`、`worker-pool.ts`                                  | 本机登记、仓库连接、跨仓库汇总、调度与名额分配                                                                                    |
| `assets/ui/global.html`、`global.js`、`global.css`                                              | 全局工作台、目标选择、调度确认与仓库切换                                                                                          |
| `src/mcp-policy.ts`、`driver-settings.ts`                                                       | 配置、按任务授权与主协调 Agent 的决定、执行器临时配置                                                                             |
| `src/mcp-session.ts`、`mcp-transport.ts`、`mcp-stdio.ts`                                        | 隔离的 MCP 会话、上游握手、工具校验、转发与调用记录                                                                               |
| `src/cli.ts`、`args.ts`、`output.ts`、`presentation.ts`                                         | 命令、进程信号、终端和 JSON 输出                                                                                                  |
| `src/ui.ts`、`ui-data.ts`、`ui-actions.ts`                                                      | 本机 HTTP 服务、只读队列和详情、受限的管理操作                                                                                    |
| `assets/ui/workspace.js`、`queue.js`、`inspector.js`、`markdown.js`、`dialogs.js`、`monitor.js` | 单仓库工作台、执行阶段、决策、运行概览和复盘                                                                                      |
| `src/engine.ts`、`daemon.ts`                                                                    | Effect 并发任务、单写入 Unix Socket 控制面、进程内事件总线与优雅退出                                                              |
| `src/model.ts`、`state-machine.ts`                                                              | 任务模型、必需 `TaskState` 代数状态与统一事件转换应用（`applyTaskTransition`；`IssueEdited`/`DependenciesChanged`/`BaseChanged`） |
| `src/store.ts`                                                                                  | Schema v2 冷热分离 SQLite（`tasks` 热表 + 缓存读取与脏写回的 `task_specs`/`task_runs`/`task_artifacts`）                          |
| `src/forge.ts`、`hosting.ts`、`remote-snapshot.ts`                                              | Forge 服务、本机演示、站点与仓库标识、远端依赖和合并状态                                                                          |
| `src/github.ts`、`gitlab*.ts`                                                                   | GitHub GraphQL 和 REST、GitLab REST v4 的 Issue、草稿、流水线和 Job                                                               |
| `src/sync.ts`、`reconcile.ts`、`base-invalidation.ts`、`dependencies.ts`                        | 识别输入变化、增量基线失效（`git merge-tree`）、阻塞链与过期撤销                                                                  |
| `src/git.ts`、`index-files.ts`                                                                  | 核对远端、维护工作目录、同步基线、提交和保护远端引用                                                                              |
| `src/agent.ts`、`harness.ts`、`sandbox.ts`、`protocol.ts`、`usage.ts`                           | 驱动路由、`bwrap` 隔离沙箱、受限命令闭环、严格解码与逐轮用量                                                                      |
| `src/file-tools.ts`、`pi-paths.ts`、`opencode-paths/`                                           | 两种 CLI 的文件权限检查                                                                                                           |
| `src/jobs.ts`、`runner.ts`、`process.ts`                                                        | 语义幂等键 `runKey`、IPC 启动握手、PID 监管、超时与原子 `exit.json`                                                               |
| `src/planning.ts`、`sources.ts`、`samples.ts`、`skills.ts`                                      | 三类任务分流、Skill 解析、版本和人工决定                                                                                          |
| `src/work.ts`、`review.ts`、`parallel-verify.ts`、`risk.ts`                                     | 实现与修复记忆、风险分层、并行审查与验收（缺陷早停取消）                                                                          |
| `src/maintenance.ts`、`rules.ts`、`invariants.ts`、`conflict-scheduler.ts`                      | 规则候选、旧断言不变性/新断言反证检验、冲突感知任务调度                                                                           |
| `src/publish.ts`、`ci.ts`、`withdraw.ts`、`report.ts`                                           | 草稿 PR 或 MR、证据区块、就绪条件与远端回读                                                                                       |
| `src/changes.ts`、`evidence.ts`、`audit.ts`、`files.ts`                                         | 核对工作目录内容、证据摘要与原子写入                                                                                              |
| `src/html.ts`、`reader.ts`、`assets/`                                                           | 生成同页样例和离线工作队列                                                                                                        |
| `src/metrics.ts`                                                                                | 耗时、Token、人工投入和回归汇总                                                                                                   |

`Context.Service` 与 `Layer` 提供按仓库构建的服务。`Effect.acquireRelease` 约束数据库寿命，`Effect.acquireUseRelease` 包围领取到释放的过程。`Effect.forEach` 管理并发，`FiberSet` 让持续轮询能在长任务运行时接收其他 Issue。`Queue.dropping(1)` 合并本机 Worker 的状态变更通知。独立的 Effect Fiber 在刷新时读取最新进度，让本地报告更新与远端查询频率相互独立。进程启动和取消通过 `Effect.callback` 包装。环境与协议错误以带类型的 `Problem` 传播。Agent 报告和配置使用 Effect Schema 解码。

### 多仓库编排

全局进程读取版本化的本机注册表，用仓库 ID 定位连接。各连接拥有自己的 Project、Forge、Store、操作控制器和只读快照。全局视图只投影队列摘要，任务键为 `(仓库 ID, Issue 编号)`。浏览器中的仓库前缀随链接保存，多个标签页没有共享的当前目录。管理操作校验来源、实例和会话密钥。清单变化使旧批量表单失效，单仓库写入前还会核对当前连接。

全局调度器在取得 SQLite 租约前按仓库轮转分配名额。等待时不占本地租约，拿到名额后复核任务。单次任务结束、失败或中止时释放名额。全局限制只覆盖本进程发起的调度，仓库自身的限制仍在 SQLite 中跨进程执行。持续调度会响应清单变化，移除仓库会取消排队和后续派发，保留已启动阶段的收尾机会。网页管理模式只启动操作者选中的仓库。

每个工作台仓库连接按操作 ID 保存独立的停止信号，同时按 Issue 编号登记正在领取、等待和执行的单项请求。同步与批量调度在写入和领取前跳过其他请求登记的编号。同一仓库的远端轮询串行，执行阶段共享 Worker 池。单项操作等待槽位期间不持有任务租约，取得名额后再由 SQLite 核对修订与租约。工作台关闭或仓库断开时，控制器停止所有操作的后续派发。

### Worker MCP

仓库配置声明可信服务器及工具。任务保存关闭、手选或自动模式，授权绑定所选定义的摘要。自动模式在 `assess` 时向协调 Agent 提供候选服务及工具名，严格校验决定，允许返回空集。每次 `implement` 和修复前重新核对授权。其他阶段及检查命令不继承 MCP 凭据。

监督进程用私有输入取得所选定义和凭据，启动独立的工具会话并固定允许的工具清单。执行器只看到临时 stdio 转发命令。工具调用再按名称校验，结果回传当前会话。退出记录绑定会话摘要和 `mcp.json`。恢复、就绪检查和离线审计分别核对相关证据。服务端的资源权限和本机程序的系统权限仍须由操作者管控。

### 工作台的数据流

工作台直接读取项目的 SQLite 快照。队列只包含列表与阶段绘图所需字段。监听进程按仓库事件游标、存活租约与任务修订号复用队列投影。未确认的退出记录会重新核对。状态未变化时使用 ETag 返回空响应体。详情和活动历史在一次事务中读取，说明版本、输出、验收核对和复盘统计按需请求。浏览器在任务切换时取消过期读取。

管理模式复用 CLI 的领域操作和配置检查。网页不能提交任意命令、路径或合并请求。服务只保留自己发起的调度操作及停止信号，进程间的任务领取仍由同一个 Ledger 仲裁。应用界面和三种设计的盲测工具使用独立的资源清单。

`src/step-control.ts` 按仓库管理本工作台启动的监督进程连接。任务修订、派发目录和本次执行标识均匹配时，工作台才能通过该连接请求终止。监督进程负责关闭 MCP 会话、终止子进程组并写入退出记录。原 Worker 核对退出记录、保存任务状态并释放租约。连接关闭后执行标识失效。

## 持久化不变量

1. SQLite 直接采用 Schema v2（`PRAGMA user_version = 2`），不兼容旧版表结构。`tasks` 表仅保存热调度列（`repo`、`number`、`revision`、`state_kind`、`status`、`phase`、`intent_mode`、`version`、`base`、`head`、`branch`、`pull_*`、`has_spec` 等）与紧凑的 `state_json`；大体积冷数据（含 `attempts`）拆入 `task_specs`、`task_runs` 与 `task_artifacts`。`hydrateTaskRow` 使用 `WeakMap` 缓存预编译语句，`persistCold` 按 revision+摘要脏写回，`claimNext` 仅读热列与批量 `scope`。
2. `leases` 区分状态核对和 Worker 领取。调度器通过 `conflict-scheduler.ts` 结合 `spec.scope` 与 `integration_order` 真实 `git merge-tree` 冲突避让重叠任务。`run --watch` / `run --global --watch` 持有 `daemon.lock` 硬锁拒绝双开并托管 `daemon.sock` 控制面：除 `daemon status|stop` 外，`pause`/`retry`/`choose`/`answer`/`revise`/`depend`/`approve`/`reject`/`record`/`sync`/`run` 等 mutation 与 Web 工作台操作在 Daemon 运行时经 Socket 路由到唯一写入者，共享同一个全局 `WorkerPool`；未启动 Daemon 时单次命令直接内嵌执行并仍由 SQLite WAL + `leases` 仲裁。
3. 每次 Agent 或检查运行生成语义幂等键 `runKey = hash(repo, issue, stage, version, base, head, repair, driver, model)`，登记监督进程 PID 并完成 IPC `"start"` 握手后启动命令。完整退出记录通过原子重命名写入 `exit.json`。恢复时校验 `runKey`、`exit.json` 和输出文件摘要，不再对 `job.json`/`input`/`schema.json` 做逐字节重放对比。
4. 检查、审查、验收及未配置 Skill/低风险快速通道的跳过记录均绑定 `(version, base, head)`。基线前进时，`base-invalidation.ts` 先核对 `git merge-base --is-ancestor`（拒绝重写基线），再在临时对象目录执行 `git merge-tree --write-tree` 并检查路径交集；无冲突且无语义交集时保留 LLM `review`/`verification`（记录 `reboundFrom` / `reboundFromHead`），暂撤就绪态并仅重跑确定性 `checks`（`strictBaseRevalidation: true` 可切回全量重审）。
5. 沙箱模块 `src/sandbox.ts` 在 Linux 上默认使用 `/usr/bin/bwrap` 隔离全部受控命令（独立网络/IPC 命名空间、仅挂载当前 Worktree 可写、屏蔽敏感路径与环境变量）。不可用环境显式降级为 `env-only` 并在 `doctor` 中报告。由于 Agent CLI 需联网访问模型 API，它们自身在沙箱外运行；Pi/OpenCode 在 `implement` 阶段获得由 `src/tool-bridge.ts` 提供的唯一受控 MCP 工具 `run_check`，只能选择仓库已配置的检查名称，其子进程由 `runner.ts` 在同一 `bwrap` 沙箱内执行，始终不开放宿主机 `bash`。
6. `src/invariants.ts` 在临时分离 Worktree 中只读链接主 Worktree 的 `node_modules`（缺失依赖时降级为 `environmentMissing`，不误报旧断言失败），执行旧断言不变性与新断言反证检验（仅针对被 `checks` 实际执行的测试文件）。旧断言通过且新测试能复现失败即自动放行；新测试未在 `base` 复现失败时不进入人工审批，而是自动带着 `ruleFeedback` 打回 Worker 补强断言（受 `maxRepairs` 约束）；仅在既有断言在 HEAD 上失败或存在无法自动核对的风险改动时进入审批，`ruleApprovalMode: "evidence"` 在 PR 正文显著渲染合并前人工确认告警。
7. 发布前检查完整的草稿身份，使用已有编号或同库来源分支与正文标识找回 PR 或 MR。`parallelVerify`（默认开启）先完成 `publish`（触发远端 CI 与草稿持久化，并复核实时 Issue/标签），再复用 `jobs.ts` 的 `spawnSupervised` 与 `deadline(p, t)` 并行运行 `review` 与 `verify`，任一 lane 发现已证实缺陷即通过 `AbortSignal` 提前取消另一在途会话（且始终记录已完成 `verify` 的 Token 用量）。Ronde 从不调用合并接口。
8. `reports/overview.html` 是只读快照，`sync_state` 独立记录上次成功同步时间。修复循环记录 `check`/`review`/`verify`/`ci` 的 `AttemptRecord`（存入冷表 `task_artifacts`），通过 `structuredExcerpt()` 保留头部报错、失败用例与尾部摘要，并在连续相同失败或 A-B-A 震荡时回退到通过检查数最多且最新的干净检查点（或 `base`）。

## 协调与恢复

[协调器](coordinator.md)通过 `Task.intent` 记录单项授权，故障数据保存在单独的 SQLite 表中。`coordination.ts` 负责识别故障、比较输入与反例、选择有限动作并核对预算。`coordination-store.ts` 通过 `Ledger` 复用事务，以仓库、Issue、触发事件去重。v2 已移除独立的 `guardian` 自愈子系统与空壳 `coordinator-agent` LLM 诊断器，改为纯确定性本地证据校验：

1. 保存任务和触发事件时一并写入协调记录。启动和轮询时先检查可派发任务的记录与动作索引，再区分存活进程、退出回执和中断。
2. 到期动作按事件顺序进入原派发入口。事务中重新计算决策并比对绑定和剩余预算，生成唯一动作号，将其与派发事件、任务修订和租约一起提交。
3. 未知故障由 `engine.ts` 的 `verifyUnknownEvidence()` 直接调用 `mismatch()` 执行确定性本地摘要校验。仅当实际检测到证据失配时才写入 `coordination_stop` 暂停自动处置。
4. `coordinator-center.ts` 按故障聚合事件并核对期间的人工操作。`integration-order.ts` 与 `conflict-scheduler.ts` 在临时 Git 对象目录探测冲突并错峰排程。

## 验证方式

```sh
npm ci --ignore-scripts
npm run check
npm run demo
npm run test:global -- --all
npm run test:mcp
# 在 npm run release 成功后检查离线安装版
npm run test:mcp -- --package
```

在限制进程间管道的环境中，可使用 `node --test --test-isolation=none test/*.test.ts` 在单个测试运行器中执行。测试仍会启动真实的 Ronde、Git 和 Agent 替身进程。

| 公开行为                                                                   | 主要测试                                             |
| -------------------------------------------------------------------------- | ---------------------------------------------------- |
| 本机工作台、会话边界、任务详情、决策与跨标签页更新                         | `test/ui.test.ts`、`test/integration/workbench.ts`   |
| 盲测反馈保存与导出、CLI 工作台启动与退出                                   | `test/integration/ui.ts`                             |
| 大队列筛选、滚动、定位和概览分批加载                                       | `test/stress/workspace.ts`                           |
| 运行中更改配置、排队任务与旧审批的处理                                     | `test/configuration.test.ts`                         |
| 初始化、配置诊断、帮助、日志、离线演示                                     | `test/cli.test.ts`                                   |
| 明确任务、只调用 sharpen、两次细化、候选页面、调整意见、人工回答和历史版本 | `test/planning.test.ts`                              |
| 标签选择、前置 PR、合错分支、循环、缺失和人工依赖                          | `test/dependencies.test.ts`                          |
| A 与 C 并发、B 等待最新基线、修复预算、证据、规则维护、撤回过期结论、统计  | `test/workflow.test.ts`                              |
| 双进程争用、存活 Worker、提交后中断、目录丢失、轮询和中断恢复              | `test/recovery.test.ts`                              |
| GitLab 站点、子组、原生依赖、MR 归属、流水线提交和 Job                     | `test/gitlab.test.ts`                                |
| Pi、OpenCode 事件、阶段覆盖、用量缺口和策略变更                            | `test/harness.test.ts`、`test/recovery.test.ts`      |
| GitHub 查询 Schema、分页、远端检查、创建 PR 时中断、同一 PR 的更新         | `test/github.test.ts`                                |
| Codex 参数、独立进程、输出文件、Schema 和 JSONL 用量                       | `test/codex.test.ts`                                 |
| 新提交、远端修改、环境与策略变化、工作目录漂移                             | `test/drift.test.ts`、`test/index-files.test.ts`     |
| 缺失记录、证据篡改、Issue 清单和版本修订                                   | `test/evidence.test.ts`                              |
| 离线复核检查、规则提案、归档记录、任务绑定及文件完整性                     | `test/audit.test.ts`                                 |
| 规则维护、审批、驳回、恢复与越界修改                                       | `test/maintenance.test.ts`                           |
| 验收失败、矛盾报告、环境缺口与修复预算                                     | `test/verdicts.test.ts`、`test/continuation.test.ts` |
| 离线报告、敏感内容、活动队列与统计刷新                                     | `test/report.test.ts`                                |
| 已合并任务的配对对照、负节省率、用量缺失与零分母                           | `test/metrics.test.ts`                               |

套件用临时真实仓库、裸远端、Git Worktree 和持久化 SQLite。基础套件中的 GitHub CLI 与模型使用独立进程替身，GraphQL 查询由 `@octokit/graphql-schema` 校验。测试能复现命令行和状态机行为，无法验证具体账号权限、线上模型判断质量或某个仓库的 CI 策略。首次接入时请用一条小 Issue 检查这些条件。

### 扩展验证

下列命令均使用临时项目，测试进程正常结束后自行清理。浏览器和外部 CLI 需在本机可用。

| 命令                                  | 验证内容                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:gitlab`                 | 自部署站点子路径、非默认端口、真实裸仓库和回环 REST API。复核草稿、重跑、人工合并、解锁与审计。加 `-- --browser` 检查工作台链接，`-- --tls` 使用 OpenSSL 生成临时证书，`-- --package` 测试安装版                                                                                                                                  |
| `npm run test:harness`                | 本机 Pi、OpenCode 与回环模型服务。测试读写权限、独立会话、证据与用量，混合模式还会创建 GitLab 草稿并核对规则提交和 MR。可加 `-- --package` 验证离线包                                                                                                                                                                             |
| `npm run test:github`                 | 真实 `gh` 通过[临时 Unix 套接字配置](https://cli.github.com/manual/gh_config)访问模拟接口。验证 GraphQL、REST、必需检查、撤回草稿和合并确认。使用模拟令牌与临时 HOME                                                                                                                                                              |
| `npm run test:codex`                  | 真实 `codex exec`，仅连接回环地址的模拟 Responses API。验证执行工具、生成提交、会话隔离、结构化结果和用量                                                                                                                                                                                                                         |
| `npm run test:stack`                  | 联合运行真实 Codex CLI 和 gh。覆盖同页选色、写入任务目录、Feature Map 更新与二次审查、逐项证据、必需 CI 和同一份 PR 的合并确认。两个服务端均在本机模拟                                                                                                                                                                            |
| `npm run test:chain`                  | 在临时商店仓库联合运行真实 Codex 与 gh。两个实现请求同时到达后才响应。关闭商品目录 Issue 不会启动下游，合入目录 PR 后库存查询才读取新基线，独立样式 PR 重新审查验收。三份 PR 合并后核对试运行统计。传入 `-- 10` 可使用默认上限，必须等到 10 个实现请求全部到达才响应，另 1 个下游任务仍需等前置 PR 合入。                         |
| `npm run test:approval`               | 使用真实 Codex CLI 和 gh 对接本机服务，驳回删除断言的候选，拒绝旧审批标识。确认保留旧断言的新版后，复查本地检查、审查、验收与 PR 备注。                                                                                                                                                                                           |
| `npm run test:rules`                  | 真实 Codex CLI 和 gh 在离线仓库处理只改回归测试的任务。第一次新增断言被必需检查证伪。维护会话根据失败输出修改断言，人工确认后才推送。核对最终只改测试文件、一个 PR、一次修复和七次独立会话。                                                                                                                                      |
| `npm run test:repair`                 | 使用真实 gh 和 Codex CLI 与本机模拟服务。仓库检查先发现 99 的边界错误，独立审查再复现漏测的 100。两轮修复后模拟验收数据缺失，补齐后只重跑验收，最终核对同一份 PR 的合并结果。                                                                                                                                                     |
| `npm run test:project`                | 在临时仓库中使用本项目源码、[覆盖清单](FEATURE_MAP.md)和[验收 Skill](../skills/verify-ronde/SKILL.md)。真实 gh 和 Codex CLI 对接本地服务，实现提交和规则提交后分别运行 `npm run check`，核对新增验收规则和唯一 PR。需要完整的本地开发依赖。追加 `-- --restart` 会在首轮检查期间强制结束测试调度器，核对重启后的进程锁与原检查结果 |
| `npm run test:operator`               | 先运行 `npm run release`。在含空格、引号和中文的目录安装离线包，从 Chromium 中复制命令并与固定预期逐字核对。在仓库外使用 `/bin/sh` 执行改样、确认、重新运行和试运行记录命令。拒绝过期版本和重复记账。                                                                                                                             |
| `npm run test:browser -- --all`       | 通过 Playwright 驱动 Chromium、Firefox 和 WebKit，检验键盘、复制、筛选、候选放大、移动端宽度和离线请求。用 axe-core 检查各引擎的主要视图和对话框。追加 `--screenshots` 可将截图保存到临时目录                                                                                                                                     |
| `npm run test:crash`                  | 对同一任务在检出、规划、实现、环境准备、检查、提交、推送、规则维护、审查与验收时连续注入 23 次 `SIGKILL`，核对原始会话数、PR、进程锁和 SQLite 完整性                                                                                                                                                                              |
| `npm run test:stress`                 | 三个调度器竞争同一数据库的 24 个任务，检查默认并发上限、分派次数和 PR 唯一性                                                                                                                                                                                                                                                      |
| `npm run test:reader -- 1000 1 --all` | 生成 1,000 项离线报告，在 Chromium、Firefox 和 WebKit 中分别切换任务并筛选列表。核对选中行仍在视野内、键盘焦点和分组计数，记录每次操作的用时。第二个参数为重复轮数，省略 `--all` 只运行 Chromium                                                                                                                                  |
| `npm run test:backlog -- 1000 12`     | 前 1000 项等待前置、引用缺失或循环依赖，最后 12 项允许执行。核对实际工作目录、派工次数、PR、取证和报告，并记录控制进程用时、CPU 时间及峰值驻留内存。追加 `--watch` 可抽样统计本地进度报告的更新次数和大小。                                                                                                                       |
| `npm run test:lifecycle -- 2 127`     | 第一项为轮数，第二项为初始种子。每轮在同一份 PR 上按可复现顺序组合 11 种干预，包括变更需求、撤标、人工提交、修改检查策略、证据和目录丢失。核对证据与最新提交，然后合入并解锁下游                                                                                                                                                  |
| `npm run test:watch -- 3 1 report`    | 单个长期运行的调度器处理多轮阻塞、决策、失败修复、合并与报告更新。依次传入轮数、轮询秒数、是否开启报告，可在末尾追加进程数 1–4。先执行 `npm run release`，再追加 `--installed` 可验证新安装的发布包                                                                                                                               |
| `npm run test:handoff -- 2 1`         | 先执行 `npm run release`。从空缓存安装后连续处理两个任务，每秒轮询。每次实现期间强制结束测试调度器，交给新进程等待原会话完成。审批前再平稳重启，补齐验收环境，人工合并后检查统计与数据库。两个参数是任务数和轮询秒数。追加 `--early-rules` 让 Worker 在检查前提出规则变更，核对审批前没有推送分支或创建 PR                        |
| `npm run test:stack -- --watch 2 1`   | 在同一份 PR 上轮换 CI 等待、就绪、标签撤回和恢复。验证查询异常重试、人工备注和证据复用。两个参数为轮数和每次间隔秒数                                                                                                                                                                                                              |
| `npm run release`                     | 生成含 Effect、saxes、xmlchars 运行文件和许可的安装包，通过空缓存离线安装测试，检查命令入口、诊断、演示、视觉选择和依赖解锁                                                                                                                                                                                                       |

轮询长测使用 `npm run test:watch -- 100 60 report`。每轮包含四个任务并通过本地裸仓库合入。默认间隔下预计用时约 6 小时 40 分钟。可用 `npm run test:watch -- 100 1 report` 加速验证竞争窗口。`npm run test:watch -- 100 1 report 3` 让三个常驻调度器竞争同一个仓库，核对每轮恰好 21 次会话。长测应以进程最终退出码和断言为准，单次内存采样仅便于排查异常增长。
