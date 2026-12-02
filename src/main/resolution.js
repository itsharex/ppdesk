'use strict';
// 被控端屏幕分辨率：列出支持的分辨率、按控制端要求修改、会话结束自动恢复原分辨率。
// 本文件只有纯逻辑（列表过滤/去重、挑选具体模式、恢复文件、操作排队），不依赖 electron，方便单元测试；
// 各平台真正读写分辨率的实现在 resolution-providers.js。
//
// 原分辨率在第一次修改前写进 <userData>/resolution-restore.json，恢复成功后删掉；
// 程序崩溃或被强制结束后，下次启动发现残留就先恢复。
const fs = require('fs');
const path = require('path');

const MIN_WIDTH = 1024;       // 只列宽度 ≥1024 的常用档（当前值例外）
const HZ_TOLERANCE = 1.5;     // 刷新率与当前相差这么多以内算「相近」（59.94 与 60）
const RESTORE_FILE = 'resolution-restore.json';

function isMode(m) {
  return !!m && Number.isFinite(m.w) && Number.isFinite(m.h) && m.w > 0 && m.h > 0;
}

function hzClose(a, b) {
  // 刷新率未知（0）时不按刷新率过滤（mac 内建屏、部分虚拟显示器报 0）
  if (!(a > 0) || !(b > 0)) return true;
  return Math.abs(a - b) <= HZ_TOLERANCE;
}

/** 是不是 HiDPI（mac：像素宽 > 逻辑宽） */
function hidpi(m) {
  return !!(m && m.pw && m.pw > m.w);
}

/**
 * 一个原始模式能不能出现在菜单里 / 被控制端选中：当前宽×高总可以；
 * 其它的要求宽 ≥1024、刷新率与当前相近、色深与当前相同。
 * filterModes（列表）和 set（修改）共用，保证控制端只能改到列表里的档。
 */
function eligible(m, cur) {
  if (!isMode(m)) return false;
  if (cur && m.w === cur.w && m.h === cur.h) return true;
  if (m.w < MIN_WIDTH) return false;
  if (cur && !hzClose(m.hz, cur.hz)) return false;
  if (cur && cur.bpp && m.bpp && m.bpp !== cur.bpp) return false;
  return true;
}

/**
 * 原始模式列表 → 菜单里显示的分辨率档：按宽×高去重、按面积降序；
 * 只留与当前刷新率相近、色深相同、宽 ≥1024 的档（当前值总是保留）。
 * raw: [{w, h, hz?, bpp?, pw?, ph?, native?}]（native：系统推荐/原始分辨率）
 * @returns {Array<{w, h, current: boolean, native: boolean}>}
 */
function filterModes(raw, current) {
  const map = new Map();
  const cur = isMode(current) ? current : null;
  let anyNative = false;
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!isMode(m)) continue;
    if (m.native) anyNative = true;
    const isCur = !!cur && m.w === cur.w && m.h === cur.h;
    if (!eligible(m, cur)) continue;
    const key = m.w + 'x' + m.h;
    const e = map.get(key) || { w: m.w, h: m.h, current: false, native: false };
    if (isCur) e.current = true;
    if (m.native) e.native = true;
    map.set(key, e);
  }
  if (cur && !map.has(cur.w + 'x' + cur.h)) map.set(cur.w + 'x' + cur.h, { w: cur.w, h: cur.h, current: true, native: !!cur.native });
  const list = Array.from(map.values()).sort((a, b) => b.w * b.h - a.w * a.h || b.w - a.w);
  // 系统没标「推荐」时（Windows），把面积最大的一档当作推荐（一般就是屏幕原始分辨率）
  if (!anyNative && list.length && !list.some((x) => x.native)) list[0].native = true;
  return list;
}

/**
 * 按宽×高从原始模式里挑一个具体模式去设置：
 * 优先与当前同样是/不是 HiDPI（mac），其次刷新率最接近当前，再其次刷新率更高、色深与当前相同。
 */
function pickVariant(raw, w, h, current) {
  const cands = (Array.isArray(raw) ? raw : []).filter((m) => isMode(m) && m.w === w && m.h === h);
  if (!cands.length) return null;
  const cur = isMode(current) ? current : {};
  const score = (m) => [
    hidpi(m) === hidpi(cur) ? 0 : 1,
    cur.bpp && m.bpp && m.bpp !== cur.bpp ? 1 : 0,
    cur.hz > 0 && m.hz > 0 ? Math.abs(m.hz - cur.hz) : 0,
    -(m.hz || 0),
  ];
  cands.sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i] - sb[i];
    return 0;
  });
  return cands[0];
}

function sameMode(a, b) {
  if (!isMode(a) || !isMode(b)) return false;
  if (a.w !== b.w || a.h !== b.h) return false;
  if (a.pw && b.pw && a.pw !== b.pw) return false;
  if (a.hz > 0 && b.hz > 0 && Math.abs(a.hz - b.hz) > 0.5) return false;
  return true;
}

// ---------------------------------------------------------------- Windows：PowerShell 输出解析 / 设备对应

/**
 * 解析 resolution.ps1 的输出（每行一条，| 分隔）：
 *   DEV|\\.\DISPLAY1|主显示器(1/0)|x|y|宽|高|刷新率|色深|方向
 *   MODE|\\.\DISPLAY1|宽|高|刷新率|色深
 *   RESULT|代码        （ChangeDisplaySettingsEx 的返回值，0 = 成功）
 *   ERR|说明
 * @returns {{devices: Array<{name, primary, x, y, current, modes}>, result: number|null, error: string}}
 */
function parseWinOutput(text) {
  const devices = new Map();
  let result = null;
  const errs = [];
  const int = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 0;
  };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/^﻿/, '').trim();
    if (!line) continue;
    const p = line.split('|');
    if (p[0] === 'DEV' && p.length >= 9) {
      devices.set(p[1], {
        name: p[1],
        primary: p[2] === '1',
        x: int(p[3]),
        y: int(p[4]),
        current: { w: int(p[5]), h: int(p[6]), hz: int(p[7]), bpp: int(p[8]) },
        orientation: int(p[9]),
        modes: [],
      });
    } else if (p[0] === 'MODE' && p.length >= 6) {
      const d = devices.get(p[1]);
      if (d) d.modes.push({ w: int(p[2]), h: int(p[3]), hz: int(p[4]), bpp: int(p[5]) });
    } else if (p[0] === 'RESULT' && p.length >= 2) {
      result = int(p[1]);
    } else if (p[0] === 'ERR') {
      errs.push(p.slice(1).join('|'));
    }
  }
  return { devices: Array.from(devices.values()), result, error: errs.join('; ') };
}

/**
 * Electron 显示器 → Windows 设备名（\\.\DISPLAY1）。
 * target 是该显示器的物理像素矩形 {x, y, w, h, primary}（screen.dipToScreenRect 换算），
 * 按左上角位置对应（多屏时位置唯一）；对不上时主显示器对主显示器、只有一个设备时就是它。
 */
function matchDevice(target, devices) {
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length || !target) return null;
  const near = (a, b) => Math.abs(a - b) <= 2;
  let hit = list.find((d) => near(d.x, target.x) && near(d.y, target.y) && near(d.current.w, target.w) && near(d.current.h, target.h));
  if (!hit) hit = list.find((d) => near(d.x, target.x) && near(d.y, target.y));
  if (!hit && target.primary) hit = list.find((d) => d.primary);
  if (!hit && list.length === 1) hit = list[0];
  return hit || null;
}

/** ChangeDisplaySettingsEx 返回码 → 说明 */
function winResultText(code) {
  return {
    1: '需要重启电脑才能生效',
    '-1': '显卡驱动拒绝了这个分辨率',
    '-2': '显示器不支持这个分辨率',
    '-3': '无法写入设置',
    '-4': '参数错误',
    '-5': '参数错误',
    '-6': '系统处于双屏 DualView 模式，无法修改',
  }[String(code)] || '代码 ' + code;
}

// ---------------------------------------------------------------- 恢复文件

/**
 * <userData>/resolution-restore.json：{ entries: { [设备]: { device, displayId, platform, mode, savedAt } } }
 * 修改前写入原分辨率，恢复成功后删除该项；没有项时删除整个文件。写文件用 tmp + rename。
 */
function createRestoreStore(file, fsi) {
  const f = fsi || fs;
  function read() {
    try {
      const o = JSON.parse(f.readFileSync(file, 'utf8'));
      return o && o.entries && typeof o.entries === 'object' && !Array.isArray(o.entries) ? o.entries : {};
    } catch (_) {
      return {};
    }
  }
  function write(entries) {
    if (!Object.keys(entries).length) {
      try { f.unlinkSync(file); } catch (_) { /* 本来就没有 */ }
      return;
    }
    const tmp = file + '.tmp';
    f.mkdirSync(path.dirname(file), { recursive: true });
    f.writeFileSync(tmp, JSON.stringify({ entries }, null, 2));
    f.renameSync(tmp, file);
  }
  return {
    file,
    all: () => read(),
    get: (device) => read()[device] || null,
    put(device, entry) {
      const e = read();
      e[device] = entry;
      write(e);
    },
    remove(device) {
      const e = read();
      if (!(device in e)) return;
      delete e[device];
      write(e);
    },
    count: () => Object.keys(read()).length,
  };
}

// ---------------------------------------------------------------- 管理器

/**
 * provider（见 resolution-providers.js）：
 *   platform: 'win' | 'mac' | 'mock'
 *   support(): Promise<{ok, reason?}>                 reason: 'rdp' | 'unsupported'
 *   resolveDevice(displayId): Promise<string|null>    Electron 显示器 id → 设备（Windows 设备名 / mac CGDirectDisplayID）
 *   query(device): Promise<{current, modes}>          原始模式
 *   apply(device, mode, {restore}): Promise<{ok, code?, msg?}>
 * owner 为被控会话的 connId：同一显示器被多个会话改过时，最后一个会话结束才恢复。
 */
function createResolutionManager(opts) {
  const provider = opts.provider;
  const store = opts.store;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onChanged = typeof opts.onChanged === 'function' ? opts.onChanged : () => {};
  const owners = new Map(); // device -> Set(owner)
  const listing = new Map(); // displayId -> { started, promise }：同一显示器最多一个在跑 + 一个在排队的 list
  let chain = Promise.resolve();
  let busy = 0;

  /** 所有读写排队执行（PowerShell / osascript 不并发，也保证「改」和「恢复」不交错） */
  function run(fn) {
    busy++;
    const p = chain.then(fn).finally(() => { busy--; });
    chain = p.catch(() => {});
    return p;
  }

  async function check() {
    const s = await provider.support();
    return s && s.ok ? null : { supported: false, reason: (s && s.reason) || 'unsupported' };
  }

  function addOwner(device, owner) {
    if (!owners.has(device)) owners.set(device, new Set());
    owners.get(device).add(owner);
  }

  async function restoreDevice(device, why) {
    const entry = store.get(device);
    owners.delete(device);
    if (!entry) return { ok: true };
    if (!isMode(entry.mode)) {
      // 记录损坏（被改坏 / 写了一半）：没法恢复，删掉，免得每次启动、退出都卡在这一项上
      store.remove(device);
      log('[分辨率] 恢复记录无效，已删除', device, why);
      return { ok: false, reason: 'failed', msg: '恢复记录无效' };
    }
    let q = null;
    try { q = await provider.query(device); } catch (e) { log('[分辨率] 读取当前分辨率失败', device, e.message); }
    if (q && sameMode(q.current, entry.mode)) {
      store.remove(device);
      log('[分辨率] 已是原分辨率，无需恢复', device, entry.mode.w + '×' + entry.mode.h, why);
      return { ok: true };
    }
    // 显示器已拔掉 / 重启后找不到（provider 返回 gone）：修改只在本次登录有效，已无需恢复
    const r = await provider.apply(device, entry.mode, { restore: true }).catch((e) => ({ ok: false, msg: e.message }));
    if (r.ok || r.gone) {
      store.remove(device);
      log('[分辨率] 已恢复原分辨率', device, entry.mode.w + '×' + entry.mode.h, why);
      onChanged();
      return { ok: true };
    }
    log('[分辨率] 恢复原分辨率失败（下次启动再试）', device, r.code != null ? r.code : '', r.msg || '', why);
    return { ok: false, reason: 'failed', msg: r.msg || '' };
  }

  async function listOnce(displayId) {
    const no = await check();
    if (no) return no;
    const device = await provider.resolveDevice(displayId);
    if (!device) return { supported: false, reason: 'no-device' };
    const q = await provider.query(device);
    if (!q || !isMode(q.current)) return { supported: false, reason: 'no-device' };
    const saved = store.get(device);
    return {
      supported: true,
      modes: filterModes(q.modes, q.current),
      current: { w: q.current.w, h: q.current.h },
      original: saved && isMode(saved.mode) && !sameMode(saved.mode, q.current) ? { w: saved.mode.w, h: saved.mode.h } : null,
    };
  }

  return {
    /** 列出某显示器支持的分辨率：{supported, reason?, modes, current:{w,h}, original:{w,h}|null} */
    list(displayId) {
      // 控制端可以反复发 res-get：还在排队没开始的同一显示器 list 直接复用，
      // 避免 PowerShell 调用无限排队、把会话结束时的恢复拖到很久以后
      const key = String(displayId);
      const queued = listing.get(key);
      if (queued && !queued.started) return queued.promise;
      const entry = { started: false, promise: null };
      listing.set(key, entry);
      entry.promise = run(() => {
        entry.started = true;
        return listOnce(displayId);
      }).finally(() => {
        if (listing.get(key) === entry) listing.delete(key);
      });
      return entry.promise;
    },

    /** 把某显示器改成 w×h（必须是 list 列出的档）：{ok, w, h, reason?, msg?} */
    set(owner, displayId, w, h) {
      return run(async () => {
        const no = await check();
        if (no) return { ok: false, w, h, reason: no.reason };
        const device = await provider.resolveDevice(displayId);
        if (!device) return { ok: false, w, h, reason: 'no-device' };
        const q = await provider.query(device);
        if (!q || !isMode(q.current)) return { ok: false, w, h, reason: 'no-device' };
        // 只在菜单列出的档（与 filterModes 同样的条件）里挑，控制端不能借此设成 800×600、低色深、异常刷新率等
        const raw = (Array.isArray(q.modes) ? q.modes : []).filter((m) => eligible(m, q.current));
        const target = pickVariant(raw, w, h, q.current);
        if (!target) return { ok: false, w, h, reason: 'bad-mode' };
        if (sameMode(target, q.current)) {
          if (store.get(device)) addOwner(device, owner);
          return { ok: true, w, h, same: true };
        }
        const fresh = !store.get(device);
        if (fresh) {
          // 先把原分辨率落盘，再改（改到一半崩溃，下次启动也能恢复）
          store.put(device, { device, displayId: String(displayId), platform: provider.platform, mode: q.current, savedAt: Date.now() });
        }
        const r = await provider.apply(device, target, {}).catch((e) => ({ ok: false, msg: e.message }));
        if (!r.ok) {
          if (fresh) {
            // 失败也可能已经改了（PowerShell 超时被杀时系统可能刚切换完）：再读一次，确认还是原分辨率才删恢复记录，
            // 读不到或已变化就保留记录并记到本会话名下，会话结束时照常恢复（恢复前会先比对，没变就只删记录）
            let now = null;
            try { now = await provider.query(device); } catch (_) { /* 读不到当作不确定 */ }
            if (now && sameMode(now.current, q.current)) {
              store.remove(device);
            } else {
              addOwner(device, owner);
              onChanged();
            }
          }
          log('[分辨率] 修改失败', device, w + '×' + h, r.code != null ? r.code : '', r.msg || '');
          return { ok: false, w, h, reason: 'failed', code: r.code, msg: r.msg || '' };
        }
        addOwner(device, owner);
        log('[分辨率] 已修改', device, q.current.w + '×' + q.current.h, '→', w + '×' + h, '会话', owner);
        onChanged();
        return { ok: true, w, h };
      });
    },

    /** 立即恢复某显示器的原分辨率（控制端点「恢复原分辨率」） */
    reset(displayId) {
      return run(async () => {
        const device = await provider.resolveDevice(displayId);
        if (!device || !store.get(device)) return { ok: true, same: true };
        return restoreDevice(device, '控制端要求恢复');
      });
    },

    /** 会话结束：它改过的显示器里，已没有其它会话在用的，恢复原分辨率 */
    release(owner, why) {
      const devs = [];
      for (const [device, set] of owners) {
        if (set.delete(owner) && !set.size) devs.push(device);
      }
      if (!devs.length) return Promise.resolve();
      return run(async () => {
        for (const d of devs) {
          if (owners.has(d) && owners.get(d).size) continue; // 排队期间又有会话改了它
          await restoreDevice(d, why || '会话结束');
        }
      });
    },

    /** 恢复所有改过的分辨率（退出程序时、启动时处理上次残留） */
    restoreAll(why) {
      return run(async () => {
        for (const device of Object.keys(store.all())) await restoreDevice(device, why || '恢复全部');
      });
    },

    /** 还有没恢复的修改或正在进行的操作 */
    pending() {
      return busy > 0 || store.count() > 0;
    },
  };
}

module.exports = {
  MIN_WIDTH,
  RESTORE_FILE,
  filterModes,
  pickVariant,
  sameMode,
  parseWinOutput,
  matchDevice,
  winResultText,
  createRestoreStore,
  createResolutionManager,
};
