// 共用仓库级互斥锁服务：
// - 基于真实仓库根路径与 git common directory（同一仓库的不同 worktree 共享发布锁标识），兼容 Windows 大小写与符号链接
// - 支持同进程内与跨 orcha 进程互斥（普通任务、批次任务、定时任务、手动收尾共用）
// - 按固定排序顺序全量加锁，失败自动回滚，避免死锁
// - 不凭超时自动抢占；持有进程失效时返回 stale 状态，核实仓库状态后显式恢复
// - 等待人工恢复的阻断锁持久化落盘，防止其他编辑任务接管未恢复工作区
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME_DIR } from './config.js';
import * as G from './git.js';

const LOCK_DIR = () => path.join(HOME_DIR, 'repo-locks');
const activeLocks = new Map(); // repoId -> { lockToken, file, meta }

function lockFileOf(repoId) {
  const hash = crypto.createHash('sha256').update(String(repoId)).digest('hex').slice(0, 24);
  return path.join(LOCK_DIR(), `${hash}.lock.json`);
}

export function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readLockFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** 收集工作流静态声明的 dirs */
function collectWorkflowDirs(wf) {
  if (!wf) return [];
  const out = [...(wf.dirs || [])];
  const walk = (steps) => {
    for (const s of steps || []) {
      if (Array.isArray(s.dirs)) out.push(...s.dirs);
      if (Array.isArray(s.steps)) walk(s.steps);
    }
  };
  walk(wf.steps);
  return out.filter((d) => typeof d === 'string' && d.trim() && !d.includes('{{'));
}

/**
 * 解析本次任务/批次涉及的全部真实 git 仓库（去重并按 id 固定排序）。
 * 区分：cwd 本身是否为 git 仓库 vs dirs 下发现的子仓库。
 */
export function resolveTargetRepos({ cwd, dirs = [], workflow = null, depth = 3 } = {}) {
  const byId = new Map();
  const candidates = [];
  const normCwd = cwd ? path.resolve(cwd) : '';
  if (normCwd && fs.existsSync(normCwd)) candidates.push({ dir: normCwd, fromCwd: true });
  const rawDirs = [...(dirs || []), ...collectWorkflowDirs(workflow)];
  for (const d of rawDirs) {
    if (!d) continue;
    const abs = normCwd ? path.resolve(normCwd, d) : path.resolve(d);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) candidates.push({ dir: abs, fromCwd: false });
  }

  let cwdIsGit = false;
  for (const item of candidates) {
    const id = G.getRepoIdentity(item.dir);
    if (id) {
      if (item.fromCwd) cwdIsGit = true;
      if (!byId.has(id.id)) {
        byId.set(id.id, {
          id: id.id,
          worktreeId: id.worktreeId,
          dir: id.root,
          commonDir: id.commonDir,
          name: id.name,
          fromCwd: item.fromCwd,
          lazy: false,
        });
      }
      continue;
    }
    // 目录本身不是 git 仓库（如多仓库上级目录或轻量工作区）：扫描其子仓库
    for (const sub of G.findRepos(item.dir, depth)) {
      const subId = G.getRepoIdentity(sub);
      if (!subId || byId.has(subId.id)) continue;
      byId.set(subId.id, {
        id: subId.id,
        worktreeId: subId.worktreeId,
        dir: subId.root,
        commonDir: subId.commonDir,
        name: subId.name,
        fromCwd: false,
        parent: item.dir,
        lazy: true,
      });
    }
  }

  const repos = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { cwdIsGit, repos };
}

/** 读取某个仓库当前的锁状态（用于诊断、展示和恢复前检查） */
export function inspectRepoLock(repoOrId) {
  const repoId = typeof repoOrId === 'string' ? repoOrId : repoOrId?.id;
  if (!repoId) return { locked: false };
  const inMem = activeLocks.get(repoId);
  if (inMem) {
    return { locked: true, stale: false, blocked: !!inMem.meta.blockedPendingRecovery, holder: inMem.meta };
  }
  const file = lockFileOf(repoId);
  if (!fs.existsSync(file)) return { locked: false };
  const meta = readLockFile(file);
  if (!meta) return { locked: true, stale: true, corrupted: true, file };
  if (meta.blockedPendingRecovery) {
    return { locked: true, stale: false, blocked: true, holder: meta, file };
  }
  const sameHost = meta.host === os.hostname();
  const alive = sameHost ? pidAlive(meta.pid) : true; // 跨主机无法判断 pid，保守视为有效
  return { locked: true, stale: sameHost && !alive, blocked: false, holder: meta, file };
}

/**
 * 按固定顺序获取一组仓库的互斥锁（全有或全无）。
 * 若任何仓库已被占用、处于待恢复阻断态、或残留已失效进程锁，全部回滚并返回冲突明细。
 */
export function acquireRepoLocks(repos, { owner = 'orcha', kind = 'job', batchId = null, jobId = null, allowOwnerToken = null } = {}) {
  const list = [...(repos || [])]
    .map((r) => (typeof r === 'string' ? (G.getRepoIdentity(r) || { id: G.normalizeRealPath(r), dir: path.resolve(r), commonDir: path.resolve(r), name: path.basename(r) }) : r))
    .filter((r) => r?.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 去重
  const uniq = [];
  const seen = new Set();
  for (const r of list) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    uniq.push(r);
  }

  const lockToken = crypto.randomBytes(8).toString('hex');
  if (!uniq.length) {
    return { ok: true, lockToken, repos: [], release: () => {} };
  }

  fs.mkdirSync(LOCK_DIR(), { recursive: true });
  const acquired = [];
  const conflicts = [];
  const staleLocks = [];

  const rollback = () => {
    for (const a of acquired) {
      activeLocks.delete(a.repoId);
      try {
        const cur = readLockFile(a.file);
        if (cur?.lockToken === lockToken) fs.rmSync(a.file, { force: true });
      } catch { /* ignore */ }
    }
  };

  for (const r of uniq) {
    const file = lockFileOf(r.id);
    // 先检查同进程内持有者：若 allowOwnerToken 与当前持有者一致，直接复用（可重入借用，不覆盖原 token）
    const inMem = activeLocks.get(r.id);
    if (inMem) {
      if (allowOwnerToken && inMem.lockToken === allowOwnerToken) continue;
      conflicts.push({ repoId: r.id, repoDir: r.dir, name: r.name, holder: inMem.meta, reason: `仓库 ${r.name} 正被当前进程的任务占用（${inMem.meta.owner}${inMem.meta.batchId ? ` / ${inMem.meta.batchId}` : ''}）` });
      continue;
    }
    const meta = {
      repoId: r.id,
      repoDir: r.dir,
      commonDir: r.commonDir || r.dir,
      name: r.name || path.basename(r.dir),
      lockToken,
      owner,
      kind,
      pid: process.pid,
      host: os.hostname(),
      batchId,
      jobId,
      acquiredAt: new Date().toISOString(),
      blockedPendingRecovery: false,
      reason: '',
    };

    try {
      // O_CREAT | O_EXCL 原子抢占
      const fd = fs.openSync(file, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify(meta, null, 2)); } finally { fs.closeSync(fd); }
      activeLocks.set(r.id, { lockToken, file, meta });
      acquired.push({ repoId: r.id, file, meta });
    } catch (e) {
      if (e.code !== 'EEXIST') {
        rollback();
        throw e;
      }
      const existing = readLockFile(file);
      if (allowOwnerToken && existing?.lockToken === allowOwnerToken) {
        continue;
      }
      const st = inspectRepoLock(r.id);
      if (st.blocked) {
        conflicts.push({
          repoId: r.id, repoDir: r.dir, name: r.name, blocked: true, holder: existing,
          reason: `仓库 ${r.name} 存在待人工恢复的阻断改动（${existing?.reason || existing?.batchId || '未注明原因'}），禁止其他编辑任务接管`,
        });
      } else if (st.stale) {
        staleLocks.push({
          repoId: r.id, repoDir: r.dir, name: r.name, holder: existing, file,
          reason: `仓库 ${r.name} 存在已失效进程的残留锁（pid=${existing?.pid || '?'}，批次=${existing?.batchId || '-'}），请先核实仓库状态后再恢复`,
        });
      } else {
        conflicts.push({
          repoId: r.id, repoDir: r.dir, name: r.name, holder: existing,
          reason: `仓库 ${r.name} 正被其他 orcha 进程占用（pid=${existing?.pid || '?'}，${existing?.owner || 'unknown'}）`,
        });
      }
    }
  }

  if (conflicts.length || staleLocks.length) {
    rollback();
    return { ok: false, conflicts, staleLocks };
  }

  const release = () => releaseRepoLocks(lockToken);
  return { ok: true, lockToken, repos: uniq, release };
}

/** 释放指定 lockToken 持有的全部锁（不清除已转为 blockedPendingRecovery 的锁） */
export function releaseRepoLocks(lockToken, { forceBlocked = false } = {}) {
  if (!lockToken) return;
  for (const [repoId, entry] of [...activeLocks.entries()]) {
    if (entry.lockToken !== lockToken) continue;
    activeLocks.delete(repoId);
    try {
      const cur = readLockFile(entry.file);
      if (cur?.lockToken === lockToken && (forceBlocked || !cur.blockedPendingRecovery)) {
        fs.rmSync(entry.file, { force: true });
      }
    } catch { /* ignore */ }
  }
}

/**
 * 将当前持有的仓库锁转为“等待人工恢复的持久化阻断锁”：
 * 即使当前进程退出，也不允许其他 orcha 编辑任务抢占存在未恢复改动的仓库。
 */
export function persistBlockedRecoveryLocks(lockToken, { reason = '', batchId = null } = {}) {
  for (const [repoId, entry] of [...activeLocks.entries()]) {
    if (entry.lockToken !== lockToken) continue;
    const next = {
      ...entry.meta,
      blockedPendingRecovery: true,
      reason: reason || '等待人工核对与恢复',
      batchId: batchId || entry.meta.batchId,
      blockedAt: new Date().toISOString(),
    };
    writeFileAtomic(entry.file, next);
    activeLocks.delete(repoId);
  }
}

/**
 * 显式核实并恢复失效锁或已解除的阻断锁。
 * 拒绝清理仍在运行中的活进程锁。
 */
export function recoverRepoLock(repoOrId, { allowBlocked = false, expectedBatchId = null } = {}) {
  const repoId = typeof repoOrId === 'string' ? repoOrId : repoOrId?.id;
  if (!repoId) return { ok: false, error: '无效的仓库标识' };
  const st = inspectRepoLock(repoId);
  if (!st.locked) return { ok: true, recovered: false };
  if (activeLocks.has(repoId)) return { ok: false, error: '该仓库正被当前进程活跃持有，无法强制恢复' };
  const holder = st.holder;
  if (st.blocked) {
    if (!allowBlocked) return { ok: false, error: `该仓库处于待人工恢复阻断状态（${holder?.reason || ''}）` };
    if (expectedBatchId && holder?.batchId && holder.batchId !== expectedBatchId) {
      return { ok: false, error: `该仓库被另一批次 ${holder.batchId} 阻断，不能由 ${expectedBatchId} 解锁` };
    }
  } else if (!st.stale) {
    return { ok: false, error: `持有锁的进程仍在运行（pid=${holder?.pid}），不能抢占` };
  }
  const repoState = holder?.repoDir && fs.existsSync(holder.repoDir) ? G.inspectRepoState(holder.repoDir) : null;
  try { fs.rmSync(st.file || lockFileOf(repoId), { force: true }); } catch { /* ignore */ }
  return { ok: true, recovered: true, previousHolder: holder, repoState };
}

/** 检测给定路径中是否出现了未在声明集合内的 git 仓库 */
export function findUndeclaredRepos(declaredRepoIds, dirs = []) {
  const declared = new Set(declaredRepoIds || []);
  const undeclared = [];
  const seen = new Set();
  for (const d of dirs || []) {
    if (!d || !fs.existsSync(d)) continue;
    const id = G.getRepoIdentity(d);
    if (id) {
      if (!declared.has(id.id) && !seen.has(id.id)) { seen.add(id.id); undeclared.push(id); }
      continue;
    }
    for (const sub of G.findRepos(d, 3)) {
      const sid = G.getRepoIdentity(sub);
      if (sid && !declared.has(sid.id) && !seen.has(sid.id)) { seen.add(sid.id); undeclared.push(sid); }
    }
  }
  return undeclared;
}

// 进程退出时释放当前进程持有的非阻断锁
process.once('exit', () => {
  for (const [repoId, entry] of [...activeLocks.entries()]) {
    try {
      const cur = readLockFile(entry.file);
      if (cur?.lockToken === entry.lockToken && !cur.blockedPendingRecovery) {
        fs.rmSync(entry.file, { force: true });
      }
    } catch { /* ignore */ }
    activeLocks.delete(repoId);
  }
});
