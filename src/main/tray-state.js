'use strict';
// 托盘 / 菜单栏图标的「远控中」状态（纯函数，不依赖 electron，见 test/unit/tray-state.test.js）。
// 被远程控制时：图标右下角加圆点（Windows 红点；mac 模板图标随菜单栏明暗变色，所以是同色圆点 + 标题「远控中」），
// 提示文字写明谁在控制；菜单顶部列出正在控制本机的设备，并有「显示提示条」「断开所有远控」。

function formatId(id) {
  return id ? String(id).replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3') : '';
}

function who(s) {
  const name = s.peerName ? String(s.peerName).slice(0, 24) : '';
  return `设备 ${formatId(s.peerId) || '未知'}${name ? `（${name}）` : ''}`;
}

/** @param state main.js buildState() */
function trayInfo(state) {
  const all = Array.isArray(state.activeSessions) ? state.activeSessions : [];
  const hosts = all.filter((s) => s && s.role === 'host');
  const remote = hosts.length > 0;
  let tooltip;
  if (remote) {
    tooltip = hosts.length === 1
      ? `PP远程 · 远控中：${who(hosts[0])} 正在远程控制本机`
      : `PP远程 · 远控中：${hosts.length} 台设备正在远程控制本机`;
  } else {
    tooltip = `PP远程${state.online ? '' : '（离线）'}${all.length ? ` · ${all.length} 个会话进行中` : ''}`;
  }
  return {
    remote,
    tooltip: tooltip.slice(0, 120), // Windows 托盘提示最多 127 个字符
    title: remote ? '远控中' : '', // 只在 mac 菜单栏显示
    hostLines: hosts.map((s) => `● ${who(s)} 正在远程控制本机`),
  };
}

/**
 * 悬浮条隐藏时的系统通知：PP远程 仍在被远程控制，去哪里找图标重新显示 / 断开。
 * @param state main.js buildState()（不在远控中时不发）
 * @param platform process.platform
 * @param why 'user' 点了「隐藏」/ 'setting' 设置关了顶部提示条
 */
function hiddenNotice(state, { platform, why } = {}) {
  const info = trayInfo(state || {});
  if (!info.remote) return null;
  const hosts = (state.activeSessions || []).filter((s) => s && s.role === 'host');
  const whoText = hosts.length === 1 ? `${who(hosts[0])} 仍在远程控制本机` : `${hosts.length} 台设备仍在远程控制本机`;
  const where = platform === 'darwin'
    ? '菜单栏的 PP远程 图标（显示「远控中」）'
    : '任务栏右下角托盘的 PP远程 图标（带红点；看不到时点「^」展开）';
  const reason = why === 'setting' ? '按设置，顶部提示条已自动隐藏' : '顶部提示条已隐藏';
  return {
    title: 'PP远程 · 远控中',
    body: `${whoText}。${reason}，可在${where}的菜单里重新显示提示条或断开。`,
  };
}

/**
 * 在 BGRA 位图（w×h，预乘透明度，即 Electron nativeImage toBitmap / createFromBitmap 的格式）右下角画一个圆点，
 * 外面清出一圈透明边隔开原图标。
 * template=true（mac 模板图标）只用透明度，点画成黑色；否则画红点。
 */
function drawBadge(buf, w, h, { template = false } = {}) {
  const r = Math.max(2.5, w * 0.22);
  const cx = w - r - Math.max(0.5, w / 32);
  const cy = h - r - Math.max(0.5, h / 32);
  const ring = r + Math.max(1, w / 16);
  const [R, G, B] = template ? [0, 0, 0] : [0xff, 0x3b, 0x30];
  const N = 4; // 每像素 4×4 采样做抗锯齿
  for (let y = Math.floor(cy - ring - 1); y <= Math.ceil(cy + ring + 1); y++) {
    for (let x = Math.floor(cx - ring - 1); x <= Math.ceil(cx + ring + 1); x++) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      let inDot = 0;
      let inRing = 0;
      for (let sy = 0; sy < N; sy++) {
        for (let sx = 0; sx < N; sx++) {
          const d = Math.hypot(x + (sx + 0.5) / N - cx, y + (sy + 0.5) / N - cy);
          if (d <= r) inDot++;
          else if (d <= ring) inRing++;
        }
      }
      const i = (y * w + x) * 4;
      const dot = inDot / (N * N);
      const gap = inRing / (N * N);
      if (!dot && !gap) continue;
      // 预乘透明度下的叠加：原图标按没被圆点、透明边覆盖的比例保留，再加上圆点
      const keep = 1 - dot - gap;
      buf[i] = Math.round(buf[i] * keep + B * dot);
      buf[i + 1] = Math.round(buf[i + 1] * keep + G * dot);
      buf[i + 2] = Math.round(buf[i + 2] * keep + R * dot);
      buf[i + 3] = Math.round(buf[i + 3] * keep + 255 * dot);
    }
  }
  return buf;
}

module.exports = { trayInfo, drawBadge, formatId, hiddenNotice };
