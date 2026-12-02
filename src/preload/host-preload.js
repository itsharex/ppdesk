'use strict';
// 被控端隐藏窗口 preload：暴露 window.ppdesk（见 SPEC 第 6 节 host-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

// 只认主进程传入的启动参数（正式安装包里主进程不会传）
const isFakeScreen = process.argv.includes('--ppdesk-fake-screen');
const modeArg = process.argv.find((a) => a.startsWith('--ppdesk-fake-screen-mode='));
const fakeScreenMode = isFakeScreen && modeArg ? modeArg.slice('--ppdesk-fake-screen-mode='.length) : 'anim';

contextBridge.exposeInMainWorld('ppdesk', {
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
  // 本机光标在该显示器上的位置 {x, y}（0..1），不在该显示器上时为 null
  getCursor: (displayId) => ipcRenderer.invoke('host:cursor', displayId),
  // 分辨率：列出支持的分辨率 {supported, reason?, modes:[{w,h,current,native}], current, original}；
  // 修改 / 恢复原分辨率 {ok, w, h, reason?, msg?}。会话结束时主进程自动恢复。
  resolutionList: (displayId) => ipcRenderer.invoke('host:resList', String(displayId)),
  resolutionSet: (displayId, w, h) => ipcRenderer.invoke('host:resSet', String(displayId), w, h),
  resolutionReset: (displayId) => ipcRenderer.invoke('host:resReset', String(displayId)),
  // 连接建立后核对 DTLS 远端证书（getStats 读出的 [{algorithm, fingerprint, der}]），返回 true 才算对端可信
  verifyDtls: (certs) => ipcRenderer.invoke('session:verifyDtls', certs),
  readClipboard: () => ipcRenderer.invoke('clip:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clip:write', text),
  saveFileStart: (id, name, size) => ipcRenderer.invoke('host:fileStart', id, name, size),
  saveFileChunk: (id, buf) => ipcRenderer.invoke('host:fileChunk', id, buf),
  saveFileEnd: (id) => ipcRenderer.invoke('host:fileEnd', id),
  saveFileAbort: (id) => ipcRenderer.send('host:fileAbort', id),
  sessionReady: () => ipcRenderer.send('host:ready'),
  close: (reason) => ipcRenderer.send('host:close', typeof reason === 'string' ? reason : 'host-closed'),
  isFakeScreen,
  fakeScreenMode,
});
