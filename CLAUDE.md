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
node test/session-token.test.mjs                  # 流解析、会话复用、续跑、仲裁、限额、预算、env 深合并等核心单测
node test/post.test.mjs                           # 分支/提交/推送/Jira 回写、AI 拍板收尾、JQL 拆单集成测试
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

- `src/jobs.js` `JobManager`：同一项目目录（规范化小写路径）串行排队，不同项目并行，总并发 `config.maxConcurrent`（默认 3）。停止任务通过 `AbortController` 的 `signal` 传进 runner。
- `src/schedule.js`：自带 cron 解析；`~/.orcha/scheduler.lock` 保证一台机器只有一个进程调度（桌面版、`orcha ui`、`orcha scheduler` 互斥）。

### 工作流执行模型（runner.js）

- 步骤类型：`agent`、`parallel`（多工具同提示交叉验证；或 `steps` + `isolation: "worktree"` 多步骤在独立 git worktree 里并行改代码再合并）、`interactive`（把真实 TUI 交给用户，桌面版在新终端窗口打开）、`approve`（支持 `review` 和/或 `files` 从磁盘读取）、`write`、`loop`（`until` + `max`）。
- `when` / `until` 是 JS 表达式，经 `new Function` + `with` 在 helpers 上求值：`task`、`iter`、`redo`、`output(id)`、`has(id, text)`、`ran(id)`、`changed(prefix)`、`fileHas(path, text)`、`fileExists(path)`；`confirm:...` 前缀表示问用户（无人值守时视为 false）。
- 模板 `{{task}}`、`{{feedback}}`、`{{iter}}`、`{{runDir}}`、`{{outFile}}`、`{{diff}}`、`{{docDiff}}`、`{{steps.<id>.output}}`、`{{steps.<id>.outputs.<工具>}}`；`prompt` 可为字符串数组。
- 角色与模型解析：`resolveTool`（`roles` 映射 → `@main`）；`resolveModel` 按 `step.model` → `wf.models[role/tool]` → `def.model` 经 `modelArgs` 传入；`expectModel` 对主会话（`!parent_tool_use_id`）做模型漂移校验，无人值守漂移记 `stopReason='provider-drift'` 终止。
- Token 与费用统计口径（`src/stream.js` + `src/runner.js`）：Claude 优先读 `result.model_usage_since_last_result` 增量（旧版 CLI 退回 `modelUsage` 与前序 `prevCum` 做差）；中断无 `result` 时按全部 `assistant` 消息（含子代理）`message.id` 去重累加并标 `partial: true`，流内 usage 全 0 时回退读 `~/.claude/projects/<encoded>/<sessionId>.jsonl`；交互步用 `--session-id <uuid>` 事后只读回填用量；Codex 瞬态重连 `Reconnecting... N/M` 降级为告警，`turn.completed` 判成功。
- 续跑与状态语义：`run.json` 维护心跳 `updatedAt` 和 `stopReason`（`user-stop` / `app-exit` / `crash` / `timeout` / `provider-drift` / `budget`），历史列表优先以 `JobManager` 活跃集合判定真正在跑，否则 5 分钟无心跳标为「已中断（原因未知）」。`loop` 内失败时 `ctx.loopState[loopId] = { iter, stepId }` 精确记录停下的轮次与子步，续跑直接从该子步继续（兼容无 `loopState` 的旧记录）。
- 无人值守、限额与 AI 仲裁：无人值守注入安静规则（不发 `[[ASK]]`）并对 `bug-fix` 3.1 类技能确认门做两段式按推荐授权重派；命中 429/1308 限额时解析重置时间、发 `quota-wait`、可中断睡眠后用原会话续接；`loop` 达上限进入无人值守/静默仲裁时，由异工具独立仲裁者给出 `APPROVE_WITH_RISKS`（写 `docs/orcha/DECISIONS.md` 并记 `status='done-arbitrated'`）/ `ONE_MORE_ROUND`（最多额外 1 轮）/ `ESCALATE`（红线关键词或存在 `SPEC-AMENDMENTS.md` 强制升级，记 `status='awaiting-approval'` 并释放并发槽，支持续跑）。
- 完成后收尾 `post: { commit, jira }`（运行页/定时任务/续跑/CLI `--commit --jira` 透传到 `runWorkflow`）：在 `status === 'done'` 或 `status === 'done-arbitrated'`（无论 `quick` 还是 `team`）且非 dry-run 时由 `runPost` 调 `postrun.js` 执行完整提交、推送和 Jira 回写。`docsOnly: true` 的编辑步不触发建分支与代码收尾规则。提交清单 = 运行前快照到收尾快照的差异 − 快照时已脏文件 − `.orcha`/`.omc`。收尾失败不改变完成状态，结果写进 `post.md` 和 `run.json.postResult`。
- 运行产物写到 **目标项目** 的 `.orcha/runs/<时间戳>/`（`prompts/`、`outputs/`、`artifacts/`、`diffs/`、`snapshots/`、边跑边写的 `run.json`、`changes.diff`），桌面版"记录"页读取 `run.json`。worktree 在 `.orcha/worktrees/`，`.orcha/` 被写进 `.git/info/exclude`。

### 工具注册表

`src/registry.js` `KNOWN_TOOLS` 定义每个 CLI 的调用方式；`args` 里 `{{EDIT}}`（mode=edit 时替换为 `editArgs`）、`{{PROMPT}}` 是占位符。`promptVia`：`stdin`（首选）/ `file`（规避 Windows 8191 字符命令行上限）/ `arg`。`stream: 'claude-json'` 时 runner 解析 Claude 的 stream-json 显示工具调用和费用。最终定义 = 注册表 ⊕ `config.custom` ⊕ `config.overrides`（`config.js` `toolDef`）。`unverified: true` 表示参数未实测。

### 配置与工作流查找

- 用户级状态全在 `~/.orcha/`（`config.json`、定时任务、统计、`workflows/`），CLI 与桌面版共用。
- 工作流查找顺序：`<项目>/.orcha/workflows/` → `~/.orcha/workflows/` → 内置 `workflows/`。内置工作流不可删除/直接修改，保存会落到 project 或 user 目录。打包时 `workflows/**` 是 `asarUnpack` 的。

### Windows 进程注意点（proc.js）

`which` 在 Windows 上优先 `.exe`，其次 `.cmd/.bat`（npm 生成的无扩展名 sh 垫片不能直接运行），并回退到注册表里的 `winExtraPaths`。`.cmd/.bat` 必须走 shell 并手动加引号（`quoteWin`）；超时/中止时杀整个进程树。改动进程启动逻辑要在 Windows 上实测。
