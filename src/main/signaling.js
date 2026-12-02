'use strict';
// 信令客户端：主进程用 Node 22 全局 WebSocket 连接信令服务器。
// 自动重连（指数退避 1s→30s），25s 一次应用层 ping，register 后保存 deviceId/deviceKey。
const { EventEmitter } = require('events');

const PING_INTERVAL = 25000;
const PONG_TIMEOUT = 60000;
const MAX_MSG = 64 * 1024;
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.qq.com:3478' }];

/**
 * 事件：
 *  'state'    ({online, error})       连接状态变化
 *  'registered' ({deviceId, deviceKey, iceServers})
 *  'message'  (msg)                   除 registered/pong 外的所有服务器消息
 */
class Signaling extends EventEmitter {
  /**
   * @param {object} opts
   *  getUrl(): string
   *  getRegisterInfo(): {deviceId, deviceKey, name, platform, version}
   *  log(...args)
   */
  constructor(opts) {
    super();
    this.getUrl = opts.getUrl;
    this.getRegisterInfo = opts.getRegisterInfo;
    this.log = opts.log || ((...a) => console.log('[signaling]', ...a));
    this.ws = null;
    this.online = false;
    this.error = null;
    this.iceServers = DEFAULT_ICE;
    this.backoff = 1000;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastPong = 0;
    this.stopped = true;
    this.kicked = false;
  }

  start() {
    this.stopped = false;
    this.kicked = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    this._closeSocket();
    this._setOnline(false, null);
  }

  /** 服务器地址变化或用户要求时立即重连 */
  restart() {
    this.backoff = 1000;
    this.kicked = false;
    this.stopped = false;
    this._clearTimers();
    this._closeSocket();
    this._setOnline(false, null);
    this._connect();
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    let text;
    try {
      text = JSON.stringify(msg);
    } catch (e) {
      this.log('序列化失败', e.message);
      return false;
    }
    if (Buffer.byteLength(text) > MAX_MSG) {
      this.log('消息过大，已丢弃', msg && msg.type);
      return false;
    }
    try {
      this.ws.send(text);
      return true;
    } catch (e) {
      this.log('发送失败', e.message);
      return false;
    }
  }

  _connect() {
    if (this.stopped || this.kicked) return;
    if (typeof WebSocket !== 'function') {
      this._setOnline(false, '当前运行环境不支持 WebSocket');
      this.log('全局 WebSocket 不可用');
      return;
    }
    const url = this.getUrl();
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.log('连接失败', url, e.message);
      this._setOnline(false, '服务器地址无效');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    const connectTimeout = setTimeout(() => {
      if (this.ws === ws && ws.readyState === 0) {
        this.log('连接超时', url);
        try { ws.close(); } catch (_) { /* ignore */ }
      }
    }, 15000);

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      clearTimeout(connectTimeout);
      this.log('已连接', url);
      this.lastPong = Date.now();
      const info = this.getRegisterInfo();
      const reg = { type: 'register', name: info.name, platform: info.platform, version: info.version };
      if (info.deviceId && info.deviceKey) {
        reg.deviceId = info.deviceId;
        reg.deviceKey = info.deviceKey;
      }
      this.send(reg);
      this._startPing();
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        if (text.length > MAX_MSG * 2) return;
        msg = JSON.parse(text);
      } catch (_) {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this.lastPong = Date.now();
      this._onMessage(msg);
    });

    ws.addEventListener('close', () => {
      clearTimeout(connectTimeout);
      if (this.ws !== ws) return;
      this.ws = null;
      this._clearTimers();
      const wasOnline = this.online;
      this._setOnline(false, this.kicked ? '本机 ID 已在其他地方登录' : this.error);
      if (wasOnline) this.log('连接断开');
      this._scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close 事件随后会触发，这里只记录
      if (this.ws === ws && !this.online) this.error = '无法连接信令服务器';
    });
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'registered': {
        if (typeof msg.deviceId !== 'string' || typeof msg.deviceKey !== 'string') return;
        if (Array.isArray(msg.iceServers)) this.iceServers = msg.iceServers.slice(0, 16); // 服务器配置为空数组表示仅局域网直连
        this.backoff = 1000;
        this.emit('registered', { deviceId: msg.deviceId, deviceKey: msg.deviceKey, iceServers: this.iceServers });
        this._setOnline(true, null);
        return;
      }
      case 'pong':
        return;
      case 'kicked':
        this.log('被踢下线：同一 ID 在其他地方上线');
        this.kicked = true;
        this.emit('message', msg);
        this._closeSocket();
        this._setOnline(false, '本机 ID 已在其他地方登录');
        return;
      default:
        this.emit('message', msg);
    }
  }

  _startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!this.ws) return;
      if (Date.now() - this.lastPong > PONG_TIMEOUT) {
        this.log('心跳超时，重连');
        this._closeSocket(true);
        return;
      }
      this.send({ type: 'ping' });
    }, PING_INTERVAL);
  }

  _scheduleReconnect() {
    if (this.stopped || this.kicked) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _clearTimers() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /** @param {boolean} [reconnect] 关闭后是否走重连 */
  _closeSocket(reconnect) {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    try { ws.close(); } catch (_) { /* ignore */ }
    if (reconnect) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
      this._setOnline(false, null);
      this._scheduleReconnect();
    }
  }

  _setOnline(online, error) {
    const changed = this.online !== online || this.error !== error;
    this.online = online;
    this.error = error || null;
    if (changed) this.emit('state', { online: this.online, error: this.error });
  }
}

module.exports = { Signaling, DEFAULT_ICE };
