// 批次持久化状态与服务端计划仓库：
// - 磁盘清单：.orcha/batches/<batchId>/batch.json（唯一恢复依据；原子写入 + .bak 备份）
// - 服务端计划：.orcha/batches/_plans/<planId>.json（执行只接受服务端保存的有效计划）
// - 启动时重建未完成批次索引；失去进程的 running 组标为 paused/中断待核对，不自动重跑
// - 保存配置指纹而非密码/令牌等敏感凭据
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pidAlive } from './repo-lock.js';
import { normalizePost } from './postrun.js';

export const SCHEMA_VERSION = 1;

export const GROUP_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  AWAITING_APPROVAL: 'awaiting-approval',
  BLOCKED: 'blocked',
  PAUSED: 'paused',
  VERIFIED: 'verified',
  COMMITTED: 'committed',
  FAILED: 'failed',
  STOPPED: 'stopped',
  // 无人值守批次里待拍板/失败的组：改动已另存为补丁并还原工作区，不阻塞后续独立组，等批次结束后人工拍板
  DEFERRED: 'deferred',
  // 人工拍板放弃
  DROPPED: 'dropped',
});

/** 待人工拍板的组：被搁置的组 + 因依赖它而未执行的下游组 */
export function pendingDecisionGroups(manifest) {
  return (manifest.groups || []).filter((g) => g.status === GROUP_STATUS.DEFERRED || (g.status === GROUP_STATUS.BLOCKED && g.waitingDecision));
}

export const PUBLISH_STATUS = Object.freeze({
  PENDING: 'pending',
  PUBLISHING: 'publishing',
  COMPLETE: 'complete',
  FAILED: 'failed',
  UNCERTAIN: 'uncertain',
});

export const INTEGRATION_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  PASSED: 'passed',
  FAILED: 'failed',
  AWAITING_APPROVAL: 'awaiting-approval',
  WAIVED: 'waived',
});

const batchesRoot = (cwd) => path.join(path.resolve(cwd), '.orcha', 'batches');
const plansRoot = (cwd) => path.join(batchesRoot(cwd), '_plans');
export const batchDirOf = (cwd, batchId) => path.join(batchesRoot(cwd), path.basename(batchId));
export const batchFileOf = (cwd, batchId) => path.join(batchDirOf(cwd, batchId), 'batch.json');
const planFileOf = (cwd, planId) => path.join(plansRoot(cwd), `${path.basename(planId)}.json`);

/** 计算非敏感配置指纹（绝不包含密码/口令/令牌） */
export function computeConfigFingerprint(cfg = {}, extra = {}) {
  const j = cfg?.integrations?.jira || {};
  const payload = {
    main: cfg?.main || null,
    lightModel: cfg?.lightModel || null,
    jira: {
      baseUrl: String(j.baseUrl || '').trim(),
      projects: j.projects || '',
      causeField: j.causeField || '',
      serviceField: j.serviceField || '',
      resolvedStatus: j.resolvedStatus || '',
      pushedStatus: j.pushedStatus || '',
      openStatusIds: j.openStatusIds || [],
      bugTypeIds: j.bugTypeIds || [],
    },
    commit: {
      protectedBranches: cfg?.commit?.protectedBranches || '',
    },
    workflow: extra.workflow || '',
    dirs: (extra.dirs || []).map((d) => path.resolve(d)).sort(),
    // 规范化后再算指纹：旧形状 commit 与新形状 push 对同一语义得到相同指纹（planBatch 与 startBatch 均经此计算）
    post: normalizePost(extra.post),
    branchMode: extra.branchMode || 'same',
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** 原子写入 JSON，保留 .bak 可恢复副本；写入失败抛错且不破坏旧版本 */
export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`); } catch { /* 备份失败不覆盖原文件，继续写 tmp 替换 */ }
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/** 读取 JSON，若主文件损坏则尝试从 .bak 恢复 */
export function readJsonRecoverable(file) {
  if (fs.existsSync(file)) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fallthrough to bak */ }
  }
  const bak = `${file}.bak`;
  if (fs.existsSync(bak)) {
    return JSON.parse(fs.readFileSync(bak, 'utf8'));
  }
  return null;
}

// ───────── 服务端计划存储（执行只接受服务端保存的有效计划） ─────────
const planCache = new Map(); // planId -> plan

export function saveBatchPlan(cwd, plan) {
  if (!plan?.planId) throw new Error('计划缺少 planId');
  const file = planFileOf(cwd, plan.planId);
  const saved = { ...plan, cwd: path.resolve(cwd), savedAt: new Date().toISOString() };
  writeJsonAtomic(file, saved);
  planCache.set(plan.planId, saved);
  return saved;
}

export function loadBatchPlan(cwd, planId) {
  if (!planId) return null;
  const cached = planCache.get(planId);
  if (cached && (!cwd || path.resolve(cached.cwd) === path.resolve(cwd))) return cached;
  if (!cwd) return null;
  const disk = readJsonRecoverable(planFileOf(cwd, planId));
  if (disk) planCache.set(planId, disk);
  return disk;
}

export function isPlanValid(plan, { maxAgeMs = 30 * 60 * 1000, configFingerprint = null } = {}) {
  if (!plan || !plan.planId) return { ok: false, reason: '计划不存在' };
  const age = Date.now() - Date.parse(plan.updatedAt || plan.createdAt || 0);
  if (Number.isFinite(age) && age > maxAgeMs) return { ok: false, reason: '计划已超过有效期，请重新预览生成' };
  if (configFingerprint && plan.configFingerprint && plan.configFingerprint !== configFingerprint) {
    return { ok: false, reason: '配置或工作流已变更（指纹不一致），请重新预览生成计划' };
  }
  if (plan.validation && !plan.validation.ok) {
    return { ok: false, reason: `计划校验未通过：${(plan.validation.errors || []).join('；')}` };
  }
  return { ok: true };
}

// ───────── 批次清单持久化 ─────────
export function createBatchManifest({
  batchId,
  plan,
  cwd,
  workflow,
  repos = [],
  post = {},
  autoApprove = false,
  dryRun = false,
  inputs = null,
  source = 'manual',
  scheduleId = null,
  scheduleName = null,
  branchMode = 'same',
  continueIndependentOnFailure = false,
  branchPlan = null,
}) {
  const now = new Date().toISOString();
  const id = batchId || `batch-${now.replace(/[:.]/g, '-').slice(0, 19)}-${crypto.randomBytes(3).toString('hex')}`;
  const groups = (plan.groups || []).map((g) => ({
    id: g.id,
    keys: [...g.keys],
    dependsOn: [...(g.dependsOn || [])],
    strong: !!g.strong,
    oversized: !!g.oversized,
    reason: g.reason || '',
    evidence: g.evidence || [],
    externalBlockers: g.externalBlockers || [],
    status: (g.externalBlockers || []).length ? GROUP_STATUS.BLOCKED : GROUP_STATUS.QUEUED,
    publishStatus: PUBLISH_STATUS.PENDING,
    runIds: [],
    jobId: null,
    checkpoint: null,
    commits: [],
    worktrees: {},
    issueOutcomes: {}, // key -> { status: 'fixed'|'unfixed'|'pending'|'unreported'|'flagged'|'already-closed', reason?, verified?, jiraStatus?, decided? }
    // flagged（审核标为需拍板）的单：decided = 'accept'（所在组被接受）| 'release'（批次面板释放）之后不再被后续批次扣留
    postResult: null,
    error: (g.externalBlockers || []).length ? `外部前置单未满足：${g.externalBlockers.map((b) => `${b.key}(${b.status || '?'})`).join('、')}` : null,
  }));

  return {
    schemaVersion: SCHEMA_VERSION,
    batchId: id,
    planId: plan.planId,
    planVersion: plan.version || 1,
    cwd: path.resolve(cwd),
    workflow,
    task: plan.task || '',
    commonRequirements: plan.commonRequirements || plan.task || '',
    filters: plan.filters || {},
    discovery: plan.discovery || null,
    selectedKeys: [...(plan.selectedKeys || [])],
    skipped: plan.skipped || [],
    missingKeys: plan.missingKeys || [],
    issuesMeta: plan.issuesMeta || {}, // key -> 最小元信息，用于提示词和收尾
    configFingerprint: plan.configFingerprint || '',
    groupMode: plan.groupMode || 'auto',
    branchMode,
    semantic: !!plan.semantic,
    continueIndependentOnFailure: !!continueIndependentOnFailure,
    autoApprove: !!autoApprove,
    dryRun: !!dryRun,
    inputs: inputs || null,
    post: normalizePost(post),
    source,
    scheduleId,
    scheduleName,
    repos: repos.map((r) => ({
      id: r.id,
      dir: r.dir,
      commonDir: r.commonDir,
      name: r.name,
      lazy: !!r.lazy,
      baseBranch: r.baseBranch || '',
      baseHead: r.baseHead || '',
      preDirty: r.preDirty || [],
    })),
    branchPlan, // 开跑前的分支检查结果（见 branch-preflight.js）；需求没写分支时为 null
    facts: [],  // 前面的组查明、供后续组直接使用的短事实
    groups,
    touchedFiles: [], // [{ repoId, repoName, path, from?, status, groupId, commit }]
    paused: false,
    pauseReason: '',
    cancelled: false,
    status: 'queued', // queued | running | paused | awaiting-approval | integrating | publishing | complete | failed | stopped
    integration: {
      status: INTEGRATION_STATUS.PENDING,
      command: '',
      worktreeDir: null,
      evidence: [],
      conflicts: [],
      waived: false,
      // 无批次回归命令时跳过门禁：status 记 passed 并置 skipped=true，界面/post.md 标注「未做批次回归」
      skipped: false,
      waiveReason: '',
      unverifiedScope: '',
    },
    publish: {
      status: PUBLISH_STATUS.PENDING,
      repos: {},  // repoId -> { status, branch, commit, pushed, error, uncertain }
      jira: {},   // key -> { status, written, jiraStatus, transitionStatus, error, uncertain }
      notes: [],
    },
    usageRefs: [...(plan.usageRefs || [])],
    pid: process.pid,
    createdAt: now,
    updatedAt: now,
  };
}

export function saveBatchManifest(manifest) {
  if (!manifest?.cwd || !manifest?.batchId) throw new Error('批次清单缺少 cwd 或 batchId');
  manifest.updatedAt = new Date().toISOString();
  const file = batchFileOf(manifest.cwd, manifest.batchId);
  writeJsonAtomic(file, manifest);
  return file;
}

export function loadBatchManifest(cwd, batchId) {
  return readJsonRecoverable(batchFileOf(cwd, batchId));
}

/** 列出指定工作区的所有批次清单（按创建时间倒序） */
export function listBatchManifests(cwd) {
  const root = batchesRoot(cwd);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('_')) continue;
    const m = readJsonRecoverable(path.join(root, ent.name, 'batch.json'));
    if (m && m.batchId) out.push(m);
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/**
 * 启动时重建未完成批次索引：
 * - 若某批次处于 running/integrating/publishing 但其 pid 已退出，将 running 组标为 paused（中断待核对），
 *   不直接从头重跑，等待核对仓库、产物、配置变化与已发生副作用后再恢复。
 */
export function reconcileInterruptedBatches(cwd, { currentPid = process.pid } = {}) {
  const list = listBatchManifests(cwd);
  const unfinished = [];
  for (const m of list) {
    const isTerminal = ['complete', 'stopped'].includes(m.status);
    if (isTerminal) continue;
    const alive = m.pid && m.pid !== currentPid ? pidAlive(m.pid) : (m.pid === currentPid);
    let dirty = false;
    if (!alive) {
      for (const g of m.groups || []) {
        if (g.status === GROUP_STATUS.RUNNING) {
          g.status = GROUP_STATUS.PAUSED;
          g.error = '进程异常中断，组状态待核对后再恢复';
          dirty = true;
        }
      }
      if (['running', 'integrating', 'publishing'].includes(m.status)) {
        m.paused = true;
        m.pauseReason = m.status === 'publishing'
          ? '发布阶段进程中断，恢复前需核对远端提交与 Jira 当前状态'
          : '执行进程已退出，已标记为中断待核对（恢复前将检查仓库状态、提交与产物）';
        if (m.status === 'publishing') m.publish.status = PUBLISH_STATUS.UNCERTAIN;
        m.status = 'paused';
        dirty = true;
      }
      if (dirty) saveBatchManifest(m);
    }
    unfinished.push(m);
  }
  return unfinished;
}

/** 判断一组的前置依赖是否全部已满足（前置组须为 committed 或明确无改动 verified） */
export function checkGroupDependencies(manifest, group) {
  const byId = new Map((manifest.groups || []).map((g) => [g.id, g]));
  const unmet = [];
  for (const depId of group.dependsOn || []) {
    const dep = byId.get(depId);
    if (!dep) {
      unmet.push({ id: depId, reason: '未知前置组' });
      continue;
    }
    const ok = dep.status === GROUP_STATUS.COMMITTED
      || (dep.status === GROUP_STATUS.VERIFIED && dep.checkpoint?.noChangeEvidence);
    if (!ok) {
      unmet.push({ id: depId, status: dep.status, reason: `前置组 ${depId} 当前状态为 ${dep.status}` });
    }
  }
  if ((group.externalBlockers || []).length) {
    for (const ext of group.externalBlockers) {
      if (!ext.satisfied) unmet.push({ id: ext.key, status: ext.status || 'open', reason: `外部前置单 ${ext.key} 未满足` });
    }
  }
  return { ready: unmet.length === 0, unmet };
}
