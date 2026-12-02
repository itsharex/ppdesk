/* host 预览 mock：模拟 host-preload 暴露的 window.easydesk */
(function () {
  'use strict';
  var cbs = [];
  var clip = '';
  var files = {};
  function toViewer(msg) { msg.to = 'viewer'; window.parent.postMessage(msg, '*'); }

  window.addEventListener('message', function (e) {
    var m = e.data || {};
    if (m.to !== 'host' || m.type !== 'signal') return;
    cbs.forEach(function (cb) { cb(m.data); });
  });

  window.easydesk = {
    isFakeScreen: true,
    getSession: function () {
      return Promise.resolve({ connId: 'mock-conn', peerId: '123456789', peerName: '控制端', iceServers: [], quality: 'balanced' });
    },
    getDisplays: function () {
      return Promise.resolve([
        { id: 'fake-1', name: 'Fake Display', width: 1280, height: 720, primary: true, sourceId: 'fake' },
        { id: 'fake-2', name: 'Fake Display 2', width: 1920, height: 1080, primary: false, sourceId: 'fake' }
      ]);
    },
    sendSignal: function (data) { toViewer({ type: 'signal', data: data }); },
    onSignal: function (cb) { cbs.push(cb); return function () {}; },
    input: function (evt) { toViewer({ type: 'input', evt: evt }); },
    readClipboard: function () { return Promise.resolve(clip); },
    writeClipboard: function (t) { clip = t; toViewer({ type: 'hostClip', text: t }); return Promise.resolve(); },
    saveFileStart: function (id, name, size) { files[id] = { name: name, size: size, got: 0 }; return Promise.resolve({ ok: true }); },
    saveFileChunk: function (id, buf) { files[id].got += buf.byteLength; return Promise.resolve(); },
    saveFileEnd: function (id) {
      var p = '/Users/demo/Downloads/' + files[id].name;
      toViewer({ type: 'file', id: id, info: { name: files[id].name, size: files[id].size, got: files[id].got, path: p } });
      return Promise.resolve({ path: p });
    },
    saveFileAbort: function (id) { delete files[id]; },
    sessionReady: function () {},
    close: function (reason) { toViewer({ type: 'hostClose', reason: reason }); }
  };
  window.__setHostClip = function (t) { clip = t; };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = reject;
      document.body.appendChild(s);
    });
  }
  fetch('../../src/renderer/host/host.html').then(function (r) { return r.text(); }).then(function (html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    Array.prototype.forEach.call(doc.body.querySelectorAll('script'), function (s) { s.remove(); });
    document.body.insertAdjacentHTML('afterbegin', doc.body.innerHTML);
    return loadScript('../../src/renderer/common/rtc-common.js');
  }).then(function () { return loadScript('../../src/renderer/host/host.js'); });
})();
