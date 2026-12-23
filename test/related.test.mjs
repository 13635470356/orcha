// 关联问题测试：清单解析与存储、审核后记录且不影响完成、仲裁追加、逐条拍板（不访问真实模型与 Jira）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orcha-related-'));
process.env.ORCHA_HOME = path.join(root, 'home');
fs.mkdirSync(process.env.ORCHA_HOME, { recursive: true });
const SRC = new URL('../src/', import.meta.url).href;
const { parseRelatedIssues, stripRelatedBlock, recordRelatedIssues, loadRelatedIssues, updateRelatedIssue } = await import(SRC + 'related-issues.js');
const { runWorkflow, extractMustFix, extractBlockers, checkRedlines } = await import(SRC + 'runner.js');
const { decideRelatedIssue, relatedFixContext } = await import(SRC + 'postrun.js');
const { parseTaskBranches } = await import(SRC + 'branch-preflight.js');

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
let fails = 0, total = 0;
const check = (name, ok, extra = '') => { total++; if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && extra ? ` :: ${extra}` : ''}`); };
const attempt = async (fn) => { try { await fn(); return ''; } catch (e) { return e.message; } };
const item = (title, { level = '一般', plan = '改 a.js' } = {}) => [`### ${title}`, `- 级别：${level}`, '- 单号：无', '- 位置：src/a.js:10', '- 影响：余额可能算错', '- 依据：src/a.js:10 在 master 分支已存在，diff 未改到', `- 方案：${plan}`, '- 风险：低'].join('\n');
const block = (...items) => `[[RELATED]]\n${items.join('\n')}\n[[/RELATED]]`;

// ── 解析 ──
{
  const list = parseRelatedIssues(`前文\n${block(item('导出越权', { level: '高危' }), item('**2. 分页偏移**', { plan: '第一步\n  第二步' }))}\nVERDICT: PASS`);
  check('P1 解析多条：字段、级别、多行方案', list.length === 2 && list[0].level === 'high' && list[0].key === '' && list[0].location === 'src/a.js:10'
    && list[1].title === '分页偏移' && list[1].level === 'normal' && list[1].plan === '第一步\n第二步', JSON.stringify(list));
  check('P2 没有清单返回 null；空清单、写「无」、照抄示例标题不产生条目', parseRelatedIssues('VERDICT: PASS') === null && parseRelatedIssues(null) === null
    && [block(''), block('无'), block('### 无'), block('### 一句话标题\n- 级别：高危 或 一般')].every((t) => parseRelatedIssues(t)?.length === 0));
  check('P3 正文提到标记不算清单', parseRelatedIssues('没有需要写进 [[RELATED]] 与 [[/RELATED]] 清单的问题') === null);
  const loose = parseRelatedIssues(block('导出接口没有校验权限，高危，建议补鉴权'));
  check('P4 没按格式写时整段保留', loose.length === 1 && loose[0].level === 'high' && loose[0].plan.includes('补鉴权'), JSON.stringify(loose));
  check('P5 CRLF 与加粗标签', parseRelatedIssues('**[[RELATED]]**\r\n### 甲\r\n- **级别**：高危\r\n- **方案：** 改\r\n**[[/RELATED]]**\r\n')?.[0]?.plan === '改');
}

{
  const open = `【P0/P1 阻断问题】\n无\n[[RELATED]]\n${item('旧的退款金额算错')}\nVERDICT: PASS`;
  check('P6 漏写结束标记：到结论行为止，条目不丢也不混进阻断项', parseRelatedIssues(open)?.length === 1 && stripRelatedBlock(open).includes('VERDICT: PASS') && !extractBlockers(open).includes('退款')
    && parseRelatedIssues(`[[RELATED]]\n${item('甲')}`)?.length === 1, JSON.stringify(parseRelatedIssues(open)));
  const fenced = parseRelatedIssues(block(item('甲', { plan: '改配置\n```yaml\n## 注释\n- 风险：x\n```' })));
  check('P7 代码块里的 # 行不拆成新条目', fenced.length === 1 && fenced[0].plan.includes('## 注释') && fenced[0].risk === '低', JSON.stringify(fenced));
}

// ── 不进入阻断项 ──
{
  const text = `【P0/P1 阻断问题】\n1. P1 排序抖动\n${block(item('P0 退款金额算错', { level: '高危' }))}\nVERDICT: FAIL`;
  const env = { cwd: root, cfg: {}, wf: {} };
  check('B1 关联问题不进入阻断项，也不触发红线关键词', !/退款|余额/.test(extractMustFix(text) + extractBlockers(text)) && extractBlockers(text).includes('排序抖动')
    && !checkRedlines(extractBlockers(text), '', env).length, extractBlockers(text));
  check('B2 去掉清单后保留其余内容', stripRelatedBlock(text).includes('VERDICT: FAIL') && !stripRelatedBlock(text).includes('RELATED'));
}

// ── 存储 ──
{
  const dir = path.join(root, 'store'); fs.mkdirSync(dir);
  recordRelatedIssues(dir, 'review', block(item('甲'), item('乙', { level: '高危' })));
  const first = loadRelatedIssues(dir);
  check('S1 高危排在前面', first.map((x) => x.title).join() === '乙,甲' && new Set(first.map((x) => x.id)).size === 2, JSON.stringify(first));
  check('S2 输出里没有清单时保留原有条目', recordRelatedIssues(dir, 'review', 'VERDICT: PASS') === null && loadRelatedIssues(dir).length === 2);
  const dup = path.join(root, 'dup'); fs.mkdirSync(dup);
  recordRelatedIssues(dup, 'review', block('### 缺少权限校验\n- 位置：a.js:1', '### 缺少权限校验\n- 位置：b.js:9', '### 缺少权限校验\n- 位置：a.js:20'));
  check('S5 不同文件的同名问题分别保留，同文件只留一条', loadRelatedIssues(dup).map((x) => x.location).join() === 'a.js:1,b.js:9', JSON.stringify(loadRelatedIssues(dup)));
  const idA = first.find((x) => x.title === '甲').id;
  updateRelatedIssue(dir, idA, { decided: 'ignore' });
  recordRelatedIssues(dir, 'review', block(item('甲'), item('丙')));
  const second = loadRelatedIssues(dir);
  check('S3 新一轮累计清单替换未拍板条目；已拍板的保留且不重复', second.map((x) => x.title).sort().join() === ['丙', '甲'].sort().join()
    && second.find((x) => x.title === '甲').decided === 'ignore' && second.find((x) => x.title === '甲').id === idA, JSON.stringify(second));
  recordRelatedIssues(dir, 'loop-arbiter', block(item('丙'), item('丁')), { append: true });
  const third = loadRelatedIssues(dir);
  check('S4 仲裁只追加并按标题去重，编号不重复', third.length === 3 && new Set(third.map((x) => x.id)).size === 3, JSON.stringify(third));
}

// ── 引擎 ──
const dir = path.join(root, 'repo'); fs.mkdirSync(dir);
sh(dir, 'init', '-q', '-b', 'feature/x'); sh(dir, 'config', 'user.name', 't'); sh(dir, 'config', 'user.email', 't@x');
fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'init');
const tool = path.join(root, 'tool.mjs');
fs.writeFileSync(tool, `
import fs from 'node:fs';
let p = ''; process.stdin.on('data', (c) => (p += c)); process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(path.join(root, 'prompts.log'))}, p + '\\n=====\\n');
  const mode = process.env.MODE;
  if (p.includes('独立仲裁者')) console.log(process.env.BLOCK + '\\nARBITER: APPROVE_WITH_RISKS');
  else if (p.includes('DO_REVIEW')) console.log(mode === 'arbiter' ? '【P0/P1 阻断问题】\\n1. P1 旧的分页问题\\nVERDICT: FAIL' : '【P0/P1 阻断问题】\\n无\\n' + process.env.BLOCK + '\\nVERDICT: PASS');
  else { fs.writeFileSync('a.txt', 'fixed ' + Date.now() + '\\n'); console.log('已修改'); }
});`);
const def = { name: 'T', bins: ['node'], args: [tool], promptVia: 'stdin' };
const cfg = { main: 'dev', detected: { dev: { path: process.execPath }, rev: { path: process.execPath }, arb: { path: process.execPath } }, custom: { dev: def, rev: def, arb: def }, overrides: {}, defaultTimeoutMin: 2 };
const wf = { name: 'rel', roles: { reviewer: 'rev' }, steps: [
  { id: 'impl', role: '@main', mode: 'edit', reviewedBy: 'review', ask: false, prompt: '{{task}}' },
  { id: 'loop', type: 'loop', max: 1, until: "has('review', 'VERDICT: PASS')", steps: [{ id: 'review', role: 'reviewer', ask: false, prompt: 'DO_REVIEW' }] },
] };
const mkUi = () => { const ev = []; return { ev, event: (t, d) => ev.push([t, d]) }; };
const exec = (opts = {}) => { const ui = mkUi(); return runWorkflow(wf, { task: '修复分页', cfg, cwd: dir, ui, autoApprove: true, post: { push: false, jira: false }, ...opts }).then((r) => ({ ...r, ui })); };

process.env.BLOCK = block(item('导出越权', { level: '高危' }), item('分页偏移'));
const r1 = await exec();
{
  const list = loadRelatedIssues(r1.runDir);
  check('R1 只有关联问题时状态仍为 done 并照常提交', r1.status === 'done' && !r1.flaggedKeys.length && !!r1.postResult?.commit?.[0]?.commit, JSON.stringify({ s: r1.status, p: r1.postResult }));
  check('R2 关联问题落盘并提示条数', list.length === 2 && list[0].level === 'high' && r1.ui.ev.some(([t, d]) => t === 'info' && /2 条关联问题（高危 1 条）/.test(d.text)), JSON.stringify(list));
}
{
  process.env.MODE = 'arbiter';
  await new Promise((r) => setTimeout(r, 1100));
  const r = await exec();
  delete process.env.MODE;
  check('R3 仲裁转记的历史问题落盘，状态为 done-arbitrated', r.status === 'done-arbitrated' && loadRelatedIssues(r.runDir).length === 2, JSON.stringify({ s: r.status, e: r.error, l: loadRelatedIssues(r.runDir) }));
}

{
  // 保存失败（目标位置被占用）只提醒，不让运行失败
  const ui = mkUi(); const plain = ui.event;
  ui.event = (t, d) => { plain(t, d); if (t === 'run-start') fs.mkdirSync(path.join(d.runDir, 'related-issues.json')); };
  await new Promise((r) => setTimeout(r, 1100));
  const r = await exec({ ui });
  check('R4 关联问题保存失败时运行照常完成并提醒', r.status === 'done' && ui.ev.some(([t, d]) => t === 'info' && /没有保存成功/.test(d.text)), JSON.stringify({ s: r.status, e: r.error }));
}

// ── 拍板 ──
{
  const [high, normal] = loadRelatedIssues(r1.runDir);
  check('D1 参数校验：未知动作 / 编号', /不支持的动作/.test(await attempt(() => decideRelatedIssue(r1.runDir, { id: high.id, action: 'accept' })))
    && /没有关联问题 r99/.test(await attempt(() => decideRelatedIssue(r1.runDir, { id: 'r99', action: 'ignore' }))));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty\n');
  const dirtyErr = await attempt(() => decideRelatedIssue(r1.runDir, { id: high.id, action: 'fix', cfg, onFix: () => ({}) }));
  sh(dir, 'checkout', '-q', '--', '.');
  check('D2 原记录还有未提交改动时拒绝继续修改', /未提交/.test(dirtyErr), dirtyErr);
  const boom = await attempt(() => decideRelatedIssue(r1.runDir, { id: high.id, action: 'fix', cfg, onFix: () => { throw new Error('boom'); } }));
  check('D3 启动失败时保持未处理', boom === 'boom' && !loadRelatedIssues(r1.runDir).find((x) => x.id === high.id).decided, boom);

  let got = null;
  await decideRelatedIssue(r1.runDir, { id: high.id, action: 'fix', note: '只改导出接口', cfg, onFix: (x) => { got = x; return { jobId: 'j1' }; } });
  const saved = loadRelatedIssues(r1.runDir).find((x) => x.id === high.id);
  check('D4 继续修改：独立需求、重新定位、默认不回写 Jira、承接提交', got.task.includes('导出越权') && got.task.includes('只改导出接口') && !got.task.includes('修复分页')
    && got.handoff.skipLocate === false && got.handoff.commits.length === 1 && got.post.jira === false && saved.decided === 'fix' && saved.fixJobId === 'j1', JSON.stringify({ got, saved }));
  check('D5 依据里的分支名不会被当成目标分支，详情在素材文件里', !parseTaskBranches(got.task).candidates.length && !parseTaskBranches(got.handoff.decision).candidates.length
    && fs.readFileSync(got.inputs.files[0], 'utf8').includes('master 分支已存在'));
  check('D6 重复拍板被拒绝', /已处理/.test(await attempt(() => decideRelatedIssue(r1.runDir, { id: high.id, action: 'ignore' }))));
  await decideRelatedIssue(r1.runDir, { id: normal.id, action: 'ignore', note: '下版本再说' });
  const run = JSON.parse(fs.readFileSync(path.join(r1.runDir, 'run.json'), 'utf8'));
  check('D7 不处理只改条目，原记录状态不变', loadRelatedIssues(r1.runDir).find((x) => x.id === normal.id).decided === 'ignore' && run.status === 'done');
  await decideRelatedIssue(r1.runDir, { id: normal.id, action: 'reopen' });
  check('D10 撤销拍板后可以重新决定；未拍板的不能撤销', !loadRelatedIssues(r1.runDir).find((x) => x.id === normal.id).decided
    && /还没有拍板/.test(await attempt(() => decideRelatedIssue(r1.runDir, { id: normal.id, action: 'reopen' }))));
  let noNote = null;
  await decideRelatedIssue(r1.runDir, { id: normal.id, action: 'fix', cfg, onFix: (x) => { noNote = x; } });
  check('D11 没填意见时不把审核建议当成人工指定的方案', /以本轮定位结论为准/.test(noNote.handoff.decision));
  const partial = relatedFixContext({ ...run, post: { push: true, jira: true } }, r1.runDir, cfg, { branch: 'feature/z' }).post;
  check('D12 只覆盖给出的收尾项，其余沿用原记录', partial.push === true && partial.jira === false && partial.branch === 'feature/z', JSON.stringify(partial));
  check('D8 指定收尾设置时以指定的为准', relatedFixContext(run, r1.runDir, cfg, { push: true, jira: true }).post.jira === true);

  process.env.BLOCK = '';
  await new Promise((r) => setTimeout(r, 1100));
  const r2 = await exec({ task: got.task, inputs: got.inputs, handoff: got.handoff, post: got.post });
  const run2 = JSON.parse(fs.readFileSync(path.join(r2.runDir, 'run.json'), 'utf8'));
  const log = fs.readFileSync(path.join(root, 'prompts.log'), 'utf8').split('=====').find((p) => p.includes('修复关联问题：导出越权')) || '';
  check('D9 新运行能跑完，承接自原记录，提示词里有素材路径', r2.status === 'done' && run2.parentRunId === path.basename(r1.runDir) && log.includes('关联问题详情'), JSON.stringify({ s: r2.status, e: r2.error, log: log.slice(0, 600) }));
}

console.log(`\n共 ${total} 项，失败 ${fails} 项`);
process.exitCode = fails ? 1 : 0;
