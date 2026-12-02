'use strict';
// PP远程 PPDesk —— Electron 主进程入口
const path = require('path');
const { fileURLToPath } = require('url');
const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  clipboard,
  shell,
  session,
  systemPreferences,
  desktopCapturer,
  safeStorage,
  dialog,
} = require('electron');

// ---------- userData 覆盖与单实例锁（必须在 ready 之前） ----------
const USER_DATA_OVERRIDE = process.env.PPDESK_USER_DATA;
if (USER_DATA_OVERRIDE) {
  app.setPath('userData', path.resolve(USER_DATA_OVERRIDE));
}
app.enableSandbox();
// 必须与 package.json 的 build.appId 一致，否则任务栏固定图标与运行中的窗口会分成两个、系统通知也不显示
if (process.platform === 'win32') app.setAppUserModelId('dev.prompt2app.ppdesk');

if (!USER_DATA_OVERRIDE && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const { Store, QUALITIES, VERIFY_MODES } = require('./store');
const { Signaling } = require('./signaling');
const { SessionManager, RENDERER_DIR, PRELOAD_DIR } = require('./session-manager');
const { getDisplays, isFakeScreen } = require('./displays');
const { createTray } = require('./tray');
const devflags = require('./devflags');

const PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
const IS_MAC = process.platform === 'darwin';
const MAX_CLIP = 4 * 1024 * 1024;

function log(...args) {
  console.log(`[main ${new Date().toISOString()}]`, ...args);
}

let store = null;
let signaling = null;
let sm = null;
let mainWindow = null;
let tray = null;
let quitting = false;

// ---------- 状态 ----------
function effectiveServerUrl() {
  return process.env.PPDESK_SERVER || store.get('serverUrl');
}

/** ws:// 连到非本机、非局域网地址时，信令内容（设备名、在线状态等）是明文，提示用户改用 wss:// */
function isInsecureServer(url) {
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'ws:') return false;
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '::1' || /^127\./.test(h)) return false;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h)) return false;
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h) || h.endsWith('.local')) return false;
  return true;
}

function setAllowRemote(v) {
  store.set({ allowRemote: !!v });
  if (!v && sm) sm.onAllowRemoteDisabled();
  pushState();
}

function buildState() {
  return {
    deviceId: store.get('deviceId'),
    deviceName: store.get('deviceName'),
    platform: PLATFORM,
    online: !!(signaling && signaling.online),
    serverUrl: effectiveServerUrl(),
    serverUrlLocked: !!process.env.PPDESK_SERVER,
    serverInsecure: isInsecureServer(effectiveServerUrl()),
    serverSecure: /^wss:\/\//i.test(effectiveServerUrl() || ''),
    serverError: signaling ? signaling.error : null,
    allowRemote: store.get('allowRemote'),
    verifyMode: store.get('verifyMode'),
    tempCode: store.get('tempCode'),
    hasFixedPassword: store.hasFixedPassword(),
    refreshAfterSession: store.get('refreshAfterSession'),
    requireConfirm: store.get('requireConfirm'),
    launchAtLogin: store.get('launchAtLogin'),
    defaultQuality: store.get('defaultQuality'),
    activeSessions: sm ? sm.getActiveSessions() : [],
    hostLockedUntil: sm && sm.getHostLock() ? sm.getHostLock().until : 0,
    version: app.getVersion(),
  };
}

let pushScheduled = false;
function pushState() {
  if (pushScheduled) return;
  pushScheduled = true;
  setImmediate(() => {
    pushScheduled = false;
    const state = buildState();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:state', state);
    if (tray) tray.update(state);
  });
}

// ---------- 主窗口 ----------
function createMainWindow(showOnReady) {
  const opts = {
    width: 1000,
    height: 720,
    minWidth: 860,
    minHeight: 600,
    show: false,
    title: 'PP远程',
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(PRELOAD_DIR, 'app-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  };
  if (IS_MAC) {
    opts.titleBarStyle = 'hiddenInset';
  } else {
    opts.autoHideMenuBar = true;
  }
  mainWindow = new BrowserWindow(opts);
  mainWindow.once('ready-to-show', () => {
    if (showOnReady) mainWindow.show();
  });
  mainWindow.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(RENDERER_DIR, 'app', 'index.html'));
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

// ---------- 应用菜单 ----------
function setupMenu() {
  if (!IS_MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template = [
    {
      label: 'PP远程',
      submenu: [
        { role: 'about', label: '关于PP远程' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏PP远程' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { label: '退出PP远程', accelerator: 'Command+Q', click: quitApp },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
        { type: 'separator' },
        { label: '显示主窗口', click: showMain },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 开机启动 ----------
function applyLoginItem(enabled) {
  if (!app.isPackaged) {
    log('开发模式下不设置开机启动');
    return;
  }
  try {
    // Windows 靠 --hidden 参数；mac 启动时用 wasOpenedAtLogin 判断
    app.setLoginItemSettings({ openAtLogin: !!enabled, args: ['--hidden'] });
  } catch (e) {
    log('设置开机启动失败', e.message);
  }
}

// ---------- Windows 远程桌面 ----------
async function rdpToConsole() {
  const rdp = require('./rdp');
  const r = await rdp.switchToConsole();
  log('[rdp] 切回本机显示器', JSON.stringify(r));
  if (r.ok) return;
  const msg = {
    'not-rdp': '当前不是通过远程桌面登录的，不需要切换。直接关闭远程桌面窗口即可。',
    cancelled: '没有获得管理员权限，未切换。',
    unknown: '无法识别当前会话，未切换。',
  }[r.reason] || '切换失败。';
  dialog.showMessageBox({ type: 'info', title: 'PP远程', message: '断开远程桌面（保持可被远控）', detail: msg }).catch(() => {});
}

// ---------- 权限 ----------
async function checkPermissions() {
  if (!IS_MAC) {
    // Windows 没有系统级授权，但抓屏仍可能失败（远程桌面 RDP 窗口最小化/断开、锁屏、显卡驱动等），实际试一次
    let n = 0;
    try { n = isFakeScreen() ? 1 : (await getDisplays()).length; } catch (e) { log('[permission] 抓屏自检失败', e && e.message); }
    return { screen: n > 0 ? 'granted' : 'denied', accessibility: true, captureOk: n > 0 };
  }
  let screen = 'unknown';
  let accessibility = false;
  try {
    screen = systemPreferences.getMediaAccessStatus('screen');
  } catch (_) { /* ignore */ }
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  } catch (_) { /* ignore */ }
  // 测试模式：假屏幕不需要屏幕录制权限，假输入不需要辅助功能权限
  if (isFakeScreen()) screen = 'granted';
  if (devflags.FAKE_INPUT) accessibility = true;
  return { screen, accessibility };
}

async function openPermissionSettings(kind) {
  if (!IS_MAC) return;
  if (kind === 'accessibility') {
    try {
      systemPreferences.isTrustedAccessibilityClient(true); // 触发系统授权提示，并把应用加入列表
    } catch (_) { /* ignore */ }
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else {
    try {
      // 调用一次截屏接口，让系统把本应用加入「屏幕录制」列表
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
    } catch (_) { /* ignore */ }
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
}

// ---------- 安全：页面来源校验 ----------
const RENDERER_ROOT = path.resolve(RENDERER_DIR);

function rendererPathOf(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  try {
    let p = path.resolve(fileURLToPath(url));
    let root = RENDERER_ROOT;
    if (process.platform === 'win32') {
      p = p.toLowerCase();
      root = root.toLowerCase();
    }
    if (!p.startsWith(root + path.sep)) return null;
    return p;
  } catch (_) {
    return null;
  }
}

function isOwnPage(url, sub) {
  const p = rendererPathOf(url);
  if (!p) return false;
  if (!sub) return true;
  let dir = path.join(RENDERER_ROOT, sub) + path.sep;
  if (process.platform === 'win32') dir = dir.toLowerCase();
  return p.startsWith(dir);
}

const ROLE_DIR = { app: 'app', viewer: 'viewer', host: 'host', overlay: 'overlay' };

function roleOfSender(event) {
  const wc = event.sender;
  if (!wc) return null;
  if (mainWindow && !mainWindow.isDestroyed() && wc === mainWindow.webContents) return { role: 'app', sess: null };
  return sm ? sm.roleOf(wc) : null;
}

/** 校验 IPC 发送方：必须是本应用 file:// 页面主框架，且角色匹配 */
function checkSender(event, roles) {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return null;
  const r = roleOfSender(event);
  if (!r || !roles.includes(r.role)) return null;
  if (!isOwnPage(frame.url, ROLE_DIR[r.role])) return null;
  if ((r.role === 'viewer' || r.role === 'host') && (!r.sess || !r.sess.win || r.sess.win.isDestroyed())) return null;
  return r;
}

function handle(channel, roles, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const r = checkSender(event, roles);
    if (!r) throw new Error('禁止访问');
    return fn(r, event, ...args);
  });
}

function on(channel, roles, fn) {
  ipcMain.on(channel, (event, ...args) => {
    const r = checkSender(event, roles);
    if (!r) return;
    try {
      const ret = fn(r, event, ...args);
      if (ret && typeof ret.catch === 'function') ret.catch((e) => log(`IPC ${channel} 失败`, e.message));
    } catch (e) {
      log(`IPC ${channel} 失败`, e.message);
    }
  });
}

class ArgError extends Error {}
function assert(cond, msg) {
  if (!cond) throw new ArgError(msg || '参数错误');
}
const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isBool = (v) => typeof v === 'boolean';
const isDeviceId = (v) => typeof v === 'string' && /^\d{9}$/.test(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  const tag = Object.prototype.toString.call(data);
  if (tag === '[object ArrayBuffer]') return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** 校验并规整 host 传来的输入事件 */
function sanitizeInput(evt) {
  if (!evt || typeof evt !== 'object' || typeof evt.t !== 'string') return null;
  const out = { t: evt.t };
  if (evt.displayId !== undefined && evt.displayId !== null) {
    if (isStr(evt.displayId, 64)) out.displayId = evt.displayId;
    else if (isNum(evt.displayId)) out.displayId = String(evt.displayId);
  }
  if (isStr(evt.fromPlatform, 16)) out.fromPlatform = evt.fromPlatform;
  switch (evt.t) {
    case 'mm':
      if (!isNum(evt.x) || !isNum(evt.y)) return null;
      out.x = Math.min(Math.max(evt.x, 0), 1);
      out.y = Math.min(Math.max(evt.y, 0), 1);
      return out;
    case 'md':
    case 'mu':
      if (evt.b !== 0 && evt.b !== 1 && evt.b !== 2) return null;
      out.b = evt.b;
      if (evt.t === 'md' && (evt.n === 2 || evt.n === 3)) out.n = evt.n;
      return out;
    case 'wh':
      if (!isNum(evt.dx) || !isNum(evt.dy)) return null;
      out.dx = Math.max(-10000, Math.min(10000, evt.dx));
      out.dy = Math.max(-10000, Math.min(10000, evt.dy));
      return out;
    case 'kd':
    case 'ku':
      if (!isStr(evt.code, 64) || !evt.code) return null;
      out.code = evt.code;
      out.key = isStr(evt.key, 64) ? evt.key : '';
      return out;
    case 'combo':
      if (!Array.isArray(evt.keys) || !evt.keys.length || evt.keys.length > 8) return null;
      if (!evt.keys.every((k) => isStr(k, 64) && k)) return null;
      out.keys = evt.keys.slice();
      return out;
    case 'release-all':
      return out;
    default:
      return null;
  }
}

// ---------- IPC 注册 ----------
function registerIpc() {
  // ===== 主窗口 =====
  handle('app:getState', ['app'], () => buildState());

  handle('app:setAllowRemote', ['app'], (r, e, v) => {
    assert(isBool(v));
    setAllowRemote(v);
  });

  handle('app:setVerifyMode', ['app'], (r, e, mode) => {
    assert(VERIFY_MODES.includes(mode));
    store.set({ verifyMode: mode });
    pushState();
  });

  handle('app:refreshTempCode', ['app'], () => {
    store.refreshTempCode();
    pushState();
  });

  handle('app:setFixedPassword', ['app'], (r, e, pw) => {
    if (typeof pw !== 'string') return { ok: false, error: '参数错误' };
    if (pw === '') {
      store.setFixedPassword('');
      pushState();
      return { ok: true };
    }
    if (pw.length < 6 || pw.length > 32) return { ok: false, error: '固定密码需为 6-32 位' };
    if (!/^[\x21-\x7e]+$/.test(pw)) return { ok: false, error: '固定密码只能包含字母、数字和英文符号' };
    store.setFixedPassword(pw);
    pushState();
    return { ok: true };
  });

  handle('app:setSettings', ['app'], (r, e, partial) => {
    assert(partial && typeof partial === 'object' && !Array.isArray(partial));
    const patch = {};
    if (partial.deviceName !== undefined) {
      assert(isStr(partial.deviceName, 200));
      const name = partial.deviceName.trim().slice(0, 64);
      assert(name.length > 0, '设备名不能为空');
      patch.deviceName = name;
    }
    if (partial.refreshAfterSession !== undefined) {
      assert(isBool(partial.refreshAfterSession));
      patch.refreshAfterSession = partial.refreshAfterSession;
    }
    if (partial.requireConfirm !== undefined) {
      assert(isBool(partial.requireConfirm));
      patch.requireConfirm = partial.requireConfirm;
    }
    if (partial.serverUrl !== undefined) {
      assert(isStr(partial.serverUrl, 512));
      const url = partial.serverUrl.trim();
      let parsed = null;
      try {
        parsed = new URL(url);
      } catch (_) { /* invalid */ }
      assert(parsed && (parsed.protocol === 'ws:' || parsed.protocol === 'wss:'), '服务器地址需以 ws:// 或 wss:// 开头');
      patch.serverUrl = url;
    }
    if (partial.launchAtLogin !== undefined) {
      assert(isBool(partial.launchAtLogin));
      patch.launchAtLogin = partial.launchAtLogin;
    }
    if (partial.defaultQuality !== undefined) {
      assert(QUALITIES.includes(partial.defaultQuality));
      patch.defaultQuality = partial.defaultQuality;
    }
    const prevUrl = store.get('serverUrl');
    const prevName = store.get('deviceName');
    store.set(patch);
    if (patch.deviceName && patch.deviceName !== prevName && signaling.online) {
      signaling.send({ type: 'rename', name: patch.deviceName });
    }
    if (patch.serverUrl && patch.serverUrl !== prevUrl && !process.env.PPDESK_SERVER) {
      signaling.restart();
    }
    if (patch.launchAtLogin !== undefined) applyLoginItem(patch.launchAtLogin);
    pushState();
  });

  handle('app:connect', ['app'], (r, e, targetId) => {
    if (typeof targetId !== 'string' || targetId.length > 32) return { ok: false, error: '设备 ID 应为 9 位数字' };
    return sm.connect(targetId);
  });

  handle('app:getDevices', ['app'], () => sm.getDevices());

  handle('app:setDeviceFavorite', ['app'], (r, e, id, fav) => {
    assert(isDeviceId(id) && isBool(fav));
    store.updateDevice(id, { favorite: fav });
  });

  handle('app:setDeviceRemark', ['app'], (r, e, id, remark) => {
    assert(isDeviceId(id) && isStr(remark, 200));
    store.updateDevice(id, { remark: remark.trim().slice(0, 64) });
  });

  handle('app:removeDevice', ['app'], (r, e, id) => {
    assert(isDeviceId(id));
    store.removeDevice(id);
  });

  handle('app:copyText', ['app'], (r, e, text) => {
    assert(isStr(text, MAX_CLIP));
    clipboard.writeText(text);
  });

  handle('app:openExternal', ['app'], async (r, e, url) => {
    assert(isStr(url, 2048));
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      throw new ArgError('链接无效');
    }
    assert(u.protocol === 'https:', '只允许打开 https 链接');
    await shell.openExternal(u.toString());
  });

  handle('app:checkPermissions', ['app'], () => checkPermissions());

  handle('app:openPermissionSettings', ['app'], (r, e, kind) => {
    assert(kind === 'screen' || kind === 'accessibility');
    return openPermissionSettings(kind);
  });

  handle('app:quit', ['app'], () => {
    setImmediate(quitApp);
  });

  // ===== viewer / host 共用 =====
  on('session:subscribe', ['viewer', 'host'], (r) => {
    if (r.role === 'viewer') sm.viewerSubscribe(r.sess);
    else sm.hostSubscribe(r.sess);
  });

  on('session:sendSignal', ['viewer', 'host'], (r, e, data) => {
    if (r.role === 'viewer') sm.viewerSendSignal(r.sess, data);
    else sm.hostSendSignal(r.sess, data);
  });

  handle('clip:read', ['viewer', 'host'], () => {
    const t = clipboard.readText();
    return t.length > MAX_CLIP ? '' : t;
  });

  handle('clip:write', ['viewer', 'host'], (r, e, text) => {
    assert(isStr(text, MAX_CLIP));
    clipboard.writeText(text);
  });

  // ===== viewer =====
  handle('viewer:getSession', ['viewer'], (r) => sm.viewerGetSession(r.sess));

  on('viewer:submitCode', ['viewer'], (r, e, code) => {
    if (!isStr(code, 64) || !code.trim()) return;
    sm.viewerSubmitCode(r.sess, code);
  });

  on('viewer:close', ['viewer'], (r, e, reason) => {
    sm.viewerClose(r.sess, isStr(reason, 64) ? reason : 'closed');
  });

  on('viewer:ended', ['viewer'], (r, e, reason) => {
    sm.viewerEnded(r.sess, isStr(reason, 64) ? reason : 'closed');
  });

  on('viewer:setCaptureKeys', ['viewer'], (r, e, v) => {
    if (isBool(v)) sm.viewerSetCaptureKeys(r.sess, v);
  });

  on('viewer:setTitle', ['viewer'], (r, e, title) => {
    if (!isStr(title, 200)) return;
    const win = r.sess.win;
    if (win && !win.isDestroyed()) win.setTitle(title);
  });

  on('viewer:setFullScreen', ['viewer'], (r, e, v) => {
    if (!isBool(v)) return;
    const win = r.sess.win;
    if (win && !win.isDestroyed()) win.setFullScreen(v);
  });

  handle('viewer:isFullScreen', ['viewer'], (r) => {
    const win = r.sess.win;
    return !!(win && !win.isDestroyed() && win.isFullScreen());
  });

  on('viewer:remember', ['viewer'], (r, e, dev) => {
    if (!dev || typeof dev !== 'object' || !isDeviceId(dev.id)) return;
    sm.viewerRemember(r.sess, {
      id: dev.id,
      name: isStr(dev.name, 200) ? dev.name : '',
      platform: isStr(dev.platform, 16) ? dev.platform : '',
    });
  });

  // ===== host =====
  handle('host:getSession', ['host'], (r) => sm.hostGetSession(r.sess));

  handle('host:getDisplays', ['host'], async () => {
    const list = await getDisplays();
    return list.map((d) => ({
      id: d.id,
      name: d.name,
      width: d.width,
      height: d.height,
      primary: d.primary,
      sourceId: d.sourceId,
      scaleFactor: d.scaleFactor,
    }));
  });

  on('host:input', ['host'], (r, e, evt) => {
    const clean = sanitizeInput(evt);
    if (clean) sm.hostInput(r.sess, clean);
  });

  handle('host:fileStart', ['host'], (r, e, id, name, size) => {
    if (!isStr(id, 64) || !id || !isStr(name, 1024) || !isNum(size) || size < 0) return { ok: false };
    return sm.hostSaveFileStart(r.sess, id, name, Math.floor(size));
  });

  handle('host:fileChunk', ['host'], (r, e, id, data) => {
    assert(isStr(id, 64));
    const buf = toBuffer(data);
    assert(buf && buf.length <= 1024 * 1024, '分片无效');
    return sm.hostSaveFileChunk(r.sess, id, buf);
  });

  handle('host:fileEnd', ['host'], (r, e, id) => {
    assert(isStr(id, 64));
    return sm.hostSaveFileEnd(r.sess, id);
  });

  on('host:fileAbort', ['host'], (r, e, id) => {
    if (isStr(id, 64)) sm.hostSaveFileAbort(r.sess, id);
  });

  on('host:ready', ['host'], (r) => sm.hostSessionReady(r.sess));

  on('host:close', ['host'], (r, e, reason) => {
    sm.hostClose(r.sess, isStr(reason, 64) ? reason : 'host-closed');
  });

  // ===== overlay =====
  handle('overlay:getSessions', ['overlay'], () => sm.getOverlaySessions());

  on('overlay:disconnect', ['overlay'], (r, e, target) => {
    if (target === 'all' || isStr(target, 128)) sm.overlayDisconnect(target);
  });
}

// ---------- 安全加固 ----------
function setupSecurity() {
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (e, url) => {
      // 只允许本页面自我刷新式导航（如 location.href = location.href），其它一律阻止
      const target = rendererPathOf(url);
      if (target && target === rendererPathOf(contents.getURL())) return;
      e.preventDefault();
    });
    contents.on('will-redirect', (e) => e.preventDefault());
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });

  const ses = session.defaultSession;
  const allow = (wc, permission, url, details) => {
    const r = wc && sm ? sm.roleOf(wc) : null;
    const pageUrl = url || (wc ? wc.getURL() : '');
    if (permission === 'media' || permission === 'display-capture') {
      // 只放行本应用 host 页面，且只要视频（桌面采集；新版 Electron 对 chromeMediaSource:'desktop' 报的是 display-capture）
      if (!r || r.role !== 'host' || !isOwnPage(pageUrl, 'host')) return false;
      const types = (details && details.mediaTypes) || [];
      return !types.includes('audio');
    }
    if (permission === 'fullscreen') {
      return !!r && r.role === 'viewer' && isOwnPage(pageUrl, 'viewer');
    }
    if (permission === 'clipboard-sanitized-write') {
      return isOwnPage(pageUrl);
    }
    return false;
  };
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc ? wc.getURL() : '');
    const ok = allow(wc, permission, url, details);
    if (!ok || permission === 'media') log('[permission] request', permission, ok ? '允许' : '拒绝', url, JSON.stringify((details && details.mediaTypes) || []));
    callback(ok);
  });
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    const url = (details && details.requestingUrl) || (wc ? wc.getURL() : '');
    if (permission === 'media' || permission === 'display-capture') {
      return allow(wc, permission, url, { mediaTypes: details && details.mediaType ? [details.mediaType] : ['video'] });
    }
    return allow(wc, permission, url, details);
  });
  // 不允许 getDisplayMedia（采集走 getUserMedia + chromeMediaSourceId）
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    ses.setDisplayMediaRequestHandler((_req, callback) => callback({}));
  }
}

// ---------- 启动 ----------
app.on('second-instance', () => showMain());

app.on('activate', () => showMain());

app.on('window-all-closed', () => {
  // 常驻托盘，不退出
});

app.on('before-quit', () => {
  quitting = true;
  if (sm) sm.endAll('app-quit', true);
});

app.on('will-quit', () => {
  if (sm) sm.destroy();
  if (signaling) signaling.stop();
  if (tray) tray.destroy();
});

app.whenReady().then(() => {
  require('./filelog').init(app.getPath('userData'));
  store = new Store(app.getPath('userData'), {
    safeStorage,
    log: (...a) => log('[store]', ...a),
  });
  log('userData:', app.getPath('userData'), isFakeScreen() ? '(FAKE_SCREEN)' : '');

  signaling = new Signaling({
    getUrl: effectiveServerUrl,
    getRegisterInfo: () => ({
      deviceId: store.get('deviceId'),
      deviceKey: store.get('deviceKey'),
      name: store.get('deviceName'),
      platform: PLATFORM,
      version: app.getVersion(),
    }),
    log: (...a) => log('[signaling]', ...a),
  });

  sm = new SessionManager({ store, signaling, log: (...a) => log('[session]', ...a) });

  signaling.on('registered', ({ deviceId, deviceKey }) => {
    if (deviceId !== store.get('deviceId') || deviceKey !== store.get('deviceKey')) {
      store.set({ deviceId, deviceKey });
    }
    log('已注册，设备 ID', deviceId);
    sm.onSignalingOnline();
    sm.pollPresence();
    pushState();
  });
  let wasOnline = false;
  signaling.on('state', ({ online }) => {
    if (wasOnline && !online) sm.onSignalingOffline();
    wasOnline = online;
    pushState();
  });
  signaling.on('message', (msg) => sm.onServerMessage(msg));
  sm.on('change', pushState);
  sm.on('devices', pushState);

  setupSecurity();
  setupMenu();
  registerIpc();

  let loginSettings = {};
  try {
    loginSettings = app.isPackaged ? app.getLoginItemSettings() : {};
  } catch (_) { /* ignore */ }
  // mac 上开机自启：wasOpenedAtLogin（Electron 45 已没有 wasOpenedAsHidden）
  const startHidden = process.argv.includes('--hidden') || (IS_MAC && !!loginSettings.wasOpenedAtLogin);
  // 以系统里的实际状态为准（用户可能在系统设置里关掉了登录项）
  if (app.isPackaged && typeof loginSettings.openAtLogin === 'boolean' && loginSettings.openAtLogin !== store.get('launchAtLogin')) {
    store.set({ launchAtLogin: loginSettings.openAtLogin });
  }
  createMainWindow(!startHidden);

  try {
    tray = createTray({
      showMain,
      setAllowRemote: (v) => setAllowRemote(!!v),
      quit: quitApp,
      rdpToConsole,
    });
    tray.update(buildState());
  } catch (e) {
    log('创建托盘失败', e.message);
  }

  signaling.start();
});
