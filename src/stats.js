// 统计：读取 ~/.aiflow/stats.jsonl 并按工具/角色/步骤汇总（CLI 和桌面版共用）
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

export function computeStats(days = 30) {
  const f = path.join(HOME_DIR, 'stats.jsonl');
  const emptyTok = { in: 0, cacheRead: 0, out: 0, total: 0 };
  if (!fs.existsSync(f)) return { total: 0, days, tokens: emptyTok, byTool: [], byRole: [], byStep: [] };
  const since = Date.now() - days * 86400000;
  const recs = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && Date.parse(r.at) >= since);
  const tokens = { ...emptyTok };
  for (const r of recs) {
    tokens.in += r.tokensIn || 0;
    tokens.cacheRead += r.tokensCacheRead || 0;
    tokens.out += r.tokensOut || 0;
    tokens.total += r.tokensTotal || 0;
  }
  const agg = (keyFn) => {
    const m = new Map();
    for (const r of recs) {
      const k = keyFn(r);
      const a = m.get(k) || { name: k, n: 0, ok: 0, ms: 0, cost: 0, timeout: 0, asks: 0, resumed: 0, tokensIn: 0, tokensCacheRead: 0, tokensOut: 0, tokensTotal: 0 };
      a.n++; a.ok += r.ok ? 1 : 0; a.ms += r.ms || 0; a.cost += r.costUsd || 0;
      a.timeout += r.timedOut ? 1 : 0; a.asks += r.round > 0 ? 1 : 0; a.resumed += r.resumed ? 1 : 0;
      a.tokensIn += r.tokensIn || 0; a.tokensCacheRead += r.tokensCacheRead || 0;
      a.tokensOut += r.tokensOut || 0; a.tokensTotal += r.tokensTotal || 0;
      m.set(k, a);
    }
    return [...m.values()].map((a) => ({ ...a, okRate: a.ok / a.n, avgMs: a.ms / a.n })).sort((x, y) => y.n - x.n);
  };
  return {
    total: recs.length,
    days,
    tokens,
    byTool: agg((r) => `${r.tool} (${r.kind === 'interactive' ? '交互' : '后台'})`),
    byRole: agg((r) => `${r.role || '-'} → ${r.tool}`),
    byStep: agg((r) => `${r.workflow}/${r.step}`),
  };
}
