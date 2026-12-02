'use strict';
// 被控端悬浮条 preload：暴露 window.easydesk（见 SPEC 第 6 节 overlay-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('easydesk', {
  // sessions: [{connId, peerId, peerName, peerPlatform, startedAt}]
  onSessions: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, list) => cb(list);
    ipcRenderer.on('overlay:sessions', listener);
    return () => ipcRenderer.removeListener('overlay:sessions', listener);
  },
  getSessions: () => ipcRenderer.invoke('overlay:getSessions'),
  disconnect: (target) => ipcRenderer.send('overlay:disconnect', target === undefined ? 'all' : target),
});
