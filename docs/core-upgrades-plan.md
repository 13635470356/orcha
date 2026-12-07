# orcha 核心能力升级与工程化重构方案

本文档覆盖 **orcha** 下一阶段最具性价比的 **5 项核心升级与工程基建方案**：

1. **任务级 Worktree 隔离**（解除同项目任务串行排队限制）
2. **远程 / 移动端拍板与 `[[ASK]]` 审批通知通道**
3. **可视化 Diff 审阅与行级批注局部修复闭环**
4. **自动化测试与 Lint 工程基建**
5. **渲染层（`desktop/renderer/app.js`）模块化与演进重构方案**

> **核心约束**：所有方案严格遵循 `CLAUDE.md` 确立的架构边界——**核心引擎保持运行时零依赖**（`node >= 18` 纯 ESM）、**Windows 一等公民兼容**、**CLI / Electron 桌面端 / 本地 Web UI 共用同一内核与配置体系**。

---

## 总体架构演进视图

```mermaid
flowchart TB
    subgraph Clients["多端接入层"]
        CLI["CLI (src/cli.js)"]
        Desktop["Electron 桌面端 (modular renderer)"]
        Web["本地/受控远程 Web UI (SSE + HTTP)"]
        Notify["远程通知/审批通道 (飞书/企微/钉钉/Telegram/Webhook)"]
    end

    subgraph ApiLayer["传输无关服务层 (desktop/api.js)"]
        API["createApi()"]
        Hub["Pending Request Hub (多端抢占/自动取消)"]
        DiffSvc["Diff 解析 & 局部修复入口"]
    end

    subgraph CoreEngine["核心编排内核 (src/)"]
        JM["JobManager (支持 Task-Level Worktree 并发)"]
        Runner["Workflow Runner (src/runner.js)"]
        Git["Git Worktree / Snapshot / Merge (src/git.js)"]
        Post["PostRun / Jira (src/postrun.js)"]
    end

    subgraph Quality["质量门禁 (devDependencies / node:test)"]
        Test["node:test 单测 + Mock CLI 集成测试"]
        Lint["ESLint / Biome 静态检查"]
    end

    CLI --> Runner
    Desktop --> API
    Web --> API
    Notify <--> Hub
    API --> Hub
    API --> DiffSvc
    API --> JM
    JM --> Runner
    Runner --> Git
    Runner --> Post
    Test -.保障.-> CoreEngine
    Test -.保障.-> ApiLayer
    Lint -.保障.-> Clients
```

---

## 方案一：任务级 Worktree 隔离（同项目多需求并行）

### 1.1 背景与痛点
当前 `src/jobs.js` 中，`JobManager.busyCwd(cwd)` 按规范化路径判定同项目互斥，导致同一仓库提交多个需求时必须串行排队；现有的 `git worktree` 仅在单任务内部的 `parallel` 步骤（`isolation: "worktree"`）里生效。相比 Vibe Kanban / Superset / Claude Squad 的“一任务一 Worktree”模式，同一主力仓库的多需求吞吐量受限。

### 1.2 设计目标
- 允许用户在提交任务或工作流配置中开启 **任务级隔离（`isolation: "worktree"`）**，使同一 Git 仓库可并发运行多个需求任务（受 `config.maxConcurrent` 上限控制）。
- 与现有 **步骤级并行 worktree**、**额外代码目录（`--dir`）**、**保护分支派生（`--branch`）**、**自动提交推送（`--commit`）**、**断点续跑（`resume`）** 和平共存。
- 维持原有“默认直接操作当前工作区”模式作为向下兼容选项（适合快速修小 bug 或非 Git 目录）。

### 1.3 核心设计

#### （1）调度锁粒度调整（`src/jobs.js`）
将原有的 `busyCwd(cwd)` 拆分为 **工作区锁（workspace lock）**：
- `isolation === 'none'`（默认兼容）：锁定 `norm(cwd)`（以及其显式 `inputs.dirs`），与其他同路径非隔离任务互斥。
- `isolation === 'worktree'`：**不锁主工作区**，只占 `maxConcurrent` 并发配额；同一项目可同时运行多个 worktree 任务。
- **合并/收尾阶段加短锁**：当隔离任务需要将结果合回主工作区（或同步到共享分支）时，在 `JobManager` 维度申请 `cwd` 的短生命周期 merge mutex，避免两个任务同时回写主工作区冲突。

#### （2）Worktree 生命周期与目录结构（`src/git.js` + `src/runner.js`）
- 存放路径：`<主项目>/.orcha/task-worktrees/<runId>/`（已由 `.git/info/exclude` 忽略 `.orcha/`）。
- 临时分支命名：`orcha/task/<runId>`（如已开启 `--branch feature/xxx`，则直接以该需求分支作为 worktree 分支，省去二次切分支）。
- **基准起点**：
  - 默认基于主仓库当前 `HEAD`（推荐，纯净可复现）；
  - 可选 `includeDirty: true`：复用现有 `G.snapshot(cwd)` 拍快照作为 worktree 起点，兼容“带着未提交改动开任务”。
- **多仓库（`--dir`）处理**：
  - 若任务仅涉及主仓库：直接在 task worktree 下运行 `runner.js`（`env.cwd = taskWorktreeDir`，但 `env.runDir` 仍写回主项目 `.orcha/runs/<runId>/`，保证「记录」页能统一查看全部历史）。
  - 若任务配置了多个额外 Git 仓库（`dirs`）：为每个 Git 仓库创建对应的隔离副本，并把映射后的路径透传给 `env.dirs`；非 Git 目录降级回互斥锁定或提示不支持并行。
- **与步骤级 `parallel.isolation="worktree"` 嵌套兼容**：
  - 任务级 worktree 本身是一个合法的 git worktree，git 允许在其基础上基于当前 `HEAD`/快照再创建子 worktree（统一挂在主项目的 `.orcha/worktrees/` 下，使用 `runId-stepId` 命名防冲突）。

#### （3）交付模式（任务结束后的 3 种落盘策略）
| 模式 | 适用场景 | 行为 |
|---|---|---|
| `branch`（**推荐默认**） | 独立需求开发、配合 `--commit` | 直接在 worktree 对应分支提交/推送，**完全不污染主工作区**；完成后可选择保留 worktree 供审阅或自动清理（分支保留在 git 仓库中）。 |
| `apply` | 临时实验、本地直接验代码 | 结束后计算 patch / merge 回主工作区（申请短锁），冲突时走现有主工具解决/手动解决弹窗。 |
| `keep` | 需要切进去手动跑服务/调样式 | 保留 worktree 目录，在「记录」页提供「打开目录」「合回主分支」「清理 Worktree」按钮。 |

#### （4）断点续跑（`resume`）与异常清理
- `run.json` 新增 `workspace: { mode: 'worktree', dir, branch, baseCommit, kept }`。
- 续跑失败/停止的任务时，若 `workspace.dir` 仍在，直接复用原 worktree 继续；若已被删除但分支存在，自动重新 `git worktree add` 挂载该分支。
- 启动时或「设置 → 维护」提供孤儿 worktree 扫描与一键 `git worktree prune`。

### 1.4 涉及改动点
- `src/jobs.js`：引入 `isolation` 字段与合并短锁逻辑。
- `src/git.js`：扩展 `addWorktree`/`removeWorktree` 支持按分支复用与孤儿清理检查。
- `src/runner.js`：区分 `env.rootCwd`（主项目，用于写 `.orcha/runs/`）与 `env.execCwd`（实际执行目录，隔离时为 worktree 路径）。
- `src/postrun.js`：在 `branch` 模式下直接在 worktree 分支执行提交/推送，无需干扰主工作区当前检出分支。
- `desktop/renderer/` & `src/cli.js`：运行表单增加「独立 Worktree 并行」开关，CLI 增加 `--worktree [branch|apply|keep]`。

---

## 方案二：远程 / 移动端拍板与 `[[ASK]]` 审批通道

### 2.1 背景与痛点
`team` 等多步骤工作流单次执行耗时常在 20~60 分钟，遇到 `approve`（拍板）、`[[ASK]]`（子 agent 追问）、`confirm` 或失败重试时流程会挂起等待人工介入。目前 `desktop/server.js` 严格绑定 `127.0.0.1`，人离开工位就无法及时放行，白白浪费等待时间。

### 2.2 设计目标
提供**双层渐进式远程能力**，兼顾安全性与企业内网实际环境：
- **L1（零公网暴露，首选）**：IM 通知 + 快捷回调/轮询（企业微信、飞书、钉钉、Telegram、自定义 Webhook）。
- **L2（可选局域网 / Tailscale / 反向代理）**：受控移动端自适应 Web UI，支持手机浏览器查看完整方案、修改文本并一键拍板。

### 2.3 核心设计

#### （1）抽象统一“人工交互总线”（`src/notify.js` + `desktop/api.js`）
当前 `desktop/api.js` 的 `pending` Map 已经把所有人工请求抽象成 5 类：`approve`、`answer`、`confirm`、`choose`、`interactive`。只需将其升级为 **多端订阅、先到先得、自动广播取消** 的请求中心：

```mermaid
sequenceDiagram
    participant Runner as runner.js
    participant Hub as api.js Pending Hub
    participant Desktop as Electron / 本地 Web
    participant Remote as IM 机器人 / 手机 Web

    Runner->>Hub: request('approve', payload) -> id=42
    Hub->>Desktop: send('ui:request', {id:42, ...})
    Hub->>Remote: pushNotification({id:42, summary, actions})
    Remote->>Hub: respond(id=42, {decision:'y'})
    Hub->>Hub: pending.delete(42) (原子抢占)
    Hub->>Desktop: send('ui:cancel', {id:42, by:'飞书'})
    Hub-->>Runner: resolve({decision:'y'})
```

- **原子抢占与防重放**：同一个 `requestId` 只能被响应一次；桌面端、Web 端、IM 端谁先响应谁生效，其他端立即收到 `ui:cancel` 自动关闭弹窗或更新卡片状态为“已在 XX 端处理”。
- **离线容错**：远程推送全部异步非阻塞（超时 10s），推送失败仅写日志，绝不阻塞本地工作流。

#### （2）L1：企业 IM & Webhook 通知适配器（零运行时依赖，纯 `fetch`）
- 支持渠道：
  - **飞书机器人**（Webhook 卡片通知；可选飞书长连接/自建应用回调实现卡片按钮直接回复）
  - **企业微信 / 钉钉群机器人**（Markdown 通知 + 附带局域网审批链接）
  - **Telegram Bot**（内置原生 `getUpdates` 长轮询，**无需公网域名和穿透**，即可在手机 Telegram 里点 Inline Keyboard 按钮直接 `通过 / 退回 / 终止` 或回复文字回答 `[[ASK]]`）
  - **通用 Webhook**（POST JSON 出去，方便对接 n8n / 企业内部审批系统）
- **隐私脱敏选项**：支持配置 `remote.summaryOnly: true`（仅推送任务名、步骤名、方案摘要与审批链接，不将源码片段发往第三方 IM 服务器）。

#### （3）L2：安全可控的远程 Web 模式（升级 `desktop/server.js`）
- 默认**依然保持 `127.0.0.1` 仅本机监听**，零安全回退。
- 显式开启 `--host 0.0.0.0`（或设置页开启「允许局域网/VPN 访问」）时，强制启用安全加固：
  1. **长期 PIN / Passphrase + 短期 Session Cookie**（`HttpOnly` + `SameSite=Strict`），避免裸 token 长期暴露在 URL 历史记录里；
  2. **一次性审批短链**（带 30 分钟 TTL 和单次/单请求作用域，扫码或从企微/飞书点击直接进入该条拍板页）；
  3. **操作白名单开关**：允许配置“远程端仅允许查看进度 + 拍板/回答 `[[ASK]]`”，禁止远程任意读写路径或改系统配置；
  4. **登录失败限速**（简单内存滑动窗口，防局域网暴力猜解）与审计日志写入 `~/.orcha/logs/remote.log`。
- **移动端窄屏响应式样式**：在 `desktop/renderer/style.css` 增加 `@media (max-width: 768px)`，确保手机上能舒适阅读 Markdown 方案、点击「通过 / 提意见重做 / 终止」及回复 `[[ASK]]`。

### 2.4 涉及改动点
- 新增 `src/notify.js`（零依赖通知与 Telegram 长轮询适配器）。
- `desktop/api.js`：将 `pending` 封装为 `InteractionHub`，挂接通知发送与多端响应去重。
- `desktop/server.js`：支持可选 `host` 绑定、Session Cookie 鉴权、短链路由 `/r/<shortToken>` 与只读/审批权限模式。
- `desktop/renderer/`：设置页新增「远程通知与移动端审批」配置区 + 窄屏响应式适配。

---

## 方案三：可视化 Diff 审阅与行级批注局部修复闭环

### 3.1 背景与痛点
当前运行完成后，代码变更以纯文本 `changes*.diff` 文件形式附在成果中。开发者审阅上百行改动时缺乏文件树导航、分栏高亮、折叠上下文等基础体验；更关键的是，**发现某几行写得不对时，只能手打一段描述再手动切工具去改**，缺少 Vibe Kanban / 1Code 那种“在 Diff 里像 GitHub PR 一样划行评论 → 一键发给 Agent 局部修复”的高效人机闭环。

### 3.2 设计目标
- 把 `changes*.diff` 升级为结构化 **Diff Review 工作台**（支持文件树、Unified / Split 分栏视图、增删统计、大文件懒加载与折叠）。
- 支持对任意文件的单行或多行范围添加 **行级批注（Inline Comments）**，持久化到当前运行目录。
- 支持一键点击 **「按批注修复」**，把全部批注精准组装为上下文，拉起指定工具（默认主工具或当前工作流 `lead`）进行局部修复，并把修复结果、增量 Diff 追加记录到原 `run.json` 中，支持继续审阅或直接走「建分支 / 提交」。

### 3.3 核心设计

#### （1）纯 JS Diff 解析器（`src/diff-parser.js`，零依赖）
- 解析标准 unified diff（`diff --git`、`---`/`+++`、`@@ -a,b +c,d @@`、二进制文件、重命名、新文件/删除文件）。
- 产出结构化 JSON：
  ```js
  {
    files: [{
      oldPath, newPath, status: 'M' | 'A' | 'D' | 'R', binary: false,
      additions: 12, deletions: 4,
      hunks: [{ header, oldStart, newStart, lines: [{ type: 'ctx'|'add'|'del', oldLine, newLine, text }] }]
    }]
  }
  ```
- 性能保护：单文件超过 3000 行或总 Diff 超过 2MB 时默认折叠并提供「展开此文件」按钮，防止浏览器/Electron 主线程卡顿。

#### （2）行级批注数据结构与持久化
存放在 `<runDir>/review-comments.json`（跟随该次运行记录，可随时关闭重启继续审）：
```json
{
  "runId": "2026-12-07T16-10-00",
  "diffFile": "changes.diff",
  "comments": [
    {
      "id": "c_01",
      "repo": "D:/code/my-app",
      "file": "src/service/order.js",
      "side": "new",
      "startLine": 142,
      "endLine": 148,
      "codeSnippet": "const total = price * count;",
      "body": "这里需要用 Decimal 计算金额，避免浮点精度丢失",
      "severity": "must",
      "status": "open",
      "createdAt": "2026-12-07T16:30:00Z",
      "resolvedByRound": null
    }
  ]
}
```

#### （3）一键局部修复闭环（新增 API：`run:fixComments`）
1. 用户在 Diff 界面选中行/多行写下批注（支持标注 `必须修复` / `建议`），写完后点击「发送 N 条批注给 AI 修复」（可选择工具，如 Claude / Codex / Gemini）。
2. 服务端拼装精准 Prompt：
   - 附上原任务简要说明及 `PLAN.md` 路径；
   - 按文件分组列出每条批注的 `文件路径:行号范围`、对应代码片段、以及用户批注原文；
   - 要求 Agent **只针对批注点做最小修改，不要顺手重构无关代码**，修完后输出每条批注的处理摘要（含批注 ID）。
3. 复用 `runner.js` 的底层工具调用和会话能力（如有合适 `session` 可选是否复用，默认开启干净会话防上下文过长），在目标仓库（或该任务对应的 worktree）执行编辑。
4. 修复完成后：
   - 基于原 `baselines` 重新生成最新 `changes*.diff`（同时保留上一轮快照或生成 `fix-round-N.diff` 供对比）；
   - 将对应批注标记为 `addressed`，写入 `run.json` 的 `reviewRounds` 字段；
   - 前端自动刷新 Diff 视图，开发者复查无误后可直接点「建分支 / 提交」。

#### （4）与工作流内 `approve` 节点的结合
- 不仅在「记录」页可用；当工作流在**代码编写/审查后设置 `approve` 节点**（例如 `default.json` 第 8 步「你确认」）时，拍板弹窗内可直接嵌入该 Diff Review 组件，用户在拍板时即可划线批注并选「按批注修复」退回修复步骤，将批注作为 `{{feedback}}` 传入。

---

## 方案四：自动化测试与 Lint 工程基建

### 4.1 背景与痛点
当前项目无测试、无 lint、无类型检查（`CLAUDE.md` 明确写明仅靠手工跑命令验证）。随着 `runner.js`（1066 行）、`git.js`、`postrun.js`、`schedule.js`、`app.js`（1259 行）逻辑越来越复杂，尤其是涉及到真实 Git 写操作、Jira 回写、Windows 进程树强杀等高危路径，人工回归效率低且极易引入隐蔽回归。

### 4.2 选型原则
- **零运行时依赖不变**：所有测试与代码检查工具只使用 **Node.js 内置模块** 或放进 `devDependencies`（且 `electron-builder` 的 `build.files` 不打包它们）。
- **测试引擎**：直接使用 **Node.js 原生 `node:test` + `node:assert/strict`**（Node 18+ 内置，零额外安装，执行极快，支持 `--test-coverage`）。
- **Lint & 格式化**：优先选用 **Biome**（单二进制、毫秒级、同时负责 lint + format、零插件依赖地狱）或 **ESLint 9 Flat Config**（仅引入 `@eslint/js`，规则最贴近 Node/Browser 双环境）。推荐 **ESLint 9（`@eslint/js` + `globals`）**，便于精确区分 `src/`（Node ESM）、`desktop/preload.cjs`（CommonJS）和 `desktop/renderer/`（Browser）三套全局变量。
- **可选轻量类型检查**：在 `jsconfig.json` 中启用 `checkJs`（或对核心模块逐步加 `// @ts-check` + JSDoc），用 `typescript`（`devDependencies`）跑 `tsc --noEmit` 做零侵入静态类型校验，不改写为 `.ts` 也能拦截大量字段拼写与空值错误。

### 4.3 分层测试矩阵

| 测试层级 | 目录 | 覆盖目标 | 运行速度 & 依赖 |
|---|---|---|---|
| **L1 单元测试** | `test/unit/` | 纯逻辑模块：`runner.js`（`evalExpr` / `render` / `resolveTool` / `fillArgs` / `planResume`）、`schedule.js`（cron 解析 / `nextRunOf` / 错过补跑规则）、`stream.js`（各 CLI JSON 流解析）、`inputs.js`（docx/xlsx/pptx zip 解压、链接提取）、`stats.js`、`diff-parser.js` | < 1s，零外部进程 |
| **L2 Git 与收尾集成测试** | `test/integration/git-postrun.test.js` | 在 `os.tmpdir()` 动态创建真实临时 Git 仓库（含 bare remote），实测 `snapshot`、`addWorktree`/`removeWorktree`、并发合并冲突、`resolveLazy`、`commitFiles`（含暂存区保护）、`postrun.js` 需求分支派生与 `done-unmet` 本地提交 | 3~8s，依赖本机 `git` |
| **L3 Mock CLI 端到端引擎测试** | `test/integration/runner-e2e.test.js` | 通过 `ORCHA_HOME` 隔离配置，注册一个 `node test/fixtures/mock-cli.js` 作为自定义工具，实测完整工作流：`agent` / `parallel(worktree)` / `loop(until)` / `approve(y/e/r/n)` / `[[ASK]]` 追问 / `expect` 重试 / `session` 续接 / `AbortController` 停止 / `resume(adopt)` | 2~5s，跨 Windows/Linux |
| **L4 API & Web Server 契约测试** | `test/integration/api-server.test.js` | 启动真实 `desktop/server.js` 随机端口，测试 token 鉴权、403 拦截、SSE 推送、刷新补发 `backlog`、`ui:respond` 抢占与 `ui:cancel`、`JobManager` 排队与并发上限 | 1~3s |
| **L5 UI 冒烟测试（可选）** | `test/e2e/web-ui.test.js` | 复用仓库已有的 Playwright 能力，起 `orcha ui --no-open` 访问网页版，验证 7 个导航页渲染无 console error、新建任务 Dry-Run、拍板弹窗与 Diff 审阅交互 | 10~20s，CI 或发版前跑 |

### 4.4 `package.json` 脚本规范
```json
{
  "scripts": {
    "lint": "eslint bin src desktop test",
    "typecheck": "tsc --noEmit",
    "test": "node --test test/unit/**/*.test.js test/integration/**/*.test.js",
    "test:unit": "node --test test/unit/**/*.test.js",
    "test:cov": "node --test --experimental-test-coverage test/unit/**/*.test.js test/integration/**/*.test.js",
    "check": "npm run lint && npm run test"
  }
}
```

### 4.5 关键防坑设计
- **Windows 路径与行尾**：测试夹具统一规范化 `\r\n` / `\n` 与路径分隔符；专门为 `src/proc.js` 的 `quoteWin` 和进程树终止（`taskkill /T /F`）编写 Windows 专项用例。
- **环境绝对隔离**：所有集成测试强制注入临时 `ORCHA_HOME`，严禁读写用户真实 `~/.orcha/` 目录。
- **安全检查规则**：在 lint 或测试中增加静态断言——校验 `desktop/api.js` 推送的所有 channel 都在 `desktop/preload.cjs` 的 `allowed` 白名单中，杜绝“网页版正常、Electron 收不到推送”的经典回归。

---

## 方案五：渲染层（`desktop/renderer/app.js`）演进与模块化重构方案

### 5.1 现状剖析与演进痛点
目前 `desktop/renderer/app.js` 已达 **1259 行单文件**，加上 `index.html`（271 行）和 `style.css`，存在以下结构性瓶颈：
1. **全局隐式状态耦合**：状态分散在顶层 `S`、各页闭包变量、DOM 节点 `dataset`/文本内容以及 `localStorage` 中，切页刷新或跨组件联动（如任务状态变化同步更新侧栏 badge、时间线、控制台、记录页）容易漏同步。
2. **手动 DOM 拼装与高频重绘**：流式日志输出、时间线更新、即将加入的 **Diff Review 行级批注** 和 **工作流可视化编辑器** 都是高频/复杂交互场景，继续用命令式 `h()` + `innerHTML = ''` 全量重绘会迅速引发状态丢失（输入框失焦、滚动条跳动）和内存/事件监听泄漏。
3. **无模块边界，难以单测**：所有 7 个页面 + 弹窗 + 引擎请求处理揉在一个脚本里，既无法单独测试某个视图逻辑，也容易“改 A 页坏 B 页”。

### 5.2 两条技术路线对比

| 方案 | 路线 A：浏览器原生 ES Modules + 轻量 Store（零构建） | 路线 B：Preact + HTM/JSX + Vite（仅 devDependencies 构建） |
|---|---|---|
| **构建步骤** | **无**（改完即刷新，与现有 `run-desktop.bat` / `orcha ui` 习惯 100% 一致） | 需要 `npm run build:ui`（`vite build` 产出静态文件到 `desktop/renderer/dist/`） |
| **运行时依赖** | **0** | **0**（产物为打包后的静态 JS/CSS，Node 运行时仍零依赖） |
| **复杂 UI 承载力** | 中等（适合拆分后 3000~5000 行以内的表单/列表/常规 Diff） | **极强**（声明式渲染 + 细粒度 diff，极适合 Diff 行级批注、看板、可视化 DAG 编辑器） |
| **CSP 兼容性** | 天然满足 `script-src 'self'`（无需 `unsafe-eval`） | 完全满足 `script-src 'self'`（预编译无 eval） |
| **迁移风险** | 极低，可逐文件零停机迁移 | 中等，需一次性搭好构建脚手架，再逐页迁移 |

### 5.3 推荐策略：**两阶段平滑演进（先解耦模块化，再按需声明式升级）**

考虑到 `orcha` 强调“源码直接运行、极简可改”，建议采用**两阶段演进**，避免“推倒重写停滞业务功能”：

#### 阶段 1（立即执行，零构建）：原生 ESM 拆模块 + 集中状态 Store
利用现代 Electron（Chromium）与浏览器原生支持的 `<script type="module" src="main.js"></script>`，**无需任何打包工具**，先把 1259 行巨石拆分为高内聚模块：

```text
desktop/renderer/
├── index.html                 # 仅保留壳布局，script type="module" src="main.js"
├── style.css                  # 按层分区或拆分为 styles/{base,layout,components,diff}.css
├── main.js                    # 启动入口、路由注册、全局事件接线
├── core/
│   ├── transport.js           # 统一封装 window.orcha (IPC) / HTTP+SSE，含断线自动重连
│   ├── store.js               # 极简响应式 Store（subscribe / selector / 派发更新）
│   ├── dom.js                 # h() / $ / esc / md / toast / guard
│   └── modal.js               # 通用弹窗、dialog、请求队列管理器
├── components/
│   ├── diff-viewer.js         # 新增：可视化 Diff + 行级批注组件
│   ├── job-console.js         # 任务实时日志（增量追加 + 虚拟/行数上限保护）
│   ├── timeline.js            # 步骤时间线组件
│   └── request-modals.js      # approve / answer / confirm / choose / interactive 弹窗
└── pages/
    ├── run.js                 # 任务页（表单 + 列表 + 详情协调）
    ├── workflows.js           # 工作流页
    ├── schedules.js           # 定时任务页
    ├── history.js             # 运行记录页（接入 diff-viewer）
    ├── tools.js               # 工具页
    ├── stats.js               # 统计页
    └── settings.js            # 设置页（接入远程通知配置）
```

**阶段 1 必须同步解决的 4 个底层隐患**：
1. **SSE 断线重连与状态校准**（`core/transport.js`）：网页模式断网/电脑休眠唤醒后，自动重连 `/events` 并重新拉取 `jobs:list` 和 `jobs:pending`，防止界面假死。
2. **日志防爆内存**（`components/job-console.js`）：每个标签页 DOM 行数设上限（如保留最近 2000 行，超出部分折叠并提供「查看完整日志文件」），避免长任务把 Electron 渲染进程撑卡。
3. **单一真相源**（`core/store.js`）：`jobs`、`pendingRequests`、`cwd`、`tools` 全部收口到 Store，严禁通过读取 DOM 文本判断业务状态。
4. **严格清理副作用**：每个页面导出 `{ mount, unmount }` 契约，切页时清理定时器与监听。

#### 阶段 2（触发条件满足后执行）：引入 Preact + Vite（可选升级）
**触发阈值**（满足以下任意 2 条时启动）：
- 渲染层源码超过 ~4000 行，复杂交互（如 Diff 行级批注 + 拖拽式工作流 DAG 画布 + 看板视图）用原生 DOM 维护明显吃力；
- 出现较多跨组件联动导致的 UI 回归 Bug。

**为什么选 Preact 而不是 React / Vue 全家桶**：
- 压缩后仅 ~4KB，与现有 `h()` 思维模式几乎 1:1 对应，迁移成本最低；
- 可使用 `@preact/signals` 做极细粒度局部更新（流式日志和单个任务状态更新不触发整页重绘）；
- 仅作为 `devDependencies` 构建到 `desktop/renderer/dist/`，**Node 引擎零运行时依赖原则丝毫不受影响**，同时可在 `desktop/server.js` 和 `desktop/main.js` 中无缝加载构建产物。
- 阶段 1 抽离出来的 `core/transport.js`、`core/store.js` 和纯逻辑模块在阶段 2 中 **100% 复用，不浪费任何前期投入**。

---

## 建议实施里程碑（Phased Rollout）

为了降低风险、每步都能独立交付验收，建议按以下顺序推进：

| 阶段 | 包含内容 | 关键验收标准 |
|---|---|---|
| **M1：工程地基** | 方案四（`node:test` + ESLint + Mock CLI 夹具 + preload 白名单断言）+ 方案五阶段 1（`app.js` 零构建 ESM 拆分 + SSE 重连 + 日志上限） | `npm run check` 全绿；核心单测覆盖 `runner`/`schedule`/`stream`/`git`；桌面版与 `orcha ui` 全页面功能零回归 |
| **M2：并发与审阅跃迁** | 方案一（任务级 Worktree 隔离）+ 方案三（可视化 Diff 审阅 + 行级批注局部修复） | 同一 Git 仓库可同时跑 2~3 个独立任务互不阻塞；能在 Diff 里划行评论并一键触发 AI 局部修复且正确更新 `changes.diff` |
| **M3：离桌可控** | 方案二（统一交互总线 + 飞书/企微/钉钉/Telegram 通知审批 + 安全局域网/移动端响应式 Web） | 桌面端/手机端任一侧点击拍板后另一侧自动取消弹窗；默认配置下仍仅监听 `127.0.0.1` |
| **M4：前端声明式评估** | 依据功能复杂度决定是否启动方案五阶段 2（Preact + Vite） | 如启动，确保构建产物零运行时依赖且通过 Playwright 冒烟测试 |
