/* viewer 预览 mock：模拟 viewer-preload 暴露的 window.easydesk，并把 host.js 跑在 iframe 里 */
(function () {
  'use strict';
  var q = new URLSearchParams(location.search);
  var STAGE = q.get('stage') || '';
  var CODE = (q.get('code') || 'ABCD2345').toUpperCase();
  var HOST_PLATFORM = q.get('hostPlatform') || 'win';
  var PEER_ID = q.get('peerId') || '835948575';
  var signalCbs = [];
  var focusCbs = [];
  var attempts = 5;
  var hostFrame = null;
  var clip = '控制端剪贴板内容';

  window.__mock = { inputs: [], files: {}, closed: null, signalsToHost: [], hostClip: '' };

  // 无界面浏览器里 mDNS（xxx.local）候选解析不了，预览时换成 127.0.0.1
  function fixMdns(data) {
    if (data && data.kind === 'ice' && data.candidate && typeof data.candidate.candidate === 'string') {
      var c = Object.assign({}, data.candidate);
      c.candidate = c.candidate.replace(/[0-9a-f-]+\.local/i, '127.0.0.1');
      return { kind: 'ice', candidate: c };
    }
    return data;
  }

  function emit(data) {
    setTimeout(function () { signalCbs.forEach(function (cb) { cb(data); }); }, 0);
  }

  function challenge() {
    emit({ kind: 'challenge', nonce: Math.random().toString(16).slice(2).padEnd(32, '0'), hostName: 'Scott-PC', hostPlatform: HOST_PLATFORM });
  }

  function startHost() {
    hostFrame = document.createElement('iframe');
    hostFrame.src = 'host-mock.html';
    hostFrame.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:600px;border:0;';
    document.body.appendChild(hostFrame);
  }

  window.addEventListener('message', function (e) {
    var m = e.data || {};
    if (m.to !== 'viewer') return;
    if (m.type === 'signal') { window.__mock.fromHost = (window.__mock.fromHost || []).concat(m.data.kind); emit(fixMdns(m.data)); }
    else if (m.type === 'input') window.__mock.inputs.push(m.evt);
    else if (m.type === 'file') window.__mock.files[m.id] = m.info;
    else if (m.type === 'hostClip') window.__mock.hostClip = m.text;
    else if (m.type === 'hostClose') emit({ kind: 'bye', reason: m.reason || 'host-closed' });
  });

  window.easydesk = {
    platform: 'mac',
    getSession: function () {
      return Promise.resolve({ connId: 'mock-conn', peerId: PEER_ID, peerName: '', iceServers: [], defaultQuality: 'balanced' });
    },
    submitCode: function (code) {
      setTimeout(function () {
        if (String(code).toUpperCase() === CODE) {
          emit({ kind: 'auth-result', ok: true });
          startHost();
        } else {
          attempts--;
          emit({ kind: 'auth-result', ok: false, reason: 'bad-code', remaining: attempts });
          if (attempts > 0) setTimeout(challenge, 50);
        }
      }, 400);
    },
    sendSignal: function (data) {
      window.__mock.signalsToHost.push(data.kind);
      if (hostFrame) hostFrame.contentWindow.postMessage({ to: 'host', type: 'signal', data: fixMdns(data) }, '*');
    },
    onSignal: function (cb) { signalCbs.push(cb); return function () { signalCbs = signalCbs.filter(function (x) { return x !== cb; }); }; },
    close: function (reason) { window.__mock.closed = reason || 'closed'; document.title = '[窗口已关闭] ' + (reason || ''); },
    setTitle: function (t) { document.title = t; },
    readClipboard: function () { return Promise.resolve(clip); },
    writeClipboard: function (t) { clip = t; return Promise.resolve(); },
    setFullScreen: function () {},
    isFullScreen: function () { return Promise.resolve(false); },
    onWindowFocus: function (cb) { focusCbs.push(cb); return function () {}; },
    rememberDevice: function (d) { window.__mock.remembered = d; },
    getPathForFile: function () { return ''; }
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.body.appendChild(s);
    });
  }

  // 取真实 viewer.html 的 body 结构，避免重复维护标记
  fetch('../../src/renderer/viewer/viewer.html').then(function (r) { return r.text(); }).then(function (html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    Array.prototype.forEach.call(doc.body.querySelectorAll('script'), function (s) { s.remove(); });
    var frag = document.createElement('div');
    frag.innerHTML = doc.body.innerHTML;
    while (frag.firstChild) document.body.insertBefore(frag.firstChild, document.body.firstChild);
    return loadScript('../../src/renderer/common/rtc-common.js');
  }).then(function () {
    return loadScript('../../src/renderer/viewer/viewer.js');
  }).then(function () {
    if (STAGE !== 'connecting') setTimeout(challenge, 600);
  });
})();
