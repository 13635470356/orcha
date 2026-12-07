// git 工具：快照、worktree、合并、补丁。全部不改动你当前分支和暂存区。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runStreaming } from './proc.js';

const IDENTITY = { GIT_AUTHOR_NAME: 'aiflow', GIT_AUTHOR_EMAIL: 'aiflow@localhost', GIT_COMMITTER_NAME: 'aiflow', GIT_COMMITTER_EMAIL: 'aiflow@localhost' };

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

/** 把 .aiflow/ 加入本地忽略（.git/info/exclude，不会提交），避免运行记录出现在 git status 里 */
export function ensureExcluded(cwd) {
  const common = must(git(cwd, ['rev-parse', '--git-common-dir']), '读取 git 目录');
  const file = path.join(path.resolve(cwd, common), 'info', 'exclude');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!/^\/?\.aiflow\/?$/m.test(cur)) fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}.aiflow/\n`);
}

/**
 * 给当前工作区（含未提交改动和未跟踪文件，不含被忽略的文件）拍一个快照提交。
 * 使用临时索引文件，不影响你的分支、暂存区和工作区。返回提交 id。
 */
export function snapshot(cwd, message = 'aiflow snapshot') {
  const tmpIndex = path.join(os.tmpdir(), `aiflow-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { GIT_INDEX_FILE: tmpIndex, ...IDENTITY };
  try {
    const head = git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).out.trim();
    if (head) must(git(cwd, ['read-tree', head], { env }), '读取 HEAD');
    must(git(cwd, ['add', '-A'], { env }), '收集工作区文件');
    const tree = must(git(cwd, ['write-tree'], { env }), '生成快照');
    return must(git(cwd, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message], { env }), '提交快照');
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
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
  return { ok: r.code === 0 && !r.timedOut, err };
}

export function getRepoRoot(dir) { return must(git(dir, ['rev-parse', '--show-toplevel']), '读取仓库根目录'); }
/** 当前分支名；分离 HEAD 时为空串 */
export function getCurrentBranch(dir) { return git(dir, ['branch', '--show-current']).out.trim(); }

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

/** 把补丁应用到工作区（不动暂存区）。冲突时尝试三方合并。 */
export function applyPatch(cwd, patchFile) {
  if (!fs.readFileSync(patchFile, 'utf8').trim()) return { ok: true, empty: true };
  let r = git(cwd, ['apply', '--whitespace=nowarn', patchFile]);
  if (r.code === 0) return { ok: true };
  r = git(cwd, ['apply', '--3way', '--whitespace=nowarn', patchFile]);
  if (r.code === 0) return { ok: true, threeWay: true };
  return { ok: false, err: (r.err || r.out).trim() };
}
