// 关联问题：审核中发现的历史遗留、非本次引入、相关联的其它功能问题。只记录并给出方案，不影响本次完成，由人逐条拍板。
// 存在 <runDir>/related-issues.json（不放进 run.json：续跑时引擎会整体重写 run.json，会覆盖已做的拍板）
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'related-issues.json';
// 标记须独占一行，避免把正文里提到标记的句子当成清单；漏写结束标记时到结论行或文末为止
const BLOCK_RE = /^[ \t>*`]*\[\[RELATED\]\][ \t*`]*$([\s\S]*?)(?:^[ \t>*`]*\[\[\/RELATED\]\][ \t*`]*$|(?=^[ \t>*`#]*(?:VERDICT|ARBITER):)|$(?![\s\S]))/gm;
const FIELDS = { 级别: 'level', 单号: 'key', 位置: 'location', 影响: 'impact', 依据: 'evidence', 方案: 'plan', 风险: 'risk' };
const FIELD_RE = new RegExp(`^\\s*(?:[-*•]\\s*)?(?:\\*\\*)?(${Object.keys(FIELDS).join('|')})(?:\\*\\*)?\\s*[：:]\\s*(?:\\*\\*)?\\s*(.*)$`);

/** 清单格式说明：仲裁提示词直接引用；内置工作流的审核提示词写的是同一格式 */
export const RELATED_FORMAT = [
  '[[RELATED]]',
  '### 一句话标题',
  '- 级别：高危 或 一般（可能丢数据、算错钱、越权、安全漏洞、线上故障的为高危）',
  '- 单号：相关 Jira 单号，没有写无',
  '- 位置：file:line',
  '- 影响：在什么条件下出现什么后果',
  '- 依据：为什么不是本次引入（file:line）',
  '- 方案：建议怎么改',
  '- 风险：修改的风险与影响范围',
  '[[/RELATED]]',
].join('\n');

// 「一句话标题」是格式示例，模型照抄示例时不算条目
const isNone = (s) => /^(?:无|暂无|没有|none|-|一句话标题)?[。.]?$/i.test(s);
const squash = (s) => String(s || '').replace(/[\s`*，。、,.：:；;]/g, '').toLowerCase();
/** 同一问题的判断：标题 + 首个文件路径（不含行号），避免不同文件的同名问题被合并 */
const issueKey = (x) => `${squash(x.title)}|${squash(String(x.location || '').split(/[\s、，,；;]+/)[0].replace(/[:：#]L?\d.*$/, ''))}`;

/** 去掉关联问题清单：提取阻断项、待拍板内容和起草 Jira 时都不应包含它 */
export function stripRelatedBlock(text) {
  return String(text || '').replace(BLOCK_RE, '');
}

/** 解析最后一份关联问题清单；没有清单返回 null，清单为空返回 [] */
export function parseRelatedIssues(text) {
  const blocks = [...String(text || '').matchAll(BLOCK_RE)];
  if (!blocks.length) return null;
  const body = blocks.at(-1)[1].replace(/\r/g, '').trim();
  // 没按格式写标题时整段记为一条，不丢内容
  if (!/^\s*#{2,6}\s/m.test(body)) {
    if (isNone(body)) return [];
    return [{ title: body.split('\n')[0].replace(/^[-*\s]+/, '').slice(0, 80), level: /高危/.test(body) ? 'high' : 'normal', key: '', location: '', impact: '', evidence: '', plan: body, risk: '' }];
  }
  const items = [];
  let cur = null;
  let field = '';
  let inFence = false;   // 方案里的代码块可能带 # 开头的行，不当成新条目
  for (const line of body.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) inFence = !inFence;
    const head = !inFence && line.match(/^\s*#{2,6}\s+(.*)$/);
    if (head) {
      const title = head[1].replace(/\*\*/g, '').replace(/^\d+[.、）)]\s*/, '').trim();
      cur = isNone(title) ? null : { title, level: 'normal', key: '', location: '', impact: '', evidence: '', plan: '', risk: '' };
      field = '';
      if (cur) items.push(cur);
      continue;
    }
    if (!cur) continue;
    const m = !inFence && line.match(FIELD_RE);
    if (m) {
      field = FIELDS[m[1]];
      const value = m[2].trim();
      if (field === 'level') cur.level = /高危/.test(value) ? 'high' : 'normal';
      else cur[field] = isNone(value) ? '' : value;
    } else if (field && field !== 'level' && line.trim()) {
      cur[field] = [cur[field], line.trim()].filter(Boolean).join('\n');
    }
  }
  return items;
}

/** 读取一次运行记录的关联问题（高危在前）；没有或文件损坏时返回 [] */
export function loadRelatedIssues(runDir) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(runDir, FILE), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function saveRelatedIssues(runDir, list) {
  const sorted = [...list.filter((x) => x.level === 'high'), ...list.filter((x) => x.level !== 'high')];
  const file = path.join(runDir, FILE);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(sorted, null, 2));
  // Windows 上界面正在读取这个文件时改名会短暂失败，稍等重试
  for (let i = 0; ; i++) {
    try { fs.renameSync(`${file}.tmp`, file); break; } catch (e) {
      if (i >= 4) { fs.rmSync(`${file}.tmp`, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return sorted;
}

/** 去重合并：同一问题只留一条，已拍板的优先 */
export function dedupeRelatedIssues(list) {
  const map = new Map();
  for (const x of list) {
    const k = issueKey(x);
    const cur = map.get(k);
    if (!cur || (!cur.decided && x.decided)) map.set(k, x);
  }
  return [...map.values()];
}

/**
 * 记录一个步骤输出里的关联问题。审核每轮给出的是累计清单，所以用最新清单替换该步骤之前未拍板的条目；
 * 已拍板的条目始终保留。append 为 true 时（AI 仲裁）只追加。输出里没有清单时不改动，返回 null
 */
export function recordRelatedIssues(runDir, stepId, text, { append = false } = {}) {
  const items = parseRelatedIssues(text);
  if (!items) return null;
  const prev = loadRelatedIssues(runDir);
  const kept = prev.filter((x) => x.decided || append || x.step !== stepId);
  let seq = Math.max(0, ...prev.map((x) => Number(String(x.id).slice(1)) || 0));
  const added = items.map((x) => {
    const old = prev.find((p) => !kept.includes(p) && issueKey(p) === issueKey(x));
    return { id: old?.id || `r${++seq}`, step: stepId, ...x, at: new Date().toISOString() };
  });
  return saveRelatedIssues(runDir, dedupeRelatedIssues([...kept, ...added]));
}

/** 更新一条关联问题（记录拍板结果），返回更新后的条目 */
export function updateRelatedIssue(runDir, id, patch) {
  const list = loadRelatedIssues(runDir);
  const item = list.find((x) => x.id === id);
  if (!item) throw new Error(`记录 ${path.basename(runDir)} 里没有关联问题 ${id}`);
  Object.assign(item, patch);
  saveRelatedIssues(runDir, list);
  return item;
}

/** 把运行目录里的记录另存到项目的运行记录目录（独立分支批次的运行目录随 worktree 一起清理） */
export function preserveRelatedRun(runDir, targetRunDir) {
  if (!loadRelatedIssues(runDir).length || path.resolve(runDir) === path.resolve(targetRunDir)) return false;
  fs.mkdirSync(targetRunDir, { recursive: true });
  fs.copyFileSync(path.join(runDir, FILE), path.join(targetRunDir, FILE));
  // 组内临时分支和工作目录之后都会清理，不留在记录里，否则增量修改会默认用已删除的分支
  const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  for (const k of ['targetBranch', 'branchOverride', 'baselines']) delete run[k];
  if (run.postResult) {
    run.postResult.branch = '';
    for (const c of run.postResult.commit || []) c.branch = '';
  }
  fs.writeFileSync(path.join(targetRunDir, 'run.json'), JSON.stringify(run, null, 2));
  return true;
}
