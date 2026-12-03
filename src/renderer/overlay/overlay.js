/*
 * PP远程 PPDesk — 被控端悬浮条
 * 单会话：「设备 123 456 789（名字）正在远程控制本机 · 00:12:34 [断开]」
 * 多会话：显示数量，可用 ‹ › 切换查看每个会话，支持单个断开与全部断开。
 * 平时缩成小标签「● 00:12:34」；展开/缩回由主进程按鼠标位置改窗口大小（overlay-window.js），
 * 「隐藏」按钮让本次远控期间不再显示（托盘 / 菜单栏图标提示「远控中」，可从那里重新打开）。
 * 这里只按窗口宽度切换样式，并提供 __ppOverlayMeasure() 让主进程量出完整条需要的宽度。
 */
(function () {
  'use strict';

  var ED = window.ppdesk;
  var R = window.EDRtc;
  var $ = function (id) { return document.getElementById(id); };

  var sessions = [];
  var index = 0;
  var notice = ''; // 临时提示（如「不能替你隐藏」），显示在文字处
  var noticeTimer = 0;

  function normalize(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(function (s) { return s && s.connId; }).map(function (s) {
      return {
        connId: String(s.connId),
        peerId: s.peerId ? String(s.peerId) : '',
        peerName: s.peerName ? String(s.peerName) : '',
        startedAt: Number(s.startedAt) || Date.now()
      };
    }).sort(function (a, b) { return a.startedAt - b.startedAt; });
  }

  function current() {
    if (!sessions.length) return null;
    if (index >= sessions.length) index = sessions.length - 1;
    if (index < 0) index = 0;
    return sessions[index];
  }

  function render() {
    var bar = $('bar');
    var mini = $('mini');
    var s = current();
    if (!s) {
      bar.classList.add('hidden');
      mini.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    mini.classList.remove('hidden');
    var multi = sessions.length > 1;
    bar.classList.toggle('single', !multi);
    $('count').textContent = sessions.length + ' 个会话';
    $('mini-count').textContent = multi ? String(sessions.length) : '';
    var who = '设备 <b>' + R.escapeHtml(R.formatId(s.peerId) || '未知') + '</b>' +
      (s.peerName ? '（<span class="name">' + R.escapeHtml(s.peerName) + '</span>）' : ' ');
    $('text').innerHTML = notice ? '<span class="notice">' + R.escapeHtml(notice) + '</span>' : who + '正在远程控制本机';
    $('text').title = (R.formatId(s.peerId) || '') + (s.peerName ? '（' + s.peerName + '）' : '') + ' 正在远程控制本机';
    $('disconnect').title = '断开 ' + (R.formatId(s.peerId) || '该设备') + ' 的远程控制';
    tick();
  }

  function tick() {
    var s = current();
    if (!s) return;
    $('timer').textContent = R.formatDuration(Date.now() - s.startedAt);
    // 小标签计时：多个会话时显示最早那个（持续最久）
    $('mini-timer').textContent = R.formatDuration(Date.now() - sessions[0].startedAt);
  }

  // 主进程展开前调用：完整条不受当前窗口宽度限制时的宽度（CSS 像素）
  function measure() {
    var bar = $('bar');
    var w0 = bar.style.width;
    var m0 = bar.style.maxWidth;
    bar.style.width = 'max-content';
    bar.style.maxWidth = 'none';
    var w = bar.getBoundingClientRect().width;
    bar.style.width = w0;
    bar.style.maxWidth = m0;
    return Math.ceil(w);
  }
  window.__ppOverlayMeasure = measure;

  // 主进程展开前调用：排版 + 量宽度。
  // align：'right' 时完整条从小标签右边缘往左展开，按钮放到最左边，原来小标签的位置是计时和文字
  //（停在小标签上展开后紧接着点下去，不会正好点到「断开」「隐藏」）。canHide：没有托盘图标时不给「隐藏」
  window.__ppOverlayPrepare = function (o) {
    o = o || {};
    var bar = $('bar');
    bar.classList.toggle('align-right', o.align === 'right');
    bar.classList.toggle('no-hide', o.canHide === false);
    return measure();
  };

  // 主进程拒绝「隐藏」时调用：在文字处显示原因 ms 毫秒
  window.__ppOverlayNotice = function (msg, ms) {
    notice = String(msg || '').slice(0, 80);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () { notice = ''; render(); }, Math.max(1000, Math.min(Number(ms) || 4000, 10000)));
    render();
  };

  function setSessions(list) {
    var prev = current();
    var before = sessions.map(function (x) { return x.connId; });
    sessions = normalize(list);
    // 新连进来的会话：切到它（主进程会重新完整显示 3 秒，要让本机用户看到新来的是谁）
    var fresh = before.length ? sessions.filter(function (x) { return before.indexOf(x.connId) < 0; }) : [];
    if (fresh.length) {
      index = sessions.indexOf(fresh[fresh.length - 1]);
    } else if (prev) {
      var i = sessions.findIndex(function (x) { return x.connId === prev.connId; });
      index = i >= 0 ? i : Math.min(index, sessions.length - 1);
    } else {
      index = 0;
    }
    render();
  }

  $('prev').addEventListener('click', function () {
    if (sessions.length < 2) return;
    index = (index - 1 + sessions.length) % sessions.length;
    render();
  });
  $('next').addEventListener('click', function () {
    if (sessions.length < 2) return;
    index = (index + 1) % sessions.length;
    render();
  });
  $('disconnect').addEventListener('click', function () {
    var s = current();
    if (!s) return;
    $('disconnect').disabled = true;
    try { ED.disconnect(s.connId); } catch (e) { console.error(e); }
    setTimeout(function () { $('disconnect').disabled = false; }, 800);
  });
  // 托盘叫法：mac 是「菜单栏」，Windows 是「任务栏右下角托盘」
  var trayName = ED && ED.platform === 'mac' ? '菜单栏' : '任务栏右下角托盘';
  $('hide').title = '隐藏提示条（也可右键提示条）：本次远控期间不再显示，' + trayName + '的 PP远程 图标会显示「远控中」，可在它的菜单里重新显示或断开';
  $('hide').addEventListener('click', function () {
    try { ED.hide(); } catch (e) { console.error(e); }
  });
  // 右键：弹出「隐藏提示条 / 断开」菜单（小标签平时点击穿透，展开成完整条后右键有效）
  function openMenu() {
    var s = current();
    try { if (ED && typeof ED.contextMenu === 'function') ED.contextMenu(s ? s.connId : ''); } catch (err) { console.error(err); }
  }
  document.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    openMenu();
  });
  // Windows 在拖动区右键不会触发 contextmenu（系统弹窗口菜单），主进程拦下后调这里
  window.__ppOverlayContextMenu = openMenu;
  $('disconnect-all').addEventListener('click', function () {
    try { ED.disconnect('all'); } catch (e) { console.error(e); }
  });

  setInterval(tick, 1000);
  render();

  if (ED) {
    if (typeof ED.onSessions === 'function') ED.onSessions(setSessions);
    if (typeof ED.getSessions === 'function') {
      ED.getSessions().then(setSessions).catch(function (e) { console.error('[overlay] getSessions', e); });
    }
  }
})();
