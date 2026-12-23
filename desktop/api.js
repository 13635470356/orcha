// 桌面版/网页版共用的 API 层：与传输方式无关（Electron IPC 或本地 HTTP）。
// send(channel, payload) 推送给界面：run:event | run:end | ui:request | ui:cancel
// platform 提供原生能力：pickFolder / pickFile / attention / openPath / showItem（可缺省）
import fs from 'node:fs';
import path from 'node:path';
import {
  loadConfig, saveConfig, toolDef, allToolIds, listWorkflowsDetailed, loadWorkflow,
  saveWorkflow, deleteWorkflow, HOME_DIR, BUILTIN_WF_DIR,
} from '../src/config.js';
import { detectAll } from '../src/detect.js';
import { resolveTool, planResume, runLightDraftCall } from '../src/runner.js';
import { computeStats } from '../src/stats.js';
import { inspectSkills } from '../src/skills.js';
import { runInNewConsole } from '../src/proc.js';
import crypto from 'node:crypto';
import { JobManager } from '../src/jobs.js';
import * as S from '../src/schedule.js';
import { JIRA_DEFAULTS } from '../src/jira.js';
import { inspectRunPost, executeManualPost, normalizePost, decideFlaggedIssue, effectiveRunStatus, getRunFlaggedItems, extractDecisionContext, buildHandoffPayload, buildFollowUpTask, inheritRunPost, getProtectedBranches, relatedFixContext, decideRelatedIssue } from '../src/postrun.js';
import { loadRelatedIssues } from '../src/related-issues.js';
import { extractRemainingKeysFromRun } from '../src/batch.js';
import { resolveTargetRepos } from '../src/repo-lock.js';
import { prepareTaskBranches, describeBranchPlan } from '../src/branch-preflight.js';

export function createApi({ send, platform = {}, scheduler = true, owner = 'desktop' }) {
  const pending = new Map(); // 请求 id → { resolve, reject, jobId }
  let seq = 0;
  // 运行记录目录：优先查 .orcha/runs/<id>，兼容旧项目 .aiflow/runs/<id>
  const resolveRunDir = (cwd, id) => {
    const clean = path.basename(id);
    const cur = path.join(cwd, '.orcha', 'runs', clean);
    if (fs.existsSync(cur)) return cur;
    const legacy = path.join(cwd, '.aiflow', 'runs', clean);
    return fs.existsSync(legacy) ? legacy : cur;
  };
  // 运行记录用的工作流：优先记录里的文件路径，没有再按名称查找
  const runWorkflowRef = (dir) => {
    const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    return r.workflowFile && fs.existsSync(r.workflowFile) ? r.workflowFile : r.workflow;
  };
  // Windows 路径不区分大小写
  const samePath = (a, b) => { const n = (p) => path.resolve(p).replace(/[\\/]+$/, ''); return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b); };
  const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const findStepById = (steps, id) => {
    for (const s of steps || []) {
      if (s.id === id) return s;
      const hit = findStepById(s.steps, id);
      if (hit) return hit;
    }
    return null;
  };
  // 这条运行记录是哪个定时任务跑出来的
  const scheduleOfRun = (dir) => S.loadSchedules().find((x) => (x.history || []).some((y) => y.runDir && samePath(y.runDir, dir)));

  const wait = (id, jobId) => new Promise((resolve, reject) => pending.set(id, { resolve, reject, jobId }));
  const jobTag = (job) => ({ jobId: job.id, project: path.basename(job.cwd), cwd: job.cwd, task: job.task.slice(0, 80) });

  // 每个任务一个界面适配器：事件和请求都带上 jobId，界面据此分到对应任务
  function makeUi(job) {
    const request = (kind, payload) => {
      const id = ++seq;
      send('ui:request', { id, kind, payload: { ...payload, ...jobTag(job) } });
      platform.attention?.(kind, { ...payload, project: path.basename(job.cwd) });
      jobs.setWaiting(job.id, true);
      return wait(id, job.id).finally(() => {
        if (![...pending.values()].some((p) => p.jobId === job.id)) jobs.setWaiting(job.id, false);
      });
    };
    const ui = {
      event: (type, data) => send('run:event', { jobId: job.id, type, data, at: Date.now() }),
      approve: (p) => request('approve', p),
      answer: (p) => request('answer', p),
      confirm: (p) => request('confirm', p),
      choose: (p) => request('choose', p),
      defer: async (p) => {
        send('run:event', { jobId: job.id, type: 'info', data: { level: 'warn', text: `⏸ ${p?.title || p?.stepId || ''} 需要人工拍板：${p?.reason || ''}` }, at: Date.now() });
        platform.attention?.('approve', { ...p, project: path.basename(job.cwd) });
      },
      async pickFile(p) { return platform.pickFile ? platform.pickFile(p) : request('pickFile', p); },
      // 前台子 agent：在新控制台窗口里运行真实 CLI；窗口关闭或你点"我已完成"都会继续
      async interactive({ tool, name, exe, args, cwd, promptFile, signal }) {
        const id = ++seq;
        send('ui:request', { id, kind: 'interactive', payload: { tool, name, promptFile, ...jobTag(job) } });
        platform.attention?.('interactive', { name, project: path.basename(job.cwd) });
        jobs.setWaiting(job.id, true);
        const proc = runInNewConsole(exe, args, { cwd, title: `orcha · ${path.basename(job.cwd)} · ${name}`, signal })
          .then((code) => ({ code }), (e) => ({ error: e.message }));
        const user = wait(id, job.id).then(() => ({ user: true }), () => ({ stopped: true }));
        const r = await Promise.race([proc, user]);
        jobs.setWaiting(job.id, false);
        if (!r.user) { pending.delete(id); send('ui:cancel', { id }); }
        if (r.error) ui.event('info', { level: 'err', text: `无法打开新窗口：${r.error}` });
        return r.code ?? 0;
      },
    };
    return ui;
  }

  const jobs = new JobManager({
    makeUi,
    onChange: (job) => {
      send('job:update', job);
      if (['done', 'done-arbitrated', 'done-flagged', 'awaiting-approval', 'failed'].includes(job.status)) platform.notifyDone?.(job);
    },
    onBatchEvent: (type, data) => {
      // 复用现有 preload 白名单通道（run:event / sched:log），不破坏 preload 契约
      if (type === 'batch-log') {
        send('sched:log', { level: data.level || 'info', text: data.text });
        if (data.notify) platform.notifyText?.(data.text);
      }
      else send('run:event', { jobId: '__batch__', type, data, at: Date.now() });
    },
  });

  // 定时任务：使用与 CLI 相同的共用编排入口（runScheduleWithManager）
  let sched = null;
  const schedLog = [];
  const pushSchedLog = (level, text) => {
    schedLog.unshift({ at: new Date().toISOString(), level, text });
    schedLog.length = Math.min(schedLog.length, 100);
    send('sched:log', { level, text });
  };
  const launchSchedule = async (x) => {
    const r = await S.runScheduleWithManager(x, jobs, { cfg: loadConfig(), onLog: pushSchedLog });
    if (r.kind === 'batch') return { kind: 'batch', batch: r.batch, jobs: [] };
    // 不启动：blocked=true 为需人工处理（已记 paused 并停用该计划，界面需刷新开关状态），false 为未发现待处理单
    if (r.kind === 'none') { send('sched:changed', {}); if (r.blocked) platform.notifyText?.(`定时任务"${x.name}"未启动：${r.reason}`); return { kind: 'none', reason: r.reason, blocked: !!r.blocked, jobs: [], batch: null }; }
    return { kind: 'jobs', jobs: r.jobs || [], batch: null };
  };
  if (scheduler) {
    sched = S.startScheduler({
      owner,
      onLog: pushSchedLog,
      onDue: async (x) => {
        await launchSchedule(x);
        send('sched:changed', {});
      },
    });
  }

  const toolsView = (cfg) => ({
    main: cfg.main,
    tools: allToolIds(cfg).map((id) => {
      const d = toolDef(cfg, id);
      return { id, name: d.name, strengths: d.strengths || '', note: d.note || '', unverified: !!d.unverified, custom: !!cfg.custom[id], detected: cfg.detected[id] || null };
    }),
  });

  const handlers = {
    'app:info': () => ({ home: HOME_DIR, builtin: BUILTIN_WF_DIR, platform: process.platform, desktop: !!platform.desktop, recent: loadConfig().recentProjects || [] }),
    'app:settings': () => { const c = loadConfig(); return { maxConcurrent: c.maxConcurrent || 3, trayOnClose: c.trayOnClose !== false, openAtLogin: !!c.openAtLogin }; },
    'app:saveSettings': (p) => {
      const cfg = loadConfig();
      if (p.maxConcurrent != null) cfg.maxConcurrent = Math.max(1, Math.min(10, +p.maxConcurrent || 3));
      if (p.trayOnClose != null) cfg.trayOnClose = !!p.trayOnClose;
      if (p.openAtLogin != null) { cfg.openAtLogin = !!p.openAtLogin; platform.setOpenAtLogin?.(cfg.openAtLogin); }
      saveConfig(cfg);
      jobs.pump();
      return true;
    },

    'tools:list': () => toolsView(loadConfig()),
    'tools:detect': () => {
      const cfg = loadConfig();
      cfg.detected = Object.fromEntries(Object.entries(detectAll(cfg)).filter(([, v]) => v));
      if (!cfg.main || !cfg.detected[cfg.main]) {
        cfg.main = ['claude', 'codex', 'agy', 'gemini', 'opencode'].find((id) => cfg.detected[id]) || Object.keys(cfg.detected)[0] || null;
      }
      saveConfig(cfg);
      return toolsView(cfg);
    },
    'tools:setMain': (id) => {
      const cfg = loadConfig();
      if (!cfg.detected[id]) throw new Error(`${id} 未检测到`);
      cfg.main = id; saveConfig(cfg);
      return toolsView(cfg);
    },
    'tools:skills': (id, cwd) => inspectSkills(toolDef(loadConfig(), id), cwd || process.cwd()),

    'config:get': () => {
      const c = loadConfig();
      return {
        defaultTimeoutMin: c.defaultTimeoutMin,
        fullStreamLog: !!c.fullStreamLog,
        lightModel: c.lightModel || '',
        batchTestCmd: c.batchTestCmd || '',
        overrides: c.overrides,
        custom: c.custom,
        integrations: c.integrations || {},
        commit: c.commit || {},
        jiraDefaults: JIRA_DEFAULTS,
      };
    },
    'config:save': (patch) => {
      const cfg = loadConfig();
      for (const k of ['defaultTimeoutMin', 'fullStreamLog', 'lightModel', 'batchTestCmd', 'overrides', 'custom', 'integrations', 'commit']) {
        if (k in patch) cfg[k] = k === 'fullStreamLog' ? !!patch[k] : patch[k];
      }
      saveConfig(cfg);
      return true;
    },

    'wf:list': (cwd) => listWorkflowsDetailed(cwd || process.cwd()),
    'wf:load': (cwd, file) => {
      const cfg = loadConfig();
      const wf = loadWorkflow(cwd || process.cwd(), file);
      const resolved = {};
      const walk = (steps) => steps.forEach((s) => {
        const t = s.type || 'agent';
        if (t === 'parallel' && s.steps) walk(s.steps);
        else if (t === 'parallel') resolved[s.id] = (s.roles || s.tools || []).map((r) => resolveTool(r, wf, cfg)).join(' + ');
        else if (t === 'agent' || t === 'interactive') resolved[s.id] = resolveTool(s.tool || s.role, wf, cfg);
        if (t === 'loop') walk(s.steps || []);
      });
      walk(wf.steps || []);
      const { __file, ...clean } = wf;
      return { wf: clean, file: __file, resolved };
    },
    'wf:save': ({ cwd, scope, name, wf }) => saveWorkflow(cwd || process.cwd(), scope, name, wf),
    'wf:delete': (file) => { deleteWorkflow(file); return true; },

    'stats:get': (days) => computeStats(days || 30),

    'file:read': (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null),
    'os:pickFiles': async () => (platform.pickFiles ? platform.pickFiles() : { unsupported: true }),
    // 拖进来的文件（或网页版上传的文件）先存到 ~/.orcha/uploads，运行时再复制进本次记录
    'inputs:upload': ({ name, base64 }) => {
      const buf = Buffer.from(base64, 'base64');
      if (buf.length > 80 * 1024 * 1024) throw new Error('单个文件不能超过 80MB');
      const dir = path.join(HOME_DIR, 'uploads', crypto.randomBytes(6).toString('hex'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, path.basename(name).replace(/[\\/:*?"<>|]/g, '_'));
      fs.writeFileSync(file, buf);
      return file;
    },
    'runs:list': (cwd) => {
      const seen = new Map();
      const activeRunDirs = jobs.list().filter((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir).map((j) => j.runDir);
      const isRunActive = (dir) => activeRunDirs.some((d) => samePath(d, dir));
      for (const base of [path.join(cwd, '.orcha', 'runs'), path.join(cwd, '.aiflow', 'runs')]) {
        if (!fs.existsSync(base)) continue;
        for (const id of fs.readdirSync(base)) {
          if (seen.has(id)) continue;
          try {
            const dir = path.join(base, id);
            const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
            const status = effectiveRunStatus(r);
            const unresolvedFlagged = getRunFlaggedItems(r).filter((f) => !f.decided).length;
            const hbAge = Date.now() - Date.parse(r.updatedAt || r.startedAt || 0);
            const stale = status === 'running' && !isRunActive(dir) && hbAge > 5 * 60 * 1000;
            const unresolvedRelated = loadRelatedIssues(dir).filter((x) => !x.decided).length;
            seen.set(id, { id, dir, unresolvedRelated, workflow: r.workflow, task: (r.task || '').slice(0, 200), status, unresolvedFlagged, stale, stopReason: r.stopReason || null, parentRunId: r.parentRunId || null, handoffKey: r.handoff?.key || null, startedAt: r.startedAt, updatedAt: r.updatedAt, endedAt: r.endedAt, error: r.error, artifacts: (r.artifacts || []).length, calls: (r.calls || []).length, inputs: (r.inputs || []).length });
          } catch { /* 忽略损坏记录 */ }
        }
      }
      return [...seen.values()].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, 200);
    },
    'runs:get': (cwd, id) => {
      const dir = resolveRunDir(cwd, id);
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
      const inJobs = jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir && samePath(j.runDir, dir));
      const hbAge = Date.now() - Date.parse(r.updatedAt || r.startedAt || 0);
      const stale = r.status === 'running' && !inJobs && hbAge > 5 * 60 * 1000;
      const decisionContext = r.decisionContext?.version === 1 ? r.decisionContext : extractDecisionContext(r, dir);
      return { ...r, status: effectiveRunStatus(r), dir, stale, decisionContext, relatedIssues: loadRelatedIssues(dir) };
    },
    // 拍板后 / 增量修改预览：返回拍板上下文、能否跳过重新定位、默认实现模型、继承分支与未提交改动守卫
    'runs:handoffInfo': (cwd, id, key = '') => {
      const dir = resolveRunDir(cwd, id);
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
      const cfg = loadConfig();
      const decisionContext = r.decisionContext?.version === 1 ? r.decisionContext : extractDecisionContext(r, dir);
      const wf = (() => { try { return loadWorkflow(cwd, runWorkflowRef(dir)); } catch { return null; } })();
      const implStep = wf ? findStepById(wf.steps, 'impl') : null;
      const defaultImplModel = implStep?.model || (implStep && wf?.models?.[implStep.id]) || (implStep?.role && wf?.models?.[implStep.role]) || '';
      let dirtyRepos = [];
      try { dirtyRepos = inspectRunPost(dir, cfg).repos || []; } catch { dirtyRepos = []; }
      const post = inheritRunPost(r, null, getProtectedBranches(loadConfig()));
      const cleanKey = String(key || '').trim().toUpperCase();
      const matchedItem = cleanKey
        ? (decisionContext.items || []).find((x) => String(x.key || '').toUpperCase() === cleanKey) || null
        : (decisionContext.items || [])[0] || null;
      return {
        runId: r.id,
        status: effectiveRunStatus(r),
        decisionContext,
        item: matchedItem,
        canSkipLocate: !!decisionContext.canSkipLocate,
        locateUnresolved: !!decisionContext.locateUnresolved,
        hasImplStep: !!implStep,
        defaultImplModel,
        post,
        targetBranch: post.branch || r.targetBranch || r.postResult?.branch || '',
        hasUncommittedChanges: dirtyRepos.length > 0,
        dirtyRepos,
      };
    },
    // 继续执行前的预览：从哪一步继续、失败步骤有没有可采用的输出、原来的拍板方式
    'runs:resumeInfo': (cwd, id) => {
      const dir = resolveRunDir(cwd, id);
      const wf = loadWorkflow(cwd, runWorkflowRef(dir));
      const p = planResume(dir, wf);
      // 旧记录没存拍板方式：如果是定时任务跑出来的，按定时任务的设置
      const sched = scheduleOfRun(dir);
      const autoApprove = p.run.autoApprove ?? (sched ? sched.approval !== 'wait' : false);
      return { step: p.step, index: p.index, total: wf.steps.length, loopResume: p.loopResume || null, adopt: p.adopt, autoApprove, post: normalizePost(p.run.post || sched?.post), wfBranch: wf.branch || null, targetBranch: p.run.targetBranch || '' };
    },
    'runs:postInfo': (cwd, id) => {
      const dir = resolveRunDir(cwd, id);
      return inspectRunPost(dir, loadConfig());
    },
    'run:post': async ({ cwd, runId, branch, mode, dirs }) => {
      const dir = resolveRunDir(cwd, runId);
      if (jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir && samePath(j.runDir, dir))) {
        throw new Error('这条记录正在运行中，请等它结束后再操作');
      }
      return executeManualPost(dir, { cfg: loadConfig(), branch, mode, selectedDirs: dirs });
    },
    // 处理单次运行记录里的待拍板 Jira 单：action = accept | rerun | dismiss
    'run:decideFlagged': async ({ cwd, runId, key, action, note = '', skipLocate = true, implModel = '', autoApprove, post }) => {
      const dir = resolveRunDir(cwd, runId);
      if (jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir && samePath(j.runDir, dir))) {
        throw new Error('这条记录正在运行中，请等它结束后再操作');
      }
      const cfg = loadConfig();
      if (action === 'rerun') {
        let dirty = [];
        try { dirty = inspectRunPost(dir, cfg).repos || []; } catch { dirty = []; }
        if (dirty.length) {
          throw new Error(`原记录在 ${dirty.map((x) => x.name).join('、')} 还有未提交的代码改动；请先在记录详情点击「建分支 / 提交」完成本地提交，再发起增量修改，以免前序改动被跳过`);
        }
      }
      const wf = (() => { try { return loadWorkflow(cwd, runWorkflowRef(dir)); } catch { return null; } })();
      const draft = (prompt, k) => runLightDraftCall({
        prompt, cfg, cwd, runDir: path.join(dir, 'jira', '_drafts'), wf,
        stepId: '_post', title: `人工确认补写 Jira ${k}`, stage: 'post-draft', keyTag: `${k}.confirm`,
      });
      const onRerun = ({ rerunTask, handoff, run }) => {
        const useAuto = autoApprove !== undefined ? !!autoApprove : !!run.autoApprove;
        const usePost = inheritRunPost(run, post || null, getProtectedBranches(cfg));
        const job = jobs.start({
          cwd,
          workflow: runWorkflowRef(dir),
          task: rerunTask,
          inputs: { files: [], links: [], dirs: run.dirs || [] },
          autoApprove: useAuto,
          post: usePost,
          handoff,
        });
        return { jobId: job.id, job };
      };
      const res = await decideFlaggedIssue(dir, { key, action, note, skipLocate, implModel, cfg, draft, onRerun });
      const decisionContext = res.run.decisionContext?.version === 1 ? res.run.decisionContext : extractDecisionContext(res.run, dir);
      return { ...res, run: { ...res.run, status: effectiveRunStatus(res.run), dir, decisionContext } };
    },
    // 关联问题继续修改前的预览：默认收尾设置、拍板方式与未提交改动
    'runs:relatedInfo': (cwd, id) => {
      const dir = resolveRunDir(cwd, id);
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
      const { post, dirtyRepos } = relatedFixContext(r, dir, loadConfig());
      return { runId: r.id, post, dirtyRepos, autoApprove: !!r.autoApprove };
    },
    // 对审核记录的一条关联问题拍板：action = fix（新开一次运行）| ignore | reopen（撤销拍板）
    'run:decideRelated': async ({ cwd, runId, id, action, note = '', autoApprove, post }) => {
      const dir = resolveRunDir(cwd, runId);
      if (jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir && samePath(j.runDir, dir))) {
        throw new Error('这条记录正在运行中，请等它结束后再操作');
      }
      const onFix = ({ run, task, handoff, inputs, post: usePost }) => {
        const job = jobs.start({ cwd, workflow: runWorkflowRef(dir), task, inputs, autoApprove: autoApprove !== undefined ? !!autoApprove : !!run.autoApprove, post: usePost, handoff });
        return { jobId: job.id, job };
      };
      return decideRelatedIssue(dir, { id, action, note, post: post ? { branch: '', ...normalizePost(post) } : null, cfg: loadConfig(), onFix });
    },
    // 基于任意已结束记录（普通完成 / 非 Jira 待拍板等）发起带意见增量修改，默认复用前序定位跳过 locate
    'run:followUp': async ({ cwd, runId, note = '', key = '', skipLocate = true, implModel = '', autoApprove, post }) => {
      const dir = resolveRunDir(cwd, runId);
      const runFile = path.join(dir, 'run.json');
      if (!fs.existsSync(runFile)) throw new Error(`运行记录不存在：${runFile}`);
      if (jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status) && j.runDir && samePath(j.runDir, dir))) {
        throw new Error('这条记录正在运行中，请等它结束后再操作');
      }
      const r = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      if (r.status === 'running' && pidAlive(r.pid)) {
        throw new Error('这条记录正在运行中，请等它结束后再操作');
      }
      const cleanNote = String(note || '').trim();
      if (!cleanNote) throw new Error('请填写你的拍板结论或增量修改意见');
      const cfg = loadConfig();
      let dirty = [];
      try { dirty = inspectRunPost(dir, cfg).repos || []; } catch { dirty = []; }
      if (dirty.length) {
        const hint = r.status === 'awaiting-approval'
          ? '请先在记录详情点击「继续执行」或先「建分支 / 提交」形成本地提交检查点，再发起新的增量修改'
          : '请先在记录详情点击「建分支 / 提交」完成本地提交，再发起新的增量修改';
        throw new Error(`原记录在 ${dirty.map((x) => x.name).join('、')} 还有未提交的代码改动；${hint}，以免前序改动被当作旧脏文件跳过`);
      }
      const cleanKey = String(key || '').trim().toUpperCase();
      const task = buildFollowUpTask(r, cleanNote, { key: cleanKey });
      const handoff = buildHandoffPayload(r, dir, { key: cleanKey, note: cleanNote, skipLocate, implModel });
      const useAuto = autoApprove !== undefined ? !!autoApprove : !!r.autoApprove;
      const usePost = inheritRunPost(r, post || null, getProtectedBranches(cfg));
      const job = jobs.start({
        cwd,
        workflow: runWorkflowRef(dir),
        task,
        inputs: { files: [], links: [], dirs: r.dirs || [] },
        autoApprove: useAuto,
        post: usePost,
        handoff,
      });
      const now = new Date().toISOString();
      r.followUps = Array.isArray(r.followUps) ? r.followUps : [];
      r.followUps.push({ jobId: job.id, key: cleanKey || undefined, note: cleanNote, skipLocate: handoff.skipLocate, implModel: handoff.implModel || undefined, at: now });
      r.updatedAt = now;
      fs.writeFileSync(runFile, JSON.stringify(r, null, 2));
      return { ok: true, job, handoff: { parentRunId: handoff.parentRunId, skipLocate: handoff.skipLocate, implModel: handoff.implModel } };
    },
    // 按需检查某条历史记录的剩余未处理 Jira 单子（不拖慢 runs:list 列表刷新）
    'runs:pendingJira': async (cwd, id, opts = {}) => {
      const dir = resolveRunDir(cwd, id);
      return extractRemainingKeysFromRun(dir, loadConfig(), { checkLive: opts.checkLive !== false });
    },

    // ───── 批次规划与隔离执行（只接受服务端保存的有效计划） ─────
    'batch:plan': async (opts) => jobs.batches.planBatch(opts),
    'batch:updatePlan': ({ cwd, planId, edits }) => jobs.batches.updatePlan(cwd, planId, edits),
    'run:startBatch': async (opts) => {
      const r = await jobs.batches.startBatch(opts);
      const { _promise, ...view } = r;
      return view;
    },
    'batch:resume': async ({ cwd, batchId, recoverStale, adopt, autoApprove, integrationTestCmd }) => {
      const r = await jobs.batches.resumeBatch(cwd, batchId, { recoverStale, adopt, autoApprove, integrationTestCmd });
      const { _promise, ...view } = r;
      return view;
    },
    // 对无人值守批次搁置的待拍板组拍板：action = accept | rerun | drop
    'batch:decide': async ({ cwd, batchId, groupId, action, note }) => {
      const r = await jobs.batches.decideGroup(cwd, batchId, groupId, { action, note });
      const { _promise, ...view } = r;
      return view;
    },
    // 释放批次里被审核标为需拍板的单子（不在待拍板清单里的组）：之后的批次不再扣留它
    'batch:release': ({ cwd, batchId, key }) => jobs.batches.releaseFlagged(cwd, batchId, key),
    'batch:cancel': ({ cwd, batchId }) => jobs.batches.cancelBatch(cwd, batchId),
    // 归档只隐藏显示；先归档才能删除
    'batch:archive': ({ cwd, batchId, archived = true }) => jobs.batches.setArchived(cwd, batchId, archived),
    'batch:archiveFinished': ({ cwd }) => jobs.batches.archiveFinished(cwd),
    'batch:delete': ({ cwd, batchId }) => jobs.batches.deleteBatch(cwd, batchId),
    'batch:status': ({ cwd, batchId }) => jobs.batches.getBatchStatus(cwd, batchId),
    'batch:list': (cwd) => {
      if (!cwd) return [];
      jobs.batches.rebuildWorkspace(cwd);
      return jobs.batches.listBatches(cwd);
    },
    'batch:publish': async ({ cwd, batchId }) => jobs.batches.publishBatch(cwd, batchId),
    'batch:waive': async ({ cwd, batchId, reason, unverifiedScope, autoPublish }) => jobs.batches.waiveIntegration(cwd, batchId, { reason, unverifiedScope, autoPublish }),
    'os:pickFolder': async (title) => (platform.pickFolder ? platform.pickFolder(title) : { unsupported: true }),
    'os:openPath': async (p) => { await platform.openPath?.(p); return true; },
    'os:showItem': (p) => { platform.showItem?.(p); return true; },

    'project:use': (cwd) => {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('文件夹不存在');
      const cfg = loadConfig();
      cfg.recentProjects = [cwd, ...(cfg.recentProjects || []).filter((p) => p !== cwd)].slice(0, 8);
      saveConfig(cfg);
      return { cwd, isGit: fs.existsSync(path.join(cwd, '.git')), recent: cfg.recentProjects };
    },

    // ───── 任务（可同时运行多个，不同项目并行，同一项目排队） ─────
    'jobs:list': () => jobs.list(),
    'jobs:pending': () => [...pending.keys()],
    // 自动拆单：按需求判断单次运行 / 批次运行 / 不启动（与 CLI、定时任务共用 autoStart 判定）
    'run:start': async ({ cwd, file, task, inputs, dryRun, autoApprove, post }) => {
      const opts = { cwd, workflow: file, task, inputs, dryRun: !!dryRun, autoApprove: !!autoApprove, post: normalizePost(post) };
      // dry-run 只预览每步调用，不做自动拆单（不访问 Jira、不落批次清单）
      const r = opts.dryRun ? { kind: 'single', reason: 'dry-run 不做自动拆单', warnings: [] } : await jobs.batches.autoStart(opts);
      if (r.kind === 'single') return { kind: 'single', ...jobs.start(opts), warnings: r.warnings };
      if (r.kind === 'batch') {
        const { _promise, ...view } = r.batch;
        // 批次在后台执行：异常通过批次日志推送，避免未处理的 rejection
        _promise?.catch((e) => jobs.batches.emit('batch-log', { level: 'err', text: `批次 ${view.batchId} 执行异常：${e.message}` }));
        return { kind: 'batch', ...view, keys: r.keys, warnings: r.warnings };
      }
      return { kind: 'none', reason: r.reason, blocked: r.blocked, warnings: r.warnings };
    },
    'run:resume': ({ cwd, runId, adopt, autoApprove, post }) => {
      const id = path.basename(runId);
      const dir = resolveRunDir(cwd, id);
      if (jobs.list().some((j) => ['queued', 'running', 'waiting'].includes(j.status)
        && ((j.runDir && samePath(j.runDir, dir)) || (j.resume?.runId === id && samePath(j.cwd, cwd))))) throw new Error('这条记录已在运行或排队');
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
      // 定时任务跑出来的记录：续跑结果也记进该定时任务的历史
      const sched = scheduleOfRun(dir);
      return jobs.start({ cwd, workflow: runWorkflowRef(dir), task: r.task, inputs: null, autoApprove: !!autoApprove, post, resume: { runId: id, adopt: !!adopt },
        ...(sched ? { source: 'schedule', scheduleId: sched.id, scheduleName: sched.name } : {}) });
    },
    'run:stop': (jobId) => {
      for (const [id, p] of pending) if (p.jobId === jobId) { pending.delete(id); p.reject(new Error('已停止')); send('ui:cancel', { id }); }
      return jobs.stop(jobId, 'user-stop');
    },
    'jobs:remove': (jobId) => { jobs.remove(jobId); return true; },
    'ui:respond': (id, value) => {
      const p = pending.get(id);
      if (!p) return false;
      pending.delete(id);
      p.resolve(value);
      return true;
    },

    // ───── 定时任务 ─────
    'sched:list': () => S.loadSchedules().map((x) => ({ ...x, whenText: S.describeWhen(x.when), project: path.basename(x.cwd) })),
    'sched:save': (x) => { const r = S.upsertSchedule(x); sched?.tick(); send('sched:changed', {}); return r; },
    // 保存后只读检查一次需求里写的分支（不切换、不改文件），有问题提前提示；没写分支时返回 null
    'sched:checkBranch': async (id) => {
      const x = S.loadSchedules().find((y) => y.id === id);
      if (!x) throw new Error('计划不存在');
      const { repos } = resolveTargetRepos({ cwd: x.cwd, dirs: x.inputs?.dirs || [], workflow: loadWorkflow(x.cwd, x.workflow) });
      const plan = await prepareTaskBranches({ repos, task: x.task, post: normalizePost(x.post), readOnly: true });
      if (!plan) return null;
      const bad = !!plan.blocked || Object.values(plan.repos).some((s) => s.status === 'unavailable');
      return { bad, blocked: plan.blocked, text: plan.blocked || describeBranchPlan(plan) };
    },
    'sched:delete': (id) => { S.deleteSchedule(id); send('sched:changed', {}); return true; },
    'sched:enable': (id, on) => { const r = S.setEnabled(id, on); send('sched:changed', {}); return r; },
    'sched:runNow': async (id) => {
      const x = S.loadSchedules().find((y) => y.id === id);
      if (!x) throw new Error('计划不存在');
      const r = await launchSchedule(x);
      if (r.kind === 'batch') {
        const { _promise, ...batchView } = r.batch || {};
        return { _isBatch: true, batch: batchView };
      }
      if (r.kind === 'none') return { _none: true, reason: r.reason, blocked: r.blocked };
      return r.jobs[0] || null;
    },
    'sched:preview': (when) => {
      S.validateWhen(when);
      const out = []; let t = new Date();
      for (let i = 0; i < 5; i++) { const n = S.nextRunOf(when, t); if (!n) break; out.push(n.toISOString()); if (when.kind === 'once') break; t = n; }
      return out;
    },
    'sched:log': () => schedLog,
  };

  return {
    async call(channel, ...args) {
      const h = handlers[channel];
      if (!h) throw new Error(`未知接口 ${channel}`);
      return h(...args);
    },
    isRunning: () => jobs.running().length > 0,
    runningCount: () => jobs.running().length,
    stop: (reason = 'app-exit') => { for (const [id, p] of pending) { pending.delete(id); p.reject(new Error('已停止')); } jobs.stopAll(reason); },
    hasSchedules: () => S.loadSchedules().some((x) => x.enabled),
    shutdown: () => sched?.stop(),
  };
}
