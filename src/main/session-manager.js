'use strict';
// 会话管理：控制端（viewer）与被控端（host）会话表、挑战-应答、失败锁定、
// requireConfirm 确认框、viewer/host/overlay 窗口、signal 路由、presence 轮询、历史设备。
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { app, BrowserWindow, dialog, screen, powerSaveBlocker } = require('electron');
const input = require('./input');
const auth = require('./auth');
const devflags = require('./devflags');
const { sanitizeFileName } = require('./filename');
const { createPowerBlock } = require('./power-block');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_DIR = path.join(__dirname, '..', 'preload');

// 测试开关只在开发构建生效（见 devflags.js）
const AUTO_ACCEPT = devflags.AUTO_ACCEPT;
const SHOW_HOST = devflags.SHOW_HOST;

const MAX_HOST_SESSIONS = 3;
const MAX_HOST_PENDING = 10;
const MAX_PENDING_PER_PEER = 2; // 同一控制端 ID 同时待验证的会话数
const MAX_CONTROLLER_PENDING = 5;
const MAX_ATTEMPTS_PER_CONN = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
const LOCK_MS = 10 * 60 * 1000;
// 全局失败计数（与对方 ID 无关，防止换 ID 绕过锁定）：10 分钟内累计失败 20 次，暂停接受所有连接 10 分钟
const GLOBAL_FAIL_LIMIT = 20;
const GLOBAL_LOCK_MS = 10 * 60 * 1000;
const CONFIRM_TIMEOUT_MS = 30 * 1000;
const AUTH_TIMEOUT_MS = 2 * 60 * 1000; // 待验证会话最长保留时间（防止占满名额）
const CONNECT_TIMEOUT_MS = 30 * 1000;
const PRESENCE_INTERVAL_MS = 30 * 1000;
const MAX_QUEUE = 500;
// 被控会话结束时等 host 页面关掉 RTCPeerConnection（释放 TURN 中转分配）的最长时间，超时直接销毁窗口
const HOST_TEARDOWN_MS = 500;
const MAX_SIGNAL_BYTES = 60 * 1024;
const MAX_OPEN_FILES = 8;
// DTLS 核对通过后等输入直连 port 交付完再回复 host 页面的最长时间（子进程通常在页面加载时已预先启动好，1~2ms 就交付完）
const ATTACH_WAIT_MS = 2000;
const MAX_FILE_SIZE = 100 * 1024 * 1024 * 1024;

// 渲染进程不能伪造的 signal 类型（由主进程生成）
const RESERVED_KINDS = new Set(['challenge', 'auth', 'auth-result']);
// 渲染进程允许发出的 signal 类型
const VIEWER_KINDS = new Set(['answer', 'ice', 'hangup']);
const HOST_KINDS = new Set(['offer', 'ice', 'hangup']);

// 被控端悬浮条：平时缩成屏幕顶部正中的小标签（窗口真的缩小，不挡本机点击），
// 鼠标移上去展开成完整条（含断开按钮），离开 2 秒后缩回；可拖到屏幕左/右边缘贴边。
const OVERLAY_W = 560; // 完整条量不出宽度时的兜底宽度
const OVERLAY_MIN_W = 240;
const OVERLAY_MAX_W = 760;
const OVERLAY_H = 46; // 完整条 38 + 上下各 4 留白
const OVERLAY_MINI_W = 132;
const OVERLAY_MINI_W_MULTI = 156; // 多个会话时多一个数量角标
const OVERLAY_MINI_H = 28;
const OVERLAY_TOP_GAP = 4;
const OVERLAY_POLL_MS = 120; // 轮询鼠标位置（窗口小且透明，靠渲染进程 hover 不可靠，也省去额外 IPC）
const OVERLAY_LEAVE_MS = 2000;
const OVERLAY_INTRO_MS = 3000; // 刚开始被控时先完整显示 3 秒，让本机用户看清是谁在控制
const OVERLAY_SNAP_PX = 40; // 拖到离屏幕左/右边缘这么近就贴边
const OVERLAY_MOVE_SETTLE_MS = 400; // 拖动停下这么久才算拖完（mac 的 moved 在拖动中会连续触发）

function fmtId(id) {
  return id ? String(id).replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3') : '';
}
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function strOr(v, max, def = '') {
  return typeof v === 'string' ? v.slice(0, max) : def;
}
/** 是否本应用自己的 host 页面（file:// .../renderer/host/host.html），交付输入通道前校验 */
function isHostPage(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return false;
  try {
    let p = path.resolve(fileURLToPath(url));
    let want = path.resolve(RENDERER_DIR, 'host', 'host.html');
    if (process.platform === 'win32') {
      p = p.toLowerCase();
      want = want.toLowerCase();
    }
    return p === want;
  } catch (_) {
    return false;
  }
}
function validPeerPlatform(p) {
  return p === 'mac' || p === 'win' || p === 'linux' ? p : '';
}

let adminCache = null;
/** Windows：当前进程是否以管理员身份运行（net session 只有管理员能成功） */
function isWindowsAdmin() {
  if (process.platform !== 'win32') return false;
  if (adminCache !== null) return adminCache;
  try {
    require('child_process').execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    adminCache = true;
  } catch (_) {
    adminCache = false;
  }
  return adminCache;
}

function baseWebPreferences(preloadName, extra) {
  return Object.assign(
    {
      preload: path.join(PRELOAD_DIR, preloadName),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
    extra || {}
  );
}

class SessionManager extends EventEmitter {
  /**
   * @param {object} opts { store, signaling, log }
   */
  constructor(opts) {
    super();
    this.store = opts.store;
    this.signaling = opts.signaling;
    this.log = opts.log || ((...a) => console.log('[session]', ...a));
    this.controllers = new Map(); // connId -> controller session
    this.hosts = new Map(); // connId -> host session
    this.wcRoles = new Map(); // webContents.id -> { role, sess }
    this.failures = new Map(); // controllerId -> [ts]
    this.locks = new Map(); // controllerId -> until
    this.globalFailures = []; // ts（所有控制端）
    this.globalLockUntil = 0;
    this.pendingByes = []; // 信令离线时没发出去的 bye，重新上线后补发
    this.hostTeardowns = new Map(); // host webContents id -> {finish, timer}（见 _destroyHostWindow）
    this.presence = Object.create(null); // id -> boolean
    this.presenceWaiters = [];
    this.overlay = null;
    this._ov = null; // 悬浮条形态（展开/小标签、位置锚点、轮询定时器）
    this.presenceTimer = setInterval(() => this.pollPresence(), PRESENCE_INTERVAL_MS);
    // 被控期间阻止系统睡眠 / 熄屏（会话状态每次变化时在 _changed 里更新）
    this.power = createPowerBlock(powerSaveBlocker, (...a) => this.log(...a));
    // 被控端分辨率管理（resolution.js）；会话结束时恢复它改过的分辨率
    this.resolution = opts.resolution || null;
  }

  // =================== 公共：状态 ===================

  getActiveSessions() {
    const list = [];
    for (const h of this.hosts.values()) {
      if (h.state === 'active') list.push({ connId: h.connId, role: 'host', peerId: h.peerId, peerName: h.peerName, startedAt: h.startedAt });
    }
    for (const c of this.controllers.values()) {
      if (c.state === 'active') list.push({ connId: c.connId, role: 'controller', peerId: c.peerId, peerName: c.peerName, startedAt: c.startedAt });
    }
    return list;
  }

  roleOf(webContents) {
    if (!webContents) return null;
    return this.wcRoles.get(webContents.id) || null;
  }

  _changed() {
    this.power.update(this._hostCount(['active']) > 0);
    this.emit('change');
  }

  _sendTo(win, channel, data) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, data);
  }

  _sendSignal(connId, data) {
    return this.signaling.send({ type: 'signal', connId, data });
  }

  _sendBye(connId, reason) {
    const msg = { type: 'bye', connId, reason: reason || 'closed' };
    if (this.signaling.send(msg)) return true;
    // 信令暂时离线：记下来，重新上线后补发，避免服务器和对端残留会话
    if (this.pendingByes.length < 100) this.pendingByes.push(msg);
    return false;
  }

  /** 被控端全局锁定信息（主界面提示用） */
  getHostLock() {
    return this.globalLockUntil > Date.now() ? { until: this.globalLockUntil } : null;
  }

  // =================== 服务器消息入口 ===================

  onServerMessage(msg) {
    switch (msg.type) {
      case 'incoming':
        this._onIncoming(msg);
        break;
      case 'connect-error':
        this._onConnectError(msg);
        break;
      case 'signal':
        this._onSignal(msg);
        break;
      case 'bye':
        this._onBye(msg);
        break;
      case 'presence':
        this._onPresence(msg);
        break;
      case 'kicked':
        this.endAll('kicked', false);
        break;
      case 'error':
        this.log('服务器错误：', msg.message);
        break;
      default:
    }
  }

  /**
   * 信令断开：还没建立的会话无法继续（验证/协商都依赖信令），直接结束；
   * 已建立的会话走 WebRTC 点对点，不依赖信令，保留（服务器对短暂掉线有宽限期）。
   */
  onSignalingOffline() {
    for (const c of Array.from(this.controllers.values())) {
      if (c.state !== 'ended' && c.state !== 'active') {
        this._deliverViewer(c, { kind: 'connect-error', reason: 'server-offline' });
        this._endController(c, 'server-offline', false);
      }
    }
    for (const h of Array.from(this.hosts.values())) {
      if (h.state !== 'active') this._endHost(h, 'server-offline', false);
    }
  }

  /** 信令重新上线（已注册）：补发离线期间的 bye，并告诉服务器哪些会话仍然有效 */
  onSignalingOnline() {
    const byes = this.pendingByes;
    this.pendingByes = [];
    for (const m of byes) this.signaling.send(m);
    for (const h of this.hosts.values()) {
      if (h.state === 'active') this.signaling.send({ type: 'session-active', connId: h.connId });
    }
  }

  /** 关闭「允许他人远程协助」：立即结束所有被控会话（含待验证、待确认、进行中） */
  onAllowRemoteDisabled() {
    for (const h of Array.from(this.hosts.values())) {
      if (h.state === 'active') {
        this._endHost(h, 'host-disabled', true);
      } else {
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'disabled' });
        this._endHost(h, 'disabled', true);
      }
    }
  }

  endAll(reason, sendBye) {
    for (const c of Array.from(this.controllers.values())) {
      if (c.state !== 'ended') {
        if (sendBye) this._sendBye(c.connId, reason);
        this._endController(c, reason, true);
      }
    }
    for (const h of Array.from(this.hosts.values())) this._endHost(h, reason, sendBye);
  }

  // =================== 控制端（viewer） ===================

  /**
   * 主窗口发起连接：生成 connId、创建 viewer 窗口、发 connect。
   */
  connect(targetId) {
    const id = String(targetId == null ? '' : targetId).replace(/\s+/g, '');
    if (!/^\d{9}$/.test(id)) return { ok: false, error: '设备 ID 应为 9 位数字' };
    if (id === this.store.get('deviceId')) return { ok: false, error: '不能远程控制本机' };
    if (!this.signaling.online) return { ok: false, error: '尚未连接到服务器，请稍后再试' };

    for (const c of this.controllers.values()) {
      if (c.peerId === id && c.state !== 'ended' && c.win && !c.win.isDestroyed()) {
        if (c.win.isMinimized()) c.win.restore();
        c.win.show();
        c.win.focus();
        return { ok: true };
      }
    }
    let pending = 0;
    for (const c of this.controllers.values()) if (c.state === 'connecting' || c.state === 'auth') pending++;
    if (pending >= MAX_CONTROLLER_PENDING) return { ok: false, error: '同时发起的连接过多，请稍后再试' };

    const known = this.store.getDevices().find((d) => d.id === id);
    const c = {
      connId: crypto.randomUUID(),
      peerId: id,
      peerName: known ? known.name : '',
      peerPlatform: known ? known.platform : '',
      state: 'connecting',
      nonce: null,
      ys: null, // 被控端 SPAKE2 份额
      pakeKeys: null, // 提交验证码后按验证方式算出的候选会话密钥
      key: null, // 认证通过后确定的会话密钥（用于校验 DTLS 指纹）
      peerFps: null, // 对方 offer 里经 fmac 认证的 DTLS 指纹（只认第一份 offer）
      dtlsOk: false, // 连接建立后渲染进程已用 getStats 核对过 DTLS 远端证书
      startedAt: 0,
      win: null,
      queue: [],
      subscribed: false,
      loads: 0,
      timer: null,
    };
    this.controllers.set(c.connId, c);
    this._createViewerWindow(c);
    this._startControllerConnect(c);
    return { ok: true };
  }

  _startControllerConnect(c) {
    c.state = 'connecting';
    c.nonce = null;
    c.ys = null;
    c.pakeKeys = null;
    c.key = null;
    c.peerFps = null;
    c.dtlsOk = false;
    c.startedAt = 0;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      if (c.state === 'connecting') {
        this._sendBye(c.connId, 'timeout');
        this._deliverViewer(c, { kind: 'connect-error', reason: 'timeout' });
        this._endController(c, 'timeout', false);
      }
    }, CONNECT_TIMEOUT_MS);
    if (!this.signaling.send({ type: 'connect', targetId: c.peerId, connId: c.connId })) {
      this._deliverViewer(c, { kind: 'connect-error', reason: 'server-offline' });
      this._endController(c, 'server-offline', false);
    }
  }

  /** viewer 页面重新加载（如点「重新连接」）→ 用新 connId 重新发起 */
  _restartController(c) {
    if (c.state !== 'ended') {
      this._sendBye(c.connId, 'reconnect');
      input.endSession(c.connId);
    }
    this.controllers.delete(c.connId);
    c.connId = crypto.randomUUID();
    this.controllers.set(c.connId, c);
    if (!this.signaling.online) {
      c.state = 'ended';
      this._deliverViewer(c, { kind: 'connect-error', reason: 'server-offline' });
      this._changed();
      return;
    }
    this._startControllerConnect(c);
    this._changed();
  }

  _createViewerWindow(c) {
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 480,
      minHeight: 320,
      backgroundColor: '#000000',
      title: `远程控制 ${fmtId(c.peerId)}`,
      show: false,
      webPreferences: baseWebPreferences('viewer-preload.js', { backgroundThrottling: false }),
    });
    c.win = win;
    const wc = win.webContents;
    const wcId = wc.id;
    this.wcRoles.set(wcId, { role: 'viewer', sess: c });
    require('./filelog').attachWebContents(wc, 'viewer');
    // 只有进入远程画面后才忽略本地菜单快捷键（Cmd+Q / Cmd+W 等转发给远端），
    // 验证码阶段保留，mac 上 ⌘V 粘贴验证码依赖「编辑」菜单。由 viewer 通过 setCaptureKeys 切换。
    wc.setIgnoreMenuShortcuts(false);
    // 远控进行中关闭窗口（窗口关闭按钮、Windows 上的 Alt+F4）先确认，避免误断开
    win.on('close', (e) => {
      if (c.state !== 'active' || c.allowClose) return;
      e.preventDefault();
      if (c.closePrompt) return;
      c.closePrompt = true;
      dialog
        .showMessageBox(win, {
          type: 'question',
          buttons: ['取消', '断开'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          title: '断开远程控制',
          message: `要断开与 ${c.peerName ? c.peerName + '（' + fmtId(c.peerId) + '）' : fmtId(c.peerId)} 的远程控制吗？`,
          detail: process.platform === 'win32' ? 'Alt+F4 等系统快捷键会作用在本机窗口；要关闭对方的窗口，请用工具栏「快捷键」菜单发送。' : '',
        })
        .then((r) => {
          c.closePrompt = false;
          if (r.response === 1) this.viewerClose(c, 'user');
        })
        .catch(() => { c.closePrompt = false; });
    });

    win.once('ready-to-show', () => win.show());
    const sendFocus = (v) => { if (!win.isDestroyed() && !wc.isDestroyed()) wc.send('viewer:focus', v); };
    win.on('focus', () => sendFocus(true));
    win.on('blur', () => sendFocus(false));
    wc.on('did-start-loading', () => {
      c.subscribed = false;
      c.queue = c.queue.filter(() => c.loads === 0); // 首次加载保留排队消息，重载时丢弃旧会话消息
    });
    wc.on('did-finish-load', () => {
      c.loads++;
      if (c.loads > 1) this._restartController(c);
    });
    wc.on('render-process-gone', () => {
      if (!win.isDestroyed()) win.destroy();
    });
    win.on('closed', () => {
      this.wcRoles.delete(wcId);
      clearTimeout(c.timer);
      if (c.state !== 'ended') this._sendBye(c.connId, 'closed');
      input.endSession(c.connId);
      c.state = 'ended';
      c.win = null;
      this.controllers.delete(c.connId);
      this._changed();
    });

    win.loadFile(path.join(RENDERER_DIR, 'viewer', 'viewer.html'), {
      query: { connId: c.connId, peerId: c.peerId },
    });
  }

  _deliverViewer(c, data) {
    if (c.subscribed && c.win && !c.win.isDestroyed()) {
      c.win.webContents.send('session:signal', data);
    } else if (c.queue.length < MAX_QUEUE) {
      c.queue.push(data);
    }
  }

  _endController(c, reason, notify) {
    if (c.state === 'ended') return;
    c.state = 'ended';
    clearTimeout(c.timer);
    if (notify) this._deliverViewer(c, { kind: 'bye', reason: reason || 'closed' });
    this._changed();
  }

  _onConnectError(msg) {
    const c = this.controllers.get(msg.connId);
    if (!c || c.state === 'ended') return;
    const reason = strOr(msg.reason, 32, 'invalid');
    this._deliverViewer(c, { kind: 'connect-error', reason });
    this._endController(c, reason, false);
  }

  _onControllerSignal(c, data) {
    if (c.state === 'ended') return;
    switch (data.kind) {
      case 'challenge': {
        if (typeof data.nonce !== 'string' || !/^[0-9a-f]{16,128}$/i.test(data.nonce)) return;
        if (c.state !== 'connecting' && c.state !== 'auth') return;
        clearTimeout(c.timer);
        c.nonce = data.nonce;
        c.ys = isPlainObject(data.ys) ? data.ys : null;
        c.pakeKeys = null;
        if (typeof data.hostName === 'string' && data.hostName) c.peerName = data.hostName.slice(0, 64);
        const pf = validPeerPlatform(data.hostPlatform);
        if (pf) c.peerPlatform = pf;
        if (c.state === 'connecting') c.state = 'auth';
        this._deliverViewer(c, {
          kind: 'challenge',
          nonce: data.nonce,
          hostName: c.peerName,
          hostPlatform: c.peerPlatform,
        });
        return;
      }
      case 'auth-result': {
        const out = { kind: 'auth-result', ok: data.ok === true };
        if (!out.ok) {
          out.reason = strOr(data.reason, 32, 'bad-code');
          if (Number.isFinite(data.remaining)) out.remaining = data.remaining;
          c.pakeKeys = null;
        } else {
          if (c.state !== 'auth') return;
          // 被控端必须证明自己也知道验证码（SPAKE2 确认值），否则可能是冒充的被控端
          const key = auth.viewerFinish(c.pakeKeys, data.via, data.confirm);
          c.pakeKeys = null;
          if (!key) {
            this.log('被控端确认值校验失败，可能遭到中间人攻击', c.connId);
            this._sendBye(c.connId, 'insecure');
            this._endController(c, 'insecure', true);
            return;
          }
          c.key = key;
          c.state = 'active';
          c.startedAt = Date.now();
          this._changed();
        }
        this._deliverViewer(c, out);
        return;
      }
      case 'offer': {
        if (c.state !== 'active' || !c.key) return;
        if (c.peerFps) return; // 被控端每个会话只发一次 offer，之后的（重放等）一律忽略
        // 严格检查 SDP 格式 + 校验 fmac（见 auth.inspectSdp 的说明）；交给渲染进程的是检查过的同一个字符串
        const r = auth.verifySignedSdp(c.key, 'offer', data.sdp, data.fmac);
        if (!r.ok) {
          this.log('offer 的 SDP / DTLS 指纹校验失败，可能遭到中间人攻击', c.connId, r.reason);
          this._sendBye(c.connId, 'insecure');
          this._endController(c, 'insecure', true);
          return;
        }
        c.peerFps = r.fingerprints;
        this._deliverViewer(c, { kind: 'offer', sdp: r.sdp, fps: r.fingerprints });
        return;
      }
      default:
        // 其余消息（ice / hangup / toast 等）只在认证通过后转给 viewer
        if (c.state !== 'active') return;
        this._deliverViewer(c, data);
    }
  }

  // ---- viewer IPC ----

  viewerGetSession(c) {
    return {
      connId: c.connId,
      peerId: c.peerId,
      peerName: c.peerName,
      peerPlatform: c.peerPlatform,
      iceServers: this.signaling.iceServers,
      defaultQuality: this.store.get('defaultQuality'),
    };
  }

  viewerSubscribe(c) {
    c.subscribed = true;
    const q = c.queue;
    c.queue = [];
    for (const d of q) this._deliverViewer(c, d);
  }

  viewerSubmitCode(c, code) {
    if (c.state !== 'auth' || !c.nonce) return;
    const ctx = { nonce: c.nonce, hostId: c.peerId, viewerId: this.store.get('deviceId') || '' };
    const r = auth.viewerRespond(c.ys, code, ctx);
    c.nonce = null; // 每个 challenge 只提交一次，失败后被控端会发新的
    // 对方没有可用的验证方式（如仅固定密码但未设置）时也发一次空的 auth，让对方按失败处理并提示
    c.pakeKeys = r ? r.keys : null;
    this._sendSignal(c.connId, { kind: 'auth', xs: r ? r.msg.xs : {}, tags: r ? r.msg.tags : {} });
  }

  viewerSendSignal(c, data) {
    if (c.state === 'ended') return;
    if (!this._validOutgoing(data, VIEWER_KINDS)) return;
    if (data.kind === 'answer') {
      if (c.state !== 'active' || !c.key) return;
      // 自己的 answer 也过一遍严格检查：对方新版本同样会检查，不合规的发出去也会被拒
      const r = auth.inspectSdp(auth.sdpText(data.sdp, 'answer'));
      const fmac = r.ok ? auth.fingerprintMac(c.key, 'answer', r.sdp) : null;
      if (!fmac) {
        this.log('本端 answer 的 SDP 不合规或缺少 DTLS 指纹，已中止', c.connId, r.reason || '');
        this._sendBye(c.connId, 'insecure');
        this._endController(c, 'insecure', true);
        return;
      }
      data = { kind: 'answer', sdp: r.sdp, fmac };
    } else if (data.kind !== 'hangup' && c.state !== 'active') {
      return;
    }
    this._sendSignal(c.connId, data);
  }

  /** viewer 自己判定会话结束（ICE 失败、超时等）：通知对方并结束，窗口保留以便「重新连接」 */
  viewerEnded(c, reason) {
    if (c.state === 'ended') return;
    this._sendBye(c.connId, reason || 'closed');
    input.endSession(c.connId);
    this._endController(c, reason, false);
  }

  /** 进入/离开远程画面：只有远程画面阶段才把 Cmd+Q / Cmd+W 等本地菜单快捷键转发给远端 */
  viewerSetCaptureKeys(c, on) {
    const win = c.win;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(!!on);
  }

  viewerClose(c, reason) {
    c.allowClose = true;
    if (c.state !== 'ended') {
      this._sendBye(c.connId, reason || 'closed');
      this._endController(c, reason, false);
    }
    if (c.win && !c.win.isDestroyed()) c.win.close();
  }

  viewerRemember(c, dev) {
    if (dev.id !== c.peerId) return;
    this.store.upsertDevice({
      id: dev.id,
      name: dev.name || c.peerName,
      platform: validPeerPlatform(dev.platform) || c.peerPlatform,
    });
    this.emit('devices');
  }

  _validOutgoing(data, allowed) {
    if (!isPlainObject(data) || typeof data.kind !== 'string' || data.kind.length > 32) return false;
    if (RESERVED_KINDS.has(data.kind)) return false;
    if (allowed && !allowed.has(data.kind)) return false;
    let size;
    try {
      size = Buffer.byteLength(JSON.stringify(data));
    } catch (_) {
      return false;
    }
    return size <= MAX_SIGNAL_BYTES;
  }

  // =================== 被控端（host） ===================

  _hostCount(states) {
    let n = 0;
    for (const h of this.hosts.values()) if (states.includes(h.state)) n++;
    return n;
  }

  _rejectIncoming(connId, reason) {
    this._sendSignal(connId, { kind: 'auth-result', ok: false, reason });
    this._sendBye(connId, reason);
  }

  _onIncoming(msg) {
    const connId = msg.connId;
    const from = msg.from;
    if (typeof connId !== 'string' || !connId || connId.length > 128) return;
    if (typeof from !== 'string' || !/^\d{9}$/.test(from)) return;
    if (this.hosts.has(connId) || this.controllers.has(connId)) return;

    if (!this.store.get('allowRemote')) {
      this._rejectIncoming(connId, 'disabled');
      return;
    }
    if (this._isLocked(from)) {
      this._rejectIncoming(connId, 'locked');
      return;
    }
    if (this._hostCount(['active']) >= MAX_HOST_SESSIONS) {
      this._rejectIncoming(connId, 'busy');
      return;
    }
    // 同一控制端最多 MAX_PENDING_PER_PEER 个待验证会话：再来新的就结束它最早的那个（通常是重连遗留）
    const samePeer = Array.from(this.hosts.values()).filter((x) => x.peerId === from && x.state === 'challenge');
    if (samePeer.length >= MAX_PENDING_PER_PEER) this._evictPending(samePeer[0]);
    // 总名额满时淘汰最早的、还没提交过验证码的会话，而不是拒绝新来的（防止被人占满名额）
    if (this._hostCount(['challenge', 'confirming']) >= MAX_HOST_PENDING) {
      const victim = Array.from(this.hosts.values()).find((x) => x.state === 'challenge' && x.attempts === 0);
      if (!victim) {
        this._rejectIncoming(connId, 'busy');
        return;
      }
      this._evictPending(victim);
    }

    const h = {
      connId,
      peerId: from,
      peerName: strOr(msg.fromName, 64),
      peerPlatform: validPeerPlatform(msg.fromPlatform),
      state: 'challenge',
      nonce: null,
      pake: null, // SPAKE2 本地秘密（每个 challenge 一份）
      key: null, // 认证通过后的会话密钥（用于校验 DTLS 指纹）
      peerFps: null, // 对方 answer 里经 fmac 认证的 DTLS 指纹（只认第一份 answer）
      dtlsOk: false, // 连接建立后渲染进程已用 getStats 核对过 DTLS 远端证书；之前不注入键鼠（两条通路：主进程不注入、不交付子进程直连 port）、不读光标、不收文件、不碰剪贴板、不改分辨率
      pageLoaded: false, // host 页面已加载完成（交付输入直连 port 的条件之一）
      attempts: 0,
      startedAt: 0,
      ready: false,
      win: null,
      queue: [],
      subscribed: false,
      files: new Map(),
      timer: null,
      confirmAbort: null,
    };
    this.hosts.set(connId, h);
    h.timer = setTimeout(() => {
      if (h.state === 'challenge' || h.state === 'confirming') this._endHost(h, 'timeout', true);
    }, AUTH_TIMEOUT_MS);
    this._sendChallenge(h);
  }

  _evictPending(h) {
    this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'busy' });
    this._endHost(h, 'busy', true);
  }

  /** 当前可用的验证码：[{type, code}] */
  _candidateCodes() {
    const mode = this.store.get('verifyMode');
    const list = [];
    if (mode === 'temp' || mode === 'both') {
      const t = this.store.get('tempCode');
      if (t) list.push({ type: 'temp', code: t });
    }
    if (mode === 'fixed' || mode === 'both') {
      const pw = this.store.getFixedPassword();
      if (pw) list.push({ type: 'fixed', code: pw });
    }
    return list;
  }

  _sendChallenge(h) {
    h.nonce = auth.newNonce();
    const { ys, secrets } = auth.hostStart(this._candidateCodes());
    h.pake = secrets;
    this._sendSignal(h.connId, {
      kind: 'challenge',
      nonce: h.nonce,
      ys,
      hostName: this.store.get('deviceName'),
      hostPlatform: input.HOST_PLATFORM,
    });
  }

  _isLocked(peerId) {
    const now = Date.now();
    if (this.globalLockUntil > now) return true;
    const until = this.locks.get(peerId);
    if (until && until > now) return true;
    if (until) this.locks.delete(peerId);
    return false;
  }

  /** 记录一次失败；返回 'peer' / 'global' 表示触发了锁定 */
  _recordFailure(peerId) {
    const now = Date.now();
    const list = (this.failures.get(peerId) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    list.push(now);
    this.failures.set(peerId, list);
    this.globalFailures = this.globalFailures.filter((t) => now - t < FAIL_WINDOW_MS);
    this.globalFailures.push(now);
    if (this.globalFailures.length >= GLOBAL_FAIL_LIMIT) {
      this.globalFailures = [];
      this.globalLockUntil = now + GLOBAL_LOCK_MS;
      this.log('验证失败次数过多，暂停接受远程连接至', new Date(this.globalLockUntil).toLocaleString());
      clearTimeout(this.globalLockTimer);
      this.globalLockTimer = setTimeout(() => this._changed(), GLOBAL_LOCK_MS + 500);
      this._lockOut(null);
      this._changed();
      return 'global';
    }
    if (list.length >= FAIL_LIMIT) {
      this.locks.set(peerId, now + LOCK_MS);
      this.failures.delete(peerId);
      this._lockOut(peerId);
      return 'peer';
    }
    return null;
  }

  /** 锁定后结束对应（peerId 为 null 时是全部）还在验证中的会话 */
  _lockOut(peerId) {
    for (const x of Array.from(this.hosts.values())) {
      if (x.state !== 'challenge' && x.state !== 'confirming') continue;
      if (peerId && x.peerId !== peerId) continue;
      this._sendSignal(x.connId, { kind: 'auth-result', ok: false, reason: 'locked' });
      this._endHost(x, 'locked', true);
    }
  }

  async _onHostAuth(h, data) {
    if (h.state !== 'challenge') return;
    if (!isPlainObject(data.xs) || !isPlainObject(data.tags)) return;
    const nonce = h.nonce;
    const pake = h.pake;
    if (!nonce || !pake) return;
    h.nonce = null; // 每个 nonce 只能用一次
    h.pake = null;
    h.attempts++;

    if (!this.store.get('allowRemote')) {
      this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'disabled' });
      this._endHost(h, 'disabled', true);
      return;
    }
    if (this._isLocked(h.peerId)) {
      this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'locked' });
      this._endHost(h, 'locked', true);
      return;
    }

    let result = auth.hostVerify(pake, data, { nonce, hostId: this.store.get('deviceId') || '', viewerId: h.peerId });
    // 发出 challenge 之后验证码被刷新或验证方式被修改：旧码作废
    if (result.ok && !this._candidateCodes().some((c) => c.type === result.type && c.code === result.code)) result = { ok: false };

    if (!result.ok) {
      const locked = this._recordFailure(h.peerId);
      if (locked) {
        if (h.state !== 'ended') {
          this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'locked' });
          this._endHost(h, 'locked', true);
        }
        return;
      }
      const remaining = Math.max(0, MAX_ATTEMPTS_PER_CONN - h.attempts);
      this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'bad-code', remaining });
      if (remaining <= 0) {
        this._endHost(h, 'too-many', true);
        return;
      }
      this._sendChallenge(h);
      return;
    }

    this.failures.delete(h.peerId);

    if (this._hostCount(['active']) >= MAX_HOST_SESSIONS) {
      this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'busy' });
      this._endHost(h, 'busy', true);
      return;
    }

    if (this.store.get('requireConfirm') && !AUTO_ACCEPT) {
      h.state = 'confirming';
      const allowed = await this._confirm(h);
      if (h.state !== 'confirming') return; // 等待期间会话已结束
      if (!allowed) {
        h.state = 'challenge';
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'rejected' });
        this._endHost(h, 'rejected', true);
        return;
      }
      if (!this.store.get('allowRemote')) {
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'disabled' });
        this._endHost(h, 'disabled', true);
        return;
      }
      if (this._hostCount(['active']) >= MAX_HOST_SESSIONS) {
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'busy' });
        this._endHost(h, 'busy', true);
        return;
      }
    }

    clearTimeout(h.timer);
    h.state = 'active';
    h.key = result.key;
    h.startedAt = Date.now();
    this._sendSignal(h.connId, { kind: 'auth-result', ok: true, via: result.type, confirm: auth.hostConfirm(result.key) });
    // 告诉服务器会话已建立（不再计入控制端「未完成会话」上限；信令短暂掉线时保留）
    this.signaling.send({ type: 'session-active', connId: h.connId });
    this._createHostWindow(h);
    this._changed();
  }

  _confirm(h) {
    return new Promise((resolve) => {
      const ac = new AbortController();
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        h.confirmAbort = null;
        resolve(v);
      };
      const timer = setTimeout(() => {
        ac.abort();
        finish(false);
      }, CONFIRM_TIMEOUT_MS);
      h.confirmAbort = () => {
        ac.abort();
        finish(false);
      };
      try {
        if (process.platform === 'darwin') app.focus({ steal: true });
      } catch (_) { /* ignore */ }
      const who = `设备 ${fmtId(h.peerId)}${h.peerName ? `（${h.peerName}）` : ''}`;
      dialog
        .showMessageBox({
          type: 'question',
          buttons: ['拒绝', '允许'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          title: '远程控制请求',
          message: `${who} 请求远程控制本机，是否允许？`,
          detail: '30 秒内未响应将自动拒绝。',
          signal: ac.signal,
        })
        .then((r) => finish(r.response === 1))
        .catch(() => finish(false));
    });
  }

  _createHostWindow(h) {
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: SHOW_HOST,
      title: `PP远程 - 被控会话 ${fmtId(h.peerId)}`,
      skipTaskbar: !SHOW_HOST,
      webPreferences: baseWebPreferences('host-preload.js', {
        backgroundThrottling: false,
        additionalArguments: devflags.FAKE_SCREEN ? ['--ppdesk-fake-screen', '--ppdesk-fake-screen-mode=' + devflags.FAKE_SCREEN_MODE] : [],
      }),
    });
    h.win = win;
    const wc = win.webContents;
    const wcId = wc.id;
    this.wcRoles.set(wcId, { role: 'host', sess: h });
    require('./filelog').attachWebContents(wc, 'host');
    wc.on('did-start-loading', () => {
      h.subscribed = false;
      h.pageLoaded = false;
      // 页面（重新）加载：旧页面的连接随之消失，新页面的连接没核对过 DTLS 远端证书之前一律不放行
      h.dtlsOk = false;
    });
    // 页面加载完成：只预先启动输入注入子进程（Windows 默认启用，见 input-utility.js），不交付直连 port。
    // port 一旦交出，输入就不再经过主进程（hostInput 的 dtlsOk 闸门管不到），所以等 DTLS 远端证书核对通过后
    // 才交付（见 verifyDtls → _attachHostInput）；此前 host 页面只能走 IPC → hostInput，被 dtlsOk 闸门挡住。
    wc.on('did-finish-load', () => {
      h.pageLoaded = true;
      if (h.state === 'active' && isHostPage(wc.getURL())) input.warmUp();
      this._attachHostInput(h);
    });
    wc.on('render-process-gone', () => this._endHost(h, 'host-crashed', true));
    win.on('closed', () => {
      this.wcRoles.delete(wcId);
      h.win = null;
      this._endHost(h, 'host-closed', true);
    });
    win.loadFile(path.join(RENDERER_DIR, 'host', 'host.html'), { query: { connId: h.connId } });
  }

  _deliverHost(h, data) {
    if (h.subscribed && h.win && !h.win.isDestroyed()) {
      h.win.webContents.send('session:signal', data);
    } else if (h.queue.length < MAX_QUEUE) {
      h.queue.push(data);
    }
  }

  _onHostSignal(h, data) {
    if (data.kind === 'auth') {
      this._onHostAuth(h, data).catch((e) => this.log('认证处理异常', e));
      return;
    }
    if (data.kind === 'hangup' && h.state !== 'active') {
      // 控制端在验证阶段放弃（超时、关闭等）：立即释放待验证名额
      this._endHost(h, strOr(data.reason, 64, 'peer-closed') || 'peer-closed', true);
      return;
    }
    if (h.state !== 'active') return;
    if (RESERVED_KINDS.has(data.kind)) return;
    if (data.kind === 'answer') {
      if (h.peerFps) return; // 每个会话只认第一份 answer
      const r = h.key ? auth.verifySignedSdp(h.key, 'answer', data.sdp, data.fmac) : { ok: false, reason: 'no-key' };
      if (!r.ok) {
        this.log('answer 的 SDP / DTLS 指纹校验失败，可能遭到中间人攻击', h.connId, r.reason);
        this._endHost(h, 'insecure', true);
        return;
      }
      h.peerFps = r.fingerprints;
      data = { kind: 'answer', sdp: r.sdp, fps: r.fingerprints };
    } else if (data.kind === 'offer') {
      return; // 被控端不接受 offer
    }
    this._deliverHost(h, data);
  }

  _endHost(h, reason, sendBye) {
    if (h.state === 'ended') return;
    const wasActive = h.state === 'active';
    h.state = 'ended';
    clearTimeout(h.timer);
    if (h.confirmAbort) h.confirmAbort();
    if (sendBye) this._sendBye(h.connId, reason);
    input.endSession(h.connId);
    if (this.resolution) {
      this.resolution.release(h.connId, '会话结束：' + reason).catch((e) => this.log('恢复分辨率失败', e.message));
    }
    for (const id of Array.from(h.files.keys())) this.hostSaveFileAbort(h, id);
    if (h.win && !h.win.isDestroyed()) {
      const win = h.win;
      // 先注销角色：之后 host 页面的任何 IPC（输入、文件、剪贴板……）都认不出、不执行
      this.wcRoles.delete(win.webContents.id);
      this._destroyHostWindow(win, h.subscribed && h.pageLoaded);
    }
    h.win = null;
    this.hosts.delete(h.connId);
    if (wasActive && this.store.get('refreshAfterSession')) this.store.refreshTempCode();
    this._updateOverlay();
    this._changed();
    this.log('被控会话结束', h.connId, reason);
  }

  /**
   * 销毁被控会话窗口。直接 destroy 时页面里的 RTCPeerConnection 来不及 close，TURN 中转分配不会释放、
   * 要等 coturn 10 分钟后过期（每台设备配额只有几个，连续重连几次就 486）。所以页面在线时先发 {kind:'bye'}，
   * 页面 pc.close() 后回 session:tornDown 再销毁；最多等 HOST_TEARDOWN_MS。
   */
  _destroyHostWindow(win, pageAlive) {
    if (!win || win.isDestroyed()) return;
    const wc = win.webContents;
    if (!pageAlive || wc.isDestroyed() || wc.isCrashed()) {
      win.destroy();
      return;
    }
    const wcId = wc.id;
    const finish = () => {
      const p = this.hostTeardowns.get(wcId);
      if (!p) return;
      this.hostTeardowns.delete(wcId);
      clearTimeout(p.timer);
      if (!win.isDestroyed()) win.destroy();
    };
    this.hostTeardowns.set(wcId, { finish, timer: setTimeout(finish, HOST_TEARDOWN_MS) });
    try {
      wc.send('session:signal', { kind: 'bye' });
    } catch (_) {
      finish();
    }
  }

  /** host 页面已关掉连接（session:tornDown） */
  hostTornDown(wc) {
    const p = wc ? this.hostTeardowns.get(wc.id) : null;
    if (p) p.finish();
  }

  // ---- host IPC ----

  hostGetSession(h) {
    return {
      connId: h.connId,
      peerId: h.peerId,
      peerName: h.peerName,
      peerPlatform: h.peerPlatform,
      iceServers: this.signaling.iceServers,
      quality: this.store.get('defaultQuality'),
    };
  }

  hostSubscribe(h) {
    h.subscribed = true;
    const q = h.queue;
    h.queue = [];
    for (const d of q) this._deliverHost(h, d);
  }

  hostSendSignal(h, data) {
    if (h.state !== 'active') return;
    if (!this._validOutgoing(data, HOST_KINDS)) return;
    if (data.kind === 'offer') {
      // 用会话密钥给本端 DTLS 指纹做 MAC，控制端校验后才会接受这个 offer
      const r = auth.inspectSdp(auth.sdpText(data.sdp, 'offer'));
      const fmac = h.key && r.ok ? auth.fingerprintMac(h.key, 'offer', r.sdp) : null;
      if (!fmac) {
        this.log('本端 offer 的 SDP 不合规或缺少 DTLS 指纹，已拒绝发送', h.connId, r.reason || '');
        this._endHost(h, 'insecure', true);
        return;
      }
      data = { kind: 'offer', sdp: r.sdp, fmac };
    }
    this._sendSignal(h.connId, data);
  }

  hostInput(h, evt) {
    if (h.state !== 'active' || !h.dtlsOk) return;
    input.handle(evt, {
      connId: h.connId,
      displayId: evt.displayId,
      // 快捷键菜单的组合键按对方（被控端）系统编写，viewer 以 fromPlatform 标明，优先采用以免再做 Meta/Control 互换
      fromPlatform: input.pickFromPlatform(evt, h.peerPlatform),
      toast: (msg) => this._deliverHost(h, { kind: 'toast', msg }),
    });
  }

  hostSessionReady(h) {
    if (h.state !== 'active' || !h.dtlsOk) return;
    const first = !h.ready;
    h.ready = true;
    this._updateOverlay();
    if (first && process.platform === 'win32') {
      // UIPI：普通权限进程无法操作管理员窗口和 UAC 安全桌面，注入会被系统静默丢弃
      // 每个控制端只提示一次（之前每次连接都弹，太吵）；记在配置 uacHintPeers 里，最多记 50 个
      const shown = (this.store && typeof this.store.get === 'function' && this.store.get('uacHintPeers')) || [];
      const admin = isWindowsAdmin();
      if (!admin && h.peerId && !shown.includes(h.peerId)) {
        try { this.store.set({ uacHintPeers: [h.peerId].concat(shown).slice(0, 50) }); } catch (_) { /* ignore */ }
        this._deliverHost(h, {
          kind: 'toast',
          msg: '提示：对方电脑弹出 UAC 授权框或前台是管理员程序时，无法远程操作（画面也可能暂停）。请让对方手动处理，或以管理员身份运行PP远程。',
        });
      }
    }
  }

  // ---- 分辨率 ----

  hostResList(h, displayId) {
    if (h.state !== 'active' || !this.resolution) return { supported: false, reason: 'unsupported' };
    return this.resolution.list(displayId).catch((e) => {
      this.log('读取分辨率失败', e.message);
      return { supported: false, reason: 'error', msg: String(e.message || '').slice(0, 200) };
    });
  }

  hostResSet(h, displayId, w, hh) {
    if (h.state !== 'active' || !h.dtlsOk || !this.resolution) return { ok: false, w, h: hh, reason: 'unsupported' };
    return this.resolution.set(h.connId, displayId, w, hh).then((r) => {
      // 改的过程中会话结束了（排队等 PowerShell 期间对方断开）：立即恢复
      if (h.state !== 'active') this.resolution.release(h.connId, '会话已结束').catch(() => {});
      return r;
    }, (e) => {
      this.log('修改分辨率失败', e.message);
      return { ok: false, w, h: hh, reason: 'failed', msg: String(e.message || '').slice(0, 200) };
    });
  }

  hostResReset(h, displayId) {
    if (h.state !== 'active' || !h.dtlsOk || !this.resolution) return { ok: false, reason: 'unsupported' };
    return this.resolution.reset(displayId).catch((e) => ({ ok: false, reason: 'failed', msg: String(e.message || '').slice(0, 200) }));
  }

  /** 显示器分辨率 / 缩放 / 增减变化：通知所有被控会话（host 去抖后检查尺寸，变了才重新抓屏） */
  notifyDisplaysChanged(why) {
    input.displaysChanged();
    for (const h of this.hosts.values()) {
      if (h.state === 'active' && h.win) this._deliverHost(h, { kind: 'displays-changed', why: String(why || '') });
    }
  }

  hostClose(h, reason) {
    this._endHost(h, reason || 'host-closed', true);
  }

  // ---- DTLS 远端证书核对（host / viewer 共用） ----

  /**
   * 连接建立后渲染进程用 getStats 读出 DTLS 实际握手的远端证书，交给这里核对：
   * 必须是对方 offer/answer 里经 fmac 认证过的指纹。通过前主进程不注入键鼠、不写文件、不读写剪贴板；
   * 不一致说明 DTLS 对端不是认证过的那一方（SDP 解析差异等被利用），立即以 insecure 结束会话。
   * 被控端核对通过时还要交付输入直连 port（见 _attachHostInput），返回 Promise。
   * @param {'host'|'viewer'} role
   * @returns {boolean|Promise<boolean>}
   */
  verifyDtls(role, sess, certs) {
    if (!sess || sess.state !== 'active' || !sess.peerFps) return false;
    if (auth.dtlsCertMatches(sess.peerFps, certs)) {
      if (!sess.dtlsOk) this.log('DTLS 远端证书核对通过', sess.connId);
      sess.dtlsOk = true;
      if (role !== 'host') return true;
      // 被控端：现在才交付输入直连 port。等交付完（最多 ATTACH_WAIT_MS）再回 true，
      // 让 host 页面放行排队消息时 port 已经到位，第一批输入就走子进程；超时也照常放行（先走主进程通路，port 到了再切）
      const attached = this._attachHostInput(sess).catch(() => false);
      return Promise.race([attached, new Promise((r) => setTimeout(r, ATTACH_WAIT_MS))]).then(() => this.peerVerified(sess));
    }
    const got = (Array.isArray(certs) ? certs : []).map((c) => (c && `${c.algorithm} ${c.fingerprint}`) || '?').join(',');
    this.log('DTLS 远端证书与认证过的指纹不一致，可能遭到中间人攻击', sess.connId, '认证', sess.peerFps.join(','), '实际', got);
    sess.dtlsOk = false;
    if (role === 'host') {
      this._endHost(sess, 'insecure', true);
    } else {
      this._sendBye(sess.connId, 'insecure');
      input.endSession(sess.connId);
      this._endController(sess, 'insecure', true);
    }
    return false;
  }

  /**
   * 给被控会话的 host 页面交付直连输入注入子进程的 MessagePort。
   * 条件（异步启动子进程后再确认一次）：会话仍 active、DTLS 远端证书已核对通过、本会话自己的 host 页面已加载完成。
   * 核对通过前 port 根本不存在，子进程通路的键鼠注入、光标位置 / 形状读取都无从谈起。
   * @returns {Promise<boolean>} 是否交付
   */
  _attachHostInput(h) {
    const win = h.win;
    if (!win || win.isDestroyed()) return Promise.resolve(false);
    const wc = win.webContents;
    const valid = () => h.state === 'active' && h.dtlsOk && h.pageLoaded && h.win === win && !win.isDestroyed() && isHostPage(wc.getURL());
    if (!valid()) return Promise.resolve(false);
    return input.attachHost(h.connId, wc, h.peerPlatform, valid);
  }

  /** 剪贴板等本机资源：会话已认证且 DTLS 证书核对通过才允许渲染进程使用 */
  peerVerified(sess) {
    return !!(sess && sess.state === 'active' && sess.dtlsOk);
  }

  async hostSaveFileStart(h, id, name, size) {
    if (h.state !== 'active' || !h.dtlsOk) return { ok: false };
    if (h.files.has(id) || h.files.size >= MAX_OPEN_FILES) return { ok: false };
    if (size < 0 || size > MAX_FILE_SIZE) return { ok: false };
    const dir = devflags.DOWNLOAD_DIR ? path.resolve(devflags.DOWNLOAD_DIR) : app.getPath('downloads');
    const safe = sanitizeFileName(name);
    const ext = path.extname(safe);
    const base = safe.slice(0, safe.length - ext.length);
    // 占位，防止并发同名
    const entry = { fd: null, path: null, size, written: 0, chain: Promise.resolve(), failed: null };
    h.files.set(id, entry);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      for (let i = 0; i < 1000; i++) {
        const candidate = path.join(dir, i === 0 ? safe : `${base} (${i})${ext}`);
        try {
          entry.fd = await fs.promises.open(candidate, 'wx');
          entry.path = candidate;
          break;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
      }
      if (!entry.fd) throw new Error('无法生成文件名');
      if (h.state !== 'active' || h.files.get(id) !== entry) {
        await entry.fd.close().catch(() => {});
        await fs.promises.unlink(entry.path).catch(() => {});
        return { ok: false };
      }
      this.log('开始接收文件', entry.path, size);
      return { ok: true };
    } catch (e) {
      this.log('创建文件失败', e.message);
      h.files.delete(id);
      return { ok: false };
    }
  }

  hostSaveFileChunk(h, id, buf) {
    const f = h.files.get(id);
    if (!f || !f.fd) throw new Error('文件未开始');
    if (f.failed) throw f.failed;
    if (f.written + buf.length > f.size) {
      this.hostSaveFileAbort(h, id);
      throw new Error('文件数据超过声明大小');
    }
    const pos = f.written;
    f.written += buf.length;
    f.chain = f.chain.then(() => f.fd.write(buf, 0, buf.length, pos)).catch((e) => {
      f.failed = e;
    });
    return f.chain.then(() => {
      if (f.failed) throw f.failed;
    });
  }

  async hostSaveFileEnd(h, id) {
    const f = h.files.get(id);
    if (!f || !f.fd) throw new Error('文件未开始');
    h.files.delete(id);
    await f.chain;
    await f.fd.close().catch(() => {});
    if (f.failed) {
      await fs.promises.unlink(f.path).catch(() => {});
      throw f.failed;
    }
    if (f.written !== f.size) this.log('文件大小与声明不一致', f.path, f.written, f.size);
    this.log('文件已保存', f.path);
    return { path: f.path };
  }

  hostSaveFileAbort(h, id) {
    const f = h.files.get(id);
    if (!f) return;
    h.files.delete(id);
    const fd = f.fd;
    const p = f.path;
    f.chain
      .then(() => (fd ? fd.close() : null))
      .catch(() => {})
      .then(() => (p ? fs.promises.unlink(p) : null))
      .catch(() => {});
  }

  // =================== 悬浮条 overlay ===================

  getOverlaySessions() {
    const list = [];
    for (const h of this.hosts.values()) {
      if (h.state === 'active' && h.ready) {
        list.push({ connId: h.connId, peerId: h.peerId, peerName: h.peerName, peerPlatform: h.peerPlatform, startedAt: h.startedAt });
      }
    }
    return list;
  }

  overlayDisconnect(target) {
    if (target === 'all') {
      for (const h of Array.from(this.hosts.values())) {
        if (h.state === 'active') this._endHost(h, 'host-disconnected', true);
      }
      return;
    }
    const h = this.hosts.get(target);
    if (h) this._endHost(h, 'host-disconnected', true);
  }

  _updateOverlay() {
    const list = this.getOverlaySessions();
    if (!list.length) {
      if (this.overlay && !this.overlay.isDestroyed()) {
        // mac：setVisibleOnAllWorkspaces(visibleOnFullScreen) 会把进程切成 UIElement（隐藏 Dock 和菜单栏），
        // 销毁前设回去，Electron 会恢复 Dock 图标和应用菜单
        if (process.platform === 'darwin') {
          try { this.overlay.setVisibleOnAllWorkspaces(false); } catch (_) { /* ignore */ }
          try { if (app.dock && !app.dock.isVisible()) Promise.resolve(app.dock.show()).catch(() => {}); } catch (_) { /* ignore */ }
        }
        this.overlay.destroy();
      }
      this._ovStop();
      this.overlay = null;
      return;
    }
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.overlay.webContents.send('overlay:sessions', list);
      // 会话数量变了：小标签宽度、完整条宽度都可能要变（等渲染进程重绘后再量）
      if (this._ov && this._ov.count !== list.length) {
        this._ov.count = list.length;
        setTimeout(() => this._ovApply(this._ov && this._ov.expanded), 60);
      }
      return;
    }
    const wa = screen.getPrimaryDisplay().workArea;
    const ov = {
      expanded: true,
      fullW: OVERLAY_W,
      count: list.length,
      anchor: { cx: wa.x + wa.width / 2, y: wa.y + OVERLAY_TOP_GAP, side: 'center' },
      leaveAt: Date.now() + OVERLAY_INTRO_MS - OVERLAY_LEAVE_MS,
      busy: false,
      lastSet: null,
      poll: null,
      moveTimer: null,
    };
    const first = this._ovBounds(ov, true);
    const win = new BrowserWindow({
      ...first,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      title: 'PP远程',
      webPreferences: baseWebPreferences('overlay-preload.js'),
    });
    this._ovStop();
    this.overlay = win;
    this._ov = ov;
    ov.lastSet = first;
    const wcId = win.webContents.id;
    this.wcRoles.set(wcId, { role: 'overlay', sess: null });
    win.setAlwaysOnTop(true, 'screen-saver');
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) { /* ignore */ }
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive();
    });
    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed()) return;
      win.webContents.send('overlay:sessions', this.getOverlaySessions());
      // 按实际内容量一次完整条宽度
      setTimeout(() => { if (this.overlay === win && this._ov === ov && ov.expanded) this._ovApply(true); }, 60);
    });
    win.on('move', () => {
      if (this._ov !== ov) return;
      clearTimeout(ov.moveTimer);
      ov.moveTimer = setTimeout(() => this._ovOnMoved(win, ov), OVERLAY_MOVE_SETTLE_MS);
    });
    win.on('closed', () => {
      this.wcRoles.delete(wcId);
      if (this.overlay === win) {
        this.overlay = null;
        this._ovStop();
      }
    });
    ov.poll = setInterval(() => this._ovTick(win, ov), OVERLAY_POLL_MS);
    win.loadFile(path.join(RENDERER_DIR, 'overlay', 'overlay.html'));
  }

  _ovStop() {
    const ov = this._ov;
    if (!ov) return;
    clearInterval(ov.poll);
    clearTimeout(ov.moveTimer);
    this._ov = null;
  }

  /** 按锚点算悬浮条窗口位置：贴左/右边时靠边，否则以锚点为中心；保证在所在屏幕工作区内 */
  _ovBounds(ov, expanded) {
    const a = ov.anchor;
    let wa;
    try {
      wa = screen.getDisplayNearestPoint({ x: Math.round(a.cx), y: Math.round(a.y) }).workArea;
    } catch (_) {
      wa = screen.getPrimaryDisplay().workArea;
    }
    const miniW = ov.count > 1 ? OVERLAY_MINI_W_MULTI : OVERLAY_MINI_W;
    const width = expanded ? Math.max(OVERLAY_MIN_W, Math.min(ov.fullW, OVERLAY_MAX_W, wa.width)) : miniW;
    const height = expanded ? OVERLAY_H : OVERLAY_MINI_H;
    let x;
    if (a.side === 'left') x = wa.x;
    else if (a.side === 'right') x = wa.x + wa.width - width;
    else x = Math.round(a.cx - width / 2);
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
    const y = Math.max(wa.y, Math.min(Math.round(a.y), wa.y + wa.height - height));
    return { x, y, width, height };
  }

  /** 切换/刷新悬浮条形态：展开前先量完整条的宽度，再 setBounds */
  async _ovApply(expanded) {
    const win = this.overlay;
    const ov = this._ov;
    if (!win || win.isDestroyed() || !ov) return;
    ov.busy = true;
    try {
      if (expanded) {
        const w = await Promise.race([
          win.webContents.executeJavaScript('window.__ppOverlayMeasure ? window.__ppOverlayMeasure() : 0', false),
          new Promise((r) => setTimeout(() => r(0), 500)),
        ]).catch(() => 0);
        if (Number(w) > 0) ov.fullW = Math.ceil(Number(w)) + OVERLAY_TOP_GAP * 2 + 2;
      }
      if (win.isDestroyed() || this._ov !== ov) return;
      ov.expanded = !!expanded;
      const b = this._ovBounds(ov, ov.expanded);
      ov.lastSet = b;
      win.setBounds(b);
      // 个别平台上不可调整大小的窗口 setBounds 改不了尺寸：临时放开再改一次
      const got = win.getBounds();
      if (got.width !== b.width || got.height !== b.height) {
        try {
          win.setResizable(true);
          win.setBounds(b);
        } finally {
          win.setResizable(false);
        }
      }
    } catch (e) {
      this.log('悬浮条调整大小失败', e && e.message);
    } finally {
      ov.busy = false;
    }
  }

  /** 每 120ms：鼠标在悬浮条上 → 展开；展开后鼠标离开 2 秒 → 缩回小标签 */
  _ovTick(win, ov) {
    if (this._ov !== ov || win.isDestroyed()) return;
    if (ov.busy) return;
    let p;
    try {
      p = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    const b = win.getBounds();
    const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
    if (inside) {
      ov.leaveAt = 0;
      if (!ov.expanded) this._ovApply(true);
      return;
    }
    if (!ov.expanded) return;
    const now = Date.now();
    if (!ov.leaveAt) ov.leaveAt = now;
    else if (now - ov.leaveAt >= OVERLAY_LEAVE_MS) {
      ov.leaveAt = 0;
      this._ovApply(false);
    }
  }

  /** 用户拖动悬浮条停下后：记下新位置；离左/右边缘很近就贴边 */
  _ovOnMoved(win, ov) {
    if (this._ov !== ov || win.isDestroyed()) return;
    const b = win.getBounds();
    const last = ov.lastSet;
    if (last && b.x === last.x && b.y === last.y) return; // 我们自己 setBounds 引起的
    let wa;
    try {
      wa = screen.getDisplayMatching(b).workArea;
    } catch (_) {
      return;
    }
    let side = 'center';
    if (b.x - wa.x <= OVERLAY_SNAP_PX) side = 'left';
    else if (wa.x + wa.width - (b.x + b.width) <= OVERLAY_SNAP_PX) side = 'right';
    ov.anchor = { cx: b.x + b.width / 2, y: b.y, side };
    const nb = this._ovBounds(ov, ov.expanded);
    ov.lastSet = nb;
    if (nb.x !== b.x || nb.y !== b.y || nb.width !== b.width || nb.height !== b.height) win.setBounds(nb);
  }

  // =================== 路由 ===================

  _onSignal(msg) {
    if (!isPlainObject(msg.data) || typeof msg.data.kind !== 'string') return;
    const c = this.controllers.get(msg.connId);
    if (c) {
      if (msg.from && msg.from !== c.peerId) return;
      this._onControllerSignal(c, msg.data);
      return;
    }
    const h = this.hosts.get(msg.connId);
    if (h) {
      if (msg.from && msg.from !== h.peerId) return;
      this._onHostSignal(h, msg.data);
    }
  }

  _onBye(msg) {
    const reason = strOr(msg.reason, 64, 'peer-closed') || 'peer-closed';
    const c = this.controllers.get(msg.connId);
    if (c) {
      input.endSession(c.connId);
      this._endController(c, reason, true);
      return;
    }
    const h = this.hosts.get(msg.connId);
    if (h) this._endHost(h, reason, false);
  }

  // =================== 历史设备 / presence ===================

  pollPresence() {
    const ids = this.store.getDevices().map((d) => d.id).slice(0, 200);
    if (!ids.length || !this.signaling.online) return false;
    return this.signaling.send({ type: 'presence', ids });
  }

  _onPresence(msg) {
    if (!isPlainObject(msg.online)) return;
    for (const [id, v] of Object.entries(msg.online)) {
      if (/^\d{9}$/.test(id)) this.presence[id] = v === true;
    }
    const waiters = this.presenceWaiters;
    this.presenceWaiters = [];
    for (const w of waiters) w();
    this.emit('devices');
  }

  _devicesWithPresence() {
    const online = this.signaling.online;
    return this.store.getDevices().map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      remark: d.remark,
      favorite: d.favorite,
      lastConnectedAt: d.lastConnectedAt,
      online: online && Object.prototype.hasOwnProperty.call(this.presence, d.id) ? this.presence[d.id] : null,
    }));
  }

  async getDevices() {
    if (this.pollPresence()) {
      await new Promise((resolve) => {
        const t = setTimeout(done, 1500);
        function done() {
          clearTimeout(t);
          resolve();
        }
        this.presenceWaiters.push(done);
      });
    }
    return this._devicesWithPresence();
  }

  destroy() {
    clearInterval(this.presenceTimer);
    clearTimeout(this.globalLockTimer);
  }
}

module.exports = { SessionManager, sanitizeFileName, isWindowsAdmin, RENDERER_DIR, PRELOAD_DIR };
