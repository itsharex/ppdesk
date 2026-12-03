'use strict';

/**
 * 渲染进程权限的纯函数判断（main.js 的 setPermissionRequestHandler / setPermissionCheckHandler 调用），便于单元测试。
 *
 * 为什么控制端也要「检查」时放行摄像头：
 * Chromium 收集 ICE 候选时（FilteringNetworkManager）先查页面有没有摄像头 / 麦克风权限，
 * 没有就只用「默认路由」那块网卡的地址。开着 Clash 等代理的 TUN 模式（auto-route）时，默认路由指向 utun（198.18.0.1），
 * 控制端于是只有 198.18 和 IPv6 的 host 候选、没有真实局域网地址（en0 192.168.x），同一局域网也只能绕公网（RTT 90ms+）。
 * 被控端要抓屏，本来就有权限，所以不受影响。
 * 2026-12-03 本机实测（Electron 45，Clash Verge TUN 开着）：检查时放行 → 收集到 192.168.1.246 / 198.18.0.1 / IPv6 三个；
 * 不放行 → 只有 198.18.0.1 / IPv6；field trial WebRTC-LocalIPPermissionCheck/Disabled/ 无效。
 * 只对「检查」放行，而且只放行视频：真正的 getUserMedia 走 request，控制端照旧一律拒绝（见 allowRequest），
 * 拿不到摄像头。
 */

/**
 * 请求权限（getUserMedia 等真正弹 / 用设备的操作）。
 * @param {string} permission
 * @param {{role: string|null, page: string|null, mediaTypes?: string[]}} ctx
 *   role：会话管理器里的窗口角色（host / viewer / null）；page：URL 对应的本应用页面名（isOwnPage 判断后传入，非本应用为 null）
 */
function allowRequest(permission, ctx) {
  const role = ctx && ctx.role;
  const page = ctx && ctx.page;
  if (permission === 'media' || permission === 'display-capture') {
    // 只放行本应用 host 页面，且只要视频（桌面采集；新版 Electron 对 chromeMediaSource:'desktop' 报的是 display-capture）
    if (role !== 'host' || page !== 'host') return false;
    const types = (ctx && ctx.mediaTypes) || [];
    return !types.includes('audio');
  }
  if (permission === 'fullscreen') return role === 'viewer' && page === 'viewer';
  if (permission === 'clipboard-sanitized-write') return !!page;
  return false;
}

/**
 * 检查权限（只问「有没有」，不会打开设备）。
 * @param {string} permission
 * @param {{role: string|null, page: string|null, mediaType?: string}} ctx  mediaType：'video' / 'audio' / 未知
 */
function allowCheck(permission, ctx) {
  const mediaType = ctx && ctx.mediaType;
  if (permission === 'media' || permission === 'display-capture') {
    // 控制端：让 Chromium 收集所有网卡的 ICE 候选（见文件头）；只放行视频检查
    if (permission === 'media' && mediaType === 'video' && ctx.role === 'viewer' && ctx.page === 'viewer') return true;
    return allowRequest(permission, { role: ctx.role, page: ctx.page, mediaTypes: mediaType ? [mediaType] : ['video'] });
  }
  return allowRequest(permission, ctx);
}

module.exports = { allowRequest, allowCheck };
