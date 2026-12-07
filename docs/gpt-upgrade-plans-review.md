# aiflow 核心升级与生态路线图审查

审查对象为 [核心升级方案](core-upgrades-plan.md) 与 [生态路线图](ecosystem-roadmap.md)。实现依据为 `c7ee74d` 的工作区源码。P0 是功能开放前的安全门槛，P1 是对应阶段开工或交付前须定下的契约，P2 是可随实现补齐的验收项。

## P0

### 1. 远程审批需要独立的服务端权限边界

核心 §2.3 把远程白名单写成可选开关。当前 Web 入口会把已鉴权的 `/api/` 请求通用转发，本机 API 同时包含文件读取、系统配置、Git 收尾、启动任务等能力。即使只开放 `ui:respond`，当前待处理记录也没有保存请求类型和可选动作，响应入口会直接把客户端值交回 Runner。相同的交互通道还承载选文件、交互终端和拍板改分支。 [方案](core-upgrades-plan.md#L154) · [Web 转发](../desktop/server.js#L50) · [本机 API](../desktop/api.js#L135) · [待处理记录](../desktop/api.js#L34) · [响应入口](../desktop/api.js#L244) · [分支覆盖](../src/runner.js#L750)

M3 应固定远程白名单。服务端只提供授权范围内的任务状态、审批详情及 `approve` / `answer` 提交，每次按主体、项目、任务和请求校验，响应只接受服务端登记的动作、目标和受限文本。详情由已授权请求的快照生成。路径、改分支、`run:fixComments`、配置、任意启动任务、未来 PTY 命令放行都留在本机权限面。验收覆盖同名渠道的越权请求类型、越权任务、非法动作、过期请求，以及客户端提交本机路径或分支字段时的拒绝。 [按批注修复](core-upgrades-plan.md#L222) · [PTY 路线图](ecosystem-roadmap.md#L92)

### 2. HTTPS、CSRF、短链与 SSE 要使用同一套授权

当前 SSE 将原始事件广播给所有已连接客户端，刷新时还会回放全局待处理请求。请求与任务事件可能带绝对路径、输入和方案正文。`SameSite=Strict` 只覆盖部分浏览器行为，短链的单请求范围也需要贯穿登录、快照、实时事件和最终响应。 [方案](core-upgrades-plan.md#L156) · [广播与回放](../desktop/server.js#L21) · [事件载荷](../desktop/api.js#L34) · [任务视图](../src/jobs.js#L24)

非回环入口须经受信 HTTPS，定义可信代理与 `Host` / `Origin` 校验，使用 `Secure`、`HttpOnly`、host-only 会话 Cookie，状态变更统一走带 CSRF 防护的 POST。短链接的 GET 只到达确认页，显式 POST 才能兑换请求授权或提交决定。令牌绑定用途、请求和期限，并排除在访问日志及 Referer 之外。SSE 建连、快照、回放和实时推送都按会话与资源过滤并最小化载荷，过期或撤销时断流。验收至少包含跨站提交、短链预取、重放、跨任务订阅和流中撤权。HTTP 入口应限制请求体大小，SSE 应限制连接与慢客户端积压。 [Cookie 与短链](core-upgrades-plan.md#L157) · [当前 HTTP 处理](../desktop/server.js#L41)

## P1

### 3. Worktree 并发先解决运行标识和跨入口互斥

放开同项目并发后，同一秒启动的任务会共用当前秒级 `runId`，从而覆盖运行记录、素材、Diff，并可能争用任务分支。方案中的 `JobManager` 短锁还覆盖不到直调 Runner 的 CLI、另一进程的 Web 或 Electron，以及仅检查当前记录是否运行的手工收尾。`apply` 若直接复用 `G.applyPatch()`，三方应用路径还需处理暂存区影响。 [方案](core-upgrades-plan.md#L73) · [运行 ID](../src/runner.js#L939) · [进程内排队](../src/jobs.js#L29) · [CLI](../src/cli.js#L75) · [手工收尾](../desktop/api.js#L205) · [补丁应用](../src/git.js#L219)

先原子分配唯一运行目录和 ID。以规范化的真实工作区与目标 Git ref 为写锁键，让直接编辑、`apply`、记录页收尾和恢复路径共享互斥规则。多仓按固定顺序取锁，逐仓预检并记录结果，部分成功后能继续或显式回退。进入人工确认前后要重验基线和目标状态。验收同秒启动、路径别名、CLI 与桌面争用，以及多仓第二个仓失败后的恢复。

### 4. 多仓映射要贯穿任务、步骤和产物路径

现有步骤级并行只为主仓建 lane，子步骤仍继承 `env.dirs`，最终只把主仓补丁应用到父工作区。仅把 `--dir` 指向任务级副本，会让多个 lane 继续写同一个额外仓库。当前还支持 `wf.dirs`、`step.dirs`、仓库子目录和非 Git 容器下的惰性子仓。素材复制使用从执行目录回算的相对路径，记录留在主项目时，该路径可能包含 `..` 并越出 lane 根目录。 [方案](core-upgrades-plan.md#L79) · [lane 创建及素材复制](../src/runner.js#L521) · [lane 合并](../src/runner.js#L556) · [步骤目录](../src/runner.js#L672) · [基线发现](../src/runner.js#L889)

为每个允许写入的仓记录仓库身份、原始根目录、调用子目录后缀、任务根和 lane 根，解析模板目录后也要经过同一映射。为 prompt、输入和产物约定执行树内部路径，运行记录单独归档。首版可先支持主仓隔离加步骤级嵌套，对多仓可写的步骤级并行明确拒绝，待逐仓合并语义就绪后再开放。验收覆盖 `--dir` 子路径、主仓从子目录运行、嵌套循环与续跑命名、额外仓中途失败，以及主工作区和相邻任务内容未被写入。 [提示词文件定位](../src/runner.js#L221)

### 5. 临时工作分支和最终交付必须各自确定

提前创建或检出交付分支会早于 `[[BRANCH]]` 建议及拍板覆盖。反过来，若直接复用 `postrun.js`，临时分支会被判为非保护分支，自动派生可能跳过。`includeDirty` 若把快照提交作为交付分支祖先，原来未提交的用户改动已进入分支历史，收尾按文件过滤也无法将其剔除。 [方案](core-upgrades-plan.md#L79) · [分支优先级](../src/postrun.js#L41) · [派生条件](../src/postrun.js#L185) · [快照提交](../src/git.js#L37) · [收尾文件过滤](../src/postrun.js#L160)

明确每仓的来源分支、基准、内部 ref 和最终交付 ref。按原有优先级在拍板后解析目标，基于来源分支判定保护规则，对已占用或已偏移的目标分支显式处理。`includeDirty` 只作为本地编辑上下文，提供从干净基线生成交付内容的规则，或首版拒绝它与自动推送组合。验收保护分支、拍板改名、`--no-branch`、同名分支已检出，以及 `done-unmet` 只本地提交或保留且不回写 Jira。 [拍板改名](../src/runner.js#L722) · [未达标收尾](../src/runner.js#L1021)

### 6. Windows 清理与续跑需要可恢复状态

当前 `removeWorktree()` 会在 Git 删除失败后尝试强删目录，然后进行仓库级 prune 和临时分支删除。Windows 的 `taskkill` 返回值未检查，交互窗口也可能在界面点完成后继续运行。只凭剩余分支重新挂载，无法恢复未提交内容。丢失 worktree 后，当前手工收尾还可能走兼容旧记录的宿主扫描。 [方案](core-upgrades-plan.md#L98) · [清理实现](../src/git.js#L56) · [进程退出](../src/proc.js#L50) · [交互窗口](../desktop/api.js#L55) · [手工收尾回退](../src/postrun.js#L465)

持久化每仓的 worktree 路径、Git 登记、内部 ref、基线和交付状态。清理按 lane 后父树的顺序核对归属、进程和未保存改动。文件占用时保留现场并标记待清理，允许重试，验证目录和登记均移除后才释放归属明确的临时 ref。隔离记录的续跑和手工收尾仅从其已验证的工作区或持久化 ref 恢复。验收 Windows 占用、停止及强制退出、创建一半、清理一半、以及无 `--commit` 时的修复和再提交。

### 7. Electron 原生 ESM 应作为 M1 的前置验证

仓库锁定 Electron `39.8.10`。主进程当前用 `BrowserWindow.loadFile()`，窗口开启 `sandbox` 和 `contextIsolation`，HTML 仍用普通 `<script>`。普通浏览器 `file://` 的模块 CORS 限制提示这条路径需要验证，但不能据此确定 Electron 该版本的实际表现。Web 端已能为嵌套 `.js` 提供 `text/javascript`，可独立验收。 [方案](core-upgrades-plan.md#L289) · [Electron 版本](../package-lock.json#L1659) · [窗口配置](../desktop/main.js#L95) · [加载入口](../desktop/main.js#L118) · [当前脚本](../desktop/renderer/index.html#L268) · [Web 静态文件](../desktop/server.js#L64)

大拆分前，先用最小模块入口覆盖静态导入、计划采用的动态导入、preload IPC 调用和推送。分别测试 Windows 源码启动、`dist:dir` 的 ASAR 产物与 `aiflow ui`，检查 CORS、CSP 和 MIME。若 `loadFile()` 受阻，验证 `standard`、`secure` 的自定义协议，由 `protocol.handle()` 从固定 renderer 根提供资源，保留现有安全设置并处理 `localStorage` 的 origin 迁移。本次确认了配置和本机版本，Electron 渲染运行与 ASAR 验收仍待执行。 [应用存储](../desktop/renderer/app.js#L51) · [Electron ESM](https://www.electronjs.org/docs/latest/tutorial/esm) · [自定义协议](https://www.electronjs.org/docs/latest/api/protocol) · [浏览器模块](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Modules)

### 8. 审批必须接入实际运行任务的宿主，并能从断线恢复

Electron 和 Web 各自执行 `createApi()`，各有一份 `pending` 和 `JobManager`，CLI 又用独立适配器。另起 `aiflow ui` 并不能审批既有 Electron 或 CLI 任务。当前 `jobs:pending` 只有 ID，SSE 另存一份 backlog，响应路由在业务验证前移除 backlog，成功响应也缺少统一的取消广播。仅重拉 `jobs:list` 和 `jobs:pending` 无法还原弹窗正文或解决重放与新事件的竞态。 [交互方案](core-upgrades-plan.md#L124) · [重连方案](core-upgrades-plan.md#L331) · [Electron 宿主](../desktop/main.js#L33) · [Web 宿主](../desktop/server.js#L35) · [CLI 入口](../src/cli.js#L75) · [待处理接口](../desktop/api.js#L225)

确定首版支持的运行宿主，把远程入口接入该宿主的同一份待处理状态。先登记请求再发布，成功、取消和过期从同一处生成事件。以带版本的授权快照和事件顺序去重并处理断线，客户端以服务端响应结果为准撤弹窗。IM 回调还要验证平台、操作者、会话及原请求关联，群机器人和通用 Webhook 首版可只出站。默认通知只发最小状态，摘要和全文须明确允许发送。验收包括桌面与手机同时提交、响应丢失再连、旧通知重复回调，以及宿主重启后旧请求失效。 [IM 渠道](core-upgrades-plan.md#L146) · [Web 回放](../desktop/server.js#L24)

### 9. 行级批注必须锚定不可变 Diff，修复必须走同一写入规则

例子用路径和行号关联可重写的 `changes.diff`。插行、重命名、旧侧删除行、多仓同路径和多轮修复都可能让行号换义。方案在调用结束后将批注置为 `addressed`，也缺少对部分失败和重复提交的定义。现有 Runner 在 `finally` 里从每仓基线重生成 Diff，记录页收尾则另读取该运行的记录。 [批注数据](core-upgrades-plan.md#L197) · [修复流程](core-upgrades-plan.md#L222) · [现有 Diff 生成](../src/runner.js#L1044) · [手工收尾](../src/postrun.js#L519)

用仓库 ID、不可变 Diff 版本、旧新路径、侧和范围绑定批注。新版本里的陈旧锚点需重新定位或人工确认。修复以目标版本及批注 ID 幂等入队，复用对应仓的写锁，验证工作区仍与该版本匹配，再原子更新本轮 Diff 和批注状态。记录可复查的修复结果，未确认和失败条目继续可见。验收重复点击、修复期间手工编辑或提交、分支已交付、部分失败和多仓重名文件。性能上在读取和解析前执行限额，覆盖带转义路径的 Git Diff、二进制和大文件，避免在全量解析之后才折叠。 [Diff 解析与折叠](core-upgrades-plan.md#L183)

### 10. 路线图的 Checkpoint 回滚需要单独定义执行语义

`G.snapshot()` 以临时索引捕获工作树和未忽略的未跟踪文件，无法还原原本的 staged/unstaged 状态。只存提交 ID 也不足以长期保留对象，当前续跑已经有基线对象失效时的降级。`planResume()` 只支持异常状态和顶层续跑位置，循环从头开始，已有会话仍可能保留回滚点之后的上下文。 [路线图](ecosystem-roadmap.md#L47) · [快照](../src/git.js#L33) · [续跑定位](../src/runner.js#L844) · [基线失效处理](../src/runner.js#L978)

首版将范围限定为隔离任务中的顶层写入边界，纳入 `type: write`，保留可回收的 Git 引用及对应的运行上下文。回滚从该边界派生新运行，原运行留档，会话从一致边界重建。明确哪些本地代码状态会恢复，已推送、Jira 已回写等外部动作要有独立处理。验收保留期内对象可恢复、循环及多仓未支持时有明确提示、续跑不复用回滚点之后的状态。 [写入步骤](../src/runner.js#L763)

### 11. 路线图里的执行与凭据扩张需要逐项定义信任边界

- **账号与预算。** 当前会话按工具与 `cwd` 匹配，调用的 `env` 会传给子进程，用量可能为空或直到调用完成才可用。账号切换应把 profile 身份纳入会话键，凭据以受控引用取得，避免进入普通配置响应、持久日志或事件。只在可确认适合重试的边界自动切换，编辑调用部分成功时保留现场。预算区分未知用量与真实零消耗，首版按步骤或调用边界做准入与结算，声明超出上限的可能性，再对具备用量事件的工具加过程内止损。 [路线图](ecosystem-roadmap.md#L63) · [会话匹配](../src/runner.js#L320) · [进程环境与计量](../src/runner.js#L276) · [配置响应](../desktop/api.js#L135)
- **PTY 与预览。** PTY 负责交互 I/O，权限承诺应建立在具备强制执行能力的 CLI 或操作系统机制上，逐工具声明覆盖范围。项目预览应使用独立视图或外部浏览器，隔离应用 preload 与 IPC 权限，并限制导航及日志采集范围。当前主进程通用 IPC 未验证发送方，应在引入项目页面前明确可信主 frame。 [PTY 和预览](ecosystem-roadmap.md#L92) · [IPC 入口](../desktop/main.js#L70)
- **外部配置与自动修复。** 共享工作流、社区工具定义、MCP 同步和项目 `devCmd` 都能影响本机执行。现有 `when` / `until` 通过 `new Function` 求值，不能把导入的工作流当成纯数据。导入应先展示来源、版本和差异，经本地确认后启用。CI 日志与评审评论应作为不可信输入处理，首版只生成交付草稿或隔离工作区改动，推送与回复由人工确认，再评估去重、重试上限和仓库授权。 [工具扩展](ecosystem-roadmap.md#L80) · [CI 修复](ecosystem-roadmap.md#L103) · [共享能力](ecosystem-roadmap.md#L129) · [表达式求值](../src/runner.js#L52)

## P2

### 12. Windows 测试入口和渲染订阅需要可复现验收

- **测试脚本。** 核心 §4.4 使用 `**/*.test.js`，在本机 Windows Node `20.19.4` 验证，`node --test 'src/**/stats.js'` 找不到路径，直接传 `src/stats.js` 可以加载。改用兼容最低支持版本的显式文件列表或可靠发现入口，并将最低 Node 18 与 Windows 纳入验收。Node 参数写为 `--experimental-test-coverage`，覆盖率命令另行明确所需版本。现有跟踪文件和 `package.json` 未见 Playwright 测试入口，Web 与 Electron 冒烟的执行方式需要单独落定。 [测试矩阵](core-upgrades-plan.md#L250) · [脚本](core-upgrades-plan.md#L260) · [包配置](../package.json#L9)
- **订阅释放。** preload 绑定匿名 IPC 回调，Web 订阅也只追加。仅规定页面 `mount` / `unmount` 无法保证实际注销或避免重复事件。可由应用入口集中管理一个 IPC/SSE 订阅，再向页面提供可释放的 Store 订阅。验收反复切页和重连后一次事件只更新一次，日志数据与 DOM 都有界。 [渲染方案](core-upgrades-plan.md#L331) · [preload](../desktop/preload.cjs#L4) · [Web 订阅](../desktop/renderer/app.js#L4)
