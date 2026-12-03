'use strict';
// 被控端悬浮条的形态与位置（纯函数，不依赖 electron，见 test/unit/overlay-logic.test.js）。
// 窗口的创建、setBounds、显示隐藏在 overlay-window.js 里按这里算出的结果执行。
//
// 形态（mode）：
//   intro  刚开始被控 / 新会话接入 / 托盘点「显示提示条」：完整条显示 INTRO_MS，让本机用户看清是谁在控制
//   full   鼠标停在小标签上 HOVER_MS 后展开的完整条（可拖动、断开、隐藏），离开 LEAVE_MS 缩回
//   mini   平时的小标签「● 00:12:34」：半透明、鼠标点击穿透（不挡本机操作）
//   hidden 用户点了「隐藏」，或设置里关了「显示顶部提示条」：不显示，只靠托盘 / 菜单栏图标提示「远控中」
// stayHidden：intro / full 结束后回到 hidden 而不是 mini（用户隐藏过，或设置关闭）。

const MINI_W = 96; // 小标签「● 00:12:34」
const MINI_W_MULTI = 116; // 多个会话时多一个数量角标
const MINI_H = 22;
const FULL_W = 520; // 完整条量不出宽度时的兜底宽度
const FULL_MIN_W = 240;
const FULL_MAX_W = 760; // 多个会话时有数量、切换、全部断开，约 740
const FULL_H = 42; // 完整条 34 + 上下各 4 留白
const TOP_GAP = 4;
const INTRO_MS = 3000; // 刚开始被控时完整显示 3 秒（防诈骗底线：设置关了提示条也照样显示）
const HOVER_MS = 600; // 鼠标在小标签上停这么久才展开，掠过不展开
const LEAVE_MS = 1000; // 展开后鼠标离开这么久缩回
const SNAP_PX = 40; // 拖到离屏幕左/右边缘这么近就贴边
const MINI_OPACITY = 0.75; // 小标签不悬停时的不透明度
// 默认位置：屏幕顶部偏右，小标签右边离工作区右边缘 RIGHT_MARGIN。
// 顶部正中通常是标签页、窗口标题、地址栏（mac 刘海屏还有刘海），一碰就挡；
// 标签栏右侧多半是空白拖动区。再往右留出 Windows 窗口右上角「最小化 / 最大化 / 关闭」三个按钮（约 138px）的位置。
const RIGHT_MARGIN = 160;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(v, hi));
}

function rectContains(r, p) {
  return !!(r && p) && p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

function isRect(r) {
  return !!r && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(r[k])) && r.width > 0 && r.height > 0;
}

// ---------------------------------------------------------------- 形态

function initialState(now, { show = true } = {}) {
  return { mode: 'intro', introUntil: now + INTRO_MS, hoverSince: 0, leaveSince: 0, stayHidden: !show };
}

/** 新会话接入：不管是否隐藏都重新完整显示 3 秒（让本机用户知道又有人连进来了），之后回到原来的状态 */
function onNewSession(st, now) {
  return { ...st, mode: 'intro', introUntil: now + INTRO_MS, hoverSince: 0, leaveSince: 0 };
}

/** 用户点「隐藏」：本次远控期间不再显示（新会话接入时仍完整显示 3 秒） */
function hide(st) {
  return { ...st, mode: 'hidden', hoverSince: 0, leaveSince: 0, stayHidden: true };
}

/** 托盘 / 菜单栏点「显示提示条」：完整显示 3 秒方便找到，之后缩成小标签 */
function show(st, now) {
  return { ...st, mode: 'intro', introUntil: now + INTRO_MS, hoverSince: 0, leaveSince: 0, stayHidden: false };
}

/** 会话进行中改了设置「显示顶部提示条」 */
function applySetting(st, showSetting) {
  if (showSetting) return st.mode === 'hidden' ? { ...st, mode: 'mini', stayHidden: false } : { ...st, stayHidden: false };
  if (st.mode === 'intro') return { ...st, stayHidden: true };
  return { ...st, mode: 'hidden', hoverSince: 0, leaveSince: 0, stayHidden: true };
}

/**
 * 定时轮询一次（主进程每 POLL_MS 读鼠标位置）。
 * @param inside 鼠标是否在悬浮条窗口内
 */
function tick(st, now, inside) {
  switch (st.mode) {
    case 'intro':
      if (now < st.introUntil) return st;
      // 3 秒到了：鼠标正停在上面就当作展开状态，离开后再缩
      if (inside) return { ...st, mode: 'full', leaveSince: 0 };
      return { ...st, mode: st.stayHidden ? 'hidden' : 'mini', hoverSince: 0, leaveSince: 0 };
    case 'mini':
      if (!inside) return st.hoverSince ? { ...st, hoverSince: 0 } : st;
      if (!st.hoverSince) return { ...st, hoverSince: now };
      if (now - st.hoverSince >= HOVER_MS) return { ...st, mode: 'full', hoverSince: 0, leaveSince: 0 };
      return st;
    case 'full':
      if (inside) return st.leaveSince ? { ...st, leaveSince: 0 } : st;
      if (!st.leaveSince) return { ...st, leaveSince: now };
      if (now - st.leaveSince >= LEAVE_MS) return { ...st, mode: st.stayHidden ? 'hidden' : 'mini', hoverSince: 0, leaveSince: 0 };
      return st;
    default:
      return st;
  }
}

/** 窗口该怎么呈现：visible 是否显示，expanded 是否完整条，opacity，clickThrough 鼠标是否穿透 */
function view(st) {
  if (st.mode === 'hidden') return { visible: false, expanded: false, opacity: 1, clickThrough: true };
  if (st.mode === 'mini') {
    return { visible: true, expanded: false, opacity: st.hoverSince ? 1 : MINI_OPACITY, clickThrough: true };
  }
  return { visible: true, expanded: true, opacity: 1, clickThrough: false };
}

// ---------------------------------------------------------------- 位置

/** 锚点：{cx, y, side}。cx 是小标签的水平中心，side 为 left/right 表示贴边 */
function defaultAnchor(wa) {
  const right = wa.x + wa.width - Math.min(RIGHT_MARGIN, Math.max(0, (wa.width - MINI_W) / 2));
  return { cx: right - MINI_W / 2, y: wa.y + TOP_GAP, side: 'center' };
}

function miniWidth(count) {
  return count > 1 ? MINI_W_MULTI : MINI_W;
}

function fullWidth(measured, wa) {
  const w = Number(measured) > 0 ? Math.ceil(Number(measured)) + TOP_GAP * 2 + 2 : FULL_W;
  return clamp(Math.min(w, FULL_MAX_W, wa.width), Math.min(FULL_MIN_W, wa.width), FULL_MAX_W);
}

/**
 * 按锚点算窗口位置。贴边时靠边；不贴边时按小标签在屏幕的哪一段决定往哪边展开：
 * 右三分之一往左展开（右边缘不动），左三分之一往右展开，中间以小标签为中心——展开时尽量不盖住小标签之外更多的地方，也不越出屏幕。
 */
function boundsFor(anchor, wa, width, height) {
  width = Math.min(width, wa.width);
  height = Math.min(height, wa.height);
  let x;
  if (anchor.side === 'left') x = wa.x;
  else if (anchor.side === 'right') x = wa.x + wa.width - width;
  else {
    const rel = (anchor.cx - wa.x) / wa.width;
    if (rel > 2 / 3) x = anchor.cx + MINI_W / 2 - width;
    else if (rel < 1 / 3) x = anchor.cx - MINI_W / 2;
    else x = anchor.cx - width / 2;
  }
  x = clamp(Math.round(x), wa.x, wa.x + wa.width - width);
  const y = clamp(Math.round(anchor.y), wa.y, wa.y + wa.height - height);
  return { x, y, width, height };
}

/** 拖动停下后：窗口当前位置 b 换算成锚点；离左/右边缘 SNAP_PX 以内就贴边 */
function anchorFromBounds(b, wa, expanded) {
  let side = 'center';
  if (b.x - wa.x <= SNAP_PX) side = 'left';
  else if (wa.x + wa.width - (b.x + b.width) <= SNAP_PX) side = 'right';
  let cx;
  if (!expanded) cx = b.x + b.width / 2;
  else {
    // 完整条按展开规则反推小标签中心，保证缩回后小标签就在拖到的那一侧
    const rel = (b.x + b.width / 2 - wa.x) / wa.width;
    if (rel > 2 / 3) cx = b.x + b.width - MINI_W / 2;
    else if (rel < 1 / 3) cx = b.x + MINI_W / 2;
    else cx = b.x + b.width / 2;
  }
  return { cx: Math.round(cx), y: Math.round(b.y), side };
}

// ---------------------------------------------------------------- 记住位置（store: overlayPos）

/** 存到配置里的位置：锚点 + 当时所在显示器的范围（换了显示器 / 分辨率就作废） */
function toSaved(anchor, displayBounds) {
  return {
    cx: Math.round(anchor.cx),
    y: Math.round(anchor.y),
    side: anchor.side,
    display: { x: displayBounds.x, y: displayBounds.y, width: displayBounds.width, height: displayBounds.height },
  };
}

/** 校验配置文件里的 overlayPos，不合法返回 null */
function sanitizeSaved(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (!Number.isFinite(v.cx) || !Number.isFinite(v.y) || !['left', 'right', 'center'].includes(v.side)) return null;
  if (!isRect(v.display)) return null;
  const d = v.display;
  return {
    cx: Math.round(v.cx),
    y: Math.round(v.y),
    side: v.side,
    display: { x: Math.round(d.x), y: Math.round(d.y), width: Math.round(d.width), height: Math.round(d.height) },
  };
}

/**
 * 下次会话恢复位置：找范围完全相同的显示器，且位置仍在它的工作区里，才沿用；否则回到主显示器的默认位置。
 * @param displays [{bounds, workArea}]（electron screen.getAllDisplays()）
 * @param primary 主显示器
 */
function restoreAnchor(saved, displays, primary) {
  const s = sanitizeSaved(saved);
  if (s) {
    const d = (displays || []).find((x) => x && isRect(x.bounds) &&
      x.bounds.x === s.display.x && x.bounds.y === s.display.y && x.bounds.width === s.display.width && x.bounds.height === s.display.height);
    // 范围没变就沿用（任务栏 / 程序坞换了位置时工作区会变，boundsFor 会把它挪回工作区内）
    if (d && rectContains(d.bounds, { x: s.cx, y: s.y })) {
      return { anchor: { cx: s.cx, y: s.y, side: s.side }, restored: true };
    }
  }
  return { anchor: defaultAnchor(primary.workArea), restored: false };
}

module.exports = {
  MINI_W, MINI_W_MULTI, MINI_H, FULL_W, FULL_MIN_W, FULL_MAX_W, FULL_H, TOP_GAP,
  INTRO_MS, HOVER_MS, LEAVE_MS, SNAP_PX, MINI_OPACITY, RIGHT_MARGIN,
  rectContains, initialState, onNewSession, hide, show, applySetting, tick, view,
  defaultAnchor, miniWidth, fullWidth, boundsFor, anchorFromBounds, toSaved, sanitizeSaved, restoreAnchor,
};
