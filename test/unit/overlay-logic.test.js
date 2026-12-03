'use strict';
// 被控端悬浮条：形态（停留展开、离开缩回、隐藏）与位置（默认、贴边、记住位置）
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../../src/main/overlay-logic');

const WA = { x: 0, y: 25, width: 1440, height: 875 }; // mac 主屏（菜单栏下面）
const DISPLAY = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: WA };
const RIGHT = { bounds: { x: 1440, y: -200, width: 1920, height: 1080 }, workArea: { x: 1440, y: -200, width: 1920, height: 1040 } };

/** 从 st 开始，每 120ms 轮询一次，inside(t) 给出 t 时刻鼠标在不在条上；返回每次的 mode */
function run(st, t0, ms, inside) {
  const modes = [];
  for (let t = t0; t <= t0 + ms; t += 120) {
    st = L.tick(st, t, inside(t - t0));
    modes.push(st.mode);
  }
  return { st, modes };
}

test('数值：小标签更小、展开要停留、离开 1 秒缩回', () => {
  assert.ok(L.MINI_W <= 100 && L.MINI_H <= 24);
  assert.equal(L.HOVER_MS, 600);
  assert.equal(L.LEAVE_MS, 1000);
  assert.equal(L.INTRO_MS, 3000);
  assert.ok(L.MINI_OPACITY > 0.6 && L.MINI_OPACITY < 0.9);
});

test('开始被控：完整显示 3 秒，之后缩成小标签', () => {
  const st0 = L.initialState(1000);
  assert.equal(st0.mode, 'intro');
  assert.deepEqual(L.view(st0), { visible: true, expanded: true, opacity: 1, clickThrough: false });
  assert.equal(L.tick(st0, 3999, false).mode, 'intro');
  const st1 = L.tick(st0, 4000, false);
  assert.equal(st1.mode, 'mini');
  const v = L.view(st1);
  assert.equal(v.expanded, false);
  assert.equal(v.clickThrough, true, '小标签点击穿透，不挡本机操作');
  assert.equal(v.opacity, L.MINI_OPACITY);
});

test('3 秒到时鼠标正停在条上：保持展开，离开 1 秒后才缩', () => {
  let st = L.tick(L.initialState(0), 3000, true);
  assert.equal(st.mode, 'full');
  st = L.tick(st, 3100, false);
  assert.equal(st.mode, 'full');
  assert.equal(L.tick(st, 4099, false).mode, 'full');
  assert.equal(L.tick(st, 4100, false).mode, 'mini');
});

test('鼠标掠过小标签不展开，停留 600ms 才展开；悬停时不透明', () => {
  const mini = L.tick(L.initialState(0), 3000, false);
  // 掠过 360ms
  let r = run(mini, 10000, 1200, (t) => t < 400);
  assert.ok(r.modes.every((m) => m === 'mini'), r.modes.join());
  // 悬停中不透明
  const hovering = L.tick(mini, 20000, true);
  assert.equal(hovering.mode, 'mini');
  assert.equal(L.view(hovering).opacity, 1);
  assert.equal(L.tick(hovering, 20599, true).mode, 'mini');
  assert.equal(L.tick(hovering, 20600, true).mode, 'full');
  // 离开后 hover 计时清零：再回来要重新停够 600ms
  const left = L.tick(hovering, 20300, false);
  assert.equal(left.hoverSince, 0);
  assert.equal(L.tick(L.tick(left, 20400, true), 20900, true).mode, 'mini');
  // 持续停留
  r = run(mini, 30000, 1000, () => true);
  assert.equal(r.st.mode, 'full');
});

test('展开后离开 1 秒缩回，中途回来不缩', () => {
  let st = { ...L.initialState(0), mode: 'full' };
  st = L.tick(st, 100, false);
  st = L.tick(st, 900, true); // 回来了
  assert.equal(st.leaveSince, 0);
  st = L.tick(st, 1000, false);
  assert.equal(L.tick(st, 1999, false).mode, 'full');
  assert.equal(L.tick(st, 2000, false).mode, 'mini');
});

test('点「隐藏」：本次不再显示，展开 / 3 秒介绍结束都回到隐藏；托盘「显示提示条」恢复', () => {
  let st = L.hide({ ...L.initialState(0), mode: 'full' });
  assert.equal(st.mode, 'hidden');
  assert.equal(L.view(st).visible, false);
  assert.equal(L.tick(st, 99999, true).mode, 'hidden', '隐藏时鼠标在原位置也不出现');
  // 新会话接入：仍完整显示 3 秒，之后回到隐藏
  st = L.onNewSession(st, 100000);
  assert.equal(st.mode, 'intro');
  assert.equal(L.view(st).visible, true);
  assert.equal(L.tick(st, 103000, false).mode, 'hidden');
  // 托盘「显示提示条」：先完整显示 3 秒，之后缩成小标签（不再回到隐藏）
  st = L.show(L.tick(st, 103000, false), 200000);
  assert.equal(st.mode, 'intro');
  assert.equal(L.tick(st, 203000, false).mode, 'mini');
});

test('设置关闭「显示顶部提示条」：开始时仍完整显示 3 秒，再隐藏', () => {
  const st0 = L.initialState(0, { show: false });
  assert.equal(st0.mode, 'intro');
  assert.equal(L.view(st0).visible, true, '防诈骗底线：有人连进来必须让本机用户看到');
  assert.equal(L.tick(st0, 2999, false).mode, 'intro');
  assert.equal(L.tick(st0, 3000, false).mode, 'hidden');
  // 3 秒时鼠标在上面：展开，离开后隐藏
  const full = L.tick(st0, 3000, true);
  assert.equal(full.mode, 'full');
  assert.equal(L.tick(L.tick(full, 3100, false), 4100, false).mode, 'hidden');
});

test('会话进行中改设置：关 → 立即隐藏（介绍期间等 3 秒到），开 → 显示小标签', () => {
  const mini = L.tick(L.initialState(0), 3000, false);
  assert.equal(L.applySetting(mini, false).mode, 'hidden');
  const intro = L.applySetting(L.initialState(0), false);
  assert.equal(intro.mode, 'intro');
  assert.equal(L.tick(intro, 3000, false).mode, 'hidden');
  const back = L.applySetting(L.applySetting(mini, false), true);
  assert.equal(back.mode, 'mini');
  assert.equal(back.stayHidden, false);
});

test('默认位置：主屏顶部偏右，避开 Windows 右上角三个窗口按钮；窄屏不越界', () => {
  const a = L.defaultAnchor(WA);
  assert.equal(a.side, 'center');
  assert.equal(a.y, WA.y + L.TOP_GAP);
  const mini = L.boundsFor(a, WA, L.MINI_W, L.MINI_H);
  assert.equal(mini.x + mini.width, WA.x + WA.width - L.RIGHT_MARGIN);
  assert.ok(WA.x + WA.width - (mini.x + mini.width) >= 138, '右边留出最小化/最大化/关闭按钮');
  // 展开时往左展开，右边缘不动，不越出屏幕
  const full = L.boundsFor(a, WA, 480, L.FULL_H);
  assert.equal(full.x + full.width, mini.x + mini.width);
  assert.equal(full.y, mini.y);
  // 很窄的屏幕
  const narrow = { x: 0, y: 0, width: 200, height: 300 };
  const b = L.boundsFor(L.defaultAnchor(narrow), narrow, 480, L.FULL_H);
  assert.ok(b.x >= 0 && b.x + b.width <= 200);
});

test('展开方向：左三分之一往右展开，中间居中，贴边时靠边', () => {
  const left = { cx: 200, y: 30, side: 'center' };
  const lb = L.boundsFor(left, WA, 480, 42);
  assert.equal(lb.x, 200 - L.MINI_W / 2);
  const mid = { cx: 720, y: 30, side: 'center' };
  assert.equal(L.boundsFor(mid, WA, 480, 42).x, 720 - 240);
  assert.equal(L.boundsFor({ cx: 30, y: 30, side: 'left' }, WA, 480, 42).x, 0);
  assert.equal(L.boundsFor({ cx: 1400, y: 30, side: 'right' }, WA, 480, 42).x, 1440 - 480);
  // y 不越出工作区（不能盖住菜单栏）
  assert.equal(L.boundsFor({ cx: 720, y: 0, side: 'center' }, WA, 96, 22).y, 25);
  assert.equal(L.boundsFor({ cx: 720, y: 5000, side: 'center' }, WA, 96, 22).y, 25 + 875 - 22);
});

test('拖动后换算锚点：贴边、完整条拖动后缩回的小标签在拖到的那一侧', () => {
  assert.equal(L.anchorFromBounds({ x: 15, y: 300, width: 96, height: 22 }, WA, false).side, 'left');
  assert.equal(L.anchorFromBounds({ x: 1440 - 96 - 20, y: 300, width: 96, height: 22 }, WA, false).side, 'right');
  const c = L.anchorFromBounds({ x: 600, y: 300, width: 96, height: 22 }, WA, false);
  assert.deepEqual(c, { cx: 648, y: 300, side: 'center' });
  // 完整条拖到右边（不贴边）：反推的小标签靠完整条右端，再展开回到原处
  const fb = { x: 900, y: 100, width: 480, height: 42 };
  const fa = L.anchorFromBounds(fb, WA, true);
  assert.equal(fa.cx, 900 + 480 - L.MINI_W / 2);
  assert.deepEqual(L.boundsFor(fa, WA, 480, 42), fb);
  // 拖到左侧
  const fl = { x: 100, y: 100, width: 480, height: 42 };
  assert.deepEqual(L.boundsFor(L.anchorFromBounds(fl, WA, true), WA, 480, 42), fl);
  // 中间
  const fm = { x: 480, y: 100, width: 480, height: 42 };
  assert.deepEqual(L.boundsFor(L.anchorFromBounds(fm, WA, true), WA, 480, 42), fm);
});

test('记住位置：同一显示器沿用（含副屏），显示器变了回到默认', () => {
  const a = { cx: 30, y: 300, side: 'left' };
  const saved = L.toSaved(a, DISPLAY.bounds);
  const r = L.restoreAnchor(saved, [DISPLAY, RIGHT], DISPLAY);
  assert.equal(r.restored, true);
  assert.deepEqual(r.anchor, a);
  // 副屏（负坐标）
  const s2 = L.toSaved({ cx: 2000, y: -150, side: 'center' }, RIGHT.bounds);
  assert.deepEqual(L.restoreAnchor(s2, [DISPLAY, RIGHT], DISPLAY).anchor, { cx: 2000, y: -150, side: 'center' });
  // 副屏拔掉了
  const gone = L.restoreAnchor(s2, [DISPLAY], DISPLAY);
  assert.equal(gone.restored, false);
  assert.deepEqual(gone.anchor, L.defaultAnchor(WA));
  // 分辨率变了
  const changed = { bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 25, width: 1280, height: 775 } };
  const r3 = L.restoreAnchor(saved, [changed], changed);
  assert.equal(r3.restored, false);
  assert.deepEqual(r3.anchor, L.defaultAnchor(changed.workArea));
  // 没存过 / 坏数据
  assert.equal(L.restoreAnchor(null, [DISPLAY], DISPLAY).restored, false);
  assert.equal(L.restoreAnchor({ cx: 'x' }, [DISPLAY], DISPLAY).restored, false);
  assert.equal(L.restoreAnchor({ ...saved, side: 'top' }, [DISPLAY], DISPLAY).restored, false);
  assert.equal(L.restoreAnchor({ ...saved, display: { x: 0, y: 0, width: 0, height: 900 } }, [DISPLAY], DISPLAY).restored, false);
  // 位置在显示器外（配置被改坏）
  assert.equal(L.restoreAnchor({ ...saved, cx: 5000 }, [DISPLAY], DISPLAY).restored, false);
});

test('sanitizeSaved：只留需要的字段并取整', () => {
  assert.equal(L.sanitizeSaved(null), null);
  assert.equal(L.sanitizeSaved([]), null);
  assert.equal(L.sanitizeSaved({ cx: 1, y: 2, side: 'center' }), null);
  assert.deepEqual(
    L.sanitizeSaved({ cx: 10.4, y: 20.6, side: 'right', display: { x: 0, y: 0, width: 100, height: 50, extra: 1 }, evil: '<x>' }),
    { cx: 10, y: 21, side: 'right', display: { x: 0, y: 0, width: 100, height: 50 } }
  );
});

test('完整条宽度：量到的内容宽度 + 留白，夹在上下限和屏幕宽度之间', () => {
  assert.equal(L.fullWidth(0, WA), L.FULL_W);
  assert.equal(L.fullWidth(400, WA), 400 + L.TOP_GAP * 2 + 2);
  assert.equal(L.fullWidth(100, WA), L.FULL_MIN_W);
  assert.equal(L.fullWidth(2000, WA), L.FULL_MAX_W);
  assert.equal(L.fullWidth(600, { x: 0, y: 0, width: 300, height: 300 }), 300);
  assert.equal(L.miniWidth(1), L.MINI_W);
  assert.equal(L.miniWidth(2), L.MINI_W_MULTI);
});

test('窗口还没显示出来时 3 秒不开始算：加载慢也保证本机用户看到完整条 3 秒', () => {
  // 设置关了提示条，窗口 5 秒后才显示
  let st = L.initialState(0, { show: false, waitReady: true });
  st = L.tick(st, 5000, false);
  assert.equal(st.mode, 'intro', '未显示前不推进到隐藏');
  st = L.onReady(st, 5000);
  assert.equal(st.waitReady, false);
  assert.equal(L.tick(st, 7999, false).mode, 'intro');
  assert.equal(L.tick(st, 8000, false).mode, 'hidden');
  // 设置开着：也不会跳过完整条直接成小标签
  let on = L.tick(L.initialState(0, { waitReady: true }), 4000, false);
  assert.equal(on.mode, 'intro');
  on = L.onReady(on, 4000);
  assert.equal(L.tick(on, 7000, false).mode, 'mini');
  // 未显示前又有新会话：仍等显示
  const more = L.onNewSession(L.initialState(0, { waitReady: true }), 100);
  assert.equal(L.tick(more, 9000, false).mode, 'intro');
});

test('展开方向与排版：右侧往左展开时，原来小标签的位置不是按钮所在的一端', () => {
  assert.equal(L.expandAlign(L.defaultAnchor(WA), WA), 'right', '默认位置（顶部偏右）往左展开');
  assert.equal(L.expandAlign({ cx: 200, y: 30, side: 'center' }, WA), 'left');
  assert.equal(L.expandAlign({ cx: 720, y: 30, side: 'center' }, WA), 'center');
  assert.equal(L.expandAlign({ cx: 1400, y: 30, side: 'right' }, WA), 'right');
  assert.equal(L.expandAlign({ cx: 30, y: 30, side: 'left' }, WA), 'left');
});

test('跨两块屏幕拖放：锚点留在重叠多的那块屏幕里，不会跳到另一块屏幕的边上', () => {
  const A = { x: 0, y: 0, width: 1440, height: 900 };
  // 560 宽的完整条，400 在 A、160 在 B（B 在 A 右边）；getDisplayMatching 选 A
  const b = { x: 1040, y: 4, width: 560, height: 42 };
  const a = L.anchorFromBounds(b, A, true);
  assert.equal(a.side, 'right');
  assert.ok(a.cx <= A.x + A.width - L.MINI_W / 2, '小标签中心仍在 A 上：' + a.cx);
  const nb = L.boundsFor(a, A, 560, 42);
  assert.equal(nb.x + nb.width, A.x + A.width, '贴到 A 的右边');
  // 反过来：大部分在 B 上（B 在 A 右边，wa 是 B），条子左边伸进 A
  const B = { x: 1440, y: 0, width: 1920, height: 1040 };
  const b2 = { x: 1300, y: 4, width: 560, height: 42 };
  const a2 = L.anchorFromBounds(b2, B, true);
  assert.equal(a2.side, 'left');
  assert.ok(a2.cx >= B.x + L.MINI_W / 2, '小标签中心仍在 B 上：' + a2.cx);
  assert.equal(L.boundsFor(a2, B, 560, 42).x, B.x);
  // 存下的位置下次还能用
  const disp = { bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: B };
  assert.equal(L.restoreAnchor(L.toSaved(a2, disp.bounds), [disp], disp).restored, true);
});

test('sameAnchor：位置没变不写配置', () => {
  assert.equal(L.sameAnchor({ cx: 10, y: 20, side: 'left' }, { cx: 10.2, y: 19.8, side: 'left' }), true);
  assert.equal(L.sameAnchor({ cx: 10, y: 20, side: 'left' }, { cx: 10, y: 20, side: 'center' }), false);
  assert.equal(L.sameAnchor(null, { cx: 10, y: 20, side: 'left' }), false);
});

test('右键菜单：托盘在才给隐藏；有当前会话才给断开此会话；多个会话才给全部断开', () => {
  const ids = (o) => L.contextMenuItems(o).map((i) => i.id);
  assert.deepEqual(ids({ canHide: true, connId: 'c1', sessionCount: 1 }), ['hide', 'disconnect']);
  assert.deepEqual(ids({ canHide: false, connId: 'c1', sessionCount: 1 }), ['disconnect'], '没有托盘图标不能隐藏（隐藏后找不回来）');
  assert.deepEqual(ids({ canHide: true, connId: 'c1', sessionCount: 2 }), ['hide', 'disconnect', 'disconnect-all']);
  assert.deepEqual(ids({ canHide: false, connId: '', sessionCount: 0 }), []);
  assert.deepEqual(ids({ canHide: true, connId: null, sessionCount: 1 }), ['hide']);
  const items = L.contextMenuItems({ canHide: true, connId: 'c9', sessionCount: 3 });
  assert.equal(items.find((i) => i.id === 'disconnect').target, 'c9');
  assert.equal(items.find((i) => i.id === 'disconnect-all').target, 'all');
  assert.equal(items[0].label, '隐藏提示条（本次远控期间）');
});

test('Windows 右键拖动区：拦下系统窗口菜单，改让页面弹「隐藏 / 断开」菜单', async () => {
  const calls = [];
  let prevented = 0;
  const win = { isDestroyed: () => false, webContents: { executeJavaScript: (js, gesture) => { calls.push([js, gesture]); return Promise.resolve(); } } };
  L.onSystemContextMenu(win, { preventDefault: () => { prevented++; } });
  assert.equal(prevented, 1);
  assert.deepEqual(calls, [[L.OPEN_MENU_JS, true]]);
  assert.match(L.OPEN_MENU_JS, /__ppOverlayContextMenu/);
  // 窗口已销毁：仍拦下系统菜单，不再调页面
  L.onSystemContextMenu({ isDestroyed: () => true, webContents: win.webContents }, { preventDefault: () => { prevented++; } });
  assert.equal(prevented, 2);
  assert.equal(calls.length, 1);
  // executeJavaScript 失败不抛
  L.onSystemContextMenu({ isDestroyed: () => false, webContents: { executeJavaScript: () => Promise.reject(new Error('x')) } }, { preventDefault() {} });
  await new Promise((r) => setImmediate(r));
});

test('右键菜单去重：同一次右键触发两次只弹一次，隔一会再右键照常弹', () => {
  let t = 1000;
  const gate = L.menuGate(() => t);
  assert.equal(gate(), true);
  t += 50;
  assert.equal(gate(), false);
  t += L.MENU_DEDUP_MS;
  assert.equal(gate(), true);
});
