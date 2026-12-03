'use strict';
// 被控端悬浮条 preload：暴露 window.ppdesk（见 SPEC 第 6 节 overlay-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ppdesk', {
  // sessions: [{connId, peerId, peerName, peerPlatform, startedAt}]
  onSessions: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, list) => cb(list);
    ipcRenderer.on('overlay:sessions', listener);
    return () => ipcRenderer.removeListener('overlay:sessions', listener);
  },
  getSessions: () => ipcRenderer.invoke('overlay:getSessions'),
  disconnect: (target) => ipcRenderer.send('overlay:disconnect', target === undefined ? 'all' : target),
  // 隐藏提示条：本次远控期间不再显示，托盘 / 菜单栏图标显示「远控中」，可从那里重新打开
  hide: () => ipcRenderer.send('overlay:hide'),
  // 右键提示条弹出原生菜单（隐藏 / 断开）
  contextMenu: (connId) => ipcRenderer.send('overlay:contextMenu', typeof connId === 'string' ? connId : ''),
  platform: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux',
});
