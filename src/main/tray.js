'use strict';
// 托盘 / 菜单栏图标。
// 图标优先用 build/ 下的 png（mac: trayTemplate.png，其它: tray.png），不存在时用代码生成的位图。
const fs = require('fs');
const path = require('path');
const { Tray, Menu, nativeImage, clipboard } = require('electron');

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

function formatId(id) {
  return id ? String(id).replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3') : '';
}

/**
 * @param {object} opts
 *  showMain(), setAllowRemote(bool), quit()
 * @returns {{update(state): void, destroy(): void}}
 */
function createTray(opts) {
  const tray = new Tray(createIcon());
  tray.setToolTip('PP远程');
  let last = null;

  function update(state) {
    if (tray.isDestroyed()) return;
    last = state;
    const idText = state.deviceId ? `本机 ID：${formatId(state.deviceId)}（点击复制）` : '本机 ID：连接服务器中…';
    const menu = Menu.buildFromTemplate([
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
    ]);
    tray.setContextMenu(menu);
    const n = state.activeSessions ? state.activeSessions.length : 0;
    tray.setToolTip(`PP远程${state.online ? '' : '（离线）'}${n ? ` · ${n} 个会话进行中` : ''}`);
  }

  if (!IS_MAC) {
    tray.on('click', () => opts.showMain());
  }

  return {
    update,
    destroy: () => {
      try { tray.destroy(); } catch (_) { /* ignore */ }
    },
  };
}

module.exports = { createTray, drawIcon, createIcon };
