'use strict';
// 托盘 / 菜单栏图标。
// 图标优先用 build/ 下的 png（mac: trayTemplate.png，其它: tray.png），不存在时用代码生成的位图。
// 被远程控制时换成带圆点的「远控中」图标（mac 菜单栏另显示「远控中」字样），菜单里能显示提示条、断开所有远控（见 tray-state.js）。
const fs = require('fs');
const path = require('path');
const { Tray, Menu, nativeImage, clipboard, Notification } = require('electron');
const { trayInfo, drawBadge, hiddenNotice } = require('./tray-state');
const devflags = require('./devflags');

const BUILD_DIR = path.join(__dirname, '..', '..', 'build');
const IS_MAC = process.platform === 'darwin';

/** 生成 size×size 的 BGRA 位图：一台显示器 + 底座的简易图标 */
function drawIcon(size, color) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size / 16;
  const [r, g, b] = color;
  const set = (x, y, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    buf[i] = b;
    buf[i + 1] = g;
    buf[i + 2] = r;
    buf[i + 3] = Math.max(buf[i + 3], a);
  };
  const inRect = (px, py, x0, y0, x1, y1) => px >= x0 && px < x1 && py >= y0 && py < y1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 以 16 网格坐标采样像素中心
      const gx = (x + 0.5) / s;
      const gy = (y + 0.5) / s;
      const outer = inRect(gx, gy, 1, 2, 15, 12);
      const inner = inRect(gx, gy, 2, 3, 14, 11);
      const stand = inRect(gx, gy, 7, 12, 9, 13.5);
      const base = inRect(gx, gy, 4.5, 13.5, 11.5, 14.8);
      // 屏幕里的“连接”箭头 →
      const arrowBar = inRect(gx, gy, 5, 6.3, 10, 7.7);
      const arrowHead = gx >= 9 && gx < 11.5 && Math.abs(gy - 7) <= (11.5 - gx) * 0.9;
      if ((outer && !inner) || stand || base || arrowBar || arrowHead) set(x, y, 255);
    }
  }
  return buf;
}

function createIcon() {
  const file = path.join(BUILD_DIR, IS_MAC ? 'trayTemplate.png' : 'tray.png');
  try {
    if (fs.existsSync(file)) {
      const img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) {
        if (IS_MAC) img.setTemplateImage(true);
        return img;
      }
    }
  } catch (_) { /* 使用生成图标 */ }

  const color = IS_MAC ? [0, 0, 0] : [0x1f, 0x6f, 0xff];
  const img = nativeImage.createFromBitmap(drawIcon(16, color), { width: 16, height: 16, scaleFactor: 1 });
  img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: drawIcon(32, color) });
  if (IS_MAC) img.setTemplateImage(true);
  return img;
}

/** 「远控中」图标：在普通图标每个分辨率的位图右下角加圆点 */
function createRemoteIcon(base) {
  const src = base || createIcon();
  const size = src.getSize();
  let out = null;
  for (const scaleFactor of [1, 2]) {
    const buf = Buffer.from(src.toBitmap({ scaleFactor }));
    const w = Math.round(size.width * scaleFactor);
    const h = Math.round(size.height * scaleFactor);
    if (!w || !h || buf.length !== w * h * 4) continue;
    drawBadge(buf, w, h, { template: IS_MAC });
    if (!out) out = nativeImage.createFromBitmap(buf, { width: w, height: h, scaleFactor });
    else out.addRepresentation({ scaleFactor, width: w, height: h, buffer: buf });
  }
  if (!out) return src;
  if (IS_MAC) out.setTemplateImage(true);
  return out;
}

function formatId(id) {
  return id ? String(id).replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3') : '';
}

// 测试用（e2e 经 process.mainModule.require 读取 / 点击菜单），渲染进程碰不到
let debugLast = null;
const debugNotices = []; // 发过的「提示条已隐藏」通知（标题 + 内容）

/**
 * @param {object} opts
 *  showMain(), setAllowRemote(bool), quit(), showOverlay(), disconnectAllHosts()
 * @returns {{update(state): void, destroy(): void}}
 */
function createTray(opts) {
  const icon = createIcon();
  let remoteIcon = null;
  const tray = new Tray(icon);
  tray.setToolTip('PP远程');
  let last = null;
  let lastRemote = false;

  function update(state) {
    if (tray.isDestroyed()) return;
    last = state;
    const info = trayInfo(state);
    const idText = state.deviceId ? `本机 ID：${formatId(state.deviceId)}（点击复制）` : '本机 ID：连接服务器中…';
    const remoteItems = info.remote ? [
      ...info.hostLines.map((label) => ({ label, enabled: false })),
      { label: '显示提示条', click: () => opts.showOverlay && opts.showOverlay() },
      { label: '断开所有远控', click: () => opts.disconnectAllHosts && opts.disconnectAllHosts() },
      { type: 'separator' },
    ] : [];
    const template = [
      ...remoteItems,
      { label: '显示主窗口', click: () => opts.showMain() },
      { type: 'separator' },
      {
        label: idText,
        enabled: !!state.deviceId,
        click: () => {
          if (last && last.deviceId) clipboard.writeText(last.deviceId);
        },
      },
      {
        label: '允许远程协助',
        type: 'checkbox',
        checked: !!state.allowRemote,
        click: (item) => opts.setAllowRemote(item.checked),
      },
      ...(process.platform === 'win32' && opts.rdpToConsole ? [
        { type: 'separator' },
        { label: '断开远程桌面（保持可被远控）', click: () => opts.rdpToConsole() },
      ] : []),
      { type: 'separator' },
      { label: '退出PP远程', click: () => opts.quit() },
    ];
    const menu = Menu.buildFromTemplate(template);
    tray.setContextMenu(menu);
    tray.setToolTip(info.tooltip);
    if (info.remote !== lastRemote) {
      lastRemote = info.remote;
      try {
        if (info.remote && !remoteIcon) remoteIcon = createRemoteIcon(icon);
        tray.setImage(info.remote ? remoteIcon : icon);
      } catch (_) { /* 换图标失败时仍有提示文字和菜单 */ }
      if (IS_MAC) tray.setTitle(info.title);
    }
    debugLast = { remote: info.remote, tooltip: info.tooltip, title: IS_MAC ? tray.getTitle() : info.title, menu, template };
  }

  if (!IS_MAC) {
    tray.on('click', () => opts.showMain());
  }

  /**
   * 悬浮条刚被隐藏：发一条系统通知，告诉本机用户 PP远程 仍在被远程控制、去哪里找图标。
   * Windows 新装程序的托盘图标默认收在任务栏「^」里看不见；mac 菜单栏项目多时可能被刘海挡住。
   */
  function notifyOverlayHidden(why) {
    if (tray.isDestroyed()) return;
    const n = hiddenNotice(last || {}, { platform: process.platform, why });
    if (!n) return;
    debugNotices.push(n);
    if (debugNotices.length > 20) debugNotices.shift();
    if (devflags.NO_NOTIFY) return; // e2e：不在用户屏幕上弹真的通知
    try {
      if (process.platform === 'win32') {
        // 托盘气泡（Windows 10/11 显示为系统通知，从托盘图标所在处弹出）
        tray.displayBalloon({ iconType: 'warning', title: n.title, content: n.body, noSound: false, respectQuietTime: false });
      } else if (Notification.isSupported()) {
        const note = new Notification({ title: n.title, body: n.body });
        note.on('click', () => opts.showOverlay && opts.showOverlay());
        note.show();
      }
    } catch (_) { /* 通知发不出时仍有图标和菜单 */ }
  }

  if (process.platform === 'win32') {
    tray.on('balloon-click', () => opts.showOverlay && opts.showOverlay());
  }

  return {
    update,
    notifyOverlayHidden,
    alive: () => !tray.isDestroyed(),
    destroy: () => {
      try { tray.destroy(); } catch (_) { /* ignore */ }
    },
  };
}

/** 测试用：当前托盘状态（菜单项文字、是否远控中） */
function debugSnapshot() {
  if (!debugLast) return null;
  return {
    remote: debugLast.remote,
    tooltip: debugLast.tooltip,
    title: debugLast.title,
    notices: debugNotices.slice(),
    items: debugLast.template.filter((t) => t.label).map((t) => ({ label: t.label, enabled: t.enabled !== false })),
  };
}

/** 测试用：点托盘菜单里以 prefix 开头的那一项 */
function debugClick(prefix) {
  const item = debugLast && debugLast.template.find((t) => t.label && t.label.startsWith(prefix) && typeof t.click === 'function');
  if (!item) return false;
  item.click();
  return true;
}

module.exports = { createTray, drawIcon, createIcon, createRemoteIcon, debugSnapshot, debugClick };
