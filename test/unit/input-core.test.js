'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../../src/main/input-core');

test('sanitizeInput：合法事件规整，非法事件丢弃', () => {
  assert.deepEqual(core.sanitizeInput({ t: 'mm', x: 1.5, y: -1, displayId: 7 }), { t: 'mm', displayId: '7', x: 1, y: 0 });
  assert.equal(core.sanitizeInput({ t: 'mm', x: NaN, y: 0 }), null);
  assert.deepEqual(core.sanitizeInput({ t: 'md', b: 0, n: 2 }), { t: 'md', b: 0, n: 2 });
  assert.deepEqual(core.sanitizeInput({ t: 'mu', b: 2, n: 2 }), { t: 'mu', b: 2 });
  assert.equal(core.sanitizeInput({ t: 'md', b: 3 }), null);
  assert.equal(core.sanitizeInput({ t: 'kd', code: '' }), null);
  assert.equal(core.sanitizeInput({ t: 'combo', keys: new Array(9).fill('KeyA') }), null);
  assert.equal(core.sanitizeInput({ t: 'eval', code: 'x' }), null);
  assert.equal(core.sanitizeInput(null), null);
  assert.deepEqual(core.sanitizeInput({ t: 'wh', dx: 0, dy: 99999 }), { t: 'wh', dx: 0, dy: 10000 });
});

test('pickFromPlatform：组合键优先用 viewer 标明的系统，其它事件优先用会话记录的对方系统', () => {
  assert.equal(core.pickFromPlatform({ t: 'combo', fromPlatform: 'mac' }, 'win'), 'mac');
  assert.equal(core.pickFromPlatform({ t: 'combo' }, 'win'), 'win');
  assert.equal(core.pickFromPlatform({ t: 'kd', fromPlatform: 'mac' }, 'win'), 'win');
  assert.equal(core.pickFromPlatform({ t: 'kd', fromPlatform: 'mac' }, ''), 'mac');
});

test('mapPointIn：留 1px 余量、四舍五入；假显示器不做 DIP 换算', () => {
  const d = { bounds: { x: 0, y: 0, width: 1280, height: 720 }, fake: true };
  assert.deepEqual(core.mapPointIn(d, 0.5, 0.5, null), { x: 640, y: 360 });
  assert.deepEqual(core.mapPointIn(d, 1, 1, null), { x: 1279, y: 719 });
  assert.deepEqual(core.mapPointIn(d, -3, 2, () => ({ x: 9999, y: 9999 })), { x: 0, y: 719 });
});

test('dipToPhys：按显示器物理矩形线性换算（第二块 150% 屏），与 dipToScreenPoint 在显示器内等价', () => {
  const d = { bounds: { x: 1920, y: 0, width: 1280, height: 720 }, phys: { x: 1920, y: 0, width: 1920, height: 1080 } };
  assert.deepEqual(core.dipToPhys({ x: 1920 + 640, y: 360 }, d), { x: 1920 + 960, y: 540 });
  assert.deepEqual(core.dipToPhys({ x: 1920, y: 0 }, d), { x: 1920, y: 0 });
  // 主屏 125%：DIP 1536×864 ↔ 物理 1920×1080
  const p = { bounds: { x: 0, y: 0, width: 1536, height: 864 }, phys: { x: 0, y: 0, width: 1920, height: 1080 } };
  assert.deepEqual(core.dipToPhys({ x: 1535, y: 863 }, p), { x: 1918.75, y: 1078.75 });
  // 没有物理矩形（mac / 假屏幕）：原样
  assert.deepEqual(core.dipToPhys({ x: 5, y: 6 }, { bounds: p.bounds }), { x: 5, y: 6 });
  // 走 mapPointIn 的整条换算（只有 Windows 才调用 toScreen）
  const want = process.platform === 'win32' ? { x: 1920 + 960, y: 540 } : { x: 1920 + 640, y: 360 };
  assert.deepEqual(core.mapPointIn(d, 0.5, 0.5, core.dipToPhys), want);
});

test('cursorOnRect：光标换成显示器上的 0..1 坐标，出界为 null', () => {
  const r = { x: 1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(core.cursorOnRect({ x: 1920 + 480, y: 810 }, r), { x: 0.25, y: 0.75 });
  assert.equal(core.cursorOnRect({ x: 100, y: 100 }, r), null);
  assert.equal(core.cursorOnRect({ x: 3840, y: 0 }, r), null);
  assert.equal(core.cursorOnRect(null, r), null);
});

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-input-core-'));
}
function readLog(dir) {
  const f = path.join(dir, 'input-log.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
const flush = () => new Promise((r) => setTimeout(r, 50));

test('createInjector（假输入）：写 input-log，logExtra 附加来源；会话结束抬起仍按着的键和鼠标键', async () => {
  const dir = tmpDir();
  const inj = core.createInjector({
    fake: true,
    userDataDir: () => dir,
    findDisplay: () => ({ id: 'fake-1', bounds: { x: 0, y: 0, width: 1280, height: 720 }, fake: true }),
    logExtra: { via: 'utility' },
  });
  const ctx = { connId: 'c1', displayId: 'fake-1', fromPlatform: 'mac' };
  inj.handle({ t: 'mm', x: 0.5, y: 0.5 }, ctx);
  inj.handle({ t: 'md', b: 0 }, ctx);
  inj.handle({ t: 'kd', code: 'ShiftLeft', key: 'Shift' }, ctx);
  inj.handle({ t: 'kd', code: 'KeyA', key: 'A' }, ctx);
  inj.handle({ t: 'ku', code: 'KeyA', key: 'A' }, ctx);
  inj.endSession('c1');
  await flush();
  const log = readLog(dir);
  assert.ok(log.every((e) => e.via === 'utility' && e.connId === 'c1' && typeof e.ts === 'number'));
  const mm = log.find((e) => e.t === 'mm');
  assert.equal(mm.px, 640);
  assert.equal(mm.py, 360);
  assert.equal(log.find((e) => e.t === 'kd' && e.code === 'KeyA').mapped, 'A');
  const rel = log.find((e) => e.t === 'release-all');
  assert.deepEqual(rel.buttons, [0], '左键仍按着，应被抬起');
  assert.deepEqual(rel.keys, ['LeftShift'], 'Shift 仍按着，应被抬起');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createInjector（假输入）：不传 logExtra 时 input-log 行格式与以前一致（无 via）', async () => {
  const dir = tmpDir();
  const inj = core.createInjector({
    fake: true,
    userDataDir: () => dir,
    findDisplay: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, fake: true }),
  });
  inj.handle({ t: 'md', b: 2, n: 2 }, { connId: 'c2' });
  await flush();
  const [e] = readLog(dir);
  assert.deepEqual(Object.keys(e), ['ts', 'connId', 't', 'b', 'n']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cursorReply：子进程回的光标带上形状，格式与主进程 host:cursor 一致', () => {
  assert.deepEqual(core.cursorReply({ x: 0.25, y: 0.75 }, 'text'), { x: 0.25, y: 0.75, shape: 'text' });
  assert.deepEqual(core.cursorReply({ x: 0.5, y: 0.5 }, 'ew-resize'), { x: 0.5, y: 0.5, shape: 'ew-resize' });
  // 取不到形状（非 Windows / PowerShell 还没出结果）：没有 shape 字段
  assert.deepEqual(core.cursorReply({ x: 0.5, y: 0.5 }, null), { x: 0.5, y: 0.5 });
  assert.deepEqual(Object.keys(core.cursorReply({ x: 0.5, y: 0.5 }, 'Bad Shape!')), ['x', 'y']);
  assert.equal(core.cursorReply(null, 'hand'), null);
});

test('createInjector：按下状态变化回调 onHeldChange；releaseHeld 按别的注入器同步来的状态补抬起', async () => {
  const dir = tmpDir();
  const changes = [];
  const opts = {
    fake: true,
    userDataDir: () => dir,
    findDisplay: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, fake: true }),
  };
  const worker = core.createInjector(Object.assign({}, opts, {
    logExtra: { via: 'utility' },
    onHeldChange: (connId, h) => changes.push([connId, h.codes.slice(), h.buttons.slice()]),
  }));
  const ctx = { connId: 'c3', fromPlatform: 'win' };
  worker.handle({ t: 'mm', x: 0.1, y: 0.1 }, ctx);
  worker.handle({ t: 'kd', code: 'ShiftLeft', key: 'Shift' }, ctx);
  worker.handle({ t: 'md', b: 0 }, ctx);
  worker.handle({ t: 'kd', code: 'KeyA', key: 'a' }, ctx);
  worker.handle({ t: 'ku', code: 'KeyA', key: 'a' }, ctx);
  assert.deepEqual(changes, [
    ['c3', ['ShiftLeft'], []],
    ['c3', ['ShiftLeft'], [0]],
    ['c3', ['ShiftLeft', 'KeyA'], [0]],
    ['c3', ['ShiftLeft'], [0]],
  ], '只有按下状态变化才回调，移动不回调');
  // 「子进程崩溃」：主进程注入器按最后同步的状态抬起
  const local = core.createInjector(opts);
  const last = changes[changes.length - 1];
  local.releaseHeld('c3', last[1], last[2], 'utility-exit');
  local.releaseHeld('c3', [], [], 'utility-exit'); // 没有按着的：不写
  await flush();
  const rel = readLog(dir).filter((e) => e.t === 'release-all');
  assert.equal(rel.length, 1);
  assert.deepEqual(rel[0].keys, ['LeftShift']);
  assert.deepEqual(rel[0].buttons, [0]);
  assert.equal(rel[0].why, 'utility-exit');
  assert.ok(!('via' in rel[0]), '补抬起由主进程执行');
  // 会话结束：回调一次「全部抬起」
  worker.endSession('c3');
  assert.deepEqual(changes[changes.length - 1], ['c3', [], []]);
  fs.rmSync(dir, { recursive: true, force: true });
});
