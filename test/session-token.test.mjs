// 会话 ID 记录、步内自动复用、跨步显式绑定、恢复兜底与全 CLI Token 统计测试
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-sess-'));
process.env.ORCHA_HOME = path.join(tmp, 'home');

const SRC = new URL('../src/', import.meta.url).href;
const { createStreamHandler, isNoisyStreamEvent, diffTokens } = await import(SRC + 'stream.js');
const { runWorkflow, runLightDraftCall, canResume, encodeClaudeProjectDir, readClaudeSessionUsage, fillArgs, planResume, parseQuotaError, detectSkillConfirmGate, simpleTextDiff, extractSection, extractMustFix, resolveModel, hasExplicitRebuttal, renderHandoffBlock } = await import(SRC + 'runner.js');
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
    } else if (stdin.includes('R3_REV_PASS_ON_REBUT')) {
      text = stdin.includes('未采纳（依据 src/a.js:10') ? '【已撤回/接受未采纳】\\n1. 接受\\nVERDICT: PASS' : '【P0/P1 阻断问题】\\n1. 误报项\\nVERDICT: FAIL';
    } else if (stdin.includes('R3_REV_ALWAYS_FAIL')) {
      text = '【P0/P1 阻断问题】\\n1. 维持阻断\\nVERDICT: FAIL';
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: sid }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: cumIn, cached_input_tokens: cumCache, cache_write_input_tokens: 0, output_tokens: cumOut } }));
    return;
  }

  const sid = resumeId || (process.env.FORCE_SID || ('cl-sess-' + seq));

  // ── S2（阶段2 引擎配套）专用分支：只由 S2_* 新关键字或交卷提示触发，不改变已有关键字行为 ──
  const emit = (o) => console.log(JSON.stringify(o));
  const mainMsg = (id, text, usage) => ({ type: 'assistant', parent_tool_use_id: null, session_id: sid, message: { id, model: 'test-model', ...(usage ? { usage } : {}), content: [{ type: 'text', text }] } });
  // 强制交卷续接：S2_WRAPUP_FAIL 时进程报错退出，否则输出交卷结论
  if (resumeId && stdin.includes('预算已用尽')) {
    if (process.env.S2_WRAPUP_FAIL) { console.error('wrapup failed'); process.exit(2); }
    emit({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] });
    emit(mainMsg('wu-' + seq, 'S2 交卷结论'));
    emit({ type: 'result', session_id: sid, result: 'S2 交卷结论：根因在 a.js:10', is_error: false });
    return;
  }
  // 大量子代理消息 + 2 条主会话消息
  if (stdin.includes('S2_SUBAGENT_FLOOD')) {
    emit({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] });
    emit(mainMsg('fm-1-' + seq, 'main 1', { input_tokens: 10, output_tokens: 1 }));
    for (let i = 1; i <= 6; i++) emit({ type: 'assistant', parent_tool_use_id: 'toolu_sub', session_id: sid, message: { id: 'fs-' + i + '-' + seq, model: 'test-model', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text: 'sub ' + i }] } });
    emit(mainMsg('fm-2-' + seq, 'main 2', { input_tokens: 10, output_tokens: 1 }));
    emit({ type: 'result', session_id: sid, result: 'S2 子代理流完成', is_error: false });
    return;
  }
  // 按步累计：首次 3 条主会话请求后 503 失败，续接（会话 s2acc-*）再 3 条请求后成功
  if (stdin.includes('S2_ACCUM') || (resumeId && resumeId.startsWith('s2acc-'))) {
    const asid = resumeId || ('s2acc-' + seq);
    emit({ type: 'system', subtype: 'init', session_id: asid, model: 'test-model', tools: [] });
    for (let i = 1; i <= 3; i++) emit({ type: 'assistant', parent_tool_use_id: null, session_id: asid, message: { id: 'acc-' + seq + '-' + i, model: 'test-model', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text: 'acc ' + i }] } });
    if (!resumeId) {
      emit({ type: 'result', session_id: asid, result: 'API Error: 503 No available accounts', is_error: true });
      process.exit(1);
    }
    emit({ type: 'result', session_id: asid, result: 'S2 累计完成', is_error: false });
    return;
  }
  // 强制交卷首轮：连续 5 条主会话请求，结果迟迟不出（等待被预算终止）
  if (stdin.includes('S2_WRAPUP')) {
    emit({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] });
    for (let i = 1; i <= 5; i++) emit(mainMsg('w0-' + seq + '-' + i, 'explore ' + i, { input_tokens: 10, output_tokens: 1 }));
    setTimeout(() => emit({ type: 'result', session_id: sid, result: 'should not finish', is_error: false }), 3000);
    return;
  }
  // 可观测性：主/子 usage + 主/子 tool_result（主会话一条 >8KB）
  if (stdin.includes('S2_OBS')) {
    emit({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] });
    emit({ type: 'assistant', parent_tool_use_id: null, session_id: sid, message: { id: 'ob-m1', model: 'test-model', usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 10 }, content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.js' } }] } });
    emit({ type: 'user', parent_tool_use_id: null, session_id: sid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(9000) }] } });
    emit({ type: 'assistant', parent_tool_use_id: 'toolu_t2', session_id: sid, message: { id: 'ob-s1', model: 'test-model', usage: { input_tokens: 5000, cache_read_input_tokens: 50000, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'tu3', name: 'Grep', input: {} }] } });
    emit({ type: 'user', parent_tool_use_id: 'toolu_t2', session_id: sid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu3', content: [{ type: 'text', text: 'y'.repeat(100) }] }] } });
    emit(mainMsg('ob-m2', 'S2 观测完成', { input_tokens: 200, cache_read_input_tokens: 2000, output_tokens: 20 }));
    emit({ type: 'result', session_id: sid, result: 'S2 观测完成', is_error: false });
    return;
  }
  // 只失败一次（非临时故障）
  if (stdin.includes('S2_FAIL_ONCE') && process.env.S2_FAIL_FLAG && !fs.existsSync(process.env.S2_FAIL_FLAG)) {
    fs.writeFileSync(process.env.S2_FAIL_FLAG, '1');
    console.error('simulated step failure');
    process.exit(1);
  }
  // 定位守卫：新建临时测试文件、改已跟踪文件 b、改脏文件 a、写 .omc（之后按常规输出）
  if (stdin.includes('S2_GUARD_WRITE')) {
    fs.writeFileSync('OrchaTmp_x.test.js', 'tmp\\n');
    fs.writeFileSync('b.txt', 'B changed by locate\\n');
    fs.writeFileSync('a.txt', 'A changed by locate\\n');
    fs.mkdirSync('.omc', { recursive: true });
    fs.writeFileSync(path.join('.omc', 'x.md'), 'keep\\n');
  }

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
  } else if (stdin.includes('T_CRITIC_FULL')) {
    reply = '审核结论：共 2 条【必须修改】\\n【必须修改】\\n1. 【后端】接口缺字段 MUST_A\\n【前端】页面缺校验 MUST_B\\n【建议修改】\\n1. 【前端】文案 SUGGEST_C\\nVERDICT: REVISE';
  } else if (stdin.includes('T_SECTION')) {
    reply = '# 审查\\n结论A\\n## 代码事实索引\\n- web:src/a.js getUser\\n### 表\\n- t_user\\n## 其他\\ny';
  } else if (stdin.includes('兜底测试')) {
    reply = '新会话兜底成功';
  }
  // S2 jiraHolds：审核第 1 轮标需拍板并 FAIL，第 2 轮只给 PASS
  if (stdin.includes('S2_HOLD_REVIEW I1')) reply = '[[JIRA]]\\nABC-1 需拍板：规格冲突\\n[[/JIRA]]\\nVERDICT: FAIL';
  else if (stdin.includes('S2_HOLD_REVIEW I2')) reply = 'VERDICT: PASS';
  // R3 反驳放行测试：第 1 轮 FAIL，第 2 轮修复零改动但给出明确未采纳反驳，第 2 轮复审撤回 PASS 或仍 FAIL
  if (stdin.includes('R3_FIX_REBUT_1')) reply = '## 审核意见逐条回应\\n- 问题1：未采纳（依据 src/a.js:10 业务允许）';
  else if (stdin.includes('R3_FIX_REBUT_2')) reply = '## 审核意见逐条回应\\n- 问题1：未采纳（补充依据 src/a.js:20）';
  else if (stdin.includes('R3_REV_PASS_ON_REBUT')) reply = stdin.includes('未采纳（依据 src/a.js:10') ? '【已撤回/接受未采纳】\\n1. 接受\\nVERDICT: PASS' : '【P0/P1 阻断问题】\\n1. 误报项\\nVERDICT: FAIL';
  else if (stdin.includes('R3_REV_ALWAYS_FAIL')) reply = '【P0/P1 阻断问题】\\n1. 维持阻断\\nVERDICT: FAIL';
  // R4 handoff + model override：带 --model opus 时按 opus 报告主会话模型
  if (stdin.includes('R4_IMPL_CHECK')) {
    const mi = args.indexOf('--model');
    const actualM = mi >= 0 && args[mi + 1] ? ('claude-' + args[mi + 1] + '-4') : 'claude-sonnet-4';
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: actualM, tools: [] }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, session_id: sid, message: { id: 'r4-' + seq, model: actualM, content: [{ type: 'text', text: 'impl ok' }] } }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'R4_IMPL_DONE model=' + actualM, total_cost_usd: 0.05, is_error: false, model_usage_since_last_result: { [actualM]: { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 10, costUSD: 0.05 } } }));
    return;
  }
  if (stdin.includes('R4_REV_PASS')) reply = 'VERDICT: PASS';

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

  if (stdin.includes('T_PROG_WRITE')) fs.writeFileSync('prog.txt', 'change ' + seq + '\\n');

  if (stdin.includes('TRIGGER_QUOTA') && process.env.QUOTA_FLAG && !fs.existsSync(process.env.QUOTA_FLAG)) {
    fs.writeFileSync(process.env.QUOTA_FLAG, '1');
    const resetStr = process.env.QUOTA_RESET_STR || '2026-12-08 05:45:44';
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: \`(429) · [1308][已达到 5 小时的使用上限。您的限额将在 \${resetStr} 重置。]\`, is_error: true }));
    process.exit(1);
  }

  // P0-1：按计数连续返回 503（含 Claude CLI 重试用尽后的 <synthetic> 错误消息），用于重试用尽场景
  if (process.env.FAIL_503_CNT) {
    const n = fs.existsSync(process.env.FAIL_503_CNT) ? Number(fs.readFileSync(process.env.FAIL_503_CNT, 'utf8')) : 0;
    if (n < Number(process.env.FAIL_503_TIMES || 0)) {
      fs.writeFileSync(process.env.FAIL_503_CNT, String(n + 1));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
      console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, session_id: sid, message: { id: 'ok-' + seq, model: 'test-model', content: [{ type: 'text', text: 'working' }] } }));
      console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, session_id: sid, is_api_error_message: true, error: 'server_error', message: { id: 'syn-' + seq, model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 503 No available accounts' }] } }));
      console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'API Error: 503 No available accounts', is_error: true }));
      process.exit(1);
    }
  }
  // P0-1 3c：续接调用输出含 503 字样的结果后卡住直到超时（result 文本会进入 transientText，用来验证超时守卫）
  if (resumeId && process.env.HANG_RESUME_FILE && !fs.existsSync(process.env.HANG_RESUME_FILE)) {
    fs.writeFileSync(process.env.HANG_RESUME_FILE, '1');
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'API Error: 503 No available accounts', is_error: false }));
    console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'hang-' + seq, model: 'test-model', content: [{ type: 'text', text: 'API Error: 503 No available accounts' }] } }));
    setTimeout(() => {}, 20000);
    return;
  }

  if (stdin.includes('TRIGGER_503') && process.env.FAIL_503_FILE && !fs.existsSync(process.env.FAIL_503_FILE)) {
    fs.writeFileSync(process.env.FAIL_503_FILE, '1');
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'test-model', tools: [] }));
    console.log(JSON.stringify({ type: 'result', session_id: sid, result: 'API Error: 503 No available accounts', is_error: true }));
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

  // P0-1 1a：Claude CLI 重试用尽后的 <synthetic> 错误消息不参与模型判定
  {
    const d2 = []; const s2 = {};
    const h2 = createStreamHandler('claude-json', mkUi(), 'claude', 'syn', s2, null, null, { expectModel: 'claude-opus-5-5', onModelDrift: (d) => d2.push(d) });
    h2('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'o1', model: 'claude-opus-5-5' } }));
    h2('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, is_api_error_message: true, error: 'server_error', message: { id: 'syn1', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 503 No available accounts' }] } }));
    h2('stdout', JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 503 No available accounts' }));
    check('P0-1 synthetic 错误消息不触发漂移且不计入 models', d2.length === 0 && !s2.models?.['<synthetic>'] && s2.models?.['claude-opus-5-5'] === 1 && s2.isError === true,
      JSON.stringify({ d2, models: s2.models, isError: s2.isError }));
    const d3 = []; const s3 = {};
    const h3 = createStreamHandler('claude-json', mkUi(), 'claude', 'syn2', s3, null, null, { onModelDrift: (d) => d3.push(d) });
    h3('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'syn0', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 503' }] } }));
    h3('stdout', JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'o2', model: 'claude-opus-5-5' } }));
    check('P0-1 synthetic 首条消息不作为基准模型', d3.length === 0 && !s3.models?.['<synthetic>'], JSON.stringify({ d3, models: s3.models }));
  }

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

// ── 8b. P0-2 不用工具的辅助调用关掉 MCP（空 MCP 配置文件，不直接传 JSON） ──
{
  const ntArgs = KNOWN_TOOLS.claude.noToolsArgs;
  check('P0-2 claude noToolsArgs 含 --tools "" 与空 MCP 配置占位符',
    JSON.stringify(ntArgs) === JSON.stringify(['--tools', '', '--strict-mcp-config', '--mcp-config', '{{EMPTY_MCP}}']), JSON.stringify(ntArgs));
  const proj = path.join(tmp, 'p-p02'); fs.mkdirSync(proj);
  const cfgP = mkCfg(); cfgP.custom.cl.noToolsArgs = ntArgs;
  const logBefore = readLog().length;
  const { out: draftOut } = await runLightDraftCall({ prompt: 'P02 辅助起草', cfg: cfgP, cwd: proj, runDir: path.join(proj, '.orcha', 'runs', 'p02') });
  const draftArgs = readLog().slice(logBefore).at(-1)?.args || [];
  const mcpFile = draftArgs[draftArgs.indexOf('--mcp-config') + 1];
  let mcpJson = null; try { mcpJson = JSON.parse(fs.readFileSync(mcpFile, 'utf8')); } catch { /* 文件不存在或内容非法 */ }
  check('P0-2 disableTools 调用带 --strict-mcp-config 与空 MCP 配置文件路径（占位符已替换）',
    !!draftOut && draftArgs.includes('--tools') && draftArgs.includes('--strict-mcp-config') && draftArgs.includes('--mcp-config')
      && !draftArgs.includes('{{EMPTY_MCP}}') && path.dirname(mcpFile) === process.env.ORCHA_HOME
      && JSON.stringify(mcpJson) === JSON.stringify({ mcpServers: {} }),
    JSON.stringify({ draftArgs, mcpJson }));
  const wfN = { name: 'p02-normal', steps: [{ id: 's1', role: 'cl', ask: false, prompt: 'P02 普通步骤' }] };
  await runWorkflow(wfN, { task: 'p02', cfg: cfgP, cwd: proj, ui: { event() {} }, autoApprove: true });
  const normalArgs = readLog().at(-1)?.args || [];
  check('P0-2 普通步骤不带禁用工具/MCP 参数', !normalArgs.includes('--tools') && !normalArgs.includes('--strict-mcp-config') && !normalArgs.includes('--mcp-config'), JSON.stringify(normalArgs));
}

// ── 8b2. 精简启动（lean）：关闭插件与 MCP、限制工具；保留插件时按需加载；步骤写 false 切回完整环境 ──
{
  const proj = path.join(tmp, 'p-lean'); fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  const leanHome = path.join(tmp, 'lean-claude-home'); fs.mkdirSync(leanHome);
  fs.writeFileSync(path.join(leanHome, 'settings.json'), JSON.stringify({ enabledPlugins: { 'omc@m1': true, 'playwright@m2': true } }));
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'proj-plugin@m3': true } }));
  const cfgL = mkCfg();
  Object.assign(cfgL.custom.cl, { leanArgs: KNOWN_TOOLS.claude.leanArgs, leanPluginArgs: KNOWN_TOOLS.claude.leanPluginArgs });
  cfgL.custom.cl.env = { ...cfgL.custom.cl.env, CLAUDE_CONFIG_DIR: leanHome };
  const wfL = { name: 'lean-t', lean: true, steps: [
    { id: 's1', role: 'cl', ask: false, prompt: 'LEAN 默认' },
    { id: 's2', role: 'cl', ask: false, lean: { plugins: ['playwright'] }, prompt: 'LEAN 保留插件' },
    { id: 's3', role: 'cl', ask: false, lean: false, prompt: 'LEAN 关闭' },
    { id: 's4', role: 'cx', ask: false, prompt: 'LEAN 其它工具' },
    { id: 's5', role: 'cl', ask: false, lean: { plugins: ['not-installed'] }, prompt: 'LEAN 插件不存在' },
    { id: 's6', role: 'cl', ask: false, lean: { plugins: ['playwright@m2'] }, prompt: 'LEAN 带市场名' },
  ] };
  const before = readLog().length;
  const warns = [];
  await runWorkflow(wfL, { task: 'lean', cfg: cfgL, cwd: proj, ui: { event(t, d) { if (d?.level === 'warn') warns.push(d.text); } }, autoApprove: true });
  const [a1, a2, a3, a4, a5, a6] = readLog().slice(before).map((x) => x.args || []);
  const settingsOf = (a) => JSON.parse(fs.readFileSync(a[a.indexOf('--settings') + 1], 'utf8')).enabledPlugins;
  const toolsOf = (a) => a[a.indexOf('--tools') + 1].split(',');
  check('LEAN 工作流默认：空 MCP + 限制工具 + 关闭用户级与项目级全部插件',
    a1.includes('--strict-mcp-config') && !toolsOf(a1).includes('ToolSearch') && toolsOf(a1).includes('Skill') && !a1.some((x) => /\{\{/.test(x))
    && JSON.stringify(settingsOf(a1)) === JSON.stringify({ 'omc@m1': false, 'playwright@m2': false, 'proj-plugin@m3': false }), JSON.stringify(a1));
  check('LEAN 保留插件：不禁 MCP、带 ToolSearch，保留的插件不写入关闭名单',
    !a2.includes('--strict-mcp-config') && toolsOf(a2).includes('ToolSearch') && JSON.stringify(settingsOf(a2)) === JSON.stringify({ 'omc@m1': false, 'proj-plugin@m3': false }), JSON.stringify(a2));
  check('LEAN 步骤写 false 切回完整环境；没有 leanArgs 的工具不受影响',
    [a3, a4].every((a) => !a.includes('--settings') && !a.includes('--tools')), JSON.stringify([a3, a4]));
  const runDirL = path.join(proj, '.orcha', 'runs', fs.readdirSync(path.join(proj, '.orcha', 'runs'))[0], 'prompts');
  const pr = (n) => fs.readFileSync(path.join(runDirL, n), 'utf8');
  check('LEAN 要保留的插件没启用：告警并按不带插件运行；写成「插件名@市场」也能保留',
    warns.filter((w) => /not-installed.*没有启用/.test(w)).length === 1 && a5.includes('--strict-mcp-config') && !pr('s5.cl.md').includes('保留：')
    && !a6.includes('--strict-mcp-config') && !('playwright@m2' in settingsOf(a6)), JSON.stringify({ warns, a5, a6 }));
  check('LEAN 提示词说明精简环境，完整环境与其它工具不加',
    pr('s1.cl.md').includes('【精简环境】') && pr('s2.cl.md').includes('保留：playwright') && !pr('s3.cl.md').includes('【精简环境】') && !pr('s4.cx.md').includes('【精简环境】'));
}

// ── 8c. D3 辅助调用默认降级到注册表 lightModel（未配置 config.lightModel、工作流无 expectModel/models 时） ──
{
  const claudeDef = toolDef({ custom: {}, overrides: {} }, 'claude');
  const batchWf = { name: 'batch', roles: {}, steps: [] };
  const quickWf = JSON.parse(fs.readFileSync(new URL('../workflows/quick.json', import.meta.url), 'utf8'));
  check('D3 _post / runLightDraftCall 无 config.lightModel 时用注册表 lightModel',
    resolveModel({ stepId: '_post', useLightModel: true }, batchWf, claudeDef, 'claude', {}) === 'sonnet'
      && resolveModel({ stepId: '_post', useLightModel: true }, quickWf, claudeDef, 'claude', {}) === 'sonnet'
      && resolveModel({ stepId: 'impl' }, quickWf, claudeDef, 'claude', {}) === null);
  check('D3 工作流设 expectModel 时不自动降级，config.lightModel 仍优先',
    resolveModel({ stepId: '_post', useLightModel: true }, { ...batchWf, expectModel: 'opus' }, claudeDef, 'claude', {}) === null
      && resolveModel({ stepId: '_post', useLightModel: true }, { ...batchWf, expectModel: 'opus' }, claudeDef, 'claude', { lightModel: 'haiku' }) === 'haiku');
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

// ── 12x. 循环无进展早停：修复后 diff 与上一轮审核时相同则跳过重复审核，直接进入上限处理 ──
{
  const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const mkRepo = (name) => {
    const d = path.join(tmp, name); fs.mkdirSync(d);
    sh(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'base.txt'), 'base\n');
    sh(d, 'add', '-A'); sh(d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    return d;
  };
  const makeWf = (fixPrompt) => ({
    name: 't-noprog',
    roles: { dev: 'cl', reviewer: 'cx' },
    steps: [
      { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: 'impl code T_PROG_WRITE' },
      {
        id: 'loop', title: '审核循环', type: 'loop', max: 3, until: "has('review', 'VERDICT: PASS')",
        steps: [
          { id: 'fix', title: '修复', role: 'dev', mode: 'edit', when: "has('review', 'VERDICT: FAIL')", ask: false, prompt: fixPrompt },
          { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'T22_ALWAYS_FAIL 审核 diff：{{diff}}' },
        ],
      },
    ],
  });
  const count = (run, id) => run.calls.filter((c) => c.stepId === id).length;

  // a. 修复不改代码：第 2 轮审核前早停，直接仲裁（APPROVE_WITH_RISKS）
  const pA = mkRepo('p-noprog-a');
  const cfgA = mkCfg(); cfgA.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const uiA = mkUi();
  const rA = await runWorkflow(makeWf('fix 不改代码'), { task: 'noprog-a', cfg: cfgA, cwd: pA, ui: uiA, autoApprove: true });
  const runA = JSON.parse(fs.readFileSync(path.join(rA.runDir, 'run.json'), 'utf8'));
  check('T5.1a 修复未产生新改动时跳过重复审核并直接进入仲裁',
    rA.status === 'done-arbitrated' && count(runA, 'review') === 1 && count(runA, 'fix') === 1 && count(runA, 'loop-arbiter') === 1
    && runA.log.some((l) => l.noProgress && l.iter === 2 && l.sameAsIter === 1)
    && uiA.ev.some(([t, d]) => t === 'info' && String(d.text).includes('没有产生新改动')),
    JSON.stringify({ status: rA.status, review: count(runA, 'review'), fix: count(runA, 'fix'), arb: count(runA, 'loop-arbiter') }));

  // b. 修复每轮都改代码：照常跑满 3 轮审核后才仲裁
  const pB = mkRepo('p-noprog-b');
  const cfgB = mkCfg(); cfgB.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const rB = await runWorkflow(makeWf('fix 改代码 T_PROG_WRITE'), { task: 'noprog-b', cfg: cfgB, cwd: pB, ui: mkUi(), autoApprove: true });
  const runB = JSON.parse(fs.readFileSync(path.join(rB.runDir, 'run.json'), 'utf8'));
  check('T5.1b 修复有新改动时不早停、行为与原来一致',
    rB.status === 'done-arbitrated' && count(runB, 'review') === 3 && count(runB, 'fix') === 2 && !runB.log.some((l) => l.noProgress),
    JSON.stringify({ status: rB.status, review: count(runB, 'review'), fix: count(runB, 'fix') }));

  // c. 有人值守：早停后询问，问题文字说明是“没有产生新改动”
  const pC = mkRepo('p-noprog-c');
  const cfgC = mkCfg(); cfgC.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex' };
  let askedC = '';
  const uiC = { ...mkUi(), async approve() { return { decision: 'approve' }; }, async choose(q) { askedC = q.question; return 'a'; } };
  const rC = await runWorkflow(makeWf('fix 不改代码'), { task: 'noprog-c', cfg: cfgC, cwd: pC, ui: uiC });
  const runC = JSON.parse(fs.readFileSync(path.join(rC.runDir, 'run.json'), 'utf8'));
  check('T5.1c 有人值守早停后询问且问题说明无新改动',
    askedC.startsWith('第 2 轮修复没有产生新改动') && count(runC, 'review') === 1 && rC.status === 'done-unmet',
    JSON.stringify({ askedC: askedC.slice(0, 40), review: count(runC, 'review'), status: rC.status }));

  // d. 非 git 项目：diff 恒为空，不可比，不能早停
  const pD = path.join(tmp, 'p-noprog-d'); fs.mkdirSync(pD);
  const cfgD = mkCfg(); cfgD.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const rD = await runWorkflow(makeWf('fix 改代码 T_PROG_WRITE'), { task: 'noprog-d', cfg: cfgD, cwd: pD, ui: mkUi(), autoApprove: true });
  const runD = JSON.parse(fs.readFileSync(path.join(rD.runDir, 'run.json'), 'utf8'));
  check('T5.1d 非 git 项目 diff 不可比时不早停', count(runD, 'review') === 3 && !runD.log.some((l) => l.noProgress),
    JSON.stringify({ review: count(runD, 'review') }));

  // e. 审核在前、修复在后的循环：早停后仲裁要求再修一轮，下一轮修复必须真正执行
  const pE = mkRepo('p-noprog-e');
  const cfgE = mkCfg(); cfgE.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ONE_MORE_ROUND' };
  const wfE = {
    name: 't-noprog-e', roles: { dev: 'cl', reviewer: 'cx' },
    steps: [
      { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: 'impl code T_PROG_WRITE' },
      {
        id: 'loop', title: '审核循环', type: 'loop', max: 3, until: "has('review', 'VERDICT: PASS')",
        steps: [
          { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'T22_ALWAYS_FAIL 审核 diff：{{diff}}' },
          { id: 'fix', title: '修复', role: 'dev', mode: 'edit', when: "has('review', 'VERDICT: FAIL')", ask: false, prompt: 'fix 不改代码 {{feedback}}' },
        ],
      },
    ],
  };
  const rE = await runWorkflow(wfE, { task: 'noprog-e', cfg: cfgE, cwd: pE, ui: { ...mkUi(), async defer() {} }, autoApprove: true });
  const runE = JSON.parse(fs.readFileSync(path.join(rE.runDir, 'run.json'), 'utf8'));
  check('T5.1e 仲裁 ONE_MORE_ROUND 后清空哈希，下一轮修复照常执行',
    count(runE, 'fix') === 2 && count(runE, 'review') === 2 && runE.calls.some((c) => c.stepId === 'fix' && c.iter === 3),
    JSON.stringify({ status: rE.status, fix: runE.calls.filter((c) => c.stepId === 'fix').map((c) => c.iter), review: runE.calls.filter((c) => c.stepId === 'review').map((c) => c.iter) }));

  // f. loop 上写 noProgressStop:false 可关闭早停
  const pF = mkRepo('p-noprog-f');
  const cfgF = mkCfg(); cfgF.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const wfF = makeWf('fix 不改代码'); wfF.steps[1].noProgressStop = false;
  const rF = await runWorkflow(wfF, { task: 'noprog-f', cfg: cfgF, cwd: pF, ui: mkUi(), autoApprove: true });
  const runF = JSON.parse(fs.readFileSync(path.join(rF.runDir, 'run.json'), 'utf8'));
  check('T5.1f noProgressStop:false 关闭早停', count(runF, 'review') === 3 && !runF.log.some((l) => l.noProgress), JSON.stringify({ review: count(runF, 'review') }));

  // h. 早停后仲裁升级人工（awaiting-approval），人工改了代码再续跑：重新比较 diff，审核照常执行
  const pH = mkRepo('p-noprog-h');
  const cfgH = mkCfg(); cfgH.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ESCALATE' }; cfgH.arbiter = { redlines: ['并发'] };
  const rH1 = await runWorkflow(makeWf('fix 不改代码'), { task: 'noprog-h', cfg: cfgH, cwd: pH, ui: { ...mkUi(), async defer() {} }, autoApprove: true });
  fs.writeFileSync(path.join(pH, 'manual.txt'), '人工修改\n');
  const cfgH2 = mkCfg(); cfgH2.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'APPROVE_WITH_RISKS' };
  const rH2 = await runWorkflow(makeWf('fix 不改代码'), { task: 'noprog-h', cfg: cfgH2, cwd: pH, ui: { ...mkUi(), async defer() {} }, autoApprove: true, resume: { runId: path.basename(rH1.runDir), adopt: false } });
  const runH = JSON.parse(fs.readFileSync(path.join(rH2.runDir, 'run.json'), 'utf8'));
  check('T5.1h 早停升级人工后改代码续跑：重新比较 diff 并照常审核',
    rH1.status === 'awaiting-approval' && runH.calls.some((c) => c.stepId === 'review' && c.iter === 2),
    JSON.stringify({ first: rH1.status, second: rH2.status, review: runH.calls.filter((c) => c.stepId === 'review').map((c) => c.iter) }));

  // j. 非批次无人值守的代码审核循环：仲裁 ESCALATE（未触红线）不中断，标记 done-flagged 照常收尾并写 DECISIONS.md
  const pJ = mkRepo('p-flagged-j');
  const cfgJ = mkCfg(); cfgJ.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ESCALATE' };
  const deferJ = [];
  const rJ = await runWorkflow(makeWf('fix 改代码 T_PROG_WRITE'), { task: 'flagged-j', cfg: cfgJ, cwd: pJ, ui: { ...mkUi(), async defer(x) { deferJ.push(x); } }, autoApprove: true });
  const runJ = JSON.parse(fs.readFileSync(path.join(rJ.runDir, 'run.json'), 'utf8'));
  const decJ = fs.readFileSync(path.join(pJ, 'docs', 'orcha', 'DECISIONS.md'), 'utf8');
  check('T6.2a 无人值守审核未通过不中断：done-flagged + 记录待拍板',
    rJ.ok && rJ.status === 'done-flagged' && rJ.flagged === true && runJ.status === 'done-flagged' && runJ.flagged?.[0]?.step === 'loop' && !deferJ.length && decJ.includes('待人工拍板'),
    JSON.stringify({ status: rJ.status, flagged: runJ.flagged, defer: deferJ.length }));

  // k. 有人值守（autoApprove=false 但处于 quiet 自动阶段）仍按原逻辑暂停等人
  const pK = mkRepo('p-flagged-k');
  const cfgK = mkCfg(); cfgK.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ESCALATE' };
  const wfK = makeWf('fix 改代码 T_PROG_WRITE'); wfK.autoAfter = 'impl';
  const rK = await runWorkflow(wfK, { task: 'flagged-k', cfg: cfgK, cwd: pK, ui: { ...mkUi(), async defer() {} }, autoApprove: false, resume: null });
  check('T6.2b 非无人值守的自动阶段 ESCALATE 仍暂停待拍板', rK.status === 'awaiting-approval', rK.status);

  // j2. 标记待拍板后，后续步骤失败再续跑：仍是 done-flagged，不能变成 done-arbitrated
  const pJ2 = mkRepo('p-flagged-j2');
  const cfgJ2 = mkCfg(); cfgJ2.custom.cx.env = { TEST_LOG: logFile, TEST_MODE: 'codex', ARBITER_VERDICT: 'ESCALATE' };
  cfgJ2.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_FILE: path.join(tmp, 'fail503-j2') }; cfgJ2.maxTransientRetries = 0;
  const wfJ2 = makeWf('fix 改代码 T_PROG_WRITE'); wfJ2.steps.push({ id: 'report', title: '汇报', role: 'dev', ask: false, prompt: 'TRIGGER_503 汇报' });
  const rJ2a = await runWorkflow(wfJ2, { task: 'flagged-j2', cfg: cfgJ2, cwd: pJ2, ui: { ...mkUi(), async defer() {} }, autoApprove: true });
  const rJ2b = await runWorkflow(wfJ2, { task: 'flagged-j2', cfg: cfgJ2, cwd: pJ2, ui: { ...mkUi(), async defer() {} }, autoApprove: true, resume: { runId: path.basename(rJ2a.runDir), adopt: false } });
  check('T6.2c 待拍板后续步骤失败再续跑仍为 done-flagged', !rJ2a.ok && rJ2b.status === 'done-flagged', JSON.stringify({ first: rJ2a.status, second: rJ2b.status }));

  // i. 503 等接口临时故障：退避后续接原会话，不从零重跑
  const pI = path.join(tmp, 'p-503'); fs.mkdirSync(pI);
  const wfI = { name: 't-503', steps: [{ id: 'impl', title: '实现', role: 'cl', mode: 'edit', ask: false, prompt: 'TRIGGER_503 实现' }] };
  const cfgI = mkCfg(); cfgI.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_FILE: path.join(tmp, 'fail503-i') }; cfgI.transientBackoffMs = 5;
  const rI = await runWorkflow(wfI, { task: 't503', cfg: cfgI, cwd: pI, ui: mkUi(), autoApprove: true });
  const runI = JSON.parse(fs.readFileSync(path.join(rI.runDir, 'run.json'), 'utf8'));
  const callsI = runI.calls.filter((c) => c.stepId === 'impl');
  const promptI2 = callsI[1] ? fs.readFileSync(callsI[1].promptFile, 'utf8') : '';
  check('T6.1a 503 临时故障退避后续接原会话',
    rI.ok && callsI.length === 2 && callsI[1].resumed && callsI[1].sessionId === callsI[0].sessionId && promptI2.includes('接口临时故障') && runI.log.some((l) => l.transient),
    JSON.stringify({ ok: rI.ok, calls: callsI.map((c) => ({ ok: c.ok, resumed: c.resumed, sid: c.sessionId })) }));

  // i2. 临时故障重试用尽导致步骤失败：会话打中断标记，续跑时续接该会话而不是开新会话从零重跑
  const pI2 = path.join(tmp, 'p-503b'); fs.mkdirSync(pI2);
  const cfgI2 = mkCfg(); cfgI2.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_FILE: path.join(tmp, 'fail503-b') }; cfgI2.maxTransientRetries = 0;
  const rI2a = await runWorkflow(wfI, { task: 't503b', cfg: cfgI2, cwd: pI2, ui: mkUi(), autoApprove: true });
  const runI2a = JSON.parse(fs.readFileSync(path.join(rI2a.runDir, 'run.json'), 'utf8'));
  const sessI2 = runI2a.sessions?.['step:impl:cl'];
  const rI2b = await runWorkflow(wfI, { task: 't503b', cfg: cfgI2, cwd: pI2, ui: mkUi(), autoApprove: true, resume: { runId: path.basename(rI2a.runDir), adopt: false } });
  const runI2b = JSON.parse(fs.readFileSync(path.join(rI2b.runDir, 'run.json'), 'utf8'));
  const lastI2 = runI2b.calls.filter((c) => c.stepId === 'impl').at(-1);
  const promptI2b = lastI2 ? fs.readFileSync(lastI2.promptFile, 'utf8') : '';
  check('T6.1b 失败后续跑续接中断会话',
    !rI2a.ok && !!sessI2?.interrupted && rI2b.ok && lastI2.resumed && lastI2.sessionId === sessI2.id && promptI2b.includes('上次执行在中途中断') && !runI2b.sessions?.['step:impl:cl']?.interrupted,
    JSON.stringify({ first: rI2a.status, sess: sessI2, second: rI2b.status, last: lastI2 && { resumed: lastI2.resumed, sid: lastI2.sessionId } }));

  // i3. P0-1 无人值守：503 重试用尽不丢原会话（不走 resume-fallback），打中断标记，续跑续接同一会话；<synthetic> 不误判漂移
  {
    const pI3 = path.join(tmp, 'p-503c'); fs.mkdirSync(pI3);
    const wfI3 = { name: 't-503c', expectModel: 'test-model', steps: [{ id: 'impl', title: '实现', role: 'cl', mode: 'edit', ask: false, prompt: '实现 P01' }] };
    const cfgI3 = mkCfg(); cfgI3.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_CNT: path.join(tmp, 'cnt-i3'), FAIL_503_TIMES: '3' };
    cfgI3.maxTransientRetries = 2; cfgI3.transientBackoffMs = 5;
    const rI3a = await runWorkflow(wfI3, { task: 't503c', cfg: cfgI3, cwd: pI3, ui: mkUi(), autoApprove: true });
    const runI3a = JSON.parse(fs.readFileSync(path.join(rI3a.runDir, 'run.json'), 'utf8'));
    const callsI3a = runI3a.calls.filter((c) => c.stepId === 'impl');
    const sessI3 = runI3a.sessions?.['step:impl:cl'];
    check('P0-1 无人值守 503 重试用尽：不开新会话、不判漂移、原会话打中断标记',
      !rI3a.ok && runI3a.stopReason !== 'provider-drift' && callsI3a.length === 3 && callsI3a.every((c) => c.sessionId === callsI3a[0].sessionId)
        && !runI3a.log.some((l) => l.decision === 'resume-fallback') && runI3a.log.some((l) => l.decision === 'transient-exhausted') && !!sessI3?.interrupted && sessI3.id === callsI3a[0].sessionId
        && !runI3a.log.some((l) => l.modelDrift) && callsI3a.every((c) => !c.models?.['<synthetic>']),
      JSON.stringify({ ok: rI3a.ok, stop: runI3a.stopReason, calls: callsI3a.map((c) => ({ sid: c.sessionId, resumed: c.resumed, models: c.models })), sess: sessI3 }));
    const cfgI3b = mkCfg();
    const rI3b = await runWorkflow(wfI3, { task: 't503c', cfg: cfgI3b, cwd: pI3, ui: mkUi(), autoApprove: true, resume: { runId: path.basename(rI3a.runDir), adopt: false } });
    const runI3b = JSON.parse(fs.readFileSync(path.join(rI3b.runDir, 'run.json'), 'utf8'));
    const lastI3 = runI3b.calls.filter((c) => c.stepId === 'impl').at(-1);
    const promptI3b = lastI3 ? fs.readFileSync(lastI3.promptFile, 'utf8') : '';
    check('P0-1 续跑以 continue 续接原会话', rI3b.ok && lastI3.resumed && lastI3.sessionId === sessI3?.id && promptI3b.includes('上次执行在中途中断'),
      JSON.stringify({ ok: rI3b.ok, last: lastI3 && { resumed: lastI3.resumed, sid: lastI3.sessionId } }));
  }

  // i4. P0-1 有人值守：重试用尽弹选择，选「重试」以 transient 续接原会话，不开新会话
  {
    const pI4 = path.join(tmp, 'p-503d'); fs.mkdirSync(pI4);
    const wfI4 = { name: 't-503d', steps: [{ id: 'impl', title: '实现', role: 'cl', mode: 'edit', ask: false, prompt: '实现 P01b' }] };
    const cfgI4 = mkCfg(); cfgI4.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_CNT: path.join(tmp, 'cnt-i4'), FAIL_503_TIMES: '2' };
    cfgI4.maxTransientRetries = 1; cfgI4.transientBackoffMs = 5;
    const chooses = [];
    const uiI4 = { ...mkUi(), async choose(q) { chooses.push(q.question); return 'r'; } };
    const rI4 = await runWorkflow(wfI4, { task: 't503d', cfg: cfgI4, cwd: pI4, ui: uiI4, autoApprove: false });
    const runI4 = JSON.parse(fs.readFileSync(path.join(rI4.runDir, 'run.json'), 'utf8'));
    const callsI4 = runI4.calls.filter((c) => c.stepId === 'impl');
    const promptI4 = callsI4[2] ? fs.readFileSync(callsI4[2].promptFile, 'utf8') : '';
    check('P0-1 有人值守重试用尽选「重试」续接原会话',
      rI4.ok && chooses.length === 1 && callsI4.length === 3 && callsI4[2].resumed && callsI4[2].sessionId === callsI4[0].sessionId
        && promptI4.includes('接口临时故障') && !runI4.log.some((l) => l.decision === 'resume-fallback'),
      JSON.stringify({ ok: rI4.ok, chooses: chooses.length, calls: callsI4.map((c) => ({ sid: c.sessionId, resumed: c.resumed })) }));
  }

  // i5. P0-1 超时且输出含 503 字样：不按临时故障处理，续接失败仍走 resume-fallback 开新会话
  {
    const pI5 = path.join(tmp, 'p-503e'); fs.mkdirSync(pI5);
    const wfI5 = { name: 't-503e', steps: [{ id: 'impl', title: '实现', role: 'cl', mode: 'edit', ask: false, timeoutMin: 0.03, prompt: '实现 P01c' }] };
    const cfgI5 = mkCfg(); cfgI5.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', FAIL_503_CNT: path.join(tmp, 'cnt-i5'), FAIL_503_TIMES: '1', HANG_RESUME_FILE: path.join(tmp, 'hang-i5') };
    cfgI5.maxTransientRetries = 1; cfgI5.transientBackoffMs = 5;
    const rI5 = await runWorkflow(wfI5, { task: 't503e', cfg: cfgI5, cwd: pI5, ui: mkUi(), autoApprove: true });
    const runI5 = JSON.parse(fs.readFileSync(path.join(rI5.runDir, 'run.json'), 'utf8'));
    const callsI5 = runI5.calls.filter((c) => c.stepId === 'impl');
    check('P0-1 超时含 503 字样不按临时故障处理（仍走 resume-fallback）',
      rI5.ok && callsI5.length === 3 && callsI5[1].resumed && !callsI5[2].resumed && runI5.log.some((l) => l.decision === 'resume-fallback'),
      JSON.stringify({ ok: rI5.ok, calls: callsI5.map((c) => ({ sid: c.sessionId, resumed: c.resumed, ok: c.ok })), log: runI5.log.map((l) => l.decision || l.transient || '') }));
  }

  // g. worktree 并行组中某路限额暂停：不能只合并成功部分继续，必须整体停止并保留 stopReason=quota
  const pG = mkRepo('p-wt-quota');
  const cfgG = mkCfg();
  cfgG.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', QUOTA_FLAG: path.join(tmp, 'wt-quota.flag'), QUOTA_RESET_STR: '2099-01-01 00:00:00' };
  const wfG = {
    name: 't-wt-quota', roles: { dev: 'cl' },
    steps: [{
      id: 'build', title: '并行实现', type: 'parallel', isolation: 'worktree',
      steps: [
        { id: 'lane-a', title: 'A', role: 'dev', mode: 'edit', ask: false, prompt: 'lane a TRIGGER_QUOTA' },
        { id: 'lane-b', title: 'B', role: 'dev', mode: 'edit', ask: false, prompt: 'lane b T_PROG_WRITE' },
      ],
    }],
  };
  const rG = await runWorkflow(wfG, { task: 'wt-quota', cfg: cfgG, cwd: pG, ui: mkUi(), autoApprove: true });
  check('T5.1g worktree 并行组限额停止不被吞掉（stopReason=quota，未合并部分成果）',
    !rG.ok && rG.stopReason === 'quota' && !fs.existsSync(path.join(pG, 'prog.txt')),
    JSON.stringify({ ok: rG.ok, status: rG.status, stopReason: rG.stopReason }));
}

// ── 12y. 限额等待上限：重置时间超过 quotaMaxWaitMin 时不再干等，停止并记 stopReason=quota ──
{
  const proj = path.join(tmp, 'p-quota-cap'); fs.mkdirSync(proj);
  const qFlag = path.join(tmp, 'quota-cap.flag');
  const cfgQ = mkCfg();
  cfgQ.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', QUOTA_FLAG: qFlag, QUOTA_RESET_STR: '2099-01-01 00:00:00' };
  const wf = { name: 't-quota-cap', steps: [{ id: 's1', role: 'cl', ask: false, prompt: 'TRIGGER_QUOTA' }] };
  const t0 = Date.now();
  const rQ = await runWorkflow(wf, { task: 'quota-cap', cfg: cfgQ, cwd: proj, ui: mkUi(), autoApprove: true });
  const runQ = JSON.parse(fs.readFileSync(path.join(rQ.runDir, 'run.json'), 'utf8'));
  check('T5.2a 无人值守限额重置超过上限时立即停止并记 stopReason=quota',
    !rQ.ok && rQ.stopReason === 'quota' && runQ.stopReason === 'quota' && runQ.calls.length === 1
    && runQ.log.some((l) => l.quotaStop) && Date.now() - t0 < 20000,
    JSON.stringify({ ok: rQ.ok, stopReason: rQ.stopReason, calls: runQ.calls.length }));

  const proj2 = path.join(tmp, 'p-quota-cap2'); fs.mkdirSync(proj2);
  const cfgQ2 = mkCfg();
  cfgQ2.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', QUOTA_FLAG: path.join(tmp, 'quota-cap2.flag'), QUOTA_RESET_STR: '2099-01-01 00:00:00' };
  let askedQ = '';
  const uiQ2 = { ...mkUi(), async choose(q) { askedQ = q.question; return 's'; } };
  const rQ2 = await runWorkflow(wf, { task: 'quota-cap2', cfg: cfgQ2, cwd: proj2, ui: uiQ2 });
  check('T5.2b 有人值守询问后选择停止同样记 stopReason=quota',
    !rQ2.ok && rQ2.stopReason === 'quota' && askedQ.includes('超过等待上限 60 分钟'),
    JSON.stringify({ stopReason: rQ2.stopReason, askedQ: askedQ.slice(0, 60) }));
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

  // P1-3 CODEFACTS 适配外部仓库：只保存索引段、条目带仓库名、critic/fix 引用前先核实
  const findDeep = (steps, pred) => { for (const s of steps || []) { if (pred(s)) return s; const hit = findDeep(s.steps, pred); if (hit) return hit; } return null; };
  const fixTeamS = findDeep(teamWf.steps, (s) => [].concat(s.prompt || []).join('\n').includes('你是修复工程师'));
  const archP = archS.prompt.join('\n');
  const criticP = criticS.prompt.join('\n');
  check('P1-3 save-codefacts 只写索引段且 architect 要求 仓库名:相对路径 + 符号名',
    saveCf?.section === '## 代码事实索引' && archP.includes('## 代码事实索引') && archP.includes('仓库名:相对路径') && archP.includes('符号名') && archP.includes('不写绝对路径'),
    JSON.stringify({ section: saveCf?.section }));
  check('P1-3 critic 标签不再引用 CODEFACTS 作为审查结论，critic/fix 含先 Read 核实规则',
    !criticP.includes('首轮 Architect 审查（第 2 轮起参考 docs/orcha/CODEFACTS.md）') && criticP.includes('{{steps.architect.output}}')
      && criticP.includes('索引只是线索') && !!fixTeamS && fixTeamS.prompt.join('\n').includes('索引只是线索') && fixTeamS.prompt.join('\n').includes('按符号名定位'));

  // T3.5 校验：build 阶段 review-loop 的 fix 去掉 session 且传入 {{diff}} 和调用链要求
  const revLoop = teamWf.steps.find((s) => s.id === 'review-loop').steps;
  const teamFix = revLoop.find((s) => s.id === 'fix');
  const teamRev = revLoop.find((s) => s.id === 'review');
  check('T3.5 team build 阶段 fix 已去掉 session 且提示词含 {{diff}} 与调用链要求',
    !teamFix.session && teamFix.prompt.join('\n').includes('{{diff}}') && teamFix.prompt.join('\n').includes('调用链')
    && teamRev.prompt.join('\n').includes('{{diff}}'));
}

// ── 16b. P1-3 write.section 只保存指定标题段 ──
{
  const md = ['# 审查', '结论 A', '## 必须修改', '1. x', '## 代码事实索引', '- web:src/a.js getUser', '### 表', '- t_user', '## 其他', 'y'].join('\n');
  check('P1-3 extractSection 命中：取到下一个同级标题前，保留下级标题',
    extractSection(md, '## 代码事实索引') === ['## 代码事实索引', '- web:src/a.js getUser', '### 表', '- t_user'].join('\n'), extractSection(md, '## 代码事实索引'));
  check('P1-3 extractSection 未命中回退全文', extractSection(md, '## 不存在') === md);
  const mdEnd = '结论\n## 代码事实索引（共 2 条）\n- a\n```sh\n# 注释不是标题\n```\n- b';
  check('P1-3 extractSection 标题在末尾取到结尾、带后缀标题与代码块内 # 不截断', extractSection(mdEnd, '## 代码事实索引') === mdEnd.slice(mdEnd.indexOf('## 代码事实索引')), extractSection(mdEnd, '## 代码事实索引'));
  check('P1-3 extractSection 上级标题也会截断', extractSection('## 代码事实索引\n- a\n# 总结\nz', '## 代码事实索引') === '## 代码事实索引\n- a');

  const proj = path.join(tmp, 'p-section'); fs.mkdirSync(proj);
  const wfS = { name: 'p13', steps: [
    { id: 'arch', role: 'cl', ask: false, prompt: 'T_SECTION 审查' },
    { id: 'save', type: 'write', from: 'arch', to: 'docs/CF.md', section: '## 代码事实索引' },
    { id: 'save-all', type: 'write', from: 'arch', to: 'docs/ALL.md' },
  ] };
  const rS = await runWorkflow(wfS, { task: 'p13', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true });
  const cf = fs.readFileSync(path.join(proj, 'docs', 'CF.md'), 'utf8');
  const all = fs.readFileSync(path.join(proj, 'docs', 'ALL.md'), 'utf8');
  check('P1-3 write.section 端到端只写索引段，不带 section 时写全文',
    rS.ok && cf.startsWith('## 代码事实索引') && cf.includes('web:src/a.js') && !cf.includes('结论A') && !cf.includes('## 其他') && all.includes('结论A') && all.includes('## 其他'),
    JSON.stringify({ cf, all }));
}

// ── 16c. P2-4 修订步只注入审查的【必须修改】段（{{steps.<id>.blockers}}），全文落盘给路径 ──
{
  const critic = ['审核结论：共 2 条【必须修改】', '【必须修改】', '1. 【后端】接口缺字段 MUST_A', '【前端】页面缺校验 MUST_B', '【建议修改】', '1. 【前端】文案 SUGGEST_C', 'VERDICT: REVISE'].join('\n');
  check('P2-4 extractMustFix 行首标题起、跳过 【前端】/【后端】 标签行、止于【建议修改】',
    extractMustFix(critic) === ['【必须修改】', '1. 【后端】接口缺字段 MUST_A', '【前端】页面缺校验 MUST_B'].join('\n'), extractMustFix(critic));
  const arch = ['## 【必须修改】', '### 1. 表缺索引 MUST_X', '**【建议】**', '- 命名 SUG_Y', '## 代码事实索引', '- web:src/a.js f'].join('\n');
  check('P2-4 extractMustFix 支持 markdown/加粗标题，下级标题不截断', extractMustFix(arch) === ['## 【必须修改】', '### 1. 表缺索引 MUST_X'].join('\n'), extractMustFix(arch));
  const archNoSug = ['【必须修改】', '1. MUST_X', '## 代码事实索引', '- web:src/a.js f'].join('\n');
  check('P2-4 extractMustFix 无【建议】段时止于二级标题', extractMustFix(archNoSug) === '【必须修改】\n1. MUST_X', extractMustFix(archNoSug));
  const rev = ['【必须修复】', '- a.js 越权 MUST_R', '【建议】', '- 风格', '【无法验证的风险】', '- x', 'VERDICT: FAIL'].join('\r\n');
  check('P2-4 extractMustFix 支持【必须修复】与 CRLF', extractMustFix(rev) === '【必须修复】\n- a.js 越权 MUST_R', extractMustFix(rev));
  check('P2-4 extractMustFix 无必须修改段返回空串', extractMustFix('只有建议\n【建议修改】\n- a') === '' && extractMustFix('') === '');
  // 二审 HIGH：条目内的标签行不截断、多段必须修改全收集、标题下无内容回退、行内“复核”标题不当起点、加粗 VERDICT 截止
  const mfA = extractMustFix(['【必须修改】', '1. 【后端】缺字段 M1', '   【依据】a.js', '   【修改建议】加字段', '2. 【前端】缺校验 M2', '【建议修改】', '- s'].join('\n'));
  check('P2-4 二审 条目内【依据】/【修改建议】标签行不截断', mfA.includes('M2') && mfA.includes('【修改建议】加字段') && !mfA.includes('- s'), mfA);
  const mfB = extractMustFix(['【必须修改】', '【P0】【后端】资金错误 M3', '【建议修改】', '- s'].join('\n'));
  check('P2-4 二审 【P0】开头的条目不被当成段尾', mfB === '【必须修改】\n【P0】【后端】资金错误 M3', mfB);
  const mfC = extractMustFix(['### 【必须修改】【后端】', '- M4', '### 【建议修改】', '- s1', '### 【必须修改】【前端】', '- M5', 'VERDICT: REVISE'].join('\n'));
  const mfC2 = extractMustFix(['**【必须修改】（后端）**', '- M6', '**【必须修改】（前端）**', '- M7', '**VERDICT: REVISE**'].join('\n'));
  check('P2-4 二审 分段的多个必须修改段全部收集、加粗 VERDICT 截止',
    mfC.includes('M4') && mfC.includes('M5') && !mfC.includes('s1') && mfC2.includes('M6') && mfC2.includes('M7') && !mfC2.includes('VERDICT'), JSON.stringify({ mfC, mfC2 }));
  check('P2-4 二审 标题下没有内容时返回空串（回退全文）', extractMustFix(['## 【必须修改】', '## 1. M8', '## 【建议修改】'].join('\n')) === '');
  const mfE = extractMustFix(['## 【必须修改】复核（上一轮）', '- 旧项已关闭', '## 【必须修改】', '- M9', '## 【建议修改】', '- s'].join('\n'));
  check('P2-4 二审 “【必须修改】复核”类标题不当起点', mfE === '## 【必须修改】\n- M9', mfE);
  const mfF = extractMustFix(['**结论**：有 3 条【必须修改】', '## 一、【必须修改】', '### 1. M10', '## 二、【建议】（按价值排序）', '- s', '## 三、反方论证'].join('\n'));
  check('P2-4 真实格式 “## 一、【必须修改】” 中文序号标题', mfF === '## 一、【必须修改】\n### 1. M10', mfF);

  const proj = path.join(tmp, 'p-blockers'); fs.mkdirSync(proj);
  const wfB = { name: 'p24', steps: [
    { id: 'critic', role: 'cl', ask: false, prompt: 'T_CRITIC_FULL 审核' },
    { id: 'rev', role: 'cl', ask: false, prompt: '修订依据：\n{{steps.critic.blockers}}' },
    { id: 'plain', role: 'cl', ask: false, prompt: '普通输出' },
    { id: 'rev2', role: 'cl', ask: false, prompt: '回退依据：\n{{steps.plain.blockers}}' },
  ] };
  const rB = await runWorkflow(wfB, { task: 'p24', cfg: mkCfg(), cwd: proj, ui: { event() {} }, autoApprove: true });
  const runB = JSON.parse(fs.readFileSync(path.join(rB.runDir, 'run.json'), 'utf8'));
  const pRev = fs.readFileSync(runB.calls.find((c) => c.stepId === 'rev').promptFile, 'utf8');
  const pRev2 = fs.readFileSync(runB.calls.find((c) => c.stepId === 'rev2').promptFile, 'utf8');
  const refPath = (pRev.match(/见：(\S+\.md)/) || [])[1] || '';
  const fullText = refPath ? fs.readFileSync(path.resolve(proj, refPath), 'utf8') : '';
  check('P2-4 {{steps.<id>.blockers}} 只注入必须修改项并给出全文路径',
    rB.ok && pRev.includes('MUST_A') && pRev.includes('MUST_B') && !pRev.includes('SUGGEST_C') && !pRev.includes('VERDICT') && fullText.includes('SUGGEST_C') && fullText.includes('MUST_A'),
    JSON.stringify({ pRev: pRev.slice(0, 400), refPath }));
  check('P2-4 无必须修改段时回退注入全文', pRev2.includes('常规输出') && !pRev2.includes('见：'), pRev2.slice(0, 300));

  // 二审 MEDIUM：并行（多工具）审查逐个工具提取，不丢第二个工具的必须修改项
  const projP = path.join(tmp, 'p-blockers-par'); fs.mkdirSync(projP);
  const wfP = { name: 'p24p', steps: [
    { id: 'pcrit', type: 'parallel', tools: ['cl', 'cl2'], ask: false, prompt: 'T_CRITIC_FULL 并行审核' },
    { id: 'prev', role: 'cl', ask: false, prompt: '修订依据：\n{{steps.pcrit.blockers}}' },
  ] };
  const rP = await runWorkflow(wfP, { task: 'p24p', cfg: mkCfg(), cwd: projP, ui: { event() {} }, autoApprove: true });
  const runP = JSON.parse(fs.readFileSync(path.join(rP.runDir, 'run.json'), 'utf8'));
  const pPrev = fs.readFileSync(runP.calls.find((c) => c.stepId === 'prev').promptFile, 'utf8');
  check('P2-4 二审 并行审查两个工具的必须修改项都注入', rP.ok && pPrev.split('MUST_B').length === 3 && !pPrev.includes('SUGGEST_C'), pPrev.slice(0, 500));

  // 二审 MEDIUM：没有 env 的渲染（interactive 步骤）不能静默变空，回退为全文
  const projI = path.join(tmp, 'p-blockers-int'); fs.mkdirSync(projI);
  const cfgBI = mkCfg(); cfgBI.custom.cl.interactiveArgs = ['{{PROMPT}}'];
  const wfI = { name: 'p24i', steps: [
    { id: 'critic', role: 'cl', ask: false, prompt: 'T_CRITIC_FULL 审核' },
    { id: 'talk', type: 'interactive', role: 'cl', output: 'never-*.md', prompt: '对话依据：\n{{steps.critic.blockers}}' },
  ] };
  let rIi = null;
  try { rIi = await runWorkflow(wfI, { task: 'p24i', cfg: cfgBI, cwd: projI, ui: { event() {}, async interactive() { return 0; }, async choose() { return 'n'; }, async confirm() { return false; } }, autoApprove: false }); } catch { /* 交互步骤无产出时可能终止，只关心提示词 */ }
  const runsI = fs.readdirSync(path.join(projI, '.orcha', 'runs'));
  const talkPrompt = fs.readdirSync(path.join(projI, '.orcha', 'runs', runsI[0], 'prompts')).find((f) => f.startsWith('talk.'));
  const pTalk = talkPrompt ? fs.readFileSync(path.join(projI, '.orcha', 'runs', runsI[0], 'prompts', talkPrompt), 'utf8') : '';
  check('P2-4 二审 interactive 步骤的 blockers 不为空', pTalk.includes('MUST_A'), JSON.stringify({ ok: rIi?.ok, pTalk: pTalk.slice(0, 200) }));

  const teamWf = JSON.parse(fs.readFileSync(new URL('../workflows/team.json', import.meta.url), 'utf8'));
  const flat = []; const walk = (ss) => (ss || []).forEach((s) => { flat.push(s); walk(s.steps); }); walk(teamWf.steps);
  const pOf = (id) => [].concat(flat.find((s) => s.id === id)?.prompt || []).join('\n');
  check('P2-4 team 修订步与 fix 改用 blockers 注入',
    ['plan-revise', 'design-revise', 'api-revise'].every((id) => pOf(id).includes('{{steps.critic.blockers}}') && !pOf(id).includes('{{steps.critic.output}}'))
      && pOf('plan-revise').includes('{{steps.architect.blockers}}') && pOf('fix').includes('{{steps.review.blockers}}') && !pOf('fix').includes('{{steps.review.output}}'));
  check('P2-4 二审 design-revise 须读全文处理【前端】建议项、fix 的【建议】指向全文路径',
    pOf('design-revise').includes('带【前端】标签的【建议修改】') && pOf('fix').includes('【建议】见文末全文路径'));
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

// ── A. 续接会话回填只计本次调用之后的用量 ──
{
  const home = path.join(tmp, 'claude-home-a');
  const proj = path.join(tmp, 'p-a'); fs.mkdirSync(proj);
  const pdir = path.join(home, 'projects', encodeClaudeProjectDir(proj));
  fs.mkdirSync(pdir, { recursive: true });
  const since = Date.parse('2026-12-15T10:00:00Z');
  fs.writeFileSync(path.join(pdir, 'sa.jsonl'), [
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-15T09:00:00Z', message: { id: 'old1', usage: { input_tokens: 1000, output_tokens: 100 } } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-15T10:00:05Z', message: { id: 'new1', usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5 } } }),
    JSON.stringify({ type: 'assistant', message: { id: 'nots', usage: { input_tokens: 1, output_tokens: 1 } } }),
  ].join('\n'));
  fs.writeFileSync(path.join(pdir, 'sb.jsonl'),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-15T09:00:00Z', message: { id: 'old2', usage: { input_tokens: 1000, output_tokens: 100 } } }) + '\n');
  const ta = readClaudeSessionUsage(proj, 'sa', home, { sinceMs: since });
  check('A sinceMs 只计新批与无时间戳行', ta?.in === 11 && ta?.cacheRead === 20 && ta?.out === 6, JSON.stringify(ta));
  check('A sinceMs 全为旧批返回 null', readClaudeSessionUsage(proj, 'sb', home, { sinceMs: since }) === null);
  check('A 不传 sinceMs 行为不变', readClaudeSessionUsage(proj, 'sb', home)?.in === 1000);
}

// ── D. 改代码步骤追加基线保护规则，只读步骤不追加 ──
{
  const proj = path.join(tmp, 'p-d'); fs.mkdirSync(proj);
  const wf = {
    name: 'd-test',
    roles: { dev: 'cl' },
    steps: [
      { id: 'ed', title: '改', role: 'dev', mode: 'edit', ask: false, prompt: 'edit task' },
      { id: 'rd', title: '读', role: 'dev', ask: false, prompt: 'read task' },
    ],
  };
  const r = await runWorkflow(wf, { task: 'd', cfg: mkCfg(), cwd: proj, ui: { event() {} }, dryRun: true, autoApprove: true });
  const edP = fs.readFileSync(path.join(r.runDir, 'prompts', 'ed.cl.md'), 'utf8');
  const rdP = fs.readFileSync(path.join(r.runDir, 'prompts', 'rd.cl.md'), 'utf8');
  check('D edit 步提示词含基线保护', edP.includes('【基线保护】') && edP.includes('branch.mjs'));
  check('D read 步提示词不含基线保护', !rdP.includes('【基线保护】'));
}

// ── S2. 阶段2 引擎配套：预算口径/按步累计/强制交卷、技能确认门开关、定位守卫、续跑补位、可观测性、jiraHolds、quick.json ──
{
  const readRun = (r) => JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const logLen = () => (fs.existsSync(logFile) ? readLog().length : 0);
  const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const oneStep = (name, step) => ({ name, roles: { dev: 'cl' }, steps: [{ id: 'locate', title: '定位', role: 'dev', ask: false, ...step }] });

  // 1. scope=main：子代理请求不计入预算；默认口径同样的流会超限
  {
    const pMain = path.join(tmp, 'p-s2-scope-main'); fs.mkdirSync(pMain);
    const rM = await runWorkflow(oneStep('s2-scope-main', { prompt: 'S2_SUBAGENT_FLOOD', budget: { maxRequests: 4, scope: 'main' } }), { task: 's2', cfg: mkCfg(), cwd: pMain, ui: mkUi(), autoApprove: true });
    const runM = readRun(rM);
    const pAll = path.join(tmp, 'p-s2-scope-all'); fs.mkdirSync(pAll);
    const rA = await runWorkflow(oneStep('s2-scope-all', { prompt: 'S2_SUBAGENT_FLOOD', budget: { maxRequests: 4 } }), { task: 's2', cfg: mkCfg(), cwd: pAll, ui: mkUi(), autoApprove: true });
    const runA = readRun(rA);
    check('S2 scope=main 只计主会话请求：子代理多不触发预算',
      rM.ok && !runM.stopReason && runM.calls[0].mainRequests === 2 && runM.calls[0].requests === 8 && !runM.calls[0].budgetExceeded,
      JSON.stringify({ ok: rM.ok, stop: runM.stopReason, req: runM.calls[0].requests, main: runM.calls[0].mainRequests }));
    check('S2 默认 scope 同样的流计入子代理请求并触发 stopReason=budget',
      !rA.ok && rA.stopReason === 'budget' && runA.stopReason === 'budget' && runA.calls[0].budgetExceeded?.requests === 5 && runA.calls[0].budgetExceeded?.scope === 'all',
      JSON.stringify({ ok: rA.ok, stop: runA.stopReason, exc: runA.calls[0].budgetExceeded }));
  }

  // 2. 按步累计：瞬态失败前 3 次 + 续接 3 次，单次都不超 4，累计超限
  {
    const p = path.join(tmp, 'p-s2-accum'); fs.mkdirSync(p);
    const cfg = mkCfg(); cfg.transientBackoffMs = 10;
    const r = await runWorkflow(oneStep('s2-accum', { prompt: 'S2_ACCUM', budget: { maxRequests: 4 } }), { task: 's2', cfg, cwd: p, ui: mkUi(), autoApprove: true });
    const run = readRun(r);
    const cs = run.calls.filter((c) => c.stepId === 'locate');
    check('S2 预算按步累计：瞬态重试续接后累计超限 → stopReason=budget',
      !r.ok && r.stopReason === 'budget' && run.stopReason === 'budget' && cs.length === 2 && !cs[0].ok && cs[1].resumed && cs[1].sessionId === cs[0].sessionId
        && run.log.some((l) => l.transient) && cs[1].budgetExceeded?.requests === 5,
      JSON.stringify({ ok: r.ok, stop: run.stopReason, calls: cs.map((c) => ({ ok: c.ok, resumed: c.resumed, sid: c.sessionId, exc: c.budgetExceeded })) }));
  }

  // 3. wrapUp 成功：超限后续接同一会话交卷，交卷输出被采用
  {
    const p = path.join(tmp, 'p-s2-wrapup'); fs.mkdirSync(p);
    const before = logLen();
    const r = await runWorkflow(oneStep('s2-wrapup', { prompt: 'S2_WRAPUP', budget: { maxRequests: 3, scope: 'main', wrapUp: true } }), { task: 's2', cfg: mkCfg(), cwd: p, ui: mkUi(), autoApprove: true });
    const run = readRun(r);
    const lg = readLog().slice(before);
    const firstSid = run.calls[0]?.sessionId;
    check('S2 wrapUp 成功：续接同一会话发送「预算已用尽」且交卷输出被采用',
      r.ok && run.status === 'done' && run.stopReason !== 'budget' && lg.length === 2 && lg[0].resumeId === null && !!firstSid && lg[1].resumeId === firstSid
        && lg[1].prompt.includes('预算已用尽') && run.ctx?.steps?.locate?.output === 'S2 交卷结论：根因在 a.js:10'
        && run.calls[0].budgetExceeded?.requests === 4 && run.log.some((l) => l.budgetWrapUp === 'start') && run.log.some((l) => l.budgetWrapUp === 'done'),
      JSON.stringify({ ok: r.ok, status: run.status, stop: run.stopReason, firstSid, log: lg.map((x) => ({ r: x.resumeId, p: x.prompt.slice(0, 20) })), out: run.ctx?.steps?.locate?.output }));
  }

  // 4. wrapUp 失败：交卷续接失败不开新会话，status=failed、stopReason=budget
  {
    const p = path.join(tmp, 'p-s2-wrapup-fail'); fs.mkdirSync(p);
    const cfg = mkCfg(); cfg.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', S2_WRAPUP_FAIL: '1' };
    const before = logLen();
    const r = await runWorkflow(oneStep('s2-wrapup-fail', { prompt: 'S2_WRAPUP', budget: { maxRequests: 3, scope: 'main', wrapUp: true } }), { task: 's2', cfg, cwd: p, ui: mkUi(), autoApprove: true });
    const run = readRun(r);
    const lg = readLog().slice(before);
    check('S2 wrapUp 失败：不开新会话、status=failed、stopReason=budget',
      !r.ok && run.status === 'failed' && r.stopReason === 'budget' && run.stopReason === 'budget' && lg.length === 2 && lg[1].resumeId === run.calls[0].sessionId
        && !lg.slice(1).some((x) => x.resumeId === null) && !run.log.some((l) => l.decision === 'resume-fallback') && run.log.some((l) => l.budgetWrapUp === 'failed'),
      JSON.stringify({ ok: r.ok, status: run.status, stop: run.stopReason, log: lg.map((x) => x.resumeId) }));
  }

  // 5. skillGate:false 不重派；对照组仍重派
  {
    const pOff = path.join(tmp, 'p-s2-gate-off'); fs.mkdirSync(pOff);
    const rOff = await runWorkflow(oneStep('s2-gate-off', { prompt: 'TRIGGER_SKILL_GATE 定位', skillGate: false }), { task: 's2', cfg: mkCfg(), cwd: pOff, ui: mkUi(), autoApprove: true });
    const runOff = readRun(rOff);
    const pOn = path.join(tmp, 'p-s2-gate-on'); fs.mkdirSync(pOn);
    const rOn = await runWorkflow(oneStep('s2-gate-on', { prompt: 'TRIGGER_SKILL_GATE 定位' }), { task: 's2', cfg: mkCfg(), cwd: pOn, ui: mkUi(), autoApprove: true });
    const runOn = readRun(rOn);
    check('S2 skillGate:false 输出含确认门也只调用 1 次、不重派',
      rOff.ok && runOff.calls.length === 1 && !runOff.log.some((l) => l.skillGateChoice), JSON.stringify({ ok: rOff.ok, calls: runOff.calls.length }));
    check('S2 skillGate 未设置的对照组仍两段式重派', rOn.ok && runOn.calls.length === 2 && runOn.log.some((l) => l.skillGateChoice), JSON.stringify({ ok: rOn.ok, calls: runOn.calls.length }));
  }

  // 6. 定位守卫：还原到步骤开始快照（脏文件保留步骤前内容），.omc 保留，不写 index
  {
    const p = path.join(tmp, 'p-s2-guard'); fs.mkdirSync(p);
    sh(p, 'init', '-q');
    fs.writeFileSync(path.join(p, 'a.txt'), 'A head\n');
    fs.writeFileSync(path.join(p, 'b.txt'), 'B head\n');
    sh(p, 'add', '-A'); sh(p, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(p, 'a.txt'), 'A dirty before step\n');
    const r = await runWorkflow(oneStep('s2-guard', { mode: 'edit', docsOnly: true, guardNoCodeChange: true, prompt: 'S2_GUARD_WRITE 定位' }), { task: 's2', cfg: mkCfg(), cwd: p, ui: mkUi(), autoApprove: true });
    const run = readRun(r);
    // git restore 受 core.autocrlf 影响会把 LF 写成 CRLF，只比内容不比换行符
    const rd = (f) => (fs.existsSync(path.join(p, f)) ? fs.readFileSync(path.join(p, f), 'utf8').replace(/\r\n/g, '\n') : null);
    const out = run.ctx?.steps?.locate?.output || '';
    const guardLog = run.log.find((l) => l.guardRestored);
    const staged = sh(p, 'diff', '--cached', '--name-only');
    check('S2 守卫：临时文件删除、b 恢复提交内容、a 恢复步骤前脏内容、.omc 保留、index 未写入',
      r.ok && rd('OrchaTmp_x.test.js') === null && rd('b.txt') === 'B head\n' && rd('a.txt') === 'A dirty before step\n' && rd('.omc/x.md') === 'keep\n' && staged === '',
      JSON.stringify({ ok: r.ok, err: r.error, tmpFile: rd('OrchaTmp_x.test.js'), a: rd('a.txt'), b: rd('b.txt'), omc: rd('.omc/x.md'), staged }));
    check('S2 守卫：输出追加「【orcha 守卫】」且 log 记 guardRestored',
      out.includes('【orcha 守卫】') && Array.isArray(guardLog?.guardRestored) && guardLog.guardRestored.length === 3
        && guardLog.guardRestored.every((f) => !f.includes('.omc')),
      JSON.stringify({ tail: out.slice(-200), guardLog }));
  }

  // 7. 续跑补位：旧记录无 locate → 先补跑 locate 再跑 impl；起点前步骤齐全的记录续跑不补跑
  {
    const p = path.join(tmp, 'p-s2-backfill'); fs.mkdirSync(p);
    const cfg = mkCfg(); cfg.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', S2_FAIL_FLAG: path.join(tmp, 's2-bf-fail.flag') };
    const implStep = { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: 'S2_BF_IMPL S2_FAIL_ONCE 实现' };
    const locateStep = { id: 'locate', title: '定位', role: 'dev', ask: false, prompt: 'S2_BF_LOCATE 定位' };
    const oldWf = { name: 's2-bf', roles: { dev: 'cl' }, steps: [implStep] };
    const newWf = { name: 's2-bf', roles: { dev: 'cl' }, steps: [locateStep, implStep] };
    const r1 = await runWorkflow(oldWf, { task: 's2bf', cfg, cwd: p, ui: mkUi(), autoApprove: true });
    const before = logLen();
    const r2 = await runWorkflow(newWf, { task: 's2bf', cfg, cwd: p, ui: mkUi(), autoApprove: true, resume: { runId: path.basename(r1.runDir), adopt: false } });
    const run2 = readRun(r2);
    const lg = readLog().slice(before);
    const iLoc = lg.findIndex((x) => x.prompt.includes('S2_BF_LOCATE'));
    const iImpl = lg.findIndex((x) => x.prompt.includes('S2_BF_IMPL'));
    check('S2 续跑补位：旧记录缺 locate 时先补跑 locate 再从 impl 继续',
      !r1.ok && r2.ok && run2.status === 'done' && iLoc >= 0 && iImpl > iLoc && lg.length === 2
        && run2.log.some((l) => l.step === 'locate' && l.backfill === true) && !!run2.ctx?.steps?.locate,
      JSON.stringify({ first: r1.status, second: r2.status, order: lg.map((x) => x.prompt.slice(0, 14)) }));

    const p2 = path.join(tmp, 'p-s2-backfill-full'); fs.mkdirSync(p2);
    const cfg2 = mkCfg(); cfg2.custom.cl.env = { TEST_LOG: logFile, TEST_MODE: 'claude', S2_FAIL_FLAG: path.join(tmp, 's2-bf-fail2.flag') };
    const r3 = await runWorkflow(newWf, { task: 's2bf2', cfg: cfg2, cwd: p2, ui: mkUi(), autoApprove: true });
    const before2 = logLen();
    const r4 = await runWorkflow(newWf, { task: 's2bf2', cfg: cfg2, cwd: p2, ui: mkUi(), autoApprove: true, resume: { runId: path.basename(r3.runDir), adopt: false } });
    const run4 = readRun(r4);
    const lg2 = readLog().slice(before2);
    check('S2 续跑补位：起点前步骤已完成的记录续跑不补跑任何步骤',
      !r3.ok && r4.ok && lg2.length === 1 && lg2[0].prompt.includes('S2_BF_IMPL') && !run4.log.some((l) => l.backfill),
      JSON.stringify({ first: r3.status, second: r4.status, order: lg2.map((x) => x.prompt.slice(0, 14)) }));
  }

  // 8. 可观测性：requests / mainRequests / peakContext / toolOutputs 写入 call
  {
    const p = path.join(tmp, 'p-s2-obs'); fs.mkdirSync(p);
    const r = await runWorkflow(oneStep('s2-obs', { prompt: 'S2_OBS' }), { task: 's2', cfg: mkCfg(), cwd: p, ui: mkUi(), autoApprove: true });
    const c = readRun(r).calls[0] || {};
    const to = c.toolOutputs || {};
    check('S2 可观测性：call 含 requests/mainRequests/peakContext/toolOutputs',
      r.ok && c.requests === 3 && c.mainRequests === 2 && c.peakContext === 2200
        && to.main?.count === 1 && to.main?.big === 1 && to.main?.maxChars === 9000 && to.main?.totalChars === 9000
        && to.sub?.count === 1 && to.sub?.big === 0 && to.sub?.maxChars === 100,
      JSON.stringify({ ok: r.ok, requests: c.requests, mainRequests: c.mainRequests, peakContext: c.peakContext, toolOutputs: to }));
  }

  // 9. jiraHolds 跨轮累积：第 1 轮审核标需拍板，第 2 轮只给 PASS，holds 仍保留
  {
    const p = path.join(tmp, 'p-s2-holds'); fs.mkdirSync(p);
    const wf = {
      name: 's2-holds', roles: { dev: 'cl' },
      steps: [
        { id: 'impl', title: '实现', role: 'dev', reviewedBy: 'review', ask: false, prompt: 'S2 impl' },
        {
          id: 'loop', title: '审核循环', type: 'loop', max: 2, until: "has('review', 'VERDICT: PASS')",
          steps: [
            { id: 'fix', title: '修复', role: 'dev', when: "has('review', 'VERDICT: FAIL')", ask: false, prompt: 'S2 fix' },
            { id: 'review', title: '审核', role: 'dev', ask: false, prompt: 'S2_HOLD_REVIEW I{{iter}}' },
          ],
        },
      ],
    };
    const r = await runWorkflow(wf, { task: 's2', cfg: mkCfg(), cwd: p, ui: mkUi(), autoApprove: true });
    const run = readRun(r);
    const holds = run.ctx?.jiraHolds || [];
    const revCalls = run.calls.filter((c) => c.stepId === 'review').length;
    check('S2 jiraHolds 跨轮累积：第 2 轮 PASS 后 ABC-1 仍为 flagged',
      r.ok && revCalls === 2 && holds.length === 1 && holds[0].key === 'ABC-1' && holds[0].state === 'flagged' && holds[0].why === '规格冲突',
      JSON.stringify({ ok: r.ok, status: run.status, revCalls, holds }));
  }

  // 10. quick.json 阶段2 字段
  {
    const q = JSON.parse(fs.readFileSync(new URL('../workflows/quick.json', import.meta.url), 'utf8'));
    const loc = q.steps.find((s) => s.id === 'locate');
    const impl = q.steps.find((s) => s.id === 'impl');
    const ls = q.steps.find((s) => s.id === 'loop').steps;
    const fix = ls.find((s) => s.id === 'fix');
    const fixOpus = ls.find((s) => s.id === 'fix-opus');
    const revP = [].concat(ls.find((s) => s.id === 'review')?.prompt || []).join('\n');
    check('S2 quick locate：opus、docsOnly、skillGate=false、guardNoCodeChange、budget={120,main,wrapUp}',
      loc?.model === 'opus' && loc.docsOnly === true && loc.skillGate === false && loc.guardNoCodeChange === true
        && JSON.stringify(loc.budget) === JSON.stringify({ maxRequests: 120, scope: 'main', wrapUp: true }),
      JSON.stringify(loc && { model: loc.model, docsOnly: loc.docsOnly, skillGate: loc.skillGate, guard: loc.guardNoCodeChange, budget: loc.budget }));
    check('S2 quick impl=sonnet、fix=sonnet(iter===2)、fix-opus=opus(iter>=3)',
      impl?.model === 'sonnet' && fix?.model === 'sonnet' && String(fix?.when).includes('iter === 2') && fixOpus?.model === 'opus' && String(fixOpus?.when).includes('iter >= 3'),
      JSON.stringify({ impl: impl?.model, fix: [fix?.model, fix?.when], fixOpus: [fixOpus?.model, fixOpus?.when] }));
    check('S2 quick review 提示词含定位结论、【需拍板】与「双方均无法复现」',
      revP.includes('{{steps.locate.output}}') && revP.includes('【需拍板】') && revP.includes('双方均无法复现'));
  }

  // ── R. 审核反驳闭环 + handoff 跳过定位与模型覆盖测试 ──
  // R1. extractMustFix 截断新分段【需拍板】【已撤回/接受未采纳】
  {
    const sample = [
      '【必须修复】',
      '1. 真实 P0 问题',
      '【需拍板】',
      '1. 业务口径分歧_SHOULD_NOT_IN_BLOCKERS',
      '【已撤回/接受未采纳】',
      '1. 已撤回误报_SHOULD_NOT_IN_BLOCKERS',
      '【建议】',
      '1. 风格建议',
      'VERDICT: FAIL',
    ].join('\n');
    const must = extractMustFix(sample);
    check('R1 extractMustFix 遇【需拍板】和【已撤回/接受未采纳】正确截断',
      must.includes('真实 P0 问题') && !must.includes('SHOULD_NOT_IN_BLOCKERS'), must);
  }

  // R2. hasExplicitRebuttal 过滤表头与否定词，命中真实未采纳
  {
    check('R2 hasExplicitRebuttal 忽略表头与否定词',
      !hasExplicitRebuttal('| 意见 | 处理（已改 / 未采纳 / 转需拍板） | 位置 |\n|---|---|---|\n| 1 | 已改 | a.js |')
      && !hasExplicitRebuttal('本轮全部已修复，无未采纳项，没有不认同的意见。'));
    check('R2 hasExplicitRebuttal 命中真实未采纳/不认同/转需拍板',
      hasExplicitRebuttal('- 问题1：未采纳（见 src/a.js:10）')
      && hasExplicitRebuttal('| 问题2 | 转需拍板 | 需产品确认 |')
      && hasExplicitRebuttal('结论：不认同，原因如下'));
  }

  // R3. checkLoopNoProgress：零改动 + 有效反驳放行 1 次复审（撤回 PASS）；若仍 FAIL 第 2 次零改动照常早停
  {
    const mkGitProj = (name) => {
      const p = path.join(tmp, name); fs.mkdirSync(p, { recursive: true });
      sh(p, 'init'); sh(p, 'config', 'user.email', 't@t.local'); sh(p, 'config', 'user.name', 't');
      fs.writeFileSync(path.join(p, 'prog.txt'), 'init\n'); sh(p, 'add', '.'); sh(p, 'commit', '-m', 'init');
      return p;
    };
    const pPass = mkGitProj('p-r3-rebut-pass');
    const wfPass = {
      name: 'r3-pass', roles: { dev: 'cl', reviewer: 'cx' },
      steps: [
        { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: 'T_PROG_WRITE' },
        {
          id: 'loop', title: '审核/修复', type: 'loop', max: 3, until: "has('review', 'VERDICT: PASS')",
          steps: [
            { id: 'fix', title: '修复', role: 'dev', mode: 'edit', ask: false, when: "has('review', 'VERDICT: FAIL') && iter === 2", prompt: 'R3_FIX_REBUT_1' },
            { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'R3_REV_PASS_ON_REBUT {{diff}}\n{{steps.fix.output}}' },
          ],
        },
      ],
    };
    const rPass = await runWorkflow(wfPass, { task: 'r3', cfg: mkCfg(), cwd: pPass, ui: mkUi(), autoApprove: true });
    const runPass = readRun(rPass);
    const revCallsPass = runPass.calls.filter((c) => c.stepId === 'review').length;
    check('R3 零改动但有有效未采纳反驳 → 放行 1 次复审并撤回 PASS',
      rPass.ok && runPass.status === 'done' && revCallsPass === 2 && runPass.log.some((l) => l.rebuttalBypass),
      JSON.stringify({ ok: rPass.ok, status: runPass.status, revCallsPass }));

    const pStop = mkGitProj('p-r3-rebut-stop');
    const wfStop = {
      name: 'r3-stop', roles: { dev: 'cl', reviewer: 'cx' },
      steps: [
        { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: 'T_PROG_WRITE' },
        {
          id: 'loop', title: '审核/修复', type: 'loop', max: 4, until: "has('review', 'VERDICT: PASS')",
          steps: [
            { id: 'fix', title: '修复', role: 'dev', mode: 'edit', ask: false, when: "has('review', 'VERDICT: FAIL') && iter === 2", prompt: 'R3_FIX_REBUT_1' },
            { id: 'fix-opus', title: '修复Opus', role: 'dev', mode: 'edit', ask: false, when: "has('review', 'VERDICT: FAIL') && iter >= 3", prompt: 'R3_FIX_REBUT_2' },
            { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'R3_REV_ALWAYS_FAIL {{diff}}\n{{steps.fix.output}}\n{{steps.fix-opus.output}}' },
          ],
        },
      ],
    };
    const rStop = await runWorkflow(wfStop, { task: 'r3-stop', cfg: mkCfg(), cwd: pStop, ui: mkUi(), autoApprove: true });
    const runStop = readRun(rStop);
    const revCallsStop = runStop.calls.filter((c) => c.stepId === 'review').length;
    check('R3 反驳复审后仍 FAIL 且第 3 轮仍零改动 → 触发无进展早停（不再第 3 次复审）',
      revCallsStop === 2 && runStop.log.some((l) => l.rebuttalBypass) && runStop.log.some((l) => l.noProgress),
      JSON.stringify({ revCallsStop, bypass: runStop.log.filter((l) => l.rebuttalBypass).length, noProg: runStop.log.filter((l) => l.noProgress).length }));
  }

  // R4. handoff 跳过 locate + 继承纯净 locate + {{handoff}} 渲染 + modelOverrides 对齐 expectModel
  {
    const p = path.join(tmp, 'p-r4-handoff'); fs.mkdirSync(p, { recursive: true });
    const before = logLen();
    const wf = {
      name: 'r4-handoff', roles: { dev: 'cl', reviewer: 'cx' },
      steps: [
        { id: 'locate', title: '定位', role: 'dev', when: '!handoff || !handoff.skipLocate', ask: false, prompt: 'SHOULD_NOT_RUN_LOCATE' },
        { id: 'impl', title: '实现', role: 'dev', model: 'sonnet', expectModel: 'sonnet', ask: false, prompt: 'R4_IMPL_CHECK\n{{handoff}}\n## LOCATE\n{{steps.locate.output}}' },
        { id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'R4_REV_PASS\n{{handoff}}' },
      ],
    };
    const cfgR4 = mkCfg();
    cfgR4.custom.cl.args = [fakeCli, '{{MODEL}}', '{{RESUME}}'];
    cfgR4.custom.cl.modelArgs = ['--model', '{{MODEL}}'];
    const r = await runWorkflow(wf, {
      task: 'WUYE-73549 修改楼层出租率',
      cfg: cfgR4, cwd: p, ui: mkUi(), autoApprove: true,
      handoff: {
        parentRunId: '2026-12-16T15-30-14',
        key: 'WUYE-73549',
        question: '楼层出租率是否封顶？',
        decision: '参考顶部汇总出租率统计，不要单间面积封顶',
        features: ['租控图页面楼层出租率统计'],
        codeFiles: [{ file: 'src/FloorStats.cs', lines: '120-165', source: 'locate' }],
        commits: [{ repo: 'backend', branch: 'test/V20261217', commit: '12345678abcd', pushed: true, files: ['src/FloorStats.cs'] }],
        skipLocate: true,
        implModel: 'opus',
        prevLocate: '原始纯净定位结论_UNIQUE_LOC',
        targetKeys: ['WUYE-73549'],
      },
    });
    const run = readRun(r);
    const lg = readLog().slice(before);
    const implLog = lg.find((x) => x.prompt.includes('R4_IMPL_CHECK'));
    const revLog = lg.find((x) => x.prompt.includes('R4_REV_PASS'));
    check('R4 handoff 跳过 locate、注入纯净定位与拍板上下文且无 [object Object]',
      r.ok && !run.calls.some((c) => c.stepId === 'locate')
      && run.log.some((l) => l.step === 'locate' && l.skipped)
      && implLog?.prompt.includes('原始纯净定位结论_UNIQUE_LOC')
      && implLog?.prompt.includes('参考顶部汇总出租率统计')
      && !implLog?.prompt.includes('[object Object]')
      && revLog?.prompt.includes('参考顶部汇总出租率统计')
      && run.ctx?.steps?.locate?.output === '原始纯净定位结论_UNIQUE_LOC',
      JSON.stringify({ ok: r.ok, calls: run.calls.map((c) => c.stepId), parent: run.parentRunId }));
    check('R4 modelOverrides 覆盖 impl 为 opus 且对齐 expectModel 不触发 provider-drift',
      r.ok && run.status === 'done' && !run.stopReason
      && implLog?.args.includes('--model') && implLog?.args.includes('opus')
      && run.modelOverrides?.impl === 'opus'
      && run.handoff && !('prevLocate' in run.handoff) && fs.existsSync(run.handoff.handoffFile)
      && !!run.decisionContext?.canSkipLocate,
      JSON.stringify({ status: run.status, stop: run.stopReason, args: implLog?.args, overrides: run.modelOverrides }));
  }

  // R5. quick.json 与 team.json 反驳闭环与 handoff 静态校验
  {
    const q = JSON.parse(fs.readFileSync(new URL('../workflows/quick.json', import.meta.url), 'utf8'));
    const loc = q.steps.find((s) => s.id === 'locate');
    const implP = q.steps.find((s) => s.id === 'impl').prompt.join('\n');
    const ls = q.steps.find((s) => s.id === 'loop').steps;
    const fixP = ls.find((s) => s.id === 'fix').prompt.join('\n');
    const fixOpusP = ls.find((s) => s.id === 'fix-opus').prompt.join('\n');
    const revP = ls.find((s) => s.id === 'review').prompt.join('\n');
    check('R5 quick.json 已接线 handoff 与反驳核查闭环',
      String(loc.when).includes('handoff.skipLocate')
      && implP.includes('{{handoff}}') && fixP.includes('{{handoff}}') && fixOpusP.includes('{{handoff}}') && revP.includes('{{handoff}}')
      && revP.includes('{{steps.fix.output}}') && revP.includes('{{steps.fix-opus.output}}') && revP.includes('已撤回/接受未采纳'));

    check('R5 quick.json 按「选定方案」执行，不写死方案代号；精简启动仅实现/修复保留 Playwright',
      loc.expect.includes.includes('选定方案') && [implP, fixP, fixOpusP, revP].every((p) => p.includes('选定方案') && !/方案 ?[AB]\b/.test(p))
      && q.lean === true && loc.lean === undefined
      && [q.steps.find((s) => s.id === 'impl'), ...ls.filter((s) => s.id.startsWith('fix'))].every((s) => JSON.stringify(s.lean) === '{"plugins":["playwright"]}'));

    check('R5 quick.json 改代码步骤关闭确认门检测；人工意见优先；没有选定方案或方案不可行的单有出口',
      [loc, q.steps.find((s) => s.id === 'impl'), ...ls.filter((s) => s.id.startsWith('fix'))].every((s) => s.skillGate === false)
      && [loc.prompt.join('\n'), implP, fixP, fixOpusP, revP].every((p) => p.includes('人工拍板重跑说明') && p.includes('增量修改意见') && p.includes('人工确认结论'))
      && [fixP, fixOpusP].every((p) => /人工意见做不成的.*转需拍板.*不一致时按人工意见执行/.test(p)) && /没有选定方案的单.*一律不判 FAIL/.test(revP) && /没有实施的单.*不判 FAIL/.test(revP) && revP.includes('判了 P0/P1 的单不得写「未修复」')
      && [implP, fixP, fixOpusP].every((p) => p.includes('照抄定位结论里该单的状态行')) && implP.includes('需拍板：拍板意见不可行'));

    const t = JSON.parse(fs.readFileSync(new URL('../workflows/team.json', import.meta.url), 'utf8'));
    const criticP = t.steps.find((s) => s.id === 'consensus').steps.find((s) => s.id === 'critic').prompt.join('\n');
    const tRevP = t.steps.find((s) => s.id === 'review-loop').steps.find((s) => s.id === 'review').prompt.join('\n');
    check('R5 team.json critic 与 review-loop.review 已接入修订/修复方回应与防复读规则',
      criticP.includes('{{steps.plan-revise.output}}') && criticP.includes('{{steps.design-revise.output}}') && criticP.includes('{{steps.api-revise.output}}')
      && tRevP.includes('{{steps.fix.output}}') && tRevP.includes('{{steps.review.output}}') && tRevP.includes('已撤回/接受未采纳'));
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exitCode = fails ? 1 : 0;
