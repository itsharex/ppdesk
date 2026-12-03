'use strict';
// 控制端会话窗口 preload：暴露 window.ppdesk（见 SPEC 第 6 节 viewer-preload.js）
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';

function subscribe(channel, cb, onSubscribe) {
  if (typeof cb !== 'function') return () => {};
  const listener = (_e, data) => cb(data);
  ipcRenderer.on(channel, listener);
  if (onSubscribe) onSubscribe();
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('ppdesk', {
  platform,
  getSession: () => ipcRenderer.invoke('viewer:getSession'),
  // remember：勾了「记住密码（下次自动连接）」；只有对方确认是固定密码时主进程才加密保存
  submitCode: (code, remember) => ipcRenderer.send('viewer:submitCode', code, remember === true),
  sendSignal: (data) => ipcRenderer.send('session:sendSignal', data),
  // 订阅后主进程才开始投递（之前收到的 challenge 等消息会排队补发）
  onSignal: (cb) => subscribe('session:signal', cb, () => ipcRenderer.send('session:subscribe')),
  close: (reason) => ipcRenderer.send('viewer:close', typeof reason === 'string' ? reason : 'closed'),
  // viewer 本地判定会话结束（ICE 失败、超时等）：主进程通知对方并结束会话，窗口保留
  ended: (reason) => ipcRenderer.send('viewer:ended', typeof reason === 'string' ? reason : 'closed'),
  // 进入远程画面时为 true：本地菜单快捷键（Cmd+Q/W 等）转发给远端；其它阶段为 false，保证能 ⌘V 粘贴验证码
  setCaptureKeys: (v) => ipcRenderer.send('viewer:setCaptureKeys', !!v),
  setTitle: (title) => ipcRenderer.send('viewer:setTitle', String(title)),
  // 连接建立后核对 DTLS 远端证书（getStats 读出的 [{algorithm, fingerprint, der}]），返回 true 才算对端可信
  verifyDtls: (certs) => ipcRenderer.invoke('session:verifyDtls', certs),
  readClipboard: () => ipcRenderer.invoke('clip:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clip:write', text),
  // 公共服务器人数已满时打开自建服务器教程（地址由主进程固定）
  openSelfHostGuide: () => ipcRenderer.send('viewer:openSelfHostGuide'),
  setFullScreen: (v) => ipcRenderer.send('viewer:setFullScreen', !!v),
  isFullScreen: () => ipcRenderer.invoke('viewer:isFullScreen'),
  onWindowFocus: (cb) => subscribe('viewer:focus', cb),
  rememberDevice: (dev) => {
    if (!dev || typeof dev !== 'object') return;
    ipcRenderer.send('viewer:remember', { id: dev.id, name: dev.name, platform: dev.platform });
  },
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (_) {
      return '';
    }
  },
});
