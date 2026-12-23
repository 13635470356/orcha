// 分支预检：开跑前按需求里写的分支逐仓库检查并切换，全程只用 git，不调用模型。
// 原则：能确定就自动切换并更新到远端最新；不能确定就把该仓库标为不可用并写明原因，不猜分支名、不从主干新建。
import path from 'node:path';
import * as G from './git.js';

// 分支名：字母数字开头，可带多级「/」，「/」后面的部分可以有中文（feature/WUYE-1-登录优化）；后面紧跟冒号的是网址或键名，不算
const CJK = '\\u4e00-\\u9fff';
const BRANCH = `[A-Za-z0-9][\\w.\\-]*(?:/(?:(?:[\\w.\\-]*[-_](?=[${CJK}])|(?=[${CJK}]))[\\w.\\-${CJK}]+|[\\w.\\-]+))*(?![\\w.\\-/]*:)`;
const QUOTE = '[`\'"“”‘’「」【】\\[\\]（(]*';
const VERBS = '(?:修复|修改|改|开发|处理|提交|解决)(?!时|过|期间|的)';
// 紧挨在分支前面的这些词，说明只是引用或来源，不是要在上面改代码
const REFERENCE_WORDS = '(?:参考|参照|来源|源自|基于|合入|已合并|合并自|对比|不要|不用|不是|不在|禁止|请勿|已经?|曾经?|之前|上次|别|勿|非|源|原|旧|从)';
const REFERENCE_GLUE = '在|到|于|的|了|过|自|用|此|该|这个|那个|其他|代码|提交|推送|合并|切换|切|分支|branch|[`\'"“”‘’「」【】\\[\\]:：]';
const REFERENCE = new RegExp(`${REFERENCE_WORDS}(?:${REFERENCE_GLUE}|[ \\t])*$`, 'i');
const REFERENCE_TIGHT = new RegExp(`${REFERENCE_WORDS}(?:${REFERENCE_GLUE})*$`, 'i');
const REFERENCE_AFTER = /^[^A-Za-z0-9\u4e00-\u9fff\n，,。；;]*(?:这个|的)?(?:分支|环境)?(?:上|中|里|内|下)?[ \t]*(?:也|都|是|就)?(?:没|正常|不会|开发[时过中]|(?:修复|修改|修|改|测试|测|验证|试|做|处理|提交)过|引入|带来|合并后|合入后)/;
// 明确只是引用的说法：连候选都不算（「原分支 X」「从 X 拉代码」「已在 X 分支」不在内，仍要到远端核对）
const CITED = new RegExp(`(?:参考|参照|对比|不要|不用|不是|不在|禁止|请勿|别|勿|非)(?:${REFERENCE_GLUE}|合入|[ \\t])*$`, 'i');
// 「已提交到 X，仍复现」「X 已合并」是在说现状；同一行又说要接着改的不算
const DONE_WORDS = '已经?(?:提交|合入|合并|推送|上线|发布|修复|解决)';
const DONE_BEFORE = new RegExp(`${DONE_WORDS}(?:${REFERENCE_GLUE}|[ \\t])*$`, 'i');
const DONE_AFTER = new RegExp(`^[^\\w${CJK}\\n，,。；;]*(?:这个|的)?(?:分支|环境)?[ \\t]*(?:也|都)?${DONE_WORDS}`);
const CONTINUES = /继续|接着|基础上|在上面|在此/;
const NOT_BRANCH_VALUE = /^(?:null|undefined|true|false|if|else|yes|no|none)(?:$|\/)/i;
// 只由环境名组成的「dev/test」「sit/uat」说的是环境
const ENVIRONMENTS = /^(?:dev|test|sit|uat|prod|pre)(?:\/(?:dev|test|sit|uat|prod|pre))+$/i;
// 不带「/」也能确定是分支的常用名字
const PLAIN_BRANCH = /^(?:develop|master|main)$/i;
// 「在 X 上修改」后面就此结束或直接跟单号，说的是在哪个分支改；后面还跟着别的字，可能在描述现象，不能直接采用
const PHRASE_END = /^[ \t]*(?:$|[\n。；;]|[A-Z][A-Z0-9]*-\d)/;
// 分支名后面就此断句，或接着说下一步操作
const NEXT_ACTION = /^[^\w\u4e00-\u9fff\n]*(?:[\n，,。；;]|$|并|后|再|然后|拉|切)/;
// 没写「分支」二字时，只有这些前缀才当成分支，避免把接口或文件路径当分支
const BRANCH_PREFIX = /^(?:test|feature|feat|release|hotfix|bugfix|fix|dev|develop|uat|sit|prod)\//i;
const NOT_BRANCH_AFTER = /^[^A-Za-z0-9\u4e00-\u9fff\n，,。；;]*(?:这个|的)?(?:接口|页面|文件|目录|方法|路径|组件|函数|类|模块|报|返回|请求|下的)/;
const FILE_EXT = /\.(?:[cm]?[jt]sx?|vue|java|cs|py|go|json|xml|html?|s?css|less|md|sql|sh|ya?ml|txt|png|jpe?g)$/i;
const MAX_REMOTE_CHECKS = 6;
const VERSION = /V\d{6,8}/gi;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanBranch = (s) => s.replace(/^(?:refs\/heads\/|remotes\/)?(?:origin\/)?/, '')
  .replace(/(?:分支)?[上中里](?:进行|来|直接)?(?:修改|修复|开发|处理|提交).*$/, '').replace(/[.\-/]+$/, '');
const versionsOf = (s) => [...new Set((String(s || '').match(VERSION) || []).map((v) => v.toUpperCase()))];
const isBareVersion = (b) => /^V?\d{6,8}$/i.test(b);
/** 没有「分支」二字佐证时，光看写法和后文像不像分支名 */
const looksLikeBranch = (raw, after) => BRANCH_PREFIX.test(cleanBranch(raw)) && !ENVIRONMENTS.test(cleanBranch(raw)) && !FILE_EXT.test(raw) && !NOT_BRANCH_AFTER.test(after);

/**
 * 从需求文字里解析目标分支。返回 { branch, perRepo: { 仓库名: 分支 }, conflicts: [说明], candidates: [名字] }
 * - 通用（直接采用）：带「分支」二字的「分支：X」「branch: X」「在 X 分支修复」「新建 X 分支」，以及说完就结束的「在 X 上修改」「基于 X 修改」「代码提交到 X」
 * - 按仓库（直接采用，只认已知仓库名）：「仓库名: X」「仓库名 -> X」「仓库名 分支 X」「仓库名 在 X 分支修改」「仓库名、仓库名 分支：X」
 * - candidates：没有通用写法时，正文里其它像分支的名字（含「在 X 上修改排序无效」）。单看文字分不清是要在上面改、还是在描述现象，
 *   由 checkCandidates 到远端核对，真有这个分支就停下请人写清楚，绝不自动采用
 * - 「修复的分支 V20261224」说的是版本号，不当作分支名
 */
export function parseTaskBranches(text, repoNames = []) {
  let rest = String(text || '').replace(/[ \t]+/g, ' ');
  const perRepo = {};
  const conflicts = [];
  const linePrefix = (src, index) => src.slice(src.lastIndexOf('\n', index - 1) + 1, index);
  // 「分支：A 或 B」「分支：A，B」：给了不止一个分支，不能只取第一个
  const checkAlternative = (first, after) => {
    const m = after.match(new RegExp(`^[^\\w${CJK}\\n]{0,3}(?:或者?|和|及|与)?[^\\w${CJK}\\n]{0,3}(${BRANCH})(?=[ \\t]*(?:$|[^\\w \\t${CJK}]|分支))`));
    if (m && !REFERENCE_AFTER.test(after.slice(m[0].length)) && /[，,、/或和及与]/.test(m[0].slice(0, -m[1].length)) && looksLikeBranch(m[1], '') && cleanBranch(m[1]) !== first) conflicts.push(`需求里写了多个不同的分支：${first}、${cleanBranch(m[1])}`);
  };
  if (repoNames.length) {
    const one = `${QUOTE}(?:${[...repoNames].sort((a, b) => b.length - a.length).map(escapeRe).join('|')})${QUOTE}(?![\\w\\-])`;
    const re = new RegExp(`(?<![\\w\\-])(?<names>${one}(?: ?(?:[、,，/]|和|及|与) ?${one})*) ?(?:[（(][^）)\\n]{0,12}[）)])? ?(?:仓库|项目|工程)? ?(?:都|均|统一)? ?`
      + `(?:(?<word>的?[^\\n，,。；;:：=]{0,6}分支名?) ?(?<sep>(?:[:：=]|用|走|使用|为|是)*)|(?<link>[:：=|→]|[-=]>|用|走|使用|为|是|切换?到)|(?<at>在)) ?${QUOTE}(?<raw>${BRANCH})`, 'g');
    rest = rest.replace(re, (all, ...args) => {
      const { names, word, sep, at, raw } = args.at(-1);
      const offset = args.at(-3);
      const src = args.at(-2);
      const after = src.slice(offset + all.length);
      const branch = cleanBranch(raw);
      if (REFERENCE.test(linePrefix(src, offset))) return all;
      if (word ? !/[:：=]/.test(sep) && !looksLikeBranch(raw, '') && !PLAIN_BRANCH.test(branch) : at ? !new RegExp(`^${QUOTE} ?(?:这个|的)?分支(?:上|中|里|内)? ?(?:进行|来|做|直接)?${VERBS}`).test(after) : !looksLikeBranch(raw, after)) return all;
      for (const name of repoNames.filter((n) => new RegExp(`(?<![\\w\\-])${escapeRe(n)}(?![\\w\\-])`).test(names))) {
        if (perRepo[name] && perRepo[name] !== branch) conflicts.push(`仓库 ${name} 写了多个分支：${perRepo[name]}、${branch}`);
        perRepo[name] = branch;
      }
      checkAlternative(branch, after);
      return ' ';
    });
  }

  const found = [];
  const add = (raw, m, reference = REFERENCE) => {
    if (reference.test(linePrefix(rest, m.index))) return;
    const branch = cleanBranch(raw);
    if (!branch) return;
    if (!found.includes(branch)) found.push(branch);
    checkAlternative(branch, rest.slice(m.index + m[0].length));
  };
  const each = (pattern, fn, flags = 'g') => { for (const m of rest.matchAll(new RegExp(pattern, flags))) fn(m, rest.slice(m.index + m[0].length)); };
  // 没带「分支」二字的写法：说完就结束才直接采用
  const addPhrase = (raw, m, after) => {
    if (PHRASE_END.test(after)) add(raw, m);
  };
  const unknownRepo = (name, raw) => conflicts.push(`没有名为 ${name} 的代码仓库，无法确定分支 ${cleanBranch(raw)} 用在哪里`);

  each(`(?:分支(?:名称?)?|(?<![\\w-])branch) ?(?:统一|都)?((?:[:：=]|为|是|使用|用)*) ?${QUOTE}(${BRANCH})`, (m, after) => {
    const colon = /[:：=]/.test(m[1]);
    if (NOT_BRANCH_VALUE.test(m[2]) || (!colon && !looksLikeBranch(m[2], '') && !(m[1] && isBareVersion(m[2])) && !(PLAIN_BRANCH.test(m[2]) && (m[1] || PHRASE_END.test(after))))) return;
    const before = linePrefix(rest, m.index);
    if (isBareVersion(m[2]) && /修复的$/.test(before)) return;
    // 「xxx-yyy 的分支：X」里的 xxx-yyy 不是已知仓库：多半是仓库名写错，不能把 X 套到所有仓库
    const owner = before.match(/(?<![\w-])([A-Za-z][A-Za-z0-9]*(?:-[\w]+)+) ?(?:仓库|项目|工程)? ?的?$/)?.[1];
    if (owner && !/^[A-Z][A-Z0-9]*-\d+$/.test(owner)) { unknownRepo(owner, m[2]); return; }
    add(m[2], m, colon ? REFERENCE_TIGHT : REFERENCE);
  }, 'gi');
  each(`(在|到|用|基于) ?${QUOTE}(${BRANCH})${QUOTE} ?((?:这个|的)?分支)?([上中里内])? ?(?:进行|来|做|直接)?${VERBS}`, (m, after) => {
    const known = PLAIN_BRANCH.test(m[2]) || looksLikeBranch(m[2], '');
    if (m[3]) add(m[2], m);
    else if (known && (m[4] === '上' || m[1] === '基于')) addPhrase(m[2], m, after);
  });
  // 要求新建的分支：已经建好就直接用，没有时由后面的检查停下并说明
  each(`(?:新建|新开|创建|切出) ?(?:一个)?(分支)? ?[:：]? ?${QUOTE}(${BRANCH})`, (m, after) => {
    if (m[1] || /^[^\w\u4e00-\u9fff\n]*分支/.test(after)) add(m[2], m);
  });
  each(`(${BRANCH})${QUOTE} ?(?:这个|的)?分支 ?已经?(?:建好|建立|创建|新建|切好|切出)`, (m) => add(m[1], m));
  each(`(?:切换?|提交|推送)[到至] ?${QUOTE}(${BRANCH})`, (m, after) => {
    const isCode = /(?:代码|改动)[^\w，,。；;\n]{0,4}$/.test(linePrefix(rest, m.index)) && !FILE_EXT.test(m[1]) && !NOT_BRANCH_AFTER.test(after);
    if (/^[^\w\u4e00-\u9fff\n]*分支/.test(after)) add(m[1], m);
    else if (isCode && (m[1].includes('/') || PLAIN_BRANCH.test(m[1]))) addPhrase(m[1], m, after);
    else if (/^develop$/i.test(m[1])) addPhrase(m[1], m, after);
  });

  const candidates = [];
  const addCandidate = (raw, index, after) => {
    const branch = cleanBranch(raw);
    const before = linePrefix(rest, index);
    const done = (DONE_BEFORE.test(before) || DONE_AFTER.test(after)) && !CONTINUES.test(before + after.split('\n')[0]);
    if (done || ENVIRONMENTS.test(branch) || FILE_EXT.test(raw) || NOT_BRANCH_AFTER.test(after) || REFERENCE_AFTER.test(after) || CITED.test(before)) return;
    if (branch && !candidates.includes(branch)) candidates.push(branch);
  };
  each(`(?<![\\w./\\-])([A-Za-z0-9][\\w.\\-]*) ?(?:仓库|项目|工程)? ?[:：=] ?${QUOTE}(${BRANCH})`, (m, after) => {
    if (/^branch$/i.test(m[1]) || !looksLikeBranch(m[2], after)) return;
    if (m[1].includes('-') || versionsOf(m[2]).length) unknownRepo(m[1], m[2]);
  });
  each(`(?<![\\w./\\-:@])(?:origin/)?${BRANCH}`, (m, after) => {
    if (m[0].includes('/') || /^ ?(?:这个|的)?分支/.test(after)) addCandidate(m[0], m.index, after);
  });

  // develop 不带「/」，后面就此断句或接着说改代码时才算候选；「develop 环境登录失败」不算
  each('(?<![\\w./\\-:@])develop(?![\\w./\\-:])', (m, after) => {
    if (NEXT_ACTION.test(after) || new RegExp(`^${QUOTE} ?上? ?(?:进行|来|做|直接)?${VERBS}`).test(after)) addCandidate(m[0], m.index, after);
  }, 'gi');

  // 「分支：V20261224」与「分支：test/V20261224」说的是同一个分支时，保留完整写法
  const branches = found.filter((b) => !(isBareVersion(b) && found.some((x) => x !== b && x.toUpperCase().endsWith(`/${b.toUpperCase()}`))));
  if (branches.length > 1 && !conflicts.length) conflicts.push(`需求里写了多个不同的分支：${branches.join('、')}`);
  return { branch: branches.length === 1 ? branches[0] : '', perRepo, conflicts, candidates: branches.length ? [] : candidates };
}

/** 分支名和修复版本都带 V+日期、且没有一个相同时为 true；任一方没有版本号时无法判断，返回 false */
export function versionMismatch(branch, versionNames) {
  const own = versionsOf(branch);
  const names = versionsOf((versionNames || []).join(' '));
  return own.length > 0 && names.length > 0 && !own.some((v) => names.includes(v));
}

/** 需求文字里明确写的修复版本（「修复的版本 V20261215」「修复版本 V20261215、V20261224」「修复的分支 V20261224」） */
function extractFixVersions(text) {
  return [...String(text || '').matchAll(/修复的?(?:版本|分支)[ \t]*[:：为是]?[ \t]*(V\d{6,8}(?:[ \t]*[、,，/和及][ \t]*V\d{6,8})*)/gi)].flatMap((m) => versionsOf(m[1]));
}

function countCommits(dir, range) {
  return Number(G.git(dir, ['rev-list', '--count', range]).out.trim()) || 0;
}
function pickRemote(dir, branch) {
  const own = G.git(dir, ['config', `branch.${branch}.remote`]).out.trim();
  const remotes = G.git(dir, ['remote']).out.split('\n').map((s) => s.trim()).filter(Boolean);
  if (own && remotes.includes(own)) return own;
  return remotes.includes('origin') ? 'origin' : remotes[0] || '';
}
/** 名字相近的分支，只用于提示：版本号相同，或互相包含 */
function findSimilar(branch, names) {
  const low = branch.toLowerCase();
  const last = low.split('/').pop();
  const own = versionsOf(branch);
  return names.filter((n) => {
    const x = n.toLowerCase();
    return own.some((v) => x.includes(v.toLowerCase())) || x.includes(low) || low.includes(x) || x.split('/').pop() === last;
  }).slice(0, 5);
}

async function prepareRepo(repo, branch, { allowCreate, readOnly, signal }) {
  const { dir } = repo;
  const fromBranch = G.getCurrentBranch(dir);
  const base = { name: repo.name, dir, branch, fromBranch, switched: false, candidates: [], warning: '', code: '', reason: '' };
  const unavailable = (code, reason, extra = {}) => ({ ...base, status: 'unavailable', code, reason, ...extra });
  const valid = G.validateBranchName(dir, branch);
  if (!valid.ok) return unavailable('invalid', valid.error);
  const pending = G.getPendingOperation(dir);
  if (pending) return unavailable('busy', pending);

  const remote = pickRemote(dir, branch);
  let remoteNames = [];
  let remoteHas = false;
  if (remote) {
    const r = await G.listRemoteHeads(dir, remote, { signal });
    if (signal?.aborted) throw new Error('已停止');
    if (!r.ok) return unavailable('remote-failed', `访问远端 ${remote} 失败，无法确认分支 ${branch}：${r.err}`);
    remoteNames = [...r.heads.keys()];
    remoteHas = r.heads.has(branch);
  }
  const localHas = G.hasLocalBranch(dir, branch);
  if (!remoteHas && !localHas) {
    if (allowCreate) return { ...base, status: 'create' };
    const local = G.git(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).out.split('\n').map((s) => s.trim()).filter(Boolean);
    const candidates = findSimilar(branch, [...new Set([...remoteNames, ...local])]);
    return unavailable('missing', `没有分支 ${branch}${candidates.length ? `，名字相近的有：${candidates.join('、')}` : ''}`, { candidates });
  }
  if (readOnly) return { ...base, status: 'ready' };

  const tracking = `refs/remotes/${remote}/${branch}`;
  if (remoteHas) {
    const f = await G.fetchBranch(dir, remote, branch, { signal });
    if (signal?.aborted) throw new Error('已停止');
    if (!f.ok) return unavailable('remote-failed', `获取远端分支 ${branch} 失败：${f.err}`);
  }
  const ahead = remoteHas && localHas ? countCommits(dir, `${tracking}..refs/heads/${branch}`) : 0;
  const behind = remoteHas && localHas ? countCommits(dir, `refs/heads/${branch}..${tracking}`) : 0;
  if (ahead && behind) return unavailable('diverged', `本地分支 ${branch} 与远端已分叉（本地多 ${ahead} 个提交，远端多 ${behind} 个），需要先人工合并`);

  if (fromBranch !== branch) {
    if (!fromBranch && !G.git(dir, ['for-each-ref', '--contains', 'HEAD', '--count=1', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']).out.trim()) {
      return unavailable('detached', '当前是分离 HEAD，且上面有不属于任何分支的提交，切走会丢失');
    }
    // 不冲突的未提交改动由 git 原样带过去；会被覆盖时 git 自己拒绝，此时才算不可用
    const sw = G.git(dir, localHas ? ['switch', '-q', branch] : ['switch', '-q', '-c', branch, '--track', `${remote}/${branch}`]);
    if (sw.code !== 0) return unavailable('switch-failed', `切换到分支 ${branch} 失败：${(sw.err || sw.out).trim().slice(0, 400)}`);
  }
  if (behind) {
    const ff = G.git(dir, ['merge', '-q', '--ff-only', tracking]);
    if (ff.code !== 0) {
      if (fromBranch && fromBranch !== branch) G.git(dir, ['switch', '-q', fromBranch]);
      return unavailable('ff-failed', `分支 ${branch} 更新到远端最新失败：${(ff.err || ff.out).trim().slice(0, 400)}`);
    }
  }
  return { ...base, status: 'ready', switched: fromBranch !== branch, warning: ahead ? `本地分支 ${branch} 有 ${ahead} 个未推送的提交` : '' };
}

/** 各仓库实际有哪些分支：Promise<{ names, failed }>。首次用到时才查，之后复用；远端访问失败的仓库改用本地的远端跟踪记录，并记入 failed */
function createBranchLookup(repos, signal) {
  let result = null;
  return () => (result ||= (async () => {
    const names = new Set();
    const failed = [];
    const addRefs = (dir, format, ref) => { for (const n of G.git(dir, ['for-each-ref', `--format=${format}`, ref]).out.split('\n')) if (n.trim()) names.add(n.trim()); };
    await forEachLimited(repos, MAX_REMOTE_CHECKS, async ({ name, dir }) => {
      addRefs(dir, '%(refname:strip=2)', 'refs/heads');
      const remote = pickRemote(dir, '');
      if (!remote) return;
      const r = await G.listRemoteHeads(dir, remote, { signal });
      for (const n of r.heads.keys()) names.add(n);
      if (!r.ok) { failed.push(name); addRefs(dir, '%(refname:strip=3)', 'refs/remotes'); }
    });
    if (signal?.aborted) throw new Error('已停止');
    return { names, failed };
  })());
}

/** 核对正文里像分支的名字是不是真有这个分支。返回需要停下的原因，都只是普通文字时为空串 */
async function checkCandidates(candidates, lookup) {
  if (!candidates.length) return '';
  const { names, failed } = await lookup();
  const real = candidates.filter((b) => names.has(b));
  if (real.length) return `需求里提到了 ${real.join('、')}，仓库里确实有这个分支，但看不出是不是要在上面改代码；要用请写成「分支：${real[0]}」，只是引用请写成「参考 ${real[0]}」`;
  const missing = candidates.filter((b) => BRANCH_PREFIX.test(b) && (failed.length || versionsOf(b).length));
  if (!missing.length) return '';
  return `需求里提到了 ${missing.join('、')}，${failed.length ? `但访问远端失败（${failed.join('、')}），无法确认有没有这个分支；请检查网络或凭据后重试` : '但所有代码仓库都没有这个分支；请建好分支或改正名字，并写成「分支：X」'}`;
}

/**
 * 每个仓库该用哪个分支：拍板意见 > 上次的结果（prev 同一次运行/批次；inherited 前序运行） > 收尾选项里填的分支 > 需求按仓库指定 > 需求通用分支。
 * 本次在选项里新填了分支时不再沿用前序运行的分支
 */
async function resolveTargets({ repos, task, post, extraText, prev, inherited, fallback = {}, lookup }) {
  const names = repos.map((r) => r.name);
  const option = String(post?.branch || '').trim();
  const extra = parseTaskBranches(extraText, names);
  // 意见里写了通用分支时对所有仓库生效，之前按仓库的指定不再保留
  if (extra.branch) return { branch: extra.branch, perRepo: extra.perRepo, source: 'task', conflicts: extra.conflicts };
  const base = (prev && { branch: prev.branch, perRepo: prev.perRepo, source: prev.source }) || (!option && inherited)
    || (option ? { branch: option, perRepo: {}, source: 'option' } : { ...parseTaskBranches(task, names), source: 'task' });
  const perRepo = { ...base.perRepo, ...extra.perRepo };
  const conflicts = [...(base.conflicts || []), ...extra.conflicts];
  // 已经确定在用的分支，正文再提到时不用问
  const settled = [base.branch, ...Object.values(perRepo), ...Object.values(fallback)];
  const mentioned = [...(base.candidates || []), ...(Object.keys(extra.perRepo).length ? [] : extra.candidates)].filter((b) => !settled.includes(b));
  const unclear = conflicts.length ? '' : await checkCandidates(mentioned, lookup);
  return { branch: base.branch, perRepo, source: base.source || 'task', conflicts: unclear ? [unclear] : conflicts };
}

/** 逐个限量执行，避免仓库多时同时发起大量远端连接 */
async function forEachLimited(list, limit, fn) {
  const queue = [...list];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}

/**
 * 逐仓库检查并切换到目标分支。需求和选项都没写分支时返回 null（不碰仓库，沿用原有行为）。
 * 返回 { branch, source, perRepo, repos: { [id]: { name, dir, branch, status, code, reason, candidates, switched, fromBranch, warning } }, blocked }
 * status：ready 已在目标分支；create 收尾选项里显式填的新分支，改到时再建；unavailable 不可用
 * blocked 非空表示整次运行都不该启动。only + prev：只重查指定仓库，其余沿用上次结果。readOnly：只查询，不切换。
 * inherited：前序运行用的 { branch, perRepo }。fallback：{ 仓库名: 分支 }，哪里都没写时该仓库用它。
 */
export async function prepareTaskBranches({ repos, task, post, extraText = '', signal, only = null, prev = null, inherited = null, fallback = {}, readOnly = false, lookup = createBranchLookup(repos, signal) }) {
  if (!repos.length) return null;
  const plan = await resolveTargets({ repos, task, post, extraText, prev, inherited, fallback, lookup });
  if (!plan.branch && !Object.keys(plan.perRepo).length && !plan.conflicts.length && !Object.keys(fallback).length) return null;
  const out = { branch: plan.branch, source: plan.source, perRepo: plan.perRepo, repos: {}, blocked: '' };
  if (plan.conflicts.length) return { ...out, blocked: `无法确定目标分支：${plan.conflicts.join('；')}` };
  const versions = extractFixVersions(task);
  if (!extraText && versionMismatch(plan.branch, versions)) {
    return { ...out, blocked: `需求里的修复版本是 ${versions.join('、')}，但分支写的是 ${plan.branch}，两者对不上` };
  }
  await forEachLimited(repos, MAX_REMOTE_CHECKS, async (repo) => {
    if (only && prev?.repos?.[repo.id] && !only.includes(repo.id)) { out.repos[repo.id] = prev.repos[repo.id]; return; }
    const branch = plan.perRepo[repo.name] || plan.branch || fallback[repo.name];
    if (!branch) return;   // 只给部分仓库指定了分支，其余仓库不受约束
    const allowCreate = plan.source === 'option' && !plan.perRepo[repo.name];
    out.repos[repo.id] = await prepareRepo(repo, branch, { allowCreate, readOnly, signal });
  });
  const states = Object.values(out.repos);
  if (states.length === repos.length && states.every((s) => s.status === 'unavailable')) {
    out.blocked = `没有可用的代码仓库：${states.map((s) => `${s.name}（${s.reason}）`).join('；')}`;
  }
  return out;
}

/** 一行一个仓库的分支状态说明，用于提示词、通知和运行记录 */
export function describeBranchPlan(plan) {
  return Object.values(plan?.repos || {}).map((s) => {
    if (s.status === 'unavailable') return `- ${s.name}：不可用，${s.reason}`;
    if (s.status === 'create') return `- ${s.name}：${s.branch}（尚不存在，有改动时新建）`;
    return `- ${s.name}：${s.branch}${s.switched ? `（已从 ${s.fromBranch || '分离 HEAD'} 切换）` : ''}${s.warning ? `，注意：${s.warning}` : ''}`;
  }).join('\n');
}

/** 目录所属仓库在分支计划里的状态；没有计划或该仓库不受约束时为 null */
export function findRepoState(plan, dir) {
  if (!plan) return null;
  const key = G.normalizeRealPath(path.resolve(dir));
  return Object.values(plan.repos).find((s) => G.normalizeRealPath(s.dir) === key) || null;
}

/** 核对已就绪的仓库是否还停在目标分支（只看本地）：被切走的切回来，切不回来的改标为不可用。返回变动说明 */
export function recheckReadyRepos(plan) {
  const notes = [];
  for (const s of Object.values(plan?.repos || {})) {
    if (s.status !== 'ready') continue;
    const cur = G.getCurrentBranch(s.dir);
    if (cur === s.branch) continue;
    const sw = G.git(s.dir, ['switch', '-q', s.branch]);
    if (sw.code === 0) { notes.push(`${s.name} 被切到了 ${cur || '分离 HEAD'}，已切回 ${s.branch}`); continue; }
    Object.assign(s, { status: 'unavailable', code: 'switch-failed', reason: `当前停在 ${cur || '分离 HEAD'}，切回 ${s.branch} 失败：${(sw.err || sw.out).trim().slice(0, 300)}` });
    notes.push(`${s.name} 不可用：${s.reason}`);
  }
  return notes;
}

/** 续跑/拍板重跑前刷新分支计划：目标没变且已就绪的只核对本地；不可用的、意见（extraText）里换了分支的重新检查 */
export async function refreshTaskBranches(plan, opts) {
  if (!plan || plan.blocked) return prepareTaskBranches(opts);
  const prev = structuredClone(plan);
  for (const s of Object.values(prev.repos)) s.switched = false;   // 只表示本次检查有没有切换，不沿用上次的
  const lookup = createBranchLookup(opts.repos, opts.signal);
  const target = await resolveTargets({ ...opts, prev, lookup });
  const stale = opts.repos.filter((r) => {
    const want = target.perRepo[r.name] || target.branch;
    const s = prev.repos[r.id];
    return s ? s.status !== 'ready' || (want && want !== s.branch) : !!want;
  }).map((r) => r.id);
  const kept = { repos: Object.fromEntries(Object.entries(prev.repos).filter(([id]) => !stale.includes(id))) };
  if (!opts.readOnly) recheckReadyRepos(kept);
  stale.push(...Object.entries(kept.repos).filter(([, s]) => s.status !== 'ready').map(([id]) => id));
  if (!stale.length && !target.conflicts.length) return prev;
  return prepareTaskBranches({ ...opts, prev, only: stale, lookup });
}

/**
 * 解析定位步输出的 [[REPOS]] 清单（「WUYE-1: 仓库,仓库」；没有单号时写「-: 仓库」），容忍列表符号、反引号、表格、括号说明和大小写。
 * 返回 [{ key, repos }]：repos 只保留 repoNames 里的仓库，涉及其它仓库的单子 repos 为空但仍列出
 */
export function parseRepoNeeds(text, repoNames) {
  const known = new Map(repoNames.map((n) => [n.toLowerCase(), n]));
  const needs = new Map();
  for (const m of String(text || '').matchAll(/\[\[REPOS\]\]([\s\S]*?)\[\[\/REPOS\]\]/g)) {
    for (const raw of m[1].split('\n')) {
      const line = raw.replace(/[`*"'“”]/g, '').trim();
      const x = line.match(/^[\s>•\-|]*([A-Za-z][A-Za-z0-9_]*-\d+)\s*[:：|]\s*(.+)$/) || line.match(/^(-)\s*[:：]\s*(.+)$/);
      if (!x) continue;
      const names = x[2].replace(/[（(][^）)]*[）)]/g, ' ').split(/[,，、|\s]+/).map((s) => s.split(/[\\/]/).filter(Boolean).pop() || '');
      const key = x[1] === '-' ? '' : x[1].toUpperCase();
      const repos = names.map((n) => known.get(n.toLowerCase())).filter(Boolean);
      needs.set(key, [...new Set([...(needs.get(key) || []), ...repos])]);
    }
  }
  return [...needs].map(([key, repos]) => ({ key, repos }));
}

/** 定位结论里要改动不可用仓库的单子。返回 { affected: [{ key, why }], total }；total 为清单里的全部单子数，没有不可用仓库时返回 null */
export function findBlockedNeeds(plan, text) {
  const states = Object.values(plan?.repos || {});
  const down = new Map(states.filter((s) => s.status === 'unavailable').map((s) => [s.name, s]));
  if (!down.size) return null;
  const needs = parseRepoNeeds(text, states.map((s) => s.name));
  const affected = needs.filter((n) => n.repos.some((r) => down.has(r)))
    .map((n) => ({ key: n.key, why: n.repos.filter((r) => down.has(r)).map((r) => `需要改仓库 ${r}，但${down.get(r).reason}`).join('；') }));
  return { affected, total: needs.length };
}
