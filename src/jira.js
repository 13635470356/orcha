// Jira 回写：读单子 / 写「原因分析」「影响的服务」/ 加备注评论 / 按状态名流转。
// 逻辑移植自 jira-fix-bug 技能的 scripts/jira.mjs（Jira Server REST API v2，Basic 认证）。
// 配置来自 config.integrations.jira：baseUrl, user, pass, projects, causeField, serviceField, resolvedStatus, pushedStatus
// 用户名/密码未填写时回退到环境变量 JIRA_USER / JIRA_PASS。
import fs from 'node:fs';
import path from 'node:path';

export const CAUSE_SECTIONS = ['【问题原因】', '【解决方案】', '【影响范围】', '【预防措施】'];
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

// 回写内容敏感信息拦截：手机号 / 内网 IP / 口令类键值 / 账号类键值
const SENSITIVE_PATTERNS = [
  { name: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  // 只拦内网网段；10 开头要求完整四段，避免误伤 1.2.3.4、Node 10.2.3 这类版本号
  { name: '内网 IP', re: /(?<![\d.])(?:10(?:\.\d{1,3}){3}|(?:192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2})(?![\d.])/ },
  { name: '口令/密钥', re: /(密码|口令)[\s:：=是为]*(?=\S*\d)[A-Za-z0-9!@#$%^&*._/-]{3,}|\b(password|passwd|pwd|token|secret)\s*[:：=]\s*\S{3,}/i },
  { name: '账号', re: /(账号|帐号|用户名)[\s:：=是为]*(?=\S*\d)[A-Za-z0-9@._/-]{3,}|用户\s*[:：=]\s*\S*\d|\b(user(?:name)?|account)\s*[:：=]\s*\S*\d/i },
];

/** 带 HTTP 状态码的错误；401/403 时 auth=true，调用方应停止后续所有 Jira 请求（反复重试可能锁号） */
export class JiraError extends Error {
  constructor(message, { status = 0, auth = false, uncertain = false } = {}) {
    super(message);
    Object.assign(this, { status, auth, uncertain });
  }
}

export const cleanName = (v) => String(v || '').replace(/\r/g, '').trim();
export const normalizeText = (v) => { const s = String(v || ''); return (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s).replace(/\r\n/g, '\n').trim(); };
const splitList = (v) => (Array.isArray(v) ? v.map((s) => String(s || '').trim()).filter(Boolean) : String(v || '').split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean));

/** 默认排除的已结束/已处理状态名（优先使用实例已核实的 openStatusIds，名称用于显示与兼容） */
export const DEFAULT_CLOSED_STATUSES = ['已解决', '开发联测', '测试中', '测试完成', '已关闭', '已取消', 'Resolved', 'Closed', 'Done', 'Cancelled'];

/** 未配置 bugTypeIds 时按类型名称在本地识别缺陷类（Bug / Sub Bug / 缺陷 / 子缺陷等） */
export const BUG_TYPE_NAME_RE = /bug|缺陷/i;

/** 设置项留空时的默认值（字段 id 来自 jira-fix-bug 技能对公司 Jira 的实测）；设置页也用它回填 */
export const JIRA_DEFAULTS = {
  causeField: 'customfield_12400',
  serviceField: 'customfield_12700',
  resolvedStatus: '已解决',
  pushedStatus: '开发联测',
};

/** 合并设置与环境变量，返回可用配置；缺项时 missing 列出缺什么 */
export function getJiraConfig(cfg) {
  const j = cfg?.integrations?.jira || {};
  const resolvedStatus = cleanName(j.resolvedStatus) || JIRA_DEFAULTS.resolvedStatus;
  const pushedStatus = cleanName(j.pushedStatus) || JIRA_DEFAULTS.pushedStatus;
  const closedStatuses = [...new Set([
    ...DEFAULT_CLOSED_STATUSES,
    resolvedStatus,
    pushedStatus,
    ...splitList(j.closedStatuses),
  ])];
  const conf = {
    baseUrl: String(j.baseUrl || '').trim().replace(/\/+$/, ''),
    user: j.user || process.env.JIRA_USER || '',
    pass: j.pass || process.env.JIRA_PASS || '',
    projects: splitList(j.projects).map((p) => p.toUpperCase()),
    causeField: String(j.causeField || '').trim() || JIRA_DEFAULTS.causeField,
    serviceField: String(j.serviceField || '').trim() || JIRA_DEFAULTS.serviceField,
    resolvedStatus,
    pushedStatus,
    openStatusIds: splitList(j.openStatusIds),
    bugTypeIds: splitList(j.bugTypeIds),
    closedStatuses,
  };
  const labels = { baseUrl: 'Jira 地址', user: '用户名', pass: '密码', causeField: '原因分析字段 id', serviceField: '影响的服务字段 id' };
  const missing = Object.keys(labels).filter((k) => !conf[k]).map((k) => labels[k]);
  if (!conf.projects.length) missing.push('项目前缀');
  return { conf, missing };
}

/** 从文本里提取配置的项目前缀开头的编号（如 WUYE-123），去重、保持出现顺序 */
export function extractJiraKeys(text, projects) {
  if (!projects?.length) return [];
  const esc = projects.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?<![A-Za-z0-9_])(?:${esc.join('|')})-\\d+(?!\\d)`, 'gi');
  return [...new Set((String(text || '').match(re) || []).map((k) => k.toUpperCase()))].filter((k) => ISSUE_KEY_RE.test(k));
}

/** 合并“停止”信号与超时（Node 18 没有 AbortSignal.any 时手动合并） */
function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(ms);
  if (!signal) return t;
  if (AbortSignal.any) return AbortSignal.any([signal, t]);
  const c = new AbortController();
  for (const s of [signal, t]) {
    if (s.aborted) c.abort();
    else s.addEventListener('abort', () => c.abort(), { once: true });
  }
  return c.signal;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new JiraError('已停止'));
    const onAbort = () => { clearTimeout(t); reject(new JiraError('已停止')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    t.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestJira(conf, method, apiPath, body, opts = {}) {
  // 兼容旧签名 requestJira(conf, method, apiPath, body, retriedBool)
  const options = typeof opts === 'boolean' ? { attempt: opts ? 1 : 0 } : opts;
  const readOnly = options.readOnly ?? (method === 'GET');
  const maxRetries = options.maxRetries ?? (readOnly ? (method === 'GET' ? 1 : 2) : 0);
  const retryDelayMs = options.retryDelayMs ?? (conf.retryDelayMs ?? 300);
  const attempt = options.attempt || 0;

  const auth = 'Basic ' + Buffer.from(`${conf.user}:${conf.pass}`).toString('base64');
  let res;
  try {
    res = await fetch(conf.baseUrl + apiPath, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: withTimeout(conf.signal, 60000),
    });
  } catch (e) {
    // 只读操作（GET 或只读搜索 POST）允许有限退避重试；写请求绝不重试，避免重复写入/评论
    if (readOnly && attempt < maxRetries && !conf.signal?.aborted) {
      if (attempt > 0 || method !== 'GET') await sleepAbortable(retryDelayMs * (2 ** attempt), conf.signal);
      return requestJira(conf, method, apiPath, body, { ...options, readOnly, maxRetries, retryDelayMs, attempt: attempt + 1 });
    }
    throw new JiraError(`${method} ${apiPath} 请求异常：${e.message}${e.cause?.code ? `（${e.cause.code}）` : ''}`, { uncertain: !readOnly });
  }
  const text = await res.text();
  if (!res.ok) {
    const auth401 = res.status === 401 || res.status === 403;
    if (auth401) {
      throw new JiraError(`HTTP ${res.status} ${method} ${apiPath}：${text.slice(0, 300)}（认证/权限失败，已停止所有 Jira 操作，请检查设置里的用户名和密码，不会自动重试）`, { status: res.status, auth: true });
    }
    if (readOnly && (res.status === 429 || res.status === 503) && attempt < maxRetries && !conf.signal?.aborted) {
      await sleepAbortable(retryDelayMs * (2 ** attempt), conf.signal);
      return requestJira(conf, method, apiPath, body, { ...options, readOnly, maxRetries, retryDelayMs, attempt: attempt + 1 });
    }
    throw new JiraError(`HTTP ${res.status} ${method} ${apiPath}：${text.slice(0, 300)}`, { status: res.status, auth: false });
  }
  return text ? JSON.parse(text) : null;
}

/** 读单子：摘要、状态，以及描述/环境/备注原文（用于敏感信息交叉比对） */
export async function getIssue(conf, key) {
  const issue = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,status,description,environment,comment`);
  const f = issue.fields;
  const comments = (f.comment?.comments || []).map((c) => normalizeText(c.body)).join('\n');
  return {
    key: issue.key, summary: cleanName(f.summary), status: cleanName(f.status?.name), statusId: f.status?.id ? String(f.status.id) : '',
    description: normalizeText(f.description), rawText: [normalizeText(f.description), normalizeText(f.environment), comments].join('\n'),
  };
}

/** 读取单子当前回写字段、评论与状态（用于不确定网络错误后的幂等核对） */
export async function inspectIssueState(conf, key) {
  const issue = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status,comment,${conf.causeField},${conf.serviceField}`);
  const f = issue.fields || {};
  return {
    key: issue.key,
    status: cleanName(f.status?.name),
    statusId: f.status?.id ? String(f.status.id) : '',
    cause: normalizeText(f[conf.causeField]),
    service: normalizeText(f[conf.serviceField]),
    comments: (f.comment?.comments || []).map((c) => normalizeText(c.body)),
  };
}

// ───────── 安全 JQL 构造、版本解析、全分页搜索与元信息核对 ─────────
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const NUMERIC_ID_RE = /^\d+$/;
const USER_KEY_RE = /^[A-Za-z0-9._@-]+$/;

export function escapeJqlString(s) {
  return `"${String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function isIssueOpen(issue, conf = {}) {
  const openIds = conf.openStatusIds || [];
  if (openIds.length && issue.statusId) return openIds.includes(String(issue.statusId));
  const status = cleanName(issue.status);
  if (!status) return true;
  const closed = new Set((conf.closedStatuses || DEFAULT_CLOSED_STATUSES).map((s) => cleanName(s).toLowerCase()));
  return !closed.has(status.toLowerCase());
}

/** 仅从受支持的结构化字段生成安全 JQL，绝不拼接模型自由生成的 JQL */
export function buildSafeJql(filters = {}, conf = {}) {
  const clauses = [];
  if (Array.isArray(filters.keys) && filters.keys.length) {
    const validKeys = filters.keys.map((k) => String(k || '').toUpperCase().trim()).filter((k) => ISSUE_KEY_RE.test(k));
    if (!validKeys.length) throw new JiraError('没有有效的 Jira 单号');
    clauses.push(`key in (${validKeys.join(', ')})`);
  } else {
    const projs = (filters.projects?.length ? filters.projects : conf.projects || [])
      .map((p) => String(p || '').toUpperCase().trim())
      .filter((p) => PROJECT_KEY_RE.test(p));
    if (projs.length === 1) clauses.push(`project = ${projs[0]}`);
    else if (projs.length > 1) clauses.push(`project in (${projs.join(', ')})`);

    if (filters.assignee === 'currentUser()') {
      clauses.push('assignee = currentUser()');
    } else if (filters.assignee) {
      const a = String(filters.assignee).trim();
      if (!USER_KEY_RE.test(a) && !/^[\u4e00-\u9fa5A-Za-z0-9._@\s-]+$/.test(a)) throw new JiraError(`经办人格式不合法：${a}`);
      clauses.push(`assignee = ${escapeJqlString(a)}`);
    }

    if (filters.fixVersionId != null && String(filters.fixVersionId).trim()) {
      const vid = String(filters.fixVersionId).trim();
      if (!NUMERIC_ID_RE.test(vid)) throw new JiraError(`版本 ID 不合法：${vid}`);
      clauses.push(`fixVersion = ${vid}`);
    } else if (filters.fixVersion) {
      clauses.push(`fixVersion = ${escapeJqlString(String(filters.fixVersion).trim())}`);
    }

    // 显式状态只接受已解析的状态 ID（resolveStatusIds）：JQL 不认界面翻译后的状态显示名
    const statusIds = (filters.statusIds || []).map((id) => String(id).trim()).filter((id) => NUMERIC_ID_RE.test(id));
    if (filters.statuses?.length && !statusIds.length) throw new JiraError(`状态「${filters.statuses.join('、')}」需先用 resolveStatusIds 解析为状态 ID`);
    const openStatusIds = (filters.openStatusIds?.length ? filters.openStatusIds : conf.openStatusIds || [])
      .map((id) => String(id).trim()).filter((id) => NUMERIC_ID_RE.test(id));
    if (statusIds.length) {
      clauses.push(`status in (${statusIds.join(', ')})`);
    } else if (openStatusIds.length) {
      clauses.push(`status in (${openStatusIds.join(', ')})`);
    } else if (filters.includeClosed !== true) {
      const exclude = (filters.excludeStatuses?.length ? filters.excludeStatuses : conf.closedStatuses || DEFAULT_CLOSED_STATUSES)
        .map((s) => cleanName(s)).filter(Boolean);
      if (exclude.length) clauses.push(`status not in (${exclude.map(escapeJqlString).join(', ')})`);
    }

    const bugTypeIds = (filters.bugTypeIds?.length ? filters.bugTypeIds : conf.bugTypeIds || [])
      .map((id) => String(id).trim()).filter((id) => NUMERIC_ID_RE.test(id));
    if (bugTypeIds.length && filters.onlyBugs !== false) {
      clauses.push(`issuetype in (${bugTypeIds.join(', ')})`);
    } else if (Array.isArray(filters.issueTypes) && filters.issueTypes.length) {
      clauses.push(`issuetype in (${filters.issueTypes.map((t) => escapeJqlString(cleanName(t))).join(', ')})`);
    }

    if (filters.text && String(filters.text).trim()) {
      clauses.push(`text ~ ${escapeJqlString(String(filters.text).trim())}`);
    }
  }
  const orderBy = filters.orderBy === 'priority' ? 'priority DESC, key ASC' : 'key ASC';
  return clauses.length ? `${clauses.join(' AND ')} ORDER BY ${orderBy}` : `ORDER BY ${orderBy}`;
}

export const META_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'parent', 'issuelinks', 'components', 'description', 'fixVersions', 'assignee', 'attachment'];

export function normalizeIssueMeta(it) {
  const f = it?.fields || {};
  const links = (f.issuelinks || []).map((lk) => ({
    id: lk.id ? String(lk.id) : '',
    type: cleanName(lk.type?.name),
    inward: cleanName(lk.type?.inward),
    outward: cleanName(lk.type?.outward),
    inwardKey: lk.inwardIssue?.key || null,
    inwardStatus: cleanName(lk.inwardIssue?.fields?.status?.name),
    inwardSummary: cleanName(lk.inwardIssue?.fields?.summary),
    outwardKey: lk.outwardIssue?.key || null,
    outwardStatus: cleanName(lk.outwardIssue?.fields?.status?.name),
    outwardSummary: cleanName(lk.outwardIssue?.fields?.summary),
  }));
  return {
    key: it.key,
    summary: cleanName(f.summary),
    status: cleanName(f.status?.name),
    statusId: f.status?.id ? String(f.status.id) : '',
    issueType: cleanName(f.issuetype?.name),
    issueTypeId: f.issuetype?.id ? String(f.issuetype.id) : '',
    priority: cleanName(f.priority?.name),
    parent: f.parent?.key ? { key: f.parent.key, summary: cleanName(f.parent.fields?.summary) } : null,
    issuelinks: links,
    components: (f.components || []).map((c) => cleanName(c.name)).filter(Boolean),
    fixVersions: (f.fixVersions || []).map((v) => ({ id: v.id ? String(v.id) : '', name: cleanName(v.name) })),
    assignee: cleanName(f.assignee?.name || f.assignee?.displayName || ''),
    description: normalizeText(f.description),
    // 只取附件清单（不下载内容），供拆单提示词列出、提醒定位步逐个查看
    attachments: (f.attachment || []).map((a) => ({
      id: a.id ? String(a.id) : '',
      filename: cleanName(a.filename),
      mimeType: cleanName(a.mimeType),
      size: Number(a.size) || 0,
    })).filter((a) => a.filename),
  };
}

/** 列出指定项目的全部版本（用于将自然语言版本名解析为准确的版本 ID） */
export async function listProjectVersions(conf, project) {
  const p = String(project || '').toUpperCase().trim();
  if (!PROJECT_KEY_RE.test(p)) throw new JiraError(`项目前缀不合法：${project}`);
  const data = await requestJira(conf, 'GET', `/rest/api/2/project/${encodeURIComponent(p)}/versions`, undefined, { readOnly: true, maxRetries: 2 });
  return (Array.isArray(data) ? data : []).map((v) => ({
    id: String(v.id || ''),
    name: cleanName(v.name),
    project: p,
    archived: !!v.archived,
    released: !!v.released,
  }));
}

/**
 * 解析版本名称（如 "V20261215（宿舍收费）" 或 "V20261215"）为项目版本列表里的准确版本 ID。
 * 无法唯一定位时返回 candidates，不擅自把括号内容改成标题关键字或静默忽略。
 */
export async function resolveFixVersion(conf, projects, rawQuery) {
  const q = cleanName(rawQuery);
  if (!q) return { status: 'not_found', version: null, candidates: [] };
  const norm = (s) => cleanName(s).replace(/（/g, '(').replace(/）/g, ')').replace(/\s+/g, '').toLowerCase();
  const target = norm(q);
  const all = [];
  for (const p of projects || []) {
    const vs = await listProjectVersions(conf, p);
    all.push(...vs);
  }
  const exact = all.filter((v) => norm(v.name) === target);
  if (exact.length === 1) return { status: 'matched', version: exact[0], candidates: exact };
  if (exact.length > 1) return { status: 'ambiguous', version: null, candidates: exact };
  // 次级：查询完全是某版本名的一部分，或版本名包含查询（如只写了 V20261215 匹配 V20261215(宿舍收费)）
  const partial = all.filter((v) => !v.archived && (norm(v.name).includes(target) || target.includes(norm(v.name))));
  if (partial.length === 1) return { status: 'matched', version: partial[0], candidates: partial };
  if (partial.length > 1) return { status: 'ambiguous', version: null, candidates: partial };
  return { status: 'not_found', version: null, candidates: all.filter((v) => !v.archived).slice(0, 20) };
}

/**
 * 把需求里写的状态名解析为状态 ID（GET /rest/api/2/status）。
 * Jira 返回的是界面语言下的显示名（如系统状态「待办」），JQL 按显示名查询会报「status 域中没有该值」，因此必须用 ID；
 * 同名状态（如两个「处理中」）全部纳入。找不到的名称列入 missing，由调用方阻断，不静默去掉条件。
 */
export async function resolveStatusIds(conf, names) {
  const data = await requestJira(conf, 'GET', '/rest/api/2/status', undefined, { readOnly: true, maxRetries: 2 });
  const all = (Array.isArray(data) ? data : []).map((s) => ({ id: String(s.id || ''), name: cleanName(s.name), raw: cleanName(s.untranslatedName) }));
  const ids = [];
  const missing = [];
  for (const n of names || []) {
    const t = cleanName(n).toLowerCase();
    const hit = all.filter((s) => NUMERIC_ID_RE.test(s.id) && (s.name.toLowerCase() === t || s.raw.toLowerCase() === t));
    if (hit.length) ids.push(...hit.map((s) => s.id)); else missing.push(n);
  }
  return { ids: [...new Set(ids)], missing };
}

/**
 * 通过 POST /rest/api/2/search 全分页查询，带稳定排序、单号去重及一致性核对。
 * 遇到空页未达总数、总数漂移或页内容重复时有限次重新核对；仍无法确认完整时返回 complete: false。
 */
export async function searchPaginated(conf, jql, { fields = META_FIELDS, pageSize = 50, maxReconcile = 2 } = {}) {
  const q = String(jql || '').trim();
  if (!q) throw new JiraError('JQL 查询语句为空');
  const limit = Math.max(1, Math.min(200, +pageSize || 50));

  let lastResult = null;
  for (let attempt = 0; attempt <= maxReconcile; attempt++) {
    const byKey = new Map();
    let startAt = 0;
    let pages = 0;
    let fetchedCount = 0;
    let reportedTotal = null;
    const anomalies = [];

    for (;;) {
      const data = await requestJira(conf, 'POST', '/rest/api/2/search', {
        jql: q,
        startAt,
        maxResults: limit,
        fields,
      }, { readOnly: true, maxRetries: 2 });
      pages++;
      const total = Number(data?.total ?? 0);
      const list = Array.isArray(data?.issues) ? data.issues : [];
      if (reportedTotal === null) reportedTotal = total;
      else if (total !== reportedTotal) {
        anomalies.push(`分页过程中总数漂移（首页 ${reportedTotal}，第 ${pages} 页 ${total}）`);
        reportedTotal = total;
      }

      if (list.length === 0) {
        if (byKey.size < reportedTotal) anomalies.push(`第 ${pages} 页返回空页，但仅获取 ${byKey.size}/${reportedTotal}`);
        break;
      }

      fetchedCount += list.length;
      let added = 0;
      for (const it of list) {
        if (it?.key && !byKey.has(it.key)) {
          byKey.set(it.key, it);
          added++;
        }
      }
      if (added === 0) {
        anomalies.push(`第 ${pages} 页全部为重复单号（startAt=${startAt}，已收集 ${byKey.size}/${reportedTotal}）`);
        break;
      }
      startAt += list.length;
      if (startAt >= reportedTotal) break;
      // 防御极端死循环（服务端返回异常 total）
      if (pages > 200) { anomalies.push('分页次数超过安全上限 200 页'); break; }
    }

    if (byKey.size !== (reportedTotal ?? 0)) {
      anomalies.push(`去重数量与总数不一致（unique=${byKey.size}，reportedTotal=${reportedTotal ?? 0}）`);
    }

    lastResult = {
      issues: [...byKey.values()],
      discovery: {
        jql: q,
        reportedTotal: reportedTotal ?? 0,
        fetchedCount,
        uniqueCount: byKey.size,
        pages,
        complete: anomalies.length === 0,
        anomalies,
        attempts: attempt + 1,
      },
    };
    if (lastResult.discovery.complete) return lastResult;
  }
  return lastResult;
}

/**
 * 零 JQL 全量搜索待处理单子：
 * pageSize 仅为单页大小，不作为整批上限；遍历全部页并核对完整性。
 */
export async function searchOpenBugs(conf, {
  assignee, projects, fixVersion, fixVersionId, text, pageSize = 50, statuses, statusIds,
  openStatusIds, bugTypeIds, excludeStatuses, issueTypes, onlyBugs = true, includeClosed = false, fields = META_FIELDS,
} = {}) {
  const filters = {
    assignee,
    projects: projects?.length ? projects : conf.projects,
    fixVersion,
    fixVersionId,
    text,
    statuses: statuses?.length ? statuses : undefined,
    statusIds: statusIds?.length ? statusIds : undefined,
    openStatusIds,
    bugTypeIds,
    excludeStatuses,
    issueTypes,
    onlyBugs,
    includeClosed,
  };
  const jql = buildSafeJql(filters, conf);
  const res = await searchPaginated(conf, jql, { fields, pageSize });
  const normalized = res.issues.map(normalizeIssueMeta);
  // 只查缺陷但没有可用的类型 ID / 显式类型名时，JQL 无法限定类型，改为按类型名称本地过滤（类型名不写进 JQL，避免实例不存在该名称时报错）
  const hasTypeIds = (bugTypeIds?.length ? bugTypeIds : conf.bugTypeIds || []).some((id) => NUMERIC_ID_RE.test(String(id).trim()));
  const localTypeFilter = onlyBugs !== false && !hasTypeIds && !issueTypes?.length;
  const openIssues = [];
  const skippedClosed = [];
  for (const it of normalized) {
    if (localTypeFilter && it.issueType && !BUG_TYPE_NAME_RE.test(it.issueType)) {
      skippedClosed.push({ key: it.key, summary: it.summary, status: it.status, reason: `非 Bug 类型：${it.issueType}` });
    } else if (filters.statusIds || isIssueOpen(it, conf)) {
      // 显式状态已由 JQL 限定，不再套用默认的已关闭判定
      openIssues.push(it);
    } else {
      skippedClosed.push({ key: it.key, summary: it.summary, status: it.status, reason: `状态为「${it.status}」` });
    }
  }
  return {
    issues: normalized,
    openIssues,
    skippedClosed,
    jql,
    discovery: {
      filters,
      ...(localTypeFilter ? { typeFilter: 'local-name' } : {}),
      ...res.discovery,
    },
  };
}

/**
 * 批量读取指定编号的元信息（分块 key in (...) + 分页），返回开放单、已关闭跳过单、缺失编号及完整度。
 * 缺失编号可能是不存在或无权限，必须显式列出，不能静默丢单。
 */
export async function fetchIssuesMeta(conf, keys, { chunkSize = 50, pageSize = 50, fields = META_FIELDS } = {}) {
  const requestedKeys = [...new Set((keys || []).map((k) => String(k || '').toUpperCase().trim()).filter((k) => ISSUE_KEY_RE.test(k)))];
  if (!requestedKeys.length) {
    return {
      requestedKeys: [], openIssues: [], skippedClosed: [], missingKeys: [],
      discovery: { filters: { keys: [] }, reportedTotal: 0, fetchedCount: 0, uniqueCount: 0, pages: 0, complete: true, anomalies: [] },
    };
  }
  const byKey = new Map();
  let reportedTotal = 0, fetchedCount = 0, pages = 0;
  let complete = true;
  const anomalies = [];
  const step = Math.max(1, Math.min(100, +chunkSize || 50));

  for (let i = 0; i < requestedKeys.length; i += step) {
    const chunk = requestedKeys.slice(i, i + step);
    const jql = buildSafeJql({ keys: chunk }, conf);
    const res = await searchPaginated(conf, jql, { fields, pageSize });
    reportedTotal += res.discovery.reportedTotal;
    fetchedCount += res.discovery.fetchedCount;
    pages += res.discovery.pages;
    if (!res.discovery.complete) {
      complete = false;
      anomalies.push(...res.discovery.anomalies);
    }
    for (const raw of res.issues) {
      const it = normalizeIssueMeta(raw);
      byKey.set(it.key, it);
    }
  }

  const openIssues = [];
  const skippedClosed = [];
  const missingKeys = [];
  for (const key of requestedKeys) {
    const it = byKey.get(key);
    if (!it) { missingKeys.push(key); continue; }
    if (isIssueOpen(it, conf)) openIssues.push(it);
    else skippedClosed.push({ key: it.key, summary: it.summary, status: it.status, reason: `状态为「${it.status}」` });
  }
  if (missingKeys.length) {
    complete = false;
    anomalies.push(`缺失 ${missingKeys.length} 个编号（不存在或无权限）：${missingKeys.join('、')}`);
  }
  return {
    requestedKeys,
    openIssues,
    skippedClosed,
    missingKeys,
    discovery: {
      filters: { keys: requestedKeys },
      reportedTotal,
      fetchedCount,
      uniqueCount: byKey.size,
      pages,
      complete,
      anomalies,
    },
  };
}

/** 按 JQL 查询单子列表（供旧定时任务兼容与全分页查询使用） */
export async function searchIssues(conf, jql, { maxResults = 50, paginate = false } = {}) {
  const q = String(jql || '').trim();
  if (!q) throw new JiraError('JQL 查询语句为空');
  if (paginate) {
    const res = await searchPaginated(conf, q, { fields: ['summary', 'status'], pageSize: maxResults });
    return res.issues.map((it) => ({
      key: it.key,
      summary: cleanName(it.fields?.summary),
      status: cleanName(it.fields?.status?.name),
    }));
  }
  const limit = Math.max(1, Math.min(200, +maxResults || 50));
  const data = await requestJira(conf, 'GET', `/rest/api/2/search?jql=${encodeURIComponent(q)}&fields=summary,status&maxResults=${limit}`);
  return (data?.issues || []).map((it) => ({
    key: it.key,
    summary: cleanName(it.fields?.summary),
    status: cleanName(it.fields?.status?.name),
  }));
}

/** 敏感信息检查：命中返回原因，否则返回空串。rawText 中出现过的账号类串（≥5 位且含数字）也不允许出现 */
export function findSensitive(text, rawText, key) {
  for (const p of SENSITIVE_PATTERNS) {
    const m = p.re.exec(text);
    if (m) return `疑似含${p.name}「${m[0].slice(0, 4)}…」`;
  }
  const tokens = new Set((String(rawText || '').match(/[A-Za-z0-9@._-]{5,}/g) || []).filter((s) => /\d/.test(s) && s !== key));
  for (const t of tokens) if (text.includes(t)) return `含 Jira 描述/备注中的疑似账号/口令串「${t.slice(0, 3)}…」`;
  return '';
}

/** 校验四段原因分析：标题各自独占行首、顺序正确、每段非空。通过返回空串，否则返回问题 */
export function validateCause(text) {
  const t = normalizeText(text);
  const idx = CAUSE_SECTIONS.map((s) => { const m = new RegExp(`^${s}`, 'm').exec(t); return m ? m.index : -1; });
  for (let k = 0; k < CAUSE_SECTIONS.length; k++) {
    if (idx[k] < 0) return `缺少行首段落标题 ${CAUSE_SECTIONS[k]}`;
    if (k > 0 && idx[k] < idx[k - 1]) return `段落顺序错误：${CAUSE_SECTIONS[k]} 应在 ${CAUSE_SECTIONS[k - 1]} 之后`;
    const end = k + 1 < CAUSE_SECTIONS.length ? idx[k + 1] : t.length;
    if (!t.slice(idx[k] + CAUSE_SECTIONS[k].length, end).trim()) return `段落 ${CAUSE_SECTIONS[k]} 内容为空`;
  }
  return '';
}

/** 找到达目标状态名的唯一流转；没有或有多个时抛错 */
async function findTransition(conf, key, target) {
  const all = (await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`)).transitions || [];
  const hits = all.filter((t) => cleanName(t.to?.name) === target);
  if (hits.length === 1) return hits[0];
  const avail = all.map((t) => `${cleanName(t.name)}→${cleanName(t.to?.name)}`).join('、') || '无';
  throw new JiraError(hits.length ? `有多个到达「${target}」的流转，请人工处理` : `当前状态没有到达「${target}」的流转（可用：${avail}）`);
}

/**
 * 回写：写原因分析 + 影响的服务 → 加备注评论 → 流转到 resolvedStatus → 回读校验。
 * 写入前把旧值备份到 backupDir。返回 { log: [每一步结果] }；失败抛 JiraError，消息里写明已完成的部分。
 * noTransition=true：只写内容不流转状态（AI 审核未通过、无法归属到具体单子时使用）
 */
export async function updateFix(conf, key, { cause, service, remark }, backupDir, { noTransition = false } = {}) {
  const done = [];
  const fail = (msg, e) => { throw new JiraError(`${msg}${done.length ? `（已完成：${done.join('、')}）` : ''}`, e || {}); };
  const editMeta = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}/editmeta`);
  for (const f of [conf.causeField, conf.serviceField]) if (!editMeta.fields?.[f]) fail(`编辑界面没有字段 ${f}（或当前用户无编辑权限）`);
  const cur = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status,${conf.causeField},${conf.serviceField}`);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, `${key}.cause-backup.txt`), cur.fields[conf.causeField] || '');
  fs.writeFileSync(path.join(backupDir, `${key}.service-backup.txt`), cur.fields[conf.serviceField] || '');
  const run = async (what, fn) => {
    try { await fn(); done.push(what); } catch (e) { fail(`${what}失败：${e.message}`, { status: e.status, auth: e.auth, uncertain: e.uncertain }); }
  };
  await run('写入原因分析和影响的服务', () => requestJira(conf, 'PUT', `/rest/api/2/issue/${encodeURIComponent(key)}`, { fields: { [conf.causeField]: cause.replace(/\n/g, '\r\n'), [conf.serviceField]: service } }));
  await run('添加备注评论', () => requestJira(conf, 'POST', `/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { body: remark }));
  // 已在「已解决」或更靠后的「开发联测」（返工修复）时不流转，避免把单子拉回去
  const curStatus = cleanName(cur.fields.status?.name);
  const keep = noTransition || [conf.resolvedStatus, conf.pushedStatus].includes(curStatus);
  if (!keep) {
    await run(`流转到「${conf.resolvedStatus}」`, async () => {
      const tr = await findTransition(conf, key, conf.resolvedStatus);
      await requestJira(conf, 'POST', `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } });
    });
  }
  const expect = keep ? curStatus : conf.resolvedStatus;
  // 逐项回读
  let after;
  try {
    after = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status,comment,${conf.causeField},${conf.serviceField}`);
  } catch (e) {
    fail(`回读失败（${e.message}），请人工核对`, { status: e.status, auth: e.auth });
  }
  const problems = [];
  if (normalizeText(after.fields[conf.causeField]) !== normalizeText(cause)) problems.push('原因分析回读不一致');
  if (normalizeText(after.fields[conf.serviceField]) !== normalizeText(service)) problems.push('影响的服务回读不一致');
  if (!(after.fields.comment?.comments || []).some((c) => normalizeText(c.body) === normalizeText(remark))) problems.push('评论中未找到备注');
  if (cleanName(after.fields.status?.name) !== expect) problems.push(`状态为「${cleanName(after.fields.status?.name)}」`);
  if (problems.length) fail(`回读校验不通过：${problems.join('；')}，请人工核对`);
  return { log: done, status: expect };
}

/** 只加一条评论（不改字段、不流转），写请求不重试 */
export async function addComment(conf, key, body) {
  await requestJira(conf, 'POST', `/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { body });
  return { ok: true };
}

/** 按状态名流转；已在该状态时直接返回 */
export async function transitionTo(conf, key, target) {
  const cur = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status`);
  if (cleanName(cur.fields.status?.name) === target) return { already: true };
  const tr = await findTransition(conf, key, target);
  await requestJira(conf, 'POST', `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } });
  const after = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status`);
  if (cleanName(after.fields.status?.name) !== target) throw new JiraError(`流转后状态为「${cleanName(after.fields.status?.name)}」，不是「${target}」，请人工核对`);
  return { already: false };
}
