import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_TOOLS } from './registry.js';

const LEGACY_HOME_DIR = path.join(os.homedir(), '.aiflow');
const EXPLICIT_HOME = process.env.ORCHA_HOME || process.env.AIFLOW_HOME;
export const HOME_DIR = EXPLICIT_HOME || path.join(os.homedir(), '.orcha');
const CONFIG_FILE = path.join(HOME_DIR, 'config.json');
export const BUILTIN_WF_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'workflows');

/** 将路径中指向旧目录 ~/.aiflow/... 的前缀替换为新目录 ~/.orcha/... */
function remapLegacyHomePath(p, legacyDir, targetDir) {
  if (typeof p !== 'string' || !p) return p;
  const resolved = path.resolve(p);
  const rel = path.relative(legacyDir, resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const mapped = path.join(targetDir, rel);
    if (fs.existsSync(mapped)) return mapped;
  }
  return p;
}

/** 递归复制目录（不覆盖目标中已存在的文件） */
function copyDirMissing(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirMissing(s, d);
    else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
  }
}

/**
 * 首次从 aiflow 迁移到 orcha 时，无损复制 ~/.aiflow 里的设置、工作流、定时任务、统计和上传素材到 ~/.orcha。
 * 保留原 ~/.aiflow 作为备份，不覆盖 ~/.orcha 中已有的文件；显式设置了 ORCHA_HOME / AIFLOW_HOME 时不触发。
 */
export function migrateLegacyHome() {
  if (EXPLICIT_HOME) return false;
  if (!fs.existsSync(LEGACY_HOME_DIR)) return false;
  const items = ['config.json', 'schedules.json', 'stats.jsonl', 'workflows', 'uploads', 'logs'];
  let migrated = false;
  let migratedSchedules = false;
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    for (const name of items) {
      const src = path.join(LEGACY_HOME_DIR, name);
      const dest = path.join(HOME_DIR, name);
      if (!fs.existsSync(src)) continue;
      const st = fs.statSync(src);
      if (st.isDirectory()) {
        const had = fs.existsSync(dest);
        copyDirMissing(src, dest);
        if (!had) migrated = true;
      } else if (!fs.existsSync(dest)) {
        fs.copyFileSync(src, dest);
        migrated = true;
        if (name === 'schedules.json') migratedSchedules = true;
      }
    }
    // 迁移过来的定时任务：如果引用了 ~/.aiflow/uploads 或 ~/.aiflow/workflows，同步更新到 ~/.orcha 对应路径
    if (migratedSchedules) {
      const schedFile = path.join(HOME_DIR, 'schedules.json');
      try {
        const list = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
        if (Array.isArray(list)) {
          let changed = false;
          for (const item of list) {
            if (typeof item?.workflow === 'string') {
              const nextWf = remapLegacyHomePath(item.workflow, LEGACY_HOME_DIR, HOME_DIR);
              if (nextWf !== item.workflow) { item.workflow = nextWf; changed = true; }
            }
            if (Array.isArray(item?.inputs?.files)) {
              item.inputs.files = item.inputs.files.map((f) => {
                const nextF = remapLegacyHomePath(f, LEGACY_HOME_DIR, HOME_DIR);
                if (nextF !== f) changed = true;
                return nextF;
              });
            }
          }
          if (changed) fs.writeFileSync(schedFile, JSON.stringify(list, null, 2));
        }
      } catch { /* 解析失败时保留原始文件不动 */ }
    }
  } catch { /* 迁移异常不阻断启动 */ }
  return migrated;
}

migrateLegacyHome();

const DEFAULT_CONFIG = {
  main: null,          // 主工具 id
  detected: {},        // id -> { path, version, detectedAt }
  overrides: {},       // id -> 覆盖注册表字段，例如 { "agy": { "promptVia": "stdin" } }
  custom: {},          // 自定义工具，字段同注册表
  defaultTimeoutMin: 30,
  fullStreamLog: false, // 是否在 *.stream.jsonl 中记录全部原始流事件（默认过滤思考计数、心跳等无用事件）
};

export function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(cfg) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  return CONFIG_FILE;
}

/** 合并注册表 + 自定义 + 覆盖，得到某工具的最终定义（env 做深合并，保留内置环境变量） */
export function toolDef(cfg, id) {
  const base = KNOWN_TOOLS[id] || cfg.custom?.[id];
  if (!base) return null;
  const ov = cfg.overrides?.[id] || {};
  const merged = { id, ...base, ...ov };
  if (base.env || ov.env) {
    const env = { ...(base.env || {}) };
    for (const [k, v] of Object.entries(ov.env || {})) {
      if (v == null) delete env[k];
      else env[k] = String(v);
    }
    merged.env = env;
  }
  return merged;
}

export function allToolIds(cfg) {
  return [...new Set([...Object.keys(KNOWN_TOOLS), ...Object.keys(cfg.custom)])];
}

/** 工作流查找顺序：项目 .orcha/workflows -> 兼容项目 .aiflow/workflows -> ~/.orcha/workflows -> 内置 */
export function workflowDirs(cwd) {
  return [
    path.join(cwd, '.orcha', 'workflows'),
    path.join(cwd, '.aiflow', 'workflows'),
    path.join(HOME_DIR, 'workflows'),
    BUILTIN_WF_DIR,
  ];
}

export function listWorkflows(cwd) {
  const seen = new Map();
  for (const dir of workflowDirs(cwd)) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const name = f.slice(0, -5);
      if (!seen.has(name)) seen.set(name, path.join(dir, f));
    }
  }
  return seen;
}

export function loadWorkflow(cwd, nameOrPath) {
  let file = nameOrPath;
  if (!fs.existsSync(file)) {
    const map = listWorkflows(cwd);
    file = map.get(nameOrPath) || map.get(path.basename(String(nameOrPath || ''), '.json'));
  }
  if (!file) throw new Error(`找不到工作流: ${nameOrPath}（用 orcha wf list 查看）`);
  const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
  wf.__file = file;
  return wf;
}

/** 列出工作流及来源：project | user | builtin（同名时前者优先） */
export function listWorkflowsDetailed(cwd) {
  const scopes = ['project', 'project', 'user', 'builtin'];
  const seen = new Map();
  workflowDirs(cwd).forEach((dir, i) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const name = f.slice(0, -5);
      if (seen.has(name)) continue;
      let description = '';
      try { description = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).description || ''; } catch { description = '(JSON 格式错误)'; }
      seen.set(name, { name, file: path.join(dir, f), scope: scopes[i], description });
    }
  });
  return [...seen.values()];
}

/** 保存工作流：scope = project（需 cwd）| user。内置工作流不能直接改，保存时会落到 project/user。 */
export function saveWorkflow(cwd, scope, name, wf) {
  if (!/^[\w.-]+$/.test(name)) throw new Error('工作流名称只能包含字母、数字、_ - .');
  const dir = scope === 'project' ? path.join(cwd, '.orcha', 'workflows') : path.join(HOME_DIR, 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  const { __file, ...clean } = wf;
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(clean, null, 2));
  return file;
}

export function deleteWorkflow(file) {
  if (file.startsWith(BUILTIN_WF_DIR)) throw new Error('内置工作流不能删除');
  fs.unlinkSync(file);
}
