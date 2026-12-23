// Jira 零 JQL 批量自动拆单与隔离执行全量行为验证（零第三方依赖，模拟 Jira + 本地 bare Git + 假 CLI）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-batch-'));
process.env.ORCHA_HOME = path.join(root, 'home');
fs.mkdirSync(process.env.ORCHA_HOME, { recursive: true });

const SRC = new URL('../src/', import.meta.url).href;
const G = await import(SRC + 'git.js');
const J = await import(SRC + 'jira.js');
const B = await import(SRC + 'batch.js');
const BS = await import(SRC + 'batch-state.js');
const RL = await import(SRC + 'repo-lock.js');
const PR = await import(SRC + 'postrun.js');
const ST = await import(SRC + 'stats.js');
const CFG = await import(SRC + 'config.js');
const RN = await import(SRC + 'runner.js');
const { JobManager } = await import(SRC + 'jobs.js');

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
let fails = 0;
let passes = 0;
const check = (name, ok, extra = '') => {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`);
};

// ── 模拟 Jira REST Server ──
const mockState = {
  issues: {},
  versions: {
    WUYE: [
      { id: '20261', name: 'V20261215（宿舍收费）', archived: false, released: false },
      { id: '20262', name: 'V20261220（物业费）', archived: false, released: false },
    ],
  },
  reqLog: [],
  authFail: false,
  serverMaxPageSize: 50,
  injectShortPage: false,
  injectDuplicatePage: false,
  injectTotalDrift: false,
  searchTransient503Once: false,
  commentUncertainOnce: false,
  netFail: false, // 模拟网络故障：收到请求直接断开连接
};

const flow = {
  '新建': [{ id: '11', name: '解决', to: { name: '已解决' } }],
  '处理中': [{ id: '11', name: '解决', to: { name: '已解决' } }],
  '已解决': [{ id: '21', name: '提测', to: { name: '开发联测' } }],
  '开发联测': [],
};

function makeIssue(key, extra = {}) {
  return {
    key,
    summary: `${key} 默认缺陷`,
    status: '处理中',
    statusId: '3',
    issueType: 'Bug',
    issueTypeId: '10004',
    priority: 'High',
    parent: null,
    issuelinks: [],
    components: [],
    fixVersions: [{ id: '20261', name: 'V20261215（宿舍收费）' }],
    assignee: 'u',
    description: `${key} 详细描述`,
    cause: '',
    service: '',
    comments: [],
    ...extra,
  };
}

function toJiraIssueJson(it) {
  return {
    key: it.key,
    fields: {
      summary: it.summary,
      status: { id: it.statusId, name: it.status },
      issuetype: { id: it.issueTypeId, name: it.issueType },
      priority: { name: it.priority },
      parent: it.parent ? { key: it.parent.key, fields: { summary: it.parent.summary || '' } } : null,
      issuelinks: (it.issuelinks || []).map((lk) => (lk.inwardIssue || lk.outwardIssue ? lk : {
        type: { name: lk.type || 'Blocks', inward: lk.inward || '', outward: lk.outward || '' },
        ...(lk.inwardKey ? { inwardIssue: { key: lk.inwardKey, fields: { status: { name: lk.inwardStatus || '处理中' }, summary: lk.inwardSummary || '' } } } : {}),
        ...(lk.outwardKey ? { outwardIssue: { key: lk.outwardKey, fields: { status: { name: lk.outwardStatus || '处理中' }, summary: lk.outwardSummary || '' } } } : {}),
      })),
      components: (it.components || []).map((name) => ({ name })),
      fixVersions: it.fixVersions || [],
      assignee: { name: it.assignee },
      description: it.description,
      environment: '',
      comment: { comments: (it.comments || []).map((body) => ({ body })) },
      attachment: it.attachments || [],
      cf_cause: it.cause,
      cf_service: it.service,
    },
  };
}

let searchCallIdx = 0;
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    mockState.reqLog.push(`${req.method} ${req.url.split('?')[0]}`);
    if (mockState.netFail) { req.socket.destroy(); return; }
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (mockState.authFail) return send(401, { err: 'unauthorized' });

    const vm = req.url.match(/^\/rest\/api\/2\/project\/([^/?]+)\/versions/);
    if (vm && req.method === 'GET') {
      return send(200, mockState.versions[decodeURIComponent(vm[1])] || []);
    }

    if (req.url.startsWith('/rest/api/2/status') && req.method === 'GET') {
      return send(200, [
        { id: '1', name: '待办' }, { id: '3', name: '处理中' }, { id: '11108', name: '处理中' },
        { id: '10106', name: '测试中' }, { id: '12200', name: '测试完成' }, { id: '5', name: '已解决' },
      ]);
    }

    if (req.url.startsWith('/rest/api/2/search')) {
      if (mockState.searchTransient503Once) {
        mockState.searchTransient503Once = false;
        return send(503, { err: 'busy' });
      }
      searchCallIdx++;
      let jql = '', startAt = 0, maxResults = 50;
      if (req.method === 'POST') {
        const p = JSON.parse(body || '{}');
        jql = p.jql || '';
        startAt = Number(p.startAt || 0);
        maxResults = Number(p.maxResults || 50);
      } else {
        const u = new URL(req.url, 'http://127.0.0.1');
        jql = u.searchParams.get('jql') || '';
        startAt = Number(u.searchParams.get('startAt') || 0);
        maxResults = Number(u.searchParams.get('maxResults') || 50);
      }
      const effMax = Math.min(maxResults, mockState.serverMaxPageSize);
      let list = Object.values(mockState.issues).sort((a, b) => a.key.localeCompare(b.key));
      const km = jql.match(/key in \(([^)]+)\)/i);
      if (km) {
        const want = new Set(km[1].split(',').map((s) => s.trim().toUpperCase()));
        list = list.filter((it) => want.has(it.key));
      } else {
        if (jql.includes('EMPTY_ZERO')) list = [];
        const fm = jql.match(/fixVersion\s*=\s*(\d+)/i);
        if (fm) list = list.filter((it) => (it.fixVersions || []).some((v) => String(v.id) === fm[1]));
        if (jql.includes('status not in')) list = list.filter((it) => !['已解决', '开发联测', '已关闭', '已取消'].includes(it.status));
        const sm = jql.match(/status in \(([^)]+)\)/i);
        if (sm) {
          const want = new Set(sm[1].split(',').map((s) => s.trim().replace(/^"|"$/g, '')));
          list = list.filter((it) => want.has(it.statusId) || want.has(it.status));
        }
      }
      let total = list.length;
      if (mockState.injectTotalDrift && startAt > 0) total += 2;
      let page = list.slice(startAt, startAt + effMax);
      if (mockState.injectShortPage && startAt > 0) page = [];
      if (mockState.injectDuplicatePage && startAt > 0) page = list.slice(0, effMax);
      return send(200, { startAt, maxResults: effMax, total, issues: page.map(toJiraIssueJson) });
    }

    const im = req.url.match(/^\/rest\/api\/2\/issue\/([^/?]+)(\/[a-z]+)?/);
    const is = im && mockState.issues[decodeURIComponent(im[1])];
    if (!is) return send(404, { err: 'not-found' });
    const sub = im[2];
    if (!sub && req.method === 'GET') return send(200, toJiraIssueJson(is));
    if (!sub && req.method === 'PUT') {
      const f = JSON.parse(body).fields;
      is.cause = f.cf_cause;
      is.service = f.cf_service;
      return send(204);
    }
    if (sub === '/editmeta') return send(200, { fields: { cf_cause: {}, cf_service: {} } });
    if (sub === '/comment' && req.method === 'POST') {
      is.comments.push(JSON.parse(body).body);
      if (mockState.commentUncertainOnce) {
        mockState.commentUncertainOnce = false;
        req.socket.destroy(); // 评论已写入服务端，但网络断开导致调用方拿到 uncertain
        return;
      }
      return send(201, {});
    }
    if (sub === '/transitions' && req.method === 'GET') return send(200, { transitions: flow[is.status] || [] });
    if (sub === '/transitions' && req.method === 'POST') {
      const tid = JSON.parse(body).transition.id;
      const tr = (flow[is.status] || []).find((x) => x.id === tid);
      if (tr) is.status = tr.to.name;
      return send(204);
    }
    return send(400, { err: 'bad' });
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${srv.address().port}`;

function setupRepo(name, branch = 'test/V20261215', parent = root) {
  const bare = path.join(root, `${name}.git`);
  const dir = path.join(parent, name);
  sh(root, 'init', '-q', '--bare', '-b', 'master', bare);
  sh(root, 'clone', '-q', bare, dir);
  sh(dir, 'config', 'user.name', 'tester');
  sh(dir, 'config', 'user.email', 'tester@local');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'shared.js'), 'export const shared = "init";\n');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-qm', 'init');
  sh(dir, 'push', '-q', 'origin', 'master');
  if (branch !== 'master') {
    sh(dir, 'checkout', '-qb', branch);
    sh(dir, 'push', '-q', '-u', 'origin', branch);
  }
  return { dir, bare };
}

const fakeCliPath = path.join(root, 'fake-batch-cli.mjs');
const fakeLogPath = path.join(root, 'fake-cli-calls.jsonl');
fs.writeFileSync(fakeCliPath, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (c) => (prompt += c));
process.stdin.on('end', () => {
  const rec = { cwd: process.cwd(), args, prompt };
  fs.appendFileSync(${JSON.stringify(fakeLogPath)}, JSON.stringify(rec) + '\\n');
  const keys = [...new Set((prompt.match(/WUYE-\\d+/g) || []))];
  const isDraft = prompt.includes('起草修复说明');
  const isReview = prompt.includes('VERDICT:');
  let out = '';
  const stepId = (prompt.match(/步骤:(\\w+)/) || [])[1];
  const groupKey = (prompt.match(/## 本组待处理 Jira 单子[\\s\\S]*?(WUYE-\\d+)/) || [])[1];
  const stepRepos = JSON.parse(process.env.STEP_REPOS || '{}')[groupKey] || [];
  if (!isDraft && stepId === 'locate') {
    out = '定位完成\\n[[REPOS]]\\n' + groupKey + ': ' + stepRepos.join('、') + '\\n[[/REPOS]]\\n[[FACTS]]\\n- ' + groupKey + ' 查明的事实\\n[[/FACTS]]';
  } else if (!isDraft && stepId === 'impl') {
    for (const r of stepRepos) fs.writeFileSync(path.join(process.env.CODE_DIR, r, groupKey + '.txt'), 'fixed');
    out = '[[JIRA]]\\n' + groupKey + ' 已修复\\n[[/JIRA]]';
  } else if (isDraft) {
    const k = keys[0] || 'WUYE-1';
    out = [
      '【问题原因】', k + ' 参数边界错误（回归）',
      '【解决方案】', '修复对应文件逻辑',
      '【影响范围】', '仅影响 ' + k + ' 对应模块',
      '【预防措施】', '补充单测校验',
      '【备注】', '已修复 ' + k,
    ].join('\\n');
  } else if (isReview) {
    out = '【P0/P1 阻断问题】\\n无\\n【建议】\\n无\\n【无法验证的风险】\\n无\\n' + (process.env.RELATED_BLOCK || '') + 'VERDICT: PASS';
  } else {
    const m = prompt.match(/## 本组待处理 Jira 单子[\\s\\S]*?(?=\\n## )/);
    const groupKeys = m ? [...new Set((m[0].match(/WUYE-\\d+/g) || []))] : keys.slice(0, 1);
    const k = groupKeys[0] || 'WUYE-1';
    if (process.env.FORCE_FAIL_KEY === k) {
      process.stderr.write('simulated group failure');
      process.exit(1);
    }
    if ((process.env.FAIL_AFTER_WRITE_KEYS || '').split(',').includes(k)) {
      fs.writeFileSync(path.join(process.cwd(), k + '.txt'), 'half ' + k);
      process.stderr.write('simulated failure after write');
      process.exit(1);
    }
    if (process.env.QUOTA_KEY === k) {
      const q = '429 · [1310][您已达到每周/每月使用上限，您的限额将在 2099-01-01 09:00:00 重置。]';
      console.log(JSON.stringify({ type: 'result', is_error: true, result: q }));
      process.exit(1);
    }
    // 独立分支冲突测试：当文件冲突标记开启时写同一行
    if (process.env.CONFLICT_MODE === '1') {
      fs.writeFileSync(path.join(process.cwd(), 'shared.js'), 'export const shared = "' + k + '";\\n');
    } else if (process.env.TOUCH_SHARED === '1') {
      const cur = fs.readFileSync(path.join(process.cwd(), 'shared.js'), 'utf8');
      fs.writeFileSync(path.join(process.cwd(), 'shared.js'), cur + '// fixed ' + k + '\\n');
    } else {
      fs.writeFileSync(path.join(process.cwd(), k + '.txt'), 'fixed ' + k + '\\n');
    }
    const flagKeys = (process.env.FLAG_KEYS || '').split(',');
    out = '已完成 ' + groupKeys.join(', ') + ' 的修复。\\n[[JIRA]]\\n' + groupKeys.map((x) => (flagKeys.includes(x) ? x + ' 需拍板：需产品确认计费口径' : x + ' 已修复')).join('\\n') + '\\n[[/JIRA]]';
  }
  const evs = [
    { type: 'system', subtype: 'init', session_id: 'sess-' + Math.random().toString(36).slice(2, 8), model: args.includes('--model') ? args[args.indexOf('--model') + 1] : 'claude-main' },
    { type: 'assistant', message: { id: 'msg-1', model: args.includes('--model') ? args[args.indexOf('--model') + 1] : 'claude-main', content: [{ type: 'text', text: out }], usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 500, output_tokens: 40 } } },
    { type: 'result', is_error: false, result: out, model_usage_since_last_result: { [args.includes('--model') ? args[args.indexOf('--model') + 1] : 'claude-main']: { inputTokens: 100, cacheCreationInputTokens: 20, cacheReadInputTokens: 500, outputTokens: 40, costUSD: 0.012 } } },
  ];
  for (const e of evs) console.log(JSON.stringify(e));
});
`);

function makeBaseConfig(extra = {}) {
  const cfg = {
    main: 'fakecl',
    lightModel: 'claude-light-mini',
    detected: {
      fakecl: { path: process.execPath, version: '1.0' },
      fakerev: { path: process.execPath, version: '1.0' },
    },
    custom: {
      fakecl: {
        name: 'Fake Claude',
        args: [fakeCliPath, '{{MODEL}}', '{{RESUME}}', '{{EDIT}}', '{{DIRS}}'],
        stream: 'claude-json',
        promptVia: 'stdin',
        modelArgs: ['--model', '{{MODEL}}'],
        resumeArgs: ['--resume', '{{SESSION}}'],
        editArgs: ['--edit'],
        dirArgs: ['--add-dir', '{{DIR}}'],
        noToolsArgs: ['--tools', ''],
      },
      fakerev: {
        name: 'Fake Reviewer',
        args: [fakeCliPath, '{{MODEL}}'],
        stream: 'claude-json',
        promptVia: 'stdin',
        modelArgs: ['--model', '{{MODEL}}'],
      },
    },
    integrations: {
      jira: {
        baseUrl, user: 'u', pass: 'p', projects: 'WUYE',
        causeField: 'cf_cause', serviceField: 'cf_service',
        resolvedStatus: '已解决', pushedStatus: '开发联测',
      },
    },
    commit: { protectedBranches: 'master,main' },
    ...extra,
  };
  CFG.saveConfig(cfg);
  return cfg;
}

const testWf = {
  name: 'batch-quick',
  roles: { dev: '@main', reviewer: 'fakerev' },
  steps: [
    { id: 'impl', title: '实现', type: 'agent', role: 'dev', mode: 'edit', reviewedBy: 'review', prompt: ['请实现：', '{{task}}'] },
    { id: 'review', title: '审核', type: 'agent', role: 'reviewer', ask: false, prompt: ['审核 diff={{diff}} 输出 VERDICT: PASS', '{{task}}'] },
  ],
};

// ════════════════════════════════════════════════════════════════
// 1. 发现完整性：9单、51单、超服务端单页限制、短页、重复页、总数漂移、缺失编号、401停止、503只读重试
// ════════════════════════════════════════════════════════════════
{
  const cfg = makeBaseConfig();
  const { conf } = J.getJiraConfig(cfg);
  conf.retryDelayMs = 10;

  // 1a. 9 单（超过旧版 5 单截断）
  mockState.issues = {};
  for (let i = 1; i <= 9; i++) mockState.issues[`WUYE-${73400 + i}`] = makeIssue(`WUYE-${73400 + i}`);
  mockState.searchTransient503Once = true; // 验证只读搜索遇到 503 自动重试成功
  const d9 = await B.discoverJiraKeys({ task: '处理我在修复版本 V20261215（宿舍收费）下的 Jira bug', cfg });
  check('1a 9单全量发现且503重试成功', d9.openIssues.length === 9 && d9.discovery.complete && d9.filters.fixVersionId === '20261', `n=${d9.openIssues.length} vid=${d9.filters.fixVersionId}`);
  check('1a 版本ID解析不擅自改写为标题关键字', !d9.jql.includes('text ~') && d9.jql.includes('fixVersion = 20261'), d9.jql);

  // 1b. 55 单且服务端单页限制 20（pageSize=50 但服务端仅返回 20/页）
  mockState.issues = {};
  for (let i = 1; i <= 55; i++) mockState.issues[`WUYE-${1000 + i}`] = makeIssue(`WUYE-${1000 + i}`);
  mockState.serverMaxPageSize = 20;
  const r55 = await J.searchOpenBugs(conf, { projects: ['WUYE'], fixVersionId: '20261', pageSize: 50 });
  check('1b 55单超过服务端20条单页限制全量获取', r55.openIssues.length === 55 && r55.discovery.pages === 3 && r55.discovery.complete, `n=${r55.openIssues.length} pages=${r55.discovery.pages}`);

  // 1c. 短页/空页异常 -> complete=false
  mockState.injectShortPage = true;
  const rShort = await J.searchOpenBugs(conf, { projects: ['WUYE'], fixVersionId: '20261', pageSize: 50 });
  mockState.injectShortPage = false;
  check('1c 空页未达总数标为不完整', rShort.discovery.complete === false && rShort.discovery.anomalies.length > 0, JSON.stringify(rShort.discovery.anomalies));

  // 1d. 重复页 -> complete=false
  mockState.injectDuplicatePage = true;
  const rDup = await J.searchOpenBugs(conf, { projects: ['WUYE'], fixVersionId: '20261', pageSize: 50 });
  mockState.injectDuplicatePage = false;
  check('1d 重复页标为不完整', rDup.discovery.complete === false, JSON.stringify(rDup.discovery.anomalies));

  // 1e. 总数漂移 -> complete=false
  mockState.injectTotalDrift = true;
  const rDrift = await J.searchOpenBugs(conf, { projects: ['WUYE'], fixVersionId: '20261', pageSize: 50 });
  mockState.injectTotalDrift = false;
  check('1e 总数漂移标为不完整', rDrift.discovery.complete === false, JSON.stringify(rDrift.discovery.anomalies));
  mockState.serverMaxPageSize = 50;

  // 1f. fetchIssuesMeta 缺失编号（不存在或无权限）
  mockState.issues = { 'WUYE-1': makeIssue('WUYE-1'), 'WUYE-2': makeIssue('WUYE-2', { status: '开发联测' }) };
  const fm = await J.fetchIssuesMeta(conf, ['WUYE-1', 'WUYE-2', 'WUYE-999']);
  check('1f fetchIssuesMeta 区分开放/已关闭/缺失', fm.openIssues.length === 1 && fm.skippedClosed.length === 1 && fm.missingKeys[0] === 'WUYE-999' && fm.discovery.complete === false);

  // 1f2. 附件清单：元信息带出附件，拆单提示词逐单列出；无附件不输出附件行
  mockState.issues = {
    'WUYE-1': makeIssue('WUYE-1', { attachments: [
      { id: 101, filename: '报错截图.png', mimeType: 'image/png', size: 204800 },
      { id: 102, filename: 'server.log', mimeType: 'text/plain', size: 3 * 1048576 },
    ] }),
    'WUYE-2': makeIssue('WUYE-2'),
  };
  const fa = await J.fetchIssuesMeta(conf, ['WUYE-1', 'WUYE-2']);
  const a1 = fa.openIssues.find((x) => x.key === 'WUYE-1');
  const a2 = fa.openIssues.find((x) => x.key === 'WUYE-2');
  check('1f2 元信息含附件清单', a1?.attachments?.length === 2 && a1.attachments[0].id === '101' && a1.attachments[0].filename === '报错截图.png' && a2?.attachments?.length === 0, JSON.stringify(a1?.attachments));
  const gt = B.buildGroupTask('通用要求', [a1, a2]);
  const gtLines = gt.split('\n');
  const i1 = gtLines.findIndex((l) => l.startsWith('- WUYE-1'));
  check('1f2 拆单提示词列出附件', gtLines[i1 + 1]?.includes('附件 2 个') && gtLines[i1 + 1].includes('报错截图.png（image/png，200KB）') && gtLines[i1 + 1].includes('server.log（text/plain，3.0MB）'), gtLines[i1 + 1]);
  const i2 = gtLines.findIndex((l) => l.startsWith('- WUYE-2'));
  check('1f2 无附件不输出附件行', !gtLines[i2 + 1]?.includes('附件'), gtLines[i2 + 1]);
  const many = Array.from({ length: 25 }, (_, k) => ({ filename: `f${k}.png`, mimeType: 'image/png', size: 10 }));
  check('1f2 附件过多时截断并注明剩余数', B.formatAttachmentLine(many).includes('另有 5 个未列出') && !B.formatAttachmentLine(many).includes('f20.png'));

  // 1g. 401 后立即停止后续请求，不降级重试
  mockState.reqLog.length = 0;
  mockState.authFail = true;
  let authErr = null;
  try { await J.fetchIssuesMeta(conf, ['WUYE-1', 'WUYE-2', 'WUYE-3'], { chunkSize: 1 }); } catch (e) { authErr = e; }
  mockState.authFail = false;
  check('1g 401 只发1次请求即停止', !!authErr?.auth && mockState.reqLog.length === 1, `reqs=${mockState.reqLog.length}`);
}

// ════════════════════════════════════════════════════════════════
// 2. 条件准确性：参考编号不入队、版本歧义、零结果不放宽、轻模型禁止自由 JQL
// ════════════════════════════════════════════════════════════════
{
  const cfg = makeBaseConfig();
  mockState.issues = {
    'WUYE-10': makeIssue('WUYE-10'),
    'WUYE-11': makeIssue('WUYE-11'),
    'WUYE-64912': makeIssue('WUYE-64912'),
  };
  const dRef = await B.discoverJiraKeys({ task: '修复 WUYE-10，参考 WUYE-64912，不要处理 WUYE-11', cfg });
  check('2a 参考/排除编号不入队且标记歧义', JSON.stringify(dRef.openIssues.map((x) => x.key)) === '["WUYE-10"]' && dRef.refOrExcludedKeys.length === 2 && dRef.ambiguous === true);

  // 2b. 版本歧义（多个候选）
  mockState.versions.WUYE.push({ id: '20263', name: 'V20261215（车场收费）', archived: false, released: false });
  const dAmbV = await B.discoverJiraKeys({ task: '处理我的修复版本 V20261215 的 bug', cfg });
  mockState.versions.WUYE.pop();
  check('2b 模糊版本返回候选并阻断无人值守', dAmbV.ambiguous === true && dAmbV.versionCandidates.length === 2 && dAmbV.requiresConfirmation === true);

  // 2c. 真正零结果：保留原条件，不自动放宽
  mockState.issues = { 'WUYE-88': makeIssue('WUYE-88', { fixVersions: [{ id: '20262', name: 'V20261220（物业费）' }] }) };
  const dZero = await B.discoverJiraKeys({ task: '处理我的修复版本 V20261215（宿舍收费）的 bug', cfg });
  check('2c 零结果保留原条件不放宽', dZero.zeroResult === true && dZero.openIssues.length === 0 && dZero.filters.fixVersionId === '20261');

  // 2d. 轻模型条件校验：拒绝模型直接生成 JQL
  const badModel = B.validateModelFilters({ jql: 'project = WUYE' }, { projects: ['WUYE'] });
  check('2d 拒绝模型直接生成 JQL', badModel.ok === false);
}

// ════════════════════════════════════════════════════════════════
// 3. 分组与依赖：同父单/同模块不强合、超4单强关联不机械切、方向/环路/外部依赖/调序/受控语义辅助
// ════════════════════════════════════════════════════════════════
{
  const issues = [
    makeIssue('WUYE-1', { parent: { key: 'WUYE-P1' }, components: ['收费'], issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-2' }] }),
    makeIssue('WUYE-2', { parent: { key: 'WUYE-P1' }, components: ['收费'], issuelinks: [{ type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-1' }, { type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-EXT', inwardStatus: '处理中' }] }),
    makeIssue('WUYE-3', { components: ['收费'] }),
    makeIssue('WUYE-4', { components: ['收费'] }),
    makeIssue('WUYE-5', { components: ['收费'] }),
    makeIssue('WUYE-6', { components: ['收费'] }),
    makeIssue('WUYE-7', { components: ['收费'] }),
  ];

  // 3a. 首版确定性：同 parent/同模块不强合，blocks 转有向依赖，外部依赖不自动扩入本批
  const gDet = await B.groupJiraIssues(issues.slice(0, 2), { mode: 'auto', semantic: false, projects: ['WUYE'] });
  const g1 = gDet.groups.find((g) => g.keys.includes('WUYE-1'));
  const g2 = gDet.groups.find((g) => g.keys.includes('WUYE-2'));
  check('3a 同父单/同模块首版不强制合组', gDet.groups.length === 2 && gDet.associations.length >= 2);
  check('3a blocks 依赖方向正确（WUYE-2 依赖 WUYE-1）', g2.dependsOn.includes(g1.id) && g1.dependsOn.length === 0);
  check('3a 外部前置单不扩入本批且记为阻断', g2.externalBlockers.some((b) => b.key === 'WUYE-EXT' && !b.satisfied) && !gDet.groups.flatMap((g) => g.keys).includes('WUYE-EXT'));

  // 3b. 强关联超 4 单保持完整不机械切分，且 mode=single 不能拆分强关联
  const strong5 = [{ keys: ['WUYE-3', 'WUYE-4', 'WUYE-5', 'WUYE-6', 'WUYE-7'], reason: '同一计费表迁移必须联合修复' }];
  const gStrong = await B.groupJiraIssues(issues.slice(2), { mode: 'single', targetGroupSize: 4, strongGroups: strong5 });
  check('3b 强关联5单超过4单保持完整且single不拆分', gStrong.groups.length === 1 && gStrong.groups[0].keys.length === 5 && gStrong.groups[0].oversized === true);

  // 3c. 环路检测
  const cyc = B.validateBatchPlan({
    groups: [
      { id: 'g1', keys: ['WUYE-1'], dependsOn: ['g2'] },
      { id: 'g2', keys: ['WUYE-2'], dependsOn: ['g1'] },
    ],
  }, ['WUYE-1', 'WUYE-2']);
  check('3c 依赖环路被拒绝', cyc.ok === false && cyc.errors.some((e) => e.includes('环路')));

  // 3d. 人工调序违反拓扑顺序被拒绝；移除前置组不自动视为满足
  const basePlan = { planId: 'p1', version: 1, selectedKeys: ['WUYE-1', 'WUYE-2'], groups: gDet.groups, strongGroups: [] };
  let reorderErr = '';
  try { B.applyPlanEdits(basePlan, { order: [g2.id, g1.id] }); } catch (e) { reorderErr = e.message; }
  check('3d 调序违反拓扑顺序被拒绝', reorderErr.includes('拓扑'));
  const removedPre = B.applyPlanEdits(basePlan, { selectedKeys: ['WUYE-2'] });
  check('3d 移除前置组后下游不视为满足', removedPre.groups[0].externalBlockers.some((b) => b.key === 'WUYE-1' && !b.satisfied));

  // 3e. 第二阶段受控语义辅助：仅同模块不合组；失败回退确定性计划不丢单不丢依赖
  const gSemReject = await B.groupJiraIssues(issues.slice(0, 2), {
    mode: 'auto', semantic: true, projects: ['WUYE'],
    semanticFn: async () => ({ groups: [{ id: 's1', keys: ['WUYE-1', 'WUYE-2'], evidence: '同模块', onlySameComponent: true, confirmed: true }] }),
  });
  check('3e 仅同模块语义建议被拒绝保持独立', gSemReject.groups.length === 2);
  const gSemFail = await B.groupJiraIssues(issues.slice(0, 2), {
    mode: 'auto', semantic: true, projects: ['WUYE'],
    semanticFn: async () => { throw new Error('model 503'); },
  });
  check('3e 语义调用失败安全回退不丢单不丢依赖', gSemFail.groups.length === 2 && gSemFail.dependencies.length === 1 && !!gSemFail.semanticFallback);
}

// ════════════════════════════════════════════════════════════════
// 4. 仓库互斥：不同 cwd 命中同一仓库、worktree 共享 commonDir、失效锁不凭超时抢占、阻断锁持久化
// ════════════════════════════════════════════════════════════════
{
  const { dir: repoA } = setupRepo('lockA', 'test/V20261215');
  const wtDir = path.join(root, 'lockA-wt');
  G.addWorktree(repoA, wtDir, 'feature/wt-test', G.head(repoA));
  const idMain = G.getRepoIdentity(repoA);
  const idWt = G.getRepoIdentity(wtDir);
  check('4a 同仓库 worktree 共享同一 commonDir 锁标识', idMain.id === idWt.id, `${idMain.id}`);

  const l1 = RL.acquireRepoLocks([idMain], { owner: 'job1', batchId: 'b1' });
  const l2 = RL.acquireRepoLocks([idWt], { owner: 'job2', batchId: 'b2' });
  check('4b 同仓库跨 worktree 互斥生效', l1.ok === true && l2.ok === false && l2.conflicts.length === 1);

  // 持久化待恢复阻断锁：释放内存后依然阻止其他任务接管
  RL.persistBlockedRecoveryLocks(l1.lockToken, { reason: '组失败待恢复', batchId: 'b1' });
  const l3 = RL.acquireRepoLocks([idMain], { owner: 'other-job' });
  check('4c 持久化阻断锁阻止其他任务接管', l3.ok === false && l3.conflicts[0]?.blocked === true);
  const badRec = RL.recoverRepoLock(idMain.id, { allowBlocked: true, expectedBatchId: 'other-batch' });
  check('4c 其他批次不能解锁当前批次的阻断锁', badRec.ok === false);
  const okRec = RL.recoverRepoLock(idMain.id, { allowBlocked: true, expectedBatchId: 'b1' });
  check('4c 原批次核对后可显式解锁恢复', okRec.ok === true && okRec.recovered === true);

  // 模拟已失效进程残留锁（dead pid）
  const staleLockFile = path.join(process.env.ORCHA_HOME, 'repo-locks', 'fake');
  const lStale = RL.acquireRepoLocks([idMain], { owner: 'old-proc', batchId: 'b-old' });
  // 写入一个不存在的 PID 模拟崩溃进程
  const info = RL.inspectRepoLock(idMain.id);
  lStale.release();
  const lockDir = path.join(process.env.ORCHA_HOME, 'repo-locks');
  fs.mkdirSync(lockDir, { recursive: true });
  const lTmp = RL.acquireRepoLocks([idMain], { owner: 'old-proc', batchId: 'b-old' });
  const files = fs.readdirSync(lockDir);
  const targetFile = files.map((f) => path.join(lockDir, f)).find((f) => JSON.parse(fs.readFileSync(f, 'utf8')).repoId === idMain.id);
  const meta = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
  lTmp.release();
  meta.pid = 999999; // 死进程
  meta.acquiredAt = new Date(Date.now() - 3600 * 1000).toISOString();
  fs.writeFileSync(targetFile, JSON.stringify(meta, null, 2));
  const l4 = RL.acquireRepoLocks([idMain], { owner: 'new-job' });
  check('4d 失效进程锁不自动静默抢占而是报 stale', l4.ok === false && l4.staleLocks.length === 1);
  const recStale = RL.recoverRepoLock(idMain.id);
  check('4d 显式核实后可恢复失效进程锁', recStale.ok === true && recStale.recovered === true);
  G.removeWorktree(repoA, wtDir, 'feature/wt-test');
}

// ════════════════════════════════════════════════════════════════
// 5. 同分支串行完整闭环：会话隔离、同文件回归提示、无测试命令跳过批次回归照常发布、测试失败阻断与豁免、幂等补发布、旧清单 post 兼容、统计去重
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir, bare } = setupRepo('batchSame', 'test/V20261215');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));

  mockState.issues = {
    'WUYE-101': makeIssue('WUYE-101', { summary: '宿舍收费计费精度', issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-102' }] }),
    'WUYE-102': makeIssue('WUYE-102', { summary: '宿舍收费账单展示', issuelinks: [{ type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-101' }] }),
  };

  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });

  // 5b. 拒绝客户端伪造的不存在 planId
  let fakePlanErr = '';
  try { await mgr.batches.startBatch({ cwd: dir, planId: 'plan-forged', workflow: wfFile, post: { push: true, jira: true }, autoApprove: true }); } catch (e) { fakePlanErr = e.message; }
  check('5b 拒绝非服务端保存的伪造计划', fakePlanErr.includes('服务端不存在计划'), fakePlanErr);

  // 5c. 正常执行两单（都修改 shared.js 验证组内同文件回归提示 & 组间独立会话 & 未配置测试命令时跳过批次回归照常发布）
  fs.writeFileSync(fakeLogPath, '');
  process.env.TOUCH_SHARED = '1';
  const planOk = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-101 和 WUYE-102', post: { push: true, jira: true } });
  const started = await mgr.batches.startBatch({ cwd: dir, planId: planOk.planId, planVersion: planOk.version, workflow: wfFile, post: { push: true, jira: true }, autoApprove: true });
  const st1 = await started._promise;
  delete process.env.TOUCH_SHARED;

  const cliCalls = fs.readFileSync(fakeLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const g1Impl = cliCalls.find((c) => c.prompt.includes('## 本组待处理 Jira 单子（g1') && !c.prompt.includes('VERDICT:'));
  const g2Impl = cliCalls.find((c) => c.prompt.includes('## 本组待处理 Jira 单子（g2') && !c.prompt.includes('VERDICT:'));
  const g2Rev = cliCalls.find((c) => c.prompt.includes('## 本组待处理 Jira 单子（g2') && c.prompt.includes('VERDICT:'));
  check('5c 组间全新会话（无 --resume）且 g2 初始实现不含 g1 输出', g1Impl && g2Impl && !g2Impl.args.includes('--resume') && !g2Impl.prompt.includes('已完成 WUYE-101'));
  check('5c 组2审核收到同文件交集定向回归检查线索', !!g2Rev && g2Rev.prompt.includes('组间同文件回归定向检查线索') && g2Rev.prompt.includes('shared.js'), JSON.stringify({ touched: st1.touchedFiles, revPromptTail: g2Rev?.prompt?.slice(-400) }));
  check('5c 未配置测试命令：跳过批次回归（integration.skipped）并在集成记录与发布说明标注「未做批次回归」',
    st1.groups.every((g) => g.status === 'committed') && st1.integration.status === 'passed' && st1.integration.skipped === true
    && /未做批次回归/.test(st1.integration.note || '') && st1.publish.notes.some((n) => n.includes('未做批次回归')),
    JSON.stringify({ integ: st1.integration.status, skipped: st1.integration.skipped, note: st1.integration.note, notes: st1.publish.notes }));
  check('5c 跳过回归后照常推送并回写流转 Jira',
    st1.status === 'complete' && st1.publish.status === 'complete'
    && sh(bare, 'rev-parse', 'test/V20261215') === sh(dir, 'rev-parse', 'HEAD')
    && mockState.issues['WUYE-101'].status === '开发联测' && mockState.issues['WUYE-102'].status === '开发联测',
    JSON.stringify({ status: st1.status, pub: st1.publish.status, s1: mockState.issues['WUYE-101'].status, s2: mockState.issues['WUYE-102'].status }));

  // 5d. 配置了失败的测试命令：门禁失败、不推送不回写；人工豁免必须有依据；
  //     豁免发布时模拟一次评论网络断开产生 uncertain，再续跑补发布幂等核对不重复发评论
  mockState.issues = {
    'WUYE-103': makeIssue('WUYE-103', { summary: '宿舍收费计费精度', issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-104' }] }),
    'WUYE-104': makeIssue('WUYE-104', { summary: '宿舍收费账单展示', issuelinks: [{ type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-103' }] }),
  };
  const planFail = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-103 和 WUYE-104', post: { push: true, jira: true } });
  const stGate = await (await mgr.batches.startBatch({
    cwd: dir, planId: planFail.planId, planVersion: planFail.version, workflow: wfFile, post: { push: true, jira: true }, autoApprove: true,
    integrationTestCmd: 'node -e "process.exit(3)"',
  }))._promise;
  check('5d 测试命令失败：门禁失败、不推送不回写 Jira',
    stGate.groups.every((g) => g.status === 'committed') && stGate.integration.status === 'failed' && !stGate.integration.skipped
    && stGate.status === 'failed' && stGate.publish.status === 'pending'
    && sh(bare, 'rev-parse', 'test/V20261215') !== sh(dir, 'rev-parse', 'HEAD') && mockState.issues['WUYE-103'].status === '处理中',
    JSON.stringify({ status: stGate.status, integ: stGate.integration.status, pub: stGate.publish.status }));

  let waiveNoReason = '';
  try { await mgr.batches.waiveIntegration(dir, stGate.batchId, { reason: '' }); } catch (e) { waiveNoReason = e.message; }
  check('5d 豁免缺少依据被拒绝', waiveNoReason.includes('依据'));

  // 旧清单兼容：post 为旧形状 { commit: true } 时发布按 push 处理
  const setLegacyPost = () => {
    const m = BS.loadBatchManifest(dir, stGate.batchId);
    m.post = { commit: true, jira: true };
    BS.saveBatchManifest(m);
  };
  setLegacyPost();
  let stPub1;
  mockState.commentUncertainOnce = true;
  try {
    stPub1 = await mgr.batches.waiveIntegration(dir, stGate.batchId, { reason: '已手工回归宿舍收费页面', unverifiedScope: '无自动单测', autoPublish: true });
  } finally {
    mockState.commentUncertainOnce = false;
  }
  check('5d 评论网络异常标为 uncertain 且不标全批完成', stPub1.publish.status === 'uncertain' && stPub1.status !== 'complete' && stPub1.publish.jira['WUYE-103']?.uncertain === true,
    JSON.stringify({ pub: stPub1.publish.status, status: stPub1.status, j: stPub1.publish.jira }));
  check('5g 旧清单 post {commit:true} 发布时按 push 处理（已推送）',
    sh(bare, 'rev-parse', 'test/V20261215') === sh(dir, 'rev-parse', 'HEAD') && stPub1.post.push === true && !('commit' in stPub1.post),
    JSON.stringify(stPub1.post));
  const commentsBeforeRetry = mockState.issues['WUYE-103'].comments.length;

  // 续跑：门禁已豁免、只剩发布未完成 → 走补发布；应通过 inspectIssueState 核对发现已写入且评论已存在，不重复发评论，仅补完剩余步骤
  setLegacyPost();
  const stPub2 = await mgr.batches.resumeBatch(dir, stGate.batchId);
  check('5d 续跑补发布幂等核对不重复发评论且最终全部完成',
    stPub2.status === 'complete' && stPub2.publish.status === 'complete'
    && mockState.issues['WUYE-103'].comments.length === commentsBeforeRetry
    && mockState.issues['WUYE-103'].status === '开发联测'
    && mockState.issues['WUYE-104'].status === '开发联测',
    `comments=${mockState.issues['WUYE-103'].comments.length}/${commentsBeforeRetry} s1=${mockState.issues['WUYE-103'].status} s2=${mockState.issues['WUYE-104'].status}`);
  check('5g 续跑时旧清单 post 规范化为 { push, jira }', JSON.stringify(BS.loadBatchManifest(dir, stGate.batchId).post) === '{"push":true,"jira":true}',
    JSON.stringify(BS.loadBatchManifest(dir, stGate.batchId).post));

  // 验证 _post 走了 lightModel 且禁用了工具，而主实现未降级
  const allCallsAfter = fs.readFileSync(fakeLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const draftCall = allCallsAfter.find((c) => c.prompt.includes('起草修复说明'));
  check('5e _post 走 lightModel 且启用禁工具参数，主 impl 未降级',
    draftCall?.args.includes('claude-light-mini') && draftCall?.args.includes('--tools')
    && !g1Impl.args.includes('claude-light-mini'),
    JSON.stringify(draftCall?.args));

  // 验证批次统计汇总（含 REST 0 Token + 组内 + _post + rawUsage 不重复加 cacheCreation）
  check('5f 批次统计完整归属且不重复加 cacheCreation',
    stPub2.usage.calls >= 6 && stPub2.usage.tokens.in === stPub2.usage.rawUsage.inputUncached + stPub2.usage.rawUsage.cacheCreation
    && stPub2.usage.tokens.total === stPub2.usage.tokens.in + stPub2.usage.tokens.cacheRead + stPub2.usage.tokens.out
    && stPub2.usage.byStage.some((s) => s.name === 'discover-rest')
    && stPub2.usage.byStage.some((s) => s.name === 'post-draft'),
    JSON.stringify(stPub2.usage.tokens));
}

// ════════════════════════════════════════════════════════════════
// 6. 失败阻断下游 + 中断清单重建 + .bak 损坏恢复
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir } = setupRepo('batchFail', 'test/V20261215');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));

  mockState.issues = {
    'WUYE-201': makeIssue('WUYE-201', { issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-202' }] }),
    'WUYE-202': makeIssue('WUYE-202', { issuelinks: [{ type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-201' }] }),
  };

  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  process.env.FORCE_FAIL_KEY = 'WUYE-201';
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-201 和 WUYE-202', post: { push: true, jira: false } });
  const started = await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post: { push: true, jira: false }, autoApprove: true });
  const stFail = await started._promise;
  delete process.env.FORCE_FAIL_KEY;

  check('6a 无人值守：失败的前置组搁置待拍板，下游随之进入待拍板清单（不放行、不暂停整批）',
    stFail.groups[0].status === 'deferred' && stFail.groups[1].status === 'blocked' && stFail.groups[1].waitingDecision === stFail.groups[0].id
    && stFail.paused === false && stFail.status === 'done-partial' && stFail.pendingDecisions.length === 2,
    JSON.stringify({ g0: stFail.groups[0], g1: stFail.groups[1], paused: stFail.paused, reason: stFail.pauseReason }));

  // 取消批次保留清单且清理阻断锁
  const stCancel = mgr.batches.cancelBatch(dir, stFail.batchId);
  check('6b 取消批次持久化 stopped 状态', stCancel.status === 'stopped');

  // 模拟进程崩溃：manifest 停在 running 且 pid 为死进程 -> 启动重建标为 paused 待核对
  const mFile = BS.batchFileOf(dir, stFail.batchId);
  const m = BS.loadBatchManifest(dir, stFail.batchId);
  m.status = 'running';
  m.pid = 999998;
  m.groups[0].status = 'running';
  BS.saveBatchManifest(m);
  const rebuilt = BS.reconcileInterruptedBatches(dir);
  const afterRec = BS.loadBatchManifest(dir, stFail.batchId);
  check('6c 失去进程的 running 组重建为 paused 待核对', rebuilt.length >= 1 && afterRec.status === 'paused' && afterRec.groups[0].status === 'paused');

  // 主 batch.json 损坏时从 .bak 恢复
  fs.writeFileSync(mFile, '{broken-json');
  const fromBak = BS.loadBatchManifest(dir, stFail.batchId);
  check('6d batch.json 损坏时自动从 .bak 恢复', !!fromBak && fromBak.batchId === stFail.batchId);

  // 失败的批次不能归档，取消后可以归档；已归档的批次恢复执行后重新显示
  BS.saveBatchManifest({ ...fromBak, status: 'failed' });
  let errFailed = '';
  try { mgr.batches.setArchived(dir, stFail.batchId, true); } catch (e) { errFailed = e.message; }
  mgr.batches.cancelBatch(dir, stFail.batchId);
  const arch = mgr.batches.setArchived(dir, stFail.batchId, true);
  const resumed = await mgr.batches.resumeBatch(dir, stFail.batchId, { recoverStale: true });
  const resumedArchived = resumed.archived;
  await resumed._promise;
  check('6e 失败批次取消后可归档；已归档批次恢复执行后清除归档标记',
    /不能归档/.test(errFailed) && !!arch.archived && !resumedArchived && !BS.loadBatchManifest(dir, stFail.batchId).archived, JSON.stringify({ errFailed, arch: arch.archived, resumedArchived }));
}

// ════════════════════════════════════════════════════════════════
// 7. 三态 [[JIRA]] + 历史剩余单提取（对照基准记录：识别 73497/73487/73480/73461，排除 64912）
// ════════════════════════════════════════════════════════════════
{
  const cfg = makeBaseConfig();
  const parsed = PR.collectJiraKeys({
    task: '本组 WUYE-1 WUYE-2 WUYE-3',
    ctx: {
      steps: {
        impl: {
          output: '[[JIRA]]\nWUYE-1 已修复\nWUYE-2 未修复：缺少测试数据\nWUYE-999 已修复\n[[/JIRA]]',
        },
      },
    },
  }, ['WUYE'], { whitelistKeys: ['WUYE-1', 'WUYE-2', 'WUYE-3'] });
  check('7a 白名单拦截越界编号且未报告编号不默认已修复',
    JSON.stringify(parsed.keys) === '["WUYE-1"]'
    && parsed.unfixed[0]?.key === 'WUYE-2'
    && JSON.stringify(parsed.unreported) === '["WUYE-3"]'
    && JSON.stringify(parsed.outOfScope) === '["WUYE-999"]');

  // 构造基准历史记录：9 单发现、5 单完成（1 单回写失败测试 pendingPost）、4 单明确留待下批、正文提及历史根因 WUYE-64912
  mockState.issues = {
    'WUYE-73497': makeIssue('WUYE-73497'),
    'WUYE-73487': makeIssue('WUYE-73487'),
    'WUYE-73480': makeIssue('WUYE-73480'),
    'WUYE-73461': makeIssue('WUYE-73461'),
    'WUYE-64912': makeIssue('WUYE-64912'),
  };
  const benchRunDir = path.join(root, 'bench', '.orcha', 'runs', '2026-12-10T15-54-23');
  fs.mkdirSync(benchRunDir, { recursive: true });
  fs.writeFileSync(path.join(benchRunDir, 'run.json'), JSON.stringify({
    id: '2026-12-10T15-54-23',
    task: '修复我在 V20261215（宿舍收费）下的 Jira bug',
    status: 'done',
    ctx: {
      steps: {
        impl: {
          output: [
            '本次处理了 5 单；根因分析显示其中一单源于历史单 WUYE-64912 引入的逻辑（参考 WUYE-64912）。',
            '[[JIRA]]',
            'WUYE-73532 已修复',
            'WUYE-73504 已修复',
            'WUYE-73526 已修复',
            'WUYE-73515 已修复',
            'WUYE-73355 已修复',
            'WUYE-73497 本批未处理：留待下批',
            'WUYE-73487 本批未处理：留待下批',
            'WUYE-73480 本批未处理：留待下批',
            'WUYE-73461 本批未处理：留待下批',
            '[[/JIRA]]',
          ].join('\n'),
        },
      },
    },
    postResult: {
      commit: [{ repo: 'backend', pushed: true }],
      jira: [
        { key: 'WUYE-73532', written: true, status: '开发联测' },
        { key: 'WUYE-73504', written: true, status: '开发联测' },
        { key: 'WUYE-73526', written: true, status: '开发联测' },
        { key: 'WUYE-73515', written: true, status: '开发联测' },
        { key: 'WUYE-73355', written: false, error: '回写超时' },
      ],
    },
  }, null, 2));

  const rem = await B.extractRemainingKeysFromRun(benchRunDir, cfg);
  const remKeys = rem.remainingOpen.map((x) => x.key).sort();
  check('7b 基准记录仅识别 73497/73487/73480/73461 为明确剩余候选并排除 64912',
    JSON.stringify(remKeys) === '["WUYE-73461","WUYE-73480","WUYE-73487","WUYE-73497"]'
    && !rem.lowConfidenceSuggestions.some((x) => x.key === 'WUYE-64912'),
    JSON.stringify({ remKeys, low: rem.lowConfidenceSuggestions }));
  check('7c 回写失败单进入 pendingPost 而非被误判完成', rem.pendingPost.some((p) => p.key === 'WUYE-73355'));
}

// ════════════════════════════════════════════════════════════════
// 8. 统计去重与未知费用非零冒充
// ════════════════════════════════════════════════════════════════
{
  const statsFile = path.join(process.env.ORCHA_HOME, 'stats.jsonl');
  const dupId = 'call-dedup-1';
  const rec1 = { at: new Date().toISOString(), callId: dupId, batchId: 'b-stat', groupId: 'g1', stage: 'impl', tool: 'codex', ok: true, ms: 1000, costUsd: null, costSource: 'unknown', tokensIn: 100, tokensCacheRead: 50, tokensOut: 20, tokensTotal: 170 };
  const rec2 = { ...rec1 }; // 重复写入同一 callId
  const recFail = { at: new Date().toISOString(), callId: 'call-fail-1', batchId: 'b-stat', groupId: 'g1', stage: 'impl', tool: 'codex', ok: false, partial: true, ms: 500, costUsd: null, costSource: 'unknown', tokensIn: 40, tokensCacheRead: 10, tokensOut: 5, tokensTotal: 55 };
  fs.appendFileSync(statsFile, JSON.stringify(rec1) + '\n' + JSON.stringify(rec2) + '\n' + JSON.stringify(recFail) + '\n');
  const bs = ST.computeBatchStats('b-stat');
  check('8a 同 callId 去重、失败计入、partial 标注、未知费用为 null 不冒充 0',
    bs.calls === 2 && bs.failed === 1 && bs.partialCount === 1 && bs.tokens.total === 225 && bs.cost === null && bs.costUnknownCount === 2 && ST.fmtCost(bs.cost, bs.costUnknownCount) === '未记录',
    JSON.stringify(bs));
}

// ════════════════════════════════════════════════════════════════
// 9. 第三阶段：独立分支 worktree + 依赖提交传播 + 临时集成 worktree 门禁（成功 & 冲突阻断）
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  mockState.commentUncertainOnce = false; // 不依赖前面用例是否消耗了一次性异常注入
  const { dir, bare } = setupRepo('batchIsoOk', 'test/V20261215');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));

  mockState.issues = {
    'WUYE-301': makeIssue('WUYE-301', { issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-302' }] }),
    'WUYE-302': makeIssue('WUYE-302', { issuelinks: [{ type: 'Blocks', inward: 'is blocked by', inwardKey: 'WUYE-301' }] }),
    'WUYE-303': makeIssue('WUYE-303'),
  };

  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  process.env.RELATED_BLOCK = '[[RELATED]]\n### 旧的导出越权\n- 级别：高危\n- 位置：old.js:1\n- 依据：diff 未改到\n- 方案：补鉴权\n[[/RELATED]]\n';
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-301 WUYE-302 WUYE-303', post: { push: true, jira: true }, branchMode: 'isolated' });
  const started = await mgr.batches.startBatch({
    cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile,
    post: { push: true, jira: true }, autoApprove: true, branchMode: 'isolated',
    integrationTestCmd: `node -e "const fs=require('fs'); if(!fs.existsSync('WUYE-301.txt')||!fs.existsSync('WUYE-302.txt')||!fs.existsSync('WUYE-303.txt')) process.exit(1);"`,
  });
  const stIso = await started._promise;
  delete process.env.RELATED_BLOCK;
  check('9a 独立分支按依赖传播并在临时集成 worktree 验证全部产物后合入并发布',
    stIso.status === 'complete' && stIso.integration.status === 'passed' && stIso.publish.status === 'complete'
    && fs.existsSync(path.join(dir, 'WUYE-301.txt')) && fs.existsSync(path.join(dir, 'WUYE-302.txt')) && fs.existsSync(path.join(dir, 'WUYE-303.txt'))
    && sh(bare, 'rev-parse', 'test/V20261215') === sh(dir, 'rev-parse', 'HEAD'),
    `status=${stIso.status} integ=${stIso.integration.status} pub=${stIso.publish.status} ev=${JSON.stringify(stIso.integration.evidence)}`);

  // 9a2. 关联问题不影响批次完成与 Jira 流转；组运行目录随 worktree 清理后仍能查看和拍板
  const related = stIso.relatedIssues;
  const relDir = path.join(dir, '.orcha', 'runs', related[0]?.runId || '-');
  let fixArgs = null;
  await PR.decideRelatedIssue(relDir, { id: related[0]?.id, action: 'fix', cfg: CFG.loadConfig(), onFix: (x) => { fixArgs = x; return { jobId: 'j' }; } });
  const stRel = mgr.batches.getBatchStatus(dir, stIso.batchId);
  check('9a2 关联问题：批次照常完成并流转，记录另存到项目目录，拍板后状态视图同步',
    related.length === stIso.groups.length && related.every((x) => x.level === 'high' && x.groupId) && mockState.issues['WUYE-303'].status === '开发联测'
    && fixArgs?.post.push === true && fixArgs.post.jira === false && !fixArgs.post.branch && stRel.relatedIssues[0].decided === 'fix' && stRel.status === 'complete',
    JSON.stringify({ related, post: fixArgs?.post, jira: mockState.issues['WUYE-303'].status }));

  const relRun = JSON.parse(fs.readFileSync(path.join(relDir, 'run.json'), 'utf8'));
  check('9a3 另存的记录不带已清理的临时分支，增量修改不会默认用它', !JSON.stringify(PR.inheritRunPost(relRun)).includes('orcha/batch-'), JSON.stringify(PR.inheritRunPost(relRun)));

  // 9b. 独立分支集成冲突：保留冲突证据与 worktree，阻止完成与发布
  const { dir: dirC, bare: bareC } = setupRepo('batchIsoConflict', 'test/V20261215');
  const wfFileC = path.join(dirC, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFileC), { recursive: true });
  fs.writeFileSync(wfFileC, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-401': makeIssue('WUYE-401'), 'WUYE-402': makeIssue('WUYE-402') };
  process.env.CONFLICT_MODE = '1';
  const planC = await mgr.batches.planBatch({ cwd: dirC, workflow: wfFileC, task: '修复 WUYE-401 WUYE-402', post: { push: true, jira: true }, branchMode: 'isolated' });
  const startC = await mgr.batches.startBatch({
    cwd: dirC, planId: planC.planId, planVersion: planC.version, workflow: wfFileC,
    post: { push: true, jira: true }, autoApprove: true, branchMode: 'isolated',
    integrationTestCmd: 'node -e "process.exit(0)"',
  });
  const stC = await startC._promise;
  delete process.env.CONFLICT_MODE;
  check('9b 独立分支集成冲突保留证据并阻止完成与发布',
    stC.integration.status === 'failed' && stC.integration.conflicts.length > 0
    && stC.status !== 'complete' && mockState.issues['WUYE-401'].status === '处理中'
    && sh(bareC, 'rev-parse', 'test/V20261215') === sh(dirC, 'rev-parse', 'HEAD'),
    JSON.stringify(stC.integration.conflicts));
}

// ── 10. 快照复制真实索引：结果树与 read-tree 全量哈希一致（首轮实跑问题 1-1）──
{
  const dir = path.join(root, 'snapIdx');
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(dir, 'mod.txt'), 'v1\n');
  fs.writeFileSync(path.join(dir, 'del.txt'), 'del\n');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a\n');
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  // 五类改动：已修改、已暂存、未跟踪、已删除、被忽略
  fs.writeFileSync(path.join(dir, 'mod.txt'), 'v2\n');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n');
  sh(dir, 'add', 'staged.txt');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'u\n');
  fs.rmSync(path.join(dir, 'del.txt'));
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'ig\n');
  const indexBefore = fs.readFileSync(path.join(dir, '.git', 'index'));
  // 旧算法：read-tree HEAD + add -A
  const tmp = path.join(root, 'snap-old-index');
  const envOld = { ...process.env, GIT_INDEX_FILE: tmp };
  execFileSync('git', ['read-tree', 'HEAD'], { cwd: dir, env: envOld });
  execFileSync('git', ['add', '-A'], { cwd: dir, env: envOld });
  const oldTree = execFileSync('git', ['write-tree'], { cwd: dir, env: envOld, encoding: 'utf8' }).trim();
  fs.rmSync(tmp, { force: true });
  const newTree = sh(dir, 'rev-parse', `${G.snapshot(dir, 't')}^{tree}`);
  const subTree = sh(dir, 'rev-parse', `${G.snapshot(path.join(dir, 'sub'), 't')}^{tree}`);
  const files = sh(dir, 'ls-tree', '-r', '--name-only', newTree).split('\n');
  check('10a 快照复制真实索引后结果树与旧算法一致（含修改/暂存/未跟踪/删除/忽略）',
    newTree === oldTree && subTree === oldTree
    && files.includes('untracked.txt') && files.includes('staged.txt') && !files.includes('del.txt') && !files.includes('ignored.txt'),
    `${newTree} vs ${oldTree}`);
  check('10b 快照不改动真实索引与暂存区',
    Buffer.compare(indexBefore, fs.readFileSync(path.join(dir, '.git', 'index'))) === 0
    && sh(dir, 'diff', '--cached', '--name-only') === 'staged.txt');
  // 尚无提交、也没有索引文件的新仓库退回原路径
  const fresh = path.join(root, 'snapFresh');
  fs.mkdirSync(fresh, { recursive: true });
  sh(fresh, 'init', '-q');
  fs.writeFileSync(path.join(fresh, 'x.txt'), 'x\n');
  let freshOk = false;
  try { freshOk = sh(fresh, 'ls-tree', '-r', '--name-only', G.snapshot(fresh, 't')) === 'x.txt'; } catch { freshOk = false; }
  check('10c 没有索引文件的新仓库仍能生成快照', freshOk && !fs.existsSync(path.join(fresh, '.git', 'index')));
  // assume-unchanged / skip-worktree 条目：复制的索引会让 add -A 忽略其改动，必须退回全量收集
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep-mod\n');
  sh(dir, 'update-index', '--assume-unchanged', 'keep.txt');
  const auTree = sh(dir, 'rev-parse', `${G.snapshot(dir, 't')}^{tree}`);
  const auContent = sh(dir, 'show', `${auTree}:keep.txt`);
  const auSubContent = sh(dir, 'show', `${G.snapshot(path.join(dir, 'sub'), 't')}:keep.txt`);
  sh(dir, 'update-index', '--no-assume-unchanged', 'keep.txt');
  check('10d 含 assume-unchanged 条目时快照仍收进工作区改动（含从子目录拍快照）', auContent === 'keep-mod' && auSubContent === 'keep-mod', `${auContent} / ${auSubContent}`);
}

// ── 11. 发现条件：显式状态与未配置类型 ID 时的本地类型过滤（首轮实跑问题 2）──
{
  const cfg = makeBaseConfig();
  const { conf } = J.getJiraConfig(cfg);
  const realTask = '我的jira bug 修复的版本 V20261215（宿舍收费），状态：代办\n测试租户tenantId：3\n分支：test/V20261215';
  const nl = B.parseNaturalFilters(realTask, conf);
  check('11a 「状态：代办」归一为待办且不吞后续行', JSON.stringify(nl.filters.statuses) === '["待办"]', JSON.stringify(nl.filters.statuses));
  const ps = (t) => JSON.stringify(B.parseStatusFilter(t));
  check('11b 多个状态、常见写法与无状态写法',
    ps('我的 bug，状态：待办、处理中') === '{"statuses":["待办","处理中"],"invalid":[]}'
    && ps('状态：待办 修复版本 V20261215（宿舍收费）的bug') === '{"statuses":["待办"],"invalid":[]}'
    && ps('我的bug状态为待办') === '{"statuses":["待办"],"invalid":[]}'
    && ps('我的 bug，状态：待办的bug') === '{"statuses":["待办"],"invalid":[]}'
    && ps('我的 bug，状态：待办、In Progress 2') === '{"statuses":["待办"],"invalid":["In Progress 2"]}'
    && ps('我的 bug，回写后流转的目标') === '{"statuses":[],"invalid":[]}'
    && ps('修复后单据状态为已解决') === '{"statuses":[],"invalid":[]}',
    [ps('状态：待办 修复版本 V20261215（宿舍收费）的bug'), ps('我的bug状态为待办'), ps('我的 bug，状态：待办、In Progress 2')].join(' | '));
  const jqlS = J.buildSafeJql({ projects: ['WUYE'], statusIds: ['1'] }, conf);
  check('11c 有显式状态时 JQL 用状态 ID 的 status in 替代默认排除列表', jqlS.includes('status in (1)') && !jqlS.includes('status not in'), jqlS);
  check('11d 默认排除列表包含测试中/测试完成', J.buildSafeJql({ projects: ['WUYE'] }, conf).includes('"测试中"') && J.buildSafeJql({ projects: ['WUYE'] }, conf).includes('"测试完成"'));
  const sIds = await J.resolveStatusIds(conf, ['处理中', '不存在的状态']);
  check('11h 状态名解析为 ID：同名状态全部纳入、找不到的列出', JSON.stringify(sIds) === '{"ids":["3","11108"],"missing":["不存在的状态"]}', JSON.stringify(sIds));

  // 复现首轮实跑：故事(测试中) + Sub Bug(测试完成) + 11 张待办缺陷
  mockState.serverMaxPageSize = 50;
  mockState.issues = {};
  mockState.issues['WUYE-69081'] = makeIssue('WUYE-69081', { issueType: '故事', issueTypeId: '10001', status: '测试中', statusId: '10106' });
  mockState.issues['WUYE-73532'] = makeIssue('WUYE-73532', { issueType: 'Sub Bug', issueTypeId: '10700', status: '测试完成', statusId: '12200' });
  for (let i = 0; i < 11; i++) {
    const k = `WUYE-${73560 + i}`;
    mockState.issues[k] = makeIssue(k, { status: '待办', statusId: '1', issueType: i % 2 ? 'Sub Bug' : 'Bug' });
  }
  const dReal = await B.discoverJiraKeys({ task: realTask, cfg });
  check('11e 首轮实跑需求原文只发现 11 张待办缺陷', dReal.openIssues.length === 11 && dReal.jql.includes('status in (1)'),
    `n=${dReal.openIssues.length} jql=${dReal.jql}`);
  const dBad = await B.discoverJiraKeys({ task: '我的 bug，修复版本 V20261215（宿舍收费），状态：不存在的状态', cfg });
  check('11i 状态名在 Jira 中不存在时阻断确认、不去掉条件', dBad.ambiguous && dBad.requiresConfirmation && dBad.openIssues.length === 0 && /找不到状态/.test(dBad.ambiguityReason), dBad.ambiguityReason);
  const dInv = await B.discoverJiraKeys({ task: '我的 bug，修复版本 V20261215（宿舍收费），状态：待办、In Progress 2', cfg });
  check('11j 状态值无法识别时同样阻断，不只按可识别部分查询', dInv.ambiguous && dInv.openIssues.length === 0 && dInv.ambiguityReason.includes('In Progress 2'), dInv.ambiguityReason);
  // 不写状态时：故事按类型在本地过滤并注明原因
  mockState.issues['WUYE-69082'] = makeIssue('WUYE-69082', { issueType: '故事', issueTypeId: '10001', status: '待办' });
  const rType = await J.searchOpenBugs(conf, { projects: ['WUYE'], fixVersionId: '20261', onlyBugs: true });
  const skipStory = rType.skippedClosed.find((x) => x.key === 'WUYE-69082');
  check('11f 未配置 bugTypeIds 时按类型名本地过滤非 Bug 并注明原因',
    !rType.openIssues.some((x) => x.issueType === '故事') && skipStory?.reason === '非 Bug 类型：故事' && rType.discovery.typeFilter === 'local-name',
    JSON.stringify(skipStory));
  const rIds = await J.searchOpenBugs({ ...conf, bugTypeIds: ['10004', '10700'] }, { projects: ['WUYE'], fixVersionId: '20261', onlyBugs: true });
  check('11g 配置了 bugTypeIds 时走 JQL 类型条件、不做本地过滤', rIds.jql.includes('issuetype in (10004, 10700)') && !rIds.discovery.typeFilter, rIds.jql);
}

// ── 12. 组内触发长时间限额：组与整批暂停（stopReason=quota），后续组不启动（首轮实跑问题 1-2）──
{
  makeBaseConfig();
  const { dir } = setupRepo('batchQuota', 'test/V20261215');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-301': makeIssue('WUYE-301'), 'WUYE-302': makeIssue('WUYE-302') };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  process.env.QUOTA_KEY = 'WUYE-301';
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-301 和 WUYE-302', post: { push: true, jira: false } });
  const started = await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post: { push: true, jira: false }, autoApprove: true });
  const t0 = Date.now();
  const st = await started._promise;
  delete process.env.QUOTA_KEY;
  const g1 = st.groups.find((g) => g.keys.includes('WUYE-301'));
  const g2 = st.groups.find((g) => g.keys.includes('WUYE-302'));
  check('12a 组内长时间限额不干等：本组 paused、整批暂停、后续组未启动',
    st.paused === true && g1.status === 'paused' && /限额/.test(g1.error || '') && g2.status === 'queued' && Date.now() - t0 < 60000,
    JSON.stringify({ paused: st.paused, g1: { status: g1.status, error: g1.error }, g2: g2.status }));
}

// 12b. 搁置补丁完整性：末尾是空白上下文行的改动也能原样恢复（补丁不能被 trim 截断）
{
  const d = path.join(root, 'park-blank'); fs.mkdirSync(d);
  sh(d, 'init', '-q'); sh(d, 'config', 'user.email', 't@t'); sh(d, 'config', 'user.name', 't'); sh(d, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(d, 'x.txt'), 'a\nb\nc\nd\n\n');
  sh(d, 'add', '-A'); sh(d, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(d, 'x.txt'), 'a\nb\nc\nD\n\n');
  const r = G.parkFiles(d, ['x.txt'], { ref: 'refs/orcha/parked/t/g/1/r', patchFile: path.join(root, 'park-blank.patch') });
  const cleaned = fs.readFileSync(path.join(d, 'x.txt'), 'utf8') === 'a\nb\nc\nd\n\n';
  const a = G.applyPatch(d, r.patchFile);
  check('12b 搁置补丁末尾空白上下文行不被截断，可原样恢复', cleaned && a.ok && fs.readFileSync(path.join(d, 'x.txt'), 'utf8') === 'a\nb\nc\nD\n\n', JSON.stringify(a));
}

// ════════════════════════════════════════════════════════════════
// 13. 无人值守批次：待拍板组搁置不阻塞后续组，批次结束后接受 / 放弃；有人值守失败组不搁置
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir, bare } = setupRepo('batchDefer');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  fs.writeFileSync(path.join(dir, 'pre-dirty.txt'), 'mine');   // 批次前已有的未提交改动，搁置时不能动它
  mockState.issues = { 'WUYE-401': makeIssue('WUYE-401'), 'WUYE-402': makeIssue('WUYE-402'), 'WUYE-403': makeIssue('WUYE-403'), 'WUYE-404': makeIssue('WUYE-404') };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  process.env.FAIL_AFTER_WRITE_KEYS = 'WUYE-402,WUYE-404';
  const post = { push: true, jira: false };
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-401 WUYE-402 WUYE-403 WUYE-404', post, groupMode: 'single' });
  const started = await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post, autoApprove: true, integrationTestCmd: 'node -e "process.exit(0)"' });
  const st = await started._promise;
  delete process.env.FAIL_AFTER_WRITE_KEYS;
  const byKey = (m, k) => m.groups.find((g) => g.keys.includes(k));
  const g402 = byKey(st, 'WUYE-402');
  const patch402 = g402.deferred?.parked?.[0]?.patchFile;
  check('13a 失败组搁置：改动另存补丁并还原工作区，后续组照常执行并发布，批次 done-partial',
    st.status === 'done-partial' && g402.status === 'deferred' && byKey(st, 'WUYE-404').status === 'deferred'
    && byKey(st, 'WUYE-401').status === 'committed' && byKey(st, 'WUYE-403').status === 'committed'
    && !fs.existsSync(path.join(dir, 'WUYE-402.txt')) && !!patch402 && fs.existsSync(patch402) && fs.readFileSync(patch402, 'utf8').includes('WUYE-402.txt')
    && fs.readFileSync(path.join(dir, 'pre-dirty.txt'), 'utf8') === 'mine' && st.publish.status === 'complete' && /2 组待人工拍板/.test(st.decisionNote || ''),
    JSON.stringify({ status: st.status, groups: st.groups.map((g) => [g.keys.join(), g.status, g.error]), note: st.decisionNote, pub: st.publish.status, reason: st.pauseReason }));

  const plan2nd = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-401 WUYE-402 WUYE-403 WUYE-404', post, groupMode: 'single' });
  check('13a2 之前批次待拍板的单子不再重复规划', JSON.stringify([...(plan2nd.heldForDecision || [])].sort()) === '["WUYE-402","WUYE-404"]' && !plan2nd.selectedKeys.includes('WUYE-402'),
    JSON.stringify({ held: plan2nd.heldForDecision, selected: plan2nd.selectedKeys }));

  fs.writeFileSync(path.join(dir, 'stray.txt'), 'stray');
  const accBad = await (await mgr.batches.decideGroup(dir, st.batchId, g402.id, { action: 'accept' }))._promise;
  fs.rmSync(path.join(dir, 'stray.txt'));
  check('13a3 接受失败（工作区有无关改动）：组仍在待拍板清单，批次回到 done-partial 且不留阻断锁',
    accBad.status === 'done-partial' && byKey(accBad, 'WUYE-402').status === 'deferred' && /不属于本批次/.test(byKey(accBad, 'WUYE-402').decisionError || '') && !fs.existsSync(path.join(dir, 'WUYE-402.txt')),
    JSON.stringify({ status: accBad.status, g: byKey(accBad, 'WUYE-402').status, err: byKey(accBad, 'WUYE-402').decisionError, reason: accBad.pauseReason }));

  let err = '';
  try { await mgr.batches.decideGroup(dir, st.batchId, byKey(st, 'WUYE-401').id, { action: 'accept' }); } catch (e) { err = e.message; }
  check('13b 不在待拍板清单的组不能拍板', /不在待拍板清单/.test(err), err);

  const acc = await mgr.batches.decideGroup(dir, st.batchId, g402.id, { action: 'accept', note: '风险可接受' });
  const stAcc = await acc._promise;
  const g402b = byKey(stAcc, 'WUYE-402');
  check('13c 接受：恢复搁置改动并提交推送，其余待拍板仍保留',
    g402b.status === 'committed' && g402b.commits.length === 1 && sh(dir, 'show', '--name-only', '--format=', g402b.commits[0].commit).includes('WUYE-402.txt')
    && sh(bare, 'branch', '--contains', g402b.commits[0].commit).includes('test/V20261215')
    && g402b.issueOutcomes['WUYE-402'].status === 'fixed' && stAcc.status === 'done-partial' && stAcc.pendingDecisions.length === 1,
    JSON.stringify({ status: stAcc.status, g402: { status: g402b.status, commits: g402b.commits.length, err: g402b.error }, reason: stAcc.pauseReason, pending: stAcc.pendingDecisions }));

  const stDrop = await mgr.batches.decideGroup(dir, st.batchId, byKey(st, 'WUYE-404').id, { action: 'drop', note: '需求取消' });
  check('13d 放弃最后一组后批次 complete，单子记未修复',
    stDrop.status === 'complete' && byKey(stDrop, 'WUYE-404').status === 'dropped' && byKey(stDrop, 'WUYE-404').issueOutcomes['WUYE-404'].status === 'unfixed' && !stDrop.pendingDecisions.length,
    JSON.stringify({ status: stDrop.status, pending: stDrop.pendingDecisions }));

  // 有人值守批次：失败组仍按原规则暂停整批，不搁置
  const { dir: dir2 } = setupRepo('batchDeferAttended');
  const wfFile2 = path.join(dir2, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile2), { recursive: true });
  fs.writeFileSync(wfFile2, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-411': makeIssue('WUYE-411'), 'WUYE-412': makeIssue('WUYE-412') };
  // 有人值守：执行失败时选择“终止”（默认第一个选项是重试，会无限重试）
  const mgr2 = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => (options.find((o) => o.key === 'n') || options[0]).key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  process.env.FORCE_FAIL_KEY = 'WUYE-411';
  const plan2 = await mgr2.batches.planBatch({ cwd: dir2, workflow: wfFile2, task: '修复 WUYE-411 WUYE-412', post, groupMode: 'single' });
  const st2 = await (await mgr2.batches.startBatch({ cwd: dir2, planId: plan2.planId, planVersion: plan2.version, workflow: wfFile2, post, autoApprove: false, integrationTestCmd: 'node -e "process.exit(0)"' }))._promise;
  delete process.env.FORCE_FAIL_KEY;
  check('13e 有人值守批次失败组不搁置，整批暂停', st2.paused === true && byKey(st2, 'WUYE-411').status === 'failed' && byKey(st2, 'WUYE-412').status === 'queued',
    JSON.stringify({ status: st2.status, groups: st2.groups.map((g) => [g.keys.join(), g.status]) }));
}

// ════════════════════════════════════════════════════════════════
// 14. 自动拆单 autoStart：收窄条件判定、写了单号按单号处理、零结果 / 超上限 / 歧义 / 版本找不到 / 网络错误 / 认证失败、定时任务暂停即停用
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir } = setupRepo('autoStart');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  const todo = { status: '待办', statusId: '1' };
  mockState.issues = {
    'WUYE-501': makeIssue('WUYE-501', todo),
    'WUYE-502': makeIssue('WUYE-502', todo),
    'WUYE-503': makeIssue('WUYE-503', todo),
    'WUYE-504': makeIssue('WUYE-504', { fixVersions: [{ id: '20262', name: 'V20261220（物业费）' }] }),
  };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  // 批次一律 dry-run 演练，只验证路由；启动了批次就等它跑完，避免占住仓库锁影响后续用例
  const auto = async (task, post = { push: true, jira: true }) => {
    try {
      const r = await mgr.batches.autoStart({ cwd: dir, workflow: wfFile, task, post, autoApprove: true, dryRun: true });
      if (r.kind === 'batch') await r.batch._promise;
      return r;
    } catch (e) {
      return { kind: 'error', error: e.message, warnings: [] };
    }
  };
  const brief = (r) => JSON.stringify({ kind: r.kind, reason: r.reason, blocked: r.blocked, keys: r.keys, warnings: r.warnings, error: r.error });
  const sortedKeys = (r) => JSON.stringify([...(r.keys || [])].sort());
  const narrowTask = '我的jira bug 修复的版本 V20261215（宿舍收费） 状态：待办';

  // 1) Jira 未配置 → 单次
  makeBaseConfig({ integrations: {} });
  mockState.reqLog.length = 0;
  const rNoJira = await auto(narrowTask);
  makeBaseConfig();
  check('AS Jira 未配置 → single 且不发 Jira 请求', rNoJira.kind === 'single' && mockState.reqLog.length === 0, brief(rNoJira));

  // 3) 无收窄条件且显式单号 ≤1 → 单次，不发 Jira 请求
  mockState.reqLog.length = 0;
  const rOneKey = await auto('修复 WUYE-501 的空指针');
  const rNoKey = await auto('优化首页加载速度');
  check('AS 无收窄条件且单号≤1 → single，fake Jira 收到 0 个请求',
    rOneKey.kind === 'single' && rNoKey.kind === 'single' && mockState.reqLog.length === 0,
    `${brief(rOneKey)} ${brief(rNoKey)} reqs=${mockState.reqLog.length}`);

  // 2) 收窄条件防误触：只有经办人+bug、只有版本 → 不成立
  const { conf } = J.getJiraConfig(CFG.loadConfig());
  mockState.reqLog.length = 0;
  const tWorkbench = '修复我的工作台页面 bug';
  const rWorkbench = await auto(tWorkbench);
  check('AS 「修复我的工作台页面 bug」（仅经办人+bug）→ single 且不发请求',
    !!B.parseNaturalFilters(tWorkbench, conf).filters.assignee && rWorkbench.kind === 'single' && mockState.reqLog.length === 0, brief(rWorkbench));
  const tUpgrade = '升级 xx 版本 3.4';
  const rUpgrade = await auto(tUpgrade);
  check('AS 「升级 xx 版本 3.4」（仅版本）→ single 且不发请求',
    !!B.parseNaturalFilters(tUpgrade, conf).filters.fixVersionRaw && rUpgrade.kind === 'single' && mockState.reqLog.length === 0, brief(rUpgrade));
  check('AS hasNarrowingFilters 各信号：版本+经办人 / 版本+状态 / 经办人+jira / 版本+项目前缀成立；单独经办人或版本不成立',
    B.hasNarrowingFilters('x', { fixVersionRaw: 'V1', assignee: 'currentUser()' })
    && B.hasNarrowingFilters('x', { fixVersionRaw: 'V1', statuses: ['待办'] })
    && B.hasNarrowingFilters('我的 jira 单', { assignee: 'currentUser()' })
    && B.hasNarrowingFilters('WUYE 版本 V1', { fixVersionRaw: 'V1' }, ['WUYE'])
    && !B.hasNarrowingFilters('修复 WUYE-1 版本 V1', { fixVersionRaw: 'V1' }, ['WUYE'])
    && !B.hasNarrowingFilters('我的 bug', { assignee: 'currentUser()' })
    && !B.hasNarrowingFilters('版本 3.4', { fixVersionRaw: '3.4' })
    && !B.hasNarrowingFilters('随便', {}));

  // 4/9) 收窄条件成立 → 按条件发现并启动批次；旧形状 post 规范化后 planBatch 与 startBatch 指纹一致
  const rNarrow = await auto(narrowTask, { commit: true, jira: true });
  check('AS 「我的jira bug 修复的版本 … 状态：待办」→ batch（按条件发现 3 单）',
    rNarrow.kind === 'batch' && sortedKeys(rNarrow) === '["WUYE-501","WUYE-502","WUYE-503"]', brief(rNarrow));
  check('AS planBatch 与 startBatch 使用同一规范化 post（指纹校验通过，旧 commit 按 push）',
    rNarrow.kind === 'batch' && JSON.stringify(rNarrow.batch.post) === '{"push":true,"jira":true}', JSON.stringify(rNarrow.batch?.post));

  // 4) 无收窄条件且单号 ≥2 → 显式单号模式批次
  const rExplicit = await auto('修复 WUYE-501 和 WUYE-502');
  check('AS 单号≥2 且无收窄条件 → 显式单号模式 batch', rExplicit.kind === 'batch' && sortedKeys(rExplicit) === '["WUYE-501","WUYE-502"]', brief(rExplicit));
  const dExplicit = await B.discoverJiraKeys({ task: '修复 WUYE-501 和 WUYE-502', cfg: CFG.loadConfig() });
  const dKeyWithNarrow = await B.discoverJiraKeys({ task: `${narrowTask}，另外修复 WUYE-504`, cfg: CFG.loadConfig() });
  check('AS 发现优先级：无收窄走 explicit；写了目标单号就只按单号处理（explicit），不再与条件发现取并集',
    dExplicit.mode === 'explicit' && dKeyWithNarrow.mode === 'explicit' && JSON.stringify(dKeyWithNarrow.openIssues.map((it) => it.key)) === '["WUYE-504"]',
    JSON.stringify({ m1: dExplicit.mode, m2: dKeyWithNarrow.mode, keys: dKeyWithNarrow.openIssues.map((it) => it.key) }));

  // 写了单号就按单号处理：收窄条件不再生效（否则「修复我的 jira 单 WUYE-123」会把名下所有待办 bug 拉进批次）
  mockState.reqLog.length = 0;
  const rOneWithNarrow = await auto('修复我的 jira 单 WUYE-501');
  check('AS 「修复我的 jira 单 WUYE-501」→ 只按这 1 个单号单次运行，不发 Jira 请求',
    rOneWithNarrow.kind === 'single' && /WUYE-501/.test(rOneWithNarrow.reason || '') && mockState.reqLog.length === 0, brief(rOneWithNarrow));
  const rKeysWithNarrow = await auto('修复我的 jira bug 修复的版本 V20261215（宿舍收费） 状态：待办：只修 WUYE-502 和 WUYE-504');
  check('AS 收窄条件 + 多个单号 → batch 只含这些单号（不含条件命中的其它单）',
    rKeysWithNarrow.kind === 'batch' && sortedKeys(rKeysWithNarrow) === '["WUYE-502","WUYE-504"]', brief(rKeysWithNarrow));

  // 6) 零结果 → 不启动、非阻断
  const rZero = await auto('我的jira bug 修复的版本 V20261220（物业费） 状态：待办');
  check('AS zeroResult → none 且 blocked:false', rZero.kind === 'none' && rZero.blocked === false, brief(rZero));

  // 7) 超上限（Q4）→ 不启动、阻断
  makeBaseConfig({ autoBatchMaxIssues: 2 });
  const rOver = await auto(narrowTask);
  makeBaseConfig();
  check('AS 发现单数超上限 → none 且 blocked:true', rOver.kind === 'none' && rOver.blocked === true && /上限 2/.test(rOver.reason || ''), brief(rOver));

  // 8) 歧义（Q2）→ 不启动、阻断：版本匹配多个候选、状态名不存在
  mockState.versions.WUYE.push({ id: '20263', name: 'V20261215（车场收费）', archived: false, released: false });
  const rAmbV = await auto('我的jira bug 修复版本 V20261215 状态：待办');
  mockState.versions.WUYE.pop();
  const rAmbS = await auto('我的jira bug 修复的版本 V20261215（宿舍收费） 状态：不存在的状态');
  check('AS 歧义（版本多候选 / 状态不存在）→ none 且 blocked:true',
    rAmbV.kind === 'none' && rAmbV.blocked === true && rAmbS.kind === 'none' && rAmbS.blocked === true, `${brief(rAmbV)} ${brief(rAmbS)}`);

  // 3b) 版本找不到 → 单次 + 告警
  const rNoVer = await auto('我的jira bug 修复版本 V20990101 状态：待办');
  check('AS 修复版本找不到 → single + warning', rNoVer.kind === 'single' && rNoVer.warnings.some((w) => /未找到/.test(w)), brief(rNoVer));

  // 5) 网络错误 → 单次 + 告警
  mockState.netFail = true;
  let rNet;
  try { rNet = await auto(narrowTask); } finally { mockState.netFail = false; }
  check('AS Jira 网络错误 → single + warning', rNet.kind === 'single' && rNet.warnings.some((w) => /Jira 发现失败/.test(w)), brief(rNet));

  // 5) 401 → 不启动、阻断
  mockState.authFail = true;
  let rAuth;
  try { rAuth = await auto(narrowTask); } finally { mockState.authFail = false; }
  check('AS Jira 401 → none 且 blocked:true', rAuth.kind === 'none' && rAuth.blocked === true, brief(rAuth));

  // 定时任务：需人工处理而不启动 → 记 paused 并停用该计划；零结果 → 记 done 且保持启用
  const S = await import(SRC + 'schedule.js');
  const addSchedule = (name, t) => S.upsertSchedule({ name, cwd: dir, workflow: wfFile, task: t, when: { kind: 'daily', time: '03:00' } });
  const scBlocked = addSchedule('需人工处理', '我的jira bug 修复的版本 V20261215（宿舍收费） 状态：不存在的状态');
  const rScBlocked = await S.runScheduleWithManager(scBlocked, mgr, {});
  const afterBlocked = S.loadSchedules().find((x) => x.id === scBlocked.id);
  check('AS 定时任务遇到需人工处理的不启动 → 记 paused 并停用该计划',
    rScBlocked.kind === 'none' && rScBlocked.blocked === true && afterBlocked.enabled === false && afterBlocked.lastStatus === 'paused'
    && afterBlocked.history[0].status === 'paused' && afterBlocked.history[0].disable === undefined && /找不到状态/.test(afterBlocked.lastError || ''),
    JSON.stringify({ kind: rScBlocked.kind, enabled: afterBlocked.enabled, last: afterBlocked.lastStatus, err: afterBlocked.lastError, history: afterBlocked.history[0] }));
  const scZero = addSchedule('零结果', '我的jira bug 修复的版本 V20261220（物业费） 状态：待办');
  const rScZero = await S.runScheduleWithManager(scZero, mgr, {});
  const afterZero = S.loadSchedules().find((x) => x.id === scZero.id);
  check('AS 定时任务零结果不启动 → 记 done，计划保持启用',
    rScZero.kind === 'none' && rScZero.blocked === false && afterZero.enabled === true && afterZero.lastStatus === 'done',
    JSON.stringify({ kind: rScZero.kind, enabled: afterZero.enabled, last: afterZero.lastStatus, err: afterZero.lastError }));
  // 定时任务：分支确定不了 → 只跳过本次，计划保持启用
  mockState.issues['WUYE-501'].fixVersions = [{ id: '20261', name: 'V20261215（宿舍收费）' }];
  const scBranch = addSchedule('分支写错', '修复 WUYE-501 WUYE-502，分支：test/typo');
  const rScBranch = await S.runScheduleWithManager(scBranch, mgr, {});
  const afterBranch = S.loadSchedules().find((x) => x.id === scBranch.id);
  check('AS 定时任务的分支确定不了 → 记 skipped 并写明原因，计划保持启用',
    rScBranch.kind === 'none' && afterBranch.enabled === true && afterBranch.lastStatus === 'skipped' && /test\/typo/.test(afterBranch.lastError || ''),
    JSON.stringify({ r: rScBranch, last: afterBranch.lastStatus, enabled: afterBranch.enabled }));
}

// ════════════════════════════════════════════════════════════════
// 15. 批次需拍板单（flagged）：outcome、发布只评论、无 outcome 不回写、accept 保留 flagged、heldKeys 扣留与释放（accept / Jira 状态变化 / 面板「释放」）
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir } = setupRepo('batchFlag');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-601': makeIssue('WUYE-601'), 'WUYE-602': makeIssue('WUYE-602'), 'WUYE-603': makeIssue('WUYE-603'), 'WUYE-604': makeIssue('WUYE-604') };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  const post = { push: true, jira: true };
  const task = '修复 WUYE-601 WUYE-602 WUYE-603 WUYE-604';
  const byKey = (m, k) => m.groups.find((g) => g.keys.includes(k));
  const reqsOf = (k) => mockState.reqLog.filter((r) => r.includes(`/issue/${k}`));
  const noWrite = (k) => !reqsOf(k).some((r) => r.startsWith('PUT ') || r.includes('/transitions'));
  // 执行 fn 并返回错误信息（成功返回空串），用于断言各种拒绝条件
  const attempt = async (fn) => { try { await fn(); return ''; } catch (e) { return e.message; } };

  // 601 实现方标「需拍板」；604 写完改动后失败 → 无人值守搁置待拍板；测试命令失败使门禁停住，便于在发布前构造无 outcome 的单
  process.env.FLAG_KEYS = 'WUYE-601';
  process.env.FAIL_AFTER_WRITE_KEYS = 'WUYE-604';
  let st;
  try {
    const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task, post, groupMode: 'single' });
    st = await (await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post, autoApprove: true, integrationTestCmd: 'node -e "process.exit(2)"' }))._promise;
  } finally {
    delete process.env.FLAG_KEYS;
    delete process.env.FAIL_AFTER_WRITE_KEYS;
  }
  const o601 = byKey(st, 'WUYE-601').issueOutcomes['WUYE-601'];
  check('FG 组运行结果 jira 汇总含需拍板 → outcome status=flagged（带原因与当时 Jira 状态），其余单 fixed',
    byKey(st, 'WUYE-601').status === 'committed' && o601?.status === 'flagged' && /计费口径/.test(o601.reason || '') && o601.jiraStatus === '处理中'
    && byKey(st, 'WUYE-602').issueOutcomes['WUYE-602']?.status === 'fixed' && byKey(st, 'WUYE-604').status === 'deferred' && st.integration.status === 'failed',
    JSON.stringify({ status: st.status, integ: st.integration.status, groups: st.groups.map((g) => [g.keys.join(), g.status, g.issueOutcomes]) }));

  // 构造无 outcome 的单（已提交组内单子缺少处置记录）
  const m1 = BS.loadBatchManifest(dir, st.batchId);
  delete byKey(m1, 'WUYE-603').issueOutcomes['WUYE-603'];
  BS.saveBatchManifest(m1);
  mockState.reqLog.length = 0;
  const stPub = await mgr.batches.waiveIntegration(dir, st.batchId, { reason: '已人工核对', autoPublish: true });
  check('FG 发布：需拍板单只调用评论接口（待人工确认），不 PUT 不流转',
    reqsOf('WUYE-601').filter((r) => r === 'POST /rest/api/2/issue/WUYE-601/comment').length === 1 && noWrite('WUYE-601')
    && mockState.issues['WUYE-601'].comments.some((c) => c.includes('待人工确认') && c.includes('计费口径'))
    && mockState.issues['WUYE-601'].status === '处理中' && !mockState.issues['WUYE-601'].cause
    && stPub.publish.flagged?.['WUYE-601']?.status === 'commented',
    JSON.stringify({ reqs: reqsOf('WUYE-601'), flagged: stPub.publish.flagged, status: stPub.status }));
  check('FG 无 outcome 的单不回写不评论不流转',
    noWrite('WUYE-603') && !reqsOf('WUYE-603').some((r) => r.includes('/comment')) && mockState.issues['WUYE-603'].status === '处理中' && !mockState.issues['WUYE-603'].cause,
    JSON.stringify(reqsOf('WUYE-603')));
  check('FG 已修复单照常回写流转，批次因待拍板组记 done-partial',
    mockState.issues['WUYE-602'].status === '开发联测' && stPub.status === 'done-partial',
    JSON.stringify({ s602: mockState.issues['WUYE-602'].status, status: stPub.status, reason: stPub.pauseReason }));

  // heldKeys：下一次规划跳过未处理的需拍板单（待拍板组的单子同样扣留）
  const plan2 = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-601 WUYE-603 WUYE-604', post, groupMode: 'single' });
  check('FG heldKeys：下一次 planBatch 跳过需拍板单',
    (plan2.heldForDecision || []).includes('WUYE-601') && !plan2.selectedKeys.includes('WUYE-601') && plan2.selectedKeys.includes('WUYE-603'),
    JSON.stringify({ held: plan2.heldForDecision, selected: plan2.selectedKeys }));

  // accept：待拍板组的单子带 flagged outcome（如仲裁点名），接受后仍为 flagged，发布只评论
  const m2 = BS.loadBatchManifest(dir, st.batchId);
  byKey(m2, 'WUYE-604').issueOutcomes['WUYE-604'] = { status: 'flagged', reason: '边界口径待确认', verified: false, jiraStatus: '处理中' };
  m2.integration.command = 'node -e "process.exit(0)"';
  BS.saveBatchManifest(m2);
  // 待拍板清单里的组（deferred）中的需拍板单不能单独释放，只能对组 accept / rerun / drop
  const errInDecisionList = await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-604'));
  const comments601 = mockState.issues['WUYE-601'].comments.length;
  mockState.reqLog.length = 0;
  const stAcc = await (await mgr.batches.decideGroup(dir, st.batchId, byKey(m2, 'WUYE-604').id, { action: 'accept' }))._promise;
  const o604 = byKey(stAcc, 'WUYE-604').issueOutcomes['WUYE-604'];
  check('FG accept 后仍为 flagged（记已拍板），发布只评论不回写，已评论的需拍板单不重复评论',
    byKey(stAcc, 'WUYE-604').status === 'committed' && o604?.status === 'flagged' && o604.decided === 'accept'
    && reqsOf('WUYE-604').some((r) => r === 'POST /rest/api/2/issue/WUYE-604/comment') && noWrite('WUYE-604') && mockState.issues['WUYE-604'].status === '处理中'
    && mockState.issues['WUYE-601'].comments.length === comments601 && stAcc.status === 'complete',
    JSON.stringify({ status: stAcc.status, o604, reqs: reqsOf('WUYE-604'), reason: stAcc.pauseReason }));
  const errAccepted = await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-604'));
  check('FG 待拍板清单里的组中的需拍板单不能单独释放；所在组已接受的单子不需要重复释放',
    /待拍板清单/.test(errInDecisionList) && /已接受/.test(errAccepted), JSON.stringify([errInDecisionList, errAccepted]));

  const plan3 = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-601 WUYE-603 WUYE-604', post, groupMode: 'single' });
  check('FG 已拍板（accept）的需拍板单释放，未拍板的仍扣留',
    (plan3.heldForDecision || []).includes('WUYE-601') && !(plan3.heldForDecision || []).includes('WUYE-604') && plan3.selectedKeys.includes('WUYE-604'),
    JSON.stringify({ held: plan3.heldForDecision, selected: plan3.selectedKeys }));

  // Jira 上状态变化（已被人工处理）后释放
  Object.assign(mockState.issues['WUYE-601'], { status: '待办', statusId: '1' });
  const plan4 = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-601 WUYE-603 WUYE-604', post, groupMode: 'single' });
  check('FG Jira 状态变化后需拍板单不再扣留',
    !(plan4.heldForDecision || []).includes('WUYE-601') && plan4.selectedKeys.includes('WUYE-601'),
    JSON.stringify({ held: plan4.heldForDecision, selected: plan4.selectedKeys }));

  // 释放：已提交组里的需拍板单不在待拍板清单里，不能对组 accept/drop；人工核对后释放，Jira 状态没变也解除扣留
  Object.assign(mockState.issues['WUYE-601'], { status: '处理中', statusId: '3' });   // 恢复为扣留时的 Jira 状态
  const rejected = [
    await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-602')),   // 不是需拍板单
    await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-999')),   // 不在批次里
  ];
  mgr.batches.activeBatches.set(st.batchId, {});   // 模拟批次仍在运行
  rejected.push(await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-601')));
  mgr.batches.activeBatches.delete(st.batchId);
  // 补发布期间发布阶段在内存里持有清单并多次落盘：这时的释放/拍板会被覆盖，一律拒绝
  mgr.batches.publishing.add(st.batchId);
  rejected.push(await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-601')));
  rejected.push(await attempt(() => mgr.batches.decideGroup(dir, st.batchId, byKey(st, 'WUYE-601').id, { action: 'accept' })));
  mgr.batches.publishing.delete(st.batchId);
  check('FG 释放的拒绝条件：不是需拍板单 / 不在批次里 / 批次运行中 / 本进程补发布中（补发布期间也不能拍板）',
    /没有需拍板单 WUYE-602/.test(rejected[0]) && /没有需拍板单 WUYE-999/.test(rejected[1])
    && /正在执行或发布中/.test(rejected[2]) && /正在执行或发布中/.test(rejected[3]) && /正在运行或发布中/.test(rejected[4]), JSON.stringify(rejected));

  // 其它进程（如命令行里）正在执行/发布的批次同样不能释放；进程已退出的陈旧「发布中」状态不拦
  const mBusy = BS.loadBatchManifest(dir, st.batchId);
  const savedBusy = { status: mBusy.status, pid: mBusy.pid };
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  Object.assign(mBusy, { status: 'publishing', pid: other.pid });
  BS.saveBatchManifest(mBusy);
  const errOtherProcess = await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-601'));
  other.kill();
  await new Promise((resolve) => other.once('exit', resolve));
  check('FG 其它进程正在发布的批次不能释放', /正在执行或发布中/.test(errOtherProcess), errOtherProcess);
  const stRel = mgr.batches.releaseFlagged(dir, st.batchId, 'wuye-601');   // 那个进程已退出：陈旧状态不拦，照常释放
  const mRestored = BS.loadBatchManifest(dir, st.batchId);   // 释放已落盘，这里只把模拟用的状态改回去
  Object.assign(mRestored, savedBusy);
  BS.saveBatchManifest(mRestored);
  const o601r = byKey(stRel, 'WUYE-601').issueOutcomes['WUYE-601'];
  check('FG 释放：outcome 仍为 flagged 并记 decided=release，状态视图列出需拍板单及拍板结果',
    o601r.status === 'flagged' && o601r.decided === 'release' && JSON.stringify(stRel.flaggedIssues.map((f) => [f.key, f.decided])) === JSON.stringify([['WUYE-601', 'release'], ['WUYE-604', 'accept']]),
    JSON.stringify({ o: o601r, flagged: stRel.flaggedIssues, decisions: byKey(stRel, 'WUYE-601').decisions }));
  const errTwice = await attempt(() => mgr.batches.releaseFlagged(dir, st.batchId, 'WUYE-601'));
  check('FG 已释放的需拍板单不能重复释放', /已释放/.test(errTwice), errTwice);
  const plan5 = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-601 WUYE-603 WUYE-604', post, groupMode: 'single' });
  check('FG 释放后需拍板单不再扣留，重新进入规划',
    !(plan5.heldForDecision || []).includes('WUYE-601') && plan5.selectedKeys.includes('WUYE-601'),
    JSON.stringify({ held: plan5.heldForDecision, selected: plan5.selectedKeys }));

  // 释放后补发布不再补发「待人工确认」评论；此前评论失败的记录了结为 released，批次不会停在失败状态
  const m3 = BS.loadBatchManifest(dir, st.batchId);
  m3.publish.flagged['WUYE-601'] = { status: 'uncertain', why: '计费口径待确认', error: '模拟评论结果不确定' };
  BS.saveBatchManifest(m3);
  const comments601b = mockState.issues['WUYE-601'].comments.length;
  mockState.reqLog.length = 0;
  const stPub2 = await mgr.batches.publishBatch(dir, st.batchId);
  check('FG 已释放的需拍板单补发布时不再评论，不确定的评论记录了结为 released',
    !reqsOf('WUYE-601').some((r) => r.includes('/comment')) && mockState.issues['WUYE-601'].comments.length === comments601b
    && stPub2.publish.flagged['WUYE-601'].status === 'released' && stPub2.publish.status === 'complete' && stPub2.status === 'complete',
    JSON.stringify({ reqs: reqsOf('WUYE-601'), flagged: stPub2.publish.flagged, pub: stPub2.publish.status, status: stPub2.status, reason: stPub2.pauseReason }));

  // 归档与删除：先归档才能删；未了结的批次不能归档；未拍板的需拍板单归档后仍扣留、且不能删除
  const B = mgr.batches, id = st.batchId;
  const setM = (fn) => { const m = BS.loadBatchManifest(dir, id); fn(m); BS.saveBatchManifest(m); };
  const errDelFirst = await attempt(() => B.deleteBatch(dir, id));
  const errStates = [];
  for (const status of ['done-partial', 'paused', 'failed', 'awaiting-approval']) { setM((m) => { m.status = status; }); errStates.push(await attempt(() => B.setArchived(dir, id, true))); }
  setM((m) => { m.status = 'complete'; });
  B.publishing.add(id); errStates.push(await attempt(() => B.setArchived(dir, id, true))); B.publishing.delete(id);
  check('AR 未归档不能删除；未结束/待拍板/发布中的批次不能归档', /先归档/.test(errDelFirst) && errStates.every((e) => /不能归档/.test(e)), JSON.stringify([errDelFirst, errStates]));

  setM((m) => { delete m.groups.find((g) => g.keys.includes('WUYE-601')).issueOutcomes['WUYE-601'].decided; });
  const archivedIds = B.archiveFinished(dir);
  const planAr = await B.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-601 WUYE-603', post, groupMode: 'single' });
  const errDelHeld = await attempt(() => B.deleteBatch(dir, id));
  check('AR 一键归档已结束批次；归档后未拍板单仍扣留且不能删除，恢复显示后标记清除',
    archivedIds.includes(id) && !!B.getBatchStatus(dir, id).archived && (planAr.heldForDecision || []).includes('WUYE-601') && /WUYE-601/.test(errDelHeld)
    && !B.setArchived(dir, id, false).archived, JSON.stringify({ archivedIds, held: planAr.heldForDecision, errDelHeld }));

  B.releaseFlagged(dir, id, 'WUYE-601');
  // 其它进程正在跑的批次：不能取消（收不到停止信号），清单不变；进程退出后可以取消
  const alive = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const saved = BS.loadBatchManifest(dir, id);
  setM((m) => { m.status = 'running'; m.pid = alive.pid; });
  const errCancel = await attempt(() => B.cancelBatch(dir, id));
  const keptRunning = BS.loadBatchManifest(dir, id).status === 'running';
  alive.kill();
  await new Promise((resolve) => alive.once('exit', resolve));
  const cancelled = B.cancelBatch(dir, id);
  check('AR 其它进程正在执行的批次不能取消，进程退出后可以取消', errCancel.includes(String(alive.pid)) && keptRunning && cancelled.status === 'stopped', errCancel);
  setM((m) => { Object.assign(m, saved); m.cancelled = false; });

  // 已归档的批次再豁免 / 补发布：回到面板
  B.setArchived(dir, id, true);
  const stPubAr = await B.publishBatch(dir, id);
  B.setArchived(dir, id, true);
  const integ = structuredClone(BS.loadBatchManifest(dir, id).integration);
  const stWaive = await B.waiveIntegration(dir, id, { reason: '测试' });
  setM((m) => { m.integration = integ; });
  check('AR 已归档批次补发布或豁免后清除归档标记', !stPubAr.archived && !stWaive.archived && !BS.loadBatchManifest(dir, id).archived);

  B.setArchived(dir, id, true);
  const wtLeft = path.join(BS.batchDirOf(dir, id), 'worktrees', 'g1', 'repo'); fs.mkdirSync(wtLeft, { recursive: true });
  const errWt = await attempt(() => B.deleteBatch(dir, id));
  fs.rmSync(wtLeft, { recursive: true });
  const emptyWtBlock = B.getBatchStatus(dir, id).deleteBlock;
  const parkedRefs = () => execFileSync('git', ['for-each-ref', `refs/orcha/parked/${id}/`], { cwd: dir, encoding: 'utf8' }).trim();
  const refsBefore = parkedRefs();
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  const runsBefore = fs.readdirSync(path.join(dir, '.orcha', 'runs')).length;
  B.deleteBatch(dir, id);
  check('AR 残留独立工作目录时拒绝删除（空目录不算残留）；删除清掉批次目录与搁置引用，保留提交和运行记录',
    /独立分支工作目录/.test(errWt) && emptyWtBlock === '' && !!refsBefore && !parkedRefs() && !fs.existsSync(BS.batchDirOf(dir, id))
    && execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }) === headBefore && fs.readdirSync(path.join(dir, '.orcha', 'runs')).length === runsBefore,
    JSON.stringify({ errWt, refsBefore }));
  const errPath = [await attempt(() => B.deleteBatch(dir, '')), await attempt(() => B.deleteBatch(dir, '../runs'))];
  check('AR 空编号或路径穿越编号不会删到其它目录', errPath.every((e) => /找不到批次清单/.test(e)) && fs.existsSync(path.join(dir, '.orcha', 'runs')), JSON.stringify(errPath));
}

// ════════════════════════════════════════════════════════════════
// 16. 分支预检接入批次：部分仓库不可用只停受影响的单子、指定分支后沿用定位、整批拦截、版本不一致
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const code = path.join(root, 'bpCode');
  const cwd = path.join(root, 'bpWork');
  fs.mkdirSync(code, { recursive: true });
  const pms = setupRepo('nova-pms', 'test/V20261215', code);
  const app = setupRepo('3-nova-app', 'test/V2', code);
  for (const r of [pms, app]) sh(r.dir, 'checkout', '-q', 'master');
  const wfFile = path.join(cwd, '.orcha', 'workflows', 'bp.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify({
    name: 'bp', roles: { dev: '@main' },
    steps: [
      { id: 'locate', type: 'agent', role: 'dev', mode: 'edit', docsOnly: true, repoGate: true, when: '!handoff || !handoff.skipLocate', prompt: '步骤:locate\n{{task}}' },
      { id: 'impl', type: 'agent', role: 'dev', mode: 'edit', prompt: '步骤:impl\n{{handoff}}\n{{steps.locate.output}}\n{{task}}' },
    ],
  }));
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  const post = { push: true, jira: true, autoBranch: false };
  const inputs = { files: [], links: [], dirs: [code] };
  const start = async (task, opts = {}) => {
    const plan = await mgr.batches.planBatch({ cwd, workflow: wfFile, task, post, inputs, groupMode: 'auto' });
    const s = await mgr.batches.startBatch({ cwd, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post, inputs, autoApprove: true, ...opts });
    return s._promise;
  };
  const calls = () => (fs.existsSync(fakeLogPath) ? fs.readFileSync(fakeLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
    .map((c) => ({ id: (c.prompt.match(/步骤:(\w+)/) || [])[1], key: (c.prompt.match(/## 本组待处理 Jira 单子[\s\S]*?(WUYE-\d+)/) || [])[1], prompt: c.prompt })).filter((c) => c.id);
  const tag = (m) => calls().filter((c) => c.id === m).map((c) => c.key).join();
  const byKey = (m, k) => m.groups.find((g) => g.keys.includes(k));
  mockState.issues = Object.fromEntries(['WUYE-701', 'WUYE-702', 'WUYE-703'].map((k) => [k, makeIssue(k)]));
  process.env.STEP_REPOS = JSON.stringify({ 'WUYE-701': ['nova-pms'], 'WUYE-702': ['3-nova-app'], 'WUYE-703': ['nova-pms'] });
  process.env.CODE_DIR = code;
  fs.rmSync(fakeLogPath, { force: true });
  const task = '修复 WUYE-701 WUYE-702 WUYE-703，分支：test/V20261215';
  const st = await start(task);
  const g702 = byKey(st, 'WUYE-702');
  const brief = JSON.stringify({ s: st.status, why: st.pauseReason, g: st.groups.map((g) => [g.keys.join(), g.status, g.error]), locate: tag('locate'), impl: tag('impl') });
  check('16a 部分仓库没有该分支：只搁置受影响的单子，其余自动切换后提交推送',
    st.status === 'done-partial' && g702.status === 'deferred' && g702.deferred.kind === 'branch' && /3-nova-app/.test(g702.error || g702.deferred.reason)
    && ['WUYE-701', 'WUYE-703'].every((k) => byKey(st, k).commits[0]?.branch === 'test/V20261215') && mockState.issues['WUYE-701'].status === '开发联测'
    && tag('locate') === 'WUYE-701,WUYE-702,WUYE-703' && tag('impl') === 'WUYE-701,WUYE-703', brief);
  const loc = calls().filter((c) => c.id === 'locate');
  check('16a 每组提示词写明各仓库分支状态，前面组查明的事实带给后面的组',
    /## 目标分支[\s\S]*nova-pms：test\/V20261215[\s\S]*3-nova-app：不可用/.test(loc[0].prompt) === true || /3-nova-app：不可用[\s\S]*nova-pms：test\/V20261215/.test(loc[0].prompt));
  check('16a 事实清单传给后续组', !/WUYE-701 查明的事实/.test(loc[0].prompt) && /WUYE-701 查明的事实/.test(loc[2].prompt));

  fs.rmSync(fakeLogPath, { force: true });
  const same = await (await mgr.batches.decideGroup(cwd, st.batchId, g702.id, { action: 'rerun', note: '再试一次' }))._promise;
  check('16b 分支问题没解决就重跑：不调用模型，退回待拍板', same.status === 'done-partial' && byKey(same, 'WUYE-702').status === 'deferred' && !calls().length, JSON.stringify([same.status, byKey(same, 'WUYE-702').error, calls().length]));
  const fixed = await (await mgr.batches.decideGroup(cwd, st.batchId, g702.id, { action: 'rerun', note: '3-nova-app: test/V2' }))._promise;
  check('16b 意见里指定分支后重跑：沿用定位直接实现，提交到指定分支',
    fixed.status === 'complete' && tag('locate') === '' && tag('impl') === 'WUYE-702' && byKey(fixed, 'WUYE-702').commits[0]?.branch === 'test/V2' && mockState.issues['WUYE-702'].status === '开发联测',
    JSON.stringify([fixed.status, fixed.pauseReason, byKey(fixed, 'WUYE-702').error, byKey(fixed, 'WUYE-702').commits, calls().map((c) => c.id)]));

  // 整批拦截
  const attempt = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  mockState.issues = Object.fromEntries(['WUYE-711', 'WUYE-712'].map((k) => [k, makeIssue(k)]));
  fs.rmSync(fakeLogPath, { force: true });
  const e1 = await attempt(() => start('修复 WUYE-711 WUYE-712，分支：test/nope'));
  const auto = await mgr.batches.autoStart({ cwd, workflow: wfFile, task: '修复 WUYE-711 WUYE-712，分支：test/nope', inputs, post, autoApprove: true });
  check('16c 所有仓库都没有该分支：整批不启动、不调用模型、锁已释放',
    !!e1?.branchBlocked && /test\/nope/.test(e1.message) && auto.kind === 'none' && auto.blocked && auto.skipOnly === true && /test\/nope/.test(auto.reason) && !calls().length, JSON.stringify([e1?.message, auto]));
  const v2 = [{ id: '20262', name: 'V20261220（物业费）' }];
  for (const k of ['WUYE-711', 'WUYE-712']) mockState.issues[k].fixVersions = v2;
  const e2 = await attempt(() => start('修复 WUYE-711 WUYE-712，分支：test/V20261215'));
  check('16d 单子修复版本与分支都对不上：整批不启动', !!e2?.branchBlocked && /V20261220/.test(e2.message), e2?.message);
  mockState.issues['WUYE-711'].fixVersions = [{ id: '20261', name: 'V20261215（宿舍收费）' }];
  process.env.STEP_REPOS = JSON.stringify({ 'WUYE-711': ['nova-pms'], 'WUYE-712': ['nova-pms'] });
  const part = await start('修复 WUYE-711 WUYE-712，分支：test/V20261215');
  check('16d 只有部分单子版本对不上：这些单子不调用模型直接待拍板，其余照常',
    part.status === 'done-partial' && byKey(part, 'WUYE-711').status === 'committed' && byKey(part, 'WUYE-712').status === 'deferred' && /V20261220/.test(byKey(part, 'WUYE-712').deferred.reason) && tag('locate') === 'WUYE-711',
    JSON.stringify([part.status, part.pauseReason, part.groups.map((g) => [g.keys, g.status, g.error]), tag('locate')]));
  // 版本对不上的组：留空重跑仍要核对；意见里写明分支即按意见执行
  const gid = byKey(part, 'WUYE-712').id;
  fs.rmSync(fakeLogPath, { force: true });
  const blank = await (await mgr.batches.decideGroup(cwd, part.batchId, gid, { action: 'rerun', note: '' }))._promise;
  check('16e 版本对不上的组留空重跑：仍停下，不调用模型', byKey(blank, 'WUYE-712').status === 'deferred' && /V20261220/.test(byKey(blank, 'WUYE-712').error) && !calls().length, JSON.stringify([byKey(blank, 'WUYE-712').status, byKey(blank, 'WUYE-712').error]));
  const vague = await (await mgr.batches.decideGroup(cwd, part.batchId, gid, { action: 'rerun', note: '再试一次' }))._promise;
  check('16e 意见里没写分支时同样重新核对版本', byKey(vague, 'WUYE-712').status === 'deferred' && !calls().length, JSON.stringify([byKey(vague, 'WUYE-712').status, calls().length]));
  sh(app.dir, 'push', '-q', 'origin', 'master:refs/heads/test/V20261220');
  sh(pms.dir, 'push', '-q', 'origin', 'master:refs/heads/test/V20261220');
  const moved = await (await mgr.batches.decideGroup(cwd, part.batchId, gid, { action: 'rerun', note: '分支：test/V20261220' }))._promise;
  check('16e 已就绪的仓库按意见换到新分支后再改代码', byKey(moved, 'WUYE-712').status === 'committed' && byKey(moved, 'WUYE-712').commits[0].branch === 'test/V20261220', JSON.stringify([moved.status, moved.pauseReason, byKey(moved, 'WUYE-712').error, byKey(moved, 'WUYE-712').commits]));
  // 恢复批次时分支检查没通过：之前阻断的仓库继续阻断
  const mf = path.join(cwd, '.orcha', 'batches', part.batchId, 'batch.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  Object.assign(m, { status: 'paused', paused: true, pauseReason: '待核对', branchPlan: { blocked: 'x', repos: {} }, task: '修复 WUYE-711 WUYE-712，分支：test/none' });
  m.groups[0].status = 'paused';
  fs.writeFileSync(mf, JSON.stringify(m));
  const RL = await import(new URL('../src/repo-lock.js', import.meta.url).href);
  const { repos: lockRepos } = RL.resolveTargetRepos({ cwd, dirs: inputs.dirs, workflow: null });
  const held = RL.acquireRepoLocks(lockRepos, { owner: 'batch', kind: 'batch', batchId: part.batchId });
  RL.persistBlockedRecoveryLocks(held.lockToken, { reason: '待核对', batchId: part.batchId });
  const e3 = await attempt(() => mgr.batches.resumeBatch(cwd, part.batchId));
  check('16f 恢复时分支检查没通过：仓库继续阻断，不放给其它任务', /test\/none/.test(e3?.message || '') && lockRepos.every((r) => RL.inspectRepoLock(r.id).blocked) && !mgr.batches.activeBatches.has(part.batchId), JSON.stringify([e3?.message, lockRepos.map((r) => RL.inspectRepoLock(r.id).blocked)]));
  for (const r of lockRepos) RL.recoverRepoLock(r.id, { allowBlocked: true, expectedBatchId: part.batchId });
  delete process.env.STEP_REPOS;
  delete process.env.CODE_DIR;
}

// ════════════════════════════════════════════════════════════════
// 17. 代码没推上去：Jira 只回写内容不流转；补推后再流转
// ════════════════════════════════════════════════════════════════
{
  makeBaseConfig();
  const { dir } = setupRepo('noPushJira', 'master');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-721': makeIssue('WUYE-721'), 'WUYE-722': makeIssue('WUYE-722') };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  const post = { push: true, jira: true, autoBranch: false };
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-721 WUYE-722', post });
  const st = await (await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post, autoApprove: true }))._promise;
  const is = mockState.issues['WUYE-721'];
  check('17a 停在保护分支没有推送：回写内容但状态不变，并注明原因', st.status === 'complete' && !!is.cause && is.status === '处理中' && st.publish.notes.some((n) => /WUYE-721/.test(n) && /未推送/.test(n)), JSON.stringify([st.status, is.status, st.publish.notes]));
  sh(dir, 'push', '-q', 'origin', 'master');
  const comments = is.comments.length;
  const again = await mgr.batches.publishBatch(dir, st.batchId);
  check('17b 人工推送后补发布：只补流转，不重复评论', is.status === '开发联测' && is.comments.length === comments && !again.publish.notes.some((n) => n.startsWith('[未推送]')), JSON.stringify([is.status, comments, is.comments.length, again.publish.notes]));
}

// ════════════════════════════════════════════════════════════════
// 18. 同父单 + 同端 + 同页面合并定位
// ════════════════════════════════════════════════════════════════
{
  const p = { parent: { key: 'WUYE-900' } };
  const list = [
    makeIssue('WUYE-731', { ...p, summary: '【app】分户仪表抄表页面：表具编号没有加上' }),
    makeIssue('WUYE-732', { ...p, summary: '【app】抄表页面的搜索需要支持按表具编号搜索' }),
    makeIssue('WUYE-733', { ...p, summary: '【抄表记录】分户仪表抄表记录页面需要支持表具编号搜索' }),
    makeIssue('WUYE-734', { summary: '【app】抄表页面样式错位' }),
    makeIssue('WUYE-735', { ...p, summary: '【app】抄表页面打不开', fixVersions: [{ id: '20262', name: 'V20261220（物业费）' }] }),
  ];
  const separate = (a, b) => B.findSamePageClusters([makeIssue('WUYE-1', { ...p, summary: a }), makeIssue('WUYE-2', { ...p, summary: b })], 4).length === 0;
  check('18 名字相近但不是同一页面的不合并', separate('【pc】账单详情金额错误', '【pc】历史账单列表排序错误') && separate('【pc】管理页面打不开', '【pc】用户管理页面打不开'));
  const groupsOf = (r) => r.groups.map((g) => g.keys.join('+')).join();
  const g = await B.groupJiraIssues(list, { projects: ['WUYE'] });
  check('18a 只合并同父单、同端、同页面、同版本的单子', groupsOf(g) === 'WUYE-731+WUYE-732,WUYE-733,WUYE-734,WUYE-735' && g.groups[0].softMerged && g.validation.ok, groupsOf(g));
  check('18b 单单模式不合并', groupsOf(await B.groupJiraIssues(list, { projects: ['WUYE'], mode: 'single' })).split(',').length === 5);
  const many = Array.from({ length: 6 }, (_, i) => makeIssue(`WUYE-74${i}`, { ...p, summary: '【app】抄表页面问题' }));
  const gm = await B.groupJiraIssues(many, { projects: ['WUYE'], targetGroupSize: 4 });
  check('18c 超过单组上限时拆开', gm.groups.map((x) => x.keys.length).join() === '4,2', groupsOf(gm));
  const cyc = [
    makeIssue('WUYE-751', { ...p, summary: '【app】抄表页面甲', issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-752' }] }),
    makeIssue('WUYE-752', { summary: '中间单', issuelinks: [{ type: 'Blocks', outward: 'blocks', outwardKey: 'WUYE-753' }] }),
    makeIssue('WUYE-753', { ...p, summary: '【app】抄表页面乙' }),
  ];
  const gc = await B.groupJiraIssues(cyc, { projects: ['WUYE'] });
  check('18d 合并会造成循环依赖时不合并', gc.groups.length === 3 && gc.validation.ok, groupsOf(gc));
}

{
  // 19. 拍板意见只要求合并 / 推送 / 回写：程序直接执行，不调用模型
  for (const [note, want] of [
    ['确认测试分支 test/V20261224\n同时前面的前置提交页提交到 test/V20261224   并回写前面三个单子的jira', true],
    ['把已有提交合并到 test/V20261224 并推送', true], ['推送并回写 jira', true],
    ['修改代码并提交到 test/V20261224', false], ['测试通过后推送', false], ['不要推送，只回写 jira', false],
    ['按页面协议判断走后端中转', false], ['提交按钮改成蓝色并推送到 test/V20261224', false], ['确认', false],
  ]) check(`19 交付类意见识别「${note.slice(0, 16)}」→ ${want}`, PR.isDeliveryOnlyNote(note) === want);
  check('19 重跑不继承保护分支', !PR.inheritRunPost({ post: { push: true, jira: true }, postResult: { commit: [{ branch: 'master', commit: 'a' }] } }, null, ['master']).branch
    && PR.inheritRunPost({ postResult: { commit: [{ branch: 'test/V1', commit: 'a' }] } }, null, ['master']).branch === 'test/V1');

  makeBaseConfig();
  const { dir, bare } = setupRepo('deliver', 'master');
  sh(dir, 'push', '-q', 'origin', 'master:refs/heads/test/V20261224');
  const wfFile = path.join(dir, '.orcha', 'workflows', 'batch-quick.json');
  fs.mkdirSync(path.dirname(wfFile), { recursive: true });
  fs.writeFileSync(wfFile, JSON.stringify(testWf, null, 2));
  mockState.issues = { 'WUYE-741': makeIssue('WUYE-741'), 'WUYE-742': makeIssue('WUYE-742') };
  const mgr = new JobManager({ makeUi: () => ({ event: () => {}, approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} }) });
  const post = { push: true, jira: true, autoBranch: false };
  const plan = await mgr.batches.planBatch({ cwd: dir, workflow: wfFile, task: '修复 WUYE-741 WUYE-742', post });
  process.env.FLAG_KEYS = 'WUYE-742';
  const st = await (await mgr.batches.startBatch({ cwd: dir, planId: plan.planId, planVersion: plan.version, workflow: wfFile, post, autoApprove: true }))._promise;
  delete process.env.FLAG_KEYS;
  const g = st.groups.find((x) => x.keys.includes('WUYE-742'));
  const runDir = path.join(dir, '.orcha', 'runs', g.runIds.at(-1));
  const draft = async (prompt, key) => ['【问题原因】', `${key} 边界错误（回归）`, '【解决方案】', '修复逻辑', '【影响范围】', '仅影响本模块', '【预防措施】', '补测试', '【备注】', '已修复'].join('\n');
  let reran = false;
  const opts = { key: 'WUYE-742', action: 'rerun', cfg: CFG.loadConfig(), draft, onRerun: async () => { reran = true; return {}; } };
  let err = '';
  try { await PR.decideFlaggedIssue(runDir, { ...opts, note: '把前置提交合并到 test/none 并推送' }); } catch (e) { err = e.message; }
  check('19 目标分支不存在：报出原因，不动仓库，仍可重新拍板', /test\/none/.test(err) && G.getCurrentBranch(dir) === 'master' && !JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')).flaggedJiraKeys[0].decided, err);
  const res = await PR.decideFlaggedIssue(runDir, { ...opts, note: '确认测试分支 test/V20261224\n同时前面的前置提交也提交到 test/V20261224 并回写前面的单子的jira' });
  const remoteFiles = sh(bare, 'ls-tree', '--name-only', 'test/V20261224');
  check('19 前面的提交一起搬到目标分支并推送，按单回写流转，不启动新任务',
    !reran && res.action === 'deliver' && /WUYE-741.txt/.test(remoteFiles) && /WUYE-742.txt/.test(remoteFiles)
    && ['WUYE-741', 'WUYE-742'].every((k) => mockState.issues[k].status === '开发联测') && mockState.issues['WUYE-742'].cause.includes('边界错误'),
    JSON.stringify([res.action, remoteFiles, mockState.issues['WUYE-741'].status, mockState.issues['WUYE-742'].status, res.delivery]));
  check('19 本地 master 上的原提交保留', sh(dir, 'log', '--format=%s', 'master').includes('WUYE-741'));
}

srv.close();
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n共通过 ${passes} 项，失败 ${fails} 项`);
if (fails) process.exit(1);
