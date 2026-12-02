'use strict';
// 输入注入核心：不依赖 electron 模块，主进程（input.js）和输入注入子进程（input-worker.js，Electron utilityProcess）共用同一份逻辑。
// nut-js 懒加载，失败不崩溃；fake 模式（PPDESK_FAKE_INPUT=1）下不注入，改为写 <userData>/input-log.jsonl。
const fs = require('fs');
const path = require('path');
const keymap = require('./keymap');

const HOST_PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
const BUTTON_NAMES = ['left', 'middle', 'right'];

const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * 校验并规整 host 页面发来的输入事件（ctrl 通道消息转来的 {t, ...}）。不合法返回 null。
 * 主进程 IPC 通路和注入子进程的 MessagePort 通路都在注入前调用它。
 */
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

/** 组合键按对方（被控端）系统编写时 viewer 以 fromPlatform 标明，优先采用以免再做 Meta/Control 互换 */
function pickFromPlatform(evt, peerPlatform) {
  return evt.t === 'combo' ? evt.fromPlatform || peerPlatform : peerPlatform || evt.fromPlatform;
}

/**
 * 0..1 坐标 → 注入用的屏幕坐标。
 * d：{bounds, fake}（bounds 为 DIP）；toScreen(p, d)：Windows 上把 DIP 点换成物理像素（主进程用 screen.dipToScreenPoint）。
 */
function mapPointIn(d, x, y, toScreen) {
  const b = d.bounds;
  const cx = Math.min(Math.max(x, 0), 1);
  const cy = Math.min(Math.max(y, 0), 1);
  // 留 1px 余量，避免落到相邻显示器
  let px = b.x + Math.min(cx * b.width, b.width - 1);
  let py = b.y + Math.min(cy * b.height, b.height - 1);
  if (!d.fake && process.platform === 'win32' && toScreen) {
    const p = toScreen({ x: px, y: py }, d);
    px = p.x;
    py = p.y;
  }
  return { x: Math.round(px), y: Math.round(py) };
}

/**
 * 注入子进程里没有 electron screen：按主进程算好的显示器物理像素矩形 d.phys（dipToScreenRect）线性换算 DIP → 物理像素。
 * 在显示器内部与 screen.dipToScreenPoint 等价。没有 phys 时原样返回。
 */
function dipToPhys(p, d) {
  const b = d.bounds;
  const r = d.phys;
  if (!r || !b || !b.width || !b.height) return p;
  return { x: r.x + ((p.x - b.x) * r.width) / b.width, y: r.y + ((p.y - b.y) * r.height) / b.height };
}

/** 注入坐标系里的光标位置 p → 在显示器 d 上的 0..1 坐标；不在该显示器上返回 null。rect 用 d.phys（Windows）或 d.bounds */
function cursorOnRect(p, rect) {
  if (!p || !rect || !rect.width || !rect.height) return null;
  const x = (p.x - rect.x) / rect.width;
  const y = (p.y - rect.y) / rect.height;
  if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return null;
  return { x, y };
}

/** 指针形状名（cursor-shape.js 输出的 'arrow' / 'text' / 'hand' / 'ew-resize' …）的宽松校验；最终白名单在 host 页面 R.isCursorShape */
const SHAPE_RE = /^[a-z-]{2,16}$/;

/**
 * 光标查询的回复：位置（0..1）加形状。与主进程 host:cursor 的返回格式一致：{x, y, shape?}，
 * 取不到形状时没有 shape 字段；不在该显示器上时 null。
 */
function cursorReply(pos, shape) {
  if (!pos) return null;
  const out = { x: pos.x, y: pos.y };
  if (typeof shape === 'string' && SHAPE_RE.test(shape)) out.shape = shape;
  return out;
}

function scrollAmount(delta) {
  const a = Math.abs(delta);
  if (a === 0) return 0;
  if (process.platform === 'darwin') return Math.max(1, Math.round(a)); // 像素
  if (process.platform === 'win32') return Math.max(1, Math.round(a * 1.2)); // WHEEL_DELTA(120) ≈ 100px
  return Math.max(1, Math.round(a / 100)); // X11：按格
}

/**
 * 创建一个注入器（每个进程一个）。
 * @param {object} opts
 *   fake          是否假输入（写 input-log.jsonl）
 *   userDataDir() 返回 userData 目录（写 input-log 用，懒取）
 *   findDisplay(displayId) → {bounds, fake?, ...}，找不到返回主显示器
 *   toScreen(p, d) Windows 上 DIP → 物理像素
 *   isAxTrusted() mac 是否已授予辅助功能权限（返回 false 时提示一次）
 *   logExtra      写进 input-log 每一行的附加字段（例如 {via:'utility'}），主进程不传，格式与以前完全一致
 *   onHeldChange(connId, {codes, buttons})  该会话「仍按着」的键（换算后的 code）/ 鼠标键变化时回调。
 *                 注入子进程用它把按下状态同步给主进程：子进程崩溃时由主进程补抬起（releaseHeld）
 */
function createInjector(opts) {
  const FAKE_INPUT = !!opts.fake;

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
        const file = path.join(opts.userDataDir(), 'input-log.jsonl');
        logStream = fs.createWriteStream(file, { flags: 'a' });
        logStream.on('error', (e) => console.error('[input] 写 input-log 失败：', e.message));
      }
      logStream.write(JSON.stringify(Object.assign({ ts: Date.now() }, entry, opts.logExtra)) + '\n');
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

  // ---- 每会话状态：按下的键、按下的鼠标键、已提示过的错误 ----
  const sessions = new Map(); // connId -> { keys: Map<code, keyValue>, buttons: Set<number>, warned: Set<string> }
  function sess(connId) {
    let s = sessions.get(connId);
    if (!s) {
      s = { keys: new Map(), buttons: new Set(), warned: new Set(), dblDone: new Set(), heldSig: '' };
      sessions.set(connId, s);
    }
    return s;
  }

  // 按下状态变了才回调（只有 code 和鼠标键号，不含按键内容以外的东西，也不写日志）
  function notifyHeld(connId, s) {
    if (!opts.onHeldChange) return;
    const codes = Array.from(s.keys.keys());
    const buttons = Array.from(s.buttons);
    const sig = codes.join(',') + '|' + buttons.join(',');
    if (sig === s.heldSig) return;
    s.heldSig = sig;
    try { opts.onHeldChange(connId, { codes, buttons }); } catch (_) { /* ignore */ }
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
    return mapPointIn(opts.findDisplay(displayId), x, y, opts.toScreen);
  }

  function resolveKey(code, fromPlatform) {
    const translated = keymap.translateModifier(code, fromPlatform, HOST_PLATFORM);
    const n = FAKE_INPUT ? null : loadNut();
    const r = keymap.resolve(translated, n ? n.Key : null);
    return r ? { code: translated, name: r.name, value: r.value } : null;
  }

  /**
   * 处理一个输入事件。
   * @param {object} evt  ctrl 通道消息：{t, ...}，已经过 sanitizeInput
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
    if (process.platform === 'darwin' && opts.isAxTrusted && !opts.isAxTrusted()) {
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
        notifyHeld(connId, s);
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
        notifyHeld(connId, s);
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
        notifyHeld(ctx.connId, s);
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
        notifyHeld(ctx.connId, s);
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
    notifyHeld(connId, s);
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

  /**
   * 抬起「别的注入器」记录的仍按着的键和鼠标键（注入子进程崩溃时，主进程按它最后同步来的按下状态补抬起）。
   * codes 是已换算过的 code（不再做 Meta/Control 互换）；不检查本注入器的状态，抬起没按着的键无副作用。
   */
  function releaseHeld(connId, codes, buttons, why) {
    const cs = (Array.isArray(codes) ? codes : []).filter((c) => typeof c === 'string' && c.length <= 64);
    const bs = (Array.isArray(buttons) ? buttons : []).filter((b) => b === 0 || b === 1 || b === 2);
    if (!cs.length && !bs.length) return;
    const s = sessions.get(connId);
    if (s) {
      for (const c of cs) s.keys.delete(c);
      for (const b of bs) s.buttons.delete(b);
    }
    if (FAKE_INPUT) {
      fakeLog({ connId, t: 'release-all', keys: cs.map((c) => { const r = keymap.resolve(c, null); return r ? r.name : c; }), buttons: bs, why: why || '' });
      return;
    }
    const n = loadNut();
    if (!n) return;
    const keys = cs.map((c) => keymap.resolve(c, n.Key)).filter(Boolean).map((r) => r.value);
    enqueue({
      connId,
      fn: async () => {
        for (const k of keys.reverse()) {
          try { await n.keyboard.releaseKey(k); } catch (_) { /* ignore */ }
        }
        for (const b of bs) {
          try { await n.mouse.releaseButton([n.Button.LEFT, n.Button.MIDDLE, n.Button.RIGHT][b]); } catch (_) { /* ignore */ }
        }
      },
    });
  }

  return { handle, releaseAll, endSession, releaseHeld, mapPoint, loadNut, nutError: () => nutError };
}

module.exports = { HOST_PLATFORM, sanitizeInput, pickFromPlatform, mapPointIn, dipToPhys, cursorOnRect, cursorReply, createInjector };
