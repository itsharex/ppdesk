// 被控端内部打点（不改被控端代码）：被控端 PP远程 以
//   --remote-debugging-port=9222 --inspect=9229
// 启动（gwin.restartHost 可以做），这里经 ssh 隧道连上：
//   渲染进程（host.html）：用 Runtime.queryObjects 找到 RTCPeerConnection / ctrl 通道，
//     包装 ctrl.onmessage 记「收到 mm」的时刻；getStats 取编码耗时、抓屏帧率等。
//   主进程（Node inspector）：包装 input.handle 和 nut-js mouse.setPosition，记「开始处理 / 注入完成」时刻。
// 时刻都是被控端系统时间 Date.now()（ms）。渲染进程和主进程的 performance.timeOrigin 实测差 ~6ms，不能混用，所以统一用 Date.now()。
import { spawn } from 'node:child_process';

const LOCAL_RENDERER = 19222;
const LOCAL_MAIN = 19229;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
  }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.onopen = () => resolve(this);
      ws.onerror = (e) => reject(new Error('CDP 连接失败 ' + this.url + ' ' + (e.message || '')));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && this.pending.has(m.id)) {
          const { res, rej } = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) rej(new Error(m.error.message)); else res(m.result);
        }
      };
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, extra = {}) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...extra });
    if (r.exceptionDetails) throw new Error('evaluate 出错：' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

async function getJson(url) {
  const r = await fetch(url);
  return r.json();
}

async function tunnel(sshHost) {
  const p = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `${LOCAL_RENDERER}:127.0.0.1:9222`, '-L', `${LOCAL_MAIN}:127.0.0.1:9229`, sshHost], { stdio: 'ignore' });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try { await getJson(`http://127.0.0.1:${LOCAL_RENDERER}/json/version`); return p; } catch (e) { /* 还没好 */ }
    if (p.exitCode != null) break;
  }
  p.kill();
  throw new Error('ssh 隧道 / 被控端调试端口不可用（被控端要以 --remote-debugging-port=9222 --inspect=9229 启动）');
}

// 渲染进程里执行：包装 ctrl 通道的 onmessage
const RENDERER_INSTALL = `(() => {
  const H = window.__hl = window.__hl || { recv: [] };
  const now = () => Date.now();
  const out = [];
  for (const ch of window.__hlChans || []) {
    out.push(ch.label + ':' + ch.readyState + (ch.__hlWrapped ? '(已包装)' : ''));
    if ((ch.label !== 'ctrl' && ch.label !== 'input') || ch.readyState !== 'open' || ch.__hlWrapped) continue;
    const f = ch.onmessage;
    ch.onmessage = function (ev) {
      if (typeof ev.data === 'string' && ev.data.indexOf('{"t":"mm"') === 0) {
        try { const m = JSON.parse(ev.data); H.recv.push({ t: now(), x: m.x, y: m.y }); } catch (e) { /* ignore */ }
      }
      return f.apply(this, arguments);
    };
    ch.__hlWrapped = true;
  }
  const pcs = (window.__hlPcs || []).filter((p) => p.connectionState === 'connected');
  H.pc = pcs[pcs.length - 1] || null;
  return { chans: out, pcs: (window.__hlPcs || []).map((p) => p.connectionState) };
})()`;

const RENDERER_SNAPSHOT = `(async () => {
  const pc = window.__hl && window.__hl.pc;
  if (!pc) return null;
  const r = await pc.getStats();
  let outbound = null; const sources = {};
  r.forEach((s) => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') outbound = Object.assign({}, s);
    else if (s.type === 'media-source' && s.kind === 'video') sources[s.id] = Object.assign({}, s);
  });
  const source = outbound && sources[outbound.mediaSourceId] || Object.values(sources)[0] || null;
  return { outbound, source };
})()`;

// 主进程里执行：包装 input.handle 和 nut-js 的 mouse.setPosition
const MAIN_INSTALL = `(() => {
  if (globalThis.__ml) return 'already';
  const M = process.mainModule;
  if (!M) return 'no mainModule';
  const input = M.require('./input');
  const nut = M.require('@nut-tree-fork/nut-js');
  const now = () => Date.now();
  const ML = globalThis.__ml = { handle: [], inject: [], last: null };
  const oh = input.handle;
  input.handle = function (evt) {
    if (evt && evt.t === 'mm') { ML.last = { x: evt.x, y: evt.y }; ML.handle.push({ t: now(), x: evt.x, y: evt.y }); }
    return oh.apply(this, arguments);
  };
  const sp = nut.mouse.setPosition;
  nut.mouse.setPosition = async function (p) {
    const t0 = now(); const norm = ML.last;
    const r = await sp.apply(this, arguments);
    ML.inject.push({ t0, t1: now(), px: p.x, py: p.y, x: norm && norm.x, y: norm && norm.y });
    return r;
  };
  return 'ok';
})()`;

export async function attachHost(sshHost) {
  const tun = await tunnel(sshHost);
  const targets = await getJson(`http://127.0.0.1:${LOCAL_RENDERER}/json/list`);
  const page = targets.find((t) => t.type === 'page' && /host\.html/.test(t.url));
  if (!page) throw new Error('找不到被控端 host.html：' + targets.map((t) => t.url).join(', '));
  const r = await new Cdp(page.webSocketDebuggerUrl.replace(/127\.0\.0\.1:\d+|localhost:\d+/, `127.0.0.1:${LOCAL_RENDERER}`)).open();
  // queryObjects：找出页面里所有 RTCPeerConnection / RTCDataChannel 实例
  for (const [cls, name] of [['RTCPeerConnection', '__hlPcs'], ['RTCDataChannel', '__hlChans']]) {
    const proto = await r.send('Runtime.evaluate', { expression: cls + '.prototype' });
    const q = await r.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId });
    await r.send('Runtime.callFunctionOn', { objectId: q.objects.objectId, functionDeclaration: `function () { window.${name} = Array.from(this); return this.length; }`, returnByValue: true });
  }
  const info = await r.eval(RENDERER_INSTALL);
  if (!info.chans.some((c) => /^ctrl:open/.test(c))) throw new Error('被控端没有打开的 ctrl 通道：' + JSON.stringify(info));

  let m = null;
  try {
    const list = await getJson(`http://127.0.0.1:${LOCAL_MAIN}/json/list`);
    m = await new Cdp(list[0].webSocketDebuggerUrl.replace(/127\.0\.0\.1:\d+|localhost:\d+|\[::1\]:\d+/, `127.0.0.1:${LOCAL_MAIN}`)).open();
    const res = await m.eval(MAIN_INSTALL, { includeCommandLineAPI: true });
    if (res !== 'ok' && res !== 'already') throw new Error(res);
  } catch (e) {
    console.warn('[host-cdp] 主进程打点不可用：', e.message);
    if (m) m.close();
    m = null;
  }

  return {
    info,
    async snapshot() { return r.eval(RENDERER_SNAPSHOT); },
    async takeEvents() {
      const recv = await r.eval('(() => { const a = window.__hl.recv; window.__hl.recv = []; return a; })()');
      let handle = null;
      let inject = null;
      if (m) {
        const x = await m.eval('(() => { const o = { handle: __ml.handle, inject: __ml.inject }; __ml.handle = []; __ml.inject = []; return o; })()');
        handle = x.handle;
        inject = x.inject;
      }
      return { recv, handle, inject };
    },
    async close() {
      r.close();
      if (m) m.close();
      tun.kill();
    },
  };
}
