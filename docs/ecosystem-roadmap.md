# 结合 GitHub 主流 AI CLI 中控台的 orcha 后续优化与扩展方向

本文档在对标 GitHub 主流 AI CLI 中控台与 Agent 编排项目（**Vibe Kanban**、**Superset / Paradev**、**1Code**、**AionUi**、**Opcode**、**Claude Squad**、**Happy / CloudCLI**、**Agent Orchestrator**、**Microsoft Conductor**、**cc-switch-cli / TeamAI**、**Codecast**）的基础上，梳理 **orcha** 在完成核心升级（任务级 Worktree、远程审批、Diff 行级批注、测试/Lint 与前端模块化）之后的**中长期优化与扩展路线图**。

---

## 一、核心原则：取长补短，守住护城河

在吸收其他中控台优点前，先明确 **orcha 不可丢弃的差异化优势**：
1. **单任务内多 CLI 异构流水线编排**（Claude + Gemini/agy + Codex 各展所长、对抗审核、循环修复）；
2. **企业研发上下游闭环**（Word/PPT/Excel/Confluence/Figma 素材解析 → 保护分支派生 → 精准提交 → 回写 Jira）；
3. **Windows 一等公民体验 + 零运行时依赖极简架构**；
4. **本地定时调度 + 强门禁人工拍板**。

**演进原则**：只吸收能直接放大“编码交付效率、可控性与稳定性”的能力，不为了追求大而全引入重型后台依赖（如强绑 Docker、重型数据库或必须登录云账号）。

---

## 二、优先级全景矩阵

```mermaid
quadrantChart
    title orcha 后续扩展方向：价值 vs 复杂度评估
    x-axis "实现复杂度低" --> "实现复杂度高"
    y-axis "边际价值一般" --> "交付价值极高"
    quadrant-1 "战略重器（中期分阶段投入）"
    quadrant-2 "速赢高价值（优先落地）"
    quadrant-3 "按需补充（低优先）"
    quadrant-4 "谨慎评估（防过度工程）"
    "时间线 Checkpoint 一键回滚": [0.22, 0.86]
    "预算熔断与性价比分析": [0.25, 0.78]
    "工具矩阵实测与健康体检": [0.30, 0.74]
    "多账号/Provider 限流轮换": [0.42, 0.85]
    "跨会话项目记忆沉淀库": [0.45, 0.82]
    "MCP/Skill 可视化管理": [0.48, 0.68]
    "内置 DevServer 与预览回灌": [0.68, 0.80]
    "PR/MR + CI 自动修复闭环": [0.66, 0.84]
    "看板视图 + DAG 画布编辑器": [0.74, 0.76]
    "嵌入式真 PTY + 细粒度权限": [0.85, 0.90]
    "多机/SSH/容器执行节点": [0.88, 0.62]
```

---

## 三、P1 方向（近期高价值、低中复杂度）

### 3.1 时间线检查点（Checkpoint）与按步骤一键回滚
- **对标竞品**：**Opcode**（Timeline Checkpointing）
- **解决痛点**：当前 orcha 只在运行前后拍 git snapshot，若工作流跑到第 6 步改坏了第 5 步写好的代码，只能整次重跑或手动 `git checkout`。
- **落地方案**：
  - 复用 `src/git.js` 现有的零污染 `G.snapshot()` 能力，在每个 `mode: "edit"` 步骤执行前自动记录一个快照 Commit ID 到 `run.json` 的步骤条目里；
  - 在时间线面板为每个写代码步骤提供 **「回滚到此步之前」** 与 **「对比此步增量 Diff」** 按钮；
  - 配合已有的 `resume` 续跑，实现真正的“从任意步骤无痛回档重试”。

### 3.2 跨会话项目记忆 & 架构决策沉淀库
- **对标竞品**：**Codecast**（Cross-session Persistent Memory）、**Claudia**
- **解决痛点**：每次运行结束后，`docs/orcha/SPEC.md`、`PLAN.md`、`ISSUES.md` 和 `report` 都会被下一次运行覆盖或埋在 `.orcha/runs/<时间戳>/` 里，后续任务中的 Agent 很容易重复踩坑或违背历史架构决策。
- **落地方案**：
  - 在项目 `.orcha/memory/` 下维护轻量级 Markdown/JSONL 知识索引（如 `decisions.md`、`pitfalls.md`、`runs-index.json`）；
  - 工作流结束的 `report` 步骤自动提取 3~5 条结构化条目（本次核心架构决策、避坑点、新增约定），经用户一键勾选后沉淀进项目记忆；
  - 新任务启动前通过关键词/文件路径匹配（无需重型向量库，BM25/标签检索即可）把最相关的历史决策注入到分析与方案步骤的上下文中。

### 3.3 多账号 / Provider 池化与限流自动切换
- **对标竞品**：**cc-switch-cli**、**TeamAI**、**Agent Manager Lite**
- **解决痛点**：高强度跑 `team` 或夜间定时批量任务时，单个 Claude / Codex / Gemini 订阅极易撞上 5 小时限额或 429 速率限制，导致整条流水线中断。
- **落地方案**：
  - 在 `config.json` 中为每个工具支持可选的 `profiles`（配置组，包含不同的 `env` 如 `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`/`CLAUDE_CONFIG_DIR`/`OPENAI_API_KEY`）；
  - 在 `src/stream.js` / `src/runner.js` 识别典型限流特征（429、usage limit reached、quota exceeded），支持：
    1. 自动切换到同工具下一个可用 profile 重试；
    2. 或按步骤 `fallbackRole` 自动降级到备选工具（如 `agy` 异常/限流自动切 `gemini`，`claude` 限流按策略切备选）；
  - 在「工具」页和「统计」页展示各 profile 的健康度、冷却剩余时间与消耗分布。

### 3.4 成本熔断、耗时预警与模型性价比分析
- **对标竞品**：**Opcode**（Cost Analytics Dashboard）
- **解决痛点**：当前 `src/stats.js` 已有按工具/角色/步骤的统计，但属于“事后看账单”；长循环（如 `ralph` 或 `loop`）失控时可能烧掉大量 Token。
- **落地方案**：
  - 增加工作流级/任务级预算阈值：`maxCostUsd`、`maxTokens`、`maxStepFailures`；超限时自动暂停并弹出确认（无人值守时安全终止并保留已完成改动）；
  - 在「统计」页补充**性价比看板**：同一角色（如 `reviewer` / `frontend`）在不同工具下的**一次通过率、平均返工轮数、单次需求平均成本与耗时**，用真实数据反哺工作流的 `roles` 分工优化。

### 3.5 工具适配矩阵实测加固与一键健康体检
- **对标竞品**：**AionUi**（20+ CLI 接入）、**Agent Orchestrator**（30+ Harness）
- **解决痛点**：`src/registry.js` 中 `qwen`、`copilot`、`cursor` 目前标记为 `unverified: true`，且各厂商 CLI 参数更新频繁，用户升级 CLI 后可能静默失效。
- **落地方案**：
  - 为 `orcha detect` 增加 `--probe`（一键真实冒烟体检）：发一句极短只读提示（如“仅回复 OK”），校验命令参数、JSON 流解析、Session ID 提取与 `--resume` 是否全部通畅，并在「工具」页亮绿/黄/红灯；
  - 逐步完成 `qwen`、`copilot`、`cursor`、**Aider**、**Augment CLI** 等主流 CLI 的实测转正；
  - 将工具注册表支持社区可分享的 JSON 扩展包（放在 `~/.orcha/tools/*.json`），无需改源码即可快速接入新 CLI。

---

## 四、P2 方向（中期体验跃迁）

### 4.1 嵌入式真 PTY 终端与细粒度权限拦截
- **对标竞品**：**Vibe Kanban**、**1Code**、**Opcode**、**Claude Squad**
- **解决痛点**：
  1. 当前后台步骤在 `mode: "edit"` 下使用 `--permission-mode bypassPermissions` / `--full-auto`，权限粒度粗；
  2. `interactive` 步骤会弹出外部独立控制台窗口，桌面体验割裂；
  3. 像 `agy -p` 这类在非 TTY 下容易卡死的 CLI，接入真实伪终端（PTY）后稳定性会大幅提升。
- **落地方案**：
  - 探索将 `node-pty` + `xterm.js` 作为**可选增强模块**（仅桌面端按需启用，纯 CLI 模式依然保持零依赖）：
    - `interactive` 步骤直接内嵌在桌面版控制台标签页里，支持完整 TUI、快捷键与实时插话；
    - 后台步骤可提供“安全沙箱 / 审批模式”选项：通过 Hook（如 Claude Code Hooks）或 CLI 权限事件流，把危险命令（`rm`、`git push --force`、写项目外路径、访问生产库命令）拦截成 `ui:request` 交由桌面端或手机端逐条放行。

### 4.2 GitLab / GitHub MR·PR 与 CI 失败自动巡检修复闭环
- **对标竞品**：**Agent Orchestrator**（`Untrivial-ai/agent-orchestrator`）
- **解决痛点**：当前 orcha 的闭环止步于“本地提交推送 + 回写 Jira”；代码推上去之后如果触发了 CI 单测失败、Lint 报错或同事留了 MR/PR Review 意见，仍需人工复制回来再跑一遍。
- **落地方案**：
  - 结合 `orcha` 已有的 Jira / Confluence 集成思路，增加 **GitLab / GitHub 适配器**（优先补齐国内企业高频使用的 **GitLab API**）：
    1. 推送需求分支后可选自动创建 MR/PR，并把 `report` 交付汇报自动填进 MR 描述；
    2. 结合 `schedule` 或任务后置观察者模式，轮询该 MR 的 Pipeline 状态与 Review 评论；
    3. 一旦检测到 CI 失败（自动拉取失败 Job 日志）或新的未解决评论，自动拉起局部修复任务，修完后推送新提交并回复评论。

### 4.3 内置 DevServer 托管与嵌入式预览（带错误自动回灌）
- **对标竞品**：**Vibe Kanban**、**1Code**
- **解决痛点**：前端需求开发完后，开发者仍需手动切终端起前端/后端服务、开浏览器、复制控制台报错再贴回给 Agent。
- **落地方案**：
  - 支持在项目 `.orcha/project.json` 中声明启动/检查命令（如 `devCmd: "npm run dev"`、`port: 5173`、`healthUrl`），支持多 Worktree 自动分配错开端口；
  - 在任务详情页新增「预览」标签页（Electron `webview` / 浏览器外链），并结合项目已有 Playwright/CDP 能力捕获 Console Error / 未捕获异常 / 5xx 网络请求；
  - 一键点击 **「把页面报错发给 AI 修」**，直接把报错堆栈 + 页面截图喂给修复步骤。

### 4.4 看板视图（Kanban）与可视化工作流 DAG 编辑器
- **对标竞品**：**Vibe Kanban**、**Superset**、**1Code**（同时兑现 `README.md` 路线图）
- **解决痛点**：
  1. 当任务级 Worktree 开启后，同一时间可能有 5~10 个任务处于排队、分析、待拍板、开发中、待审阅、已提交等不同阶段，左侧窄列表不再直观；
  2. 修改 `workflows/*.json` 目前只能手写 JSON，对非重度用户有门槛。
- **落地方案**：
  - **看板视图（Kanban）**：在「任务」页提供「列表 / 看板」切换，按列聚合：`待开始 / 队列` → `AI 执行中` → `等你拍板 / 追问` → `待 Diff 审阅` → `已交付`，支持直接从 Jira 待办清单批量导入卡片；
  - **可视化工作流编辑器**：把 `steps` / `parallel` / `loop` / `approve` / `when` 渲染为直观的流程图卡片，支持拖拽排序、下拉切换每个角色对应的 CLI 工具、点击节点编辑 Prompt 和 `use` 能力清单，底层仍输出 100% 标准可读的 JSON 工作流文件。

### 4.5 统一 MCP / Skill / Rule 可视化管理中心
- **对标竞品**：**Opcode**、**AionUi**
- **解决痛点**：现在同时装了 Claude Code、Codex、Antigravity (agy)、Gemini CLI、OpenCode 的开发者，要维护 4~5 套不同路径和格式的 MCP 配置、Skills 目录和 Rules 文件（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`），极易不同步。
- **落地方案**：
  - 将只读的 `src/skills.js` 升级为 **统一能力管理页**：
    - 一屏对比各 CLI 已装的 Skill / MCP / Rules；
    - 支持一键把某个项目的公共规则或通用 MCP 同步分发到多个 CLI（自动做 JSON / TOML 格式转换）；
    - 支持在步骤级按需开关特定 MCP（减少工具列表膨胀导致的 Token 浪费）。

---

## 五、P3 方向（长期生态与团队协同）

### 5.1 团队共享工作流市场与模板规范
- 支持从企业内部 Git 仓库一键拉取/同步团队标准工作流（如“Java 后端标准开发流”“前端组件库升级流”“线上 Bug 紧急排查流”）与角色 Prompt 模板，类似 `.orcha/workflows` 的集中分发机制，让团队最佳实践快速复制给每位成员。

### 5.2 远端 / 容器化执行节点（Agent Fleet）
- **对标竞品**：**Orchestratia**、**CloudCLI**
- 允许把单个步骤或整条任务派发到局域网 Linux 构建机、SSH 开发机或 Docker 容器中执行（解决“本机 Windows 跑不动特定 Linux 编译环境”或“想把重型任务甩到高性能内网服务器跑，本地只做中控台”的诉求）。

### 5.3 轻量级团队动态墙与交付度量
- **对标竞品**：**Happy**（Team Visibility Feed）
- 可选将任务元数据（不含源码）上报到团队内部看板，汇总各项目的 AI 辅助交付数、一次审核通过率、Jira 平均闭环耗时与高频缺陷类型，帮助研发团队持续优化提示词、自动化测试和规范文档。

---

## 六、分阶段演进全景图

```mermaid
flowchart LR
    subgraph Now["Phase 1: 夯实地基 (详见 core-upgrades-plan.md)"]
        A1["测试 + Lint 基建"]
        A2["渲染层 ESM 模块化"]
        A3["任务级 Worktree 并行"]
        A4["Diff 行级批注修复"]
        A5["远程/IM 审批通道"]
    end

    subgraph Mid["Phase 2: 体验与稳定性跃迁 (P1)"]
        B1["步骤级 Checkpoint 回滚"]
        B2["多账号/Provider 限流切换"]
        B3["跨会话项目记忆沉淀"]
        B4["预算熔断 + 性价比看板"]
        B5["工具矩阵实测 + --probe 体检"]
    end

    subgraph High["Phase 3: 深度闭环与可视化 (P2)"]
        C1["可选嵌入式 PTY + 细粒度权限拦截"]
        C2["GitLab/GitHub MR + CI 自动修复"]
        C3["DevServer 托管 + 预览报错回灌"]
        C4["看板视图 + DAG 工作流编辑器"]
        C5["统一 MCP/Skill/Rule 跨工具同步"]
    end

    subgraph Future["Phase 4: 团队化与多节点 (P3)"]
        D1["团队工作流仓库同步"]
        D2["SSH/容器远端执行节点"]
        D3["团队交付效能度量"]
    end

    Now --> Mid --> High --> Future
```

---

## 七、反向清单：明确“不做”的事项（防过度设计）

借鉴其他开源项目踩过的坑，orcha 后续演进建议坚守以下边界：
1. **不做强制云账号与中心化托管 SaaS**：本地优先、数据与代码不出内网，是企业研发场景最核心的信任基础（Vibe Kanban 等纯云化探索已证明本地优先的生命力更强）。
2. **不把核心引擎绑死在某个大而重的前端/后端框架上**：任何增强能力（PTY、Playwright、远程推送、GitLab 联动）均应以可选模块/适配器形态接入，保证纯 `node bin/orcha.js` 在最简环境下始终可用。
3. **不用 LLM 替代确定性流程控制**：坚持 `orcha` 用 JSON + `when` / `until` / `approve` 做确定性编排的核心哲学（与 Microsoft Conductor 异曲同工），避免让“总控 Agent”自由发挥浪费 Token 或跑偏。
