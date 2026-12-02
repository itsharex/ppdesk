'use strict';
// 输入注入：nut-js（懒加载，失败不崩溃）；EASYDESK_FAKE_INPUT=1 时写 <userData>/input-log.jsonl。
const fs = require('fs');
const path = require('path');
const { app, screen, systemPreferences } = require('electron');
const keymap = require('./keymap');
const displays = require('./displays');

const FAKE_INPUT = require('./devflags').FAKE_INPUT;
const HOST_PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';

let nut = null;
let nutError = null;
let nutTried = false;

function loadNut() {
  if (nutTried) return nut;
  nutTried = true;
  try {
    // eslint-disable-next-line global-require
    const m = require('@nut-tree-fork/nut-js');
    m.mouse.config.autoDelayMs = 0;
    m.keyboard.config.autoDelayMs = 0;
    nut = m;
  } catch (e) {
    nutError = e;
    console.error('[input] nut-js 加载失败：', e && e.message);
  }
  return nut;
}

let logStream = null;
function fakeLog(entry) {
  try {
    if (!logStream) {
      const file = path.join(app.getPath('userData'), 'input-log.jsonl');
      logStream = fs.createWriteStream(file, { flags: 'a' });
      logStream.on('error', (e) => console.error('[input] 写 input-log 失败：', e.message));
    }
    logStream.write(JSON.stringify(Object.assign({ ts: Date.now() }, entry)) + '\n');
  } catch (e) {
    console.error('[input] 写 input-log 失败：', e.message);
  }
}

// mac 双击：nut-js 的 pressButton/releaseButton（libnut mouseToggle）生成的事件 clickState 恒为 1，
// 系统认不出双击。libnut 的 mouseClick(button, true) 会发一对 clickState=2 的按下/抬起。
let libnutMac = null;
let libnutMacTried = false;
function loadLibnutMac() {
  if (libnutMacTried) return libnutMac;
  libnutMacTried = true;
  try {
    // eslint-disable-next-line global-require
    const l = require('@nut-tree-fork/libnut-darwin');
    if (typeof l.mouseClick === 'function') libnutMac = l;
  } catch (e) {
    console.error('[input] libnut-darwin 加载失败：', e && e.message);
  }
  return libnutMac;
}
const BUTTON_NAMES = ['left', 'middle', 'right'];

// ---- 每会话状态：按下的键、按下的鼠标键、已提示过的错误 ----
const sessions = new Map(); // connId -> { keys: Map<code, keyValue>, buttons: Set<number>, warned: Set<string> }
function sess(connId) {
  let s = sessions.get(connId);
  if (!s) {
    s = { keys: new Map(), buttons: new Set(), warned: new Set(), dblDone: new Set() };
    sessions.set(connId, s);
  }
  return s;
}

// ---- 串行队列（保证事件顺序；连续 mm 合并） ----
const queue = [];
let running = false;

function enqueue(job) {
  if (job.coalesce) {
    const last = queue[queue.length - 1];
    if (last && last.coalesce && last.connId === job.connId) {
      queue[queue.length - 1] = job;
      return;
    }
  }
  queue.push(job);
  if (!running) runQueue();
}

async function runQueue() {
  running = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      await job.fn();
    } catch (e) {
      console.error('[input] 注入失败：', e && e.message);
      if (job.onError) job.onError(e);
    }
  }
  running = false;
}

function mapPoint(displayId, x, y) {
  const d = displays.findDisplay(displayId);
  const b = d.bounds;
  const cx = Math.min(Math.max(x, 0), 1);
  const cy = Math.min(Math.max(y, 0), 1);
  // 留 1px 余量，避免落到相邻显示器
  let px = b.x + Math.min(cx * b.width, b.width - 1);
  let py = b.y + Math.min(cy * b.height, b.height - 1);
  if (!d.fake && process.platform === 'win32' && typeof screen.dipToScreenPoint === 'function') {
    const p = screen.dipToScreenPoint({ x: px, y: py });
    px = p.x;
    py = p.y;
  }
  return { x: Math.round(px), y: Math.round(py) };
}

function scrollAmount(delta) {
  const a = Math.abs(delta);
  if (a === 0) return 0;
  if (process.platform === 'darwin') return Math.max(1, Math.round(a)); // 像素
  if (process.platform === 'win32') return Math.max(1, Math.round(a * 1.2)); // WHEEL_DELTA(120) ≈ 100px
  return Math.max(1, Math.round(a / 100)); // X11：按格
}

function resolveKey(code, fromPlatform) {
  const translated = keymap.translateModifier(code, fromPlatform, HOST_PLATFORM);
  const n = FAKE_INPUT ? null : loadNut();
  const r = keymap.resolve(translated, n ? n.Key : null);
  return r ? { code: translated, name: r.name, value: r.value } : null;
}

/**
 * 处理一个输入事件。
 * @param {object} evt  ctrl 通道消息：{t, ...}，已在 main 里做过参数校验
 * @param {object} ctx  { connId, displayId, fromPlatform, toast(msg) }
 */
function handle(evt, ctx) {
  const connId = ctx.connId;
  const s = sess(connId);
  const warnOnce = (key, msg) => {
    if (s.warned.has(key)) return;
    s.warned.add(key);
    if (ctx.toast) ctx.toast(msg);
  };

  // Ctrl+Alt+Del 在 Windows 上无法注入
  if (evt.t === 'combo') {
    const set = new Set(evt.keys.map((k) => k.replace(/(Left|Right)$/, '')));
    if (HOST_PLATFORM === 'win' && set.has('Control') && set.has('Alt') && set.has('Delete')) {
      if (ctx.toast) ctx.toast('Windows 不允许程序模拟 Ctrl+Alt+Del，已忽略');
      if (FAKE_INPUT) fakeLog({ connId, t: 'combo', keys: evt.keys, ignored: true });
      return;
    }
  }

  if (FAKE_INPUT) {
    handleFake(evt, ctx, s);
    return;
  }

  const n = loadNut();
  if (!n) {
    warnOnce('nut', '被控端无法注入键盘鼠标：' + (nutError ? nutError.message : '缺少输入组件'));
    return;
  }
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
    warnOnce('ax', '被控端未授予「辅助功能」权限，无法控制鼠标键盘');
  }
  const onError = (e) => warnOnce('err', '被控端输入注入失败：' + (e && e.message ? e.message : e));

  switch (evt.t) {
    case 'mm': {
      const p = mapPoint(ctx.displayId, evt.x, evt.y);
      enqueue({ connId, coalesce: true, onError, fn: () => n.mouse.setPosition(new n.Point(p.x, p.y)) });
      return;
    }
    case 'md':
    case 'mu': {
      const btn = [n.Button.LEFT, n.Button.MIDDLE, n.Button.RIGHT][evt.b];
      if (process.platform === 'darwin' && evt.t === 'md' && evt.n >= 2 && loadLibnutMac()) {
        // 第二次按下：直接发一次 clickState=2 的完整点击，随后的抬起跳过
        s.dblDone.add(evt.b);
        enqueue({ connId, onError, fn: () => libnutMac.mouseClick(BUTTON_NAMES[evt.b], true) });
        return;
      }
      if (evt.t === 'mu' && s.dblDone.has(evt.b)) {
        s.dblDone.delete(evt.b);
        return;
      }
      if (evt.t === 'md') {
        s.buttons.add(evt.b);
        enqueue({ connId, onError, fn: () => n.mouse.pressButton(btn) });
      } else {
        s.buttons.delete(evt.b);
        enqueue({ connId, onError, fn: () => n.mouse.releaseButton(btn) });
      }
      return;
    }
    case 'wh': {
      const ay = scrollAmount(evt.dy);
      const ax = scrollAmount(evt.dx);
      enqueue({
        connId,
        onError,
        fn: async () => {
          if (ay) await (evt.dy > 0 ? n.mouse.scrollDown(ay) : n.mouse.scrollUp(ay));
          if (ax) await (evt.dx > 0 ? n.mouse.scrollRight(ax) : n.mouse.scrollLeft(ax));
        },
      });
      return;
    }
    case 'kd':
    case 'ku': {
      const k = resolveKey(evt.code, ctx.fromPlatform);
      if (!k) return;
      if (evt.t === 'kd') {
        s.keys.set(k.code, k.value);
        enqueue({ connId, onError, fn: () => n.keyboard.pressKey(k.value) });
      } else {
        s.keys.delete(k.code);
        enqueue({ connId, onError, fn: () => n.keyboard.releaseKey(k.value) });
      }
      return;
    }
    case 'combo': {
      const ks = evt.keys.map((c) => resolveKey(c, ctx.fromPlatform)).filter(Boolean).map((k) => k.value);
      if (!ks.length) return;
      enqueue({
        connId,
        onError,
        fn: async () => {
          for (const k of ks) await n.keyboard.pressKey(k);
          for (const k of ks.slice().reverse()) await n.keyboard.releaseKey(k);
        },
      });
      return;
    }
    case 'release-all':
      releaseAll(connId);
      return;
    default:
  }
}

function handleFake(evt, ctx, s) {
  const base = { connId: ctx.connId, t: evt.t };
  switch (evt.t) {
    case 'mm': {
      const p = mapPoint(ctx.displayId, evt.x, evt.y);
      fakeLog(Object.assign(base, { x: evt.x, y: evt.y, displayId: ctx.displayId, px: p.x, py: p.y }));
      return;
    }
    case 'md':
    case 'mu':
      if (evt.t === 'md') s.buttons.add(evt.b);
      else s.buttons.delete(evt.b);
      fakeLog(Object.assign(base, { b: evt.b }, evt.n ? { n: evt.n } : {}));
      return;
    case 'wh':
      fakeLog(Object.assign(base, { dx: evt.dx, dy: evt.dy }));
      return;
    case 'kd':
    case 'ku': {
      const k = resolveKey(evt.code, ctx.fromPlatform);
      if (k) {
        if (evt.t === 'kd') s.keys.set(k.code, k.name);
        else s.keys.delete(k.code);
      }
      fakeLog(Object.assign(base, { code: evt.code, key: evt.key, mapped: k ? k.name : null }));
      return;
    }
    case 'combo': {
      const mapped = evt.keys.map((c) => {
        const k = resolveKey(c, ctx.fromPlatform);
        return k ? k.name : null;
      });
      fakeLog(Object.assign(base, { keys: evt.keys, mapped }));
      return;
    }
    case 'release-all':
      releaseAll(ctx.connId);
      return;
    default:
  }
}

/** 抬起该会话所有按下的键和鼠标键 */
function releaseAll(connId) {
  const s = sessions.get(connId);
  if (!s) return;
  const keys = Array.from(s.keys.values());
  const buttons = Array.from(s.buttons);
  s.keys.clear();
  s.buttons.clear();
  s.dblDone.clear();
  if (FAKE_INPUT) {
    fakeLog({ connId, t: 'release-all', keys: keys.map(String), buttons });
    return;
  }
  if (!keys.length && !buttons.length) return;
  const n = loadNut();
  if (!n) return;
  enqueue({
    connId,
    fn: async () => {
      for (const k of keys.reverse()) {
        try { await n.keyboard.releaseKey(k); } catch (_) { /* ignore */ }
      }
      for (const b of buttons) {
        try { await n.mouse.releaseButton([n.Button.LEFT, n.Button.MIDDLE, n.Button.RIGHT][b]); } catch (_) { /* ignore */ }
      }
    },
  });
}

/** 会话结束：释放并清理状态 */
function endSession(connId) {
  releaseAll(connId);
  sessions.delete(connId);
}

module.exports = { handle, releaseAll, endSession, mapPoint, HOST_PLATFORM };
