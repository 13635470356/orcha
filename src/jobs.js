// 任务与批次编排管理：
// - 不同项目并行、同一项目或命中同一真实 git 仓库（跨 cwd/跨进程）自动互斥排队
// - 限制总并发数；通过共用 repo-lock.js 防止不同目录/进程同时改同一仓库
// - 内置共用 BatchOrchestrator，桌面版/网页版/CLI/定时任务共享唯一批次调度实现
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, loadWorkflow } from './config.js';
import { runWorkflow } from './runner.js';
import { normalizePost } from './postrun.js';
import { recordResult } from './schedule.js';
import { resolveTargetRepos, acquireRepoLocks } from './repo-lock.js';
import { BatchOrchestrator } from './batch-orchestrator.js';

export { BatchOrchestrator };

const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();

export class JobManager {
  /**
   * makeUi(job) → 该任务专用的 ui 适配器
   * onChange(job) → 任务状态变化（排队/运行/等你拍板/结束）时调用
   * onBatchEvent(type, payload) → 批次状态变化时调用（复用 job:update / sched:log 等推送通道）
   */
  constructor({ makeUi, onChange = () => {}, onBatchEvent = () => {}, maxConcurrent }) {
    this.jobs = new Map();
    this.order = [];
    this.makeUi = makeUi;
    this.onChange = onChange;
    this.fixedMax = maxConcurrent;
    this.batches = new BatchOrchestrator({ jobs: this, onEvent: onBatchEvent });
  }
  get max() { return this.fixedMax || loadConfig().maxConcurrent || 3; }

  view(j) {
    const { controller, ui, onComplete, _repoLock, _batchLockToken, _handoff, ...rest } = j;
    return { ...rest, project: path.basename(j.cwd) };
  }
  list() { return this.order.map((id) => this.view(this.jobs.get(id))); }
  running() { return [...this.jobs.values()].filter((j) => j.status === 'running' || j.status === 'waiting'); }
  busyCwd(cwd) { return this.running().some((j) => norm(j.cwd) === norm(cwd)); }

  /** 新建任务：能跑就立即跑，否则排队。resume: { runId, adopt } 表示继续执行一条运行记录 */
  start({
    cwd, workflow, task, inputs, dryRun = false, autoApprove = false, post = {},
    source = 'manual', scheduleId = null, scheduleName = null, resume = null,
    batch = null, batchLockToken = null, handoff = null, onComplete = null,
  }) {
    if (!task?.trim()) throw new Error('请填写需求');
    const cfg = loadConfig();
    if (!cfg.main && !dryRun) throw new Error('还没有主工具，请先检测工具并设置');
    const wf = loadWorkflow(cwd, workflow); // 先校验工作流存在
    const cleanPost = normalizePost(post);
    const job = {
      id: crypto.randomBytes(4).toString('hex'), cwd, workflow: wf.__file, workflowName: wf.name || path.basename(wf.__file, '.json'),
      task, inputs, dryRun, autoApprove, post: cleanPost, source, scheduleId, scheduleName, resume,
      batch: batch || null,
      batchId: batch?.batchId || null,
      groupId: batch?.groupId || null,
      _batchLockToken: batchLockToken || null,
      _handoff: handoff || null,
      parentRunId: handoff?.parentRunId || null,
      handoffKey: handoff?.key || null,
      skipLocate: !!handoff?.skipLocate,
      onComplete: onComplete || null,
      status: 'queued', createdAt: new Date().toISOString(), queuedReason: '',
    };
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    // 只保留最近 50 个已结束的任务
    const ended = this.order.filter((id) => ['done', 'done-arbitrated', 'done-flagged', 'awaiting-approval', 'failed', 'stopped'].includes(this.jobs.get(id).status));
    for (const id of ended.slice(0, Math.max(0, ended.length - 50))) { this.jobs.delete(id); this.order = this.order.filter((x) => x !== id); }
    this.pump();
    return this.view(job);
  }

  pump() {
    for (const id of this.order) {
      const j = this.jobs.get(id);
      if (j.status !== 'queued') continue;
      const reason = this.busyCwd(j.cwd) ? '同一项目已有任务在运行，等它结束' : this.running().length >= this.max ? `已达到同时运行上限（${this.max} 个）` : '';
      if (reason) { if (j.queuedReason !== reason) { j.queuedReason = reason; this.onChange(this.view(j)); } continue; }

      // 仓库级互斥检查（覆盖不同 cwd 命中同一仓库、跨进程锁、待恢复阻断锁）
      let wf;
      try { wf = loadWorkflow(j.cwd, j.workflow); } catch (e) { this.finish(j, { ok: false, error: e.message }); continue; }
      if (!j.dryRun) {
        const { repos } = resolveTargetRepos({ cwd: j.cwd, dirs: j.inputs?.dirs || [], workflow: wf });
        const lock = acquireRepoLocks(repos, {
          owner: j.batchId ? `batch:${j.batchId}` : 'job',
          kind: j.batchId ? 'batch-group' : 'job',
          batchId: j.batchId,
          jobId: j.id,
          allowOwnerToken: j._batchLockToken,
        });
        if (!lock.ok) {
          const blockedOrStale = [...(lock.conflicts || []).filter((c) => c.blocked), ...(lock.staleLocks || [])];
          if (blockedOrStale.length) {
            this.finish(j, { ok: false, error: blockedOrStale.map((x) => x.reason).join('；') });
            continue;
          }
          const lockReason = (lock.conflicts || []).map((c) => c.reason).join('；') || '目标代码仓库正被其他任务占用';
          if (j.queuedReason !== lockReason) { j.queuedReason = lockReason; this.onChange(this.view(j)); }
          continue;
        }
        j._repoLock = lock;
      }
      this.launch(j, wf);
    }
  }

  launch(j, preloadedWf = null) {
    j.status = 'running';
    j.queuedReason = '';
    j.startedAt = new Date().toISOString();
    j.controller = new AbortController();
    j.ui = this.makeUi(j);
    this.onChange(this.view(j));
    const cfg = loadConfig();
    let wf = preloadedWf;
    if (!wf) {
      try { wf = loadWorkflow(j.cwd, j.workflow); } catch (e) { return this.finish(j, { ok: false, error: e.message }); }
    }
    const ui = {
      ...j.ui,
      event: (type, data) => {
        if (type === 'run-start') { j.runDir = data.runDir; this.onChange(this.view(j)); }
        else if (type === 'quota-wait') { j.waitHint = data.text || ''; this.onChange(this.view(j)); }
        else if (type === 'tool-start' && j.waitHint) { j.waitHint = ''; this.onChange(this.view(j)); }
        j.ui.event(type, data);
      },
    };
    runWorkflow(wf, {
      task: j.task, inputs: j.inputs, cfg, cwd: j.cwd, ui,
      dryRun: j.dryRun, autoApprove: j.autoApprove, post: j.post,
      signal: j.controller.signal, resume: j.resume, batch: j.batch, handoff: j._handoff,
    }).then((r) => this.finish(j, r), (e) => this.finish(j, { ok: false, error: e.message }));
  }

  finish(j, r) {
    // 只有非批次子任务才在此释放仓库锁；批次子任务的锁由 BatchOrchestrator 统一管理生命周期
    if (j._repoLock && !j._batchLockToken) {
      try { j._repoLock.release(); } catch { /* ignore */ }
    }
    j._repoLock = null;
    j.status = r.status === 'awaiting-approval' ? 'awaiting-approval'
      : r.status === 'done-arbitrated' ? 'done-arbitrated'
        : r.status === 'done-flagged' ? 'done-flagged'
        : r.ok ? 'done'
          : j.controller?.signal.aborted ? 'stopped' : 'failed';
    j.unmet = !!r.unmet;   // 完成了，但有循环到上限仍未满足结束条件
    j.arbitrated = !!r.arbitrated || j.status === 'done-arbitrated';
    j.flaggedKeys = r.flaggedKeys || [];
    j.error = r.error || null;
    j.runDir = r.runDir || j.runDir;
    j.endedAt = new Date().toISOString();
    const recStatus = j.status === 'done' && j.unmet ? 'done-unmet' : j.status;
    if (j.scheduleId && !j.batchId) recordResult(j.scheduleId, { status: recStatus, runDir: j.runDir, error: j.error, at: j.startedAt, jobId: j.id, ...(j.flaggedKeys.length ? { flaggedKeys: j.flaggedKeys } : {}) });
    this.onChange(this.view(j));
    const cb = j.onComplete;
    j.onComplete = null;
    if (cb) { try { cb(this.view(j), r); } catch { /* ignore */ } }
    this.pump();
  }

  /** 任务在等你拍板（界面用来显示"等你拍板"） */
  setWaiting(id, waiting) {
    const j = this.jobs.get(id);
    if (!j || !['running', 'waiting'].includes(j.status)) return;
    const s = waiting ? 'waiting' : 'running';
    if (j.status !== s) { j.status = s; this.onChange(this.view(j)); }
  }

  stop(id, reason = 'user-stop') {
    const j = this.jobs.get(id);
    if (!j) return false;
    if (j.status === 'queued') { j.status = 'stopped'; j.stopReason = reason; j.endedAt = new Date().toISOString(); this.onChange(this.view(j)); this.pump(); return true; }
    if (['running', 'waiting'].includes(j.status)) { j.stopReason = reason; j.controller.abort(reason); return true; }
    return false;
  }
  stopAll(reason = 'app-exit') { for (const j of this.jobs.values()) this.stop(j.id, reason); }
  remove(id) {
    const j = this.jobs.get(id);
    if (j && ['running', 'waiting', 'queued'].includes(j.status)) throw new Error('任务还没结束');
    this.jobs.delete(id); this.order = this.order.filter((x) => x !== id);
  }
}
