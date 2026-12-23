// git 工具：快照、worktree、合并、补丁、任务分支创建与自动提交推送。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runStreaming } from './proc.js';

const IDENTITY = { GIT_AUTHOR_NAME: 'orcha', GIT_AUTHOR_EMAIL: 'orcha@localhost', GIT_COMMITTER_NAME: 'orcha', GIT_COMMITTER_EMAIL: 'orcha@localhost' };

export function git(cwd, args, { env, input } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', input, maxBuffer: 1 << 29, windowsHide: true,
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: r.stdout || '', err: (r.stderr || '') + (r.error ? String(r.error) : '') };
}
function must(r, what) {
  if (r.code !== 0) throw new Error(`${what}失败：${(r.err || r.out).trim().slice(0, 600)}`);
  return r.out.trim();
}

export function isRepo(cwd) { return git(cwd, ['rev-parse', '--is-inside-work-tree']).out.trim() === 'true'; }

/** 把 .orcha/ 加入本地忽略（.git/info/exclude，不会提交），避免运行记录出现在 git status 里 */
export function ensureExcluded(cwd) {
  const common = must(git(cwd, ['rev-parse', '--git-common-dir']), '读取 git 目录');
  const file = path.join(path.resolve(cwd, common), 'info', 'exclude');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!/^\/?\.orcha\/?$/m.test(cur)) fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}.orcha/\n`);
}

/**
 * 给当前工作区（含未提交改动和未跟踪文件，不含被忽略的文件）拍一个快照提交。
 * 使用临时索引文件，不影响你的分支、暂存区和工作区。返回提交 id。
 * 临时索引优先复制仓库真实索引（带 stat 缓存，add -A 只需哈希有变化的文件）；
 * 只用 read-tree 生成的索引没有 stat 信息，会让 git 重新读取并哈希全部已跟踪文件，大仓库可达数秒到数分钟。
 */
export function snapshot(cwd, message = 'orcha snapshot') {
  const tmpIndex = path.join(os.tmpdir(), `orcha-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { GIT_INDEX_FILE: tmpIndex, ...IDENTITY };
  // 临时索引一律写成完整单文件，避免 split index 往真实 .git 里写 sharedindex.* 残留
  const noSplit = ['-c', 'core.splitIndex=false'];
  try {
    const head = git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
    const copied = copyRealIndex(cwd, tmpIndex) && !hasStatSkippingEntries(cwd, env);
    if (!copied) {
      fs.rmSync(tmpIndex, { force: true });
      if (head) must(git(cwd, [...noSplit, 'read-tree', head], { env }), '读取 HEAD');
    }
    must(git(cwd, [...noSplit, 'add', '-A'], { env }), '收集工作区文件');
    const tree = must(git(cwd, [...noSplit, 'write-tree'], { env }), '生成快照');
    return must(git(cwd, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message], { env }), '提交快照');
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/** 把仓库真实索引复制为临时索引（只读复制，不改动真实索引）；没有索引或复制失败时返回 false */
function copyRealIndex(cwd, tmpIndex) {
  const r = git(cwd, ['rev-parse', '--git-path', 'index']);
  if (r.code !== 0 || !r.out.trim()) return false;
  const real = path.resolve(cwd, r.out.trim());
  try {
    fs.copyFileSync(real, tmpIndex);
    // 保留原修改时间：git 依赖索引时间戳判断“同一秒内被改过”的条目，复制出更新的时间会让这类条目只凭 stat 被信任
    const st = fs.statSync(real);
    fs.utimesSync(tmpIndex, st.atime, st.mtime);
    return true;
  } catch {
    return false;
  }
}

/** 索引里有 assume-unchanged / skip-worktree 条目时，add -A 会忽略它们在工作区的改动，此时改回 read-tree 全量收集 */
function hasStatSkippingEntries(cwd, env) {
  // ':/' 让子目录下执行时也列出整个仓库的条目（快照的 add -A 作用于整个仓库）
  const r = git(cwd, ['ls-files', '-v', '--', ':/'], { env });
  if (r.code !== 0) return true;
  return r.out.split('\n').some((l) => /^([a-z]|S) /.test(l));
}

export function addWorktree(cwd, dir, branch, base) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  must(git(cwd, ['worktree', 'add', '-q', '-b', branch, dir, base]), `创建 worktree ${path.basename(dir)} `);
}

export function removeWorktree(cwd, dir, branch) {
  git(cwd, ['worktree', 'remove', '--force', dir]);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  git(cwd, ['worktree', 'prune']);
  if (branch) git(cwd, ['branch', '-D', branch]);
}

/** 提交 worktree 里的全部改动（不含 OMC 的状态目录 .omc/）；没有改动返回 false */
export function commitAll(dir, message) {
  must(git(dir, ['add', '-A', '--', '.', ':(exclude).omc']), '暂存改动');
  if (git(dir, ['diff', '--cached', '--quiet']).code === 0) return false;
  must(git(dir, ['commit', '-q', '--no-verify', '-m', message], { env: IDENTITY }), '提交改动');
  return true;
}

export function conflictedFiles(dir) {
  return git(dir, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').map((s) => s.trim()).filter(Boolean);
}
export function filesWithMarkers(dir) {
  const r = git(dir, ['grep', '-l', '-I', '-E', '^(<<<<<<<|>>>>>>>)( |$)']);
  return r.out.split('\n').map((s) => s.trim()).filter(Boolean);
}

/** 在 dir 里合并 branch。返回 { ok, conflicts } */
export function merge(dir, branch, message) {
  const r = git(dir, ['merge', '--no-ff', '--no-verify', '-m', message, branch], { env: IDENTITY });
  if (r.code === 0) return { ok: true, conflicts: [] };
  const conflicts = conflictedFiles(dir);
  if (!conflicts.length) throw new Error(`合并失败：${(r.err || r.out).trim().slice(0, 600)}`);
  return { ok: false, conflicts };
}

/** 解决冲突后完成合并提交 */
export function finishMerge(dir) {
  must(git(dir, ['add', '-A']), '暂存合并结果');
  must(git(dir, ['commit', '-q', '--no-verify', '--no-edit'], { env: IDENTITY }), '完成合并提交');
}

export function head(dir) { return must(git(dir, ['rev-parse', 'HEAD']), '读取 HEAD'); }
// files：只看这些文件（惰性记录的仓库用来排除运行前已有的改动）；文件太多时不限定，避免命令行超长
const onlyFiles = (files) => (files && files.length <= 300 ? ['--', ...files] : []);
export function diff(cwd, a, b, files) { return must(git(cwd, ['diff', '--binary', a, b, ...onlyFiles(files)], { env: files ? LITERAL : undefined }), '生成差异') + '\n'; }
export function diffStat(cwd, a, b, files) { return git(cwd, ['diff', '--stat', a, b, ...onlyFiles(files)], { env: files ? LITERAL : undefined }).out.trim(); }

/** 工作区里有改动的文件（含未跟踪、不含忽略，重命名拆开），仓库相对路径；出错返回 null */
export function statusFiles(dir) {
  const r = git(dir, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
  return r.code === 0 ? splitZ(r.out).map((e) => e.slice(3)) : null;
}

// 找子仓库时不进入的目录
const SCAN_SKIP = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'target', 'packages']);
/** 目录本身不是 git 仓库时，往下找子仓库（最多 depth 层，找到仓库就不再往里找） */
export function findRepos(dir, depth = 3, limit = 100) {
  const found = [];
  const walk = (d, left) => {
    if (found.length >= limit) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (d !== dir && ents.some((e) => e.name === '.git')) { found.push(d); return; }
    if (left <= 0) return;
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !SCAN_SKIP.has(e.name.toLowerCase())) walk(path.join(d, e.name), left - 1);
  };
  walk(dir, depth);
  return found;
}

/**
 * 惰性记录的仓库（运行前只记了 HEAD 和未提交文件，不拍快照）：结束时有新改动才补基准。
 * 基准取当前 HEAD，只算当前未提交、且运行前不在未提交清单里的文件。返回 false 表示没有新改动。
 */
export function resolveLazy(b) {
  if (!b.lazy || b.base) return !b.unchanged;
  const headNow = git(b.dir, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
  const pre = new Set(b.preFiles || []);
  const now = statusFiles(b.dir) || [];
  if (!headNow || !now.some((f) => !pre.has(f))) { b.unchanged = true; return false; }
  b.headMoved = headNow !== b.head || (b.branch !== undefined && getCurrentBranch(b.dir) !== b.branch);
  b.base = headNow;
  return true;
}

// ───────── 完成后自动提交 / 拉取 / 推送（用你自己的 git 身份，不跳过 hook） ─────────
// 提交（可能跑 hook）和网络操作走异步子进程：不阻塞界面进程，可超时、可被"停止"打断
const COMMIT_TIMEOUT_MS = 10 * 60000;
const NET_TIMEOUT_MS = 5 * 60000;
const LS_REMOTE_TIMEOUT_MS = 60000;
// 文件名按字面匹配，避免 pages/[id].vue 之类被当成通配符多匹配
const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };
const splitZ = (s) => s.split('\0').filter(Boolean);

/** 禁止弹出凭据输入，否则无界面的后台任务会一直挂住。你自己配置了 ssh 命令时不覆盖 */
function noPromptEnv(dir) {
  const env = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const custom = process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || git(dir, ['config', 'core.sshCommand']).out.trim();
  if (!custom) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}
async function gitAsync(dir, args, { env, input, timeoutMs, signal } = {}) {
  const r = await runStreaming('git', ['-c', 'core.quotepath=false', ...args], { cwd: dir, stdin: input ?? null, timeoutMs, signal, env });
  const err = r.timedOut ? `超时（${Math.round(timeoutMs / 60000)} 分钟）` : signal?.aborted ? '已停止' : (r.stderr || r.stdout).trim().slice(0, 600);
  return { ok: r.code === 0 && !r.timedOut, err, out: r.stdout || '' };
}

export function getRepoRoot(dir) { return must(git(dir, ['rev-parse', '--show-toplevel']), '读取仓库根目录'); }
/** 当前分支名；分离 HEAD 时为空串 */
export function getCurrentBranch(dir) { return git(dir, ['branch', '--show-current']).out.trim(); }

/** 规范化真实路径（解析符号链接/junction，Windows 统一小写并去掉尾部斜杠） */
export function normalizeRealPath(p) {
  let abs = path.resolve(p);
  try { abs = fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs); } catch { /* 路径尚不存在时退回 resolve */ }
  abs = abs.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * 解析仓库真实身份：
 * - root: 仓库工作树根路径（realpath）
 * - commonDir: git common dir（同一仓库的不同 worktree 共享同一 commonDir，用于发布锁标识）
 * - id: 规范化后的唯一仓库锁标识（基于 commonDir）
 * 非 git 仓库返回 null。
 */
export function getRepoIdentity(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const rRoot = git(dir, ['rev-parse', '--show-toplevel']);
  if (rRoot.code !== 0) return null;
  const rawRoot = rRoot.out.trim();
  const root = (() => { try { return fs.realpathSync.native ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot); } catch { return path.resolve(rawRoot); } })();
  const rCommon = git(root, ['rev-parse', '--git-common-dir']);
  const commonRaw = rCommon.code === 0 ? path.resolve(root, rCommon.out.trim()) : path.join(root, '.git');
  const commonDir = (() => { try { return fs.realpathSync.native ? fs.realpathSync.native(commonRaw) : fs.realpathSync(commonRaw); } catch { return commonRaw; } })();
  return {
    id: normalizeRealPath(commonDir),
    worktreeId: normalizeRealPath(root),
    root,
    commonDir,
    name: path.basename(root),
  };
}

/** 列出当前仓库 HEAD 与分支快照（用于关键阶段核对外部改动） */
export function inspectRepoState(dir) {
  const headHash = git(dir, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
  const branch = getCurrentBranch(dir);
  const dirty = (statusFiles(dir) || []).filter((f) => !f.split('/').some((seg) => seg === '.orcha' || seg === '.aiflow' || seg === '.omc'));
  return { head: headHash, branch, dirty };
}

/** 从精确提交（baseHead）创建 worktree 与分支；branch 已存在则报错不强覆 */
export function addWorktreeAtCommit(cwd, dir, branch, baseCommit) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  must(git(cwd, ['worktree', 'add', '-q', '-b', branch, dir, baseCommit]), `从提交 ${String(baseCommit).slice(0, 8)} 创建 worktree ${path.basename(dir)}`);
}

/** 检查提交 ancestor 是否为 ref 的祖先（用于核实当前组代码视图已包含前置提交） */
export function isAncestor(dir, ancestor, ref = 'HEAD') {
  if (!ancestor) return false;
  return git(dir, ['merge-base', '--is-ancestor', ancestor, ref]).code === 0;
}

/** 提交是否已在任一远端分支上（按本地的远端跟踪记录判断） */
export function isOnRemote(dir, commit) {
  return !!git(dir, ['for-each-ref', '--contains', commit, '--count=1', '--format=%(refname)', 'refs/remotes']).out.trim();
}

/** 仓库里有没有没完成的合并 / cherry-pick / revert / rebase 或未解决的冲突；有则返回说明，没有返回空串 */
export function getPendingOperation(dir) {
  const refs = { MERGE_HEAD: '合并', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert' };
  const hit = Object.keys(refs).find((r) => git(dir, ['rev-parse', '-q', '--verify', r]).code === 0);
  if (hit) return `有没有完成的${refs[hit]}，请先处理完`;
  const rebasing = ['rebase-merge', 'rebase-apply'].some((d) => fs.existsSync(path.resolve(dir, git(dir, ['rev-parse', '--git-path', d]).out.trim())));
  if (rebasing) return '有没有完成的 rebase，请先处理完';
  return conflictedFiles(dir).length ? '有没有解决完的冲突文件，请先处理完' : '';
}

/** 当前分支上与指定提交内容相同的提交（含它自己）；没有时返回空串 */
export function findEquivalentCommit(dir, commit) {
  if (isAncestor(dir, commit)) return commit;
  const r = git(dir, ['rev-list', '--cherry-mark', '--left-right', `HEAD...${commit}`, `^${commit}^`]);
  return r.out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('=')).map((l) => l.slice(1)).find((c) => c !== commit) || '';
}

/** cherry-pick 单个提交，返回 { ok, conflicts, commit, err }。asUser：用户自己的仓库里用用户的 git 身份提交 */
export function cherryPickCommit(dir, commitHash, { asUser = false } = {}) {
  const r = git(dir, ['cherry-pick', commitHash], { env: asUser ? {} : IDENTITY });
  if (r.code === 0) return { ok: true, conflicts: [], commit: head(dir) };
  const conflicts = conflictedFiles(dir);
  if (conflicts.length) {
    git(dir, ['cherry-pick', '--abort']);
    return { ok: false, conflicts, err: `cherry-pick ${commitHash.slice(0, 8)} 冲突：${conflicts.join('、')}` };
  }
  git(dir, ['cherry-pick', '--abort']);
  return { ok: false, conflicts: [], err: (r.err || r.out).trim().slice(0, 500) };
}

/** 两个提交之间的精确变动文件（含重命名与删除状态） */
export function listChangedEntries(dir, a, b) {
  const r = git(dir, ['diff', '--name-status', '-z', '-M', a, b]);
  if (r.code !== 0) return [];
  const parts = splitZ(r.out);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const from = parts[++i];
      const to = parts[++i];
      if (from || to) out.push({ status: code[0], path: to || from, from, to });
    } else {
      const p = parts[++i];
      if (p) out.push({ status: code[0], path: p });
    }
  }
  return out;
}

/** 两个提交之间改动的文件（仓库相对路径，含删除，重命名拆成删除+新增） */
export function listChangedFiles(dir, a, b) {
  return splitZ(must(git(dir, ['diff', '--name-only', '-z', '--no-renames', a, b]), '列出改动文件'));
}
/** 快照提交里相对其父提交（=拍快照时的 HEAD）有改动的文件，即拍快照时工作区已有的改动 */
export function listSnapshotDirty(dir, snap) {
  const parent = git(dir, ['rev-parse', '--verify', '-q', `${snap}^`]).out.trim();
  if (!parent) return splitZ(must(git(dir, ['ls-tree', '-r', '-z', '--name-only', snap]), '列出快照文件'));
  return listChangedFiles(dir, parent, snap);
}

/** 只暂存并提交指定文件。暂存区里已有清单外的文件时拒绝（不动你已暂存的内容）；提交失败时撤销暂存。返回提交 id */
export async function commitFiles(dir, files, message, { signal } = {}) {
  const want = new Set(files);
  const staged = splitZ(git(dir, ['diff', '--cached', '--name-only', '-z']).out);
  const extra = staged.filter((f) => !want.has(f));
  if (extra.length) throw new Error(`暂存区里已有不属于本次运行的文件，未提交：${extra.slice(0, 10).join('、')}`);
  // 文件清单走标准输入，规避 Windows 命令行长度上限；-A 让被删除的文件也能暂存
  const input = files.join('\0');
  must(git(dir, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input, env: LITERAL }), '暂存改动');
  const r = await gitAsync(dir, ['commit', '-q', '-m', message], { timeoutMs: COMMIT_TIMEOUT_MS, signal });
  if (!r.ok) {
    // hook 失败等：把这些文件从暂存区撤下，改动仍留在工作区
    const u = git(dir, ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { input, env: LITERAL });
    throw new Error(`提交失败${u.code === 0 ? '（已撤销暂存，改动仍在工作区）' : '（撤销暂存也失败了，请检查暂存区）'}：${r.err}`);
  }
  return head(dir);
}

/** 上游信息：{ remote, ref }；没有上游时为 null */
export function getUpstream(dir, branch) {
  const ref = git(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).out.trim();
  if (!ref) return null;
  return { ref, remote: git(dir, ['config', `branch.${branch}.remote`]).out.trim() || 'origin' };
}
export function hasRemote(dir, name) { return git(dir, ['remote']).out.split('\n').map((s) => s.trim()).includes(name); }
/** 还没推送到该远端任何分支的提交 */
export function listUnpushed(dir, remote) { return git(dir, ['log', '--format=%H', 'HEAD', '--not', `--remotes=${remote}`]).out.split('\n').map((s) => s.trim()).filter(Boolean); }

/** 向远端查询全部分支（不改本地记录）。返回 { ok, heads: Map<分支名, 提交>, err } */
export async function listRemoteHeads(dir, remote, { signal } = {}) {
  const r = await gitAsync(dir, ['ls-remote', '--heads', remote], { env: noPromptEnv(dir), timeoutMs: LS_REMOTE_TIMEOUT_MS, signal });
  const heads = new Map();
  if (r.ok) {
    for (const line of r.out.split('\n')) {
      const m = line.trim().match(/^([0-9a-f]+)\s+refs\/heads\/(.+)$/);
      if (m) heads.set(m[2], m[1]);
    }
  }
  return { ok: r.ok, heads, err: r.err };
}
/** 只获取远端的一个分支，更新对应的远端跟踪记录 */
export async function fetchBranch(dir, remote, branch, { signal } = {}) {
  return gitAsync(dir, ['fetch', '-q', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { env: noPromptEnv(dir), timeoutMs: NET_TIMEOUT_MS, signal });
}

/** git pull（合并方式）。失败时只要还处于合并中就 merge --abort 恢复原状，返回 { ok, err, conflicts, stillMerging } */
export async function pullMerge(dir, { signal } = {}) {
  const r = await gitAsync(dir, ['pull', '--no-rebase', '--no-edit'], { env: noPromptEnv(dir), timeoutMs: NET_TIMEOUT_MS, signal });
  if (r.ok) return { ok: true };
  const conflicts = conflictedFiles(dir);
  const merging = () => git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0;
  if (merging()) git(dir, ['merge', '--abort']);
  return { ok: false, conflicts, err: r.err, stillMerging: merging() };
}
/** 推送当前分支；没有上游时 -u origin <分支>。禁止 --force */
export async function pushBranch(dir, branch, upstream, { signal } = {}) {
  const args = upstream ? ['push'] : ['push', '-u', 'origin', branch];
  const r = await gitAsync(dir, args, { env: noPromptEnv(dir), timeoutMs: NET_TIMEOUT_MS, signal });
  return r.ok ? { ok: true } : { ok: false, err: r.err };
}

/**
 * 搁置指定文件的工作区改动（批次里待拍板的组不阻塞后续组）：
 * 快照工作区 → 生成这些文件相对 HEAD 的二进制补丁 → 用 ref 保住快照对象 → 把这些文件还原成 HEAD（HEAD 里没有的新文件直接删除）。
 * files 为仓库根相对路径。返回 { files, snap, patchFile }；没有文件时 files 为空且不写补丁
 */
export function parkFiles(dir, files, { ref, patchFile }) {
  const root = getRepoRoot(dir);
  if (!files.length) return { files: [], snap: null, patchFile: null };
  const snap = snapshot(root, 'orcha: 搁置待拍板改动');
  // 补丁原样写盘（不能 trim：末尾空白上下文行被裁掉会导致 corrupt patch）；文件分批传参，规避 Windows 命令行长度上限
  let patch = '';
  for (let i = 0; i < files.length; i += 100) {
    const r = git(root, ['diff', '--binary', 'HEAD', snap, '--', ...files.slice(i, i + 100)], { env: LITERAL });
    if (r.code !== 0) throw new Error(`生成搁置补丁失败：${(r.err || r.out).trim().slice(0, 600)}`);
    patch += r.out;
  }
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(patchFile, patch);
  if (ref) must(git(root, ['update-ref', ref, snap]), '保存搁置快照');
  revertFiles(root, files);
  return { files, snap, patchFile };
}

/** 把这些文件还原成 HEAD（HEAD 里没有的新文件从索引和工作区删除），用于搁置改动或撤销失败的补丁应用 */
export function revertFiles(dir, files) {
  const root = getRepoRoot(dir);
  for (const f of files) {
    if (git(root, ['cat-file', '-e', `HEAD:${f}`], { env: LITERAL }).code === 0) {
      must(git(root, ['checkout', 'HEAD', '--', f], { env: LITERAL }), `还原 ${f}`);
    } else {
      git(root, ['rm', '-q', '--cached', '--ignore-unmatch', '--', f], { env: LITERAL });
      fs.rmSync(path.join(root, f), { force: true });
    }
  }
}

/** 把补丁应用到工作区（不动暂存区）。冲突时尝试三方合并。 */
export function applyPatch(cwd, patchFile) {
  if (!fs.readFileSync(patchFile, 'utf8').trim()) return { ok: true, empty: true };
  let r = git(cwd, ['apply', '--whitespace=nowarn', patchFile]);
  if (r.code === 0) return { ok: true };
  r = git(cwd, ['apply', '--3way', '--whitespace=nowarn', patchFile]);
  if (r.code === 0) return { ok: true, threeWay: true };
  return { ok: false, err: (r.err || r.out).trim() };
}

// ───────── 任务/需求分支：命名生成、校验与安全创建/切换 ─────────
export const DEFAULT_BRANCH_PREFIX = 'feature/';
const NON_ISSUE_PREFIXES = new Set(['UTF', 'ISO', 'SHA', 'MD', 'HTTP', 'HTTPS', 'TLS', 'SSL', 'RFC', 'JDK', 'NET', 'NODE', 'CSS', 'HTML', 'ECMA']);

/** 从需求文本或引用的文件名中提取首个编号（如 WUYERE-15670、WUYE-123），不局限于 Jira 配置前缀 */
export function extractAnyIssueKey(text) {
  for (const m of String(text || '').matchAll(/(?<![A-Za-z0-9])([A-Za-z]{2,16}[A-Za-z0-9]*-\d+)(?!\d)/g)) {
    const key = m[1].toUpperCase();
    const prefix = key.slice(0, key.indexOf('-'));
    if (!NON_ISSUE_PREFIXES.has(prefix)) return key;
  }
  return '';
}

/** 把需求首行（或 PRD 文件路径）清洗为安全的分支名片段 */
export function sanitizeBranchSegment(text, maxLen = 24, stripKey = '') {
  let line = String(text || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  line = line.replace(/^(?:需求|任务|问题|缺陷|bug)\s*[:：]\s*/i, '');
  // 若含本地文件路径（如 G:\...\PRD_WUYERE-15670_xxx_V1.0.md），取不含扩展名的文件名主体
  line = line.replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"'<>|]+/g, (p) => {
    const base = p.split(/[\\/]/).filter(Boolean).pop() || '';
    return base.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  });
  line = line.replace(/^PRD[\s_-]*/i, '');
  if (stripKey) {
    const esc = stripKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    line = line.replace(new RegExp(`(?<![A-Za-z0-9])${esc}(?!\\d)`, 'ig'), '');
  }
  line = line.replace(/[\s_-]*v\d+(?:\.\d+)*$/i, '');
  let s = line
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/@\{/g, '-')
    .replace(/\.\.+/g, '-')
    .replace(/[\s~^:?*[\]\\/"'<>|;,$`+=！!？?，,。；：（）()【】《》]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_./]+|[-_./]+$/g, '');
  if (s) s = [...s].slice(0, maxLen).join('').replace(/[-_./]+$/g, '');
  return s;
}

/** 根据需求自动生成分支名，默认 feature/<编号>-<摘要>（无编号时 feature/<摘要>） */
export function buildBranchName(task, { prefix = DEFAULT_BRANCH_PREFIX, issueKey = '' } = {}) {
  const rawPrefix = String(prefix ?? DEFAULT_BRANCH_PREFIX).trim().replace(/^\/+/, '');
  const normPrefix = rawPrefix ? (rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`) : '';
  const key = (issueKey || extractAnyIssueKey(task) || '').trim();
  const seg = sanitizeBranchSegment(task, 24, key);
  const body = [key, seg].filter(Boolean).join('-') || `task-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  return `${normPrefix}${body}`.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
}

/** 校验分支名是否符合 git 规范与 Windows 文件系统限制 */
export function validateBranchName(dir, name) {
  const b = String(name || '').trim();
  if (!b) return { ok: false, error: '分支名为空' };
  if (/[<>:"|?*\\]/.test(b) || /[\x00-\x1f\x7f]/.test(b)) return { ok: false, error: `分支名含非法字符：${b}` };
  const cwd = dir && fs.existsSync(dir) ? dir : os.tmpdir();
  const r = git(cwd, ['check-ref-format', '--branch', b]);
  if (r.code !== 0) return { ok: false, error: `分支名不合法：${b}` };
  return { ok: true, name: b };
}

export function hasLocalBranch(dir, branch) {
  return git(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0;
}
export function hasRemoteBranch(dir, branch, remote = 'origin') {
  return git(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]).code === 0;
}

/**
 * 安全创建或切换到目标任务分支（不切换 commit，保留工作区全部改动和暂存区）：
 * - 已在目标分支：直接复用
 * - 目标分支不存在（且远端无不同提交的同名分支）：基于当前 HEAD `checkout -b`
 * - 目标分支本地已存在且与当前 HEAD 相同提交：安全 `checkout`
 * - 目标分支已存在且与当前 HEAD 不同：autoGenerated 时追加时间戳后缀避免冲突，否则报错不强切
 */
export function ensureTaskBranch(dir, branch, { allowFromDetached = false, autoGenerated = false, remote = 'origin' } = {}) {
  const v = validateBranchName(dir, branch);
  if (!v.ok) return { ok: false, error: v.error };
  let target = v.name;
  const cur = getCurrentBranch(dir);
  const curHead = git(dir, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
  if (!curHead) return { ok: false, fromBranch: cur, error: '仓库还没有任何提交，无法创建分支' };
  if (cur === target) return { ok: true, branch: target, fromBranch: cur, created: false, switched: false, already: true };
  if (!cur && !allowFromDetached) return { ok: false, fromBranch: '', error: '当前是分离 HEAD，不自动建分支（如需切换请先处理分离状态）' };

  const refHead = (ref) => git(dir, ['rev-parse', '--verify', '-q', ref]).out.trim();
  const conflicts = (name) => {
    if (hasLocalBranch(dir, name)) {
      const lh = refHead(`refs/heads/${name}`);
      if (lh && lh !== curHead) return `本地已存在分支 ${name}（${lh.slice(0, 8)}），与当前提交（${curHead.slice(0, 8)}）不同，未自动切换`;
    } else if (hasRemoteBranch(dir, name, remote)) {
      const rh = refHead(`refs/remotes/${remote}/${name}`);
      if (rh && rh !== curHead) return `远端已存在同名分支 ${remote}/${name}（${rh.slice(0, 8)}），与当前提交（${curHead.slice(0, 8)}）不同，未自动创建`;
    }
    return '';
  };

  let conflict = conflicts(target);
  if (conflict && autoGenerated) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    for (let k = 0; k < 20; k++) {
      const cand = `${target}-${stamp}${k ? `-${k + 1}` : ''}`;
      if (!conflicts(cand)) { target = cand; conflict = ''; break; }
    }
  }
  if (conflict) return { ok: false, fromBranch: cur, error: conflict };

  if (hasLocalBranch(dir, target)) {
    const r = git(dir, ['checkout', '-q', target]);
    if (r.code !== 0) return { ok: false, fromBranch: cur, error: `切换到分支 ${target} 失败：${(r.err || r.out).trim().slice(0, 400)}` };
    return { ok: true, branch: target, fromBranch: cur, created: false, switched: true };
  }
  const r = git(dir, ['checkout', '-q', '-b', target]);
  if (r.code !== 0) return { ok: false, fromBranch: cur, error: `创建分支 ${target} 失败：${(r.err || r.out).trim().slice(0, 400)}` };
  return { ok: true, branch: target, fromBranch: cur, created: true, switched: true };
}
