// 历史运行流回放验证脚本（计划第 4 节）：
// 读取 .omc/research/token-usage-v2/per-call.json 与三条真实运行的 *.stream.jsonl，
// 用当前 src/stream.js 的 handler 逐条回放，核对 ok（瞬态重连不误判）与 tokens（与代理日志一致）。
import fs from 'node:fs';
import path from 'node:path';
import { createStreamHandler } from '../src/stream.js';

const PER_CALL = path.resolve('.omc/research/token-usage-v2/per-call.json');
if (!fs.existsSync(PER_CALL)) {
  console.log('SKIP replay: 未找到 .omc/research/token-usage-v2/per-call.json');
  process.exit(0);
}

const STREAM_TYPE = { claude: 'claude-json', codex: 'codex-json', agy: 'agy-json' };
const calls = JSON.parse(fs.readFileSync(PER_CALL, 'utf8'));
const dummyUi = { event() {} };

let checked = 0;
let fails = 0;
const sessCum = new Map(); // key = `${run}|${tool}|${sid}` -> { cumTokens, cumCost }

for (const c of calls) {
  if (!c.sf || !fs.existsSync(c.sf)) continue;
  const stype = STREAM_TYPE[c.tool];
  if (!stype) continue;
  const sessKey = c.sid ? `${c.run}|${c.tool}|${c.sid}` : null;
  const prev = c.resumed && sessKey ? sessCum.get(sessKey) : null;
  const state = {};
  const handler = createStreamHandler(stype, dummyUi, c.tool, c.step, state, prev?.cumTokens || null, prev?.cumCost ?? null);
  const lines = fs.readFileSync(c.sf, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && Object.prototype.hasOwnProperty.call(ev, 'orcha_stderr')) {
        handler('stderr', ev.orcha_stderr);
        continue;
      }
    } catch { /* 非 JSON 行按 stdout 处理 */ }
    handler('stdout', line);
  }
  if (sessKey && (state.cumTokens || state.cumCost != null)) {
    sessCum.set(sessKey, { cumTokens: state.cumTokens || prev?.cumTokens || null, cumCost: state.cumCost ?? prev?.cumCost ?? null });
  }

  checked++;
  const tag = `${c.run} #${c.idx} ${c.step} (${c.tool}${c.resumed ? ' resumed' : ''})`;
  // 1. 瞬态重连用例：R1 #25 和 R3 #2 应判成功（!isError 且有 result）
  if ((c.run === 'R1' && c.idx === 25) || (c.run === 'R3' && c.idx === 2)) {
    const ok = !state.isError && Boolean((state.result || '').trim());
    if (!ok) {
      console.log(`FAIL ${tag} 重连后应成功 :: isError=${state.isError} err=${state.errorText}`);
      fails++;
    } else {
      console.log(`PASS ${tag} 重连后判成功`);
    }
  }
  // 2. Token 核对：与代理日志真实值比对（R1 #11 为真实 429 报错但也产生 result usage）
  const got = state.tokens?.total ?? 0;
  const want = c.total ?? 0;
  if (want > 0) {
    const ratio = got / want;
    const ok = Math.abs(got - want) <= Math.max(50, want * 0.01);
    if (!ok) {
      console.log(`FAIL ${tag} tokens :: got=${got} want=${want} ratio=${ratio.toFixed(3)}`);
      fails++;
    }
  }
}

console.log(`\n回放完成：检查 ${checked} 条流，${fails ? `${fails} 项失败` : '全部与代理日志一致'}`);
process.exitCode = fails ? 1 : 0;
