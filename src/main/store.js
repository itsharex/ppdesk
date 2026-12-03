'use strict';
// 配置存储：<userData>/config.json，原子写（tmp + rename）。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { sanitizeSaved: sanitizeOverlayPos } = require('./overlay-logic');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_SERVER = 'wss://desk.prompt2app.dev';
const LEGACY_DEFAULT_SERVERS = ['ws://127.0.0.1:7788'];
const QUALITIES = ['smooth', 'balanced', 'hd'];
const VERIFY_MODES = ['temp', 'fixed', 'both'];
const MAX_DEVICES = 200;

function genTempCode() {
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return s;
}

function defaults() {
  return {
    deviceId: null,
    deviceKey: null,
    deviceName: (os.hostname() || '我的电脑').replace(/\.local$/i, '').slice(0, 64),
    allowRemote: false,
    verifyMode: 'temp',
    tempCode: genTempCode(),
    fixedPassword: '',
    refreshAfterSession: true,
    requireConfirm: false,
    serverUrl: DEFAULT_SERVER,
    launchAtLogin: false,
    defaultQuality: 'balanced',
    overlayShow: true, // 被远程控制时显示顶部提示条（关掉后会话开始时仍完整显示 3 秒）
    overlayPos: null, // 用户拖动后的提示条位置（overlay-logic.js toSaved），换了显示器就不用
    devices: [],
  };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) { /* ignore */ }
}

class Store {
  /**
   * @param {string} dir userData 目录
   * @param {object} [opts] { safeStorage, log }
   */
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'config.json');
    this.safeStorage = opts.safeStorage || null;
    this.log = opts.log || ((...a) => console.log('[store]', ...a));
    this.data = defaults();
    this._load();
  }

  _load() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') this.log('读取配置失败，使用默认值：', e.message);
    }
    const d = defaults();
    if (raw && typeof raw === 'object') {
      if (typeof raw.deviceId === 'string' && /^\d{9}$/.test(raw.deviceId)) d.deviceId = raw.deviceId;
      if (typeof raw.deviceKey === 'string' && /^[0-9a-f]{16,128}$/i.test(raw.deviceKey)) d.deviceKey = raw.deviceKey;
      if (typeof raw.deviceName === 'string' && raw.deviceName.trim()) d.deviceName = raw.deviceName.trim().slice(0, 64);
      if (typeof raw.allowRemote === 'boolean') d.allowRemote = raw.allowRemote;
      if (VERIFY_MODES.includes(raw.verifyMode)) d.verifyMode = raw.verifyMode;
      if (typeof raw.tempCode === 'string' && /^[A-Z2-9]{8}$/.test(raw.tempCode)) d.tempCode = raw.tempCode;
      if (typeof raw.fixedPassword === 'string') d.fixedPassword = raw.fixedPassword;
      if (typeof raw.refreshAfterSession === 'boolean') d.refreshAfterSession = raw.refreshAfterSession;
      if (typeof raw.requireConfirm === 'boolean') d.requireConfirm = raw.requireConfirm;
      // 早期测试版把当时的默认地址 ws://127.0.0.1:7788 写进了配置，升级后要换成新的默认服务器
      if (typeof raw.serverUrl === 'string' && /^wss?:\/\//i.test(raw.serverUrl) && !LEGACY_DEFAULT_SERVERS.includes(raw.serverUrl)) d.serverUrl = raw.serverUrl;
      if (typeof raw.launchAtLogin === 'boolean') d.launchAtLogin = raw.launchAtLogin;
      if (QUALITIES.includes(raw.defaultQuality)) d.defaultQuality = raw.defaultQuality;
      if (typeof raw.overlayShow === 'boolean') d.overlayShow = raw.overlayShow;
      d.overlayPos = sanitizeOverlayPos(raw.overlayPos);
      if (Array.isArray(raw.devices)) d.devices = raw.devices.map(sanitizeDevice).filter(Boolean).slice(0, MAX_DEVICES);
    }
    this.data = d;
    this.save();
  }

  save() {
    const text = JSON.stringify(this.data, null, 2);
    const tmp = this.file + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, text, { mode: 0o600 });
    } catch (e) {
      this.log('保存配置失败：', e.message);
      return;
    }
    // Windows 上目标文件被杀毒软件 / 搜索索引临时占用时 rename 会报 EPERM/EBUSY/EACCES：稍等重试几次
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, this.file);
        return;
      } catch (e) {
        const retryable = e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES';
        if (retryable && i < 5) {
          sleepSync(30 * (i + 1));
          continue;
        }
        this.log('替换配置文件失败，改为直接写入：', e.message);
        try {
          fs.writeFileSync(this.file, text, { mode: 0o600 });
        } catch (e2) {
          this.log('保存配置失败：', e2.message);
        }
        try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
        return;
      }
    }
  }

  get(key) {
    return this.data[key];
  }

  set(partial) {
    Object.assign(this.data, partial);
    this.save();
  }

  refreshTempCode() {
    this.data.tempCode = genTempCode();
    this.save();
    return this.data.tempCode;
  }

  // ---- 固定密码（safeStorage 加密） ----
  hasFixedPassword() {
    return !!this.data.fixedPassword;
  }

  setFixedPassword(pw) {
    if (!pw) {
      this.data.fixedPassword = '';
      this.save();
      return;
    }
    let stored;
    try {
      if (this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
        stored = 'enc:' + this.safeStorage.encryptString(pw).toString('base64');
      }
    } catch (e) {
      this.log('safeStorage 加密失败：', e.message);
    }
    if (!stored) {
      this.log('safeStorage 不可用，固定密码以明文保存');
      stored = 'plain:' + Buffer.from(pw, 'utf8').toString('base64');
    }
    this.data.fixedPassword = stored;
    this.save();
  }

  getFixedPassword() {
    const v = this.data.fixedPassword;
    if (!v) return '';
    try {
      if (v.startsWith('enc:')) {
        if (!this.safeStorage) return '';
        return this.safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
      }
      if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString('utf8');
    } catch (e) {
      this.log('固定密码解密失败：', e.message);
    }
    return '';
  }

  // ---- 历史设备 ----
  getDevices() {
    return this.data.devices.slice();
  }

  upsertDevice({ id, name, platform }) {
    const now = Date.now();
    const list = this.data.devices;
    let d = list.find((x) => x.id === id);
    if (!d) {
      d = { id, name: '', platform: '', remark: '', favorite: false, lastConnectedAt: now };
      list.unshift(d);
    }
    if (typeof name === 'string' && name) d.name = name.slice(0, 64);
    if (typeof platform === 'string' && platform) d.platform = platform.slice(0, 16);
    d.lastConnectedAt = now;
    // 刚连接的设备放最前（同一毫秒内多次连接时 sort 是稳定的，也能保证顺序）
    list.splice(list.indexOf(d), 1);
    list.unshift(d);
    list.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
    while (list.length > MAX_DEVICES) {
      let idx = -1;
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].favorite) { idx = i; break; }
      }
      list.splice(idx === -1 ? list.length - 1 : idx, 1);
    }
    this.save();
  }

  updateDevice(id, patch) {
    const d = this.data.devices.find((x) => x.id === id);
    if (!d) return false;
    Object.assign(d, patch);
    this.save();
    return true;
  }

  // ---- 控制端「记住密码」：对方的固定密码，safeStorage 加密后存在历史设备里（不可用就不存，绝不明文） ----

  /** 能不能保存密码：safeStorage 可用，且不是 Linux 上没有钥匙串时的 basic_text（等于明文） */
  canSavePasswords() {
    const ss = this.safeStorage;
    try {
      if (!ss || !ss.isEncryptionAvailable()) return false;
      if (typeof ss.getSelectedStorageBackend === 'function' && ss.getSelectedStorageBackend() === 'basic_text') return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  /** 保存某台设备的密码；设备不在历史里或加密不可用返回 false（不保存） */
  setDevicePassword(id, pw) {
    const d = this.data.devices.find((x) => x.id === id);
    if (!d || typeof pw !== 'string' || !pw || pw.length > 64 || !this.canSavePasswords()) return false;
    try {
      d.savedPw = 'enc:' + this.safeStorage.encryptString(pw).toString('base64');
    } catch (e) {
      this.log('保存设备密码：加密失败', e.message);
      return false;
    }
    this.save();
    return true;
  }

  /** 解密保存的密码；没有、或解密失败（换了系统账户 / 钥匙串）返回 ''（解密失败顺带清掉） */
  getDevicePassword(id) {
    const d = this.data.devices.find((x) => x.id === id);
    if (!d || !d.savedPw || !this.safeStorage) return '';
    try {
      const pw = this.safeStorage.decryptString(Buffer.from(d.savedPw.slice(4), 'base64'));
      if (typeof pw === 'string' && pw) return pw;
    } catch (e) {
      this.log('保存的设备密码解密失败，已清除', e.message);
    }
    delete d.savedPw;
    this.save();
    return '';
  }

  hasDevicePassword(id) {
    const d = this.data.devices.find((x) => x.id === id);
    return !!(d && d.savedPw);
  }

  clearDevicePassword(id) {
    const d = this.data.devices.find((x) => x.id === id);
    if (!d || !d.savedPw) return false;
    delete d.savedPw;
    this.save();
    return true;
  }

  removeDevice(id) {
    const before = this.data.devices.length;
    this.data.devices = this.data.devices.filter((x) => x.id !== id);
    if (this.data.devices.length !== before) this.save();
  }
}

function sanitizeDevice(d) {
  if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !/^\d{9}$/.test(d.id)) return null;
  return {
    id: d.id,
    name: typeof d.name === 'string' ? d.name.slice(0, 64) : '',
    platform: typeof d.platform === 'string' ? d.platform.slice(0, 16) : '',
    remark: typeof d.remark === 'string' ? d.remark.slice(0, 64) : '',
    favorite: d.favorite === true,
    lastConnectedAt: Number.isFinite(d.lastConnectedAt) ? d.lastConnectedAt : 0,
    // 只认 safeStorage 加密过的（enc:base64）；其它形式一律丢弃
    ...(typeof d.savedPw === 'string' && /^enc:[A-Za-z0-9+/]{4,4096}={0,2}$/.test(d.savedPw) ? { savedPw: d.savedPw } : {}),
  };
}

module.exports = { Store, genTempCode, CODE_CHARS, DEFAULT_SERVER, QUALITIES, VERIFY_MODES };
