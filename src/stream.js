// 各 CLI JSON 事件流解析与 Token 归一化（零依赖）。
// 统一向 runner.js 填充 state：
//   sessionId: string | null     本轮拿到的会话 / 对话 / 线程 ID
//   result: string               最终回复文本
//   cost: number | null          费用（美元，工具返回才有）
//   isError: boolean             事件流里是否显式报错
//   errorText: string            流内错误说明
//   tokens: { in, cacheRead, out, total } | null        本次调用的归一化 Token
//   cumTokens: { in, cacheRead, out, total } | null     累计口径（跨 --resume 续接时用于算增量）
//   cumCost: number | null                              累计费用（无增量字段时跨续接算增量）
//   partial: boolean | undefined                        无 result 事件时按消息兜底累加的标记
//   models: Record<string, number> | undefined          主会话（parent_tool_use_id 为空）各实际模型出现次数
//   modelDrift: { expected, actual } | undefined        检测到主会话模型漂移时的信息
// 以下仅 claude-json 填充：
//   requests: number             全部 assistant 请求数（含子代理，按 message.id 去重）
//   mainRequests: number         主会话 assistant 请求数（parent_tool_use_id 为空，按 message.id 去重）
//   peakContext: number          主会话单条 assistant 的 input + cacheRead + cacheCreation 最大值
//   toolOutputs: { main, sub }   tool_result 字符统计，各为 { count, big(>8192 字符次数), maxChars, totalChars }

/** 构造归一化 Token 对象：in = 未缓存输入（含 cache_creation），cacheRead = 缓存读，out = 输出（含推理） */
export function makeTokens(inUncached = 0, cacheRead = 0, out = 0) {
  const i = Math.max(0, Math.round(Number(inUncached) || 0));
  const c = Math.max(0, Math.round(Number(cacheRead) || 0));
  const o = Math.max(0, Math.round(Number(out) || 0));
  const total = i + c + o;
  return total > 0 ? { in: i, cacheRead: c, out: o, total } : null;
}

/** 构造原始细粒度用量对象：单独保留未缓存输入、缓存创建、缓存读取和输出，不把缓存创建再次加进 total */
export function makeRawUsage(inputUncached = 0, cacheCreation = 0, cacheRead = 0, output = 0) {
  const iu = Math.max(0, Math.round(Number(inputUncached) || 0));
  const cc = Math.max(0, Math.round(Number(cacheCreation) || 0));
  const cr = Math.max(0, Math.round(Number(cacheRead) || 0));
  const o = Math.max(0, Math.round(Number(output) || 0));
  return (iu + cc + cr + o) > 0 ? { inputUncached: iu, cacheCreation: cc, cacheRead: cr, output: o } : null;
}

export function diffRawUsage(cur, prev) {
  if (!cur) return null;
  if (!prev) return cur;
  return makeRawUsage(
    (cur.inputUncached || 0) - (prev.inputUncached || 0),
    (cur.cacheCreation || 0) - (prev.cacheCreation || 0),
    (cur.cacheRead || 0) - (prev.cacheRead || 0),
    (cur.output || 0) - (prev.output || 0),
  );
}

/** 合并两份 Token */
export function addTokens(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return makeTokens(a.in + b.in, a.cacheRead + b.cacheRead, a.out + b.out);
}

/** 累计值相减得到本次增量（防止 codex / agy 恢复会话时重复计算前几轮 Token） */
export function diffTokens(cur, prev) {
  if (!cur) return null;
  if (!prev) return cur;
  return makeTokens(cur.in - prev.in, cur.cacheRead - prev.cacheRead, cur.out - prev.out);
}

/** 写 *.stream.jsonl 时默认跳过的无用流事件（思考计数、心跳、纯进度等）；开启 fullStreamLog 后全部记录 */
export function isNoisyStreamEvent(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return false; }
  if (!ev || typeof ev !== 'object') return false;
  // claude / gemini / cursor 族
  if (ev.type === 'tool_progress' || ev.type === 'stream_event') return true;
  if (ev.type === 'system' && (ev.subtype === 'thinking_tokens' || ev.subtype === 'task_progress')) return true;
  // agy：逐字增量推送太多，保留 DONE / result / init 即可
  if (ev.event === 'step_update' && ev.step_update?.state === 'ACTIVE' && ev.step_update?.text_delta != null) return true;
  return false;
}

function summarizeInput(inp = {}) {
  if (typeof inp === 'string') return inp.length > 160 ? inp.slice(0, 157) + '...' : inp;
  const v = inp.file_path || inp.path || inp.command || inp.cmd || inp.pattern || inp.url || inp.description || inp.skill || inp.prompt || inp.query;
  const s = v ? String(v) : JSON.stringify(inp);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

function sumModelUsageMap(map) {
  const entries = map && typeof map === 'object' ? Object.entries(map) : [];
  if (!entries.length) return { tokens: null, rawUsage: null, cost: null, modelBreakdown: null };
  let iu = 0, cc = 0, c = 0, o = 0, cost = 0, hasCost = false;
  const modelBreakdown = {};
  for (const [modelName, m] of entries) {
    if (!m || typeof m !== 'object') continue;
    const miu = m.inputTokens || 0;
    const mcc = m.cacheCreationInputTokens || 0;
    const mcr = m.cacheReadInputTokens || 0;
    const mo = m.outputTokens || 0;
    iu += miu;
    cc += mcc;
    c += mcr;
    o += mo;
    if (typeof m.costUSD === 'number') { cost += m.costUSD; hasCost = true; }
    modelBreakdown[modelName] = {
      inputUncached: miu,
      cacheCreation: mcc,
      cacheRead: mcr,
      output: mo,
      ...(typeof m.costUSD === 'number' ? { costUsd: m.costUSD } : {}),
    };
  }
  return {
    tokens: makeTokens(iu + cc, c, o),
    rawUsage: makeRawUsage(iu, cc, c, o),
    cost: hasCost ? cost : null,
    modelBreakdown: Object.keys(modelBreakdown).length ? modelBreakdown : null,
  };
}

function matchesExpectedModel(actual, expectModel) {
  if (!expectModel) return true;
  const list = Array.isArray(expectModel) ? expectModel : [expectModel];
  const a = String(actual || '').toLowerCase();
  return list.some((e) => {
    const t = String(e || '').toLowerCase();
    return t && (a === t || a.includes(t));
  });
}

/** Claude Code（同时兼容 Cursor / Qwen 等相似 stream-json） */
function claudeHandler(ui, tool, stepId, state, prevCum = null, prevCumCost = null, opts = null) {
  let lastText = '';
  let hasResult = false;
  let anonIdx = 0;
  const msgUsage = new Map();
  const seenReqIds = new Set();
  const seenMainReqIds = new Set();
  const seenToolResultIds = new Set();
  const seenMainModelIds = new Set();
  let firstMainModel = null;
  let driftReported = false;
  const sumFallbackUsage = () => {
    let iu = 0, cc = 0, c = 0, o = 0;
    for (const u of msgUsage.values()) {
      iu += u.input_tokens || 0;
      cc += u.cache_creation_input_tokens || 0;
      c += u.cache_read_input_tokens || 0;
      o += u.output_tokens || 0;
    }
    return { tokens: makeTokens(iu + cc, c, o), rawUsage: makeRawUsage(iu, cc, c, o) };
  };
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    if (ev.session_id && !state.sessionId) state.sessionId = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init') {
      const n = (x) => (Array.isArray(x) ? x.length : 0);
      ui.event('tool-meta', { tool, stepId, text: `模型 ${ev.model || '?'} · 工具 ${n(ev.tools)} · MCP ${n(ev.mcp_servers)} · 斜杠命令/skill ${n(ev.slash_commands) + n(ev.skills)} · 插件 ${n(ev.plugins)}` });
    } else if (ev.type === 'assistant') {
      // T1.4: 只统计 parent_tool_use_id 为空的主会话 assistant 消息里的 message.model（子代理换模型不误报）
      // CLI 重试用尽后合成的接口报错消息（model=<synthetic>）不是真实模型回复，不参与模型统计与漂移判定
      const synthetic = ev.is_api_error_message === true || ev.message?.model === '<synthetic>';
      if (!ev.parent_tool_use_id && ev.message?.model && !synthetic) {
        const m = String(ev.message.model);
        const mid = ev.message?.id || ev.uuid;
        if (!mid || !seenMainModelIds.has(mid)) {
          if (mid) seenMainModelIds.add(mid);
          state.models ||= {};
          state.models[m] = (state.models[m] || 0) + 1;
          if (!firstMainModel) firstMainModel = m;
          const expectModel = opts?.expectModel;
          const bad = expectModel ? !matchesExpectedModel(m, expectModel) : (m !== firstMainModel);
          if (bad && !driftReported) {
            driftReported = true;
            state.modelDrift = { expected: expectModel || firstMainModel, actual: m };
            opts?.onModelDrift?.(state.modelDrift);
          }
        }
      }
      // 中断兜底 & 预算计数：对全部 assistant 消息（含子代理）按 message.id 去重累加 usage 与请求数
      const key = ev.message?.id || ev.uuid || `anon-${++anonIdx}`;
      seenReqIds.add(key);
      state.requests = seenReqIds.size;
      // 预算只计主会话：主会话（parent_tool_use_id 为空）请求另计，同样按 message.id 去重
      if (!ev.parent_tool_use_id) {
        seenMainReqIds.add(key);
        state.mainRequests = seenMainReqIds.size;
      }
      const u = ev.message?.usage;
      let fb = null;
      if (u && typeof u === 'object') {
        // 主会话单条消息的上下文规模（未缓存输入 + 缓存读 + 缓存创建），取最大值
        if (!ev.parent_tool_use_id) {
          const ctxTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          if (ctxTok > (state.peakContext || 0)) state.peakContext = ctxTok;
        }
        const tot = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
        const prev = msgUsage.get(key);
        const prevTot = prev ? (prev.input_tokens || 0) + (prev.cache_creation_input_tokens || 0) + (prev.cache_read_input_tokens || 0) + (prev.output_tokens || 0) : -1;
        if (tot >= prevTot) msgUsage.set(key, u);
        fb = sumFallbackUsage();
        if (!hasResult && fb.tokens) {
          state.tokens = fb.tokens;
          state.rawUsage = fb.rawUsage;
          state.partial = true;
        }
      } else {
        fb = sumFallbackUsage();
      }
      opts?.onUsageTick?.({ tokens: fb?.tokens?.total || 0, requests: seenReqIds.size, mainRequests: seenMainReqIds.size });
      const blocks = ev.message?.content;
      if (Array.isArray(blocks)) {
        const texts = [];
        for (const b of blocks) {
          if (b.type === 'text' && b.text.trim()) { texts.push(b.text); ui.event('tool-line', { tool, stepId, stream: 'stdout', text: b.text }); }
          if (b.type === 'tool_use') ui.event('tool-use', { tool, stepId, name: b.name, detail: summarizeInput(b.input) });
        }
        if (texts.length) lastText = texts.join('\n');
      } else if (typeof ev.message?.content === 'string' && ev.message.content.trim()) {
        lastText = ev.message.content;
        ui.event('tool-line', { tool, stepId, stream: 'stdout', text: ev.message.content });
      }
    } else if (ev.type === 'user') {
      // 可观测性：统计 tool_result 回灌上下文的字符量，按主会话 / 子代理分开
      const blocks = ev.message?.content;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (!b || b.type !== 'tool_result') continue;
          if (b.tool_use_id) {
            if (seenToolResultIds.has(b.tool_use_id)) continue;
            seenToolResultIds.add(b.tool_use_id);
          }
          // content 为字符串时取其长度；为数组时只累加 text 块的 text 长度（图片等非文本块不计入字符量）
          const c = b.content;
          const chars = typeof c === 'string' ? c.length
            : Array.isArray(c) ? c.reduce((n, x) => n + (x?.type === 'text' && typeof x.text === 'string' ? x.text.length : 0), 0)
              : 0;
          state.toolOutputs ||= {
            main: { count: 0, big: 0, maxChars: 0, totalChars: 0 },
            sub: { count: 0, big: 0, maxChars: 0, totalChars: 0 },
          };
          const t = ev.parent_tool_use_id ? state.toolOutputs.sub : state.toolOutputs.main;
          t.count++;
          if (chars > 8192) t.big++;
          if (chars > t.maxChars) t.maxChars = chars;
          t.totalChars += chars;
        }
      }
    } else if (ev.type === 'tool_call' && ev.subtype === 'started') {
      ui.event('tool-use', { tool, stepId, name: ev.tool_call?.name || ev.name || 'tool', detail: summarizeInput(ev.tool_call?.args || ev.args) });
    } else if (ev.type === 'result') {
      hasResult = true;
      delete state.partial;
      state.result = ev.result ?? lastText;
      state.isError = !!ev.is_error;
      if (state.isError && ev.result) state.errorText = String(ev.result);

      // 累计值（用于无 model_usage_since_last_result 的旧版 CLI 做差分）
      const cumMap = sumModelUsageMap(ev.modelUsage);
      let cumTokens = cumMap.tokens;
      let cumRaw = cumMap.rawUsage;
      if (!cumTokens && ev.usage) {
        const u = ev.usage;
        cumTokens = makeTokens((u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.cache_read_input_tokens || 0, u.output_tokens || 0);
        cumRaw = makeRawUsage(u.input_tokens || 0, u.cache_creation_input_tokens || 0, u.cache_read_input_tokens || 0, u.output_tokens || 0);
      }
      const rawCost = ev.total_cost_usd ?? ev.cost_usd ?? cumMap.cost ?? null;
      state.cumTokens = cumTokens;
      state.cumRawUsage = cumRaw;
      state.cumCost = rawCost;

      // 1. 优先使用 result.model_usage_since_last_result（本次增量，含 costUSD 与子代理用量，不重复叠加）
      const incMap = sumModelUsageMap(ev.model_usage_since_last_result);
      if (incMap.tokens) {
        state.tokens = incMap.tokens;
        state.rawUsage = incMap.rawUsage;
        if (incMap.modelBreakdown) state.modelBreakdown = incMap.modelBreakdown;
        state.cost = incMap.cost ?? (rawCost != null ? (prevCumCost != null ? Math.max(0, rawCost - prevCumCost) : rawCost) : (state.cost ?? null));
      } else if (cumTokens) {
        // 2. 旧版 CLI 退回到 modelUsage 累计值减 prevCum
        state.tokens = diffTokens(cumTokens, prevCum);
        state.rawUsage = diffRawUsage(cumRaw, opts?.prevCumRaw || null);
        if (cumMap.modelBreakdown) state.modelBreakdown = cumMap.modelBreakdown;
        state.cost = rawCost != null ? (prevCumCost != null ? Math.max(0, rawCost - prevCumCost) : rawCost) : (state.cost ?? null);
      } else {
        state.cost = rawCost ?? state.cost ?? null;
      }
      state.costSource = state.cost != null ? 'provider' : 'unknown';
    }
  };
}

/** Codex CLI（codex exec --json / codex exec resume --json） */
function codexHandler(ui, tool, stepId, state, prevCum) {
  const texts = [];
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    if (ev.type === 'thread.started' && ev.thread_id) {
      state.sessionId = ev.thread_id;
    } else if (ev.type === 'item.started' && ev.item) {
      const it = ev.item;
      if (it.type === 'command_execution') ui.event('tool-use', { tool, stepId, name: 'shell', detail: summarizeInput(it.command) });
      else if (it.type === 'mcp_tool_call') ui.event('tool-use', { tool, stepId, name: `${it.server || 'mcp'}:${it.tool || ''}`, detail: summarizeInput(it.arguments) });
      else if (it.type === 'file_change') ui.event('tool-use', { tool, stepId, name: 'edit', detail: summarizeInput(it.changes?.[0]?.path || '') });
    } else if (ev.type === 'item.completed' && ev.item) {
      const it = ev.item;
      if (it.type === 'agent_message' && it.text) {
        texts.push(it.text);
        state.result = texts.join('\n\n');
        ui.event('tool-line', { tool, stepId, stream: 'stdout', text: it.text });
      }
    } else if (ev.type === 'turn.completed') {
      // 收到 turn.completed 说明本轮已成功完成，复位可能残留的瞬态错误标志
      state.isError = false;
      state.errorText = '';
      if (ev.usage) {
        // codex 的 turn.completed.usage 是整个线程的累计值，且 input_tokens 包含 cached_input_tokens
        const u = ev.usage;
        const cacheRead = u.cached_input_tokens || 0;
        const inputUncached = Math.max(0, (u.input_tokens || 0) - cacheRead);
        const cacheCreation = u.cache_write_input_tokens || 0;
        const out = u.output_tokens || 0;
        state.cumTokens = makeTokens(inputUncached + cacheCreation, cacheRead, out);
        state.cumRawUsage = makeRawUsage(inputUncached, cacheCreation, cacheRead, out);
        state.tokens = diffTokens(state.cumTokens, prevCum);
        state.rawUsage = state.cumRawUsage;
        state.costSource = 'unknown';
      }
    } else if (ev.type === 'error') {
      const msg = ev.error?.message || ev.message || 'codex 执行失败';
      if (/Reconnecting\.\.\.\s*\d+\/\d+/.test(msg)) {
        // 瞬态重连只做提示，不置 isError
        ui.event('info', { level: 'warn', text: `[${tool}] ${msg}` });
      } else {
        state.isError = true;
        state.errorText = msg;
        ui.event('tool-line', { tool, stepId, stream: 'stderr', text: msg });
      }
    } else if (ev.type === 'turn.failed') {
      state.isError = true;
      state.errorText = ev.error?.message || ev.message || 'codex 执行失败';
      ui.event('tool-line', { tool, stepId, stream: 'stderr', text: state.errorText });
    }
  };
}

/** Antigravity CLI（agy -p --output-format stream-json） */
function agyHandler(ui, tool, stepId, state, prevCum) {
  let stepTokens = null;
  let deltaBuf = '';
  const flushBuf = () => {
    if (!deltaBuf) return;
    if (deltaBuf.trim()) ui.event('tool-line', { tool, stepId, stream: 'stdout', text: deltaBuf });
    deltaBuf = '';
  };
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    const cid = ev.conversation_id || ev.step_update?.conversation_id || ev.result?.conversation_id;
    if (cid && !state.sessionId) state.sessionId = cid;
    if (ev.event === 'init' && ev.init) {
      const n = Array.isArray(ev.init.tools) ? ev.init.tools.length : 0;
      ui.event('tool-meta', { tool, stepId, text: `权限 ${ev.init.permission_mode || '-'} · 工具 ${n}` });
    } else if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      if (su.step_type === 'agent_response') {
        if (su.text_delta) {
          deltaBuf += su.text_delta;
          if (deltaBuf.includes('\n')) flushBuf();
        }
        if (su.state === 'DONE') flushBuf();
      } else if (su.state === 'ACTIVE' && (su.tool_name || (su.step_type && !['user_input', 'system_message', 'thinking'].includes(su.step_type)))) {
        flushBuf();
        ui.event('tool-use', { tool, stepId, name: su.tool_name || su.step_type, detail: summarizeInput(su.tool_input || su.summary || '') });
      }
      // agy 每个 DONE 步骤的 usage 是本步独立增量，累加即可得到本次调用的精确消耗
      if (su.state === 'DONE' && su.usage) {
        const u = su.usage;
        stepTokens = addTokens(stepTokens, makeTokens(u.input_tokens || 0, u.cache_read_tokens || u.cached_input_tokens || 0, u.output_tokens || 0));
      }
    } else if (ev.event === 'result' && ev.result) {
      flushBuf();
      const r = ev.result;
      if (r.response != null) state.result = String(r.response);
      if (r.status && r.status !== 'SUCCESS') {
        state.isError = true;
        state.errorText = r.error || r.message || `status=${r.status}`;
      }
      if (r.usage) {
        const u = r.usage;
        state.cumTokens = makeTokens(u.input_tokens || 0, u.cache_read_tokens || u.cached_input_tokens || 0, u.output_tokens || 0);
      }
      // 优先用本次 step_update 累加值（避免续接会话时重复计算），没有再按累计差值算
      state.tokens = stepTokens || diffTokens(state.cumTokens, prevCum);
    }
  };
}

/** OpenCode CLI（opencode run --format json） */
function opencodeHandler(ui, tool, stepId, state) {
  const texts = [];
  let sumCost = 0, hasCost = false;
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    const sid = ev.sessionID || ev.session_id || ev.part?.sessionID;
    if (sid && !state.sessionId) state.sessionId = sid;
    if (ev.type === 'text' && ev.part?.text) {
      texts.push(ev.part.text);
      state.result = texts.join('');
      ui.event('tool-line', { tool, stepId, stream: 'stdout', text: ev.part.text });
    } else if (ev.type === 'tool_use' && ev.part) {
      ui.event('tool-use', { tool, stepId, name: ev.part.tool || 'tool', detail: summarizeInput(ev.part.state?.input || ev.part.input) });
    } else if (ev.type === 'step_finish' && ev.part) {
      const t = ev.part.tokens;
      if (t) {
        const i = (t.input || 0) + (t.cache?.write || 0);
        const c = t.cache?.read || 0;
        const o = (t.output || 0) + (t.reasoning || 0);
        state.tokens = addTokens(state.tokens, makeTokens(i, c, o));
      }
      if (typeof ev.part.cost === 'number') { sumCost += ev.part.cost; hasCost = true; state.cost = sumCost; }
    } else if (ev.type === 'error') {
      state.isError = true;
      state.errorText = ev.error?.message || ev.message || 'opencode 执行失败';
      ui.event('tool-line', { tool, stepId, stream: 'stderr', text: state.errorText });
    }
  };
}

/** Gemini CLI（gemini --output-format stream-json） */
function geminiHandler(ui, tool, stepId, state) {
  const texts = [];
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    if (ev.session_id && !state.sessionId) state.sessionId = ev.session_id;
    if (ev.type === 'init' && ev.model) {
      ui.event('tool-meta', { tool, stepId, text: `模型 ${ev.model}` });
    } else if (ev.type === 'message' && ev.role === 'assistant' && ev.content) {
      texts.push(ev.content);
      state.result = texts.join('');
      ui.event('tool-line', { tool, stepId, stream: 'stdout', text: ev.content });
    } else if (ev.type === 'tool_use') {
      ui.event('tool-use', { tool, stepId, name: ev.tool_name || ev.name || 'tool', detail: summarizeInput(ev.parameters || ev.input) });
    } else if (ev.type === 'result') {
      if (ev.response != null && !state.result) state.result = String(ev.response);
      if (ev.status && ev.status !== 'success') { state.isError = true; state.errorText = ev.error?.message || String(ev.status); }
      const s = ev.stats || ev.usage;
      if (s) {
        const c = s.cached || s.cache_read_input_tokens || s.cached_input_tokens || 0;
        const rawIn = s.input_tokens ?? s.input ?? 0;
        const i = s.cached != null ? Math.max(0, rawIn - c) : rawIn;
        const o = s.output_tokens ?? s.output ?? 0;
        state.tokens = makeTokens(i, c, o);
      }
    } else if (ev.type === 'error') {
      state.isError = true;
      state.errorText = ev.message || ev.error?.message || 'gemini 执行失败';
    }
  };
}

/** GitHub Copilot CLI（copilot --output-format=json，按文档预配并容错） */
function copilotHandler(ui, tool, stepId, state) {
  const texts = [];
  return (stream, line) => {
    if (stream === 'stderr') return ui.event('tool-line', { tool, stepId, stream, text: line });
    let ev;
    try { ev = JSON.parse(line); } catch { if (line.trim()) ui.event('tool-line', { tool, stepId, stream, text: line }); return; }
    const sid = ev.sessionId || ev.session_id || ev.data?.sessionId;
    if (sid && !state.sessionId) state.sessionId = sid;
    const text = ev.data?.content || ev.content || (ev.type === 'result' ? ev.result : null);
    if ((ev.type === 'assistant.message' || ev.type === 'message' || ev.type === 'result') && typeof text === 'string' && text) {
      texts.push(text);
      state.result = texts.join('\n');
      ui.event('tool-line', { tool, stepId, stream: 'stdout', text });
    } else if (ev.type === 'tool.execution_start' || ev.type === 'tool_use') {
      ui.event('tool-use', { tool, stepId, name: ev.data?.toolName || ev.name || 'tool', detail: summarizeInput(ev.data?.arguments || ev.input) });
    }
    const u = ev.usage || ev.data?.usage;
    if (u) {
      const c = u.cache_read_input_tokens || u.cached_input_tokens || 0;
      state.tokens = addTokens(state.tokens, makeTokens(u.input_tokens || 0, c, u.output_tokens || 0));
    }
    if (ev.type === 'error' || ev.is_error) {
      state.isError = true;
      state.errorText = ev.message || ev.error?.message || ev.data?.message || 'copilot 执行失败';
    }
  };
}

const HANDLERS = {
  'claude-json': claudeHandler,
  'codex-json': codexHandler,
  'agy-json': agyHandler,
  'opencode-json': opencodeHandler,
  'gemini-json': geminiHandler,
  'copilot-json': copilotHandler,
};

export function hasStreamParser(streamType) {
  return Boolean(streamType && HANDLERS[streamType]);
}

/** 创建对应工具的流事件处理器；未知或未配置 stream 时返回普通逐行输出处理器 */
export function createStreamHandler(streamType, ui, tool, stepId, state, prevCum = null, prevCumCost = null, opts = null) {
  const fn = HANDLERS[streamType];
  if (fn) return fn(ui, tool, stepId, state, prevCum, prevCumCost, opts);
  return (stream, text) => ui.event('tool-line', { tool, stepId, stream, text });
}
