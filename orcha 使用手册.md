# orcha 使用手册

Nov 23, 2026 · @Morgan Lee

## 核心概念：主控 + 子 agent

orcha 是主控 agent，负责按工作流调度；它调用的每个 AI CLI（claude、agy、codex……）都是一个子 agent。子 agent 是真实的 CLI 进程，在你的项目目录里运行，所以会加载它自己的 skill、插件、MCP 和规则文件。

子 agent 有两种运行方式：

| 方式 | 步骤类型 | 你看到什么 | 怎么拍板 |
| --- | --- | --- | --- |
| 前台（交互） | `interactive` | 完整 TUI，和直接运行 `claude` / `agy` 一模一样，斜杠命令、skill、提问都可用 | 直接在 TUI 里和它对话；完成后输入 `/exit` 回到 orcha |
| 后台（自动） | `agent` / `parallel` | 实时输出；Claude 还会显示它调用的工具、Skill、费用 | 它拿不准时输出 `[[ASK]]` 问题，orcha 停下来问你，你的回答再交还给它 |

此外还有主控自己的拍板点（`approve` 步骤）：方案、审核结论等关键产出都要你通过、手改或提意见重做。

经验法则：需求不清、需要来回讨论的阶段用前台；方案明确后的编码、审核用后台。

## Windows 11 安装与首次使用

前提：Node.js 18 或更新版本；各 AI CLI 已安装，并且在交互模式下登录过一次。orcha 使用它们缓存的凭据。

1. 把 orcha.zip 解压到固定目录，如 `D:\tools\orcha`。
2. 在 PowerShell 中运行 `cd D:\tools\orcha`，然后运行 `npm link`。之后任意目录都能用 `orcha`。
3. 运行 `orcha detect` 扫描工具，会自动选主工具；用 `orcha main claude` 可以改。
4. 进入项目目录，先运行 `orcha run team --task "需求" --dry-run`，确认每步的调用命令，再去掉 `--dry-run` 正式运行。

Windows 上可能遇到的问题：

- PowerShell 提示“禁止运行脚本”：执行一次 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，或者用 `orcha.cmd`。
- 中文乱码：用 Windows Terminal；老式 CMD 先执行 `chcp 65001`。
- 不想全局安装：直接运行 `node D:\tools\orcha\bin\orcha.js <命令>`。
- 拍板时选 `e` 默认用记事本打开。想用 VS Code：`$env:EDITOR="code --wait"`。
- 建议在 git 仓库里运行：审核步骤靠 `git diff` 看改动，出问题也方便回滚。

## 桌面版（Windows 11）

桌面版和命令行用的是同一个引擎、同一份配置（`%USERPROFILE%\.orcha\`）和同样的工作流文件，两边可以混着用。

| 方式 | 怎么做 | 适合 |
| --- | --- | --- |
| 安装包 | 双击 `build-desktop.bat`，完成后在 `release\` 里运行 `*-nsis.exe`（安装版）或 `*-portable.exe`（便携版） | 日常使用；会创建桌面快捷方式 |
| 直接运行 | 双击 `run-desktop.bat` | 自己改了代码想马上试 |
| 网页版 | 双击 `web-ui.bat`，或运行 `orcha ui` | 不想装 Electron；界面完全相同 |

第一次构建要下载 Electron（约 100MB）和打包工具，脚本会问你是否使用国内镜像。打包时如果提示 "Cannot create symbolic link"，在 Windows 设置里打开“开发者模式”，或者用管理员身份运行脚本。

界面分五页：

- **运行**：选工作流、写需求、开始。左边是步骤时间线，紫色表示在等你；右边每个子 agent 一个日志标签页，实时显示输出和 🔧 工具/Skill 调用，每段都能打开它收到的提示词和它的输出。
- **工作流**：用下拉框换角色的工具，点步骤看提示词；改步骤用“编辑 JSON”。内置工作流保存时会另存到项目或用户目录。
- **工具**：检测、设主工具、查看每个 CLI 装了哪些 skill / 命令 / 插件 / MCP。
- **统计** 与 **设置**：同命令行的 `orcha stats` 和 config.json。

需要你参与时会弹窗：拍板方案（可以直接在弹窗里编辑再通过）、回答子 agent 的问题、确认是否执行某一步。窗口不在前台时，任务栏会闪烁并发系统通知。前台子 agent 会在一个新的终端窗口里打开真实的 claude 或 agy；你在那个窗口里对话，输入 `/exit` 关闭后 orcha 自动继续。如果窗口没有自己关闭，点“我已完成，继续”。

## 需求素材、产出物与运行记录

运行时可以附上需求素材，所有子 agent 都会先读素材再干活。桌面版在“需求”下方添加文件或链接，也可以直接拖进去；命令行用 `--file 文件` 和 `--link 网址`，都可以重复多次。

| 素材 | orcha 怎么处理 |
| --- | --- |
| Word / PPT / Excel | 复制一份，并转成同名 `.md` 文字（文件里的图片不提取） |
| PDF / 图片 / 文本 | 原样复制，子 agent 用自己的 Read 工具查看 |
| Confluence 链接 | 在“设置 → 集成”填了令牌后，自动拉取页面正文转成 Markdown。云版填邮箱加 API token，内网版只填个人访问令牌 |
| Figma 链接 | 有个人访问令牌时（“设置 → 集成”里填的优先，没填就用环境变量 `FIGMA_ACCESS_TOKEN` / `FIGMA_TOKEN`），把画板导出为 PNG 并提取界面文字；链接带 `node-id` 时只导出那个节点，最多 12 个画板 |
| 其他网页 | 抓取正文 |

**需求里写到的链接也会自动获取**：需求文字、需求里引用的本地文档（如 `G:\需求\PRD.md`，支持 .md / .txt / .docx）、上传文件转出的文字里出现的 Figma 和 Confluence 链接，不用再手动添加。普通网页链接不会自动抓。

直连失败或超时（比如需要走代理的网络）时，会改用系统自带的 curl 再试一次。curl 会读取 `HTTPS_PROXY` / `NO_PROXY` 代理设置，Node 自带的请求不会。

取不到的链接（没配令牌、需要登录、网络不通）不会让流程失败：链接会写进素材清单，并要求子 agent 用它自己的 MCP（比如 Figma、Atlassian MCP）去访问。注意 Claude 的官方 Figma 插件走 OAuth 登录，不读取 `FIGMA_ACCESS_TOKEN`，需要在交互式 claude 里运行 `/mcp` 登录一次；设置了环境变量时，素材清单会提示子 agent 改用令牌调 Figma REST API。素材保存在 `.orcha\runs\<时间>\inputs\`，清单是这个目录里的 `INDEX.md`。令牌只保存在本机的 config.json 里。

每次运行结束后会得到这些产出物，桌面版在“📄 成果”标签页和“记录”页里查看：

- **需求规格 / 需求定稿**：`docs/orcha/SPEC.md`。
- **实施方案**：`docs/orcha/PLAN.md`；team 工作流还有**设计稿** `docs/orcha/DESIGN.md`、**接口约定** `docs/orcha/API.md`，以及执行阶段按默认处理的问题清单 `docs/orcha/ISSUES.md`。
- **代码检查报告**：最后一轮审核的结果。
- **代码变更**：和运行前的工作区对比得到的完整 diff，不包含你运行前就有的改动；只在 git 仓库里生成。
- **提交与 Jira 回写**：开启“完成后”的提交或回写时生成，见“完成后自动提交与回写 Jira”。
- **需求素材**：上面的素材清单。

### 代码在项目文件夹之外：代码目录

项目文件夹也可以只用来存放运行记录和文档（比如一个空的工作区），真正的代码放在别的文件夹。这时把代码仓库加为**代码目录**：桌面版在“需求素材”下方点“＋ 添加目录”，命令行用 `--dir 路径`（可以重复多次），工作流里也可以写顶层或步骤级的 `dirs`。

- 子 agent 仍在项目文件夹里启动，但会被授权访问这些目录：claude 和 codex 追加 `--add-dir <目录>`。其他工具没有对应参数，只会在提示词里得知目录，运行时会提示“可能无权访问”。
- 每个后台步骤的提示词末尾会自动附上【相关代码目录】，列出这些目录和它们在运行前就有的未提交改动，避免审核时把旧改动当成本次改动。
- 代码目录是 git 仓库时，运行前后各拍一次快照，生成 `changes.<目录名>.diff` 产出物，只包含本次运行的改动。
- 代码目录本身不是 git 仓库（比如放了多个仓库的上级目录）时，会往下找 3 层子仓库。子仓库运行前不拍快照，只记录当前提交和未提交的文件；结束时只处理有新改动的子仓库，生成 `changes.<仓库名>.diff`。运行前就未提交的文件不算本次改动。
- 目录不存在时，运行一开始就报错。

要看某一步 agent 的输入和输出，在运行页点时间线上的那一步即可。弹窗左边是发给它的完整提示词，右边是它的输出，下方是你在这一步的回答和拍板。“记录”页能看到历次运行的同样信息，还能一键用同一个需求再跑一次。自己写工作流时，给步骤加 `"artifact": "名称"` 就会产生一个产出物。

### 继续执行失败的运行

“记录”页里状态为“失败”、“已停止”、“已中断（原因未知）”或“待拍板（`awaiting-approval`）”的运行有“继续执行”按钮，从停下的步骤接着跑，之前完成的步骤和它们的结果都保留。运行期间 orcha 每 60 秒更新一次 `run.json` 的 `updatedAt` 心跳，并在主动停止/应用退出/崩溃/超时/漂移/预算超限时写入 `stopReason`；程序被强制杀掉时，若记录不再处于当前进程活跃任务中且超过 5 分钟无心跳，会自动显示为“已中断（原因未知）”，同样可以直接继续执行：

- 失败的是单工具 `agent` 步骤，并且它留下了输出（比如活其实干完了、只是被判超时），可以选“采用它已有的输出，从下一步继续”，也可以选“重新执行这一步”。弹窗里能先查看那份输出。
- **循环子步精确续跑**：失败或中断发生在 `loop` 内部时，`run.json` 的 `ctx.loopState` 会记录具体停在“第几轮、哪一步”（例如第 2 轮 `critic`）。续跑直接从该轮次和该子步继续，不重跑前面已完成的子步（如第 2 轮的 `plan`），也不会覆盖轮次计数；缺少 `loopState` 的旧记录仍兼容退回从第 1 轮开始。
- **待拍板续跑**：无人值守下 AI 仲裁触发红线或未收敛升级为“待拍板（`awaiting-approval`）”时，当前任务释放并发槽不卡队列；人工审阅后在“记录”页点“继续执行”即可继续后续步骤。
- 拍板方式可以重新选，默认沿用原来那次运行的设置（定时任务跑出来的记录沿用定时任务的设置，续跑结果也会记进该定时任务的历史）。
- 结果续写到原来那条记录里：续跑产生的提示词和输出文件名带 `.c1`、`.c2`（第几次续跑），不会覆盖原来的；`run.json` 的 `log` 里有 `resumed` 记录。代码变更仍然以最初运行前的快照为基准，覆盖整个过程。
- 这个功能上线前产生的旧记录也能继续执行，但有两点限制：一是拍板时手改过的内容取不回，二是没有运行前快照，代码变更只记录续跑那部分，另存为 `changes*.resumed.diff`。
- 工作流文件在这期间改过、找不到原来的步骤时，不能继续执行，只能用同一个需求重新运行。

## 前后端并行开发（git worktree 隔离）

`team` 工作流里，后端和前端两个实现步骤会同时运行，各自在独立的 git worktree 里改代码，互不干扰：

1. 给当前工作区拍一个快照。快照包含你未提交的改动和新文件，但不动你的分支和暂存区。
2. 每个子步骤在 `.orcha/worktrees/` 下的独立副本里开发，需求素材也会带进去。子步骤产生的 OMC 状态目录 `.omc/` 不会被合并回来。
3. 都完成后，在一个单独的集成副本里依次合并。遇到冲突会弹窗让你选：让主工具解决、自己手动解决（可以点“打开文件夹”），或终止。
4. 合并结果以未提交改动的形式应用回你的工作区，临时副本和分支自动删除。

因为两边看不到彼此的代码，实施方案步骤会要求把接口定义写完整、把前后端要改的文件分开，尽量避免冲突。如果项目不是 git 仓库，会改为依次执行。`.orcha/` 会自动加入本地忽略列表 `.git/info/exclude`，不会被提交。

自己写并行组时，用 `{"type": "parallel", "isolation": "worktree", "steps": [ ... ]}`，组里只能放 `agent` 步骤。

## 同时运行多个任务

桌面版“任务”页里，每个任务单独选项目文件夹，可以连续提交多个任务。不同项目的任务同时运行；同一项目的任务自动排队，等前一个结束再开始，避免两个任务同时改一个工作区。这时“开始运行”按钮会变成“加入队列”。

- **上限**：同时运行的任务默认最多 3 个，在“设置 → 运行与后台”里改，范围 1–10。超出的任务排队，左侧任务列表会写明排队原因。
- **查看**：点任务列表里的任务，右边显示它自己的步骤、子 agent 日志和成果。状态有排队中、运行中、限额等待至 HH:mm、等你拍板、待拍板（`awaiting-approval`）、完成、完成（AI拍板）（`done-arbitrated`）、完成（未达标）、失败、已停止、已中断（原因未知）。
- **拍板弹窗**：会写明来自哪个项目和哪个需求，并有“查看这个任务”链接。如果你正在编辑别的东西，弹窗不会打断你：右下角会显示“N 个任务在等你拍板”，关掉自己的窗口或点这个提示后再依次弹出。
- **停止**：每个任务单独停止，排队中的任务可以取消。

## 定时任务

到点后，定时任务会自动提交成一个普通任务，排队和并发规则同上，在任务列表里带 ⏰ 标记。在桌面版“定时”页新建，或者在“任务”页填好需求后点“设为定时任务…”。

| 设置 | 可选项 |
| --- | --- |
| 什么时候执行 | 每天、每周几、每隔 N 小时（整点）、只执行一次、cron 表达式。保存前会预览接下来 5 次的执行时间 |
| 无人值守 | 自动通过所有拍板；子 agent 不发 `[[ASK]]`，按推荐方案直接执行并在交付说明列出假设；对 `bug-fix` 3.1 类技能确认门自动提取推荐选项并两段式授权续派（`jira-fix-bug` 批次若无授权路径则按技能规则只产出分析并标明原因）；需要你直接对话的步骤跳过；合并冲突交给主工具，两次解决不了就停止并保留 worktree |
| 等我拍板 | 到点开始执行；遇到拍板和提问会弹窗，并发系统通知等你处理 |
| 批量拆单（可选） | 勾选“按 Jira JQL 一单一 run 拆分”（`splitBy: "jira"` + `jql`）：到点时按 JQL 查询 Jira 单子，每单生成 1 个独立 run（需求自动附加“本次只处理 `<KEY>`”），同一目录由队列自动串行执行；0 单时不启动运行 |
| 完成后 | 可选自动提交、回写 Jira，随任务保存，见“完成后自动提交与回写 Jira” |

定时任务只在 orcha 运行时才会执行：

- **桌面版**：有定时任务或有任务在跑时，关闭窗口会留在托盘继续执行，从托盘菜单才能真正退出。在“设置 → 运行与后台”里打开“开机自动启动”，开机后会直接在托盘里运行。
- **命令行**：运行 `orcha scheduler`，没有界面，所有定时任务都按无人值守执行。
- 同一台电脑上只有一个 orcha 进程负责调度，不会重复执行。
- orcha 当时没开着而错过的执行：落后 10 分钟以内会补跑，更久的跳过，并在历史里记为“错过”。

命令行管理定时任务：

```
orcha schedule list
orcha schedule add --name "工作日巡检" --cwd D:\code\app --workflow quick --task "检查并修复 lint" --weekdays 09:00
orcha schedule add ... --daily 21:00 | --every 3 | --at 2026-11-25T09:00 | --cron "0 9 * * 1-5"   加 --wait 表示等我拍板；加 --split-jira --jql "<JQL>" 表示按 Jira 一单一 run 拆单；加 --branch [名称] / --commit / --jira 表示自动建需求分支 / 提交 / 回写 Jira
orcha schedule rm|enable|disable <id>
```

## 需求分支、完成后自动提交与回写 Jira

orcha 支持统一管理需求分支、完成后自动提交推送和回写 Jira，三项可独立组合。内置 `team` 工作流默认启用需求分支（`quick` 默认不启用，保持现有修 bug 流程兼容）。

### 怎么开

| 位置 | 操作 |
| --- | --- |
| 运行页 | 任务区复选框：“自动创建需求分支”（可选填分支名）、“完成后自动提交、拉取、推送”（可选“未达标时仅本地提交”）、“完成后回写 Jira” |
| 定时任务 | 新建或编辑定时任务的弹窗里有同样选项，随任务保存；`orcha scheduler` 按保存的设置执行 |
| 继续执行 | 续跑弹窗里有同样选项，默认沿用原运行的分支与收尾设置 |
| 命令行 | `orcha run <工作流> --task "需求" [--branch [名称] \| --no-branch] [--commit] [--commit-unmet \| --no-commit-unmet] [--jira]` |
| 记录页手动收尾 | 「记录」页详情点“建分支 / 提交”：对已结束、未达标、失败或中途停止的记录一键为改动仓库建需求分支、本地提交或推送 |

### 需求分支规则

- **分支名优先级**：拍板弹窗确认/修改的分支名 ＞ 启动时手动填写的分支名 ＞ 方案等步骤输出的 `[[BRANCH]]分支名[[/BRANCH]]` ＞ 自动按需求生成（默认 `feature/<编号>-<摘要>`，自动识别需求文本或 PRD 文件名中的编号，无编号时 `feature/<摘要>`）。
- **建分支时机**：
  - **单仓库 / 显式代码仓库**：在进入首个 `mode: "edit"` 步骤前（如方案拍板通过后）即从当前提交 `git checkout -b` 切出，避免中途失败或停止污染主干。
  - **多仓库上级目录（子仓库）**：为避免给大量无关仓库创建空分支，推迟到收尾阶段仅对**实际有本次改动**的子仓库按需派生同一需求分支。
- **安全边界**：
  - 仓库停在保护分支（默认 `master,main`）时自动派生；若已在其他非保护分支（例如修 bug 技能提前切好的 `test/V...`）且未显式指定覆盖分支名，保持原分支不动。
  - 在同提交上派生分支，保留全部工作区改动和运行前脏文件（脏文件仍会被排除在提交之外）。
  - 分离 `HEAD` 默认不自动切分支；显式指定的分支本地或远端已存在且指向不同提交时报错不强切；自动生成的分支名撞名时追加时间戳后缀。

### 什么时候执行

| 运行结束状态 | 需求分支 | 自动提交 / 推送 | 回写 Jira |
| --- | --- | --- | --- |
| 完成（`done`） | 是（若启用） | 是（若勾选 `--commit`，推送新分支） | 是（若勾选 `--jira`） |
| 完成（AI拍板）（`done-arbitrated`）：循环上限后由独立跨工具 AI 仲裁批准带风险通过 | 是（若启用） | 是（无论 `quick` 或 `team`，同 `done` 完整提交并推送） | 是（若勾选 `--jira`，同 `done` 完整回写并流转） |
| 完成（未达标）（`done-unmet`）：循环到上限仍未满足结束条件 | 是（若启用） | 开启“未达标时本地提交”时仅本地提交，**不推送** | 否 |
| 待拍板（`awaiting-approval`）：仲裁触发红线或未收敛，升级人工拍板 | 保留已切分支，待人工续跑 | 否（待人工拍板续跑完成后执行） | 否 |
| 失败、已停止、已中断 | 仅编码前已切的单仓库保留在新分支；其余可在「记录」页点“建分支 / 提交”补做 | 否（可在「记录」页补做） | 否 |
| `--dry-run` | 否（仅打印计划分支名） | 否 | 否 |

收尾失败只记录在 `post.md` 里并在界面提示，不改变运行的完成状态。勾选了却没能执行（没找到 git 仓库、没识别到编号、Jira 配置不全）时，时间线上收尾步骤也标为失败。收尾过程中点“停止”，运行记为已停止。

开启需求分支、提交或回写时，改代码的步骤提示词末尾会附上【完成后的收尾】：要求子 agent 不要自己切换/新建分支、不要自己提交推送或回写 Jira，并在最终回复末尾用 `[[JIRA]]` 清单列出处理过的单子：

```
[[JIRA]]
WUYE-123 已修复
WUYE-124 未修复：缺少接口耗时数据
[[/JIRA]]
```

续跑的记录如果缺少运行前快照（旧记录，或快照已被 git 清理），无法确定本次运行的全部改动，不自动提交、不回写 Jira。

### 自动提交（`--commit`）

每个 git 仓库（项目目录、每个代码目录，以及代码目录下有新改动的子仓库）分别处理：

- **提交哪些文件**：只提交本次运行改动的文件，与运行前的快照对比得到。任意层级的 `.orcha/`、`.omc/` 目录都不提交。文件名按字面匹配（`pages/[id].vue` 不会被当成通配符）。
- **运行前已有改动的文件**：跳过并告警，避免把你之前的改动带进提交。建议运行前先提交自己的改动。
- **暂存区有清单外的文件**：该仓库不提交。
- **提交身份**：使用你自己的 git 身份，不跳过 hook。hook 失败时撤销本次暂存，改动仍留在工作区。
- **提交说明**：要回写的 Jira 编号加摘要，多个编号合并为一次提交。只有一个编号且开启了回写 Jira 时，摘要用单子标题；否则用需求第一行。
- **运行中切换了分支**（只针对子仓库）：按当前分支上未提交的改动提交，并提示。

  示例：

  ```
  WUYE-123 列表分页错误
  WUYE-1 WUYE-2 修复导出问题
  ```

推送按下表处理：

| 情况 | 行为 |
| --- | --- |
| 当前分支在“保护分支”列表里（设置中可改，默认 `master,main`；清空时仍按默认） | 只本地提交，不拉取、不推送 |
| 分离 HEAD | 不提交 |
| 没有上游所在的远端（无上游时看 `origin`），或仓库里已有不是本次运行产生的未推送提交 | 不推送，提示你自行确认 |
| 分支有上游分支 | 先 `git pull --no-rebase`，再 `git push` |
| 分支没有上游分支 | `git push -u origin <分支>` |

- 拉取失败（冲突或合并提交被 hook 拦下）时，只要仓库还处于合并中就自动 `git merge --abort` 恢复原状，并停止推送。
- 永不使用 `--force`。不弹出凭据输入框：HTTPS 禁止交互输入；SSH 在你没有自己配置 ssh 命令时使用 `BatchMode`，凭据缺失直接报错。
- 提交最长等 10 分钟（含 hook），拉取、推送各最长等 5 分钟，超时报错；点“停止”会立即中断。

### 回写 Jira（`--jira`）

先在 **设置 → 完成后自动提交 / 回写 Jira** 里填写（字段 id 和状态名已有默认值，留空也按默认处理）：

| 设置 | 说明 |
| --- | --- |
| Jira 地址 | 如 `http://jira.example.local` |
| 用户名、密码 | 留空时读取环境变量 `JIRA_USER`、`JIRA_PASS`。密码只保存在本机 `config.json` |
| 项目前缀 | 如 `WUYE,ABC`。只识别这些前缀开头的编号；不填则不识别任何编号 |
| 原因分析字段 id | 默认 `customfield_12400`（Bug原因分析）。【问题原因】【解决方案】【影响范围】【预防措施】四段整体写入这一个字段，每个标题独占一行 |
| 影响的服务字段 id | 默认 `customfield_12700` |
| 回写后状态 | 默认“已解决” |
| 推送后状态 | 默认“开发联测” |

- **识别编号**：两个来源，都只认项目前缀开头的编号（如 `WUYE-123`）。一是需求文字，里面出现的编号**都会**被回写，只是参考的单子不要把编号写进需求；二是步骤输出里的 `[[JIRA]]` 清单，适合“处理我的待办 bug”这类需求里没有编号、由子 agent 自己查单子的情况。清单标为“未修复”的编号不回写（即使需求里写了）；同一编号以后面步骤（如修复步骤）的标注为准。
- **不回写的情况**：配置不全；没识别到已修复的编号；没找到 git 仓库；本次没有代码改动。

每个编号依次执行：

1. 读取 Jira 单子。
2. 主工具只读起草四段内容：【问题原因】【解决方案】【影响范围】【预防措施】，以及备注。依据是需求、各步骤的输出和代码 diff。
3. “影响的服务”由 orcha 实测生成，每行一条：`仓库名 分支名`。
4. 敏感信息拦截：内容含手机号、内网 IP、账号口令，或出现了 Jira 单子描述中的账号，命中则不回写这个单子。
5. 写入“原因分析”和“影响的服务”两个字段，添加备注评论，流转到“回写后状态”，然后回读校验。写入前的旧值备份到运行记录的 `jira/` 目录。单子已处于“回写后状态”或“推送后状态”（如返工修复）时不流转，不会被拉回。
6. 开启自动提交，且所有仓库都推送成功时，再流转到“推送后状态”；否则停在“回写后状态”。这一步失败时，`post.md` 会注明内容已回写，不要整单重跑，以免重复添加评论。

- **认证失败**：Jira 返回 401 或 403 时，立即停止所有 Jira 操作，不重试，避免账号被锁。
- **已知限制**：两个不同项目的任务如果通过“代码目录”共用同一个仓库并同时运行，先结束的任务可能会把另一个任务的改动一起提交。共用代码仓库的任务请不要同时开启自动提交。

> **注意**：工作流“完成”只表示审核通过，不代表做过功能验证。回写内容基于审核结论，请结合自己的验证结果再使用。

### 产物

运行记录目录下会生成：

- `post.md`：成果“提交与 Jira 回写”，列出每个仓库的提交和推送结果，以及每个编号的回写结果。
- `jira/<编号>.md`：回写的内容。
- `jira/<编号>.cause-backup.txt`、`jira/<编号>.service-backup.txt`：回写前的原因分析、影响的服务旧值。
- `run.json` 的 `post`（选项）和 `postResult`（结果）字段。
- 时间线上多一步“提交 / 回写 Jira”。

## 命令速查

| 命令 | 作用 |
| --- | --- |
| `orcha detect` | 扫描本机 AI CLI，记录路径和版本 |
| `orcha tools` | 查看已检测的工具，★ 为主工具 |
| `orcha main <工具id>` | 设置主工具 |
| `orcha skills [工具id]` | 列出各工具已装的 skill、斜杠命令、子代理、插件、规则文件、MCP 配置 |
| `orcha ask "问题" [--tool agy]` | 用主工具或指定工具快速问一句 |
| `orcha wf list` | 列出可用工作流 |
| `orcha wf show <名称>` | 查看工作流的角色分工、步骤、条件和循环 |
| `orcha wf init [名称]` | 把内置工作流复制到项目 `.orcha\workflows\` 便于自定义 |
| `orcha run <工作流> --task "需求"` | 运行工作流；也可用 `--task-file 需求.md` |
| `... --dry-run` | 只打印每步会怎么调用，不执行 |
| `... --dir 代码目录` | 项目文件夹之外、子 agent 需要读写的代码目录，可重复多次 |
| `... --yes` | 所有拍板点自动通过，子 agent 提问按它的推荐处理；子 agent 执行失败时直接终止 |
| `... --branch [名称]` | 停在保护分支时自动创建/切换到需求分支（不填名称自动生成 `feature/编号-摘要`）；`--no-branch` 关闭工作流默认建分支 |
| `... --commit` | 工作流完成后自动提交、拉取、推送（保护分支未建新分支时只本地提交；加 `--commit-unmet` / `--no-commit-unmet` 控制未达标时是否仅本地提交） |
| `... --jira` | 工作流完成后回写需求里的 Jira 编号（原因分析、影响的服务、备注，并流转状态） |
| `orcha stats [--days 30]` | 各工具/角色/步骤的次数、成功率、耗时、超时、追问、费用 |

拍板时的按键：`y` 通过 · `e` 手动编辑后通过 · `r` 写意见让 AI 重做 · `n` 终止。子 agent 提问时，直接输入回答；输入 `auto` 让它按自己的推荐决定。

## 子 agent 使用各自的 skill / 插件 / MCP

子 agent 会自动使用各自的 skill、插件和 MCP，orcha 不需要也不会替代它们。orcha 只是在项目目录里启动真实的 CLI，每个 CLI 会按自己的规则加载全局和项目级配置。

| 工具 | 会加载的能力（主要位置） |
| --- | --- |
| claude | `~/.claude/skills`、`.claude/skills`、`.claude/commands`、`.claude/agents`、已装插件（如 oh-my-claudecode）、`CLAUDE.md`、`.mcp.json` |
| codex | `~/.codex/skills`、`~/.agents/skills`、`~/.codex/prompts`、`AGENTS.md`、`~/.codex/config.toml` 中的 MCP |
| agy | Antigravity CLI 的插件、skill 和 MCP（`~/.gemini/antigravity-cli/`）、`GEMINI.md` / `AGENTS.md` |
| gemini | `~/.gemini/extensions`、`~/.gemini/commands`、`GEMINI.md`、`settings.json` 中的 MCP |

这些路径是 `orcha skills` 扫描的地方，属于尽力而为。CLI 版本变化后如有不对，可以在配置的 `overrides.<工具>.skillDirs` 里改。

三种用法，按控制力度从弱到强：

1. **自动触发**：什么都不配。子 agent 会根据任务自己决定是否用某个 skill，和你平时直接使用时一样。
2. **`use` 字段点名**：在步骤里写 `"use": ["deep-interview", "用 frontend-design skill 做界面"]`。orcha 会在提示词末尾加一段“建议用到以下能力；其他已安装的能力照常按需使用”，不会限制或关掉别的 skill。前台、后台都有效。
3. **斜杠命令开头**：`prompt` 以 `/` 开头时（如 `/deep-interview {{task}}`），`interactive` 步骤会原样作为第一条消息发给 CLI；后台 claude 步骤（提示词走 stdin）同样会直接进入那个 skill，team 工作流的后端步骤就是用 `/oh-my-claudecode:ralph` 开头。

还可以用步骤的 `args` 字段给这一步追加 CLI 参数，比如只在前端步骤挂一个浏览器 MCP：`"args": ["--mcp-config", ".mcp.frontend.json"]`（参数名以各 CLI 的 `--help` 为准）。

需要知道的限制：后台模式下，那些靠“弹出选项问你”来推进的 skill（比如深度访谈）没法把问题直接弹给你。这类 skill 请放在 `interactive` 步骤里用；后台步骤的问题走 `[[ASK]]` 协议交给你。后台运行 Claude 时，第一行会显示它加载了多少工具、MCP、skill 和插件，之后每次调用 Skill 或工具都会实时打印 `🔧 Skill xxx`，可以确认它确实用上了。

后台模式一轮结束进程就退出，等不到后台任务的结果。所以 orcha 启动后台 claude 时会设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`（子代理一律前台等待返回），并给所有后台步骤的提示词加上“最终回复必须是完整交付物本身”的约定。

## 内置工作流

内置两个工作流：`team` 把 oh-my-claudecode 的“深度访谈 → 共识方案 → ralph 执行”三段融进多工具分工，前后端在独立 worktree 里并行开发（不指定工作流名时默认使用它）；`quick` 用于小改动和修 Bug。用 `orcha wf show <名称>` 可以看到当前的分工。

内置工作流的审核循环按“确认 → 修复 → 审核”排列：第 1 轮只做审核（修复和确认因为还没有审核结论被跳过），之后每轮先按上一轮的审核意见修复，再重新审核。这样最后一次修复也一定会被审核，不会出现“改好了但没人复审，仍记为未达标”的情况。审核结论为 PASS 时循环结束；`quick` / `team` 最多修复 2 次（`max: 3`），仍未通过会按模式拍板。审核提示词要求只把能从代码确认的问题判为 FAIL，需要真实接口数据、浏览器实操等本次无法验证的事项列在【无法验证的风险】里，不影响结论。

- **team**（需要你的 Claude Code 装了 OMC）：
  1. **需求规格**：以 `/oh-my-claudecode:deep-interview {{task}}` 打开 Claude，你直接对话，访谈结果从 `.omc/specs/` 收集，保存为 `docs/orcha/SPEC.md`。无人值守时跳过访谈，由 Claude 根据需求和素材写规格并列出它的假设。
  2. **共识方案**（仿 ralplan，最多 3 轮）：
     - Gemini 先独立出一份方案并落盘到 `docs/orcha/PLAN-GEMINI.md`，不全文内联到后续提示词；
     - **第 1 轮**：Planner（Claude）全新会话写出 `docs/orcha/PLAN.md`、`DESIGN.md`、`API.md`（每份 ≤ 40KB、验收清单统一放在 `API.md`、版本号仅在文件头、禁止抄录源码），若发现 SPEC 存在口径冲突或遗漏则写入 `docs/orcha/SPEC-AMENDMENTS.md`；Architect（Claude）只在第 1 轮运行，完成架构核查并落盘代码事实索引 `docs/orcha/CODEFACTS.md`（每条带 `file:line`）；Gemini 审交互和文案（按 `fileHas('docs/orcha/PLAN.md', '无前端改动')` 按需触发）；Critic（GPT）对照 `SPEC.md + SPEC-AMENDMENTS.md` 审查，给每条意见打上 `【前端】`/`【后端】` 标签；
     - **第 2 轮起**：Planner / Design / API 改为就地编辑（`mode: "edit"` + `docsOnly: true`，不触发建分支），只输出《审查意见处理表》；Design 和 UX 复审仅在 Critic 含 `【前端】` 标签时触发；orcha 每轮结束自动保存 `docs/orcha/*.md` 快照并生成差量 `{{docDiff}}`，Critic 第 2 轮起做差量复审且新问题仅 P0 才阻断。
  3. **你拍板**：`gate-plan` 通过 `files` 直接展示磁盘最新文档（`PLAN.md`、`DESIGN.md`、`API.md`、`SPEC-AMENDMENTS.md`）和 Critic 结论。提意见时选退回到哪里：“改方案 / 设计稿 / 接口约定”会带着意见重跑共识循环；“需求理解有偏差”会先按意见修订 `SPEC.md`，再重跑共识循环。
  4. **自动执行**（拍板通过后不再打扰你）：Claude 以 `/oh-my-claudecode:ralph` 写后端，Gemini 写前端，在独立 worktree 里并行；然后 Claude 验收、GPT 审查和修复（`fix` 采用全新短会话 + `{{diff}}` + 调用链检查）、自动检查、交付汇报。执行中遇到的问题按默认处理，记录在 `docs/orcha/ISSUES.md`，汇报里单列。
- **quick**：claude 实现 → codex **分级门禁审核**（仅需求范围内 P0/P1 判 `VERDICT: FAIL`，P2 与无法验证风险不阻断；直接读取 `{{diff}}` 与实现方交付说明）→ 你确认；需要修复时 `fix` 采用**全新短会话**（去掉跨步会话续接），读取 `{{diff}}`、`.omc/jira-fix-bug/<KEY>/T1~T4` 分析文件并先列调用链/写入点再改代码。实现与修复步骤均声明了 `reviewedBy: "review"`，避免步内再重复派发对抗复审子代理。
- **循环上限与 AI 独立仲裁**（无人值守 / `autoAfter` 静默阶段）：当 `loop` 跑满上限仍未通过时，orcha 自动调用**异工具独立仲裁者**（新会话，禁止与作者同工具）审查剩余阻断项：
  - `APPROVE_WITH_RISKS`：将接受的风险与缓解措施写入 `docs/orcha/DECISIONS.md`，本次运行记为 **完成（AI拍板）（`done-arbitrated`）**，并照常执行完整提交、推送和 Jira 回写（`quick` 与 `team` 一致）；
  - `ONE_MORE_ROUND`：允许再修 1 轮（最多追加 1 次），仍未通过则升级人工；
  - `ESCALATE`：直接升级人工，记为 **待拍板（`awaiting-approval`）** 并释放并发槽，等你确认后从「记录」页继续执行；
  - **红线兜底**：阻断项命中资金/支付/退款/权限/鉴权/安全/删表/迁移/破坏性兼容等关键词，或存在未拍板的 `docs/orcha/SPEC-AMENDMENTS.md` 时，强制兜底升级为 `ESCALATE`，不允许 AI 自行放行。
- 自定义：`orcha wf init team` 复制到项目里，改 `roles` 换人，改 `steps` 换流程。用户自定义的工作流（包括自己保留的 `default`）放在项目 `.orcha/workflows/` 或 `~/.orcha/workflows/` 中仍可正常使用。

## 工作流 JSON 参考

一个工作流就是一个 JSON 文件：`roles` 决定谁干哪类活，`steps` 决定做什么。查找顺序为：项目 `.orcha\workflows\` → `%USERPROFILE%\.orcha\workflows\` → 内置。新建一个文件就多一个工作流。

顶层字段：`name`、`description`、`roles`（角色 → 工具id，`@main` 表示主工具）、`models`（角色或工具 id → 模型名，透传给 `modelArgs`）、`expectModel`（主会话期望模型名，用于漂移检测）、`budget`（默认步骤预算 `{ "maxTokens": ..., "maxRequests": ..., "warnRatio": 0.8 }`）、`askUser`（后台子 agent 是否可以向你提问，默认 true）、`dirs`（额外代码目录，相对路径以项目文件夹为基准，和运行时添加的代码目录合并）、`autoAfter`（顶层步骤 id，见下）、`branch`（默认需求分支配置：`{ "auto": true, "prefix": "feature/", "onUnmet": "local-commit" }`；步骤输出 `[[BRANCH]]分支名[[/BRANCH]]` 可建议分支名并在拍板弹窗确认）、`steps`。

`autoAfter`：这个顶层步骤（通常是方案拍板）通过后，进入**自动执行阶段**，之后不再打扰你：
- 后台子 agent 不再提问，提示词改为“按最合理的默认做法继续，记录到 `docs/orcha/ISSUES.md`”；
- `confirm:` 条件一律当作“否”，后面的 `approve` 自动通过；
- 循环到上限时接受现状，合并冲突交给主工具解决；
- 子 agent 执行失败时先自动重试一次，还失败才问你（这是故障，不是拍板）。

从这个阶段里“继续执行”失败的运行，仍然按自动执行处理。

### 步骤类型

| type | 必填字段 | 作用 |
| --- | --- | --- |
| `agent` | `role` 或 `tool`、`prompt` | 一个后台子 agent 执行。不写 type 时默认是它 |
| `parallel` | `roles` 或 `tools`、`prompt` | 多个后台子 agent 同时做同一任务，用于交叉验证。只能只读 |
| `interactive` | `role` 或 `tool`、`prompt`，可选 `output` | 前台子 agent，你直接对话；退出后收集结果文件 |
| `approve` | `review` 或 `files`，可选 `redo` | 你拍板。`review` 可以写成步骤 id 或数组；`files` 为磁盘文件路径数组（如 `["docs/orcha/PLAN.md"]`），配置后直接读取磁盘最新内容展示，可与 `review` 组合。`redo` 是退回点列表 `[{ "to": "步骤id", "label": "按钮文字" }]`，提意见时选退回到哪一步，退回目标必须和拍板步骤在同一层；不写时退回到被审步骤 |
| `write` | `from`、`to` | 把某步结果保存成文件。`from` 可以写成数组，取第一个有内容的步骤 |
| `loop` | `steps`、`until`，可选 `max`（默认 3） | 重复执行内层步骤，直到 `until` 为真；到上限时有人值守问你（再来一轮 / 接受现状继续 / 终止），无人值守/静默阶段由独立跨工具 AI 仲裁（`APPROVE_WITH_RISKS` 记 `done-arbitrated` / `ONE_MORE_ROUND` / `ESCALATE` 记 `awaiting-approval`） |

### 通用字段

| 字段 | 含义 |
| --- | --- |
| `id` / `title` | 步骤标识和显示名 |
| `prompt` | 提示词；写成字符串数组时，每项一行 |
| `mode` | `read`（默认）或 `edit`（追加该工具的改代码权限参数） |
| `docsOnly` | `true` 时表示该编辑步骤只改文档，不触发需求分支准备，也不追加代码收尾规则 |
| `reviewedBy` | 显式声明承担本步独立审查的外层步骤 id（如 `"review"`）。填写后向提示词追加审查归属与 `bug-fix 3.4` 降级条款，避免步内重复派发对抗复审子代理 |
| `model` | 步骤级显式模型名（优先级：`step.model` ＞ `wf.models[role/tool]` ＞ 工具配置 `model`），经工具的 `modelArgs` 展开传给 CLI |
| `expectModel` | 期望的主会话模型名（字符串或数组，支持子串匹配）。仅检查主会话消息（忽略子代理换模型）；有人值守漂移告警，无人值守立即终止并记 `stopReason: "provider-drift"` |
| `budget` / `maxTokens` / `maxRequests` | 步骤预算护栏（默认关闭）：`{ "maxTokens": 500000, "maxRequests": 80, "warnRatio": 0.8 }`。接近阈值（默认 80%）发出告警，超过硬阈值强制终止并记 `stopReason: "budget"` |
| `when` | 条件，不满足就跳过这一步 |
| `use` | 建议子 agent 使用的 skill / 命令 / MCP（不限制其他能力） |
| `expect` | 后台步骤的输出校验：`{ "includes": "必须出现的文字"（可为数组）, "minChars": 最少字数 }`。不合格时自动重跑一次并提醒它输出完整交付物，还不合格按执行失败处理，不会把进度说明之类的内容存成文档 |
| `args` | 这一步额外追加的 CLI 参数 |
| `ask` | 是否允许这一步向你提问，覆盖顶层 `askUser` |
| `maxAsks` | 最多追问几轮（默认 5），超过后让它按自己的推荐决定 |
| `timeoutMin` | 超时分钟数，超时后杀掉整个进程树 |
| `dirs` | 这一步额外需要访问的代码目录，和顶层 `dirs`、运行时代码目录合并 |
| `session` | 可选的跨步会话组名（如 `"dev"`、`"fix"`）。同一组内、工具和工作目录一致的后续步骤会续接前序 CLI 会话；不填时跨阶段默认全新会话隔离（仅同一步内的 `[[ASK]]` 追问、输出不合格重试、拍板退回重做会自动复用会话） |
| `output` | 仅 `interactive`：结果文件的通配路径，取本次会话中最新的一个；不写则要求子 agent 写入 orcha 指定的文件 |
| `promptAs` | 仅 `interactive`：`direct` 表示把提示词原样作为第一条消息（以 `/` 开头时自动如此） |

### when 条件

- `"confirm:要做前端吗？"`：运行到这一步时问你 y/n。
- 其他情况写表达式，可用：`has('步骤id','文字')`、`output('步骤id')`、`ran('步骤id')`、`changed('src/web/')`（git 工作区在该路径下有改动）、`fileHas('docs/orcha/PLAN.md','无前端改动')`（磁盘文件是否包含文本）、`fileExists('docs/orcha/SPEC-AMENDMENTS.md')`、`task`、`iter`（当前循环轮次）、`redo`（拍板时选的退回目标步骤 id，拍板通过后清空）。例如：`"!fileHas('docs/orcha/PLAN.md','无前端改动')"`、`"redo === 'spec-revise'"`。

### 模板变量

`{{task}}` 需求 · `{{feedback}}` 你在拍板时写的重做意见 · `{{steps.<id>.output}}` 某步的结果 · `{{steps.<id>.outputs.<工具>}}` 并行步骤中某个工具的结果 · `{{iter}}` 循环轮次 · `{{runDir}}` 本次运行记录目录 · `{{outFile}}` interactive 步骤的结果文件路径 · `{{diff}}` 相对运行前快照生成的代码 diff 文件路径 · `{{docDiff}}` 相对上一轮 `docs/orcha/*.md` 快照生成的文档差异文件路径。

### 子 agent 执行失败

后台子 agent 报错（比如 `API Error: 400`）、超时或没有输出时，orcha 不会把报错当成结果交给下一步，而是问你：`r` 重试 · `c` 忽略，把这次输出当作结果继续 · `n` 终止。无人值守时直接终止本次运行。你的选择会记在 `run.json` 的 `log` 里。

### ASK 协议（后台子 agent 向你提问）与会话复用

orcha 会在后台步骤的提示词末尾自动加上约定：遇到拿不准、且影响结果的问题，就停下来，只输出 `[[ASK]] … [[/ASK]]` 问题块，可以附上选项和它的推荐。支持会话恢复的 CLI 会记录 `sessionId` 到 `run.json`：
- **步内自动复用**：同一步内的多次 `[[ASK]]` 追问、输出不合格自动重试、拍板选 `r` 退回重做，默认直接续接原会话（只发你的回答/修改意见），避免重头读代码和重复消耗 Token。
- **跨阶段默认隔离**：访谈、并行需求理解、方案、实现、审查等跨阶段步骤默认各自新开会话，靠落盘文档和 `git diff` 交接，防止噪音污染或审查失去独立性。
- **跨步显式绑定**：只有在步骤上写了相同的 `"session": "<组名>"`（且工具和工作目录一致）才会跨步续接；如自定义工作流中需要连续修改的步骤。
- **失败兜底**：续接会话失败时自动丢弃旧会话，改用完整提示词开新会话重试一次，不影响流程执行。

并行步骤里多个子 agent 始终互相隔离，同时提问时会排队一个一个问你。审核类步骤建议设 `"ask": false`，让它直接给结论。

## 工具配置

配置文件在 `%USERPROFILE%\.orcha\config.json`。运行 `orcha detect` 会生成它；手工改动后再运行一次 `detect` 即可生效。

### 内置调用方式

| 工具 | 后台命令 | 改代码模式追加 | 恢复会话 | 前台交互启动 |
| --- | --- | --- | --- | --- |
| claude | `claude -p --output-format stream-json --verbose` ← stdin | `--permission-mode bypassPermissions` | `--resume <id>` | `claude "首条消息"` |
| codex | `codex exec --json --skip-git-repo-check -` ← stdin | `--full-auto` | `codex exec resume --json ... <id> -` | `codex "首条消息"` |
| agy | `agy -p "读取提示词文件" --output-format stream-json` | `--mode accept-edits` | `--resume <id>` | `agy -i "首条消息"` |
| gemini | `gemini --output-format stream-json` ← stdin | `--approval-mode auto_edit` | `--resume <id>` | `gemini -i "首条消息"` |
| opencode | `opencode run --format json "读取提示词文件"` | — | `--session <id>` | `opencode --prompt "首条消息"` |

claude 改代码时用 `bypassPermissions`：`-p` 模式下没有人点“同意”，用 `acceptEdits` 会把 git、node 等命令和工作目录外的操作全部拒绝。这个模式下 claude 可以不经确认执行任何命令（你在 Claude 设置里写的 deny 规则仍然有效），建议只在 git 仓库里使用，方便回滚。想收紧权限，可以在 `overrides` 里改 `editArgs`。

qwen、copilot、cursor 也在识别列表里，但它们的调用参数没有核实过。长提示词不会直接写在命令行里：要么走 stdin，要么写入文件后只传一句“去读这个文件”。这样可以避开 Windows 命令行 8191 字符的限制和引号转义问题。

### 覆盖内置工具：overrides

```json
{
  "overrides": {
    "codex": { "model": "gpt-5.4" },
    "claude": {
      "env": {
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "200000",
        "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "75",
        "CLAUDE_CODE_SUBAGENT_MODEL": "sonnet"
      }
    },
    "agy": { "promptVia": "stdin" }
  },
  "defaultTimeoutMin": 30
}
```

可以覆盖的字段有：`args`、`interactiveArgs`、`editArgs`、`dirArgs`、`modelArgs`（展开 `{{MODEL}}`，如 `["--model", "{{MODEL}}"]` 或 `["-m", "{{MODEL}}"]`）、`model`（工具默认模型名）、`sessionIdArgs`（前台交互步传给 Claude 用于用量回填）、`resumeArgs`、`resumeTemplate`、`env`（与内置 `env` 做深合并，保留 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，且**仅注入后台调用，不影响交互步**）、`promptVia`（`stdin` / `file` / `arg`）、`stream`（`claude-json` / `codex-json` / `agy-json` / `opencode-json` / `gemini-json` / `copilot-json`）、`skillDirs`、`path`（手动指定可执行文件）。占位符 `{{EDIT}}` 在 edit 模式下会替换成 `editArgs`，`{{MODEL}}` 在配置了模型时替换成 `modelArgs`，`{{PROMPT}}` 会替换成提示词或“读文件”指令，`{{DIRS}}` 会对每个代码目录展开一次 `dirArgs`（其中 `{{DIR}}` 换成目录），`{{RESUME}}` 在续接会话时替换成 `resumeArgs`（其中 `{{SESSION}}` 换成会话 ID）。自己改 `args` 时记得保留 `{{MODEL}}`、`{{DIRS}}` 和 `{{RESUME}}`。

### 同一个 CLI 配成不同模型：custom

```json
{
  "custom": {
    "claude-opus": {
      "name": "Claude 长任务", "bins": ["claude"],
      "args": ["-p", "--model", "opus", "--output-format", "stream-json", "--verbose", "{{EDIT}}", "{{DIRS}}"],
      "stream": "claude-json", "promptVia": "stdin",
      "editArgs": ["--permission-mode", "bypassPermissions"],
      "dirArgs": ["--add-dir", "{{DIR}}"],
      "interactiveArgs": ["--model", "opus", "{{EDIT}}", "{{PROMPT}}", "{{DIRS}}"]
    }
  }
}
```

配好后运行 `orcha detect`，就能在 `roles` 里写 `"longTask": "claude-opus"`。模型名换成你账号里实际能用的。要接入其他 CLI（比如 Kimi），也在 `custom` 里按同样的字段添加。

## 用运行记录和统计优化工作流

每次运行都会在项目的 `.orcha\runs\<时间>\` 下留下记录：`prompts\` 是发给每个子 agent 的完整提示词，`outputs\` 是各自的结果。文件名是 `<步骤>.<工具>[.i<循环轮次>][.r<第几次调用>].md`：循环第 2 轮起带 `.i2`、`.i3`，同一步追问或失败重试带 `.r1`、`.r2`，所以各轮各次都不会互相覆盖。支持 JSON 事件流的 CLI（claude / codex / agy / opencode / gemini 等）都会留一份事件流 `*.stream.jsonl`，自动记录会话 ID（`sessionId`）和归一化 Token（新增未缓存输入 / 缓存命中 / 输出 / 总计），方便排查与在「统计」页、`orcha stats` 和运行记录详情中查看；`*.stream.jsonl` 默认会过滤思考计数、心跳、进度等无用事件以减小日志体积，需要完整原始流时可在“设置 → 运行与后台”里勾选“完整记录原始事件流”（对应 `config.json` 的 `fullStreamLog`）。`run.json` 记录你的每次拍板、重做意见、回答、失败处理、被跳过的步骤，以及未达标的循环（`unmet`）。所有调用还会追加到 `%USERPROFILE%\.orcha\stats.jsonl`，供 `orcha stats` 汇总。开启“完成后”的提交或回写时，`run.json` 还会记录 `post`（选项）和 `postResult`（结果），见上文“完成后自动提交与回写 Jira”。

根据信号调整：

| 你看到的信号 | 怎么调 |
| --- | --- |
| 同一个拍板点反复选 `r` 重做 | 把你常提的意见写进那一步的 `prompt` |
| 某个角色的成功率低或经常超时 | 换工具（改 `roles`），或调大 `timeoutMin` |
| 追问次数多 | 需求阶段不够清楚：加 `interactive` 访谈，或把常见答案写进项目的 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` |
| 审核循环经常跑满上限 | 审核标准太严，或修复方不合适：对比各轮的 `review` 输出 |
| 小改动也要跑很久 | 另建一个精简工作流（实现 → 审核），或给重步骤加 `when: "confirm:..."` |
| 想对比哪个工具更适合某个角色 | 放进同一个 `parallel` 步骤跑同一任务，比较 `outputs\`（仅限只读任务） |

建议常备几个工作流，按任务大小选用：`quick`（小改动/修 Bug）、`team`（完整需求开发，前后端并行），也可按需在项目 `.orcha/workflows/` 里新增自定义工作流。

## 常见问题与已知限制

- **agy 后台运行卡住或没有输出**：`agy -p` 被程序调用时（非 TTY）有已知问题，见 Antigravity CLI 的 GitHub issue #76 和 #318。orcha 会关闭 stdin，并按 `timeoutMin` 杀进程。仍不行的话，可以把该角色改成 `gemini`，或者改用 `interactive` 步骤。
- **交互步骤退出后提示“没找到结果文件”**：子 agent 没有按约定写文件。可以选 `r` 重新进入并提醒它写入，选 `p` 手动指定文件，或选 `s` 跳过。
- **OMC 工作流**：`/deep-interview` 把规格写到 `.omc/specs/deep-interview-*.md`，orcha 会取本次会话里最新的那个文件。访谈结束后，OMC 会问你下一步（如进入 ralplan 或 autopilot）。要让 orcha 接管后续流程，就不要选这些，直接输入 `/exit`。
- **并行步骤不能改代码**：多个工具同时改同一个仓库会冲突，所以 orcha 会直接拒绝 `parallel` + `edit`。
- **前台模式的第一条消息不能带换行**：工具是 `.cmd` 启动时（npm 安装的 CLI 通常是），换行会被替换成空格。长内容会自动改成“读取提示词文件”。
- **费用统计**：只有 Claude 的事件流会返回费用；订阅制账号显示的是换算值，不是实际扣费。其他工具只统计次数和耗时。
- **模型/渠道漂移检测与操作约定**：`expectModel` 会监测主会话实际返回的 `message.model`（忽略子代理换模型）；但如果外部代理（如 CC Switch）切换了同名上游渠道且返回的模型名完全相同，事件流里不会留下切换痕迹（这是代理层的固有限制）。因此约定：**orcha 运行期间不要切换全局渠道**。
- **429 / 1308 周期限额自动等待**：当上游返回带重置时间的 429/1308 限额错误时，orcha 自动解析重置时刻（按本地 `+08:00`）、发出「限额等待至 HH:mm」状态、可随时手动停止，并在到点后用原会话 ID 续接恢复，不重跑已做过的工作。
- **没有回写 Jira**：先看运行开始时的提示（配置不全、没识别到编号），再看本次是否有代码改动、运行是否为“完成”或“完成（AI拍板）”。Jira 返回 401 / 403 时会停止所有 Jira 操作，检查用户名和密码后再运行。
- **已验证范围**：所有流程都在 Linux 上用模拟 CLI 测试过；尚未在真实 Windows 和真实 CLI 上跑过。第一次使用请先加 `--dry-run`，并用 `quick` 这类小工作流试跑。
