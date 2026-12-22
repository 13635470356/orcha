// 已知 AI CLI 工具注册表。
// args 中的占位符：
//   {{EDIT}}   -> 当步骤 mode 为 "edit" 时替换为 editArgs，否则删除
//   {{PROMPT}} -> promptVia 为 "arg"/"file" 时替换为提示词（file 模式会替换为"请读取某文件"的短指令）
//   {{DIRS}}   -> 每个额外代码目录展开一次 dirArgs（其中 {{DIR}} 换成目录路径）；没有额外目录时删除
//                 args 里没有 {{DIRS}} 的工具拿不到目录授权，只能从提示词里得知目录
//   {{RESUME}} -> 续接已有会话时替换为 resumeArgs（其中 {{SESSION}} 换成会话 ID）；新建会话时删除
//                 像 codex 这种用子命令恢复的工具，改用 resumeTemplate 替代整条 args
//   {{SESSION_ID}} -> 交互模式显式指定会话 ID 时替换为 sessionIdArgs（其中 {{SESSION}} 换成 UUID）；未传时删除
//   {{MODEL}}  -> 配置了模型（overrides.<工具>.model / 工作流 models.<角色> / 步骤 model）时替换为 modelArgs（其中 {{MODEL}} 换成模型名）；未配置时删除
// stream: JSON 流解析器类型（claude-json | codex-json | agy-json | opencode-json | gemini-json | copilot-json）
// promptVia:
//   stdin -> 提示词通过标准输入传入（最稳，不受 Windows 命令行 8191 字符限制）
//   file  -> 提示词写入文件，命令行只传一句"去读这个文件"（适合不支持 stdin 的工具）
//   arg   -> 直接作为参数传入（仅短提示词）
// interactiveArgs: 交互模式（完整 TUI，和直接用该 CLI 一样）的启动参数
// env: 后台调用时额外设置的环境变量
// 用户可在 ~/.orcha/config.json 的 overrides 中覆盖任意字段。

export const KNOWN_TOOLS = {
  claude: {
    name: 'Claude Code',
    bins: ['claude'],
    winExtraPaths: ['%USERPROFILE%\\.local\\bin\\claude.exe', '%APPDATA%\\npm\\claude.cmd'],
    versionArgs: ['--version'],
    args: ['-p', '--output-format', 'stream-json', '--verbose', '{{MODEL}}', '{{RESUME}}', '{{EDIT}}', '{{DIRS}}'],
    stream: 'claude-json', // 解析事件流，实时显示工具调用/思考文本、提取会话 ID 和 Token
    promptVia: 'stdin',
    modelArgs: ['--model', '{{MODEL}}'],
    // 辅助起草步骤（Jira 回写草稿、拆单筛选/语义分组）默认用的轻量模型；config.lightModel 优先，工作流设置了 expectModel 时不自动降级
    lightModel: 'sonnet',
    resumeArgs: ['--resume', '{{SESSION}}'],
    // -p 模式没人能点"同意"，acceptEdits 会拒绝 git/node 等命令和工作目录外的操作，所以改代码时放开全部权限
    editArgs: ['--permission-mode', 'bypassPermissions'],
    // 不用工具的辅助调用（Jira 回写起草、拆单筛选/语义分组）：关掉内置工具和全部 MCP，首请求上下文约 22k → 8k
    // {{EMPTY_MCP}} 由 runner 替换为空 MCP 配置文件路径（不直接传 JSON，规避 .cmd 走 shell 时的引号转义）
    noToolsArgs: ['--tools', '', '--strict-mcp-config', '--mcp-config', '{{EMPTY_MCP}}'],
    // 精简启动（步骤/工作流 lean）：关掉全部插件和 MCP、只留常用内置工具，首请求上下文约 39k → 17k；~/.claude/skills 与内置子代理仍可用
    // {{LEAN_SETTINGS}} 由 runner 替换为按用户 enabledPlugins 生成的「关闭插件」设置文件
    leanArgs: ['--tools', 'Bash,Read,Edit,Write,Grep,Glob,Skill,Agent', '--strict-mcp-config', '--mcp-config', '{{EMPTY_MCP}}', '--settings', '{{LEAN_SETTINGS}}'],
    // 精简启动但保留部分插件（lean.plugins，如 playwright）：不能禁 MCP；保留 ToolSearch 让 MCP 工具按需加载，否则工具定义会全量进上下文
    leanPluginArgs: ['--tools', 'Bash,Read,Edit,Write,Grep,Glob,Skill,Agent,ToolSearch', '--settings', '{{LEAN_SETTINGS}}'],
    // --add-dir 是可变参数，会吞掉后面的非选项参数，所以交互模式下放在 {{PROMPT}} 之后
    dirArgs: ['--add-dir', '{{DIR}}'],
    sessionIdArgs: ['--session-id', '{{SESSION}}'],
    interactiveArgs: ['{{SESSION_ID}}', '{{MODEL}}', '{{EDIT}}', '{{PROMPT}}', '{{DIRS}}'],
    // 后台模式（-p）一轮结束进程就退出，后台子代理的结果收不回来：关掉后台任务，子代理一律前台等待
    env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
    strengths: '主控、长任务推理、整合',
    // 用于 orcha skills 列出能力；~ 为用户目录，. 为当前项目
    skillDirs: { skill: ['~/.claude/skills', './.claude/skills'], command: ['~/.claude/commands', './.claude/commands'], agent: ['~/.claude/agents', './.claude/agents'], plugin: ['~/.claude/plugins/installed_plugins.json'], rules: ['./CLAUDE.md', '~/.claude/CLAUDE.md'], mcp: ['./.mcp.json', '~/.claude.json'] },
  },
  codex: {
    name: 'Codex CLI',
    bins: ['codex'],
    winExtraPaths: ['%APPDATA%\\npm\\codex.cmd'],
    versionArgs: ['--version'],
    args: ['exec', '{{MODEL}}', '--json', '{{EDIT}}', '{{DIRS}}', '--skip-git-repo-check', '-'],
    resumeTemplate: ['exec', '{{MODEL}}', '{{DIRS}}', 'resume', '--json', '--skip-git-repo-check', '{{SESSION}}', '-'],
    stream: 'codex-json',
    promptVia: 'stdin',
    modelArgs: ['-m', '{{MODEL}}'],
    editArgs: ['--full-auto'],
    dirArgs: ['--add-dir', '{{DIR}}'],
    interactiveArgs: ['{{MODEL}}', '{{EDIT}}', '{{DIRS}}', '{{PROMPT}}'],
    strengths: '代码审核、参数检查',
    skillDirs: { skill: ['~/.codex/skills', '~/.agents/skills', './.agents/skills'], command: ['~/.codex/prompts'], rules: ['./AGENTS.md', '~/.codex/AGENTS.md'], mcp: ['~/.codex/config.toml'] },
  },
  agy: {
    name: 'Antigravity CLI',
    bins: ['agy'],
    winExtraPaths: ['%LOCALAPPDATA%\\Programs\\antigravity-cli\\agy.exe'],
    versionArgs: ['--version'],
    args: ['-p', '{{PROMPT}}', '--output-format', 'stream-json', '{{RESUME}}', '{{EDIT}}', '{{DIRS}}'],
    stream: 'agy-json',
    promptVia: 'file',
    resumeArgs: ['--resume', '{{SESSION}}'],
    editArgs: ['--mode', 'accept-edits'],
    dirArgs: ['--add-dir', '{{DIR}}'],
    interactiveArgs: ['{{EDIT}}', '-i', '{{PROMPT}}', '{{DIRS}}'],
    strengths: '前端、需求理解（Gemini 模型）',
    skillDirs: { skill: ['~/.gemini/antigravity-cli/skills', '~/.agents/skills', './.agents/skills'], plugin: ['~/.gemini/antigravity-cli/plugins'], rules: ['./GEMINI.md', './AGENTS.md'], mcp: ['~/.gemini/antigravity-cli/settings.json'] },
    note: 'agy -p 在非 TTY 下有已知卡住/吞输出问题，已用超时兜底；不行可改用 gemini',
  },
  gemini: {
    name: 'Gemini CLI',
    bins: ['gemini'],
    winExtraPaths: ['%APPDATA%\\npm\\gemini.cmd'],
    versionArgs: ['--version'],
    args: ['--output-format', 'stream-json', '{{MODEL}}', '{{RESUME}}', '{{EDIT}}'],
    stream: 'gemini-json',
    promptVia: 'stdin',
    modelArgs: ['-m', '{{MODEL}}'],
    resumeArgs: ['--resume', '{{SESSION}}'],
    editArgs: ['--approval-mode', 'auto_edit'],
    interactiveArgs: ['{{MODEL}}', '{{EDIT}}', '-i', '{{PROMPT}}'],
    strengths: '前端',
    skillDirs: { skill: ['~/.gemini/skills', './.gemini/skills'], command: ['~/.gemini/commands', './.gemini/commands'], plugin: ['~/.gemini/extensions'], rules: ['./GEMINI.md', '~/.gemini/GEMINI.md'], mcp: ['~/.gemini/settings.json'] },
  },
  opencode: {
    name: 'OpenCode',
    bins: ['opencode'],
    winExtraPaths: ['%APPDATA%\\npm\\opencode.cmd'],
    versionArgs: ['--version'],
    args: ['run', '--format', 'json', '{{RESUME}}', '{{PROMPT}}'],
    stream: 'opencode-json',
    promptVia: 'file',
    resumeArgs: ['--session', '{{SESSION}}'],
    editArgs: [],
    interactiveArgs: ['--prompt', '{{PROMPT}}'],
    strengths: '多模型切换',
    skillDirs: { command: ['~/.config/opencode/command', './.opencode/command'], agent: ['~/.config/opencode/agent', './.opencode/agent'], rules: ['./AGENTS.md'] },
  },
  qwen: {
    name: 'Qwen Code',
    bins: ['qwen'],
    versionArgs: ['--version'],
    args: ['-p', '{{PROMPT}}', '--output-format', 'stream-json', '{{RESUME}}', '{{EDIT}}'],
    stream: 'claude-json',
    promptVia: 'file',
    resumeArgs: ['--resume', '{{SESSION}}'],
    editArgs: ['--yolo'],
    interactiveArgs: ['-i', '{{PROMPT}}'],
    unverified: true,
  },
  copilot: {
    name: 'GitHub Copilot CLI',
    bins: ['copilot'],
    versionArgs: ['--version'],
    args: ['-p', '{{PROMPT}}', '--output-format=json', '{{RESUME}}', '{{EDIT}}'],
    stream: 'copilot-json',
    promptVia: 'file',
    resumeArgs: ['--resume={{SESSION}}'],
    editArgs: ['--allow-all-tools'],
    interactiveArgs: ['-i', '{{PROMPT}}'],
    unverified: true,
  },
  cursor: {
    name: 'Cursor Agent',
    bins: ['cursor-agent'],
    versionArgs: ['--version'],
    args: ['-p', '--output-format', 'stream-json', '{{RESUME}}', '{{EDIT}}', '{{PROMPT}}'],
    stream: 'claude-json',
    promptVia: 'file',
    resumeArgs: ['--resume', '{{SESSION}}'],
    editArgs: ['--force'],
    interactiveArgs: ['{{PROMPT}}'],
    unverified: true,
  },
};
