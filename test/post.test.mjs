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
const { runPostActions, decideFlaggedIssue, effectiveRunStatus, extractDecisionContext, writeDecisionHandoffDoc, buildHandoffPayload, buildFollowUpTask, extractBaseTask, inheritRunPost, collectJiraKeys } = await import(SRC + 'postrun.js');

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
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: '修复 WUYE-1 列表分页', cfgObj: cfg() });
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

// 场景 B：master 保护分支：只本地提交，不推送；要求推送却没推上去，Jira 只回写内容、不流转状态
{
  const { dir, bare } = setupRepo('B', 'master');
  addIssue('WUYE-2');
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: 'WUYE-2', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'b2\n');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('B 本地提交', !!c.commit && !c.pushed && /保护分支/.test(c.pushSkipped || ''), c.pushSkipped || c.error);
  check('B 远端未变', sh(bare, 'rev-parse', 'master') !== c.commit);
  check('B 没推上去时 Jira 不流转状态', issues['WUYE-2'].status === '处理中', issues['WUYE-2'].status);
  check('B Jira 仍回写了内容', !!issues['WUYE-2'].comments.length, issues['WUYE-2'].comments);
}

// 场景 C：拉取冲突 → merge --abort，不推送，仓库无残留合并状态
{
  const { dir, bare } = setupRepo('C', 'feature/c');
  const other = path.join(root, 'C2'); sh(root, 'clone', '-q', '-b', 'feature/c', bare, other);
  sh(other, 'config', 'user.name', 'o'); sh(other, 'config', 'user.email', 'o@x');
  fs.writeFileSync(path.join(other, 'a.txt'), 'remote\n'); sh(other, 'commit', '-qam', 'remote'); sh(other, 'push', '-q');
  const env = mkEnv(dir, { post: { push: true, jira: false }, task: '改 a', cfgObj: {} });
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
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'd\n');
  const r = await runPostActions(env, goodDraft);
  check('D 不推送', !r.commit[0].pushed && /未推送提交/.test(r.commit[0].pushSkipped || ''), r.commit[0].pushSkipped || r.commit[0].error);
}

// 场景 E：暂存区已有清单外文件 → 不提交
{
  const { dir } = setupRepo('E', 'feature/e');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 's\n');
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'e\n');
  sh(dir, 'add', 'staged.txt');   // 本次运行前就存在、被暂存的文件，不在提交清单里
  const r = await runPostActions(env, goodDraft);
  check('E 拒绝提交', /暂存区/.test(r.commit[0].error || ''), r.commit[0].error);
}

// 场景 F：起草内容含 Jira 描述里的账号 → 不回写；不勾推送时仍本地提交
{
  const { dir, bare } = setupRepo('F', 'feature/f');
  addIssue('WUYE-3');
  const env = mkEnv(dir, { post: { jira: true }, task: 'WUYE-3', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'f\n');
  const bad = async () => (await goodDraft()).replace('仅影响列表页', '用 tester01 复现，仅影响列表页');
  const r = await runPostActions(env, bad);
  check('F 敏感拦截', /账号/.test(r.jira[0]?.error || '') && issues['WUYE-3'].cause === '', r.jira[0]?.error);
  const c = r.commit[0];
  check('F 不勾推送：本地提交不推送', !!c?.commit && !c.pushed && c.pushSkipped === '未开启拉取推送'
    && sh(dir, 'rev-parse', 'HEAD') === c.commit && sh(bare, 'rev-parse', 'feature/f') !== c.commit, JSON.stringify(c));
}

// 场景 F2：不勾推送但勾回写 → 本地提交，Jira 仍回写但不流转到推送后状态（停在已解决）
{
  const { dir, bare } = setupRepo('F2', 'feature/f2');
  addIssue('WUYE-14');
  const env = mkEnv(dir, { post: { push: false, jira: true }, task: 'WUYE-14', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'f2\n');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('F2 本地提交不推送', !!c?.commit && !c.pushed && c.pushSkipped === '未开启拉取推送' && sh(bare, 'rev-parse', 'feature/f2') !== c.commit, JSON.stringify(c));
  check('F2 Jira 已回写但不流转到开发联测', r.jira[0]?.written === true && issues['WUYE-14'].cause.includes('【问题原因】') && issues['WUYE-14'].status === '已解决',
    issues['WUYE-14'].status + ' ' + JSON.stringify(r.jira));
  check('F2 提示未开启拉取推送不流转', r.notes.some((n) => /未开启拉取推送，单子不流转/.test(n)), JSON.stringify(r.notes));
}

// 场景 UM：done-unmet 收尾（runner 传 localOnly + skipJira）→ 只本地提交，不推送不回写
{
  const { dir, bare } = setupRepo('UM', 'feature/um');
  addIssue('WUYE-15');
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: 'WUYE-15', cfgObj: cfg() });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'um\n');
  const before = reqLog.length;
  const r = await runPostActions(env, goodDraft, { localOnly: true, skipJira: true, unmetNote: '没有达到结束条件，仅做本地提交（不推送、不回写 Jira）' });
  const c = r.commit[0];
  check('UM 只本地提交不推送', !!c?.commit && !c.pushed && /done-unmet/.test(c.pushSkipped || '') && sh(bare, 'rev-parse', 'feature/um') !== c.commit, JSON.stringify(c));
  check('UM 不回写 Jira', r.jira.length === 0 && issues['WUYE-15'].status === '处理中' && !issues['WUYE-15'].cause && reqLog.length === before, JSON.stringify(r.jira));
}

// normalizePost：旧 commit 映射为 push、显式 push 优先、丢弃 commitUnmet 等旧字段
{
  const { normalizePost } = await import(SRC + 'postrun.js');
  check('normalizePost {commit:true} → push:true', JSON.stringify(normalizePost({ commit: true })) === '{"push":true,"jira":false}', JSON.stringify(normalizePost({ commit: true })));
  check('normalizePost 显式 push:false 优先于 commit', normalizePost({ push: false, commit: true }).push === false);
  check('normalizePost {} / undefined → 不推送不回写', JSON.stringify(normalizePost({})) === '{"push":false,"jira":false}' && JSON.stringify(normalizePost(undefined)) === '{"push":false,"jira":false}');
  const n = normalizePost({ commit: true, commitUnmet: true, jira: true, autoBranch: false, branch: ' feature/x ' });
  check('normalizePost 丢弃 commitUnmet/commit，保留分支选项', JSON.stringify(n) === '{"push":true,"jira":true,"autoBranch":false,"branch":"feature/x"}', JSON.stringify(n));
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
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: 'WUYE-7', cfgObj: cfg() });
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
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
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
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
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
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
  fs.writeFileSync(path.join(dir, 'pages', '[id].vue'), 'new\n');
  const r = await runPostActions(env, goodDraft);
  const committed = sh(dir, 'show', '--name-only', '--format=', 'HEAD');
  check('N 只提交 [id].vue', committed === 'pages/[id].vue' && r.commit[0].pushed, committed);
}

// 场景 O：保护分支设置被清空 → 仍按默认 master,main 保护
{
  const { dir } = setupRepo('O', 'master');
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: { commit: { protectedBranches: '' } } });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'o\n');
  const r = await runPostActions(env, goodDraft);
  check('O 清空仍保护 master', /保护分支/.test(r.commit[0].pushSkipped || ''), r.commit[0].pushSkipped || r.commit[0].error);
}

// 场景 P：子目录下的 .omc/ 也不提交
{
  const { dir } = setupRepo('P', 'feature/p');
  const env = mkEnv(dir, { post: { push: true }, task: 't', cfgObj: {} });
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

// 场景 FL1：无人值守审核未通过（done-flagged），仲裁点名部分单子需拍板 → 照常提交推送；点名单只评论不回写不流转，其余单正常回写流转
{
  const { dir } = setupRepo('FL1', 'feature/fl1');
  addIssue('WUYE-31'); addIssue('WUYE-32');
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: '修复 WUYE-31 WUYE-32', cfgObj: cfg() });
  env.flagged = [{ step: 'loop', reason: 'AI 仲裁判定需人工拍板', output: ['[[JIRA]]', 'WUYE-31 需拍板：并发排序抖动未闭环', 'WUYE-32 已修复', '[[/JIRA]]', 'ARBITER: ESCALATE'].join(String.fromCharCode(10)) }];
  fs.writeFileSync(path.join(dir, 'a.txt'), 'fl1\n');
  const r = await runPostActions(env, goodDraft);
  const c = r.commit[0];
  check('FL1 照常提交并推送', !!c.commit && c.pushed === true, c.error || c.pushSkipped);
  check('FL1 提交说明包含全部单号', sh(dir, 'log', '-1', '--format=%s') === 'WUYE-32 WUYE-31 修复 WUYE-31 WUYE-32', sh(dir, 'log', '-1', '--format=%s'));
  check('FL1 未点名单正常回写流转', issues['WUYE-32'].status === '开发联测' && issues['WUYE-32'].cause.includes('【问题原因】'), issues['WUYE-32'].status);
  check('FL1 点名单不回写不流转但有评论', issues['WUYE-31'].status === '处理中' && !issues['WUYE-31'].cause
    && issues['WUYE-31'].comments.some((b) => b.startsWith('AI 审核未通过，待人工确认') && b.includes('并发排序')), JSON.stringify(issues['WUYE-31']));
  check('FL1 结果与 post.md 记录特别注意', r.flagged?.[0]?.key === 'WUYE-31' && r.flagged[0].commented === true && r.jiraSummary.unattributed === false
    && fs.readFileSync(path.join(env.runDir, 'post.md'), 'utf8').includes('特别注意'), JSON.stringify(r.flagged));
}

// 场景 FL3：仲裁输出只能把单子升级为需拍板，不能把实现方标的未修复改成已修复
{
  const { collectJiraKeys } = await import(SRC + 'postrun.js');
  const env = { task: 'WUYE-41 WUYE-42', ctx: { steps: { impl: { output: ['[[JIRA]]', 'WUYE-41 未修复：缺少数据', 'WUYE-42 已修复', '[[/JIRA]]'].join('\n') } } },
    flagged: [{ output: ['[[JIRA]]', 'WUYE-41 已修复', 'WUYE-42 需拍板：边界未覆盖', '[[/JIRA]]'].join('\n') }] };
  const r = collectJiraKeys(env, ['WUYE']);
  check('FL3 仲裁不能覆盖未修复，只能标需拍板', r.unfixed[0]?.key === 'WUYE-41' && r.flagged[0]?.key === 'WUYE-42' && !r.keys.length, JSON.stringify(r));
}

// 场景 H：审核 holds（parseJiraHolds / ctx.jiraHolds 只降级）
{
  const { parseJiraHolds, collectJiraKeys } = await import(SRC + 'postrun.js');
  const t1 = ['[[JIRA]]', 'ABC-1 需拍板：规格冲突', '- ABC-2：未修复：双方均无法复现', 'ABC-3 已修复', '[[/JIRA]]',
    '中间文字', '[[JIRA]]', 'abc-4 需拍板：半角', 'ABC-5 需拍板：全角', 'XYZ-9 需拍板：别的项目', '[[/JIRA]]'].join('\n');
  const h1 = parseJiraHolds(t1, ['ABC']);
  check('H parseJiraHolds 多段/冒号/已修复不计', h1.map((h) => `${h.key}:${h.state}`).join() === 'ABC-1:flagged,ABC-2:unfixed,ABC-4:flagged,ABC-5:flagged'
    && h1[1].why === '双方均无法复现' && h1[3].why === '全角', JSON.stringify(h1));
  check('H parseJiraHolds 项目前缀过滤', !h1.some((h) => h.key === 'XYZ-9') && parseJiraHolds(t1, []).some((h) => h.key === 'XYZ-9'));
  const h2 = parseJiraHolds('[[JIRA]]\nABC-1 需拍板：甲\nABC-1 未修复：乙\nABC-2 未修复：丙\nABC-2 需拍板：丁\n[[/JIRA]]', ['ABC']);
  check('H parseJiraHolds 同 key 取严', h2.find((h) => h.key === 'ABC-1')?.state === 'flagged' && h2.find((h) => h.key === 'ABC-1').why === '甲'
    && h2.find((h) => h.key === 'ABC-2')?.state === 'flagged' && h2.find((h) => h.key === 'ABC-2').why === '丁', JSON.stringify(h2));

  const steps = { impl: { output: '[[JIRA]]\nABC-1 已修复\nABC-2 已修复\nABC-3 已修复\n[[/JIRA]]' } };
  const r1 = collectJiraKeys({ task: '', ctx: { steps, jiraHolds: [{ key: 'ABC-1', state: 'flagged', why: '规格冲突' }, { key: 'ABC-2', state: 'unfixed', why: '无法复现' }] } }, ['ABC']);
  check('H flagged 降级已修复单', r1.flagged.map((f) => f.key).join() === 'ABC-1' && r1.flagged[0].why === '规格冲突' && !r1.keys.includes('ABC-1'), JSON.stringify(r1));
  check('H unfixed 降级已修复单', r1.unfixed.map((u) => u.key).join() === 'ABC-2' && !r1.keys.includes('ABC-2') && r1.keys.join() === 'ABC-3', JSON.stringify(r1));
  const r2 = collectJiraKeys({ task: 'ABC-1', ctx: { steps, jiraHolds: [{ key: 'ABC-99', state: 'flagged', why: 'x' }, { key: 'ABC-98', state: 'unfixed', why: 'y' }] } }, ['ABC']);
  check('H holds 不引入新编号、不升级为已修复', !JSON.stringify(r2).includes('ABC-99') && !JSON.stringify(r2).includes('ABC-98') && r2.keys.join() === 'ABC-1,ABC-2,ABC-3', JSON.stringify(r2));
  const r3 = collectJiraKeys({ task: 'ABC-7', ctx: { steps: { impl: { output: '[[JIRA]]\nABC-7 未修复：缺数据\n[[/JIRA]]' } }, jiraHolds: [{ key: 'ABC-7', state: 'unfixed', why: '审核' }] } }, ['ABC']);
  check('H unfixed hold 不覆盖实现方未修复原因', r3.unfixed.length === 1 && r3.unfixed[0].why === '缺数据' && !r3.keys.length, JSON.stringify(r3));

  const wlEnv = { task: '', ctx: { steps, jiraHolds: [{ key: 'ABC-1', state: 'flagged', why: '规格冲突' }, { key: 'ABC-2', state: 'unfixed', why: '无法复现' }] } };
  const w = collectJiraKeys(wlEnv, ['ABC'], { whitelistKeys: ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4'] });
  check('H 白名单保留 flagged 不降 pending', w.flagged.map((f) => f.key).join() === 'ABC-1' && w.pending.length === 0 && w.unfixed.map((u) => u.key).join() === 'ABC-2'
    && w.keys.join() === 'ABC-3' && w.unreported.join() === 'ABC-4', JSON.stringify(w));
  const w2 = collectJiraKeys({ task: '', ctx: { steps, jiraHolds: [{ key: 'ABC-9', state: 'flagged', why: 'x' }] } }, ['ABC'], { whitelistKeys: ['ABC-1'] });
  check('H 白名单外 hold 被忽略', w2.flagged.length === 0 && w2.keys.join() === 'ABC-1', JSON.stringify(w2));
}

// 场景 H2：ctx.jiraHolds 点名的单端到端只评论不回写不流转
{
  const { dir } = setupRepo('H2', 'feature/h2');
  addIssue('WUYE-51'); addIssue('WUYE-52');
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: '修复 WUYE-51 WUYE-52', cfgObj: cfg() });
  env.ctx.jiraHolds = [{ key: 'WUYE-51', state: 'flagged', why: '规格冲突待业务确认' }];
  fs.writeFileSync(path.join(dir, 'a.txt'), 'h2\n');
  const r = await runPostActions(env, goodDraft);
  check('H 端到端 holds 单只评论不回写不流转', issues['WUYE-51'].status === '处理中' && !issues['WUYE-51'].cause
    && issues['WUYE-51'].comments.some((b) => b.includes('规格冲突待业务确认')) && r.flagged?.[0]?.key === 'WUYE-51', JSON.stringify(issues['WUYE-51']) + JSON.stringify(r.flagged));
  check('H 端到端 其余单正常回写流转', issues['WUYE-52'].status === '开发联测' && issues['WUYE-52'].cause.includes('【问题原因】'), issues['WUYE-52'].status);
}

// 场景 FL2：仲裁无法归属到具体单子 → 提交推送，全部单回写原因/方案/影响/预防但不流转状态，并评论待人工确认
{
  const { dir } = setupRepo('FL2', 'feature/fl2');
  addIssue('WUYE-33');
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: '修复 WUYE-33', cfgObj: cfg() });
  env.flagged = [{ step: 'loop', reason: 'AI 仲裁判定需人工拍板', output: 'ARBITER: ESCALATE' }];
  fs.writeFileSync(path.join(dir, 'a.txt'), 'fl2\n');
  const r = await runPostActions(env, goodDraft);
  const is = issues['WUYE-33'];
  check('FL2 照常提交并推送', r.commit[0]?.pushed === true, r.commit[0]?.error || r.commit[0]?.pushSkipped);
  check('FL2 回写四段原因分析但不流转', is.cause.includes('【问题原因】') && is.cause.includes('【预防措施】') && is.status === '处理中' && r.jira[0]?.noTransition === true, is.status + ' ' + JSON.stringify(r.jira));
  check('FL2 评论待人工确认', is.comments.some((b) => b.startsWith('AI 审核未通过，待人工确认')) && r.jiraSummary.unattributed === true, JSON.stringify(is.comments));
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
  const env = mkEnv(dir, { post: { push: true, jira: true }, task: 'WUYE-13', cfgObj: cfg() });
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
  const r = await runWorkflow(wf, { task: '修复 WUYE-9', cfg: cfgK, cwd: dir, ui, autoApprove: true, post: { push: true, jira: true } });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  check('K 运行成功', r.ok && run.status === 'done', r.error || run.status);
  check('K 已推送', sh(bare, 'rev-parse', 'feature/k') === sh(dir, 'rev-parse', 'HEAD'));
  check('K Jira=开发联测', issues['WUYE-9'].status === '开发联测', issues['WUYE-9'].status);
  check('K run.json post/postResult', run.post?.push === true && run.post?.commit === undefined && run.postResult?.commit?.[0]?.pushed === true, JSON.stringify(run.post) + JSON.stringify(run.postResult));
  check('K 时间线有收尾步骤', ui.ev.some(([t, d]) => t === 'step' && d.stepId === '_post') && ui.ev.some(([t, d]) => t === 'step-done' && d.stepId === '_post' && d.status === 'done'));
  check('K 产物 提交与 Jira 回写', run.artifacts.some((a) => a.title === '提交与 Jira 回写'));
  check('K 提交说明', sh(dir, 'log', '-1', '--format=%s') === 'WUYE-9 WUYE-9 列表分页错误', sh(dir, 'log', '-1', '--format=%s'));

  // dry-run：不提交、不回写、不提示
  addIssue('WUYE-10');
  const ui2 = mkUi();
  const head0 = sh(dir, 'rev-parse', 'HEAD');
  await runWorkflow(wf, { task: '修复 WUYE-10', cfg: cfgK, cwd: dir, ui: ui2, autoApprove: true, dryRun: true, post: { push: true, jira: true } });
  check('K dry-run 不执行', sh(dir, 'rev-parse', 'HEAD') === head0 && issues['WUYE-10'].status === '处理中' && !ui2.ev.some(([t, d]) => t === 'step' && d.stepId === '_post'));

  // 未勾选推送/回写：完成后一律本地提交，但不推送、不回写 Jira
  const ui3 = mkUi();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'reset\n'); sh(dir, 'commit', '-qam', 'reset');
  const remote0 = sh(bare, 'rev-parse', 'feature/k');
  const r3 = await runWorkflow(wf, { task: '修复 WUYE-10', cfg: cfgK, cwd: dir, ui: ui3, autoApprove: true });
  const run3 = JSON.parse(fs.readFileSync(path.join(r3.runDir, 'run.json'), 'utf8'));
  const c3 = run3.postResult?.commit?.[0];
  check('K 未勾选仍本地提交', r3.ok && run3.status === 'done' && !!c3?.commit && sh(dir, 'rev-parse', 'HEAD') === c3.commit && sh(dir, 'log', '-1', '--format=%s') !== 'reset',
    JSON.stringify(c3));
  check('K 未勾选不推送不回写', !c3?.pushed && c3?.pushSkipped === '未开启拉取推送' && sh(bare, 'rev-parse', 'feature/k') === remote0
    && issues['WUYE-10'].status === '处理中' && !issues['WUYE-10'].cause && JSON.stringify(run3.post) === '{"push":false,"jira":false}', JSON.stringify(run3.post));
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
  const r = await runWorkflow(wf, { task: 'jira bug 我的修复版本 V1', inputs: { dirs: [ws] }, cfg: cfgT, cwd: proj, ui, autoApprove: true, post: { push: true, jira: true } });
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
  const r = await runPostActions({ post: { push: true, jira: false }, cfg: {}, task: 't', ui, runDir, ctx: { steps: {} }, baselines: [], signal: null }, goodDraft);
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
    const r = await runWorkflow(wf, { task: `${issueKey} 列表分页错误`, cfg: cfgV, cwd: dir, ui: mkUi(), autoApprove: true, post: { push: true, jira: true } });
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

// 场景 UM2：端到端 done-unmet（有人值守选「接受现状继续」）→ 只本地提交，不推送不回写
{
  const { runWorkflow } = await import(SRC + 'runner.js');
  const arbTool = path.join(root, 'fake-arbiter-tool.mjs');
  const { dir, bare } = setupRepo('UM2', 'feature/um2');
  addIssue('WUYE-16');
  const cfgU = { ...cfg(), main: 'devtool', detected: { devtool: { path: process.execPath } }, custom: { devtool: { name: 'Dev', bins: ['node'], args: [arbTool], promptVia: 'stdin' } }, overrides: {}, defaultTimeoutMin: 2 };
  const wf = { name: 'um', steps: [
    { id: 'impl', title: '实现', role: '@main', mode: 'edit', ask: false, prompt: '{{task}}' },
    { id: 'loop', title: '审核', type: 'loop', max: 1, until: "has('review', 'VERDICT: PASS')", steps: [{ id: 'review', title: '审核', role: '@main', ask: false, prompt: 'REVIEW_FAIL' }] },
  ] };
  const ui = { ...mkUi(), choose: async () => 'a' };
  const remote0 = sh(bare, 'rev-parse', 'feature/um2');
  const r = await runWorkflow(wf, { task: 'WUYE-16 列表分页错误', cfg: cfgU, cwd: dir, ui, post: { push: true, jira: true } });
  const run = JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8'));
  const c = run.postResult?.commit?.[0];
  check('UM2 状态=done-unmet 且本地提交', run.status === 'done-unmet' && !!c?.commit && sh(dir, 'rev-parse', 'HEAD') === c.commit, JSON.stringify({ status: run.status, c }));
  check('UM2 不推送不回写', !c?.pushed && sh(bare, 'rev-parse', 'feature/um2') === remote0 && (run.postResult?.jira || []).length === 0
    && issues['WUYE-16'].status === '处理中' && !issues['WUYE-16'].cause, JSON.stringify(run.postResult?.notes));
}

// 场景 W：定时任务 post 规范化（旧 commit → push、丢弃已删除的拆单/批量字段、新建默认推送）
{
  const S = await import(SRC + 'schedule.js');
  const { HOME_DIR } = await import(SRC + 'config.js');
  for (let i = 1; i <= 8; i++) addIssue(`BATCH-${i}`, { summary: `批量缺陷 ${i}`, status: '处理中' });
  const { conf } = J.getJiraConfig(cfg('WUYE,BATCH'));
  const found = await J.searchIssues(conf, 'project = BATCH AND labels = BATCH8');
  check('W searchIssues 返回 8 条单子', found.length === 8 && found[0].key === 'BATCH-1' && found[7].key === 'BATCH-8', String(found.length));

  const dirW = path.join(root, 'sched-w');
  fs.mkdirSync(dirW, { recursive: true });
  // 旧版计划文件：post 用 commit/commitUnmet，带已删除的 splitBy/jql/batchJira 等字段
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(path.join(HOME_DIR, 'schedules.json'), JSON.stringify([{
    id: 'legacy1', name: '旧计划', cwd: dirW, workflow: 'quick', task: '修 bug', when: { kind: 'daily', time: '22:00' },
    post: { commit: true, commitUnmet: true, jira: true }, splitBy: 'jira', jql: 'project = BATCH', batchJira: true, groupMode: 'x', branchMode: 'y',
  }]));
  const legacy = S.loadSchedules().find((x) => x.id === 'legacy1');
  check('W 旧形状 post 读回为 push', JSON.stringify(legacy?.post) === '{"push":true,"jira":true}', JSON.stringify(legacy?.post));
  check('W 旧批量/拆单字段被丢弃', legacy && ['splitBy', 'jql', 'batchJira', 'groupMode', 'branchMode'].every((k) => !(k in legacy)), JSON.stringify(legacy));

  const created = S.upsertSchedule({ name: '每晚修 Bug', cwd: dirW, workflow: 'quick', task: '按 jira-fix-bug 修复问题', when: { kind: 'daily', time: '22:00' } });
  check('W 新建未给推送开关默认 push:true', created.post?.push === true && created.post?.jira === false, JSON.stringify(created.post));
  const noPush = S.upsertSchedule({ name: '只本地', cwd: dirW, workflow: 'quick', task: 't', when: { kind: 'daily', time: '22:00' }, post: { push: false, jira: true } });
  check('W 新建显式 push:false 保留', noPush.post?.push === false && noPush.post?.jira === true, JSON.stringify(noPush.post));
  const edited = S.upsertSchedule({ ...legacy, task: '改需求' });
  const persisted = JSON.parse(fs.readFileSync(path.join(HOME_DIR, 'schedules.json'), 'utf8')).find((x) => x.id === 'legacy1');
  check('W 保存后不再写回旧字段', edited.post?.push === true && !('commit' in persisted.post) && !('splitBy' in persisted) && !('jql' in persisted), JSON.stringify(persisted));
  check('W 已删除的拆单函数不再导出', S.expandScheduleTasks === undefined && S.inspectScheduleMigration === undefined);
}

// 场景 H3 + DF1-DF3：审核 PASS 带「需拍板」→ 状态 done-flagged + 准确文案；单次运行人工确认（accept / rerun / dismiss）与旧记录兼容
{
  const { runWorkflow } = await import(SRC + 'runner.js');
  const passFlagTool = path.join(root, 'fake-pass-flag-tool.mjs');
  fs.writeFileSync(passFlagTool, `
import fs from 'node:fs';
let inp = '';
process.stdin.on('data', (c) => (inp += c));
process.stdin.on('end', () => {
  if (inp.includes('REVIEW_PASS_FLAG')) {
    console.log('【P0/P1 阻断问题】\\n未发现\\n\\n【需拍板】\\n- WUYE-61 确认合同视图是否纳入修复范围\\n\\n[[JIRA]]\\nWUYE-61 需拍板：确认合同视图是否纳入修复范围\\n[[/JIRA]]\\n\\nVERDICT: PASS');
  } else {
    fs.writeFileSync('a.txt', 'fixed-61\\n');
    console.log('已修复楼层出租率。\\n[[JIRA]]\\nWUYE-61 已修复\\n[[/JIRA]]');
  }
});
`);
  const { dir, bare } = setupRepo('H3', 'feature/h3');
  addIssue('WUYE-61', { summary: '楼层出租率超过100%' });
  const cfgH3 = { ...cfg(), main: 'devtool', detected: { devtool: { path: process.execPath } }, custom: { devtool: { name: 'Dev', bins: ['node'], args: [passFlagTool], promptVia: 'stdin' } }, overrides: {}, defaultTimeoutMin: 2 };
  const wf = {
    name: 'h3',
    steps: [
      { id: 'impl', title: '实现', role: '@main', mode: 'edit', reviewedBy: 'review', ask: false, prompt: '{{task}}' },
      { id: 'loop', title: '审核', type: 'loop', max: 1, until: "has('review', 'VERDICT: PASS')", steps: [{ id: 'review', title: '审核', role: '@main', ask: false, prompt: 'REVIEW_PASS_FLAG' }] },
    ],
  };
  const r = await runWorkflow(wf, { task: 'WUYE-61 修复楼层出租率', cfg: cfgH3, cwd: dir, ui: mkUi(), autoApprove: true, post: { push: true, jira: true } });
  const runFile = path.join(r.runDir, 'run.json');
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const postMd = fs.readFileSync(path.join(r.runDir, 'post.md'), 'utf8');
  check('H3 审核 PASS 带需拍板 → 状态=done-flagged（不伪装为 done）',
    r.ok && r.status === 'done-flagged' && run.status === 'done-flagged' && run.flaggedJiraKeys?.[0]?.key === 'WUYE-61',
    JSON.stringify({ rStatus: r.status, runStatus: run.status, flagged: run.flaggedJiraKeys }));
  check('H3 Jira 评论文案区分「审核通过，但有事项待人工确认」且不回写流转',
    issues['WUYE-61'].status === '处理中' && !issues['WUYE-61'].cause
    && issues['WUYE-61'].comments.some((b) => b.startsWith('AI 审核通过，但有事项待人工确认：确认合同视图')),
    JSON.stringify(issues['WUYE-61']));
  check('H3 post.md 标题区分审核通过且含人工确认列',
    postMd.includes('AI 审核通过，有事项需人工拍板') && postMd.includes('| 待确认 |'), postMd);
  check('H3 代码已正常提交并推送', run.postResult?.commit?.[0]?.pushed === true && sh(bare, 'rev-parse', 'feature/h3') === run.postResult.commit[0].commit);

  // DF1：兼容旧记录（status='done' 但有未决 flaggedJiraKeys）+ accept 补写 Jira 并流转至推送后状态
  run.status = 'done';
  fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
  check('DF1 兼容旧记录：effectiveRunStatus 识别为 done-flagged', effectiveRunStatus(run) === 'done-flagged');

  const acc = await decideFlaggedIssue(r.runDir, {
    key: 'wuye-61',
    action: 'accept',
    note: '合同视图暂不纳入本次范围',
    cfg: cfg(),
    draft: goodDraft,
  });
  const runAfter = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const postMdAfter = fs.readFileSync(path.join(r.runDir, 'post.md'), 'utf8');
  check('DF1 accept 补写四段原因分析+备注并流转至开发联测',
    acc.ok && acc.jira?.status === '开发联测' && issues['WUYE-61'].status === '开发联测'
    && issues['WUYE-61'].cause.includes('【问题原因】')
    && issues['WUYE-61'].comments.some((b) => b.includes('合同视图暂不纳入本次范围')),
    JSON.stringify({ jira: acc.jira, issue: issues['WUYE-61'] }));
  check('DF1 accept 后记录状态恢复 done、决策落盘且 post.md 更新',
    runAfter.status === 'done' && effectiveRunStatus(runAfter) === 'done'
    && runAfter.flaggedJiraKeys[0].decided === 'accept'
    && runAfter.flaggedJiraKeys[0].decisionNote === '合同视图暂不纳入本次范围'
    && postMdAfter.includes('已认可并补写'),
    JSON.stringify({ status: runAfter.status, flagged: runAfter.flaggedJiraKeys }));
  let dupErr = '';
  try {
    await decideFlaggedIssue(r.runDir, { key: 'WUYE-61', action: 'accept', cfg: cfg(), draft: goodDraft });
  } catch (e) { dupErr = e.message; }
  check('DF1 已处理单子拒绝重复拍板', /已处理/.test(dupErr), dupErr);

  // DF1b：意见只要求回写、原任务没勾推送：不推送；已回写过的其它单不受影响
  addIssue('WUYE-63'); addIssue('WUYE-64');
  Object.assign(issues['WUYE-63'], { status: '开发联测', cause: '人工写的原因' });
  const dfb = setupRepo('DFb', 'feature/h4');
  sh(dfb.dir, 'commit', '-q', '--allow-empty', '-m', 'WUYE-64 修复');
  const dfbDir = path.join(root, 'dfb', '.orcha', 'runs', 'r');
  fs.mkdirSync(dfbDir, { recursive: true });
  fs.writeFileSync(path.join(dfbDir, 'run.json'), JSON.stringify({
    id: 'r', task: 'WUYE-63 WUYE-64', status: 'done-flagged', post: { push: false, jira: true }, ctx: { steps: {} }, flaggedJiraKeys: [{ key: 'WUYE-64', why: 'x' }],
    postResult: { commit: [{ repo: 'DFb', dir: dfb.dir, files: ['a.txt'], branch: 'feature/h4', commit: sh(dfb.dir, 'rev-parse', 'HEAD'), pushed: false }], jira: [{ key: 'WUYE-63', written: true, status: '开发联测' }], jiraSummary: { keys: ['WUYE-63'] } },
  }));
  const only = await decideFlaggedIssue(dfbDir, { key: 'WUYE-64', action: 'rerun', note: '回写 jira 即可', cfg: cfg(), draft: goodDraft });
  check('DF1b 只要求回写：不推送、停在已解决、不覆盖已写过的单', only.action === 'deliver' && issues['WUYE-64'].status === '已解决' && issues['WUYE-63'].cause === '人工写的原因' && sh(dfb.dir, 'log', '--format=%s', '@{u}..HEAD') === 'WUYE-64 修复', JSON.stringify([only.action, issues['WUYE-64'].status, issues['WUYE-63'].cause, sh(dfb.dir, 'log', '--format=%s', '@{u}..HEAD')]));

  // DF2：仅本地提交（未推送）时 accept 补写停留在「已解决」，不流转到「开发联测」
  addIssue('WUYE-62', { summary: '本地提交待确认单' });
  const df2Dir = path.join(root, 'run-df2');
  fs.mkdirSync(df2Dir, { recursive: true });
  fs.writeFileSync(path.join(df2Dir, 'changes.demo.diff'), 'diff --git a/a.txt b/a.txt\n+local-fix\n');
  fs.writeFileSync(path.join(df2Dir, 'run.json'), JSON.stringify({
    id: 'run-df2', workflow: 'quick', task: 'WUYE-62 本地修复', status: 'done-flagged',
    ctx: { steps: { impl: { output: '已修复' } } },
    flaggedJiraKeys: [{ key: 'WUYE-62', why: '待确认边界', commented: true }],
    postResult: { commit: [{ repo: 'demo', dir, files: ['a.txt'], branch: 'feature/h3', commit: 'abc12345', pushed: false }], jira: [], notes: [], flagged: [{ key: 'WUYE-62', why: '待确认边界', commented: true }] },
  }, null, 2));
  const acc2 = await decideFlaggedIssue(df2Dir, { key: 'WUYE-62', action: 'accept', note: '按本地提交确认', cfg: cfg(), draft: goodDraft });
  check('DF2 未推送提交 accept 只流转到已解决', acc2.jira?.status === '已解决' && issues['WUYE-62'].status === '已解决', JSON.stringify(acc2.jira));

  // DF3：rerun（必填校验 + 回调失败不脏状态 + 成功落盘）与 dismiss（不写 Jira、全部处理后变 done）
  addIssue('WUYE-63', { summary: '多单待拍板1' });
  addIssue('WUYE-64', { summary: '多单待拍板2' });
  const df3Dir = path.join(root, 'run-df3');
  fs.mkdirSync(df3Dir, { recursive: true });
  fs.writeFileSync(path.join(df3Dir, 'run.json'), JSON.stringify({
    id: 'run-df3', workflow: 'quick', task: '修复 WUYE-63 WUYE-64', status: 'done-flagged',
    ctx: { steps: {} },
    flaggedJiraKeys: [
      { key: 'WUYE-63', why: '确认导出列顺序', commented: true },
      { key: 'WUYE-64', why: '确认空值展示', commented: true },
    ],
    postResult: { commit: [{ repo: 'demo', dir, files: ['a.txt'], branch: 'test/V1', commit: 'deadbeef1234', pushed: true }], jira: [], notes: [] },
  }, null, 2));
  let emptyNoteErr = '';
  try { await decideFlaggedIssue(df3Dir, { key: 'WUYE-63', action: 'rerun', note: '  ' }); } catch (e) { emptyNoteErr = e.message; }
  check('DF3 rerun 缺少确认意见时拒绝', /请填写/.test(emptyNoteErr), emptyNoteErr);

  let boomErr = '';
  try {
    await decideFlaggedIssue(df3Dir, { key: 'WUYE-63', action: 'rerun', note: '按时间倒序', onRerun: async () => { throw new Error('boom'); } });
  } catch (e) { boomErr = e.message; }
  const afterBoom = JSON.parse(fs.readFileSync(path.join(df3Dir, 'run.json'), 'utf8'));
  check('DF3 rerun 启动失败时不修改原记录决策状态', boomErr === 'boom' && !afterBoom.flaggedJiraKeys[0].decided);

  let capturedTask = '';
  const rr = await decideFlaggedIssue(df3Dir, {
    key: 'WUYE-63',
    action: 'rerun',
    note: '按时间倒序导出',
    onRerun: async ({ rerunTask }) => { capturedTask = rerunTask; return { jobId: 'job-99' }; },
  });
  check('DF3 rerun 拼装增量需求并保留未处理单子的 done-flagged 状态',
    capturedTask.includes('【人工确认结论（针对 WUYE-63') && capturedTask.includes('按时间倒序导出') && capturedTask.includes('deadbeef')
    && rr.status === 'done-flagged' && rr.run.flaggedJiraKeys[0].decided === 'rerun' && rr.run.flaggedJiraKeys[0].rerunJobId === 'job-99',
    JSON.stringify({ status: rr.status, f0: rr.run.flaggedJiraKeys[0] }));

  const dm = await decideFlaggedIssue(df3Dir, { key: 'WUYE-64', action: 'dismiss', note: '已在 Jira 手工处理' });
  check('DF3 dismiss 不调用 Jira 且全部处理完后状态恢复 done',
    dm.status === 'done' && dm.run.status === 'done' && dm.run.flaggedJiraKeys[1].decided === 'dismiss'
    && issues['WUYE-64'].status === '处理中' && issues['WUYE-64'].comments.length === 0,
    JSON.stringify({ status: dm.status, f1: dm.run.flaggedJiraKeys[1] }));

  // DF4：extractDecisionContext 提取拍板详情/功能/代码文件/提交 + decision-handoff.md + 定位未定判定
  const df4RunDir = path.join(dir, '.orcha', 'runs', 'df4-run');
  fs.mkdirSync(df4RunDir, { recursive: true });
  fs.writeFileSync(path.join(df4RunDir, 'changes.backend.diff'), 'diff --git a/src/Extra.cs b/src/Extra.cs\n--- a/src/Extra.cs\n+++ b/src/Extra.cs\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/src/.omc/state/x.json b/src/.omc/state/x.json\n@@ -0,0 +1 @@\n+{}\n');
  const longQ = '楼层出租率超过100%原因说明：' + '详细分析'.repeat(600);
  const df4Run = {
    id: 'df4-run',
    workflow: 'quick',
    task: 'WUYE-73549 处理楼层出租率超过100%',
    status: 'done-flagged',
    targetBranch: 'test/V20261217',
    flaggedJiraKeys: [{ key: 'WUYE-73549', state: 'flagged', why: '楼层出租率口径需确认' }],
    postResult: {
      branch: 'test/V20261217',
      commit: [{ repo: 'backend', branch: 'test/V20261217', commit: 'abc123456789', pushed: true, files: ['src/FloorStats.cs'] }],
    },
    ctx: {
      steps: {
        locate: {
          output: [
            '### WUYE-73549',
            '- 附件要点：截图显示 2 楼出租率 140%',
            '- 线索分支：租控图页面楼层统计',
            '- 影响范围：租控图楼层汇总卡片与顶部汇总指标',
            '- 目标位置：`backend/src/FloorStats.cs:120-165`、`backend/src/SummaryCalc.cs:40-80`',
            '- 选定方案：封顶口径对齐 — 改 `backend/src/PlanOnly.cs:1-9`',
          ].join('\n'),
        },
        review: {
          output: `【需拍板】\n1. WUYE-73549 ${longQ}\n【建议】\n1. 轻微风格\nVERDICT: PASS`,
        },
      },
    },
  };
  const dc4 = extractDecisionContext(df4Run, df4RunDir);
  check('DF4 交接不含插件状态文件，「选定方案」段不并入目标位置', !dc4.codeFiles.some((f) => /\.omc|PlanOnly/.test(f.file)), JSON.stringify(dc4.codeFiles));
  const docPath = writeDecisionHandoffDoc(df4RunDir, dc4, df4Run);
  {
    const legacy = { ...df4Run, decisionContext: { ...dc4, codeFiles: [...dc4.codeFiles, { file: 'repo/src/.omc/state/y.json', lines: '' }], omcFiles: ['.omc/jira-fix-bug/WUYE-73549/T1.md', '.omc/jira-fix-bug/WUYE-1/T1.md'] } };
    const hp = buildHandoffPayload(legacy, df4RunDir, { key: 'WUYE-73549', note: 'x' });
    check('DF4 旧记录承接时过滤状态文件与其它单子的分析文档',
      !hp.codeFiles.some((f) => f.file.includes('.omc')) && JSON.stringify(hp.omcFiles) === '[".omc/jira-fix-bug/WUYE-73549/T1.md"]', JSON.stringify(hp.omcFiles));
  }
  check('DF4 extractDecisionContext 提取功能、代码文件（含行号与 diff 兜底）、提交、截断超长拍板详情',
    dc4.canSkipLocate === true && dc4.locateUnresolved === false
    && dc4.features.some((f) => f.includes('租控图'))
    && dc4.codeFiles.some((f) => f.file.includes('FloorStats.cs') && f.lines === '120-165')
    && dc4.codeFiles.some((f) => f.file.includes('Extra.cs'))
    && dc4.commits.length === 1 && dc4.items.length === 1 && dc4.items[0].question.length <= 2030
    && fs.existsSync(docPath) && fs.readFileSync(docPath, 'utf8').includes('FloorStats.cs:120-165'),
    JSON.stringify({ canSkip: dc4.canSkipLocate, features: dc4.features, files: dc4.codeFiles, qLen: dc4.items[0]?.question?.length }));

  const dcUnres = extractDecisionContext({ ...df4Run, ctx: { steps: { locate: { output: 'WUYE-73549 定位未定：命中过多' } } } }, df4RunDir);
  check('DF4 定位未定时 canSkipLocate=false 且 locateUnresolved=true',
    dcUnres.canSkipLocate === false && dcUnres.locateUnresolved === true);
  // 定位没有给出选定方案（含拍板意见不可行）时，界面、命令行承接都必须重新定位
  const handoffOf = (output) => buildHandoffPayload({ ...df4Run, ctx: { steps: { locate: { output } } } }, df4RunDir, { key: 'WUYE-73549', note: '改用新口径', skipLocate: true });
  check('DF4 没有选定方案时承接不跳过定位；「无需改接口」之类的正常方案不误判',
    ['选定方案：无（定位未定）', '**选定方案**：无', '选定方案：无（拍板意见不可行：接口不存在）', 'WUYE-73549 需拍板：拍板意见不可行（接口不存在）'].every((o) => handoffOf(o).skipLocate === false)
    && ['选定方案：无需改接口，只改 FloorStats.cs', '选定方案：最小修复 — 改 FloorStats.cs'].every((o) => handoffOf(o).skipLocate === true));

  // DF5：inheritRunPost 分支继承 + scopeKeys 多单裁剪（漏 [[JIRA]] 仍默认 fixed）+ 链式防套娃
  const inh1 = inheritRunPost({ targetBranch: 'test/V20261217', post: { push: true, jira: true } });
  const inhOff = inheritRunPost({ targetBranch: 'test/V20261217', post: { push: true, jira: true } }, { push: false, jira: false, autoBranch: false });
  check('DF5 inheritRunPost 自动继承 targetBranch，显式关闭 autoBranch 时不强加分支',
    inh1.branch === 'test/V20261217' && inh1.autoBranch === true && !inhOff.branch && inhOff.autoBranch === false,
    JSON.stringify({ inh1, inhOff }));

  const scoped = collectJiraKeys(
    { task: 'WUYE-63 WUYE-64 修复两单', ctx: { steps: { impl: { output: '只改了代码，忘了写 JIRA 段' } } } },
    ['WUYE'],
    { scopeKeys: ['WUYE-63'] },
  );
  const scopedHold = collectJiraKeys(
    { task: 'WUYE-63 WUYE-64', ctx: { steps: {}, jiraHolds: [{ key: 'WUYE-63', state: 'flagged', why: '仍需拍板' }] } },
    ['WUYE'],
    { scopeKeys: ['WUYE-63'] },
  );
  check('DF5 scopeKeys 仅裁剪目标单号、未标注默认 fixed 且支持 jiraHolds 降级',
    scoped.keys.length === 1 && scoped.keys[0] === 'WUYE-63' && scoped.unreported.length === 0
    && scopedHold.keys.length === 0 && scopedHold.flagged.length === 1 && scopedHold.flagged[0].key === 'WUYE-63',
    JSON.stringify({ scoped, scopedHold }));

  const run2 = {
    ...df4Run,
    id: 'df4-run-2',
    task: buildFollowUpTask(df4Run, '第一次拍板：参考顶部汇总', { key: 'WUYE-73549' }),
    handoff: { parentRunId: 'df4-run', key: 'WUYE-73549', decision: '第一次拍板：参考顶部汇总', commits: dc4.commits, history: [] },
  };
  const h3 = buildHandoffPayload(run2, df4RunDir, { key: 'WUYE-73549', note: '第二次微调：保留小数 2 位', skipLocate: true, implModel: 'opus' });
  const task3 = buildFollowUpTask(run2, '第二次微调：保留小数 2 位', { key: 'WUYE-73549' });
  check('DF5 链式二次承接不套娃、保留纯净 prevLocate、累计 history 与 implModel',
    extractBaseTask(run2.task) === 'WUYE-73549 处理楼层出租率超过100%'
    && (task3.match(/【增量修改意见/g) || []).length === 1
    && h3.prevLocate.includes('FloorStats.cs:120-165')
    && h3.history.length === 1 && h3.history[0].decision.includes('第一次拍板')
    && h3.implModel === 'opus' && h3.targetKeys[0] === 'WUYE-73549',
    JSON.stringify({ h3: { history: h3.history, implModel: h3.implModel, targetKeys: h3.targetKeys } }));

  // DF6：decideFlaggedIssue rerun 透传 skipLocate / implModel 并返回 handoff
  const df6Dir = path.join(dir, '.orcha', 'runs', 'df6-run');
  fs.mkdirSync(df6Dir, { recursive: true });
  fs.writeFileSync(path.join(df6Dir, 'run.json'), JSON.stringify({ ...df4Run, id: 'df6-run' }, null, 2));
  let gotHandoff = null;
  const r6 = await decideFlaggedIssue(df6Dir, {
    key: 'WUYE-73549', action: 'rerun', note: '参考顶部汇总即可', skipLocate: true, implModel: 'opus',
    onRerun: async ({ handoff }) => { gotHandoff = handoff; return { jobId: 'job-df6' }; },
  });
  check('DF6 decideFlaggedIssue rerun 生成并透传 handoff（skipLocate + implModel + prevLocate）',
    r6.ok && !!gotHandoff && gotHandoff.skipLocate === true && gotHandoff.implModel === 'opus'
    && gotHandoff.prevLocate.includes('FloorStats.cs:120-165') && r6.handoff?.parentRunId === 'df6-run',
    JSON.stringify({ got: gotHandoff && { skip: gotHandoff.skipLocate, model: gotHandoff.implModel, parent: gotHandoff.parentRunId } }));
}

srv.close();
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exitCode = fails ? 1 : 0;
