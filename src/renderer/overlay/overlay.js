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
    $('text').innerHTML = who + '正在远程控制本机';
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
  window.__ppOverlayMeasure = function () {
    var bar = $('bar');
    var w0 = bar.style.width;
    var m0 = bar.style.maxWidth;
    bar.style.width = 'max-content';
    bar.style.maxWidth = 'none';
    var w = bar.getBoundingClientRect().width;
    bar.style.width = w0;
    bar.style.maxWidth = m0;
    return Math.ceil(w);
  };

  function setSessions(list) {
    var prev = current();
    sessions = normalize(list);
    if (prev) {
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
  $('hide').title = '隐藏提示条：本次远控期间不再显示，' + trayName + '的 PP远程 图标会显示「远控中」，可在它的菜单里重新显示或断开';
  $('hide').addEventListener('click', function () {
    try { ED.hide(); } catch (e) { console.error(e); }
  });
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
