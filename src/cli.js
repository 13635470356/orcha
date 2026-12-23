import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig, toolDef, allToolIds, listWorkflows, loadWorkflow, workflowDirs, BUILTIN_WF_DIR } from './config.js';
import { detectAll } from './detect.js';
import { runWorkflow, resolveTool, runLightDraftCall } from './runner.js';
import { createCliUi, c } from './ui-cli.js';
import { computeStats, fmtTokens } from './stats.js';
import { inspectSkills } from './skills.js';
import { normalizePost, decideFlaggedIssue, decideRelatedIssue, inheritRunPost, getProtectedBranches } from './postrun.js';
import { loadRelatedIssues } from './related-issues.js';

const HELP = `
orcha — 本机 AI 编程 CLI 编排器

  orcha detect                      扫描本机 AI CLI（claude/codex/agy/gemini/opencode...）
  orcha tools                       查看已检测工具
  orcha main <工具id>               设置主工具
  orcha ask "<提示词>" [--tool id]  用主工具（或指定工具）快速问一句
  orcha wf list                     列出可用工作流
  orcha wf show <名称>              查看工作流的分工
  orcha wf init [名称]              把内置工作流复制到当前项目 .orcha/workflows/ 以便自定义
  orcha run <工作流> --task "<需求>" | --task-file <文件> [--file 素材 ...] [--link 网址 ...] [--dir 代码目录 ...] [--dry-run] [--yes] [--branch [名称] | --no-branch] [--push] [--jira]
                                    需求里写了 Jira 单号就只按单号处理（多个单号时拆单）；没有单号而含收窄条件（版本/经办人等）时按条件拆单；其余单次运行
                                    --branch 停在保护分支时自动创建/切换到需求分支（不填名称自动生成 feature/编号-摘要；--no-branch 关闭工作流默认建分支）
                                    --push 完成后拉取并推送（保护分支未建新分支时只本地提交；不加则只本地提交）
                                    --jira 完成后回写需求里的 Jira 编号（原因分析/影响的服务/备注，并流转状态）
                                    --file 可多次：Word/PPT/Excel/PDF/图片等；--link 可多次：Confluence/Figma/网页
                                    --dir 可多次：项目目录之外、子 agent 需要读写的代码目录（如前端、后端仓库）
  orcha run decide <runId> <单号> accept|rerun|dismiss [--note "确认意见"] [--relocate] [--impl-model sonnet|opus] [--cwd 路径]
                                    处理单次运行记录里的待拍板 Jira 单（accept 认可并补写 Jira；rerun 默认复用前序定位跳过 locate 增量修改，加 --relocate 可强制重新定位；dismiss 标记已人工处理）
  orcha run related <runId> [<编号> fix|ignore|reopen] [--note "意见"] [--cwd 路径]
                                    查看审核记录的关联问题（非本次引入，不影响完成）；fix 新开一次运行修改（重新定位，默认不回写 Jira），ignore 不处理，reopen 撤销拍板
  orcha batch list|status|resume|cancel|publish|waive [batchId] [--cwd 路径] [--reason "依据"] [--scope "未验证范围"]
  orcha batch decide <batchId> <组id> accept|rerun|drop [--note "拍板意见"]   处理无人值守批次搁置的待拍板组
  orcha batch release <batchId> <单号>   释放审核标为需拍板的单子（人工已核对，之后的批次不再扣留它）
  orcha batch archive <batchId> | --finished   归档已完成/已停止的批次（不再显示在列表里，记录保留；--finished 归档全部已结束的）
  orcha batch unarchive <batchId>        恢复显示已归档的批次（batch list --all 可查看已归档的）
  orcha batch delete <batchId> --yes     永久删除已归档的批次清单、搁置补丁和分组分析记录（不动运行记录、代码提交和 Token 统计）
  orcha skills [工具id]             列出各工具已安装的 skill/命令/子代理/插件/规则/MCP
  orcha stats [--days 30]           各工具/角色的调用次数、成功率、耗时、费用、提问次数
  orcha schedule list                查看定时任务
  orcha schedule add --name 名称 --task "需求" [--workflow quick] [--cwd 项目路径] [--dir 代码目录 ...]
         (--daily 09:00 | --weekdays 09:00 | --every 3 | --at 2026-11-25T09:00 | --cron "0 9 * * 1-5") [--wait] [--branch [名称] | --no-branch] [--push] [--jira]
  orcha schedule rm|enable|disable <id>
  orcha scheduler                   后台执行定时任务（无界面，全部按无人值守执行；桌面版开着时不需要它）
  orcha ui [--port 7788]            网页模式：在浏览器里使用图形界面（无需安装桌面版）
`;

const BOOL_FLAGS = new Set(['relocate', 'dry-run', 'yes', 'push', 'jira', 'no-branch', 'no-open', 'wait', 'commit', 'finished', 'all']);
function parseArgs(argv) {
  const pos = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = BOOL_FLAGS.has(k) ? true : (i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true);
      if (k === 'file' || k === 'link' || k === 'dir') (opts[k] ||= []).push(v);
      else opts[k] = v;
    } else pos.push(a);
  }
  return { pos, opts };
}

function printTools(cfg) {
  console.log('');
  for (const id of allToolIds(cfg)) {
    const d = toolDef(cfg, id), hit = cfg.detected[id];
    const star = cfg.main === id ? c.yellow('★ 主') : '    ';
    const status = hit ? c.green('✔ ' + hit.version.padEnd(14)) : c.dim('✘ 未安装'.padEnd(16));
    console.log(`${star} ${id.padEnd(9)} ${status} ${d.name}${d.unverified ? c.dim(' (调用参数未验证)') : ''}`);
    if (hit) console.log(c.dim(`          ${hit.path}`));
  }
  console.log('');
}

function postFromOpts(opts) {
  const post = { push: !!opts.push, jira: !!opts.jira };
  if (opts['no-branch']) post.autoBranch = false;
  else if (typeof opts.branch === 'string' && opts.branch.trim()) { post.autoBranch = true; post.branch = opts.branch.trim(); }
  else if (opts.branch) post.autoBranch = true;
  return normalizePost(post);
}

/** 读取项目里的一条运行记录（兼容旧版 .aiflow 目录） */
function readRunRecord(cwd, runId) {
  const dirs = ['.orcha', '.aiflow'].map((d) => path.join(cwd, d, 'runs', path.basename(runId)));
  const runDir = dirs.find((d) => fs.existsSync(d)) || dirs[0];
  const runFile = path.join(runDir, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`找不到运行记录：${runFile}`);
  return { runDir, run: JSON.parse(fs.readFileSync(runFile, 'utf8')) };
}

function printRelatedIssues(list) {
  if (!list.length) { console.log('这条记录没有关联问题'); return; }
  for (const x of list) {
    const state = x.decided === 'fix' ? '已继续修改' : x.decided === 'ignore' ? '不处理' : '待拍板';
    console.log(`${c.bold(x.id)} ${x.level === 'high' ? c.red('[高危]') : '[一般]'} ${x.title}${x.key ? ` (${x.key})` : ''} · ${state}`);
    for (const [label, value] of [['位置', x.location], ['影响', x.impact], ['依据', x.evidence], ['方案', x.plan], ['风险', x.risk]]) {
      if (value) console.log(c.dim(`   ${label}：${value.replace(/\n/g, '\n         ')}`));
    }
  }
}

async function runCli(wf, opts) {
  const ui = createCliUi();
  try {
    const r = await runWorkflow(wf, { ...opts, ui, cli: true });
    if (!r.ok) process.exitCode = 1;
  } finally { ui.close(); }
}

export async function main(argv) {
  const { pos, opts } = parseArgs(argv);
  const cmd = pos[0];
  const cwd = process.cwd();
  const cfg = loadConfig();

  switch (cmd) {
    case 'detect': {
      console.log('扫描中...');
      cfg.detected = Object.fromEntries(Object.entries(detectAll(cfg)).filter(([, v]) => v));
      if (!cfg.main || !cfg.detected[cfg.main]) {
        cfg.main = ['claude', 'codex', 'agy', 'gemini', 'opencode'].find((id) => cfg.detected[id]) || Object.keys(cfg.detected)[0] || null;
        if (cfg.main) console.log(c.yellow(`自动设置主工具为 ${cfg.main}（可用 orcha main <id> 修改）`));
      }
      const f = saveConfig(cfg);
      printTools(cfg);
      console.log(c.dim(`配置已保存：${f}`));
      break;
    }
    case 'tools':
      printTools(cfg);
      break;
    case 'main': {
      const id = pos[1];
      if (!cfg.detected[id]) throw new Error(`${id} 未检测到。已安装：${Object.keys(cfg.detected).join(', ') || '无（先 orcha detect）'}`);
      cfg.main = id; saveConfig(cfg);
      console.log(c.green(`主工具已设为 ${id}`));
      break;
    }
    case 'ask': {
      const wf = { name: 'ask', __file: 'ask', steps: [{ id: 'ask', type: 'agent', tool: opts.tool || '@main', prompt: pos.slice(1).join(' ') }] };
      await runCli(wf, { task: '', cfg, cwd, dryRun: !!opts['dry-run'] });
      break;
    }
    case 'wf': {
      const sub = pos[1];
      if (sub === 'list' || !sub) {
        for (const [name, file] of listWorkflows(cwd)) {
          const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
          console.log(`${name.padEnd(16)} ${wf.description || ''} ${c.dim(file)}`);
        }
      } else if (sub === 'show') {
        const wf = loadWorkflow(cwd, pos[2]);
        console.log(c.bold(`\n${wf.name}`) + `  ${wf.description || ''}\n\n角色分工：`);
        for (const [role, tool] of Object.entries(wf.roles || {})) console.log(`  ${role.padEnd(12)} → ${tool === '@main' ? `@main (${cfg.main})` : tool}`);
        console.log('\n步骤：');
        const show = (steps, depth) => steps.forEach((s) => {
          if (!s) return;
          const t = s.type || 'agent';
          const who = t === 'parallel' && s.steps ? c.dim('worktree 并行') : t === 'parallel' ? (s.roles || s.tools || []).map((r) => resolveTool(r, wf, cfg)).join(' + ')
            : ['agent', 'interactive'].includes(t) ? resolveTool(s.tool || s.role, wf, cfg) : '';
          const flags = [s.mode === 'edit' && c.yellow('可改代码'), t === 'interactive' && c.yellow('你直接对话'),
            s.when && c.dim(`when: ${s.when}`), t === 'loop' && c.dim(`最多 ${s.max ?? 3} 轮 until: ${s.until}`),
            s.use && c.dim(`use: ${s.use.join(', ')}`)].filter(Boolean).join(' ');
          console.log(`${'  '.repeat(depth + 1)}• [${t.padEnd(11)}] ${(s.title || s.id).padEnd(20)} ${c.cyan(who)} ${flags}`);
          if (t === 'loop' || (t === 'parallel' && s.steps)) show(s.steps, depth + 1);
        });
        show(wf.steps, 0);
        console.log('');
      } else if (sub === 'init') {
        const name = pos[2] || 'team';
        const src = path.join(BUILTIN_WF_DIR, `${name}.json`);
        const dest = path.join(workflowDirs(cwd)[0], `${name}.json`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (fs.existsSync(dest)) throw new Error(`${dest} 已存在`);
        fs.copyFileSync(src, dest);
        console.log(c.green(`已复制到 ${dest}，修改 roles 即可调整分工`));
      }
      break;
    }
    case 'run': {
      if (pos[1] === 'decide') {
        const rcwd = path.resolve(opts.cwd || cwd);
        const runId = pos[2];
        const key = pos[3];
        const action = pos[4];
        if (!runId || !key || !action) throw new Error('用法：orcha run decide <runId> <单号> accept|rerun|dismiss [--note "确认意见"] [--relocate] [--impl-model sonnet|opus] [--cwd 路径]');
        let implModel = '';
        if (opts['impl-model'] !== undefined) {
          const m = typeof opts['impl-model'] === 'string' ? opts['impl-model'].trim() : '';
          if (!['sonnet', 'opus'].includes(m)) throw new Error('--impl-model 仅支持 sonnet 或 opus');
          implModel = m;
        }
        const skipLocate = !opts.relocate;
        const { runDir, run: rawRun } = readRunRecord(rcwd, runId);
        const wfRef = rawRun.workflowFile && fs.existsSync(rawRun.workflowFile) ? rawRun.workflowFile : (rawRun.workflow || 'quick');
        const wf = action === 'rerun' ? loadWorkflow(rcwd, wfRef) : (() => { try { return loadWorkflow(rcwd, wfRef); } catch { return null; } })();
        const ui = createCliUi();
        let res;
        try {
          const draft = (prompt, k) => runLightDraftCall({
            prompt, cfg, cwd: rcwd, runDir: path.join(runDir, 'jira', '_drafts'), wf,
            stepId: '_post', title: `人工确认补写 Jira ${k}`, stage: 'post-draft', keyTag: `${k}.confirm`,
          });
          res = await decideFlaggedIssue(runDir, { key, action, note: opts.note || '', skipLocate, implModel, cfg, draft, ui });
        } finally { ui.close(); }
        if (action === 'accept') {
          console.log(c.green(`✔ ${res.key} 已认可并补写 Jira，当前状态：${res.jira?.status || '-'}；记录状态：${res.status}`));
        } else if (action === 'dismiss') {
          console.log(c.green(`✔ ${res.key} 已标记为人工处理完成；记录状态：${res.status}`));
        } else if (res.action === 'deliver') {
          console.log(c.green(`✔ ${res.key} 的意见只涉及合并、推送、回写，已直接执行（没有调用模型改代码）`));
          for (const n of res.delivery.notes) console.log(`  ${n}`);
        } else if (action === 'rerun') {
          console.log(c.cyan(`▶ ${res.key} 已记录确认意见，开始基于原记录增量修改${res.handoff?.skipLocate ? '（跳过重复定位）' : ''}…`));
          const hasPostFlag = opts.push || opts.jira || opts.branch || opts['no-branch'];
          const usePost = inheritRunPost(res.run, hasPostFlag ? postFromOpts(opts) : null, getProtectedBranches(cfg));
          const useAuto = opts.yes ? true : !!res.run.autoApprove;
          await runCli(wf, {
            task: res.rerunTask,
            inputs: { files: [], links: [], dirs: res.run.dirs || [] },
            handoff: res.handoff || null,
            cfg, cwd: rcwd, dryRun: !!opts['dry-run'], autoApprove: useAuto, post: usePost,
          });
        }
        break;
      }
      if (pos[1] === 'related') {
        const rcwd = path.resolve(opts.cwd || cwd);
        const [, , runId, id, action] = pos;
        if (!runId || (id && !action)) throw new Error('用法：orcha run related <runId> [<编号> fix|ignore|reopen] [--note "意见"] [--cwd 路径]');
        const { runDir, run } = readRunRecord(rcwd, runId);
        if (!id) { printRelatedIssues(loadRelatedIssues(runDir)); break; }
        let start = null;
        const res = await decideRelatedIssue(runDir, {
          id, action, cfg, note: typeof opts.note === 'string' ? opts.note : '',
          // 只覆盖命令行里明确给出的项，其余沿用原记录
          post: Object.fromEntries(Object.entries(postFromOpts(opts)).filter(([k, v]) => v || k === 'autoBranch')),
          onFix: (x) => {
            const wf = loadWorkflow(rcwd, run.workflowFile && fs.existsSync(run.workflowFile) ? run.workflowFile : run.workflow);
            start = () => runCli(wf, { task: x.task, inputs: x.inputs, handoff: x.handoff, cfg, cwd: rcwd, autoApprove: opts.yes ? true : !!run.autoApprove, post: x.post });
          },
        });
        console.log(c.green(`✔ ${id}「${res.item.title}」：${{ fix: '开始新的运行进行修改', ignore: '已标记不处理', reopen: '已恢复为待拍板' }[action]}`));
        if (start) {
          // 没能启动（如工具没配置）时撤销拍板，可以直接重试
          try { await start(); } catch (e) { await decideRelatedIssue(runDir, { id, action: 'reopen' }); throw e; }
        }
        break;
      }
      const wf = loadWorkflow(cwd, pos[1] || 'team');
      const task = opts['task-file'] ? fs.readFileSync(opts['task-file'], 'utf8') : opts.task;
      if (!task) throw new Error('需要 --task "需求描述" 或 --task-file 需求.md');
      const inputs = { files: (opts.file || []).map((f) => path.resolve(cwd, f)), links: opts.link || [], dirs: (opts.dir || []).map((d) => path.resolve(cwd, d)) };
      for (const f of inputs.files) if (!fs.existsSync(f)) throw new Error(`素材文件不存在：${f}`);
      const post = postFromOpts(opts);
      const dryRun = !!opts['dry-run'];
      const autoApprove = !!opts.yes;
      // 先判定是否自动拆单：single 照旧单次运行，batch 等批次结束，none 不启动
      const { JobManager } = await import('./jobs.js');
      const ui = createCliUi();
      const mgr = new JobManager({
        makeUi: () => ui,
        onBatchEvent: (t, d) => {
          if (t === 'batch-log') console.log(c.dim(`[batch] ${d.text}`));
        },
      });
      let r;
      try {
        r = dryRun ? { kind: 'single', reason: 'dry-run 不做自动拆单', warnings: [] } : await mgr.batches.autoStart({ cwd, workflow: wf.__file, task, inputs, post, autoApprove, dryRun });
        for (const w of r.warnings || []) console.log(c.yellow(`⚠ ${w}`));
        if (r.kind === 'none') {
          console.log((r.blocked ? c.yellow : c.dim)(r.reason));
          if (r.blocked) process.exitCode = 1;
        } else if (r.kind === 'batch') {
          const b = r.batch;
          console.log(c.bold(`\n自动拆单：批次 ${b.batchId} · ${r.keys.length} 单 · ${(b.groups || []).length} 组`));
          for (const g of b.groups || []) {
            console.log(`  • ${g.id}: [${(g.keys || []).join(', ')}]${g.dependsOn?.length ? ` (依赖 ${g.dependsOn.join(', ')})` : ''}`);
          }
          const finalState = b._promise ? await b._promise : b;
          console.log(c.bold(`\n批次 ${finalState.batchId} 状态：${finalState.status} · 集成：${finalState.integration?.status} · 发布：${finalState.publish?.status}`));
          if (finalState.pauseReason) console.log(c.yellow(`说明：${finalState.pauseReason}`));
          if (finalState.decisionNote) console.log(c.yellow(`待拍板：${finalState.decisionNote}（用 orcha batch decide ${finalState.batchId} <组id> accept|rerun|drop 处理）`));
          const flagged = (finalState.flaggedIssues || []).filter((f) => !f.decided && !(finalState.pendingDecisions || []).includes(f.groupId));
          if (flagged.length) console.log(c.yellow(`需拍板单（只评论、未回写流转）：${flagged.map((f) => f.key).join('、')}（人工核对后用 orcha batch release ${finalState.batchId} <单号> 释放，否则后续批次会扣留它）`));
          const related = (finalState.relatedIssues || []).filter((x) => !x.decided);
          if (related.length) {
            console.log(c.yellow(`审核记录了 ${related.length} 条关联问题（非本次引入，不影响完成；用 orcha run related <runId> 查看和拍板）：`));
            for (const x of related) console.log(`  ${x.level === 'high' ? c.red('[高危]') : '[一般]'} ${x.title}（${x.runId} ${x.id}）`);
          }
          if (!['complete', 'done-partial'].includes(finalState.status)) process.exitCode = 1;
        } else {
          console.log(c.dim(r.reason));
        }
      } finally { ui.close(); }
      if (r.kind === 'single') await runCli(wf, { task, inputs, cfg, cwd, dryRun, autoApprove, post });
      break;
    }
    case 'batch': {
      const { JobManager } = await import('./jobs.js');
      const bcwd = path.resolve(opts.cwd || cwd);
      const sub = pos[1] || 'list';
      const batchId = pos[2];
      const ui = createCliUi();
      const mgr = new JobManager({ makeUi: () => ui });
      try {
        if (sub === 'list') {
          mgr.batches.rebuildWorkspace(bcwd);
          const allBatches = mgr.batches.listBatches(bcwd);
          const list = opts.all ? allBatches : allBatches.filter((b) => !b.archived);
          const hidden = allBatches.length - list.length;
          if (!allBatches.length) console.log('当前目录还没有批次记录');
          if (hidden) console.log(`已隐藏 ${hidden} 个归档批次（加 --all 查看）`);
          for (const b of list) {
            const flagged = (b.flaggedIssues || []).filter((f) => !f.decided).map((f) => f.key);
            console.log(`${b.batchId}  状态=${b.status}${b.archived ? '（已归档）' : ''}  组=${b.groups.length}  集成=${b.integration?.status}  发布=${b.publish?.status}  Token=${fmtTokens(b.usage?.tokens?.total)}${b.pendingDecisions?.length ? `  待拍板=${b.pendingDecisions.join(',')}` : ''}${flagged.length ? `  需拍板单=${flagged.join(',')}` : ''}`);
          }
        } else if (sub === 'status') {
          if (!batchId) throw new Error('请指定 batchId');
          const b = mgr.batches.getBatchStatus(bcwd, batchId);
          if (!b) throw new Error(`找不到批次 ${batchId}`);
          console.log(JSON.stringify(b, null, 2));
        } else if (sub === 'resume') {
          if (!batchId) throw new Error('请指定 batchId');
          const r = await mgr.batches.resumeBatch(bcwd, batchId, { recoverStale: !!opts['recover-stale'], adopt: !!opts.adopt, autoApprove: opts.yes ? true : null });
          const finalState = r._promise ? await r._promise : r;
          console.log(`批次 ${finalState.batchId} 状态：${finalState.status}`);
          if (finalState.status !== 'complete') process.exitCode = 1;
        } else if (sub === 'cancel') {
          if (!batchId) throw new Error('请指定 batchId');
          const r = mgr.batches.cancelBatch(bcwd, batchId);
          console.log(`批次 ${r.batchId} 已取消（状态：${r.status}）`);
        } else if (sub === 'archive' || sub === 'unarchive') {
          if (sub === 'archive' && opts.finished) {
            const ids = mgr.batches.archiveFinished(bcwd);
            console.log(ids.length ? `已归档 ${ids.length} 个批次：${ids.join('、')}` : '没有可归档的批次');
          } else {
            if (!batchId) throw new Error('请指定 batchId');
            mgr.batches.setArchived(bcwd, batchId, sub === 'archive');
            console.log(`批次 ${batchId} 已${sub === 'archive' ? '归档' : '取消归档'}`);
          }
        } else if (sub === 'delete') {
          if (!batchId) throw new Error('请指定 batchId');
          if (!opts.yes) throw new Error('删除后不能恢复，确认删除请加 --yes');
          mgr.batches.deleteBatch(bcwd, batchId);
          console.log(`批次 ${batchId} 已删除（运行记录、代码提交和 Token 统计保留）`);
        } else if (sub === 'publish') {
          if (!batchId) throw new Error('请指定 batchId');
          const r = await mgr.batches.publishBatch(bcwd, batchId);
          console.log(`批次 ${r.batchId} 发布状态：${r.publish?.status}`);
          if (r.status !== 'complete') process.exitCode = 1;
        } else if (sub === 'decide') {
          // orcha batch decide <batchId> <groupId> accept|rerun|drop [--note 意见]
          const groupId = pos[3];
          const action = pos[4];
          if (!batchId || !groupId || !action) throw new Error('用法：orcha batch decide <batchId> <组id> accept|rerun|drop [--note 意见]');
          const r = await mgr.batches.decideGroup(bcwd, batchId, groupId, { action, note: opts.note || '' });
          const finalState = r._promise ? await r._promise : r;
          console.log(`批次 ${finalState.batchId} 状态：${finalState.status}${finalState.decisionNote ? ` · ${finalState.decisionNote}` : ''}${finalState.pauseReason ? ` · ${finalState.pauseReason}` : ''}`);
          if (!['complete', 'done-partial'].includes(finalState.status)) process.exitCode = 1;
        } else if (sub === 'release') {
          // orcha batch release <batchId> <单号>
          const key = pos[3];
          if (!batchId || !key) throw new Error('用法：orcha batch release <batchId> <单号>');
          const r = mgr.batches.releaseFlagged(bcwd, batchId, key);
          // 发布曾失败或结果不确定的批次，评论记录要补发布才会了结（从未发布过的没有评论记录需要了结）
          const publishUnsettled = ['failed', 'uncertain'].includes(r.publish?.status);
          console.log(`批次 ${r.batchId}：已释放 ${key.toUpperCase()}，之后的批次不再扣留它（批次状态：${r.status}）${publishUnsettled ? '；该批次有发布动作失败或结果不确定，执行 orcha batch publish 补发布后才了结它的评论记录' : ''}`);
        } else if (sub === 'waive') {
          if (!batchId) throw new Error('请指定 batchId');
          const r = await mgr.batches.waiveIntegration(bcwd, batchId, { reason: opts.reason || '', unverifiedScope: opts.scope || '', autoPublish: !!opts.publish });
          console.log(`批次 ${r.batchId} 已记录人工豁免（集成：${r.integration?.status}，发布：${r.publish?.status}）`);
        } else {
          throw new Error(`未知 batch 子命令：${sub}`);
        }
      } finally { ui.close(); }
      break;
    }
    case 'skills': {
      const ids = pos[1] ? [pos[1]] : Object.keys(cfg.detected);
      for (const id of ids) {
        const def = toolDef(cfg, id);
        if (!def) { console.log(c.red(`未知工具 ${id}`)); continue; }
        console.log(c.bold(`\n${id} · ${def.name}`));
        const info = inspectSkills(def, cwd);
        if (!Object.keys(info).length) { console.log(c.dim('  未发现（或未配置 skillDirs）')); continue; }
        const label = { skill: 'Skill', command: '斜杠命令', agent: '子代理', plugin: '插件', rules: '规则文件', mcp: 'MCP 配置' };
        for (const [kind, list] of Object.entries(info)) for (const { path: p, items } of list) {
          console.log(`  ${(label[kind] || kind).padEnd(8)} ${c.dim(p)}`);
          if (items[0] !== '(存在)') console.log(`           ${items.slice(0, 30).join('  ')}${items.length > 30 ? c.dim(` …共 ${items.length} 个`) : ''}`);
        }
      }
      console.log(c.dim('\n这些能力由各 CLI 自己加载；在工作流步骤里用 "use": [...] 指定要优先使用的能力。'));
      break;
    }
    case 'stats': {
      const st = computeStats(Number(opts.days || 30));
      if (!st.total) { console.log('还没有统计数据'); break; }
      const table = (title, rows) => {
        console.log(c.bold(`\n${title}`));
        console.log(c.dim('  名称                         次数  成功率  平均耗时   超时  追问  续接    Token总计  费用(USD)  上下文峰值  大输出'));
        for (const a of rows)
          console.log(`  ${a.name.padEnd(28)} ${String(a.n).padStart(4)}  ${(a.okRate * 100).toFixed(0).padStart(5)}%  ${(a.avgMs / 1000).toFixed(0).padStart(6)}s  ${String(a.timeout).padStart(5)}  ${String(a.asks).padStart(4)}  ${String(a.resumed || 0).padStart(4)}  ${fmtTokens(a.tokensTotal).padStart(10)}  ${(a.cost ? a.cost.toFixed(3) : '-').padStart(9)}  ${(a.peakContextMax ? fmtTokens(a.peakContextMax) : '-').padStart(10)}  ${String(a.toolOutputsBig || 0).padStart(6)}`);
      };
      const tokSum = st.tokens?.total ? `，累计 Token ${fmtTokens(st.tokens.total)}（新入 ${fmtTokens(st.tokens.in)} / 缓 ${fmtTokens(st.tokens.cacheRead)} / 出 ${fmtTokens(st.tokens.out)}）` : '';
      const obsSum = st.peakContextMax ? `，主会话上下文峰值 ${fmtTokens(st.peakContextMax)}，工具输出>8KB ${st.toolOutputsBig || 0} 次` : '';
      console.log(c.dim(`最近 ${st.days} 天，共 ${st.total} 次调用${tokSum}${obsSum}`));
      table('按工具', st.byTool); table('按角色 → 工具', st.byRole); table('按工作流步骤', st.byStep);
      break;
    }
    case 'schedule': {
      const S = await import('./schedule.js');
      const sub = pos[1] || 'list';
      if (sub === 'list') {
        const list = S.loadSchedules();
        if (!list.length) console.log('还没有定时任务');
        for (const x of list) {
          console.log(`${x.enabled ? c.green('●') : c.dim('○')} ${x.id}  ${c.bold(x.name)}  ${S.describeWhen(x.when)}  ${c.dim(x.approval === 'wait' ? '等我拍板' : '无人值守')}`);
          console.log(c.dim(`    ${x.cwd} · ${path.basename(x.workflow, '.json')} · 下次 ${x.nextRun ? new Date(x.nextRun).toLocaleString() : '-'} · 上次 ${x.lastStatus || '-'}`));
        }
      } else if (sub === 'add') {
        const when = opts.cron ? { kind: 'cron', expr: opts.cron } : opts.at ? { kind: 'once', at: opts.at } : opts.every ? { kind: 'interval', hours: +opts.every }
          : opts.weekdays ? { kind: 'weekly', days: [1, 2, 3, 4, 5], time: opts.weekdays } : { kind: 'daily', time: opts.daily || '09:00' };
        const wcwd = path.resolve(opts.cwd || cwd);
        const wf = loadWorkflow(wcwd, opts.workflow || 'quick');
        const x = S.upsertSchedule({
          name: opts.name, cwd: wcwd, workflow: wf.__file,
          task: opts['task-file'] ? fs.readFileSync(opts['task-file'], 'utf8') : opts.task,
          inputs: { files: (opts.file || []).map((f) => path.resolve(cwd, f)), links: opts.link || [], dirs: (opts.dir || []).map((d) => path.resolve(cwd, d)) },
          when, approval: opts.wait ? 'wait' : 'auto',
          post: postFromOpts(opts),
        });
        console.log(c.green(`已添加 ${x.id}：${S.describeWhen(x.when)}，下次 ${new Date(x.nextRun).toLocaleString()}`));
        if (x.approval === 'wait') console.log(c.yellow('"等我拍板"的计划需要桌面版开着（或 orcha ui），由界面弹窗拍板。'));
      } else if (sub === 'rm') { S.deleteSchedule(pos[2]); console.log('已删除'); }
      else if (sub === 'enable' || sub === 'disable') { S.setEnabled(pos[2], sub === 'enable'); console.log('已更新'); }
      break;
    }
    case 'scheduler': {
      const S = await import('./schedule.js');
      const { JobManager } = await import('./jobs.js');
      const stamp = () => new Date().toLocaleTimeString();
      const mgr = new JobManager({
        makeUi: (job) => {
          const tag = c.cyan(`[${path.basename(job.cwd)}#${job.id}]`);
          return {
            event(type, d) {
              if (type === 'step') console.log(`${stamp()} ${tag} ━━ ${d.title}`);
              else if (type === 'info' && d.level !== 'dim') console.log(`${stamp()} ${tag} ${d.text}`);
              else if (type === 'tool-done') console.log(`${stamp()} ${tag} ${d.tool} ${d.ok ? '完成' : '失败'} ${(d.ms / 1000).toFixed(0)}s`);
              else if (type === 'artifact') console.log(`${stamp()} ${tag} 📄 ${d.title}：${d.file}`);
              else if (type === 'error') console.log(`${stamp()} ${tag} ${c.red('✘ ' + d.message)}`);
              else if (type === 'done') console.log(`${stamp()} ${tag} ${d.flagged ? c.yellow(`⚠ 完成（待拍板：${(d.flaggedKeys || []).join('、') || '见 post.md'}）`) : d.arbitrated ? c.yellow('⚖ 完成（AI拍板）') : d.unmet ? c.yellow('⚠ 完成（未达标）') : c.green('✔ 完成')} ${d.runDir}`);
            },
            approve: async () => ({ decision: 'y' }), answer: async () => 'auto', confirm: async () => false,
            choose: async ({ options }) => options[0].key, pickFile: async () => null, interactive: async () => 0,
            defer: async ({ title, reason }) => console.log(`${stamp()} ${tag} ${c.yellow(`⏸ 需要人工拍板（${title}）：${reason || ''}`)}`),
          };
        },
        onChange: (j) => { if (j.status === 'queued' && j.queuedReason) console.log(`${stamp()} [${j.project}#${j.id}] 排队：${j.queuedReason}`); },
      });
      S.startScheduler({
        owner: 'cli',
        onLog: (lvl, t) => console.log(`${stamp()} ${lvl === 'warn' ? c.yellow(t) : t}`),
        onDue: async (x) => {
          if (x.approval === 'wait') console.log(c.yellow(`${stamp()} 计划"${x.name}"设置为"等我拍板"，命令行后台模式没有界面，改为无人值守执行`));
          await S.runScheduleWithManager(x, mgr, {
            onLog: (lvl, t) => console.log(`${stamp()} ${lvl === 'warn' ? c.yellow(t) : t}`),
            forceUnattended: true,
          });
        },
      });
      console.log(c.green('orcha 定时任务后台已启动，按 Ctrl+C 退出。'));
      process.on('SIGINT', () => { mgr.stopAll(); process.exit(0); });
      await new Promise(() => {});
      break;
    }
    case 'ui': {
      const { startServer } = await import('../desktop/server.js');
      const { url } = await startServer({ port: Number(opts.port || 7788), open: !opts['no-open'] });
      console.log(c.green(`orcha 图形界面已启动：${url}`));
      console.log(c.dim('只监听本机 127.0.0.1；关闭这个窗口即退出。'));
      await new Promise(() => {});
      break;
    }
    default:
      console.log(HELP);
  }
}
