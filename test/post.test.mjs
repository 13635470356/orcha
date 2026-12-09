// 收尾动作集成测试：本地 bare 远端 + 模拟 Jira，不访问真实 Jira
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-post-'));
process.env.ORCHA_HOME = path.join(root, 'home');
const SRC = new URL('../src/', import.meta.url).href;
const G = await import(SRC + 'git.js');
const J = await import(SRC + 'jira.js');
const { runPostActions } = await import(SRC + 'postrun.js');

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`); if (!ok) fails++; };

// ── 模拟 Jira ──
const issues = {};
const reqLog = [];
const flow = { '处理中': [{ id: '11', name: '解决问题', to: { name: '已解决\r' } }], '已解决': [{ id: '21', name: '提测', to: { name: '开发联测' } }], '开发联测': [] };
let authFail = false;
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    reqLog.push(`${req.method} ${req.url.split('?')[0]}`);
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (authFail) return send(401, { err: 'no' });
    if (req.url.startsWith('/rest/api/2/search') && req.method === 'GET') {
      const u = new URL(req.url, 'http://127.0.0.1');
      const jql = u.searchParams.get('jql') || '';
      const maxR = Number(u.searchParams.get('maxResults') || 50);
      const matched = jql.includes('EMPTY_RESULT')
        ? []
        : Object.values(issues).filter((it) => !jql.includes('BATCH8') || it.key.startsWith('BATCH-')).slice(0, maxR);
      return send(200, {
        total: matched.length,
        issues: matched.map((it) => ({ key: it.key, fields: { summary: it.summary, status: { name: it.status } } })),
      });
    }
    const m = req.url.match(/^\/rest\/api\/2\/issue\/([^/?]+)(\/[a-z]+)?/);
    const is = m && issues[decodeURIComponent(m[1])];
    if (!is) return send(404, { err: 'nf' });
    const sub = m[2];
    if (!sub && req.method === 'GET') return send(200, { key: is.key, fields: { summary: is.summary, status: { name: is.status }, description: is.description, environment: '', comment: { comments: is.comments.map((b) => ({ body: b })) }, cf_cause: is.cause, cf_service: is.service } });
    if (!sub && req.method === 'PUT') { const f = JSON.parse(body).fields; is.cause = f.cf_cause; is.service = f.cf_service; return send(204); }
    if (sub === '/editmeta') return send(200, { fields: { cf_cause: {}, cf_service: {} } });
    if (sub === '/comment') { is.comments.push(JSON.parse(body).body); return send(201, {}); }
    if (sub === '/transitions' && req.method === 'GET') return send(200, { transitions: flow[is.status] });
    if (sub === '/transitions') { const t = flow[is.status].find((x) => x.id === JSON.parse(body).transition.id); is.status = t.to.name.replace(/\r/g, ''); return send(204); }
    send(400, {});
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${srv.address().port}`;
const addIssue = (key, extra = {}) => (issues[key] = { key, summary: `${key} 列表分页错误`, status: '处理中', description: '测试账号 tester01 密码 abc123', cause: '', service: '', comments: [], ...extra });

const cfg = (projects = 'WUYE') => ({ integrations: { jira: { baseUrl, user: 'u', pass: 'p', projects, causeField: 'cf_cause', serviceField: 'cf_service' } } });
const goodDraft = async () => '【问题原因】\n分页参数从 1 开始但后端从 0 开始（回归）\n【解决方案】\n改 src/list.js 的页码换算\n【影响范围】\n仅影响列表页\n【预防措施】\n增加分页边界检查\n【备注】\n修复列表分页页码偏移';
const mkUi = () => { const ev = []; return { ev, event: (t, d) => ev.push([t, d]) }; };

// 建远端 + 克隆
function setupRepo(name, branch, parent = root) {
  const bare = path.join(root, `${name}.git`); const dir = path.join(parent, name);
  sh(root, 'init', '-q', '--bare', '-b', 'master', bare);
  sh(root, 'clone', '-q', bare, dir);
  sh(dir, 'config', 'user.name', 'tester'); sh(dir, 'config', 'user.email', 't@x');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); fs.writeFileSync(path.join(dir, 'pre.txt'), 'p\n');
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'init'); sh(dir, 'push', '-q', 'origin', 'master');
  if (branch !== 'master') { sh(dir, 'checkout', '-qb', branch); sh(dir, 'push', '-q', '-u', 'origin', branch); }
  return { dir, bare };
}
function mkEnv(dir, { post, task, cfgObj }) {
  const runDir = path.join(dir, '.orcha', 'runs', 'r1'); fs.mkdirSync(runDir, { recursive: true });
  G.ensureExcluded(dir);
  return { post, cfg: cfgObj, task, ui: mkUi(), runDir, ctx: { steps: { impl: { output: '改了 a.txt' } } }, baselines: [{ dir, base: G.snapshot(dir, 'pre') }], signal: null };
}

// 场景 0：编号识别
const k0 = J.extractJiraKeys('UTF-8 修 WUYE-12 和 wuye-13，XWUYE-1，WUYE-12 重复', ['WUYE']);
check('extractJiraKeys', JSON.stringify(k0) === '["WUYE-12","WUYE-13"]', JSON.stringify(k0));
check('extractJiraKeys 无前缀', J.extractJiraKeys('WUYE-1', []).length === 0);

// 场景 A：特性分支，运行前已有改动的文件跳过，本次改动提交并推送，Jira 回写并流转到开发联测
{
  const { dir, bare } = setupRepo('A', 'feature/x');
  fs.writeFileSync(path.join(dir, 'pre.txt'), 'p-dirty-before\n');
  addIssue('WUYE-1');
  const env = mkEnv(dir, { post: { commit: true, jira: true }, task: '修复 WUYE-1 列表分页', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a2\n'); fs.writeFileSync(path.join(dir, 'new file.txt'), 'n\n');
  fs.writeFileSync(path.join(dir, 'pre.txt'), 'p-dirty-before-and-run\n');
  fs.mkdirSync(path.join(dir, '.omc'), { recursive: true }); fs.writeFileSync(path.join(dir, '.omc', 's.json'), '{}');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('A 提交文件=本次改动且排除 pre/.omc', JSON.stringify([...c.files].sort()) === '["a.txt","new file.txt"]', JSON.stringify(c.files));
  check('A pre.txt 被跳过', c.skipped.includes('pre.txt'));
  check('A 已推送', c.pushed === true, c.error || c.pushSkipped);
  check('A 远端有该提交', sh(bare, 'rev-parse', 'feature/x') === c.commit);
  check('A 提交说明', sh(dir, 'log', '-1', '--format=%s') === 'WUYE-1 WUYE-1 列表分页错误', sh(dir, 'log', '-1', '--format=%s'));
  check('A 作者是用户身份', sh(dir, 'log', '-1', '--format=%an') === 'tester');
  check('A pre.txt 仍是未提交改动', sh(dir, 'status', '--porcelain', 'pre.txt').startsWith('M'));
  const is = issues['WUYE-1'];
  check('A Jira 状态=开发联测', is.status === '开发联测', is.status + ' ' + JSON.stringify(r.jira));
  check('A 影响的服务=仓库+分支', is.service === 'A feature/x', is.service);
  check('A 原因分析写入', is.cause.includes('【问题原因】') && is.cause.includes('\r\n'));
  check('A 备注评论', is.comments.includes('修复列表分页页码偏移'));
  check('A post.md 与备份', fs.existsSync(path.join(env.runDir, 'post.md')) && fs.existsSync(path.join(env.runDir, 'jira', 'WUYE-1.cause-backup.txt')));
}

// 场景 B：master 保护分支：只本地提交，不推送；Jira 停在已解决
{
  const { dir, bare } = setupRepo('B', 'master');
  addIssue('WUYE-2');
  const env = mkEnv(dir, { post: { commit: true, jira: true }, task: 'WUYE-2', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'b2\n');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('B 本地提交', !!c.commit && !c.pushed && /保护分支/.test(c.pushSkipped || ''), c.pushSkipped || c.error);
  check('B 远端未变', sh(bare, 'rev-parse', 'master') !== c.commit);
  check('B Jira 停在已解决', issues['WUYE-2'].status === '已解决', issues['WUYE-2'].status);
}

// 场景 C：拉取冲突 → merge --abort，不推送，仓库无残留合并状态
{
  const { dir, bare } = setupRepo('C', 'feature/c');
  const other = path.join(root, 'C2'); sh(root, 'clone', '-q', '-b', 'feature/c', bare, other);
  sh(other, 'config', 'user.name', 'o'); sh(other, 'config', 'user.email', 'o@x');
  fs.writeFileSync(path.join(other, 'a.txt'), 'remote\n'); sh(other, 'commit', '-qam', 'remote'); sh(other, 'push', '-q');
  const env = mkEnv(dir, { post: { commit: true, jira: false }, task: '改 a', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('C 冲突报错且未推送', /冲突/.test(c.error || '') && !c.pushed, c.error);
  check('C 无 MERGE_HEAD', !fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD')));
  check('C 工作区干净', sh(dir, 'status', '--porcelain', '--untracked-files=no') === '');
  check('C 提交说明=需求首行', sh(dir, 'log', '-1', '--format=%s') === '改 a');
}

// 场景 D：有不是本次创建的未推送提交 → 不推送
{
  const { dir } = setupRepo('D', 'feature/d');
  fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n'); sh(dir, 'add', 'x.txt'); sh(dir, 'commit', '-qm', 'old local');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'd\n');
  const r = await runPostActions(env, goodDraft);
  check('D 不推送', !r.commit[0].pushed && /未推送提交/.test(r.commit[0].pushSkipped || ''), r.commit[0].pushSkipped || r.commit[0].error);
}

// 场景 E：暂存区已有清单外文件 → 不提交
{
  const { dir } = setupRepo('E', 'feature/e');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 's\n');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'e\n');
  sh(dir, 'add', 'staged.txt');   // 本次运行前就存在、被暂存的文件，不在提交清单里
  const r = await runPostActions(env, goodDraft);
  check('E 拒绝提交', /暂存区/.test(r.commit[0].error || ''), r.commit[0].error);
}

// 场景 F：起草内容含 Jira 描述里的账号 → 不回写；不勾提交时不提交
{
  const { dir } = setupRepo('F', 'feature/f');
  addIssue('WUYE-3');
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-3', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'f\n');
  const bad = async () => (await goodDraft()).replace('仅影响列表页', '用 tester01 复现，仅影响列表页');
  const r = await runPostActions(env, bad);
  check('F 敏感拦截', /账号/.test(r.jira[0]?.error || '') && issues['WUYE-3'].cause === '', r.jira[0]?.error);
  check('F 不勾提交时不提交', r.commit.length === 0 && sh(dir, 'log', '-1', '--format=%s') === 'init');
}

// 场景 G：起草格式错误 → 不回写
{
  const { dir } = setupRepo('G', 'feature/g');
  addIssue('WUYE-4');
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-4', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'g\n');
  const r = await runPostActions(env, async () => '随便写写');
  check('G 格式错误不回写', /格式/.test(r.jira[0]?.error || '') && issues['WUYE-4'].status === '处理中', r.jira[0]?.error);
}

// 场景 H：401 → 停止，不再继续后续编号
{
  const { dir } = setupRepo('H', 'feature/h');
  addIssue('WUYE-5'); addIssue('WUYE-6');
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-5 WUYE-6', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'h\n');
  authFail = true; const before = reqLog.length;
  const r = await runPostActions(env, goodDraft);
  authFail = false;
  check('H 401 只请求一次', reqLog.length - before === 1 && r.jira.length === 1 && /401/.test(r.jira[0].error), `${reqLog.length - before} ${JSON.stringify(r.jira)}`);
}

// 场景 I：没有代码改动 → 不提交不回写
{
  const { dir } = setupRepo('I', 'feature/i');
  addIssue('WUYE-7');
  const env = mkEnv(dir, { post: { commit: true, jira: true }, task: 'WUYE-7', cfgObj: cfg() });
  const r = await runPostActions(env, goodDraft);
  check('I 无改动', r.commit.length === 0 && issues['WUYE-7'].status === '处理中' && r.notes.some((n) => /没有/.test(n)), JSON.stringify(r.notes));
}

// 场景 J：起草耗时超过服务端 keep-alive（5s），之后的请求仍能成功
{
  const { dir } = setupRepo('J', 'feature/j');
  addIssue('WUYE-8');
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-8', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'j\n');
  const slow = async () => { await new Promise((r) => setTimeout(r, 6500)); return goodDraft(); };
  const r = await runPostActions(env, slow);
  check('J 空闲后回写成功', !r.jira[0]?.error && issues['WUYE-8'].status === '已解决', r.jira[0]?.error || issues['WUYE-8'].status);
}

// 场景 L：pre-commit hook 失败 → 报错，暂存区被撤销，改动仍在工作区
{
  const { dir } = setupRepo('L', 'feature/l');
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho hook-fail >&2\nexit 1\n');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'l\n');
  const r = await runPostActions(env, goodDraft);
  check('L hook 失败报错', /提交失败.*已撤销暂存/.test(r.commit[0].error || ''), r.commit[0].error);
  check('L 暂存区为空、改动仍在', sh(dir, 'diff', '--cached', '--name-only') === '' && sh(dir, 'diff', '--name-only') === 'a.txt');
}

// 场景 M：远端有不冲突的新提交 → pull 合并后推送成功
{
  const { dir, bare } = setupRepo('M', 'feature/m');
  const other = path.join(root, 'M2'); sh(root, 'clone', '-q', '-b', 'feature/m', bare, other);
  sh(other, 'config', 'user.name', 'o'); sh(other, 'config', 'user.email', 'o@x');
  fs.writeFileSync(path.join(other, 'b.txt'), 'remote\n'); sh(other, 'add', 'b.txt'); sh(other, 'commit', '-qm', 'remote b'); sh(other, 'push', '-q');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'm\n');
  const r = await runPostActions(env, goodDraft);
  check('M 合并后推送', r.commit[0].pushed === true && sh(bare, 'rev-parse', 'feature/m') === sh(dir, 'rev-parse', 'HEAD'), r.commit[0].error);
}

// 场景 N：文件名含通配符字符，不误提交运行前已脏的 pages/i.vue
{
  const { dir } = setupRepo('N', 'feature/n');
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(path.join(dir, 'pages', 'i.vue'), 'i\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'pages'); sh(dir, 'push', '-q');
  fs.writeFileSync(path.join(dir, 'pages', 'i.vue'), 'dirty-before\n');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'pages', '[id].vue'), 'new\n');
  const r = await runPostActions(env, goodDraft);
  const committed = sh(dir, 'show', '--name-only', '--format=', 'HEAD');
  check('N 只提交 [id].vue', committed === 'pages/[id].vue' && r.commit[0].pushed, committed);
}

// 场景 O：保护分支设置被清空 → 仍按默认 master,main 保护
{
  const { dir } = setupRepo('O', 'master');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: { commit: { protectedBranches: '' } } });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'o\n');
  const r = await runPostActions(env, goodDraft);
  check('O 清空仍保护 master', /保护分支/.test(r.commit[0].pushSkipped || ''), r.commit[0].pushSkipped || r.commit[0].error);
}

// 场景 P：子目录下的 .omc/ 也不提交
{
  const { dir } = setupRepo('P', 'feature/p');
  const env = mkEnv(dir, { post: { commit: true }, task: 't', cfgObj: {} });
  fs.mkdirSync(path.join(dir, 'sub', '.omc'), { recursive: true }); fs.writeFileSync(path.join(dir, 'sub', '.omc', 's.json'), '{}');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'p\n');
  const r = await runPostActions(env, goodDraft);
  check('P 子目录 .omc 不提交', JSON.stringify(r.commit[0].files) === '["a.txt"]', JSON.stringify(r.commit[0].files));
}

// 场景 Q：单子已在「开发联测」（返工）→ 写字段和评论，但不拉回「已解决」
{
  const { dir } = setupRepo('Q', 'feature/q');
  addIssue('WUYE-11', { status: '开发联测' });
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-11', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'q\n');
  const r = await runPostActions(env, goodDraft);
  check('Q 状态保持开发联测', !r.jira[0].error && issues['WUYE-11'].status === '开发联测' && issues['WUYE-11'].comments.length === 1, r.jira[0].error || issues['WUYE-11'].status);
}

// 场景 R：起草期间点停止 → runPostActions 抛出（由 runner 记为已停止）
{
  const { dir } = setupRepo('R', 'feature/r');
  addIssue('WUYE-12');
  const ac = new AbortController();
  const env = { ...mkEnv(dir, { post: { jira: true }, task: 'WUYE-12', cfgObj: cfg() }), signal: ac.signal };
  fs.writeFileSync(path.join(dir, 'a.txt'), 'r\n');
  let thrown = null;
  try { await runPostActions(env, async () => { ac.abort(); throw new Error('已停止'); }); } catch (e) { thrown = e; }
  check('R 停止时抛出', thrown?.message === '已停止' && issues['WUYE-12'].status === '处理中');
}

// 场景 S：回写成功但推送后流转失败 → 记录里保留"已回写"
{
  const { dir } = setupRepo('S', 'feature/s');
  addIssue('WUYE-13');
  const saved = flow['已解决']; flow['已解决'] = [];
  const env = mkEnv(dir, { post: { commit: true, jira: true }, task: 'WUYE-13', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 's\n');
  const r = await runPostActions(env, goodDraft);
  flow['已解决'] = saved;
  check('S 流转失败仍记已回写', r.jira[0].written === true && /已回写.*流转到「开发联测」失败/.test(r.jira[0].error || ''), r.jira[0].error);
}

// 敏感信息：版本号不误报，内网 IP 拦截
check('IP 版本号不误报', J.findSensitive('升级到 Node 10.2.3', '', 'K') === '');
check('IP 内网拦截', /内网 IP/.test(J.findSensitive('部署在 10.1.2.3', '', 'K')));

// 场景 K：端到端 runWorkflow（假工具），确认 post 参数、时间线步骤、产物、run.json
{
  const { runWorkflow } = await import(SRC + 'runner.js');
  const { dir, bare } = setupRepo('K', 'feature/k');
  addIssue('WUYE-9');
  const fake = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fake-tool.mjs');
  const cfgK = { ...cfg(), main: 'fake', detected: { fake: { path: process.execPath } }, custom: { fake: { name: 'Fake', bins: ['node'], args: [fake, '{{EDIT}}'], promptVia: 'stdin' } }, overrides: {}, defaultTimeoutMin: 2 };
  const wf = { name: 't', steps: [{ id: 'impl', title: '实现', type: 'agent', role: '@main', mode: 'edit', ask: false, prompt: '{{task}}' }] };
  const ui = mkUi();
  const r = await runWorkflow(wf, { task: '修复 WUYE-9', cfg: cfgK, cwd: dir, ui, autoApprove: true, post: { commit: true, jira: true } });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  check('K 运行成功', r.ok && run.status === 'done', r.error || run.status);
  check('K 已推送', sh(bare, 'rev-parse', 'feature/k') === sh(dir, 'rev-parse', 'HEAD'));
  check('K Jira=开发联测', issues['WUYE-9'].status === '开发联测', issues['WUYE-9'].status);
  check('K run.json post/postResult', run.post?.commit === true && run.postResult?.commit?.[0]?.pushed === true, JSON.stringify(run.postResult));
  check('K 时间线有收尾步骤', ui.ev.some(([t, d]) => t === 'step' && d.stepId === '_post') && ui.ev.some(([t, d]) => t === 'step-done' && d.stepId === '_post' && d.status === 'done'));
  check('K 产物 提交与 Jira 回写', run.artifacts.some((a) => a.title === '提交与 Jira 回写'));
  check('K 提交说明', sh(dir, 'log', '-1', '--format=%s') === 'WUYE-9 WUYE-9 列表分页错误', sh(dir, 'log', '-1', '--format=%s'));

  // dry-run：不提交、不回写、不提示
  addIssue('WUYE-10');
  const ui2 = mkUi();
  const head0 = sh(dir, 'rev-parse', 'HEAD');
  await runWorkflow(wf, { task: '修复 WUYE-10', cfg: cfgK, cwd: dir, ui: ui2, autoApprove: true, dryRun: true, post: { commit: true, jira: true } });
  check('K dry-run 不执行', sh(dir, 'rev-parse', 'HEAD') === head0 && issues['WUYE-10'].status === '处理中' && !ui2.ev.some(([t, d]) => t === 'step' && d.stepId === '_post'));

  // 未勾选：不执行
  const ui3 = mkUi();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'reset\n'); sh(dir, 'commit', '-qam', 'reset');
  await runWorkflow(wf, { task: '修复 WUYE-10', cfg: cfgK, cwd: dir, ui: ui3, autoApprove: true });
  check('K 未勾选不执行', sh(dir, 'log', '-1', '--format=%s') === 'reset' && issues['WUYE-10'].status === '处理中');
}

// 编号收集：需求 + [[JIRA]] 清单，未修复排除，后面步骤覆盖前面的标注
{
  const { collectJiraKeys } = await import(SRC + 'postrun.js');
  const env = { task: '修 WUYE-30', ctx: { steps: {
    impl: { output: '[[JIRA]]\nWUYE-31 已修复\n- WUYE-32：未修复：缺数据\n| WUYE-33 | 未修复 | 待定 |\nABC-1 已修复\n[[/JIRA]]' },
    fix: { output: '[[JIRA]]\nWUYE-33 已修复\nWUYE-30 未修复：不是 bug\n[[/JIRA]]' } } } };
  const r = collectJiraKeys(env, ['WUYE']);
  check('collectJiraKeys 已修复', JSON.stringify(r.keys) === '["WUYE-31","WUYE-33"]', JSON.stringify(r));
  check('collectJiraKeys 未修复', r.unfixed.map((u) => u.key).join() === 'WUYE-30,WUYE-32' && r.unfixed[1].why === '缺数据', JSON.stringify(r.unfixed));
  check('collectJiraKeys 无清单', JSON.stringify(collectJiraKeys({ task: 'WUYE-1', ctx: { steps: {} } }, ['WUYE']).keys) === '["WUYE-1"]');
}

// 场景 T：代码目录本身不是仓库，子仓库惰性记录；运行中切分支；编号来自 [[JIRA]] 清单
{
  const { runWorkflow } = await import(SRC + 'runner.js');
  const ws = path.join(root, 'wsT'), proj = path.join(root, 'projT'), logDir = path.join(root, 'logT');
  for (const d of [ws, proj, logDir]) fs.mkdirSync(d, { recursive: true });
  const r1 = setupRepo('T1', 'feature/t', path.join(ws, 'workSpace'));
  const r2 = setupRepo('T2', 'feature/t', path.join(ws, 'workSpace'));
  fs.writeFileSync(path.join(r1.dir, 'pre.txt'), 'dirty-before\n');
  addIssue('WUYE-20'); addIssue('WUYE-21');
  process.env.FAKE_REPO = r1.dir; process.env.FAKE_LOG_DIR = logDir;
  const fake = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fake-tool-nested.mjs');
  const cfgT = { ...cfg(), main: 'fake', detected: { fake: { path: process.execPath } }, custom: { fake: { name: 'Fake', bins: ['node'], args: [fake, '{{EDIT}}'], promptVia: 'stdin' } }, overrides: {}, defaultTimeoutMin: 2 };
  const wf = { name: 't', steps: [{ id: 'impl', title: '实现', type: 'agent', role: '@main', mode: 'edit', ask: false, prompt: '{{task}}' }] };
  const ui = mkUi();
  const r = await runWorkflow(wf, { task: 'jira bug 我的修复版本 V1', inputs: { dirs: [ws] }, cfg: cfgT, cwd: proj, ui, autoApprove: true, post: { commit: true, jira: true } });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const c = run.postResult?.commit || [];
  const implPrompt = fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).find((t) => !t.includes('起草修复说明')) || '';
  check('T 子仓库惰性记录', run.baselines.length === 2 && run.baselines.every((b) => b.lazy), JSON.stringify(run.baselines.map((b) => b.name)));
  check('T 提示词含收尾规则和子仓库运行前改动', implPrompt.includes('【完成后的收尾】') && implPrompt.includes('[[JIRA]]') && /子仓库 .*T1[\s\S]*pre\.txt/.test(implPrompt));
  check('T 只提交有改动的仓库', c.length === 1 && c[0].repo === 'T1' && JSON.stringify(c[0].files) === '["a.txt"]' && c[0].skipped.includes('pre.txt'), JSON.stringify(c));
  check('T 切分支后提交并推送到新分支', c[0]?.branch === 'test/V1' && c[0]?.pushed === true && sh(r1.bare, 'rev-parse', 'test/V1') === c[0].commit, c[0]?.error || c[0]?.pushSkipped);
  check('T 提示切换了分支', run.postResult.notes.some((n) => /切换了分支/.test(n)), JSON.stringify(run.postResult.notes));
  check('T 提交说明只含已修复编号', sh(r1.dir, 'log', '-1', '--format=%s') === 'WUYE-20 WUYE-20 列表分页错误', sh(r1.dir, 'log', '-1', '--format=%s'));
  check('T 已修复单子回写并流转', issues['WUYE-20'].status === '开发联测' && issues['WUYE-20'].service === 'T1 test/V1', `${issues['WUYE-20'].status} ${issues['WUYE-20'].service} ${JSON.stringify(run.postResult.jira)}`);
  check('T 未修复单子不动', issues['WUYE-21'].status === '处理中' && issues['WUYE-21'].cause === '');
  check('T 未改动的仓库不提交', sh(r2.dir, 'log', '-1', '--format=%s') === 'init');
  const diffFile = path.join(r.runDir, 'changes.T1.diff');
  check('T 代码变更不含运行前改动', fs.existsSync(diffFile) && fs.readFileSync(diffFile, 'utf8').includes('a.txt') && !fs.readFileSync(diffFile, 'utf8').includes('pre.txt') && !fs.existsSync(path.join(r.runDir, 'changes.T2.diff')));
  check('T 收尾步骤正常', ui.ev.some(([t, d]) => t === 'step-done' && d.stepId === '_post' && d.status === 'done'));
  check('T pre.txt 仍未提交', sh(r1.dir, 'status', '--porcelain', 'pre.txt').startsWith('M'));
}

// 场景 U：勾选了提交但哪里都没有仓库 → 收尾步骤标红
{
  const proj = path.join(root, 'projU'); fs.mkdirSync(proj);
  const ui = mkUi();
  const runDir = path.join(proj, 'run'); fs.mkdirSync(runDir);
  const r = await runPostActions({ post: { commit: true, jira: false }, cfg: {}, task: 't', ui, runDir, ctx: { steps: {} }, baselines: [], signal: null }, goodDraft);
  check('U 没有仓库标为未完成', r.incomplete === true && r.notes.some((n) => /没有 git 仓库/.test(n)), JSON.stringify(r));
}

// 场景 V（T2.2 + C-4 规则）：done-arbitrated（AI 拍板）无论 quick 还是 team，完成后均执行完整提交、推送和 Jira 回写
{
  const { runWorkflow } = await import(SRC + 'runner.js');
  const arbTool = path.join(root, 'fake-arbiter-tool.mjs');
  fs.writeFileSync(arbTool, `
import fs from 'node:fs';
let inp = '';
process.stdin.on('data', (c) => (inp += c));
process.stdin.on('end', () => {
  if (inp.includes('起草修复说明')) {
    console.log('【问题原因】\\n页码换算错误（回归）\\n【解决方案】\\n修改 a.txt\\n【影响范围】\\n仅影响列表页\\n【预防措施】\\n增加边界检查\\n【备注】\\n修复页码偏移');
  } else if (inp.includes('你是独立仲裁者')) {
    console.log('1. 条目：ACCEPT 风险可控\\nARBITER: APPROVE_WITH_RISKS');
  } else if (inp.includes('REVIEW_FAIL')) {
    console.log('【P0/P1 阻断问题】\\n1. P1 列表排序抖动\\nVERDICT: FAIL');
  } else {
    fs.writeFileSync('a.txt', 'fixed by arbitrated run\\n');
    console.log('已完成修改 a.txt');
  }
});
`);
  for (const wfName of ['quick', 'team']) {
    const { dir, bare } = setupRepo(`V_${wfName}`, `feature/v-${wfName}`);
    const issueKey = wfName === 'quick' ? 'WUYE-901' : 'WUYE-902';
    addIssue(issueKey);
    const cfgV = {
      ...cfg(),
      main: 'devtool',
      detected: { devtool: { path: process.execPath }, revtool: { path: process.execPath } },
      custom: {
        devtool: { name: 'Dev', bins: ['node'], args: [arbTool], promptVia: 'stdin' },
        revtool: { name: 'Rev', bins: ['node'], args: [arbTool], promptVia: 'stdin' },
      },
      overrides: {},
      defaultTimeoutMin: 2,
    };
    const wf = {
      name: wfName,
      roles: { main: 'devtool', dev: 'devtool', reviewer: 'revtool' },
      steps: [
        { id: 'impl', title: '实现', role: 'dev', mode: 'edit', ask: false, prompt: '{{task}}' },
        {
          id: 'loop', title: '审核', type: 'loop', max: 1, until: "has('review', 'VERDICT: PASS')",
          steps: [{ id: 'review', title: '审核', role: 'reviewer', ask: false, prompt: 'REVIEW_FAIL' }],
        },
      ],
    };
    const r = await runWorkflow(wf, { task: `${issueKey} 列表分页错误`, cfg: cfgV, cwd: dir, ui: mkUi(), autoApprove: true, post: { commit: true, jira: true } });
    const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
    const c = run.postResult?.commit?.[0];
    check(`V(${wfName}) AI拍板状态=done-arbitrated 且完整提交推送`,
      r.ok && run.status === 'done-arbitrated' && c?.pushed === true && sh(bare, 'rev-parse', `feature/v-${wfName}`) === c?.commit,
      JSON.stringify({ status: run.status, commit: c }));
    check(`V(${wfName}) AI拍板回写 Jira 并流转开发联测`,
      issues[issueKey].status === '开发联测' && issues[issueKey].cause.includes('【问题原因】'),
      `${issues[issueKey].status} ${JSON.stringify(run.postResult?.jira)}`);
  }
}

// 场景 W：T4.1 一单一 run（searchIssues + expandScheduleTasks + upsertSchedule）
{
  const S = await import(SRC + 'schedule.js');
  for (let i = 1; i <= 8; i++) addIssue(`BATCH-${i}`, { summary: `批量缺陷 ${i}`, status: '处理中' });
  const { conf } = J.getJiraConfig(cfg('WUYE,BATCH'));
  const found = await J.searchIssues(conf, 'project = BATCH AND labels = BATCH8');
  check('W T4.1 searchIssues 返回 8 条单子', found.length === 8 && found[0].key === 'BATCH-1' && found[7].key === 'BATCH-8', String(found.length));

  const dirW = path.join(root, 'sched-w');
  fs.mkdirSync(dirW, { recursive: true });
  let jqlErr = '';
  try {
    S.upsertSchedule({ name: 'bad', cwd: dirW, workflow: 'quick', task: '修复 bug', splitBy: 'jira', jql: '', when: { kind: 'daily', time: '09:00' } });
  } catch (e) { jqlErr = e.message; }
  check('W T4.1 splitBy=jira 缺少 JQL 时拦截', jqlErr.includes('JQL'), jqlErr);

  const saved = S.upsertSchedule({
    name: '每晚修 Bug', cwd: dirW, workflow: 'quick', task: '按 jira-fix-bug 修复问题',
    splitBy: 'jira', jql: 'project = BATCH AND labels = BATCH8', when: { kind: 'daily', time: '22:00' },
  });
  check('W T4.1 计划持久化 splitBy 与 jql', saved.splitBy === 'jira' && saved.jql.includes('BATCH8'));

  const logs = [];
  const expanded = await S.expandScheduleTasks(saved, cfg('WUYE,BATCH'), { onLog: (lvl, msg) => logs.push({ lvl, msg }) });
  check('W T4.1 8 单批次展开为 8 个独立子任务且带单号约束',
    expanded.length === 8
    && expanded.every((it, idx) => it.issueKey === `BATCH-${idx + 1}` && it.task.includes(`本次只处理 BATCH-${idx + 1}（批量缺陷 ${idx + 1}）`) && it.scheduleName.includes(`BATCH-${idx + 1}`)),
    JSON.stringify({ count: expanded.length, first: expanded[0] }));

  const emptyExpanded = await S.expandScheduleTasks({ ...saved, jql: 'EMPTY_RESULT' }, cfg('WUYE,BATCH'));
  check('W T4.1 JQL 返回 0 单时不启动运行', emptyExpanded.length === 0);
}

srv.close();
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exitCode = fails ? 1 : 0;
