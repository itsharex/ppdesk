/*
 * 易连远程 EasyDesk — 被控端悬浮条
 * 单会话：「设备 123 456 789（名字）正在远程控制本机 · 00:12:34 [断开]」
 * 多会话：显示数量，可用 ‹ › 切换查看每个会话，支持单个断开与全部断开。
 */
(function () {
  'use strict';

  var ED = window.easydesk;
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
    var s = current();
    if (!s) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    var multi = sessions.length > 1;
    bar.classList.toggle('single', !multi);
    $('count').textContent = sessions.length + ' 个会话';
    var who = '设备 <b>' + R.escapeHtml(R.formatId(s.peerId) || '未知') + '</b>' +
      (s.peerName ? '（' + R.escapeHtml(s.peerName) + '）' : '');
    $('text').innerHTML = who + ' 正在远程控制本机';
    $('text').title = (R.formatId(s.peerId) || '') + (s.peerName ? '（' + s.peerName + '）' : '') + ' 正在远程控制本机';
    $('disconnect').title = '断开 ' + (R.formatId(s.peerId) || '该设备') + ' 的远程控制';
    tick();
  }

  function tick() {
    var s = current();
    if (s) $('timer').textContent = R.formatDuration(Date.now() - s.startedAt);
  }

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
