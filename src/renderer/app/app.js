/* PP远程 主窗口渲染进程脚本
 * 只通过 window.ppdesk（app-preload）与主进程通信。
 * 在普通浏览器中直接打开 index.html 时，注入内存 mock 便于预览和截图。
 * 预览参数：?platform=mac|win|linux  ?allow=1  ?offline=1  ?empty=1  ?perm=denied  ?sessions=1  ?page=all|fav|local
 */
(function () {
  'use strict';

  /* ======================= 图标（内联 SVG） ======================= */
  const S = (body, extra) => '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"' + (extra || '') + '>' + body + '</svg>';
  const F = (body) => '<svg class="ic" viewBox="0 0 24 24" fill="currentColor">' + body + '</svg>';
  const ICONS = {
    logo: '<svg class="ic" viewBox="0 0 128 128"><defs><linearGradient id="pplPlate" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2A2D37"/><stop offset="1" stop-color="#101217"/></linearGradient><linearGradient id="pplGold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFE14D"/><stop offset="1" stop-color="#FFC400"/></linearGradient></defs><rect x="4" y="4" width="120" height="120" rx="27" fill="url(#pplPlate)"/><g transform="translate(27.65 27.65) scale(1.398)"><path fill="#fff" fill-rule="evenodd" d="M0 9A9 9 0 0 1 9 0H24A12 12 0 0 1 24 24H12V52H9A9 9 0 0 1 0 43ZM12 8H24A4 4 0 0 1 24 16H12Z"/><path fill="url(#pplGold)" transform="rotate(180 26 26)" d="M0 9A9 9 0 0 1 9 0H24A12 12 0 0 1 24 24H12V52H9A9 9 0 0 1 0 43Z"/></g></svg>',
    chevronDown: S('<path d="M6 9l6 6 6-6"/>'),
    chevronRight: S('<path d="M9 6l6 6-6 6"/>'),
    updown: S('<path d="M8 9l4-4 4 4M8 15l4 4 4-4"/>'),
    devices: S('<rect x="2.5" y="4" width="13" height="10" rx="1.8"/><path d="M6 18h6"/><rect x="17" y="8" width="4.5" height="11" rx="1.2"/>'),
    assist: S('<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8 20h8M12 16.5V20"/><path d="M9.5 10.2l1.8 1.8 3.4-3.6"/>'),
    star: S('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>'),
    starFill: '<svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
    sessions: S('<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8 20h8"/><path d="M10.5 8.3v4.4l3.8-2.2z" fill="currentColor"/>'),
    bell: S('<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>'),
    user: S('<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1.2-3.6 4-5.3 7.5-5.3s6.3 1.7 7.5 5.3"/>'),
    menu: S('<path d="M4.5 7h15M4.5 12h15M4.5 17h15"/>'),
    eye: S('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: S('<path d="M10.6 5.6c.5-.1.9-.1 1.4-.1 6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4M6.6 6.6C4 8.3 2.5 12 2.5 12S6 18.5 12 18.5c1.8 0 3.3-.5 4.6-1.3"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M3.5 3.5l17 17"/>'),
    gear: S('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
    timer: S('<circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.5M9.5 2.5h5"/>'),
    refresh: S('<path d="M20 11a8 8 0 0 0-14.7-4.3L4 8.5"/><path d="M4 4v4.5h4.5"/><path d="M4 13a8 8 0 0 0 14.7 4.3l1.3-1.8"/><path d="M20 20v-4.5h-4.5"/>'),
    lock: S('<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>'),
    shield: S('<path d="M12 3l7.5 3v5.5c0 4.5-3.2 8-7.5 9.5-4.3-1.5-7.5-5-7.5-9.5V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>'),
    check: S('<path d="M5 12.5l4.5 4.5L19 7.5"/>', ' stroke-width="2.2"'),
    checkCircle: S('<circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.8 2.8L16.2 9.6"/>'),
    errorCircle: S('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.3v.2"/>'),
    info: S('<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.7v.2"/>'),
    warn: S('<path d="M10.3 4.2L2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17.2v.2"/>'),
    more: F('<circle cx="5.5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18.5" cy="12" r="1.7"/>'),
    search: S('<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L20 20"/>'),
    close: S('<path d="M6 6l12 12M18 6L6 18"/>'),
    edit: S('<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
    trash: S('<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/><path d="M10 11v5.5M14 11v5.5"/>'),
    copy: S('<rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5.5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>'),
    link: S('<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>'),
    power: S('<path d="M12 3.5v8"/><path d="M6.6 6.8a7.5 7.5 0 1 0 10.8 0"/>'),
    settings: S('<path d="M4 6.5h9M17 6.5h3M4 12h3M11 12h9M4 17.5h11M19 17.5h1"/><circle cx="15" cy="6.5" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17.5" r="2"/>'),
    arrowIn: S('<path d="M14 4h4.5a1.5 1.5 0 0 1 1.5 1.5v13a1.5 1.5 0 0 1-1.5 1.5H14"/><path d="M4 12h11M11 8l4 4-4 4"/>'),
    arrowOut: S('<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8 20h8"/><path d="M10 12.5l4-4M10.5 8.5H14V12"/>'),
    mac: F('<path d="M16.37 12.6c-.02-2.1 1.72-3.12 1.8-3.17-.98-1.43-2.5-1.63-3.04-1.65-1.29-.13-2.52.76-3.18.76-.66 0-1.67-.74-2.75-.72-1.41.02-2.72.82-3.45 2.09-1.47 2.55-.38 6.33 1.06 8.4.7 1.01 1.53 2.15 2.63 2.11 1.06-.04 1.46-.68 2.73-.68 1.28 0 1.64.68 2.75.66 1.14-.02 1.86-1.03 2.55-2.05.8-1.17 1.13-2.31 1.15-2.37-.03-.01-2.21-.85-2.25-3.38zM14.3 6.43c.58-.71.98-1.69.87-2.67-.84.03-1.86.56-2.46 1.27-.54.62-1.01 1.62-.89 2.58.94.07 1.9-.48 2.48-1.18z"/>'),
    win: F('<path d="M3 5.4l7.4-1v7.1H3zM11.3 4.3L21 3v8.5h-9.7zM3 12.4h7.4v7.2L3 18.6zM11.3 12.4H21V21l-9.7-1.3z"/>'),
    linux: S('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M7 9l2.5 2L7 13M12 13h4M9 20h6"/>'),
    emptyDevices: '<svg viewBox="0 0 120 96" fill="none"><ellipse cx="60" cy="86" rx="44" ry="5" fill="#f0f0f3"/><rect x="18" y="14" width="62" height="44" rx="6" fill="#fff" stroke="#d2d2d7" stroke-width="2"/><rect x="24" y="20" width="50" height="32" rx="3" fill="#f5f5f7"/><path d="M38 66h22M49 58v8" stroke="#d2d2d7" stroke-width="2" stroke-linecap="round"/><rect x="66" y="34" width="38" height="28" rx="5" fill="#e8f0ff" stroke="#1f6fff" stroke-width="2"/><path d="M78 72h14M85 62v10" stroke="#1f6fff" stroke-width="2" stroke-linecap="round"/><path d="M78 48h14" stroke="#1f6fff" stroke-width="2" stroke-linecap="round" stroke-dasharray="2 4"/></svg>',
    emptyStar: '<svg viewBox="0 0 120 96" fill="none"><ellipse cx="60" cy="86" rx="40" ry="5" fill="#f0f0f3"/><path d="M60 12l11 22.3 24.6 3.6-17.8 17.3 4.2 24.5L60 68.1 38 79.7l4.2-24.5-17.8-17.3L49 34.3z" fill="#fff6dc" stroke="#ffb800" stroke-width="2.4" stroke-linejoin="round"/><circle cx="96" cy="18" r="3" fill="#ffd666"/><circle cx="22" cy="26" r="2" fill="#ffd666"/></svg>',
    emptySearch: '<svg viewBox="0 0 120 96" fill="none"><ellipse cx="60" cy="86" rx="40" ry="5" fill="#f0f0f3"/><circle cx="54" cy="42" r="24" fill="#f5f5f7" stroke="#d2d2d7" stroke-width="2.4"/><path d="M71 59l16 16" stroke="#d2d2d7" stroke-width="5" stroke-linecap="round"/><path d="M46 42h16" stroke="#aeaeb2" stroke-width="2.4" stroke-linecap="round"/></svg>'
  };

  function ic(name) { return ICONS[name] || ''; }
  function platIcon(p) { return p === 'mac' ? ICONS.mac : p === 'win' ? ICONS.win : ICONS.linux; }
  function platName(p) { return p === 'mac' ? 'macOS' : p === 'win' ? 'Windows' : p === 'linux' ? 'Linux' : '未知系统'; }

  /* ======================= 浏览器预览 mock ======================= */
  function createMock() {
    const qs = new URLSearchParams(location.search);
    const ua = navigator.userAgent || '';
    const platform = qs.get('platform') || (/Mac/i.test(ua) ? 'mac' : /Win/i.test(ua) ? 'win' : 'linux');
    const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const genCode = () => { let s = ''; for (let i = 0; i < 8; i++) s += CHARS[Math.floor(Math.random() * CHARS.length)]; return s; };
    const now = Date.now();
    const H = 3600e3;
    let fixedPassword = '';
    let screenPerm = qs.get('perm') === 'denied' ? 'denied' : 'granted';
    let accessPerm = qs.get('perm') !== 'denied';
    const state = {
      deviceId: null,
      deviceName: platform === 'mac' ? 'Scott 的 MacBook Pro' : platform === 'win' ? 'DESKTOP-SCOTT' : 'scott-linux',
      platform,
      online: false,
      serverUrl: 'wss://desk.prompt2app.dev',
      serverSecure: false,
      allowRemote: qs.get('allow') === '1',
      verifyMode: 'temp',
      tempCode: 'LR7BWUPQ',
      hasFixedPassword: false,
      refreshAfterSession: true,
      requireConfirm: false,
      launchAtLogin: false,
      defaultQuality: 'balanced',
      overlayShow: true,
      activeSessions: qs.get('sessions') === '1' ? [
        { connId: 'mock-1', role: 'controller', peerId: '612408337', peerName: '财务部-王会计', startedAt: now - 754e3 },
        { connId: 'mock-2', role: 'host', peerId: '508113920', peerName: 'IT 支持-小李', startedAt: now - 95e3 }
      ] : [],
      version: '0.1.10'
    };
    let devices = qs.get('empty') === '1' ? [] : [
      { id: '612408337', name: 'DESKTOP-WANG', platform: 'win', remark: '财务部-王会计', favorite: true, lastConnectedAt: now - 2 * H, online: true },
      { id: '508113920', name: '李工的 MacBook Air', platform: 'mac', remark: '', favorite: true, lastConnectedAt: now - 26 * H, online: true },
      { id: '730256481', name: 'MEETING-ROOM-3F', platform: 'win', remark: '三楼会议室', favorite: false, lastConnectedAt: now - 3 * 24 * H, online: false },
      { id: '914702366', name: 'home-imac', platform: 'mac', remark: '家里的 iMac', favorite: false, lastConnectedAt: now - 6 * 24 * H, online: null },
      { id: '275019843', name: 'build-server', platform: 'linux', remark: '', favorite: false, lastConnectedAt: now - 20 * 24 * H, online: false }
    ];
    const listeners = new Set();
    const snap = () => JSON.parse(JSON.stringify(state));
    const emit = () => { const s = snap(); listeners.forEach((cb) => cb(s)); };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms || 60));
    if (qs.get('offline') !== '1') setTimeout(() => { state.deviceId = '835948575'; state.online = true; emit(); }, 400);
    else state.deviceId = '835948575';

    return {
      platform,
      __mock: true,
      async getState() { await wait(20); return snap(); },
      onState(cb) { listeners.add(cb); return () => listeners.delete(cb); },
      async setAllowRemote(v) { await wait(); state.allowRemote = !!v; emit(); },
      async setVerifyMode(m) { await wait(); if (['temp', 'fixed', 'both'].includes(m)) state.verifyMode = m; emit(); },
      async refreshTempCode() { await wait(); state.tempCode = genCode(); emit(); },
      async setFixedPassword(pw) {
        await wait();
        if (typeof pw !== 'string') return { ok: false, error: '参数无效' };
        if (pw === '') { fixedPassword = ''; state.hasFixedPassword = false; emit(); return { ok: true }; }
        if (pw.length < 6 || pw.length > 32) return { ok: false, error: '固定密码需为 6-32 位' };
        fixedPassword = pw; state.hasFixedPassword = !!fixedPassword; emit();
        return { ok: true };
      },
      async setSettings(p) {
        await wait();
        ['deviceName', 'refreshAfterSession', 'requireConfirm', 'serverUrl', 'launchAtLogin', 'defaultQuality', 'overlayShow'].forEach((k) => { if (p && k in p) state[k] = p[k]; });
        emit();
      },
      async connect(targetId) {
        await wait(300);
        const id = String(targetId || '').replace(/\s+/g, '');
        if (!/^\d{9}$/.test(id)) return { ok: false, error: '设备 ID 应为 9 位数字' };
        if (id === state.deviceId) return { ok: false, error: '不能连接本机' };
        const d = devices.find((x) => x.id === id);
        if (d) d.lastConnectedAt = Date.now();
        else devices.push({ id, name: '设备 ' + id.slice(0, 3), platform: 'win', remark: '', favorite: false, lastConnectedAt: Date.now(), online: true });
        return { ok: true };
      },
      async getDevices() { await wait(30); return JSON.parse(JSON.stringify(devices)); },
      async setDeviceFavorite(id, v) { await wait(); const d = devices.find((x) => x.id === id); if (d) d.favorite = !!v; },
      async setDeviceRemark(id, r) { await wait(); const d = devices.find((x) => x.id === id); if (d) d.remark = String(r || ''); },
      async removeDevice(id) { await wait(); devices = devices.filter((x) => x.id !== id); },
      async clearDevicePassword(id) { await wait(); const d = devices.find((x) => x.id === id); if (d) d.savedPassword = false; },
      async copyText(t) { try { await navigator.clipboard.writeText(t); } catch (e) { /* 预览环境可能无剪贴板权限 */ } },
      async openExternal(url) { if (/^https:\/\//.test(url)) window.open(url, '_blank', 'noopener'); },
      async checkPermissions() {
        await wait();
        if (platform !== 'mac') return { screen: 'granted', accessibility: true };
        return { screen: screenPerm, accessibility: accessPerm };
      },
      async openPermissionSettings(kind) {
        await wait();
        if (kind === 'screen') screenPerm = 'granted';
        if (kind === 'accessibility') accessPerm = true;
      }
    };
  }

  if (!window.ppdesk) window.ppdesk = createMock();
  const api = window.ppdesk;
  const QS = new URLSearchParams(location.search);

  /* ======================= 工具函数 ======================= */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function el(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
  function fmtId(id) {
    const d = String(id || '').replace(/\D/g, '');
    return d.replace(/(\d{3})(?=\d)/g, '$1 ');
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function relTime(ts) {
    if (!ts) return '从未连接';
    const diff = Date.now() - ts;
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
    if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
    if (diff < 2 * 86400e3) return '昨天';
    if (diff < 30 * 86400e3) return Math.floor(diff / 86400e3) + ' 天前';
    const d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function duration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return pad2(Math.floor(s / 3600)) + ':' + pad2(Math.floor((s % 3600) / 60)) + ':' + pad2(s % 60);
  }
  function deviceTitle(d) { return d.remark || d.name || ('设备 ' + fmtId(d.id)); }
  function errText(r, fallback) { return (r && r.error) ? String(r.error) : fallback; }
  const FAIL = { failed: true };
  /** 调用 API，异常时提示并返回 FAIL */
  async function safe(promise, failMsg) {
    try { return await promise; } catch (e) { console.error(e); toast(failMsg || ('操作失败：' + (e && e.message ? e.message : e)), 'err'); return FAIL; }
  }

  function fillIcons(root) {
    $$('[data-icon]', root).forEach((n) => { if (!n.firstElementChild) n.innerHTML = ic(n.getAttribute('data-icon')); });
  }

  /* ======================= Toast ======================= */
  function toast(msg, type) {
    type = type || 'ok';
    const iconName = type === 'err' ? 'errorCircle' : type === 'info' ? 'info' : 'checkCircle';
    const t = el('<div class="toast ' + type + '">' + ic(iconName) + '<span>' + esc(msg) + '</span></div>');
    $('#toast-layer').appendChild(t);
    const layer = $('#toast-layer');
    while (layer.children.length > 3) layer.removeChild(layer.firstChild);
    setTimeout(() => { t.classList.add('leave'); setTimeout(() => t.remove(), 220); }, type === 'err' ? 3200 : 2200);
  }

  /* ======================= 弹出层 ======================= */
  let currentPop = null;
  function closePopover() {
    if (!currentPop) return;
    const p = currentPop;
    currentPop = null;
    if (p.anchor) p.anchor.classList.remove('open');
    if (p.timer) clearInterval(p.timer);
    p.node.remove();
    if (p.onClose) p.onClose();
  }
  /** 打开锚定在 anchor 下方的弹出层；再次点击同一 anchor 关闭 */
  function openPopover(anchor, node, opts) {
    opts = opts || {};
    if (currentPop && currentPop.anchor === anchor) { closePopover(); return null; }
    closePopover();
    node.classList.add('popover');
    const layer = $('#popover-layer');
    layer.appendChild(node);
    const r = anchor.getBoundingClientRect();
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    let left = opts.align === 'right' ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    node.style.left = left + 'px';
    node.style.top = top + 'px';
    anchor.classList.add('open');
    currentPop = { node, anchor, onClose: opts.onClose, timer: null };
    return currentPop;
  }
  document.addEventListener('mousedown', (e) => {
    if (!currentPop) return;
    if (currentPop.node.contains(e.target) || currentPop.anchor.contains(e.target)) return;
    closePopover();
  }, true);
  window.addEventListener('resize', closePopover);
  window.addEventListener('blur', () => { /* 保持弹出层，切回窗口仍可继续操作 */ });

  /** items: [{icon,text,onClick,danger,checked,toggle:{value,onChange},sep,title,note}] */
  function buildMenu(items, extraClass) {
    const root = el('<div class="menu ' + (extraClass || '') + '"></div>');
    items.forEach((it) => {
      if (it.sep) { root.appendChild(el('<div class="menu-sep"></div>')); return; }
      if (it.title) { root.appendChild(el('<div class="menu-title">' + esc(it.title) + '</div>')); return; }
      if (it.note) { root.appendChild(el('<div class="menu-note">' + esc(it.note) + '</div>')); return; }
      if (it.toggle) {
        const row = el('<label class="menu-item toggle"><span class="mi-icon">' + ic(it.icon) + '</span><span class="mi-text">' + esc(it.text) +
          '</span><span class="switch small"><input type="checkbox"' + (it.toggle.value ? ' checked' : '') + '><span class="slider"></span></span></label>');
        const cb = $('input', row);
        cb.addEventListener('change', () => it.toggle.onChange(cb.checked));
        root.appendChild(row);
        return;
      }
      const b = el('<button class="menu-item' + (it.danger ? ' danger' : '') + '" type="button">' +
        (it.icon !== undefined ? '<span class="mi-icon">' + ic(it.icon) + '</span>' : '') +
        '<span class="mi-text">' + esc(it.text) + '</span>' +
        (it.checked !== undefined ? '<span class="mi-check">' + (it.checked ? ic('check') : '') + '</span>' : '') + '</button>');
      b.addEventListener('click', () => { if (!it.keepOpen) closePopover(); it.onClick && it.onClick(); });
      root.appendChild(b);
    });
    return root;
  }

  /* ======================= 对话框 ======================= */
  const modalStack = [];
  /** opts: {title, body(Node|string), wide, actions:[{text, kind, onClick(close)=>bool|Promise, left}] , onClose} */
  function openModal(opts) {
    closePopover();
    const mask = el('<div class="modal-mask"><div class="modal' + (opts.wide ? ' wide' : '') + '" role="dialog" aria-modal="true">' +
      '<div class="modal-head"><h3>' + esc(opts.title || '') + '</h3><button class="icon-btn modal-x" type="button" title="关闭">' + ic('close') + '</button></div>' +
      '<div class="modal-body"></div><div class="modal-foot"></div></div></div>');
    const body = $('.modal-body', mask);
    if (typeof opts.body === 'string') body.innerHTML = opts.body; else if (opts.body) body.appendChild(opts.body);
    const foot = $('.modal-foot', mask);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      const i = modalStack.indexOf(close);
      if (i >= 0) modalStack.splice(i, 1);
      mask.remove();
      if (opts.onClose) opts.onClose();
    };
    const left = (opts.actions || []).filter((a) => a.left);
    const right = (opts.actions || []).filter((a) => !a.left);
    left.concat([{ spacer: true }]).concat(right).forEach((a) => {
      if (a.spacer) { foot.appendChild(el('<span class="spacer"></span>')); return; }
      const cls = a.kind === 'primary' ? 'btn btn-primary' : a.kind === 'danger' ? 'btn btn-danger-fill' : a.kind === 'link-danger' ? 'btn btn-danger' : 'btn';
      const b = el('<button class="' + cls + '" type="button">' + esc(a.text) + '</button>');
      if (a.id) b.id = a.id;
      b.addEventListener('click', async () => {
        if (!a.onClick) { close(); return; }
        b.disabled = true;
        try {
          const keep = await a.onClick(close);
          if (keep !== false) close();
        } finally { b.disabled = false; }
      });
      foot.appendChild(b);
    });
    $('.modal-x', mask).addEventListener('click', close);
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) mask.dataset.down = '1'; });
    mask.addEventListener('mouseup', (e) => { if (e.target === mask && mask.dataset.down === '1') close(); mask.dataset.down = ''; });
    $('#modal-layer').appendChild(mask);
    modalStack.push(close);
    const first = $('input', body);
    if (first) setTimeout(() => { first.focus(); first.select && first.select(); }, 30);
    return { close, root: mask, body };
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (currentPop) { closePopover(); return; }
    if (modalStack.length) modalStack[modalStack.length - 1]();
  });

  /* ======================= 状态 ======================= */
  let state = null;
  let devices = [];
  let perms = null;
  let page = 'assist';
  let codeVisible = true;
  let pendingVerifyMode = null;
  let editingName = false;
  let lastSessionIds = null;
  const search = { all: '', fav: '' };

  const NOTICE_KEY = 'ppdesk.notices';
  let notices = [];
  try { notices = JSON.parse(localStorage.getItem(NOTICE_KEY) || '[]') || []; } catch (e) { notices = []; }
  if (!Array.isArray(notices)) notices = [];
  if (!localStorage.getItem('ppdesk.welcomed')) {
    notices.unshift({ ts: Date.now(), kind: 'info', text: '欢迎使用PP远程！把「设备 ID」和「验证码」发给伙伴，对方即可远程协助你。', read: false });
    try { localStorage.setItem('ppdesk.welcomed', '1'); } catch (e) { /* 忽略 */ }
  }
  function saveNotices() {
    notices = notices.slice(0, 50);
    try { localStorage.setItem(NOTICE_KEY, JSON.stringify(notices)); } catch (e) { /* 忽略 */ }
    renderBadges();
  }
  function addNotice(kind, text) { notices.unshift({ ts: Date.now(), kind, text, read: false }); saveNotices(); }

  const VERIFY_LABEL = { temp: '仅使用临时验证码', fixed: '仅使用固定密码', both: '临时验证码和固定密码' };
  const QUALITY_LABEL = { smooth: '流畅', balanced: '均衡', hd: '高清' };
  const PAGE_TITLE = { assist: '远程协助', all: '全部设备', fav: '收藏设备', local: '本机' };

  /* ======================= 页面切换 ======================= */
  function setPage(p) {
    if (!PAGE_TITLE[p]) p = 'assist';
    page = p;
    closePopover();
    $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.page === p));
    $$('.page').forEach((n) => n.classList.toggle('active', n.id === 'page-' + p));
    $('#page-title').textContent = PAGE_TITLE[p];
    $('#content').scrollTop = 0;
    if (p === 'all' || p === 'fav') loadDevices();
    if (p === 'local') { checkPerms(); renderLocal(); }
    if (p === 'assist') renderRecent();
  }

  /* ======================= 数据加载 ======================= */
  async function loadDevices() {
    try {
      const list = await api.getDevices();
      devices = Array.isArray(list) ? list : [];
    } catch (e) { console.error(e); devices = []; }
    renderDevicePages();
    renderRecent();
  }

  async function checkPerms() {
    try { perms = await api.checkPermissions(); } catch (e) { console.error(e); perms = null; }
    renderPermBanner();
    if (page === 'local') renderLocal();
    return perms;
  }

  function onState(s) {
    if (!s) return;
    const prev = state;
    state = s;
    trackSessions(prev, s);
    renderAll();
    if (prev && prev.allowRemote !== s.allowRemote && s.allowRemote) checkPerms();
  }

  function trackSessions(prev, s) {
    const list = Array.isArray(s.activeSessions) ? s.activeSessions : [];
    const ids = new Set(list.map((x) => x.connId));
    if (lastSessionIds === null) { lastSessionIds = new Map(list.map((x) => [x.connId, x])); return; }
    list.forEach((x) => {
      if (lastSessionIds.has(x.connId)) return;
      const who = (x.peerName ? x.peerName + '（' + fmtId(x.peerId) + '）' : fmtId(x.peerId));
      if (x.role === 'host') { addNotice('host', '设备 ' + who + ' 开始远程控制本机'); toast('设备 ' + who + ' 正在远程控制本机', 'info'); }
      else { addNotice('controller', '已连接到设备 ' + who); loadDevices(); } // 新设备刚写入历史，立即刷新「最近连接」
    });
    lastSessionIds.forEach((x, id) => {
      if (ids.has(id)) return;
      const who = (x.peerName ? x.peerName + '（' + fmtId(x.peerId) + '）' : fmtId(x.peerId));
      addNotice('end', '与设备 ' + who + ' 的远程会话已结束（时长 ' + duration(Date.now() - (x.startedAt || Date.now())) + '）');
      if (x.role === 'controller') loadDevices();
    });
    lastSessionIds = new Map(list.map((x) => [x.connId, x]));
  }

  /* ======================= 渲染 ======================= */
  function renderAll() {
    if (!state) return;
    renderSidebar();
    renderAssist();
    renderBadges();
    renderPermBanner();
    if (page === 'local' && !editingName) renderLocal();
  }

  function renderSidebar() {
    $('#nav-local-icon').innerHTML = platIcon(state.platform || api.platform);
    $('#nav-local-name').textContent = state.deviceName || '本机';
    const dot = $('#foot-dot');
    dot.className = 'status-dot' + (state.online ? ' on' : '');
    const foot = $('#foot-status');
    const enc = state.serverSecure ? ' · 已加密' : state.serverInsecure ? ' · 未加密' : '';
    foot.textContent = (state.online ? '已连接服务器' : '正在连接服务器…') + enc;
    foot.title = state.serverSecure ? '信令经 wss://（TLS）加密传输' : state.serverInsecure ? 'ws:// 是明文连接，建议服务器配置 TLS 后改用 wss://' : '';
    $('#foot-version').textContent = state.version ? 'v' + state.version : '';
  }

  function renderBadges() {
    const n = state && Array.isArray(state.activeSessions) ? state.activeSessions.length : 0;
    const bs = $('#badge-sessions');
    bs.textContent = String(n);
    bs.classList.toggle('hidden', n === 0);
    const unread = notices.filter((x) => !x.read).length;
    const bn = $('#badge-notice');
    bn.textContent = unread > 99 ? '99+' : String(unread);
    bn.classList.toggle('hidden', unread === 0);
  }

  function renderAssist() {
    const s = state;
    $('#sw-allow').checked = !!s.allowRemote;
    $('#self-body').classList.toggle('disabled', !s.allowRemote);

    const idEl = $('#self-id');
    if (s.online && s.deviceId) { idEl.textContent = fmtId(s.deviceId); idEl.classList.remove('muted'); }
    else { idEl.textContent = '连接服务器中…'; idEl.classList.add('muted'); }

    $('#verify-label').textContent = VERIFY_LABEL[s.verifyMode] || VERIFY_LABEL.temp;

    const codeEl = $('#self-code');
    const eye = $('#btn-eye');
    const usesTemp = s.verifyMode !== 'fixed';
    eye.classList.toggle('hidden', !usesTemp);
    if (usesTemp) {
      codeEl.textContent = codeVisible ? (s.tempCode || '--------') : '••••••••';
      codeEl.classList.toggle('masked', !codeVisible);
      codeEl.classList.remove('muted');
      eye.innerHTML = ic(codeVisible ? 'eye' : 'eyeOff');
      eye.title = codeVisible ? '隐藏验证码' : '显示验证码';
    } else {
      codeEl.textContent = s.hasFixedPassword ? '已设置固定密码' : '未设置固定密码';
      codeEl.classList.add('muted');
      codeEl.classList.remove('masked');
    }

    let hint;
    if (s.verifyMode === 'fixed') hint = s.hasFixedPassword ? '伙伴需输入你设置的固定密码才能连接' : '请先通过右侧齿轮设置固定密码';
    else {
      hint = s.refreshAfterSession ? '每次远控结束刷新' : '验证码不会自动刷新，可通过齿轮菜单手动刷新';
      if (s.verifyMode === 'both') hint += s.hasFixedPassword ? ' · 也可使用固定密码' : ' · 尚未设置固定密码';
    }
    if (s.requireConfirm) hint += ' · 连接前需本机确认';
    if (s.hostLockedUntil && s.hostLockedUntil > Date.now()) {
      const t = new Date(s.hostLockedUntil);
      hint = '验证失败次数过多，已暂停接受远程连接至 ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ' · ' + hint;
    }
    $('#code-hint').textContent = hint;
    $('#btn-share').disabled = !s.deviceId;
    updateConnectBtn();
  }

  function renderPermBanner() {
    const b = $('#perm-banner');
    const platform = (state && state.platform) || api.platform;
    const need = platform === 'mac' && state && state.allowRemote && perms &&
      (perms.screen !== 'granted' || !perms.accessibility);
    b.classList.toggle('hidden', !need);
    if (!need) return;
    const noScreen = perms.screen !== 'granted';
    const noAccess = !perms.accessibility;
    $('#perm-btn-screen').classList.toggle('hidden', !noScreen);
    $('#perm-btn-access').classList.toggle('hidden', !noAccess);
    const parts = [];
    if (noScreen) parts.push('「屏幕录制」权限（伙伴才能看到本机画面）');
    if (noAccess) parts.push('「辅助功能」权限（伙伴才能操作鼠标键盘）');
    $('#perm-banner-desc').textContent = '请在系统设置中为PP远程开启' + parts.join('和') + '，授权后可能需要重启应用。';
  }

  /* ---------- 最近连接 ---------- */
  function sortedRecent() {
    return devices.filter((d) => d.lastConnectedAt).sort((a, b) => b.lastConnectedAt - a.lastConnectedAt).slice(0, 6);
  }
  function renderRecent() {
    const list = $('#recent-list');
    const items = sortedRecent();
    list.innerHTML = '';
    if (!items.length) {
      list.appendChild(el('<div class="recent-empty">还没有连接记录，输入伙伴的设备 ID 开始第一次远程协助吧</div>'));
      $('#recent-more').classList.add('hidden');
      return;
    }
    $('#recent-more').classList.remove('hidden');
    items.forEach((d) => {
      const b = el('<button class="recent-item" type="button" title="连接 ' + esc(fmtId(d.id)) + '">' +
        '<span class="plat ' + esc(d.platform) + '">' + platIcon(d.platform) + '<span class="dot' + (d.online ? ' on' : '') + '"></span></span>' +
        '<span class="r-text"><div class="r-name">' + esc(deviceTitle(d)) + '</div><div class="r-id">' + esc(fmtId(d.id)) + '</div></span></button>');
      b.addEventListener('click', () => { $('#partner-id').value = fmtId(d.id); updateConnectBtn(); doConnect(d.id); });
      list.appendChild(b);
    });
  }

  /* ---------- 设备页 ---------- */
  function renderDevicePages() {
    $('#nav-all-count').textContent = devices.length ? String(devices.length) : '';
    const favCount = devices.filter((d) => d.favorite).length;
    $('#nav-fav-count').textContent = favCount ? String(favCount) : '';
    renderGrid('all');
    renderGrid('fav');
  }

  function matchSearch(d, q) {
    if (!q) return true;
    q = q.toLowerCase().replace(/\s+/g, '');
    return [d.name, d.remark, d.id].some((v) => String(v || '').toLowerCase().replace(/\s+/g, '').includes(q));
  }

  function renderGrid(kind) {
    const grid = $('#grid-' + kind);
    const base = kind === 'fav' ? devices.filter((d) => d.favorite) : devices.slice();
    base.sort((a, b) => (Number(!!b.favorite) - Number(!!a.favorite)) || (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0));
    const q = search[kind];
    const list = base.filter((d) => matchSearch(d, q));
    const online = base.filter((d) => d.online).length;
    $('#count-' + kind).textContent = base.length ? ('共 ' + base.length + ' 台 · ' + online + ' 台在线') : '';
    grid.innerHTML = '';
    if (!base.length) {
      const isFav = kind === 'fav';
      const empty = el('<div class="empty"><div class="empty-art">' + ic(isFav ? 'emptyStar' : 'emptyDevices') + '</div>' +
        '<div class="empty-title">' + (isFav ? '还没有收藏设备' : '暂无设备') + '</div>' +
        '<div class="empty-desc">' + (isFav ? '在「全部设备」中点击星标，常用设备会出现在这里' : '远程连接过的设备会自动出现在这里') + '</div>' +
        '<button class="btn btn-primary" type="button">' + (isFav ? '查看全部设备' : '去连接伙伴设备') + '</button></div>');
      $('button', empty).addEventListener('click', () => {
        if (isFav) setPage('all'); else { setPage('assist'); setTimeout(() => $('#partner-id').focus(), 50); }
      });
      grid.appendChild(empty);
      return;
    }
    if (!list.length) {
      grid.appendChild(el('<div class="empty"><div class="empty-art">' + ic('emptySearch') + '</div><div class="empty-title">没有找到匹配的设备</div><div class="empty-desc">试试搜索设备名、备注或设备 ID</div></div>'));
      return;
    }
    list.forEach((d) => grid.appendChild(deviceCard(d)));
  }

  function deviceCard(d) {
    const onlineText = d.online === true ? '在线' : d.online === false ? '离线' : '状态未知';
    const card = el('<div class="device-card">' +
      '<div class="dc-top">' +
      '<span class="plat ' + esc(d.platform) + '">' + platIcon(d.platform) + '</span>' +
      '<div class="dc-main"><div class="dc-name" title="' + esc(deviceTitle(d)) + '">' + esc(deviceTitle(d)) + '</div>' +
      '<div class="dc-id">' + esc(fmtId(d.id)) +
      (d.savedPassword ? ' <span class="dc-saved-pw" title="已记住密码，连接时自动验证（可在「更多」里清除）">' + ic('lock') + '</span>' : '') + '</div>' +
      (d.remark && d.name ? '<div class="dc-sub">' + esc(d.name) + ' · ' + esc(platName(d.platform)) + '</div>' : '<div class="dc-sub">' + esc(platName(d.platform)) + '</div>') +
      '</div>' +
      '<div class="dc-actions">' +
      '<button class="icon-btn star-btn' + (d.favorite ? ' on' : '') + '" type="button" title="' + (d.favorite ? '取消收藏' : '收藏') + '">' + ic(d.favorite ? 'starFill' : 'star') + '</button>' +
      '<button class="icon-btn more-btn" type="button" title="更多">' + ic('more') + '</button>' +
      '</div></div>' +
      '<div class="dc-bottom"><div class="dc-meta"><span class="status-dot ' + (d.online === true ? 'on' : 'off') + '"></span>' + onlineText + ' · ' + esc(relTime(d.lastConnectedAt)) + '</div>' +
      '<button class="btn btn-small btn-primary" type="button">连接</button></div></div>');
    $('.star-btn', card).addEventListener('click', async () => {
      if (await safe(api.setDeviceFavorite(d.id, !d.favorite)) === FAIL) return;
      toast(d.favorite ? '已取消收藏' : '已加入收藏');
      loadDevices();
    });
    $('.more-btn', card).addEventListener('click', (e) => {
      const menu = buildMenu([
        { icon: 'link', text: '连接', onClick: () => doConnect(d.id) },
        { icon: 'edit', text: '修改备注', onClick: () => remarkDialog(d) },
        { icon: 'copy', text: '复制设备 ID', onClick: async () => { if (await safe(api.copyText(fmtId(d.id))) === FAIL) return; toast('设备 ID 已复制'); } },
      ].concat(d.savedPassword ? [
        { icon: 'lock', text: '清除保存的密码', onClick: async () => {
          if (await safe(api.clearDevicePassword(d.id)) === FAIL) return;
          toast('已清除保存的密码，下次连接需要重新输入');
          loadDevices();
        } },
      ] : []).concat([
        { sep: true },
        { icon: 'trash', text: '删除记录', danger: true, onClick: () => removeDialog(d) }
      ]));
      openPopover(e.currentTarget, menu, { align: 'right' });
    });
    $('.dc-bottom .btn', card).addEventListener('click', () => doConnect(d.id));
    card.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) doConnect(d.id); });
    return card;
  }

  function remarkDialog(d) {
    const body = el('<div><div class="form-row"><label>备注名</label><input class="input" maxlength="40" placeholder="例如：财务部-王会计"></div>' +
      '<div class="form-help">设备 ' + esc(fmtId(d.id)) + (d.name ? '（' + esc(d.name) + '）' : '') + '，备注只保存在本机</div></div>');
    const input = $('input', body);
    input.value = d.remark || '';
    const save = async () => {
      if (await safe(api.setDeviceRemark(d.id, input.value.trim())) === FAIL) return;
      toast('备注已保存');
      loadDevices();
    };
    const m = openModal({ title: '修改备注', body, actions: [{ text: '取消' }, { text: '保存', kind: 'primary', onClick: save }] });
    input.addEventListener('keydown', async (e) => { if (e.key === 'Enter' && !e.isComposing) { await save(); m.close(); } });
  }

  function removeDialog(d) {
    openModal({
      title: '删除设备记录',
      body: '<p class="modal-text">确定从设备列表中删除「' + esc(deviceTitle(d)) + '」（' + esc(fmtId(d.id)) + '）吗？删除后可通过设备 ID 重新连接。</p>',
      actions: [{ text: '取消' }, {
        text: '删除', kind: 'danger', onClick: async () => {
          if (await safe(api.removeDevice(d.id)) === FAIL) return;
          toast('已删除设备记录');
          loadDevices();
        }
      }]
    });
  }

  /* ---------- 本机页 ---------- */
  function permTag(ok, unknown) {
    if (unknown) return '<span class="tag">未知</span>';
    return ok ? '<span class="tag ok">' + ic('check').replace('class="ic"', 'class="ic" style="width:12px;height:12px"') + '已授权</span>' : '<span class="tag bad">未授权</span>';
  }
  const SCREEN_TEXT = { granted: '已授权', denied: '已拒绝', 'not-determined': '未授权', restricted: '受限制', unknown: '未知' };

  function renderLocal() {
    const root = $('#local-root');
    if (!state) { root.innerHTML = ''; return; }
    const s = state;
    const platform = s.platform || api.platform;
    const sessions = Array.isArray(s.activeSessions) ? s.activeSessions : [];
    let permRows = '';
    if (platform === 'mac') {
      const sc = perms ? perms.screen : 'unknown';
      const scOk = sc === 'granted';
      permRows =
        '<li class="info-row"><span class="info-key">屏幕录制</span><span class="info-val">' +
        (perms ? (scOk ? permTag(true) : '<span class="tag bad">' + esc(SCREEN_TEXT[sc] || '未授权') + '</span>') : permTag(false, true)) +
        (perms && !scOk ? '<button class="btn btn-small" data-perm="screen" type="button">去授权</button>' : '') +
        '<span class="sub">伙伴查看本机画面需要</span></span></li>' +
        '<li class="info-row"><span class="info-key">辅助功能</span><span class="info-val">' +
        (perms ? permTag(!!perms.accessibility) : permTag(false, true)) +
        (perms && !perms.accessibility ? '<button class="btn btn-small" data-perm="accessibility" type="button">去授权</button>' : '') +
        '<span class="sub">伙伴操作鼠标键盘需要</span></span></li>';
    } else {
      permRows = '<li class="info-row"><span class="info-key">系统权限</span><span class="info-val">' + permTag(true) + '<span class="sub">' + esc(platName(platform)) + ' 无需额外授权</span></span></li>';
    }
    const sessionsHtml = sessions.length ? sessions.map((x) =>
      '<div class="session-line"><span class="tag ' + (x.role === 'host' ? 'warn' : 'ok') + '">' + (x.role === 'host' ? '被控制' : '控制中') + '</span>' +
      '<span>' + esc(x.peerName || '未知设备') + '</span><span class="sub mono">' + esc(fmtId(x.peerId)) + '</span>' +
      '<span class="sub" data-started="' + esc(x.startedAt || '') + '">' + esc(duration(Date.now() - (x.startedAt || Date.now()))) + '</span></div>').join('') :
      '<span class="sub">当前没有进行中的远程会话</span>';

    root.innerHTML =
      '<div class="card"><div class="local-hero">' +
      '<span class="plat ' + esc(platform) + '">' + platIcon(platform) + '</span>' +
      '<div style="flex:1;min-width:0">' +
      (editingName ?
        '<div class="local-name-edit"><input class="input" id="local-name-input" maxlength="40"><button class="btn btn-primary btn-small" id="local-name-save" type="button">保存</button><button class="btn btn-small" id="local-name-cancel" type="button">取消</button></div>' :
        '<div class="local-name-row"><span class="local-name">' + esc(s.deviceName || '未命名设备') + '</span><button class="icon-btn" id="local-name-edit" type="button" title="修改设备名">' + ic('edit') + '</button></div>') +
      '<div class="local-sub">伙伴连接你时会看到这个名字</div></div>' +
      '</div></div>' +

      '<div class="card"><h3 class="section-title">设备信息</h3><ul class="info-list">' +
      '<li class="info-row"><span class="info-key">设备 ID</span><span class="info-val"><span class="mono">' + (s.deviceId ? esc(fmtId(s.deviceId)) : '尚未分配') + '</span>' +
      (s.deviceId ? '<button class="icon-btn" id="local-copy-id" type="button" title="复制设备 ID">' + ic('copy') + '</button>' : '') + '</span></li>' +
      '<li class="info-row"><span class="info-key">操作系统</span><span class="info-val">' + esc(platName(platform)) + '</span></li>' +
      '<li class="info-row"><span class="info-key">应用版本</span><span class="info-val">PP远程 v' + esc(s.version || '0.0.0') + '</span></li>' +
      '<li class="info-row"><span class="info-key">信令服务器</span><span class="info-val">' +
      (s.online ? '<span class="tag ok"><span class="status-dot on"></span>已连接</span>' : '<span class="tag warn"><span class="status-dot"></span>连接中…</span>') +
      '<span class="sub" title="' + esc(s.serverUrl) + '">' + esc(s.serverUrl || '') + '</span>' +
      (s.serverSecure ? '<span class="tag ok" title="信令经 wss://（TLS）加密传输">已加密</span>' : '') +
      (s.serverInsecure ? '<span class="tag warn" title="ws:// 是明文连接，建议服务器配置 TLS 后改用 wss://">未加密</span>' : '') +
      (s.serverUrlLocked ? '<span class="sub">（由环境变量 PPDESK_SERVER 锁定）</span>' : '') + '</span></li>' +
      '<li class="info-row"><span class="info-key">允许远程协助</span><span class="info-val"><span class="switch"><input type="checkbox" id="local-allow"' + (s.allowRemote ? ' checked' : '') + '><span class="slider"></span></span>' +
      '<span class="sub">' + (s.allowRemote ? '伙伴可凭设备 ID 和验证码连接本机' : '已关闭，任何人都无法连接本机') + '</span></span></li>' +
      '</ul></div>' +

      '<div class="card"><div class="card-head"><h3 class="section-title">系统权限</h3><button class="btn btn-small" id="local-recheck" type="button">' + ic('refresh') + '检查权限</button></div><ul class="info-list">' + permRows + '</ul></div>' +

      '<div class="card"><h3 class="section-title">当前会话</h3>' + sessionsHtml + '</div>';

    if (editingName) {
      const input = $('#local-name-input');
      input.value = s.deviceName || '';
      input.focus();
      input.select();
      const save = async () => {
        const v = input.value.trim();
        if (!v) { input.classList.add('invalid'); toast('设备名不能为空', 'err'); return; }
        editingName = false;
        if (await safe(api.setSettings({ deviceName: v })) === FAIL) return;
        toast('设备名已修改');
        renderLocal();
      };
      $('#local-name-save').addEventListener('click', save);
      $('#local-name-cancel').addEventListener('click', () => { editingName = false; renderLocal(); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) save();
        if (e.key === 'Escape') { e.stopPropagation(); editingName = false; renderLocal(); }
      });
    } else {
      $('#local-name-edit').addEventListener('click', () => { editingName = true; renderLocal(); });
    }
    const copyBtn = $('#local-copy-id');
    if (copyBtn) copyBtn.addEventListener('click', async () => { if (await safe(api.copyText(fmtId(s.deviceId))) === FAIL) return; toast('设备 ID 已复制'); });
    $('#local-allow').addEventListener('change', (e) => setAllow(e.target.checked));
    $('#local-recheck').addEventListener('click', async () => { await checkPerms(); toast('权限状态已更新', 'info'); });
    $$('[data-perm]', root).forEach((b) => b.addEventListener('click', () => openPerm(b.dataset.perm)));
  }

  /* ======================= 交互：开始协助 ======================= */
  async function setAllow(v) {
    if (await safe(api.setAllowRemote(!!v)) === FAIL) { if (state) renderAssist(); return; }
    if (v) {
      const p = await checkPerms();
      const platform = (state && state.platform) || api.platform;
      if (platform === 'mac' && p && (p.screen !== 'granted' || !p.accessibility)) toast('已开启远程协助，还需授予系统权限', 'info');
      else toast('已允许他人远程协助');
    } else toast('已关闭远程协助', 'info');
  }

  async function openPerm(kind) {
    if (await safe(api.openPermissionSettings(kind)) === FAIL) return;
    toast('请在系统设置中勾选「PP远程」，完成后回到本窗口', 'info');
    setTimeout(checkPerms, 1500);
  }

  function shareText() {
    const s = state;
    const id = fmtId(s.deviceId);
    if (s.verifyMode === 'fixed') return '我的PP远程设备 ID：' + id + '，验证方式：固定密码（请向我索取）';
    return '我的PP远程设备 ID：' + id + '，验证码：' + s.tempCode;
  }

  function verifyMenu(anchor) {
    const choose = async (m) => {
      if ((m === 'fixed' || m === 'both') && !state.hasFixedPassword) {
        pendingVerifyMode = m;
        fixedPasswordDialog(true);
        return;
      }
      if (await safe(api.setVerifyMode(m)) === FAIL) return;
      toast('验证方式已切换为「' + VERIFY_LABEL[m] + '」');
    };
    const menu = buildMenu(['temp', 'fixed', 'both'].map((m) => ({
      text: VERIFY_LABEL[m], checked: state.verifyMode === m, onClick: () => choose(m)
    })));
    menu.style.minWidth = '220px';
    openPopover(anchor, menu);
  }

  function gearMenu(anchor) {
    const menu = buildMenu([
      { icon: 'refresh', text: '刷新验证码', onClick: async () => { if (await safe(api.refreshTempCode()) === FAIL) return; codeVisible = true; renderAssist(); toast('验证码已刷新'); } },
      { icon: 'lock', text: state.hasFixedPassword ? '修改固定密码' : '设置固定密码', onClick: () => fixedPasswordDialog(false) },
      { sep: true },
      { icon: 'timer', text: '每次远控结束刷新', toggle: { value: !!state.refreshAfterSession, onChange: (v) => safe(api.setSettings({ refreshAfterSession: v })) } },
      { icon: 'shield', text: '需要本机确认', toggle: { value: !!state.requireConfirm, onChange: (v) => safe(api.setSettings({ requireConfirm: v })) } },
      { note: '开启「需要本机确认」后，伙伴验证通过还需你在本机点「允许」才能开始控制。' }
    ]);
    menu.style.width = '260px';
    openPopover(anchor, menu);
  }

  function fixedPasswordDialog(fromVerifySwitch) {
    const has = state.hasFixedPassword;
    const body = el('<div>' +
      (fromVerifySwitch ? '<p class="modal-text">切换到该验证方式前，需要先设置一个固定密码。</p>' : '') +
      '<div class="form-row"><label>' + (has ? '新密码' : '固定密码') + '</label><div class="pw-wrap"><input class="input" id="fp-1" type="password" maxlength="32" autocomplete="new-password" placeholder="6-32 位"><button class="icon-btn" type="button" id="fp-eye" title="显示密码">' + ic('eye') + '</button></div></div>' +
      '<div class="form-row"><label>确认密码</label><input class="input" id="fp-2" type="password" maxlength="32" autocomplete="new-password" placeholder="再次输入密码"></div>' +
      '<div class="form-error" id="fp-err"></div>' +
      '<div class="form-help">固定密码长期有效，适合远程连接自己的设备。请不要告诉陌生人，验证时区分大小写。建议使用 10 位以上并同时开启「需要本机确认」，这样即使密码泄露，也需要你在本机点「允许」才能被控制。</div></div>');
    const p1 = $('#fp-1', body);
    const p2 = $('#fp-2', body);
    const err = $('#fp-err', body);
    $('#fp-eye', body).addEventListener('click', (e) => {
      const show = p1.type === 'password';
      p1.type = p2.type = show ? 'text' : 'password';
      e.currentTarget.innerHTML = ic(show ? 'eyeOff' : 'eye');
    });
    const submit = async () => {
      const a = p1.value;
      const b = p2.value;
      p1.classList.remove('invalid'); p2.classList.remove('invalid');
      if (a.length < 6 || a.length > 32) { err.textContent = '密码长度需为 6-32 位'; p1.classList.add('invalid'); p1.focus(); return false; }
      if (a !== b) { err.textContent = '两次输入的密码不一致'; p2.classList.add('invalid'); p2.focus(); return false; }
      const r = await safe(api.setFixedPassword(a));
      if (!r || !r.ok) { err.textContent = errText(r, '设置失败，请重试'); return false; }
      if (pendingVerifyMode) {
        const m = pendingVerifyMode;
        pendingVerifyMode = null;
        if (await safe(api.setVerifyMode(m)) === FAIL) return;
        toast('固定密码已设置，验证方式已切换为「' + VERIFY_LABEL[m] + '」');
      } else if (state.verifyMode === 'temp') {
        // 只设了密码、验证方式还是「仅临时验证码」时固定密码不会生效，自动改为两者都可用
        if (await safe(api.setVerifyMode('both')) === FAIL) return;
        toast('固定密码已设置，验证方式已改为「' + VERIFY_LABEL.both + '」');
      } else toast(has ? '固定密码已修改' : '固定密码已设置');
      return true;
    };
    const actions = [];
    if (has) {
      actions.push({
        text: '清除固定密码', kind: 'link-danger', left: true, onClick: async () => {
          const r = await safe(api.setFixedPassword(''));
          if (!r || !r.ok) { err.textContent = errText(r, '清除失败，请重试'); return false; }
          if (state.verifyMode !== 'temp' && await safe(api.setVerifyMode('temp')) === FAIL) return true;
          toast('固定密码已清除，验证方式已改为「仅使用临时验证码」', 'info');
          return true;
        }
      });
    }
    actions.push({ text: '取消' }, { text: '保存', kind: 'primary', onClick: submit });
    const m = openModal({ title: has ? '修改固定密码' : '设置固定密码', body, actions, onClose: () => { pendingVerifyMode = null; } });
    [p1, p2].forEach((inp) => inp.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter' && !e.isComposing) { if (await submit()) m.close(); }
    }));
    p1.addEventListener('input', () => { err.textContent = ''; });
  }

  /* ---------- 伙伴 ID 输入与连接 ---------- */
  function partnerDigits() { return $('#partner-id').value.replace(/\D/g, ''); }
  function updateConnectBtn() {
    const b = $('#btn-connect');
    if (b.dataset.busy === '1') return;
    b.disabled = partnerDigits().length !== 9;
  }
  function formatPartnerInput() {
    const input = $('#partner-id');
    const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
    const digitsBefore = input.value.slice(0, caret).replace(/\D/g, '').length;
    const digits = input.value.replace(/\D/g, '').slice(0, 9);
    const formatted = fmtId(digits);
    input.value = formatted;
    let pos = 0;
    let seen = 0;
    while (pos < formatted.length && seen < digitsBefore) { if (/\d/.test(formatted[pos])) seen++; pos++; }
    try { input.setSelectionRange(pos, pos); } catch (e) { /* 忽略 */ }
    input.classList.remove('invalid');
    updateConnectBtn();
  }

  async function doConnect(rawId) {
    const id = String(rawId || '').replace(/\s+/g, '');
    if (!/^\d{9}$/.test(id)) { toast('请输入 9 位数字的设备 ID', 'err'); $('#partner-id').classList.add('invalid'); return; }
    if (state && id === state.deviceId) { toast('不能远程连接本机，请输入伙伴的设备 ID', 'err'); return; }
    const btn = $('#btn-connect');
    btn.dataset.busy = '1';
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const r = await api.connect(id);
      if (r && r.ok) { toast('正在连接 ' + fmtId(id) + '，请在新窗口中输入验证码', 'info'); loadDevices(); }
      else toast(errText(r, '连接失败，请稍后重试'), 'err');
    } catch (e) {
      console.error(e);
      toast('连接失败：' + (e && e.message ? e.message : e), 'err');
    } finally {
      btn.dataset.busy = '';
      btn.textContent = '连接';
      updateConnectBtn();
    }
  }

  /* ======================= 顶部按钮弹出层 ======================= */
  function sessionsPanel(anchor) {
    const panel = el('<div class="pop-panel"><div class="pop-head"><strong>远程会话</strong><span class="sub" style="color:#86868b;font-size:12px"></span></div><div class="pop-list"></div></div>');
    const listEl = $('.pop-list', panel);
    const draw = () => {
      const list = (state && state.activeSessions) || [];
      $('.pop-head .sub', panel).textContent = list.length ? list.length + ' 个进行中' : '';
      if (!list.length) { listEl.innerHTML = '<div class="pop-empty">暂无进行中的远程会话</div>'; return; }
      listEl.innerHTML = list.map((x) =>
        '<div class="pop-item"><span class="pi-icon">' + ic(x.role === 'host' ? 'arrowIn' : 'arrowOut') + '</span><div class="pi-text">' +
        (x.role === 'host' ? esc(x.peerName || '未知设备') + ' 正在控制本机' : '正在控制 ' + esc(x.peerName || '未知设备')) +
        '<div class="pi-time">' + esc(fmtId(x.peerId)) + ' · 已持续 ' + esc(duration(Date.now() - (x.startedAt || Date.now()))) + '</div></div></div>').join('');
    };
    draw();
    const pop = openPopover(anchor, panel, { align: 'right' });
    if (pop) pop.timer = setInterval(draw, 1000);
  }

  function noticePanel(anchor) {
    const panel = el('<div class="pop-panel"><div class="pop-head"><strong>通知</strong><button class="link-btn" type="button">全部已读</button></div><div class="pop-list"></div></div>');
    const recent = sortedRecent().map((d) => ({ ts: d.lastConnectedAt, kind: 'recent', text: '连接了设备 ' + deviceTitle(d) + '（' + fmtId(d.id) + '）', read: true }));
    const all = notices.concat(recent.filter((r) => !notices.some((n) => n.kind === 'controller' && Math.abs(n.ts - r.ts) < 120e3)))
      .sort((a, b) => b.ts - a.ts).slice(0, 30);
    const listEl = $('.pop-list', panel);
    if (!all.length) listEl.innerHTML = '<div class="pop-empty">暂无通知</div>';
    else listEl.innerHTML = all.map((n) => {
      const iconName = n.kind === 'host' ? 'arrowIn' : n.kind === 'controller' || n.kind === 'recent' ? 'arrowOut' : n.kind === 'end' ? 'power' : 'bell';
      return '<div class="pop-item' + (n.read ? '' : ' unread') + '"><span class="pi-icon">' + ic(iconName) + '</span><div class="pi-text">' + esc(n.text) +
        '<div class="pi-time">' + esc(relTime(n.ts)) + '</div></div>' + (n.read ? '' : '<span class="unread-dot"></span>') + '</div>';
    }).join('');
    $('.pop-head .link-btn', panel).addEventListener('click', () => {
      notices.forEach((n) => { n.read = true; });
      saveNotices();
      $$('.unread-dot', panel).forEach((d) => d.remove());
    });
    openPopover(anchor, panel, {
      align: 'right',
      onClose: () => { notices.forEach((n) => { n.read = true; }); saveNotices(); }
    });
  }

  function accountPanel(anchor) {
    const s = state || {};
    const platform = s.platform || api.platform;
    const panel = el('<div class="pop-panel">' +
      '<div class="account-card"><span class="avatar">' + platIcon(platform) + '</span><div style="min-width:0">' +
      '<div class="account-name">' + esc(s.deviceName || '本机') + '</div>' +
      '<div class="account-id">设备 ID ' + esc(s.deviceId ? fmtId(s.deviceId) : '分配中…') + ' · ' + esc(platName(platform)) + '</div></div></div>' +
      '<div class="account-note">PP远程无需注册登录，设备 ID 就是这台电脑的身份。设备列表和收藏只保存在本机。</div>' +
      '</div>');
    panel.appendChild(buildMenu([
      { icon: 'devices', text: '本机设备信息', onClick: () => setPage('local') },
      { icon: 'copy', text: '复制设备 ID', onClick: async () => { if (!s.deviceId) { toast('设备 ID 尚未分配', 'err'); return; } if (await safe(api.copyText(fmtId(s.deviceId))) === FAIL) return; toast('设备 ID 已复制'); } }
    ]));
    openPopover(anchor, panel, { align: 'right' });
  }

  function mainMenu(anchor) {
    const menu = buildMenu([
      { icon: 'settings', text: '设置', onClick: settingsDialog },
      { icon: 'info', text: '关于PP远程', onClick: aboutDialog },
      { icon: 'shield', text: '检查权限', onClick: permissionCheckAction },
      { sep: true },
      { icon: 'power', text: '退出', danger: true, onClick: quitApp }
    ]);
    menu.style.width = '200px';
    openPopover(anchor, menu, { align: 'right' });
  }

  async function permissionCheckAction() {
    const p = await checkPerms();
    if (!p) { toast('无法检查权限', 'err'); return; }
    const platform = (state && state.platform) || api.platform;
    if (platform === 'win' && p.captureOk === false) toast('现在抓不到屏幕：通过远程桌面登录时，断开远程桌面后无法被远控。断开时请用托盘菜单「断开远程桌面（保持可被远控）」', 'err');
    else if (platform !== 'mac' || (p.screen === 'granted' && p.accessibility)) toast('系统权限正常，可以被远程协助');
    else { toast('缺少系统权限，请按提示授权', 'info'); setPage('local'); }
  }

  function quitApp() {
    openModal({
      title: '退出PP远程',
      body: '<p class="modal-text">退出后伙伴将无法再远程连接这台电脑' + ((state && state.activeSessions && state.activeSessions.length) ? '，当前进行中的会话也会断开' : '') + '。确定退出吗？</p>',
      actions: [{ text: '取消' }, {
        text: '退出', kind: 'danger', onClick: () => {
          // app-preload 若提供 quit() 则调用；否则关闭窗口（主进程会隐藏到托盘，可从托盘菜单退出）
          if (typeof api.quit === 'function') api.quit();
          else window.close();
        }
      }]
    });
  }

  /* ======================= 设置 / 关于 ======================= */
  function aboutHtml(center) {
    const v = (state && state.version) || '0.0.0';
    return '<div class="about' + (center ? ' about-center' : '') + '"><span class="about-logo">' + ic('logo') + '</span><div>' +
      '<div class="about-name">PP远程 PPDesk</div>' +
      '<div class="about-sub">版本 v' + esc(v) + ' · 支持 macOS 与 Windows<br>点对点加密传输画面，服务器只负责牵线，不保存验证码。</div></div></div>';
  }

  // 源码仓库地址写死在这里，不从状态或网络读取；主进程 app:openExternal 也只放行 github.com 的 https 链接
  const SOURCE_URL = 'https://github.com/prompt2app/ppdesk';
  function aboutDialog() {
    const m = openModal({
      title: '关于',
      body: aboutHtml(true) +
        '<p class="modal-text about-license">开源协议 AGPL-3.0 · 可自由获取、修改和分发源代码</p>' +
        '<p class="modal-text about-license"><button type="button" class="link-btn" id="about-source" title="' + esc(SOURCE_URL) + '">源代码：github.com/prompt2app/ppdesk</button></p>',
      actions: [{ text: '好的', kind: 'primary' }]
    });
    $('#about-source', m.body).addEventListener('click', () => { safe(api.openExternal(SOURCE_URL), '无法打开浏览器，请手动访问 ' + SOURCE_URL); });
  }

  function settingsDialog() {
    const s = state;
    let quality = s.defaultQuality || 'balanced';
    const body = el('<div>' +
      '<div class="form-row"><label>设备名称</label><input class="input" id="st-name" maxlength="40"><div class="form-help">伙伴连接你时看到的名字</div></div>' +
      '<div class="form-row"><label>信令服务器地址</label><input class="input" id="st-server" spellcheck="false" placeholder="wss://ppdesk.example.com"><div class="form-help">支持 wss://（TLS 加密，公网服务器推荐，如 wss://ppdesk.example.com）和 ws://（明文，仅建议本机或局域网）。若设置了环境变量 PPDESK_SERVER，则以环境变量为准</div></div>' +
      '<div class="form-row"><span class="form-label">默认画质</span><div class="segmented" id="st-quality">' +
      ['smooth', 'balanced', 'hd'].map((q) => '<button type="button" data-q="' + q + '">' + QUALITY_LABEL[q] + '</button>').join('') + '</div></div>' +
      '<div class="form-row form-inline"><div><span class="form-label">开机自动启动</span><div class="form-help" style="margin-top:0">登录系统后在后台运行，随时可被协助</div></div>' +
      '<span class="switch"><input type="checkbox" id="st-login"><span class="slider"></span></span></div>' +
      '<div class="form-row form-inline"><div><span class="form-label">被远程控制时显示顶部提示条</span><div class="form-help" style="margin-top:0">关闭后，有人连进来时仍会完整显示 3 秒，之后只在' + (((state && state.platform) || api.platform) === 'mac' ? '菜单栏' : '托盘') + '图标上显示「远控中」</div></div>' +
      '<span class="switch"><input type="checkbox" id="st-overlay"><span class="slider"></span></span></div>' +
      '<div class="form-error" id="st-err"></div>' +
      '<div class="form-row"><span class="form-label">关于</span>' + aboutHtml(false) + '</div>' +
      '</div>');
    $('#st-name', body).value = s.deviceName || '';
    $('#st-server', body).value = s.serverUrl || '';
    if (s.serverUrlLocked) {
      $('#st-server', body).disabled = true;
      $('#st-server', body).nextElementSibling.textContent = '服务器地址已由环境变量 PPDESK_SERVER 锁定为 ' + s.serverUrl + '，此处无法修改';
    } else if (s.serverInsecure) {
      $('#st-server', body).nextElementSibling.textContent = '当前为 ws:// 明文连接（非本机/局域网地址），建议服务器配置 TLS 后改用 wss://';
    }
    $('#st-login', body).checked = !!s.launchAtLogin;
    $('#st-overlay', body).checked = s.overlayShow !== false;
    const seg = $('#st-quality', body);
    const drawSeg = () => $$('button', seg).forEach((b) => b.classList.toggle('on', b.dataset.q === quality));
    drawSeg();
    seg.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { quality = b.dataset.q; drawSeg(); } });
    const err = $('#st-err', body);
    openModal({
      title: '设置', wide: true, body,
      actions: [{ text: '取消' }, {
        text: '保存', kind: 'primary', onClick: async () => {
          const name = $('#st-name', body).value.trim();
          const server = $('#st-server', body).value.trim();
          const login = $('#st-login', body).checked;
          const overlayShow = $('#st-overlay', body).checked;
          if (!name) { err.textContent = '设备名称不能为空'; $('#st-name', body).classList.add('invalid'); return false; }
          if (!/^wss?:\/\/[^\s/]+/i.test(server)) { err.textContent = '服务器地址需以 ws:// 或 wss:// 开头'; $('#st-server', body).classList.add('invalid'); return false; }
          const partial = {};
          if (name !== s.deviceName) partial.deviceName = name;
          if (server !== s.serverUrl) partial.serverUrl = server;
          if (login !== !!s.launchAtLogin) partial.launchAtLogin = login;
          if (overlayShow !== (s.overlayShow !== false)) partial.overlayShow = overlayShow;
          if (quality !== s.defaultQuality) partial.defaultQuality = quality;
          if (Object.keys(partial).length) {
            const ret = await safe(api.setSettings(partial));
            if (ret === FAIL) return false;
            // 被拒绝（如控制端正在操作时关闭顶部提示条）：显示原因，不关对话框
            if (ret && ret.ok === false) { err.textContent = ret.error || '保存失败'; return false; }
          }
          toast('设置已保存');
          return true;
        }
      }]
    });
  }

  /* ======================= 事件绑定 ======================= */
  function bind() {
    fillIcons(document);
    $$('.nav-item').forEach((n) => n.addEventListener('click', () => setPage(n.dataset.page)));
    $$('[data-toggle-group]').forEach((h) => h.addEventListener('click', () => {
      $('#' + h.dataset.toggleGroup).classList.toggle('collapsed');
    }));

    $('#sw-allow').addEventListener('change', (e) => setAllow(e.target.checked));
    $('#btn-verify').addEventListener('click', (e) => verifyMenu(e.currentTarget));
    $('#btn-eye').addEventListener('click', () => { codeVisible = !codeVisible; renderAssist(); });
    $('#btn-gear').addEventListener('click', (e) => gearMenu(e.currentTarget));
    $('#btn-share').addEventListener('click', async () => {
      if (!state || !state.deviceId) { toast('设备 ID 尚未分配，请稍候', 'err'); return; }
      if (await safe(api.copyText(shareText())) === FAIL) return;
      toast('已复制，发给伙伴即可');
    });

    const input = $('#partner-id');
    input.addEventListener('input', formatPartnerInput);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) doConnect(partnerDigits()); });
    $('#btn-connect').addEventListener('click', () => doConnect(partnerDigits()));
    $('#recent-more').addEventListener('click', () => setPage('all'));

    ['all', 'fav'].forEach((k) => {
      $('#search-' + k).addEventListener('input', (e) => { search[k] = e.target.value.trim(); renderGrid(k); });
      $('#btn-refresh-' + k).addEventListener('click', async () => { await loadDevices(); toast('在线状态已刷新', 'info'); });
    });

    $('#perm-btn-screen').addEventListener('click', () => openPerm('screen'));
    $('#perm-btn-access').addEventListener('click', () => openPerm('accessibility'));
    $('#perm-btn-recheck').addEventListener('click', async () => {
      const p = await checkPerms();
      if (p && p.screen === 'granted' && p.accessibility) toast('权限已全部授予');
      else toast('仍缺少权限，授权后可能需要重启应用', 'info');
    });

    $('#btn-sessions').addEventListener('click', (e) => sessionsPanel(e.currentTarget));
    $('#btn-notice').addEventListener('click', (e) => noticePanel(e.currentTarget));
    $('#btn-account').addEventListener('click', (e) => accountPanel(e.currentTarget));
    $('#btn-menu').addEventListener('click', (e) => mainMenu(e.currentTarget));

    window.addEventListener('focus', () => {
      const platform = (state && state.platform) || api.platform;
      if (platform === 'mac') checkPerms();
    });
  }

  /* ======================= 启动 ======================= */
  async function init() {
    const platform = api.platform || 'win';
    document.body.classList.add('is-' + platform);
    bind();
    renderBadges();
    if (typeof api.onState === 'function') api.onState(onState);
    try { onState(await api.getState()); } catch (e) { console.error(e); toast('无法读取应用状态', 'err'); }
    await Promise.all([loadDevices(), checkPerms()]);
    // 定时刷新设备在线状态（主进程 getDevices 时会发 presence）和相对时间
    setInterval(() => { if (page === 'all' || page === 'fav' || page === 'assist') loadDevices(); }, 30e3);
    setInterval(() => {
      if (page !== 'local') return;
      $$('[data-started]').forEach((n) => { const t = Number(n.dataset.started); if (t) n.textContent = duration(Date.now() - t); });
    }, 1000);
    const startPage = QS.get('page');
    if (startPage && PAGE_TITLE[startPage]) setPage(startPage);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
