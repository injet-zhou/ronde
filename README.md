# Ronde · 个人 Agent 编排器

给 Issue 加上 `agent-ready` 标签，Ronde 在本机分配独立的 Git Worktree，调用 Agent 实现改动，执行仓库检查和独立审查。配置了验收 Skill 的仓库还会启动独立验收会话。你在本机工作台里处理产品决策和阻塞，在 GitHub 或 GitLab 查看逐项证据并**亲自合并 PR 或 MR**。

一个本机进程可以管理多个 GitHub.com、GitLab.com 和自部署 GitLab 仓库。各仓库保留自己的配置、任务库与证据。执行器支持 Codex、Pi、OpenCode 和自定义 JSON 命令，Worker 的 MCP 默认关闭，可按任务授权。使用 TypeScript、[Effect](https://github.com/Effect-TS/effect) 4 和 Node 内置 SQLite。无需单独部署数据库或 Web 服务。

## 打开本机工作台

需要 Git 和 Node.js 24.15+。从源码目录首次运行时先安装依赖。

```sh
npm ci --ignore-scripts
npm run ui
```

打开 [127.0.0.1:4317](http://127.0.0.1:4317/)。已初始化的仓库默认只读。当前目录没有 Ronde 配置时，会创建标有「示例」的临时 Git 仓库。这个仓库使用本地裸远端和固定执行器，所有五项任务都会经过真实的调度、决策和验证流程，无需代码托管平台或模型账号。

### 在一个工作台管理多个仓库

**先离线体验**。从源码执行 `npm run ui:global -- --example`，安装后执行 `ronde ui --global --example`。工作台只连接两个临时仓库，不读取或修改你的注册表。打开 `badges #1` →「配置 MCP」→「由协调 Agent 决定」，勾选 `guide` 和「保存并执行这项任务」后确认。完成后可核对 `read_overview` 的调用记录，再切换到 `inbox #1`，它的 MCP 仍然关闭。整个示例无需模型账号。

先在各个可信仓库完成 [Ronde 初始化](#接入自己的仓库)，再用本地 ID 登记。下面的命令可在任何目录运行。从源码运行时，把 `ronde` 换成 `npm run dev --`。

```sh
ronde repos add api -C ~/code/api
ronde repos add web -C ~/code/web
ronde ui --global
```

全局工作台默认只读。用下面的命令启动管理模式，在网页「接入仓库」里选择 `~/code` 下已初始化的直接子目录。省略 `--discover` 时仍可在终端登记。已打开的工作台会自动更新。

```sh
ronde ui --global --manage --discover ~/code --max-workers 4
```

在「仓库总览」勾选仓库后，可批量同步、规划、执行一轮、持续调度或停止派发。搜索 `api#42` 或 `web#42` 可直达同号任务。筛选「已配置 MCP」或搜索服务名，核对各任务的授权。点任务进入所属仓库，用左上角仓库名切换，点 Ronde 返回总览。

```sh
ronde status --global --attention
ronde run --global --plan --max-workers 4
ronde repos list
ronde repos remove web
```

`ronde run --global --watch` 会持续执行清单中的所有仓库，**包括以后新登记的仓库**。网页只调度明确选中的仓库。取消登记会停止新派发，保留原仓库和记录。并发边界、注册表和单仓库故障处理见[多仓库操作手册](docs/operations.md#管理多个仓库)。

### 连接单个仓库

```sh
# 从 Ronde 源码目录启动，只读查看
npm run ui -- -C /path/to/project --live

# 需要在网页提交决策或调度时，使用管理模式
npm run ui -- -C /path/to/project --manage

# 已安装 CLI 时，在目标仓库中二选一
ronde ui --live
ronde ui --manage
```

- 在单仓库模式下，`--live`、`--manage`、`-C` 或 `--config` 明确指定真实项目，缺少配置时会报告错误。首次接入见[接入自己的仓库](#接入自己的仓库)。
- 只读工作台可以跟踪其他终端已启动的任务、查看证据和生成终端命令。管理模式会在确认后提交决策、运行自检或调度。**执行任务可调用模型、修改工作目录、推送分支和更新 PR 或 MR。只在可信仓库中开启。**
- 自动刷新读取本地队列。需要更新远端状态时，在「运行」菜单选择「同步仓库」。要让调度器持续处理任务，选择「持续调度」。暂停页面刷新、关闭标签页都不会停止调度。
- 服务只监听 `127.0.0.1`。用 `--port 0` 自动分配可用端口，按 Ctrl+C 停止服务。请勿转发到其他主机。修改配置后需要重新启动。详见[工作台运行边界](docs/operations.md#本机工作台)。

### 在工作台处理任务

| 入口                    | 可以做什么                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| 任务编排                | 按状态、阶段和关键词组合筛选。点卡片展开六个执行阶段，点阶段查看详情。窄屏点阶段或再点已选卡片打开详情。 |
| 运行 → 按编号领取 Issue | 设置任务默认或某一阶段的执行器、模型和 Worker MCP，预览各阶段来源和服务端预检结果。默认仅领取。          |
| 执行此任务              | 在当前阶段只启动选中的 Issue。同仓库其他任务可同时执行，槽位已满时排队。                                 |
| 运行 → 执行记录         | 查看各次单项执行和仓库调度，按编号停止派发。运行期间仍可从「运行」菜单按编号领取其他 Issue。             |
| 人工接手                | 查看任务目录、分支、失败报告和修复条件。审查或验收确认代码缺陷后，在该目录提交修复再重试。               |
| 强制终止当前步骤        | 在当前阶段详情中终止本工作台启动的 Agent 或仓库检查。其他任务继续运行。核对已写入的文件后再重试。        |
| 任务说明                | 查看原始 Issue、改动范围和验收条件。切换历史版本，比较要求和候选页面的变化。                             |
| 验收证据与活动记录      | 核对每项要求、检查输出、审查结果、CI 与档案完整性。可搜索执行日志，追踪任务的前后依赖。                  |
| 运行概览                | 查看执行槽位、需关注任务、用量和事件趋势。点任务回到编排页处理。                                         |
| 复盘                    | 补录人工用时、对照用时和回归情况。筛选并导出本地统计，未合并任务可提前记用时。                           |

按 `/` 搜索，`J` 或 `K` 切换任务，`Ctrl+K`（macOS 用 `⌘K`）快速跳转，`?` 查看快捷键。拖动分隔线调整详情宽度，双击恢复。桌面支持紧凑排列、隐藏详情和展开阅读。

填写需求答复、调整意见或驳回理由时，可以暂存并关闭弹窗，先去核对其他任务。回到同一版本的同一问题时会恢复草稿。刷新网页或关闭标签页后，未提交的内容会丢失。

### 用隔离仓库试走一轮

`npm run ui -- --example` 或 `ronde ui --example` 会新建一份临时仓库。先点 #3 放大、对比并确认页面方向，再点 #4 答复两条空状态文案。选择「运行 → 执行一轮」，查看仓库检查、独立审查和逐项验收结果。#2 在等待 #1，#5 在等待 #3。核对就绪任务的证据后，可在「人工合并」阶段展开临时仓库的手动合并命令，在终端执行，再回到页面运行一轮。网页没有合并接口。

临时目录会保留到系统清理为止。点顶部仓库名可以复制重新打开这份仓库的命令。`ronde demo` 的三任务离线报告流程见下节。

原三种设计的盲测工具仍可用 `npm run ui:compare` 或 `ronde ui --compare` 打开。它独立使用模拟数据，提供打乱顺序、单独查看、快捷标签、评论、首选标记和 JSON 导出。反馈按浏览器和本机地址保存在本地。

## 用 CLI 体验离线报告流程

需要 Node.js 24.15+ 和 Git。若已有离线安装包，在包含 `release/` 的目录执行以下命令。安装位置可以自行选择。安装包内含 Effect、SVG 解析依赖和相应许可说明，试用时无需联网。

```sh
npm install --prefix "$HOME/.local/share/ronde" --offline --ignore-scripts --no-audit --no-fund ./release/ronde-0.1.0.tgz
export PATH="$HOME/.local/share/ronde/node_modules/.bin:$PATH"
ronde demo
```

从源码开始时，在源码目录执行以下命令。

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js demo
```

已经安装依赖时也可以直接运行 `npm run demo`。演示创建临时仓库和本地裸远端，使用[固定示例 Agent](examples/demo-agent.mjs) 修改代码并执行真实的 Git 操作和 Node 测试。无需登录代码托管平台或调用模型。**打开输出中的本地报告**，先看有待决定的任务。点顶部仓库名可打开“终端命令”。从源码运行或终端还在其他目录时，勾选“在本页命令中使用完整路径”，再复制需要执行的命令。

| 任务              | 预期状态   | 可以核对的内容                         |
| ----------------- | ---------- | -------------------------------------- |
| #3 调整收件箱     | 等待确认   | 同一页面的赤陶和松绿两种方案           |
| #1 未读角标封顶   | 待人工合并 | 原始需求、边界反例、逐项证据、测试日志 |
| #2 四位数回归测试 | 等待依赖   | 阻塞链 `#2 → #1`，尚未派工             |

已设置 PATH 时，下列步骤里的 `node dist/cli.js` 可以直接写为 `ronde`。把输出中的“示例目录”赋给 `DEMO`。以下示例先读取证据，人工合并 **本地示例** #1，再选定 #3 的视觉方向。最后一轮运行中，#2 应当基于刚合入的代码增加 1200 条消息的回归用例。

```sh
DEMO=/tmp/ronde-demo-示例/inbox
node dist/cli.js -C "$DEMO" show 1
node dist/cli.js -C "$DEMO" audit 1
node "$DEMO/../merge.mjs" 1
node dist/cli.js -C "$DEMO" choose 3 2 --version 1
node dist/cli.js -C "$DEMO" run --report
node dist/cli.js -C "$DEMO" status
```

刷新浏览器中的本地报告即可查看结果。示例将 `badge.test.mjs` 设为受保护的验证文件。#1 先提交角标实现，再由维护会话补充 100 条时的边界测试。#2 只产生一个验证规则提交，不改产品代码。#3 的两个方案和实现后的页面都由示例仓库的 `inbox.mjs` 渲染。验收会把 42 条未读消息的实际 SVG 与选定样例逐字比较。运行 `node dist/cli.js -C "$DEMO" show 3 --version 1 --html` 可以重新查看候选方案，去掉 `--version 1` 可核对最新一版的选择。

若 #3 的候选方向都不合适，可在选择前展开“要求调整方案”，或在示例目录执行 `ronde revise 3 "换一组配色" --version 1`，再运行 `ronde run --report`。离线示例只在两组固定配色之间切换。重新出样后请使用新报告中的版本号。

在“试运行”页点击“记录”，可填写实际人工投入、对照耗时与回归观察，再复制生成的命令到对应仓库执行。演示助手 `merge.mjs` 只更新临时示例的裸仓库和本地 PR 文件。演示中的 `local://` 标识指向 `$DEMO/.git/ronde/forge/pulls/` 下的记录。临时目录会保留供你查验。

## 接入自己的仓库

1. 离线安装后可直接使用 `ronde`。源码安装可在构建后执行 `npm link`。也可以将下文的 `ronde` 替换为 `node /绝对路径/ronde/dist/cli.js`。
2. 进入要处理的可信仓库，配置 Git 提交身份和同仓库远端的推送权限。GitHub 使用已登录的 [GitHub CLI](https://cli.github.com/)，GitLab 使用 API 令牌。另需准备本机已登录的 Agent CLI。
3. 如需逐项独立验收，确认目标分支包含仓库专用的 `verify-xxx/SKILL.md`。没有验收 Skill 时可省略下例中的 `--verify`。参考[演示仓库的验收说明](examples/inbox/skills/verify-inbox/SKILL.md)和[Agent 协议](docs/agent-protocol.md)写明真实用户路径、取证方法和应保留的旧行为。

在项目目录运行一次 `init`。下面以 GitHub 为例，GitLab 用户请选用[对应的初始化命令](#选择托管平台)。

```sh
cd /path/to/your/project
ronde init --repo owner/project --base main --label agent-ready \
  --verify .agents/skills/verify-project/SKILL.md
ronde doctor
```

`init` 只创建本地配置，重复执行不会覆盖。默认文件位于 Git 公共目录下的 `ronde/config.json`，普通克隆中为 `.git/ronde/config.json`。它会显示仓库、目标分支和识别来源，尝试找出 npm 的 `check` 或 `test`、唯一的验收 Skill 和常见的 Feature Map。停留在其他分支时，优先从本地已有的 `origin/目标分支` 读取，不会切换分支。`doctor` 再按远端实际提交核对验收文件。按仓库情况调整配置，直到 `doctor` 通过。

### 选择托管平台

`init` 会从 `origin` 识别 GitHub.com 和 GitLab.com。自部署的 GitLab 用 `--forge gitlab` 指明平台。若使用独立的 Web 端口或反向代理子路径，传入完整站点地址，不加 `/api/v4`。若 SSH 使用其他主机名，配合 `--gitlab-url` 加上 `--gitlab-ssh-host ssh.example.net`。以下示例任选其一。

```sh
# GitLab.com，origin 为 git@gitlab.com:team/project.git
ronde init --base main --agent pi --model opencode-go/deepseek-v4.1-flash

# 自部署，origin 为 ssh://git@forge.example.net:2222/group/sub/project.git
ronde init --forge gitlab --gitlab-url https://forge.example.net:8443/gitlab \
  --repo group/sub/project --base main --agent opencode --model opencode-go/deepseek-v4.1-flash
```

给运行 Ronde 的进程设置 `GITLAB_TOKEN`，也可使用 `GLAB_TOKEN`。令牌需要能读 Issue 和 CI、创建和编辑 MR。Git 推送仍使用 Git 自己的 SSH 密钥或凭据助手。先运行 `ronde doctor` 和 `ronde sync`，核对站点、项目和 Issue 编号。具体权限、内网证书与 CI 规则见 [GitLab 接入说明](docs/operations.md#gitlab)。

### 让一个 Issue 持续执行到就绪

新仓库初始化时可加 `--coordinator pilot`。已有仓库可在 `.git/ronde/config.json` 加入 `"coordinator": {"mode": "pilot"}`。单项授权会跨重启保留。试点中的批量调度只接续已经授权的任务，未授权的旧任务保留原状。

```sh
ronde sync
ronde run --issue 42
ronde coordinator 42
ronde run --watch
```

在另一个终端执行 `ronde pause 42` 可停掉后续派发，`ronde run --issue 42` 可重新授权。工作台的「协调中心」显示当前等待原因、重试时间、重复故障和动作回执。需要产品决定、断言审批或最终合并时仍由用户处理。

先记录建议可用 `observe`，逐步开放恢复策略可用 `adaptive`。请参阅[协调器手册](docs/coordinator.md)和[同模型耗时对照](docs/benchmarks/coordinator.md)。

### v2 核心架构与可选项

- **Daemon 控制面**：`run --watch`（及 `--global --watch`）持有 `daemon.lock` 硬锁拒绝双开，并托管本地 Unix Socket 控制面（`daemon.sock`），可用 `ronde daemon status` / `ronde daemon stop` 管理。Daemon 运行时，常规 CLI mutation（`sync`/`run`/`pause`/`retry`/`choose`/`answer` 等）与工作台操作经 Socket 路由到唯一写入者并共享同一个全局 `WorkerPool`；未启动时单次命令直接内嵌执行。
- **执行沙箱 (`sandbox`)**：支持 `"auto" | "bwrap" | "off"`（默认 `"auto"`）。Linux 上可用时使用 `/usr/bin/bwrap` 隔离 `checks` 以及 Pi/OpenCode `implement` 阶段唯一受控 MCP 工具 `run_check`（只接受已配置的检查名称，无网络、`.git` 只读）；不可用时降级为 `env-only` 并由 `ronde doctor` 显式报告。Pi/OpenCode 始终不开放宿主机 `bash`。
- **增量基线失效 (`strictBaseRevalidation`)**：默认 `false`。上游推进时通过临时对象目录 `git merge-tree` 与路径交集判定，无冲突且无交集时保留 LLM 审查与验收并重跑确定性 `checks`（期间暂撤就绪态直至检查通过）；高敏感仓库可设为 `true` 切回全量重审。
- **并行验证 (`parallelVerify`)**：默认 `true`。在草稿推送与标签复核后并行运行只读 `review` 与 `verify`（任一发现缺陷即通过 `AbortSignal` 提前取消另一在途会话）。
- **风险分层 (`riskPolicy`)**：支持 `{ lowMaxFiles, lowMaxLines, highPaths, lowFastTrack }`；`lowFastTrack: true` 时仅含测试或纯文档的小改动跳过独立验收会话。
- **规则审批模式 (`ruleApprovalMode`)**：支持 `"gate"`（默认）或 `"evidence"`。被 `checks` 实际执行的受保护测试通过旧断言不变性且新测试能复现失败时自动放行；新测试未在旧基线复现失败会自动打回 Worker 补强断言；`"evidence"` 模式会在 PR 正文显著渲染需合并前人工确认的规则变更告警。
- **Schema v2**：SQLite `PRAGMA user_version = 2`（冷热分离表 `tasks` / `task_specs` / `task_runs` / `task_artifacts`），不兼容旧版数据库。

### 为不同阶段选择执行器

省略 `--agent` 时仍使用 Codex。可以把 `agent` 设为 Pi 或 OpenCode，也可只在 `stageAgents` 中指定需要替换的阶段。下面的片段让 Pi 实现、OpenCode 独立审查，其余阶段沿用默认执行器。模型标识要与本机已登录的提供方匹配。

```json
{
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

Pi 和 OpenCode 默认使用独立的文件工具会话，仅实现和规则维护可写。命令行测试由 `checks` 运行。若仓库的验收 Skill 需要自行启动服务、运行 Shell 或操作浏览器，请为 `verify` 配置具备相应工具的执行器。详见[完整 GitLab 配置](examples/ronde.gitlab.config.json)和[各执行器的能力](docs/agent-protocol.md)。

通用 Skill 来自 [injet-zhou/pstack-forked](skills/README.md)，安装包内附固定版本，运行时无需下载。仓库在基线提交里提供的同名 Skill 仍优先，项目验收继续使用仓库自己的 `verify-xxx`。

### 为单项任务选择执行器和模型

例如，让 #42 默认用 Pi，审查时交给 Codex 自行选模型。

```sh
ronde sync --issue 42 --new --agent pi --model opencode-go/deepseek-v4.1-flash
ronde agent 42 --stage review --agent codex --driver-default
ronde show 42
ronde run --issue 42
```

各字段按任务阶段、任务默认、仓库阶段、仓库默认的顺序取值。切换驱动会中断模型继承。任务只能选择驱动和模型，命令由仓库配置或内置驱动提供。修改只影响之后派发的会话。

在工作台任务详情展开「执行配置与来源」，可对照当前预览和历次派发。管理模式允许修改。用 `ronde agent 42 --stage review --clear` 可以在允许编辑时清除审查阶段的覆盖。详见[任务级执行配置](docs/operations.md#任务级执行配置)。

### 为单项任务开启 MCP

在目标仓库的本机配置中加入可信服务。以下片段使用仓库附带的[只读示例](examples/readme-mcp.mjs)，请把脚本路径换成你安装的绝对路径。

```json
{
  "mcp": {
    "servers": [
      {
        "name": "docs",
        "description": "读取本次工作目录的 README 摘要",
        "command": ["node", "/opt/ronde/examples/readme-mcp.mjs"],
        "tools": ["read_overview"],
        "allowAuto": true
      }
    ]
  }
}
```

登记服务不会自动开启它。重启使用这份配置的调度器，在仓库工作台选择「运行 → 按编号领取 Issue」，或在已有任务的菜单中选择「配置 Worker MCP」。可手动选择服务、让协调 Agent 在候选范围内选择，或保持关闭。下列命令分别示范不同操作，请在目标仓库执行。

```sh
ronde sync --issue 42 --new --mcp docs   # 首次领取，仅给 #42 授权
ronde run --issue 43 --mcp auto:docs    # 协调 Agent 可选 docs，也可全部关闭
ronde mcp 42 off                        # 未启动 Worker 时撤销
ronde history 43
ronde audit 43
```

授权只在该任务的实现和修复会话中生效。协调 Agent、独立审查、验收、规则维护和仓库检查都拿不到调用权。即使只允许一个工具，服务仍可能读写文件或访问外部系统。请核对服务实现、数据范围与凭据权限。详见[授权和审计](docs/operations.md#任务级-mcp)与[执行器接入协议](docs/agent-protocol.md#按任务提供-mcp)。

### 配置检查和验收

新 Worktree 不继承主目录的 `node_modules`。需要安装依赖时，把仓库认可的安装命令放在检查列表首位，标为 `setup`，并在后面配置实际的测试或检查命令。只有准备步骤时，`doctor` 会提示补充必需检查。安装环境缺失时任务会暂停，保留自动修复次数。以下为配置片段，完整字段见[示例配置](examples/ronde.config.json)。

```json
{
  "checks": [
    { "name": "安装依赖", "kind": "setup", "command": ["npm", "ci"] },
    { "name": "检查", "command": ["npm", "run", "check"] }
  ],
  "verifySkill": ".agents/skills/verify-project/SKILL.md",
  "featureMap": null,
  "verificationPaths": []
}
```

省略 `verifySkill` 或将其设为 `null` 时，Ronde 会在独立审查和必要的规则维护完成后跳过独立验收。工作台和合并请求会标明跳过原因。仓库检查和远端必需检查仍须通过。指定了路径但文件缺失或无效时，任务仍会暂停。

请把需要独立维护的测试或验收目录加入 `verificationPaths`，例如 `["tests/acceptance"]`。验收 Skill 所在目录和 Feature Map 已自动纳入。只需补充回归用例时，Worker 可直接请求维护会话处理。若原断言会被删除或放宽，Ronde 会先暂停并展示补丁。

在托管平台给一条小 Issue 加上处理标签，首次接入先核对任务说明。以下示例使用 #42。

```sh
ronde sync
ronde run --plan --report
ronde show 42
ronde run --once --report
```

- `sync` 查询远端，抓取目标分支，核对依赖和合并请求。旧结论失效时会尝试退回草稿。
- `run --plan` 同步、准备工作目录并启动只读规划会话，在实现前停止。规划也会消耗模型 Token。
- `run` 和 `run --once` 各执行一轮。**执行模式会运行配置的命令、提交代码、推送任务分支，并创建或更新 PR 或 MR。**
- `ronde run --watch --active --report` 持续轮询，默认间隔 60 秒，最多并行 10 个 Worker。首次生成报告时会打印本地地址。浏览器中手动刷新可查看最新进度。第一次按 Ctrl+C 停止派发新任务，等待进行中的阶段保存进度。再次按下会中断。检测到配置内容变化时，当前进程会保存进度并退出。核对配置后重新启动轮询。
- `ronde report` 从本地记录生成离线 HTML 快照。报告和工作台都可按标题、Issue 编号或合并请求编号搜索，例如 `#17`、`MR !42`。报告还可并排查看视觉方向、打开证据文件、复制待执行的命令。`--active` 隐藏已合并的队列条目，保留试运行统计。轮询期间刷新浏览器即可读到新快照。远端同步中断时，报告会标明上次成功同步的时间。合并前请重新同步并核对远端提交。
- `ronde audit 42` 离线核对任务留存的检查、规则维护、审查与验收文件。省略编号会核对整个队列，包括已经合并的任务。若文件缺失或内容变化，输出对应阶段和路径。核对结果只说明本地记录是否一致，合并前仍需同步远端。
- `status`、`show`、`history` 和 `metrics` 读取本地记录。更换检查策略或标签不再匹配时，旧的就绪结论会显示为暂停。先执行 `ronde sync --report` 核对远端。加 `--json` 便于脚本调用。`-C` 指定仓库，`--config` 指定本地策略文件。

## 需要你处理的情况

日常查看可在工作台点「需关注」，也可运行 `ronde status --attention`。它只读本地状态，列出待决策、验证不完整、转人工、需核对的依赖或远端记录，以及待你合并的 PR 或 MR。普通前置等待、CI 等待和主动撤标的任务仍可在完整队列中查看。需要脚本处理时加 `--json`。

| 当前情况               | 下一步                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------- |
| 缺少影响交付结果的决定 | `ronde answer 42 "保留高级入口，默认折叠" --version 1`                              |
| 存在多个视觉方案       | 打开本地报告，选定后运行 `ronde choose 42 2 --version 1`                            |
| 当前视觉样例都不合适   | `ronde revise 42 "保留布局，再给一组冷色方案" --version 1`                          |
| 确认 #42 依赖 #17      | `ronde depend 42 17`                                                                |
| 撤回人工确认的依赖     | `ronde depend 42 17 --remove`                                                       |
| 断言可能被删除或放宽   | 阅读 `verification.patch`，使用提示中的完整标识执行 `ronde approve 42 <标识>`       |
| 需要保留旧断言         | `ronde reject 42 <标识> --reason "保留空列表的断言"`                                |
| 缺少环境、Skill 或证据 | 补齐后运行 `ronde retry 42`                                                         |
| 两轮修复后仍失败       | `ronde show 42` 查看剩余问题，在对应工作目录人工修复并提交，再运行 `ronde retry 42` |
| 查询旧版本或取证目录   | `ronde show 42 --version 1 --html` 和 `ronde history 42`                            |
| 待人工合并             | 阅读 PR 或 MR 中的证据，在托管平台合并。同步确认后任务才算完成                      |

若说明中列出多个问题，可以按顺序一次确认，如 `ronde answer 42 "项目管理员" "默认折叠" --version 1`。只答第二题可用 `ronde answer 42 "默认折叠" --question 2 --version 1`。剩余问题会在新版本中重新编号。所有问题和页面方向确认后才开始实现。

`choose`、`revise`、`answer` 和 `depend` 可携带任务说明版本，避免使用旧报告做决定。确认答复或视觉方向后说明版本会递增。`retry` 保留已用修复次数。未开启轮询时，确认或重试后再执行 `ronde run`。

### 声明依赖

规划后可用 `ronde show 42` 或展开报告中的“任务说明”查看 Agent 建议。只有你主动执行 `ronde depend 42 17 --version 1` 后，#17 才会成为人工确认的依赖。等待时可在报告里找到撤回命令。有效依赖发生变化会触发重新规划。若 Issue 标题和正文未变，原答复会保留，已选页面样例有变化时才需重新选择。

使用 GitHub 原生 **Blocked by**、GitLab 的 **is blocked by**，或在 Issue 正文中单独写一行。以下写法适用于仓库 `owner/project`。

```text
Depends on: #17, #23
Blocked by: owner/project#17
依赖：https://github.com/owner/project/issues/17
- **Depends on:** [#17](https://github.com/owner/project/issues/17)
```

GitLab 可以写 `Depends on: group/sub/project#17`，也可直接使用同一项目的地址，如 `https://forge.example.net/gitlab/group/sub/project/-/issues/17`。

Issue 模板也可将编号放在 `### Dependencies`、`### 依赖` 等 Markdown 标题下，或在 `Depends on:`、`Blocked by:`、`Dependencies:`、`依赖：` 之后换行列出。只读取连续的引用行，遇到正文或下一个标题时结束。勾选状态不影响调度，仍需核对前置任务的合并状态。

```markdown
### 依赖

- [x] #17
- [ ] #23
- [构建工具](https://github.com/owner/project/issues/28)
```

可用空格、逗号、分号、顿号或 `and`、`和`、`与` 连接多个编号。声明或标签可以加粗。支持上面的 Markdown 链接和尖括号包裹的 Issue 地址。链接中的编号或仓库名与指向冲突、编号列表含有 `or` 等含糊写法时，任务会暂时阻塞，请改成明确的前置清单。普通提及、引用块、代码示例、隐藏注释和 Agent 建议不会建立依赖。前置 Issue 可以没有处理标签。只有前置 PR 或 MR 合入同一目标分支才会解锁，单纯关闭 Issue 无效。循环、缺失与跨库引用会展示具体阻塞链。

### 逐条验收

Issue 里的 Markdown 任务框会逐项编号。也可以写一行 `验收标准：`，下方紧跟项目符号或编号列表。`## 验收条件` 等标题下的列表也能识别。启用独立验收后，每一条都需要验收会话提供做法、观察和证据。`I1`、`I2` 等对应原文，`R1`、`R2` 等对应最新修订。漏项会保留草稿，补齐后再核对。更多格式见[验收协议](docs/agent-protocol.md)。

### 复盘是否省时

每次处理任务时，可以在报告顶部填“本次用时”，再复制决策命令。也可在终端直接运行 `ronde choose 3 2 --version 1 --add-minutes 0.5`。选择成功就把这半分钟累加到 #3 的人工用时。合并前后的零散工作可以用 `ronde record 3 --add-minutes 2` 补录。每次执行都会累加，记重时可用 `--minutes` 修正总数。

```sh
ronde record 42 --minutes 6.5 --baseline 30 --regression no --note "发布后观察两天"
ronde metrics
ronde metrics --json
```

`--minutes` 是累计人工介入分钟数，`--baseline` 是同类任务纯人工完成的估计分钟数。重复记录会更新指定字段。两种累计数值均可传入 `unknown` 恢复为未知，填 `0` 表示确实没有花费时间。`--regression` 接受 `yes`、`no` 或 `unknown`，合并后填写。系统记录从领取到合并的总耗时与 Agent 上报的 Token。节省时间和比例只比较同时记录两项人工数据的任务，用合计节省分钟数除以合计对照分钟数。对照合计为零时省略比例。Token 用量不全时保留已知数与缺报次数。未观察的回归不会计为正常。

“试运行”页会列出节省、持平和多用时间的任务数，并给出每项节省分钟数的中位数。可以按编号、标题或备注搜索，筛出还需补录的任务、耗时增加的任务或发现回归的任务。筛选只改变列表，顶部统计仍覆盖全部已合并任务。

## 运行边界与开发

`npm run test:global -- --all` 覆盖多仓库调度、登记与三浏览器操作。`npm run test:global-forges` 同时调度模拟 GitHub 与 GitLab 的同号任务。`npm run test:global-load -- --all` 复测 10 个仓库共 1 万项任务。`npm run test:mcp` 使用本机 Codex、Pi、OpenCode 和自定义执行器，模型服务与 MCP 测试端点均在本地模拟。

只在可信仓库和受控标签下使用。各 Worktree 共享 Git 元数据和当前用户权限。检查命令和自定义 Agent 以本地用户身份执行。原始 Issue、提示、日志和本地报告可能包含敏感信息。使用在线模型时，Agent 会将相关内容发给模型服务。PR 或 MR 中的证据会向仓库读者展示，应避免包含凭据和隐私数据。

- [配置与恢复手册](docs/operations.md) 说明状态、合并条件、证据位置与常见故障。
- [Agent 协议](docs/agent-protocol.md) 说明 Codex、Pi、OpenCode、自定义 CLI、返回格式和仓库 Skill。
- [架构与验收](docs/architecture.md) 说明 Effect 服务、调度、持久化和测试。
- [本地验证记录](docs/validation.md) 列出实测场景、恢复结果、性能对照和离线模拟边界。
- [Ronde 的 Feature Map](docs/FEATURE_MAP.md) 和[仓库验收 Skill](skills/verify-ronde/SKILL.md) 展示如何维护已有项目的行为和验证覆盖。
- [原始需求](agent_orchestrator.md) 是本版的范围依据。

`npm run check` 执行严格类型检查、构建和离线回归。`npm run test:gitlab -- --browser` 在本机模拟带子路径的 GitLab 并检查工作台链接。加上 `--tls` 可使用 OpenSSL 生成临时证书，验证内网 CA 配置。`npm run test:harness` 使用已安装的 Pi 和 OpenCode 对接回环服务，无需模型账号。

`npm run test:ui -- --all` 覆盖工作台与盲测工具的三浏览器验证，`npm run test:workspace -- 2500 --all` 验证大队列的搜索、滚动和分批显示。`npm run release` 在 `release/` 输出离线包和 SHA-256 校验文件，并用独立的空缓存验证安装和演示。`npm run test:handoff` 用这个安装包演练实现中断、跨进程恢复和人工审批。`npm run test:github`、`npm run test:codex` 分别调用已安装的真实 CLI，服务端响应由本机模拟。`npm run test:stack` 在同一条任务上联合验证两个 CLI。`npm run test:chain` 验证 A 和 C 并行、B 等待 A 的 PR 合入并读取新基线。用 `npm run test:chain -- 10` 可以验证默认并行上限。`npm run test:rules` 验证只涉及受保护文件的任务、修复和审批。`npm run test:approval` 演练驳回、重新提议和确认断言变更。`npm run test:repair` 覆盖检查失败、反例复现、两轮修复和补齐环境后恢复验收。`npm run test:project` 对 Ronde 本身的源码副本执行一次完整的项目演练。`npm run test:browser -- --all` 验证三种浏览器引擎中的本地报告。构建离线包后，可用 `npm run test:operator` 复跑浏览器复制命令、终端执行和结果核对。并发、轮询和长时间测试的运行方式见[架构与验收](docs/architecture.md)。
