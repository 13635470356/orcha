// 会话 ID 记录、步内自动复用、跨步显式绑定、恢复兜底与全 CLI Token 统计测试
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-sess-'));
process.env.ORCHA_HOME = path.join(tmp, 'home');

const SRC = new URL('../src/', import.meta.url).href;
const { createStreamHandler, isNoisyStreamEvent, diffTokens } = await import(SRC + 'stream.js');
const { runWorkflow, canResume, encodeClaudeProjectDir, readClaudeSessionUsage, fillArgs, planResume, parseQuotaError, detectSkillConfirmGate, simpleTextDiff } = await import(SRC + 'runner.js');
const { computeStats, fmtTokens } = await import(SRC + 'stats.js');
const { KNOWN_TOOLS } = await import(SRC + 'registry.js');
const { toolDef } = await import(SRC + 'config.js');

let fails = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`);
  if (!ok) fails++;
};

// ── 1. 注册表 8 个内置 CLI 全部支持流解析与恢复 ──
for (const id of ['claude', 'codex', 'agy', 'gemini', 'opencode', 'qwen', 'copilot', 'cursor']) {
  check(`registry ${id} canResume & stream`, canResume(KNOWN_TOOLS[id]) && !!KNOWN_TOOLS[id].stream);
}

// ── 2. 各协议流解析与 Token 归一化单元测试 ──
const mkUi = () => { const ev = []; return { ev, event: (t, d) => ev.push([t, d]) }; };

// 2a. Claude (modelUsage 优先，含子代理)
{
  const state = {}, ui = mkUi();
  const h = createStreamHandler('claude-json', ui, 'claude', 's1', state);
  h('stdout', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1', model: 'glm-5.4', tools: ['Bash'] }));
  h('stdout', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }, { type: 'text', text: 'hi' }] } }));
  h('stdout', JSON.stringify({
    type: 'result', session_id: 'cl-1', result: 'final-cl', total_cost_usd: 1.23, is_error: false,
    usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 },
    modelUsage: { 'claude-opus-5': { inputTokens: 300, cacheCreationInputTokens: 20, cacheReadInputTokens: 2000, outputTokens: 80 } },
  }));
  check('claude stream 解析', state.sessionId === 'cl-1' && state.result === 'final-cl' && state.cost === 1.23
    && state.tokens.in === 320 && state.tokens.cacheRead === 2000 && state.tokens.out === 80 && state.tokens.total === 2400, JSON.stringify(state));

  // T1.2a: 续接调用优先使用 model_usage_since_last_result（增量 + costUSD）
  const sInc = {};
  const hInc = createStreamHandler('claude-json', mkUi(), 'claude', 's1b', sInc, state.cumTokens, state.cumCost);
  hInc('stdout', JSON.stringify({
    type: 'result', session_id: 'cl-1', result: 'turn2', total_cost_usd: 10.15, is_error: false,
    modelUsage: { 'claude-opus-5': { inputTokens: 1300, cacheCreationInputTokens: 20, cacheReadInputTokens: 5000, outputTokens: 180, costUSD: 10.15 } },
    model_usage_since_last_result: { 'claude-opus-5': { inputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 3000, outputTokens: 100, costUSD: 8.92 } },
  }));
  check('claude stream model_usage_since_last_result 增量统计', sInc.tokens?.in === 1000 && sInc.tokens?.cacheRead === 3000 && sInc.tokens?.out === 100 && sInc.tokens?.total === 4100 && Math.abs(sInc.cost - 8.92) < 1e-6, JSON.stringify(sInc));

  // T1.2b: 旧版 CLI 无 model_usage_since_last_result 时用 modelUsage 与 total_cost_usd 做差
  const sDiff = {};
  const hDiff = createStreamHandler('claude-json', mkUi(), 'claude', 's1c', sDiff, state.cumTokens, state.cumCost);
  hDiff('stdout', JSON.stringify({
    type: 'result', session_id: 'cl-1', result: 'turn2-old', total_cost_usd: 3.23, is_error: false,
    modelUsage: { 'claude-opus-5': { inputTokens: 800, cacheCreationInputTokens: 20, cacheReadInputTokens: 4000, outputTokens: 180 } },
  }));
  check('claude stream 无增量字段时按累计值做差', sDiff.tokens?.in === 500 && sDiff.tokens?.cacheRead === 2000 && sDiff.tokens?.out === 100 && sDiff.tokens?.total === 2600 && Math.abs(sDiff.cost - 2.0) < 1e-6, JSON.stringify(sDiff));

  // T1.2c: 中断无 result 时按全部 assistant 消息（含子代理）去重累加并标 partial
  const sPart = {};
  const hPart = createStreamHandler('claude-json', mkUi(), 'claude', 's1d', sPart);
  hPart('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 20 } } }));
  hPart('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 50 } } })); // 同 id 覆盖为更完整值
  hPart('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_sub1', message: { id: 'm2', usage: { input_tokens: 200, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 30 } } }));
  check('claude stream 无 result 兜底去重累加（含子代理）', sPart.partial === true && sPart.tokens?.in === 350 && sPart.tokens?.cacheRead === 1500 && sPart.tokens?.out === 80 && sPart.tokens?.total === 1930, JSON.stringify(sPart));
}

// 2b. Codex (input_tokens 含 cached，且 resume 为累计值需做差)
{
  const s1 = {}, ui = mkUi();
  const h1 = createStreamHandler('codex-json', ui, 'codex', 'r1', s1);
  h1('stdout', JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }));
  h1('stdout', JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git diff' } }));
  h1('stdout', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }));
  h1('stdout', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 10 } }));
  check('codex 第1轮解析', s1.sessionId === 'cx-1' && s1.result === 'OK' && s1.tokens.in === 600 && s1.tokens.cacheRead === 400 && s1.tokens.out === 10 && s1.tokens.total === 1010, JSON.stringify(s1));

  const s2 = {};
  const h2 = createStreamHandler('codex-json', ui, 'codex', 'r2', s2, s1.cumTokens);
  h2('stdout', JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }));
  h2('stdout', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '7788' } }));
  h2('stdout', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2500, cached_input_tokens: 1400, cache_write_input_tokens: 0, output_tokens: 30 } }));
  check('codex resume 增量扣减', s2.tokens.in === 500 && s2.tokens.cacheRead === 1000 && s2.tokens.out === 20 && s2.tokens.total === 1520, JSON.stringify(s2.tokens));

  // T1.1: 重连后完成判成功
  const s3 = {}, ui3 = mkUi();
  const h3 = createStreamHandler('codex-json', ui3, 'codex', 'r3', s3);
  h3('stdout', JSON.stringify({ type: 'thread.started', thread_id: 'cx-3' }));
  h3('stdout', JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' }));
  h3('stdout', JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (stream disconnected)' }));
  h3('stdout', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: PASS' } }));
  h3('stdout', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 10 } }));
  check('codex 重连后完成判成功', !s3.isError && s3.result === 'VERDICT: PASS' && ui3.ev.some(([t, d]) => t === 'info' && d.level === 'warn'), JSON.stringify(s3));

  // T1.1: 重连后 turn.failed 判失败
  const s4 = {}, ui4 = mkUi();
  const h4 = createStreamHandler('codex-json', ui4, 'codex', 'r4', s4);
  h4('stdout', JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' }));
  h4('stdout', JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }));
  check('codex 重连后 turn.failed 判失败', s4.isError === true && s4.errorText.includes('stream disconnected'), JSON.stringify(s4));
}

// 2c. agy (step_update 增量优先，不把历史轮次重复计入)
{
  const s = {}, ui = mkUi();
  const h = createStreamHandler('agy-json', ui, 'agy', 'fe', s);
  h('stdout', JSON.stringify({ event: 'init', conversation_id: 'agy-1', init: { tools: ['view_file'], permission_mode: 'auto' } }));
  h('stdout', JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-1', state: 'ACTIVE', step_type: 'agent_response', text_delta: '7788' } }));
  h('stdout', JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-1', state: 'DONE', step_type: 'agent_response', text_delta: '\n', usage: { input_tokens: 2327, output_tokens: 57, thinking_tokens: 52, cache_read_tokens: 7899 } } }));
  h('stdout', JSON.stringify({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: '7788\n', usage: { input_tokens: 12283, output_tokens: 113, cache_read_tokens: 7899 } } }));
  check('agy stream 解析（仅算本轮增量）', s.sessionId === 'agy-1' && s.result === '7788\n' && s.tokens.in === 2327 && s.tokens.cacheRead === 7899 && s.tokens.out === 57 && s.tokens.total === 10283, JSON.stringify(s));
  check('agy ACTIVE text_delta 识别为噪声', isNoisyStreamEvent(JSON.stringify({ event: 'step_update', step_update: { state: 'ACTIVE', text_delta: 'x' } })));
}

// 2d. opencode (多步累加 + error)
{
  const s = {}, ui = mkUi();
  const h = createStreamHandler('opencode-json', ui, 'opencode', 'oc', s);
  h('stdout', JSON.stringify({ type: 'step_start', sessionID: 'ses_1' }));
  h('stdout', JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { text: 'hello' } }));
  h('stdout', JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { tokens: { input: 500, output: 40, reasoning: 10, cache: { read: 200, write: 50 } }, cost: 0.02 } }));
  check('opencode stream 解析', s.sessionId === 'ses_1' && s.result === 'hello' && s.tokens.in === 550 && s.tokens.cacheRead === 200 && s.tokens.out === 50 && s.cost === 0.02, JSON.stringify(s));
}

// 2e. gemini & copilot
{
  const sg = {}, ui = mkUi();
  const hg = createStreamHandler('gemini-json', ui, 'gemini', 'g', sg);
  hg('stdout', JSON.stringify({ type: 'init', session_id: 'gm-1', model: 'gemini-3' }));
  hg('stdout', JSON.stringify({ type: 'message', role: 'assistant', content: 'done-g' }));
  hg('stdout', JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 1000, cached: 300, output_tokens: 50 } }));
  check('gemini stream 解析', sg.sessionId === 'gm-1' && sg.result === 'done-g' && sg.tokens.in === 700 && sg.tokens.cacheRead === 300 && sg.tokens.out === 50, JSON.stringify(sg));

  const sc = {};
  const hc = createStreamHandler('copilot-json', ui, 'copilot', 'cp', sc);
  hc('stdout', JSON.stringify({ type: 'assistant.message', sessionId: 'cp-1', data: { content: 'done-cp' }, usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 20 } }));
  check('copilot stream 解析', sc.sessionId === 'cp-1' && sc.result === 'done-cp' && sc.tokens.total === 520, JSON.stringify(sc));
}

// ── 3. 端到端 runWorkflow：步内 ASK 复用 + 跨步 session 绑定 + 审查隔离 + 恢复兜底 + Token 统计 ──
const fakeCli = path.join(tmp, 'fake-cli.mjs');
fs.writeFileSync(fakeCli, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const logFile = process.env.TEST_LOG;
const mode = process.env.TEST_MODE || 'claude';
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const ri = args.indexOf('--resume');
  const resumeId = ri >= 0 ? args[ri + 1] : (args[0] === 'exec' && args[1] === 'resume' ? args[4] : null);
  const seq = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\\n').length + 1 : 1;
  fs.appendFileSync(logFile, JSON.stringify({ seq, mode, args, resumeId, prompt: stdin }) + '\\n');

  if (resumeId === 'EXPIRED-SID') {
    console.error('session expired');
    process.exit(1);
  }

  if (mode === 'codex') {
    const sid = resumeId || 'cx-sess-' + seq;
    const isFix2 = stdin.includes('ROUND2');
    const cumIn = resumeId ? 2500 : 1000;
    const cumCache = resumeId ? 1400 : 400;
    const cumOut = resumeId ? 30 : 10;
    let text = isFix2 ? 'VERDICT: PASS' : (seq === 3 ? 'VERDICT: FAIL\\n有1个问题' : 'VERDICT: PASS');
    if (stdin.includes('你是独立仲裁者')) {
      const v = process.env.ARBITER_VERDICT || 'APPROVE_WITH_RISKS';
      text = v === 'ONE_MORE_ROUND'
        ? '1. 条目A：FIX 修复空指针\\nARBITER: ONE_MORE_ROUND'
        : v === 'ESCALATE'
          ? '1. 条目A：ESCALATE 需人工确认\\nARBITER: ESCALATE'
          : '1. 条目A：ACCEPT 缓解措施：已有降级兜底\\nARBITER: APPROVE_WITH_RISKS';
    } else if (stdin.includes('T22_ALWAYS_FAIL_REDLINE')) {
      text = '【P0/P1 阻断问题】\\n1. P0 退款金额计算边界缺失\\nVERDICT: FAIL';
    } else if (stdin.includes('T22_ALWAYS_FAIL')) {
      text = '【P0/P1 阻断问题】\\n1. P1 列表排序在并发场景略有抖动\\nVERDICT: FAIL';
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: sid }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: cumIn, cached_input_tokens: cumCache, cache_write_input_tokens: 0, output_tokens: cumOut } }));
    return;
  }

  const sid = resumeId || (process.env.FORCE_SID || ('cl-sess-' + seq));
  let reply = '常规输出';
  if (stdin.includes('TRIGGER_SKILL_GATE') && !resumeId) {
    reply = 'T2 根因已定位，T3 方案如下：\\n方案 A：最小改动修复\\n方案 B：重构接口\\n推荐：方案 A\\n当前停在 3.1，等待用户确认后继续执行。';
  } else if (stdin.includes('用户已选定 方案 A（由 orcha 无人值守按推荐授权）')) {
    reply = 'T4 交付完成（授权来源：orcha 无人值守按推荐授权，所选选项：方案 A）';
  } else if (stdin.includes('TRIGGER_ASK') && !resumeId) {
    reply = '[[ASK]]\\n1. 选 A 还是 B？\\n[[/ASK]]';
  } else if (stdin.includes('我选 A')) {
    reply = '按 A 完成实现';
  } else if (stdin.includes('TRIGGER_EXPECT') && !resumeId) {
    reply = '短回复';
  } else if (stdin.includes('上一次的最终回复不合格')) {
    reply = '# 完整交付物\\n内容补全完成';
  } else if (stdin.includes('补上边界条件')) {
    reply = '# 需求定稿\\n已补上边界条件';
  } else if (stdin.includes('需求定稿任务')) {
    reply = '# 需求定稿\\n初版';
  } else if (stdin.includes('按以下审核意见修复')) {
    reply = '已按审核意见修复';
  } else if (stdin.includes('并行分析')) {
    reply = '独立分析结果';
  } else if (stdin.includes('兜底测试')) {
    reply = '新会话兜底成功';
  }

  if (stdin.includes('T21_CRITIC_I2_FAIL') && process.env.FAIL_ONCE_FILE && !fs.existsSync(process.env.FAIL_ONCE_FILE)) {
    fs.writeFileSync(process.env.FAIL_ONCE_FILE, '1');
    console.error('simulated critic failure on iter 2');
    process.exit(1);
  }
  if (stdin.includes('T21_CRITIC_I1')) {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'VERDICT: REVISE', total_cost_usd: 0.1, is_error: false, model_usage_since_last_result: { 'test-model': { inputTokens: 100, cacheReadInputTokens: 100, outputTokens: 10, costUSD: 0.1 } } }));
    return;
  }
  if (stdin.includes('T21_CRITIC_I2')) {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'VERDICT: APPROVE', total_cost_usd: 0.1, is_error: false, model_usage_since_last_result: { 'test-model': { inputTokens: 100, cacheReadInputTokens: 100, outputTokens: 10, costUSD: 0.1 } } }));
    return;
  }

  if (stdin.includes('TRIGGER_QUOTA') && process.env.QUOTA_FLAG && !fs.existsSync(process.env.QUOTA_FLAG)) {
    fs.writeFileSync(process.env.QUOTA_FLAG, '1');
    const resetStr = process.env.QUOTA_RESET_STR || '2026-12-08 05:45:44';
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: \`(429) · [1308][已达到 5 小时的使用上限。您的限额将在 \${resetStr} 重置。]\`, is_error: true }));
    process.exit(1);
  }

  if (stdin.includes('ECHO_ENV')) {
    const picked = {
      bg: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS || null,
      win: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || null,
      pct: process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || null,
      sub: process.env.CLAUDE_CODE_SUBAGENT_MODEL || null,
    };
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4', tools: [] }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'e1', model: 'glm-5.4', content: [{ type: 'text', text: JSON.stringify(picked) }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: JSON.stringify(picked), is_error: false }));
    return;
  }

  if (stdin.includes('TRIGGER_BUDGET_OVER')) {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4', tools: [] }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'b1', model: 'glm-5.4', usage: { input_tokens: 450, cache_read_input_tokens: 400, output_tokens: 50 }, content: [{ type: 'text', text: 'turn 1 (900 tokens)' }] } }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'b2', model: 'glm-5.4', usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 50 }, content: [{ type: 'text', text: 'turn 2 (1450 total)' }] } }));
    }, 30);
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'should not finish', is_error: false }));
    }, 3000);
    return;
  }

  if (stdin.includes('TRIGGER_DRIFT')) {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4', tools: [] }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'dm1', model: 'glm-5.4', content: [{ type: 'text', text: 'step1' }] } }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_sub', message: { id: 'dm_sub', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'sub' }] } }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'dm2', model: 'claude-opus-5', content: [{ type: 'text', text: 'drifted' }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'drifted-done', total_cost_usd: 0.1, is_error: false, model_usage_since_last_result: { 'claude-opus-5': { inputTokens: 100, cacheReadInputTokens: 100, outputTokens: 10, costUSD: 0.1 } } }));
    return;
  }

  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
  console.log(JSON.stringify({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 1 }));
  console.log(JSON.stringify({
    type: 'result', session_id: sid, result: reply, total_cost_usd: 0.1 * seq, is_error: false,
    modelUsage: { 'test-model': { inputTokens: 100 * seq, cacheCreationInputTokens: 0, cacheReadInputTokens: 500 * seq, outputTokens: 20 * seq, costUSD: 0.1 * seq } },
    model_usage_since_last_result: { 'test-model': { inputTokens: 100, cacheCreationInputTokens: 0, cacheReadInputTokens: 500, outputTokens: 20, costUSD: 0.1 } },
  }));
});
`);

const logFile = path.join(tmp, 'calls.jsonl');
const readLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const mkCfg = () => ({
  main: 'cl',
  detected: { cl: { path: process.execPath }, cx: { path: process.execPath }, cl2: { path: process.execPath } },
  custom: {
    cl: { name: 'FakeClaude', bins: ['node'], args: [fakeCli, '{{RESUME}}'], resumeArgs: ['--resume', '{{SESSION}}'], stream: 'claude-json', promptVia: 'stdin', env: { TEST_LOG: logFile, TEST_MODE: 'claude' } },
    cl2: { name: 'FakeClaude2', bins: ['node'], args: [fakeCli, '{{RESUME}}'], resumeArgs: ['--resume', '{{SESSION}}'], stream: 'claude-json', promptVia: 'stdin', env: { TEST_LOG: logFile, TEST_MODE: 'claude' } },
    cx: { name: 'FakeCodex', bins: ['node'], args: [fakeCli], resumeTemplate: [fakeCli, 'exec', 'resume', '--json', '--skip-git-repo-check', '{{SESSION}}', '-'], stream: 'codex-json', promptVia: 'stdin', env: { TEST_LOG: logFile, TEST_MODE: 'codex' } },
  },
  overrides: {},
  defaultTimeoutMin: 2,
});

// 场景 1：quick 风格 — impl 内部 ASK 复用 → review(codex) 隔离 → fix 跨步续接 impl 的 session → review 第2轮隔离新会话
{
  const proj = path.join(tmp, 'p1'); fs.mkdirSync(proj);
  const wf = {
    name: 'quick-test',
    steps: [
      { id: 'impl', title: '实现', role: 'cl', session: 'dev', prompt: 'TRIGGER_ASK 实现需求：{{task}}' },
      {
        id: 'loop', type: 'loop', max: 3, until: "has('review', 'VERDICT: PASS')",
        steps: [
          { id: 'fix', title: '修复', role: 'cl', session: 'dev', when: "has('review', 'VERDICT: FAIL')", prompt: '按以下审核意见修复：{{steps.review.output}}' },
          { id: 'review', title: '审核', role: 'cx', ask: false, prompt: '审核代码' },
        ],
      },
    ],
  };
  let askedCount = 0;
  const ui = {
    ev: [],
    event(t, d) { this.ev.push([t, d]); },
    async answer() { askedCount++; return '我选 A'; },
  };
  const r = await runWorkflow(wf, { task: '大段初始需求文案_UNIQUE_MARKER', cfg: mkCfg(), cwd: proj, ui, autoApprove: false });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const calls = readLog();
  check('场景1 运行成功', r.ok && run.status === 'done', r.error);
  check('场景1 ASK 复用原会话且不重发初始大提示词', askedCount === 1
    && calls[0].resumeId === null
    && calls[1].resumeId === 'cl-sess-1'
    && calls[1].prompt.includes('我选 A')
    && !calls[1].prompt.includes('大段初始需求文案_UNIQUE_MARKER'), JSON.stringify(calls.slice(0, 2)));
  check('场景1 review(codex) 与 dev 完全隔离且两轮 review 不复用', calls[2].resumeId === null && calls[4].resumeId === null, JSON.stringify([calls[2].resumeId, calls[4].resumeId]));
  check('场景1 fix 跨步续接 impl 的会话 ID', calls[3].resumeId === 'cl-sess-1' && run.calls[3].resumed === true && run.calls[3].sessionId === 'cl-sess-1', JSON.stringify(run.calls[3]));
  check('场景1 所有调用记录了 sessionId 和 tokens', run.calls.every((c) => c.sessionId && c.tokens?.total > 0), JSON.stringify(run.calls.map((c) => ({ t: c.tool, s: c.sessionId, tok: c.tokens?.total }))));
  check('场景1 两个工具的 stream.jsonl 都已过滤噪声并落盘', fs.existsSync(run.calls[0].streamFile) && fs.existsSync(run.calls[2].streamFile)
    && !fs.readFileSync(run.calls[0].streamFile, 'utf8').includes('thinking_tokens'));
}

// 场景 2：parallel 隔离 + expect 不合格复用重试 + approve r 打回重做复用
{
  fs.unlinkSync(logFile);
  const proj = path.join(tmp, 'p2'); fs.mkdirSync(proj);
  const wf = {
    name: 'redo-test',
    steps: [
      { id: 'understand', type: 'parallel', tools: ['cl', 'cl2'], ask: false, prompt: '并行分析' },
      { id: 'check_exp', role: 'cl', ask: false, expect: { includes: '# 完整交付物' }, prompt: 'TRIGGER_EXPECT' },
      { id: 'spec', role: 'cl', ask: false, prompt: '需求定稿任务 {{feedback}}' },
      { id: 'gate', type: 'approve', review: 'spec' },
    ],
  };
  let gateCalls = 0;
  const ui = {
    event() {},
    async approve() {
      gateCalls++;
      return gateCalls === 1 ? { decision: 'r', feedback: '补上边界条件' } : { decision: 'y' };
    },
  };
  const r = await runWorkflow(wf, { task: 't2', cfg: mkCfg(), cwd: proj, ui, autoApprove: false });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const calls = readLog();
  check('场景2 运行成功', r.ok && run.status === 'done', r.error);
  const parCalls = run.calls.filter((c) => c.stepId === 'understand');
  check('场景2 parallel 两个工具会话互相隔离', parCalls.length === 2 && parCalls[0].sessionId !== parCalls[1].sessionId && !parCalls[0].resumed && !parCalls[1].resumed);
  const expCalls = run.calls.filter((c) => c.stepId === 'check_exp');
  check('场景2 expect 不合格自动续接原会话纠偏', expCalls.length === 2 && !expCalls[0].resumed && expCalls[1].resumed && expCalls[1].sessionId === expCalls[0].sessionId);
  const specCalls = run.calls.filter((c) => c.stepId === 'spec');
  check('场景2 spec 跨阶段隔离（不复用前步），拍板 r 重做时复用 spec 自己的会话',
    specCalls.length === 2 && !specCalls[0].resumed && specCalls[1].resumed && specCalls[1].sessionId === specCalls[0].sessionId,
    JSON.stringify(specCalls.map((c) => ({ r: c.resumed, s: c.sessionId }))));
}

// 场景 3：续接失败自动兜底开新会话 + 跨工具同名 session 不串用 + Codex 跨步续接增量 Token
{
  fs.unlinkSync(logFile);
  const proj = path.join(tmp, 'p3'); fs.mkdirSync(proj);
  const cfg3 = mkCfg();
  cfg3.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FORCE_SID: 'EXPIRED-SID' };
  const wf = {
    name: 'fallback-test',
    steps: [
      { id: 's1', role: 'cl', session: 'g1', ask: false, prompt: '兜底测试 第一步' },
      // 同组但不同工具 cl2：不应复用 cl 的 EXPIRED-SID
      { id: 's2', role: 'cl2', session: 'g1', ask: false, prompt: '兜底测试 不同工具' },
      // 显式注入过期会话测试兜底
      { id: 's3', role: 'cl', session: 'g2', ask: false, prompt: '兜底测试 初始' },
      { id: 's4', role: 'cl', session: 'g2', ask: false, prompt: '兜底测试 续接失败应自动回退' },
      // codex 同组续接验证增量扣减
      { id: 'c1', role: 'cx', session: 'cg', ask: false, prompt: 'codex 1' },
      { id: 'c2', role: 'cx', session: 'cg', ask: false, prompt: 'codex 2 ROUND2' },
    ],
  };
  const ui = { ev: [], event(t, d) { this.ev.push([t, d]); } };
  const r = await runWorkflow(wf, { task: 't3', cfg: cfg3, cwd: proj, ui, autoApprove: true });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const s2Call = run.calls.find((c) => c.stepId === 's2');
  const s4Calls = run.calls.filter((c) => c.stepId === 's4');
  const c1Call = run.calls.find((c) => c.stepId === 'c1');
  const c2Call = run.calls.find((c) => c.stepId === 'c2');
  check('场景3 运行成功', r.ok && run.status === 'done', r.error);
  check('场景3 同组不同工具不串用会话', s2Call && !s2Call.resumed);
  check('场景3 续接过期会话失败后自动回退新会话成功', s4Calls.length === 2 && s4Calls[0].resumed && !s4Calls[0].ok && !s4Calls[1].resumed && s4Calls[1].ok,
    JSON.stringify(s4Calls.map((c) => ({ r: c.resumed, ok: c.ok }))));
  check('场景3 Codex 续接增量 Token 不重复统计',
    c1Call.tokens.total === 1010 && c2Call.resumed && c2Call.tokens.total === 1520 && c2Call.tokens.in === 500 && c2Call.tokens.cacheRead === 1000 && c2Call.tokens.out === 20,
    JSON.stringify({ c1: c1Call.tokens, c2: c2Call.tokens }));
}

// ── 4. stats.js 汇总校验 ──
{
  const st = computeStats(30);
  check('stats 汇总含全 CLI Token 与续接次数', st.total > 0 && st.tokens.total > 0 && st.byTool.some((t) => t.name.startsWith('cx') && t.tokensTotal > 0) && st.byTool.some((t) => t.resumed > 0),
    JSON.stringify({ total: st.total, tokens: st.tokens, byTool: st.byTool.map((x) => ({ n: x.name, tok: x.tokensTotal, r: x.resumed })) }));
  check('fmtTokens 格式化', fmtTokens(0) === '-' && fmtTokens(950) === '950' && fmtTokens(125000) === '12.5万' && fmtTokens(46752813) === '4,675万');
}

// ── 5. T1.0 中断留痕与心跳 ──
{
  const proj = path.join(tmp, 'p-t10'); fs.mkdirSync(proj);
  const wf = { name: 't10-test', steps: [{ id: 's1', role: 'cl', ask: false, prompt: 't10' }] };
  const ac = new AbortController();
  ac.abort('user-stop');
  const r = await runWorkflow(wf, { task: 'stop test', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true, signal: ac.signal });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  check('T1.0 停止留痕 stopReason 与 updatedAt', !r.ok && run.status === 'stopped' && run.stopReason === 'user-stop' && Boolean(run.updatedAt), JSON.stringify({ status: run.status, stopReason: run.stopReason, updatedAt: run.updatedAt }));

  const ac2 = new AbortController();
  ac2.abort('app-exit');
  const r2 = await runWorkflow(wf, { task: 'exit test', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true, signal: ac2.signal });
  const run2 = JSON.parse(fs.readFileSync(path.join(r2.runDir, 'run.json'), 'utf8'));
  check('T1.0 app-exit 留痕', run2.status === 'stopped' && run2.stopReason === 'app-exit', JSON.stringify({ status: run2.status, stopReason: run2.stopReason }));
}

// ── 6. T1.3 交互步用量回填 ──
{
  const fakeClaudeHome = path.join(tmp, 'claude-home');
  const proj = path.join(tmp, 'p-t13'); fs.mkdirSync(proj);
  const enc = encodeClaudeProjectDir(proj);
  check('T1.3 encodeClaudeProjectDir 编码', !/[\\/:.]/.test(enc) && enc.endsWith('p-t13'), enc);

  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = fakeClaudeHome;
  try {
    const seenSids = [];
    let attempt = 0;
    const cfg13 = mkCfg();
    cfg13.custom.cl.sessionIdArgs = ['--session-id', '{{SESSION}}'];
    cfg13.custom.cl.interactiveArgs = ['{{SESSION_ID}}', '{{PROMPT}}'];
    const wf = {
      name: 't13-test',
      steps: [{ id: 'interview', title: '访谈', type: 'interactive', role: 'cl', prompt: '/deep-interview {{task}}' }],
    };
    const ui = {
      event() {},
      async interactive({ args, cwd }) {
        attempt++;
        const si = args.indexOf('--session-id');
        const sid = si >= 0 ? args[si + 1] : null;
        seenSids.push(sid);
        if (attempt === 2 && sid) {
          // 第 2 次（重新进入）写入主会话 + subagent jsonl 与结果文件
          const pdir = path.join(fakeClaudeHome, 'projects', encodeClaudeProjectDir(cwd));
          fs.mkdirSync(path.join(pdir, sid, 'subagents'), { recursive: true });
          fs.writeFileSync(path.join(pdir, `${sid}.jsonl`), [
            JSON.stringify({ type: 'assistant', message: { id: 'i1', usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 20 } } }),
            JSON.stringify({ type: 'assistant', message: { id: 'i1', usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 } } }),
          ].join('\n'));
          fs.writeFileSync(path.join(pdir, sid, 'subagents', 'agent-1.jsonl'),
            JSON.stringify({ type: 'assistant', message: { id: 'sub1', usage: { input_tokens: 200, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 30 } } }) + '\n');
          // 找到 promptFile 里的输出路径或写默认 outputs/interview.cl.md
          const runsDir = path.join(cwd, '.orcha', 'runs');
          const rId = fs.readdirSync(runsDir)[0];
          fs.writeFileSync(path.join(runsDir, rId, 'outputs', 'interview.cl.md'), '# 需求规格\nok');
        }
        return 0;
      },
      async choose() { return 'r'; }, // 第 1 次没找到结果，选择重新进入
    };
    const r = await runWorkflow(wf, { task: 't13', cfg: cfg13, cwd: proj, ui, autoApprove: false });
    const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
    check('T1.3 每次进入（含重新进入）生成新 UUID 并传 --session-id', seenSids.length === 2 && seenSids[0] && seenSids[1] && seenSids[0] !== seenSids[1], JSON.stringify(seenSids));
    check('T1.3 第 1 次找不到文件跳过并记日志，第 2 次回填主会话+子代理去重用量',
      run.calls[0].tokens === null && run.log.some((l) => String(l.note || '').includes(seenSids[0]))
      && run.calls[1].tokens?.in === 350 && run.calls[1].tokens?.cacheRead === 1400 && run.calls[1].tokens?.out === 80 && run.calls[1].tokens?.total === 1830,
      JSON.stringify({ c0: run.calls[0].tokens, c1: run.calls[1].tokens }));
    const st = computeStats(30);
    check('T1.3 stats 含交互步用量', st.byTool.some((t) => t.name === 'cl (交互)' && t.tokensTotal === 1830), JSON.stringify(st.byTool));
  } finally {
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
  }
}

// ── 7. T1.7 modelArgs 与 toolDef env 深合并 ──
{
  const codexDef = toolDef({ custom: {}, overrides: { codex: { model: 'gpt-6.2-sol' } } }, 'codex');
  const firstArgs = fillArgs(codexDef.args, codexDef, 'read', '', [], null, null, codexDef.model);
  const resumeArgs = fillArgs(codexDef.args, codexDef, 'read', '', [], 'cx-1', null, codexDef.model);
  check('T1.7 codex 首次与续接调用均带 -m 模型参数',
    firstArgs.includes('-m') && firstArgs[firstArgs.indexOf('-m') + 1] === 'gpt-6.2-sol'
    && resumeArgs.includes('-m') && resumeArgs[resumeArgs.indexOf('-m') + 1] === 'gpt-6.2-sol' && resumeArgs.includes('cx-1'),
    JSON.stringify({ firstArgs, resumeArgs }));

  const claudeDef = toolDef({ custom: {}, overrides: { claude: { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' } } } }, 'claude');
  check('T1.7 toolDef env 深合并保留内置变量',
    claudeDef.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === '1' && claudeDef.env?.CLAUDE_CODE_SUBAGENT_MODEL === 'sonnet',
    JSON.stringify(claudeDef.env));
}

// ── 8. T1.4 主会话模型记录与漂移检测 ──
{
  const drifts = [];
  const st = {};
  const h = createStreamHandler('claude-json', mkUi(), 'claude', 'm1', st, null, null, { expectModel: 'glm-5.4', onModelDrift: (d) => drifts.push(d) });
  h('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'a1', model: 'glm-5.4' } }));
  h('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_sub1', message: { id: 'a_sub', model: 'claude-opus-5-5' } }));
  check('T1.4 子代理换模型不告警且不计入主会话 models', drifts.length === 0 && st.models?.['glm-5.4'] === 1 && !st.models?.['claude-opus-5-5'], JSON.stringify({ drifts, models: st.models }));

  h('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'a2', model: 'claude-opus-5' } }));
  check('T1.4 主会话从 glm-5.4 变成 opus 能识别漂移', drifts.length === 1 && drifts[0].actual === 'claude-opus-5' && st.models['claude-opus-5'] === 1, JSON.stringify({ drifts, models: st.models }));

  // 无人值守漂移终止并记 stopReason=provider-drift；有人值守发告警继续
  const proj = path.join(tmp, 'p-t14'); fs.mkdirSync(proj);
  const wf = { name: 't14-test', expectModel: 'glm-5.4', steps: [{ id: 's1', role: 'cl', ask: false, prompt: 'TRIGGER_DRIFT' }] };
  const rUnatt = await runWorkflow(wf, { task: 'drift-auto', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true });
  const runUnatt = JSON.parse(fs.readFileSync(path.join(rUnatt.runDir, 'run.json'), 'utf8'));
  check('T1.4 无人值守漂移终止且 stopReason=provider-drift', !rUnatt.ok && runUnatt.stopReason === 'provider-drift' && runUnatt.calls[0].models?.['claude-opus-5'] === 1, JSON.stringify({ ok: rUnatt.ok, stopReason: runUnatt.stopReason, models: runUnatt.calls[0].models }));

  const uiAtt = mkUi();
  const rAtt = await runWorkflow(wf, { task: 'drift-att', cfg: mkCfg(), cwd: proj, ui: uiAtt, autoApprove: false });
  const runAtt = JSON.parse(fs.readFileSync(path.join(rAtt.runDir, 'run.json'), 'utf8'));
  check('T1.4 有人值守漂移发告警但不终止', rAtt.ok && uiAtt.ev.some(([t, d]) => t === 'info' && d.level === 'warn' && d.text.includes('模型漂移')) && !runAtt.calls[0].models?.['claude-sonnet-5'], JSON.stringify({ ok: rAtt.ok, models: runAtt.calls[0].models }));
}

// ── 9. T1.5 {{diff}} 模板变量与 quick.json 配置校验 ──
{
  const quickWf = JSON.parse(fs.readFileSync(new URL('../workflows/quick.json', import.meta.url), 'utf8'));
  const loopSteps = quickWf.steps.find((s) => s.id === 'loop').steps;
  const fixStep = loopSteps.find((s) => s.id === 'fix');
  const revStep = loopSteps.find((s) => s.id === 'review');
  check('T1.5 quick fix 已去掉 session 且提示词含 {{diff}} 与调用链要求',
    !fixStep.session && fixStep.prompt.join('\n').includes('{{diff}}') && fixStep.prompt.join('\n').includes('调用链'));
  check('T1.5 quick review 含 P0/P1 分级门禁与 {{diff}}',
    revStep.prompt.join('\n').includes('P0/P1') && revStep.prompt.join('\n').includes('{{diff}}') && revStep.prompt.join('\n').includes('{{steps.impl.output}}'));

  // 在 dry-run 下验证 {{diff}} 渲染
  const proj = path.join(tmp, 'p-t15'); fs.mkdirSync(proj);
  const rDry = await runWorkflow(quickWf, { task: 't15 dry', cfg: mkCfg(), cwd: proj, ui: { event() {} }, dryRun: true, autoApprove: true });
  const pFiles = fs.readdirSync(path.join(rDry.runDir, 'prompts'));
  const revPrompt = fs.readFileSync(path.join(rDry.runDir, 'prompts', pFiles.find((f) => f.startsWith('review.'))), 'utf8');
  check('T1.5 dry-run 拼装 {{diff}} 路径与分级门禁文本', revPrompt.includes('.orcha/runs/') && /diffs\/current(\.i\d+)?\.diff/.test(revPrompt) && revPrompt.includes('P0/P1'), revPrompt.slice(0, 200));
}

// ── 10. T1.6 后台规则：reviewedBy 与 Claude 工具纪律 ──
{
  const proj = path.join(tmp, 'p-t16'); fs.mkdirSync(proj);
  const wf = {
    name: 't16-test',
    roles: { dev: 'cl', reviewer: 'cx' },
    steps: [
      { id: 'impl', title: '实现', role: 'dev', reviewedBy: 'review', ask: false, prompt: 'impl task' },
      { id: 'plain', title: '普通', role: 'dev', ask: false, prompt: 'plain task' },
      { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'review task' },
    ],
  };
  const r = await runWorkflow(wf, { task: 't16', cfg: mkCfg(), cwd: proj, ui: { event() {} }, dryRun: true, autoApprove: true });
  const implP = fs.readFileSync(path.join(r.runDir, 'prompts', 'impl.cl.md'), 'utf8');
  const plainP = fs.readFileSync(path.join(r.runDir, 'prompts', 'plain.cl.md'), 'utf8');
  const revP = fs.readFileSync(path.join(r.runDir, 'prompts', 'review.cx.md'), 'utf8');
  check('T1.6 显式 reviewedBy 追加审查归属与 bug-fix 3.4 降级条款', implP.includes('外层「审核」（cx）') && implP.includes('bug-fix 3.4'), implP.slice(-300));
  check('T1.6 未声明 reviewedBy 不自动推断', !plainP.includes('外层独立审查'));
  check('T1.6 工具纪律仅追加给 claude-json，不追加给 codex', implP.includes('工具使用纪律') && plainP.includes('工具使用纪律') && !revP.includes('工具使用纪律'));
}

// ── 11. T2.1 loop 子步骤级续跑 ──
{
  const proj = path.join(tmp, 'p-t21'); fs.mkdirSync(proj);
  const failFlag = path.join(tmp, 't21-fail-once.flag');
  const cfg21 = mkCfg();
  cfg21.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_ONCE_FILE: failFlag };
  const wf = {
    name: 't21-test',
    steps: [
      {
        id: 'consensus', title: '共识循环', type: 'loop', max: 3, until: "has('critic', 'VERDICT: APPROVE')",
        steps: [
          { id: 'plan', title: '方案', role: 'cl', ask: false, prompt: 'T21_PLAN_I{{iter}}' },
          { id: 'critic', title: '审核', role: 'cl', ask: false, prompt: 'T21_CRITIC_I{{iter}} T21_CRITIC_I{{iter}}_FAIL' },
        ],
      },
    ],
  };
  const r1 = await runWorkflow(wf, { task: 't21', cfg: cfg21, cwd: proj, ui: { event() {} }, autoApprove: true });
  const run1 = JSON.parse(fs.readFileSync(path.join(r1.runDir, 'run.json'), 'utf8'));
  const planInfo = planResume(r1.runDir, wf);
  check('T2.1 第 2 轮 critic 失败后 loopState 精确指向 iter=2 stepId=critic',
    !r1.ok && run1.ctx?.loopState?.consensus?.iter === 2 && run1.ctx?.loopState?.consensus?.stepId === 'critic'
    && planInfo.loopResume?.iter === 2 && planInfo.loopResume?.stepId === 'critic',
    JSON.stringify({ loopState: run1.ctx?.loopState, loopResume: planInfo.loopResume }));

  const r2 = await runWorkflow(wf, { task: 't21', cfg: cfg21, cwd: proj, ui: { event() {} }, autoApprove: true, resume: { runId: path.basename(r1.runDir), adopt: false } });
  const run2 = JSON.parse(fs.readFileSync(path.join(r2.runDir, 'run.json'), 'utf8'));
  const planCalls = run2.calls.filter((c) => c.stepId === 'plan');
  const criticCalls = run2.calls.filter((c) => c.stepId === 'critic');
  check('T2.1 续跑从第 2 轮 critic 开始、不重跑 plan、轮次累计且完成后清理 loopState',
    r2.ok && planCalls.length === 2 && criticCalls.length === 3 && criticCalls[2].iter === 2 && !run2.ctx?.loopState,
    JSON.stringify({ ok: r2.ok, planIters: planCalls.map((c) => c.iter), criticIters: criticCalls.map((c) => ({ iter: c.iter, ok: c.ok })), loopState: run2.ctx?.loopState }));
}

// ── 12. T2.2 未达标时 AI 仲裁三种结论 + 红线兜底 + awaiting-approval ──
{
  const makeWf = (reviewPrompt) => ({
    name: 't22-quick',
    roles: { dev: 'cl', reviewer: 'cx' },
    steps: [
      { id: 'impl', title: '实现', role: 'dev', ask: false, prompt: 'impl code' },
      {
        id: 'loop', title: '审核循环', type: 'loop', max: 1, until: "has('review', 'VERDICT: PASS')",
        steps: [
          { id: 'fix', title: '修复', role: 'dev', when: "has('review', 'VERDICT: FAIL')", ask: false, prompt: 'fix {{feedback}}' },
          { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: reviewPrompt },
        ],
      },
    ],
  });

  // 12a. APPROVE_WITH_RISKS -> done-arbitrated + DECISIONS.md
  const pA = path.join(tmp, 'p-t22-a'); fs.mkdirSync(pA);
  const cfgA = mkCfg(); cfgA.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const rA = await runWorkflow(makeWf('T22_ALWAYS_FAIL'), { task: 't22a', cfg: cfgA, cwd: pA, ui: { event() {} }, autoApprove: true });
  const runA = JSON.parse(fs.readFileSync(path.join(rA.runDir, 'run.json'), 'utf8'));
  const decFile = path.join(pA, 'docs', 'orcha', 'DECISIONS.md');
  check('T2.2a APPROVE_WITH_RISKS 写入 DECISIONS.md 且状态为 done-arbitrated',
    rA.ok && rA.status === 'done-arbitrated' && runA.status === 'done-arbitrated' && runA.arbiter?.tool === 'cx' && fs.existsSync(decFile) && fs.readFileSync(decFile, 'utf8').includes('APPROVE_WITH_RISKS'),
    JSON.stringify({ status: runA.status, arbiter: runA.arbiter?.verdict, decExists: fs.existsSync(decFile) }));

  // 12b. ONE_MORE_ROUND -> 最多只允许额外 1 轮，仍未满足升级为 awaiting-approval
  const pB = path.join(tmp, 'p-t22-b'); fs.mkdirSync(pB);
  const cfgB = mkCfg(); cfgB.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ONE_MORE_ROUND' };
  let deferB = 0;
  const rB = await runWorkflow(makeWf('T22_ALWAYS_FAIL'), { task: 't22b', cfg: cfgB, cwd: pB, ui: { event() {}, async defer() { deferB++; } }, autoApprove: true });
  const runB = JSON.parse(fs.readFileSync(path.join(rB.runDir, 'run.json'), 'utf8'));
  const revCountB = runB.calls.filter((c) => c.stepId === 'review').length;
  check('T2.2b ONE_MORE_ROUND 仅再修一轮，仍未达标则升级 awaiting-approval',
    !rB.ok && rB.status === 'awaiting-approval' && runB.status === 'awaiting-approval' && revCountB === 2 && deferB === 1,
    JSON.stringify({ status: runB.status, revCountB, deferB }));

  // 12c. 红线兜底（退款/金额）：即使模型判 APPROVE_WITH_RISKS，引擎仍强制 ESCALATE -> awaiting-approval 且可 planResume
  const pC = path.join(tmp, 'p-t22-c'); fs.mkdirSync(pC);
  const cfgC = mkCfg(); cfgC.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  let deferC = null;
  const rC = await runWorkflow(makeWf('T22_ALWAYS_FAIL_REDLINE'), { task: 't22c', cfg: cfgC, cwd: pC, ui: { event() {}, async defer(p) { deferC = p; } }, autoApprove: true });
  const runC = JSON.parse(fs.readFileSync(path.join(rC.runDir, 'run.json'), 'utf8'));
  const resumeC = planResume(rC.runDir, makeWf('T22_ALWAYS_FAIL_REDLINE'));
  check('T2.2c 红线关键词强制兜底 ESCALATE 并支持 awaiting-approval 续跑',
    !rC.ok && runC.status === 'awaiting-approval' && runC.arbiter?.verdict === 'ESCALATE' && runC.arbiter?.redlineHits?.includes('退款') && Boolean(deferC) && resumeC.step.id === 'loop',
    JSON.stringify({ status: runC.status, arbiter: runC.arbiter, resumeStep: resumeC.step.id }));
}

// ── 13. T2.3 限额感知（429/1308 按 +08:00 解析并复用同一会话重试） ──
{
  const sample = '(429) · [1308][已达到 5 小时的使用上限。您的限额将在 2026-12-08 05:45:44 重置。]';
  const parsed = parseQuotaError(sample);
  check('T2.3 解析真实 429/1308 报错时间（+08:00）',
    parsed.isQuota && parsed.resetAtMs === Date.parse('2026-12-08T05:45:44+08:00'),
    JSON.stringify(parsed));

  const proj = path.join(tmp, 'p-t23'); fs.mkdirSync(proj);
  const qFlag = path.join(tmp, 't23-quota.flag');
  const cfg23 = mkCfg();
  cfg23.quotaBufferMs = 20;
  cfg23.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', QUOTA_FLAG: qFlag, QUOTA_RESET_STR: '2026-12-08 05:45:44' };
  const wf = { name: 't23-test', steps: [{ id: 's1', role: 'cl', ask: false, prompt: 'TRIGGER_QUOTA' }] };
  const ui23 = mkUi();
  const r23 = await runWorkflow(wf, { task: 't23', cfg: cfg23, cwd: proj, ui: ui23, autoApprove: true });
  const run23 = JSON.parse(fs.readFileSync(path.join(r23.runDir, 'run.json'), 'utf8'));
  check('T2.3 触发 429 等待后用同一会话 ID 续接成功且发出 quota-wait 事件',
    r23.ok && run23.calls.length === 2 && !run23.calls[0].ok && run23.calls[1].ok && run23.calls[1].resumed
    && run23.calls[0].sessionId === run23.calls[1].sessionId
    && ui23.ev.some(([t, d]) => t === 'quota-wait' && d.text.startsWith('限额等待至 ')),
    JSON.stringify({ calls: run23.calls.map((c) => ({ ok: c.ok, sid: c.sessionId, resumed: c.resumed })) }));
}

// ── 14. T2.5 无人值守不注入 ASK 协议 + 技能确认门两段式派发 ──
{
  const g = detectSkillConfirmGate('T2 根因完成，方案 A/B，推荐：方案 A，等待用户确认后继续');
  check('T2.5 detectSkillConfirmGate 提取推荐选项', g.hit && g.choice === '方案 A', JSON.stringify(g));

  const proj = path.join(tmp, 'p-t25'); fs.mkdirSync(proj);
  const wf = { name: 't25-test', steps: [{ id: 'impl', role: 'cl', prompt: 'TRIGGER_SKILL_GATE 修 bug' }] };
  const r25 = await runWorkflow(wf, { task: 't25', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true });
  const run25 = JSON.parse(fs.readFileSync(path.join(r25.runDir, 'run.json'), 'utf8'));
  const p0 = fs.readFileSync(run25.calls[0].promptFile, 'utf8');
  const p1 = fs.readFileSync(run25.calls[1].promptFile, 'utf8');
  const out1 = fs.readFileSync(run25.calls[1].outFile, 'utf8');
  check('T2.5 无人值守注入 QUIET 变体而非 ASK 协议', p0.includes('【无人值守模式】') && !p0.includes('【拿不准时向需求方提问】'));
  check('T2.5 两段式派发越过 3.1 确认门并在产物写明授权来源',
    r25.ok && run25.calls.length === 2 && p1.includes('用户已选定 方案 A（由 orcha 无人值守按推荐授权）') && out1.includes('T4 交付完成'),
    JSON.stringify({ calls: run25.calls.length, out1 }));
}

// ── 15. T3.0 approve.files、docsOnly 不切分支、fileHas 条件判定 ──
{
  const proj = path.join(tmp, 'p-t30'); fs.mkdirSync(proj);
  fs.mkdirSync(path.join(proj, 'docs', 'orcha'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'docs', 'orcha', 'PLAN.md'), '# 实施方案\n无前端改动\n最新就地修订内容_V2');
  let approvedContent = '', approvedBranch = '';
  const wf = {
    name: 't30-test',
    branch: { auto: true, prefix: 'feature/' },
    steps: [
      { id: 'revise-doc', title: '修订文档', role: 'cl', mode: 'edit', docsOnly: true, ask: false, prompt: 'revise doc' },
      { id: 'fe', title: '前端', role: 'cl', when: "!fileHas('docs/orcha/PLAN.md', '无前端改动')", ask: false, prompt: 'fe' },
      { id: 'gate', title: '拍板', type: 'approve', files: ['docs/orcha/PLAN.md'], review: ['revise-doc'] },
    ],
  };
  const ui30 = {
    event() {},
    async approve(p) { approvedContent = p.content; approvedBranch = p.branch || ''; return { decision: 'y' }; },
  };
  const r30 = await runWorkflow(wf, { task: 't30 test', cfg: mkCfg(), cwd: proj, ui: ui30, autoApprove: false });
  const run30 = JSON.parse(fs.readFileSync(path.join(r30.runDir, 'run.json'), 'utf8'));
  check('T3.0 approve.files 展示磁盘文件内容', approvedContent.includes('最新就地修订内容_V2') && approvedContent.includes('〔docs/orcha/PLAN.md〕'), approvedContent.slice(0, 120));
  check('T3.0 docsOnly 步骤不触发分支准备，分支仍在 gate-plan 确认', Boolean(approvedBranch) && !run30.branchPrepared, JSON.stringify({ approvedBranch, branchPrepared: run30.branchPrepared }));
  check('T3.0 fileHas 正确跳过前端步骤', run30.log.some((l) => l.step === 'fe' && l.skipped === true) && !run30.calls.some((c) => c.stepId === 'fe'));
}

// ── 16. T3.1 team.json 去掉 planner 会话续接、落盘 PLAN-GEMINI.md、不再全文内联 ──
{
  const teamWf = JSON.parse(fs.readFileSync(new URL('../workflows/team.json', import.meta.url), 'utf8'));
  const saveGem = teamWf.steps.find((s) => s.id === 'save-plan-gemini');
  const cons = teamWf.steps.find((s) => s.id === 'consensus').steps;
  const planS = cons.find((s) => s.id === 'plan');
  const designS = cons.find((s) => s.id === 'design');
  const apiS = cons.find((s) => s.id === 'api');
  const allP = [planS, designS, apiS].map((s) => (s.prompt || []).join('\n')).join('\n');
  check('T3.1 team plan 已去掉 session、新增 save-plan-gemini 且无全文内联',
    !planS.session && saveGem?.type === 'write' && saveGem?.to === 'docs/orcha/PLAN-GEMINI.md'
    && !allP.includes('{{steps.plan-gemini.output}}') && !allP.includes('{{steps.plan.output}}')
    && !allP.includes('{{steps.design.output}}') && !allP.includes('{{steps.api.output}}'));

  // T3.2 校验：第 2 轮起就地修订（docsOnly: true, mode: edit）、save 仅首轮、gate-plan 用 files、fileHas 判定无前端改动
  const reviseSteps = ['plan-revise', 'design-revise', 'api-revise'].map((id) => cons.find((s) => s.id === id));
  const saveSteps = ['save-plan', 'save-design', 'save-api'].map((id) => cons.find((s) => s.id === id));
  const gatePlan = teamWf.steps.find((s) => s.id === 'gate-plan');
  check('T3.2 第 2 轮起就地修订与篇幅约束配置正确',
    reviseSteps.every((s) => s && s.mode === 'edit' && s.docsOnly === true && s.when.includes('iter > 1') && s.expect?.includes === '审查意见处理')
    && saveSteps.every((s) => s && s.when.includes('iter === 1'))
    && Array.isArray(gatePlan.files) && gatePlan.files.includes('docs/orcha/PLAN.md'));

  // T3.3 校验：SPEC-AMENDMENTS.md 通道 + 红线触发
  const criticS = cons.find((s) => s.id === 'critic');
  check('T3.3 SPEC 修订通道配置正确',
    gatePlan.files.includes('docs/orcha/SPEC-AMENDMENTS.md')
    && cons.find((s) => s.id === 'plan-revise').prompt.join('\n').includes('SPEC-AMENDMENTS.md')
    && criticS.prompt.join('\n').includes('SPEC-AMENDMENTS.md'));

  // T3.4 校验：architect 首轮 + CODEFACTS + {{docDiff}} + 前端标签按需触发
  const archS = cons.find((s) => s.id === 'architect');
  const saveCf = cons.find((s) => s.id === 'save-codefacts');
  const uxS = cons.find((s) => s.id === 'ux-review');
  const dRevS = cons.find((s) => s.id === 'design-revise');
  check('T3.4 architect 首轮 + CODEFACTS + 差量复审 + 前端标签条件正确',
    archS.when === 'iter === 1' && saveCf?.to === 'docs/orcha/CODEFACTS.md' && saveCf?.when === 'iter === 1'
    && criticS.prompt.join('\n').includes('{{docDiff}}') && criticS.prompt.join('\n').includes('【前端】')
    && dRevS.when.includes("has('critic', '【前端】')") && uxS.when.includes("has('critic', '【前端】')"));

  const diffOut = simpleTextDiff('docs/orcha/PLAN.md', 'line1\nold line\nline3', 'line1\nnew line\nline3');
  check('T3.4 simpleTextDiff 生成准确文本差异', diffOut.includes('-old line') && diffOut.includes('+new line'), diffOut);

  // T3.5 校验：build 阶段 review-loop 的 fix 去掉 session 且传入 {{diff}} 和调用链要求
  const revLoop = teamWf.steps.find((s) => s.id === 'review-loop').steps;
  const teamFix = revLoop.find((s) => s.id === 'fix');
  const teamRev = revLoop.find((s) => s.id === 'review');
  check('T3.5 team build 阶段 fix 已去掉 session 且提示词含 {{diff}} 与调用链要求',
    !teamFix.session && teamFix.prompt.join('\n').includes('{{diff}}') && teamFix.prompt.join('\n').includes('调用链')
    && teamRev.prompt.join('\n').includes('{{diff}}'));
}

// ── 17. T4.2 步骤预算护栏（80% 接近告警 + 硬阈值终止 stopReason='budget'） ──
{
  const wsB = path.join(tmp, 'ws-budget');
  fs.mkdirSync(wsB, { recursive: true });
  const uiB = mkUi();
  const wfB = {
    name: 't42-budget',
    roles: { dev: 'cl' },
    steps: [
      { id: 's1', title: '预算测试', role: 'dev', ask: false, budget: { maxTokens: 1000, warnRatio: 0.8 }, prompt: 'TRIGGER_BUDGET_OVER' },
    ],
  };
  const rB = await runWorkflow(wfB, { task: 'budget', cfg: mkCfg(), cwd: wsB, ui: uiB, autoApprove: true });
  const runB = JSON.parse(fs.readFileSync(path.join(rB.runDir, 'run.json'), 'utf8'));
  const warned = uiB.ev.some(([t, d]) => t === 'info' && d.level === 'warn' && d.text.includes('预算接近上限'));
  const aborted = uiB.ev.some(([t, d]) => t === 'info' && d.level === 'err' && d.text.includes('超出预算上限'));
  check('T4.2 接近阈值发出告警、超过硬阈值终止并记录 stopReason=budget',
    !rB.ok && rB.stopReason === 'budget' && runB.stopReason === 'budget' && warned && aborted && runB.calls[0]?.budgetExceeded?.tokens >= 1450,
    JSON.stringify({ ok: rB.ok, stopReason: runB.stopReason, warned, aborted, exc: runB.calls[0]?.budgetExceeded }));
}

// ── 18. T4.3 后台专用上下文与子代理模型 env（深合并 + 仅注入后台、不影响交互步） ──
{
  const cfgEnv = mkCfg();
  cfgEnv.custom.cl.env = { ...cfgEnv.custom.cl.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
  cfgEnv.custom.cl.interactiveArgs = ['{{PROMPT}}'];
  cfgEnv.overrides = {
    cl: {
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: 200000,
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: 75,
        CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet',
      },
    },
  };
  const mergedCl = toolDef(cfgEnv, 'cl');
  check('T4.3 toolDef 深合并保留禁用后台任务并规范化字符串值',
    mergedCl.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === '1'
    && mergedCl.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '200000'
    && mergedCl.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === '75'
    && mergedCl.env.CLAUDE_CODE_SUBAGENT_MODEL === 'sonnet',
    JSON.stringify(mergedCl.env));

  const wsE = path.join(tmp, 'ws-env');
  fs.mkdirSync(wsE, { recursive: true });
  let interactiveEnvArg = 'unset';
  const uiE = {
    ...mkUi(),
    interactive: async (opts) => {
      interactiveEnvArg = opts.env;
      fs.writeFileSync(path.join(wsE, 'out.md'), 'interactive ok');
      return 0;
    },
  };
  const wfE = {
    name: 't43-env',
    roles: { dev: 'cl' },
    steps: [
      { id: 'bg', title: '后台步', role: 'dev', ask: false, prompt: 'ECHO_ENV' },
      { id: 'fg', title: '交互步', type: 'interactive', role: 'dev', output: 'out.md', prompt: 'hi' },
    ],
  };
  const rE = await runWorkflow(wfE, { task: 'env-test', cfg: cfgEnv, cwd: wsE, ui: uiE, autoApprove: false });
  const bgOut = JSON.parse(fs.readFileSync(path.join(rE.runDir, 'outputs', 'bg.cl.md'), 'utf8'));
  check('T4.3 后台子进程收到 overrides.env 且交互步骤不透传后台 env',
    rE.ok && bgOut.bg === '1' && bgOut.win === '200000' && bgOut.pct === '75' && bgOut.sub === 'sonnet' && interactiveEnvArg === undefined,
    JSON.stringify({ ok: rE.ok, bgOut, interactiveEnvArg }));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exitCode = fails ? 1 : 0;
