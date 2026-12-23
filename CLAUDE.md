# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概述

orcha：本机 AI 编程 CLI 编排器。识别本机的 claude / codex / agy / gemini / opencode 等 CLI，按 JSON 工作流让它们作为子 agent 分工协作（需求理解 → 方案 → 人工拍板 → 编码 → 审核 → 修复）。三种前端共用同一引擎：命令行、Electron 桌面版、浏览器网页版。

- 纯 ESM（`"type": "module"`），Node.js ≥ 18，**运行时零依赖**；`electron` / `electron-builder` 只是打包用的 devDependencies。不要引入运行时依赖（如 Word/Excel 解析是 `src/inputs.js` 里手写的 zip 读取）。
- 面向用户的文案、注释、提示词全部是中文。
- 用户文档：`README.md`（概览）、`orcha 使用手册.md`（工作流 JSON 字段、when 条件、模板变量、ASK 协议、工具覆盖的完整参考）。改动工作流语义或命令时要同步这两份文档。

## 常用命令

源码直接运行，自带零依赖回归测试和真实流回放脚本：

```bash
node test/batch.test.mjs                          # 零 JQL 发现、分组依赖、仓库锁、同分支/独立分支批处理、恢复、发布与统计测试
node test/branch.test.mjs                         # 分支预检（需求分支解析、逐仓库切换）、定位后仓库闸门、空 diff 跳过审核测试
node test/session-token.test.mjs                  # 流解析、会话复用、续跑、仲裁、限额、预算、env 深合并等核心单测
node test/post.test.mjs                           # 分支/提交/推送/Jira 回写、AI 拍板收尾、需拍板单降级、定时任务 post 规范化集成测试
node test/related.test.mjs                        # 关联问题：清单解析与存储、不影响完成、仲裁转记、逐条拍板测试
node test/replay.mjs                              # 回放历史真实 *.stream.jsonl 核对 ok 与 Token 增量口径
node bin/orcha.js detect                          # 扫描工具，写入 ~/.orcha/config.json
node bin/orcha.js wf show team                    # 查看工作流分工（校验 JSON 是否能解析）
node bin/orcha.js run quick --task "..." --dry-run   # 只打印每步会调用什么，不真正执行子 agent
node bin/orcha.js ui [--port 7788] [--no-open]    # 网页版（127.0.0.1 + 随机 token）
npm start                                         # Electron 桌面版（= run-desktop.bat）
npm run dist                                      # 打包 Windows nsis + portable 到 release/（= build-desktop.bat）
```

设置 `ORCHA_HOME`（兼容旧版 `AIFLOW_HOME`） 环境变量可把配置/定时任务/统计目录从 `~/.orcha` 换到别处，用于隔离测试。

## 架构

```
bin/orcha.js ─► src/cli.js ──────────────┐
desktop/main.js (Electron IPC) ─┐         │
desktop/server.js (HTTP + SSE) ─┴► desktop/api.js ─► src/jobs.js (JobManager) ─┐
                                                                               ▼
                                                      src/runner.js  runWorkflow(wf, {ui, ...})
                                                       ├─ src/proc.js   启动子进程/超时杀进程树
                                                       ├─ src/git.js    worktree 快照/合并/patch；收尾提交/pull/push
                                                       ├─ src/branch-preflight.js 开跑前分支检查与切换
                                                       ├─ src/inputs.js 需求素材(docx/pptx/xlsx/Confluence/Figma/网页)
                                                       └─ src/postrun.js 完成后收尾：自动提交推送 + src/jira.js 回写 Jira
```

### 引擎与 ui 适配器（关键抽象）

`src/runner.js` 与界面无关，所有显示和交互都通过传入的 `ui` 对象：`ui.event(type, data)` 推送事件（含 `quota-wait`），`approve / answer / confirm / choose / pickFile / interactive / defer` 是 async 交互。文件头注释是这个契约的权威说明。三个实现：
- `src/ui-cli.js`：终端版。
- `desktop/api.js` 的 `makeUi(job)`：把事件推成 `run:event`，交互变成 `ui:request`，等界面通过 `ui:respond` 回填（`pending` Map 按请求 id 关联）；`defer` 写入状态并释放并发槽位而不阻塞等待。
- `orcha scheduler` 里的无人值守适配器：自动通过拍板、ASK 回 `'auto'`、`defer` 记录日志并结束本次运行。

新增交互类型时，三处都要实现，并在 `desktop/renderer/app.js` 里处理对应的 `ui:request` kind。

### 桌面版 / 网页版共用一套 API

`desktop/api.js` 的 `createApi({ send, platform })` 暴露 `api.call(channel, ...args)`（channel 如 `run:start`、`wf:save`、`sched:list`），传输层无关：
- Electron：`ipcMain.handle('api')` + `preload.cjs`（只放行白名单推送 channel：`run:event`、`job:update`、`ui:request`、`ui:cancel`、`sched:changed`、`sched:log`）。新增推送 channel 必须加到 preload 白名单。
- 网页：`server.js` 把 `POST /api/<channel>` 转给同一个 `api.call`，推送走 SSE `/events`，`ui:request` 会缓存以便刷新后补发。
- `desktop/renderer/app.js` 是无框架原生 JS，开头根据 `window.orcha` 是否存在选择 IPC 或 HTTP 传输。`platform` 对象提供原生能力（选文件夹、通知、托盘），网页模式缺省其中多数。

### 多任务与定时

- `src/jobs.js` `JobManager` + `src/batch-orchestrator.js` `BatchOrchestrator`：同一项目目录及同一真实 git 仓库（通过 `src/repo-lock.js` 跨 `cwd`/worktree/进程互斥）串行排队，不同项目并行，总并发 `config.maxConcurrent`（默认 3）。运行页 `run:start`、CLI `orcha run`、定时任务统一先调 `BatchOrchestrator.autoStart` 判定 single / batch / none（需求里写了目标单号就只按单号处理：1 个单次、≥2 个按单号拆单，收窄条件不生效；没有目标单号时看收窄条件 `batch.hasNarrowingFilters` 双信号；上限 `autoBatchMaxIssues` 默认 20；歧义/401 不启动且定时任务记 `paused` 并停用；网络错误退回单次）；批次无测试命令跳过回归并标注「未做批次回归」；组结果 `flagged` 单发布时只评论、跨批次扣留（`heldKeys`；Jira 状态变化、所在组 accept/drop 或 `releaseFlagged` 释放后解除）。三端共用批次编排（`src/batch.js` 零 JQL 发现/分组依赖/校验/历史剩余单提取、`src/batch-state.js` 原子清单持久化 `.orcha/batches/<batchId>/batch.json` 与服务端计划存储）。停止任务通过 `AbortController` 的 `signal` 传进 runner。
- `src/schedule.js`：自带 cron 解析；`~/.orcha/scheduler.lock` 保证一台机器只有一个进程调度（桌面版、`orcha ui`、`orcha scheduler` 互斥）。

### 工作流执行模型（runner.js）

- 步骤类型：`agent`、`parallel`（多工具同提示交叉验证；或 `steps` + `isolation: "worktree"` 多步骤在独立 git worktree 里并行改代码再合并）、`interactive`（把真实 TUI 交给用户，桌面版在新终端窗口打开）、`approve`（支持 `review` 和/或 `files` 从磁盘读取）、`write`、`loop`（`until` + `max`）。
- `when` / `until` 是 JS 表达式，经 `new Function` + `with` 在 helpers 上求值：`task`、`iter`、`redo`、`output(id)`、`has(id, text)`、`ran(id)`、`changed(prefix)`、`fileHas(path, text)`、`fileExists(path)`；`confirm:...` 前缀表示问用户（无人值守时视为 false）。
- 模板 `{{task}}`、`{{feedback}}`、`{{iter}}`、`{{runDir}}`、`{{outFile}}`、`{{diff}}`、`{{docDiff}}`、`{{steps.<id>.output}}`、`{{steps.<id>.blockers}}`（`extractMustFix` 截取【必须修改】段 + 全文落盘路径，找不到时注入全文）、`{{steps.<id>.outputs.<工具>}}`；`prompt` 可为字符串数组。
- 角色与模型解析：`resolveTool`（`roles` 映射 → `@main`）；`resolveModel` 按 `step.model` → `wf.models[role/tool]` → `def.model` 经 `modelArgs` 传入；`expectModel` 对主会话（`!parent_tool_use_id`）做模型漂移校验，无人值守漂移记 `stopReason='provider-drift'` 终止。
- Token 与费用统计口径（`src/stream.js` + `src/runner.js`）：Claude 优先读 `result.model_usage_since_last_result` 增量（旧版 CLI 退回 `modelUsage` 与前序 `prevCum` 做差）；中断无 `result` 时按全部 `assistant` 消息（含子代理）`message.id` 去重累加并标 `partial: true`，流内 usage 全 0 时回退读 `~/.claude/projects/<encoded>/<sessionId>.jsonl`；交互步用 `--session-id <uuid>` 事后只读回填用量；续接会话回填 jsonl 时按 `sinceMs` 只计本次调用；stream 另计 `mainRequests`、`peakContext`、`toolOutputs` 写入 call 与统计行；Codex 瞬态重连 `Reconnecting... N/M` 降级为告警，`turn.completed` 判成功。
- 续跑与状态语义：`run.json` 维护心跳 `updatedAt` 和 `stopReason`（`user-stop` / `app-exit` / `crash` / `timeout` / `provider-drift` / `budget` / `quota`），历史列表优先以 `JobManager` 活跃集合判定真正在跑，否则 5 分钟无心跳标为「已中断（原因未知）」。`loop` 内失败时 `ctx.loopState[loopId] = { iter, stepId }` 精确记录停下的轮次与子步，续跑直接从该子步继续（兼容无 `loopState` 的旧记录）。
- 无人值守、限额与 AI 仲裁：无人值守注入安静规则（不发 `[[ASK]]`）并对 `bug-fix` 3.1 类技能确认门做两段式按推荐授权重派（`skillGate:false` 关闭）；步骤预算按步累计，`budget.scope:"main"` 只计主会话请求，`budget.wrapUp` 超限后续接同会话强制交卷一次；`guardNoCodeChange` 步骤结束时把 `.orcha`/`.omc` 以外的改动 `git restore --worktree` 还原到步骤开始快照；edit 步注入「基线保护」禁止子 agent pull/切分支/commit；审核类步骤的 `[[JIRA]]` 需拍板/未修复累积到 `ctx.jiraHolds`，`collectJiraKeys` 只降级；续跑时起点前缺失的顶层 agent 步骤先补跑；命中 429/1308 限额时解析重置时间、发 `quota-wait`、可中断睡眠后用原会话续接（重置时间超过 `quotaMaxWaitMin`，默认 60 分钟，则停止并记 `stopReason=quota`，批次暂停）；`loop` 第 2 轮起若审核前 diff 哈希与上一轮相同（`ctx.loopState[loopId].diffHashes`）判定无进展，直接按到达上限处理；`loop` 达上限进入无人值守/静默仲裁时，由异工具独立仲裁者给出 `APPROVE_WITH_RISKS`（写 `docs/orcha/DECISIONS.md` 并记 `status='done-arbitrated'`）/ `ONE_MORE_ROUND`（最多额外 1 轮）/ `ESCALATE`（红线关键词或存在 `SPEC-AMENDMENTS.md` 强制升级，记 `status='awaiting-approval'` 并释放并发槽，支持续跑；例外：`autoApprove` + 非批次 + 代码循环 + 未触红线时记 `env.flagged` 并以 `status='done-flagged'` 照常收尾）。接口临时故障（`isTransientError`：5xx / `No available accounts` / 连接重置）退避后续接原会话；重试用尽（`lastTransient`）不走 resume-fallback 丢会话：无人值守（`unattended`，含 `quiet` 自动阶段）直接抛错由 catch 打 `interrupted`（log 记 `transient-exhausted`），有人值守选「重试」仍以 `transient` 续接；Claude 合成的 `<synthetic>` / `is_api_error_message` 消息不参与 `models` 统计与漂移判定；`callTool` 中途抛错时给本次会话打 `sessions[stepKey].interrupted`，续跑（`env.resumedRun`）该步时以 `continue` 提示续接。
- 分支预检（`src/branch-preflight.js`，不调用模型）：`parseTaskBranches` 解析需求分支（通用 / 按仓库 / 矛盾；拿不准的写法记入 `candidates`，由 `checkCandidates` 用远端分支列表核对：真有这个分支、或带日期却哪里都没有才停下，绝不自动采用；已确定在用的分支不再问；不要再靠加正则判断），`prepareTaskBranches` 逐仓库 ls-remote → fetch → switch → ff-only，状态 `ready` / `create`（仅 `post.branch` 显式填的新分支）/ `unavailable`；`blocked` 非空则整次不启动。批次在 `startBatch` 持锁后、拍 `repoSnapshots` 前执行（抛 `branchBlocked`，`autoStart` 返回 `skipOnly`，定时任务记 `skipped` 不停用），结果存 `manifest.branchPlan` 并经 `batch.branchPlan` 传给 runner；单次在交接上下文与素材落盘之后、`takeBaselines` 前执行，存 `run.json.branchPlan`；增量重跑经 `handoff.branches` 按仓库沿用前序分支（`inheritRunPost` 此时不继承单个分支）。`markBaselines` 把结果写成 `baseline.targetBranch` / `branchBlocked`，收尾提交据此核对（有改动落在不可用仓库时所有仓库都不提交）。步骤字段 `repoGate` 解析 `[[REPOS]]`，全部受影响时抛 `awaitingApproval` + `branchBlocked`（`next` 指向下一步），批次组记 `deferred.kind='branch'`；拍板重跑经 `_inheritLocate` 沿用定位。`skipWhenNoDiff` 空 diff 不调用审核（`hasCodeChanges` 会核对运行前脏文件的 `preStat`）。
- 完成条件与关联问题（`src/related-issues.js`）：代码审核只因「任务没完成」或「本次引入」判 FAIL，其余写进 `[[RELATED]]` 清单（标记须独占一行），`recordRelatedIssues` 存到 `<runDir>/related-issues.json`（不放 `run.json`：续跑时会被整体重写）；同一步骤以最新累计清单替换未拍板条目，已拍板的保留。它不参与状态判定、`jiraHolds` 和批次扣留；提取阻断项、待拍板内容、起草 Jira 材料前都要先 `stripRelatedBlock`，否则会误触红线关键词。`decideRelatedIssue`（API `run:decideRelated`、CLI `orcha run related`）的 fix 新开运行：`skipLocate:false`、默认 `jira:false`，问题详情写成素材文件传入而不写进需求（依据里常有分支名，会被 `parseTaskBranches` 当成目标分支）。独立分支批次的组运行目录会随 worktree 清理，`_applyGroupResult` 用 `preserveRelatedRun` 另存到项目 runs 目录；`statusView.relatedIssues` 供批次面板使用。
- 交付类拍板意见（`src/delivery.js`）：`isDeliveryOnlyNote` 只在意见每一句都符合固定交付句式时为真，`decideFlaggedIssue` 的 rerun 此时不启动任务，直接 cherry-pick → 推送 → `publishBatchJira`（返回 `action='deliver'`）；目标分支取意见 > 需求 > 原提交所在分支，绝不用仓库碰巧停着的分支；`failures` 非空时不写 `decided` 并抛错，可重试。要求推送但没推上去的单子一律 `noTransition`，批次记 `awaitingPush`，补推后再流转。
- 完成后收尾 `post: { push, jira, autoBranch?, branch? }`（`postrun.normalizePost` 统一规范化，旧 `commit` → `push`；运行页/定时任务/续跑/CLI `--push --jira` 透传到 `runWorkflow`）：`status` 为 `done` / `done-arbitrated` / `done-flagged` 且非 dry-run 时一律本地提交，`push` 时再拉取推送（不推送时 Jira 回写但不流转到推送后状态）；`done-unmet` 只本地提交、不推送不回写。`docsOnly: true` 的编辑步不触发建分支与代码收尾规则。提交清单 = 运行前快照到收尾快照的差异 − 快照时已脏文件 − `.orcha`/`.omc`。收尾失败不改变完成状态，结果写进 `post.md` 和 `run.json.postResult`。`done-flagged` 时 `collectJiraKeys` 还解析仲裁输出里的 `KEY 需拍板：原因`：被点名单只 `J.addComment` 不回写不流转；点不出具体单时全部 `updateFix(..., { noTransition: true })` 并评论。
- 批次归档与删除（`setArchived` / `archiveFinished` / `deleteBatch`）：`archived` 只是显示标记，`planBatch` 扣留 `heldKeys` 仍读已归档清单；删除清单会解除扣留，所以 `_deleteBlock` 要求先归档且没有未拍板的 flagged 单、没有残留 worktree（空目录不算）；恢复执行/豁免/补发布会清除 `archived`；`cancelBatch` 拒绝取消其它存活进程正在执行的批次。
- 批次待拍板（`batch-orchestrator.js`）：`manifest.autoApprove` 时组结果为 `awaiting-approval`/`failed` 由 `_deferGroup` 用 `G.parkFiles` 把改动存成补丁 + `refs/orcha/parked/...` 并还原文件，组记 `deferred`，下游 `blocked` 组带 `waitingDecision`；其余组继续，结束时 `pendingDecisionGroups` 非空则批次记 `done-partial`。`decideGroup`（API `batch:decide`、CLI `orcha batch decide`）处理 accept（恢复补丁提交）/ rerun（有人值守重跑）/ drop，成功后再进 `_runBatchLoop` 跑剩余组并幂等发布。
- 运行产物写到 **目标项目** 的 `.orcha/runs/<时间戳>/`（`prompts/`、`outputs/`、`artifacts/`、`diffs/`、`snapshots/`、边跑边写的 `run.json`、`changes.diff`），桌面版"记录"页读取 `run.json`。worktree 在 `.orcha/worktrees/`，`.orcha/` 被写进 `.git/info/exclude`。

### 工具注册表

`src/registry.js` `KNOWN_TOOLS` 定义每个 CLI 的调用方式；`args` 里 `{{EDIT}}`（mode=edit 时替换为 `editArgs`）、`{{PROMPT}}` 是占位符。`promptVia`：`stdin`（首选）/ `file`（规避 Windows 8191 字符命令行上限）/ `arg`。`stream: 'claude-json'` 时 runner 解析 Claude 的 stream-json 显示工具调用和费用。最终定义 = 注册表 ⊕ `config.custom` ⊕ `config.overrides`（`config.js` `toolDef`）。`unverified: true` 表示参数未实测。`leanArgs` / `leanPluginArgs` 用于精简启动（步骤或工作流 `lean`，`resolveLean` 解析，步骤优先）：runner 按用户级 + 项目级 `enabledPlugins` 生成 `<runDir>/lean-settings*.json` 逐个关闭插件；保留插件时不能带 `--strict-mcp-config`，且必须留 `ToolSearch`，否则 MCP 工具定义会全量进上下文。`noToolsArgs` 用于 `disableTools` 的辅助调用（`_post` Jira 起草、`runLightDraftCall`）：claude 内置关掉工具 + `--strict-mcp-config --mcp-config {{EMPTY_MCP}}`，占位符在 `callOnce` 替换为 `ORCHA_HOME/empty-mcp.json`（用文件而不是 JSON 字符串，规避 `.cmd` 走 shell 的引号转义）。

### 配置与工作流查找

- 用户级状态全在 `~/.orcha/`（`config.json`、定时任务、统计、`workflows/`），CLI 与桌面版共用。
- 工作流查找顺序：`<项目>/.orcha/workflows/` → `~/.orcha/workflows/` → 内置 `workflows/`。内置工作流不可删除/直接修改，保存会落到 project 或 user 目录。打包时 `workflows/**` 是 `asarUnpack` 的。

### Windows 进程注意点（proc.js）

`which` 在 Windows 上优先 `.exe`，其次 `.cmd/.bat`（npm 生成的无扩展名 sh 垫片不能直接运行），并回退到注册表里的 `winExtraPaths`。`.cmd/.bat` 必须走 shell 并手动加引号（`quoteWin`）；超时/中止时杀整个进程树。改动进程启动逻辑要在 Windows 上实测。
