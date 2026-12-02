'use strict';
// 会话管理：控制端（viewer）与被控端（host）会话表、挑战-应答、失败锁定、
// requireConfirm 确认框、viewer/host/overlay 窗口、signal 路由、presence 轮询、历史设备。
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, screen } = require('electron');
const input = require('./input');
const auth = require('./auth');
const { sanitizeFileName } = require('./filename');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_DIR = path.join(__dirname, '..', 'preload');

const AUTO_ACCEPT = process.env.EASYDESK_AUTO_ACCEPT === '1';
const SHOW_HOST = process.env.EASYDESK_SHOW_HOST === '1';

const MAX_HOST_SESSIONS = 3;
const MAX_HOST_PENDING = 10;
const MAX_CONTROLLER_PENDING = 5;
const MAX_ATTEMPTS_PER_CONN = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
const LOCK_MS = 10 * 60 * 1000;
const CONFIRM_TIMEOUT_MS = 30 * 1000;
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 30 * 1000;
const PRESENCE_INTERVAL_MS = 30 * 1000;
const MAX_QUEUE = 500;
const MAX_SIGNAL_BYTES = 60 * 1024;
const MAX_OPEN_FILES = 8;
const MAX_FILE_SIZE = 100 * 1024 * 1024 * 1024;

// 渲染进程不能伪造的 signal 类型（由主进程生成）
const RESERVED_KINDS = new Set(['challenge', 'auth', 'auth-result']);

const OVERLAY_W = 560;
const OVERLAY_H = 48;

function fmtId(id) {
  return id ? String(id).replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3') : '';
}
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function strOr(v, max, def = '') {
  return typeof v === 'string' ? v.slice(0, max) : def;
}
function validPeerPlatform(p) {
  return p === 'mac' || p === 'win' || p === 'linux' ? p : '';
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
    this.presence = Object.create(null); // id -> boolean
    this.presenceWaiters = [];
    this.overlay = null;
    this.presenceTimer = setInterval(() => this.pollPresence(), PRESENCE_INTERVAL_MS);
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
    this.emit('change');
  }

  _sendTo(win, channel, data) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, data);
  }

  _sendSignal(connId, data) {
    return this.signaling.send({ type: 'signal', connId, data });
  }

  _sendBye(connId, reason) {
    return this.signaling.send({ type: 'bye', connId, reason: reason || 'closed' });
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

  /** 信令断开：服务器侧会话已失效，本地全部结束 */
  onSignalingOffline() {
    this.endAll('server-offline', false);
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
    // viewer 获得焦点时 Cmd+Q / Cmd+W 等也转发给远端，不触发本地菜单
    wc.setIgnoreMenuShortcuts(true);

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
        clearTimeout(c.timer);
        c.nonce = data.nonce;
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
        } else if (c.state === 'auth') {
          c.state = 'active';
          c.startedAt = Date.now();
          this._changed();
        }
        this._deliverViewer(c, out);
        return;
      }
      default:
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
    const proof = auth.computeProof(c.nonce, code);
    this._sendSignal(c.connId, { kind: 'auth', proof });
  }

  viewerSendSignal(c, data) {
    if (c.state === 'ended') return;
    if (!this._validOutgoing(data)) return;
    this._sendSignal(c.connId, data);
  }

  viewerClose(c, reason) {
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

  _validOutgoing(data) {
    if (!isPlainObject(data) || typeof data.kind !== 'string' || data.kind.length > 32) return false;
    if (RESERVED_KINDS.has(data.kind)) return false;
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
    const until = this.locks.get(from);
    if (until && until > Date.now()) {
      this._rejectIncoming(connId, 'locked');
      return;
    }
    if (until) this.locks.delete(from);
    if (this._hostCount(['active']) >= MAX_HOST_SESSIONS || this._hostCount(['challenge', 'confirming']) >= MAX_HOST_PENDING) {
      this._rejectIncoming(connId, 'busy');
      return;
    }

    const h = {
      connId,
      peerId: from,
      peerName: strOr(msg.fromName, 64),
      peerPlatform: validPeerPlatform(msg.fromPlatform),
      state: 'challenge',
      nonce: null,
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

  _sendChallenge(h) {
    h.nonce = auth.newNonce();
    this._sendSignal(h.connId, {
      kind: 'challenge',
      nonce: h.nonce,
      hostName: this.store.get('deviceName'),
      hostPlatform: input.HOST_PLATFORM,
    });
  }

  _verifyProof(nonce, proof) {
    const mode = this.store.get('verifyMode');
    const codes = [];
    if (mode === 'temp' || mode === 'both') codes.push(this.store.get('tempCode'));
    if (mode === 'fixed' || mode === 'both') {
      const pw = this.store.getFixedPassword();
      if (pw) codes.push(pw);
    }
    return auth.verifyProof(nonce, proof, codes);
  }

  _recordFailure(peerId) {
    const now = Date.now();
    const list = (this.failures.get(peerId) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    list.push(now);
    this.failures.set(peerId, list);
    if (list.length >= FAIL_LIMIT) {
      this.locks.set(peerId, now + LOCK_MS);
      this.failures.delete(peerId);
      return true;
    }
    return false;
  }

  async _onHostAuth(h, data) {
    if (h.state !== 'challenge') return;
    if (typeof data.proof !== 'string' || !/^[0-9a-f]{64}$/i.test(data.proof)) return;
    h.attempts++;
    const nonce = h.nonce;
    h.nonce = null; // 每个 nonce 只能用一次
    if (!nonce) return;

    if (!this._verifyProof(nonce, data.proof)) {
      const locked = this._recordFailure(h.peerId);
      if (locked) {
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'locked' });
        this._endHost(h, 'locked', true);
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
      if (this._hostCount(['active']) >= MAX_HOST_SESSIONS) {
        this._sendSignal(h.connId, { kind: 'auth-result', ok: false, reason: 'busy' });
        this._endHost(h, 'busy', true);
        return;
      }
    }

    clearTimeout(h.timer);
    h.state = 'active';
    h.startedAt = Date.now();
    this._sendSignal(h.connId, { kind: 'auth-result', ok: true });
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
      title: `易连远程 - 被控会话 ${fmtId(h.peerId)}`,
      skipTaskbar: !SHOW_HOST,
      webPreferences: baseWebPreferences('host-preload.js', {
        backgroundThrottling: false,
        additionalArguments: process.env.EASYDESK_FAKE_SCREEN === '1' ? ['--easydesk-fake-screen'] : [],
      }),
    });
    h.win = win;
    const wc = win.webContents;
    const wcId = wc.id;
    this.wcRoles.set(wcId, { role: 'host', sess: h });
    wc.on('did-start-loading', () => {
      h.subscribed = false;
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
    if (h.state !== 'active') return;
    if (RESERVED_KINDS.has(data.kind)) return;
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
    for (const id of Array.from(h.files.keys())) this.hostSaveFileAbort(h, id);
    if (h.win && !h.win.isDestroyed()) {
      this.wcRoles.delete(h.win.webContents.id);
      h.win.destroy();
    }
    h.win = null;
    this.hosts.delete(h.connId);
    if (wasActive && this.store.get('refreshAfterSession')) this.store.refreshTempCode();
    this._updateOverlay();
    this._changed();
    this.log('被控会话结束', h.connId, reason);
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
    if (!this._validOutgoing(data)) return;
    this._sendSignal(h.connId, data);
  }

  hostInput(h, evt) {
    if (h.state !== 'active') return;
    input.handle(evt, {
      connId: h.connId,
      displayId: evt.displayId,
      // 快捷键菜单的组合键按对方（被控端）系统编写，viewer 以 fromPlatform 标明，优先采用以免再做 Meta/Control 互换
      fromPlatform: evt.t === 'combo' ? evt.fromPlatform || h.peerPlatform : h.peerPlatform || evt.fromPlatform,
      toast: (msg) => this._deliverHost(h, { kind: 'toast', msg }),
    });
  }

  hostSessionReady(h) {
    if (h.state !== 'active') return;
    h.ready = true;
    this._updateOverlay();
  }

  hostClose(h, reason) {
    this._endHost(h, reason || 'host-closed', true);
  }

  async hostSaveFileStart(h, id, name, size) {
    if (h.state !== 'active') return { ok: false };
    if (h.files.has(id) || h.files.size >= MAX_OPEN_FILES) return { ok: false };
    if (size < 0 || size > MAX_FILE_SIZE) return { ok: false };
    const dir = process.env.EASYDESK_DOWNLOAD_DIR ? path.resolve(process.env.EASYDESK_DOWNLOAD_DIR) : app.getPath('downloads');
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
      if (this.overlay && !this.overlay.isDestroyed()) this.overlay.destroy();
      this.overlay = null;
      return;
    }
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.overlay.webContents.send('overlay:sessions', list);
      return;
    }
    const wa = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({
      width: OVERLAY_W,
      height: OVERLAY_H,
      x: Math.round(wa.x + (wa.width - OVERLAY_W) / 2),
      y: wa.y + 8,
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
      title: '易连远程',
      webPreferences: baseWebPreferences('overlay-preload.js'),
    });
    this.overlay = win;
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
      if (!win.isDestroyed()) win.webContents.send('overlay:sessions', this.getOverlaySessions());
    });
    win.on('closed', () => {
      this.wcRoles.delete(wcId);
      if (this.overlay === win) this.overlay = null;
    });
    win.loadFile(path.join(RENDERER_DIR, 'overlay', 'overlay.html'));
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
  }
}

module.exports = { SessionManager, sanitizeFileName, RENDERER_DIR, PRELOAD_DIR };
