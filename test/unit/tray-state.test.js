'use strict';
// 托盘 / 菜单栏「远控中」状态
const test = require('node:test');
const assert = require('node:assert/strict');
const { trayInfo, drawBadge, hiddenNotice } = require('../../src/main/tray-state');

const host = (id, name) => ({ connId: 'c' + id, role: 'host', peerId: id, peerName: name, startedAt: 1 });
const ctrl = (id) => ({ connId: 'v' + id, role: 'controller', peerId: id, peerName: '', startedAt: 1 });

test('没有被控：普通提示，离线和控制别人的会话数照旧', () => {
  assert.deepEqual(trayInfo({ online: true, activeSessions: [] }), { remote: false, tooltip: 'PP远程', title: '', hostLines: [] });
  assert.equal(trayInfo({ online: false }).tooltip, 'PP远程（离线）');
  const t = trayInfo({ online: true, activeSessions: [ctrl('111222333')] });
  assert.equal(t.remote, false, '只是在控制别人，不算远控中');
  assert.equal(t.tooltip, 'PP远程 · 1 个会话进行中');
});

test('被控：提示写明谁在控制，菜单列出每台设备，mac 菜单栏标题「远控中」', () => {
  const one = trayInfo({ online: true, activeSessions: [host('612408337', '财务部-王会计'), ctrl('111222333')] });
  assert.equal(one.remote, true);
  assert.equal(one.title, '远控中');
  assert.equal(one.tooltip, 'PP远程 · 远控中：设备 612 408 337（财务部-王会计） 正在远程控制本机');
  assert.deepEqual(one.hostLines, ['● 设备 612 408 337（财务部-王会计） 正在远程控制本机']);
  const two = trayInfo({ online: true, activeSessions: [host('612408337', ''), host('508113920', 'IT')] });
  assert.equal(two.tooltip, 'PP远程 · 远控中：2 台设备正在远程控制本机');
  assert.equal(two.hostLines.length, 2);
  assert.equal(two.hostLines[0], '● 设备 612 408 337 正在远程控制本机');
});

test('提示文字不超过 Windows 托盘上限，名字过长截断', () => {
  const t = trayInfo({ activeSessions: [host('612408337', '很长的名字'.repeat(30))] });
  assert.ok(t.tooltip.length <= 127);
  assert.ok(t.hostLines[0].length < 80);
});

function solid(w, h, a) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) buf.writeUInt32LE(((a << 24) | (0x10 << 16) | (0x20 << 8) | 0x30) >>> 0, i * 4);
  return buf;
}
const px = (buf, w, x, y) => Array.from(buf.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));

test('圆点：右下角红点（BGRA），外圈清出透明边，其它像素不动', () => {
  for (const [w, h] of [[16, 16], [32, 32]]) {
    const buf = solid(w, h, 255);
    drawBadge(buf, w, h);
    const r = w * 0.22;
    const cx = Math.round(w - r - Math.max(0.5, w / 32) - 0.5);
    const cy = Math.round(h - r - Math.max(0.5, h / 32) - 0.5);
    assert.deepEqual(px(buf, w, cx, cy), [0x30, 0x3b, 0xff, 255], `${w}px 圆心是红色`);
    assert.deepEqual(px(buf, w, 0, 0), [0x30, 0x20, 0x10, 255], '左上角不动');
    // 圆点左边外圈有透明边（alpha 明显降低）
    let minA = 255;
    for (let x = 0; x < cx; x++) minA = Math.min(minA, px(buf, w, x, cy)[3]);
    assert.ok(minA < 160, `${w}px 圆点外有透明边（最低透明度 ${minA}）`);
    for (let i = 0; i < buf.length; i += 4) assert.ok(buf[i] <= buf[i + 3] && buf[i + 2] <= buf[i + 3], '预乘：颜色不超过透明度');
  }
});

test('模板图标（mac）：圆点只用透明度，颜色为黑', () => {
  const buf = Buffer.alloc(16 * 16 * 4);
  drawBadge(buf, 16, 16, { template: true });
  const c = px(buf, 16, 12, 12);
  assert.deepEqual(c, [0, 0, 0, 255]);
  assert.deepEqual(px(buf, 16, 2, 2), [0, 0, 0, 0]);
});

test('提示条隐藏时的系统通知：写明谁仍在控制、去哪里找图标（Windows 提到「^」），不在远控中不发', () => {
  assert.equal(hiddenNotice({ activeSessions: [] }, { platform: 'win32', why: 'user' }), null);
  assert.equal(hiddenNotice({ activeSessions: [ctrl('111222333')] }, { platform: 'win32' }), null);
  const w = hiddenNotice({ activeSessions: [host('612408337', 'IT')] }, { platform: 'win32', why: 'user' });
  assert.match(w.title, /远控中/);
  assert.match(w.body, /设备 612 408 337（IT） 仍在远程控制本机/);
  assert.match(w.body, /托盘/);
  assert.match(w.body, /\^/);
  assert.match(w.body, /断开/);
  const m = hiddenNotice({ activeSessions: [host('612408337', ''), host('508113920', '')] }, { platform: 'darwin', why: 'setting' });
  assert.match(m.body, /2 台设备仍在远程控制本机/);
  assert.match(m.body, /菜单栏/);
  assert.match(m.body, /按设置/);
});
