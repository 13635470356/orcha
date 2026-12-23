// Electron 主进程：窗口、托盘、开机启动、通知；业务全部在 api.js
import { app, BrowserWindow, ipcMain, dialog, shell, Notification, Menu, Tray, nativeImage } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.js';
import { loadConfig, HOME_DIR } from '../src/config.js';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(here, 'icon.png');
let win, tray, quitting = false;

// 卡顿记录：区分是主进程（引擎）卡住还是界面卡住，写到 ~/.orcha/logs/desktop.log
function logLag(text) {
  try {
    fs.mkdirSync(path.join(HOME_DIR, 'logs'), { recursive: true });
    fs.appendFileSync(path.join(HOME_DIR, 'logs', 'desktop.log'), `${new Date().toISOString()} ${text}\n`);
  } catch { /* 记录失败不影响运行 */ }
}
let lagAt = Date.now();
setInterval(() => {
  const lag = Date.now() - lagAt - 1000;
  if (lag > 2000) logLag(`主进程卡顿 ${lag} ms（运行中任务 ${api.runningCount()} 个）`);
  lagAt = Date.now();
}, 1000).unref();

// 只允许一个 orcha 桌面版运行（避免定时任务被执行两次）
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.on('second-instance', () => showWindow());

const notify = (body) => { if (Notification.isSupported()) new Notification({ title: 'orcha', body, icon: ICON }).show(); };

const api = createApi({
  owner: 'desktop',
  send: (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); if (channel === 'job:update') updateTray(); },
  platform: {
    desktop: true,
    async pickFolder(title = '选择项目文件夹') {
      const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    },
    async pickFiles() {
      const r = await dialog.showOpenDialog(win, {
        title: '添加需求素材', properties: ['openFile', 'multiSelections'],
        filters: [{ name: '需求素材', extensions: ['md', 'txt', 'pdf', 'docx', 'pptx', 'xlsx', 'csv', 'json', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'html'] }, { name: '所有文件', extensions: ['*'] }],
      });
      return r.canceled ? [] : r.filePaths;
    },
    async pickFile({ title, cwd }) {
      const r = await dialog.showOpenDialog(win, { title, defaultPath: cwd, properties: ['openFile'] });
      return r.canceled ? null : r.filePaths[0];
    },
    attention(kind, p) {
      if (win && win.isVisible() && win.isFocused()) return;
      win?.flashFrame(true);
      const who = p?.project ? `[${p.project}] ` : '';
      const body = { approve: '有内容等你拍板', answer: `${p?.tool ?? '子 agent'} 有问题要问你`, confirm: '需要你确认', choose: '需要你选择', interactive: `已打开 ${p?.name ?? ''} 窗口，请去对话` }[kind];
      if (body) notify(who + body);
    },
    notifyDone(job) {
      if (win && win.isVisible() && win.isFocused()) return;
      const st = job.status === 'done' ? (job.unmet ? '已完成（未达标）' : '已完成')
        : job.status === 'done-arbitrated' ? '已完成（AI拍板）'
          : job.status === 'done-flagged' ? `已完成并收尾，但有单子需人工拍板${job.flaggedKeys?.length ? `：${job.flaggedKeys.join('、')}` : ''}`
          : job.status === 'awaiting-approval' ? '需要人工拍板（已暂停等待）'
            : `失败：${job.error || ''}`;
      notify(`[${job.project}] ${job.scheduleName ? `定时任务"${job.scheduleName}"` : '任务'}${st}${job.status === 'awaiting-approval' && job.error ? `：${job.error}` : ''}`);
    },
    notifyText: notify,
    setOpenAtLogin(on) { app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] }); },
    openPath: (p) => shell.openPath(p),
    showItem: (p) => shell.showItemInFolder(p),
  },
});

ipcMain.handle('api', (_e, channel, ...args) => api.call(channel, ...args));

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function updateTray() {
  if (!tray) return;
  const n = api.runningCount();
  tray.setToolTip(n ? `orcha · ${n} 个任务运行中` : 'orcha');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 orcha', click: showWindow },
    { label: n ? `${n} 个任务运行中` : '没有运行中的任务', enabled: false },
    { type: 'separator' },
    { label: '退出（会停止所有任务和定时调度）', click: () => { quitting = true; app.quit(); } },
  ]));
}

function createWindow({ hidden = false } = {}) {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 1040, minHeight: 660,
    title: 'orcha', icon: ICON, show: !hidden,
    backgroundColor: '#f4f5f7', autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.on('focus', () => win.flashFrame(false));
  win.on('unresponsive', () => logLag(`界面无响应（运行中任务 ${api.runningCount()} 个）`));
  win.on('responsive', () => logLag('界面恢复响应'));
  win.on('close', (e) => {
    if (quitting) return;
    const cfg = loadConfig();
    // 有定时任务或任务在跑时，默认关到托盘继续运行
    if (cfg.trayOnClose !== false && (api.hasSchedules() || api.isRunning())) {
      e.preventDefault();
      win.hide();
      if (!app.__trayHintShown) { notify('orcha 已最小化到托盘，定时任务和运行中的任务会继续执行'); app.__trayHintShown = true; }
      return;
    }
    if (api.isRunning()) {
      const r = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['停止并退出', '取消'], defaultId: 1, cancelId: 1, title: 'orcha', message: '还有任务在运行，确定要退出吗？' });
      if (r === 1) { e.preventDefault(); return; }
    }
    quitting = true;
    app.quit();
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.loadFile(path.join(here, 'renderer', 'index.html'));
}

Menu.setApplicationMenu(null);
app.setAppUserModelId('dev.orcha.desktop');
app.whenReady().then(() => {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.on('click', showWindow);
  updateTray();
  createWindow({ hidden: process.argv.includes('--hidden') });
});
app.on('before-quit', () => { quitting = true; api.stop('app-exit'); api.shutdown(); });
app.on('window-all-closed', () => { /* 托盘常驻，由托盘菜单退出 */ });
