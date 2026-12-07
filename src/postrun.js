// 工作流完成后的收尾动作（运行页 / 定时任务 / CLI 可勾选）：
//   commit：把本次运行改动的文件提交 → pull → push（保护分支只本地提交）
//   jira：  需求里的编号 + 步骤输出 [[JIRA]] 清单里「已修复」的编号，起草四段原因分析并回写，流转到「已解决」；推送成功后再流转到「开发联测」
//   多个编号合并为一次提交，提交说明列出所有编号
// 只在工作流状态为 done 时执行（done-unmet / 失败 / 停止 / dry-run 都不执行）。
// 任何失败都只记录和提示，不改变工作流本身的完成状态；被"停止"时抛出，由 runner 记为已停止。
import fs from 'node:fs';
import path from 'node:path';
import * as G from './git.js';
import * as J from './jira.js';

// 不提交的目录（任意层级）：aiflow 运行记录、OMC 状态
const SKIP_DIRS = new Set(['.aiflow', '.omc']);
const DEFAULT_PROTECTED = ['master', 'main'];

const firstLine = (t) => (String(t || '').split('\n').map((s) => s.trim()).find(Boolean) || '').slice(0, 60);
const splitList = (v) => String(v || '').split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
/** 保护分支；没配置或清空时都按默认 master,main，避免误推主干 */
function getProtectedBranches(cfg) {
  const list = splitList(cfg.commit?.protectedBranches);
  return list.length ? list : DEFAULT_PROTECTED;
}
const isSkipped = (f) => f.split('/').some((seg) => SKIP_DIRS.has(seg));

/** 运行开始时的预检：配置不全、没识别到编号时提前提示，并列出将要回写的编号（不阻止运行） */
export function checkPostOptions(env) {
  const { post, cfg, task, ui } = env;
  if (post?.jira) {
    const { conf, missing } = J.getJiraConfig(cfg);
    const keys = J.extractJiraKeys(task, conf.projects);
    if (missing.length) ui.event('info', { level: 'warn', text: `已勾选回写 Jira，但设置里缺少：${missing.join('、')}。完成后不会回写` });
    else if (!keys.length) ui.event('info', { level: 'info', text: `需求里没有编号（项目前缀：${conf.projects.join('、')}），完成后以执行步骤列出的「已修复」单子为准回写` });
    else ui.event('info', { level: 'info', text: `完成后将回写 Jira：${keys.join('、')}（需求里出现的编号都会回写，只是参考的编号请不要写在需求里）` });
  }
  const lazy = env.baselines.filter((b) => b.lazy);
  if (lazy.length) ui.event('info', { level: 'info', text: `代码目录下找到 ${lazy.length} 个子仓库，结束时只处理有新改动的仓库：${lazy.map((b) => b.name).join('、')}` });
  if ((post?.commit || post?.jira) && !env.baselines.length) ui.event('info', { level: 'warn', text: `已勾选${post.commit ? '自动提交' : '回写 Jira'}，但项目和代码目录（含下面 3 层子目录）里都没有 git 仓库，完成后不会提交、不会回写` });
}

/**
 * 要回写的编号：需求里的编号 + 步骤输出 [[JIRA]] 清单里「已修复」的编号；清单标为「未修复」的排除。
 * 同一编号以后面步骤的标注为准。返回 { keys, unfixed: [{ key, why }] }
 */
export function collectJiraKeys(env, projects) {
  const mark = new Map();
  for (const s of Object.values(env.ctx?.steps || {})) {
    for (const m of String(s?.output || '').matchAll(/\[\[JIRA\]\]([\s\S]*?)\[\[\/JIRA\]\]/g)) {
      for (const line of m[1].split('\n')) {
        const x = line.match(/^[\s\-*|]*([A-Za-z][A-Za-z0-9_]*-\d+)[\s|:：]*(已修复|未修复)[\s|:：]*(.*)$/);
        const key = x && J.extractJiraKeys(x[1], projects)[0];
        if (key) { mark.delete(key); mark.set(key, { fixed: x[2] === '已修复', why: x[3].replace(/\|/g, ' ').trim() }); }
      }
    }
  }
  const fromTask = J.extractJiraKeys(env.task, projects);
  const all = [...new Set([...fromTask, ...mark.keys()])];
  return {
    keys: all.filter((k) => mark.get(k)?.fixed ?? true),
    unfixed: all.filter((k) => mark.get(k)?.fixed === false).map((k) => ({ key: k, why: mark.get(k).why })),
  };
}

/** 每个仓库本次运行改动、可以提交的文件。运行前就有改动的文件跳过（避免把你之前的改动一起提交） */
function collectRepoChanges(env) {
  const repos = [];
  for (const b of env.baselines) {
    if (!G.resolveLazy(b)) continue;   // 惰性记录的子仓库没有新改动
    const root = G.getRepoRoot(b.dir);
    const after = G.snapshot(b.dir, 'aiflow: 收尾');
    const changed = G.listChangedFiles(b.dir, b.base, after);
    // 运行中被提交进 HEAD 的改动不需要再提交：只取相对 HEAD 仍有差异的文件
    const dirtyNow = new Set(G.listChangedFiles(b.dir, 'HEAD', after));
    const preDirty = new Set(b.lazy ? b.preFiles || [] : G.listSnapshotDirty(b.dir, b.base));
    const files = [], skipped = [];
    for (const f of changed) {
      if (!dirtyNow.has(f) || isSkipped(f)) continue;
      (preDirty.has(f) ? skipped : files).push(f);
    }
    repos.push({ dir: root, name: path.basename(root), base: b.base, after, files, skipped, partial: !!b.partial, lazy: !!b.lazy, headMoved: !!b.headMoved });
  }
  return repos;
}

/** 单个仓库：提交 → （非保护分支）pull → push */
async function commitRepo(repo, message, protectedBranches, signal) {
  const r = { repo: repo.name, dir: repo.dir, files: repo.files, skipped: repo.skipped, branch: G.getCurrentBranch(repo.dir) };
  if (!r.branch) return { ...r, error: '当前是分离 HEAD，不提交' };
  try { r.commit = await G.commitFiles(repo.dir, repo.files, message, { signal }); } catch (e) {
    if (signal?.aborted) throw e;
    return { ...r, error: e.message };
  }
  if (protectedBranches.includes(r.branch)) return { ...r, pushSkipped: `${r.branch} 是保护分支，只做本地提交，不推送` };
  const upstream = G.getUpstream(repo.dir, r.branch);
  const remote = upstream?.remote || 'origin';
  if (!G.hasRemote(repo.dir, remote)) return { ...r, pushSkipped: `没有 ${remote} 远端，不推送` };
  const others = G.listUnpushed(repo.dir, remote).filter((c) => c !== r.commit);
  if (others.length) return { ...r, pushSkipped: `还有 ${others.length} 个不是本次创建的未推送提交，请自行确认后推送` };
  if (upstream) {
    const p = await G.pullMerge(repo.dir, { signal });
    if (signal?.aborted) throw new Error('已停止');
    if (!p.ok) {
      const why = p.conflicts?.length ? `拉取时有冲突（${p.conflicts.join('、')}）` : `拉取失败：${p.err}`;
      return { ...r, error: `${why}，${p.stillMerging ? '仓库仍处于合并中，请手动执行 git merge --abort' : '已恢复原状'}，未推送` };
    }
  }
  const ps = await G.pushBranch(repo.dir, r.branch, upstream, { signal });
  if (signal?.aborted) throw new Error('已停止');
  return ps.ok ? { ...r, pushed: true } : { ...r, error: `推送失败：${ps.err}` };
}

/** 截断长文本，保留开头 */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n……（已截断，共 ${s.length} 字）` : s);

/** 起草回写内容的提示词：依据需求、各步骤输出和代码改动 */
function buildDraftPrompt(env, issue, repos) {
  const outputs = Object.entries(env.ctx.steps || {})
    .map(([id, s]) => `### 步骤 ${id}\n${clip(String(s?.output || ''), 4000)}`).join('\n\n');
  const diffs = repos.map((r) => `### 仓库 ${r.name}\n${clip(G.diff(r.dir, r.base, r.after, r.lazy ? r.files : undefined), 15000)}`).join('\n\n');
  return [
    `你在为 Jira 单子 ${issue.key}「${issue.summary}」起草修复说明，回写到 Jira 给产品和测试看。只输出下面的格式，不要输出其它内容，不要修改任何文件：`,
    '', ...J.CAUSE_SECTIONS.flatMap((s) => [s, '……']), '【备注】', '……', '',
    '要求：',
    '- 【问题原因】写清因果链：哪个模块的什么逻辑，在什么条件下导致了什么现象；注明根因分类（回归 / 历史遗留 / 其它）',
    '- 【解决方案】改了什么、为什么这样改；文件写仓库相对路径',
    '- 【影响范围】受影响的页面 / 功能 / 接口；没有波及也要写明"仅影响 xxx"',
    '- 【预防措施】新增了哪些测试或检查项，以及如何避免再犯',
    '- 【备注】本次修改摘要，1–2 句',
    '- 每段 1–5 行，段落标题各自独占一行；只依据下面的材料，不要编造',
    '- 禁止写入账号、密码、手机号、IP 地址、密钥（Jira 描述里的测试账号也不要抄）',
    '', `## 需求\n${env.task}`, '', `## Jira 描述\n${clip(issue.description || '（空）', 4000)}`,
    '', `## 各步骤输出\n${outputs || '（无）'}`, '', `## 代码改动\n${diffs || '（无）'}`,
  ].join('\n');
}

/** 拆出四段原因分析和备注 */
function parseDraft(text) {
  const t = J.normalizeText(text);
  const i = t.search(/^【备注】/m);
  const start = t.search(/^【问题原因】/m);
  if (start < 0 || i < 0 || i < start) return { error: '起草结果格式不对（缺少【问题原因】或【备注】）' };
  const cause = t.slice(start, i).trim();
  const remark = t.slice(i + '【备注】'.length).trim();
  const bad = J.validateCause(cause) || (!remark ? '【备注】为空' : '');
  return bad ? { error: bad } : { cause, remark };
}

/** 回写一个编号；返回结果记录。回写成功后流转失败时，记录里保留"已回写"，避免你以为没写而重跑造成重复评论 */
async function writeBackIssue(env, conf, issue, repos, pushedAll, draft) {
  const rec = { key: issue.key, summary: issue.summary };
  const changedRepos = repos.filter((r) => r.files.length);
  const service = changedRepos.map((r) => `${r.name} ${G.getCurrentBranch(r.dir) || '(分离HEAD)'}`).join('\n');
  const out = await draft(buildDraftPrompt(env, issue, changedRepos), issue.key);
  const d = parseDraft(out);
  if (d.error) return { ...rec, error: `起草失败：${d.error}` };
  for (const [name, text] of [['原因分析', d.cause], ['影响的服务', service], ['备注', d.remark]]) {
    const bad = J.findSensitive(text, issue.rawText, issue.key);
    if (bad) return { ...rec, error: `${name}${bad}，未回写` };
  }
  const dir = path.join(env.runDir, 'jira');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${issue.key}.md`), `${d.cause}\n\n【影响的服务】\n${service}\n\n【备注】\n${d.remark}\n`);
  const u = await J.updateFix(conf, issue.key, { cause: d.cause, service, remark: d.remark }, dir);
  rec.written = true;
  rec.status = u.status;
  if (pushedAll && u.status !== conf.pushedStatus) {
    try {
      await J.transitionTo(conf, issue.key, conf.pushedStatus);
      rec.status = conf.pushedStatus;
    } catch (e) {
      if (env.signal?.aborted) throw e;
      return { ...rec, error: `已回写原因分析/影响的服务/备注，状态为「${rec.status}」，但流转到「${conf.pushedStatus}」失败：${e.message}`, auth: e.auth };
    }
  }
  return rec;
}

/**
 * 执行收尾动作。draft(prompt, key) → 主工具起草的文本（由 runner 注入，避免循环依赖）。
 * 返回 { commit: [每个仓库结果], jira: [每个编号结果], notes: [提示] }，同时写入 runDir/post.md
 */
export async function runPostActions(env, draft) {
  const { post, cfg, ui, signal } = env;
  const result = { commit: [], jira: [], notes: [], incomplete: false };
  const note = (level, text) => { result.notes.push(text); ui.event('info', { level, text }); };
  // 勾选了却没能执行（没仓库、没编号等）：收尾步骤标红，避免看起来像已完成
  const warn = (text) => { result.incomplete = true; note('warn', text); };

  // Jira：先读单子（提交说明要用摘要）。编号即使不勾回写也用于提交说明
  const jc = J.getJiraConfig(cfg);
  const { keys, unfixed } = collectJiraKeys(env, jc.conf.projects);
  let conf = null, issues = [];
  if (post.jira) {
    for (const u of unfixed) note('info', `[Jira] ${u.key} 标为未修复，不回写${u.why ? `（${u.why}）` : ''}`);
    if (jc.missing.length) warn(`Jira 设置缺少：${jc.missing.join('、')}，不回写`);
    else if (!keys.length) {
      const t = '需求和步骤输出里都没有识别到已修复的 Jira 编号，不回写';
      if (unfixed.length) note('info', t); else warn(t);   // 全部标为未修复是正常结果
    } else conf = { ...jc.conf, signal };
  }
  if (conf) {
    for (const key of keys) {
      try { issues.push(await J.getIssue(conf, key)); } catch (e) {
        if (signal?.aborted) throw e;
        result.jira.push({ key, error: `读取失败：${e.message}` });
        note('err', `[Jira] ${key} 读取失败：${e.message}`);
        if (e.auth) { conf = null; issues = []; break; }
      }
    }
  }

  const repos = collectRepoChanges(env);
  const partial = repos.some((r) => r.partial);
  const hasChanges = repos.some((r) => r.files.length);
  if (!env.baselines.length) warn('项目和代码目录（含下面 3 层子目录）里都没有 git 仓库，无法确定代码改动，不提交、不回写 Jira');
  for (const r of repos) if (r.headMoved && r.files.length) note('warn', `[提交] ${r.name} 运行中切换了分支或有新提交，只处理当前分支 ${G.getCurrentBranch(r.dir) || '(分离HEAD)'} 上未提交的改动`);
  for (const r of repos) for (const f of r.skipped) note('warn', `[提交] ${r.name}/${f} 运行前就有未提交改动，本次未提交它，请自行处理`);
  if (partial) note('warn', '这条续跑记录缺少运行前快照，无法确定本次运行的全部改动，不自动提交、不回写 Jira');

  // 自动提交
  let pushedAll = false;
  if (post.commit && !partial && env.baselines.length) {
    if (!hasChanges) note('info', '[提交] 本次运行没有可提交的代码改动');
    else {
      const summary = (keys.length === 1 && issues[0]?.summary) || firstLine(env.task);
      const message = `${keys.join(' ')} ${summary}`.trim();
      const protectedBranches = getProtectedBranches(cfg);
      for (const repo of repos.filter((x) => x.files.length)) {
        const r = await commitRepo(repo, message, protectedBranches, signal);
        result.commit.push(r);
        if (r.error) note('err', `[提交] ${r.repo}：${r.error}`);
        else note(r.pushed ? 'ok' : 'warn', `[提交] ${r.repo} ${r.branch} 已提交 ${r.commit.slice(0, 8)}（${r.files.length} 个文件）${r.pushed ? '，已推送' : `，${r.pushSkipped}`}`);
      }
      pushedAll = result.commit.length > 0 && result.commit.every((r) => r.pushed);
    }
  }

  // 回写 Jira
  if (conf && issues.length && !partial && env.baselines.length) {
    if (!hasChanges) note('warn', '[Jira] 本次运行没有代码改动，不回写');
    else {
      for (const issue of issues) {
        let rec;
        try {
          rec = await writeBackIssue(env, conf, issue, repos, pushedAll, draft);
        } catch (e) {
          if (signal?.aborted) throw e;
          rec = { key: issue.key, error: e.message, uncertain: !!e.uncertain, auth: e.auth };
        }
        const { auth, ...saved } = rec;
        result.jira.push(saved);
        if (rec.error) note('err', `[Jira] ${issue.key}：${rec.error}${rec.uncertain ? '（可能已写入，请人工核对）' : ''}`);
        else note('ok', `[Jira] ${issue.key} 已回写原因分析、影响的服务、备注，状态：${rec.status}`);
        if (auth) break;
      }
      if (!pushedAll && result.jira.some((r) => r.written)) note('info', `[Jira] 代码没有全部推送成功，单子不流转到「${conf.pushedStatus}」`);
    }
  }
  writePostReport(env, result);
  return result;
}

/** 收尾报告：runDir/post.md，并作为产出物显示 */
function writePostReport(env, result) {
  const lines = ['# 提交与 Jira 回写', ''];
  if (result.commit.length) {
    lines.push('## 提交', '', '| 仓库 | 分支 | 提交 | 推送 | 文件数 |', '|---|---|---|---|---|');
    for (const r of result.commit) lines.push(`| ${r.repo} | ${r.branch || '-'} | ${r.commit ? r.commit.slice(0, 8) : '-'} | ${r.pushed ? '已推送' : (r.error || r.pushSkipped || '-').replace(/\|/g, '/')} | ${r.files.length} |`);
    lines.push('');
  }
  if (result.jira.length) {
    lines.push('## Jira', '', '| 编号 | 结果 |', '|---|---|');
    for (const r of result.jira) lines.push(`| ${r.key} | ${(r.error || `已回写，状态：${r.status}`).replace(/\|/g, '/')} |`);
    lines.push('');
  }
  if (result.notes.length) lines.push('## 过程', '', ...result.notes.map((n) => `- ${n}`));
  fs.writeFileSync(path.join(env.runDir, 'post.md'), lines.join('\n') + '\n');
}
