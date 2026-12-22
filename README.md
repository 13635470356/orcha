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
- **自动拆单（只拆 Jira，无预览确认）**：运行页、定时任务和命令行 `orcha run` 统一由同一入口自动判断“单次运行”还是“按批次一单一组运行”，不需要任何批量开关，也不需要写 JQL：
  - **判定规则**：未配置 Jira → 单次运行；没有目标单号且无收窄条件，或只有 1 个目标单号 → 单次运行（不发 Jira 请求）；收窄条件需**双信号**——含修复版本或经办人，且另有一个 Jira 语境信号（两者中的另一个、`状态：…`、文本含 `jira`，或单独出现已配置的项目前缀），所以「修复我的工作台页面 bug」「升级 xx 版本 3.4」不会误触发；**需求里写了 Jira 单号就只按单号处理**（参考/忽略语境里的不算），收窄条件不再生效：1 个单号 → 单次运行，≥2 个单号 → 按这些单号拆单，例如「修复我的 jira 单 WUYE-123」只处理这一张；没有单号且收窄条件成立 → 按条件发现。
  - **不启动或退回的情形**：发现结果有歧义/不完整 → 不启动并提示原因；发现单数超过上限（`autoBatchMaxIssues`，默认 20）→ 不启动，请收窄条件；只发现 1 单 → 单次运行；修复版本找不到 → 单次运行并告警；Jira 网络错误/超时 → 退回单次运行并告警；401/403 → 不启动；零结果 → 不启动（未发现待处理单）。定时任务遇到“不启动但需要人处理”时，该次记为「已暂停」并**停用该定时任务**（处理后在“定时”页重新打开开关）。
  - **只读全量发现**：显式单号（排除参考/忽略语境）、常见自然语言规则（经办人、修复版本按项目版本列表解析准确 ID、显式「状态：待办」等；默认排除已解决/开发联测/测试中/测试完成/已关闭/已取消），全分页 REST 核对（发现短页/总数漂移/缺失单号时不启动；401/403 立即停止）。
  - **确定性分组与依赖**：`blocks/is blocked by` 转为有向依赖图，强关联超 4 单保持完整不机械切分；分组固定为 `auto`、同分支串行。
  - **组间独立会话与仓库互斥**：每组独立 Job、独立 `runDir` 和全新 CLI 会话，初始实现不注入前组输出或 diff。全局共用仓库锁覆盖不同 `cwd`/worktree/进程与手动收尾。
  - **持久化恢复与执行发布分离**：清单原子写入 `.orcha/batches/<batchId>/batch.json`（含 `.bak` 恢复副本）。每组完成后一律本地提交形成检查点；全部组完成后做批次回归门禁，**没有配置测试命令时跳过回归，并在批次面板与发布说明标注「未做批次回归」**；之后统一推送（看 `--push`）并幂等回写 Jira。管理命令：`orcha batch list|status|resume|cancel|publish|waive|decide|release`。
  - **需拍板单只评论、跨批次扣留**：审核标为需拍板的单，发布时不回写、不流转，只在 Jira 上评论「待人工确认：原因」；这些单会被扣留，之后的批次不再重新规划它，直到该单在 Jira 上状态发生变化、所在组被 accept/drop，或你在批次面板对该单点「释放」（`orcha batch release <batchId> <单号>`）。已提交组里的需拍板单不在待拍板清单里，只能用「释放」：人工核对后即使 Jira 状态没变也不再扣留，已提交的代码不变。
  - **无人值守待拍板不阻塞**：某组需要人工拍板或失败时，改动另存为补丁并还原工作区（组状态 `deferred`），依赖它的组一起进入待拍板清单，其余组照常执行并发布，批次记为 `done-partial`；之后在批次面板或 `orcha batch decide <batchId> <组id> accept|rerun|drop` 逐组接受 / 带意见有人值守重跑 / 放弃。
  - **批次归档与删除**：已完成/已停止的批次可在面板逐个归档或「归档全部已结束」，归档后不再占用面板；先归档才能删除，删除不动运行记录、代码提交和 Token 统计。命令行为 `orcha batch archive|unarchive|delete`。
  - **历史记录剩余单补跑**：「记录」页支持按需点击「检查剩余 Jira 单」，按证据优先级识别未处理单子并排除正文参考单号，一键进入预览补跑。
- 同一台电脑上只有一个 orcha 进程负责调度（锁文件 `~/.orcha/scheduler.lock`），不会重复执行。orcha 没开着而错过的执行：10 分钟内补跑，更久的跳过并记录为"错过"。
- 命令行：`orcha schedule list`、`orcha schedule add --name 名称 --task "需求" --workflow quick --cwd 项目 --weekdays 09:00 [--wait] [--branch [名称] | --no-branch] [--push] [--jira]`、`orcha schedule rm|enable|disable <id>`。

## 需求分支、完成后提交 / 推送与回写 Jira

运行任务时可以按需开启需求分支、完成后拉取推送和回写 Jira（完成后一律先本地提交）（`team` 工作流默认开启需求分支；`quick` 默认不开启以兼容现有修 bug 流程）：

- **自动创建需求分支**（`--branch [名称]` / `--no-branch`）：仓库停在保护分支（默认 `master,main`）时，自动从当前提交派生需求分支（默认 `feature/<编号>-<摘要>`，不丢工作区改动）。单仓库在进入改代码步骤前即切换；多仓库上级目录在结束时仅对**实际有改动**的子仓库按需派生，不给无关仓库建空分支。方案步骤支持输出 `[[BRANCH]]分支名[[/BRANCH]]`，并在拍板弹窗确认/修改。
- **完成后提交、拉取、推送**：运行完成（`done` / `done-arbitrated` / `done-flagged`）后**一律先本地提交**，只提交本次运行改动的文件，按仓库分别处理（代码目录本身不是仓库时，处理它下面有新改动的子仓库）。勾选推送（`--push`；运行页「完成后拉取并推送（保护分支只本地提交）」，新建定时任务默认勾选）才会 pull / push；保护分支未建新分支时只本地提交，不推送。循环到上限由 **AI 独立仲裁拍板通过（`完成（AI拍板）` / `done-arbitrated`）** 时，无论 `quick` 还是 `team` 都会正常执行完整提交、推送和 Jira 回写；若审核产出 `[[JIRA]] <编号> 需拍板`（即使审核 `VERDICT: PASS`），或无人值守的非批次运行由 AI 仲裁升级人工但未触红线，均记为 **`完成（待拍板）` / `done-flagged`**：照常提交推送，被点名的单子只发 Jira 评论不回写不流转（按来源区分「AI 审核通过，但有事项待人工确认」或「AI 审核未通过，待人工确认」；仲裁点不出具体单子时全部回写原因分析但不流转并评论），并在 `post.md`「特别注意」中列出；循环未通过且未仲裁（`完成（未达标）` / `done-unmet`）时只做本地提交（不推送、不回写 Jira）。旧版 `post.commit` 会自动映射为 `push`。
- **单次运行待拍板人工确认与增量承接**：运行进入 `完成（待拍板）` / `待拍板` 时自动零费用沉淀结构化拍板上下文（拍板内容详情、相关功能/影响范围、已定位代码文件与前置提交，并生成 `decision-handoff.md`）；记录页顶部「待人工确认」面板直接展示上述上下文，支持 3 种拍板选择（也可命令行执行 `orcha run decide <runId> <单号> accept|rerun|dismiss [--note "确认意见"] [--relocate] [--impl-model sonnet|opus]`）：
  - **认可并回写 Jira**（`accept`）：复用本次已提交/推送的改动与你的确认结论，自动起草并幂等补写 Jira（已推送同步流转到推送后状态）；
  - **带意见继续修改**（`rerun`）：默认复用前序定位结论与代码文件、跳过 `locate` 重复定位复现，直接按拍板意见进入 `impl` 增量修改（弹窗可取消勾选强制重定位、可选覆盖实现模型如 `opus`，默认沿用 `sonnet`，并自动继承原分支；普通已完成记录详情页同样提供「带意见增量修改」入口）；
  - **标记已处理**（`dismiss`）：仅关闭待确认标记，不写 Jira、不改代码。全部单子拍板完毕后记录自动恢复为「完成」。
- **审核反驳与防复读闭环**：`quick` / `team` 的修复与修订步骤会先独立核实审核意见，未采纳项必须附代码/需求依据写进回应表；复审步骤会自动看到修复方回应并核查反驳——核实成立即记入【已撤回/接受未采纳】关闭、严禁复读，业务口径分歧转【需拍板】不判 FAIL；零改动但给出明确反驳时，引擎每循环放行 1 次复审让审核方复核。
- **完成后回写 Jira**（`--jira`）：把需求里的 Jira 编号，以及子 agent 在 `[[JIRA]]` 清单里标为“已修复”的编号对应的单子，写入原因分析、影响的服务和备注，并流转状态；不勾推送时照常回写，但不流转到“推送后状态”。需先在“设置 → 完成后自动提交 / 回写 Jira”里填写 Jira 地址、账号和项目前缀（字段 id 和状态名已有默认值）。
- **记录页一键收尾**：对于已结束、未达标、失败或中途停止的运行记录，可在桌面/网页版「记录」页点击**「建分支 / 提交」**，批量为有未提交改动的仓库统一创建需求分支并选择仅本地提交或推送。

```powershell
orcha run team --task "需求：WUYERE-15670 合同按月递增" --push
orcha run quick --task "WUYE-123 列表分页错误" --push --jira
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
- **限额等待与异常状态**：命中上游 429/1308 周期限额时自动等待至重置时间（显示「限额等待至 HH:mm」）并用原会话续接；网关 5xx / `No available accounts` 等临时故障退避后续接原会话（重试用尽也保留原会话，续跑时续接），步骤中途失败后续跑也续接被中断的会话，不从零重跑；重置时间超过 `quotaMaxWaitMin`（默认 60 分钟）时停止并记 `stopReason=quota`（批次暂停），到点后继续执行；进程意外断开超过心跳超时会标为「已中断（原因未知）」。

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

内置工作流：`team`（完整流程：OMC 深度访谈 → 共识方案 → 拍板后自动执行，不带工作流名时默认使用）、`quick`（小改动/修 Bug，两段式：Opus 定位复现 → Sonnet 实现 → 审核/修复循环，见下）。
新增步骤类型 `interactive`、`loop`，通用字段 `when`、`use`、`args`、`ask`；`orcha stats` 查看工具表现（含「上下文峰值」「大输出(>8KB)」两列，用来发现上下文膨胀）。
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

## 快速工作流（workflows/quick.json）

两段式缺陷修复，把“贵而准”的定位和“便宜而稳”的实现分开：

| # | 步骤 | 工具 / 模型 | 说明 |
|---|------|------|------|
| 1 | `locate` 定位与复现 | claude Opus | 只定位、复现并把 T1–T3 落盘到 `.omc/jira-fix-bug/<KEY>/`，不改业务代码（`guardNoCodeChange` 守卫会把 `.omc` / `.orcha` 以外的改动还原）；预算只计主会话 120 次请求，用尽后强制交卷；结论必须写明「选定方案」 |
| 2 | `impl` 实现 | claude Sonnet | 按定位结论的「选定方案」修改，只跑编译与相关测试并重走复现路径 |
| 3 | 审核 / 修复循环（最多 3 轮） | codex 审核；`fix` Sonnet 于第 2 轮、`fix-opus` Opus 于第 3 轮起 | 审核【需拍板】不判 FAIL；实现方与审核方都无法复现的条目也列【需拍板】；累计的 `[[JIRA]]` 需拍板 / 未修复只会让回写**降级**，不会升级为已修复 |

`quick` 的 claude 步骤默认**精简启动**（`"lean": true`）：不加载 OMC、superpowers、LSP、Figma 等插件以减少每次请求的上下文，实现/修复步骤保留 Playwright。某一步需要完整环境时，把该步骤的 `lean` 写成 `false`。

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

提示词变量：`{{task}}` `{{feedback}}` `{{handoff}}`（拍板/增量承接上下文） `{{runDir}}` `{{steps.<id>.output}}` `{{steps.<id>.outputs.<工具>}}` `{{steps.<id>.blockers}}`（只取审查的【必须修改】段并附全文路径）。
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
