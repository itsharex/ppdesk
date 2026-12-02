'use strict';
// 被控端隐藏窗口 preload：暴露 window.ppdesk（见 SPEC 第 6 节 host-preload.js）
const { contextBridge, ipcRenderer } = require('electron');

// 只认主进程传入的启动参数（正式安装包里主进程不会传）
const isFakeScreen = process.argv.includes('--ppdesk-fake-screen');
const modeArg = process.argv.find((a) => a.startsWith('--ppdesk-fake-screen-mode='));
const fakeScreenMode = isFakeScreen && modeArg ? modeArg.slice('--ppdesk-fake-screen-mode='.length) : 'anim';

// ---- 输入直连通道 ----
// 主进程在页面加载完成后可能交付一个 MessagePort（Windows 默认），另一端是输入注入子进程（utilityProcess）：
// 有它时输入事件、光标查询直接发给子进程，不经主进程 UI 线程（主进程卡在 Windows 模态循环里时输入照常注入）；
// 没有或子进程退出（主进程发 host:inputPortLost）时走原来的 IPC，由主进程注入。
let inputPort = null;
let portCursor = false;
let cursorSeq = 0;
const cursorWaits = new Map(); // id -> {resolve, reject, timer}
const signalCallbacks = new Set();

function dropInputPort() {
  const p = inputPort;
  inputPort = null;
  portCursor = false;
  for (const w of cursorWaits.values()) {
    clearTimeout(w.timer);
    w.reject(new Error('输入通道已关闭'));
  }
  cursorWaits.clear();
  if (p) {
    try { p.close(); } catch (_) { /* ignore */ }
  }
}

ipcRenderer.on('host:inputPort', (e, info) => {
  const p = e.ports && e.ports[0];
  if (!p) return;
  dropInputPort();
  inputPort = p;
  portCursor = !!(info && info.cursor);
  p.onmessage = (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.k === 'toast' && typeof m.msg === 'string') {
      // 子进程注入失败等提示：与主进程发来的 {kind:'toast'} 一样交给页面转发给控制端
      for (const cb of signalCallbacks) {
        try { cb({ kind: 'toast', msg: m.msg }); } catch (_) { /* ignore */ }
      }
    } else if (m.k === 'cur') {
      const w = cursorWaits.get(m.id);
      if (!w) return;
      cursorWaits.delete(m.id);
      clearTimeout(w.timer);
      if (m.err) w.reject(new Error('读取光标失败'));
      else w.resolve(cursorFromPort(m.p));
    }
  };
  // 子进程那头断了（崩溃 / 被杀）：Chromium 支持 MessagePort 的 close 事件时，比主进程的 host:inputPortLost 更早改走 IPC，
  // 缩短事件被投到失效 port 上静默丢掉的窗口期（丢掉的抬起由主进程按子进程同步的按下状态补上，见 input-utility.js）
  p.addEventListener('close', () => { if (inputPort === p) dropInputPort(); });
  p.start();
});
ipcRenderer.on('host:inputPortLost', () => dropInputPort());

// 子进程回的光标：{x, y, shape?}，与主进程 host:cursor 格式一致；形状只放行 'arrow' / 'ew-resize' 这类短名，页面再按白名单过滤
function cursorFromPort(p) {
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  const out = { x: p.x, y: p.y };
  if (typeof p.shape === 'string' && /^[a-z-]{2,16}$/.test(p.shape)) out.shape = p.shape;
  return out;
}

function sendInput(evt) {
  if (inputPort) {
    try {
      inputPort.postMessage({ k: 'in', e: evt });
      return;
    } catch (_) {
      dropInputPort();
    }
  }
  ipcRenderer.send('host:input', evt);
}

function getCursor(displayId) {
  if (inputPort && portCursor) {
    return new Promise((resolve, reject) => {
      const id = ++cursorSeq;
      const timer = setTimeout(() => {
        if (cursorWaits.delete(id)) reject(new Error('读取光标超时'));
      }, 1000);
      cursorWaits.set(id, { resolve, reject, timer });
      try {
        inputPort.postMessage({ k: 'cur', id, d: String(displayId) });
      } catch (e) {
        cursorWaits.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }
  return ipcRenderer.invoke('host:cursor', displayId);
}

contextBridge.exposeInMainWorld('ppdesk', {
  getSession: () => ipcRenderer.invoke('host:getSession'),
  getDisplays: () => ipcRenderer.invoke('host:getDisplays'),
  sendSignal: (data) => ipcRenderer.send('session:sendSignal', data),
  // 本地事件：{kind:'toast', msg}（主进程注入失败等提示，host 应转发为 ctrl 通道 {t:'toast', msg}）
  onSignal: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('session:signal', listener);
    signalCallbacks.add(cb);
    ipcRenderer.send('session:subscribe');
    return () => {
      ipcRenderer.removeListener('session:signal', listener);
      signalCallbacks.delete(cb);
    };
  },
  input: sendInput,
  // 本机光标在该显示器上的位置 {x, y, shape?}（0..1；shape 为指针形状，取不到时没有），不在该显示器上时为 null
  getCursor,
  // 输入当前走哪条通路：'utility'（直连注入子进程）/ 'main'（主进程）。测试与日志用
  inputVia: () => (inputPort ? 'utility' : 'main'),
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
  // 收到主进程的 {kind:'bye'}（会话结束、马上销毁本窗口）并关掉连接后调用：主进程不必再等，立即销毁窗口
  tornDown: () => ipcRenderer.send('session:tornDown'),
  isFakeScreen,
  fakeScreenMode,
});
