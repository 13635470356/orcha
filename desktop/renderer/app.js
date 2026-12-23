/* orcha 桌面版界面（Electron 和网页模式共用） */
'use strict';

// ───────── 传输层：Electron 用 preload 暴露的 window.orcha；网页模式用 HTTP + SSE ─────────
const A = window.orcha || (() => {
  const token = new URLSearchParams(location.search).get('t') || '';
  const subs = {};
  const es = new EventSource(`/events?t=${token}`);
  es.onmessage = (m) => { const { channel, payload } = JSON.parse(m.data); (subs[channel] || []).forEach((cb) => cb(payload)); };
  return {
    desktop: false,
    async call(channel, ...args) {
      const r = await fetch(`/api/${encodeURIComponent(channel)}`, { method: 'POST', headers: { 'x-orcha-token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error);
      return j.result;
    },
    on(channel, cb) { (subs[channel] ||= []).push(cb); },
  };
})();
const call = async (ch, ...args) => {
  try { return await A.call(ch, ...args); } catch (e) { throw new Error(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
};

// ───────── 小工具 ─────────
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
// Markdown：AI 输出里的原始 HTML 一律转义，不执行
marked.use({ gfm: true, breaks: true, renderer: { html: (t) => esc(typeof t === 'string' ? t : t.text) } });
const md = (s) => h('div', { class: 'md', html: marked.parse(String(s || '')) });
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 5000 : 2600);
}
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };
const fmtMs = (ms) => (ms < 60000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 60000).toFixed(1)}m`);
const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;

const lsGet = (k) => localStorage.getItem(`orcha.${k}`) ?? localStorage.getItem(`aiflow.${k}`);
const lsSet = (k, v) => localStorage.setItem(`orcha.${k}`, v);
const lsDel = (k) => { localStorage.removeItem(`orcha.${k}`); localStorage.removeItem(`aiflow.${k}`); };

const S = { cwd: lsGet('cwd') || '', tools: null, info: null, page: 'run' };

// ───────── 通用弹窗 ─────────
function openModal({ title, icon, wide, body, footer, closable = true, onClose }) {
  const root = $('#modal-root');
  const box = h('div', { class: 'modal' + (wide ? ' wide' : '') },
    h('div', { class: 'modal-h' }, icon || null, h('h2', {}, title)),
    h('div', { class: 'modal-b' }, body),
    footer ? h('div', { class: 'modal-f' }, footer) : null);
  const bd = h('div', { class: 'backdrop' }, box);
  if (openModal.asRequest) bd.dataset.req = '1';
  const after = () => setTimeout(() => window.pumpRequests?.(), 30); // 你的弹窗关掉后，再弹出排队的拍板请求
  const close = () => { bd.remove(); after(); };                       // 按钮关闭：不触发 onClose
  const dismiss = () => { bd.remove(); onClose?.(); after(); };        // 点遮罩关闭：视为取消
  if (closable) bd.addEventListener('mousedown', (e) => { if (e.target === bd) dismiss(); });
  root.append(bd);
  setTimeout(() => box.querySelector('textarea, input, .btn.primary')?.focus(), 30);
  return { close, el: box };
}
function dialog({ title, text, input, value = '', buttons }) {
  return new Promise((resolve) => {
    const inp = input ? h('input', { type: 'text', value, placeholder: input }) : null;
    let m;
    const done = (v) => { m.close(); resolve(v); };
    const btns = buttons.map((b) => h('button', { class: 'btn ' + (b.cls || ''), onclick: () => done(inp && b.value !== null ? { key: b.value, text: inp.value.trim() } : b.value) }, b.label));
    m = openModal({ title, body: [text ? h('p', { class: 'hint' }, text) : null, inp], footer: btns, onClose: () => resolve(null) });
    inp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') btns.at(-1).click(); });
  });
}

// ───────── 导航与项目 ─────────
function go(page) {
  S.page = page;
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.id !== `page-${page}`));
  ({ run: loadRunForm, schedules: loadSchedules, history: loadHistory, workflows: loadWorkflows, tools: loadTools, stats: loadStats, settings: loadSettings })[page]?.();
}
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));

function renderProject() {
  $('#project-name').textContent = S.cwd ? baseName(S.cwd) : '未选择（点击选择）';
  $('#project-path').textContent = S.cwd || '';
}
async function useProject(dir) {
  const r = await call('project:use', dir);
  S.cwd = r.cwd; lsSet('cwd', S.cwd); renderProject();
  if (!r.isGit) toast('提示：这个文件夹不是 git 仓库，审核步骤依赖 git diff，也不方便回滚', true);
  go(S.page);
}
async function pickProjectDialog(current = S.cwd) {
  const info = await call('app:info');
  const recent = (info.recent || []).filter((p) => p !== current);
  return new Promise((resolve) => {
    const list = h('div', { class: 'steps' }, recent.map((p) => h('div', { class: 'stp', style: 'cursor:pointer', onclick: () => { m.close(); resolve(p); } }, h('div', { class: 'ti' }, baseName(p)), h('div', { class: 'path', style: 'font-size:12px;color:var(--text-3)' }, p))));
    const inp = h('input', { type: 'text', placeholder: '或粘贴文件夹路径，例如 D:\\code\\my-app', value: current || '' });
    const m = openModal({
      title: '选择项目文件夹',
      body: [recent.length ? h('div', { class: 'section-t' }, '最近使用') : null, recent.length ? list : null, inp],
      footer: [
        A.desktop ? h('button', { class: 'btn', onclick: async () => { const d = await call('os:pickFolder'); if (d) { m.close(); resolve(d); } } }, '浏览…') : null,
        h('button', { class: 'btn primary', onclick: () => { m.close(); resolve(inp.value.trim()); } }, '使用此路径'),
      ],
      onClose: () => resolve(null),
    });
  });
}
$('#project-box').addEventListener('click', guard(async () => {
  const pick = await pickProjectDialog();
  if (pick) { await useProject(pick); if (!formCwd()) { $('#run-cwd').value = pick; loadFormWorkflows(); } }
}));

// ───────── 工具页 ─────────
async function loadTools(data) {
  S.tools = data || (await call('tools:list'));
  const t = $('#tools-table');
  t.innerHTML = '';
  t.append(h('tr', {}, ['工具', '状态', '擅长 / 说明', ''].map((x) => h('th', {}, x))));
  for (const tool of S.tools.tools) {
    const det = tool.detected;
    const isMain = S.tools.main === tool.id;
    const row = h('tr', {},
      h('td', {}, h('div', { style: 'font-weight:600' }, tool.name, ' ', isMain ? h('span', { class: 'chip acc' }, '★ 主工具') : null),
        h('div', { class: 'path' }, tool.id, det ? ` · ${det.path}` : '')),
      h('td', {}, det ? h('span', { class: 'chip ok' }, '✔ ', det.version) : h('span', { class: 'chip' }, '未安装'),
        tool.unverified ? h('div', { style: 'font-size:11.5px;color:var(--text-3);margin-top:4px' }, '调用参数未验证') : null,
        tool.custom ? h('div', { style: 'font-size:11.5px;color:var(--text-3);margin-top:4px' }, '自定义') : null),
      h('td', { style: 'color:var(--text-2);font-size:13px' }, tool.strengths, tool.note ? h('div', { style: 'color:var(--warn);font-size:12px;margin-top:4px' }, tool.note) : null),
      h('td', { style: 'text-align:right;white-space:nowrap' },
        det && !isMain ? h('button', { class: 'btn small', onclick: guard(async () => { await loadTools(await call('tools:setMain', tool.id)); toast(`主工具已设为 ${tool.name}`); }) }, '设为主工具') : null, ' ',
        h('button', { class: 'btn small', onclick: guard(async () => toggleSkills(row, tool)) }, '查看能力')));
    t.append(row);
  }
}
async function toggleSkills(row, tool) {
  if (row.nextSibling?.classList?.contains('skills')) { row.nextSibling.remove(); return; }
  const info = await call('tools:skills', tool.id, S.cwd);
  const label = { skill: 'Skill', command: '斜杠命令', agent: '子代理', plugin: '插件', rules: '规则文件', mcp: 'MCP 配置' };
  const cell = h('td', { colspan: 4 });
  if (!Object.keys(info).length) cell.append(h('div', { style: 'color:var(--text-3)' }, '没有发现（或未配置 skillDirs）'));
  for (const [kind, list] of Object.entries(info)) {
    for (const { path, items } of list) {
      cell.append(h('h4', {}, label[kind] || kind), h('div', { class: 'path' }, path));
      if (items[0] !== '(存在)') cell.append(h('div', { style: 'display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px' }, items.slice(0, 60).map((i) => h('span', { class: 'chip' }, i))));
    }
  }
  cell.append(h('div', { style: 'color:var(--text-3);font-size:12px;margin-top:6px' }, '这些能力由 CLI 自己加载。在工作流步骤里用 "use" 指定要优先使用的能力。'));
  row.after(h('tr', { class: 'skills' }, cell));
}
$('#tools-detect').addEventListener('click', guard(async (e) => {
  const b = e.currentTarget; b.disabled = true; b.textContent = '检测中…';
  try { await loadTools(await call('tools:detect')); toast('检测完成'); } finally { b.disabled = false; b.textContent = '重新检测'; }
}));

// ───────── 工作流页 ─────────
const WF = { list: [], cur: null, dirty: false };
const scopeLabel = { project: '项目', user: '用户', builtin: '内置' };
async function loadWorkflows(selectFile) {
  if (!S.tools) S.tools = await call('tools:list');
  WF.list = await call('wf:list', S.cwd);
  const box = $('#wf-list'); box.innerHTML = '';
  for (const w of WF.list) {
    box.append(h('div', { class: 'wf-item' + (WF.cur?.file === w.file ? ' active' : ''), onclick: () => openWorkflow(w) },
      h('div', { class: 'n' }, w.name, h('span', { class: `scope ${w.scope}` }, scopeLabel[w.scope])),
      h('div', { class: 'd' }, w.description)));
  }
  const target = WF.list.find((w) => w.file === selectFile) || (WF.cur && WF.list.find((w) => w.name === WF.cur.name));
  if (target) await openWorkflow(target);
}
const toolOptions = (sel, allowMain = true) => {
  const opts = [];
  if (allowMain) opts.push(h('option', { value: '@main', selected: sel === '@main' }, `@main（主工具：${S.tools.main || '未设置'}）`));
  for (const t of S.tools.tools) opts.push(h('option', { value: t.id, selected: sel === t.id }, `${t.id}${t.detected ? '' : '（未安装）'}`));
  if (sel && sel !== '@main' && !S.tools.tools.some((t) => t.id === sel)) opts.push(h('option', { value: sel, selected: true }, `${sel}（未知）`));
  return opts;
};
async function openWorkflow(w) {
  if (WF.dirty && WF.cur && WF.cur.file !== w.file) {
    const ok = await dialog({ title: '放弃未保存的修改？', text: `"${WF.cur.name}" 有修改还没保存。`, buttons: [{ label: '取消', value: false }, { label: '放弃修改', value: true, cls: 'primary' }] });
    if (!ok) return;
  }
  const r = await call('wf:load', S.cwd, w.file);
  WF.cur = { ...w, wf: r.wf, resolved: r.resolved, json: false };
  WF.dirty = false;
  document.querySelectorAll('.wf-item').forEach((el, i) => el.classList.toggle('active', WF.list[i]?.file === w.file));
  renderWorkflow();
}
function stepFlags(s, resolved) {
  const t = s.type || 'agent';
  const f = [];
  if (resolved[s.id]) f.push(h('span', { class: 'chip' }, h('b', {}, resolved[s.id])));
  if (s.role) f.push(h('span', { class: 'chip' }, '角色 ', s.role));
  if (t === 'interactive') f.push(h('span', { class: 'chip you' }, '你直接对话'));
  if (t === 'approve') f.push(h('span', { class: 'chip you' }, '你拍板'));
  if (s.mode === 'edit') f.push(h('span', { class: 'chip edit' }, '可改代码'));
  if (s.when) f.push(h('span', { class: 'chip' }, 'when: ', s.when));
  if (t === 'loop') f.push(h('span', { class: 'chip' }, `最多 ${s.max ?? 3} 轮 · until: ${s.until}`));
  if (s.isolation === 'worktree') f.push(h('span', { class: 'chip acc' }, '独立 worktree 并行'));
  if (s.artifact) f.push(h('span', { class: 'chip ok' }, '产出：', s.artifact));
  if (s.use?.length) f.push(h('span', { class: 'chip acc' }, 'use: ', s.use.join(', ')));
  if (s.ask === false) f.push(h('span', { class: 'chip' }, '不提问'));
  return f;
}
function renderSteps(steps, resolved) {
  return h('ul', { class: 'steps' }, (steps || []).map((s) => {
    const t = s.type || 'agent';
    const prompt = Array.isArray(s.prompt) ? s.prompt.join('\n') : s.prompt;
    const pre = prompt ? h('pre', { hidden: true }, prompt) : null;
    return h('li', { class: 'stp' },
      h('div', { class: 'stp-h', onclick: () => pre && (pre.hidden = !pre.hidden), title: prompt ? '点击查看提示词' : '' },
        h('span', { class: 'ty' }, t), h('span', { class: 'ti' }, s.title || s.id), ...stepFlags(s, resolved)),
      pre, s.steps ? renderSteps(s.steps, resolved) : null);
  }));
}
function renderWorkflow() {
  const c = WF.cur, box = $('#wf-detail');
  box.innerHTML = '';
  const markDirty = () => { WF.dirty = true; saveBtn.disabled = false; };
  const saveBtn = h('button', { class: 'btn primary', disabled: !WF.dirty, onclick: guard(() => saveWorkflowUi(false)) }, c.scope === 'builtin' ? '保存为副本' : '保存');
  box.append(
    h('div', { class: 'row between' },
      h('div', {}, h('h2', {}, c.name, h('span', { class: `scope ${c.scope}` }, scopeLabel[c.scope])), h('div', { class: 'sub' }, c.wf.description || ''), h('div', { class: 'path', style: 'font-size:11.5px;color:var(--text-3);margin-top:4px;font-family:var(--mono)' }, c.file)),
      h('div', { class: 'wf-actions' },
        h('button', { class: 'btn', onclick: () => { c.json = !c.json; renderWorkflow(); } }, c.json ? '可视化' : '编辑 JSON'),
        h('button', { class: 'btn', onclick: guard(() => saveWorkflowUi(true)) }, '另存为…'),
        c.scope !== 'builtin' ? h('button', { class: 'btn danger', onclick: guard(deleteWorkflowUi) }, '删除') : null,
        saveBtn)));
  if (c.json) {
    const ta = h('textarea', { class: 'mono editor', spellcheck: 'false', rows: 28 });
    ta.value = JSON.stringify(c.wf, null, 2);
    const err = h('div', { style: 'color:var(--err);font-size:12.5px;min-height:18px' });
    ta.addEventListener('input', () => { try { c.wf = JSON.parse(ta.value); err.textContent = ''; markDirty(); } catch (e) { err.textContent = 'JSON 格式错误：' + e.message; saveBtn.disabled = true; } });
    box.append(ta, err);
    return;
  }
  const roles = c.wf.roles || {};
  box.append(h('div', {}, h('div', { class: 'section-t' }, '角色分工（换工具只改这里）'),
    h('div', { class: 'roles' }, Object.entries(roles).map(([role, tool]) => {
      const sel = h('select', { onchange: (e) => { c.wf.roles[role] = e.target.value; markDirty(); } }, toolOptions(tool));
      return h('div', { class: 'role' }, h('label', {}, role), sel);
    }),
    h('div', { class: 'role', style: 'justify-content:center;border-style:dashed' }, h('button', { class: 'link', onclick: guard(async () => {
      const r = await dialog({ title: '新增角色', input: '角色名，例如 tester', buttons: [{ label: '取消', value: null }, { label: '添加', value: 'ok', cls: 'primary' }] });
      if (r?.text) { c.wf.roles = { ...(c.wf.roles || {}), [r.text]: '@main' }; WF.dirty = true; renderWorkflow(); }
    }) }, '+ 新增角色')))));
  box.append(h('div', {}, h('div', { class: 'section-t' }, '步骤（点击查看提示词；改步骤请用"编辑 JSON"）'), renderSteps(c.wf.steps, c.resolved)));
}
async function saveWorkflowUi(saveAs) {
  const c = WF.cur;
  let name = c.name, scope = c.scope;
  if (saveAs || scope === 'builtin') {
    const r = await dialog({ title: saveAs ? '另存为' : '保存内置工作流的副本', text: '保存到"项目"只对当前项目生效；保存到"用户"对所有项目生效。', input: '名称', value: saveAs ? `${c.name}-copy` : c.name,
      buttons: [{ label: '取消', value: null }, { label: '保存到用户', value: 'user' }, { label: '保存到项目', value: 'project', cls: 'primary' }] });
    if (!r?.key || !r.text) return;
    if (r.key === 'project' && !S.cwd) throw new Error('请先选择项目文件夹');
    name = r.text; scope = r.key;
  }
  const file = await call('wf:save', { cwd: S.cwd, scope, name, wf: c.wf });
  WF.dirty = false;
  toast(`已保存：${file}`);
  await loadWorkflows(file);
}
async function deleteWorkflowUi() {
  const ok = await dialog({ title: `删除工作流 ${WF.cur.name}？`, text: WF.cur.file, buttons: [{ label: '取消', value: false }, { label: '删除', value: true, cls: 'primary' }] });
  if (!ok) return;
  await call('wf:delete', WF.cur.file);
  WF.cur = null; WF.dirty = false;
  $('#wf-detail').innerHTML = '<div class="empty">已删除</div>';
  await loadWorkflows();
}
$('#wf-new').addEventListener('click', guard(async () => {
  const r = await dialog({ title: '新建工作流', text: '会以内置的 quick 工作流为模板。', input: '名称，例如 bugfix', buttons: [{ label: '取消', value: null }, { label: '保存到用户', value: 'user' }, { label: '保存到项目', value: 'project', cls: 'primary' }] });
  if (!r?.key || !r.text) return;
  const base = WF.list.find((w) => w.name === 'quick') || WF.list[0];
  const { wf } = await call('wf:load', S.cwd, base.file);
  wf.name = r.text; wf.description = '';
  const file = await call('wf:save', { cwd: S.cwd, scope: r.key, name: r.text, wf });
  await loadWorkflows(file);
}));

// ───────── 统计页 ─────────
const fmtTok = (n) => {
  if (!n || n <= 0) return '-';
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`;
  if (n >= 1000000) return `${Math.round(n / 10000).toLocaleString()}万`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return n.toLocaleString();
};
const tokTitle = (t) => (t?.total ? `总计 ${t.total.toLocaleString()}（新输入 ${(t.in || 0).toLocaleString()} / 缓存 ${(t.cacheRead || 0).toLocaleString()} / 输出 ${(t.out || 0).toLocaleString()}）` : '');
// 界面上直接拆开显示：缓存读取单价远低于新输入，只看总量会误判消耗
const tokParts = (t) => (t?.total ? `缓存读 ${fmtTok(t.cacheRead)} / 新输入 ${fmtTok(t.in)} / 输出 ${fmtTok(t.out)}` : '');
const copyText = (text, label = '已复制') => {
  navigator.clipboard?.writeText(text).then(() => toast(`${label}：${text}`), () => toast(text));
};
const sessChip = (sid) => (sid ? h('span', { class: 'chip', style: 'cursor:pointer;font-family:var(--mono)', title: `点击复制会话 ID：${sid}`, onclick: (e) => { e.stopPropagation(); copyText(sid, '已复制会话 ID'); } }, `会话 ${sid.slice(0, 8)}`) : null);

async function loadStats() {
  const st = await call('stats:get', Number($('#stats-days').value));
  const box = $('#stats-body'); box.innerHTML = '';
  if (!st.total) { box.append(h('div', { class: 'card empty' }, '还没有统计数据，运行几次工作流后再来看。')); return; }
  const table = (title, rows) => h('div', { class: 'card stats-sec' },
    h('div', { class: 'card-h' }, title),
    h('table', { class: 'tbl' },
      h('tr', {}, ['名称', '次数', '成功率', '平均耗时', '超时', '追问', '续接', 'Token 总计', '费用 (USD)'].map((x, i) => h('th', { class: i ? 'num' : '' }, x))),
      rows.map((a) => h('tr', {}, h('td', {}, a.name), h('td', { class: 'num' }, a.n),
        h('td', { class: 'num' }, h('span', { class: 'bar' }, h('i', { style: `width:${(a.okRate * 100).toFixed(0)}%;${a.okRate < 0.8 ? 'background:var(--warn)' : ''}` })), `${(a.okRate * 100).toFixed(0)}%`),
        h('td', { class: 'num' }, fmtMs(a.avgMs)), h('td', { class: 'num' }, a.timeout), h('td', { class: 'num' }, a.asks), h('td', { class: 'num' }, a.resumed || 0),
        h('td', { class: 'num', title: tokTitle({ in: a.tokensIn, cacheRead: a.tokensCacheRead, out: a.tokensOut, total: a.tokensTotal }) }, fmtTok(a.tokensTotal)),
        h('td', { class: 'num' }, a.cost ? a.cost.toFixed(3) : '-')))));
  const tokNote = st.tokens?.total ? `，累计 Token ${fmtTok(st.tokens.total)}（新输入 ${fmtTok(st.tokens.in)} / 缓存 ${fmtTok(st.tokens.cacheRead)} / 输出 ${fmtTok(st.tokens.out)}）` : '';
  box.append(h('p', { class: 'sub', style: 'margin:0 0 12px' }, `最近 ${st.days} 天共 ${st.total} 次调用${tokNote}。悬停 Token 列可查看新输入/缓存/输出明细；费用仅返回费用的 CLI 显示。`),
    table('按工具', st.byTool), table('按角色 → 工具', st.byRole), table('按工作流步骤', st.byStep));
}
$('#stats-days').addEventListener('change', guard(loadStats));

// ───────── 设置页 ─────────
async function loadSettings() {
  const [cfg, info, app] = await Promise.all([call('config:get'), call('app:info'), call('app:settings')]);
  $('#set-max').value = app.maxConcurrent;
  $('#set-tray').checked = app.trayOnClose;
  $('#set-login').checked = app.openAtLogin;
  document.querySelectorAll('.desktop-only').forEach((el) => (el.hidden = !A.desktop));
  $('#settings-path').textContent = `配置目录：${info.home}`;
  $('#set-timeout').value = cfg.defaultTimeoutMin;
  $('#set-light-model').value = cfg.lightModel || '';
  $('#set-batch-test-cmd').value = cfg.batchTestCmd || '';
  $('#set-full-stream').checked = !!cfg.fullStreamLog;
  $('#set-overrides').value = JSON.stringify(cfg.overrides || {}, null, 2);
  $('#set-custom').value = JSON.stringify(cfg.custom || {}, null, 2);
  const it = cfg.integrations || {};
  $('#set-conf-base').value = it.confluence?.baseUrl || '';
  $('#set-conf-email').value = it.confluence?.email || '';
  $('#set-conf-token').value = it.confluence?.token || '';
  $('#set-figma-token').value = it.figma?.token || '';
  const jira = it.jira || {};
  $('#set-protected').value = cfg.commit?.protectedBranches ?? 'master,main';
  $('#set-jira-base').value = jira.baseUrl || '';
  $('#set-jira-user').value = jira.user || '';
  $('#set-jira-pass').value = jira.pass || '';
  $('#set-jira-projects').value = jira.projects || '';
  // 未填写的项显示默认值（与后端留空时的回退值一致）
  const jd = cfg.jiraDefaults || {};
  $('#set-jira-cause').value = jira.causeField || jd.causeField || '';
  $('#set-jira-service').value = jira.serviceField || jd.serviceField || '';
  $('#set-jira-resolved').value = jira.resolvedStatus || jd.resolvedStatus || '';
  $('#set-jira-pushed').value = jira.pushedStatus || jd.pushedStatus || '';
  $('#set-jira-open-ids').value = Array.isArray(jira.openStatusIds) ? jira.openStatusIds.join(',') : (jira.openStatusIds || '');
  $('#set-jira-bug-ids').value = Array.isArray(jira.bugTypeIds) ? jira.bugTypeIds.join(',') : (jira.bugTypeIds || '');
}
$('#settings-save').addEventListener('click', guard(async () => {
  let overrides, custom;
  try { overrides = JSON.parse($('#set-overrides').value || '{}'); } catch (e) { throw new Error('overrides 不是合法 JSON：' + e.message); }
  try { custom = JSON.parse($('#set-custom').value || '{}'); } catch (e) { throw new Error('custom 不是合法 JSON：' + e.message); }
  const v = (id) => $(id).value.trim();
  const integrations = {
    confluence: { baseUrl: v('#set-conf-base'), email: v('#set-conf-email'), token: v('#set-conf-token') },
    figma: { token: v('#set-figma-token') },
    jira: {
      baseUrl: v('#set-jira-base'), user: v('#set-jira-user'), pass: $('#set-jira-pass').value, projects: v('#set-jira-projects'),
      causeField: v('#set-jira-cause'), serviceField: v('#set-jira-service'), resolvedStatus: v('#set-jira-resolved'), pushedStatus: v('#set-jira-pushed'),
      openStatusIds: v('#set-jira-open-ids'), bugTypeIds: v('#set-jira-bug-ids'),
    },
  };
  const commit = { protectedBranches: v('#set-protected') };
  await call('config:save', {
    defaultTimeoutMin: Number($('#set-timeout').value) || 30,
    lightModel: v('#set-light-model'),
    batchTestCmd: v('#set-batch-test-cmd'),
    fullStreamLog: $('#set-full-stream').checked,
    overrides, custom, integrations, commit,
  });
  await call('app:saveSettings', { maxConcurrent: Number($('#set-max').value) || 3, trayOnClose: $('#set-tray').checked, openAtLogin: $('#set-login').checked });
  toast('已保存。改了工具配置的话，到"工具"页重新检测。');
}));

// ───────── 需求素材 ─────────
const IN = { files: [], links: [], dirs: [] };
try { Object.assign(IN, JSON.parse(lsGet('inputs') || '{}')); } catch { /* 忽略 */ }
const linkLabel = (u) => (/figma\.com/.test(u) ? 'Figma' : /atlassian\.net|\/wiki\/|viewpage\.action|\/display\//.test(u) ? 'Confluence' : '链接');
// 通用 chip 渲染（追加到 box，不清空）：item 为字符串或 { name, path }；kind 为标签文本或 (item) => 标签
function renderChips(box, list, kind, onRemove) {
  list.forEach((it, i) => {
    const text = typeof it === 'string' ? it : it.name;
    const title = typeof it === 'string' ? it : it.path;
    box.append(h('span', { class: 'in-chip', title }, h('span', { class: 'k' }, typeof kind === 'function' ? kind(it) : kind), h('span', { class: 'n' }, text),
      h('button', { title: '移除', onclick: () => onRemove(i) }, '×')));
  });
}
function renderInputs() {
  lsSet('inputs', JSON.stringify(IN));
  const box = $('#inputs-list'); box.innerHTML = '';
  renderChips(box, IN.files, '文件', (i) => { IN.files.splice(i, 1); renderInputs(); });
  renderChips(box, IN.links, linkLabel, (i) => { IN.links.splice(i, 1); renderInputs(); });
  const dbox = $('#dirs-list'); dbox.innerHTML = '';
  renderChips(dbox, IN.dirs, '目录', (i) => { IN.dirs.splice(i, 1); renderInputs(); });
}
// 额外代码目录：桌面版用系统选择框，网页版手动输入路径；返回路径或 null
async function pickDirPath() {
  let d = A.desktop ? await call('os:pickFolder', '选择代码目录') : null;
  if (!d || typeof d !== 'string') {
    const r = await dialog({ title: '添加代码目录', text: '填写代码仓库的完整路径，例如 G:\\website\\my-frontend', input: 'D:\\code\\my-app', buttons: [{ label: '取消', value: null }, { label: '添加', value: 'ok', cls: 'primary' }] });
    d = r?.text;
  }
  return d || null;
}
// 向目录列表追加（忽略大小写去重），返回是否有新增
function pushDir(list, d) {
  if (!d || list.some((x) => x.toLowerCase() === d.toLowerCase())) return false;
  list.push(d); return true;
}
// 弹窗输入需求链接，返回通过 URL 校验的链接数组
async function promptLinks() {
  const r = await dialog({ title: '添加需求链接', text: 'Confluence 页面、Figma 设计稿（可带 node-id 指定画板）或任意网页。需要登录的页面请先在"设置 → 集成"里配置令牌；取不到时会交给子 agent 用它的 MCP 访问。', input: 'https://...', buttons: [{ label: '取消', value: null }, { label: '添加', value: 'ok', cls: 'primary' }] });
  if (!r?.text) return [];
  const ok = [];
  for (const u of r.text.split(/\s+/).filter(Boolean)) {
    try { new URL(u); ok.push(u); } catch { toast(`不是有效的网址：${u}`, true); }
  }
  return ok;
}
// 把浏览器 File 上传到服务端，结果 { name, path } 追加到 target
async function addFileObjects(fileList, target = IN.files) {
  for (const f of fileList) {
    if (f.size > 80 * 1024 * 1024) { toast(`${f.name} 超过 80MB`, true); continue; }
    const base64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(f); });
    const path = await call('inputs:upload', { name: f.name, base64 });
    target.push({ name: f.name, path });
  }
}
// 桌面版系统选文件，向 target 追加 { name, path }；返回是否已处理（false 表示需走网页上传）
async function pickFilesInto(target) {
  if (!A.desktop) return false;
  const paths = await call('os:pickFiles');
  if (!Array.isArray(paths)) return false;
  paths.forEach((p) => target.push({ name: baseName(p), path: p }));
  return true;
}
$('#dirs-add').addEventListener('click', guard(async () => { if (pushDir(IN.dirs, await pickDirPath())) renderInputs(); }));
$('#inputs-add-file').addEventListener('click', guard(async () => {
  if (await pickFilesInto(IN.files)) { renderInputs(); return; }
  $('#inputs-file').click();
}));
$('#inputs-file').addEventListener('change', guard(async (e) => { await addFileObjects([...e.target.files]); renderInputs(); e.target.value = ''; }));
$('#inputs-add-link').addEventListener('click', guard(async () => { IN.links.push(...await promptLinks()); renderInputs(); }));
const zone = $('#inputs-zone');
['dragenter', 'dragover'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.remove('over'); }));
zone.addEventListener('drop', guard(async (e) => {
  const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (e.dataTransfer.files.length) { await addFileObjects([...e.dataTransfer.files]); renderInputs(); }
  else if (/^https?:\/\//.test(text)) { IN.links.push(text.trim()); renderInputs(); }
}));
renderInputs();

// ───────── 任务页：可以同时运行多个任务 ─────────
const JOBS = new Map();   // jobId → 任务信息（来自 job:update）
const VIEWS = new Map();  // jobId → RunView
let SEL = null;           // 当前查看的任务
const statusText = { queued: '排队中', running: '运行中', waiting: '等你拍板', done: '完成', 'done-arbitrated': '完成（AI拍板）', 'done-flagged': '完成（待拍板）', 'awaiting-approval': '待拍板', failed: '失败', stopped: '已停止' };
const jobStatusText = (j) => (j.status === 'running' && j.waitHint ? j.waitHint : j.status === 'done' && j.unmet ? '完成（未达标）' : statusText[j.status] || j.status);

// 新建任务表单
function formCwd() { return $('#run-cwd').value.trim(); }
async function loadRunForm() {
  if (!$('#run-cwd').value && S.cwd) $('#run-cwd').value = S.cwd;
  await loadFormWorkflows();
  await loadBatches();
}
async function loadFormWorkflows() {
  const sel = $('#run-wf');
  const prev = sel.value ? baseName(sel.value).replace(/\.json$/, '') : lsGet('wfname') || 'team';
  const list = await call('wf:list', formCwd() || S.cwd);
  sel.innerHTML = '';
  for (const w of list) sel.append(h('option', { value: w.file, selected: w.name === prev }, `${w.name}（${scopeLabel[w.scope]}）— ${w.description}`));
  await showRoles();
}
function applyWfBranchDefaults(b) {
  $('#run-branch-auto').checked = !!b?.auto;
}
async function showRoles() {
  const box = $('#run-wf-roles'); box.innerHTML = '';
  if (!$('#run-wf').value) { S.wfBranch = null; return; }
  const wfFile = $('#run-wf').value;
  const { wf } = await call('wf:load', formCwd() || S.cwd, wfFile);
  const tools = S.tools || (S.tools = await call('tools:list'));
  for (const [role, tool] of Object.entries(wf.roles || {})) {
    const real = tool === '@main' ? tools.main : tool;
    const ok = tools.tools.find((t) => t.id === real)?.detected;
    box.append(h('span', { class: 'chip' + (ok ? '' : ' err'), title: ok ? '' : `${real} 未安装，会回退到主工具` }, role, ' → ', h('b', {}, real || '?')));
  }
  if (wf.branch?.auto) box.append(h('span', { class: 'chip acc', title: '该工作流默认启用需求分支' }, '🌿 默认需求分支'));
  S.wfBranch = wf.branch || null;
  if (S.lastWfFile !== wfFile) {
    S.lastWfFile = wfFile;
    applyWfBranchDefaults(S.wfBranch);
  }
  syncRunBranchUi();
  updateStartButton();
}
function syncRunBranchUi() {
  const showBranch = $('#run-branch-auto').checked || !!$('#run-branch').value.trim();
  $('#run-branch-row').hidden = !showBranch;
}
function formPost() {
  const branch = $('#run-branch').value.trim();
  const autoBranch = $('#run-branch-auto').checked || !!branch;
  return { push: $('#run-push').checked, jira: $('#run-jira').checked, autoBranch, ...(branch ? { branch } : {}) };
}
function updateStartButton() {
  const cwd = formCwd().toLowerCase().replace(/[\\/]+$/, '');
  const busy = [...JOBS.values()].some((j) => ['running', 'waiting', 'queued'].includes(j.status) && j.cwd.toLowerCase().replace(/[\\/]+$/, '') === cwd);
  $('#run-start').textContent = busy ? '加入队列' : '开始运行';
  $('#run-start').title = busy ? '这个项目已有任务，新任务会在它结束后自动开始' : '';
}
$('#run-wf').addEventListener('change', guard(async () => { lsSet('wfname', baseName($('#run-wf').value).replace(/\.json$/, '')); await showRoles(); }));
$('#run-cwd').addEventListener('change', guard(async () => { await loadFormWorkflows(); await loadBatches(); }));
$('#run-cwd').addEventListener('input', updateStartButton);
$('#run-cwd-pick').addEventListener('click', guard(async () => {
  const d = await pickProjectDialog(formCwd());
  if (d) { $('#run-cwd').value = d; await call('project:use', d); await loadFormWorkflows(); await loadBatches(); }
}));
$('#run-task').value = lsGet('task') || '';
$('#run-task').addEventListener('input', () => lsSet('task', $('#run-task').value));
$('#run-branch-auto').addEventListener('change', syncRunBranchUi);
$('#run-branch').addEventListener('input', syncRunBranchUi);
$('#form-toggle').addEventListener('click', () => { const c = $('#run-form').classList.toggle('collapsed'); $('#form-toggle').textContent = c ? '展开' : '收起'; });

function resetRunForm() {
  $('#run-task').value = '';
  lsDel('task');
  IN.files = []; IN.links = []; IN.dirs = [];
  $('#inputs-file').value = '';
  renderInputs();
  $('#run-dry').checked = false;
  $('#run-auto').checked = false;
  $('#run-branch').value = '';
  $('#run-push').checked = true;
  $('#run-jira').checked = false;
  applyWfBranchDefaults(S.wfBranch);
  syncRunBranchUi();
  updateStartButton();
  toast('已重置新建任务表单');
}
$('#run-reset').addEventListener('click', resetRunForm);
$('#run-start').addEventListener('click', guard(async () => {
  const cwd = formCwd();
  if (!cwd) { $('#run-cwd-pick').click(); return; }
  await call('project:use', cwd);
  const inputs = { files: IN.files.map((f) => f.path), links: IN.links, dirs: IN.dirs };
  const post = formPost();
  // 后端自动判定：单次运行 / 自动拆单批次 / 不启动
  const { kind, warnings = [], keys = [], ...r } = await call('run:start', { cwd, file: $('#run-wf').value, task: $('#run-task').value, inputs, dryRun: $('#run-dry').checked, autoApprove: $('#run-auto').checked, post });
  const warnText = warnings.length ? `；⚠ ${warnings.join('；')}` : '';
  if (kind === 'none') { toast(`${r.reason}${warnText}`, r.blocked || !!warnings.length); return; }
  if (kind === 'batch') {
    BATCHES.set(r.batchId, r);
    renderBatches();
    toast(`已自动拆为 ${r.groups?.length || 0} 组批次（${keys.length} 单）${warnText}`, !!warnings.length);
    return;
  }
  onJob(r);
  selectJob(r.id);
  toast(`${r.status === 'queued' ? `已加入队列：${r.queuedReason}` : '任务已开始'}${warnText}`, !!warnings.length);
}));
$('#run-schedule').addEventListener('click', guard(() => openScheduleEditor({
  cwd: formCwd(), workflow: $('#run-wf').value, task: $('#run-task').value,
  inputs: { files: IN.files.map((f) => f.path), links: [...IN.links], dirs: [...IN.dirs] }, approval: $('#run-auto').checked ? 'auto' : 'wait',
  post: formPost(),
})));

// ───────── Jira 批次预览弹窗与状态面板（刷新/重启后从磁盘清单重建） ─────────
const BATCHES = new Map();
const batchStatusLabel = { queued: '排队', running: '执行中', paused: '已暂停', 'awaiting-approval': '待核验', integrating: '集成门禁中', publishing: '发布中', complete: '全部完成', 'done-partial': '部分完成（待拍板）', failed: '失败', stopped: '已停止' };
const groupStatusLabel = { queued: '待执行', running: '运行中', 'awaiting-approval': '待拍板', blocked: '被依赖阻断', deferred: '待拍板（已搁置）', dropped: '已放弃', paused: '已暂停', verified: '已核验', committed: '已本地提交', failed: '失败', stopped: '已停止' };
const pubStatusLabel = { pending: '待发布', publishing: '发布中', complete: '已发布', failed: '发布失败', uncertain: '结果待核对' };

async function loadBatches() {
  const cwd = formCwd() || S.cwd;
  if (!cwd) return;
  try {
    const list = await call('batch:list', cwd);
    BATCHES.clear();
    // 未归档的最多显示最近 10 个；已归档的单独收在折叠区，不占名额
    for (const b of list.filter((x) => !x.archived).slice(0, 10)) BATCHES.set(b.batchId, b);
    for (const b of list.filter((x) => x.archived)) BATCHES.set(b.batchId, b);
    renderBatches();
  } catch { /* ignore */ }
}
$('#batch-refresh')?.addEventListener('click', guard(loadBatches));
$('#batch-archive-all')?.addEventListener('click', guard(async () => {
  const ids = await call('batch:archiveFinished', { cwd: formCwd() || S.cwd });
  await loadBatches();
  toast(ids.length ? `已归档 ${ids.length} 个已结束的批次` : '没有可归档的批次');
}));

async function archiveBatch(b, archived) {
  const r = await call('batch:archive', { cwd: b.cwd, batchId: b.batchId, archived });
  BATCHES.set(r.batchId, r); renderBatches(); toast(archived ? '已归档，可在「已归档」里查看或恢复' : '已恢复显示');
}
async function deleteBatch(b) {
  const ok = await dialog({
    title: '永久删除批次',
    text: `将删除 ${b.batchId} 的批次清单、搁置补丁和分组分析记录，删除后不能恢复。运行记录、代码提交和 Token 统计不受影响。`,
    buttons: [{ label: '取消', value: false }, { label: '永久删除', value: true, cls: 'danger' }],
  });
  if (!ok) return;
  await call('batch:delete', { cwd: b.cwd, batchId: b.batchId });
  BATCHES.delete(b.batchId); renderBatches(); toast('已删除批次');
}
async function cancelBatch(b) {
  const held = [...new Set([...(b.pendingDecisions || []), ...(b.flaggedIssues || []).filter((f) => !f.decided).map((f) => f.key)])];
  const ok = await dialog({
    title: '取消批次',
    text: `取消后不再执行剩余的组，已提交的成果保留。${held.length ? `待拍板的 ${held.join('、')} 不再扣留，之后的批次可能重新处理。` : ''}`,
    buttons: [{ label: '返回', value: false }, { label: '取消批次', value: true, cls: 'danger' }],
  });
  if (!ok) return;
  const r = await call('batch:cancel', { cwd: b.cwd, batchId: b.batchId });
  BATCHES.set(r.batchId, r); renderBatches(); toast('已取消批次（已提交成果已保留）');
}
let showArchived = false;   // 已归档折叠区是否展开（重新渲染时保持）

// 待拍板清单：无人值守批次搁置/被阻断的组，由人逐个接受、带意见重跑或放弃
const decideActionLabel = { accept: '接受', rerun: '带意见重跑', drop: '放弃' };
async function decideGroup(b, g, action) {
  const label = decideActionLabel[action];
  const ans = await dialog({
    title: `${label}：${g.id}`,
    text: action === 'drop' ? '放弃后该组不再执行，其单子标为未修复且不回写 Jira。可选填放弃原因。' : action === 'rerun' ? (g.deferred?.kind === 'branch' ? '该组因分支问题没有执行。请填写要用的分支，例如「仓库名: test/V20261224」；如果分支已建好，可以留空直接重跑。' : '将以人工值守方式重跑该组（拍板请求会正常弹出），沿用已有的定位结论。可填写给 agent 的补充意见；需要重新定位时请写明「重新定位」。') : '接受搁置的改动并继续。可选填备注。',
    input: '备注/意见（可选）',
    buttons: [{ label: '取消', value: null }, { label, value: 'ok', cls: action === 'drop' ? 'danger' : 'primary' }],
  });
  if (!ans) return;
  const r = await call('batch:decide', { cwd: b.cwd, batchId: b.batchId, groupId: g.id, action, note: ans.text });
  BATCHES.set(r.batchId, r); renderBatches(); toast(`${g.id}：已${label}`);
}
function renderDecisionList(b) {
  const items = (b.pendingDecisions || []).map((gid) => (b.groups || []).find((g) => g.id === gid)).filter(Boolean).map((g) => {
    const d = g.deferred;
    const reason = g.status === 'deferred' ? (d?.reason || '需人工拍板') : `依赖 ${g.waitingDecision} 待拍板，未执行`;
    const blockers = d?.arbiter?.blockers || [];
    const parked = d?.parked || [];
    return h('div', { style: 'padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--panel)' },
      h('div', { class: 'row between', style: 'gap:8px;flex-wrap:wrap' },
        h('div', {}, h('b', { class: 'mono' }, g.id), ` [${g.keys.join(',')}] `, h('span', { class: 'chip edit' }, groupStatusLabel[g.status] || g.status)),
        h('div', { class: 'wf-actions' },
          g.status === 'deferred' && (d?.kind !== 'branch' || d.parked?.length) ? h('button', { class: 'btn small primary', onclick: guard(() => decideGroup(b, g, 'accept')) }, '接受') : null,
          h('button', { class: 'btn small', onclick: guard(() => decideGroup(b, g, 'rerun')) }, '带意见重跑'),
          h('button', { class: 'btn small danger', onclick: guard(() => decideGroup(b, g, 'drop')) }, '放弃'))),
      h('div', { style: 'font-size:12.5px;color:var(--text-2);margin-top:4px' }, reason),
      d?.arbiter ? h('div', { style: 'font-size:12px;color:var(--text-3);margin-top:2px' }, `AI 仲裁：${d.arbiter.verdict}${d.arbiter.tool ? ` · ${d.arbiter.tool}` : ''}${d.arbiter.reason ? `（${d.arbiter.reason}）` : ''}`) : null,
      blockers.length ? h('details', { style: 'margin-top:4px;font-size:12.5px' }, h('summary', {}, `仲裁阻断项（${blockers.length}）`), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, blockers.map((x) => h('li', {}, typeof x === 'string' ? x : JSON.stringify(x))))) : null,
      parked.length ? h('div', { style: 'margin-top:4px;font-size:12px' }, h('div', { style: 'color:var(--text-3)' }, '已搁置的补丁（工作区已还原）：'),
        parked.map((p) => h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'word-break:break-all' }, p.patchFile || ''), p.files?.length ? h('span', { style: 'color:var(--text-3)' }, `${p.files.length} 个文件`) : null,
          window.orcha && p.patchFile ? h('button', { class: 'link', onclick: () => call('os:showItem', p.patchFile) }, '打开位置') : null))) : null);
  });
  return h('div', { style: 'margin-top:8px;padding:8px 10px;border:1px solid var(--warn);border-radius:8px' },
    h('div', { class: 'section-t', style: 'color:var(--warn)' }, `待拍板清单（${items.length}）`),
    h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, items));
}

// 需拍板单：已提交的组里被审核标为需拍板的单（只评论、未回写流转），之后的批次会扣留它；
// 人工核对后在面板上释放，之后的批次才会重新规划它（待拍板清单里的组仍按组接受 / 重跑 / 放弃）
async function releaseFlagged(b, f) {
  const ok = await dialog({
    title: `释放需拍板单 ${f.key}`,
    text: '释放后不再扣留这张单：之后规划到它的批次会重新处理它，已提交的代码不变。',
    buttons: [{ label: '取消', value: false }, { label: '释放', value: true, cls: 'primary' }],
  });
  if (!ok) return;
  const r = await call('batch:release', { cwd: b.cwd, batchId: b.batchId, key: f.key });
  BATCHES.set(r.batchId, r); renderBatches();
  // 发布曾失败或结果不确定的批次，要补发布才会把评论记录了结（从未发布过的没有评论记录需要了结）
  const publishUnsettled = ['failed', 'uncertain'].includes(r.publish?.status);
  toast(`${f.key}：已释放${publishUnsettled ? '；该批次有发布动作失败或结果不确定，补发布后才了结它的评论记录' : ''}`);
}
function renderFlaggedList(b) {
  const items = b.flaggedIssues || [];
  if (!items.length) return null;
  // 提示只在还有可释放的单子时显示；待拍板清单里的组随组拍板；批次执行/发布中不能释放（改动会被覆盖）
  const busy = ['running', 'integrating', 'publishing'].includes(b.status);
  const inDecisionList = (f) => (b.pendingDecisions || []).includes(f.groupId);
  const releasable = items.some((f) => !f.decided && !inDecisionList(f));
  return h('div', { style: 'margin-top:8px;padding:8px 10px;border:1px solid var(--warn);border-radius:8px' },
    h('div', { class: 'section-t', style: 'color:var(--warn)' }, `需拍板单（${items.length}）：只评论、未回写流转`),
    releasable ? h('div', { style: 'font-size:12px;color:var(--text-2)' }, busy ? '批次执行或发布结束后可以释放需拍板的单子。' : '这些单会被后续批次扣留。人工核对后点「释放」，之后的批次才会重新处理它。') : null,
    h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:4px' }, items.map((f) => h('div', { class: 'row between', style: 'gap:8px;flex-wrap:wrap' },
      h('div', { style: 'min-width:0' }, h('b', { class: 'mono' }, f.key), ` ${f.groupId} `, f.reason ? h('span', { style: 'color:var(--text-2)' }, f.reason) : null),
      h('div', { class: 'wf-actions' },
        f.decided ? h('span', { class: 'chip ok' }, f.decided === 'release' ? '已释放' : '已接受')
          : inDecisionList(f) ? h('span', { class: 'chip' }, '随本组拍板')
            : busy ? h('span', { class: 'chip' }, '批次结束后可释放')
              : h('button', { class: 'btn small', onclick: guard(() => releaseFlagged(b, f)) }, '释放'))))));
}

// ───────── 关联问题：审核中发现的历史遗留、非本次引入的问题（记录页与批次面板共用） ─────────
function renderRelatedPanel(items, { onFix, onIgnore, onReopen }) {
  if (!items?.length) return null;
  const open = items.filter((x) => !x.decided);
  const high = open.filter((x) => x.level === 'high').length;
  const fields = (x) => [['影响', x.impact], ['依据', x.evidence], ['建议方案', x.plan], ['修改风险', x.risk]].filter(([, v]) => v);
  return h('div', { class: 'flag-panel related' + (open.length ? '' : ' resolved') },
    h('div', { class: 'row between', style: 'gap:8px;flex-wrap:wrap' },
      h('div', { class: 'section-t', style: 'margin:0' }, open.length ? `关联问题（${open.length} 条待拍板${high ? `，高危 ${high} 条` : ''}）` : `关联问题（${items.length} 条已处理）`),
      h('small', { style: 'color:var(--text-3)' }, '非本次引入，不影响本次完成；由你决定是否继续修改')),
    items.map((x) => h('div', { class: 'flag-item' },
      h('div', { style: 'flex:1;min-width:240px' },
        h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          h('span', { class: 'chip ' + (x.level === 'high' ? 'err' : '') }, x.level === 'high' ? '高危' : '一般'),
          h('b', {}, x.title),
          x.key ? h('span', { class: 'chip mono' }, x.key) : null,
          x.decided ? h('span', { class: 'chip ok' }, x.decided === 'fix' ? '已继续修改' : '不处理') : null),
        x.location ? h('div', { class: 'note mono', style: 'word-break:break-all' }, x.location) : null,
        h('details', { open: !x.decided && x.level === 'high' }, h('summary', { style: 'cursor:pointer;font-size:12.5px;color:var(--text-2);margin-top:4px' }, '影响与建议方案'),
          fields(x).map(([label, v]) => h('div', { class: 'why' }, h('b', {}, `${label}：`), v))),
        x.decisionNote ? h('div', { class: 'note' }, `拍板意见：${x.decisionNote}`) : null),
      x.decided ? h('button', { class: 'link', onclick: guard(() => onReopen(x)) }, '撤销拍板') : h('div', { class: 'wf-actions' },
        h('button', { class: 'btn small primary', onclick: guard(() => onFix(x)) }, '继续修改'),
        h('button', { class: 'btn small', onclick: guard(() => onIgnore(x)) }, '不处理')))));
}

function renderBatchRelated(b) {
  const onDone = async () => { BATCHES.set(b.batchId, await call('batch:status', { cwd: b.cwd, batchId: b.batchId })); renderBatches(); };
  const args = (x) => ({ cwd: b.cwd, runId: x.runId, issue: x, onDone });
  const panel = renderRelatedPanel(b.relatedIssues, { onFix: (x) => openRelatedFixModal(args(x)), onIgnore: (x) => ignoreRelatedIssue(args(x)), onReopen: (x) => reopenRelatedIssue(args(x)) });
  return panel ? h('div', { style: 'margin-top:8px' }, panel) : null;
}

/** 继续修改一条关联问题：新开一次运行，默认沿用原记录的分支与推送设置，不回写 Jira */
async function openRelatedFixModal({ cwd, runId, issue, onDone }) {
  const info = await call('runs:relatedInfo', cwd, runId);
  const noteArea = h('textarea', { rows: 3, placeholder: '可选：调整方案或限定范围；不填则按建议方案修改' });
  const auto = h('input', { type: 'checkbox', checked: info.autoApprove });
  const postBox = makePostBox(info.post);
  const dirty = info.dirtyRepos.length > 0;
  const okBtn = h('button', { class: 'btn primary', disabled: dirty, onclick: guard(async () => {
    okBtn.disabled = true; okBtn.textContent = '启动中…';
    try {
      const res = await call('run:decideRelated', { cwd, runId, id: issue.id, action: 'fix', note: noteArea.value.trim(), autoApprove: auto.checked, post: postBox.get() });
      m.close();
      await onDone();
      onJob(res.started.job); go('run'); selectJob(res.started.job.id);
      toast(`已开始修改：${issue.title}`);
    } catch (e) {
      okBtn.disabled = false; okBtn.textContent = '开始修改';
      throw e;
    }
  }) }, '开始修改');
  const m = openModal({
    title: '继续修改关联问题', wide: true,
    body: [
      dirty ? h('div', { class: 'dc-warn' }, `⚠ 原记录在 ${info.dirtyRepos.map((x) => x.name).join('、')} 还有未提交的代码改动，请先在记录详情点「建分支 / 提交」完成本地提交。`) : null,
      h('div', { class: 'dc-box' }, h('b', {}, issue.title), issue.plan ? h('div', { class: 'dc-pre' }, `建议方案：${issue.plan}`) : null),
      h('p', { class: 'hint' }, '会新开一次运行，重新定位后只修改这一个问题；原记录和原 Jira 单不受影响。'),
      h('label', { class: 'field' }, h('span', {}, '你的意见（可选）'), noteArea),
      h('label', { class: 'check' }, auto, ' 无人值守（自动通过拍板）'),
      h('div', { class: 'section-t' }, '完成后'), postBox.box,
    ].filter(Boolean),
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), okBtn],
  });
}

async function reopenRelatedIssue({ cwd, runId, issue, onDone }) {
  await call('run:decideRelated', { cwd, runId, id: issue.id, action: 'reopen' });
  await onDone();
  toast('已恢复为待拍板（已经启动的修改任务不受影响）');
}

async function ignoreRelatedIssue({ cwd, runId, issue, onDone }) {
  const ans = await dialog({
    title: '不处理这条关联问题', text: `${issue.title}。只做标记，不修改代码，也不写入 Jira。`, input: '原因（可选）',
    buttons: [{ label: '取消', value: null }, { label: '不处理', value: 'ok', cls: 'primary' }],
  });
  if (!ans) return;
  await call('run:decideRelated', { cwd, runId, id: issue.id, action: 'ignore', note: ans.text });
  await onDone();
  toast('已标记不处理');
}

function renderBatches() {
  const panel = $('#batch-panel'), box = $('#batch-list');
  if (!panel || !box) return;
  const all = [...BATCHES.values()];
  const archivedList = all.filter((b) => b.archived);
  panel.hidden = !all.length;
  $('#batch-archive-all').disabled = !all.some((b) => !b.archived && !b.archiveBlock);
  box.innerHTML = '';
  const card = (b) => {
    const groupsRow = h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px' },
      (b.groups || []).map((g) => h('span', { class: `chip ${g.status === 'committed' || g.status === 'verified' ? 'ok' : ['failed', 'blocked'].includes(g.status) ? 'err' : g.status === 'deferred' ? 'edit' : g.status === 'running' ? 'acc' : ''}`, title: g.error || g.reason || '' },
        `${g.id}[${g.keys.join(',')}] · ${groupStatusLabel[g.status] || g.status}`)));
    const costStr = b.usage?.cost != null
      ? `$${b.usage.cost.toFixed(4)}${b.usage.costUnknownCount ? ` (+${b.usage.costUnknownCount}未记录)` : ''}`
      : (b.usage?.calls ? '费用未记录' : '-');
    const tokStr = b.usage?.tokens?.total ? `${fmtTok(b.usage.tokens.total)} tok（${tokParts(b.usage.tokens)}）· ${costStr}` : '';
    const canResume = ['paused', 'failed', 'awaiting-approval'].includes(b.status) && b.integration?.status !== 'awaiting-approval';
    const canWaive = ['awaiting-approval', 'failed'].includes(b.integration?.status);
    // 有单子在等推送时也能补发布：人工推送后点一次，核对远端并补流转
    const awaitingPush = Object.values(b.publish?.jira || {}).some((x) => x.awaitingPush);
    const canPublish = ['passed', 'waived'].includes(b.integration?.status) && (b.publish?.status !== 'complete' || awaitingPush);
    const canCancel = ['running', 'paused', 'awaiting-approval', 'integrating', 'failed'].includes(b.status);
    return h('div', { style: 'padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2)' },
      h('div', { class: 'row between', style: 'gap:8px;flex-wrap:wrap' },
        h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;align-items:center' },
          h('b', { class: 'mono' }, b.batchId),
          h('span', { class: `st-badge ${b.status === 'complete' ? 'done' : b.status === 'done-partial' ? 'done-partial' : b.status === 'failed' ? 'failed' : b.status === 'running' ? 'running' : 'stopped'}` }, batchStatusLabel[b.status] || b.status),
          h('span', { class: 'chip' }, `分支：${b.branchMode === 'isolated' ? '独立分支' : '同分支'}`),
          h('span', { class: 'chip' }, `集成：${b.integration?.skipped ? '未做批次回归' : b.integration?.status || 'pending'}`),
          h('span', { class: 'chip' }, `发布：${pubStatusLabel[b.publish?.status] || b.publish?.status || 'pending'}`),
          tokStr ? h('span', { class: 'chip' }, tokStr) : null),
        h('div', { class: 'wf-actions' },
          canResume ? h('button', { class: 'btn small primary', onclick: guard(async () => { const r = await call('batch:resume', { cwd: b.cwd, batchId: b.batchId, recoverStale: true }); BATCHES.set(r.batchId, r); renderBatches(); toast('已恢复批次执行'); }) }, '恢复执行') : null,
          canWaive ? h('button', { class: 'btn small', onclick: guard(async () => {
            const ans = await dialog({ title: '人工豁免批次回归门禁', text: '请记录豁免依据（必填，例如：已人工手工回归核心单据场景）', input: '豁免依据', buttons: [{ label: '取消', value: null }, { label: '豁免并继续发布', value: 'ok', cls: 'primary' }] });
            if (!ans?.text) return;
            const r = await call('batch:waive', { cwd: b.cwd, batchId: b.batchId, reason: ans.text, autoPublish: true });
            BATCHES.set(r.batchId, r); renderBatches(); toast('已记录豁免并触发发布');
          }) }, '人工豁免门禁') : null,
          canPublish ? h('button', { class: 'btn small primary', onclick: guard(async () => { const r = await call('batch:publish', { cwd: b.cwd, batchId: b.batchId }); BATCHES.set(r.batchId, r); renderBatches(); toast(`发布状态：${pubStatusLabel[r.publish?.status] || r.publish?.status}`); }) }, '补发布') : null,
          canCancel ? h('button', { class: 'btn small danger', onclick: guard(() => cancelBatch(b)) }, '取消') : null,
          !b.archived && !b.archiveBlock ? h('button', { class: 'btn small', onclick: guard(() => archiveBatch(b, true)) }, '归档') : null,
          b.archived ? h('button', { class: 'btn small', onclick: guard(() => archiveBatch(b, false)) }, '恢复显示') : null,
          b.archived ? h('button', { class: 'btn small danger', disabled: !!b.deleteBlock, title: b.deleteBlock || '', onclick: guard(() => deleteBatch(b)) }, '删除') : null)),
      b.archived && b.deleteBlock ? h('div', { style: 'font-size:12px;color:var(--text-3);margin-top:4px' }, `暂不能删除：${b.deleteBlock}`) : null,
      b.pauseReason ? h('div', { style: 'font-size:12px;color:var(--warn);margin-top:4px' }, `⚠ ${b.pauseReason}`) : null,
      Object.keys(b.branchPlan?.repos || {}).length ? h('div', { style: 'font-size:12px;color:var(--text-3);margin-top:4px' },
        `分支：${Object.values(b.branchPlan.repos).map((s) => (s.status === 'unavailable' ? `${s.name} 不可用（${s.reason}）` : `${s.name} ${s.branch}`)).join('；')}`) : null,
      (b.publish?.notes || []).filter((n) => /^\[(?:未推送|分支)\]/.test(n)).map((n) => h('div', { style: 'font-size:12px;color:var(--warn);margin-top:4px' }, `⚠ ${n}`)),
      b.status === 'done-partial' && b.decisionNote ? h('div', { style: 'font-size:12px;color:var(--warn);margin-top:4px' }, `⚠ ${b.decisionNote}`) : null,
      b.integration?.skipped ? h('div', { style: 'font-size:12px;color:var(--warn);margin-top:4px' }, `⚠ ${b.integration.note || '未做批次回归（未配置测试命令）'}`) : null,
      groupsRow,
      b.pendingDecisions?.length ? renderDecisionList(b) : null,
      renderFlaggedList(b),
      renderBatchRelated(b));
  };
  const visible = all.filter((b) => !b.archived);
  if (!visible.length) box.append(h('div', { style: 'font-size:12.5px;color:var(--text-3)' }, '没有进行中或未归档的批次'));
  box.append(...visible.map(card));
  if (archivedList.length) {
    const fold = h('details', { open: showArchived },
      h('summary', { style: 'cursor:pointer;font-size:12.5px;color:var(--text-2)' }, `已归档（${archivedList.length}）`),
      h('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:8px' }, archivedList.map(card)));
    fold.addEventListener('toggle', () => { showArchived = fold.open; });
    box.append(fold);
  }
}

function openBatchPreviewModal(initialPlan, runOpts) {
  let plan = initialPlan;
  const selectedForMerge = new Set();
  const bodyBox = h('div', { style: 'display:flex;flex-direction:column;gap:10px' });
  const startBtn = h('button', { class: 'btn primary', onclick: guard(async () => {
    startBtn.disabled = true; startBtn.textContent = '启动中…';
    try {
      const started = await call('run:startBatch', { ...runOpts, planId: plan.planId, planVersion: plan.version });
      BATCHES.set(started.batchId, started);
      renderBatches();
      m.close();
      toast(`批次 ${started.batchId} 已启动（${started.groups.length} 组）`);
    } finally { startBtn.disabled = false; startBtn.textContent = '确认并启动批次'; }
  }) }, '确认并启动批次');

  const applyEdit = async (edits) => {
    plan = await call('batch:updatePlan', { cwd: runOpts.cwd, planId: plan.planId, edits });
    selectedForMerge.clear();
    render();
  };

  const render = () => {
    bodyBox.innerHTML = '';
    const d = plan.discovery || {};
    bodyBox.append(h('div', { class: 'kv' },
      h('div', {}, '计划编号'), h('div', { class: 'mono' }, `${plan.planId} · v${plan.version}`),
      h('div', {}, '发现模式'), h('div', {}, `${plan.discoveryMode} · 查得总数 ${d.reportedTotal ?? 0} · 分页 ${d.pages ?? 0} 页 · 完整=${d.complete ? '是' : '否'}`),
      h('div', {}, '待处理 / 跳过 / 缺失'), h('div', {}, `待处理 ${plan.selectedKeys.length} 单 · 已关闭跳过 ${plan.skipped.length} 单 · 缺失 ${plan.missingKeys.length} 单`),
      plan.jql ? h('div', {}, '安全 JQL') : null, plan.jql ? h('div', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, plan.jql) : null));

    if (plan.warnings?.length) {
      bodyBox.append(h('div', { style: 'padding:8px 10px;border-radius:6px;background:rgba(245,158,11,.12);color:var(--warn);font-size:12.5px' },
        plan.warnings.map((w) => h('div', {}, `⚠ ${w}`))));
    }
    if (plan.versionCandidates?.length && plan.ambiguous) {
      bodyBox.append(h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;align-items:center' },
        h('span', { style: 'font-size:12.5px' }, '请选择准确版本重新发现：'),
        ...plan.versionCandidates.map((v) => h('button', { class: 'btn small', onclick: guard(async () => {
          plan = await call('batch:plan', { ...runOpts, task: plan.task, resolvedVersionId: v.id });
          render();
        }) }, `${v.name} (id:${v.id})`))));
    }
    if (plan.missingKeys?.length && plan.selectedKeys.length) {
      bodyBox.append(h('button', { class: 'btn small', onclick: guard(async () => {
        plan = await call('batch:plan', { ...runOpts, task: plan.task, allowKeysOverride: plan.selectedKeys });
        render();
      }) }, `显式剔除缺失的 ${plan.missingKeys.length} 单并重新生成计划`));
    }

    const mergeBtn = h('button', { class: 'btn small', disabled: selectedForMerge.size < 2, onclick: guard(() => applyEdit({ merge: [...selectedForMerge] })) }, '合并选中组');
    bodyBox.append(h('div', { class: 'row between' }, h('b', {}, `分组与依赖计划（共 ${plan.groups.length} 组）`), mergeBtn));

    const listEl = h('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto' });
    plan.groups.forEach((g, idx) => {
      const cb = h('input', { type: 'checkbox', checked: selectedForMerge.has(g.id), onchange: () => { if (cb.checked) selectedForMerge.add(g.id); else selectedForMerge.delete(g.id); mergeBtn.disabled = selectedForMerge.size < 2; } });
      listEl.append(h('div', { style: 'padding:8px 10px;border:1px solid var(--line);border-radius:6px;display:flex;justify-content:space-between;gap:8px;align-items:center' },
        h('label', { class: 'check', style: 'margin:0;flex:1' }, cb,
          h('div', {},
            h('div', {}, h('b', {}, g.id), ' ', g.keys.map((k) => h('span', { class: 'chip acc', style: 'margin-right:4px' }, `${k}${plan.issuesMeta?.[k]?.summary ? ` ${plan.issuesMeta[k].summary.slice(0, 24)}` : ''}`)),
              g.strong ? h('span', { class: 'chip ok' }, '强关联') : null,
              g.oversized ? h('span', { class: 'chip err' }, '超4单保持完整') : null,
              g.dependsOn?.length ? h('span', { class: 'chip' }, `依赖：${g.dependsOn.join(', ')}`) : null),
            h('small', { style: 'color:var(--text-3)' }, g.reason))),
        h('div', { class: 'wf-actions' },
          idx > 0 ? h('button', { class: 'btn small', title: '上移（校验拓扑顺序）', onclick: guard(() => { const ord = plan.groups.map((x) => x.id); [ord[idx - 1], ord[idx]] = [ord[idx], ord[idx - 1]]; return applyEdit({ order: ord }); }) }, '↑') : null,
          idx < plan.groups.length - 1 ? h('button', { class: 'btn small', title: '下移（校验拓扑顺序）', onclick: guard(() => { const ord = plan.groups.map((x) => x.id); [ord[idx], ord[idx + 1]] = [ord[idx + 1], ord[idx]]; return applyEdit({ order: ord }); }) }, '↓') : null,
          g.keys.length > 1 && !g.strong ? h('button', { class: 'btn small', onclick: guard(() => applyEdit({ split: { groupId: g.id } })) }, '拆分') : null,
          h('button', { class: 'btn small danger', onclick: guard(() => applyEdit({ selectedKeys: plan.selectedKeys.filter((k) => !g.keys.includes(k)) })) }, '移除'))));
    });
    bodyBox.append(listEl);
    startBtn.disabled = !plan.validation?.ok || (plan.ambiguous && !plan.zeroResult);
  };
  render();

  const m = openModal({
    title: 'Jira 批量拆单计划预览',
    wide: true,
    body: bodyBox,
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), startBtn],
  });
}

// 任务列表
function onJob(j) {
  const prev = JOBS.get(j.id);
  JOBS.set(j.id, j);
  if (!VIEWS.has(j.id)) VIEWS.set(j.id, new RunView(j));
  renderJobs();
  if (SEL === j.id) renderJobHead();
  if (!SEL) selectJob(j.id);
  if (prev && prev.status !== j.status && j.source === 'schedule' && j.status === 'running') toast(`定时任务"${j.scheduleName}"已开始（${j.project}）`);
  updateStartButton();
}
A.on('job:update', onJob);
function renderJobs() {
  const box = $('#job-list'); box.innerHTML = '';
  const list = [...JOBS.values()].reverse();
  if (!list.length) box.append(h('div', { class: 'empty', style: 'padding:16px' }, '还没有任务'));
  for (const j of list) {
    box.append(h('div', { class: 'job' + (SEL === j.id ? ' sel' : ''), onclick: () => selectJob(j.id) },
      h('div', { class: 'l1' }, h('span', { class: 'pj' }, j.project), j.source === 'schedule' ? h('span', { class: 'chip acc', title: j.scheduleName }, '⏰ 定时') : null, h('span', { class: `js ${j.status}${j.unmet ? ' unmet' : ''}` }, jobStatusText(j))),
      h('div', { class: 'tk', title: j.task }, j.task),
      h('div', { class: 'mt' }, h('span', {}, j.workflowName), j.autoApprove ? h('span', {}, '无人值守') : null, (j.post?.branch || j.post?.autoBranch) ? h('span', {}, `🌿 ${j.post.branch || '需求分支'}`) : null, j.post?.push ? h('span', {}, '推送') : null, j.post?.jira ? h('span', {}, '回写Jira') : null, j.queuedReason && j.status === 'queued' ? h('span', {}, j.queuedReason) : null, j.flaggedKeys?.length ? h('span', { style: 'color:var(--warn)', title: '需人工拍板的 Jira 单' }, `⚠ 待拍板：${j.flaggedKeys.join('、')}`) : null, j.error ? h('span', { style: 'color:var(--err)' }, j.error.slice(0, 60)) : null)));
  }
  const active = list.filter((j) => ['running', 'waiting'].includes(j.status)).length;
  const queued = list.filter((j) => j.status === 'queued').length;
  const waiting = list.filter((j) => j.status === 'waiting').length;
  const badge = $('#nav-running'); badge.hidden = !active && !queued; badge.textContent = active + queued;
  $('#run-status').innerHTML = '';
  if (active) $('#run-status').append(h('div', { class: 'spinner' }), h('span', { style: 'color:var(--text-2)' }, `${active} 个运行中${queued ? ` · ${queued} 个排队` : ''}${waiting ? ` · ${waiting} 个等你拍板` : ''}`));
  else if (queued) $('#run-status').append(h('span', { style: 'color:var(--text-2)' }, `${queued} 个排队`));
}
function renderJobHead() {
  const j = JOBS.get(SEL), box = $('#job-head'); box.innerHTML = '';
  if (!j) return;
  const live = ['running', 'waiting', 'queued'].includes(j.status);
  box.append(...[h('span', { class: `js ${j.status}${j.unmet ? ' unmet' : ''}`, style: 'margin:0' }, jobStatusText(j)),
    h('div', { style: 'min-width:0;flex:1' }, h('div', { class: 't', title: j.task }, `${j.project} · ${j.task}`), h('div', { class: 'p' }, j.cwd), j.flaggedKeys?.length ? h('div', { style: 'font-size:12px;color:var(--warn)' }, `⚠ 需人工拍板：${j.flaggedKeys.join('、')}（详见记录目录 post.md）`) : null),
    j.runDir ? h('button', { class: 'btn small', onclick: () => call('os:openPath', j.runDir) }, '记录目录') : null,
    live ? h('button', { class: 'btn small danger', onclick: guard(async () => {
      const ok = await dialog({ title: `停止任务（${j.project}）？`, text: '会立即结束这个任务的所有子 agent。已经改动的代码不会回滚。', buttons: [{ label: '继续运行', value: false }, { label: '停止', value: true, cls: 'primary' }] });
      if (ok) await call('run:stop', j.id);
    }) }, j.status === 'queued' ? '取消排队' : '停止') : h('button', { class: 'btn small', onclick: guard(async () => { await call('jobs:remove', j.id); JOBS.delete(j.id); VIEWS.delete(j.id); SEL = null; renderJobs(); $('#job-head').innerHTML = ''; $('#timeline-host').innerHTML = ''; $('#console-host').innerHTML = '<div class="empty">选择左侧的任务查看进度</div>'; }) }, '从列表移除')].filter(Boolean));
}
function selectJob(id) {
  SEL = id;
  const v = VIEWS.get(id);
  $('#timeline-host').innerHTML = ''; $('#console-host').innerHTML = '';
  if (v) { $('#timeline-host').append(v.timelineEl, v.runDirEl); $('#console-host').append(v.root); }
  renderJobs(); renderJobHead();
}

// 每个任务一个视图：时间线 + 各子 agent 日志标签页 + 成果
class RunView {
  constructor(job) {
    this.jobId = job.id; this.cwd = job.cwd;
    this.steps = new Map(); this.order = []; this.curStep = new Map();
    this.panels = new Map(); this.blocks = new Map(); this.artifacts = [];
    this.pending = new Map(); this.flushQueued = false;   // 待追加的日志行（按目标元素分组）
    this.active = null; this.pinnedAt = 0; this.runId = null;
    this.timelineEl = h('ol'); this.runDirEl = h('div', { class: 'run-dir' });
    this.tabs = h('div', { class: 'tabs' }); this.panelsEl = h('div', { class: 'panels' });
    this.root = h('div', { class: 'runview' }, this.tabs, this.panelsEl);
    this.panel('main', '主控');
    this.artsEl = h('div', { class: 'arts' });
    this.panel('artifacts', '📄 成果').el.append(this.artsEl);
    this.renderArtifacts();
    if (job.status !== 'queued' && job.startedAt && Date.now() - Date.parse(job.startedAt) > 3000) this.mainLog('warn', '界面打开前的日志不再显示，完整记录可在"记录"页查看。');
  }
  panel(id, label) {
    if (this.panels.has(id)) return this.panels.get(id);
    const dot = h('span', { class: 'dot' });
    const tab = h('button', { class: 'tab', onclick: () => { this.pinnedAt = Date.now(); this.activate(id); } }, dot, label);
    const el = h('div', { class: 'panel', hidden: true });
    this.tabs.append(tab); this.panelsEl.append(el);
    const p = { id, tab, dot, el };
    this.panels.set(id, p);
    if (!this.active) this.activate(id);
    return p;
  }
  activate(id) {
    this.active = id;
    for (const [k, p] of this.panels) { p.tab.classList.toggle('active', k === id); p.el.hidden = k !== id; if (k === id) p.dot.classList.remove('new'); }
  }
  autoFocus(id) { if (Date.now() - this.pinnedAt > 8000) this.activate(id); }
  // 子 agent 输出可能一秒几百行：先攒起来，每帧合并成一次追加、一次裁剪、一次读布局，避免界面卡死
  appendTo(p, target, node) {
    let q = this.pending.get(target);
    if (!q) { q = { p, nodes: [] }; this.pending.set(target, q); }
    q.nodes.push(node);
    // 窗口隐藏（托盘）时不会刷新：攒到 8000 行一次裁掉一半，反正多的也会被裁掉
    if (q.nodes.length > 8000) q.nodes = q.nodes.slice(-4000);
    if (!this.flushQueued) { this.flushQueued = true; requestAnimationFrame(() => this.flush()); }
    if (this.active !== p.id && !p.dot.classList.contains('busy')) p.dot.classList.add('new');
  }
  flush() {
    this.flushQueued = false;
    const groups = [...this.pending];
    this.pending.clear();
    // 先统一读布局，再统一写，避免读写交替引起多次重排
    const near = new Map(groups.map(([, q]) => [q.p, q.p.el.scrollHeight - q.p.el.scrollTop - q.p.el.clientHeight < 80]));
    for (const [target, q] of groups) {
      target.append(...q.nodes.slice(-4000));
      const extra = target.childElementCount - 4000;
      if (extra > 0) { const r = document.createRange(); r.setStartBefore(target.firstElementChild); r.setEndAfter(target.children[extra - 1]); r.deleteContents(); }
    }
    for (const [p, isNear] of near) if (isNear) p.el.scrollTop = p.el.scrollHeight;
  }
  mainLog(cls, text) { const p = this.panel('main', '主控'); this.appendTo(p, p.el, h('div', { class: 'ln ' + cls }, text)); }
  toolOut(d, node) { const p = this.panel(d.tool, d.tool); const blk = this.blocks.get(`${d.tool}|${d.stepId}`); this.appendTo(p, blk ? blk.querySelector('.blk-b') : p.el, node); }
  setStep(key, status, chip) {
    const s = this.steps.get(key); if (!s) return;
    s.el.className = status; s.status = status;
    s.el.querySelector('.st').textContent = { done: '✓', failed: '!', waiting: '?', skipped: '' }[status] || '';
    if (chip) s.sub.append(h('span', { class: 'chip' }, chip));
  }
  stepItem(d) {
    const key = d.iter ? `${d.stepId}#${d.iter}` : d.stepId;
    if (this.steps.has(key)) { this.setStep(key, 'running'); return key; }
    const sub = h('div', { class: 't-sub' }, d.lane ? h('span', { class: 'chip acc' }, 'worktree') : null);
    const el = h('li', { class: 'running', style: `margin-left:${d.depth * 14}px`, title: '点击查看这一步的输入和输出', onclick: () => openStepDetail(this, d.stepId, d.title) },
      h('span', { class: 'st' }), h('div', {}, h('div', { class: 't-title' }, d.title), sub));
    this.timelineEl.append(el);
    if (SEL === this.jobId) el.scrollIntoView({ block: 'nearest' });
    this.steps.set(key, { el, sub, depth: d.depth, status: 'running', tools: new Set(), title: d.title });
    this.order.push(key);
    return key;
  }
  allRunning(status) { for (const k of this.order) if (this.steps.get(k).status === 'running') this.setStep(k, status); }
  markWaiting(stepId, on) {
    const k = this.curStep.get(stepId); if (!k) return;
    const s = this.steps.get(k);
    if (on && s.status === 'running') this.setStep(k, 'waiting');
    if (!on && s.status === 'waiting') this.setStep(k, 'running');
  }
  renderArtifacts() {
    this.artsEl.innerHTML = '';
    if (!this.artifacts.length) { this.artsEl.append(h('div', { class: 'empty' }, '需求定稿、实施方案、代码检查报告、代码变更会出现在这里')); return; }
    for (const a of this.artifacts) this.artsEl.append(artifactCard(a));
  }
  handle(type, d) {
    switch (type) {
      case 'run-start':
        this.runId = d.runId; this.runDir = d.runDir;
        this.runDirEl.innerHTML = '';
        this.runDirEl.append('记录目录：', h('button', { class: 'link', onclick: () => call('os:openPath', d.runDir) }, d.runDir));
        this.mainLog('info', `▶ 工作流 ${d.workflow} · 主工具 ${d.main}`);
        break;
      case 'step': {
        const key = this.stepItem(d);
        this.curStep.set(d.stepId, key);
        this.mainLog('stephead', `${'  '.repeat(d.depth)}━━ ${d.title}  [${d.type}]${d.lane ? '  · worktree' : ''}`);
        break;
      }
      case 'step-done': this.setStep(this.curStep.get(d.stepId) || d.stepId, d.status === 'failed' ? 'failed' : 'done', d.status === 'redo' ? '已退回重做' : null); break;
      case 'skip': this.setStep(this.curStep.get(d.stepId), 'skipped', '已跳过'); this.mainLog('', `  ↷ 条件不满足，跳过（when: ${d.when}）`); break;
      case 'info': {
        this.mainLog({ ok: 'ok', warn: 'warn', err: 'bad', dim: 'err' }[d.level] || 'info', d.text);
        if (d.text.startsWith('↻')) this.timelineEl.append(h('li', { class: 'iter', style: `margin-left:${(d.depth + 1) * 14}px` }, d.text.replace(/^↻\s*/, '')));
        break;
      }
      case 'artifact': {
        const i = this.artifacts.findIndex((x) => x.title === d.title);
        if (i >= 0) this.artifacts[i] = d; else this.artifacts.push(d);
        this.renderArtifacts();
        this.mainLog('ok', `📄 产出物「${d.title}」已更新`);
        const p = this.panels.get('artifacts'); if (this.active !== 'artifacts') p.dot.classList.add('new');
        break;
      }
      case 'tool-start': {
        const p = this.panel(d.tool, d.tool);
        const st = this.steps.get(this.curStep.get(d.stepId));
        if (st && !st.tools.has(d.tool)) { st.tools.add(d.tool); st.sub.append(h('span', { class: 'chip' + (d.interactive ? ' you' : '') }, d.tool)); }
        const blk = h('div', { class: 'blk' },
          h('div', { class: 'blk-h' }, h('span', { class: 'step' }, st?.title || d.stepId), d.lane ? h('span', { class: 'chip acc' }, 'worktree') : null,
            d.resumed ? h('span', { class: 'chip acc', title: d.sessionId ? `续接会话 ${d.sessionId}` : '' }, '↩ 续接会话') : null,
            d.round ? h('span', { class: 'chip you' }, `回答后第 ${d.round} 次`) : null, d.interactive ? h('span', { class: 'chip you' }, '前台') : null,
            h('span', { class: 'cmd', title: d.cmd }, d.cmd), d.promptFile ? h('button', { class: 'link', onclick: () => viewFile(d.promptFile, '输入（提示词）') }, '输入') : null),
          h('div', { class: 'blk-b' }));
        p.el.append(blk);
        this.blocks.set(`${d.tool}|${d.stepId}`, blk);
        p.dot.className = 'dot busy';
        this.autoFocus(d.tool);
        p.el.scrollTop = p.el.scrollHeight;
        break;
      }
      case 'tool-line': this.toolOut(d, h('div', { class: 'ln' + (d.stream === 'stderr' ? ' err' : '') }, d.text)); break;
      case 'tool-use': this.toolOut(d, h('div', { class: 'ln use' }, `🔧 ${d.name} `, h('span', { class: 'd' }, d.detail))); break;
      case 'tool-meta': this.toolOut(d, h('div', { class: 'ln meta' }, d.text)); break;
      case 'tool-done': {
        const p = this.panel(d.tool, d.tool);
        const blk = this.blocks.get(`${d.tool}|${d.stepId}`);
        const status = d.dryRun ? h('span', { class: 'chip' }, '预览') : d.timedOut ? h('span', { class: 'chip err' }, '超时终止') : d.ok ? h('span', { class: 'chip ok' }, '完成') : h('span', { class: 'chip err' }, '失败');
        blk?.append(h('div', { class: 'blk-f' }, status, h('span', {}, fmtMs(d.ms || 0)),
          d.tokens?.total ? h('span', { title: tokTitle(d.tokens) }, `${fmtTok(d.tokens.total)} tok`) : null,
          d.cost ? h('span', {}, `$${d.cost.toFixed(4)}`) : null, sessChip(d.sessionId),
          d.outFile ? h('button', { class: 'link', onclick: () => viewFile(d.outFile, '输出') }, '输出') : null));
        p.dot.className = 'dot ' + (d.ok ? 'ok' : 'err');
        break;
      }
      case 'done': this.allRunning('done'); if (d.arbitrated) this.mainLog('warn', '⚖ 已由 AI 仲裁放行（决议见 docs/orcha/DECISIONS.md），本次运行标记为"完成（AI拍板）"'); else if (d.unmet) this.mainLog('warn', '⚠ 有循环到最大轮数仍未满足结束条件，本次运行标记为"完成（未达标）"'); this.mainLog('ok', '✔ 工作流完成'); this.activate('artifacts'); this.endTabs(); break;
      case 'error': this.allRunning('failed'); this.mainLog('bad', `✘ ${d.message}`); this.endTabs(); break;
    }
  }
  endTabs() { for (const p of this.panels.values()) if (p.dot.classList.contains('busy')) p.dot.className = 'dot'; }
}
A.on('run:event', ({ jobId, type, data }) => {
  if (jobId === '__batch__' && type === 'batch-update' && data?.batchId) {
    BATCHES.set(data.batchId, data);
    renderBatches();
    return;
  }
  let v = VIEWS.get(jobId);
  if (!v) { v = new RunView({ id: jobId, cwd: '' }); VIEWS.set(jobId, v); }
  v.handle(type, data);
  if (type === 'done' && JOBS.get(jobId)) toast(`[${JOBS.get(jobId).project}] 任务完成，成果在"📄 成果"标签页`);
  if (type === 'error' && JOBS.get(jobId)) toast(`[${JOBS.get(jobId).project}] ${data.message}`, true);
});

// ───────── 定时任务页 ─────────
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : '-');
const schedStatus = { done: '完成', 'done-unmet': '完成（未达标）', 'done-arbitrated': '完成（AI拍板）', 'done-flagged': '完成（待拍板）', 'awaiting-approval': '待拍板', failed: '失败', stopped: '已停止', missed: '错过', skipped: '本次跳过', paused: '已暂停（需处理）' };
async function loadSchedules() {
  const [list, log] = await Promise.all([call('sched:list'), call('sched:log')]);
  const box = $('#sched-list'); box.innerHTML = '';
  if (!list.length) box.append(h('div', { class: 'card empty' }, '还没有定时任务。可以点右上角新建，或在"任务"页填好需求后点"设为定时任务…"'));
  for (const x of list) {
    // 因需人工处理而暂停的计划已停用：开关与「下次」处写明怎么恢复
    const pausedOff = !x.enabled && x.lastStatus === 'paused';
    const sw = h('button', { class: 'switch' + (x.enabled ? ' on' : ''), title: x.enabled ? '已启用' : pausedOff ? '已暂停（需处理）：处理后打开开关重新启用' : '已停用', onclick: guard(async () => { await call('sched:enable', x.id, !x.enabled); loadSchedules(); }) });
    const hist = h('div', { hidden: true, style: 'grid-column:1/-1' }, h('table', { class: 'tbl' },
      h('tr', {}, ['时间', '结果', '说明', ''].map((t) => h('th', {}, t))),
      (x.history || []).map((r) => h('tr', {}, h('td', {}, fmtTime(r.at)), h('td', {}, h('span', { class: `st-badge ${r.status === 'missed' ? 'stopped' : r.status}` }, schedStatus[r.status] || r.status)),
        h('td', { style: 'color:var(--text-2);font-size:12.5px' }, r.error || '', r.flaggedKeys?.length ? h('span', { style: 'color:var(--warn)' }, `⚠ 待拍板：${r.flaggedKeys.join('、')}`) : null), h('td', {}, r.runDir ? h('button', { class: 'link', onclick: () => call('os:openPath', r.runDir) }, '记录目录') : null)))));
    box.append(h('div', { class: 'card sc' + (x.enabled ? '' : ' off') }, sw,
      h('div', { style: 'min-width:0' },
        h('div', { class: 'nm' }, x.name, h('span', { class: 'chip acc' }, x.whenText), h('span', { class: 'chip' + (x.approval === 'wait' ? ' you' : '') }, x.approval === 'wait' ? '等我拍板' : '无人值守'),
          (x.post?.branch || x.post?.autoBranch) ? h('span', { class: 'chip' }, `🌿 ${x.post.branch || '需求分支'}`) : null,
          x.post?.push ? h('span', { class: 'chip' }, '推送') : null, x.post?.jira ? h('span', { class: 'chip' }, '回写Jira') : null,
          x.lastStatus ? h('span', { class: `st-badge ${x.lastStatus === 'missed' ? 'stopped' : x.lastStatus}`, title: x.lastError || '' }, `上次：${schedStatus[x.lastStatus] || x.lastStatus}`) : null),
        h('div', { class: 'ds' }, h('span', {}, `📁 ${x.project}`), h('span', {}, `⇄ ${baseName(x.workflow).replace(/\.json$/, '')}`), h('span', {}, `下次：${x.enabled ? fmtTime(x.nextRun) : pausedOff ? '已暂停（处理后重新启用）' : '已停用'}`)),
        h('div', { class: 'ds', title: x.task }, h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, x.task)),
        ['skipped', 'paused'].includes(x.lastStatus) && x.lastError ? h('div', { style: 'font-size:12px;color:var(--warn);margin-top:4px' }, `⚠ ${x.lastError}`) : null),
      h('div', { class: 'wf-actions' },
        h('button', { class: 'btn small', onclick: guard(async () => {
          const j = await call('sched:runNow', x.id);
          if (!j) { toast('未启动任务'); return; }
          if (j._none) { toast(j.reason || '未发现待处理单，未启动任务', !!j.blocked); return; }
          if (j._isBatch) {
            if (j.batch) { BATCHES.set(j.batch.batchId, j.batch); renderBatches(); }
            go('run');
            toast(`已启动批次 ${j.batch?.batchId || ''}`);
            return;
          }
          onJob(j); go('run'); selectJob(j.id);
        }) }, '立即运行'),
        (x.history || []).length ? h('button', { class: 'btn small', onclick: () => (hist.hidden = !hist.hidden) }, '历史') : null,
        h('button', { class: 'btn small', onclick: () => openScheduleEditor(x) }, '编辑'),
        h('button', { class: 'btn small danger', onclick: guard(async () => {
          const ok = await dialog({ title: `删除定时任务"${x.name}"？`, buttons: [{ label: '取消', value: false }, { label: '删除', value: true, cls: 'primary' }] });
          if (ok) { await call('sched:delete', x.id); loadSchedules(); }
        }) }, '删除')),
      hist));
  }
  const lg = $('#sched-log'); lg.innerHTML = '';
  if (!log.length) lg.append(h('div', {}, '暂无'));
  for (const l of log.slice(0, 50)) lg.append(h('div', { style: l.level === 'warn' ? 'color:var(--warn)' : l.level === 'err' ? 'color:var(--err)' : '' }, `${new Date(l.at).toLocaleString()}  ${l.text}`));
}
A.on('sched:changed', () => { if (S.page === 'schedules') loadSchedules(); });
A.on('sched:log', () => { if (S.page === 'schedules') loadSchedules(); });
$('#sched-new').addEventListener('click', () => openScheduleEditor({ cwd: S.cwd }));

/** “完成后”分支/推送/回写复选框：返回容器和读取当前值的函数 */
function makePostBox(post = {}, wfBranch = null) {
  const autoOn = post.autoBranch !== undefined ? !!post.autoBranch : (Boolean(post.branch) || !!wfBranch?.auto);
  const autoBranch = h('input', { type: 'checkbox', checked: autoOn });
  const branchInp = h('input', { type: 'text', value: post.branch || '', class: 'mono', placeholder: '可选：指定需求分支名（留空自动生成 feature/编号-摘要）' });
  const branchRow = h('div', { style: 'padding-left:22px', hidden: !autoOn && !post.branch }, branchInp);
  // 推送：新建默认勾选；已有对象取 push，旧记录只有 commit 时按 commit
  const push = h('input', { type: 'checkbox', checked: post.push !== undefined ? !!post.push : post.commit !== undefined ? !!post.commit : true });
  const jira = h('input', { type: 'checkbox', checked: !!post.jira });
  const sync = () => {
    branchRow.hidden = !autoBranch.checked && !branchInp.value.trim();
  };
  autoBranch.addEventListener('change', sync);
  branchInp.addEventListener('input', sync);
  const box = h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
    h('label', { class: 'check' }, autoBranch, ' 自动创建需求分支（停在保护分支时自动派生）'),
    branchRow,
    h('label', { class: 'check' }, push, ' 完成后拉取并推送（保护分支只本地提交）'),
    h('label', { class: 'check' }, jira, ' 完成后回写 Jira（需求里有编号时）'));
  return {
    box,
    get: () => {
      const b = branchInp.value.trim();
      return { push: push.checked, jira: jira.checked, autoBranch: autoBranch.checked || !!b, ...(b ? { branch: b } : {}) };
    },
  };
}

async function openScheduleEditor(x = {}) {
  const st = {
    id: x.id, name: x.name || '', cwd: x.cwd || S.cwd || '', workflow: x.workflow || '', task: x.task || '',
    inputs: { files: (x.inputs?.files || []).map((p) => ({ name: baseName(p), path: p })), links: [...(x.inputs?.links || [])], dirs: [...(x.inputs?.dirs || [])] },
    when: x.when ? { ...x.when } : { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }, approval: x.approval || 'auto',
  };
  const name = h('input', { type: 'text', value: st.name, placeholder: '例如：每天早上自动修复 lint 问题' });
  const cwd = h('input', { type: 'text', value: st.cwd, class: 'grow', placeholder: 'D:\\code\\my-app' });
  const wfSel = h('select', {});
  const task = h('textarea', { rows: 3, placeholder: '需求，写法和手动运行一样' }); task.value = st.task;
  const filesBox = h('div', { class: 'inputs-list' });
  const linksBox = h('div', { class: 'inputs-list' });
  const dirsBox = h('div', { class: 'inputs-list' });
  const renderSchedInputs = () => {
    filesBox.innerHTML = ''; linksBox.innerHTML = ''; dirsBox.innerHTML = '';
    renderChips(filesBox, st.inputs.files, '文件', (i) => { st.inputs.files.splice(i, 1); renderSchedInputs(); });
    renderChips(linksBox, st.inputs.links, linkLabel, (i) => { st.inputs.links.splice(i, 1); renderSchedInputs(); });
    renderChips(dirsBox, st.inputs.dirs, '目录', (i) => { st.inputs.dirs.splice(i, 1); renderSchedInputs(); });
  };
  renderSchedInputs();
  const fileInp = h('input', { type: 'file', multiple: true, hidden: true });
  fileInp.addEventListener('change', guard(async () => { await addFileObjects([...fileInp.files], st.inputs.files); renderSchedInputs(); fileInp.value = ''; }));
  const addFileBtn = h('button', { class: 'btn small', onclick: guard(async () => {
    if (await pickFilesInto(st.inputs.files)) renderSchedInputs(); else fileInp.click();
  }) }, '＋ 添加文件');
  const addLinkBtn = h('button', { class: 'btn small', onclick: guard(async () => { st.inputs.links.push(...await promptLinks()); renderSchedInputs(); }) }, '＋ 添加链接');
  const addDirBtn = h('button', { class: 'btn small', onclick: guard(async () => { if (pushDir(st.inputs.dirs, await pickDirPath())) renderSchedInputs(); }) }, '＋ 添加目录');
  // 完成后选项：新建时按工作流 branch 默认值初始化，编辑已有任务保留已存值
  let postBox = null;
  const postHost = h('div');
  const refreshPost = async (first) => {
    if (!first && x.id) return;
    let wfBranch = null;
    try { if (wfSel.value) wfBranch = (await call('wf:load', cwd.value.trim() || S.cwd, wfSel.value)).wf.branch || null; } catch { /* 取不到就不套用默认 */ }
    postBox = makePostBox(first ? (x.post || {}) : {}, wfBranch);
    postHost.innerHTML = ''; postHost.append(postBox.box);
  };
  const loadWfs = async () => {
    wfSel.innerHTML = '';
    try {
      const list = await call('wf:list', cwd.value.trim());
      const cur = st.workflow ? baseName(st.workflow).replace(/\.json$/, '') : 'quick';
      for (const w of list) wfSel.append(h('option', { value: w.file, selected: w.file === st.workflow || w.name === cur }, `${w.name}（${scopeLabel[w.scope]}）`));
    } catch (e) { toast(e.message, true); }
  };
  const reloadWfs = async (first) => { await loadWfs(); await refreshPost(first); };
  cwd.addEventListener('change', () => reloadWfs(false));
  wfSel.addEventListener('change', guard(() => refreshPost(false)));
  await reloadWfs(true);

  // 时间规则
  const kinds = [['daily', '每天'], ['weekly', '每周'], ['interval', '每隔几小时'], ['once', '只执行一次'], ['cron', 'cron 表达式']];
  const kindSeg = h('div', { class: 'seg' });
  const whenBox = h('div', { class: 'row', style: 'align-items:center;flex-wrap:wrap' });
  const preview = h('div', { class: 'preview' });
  const refreshPreview = async () => {
    try { const ts = await call('sched:preview', st.when); preview.textContent = ts.length ? `接下来：${ts.map((t) => new Date(t).toLocaleString()).join('；')}` : '没有将来的执行时间'; preview.style.color = ''; }
    catch (e) { preview.textContent = e.message; preview.style.color = 'var(--err)'; }
  };
  const renderWhen = () => {
    kindSeg.innerHTML = '';
    for (const [k, l] of kinds) kindSeg.append(h('button', { class: st.when.kind === k ? 'on' : '', onclick: () => {
      const t = st.when.time || '09:00';
      st.when = { daily: { kind: 'daily', time: t }, weekly: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: t }, interval: { kind: 'interval', hours: 2 }, once: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString().slice(0, 16) }, cron: { kind: 'cron', expr: '0 9 * * 1-5' } }[k];
      renderWhen();
    } }, l));
    whenBox.innerHTML = '';
    const w = st.when;
    const timeInp = () => { const i = h('input', { type: 'time', value: w.time || '09:00' }); i.addEventListener('change', () => { w.time = i.value; refreshPreview(); }); return i; };
    if (w.kind === 'daily') whenBox.append('时间', timeInp());
    if (w.kind === 'weekly') {
      const wd = h('div', { class: 'wd' }, [1, 2, 3, 4, 5, 6, 7].map((d) => h('button', { class: w.days.includes(d) ? 'on' : '', onclick: (e) => {
        w.days = w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d].sort(); e.target.classList.toggle('on'); refreshPreview();
      } }, '一二三四五六日'[d - 1])));
      whenBox.append(wd, '时间', timeInp());
    }
    if (w.kind === 'interval') { const i = h('input', { type: 'number', min: 1, max: 23, value: w.hours, style: 'width:80px' }); i.addEventListener('change', () => { w.hours = +i.value; refreshPreview(); }); whenBox.append('每', i, '小时（整点执行）'); }
    if (w.kind === 'once') { const i = h('input', { type: 'datetime-local', value: (w.at || '').slice(0, 16) }); i.addEventListener('change', () => { w.at = i.value; refreshPreview(); }); whenBox.append('执行时间', i); }
    if (w.kind === 'cron') { const i = h('input', { type: 'text', value: w.expr, class: 'mono', style: 'width:220px' }); i.addEventListener('change', () => { w.expr = i.value.trim(); refreshPreview(); }); whenBox.append(i, h('small', { style: 'color:var(--text-3)' }, '分 时 日 月 周，例如 */30 9-18 * * 1-5')); }
    refreshPreview();
  };
  renderWhen();

  const approval = h('div', { class: 'radio' });
  const renderApproval = () => {
    approval.innerHTML = '';
    for (const [k, t, d] of [['auto', '无人值守', '自动通过所有拍板，子 agent 的问题按它的推荐处理，需要你直接对话的步骤会跳过，合并冲突交给主工具。适合固定、明确的任务。'],
      ['wait', '等我拍板', '到点开始后，遇到拍板和提问会弹窗并发系统通知，等你处理。需要 orcha 开着（托盘里也行）。']]) {
      approval.append(h('label', { class: st.approval === k ? 'on' : '', onclick: () => { st.approval = k; renderApproval(); } }, h('input', { type: 'radio', name: 'appr', checked: st.approval === k }), h('div', {}, h('b', {}, t), h('small', {}, d))));
    }
  };
  renderApproval();

  const m = openModal({
    title: st.id ? '编辑定时任务' : '新建定时任务', wide: true,
    body: [
      h('label', { class: 'field' }, h('span', {}, '名称'), name),
      h('div', { class: 'row' }, h('label', { class: 'field grow' }, h('span', {}, '项目文件夹'), h('div', { class: 'row', style: 'gap:6px' }, cwd, h('button', { class: 'btn', onclick: guard(async () => { const d = await pickProjectDialog(cwd.value); if (d) { cwd.value = d; await call('project:use', d); await reloadWfs(false); } }) }, '选择…'))),
        h('label', { class: 'field grow' }, h('span', {}, '工作流'), wfSel)),
      h('label', { class: 'field' }, h('span', {}, '需求'), task),
      h('div', { class: 'field' }, h('span', {}, '需求素材（可选）'), filesBox, linksBox, h('div', { class: 'inputs-actions' }, addFileBtn, addLinkBtn, fileInp)),
      h('div', { class: 'field' }, h('span', {}, '代码目录（可选：项目文件夹之外需要读写的代码仓库）'), dirsBox, h('div', { class: 'inputs-actions' }, addDirBtn)),
      h('div', { class: 'field' }, h('span', {}, '什么时候执行'), kindSeg, whenBox, preview),
      h('div', { class: 'field' }, h('span', {}, '拍板方式'), approval),
      h('div', { class: 'field' }, h('span', {}, '完成后'), postHost),
    ],
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), h('button', { class: 'btn primary', onclick: guard(async () => {
      const saved = await call('sched:save', { id: st.id, name: name.value.trim(), cwd: cwd.value.trim(), workflow: wfSel.value, task: task.value.trim(),
        inputs: { files: st.inputs.files.map((f) => f.path), links: st.inputs.links, dirs: st.inputs.dirs }, when: st.when, approval: st.approval, post: postBox.get(), enabled: x.enabled ?? true });
      m.close();
      toast(`已保存，下次执行：${fmtTime(saved.nextRun)}`);
      go('schedules');
      // 查远端要几秒，不挡住保存；检查本身失败不影响计划
      const chk = await call('sched:checkBranch', saved.id).catch(() => null);
      if (chk?.bad) toast(`计划已保存，但分支检查有问题：${chk.text}`, true);
    }) }, '保存')],
  });
}

function artifactCard(a) {
  const ic = { 需求素材: '素', 需求定稿: '需', 实施方案: '案', 代码检查报告: '审', 代码变更: '±' }[a.title] || '文';
  return h('div', { class: 'art' }, h('div', { class: 'ic' }, ic),
    h('div', { class: 'grow' }, h('div', { class: 't' }, a.title), h('div', { class: 'f' }, a.file)),
    h('button', { class: 'btn small', onclick: () => viewFile(a.file, a.title, a.kind) }, '查看'),
    h('button', { class: 'btn small', onclick: () => call('os:showItem', a.file) }, '打开位置'));
}

// ───────── 查看文件 / 步骤输入输出 / 运行记录 ─────────
function renderDiff(text) {
  const pre = h('pre', { class: 'diff' });
  for (const line of String(text).split('\n').slice(0, 20000)) {
    const cls = line.startsWith('diff --git') ? 'h' : line.startsWith('+') && !line.startsWith('+++') ? 'a' : line.startsWith('-') && !line.startsWith('---') ? 'd' : '';
    pre.append(cls ? h('span', { class: cls }, line) : document.createTextNode(line + '\n'));
  }
  return pre;
}
async function fileView(p, kind) {
  const text = await call('file:read', p);
  if (text == null) return h('div', { class: 'empty' }, '(文件不存在)');
  if (kind === 'diff' || /\.(diff|patch)$/.test(p)) return renderDiff(text);
  if (/\.(png|jpe?g|gif|webp|svg|pdf|docx|pptx|xlsx)$/i.test(p)) return h('div', { class: 'empty' }, '二进制文件，请点"打开位置"查看');
  return md(text);
}
async function viewFile(p, title, kind) {
  const body = h('div', { class: 'md-box' }, await fileView(p, kind));
  openModal({ title: `${title} · ${baseName(p)}`, wide: true, body: [h('div', { class: 'path', style: 'font-size:12px;color:var(--text-3);font-family:var(--mono);word-break:break-all' }, p), body],
    footer: [h('button', { class: 'btn', onclick: () => call('os:showItem', p) }, '打开位置')] });
}

/** 一步的全部调用：每次调用的输入 / 输出并排显示，加上这一步里你的回答和拍板 */
function callsView(run, stepIds) {
  const calls = run.calls.filter((c) => stepIds.includes(c.stepId));
  const logs = (run.log || []).filter((l) => stepIds.includes(l.step) && (l.asked || l.decision));
  const io = h('div', { class: 'io' });
  const show = async (c, row) => {
    list.querySelectorAll('.callrow').forEach((r) => r.classList.toggle('on', r === row));
    io.innerHTML = '';
    io.append(
      h('div', {}, h('div', { class: 'io-t' }, '输入（提示词）', c.promptFile ? h('button', { class: 'link', onclick: () => call('os:showItem', c.promptFile) }, '打开位置') : null), h('div', { class: 'md-box' }, c.promptFile ? await fileView(c.promptFile) : '—')),
      h('div', {}, h('div', { class: 'io-t' }, '输出', c.outFile ? h('button', { class: 'link', onclick: () => call('os:showItem', c.outFile) }, '打开位置') : null), h('div', { class: 'md-box' }, c.outFile ? await fileView(c.outFile) : h('div', { class: 'empty' }, c.ok === undefined ? '运行中…' : '没有输出'))));
  };
  const list = h('div', { class: 'calls' }, calls.map((c) => {
    const row = h('div', { class: 'callrow', onclick: () => show(c, row) },
      h('span', { class: 'tool' }, c.tool), h('span', { class: 'chip' }, c.title || c.stepId),
      c.round ? h('span', { class: 'chip you' }, `回答后第 ${c.round} 次`) : null, c.resumed ? h('span', { class: 'chip acc' }, '↩ 续接') : null,
      c.interactive ? h('span', { class: 'chip you' }, '前台') : null, c.lane ? h('span', { class: 'chip acc' }, 'worktree') : null,
      c.ok === undefined ? h('span', { class: 'chip acc' }, '运行中') : c.ok ? h('span', { class: 'chip ok' }, '完成') : h('span', { class: 'chip err' }, c.timedOut ? '超时' : '失败'),
      sessChip(c.sessionId),
      h('span', { class: 'meta', title: tokTitle(c.tokens) }, c.ms != null ? fmtMs(c.ms) : '', c.tokens?.total ? ` · ${fmtTok(c.tokens.total)} tok` : '', c.cost ? ` · $${c.cost.toFixed(4)}` : ''));
    return row;
  }));
  if (calls.length) setTimeout(() => list.firstChild?.click(), 0);
  const logBox = logs.length ? h('div', { class: 'calls' }, logs.map((l) => h('div', { class: 'logline' },
    l.asked ? [h('b', {}, `${l.tool} 问：`), h('div', { style: 'white-space:pre-wrap' }, l.asked), h('b', {}, '你答：'), ` ${l.answer}`]
      : [h('b', {}, '你的拍板：'), { approved: '通过', edited: '修改后通过', redo: '退回重做' }[l.decision] || l.decision, l.feedback ? `（意见：${l.feedback}）` : '']))) : null;
  return [calls.length ? list : h('div', { class: 'empty' }, '这一步没有调用 AI 工具'), logBox, calls.length ? io : null];
}
async function openStepDetail(view, stepId, title) {
  if (!view.runId) return;
  const run = await call('runs:get', view.cwd || JOBS.get(view.jobId)?.cwd, view.runId);
  const ids = [stepId, `${stepId}-merge`];
  openModal({ title: `步骤：${title}`, wide: true, body: callsView(run, ids) });
}

// 记录页
const HS = { list: [], cur: null };
const statusLabel = { done: '完成', 'done-unmet': '完成（未达标）', 'done-arbitrated': '完成（AI拍板）', 'done-flagged': '完成（待拍板）', 'awaiting-approval': '待拍板', failed: '失败', stopped: '已停止', running: '运行中' };
const stopReasonLabel = { 'user-stop': '手动停止', 'app-exit': '程序退出', crash: '异常退出', timeout: '超时', 'provider-drift': '渠道模型漂移', budget: '预算超限', quota: '限额暂停' };
const runStatusBadge = (r) => (r.status === 'running' && r.stale
  ? { cls: 'stopped', text: '已中断（原因未知）' }
  : { cls: r.status, text: statusLabel[r.status] || r.status });
async function loadHistory() {
  const box = $('#history-list'); box.innerHTML = '';
  if (!S.cwd) { box.append(h('div', { class: 'empty' }, '先选择项目文件夹')); return; }
  HS.list = await call('runs:list', S.cwd);
  if (!HS.list.length) box.append(h('div', { class: 'empty' }, '还没有运行记录'));
  for (const r of HS.list) {
    const sb = runStatusBadge(r);
    box.append(h('div', { class: 'wf-item' + (HS.cur === r.id ? ' active' : ''), onclick: (e) => { box.querySelectorAll('.wf-item').forEach((x) => x.classList.remove('active')); e.currentTarget.classList.add('active'); openRun(r.id); } },
      h('div', { class: 'n' }, new Date(r.startedAt || r.id.replace(/T(\d+)-(\d+)-(\d+)/, 'T$1:$2:$3Z')).toLocaleString(),
        h('span', { class: `st-badge ${sb.cls}` }, sb.text),
        r.parentRunId ? h('span', { class: 'chip acc' }, r.handoffKey ? `↳ 拍板 ${r.handoffKey}` : '↳ 增量承接') : null,
        r.unresolvedRelated ? h('span', { class: 'chip' }, `关联问题 ${r.unresolvedRelated}`) : null),
      h('div', { class: 'd' }, `${r.workflow || ''} · ${r.task}`)));
  }
}
async function openRun(id) {
  HS.cur = id;
  const run = await call('runs:get', S.cwd, id);
  const box = $('#history-detail'); box.innerHTML = '';
  const stepIds = [...new Set(run.calls.map((c) => c.stepId))];
  const titles = Object.fromEntries(run.calls.map((c) => [c.stepId, c.title || c.stepId]));
  const stepSel = h('select', {}, h('option', { value: '' }, '全部步骤'), stepIds.map((s) => h('option', { value: s }, titles[s])));
  const callsBox = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
  const renderCalls = () => { callsBox.innerHTML = ''; callsBox.append(...callsView(run, stepSel.value ? [stepSel.value] : stepIds).filter(Boolean)); };
  stepSel.addEventListener('change', renderCalls);
  // 汇总本次运行各 CLI 的 Token 消耗与费用（缓存读取单价远低于普通输入，只看 Token 会放大消耗；未记录费用的工具单独注明）
  const runTok = { in: 0, cacheRead: 0, out: 0, total: 0 };
  const byCli = new Map();
  let runCost = 0;
  const costedCli = new Set();
  for (const c of run.calls || []) {
    if (c.cost) { runCost += c.cost; costedCli.add(c.tool); }
    if (!c.tokens?.total) continue;
    runTok.in += c.tokens.in || 0; runTok.cacheRead += c.tokens.cacheRead || 0; runTok.out += c.tokens.out || 0; runTok.total += c.tokens.total || 0;
    byCli.set(c.tool, (byCli.get(c.tool) || 0) + c.tokens.total);
  }
  const cliPart = [...byCli.entries()].map(([t, n]) => `${t} ${fmtTok(n)}${runCost && !costedCli.has(t) ? '（费用未记录）' : ''}`).join(' · ');
  const tokSummary = runTok.total ? `${fmtTok(runTok.total)} tok${runCost ? ` · $${runCost.toFixed(2)}` : ''}（${tokParts(runTok)}；${cliPart}）` : null;
  const sb = runStatusBadge(run);
  const flaggedItems = (run.flaggedJiraKeys || []).length ? run.flaggedJiraKeys : (run.postResult?.flagged || []);
  // 待拍板信息：无 Jira 单级待确认项时，回退显示工作流层的 flagged 步骤
  const flaggedSteps = !flaggedItems.length
    ? (run.flagged || []).map((f) => `${f.step}${f.reason ? `：${f.reason}` : ''}`)
    : [];
  const canFollowUp = run.status !== 'running' || run.stale;
  const hasGenericFlag = !flaggedItems.length && ((run.flagged || []).length > 0 || run.status === 'awaiting-approval');
  box.append(
    h('div', { class: 'row between' }, h('h2', {}, '运行详情', h('span', { class: `st-badge ${sb.cls}` }, sb.text)),
      h('div', { class: 'wf-actions' }, h('button', { class: 'btn', onclick: () => call('os:openPath', run.dir) }, '打开记录目录'),
        h('button', { class: 'btn', onclick: guard(() => openPendingJiraModal(run)) }, '检查剩余 Jira 单'),
        h('button', { class: 'btn', onclick: guard(() => openManualPost(run)) }, '建分支 / 提交'),
        // "运行中"可能是程序被直接关掉后留下的，能否继续由后端判断
        ['failed', 'stopped', 'running', 'awaiting-approval'].includes(run.status) ? h('button', { class: 'btn primary', onclick: guard(() => openResume(run)) }, '继续执行') : null,
        canFollowUp ? h('button', { class: 'btn primary', onclick: guard(() => openFollowUpModal(run)) }, '带意见增量修改') : null,
        h('button', { class: 'btn', onclick: () => { $('#run-task').value = run.task; lsSet('task', run.task); $('#run-cwd').value = S.cwd; go('run'); } }, '用这个需求再跑一次'))),
    flaggedItems.length ? renderRunFlaggedPanel(run, flaggedItems) : (hasGenericFlag ? renderGenericDecisionPanel(run) : ''),
    renderRunRelated(run) || '',
    h('div', { class: 'kv' }, h('div', {}, '工作流'), h('div', {}, run.workflow), h('div', {}, '开始'), h('div', {}, run.startedAt ? new Date(run.startedAt).toLocaleString() : '-'),
      h('div', {}, '结束'), h('div', {}, run.endedAt ? new Date(run.endedAt).toLocaleString() : '-'),
      run.parentRunId ? h('div', {}, '承接自') : null,
      run.parentRunId ? h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
        h('button', { class: 'link mono', onclick: () => openRun(run.parentRunId) }, run.parentRunId),
        run.handoff?.skipLocate ? h('span', { class: 'chip ok' }, '已跳过重复定位') : null,
        run.modelOverrides?.impl ? h('span', { class: 'chip acc' }, `实现模型 ${run.modelOverrides.impl}`) : null) : null,
      run.followUps?.length ? h('div', {}, '增量修改') : null,
      run.followUps?.length ? h('div', {}, `已发起 ${run.followUps.length} 次（最近：${String(run.followUps.at(-1)?.note || '').slice(0, 60)}）`) : null,
      run.stopReason ? h('div', {}, '停止原因') : null, run.stopReason ? h('div', {}, `${stopReasonLabel[run.stopReason] || run.stopReason} (${run.stopReason})`) : null,
      run.arbiter ? h('div', {}, 'AI 仲裁') : null, run.arbiter ? h('div', {}, `${run.arbiter.verdict}${run.arbiter.tool ? ` · ${run.arbiter.tool}` : ''}${run.arbiter.reason ? `（${run.arbiter.reason}）` : ''}`) : null,
      (run.targetBranch || run.postResult?.branch) ? h('div', {}, '需求分支') : null, (run.targetBranch || run.postResult?.branch) ? h('div', { class: 'mono' }, run.targetBranch || run.postResult?.branch) : null,
      flaggedSteps.length ? h('div', {}, '待拍板') : null, flaggedSteps.length ? h('div', { style: 'color:var(--warn)' }, flaggedSteps.join('；')) : null,
      tokSummary ? h('div', {}, 'Token') : null, tokSummary ? h('div', { title: tokTitle(runTok) }, tokSummary) : null,
      run.error ? h('div', {}, '错误') : null, run.error ? h('div', { style: 'color:var(--err)' }, run.error) : null),
    h('div', {}, h('div', { class: 'section-t' }, '需求'), h('div', { class: 'md-box', style: 'min-height:0;max-height:180px' }, md(run.task))),
    h('div', {}, h('div', { class: 'section-t' }, `成果（${run.artifacts.length}）`), h('div', { class: 'arts' }, run.artifacts.length ? run.artifacts.map(artifactCard) : h('div', { class: 'empty', style: 'padding:12px' }, '没有产出物'))),
    h('div', {}, h('div', { class: 'row between', style: 'margin-bottom:8px' }, h('div', { class: 'section-t', style: 'margin:0' }, `每一步的输入和输出（${run.calls.length} 次调用）`), stepSel), callsBox));
  renderCalls();
}
/** 渲染结构化拍板 / 前序上下文摘要（拍板详情、相关功能、代码文件、已有提交） */
function renderDecisionContextBox(dc, item = null, { showQuestion = true } = {}) {
  if (!dc) return null;
  const question = showQuestion ? (item?.question || '') : '';
  const features = (item?.features?.length ? item.features : dc.features) || [];
  const files = (dc.codeFiles || []).map((f) => (typeof f === 'string' ? f : `${f.file}${f.lines ? `:${f.lines}` : ''}`));
  const commits = dc.commits || [];
  if (!question && !features.length && !files.length && !commits.length) return null;

  const parts = [];
  if (question) {
    parts.push(h('div', { class: 'dc-sec' }, h('b', {}, '拍板内容详情：'), h('div', { class: 'dc-pre' }, question)));
  }
  if (features.length) {
    parts.push(h('div', { class: 'dc-sec' }, h('b', {}, '相关功能 / 影响范围：'),
      h('ul', { class: 'dc-list' }, features.slice(0, 5).map((f) => h('li', {}, f)))));
  }
  if (files.length) {
    const head = files.slice(0, 6);
    const rest = files.slice(6);
    parts.push(h('div', { class: 'dc-sec' }, h('b', {}, `相关代码文件（${files.length}）：`),
      h('div', { class: 'dc-files' }, head.map((f) => h('code', {}, f))),
      rest.length ? h('details', { class: 'dc-more' }, h('summary', {}, `展开其余 ${rest.length} 个文件`),
        h('div', { class: 'dc-files' }, rest.map((f) => h('code', {}, f)))) : null));
  }
  if (commits.length) {
    parts.push(h('div', { class: 'dc-sec' }, h('b', {}, '已有前置提交：'),
      h('div', { class: 'dc-files' }, commits.map((c) => h('code', {}, `${c.repo}@${c.branch || '-'} ${String(c.commit || '').slice(0, 8)}${c.pushed ? ' (已推)' : ''}`)))));
  }
  return h('div', { class: 'dc-box' }, parts);
}

/** 记录页：本次审核记录的关联问题 */
function renderRunRelated(run) {
  const cwd = S.cwd;
  const onDone = async () => { await loadHistory(); await openRun(run.id); };
  const args = (x) => ({ cwd, runId: run.id, issue: x, onDone });
  return renderRelatedPanel(run.relatedIssues, { onFix: (x) => openRelatedFixModal(args(x)), onIgnore: (x) => ignoreRelatedIssue(args(x)), onReopen: (x) => reopenRelatedIssue(args(x)) });
}

/** 记录页：非 Jira 待拍板 / awaiting-approval 通用拍板面板 */
function renderGenericDecisionPanel(run) {
  const dc = run.decisionContext;
  const item = (dc?.items || [])[0] || null;
  return h('div', { class: 'flag-panel' },
    h('div', { class: 'row between', style: 'gap:8px' },
      h('div', { class: 'section-t', style: 'margin:0;color:var(--warn)' }, '✋ 待人工拍板'),
      h('div', { class: 'wf-actions' },
        h('button', { class: 'btn small primary', onclick: guard(() => openFollowUpModal(run)) }, '带意见增量修改'))),
    renderDecisionContextBox(dc, item, { showQuestion: true }));
}

/** 记录页：单次运行待人工确认（flaggedJiraKeys）面板 */
function renderRunFlaggedPanel(run, items) {
  const dc = run.decisionContext || null;
  const unresolved = items.filter((f) => !f.decided).length;
  const decText = (f) => {
    if (f.decided === 'accept') return `已认可并补写 Jira${f.jiraStatus ? `（${f.jiraStatus}）` : ''}`;
    if (f.decided === 'rerun') return '已带意见继续修改';
    if (f.decided === 'dismiss') return '已标记人工处理';
    return '待确认';
  };
  return h('div', { class: 'flag-panel' + (unresolved ? '' : ' resolved') },
    h('div', { class: 'row between', style: 'gap:8px' },
      h('div', { class: 'section-t', style: `margin:0;color:${unresolved ? 'var(--warn)' : 'var(--ok)'}` },
        unresolved ? `✋ 待人工确认（${unresolved} 单未处理）` : `✔ 人工确认记录（${items.length} 单已处理）`),
      unresolved ? h('small', { style: 'color:var(--text-3)' }, '这些单子此前只发了 Jira 评论、未回写流转，请在这里拍板选择') : null),
    items.map((f) => {
      const dcItem = (dc?.items || []).find((x) => String(x.key || '').toUpperCase() === String(f.key || '').toUpperCase()) || null;
      const showDetailQ = Boolean(dcItem?.question && dcItem.question.trim() !== String(f.why || '').trim());
      return h('div', { class: 'flag-item' },
        h('div', { style: 'flex:1;min-width:240px' },
          h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
            h('b', { class: 'mono' }, f.key),
            h('span', { class: 'chip ' + (f.decided ? 'ok' : 'you') }, decText(f)),
            f.error ? h('span', { class: 'chip err' }, `评论失败：${f.error}`) : null),
          f.why ? h('div', { class: 'why' }, f.why) : null,
          renderDecisionContextBox(dc, dcItem, { showQuestion: showDetailQ }),
          f.decisionNote ? h('div', { class: 'note' }, `确认意见：${f.decisionNote}${f.decidedAt ? `（${new Date(f.decidedAt).toLocaleString()}）` : ''}`) : null),
        !f.decided ? h('div', { class: 'wf-actions' },
          h('button', { class: 'btn small primary', onclick: guard(() => openFlaggedDecisionModal(run, f, 'accept')) }, '认可并回写 Jira'),
          h('button', { class: 'btn small', onclick: guard(() => openFlaggedDecisionModal(run, f, 'rerun')) }, '带意见继续修改'),
          h('button', { class: 'btn small', onclick: guard(() => openFlaggedDecisionModal(run, f, 'dismiss')) }, '标记已处理')) : null);
    }));
}

/** 统一弹窗：拍板后带意见继续修改（flagged rerun）与普通已完成记录的增量修改（followUp） */
async function openFollowUpModal(run, { item = null, mode = 'followUp' } = {}) {
  const cwd = S.cwd;
  const info = await call('runs:handoffInfo', cwd, run.id, item?.key || '');
  const isFlaggedRerun = mode === 'flaggedRerun' && item?.key;
  const noteArea = h('textarea', {
    rows: 5,
    placeholder: isFlaggedRerun
      ? '必填：明确写出你的拍板选择，写全四项可减少返工，例如：\n方案：采用定位结论的方案 B（后端中转）\n权限/口径：登录可访问，数据权限与列表一致\n范围：只改 4 个下载入口和 1 个新接口\n验证：编译 + 相关单测，不做浏览器探针'
      : '必填：写出你的增量修改要求（将基于前序定位与代码文件直接修改，无需重新定位复现）',
  });

  const st = {
    auto: !!run.autoApprove,
    skipLocate: !!info.canSkipLocate,
    implModel: '',
  };

  const skipCb = h('input', {
    type: 'checkbox',
    checked: st.skipLocate,
    disabled: !info.canSkipLocate,
    onchange: () => { st.skipLocate = skipCb.checked; },
  });
  const skipHint = info.canSkipLocate
    ? '已保留前序定位结论与代码文件；勾选后跳过「定位与复现」直接进入实现，若本次拍板改变了大范围模块可取消勾选强制重定位。'
    : info.locateUnresolved
      ? '前序记录标为「定位未定」，本次需重新定位。'
      : '前序记录没有可复用的定位结论，将按常规流程执行。';
  const skipBox = h('label', { class: 'check', style: 'margin:0' },
    skipCb,
    h('span', {},
      h('b', {}, '复用本次定位结论与代码文件，跳过重新定位复现（推荐）'),
      h('div', { style: 'font-size:12px;color:var(--text-3);margin-top:2px' }, skipHint)));

  let modelBox = null;
  if (info.hasImplStep) {
    const defM = info.defaultImplModel || '';
    const opts = [['', `沿用默认${defM ? `（${defM}）` : ''}`]];
    for (const m of ['sonnet', 'opus']) {
      if (m !== defM) opts.push([m, m === 'opus' ? 'opus（更强推理，适合复杂口径调整）' : 'sonnet（默认均衡）']);
    }
    const sel = h('select', { onchange: () => { st.implModel = sel.value; } },
      opts.map(([val, label]) => h('option', { value: val }, label)));
    modelBox = h('label', { class: 'field' }, h('span', {}, '实现步骤模型（可选）'), sel);
  }

  const radioBox = h('div', { class: 'radio' });
  const renderRadio = () => {
    radioBox.innerHTML = '';
    for (const [v, t, d] of [
      [true, '无人值守', '自动通过拍板，按你下面给出的确认结论直接改完、审核并收尾。'],
      [false, '等我拍板', '遇到拍板、提问和失败时弹窗等你处理。'],
    ]) {
      radioBox.append(h('label', { class: st.auto === v ? 'on' : '', onclick: () => { st.auto = v; renderRadio(); } },
        h('input', { type: 'radio', name: 'followup-auto', checked: st.auto === v }), h('div', {}, h('b', {}, t), h('small', {}, d))));
    }
  };
  renderRadio();

  const postBox = makePostBox(info.post || run.post || { push: true, jira: true });
  const dirtyWarn = info.hasUncommittedChanges
    ? h('div', { class: 'dc-warn' },
      `⚠ 原记录在 ${(info.dirtyRepos || []).map((x) => x.name).join('、')} 还有未提交的代码改动。`,
      info.status === 'awaiting-approval'
        ? '请先关闭弹窗点击「继续执行」，或先点「建分支 / 提交」做本地提交检查点后再发起新的增量修改，避免前序改动被跳过。'
        : '请先关闭弹窗点击「建分支 / 提交」完成本地提交，再发起增量修改，避免前序改动被当作旧脏文件跳过。')
    : null;

  const okBtn = h('button', {
    class: 'btn primary',
    disabled: !!info.hasUncommittedChanges,
    onclick: guard(async () => {
      const note = noteArea.value.trim();
      if (!note) { toast('请先填写你的确认结论或修改要求', true); noteArea.focus(); return; }
      okBtn.disabled = true; okBtn.textContent = '启动中…';
      try {
        let job = null;
        let delivered = false;
        if (isFlaggedRerun) {
          const res = await call('run:decideFlagged', {
            cwd, runId: run.id, key: item.key, action: 'rerun', note,
            skipLocate: st.skipLocate, implModel: st.implModel, autoApprove: st.auto, post: postBox.get(),
          });
          delivered = res.action === 'deliver';
          job = res.rerun?.job || null;
        } else {
          const res = await call('run:followUp', {
            cwd, runId: run.id, key: item?.key || '', note,
            skipLocate: st.skipLocate, implModel: st.implModel, autoApprove: st.auto, post: postBox.get(),
          });
          job = res.job || null;
        }
        m.close();
        await loadHistory();
        if (job) {
          onJob(job);
          go('run');
          selectJob(job.id);
        }
        toast(delivered
          ? `${item.key} 的意见只涉及合并、推送、回写，已直接执行，结果见「提交与 Jira 回写」`
          : `${item?.key ? `${item.key} ` : ''}已发起增量修改${st.skipLocate ? '（跳过重复定位）' : ''}`);
      } catch (e) {
        okBtn.disabled = false; okBtn.textContent = '带意见开始修改';
        throw e;
      }
    }),
  }, '带意见开始修改');

  const ctxBox = renderDecisionContextBox(info.decisionContext, info.item, { showQuestion: true });
  const m = openModal({
    title: isFlaggedRerun ? `带意见继续修改 · ${item.key}` : `带意见增量修改 · ${run.id}`,
    wide: true,
    body: [
      dirtyWarn,
      ctxBox,
      h('p', { class: 'hint' }, '将承接前序记录的定位结论、相关代码文件与前置提交，按你的意见直接增量修改、审核并收尾（不回退已认可改动）。'),
      h('label', { class: 'field' }, h('span', {}, '你的拍板结论 / 修改要求（必填）'), noteArea),
      skipBox,
      modelBox,
      h('div', { class: 'section-t' }, '拍板方式'), radioBox,
      h('div', { class: 'section-t' }, '完成后'), postBox.box,
    ].filter(Boolean),
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), okBtn],
  });
}
/** 弹窗：对单次运行记录里的待确认 Jira 单做人工拍板选择 */
async function openFlaggedDecisionModal(run, item, action) {
  const cwd = S.cwd;
  const noteArea = h('textarea', {
    rows: 4,
    placeholder: action === 'accept'
      ? '可选：写下你的确认结论，将一并写入 Jira 备注（例如：经确认，合同视图与房间卡片在租面积保持现状不改）'
      : action === 'rerun'
        ? '必填：明确写出你的拍板选择，例如：\n1. 合同视图也要纳入楼层出租率封顶\n2. 房间卡片在租面积显示保持不封顶'
        : '可选：备注处理方式（例如：已在 Jira 手动回写并流转）',
  });
  const qBox = item.why ? h('div', { style: 'padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2);font-size:13px;white-space:pre-wrap' },
    h('b', {}, '待确认事项：'), item.why) : null;

  if (action === 'accept') {
    const commits = (run.postResult?.commit || []).filter((c) => c && !c.error && (c.commit || c.files?.length));
    const pushedAll = commits.length > 0 && commits.every((c) => c.pushed);
    const commitHint = commits.length
      ? h('div', { class: 'hint' },
        `已提交改动：${commits.map((c) => `${c.repo} ${c.branch || ''} ${c.commit ? c.commit.slice(0, 8) : ''}${c.pushed ? '（已推送）' : '（仅本地提交）'}`).join('；')}。`,
        pushedAll ? '确认后将自动起草原因分析、影响的服务与备注回写到 Jira，并流转至推送后状态。' : '代码尚未全部推送，确认后将回写内容并停留在「已解决」状态。')
      : h('div', { class: 'hint', style: 'color:var(--err)' }, '本次运行尚未检测到已提交的代码改动，请先关闭此弹窗并点击「建分支 / 提交」后再补写 Jira。');
    const okBtn = h('button', {
      class: 'btn primary',
      disabled: !commits.length,
      onclick: guard(async () => {
        okBtn.disabled = true; okBtn.textContent = '正在起草并回写 Jira…';
        try {
          const res = await call('run:decideFlagged', { cwd, runId: run.id, key: item.key, action: 'accept', note: noteArea.value.trim() });
          m.close();
          toast(`${item.key} 已补写 Jira（当前状态：${res.jira?.status || '-'}）`);
          await loadHistory();
          await openRun(run.id);
        } catch (e) {
          okBtn.disabled = false; okBtn.textContent = '确认并回写 Jira';
          throw e;
        }
      }),
    }, '确认并回写 Jira');
    const m = openModal({
      title: `认可当前改动并补写 Jira · ${item.key}`,
      wide: true,
      body: [qBox, commitHint, h('label', { class: 'field' }, h('span', {}, '确认结论（可选，写入 Jira 备注）'), noteArea)],
      footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), okBtn],
    });
    return;
  }

  if (action === 'rerun') {
    return openFollowUpModal(run, { item, mode: 'flaggedRerun' });
  }

  const okBtn = h('button', {
    class: 'btn primary',
    onclick: guard(async () => {
      okBtn.disabled = true; okBtn.textContent = '处理中…';
      try {
        await call('run:decideFlagged', { cwd, runId: run.id, key: item.key, action: 'dismiss', note: noteArea.value.trim() });
        m.close();
        toast(`${item.key} 已标记为人工处理完成`);
        await loadHistory();
        await openRun(run.id);
      } catch (e) {
        okBtn.disabled = false; okBtn.textContent = '确认标记已处理';
        throw e;
      }
    }),
  }, '确认标记已处理');
  const m = openModal({
    title: `标记已人工处理 · ${item.key}`,
    body: [
      qBox,
      h('p', { class: 'hint' }, '仅关闭这条记录的待确认标记，不会写入 Jira，也不会修改代码。'),
      h('label', { class: 'field' }, h('span', {}, '备注（可选）'), noteArea),
    ],
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), okBtn],
  });
}
/** 按需检查某条历史运行记录的剩余未处理 Jira 单子，并可一键进入批次预览补跑 */
async function openPendingJiraModal(run) {
  const cwd = S.cwd;
  toast('正在按证据优先级提取剩余单并复查 Jira 状态…');
  const info = await call('runs:pendingJira', cwd, run.id);
  const selected = new Set((info.remainingOpen || []).map((x) => x.key));
  const body = [];
  if (info.remainingOpen?.length) {
    body.push(h('div', { class: 'section-t' }, `明确剩余待处理（${info.remainingOpen.length} 单）`));
    body.push(h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, info.remainingOpen.map((it) => {
      const cb = h('input', { type: 'checkbox', checked: true, onchange: () => { if (cb.checked) selected.add(it.key); else selected.delete(it.key); runBtn.disabled = !selected.size; runBtn.textContent = `批量处理剩余 ${selected.size} 单`; } });
      return h('label', { class: 'check', style: 'margin:0' }, cb, h('b', {}, it.key), ' ', it.summary || '', h('span', { class: 'chip' }, it.status || '待处理'), h('small', { style: 'color:var(--text-3)' }, `（${it.reason}）`));
    })));
  } else {
    body.push(h('div', { class: 'empty', style: 'padding:12px' }, '没有明确剩余的开放 Jira 单子。'));
  }
  if (info.alreadyClosed?.length) {
    body.push(h('div', { class: 'section-t' }, `已关闭跳过（${info.alreadyClosed.length}）`),
      h('div', { style: 'font-size:12.5px;color:var(--text-3)' }, info.alreadyClosed.map((x) => `${x.key}(${x.status})`).join('、')));
  }
  if (info.pendingPost?.length) {
    body.push(h('div', { class: 'section-t' }, `已提交但回写未完成/待核对（${info.pendingPost.length}）`),
      h('div', { style: 'font-size:12.5px;color:var(--warn)' }, info.pendingPost.map((x) => `${x.key}: ${x.error}`).join('；')));
  }
  if (info.unfixed?.length) {
    body.push(h('div', { class: 'section-t' }, `明确未修复（${info.unfixed.length}）`),
      h('div', { style: 'font-size:12.5px;color:var(--text-3)' }, info.unfixed.map((x) => `${x.key}: ${x.why}`).join('；')));
  }
  if (info.lowConfidenceSuggestions?.length) {
    body.push(h('div', { class: 'section-t' }, `低置信度正文提及（需人工勾选确认，不自动入队）`),
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px' }, info.lowConfidenceSuggestions.map((it) => {
        const cb = h('input', { type: 'checkbox', onchange: () => { if (cb.checked) selected.add(it.key); else selected.delete(it.key); runBtn.disabled = !selected.size; runBtn.textContent = `批量处理剩余 ${selected.size} 单`; } });
        return h('label', { class: 'check', style: 'margin:0' }, cb, it.key);
      })));
  }
  const runBtn = h('button', { class: 'btn primary', disabled: !selected.size, onclick: guard(async () => {
    const keys = [...selected];
    const wfFile = run.workflowFile || run.workflow || 'quick';
    const post = { push: true, jira: !!(run.post?.jira), autoBranch: false };
    const plan = await call('batch:plan', { cwd, workflow: wfFile, task: run.task, allowKeysOverride: keys, inputs: { dirs: run.dirs || [] }, post });
    m.close();
    go('run');
    openBatchPreviewModal(plan, { cwd, workflow: wfFile, inputs: { files: [], links: [], dirs: run.dirs || [] }, post, dryRun: false, autoApprove: false });
  }) }, `批量处理剩余 ${selected.size} 单`);
  const m = openModal({
    title: `历史记录剩余 Jira 单核查 · ${run.id}`,
    wide: true,
    body,
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '关闭'), runBtn],
  });
}

/** 继续执行失败/停止的运行：选择失败步骤重跑还是采用已有输出，以及拍板方式 */
async function openResume(run) {
  const cwd = S.cwd;
  const info = await call('runs:resumeInfo', cwd, run.id);
  const st = { adopt: false, auto: !!info.autoApprove };
  const radios = (items, key) => {
    const box = h('div', { class: 'radio' });
    const render = () => {
      box.innerHTML = '';
      for (const [v, t, d] of items) box.append(h('label', { class: st[key] === v ? 'on' : '', onclick: () => { st[key] = v; render(); } }, h('input', { type: 'radio', name: key, checked: st[key] === v }), h('div', {}, h('b', {}, t), h('small', {}, d))));
    };
    render();
    return box;
  };
  const postBox = makePostBox({ ...info.post, branch: info.post?.branch || info.targetBranch || '' }, info.wfBranch);
  const stepName = info.loopResume
    ? `第 ${info.index + 1}/${info.total} 步"${info.step.title}"第 ${info.loopResume.iter} 轮${info.loopResume.stepTitle ? `的子步骤"${info.loopResume.stepTitle}"` : ''}`
    : `第 ${info.index + 1}/${info.total} 步"${info.step.title}"`;
  const adoptTitle = info.adopt?.stepTitle || info.step.title;
  const adoptBox = info.adopt ? [h('div', { class: 'section-t' }, '失败的这一步'), radios([
    [false, '重新执行这一步', `从${stepName}开始重新执行。`],
    [true, '采用它已有的输出，从下一步继续', `${info.adopt.tool} 留下了输出${info.adopt.timedOut ? '（被判超时，但可能已经做完）' : ''}，先看一眼再决定。`],
  ], 'adopt'), h('button', { class: 'link', onclick: () => viewFile(info.adopt.file, `${adoptTitle} 的输出`) }, '查看它已有的输出')] : [];
  const m = openModal({
    title: '继续执行', wide: true,
    body: [h('p', { class: 'hint' }, info.loopResume
      ? `从${stepName}继续，之前完成的轮次和步骤结果均保留（轮次累计不归零）。结果续写到这条记录里。`
      : `从${stepName}继续，之前完成的步骤及其结果保留；无子步骤记录的旧循环记录会从第 1 轮开始。结果续写到这条记录里。`),
      ...adoptBox,
      h('div', { class: 'section-t' }, '拍板方式'), radios([[true, '无人值守', '自动通过拍板，子 agent 的问题按它的推荐处理，失败直接终止。'], [false, '等我拍板', '遇到拍板、提问和失败时弹窗等你处理。']], 'auto'),
      h('div', { class: 'section-t' }, '完成后'), postBox.box],
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'),
      h('button', { class: 'btn primary', onclick: guard(async () => {
        const job = await call('run:resume', { cwd, runId: run.id, adopt: st.adopt, autoApprove: st.auto, post: postBox.get() });
        m.close();
        onJob(job); go('run'); selectJob(job.id);
        toast(job.status === 'queued' ? `已加入队列：${job.queuedReason}` : '已继续执行');
      }) }, '继续执行')],
  });
}
/** 记录页一键收尾：为有未提交改动的仓库批量创建/切换需求分支并可选提交推送 */
async function openManualPost(run) {
  const cwd = S.cwd;
  const info = await call('runs:postInfo', cwd, run.id);
  const st = { mode: 'local', selected: new Set(info.repos.map((r) => r.dir)) };
  const branchInp = h('input', { type: 'text', value: info.suggestedBranch || '', class: 'mono', placeholder: '例如：feature/WUYERE-15670-按月递增' });
  const modeBox = h('div', { class: 'radio' });
  const renderMode = () => {
    modeBox.innerHTML = '';
    for (const [k, t, d] of [
      ['local', '建分支并仅本地提交（推荐）', '对选中仓库创建/切换到目标需求分支并本地提交，不推送，方便你复核后再推。'],
      ['push', '建分支、提交并推送', '创建/切换到目标需求分支、本地提交后直接推送到远端。'],
      ['branch-only', '仅切到需求分支（不提交）', '只把选中仓库从当前分支安全切到目标需求分支，改动保留在工作区。'],
    ]) {
      modeBox.append(h('label', { class: st.mode === k ? 'on' : '', onclick: () => { st.mode = k; renderMode(); } },
        h('input', { type: 'radio', name: 'mp-mode', checked: st.mode === k }), h('div', {}, h('b', {}, t), h('small', {}, d))));
    }
  };
  renderMode();
  const repoBox = info.repos.length
    ? h('div', { style: 'display:flex;flex-direction:column;gap:8px;max-height:240px;overflow:auto;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2)' },
      info.repos.map((r) => {
        const cb = h('input', { type: 'checkbox', checked: true, onchange: () => { if (cb.checked) st.selected.add(r.dir); else st.selected.delete(r.dir); runBtn.disabled = !st.selected.size; } });
        return h('label', { class: 'check', style: 'margin:0;align-items:flex-start' }, cb,
          h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;align-items:center' },
            h('b', {}, r.name),
            h('span', { class: 'chip' + (r.isProtected ? ' err' : '') }, r.branch || '(分离HEAD)', r.isProtected ? ' · 保护分支' : ''),
            h('span', { class: 'chip ok' }, `${r.filesCount} 个改动文件`),
            r.skippedCount ? h('span', { class: 'chip' }, `跳过 ${r.skippedCount} 个旧改动`) : null));
      }))
    : h('div', { class: 'empty', style: 'padding:16px' }, '当前没有检测到未提交的代码改动（可能已经提交过，或没有关联 git 仓库）。');
  const runBtn = h('button', { class: 'btn primary', disabled: !info.repos.length, onclick: guard(async () => {
    runBtn.disabled = true; runBtn.textContent = '执行中…';
    try {
      const res = await call('run:post', { cwd, runId: run.id, branch: branchInp.value.trim(), mode: st.mode, dirs: [...st.selected] });
      m.close();
      toast(res.failed ? '部分仓库处理失败，请查看成果「提交与 Jira 回写」' : '建分支 / 提交收尾完成', res.failed);
      await openRun(run.id);
    } finally { runBtn.disabled = false; runBtn.textContent = '执行收尾'; }
  }) }, '执行收尾');
  const m = openModal({
    title: '建分支 / 提交收尾', wide: true,
    body: [
      info.legacyScan ? h('p', { class: 'hint', style: 'color:var(--warn)' }, '这条运行记录缺少运行前快照（旧记录或快照已清理），以下列出当前存在未提交改动的仓库，请确认勾选后再执行。') : null,
      h('label', { class: 'field' }, h('span', {}, '目标需求分支名'), branchInp, h('small', {}, '停在保护分支或按此处指定名统一创建/切换，同提交派生不丢工作区改动。')),
      h('div', { class: 'field' }, h('span', {}, '操作方式'), modeBox),
      h('div', { class: 'field' }, h('span', {}, `涉及仓库（${info.repos.length}）`), repoBox),
    ],
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, '取消'), runBtn],
  });
}
$('#history-refresh').addEventListener('click', guard(loadHistory));

// ───────── 引擎请求：拍板 / 回答 / 确认 / 选择 / 前台子 agent ─────────
const Q = { queue: [], cur: null };
A.on('ui:request', (req) => { Q.queue.push(req); pump(); });
A.on('ui:cancel', ({ id }) => {
  Q.queue = Q.queue.filter((r) => r.id !== id);
  if (Q.cur?.id === id) { Q.cur.modal.close(); Q.cur = null; pump(); }
});
function respond(id, value) {
  call('ui:respond', id, value).catch((e) => toast(e.message, true));
  if (Q.cur?.id === id) { VIEWS.get(Q.cur.jobId)?.markWaiting(Q.cur.stepId, false); Q.cur.modal.close(); Q.cur = null; }
  setTimeout(pump, 50);
}
// 你自己打开的弹窗（编辑器、查看文件等）开着时，不打断你：只显示提示条
const userModalOpen = () => !!document.querySelector('#modal-root .backdrop:not([data-req])');
function renderReqBanner() {
  let bar = $('#req-banner');
  const n = Q.queue.length + (Q.cur ? 1 : 0);
  if (!n || Q.cur) { bar?.remove(); return; }
  if (!bar) {
    bar = h('div', { id: 'req-banner', class: 'req-banner', onclick: () => { Q.force = true; pump(); } });
    document.body.append(bar);
  }
  bar.textContent = `✋ ${n} 个任务在等你拍板 · 点这里处理`;
}
window.pumpRequests = () => pump();
function pump() {
  renderReqBanner();
  if (Q.cur || !Q.queue.length) return;
  if (userModalOpen() && !Q.force) return;
  Q.force = false;
  const req = Q.queue.shift();
  const fn = { approve: showApprove, answer: showAnswer, confirm: showConfirm, choose: showChoose, pickFile: showPickFile, interactive: showInteractive }[req.kind];
  if (!fn) return respond(req.id, null);
  const { jobId, stepId, project, task } = req.payload;
  VIEWS.get(jobId)?.markWaiting(stepId, true);
  // 不强制跳转页面；在任务页时自动切到这个任务
  if (S.page === 'run' && jobId && SEL !== jobId && VIEWS.has(jobId)) selectJob(jobId);
  openModal.asRequest = true;
  let modal;
  try { modal = fn(req.id, req.payload); } finally { openModal.asRequest = false; }
  renderReqBanner();
  // 标明是哪个任务在问
  if (project) modal.el.querySelector('.modal-h').after(h('div', { class: 'req-ctx', style: 'padding:0 20px;display:flex;gap:10px' },
    h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, `任务：${project} · ${task || ''}`),
    S.page !== 'run' ? h('button', { class: 'link', onclick: () => { go('run'); if (VIEWS.has(jobId)) selectJob(jobId); } }, '查看这个任务') : null));
  Q.cur = { id: req.id, jobId, stepId, modal };
}
const youIcon = (t = '?') => h('span', { class: 'chip you', style: 'font-weight:700' }, t);

function showApprove(id, p) {
  let mode = 'view', edited = false;
  const editable = p.editable !== false;
  // 旧请求（刷新后补发）没有 redo 字段时按"退回被审步骤"处理
  const redo = p.redo || [{ to: p.review, label: '重做' }];
  const viewBox = h('div', { class: 'md-box' }, md(p.content || '(无内容)'));
  const ta = h('textarea', { class: 'editor', hidden: true, spellcheck: 'false' });
  ta.value = p.content || '';
  ta.addEventListener('input', () => { edited = ta.value !== p.content; approveBtn.textContent = edited ? '保存修改并通过' : '通过'; });
  const seg = editable ? h('div', { class: 'seg' },
    h('button', { class: 'on', onclick: (e) => setMode('view', e) }, '预览'),
    h('button', { onclick: (e) => setMode('edit', e) }, '编辑')) : null;
  function setMode(m, e) {
    mode = m; seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.target));
    if (m === 'view') { viewBox.innerHTML = ''; viewBox.append(md(ta.value)); }
    viewBox.hidden = m !== 'view'; ta.hidden = m !== 'edit';
  }
  const fb = h('textarea', { rows: 3, placeholder: '写下你的修改意见，AI 会带着意见重做' });
  // 多个退回点：写完意见后选退回到哪里
  const sendBtns = redo.map((r) => h('button', { class: 'btn', onclick: () => {
    if (!fb.value.trim()) { fb.focus(); return; }
    respond(id, { decision: 'r', to: r.to, feedback: fb.value.trim() });
  } }, redo.length > 1 ? `发送意见：${r.label}` : '发送意见并重做'));
  const fbBox = h('div', { class: 'field', hidden: true }, h('span', {}, '修改意见'), fb, redo.length > 1 ? h('div', { class: 'row', style: 'gap:8px;margin-top:8px' }, ...sendBtns) : null);
  const redoBtn = redo.length ? h('button', { class: 'btn', onclick: () => {
    if (fbBox.hidden) { fbBox.hidden = false; fb.focus(); if (redo.length > 1) redoBtn.hidden = true; else redoBtn.textContent = '发送意见并重做'; return; }
    sendBtns[0].click();
  } }, '提意见重做') : null;
  const brInp = p.branch ? h('input', { type: 'text', value: p.branch, class: 'mono grow', placeholder: '留空按默认生成' }) : null;
  const brBox = brInp ? h('div', { class: 'row', style: 'gap:8px;align-items:center;padding:8px 12px;background:var(--panel-2);border:1px solid var(--line);border-radius:8px' },
    h('span', { style: 'font-size:12.5px;color:var(--text-2);font-weight:600;white-space:nowrap' }, '🌿 需求分支'),
    brInp,
    h('small', { style: 'color:var(--text-3);white-space:nowrap' }, '通过后自动创建/切换')) : null;
  const approveBtn = h('button', { class: 'btn you', onclick: () => respond(id, { ...(edited ? { decision: 'e', content: ta.value } : { decision: 'y' }), ...(brInp ? { branch: brInp.value.trim() } : {}) }) }, '通过');
  return openModal({
    title: `拍板：${p.title}`, icon: youIcon('✋'), wide: true, closable: false,
    body: [h('div', { class: 'row between' }, h('p', { class: 'hint' }, editable ? '可以直接通过、在"编辑"里改完再通过，或者提意见让 AI 重做。' : '可以直接通过，或者提意见并选择退回到哪一步重做。'), seg), viewBox, ta, brBox, fbBox],
    footer: [h('div', { class: 'left' }, h('button', { class: 'btn danger', onclick: async () => { const ok = await dialog({ title: '终止整个工作流？', buttons: [{ label: '取消', value: false }, { label: '终止', value: true, cls: 'primary' }] }); if (ok) respond(id, { decision: 'n' }); } }, '终止')), redoBtn, approveBtn],
  });
}
function showAnswer(id, p) {
  const ta = h('textarea', { rows: 4, placeholder: '直接写你的决定，可以一次回答多条，例如：1. 选 A  2. 不需要分页' });
  const send = () => { if (ta.value.trim()) respond(id, ta.value.trim()); else ta.focus(); };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); });
  return openModal({
    title: `${p.tool} 需要你拍板`, icon: youIcon('?'), closable: false,
    body: [h('p', { class: 'hint' }, `步骤：${p.stepId}。它拿不准下面的问题，你回答后它会带着答案继续。`), h('div', { class: 'questions' }, md(p.questions)), ta],
    footer: [h('button', { class: 'btn', onclick: () => respond(id, 'auto') }, '按它的推荐决定'), h('button', { class: 'btn you', onclick: send }, '回答（Ctrl+Enter）')],
  });
}
function showConfirm(id, p) {
  return openModal({ title: '需要你确认', icon: youIcon(), closable: false, body: h('p', { style: 'margin:0;font-size:15px' }, p.question),
    footer: [h('button', { class: 'btn', onclick: () => respond(id, false) }, '否'), h('button', { class: 'btn you', onclick: () => respond(id, true) }, '是')] });
}
function showChoose(id, p) {
  return openModal({ title: '需要你选择', icon: youIcon(), closable: false, body: h('p', { style: 'margin:0;font-size:15px;line-height:1.6;word-break:break-all' }, p.question),
    footer: [p.path ? h('div', { class: 'left' }, h('button', { class: 'btn', onclick: () => call('os:openPath', p.path) }, '打开文件夹')) : null,
      ...p.options.map((o, i) => h('button', { class: 'btn' + (i === 0 ? ' you' : ''), onclick: () => respond(id, o.key) }, o.label))] });
}
function showPickFile(id, p) {
  const inp = h('input', { type: 'text', placeholder: '文件路径（相对项目文件夹或绝对路径）' });
  return openModal({ title: p.title || '选择文件', closable: false, body: inp,
    footer: [h('button', { class: 'btn', onclick: () => respond(id, null) }, '取消'), h('button', { class: 'btn primary', onclick: () => respond(id, inp.value.trim()) }, '确定')] });
}
function showInteractive(id, p) {
  return openModal({
    title: `正在和 ${p.name} 对话`, icon: h('div', { class: 'spinner' }), closable: false,
    body: [
      h('p', { class: 'hint', style: 'font-size:14px;color:var(--text)' }, `已经在一个新的终端窗口里打开了 ${p.name}，和你平时直接使用完全一样：skill、斜杠命令、提问都可以用。`),
      h('ol', { style: 'margin:0;padding-left:20px;line-height:1.9;color:var(--text-2)' },
        h('li', {}, '切换到那个终端窗口，回答它的问题、做决定'),
        h('li', {}, '完成后让它把结果写入文件，然后输入 /exit 关闭窗口'),
        h('li', {}, '窗口关闭后 orcha 会自动继续；如果窗口没有自动关闭，点下面的"我已完成"')),
    ],
    footer: [h('div', { class: 'left' }, p.promptFile ? h('button', { class: 'btn', onclick: () => viewFile(p.promptFile, '首条任务说明') }, '查看任务说明') : null),
      h('button', { class: 'btn you', onclick: () => respond(id, true) }, '我已完成，继续')],
  });
}

// ───────── 启动 ─────────
(async function init() {
  try {
    renderProject();
    S.info = await call('app:info');
    S.tools = await call('tools:list');
    if (!S.tools.tools.some((t) => t.detected)) {
      toast('第一次使用：正在检测本机的 AI 工具…');
      S.tools = await call('tools:detect');
    }
    if (!S.cwd && S.info.recent?.[0]) S.cwd = S.info.recent[0];
    if (S.cwd) { try { await call('project:use', S.cwd); lsSet('cwd', S.cwd); renderProject(); } catch { S.cwd = ''; renderProject(); } }
    go('run');
    if (!S.cwd && !JOBS.size) setTimeout(() => $('#project-box').click(), 300);
    for (const j of await call('jobs:list')) onJob(j);
  } catch (e) { toast(e.message, true); }
})();
