'use strict';
// 显示器枚举：desktopCapturer 源与 screen.getAllDisplays() 按 display_id 对应。
const { desktopCapturer, screen } = require('electron');

const FAKE = require('./devflags').FAKE_SCREEN;
const FAKE_DISPLAY = Object.freeze({
  id: 'fake-1',
  name: 'Fake Display',
  width: 1280,
  height: 720,
  primary: true,
  sourceId: 'fake',
});

// 假屏幕的当前尺寸（PPDESK_FAKE_RESOLUTION 的 mock 改分辨率时会改它，用来测试抓屏自动适配）
const fakeSize = { width: 1280, height: 720 };
function setFakeSize(width, height) {
  fakeSize.width = width;
  fakeSize.height = height;
}

function isFakeScreen() {
  return FAKE;
}

function physicalSize(d) {
  const sf = d.scaleFactor || 1;
  return {
    width: Math.round(d.size.width * sf),
    height: Math.round(d.size.height * sf),
  };
}

/**
 * @returns {Promise<Array<{id,name,width,height,primary,sourceId,scaleFactor,bounds}>>}
 */
async function getDisplaysOnce() {
  if (FAKE) {
    return [Object.assign({}, FAKE_DISPLAY, fakeSize, { scaleFactor: 1, bounds: { x: 0, y: 0, width: fakeSize.width, height: fakeSize.height } })];
  }

  const all = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  } catch (e) {
    console.warn('[displays] desktopCapturer.getSources 失败：', e.message);
  }

  const used = new Set();
  const result = [];
  all.forEach((d, idx) => {
    let src = sources.find((s) => s.display_id && String(s.display_id) === String(d.id));
    if (!src) {
      // 部分平台 display_id 为空：按顺序兜底
      if (sources[idx] && !sources[idx].display_id && !used.has(sources[idx].id)) src = sources[idx];
      else src = sources.find((s) => !s.display_id && !used.has(s.id)) || null;
    }
    if (src) used.add(src.id);
    const size = physicalSize(d);
    const primary = d.id === primaryId;
    result.push({
      id: String(d.id),
      name: (d.label && d.label.trim()) || (src && src.name) || `显示器 ${idx + 1}`,
      width: size.width,
      height: size.height,
      primary,
      sourceId: src ? src.id : null,
      scaleFactor: d.scaleFactor || 1,
      bounds: Object.assign({}, d.bounds),
    });
  });
  console.log('[displays] 显示器', all.length, '个，采集源', sources.length, '个：', JSON.stringify(sources.map((s) => ({ id: s.id, display_id: s.display_id, name: s.name }))), '→ 可用', result.filter((r) => r.sourceId).length);
  // 主显示器排在最前
  result.sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0));
  return result.filter((r) => r.sourceId);
}

/**
 * 按 id 找 Electron Display（输入注入用）。找不到返回主显示器。
 * FAKE 模式下返回 1280x720 的虚拟显示器。
 */
function findDisplay(displayId) {
  if (FAKE) {
    return { id: 'fake-1', bounds: { x: 0, y: 0, width: fakeSize.width, height: fakeSize.height }, scaleFactor: 1, fake: true };
  }
  const all = screen.getAllDisplays();
  if (displayId !== undefined && displayId !== null) {
    const d = all.find((x) => String(x.id) === String(displayId));
    if (d) return d;
  }
  return screen.getPrimaryDisplay();
}

/**
 * 本机光标在某个显示器上的位置（0..1，相对显示器左上角），不在该显示器上时返回 null。
 * getCursorScreenPoint 与 display.bounds 都是 DIP 坐标（Windows 缩放 150% 时也一致）。
 */
function cursorOnDisplay(displayId) {
  const d = findDisplay(displayId);
  const p = screen.getCursorScreenPoint();
  const b = d.bounds;
  if (!p || !b || !b.width || !b.height) return null;
  const x = (p.x - b.x) / b.width;
  const y = (p.y - b.y) / b.height;
  if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return null;
  return { x, y };
}

/**
 * Windows 上抓不到屏幕时，多半是远程桌面断开了（Windows 不再渲染这个会话）：
 * 自动把会话切回本机显示器，再试一次。
 */
async function getDisplays() {
  const list = await getDisplaysOnce();
  if (list.length || process.platform !== 'win32' || isFakeScreen()) return list;
  let switched = false;
  try { switched = await require('./rdp').ensureDesktop(); } catch (_) { /* ignore */ }
  console.log('[displays] 没有可抓的屏幕，尝试把远程桌面会话切回本机显示器：', switched ? '已切换' : '未切换');
  if (!switched) return list;
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const again = await getDisplaysOnce();
    if (again.length) return again;
  }
  return [];
}

module.exports = { getDisplays, findDisplay, cursorOnDisplay, isFakeScreen, setFakeSize, FAKE_DISPLAY };
