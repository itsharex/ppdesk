'use strict';
// 被控端隐藏窗口 preload：暴露 window.easydesk（见 SPEC 第 6 节 host-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

const isFakeScreen =
  process.argv.includes('--easydesk-fake-screen') || (!!process.env && process.env.EASYDESK_FAKE_SCREEN === '1');

contextBridge.exposeInMainWorld('easydesk', {
  getSession: () => ipcRenderer.invoke('host:getSession'),
  getDisplays: () => ipcRenderer.invoke('host:getDisplays'),
  sendSignal: (data) => ipcRenderer.send('session:sendSignal', data),
  // 本地事件：{kind:'toast', msg}（主进程注入失败等提示，host 应转发为 ctrl 通道 {t:'toast', msg}）
  onSignal: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('session:signal', listener);
    ipcRenderer.send('session:subscribe');
    return () => ipcRenderer.removeListener('session:signal', listener);
  },
  input: (evt) => ipcRenderer.send('host:input', evt),
  readClipboard: () => ipcRenderer.invoke('clip:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clip:write', text),
  saveFileStart: (id, name, size) => ipcRenderer.invoke('host:fileStart', id, name, size),
  saveFileChunk: (id, buf) => ipcRenderer.invoke('host:fileChunk', id, buf),
  saveFileEnd: (id) => ipcRenderer.invoke('host:fileEnd', id),
  saveFileAbort: (id) => ipcRenderer.send('host:fileAbort', id),
  sessionReady: () => ipcRenderer.send('host:ready'),
  close: (reason) => ipcRenderer.send('host:close', typeof reason === 'string' ? reason : 'host-closed'),
  isFakeScreen,
});
