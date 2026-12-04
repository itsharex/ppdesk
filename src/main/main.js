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
// WebRTC 默认把本机局域网地址藏成 xxx.local（mDNS），对方得靠组播解析才能直连：
// Windows 防火墙、代理软件、macOS「本地网络」权限任一拦了组播都会解析失败、只能走中转。
// 只有通过验证码认证后才交换候选地址，直接用真实局域网地址更稳（也便于日志判断双方是否在同一网段）。
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// 加固：被控时抓屏/发画面的窗口是隐藏的，主窗口最小化或被遮挡时，Chromium 可能把渲染进程当成后台降优先级、
// 冻结被遮挡窗口、节流定时器；窗口自身的 backgroundThrottling:false 管不到这几层，这里一并关掉。
// 注意：0.1.7「远程点最小化后被控端卡死」的真正原因不是这个，而是主进程 UI 线程卡在 Windows 模态循环里、
// 注入不了鼠标抬起（已把输入注入移到 utilityProcess，见 input-utility.js、docs/field-notes.md）。
// e2e 测不出来：Playwright 启动 Electron 时默认就带了这几个开关。
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// 远程控制要「跟手」，宁可弱网时偶尔卡一下，也不要一直多等（见 docs/field-notes.md「画面与延迟」）：
// - 接收端：WebRTC 抖动缓冲在接连有帧靠重传补齐后，会把约一个 RTT（最多 200ms）加进缓冲，60 秒没重传才撤掉，
//   实测鼠标到画面的延迟因此多出一个 RTT。nack_limit 设得够大（计数最多到 3），这一项就不再生效。
// - 发送端：RTP 带 playout-delay 扩展 min=0,max=0，接收端走低延迟渲染（帧解码完立即显示，不按时间戳排期）。
// - 发送端带宽估计不按丢包率压码率（LossBasedBweV2 关，旧的按丢包规则高阈值提到 30%）：跨境 / 无线链路常有与速率无关的
//   随机丢包，win188↔gwin 原始 UDP 0.5–8 Mbps 各档都丢约 12%，默认设置把可用带宽估到 0.9–1.7 Mbps，快速滚动 4fps；
//   改后估到 5 Mbps、快速滚动 30fps（丢的包由 NACK 重传补）。真拥塞仍由按延迟的估计和被控端自适应码率（rtc-common ABR，
//   会区分随机丢包和拥塞）处理。
// - FlexFEC（两端都开：发送端 FlexFEC-03 Enabled，接收端 Advertised 才会在 SDP 里协商）：AV1 下 RED/ULPFEC 不起作用，
//   丢包只能等 NACK 重传（多一个 RTT），win188↔gwin 快速滚动每 20s 累计卡顿 2.6s（中位）。开 FlexFEC 后 0.6s、拖窗口 3.6→1.9s，
//   帧率中位不变；FEC 码率由 WebRTC 按丢包率自动定，不丢包时几乎为 0。对方旧版本不协商 FlexFEC 时照旧只用 NACK。
// 命令行已经带了 --force-fieldtrials 时（测试对比用）不覆盖。
const FIELD_TRIALS = 'WebRTC-JitterEstimatorConfig/nack_limit:1000/WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/' +
  'WebRTC-Bwe-LossBasedBweV2/Enabled:false/WebRTC-BweLossExperiment/Enabled-0.02,0.30,0/' +
  'WebRTC-FlexFEC-03/Enabled/WebRTC-FlexFEC-03-Advertised/Enabled/';
if (!app.commandLine.hasSwitch('force-fieldtrials')) {
  app.commandLine.appendSwitch('force-fieldtrials', FIELD_TRIALS);
}
// 必须与 package.json 的 build.appId 一致，否则任务栏固定图标与运行中的窗口会分成两个、系统通知也不显示
if (process.platform === 'win32') app.setAppUserModelId('dev.prompt2app.ppdesk');

if (!USER_DATA_OVERRIDE && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const { Store, QUALITIES, VERIFY_MODES } = require('./store');
const { Signaling } = require('./signaling');
const { SessionManager, RENDERER_DIR, PRELOAD_DIR } = require('./session-manager');
const { getDisplays, isFakeScreen, cursorOnDisplay } = require('./displays');
const { createTray } = require('./tray');
const cursorShape = require('./cursor-shape');
const devflags = require('./devflags');
const permissions = require('./permissions');
const { contextMenuItems, menuGate } = require('./overlay-logic');
const overlayMenuGate = menuGate();
const resolution = require('./resolution');
const { createProvider: createResolutionProvider } = require('./resolution-providers');

const PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
const IS_MAC = process.platform === 'darwin';
const MAX_CLIP = 4 * 1024 * 1024;
const CLIP_SLOW_MS = 1000;          // 读一次剪贴板超过 1s 算卡住
const CLIP_PAUSE_BASE = 30000;      // 卡住后暂停同步 30s，连续卡住逐次加长
const CLIP_PAUSE_MAX = 5 * 60000;
let clipPauseUntil = 0;
let clipSlowCount = 0;

function log(...args) {
  console.log(`[main ${new Date().toISOString()}]`, ...args);
}

/**
 * macOS「本地网络」隐私权限探测：向本机所在网段的 .1（通常是路由器）发起一次 TCP 连接。
 * 被系统拦截时立刻（几毫秒内）返回 EHOSTUNREACH；放行时会连上、被拒绝或超时。
 * 顺带在启动时就触发系统的授权询问，而不是等到第一次远程连接时才弹。
 * @returns {Promise<{state: 'allowed'|'denied'|'unknown', detail: string}>}
 */
function probeLocalNetwork() {
  return new Promise((resolve) => {
    let target = null;
    try {
      const nets = require('os').networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const a of nets[name] || []) {
          if (a.internal || a.family !== 'IPv4') continue;
          const p = a.address.split('.').map(Number);
          const lan = p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
          if (!lan) continue;
          target = `${p[0]}.${p[1]}.${p[2]}.${p[3] === 1 ? 254 : 1}`;
          break;
        }
        if (target) break;
      }
    } catch (_) { /* ignore */ }
    if (!target) { resolve({ state: 'unknown', detail: '没有局域网地址' }); return; }
    const t0 = Date.now();
    const sock = require('net').connect({ host: target, port: 80 });
    const done = (state, detail) => { sock.destroy(); clearTimeout(timer); resolve({ state, detail: `${detail}，${Date.now() - t0}ms` }); };
    const timer = setTimeout(() => done('allowed', '超时（未被拦截）'), 3000);
    sock.on('connect', () => done('allowed', '已连通'));
    sock.on('error', (e) => {
      if (e.code === 'EHOSTUNREACH' && Date.now() - t0 < 300) done('denied', e.code);
      else done(e.code === 'EHOSTUNREACH' ? 'unknown' : 'allowed', e.code || 'error');
    });
  });
}

/**
 * 本地网络权限被拒时弹窗引导：macOS 不允许应用自己打开这个开关，只能把用户带到对应设置页。
 * 「不再提醒」记在配置里（localNetworkPromptOff）；每次启动最多弹一次。
 */
async function promptLocalNetwork() {
  try {
    if (store && store.get && store.get('localNetworkPromptOff')) return;
    const r = await dialog.showMessageBox({
      type: 'warning',
      title: 'PP远程',
      message: '请允许 PP远程 访问「本地网络」',
      detail: '没有这个权限时，和同一局域网里的电脑也只能经服务器中转，画面会卡、延迟高。\n\n点「去打开」后，在「本地网络」列表里把 PP远程 的开关打开，然后重新打开 PP远程。',
      buttons: ['去打开', '以后再说', '不再提醒'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (r.response === 0) await openPermissionSettings('localNetwork');
    else if (r.response === 2 && store && store.set) store.set({ localNetworkPromptOff: true });
  } catch (e) { log('[网络] 本地网络提示失败', e && e.message); }
}

/** 本机网卡摘要（只记网段，不记完整地址），排查「局域网连不上」用：en0=192.168.1.* utun4=198.18.0.*(代理) */
function networkSummary() {
  try {
    const out = [];
    const nets = require('os').networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const a of nets[name] || []) {
        if (a.internal || a.family !== 'IPv4') continue;
        const p = a.address.split('.');
        const proxy = p[0] === '198' && (p[1] === '18' || p[1] === '19') ? '(代理)' : '';
        out.push(`${name}=${p.slice(0, 3).join('.')}.*${proxy}`);
      }
    }
    return out.join(' ') || '无';
  } catch (_) {
    return '?';
  }
}

let store = null;
let signaling = null;
let sm = null;
let mainWindow = null;
let tray = null;
let quitting = false;
let resMgr = null;          // 被控端分辨率（修改 / 会话结束恢复）
let resQuitDone = false;    // 退出前已等分辨率恢复完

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
    overlayShow: store.get('overlayShow') !== false,
    overlayHidden: sm ? sm.isOverlayHidden() : false,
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
  } else if (kind === 'localNetwork') {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork');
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

/**
 * 同 handle，但会话窗口已关闭（会话刚结束、窗口正在销毁）时返回 fallback 而不是抛错：
 * 渲染进程里定时 / 连接建立时发起的调用很容易和会话结束撞上，抛错只会在 stderr 留一条无意义的报错。
 */
function handleSoft(channel, roles, fallback, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const r = checkSender(event, roles);
    if (!r) return fallback;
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

// app:openExternal 允许打开的站点
const EXTERNAL_HOSTS = new Set(['github.com']);
// 公共服务器人数已满时，控制端窗口里「自建服务器教程」按钮打开的固定地址（渲染进程不能传入网址）
const SELF_HOST_GUIDE_URL = 'https://github.com/prompt2app/ppdesk/tree/main/deploy';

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

// 输入事件校验与注入子进程共用一份（input-core.js），两条注入通路都在注入前校验
const { sanitizeInput } = require('./input-core');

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

  handle('app:setSettings', ['app'], async (r, e, partial) => {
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
    if (partial.overlayShow !== undefined) {
      assert(isBool(partial.overlayShow));
      patch.overlayShow = partial.overlayShow;
      // 关提示条前看一下是不是控制端在操作（控制端能远程打开设置、点开关）：刚有远程输入就不保存，
      // 免得控制端借此把远控提示藏起来（等一下再看：注入子进程报告远程输入的消息可能比这个调用晚到）
      // （只在正被远程控制时检查：会话已结束就没有控制端了）
      if (!partial.overlayShow && store.get('overlayShow') !== false) {
        const controlled = sm.getOverlaySessions().length > 0;
        await new Promise((res) => setTimeout(res, 150));
        if ((controlled || sm.getOverlaySessions().length > 0) && sm.overlayRemoteBusy()) {
          log('设置：关闭顶部提示条时刚有远程输入，可能是控制端操作的，不保存');
          return { ok: false, error: '对方正在操作这台电脑，不能关闭「被远程控制时显示顶部提示条」。请本机用户在对方没有操作时再改' };
        }
      }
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
    if (patch.overlayShow !== undefined) sm.onOverlaySettingChanged(patch.overlayShow);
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

  handle('app:clearDevicePassword', ['app'], (r, e, id) => {
    assert(isDeviceId(id));
    store.clearDevicePassword(id);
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
    // 只放行已知站点（目前只有「关于」里的源码仓库），且不带账号密码，避免渲染进程被注入时借此打开任意链接
    assert(EXTERNAL_HOSTS.has(u.hostname) && !u.username && !u.password && !u.port, '不允许打开这个链接');
    await shell.openExternal(u.toString());
  });

  handle('app:checkPermissions', ['app'], () => checkPermissions());

  handle('app:openPermissionSettings', ['app'], (r, e, kind) => {
    assert(kind === 'screen' || kind === 'accessibility' || kind === 'localNetwork');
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

  // 连接建立后渲染进程用 getStats 读出的 DTLS 远端证书，核对是否为对方 SDP 里经 fmac 认证的指纹（见 sm.verifyDtls）
  handleSoft('session:verifyDtls', ['viewer', 'host'], false, (r, e, certs) => {
    if (!Array.isArray(certs) || !certs.length || certs.length > 8) return sm.verifyDtls(r.role, r.sess, []);
    const clean = certs.map((c) => ({
      algorithm: c && isStr(c.algorithm, 16) ? c.algorithm : '',
      fingerprint: c && isStr(c.fingerprint, 200) ? c.fingerprint : '',
      der: c && isStr(c.der, 32 * 1024) ? c.der : '',
    }));
    return sm.verifyDtls(r.role, r.sess, clean);
  });

  // 剪贴板：DTLS 远端证书核对通过前不读（不把本机剪贴板发给未确认的对端）也不写
  // 被控端断开时 host 页面的剪贴板轮询可能正好撞上会话结束（角色已注销）：返回 null（暂时读不到），不在 stderr 报错
  handleSoft('clip:read', ['viewer', 'host'], null, (r) => {
    if (!sm.peerVerified(r.sess)) return null;
    // 读剪贴板是同步调用，会卡住整个主进程（信令、认证、其它会话都停）。
    // Windows 远程桌面开着剪贴板重定向时，剪贴板内容由 rdpclip 延迟提供，远程桌面客户端不响应时一次读取能卡几十秒；
    // 读得慢就暂停同步一段时间，避免每秒卡一次。
    // 暂停期间返回 null（不是 ''）：渲染进程据此区分「暂时读不到」和「剪贴板是空的」，
    // 被控端不会把暂停结束后读到的、本机原有的剪贴板内容当成新复制的发给对方。
    const now = Date.now();
    if (now < clipPauseUntil) return null;
    const t = clipboard.readText();
    const cost = Date.now() - now;
    if (cost > CLIP_SLOW_MS) {
      clipSlowCount++;
      const pause = Math.min(CLIP_PAUSE_MAX, CLIP_PAUSE_BASE * clipSlowCount);
      clipPauseUntil = Date.now() + pause;
      log(`[clipboard] 读取剪贴板用了 ${cost}ms（可能是远程桌面剪贴板重定向卡住），暂停剪贴板同步 ${Math.round(pause / 1000)}s`);
    } else if (clipSlowCount && cost < 100) {
      clipSlowCount = 0;
    }
    return t.length > MAX_CLIP ? '' : t;
  });

  handle('clip:write', ['viewer', 'host'], (r, e, text) => {
    assert(isStr(text, MAX_CLIP));
    if (!sm.peerVerified(r.sess)) return;
    clipboard.writeText(text);
  });

  // ===== viewer =====
  handle('viewer:getSession', ['viewer'], (r) => sm.viewerGetSession(r.sess));

  on('viewer:submitCode', ['viewer'], (r, e, code, remember) => {
    if (!isStr(code, 64) || !code.trim()) return;
    sm.viewerSubmitCode(r.sess, code, remember === true);
  });

  on('viewer:close', ['viewer'], (r, e, reason) => {
    sm.viewerClose(r.sess, isStr(reason, 64) ? reason : 'closed');
  });

  on('viewer:ended', ['viewer'], (r, e, reason) => {
    sm.viewerEnded(r.sess, isStr(reason, 64) ? reason : 'closed');
  });

  on('viewer:openSelfHostGuide', ['viewer'], () => {
    shell.openExternal(SELF_HOST_GUIDE_URL).catch(() => {});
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
    const t0 = Date.now();
    const list = await getDisplays();
    const cost = Date.now() - t0;
    if (cost > 1500) log(`[displays] 枚举显示器用了 ${cost}ms`);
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

  // 本机光标位置（0..1）和形状（shape：'arrow' / 'text' / 'hand' / …，取不到时没有这个字段）
  handleSoft('host:cursor', ['host'], null, (r, e, displayId) => {
    if (!isStr(displayId, 64) || !sm.peerVerified(r.sess)) return null;
    const p = cursorOnDisplay(displayId);
    if (!p) return null;
    const shape = cursorShape.get();
    if (shape) p.shape = shape;
    return p;
  });

  // 分辨率：displayId 为当前显示器 id；w/h 为要改成的分辨率（必须在 resList 列出的档里）
  // 会话刚结束、host 窗口正在关时 resList 定时器（100ms 去抖）可能还会发一次：给「不支持」而不是抛错
  handleSoft('host:resList', ['host'], { supported: false, reason: 'unsupported' }, (r, e, displayId) => {
    assert(isStr(displayId, 64));
    return sm.hostResList(r.sess, displayId);
  });

  handle('host:resSet', ['host'], (r, e, displayId, w, h) => {
    assert(isStr(displayId, 64) && Number.isInteger(w) && Number.isInteger(h) && w >= 320 && h >= 200 && w <= 16384 && h <= 16384);
    return sm.hostResSet(r.sess, displayId, w, h);
  });

  handle('host:resReset', ['host'], (r, e, displayId) => {
    assert(isStr(displayId, 64));
    return sm.hostResReset(r.sess, displayId);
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

  // 被控会话结束时，主进程先让 host 页面关掉连接（释放 TURN 中转分配）再销毁窗口；页面关完发这个，不必等超时。
  // 这时会话已结束、角色已注销（checkSender 认不出），只按发送方 webContents 找正在等它的窗口，别的什么也不做
  ipcMain.on('session:tornDown', (event) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isOwnPage(frame.url, ROLE_DIR.host)) return;
    if (sm) sm.hostTornDown(event.sender);
  });

  // ===== overlay =====
  handle('overlay:getSessions', ['overlay'], () => sm.getOverlaySessions());

  on('overlay:disconnect', ['overlay'], (r, e, target) => {
    if (target === 'all' || isStr(target, 128)) sm.overlayDisconnect(target);
  });

  on('overlay:hide', ['overlay'], () => sm.overlayHide());

  // 右键提示条：原生菜单「隐藏提示条 / 断开」。隐藏仍走 overlayHide（远程输入刚发生时会被拒绝并说明原因，
  // 控制端不能借右键替本机用户隐藏）；托盘图标不在时不给「隐藏」
  on('overlay:contextMenu', ['overlay'], (r, e, target) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    const connId = isStr(target, 128) ? target : null;
    const items = contextMenuItems({
      canHide: !!tray && tray.alive(),
      connId,
      sessionCount: sm.getOverlaySessions().length,
    }).map((it) => ({
      label: it.label,
      click: () => (it.id === 'hide' ? sm.overlayHide() : sm.overlayDisconnect(it.target)),
    }));
    if (!items.length || !overlayMenuGate()) return;
    Menu.buildFromTemplate(items).popup({ window: win });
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
  // 权限判断见 permissions.js（控制端「检查」摄像头放行是为了收集所有网卡的 ICE 候选，开着代理 TUN 时也能局域网直连）
  const ctxOf = (wc, url) => {
    const r = wc && sm ? sm.roleOf(wc) : null;
    const pageUrl = url || (wc ? wc.getURL() : '');
    const page = isOwnPage(pageUrl, 'host') ? 'host' : isOwnPage(pageUrl, 'viewer') ? 'viewer' : isOwnPage(pageUrl) ? 'app' : null;
    return { role: r ? r.role : null, page };
  };
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc ? wc.getURL() : '');
    const ok = permissions.allowRequest(permission, { ...ctxOf(wc, url), mediaTypes: (details && details.mediaTypes) || [] });
    if (!ok || permission === 'media') log('[permission] request', permission, ok ? '允许' : '拒绝', url, JSON.stringify((details && details.mediaTypes) || []));
    callback(ok);
  });
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    const url = (details && details.requestingUrl) || (wc ? wc.getURL() : '');
    return permissions.allowCheck(permission, { ...ctxOf(wc, url), mediaType: details && details.mediaType });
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

app.on('before-quit', (e) => {
  quitting = true;
  if (sm) sm.endAll('app-quit', true);
  // 被控期间改过对方（本机）分辨率：等恢复完再退出（最多 12 秒；恢复不了的下次启动再恢复）
  if (resMgr && !resQuitDone && resMgr.pending()) {
    e.preventDefault();
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resQuitDone = true;
      app.quit();
    };
    setTimeout(done, 12000);
    resMgr.restoreAll('程序退出').catch((err) => log('[分辨率] 退出前恢复失败', err.message)).finally(done);
  }
});

app.on('will-quit', () => {
  if (sm) sm.destroy();
  if (signaling) signaling.stop();
  if (tray) tray.destroy();
  cursorShape.stop();
});

app.whenReady().then(() => {
  require('./filelog').init(app.getPath('userData'));
  store = new Store(app.getPath('userData'), {
    safeStorage: devflags.FAKE_SAFESTORAGE ? devflags.fakeSafeStorage : safeStorage,
    log: (...a) => log('[store]', ...a),
  });
  log('userData:', app.getPath('userData'), isFakeScreen() ? '(FAKE_SCREEN)' : '');
  log('版本', app.getVersion(), process.platform, process.arch, app.isPackaged ? '安装版' : '开发版', '网卡', networkSummary());
  if (IS_MAC) {
    setTimeout(() => {
      probeLocalNetwork().then((r) => {
        if (r.state === 'denied') {
          log(`[网络] 本地网络权限：被 macOS 拦截（${r.detail}），局域网内只能走中转。请在「系统设置 › 隐私与安全性 › 本地网络」里打开 PP远程`);
          promptLocalNetwork();
        } else {
          log(`[网络] 本地网络权限：${r.state === 'allowed' ? '正常' : '未知'}（${r.detail}）`);
        }
      });
    }, 2000);
  }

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

  const resLog = (...a) => log(...a);
  resMgr = resolution.createResolutionManager({
    provider: createResolutionProvider({ dir: app.getPath('userData'), fakeResolution: devflags.FAKE_RESOLUTION, fakeScreen: isFakeScreen() }),
    store: resolution.createRestoreStore(path.join(app.getPath('userData'), resolution.RESTORE_FILE)),
    log: resLog,
    onChanged: () => { if (sm) sm.notifyDisplaysChanged('分辨率已修改'); },
  });
  // 上次被控时改过分辨率、没来得及恢复（崩溃、被强制结束）：先恢复
  if (resMgr.pending()) {
    log('[分辨率] 发现上次没恢复的分辨率，正在恢复');
    resMgr.restoreAll('启动时恢复上次残留').catch((e) => log('[分辨率] 启动时恢复失败', e.message));
  }

  sm = new SessionManager({
    store,
    signaling,
    resolution: resMgr,
    log: (...a) => log('[session]', ...a),
    // 悬浮条隐藏后只剩托盘 / 菜单栏提示「远控中」：托盘图标不在（创建失败）就不让隐藏
    overlayCanHide: () => !!tray && tray.alive(),
    // 隐藏时发一条系统通知（Windows 托盘图标常被收进「^」里看不见）
    onOverlayHidden: (why) => { if (tray) tray.notifyOverlayHidden(why); },
  });
  // 显示器分辨率 / 缩放 / 增减变化：通知被控会话重新抓屏（尺寸变了才重建采集）
  const { screen: electronScreen } = require('electron');
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) {
    electronScreen.on(ev, () => sm.notifyDisplaysChanged(ev));
  }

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
      showOverlay: () => sm.overlayShow(),
      disconnectAllHosts: () => sm.overlayDisconnect('all'),
    });
    tray.update(buildState());
  } catch (e) {
    log('创建托盘失败', e.message);
  }

  signaling.start();
});
