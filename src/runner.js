// 工作流引擎（主控 agent）——与界面无关，CLI 和桌面版共用。
// 所有显示与交互都通过 ui 适配器完成（见 ui-cli.js / desktop/api.js）：
//   显示：ui.event(type, data)   type: run-start | step | step-done | skip | info | tool-start | tool-line | tool-use | tool-meta | tool-done | quota-wait | artifact | done | error
//   交互（均为 async）：
//     ui.approve({stepId,title,content,file,editable,redo:[{to,label}],branch?})
//                                                   → {decision:'y'|'e'|'r'|'n', content?, feedback?, to?, branch?}（to：redo 里选的退回点）
//     ui.answer({tool,stepId,questions})            → 文本，'auto' 表示按它的推荐
//     ui.confirm({question})                        → boolean
//     ui.choose({question, options:[{key,label}]})  → key
//     ui.pickFile({title})                          → 路径或 null
//     ui.interactive({tool,name,exe,args,cwd,promptFile,signal}) → 退出码（前台子 agent）
//     ui.defer({stepId,title,reason,content,arbiter}) → 异步暂停（记录 awaiting-approval 并释放并发槽，不阻塞等待）
//
// 步骤类型：agent | parallel | interactive | approve | write | loop
//   parallel 两种用法：
//     roles/tools + prompt           多个工具做同一件事（只读，交叉验证）
//     steps + isolation:"worktree"   多个不同的步骤同时做，各自在独立 git worktree 里改代码，完成后合并回工作区
//   approve 支持 review（步骤 id 或数组）和/或 files（磁盘路径数组，按文件为准展示）
//   write 支持 section（如 "## 代码事实索引"）：只保存该标题段，找不到时写全文
// 通用字段：id, title, when, role|tool, prompt, mode(read|edit), docsOnly（只改文档，不触发建分支与收尾规则）,
//   model（步骤级模型名，经 tool.modelArgs 传入）, expectModel（主会话漂移校验）, reviewedBy（显式声明外层独立审查步骤 id）,
//   budget（{maxTokens,maxRequests,warnRatio,warnTokens,warnRequests,scope,wrapUp}）/ maxTokens / maxRequests（硬阈值终止记 stopReason='budget'；warnTokens/warnRequests 只告警；
//     同一步多次调用累计计数；scope:'main' 请求数只计主会话；wrapUp:true 超限后续接同一会话强制交卷一次（5 次主会话请求，失败不开新会话））,
//   lean（精简启动，仅 claude：true 关闭全部插件与 MCP 并只留常用内置工具；{plugins:["playwright"]} 保留指定插件；false 切回完整环境；工作流顶层 lean 为各步默认值）,
//   skillGate:false（不做技能确认门两段式重派）, guardNoCodeChange（步骤结束/失败时把基线仓库里 .orcha/.omc 以外的改动还原到步骤开始快照）,
//   repoGate（解析 [[REPOS]] 清单，要改的仓库分支不可用时在下一步前停下或只标受影响的单子）, skipWhenNoDiff（没有代码改动时不调用审核工具）,
//   timeoutMin, ask, maxAsks, use, args, dirs（额外代码目录）, artifact（产出物名称）, session（跨步会话组名）
//   expect: { includes, minChars } 后台步骤的输出校验，不合格自动重跑一次（防止把进度说明当成交付物）
//   session: 同名会话组内，工具和工作目录一致的后续步骤自动续接前序会话；未填时仅步内（追问/重做/不合格重试）复用，跨阶段默认隔离
// 模板变量：{{task}}, {{feedback}}, {{iter}}, {{runDir}}, {{outFile}}, {{diff}}（相对运行前快照 diff 文件路径）, {{docDiff}}（相对上一轮 docs/orcha 快照的文本差异）, {{steps.<id>.output}}, {{steps.<id>.blockers}}（只取【必须修改】段 + 全文路径，找不到时为全文）
// when/until 辅助函数：task, iter, redo, output(id), has(id, text), ran(id), changed(prefix), fileHas(path, text), fileExists(path)
// 工作流字段：autoAfter（顶层步骤 id，通过后进入自动执行阶段）, models（角色/工具默认模型映射）, expectModel, budget, branch, lean, maxToolOutput（lean 的 claude 步骤单次命令输出上限，字符）
// 运行状态：running | done | done-arbitrated（AI 拍板通过，照常执行完整收尾）| done-flagged（无人值守非批次审核仲裁升级未触红线，或审核产出 [[JIRA]] 需拍板单，照常收尾并标记待拍板）| done-unmet | awaiting-approval（升级人工拍板，可续跑）| failed | stopped
// 收尾 post：{ push, jira, autoBranch?, branch? }（postrun.normalizePost，旧 commit → push）；完成类状态一律本地提交，push 时再拉取推送；done-unmet 只本地提交
// 审核类步骤（被 reviewedBy 指向）输出的 [[JIRA]]「KEY 需拍板/未修复」累积到 ctx.jiraHolds，收尾时只降级不升级；
// 输出的 [[RELATED]] 关联问题（非本次引入）存到 related-issues.json，不影响状态，见 related-issues.js
// 续跑：起点前缺少输出且无跳过记录的顶层 agent 步骤先补跑（log 记 backfill）
// stopReason：user-stop | app-exit | crash | timeout | provider-drift | budget | quota（限额重置时间超过 quotaMaxWaitMin，默认 60 分钟）
// 额外代码目录 = 工作流 dirs + 运行时 inputs.dirs + 步骤 dirs：通过工具的 dirArgs 授权访问，并写进提示词
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { toolDef, HOME_DIR } from './config.js';
import { runStreaming, gitChanged } from './proc.js';
import * as G from './git.js';
import { prepareInputs, hasAutoLinks } from './inputs.js';
import { resolveTargetRepos } from './repo-lock.js';
import { refreshTaskBranches, describeBranchPlan, findRepoState, findBlockedNeeds } from './branch-preflight.js';
import { checkPostOptions, runPostActions, resolveBranchPlan, prepareBranchesForBaselines, collectJiraKeys, parseJiraHolds, normalizePost, extractDecisionContext, writeDecisionHandoffDoc } from './postrun.js';
import * as J from './jira.js';
import { stripRelatedBlock, recordRelatedIssues, loadRelatedIssues, RELATED_FORMAT } from './related-issues.js';
import { createStreamHandler, hasStreamParser, isNoisyStreamEvent, makeTokens } from './stream.js';

export { isNoisyStreamEvent };

// ───────── 模板与条件 ─────────
function render(tpl, ctx) {
  return tpl.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
    const v = key.split('.').reduce((o, k) => (o == null ? o : o[k]), ctx);
    return v == null ? '' : String(v);
  });
}
const promptText = (p) => (Array.isArray(p) ? p.join('\n') : p || '');

/** 生成“当前改动相对运行前快照”的 diff 文件并返回相对 cwd 的路径（支持多仓库/惰性子仓库） */
function buildCurrentDiffFile(env, ctx) {
  const tag = `${iterTag(ctx)}${env?.fileTag || ''}`;
  const diffFile = path.join(env.runDir, 'diffs', `current${tag}.diff`);
  if (env.dryRun) return relPath(env.cwd, diffFile);
  fs.mkdirSync(path.dirname(diffFile), { recursive: true });
  const parts = [];
  let diffFailed = false;
  for (const b of env.baselines || []) {
    try {
      if (b.lazy) {
        const headNow = b.base || G.git(b.dir, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
        if (!headNow) continue;
        const pre = new Set(b.preFiles || []);
        const now = (G.statusFiles(b.dir) || []).filter((f) => !pre.has(f) && !f.split('/').some((seg) => seg === '.orcha' || seg === '.omc'));
        if (!now.length) continue;
        const after = G.snapshot(b.dir, 'orcha: diff');
        const d = G.diff(b.dir, headNow, after, now).trim();
        if (d) parts.push(`### 仓库 ${b.name || path.basename(b.dir)} (${b.dir})\n${d}`);
      } else if (b.base) {
        const after = G.snapshot(b.dir, 'orcha: diff');
        const changed = G.listChangedFiles(b.dir, b.base, after).filter((f) => !f.split('/').some((seg) => seg === '.orcha' || seg === '.omc'));
        if (!changed.length) continue;
        const d = G.diff(b.dir, b.base, after, changed).trim();
        if (d) parts.push(`### 仓库 ${b.name || path.basename(b.dir)} (${b.dir})\n${d}`);
      }
    } catch { diffFailed = true; /* 单个仓库失败不影响其他仓库 */ }
  }
  fs.writeFileSync(diffFile, (parts.length ? parts.join('\n\n') : '(当前无代码改动)') + '\n');
  // 供循环无进展检测判断：没有代码基线、diff 为空、有仓库生成失败，或惰性仓库存在运行前已脏文件（其改动被排除在 diff 外）时，diff 不能代表“修复有没有改代码”
  env.lastDiffMeta = { comparable: !!env.baselines?.length && parts.length > 0 && !diffFailed && !env.baselines.some((b) => b.lazy && b.preFiles?.length) };
  return relPath(env.cwd, diffFile);
}

/** T3.4 每轮循环结束保存 docs/orcha/*.md 文档快照，用于下一轮生成差量 {{docDiff}} */
function snapshotOrchaDocs(env, iter) {
  if (env.dryRun || !iter) return;
  const docsDir = path.join(env.cwd, 'docs', 'orcha');
  if (!fs.existsSync(docsDir)) return;
  const snapDir = path.join(env.runDir, 'snapshots', `iter${iter}`);
  try {
    const files = fs.readdirSync(docsDir).filter((f) => f.endsWith('.md'));
    if (!files.length) return;
    fs.mkdirSync(snapDir, { recursive: true });
    for (const f of files) fs.copyFileSync(path.join(docsDir, f), path.join(snapDir, f));
  } catch { /* 快照失败不影响主流程 */ }
}

/**
 * 从 Markdown 中截取以 heading（如 "## 代码事实索引"）开头的一段：到下一个同级或更高级标题为止，保留下级标题；
 * 有多处时取最后一处（提示词要求附在末尾）；忽略代码块里的 # 行；找不到时返回全文，避免丢内容
 */
export function extractSection(text, heading) {
  const lines = String(text || '').split('\n');
  const level = (String(heading).match(/^#+/) || [''])[0].length;
  const isHeadingLine = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; isHeadingLine.push(false); continue; }
    isHeadingLine.push(!inFence && /^#{1,6}\s/.test(line));
  }
  let start = -1;
  lines.forEach((line, i) => { if (isHeadingLine[i] && line.trim().startsWith(heading)) start = i; });
  if (start < 0 || !level) return String(text || '');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (isHeadingLine[i] && lines[i].match(/^#+/)[0].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

/**
 * P2-4 从审查输出里收集全部【必须修改】/【必须修复】/【P0/P1…】段（含标题行，不截断字数），用于注入修订步提示词。
 * 段标题：行首（允许 markdown # 和 ** 前缀）的标签，后面只能跟（…）、【前端】/【后端】、冒号、** 或行尾——
 *   排除“共 2 条【必须修改】”这类行内提及和“【必须修改】复核（上一轮）”这类非段标题；
 * 段尾：顶格的【建议修改】/【建议】/【无法验证的风险】等同级段标签、VERDICT 行、同级或更高级 markdown 标题、下一个必须修改段；
 *   条目里的【前端】/【后端】/【P0】/缩进的【依据】等标签行不截断；
 * 标题下没有内容的段忽略；一段都没有时返回空串（调用方回退注入全文）
 */
export function extractMustFix(text) {
  const lines = stripRelatedBlock(text).split(/\r?\n/);
  // 去掉行首的缩进、markdown #、加粗 ** 和“一、”这类中文章节序号，便于识别段标签
  const strip = (l) => l.replace(/^\s*(?:#+\s*)?(?:\*\*)?(?:[一二三四五六七八九十]+[、.．]\s*)?/, '');
  const headLevel = (l) => (l.match(/^\s*(#+)\s/) || [null, ''])[1].length;
  const isStart = (l) => {
    const s = strip(l);
    const m = s.match(/^【(?:必须修改|必须修复|P0\/P1[^】]*)】/);
    return !!m && /^(?:[（(][^）)]*[）)]|【(?:前端|后端)】|[：:]|\*\*|\s)*$/.test(s.slice(m[0].length));
  };
  const isSibling = (l) => /^(?:#|\*\*|【)/.test(l) && /^【(?:建议修改|建议|无法验证的风险|需拍板|已撤回|接受未采纳|结论|总结)[^】]*】/.test(strip(l));
  const sections = [];
  let cur = null;
  let curLevel = 0;
  const close = () => {
    if (cur && cur.slice(1).some((l) => l.trim())) sections.push(cur.join('\n').trim());
    cur = null;
  };
  for (const l of lines) {
    if (isStart(l)) { close(); cur = [l]; curLevel = headLevel(l) || 2; continue; }
    if (!cur) continue;
    const lv = headLevel(l);
    if (isSibling(l) || /^VERDICT:/.test(strip(l)) || (lv && lv <= curLevel)) { close(); continue; }
    cur.push(l);
  }
  close();
  return sections.join('\n\n');
}

/**
 * P2-4 {{steps.<id>.blockers}}：只注入该步审查的【必须修改】段并把全文落盘给路径；找不到必须修改段时注入全文，避免漏项。
 * 并行（多工具）步骤逐个工具提取；没有 env（如 interactive 步骤渲染）时直接给全文
 */
function buildBlockersRef(env, ctx, id) {
  const st = ctx.steps[id] || {};
  const full = st.output || '';
  if (!env) return full;
  const entries = Object.entries(st.outputs || {});
  let must;
  if (entries.length > 1) {
    const parts = entries.map(([tool, out]) => ({ tool, out: out || '', must: extractMustFix(out) }));
    must = parts.some((p) => p.must) ? parts.map((p) => `### 来自 ${p.tool} 的结果\n\n${p.must || p.out}`).join('\n\n---\n\n') : '';
  } else {
    must = extractMustFix(full);
  }
  if (!must) return full;
  const file = path.join(env.runDir, 'outputs', `${id}.full${iterTag(ctx)}${env.fileTag || ''}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, full);
  return `${must}\n\n（以上只摘录【必须修改】项；完整意见（含【建议修改】等，按需参考）见：${relPath(env.cwd, file)}）`;
}

/** 零依赖逐行文本 diff（统一 diff 风格，带上下文行；大文件自动退回摘要防止 O(N^2)） */
export function simpleTextDiff(name, oldText, newText) {
  if (oldText === newText) return '';
  const a = String(oldText || '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText || '').replace(/\r\n/g, '\n').split('\n');
  // 去掉首尾相同行，缩小 LCS 计算窗口
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const ops = [];
  if (am.length * bm.length <= 2_000_000) {
    const n = am.length, m = bm.length;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { ops.push([' ', am[i]]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', am[i]]); i++; }
      else { ops.push(['+', bm[j]]); j++; }
    }
    while (i < n) { ops.push(['-', am[i++]]); }
    while (j < m) { ops.push(['+', bm[j++]]); }
  } else {
    for (const l of am) ops.push(['-', l]);
    for (const l of bm) ops.push(['+', l]);
  }
  const out = [`--- a/${name}`, `+++ b/${name}`];
  const ctx = 2;
  let lastPrinted = -1;
  for (let k = 0; k < ops.length; k++) {
    if (ops[k][0] === ' ') continue;
    const from = Math.max(0, k - ctx);
    let to = k;
    while (to + 1 < ops.length && (ops[to + 1][0] !== ' ' || (to + 2 < ops.length && ops[to + 2][0] !== ' '))) to++;
    to = Math.min(ops.length - 1, to + ctx);
    if (from > lastPrinted + 1) out.push(`@@ ~line ${pre + from + 1} @@`);
    for (let p = Math.max(from, lastPrinted + 1); p <= to; p++) out.push(`${ops[p][0]}${ops[p][1]}`);
    lastPrinted = to;
    k = to;
  }
  return out.join('\n');
}

/** T3.4 生成本轮相对上一轮快照的 docs/orcha/*.md 文本 diff 文件，并返回相对 cwd 的路径（无快照时返回空串） */
function buildDocDiffFile(env, ctx) {
  const iter = ctx.iter || 1;
  if (iter <= 1) return '';
  const tag = `${iterTag(ctx)}${env?.fileTag || ''}`;
  const diffFile = path.join(env.runDir, 'diffs', `docDiff${tag}.diff`);
  if (env.dryRun) return relPath(env.cwd, diffFile);
  let prevDir = null;
  for (let p = iter - 1; p >= 1; p--) {
    const d = path.join(env.runDir, 'snapshots', `iter${p}`);
    if (fs.existsSync(d)) { prevDir = d; break; }
  }
  if (!prevDir) return '';
  const docsDir = path.join(env.cwd, 'docs', 'orcha');
  const names = new Set([
    ...(fs.existsSync(prevDir) ? fs.readdirSync(prevDir).filter((f) => f.endsWith('.md')) : []),
    ...(fs.existsSync(docsDir) ? fs.readdirSync(docsDir).filter((f) => f.endsWith('.md')) : []),
  ]);
  const parts = [];
  for (const name of [...names].sort()) {
    const oldP = path.join(prevDir, name);
    const newP = path.join(docsDir, name);
    const oldT = fs.existsSync(oldP) ? fs.readFileSync(oldP, 'utf8') : '';
    const newT = fs.existsSync(newP) ? fs.readFileSync(newP, 'utf8') : '';
    const d = simpleTextDiff(`docs/orcha/${name}`, oldT, newT);
    if (d) parts.push(d);
  }
  if (!parts.length) return '';
  fs.mkdirSync(path.dirname(diffFile), { recursive: true });
  fs.writeFileSync(diffFile, parts.join('\n\n') + '\n');
  return relPath(env.cwd, diffFile);
}

/**
 * 检查步骤是否被其他步骤通过 reviewedBy 引用为外层独立审核步骤
 */
function isReferencedReviewStep(wf, stepId) {
  if (!stepId || !wf?.steps) return false;
  let hit = false;
  const walk = (steps) => {
    for (const s of steps || []) {
      if (s.reviewedBy === stepId) hit = true;
      if (s.steps) walk(s.steps);
    }
  };
  walk(wf.steps);
  return hit;
}

/**
 * 组内回归门禁提示（同文件交集检查线索）：
 * 计算本组当前增量与同批次已完成组改动文件（归一化 repoId + 相对路径，含 rename 的旧/新路径与删除）的交集，
 * 如有交集则写入 diffs/prior-overlap.diff 附上前序 commit 的相关 diff，供审核步骤定向排查。
 */
export function buildPriorOverlapHint(env, ctx) {
  const prior = env?.batch?.priorTouchedFiles;
  if (!prior?.length || env.dryRun) return '';
  const priorByKey = new Map();
  for (const item of prior) {
    const paths = [item.path, item.from, item.to].filter(Boolean).map((p) => String(p).replace(/\\/g, '/'));
    for (const p of paths) {
      const k = `${item.repoId || ''}|${p.toLowerCase()}`;
      const list = priorByKey.get(k) || [];
      list.push(item);
      priorByKey.set(k, list);
    }
  }
  const overlaps = [];
  const diffParts = [];
  const seenOverlap = new Set();

  for (const b of env.baselines || []) {
    try {
      const id = G.getRepoIdentity(b.dir);
      const repoId = id?.id || dirKey(b.dir);
      const repoName = b.name || id?.name || path.basename(b.dir);
      const base = b.lazy ? (b.base || G.git(b.dir, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim()) : b.base;
      if (!base) continue;
      const after = G.snapshot(b.dir, 'orcha: overlap-check');
      const entries = G.listChangedEntries(b.dir, base, after);
      const pre = new Set(b.lazy ? (b.preFiles || []) : G.listSnapshotDirty(b.dir, base));
      for (const e of entries) {
        const candPaths = [e.path, e.from, e.to].filter(Boolean).map((p) => String(p).replace(/\\/g, '/'));
        if (candPaths.every((p) => pre.has(p) || p.split('/').some((seg) => seg === '.orcha' || seg === '.omc'))) continue;
        for (const p of candPaths) {
          const hits = priorByKey.get(`${repoId}|${p.toLowerCase()}`);
          if (!hits?.length) continue;
          const sig = `${repoId}|${p.toLowerCase()}`;
          if (seenOverlap.has(sig)) continue;
          seenOverlap.add(sig);
          overlaps.push({ repoName, path: p, status: e.status, priorGroups: [...new Set(hits.map((x) => x.groupId))], commits: [...new Set(hits.map((x) => x.commit).filter(Boolean))] });
          // 附上前序相关提交在该文件上的 diff
          for (const h of hits) {
            if (!h.commit) continue;
            const d = G.git(b.dir, ['show', '--format=medium', h.commit, '--', h.path || p]).out.trim();
            if (d) diffParts.push(`### 前序组 ${h.groupId} 提交 ${h.commit.slice(0, 8)} · ${repoName}/${p}\n${d.slice(0, 6000)}`);
          }
        }
      }
    } catch { /* 单仓库异常不阻断审核 */ }
  }

  if (!overlaps.length) return '';
  const overlapFile = path.join(env.runDir, 'diffs', `prior-overlap${iterTag(ctx)}${env.fileTag || ''}.diff`);
  fs.mkdirSync(path.dirname(overlapFile), { recursive: true });
  fs.writeFileSync(overlapFile, (diffParts.length ? diffParts.join('\n\n') : '(未能提取前序提交 diff)') + '\n');
  const lines = overlaps.map((o) => `- ${o.repoName}/${o.path}（状态 ${o.status}，曾被前序组 ${o.priorGroups.join('、')} 修改）`);
  return [
    '',
    '---',
    '【组间同文件回归定向检查线索】',
    '本组改动与同批次已完成组在以下文件存在交集：',
    ...lines,
    `前序相关提交 diff 已导出至：${relPath(env.cwd, overlapFile)}`,
    '注意：同文件交集仅作为定向检查线索，不等于已发生回归；请结合代码逻辑核实是否引入功能回归，确认存在错误后按 P0/P1 严重程度判定，不要一律标为 P0。',
    '如果问题完全由前序组的提交造成、与本组改动无关，不判 FAIL，记入 [[RELATED]] 清单并标「高危」，在依据里写明是哪个前序组引入的。',
  ].join('\n');
}

/** 步骤提示词 = prompt + use 提示（让子 agent 主动使用它自己的 skill / 斜杠命令 / MCP） */
function stepPrompt(step, ctx, env = null) {
  const raw = promptText(step.prompt);
  let renderCtx = ctx;
  if (env && (/\{\{\s*diff\s*\}\}/.test(raw) || /\{\{\s*docDiff\s*\}\}/.test(raw))) {
    renderCtx = { ...ctx };
    if (/\{\{\s*diff\s*\}\}/.test(raw)) {
      // 循环无进展检测时已为本步生成过 diff，直接复用，避免重复快照
      const prepared = env.preparedDiff?.stepId === step.id ? env.preparedDiff.rel : null;
      env.preparedDiff = null;
      renderCtx.diff = prepared || buildCurrentDiffFile(env, ctx);
    }
    if (/\{\{\s*docDiff\s*\}\}/.test(raw)) renderCtx.docDiff = buildDocDiffFile(env, ctx);
  }
  const blockerIds = [...new Set([...raw.matchAll(/\{\{\s*steps\.([\w-]+)\.blockers\s*\}\}/g)].map((m) => m[1]))];
  if (blockerIds.length) {
    renderCtx = { ...renderCtx, steps: { ...ctx.steps } };
    for (const id of blockerIds) renderCtx.steps[id] = { ...(ctx.steps[id] || {}), blockers: buildBlockersRef(env, ctx, id) };
  }
  let p = render(raw, renderCtx);
  if (env?.batch?.priorTouchedFiles?.length && isReferencedReviewStep(env.wf, step.id)) {
    p += buildPriorOverlapHint(env, ctx);
  }
  if (step.use?.length) p += `\n\n【建议用到的能力】本步骤建议使用你已安装的以下能力（skill / 斜杠命令 / 子代理 / MCP 工具），没有就用常规方式完成；其他已安装的能力照常按需使用，不受此限制：\n- ${step.use.join('\n- ')}`;
  return p;
}

/** 无人值守或已进入自动执行阶段：需要你决定的地方一律按默认处理 */
const unattended = (env) => env.autoApprove || env.quiet;

export function evalExpr(expr, ctx, cwd) {
  const helpers = {
    task: ctx.task,
    iter: ctx.iter,
    redo: ctx.redoTo || '',
    handoff: ctx.handoffMeta || null,
    output: (id) => ctx.steps[id]?.output ?? '',
    has: (id, text) => (ctx.steps[id]?.output ?? '').includes(text),
    ran: (id) => id in ctx.steps,
    changed: (prefix = '') => gitChanged(cwd).some((f) => f.replaceAll('\\', '/').startsWith(prefix)),
    fileExists: (p) => fs.existsSync(path.resolve(cwd, p)),
    fileHas: (p, text) => {
      const abs = path.resolve(cwd, p);
      if (!fs.existsSync(abs)) return false;
      try { return fs.readFileSync(abs, 'utf8').includes(text); } catch { return false; }
    },
  };
  // eslint-disable-next-line no-new-func
  return !!new Function('h', `with (h) { return (${expr}); }`)(helpers);
}

async function checkWhen(step, ctx, env) {
  if (!step.when) return true;
  let ok;
  // 无人值守（自动通过）时，需要你确认的可选步骤一律跳过
  if (step.when.startsWith('confirm:')) ok = unattended(env) ? false : await env.ui.confirm({ question: step.when.slice(8), stepId: step.id });
  else ok = evalExpr(step.when, ctx, env.cwd);
  if (!ok) env.ui.event('skip', { stepId: step.id, when: step.when });
  return ok;
}

// ───────── 工具解析与命令构建 ─────────
export function resolveTool(ref, wf, cfg, warn) {
  let id = ref;
  if (!id || id === '@main') id = cfg.main;
  else if (wf.roles?.[id]) id = wf.roles[id] === '@main' ? cfg.main : wf.roles[id];
  if (!cfg.detected[id] && cfg.main && cfg.detected[cfg.main]) {
    warn?.(`工具 ${id} 未检测到，回退到主工具 ${cfg.main}`);
    id = cfg.main;
  }
  return id;
}

/** 工具配置是否支持按会话 ID 恢复 */
export function canResume(def) {
  if (!def) return false;
  if (Array.isArray(def.resumeTemplate) && def.resumeTemplate.length) return true;
  return Array.isArray(def.args) && def.args.includes('{{RESUME}}') && Array.isArray(def.resumeArgs) && def.resumeArgs.length > 0;
}

/** 解析本次调用的模型：步骤 model > 工作流 models[stepId] > 工作流 models[role] > 辅助步骤 cfg.lightModel（未配置时用工具默认 def.lightModel，设了 expectModel 则不用）> 工作流 models[toolId] > 工具配置 def.model。主实现步骤绝不自动降级为 lightModel */
export function resolveModel(info, wf, def, toolId, cfg = null) {
  const isLightStep = !!(info?.useLightModel || ['_post', '_discover', '_semantic'].includes(info?.stepId));
  return info?.model
    || (info?.stepId && wf?.models?.[info.stepId])
    || (info?.role && wf?.models?.[info.role])
    || (isLightStep ? cfg?.lightModel || (wf?.expectModel || wf?.models?.[toolId] || def?.model ? null : def?.lightModel) || null : null)
    || wf?.models?.[toolId]
    || def?.model
    || null;
}

export function fillArgs(template, def, mode, promptArg, dirs = [], sessionId = null, explicitSessionId = null, model = null) {
  const tpl = sessionId && Array.isArray(def.resumeTemplate) ? def.resumeTemplate : template;
  const args = [];
  for (const a of tpl) {
    if (a === '{{EDIT}}') { if (mode === 'edit') args.push(...(def.editArgs || [])); }
    else if (a === '{{PROMPT}}') args.push(promptArg);
    else if (a === '{{DIRS}}') { for (const d of dirs) args.push(...(def.dirArgs || []).map((x) => (x === '{{DIR}}' ? d : x))); }
    else if (a === '{{MODEL}}') {
      if (model && def.modelArgs?.length) args.push(...def.modelArgs.map((x) => x.replaceAll('{{MODEL}}', model)));
    } else if (a === '{{RESUME}}') {
      if (sessionId && def.resumeArgs?.length) args.push(...def.resumeArgs.map((x) => x.replaceAll('{{SESSION}}', sessionId)));
    } else if (a === '{{SESSION_ID}}') {
      if (explicitSessionId && def.sessionIdArgs?.length) args.push(...def.sessionIdArgs.map((x) => x.replaceAll('{{SESSION}}', explicitSessionId)));
    } else if (typeof a === 'string' && a.includes('{{SESSION}}')) {
      if (sessionId) args.push(a.replaceAll('{{SESSION}}', sessionId));
    } else args.push(a);
  }
  return args;
}

/** Claude Code 项目目录编码规则：非字母数字和连字符全部替换为 '-'（如 G:\a-b -> G--a-b） */
export function encodeClaudeProjectDir(cwd) {
  return path.resolve(cwd).replace(/[^A-Za-z0-9-]/g, '-');
}

/**
 * 读取 Claude Code 会话 jsonl 及其 subagents/*.jsonl，按 message.id 去重后累加 Token。
 * 找不到主会话文件时返回 null（调用方跳过并记日志）。
 * sinceMs：只累计 timestamp 不早于该时刻的 assistant 行（续接会话的重试只计本次调用的用量）；无 timestamp 的行照旧计入；过滤后为空返回 null。
 */
export function readClaudeSessionUsage(cwd, sessionId, claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), { sinceMs } = {}) {
  if (!cwd || !sessionId) return null;
  const projDir = path.join(claudeHome, 'projects', encodeClaudeProjectDir(cwd));
  const mainFile = path.join(projDir, `${sessionId}.jsonl`);
  if (!fs.existsSync(mainFile)) return null;
  const files = [mainFile];
  const subDir = path.join(projDir, sessionId, 'subagents');
  if (fs.existsSync(subDir)) {
    try {
      for (const f of fs.readdirSync(subDir)) if (f.endsWith('.jsonl')) files.push(path.join(subDir, f));
    } catch { /* 忽略子代理目录读取失败 */ }
  }
  const byId = new Map();
  let anonIdx = 0;
  for (const f of files) {
    let content;
    try { content = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'assistant' || !ev.message?.usage) continue;
      if (sinceMs != null && ev.timestamp) {
        const ts = Date.parse(ev.timestamp);
        if (Number.isFinite(ts) && ts < sinceMs) continue;
      }
      const u = ev.message.usage;
      const key = ev.message.id || ev.uuid || `anon-${++anonIdx}`;
      const tot = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
      const prev = byId.get(key);
      const prevTot = prev ? (prev.input_tokens || 0) + (prev.cache_creation_input_tokens || 0) + (prev.cache_read_input_tokens || 0) + (prev.output_tokens || 0) : -1;
      if (tot >= prevTot) byId.set(key, u);
    }
  }
  if (sinceMs != null && !byId.size) return null;
  let i = 0, c = 0, o = 0;
  for (const u of byId.values()) {
    i += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    c += u.cache_read_input_tokens || 0;
    o += u.output_tokens || 0;
  }
  return makeTokens(i, c, o);
}

const relPath = (cwd, p) => path.relative(cwd, p).split(path.sep).join('/');
const fileInstruction = (rel) => `请读取文件 ${rel} 中的完整任务说明，并严格按其要求执行。`;
/** 把目录列表解析成绝对路径（相对路径以项目目录为基准），不存在就报错 */
function resolveDirs(list, base, ctx) {
  return (list || []).map((d) => {
    const abs = path.resolve(base, render(String(d), ctx));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`代码目录不存在：${abs}`);
    return abs;
  });
}
const dirKey = (d) => (process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d));
const uniqDirs = (dirs) => [...new Map(dirs.map((d) => [dirKey(d), d])).values()];
// 循环轮次标记：嵌套循环用 .i2-1 这样的路径，全部是第 1 轮时不加
const iterTag = (ctx) => ((ctx.iterPath || []).some((k) => k > 1) ? `.i${ctx.iterPath.join('-')}` : '');
/** 收集所有步骤（含嵌套）声明的 dirs */
function stepDirsOf(steps, ctx, base) {
  return (steps || []).flatMap((s) => [...resolveDirs(s.dirs, base, ctx), ...stepDirsOf(s.steps, ctx, base)]);
}

/** 额外代码目录的说明：告诉子 agent 去哪里读写，以及哪些改动是运行前就有的（别当成本次任务的改动） */
function dirsNote(dirs, env) {
  if (!dirs.length) return '';
  const listDirty = (dirty) => `${dirty.slice(0, 30).map((x) => `    ${x}`).join('\n')}${dirty.length > 30 ? `\n    ……共 ${dirty.length} 项` : ''}`;
  const lines = dirs.map((d) => {
    const dirty = env.preDirty.get(dirKey(d));
    // 目录下的子仓库运行前已有的未提交改动
    const subs = (env.baselines || []).filter((b) => b.lazy && b.preFiles?.length && dirKey(b.parent || '') === dirKey(d))
      .map((b) => `  子仓库 ${b.dir} 运行前已有以下未提交改动，不是本次任务产生的：\n${listDirty(b.preFiles)}`);
    const head = dirty?.length ? `- ${d}\n  运行前已有以下未提交改动，不是本次任务产生的：\n${listDirty(dirty)}` : `- ${d}`;
    return [head, ...subs].join('\n');
  });
  return `\n\n【相关代码目录】本任务还涉及以下目录（不在当前工作目录内，可以直接读写）：\n${lines.join('\n')}`;
}

const short = (args) => args.map((a) => (a.length > 50 ? a.slice(0, 47) + '...' : a)).join(' ');

// ───────── 统计 ─────────
function recordStat(rec) {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.appendFileSync(path.join(HOME_DIR, 'stats.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n');
  } catch { /* 统计失败不影响主流程 */ }
}

// ───────── 进程退出留痕与心跳（T1.0） ─────────
const activeEnvs = new Set();
let exitHooksInstalled = false;
function markActiveInterrupted(reason) {
  const now = new Date().toISOString();
  for (const env of activeEnvs) {
    if (env.status === 'running') {
      env.stopReason ||= reason;
      env.status = 'stopped';
      env.endedAt = now;
      saveRun(env);
    }
  }
}
function ensureExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const onSig = (sig) => () => {
    markActiveInterrupted(sig === 'SIGINT' ? 'user-stop' : 'app-exit');
  };
  process.on('SIGINT', onSig('SIGINT'));
  process.on('SIGTERM', onSig('SIGTERM'));
  process.on('exit', () => markActiveInterrupted('crash'));
}

// ───────── 运行记录（run.json 边跑边写，桌面版"记录"页读取它） ─────────
function saveRun(env) {
  try {
    env.updatedAt = new Date().toISOString();
    fs.writeFileSync(path.join(env.runDir, 'run.json'), JSON.stringify({
      id: path.basename(env.runDir), workflow: env.wfName, workflowFile: env.wf.__file, task: env.task, inputs: env.inputs,
      dirs: env.dirs, unmet: env.unmet?.length ? env.unmet : undefined,
      parentRunId: env.parentRunId || undefined,
      handoff: env.handoff || undefined,
      modelOverrides: env.modelOverrides && Object.keys(env.modelOverrides).length ? env.modelOverrides : undefined,
      decisionContext: env.decisionContext || undefined,
      arbiter: env.arbiter || undefined,
      // 仲裁输出只保留 [[JIRA]] 清单（续跑后收尾仍要据此区分点名单），避免 run.json 膨胀
      flagged: env.flagged?.length ? env.flagged.map(({ output, ...f }) => ({ ...f, jiraBlock: (String(output || '').match(/\[\[JIRA\]\][\s\S]*?\[\[\/JIRA\]\]/) || [''])[0] })) : undefined,
      flaggedJiraKeys: env.postResult?.flagged?.length ? env.postResult.flagged : (env.flaggedJiraKeys?.length ? env.flaggedJiraKeys : undefined),
      batchId: env.batch?.batchId || undefined,
      groupId: env.batch?.groupId || undefined,
      pendingJiraKeys: env.pendingJiraKeys?.length ? env.pendingJiraKeys : undefined,
      unfixedJiraKeys: env.unfixedJiraKeys?.length ? env.unfixedJiraKeys : undefined,
      unreportedJiraKeys: env.unreportedJiraKeys?.length ? env.unreportedJiraKeys : undefined,
      startedAt: env.startedAt, updatedAt: env.updatedAt, endedAt: env.endedAt, status: env.status,
      stopReason: env.stopReason || undefined, error: env.error,
      calls: env.calls, artifacts: env.artifacts, log: env.log,
      // 以下供"继续执行"恢复现场：下一个要跑的顶层步骤、步骤结果、运行前快照、运行前已有的改动
      autoApprove: env.autoApprove, post: env.post, postResult: env.postResult,
      targetBranch: env.targetBranch || undefined, branchOverride: env.branchOverride || undefined, branchPrepared: env.branchPrepared || undefined,
      branchPlan: env.branchPlan || undefined,
      next: env.next, ctx: env.ctx, baselines: env.baselines, pid: process.pid,
      sessions: env.sessions && Object.keys(env.sessions).length ? env.sessions : undefined,
      preDirty: env.preDirty.size ? Object.fromEntries(env.preDirty) : undefined,
    }, null, 2));
  } catch { /* 忽略 */ }
}
function addArtifact(env, { title, file, stepId, kind = 'md' }) {
  const i = env.artifacts.findIndex((a) => a.title === title);
  const a = { title, file, stepId, kind, at: new Date().toISOString() };
  if (i >= 0) env.artifacts[i] = a; else env.artifacts.push(a);
  env.ui.event('artifact', a);
  saveRun(env);
}
function artifactFromOutput(env, step, text) {
  if (!step.artifact) return;
  const file = path.join(env.runDir, 'artifacts', `${step.id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text ?? '');
  addArtifact(env, { title: step.artifact, file, stepId: step.id });
}

// ───────── 后台子 agent（含 ASK 升级协议） ─────────
const ASK_PROTOCOL = `

---
【拿不准时向需求方提问】如果存在你无法根据现有信息确定、且会明显影响结果的关键问题，不要猜测，立刻停止，只输出如下格式（可给选项和你的推荐）：
[[ASK]]
1. 问题……（A. … B. … 推荐：A，理由……）
[[/ASK]]
需求方回答后，你会收到附带回答的同一任务。没有必须确认的问题就直接完成任务，不要输出 [[ASK]]。`;

// 所有后台调用都附加：一次性运行，进程结束就收结果，后台任务的结果收不回来
const HEADLESS_RULES = `

---
【运行方式】这是一次性的非交互运行，你这一轮结束时的最终回复就是交给主控的结果：
- 不要使用后台任务或后台子代理；派出的子代理必须等它返回后再继续；
- 最终回复必须是本步骤要求的完整交付物本身，不能是进度说明或"稍后给出"之类的话。`;

// Claude 族专用工具使用纪律（codex/agy 无 Grep/Read 工具，不追加）
const CLAUDE_TOOL_DISCIPLINE = `\n- 【工具使用纪律】优先使用绝对路径，不要在 Bash 中反复 cd 切换目录；查找代码用 Grep/Glob，读文件用 Read；多个只读命令合并成一次脚本执行，减少往返。`;

// 改代码步骤专用：运行中不得改动运行前快照所依赖的基线
const EDIT_BASELINE_RULES = `\n- 【基线保护】运行中不要 git pull / merge / rebase / checkout 切分支 / commit，也不要执行 \`branch.mjs prepare|finalize|restore\` 等分支脚本（会让运行前快照失效、把上游改动混入本次 diff）；提交与分支由 orcha 统一处理。`;

/** 拼装后台规则：基础规则 + 显式 reviewedBy 审查归属 + Claude 工具纪律（内部调用 _post / -merge 不追加后两项） */
function headlessRulesFor(env, def, info) {
  let r = HEADLESS_RULES;
  const isInternal = info.internal || info.stepId === '_post' || String(info.stepId || '').endsWith('-merge');
  if (isInternal) return r;
  if (info.mode === 'edit') r += EDIT_BASELINE_RULES;
  if (info.reviewedBy) {
    const revStep = findStep(env.wf?.steps, info.reviewedBy);
    const revName = revStep?.title || info.reviewedBy;
    const revTool = revStep ? resolveTool(revStep.tool || revStep.role, env.wf, env.cfg) : '';
    r += `\n- 【外层独立审查】本步骤的独立审查已由外层「${revName}」${revTool ? `（${revTool}）` : ''}承担；按 bug-fix 3.4 的降级条款，本步只做自查，不要再派内部 review/critic 对抗复审子代理。`;
  }
  if (def?.stream === 'claude-json') r += CLAUDE_TOOL_DISCIPLINE;
  if (info.lean && Array.isArray(def?.leanArgs)) {
    const kept = info.lean.plugins;
    r += `\n- 【精简环境】本步骤没有加载 oh-my-claudecode、superpowers、LSP、Figma 等插件${kept.length ? `（保留：${kept.join('、')}，其工具先用 ToolSearch 查找再调用）` : ''}：不要查找或派发 oh-my-claudecode:* 子代理，全局说明里派发这类子代理的要求本步不适用；需要子代理时用内置的 Explore / general-purpose；类型检查和编译直接用 Bash 运行项目命令。`;
  }
  return r;
}
const QUIET_RULES = `

---
【自动执行阶段】方案已经由需求方拍板，执行过程中不要再向需求方提问。遇到不确定或方案没写到的地方，按最合理的默认做法继续，并把"问题 / 你的处理方式 / 理由"追加到 docs/orcha/ISSUES.md（没有就新建），最终回复里也列出这些条目。`;

// 无人值守模式（未进 autoAfter，如 quick/定时任务）：不注入 ASK 协议，按推荐执行并在交付说明里写明假设
const AUTO_QUIET_RULES = `

---
【无人值守模式】当前由 orcha 无人值守运行，不要输出 [[ASK]] 向需求方提问。遇到可选项或待确认细节时，按你的推荐方案直接执行，并在最终交付说明中明确列出所做假设与选择依据。`;

/** T2.5 检测技能确认门停止标志（如 bug-fix 3.1 停在"等待用户确认"+选项/T2/T3），提取推荐选项 */
export function detectSkillConfirmGate(out) {
  const text = String(out || '');
  const hasStop = /(?:等待用户确认|请用户确认|请确认(?:修复)?方案|等待确认后(?:继续|执行)|确认后(?:再|继续)|停在\s*3\.1|等待.*?拍板)/i.test(text);
  const hasOpts = /(?:推荐|方案\s*[A-Z1-9]|选项\s*[A-Z1-9]|\bT[23]\b)/i.test(text);
  if (!hasStop || !hasOpts) return { hit: false, choice: '' };
  const rec = text.match(/推荐(?:方案|选项)?\s*[:：是为]?\s*[「『"'\[]?([^\n。；，,;（(\]」』"']{1,60})/);
  const firstOpt = text.match(/(?:方案|选项)\s*([A-Z1-9](?:[：:\s][^\n。；]{0,30})?)/);
  const choice = (rec?.[1] || (firstOpt ? firstOpt[0] : '推荐方案')).trim();
  return { hit: true, choice };
}

/** T4.2 解析步骤预算（默认关闭；支持 step.budget / step.maxTokens / step.maxRequests / wf.budget） */
function resolveBudget(info, wf) {
  const sb = info?.budget && typeof info.budget === 'object' ? info.budget : {};
  const wb = wf?.budget && typeof wf.budget === 'object' ? wf.budget : {};
  const maxTokens = Number(info?.maxTokens ?? sb.maxTokens ?? wb.maxTokens ?? 0) || 0;
  const maxRequests = Number(info?.maxRequests ?? sb.maxRequests ?? wb.maxRequests ?? 0) || 0;
  const warnRatio = Number(sb.warnRatio ?? wb.warnRatio ?? 0.8);
  // 只告警不终止的软阈值（内置工作流给改代码步骤默认设了 warnRequests，提醒单步请求数异常膨胀）
  const warnTokens = Number(sb.warnTokens ?? wb.warnTokens ?? 0) || 0;
  const warnRequests = Number(sb.warnRequests ?? wb.warnRequests ?? 0) || 0;
  if (maxTokens <= 0 && maxRequests <= 0 && warnTokens <= 0 && warnRequests <= 0) return null;
  // scope='main'：请求数只计主会话（不含子代理）；wrapUp：超限后续接同一会话强制交卷一次
  const scope = (sb.scope ?? wb.scope) === 'main' ? 'main' : 'all';
  return { maxTokens, maxRequests, warnTokens, warnRequests, warnRatio: warnRatio > 0 && warnRatio < 1 ? warnRatio : 0.8, scope, wrapUp: !!(sb.wrapUp ?? wb.wrapUp) };
}

/** 输出是否满足步骤的 expect 约定；返回不合格原因，合格返回空串 */
function checkExpect(expect, out) {
  if (!expect) return '';
  const inc = [].concat(expect.includes || []);
  const miss = inc.filter((s) => !out.includes(s));
  if (miss.length) return `缺少约定的内容：${miss.join('、')}`;
  if (expect.minChars && out.length < expect.minChars) return `内容过短（${out.length} 字，至少 ${expect.minChars} 字）`;
  return '';
}

/** 辅助调用禁用 MCP 用的空配置文件（放在 ORCHA_HOME 下，不存在时创建），返回绝对路径 */
function getEmptyMcpConfigFile() {
  const file = path.join(HOME_DIR, 'empty-mcp.json');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(file, '{"mcpServers":{}}\n');
  }
  return file;
}

/** 解析精简启动配置：步骤 lean 优先于工作流 lean，步骤写 false 切回完整环境。返回 null（完整环境）或 { plugins: 保留的插件名 } */
export function resolveLean(step, wf) {
  const v = step?.lean ?? wf?.lean ?? false;
  if (!v) return null;
  return { plugins: Array.isArray(v.plugins) ? v.plugins.map(String) : [] };
}

/** 用户级与项目级设置里的 enabledPlugins 合并结果（后者覆盖前者）：{ 'playwright@市场': true } */
function readEnabledPlugins(def, cwd) {
  const claudeHome = def.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const merged = {};
  for (const f of [path.join(claudeHome, 'settings.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')]) {
    let conf = null;
    try { conf = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; /* 文件不存在或格式错误时没有可关闭的插件 */ }
    Object.assign(merged, conf?.enabledPlugins || {});
  }
  return merged;
}

/** 保留名单（写「插件名」或「插件名@市场」）里没有安装或没有启用的插件去掉并告警，避免提示词声称有、实际没有 */
function keepEnabledPlugins(def, lean, cwd, stepId, warn) {
  if (!lean?.plugins.length || !Array.isArray(def?.leanArgs)) return lean;
  const enabled = Object.entries(readEnabledPlugins(def, cwd)).filter(([, on]) => on).map(([id]) => id);
  const missing = lean.plugins.filter((p) => !enabled.some((id) => id === p || id.split('@')[0] === p));
  if (missing.length) warn(`步骤「${stepId}」要保留的插件 ${missing.join('、')} 没有安装或没有启用，本步按不带该插件运行`);
  return { plugins: lean.plugins.filter((p) => !missing.includes(p)) };
}

/** 生成精简启动用的设置文件：把已配置的插件逐个关闭，保留名单里的插件不写入（沿用用户原设置）；maxToolOutput 限制单次命令输出进入上下文的字符数。返回绝对路径 */
function writeLeanSettings(def, lean, cwd, runDir, maxToolOutput) {
  const enabledPlugins = {};
  for (const id of Object.keys(readEnabledPlugins(def, cwd))) {
    if (!lean.plugins.includes(id) && !lean.plugins.includes(id.split('@')[0])) enabledPlugins[id] = false;
  }
  const file = path.resolve(runDir, `lean-settings${lean.plugins.map((p) => `.${p.replace(/[^\w-]+/g, '_')}`).join('')}.json`);
  fs.writeFileSync(file, JSON.stringify({ enabledPlugins, ...(maxToolOutput ? { bashOutputMaxChars: maxToolOutput } : {}) }, null, 2));
  return file;
}

/** 精简启动参数；工具没有定义 leanArgs（非 claude）或步骤未启用时返回空数组 */
function leanArgsFor(def, info, cwd, runDir, maxToolOutput) {
  if (!info.lean || info.disableTools || !Array.isArray(def.leanArgs)) return [];
  const tpl = info.lean.plugins.length && Array.isArray(def.leanPluginArgs) ? def.leanPluginArgs : def.leanArgs;
  return tpl.map((a) => (a === '{{EMPTY_MCP}}' ? getEmptyMcpConfigFile() : a === '{{LEAN_SETTINGS}}' ? writeLeanSettings(def, info.lean, cwd, runDir, maxToolOutput) : a));
}

async function callOnce(toolId, prompt, env, info) {
  const { cfg, cwd, runDir, dryRun, ui } = env;
  const def = toolDef(cfg, toolId);
  const exe = cfg.detected[toolId]?.path;
  if (!def || !exe) throw new Error(`工具 ${toolId} 不可用，先检测工具`);
  // 文件名带上 loop 轮次和本步第几次调用，避免后一轮覆盖前一轮
  const base = `${info.stepId}.${toolId}${info.iterTag || ''}${env.fileTag}${info.round ? '.r' + info.round : ''}${info.retry ? '.retry' + info.retry : ''}`;
  const promptFile = path.join(runDir, 'prompts', `${base}.md`);   // 记录用
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, prompt);
  // worktree 里的子 agent 只能看到自己的目录，提示词文件放一份到 worktree 里
  let readFile = promptFile;
  if (env.laneDir) {
    readFile = path.join(env.laneDir, '.orcha', 'prompts', `${base}.md`);
    fs.mkdirSync(path.dirname(readFile), { recursive: true });
    fs.writeFileSync(readFile, prompt);
  }
  const instr = fileInstruction(relPath(cwd, readFile)) + '直接输出结果。';
  const dirs = info.disableTools ? [] : (info.dirs || []);
  if (dirs.length && !def.args.includes('{{DIRS}}') && !env.dirWarned.has(toolId)) {
    env.dirWarned.add(toolId);
    ui.event('info', { level: 'warn', text: `${toolId} 不支持授权额外代码目录，只能从提示词得知目录，可能无权访问` });
  }
  const resumeSess = info.resumeSession?.id ? info.resumeSession : null;
  const model = resolveModel(info, env.wf, def, toolId, cfg);
  const disableToolsArgs = (info.disableTools && Array.isArray(def.noToolsArgs)) ? def.noToolsArgs.map((a) => (a === '{{EMPTY_MCP}}' ? getEmptyMcpConfigFile() : a)) : [];
  const args = [...fillArgs(def.args, def, info.mode, def.promptVia === 'arg' ? prompt : instr, dirs, resumeSess?.id || null, null, model), ...disableToolsArgs, ...leanArgsFor(def, info, cwd, runDir, env.wf.maxToolOutput), ...(info.extraArgs || [])];
  const stdin = def.promptVia === 'stdin' ? prompt : null;

  const callId = crypto.randomUUID();
  const runId = path.basename(runDir);
  const stage = info.stage || (info.stepId === '_post' ? 'post-draft' : info.stepId);
  const call = {
    callId,
    stepId: info.stepId, title: info.title, tool: toolId, iter: info.iter || null, round: info.round || 0,
    promptFile, lane: env.laneDir ? relPath(env.rootCwd, env.laneDir) : null, startedAt: new Date().toISOString(),
    resumed: !!resumeSess, sessionGroup: info.sessionGroup || null,
    ...(env.batch?.batchId ? { batchId: env.batch.batchId } : {}),
    ...(env.batch?.groupId ? { groupId: env.batch.groupId } : {}),
    runId,
    attemptId: env.batch?.attemptId || `${runId}:${env.calls.length + 1}`,
    stage,
    ...(model ? { expectedModel: model } : {}),
    ...(info.lean && def.leanArgs ? { lean: info.lean } : {}),
  };
  env.calls.push(call); saveRun(env);
  ui.event('tool-start', { tool: toolId, stepId: info.stepId, lane: call.lane, round: info.round, resumed: call.resumed, sessionId: resumeSess?.id || null, cmd: `${path.basename(exe)} ${short(args)}${stdin != null ? '  < 提示词(stdin)' : ''}`, promptFile });
  if (dryRun) {
    Object.assign(call, { ok: true, ms: 0, dryRun: true }); saveRun(env);
    ui.event('tool-done', { tool: toolId, stepId: info.stepId, ok: true, ms: 0, dryRun: true });
    return { out: `[dry-run] ${toolId} 输出占位`, ok: true, err: '', sessionId: null, cumTokens: null };
  }

  const state = {};
  const hasParser = hasStreamParser(def.stream);
  fs.mkdirSync(path.join(runDir, 'outputs'), { recursive: true });
  // 支持 JSON 事件流的 CLI 留档 *.stream.jsonl；默认过滤思考计数、心跳等无用事件
  const streamFile = hasParser ? path.join(runDir, 'outputs', `${base}.stream.jsonl`) : null;
  const rawLog = streamFile ? fs.createWriteStream(streamFile) : null;
  const fullStreamLog = !!cfg.fullStreamLog;
  const rawExpectModel = info.expectModel
    || (info.role && typeof env.wf.expectModel === 'object' && !Array.isArray(env.wf.expectModel) ? env.wf.expectModel?.[info.role] : null)
    || (typeof env.wf.expectModel === 'object' && !Array.isArray(env.wf.expectModel) ? env.wf.expectModel?.[toolId] : null)
    || (typeof env.wf.expectModel === 'string' || Array.isArray(env.wf.expectModel) ? env.wf.expectModel : null);
  // 用户主动覆盖步骤模型（如弹窗将 impl 升配为 opus）时，用覆盖后的模型替换冲突的旧 expectModel，避免漂移门禁误杀
  const expectModel = (info.modelOverridden && model && rawExpectModel) ? model : rawExpectModel;
  const callAc = new AbortController();
  const onParentAbort = () => callAc.abort(env.signal?.reason || 'user-stop');
  if (env.signal) {
    if (env.signal.aborted) onParentAbort();
    else env.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let driftAborted = false;
  const budget = resolveBudget(info, env.wf);
  // 同一步此前各次调用（瞬态重试、续接）已用的量，本次在其基础上累计，避免每次重试重新给满额度
  const budgetBase = { tokens: info.budgetBase?.tokens || 0, requests: info.budgetBase?.requests || 0 };
  // 本次调用按预算口径已用的量（不含 budgetBase），返回给 callTool 累计
  const budgetUsed = { tokens: 0, requests: 0 };
  let budgetWarned = false;
  let budgetAborted = null;
  const handle = createStreamHandler(def.stream, ui, toolId, info.stepId, state, resumeSess?.cumTokens || null, resumeSess?.cumCost ?? null, {
    expectModel,
    onModelDrift: ({ expected, actual }) => {
      const msg = `[${toolId}] 检测到主会话模型漂移：预期 ${Array.isArray(expected) ? expected.join('/') : expected}，实际 ${actual}`;
      ui.event('info', { level: 'warn', text: msg });
      env.log.push({ step: info.stepId, tool: toolId, modelDrift: { expected, actual }, at: new Date().toISOString() });
      if (unattended(env)) {
        driftAborted = true;
        env.stopReason = 'provider-drift';
        callAc.abort('provider-drift');
      }
    },
    onUsageTick: ({ tokens: callTokens, requests: allRequests, mainRequests }) => {
      if (!budget || budgetAborted) return;
      budgetUsed.tokens = callTokens || 0;
      budgetUsed.requests = (budget.scope === 'main' ? (mainRequests ?? allRequests) : allRequests) || 0;
      const tokens = budgetBase.tokens + budgetUsed.tokens;
      const requests = budgetBase.requests + budgetUsed.requests;
      const tokOver = budget.maxTokens > 0 && tokens > budget.maxTokens;
      const reqOver = budget.maxRequests > 0 && requests > budget.maxRequests;
      if (tokOver || reqOver) {
        budgetAborted = { tokens, requests, maxTokens: budget.maxTokens, maxRequests: budget.maxRequests, scope: budget.scope };
        env.stopReason = 'budget';
        const msg = `[${toolId}] 步骤"${info.title}"超出预算上限（当前 ${tokens} tokens / ${requests} 次${budget.scope === 'main' ? '主会话' : ''}请求，上限 ${budget.maxTokens || '不限'} tokens / ${budget.maxRequests || '不限'} 次），已终止`;
        ui.event('info', { level: 'err', text: msg });
        env.log.push({ step: info.stepId, tool: toolId, budgetExceeded: budgetAborted, at: new Date().toISOString() });
        callAc.abort('budget');
        return;
      }
      const tokNear = (budget.maxTokens > 0 && tokens >= Math.floor(budget.maxTokens * budget.warnRatio)) || (budget.warnTokens > 0 && tokens >= budget.warnTokens);
      const reqNear = (budget.maxRequests > 0 && requests >= Math.ceil(budget.maxRequests * budget.warnRatio)) || (budget.warnRequests > 0 && requests >= budget.warnRequests);
      if (!budgetWarned && (tokNear || reqNear)) {
        budgetWarned = true;
        const msg = `[${toolId}] 步骤"${info.title}"${budget.maxTokens || budget.maxRequests ? '预算接近上限' : '用量偏高（仅提醒，不终止）'}（当前 ${tokens} tokens / ${requests} 次请求，上限 ${budget.maxTokens || '不限'} tokens / ${budget.maxRequests || '不限'} 次）`;
        ui.event('info', { level: 'warn', text: msg });
        env.log.push({ step: info.stepId, tool: toolId, budgetWarn: { tokens, requests, maxTokens: budget.maxTokens, maxRequests: budget.maxRequests }, at: new Date().toISOString() });
      }
    },
  });
  const onLine = rawLog
    ? (stream, line) => {
      if (stream === 'stderr') rawLog.write(JSON.stringify({ orcha_stderr: line }) + '\n');
      else if (fullStreamLog || !isNoisyStreamEvent(line)) rawLog.write(line + '\n');
      handle(stream, line);
    }
    : handle;
  const t0 = Date.now();
  const hb = setInterval(() => saveRun(env), 60000);
  hb.unref?.();
  const res = await runStreaming(exe, args, {
    stdin, cwd, onLine, signal: callAc.signal, cliSigint: env.cli, env: def.env,
    timeoutMs: (info.timeoutMin ?? cfg.defaultTimeoutMin) * 60000,
  }).finally(() => {
    clearInterval(hb);
    env.signal?.removeEventListener('abort', onParentAbort);
    return rawLog && new Promise((r) => rawLog.end(r));
  });
  if (env.signal?.aborted) {
    const rsn = typeof env.signal.reason === 'string' && env.signal.reason ? env.signal.reason : 'user-stop';
    env.stopReason ||= rsn;
    throw new Error('已停止');
  }
  const ms = Date.now() - t0;
  const out = (hasParser ? state.result ?? '' : res.stdout).trim();
  const outFile = path.join(runDir, 'outputs', `${base}.md`);
  fs.writeFileSync(outFile, out);
  const ok = !driftAborted && !budgetAborted && !res.timedOut && res.code === 0 && !state.isError && !!out;
  const sessionId = state.sessionId || resumeSess?.id || null;
  // 中断无 result 且流内 assistant.usage 全为 0 时（如部分代理），尝试从 Claude 会话 jsonl 回填
  if (!state.tokens && sessionId && def.stream === 'claude-json') {
    // 续接会话时 jsonl 含此前各次调用的用量，只取本次调用开始（留 2 秒时钟余量）之后的消息
    const fb = readClaudeSessionUsage(cwd, sessionId, undefined, { sinceMs: t0 - 2000 });
    if (fb) { state.tokens = fb; state.partial = true; }
  }
  const models = state.models && Object.keys(state.models).length ? state.models : undefined;
  const actualModel = models ? Object.keys(models)[0] : (model || null);
  const costSource = state.cost != null ? (state.costSource || 'provider') : 'unknown';
  Object.assign(call, {
    outFile, streamFile, ok, ms,
    cost: state.cost ?? null, costSource,
    tokens: state.tokens ?? null,
    ...(state.rawUsage ? { rawUsage: state.rawUsage } : {}),
    ...(state.modelBreakdown ? { modelBreakdown: state.modelBreakdown } : {}),
    ...(actualModel ? { actualModel } : {}),
    ...(state.requests ? { requests: state.requests } : {}),
    ...(state.mainRequests ? { mainRequests: state.mainRequests } : {}),
    ...(state.peakContext ? { peakContext: state.peakContext } : {}),
    ...(state.toolOutputs ? { toolOutputs: state.toolOutputs } : {}),
    ...(state.partial ? { partial: true } : {}),
    ...(models ? { models } : {}),
    ...(state.modelDrift ? { modelDrift: state.modelDrift } : {}),
    ...(budgetAborted ? { budgetExceeded: budgetAborted } : {}),
    sessionId, timedOut: res.timedOut,
  }); saveRun(env);
  ui.event('tool-done', { tool: toolId, stepId: info.stepId, ok, ms, code: res.code, timedOut: res.timedOut, cost: state.cost ?? null, costSource, tokens: state.tokens ?? null, sessionId, resumed: call.resumed, outFile });
  recordStat({
    callId,
    batchId: env.batch?.batchId || null,
    groupId: env.batch?.groupId || null,
    runId,
    attemptId: call.attemptId,
    stage,
    workflow: env.wfName, step: info.stepId, role: info.role, tool: toolId, model: model || null, actualModel,
    kind: 'headless', mode: info.mode, round: info.round || 0, ms, ok, code: res.code, timedOut: res.timedOut, outChars: out.length,
    costUsd: state.cost ?? null, costSource, partial: !!state.partial,
    tokensIn: state.tokens?.in ?? null, tokensCacheRead: state.tokens?.cacheRead ?? null, tokensOut: state.tokens?.out ?? null, tokensTotal: state.tokens?.total ?? null,
    rawUsage: state.rawUsage || null,
    requests: state.requests ?? null, mainRequests: state.mainRequests ?? null,
    peakContext: state.peakContext ?? null, toolOutputs: state.toolOutputs || null,
    resumed: call.resumed,
  });
  if (driftAborted) {
    const d = state.modelDrift || {};
    throw Object.assign(new Error(`主会话模型漂移：预期 ${Array.isArray(d.expected) ? d.expected.join('/') : d.expected}，实际 ${d.actual}`), { stopReason: 'provider-drift' });
  }
  if (budgetAborted) {
    // 附带会话与用量：callTool 据此续接同一会话强制交卷（budget.wrapUp）
    throw Object.assign(new Error(`步骤"${info.title}"超出预算上限（${budgetAborted.tokens}/${budgetAborted.maxTokens || '不限'} tokens，${budgetAborted.requests}/${budgetAborted.maxRequests || '不限'} 次请求）`), {
      stopReason: 'budget', sessionId, cumTokens: state.cumTokens || resumeSess?.cumTokens || null, cumCost: state.cumCost ?? resumeSess?.cumCost ?? null, wrapUp: !!budget?.wrapUp, budgetUsed,
    });
  }
  const err = res.timedOut ? '超时' : state.isError ? (state.errorText || out || (res.stderr || '').trim()) : (res.stderr || '').trim() || (res.code !== 0 ? `退出码 ${res.code}` : '');
  return { out, ok, err, sessionId, cumTokens: state.cumTokens || resumeSess?.cumTokens || null, cumCost: state.cumCost ?? resumeSess?.cumCost ?? null, budgetUsed };
}

// 并行子 agent 同时提问时，排队一个一个问你
function withLock(env, fn) { const r = env.askQ.p.then(fn); env.askQ.p = r.catch(() => {}); return r; }

/** 改代码的子 agent：提交/分支/Jira 由 orcha 统一收尾，别自己做，并用 [[JIRA]] 清单交代处理了哪些单子（postrun.js 读取） */
function postRules(env, info) {
  const { push, jira } = env.post || {};
  const bp = resolveBranchPlan(env);
  if (env.dryRun || info.mode !== 'edit' || info.docsOnly || info.stepId === '_post') return '';
  const actions = [bp.enabled && '管理需求分支', push ? '本地提交并推送本次改动' : '本地提交本次改动', jira && '回写 Jira 并流转状态'].filter(Boolean).join('、');
  const lines = ['', '', '---', `【完成后的收尾】工作流由 orcha 统一${actions}：`];
  if (bp.enabled) lines.push(`- 不要自己切换或新建 git 分支（orcha 会统一管理需求分支${bp.branch ? `：${bp.branch}` : ''}）；`);
  lines.push('- 不要自己 git commit / push；');
  if (jira) lines.push(
    '- 不要自己回写或流转 Jira；',
    env.batch?.whitelistKeys?.length
      ? `- 本组仅允许标注白名单内的 Jira 编号（${env.batch.whitelistKeys.join('、')}），在最终回复末尾逐个列出状态：`
      : env.handoff?.targetKeys?.length
        ? `- 本次增量修改仅针对以下 Jira 单号（${env.handoff.targetKeys.join('、')}），不要处理原需求中的其它单号；请在最终回复末尾列出该单状态：`
        : '- 如果本次处理了 Jira 单子（包括你自己查询到的），在最终回复末尾按下面的格式逐个列出，只有「已修复」的单子会被回写：',
    '[[JIRA]]', '<编号> 已修复', '<编号> 未修复：一句话原因', '<编号> 未处理：一句话原因', '[[/JIRA]]',
    '  没有处理任何 Jira 单子就不要输出这一段。');
  return lines.join('\n');
}

/** T2.3 识别限额报错（如 GLM 5小时限额 429/1308）并按 +08:00 解析重置时间 */
export function parseQuotaError(text) {
  const s = String(text || '');
  const isQuota = /\b429\b|\[1308\]|使用上限|限额将在|rate.?limit|quota.?exceeded/i.test(s);
  if (!isQuota) return { isQuota: false, resetAtMs: null };
  const m = s.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  const resetAtMs = m ? Date.parse(`${m[1]}T${m[2]}+08:00`) : null;
  return { isQuota: true, resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null };
}

/** 识别接口临时故障（网关 5xx、账号池暂无可用账号、服务过载、网络抖动），这类失败应等待后续接原会话，而不是让步骤失败后从零重跑 */
export function isTransientError(text) {
  const s = String(text || '');
  return /API Error:\s*5\d\d|\b(?:500|502|503|504|529)\b[^\n]{0,40}(?:error|unavailable|gateway|overload|timeout)|No available accounts|overloaded_error|Service Unavailable|Bad Gateway|Gateway Time-?out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed/i.test(s);
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已停止'));
    const onAbort = () => { clearTimeout(t); reject(new Error('已停止')); };
    // 不 unref：这是运行依赖的等待（限额/临时故障退避），等待期间没有子进程时也必须保持进程存活；停止走 signal 中断
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function fmtHHmm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function callTool(toolId, basePrompt, env, info) {
  const def = toolDef(env.cfg, toolId);
  const resumable = canResume(def);
  const useAsk = !unattended(env) && (info.ask ?? env.wf.askUser ?? true);
  const dirs = info.dirs || env.dirs;
  info = { ...info, lean: keepEnabledPlugins(def, info.lean, env.cwd, info.stepId, (text) => env.ui.event('info', { level: 'warn', text })) };
  const hRules = headlessRulesFor(env, def, info);
  const quietSuffix = env.quiet ? QUIET_RULES : env.autoApprove ? AUTO_QUIET_RULES : (useAsk ? ASK_PROTOCOL : '');
  const suffix = hRules + quietSuffix;
  const fullPrompt = basePrompt + dirsNote(dirs, env) + postRules(env, info) + suffix;
  const stepKey = `step:${info.stepId}:${toolId}`;
  const groupKey = info.sessionGroup ? `group:${info.sessionGroup}` : null;
  const cwdId = dirKey(env.cwd);
  env.sessions ||= {};

  // 初始可续接会话：仅限「显式跨步绑定 session 组」或「同一步被拍板打回重做」；跨阶段默认全新会话
  const matchSess = (k) => {
    const s = k && env.sessions[k];
    return s && s.id && s.tool === toolId && s.cwd === cwdId ? s : null;
  };
  let curSess = resumable ? (matchSess(groupKey) || (info.isRedo ? matchSess(stepKey) : null)) : null;
  // 本次调用实际拿到的会话：步骤中途抛错（503 重试用尽/超时/停止）时据此打中断标记，续跑时续接而不是从零重来
  let savedThisCall = null;
  const saveSess = (sessionId, cumTokens, cumCost) => {
    if (!sessionId) return;
    curSess = { id: sessionId, tool: toolId, cwd: cwdId, cumTokens: cumTokens || null, cumCost: cumCost ?? null };
    savedThisCall = curSess;
    env.sessions[stepKey] = curSess;
    if (groupKey) env.sessions[groupKey] = curSess;
    saveRun(env);
  };
  const dropSess = () => {
    curSess = null;
    delete env.sessions[stepKey];
    if (groupKey) delete env.sessions[groupKey];
    saveRun(env);
  };

  const qa = [];
  // 两种自动重跑各一次：输出不合格（带提醒重跑）、自动执行阶段的执行失败；另加一次续接失败兜底、限额等待重试与技能确认门两段式派发
  let retry = 0, retriedBad = false, retriedFail = false, resumeFallbackTried = false, quotaRetries = 0, transientRetries = 0, skillGateDispatched = false;
  let note = '', badReason = '', modeHint = info.isRedo ? 'redo' : 'start', skillGateAuth = '';
  // 预算按步累计（同一步的瞬态重试、续接共用一份额度）；wrapUp 交卷只做一次
  const budgetBase = { tokens: 0, requests: 0 };
  let wrapUpTried = false, inWrapUp = false;
  // 续跑：本步上次中断留下的会话优先续接（已做的探索与改动都在会话里），续接失败会走下面的开新会话兜底
  let interruptedReason = '';
  const intr = resumable && env.resumedRun ? matchSess(stepKey) : null;
  if (intr?.interrupted && (!curSess || curSess.id === intr.id)) {
    curSess = intr;
    interruptedReason = intr.interrupted.reason || '';
    delete intr.interrupted;
    modeHint = 'continue';
  }
  try {
  for (let round = 0; ; round++) {
    const useResume = resumable && !!curSess?.id;
    let sendPrompt;
    if (!useResume) {
      sendPrompt = fullPrompt + note + (skillGateAuth ? `\n\n${skillGateAuth}` : '') + (qa.length ? `\n\n【需求方已回答的问题】\n${qa.join('\n\n')}` : '');
    } else if (modeHint === 'skill-gate') {
      sendPrompt = `${skillGateAuth}${postRules(env, info)}${suffix}`;
    } else if (modeHint === 'budget-wrapup') {
      sendPrompt = `预算已用尽：立即按要求的输出格式给出已有结论，不得再调用任何工具。${HEADLESS_RULES}`;
    } else if (modeHint === 'quota') {
      sendPrompt = `刚才触发了接口限额，现在限额已恢复。请从上次中断处继续完成当前任务，输出完整交付物。${suffix}`;
    } else if (modeHint === 'transient') {
      sendPrompt = `刚才接口临时故障导致中断，现在已恢复。请从上次中断处继续完成当前任务（已做的改动保留在工作区，不要重做），输出完整交付物。${suffix}`;
    } else if (modeHint === 'continue') {
      sendPrompt = `上次执行在中途中断${interruptedReason ? `（${interruptedReason}）` : ''}，你已完成的改动保留在工作区。请先核对已有改动，再从中断处继续完成当前任务，输出完整交付物。${postRules(env, info)}${suffix}`;
    } else if (modeHint === 'ask') {
      sendPrompt = `【需求方已回答的问题】\n${qa[qa.length - 1]}\n\n请基于以上回答继续完成当前任务，输出完整交付物。${suffix}`;
    } else if (modeHint === 'bad') {
      sendPrompt = `【注意】你上一次的最终回复不合格（${badReason}）。请直接输出完整的交付物本身。${HEADLESS_RULES}`;
    } else if (modeHint === 'redo' && info.redoFeedback) {
      sendPrompt = `需求方对上一版提出了以下修改意见，请在此基础上修订并输出完整结果：\n\n${info.redoFeedback}${postRules(env, info)}${suffix}`;
    } else {
      // 跨步显式绑定或无修改意见的重做：发送本步自己的提示词
      sendPrompt = fullPrompt;
    }

    let res;
    try {
      res = await callOnce(toolId, sendPrompt, env, {
        ...info, dirs, round, retry, resumeSession: useResume ? curSess : null,
        // 交卷轮单独给 5 次主会话请求，从 0 计数，不叠加本步累计基数
        ...(inWrapUp ? { budget: { maxRequests: 5, scope: 'main' }, maxTokens: null, maxRequests: null, budgetBase: null } : { budgetBase }),
      });
    } catch (e) {
      // 超限的这次调用也计入本步累计，交卷后若本步再有后续调用不会重新拿到满额度
      if (e?.budgetUsed && !inWrapUp) { budgetBase.tokens += e.budgetUsed.tokens; budgetBase.requests += e.budgetUsed.requests; }
      // 预算超限且步骤允许强制交卷：续接同一会话要求立即输出已有结论（只做一次）
      if (e?.stopReason === 'budget' && e.wrapUp && !inWrapUp && !wrapUpTried && resumable && e.sessionId) {
        wrapUpTried = true; inWrapUp = true;
        delete env.stopReason;
        saveSess(e.sessionId, e.cumTokens, e.cumCost);
        modeHint = 'budget-wrapup';
        env.ui.event('info', { level: 'warn', text: `[${toolId}] 步骤"${info.title}"预算用尽，续接同一会话要求立即交卷` });
        env.log.push({ step: info.stepId, tool: toolId, budgetWrapUp: 'start', at: new Date().toISOString() });
        saveRun(env);
        retry++; round--; continue;
      }
      throw e;
    }
    const { out, ok: ran, err, sessionId, cumTokens, cumCost, budgetUsed } = res;
    if (budgetUsed && !inWrapUp) { budgetBase.tokens += budgetUsed.tokens; budgetBase.requests += budgetUsed.requests; }
    // 失败时也保存已拿到的会话 ID，避免限额等待后丢失会话
    if (sessionId) saveSess(sessionId, cumTokens, cumCost);
    // 交卷轮失败（续接失败/报错）：不开新会话，按原预算超限失败处理
    if (inWrapUp && !ran) {
      env.stopReason = 'budget';
      env.log.push({ step: info.stepId, tool: toolId, budgetWrapUp: 'failed', failed: (err || '无输出').slice(0, 300), at: new Date().toISOString() });
      throw Object.assign(new Error(`步骤"${info.title}"超出预算上限，强制交卷失败：${(err || out || '无输出').slice(-300)}`), { stopReason: 'budget' });
    }
    if (inWrapUp) {
      inWrapUp = false;
      env.log.push({ step: info.stepId, tool: toolId, budgetWrapUp: 'done', at: new Date().toISOString() });
    }

    // T2.3 限额判断放在续接兜底之前：否则会立刻开新会话再撞一次 429
    // 本次失败是否为接口临时故障（与下方退避重试条件一致）：重试用尽时据此保留原会话，不走开新会话兜底
    let lastTransient = false;
    if (!ran) {
      const q = parseQuotaError(`${err || ''}\n${out || ''}`);
      const maxQuotaRetries = env.cfg?.maxQuotaRetries ?? 5;
      if (q.isQuota && quotaRetries < maxQuotaRetries) {
        const baseBackoff = env.cfg?.quotaBackoffMs ?? 30000;
        const maxBackoff = env.cfg?.quotaMaxBackoffMs ?? 30 * 60000;
        const waitMs = q.resetAtMs != null
          ? Math.max(0, q.resetAtMs - Date.now() + (env.cfg?.quotaBufferMs ?? 2000))
          : Math.min(maxBackoff, baseBackoff * (2 ** quotaRetries));
        // 周/月限额等长时间重置：超过等待上限不再干等（会长时间占住并发与批次），停止并记 stopReason='quota'，到点后可续跑
        const maxWaitMs = (env.cfg?.quotaMaxWaitMin ?? 60) * 60000;
        if (waitMs > maxWaitMs) {
          const resetText = new Date(Date.now() + waitMs).toLocaleString('zh-CN', { hour12: false });
          const keepWaiting = !unattended(env) && await withLock(env, () => env.ui.choose?.({
            question: `[${toolId}] 触发限额，将在 ${resetText} 重置（需等待约 ${Math.ceil(waitMs / 3600000)} 小时，超过等待上限 ${Math.round(maxWaitMs / 60000)} 分钟）`,
            options: [{ key: 's', label: '停止，到点后从记录页继续执行' }, { key: 'w', label: '一直等待到重置后继续' }], stepId: info.stepId,
          })) === 'w';
          if (!keepWaiting) {
            env.log.push({ step: info.stepId, tool: toolId, quotaStop: true, resetAt: new Date(Date.now() + waitMs).toISOString(), at: new Date().toISOString() });
            throw Object.assign(new Error(`[${toolId}] 触发限额，将在 ${resetText} 重置，超过等待上限 ${Math.round(maxWaitMs / 60000)} 分钟，已停止（到点后可继续执行）`), { stopReason: 'quota' });
          }
        }
        quotaRetries++;
        const untilMs = Date.now() + waitMs;
        const hhmm = fmtHHmm(untilMs);
        const waitText = `限额等待至 ${hhmm}`;
        env.ui.event('quota-wait', { tool: toolId, stepId: info.stepId, until: new Date(untilMs).toISOString(), text: waitText });
        env.ui.event('info', { level: 'warn', text: `[${toolId}] 触发限额，${waitText}（等待 ${Math.ceil(waitMs / 1000)}s 后复用同一会话重试）` });
        env.log.push({ step: info.stepId, tool: toolId, quotaWaitUntil: new Date(untilMs).toISOString(), waitMs, at: new Date().toISOString() });
        saveRun(env);
        await sleepAbortable(waitMs, env.signal);
        env.ui.event('quota-wait', { tool: toolId, stepId: info.stepId, until: null, text: '' });
        modeHint = curSess?.id ? 'quota' : 'start';
        retry++; round--; continue;
      }
      // 接口临时故障（如网关 503 No available accounts）：退避等待后续接原会话，避免整步从零重跑浪费已消耗的 token
      const maxTransient = env.cfg?.maxTransientRetries ?? 3;
      // 只看报错本身（流式工具的错误文本 / stderr）和很短的输出，避免把测试日志里的 ECONNREFUSED 等误判为接口故障；自身超时不算
      const transientText = `${err || ''}\n${String(out || '').length <= 2000 ? out : ''}`;
      lastTransient = !q.isQuota && err !== '超时' && isTransientError(transientText);
      if (lastTransient && transientRetries < maxTransient) {
        const waitMs = Math.min(env.cfg?.transientMaxBackoffMs ?? 10 * 60000, (env.cfg?.transientBackoffMs ?? 60000) * (2 ** transientRetries));
        transientRetries++;
        const brief = (err || out || '').replace(/\s+/g, ' ').slice(0, 160);
        env.ui.event('info', { level: 'warn', text: `[${toolId}] 接口临时故障（${brief}），${Math.ceil(waitMs / 1000)}s 后${curSess?.id ? '续接原会话' : '重新执行'}（第 ${transientRetries}/${maxTransient} 次）` });
        env.log.push({ step: info.stepId, tool: toolId, transient: brief, waitMs, resume: !!curSess?.id, at: new Date().toISOString() });
        saveRun(env);
        await sleepAbortable(waitMs, env.signal);
        modeHint = curSess?.id ? 'transient' : 'start';
        retry++; round--; continue;
      }
    }

    // 续接已有会话失败时，自动丢弃坏会话并用完整提示词开新会话重试一次，绝不让流程挂掉
    // 接口临时故障重试用尽时不丢原会话：会话本身没坏，开新会话只会从零重跑
    if (!ran && useResume && !resumeFallbackTried && !lastTransient) {
      resumeFallbackTried = true;
      dropSess();
      env.ui.event('info', { level: 'warn', text: `[${toolId}] 续接会话失败（${(err || '未知错误').slice(0, 160)}），改用新会话重新执行` });
      env.log.push({ step: info.stepId, tool: toolId, failed: err || '续接会话失败', decision: 'resume-fallback', at: new Date().toISOString() });
      retry++; round--; continue;
    }

    const asked = useAsk && out.match(/\[\[ASK\]\]([\s\S]*?)(\[\[\/ASK\]\]|$)/);
    // 输出校验：dry-run 和提问不算交付物，不校验
    const bad = !env.dryRun && ran && !asked ? checkExpect(info.expect, out) : '';
    const ok = ran && !bad;
    if (!ok) {
      // 子 agent 失败（报错/超时/无输出/输出不合格）不能把它当成结果继续往下传
      const why = bad || (err || out || '无输出').slice(-300);
      env.ui.event('info', { level: 'err', text: `[${toolId}] ${bad ? '输出不合格' : '执行失败'}：${why}` });
      // 临时故障重试用尽：无人值守（含 autoAfter 之后的自动执行阶段）直接终止，由 catch 给原会话打中断标记，续跑时续接
      if (lastTransient && unattended(env)) {
        env.log.push({ step: info.stepId, tool: toolId, failed: why, decision: 'transient-exhausted', at: new Date().toISOString() });
        throw new Error(`${toolId} 在步骤"${info.title}"执行失败：接口临时故障重试已用尽：${why}`);
      }
      // 进程异常/超时不保留坏会话，格式不合格则保留会话以便续接纠偏；临时故障保留原会话以便重试时续接
      if (!ran && !lastTransient) curSess = null;
      if (bad ? !retriedBad : env.quiet && !retriedFail) {
        if (bad) { retriedBad = true; badReason = bad; modeHint = 'bad'; note = `\n\n【注意】你上一次的最终回复不合格（${bad}）。这次必须在最终回复里输出完整的交付物本身。`; }
        else { retriedFail = true; modeHint = 'start'; }
        env.log.push({ step: info.stepId, tool: toolId, failed: why, decision: 'auto-retry', at: new Date().toISOString() });
        retry++; round--; continue;
      }
      if (env.autoApprove) throw new Error(`${toolId} 在步骤"${info.title}"执行失败：${why}`);
      const a = await withLock(env, () => env.ui.choose({
        question: `${toolId} 在步骤"${info.title}"${bad ? '输出不合格' : '执行失败'}：${why}`,
        options: [{ key: 'r', label: '重试' }, { key: 'c', label: '忽略，把这次输出当作结果继续' }, { key: 'n', label: '终止' }], stepId: info.stepId,
      }));
      env.log.push({ step: info.stepId, tool: toolId, failed: why, decision: a, at: new Date().toISOString() });
      saveRun(env);
      if (a === 'n') throw new Error('已被你终止');
      if (a === 'r') { if (bad) { badReason = bad; modeHint = 'bad'; } else { modeHint = lastTransient && curSess?.id ? 'transient' : 'start'; } retry++; round--; continue; }
      return out;
    }
    if (!asked) {
      // T2.5 无人值守两段式派发：检测到技能确认门停止标志（如 bug-fix 3.1 等待用户确认 + T2/T3 选项）时，提取推荐选项并带授权重派一次
      if (env.autoApprove && !info.internal && !skillGateDispatched && info.skillGate !== false) {
        const gate = detectSkillConfirmGate(out);
        if (gate.hit) {
          skillGateDispatched = true;
          skillGateAuth = `用户已选定 ${gate.choice}（由 orcha 无人值守按推荐授权）。请基于该授权继续执行并完成全部修改与验证，在交付说明及产物（如 T4）中写明授权来源为“orcha 无人值守按推荐授权”及所选选项「${gate.choice}」。`;
          modeHint = 'skill-gate';
          env.ui.event('info', { level: 'info', text: `[${toolId}] 检测到技能确认门，无人值守按推荐选项「${gate.choice}」重新派发` });
          env.log.push({ step: info.stepId, tool: toolId, skillGateChoice: gate.choice, decision: 'auto-authorize', at: new Date().toISOString() });
          saveRun(env);
          continue;
        }
      }
      return out;
    }
    const questions = asked[1].trim();
    modeHint = 'ask';
    if (env.autoApprove || round >= (info.maxAsks ?? 5)) {
      qa.push('需求方让你按自己的推荐方案决定，不要再提问。');
      env.ui.event('info', { level: 'dim', text: `[${toolId}] 有提问，按它的推荐继续` });
      continue;
    }
    const ans = (await withLock(env, () => env.ui.answer({ tool: toolId, stepId: info.stepId, questions }))).trim();
    qa.push(ans.toLowerCase() === 'auto'
      ? `问题：\n${questions}\n回答：需求方让你按你的推荐决定，不要再提问。`
      : `问题：\n${questions}\n回答：${ans}`);
    env.log.push({ step: info.stepId, tool: toolId, asked: questions, answer: ans, at: new Date().toISOString() });
    saveRun(env);
  }
  } catch (e) {
    // 步骤中途失败/停止：给本次调用拿到的会话打中断标记，续跑这一步时续接它
    const s = env.sessions[stepKey];
    // 预算超限/模型漂移是主动终止，续接只会立刻再撞，不打中断标记
    if (savedThisCall?.id && s?.id === savedThisCall.id && !['budget', 'provider-drift'].includes(e?.stopReason)) {
      env.sessions[stepKey] = { ...s, interrupted: { at: new Date().toISOString(), reason: String(e?.message || e).replace(/\s+/g, ' ').slice(0, 200) } };
      saveRun(env);
    }
    throw e;
  }
}

// ───────── 前台子 agent（交互 TUI） ─────────
function newestMatch(cwd, pattern, sinceMs) {
  const abs = path.resolve(cwd, pattern);
  const dir = path.dirname(abs);
  const re = new RegExp('^' + path.basename(abs).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  if (!fs.existsSync(dir)) return null;
  const hits = fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f))
    .map((f) => ({ f, t: fs.statSync(f).mtimeMs })).filter((x) => x.t >= sinceMs).sort((a, b) => b.t - a.t);
  return hits[0]?.f ?? null;
}

async function runInteractiveStep(step, ctx, env) {
  const { cfg, cwd, runDir, dryRun, wf, ui } = env;
  if (env.autoApprove && !dryRun) {
    ui.event('info', { level: 'warn', text: `无人值守模式：跳过需要你直接对话的步骤"${step.title || step.id}"，后续步骤以需求和素材为准` });
    return '';
  }
  const toolId = resolveTool(step.tool || step.role, wf, cfg, (t) => ui.event('info', { level: 'warn', text: t }));
  const def = toolDef(cfg, toolId);
  const exe = cfg.detected[toolId]?.path;
  if (!def?.interactiveArgs) throw new Error(`${toolId} 未配置 interactiveArgs`);
  const tag = iterTag(ctx) + env.fileTag;
  const outFile = path.join(runDir, 'outputs', `${step.id}.${toolId}${tag}.md`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const outRel = relPath(cwd, outFile);
  const dirs = uniqDirs([...env.dirs, ...resolveDirs(step.dirs, env.rootCwd, ctx)]);
  const body = stepPrompt(step, { ...ctx, outFile: outRel }) + dirsNote(dirs, env);
  const tail = step.output ? '' : `\n\n【完成约定】当需求方确认没有问题后，把最终结果完整写入文件 ${outRel}，然后提醒需求方输入 /exit 退出，主控会继续后续流程。`;
  const promptFile = path.join(runDir, 'prompts', `${step.id}.${toolId}${tag}.md`);
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, body + tail);
  // 以 / 开头（斜杠命令/skill，如 /deep-interview）必须直接作为首条消息；否则让它读提示词文件
  const direct = step.promptAs === 'direct' || body.trimStart().startsWith('/');
  const first = direct ? (body + tail).replace(/\s*\n\s*/g, ' ') : fileInstruction(relPath(cwd, promptFile));
  const useSessionId = Array.isArray(def.sessionIdArgs) && def.sessionIdArgs.length > 0 && def.interactiveArgs.includes('{{SESSION_ID}}');
  const model = resolveModel({ role: step.role, model: step.model }, wf, def, toolId);

  if (step.output == null && env.laneDir) throw new Error('worktree 并行组里不能放 interactive 步骤');
  if (dryRun) {
    const sid = useSessionId ? crypto.randomUUID() : null;
    const args = [...fillArgs(def.interactiveArgs, def, step.mode || 'read', first, dirs, null, sid, model), ...(step.args || [])];
    ui.event('tool-start', { tool: toolId, stepId: step.id, interactive: true, sessionId: sid, cmd: `${path.basename(exe)} ${short(args)}` });
    ui.event('tool-done', { tool: toolId, stepId: step.id, ok: true, ms: 0, dryRun: true, sessionId: sid });
    return `[dry-run] ${toolId} 交互结果占位`;
  }
  for (;;) {
    // 每次进入交互步（包括"重新进入"）都生成新的 UUID，用于事后只读回填用量
    const sid = useSessionId ? crypto.randomUUID() : null;
    const args = [...fillArgs(def.interactiveArgs, def, step.mode || 'read', first, dirs, null, sid, model), ...(step.args || [])];
    const t0 = Date.now();
    ui.event('tool-start', { tool: toolId, stepId: step.id, interactive: true, sessionId: sid, cmd: `${path.basename(exe)} ${short(args)}`, promptFile });
    const code = await ui.interactive({ tool: toolId, name: def.name, exe, args, cwd, promptFile, signal: env.signal });
    if (env.signal?.aborted) throw new Error('已停止');
    const ms = Date.now() - t0;
    const found = step.output ? newestMatch(cwd, render(step.output, ctx), t0 - 1000) : fs.existsSync(outFile) ? outFile : null;
    let tokens = null;
    if (sid && def.stream === 'claude-json') {
      tokens = readClaudeSessionUsage(cwd, sid);
      if (!tokens) env.log.push({ step: step.id, tool: toolId, note: `未找到交互会话用量文件（sessionId=${sid}），已跳过回填`, at: new Date().toISOString() });
    }
    env.calls.push({ stepId: step.id, title: step.title || step.id, tool: toolId, interactive: true, sessionId: sid, tokens, promptFile, outFile: found, ok: !!found, ms, startedAt: new Date(t0).toISOString() });
    saveRun(env);
    ui.event('tool-done', { tool: toolId, stepId: step.id, ok: !!found, ms, interactive: true, sessionId: sid, tokens, outFile: found });
    recordStat({
      workflow: env.wfName, step: step.id, role: step.role, tool: toolId, kind: 'interactive', ms, ok: !!found, code,
      tokensIn: tokens?.in ?? null, tokensCacheRead: tokens?.cacheRead ?? null, tokensOut: tokens?.out ?? null, tokensTotal: tokens?.total ?? null,
    });
    if (found) {
      ui.event('info', { level: 'ok', text: `收集到结果：${relPath(cwd, found)}` });
      const text = fs.readFileSync(found, 'utf8');
      if (found !== outFile) fs.writeFileSync(outFile, text);
      return text;
    }
    const a = await ui.choose({
      question: `没有找到 ${def.name} 的结果文件`,
      options: [{ key: 'r', label: '重新进入' }, { key: 'p', label: '手动指定文件' }, { key: 's', label: '跳过（结果为空）' }, { key: 'n', label: '终止' }],
    });
    if (a === 'n') throw new Error('已被你终止');
    if (a === 's') return '';
    if (a === 'p') {
      const f = await ui.pickFile({ title: '选择结果文件', cwd });
      if (f && fs.existsSync(path.resolve(cwd, f))) return fs.readFileSync(path.resolve(cwd, f), 'utf8');
      ui.event('info', { level: 'err', text: '文件不存在' });
    }
  }
}

// ───────── worktree 隔离并行组 ─────────
async function runIsolatedGroup(step, ctx, env, depth) {
  const { ui } = env;
  const warn = (t) => ui.event('info', { level: 'warn', text: t });
  // 先判断条件，跳过的分支不建 worktree
  const lanes = [];
  for (const sub of step.steps) {
    if ((sub.type || 'agent') !== 'agent') throw new Error(`worktree 并行组 ${step.id} 里只能放 agent 步骤（${sub.id} 是 ${sub.type}）`);
    ui.event('step', { stepId: sub.id, title: sub.title || sub.id, type: 'agent', depth: depth + 1, lane: true });
    if (await checkWhen(sub, ctx, env)) lanes.push({ step: sub });
    else env.log.push({ step: sub.id, skipped: true });
  }
  if (!lanes.length) return;
  if (env.dryRun || !G.isRepo(env.cwd)) {
    if (!env.dryRun) warn('当前项目不是 git 仓库，无法用 worktree 隔离，改为依次执行');
    for (const l of lanes) await runOne(l.step, ctx, env, depth + 1);
    return;
  }
  G.ensureExcluded(env.cwd);
  const base = G.snapshot(env.cwd, `orcha: ${step.id} 的起点`);
  // 续跑时带上 .c<N>，避免和上次保留下来的 worktree/分支重名
  const runTag = path.basename(env.runDir) + env.fileTag;
  const wtRoot = path.join(env.cwd, '.orcha', 'worktrees', runTag);
  const keep = [];
  try {
    for (const l of lanes) {
      l.branch = `orcha/${runTag}/${l.step.id}`;
      l.dir = path.join(wtRoot, l.step.id);
      G.addWorktree(env.cwd, l.dir, l.branch, base);
      // 需求素材也带进 worktree（同样的相对路径）
      const inputsDir = path.join(env.runDir, 'inputs');
      if (fs.existsSync(inputsDir)) fs.cpSync(inputsDir, path.join(l.dir, relPath(env.cwd, inputsDir)), { recursive: true });
    }
    ui.event('info', { level: 'info', text: `已创建 ${lanes.length} 个独立 worktree，并行执行：${lanes.map((l) => l.step.title || l.step.id).join('、')}` });

    const results = await Promise.allSettled(lanes.map((l) =>
      runOne(l.step, ctx, { ...env, cwd: l.dir, laneDir: l.dir }, depth + 1, true)));
    if (env.signal?.aborted) throw new Error('已停止');
    const failed = lanes.filter((_, k) => results[k].status === 'rejected');
    for (const l of failed) {
      const msg = results[lanes.indexOf(l)].reason?.message;
      ui.event('step-done', { stepId: l.step.id, status: 'failed' });
      ui.event('info', { level: 'err', text: `${l.step.title || l.step.id} 失败：${msg}` });
    }
    if (failed.length) {
      // 限额暂停 / 预算超限 / 模型漂移属于整次运行的停止原因：不能按普通失败只合并成功部分，保留 worktree 并原样上抛
      const fatal = failed.map((l) => results[lanes.indexOf(l)].reason).find((e) => ['quota', 'budget', 'provider-drift'].includes(e?.stopReason));
      if (fatal) { keep.push(...lanes); throw fatal; }
      const a = env.autoApprove ? 'c' : await ui.choose({ question: `${failed.length} 个并行步骤失败`, options: [{ key: 'c', label: '只合并成功的部分，继续' }, { key: 'n', label: '终止（保留 worktree 供检查）' }], stepId: step.id });
      if (a === 'n') { keep.push(...lanes); throw new Error('已被你终止'); }
    }
    const ok = lanes.filter((l) => !failed.includes(l));
    for (const l of ok) l.changed = G.commitAll(l.dir, `orcha: ${l.step.title || l.step.id}`);
    const changed = ok.filter((l) => l.changed);
    if (!changed.length) { ui.event('info', { level: 'warn', text: '并行步骤没有产生任何代码改动' }); return; }

    // 在单独的集成 worktree 里依次合并，冲突在这里解决，不碰你的工作区
    const mergeDir = path.join(wtRoot, '_merge');
    const mergeBranch = `orcha/${runTag}/merge`;
    G.addWorktree(env.cwd, mergeDir, mergeBranch, base);
    lanes.push({ dir: mergeDir, branch: mergeBranch, step: { id: '_merge' } });
    for (const l of changed) {
      const m = G.merge(mergeDir, l.branch, `orcha: 合并 ${l.step.title || l.step.id}`);
      if (m.ok) { ui.event('info', { level: 'ok', text: `已合并 ${l.step.title || l.step.id}` }); continue; }
      await resolveConflicts(step, l, m.conflicts, mergeDir, ctx, env);
    }
    const patch = path.join(env.runDir, `${step.id}${env.fileTag}.patch`);
    fs.writeFileSync(patch, G.diff(env.cwd, base, G.head(mergeDir)));
    const stat = G.diffStat(env.cwd, base, G.head(mergeDir));
    const ap = G.applyPatch(env.cwd, patch);
    if (!ap.ok) {
      keep.push(...lanes);
      const a = env.autoApprove ? 'c' : await ui.choose({ question: `无法把合并结果应用到工作区（并行执行期间工作区可能被改过）：${ap.err.slice(0, 300)}。合并结果保留在分支 ${mergeBranch}，补丁在 ${relPath(env.cwd, patch)}`, options: [{ key: 'c', label: '我稍后手动处理，继续' }, { key: 'n', label: '终止' }], path: mergeDir, stepId: step.id });
      if (a === 'n') throw new Error('已被你终止');
      return;
    }
    ui.event('info', { level: 'ok', text: `并行结果已合并回工作区${ap.threeWay ? '（使用了三方合并）' : ''}：${stat.split('\n').pop()}` });
    ctx.steps[step.id] = { output: stat, outputs: Object.fromEntries(ok.map((l) => [l.step.id, ctx.steps[l.step.id]?.output ?? ''])) };
  } catch (e) {
    if (e.keepWorktrees) keep.push(...lanes);
    throw e;
  } finally {
    for (const l of lanes) if (!keep.includes(l) && l.dir) G.removeWorktree(env.cwd, l.dir, l.branch);
    if (!keep.length) {
      fs.rmSync(wtRoot, { recursive: true, force: true });
      try { fs.rmdirSync(path.dirname(wtRoot)); } catch { /* 还有其他内容则保留 */ }
    }
    else ui.event('info', { level: 'warn', text: `已保留 worktree 供检查：${relPath(env.cwd, wtRoot)}` });
  }
}

async function resolveConflicts(step, lane, conflicts, mergeDir, ctx, env) {
  const { ui } = env;
  for (let attempt = 1; ; attempt++) {
    if (env.autoApprove && attempt > 2) throw Object.assign(new Error(`无人值守模式下两次都没能解决合并冲突，worktree 已保留：${mergeDir}`), { keepWorktrees: true });
    // 自动执行阶段：前两次交给主工具，还解决不了就是故障，问你
    const a = unattended(env) && attempt <= 2 ? 'a' : await ui.choose({
      question: `合并"${lane.step.title || lane.step.id}"时有 ${conflicts.length} 个文件冲突：${conflicts.join('、')}`,
      options: [{ key: 'a', label: '让主工具解决冲突' }, { key: 'm', label: '我手动解决' }, { key: 'n', label: '终止' }],
      path: mergeDir, stepId: step.id,
    });
    if (a === 'n') throw new Error('已被你终止');
    if (a === 'a') {
      const prompt = `你在一个 git 仓库里，正在合并两位工程师并行开发的代码，出现了冲突。\n冲突文件：\n${conflicts.map((f) => `- ${f}`).join('\n')}\n\n请逐个打开这些文件，理解双方的意图，保留两边需要的功能，删除全部冲突标记（<<<<<<< ======= >>>>>>>）。实施方案见 docs/orcha/PLAN.md（如有）。只解决冲突，不做其他改动。完成后列出每个文件的处理方式。`;
      await callTool(resolveTool('@main', env.wf, env.cfg), prompt, { ...env, cwd: mergeDir, laneDir: mergeDir }, { stepId: `${step.id}-merge`, title: '解决合并冲突', mode: 'edit', ask: false, internal: true, iterTag: iterTag(ctx) })
        .catch((e) => { throw Object.assign(e, { keepWorktrees: true }); });
    } else {
      await ui.choose({ question: `请在这个文件夹里解决冲突（删除冲突标记）后点继续：${mergeDir}`, options: [{ key: 'c', label: '已解决，继续' }], path: mergeDir, stepId: step.id });
    }
    const left = G.filesWithMarkers(mergeDir);
    if (!left.length) { G.finishMerge(mergeDir); ui.event('info', { level: 'ok', text: `冲突已解决：${lane.step.title || lane.step.id}` }); return; }
    conflicts = left;
    ui.event('info', { level: 'warn', text: `还有文件包含冲突标记：${left.join('、')}` });
  }
}

// ───────── T2.2 未达标时 AI 仲裁与红线兜底 ─────────
export const DEFAULT_REDLINE_KEYWORDS = ['退款', '扣款', '支付', '金额', '余额', '删除数据', '不可逆', '权限', '鉴权', '密钥', 'SPEC 修订', 'SPEC修订', 'SPEC-AMENDMENTS'];

/** 从审查输出里提取【必须修改】/【必须修复】/【P0/P1】条目作为 blockers */
export function extractBlockers(text) {
  const s = stripRelatedBlock(text).trim();
  if (!s) return '';
  const m = s.match(/【(?:必须修改|必须修复|P0\/P1[^】]*)】([\s\S]*?)(?=\n\s*【|\n\s*VERDICT:|$)/);
  if (m && m[1].trim()) return m[1].trim().slice(0, 3000);
  const lines = s.split(/\r?\n/).filter((l) => /\bP[01]\b|必须修改|必须修复/i.test(l));
  return (lines.length ? lines.join('\n') : s.slice(-1500)).trim();
}

/** 识别循环内的审查步骤和产出步骤（用于提取 blockers 和确保仲裁工具不是作者） */
function loopReviewAndAuthor(step, ctx, env) {
  const sub = step.steps || [];
  const until = String(step.until || '');
  let reviewStep = sub.find((s) => until.includes(`'${s.id}'`) || until.includes(`"${s.id}"`))
    || sub.findLast((s) => s.role === 'reviewer' || /review|critic/i.test(s.id));
  const reviewOut = reviewStep ? (ctx.steps[reviewStep.id]?.output || '') : '';
  const authorSteps = sub.filter((s) => (s.type || 'agent') === 'agent' && s !== reviewStep && s.role !== 'reviewer');
  const authorTools = new Set();
  for (const s of authorSteps) authorTools.add(resolveTool(s.tool || s.role, env.wf, env.cfg));
  // 如果循环前一步是 impl（如 quick），也加入 authorTools，确保仲裁方与实现方异构
  if (ctx.steps.impl) {
    const implStep = findStep(env.wf.steps, 'impl');
    if (implStep) authorTools.add(resolveTool(implStep.tool || implStep.role, env.wf, env.cfg));
  }
  const authorOut = authorSteps.map((s) => ctx.steps[s.id]?.output).filter(Boolean).join('\n\n')
    || ctx.steps.impl?.output || '';
  return { reviewStep, reviewOut, authorTools, authorOut };
}

/** 解析仲裁工具：roles.arbiter > roles.reviewer > roles.creative，且不能与产出方工具相同 */
function pickArbiterTool(env, authorTools) {
  const roles = env.wf?.roles || {};
  const candidates = [roles.arbiter, roles.reviewer, roles.creative].filter(Boolean);
  for (const ref of candidates) {
    const id = ref === '@main' ? env.cfg.main : (roles[ref] ? (roles[ref] === '@main' ? env.cfg.main : roles[ref]) : ref);
    if (!id || !env.cfg.detected?.[id]) continue;
    if (!authorTools.has(id)) return id;
  }
  return null;
}

/** 引擎关键词红线兜底：命中红线或存在未决 SPEC 修订时强制升级人工 */
export function checkRedlines(blockers, reviewText, env) {
  const extra = [].concat(env.cfg?.arbiter?.redlines || [], env.wf?.arbiter?.redlines || []).filter(Boolean);
  const keywords = [...new Set([...DEFAULT_REDLINE_KEYWORDS, ...extra])];
  const hay = `${blockers || ''}\n${reviewText || ''}`;
  const hit = keywords.filter((kw) => kw && hay.includes(kw));
  const amendFile = path.join(env.cwd, 'docs', 'orcha', 'SPEC-AMENDMENTS.md');
  if (fs.existsSync(amendFile)) {
    const t = fs.readFileSync(amendFile, 'utf8').trim();
    if (t && !/^(无|暂无|无待确认修订)$/.test(t)) hit.push('SPEC-AMENDMENTS.md 待确认修订');
  }
  return [...new Set(hit)];
}

/** 追加 AI 仲裁决议到 docs/orcha/DECISIONS.md */
function appendDecisionDoc(env, rec) {
  const file = path.join(env.cwd, 'docs', 'orcha', 'DECISIONS.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = fs.existsSync(file) ? '' : '# AI 仲裁决议记录\n\n';
  const entry = [
    `## ${rec.at} · ${env.wfName} / ${rec.step}`,
    `- **结论**：${rec.verdict}（仲裁工具：${rec.tool}，已跑 ${rec.rounds} 轮）`,
    `- **任务**：${String(env.task || '').split(/\r?\n/)[0].slice(0, 120)}`,
    rec.blockers ? `\n### 剩余未满足项\n${rec.blockers}` : '',
    `\n### 仲裁意见与缓解措施\n${rec.output}`,
    '\n---\n',
  ].filter(Boolean).join('\n');
  fs.appendFileSync(file, header + entry);
  addArtifact(env, { title: 'AI 仲裁决议', file, stepId: '_arbiter' });
  return file;
}

/** 无人值守到达循环上限时调用独立 AI 仲裁 */
async function runArbiter(step, ctx, env, { blockers, reviewOut, authorOut, authorTools, rounds, extraUsed }) {
  const redlineHits = checkRedlines(blockers, '', env);
  const arbiterTool = pickArbiterTool(env, authorTools);
  if (!arbiterTool) {
    return { verdict: 'ESCALATE', tool: null, reason: '无可用的独立仲裁工具（仲裁方不能与产出方相同）', output: '', redlineHits };
  }
  const specFile = path.join(env.cwd, 'docs', 'orcha', 'SPEC.md');
  const keywords = [...new Set([...DEFAULT_REDLINE_KEYWORDS, ...(env.cfg?.arbiter?.redlines || []), ...(env.wf?.arbiter?.redlines || [])])];
  const prompt = [
    `你是独立仲裁者（Arbiter），当前循环步骤「${step.title || step.id}」已达最大轮数（${rounds} 轮）仍未满足结束条件（${step.until}）。请以全新视角审慎拍板，不要修改任何文件。`,
    `【红线清单】凡涉及以下任一项的未决问题，严禁放行，必须判 ESCALATE 升级给人：${keywords.join('、')}。`,
    `【裁决规则】`,
    `- 审核意见并非天然正确：若产出方给出了带代码/需求依据的「未采纳/不认同」反驳，请客观评判双方分歧——审核误判的条目单条判 ACCEPT（无须修复），若全部剩余阻断项均为误判或可接受风险，最终结论行必须输出 ARBITER: APPROVE_WITH_RISKS；属业务口径分歧则判 ESCALATE 并输出 ARBITER: ESCALATE；`,
    `- 对每条剩余阻断项逐条给出：ACCEPT（可接受风险并写明缓解措施）、FIX（必须再修一轮，仅限局部可闭环问题；注意额外修一轮最多只能用一次${extraUsed ? '，且本次已用过，不可再选 ONE_MORE_ROUND' : ''}）或 ESCALATE（触及红线或无法把握，升级给人）；`,
    `- 剩余阻断项如果是历史遗留、非本次改动引入，且不影响本次任务完成，单条判 ACCEPT，不要求修复；并在结论行之前按下面格式逐条列出，交给人另行拍板（没有就不输出）：\n${RELATED_FORMAT}`,
    `- 最后一行必须独占一行输出以下三种之一：`,
    `  ARBITER: APPROVE_WITH_RISKS`,
    `  ARBITER: ONE_MORE_ROUND`,
    `  ARBITER: ESCALATE`,
    env.batch ? '' : `- 如果需求涉及多张 Jira 单且结论是 ESCALATE：在结论行之前输出 [[JIRA]] 与 [[/JIRA]] 包住的清单，每行一张单，写「编号 需拍板：原因」或「编号 已修复」；只依据审查意见判断，无法确定阻断项属于哪张单时不要输出该清单。`,
    '',
    `## 需求\n${env.task}`,
    fs.existsSync(specFile) ? `\n## 需求规格路径\ndocs/orcha/SPEC.md` : '',
    `\n## 剩余阻断项（blockers）\n${blockers || '（见下方最后一份审查）'}`,
    `\n## 最后一份审查输出\n${reviewOut.slice(-6000) || '（无）'}`,
    `\n## 产出方交付说明 / 处理表\n${authorOut.slice(-6000) || '（无）'}`,
  ].filter(Boolean).join('\n');

  const out = await callTool(arbiterTool, prompt, env, {
    stepId: `${step.id}-arbiter`, title: `AI 仲裁（${step.title || step.id}）`,
    role: 'arbiter', mode: 'read', ask: false, sessionGroup: null, isRedo: false, internal: true, iter: rounds, iterTag: iterTag(ctx),
  });
  const m = out.match(/ARBITER:\s*(APPROVE_WITH_RISKS|ONE_MORE_ROUND|ESCALATE)\b/i);
  let verdict = m ? m[1].toUpperCase() : 'ESCALATE';
  let reason = '';
  // 引擎红线关键词兜底：命中红线一律升级给人，绝不放行
  if (redlineHits.length && verdict !== 'ESCALATE') {
    verdict = 'ESCALATE';
    reason = `触发红线兜底（${redlineHits.join('、')}），升级人工拍板`;
  } else if (verdict === 'ONE_MORE_ROUND' && extraUsed) {
    verdict = 'ESCALATE';
    reason = 'AI 仲裁已用过一次额外修复轮仍未收敛，升级人工拍板';
  } else if (!m) {
    reason = '仲裁输出缺少明确的 ARBITER 结论，默认升级人工拍板';
  } else if (verdict === 'ESCALATE') {
    reason = 'AI 仲裁判定需人工拍板';
  }
  return { verdict, tool: arbiterTool, reason, output: out, redlineHits };
}

// ───────── 步骤执行 ─────────
/**
 * 判断修复方输出中是否包含明确的「未采纳 / 不认同 / 转需拍板」反驳结论：
 * 过滤 Markdown 表头行（如“处理（已改 / 未采纳 / 转需拍板）”）与否定表述（如“无未采纳项”），避免误触发放行。
 */
export function hasExplicitRebuttal(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // 跳过表头行、分隔线、规则引用行
    if (/^\s*\|?[\s:-]+\|/.test(line)) continue;
    if (/(?:已修复|已改)[^\n]{0,16}(?:未采纳|不认同)/.test(line)) continue;
    const cleaned = line.replace(/(?:无|没有|暂无|不存在|均无|未见)(?:任何)?(?:未采纳|不认同|转需拍板)/g, '');
    if (/(?:^|[\s|：:【\[`*(（-])(?:未采纳|不认同|转需拍板)(?=$|[\s|：:】\]`*(（)）—–\-，,。；;])/.test(cleaned)) {
      return true;
    }
  }
  return false;
}

/**
 * 循环无进展检测：loop 内引用 {{diff}} 的只读步骤（审核）在第 2 轮及以后执行前，
 * 若当前 diff 与上一轮该步骤所见完全相同（修复没有产生新改动），返回 true，由 loop 直接进入到达上限的处理，
 * 避免对同一份代码重复审核、重复修复。
 * 例外：若上次审核后实际运行过的修复步骤明确给出了新的未采纳/反驳说明（hasExplicitRebuttal），
 * 每个循环最多放行 1 次复审让审核方核查反驳依据；若复审仍未通过且再无改动则正常早停。
 * 哈希存在 ctx.loopState，续跑后仍有效；loop 上写 "noProgressStop": false 可关闭。
 */
function checkLoopNoProgress(step, ctx, env, loopOpts, depth) {
  if (env.dryRun || loopOpts.noProgressStop === false) return false;
  if ((step.type || 'agent') !== 'agent' || step.mode === 'edit') return false;
  if (!/\{\{\s*diff\s*\}\}/.test(promptText(step.prompt))) return false;
  if (step.when && (step.when.startsWith('confirm:') || !evalExpr(step.when, ctx, env.cwd))) return false;
  const st = ctx.loopState[loopOpts.loopKey];
  const rel = buildCurrentDiffFile(env, ctx);
  env.preparedDiff = { stepId: step.id, rel };
  let hash = null;
  try {
    if (env.lastDiffMeta?.comparable) hash = crypto.createHash('sha256').update(fs.readFileSync(path.resolve(env.cwd, rel))).digest('hex');
  } catch { hash = null; }
  // 仅采集自上次审核后实际运行过的非审核步骤输出，避免跨轮误读上一轮残留输出
  const ranIds = (Array.isArray(st.ranSinceReview) ? st.ranSinceReview : []).filter((id) => id !== step.id);
  const rebuttalText = ranIds.map((id) => ctx.steps[id]?.output || '').filter(Boolean).join('\n\n');
  const rebuttalHash = rebuttalText ? crypto.createHash('sha256').update(rebuttalText).digest('hex') : '';
  const prev = st.diffHashes?.[step.id];
  if (hash && prev && prev.iter < ctx.iter && prev.hash === hash) {
    const canRebuttalReview = Boolean(rebuttalText)
      && hasExplicitRebuttal(rebuttalText)
      && rebuttalHash !== (prev.rebuttalHash || '')
      && (st.rebuttalReviewCount || 0) < 1;
    if (canRebuttalReview) {
      st.rebuttalReviewCount = (st.rebuttalReviewCount || 0) + 1;
      st.ranSinceReview = [];
      st.diffHashes = { ...(st.diffHashes || {}), [step.id]: { iter: ctx.iter, hash, rebuttalHash } };
      env.log.push({ step: step.id, rebuttalBypass: true, iter: ctx.iter, sameAsIter: prev.iter, at: new Date().toISOString() });
      env.ui.event('info', { level: 'info', text: `${step.title || step.id}：本轮修复未改动代码，但提出了未采纳/反驳说明，交给审核方复核一次`, depth });
      saveRun(env);
      return false;
    }
    env.preparedDiff = null;
    st.noProgressIter = ctx.iter;
    st.noProgressStep = step.id;
    env.log.push({ step: step.id, noProgress: true, iter: ctx.iter, sameAsIter: prev.iter, at: new Date().toISOString() });
    env.ui.event('info', { level: 'warn', text: `${step.title || step.id}：本轮修复没有产生新改动（diff 与第 ${prev.iter} 轮审核时相同），跳过重复审核，直接进入轮数上限处理`, depth });
    saveRun(env);
    return true;
  }
  const hashes = { ...(st.diffHashes || {}) };
  if (hash) hashes[step.id] = { iter: ctx.iter, hash, rebuttalHash }; else delete hashes[step.id];
  st.diffHashes = hashes;
  st.ranSinceReview = [];
  saveRun(env);
  return false;
}

async function runSteps(steps, ctx, env, depth = 0, start = 0, loopOpts = null) {
  let i = start;
  if (loopOpts?.startStepId === '__after_steps__') return;
  if (loopOpts?.startStepId) {
    const idx = steps.findIndex((s) => s.id === loopOpts.startStepId);
    if (idx >= 0) i = idx;
  }
  for (; i < steps.length; i++) {
    if (env.signal?.aborted) throw new Error('已停止');
    // 记下正在跑的顶层步骤或循环内子步骤：失败后"继续执行"精确从这里恢复
    if (depth === 0) { env.next = steps[i].id; saveRun(env); }
    if (loopOpts?.loopKey) {
      ctx.loopState ||= {};
      ctx.loopState[loopOpts.loopKey] = { ...(ctx.loopState[loopOpts.loopKey] || {}), iter: ctx.iter, stepId: steps[i].id };
      saveRun(env);
      if (checkLoopNoProgress(steps[i], ctx, env, loopOpts, depth)) return { noProgress: true };
    }
    const r = await runOne(steps[i], ctx, env, depth, false, steps);
    if (loopOpts?.loopKey && !r?.skipped && (steps[i].type || 'agent') === 'agent' && steps[i].role !== 'reviewer' && !isReviewTarget(env.wf, steps[i].id)) {
      const st = ctx.loopState?.[loopOpts.loopKey];
      if (st) {
        const list = Array.isArray(st.ranSinceReview) ? st.ranSinceReview : [];
        if (!list.includes(steps[i].id)) list.push(steps[i].id);
        st.ranSinceReview = list;
        saveRun(env);
      }
    }
    if (r?.jump != null) { i = r.jump - 1; continue; }
    // 指定的拍板通过后进入自动执行阶段
    if (depth === 0 && steps[i].id === env.wf.autoAfter && !env.quiet) {
      env.quiet = true;
      env.ui.event('info', { level: 'ok', text: '方案已拍板，进入自动执行阶段：之后不再向你提问或请你拍板，遇到问题按默认处理并记录到 docs/orcha/ISSUES.md' });
    }
  }
}

/** 在整个工作流里按 id 找步骤（含嵌套） */
function findStep(steps, id) {
  for (const s of steps || []) {
    if (s.id === id) return s;
    const sub = findStep(s.steps, id);
    if (sub) return sub;
  }
  return null;
}

/** guardNoCodeChange：步骤开始前对每个基线仓库（含惰性子仓库）拍快照 */
function takeGuardSnapshots(env) {
  const snaps = [];
  for (const b of env.baselines || []) {
    try { snaps.push({ dir: b.dir, snap: G.snapshot(b.dir, 'orcha: 守卫步骤前') }); } catch { /* 无法快照的仓库跳过 */ }
  }
  return snaps;
}

/**
 * guardNoCodeChange：步骤结束后与步骤开始快照比对（排除 .orcha/.omc），把改动还原到步骤开始时的状态。
 * 修改/删除的文件用 restore --worktree 从快照取回（不写 index，避免收尾提交因 index 含清单外文件被拒）；新增的文件直接删除。
 * 返回 { restored: [仓库名/文件], failed: [说明] }
 */
function restoreGuardChanges(env, snaps) {
  const restored = [], failed = [];
  const lit = { env: { GIT_LITERAL_PATHSPECS: '1' } };
  for (const { dir, snap } of snaps) {
    let changed;
    try {
      changed = G.listChangedFiles(dir, snap, G.snapshot(dir, 'orcha: 守卫步骤后'))
        .filter((f) => !f.split('/').some((seg) => seg === '.orcha' || seg === '.omc'));
    } catch (e) { failed.push(`${dir}：${e.message}`); continue; }
    for (const f of changed) {
      const label = `${path.basename(dir)}/${f}`;
      if (G.git(dir, ['cat-file', '-e', `${snap}:${f}`], lit).code === 0) {
        const r = G.git(dir, ['restore', `--source=${snap}`, '--worktree', '--', f], lit);
        if (r.code === 0) restored.push(label); else failed.push(`${label}：${(r.err || r.out).trim().slice(0, 200)}`);
      } else {
        G.git(dir, ['rm', '-q', '--cached', '--ignore-unmatch', '--', f], lit);
        try { fs.rmSync(path.join(dir, f), { force: true }); restored.push(label); } catch (e) { failed.push(`${label}：${e.message}`); }
      }
    }
  }
  return { restored, failed };
}

/** 执行守卫还原并告警留痕；有还原/失败时返回要追加到步骤输出末尾的说明 */
function runGuard(env, step, snaps) {
  const { restored, failed } = restoreGuardChanges(env, snaps);
  if (!restored.length && !failed.length) return null;
  const title = step.title || step.id;
  if (restored.length) env.ui.event('info', { level: 'warn', text: `[守卫] 步骤"${title}"不应修改代码，已还原 ${restored.length} 个文件：${restored.join('、')}` });
  if (failed.length) env.ui.event('info', { level: 'err', text: `[守卫] 步骤"${title}"有文件还原失败：${failed.join('；')}` });
  env.log.push({ step: step.id, guardRestored: restored, ...(failed.length ? { guardFailed: failed } : {}), at: new Date().toISOString() });
  saveRun(env);
  const lines = [];
  if (restored.length) lines.push(`【orcha 守卫】已还原定位阶段改动的文件：${restored.join('、')}`);
  if (failed.length) lines.push(`【orcha 守卫】以下文件还原失败，请人工检查：${failed.join('；')}`);
  return { note: lines.join('\n') };
}

/** 是否为审核类步骤（被任一步骤的 reviewedBy 指向） */
function isReviewTarget(wf, stepId) {
  const walk = (steps) => (steps || []).some((s) => s.reviewedBy === stepId || walk(s.steps));
  return walk(wf?.steps);
}

/** 审核输出里的「需拍板 / 未修复」单合并进 ctx.jiraHolds（随 run.json 持久化，跨轮只增不减；同单取更严：flagged > unfixed） */
function mergeJiraHolds(env, ctx, out) {
  let projects = [];
  try { projects = J.getJiraConfig(env.cfg).conf.projects || []; } catch { /* 未配置 Jira 时不限前缀 */ }
  const holds = parseJiraHolds(out, projects);
  if (!holds.length) return;
  const list = Array.isArray(ctx.jiraHolds) ? ctx.jiraHolds : [];
  for (const h of holds) {
    const cur = list.find((x) => x.key === h.key);
    if (!cur) list.push(h);
    else if (cur.state !== 'flagged' && h.state === 'flagged') Object.assign(cur, h);
  }
  ctx.jiraHolds = list;
  saveRun(env);
}

/** 记录关联问题；保存失败只提醒，不影响本次运行（原文仍在审核输出里） */
function saveRelated(env, stepId, out, opts) {
  try { recordRelatedIssues(env.runDir, stepId, out, opts); }
  catch (e) { env.ui.event('info', { level: 'warn', text: `关联问题没有保存成功（${e.message}），请查看 ${stepId} 的输出` }); }
}

/** 判断步骤本身（或并行子步骤）是否会修改代码（docsOnly: true 的文档修订步骤不触发需求分支准备） */
function stepEditsCode(step) {
  if (step.docsOnly) return false;
  if (step.mode === 'edit') return true;
  return step.type === 'parallel' && Array.isArray(step.steps) && step.steps.some((s) => s.mode === 'edit' && !s.docsOnly);
}

/** 首次进入改代码步骤前：锁定需求分支名，并为非惰性仓库提前切分支，避免中途中断污染主干 */
function ensureBranchesBeforeEdit(env) {
  if (env.branchPrepared) return;
  const plan = resolveBranchPlan(env);
  if (!plan.enabled) return;
  env.branchPrepared = true;
  env.targetBranch = plan.branch;
  if (env.dryRun) {
    env.ui.event('info', { level: 'info', text: `[dry-run] 计划需求分支：${plan.branch}` });
    saveRun(env);
    return;
  }
  const res = prepareBranchesForBaselines(env, { onlyNonLazy: true });
  for (const r of res) {
    if (r.error) env.ui.event('info', { level: 'warn', text: `[分支] ${r.repo}：${r.error}` });
    else if (r.switched) env.ui.event('info', { level: 'ok', text: `[分支] ${r.repo}：${r.fromBranch} → ${r.branch}（已${r.created ? '创建并切换' : '切换'}）` });
    else if (r.keptNonProtected) env.ui.event('info', { level: 'info', text: `[分支] ${r.repo} 已在非保护分支 ${r.branch}，保持不变` });
  }
  const lazyCount = (env.baselines || []).filter((b) => b.lazy).length;
  if (lazyCount) env.ui.event('info', { level: 'info', text: `[分支] 已确定需求分支 ${plan.branch}；代码目录下 ${lazyCount} 个子仓库将在结束时仅对有改动的仓库按需派生` });
  saveRun(env);
}

const hasCodeEdit = (steps) => (steps || []).some((s) => stepEditsCode(s) || hasCodeEdit(s.steps));

/** 分支无法确定：按待人工处理结束本次运行（不调用后续模型，改好后可从记录页继续） */
function stopForBranch(reason) {
  return Object.assign(new Error(reason), { awaitingApproval: true, branchBlocked: reason });
}

/**
 * 开跑前的分支预检（不调用模型）：需求或选项里写了分支时逐仓库切换到位；整体无法确定时直接停下。
 * 批次模式由编排器统一预检，这里只沿用结果。
 */
async function prepareBranchPlan(env, prevPlan) {
  if (env.batch) { env.branchPlan = env.batch.branchPlan || null; return; }
  if (!hasCodeEdit(env.wf.steps)) return;
  const { repos } = resolveTargetRepos({ cwd: env.cwd, dirs: env.dirs, workflow: env.wf });
  env.branchPlan = await refreshTaskBranches(prevPlan, {
    repos, task: env.task, post: env.post, extraText: env.handoff?.decision || '', inherited: env.handoff?.branches || null, signal: env.signal, readOnly: env.dryRun,
  });
  if (!env.branchPlan) return;
  if (env.branchPlan.blocked) {
    if (!env.dryRun) throw stopForBranch(`目标分支无法确定，未开始执行：${env.branchPlan.blocked}`);
    env.ui.event('info', { level: 'warn', text: `[dry-run] 正式执行时会停下：${env.branchPlan.blocked}` });
    return;
  }
  const down = Object.values(env.branchPlan.repos).some((s) => s.status === 'unavailable');
  env.ui.event('info', { level: down ? 'warn' : 'ok', text: `[分支] 已按需求检查代码仓库：\n${describeBranchPlan(env.branchPlan)}` });
}

/** 把分支计划写到各仓库基线上，收尾提交时据此核对（只有已就绪和不可用两种状态需要约束） */
function markBaselines(env) {
  for (const b of env.baselines) {
    const root = G.getRepoRoot(b.dir);
    // 独立分支模式在 worktree 里执行，按仓库名认出原仓库不可用的情况
    const s = findRepoState(env.branchPlan, root)
      || Object.values(env.batch ? env.branchPlan?.repos || {} : {}).find((x) => x.status === 'unavailable' && x.name === path.basename(root));
    delete b.targetBranch;
    delete b.branchBlocked;
    if (s?.status === 'ready') b.targetBranch = s.branch;
    else if (s?.status === 'unavailable') b.branchBlocked = s.reason;
  }
}

/** 定位结论指明要改的仓库不可用时：全部单子受影响就在实现前停下；只有部分受影响就把这些单子标需拍板，其余照常。返回附加说明 */
function applyRepoGate(env, ctx, stepId) {
  const needs = findBlockedNeeds(env.branchPlan, ctx.steps[stepId]?.output);
  if (!needs) return '';
  const { affected } = needs;
  const total = Math.max(needs.total, env.batch?.whitelistKeys?.length || 0);
  if (!needs.total) env.ui.event('info', { level: 'warn', text: '有代码仓库不可用，但定位结论没有给出可识别的 [[REPOS]] 清单，无法提前判断哪些单子受影响；改动落到不可用仓库时所有仓库都不会提交' });
  if (!affected.length) return '';
  const lines = affected.map((a) => `${a.key || '本次需求'} ${a.why}`);
  env.log.push({ step: stepId, repoGate: lines, at: new Date().toISOString() });
  if (affected.length >= total) throw stopForBranch(`改动涉及的仓库不可用，已在实现前停下：${lines.join('；')}`);
  const block = `[[JIRA]]\n${affected.map((a) => `${a.key} 需拍板：${a.why}`).join('\n')}\n[[/JIRA]]`;
  mergeJiraHolds(env, ctx, block);
  env.ui.event('info', { level: 'warn', text: `以下单子本次不处理，其余照常：\n${lines.map((l) => `- ${l}`).join('\n')}` });
  return `【orcha 分支检查】以下单子要改的仓库不可用，本次不要修改这些单子的任何代码，[[JIRA]] 清单照抄下面的状态：\n${block}`;
}

/** 本次运行到目前为止有没有代码改动；无法确定时按有改动处理 */
function hasCodeChanges(env) {
  // 不受 git 管理的代码目录看不出有没有改动，按有改动处理
  if (!env.baselines.length || env.dirs.some((d) => !G.isRepo(d) && !G.findRepos(d).length)) return true;
  const own = (f) => !f.split('/').some((seg) => seg === '.orcha' || seg === '.omc');
  try {
    return env.baselines.some((b) => {
      if (!b.lazy) return G.listChangedFiles(b.dir, b.base, G.snapshot(b.dir, 'orcha: 核对改动')).some(own);
      if (G.head(b.dir) !== b.head) return true;
      const pre = new Set(b.preFiles || []);
      const now = (G.statusFiles(b.dir) || []).filter(own);
      return now.some((f) => !pre.has(f)) || [...pre].some((f) => own(f) && fileStamp(b.dir, f) !== b.preStat?.[f]);
    });
  } catch { return true; }
}

/** 审核步骤 skipWhenNoDiff：没有任何代码改动时不调用模型，直接按实现方的说明给出每单状态。返回 null 表示照常审核 */
function reviewWithoutDiff(env) {
  if (env.dryRun || hasCodeChanges(env)) return null;
  const { projects } = J.getJiraConfig(env.cfg).conf;
  const r = collectJiraKeys(env, projects, { whitelistKeys: env.batch?.whitelistKeys || null, scopeKeys: env.handoff?.targetKeys?.length ? env.handoff.targetKeys : null });
  const lines = [
    ...r.keys.map((k) => `${k} 需拍板：标为已修复，但没有任何代码改动`),
    ...r.unreported.map((k) => `${k} 需拍板：没有代码改动，也没有说明处理结果`),
    ...r.flagged.map((x) => `${x.key} 需拍板：${x.why}`),
    ...r.unfixed.map((x) => `${x.key} 未修复：${x.why}`),
    ...r.pending.map((x) => `${x.key} 未处理：${x.why}`),
  ];
  if (!lines.length) return null;
  return `本次没有代码改动，未调用审核工具，以下状态按实现方的说明整理。\n[[JIRA]]\n${lines.join('\n')}\n[[/JIRA]]\nVERDICT: PASS`;
}

/** 执行单个步骤。返回 { jump } 表示跳回到同层某一步（拍板时选择重做） */
async function runOne(step, ctx, env, depth, inLane = false, siblings = null) {
  const { ui } = env;
  const type = step.type || 'agent';
  const done = (status = 'done') => ui.event('step-done', { stepId: step.id, iter: ctx.iter, status });
  if (!inLane) {
    ui.event('step', { stepId: step.id, title: step.title || step.id, type, depth, iter: ctx.iter });
    if (!(await checkWhen(step, ctx, env))) { env.log.push({ step: step.id, skipped: true }); return { skipped: true }; }
    if (stepEditsCode(step)) ensureBranchesBeforeEdit(env);
  }
  const warn = (t) => ui.event('info', { level: 'warn', text: t });
  const isRedo = ctx.redoTo === step.id;
  const overrideModel = env.modelOverrides?.[step.id] || null;
  const info = { stepId: step.id, title: step.title || step.id, role: step.role, mode: step.mode || 'read', docsOnly: !!step.docsOnly, skillGate: step.skillGate, lean: resolveLean(step, env.wf), model: overrideModel || step.model || null, modelOverridden: !!overrideModel, expectModel: step.expectModel || null, reviewedBy: step.reviewedBy || null, budget: step.budget || null, maxTokens: step.maxTokens || null, maxRequests: step.maxRequests || null, timeoutMin: step.timeoutMin, ask: step.ask, maxAsks: step.maxAsks, extraArgs: step.args, expect: step.expect,
    sessionGroup: step.session || null, isRedo, redoFeedback: isRedo ? ctx.feedback : '',
    iter: ctx.iter, iterTag: iterTag(ctx), dirs: uniqDirs([...env.dirs, ...resolveDirs(step.dirs, env.rootCwd, ctx)]) };

  const noDiffOut = type === 'agent' && step.skipWhenNoDiff ? reviewWithoutDiff(env) : null;
  if (noDiffOut) {
    ctx.steps[step.id] = { output: noDiffOut, outputs: { orcha: noDiffOut } };
    artifactFromOutput(env, step, noDiffOut);
    mergeJiraHolds(env, ctx, noDiffOut);
    env.log.push({ step: step.id, noDiffSkip: true, iter: ctx.iter, at: new Date().toISOString() });
    ui.event('info', { level: 'warn', text: `${step.title || step.id}：没有代码改动，跳过审核` });
  } else if (type === 'agent') {
    const id = resolveTool(step.tool || step.role, env.wf, env.cfg, warn);
    const guardSnaps = step.guardNoCodeChange && !env.dryRun ? takeGuardSnapshots(env) : null;
    let out, guard = null;
    // 步骤失败/停止时同样还原，避免残留的临时文件混进后续步骤或续跑
    try { out = await callTool(id, stepPrompt(step, ctx, env), env, info); } finally { if (guardSnaps) guard = runGuard(env, step, guardSnaps); }
    if (guard?.note) out = `${out}\n\n${guard.note}`;
    ctx.steps[step.id] = { output: out, outputs: { [id]: out } };
    artifactFromOutput(env, step, out);
    if (isReviewTarget(env.wf, step.id)) {
      mergeJiraHolds(env, ctx, out);
      saveRelated(env, step.id, out);
    }
    if (step.repoGate && !env.dryRun) {
      // 停下时下一步记为实现步，处理好分支后续跑直接沿用这次定位
      const next = siblings?.[siblings.indexOf(step) + 1]?.id;
      if (depth === 0 && next) env.next = next;
      const gateNote = applyRepoGate(env, ctx, step.id);
      if (gateNote) ctx.steps[step.id].output = `${out}\n\n${gateNote}`;
    }
  } else if (type === 'parallel' && step.steps) {
    await runIsolatedGroup(step, ctx, env, depth);
  } else if (type === 'parallel') {
    if (step.mode === 'edit') throw new Error(`并行步骤 ${step.id} 要改代码时，请改用 steps + isolation:"worktree" 写法`);
    const refs = step.roles || step.tools;
    const ids = [...new Set(refs.map((r) => resolveTool(r, env.wf, env.cfg, warn)))];
    const prompt = stepPrompt(step, ctx, env);
    const settled = await Promise.allSettled(ids.map((id, k) => callTool(id, prompt, env, { ...info, role: refs[k], sessionGroup: null })));
    const bad = settled.find((x) => x.status === 'rejected');
    if (bad) throw bad.reason;
    const outs = settled.map((x) => x.value);
    const outputs = Object.fromEntries(ids.map((id, k) => [id, outs[k]]));
    ctx.steps[step.id] = { outputs, output: ids.map((id) => `### 来自 ${id} 的结果\n\n${outputs[id]}`).join('\n\n---\n\n') };
    artifactFromOutput(env, step, ctx.steps[step.id].output);
  } else if (type === 'interactive') {
    const out = await runInteractiveStep(step, ctx, env);
    ctx.steps[step.id] = { output: out, outputs: { interactive: out } };
    artifactFromOutput(env, step, out);
  } else if (type === 'approve') {
    // T3.0: 支持 files（以磁盘文件为准展示拍板内容），也可与 review 步骤输出合并展示
    const files = step.files ? [].concat(step.files).map((f) => render(String(f), ctx)) : [];
    const reviews = step.review ? [].concat(step.review) : [];
    const hasFiles = files.length > 0;
    const multi = hasFiles ? (files.length + reviews.length > 1) : reviews.length > 1;
    const one = reviews[0] || '';
    const file = path.join(env.runDir, `${multi || hasFiles ? step.id : one}.md`);
    let content;
    if (hasFiles) {
      const sections = [];
      for (const rel of files) {
        const abs = path.resolve(env.cwd, rel);
        if (fs.existsSync(abs)) {
          const text = fs.readFileSync(abs, 'utf8').trim();
          if (text) sections.push(`# 〔${rel}〕\n\n${text}`);
        }
      }
      for (const id of reviews) {
        if (ctx.steps[id]?.output?.trim()) sections.push(`# 〔${findStep(env.wf.steps, id)?.title || id}〕\n\n${ctx.steps[id].output}`);
      }
      content = sections.join('\n\n---\n\n');
    } else {
      content = multi
        ? reviews.map((id) => `# 〔${findStep(env.wf.steps, id)?.title || id}〕\n\n${ctx.steps[id]?.output ?? '(本次没有产出)'}`).join('\n\n---\n\n')
        : ctx.steps[one]?.output ?? '';
    }
    fs.writeFileSync(file, content);
    // 退回点：redo 列表（可多选一）；没写时退回到被审步骤
    const redo = step.redo || (multi || hasFiles ? [] : [{ to: one, label: '重做' }]);
    const bp = !env.branchPrepared ? resolveBranchPlan(env) : null;
    const suggestedBranch = bp?.enabled ? bp.branch : '';
    const editable = !multi && !hasFiles;
    const res = unattended(env) ? { decision: 'y' }
      : await ui.approve({
        stepId: step.id, title: step.title || step.id, review: one, content, file, editable,
        redo: redo.map(({ to, label }) => ({ to, label })),
        ...(suggestedBranch ? { branch: suggestedBranch } : {}),
      });
    if (res.decision === 'n') { done('failed'); throw new Error('已被你终止'); }
    if (res.decision === 'e' && editable) {
      const edited = res.content ?? fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, edited);
      (ctx.steps[one] ||= { outputs: {} }).output = edited;
      const target = siblings?.find((s) => s.id === one);
      if (target) artifactFromOutput(env, target, edited);
      ui.event('info', { level: 'ok', text: '已采用你修改后的版本' });
    }
    if (res.decision === 'r') {
      const to = res.to || redo[0]?.to;
      const back = siblings && to ? siblings.findIndex((s) => s.id === to) : -1;
      if (back < 0) throw new Error(`approve 的退回目标 ${to || '(未配置)'} 必须在同一层步骤里`);
      ctx.feedback = res.feedback || '';
      ctx.redoTo = to;
      env.log.push({ step: step.id, decision: 'redo', to, feedback: ctx.feedback, at: new Date().toISOString() });
      saveRun(env);
      done('redo');
      return { jump: back };
    }
    if (suggestedBranch && typeof res.branch === 'string') {
      const chosen = res.branch.trim();
      if (chosen && chosen !== suggestedBranch) {
        env.branchOverride = chosen;
        env.post.branch = chosen;
        env.targetBranch = chosen;
        env.branchPlan = null;   // 拍板时改了分支：不再受开跑前检查结果约束
        markBaselines(env);
        ui.event('info', { level: 'info', text: `需求分支已确认为：${chosen}` });
      }
    }
    ctx.feedback = '';
    ctx.redoTo = '';
    env.log.push({ step: step.id, decision: res.decision === 'e' ? 'edited' : 'approved', ...(env.branchOverride ? { branch: env.branchOverride } : {}), at: new Date().toISOString() });
    saveRun(env);
  } else if (type === 'write') {
    const dest = path.resolve(env.cwd, render(step.to, ctx));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // from 可以是多个步骤：取第一个有内容的
    const src = [].concat(step.from).find((id) => ctx.steps[id]?.output?.trim());
    const text = src ? ctx.steps[src].output : '';
    fs.writeFileSync(dest, step.section ? extractSection(text, step.section) : text);
    ui.event('info', { level: 'ok', text: `已写入 ${relPath(env.cwd, dest)}`, file: dest });
    if (step.artifact) addArtifact(env, { title: step.artifact, file: dest, stepId: step.id });
  } else if (type === 'loop') {
    const max = step.max ?? 3;
    const prevIter = ctx.iter, prevPath = ctx.iterPath || [], prevLoopPath = ctx.loopPath || [];
    const loopKey = [...prevLoopPath, step.id].join('/');
    ctx.loopPath = [...prevLoopPath, step.id];
    const saved = ctx.loopState?.[loopKey] || null;
    const startK = saved?.iter > 0 ? saved.iter : 1;
    let resumeStepId = saved?.stepId || null;
    // 全新进入循环（非续跑，例如 gate-plan 退回 redo -> consensus）：清空本循环子步骤旧输出，避免前次循环的 *-revise/critic 残留污染新第 1 轮
    if (startK === 1 && !resumeStepId) {
      const clearSub = (list) => {
        for (const sub of list || []) {
          if (sub.id && ctx.steps) delete ctx.steps[sub.id];
          if (sub.steps) clearSub(sub.steps);
        }
      };
      clearSub(step.steps);
    }
    // 无进展早停后中断（如 ESCALATE 待拍板）再续跑：不沿用早停标记，回到触发早停的子步骤重新比较 diff（期间人工改过代码就照常审核）
    if (resumeStepId === '__after_steps__' && saved?.noProgressIter === startK && saved.noProgressStep) {
      resumeStepId = saved.noProgressStep;
      delete saved.noProgressIter;
      delete saved.noProgressStep;
    }
    // 仲裁要求再修一轮或你选择“再来一轮”时清空 diff 哈希与反驳计数，确保下一轮的修复与审核一定会执行
    const resetNoProgress = () => {
      const st = ctx.loopState?.[loopKey];
      if (st) { delete st.diffHashes; delete st.noProgressIter; delete st.noProgressStep; delete st.rebuttalReviewCount; delete st.ranSinceReview; }
    };
    try {
      for (let k = startK; ; k++) {
        ctx.iter = k;
        ctx.iterPath = [...prevPath, k];
        ctx.loopState ||= {};
        ctx.loopState[loopKey] = { ...(ctx.loopState[loopKey] || {}), iter: k, stepId: resumeStepId || step.steps?.[0]?.id || '__after_steps__' };
        saveRun(env);
        ui.event('info', { level: 'info', text: `↻ ${step.title || step.id}：第 ${k}/${max} 轮${resumeStepId && resumeStepId !== '__after_steps__' ? `（续跑子步骤 ${resumeStepId}）` : ''}`, depth });
        const sr = await runSteps(step.steps, ctx, env, depth + 1, 0, { loopKey, startStepId: resumeStepId, noProgressStop: step.noProgressStop });
        resumeStepId = null;
        snapshotOrchaDocs(env, k);
        ctx.loopState[loopKey] = { ...(ctx.loopState[loopKey] || {}), iter: k, stepId: '__after_steps__' };
        saveRun(env);
        if (step.until && evalExpr(step.until, ctx, env.cwd)) { ui.event('info', { level: 'ok', text: `满足结束条件（${step.until}）` }); break; }
        // 修复无进展时不再继续空转，直接按到达上限处理（有人值守询问 / 无人值守 AI 仲裁）
        const noProgress = !!sr?.noProgress;
        if (k >= max || noProgress) {
          const limitText = noProgress ? `第 ${k} 轮修复没有产生新改动` : `已到最大轮数 ${max}`;
          const { reviewOut, authorOut, authorTools } = loopReviewAndAuthor(step, ctx, env);
          const blockers = extractBlockers(reviewOut);
          if (!unattended(env)) {
            const blockerHint = blockers ? `\n\n剩余未满足项：\n${blockers.slice(0, 800)}` : '';
            const a = await ui.choose({
              question: `${limitText}，仍未满足（${step.until}）${blockerHint}`,
              options: [{ key: 'c', label: '再来一轮' }, { key: 'a', label: '接受现状继续' }, { key: 'n', label: '终止' }], stepId: step.id,
            });
            if (a === 'n') throw new Error('已被你终止');
            if (a === 'a') {
              env.unmet.push({ step: step.id, until: step.until, rounds: k, ...(blockers ? { blockers } : {}) });
              ui.event('info', { level: 'warn', text: `${step.title || step.id}：${k} 轮后仍未满足（${step.until}），按现状继续，本次运行会标记为"未达标"` });
              break;
            }
            resetNoProgress();
          } else if (env.dryRun) {
            env.unmet.push({ step: step.id, until: step.until, rounds: k });
            break;
          } else {
            // T2.2 无人值守到达上限：由独立 AI 仲裁（红线兜底一律升级人工）
            const extraUsed = !!ctx.loopState?.[loopKey]?.arbiterExtraUsed;
            const arb = await runArbiter(step, ctx, env, { blockers, reviewOut, authorOut, authorTools, rounds: k, extraUsed });
            const at = new Date().toISOString();
            saveRelated(env, `${step.id}-arbiter`, arb.output, { append: true });
            env.arbiter = { step: step.id, tool: arb.tool, verdict: arb.verdict, rounds: k, blockers, reason: arb.reason || undefined, redlineHits: arb.redlineHits?.length ? arb.redlineHits : undefined, output: arb.output, at };
            env.log.push({ step: step.id, arbiter: arb.verdict, tool: arb.tool, reason: arb.reason || undefined, at });
            saveRun(env);
            if (arb.verdict === 'APPROVE_WITH_RISKS') {
              appendDecisionDoc(env, env.arbiter);
              env.unmet.push({ step: step.id, until: step.until, rounds: k, blockers, arbitrated: true });
              ui.event('info', { level: 'warn', text: `AI 仲裁（${arb.tool}）接受风险并放行，决议已写入 docs/orcha/DECISIONS.md` });
              break;
            }
            if (arb.verdict === 'ONE_MORE_ROUND') {
              ctx.loopState[loopKey] = { ...(ctx.loopState[loopKey] || {}), iter: k, stepId: '__after_steps__', arbiterExtraUsed: true };
              resetNoProgress();
              const fixLines = arb.output.split(/\r?\n/).filter((l) => /\bFIX\b/i.test(l)).join('\n');
              ctx.feedback = [ctx.feedback, fixLines ? `【AI 仲裁要求再修项】\n${fixLines}` : `【AI 仲裁意见】\n${arb.output.slice(0, 2000)}`].filter(Boolean).join('\n\n');
              saveRun(env);
              ui.event('info', { level: 'warn', text: `AI 仲裁（${arb.tool}）要求只针对 FIX 项再修 1 轮（最多一次）` });
              continue;
            }
            // 非批次无人值守的代码审核循环：未触红线的 ESCALATE 不中断，标记「需人工拍板」后照常提交推送与回写（被点名的单子只评论不流转），
            // 批次模式由编排器按组搁置；红线命中、方案类（纯文档）循环仍按原逻辑暂停等人
            const deferReason = arb.reason || 'AI 仲裁升级人工拍板';
            const hasCodeEdit = (list) => (list || []).some((x) => (x.mode === 'edit' && !x.docsOnly) || hasCodeEdit(x.steps));
            const codeLoop = hasCodeEdit(step.steps);
            if (env.autoApprove && !env.batch && codeLoop && !arb.redlineHits?.length) {
              const rec = { step: step.id, tool: arb.tool, rounds: k, reason: deferReason, blockers, output: arb.output, at };
              env.flagged = [...(env.flagged || []), rec];
              appendDecisionDoc(env, { ...env.arbiter, verdict: 'ESCALATE（待人工拍板，已按无人值守规则照常收尾）' });
              env.unmet.push({ step: step.id, until: step.until, rounds: k, blockers, arbitrated: true, flagged: true });
              ui.event('info', { level: 'warn', text: `⚠ AI 仲裁（${arb.tool || '无'}）判定需人工拍板：${deferReason}。无人值守不中断，照常收尾并标记待拍板` });
              saveRun(env);
              break;
            }
            // ESCALATE：调用 ui.defer 并以 awaiting-approval 结束本次运行（D-10），不占并发名额，等你处理后续跑
            await ui.defer?.({ stepId: step.id, title: step.title || step.id, reason: deferReason, blockers, arbiterOutput: arb.output });
            throw Object.assign(new Error(`需要人工拍板：${deferReason}`), { awaitingApproval: true });
          }
        }
      }
      if (ctx.loopState) {
        delete ctx.loopState[loopKey];
        if (!Object.keys(ctx.loopState).length) delete ctx.loopState;
      }
    } finally {
      ctx.iter = prevIter;
      ctx.iterPath = prevPath;
      ctx.loopPath = prevLoopPath;
      if (prevIter == null) { delete ctx.iter; delete ctx.iterPath; }
      if (!prevLoopPath.length) delete ctx.loopPath;
    }
  } else throw new Error(`未知步骤类型 ${type}`);
  env.log.push({ step: step.id, at: new Date().toISOString() });
  done();
}

// ───────── 继续执行（从失败/停止的运行记录恢复） ─────────
/** 旧记录没有保存 next：按 log 里顶层步骤的完成/跳过/退回重做顺序推算 */
function legacyNext(run, wf) {
  const ids = wf.steps.map((s) => s.id);
  let next = 0;
  for (const l of run.log || []) {
    const k = ids.indexOf(l.step);
    if (k < 0) continue;
    if (l.decision === 'redo') { const back = ids.indexOf(l.to || wf.steps[k].review); if (back >= 0) next = back; }
    else if (l.skipped || (!l.tool && !l.decision)) next = k + 1;
  }
  return next;
}

/** 旧记录没有保存 ctx：用每步成功调用的输出重建（拍板时手改过的内容取不回） */
function legacyCtx(run, runDir) {
  const steps = {};
  // 失败后你选了"忽略，把这次输出当作结果继续"的调用也算结果
  const ignored = new Set((run.log || []).filter((l) => l.failed && l.decision === 'c').map((l) => `${l.step}|${l.tool}`));
  for (const c of run.calls || []) {
    if (!(c.ok || ignored.has(`${c.stepId}|${c.tool}`)) || !c.outFile || !fs.existsSync(c.outFile)) continue;
    (steps[c.stepId] ||= { outputs: {} }).outputs[c.tool] = fs.readFileSync(c.outFile, 'utf8');
  }
  for (const s of Object.values(steps)) {
    const tools = Object.keys(s.outputs);
    s.output = tools.length === 1 ? s.outputs[tools[0]] : tools.map((t) => `### 来自 ${t} 的结果\n\n${s.outputs[t]}`).join('\n\n---\n\n');
  }
  const cwd = path.resolve(runDir, '..', '..', '..');
  const index = path.join(runDir, 'inputs', 'INDEX.md');
  const task = fs.existsSync(index) ? `${run.task}\n\n【需求素材】需求方提供了素材，请先阅读清单 ${relPath(cwd, index)}。原型图、设计稿要仔细看，界面以设计稿为准。` : run.task;
  return { task, feedback: '', runDir: relPath(cwd, runDir), steps };
}

/** 进程是否还活着（没有记录 pid 的旧记录视为不在） */
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * 分析一条运行记录能否继续执行。返回 { run, index, step, ctx, adopt }
 * index：从第几个顶层步骤继续；adopt：失败步骤留下的输出（单工具 agent 步骤才有），可直接采用
 */
export function planResume(runDir, wf) {
  const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  // 状态停在"运行中"但进程已不在或心跳超过 5 分钟，也允许继续
  const hbAge = Date.now() - Date.parse(run.updatedAt || run.startedAt || 0);
  const stale = run.status === 'running' && (!pidAlive(run.pid) || hbAge > 5 * 60 * 1000);
  if (!['failed', 'stopped', 'awaiting-approval'].includes(run.status) && !stale) throw new Error(`这条记录的状态是"${run.status}"，只有失败、已停止、待拍板或已中断的运行可以继续执行`);
  if (run.next == null && !run.calls?.length) throw new Error('这次运行还没开始执行步骤就结束了，请用这个需求重新运行');
  const index = run.next != null ? wf.steps.findIndex((s) => s.id === run.next) : legacyNext(run, wf);
  if (index < 0 || index >= wf.steps.length) throw new Error(`工作流里找不到步骤 ${run.next}，工作流可能已被修改，无法继续`);
  const ctx = run.ctx ? structuredClone(run.ctx) : legacyCtx(run, runDir);
  // T2.1: 保留 ctx.loopState 以支持循环内子步骤级续跑；旧记录没有 loopState 时退回从第 1 轮开始
  delete ctx.iter; delete ctx.iterPath; delete ctx.loopPath;
  const s = wf.steps[index];
  let adopt = null;
  let loopResume = null;
  const checkAdopt = (targetStep, extra = {}) => {
    if ((targetStep?.type || 'agent') !== 'agent') return null;
    // 只看这一步最后一次调用：被停止的调用没有输出就不提供采用；提问（[[ASK]]）不算结果
    const c = (run.calls || []).findLast((x) => x.stepId === targetStep.id);
    const text = c?.outFile && fs.existsSync(c.outFile) ? fs.readFileSync(c.outFile, 'utf8').trim() : '';
    if (text && !/\[\[ASK\]\]/.test(text)) return { tool: c.tool, file: c.outFile, timedOut: !!c.timedOut, stepId: targetStep.id, stepTitle: targetStep.title || targetStep.id, ...extra };
    return null;
  };
  if ((s.type || 'agent') === 'agent') {
    adopt = checkAdopt(s);
  } else if (s.type === 'loop' && ctx.loopState?.[s.id]) {
    const ls = ctx.loopState[s.id];
    const sub = (s.steps || []).find((x) => x.id === ls.stepId);
    loopResume = { loopId: s.id, iter: ls.iter || 1, stepId: sub?.id || ls.stepId || null, stepTitle: sub ? (sub.title || sub.id) : null };
    if (sub) adopt = checkAdopt(sub, { inLoop: s.id });
  }
  return { run, index, step: { id: s.id, title: s.title || s.id, type: s.type || 'agent' }, loopResume, ctx, adopt };
}

/** 完成后的收尾动作：失败只记录和提示，不改变工作流的完成状态 */
async function runPost(env, postOpts = {}) {
  const title = postOpts.branchOnly ? '创建需求分支' : postOpts.localOnly && postOpts.skipJira ? '本组本地提交检查点' : (resolveBranchPlan(env).enabled ? '分支 / 提交 / 回写 Jira' : '提交 / 回写 Jira');
  env.ui.event('step', { stepId: '_post', title, type: 'post', depth: 0 });
  // 起草用工作流 roles.main（没有则主工具）；辅助起草步骤优先走 lightModel 与禁工具纯文本路径，不绕过 expectModel 校验
  const tool = resolveTool('main', env.wf, env.cfg);
  const draft = (prompt, key) => callTool(tool, prompt, env, {
    stepId: '_post', title: `起草 Jira 回写 ${key}`, mode: 'read', ask: false, internal: true,
    role: 'main', useLightModel: true, disableTools: true, stage: 'post-draft', iterTag: `.${key}`,
  });
  let failed = false;
  try {
    env.postResult = await runPostActions(env, draft, postOpts);
    addArtifact(env, { title: '提交与 Jira 回写', file: path.join(env.runDir, 'post.md'), stepId: '_post' });
    failed = env.postResult.incomplete || [...env.postResult.commit, ...env.postResult.jira].some((r) => r.error);
  } catch (e) {
    if (env.signal?.aborted) throw e;
    failed = true;
    env.postResult = { error: e.message };
    env.ui.event('info', { level: 'err', text: `${title}出错：${e.message}` });
  }
  env.ui.event('step-done', { stepId: '_post', status: failed ? 'failed' : 'done' });
  saveRun(env);
}

/** 供批次规划（条件提取/受控语义辅助）与批次级 Jira 发布起草复用的轻量纯文本调用（记录完整统计并关联 batchId） */
export async function runLightDraftCall({
  prompt, cfg, cwd, runDir, ui = null, signal = null, wf = null,
  stepId = '_post', title = '辅助起草', batchId = null, groupId = null, stage = 'post-draft', keyTag = '',
}) {
  const safeUi = ui || { event: () => {} };
  const useWf = wf || { name: 'batch', __file: 'batch', roles: {}, steps: [] };
  const tool = resolveTool('main', useWf, cfg);
  fs.mkdirSync(runDir, { recursive: true });
  const env = {
    wf: useWf, wfName: useWf.name || 'batch', cfg, cwd, rootCwd: cwd, runDir,
    dryRun: false, autoApprove: true, signal, cli: false, ui: safeUi, task: '', post: {},
    inputs: [], log: [], calls: [], artifacts: [], askQ: { p: Promise.resolve() },
    startedAt: new Date().toISOString(), status: 'running', dirs: [], preDirty: new Map(),
    dirWarned: new Set(), unmet: [], fileTag: '', baselines: [], sessions: {},
    targetBranch: '', branchOverride: '', branchPrepared: false,
    batch: batchId ? { batchId, groupId } : null,
  };
  const out = await callTool(tool, prompt, env, {
    stepId, title, mode: 'read', ask: false, internal: true, role: 'main',
    useLightModel: true, disableTools: true, stage, iterTag: keyTag ? `.${keyTag}` : '',
  });
  return { out, call: env.calls.at(-1) || null };
}

/** 文件的大小与修改时间，用来判断运行前就有改动的文件有没有再被改过；文件不存在时为空串 */
function fileStamp(dir, file) {
  const st = fs.statSync(path.join(dir, file), { throwIfNoEntry: false });
  return st ? `${st.size}:${st.mtimeMs}` : '';
}

/** 运行前快照：项目目录 + 每个是 git 仓库的额外代码目录，结束时各生成一份本次运行的改动 */
function takeBaselines(env, wf, ctx, { recordDirty = true, partial = false } = {}) {
  const { cwd } = env;
  const baselines = [];
  const allDirs = uniqDirs([...env.dirs, ...stepDirsOf(wf.steps, ctx, cwd)]);
  const repoRoot = (d) => { const r = G.git(d, ['rev-parse', '--show-toplevel']); return r.code === 0 ? path.resolve(r.out.trim()) : null; };
  const seen = new Set(), names = new Set();
  const uniqName = (root) => {
    let name = path.basename(root);
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `${path.basename(root)}-${i}`;
    names.add(name.toLowerCase());
    return name;
  };
  const cwdRoot = repoRoot(cwd);
  if (cwdRoot) { G.ensureExcluded(cwd); seen.add(dirKey(cwdRoot)); baselines.push({ dir: cwd, name: '', base: G.snapshot(cwd, 'orcha: 运行前'), branch: G.getCurrentBranch(cwd), partial }); }
  for (const d of allDirs) {
    const root = repoRoot(d);
    if (!root) {
      // 目录本身不是仓库（如多个仓库的上级目录）：子仓库只记 HEAD 和未提交文件，结束时有改动再补基准（G.resolveLazy）
      for (const sub of G.findRepos(d)) {
        const r = repoRoot(sub);
        if (!r || seen.has(dirKey(r))) continue;
        seen.add(dirKey(r));
        const preFiles = G.statusFiles(r) || [];
        const preStat = Object.fromEntries(preFiles.map((f) => [f, fileStamp(r, f)]));
        baselines.push({ dir: r, name: uniqName(r), lazy: true, parent: d, head: G.git(r, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim(), branch: G.getCurrentBranch(r), preFiles, preStat, partial });
      }
      continue;
    }
    // 只列这个目录下运行前已有的改动
    if (recordDirty) env.preDirty.set(dirKey(d), G.git(d, ['status', '--porcelain', '--', '.']).out.split('\n').filter(Boolean));
    if (seen.has(dirKey(root))) continue;   // 同一个仓库只拍一次快照
    seen.add(dirKey(root));
    baselines.push({ dir: root, name: uniqName(root), base: G.snapshot(root, 'orcha: 运行前'), branch: G.getCurrentBranch(root), partial });
  }
  return baselines;
}

/** 渲染「人工拍板与前序交接上下文」Markdown 块（供 {{handoff}} 模板注入并落盘 handoff.md） */
export function renderHandoffBlock(handoff, handoffFileRel = '') {
  if (!handoff) return '';
  const lines = ['## 人工拍板与前序交接上下文'];
  lines.push(`- **来源记录**：\`${handoff.parentRunId || '-'}\`${handoff.key ? `（目标单号：\`${handoff.key}\`）` : ''}`);
  if (handoffFileRel) lines.push(`- **交接文件**：\`${handoffFileRel}\``);
  if (handoff.decision) lines.push('', '### 【人工拍板结论 / 增量修改要求】', handoff.decision);
  if (handoff.question) lines.push('', '### 【原待拍板事项】', handoff.question);
  if (handoff.history?.length) {
    lines.push('', '### 【前序拍板演进】', ...handoff.history.map((h) => `- 记录 \`${h.runId}\`：${h.decision}`));
  }
  if (handoff.features?.length) {
    lines.push('', '### 【相关功能与影响范围】', ...handoff.features.map((f) => `- ${f}`));
  }
  if (handoff.codeFiles?.length) {
    lines.push('', '### 【已定位代码文件与位置】', ...handoff.codeFiles.map((f) => `- \`${f.file}${f.lines ? `:${f.lines}` : ''}\``));
  }
  if (handoff.commits?.length) {
    lines.push('', '### 【已有前置提交】', ...handoff.commits.map((c) => `- \`${c.repo}\` @ \`${c.branch || '-'}\` \`${c.commit.slice(0, 8)}\`${c.files?.length ? `（${c.files.slice(0, 8).join(', ')}）` : ''}`));
  }
  const refs = [];
  if (handoff.artifactRefs?.locateFile) refs.push(`- 前序定位结论文件：\`${handoff.artifactRefs.locateFile}\``);
  if (handoff.artifactRefs?.reviewFile) refs.push(`- 前序审核报告文件：\`${handoff.artifactRefs.reviewFile}\``);
  for (const df of handoff.artifactRefs?.diffFiles || []) refs.push(`- 前序代码变更 diff：\`${df}\``);
  for (const ofile of handoff.omcFiles || []) refs.push(`- 已有分析文档：\`${ofile}\``);
  if (refs.length) lines.push('', '### 【关联产物与分析文件】', ...refs);
  if (handoff.prevImpl) lines.push('', '### 【前序实现 / 修复交付摘要】', handoff.prevImpl);
  if (handoff.skipLocate) {
    lines.push('', '### 【增量执行准则（已跳过重复定位）】',
      '1. 本次已承接前序定位结论与代码文件，**严禁重新查询 Jira、重新下载附件、全仓盲搜或重做首轮复现**；',
      '2. 直接以上述代码文件、已有前置提交与前序定位结论为起点，严格按【人工拍板结论】做增量修改；',
      '3. 保留前序已认可的改动，仅针对拍板意见调整或补充，不要无故回退；',
      '4. 若人工拍板指向相邻参照逻辑（如参照其他统计/汇总实现），允许对该参照点及直接相关文件做**小范围定向查阅与修改**，不要因超出首轮定位行号而机械判定「定位不成立」；',
      '5. 审核必须以【人工拍板结论】为最高业务口径，不得对已人工拍板的口径再提异议或重复列入【需拍板】；有代码证据证明拍板意见做不成的除外，照列【需拍板】并写明原因。');
  } else {
    lines.push('', '### 【增量执行准则（已重新定位）】',
      '1. 请以本轮新定位结论结合【人工拍板结论】执行增量修改；',
      '2. 保留前序已认可的改动，审核以【人工拍板结论】为最高业务口径，不得对已拍板口径再提异议；有代码证据证明拍板意见做不成的除外，照列【需拍板】并写明原因。');
  }
  return lines.join('\n');
}

/**
 * 运行工作流。返回 { ok, runDir, error? }
 * inputs: { files: [路径], links: [网址] } 需求素材，会整理到 runDir/inputs 并附在需求后面
 * resume: { runId, adopt } 继续执行一条失败/停止的运行记录（写回原记录目录）；adopt 表示采用失败步骤已有的输出，从下一步继续
 * post: { push, jira, autoBranch?, branch? } 需求分支、完成后一律本地提交（push 时再拉取并推送）、回写 Jira（见 postrun.js normalizePost）
 * handoff: 拍板后/增量修改交接包（承接前序定位结论与代码文件，可跳过 locate 并可选覆盖 impl 模型）
 */
export async function runWorkflow(wf, { task, inputs, cfg, cwd, ui, dryRun = false, autoApprove = false, signal, cli = false, resume = null, post = {}, batch = null, handoff = null }) {
  if (!cfg.main) throw new Error('还没设置主工具');
  let runId = resume ? path.basename(resume.runId) : new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (!resume) {
    if (batch?.groupId) runId = `${runId}-${batch.groupId}`;
    let cand = path.join(cwd, '.orcha', 'runs', runId);
    if (fs.existsSync(cand)) runId = `${runId}-${crypto.randomBytes(2).toString('hex')}`;
  }
  const newRunDir = path.join(cwd, '.orcha', 'runs', runId);
  const legacyRunDir = path.join(cwd, '.aiflow', 'runs', runId);
  const runDir = resume && !fs.existsSync(newRunDir) && fs.existsSync(legacyRunDir) ? legacyRunDir : newRunDir;
  const plan = resume ? planResume(runDir, wf) : null;
  fs.mkdirSync(runDir, { recursive: true });
  const wfName = wf.name || path.basename(wf.__file || 'wf', '.json');
  const env = { wf, wfName, cfg, cwd, rootCwd: cwd, runDir, dryRun, autoApprove, signal, cli, ui, task, post: normalizePost(post), batch: batch || null, inputs: [], log: [], calls: [], artifacts: [], askQ: { p: Promise.resolve() }, startedAt: new Date().toISOString(), status: 'running',
    dirs: [], preDirty: new Map(), dirWarned: new Set(), unmet: [], fileTag: '', baselines: [], sessions: {}, targetBranch: '', branchOverride: '', branchPrepared: false,
    parentRunId: '', handoff: null, modelOverrides: null, decisionContext: null, branchPlan: null,
    pendingJiraKeys: [], unfixedJiraKeys: [], unreportedJiraKeys: [], flaggedJiraKeys: [] };
  const ctx = plan ? plan.ctx : { task, feedback: '', handoff: '', handoffMeta: null, runDir: relPath(cwd, runDir), steps: {} };
  env.ctx = ctx;
  if (plan) {
    const r = plan.run;
    Object.assign(env, { task: r.task, startedAt: r.startedAt, inputs: r.inputs || [], log: r.log || [], calls: r.calls || [], artifacts: r.artifacts || [],
      dirs: r.dirs || [], unmet: r.unmet || [], preDirty: new Map(Object.entries(r.preDirty || {})),
      // 先沿用原值，续跑在进入步骤前就失败时也不会把它们弄丢
      next: plan.step.id, baselines: r.baselines || [], sessions: r.sessions ? structuredClone(r.sessions) : {},
      parentRunId: r.parentRunId || '',
      handoff: r.handoff ? structuredClone(r.handoff) : null,
      modelOverrides: r.modelOverrides ? { ...r.modelOverrides } : null,
      // 之前已标记待拍板（done-flagged）的循环：续跑后收尾仍按待拍板规则处理，不能变成 done-arbitrated 全量回写流转
      flagged: (r.flagged || []).map(({ jiraBlock, ...f }) => ({ ...f, output: jiraBlock || '' })),
      targetBranch: r.targetBranch || '', branchOverride: r.branchOverride || '', branchPrepared: !!r.branchPrepared });
    if (env.post.autoBranch === false && !env.post.branch) {
      env.branchOverride = '';
      env.targetBranch = '';
      env.branchPrepared = false;
    } else if (env.post.branch && env.post.branch !== env.targetBranch) {
      env.branchOverride = env.post.branch;
      env.branchPrepared = false;
    } else if (!env.post.branch && env.targetBranch && !env.branchOverride) {
      env.branchOverride = env.targetBranch;
    }
    // 续跑产生的提示词/输出文件带 .c<第几次续跑>，不覆盖原来的
    env.fileTag = `.c${env.log.filter((l) => l.resumed).length + 1}`;
    env.log.push({ resumed: true, from: plan.step.id, adopted: !!resume.adopt, autoApprove, at: new Date().toISOString() });
    // 只保留续跑起点那一步的中断会话标记（采用旧输出时不续接），避免其它步骤误续接旧会话
    env.resumedRun = true;
    const resumeStep = wf.steps[plan.index];
    const resumeIds = new Set(plan.loopResume?.stepId ? [plan.loopResume.stepId] : [resumeStep.id, ...(resumeStep.type === 'parallel' ? (resumeStep.steps || []).map((x) => x.id) : [])]);
    for (const [k, s] of Object.entries(env.sessions)) {
      if (s?.interrupted && (resume.adopt || !resumeIds.has(k.split(':')[1]))) delete s.interrupted;
    }
    // 从自动执行阶段里继续：仍然不打扰
    const qi = wf.autoAfter ? wf.steps.findIndex((s) => s.id === wf.autoAfter) : -1;
    env.quiet = qi >= 0 && plan.index + (resume.adopt ? 1 : 0) > qi;
  }
  ensureExitHooks();
  activeEnvs.add(env);
  ui.event('run-start', { workflow: wfName, main: cfg.main, runDir, task: env.task, runId, resumed: !!plan });
  saveRun(env);
  try {
    if (plan) {
      // 沿用最初的运行前快照，代码变更覆盖整个过程；快照已不存在（旧记录或被 git gc 清掉）的仓库只能从现在开始记，另存一份
      await prepareBranchPlan(env, plan.run.branchPlan || null);
      const old = plan.run.baselines || [];
      const alive = (b) => (b.lazy && !b.base) || G.git(b.dir, ['cat-file', '-e', `${b.base}^{commit}`]).code === 0;
      if (!old.length && !env.calls.length) {
        env.baselines = takeBaselines(env, wf, ctx);   // 上次在分支检查就停下了，还没动过代码
      } else if (!old.length) {
        env.baselines = takeBaselines(env, wf, ctx, { recordDirty: false, partial: true });
        ui.event('info', { level: 'warn', text: '这条记录没有保存运行前快照，代码变更只记录继续执行这部分，另存为 changes*.resumed.diff' });
      } else {
        env.baselines = old.map((b) => {
          const item = alive(b) ? { ...b } : { ...b, base: G.snapshot(b.dir, 'orcha: 运行前'), partial: true };
          if (item.lazy && !item.base) delete item.unchanged;
          return item;
        });
        // 刚切了分支的仓库之前没有被改动过，按切换后的状态重新记
        const moved = env.baselines.filter((b) => findRepoState(env.branchPlan, b.dir)?.switched && !b.base);
        if (moved.length) {
          const fresh = takeBaselines(env, wf, ctx, { recordDirty: false });
          env.baselines = env.baselines.map((b) => {
            const now = moved.includes(b) && fresh.find((x) => dirKey(x.dir) === dirKey(b.dir));
            if (!now) return b;
            // 上次运行留在工作区的改动仍算本次运行的，不能当成运行前就有
            const before = new Set(b.preFiles || []);
            return { ...now, preFiles: now.preFiles.filter((f) => before.has(f)), preStat: b.preStat };
          });
        }
        for (const b of env.baselines.filter((x) => x.partial)) ui.event('info', { level: 'warn', text: `${b.dir} 的运行前快照已不存在，代码变更只记录继续执行这部分` });
      }
      const lr = plan.loopResume;
      ui.event('info', { level: 'info', text: lr
        ? `从第 ${plan.index + 1} 步"${plan.step.title}"第 ${lr.iter} 轮${lr.stepTitle ? `的子步骤"${lr.stepTitle}"` : ''}继续执行（共 ${wf.steps.length} 步）`
        : `从第 ${plan.index + 1} 步"${plan.step.title}"继续执行（共 ${wf.steps.length} 步）` });
    } else {
      env.dirs = uniqDirs(resolveDirs([...(wf.dirs || []), ...(inputs?.dirs || [])], cwd, ctx)).filter((d) => dirKey(d) !== dirKey(cwd));
      env.next = wf.steps[0]?.id;
    }
    if (!plan && handoff) {
      env.parentRunId = handoff.parentRunId || '';
      const handoffFile = path.join(runDir, 'handoff.md');
      const handoffRel = relPath(cwd, handoffFile);
      const canInheritLocate = Boolean(handoff.skipLocate && handoff.prevLocate);
      const effectiveHandoff = { ...handoff, skipLocate: canInheritLocate };
      const handoffMd = renderHandoffBlock(effectiveHandoff, handoffRel);
      fs.writeFileSync(handoffFile, handoffMd + '\n');
      addArtifact(env, { title: '拍板交接上下文', file: handoffFile, stepId: '_handoff' });
      // run.json 仅保存精简元数据（不含大段 prevLocate/prevImpl/prevReview），防止 run.json 膨胀
      env.handoff = {
        parentRunId: effectiveHandoff.parentRunId || '',
        key: effectiveHandoff.key || '',
        decision: effectiveHandoff.decision || '',
        skipLocate: canInheritLocate,
        implModel: effectiveHandoff.implModel || '',
        targetKeys: effectiveHandoff.targetKeys || [],
        commits: effectiveHandoff.commits || [],
        artifactRefs: effectiveHandoff.artifactRefs || {},
        history: effectiveHandoff.history || [],
        branches: effectiveHandoff.branches || null,
        handoffFile,
      };
      ctx.handoff = handoffMd;
      ctx.handoffMeta = {
        parentRunId: env.handoff.parentRunId,
        key: env.handoff.key,
        skipLocate: canInheritLocate,
        targetKeys: env.handoff.targetKeys,
      };
      if (effectiveHandoff.implModel) {
        env.modelOverrides = { impl: effectiveHandoff.implModel };
      }
      if (canInheritLocate) {
        // 保持原始纯净定位结论（不外层套娃），供后续步骤及链式二次承接直接复用
        ctx.steps.locate = {
          output: handoff.prevLocate,
          outputs: { inherited: handoff.prevLocate },
          inheritedFrom: env.parentRunId,
        };
        ui.event('info', { level: 'ok', text: `已承接记录 ${env.parentRunId} 的定位结论与代码文件，跳过「定位与复现」，直接按拍板意见修改${effectiveHandoff.implModel ? `（实现模型：${effectiveHandoff.implModel}）` : ''}` });
      } else {
        ui.event('info', { level: 'info', text: `已加载记录 ${env.parentRunId} 的拍板交接上下文（将重新执行定位）` });
      }
      saveRun(env);
    }
    // 需求文字或其中引用的本地文档里有 Figma / Confluence 链接时，也自动整理素材
    if (!plan && (inputs?.files?.length || inputs?.links?.length || hasAutoLinks(task, cfg))) {
      const r = await prepareInputs({ runDir, cwd, task, files: inputs?.files || [], links: inputs?.links || [], cfg, ui });
      env.inputs = r.items;
      ctx.task = `${task}\n\n${r.section}`;
      addArtifact(env, { title: '需求素材', file: r.indexFile, stepId: '_inputs' });
    }
    // 放在交接上下文和素材落盘之后：分支检查没通过而停下时，续跑还能拿到拍板范围和素材
    if (!plan) {
      await prepareBranchPlan(env, null);
      env.baselines = takeBaselines(env, wf, ctx);
    }
    if (env.branchPlan) markBaselines(env);
    if (env.dirs.length) ui.event('info', { level: 'info', text: `额外代码目录：${env.dirs.join('、')}` });
    if (!dryRun) checkPostOptions(env);
    saveRun(env);
    let start = plan?.index ?? 0;
    if (plan && resume.adopt) {
      if (!plan.adopt) throw new Error(`步骤"${plan.step.title}"没有可采用的输出`);
      const out = fs.readFileSync(plan.adopt.file, 'utf8').trim();
      if (plan.adopt.inLoop) {
        const loopStep = wf.steps[start];
        const subIdx = (loopStep.steps || []).findIndex((x) => x.id === plan.adopt.stepId);
        const subStep = subIdx >= 0 ? loopStep.steps[subIdx] : null;
        if (!subStep) throw new Error(`循环"${loopStep.title || loopStep.id}"里找不到子步骤 ${plan.adopt.stepId}`);
        ctx.steps[subStep.id] = { output: out, outputs: { [plan.adopt.tool]: out } };
        artifactFromOutput(env, subStep, out);
        env.log.push({ step: subStep.id, inLoop: loopStep.id, adopted: true, at: new Date().toISOString() });
        const nextSub = loopStep.steps[subIdx + 1];
        ctx.loopState ||= {};
        ctx.loopState[loopStep.id] = { ...(ctx.loopState[loopStep.id] || { iter: plan.loopResume?.iter || 1 }), stepId: nextSub ? nextSub.id : '__after_steps__' };
        ui.event('info', { level: 'ok', text: `已采用子步骤"${subStep.title || subStep.id}"之前的输出，从${nextSub ? `子步骤"${nextSub.title || nextSub.id}"` : '本轮结束判定'}继续` });
      } else {
        const step = wf.steps[start];
        ctx.steps[step.id] = { output: out, outputs: { [plan.adopt.tool]: out } };
        artifactFromOutput(env, step, out);
        env.log.push({ step: step.id, adopted: true, at: new Date().toISOString() });
        ui.event('info', { level: 'ok', text: `已采用步骤"${plan.step.title}"之前的输出，从下一步继续` });
        start++;
      }
    }
    // 续跑补位：起点之前的顶层 agent 步骤既没有输出也没有跳过记录（如旧记录没有 locate），只补跑这些缺失步骤，再从原起点继续
    if (plan) {
      const skipped = new Set(env.log.filter((l) => l.skipped && l.step).map((l) => l.step));
      const missing = wf.steps.slice(0, plan.index).filter((s) => (s.type || 'agent') === 'agent' && !ctx.steps[s.id] && !skipped.has(s.id));
      // 补跑期间 next 仍指向原起点：补跑失败后再续跑，只会再补缺失步骤，不会把已完成的步骤重跑一遍
      env.next = wf.steps[start]?.id ?? env.next;
      for (const s of missing) {
        ui.event('info', { level: 'warn', text: `原记录缺少步骤"${s.title || s.id}"的结果，先补跑该步骤` });
        env.log.push({ step: s.id, backfill: true, at: new Date().toISOString() });
        saveRun(env);
        await runOne(s, ctx, env, 0, false, wf.steps);
      }
    }
    // 沿用已有定位（续跑或承接前序记录）时不会再执行定位步，这里补查一次改动涉及的仓库是否可用
    const gated = dryRun ? null : wf.steps.find((s, i) => s.repoGate && ctx.steps[s.id]?.output && (i < start || ctx.steps[s.id].inheritedFrom));
    if (gated) {
      const gateNote = applyRepoGate(env, ctx, gated.id);
      if (gateNote && !ctx.steps[gated.id].output.includes(gateNote)) ctx.steps[gated.id].output += `\n\n${gateNote}`;
    }
    await runSteps(wf.steps, ctx, env, 0, start);
    // 解析并持久化三态 [[JIRA]] 清单结果（含明确未处理的 pendingJiraKeys）
    try {
      const jc = J.getJiraConfig(cfg);
      const wlKeys = env.batch?.whitelistKeys || null;
      const scKeys = !wlKeys && env.handoff?.targetKeys?.length ? env.handoff.targetKeys : null;
      const parsed = collectJiraKeys(env, jc.conf.projects, { whitelistKeys: wlKeys, scopeKeys: scKeys });
      env.pendingJiraKeys = parsed.pending || [];
      env.unfixedJiraKeys = parsed.unfixed || [];
      env.unreportedJiraKeys = parsed.unreported || [];
      env.flaggedJiraKeys = parsed.flagged || [];
    } catch { /* ignore */ }
    const hardUnmet = env.unmet.filter((u) => !u.arbitrated);
    const hasArbitrated = env.unmet.some((u) => u.arbitrated) || env.arbiter?.verdict === 'APPROVE_WITH_RISKS';
    if (!env.flagged?.length && env.unmet.some((u) => u.flagged)) env.flagged = env.unmet.filter((u) => u.flagged).map((u) => ({ step: u.step, reason: 'AI 仲裁判定需人工拍板', blockers: u.blockers, output: '' }));
    const hasFlagged = !!(env.flagged?.length || env.flaggedJiraKeys?.length);
    env.status = hardUnmet.length ? 'done-unmet' : hasFlagged ? 'done-flagged' : hasArbitrated ? 'done-arbitrated' : 'done';
    const doneLike = ['done', 'done-arbitrated', 'done-flagged'].includes(env.status);
    const bpEnd = resolveBranchPlan(env);
    if (!dryRun) {
      // 批次模式（commitOnly=true）：单组仅做本地提交形成检查点，推送与 Jira 回写留待批次集成门禁通过后由编排器统一发布
      if (env.batch?.commitOnly && doneLike) {
        await runPost(env, {
          localOnly: true,
          skipJira: true,
          whitelistKeys: env.batch.whitelistKeys || null,
          unmetNote: '',
        });
      } else if (doneLike && (env.baselines.length || env.post.jira || bpEnd.enabled)) {
        // 完成类状态一律本地提交（post.push 时再拉取并推送）；AI 拍板（done-arbitrated）与 done 一样完整收尾；
        // done-flagged（审核未通过但无人值守不中断）同样完整收尾，被点名的单子只评论不流转（见 postrun.runPostActions）
        await runPost(env);
      } else if (env.status === 'done-unmet' && env.baselines.length) {
        const unmetNote = bpEnd.enabled
          ? '没有达到结束条件，已在需求分支仅做本地提交（不推送、不回写 Jira）'
          : '没有达到结束条件，仅做本地提交（不推送、不回写 Jira）';
        await runPost(env, { localOnly: true, skipJira: true, unmetNote });
      }
    }
    const flaggedKeys = env.postResult?.flagged?.map((f) => f.key) || env.flaggedJiraKeys.map((f) => f.key);
    const reviewFailed = !!env.flagged?.length;
    const related = loadRelatedIssues(runDir).filter((x) => !x.decided);
    if (related.length) {
      const high = related.filter((x) => x.level === 'high').length;
      ui.event('info', { level: 'warn', text: `审核记录了 ${related.length} 条关联问题${high ? `（高危 ${high} 条）` : ''}，非本次引入，不影响本次完成；可在记录页或用 orcha run related ${path.basename(runDir)} 逐条决定是否修改` });
    }
    ui.event('done', { runDir, status: env.status, unmet: hardUnmet.length > 0, arbitrated: env.status === 'done-arbitrated', flagged: env.status === 'done-flagged', flaggedKeys, reviewFailed });
    return {
      ok: true, status: env.status, runDir, unmet: hardUnmet.length > 0, arbitrated: env.status === 'done-arbitrated',
      flagged: env.status === 'done-flagged', flaggedKeys, reviewFailed,
      postResult: env.postResult || null,
      pendingJiraKeys: env.pendingJiraKeys, unfixedJiraKeys: env.unfixedJiraKeys, unreportedJiraKeys: env.unreportedJiraKeys,
    };
  } catch (e) {
    if (e?.awaitingApproval) {
      env.status = 'awaiting-approval';
      env.error = e.message;
      ui.event('info', { level: 'warn', text: `⏸ ${e.message}（本次运行已暂停释放并发名额，处理后可从记录页“继续执行”）` });
      return { ok: false, status: 'awaiting-approval', awaitingApproval: true, runDir, error: e.message, ...(e.branchBlocked ? { branchBlocked: e.branchBlocked } : {}) };
    }
    if (env.signal?.aborted) {
      env.status = 'stopped';
      const rsn = typeof env.signal.reason === 'string' && env.signal.reason ? env.signal.reason : 'user-stop';
      env.stopReason ||= rsn;
    } else {
      env.status = 'failed';
      if (!env.stopReason && env.calls.at(-1)?.timedOut) env.stopReason = 'timeout';
      else if (!env.stopReason && e?.stopReason) env.stopReason = e.stopReason;
    }
    env.error = e.message;
    ui.event('error', { message: e.message, runDir });
    return { ok: false, status: env.status, runDir, error: e.message, stopReason: env.stopReason || null };
  } finally {
    activeEnvs.delete(env);
    // 本次运行带来的全部代码改动（与运行前的工作区快照对比，不含你运行前已有的改动）
    for (const b of dryRun ? [] : env.baselines) {
      try {
        if (!G.resolveLazy(b)) continue;
        const after = G.snapshot(b.dir, 'orcha: 运行后');
        // 惰性记录的仓库没有运行前内容，排除运行前就未提交的文件
        const only = b.lazy ? G.listChangedFiles(b.dir, b.base, after).filter((f) => !(b.preFiles || []).includes(f)) : undefined;
        const d = only?.length === 0 ? '' : G.diff(b.dir, b.base, after, only);
        if (d.trim()) {
          const tag = `${b.name ? `.${b.name}` : ''}${b.partial ? '.resumed' : ''}`;
          const file = path.join(runDir, `changes${tag}.diff`);
          fs.writeFileSync(file, d);
          fs.writeFileSync(path.join(runDir, `changes${tag}.stat.txt`), G.diffStat(b.dir, b.base, after, only));
          const label = [b.partial ? '继续执行部分' : '', b.name].filter(Boolean).join(' · ');
          addArtifact(env, { title: label ? `代码变更（${label}）` : '代码变更', file, stepId: '_changes', kind: 'diff' });
        }
      } catch (e) { ui.event('info', { level: 'warn', text: `生成代码变更记录失败（${b.dir}）：${e.message}` }); }
    }
    // 在 changes*.diff 落盘后再提取结构化拍板/交接上下文，确保 codeFiles / diffFiles 完整
    try {
      const shouldExtract = Boolean(
        env.ctx?.steps?.locate?.output
        || env.postResult?.commit?.length
        || env.flagged?.length
        || env.flaggedJiraKeys?.length
        || ['done-flagged', 'awaiting-approval'].includes(env.status),
      );
      if (shouldExtract) {
        env.decisionContext = extractDecisionContext(env, runDir);
        if (!dryRun && ['done-flagged', 'awaiting-approval'].includes(env.status)) {
          const docFile = writeDecisionHandoffDoc(runDir, env.decisionContext, env);
          addArtifact(env, { title: '拍板交接摘要', file: docFile, stepId: '_decision' });
        }
      }
    } catch { /* 拍板上下文提取失败不影响收尾落盘 */ }
    env.endedAt = new Date().toISOString();
    saveRun(env);
  }
}
