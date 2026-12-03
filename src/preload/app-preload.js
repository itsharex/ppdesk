'use strict';
// 主窗口 preload：暴露 window.ppdesk（见 SPEC 第 6 节 app-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';

contextBridge.exposeInMainWorld('ppdesk', {
  platform,
  getState: () => ipcRenderer.invoke('app:getState'),
  onState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('app:state', listener);
    return () => ipcRenderer.removeListener('app:state', listener);
  },
  setAllowRemote: (v) => ipcRenderer.invoke('app:setAllowRemote', v),
  setVerifyMode: (mode) => ipcRenderer.invoke('app:setVerifyMode', mode),
  refreshTempCode: () => ipcRenderer.invoke('app:refreshTempCode'),
  setFixedPassword: (pw) => ipcRenderer.invoke('app:setFixedPassword', pw),
  setSettings: (partial) => ipcRenderer.invoke('app:setSettings', partial),
  connect: (targetId) => ipcRenderer.invoke('app:connect', targetId),
  getDevices: () => ipcRenderer.invoke('app:getDevices'),
  setDeviceFavorite: (id, fav) => ipcRenderer.invoke('app:setDeviceFavorite', id, fav),
  setDeviceRemark: (id, remark) => ipcRenderer.invoke('app:setDeviceRemark', id, remark),
  removeDevice: (id) => ipcRenderer.invoke('app:removeDevice', id),
  clearDevicePassword: (id) => ipcRenderer.invoke('app:clearDevicePassword', id),
  copyText: (text) => ipcRenderer.invoke('app:copyText', text),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  checkPermissions: () => ipcRenderer.invoke('app:checkPermissions'),
  openPermissionSettings: (kind) => ipcRenderer.invoke('app:openPermissionSettings', kind),
  quit: () => ipcRenderer.invoke('app:quit'),
});
