// Jira 零 JQL 批量发现、分组与依赖规划、计划校验、单组提示词构造、历史剩余单提取。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as J from './jira.js';
import { computeConfigFingerprint, loadBatchManifest } from './batch-state.js';
import { stripRelatedBlock } from './related-issues.js';

// ───────── 1. 筛选条件归一化与零 JQL 发现 ─────────

// 编号前后若出现这些语境，说明该编号可能是“参考/排除/背景”而非本次待处理目标
const REF_OR_EXCLUDE_BEFORE_RE = /(?:不要处理|不处理|别处理|无需处理|排除|忽略|跳过|暂不处理|除(?:了)?|参考|参照|类似|历史(?:根因|单|问题)?|背景|详见|参见|见|起因|源于|关联自|不同于|相比)\s*[:：是为「『"'（(【\[]?\s*$/i;
const REF_OR_EXCLUDE_AFTER_RE = /^\s*[」』"'）)】\]]?\s*(?:不要处理|不处理|排除|忽略|跳过|暂不处理|仅(?:供)?参考|作(?:为)?参考|是历史(?:单|根因))/i;

/**
 * 区分显式目标编号与“参考/排除”语境中的编号。
 * extractJiraKeys 只做语法提取；这里检查上下文，有歧义时明确标记，不把全文编号一律入队。
 */
export function classifyExplicitKeys(task, projects) {
  const text = String(task || '');
  const allKeys = J.extractJiraKeys(text, projects);
  if (!allKeys.length) return { allKeys: [], targetKeys: [], refOrExcludedKeys: [], ambiguous: false, ambiguityReason: '' };
  const esc = projects.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?<![A-Za-z0-9_])((?:${esc.join('|')})-\\d+)(?!\\d)`, 'gi');
  const perKey = new Map(); // key -> { targetHits, refHits, contexts[] }
  for (const m of text.matchAll(re)) {
    const key = m[1].toUpperCase();
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 24), idx);
    const after = text.slice(idx + key.length, Math.min(text.length, idx + key.length + 24));
    const isRef = REF_OR_EXCLUDE_BEFORE_RE.test(before) || REF_OR_EXCLUDE_AFTER_RE.test(after);
    const rec = perKey.get(key) || { targetHits: 0, refHits: 0, contexts: [] };
    if (isRef) rec.refHits++;
    else rec.targetHits++;
    rec.contexts.push(`${before.trim()} [${key}] ${after.trim()}`.trim());
    perKey.set(key, rec);
  }
  const targetKeys = [];
  const refOrExcludedKeys = [];
  const mixedKeys = [];
  for (const k of allKeys) {
    const rec = perKey.get(k);
    if (!rec) continue;
    if (rec.refHits > 0 && rec.targetHits === 0) refOrExcludedKeys.push({ key: k, reason: '上下文表明为参考或排除编号', context: rec.contexts[0] });
    else if (rec.refHits > 0 && rec.targetHits > 0) { mixedKeys.push(k); targetKeys.push(k); }
    else targetKeys.push(k);
  }
  const hasNaturalFilterWords = /(?:我的|指派给我|经办人|修复版本|版本\s*[Vv]\d|所有\s*bug|全部\s*bug|待处理\s*bug)/i.test(text);
  const ambiguous = mixedKeys.length > 0 || (refOrExcludedKeys.length > 0 && !hasNaturalFilterWords && targetKeys.length === 0) || (refOrExcludedKeys.length > 0 && targetKeys.length > 0);
  const reasons = [];
  if (mixedKeys.length) reasons.push(`编号 ${mixedKeys.join('、')} 同时出现在目标和参考/排除语境中`);
  if (refOrExcludedKeys.length && !hasNaturalFilterWords && !targetKeys.length) reasons.push(`需求里仅识别到参考/排除语境编号（${refOrExcludedKeys.map((x) => x.key).join('、')}），未明确待处理范围`);
  else if (refOrExcludedKeys.length && targetKeys.length) reasons.push(`检测到参考/排除编号（${refOrExcludedKeys.map((x) => x.key).join('、')}），请确认目标范围`);
  return { allKeys, targetKeys, refOrExcludedKeys, mixedKeys, ambiguous, ambiguityReason: reasons.join('；') };
}

/**
 * 常见自然语言筛选规则解析（零模型 Token）：
 * 识别经办人（我的/指派给我/经办人 xxx）、修复版本（含括号如 V20261215（宿舍收费））、项目、缺陷类型。
 */
export function parseNaturalFilters(task, conf) {
  const text = String(task || '');
  const filters = {};
  let matchedRule = false;

  // 经办人
  if (/(?:我的|指派给我|分配给我|经办人(?:为|是)?我|我名下|我负责的)/.test(text)) {
    filters.assignee = 'currentUser()';
    matchedRule = true;
  } else {
    const am = text.match(/经办人\s*[:：是为]?\s*([A-Za-z0-9._@-]{2,40})/);
    if (am) {
      filters.assignee = am[1];
      matchedRule = true;
    }
  }

  // 修复版本：保留完整括号说明（如 V20261215（宿舍收费）），后续通过项目版本列表解析为准确版本 ID
  const vm = text.match(/(?:修复版本|目标版本|发版版本|版本|迭代)\s*[:：是为]?\s*[「『"'【\[]?([A-Za-z0-9._-]+(?:\s*[（(][^）)\r\n]{1,40}[）)])?)/i)
    || text.match(/\b(V\d{6,8}(?:\s*[（(][^）)\r\n]{1,40}[）)])?)/);
  if (vm) {
    filters.fixVersionRaw = vm[1].trim();
    matchedRule = true;
  }

  // 项目前缀（仅匹配配置中已授权的项目）
  const mentionedProjs = (conf.projects || []).filter((p) => new RegExp(`(?<![A-Za-z0-9_])${p}(?![A-Za-z0-9_-])`, 'i').test(text));
  filters.projects = mentionedProjs.length ? mentionedProjs : [...(conf.projects || [])];

  // 类型（默认只查 Bug/缺陷）
  if (/(?:bug|缺陷|故障|问题单)/i.test(text)) {
    filters.onlyBugs = true;
    matchedRule = true;
  }

  // 状态（如「状态：待办」「状态：待办、处理中」）：只作为附加条件，单独出现不足以确定范围；写了但解析不出的值由发现阶段阻断
  const st = parseStatusFilter(text);
  if (st.statuses.length) filters.statuses = st.statuses;

  return { matchedRule, filters, statusInvalid: st.invalid };
}

/**
 * 判断自然语言过滤条件是否构成「收窄条件」（自动拆单按条件发现的前提，防止仅凭 “我的…bug” 或 “版本 3.4” 误触发全项目批次）。
 * 只在需求里没有目标单号时使用（唯一的调用方是 BatchOrchestrator.autoStart）：写了单号就按单号处理，不再看收窄条件，见 discoverJiraKeys 的显式单号模式。
 * (i) 含修复版本（fixVersionRaw）或经办人（assignee）；且
 * (ii) 另有至少一个 Jira 语境信号：两者中的另一个、状态条件、文本含 “jira”（不区分大小写）、或单独出现的已配置项目前缀（WUYE-123 这类编号不算）
 * @param {string} task 需求文本
 * @param {{ fixVersionRaw?: string, assignee?: string, statuses?: string[] }} filters parseNaturalFilters 返回的 filters
 * @param {string[]} [projects] 已配置的 Jira 项目前缀
 * @returns {boolean}
 */
export function hasNarrowingFilters(task, filters, projects = []) {
  const f = filters || {};
  const hasVersion = !!f.fixVersionRaw;
  const hasAssignee = !!f.assignee;
  if (!hasVersion && !hasAssignee) return false;
  if (hasVersion && hasAssignee) return true;
  const text = String(task || '');
  if (f.statuses?.length || parseStatusFilter(text).invalid.length) return true;
  if (/jira/i.test(text)) return true;
  return (projects || []).some((p) => new RegExp(`(?<![A-Za-z0-9_])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'i').test(text));
}

/** 状态常见笔误/同义写法归一（只收录明确的写法，不做模糊匹配） */
const STATUS_ALIASES = { 代办: '待办' };

/**
 * 从需求文字中提取显式状态条件，返回 { statuses, invalid }。
 * 只识别句首、标点/空白后或紧跟 bug/jira/缺陷 的「状态：/状态为/状态是」，避免误读「单据状态为已解决」这类正文描述；
 * 值截到下一个筛选关键词（修复版本/经办人等）之前，无法识别的值放进 invalid，不静默丢弃。
 */
export function parseStatusFilter(text) {
  const m = String(text || '').match(/(?:^|[\s，,。；;]|(?<=bug|jira|缺陷))状态\s*(?:[:：]|为|是)\s*([^\n\r，,。；;]{1,40})/im);
  if (!m) return { statuses: [], invalid: [] };
  const raw = m[1].split(/\s+(?=修复|版本|经办人|指派|分支|租户)/)[0]
    .replace(/的?\s*(?:jira\s*)?(?:bug|缺陷|单子|问题)\s*$/i, '').trim();
  const parts = raw.split(/[、/|]|或/).map((s) => s.trim()).filter(Boolean);
  const valid = [];
  const invalid = [];
  for (const p of parts) (/^[一-龥A-Za-z][一-龥A-Za-z ]{0,19}$/.test(p) ? valid : invalid).push(p);
  if (!parts.length) invalid.push(m[1].trim());
  return { statuses: [...new Set(valid.map((s) => STATUS_ALIASES[s] || s))], invalid };
}

/** 校验可选轻量模型返回的受控 JSON 筛选对象（绝不接受自由 JQL） */
export function validateModelFilters(raw, conf) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '轻量模型未返回合法 JSON 对象' };
  if ('jql' in raw) return { ok: false, error: '不允许模型直接生成 JQL' };
  if (raw.unsupported) return { ok: false, error: `包含不受支持的筛选条件：${String(raw.unsupported)}` };
  const allowed = new Set(['assignee', 'projects', 'fixVersion', 'text', 'onlyBugs', 'issueTypes']);
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, error: `包含未授权字段：${extra.join('、')}` };
  const out = {};
  if (raw.assignee) out.assignee = String(raw.assignee).trim();
  if (Array.isArray(raw.projects) && raw.projects.length) {
    const allowedP = new Set(conf.projects || []);
    out.projects = raw.projects.map((p) => String(p).toUpperCase().trim()).filter((p) => !allowedP.size || allowedP.has(p));
  } else {
    out.projects = [...(conf.projects || [])];
  }
  if (raw.fixVersion) out.fixVersionRaw = String(raw.fixVersion).trim();
  if (raw.text) out.text = String(raw.text).trim();
  if (raw.onlyBugs !== undefined) out.onlyBugs = !!raw.onlyBugs;
  if (Array.isArray(raw.issueTypes)) out.issueTypes = raw.issueTypes.map((t) => String(t).trim()).filter(Boolean);
  if (!out.assignee && !out.fixVersionRaw && !out.text && !out.issueTypes?.length) {
    return { ok: false, error: '未能从自然语言中提取有效筛选条件' };
  }
  return { ok: true, filters: out };
}

/**
 * 零 JQL 发现主入口：
 * 1) 显式单号模式（需求里写了目标单号就只按单号处理，自然语言收窄条件不再生效；剔除参考/排除单号，有歧义时要求确认）
 * 2) 常见自然语言规则模式（没有目标单号时按收窄条件做 REST 查询，零模型 Token；版本优先通过项目版本列表解析准确 ID）
 * 3) 可选复杂条件模式（轻量模型仅输出受控 JSON 筛选条件）
 * 零结果保留原条件返回空批次，绝不自动删除条件扩大范围；不完整/歧义/缺失项禁止无人值守自动入队。
 */
export async function discoverJiraKeys({ task, cwd, cfg, signal, onLog = () => {}, lightFilterFn = null, pageSize = 50, resolvedVersionId = null, allowKeysOverride = null } = {}) {
  const { conf, missing } = J.getJiraConfig(cfg || {});
  const missBasic = ['baseUrl', 'user', 'pass'].filter((k) => !conf[k]);
  if (missBasic.length) throw new J.JiraError(`Jira 配置缺少：${missBasic.join('、')}`);
  const reqConf = { ...conf, signal };
  const usageRefs = [];

  // 若用户在预览阶段已显式确认剔除缺失项后的单号列表
  if (Array.isArray(allowKeysOverride) && allowKeysOverride.length) {
    const meta = await J.fetchIssuesMeta(reqConf, allowKeysOverride, { pageSize });
    return {
      mode: 'explicit-confirmed',
      filters: { keys: allowKeysOverride },
      openIssues: meta.openIssues,
      skippedClosed: meta.skippedClosed,
      missingKeys: meta.missingKeys,
      refOrExcludedKeys: [],
      versionCandidates: [],
      ambiguous: false,
      ambiguityReason: '',
      requiresConfirmation: !meta.discovery.complete || meta.missingKeys.length > 0,
      zeroResult: meta.discovery.complete && meta.missingKeys.length === 0 && meta.openIssues.length === 0,
      discovery: meta.discovery,
      usageRefs,
    };
  }

  const keyInfo = classifyExplicitKeys(task, conf.projects);
  const nl = parseNaturalFilters(task, conf);

  // 模式 1：显式单号模式。需求里写了单号就按单号处理，收窄条件不再生效；
  // 否则「修复我的 jira 单 WUYE-123」会把经办人名下的其它单也拉进批次
  if (keyInfo.targetKeys.length > 0) {
    onLog('info', `发现模式：显式编号（${keyInfo.targetKeys.length} 个目标编号${keyInfo.refOrExcludedKeys.length ? `，忽略 ${keyInfo.refOrExcludedKeys.length} 个参考/排除编号` : ''}）`);
    const meta = await J.fetchIssuesMeta(reqConf, keyInfo.targetKeys, { pageSize });
    const requiresConfirmation = keyInfo.ambiguous || !meta.discovery.complete || meta.missingKeys.length > 0;
    return {
      mode: 'explicit',
      filters: { keys: keyInfo.targetKeys },
      openIssues: meta.openIssues,
      skippedClosed: meta.skippedClosed,
      missingKeys: meta.missingKeys,
      refOrExcludedKeys: keyInfo.refOrExcludedKeys,
      versionCandidates: [],
      ambiguous: keyInfo.ambiguous,
      ambiguityReason: keyInfo.ambiguityReason,
      requiresConfirmation,
      zeroResult: !requiresConfirmation && meta.openIssues.length === 0,
      discovery: meta.discovery,
      usageRefs,
    };
  }

  // 若仅出现参考/排除单号且没有任何自然语言筛选规则 -> 歧义阻断，不把参考单号当任务
  if (keyInfo.allKeys.length > 0 && !nl.matchedRule) {
    return {
      mode: 'explicit',
      filters: {},
      openIssues: [],
      skippedClosed: [],
      missingKeys: [],
      refOrExcludedKeys: keyInfo.refOrExcludedKeys,
      versionCandidates: [],
      ambiguous: true,
      ambiguityReason: keyInfo.ambiguityReason || '需求中的 Jira 编号均处于参考/排除语境，无法确定待处理范围',
      requiresConfirmation: true,
      zeroResult: false,
      discovery: { filters: {}, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: false, anomalies: ['范围歧义'] },
      usageRefs,
    };
  }

  // 模式 2 / 模式 3：自然语言规则 或 可选轻量模型条件解析
  let mode = 'natural-rule';
  let filters = nl.matchedRule ? { ...nl.filters } : null;

  if (!filters && typeof lightFilterFn === 'function') {
    mode = 'light-model';
    onLog('info', '常规规则未命中，使用轻量模型提取结构化筛选条件…');
    const lr = await lightFilterFn({ task, projects: conf.projects, cwd });
    if (lr?.usageRef) usageRefs.push(lr.usageRef);
    const v = validateModelFilters(lr?.filters ?? lr, conf);
    if (!v.ok) {
      return {
        mode,
        filters: {},
        openIssues: [],
        skippedClosed: [],
        missingKeys: [],
        refOrExcludedKeys: keyInfo.refOrExcludedKeys,
        versionCandidates: [],
        ambiguous: true,
        ambiguityReason: v.error,
        requiresConfirmation: true,
        zeroResult: false,
        discovery: { filters: {}, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: false, anomalies: [v.error] },
        usageRefs,
      };
    }
    filters = v.filters;
    // 规则已识别出的显式状态同样作用于轻量模型解析出的条件，不能因走了模型路径而丢掉
    if (nl.filters.statuses?.length) filters.statuses = nl.filters.statuses;
  }

  if (!filters) {
    return {
      mode: 'unresolved',
      filters: {},
      openIssues: [],
      skippedClosed: [],
      missingKeys: [],
      refOrExcludedKeys: keyInfo.refOrExcludedKeys,
      versionCandidates: [],
      ambiguous: true,
      ambiguityReason: '未能从需求中识别 Jira 单号或筛选条件（如“我的 Jira bug”、“修复版本 V20261215”）',
      requiresConfirmation: true,
      zeroResult: false,
      discovery: { filters: {}, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: false, anomalies: ['未能识别筛选条件'] },
      usageRefs,
    };
  }

  // 版本名称通过项目版本列表解析为准确版本 ID（绝不把括号内容改写成标题关键字或静默忽略）
  let versionCandidates = [];
  if (resolvedVersionId) {
    filters.fixVersionId = String(resolvedVersionId);
  } else if (filters.fixVersionRaw) {
    const projs = filters.projects?.length ? filters.projects : conf.projects;
    const vr = await J.resolveFixVersion(reqConf, projs, filters.fixVersionRaw);
    versionCandidates = vr.candidates || [];
    if (vr.status === 'matched') {
      filters.fixVersionId = vr.version.id;
      filters.fixVersion = vr.version.name;
    } else {
      const reason = vr.status === 'ambiguous'
        ? `修复版本「${filters.fixVersionRaw}」匹配到多个候选版本：${vr.candidates.map((v) => `${v.name}(id:${v.id})`).join('、')}，请确认具体版本`
        : `在项目 ${projs.join('/')} 的版本列表中未找到「${filters.fixVersionRaw}」，不会自动放宽或改写为关键字搜索`;
      return {
        mode,
        filters,
        openIssues: [],
        skippedClosed: [],
        missingKeys: [],
        refOrExcludedKeys: keyInfo.refOrExcludedKeys,
        versionCandidates,
        ambiguous: true,
        ambiguityReason: reason,
        versionNotFound: vr.status !== 'ambiguous',
        requiresConfirmation: true,
        zeroResult: false,
        discovery: { filters, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: false, anomalies: [reason] },
        usageRefs,
      };
    }
  }

  // 显式状态名解析为状态 ID（JQL 不认界面翻译后的显示名）；写了无法识别的状态值或有找不到的名称时阻断，不静默去掉状态条件扩大范围
  if (nl.statusInvalid?.length || filters.statuses?.length) {
    const sr = nl.statusInvalid?.length ? { ids: [], missing: nl.statusInvalid } : await J.resolveStatusIds(reqConf, filters.statuses);
    if (sr.missing.length) {
      const reason = `Jira 中找不到状态「${sr.missing.join('、')}」，请确认状态名称（不会自动去掉状态条件）`;
      return {
        mode,
        filters,
        openIssues: [],
        skippedClosed: [],
        missingKeys: [],
        refOrExcludedKeys: keyInfo.refOrExcludedKeys,
        versionCandidates,
        ambiguous: true,
        ambiguityReason: reason,
        requiresConfirmation: true,
        zeroResult: false,
        discovery: { filters, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: false, anomalies: [reason] },
        usageRefs,
      };
    }
    filters.statusIds = sr.ids;
  }

  const res = await J.searchOpenBugs(reqConf, {
    assignee: filters.assignee,
    projects: filters.projects,
    fixVersionId: filters.fixVersionId,
    fixVersion: filters.fixVersionId ? undefined : filters.fixVersion,
    text: filters.text,
    statuses: filters.statuses,
    statusIds: filters.statusIds,
    onlyBugs: filters.onlyBugs,
    issueTypes: filters.issueTypes,
    pageSize,
  });

  // 走到这里说明需求里没有目标单号（有的话已在前面按显式单号模式返回）
  onLog('info', `REST 全量发现完成：查询总数 ${res.discovery.reportedTotal}，分页 ${res.discovery.pages} 页，待处理 ${res.openIssues.length} 单，跳过 ${res.skippedClosed.length} 单（已关闭或非 Bug 类型）${res.discovery.complete ? '' : '（结果不完整！）'}`);

  return {
    mode,
    filters,
    jql: res.jql,
    openIssues: res.openIssues,
    skippedClosed: res.skippedClosed,
    missingKeys: [],
    refOrExcludedKeys: keyInfo.refOrExcludedKeys,
    versionCandidates,
    // 版本/状态有歧义的情况已在前面带原因返回
    ambiguous: false,
    ambiguityReason: '',
    requiresConfirmation: !res.discovery.complete,
    zeroResult: res.discovery.complete && res.openIssues.length === 0,
    discovery: res.discovery,
    usageRefs,
  };
}

// ───────── 2. 分组、依赖图与计划校验 ─────────

const BLOCKS_OUTWARD_RE = /^(?:blocks|阻塞|阻碍|前置阻塞)$/i;
const BLOCKED_BY_INWARD_RE = /^(?:is blocked by|blocked by|被阻塞|被阻碍|依赖于)$/i;
const DUPLICATE_RE = /(?:duplicate|重复)/i;
const RELATES_RE = /(?:relat|关联|相关)/i;

/** 从单子列表构建有向依赖边、外部前置依赖、重复候选与弱关联候选 */
export function analyzeIssueRelations(issues, { projects = [], conf = {} } = {}) {
  const byKey = new Map(issues.map((it) => [it.key, it]));
  const inBatch = new Set(byKey.keys());
  const depsByKey = new Map(issues.map((it) => [it.key, new Set()])); // key -> Set<prerequisiteKey>
  const externalDeps = new Map(); // key -> [{ key, status, summary, satisfied }]
  const duplicates = [];
  const associations = []; // [{ keys: [a, b], signal, detail }]
  const seenAssoc = new Set();
  const addAssoc = (a, b, signal, detail) => {
    const pair = [a, b].sort();
    const sig = `${pair[0]}|${pair[1]}|${signal}`;
    if (seenAssoc.has(sig)) return;
    seenAssoc.add(sig);
    associations.push({ keys: pair, signal, detail });
  };

  // 1) issuelinks：严格解析 inward/outward 方向
  for (const it of issues) {
    for (const lk of it.issuelinks || []) {
      const typeName = lk.type || '';
      const outLabel = lk.outward || '';
      const inLabel = lk.inward || '';
      // A --blocks--> B  => B depends on A
      if (lk.outwardKey && (BLOCKS_OUTWARD_RE.test(outLabel) || (/blocks/i.test(typeName) && !BLOCKED_BY_INWARD_RE.test(outLabel)))) {
        if (inBatch.has(lk.outwardKey) && lk.outwardKey !== it.key) {
          depsByKey.get(lk.outwardKey).add(it.key);
        }
      }
      // A <--is blocked by-- B  => A depends on B
      if (lk.inwardKey && (BLOCKED_BY_INWARD_RE.test(inLabel) || (/blocks/i.test(typeName) && !BLOCKS_OUTWARD_RE.test(inLabel)))) {
        if (lk.inwardKey !== it.key) {
          if (inBatch.has(lk.inwardKey)) {
            depsByKey.get(it.key).add(lk.inwardKey);
          } else {
            const satisfied = !J.isIssueOpen({ status: lk.inwardStatus }, conf);
            const list = externalDeps.get(it.key) || [];
            if (!list.some((x) => x.key === lk.inwardKey)) {
              list.push({ key: lk.inwardKey, status: lk.inwardStatus || '未知', summary: lk.inwardSummary || '', satisfied });
              externalDeps.set(it.key, list);
            }
          }
        }
      }
      // duplicates：只标记候选，不自动扩大范围或关闭单子
      if (DUPLICATE_RE.test(typeName) || DUPLICATE_RE.test(outLabel) || DUPLICATE_RE.test(inLabel)) {
        const other = lk.outwardKey || lk.inwardKey;
        const otherStatus = lk.outwardKey ? lk.outwardStatus : lk.inwardStatus;
        if (other && other !== it.key) {
          duplicates.push({
            key: it.key,
            otherKey: other,
            direction: lk.outwardKey ? (outLabel || 'duplicates') : (inLabel || 'is duplicated by'),
            inBatch: inBatch.has(other),
            otherStatus: otherStatus || '',
          });
        }
      }
      // relates：仅关联候选
      if (RELATES_RE.test(typeName) || RELATES_RE.test(outLabel) || RELATES_RE.test(inLabel)) {
        const other = lk.outwardKey || lk.inwardKey;
        if (other && inBatch.has(other) && other !== it.key) {
          addAssoc(it.key, other, 'relates', `Jira 关联链接（${outLabel || inLabel || typeName}）`);
        }
      }
    }
    // 描述互引：仅关联候选
    if (projects.length && it.description) {
      for (const refKey of J.extractJiraKeys(it.description, projects)) {
        if (refKey !== it.key && inBatch.has(refKey)) {
          addAssoc(it.key, refKey, 'description-ref', `${it.key} 描述中提及 ${refKey}`);
        }
      }
    }
  }

  // 2) 同 parent：仅关联候选（不足以证明同根因）
  const byParent = new Map();
  for (const it of issues) {
    if (!it.parent?.key) continue;
    const list = byParent.get(it.parent.key) || [];
    list.push(it.key);
    byParent.set(it.parent.key, list);
  }
  for (const [pKey, keys] of byParent) {
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        addAssoc(keys[i], keys[j], 'same-parent', `同父单 ${pKey}`);
      }
    }
  }

  // 3) 同模块（components）：仅关联候选
  const byComp = new Map();
  for (const it of issues) {
    for (const comp of it.components || []) {
      const list = byComp.get(comp) || [];
      list.push(it.key);
      byComp.set(comp, list);
    }
  }
  for (const [comp, keys] of byComp) {
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        addAssoc(keys[i], keys[j], 'same-component', `同模块「${comp}」`);
      }
    }
  }

  return { depsByKey, externalDeps, duplicates, associations };
}

/** Kahn 拓扑排序 + 环路检测（返回 { ok, order, cycle }） */
export function topologicalSortGroups(groups) {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const indeg = new Map(groups.map((g) => [g.id, 0]));
  const adj = new Map(groups.map((g) => [g.id, []]));
  const unknownDeps = [];

  for (const g of groups) {
    for (const dep of new Set(g.dependsOn || [])) {
      if (!byId.has(dep)) {
        unknownDeps.push({ groupId: g.id, dep });
        continue;
      }
      adj.get(dep).push(g.id);
      indeg.set(g.id, (indeg.get(g.id) || 0) + 1);
    }
  }
  if (unknownDeps.length) return { ok: false, order: [], unknownDeps, cycle: [] };

  // 保持原始相对顺序的稳定拓扑排序
  const idxMap = new Map(groups.map((g, i) => [g.id, i]));
  const q = groups.filter((g) => indeg.get(g.id) === 0).map((g) => g.id);
  const order = [];
  while (q.length) {
    q.sort((a, b) => idxMap.get(a) - idxMap.get(b));
    const cur = q.shift();
    order.push(cur);
    for (const nxt of adj.get(cur) || []) {
      const d = indeg.get(nxt) - 1;
      indeg.set(nxt, d);
      if (d === 0) q.push(nxt);
    }
  }
  if (order.length === groups.length) return { ok: true, order, unknownDeps: [], cycle: [] };

  // 找一个具体环路用于报错
  const rem = new Set(groups.map((g) => g.id).filter((id) => !order.includes(id)));
  const color = new Map();
  const stack = [];
  let cycle = [];
  const dfs = (u) => {
    color.set(u, 1);
    stack.push(u);
    for (const dep of byId.get(u)?.dependsOn || []) {
      if (!rem.has(dep)) continue;
      if (color.get(dep) === 1) {
        cycle = [...stack.slice(stack.indexOf(dep)), dep];
        return true;
      }
      if (!color.get(dep) && dfs(dep)) return true;
    }
    stack.pop();
    color.set(u, 2);
    return false;
  };
  for (const id of rem) { if (!color.get(id) && dfs(id)) break; }
  return { ok: false, order: [], unknownDeps: [], cycle };
}

/**
 * 校验批次计划：
 * - 集合等式：所有待处理单号恰好出现一次（无越界、无重复、无遗漏）
 * - 依赖有效且无环、当前分组顺序满足拓扑序
 * - 已确认强关联组未被拆分
 * - repairOmitted=true 时将遗漏单补为独立组并重新校验，记录修正
 */
export function validateBatchPlan(plan, expectedKeys, { strongGroups = [], repairOmitted = false } = {}) {
  const expectedSet = new Set(expectedKeys || []);
  const errors = [];
  const warnings = [];
  const corrections = [];

  const groups = (plan?.groups || []).map((g) => ({ ...g, keys: [...(g.keys || [])], dependsOn: [...new Set(g.dependsOn || [])] }));
  const seenKeyToGroup = new Map();
  const outOfRangeKeys = [];
  const duplicateKeys = [];

  for (const g of groups) {
    if (!g.id) errors.push('存在缺少 id 的分组');
    if (!g.keys.length) errors.push(`分组 ${g.id || '?'} 不包含任何单号`);
    for (const k of g.keys) {
      if (!expectedSet.has(k)) outOfRangeKeys.push(k);
      if (seenKeyToGroup.has(k)) duplicateKeys.push(k);
      else seenKeyToGroup.set(k, g.id);
    }
  }
  if (outOfRangeKeys.length) errors.push(`包含越界编号：${[...new Set(outOfRangeKeys)].join('、')}`);
  if (duplicateKeys.length) errors.push(`存在重复归属编号：${[...new Set(duplicateKeys)].join('、')}`);

  let missingKeys = [...expectedSet].filter((k) => !seenKeyToGroup.has(k));
  if (missingKeys.length && repairOmitted && !errors.length) {
    let seq = groups.length + 1;
    const usedIds = new Set(groups.map((g) => g.id));
    for (const k of missingKeys) {
      let gid = `g${seq++}`;
      while (usedIds.has(gid)) gid = `g${seq++}`;
      usedIds.add(gid);
      groups.push({ id: gid, keys: [k], dependsOn: [], strong: false, oversized: false, reason: '遗漏单号自动补回为独立组', evidence: [] });
      seenKeyToGroup.set(k, gid);
      corrections.push(`遗漏编号 ${k} 已自动补回为独立组 ${gid}`);
    }
    missingKeys = [];
  }
  if (missingKeys.length) errors.push(`遗漏待处理编号：${missingKeys.join('、')}`);

  // 强关联组完整性校验（不得拆分已确认的强关联组）
  for (const sg of strongGroups || []) {
    const sgKeys = (Array.isArray(sg) ? sg : sg?.keys || []).filter((k) => expectedSet.has(k));
    if (sgKeys.length < 2) continue;
    const targetGroups = new Set(sgKeys.map((k) => seenKeyToGroup.get(k)).filter(Boolean));
    if (targetGroups.size > 1) {
      errors.push(`已确认强关联组 [${sgKeys.join(', ')}] 被拆分到了多个分组（${[...targetGroups].join('、')}）`);
    }
  }

  // 依赖合法性与环路检测
  const topo = topologicalSortGroups(groups);
  if (topo.unknownDeps?.length) {
    errors.push(`存在未知前置依赖：${topo.unknownDeps.map((u) => `${u.groupId}→${u.dep}`).join('、')}`);
  }
  if (topo.cycle?.length) {
    errors.push(`依赖图存在环路：${topo.cycle.join(' → ')}`);
  }

  // 当前列表顺序不得违反拓扑顺序
  const pos = new Map(groups.map((g, i) => [g.id, i]));
  for (const g of groups) {
    for (const dep of g.dependsOn) {
      if (pos.has(dep) && pos.get(dep) >= pos.get(g.id)) {
        errors.push(`分组顺序违反拓扑依赖：${g.id} 依赖于 ${dep}，但排在 ${dep} 之前`);
      }
    }
  }

  for (const g of groups) {
    if (g.oversized) warnings.push(`强关联组 ${g.id}（${g.keys.length} 单）超过建议上限，已保持完整未机械切分`);
    if (g.externalBlockers?.some((b) => !b.satisfied)) {
      warnings.push(`组 ${g.id} 存在未满足的外部前置单：${g.externalBlockers.filter((b) => !b.satisfied).map((b) => b.key).join('、')}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    corrections,
    groups,
    topoOrder: topo.order,
    outOfRangeKeys: [...new Set(outOfRangeKeys)],
    duplicateKeys: [...new Set(duplicateKeys)],
    missingKeys,
  };
}

// 单独出现时分不清是哪个页面的通用词，不能只凭后缀相同就合并
const GENERIC_PAGE = /^(?:管理|查询|统计|记录|设置|账单|订单|明细|报表|信息|数据|首页)$/;

/** 单子标题里的端/模块标签、页面名和页面类型：「【app】分户仪表抄表页面：…」→ { tag: 'app', page: '分户仪表抄表', kind: '页面' }；缺一项返回 null */
function parsePageRef(summary) {
  const m = String(summary || '').match(/^\s*(?:CLONE\s*-\s*)?【([^】]+)】(.*)$/);
  const x = m?.[2].match(/([\u4e00-\u9fa5]{2,16}?)的?(页面|列表|弹窗|详情|界面)/);
  return x ? { tag: m[1].trim().toLowerCase(), page: x[1], kind: x[2].replace('界面', '页面') } : null;
}

/**
 * 同父单、同端、同页面、同修复版本的单子共用一次定位：这类单子改动点高度重合，分开定位是重复开销。
 * 页面名互为后缀算同一页面（「分户仪表抄表」与「抄表」），页面类型不同或后缀是通用词（管理、账单等）的不算。返回 [[单号…]]，每组不超过 maxSize。
 */
export function findSamePageClusters(issues, maxSize) {
  const clusters = [];
  for (const it of issues) {
    const ref = parsePageRef(it.summary);
    if (!it.parent?.key || !ref) continue;
    const scope = [it.parent.key, ref.tag, ref.kind, (it.fixVersions || []).map((v) => v.name || v).sort().join('|')].join('\n');
    const hit = clusters.find((c) => c.scope === scope && c.keys.length < maxSize
      && c.pages.every((p) => p === ref.page || (p.endsWith(ref.page) && !GENERIC_PAGE.test(ref.page)) || (ref.page.endsWith(p) && !GENERIC_PAGE.test(p))));
    if (hit) { hit.keys.push(it.key); hit.pages.push(ref.page); } else clusters.push({ scope, keys: [it.key], pages: [ref.page] });
  }
  return clusters.filter((c) => c.keys.length > 1).map((c) => ({ keys: c.keys, page: c.pages.at(-1) }));
}

/**
 * 确定性分组 + 独立依赖图 + 可选第二阶段受控语义辅助。
 * - 已确认强关联约束（strongGroups）：必须合组，超 targetGroupSize 保留完整组并标 oversized
 * - blocks/is blocked by：转为组间有向依赖边
 * - 同父单 + 同端 + 同页面 + 同修复版本：合并为一组共用定位（findSamePageClusters），合并后成环则放弃合并
 * - 其余同 parent / relates / 描述互引 / 同模块：仅记为候选，默认一单一组
 * - mode='single' 只拆软关联建议，不能绕过已确认强关联约束，依赖图保留
 */
export async function groupJiraIssues(issues, {
  mode = 'auto',
  targetGroupSize = 4,
  semantic = false,
  strongGroups = [],
  semanticFn = null,
  projects = [],
  conf = {},
} = {}) {
  const list = issues || [];
  const expectedKeys = list.map((it) => it.key);
  const byKey = new Map(list.map((it) => [it.key, it]));
  const rel = analyzeIssueRelations(list, { projects, conf });
  const usageRefs = [];

  // 构建强关联并查集
  const strongSetByKey = new Map();
  const normalizedStrong = [];
  for (const sg of strongGroups || []) {
    const rawKeys = Array.isArray(sg) ? sg : (sg?.keys || []);
    const keys = [...new Set(rawKeys.filter((k) => byKey.has(k)))];
    if (keys.length < 2) continue;
    normalizedStrong.push({
      keys,
      reason: (!Array.isArray(sg) && sg?.reason) || '已确认强关联共同修复约束',
      evidence: (!Array.isArray(sg) && sg?.evidence) || [],
    });
  }

  // 构建确定性分组
  const buildGroupsFromClusters = (clusters) => {
    const keyToGroupId = new Map();
    const groups = clusters.map((cl, idx) => {
      const id = `g${idx + 1}`;
      for (const k of cl.keys) keyToGroupId.set(k, id);
      const extBlockers = [];
      for (const k of cl.keys) {
        for (const ext of rel.externalDeps.get(k) || []) {
          if (!extBlockers.some((x) => x.key === ext.key)) extBlockers.push(ext);
        }
      }
      return {
        id,
        keys: [...cl.keys],
        dependsOn: [],
        strong: !!cl.strong,
        softMerged: !!cl.softMerged,
        oversized: cl.keys.length > targetGroupSize,
        reason: cl.reason || '独立单子（无已确认共同修复约束）',
        evidence: cl.evidence || [],
        externalBlockers: extBlockers,
      };
    });

    // 把单号级依赖提升为组间依赖（同组内依赖视为内部消化，跨组保留有向边）
    for (const g of groups) {
      const depSet = new Set();
      for (const k of g.keys) {
        for (const depKey of rel.depsByKey.get(k) || []) {
          const depGid = keyToGroupId.get(depKey);
          if (depGid && depGid !== g.id) depSet.add(depGid);
        }
      }
      g.dependsOn = [...depSet];
    }

    // 按拓扑顺序排列（若存在环路则保留原序，由 validateBatchPlan 报错）
    const topo = topologicalSortGroups(groups);
    const ordered = topo.ok ? topo.order.map((id) => groups.find((g) => g.id === id)) : groups;
    const dependencies = [];
    for (const g of ordered) {
      for (const dep of g.dependsOn) dependencies.push({ from: dep, to: g.id, type: 'blocks' });
    }
    return { groups: ordered, dependencies };
  };

  // 先生成确定性集群：强关联组 + 其余一单一组
  const deterministicClusters = [];
  const placed = new Set();
  for (const sg of normalizedStrong) {
    const ks = sg.keys.filter((k) => !placed.has(k));
    if (ks.length >= 2) {
      ks.forEach((k) => { placed.add(k); strongSetByKey.set(k, sg); });
      deterministicClusters.push({ keys: ks, strong: true, reason: sg.reason, evidence: sg.evidence });
    }
  }
  const singles = list.filter((it) => !placed.has(it.key));
  const toCluster = (it) => ({ keys: [it.key], strong: false, reason: '确定性独立组（无已确认共同修复证据）', evidence: [] });
  const strongClusters = [...deterministicClusters];
  deterministicClusters.push(...singles.map(toCluster));
  let plan = buildGroupsFromClusters(deterministicClusters);
  const samePage = mode === 'single' ? [] : findSamePageClusters(singles, targetGroupSize);
  if (samePage.length) {
    const merged = singles.flatMap((it) => {
      const c = samePage.find((x) => x.keys.includes(it.key));
      if (!c) return [toCluster(it)];
      return c.keys[0] === it.key ? [{ keys: c.keys, strong: false, softMerged: true, reason: `同父单、同页面（${c.page}），共用一次定位`, evidence: [] }] : [];
    });
    const mergedPlan = buildGroupsFromClusters([...strongClusters, ...merged]);
    if (topologicalSortGroups(mergedPlan.groups).ok) plan = mergedPlan;
  }
  let semanticFallback = null;
  let semanticSuggestions = [];

  // 第二阶段：受控语义辅助（仅对存在模糊关联的候选调用轻量模型，绝不靠“同模块”单独合组，失败回退确定性计划）
  if (semantic && mode !== 'single' && typeof semanticFn === 'function' && rel.associations.length > 0) {
    const candidateKeys = new Set();
    for (const a of rel.associations) {
      for (const k of a.keys) if (!strongSetByKey.has(k)) candidateKeys.add(k);
    }
    if (candidateKeys.size >= 2) {
      // 传入最小元信息；描述仅在传给聚类模型时截取
      const minimalIssues = [...candidateKeys].map((k) => {
        const it = byKey.get(k);
        return {
          key: it.key,
          summary: it.summary,
          components: it.components || [],
          parent: it.parent?.key || null,
          descriptionSnippet: (it.description || '').slice(0, 600),
        };
      });
      try {
        const sem = await semanticFn({ issues: minimalIssues, associations: rel.associations, targetGroupSize });
        if (sem?.usageRef) usageRefs.push(sem.usageRef);
        const semGroups = Array.isArray(sem?.groups) ? sem.groups : [];
        const semDeps = Array.isArray(sem?.dependencies) ? sem.dependencies : [];
        const semEvidence = sem?.evidence || {};

        // 过滤掉仅以“同模块”作为依据、缺少明确同根因证据的合组建议
        const acceptedSoftClusters = [];
        const usedBySoft = new Set();
        for (const sg of semGroups) {
          const ks = [...new Set((sg.keys || []).filter((k) => candidateKeys.has(k) && !usedBySoft.has(k)))];
          if (ks.length < 2) continue;
          const evText = String(sg.evidence || semEvidence[sg.id] || sg.reason || '').trim();
          const onlySameModule = sg.onlySameComponent === true || (/^(?:同模块|同组件|same.?component)$/i.test(evText));
          if (!evText || onlySameModule || ks.length > targetGroupSize) {
            semanticSuggestions.push({ keys: ks, reason: evText || '缺少充分共同根因证据', accepted: false });
            continue;
          }
          if (sg.confirmed === true) {
            ks.forEach((k) => usedBySoft.add(k));
            acceptedSoftClusters.push({ keys: ks, strong: false, softMerged: true, reason: `语义辅助建议：${evText}`, evidence: [evText] });
            semanticSuggestions.push({ keys: ks, reason: evText, accepted: true });
          } else {
            // 未核实建议保持独立，列为预览建议供人工确认
            semanticSuggestions.push({ keys: ks, reason: evText, accepted: false });
          }
        }

        if (acceptedSoftClusters.length || semDeps.length) {
          const mergedClusters = [...deterministicClusters.filter((c) => c.strong)];
          for (const sc of acceptedSoftClusters) mergedClusters.push(sc);
          const already = new Set(mergedClusters.flatMap((c) => c.keys));
          for (const it of list) {
            if (!already.has(it.key)) mergedClusters.push({ keys: [it.key], strong: false, reason: '独立组', evidence: [] });
          }
          const candidatePlan = buildGroupsFromClusters(mergedClusters);
          // 合并语义额外依赖（只追加不丢原有依赖）
          const keyToGid = new Map();
          for (const g of candidatePlan.groups) for (const k of g.keys) keyToGid.set(k, g.id);
          for (const d of semDeps) {
            const fromG = keyToGid.get(d.from) || (candidatePlan.groups.some((g) => g.id === d.from) ? d.from : null);
            const toG = keyToGid.get(d.to) || (candidatePlan.groups.some((g) => g.id === d.to) ? d.to : null);
            if (fromG && toG && fromG !== toG) {
              const target = candidatePlan.groups.find((g) => g.id === toG);
              if (target && !target.dependsOn.includes(fromG)) {
                target.dependsOn.push(fromG);
                candidatePlan.dependencies.push({ from: fromG, to: toG, type: 'semantic' });
              }
            }
          }
          const reTopo = topologicalSortGroups(candidatePlan.groups);
          if (reTopo.ok) {
            candidatePlan.groups = reTopo.order.map((id) => candidatePlan.groups.find((g) => g.id === id));
            const v = validateBatchPlan(candidatePlan, expectedKeys, { strongGroups: normalizedStrong, repairOmitted: true });
            if (v.ok) {
              candidatePlan.groups = v.groups;
              plan = candidatePlan;
            } else {
              semanticFallback = `语义分组校验未通过（${v.errors.join('；')}），已回退确定性计划`;
            }
          } else {
            semanticFallback = '语义辅助引入依赖环路或未知依赖，已回退确定性计划';
          }
        }
      } catch (e) {
        semanticFallback = `语义辅助调用失败（${e.message}），已回退确定性计划`;
      }
    }
  }

  // mode='single'：只拆分软关联，绝不拆 strong 组，保留依赖图
  if (mode === 'single') {
    const singleClusters = [];
    for (const g of plan.groups) {
      if (g.strong) singleClusters.push({ keys: g.keys, strong: true, reason: g.reason, evidence: g.evidence });
      else for (const k of g.keys) singleClusters.push({ keys: [k], strong: false, reason: '单单模式（保留依赖关系）', evidence: [] });
    }
    plan = buildGroupsFromClusters(singleClusters);
  }

  const validation = validateBatchPlan(plan, expectedKeys, { strongGroups: normalizedStrong });
  return {
    groups: validation.groups,
    dependencies: plan.dependencies,
    duplicates: rel.duplicates,
    associations: rel.associations,
    semanticSuggestions,
    semanticFallback,
    strongGroups: normalizedStrong,
    validation,
    usageRefs,
  };
}

/** 构造完整服务端计划对象（带 planId/version/configFingerprint） */
export async function buildBatchPlan({
  task,
  commonRequirements = null,
  cwd,
  workflow = '',
  dirs = [],
  cfg = {},
  post = {},
  groupMode = 'auto',
  branchMode = 'same',
  targetGroupSize = 4,
  semantic = false,
  strongGroups = [],
  signal = null,
  onLog = () => {},
  lightFilterFn = null,
  semanticFn = null,
  resolvedVersionId = null,
  allowKeysOverride = null,
  pageSize = 50,
} = {}) {
  if (!['auto', 'single'].includes(groupMode)) throw new Error(`不支持的分组模式：${groupMode}`);
  if (!['same', 'isolated'].includes(branchMode)) throw new Error(`不支持的分支模式：${branchMode}`);

  const disc = await discoverJiraKeys({
    task, cwd, cfg, signal, onLog, lightFilterFn, pageSize, resolvedVersionId, allowKeysOverride,
  });
  const { conf } = J.getJiraConfig(cfg);
  const grouped = await groupJiraIssues(disc.openIssues, {
    mode: groupMode,
    targetGroupSize,
    semantic,
    strongGroups,
    semanticFn,
    projects: conf.projects,
    conf,
  });

  const issuesMeta = {};
  for (const it of disc.openIssues) {
    issuesMeta[it.key] = {
      key: it.key,
      summary: it.summary,
      status: it.status,
      priority: it.priority,
      issueType: it.issueType,
      components: it.components,
      parent: it.parent,
      fixVersions: it.fixVersions,
      attachments: it.attachments || [],
    };
  }

  const warnings = [...(grouped.validation.warnings || [])];
  if (disc.ambiguityReason) warnings.push(disc.ambiguityReason);
  if (grouped.semanticFallback) warnings.push(grouped.semanticFallback);
  if (disc.missingKeys.length) warnings.push(`缺失编号（不存在或无权限）：${disc.missingKeys.join('、')}`);
  if (!disc.discovery.complete && disc.discovery.anomalies?.length) warnings.push(...disc.discovery.anomalies);

  const now = new Date().toISOString();
  return {
    planId: `plan-${crypto.randomBytes(6).toString('hex')}`,
    version: 1,
    createdAt: now,
    updatedAt: now,
    cwd: path.resolve(cwd),
    workflow,
    task,
    commonRequirements: commonRequirements || task,
    groupMode,
    branchMode,
    semantic: !!semantic,
    filters: disc.filters,
    jql: disc.jql || '',
    discoveryMode: disc.mode,
    discovery: disc.discovery,
    selectedKeys: disc.openIssues.map((it) => it.key),
    skipped: disc.skippedClosed,
    missingKeys: disc.missingKeys,
    refOrExcludedKeys: disc.refOrExcludedKeys,
    versionCandidates: disc.versionCandidates,
    ambiguous: disc.ambiguous,
    ambiguityReason: disc.ambiguityReason,
    versionNotFound: !!disc.versionNotFound,
    requiresConfirmation: disc.requiresConfirmation || !grouped.validation.ok,
    zeroResult: disc.zeroResult,
    issuesMeta,
    groups: grouped.groups,
    dependencies: grouped.dependencies,
    duplicates: grouped.duplicates,
    associations: grouped.associations,
    semanticSuggestions: grouped.semanticSuggestions,
    strongGroups: grouped.strongGroups,
    validation: grouped.validation,
    warnings,
    usageRefs: [...(disc.usageRefs || []), ...(grouped.usageRefs || [])],
    configFingerprint: computeConfigFingerprint(cfg, { workflow, dirs, post, branchMode }),
  };
}

/**
 * 预览阶段人工编辑计划（勾选单号、合并、拆分、调序）后重新校验：
 * - 不允许违反拓扑顺序
 * - 不允许拆开已确认强关联组
 * - 移除前置组时同步检查下游依赖，不自动视为满足（标记为未满足外部阻断并告警）
 */
export function applyPlanEdits(plan, edits = {}) {
  const next = structuredClone(plan);
  let groups = next.groups || [];

  // 1) 勾选/剔除单号（或移除组）
  if (Array.isArray(edits.selectedKeys)) {
    const keepSet = new Set(edits.selectedKeys);
    const removedGroupIds = new Set();
    const removedKeysByGroup = new Map();
    const keptGroups = [];
    for (const g of groups) {
      const kept = g.keys.filter((k) => keepSet.has(k));
      const dropped = g.keys.filter((k) => !keepSet.has(k));
      if (!kept.length) {
        removedGroupIds.add(g.id);
        removedKeysByGroup.set(g.id, dropped);
      } else {
        keptGroups.push({ ...g, keys: kept });
      }
    }
    // 移除前置组时检查下游依赖：不能自动视为满足！转为未满足外部前置单阻断
    for (const g of keptGroups) {
      const newDeps = [];
      for (const depId of g.dependsOn || []) {
        if (removedGroupIds.has(depId)) {
          g.externalBlockers ||= [];
          for (const rk of removedKeysByGroup.get(depId) || []) {
            if (!g.externalBlockers.some((b) => b.key === rk)) {
              g.externalBlockers.push({ key: rk, status: '已从本批移除', satisfied: false });
            }
          }
        } else {
          newDeps.push(depId);
        }
      }
      g.dependsOn = newDeps;
    }
    groups = keptGroups;
    next.selectedKeys = groups.flatMap((g) => g.keys);
  }

  // 2) 合并分组：merge: [groupIdA, groupIdB, ...]
  if (Array.isArray(edits.merge) && edits.merge.length >= 2) {
    const mergeSet = new Set(edits.merge);
    const targets = groups.filter((g) => mergeSet.has(g.id));
    if (targets.length < 2) throw new Error('合并操作至少需要两个有效分组');
    const primary = targets[0];
    const mergedKeys = [...new Set(targets.flatMap((g) => g.keys))];
    const mergedDeps = [...new Set(targets.flatMap((g) => g.dependsOn || []).filter((d) => !mergeSet.has(d)))];
    const mergedExt = targets.flatMap((g) => g.externalBlockers || []);
    const merged = {
      ...primary,
      keys: mergedKeys,
      dependsOn: mergedDeps,
      strong: targets.some((g) => g.strong) || !!edits.markStrong,
      oversized: mergedKeys.length > 4,
      reason: edits.reason || '用户预览手动合并',
      externalBlockers: mergedExt,
    };
    const nextGroups = [];
    let inserted = false;
    for (const g of groups) {
      if (mergeSet.has(g.id)) {
        if (!inserted) { nextGroups.push(merged); inserted = true; }
      } else {
        const remappedDeps = [...new Set((g.dependsOn || []).map((d) => (mergeSet.has(d) ? primary.id : d)))];
        nextGroups.push({ ...g, dependsOn: remappedDeps });
      }
    }
    groups = nextGroups;
  }

  // 3) 拆分分组：split: { groupId, allowStrongOverride? }
  if (edits.split?.groupId) {
    const idx = groups.findIndex((g) => g.id === edits.split.groupId);
    if (idx < 0) throw new Error(`找不到分组 ${edits.split.groupId}`);
    const target = groups[idx];
    if (target.strong && !edits.split.allowStrongOverride) {
      throw new Error(`分组 ${target.id} 是已确认强关联组，禁止拆分（如需强制调整请显式确认解除强关联）`);
    }
    if (target.keys.length < 2) throw new Error(`分组 ${target.id} 只有 1 个单子，无法拆分`);
    const usedIds = new Set(groups.map((g) => g.id));
    let seq = groups.length + 1;
    const splitItems = target.keys.map((k, kIdx) => {
      let gid = kIdx === 0 ? target.id : `g${seq++}`;
      while (kIdx > 0 && usedIds.has(gid)) gid = `g${seq++}`;
      usedIds.add(gid);
      return {
        id: gid,
        keys: [k],
        dependsOn: [...(target.dependsOn || [])],
        strong: false,
        oversized: false,
        reason: '用户预览手动拆分',
        evidence: [],
        externalBlockers: [...(target.externalBlockers || [])],
      };
    });
    const newIds = splitItems.map((s) => s.id);
    groups.splice(idx, 1, ...splitItems);
    // 下游依赖原组的分组，改为依赖全部拆出的子组，避免丢失前置约束
    for (const g of groups) {
      if (!newIds.includes(g.id) && (g.dependsOn || []).includes(target.id)) {
        g.dependsOn = [...new Set(g.dependsOn.flatMap((d) => (d === target.id ? newIds : [d])))];
      }
    }
    if (target.strong && edits.split.allowStrongOverride) {
      next.strongGroups = (next.strongGroups || []).filter((sg) => !(sg.keys || []).some((k) => target.keys.includes(k)));
    }
  }

  // 4) 人工调序：order: [groupId1, groupId2, ...]
  if (Array.isArray(edits.order) && edits.order.length) {
    const byId = new Map(groups.map((g) => [g.id, g]));
    if (edits.order.length !== groups.length || edits.order.some((id) => !byId.has(id))) {
      throw new Error('调序列表必须包含当前计划的全部分组 ID');
    }
    groups = edits.order.map((id) => byId.get(id));
  }

  // 5) 直接提交自定义分组（仍须通过完整校验）
  if (Array.isArray(edits.groups)) {
    groups = edits.groups;
  }

  next.groups = groups;
  const v = validateBatchPlan(next, next.selectedKeys, { strongGroups: next.strongGroups || [] });
  if (!v.ok) throw new Error(`计划修改校验失败：${v.errors.join('；')}`);
  next.groups = v.groups;
  next.validation = v;
  next.dependencies = [];
  for (const g of next.groups) {
    for (const dep of g.dependsOn || []) next.dependencies.push({ from: dep, to: g.id, type: 'blocks' });
  }
  next.version = (plan.version || 1) + 1;
  next.updatedAt = new Date().toISOString();
  next.warnings = v.warnings;
  return next;
}

// ───────── 3. 单组 prompt 构造 ─────────

export const GROUP_DIRECTIVES = [
  '【本组范围】只处理列出的 Jira 单子，不自行发现或纳入其他单子。',
  '【资料范围】可读取必要源码、共同规范与本组分析产物；不主动读取其他单子的分析记录。',
  '【精简执行】直接获取本组详情与必要附件，不重复执行全量发现。',
  '【分析分工】明确的小改动由主会话完成；复杂根因分析可按需委派，保留必要验证。',
  '【附件】上方列出附件的单子，获取详情时必须下载并逐个查看（截图/PDF/日志），无法读取的格式写明原因，不得静默跳过。',
  '【阶段职责】完成实现与测试后输出结构化交付信息；提交、推送和 Jira 回写由编排器处理。',
];

const MAX_ATTACHMENTS_LISTED = 20;
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

/** 单子附件清单 → 拆单提示词里的一行（无附件返回空串；只列文件名/类型/大小，内容由定位步自行下载查看） */
export function formatAttachmentLine(attachments) {
  const list = (attachments || []).filter((a) => a?.filename);
  if (!list.length) return '';
  const shown = list.slice(0, MAX_ATTACHMENTS_LISTED).map((a) => {
    const meta = [a.mimeType, a.size ? fmtSize(a.size) : ''].filter(Boolean).join('，');
    return `${a.filename}${meta ? `（${meta}）` : ''}`;
  });
  const more = list.length > shown.length ? ` 等，另有 ${list.length - shown.length} 个未列出` : '';
  return `  - 附件 ${list.length} 个（须逐个下载查看）：${shown.join('、')}${more}`;
}

const MAX_FACT_LINE = 200;
const MAX_FACTS_TOTAL = 1500;

/** 提取定位步输出的 [[FACTS]] 清单（分支、环境、公共代码位置等可供后续组直接使用的事实），逐行截断 */
export function extractFacts(text) {
  return [...String(text || '').matchAll(/\[\[FACTS\]\]([\s\S]*?)\[\[\/FACTS\]\]/g)]
    .flatMap((m) => m[1].split('\n'))
    .map((l) => l.replace(/^[\s\-*]+/, '').trim().slice(0, MAX_FACT_LINE))
    .filter(Boolean);
}

/** 追加事实并去重，总字数超出上限时不再追加 */
export function mergeFacts(facts, added) {
  const out = [...(facts || [])];
  for (const f of added) {
    if (out.includes(f)) continue;
    if (out.join('').length + f.length > MAX_FACTS_TOTAL) break;
    out.push(f);
  }
  return out;
}

/**
 * 构造单组初始任务指令：
 * - 完整保留通用要求（分支、租户、代码目录职责映射、测试要求），不靠盲目删编号来清洗
 * - 显式指定本组单号列表、运行目录与本组分析目录
 * - 不注入任何前组输出、摘要或 diff；只带前面组明确列出的短事实（facts）和开跑前检查过的各仓库分支（branchText）
 */
export function buildGroupTask(commonRequirements, groupIssues, {
  groupId = '',
  batchId = '',
  runDir = '',
  analysisDir = '',
  unpreservedNotes = [],
  branchText = '',
  facts = [],
} = {}) {
  const issues = (groupIssues || []).map((it) => (typeof it === 'string' ? { key: it, summary: '' } : it));
  const keyLines = issues.flatMap((it) => {
    const meta = [it.priority, it.status, (it.components || []).join('/')].filter(Boolean).join(' · ');
    const line = `- ${it.key}${it.summary ? `：${it.summary}` : ''}${meta ? `（${meta}）` : ''}`;
    const att = formatAttachmentLine(it.attachments);
    return att ? [line, att] : [line];
  });
  const sections = [
    `## 本组待处理 Jira 单子${groupId ? `（${groupId}，共 ${issues.length} 单）` : `（共 ${issues.length} 单）`}`,
    ...keyLines,
    '',
    '## 通用要求与项目约束',
    String(commonRequirements || '').trim(),
  ];
  if (unpreservedNotes.length) {
    sections.push('', '## 条件提示', ...unpreservedNotes.map((n) => `- ${n}`));
  }
  if (branchText) {
    sections.push('', '## 目标分支（orcha 已检查并切换到位，无需再核对或切换）', branchText, '标为「不可用」的仓库不要修改；某个单子必须改这些仓库时，照常完成定位并写清要改的仓库。');
  }
  if (facts.length) {
    sections.push('', '## 本批已查明的事实（来自前面的组，直接使用；与你看到的代码不符时以代码为准）', ...facts.map((f) => `- ${f}`));
  }
  sections.push(
    '',
    '## 执行纪律与范围约束',
    ...GROUP_DIRECTIVES,
  );
  if (batchId || runDir || analysisDir) {
    sections.push('', '## 本组目录');
    if (batchId) sections.push(`- 批次 ID：${batchId}`);
    if (runDir) sections.push(`- 本组运行目录：${runDir}`);
    if (analysisDir) sections.push(`- 本组分析产物目录：${analysisDir}（仅读写本组分析记录，避免扫描其他组历史产物）`);
  }
  sections.push(
    '',
    '## 交付格式要求',
    '完成后按单号输出清晰的修复摘要、改动文件（仓库相对路径）、验证结果与已知限制，并在末尾以 [[JIRA]] 块逐单标注状态：',
    '[[JIRA]]',
    ...issues.map((it) => `${it.key} 已修复`),
    '（如某单无法修复写：<编号> 未修复：具体原因；如明确未处理写：<编号> 未处理：具体原因）',
    '[[/JIRA]]',
  );
  return sections.join('\n');
}

// ───────── 4. 旧记录兼容与历史剩余单提取（第二阶段） ─────────

/** 解析 [[JIRA]] 三态清单（已修复 / 未修复 / 未处理），兼容旧记录里"本批未处理、留待下批"等写法 */
export function parseJiraStatusBlocks(texts, projects) {
  const mark = new Map();
  for (const text of texts || []) {
    for (const m of String(text || '').matchAll(/\[\[JIRA\]\]([\s\S]*?)\[\[\/JIRA\]\]/g)) {
      for (const line of m[1].split('\n')) {
        const x = line.match(/^[\s\-*|]*([A-Za-z][A-Za-z0-9_]*-\d+)[\s|:：]*(已修复|未修复|未处理|本批未处理|留待下批|暂未处理)[\s|:：]*(.*)$/);
        const key = x && J.extractJiraKeys(x[1], projects)[0];
        if (!key) continue;
        const tag = x[2];
        const state = tag === '已修复' ? 'fixed' : tag === '未修复' ? 'unfixed' : 'pending';
        mark.delete(key);
        mark.set(key, { state, why: x[3].replace(/\|/g, ' ').trim() });
      }
    }
  }
  return mark;
}

/** 扫描文本中明确"本批未处理 / 留待下批 / 剩余待处理"表格或列表行里的编号（不含自由正文根因引用） */
function extractExplicitDeferredKeys(texts, projects) {
  const deferred = new Map();
  const deferredSectionRe = /(?:本批未处理|留待下批|未处理(?:单|清单|列表)|剩余\s*\d*\s*单|待后续处理)[^\n]*\n([\s\S]{0,2000}?)(?=\n#{1,3}\s|\n\n\n|$)/g;
  for (const text of texts || []) {
    const s = String(text || '');
    // 1) 显式分节下的列表/表格行
    for (const m of s.matchAll(deferredSectionRe)) {
      for (const line of m[1].split('\n')) {
        if (REF_OR_EXCLUDE_BEFORE_RE.test(line)) continue;
        for (const k of J.extractJiraKeys(line, projects)) {
          if (!deferred.has(k)) deferred.set(k, line.trim().slice(0, 120));
        }
      }
    }
    // 2) 单行明确标注（如 "WUYE-73497 ... 本批未处理 / 留待下批 / 暂未处理"）
    for (const line of s.split('\n')) {
      if (!/(?:本批未处理|留待下批|未处理|暂未处理|待下批|未纳入本批)/.test(line)) continue;
      if (/(?:参考|历史根因|历史单|已修复|已解决)/.test(line)) continue;
      for (const k of J.extractJiraKeys(line, projects)) {
        if (!deferred.has(k)) deferred.set(k, line.trim().slice(0, 120));
      }
    }
  }
  return deferred;
}

/**
 * 历史运行记录剩余单识别（按四级证据优先级）：
 * 1. 已保存的 run.pendingJiraKeys 或批次任务清单
 * 2. 旧 [[JIRA]] 或明确"本批未处理、留待下批"的编号及原因
 * 3. 原始查询结果或明确任务编号列表，扣除已证实完成项（检查 written/error/status，失败/不确定不视为完成）
 * 4. 仅自由正文提及的编号 → 仅列为低置信度建议（lowConfidenceSuggestions），排除参考/历史根因编号，绝不自动入队
 */
export async function extractRemainingKeysFromRun(runDir, cfg = {}, { signal = null, checkLive = true } = {}) {
  const runFile = path.join(runDir, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`运行记录不存在：${runFile}`);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const { conf } = J.getJiraConfig(cfg || {});
  const projects = conf.projects.length ? conf.projects : ['WUYE'];

  // 读取各步骤输出文本
  const stepTexts = [];
  for (const s of Object.values(run.ctx?.steps || {})) {
    if (s?.output) stepTexts.push(stripRelatedBlock(s.output));
  }
  if (!stepTexts.length) {
    for (const c of run.calls || []) {
      if (c.outFile && fs.existsSync(c.outFile)) {
        try { stepTexts.push(fs.readFileSync(c.outFile, 'utf8')); } catch { /* ignore */ }
      }
    }
  }

  // 分析已证实完成的单子 vs 回写失败/不确定待补收尾的单子
  const verifiedDone = new Set();
  const pendingPost = []; // 已提交但回写失败、不确定或流转未完成
  const postJira = run.postResult?.jira || [];
  const pushedAll = (run.postResult?.commit || []).length > 0 && (run.postResult?.commit || []).every((c) => c.pushed);
  for (const jr of postJira) {
    if (!jr?.key) continue;
    const transitionIncomplete = pushedAll && conf.pushedStatus && jr.status !== conf.pushedStatus;
    if (jr.written === true && !jr.error && !jr.uncertain && !transitionIncomplete) {
      verifiedDone.add(jr.key);
    } else {
      pendingPost.push({
        key: jr.key,
        written: !!jr.written,
        status: jr.status || '',
        uncertain: !!jr.uncertain,
        error: jr.error || (transitionIncomplete ? `未流转到「${conf.pushedStatus}」` : '回写未完成'),
      });
    }
  }

  const clearCandidates = new Map(); // key -> { key, tier, reason }
  const unfixed = [];
  const addClear = (key, tier, reason) => {
    if (!key || verifiedDone.has(key)) return;
    if (!clearCandidates.has(key)) clearCandidates.set(key, { key, tier, reason });
  };

  // 优先级 1：已保存的 pendingJiraKeys 或关联批次清单
  for (const item of run.pendingJiraKeys || []) {
    const k = typeof item === 'string' ? item : item?.key;
    const why = typeof item === 'string' ? 'run.json.pendingJiraKeys' : (item?.why || 'run.json.pendingJiraKeys');
    addClear(k, 1, why);
  }
  if (run.batchId) {
    const cwd = path.resolve(runDir, '..', '..', '..');
    const manifest = loadBatchManifest(cwd, run.batchId);
    if (manifest) {
      for (const k of manifest.selectedKeys || []) {
        const pub = manifest.publish?.jira?.[k];
        if (pub?.status === 'complete') verifiedDone.add(k);
        else addClear(k, 1, `批次清单 ${manifest.batchId} 中尚未完成`);
      }
    }
  }

  // 优先级 2：[[JIRA]] 三态清单 & 明确"本批未处理 / 留待下批"
  const jiraMarks = parseJiraStatusBlocks(stepTexts, projects);
  for (const [k, info] of jiraMarks) {
    if (info.state === 'pending') addClear(k, 2, info.why || '[[JIRA]] 明确标注未处理');
    else if (info.state === 'unfixed') unfixed.push({ key: k, why: info.why || '[[JIRA]] 标注未修复' });
  }
  const deferred = extractExplicitDeferredKeys(stepTexts, projects);
  for (const [k, line] of deferred) {
    const mk = jiraMarks.get(k);
    if (mk?.state === 'fixed' && verifiedDone.has(k)) continue;
    if (mk?.state === 'unfixed') continue;
    addClear(k, 2, `交付记录明确留待下批（${line}）`);
  }

  // 优先级 3：原始查询结果或任务中明确列出的目标编号，扣除已证实完成项与已标注固定/未修复项
  const taskClassified = classifyExplicitKeys(run.task || '', projects);
  const taskRefSet = new Set(taskClassified.refOrExcludedKeys.map((x) => x.key));
  const discoveredList = run.discoveredJiraKeys || [];
  for (const k of [...discoveredList, ...taskClassified.targetKeys]) {
    if (verifiedDone.has(k)) continue;
    if (jiraMarks.get(k)?.state === 'unfixed') continue;
    if (pendingPost.some((p) => p.key === k)) continue;
    addClear(k, 3, '原始任务/查询范围中未证实完成');
  }

  // 优先级 4：仅在自由正文里提及的编号（排除已证实完成、明确候选、未修复、待补收尾、参考/历史根因语境）
  const lowConfidenceSuggestions = [];
  const known = new Set([
    ...verifiedDone,
    ...clearCandidates.keys(),
    ...unfixed.map((u) => u.key),
    ...pendingPost.map((p) => p.key),
    ...taskRefSet,
  ]);
  const allFreeKeys = new Set();
  const refFreeKeys = new Set();
  for (const txt of stepTexts) {
    const cls = classifyExplicitKeys(txt, projects);
    for (const r of cls.refOrExcludedKeys) refFreeKeys.add(r.key);
    for (const k of cls.allKeys) allFreeKeys.add(k);
  }
  for (const k of allFreeKeys) {
    if (known.has(k)) continue;
    if (refFreeKeys.has(k)) continue; // 自由正文中明确用于解释历史根因/参考的编号直接排除
    lowConfidenceSuggestions.push({ key: k, tier: 4, reason: '仅在自由正文中提及，需人工确认是否纳入' });
  }

  // 实时回查 Jira 状态（如已配置 Jira 且 checkLive=true）；401/403 立即停止
  const candidateKeys = [...clearCandidates.keys()];
  let remainingOpen = [];
  let alreadyClosed = [];
  let missingKeys = [];
  let liveChecked = false;
  let authError = null;

  if (checkLive && candidateKeys.length && conf.baseUrl && conf.user && conf.pass) {
    try {
      const meta = await J.fetchIssuesMeta({ ...conf, signal }, candidateKeys);
      liveChecked = true;
      remainingOpen = meta.openIssues.map((it) => ({ ...it, ...clearCandidates.get(it.key) }));
      alreadyClosed = meta.skippedClosed.map((it) => ({ ...it, ...clearCandidates.get(it.key) }));
      missingKeys = meta.missingKeys;
    } catch (e) {
      if (e.auth) {
        authError = e.message;
        throw e; // 认证失败必须停止
      }
      throw e;
    }
  } else {
    remainingOpen = candidateKeys.map((k) => ({ key: k, summary: '', status: '', ...clearCandidates.get(k) }));
  }

  return {
    runId: run.id || path.basename(runDir),
    runDir,
    liveChecked,
    authError,
    remainingOpen,
    alreadyClosed,
    missingKeys,
    pendingPost,
    unfixed,
    lowConfidenceSuggestions,
    verifiedDone: [...verifiedDone],
  };
}
