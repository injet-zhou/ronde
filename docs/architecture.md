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
  P --> R[独立 interrogate 审查]
  R --> M{需维护验证覆盖}
  M -- 是 --> X[核对规则及人工审批]
  X -- 有新提交 --> K
  M -- 否 --> E{已配置验收 Skill}
  X -- 无新提交 --> E
  E -- 是 --> V[独立验收]
  E -- 否 --> J[记录跳过原因]
  J --> G[核对远端检查与版本]
  V --> G
  G --> Y[待人工合并]
  Y -- 远端确认合入 --> Z[完成]
  Y -- 版本或提交变化 --> Q
  R -- 已证实缺陷 --> W
  K -- 检查失败 --> W
  V -- 已证实缺陷 --> W
```

图中省略了环境缺失时的暂停和超出修复预算后的人工处理。只需改验证规则时，Worker 留下干净目录，维护会话在独立目录生成提交。如果同时涉及产品和规则，先记录 Worker 的实现，再处理规则。若 Worker 或外部提交已经改动受保护的验证文件，会在检查及推送前先核对这些变更。

## 实现分工

| 文件                                                                             | 职责                                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `src/repositories.ts`、`hub.ts`、`global.ts`、`worker-pool.ts`                   | 本机登记、仓库连接、跨仓库汇总、调度与名额分配                      |
| `assets/ui/global.html`、`global.js`、`global.css`                               | 全局工作台、目标选择、调度确认与仓库切换                            |
| `src/mcp-policy.ts`、`driver-settings.ts`                                        | 配置、按任务授权与主协调 Agent 的决定、执行器临时配置               |
| `src/mcp-session.ts`、`mcp-transport.ts`、`mcp-stdio.ts`                         | 隔离的 MCP 会话、上游握手、工具校验、转发与调用记录                 |
| `src/cli.ts`、`args.ts`、`output.ts`、`presentation.ts`                          | 命令、进程信号、终端和 JSON 输出                                    |
| `src/ui.ts`、`ui-data.ts`、`ui-actions.ts`                                       | 本机 HTTP 服务、只读队列和详情、受限的管理操作                      |
| `assets/ui/workspace.js`、`queue.js`、`inspector.js`、`markdown.js`、`dialogs.js`、`monitor.js` | 单仓库工作台、执行阶段、决策、运行概览和复盘                        |
| `src/engine.ts`                                                                  | Effect 并发任务、阶段转换、轮询与优雅退出                           |
| `src/store.ts`                                                                   | 实现 `Store` 服务。SQLite WAL、事务、版本、事件、进程锁和修订号     |
| `src/forge.ts`、`hosting.ts`、`remote-snapshot.ts`                               | Forge 服务、本机演示、站点与仓库标识、远端依赖和合并状态            |
| `src/github.ts`、`gitlab*.ts`                                                    | GitHub GraphQL 和 REST、GitLab REST v4 的 Issue、草稿、流水线和 Job |
| `src/sync.ts`、`reconcile.ts`、`dependencies.ts`                                 | 识别输入变化、计算阻塞链和撤销过期结论                              |
| `src/git.ts`、`index-files.ts`                                                   | 核对远端、维护工作目录、同步基线、提交和保护远端引用                |
| `src/agent.ts`、`harness.ts`、`protocol.ts`、`usage.ts`                          | 按阶段选择驱动、独立会话、严格解码与逐轮用量                        |
| `src/file-tools.ts`、`pi-paths.ts`、`opencode-paths/`                            | 两种 CLI 的文件权限检查                                             |
| `src/jobs.ts`、`runner.ts`、`process.ts`                                         | 登记 PID、启动握手、超时、日志和中断恢复                            |
| `src/planning.ts`、`sources.ts`、`samples.ts`、`skills.ts`                       | 三类任务分流、Skill 解析、版本和人工决定                            |
| `src/work.ts`、`review.ts`、`maintenance.ts`、`rules.ts`                         | 实现、检查、审查、验收、验证规则候选和审批                          |
| `src/publish.ts`、`ci.ts`、`withdraw.ts`、`report.ts`                            | 草稿 PR 或 MR、证据区块、就绪条件与远端回读                         |
| `src/changes.ts`、`evidence.ts`、`audit.ts`、`files.ts`                          | 核对工作目录内容、证据摘要与原子写入                                |
| `src/html.ts`、`reader.ts`、`assets/`                                            | 生成同页样例和离线工作队列                                          |
| `src/metrics.ts`                                                                 | 耗时、Token、人工投入和回归汇总                                     |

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

1. `tasks` 的主键是仓库和 Issue 编号。GitLab 仓库标识包含规范化站点和命名空间路径，隔离不同实例上的同名项目。GitHub 和本地记录沿用原主键。领取、修订检查和进程锁变更都在短 SQLite 事务中执行。外部命令不会持有写事务。
2. `leases` 区分状态核对和 Worker 领取。调度器共享并发上限。领取前检查进程及其子进程是否仍存活。Linux 还核对进程启动标记。不会仅凭经过一段时间就回收活跃任务。领取时仍会核对处理标签。当前进程未同步过最新修订的任务，以及同一轮中等到空位才开始的后续任务会再次核对标签、依赖和最新基线，然后再创建工作目录。
3. `versions` 保留历次说明。`events` 为阶段记录，执行目录中的输入、输出、错误和报告另行持久化。`tasks` 的修订号阻止旧写入覆盖新状态。调度和单项核对使用部分索引只读取所需的编号、人工依赖和已确认合并，避免在每个阶段重复载入其他任务的完整报告。
4. 每次 Agent 或检查运行先记录输入指纹和目录，再登记监督进程 PID，完成握手后才启动命令。完整退出记录通过原子重命名写入。恢复时验证命令、输入、Schema、任务绑定和各输出文件摘要。写入型会话另核对相对初始 SHA 变更的文件路径、内容和可执行位。启动后无法确认结果时暂停。
5. 检查、审查、验收及未配置 Skill 时的跳过记录都绑定 `(version, base, head)`。人工候选审批另绑定验证策略、维护会话、候选提交与补丁。行为差异与规则树未改变时复用维护核对。产生新提交会使旧检查和审查失效。
6. 发布前检查完整的草稿身份，使用已有编号或同库来源分支与正文标识找回 PR 或 MR。同一轮同步通过 `Effect.cached` 共享当轮的远端检查策略。发布前后独立读取必需检查、Issue、合并请求和基线并核对证据。有变化时尝试撤回。撤回草稿期间新读到的源分支提交 也会触发复核。遇到远端回退，保留本地和远端各自提交，暂停等待人工处理。远端状态在两次轮询之间仍可能改变，实际合并应使用仓库自身的保护规则。Ronde 从不调用合并接口。
7. `reports/overview.html` 是只读快照。队列有变、归档任务更新试运行数据或远端同步中断与恢复时原子替换。`sync_state` 独立记录上次成功同步和本次故障开始的时间，避免全局查询失败改写单个任务的既有证据。`--active` 只加载未完成任务的完整文档，已合并任务只投影统计字段。报告内使用随机 nonce 和内容安全策略，样例作为图像展示。复制用户输入时按 POSIX Shell 单引号规则转义。

## 协调与改进

[协调器](coordinator.md)通过 `Task.intent` 记录单项授权，故障数据保存在单独的 SQLite 表中。`coordination.ts` 负责识别故障、比较输入与反例、选择有限动作并核对预算。`coordination-store.ts` 通过 `Ledger` 复用事务，以仓库、Issue、触发事件去重。`coordinator-agent.ts` 在事务和任务租约之外执行只读诊断。返回时重新检查意图、修订、说明、基线、HEAD 和策略。只接受有限枚举，用户答复、暂停和配置变更可使旧建议失效。

1. 保存任务和触发事件时一并写入协调记录。记录自身不创建异常。启动和轮询时先检查可派发任务的记录与动作索引，再区分存活进程、退出回执和中断。
2. 到期动作按事件顺序进入原派发入口。事务中重新计算决策并比对绑定和剩余预算，生成唯一动作号，将其与派发事件、任务修订和租约一起提交。`pending` 的派发指纹及进程握手仍是重启后核对执行结果的依据。
3. 处理新事件时，把实际结果、用量差和时间记入原动作，`coordination_actions` 另存派发与结果的事件引用。定向复测保留独立证据，交付门槛只认完整检查和要求的各阶段结果。`coordination-audit.ts` 离线核对两边的引用及任务绑定。证据失配时，`coordination_stop` 暂停本仓库的自动处置。
4. `coordinator-center.ts` 按故障聚合事件并核对期间的人工操作。`integration-order.ts` 在临时 Git 对象目录探测冲突。`scheduler.json` 由常驻调度器写入，独立于 SQLite。
5. 普通改进任务在源任务租约释放后另占名额，使用进程监管和独立回执。`guardian.ts` 为独立启动入口，仅依赖 Node 内置模块，选择 OpenCode 时加载独立适配器。外部处置使用私有目录、原子领取和独立告警，不能向生产任务库写入。两条路径均限制在隔离副本中生成、验证和审查正反补丁，发布保留给维护者。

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

| 公开行为                                                                   | 主要测试                                           |
| -------------------------------------------------------------------------- | -------------------------------------------------- |
| 本机工作台、会话边界、任务详情、决策与跨标签页更新                         | `test/ui.test.ts`、`test/integration/workbench.ts` |
| 盲测反馈保存与导出、CLI 工作台启动与退出                                   | `test/integration/ui.ts`                           |
| 大队列筛选、滚动、定位和概览分批加载                                       | `test/stress/workspace.ts`                         |
| 运行中更改配置、排队任务与旧审批的处理                                     | `test/configuration.test.ts`                       |
| 初始化、配置诊断、帮助、日志、离线演示                                     | `test/cli.test.ts`                                 |
| 明确任务、只调用 sharpen、两次细化、候选页面、调整意见、人工回答和历史版本 | `test/planning.test.ts`                            |
| 标签选择、前置 PR、合错分支、循环、缺失和人工依赖                          | `test/dependencies.test.ts`                        |
| A 与 C 并发、B 等待最新基线、修复预算、证据、规则维护、撤回过期结论、统计  | `test/workflow.test.ts`                            |
| 双进程争用、存活 Worker、提交后中断、目录丢失、轮询和中断恢复              | `test/recovery.test.ts`                            |
| GitLab 站点、子组、原生依赖、MR 归属、流水线提交和 Job                     | `test/gitlab.test.ts`                              |
| Pi、OpenCode 事件、阶段覆盖、用量缺口和策略变更                            | `test/harness.test.ts`、`test/recovery.test.ts`    |
| GitHub 查询 Schema、分页、远端检查、创建 PR 时中断、同一 PR 的更新         | `test/github.test.ts`                              |
| Codex 参数、独立进程、输出文件、Schema 和 JSONL 用量                       | `test/codex.test.ts`                               |
| 新提交、远端修改、环境与策略变化、工作目录漂移                             | `test/drift.test.ts`、`test/index-files.test.ts`   |
| 缺失记录、证据篡改、Issue 清单和版本修订                                   | `test/evidence.test.ts`                            |
| 离线复核检查、规则提案、归档记录、任务绑定及文件完整性                     | `test/audit.test.ts`                               |
| 规则维护、审批、驳回、恢复与越界修改                                       | `test/maintenance.test.ts`                         |
| 验收失败、矛盾报告、环境缺口与修复预算                                     | `test/verdicts.test.ts`、`test/continuation.test.ts` |
| 离线报告、敏感内容、活动队列与统计刷新                                     | `test/report.test.ts`                              |
| 已合并任务的配对对照、负节省率、用量缺失与零分母                           | `test/metrics.test.ts`                             |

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
