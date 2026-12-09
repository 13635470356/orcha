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
class JiraError extends Error {
  constructor(message, { status = 0, auth = false, uncertain = false } = {}) {
    super(message);
    Object.assign(this, { status, auth, uncertain });
  }
}

export const cleanName = (v) => String(v || '').replace(/\r/g, '').trim();
export const normalizeText = (v) => { const s = String(v || ''); return (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s).replace(/\r\n/g, '\n').trim(); };
const splitList = (v) => String(v || '').split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);

/** 设置项留空时的默认值（字段 id 来自 jira-fix-bug 技能对公司 Jira 的实测）；设置页也用它回填 */
export const JIRA_DEFAULTS = {
  causeField: 'customfield_12400',
  serviceField: 'customfield_12700',
  resolvedStatus: '已解决',
  pushedStatus: '开发联测',
};

/** 合并设置与环境变量，返回可用配置；缺项时 missing 列出缺什么 */
export function getJiraConfig(cfg) {
  const j = cfg.integrations?.jira || {};
  const conf = {
    baseUrl: String(j.baseUrl || '').trim().replace(/\/+$/, ''),
    user: j.user || process.env.JIRA_USER || '',
    pass: j.pass || process.env.JIRA_PASS || '',
    projects: splitList(j.projects).map((p) => p.toUpperCase()),
    causeField: String(j.causeField || '').trim() || JIRA_DEFAULTS.causeField,
    serviceField: String(j.serviceField || '').trim() || JIRA_DEFAULTS.serviceField,
    resolvedStatus: cleanName(j.resolvedStatus) || JIRA_DEFAULTS.resolvedStatus,
    pushedStatus: cleanName(j.pushedStatus) || JIRA_DEFAULTS.pushedStatus,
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

async function requestJira(conf, method, apiPath, body, retried = false) {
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
    // 复用的长连接在空闲（如主工具起草期间）后被服务端关闭会报 ECONNRESET：GET 幂等，重试一次；写请求不重试，避免重复写入
    if (method === 'GET' && !retried && !conf.signal?.aborted) return requestJira(conf, method, apiPath, body, true);
    // 网络异常：写请求可能已经生效，无法确认
    throw new JiraError(`${method} ${apiPath} 请求异常：${e.message}${e.cause?.code ? `（${e.cause.code}）` : ''}`, { uncertain: method !== 'GET' });
  }
  const text = await res.text();
  if (!res.ok) {
    const auth401 = res.status === 401 || res.status === 403;
    throw new JiraError(`HTTP ${res.status} ${method} ${apiPath}：${text.slice(0, 300)}${auth401 ? '（认证/权限失败，已停止所有 Jira 操作，请检查设置里的用户名和密码，不会自动重试）' : ''}`, { status: res.status, auth: auth401 });
  }
  return text ? JSON.parse(text) : null;
}

/** 读单子：摘要、状态，以及描述/环境/备注原文（用于敏感信息交叉比对） */
export async function getIssue(conf, key) {
  const issue = await requestJira(conf, 'GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,status,description,environment,comment`);
  const f = issue.fields;
  const comments = (f.comment?.comments || []).map((c) => normalizeText(c.body)).join('\n');
  return {
    key: issue.key, summary: cleanName(f.summary), status: cleanName(f.status?.name),
    description: normalizeText(f.description), rawText: [normalizeText(f.description), normalizeText(f.environment), comments].join('\n'),
  };
}

/** 按 JQL 查询单子列表（供定时任务按 Jira 一单一 run 拆分使用） */
export async function searchIssues(conf, jql, { maxResults = 50 } = {}) {
  const q = String(jql || '').trim();
  if (!q) throw new JiraError('JQL 查询语句为空');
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
 */
export async function updateFix(conf, key, { cause, service, remark }, backupDir) {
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
  const keep = [conf.resolvedStatus, conf.pushedStatus].includes(curStatus);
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
