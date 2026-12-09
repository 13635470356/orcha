# orcha — 本机 AI 编程 CLI 编排器

自动识别电脑上装的 AI 编程 CLI（Claude Code / Codex / Antigravity agy / Gemini / OpenCode …），
按你定义的**工作流**让它们分工协作：交叉理解需求 → 主控整合 → **你拍板** → 分工编码 → 审核 → 修复。

零依赖，Node.js ≥ 18，Windows / macOS / Linux 通用。

## 安装

```powershell
cd orcha
npm link          # 之后任意目录可用 orcha 命令
```

> 前提：各 AI CLI 自己先登录过一次（交互模式跑一下 `claude`、`agy`、`codex`），orcha 用它们缓存的凭据。

## 快速开始

```powershell
orcha detect                 # 扫描本机工具，自动选主工具
orcha main claude            # 设主工具
orcha wf show team           # 看团队工作流的分工
cd 你的项目
orcha run team --task "给后台加一个用户导出 Excel 的功能"
orcha run team --task-file 需求.md --dry-run   # 只看每步会调用什么，不真正执行
orcha run quick --task "..." --dir D:\code\web --dir D:\code\server   # 代码在项目文件夹之外时，用 --dir 授权子 agent 读写
```

在拍板步骤可以：`y` 通过 ｜ `e` 用记事本改方案再通过 ｜ `r` 写意见，让 AI 重做上一步 ｜ `n` 终止。

所有提示词和各工具输出都存在项目下 `.orcha/runs/<时间>/`，方案落地在 `docs/orcha/PLAN.md`。

## 桌面版（Windows 11）

三种用法，任选其一：

| 方式 | 怎么做 | 说明 |
|---|---|---|
| 安装包 | 双击 `build-desktop.bat`（构建桌面版），完成后到 `release\` 运行安装版或便携版 | 首次需下载 Electron（约 100MB），脚本可选国内镜像 |
| 直接运行 | 双击 `run-desktop.bat`（直接运行） | 不打包，适合自己改代码后立即试 |
| 网页版 | 双击 `web-ui.bat`（网页版），或命令行 `orcha ui` | 不需要 Electron，在浏览器里用同一套界面；只监听 127.0.0.1 并带随机令牌 |

桌面版和命令行共用同一个引擎和同一份配置（`%USERPROFILE%\.orcha\`），工作流文件也通用。

- 前台子 agent（如需求访谈）会在一个**新的终端窗口**里打开真实的 claude / agy，和直接使用一样；窗口关闭后自动继续，也可以点"我已完成"。
- 后台子 agent 每个工具一个日志标签页，实时显示输出和 🔧 工具/Skill 调用。
- 需要你拍板、回答或确认时会弹窗；窗口不在前台时任务栏会闪烁并发系统通知。
- 拍板时可直接在弹窗里编辑方案再通过，不需要记事本。

## 同时运行多个任务

- 桌面版"任务"页每个任务单独选项目文件夹，可以连续提交多个：**不同项目同时运行**，**同一项目自动排队**（避免两个任务同时改一个工作区）。
- 总并发数默认 3，可在"设置 → 运行与后台"修改；超出的任务排队，左侧任务列表显示排队原因。
- 每个任务有自己的步骤时间线、子 agent 日志和成果；拍板弹窗会注明是哪个任务。你正在编辑东西时不会被打断，右下角显示"N 个任务在等你拍板"，点一下再处理。

## 定时任务

- 桌面版"定时"页新建，或在"任务"页填好需求后点"设为定时任务…"。时间规则：每天 / 每周几 / 每隔 N 小时 / 只执行一次 / cron 表达式，保存前会预览接下来 5 次执行时间。
- **拍板方式**：
  - 无人值守：自动通过拍板，子 agent 的问题按它的推荐处理，需要你直接对话的步骤跳过，合并冲突交给主工具。
  - 等我拍板：到点开始，遇到拍板弹窗 + 系统通知，等你处理。
- 定时任务需要 orcha 在运行：桌面版关闭窗口会留在托盘继续执行，可在设置里打开"开机自动启动"。也可以不开界面，在命令行运行 `orcha scheduler`（全部按无人值守执行）。
- **按 Jira JQL 一单一 run 拆单**：定时任务可勾选“按 Jira JQL 一单一 run 拆分”（或命令行 `--split-jira --jql "<JQL>"`）。到点时按 JQL 查询匹配单子，每单生成一个独立 run（任务文本自动附加“本次只处理 `<KEY>`”），同一项目目录由队列自动串行执行，避免多单混跑导致上下文膨胀。
- 同一台电脑上只有一个 orcha 进程负责调度（锁文件 `~/.orcha/scheduler.lock`），不会重复执行。orcha 没开着而错过的执行：10 分钟内补跑，更久的跳过并记录为"错过"。
- 命令行：`orcha schedule list`、`orcha schedule add --name 名称 --task "需求" --workflow quick --cwd 项目 --weekdays 09:00 [--wait] [--split-jira --jql "<JQL>"] [--branch [名称] | --no-branch] [--commit] [--jira]`、`orcha schedule rm|enable|disable <id>`。

## 需求分支、完成后自动提交与回写 Jira

运行任务时可以按需开启需求分支、完成后提交和回写 Jira（`team` 工作流默认开启需求分支；`quick` 默认不开启以兼容现有修 bug 流程）：

- **自动创建需求分支**（`--branch [名称]` / `--no-branch`）：仓库停在保护分支（默认 `master,main`）时，自动从当前提交派生需求分支（默认 `feature/<编号>-<摘要>`，不丢工作区改动）。单仓库在进入改代码步骤前即切换；多仓库上级目录在结束时仅对**实际有改动**的子仓库按需派生，不给无关仓库建空分支。方案步骤支持输出 `[[BRANCH]]分支名[[/BRANCH]]`，并在拍板弹窗确认/修改。
- **完成后自动提交、拉取、推送**（`--commit`）：只提交本次运行改动的文件，按仓库分别处理（代码目录本身不是仓库时，处理它下面有新改动的子仓库）。保护分支未建新分支时只本地提交，不推送；循环到上限由 **AI 独立仲裁拍板通过（`完成（AI拍板）` / `done-arbitrated`）** 时，无论 `quick` 还是 `team` 都会正常执行完整提交、推送和 Jira 回写；循环未通过且未仲裁（`完成（未达标）`）时，支持在需求分支**仅做本地提交**（不推送、不回写 Jira）。
- **完成后回写 Jira**（`--jira`）：把需求里的 Jira 编号，以及子 agent 在 `[[JIRA]]` 清单里标为“已修复”的编号对应的单子，写入原因分析、影响的服务和备注，并流转状态。需先在“设置 → 完成后自动提交 / 回写 Jira”里填写 Jira 地址、账号和项目前缀（字段 id 和状态名已有默认值）。
- **记录页一键收尾**：对于已结束、未达标、失败或中途停止的运行记录，可在桌面/网页版「记录」页点击**「建分支 / 提交」**，批量为有未提交改动的仓库统一创建需求分支并选择仅本地提交或推送。

```powershell
orcha run team --task "需求：WUYERE-15670 合同按月递增" --commit
orcha run quick --task "WUYE-123 列表分页错误" --commit --jira
```

各项也可在运行页、定时任务和继续执行的弹窗里勾选。使用 `--dry-run` 时不执行任何 git 写操作。详见《orcha 使用手册》。

## 需求素材、产出物与运行记录

- **需求素材**：桌面版"需求"下方可以添加文件（Word/PPT/Excel 会转成文字，PDF/图片原样交给 AI 查看）和链接；命令行用 `--file` / `--link`（可多次）。
  - Confluence：设置 → 集成 填写令牌后自动拉取页面正文。
  - Figma：填写个人访问令牌后自动导出画板为 PNG，并提取界面文字；链接带 `node-id` 时只导出那个节点。
  - 其他网页：直接抓取正文；需要登录或取不到时，会把链接交给子 agent 用它自己的 MCP / 工具访问。
- **代码目录**：项目文件夹可以只放记录和文档，代码放在别处。桌面版"＋ 添加目录"，命令行 `--dir`（可多次），工作流 `dirs` 字段。claude/codex 会追加 `--add-dir`，每个代码仓库单独生成本次运行的 diff。
- **产出物**：需求定稿（docs/orcha/SPEC.md）、实施方案（docs/orcha/PLAN.md）、代码检查报告、代码变更（与运行前对比的完整 diff）。桌面版在"📄 成果"标签页和"记录"页查看；工作流步骤用 `"artifact": "名称"` 标记。
- **每一步的输入输出**：桌面版点时间线上的任意一步，左边是发给 agent 的完整提示词，右边是它的输出，还有你在这一步的回答和拍板。
- **继续执行**：“记录”页里失败、已停止、已中断（原因未知）或待拍板（`awaiting-approval`）的运行可以从中断的步骤继续跑；`loop` 内部中断时会精确恢复到中断时的轮次和子步，不重头跑前面已完成的步骤。失败步骤若留下了输出（如被判超时但已完成），可以直接采用；结果续写到原记录。
- **限额等待与异常状态**：命中上游 429/1308 周期限额时自动等待至重置时间（显示「限额等待至 HH:mm」）并用原会话续接；进程意外断开超过心跳超时会标为「已中断（原因未知）」。

## 前后端并行开发（git worktree 隔离）

```json
{ "id": "impl", "type": "parallel", "isolation": "worktree", "steps": [ { "id": "impl-core", ... }, { "id": "impl-frontend", ... } ] }
```

1. 给当前工作区拍一个快照（包含你未提交的改动，**不动你的分支和暂存区**）；
2. 每个子步骤在 `.orcha/worktrees/` 下的独立 worktree 里同时开发；
3. 完成后在单独的集成 worktree 里依次合并，有冲突时你选择：让主工具解决 / 自己手动解决 / 终止；
4. 合并结果以"未提交改动"的形式应用回你的工作区，临时 worktree 和分支自动删除。

不是 git 仓库时自动改为依次执行。`.orcha/` 会被加入本地忽略（.git/info/exclude，不会提交）。

## 主控 + 子 agent

- orcha 是主控；每个被调用的 AI CLI 是子 agent，在你的项目目录里以真实进程运行，会加载它自己的 skill、插件、MCP 和 CLAUDE.md/AGENTS.md/GEMINI.md。
- `interactive` 步骤：终端交给子 agent 的 TUI，和直接用一样（斜杠命令、skill、提问都可用），输入 /exit 后回到主控。
- `agent` / `parallel` 步骤：后台运行，实时显示输出（Claude 会显示 🔧 工具/Skill 调用和费用）；拿不准时输出 [[ASK]]，主控停下来问你。
- `orcha skills` 查看各工具装了什么；步骤里用 `"use": [...]` 点名要用的能力，用 `"args": [...]` 追加该步的 CLI 参数。

内置工作流：`team`（完整流程：OMC 深度访谈 → 共识方案 → 拍板后自动执行，不带工作流名时默认使用）、`quick`（小改动/修 Bug）。
新增步骤类型 `interactive`、`loop`，通用字段 `when`、`use`、`args`、`ask`；`orcha stats` 查看工具表现。
**完整说明见《orcha 使用手册》。**

## 团队工作流（workflows/team.json）

| # | 步骤 | 工具 | 说明 |
|---|------|------|------|
| 1 | 需求访谈 / 规格整理 | claude（前台交互或自动） | 输出 `docs/orcha/SPEC.md` |
| 2 | 独立方案 + 共识循环 | agy + claude + codex | Planner / Architect / UX / Critic 多轮收敛 |
| 3 | **你拍板** | — | 可退回改方案或改需求规格 |
| 4 | 前后端并行实现 | claude + agy（worktree 并行） | 后端 ralph、前端按设计稿实现 |
| 5 | 验收与 GPT 审查修复 | claude + codex | 核对接口、修复高危问题 |
| 6 | 自动检查与交付汇报 | claude | 跑测试/构建并输出交付汇报 |

## 自定义分工

```powershell
orcha wf init team        # 复制到 项目/.orcha/workflows/team.json
```

改 `roles` 就能换人，不用动步骤：

```json
"roles": { "main": "@main", "analyst2": "agy", "longTask": "claude", "frontend": "gemini", "reviewer": "codex" }
```

工作流查找顺序：`项目/.orcha/workflows/` → `~/.orcha/workflows/` → 内置。新建文件即新工作流。

### 步骤类型

| type | 字段 | 作用 |
|------|------|------|
| `agent` | `role` 或 `tool`、`prompt`、`mode`(`read`/`edit`)、`timeoutMin` | 单工具执行 |
| `parallel` | `roles` 或 `tools`、`prompt` | 多工具同时执行同一提示（交叉验证） |
| `approve` | `review`: 被审步骤 id | 人工拍板 |
| `write` | `from`、`to` | 把某步输出保存成文件 |

提示词变量：`{{task}}` `{{feedback}}` `{{runDir}}` `{{steps.<id>.output}}` `{{steps.<id>.outputs.<工具>}}`。
`prompt` 可写成字符串数组（每项一行）。

## 工具调用方式与覆盖

内置调用方式（`src/registry.js`）：

| 工具 | 非交互命令 | 可改代码模式追加 | 恢复会话 |
|------|-----------|------------------|----------|
| claude | `claude -p --output-format stream-json --verbose` ← stdin | `--permission-mode bypassPermissions` | `--resume <id>` |
| codex | `codex exec --json --skip-git-repo-check -` ← stdin | `--full-auto` | `codex exec resume --json ... <id> -` |
| agy | `agy -p "去读提示词文件" --output-format stream-json` | `--mode accept-edits` | `--resume <id>` |
| gemini | `gemini --output-format stream-json` ← stdin | `--approval-mode auto_edit` | `--resume <id>` |
| opencode | `opencode run --format json "去读提示词文件"` | — | `--session <id>` |

各 CLI 版本更新可能改参数，可在 `~/.orcha/config.json` 覆盖，或加自定义工具：

```json
{
  "overrides": { "agy": { "promptVia": "stdin", "args": ["-p", "", "{{EDIT}}"] } },
  "custom": {
    "kimi": { "name": "Kimi CLI", "bins": ["kimi"], "args": ["-p", "{{PROMPT}}"], "promptVia": "file" }
  }
}
```

`promptVia`：`stdin`（最稳）/ `file`（长提示写文件，命令行只传一句短指令，规避 Windows 8191 字符限制和引号转义）/ `arg`。

## 已知问题

- **agy -p 在被程序调用（非 TTY）时**有已知的卡住/不输出问题（官方 issue #76、#318）。orcha 会关闭 stdin 并按 `timeoutMin` 超时杀进程。
  如果仍不行，把 `roles` 里的 agy 换成 `gemini`。
- 子 agent 报错、超时或没有输出时会停下来问你重试 / 忽略 / 终止（无人值守时直接终止），不会把报错当结果继续往下传。
- 第 5、6 步串行执行，避免两个工具同时改同一个仓库产生冲突。建议在 git 仓库里跑，方便回滚。

## 路线图（GUI）

核心逻辑（detect / config / runner）与 CLI 分离，GUI 只需做一层壳：
1. `runner.js` 改成事件发射（step-start / line / approve-request），CLI 和 GUI 各自订阅；
2. 用 **Tauri** 或 **Electron** 做桌面端：工具列表页、拖拽式工作流编辑器（roles 下拉选工具）、运行页（每个工具一个输出面板 + 拍板按钮 + Markdown 方案编辑器）。
