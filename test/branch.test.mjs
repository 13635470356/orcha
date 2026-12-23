// 分支预检（src/branch-preflight.js）行为验证：需求文字里的分支解析 + 逐仓库检查/切换。零第三方依赖，用真实 git 与本地 bare 远端
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-branch-'));
process.env.ORCHA_HOME = path.join(root, 'home');
fs.mkdirSync(process.env.ORCHA_HOME, { recursive: true });
const SRC = new URL('../src/', import.meta.url).href;
const G = await import(SRC + 'git.js');
const BP = await import(SRC + 'branch-preflight.js');

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let fails = 0;
let passes = 0;
const check = (name, ok, extra = '') => {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && extra ? ' :: ' + extra : ''}`);
};
const write = (dir, f, s) => fs.writeFileSync(path.join(dir, f), s);
const commit = (dir, f, s) => { write(dir, f, s); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', `改 ${f}`); return sh(dir, 'rev-parse', 'HEAD'); };

/** 建一个 bare 远端 + 工作克隆（停在 master）；branches 为远端额外分支，每个分支比 master 多一个提交 */
function makeRepo(group, name, branches = []) {
  const bare = path.join(root, group, 'remote', `${name}.git`);
  const dir = path.join(root, group, 'code', name);
  const seed = path.join(root, group, 'seed', name);
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(seed, { recursive: true });
  sh(bare, 'init', '-q', '--bare', '-b', 'master');
  sh(seed, 'init', '-q', '-b', 'master');
  for (const [k, v] of [['user.name', 'u'], ['user.email', 'u@x'], ['core.autocrlf', 'false']]) sh(seed, 'config', k, v);
  commit(seed, 'a.txt', 'base\n');
  sh(seed, 'remote', 'add', 'origin', bare);
  sh(seed, 'push', '-q', 'origin', 'master');
  for (const b of branches) {
    sh(seed, 'checkout', '-q', '-b', b, 'master');
    commit(seed, 'b.txt', `${b}\n`);
    sh(seed, 'push', '-q', 'origin', b);
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  sh(path.dirname(dir), 'clone', '-q', bare, name);
  for (const [k, v] of [['user.name', 'u'], ['user.email', 'u@x'], ['core.autocrlf', 'false']]) sh(dir, 'config', k, v);
  const id = G.getRepoIdentity(dir);
  return { dir: id.root, seed, bare, repo: { id: id.id, name, dir: id.root } };
}
const only = (r) => Object.values(r.repos)[0];

// ── 1. 需求文字解析 ──
{
  const repos = ['nova-pms', '3-nova-app'];
  const p = (t) => BP.parseTaskBranches(t, repos);
  const real = p('我的 jira bug  修复的分支  V20261224\n代码修改分支  test/V20261224');
  check('P1 定时任务真实写法：版本号不当成分支', real.branch === 'test/V20261224' && !real.conflicts.length, JSON.stringify(real));
  for (const [t, want] of [
    ['在test/V20261215分支修复；', 'test/V20261215'],
    ['修复分支：test/V20261224', 'test/V20261224'],
    ['分支：test/V20261215。其它说明', 'test/V20261215'],
    ['请在 `origin/test/V20261215` 分支上修改', 'test/V20261215'],
    ['分支：develop', 'develop'],
  ]) check(`P1 识别「${t}」`, p(t).branch === want, JSON.stringify(p(t)));
  for (const t of [
    '修复 WUYE-1 的空指针', '参考分支 feature/old 的写法', '该问题已合入分支 test/V20261215，仍复现',
    '基于分支 release/1.0 的写法', '不要在 test/V1 分支修改', '在 test/V20261215 分支没有问题',
    '接口地址 分支：http://a.b/c', '分支机构：总部/分部',
  ]) { const r = p(t); check(`P1 不误判「${t}」`, !r.branch && !Object.keys(r.perRepo).length && !r.conflicts.length, JSON.stringify(r)); }
  const c = p('修复分支：test/V1\n代码修改分支 test/V2');
  check('P1 写了两个不同的分支 → 冲突，不挑一个', !c.branch && c.conflicts.length === 1 && /test\/V1/.test(c.conflicts[0]) && /test\/V2/.test(c.conflicts[0]), JSON.stringify(c));
  const m = p('分支：test/V1\nnova-pms: test/V2\n3-nova-app 仓库的分支：feature/app');
  check('P1 按仓库指定，与通用分支并存', m.branch === 'test/V1' && m.perRepo['nova-pms'] === 'test/V2' && m.perRepo['3-nova-app'] === 'feature/app' && !m.conflicts.length, JSON.stringify(m));
  const f = p('nova-pms: src/views/order.vue 报错');
  check('P1 仓库名后面跟文件路径不当成分支', !Object.keys(f.perRepo).length, JSON.stringify(f));
  const u = p('nova-pmss 的分支：test/V2');
  check('P1 仓库名写错 → 不把该分支套到所有仓库', !u.branch && u.conflicts.length === 1 && /nova-pmss/.test(u.conflicts[0]), JSON.stringify(u));
}

// ── 2. 版本一致性 ──
{
  check('P2 分支与修复版本一致/不一致/无版本', !BP.versionMismatch('test/V20261215', ['V20261215（宿舍收费）']) && BP.versionMismatch('test/V20261224', ['V20261215（宿舍收费）'])
    && !BP.versionMismatch('feature/x', ['V20261215']) && !BP.versionMismatch('test/V20261215', []));
}

// ── 3. 逐仓库预检 ──
{
  check('P3 需求没写分支 → null，不碰仓库', await BP.prepareTaskBranches({ repos: [makeRepo('none', 'r').repo], task: '修个 bug', post: {} }) === null);

  const a = makeRepo('mix', 'nova-pms', ['test/V1']);
  const b = makeRepo('mix', '3-nova-app', ['test/V1-app']);
  const r = await BP.prepareTaskBranches({ repos: [a.repo, b.repo], task: '分支：test/V1', post: {} });
  const ra = r.repos[a.repo.id]; const rb = r.repos[b.repo.id];
  check('P3 有该分支的仓库自动切换并跟踪远端', ra.status === 'ready' && ra.switched && ra.fromBranch === 'master' && G.getCurrentBranch(a.dir) === 'test/V1' && fs.existsSync(path.join(a.dir, 'b.txt')), JSON.stringify(ra));
  check('P3 没有该分支的仓库不新建、不切换，给出相近分支', rb.status === 'unavailable' && rb.code === 'missing' && rb.candidates.includes('test/V1-app') && G.getCurrentBranch(b.dir) === 'master' && !G.hasLocalBranch(b.dir, 'test/V1'), JSON.stringify(rb));
  check('P3 部分可用不算整体拦截', r.blocked === '');

  const all = await BP.prepareTaskBranches({ repos: [b.repo], task: '分支：test/V9', post: {} });
  check('P3 所有仓库都没有 → blocked 并写明分支', /test\/V9/.test(all.blocked), all.blocked);
  const conf = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1\n分支：test/V2', post: {} });
  check('P3 分支互相矛盾 → blocked', /test\/V2/.test(conf.blocked));
  const ver = await BP.prepareTaskBranches({ repos: [a.repo], task: '修复的版本 V20261224\n分支：test/V20261215', post: {} });
  check('P3 版本与分支对不上 → blocked', /V20261224/.test(ver.blocked), ver.blocked);

  const opt = await BP.prepareTaskBranches({ repos: [b.repo], task: '修 bug', post: { branch: 'feature/new' } });
  check('P3 收尾选项里显式填的新分支 → create，沿用按需新建', only(opt).status === 'create' && opt.source === 'option' && !opt.blocked && G.getCurrentBranch(b.dir) === 'master', JSON.stringify(opt));
}
{
  const a = makeRepo('behind', 'r', ['test/V1']);
  sh(a.dir, 'switch', '-q', 'test/V1');
  sh(a.dir, 'switch', '-q', 'master');
  const newer = commit(a.seed, 'c.txt', 'new\n');
  sh(a.seed, 'push', '-q', 'origin', 'test/V1');
  write(a.dir, 'a.txt', '我的未提交改动\n');
  const ro = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {}, readOnly: true });
  check('P4 只读检查不切分支', only(ro).status === 'ready' && G.getCurrentBranch(a.dir) === 'master', JSON.stringify(ro));
  const r = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {} });
  check('P4 本地落后 → 快进到远端最新，不冲突的未提交改动原样保留', only(r).status === 'ready' && sh(a.dir, 'rev-parse', 'HEAD') === newer && fs.readFileSync(path.join(a.dir, 'a.txt'), 'utf8') === '我的未提交改动\n', JSON.stringify(r));

  commit(a.dir, 'd.txt', 'local\n');
  const ahead = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {} });
  check('P4 本地领先 → 可用但提醒', only(ahead).status === 'ready' && /1 个未推送/.test(only(ahead).warning), JSON.stringify(ahead));
  const localHead = sh(a.dir, 'rev-parse', 'HEAD');
  sh(a.dir, 'switch', '-q', 'master');
  commit(a.seed, 'e.txt', 'remote\n');
  sh(a.seed, 'push', '-q', 'origin', 'test/V1');
  const dv = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {} });
  check('P4 分叉 → 不可用，停在原分支，不动本地提交', only(dv).code === 'diverged' && !!dv.blocked && G.getCurrentBranch(a.dir) === 'master' && sh(a.dir, 'rev-parse', 'test/V1') === localHead, JSON.stringify(dv));
}
{
  const a = makeRepo('dirty', 'r', ['test/V1']);
  write(a.dir, 'b.txt', '与目标分支冲突的未跟踪文件\n');
  const r = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {} });
  check('P5 未提交改动会被覆盖 → 不可用，文件原样', only(r).code === 'switch-failed' && G.getCurrentBranch(a.dir) === 'master' && /冲突的未跟踪/.test(fs.readFileSync(path.join(a.dir, 'b.txt'), 'utf8')), JSON.stringify(r));

  const d = makeRepo('ffdirty', 'r', ['test/V1']);
  sh(d.dir, 'switch', '-q', 'test/V1');
  sh(d.dir, 'switch', '-q', 'master');
  commit(d.seed, 'f.txt', 'remote\n');
  sh(d.seed, 'push', '-q', 'origin', 'test/V1');
  write(d.dir, 'f.txt', '本地未跟踪\n');
  const r2 = await BP.prepareTaskBranches({ repos: [d.repo], task: '分支：test/V1', post: {} });
  check('P5 切换后快进失败 → 切回原分支', only(r2).code === 'ff-failed' && G.getCurrentBranch(d.dir) === 'master' && fs.readFileSync(path.join(d.dir, 'f.txt'), 'utf8') === '本地未跟踪\n', JSON.stringify(r2));

  const o = makeRepo('offline', 'r', ['test/V1']);
  sh(o.dir, 'remote', 'set-url', 'origin', path.join(root, 'nowhere.git'));
  const r3 = await BP.prepareTaskBranches({ repos: [o.repo], task: '分支：test/V1', post: {} });
  check('P5 远端访问失败 → 不可用，不凭旧记录切换', only(r3).code === 'remote-failed' && G.getCurrentBranch(o.dir) === 'master', JSON.stringify(r3));

  const l = makeRepo('local', 'r');
  sh(l.dir, 'remote', 'remove', 'origin');
  sh(l.dir, 'branch', 'test/V1');
  const r4 = await BP.prepareTaskBranches({ repos: [l.repo], task: '分支：test/V1', post: {} });
  check('P5 没有远端 → 只看本地分支', only(r4).status === 'ready' && G.getCurrentBranch(l.dir) === 'test/V1', JSON.stringify(r4));

  const h = makeRepo('detached', 'r', ['test/V1']);
  sh(h.dir, 'switch', '-q', '--detach');
  commit(h.dir, 'x.txt', 'x\n');
  const hh = sh(h.dir, 'rev-parse', 'HEAD');
  const r5 = await BP.prepareTaskBranches({ repos: [h.repo], task: '分支：test/V1', post: {} });
  check('P5 分离 HEAD 上有无分支引用的提交 → 不切走', only(r5).code === 'detached' && sh(h.dir, 'rev-parse', 'HEAD') === hh, JSON.stringify(r5));
}
// ── 4. 拍板意见里补指定分支 ──
{
  const a = makeRepo('extra', 'nova-pms', ['test/V1']);
  const b = makeRepo('extra', '3-nova-app', ['test/V2']);
  const first = await BP.prepareTaskBranches({ repos: [a.repo, b.repo], task: '分支：test/V1', post: {} });
  const r = await BP.prepareTaskBranches({ repos: [a.repo, b.repo], task: '分支：test/V1', post: {}, extraText: '3-nova-app: test/V2', only: [b.repo.id], prev: first });
  check('P6 意见里按仓库改分支：只重查该仓库，其余沿用', r.repos[b.repo.id].status === 'ready' && r.repos[a.repo.id].status === 'ready' && G.getCurrentBranch(b.dir) === 'test/V2' && r.perRepo['3-nova-app'] === 'test/V2', JSON.stringify(r));
}

// ── 5. 单次运行接入 ──
const RN = await import(SRC + 'runner.js');
const fakeCli = path.join(root, 'fake.mjs');
const fakeLog = path.join(root, 'fake.log');
// 假 CLI：按提示词里的「步骤:xxx」取 FAKE_PLAN 里对应的输出和要写的文件
fs.writeFileSync(fakeCli, `
import fs from 'node:fs';
let prompt = '';
process.stdin.on('data', (c) => (prompt += c));
process.stdin.on('end', () => {
  const id = (prompt.match(/步骤:(\\w+)/) || [])[1] || '';
  const args = process.argv.slice(2);
  const si = args.indexOf('--settings');
  fs.appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify({ id, prompt, settings: si >= 0 ? JSON.parse(fs.readFileSync(args[si + 1], 'utf8')) : null }) + '\\n');
  const p = JSON.parse(process.env.FAKE_PLAN || '{}')[id] || {};
  for (const [f, s] of Object.entries(p.write || {})) fs.writeFileSync(f, s);
  if (p.fail) { process.stderr.write('模拟失败'); process.exit(1); }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: p.out || 'ok' }));
});
`);
const cfg = {
  main: 'fake', detected: { fake: { path: process.execPath } }, integrations: { jira: { projects: 'WUYE' } }, commit: { protectedBranches: 'master,main' },
  custom: { fake: { name: 'Fake', args: [fakeCli], stream: 'claude-json', promptVia: 'stdin', leanArgs: ['--settings', '{{LEAN_SETTINGS}}'] } },
};
const wf = {
  name: 'q', lean: true, maxToolOutput: 12000,
  steps: [
    { id: 'locate', type: 'agent', mode: 'edit', docsOnly: true, repoGate: true, when: '!handoff || !handoff.skipLocate', prompt: '步骤:locate\n{{task}}' },
    { id: 'impl', type: 'agent', mode: 'edit', reviewedBy: 'review', prompt: '步骤:impl\n{{steps.locate.output}}\n{{task}}' },
    { id: 'loop', type: 'loop', max: 2, until: "has('review', 'VERDICT: PASS')", steps: [
      { id: 'review', type: 'agent', skipWhenNoDiff: true, prompt: '步骤:review {{diff}}' },
    ] },
  ],
};
const events = [];
const ui = { event: (type, d) => events.push({ type, ...d }), approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => true, choose: async ({ options }) => options.at(-1).key, pickFile: async () => null, interactive: async () => 0, defer: async () => {} };
const calls = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function run(group, task, plan, opts = {}) {
  fs.rmSync(fakeLog, { force: true });
  process.env.FAKE_PLAN = JSON.stringify(plan);
  const cwd = path.join(root, group, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const r = await RN.runWorkflow(opts.wf || wf, { task, inputs: { dirs: [path.join(root, group, 'code')] }, cfg, cwd, ui, autoApprove: true, post: { push: true, autoBranch: false }, ...opts });
  return { ...r, ids: calls().map((c) => c.id), run: JSON.parse(fs.readFileSync(path.join(r.runDir, 'run.json'), 'utf8')) };
}
const twoRepos = (g) => {
  const a = makeRepo(g, 'nova-pms', ['test/V1']);
  const b = makeRepo(g, '3-nova-app', ['test/V2']);
  return { a, b, in: (r, f) => path.join(r.dir, f) };
};
const jira = (...l) => `[[JIRA]]\n${l.join('\n')}\n[[/JIRA]]`;
const reposBlock = (...l) => `[[REPOS]]\n${l.join('\n')}\n[[/REPOS]]`;
{
  const t = twoRepos('w1');
  const r = await run('w1', 'WUYE-1 修复\n分支：test/V9', {});
  check('W1 所有仓库都没有该分支 → 不调用模型，待人工处理并写明原因', r.status === 'awaiting-approval' && !r.ids.length && /test\/V9/.test(r.error) && !!r.branchBlocked && G.getCurrentBranch(t.a.dir) === 'master', JSON.stringify(r).slice(0, 600));
  // 补好分支后从原记录继续
  sh(t.a.seed, 'push', '-q', 'origin', 'test/V1:test/V9');
  const r2 = await run('w1', 'WUYE-1 修复\n分支：test/V9', { locate: { out: reposBlock('WUYE-1: nova-pms') }, impl: { out: jira('WUYE-1 已修复'), write: { [t.in(t.a, 'x.txt')]: 'x' } }, review: { out: 'VERDICT: PASS' } }, { resume: { runId: path.basename(r.runDir) } });
  check('W1 补好分支后续跑：重新检查并正常提交推送', r2.ok && r2.postResult?.commit?.[0]?.branch === 'test/V9' && r2.postResult.commit[0].pushed === true, JSON.stringify(r2.postResult || r2.error));
  check('W1 超长工具输出上限写进精简设置', calls().every((c) => c.settings?.bashOutputMaxChars === 12000), JSON.stringify(calls().map((c) => c.settings)));
}
{
  const t = twoRepos('w2');
  const r = await run('w2', 'WUYE-1 修复\n分支：test/V1', { locate: { out: reposBlock('WUYE-1: 3-nova-app') } });
  check('W2 定位后发现要改的仓库不可用 → 实现前停下', r.status === 'awaiting-approval' && r.ids.join() === 'locate' && /3-nova-app/.test(r.error) && r.run.next === 'impl', JSON.stringify({ ids: r.ids, e: r.error, n: r.run.next }));
  const again = await run('w2', 'WUYE-1 修复\n分支：test/V1', {}, { resume: { runId: path.basename(r.runDir) } });
  check('W2 问题没解决就续跑 → 仍然停下，不调用模型', again.status === 'awaiting-approval' && !again.ids.length, JSON.stringify(again.ids));
  sh(t.b.seed, 'push', '-q', 'origin', 'test/V2:test/V1');
  const ok = await run('w2', 'WUYE-1 修复\n分支：test/V1', { impl: { out: jira('WUYE-1 已修复'), write: { [t.in(t.b, 'x.txt')]: 'x' } }, review: { out: 'VERDICT: PASS' } }, { resume: { runId: path.basename(r.runDir) } });
  check('W2 分支补好后续跑：沿用定位，不重新定位', ok.ok && ok.ids.join() === 'impl,review' && ok.postResult.commit[0].branch === 'test/V1' && ok.postResult.commit[0].pushed, JSON.stringify({ ids: ok.ids, p: ok.postResult || ok.error }));
}
{
  const t = twoRepos('w3');
  const r = await run('w3', 'WUYE-1 WUYE-2 修复\n分支：test/V1', {
    locate: { out: reposBlock('WUYE-1: nova-pms', 'WUYE-2: nova-pms、3-nova-app') },
    impl: { out: jira('WUYE-1 已修复', 'WUYE-2 已修复'), write: { [t.in(t.a, 'x.txt')]: 'x' } }, review: { out: 'VERDICT: PASS' },
  });
  const impl = calls().find((c) => c.id === 'impl');
  check('W3 只有部分单子受影响 → 其余照常完成，受影响的标需拍板', r.ok && r.status === 'done-flagged' && r.flaggedKeys.join() === 'WUYE-2' && /WUYE-2/.test(impl.prompt.match(/【orcha 分支检查】[\s\S]*?\n\n|【orcha 分支检查】.*/)?.[0] || '') && r.postResult.commit[0].pushed, JSON.stringify({ s: r.status, f: r.flaggedKeys }));

  const bad = await run('w3', 'WUYE-3 修复\n分支：test/V1', { locate: { out: '没写仓库清单' }, impl: { out: jira('WUYE-3 已修复'), write: { [t.in(t.a, 'y.txt')]: 'y', [t.in(t.b, 'y.txt')]: 'y' } }, review: { out: 'VERDICT: PASS' } });
  check('W3 改动落到不可用的仓库 → 所有仓库都不提交，写明原因', bad.postResult?.commit.length === 2 && bad.postResult.commit.every((c) => !c.commit) && bad.postResult.commit.some((c) => /没有分支/.test(c.error || '')), JSON.stringify(bad.postResult.commit));
}
{
  const t = twoRepos('w4');
  write(t.a.dir, 'a.txt', '运行前就有的改动\n');
  const plan = (st) => ({ locate: { out: reposBlock('WUYE-1: nova-pms') }, impl: { out: jira(st) }, review: { out: 'VERDICT: PASS' } });
  const r = await run('w4', 'WUYE-1 修复\n分支：test/V1', plan('WUYE-1 未修复：选定方案不可行'));
  check('W4 没有代码改动且实现方写明未修复 → 不调用审核', r.ids.join() === 'locate,impl' && r.status === 'done' && r.run.unfixedJiraKeys?.[0]?.key === 'WUYE-1' , JSON.stringify({ ids: r.ids, s: r.status, u: r.run.unfixedJiraKeys }));
  const r2 = await run('w4', 'WUYE-1 修复\n分支：test/V1', plan('WUYE-1 已修复'));
  check('W4 声称已修复却没有改动 → 不调用审核，标需拍板', r2.ids.join() === 'locate,impl' && r2.status === 'done-flagged' && r2.flaggedKeys.join() === 'WUYE-1', JSON.stringify({ ids: r2.ids, s: r2.status }));
  const p3 = plan('WUYE-1 已修复'); p3.impl.write = { [t.in(t.a, 'a.txt')]: '又改了一次\n' };
  const r3 = await run('w4', 'WUYE-1 修复\n分支：test/V1', p3);
  check('W4 改的是运行前就有改动的文件 → 照常审核', r3.ids.includes('review'), r3.ids.join());
  const r4 = await run('w4', '优化一下\n分支：test/V1', { impl: { out: '没改' }, review: { out: 'VERDICT: PASS' } });
  check('W4 没有单号可标 → 照常审核', r4.ids.includes('review'), r4.ids.join());
}
{
  const t = twoRepos('w6');
  const r = await run('w6', 'WUYE-1 修复\n分支：test/V1', { impl: { fail: true, write: { [t.in(t.a, 'x.txt')]: 'x' } } });
  // 模拟进程崩溃：来不及补基准就退出
  const rf = path.join(r.runDir, 'run.json');
  const saved = JSON.parse(fs.readFileSync(rf, 'utf8'));
  for (const b of saved.baselines) { delete b.base; delete b.unchanged; }
  fs.writeFileSync(rf, JSON.stringify(saved));
  const r2 = await run('w6', 'WUYE-1 修复\n分支：test/V1', { impl: { out: jira('WUYE-1 已修复') }, review: { out: 'VERDICT: PASS' } }, { resume: { runId: path.basename(r.runDir) } });
  check('W6 首次运行切过分支、实现中途失败，续跑不会把已写的改动当成运行前的', r.status === 'failed' && r2.ids.includes('review') && r2.postResult?.commit?.[0]?.files?.join() === 'x.txt', JSON.stringify({ s: r.status, ids: r2.ids, p: r2.postResult }));
}
{
  const t = twoRepos('w5');
  const r = await run('w5', 'WUYE-1 修复', { impl: { out: jira('WUYE-1 已修复'), write: { [t.in(t.a, 'x.txt')]: 'x' } }, review: { out: 'VERDICT: PASS' } });
  check('W5 没写分支 → 沿用当前分支，行为不变', r.ok && G.getCurrentBranch(t.a.dir) === 'master' && r.postResult.commit[0].branch === 'master' && /保护分支/.test(r.postResult.commit[0].pushSkipped), JSON.stringify(r.postResult));
}

// ── 6. 审查补充：常见写法、误报与不能确定时停下 ──
{
  const p = (t) => BP.parseTaskBranches(t, ['nova-pms', '3-nova-app']);
  for (const [t, want] of [
    ['修复列表不显示的问题 分支：test/V1', 'test/V1'], ['历史数据报错修复 分支: test/V1', 'test/V1'], ['新增按钮报错修复分支：test/V1', 'test/V1'],
    ['分支名：test/V1', 'test/V1'], ['修改分支（test/V1）', 'test/V1'], ['branch: test/V1', 'test/V1'], ['请切到 test/V1 分支', 'test/V1'],
    ['代码提交到 test/V1', 'test/V1'], ['分支：feature/登录优化', 'feature/登录优化'], ['分支：feature/WUYE-1-登录优化', 'feature/WUYE-1-登录优化'],
    ['分支：test/V1上修改', 'test/V1'], ['在 test/V1 分支修复后回写', 'test/V1'], ['在 test/V1 上修改', 'test/V1'],
    ['分支：feature/WUYE-1-登录优化上修改', 'feature/WUYE-1-登录优化'], ['请基于 test/V1 修改', 'test/V1'], ['基于 test/V1 分支修改', 'test/V1'],
    ['提交到 develop', 'develop'], ['在 develop 上修改', 'develop'], ['代码提交到 yangx/fix-login', 'yangx/fix-login'],
    ['从 master 新建 feature/x 分支修复', 'feature/x'], ['基于分支 release/1.0 新建分支 feature/x', 'feature/x'],
  ]) { const r = p(t); check(`P7 识别「${t}」`, r.branch === want && !r.conflicts.length, JSON.stringify(r)); }
  for (const t of ['该问题是在 dev 分支开发时引入的', '修复的分支：V20261224', 'nova-pms：user/login 接口报 500', 'nova-pms: test/list 接口报 500', '改 test/unit/a.test.js 里的用例', '已提交到 test/V1，仍复现',
    '在 dev/test 环境都能复现', 'sit/uat 环境报错', 'uat/prod 都有这个问题', '历史上在 feature/old 做过一版', '这个 bug 是 feature/login 合并后出现的', '由 feature/pay 分支引入',
    'WUYE-1 切换到 master 库查询时数据为空', '切换到 master 数据源后查询超时', '提交到 master 审批人后没有通知', '页面在 main 处理完成后卡死',
    '修改信息后提交到 user/update，没有生效', '在 test/user 修改密码后需要重新登录', '告警推送到 test/alarm 主题后收不到', '点击后切换到 test/detail 时白屏', '新建 test/order 数据后列表不刷新',
    '条件分支 if/else 没有覆盖', '流程分支 A/B 走向错误', '分支为 null/undefined 时报错', '点击保存调用 feature/save 失败', '页面路由是 release/detail', '测试数据在 test/data 里面', '支持 fix/flex 两种布局', '数据提交到 order/create 后没有返回']) {
    const r = p(t);
    check(`P7 不误判「${t}」`, !r.branch && !Object.keys(r.perRepo).length && !r.conflicts.length, JSON.stringify(r));
  }
  for (const [t, repo] of [['nova-pms 分支 test/V1', 'nova-pms'], ['nova-pms（后端）: test/V1', 'nova-pms'], ['nova-pms 在 test/V1 分支修改', 'nova-pms']]) {
    const r = p(t);
    check(`P7 按仓库识别「${t}」`, r.perRepo[repo] === 'test/V1' && !r.branch && !r.conflicts.length, JSON.stringify(r));
  }
  for (const t of ['分支：test/V1，修改后提交到 user/save 不生效', '分支：test/V1，在 test/user 修改密码报错', '分支：test/V1，切换到 master 库时报错']) {
    const r = p(t);
    check(`P7 已写明分支时正文描述不造成冲突「${t}」`, r.branch === 'test/V1' && !r.conflicts.length && !r.candidates.length, JSON.stringify(r));
  }
  for (const [t, n] of [['nova-pms -> test/V20261224', 1], ['| nova-pms | test/V20261224 |', 1], ['nova-pms，3-nova-app 都在 test/V20261224 分支修改', 2]]) {
    const r = p(t);
    check(`P7 按仓库识别「${t}」`, Object.values(r.perRepo).join() === Array(n).fill('test/V20261224').join() && !r.branch, JSON.stringify(r));
  }
  {
    // 看不出是不是分支的名字：到远端核对，真有这个分支才停下
    const g = makeRepo('cand', 'nova-pms', ['test/V20261224', 'yangx/fix-login']);
    const pre = (task, extra = {}) => BP.prepareTaskBranches({ repos: [g.repo], task, post: {}, ...extra });
    for (const t of ['后端 test/V20261224，前端 test/V20261225', '代码都在 test/V20261224', '统一走 test/V20261224', '修复 WUYE-1（test/V20261224）', '修复 WUYE-1\ntest/V20261224', '修完合入 test/V20261224', '改完提 MR 到 test/V20261224',
      '修复后 push 到 test/V20261224', 'nova-pms、web 都用 test/V20261224', '请在原分支 test/V20261224 上修改', '从 test/V20261224 分支拉代码修改', '提交到 yangx/fix-login', '请在 yangx/fix-login 上修复', '统一放在 test/V20261230 里']) {
      const r = await pre(t);
      const used = Object.values(r?.repos || {})[0]?.branch;
      check(`P11 提到真实分支或带日期的分支 → 用上或停下「${t.replace('\n', '；')}」`, !!r?.blocked || used === 'test/V20261224', JSON.stringify(r));
    }
    for (const t of ['告警推送到 test/alarm 主题后收不到', '修改信息后提交到 user/update，没有生效', '点击保存调用 feature/save 失败', '参考 test/V20261224 的写法', '这个问题已合入 test/V20261224，仍复现']) {
      const r = await pre(t);
      check(`P11 仓库里没有这个分支或只是引用 → 不停「${t}」`, r === null, JSON.stringify(r));
    }
    const opted = await pre('修复后 push 到 test/V20261224', { post: { branch: 'test/V20261224' } });
    check('P11 选项里填了分支时不再纠结正文', !opted.blocked && only(opted).status === 'ready', JSON.stringify(opted));
  }
  const pair = p('nova-pms、3-nova-app 分支：test/V1');
  check('P7 一次给多个仓库指定分支', pair.perRepo['nova-pms'] === 'test/V1' && pair.perRepo['3-nova-app'] === 'test/V1', JSON.stringify(pair));
  const each = p('nova-pms: test/V1，3-nova-app: test/V2');
  check('P7 同一行分别指定不冲突', each.perRepo['nova-pms'] === 'test/V1' && each.perRepo['3-nova-app'] === 'test/V2' && !each.conflicts.length, JSON.stringify(each));
  {
    const at = Date.now();
    p(`nova-pms${' '.repeat(8000)}x`); p('分支 '.repeat(2000)); p('test/V1/'.repeat(2000)); p('在 test/V1 '.repeat(800));
    check('P7 长文本解析不卡顿', Date.now() - at < 3000, `${Date.now() - at}ms`);
  }
  for (const t of ['分支：test/V1，test/V2', '分支：test/V1 或 test/V2', 'nova-psm: test/V1', '分支：test/V1\nnova-psm: test/V2']) {
    const r = p(t);
    check(`P7 看不出怎么用的分支 → 停下「${t.replace('\n', '；')}」`, r.conflicts.length > 0, JSON.stringify(r));
  }
  const a = makeRepo('versions', 'nova-pms', ['test/V20261224']);
  const v = await BP.prepareTaskBranches({ repos: [a.repo], task: '修复版本 V20261215、V20261224，分支 test/V20261224', post: {} });
  check('P7 写了多个修复版本，任一对得上就放行', !v.blocked && only(v).status === 'ready', JSON.stringify(v));
}
{
  const a = makeRepo('retarget', 'nova-pms', ['test/V1', 'test/V2', 'test/V3']);
  const first = await BP.prepareTaskBranches({ repos: [a.repo], task: '分支：test/V1', post: {} });
  const opts = { repos: [a.repo], task: '分支：test/V1', post: {} };
  const r = await BP.refreshTaskBranches(first, { ...opts, extraText: '分支：test/V2' });
  check('P8 已就绪的仓库，意见里换分支也要生效', only(r).status === 'ready' && only(r).branch === 'test/V2' && G.getCurrentBranch(a.dir) === 'test/V2', JSON.stringify(r));
  const kept = await BP.refreshTaskBranches(r, opts);
  check('P8 之后再刷新沿用意见里的分支，不退回需求里的', only(kept).branch === 'test/V2' && G.getCurrentBranch(a.dir) === 'test/V2', JSON.stringify(kept));
  const r3 = await BP.refreshTaskBranches(r, { ...opts, extraText: 'nova-pms: test/V3' });
  check('P8 意见按仓库换分支同样生效', G.getCurrentBranch(a.dir) === 'test/V3' && only(r3).branch === 'test/V3', JSON.stringify(r3));
  sh(a.dir, 'switch', '-q', 'master');
  await BP.refreshTaskBranches(r3, { ...opts, readOnly: true });
  check('P8 只读刷新不切分支', G.getCurrentBranch(a.dir) === 'master');
}
{
  const a = makeRepo('inherit', 'aaa', ['test/V1', 'test/V2']);
  const b = makeRepo('inherit', 'bbb', ['test/V2']);
  const task = 'aaa: test/V1\nbbb: test/V2';
  const plan = await BP.prepareTaskBranches({ repos: [a.repo, b.repo], task, post: {} });
  const prevRun = { id: 'r', task, post: { push: true }, targetBranch: 'test/V1', branchPlan: plan, postResult: { commit: [{ branch: 'test/V1', commit: 'x' }] } };
  const PR = await import(SRC + 'postrun.js');
  const post = PR.inheritRunPost(prevRun);
  const handoff = PR.buildHandoffPayload(prevRun, root, { note: '改一下文案' });
  const r = await BP.prepareTaskBranches({ repos: [a.repo, b.repo], task, post, extraText: '改一下文案', inherited: handoff.branches });
  check('P9 增量修改沿用按仓库指定的分支，不把第一个提交的分支套到所有仓库', !post.branch && r.repos[a.repo.id].branch === 'test/V1' && r.repos[b.repo.id].branch === 'test/V2' && r.repos[b.repo.id].status === 'ready', JSON.stringify({ post, r }));
  const noted = await BP.prepareTaskBranches({ repos: [a.repo], task: 'aaa: test/V1', post: {}, extraText: 'aaa: test/V2' });
  const h2 = PR.buildHandoffPayload({ ...prevRun, task: 'aaa: test/V1', branchPlan: noted }, root, {});
  const r2 = await BP.prepareTaskBranches({ repos: [a.repo], task: 'aaa: test/V1', post: {}, inherited: h2.branches });
  check('P9 上次意见里改过的分支继续有效', only(r2).branch === 'test/V2', JSON.stringify(r2));
}
{
  const plan = { repos: { a: { name: 'nova-pms', status: 'unavailable', reason: '没有分支' }, b: { name: 'nova-app', status: 'ready' } } };
  const hit = (...l) => BP.findBlockedNeeds(plan, reposBlock(...l));
  for (const l of ['- WUYE-1: nova-pms', '`WUYE-1`: `nova-pms`', '| WUYE-1 | nova-pms |', 'WUYE-1: nova-pms（后端）', 'WUYE-1：Nova-PMS', '**WUYE-1**: code/nova-pms', '-: nova-pms']) {
    check(`P10 仓库清单格式「${l}」能识别`, hit(l).affected.length === 1, JSON.stringify(hit(l)));
  }
  const part = hit('WUYE-1: nova-pms', 'WUYE-2: nova-web');
  check('P10 只改计划外仓库的单子也计入总数，不会整次停下', part.affected.length === 1 && part.total === 2, JSON.stringify(part));
}
{
  const t = twoRepos('w7');
  const r = await run('w7', '修复 WUYE-1 WUYE-2 WUYE-3\n分支：test/V9', {}, { handoff: { parentRunId: 'old', key: 'WUYE-2', decision: '按新口径改', targetKeys: ['WUYE-2'], skipLocate: true, prevLocate: '选定方案：改 a' }, inputs: { dirs: [path.join(root, 'w7', 'code')], files: [path.join(t.a.dir, 'a.txt')] } });
  check('W7 分支检查停下前已保存拍板范围和素材', r.status === 'awaiting-approval' && !r.ids.length && r.run.handoff?.targetKeys?.join() === 'WUYE-2' && r.run.inputs.length === 1 && !!r.run.ctx.handoff, JSON.stringify({ h: r.run.handoff, i: r.run.inputs }));
  sh(t.a.seed, 'push', '-q', 'origin', 'test/V1:test/V9');
  const r2 = await run('w7', '', { impl: { out: jira('WUYE-2 已修复'), write: { [t.in(t.a, 'x.txt')]: 'x' } }, review: { out: 'VERDICT: PASS' } }, { resume: { runId: path.basename(r.runDir) } });
  const impl = calls().find((c) => c.id === 'impl');
  check('W7 续跑保留拍板范围、交接和素材', r2.ok && !r2.ids.includes('locate') && /需求素材/.test(impl?.prompt || '') && r2.postResult?.commit?.[0]?.pushed && !r2.run.unreportedJiraKeys?.length, JSON.stringify({ ids: r2.ids, un: r2.run.unreportedJiraKeys, e: r2.error }));
}

{
  // 每句都在真实仓库上跑：起始停在 feature/x，核对最终所在分支和是否停下
  const a = makeRepo('final', 'nova-pms', ['feature/x', 'test/V1', 'test/V2', 'test/V20261224', 'develop']);
  const b = makeRepo('final', '3-nova-app', ['feature/x', 'test/V1', 'test/V2', 'test/V20261224', 'develop']);
  const repos = [a.repo, b.repo];
  const reset = (branch = 'feature/x') => { for (const r of [a, b]) sh(r.dir, 'switch', '-q', branch); };
  const at = () => [a, b].map((r) => G.getCurrentBranch(r.dir)).join();
  const all = (x) => `${x},${x}`;
  for (const t of ['主库切换到 master，从库报错', '切换到 master 然后刷新，数据丢失', '把开关切到 main 并保存无效', '在 master 上修改后，从库没有同步', '代码提交到 master 后流水线失败',
    '在 feature/list 上修改排序无效', '基于 feature/flag 修改开关后不生效', '代码提交到 gen/code 后生成失败', '代码提交到 gen/code，生成失败', '基于 feature/flag 修改，开关不生效', '在 develop 环境可以复现', '已提交到 test/V1，仍复现', '之前在 test/V1 上修过，仍复现', '已合并到 develop，仍复现', 'develop 环境登录失败', 'test/V1 已合并，仍复现', '在 develop 上验证过，金额不对', '参考 develop 的写法']) {
    reset();
    const r = await BP.prepareTaskBranches({ repos, task: t, post: {} });
    check(`P12 正文描述不切分支也不停「${t}」`, r === null && at() === all('feature/x'), `${at()} ${JSON.stringify(r)}`);
  }
  for (const t of ['分支：test/V1，数据提交到 master，从库没有同步', '分支：test/V1，在 feature/list 上修改排序无效', '分支：test/V1，基于 feature/flag 修改开关后不生效', '分支：test/V1，代码提交到 gen/code 后生成失败', '分支：test/V1，在 develop 上提交订单报错', '分支：test/V1\nWUYE-1 在 test/V2 上修改密码报错', '分支：test/V1，在 test/V2 上修改登录', '分支：test/V1，test/V2 分支没有这个问题', '分支：test/V1，基于 test/V2 修改时报错', '分支：test/V1，数据提交到 develop，从库没有同步', '分支：test/V1，代码提交到 develop，流水线会触发', 'test/V1 分支已建好，请修复 WUYE-1', 'test/V1 分支已创建，WUYE-1 在上面改']) {
    reset();
    const r = await BP.prepareTaskBranches({ repos, task: t, post: {} });
    check(`P12 用需求写明的分支「${t}」`, !!r && !r.blocked && at() === all('test/V1'), `${at()} ${JSON.stringify(r)}`);
  }
  for (const [t, want] of [['test/V20261224 已从 master 切出，请修复 WUYE-1', 'test/V20261224'], ['已切到 test/V20261224 分支，直接改', 'test/V20261224'], ['代码已在 test/V20261224 分支，继续修复', 'test/V20261224'],
    ['之前的分支 test/V20261224 继续用', 'test/V20261224'], ['基于 develop 修复 WUYE-1', 'develop'], ['修完合并到 develop', 'develop'], ['在 develop 改', 'develop'], ['代码提交到 master', 'master'], ['目标分支 develop', 'develop'], ['提交到 develop', 'develop'],
    ...['在 test/V1 上修改登录问题', '有人把代码提交到 test/V2，线上报错', '复现：基于 test/V2 修改，保存后白屏', '在 develop 上提交订单报错，请修复', '在 test/V2 上修改订单金额后列表不刷新', '在 develop 上修改，列表不刷新', '切换到 develop，列表为空', '代码提交到 develop 后流水线失败',
      'test/V20261224 分支已推送到远端，请在上面修复', '代码已推送到 test/V20261224 分支，请继续在上面修改', '已提交到 test/V20261224，请在此基础上继续改', 'test/V20261224 已提交一部分，继续修复',
      '用 develop', '统一用 develop', '代码合到 develop', '修好后推 develop', '拉 develop 修复', 'git checkout develop', '从 develop 拉分支修复'].map((x) => [x, '（停下）'])]) {
    reset();
    const r = await BP.prepareTaskBranches({ repos, task: t, post: {} });
    check(`P12 写了真实分支不能忽略：用上或停下「${t}」`, want === '（停下）' ? !!r?.blocked && at() === all('feature/x') : r?.blocked ? at() === all('feature/x') : at() === all(want), `${at()} ${JSON.stringify(r)}`);
  }
  reset();
  const mixed = await BP.prepareTaskBranches({ repos, task: 'nova-pms: test/V1\n3-nova-app: test/V2\nWUYE-1 在 test/V1 上可以复现', post: {} });
  check('P12 按仓库写明后正文再提到其中一个分支 → 照常', !mixed.blocked && at() === 'test/V1,test/V2', `${at()} ${JSON.stringify(mixed)}`);
  reset();
  const first = await BP.prepareTaskBranches({ repos, task: '分支：test/V1', post: {} });
  for (const note of ['在 test/V1 上验证过，金额还是不对', 'test/V1 里的列表还是空的', '在 test/V1 上修改一下提示文案']) {
    const r = await BP.refreshTaskBranches(first, { repos, task: '分支：test/V1', post: {}, extraText: note });
    const r2 = await BP.prepareTaskBranches({ repos, task: '修 bug', post: {}, extraText: note, inherited: { branch: 'test/V1', perRepo: {} } });
    const r3 = await BP.prepareTaskBranches({ repos, task: '修 bug', post: {}, extraText: note, fallback: { 'nova-pms': 'test/V1', '3-nova-app': 'test/V1' } });
    check(`P12 意见又提到当前分支 → 照常重跑「${note}」`, !r.blocked && !r2.blocked && !r3.blocked && at() === all('test/V1'), JSON.stringify([r.blocked, r2.blocked, r3.blocked, at()]));
  }
  const other = await BP.refreshTaskBranches(first, { repos, task: '分支：test/V1', post: {}, extraText: 'test/V2 里的列表还是空的' });
  check('P12 意见提到另一个真实分支 → 停下', /test\/V2/.test(other.blocked) && at() === all('test/V1'), JSON.stringify(other));
  for (const note of ['在 develop 上提交订单是好的，对照着改', '在 test/V2 上修改密码是正常的，这里不行', '基于 test/V2 修改一下金额']) {
    const r = await BP.refreshTaskBranches(first, { repos, task: '分支：test/V1', post: {}, extraText: note });
    check(`P12 意见只是说到另一个分支 → 停下问，绝不切过去「${note}」`, !!r.blocked && at() === all('test/V1'), `${at()} ${JSON.stringify(r)}`);
  }
  const moved = await BP.refreshTaskBranches(first, { repos, task: '分支：test/V1', post: {}, extraText: '再验证一遍，代码提交到 test/V2' });
  check('P12 意见写明提交到另一个分支 → 切过去', !moved.blocked && at() === all('test/V2'), `${at()} ${JSON.stringify(moved)}`);
}
{
  const o = makeRepo('candoff', 'nova-pms', ['test/V1']);
  sh(o.dir, 'remote', 'set-url', 'origin', path.join(root, 'nowhere.git'));
  const pre = (task) => BP.prepareTaskBranches({ repos: [o.repo], task, post: {} });
  const known = await pre('代码都在 test/V1');
  check('P12 远端访问失败时按本地记录核对，不静默忽略', /test\/V1/.test(known?.blocked || ''), JSON.stringify(known));
  const dated = await pre('代码都在 test/V20261230');
  check('P12 远端访问失败查不到时写明是访问失败，不说没有分支', /访问远端失败/.test(dated?.blocked || '') && !/都没有/.test(dated.blocked), JSON.stringify(dated));
  check('P12 远端访问失败时普通路径不受影响', await pre('修改信息后提交到 user/update，没有生效') === null);
}

// ── 7. 交付类意见 ──
{
  const PR = await import(SRC + 'postrun.js');
  for (const t of ['把 api/list 和 api/detail 合并', '合并 user/list 和 user/detail', '把两个单子合并', '全部单子都可以推送', '所有单子都可以流转', '推送状态', '修改代码提交到 test/V1', '合并单元格后推送']) check(`D1 不当成交付「${t}」`, !PR.isDeliveryOnlyNote(t));
  for (const t of ['合并到 test/V1', '提交到 `test/V1` 分支并推送', '回写 jira 即可', '请推送到远端，然后回写 WUYE-1 的 jira 状态', '推送', '推到 develop 分支', '合入 develop 分支并推送']) check(`D1 识别交付「${t}」`, PR.isDeliveryOnlyNote(t));

  {
    const at = Date.now();
    for (const t of [`${'推送 '.repeat(60)}改`, `${'、推送'.repeat(60)}改`, `${'推送到 test/V1 '.repeat(30)}改`, '提交'.repeat(500)]) PR.isDeliveryOnlyNote(t);
    check('D1 重复文本不会卡住', Date.now() - at < 1000, `${Date.now() - at}ms`);
  }

  /** 造一条已完成、WUYE-1 待拍板的单次运行记录 */
  const record = (g, r, c, extra = {}) => {
    const dir = path.join(root, g, 'work', '.orcha', 'runs', 'r1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id: 'r1', status: 'done-flagged', task: 'WUYE-1 修复', post: { push: false }, ctx: { steps: {} },
      flaggedJiraKeys: [{ key: 'WUYE-1', why: 'x' }], postResult: { commit: [{ repo: r.repo.name, dir: r.dir, files: ['x.txt'], ...c }] }, ...extra }));
    return dir;
  };
  const decide = async (dir, note) => { let error = ''; let res; try { res = await PR.decideFlaggedIssue(dir, { key: 'WUYE-1', action: 'rerun', note, cfg }); } catch (e) { error = e.message; } return { error, res, item: JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).flaggedJiraKeys[0] }; };
  const remoteHas = (r, b, f) => { try { return sh(r.bare, 'ls-tree', '--name-only', b).split('\n').includes(f); } catch { return false; } };

  const a = makeRepo('d1', 'r', ['feature/fix', 'feature/mine', 'test/V1']);
  sh(a.dir, 'switch', '-q', 'feature/fix');
  const c = commit(a.dir, 'x.txt', 'fix\n');
  sh(a.dir, 'switch', '-q', 'feature/mine');
  const r1 = await decide(record('d1', a, { commit: c, branch: 'feature/fix' }), '推送');
  check('D2 没写目标分支 → 用原提交所在分支，不推到碰巧停着的分支', !r1.error && remoteHas(a, 'feature/fix', 'x.txt') && !remoteHas(a, 'feature/mine', 'x.txt'), r1.error);

  // 意见写明的目标分支必须生效，不能退回原分支
  for (const [note, want] of [['合并到 develop 分支并推送', /develop/], ['把前面的提交推送到远端的 V20261224 分支', /V20261224/], ['合并到 master 分支并推送', /保护分支/]]) {
    const g = makeRepo(`d2-${want.source.length}`, 'r', ['feature/fix']);
    sh(g.dir, 'switch', '-q', 'feature/fix');
    const cg = commit(g.dir, 'x.txt', 'fix\n');
    const x = await decide(record(`d2-${want.source.length}`, g, { commit: cg, branch: 'feature/fix' }), note);
    check(`D2 目标分支不可用就报错「${note}」`, want.test(x.error) && !remoteHas(g, 'feature/fix', 'x.txt') && !x.item.decided && G.getCurrentBranch(g.dir) === 'feature/fix', JSON.stringify(x.error));
  }

  // 停在保护分支上补发布：不在该分支上的提交不能算已推送
  {
    const g = makeRepo('d6', 'r', ['feature/fix']);
    sh(g.dir, 'switch', '-q', 'feature/fix');
    const cg = commit(g.dir, 'x.txt', 'fix\n');
    sh(g.dir, 'switch', '-q', 'master');
    const x = await PR.pushBatchRepos([{ id: 'r', name: 'r', dir: g.dir, batchCommits: [cg] }], { protectedBranches: ['master'] });
    check('D6 提交在别的分支上没推送，停在保护分支时不算已推送', x.repos.r.pushed === false, JSON.stringify(x.repos.r));
  }

  // 远端拒收：不标记为已处理，修好后可重试
  const b = makeRepo('d3', 'r', ['feature/fix', 'test/V1']);
  sh(b.dir, 'switch', '-q', 'feature/fix');
  const cb = commit(b.dir, 'x.txt', 'fix\n');
  const hook = path.join(b.bare, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho 拒收 >&2\nexit 1\n', { mode: 0o755 });
  const dir3 = record('d3', b, { commit: cb, branch: 'feature/fix' });
  const f1 = await decide(dir3, '合并到 test/V1 并推送');
  check('D3 推送失败 → 报错且不标记为已处理', /推送/.test(f1.error) && !f1.item.decided, JSON.stringify(f1));
  fs.rmSync(hook);
  const f2 = await decide(dir3, '合并到 test/V1 并推送');
  check('D3 重试成功：不重复搬提交', !f2.error && f2.item.decided === 'accept' && remoteHas(b, 'test/V1', 'x.txt') && sh(b.dir, 'log', '--format=%s', 'test/V1').split('\n').filter((s) => s === '改 x.txt').length === 1, JSON.stringify(f2));
  check('D3 搬过来的提交用用户自己的身份', sh(b.dir, 'log', '-1', '--format=%cn', 'test/V1') === 'u');

  const e = makeRepo('d4', 'r', ['feature/fix', 'test/V1']);
  sh(e.dir, 'switch', '-q', 'feature/fix');
  const ce = commit(e.dir, 'b.txt', '冲突内容\n');
  const f4 = await decide(record('d4', e, { commit: ce, branch: 'feature/fix' }), '合并到 test/V1 并推送');
  check('D4 合并冲突 → 撤销并切回原分支', !!f4.error && G.getCurrentBranch(e.dir) === 'feature/fix' && !sh(e.dir, 'status', '--porcelain') && !f4.item.decided, f4.error);

  // 用户自己的 cherry-pick 解决到一半：拒绝执行，不动现场
  sh(e.dir, 'switch', '-q', 'test/V1');
  try { sh(e.dir, 'cherry-pick', ce); } catch { /* 预期冲突 */ }
  write(e.dir, 'b.txt', '手工解决中\n');
  const f5 = await decide(record('d4', e, { commit: ce, branch: 'feature/fix' }), '合并到 test/V1 并推送');
  check('D5 有没做完的 cherry-pick → 拒绝执行，手工内容保留', /没有完成/.test(f5.error) && fs.readFileSync(path.join(e.dir, 'b.txt'), 'utf8') === '手工解决中\n' && G.git(e.dir, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD']).code === 0, f5.error);
  const busy = await BP.prepareTaskBranches({ repos: [e.repo], task: '分支：test/V1', post: {} });
  check('D5 开跑前检查同样视为不可用', only(busy).code === 'busy', JSON.stringify(busy));
}

try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n共通过 ${passes} 项，失败 ${fails} 项`);
if (fails) process.exit(1);
