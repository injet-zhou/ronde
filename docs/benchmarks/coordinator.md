# 同一 Issue 的交付耗时对照

2026-12-22 至 23 日（北京时间） · OpenCode v2.6.5 · Node.js v24.17.0 · `opencode-go/deepseek-v4.1-flash`

## 结论

**最终版两组对照各快一次。** Ronde 从读取 Issue 到确认 GitLab MR 的中位耗时为 **100.50 秒**，单 Agent 为 **92.63 秒**。Ronde 多用 7.865 秒，按两侧中位数之比计算约为 8.5%。两组取自同一条小型修复任务，无法判断哪种方式在其他任务上更快。

| 最终版 `66945f6845dc`          |     Ronde | 单 Agent |
| ------------------------------ | --------: | -------: |
| 交付数 / 尝试数                |     2 / 2 |    2 / 2 |
| 本地就绪耗时中位数             |  97.71 秒 | 89.73 秒 |
| 确认实际 MR 耗时中位数         | 100.50 秒 | 92.63 秒 |
| 每次交付报告的 Token 中位数    |    94,959 |   75,177 |
| 模型会话数，按第 08、09 轮列出 |      4、4 |     2、2 |
| 仓库检查触发的修复次数         |      0、0 |     1、1 |

**差异主要来自模型阶段。** 最终版 Ronde 两次独立审查加验收分别耗时 56.159 和 47.158 秒。单 Agent 两轮都在初次检查时发现测试预期错误，从上次答复到修复答复分别用了 50.491 和 82.528 秒。第 09 轮单 Agent 的修复时间更长，双方的快慢次序也发生变化。四次从本地就绪到核对远端引用只花了 2.638 至 2.930 秒。Ronde 的 Token 中位数高出约 26.3%。没有合并后数据，不据此认定额外审查降低了回归率。

## 全部尝试

总计 9 组、18 次尝试。Ronde 交付 8 次，其中 1 次在计时中断后补交。单 Agent 交付 7 次。双方均连续完成的有 6 组。合并不同开发版本和验收脚本仅作描述，这 6 组的两侧耗时中位数分别为 112.56 和 41.46 秒，逐组差值中位数为 62.664 秒。探索轮次和早期版本包含单 Agent 一次完成的情形，不能将前后差异全部归因于程序变更。

![6 组完整配对的耗时拆分。每组上行为先执行的一侧，最后两组是当前版本](coordinator.svg)

表中差值为 Ronde 减单 Agent，负数表示 Ronde 较快。最后两列依次列出 Ronde 和单 Agent 的数据。停止时间不代表交付时间。

| 轮次 | 先执行   | Ronde 耗时（秒） | 单 Agent 耗时（秒） | 差值（秒） | Ronde / 单 Agent Token | 提交记录                                                                                                                                                                |
| ---- | -------- | ---------------: | ------------------: | ---------: | ---------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | Ronde    |          121.704 |              31.451 |    +90.253 |        74,624 / 21,854 | [!1](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/1) / [!2](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/2)     |
| 02   | 单 Agent |           90.638 |              35.300 |    +55.338 |        67,659 / 31,279 | [!4](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/4) / [!3](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/3)     |
| 03   | 单 Agent |          117.603 |              47.613 |    +69.990 |        84,287 / 21,159 | [!6](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/6) / [!5](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/5)     |
| 04   | Ronde    |       中断后补交 |       48.576 后停止 |       不计 |       108,358 / 16,524 | [!7](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/7) / 未交付                                                                               |
| 05   | Ronde    |          121.794 |       20.523 后停止 |       不计 |        85,498 / 16,137 | [!8](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/8) / 未交付                                                                               |
| 06   | 单 Agent |          146.806 |              31.939 |   +114.867 |       122,614 / 23,568 | [!10](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/10) / [!9](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/9)   |
| 07   | Ronde    |   116.470 后停止 |              70.796 |       不计 |       104,481 / 66,202 | 未交付 / [!11](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/11)                                                                             |
| 08   | Ronde    |          107.517 |              77.270 |    +30.247 |       106,139 / 86,385 | [!12](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/12) / [!13](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/13) |
| 09   | 单 Agent |           93.476 |             107.993 |    −14.517 |        83,779 / 63,969 | [!15](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/15) / [!14](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/merge_requests/14) |

第 04 轮 Ronde 的本地就绪时间为 140.229 秒。完整墙钟跨度 5,442.688 秒含两次实验控制器中断，详见下文。18 次尝试共报告 1,184,516 Token，没有缺报。表中保留了全部失败和中断，未把中断后的补交计为连续完成。通过 SSH 逐一复核了 15 个 MR 引用及其源分支，目标分支仍是初始基线。

## 实验问题和条件

[私有 GitLab 测试项目的 Issue #1](https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1/-/issues/1) 要求修复排班窗口里的错误空档。函数需要过滤非法预约，裁剪、排序、合并区间，保留达到时长门槛的最大空档，避免改写输入。只允许修改实现和测试两个文件，原测试须保留。仓库内保存了[题面](../../test/integration/ablation/issue.json)、[种子项目](../../test/integration/ablation/seed)及[独立校验程序](../../test/integration/ablation/oracle.mjs)。

两侧逐次从 GitLab 读取并核对同一条 Issue 的标题和正文。Git 基线为 `934ebec100a64f36185aa232e185e688a1cd15d4`。每次建立全新克隆和本地裸仓库，每个模型会话使用独立配置，禁用 MCP。执行器只开放文件工具，协调器的独立诊断禁用工具。执行命令、提交、推送和读取 GitLab 凭据由受信程序负责。标题、正文、模型标识、仓库检查、验收清单、最多两轮修复及最终验收标准在两侧一致。

| 环节     | Ronde                                                                | 单独使用 Coding Agent                                                  |
| -------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 调用方式 | `adaptive`，`ronde run --issue 1 --new`，单个 Worker 名额            | 一个 OpenCode 角色负责规划、改动、自审和逐项自检。每轮使用独立会话     |
| 模型职责 | 独立的需求分析、实现、审查和验收会话。发生可恢复故障时才进入相应处置 | 交回摘要、自审及验收说明。仓库检查失败时可带反馈重新调用同一模型和角色 |
| 本地流程 | Ronde 执行检查、生成本地草稿、核对就绪，读取协调记录并执行 `audit`   | 对照脚本执行同一仓库检查、提交和本地推送                               |
| 共同终点 | 两侧均由相同脚本复验已提交对象，推送真实分支并确认 GitLab MR 引用    | 同左                                                                   |

计时使用单调时钟，从发起 Issue 请求到 SSH 读回 MR HEAD 并核对源分支、目标分支为止。包括模型服务排队、命令运行、检查、提交、远端推送及回读时间。环境安装、空白克隆、预检、首次配置和人工合并不计入。每次实验按顺序串行执行。复测组交换先后顺序，模型服务的缓存、负载和随机性仍不可控。

### 计时程序的变更

- 01、02 在功能开发过程中运行，没有固定源码摘要，仅作探索。03 至 07 使用同一版 Ronde，源码摘要为 `c5b9dc24fb0e`。08、09 使用 `66945f6845dc`。前三轮直接执行仓库的 `npm run check`。
- 04 的 Ronde 在换回旧实现做反向验证时两次中断。恢复时保留模型提交和原始计时点，重新审计和验收，再推送一次。该次 `elapsedMs` 包含进程中断和人工恢复之间的全部墙钟间隔，不能用来比较性能。自这次复验起使用下文的内存限制和紧凑断言输出。
- 04、05 的单 Agent 都写出了实现和测试。04 把 JSON 放在 Markdown 代码块中。05 已明确禁用代码块，但报告的一个字符串中含未转义的双引号。严格解析使脚本在提交前停止。两次都计入尝试和未交付，未重跑、未补发 MR。这是对照脚本与输出格式的适配问题，不能据此断言两份代码有缺陷。
- 06、07 固定使用 `bounded-v4`。单 Agent 仍需返回摘要、自审和验收说明，控制器核对会话完整和三个字段，并另外记录可否直接解析 JSON。报告仅供人阅读，任何文本都不能代替程序验收。Ronde 的结构化控制协议始终不变。两组均进行同样的仓库检查、隐藏校验、旧版本反证和远端核对。
- 07 的 Ronde 在审查时遇到无效 JSON。独立诊断只读核对了仓库检查摘要，无法确认审查结论，于是转人工。该轮未发布 Ronde MR，也未补签审查。共报告 104,481 Token，其中诊断占 2,218。
- 08、09 使用 `bounded-v5` 和修复后的 Ronde。只在协调器已为完整、用量可核对的只读会话安排了 `retry-report` 时，脚本才执行下一轮普通调度，立即轮询且计入耗时。审查和验收各限一次，使用全新会话和不同的 JSON 格式提示。没有自动调用人工重试、审批或强制通过的入口。单 Agent 的会话和验收条件沿用 06、07。

### GitLab 模拟边界

提供的 API 令牌在隔离项目中的角色为 Guest。能读取 Issue，但设置标签和读取 MR 的接口受限。为避免调整权限，两侧从真实 Issue 构造相同的本地可领取输入。Ronde 内部使用 `forge: "local"` 管理草稿和门槛。两侧都在最终验收后通过已配置的 SSH 身份向 `git.sinkcode.cn:2222` 推送，使用 GitLab push options 建立指向 `main` 的真实 MR，再核对 `refs/merge-requests/<iid>/head` 和两个分支的提交。项目未要求远端流水线。保留全部实验分支和 MR 供复核，未合并。

本次计时覆盖了从获取真实 Issue 到确认真实 MR 提交的过程。未通过 GitLab REST API 核对服务端可合并性或真实必需 CI。原生 GitLab 适配器另在本地 REST v4 模拟服务上测试了创建响应丢失、延迟可见、流水线短暂失败、撤回草稿、人工合并和依赖解锁。

### 共用复验

当前脚本在 Linux 和 WSL 上用 `prlimit` 将每个测试进程的虚拟地址空间限制为 2 GiB。两组的 `npm run check` 都只在测试进程内预加载[大数组断言保护](../../test/integration/ablation/compact-assert.mjs)，保留提交中的原始测试。长度不同时直接报告数量，长度相同时仍严格比较全部内容。换回原实现后，只有完成相同数量的测试且确实出现测试失败，才算复现了缺陷。进程崩溃或超时会中止验收。

1. 检查提交均以相同基线为祖先，差异仅限指定的两个文件，试合并结果与候选内容树一致。读取提交对象，在另一目录重新运行完整 `npm run check`。
2. 确认原有四项断言仍存在。保留候选测试，换回原实现后再次运行仓库检查，要求出现失败。再现缺陷的能力独立于测试条目数。
3. 执行模型不可见的 2,053 个独立样本，其中 2,048 个由固定种子生成。按分钟枚举占用状态作对照，并冻结输入检查副作用。有限样本和独立审查无法证明交付质量等价，也无法推断合并后回归率。
4. 统计已报告的 Token，单列缺报。没有单价和账单，未折算货币成本。配对统计要求双方均完整、连续交付，源码摘要和测试程序相同。单侧中断、失败或未配对时整组排除，仍然保存单次结果。Ronde 的阶段耗时取派发目录时间到退出回执文件的间隔，包含驱动和进程开销。单 Agent 的修复段从前一轮答复到下一轮答复，包含触发这次修复的仓库检查。

### 新增测试里的错误如何被发现

04、06 和 07 的三个修复提交都更正了本轮新增的测试，每次只改一行。实现文件和基线的四条断言均未改动。以下例子可以区分测试本身有误和实现错误。

| 轮次 | 首轮新增测试的问题                                 | 修复及独立核对                                                                                                       |
| ---- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 04   | 相邻预约分别在窗口起点结束、终点开始，误判没有空档 | 窗口 `[10, 50)` 全部可用。修复提交 `438808f` 更正了预期                                                              |
| 06   | 乱序预约的预期结果遗漏第二段空档                   | `[22, 30)` 和 `[35, 38)` 都可用。修复提交 `a131f9b` 补上第二段                                                       |
| 07   | 门槛为 3 分钟，却期望过滤 10 分钟的空档            | 修复提交 `4622516` 将预约开始时间从 20 改为 11，左侧空档变为 1 分钟。额外检查原输入应保留两段，改后仅保留 `[22, 40)` |

第 08 轮单 Agent 的两条新增断言也在第一次检查中失败。它收到检查反馈后保留了门槛恰好为 10 分钟的 `[30, 40)`，并在测试输入不变时确认 `[10, 12)` 同样有效。两次答复相距 50.491 秒。第 09 轮单 Agent 的初次检查也发现了两条错误预期，修复时保留了 6 分钟的空档 `[30, 36)` 和 `[10, 12)`，两次答复相距 82.528 秒。两个间隔都已计入交付耗时。

计时外的[独立复验](../../test/integration/ablation/exhaustive.mjs)在四分钟窗口中，从 34 种合法或异常输入中取 0 到 3 项有序组合并允许重复，枚举 1 到 5 分钟的下限，共 202,475 个样本。另核对两侧合计七个具体输入和一组逆序的 16,384 段预约。输入被冻结。15 份交付的提交以及 3 份未发布的实现都通过了这组独立检查，基线会失败。未发布的结果不因此改算为成功。这些检查不能证明渐进复杂度。

## 如何复核

[脱敏 JSON](coordinator.json)中的 `runs` 包含每次尝试的累计计时点、MR、提交、模型和用量，`builds` 按源码摘要分组，`protocols` 按验收脚本版本分组。各类中位数仅使用本组完整配对。`sourceDigest: null` 标记当时未固定摘要的探索样本。以下命令只用本地文件，重新计算汇总并核对发布数字。

```sh
node test/integration/ablation/summarize.ts docs/benchmarks/coordinator.json
node test/integration/ablation/source.ts
```

第一条命令可以在没有 GitLab 账号和模型登录的情况下复算统计。传入原始实验目录时，也会重新读取 OpenCode 事件流和 Ronde 的阶段回执。第二条命令按[验证记录](../validation.md)中的方法，对 `src`、`assets` 和 `skills` 的文件名及内容取摘要。它可以核对计时使用的工作副本。

如保留原始实验目录，还可以用 `node test/integration/ablation/recheck.ts "$root"` 独立读取各候选提交，在限制文件访问且未提供登录环境的 Node 子进程中复验更多输入。加上 `--unpublished` 可以单独检查未交付的实现，包括 Ronde 账本指向的本地提交和单 Agent 工作区。复验在计时后运行，对照双方都看不到该程序。`node test/integration/ablation/chart.ts docs/benchmarks/coordinator.json > docs/benchmarks/coordinator.svg` 可以重新绘制分段图。

如仍有测试项目的 SSH 读取权限，可以比对当前的远端分支、每个已交付的 MR 和原始基线。若后来删除了分支、合并或更新了主线，这一步会明确指出引用有变化。

```sh
refs="$(mktemp)"
git ls-remote ssh://git@git.sinkcode.cn:2222/aigc/ronde-ablation-20261222-c1.git \
  refs/heads/main 'refs/heads/experiment/*' 'refs/merge-requests/*/head' > "$refs"
node test/integration/ablation/summarize.ts docs/benchmarks/coordinator.json --refs "$refs"
```

### 重新执行会调用模型并创建新的真实 MR

在有权限的隔离环境执行。Linux 需要 `prlimit`，来自 util-linux。准备同一基线和仍打开的 Issue #1，确认已登录指定的 OpenCode 模型，使用私有项目、已信任的 `[git.sinkcode.cn]:2222` 主机密钥以及 `$HOME/.config/gitlab/GITLAB_GAT`。脚本限制目标为该实例下名称以 `ronde-ablation-` 开头的私有测试项目。`prepare.ts` 只读取项目和基线，`measure.ts` 显式要求 `--publish`，会保留分支和 MR。运行前选择从未使用的轮次名。

```sh
root="$(mktemp -d)/samples"
url=https://git.sinkcode.cn/aigc/ronde-ablation-20261222-c1
node test/integration/ablation/prepare.ts "$root" "$url" "$HOME/.ssh/known_hosts"
round="rerun-$(date -u +%s)"
node test/integration/ablation/measure.ts "$root" "$round" solo --publish "$url"
node test/integration/ablation/measure.ts "$root" "$round" ronde --publish "$url"
node test/integration/ablation/summarize.ts "$root"
```

交换执行顺序时使用新的轮次名。不得覆盖失败样本。原始目录含模型输出和本机路径，仅本机保留。发布数据不包含令牌、私钥、完整日志或提示。
