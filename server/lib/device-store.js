'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/**
 * 设备存档：{ version: 1, devices: { [id]: { keyHash, name, platform, version, createdAt, lastSeenAt } } }
 * 只保存 deviceKey 的 sha256，不保存明文 key。
 * 写盘为原子写（写 tmp 再 rename），多次修改合并为一次写入。
 */
class DeviceStore {
  constructor(file, log = console) {
    this.file = file;
    this.log = log;
    this.devices = new Map();
    this._dirty = false;
    this._writing = null;
    this._timer = null;
    this._load();
  }

  _load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log.warn('[store] 读取设备存档失败：' + err.message);
      return;
    }
    try {
      const data = JSON.parse(text);
      const devices = data && typeof data.devices === 'object' && data.devices ? data.devices : {};
      for (const [id, d] of Object.entries(devices)) {
        if (/^[1-9]\d{8}$/.test(id) && d && typeof d.keyHash === 'string') this.devices.set(id, d);
      }
    } catch (err) {
      const bad = this.file + '.corrupt-' + Date.now();
      this.log.warn('[store] 设备存档损坏，已改名为 ' + bad + '：' + err.message);
      try { fs.renameSync(this.file, bad); } catch { /* 忽略 */ }
    }
  }

  get size() {
    return this.devices.size;
  }

  has(id) {
    return this.devices.has(id);
  }

  get(id) {
    return this.devices.get(id) || null;
  }

  /** 校验 deviceKey 是否与存档一致 */
  verify(id, key) {
    const d = this.devices.get(id);
    if (!d || typeof key !== 'string' || !key) return false;
    const a = Buffer.from(sha256hex(key), 'hex');
    const b = Buffer.from(d.keyHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** 分配新 ID（9 位数字，首位非 0，不重复）和 deviceKey，返回 { deviceId, deviceKey } */
  create(info) {
    let id;
    do {
      id = String(crypto.randomInt(100000000, 1000000000));
    } while (this.devices.has(id));
    const key = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    this.devices.set(id, {
      keyHash: sha256hex(key),
      name: info.name,
      platform: info.platform,
      version: info.version,
      createdAt: now,
      lastSeenAt: now,
    });
    this.save();
    return { deviceId: id, deviceKey: key };
  }

  /** 更新设备信息（名称/平台/版本/最后上线时间） */
  update(id, patch) {
    const d = this.devices.get(id);
    if (!d) return;
    Object.assign(d, patch);
    this.save();
  }

  /**
   * 删除超过 maxAgeMs 没上线的设备（isOnline(id) 为 true 的跳过），返回删除数量
   */
  prune(maxAgeMs, isOnline) {
    const cutoff = Date.now() - maxAgeMs;
    let n = 0;
    for (const [id, d] of this.devices) {
      const seen = Number(d.lastSeenAt || d.createdAt || 0);
      if (seen < cutoff && !(isOnline && isOnline(id))) {
        this.devices.delete(id);
        n++;
      }
    }
    if (n) this.save();
    return n;
  }

  /** 计划一次写盘（合并短时间内的多次修改） */
  save() {
    this._dirty = true;
    if (this._timer || this._writing) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._flushLoop();
    }, 50);
    if (this._timer.unref) this._timer.unref();
  }

  async _flushLoop() {
    if (this._writing) return this._writing;
    this._writing = (async () => {
      while (this._dirty) {
        this._dirty = false;
        try {
          await this._writeAtomic();
        } catch (err) {
          this.log.error('[store] 写设备存档失败：' + err.message);
        }
      }
    })();
    try {
      await this._writing;
    } finally {
      this._writing = null;
    }
  }

  async _writeAtomic() {
    const obj = { version: 1, devices: Object.fromEntries(this.devices) };
    const dir = path.dirname(this.file);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = this.file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(obj), { mode: 0o600 });
    try {
      await fs.promises.rename(tmp, this.file);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
  }

  /** 立即把未写入的修改写盘（关闭服务器时调用） */
  async flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._writing) await this._writing;
    if (this._dirty) await this._flushLoop();
  }
}

module.exports = { DeviceStore, sha256hex };
