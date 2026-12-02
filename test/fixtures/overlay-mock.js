(function () {
  'use strict';
  var n = Number(new URLSearchParams(location.search).get('n') || 1);
  var list = [];
  for (var i = 0; i < n; i++) {
    list.push({ connId: 'c' + i, peerId: String(835948575 + i * 111), peerName: i ? '财务-电脑' + i : 'Scott 的 MacBook', startedAt: Date.now() - (754000 - i * 60000) });
  }
  var cb = null;
  window.easydesk = {
    onSessions: function (f) { cb = f; return function () {}; },
    getSessions: function () { return Promise.resolve(list); },
    disconnect: function (id) {
      list = id === 'all' ? [] : list.filter(function (s) { return s.connId !== id; });
      if (cb) cb(list);
    }
  };
  fetch('../../src/renderer/overlay/overlay.html').then(function (r) { return r.text(); }).then(function (html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    Array.prototype.forEach.call(doc.body.querySelectorAll('script'), function (s) { s.remove(); });
    document.body.insertAdjacentHTML('afterbegin', doc.body.innerHTML);
    var s1 = document.createElement('script');
    s1.src = '../../src/renderer/common/rtc-common.js';
    s1.onload = function () {
      var s2 = document.createElement('script');
      s2.src = '../../src/renderer/overlay/overlay.js';
      document.body.appendChild(s2);
    };
    document.body.appendChild(s1);
  });
})();
