'use strict';
// 输入注入子进程（Electron utilityProcess，独立的 Node 进程，由 input-utility.js 启动）。
//
// 为什么要单独一个进程：被控端远程点到 PP远程 自己窗口的标题栏按钮（最小化/最大化/关闭）、拖标题栏或边框时，
// Windows 的 DefWindowProc 会在主进程 UI 线程里进入模态跟踪循环，一直等到鼠标抬起；这期间主进程的 JS / IPC 都停了。
// 如果注入在主进程里做，「抬起」永远注入不了，整个被控端自己把自己锁死。
// 放到这里后，host 页面经 MessagePort 直接把输入发过来，不经主进程 UI 线程，「抬起」照常注入，模态循环随即结束。
//
// 只接受两种来源的消息：
//   - process.parentPort：主进程（初始化、显示器表、交付/收回某个会话的 MessagePort）
//   - 主进程交付的 MessagePort：对应会话的 host 页面（输入事件、光标查询）。connId 由主进程绑定，页面改不了。
const util = require('util');
const core = require('./input-core');
// 指针形状（Windows：常驻 PowerShell 轮询 GetCursorInfo）也在这里取，和位置一起回给 host 页面，
// 不依赖主进程 UI 线程；PowerShell 跟着本进程的 pid 走，本进程退出它也退出
const cursorShape = require('./cursor-shape');

const parent = process.parentPort;

// 日志交给主进程写进 ppdesk.log（stdout/stderr 也接到主进程，崩溃时的输出不会丢）
for (const [name, level] of [['log', 'log'], ['info', 'log'], ['warn', 'warn'], ['error', 'error']]) {
  console[name] = (...args) => {
    try { parent.postMessage({ type: 'log', level, msg: util.format(...args) }); } catch (_) { /* ignore */ }
  };
}

const cfg = { fake: false, userDataDir: '', ax: true };
// 显示器表（主进程算好发来）：{ fake: {bounds}|null, primaryId, list: [{id, bounds(DIP), phys(物理像素矩形，仅 Windows)}] }
let table = { fake: null, primaryId: null, list: [] };
let inj = null;
const ports = new Map(); // connId -> { port, peerPlatform }

function findDisplay(displayId) {
  if (table.fake) return { id: 'fake-1', bounds: table.fake.bounds, scaleFactor: 1, fake: true };
  const list = table.list;
  if (displayId !== undefined && displayId !== null) {
    const d = list.find((x) => x.id === String(displayId));
    if (d) return d;
  }
  return list.find((x) => x.id === table.primaryId) || list[0] || { id: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, fake: true };
}

/**
 * 本机光标在某显示器上的位置（0..1）和形状：{x, y, shape?}（与主进程 host:cursor 格式一致），不在该显示器上时 null。
 * nut 取到的是注入用的坐标系（Windows 物理像素 / mac 点）。
 */
async function cursorOn(displayId) {
  if (cfg.fake || !inj) return null;
  const n = inj.loadNut();
  if (!n) return null;
  const p = await n.mouse.getPosition();
  const d = findDisplay(displayId);
  const pos = core.cursorOnRect(p, (process.platform === 'win32' && d.phys) || d.bounds);
  return core.cursorReply(pos, pos ? cursorShape.get() : null);
}

function detach(connId, why) {
  const e = ports.get(connId);
  if (!e) return;
  ports.delete(connId);
  // 会话结束 / 页面关闭：把仍按着的键和鼠标键全部抬起，避免系统一直认为左键按着
  if (inj) inj.endSession(connId);
  try { e.port.close(); } catch (_) { /* ignore */ }
  console.log('会话输入通道关闭', connId, why);
}

// 告诉主进程「刚有远程输入」（悬浮条「隐藏」据此判断是不是控制端点的；规则与 input.js handle 一致）。按键、点击每次都报（在注入之前报，
// 主进程先收到这条再收到点击引起的「隐藏」）；移动、滚轮最多每 ACTIVITY_MS 报一次
const ACTIVITY_MS = 200;
let lastActivity = 0;
function reportActivity(t) {
  if (t === 'release-all') return; // 控制端窗口失焦时自动发的「全部抬起」，不是对方在操作
  const now = Date.now();
  if ((t === 'mm' || t === 'wh') && now - lastActivity < ACTIVITY_MS) return;
  lastActivity = now;
  try { parent.postMessage({ type: 'activity' }); } catch (_) { /* ignore */ }
}

function onPortMessage(connId, entry, m) {
  if (!m || typeof m !== 'object' || ports.get(connId) !== entry) return;
  if (m.k === 'in') {
    const evt = core.sanitizeInput(m.e);
    if (!evt || !inj) return;
    reportActivity(evt.t);
    inj.handle(evt, {
      connId,
      displayId: evt.displayId,
      fromPlatform: core.pickFromPlatform(evt, entry.peerPlatform),
      toast: (msg) => { try { entry.port.postMessage({ k: 'toast', msg: String(msg) }); } catch (_) { /* ignore */ } },
    });
  } else if (m.k === 'cur' && Number.isInteger(m.id) && typeof m.d === 'string' && m.d.length <= 64) {
    cursorOn(m.d).then(
      (p) => { try { entry.port.postMessage({ k: 'cur', id: m.id, p }); } catch (_) { /* ignore */ } },
      () => { try { entry.port.postMessage({ k: 'cur', id: m.id, p: null, err: true }); } catch (_) { /* ignore */ } }
    );
  }
}

function attach(connId, port, peerPlatform) {
  detach(connId, 'replaced');
  const entry = { port, peerPlatform };
  ports.set(connId, entry);
  port.on('message', (e) => onPortMessage(connId, entry, e.data));
  port.on('close', () => { if (ports.get(connId) === entry) detach(connId, 'port-closed'); });
  port.start();
  console.log('会话输入通道已建立', connId);
}

async function init(m) {
  cfg.fake = !!m.fake;
  cfg.userDataDir = String(m.userDataDir || '');
  inj = core.createInjector({
    fake: cfg.fake,
    userDataDir: () => cfg.userDataDir,
    findDisplay,
    toScreen: core.dipToPhys,
    isAxTrusted: () => cfg.ax,
    logExtra: { via: 'utility' },
    // 按下状态同步给主进程：本进程崩溃时主进程据此补抬起（只有 code 和鼠标键号）
    onHeldChange: (connId, held) => {
      try { parent.postMessage({ type: 'held', connId, codes: held.codes, buttons: held.buttons }); } catch (_) { /* ignore */ }
    },
  });
  const ready = { type: 'ready', pid: process.pid, nut: true };
  if (!cfg.fake) {
    const n = inj.loadNut();
    if (!n) {
      ready.nut = false;
      const e = inj.nutError();
      ready.error = e && e.message ? e.message : '缺少输入组件';
    } else if (process.platform === 'win32') {
      // 诊断用：nut 看到的主屏尺寸（应等于主显示器物理像素，不等说明 DPI 感知不对，坐标会偏）。
      // 只在 Windows 取：mac 上 libnut 任何调用都会在未授权时弹「辅助功能」请求，不能在没有输入时就弹
      try { ready.screen = { w: await n.screen.width(), h: await n.screen.height() }; } catch (_) { /* ignore */ }
    }
  }
  parent.postMessage(ready);
}

parent.on('message', (e) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'init':
      init(m).catch((err) => parent.postMessage({ type: 'ready', nut: false, error: String(err && err.message) }));
      break;
    case 'displays':
      if (m.table && typeof m.table === 'object') table = m.table;
      break;
    case 'port': {
      const port = e.ports && e.ports[0];
      if (port && typeof m.connId === 'string') {
        if (typeof m.ax === 'boolean') cfg.ax = m.ax;
        attach(m.connId, port, typeof m.peerPlatform === 'string' ? m.peerPlatform : '');
      }
      break;
    }
    case 'close':
      if (typeof m.connId === 'string') detach(m.connId, m.why || 'session-end');
      break;
    default:
  }
});
