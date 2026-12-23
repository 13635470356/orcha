// 共用批次编排服务（桌面版/网页版 API、CLI、定时任务三端唯一调度实现）：
// - 服务端计划校验与冻结、执行前 Jira 实时状态复查
// - 全量仓库锁、运行前状态核对、未声明仓库检测
// - 同分支串行（首版）与独立分支 worktree + 依赖提交传播 + 临时集成 worktree（第三阶段）
// - 组间独立会话/runDir、失败暂停与下游阻断、持久化检查点与中断核对恢复
// - 批次级回归门禁（未配置测试命令时跳过并在发布说明标注「未做批次回归」；测试失败可记录依据人工豁免）
// - 执行与发布分离：单组本地提交检查点 → 批次门禁通过 → 推送与精简材料 Jira 幂等回写
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { loadConfig, loadWorkflow } from './config.js';
import * as G from './git.js';
import * as J from './jira.js';
import { killTree } from './proc.js';
import { runLightDraftCall } from './runner.js';
import { getProtectedBranches, pushBatchRepos, publishBatchJira, normalizePost, buildHandoffPayload } from './postrun.js';
import { computeBatchStats } from './stats.js';
import { stripRelatedBlock, loadRelatedIssues, dedupeRelatedIssues, preserveRelatedRun } from './related-issues.js';
import {
  resolveTargetRepos, acquireRepoLocks, persistBlockedRecoveryLocks, inspectRepoLock,
  recoverRepoLock, findUndeclaredRepos, pidAlive,
} from './repo-lock.js';
import {
  GROUP_STATUS, PUBLISH_STATUS, INTEGRATION_STATUS, pendingDecisionGroups,
  batchDirOf, computeConfigFingerprint,
  saveBatchPlan, loadBatchPlan, isPlanValid,
  createBatchManifest, saveBatchManifest, loadBatchManifest, listBatchManifests,
  reconcileInterruptedBatches, checkGroupDependencies,
} from './batch-state.js';
import {
  buildBatchPlan, applyPlanEdits, buildGroupTask, extractFacts, mergeFacts,
  classifyExplicitKeys, parseNaturalFilters, hasNarrowingFilters,
} from './batch.js';
import { parseTaskBranches, prepareTaskBranches, refreshTaskBranches, recheckReadyRepos, describeBranchPlan, versionMismatch } from './branch-preflight.js';

function workflowEditsCode(wf) {
  let edits = false;
  const walk = (steps) => {
    for (const s of steps || []) {
      if (s.mode === 'edit' && !s.docsOnly) edits = true;
      if (s.steps) walk(s.steps);
    }
  };
  walk(wf?.steps);
  return edits;
}

/** 从步骤输出里解析 JSON（容错 markdown code fence） */
function parseJsonOutput(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('模型输出不包含 JSON 对象');
  return JSON.parse(body.slice(start, end + 1));
}

/** 分支无法确定而不启动/不继续：调用方据此区分「需要改需求或分支」与真正的故障 */
function branchError(reason) {
  return Object.assign(new Error(`目标分支无法确定，未启动：${reason}`), { branchBlocked: true });
}

const fixVersionNames = (issue) => (issue?.fixVersions || []).map((v) => v?.name || String(v));

export class BatchOrchestrator {
  /**
   * @param {{ jobs: import('./jobs.js').JobManager, onEvent?: (type, payload) => void }} opts
   */
  constructor({ jobs, onEvent = () => {} }) {
    this.jobs = jobs;
    this.onEvent = onEvent;
    this.activeBatches = new Map(); // batchId -> { manifest, lock, controller, activeJobId }
    this.publishing = new Set(); // 本进程正在补发布的 batchId：发布阶段在内存里持有清单并多次落盘
  }

  emit(type, data) {
    try { this.onEvent(type, data); } catch { /* ignore */ }
  }

  /** 启动时重建指定工作区的未完成批次索引并标记中断的 running 组 */
  rebuildWorkspace(cwd) {
    if (!cwd || !fs.existsSync(cwd)) return [];
    return reconcileInterruptedBatches(cwd);
  }

  /** 阶段 1 & 2：零 JQL 发现 + 分组依赖规划 + 服务端保存计划 */
  async planBatch({
    cwd, workflow, task, commonRequirements = null, inputs = null, post = {},
    groupMode = 'auto', branchMode = 'same', targetGroupSize = 4,
    semantic = false, strongGroups = [], signal = null,
    resolvedVersionId = null, allowKeysOverride = null, pageSize = 50,
    useLightModelForFilter = false,
  }) {
    if (!cwd || !fs.existsSync(cwd)) throw new Error('项目文件夹不存在');
    if (!task?.trim()) throw new Error('请填写需求');
    const cfg = loadConfig();
    const wf = workflow ? loadWorkflow(cwd, workflow) : null;
    const dirs = inputs?.dirs || [];
    const normPost = normalizePost(post);

    const planRunDir = path.join(cwd, '.orcha', 'batches', '_plan-logs', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
    const lightFilterFn = useLightModelForFilter && cfg.main ? async ({ task: t, projects }) => {
      const prompt = [
        '将以下中文需求转换为受控 JSON 筛选对象，禁止输出 JQL，只输出合法 JSON：',
        '允许字段：{"assignee":"currentUser()"或用户名,"projects":["WUYE"],"fixVersion":"版本全名","text":"关键字","onlyBugs":true,"unsupported":"如有无法表达条件在此说明"}',
        `已授权项目前缀：${projects.join(', ')}`,
        `需求：${t}`,
      ].join('\n');
      const r = await runLightDraftCall({ prompt, cfg, cwd, runDir: planRunDir, wf, signal, stepId: '_discover', title: '轻量模型提取筛选条件', stage: 'discover-filter' });
      return { filters: parseJsonOutput(r.out), usageRef: r.call ? { ...r.call, stage: 'discover-filter' } : null };
    } : null;

    const semanticFn = semantic && cfg.main ? async ({ issues, associations, targetGroupSize: sz }) => {
      const prompt = [
        '仅根据以下存在模糊关联候选的 Jira 单子元信息判断是否必须共同修复，输出严格 JSON：',
        '{"groups":[{"id":"sg1","keys":["WUYE-1","WUYE-2"],"evidence":"明确同根因依据","confirmed":false}],"dependencies":[{"from":"WUYE-1","to":"WUYE-2"}]}',
        '注意：同模块不能单独作为共同根因依据；无充分证据时保持独立（confirmed=false）；禁止编造不在清单中的单号。',
        `建议每组上限：${sz}`,
        `单子元信息：${JSON.stringify(issues)}`,
        `关联候选：${JSON.stringify(associations)}`,
      ].join('\n');
      const r = await runLightDraftCall({ prompt, cfg, cwd, runDir: planRunDir, wf, signal, stepId: '_semantic', title: '受控语义辅助分组', stage: 'semantic-group' });
      const parsed = parseJsonOutput(r.out);
      return { ...parsed, usageRef: r.call ? { ...r.call, stage: 'semantic-group' } : null };
    } : null;

    const plan = await buildBatchPlan({
      task, commonRequirements, cwd, workflow: wf?.__file || workflow || '', dirs, cfg, post: normPost,
      groupMode, branchMode, targetGroupSize, semantic, strongGroups, signal,
      onLog: (lvl, text) => this.emit('batch-log', { level: lvl, text }),
      lightFilterFn, semanticFn, resolvedVersionId, allowKeysOverride, pageSize,
    });

    // 之前批次里仍在待拍板清单的单子不再重复规划（否则下一次定时批次会重复修复，并与搁置补丁冲突）
    const manifests = listBatchManifests(cwd).filter((m) => !m.cancelled);
    const heldKeys = new Set(manifests.flatMap((m) => pendingDecisionGroups(m).flatMap((g) => g.keys)));
    // 之前批次里标为需拍板（flagged）的单子同样不再重新规划；该单在 Jira 上状态已变化（已被人工处理）、
    // 所在组被 accept/drop，或在批次面板 releaseFlagged 释放后解除扣留
    for (const m of manifests) {
      for (const g of m.groups || []) {
        for (const [k, o] of Object.entries(g.issueOutcomes || {})) {
          if (o?.status !== 'flagged' || o.decided) continue;
          const nowStatus = plan.issuesMeta?.[k]?.status;
          if (o.jiraStatus && nowStatus && nowStatus !== o.jiraStatus) continue;
          heldKeys.add(k);
        }
      }
    }
    const held = (plan.selectedKeys || []).filter((k) => heldKeys.has(k));
    if (held.length) {
      Object.assign(plan, applyPlanEdits(plan, { selectedKeys: plan.selectedKeys.filter((k) => !heldKeys.has(k)) }));
      plan.heldForDecision = held;
      plan.warnings = [...(plan.warnings || []), `以下单子在之前的批次里待人工拍板，本次不再规划：${held.join('、')}`];
      if (!plan.selectedKeys.length) plan.zeroResult = true;
    }

    // 记录零模型消耗的 REST 发现统计引用
    if (!plan.usageRefs.some((u) => u.stage === 'discover-rest')) {
      plan.usageRefs.push({
        callId: `rest-${plan.planId}`,
        stage: 'discover-rest',
        tool: 'jira-rest',
        ok: !!plan.discovery?.complete,
        tokensIn: 0, tokensCacheRead: 0, tokensOut: 0, tokensTotal: 0,
        costUsd: 0, costSource: 'provider',
        reportedTotal: plan.discovery?.reportedTotal ?? 0,
        uniqueCount: plan.discovery?.uniqueCount ?? 0,
        pages: plan.discovery?.pages ?? 0,
        complete: !!plan.discovery?.complete,
      });
    }

    // 预检查仓库与自动提交约束（供界面展示，不擅自修改用户选项）
    const repoInfo = resolveTargetRepos({ cwd, dirs, workflow: wf });
    plan.repoSummary = {
      cwdIsGit: repoInfo.cwdIsGit,
      repos: repoInfo.repos.map((r) => ({ id: r.id, dir: r.dir, name: r.name, lazy: r.lazy, ...G.inspectRepoState(r.dir) })),
    };
    // 批次各组一律本地提交形成检查点，该字段仅供界面展示，不再产生警告或阻断
    plan.requiresAutoCommit = Boolean(wf && workflowEditsCode(wf));

    return saveBatchPlan(cwd, plan);
  }

  /**
   * 自动拆单入口（运行页 / CLI / 定时任务共用）：判断本次需求应单次运行、按批次运行还是不启动。
   * 判定顺序：Jira 未配置 → 单次；需求里写了目标单号就只按单号处理（1 个 → 单次且不发 Jira 请求，多个 → 只发现这些单号）；
   * 没有目标单号且无收窄条件 → 单次（不发 Jira 请求）；发现失败：401/403 不启动、其余网络错误退回单次；
   * 收窄条件的版本找不到 → 单次 + 告警；零结果 → 不启动；歧义/不完整 → 不启动；仅 1 单 → 单次；超上限 → 不启动；否则启动批次。
   * @returns {Promise<{ kind: 'single', reason: string, warnings: string[] }
   *   | { kind: 'batch', batch: object, keys: string[], warnings: string[] }
   *   | { kind: 'none', reason: string, blocked: boolean, warnings: string[] }>}
   */
  async autoStart({
    cwd, workflow, task, inputs = null, post = {}, autoApprove = false, dryRun = false,
    source = 'manual', scheduleId = null, scheduleName = null, signal = null,
  }) {
    const warnings = [];
    const cfg = loadConfig();
    const { conf, missing } = J.getJiraConfig(cfg);
    // 1) Jira 未配置
    if (missing.length) return { kind: 'single', reason: `Jira 未配置（缺少：${missing.join('、')}），按单次运行`, warnings };

    // 2) / 3) 目标单号与收窄条件：需求里写了单号就按单号处理，没有目标单号时才看收窄条件
    const keyInfo = classifyExplicitKeys(task, conf.projects);
    const nl = parseNaturalFilters(task, conf);
    const narrowing = keyInfo.targetKeys.length === 0 && hasNarrowingFilters(task, nl.filters, conf.projects);
    if (!narrowing && keyInfo.targetKeys.length <= 1) {
      return { kind: 'single', reason: keyInfo.targetKeys.length ? `只有 1 个目标单号（${keyInfo.targetKeys[0]}），按单次运行` : '需求中没有 Jira 收窄条件或多个目标单号，按单次运行', warnings };
    }

    // 4) 发现与规划（同一个规范化 post 传给 planBatch 与 startBatch，保证配置指纹一致）
    const normPost = normalizePost(post);
    let plan;
    try {
      plan = await this.planBatch({ cwd, workflow, task, inputs, post: normPost, groupMode: 'auto', branchMode: 'same', semantic: false, signal });
    } catch (e) {
      if (!(e instanceof J.JiraError) || signal?.aborted) throw e;
      // 5) 401/403 不启动；其余网络错误/超时退回单次运行
      if (e.auth) return { kind: 'none', reason: `Jira 认证失败，未启动：${e.message}`, blocked: true, warnings };
      warnings.push(`Jira 发现失败（${e.message}），已退回单次运行`);
      return { kind: 'single', reason: 'Jira 发现失败，退回单次运行', warnings };
    }
    warnings.push(...new Set(plan.warnings || []));

    // 3b) 收窄条件成立但修复版本找不到：不按歧义阻断，退回单次运行
    if (plan.versionNotFound) {
      if (!warnings.includes(plan.ambiguityReason)) warnings.push(plan.ambiguityReason);
      return { kind: 'single', reason: '未找到需求中的修复版本，按单次运行', warnings };
    }
    // 6) 零结果
    if (plan.zeroResult) return { kind: 'none', reason: '未发现待处理单', blocked: false, warnings };
    // 8) 歧义/不完整（先于单数判断：结果不可信时不按 1 单退回单次）
    if (plan.requiresConfirmation || plan.ambiguous || !plan.discovery?.complete) {
      const why = plan.ambiguityReason || (plan.discovery?.anomalies || []).join('；') || '发现结果不完整或存在歧义';
      return { kind: 'none', reason: `发现结果需人工确认，未启动：${why}`, blocked: true, warnings };
    }
    // 7) 单数判断
    const keys = plan.selectedKeys || [];
    if (keys.length === 1) return { kind: 'single', reason: `只发现 1 个待处理单（${keys[0]}），按单次运行`, warnings };
    const maxIssues = cfg.autoBatchMaxIssues ?? 20;
    if (keys.length > maxIssues) {
      return { kind: 'none', reason: `发现 ${keys.length} 个待处理单，超过自动拆单上限 ${maxIssues}，未启动（请收窄条件）`, blocked: true, warnings };
    }

    // 9) 启动批次
    let batch;
    try {
      batch = await this.startBatch({
        cwd, planId: plan.planId, planVersion: plan.version, workflow, inputs, post: normPost,
        autoApprove, dryRun, source, scheduleId, scheduleName, skipLiveRecheck: true,
      });
    } catch (e) {
      // 分支问题只跳过这一次（分支建好后下次照常跑），定时任务不停用
      if (e.branchBlocked) return { kind: 'none', reason: e.message, blocked: true, skipOnly: true, warnings };
      throw e;
    }
    return { kind: 'batch', batch, keys, warnings };
  }

  /** 预览阶段更新服务端计划（勾选/合并/拆分/调序），重新校验并递增版本 */
  updatePlan(cwd, planId, edits) {
    const plan = loadBatchPlan(cwd, planId);
    if (!plan) throw new Error(`找不到服务端计划 ${planId}`);
    const updated = applyPlanEdits(plan, edits);
    return saveBatchPlan(cwd, updated);
  }

  /** 启动批次：只接受服务端保存的有效计划，获取全部仓库锁，落盘 batch.json 并串行编排执行 */
  async startBatch({
    cwd, planId, planVersion = null, workflow, inputs = null, post = {},
    autoApprove = false, dryRun = false, source = 'manual', scheduleId = null, scheduleName = null,
    branchMode = null, continueIndependentOnFailure = false, integrationTestCmd = null,
    skipLiveRecheck = false, recoverStaleLocks = false,
  }) {
    if (!cwd || !fs.existsSync(cwd)) throw new Error('项目文件夹不存在');
    const plan = loadBatchPlan(cwd, planId);
    if (!plan) throw new Error(`拒绝执行：服务端不存在计划 ${planId}，请先预览生成计划`);
    if (planVersion != null && plan.version !== planVersion) {
      throw new Error(`计划版本已过期（请求 v${planVersion}，当前服务端 v${plan.version}），请刷新预览后确认`);
    }

    const cfg = loadConfig();
    if (!cfg.main && !dryRun) throw new Error('还没有主工具，请先检测工具并设置');
    const wf = loadWorkflow(cwd, workflow || plan.workflow);
    const effectiveBranchMode = branchMode || plan.branchMode || 'same';
    if (!['same', 'isolated'].includes(effectiveBranchMode)) {
      throw new Error(`不支持的分支模式：${effectiveBranchMode}（仅支持 same 或 isolated）`);
    }

    const dirs = inputs?.dirs || [];
    const normPost = normalizePost(post);
    const expectedFp = computeConfigFingerprint(cfg, { workflow: wf.__file, dirs, post: normPost, branchMode: effectiveBranchMode });
    const valid = isPlanValid(plan, { configFingerprint: expectedFp });
    if (!valid.ok) throw new Error(valid.reason);

    // 无人值守仅在发现完整且无歧义时允许入队
    if (autoApprove && (plan.requiresConfirmation || plan.ambiguous || !plan.discovery?.complete)) {
      throw new Error(`无人值守拒绝入队：${plan.ambiguityReason || (plan.warnings || []).join('；') || '发现结果不完整或存在歧义'}`);
    }

    // 预览后复查当前 Jira 状态（防止单子已被他人关闭）
    let effectivePlan = structuredClone(plan);
    const { conf } = J.getJiraConfig(cfg);
    if (!skipLiveRecheck && !dryRun && effectivePlan.selectedKeys.length && conf.baseUrl && conf.user && conf.pass) {
      const live = await J.fetchIssuesMeta(conf, effectivePlan.selectedKeys);
      const closedNow = new Set((live.skippedClosed || []).map((x) => x.key));
      if (closedNow.size) {
        if (!autoApprove) {
          throw new Error(`预览后有单子状态已变化（已关闭：${[...closedNow].join('、')}），请重新预览生成新计划`);
        }
        // 无人值守：在原范围内跳过已关闭单，绝不扩充新单
        const remainKeys = effectivePlan.selectedKeys.filter((k) => !closedNow.has(k));
        effectivePlan = applyPlanEdits(effectivePlan, { selectedKeys: remainKeys });
        effectivePlan.skipped = [...(effectivePlan.skipped || []), ...(live.skippedClosed || [])];
      }
    }

    const batchId = `batch-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${crypto.randomBytes(3).toString('hex')}`;

    // 真正的零结果空批次：记录为空批次并完成，不擅自放宽条件
    if (!effectivePlan.selectedKeys.length) {
      const manifest = createBatchManifest({
        batchId, plan: effectivePlan, cwd, workflow: wf.__file, repos: [],
        post: normPost, autoApprove, dryRun, inputs, source, scheduleId, scheduleName,
        branchMode: effectiveBranchMode, continueIndependentOnFailure,
      });
      manifest.status = 'complete';
      manifest.integration.status = INTEGRATION_STATUS.PASSED;
      manifest.publish.status = PUBLISH_STATUS.COMPLETE;
      manifest.publish.notes.push('筛选条件精准命中 0 个待处理单子，已记录为空批次');
      saveBatchManifest(manifest);
      return this.statusView(manifest);
    }

    // 解析实际仓库集合并按固定顺序获取全部仓库锁
    const { repos: targetRepos } = resolveTargetRepos({ cwd, dirs, workflow: wf });
    if (recoverStaleLocks) {
      for (const r of targetRepos) recoverRepoLock(r.id, { allowBlocked: false });
    }
    const lock = acquireRepoLocks(targetRepos, { owner: 'batch', kind: 'batch', batchId });
    if (!lock.ok) {
      const reasons = [...(lock.conflicts || []), ...(lock.staleLocks || [])].map((x) => x.reason).join('；');
      throw new Error(`无法获取批次所需的全部仓库锁：${reasons}`);
    }

    // 开跑前检查分支（不调用模型）：能确定的自动切换，整体确定不了就不启动
    let branchPlan = null;
    let mismatched = new Map();
    try {
      branchPlan = await prepareTaskBranches({ repos: targetRepos, task: effectivePlan.task, post: normPost, readOnly: dryRun });
      if (branchPlan?.blocked) throw branchError(branchPlan.blocked);
      mismatched = this._findVersionMismatch(effectivePlan, branchPlan);
      if (mismatched.size && effectivePlan.groups.every((g) => mismatched.has(g.id))) {
        throw branchError([...mismatched.values()].join('；'));
      }
    } catch (e) {
      lock.release();
      throw e;
    }

    const repoSnapshots = targetRepos.map((r) => {
      const st = G.inspectRepoState(r.dir);
      return { ...r, baseBranch: st.branch, baseHead: st.head, preDirty: st.dirty };
    });

    const manifest = createBatchManifest({
      batchId, plan: effectivePlan, cwd, workflow: wf.__file, repos: repoSnapshots,
      post: normPost, autoApprove, dryRun, inputs, source, scheduleId, scheduleName,
      branchMode: effectiveBranchMode, continueIndependentOnFailure, branchPlan,
    });
    for (const [gid, reason] of mismatched) this._holdForBranch(manifest, manifest.groups.find((g) => g.id === gid), reason);
    manifest.integration.command = String(integrationTestCmd || wf.batchTestCmd || cfg.batchTestCmd || '').trim();
    manifest.status = 'running';

    // 持久化清单失败则释放锁并拒绝推进队列
    try {
      saveBatchManifest(manifest);
    } catch (e) {
      lock.release();
      throw new Error(`批次清单持久化失败，已中止启动：${e.message}`);
    }

    if (branchPlan) {
      const held = [...mismatched.values()].map((r) => `\n- 本次不处理：${r}`).join('');
      const bad = held || Object.values(branchPlan.repos).some((s) => s.status === 'unavailable');
      // notify：有仓库或单子处理不了时，由界面层弹系统通知
      this.emit('batch-log', { level: bad ? 'warn' : 'info', notify: !!bad, text: `批次 ${batchId} 代码仓库分支：\n${describeBranchPlan(branchPlan)}${held}` });
    }

    const controller = new AbortController();
    const ctx = { manifest, lock, controller, activeJobId: null };
    this.activeBatches.set(batchId, ctx);
    this.emit('batch-update', this.statusView(manifest));

    // 异步运行批次编排循环（保持调用方立即拿到 batchId，同时返回 promise 字段方便 CLI/测试 await）
    const promise = this._runBatchLoop(ctx).finally(() => {
      this.activeBatches.delete(batchId);
    });
    ctx.promise = promise;
    return { ...this.statusView(manifest), _promise: promise };
  }

  /** 修复版本与通用分支对不上的组：Map<组号, 原因> */
  _findVersionMismatch(plan, branchPlan) {
    const out = new Map();
    if (!branchPlan?.branch) return out;
    for (const g of plan.groups) {
      const bad = g.keys.filter((k) => versionMismatch(branchPlan.branch, fixVersionNames(plan.issuesMeta?.[k])));
      if (bad.length) out.set(g.id, bad.map((k) => `${k} 的修复版本是 ${fixVersionNames(plan.issuesMeta[k]).join('、')}，与分支 ${branchPlan.branch} 对不上`).join('；'));
    }
    return out;
  }

  /** 拍板意见里有没有写明要用的分支 */
  _notesBranch(manifest, note) {
    const r = parseTaskBranches(note, manifest.repos.map((x) => x.name));
    return !!r.branch || Object.keys(r.perRepo).length > 0;
  }

  /** 因分支问题直接进入待拍板清单（不调用模型），依赖它的组一并等待 */
  _holdForBranch(manifest, group, reason) {
    group.status = GROUP_STATUS.DEFERRED;
    group.error = reason;
    group.deferred = { at: new Date().toISOString(), kind: 'branch', fromStatus: GROUP_STATUS.QUEUED, reason, runId: null, runDir: null, arbiter: null, parked: [] };
    this._blockWaiting(manifest, group);
  }

  /** 依赖待拍板组的下游组标为等待拍板 */
  _blockWaiting(manifest, group) {
    const reason = `前置组 ${group.id} 待人工拍板`;
    this._blockDownstreamGroups(manifest, group.id, reason);
    for (const g of manifest.groups) if (g.status === GROUP_STATUS.BLOCKED && g.error === reason) g.waitingDecision = group.id;
  }

  /** 续跑/拍板重跑前刷新分支检查结果；新切换的仓库同步更新批次起点。返回无法继续的原因，正常为空串 */
  async _refreshBranches(manifest, targetRepos, { extraText = '', signal } = {}) {
    const next = await refreshTaskBranches(manifest.branchPlan, { repos: targetRepos, task: manifest.task, post: manifest.post, extraText, signal, readOnly: manifest.dryRun });
    if (next?.blocked) return next.blocked;
    manifest.branchPlan = next;
    for (const r of manifest.repos) {
      if (!next?.repos[r.id]?.switched) continue;
      const st = G.inspectRepoState(r.dir);
      Object.assign(r, { baseBranch: st.branch, baseHead: st.head, preDirty: st.dirty });
    }
    return '';
  }

  /** 恢复暂停/中断的批次：核对锁、仓库 HEAD 与已发生副作用，从断点继续 */
  async resumeBatch(cwd, batchId, { recoverStale = false, adopt = false, autoApprove = null, integrationTestCmd = null } = {}) {
    if (this.activeBatches.has(batchId)) throw new Error(`批次 ${batchId} 正在运行中`);
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次清单 ${batchId}`);
    if (manifest.status === 'complete') return this.statusView(manifest);
    manifest.post = normalizePost(manifest.post); // 兼容旧清单的 commit 字段

    // 若全部组已提交且门禁已通过/豁免，仅发布未完成，则直接走补发布
    const allGroupsReady = manifest.groups.every((g) => g.status === GROUP_STATUS.COMMITTED || (g.status === GROUP_STATUS.VERIFIED && g.checkpoint?.noChangeEvidence));
    const gatePassed = [INTEGRATION_STATUS.PASSED, INTEGRATION_STATUS.WAIVED].includes(manifest.integration?.status);
    if (allGroupsReady && gatePassed && manifest.publish?.status !== PUBLISH_STATUS.COMPLETE) {
      return this.publishBatch(cwd, batchId);
    }

    const cfg = loadConfig();
    const wf = loadWorkflow(cwd, manifest.workflow);
    if (autoApprove != null) manifest.autoApprove = !!autoApprove;
    if (integrationTestCmd != null) manifest.integration.command = String(integrationTestCmd).trim();

    // 重新解析仓库集合并核实/恢复锁
    const { repos: targetRepos } = resolveTargetRepos({ cwd, dirs: manifest.inputs?.dirs || [], workflow: wf });
    const wasBlocked = targetRepos.some((r) => inspectRepoLock(r.id).blocked);
    for (const r of targetRepos) {
      recoverRepoLock(r.id, { allowBlocked: true, expectedBatchId: batchId });
      if (recoverStale) recoverRepoLock(r.id, { allowBlocked: false });
    }
    const lock = acquireRepoLocks(targetRepos, { owner: 'batch', kind: 'batch', batchId });
    if (!lock.ok) {
      const reasons = [...(lock.conflicts || []), ...(lock.staleLocks || [])].map((x) => x.reason).join('；');
      throw new Error(`恢复前无法获取仓库锁：${reasons}`);
    }

    // 分支检查要访问远端，先登记为活动批次，期间的取消、拍板、归档才能看到它
    const controller = new AbortController();
    const ctx = { manifest, lock, controller, activeJobId: null };
    this.activeBatches.set(batchId, ctx);
    try {
      const blocked = await this._refreshBranches(manifest, targetRepos, { signal: controller.signal });
      if (controller.signal.aborted) throw new Error('已停止');
      if (blocked) throw branchError(blocked);
    } catch (e) {
      this.activeBatches.delete(batchId);
      // 恢复前就被阻断的仓库可能留有未提交改动，检查没通过时继续阻断，不能放给其它任务
      if (wasBlocked && !manifest.cancelled) persistBlockedRecoveryLocks(lock.lockToken, { reason: manifest.pauseReason || e.message, batchId });
      else lock.release();
      throw e;
    }

    // 核对仓库分支与运行中异常：将被中断/暂停/失败的组重新置为可恢复状态
    manifest.paused = false;
    manifest.pauseReason = '';
    manifest.cancelled = false;
    delete manifest.archived; // 已归档的批次恢复执行后重新显示在面板上
    manifest.pid = process.pid;
    manifest.status = 'running';
    for (const g of manifest.groups) {
      if ([GROUP_STATUS.PAUSED, GROUP_STATUS.FAILED, GROUP_STATUS.STOPPED, GROUP_STATUS.AWAITING_APPROVAL].includes(g.status)) {
        g.status = GROUP_STATUS.QUEUED;
        g.resumeHint = g.runIds.length ? { runId: g.runIds.at(-1), adopt: !!adopt } : null;
        g.error = null;
      } else if (g.status === GROUP_STATUS.BLOCKED && !g.waitingDecision && !(g.externalBlockers || []).some((b) => !b.satisfied)) {
        g.status = GROUP_STATUS.QUEUED;
        g.error = null;
      }
    }
    try {
      saveBatchManifest(manifest);
    } catch (e) {
      this.activeBatches.delete(batchId);
      lock.release();
      throw e;
    }
    this.emit('batch-update', this.statusView(manifest));

    const promise = this._runBatchLoop(ctx).finally(() => {
      this.activeBatches.delete(batchId);
    });
    ctx.promise = promise;
    return { ...this.statusView(manifest), _promise: promise };
  }

  /** 取消批次：停止当前活跃组，将未执行组标为 stopped 并持久化，绝不删除已提交成果 */
  cancelBatch(cwd, batchId) {
    const active = this.activeBatches.get(batchId);
    const manifest = active?.manifest || loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次 ${batchId}`);
    // 其它进程正在跑的批次收不到停止信号，只改清单会让它继续改代码并把清单写回来
    if (!active && this._isBusy(manifest)) throw new Error(`批次 ${batchId} 正由${this.publishing.has(batchId) ? '本进程发布' : `另一个进程（pid=${manifest.pid}）执行或发布`}，请在原来的窗口取消，或等它结束`);
    manifest.cancelled = true;
    manifest.paused = false;
    manifest.pauseReason = '用户已取消批次（已提交的组成果已保留）';
    if (active) {
      active.controller.abort('user-stop');
      if (active.activeJobId) this.jobs.stop(active.activeJobId, 'user-stop');
    }
    for (const g of manifest.groups) {
      if ([GROUP_STATUS.QUEUED, GROUP_STATUS.PAUSED, GROUP_STATUS.BLOCKED].includes(g.status)) {
        g.status = GROUP_STATUS.STOPPED;
      }
    }
    manifest.status = 'stopped';
    saveBatchManifest(manifest);
    if (active?.lock) active.lock.release();
    else {
      for (const r of manifest.repos || []) recoverRepoLock(r.id, { allowBlocked: true, expectedBatchId: batchId });
    }
    this.emit('batch-update', this.statusView(manifest));
    return this.statusView(manifest);
  }

  /** 人工豁免批次回归门禁（回归命令失败但已人工核实等场景，必须记录依据与未验证范围） */
  async waiveIntegration(cwd, batchId, { reason, unverifiedScope = '', autoPublish = false } = {}) {
    if (!String(reason || '').trim()) throw new Error('人工豁免必须填写明确依据（reason）');
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次 ${batchId}`);
    manifest.integration.status = INTEGRATION_STATUS.WAIVED;
    manifest.integration.waived = true;
    manifest.integration.waiveReason = String(reason).trim();
    manifest.integration.unverifiedScope = String(unverifiedScope || '未运行自动化集成回归').trim();
    manifest.integration.waivedAt = new Date().toISOString();
    manifest.paused = false;
    manifest.pauseReason = '';
    delete manifest.archived; // 已归档的批次重新操作后回到面板，避免失败了看不到
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
    if (autoPublish) return this.publishBatch(cwd, batchId);
    return this.statusView(manifest);
  }

  /** 单独触发或断点续跑批次发布阶段（推送 + Jira 回写与流转，只执行未完成项） */
  async publishBatch(cwd, batchId, { signal = null } = {}) {
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次 ${batchId}`);
    if (![INTEGRATION_STATUS.PASSED, INTEGRATION_STATUS.WAIVED].includes(manifest.integration?.status)) {
      throw new Error(`批次集成门禁尚未通过（当前：${manifest.integration?.status}），禁止发布`);
    }
    manifest.post = normalizePost(manifest.post); // 兼容旧清单的 commit 字段
    const cfg = loadConfig();
    const wf = loadWorkflow(cwd, manifest.workflow);
    const { repos: targetRepos } = resolveTargetRepos({ cwd, dirs: manifest.inputs?.dirs || [], workflow: wf });
    for (const r of targetRepos) recoverRepoLock(r.id, { allowBlocked: true, expectedBatchId: batchId });
    const lock = acquireRepoLocks(targetRepos, { owner: 'batch-publish', kind: 'batch', batchId });
    if (!lock.ok) {
      const reasons = [...(lock.conflicts || []), ...(lock.staleLocks || [])].map((x) => x.reason).join('；');
      throw new Error(`发布前无法获取仓库锁：${reasons}`);
    }
    delete manifest.archived; // 已归档的批次补发布后回到面板，避免发布失败了看不到
    this.publishing.add(batchId);
    try {
      await this._runPublishStage(manifest, cfg, wf, signal);
      return this.statusView(manifest);
    } finally {
      this.publishing.delete(batchId);
      if (['complete', 'done-partial'].includes(manifest.status)) lock.release();
      else persistBlockedRecoveryLocks(lock.lockToken, { reason: manifest.pauseReason || '发布未完全成功，等待核对补跑', batchId });
    }
  }

  getBatchStatus(cwd, batchId) {
    const active = this.activeBatches.get(batchId);
    const m = active?.manifest || loadBatchManifest(cwd, batchId);
    return m ? this.statusView(m) : null;
  }

  listBatches(cwd) {
    return listBatchManifests(cwd).map((m) => this.statusView(m));
  }

  statusView(manifest) {
    const usage = computeBatchStats(manifest.batchId, { extraRefs: manifest.usageRefs || [] });
    // 需拍板单（审核标为 flagged 的单，含已拍板的）：供批次面板展示与释放；decided = accept | release
    const flaggedIssues = manifest.groups.flatMap((g) => g.keys
      .filter((k) => g.issueOutcomes?.[k]?.status === 'flagged')
      .map((k) => ({ key: k, groupId: g.id, reason: g.issueOutcomes[k].reason || '', decided: g.issueOutcomes[k].decided || '' })));
    // 各组审核记录的关联问题（非本次引入，不影响批次完成）：供批次面板逐条拍板
    const relatedIssues = manifest.groups.flatMap((g) => dedupeRelatedIssues(g.runIds
      .flatMap((runId) => loadRelatedIssues(path.join(manifest.cwd, '.orcha', 'runs', runId)).map((x) => ({ ...x, runId, groupId: g.id })))));
    return {
      ...manifest, usage, relatedIssues, pendingDecisions: pendingDecisionGroups(manifest).map((g) => g.id), flaggedIssues,
      archiveBlock: this._archiveBlock(manifest), deleteBlock: this._deleteBlock(manifest), // 不能归档/删除的原因，空串表示可以
    };
  }

  /** 批次是否正在执行或发布：本进程看运行与补发布登记，其它进程看清单状态且该进程仍在 */
  _isBusy(manifest) {
    const busy = ['running', 'integrating', 'publishing'].includes(manifest.status);
    return this.activeBatches.has(manifest.batchId) || this.publishing.has(manifest.batchId)
      || (busy && manifest.pid !== process.pid && pidAlive(manifest.pid));
  }

  /** 不能归档的原因：只有已完成/已停止的批次能归档，未了结的批次继续留在面板上 */
  _archiveBlock(manifest) {
    if (this._isBusy(manifest)) return '批次正在执行或发布中';
    if (manifest.status === 'done-partial') return '还有待拍板的组，请先接受、重跑或放弃';
    if (!['complete', 'stopped'].includes(manifest.status)) return '批次还没有结束，请先恢复执行或取消';
    return '';
  }

  /** 不能删除的原因：先归档才能删；未拍板的需拍板单靠清单扣留，删掉会让之后的批次重复修复 */
  _deleteBlock(manifest) {
    if (!manifest.archived) return '请先归档再删除';
    const blocked = this._archiveBlock(manifest);
    if (blocked) return blocked;
    const undecided = manifest.cancelled ? [] : manifest.groups.flatMap((g) => g.keys.filter((k) => g.issueOutcomes?.[k]?.status === 'flagged' && !g.issueOutcomes[k].decided));
    if (undecided.length) return `需拍板单 ${undecided.join('、')} 还没有处理，请先释放`;
    const wtRoot = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'worktrees');
    // 正常清理后会留下空的 <组>/ 目录，只有里面还有仓库工作目录才算残留
    if (fs.existsSync(wtRoot) && fs.readdirSync(wtRoot, { withFileTypes: true }).some((d) => !d.isDirectory() || fs.readdirSync(path.join(wtRoot, d.name)).length)) return `还保留着独立分支工作目录，可能有未合回的改动，请先人工处理：${wtRoot}`;
    return '';
  }

  _loadManifest(cwd, batchId) {
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest || manifest.batchId !== batchId) throw new Error(`找不到批次清单 ${batchId}`);
    return manifest;
  }

  /** 归档 / 取消归档：只改显示标记，清单、补丁与需拍板单的扣留都不变。返回 statusView */
  setArchived(cwd, batchId, archived) {
    const manifest = this._loadManifest(cwd, batchId);
    const blocked = archived ? this._archiveBlock(manifest) : '';
    if (blocked) throw new Error(`批次 ${batchId} 不能归档：${blocked}`);
    if (archived) manifest.archived = new Date().toISOString();
    else delete manifest.archived;
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
    return this.statusView(manifest);
  }

  /** 归档全部已结束（已完成/已停止）的批次，返回归档的批次 id */
  archiveFinished(cwd) {
    const ids = listBatchManifests(cwd).filter((m) => !m.archived && !this._archiveBlock(m)).map((m) => m.batchId);
    for (const id of ids) this.setArchived(cwd, id, true);
    return ids;
  }

  /** 永久删除已归档的批次：批次目录（清单、搁置补丁、分组分析记录）与搁置快照引用；不动运行记录、代码提交和 Token 统计 */
  deleteBatch(cwd, batchId) {
    const manifest = this._loadManifest(cwd, batchId);
    const blocked = this._deleteBlock(manifest);
    if (blocked) throw new Error(`批次 ${batchId} 不能删除：${blocked}`);
    for (const repo of manifest.repos || []) {
      if (!fs.existsSync(repo.dir)) continue;
      const refs = G.git(repo.dir, ['for-each-ref', '--format=%(refname)', `refs/orcha/parked/${batchId}/`]).out.split('\n').filter(Boolean);
      for (const ref of refs) G.git(repo.dir, ['update-ref', '-d', ref]);
    }
    fs.rmSync(batchDirOf(cwd, batchId), { recursive: true, force: true });
    return { batchId, deleted: true };
  }

  /**
   * 释放需拍板的单子：已提交组里被审核标为需拍板（flagged）的单不在待拍板清单里，没法对组 accept/drop，
   * 而 Jira 上只加评论不改状态时它又不会自动解除扣留。人工核对后在这里释放，之后的批次规划不再扣留它；
   * 已提交的代码不变，尚未送达的「待人工确认」评论也不再发送。待拍板清单里的组仍由 decideGroup 处理；
   * 批次执行中/发布中不能释放（改动会被内存里的清单覆盖）。返回 statusView。
   */
  releaseFlagged(cwd, batchId, key) {
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次清单 ${batchId}`);
    // 执行中/发布中的批次在内存里持有清单并多次落盘，这时释放会被覆盖：本进程看运行与补发布登记，
    // 其它进程（如命令行里正在跑的批次）看清单状态且该进程仍在
    if (this._isBusy(manifest)) {
      throw new Error(`批次 ${batchId} 正在执行或发布中，请等它结束后再释放`);
    }
    const target = String(key || '').trim().toUpperCase();
    const group = manifest.groups.find((g) => g.keys.includes(target));
    const outcome = group?.issueOutcomes?.[target];
    if (outcome?.status !== 'flagged') throw new Error(`批次 ${batchId} 里没有需拍板单 ${target}`);
    if (pendingDecisionGroups(manifest).includes(group)) throw new Error(`单子 ${target} 所在的组 ${group.id} 在待拍板清单里，请对该组接受 / 重跑 / 放弃`);
    if (outcome.decided) throw new Error(`单子 ${target} 已${outcome.decided === 'release' ? '释放' : '接受'}，不需要重复操作`);
    outcome.decided = 'release';
    group.decisions = [...(group.decisions || []), { action: 'release', key: target, at: new Date().toISOString() }];
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
    return this.statusView(manifest);
  }

  // ───────── 核心串行执行闭环 ─────────

  async _runBatchLoop(ctx) {
    const { manifest, lock, controller } = ctx;
    const cfg = loadConfig();
    const wf = loadWorkflow(manifest.cwd, manifest.workflow);
    const declaredIds = new Set((manifest.repos || []).map((r) => r.id));
    let keepBlockedLock = false;

    try {
      for (const group of manifest.groups) {
        if (manifest.cancelled || controller.signal.aborted) break;
        if (group.status === GROUP_STATUS.COMMITTED || (group.status === GROUP_STATUS.VERIFIED && group.checkpoint?.noChangeEvidence)) {
          continue;
        }
        if (group.status === GROUP_STATUS.BLOCKED) continue;
        // 待拍板/已放弃的组由 decideGroup 处理，主循环不再执行
        if (group.status === GROUP_STATUS.DEFERRED || group.status === GROUP_STATUS.DROPPED) continue;

        // 1) 校验依赖是否全部满足
        const depCheck = checkGroupDependencies(manifest, group);
        if (!depCheck.ready) {
          group.status = GROUP_STATUS.BLOCKED;
          group.error = depCheck.unmet.map((u) => u.reason).join('；');
          // 前置组在待拍板清单里：本组随之进入待拍板清单，不算批次失败
          const waitDep = depCheck.unmet.map((u) => manifest.groups.find((g) => g.id === u.id)).find((g) => g && (g.status === GROUP_STATUS.DEFERRED || g.waitingDecision));
          if (waitDep) group.waitingDecision = waitDep.waitingDecision || waitDep.id;
          saveBatchManifest(manifest);
          this.emit('batch-update', this.statusView(manifest));
          continue;
        }

        // 2) 检查是否存在未声明的新仓库，绝不在无锁仓库修改
        const undeclared = findUndeclaredRepos(declaredIds, [manifest.cwd, ...(manifest.inputs?.dirs || [])]);
        if (undeclared.length) {
          manifest.paused = true;
          manifest.pauseReason = `检测到未声明的 git 仓库（${undeclared.map((u) => u.name).join('、')}），已暂停并等待重新规划锁集合`;
          manifest.status = 'paused';
          group.status = GROUP_STATUS.PAUSED;
          saveBatchManifest(manifest);
          keepBlockedLock = true;
          break;
        }

        // 3) 执行前复查本组 Jira 状态：如本组全部单子已被他人关闭，无需消耗模型直接记录依据
        const { conf } = J.getJiraConfig(cfg);
        if (!manifest.dryRun && conf.baseUrl && conf.user && conf.pass) {
          try {
            const live = await J.fetchIssuesMeta({ ...conf, signal: controller.signal }, group.keys);
            if (!live.openIssues.length && live.skippedClosed.length === group.keys.length) {
              group.status = GROUP_STATUS.VERIFIED;
              group.checkpoint = {
                at: new Date().toISOString(),
                noChangeEvidence: `执行前复查 Jira 状态均已关闭（${live.skippedClosed.map((x) => `${x.key}:${x.status}`).join('、')}）`,
              };
              for (const sc of live.skippedClosed) {
                group.issueOutcomes[sc.key] = { status: 'already-closed', reason: sc.reason, verified: true };
              }
              saveBatchManifest(manifest);
              this.emit('batch-update', this.statusView(manifest));
              continue;
            }
          } catch (e) {
            if (e.auth) {
              manifest.paused = true;
              manifest.pauseReason = `Jira 认证失败：${e.message}`;
              manifest.status = 'paused';
              group.status = GROUP_STATUS.PAUSED;
              saveBatchManifest(manifest);
              keepBlockedLock = true;
              break;
            }
          }
        }

        // 4) 准备执行目录（同分支模式直接用原工作区；独立分支模式从 baseHead 建 worktree 并传播前置依赖提交）
        let runCwd = manifest.cwd;
        let runInputs = manifest.inputs ? structuredClone(manifest.inputs) : { files: [], links: [], dirs: [] };
        let isolatedMap = null;
        // 独立分支模式在首次集成合回目标分支后（拍板后续跑），剩余组直接在原工作区执行，避免从旧 baseHead 派生再重复集成
        if (manifest.branchMode === 'isolated' && !manifest.dryRun && !manifest.integration?.mergedHeads) {
          const prep = this._prepareIsolatedGroupWorktrees(manifest, group);
          if (!prep.ok) {
            group.status = GROUP_STATUS.BLOCKED;
            group.error = prep.error;
            manifest.paused = true;
            manifest.pauseReason = prep.error;
            manifest.status = 'paused';
            saveBatchManifest(manifest);
            keepBlockedLock = true;
            break;
          }
          isolatedMap = prep.map;
          runCwd = prep.runCwd;
          runInputs = { ...(runInputs || {}), dirs: prep.runDirs };
        }

        // 5) 构造本组独立任务指令（不注入前组输出/摘要/diff）
        const groupIssues = group.keys.map((k) => manifest.issuesMeta?.[k] || { key: k, summary: '' });
        const analysisDir = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'groups', group.id, 'analysis');
        fs.mkdirSync(analysisDir, { recursive: true });
        const branchNotes = manifest.dryRun ? [] : recheckReadyRepos(manifest.branchPlan);
        manifest.publish.notes.push(...branchNotes.map((n) => `[分支] ${group.id} 执行前：${n}`));
        const groupTask = buildGroupTask(manifest.commonRequirements, groupIssues, {
          groupId: group.id,
          batchId: manifest.batchId,
          analysisDir,
          branchText: describeBranchPlan(manifest.branchPlan),
          facts: manifest.facts,
        });

        group.status = GROUP_STATUS.RUNNING;
        group.error = null;
        saveBatchManifest(manifest);
        this.emit('batch-update', this.statusView(manifest));

        // 6) 通过共用 JobManager 启动本组独立 Job（独立 runDir、新 CLI 会话、不跨组 resume）
        const groupPost = {
          ...manifest.post,
          push: false, // 组内仅本地提交检查点，推送与 Jira 回写延后到批次门禁通过后统一发布
          jira: false,
          autoBranch: manifest.branchMode === 'isolated' ? false : manifest.post?.autoBranch,
        };
        const resumeSpec = group.resumeHint?.runId ? { runId: group.resumeHint.runId, adopt: !!group.resumeHint.adopt } : null;
        group.resumeHint = null;

        const jobResult = await this._runGroupJob(ctx, {
          cwd: runCwd,
          workflow: manifest.workflow,
          task: groupTask,
          inputs: runInputs,
          dryRun: manifest.dryRun,
          autoApprove: manifest.autoApprove,
          post: groupPost,
          source: manifest.source,
          scheduleId: manifest.scheduleId,
          scheduleName: manifest.scheduleName ? `${manifest.scheduleName} · ${group.id}` : `批次 ${manifest.batchId.slice(-6)} · ${group.id}`,
          resume: resumeSpec,
          batch: {
            batchId: manifest.batchId,
            groupId: group.id,
            whitelistKeys: group.keys,
            priorTouchedFiles: manifest.branchMode === 'same' ? manifest.touchedFiles : [],
            commitOnly: !manifest.dryRun,
            branchPlan: manifest.branchPlan,
            isolated: !!isolatedMap,
            attemptId: `${group.id}-${group.runIds.length + 1}`,
          },
          batchLockToken: lock.lockToken,
        });

        this._applyGroupResult(manifest, group, jobResult, isolatedMap);

        // 8a) 无人值守：待拍板/失败的组改为搁置（改动另存补丁并还原工作区），下游依赖组进入待拍板清单，继续执行后续独立组
        // 组内已有部分仓库提交成功（多仓库提交失败一半等）时不搁置：已提交的改动没法另存补丁，按原规则暂停整批交人核对
        const strayCommits = (jobResult.postResult?.commit || []).some((c) => c.commit);
        // 因分支问题停下的组有人值守时也只搁置这一组
        if ((manifest.autoApprove || jobResult.branchBlocked) && !manifest.dryRun && !manifest.cancelled && !controller.signal.aborted && !strayCommits
          && [GROUP_STATUS.AWAITING_APPROVAL, GROUP_STATUS.FAILED].includes(group.status)) {
          const parked = this._deferGroup(manifest, group, jobResult);
          if (parked.ok) {
            saveBatchManifest(manifest);
            this.emit('batch-update', this.statusView(manifest));
            continue;
          }
          group.error = `${group.error || ''}；搁置改动失败（${parked.error}），按原规则暂停整批`;
        }

        saveBatchManifest(manifest);
        this.emit('batch-update', this.statusView(manifest));

        // 8) 失败/暂停/待拍板处理：首版默认暂停整批后续组，并将下游依赖组标为 blocked
        const groupFailed = ![GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED].includes(group.status);
        if (groupFailed) {
          this._blockDownstreamGroups(manifest, group.id, `前置组 ${group.id} 状态为 ${group.status}`);
          if (!manifest.continueIndependentOnFailure || group.status === GROUP_STATUS.STOPPED || group.status === GROUP_STATUS.AWAITING_APPROVAL || group.status === GROUP_STATUS.PAUSED) {
            manifest.paused = true;
            manifest.pauseReason = `组 ${group.id}（${group.keys.join('、')}）状态为 ${group.status}：${group.error || '需人工核对'}`;
            manifest.status = group.status === GROUP_STATUS.AWAITING_APPROVAL ? 'awaiting-approval' : (manifest.cancelled ? 'stopped' : 'paused');
            saveBatchManifest(manifest);
            keepBlockedLock = true;
            break;
          }
          // 第二阶段可选继续无依赖独立组：必须先核实全部仓库工作区干净且无未归属改动
          const dirtyRepos = (manifest.repos || []).filter((r) => {
            const st = G.inspectRepoState(r.dir);
            const pre = new Set(r.preDirty || []);
            return st.dirty.some((f) => !pre.has(f));
          });
          if (dirtyRepos.length) {
            manifest.paused = true;
            manifest.pauseReason = `组 ${group.id} 失败且仓库 ${dirtyRepos.map((r) => r.name).join('、')} 存在未提交改动，已暂停禁止继续独立组`;
            manifest.status = 'paused';
            saveBatchManifest(manifest);
            keepBlockedLock = true;
            break;
          }
        }
      }

      // 若被暂停或取消，不进入集成门禁与发布阶段
      if (manifest.cancelled || manifest.paused) {
        this.emit('batch-update', this.statusView(manifest));
        return this.statusView(manifest);
      }

      // 若仍有失败或阻断组（例如开启 continueIndependentOnFailure 跑完了独立组），不认定全批通过；待拍板清单里的组不算失败
      const hasIncomplete = manifest.groups.some((g) => ![GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED, GROUP_STATUS.DEFERRED, GROUP_STATUS.DROPPED].includes(g.status)
        && !(g.status === GROUP_STATUS.BLOCKED && g.waitingDecision));
      if (hasIncomplete) {
        manifest.paused = true;
        manifest.pauseReason = '存在失败或被阻断的分组，全批未达到集成与发布条件';
        manifest.status = 'paused';
        saveBatchManifest(manifest);
        keepBlockedLock = true;
        this.emit('batch-update', this.statusView(manifest));
        return this.statusView(manifest);
      }

      // 全部组都在待拍板清单里（或无提交）：没有可集成发布的内容，直接以 done-partial 结束等待拍板
      const pending = pendingDecisionGroups(manifest);
      if (pending.length && !manifest.groups.some((g) => g.commits?.length)) {
        this._finishWithDecisions(manifest);
        return this.statusView(manifest);
      }

      // ───────── 阶段 4：批次集成回归门禁 ─────────
      manifest.status = 'integrating';
      manifest.integration.status = INTEGRATION_STATUS.RUNNING;
      saveBatchManifest(manifest);
      this.emit('batch-update', this.statusView(manifest));

      const integOk = await this._runIntegrationGate(manifest, controller.signal);
      saveBatchManifest(manifest);
      this.emit('batch-update', this.statusView(manifest));

      if (!integOk) {
        manifest.paused = true;
        manifest.status = 'failed';
        manifest.pauseReason = '批次集成回归门禁未通过，已阻止推送和 Jira 发布（可修复后续跑，或记录依据人工豁免）';
        saveBatchManifest(manifest);
        keepBlockedLock = true;
        this.emit('batch-update', this.statusView(manifest));
        return this.statusView(manifest);
      }

      // ───────── 阶段 5：发布收尾（推送 + Jira 回写与流转） ─────────
      await this._runPublishStage(manifest, cfg, wf, controller.signal);
      if (!['complete', 'done-partial'].includes(manifest.status)) keepBlockedLock = true;
      return this.statusView(manifest);
    } catch (e) {
      manifest.paused = true;
      manifest.status = controller.signal.aborted ? 'stopped' : 'failed';
      manifest.pauseReason = e.message;
      saveBatchManifest(manifest);
      keepBlockedLock = !controller.signal.aborted;
      this.emit('batch-update', this.statusView(manifest));
      return this.statusView(manifest);
    } finally {
      if (keepBlockedLock && !manifest.dryRun) {
        persistBlockedRecoveryLocks(lock.lockToken, { reason: manifest.pauseReason || '批次暂停等待核对', batchId: manifest.batchId });
      } else {
        lock.release();
      }
    }
  }

  /**
   * 无人值守搁置一组：把本组在各仓库（独立分支模式为本组 worktree）的改动另存为补丁 + 快照 ref，再还原这些文件，
   * 让后续组在干净工作区上继续；记录仲裁意见供批次结束后人工拍板。返回 { ok, error }
   */
  _deferGroup(manifest, group, jobResult) {
    // 每次搁置单独编号（拍板重跑失败会再次搁置），不覆盖上一次的补丁与 ref
    const attempt = (group.parkCount || 0) + 1;
    group.parkCount = attempt;
    const parkDir = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'groups', group.id, 'parked', String(attempt));
    const parked = [];
    try {
      for (const repo of manifest.repos || []) {
        // 独立分支模式在本组 worktree 里执行；首次集成合回后 worktree 已清理、组改在原工作区执行
        const wt = group.worktrees?.[repo.id];
        const useWt = !!(wt?.dir && fs.existsSync(wt.dir));
        const runDir = useWt ? wt.dir : repo.dir;
        if (!fs.existsSync(runDir)) continue;
        const pre = new Set(useWt ? [] : (repo.preDirty || []));
        const files = G.inspectRepoState(runDir).dirty.filter((f) => !pre.has(f));
        if (!files.length) continue;
        const safeName = String(repo.name || repo.id).replace(/[^\w.-]+/g, '_');
        const r = G.parkFiles(runDir, files, {
          ref: `refs/orcha/parked/${manifest.batchId}/${group.id}/${attempt}/${safeName}`,
          patchFile: path.join(parkDir, `${safeName}.patch`),
        });
        parked.push({ repoId: repo.id, repo: repo.name, dir: repo.dir, files: r.files, patchFile: r.patchFile, snap: r.snap });
      }
    } catch (e) {
      const done = parked.map((p) => `${p.repo}：${p.patchFile}`).join('；');
      return { ok: false, error: `${e.message}${done ? `（已另存并还原的仓库：${done}）` : ''}` };
    }
    let arbiter = null;
    try {
      const run = JSON.parse(fs.readFileSync(path.join(jobResult.runDir, 'run.json'), 'utf8'));
      if (run.arbiter) arbiter = { verdict: run.arbiter.verdict, tool: run.arbiter.tool, reason: run.arbiter.reason || '', blockers: String(run.arbiter.blockers || '').slice(0, 3000) };
    } catch { /* 没有运行记录或解析失败时只记录原因 */ }
    group.deferred = {
      at: new Date().toISOString(), ...(jobResult.branchBlocked ? { kind: 'branch' } : {}), fromStatus: group.status, reason: group.error || '',
      runId: group.runIds.at(-1) || null, runDir: jobResult.runDir || null, arbiter, parked,
    };
    group.status = GROUP_STATUS.DEFERRED;
    this._blockWaiting(manifest, group);
    return { ok: true };
  }

  /** 其余组已完成（或无可发布内容），只剩待拍板清单：以 done-partial 结束，释放并发与仓库锁 */
  _finishWithDecisions(manifest) {
    const pending = pendingDecisionGroups(manifest);
    manifest.status = 'done-partial';
    manifest.paused = false;
    manifest.pauseReason = '';
    manifest.decisionNote = `${pending.length} 组待人工拍板：${pending.map((g) => `${g.id}[${g.keys.join('、')}]`).join('；')}`;
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
  }

  /**
   * 批次结束后对待拍板的组拍板：
   * - accept：恢复搁置的改动并提交，随后统一走回归门禁与发布（已发布部分幂等跳过）
   * - rerun：带拍板意见与搁置补丁，在原工作区有人值守重跑本组，通过后同上
   * - drop：放弃本组，单子标为未修复，不回写 Jira
   * accept/rerun 成功后会解除等待本组的下游组并继续执行它们。返回 statusView（异步部分带 _promise）
   */
  async decideGroup(cwd, batchId, groupId, { action, note = '' } = {}) {
    // 补发布期间同样在内存里持有清单并多次落盘，这时拍板会被覆盖，一并拒绝
    if (this.activeBatches.has(batchId) || this.publishing.has(batchId)) throw new Error(`批次 ${batchId} 正在运行或发布中，请等它结束后再拍板`);
    if (!['accept', 'rerun', 'drop'].includes(action)) throw new Error(`不支持的拍板动作：${action}（仅支持 accept / rerun / drop）`);
    const manifest = loadBatchManifest(cwd, batchId);
    if (!manifest) throw new Error(`找不到批次清单 ${batchId}`);
    if (manifest.cancelled) throw new Error(`批次 ${batchId} 已取消，不能再拍板；如需继续请重新规划这些单子`);
    manifest.post = normalizePost(manifest.post); // 兼容旧清单的 commit 字段
    const group = manifest.groups.find((g) => g.id === groupId);
    if (!group) throw new Error(`批次里没有组 ${groupId}`);
    if (!pendingDecisionGroups(manifest).includes(group)) throw new Error(`组 ${groupId} 当前状态为 ${group.status}，不在待拍板清单里`);
    if (action === 'accept' && group.deferred?.kind === 'branch' && !group.deferred.parked?.length) throw new Error(`组 ${groupId} 因分支问题没有执行，没有可接受的改动，请填写分支后重跑或放弃`);
    if (action === 'accept' && group.status !== GROUP_STATUS.DEFERRED) throw new Error(`组 ${groupId} 因前置组待拍板而未执行，没有可接受的改动，只能重跑或放弃`);
    group.decisions = [...(group.decisions || []), { action, note, at: new Date().toISOString() }];

    if (action === 'drop') {
      group.status = GROUP_STATUS.DROPPED;
      group.error = `人工拍板放弃${note ? `：${note}` : ''}`;
      delete group.waitingDecision;
      for (const k of group.keys) group.issueOutcomes[k] = { status: 'unfixed', reason: group.error, verified: true };
      if (manifest.status === 'done-partial') {
        if (pendingDecisionGroups(manifest).length) this._finishWithDecisions(manifest);
        else { manifest.status = 'complete'; manifest.decisionNote = ''; }
      }
      saveBatchManifest(manifest);
      this.emit('batch-update', this.statusView(manifest));
      return this.statusView(manifest);
    }

    const wf = loadWorkflow(cwd, manifest.workflow);
    const { repos: targetRepos } = resolveTargetRepos({ cwd, dirs: manifest.inputs?.dirs || [], workflow: wf });
    for (const r of targetRepos) recoverRepoLock(r.id, { allowBlocked: true, expectedBatchId: batchId });
    const lock = acquireRepoLocks(targetRepos, { owner: 'batch', kind: 'batch', batchId });
    if (!lock.ok) {
      const reasons = [...(lock.conflicts || []), ...(lock.staleLocks || [])].map((x) => x.reason).join('；');
      throw new Error(`拍板执行前无法获取仓库锁：${reasons}`);
    }
    manifest.status = 'running';
    manifest.paused = false;
    manifest.pauseReason = '';
    manifest.pid = process.pid;
    saveBatchManifest(manifest);

    const controller = new AbortController();
    const ctx = { manifest, lock, controller, activeJobId: null };
    this.activeBatches.set(batchId, ctx);
    this.emit('batch-update', this.statusView(manifest));
    const promise = this._runDecision(ctx, group, action, note).finally(() => this.activeBatches.delete(batchId));
    ctx.promise = promise;
    return { ...this.statusView(manifest), _promise: promise };
  }

  async _runDecision(ctx, group, action, note) {
    const { manifest, lock, controller } = ctx;
    // 拍板执行没成功但工作区已复原：本组回到待拍板清单、批次回到 done-partial 并释放锁，可以换个方式再拍板
    const backToDecisions = (msg) => {
      group.decisionError = msg;
      group.error = msg;
      this._finishWithDecisions(manifest);
      lock.release();
      return this.statusView(manifest);
    };
    try {
      if (action === 'accept') {
        recheckReadyRepos(manifest.branchPlan);
        const r = await this._acceptParked(manifest, group, note, controller.signal);
        if (!r.ok) return backToDecisions(`接受失败（已复原工作区，仍在待拍板清单）：${r.error}`);
      } else {
        const jobResult = await this._rerunGroup(ctx, group, note);
        if (![GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED].includes(group.status) && !controller.signal.aborted) {
          const why = `拍板重跑未通过（${group.status}）：${group.error || '需人工核对'}`;
          const strayCommits = (jobResult.postResult?.commit || []).some((c) => c.commit);
          if (!strayCommits && this._deferGroup(manifest, group, jobResult).ok) return backToDecisions(`${why}；本次改动已重新搁置`);
          throw new Error(why);
        }
      }
      if (![GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED].includes(group.status)) throw new Error(group.error || '已停止');
      delete group.decisionError;
    } catch (e) {
      manifest.paused = true;
      manifest.status = controller.signal.aborted ? 'stopped' : 'paused';
      manifest.pauseReason = `组 ${group.id} 拍板执行失败：${e.message}`;
      saveBatchManifest(manifest);
      if (!controller.signal.aborted) persistBlockedRecoveryLocks(lock.lockToken, { reason: manifest.pauseReason, batchId: manifest.batchId });
      else lock.release();
      this.emit('batch-update', this.statusView(manifest));
      return this.statusView(manifest);
    }
    // 解除等待本组的下游组；本组新提交涉及的仓库需要重新推送
    for (const g of manifest.groups) {
      if (g.status === GROUP_STATUS.BLOCKED && g.waitingDecision === group.id) { g.status = GROUP_STATUS.QUEUED; g.error = null; delete g.waitingDecision; }
    }
    // 意见里可能换了分支：剩余的组按新分支重新核对修复版本，对不上的同样待拍板
    if (action === 'rerun') {
      const waiting = manifest.groups.filter((g) => g.status === GROUP_STATUS.QUEUED);
      const bad = this._findVersionMismatch({ groups: waiting, issuesMeta: manifest.issuesMeta }, manifest.branchPlan);
      for (const g of waiting) if (bad.has(g.id)) this._holdForBranch(manifest, g, bad.get(g.id));
    }
    for (const c of group.commits || []) delete manifest.publish.repos?.[c.repoId];
    if (manifest.publish) manifest.publish.status = PUBLISH_STATUS.PENDING;
    saveBatchManifest(manifest);
    // 继续执行剩余组，并统一走回归门禁与发布（主循环负责锁的释放/保留）
    return this._runBatchLoop(ctx);
  }

  /**
   * 接受：把搁置补丁恢复到原工作区并按本组单号提交。可重入：已提交过的仓库跳过；
   * 某个仓库恢复/提交失败时复原该仓库的这些文件并返回 { ok:false }（已提交的仓库保留，下次接受只处理剩余仓库）
   */
  async _acceptParked(manifest, group, note, signal) {
    const summary = group.keys.map((k) => manifest.issuesMeta?.[k]?.summary).find(Boolean) || '';
    const message = `${group.keys.join(' ')} ${summary}`.trim();
    for (const p of group.deferred?.parked || []) {
      if (group.commits.some((c) => c.decided === 'accept' && c.repoId === p.repoId && c.patchFile === p.patchFile)) continue;
      const repo = manifest.repos.find((r) => r.id === p.repoId);
      const root = G.getRepoRoot(repo?.dir || p.dir);
      const pre = new Set(repo?.preDirty || []);
      const dirty = G.inspectRepoState(root).dirty.filter((f) => !pre.has(f));
      if (dirty.length) return { ok: false, error: `仓库 ${p.repo} 有不属于本批次的未提交改动（${dirty.slice(0, 5).join('、')}），请先处理` };
      const a = G.applyPatch(root, p.patchFile);
      if (!a.ok) {
        G.revertFiles(root, p.files);
        return { ok: false, error: `仓库 ${p.repo} 恢复搁置改动失败（可能与后续组改动冲突，可改用“带意见重跑”）：${a.err}` };
      }
      if (a.empty) continue;
      let commit;
      try {
        commit = await G.commitFiles(root, p.files, message, { signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        G.revertFiles(root, p.files);
        return { ok: false, error: `仓库 ${p.repo} 提交失败：${e.message}` };
      }
      group.commits.push({ repoId: p.repoId, repo: p.repo, dir: root, origDir: repo?.dir || root, branch: G.getCurrentBranch(root), commit, files: p.files, keys: [...group.keys], decided: 'accept', patchFile: p.patchFile });
      saveBatchManifest(manifest);
      for (const f of p.files) manifest.touchedFiles.push({ repoId: p.repoId, repoName: p.repo, path: f, from: null, to: null, status: 'M', groupId: group.id, commit });
    }
    const reason = `人工拍板接受${note ? `：${note}` : ''}`;
    // 实现方明确标注的 未修复/未处理 与审核标注的需拍板保留，不被接受操作改成已修复（否则会被回写流转）；
    // 需拍板单记下已拍板，后续批次规划不再因它被扣留
    for (const k of group.keys) {
      const o = group.issueOutcomes[k];
      if (o?.status === 'flagged') o.decided = 'accept';
      else if (o?.status !== 'unfixed' && o?.status !== 'pending') group.issueOutcomes[k] = { status: 'fixed', reason, verified: true };
    }
    group.error = null;
    group.status = group.commits.length ? GROUP_STATUS.COMMITTED : GROUP_STATUS.VERIFIED;
    group.checkpoint = group.commits.length
      ? { at: new Date().toISOString(), decided: 'accept', commits: group.commits.map((c) => ({ repoId: c.repoId, commit: c.commit })) }
      : { at: new Date().toISOString(), noChangeEvidence: `${reason}（无代码改动）` };
    saveBatchManifest(manifest);
    return { ok: true };
  }

  /** 带拍板意见重跑：在原工作区有人值守执行本组，搁置补丁交给 agent 参考/应用 */
  async _rerunGroup(ctx, group, note) {
    const { manifest, lock } = ctx;
    const groupIssues = group.keys.map((k) => manifest.issuesMeta?.[k] || { key: k, summary: '' });
    const analysisDir = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'groups', group.id, 'analysis');
    fs.mkdirSync(analysisDir, { recursive: true });
    const d = group.deferred || {};
    // 意见里可以补指定分支（「仓库名: 分支」）；仍确定不了就退回待拍板，不调用模型
    const blocked = await this._refreshBranches(manifest, manifest.repos, { extraText: note, signal: ctx.controller.signal })
      // 意见里写明了分支即人工已确认；没写时重新核对修复版本
      || (!this._notesBranch(manifest, note) && this._findVersionMismatch({ groups: [group], issuesMeta: manifest.issuesMeta }, manifest.branchPlan).get(group.id))
      || '';
    if (blocked) {
      const result = { ok: false, status: 'awaiting-approval', error: `目标分支无法确定：${blocked}`, runDir: null, postResult: null, branchBlocked: blocked };
      this._applyGroupResult(manifest, group, result, null);
      return result;
    }
    const parkedLines = (d.parked || []).map((p) => `- ${p.repo}：${p.patchFile}（${p.files.length} 个文件）`);
    const task = [
      buildGroupTask(manifest.commonRequirements, groupIssues, {
        groupId: group.id, batchId: manifest.batchId, analysisDir, branchText: describeBranchPlan(manifest.branchPlan), facts: manifest.facts,
      }),
      '',
      '## 人工拍板重跑说明',
      `【拍板意见】${note || '（未填写，按上次未通过原因修正）'}`,
      d.arbiter?.blockers ? `【上次未通过的阻断项】\n${d.arbiter.blockers}` : (d.reason ? `【上次未通过原因】${d.reason}` : ''),
      parkedLines.length ? `【上次搁置的改动补丁】可先用 git apply 应用到对应仓库，再按拍板意见修正（有问题的部分不要照搬）：\n${parkedLines.join('\n')}` : '',
    ].filter(Boolean).join('\n');
    group.status = GROUP_STATUS.RUNNING;
    group.error = null;
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
    const jobResult = await this._runGroupJob(ctx, {
      cwd: manifest.cwd,
      workflow: manifest.workflow,
      task,
      inputs: manifest.inputs ? structuredClone(manifest.inputs) : { files: [], links: [], dirs: [] },
      dryRun: false,
      autoApprove: false,   // 拍板重跑一律有人值守
      post: { ...manifest.post, push: false, jira: false, autoBranch: manifest.branchMode === 'isolated' ? false : manifest.post?.autoBranch },
      source: manifest.source,
      scheduleId: manifest.scheduleId,
      scheduleName: `${manifest.scheduleName || `批次 ${manifest.batchId.slice(-6)}`} · ${group.id} · 拍板重跑`,
      resume: null,
      handoff: this._inheritLocate(manifest, group, note),
      batch: {
        batchId: manifest.batchId,
        groupId: group.id,
        whitelistKeys: group.keys,
        priorTouchedFiles: manifest.touchedFiles,
        commitOnly: true,
        branchPlan: manifest.branchPlan,
        attemptId: `${group.id}-${group.runIds.length + 1}`,
      },
      batchLockToken: lock.lockToken,
    });
    this._applyGroupResult(manifest, group, jobResult, null);
    saveBatchManifest(manifest);
    return jobResult;
  }

  /** 拍板重跑沿用本组之前的定位结论，不重复定位；没有可用结论或意见要求重新定位时返回 null */
  _inheritLocate(manifest, group, note) {
    if (/重新定位|定位(?:错|不对|有误|不准)/.test(note)) return null;
    for (const rid of [...group.runIds].reverse()) {
      const runDir = path.join(manifest.cwd, '.orcha', 'runs', rid);
      let run;
      try { run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')); } catch { continue; }
      if (!run.ctx?.steps?.locate?.output) continue;
      const handoff = buildHandoffPayload(run, runDir, { note });
      return handoff.skipLocate ? { ...handoff, targetKeys: [...group.keys] } : null;
    }
    return null;
  }

  /** 收集本组定位步列出的事实，供后续组直接使用 */
  _collectFacts(manifest, runDir) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
      const added = Object.values(run.ctx?.steps || {}).flatMap((s) => extractFacts(s?.output));
      manifest.facts = mergeFacts(manifest.facts, added);
    } catch { /* 没有运行记录时没有可收集的事实 */ }
  }

  /** 解析一组 Job 的结果：记录 runId、提交 hash、改动文件与三态单号处置，并判定组状态（主循环与拍板重跑共用） */
  _applyGroupResult(manifest, group, jobResult, isolatedMap = null) {
    if (jobResult.runDir) {
      const rid = path.basename(jobResult.runDir);
      if (!group.runIds.includes(rid)) group.runIds.push(rid);
      this._collectFacts(manifest, jobResult.runDir);
      // 独立分支模式的运行目录会随 worktree 清理，有关联问题的记录另存到项目目录，之后才能查看和拍板
      try { preserveRelatedRun(jobResult.runDir, path.join(manifest.cwd, '.orcha', 'runs', rid)); }
      catch (e) { manifest.publish.notes.push(`[关联问题] ${group.id} 的记录没有保存成功：${e.message}`); }
    }
    group.postResult = jobResult.postResult || null;

    // 7) 解析本组产出状态、提交 hash、改动文件与三态单号处置
    const commitErrors = (jobResult.postResult?.commit || []).filter((c) => c.error);
    const commits = (jobResult.postResult?.commit || []).filter((c) => c.commit);
    const jiraSum = jobResult.postResult?.jiraSummary || null;
    if (jiraSum) {
      for (const k of jiraSum.keys || []) group.issueOutcomes[k] = { status: 'fixed', verified: true };
      for (const u of jiraSum.unfixed || []) group.issueOutcomes[u.key] = { status: 'unfixed', reason: u.why, verified: true };
      for (const p of jiraSum.pending || []) group.issueOutcomes[p.key] = { status: 'pending', reason: p.why, verified: false };
      for (const u of jiraSum.unreported || []) group.issueOutcomes[u] = { status: 'unreported', reason: '未在 [[JIRA]] 中报告，待核对', verified: false };
      // 审核标注需拍板：发布时只评论不回写不流转；记下当时的 Jira 状态，状态变化（已被人工处理）后不再扣留
      for (const f of jiraSum.flagged || []) {
        group.issueOutcomes[f.key] = { status: 'flagged', reason: f.why || '', verified: false, jiraStatus: manifest.issuesMeta?.[f.key]?.status || '' };
      }
    } else if (jobResult.ok) {
      for (const k of group.keys) {
        if (!group.issueOutcomes[k]) group.issueOutcomes[k] = { status: 'fixed', verified: true };
      }
    }

    if (jobResult.status === 'awaiting-approval') {
      group.status = GROUP_STATUS.AWAITING_APPROVAL;
      group.error = jobResult.error || '等待人工拍板';
    } else if (jobResult.status === 'stopped' || manifest.cancelled) {
      group.status = GROUP_STATUS.STOPPED;
      group.error = jobResult.error || '已停止';
    } else if (jobResult.stopReason === 'quota' || jobResult.stopReason === 'provider-drift') {
      // 限额长时间未重置 / 模型漂移：后续组也会撞上同样问题，暂停本组与整批（不搁置），处理后从本组记录续跑
      group.status = GROUP_STATUS.PAUSED;
      group.error = jobResult.error || (jobResult.stopReason === 'quota' ? '触发限额，已暂停' : '检测到模型漂移，已暂停');
    } else if (!jobResult.ok || commitErrors.length) {
      // 有人值守时你选了“接受现状继续”的未达标组（JobManager 状态仍为 done）按提交情况判定，不算失败
      group.status = GROUP_STATUS.FAILED;
      group.error = commitErrors.length
        ? `组内提交失败：${commitErrors.map((c) => `${c.repo}:${c.error}`).join('；')}`
        : (jobResult.error || '组执行未通过');
    } else if (manifest.dryRun) {
      group.status = GROUP_STATUS.VERIFIED;
      group.checkpoint = { at: new Date().toISOString(), noChangeEvidence: 'dry-run 演练模式' };
    } else if (commits.length > 0) {
      group.status = GROUP_STATUS.COMMITTED;
      for (const c of commits) {
        const origRepo = isolatedMap?.byWorktreeDir?.get(G.normalizeRealPath(c.dir)) || manifest.repos.find((r) => G.normalizeRealPath(r.dir) === G.normalizeRealPath(c.dir));
        const repoId = origRepo?.id || G.getRepoIdentity(c.dir)?.id || c.dir;
        const repoName = origRepo?.name || c.repo;
        group.commits.push({
          repoId, repo: repoName, dir: c.dir, origDir: origRepo?.dir || c.dir,
          branch: c.branch, commit: c.commit, files: c.files || [], keys: [...group.keys],
        });
        // 收集归一化改动条目（含 rename/delete），供后续组同文件回归定向检查
        const entries = G.listChangedEntries(c.dir, `${c.commit}^`, c.commit);
        const list = entries.length ? entries : (c.files || []).map((f) => ({ status: 'M', path: f }));
        for (const e of list) {
          manifest.touchedFiles.push({
            repoId, repoName, path: e.path, from: e.from || null, to: e.to || null,
            status: e.status, groupId: group.id, commit: c.commit,
          });
        }
      }
      group.checkpoint = {
        at: new Date().toISOString(),
        runId: group.runIds.at(-1) || null,
        commits: group.commits.map((c) => ({ repoId: c.repoId, commit: c.commit })),
      };
    } else {
      // 无代码改动：检查是否全部单子有明确未修复/无需修复依据，否则信息不足不能认定完成
      const allDisposed = group.keys.every((k) => {
        const o = group.issueOutcomes[k];
        return o && (o.status === 'unfixed' || o.status === 'already-closed');
      });
      if (allDisposed) {
        group.status = GROUP_STATUS.VERIFIED;
        group.checkpoint = { at: new Date().toISOString(), noChangeEvidence: '本组所有单子均已明确标注未修复或已关闭，无需代码提交' };
      } else {
        group.status = GROUP_STATUS.AWAITING_APPROVAL;
        const why = group.keys.filter((k) => group.issueOutcomes[k]?.status === 'flagged').map((k) => `${k} ${group.issueOutcomes[k].reason}`);
        group.error = why.length ? `本组没有代码提交，需人工拍板：${why.join('；')}` : '本组未产生代码提交且缺少无需修复的明确依据，已暂停待核对';
      }
    }
  }

  /** 将依赖 failedGroupId 的全部下游组（传递闭包）标为 blocked */
  _blockDownstreamGroups(manifest, failedGroupId, reason) {
    const blockedIds = new Set([failedGroupId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const g of manifest.groups) {
        if (blockedIds.has(g.id)) continue;
        if ((g.dependsOn || []).some((d) => blockedIds.has(d))) {
          blockedIds.add(g.id);
          if (g.status === GROUP_STATUS.QUEUED) {
            g.status = GROUP_STATUS.BLOCKED;
            g.error = reason;
          }
          changed = true;
        }
      }
    }
  }

  /** 第三阶段：为独立分支模式从精确 baseHead 派生 worktree，并按依赖顺序 cherry-pick 前置提交 */
  _prepareIsolatedGroupWorktrees(manifest, group) {
    const wtBase = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'worktrees', group.id);
    const byWorktreeDir = new Map();
    const runDirs = [];
    let runCwd = manifest.cwd;
    const created = [];

    // 收集该组所有传递前置依赖组（按批次拓扑序）
    const ancestorIds = new Set();
    const collectAnc = (gid) => {
      const g = manifest.groups.find((x) => x.id === gid);
      for (const dep of g?.dependsOn || []) {
        if (!ancestorIds.has(dep)) { ancestorIds.add(dep); collectAnc(dep); }
      }
    };
    collectAnc(group.id);
    const orderedAncestors = manifest.groups.filter((g) => ancestorIds.has(g.id));

    try {
      for (const repo of manifest.repos || []) {
        if (!repo.baseHead) return { ok: false, error: `仓库 ${repo.name} 缺少 baseHead，无法派生独立分支 worktree` };
        const branch = `orcha/batch-${manifest.batchId.slice(-8)}/${group.id}`;
        const wtDir = path.join(wtBase, repo.name);
        if (fs.existsSync(wtDir)) G.removeWorktree(repo.dir, wtDir, branch);
        G.addWorktreeAtCommit(repo.dir, wtDir, branch, repo.baseHead);
        created.push({ repoDir: repo.dir, wtDir, branch });
        group.worktrees[repo.id] = { dir: wtDir, branch, baseHead: repo.baseHead };
        byWorktreeDir.set(G.normalizeRealPath(wtDir), repo);

        // 将前置依赖组在该仓库的提交传播进当前 worktree
        for (const anc of orderedAncestors) {
          for (const c of anc.commits || []) {
            if (c.repoId !== repo.id || !c.commit) continue;
            const cp = G.cherryPickCommit(wtDir, c.commit);
            if (!cp.ok) {
              return { ok: false, error: `独立分支传播前置组 ${anc.id} 提交 ${c.commit.slice(0, 8)} 到 ${repo.name} 失败：${cp.err}` };
            }
          }
        }

        if (G.normalizeRealPath(repo.dir) === G.normalizeRealPath(manifest.cwd)) runCwd = wtDir;
        else runDirs.push(wtDir);
      }
      return { ok: true, runCwd, runDirs, map: { byWorktreeDir } };
    } catch (e) {
      for (const c of created) { try { G.removeWorktree(c.repoDir, c.wtDir, c.branch); } catch { /* ignore */ } }
      return { ok: false, error: `独立分支 worktree 准备失败：${e.message}` };
    }
  }

  /** 通过共用 JobManager 执行单个组并等待其完成 */
  _runGroupJob(ctx, opts) {
    return new Promise((resolve) => {
      const job = this.jobs.start({
        ...opts,
        onComplete: (doneJob, rawResult) => {
          ctx.activeJobId = null;
          resolve({
            ok: !!rawResult?.ok,
            status: doneJob.status,
            error: doneJob.error || rawResult?.error || null,
            runDir: doneJob.runDir || rawResult?.runDir || null,
            postResult: rawResult?.postResult || null,
            stopReason: rawResult?.stopReason || null,
            branchBlocked: rawResult?.branchBlocked || '',
          });
        },
      });
      ctx.activeJobId = job.id;
    });
  }

  /** 阶段 4：批次集成回归门禁（独立分支先在临时集成 worktree 合并所有提交再测；无测试命令则跳过并标注「未做批次回归」） */
  async _runIntegrationGate(manifest, signal) {
    if (manifest.dryRun) {
      manifest.integration.status = INTEGRATION_STATUS.PASSED;
      manifest.integration.evidence.push({ at: new Date().toISOString(), kind: 'dry-run', ok: true, note: 'dry-run 演练跳过真实命令' });
      return true;
    }

    const integWorktrees = [];
    let testCwd = manifest.cwd;

    // 第三阶段独立分支模式：在临时集成 worktree 中按拓扑依赖顺序组合全部提交（已集成合回过的批次在拍板后续跑时直接在原工作区回归）
    if (manifest.branchMode === 'isolated' && !manifest.integration?.mergedHeads) {
      const integBase = path.join(batchDirOf(manifest.cwd, manifest.batchId), 'worktrees', '_integration');
      manifest.integration.worktreeDir = integBase;
      for (const repo of manifest.repos || []) {
        const repoCommits = [];
        for (const g of manifest.groups) {
          for (const c of g.commits || []) {
            if (c.repoId === repo.id && c.commit) repoCommits.push({ groupId: g.id, commit: c.commit });
          }
        }
        if (!repoCommits.length) continue;
        const integBranch = `orcha/batch-${manifest.batchId.slice(-8)}/integration`;
        const wtDir = path.join(integBase, repo.name);
        if (fs.existsSync(wtDir)) G.removeWorktree(repo.dir, wtDir, integBranch);
        G.addWorktreeAtCommit(repo.dir, wtDir, integBranch, repo.baseHead);
        integWorktrees.push({ repo, wtDir, branch: integBranch });
        for (const rc of repoCommits) {
          const cp = G.cherryPickCommit(wtDir, rc.commit);
          if (!cp.ok) {
            manifest.integration.status = INTEGRATION_STATUS.FAILED;
            manifest.integration.conflicts.push({ repo: repo.name, groupId: rc.groupId, commit: rc.commit, conflicts: cp.conflicts, err: cp.err });
            manifest.integration.evidence.push({ at: new Date().toISOString(), kind: 'isolated-merge', ok: false, error: cp.err });
            return false; // 保留 worktree 与冲突证据，阻断完成状态流转
          }
          manifest.integration.integratedCommits ||= {};
          (manifest.integration.integratedCommits[repo.id] ||= []).push(cp.commit);
        }
        if (G.normalizeRealPath(repo.dir) === G.normalizeRealPath(manifest.cwd)) testCwd = wtDir;
      }
      manifest.integration.evidence.push({ at: new Date().toISOString(), kind: 'isolated-merge', ok: true, note: `已在临时集成 worktree 按依赖顺序合并 ${integWorktrees.length} 个仓库的全部组提交` });
    }

    const cmd = manifest.integration.command;
    if (!cmd) {
      // 未配置批次回归命令：跳过门禁照常发布，并在集成记录与发布说明里标注（与单次运行一致）
      const note = '未做批次回归（未配置测试命令）';
      manifest.integration.status = INTEGRATION_STATUS.PASSED;
      manifest.integration.skipped = true;
      manifest.integration.note = note;
      manifest.integration.evidence.push({ at: new Date().toISOString(), kind: 'regression-test', ok: true, skipped: true, note });
      if (!manifest.publish.notes.includes(note)) manifest.publish.notes.push(note);
      return true;
    }

    const r = await new Promise((resolve) => {
      const child = spawn(cmd, [], { cwd: testCwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', timedOut = false;
      child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); if (stdout.length > 65536) stdout = stdout.slice(-32768); });
      child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); if (stderr.length > 65536) stderr = stderr.slice(-32768); });
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, 20 * 60000);
      timer.unref?.();
      const onAbort = () => killTree(child);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('error', (err) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code: 1, timedOut, stdout, stderr: stderr + String(err.message || err) }); });
      child.on('close', (code) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code: code ?? 1, timedOut, stdout, stderr }); });
    });
    const passed = !r.timedOut && r.code === 0;
    manifest.integration.evidence.push({
      at: new Date().toISOString(),
      kind: 'regression-test',
      command: cmd,
      cwd: testCwd,
      code: r.code,
      timedOut: !!r.timedOut,
      ok: passed,
      stdout: (r.stdout || '').slice(-4000),
      stderr: (r.stderr || '').slice(-4000),
    });

    if (!passed) {
      manifest.integration.status = INTEGRATION_STATUS.FAILED;
      return false;
    }

    // 独立分支集成回归通过后，将集成提交安全合入原仓库目标分支并清理临时 worktree
    if (manifest.branchMode === 'isolated') {
      for (const item of integWorktrees) {
        const mergeRes = G.merge(item.repo.dir, item.branch, `orcha: 集成批次 ${manifest.batchId}`);
        if (!mergeRes.ok) {
          manifest.integration.status = INTEGRATION_STATUS.FAILED;
          manifest.integration.conflicts.push({ repo: item.repo.name, conflicts: mergeRes.conflicts, err: '集成结果合回目标分支时出现冲突' });
          return false;
        }
        // 记录集成后的最新提交用于推送
        manifest.integration.mergedHeads ||= {};
        manifest.integration.mergedHeads[item.repo.id] = G.head(item.repo.dir);
      }
      // 清理临时 worktree（失败路径在上面已提前 return，不会清理）
      for (const item of integWorktrees) { try { G.removeWorktree(item.repo.dir, item.wtDir, item.branch); } catch { /* ignore */ } }
      for (const g of manifest.groups) {
        for (const [rid, wt] of Object.entries(g.worktrees || {})) {
          const orig = manifest.repos.find((r) => r.id === rid);
          if (orig) { try { G.removeWorktree(orig.dir, wt.dir, wt.branch); } catch { /* ignore */ } }
        }
      }
    }

    manifest.integration.status = INTEGRATION_STATUS.PASSED;
    return true;
  }

  /** 阶段 5：发布收尾（推送 + Jira 精简材料幂等回写与流转） */
  async _runPublishStage(manifest, cfg, wf, signal) {
    manifest.status = 'publishing';
    manifest.publish.status = PUBLISH_STATUS.PUBLISHING;
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));

    if (manifest.dryRun) {
      manifest.publish.status = PUBLISH_STATUS.COMPLETE;
      manifest.status = 'complete';
      saveBatchManifest(manifest);
      this.emit('batch-update', this.statusView(manifest));
      return;
    }

    // 1) 汇总所有有批次提交的仓库，按仓库推送
    const commitsByRepo = new Map();
    for (const g of manifest.groups) {
      for (const c of g.commits || []) {
        const list = commitsByRepo.get(c.repoId) || [];
        list.push(c);
        commitsByRepo.set(c.repoId, list);
      }
    }
    const pushTargets = [];
    for (const [repoId, list] of commitsByRepo) {
      const repoMeta = manifest.repos.find((r) => r.id === repoId);
      const dir = repoMeta?.dir || list[0].origDir || list[0].dir;
      const batchCommits = [...new Set([
        ...list.map((x) => x.commit),
        ...(manifest.integration?.integratedCommits?.[repoId] || []),
        ...(manifest.integration?.mergedHeads?.[repoId] ? [manifest.integration.mergedHeads[repoId]] : []),
      ])];
      pushTargets.push({ id: repoId, dir, name: repoMeta?.name || list[0].repo, branch: G.getCurrentBranch(dir), batchCommits });
    }

    let pushFailed = false;
    if (manifest.post?.push && pushTargets.length) {
      const pr = await pushBatchRepos(pushTargets, {
        protectedBranches: getProtectedBranches(cfg),
        existingRepoPublish: manifest.publish.repos,
        signal,
      });
      manifest.publish.repos = pr.repos;
      pushFailed = Object.values(pr.repos).some((r) => r.status === 'failed' || r.status === 'uncertain');
      saveBatchManifest(manifest);
    }

    // 2) 回写 Jira（仅对已修复且有代码提交的单子，使用定向精简材料与轻模型起草，失败可断点补跑）
    let jiraOk = true;
    if (manifest.post?.jira) {
      const { conf, missing } = J.getJiraConfig(cfg);
      if (missing.length) {
        jiraOk = false;
        manifest.publish.notes.push(`Jira 配置缺少：${missing.join('、')}`);
      } else {
        const issueContexts = [];
        for (const g of manifest.groups) {
          if (g.status !== GROUP_STATUS.COMMITTED || !g.commits.length) continue;
          // 提取本组精简交付摘要与提交 diff
          let groupSummary = '';
          let verification = '';
          const lastRunId = g.runIds.at(-1);
          if (lastRunId) {
            const rf = path.join(manifest.cwd, '.orcha', 'runs', lastRunId, 'run.json');
            if (fs.existsSync(rf)) {
              try {
                const run = JSON.parse(fs.readFileSync(rf, 'utf8'));
                groupSummary = String(run.ctx?.steps?.impl?.output || Object.values(run.ctx?.steps || {})[0]?.output || '').slice(0, 4000);
                verification = stripRelatedBlock(run.ctx?.steps?.review?.output).slice(0, 2000);
              } catch { /* ignore */ }
            }
          }
          const diffParts = g.commits.map((c) => {
            const d = G.git(c.origDir || c.dir, ['show', '--stat', '--patch', c.commit]).out.trim();
            return `### ${c.repo} (${c.commit.slice(0, 8)})\n${d.slice(0, 4000)}`;
          }).join('\n\n');
          const service = [...new Set(g.commits.map((c) => `${c.repo} ${G.getCurrentBranch(c.origDir || c.dir) || c.branch || '(分离HEAD)'}`))].join('\n');
          // 本组提交所在分支与推送的分支不同时（中途换过分支），以远端是否已有该提交为准
          const pushed = !!manifest.post.push && g.commits.every((c) => {
            const pr = manifest.publish.repos[c.repoId];
            return pr?.pushed && (!c.branch || c.branch === pr.branch || manifest.branchMode === 'isolated' || G.isOnRemote(c.origDir || c.dir, c.commit));
          });
          // 只有明确已修复的单子才回写（无 outcome 的单不默认按已修复发布）
          for (const k of g.keys) {
            if (g.issueOutcomes?.[k]?.status !== 'fixed') continue;
            issueContexts.push({ key: k, commits: g.commits, summary: groupSummary, verification, diff: diffParts, service, pushed });
          }
        }

        if (issueContexts.length) {
          const batchDir = batchDirOf(manifest.cwd, manifest.batchId);
          const draft = async (prompt, key) => {
            const r = await runLightDraftCall({
              prompt, cfg, cwd: manifest.cwd, runDir: path.join(batchDir, 'publish-drafts'),
              wf, signal, stepId: '_post', title: `批次起草 Jira 回写 ${key}`,
              batchId: manifest.batchId, stage: 'post-draft', keyTag: key,
            });
            return r.out;
          };
          const jr = await publishBatchJira({
            batchDir, conf, issueContexts, pushRequested: !!manifest.post.push, draft,
            existingJiraPublish: manifest.publish.jira, signal,
          });
          manifest.publish.jira = jr.jira;
          jiraOk = jr.status === 'complete';
          const waiting = Object.values(jr.jira).filter((x) => x.awaitingPush).map((x) => x.key);
          manifest.publish.notes = manifest.publish.notes.filter((n) => !n.startsWith('[未推送]'));
          if (waiting.length) manifest.publish.notes.push(`[未推送] ${waiting.join('、')} 的代码未推送到远端，Jira 只回写了内容，状态没有流转`);
        }

        // 需拍板的单子：不回写不流转，只加评论提醒人工确认（写请求不重试；已评论的不再重复，结果不确定的补发布时重试）；
        // 已在批次面板释放的单子人工已核对，不再评论（此前评论失败的记录一并了结，否则批次会一直停在「结果待核对」）
        manifest.publish.flagged ||= {};
        const flaggedItems = manifest.groups
          .filter((g) => [GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED].includes(g.status))
          .flatMap((g) => g.keys.map((k) => ({
            key: k, decided: g.issueOutcomes?.[k]?.decided || '',
            why: g.issueOutcomes?.[k]?.status === 'flagged' ? g.issueOutcomes[k].reason || '' : null,
          })))
          .filter((x) => x.why !== null && manifest.publish.flagged[x.key]?.status !== 'commented');
        for (const { key, why, decided } of flaggedItems) {
          if (decided === 'release') {
            manifest.publish.flagged[key] = { status: 'released', why, at: new Date().toISOString() };
            continue;
          }
          try {
            await J.addComment({ ...conf, signal }, key, `待人工确认：${why || 'AI 审核标注需人工拍板'}`);
            manifest.publish.flagged[key] = { status: 'commented', why, at: new Date().toISOString() };
          } catch (e) {
            if (signal?.aborted) throw e;
            manifest.publish.flagged[key] = { status: e.uncertain ? 'uncertain' : 'failed', why, error: e.message };
            jiraOk = false;
            if (e.auth) break;
          }
        }
      }
      saveBatchManifest(manifest);
    }

    // 更新各组 publishStatus（待拍板/放弃的组没有可发布内容，不标记）
    for (const g of manifest.groups) {
      if (![GROUP_STATUS.COMMITTED, GROUP_STATUS.VERIFIED].includes(g.status)) continue;
      const gJira = g.keys.map((k) => manifest.publish.jira?.[k]).filter(Boolean);
      if (gJira.some((x) => x.status === 'uncertain')) g.publishStatus = PUBLISH_STATUS.UNCERTAIN;
      else if (gJira.some((x) => x.status === 'failed') || pushFailed) g.publishStatus = PUBLISH_STATUS.FAILED;
      else g.publishStatus = PUBLISH_STATUS.COMPLETE;
    }

    // 只有用户启用的发布动作全部成功，才认定全批 complete；否则保留已提交代码并标 failed/uncertain
    // 需拍板单的评论结果不确定也计入 uncertain（补发布时重试评论：重复评论的代价小于漏评论）
    const anyUncertain = [...Object.values(manifest.publish.jira || {}), ...Object.values(manifest.publish.flagged || {})].some((x) => x.status === 'uncertain');
    if (!pushFailed && jiraOk) {
      manifest.publish.status = PUBLISH_STATUS.COMPLETE;
      manifest.status = 'complete';
      manifest.paused = false;
      manifest.pauseReason = '';
      // 已完成部分发布成功，但还有组在待拍板清单里
      if (pendingDecisionGroups(manifest).length) {
        this._finishWithDecisions(manifest);
        return;
      }
    } else {
      manifest.publish.status = anyUncertain ? PUBLISH_STATUS.UNCERTAIN : PUBLISH_STATUS.FAILED;
      manifest.status = 'paused';
      manifest.paused = true;
      manifest.pauseReason = anyUncertain
        ? '部分发布动作结果不确定，请核对后执行补发布（仅补未完成项）'
        : '部分推送或 Jira 回写失败（已完成的代码提交已保留），可重试发布未完成项';
    }
    saveBatchManifest(manifest);
    this.emit('batch-update', this.statusView(manifest));
  }
}
