// 统计：读取 ~/.orcha/stats.jsonl 并按工具/角色/步骤/批次汇总（CLI 和桌面版共用）
// - 同一调用按 callId 去重，避免中断恢复重复计账
// - total = in + cacheRead + out；rawUsage 单独保留未缓存输入、缓存创建、缓存读取与输出（绝不重复相加缓存创建）
// - 未知费用保留为 null（显示"未记录"），绝不冒充 0；区分提供方返回费用与估算费用
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './config.js';

export function fmtTokens(n) {
  if (!n || n <= 0) return '-';
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`;
  if (n >= 1000000) return `${Math.round(n / 10000).toLocaleString('en-US')}万`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return n.toLocaleString('en-US');
}

export function fmtCost(cost, unknownCount = 0) {
  if (cost == null) return '未记录';
  const s = `$${Number(cost).toFixed(4)}`;
  return unknownCount > 0 ? `${s}（另有 ${unknownCount} 次未记录）` : s;
}

/** 读取并按 callId 去重 stats.jsonl 记录（同 callId 保留最后一条更完整的记录） */
export function loadStatRecords({ days = null, batchId = null } = {}) {
  const f = path.join(HOME_DIR, 'stats.jsonl');
  if (!fs.existsSync(f)) return [];
  const since = days != null ? Date.now() - days * 86400000 : 0;
  const raw = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && (!since || Date.parse(r.at) >= since) && (!batchId || r.batchId === batchId));

  const byCallId = new Map();
  const out = [];
  for (const r of raw) {
    if (r.callId) {
      const idx = byCallId.get(r.callId);
      if (idx != null) { out[idx] = r; continue; }
      byCallId.set(r.callId, out.length);
    }
    out.push(r);
  }
  return out;
}

/** 单条记录中 tool_result 超 8KB 的次数（main.big + sub.big），缺字段按 0 */
function countBigToolOutputs(r) {
  return (r.toolOutputs?.main?.big || 0) + (r.toolOutputs?.sub?.big || 0);
}

function accumulateBucket(target, r) {
  target.n++;
  target.ok += r.ok ? 1 : 0;
  target.failed += r.ok ? 0 : 1;
  target.ms += r.ms || 0;
  target.timeout += r.timedOut ? 1 : 0;
  target.asks += r.round > 0 ? 1 : 0;
  target.resumed += r.resumed ? 1 : 0;
  if (r.partial) target.partialCount++;
  target.tokensIn += r.tokensIn || 0;
  target.tokensCacheRead += r.tokensCacheRead || 0;
  target.tokensOut += r.tokensOut || 0;
  target.tokensTotal += r.tokensTotal || 0;
  if (r.rawUsage) {
    target.rawUsage.inputUncached += r.rawUsage.inputUncached || 0;
    target.rawUsage.cacheCreation += r.rawUsage.cacheCreation || 0;
    target.rawUsage.cacheRead += r.rawUsage.cacheRead || 0;
    target.rawUsage.output += r.rawUsage.output || 0;
  }
  // 可观测性：主会话单条请求上下文峰值取最大值；tool_result 超 8KB 次数（主 + 子代理）累加；旧记录缺字段按 0
  if ((r.peakContext || 0) > target.peakContextMax) target.peakContextMax = r.peakContext;
  target.toolOutputsBig += countBigToolOutputs(r);
  if (typeof r.costUsd === 'number') {
    if (r.costSource === 'estimated') {
      target.estimatedCost = (target.estimatedCost ?? 0) + r.costUsd;
    } else {
      target.providerCost = (target.providerCost ?? 0) + r.costUsd;
    }
    target.cost = (target.cost ?? 0) + r.costUsd;
    target.costKnownCount++;
  } else {
    target.costUnknownCount++;
  }
}

function newBucket(name) {
  return {
    name, n: 0, ok: 0, failed: 0, ms: 0,
    cost: null, providerCost: null, estimatedCost: null, costKnownCount: 0, costUnknownCount: 0,
    timeout: 0, asks: 0, resumed: 0, partialCount: 0,
    tokensIn: 0, tokensCacheRead: 0, tokensOut: 0, tokensTotal: 0,
    rawUsage: { inputUncached: 0, cacheCreation: 0, cacheRead: 0, output: 0 },
    peakContextMax: 0, toolOutputsBig: 0,
  };
}

export function computeStats(days = 30) {
  const recs = loadStatRecords({ days });
  const emptyTok = { in: 0, cacheRead: 0, out: 0, total: 0 };
  if (!recs.length) return { total: 0, days, tokens: emptyTok, peakContextMax: 0, toolOutputsBig: 0, byTool: [], byRole: [], byStep: [] };
  const tokens = { ...emptyTok };
  const rawUsage = { inputUncached: 0, cacheCreation: 0, cacheRead: 0, output: 0 };
  let peakContextMax = 0;
  let toolOutputsBig = 0;
  for (const r of recs) {
    if ((r.peakContext || 0) > peakContextMax) peakContextMax = r.peakContext;
    toolOutputsBig += countBigToolOutputs(r);
    tokens.in += r.tokensIn || 0;
    tokens.cacheRead += r.tokensCacheRead || 0;
    tokens.out += r.tokensOut || 0;
    tokens.total += r.tokensTotal || 0;
    if (r.rawUsage) {
      rawUsage.inputUncached += r.rawUsage.inputUncached || 0;
      rawUsage.cacheCreation += r.rawUsage.cacheCreation || 0;
      rawUsage.cacheRead += r.rawUsage.cacheRead || 0;
      rawUsage.output += r.rawUsage.output || 0;
    }
  }
  const agg = (keyFn) => {
    const m = new Map();
    for (const r of recs) {
      const k = keyFn(r);
      const a = m.get(k) || newBucket(k);
      accumulateBucket(a, r);
      m.set(k, a);
    }
    return [...m.values()].map((a) => ({ ...a, okRate: a.ok / a.n, avgMs: a.ms / a.n })).sort((x, y) => y.n - x.n);
  };
  return {
    total: recs.length,
    days,
    tokens,
    rawUsage,
    peakContextMax,
    toolOutputsBig,
    byTool: agg((r) => `${r.tool} (${r.kind === 'interactive' ? '交互' : '后台'})`),
    byRole: agg((r) => `${r.role || '-'} → ${r.tool}`),
    byStep: agg((r) => `${r.workflow}/${r.step}`),
  };
}

/** 汇总单个批次的全部阶段用量（规划、各组、子代理、审核、修复、集成、回写起草及失败尝试，按 callId 去重） */
export function computeBatchStats(batchId, { extraRefs = [] } = {}) {
  const diskRecs = loadStatRecords({ batchId });
  const merged = [];
  const byCallId = new Map();
  for (const r of [...diskRecs, ...(extraRefs || [])]) {
    if (!r) continue;
    if (r.callId) {
      const idx = byCallId.get(r.callId);
      if (idx != null) { merged[idx] = r; continue; }
      byCallId.set(r.callId, merged.length);
    }
    merged.push(r);
  }
  const total = newBucket(batchId);
  const groupAgg = (keyFn) => {
    const m = new Map();
    for (const r of merged) {
      const k = keyFn(r);
      const a = m.get(k) || newBucket(k);
      accumulateBucket(a, r);
      m.set(k, a);
    }
    return [...m.values()];
  };
  for (const r of merged) accumulateBucket(total, r);

  return {
    batchId,
    calls: merged.length,
    ok: total.ok,
    failed: total.failed,
    partialCount: total.partialCount,
    tokens: { in: total.tokensIn, cacheRead: total.tokensCacheRead, out: total.tokensOut, total: total.tokensTotal },
    rawUsage: total.rawUsage,
    cost: total.cost,
    providerCost: total.providerCost,
    estimatedCost: total.estimatedCost,
    costKnownCount: total.costKnownCount,
    costUnknownCount: total.costUnknownCount,
    byStage: groupAgg((r) => r.stage || r.step || 'unknown'),
    byGroup: groupAgg((r) => r.groupId || '_planning'),
    byTool: groupAgg((r) => r.tool || 'rest'),
    byModel: groupAgg((r) => r.actualModel || r.model || r.tool || 'none'),
  };
}
