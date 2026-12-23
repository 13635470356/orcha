// 交付类拍板意见的直接执行：意见只要求把已有提交合并到某分支、推送、回写 Jira 时，由程序完成，不调用模型改代码。
// 流程：加仓库锁 → 检查并切换目标分支 → 逐个 cherry-pick 已有提交 → 推送 → 按单回写。目标分支不能确定或有冲突时报错并复原；
// 推送或回写失败时已搬过来的提交保留，由调用方保持「待拍板」，可以原样重试。意见只要求回写时不动代码仓库。
import fs from 'node:fs';
import path from 'node:path';
import * as G from './git.js';
import * as J from './jira.js';
import { acquireRepoLocks, pidAlive } from './repo-lock.js';
import { prepareTaskBranches } from './branch-preflight.js';
import { batchDirOf, loadBatchManifest, saveBatchManifest } from './batch-state.js';
import { getProtectedBranches, pushBatchRepos, publishBatchJira } from './postrun.js';
import { stripRelatedBlock } from './related-issues.js';

const NEGATIVE = /不要|不用|不需要|不必|别|勿|暂不|除了|除外|不推|不回写|不流转/;
const WANTS_JIRA = /回写|流转|jira/i;
const WANTS_PUSH = /推送|push|cherry-?pick|合入|(?:合并|合|提交|推)[到至]/i;
const WANTS_ALL = /前面|前置|之前|本批|全批|所有|全部|其它|其他/;

// 只认下面几种固定说法，整句都由它们组成才算「只要求交付」；多出任何别的内容都交给模型处理（误判的代价是漏改代码）
const Q = '[`"\'“”]?';
const TARGET = `${Q}(?:(?:origin/)?(?:test|feature|feat|release|hotfix|bugfix|fix|dev|develop|uat|sit|prod)/[\\w.\\-/]+${Q}[ \\t]*(?:分支)?|[A-Za-z0-9][\\w.\\-/]*${Q}[ \\t]*分支)`;
const OBJECT = '(?:把|将|前面|之前|已有|已完成|前置|本次|本批|全批|全部|所有|其它|其他|这些|这个|[一二两三四五六七八九十\\d]+个|的(?:修改|改动)?|提交|代码|单子|和|、|[ \\t]|[A-Z][A-Z0-9]*-\\d+|\\b[0-9a-f]{7,40}\\b)*';
const ALSO = '(?:也|页|都|一起|再|直接)*';
const PHRASES = [
  // 确认测试分支 X
  `(?:确认|使用|用)?(?:测试|目标|开发)?分支[ \\t]*[:：是为]?[ \\t]*${TARGET}`,
  // 把已有提交合并到 X / 提交到 X / 推送到 X
  `${OBJECT}${ALSO}(?:(?:合并|合入|合|提交|推送|推|push|cherry-?pick)(?:代码)?[ \\t]*[到至]|合入)[ \\t]*(?:(?:远端|远程)的?[ \\t]*)?(?:测试|目标|开发)?(?:分支)?[ \\t]*${TARGET}[上里]?去?`,
  // 推送 / 推送到远端
  `${OBJECT}${ALSO}(?:推送|push)(?:一下|上去|代码|到?(?:远端|远程))?(?!状态)`,
  // 回写前面三个单子的 jira / jira 也回写 / 流转状态
  `(?:更新|回写|流转|同步)+(?:一下)?${OBJECT}jira[ \\t]*的?(?:状态|单子|单)?`,
  'jira[ \\t]*[也都]?(?:回写|流转)',
  '(?:回写|流转)(?:状态)?',
].join('|');
const DELIVERY_STEP = new RegExp(`(?:${PHRASES})|请|麻烦|帮忙|并且|并|然后|同时|以及|再|直接|即可|就行| `, 'iy');
const MAX_CLAUSE = 200;

/** 一句话能否从头到尾逐段匹配固定说法。逐段向前推进、不回头重试，重复的长文本也不会卡住 */
function isDeliveryClause(clause) {
  const s = clause.replace(/[ \t、]+/g, ' ').trim();
  if (s.length > MAX_CLAUSE) return false;
  for (let at = 0; at < s.length; at = DELIVERY_STEP.lastIndex) {
    DELIVERY_STEP.lastIndex = at;
    if (!DELIVERY_STEP.exec(s)?.[0]) return false;
  }
  return true;
}

/** 交付类意见里「合并到 X」「提交到远端的 X」「测试分支 X」写明的目标分支 */
function extractDeliveryTargets(note) {
  const re = new RegExp(`(?:[到至]|合入|分支)[ \\t]*[:：是为]?[ \\t]*(?:(?:远端|远程)的?[ \\t]*)?(?:测试|目标|开发)?(?:分支)?[ \\t]*[:：]?[ \\t]*${Q}([A-Za-z0-9][\\w.\\-/]*)`, 'g');
  return [...new Set([...note.matchAll(re)].map((m) => m[1].replace(/^origin\//, '')).filter((b) => !/^jira$/i.test(b)))];
}

/** 拍板意见是否只要求合并、推送、回写等交付动作（含否定词或任何其它内容都返回 false） */
export function isDeliveryOnlyNote(note) {
  const text = String(note || '').trim();
  if (!text || NEGATIVE.test(text) || !(WANTS_JIRA.test(text) || WANTS_PUSH.test(text))) return false;
  return text.split(/[\n，,。；;]/).map((c) => c.trim()).filter(Boolean).every(isDeliveryClause);
}

/** 收集要交付的提交：[{ keys 所属单号, repo, dir, commit, branch 原提交所在分支, pushed, files, summary, verification }]，按原提交顺序 */
function collectCommits({ run, runDir, key, note, manifest }) {
  const readSteps = (dir) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).ctx?.steps || {}; } catch { return {}; }
  };
  const describe = (steps) => ({
    summary: String(steps['fix-opus']?.output || steps.fix?.output || steps.impl?.output || '').slice(0, 4000),
    verification: stripRelatedBlock(steps.review?.output).slice(0, 2000),
  });
  const pick = (c) => ({ repo: c.repo, commit: c.commit, branch: c.branch || '', files: c.files || [] });
  if (manifest) {
    const groups = WANTS_ALL.test(note) ? manifest.groups : manifest.groups.filter((g) => g.keys.includes(key));
    return groups.flatMap((g) => (g.commits || []).map((c) => ({
      ...pick(c), dir: c.origDir || c.dir, pushed: !!manifest.publish.repos?.[c.repoId]?.pushed,
      keys: g.keys.filter((k) => k === key || g.issueOutcomes?.[k]?.status === 'fixed'),
      ...describe(readSteps(path.join(manifest.cwd, '.orcha', 'runs', g.runIds.at(-1) || ''))),
    })));
  }
  // 默认只回写当前单；意见要求「全部」时带上还没写过的单，已写过的不再覆盖
  const written = new Set((run.postResult?.jira || []).filter((r) => r?.written && !r.error).map((r) => String(r.key).toUpperCase()));
  const others = WANTS_ALL.test(note) ? (run.postResult?.jiraSummary?.keys || []).filter((k) => !written.has(k)) : [];
  return (run.postResult?.commit || []).filter((c) => c?.commit && !c.error && !c.delivered)
    .map((c) => ({ ...pick(c), dir: c.dir, pushed: !!c.pushed, keys: [...new Set([...others, key])], ...describe(readSteps(runDir)) }));
}

/** 之前按旧分支回写过的单子：沿用已起草的内容，只把「影响的服务」改成新分支重新写入。已在推送后状态且分支没变的不再处理 */
function refreshDraftService(batchDir, ctx, prev, conf) {
  const file = path.join(batchDir, 'jira', `${ctx.key}.json`);
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 之前没有回写过 */ }
  if (prev?.status === 'complete' && prev.jiraStatus === conf.pushedStatus && cached?.service === ctx.service) return prev;
  if (cached && cached.service !== ctx.service) fs.writeFileSync(file, JSON.stringify({ ...cached, service: ctx.service }, null, 2));
  return {};
}

/** 切到目标分支并把提交搬过去（已有等价提交的跳过）。返回 [{ ...提交, id, branch, picked }]；任何一步失败都复原各仓库后抛错 */
async function pickToTargets({ repos, run, note, protectedBranches, signal }) {
  const origins = repos.map((r) => ({ dir: r.dir, name: r.name, branch: G.getCurrentBranch(r.dir), pending: G.getPendingOperation(r.dir) }));
  const busy = origins.filter((o) => o.pending).map((o) => `${o.name} ${o.pending}`);
  if (busy.length) throw new Error(`${busy.join('；')}。没有执行`);
  let starts = [];
  try {
    // 意见和需求都没写目标分支时用原提交所在的分支，不用仓库碰巧停着的分支
    const targetLines = extractDeliveryTargets(note).map((b) => `分支：${b}`);
    const option = String(run.post?.branch || '').trim();
    const fallback = Object.fromEntries(repos.map((r) => [r.name, option || r.items.at(-1).branch]).filter(([, b]) => b));
    const plan = await prepareTaskBranches({
      repos, task: option ? '' : run.task, post: {}, extraText: targetLines.join('\n'), fallback, signal,
    });
    const down = repos.map((r) => ({ name: r.name, ...(plan?.repos[r.id] || { status: 'unavailable', reason: '记录里没有原提交所在的分支，请在意见里写明' }) }))
      .filter((s) => s.status !== 'ready').map((s) => `${s.name}（${s.reason}）`);
    if (plan?.blocked || down.length) throw new Error(`目标分支无法确定，没有执行：${plan?.blocked || down.join('；')}`);
    const onProtected = repos.filter((r) => protectedBranches.includes(G.getCurrentBranch(r.dir))).map((r) => `${r.name} 的 ${G.getCurrentBranch(r.dir)}`);
    if (onProtected.length) throw new Error(`${onProtected.join('、')} 是保护分支，请在意见里写明要提交到哪个分支`);

    const done = [];
    starts = repos.map((r) => ({ dir: r.dir, head: G.head(r.dir) }));
    for (const r of repos) {
      const branch = G.getCurrentBranch(r.dir);
      for (const it of r.items) {
        const same = G.findEquivalentCommit(r.dir, it.commit);
        if (same) { done.push({ ...it, id: r.id, branch, picked: same }); continue; }
        const cp = G.cherryPickCommit(r.dir, it.commit, { asUser: true });
        if (!cp.ok) throw new Error(`${r.name} 合并提交 ${it.commit.slice(0, 8)} 失败，已撤销本次合并：${cp.err}`);
        done.push({ ...it, id: r.id, branch, picked: cp.commit });
      }
    }
    return done;
  } catch (e) {
    // 只撤掉本次搬过来的提交，再切回原分支；--keep 遇到会丢未提交改动时自己拒绝
    for (const s of starts) G.git(s.dir, ['reset', '-q', '--keep', s.head]);
    for (const o of origins) if (o.branch && G.getCurrentBranch(o.dir) !== o.branch) G.git(o.dir, ['switch', '-q', o.branch]);
    throw e;
  }
}

/**
 * 执行交付类意见。没有可交付的提交时返回 null（调用方按原流程处理）。
 * 返回 { commits: [{ repo, branch, commit, keys }], pushed: { 仓库名: true|原因 }, jira: { 单号: 记录 }, notes, failures: [没做成的动作] }
 */
export async function deliverCommits({ run, runDir, key, note, cfg, draft, signal = null, ui = null }) {
  const cwd = path.resolve(runDir, '..', '..', '..');
  const manifest = run.batchId ? loadBatchManifest(cwd, run.batchId) : null;
  if (manifest?.status === 'running' && pidAlive(manifest.pid)) throw new Error(`批次 ${run.batchId} 正在运行，请等它结束后再操作`);
  const items = collectCommits({ run, runDir, key, note, manifest });
  if (!items.length) return null;

  const { conf, missing } = J.getJiraConfig(cfg);
  if (WANTS_JIRA.test(note) && missing.length) throw new Error(`Jira 设置缺少：${missing.join('、')}，没有执行`);

  const repos = [...new Set(items.map((x) => x.dir))].map((dir) => {
    const id = G.getRepoIdentity(dir);
    if (!id) throw new Error(`代码仓库不存在：${dir}`);
    return { id: id.id, name: id.name, dir: id.root, items: items.filter((x) => x.dir === dir) };
  });
  const lock = acquireRepoLocks(repos, { owner: 'manual-post', kind: 'manual-post', jobId: run.id });
  if (!lock.ok) throw new Error(`无法获取仓库锁：${[...(lock.conflicts || []), ...(lock.staleLocks || [])].map((x) => x.reason).join('；')}`);
  try {
    const protectedBranches = getProtectedBranches(cfg);
    // 意见只要求回写、原任务也没勾推送时，不搬提交也不推送
    const wantsPush = WANTS_PUSH.test(note) || !!run.post?.push;
    const done = wantsPush
      ? await pickToTargets({ repos, run, note, protectedBranches, signal })
      : repos.flatMap((r) => r.items.map((it) => ({ ...it, id: r.id, picked: it.commit })));
    const targets = repos.map((r) => ({ id: r.id, dir: r.dir, name: r.name, batchCommits: done.filter((d) => d.id === r.id).map((d) => d.picked) }));
    const pushed = wantsPush
      ? (await pushBatchRepos(targets, { protectedBranches, signal, ui })).repos
      : Object.fromEntries(repos.map((r) => [r.id, { repo: r.name, pushed: r.items.every((it) => it.pushed), pushSkipped: '没有要求推送' }]));
    const notes = wantsPush ? done.map((d) => `[交付] ${d.repo} ${d.commit.slice(0, 8)} 已在 ${d.branch}（${d.picked.slice(0, 8)}）`) : [];
    const failures = wantsPush ? Object.values(pushed).filter((r) => !r.pushed).map((r) => `${r.repo} 未推送：${r.error || r.pushSkipped}`) : [];

    let jira = {};
    if (WANTS_JIRA.test(note)) {
      const keys = [...new Set(done.flatMap((d) => d.keys))];
      const issueContexts = keys.map((k) => {
        const own = done.filter((d) => d.keys.includes(k));
        return {
          key: k,
          commits: own.map((d) => ({ repo: d.repo, branch: d.branch, commit: d.picked, files: d.files })),
          summary: own[0].summary, verification: own[0].verification,
          diff: own.map((d) => `### ${d.repo} (${d.picked.slice(0, 8)})\n${G.git(d.dir, ['show', '--stat', '--patch', d.picked]).out.trim().slice(0, 4000)}`).join('\n\n'),
          service: [...new Set(own.map((d) => `${d.repo} ${d.branch}`))].join('\n'),
          pushed: own.every((d) => pushed[d.id]?.pushed),
        };
      });
      const batchDir = manifest ? batchDirOf(cwd, run.batchId) : runDir;
      const existing = { ...(manifest?.publish?.jira || {}) };
      for (const c of issueContexts) existing[c.key] = refreshDraftService(batchDir, c, existing[c.key], conf);
      const jr = await publishBatchJira({
        batchDir, conf, issueContexts, pushRequested: wantsPush,
        draft: async (prompt, k) => { const r = await draft(prompt, k); return typeof r === 'string' ? r : r?.out; },
        existingJiraPublish: existing, signal, ui,
      });
      jira = Object.fromEntries(keys.map((k) => [k, jr.jira[k]]).filter(([, v]) => v?.status));
      for (const k of keys) {
        const r = jira[k];
        if (!r || r.error) failures.push(`${k} 回写失败：${r?.error || '没有执行'}`);
        else notes.push(`[交付] ${k} 已回写，状态：${r.jiraStatus}${r.awaitingPush ? '（代码未推送，未流转）' : ''}`);
      }
    }
    if (manifest) {
      Object.assign(manifest.publish.jira, jira);
      if (wantsPush) Object.assign(manifest.publish.repos, pushed);
      manifest.publish.notes = [...manifest.publish.notes.filter((n) => !n.startsWith('[未推送]')), ...notes, ...failures.map((x) => `[未推送] ${x}`)];
      if (!failures.length) for (const g of manifest.groups) if (g.issueOutcomes?.[key]?.status === 'flagged') g.issueOutcomes[key].decided = 'accept';
      saveBatchManifest(manifest);
    }
    return {
      commits: wantsPush ? done.map((d) => ({ repo: d.repo, dir: d.dir, branch: d.branch, commit: d.picked, files: d.files, keys: d.keys, pushed: !!pushed[d.id]?.pushed, delivered: true })) : [],
      pushed: Object.fromEntries(Object.values(pushed).map((r) => [r.repo, r.pushed || r.error || r.pushSkipped])),
      jira, notes, failures,
    };
  } finally {
    lock.release();
  }
}
