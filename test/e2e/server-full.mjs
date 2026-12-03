// 公共服务器会话已满（MAX_TOTAL_SESSIONS）时控制端的提示
// 用法：node test/e2e/server-full.mjs        （端口默认 8879，可用 E2E_PORT 换）
// 本机临时信令服务器（上限 1 个会话）+ 两个测试 ws 设备先占满名额 + 一个开发版 Electron 控制端去连 → 应看到「免费服务器使用人数已满」。
// 再用 SERVER_FULL_MESSAGE 起一次，确认显示服务器下发的文字。截图在 test/screenshots/e2e-server-full*.png
import { _electron as electron } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'server', 'package.json'));
const WebSocket = require('ws');
const PORT = Number(process.env.E2E_PORT || 8879);
const URL = `ws://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-full-'));
const SHOTS = path.join(ROOT, 'test', 'screenshots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await fn()) return; } catch (_) {}
    if (Date.now() > end) throw new Error('等待超时：' + what);
    await sleep(100);
  }
}

function startServer(extraEnv) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_FILE: path.join(TMP, 'srv', Math.random() + '.json'), ICE_SERVERS: '[]', MAX_TOTAL_SESSIONS: '1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/health`)).ok, '信令服务器').then(() => proc);
}

/** 测试用 ws 设备：注册后返回 { ws, id, next(type) } */
function wsDevice() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const q = [];
    const waiters = [];
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      const i = waiters.findIndex((w) => w.t === m.type);
      if (i >= 0) waiters.splice(i, 1)[0].r(m); else q.push(m);
    });
    const next = (t) => {
      const i = q.findIndex((m) => m.type === t);
      if (i >= 0) return Promise.resolve(q.splice(i, 1)[0]);
      return new Promise((r) => waiters.push({ t, r }));
    };
    ws.on('error', reject);
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'register', name: 'ws', platform: 'mac', version: '0.1.0' }));
      const m = await next('registered');
      resolve({ ws, id: m.deviceId, next, send: (o) => ws.send(JSON.stringify(o)) });
    });
  });
}

async function run(label, extraEnv, expectTitle, expectDetail) {
  const srv = await startServer(extraEnv);
  const cleanups = [() => srv.kill('SIGTERM')];
  try {
    // 两个 ws 设备先建一个会话，占满唯一的名额
    const busyCtrl = await wsDevice();
    const busyHost = await wsDevice();
    const target = await wsDevice();
    cleanups.push(() => { for (const d of [busyCtrl, busyHost, target]) d.ws.terminate(); });
    busyCtrl.send({ type: 'connect', targetId: busyHost.id, connId: 'busy1' });
    await busyHost.next('incoming');

    const dir = path.join(TMP, label);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ deviceName: '测试控制端', serverUrl: URL }));
    const env = { ...process.env, PPDESK_USER_DATA: dir, PPDESK_FAKE_SCREEN: '1', PPDESK_FAKE_INPUT: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.PPDESK_SERVER;
    const app = await electron.launch({ args: [ROOT], cwd: ROOT, env, timeout: 60000 });
    cleanups.push(() => app.close().catch(() => {}));
    const errors = [];
    app.on('window', (p) => p.on('pageerror', (e) => errors.push(e.message)));
    const main = await app.firstWindow();
    main.on('pageerror', (e) => errors.push(e.message));
    await main.waitForSelector('#partner-id', { timeout: 20000 });
    await waitFor(() => main.evaluate(() => /已连接/.test(document.body.innerText)), '客户端连上信令');

    await main.click('#partner-id');
    await main.keyboard.type(target.id, { delay: 15 });
    const viewerP = app.waitForEvent('window', { timeout: 15000 });
    await main.click('#btn-connect');
    const viewer = await viewerP;
    await viewer.waitForSelector('#ended-reason', { state: 'visible', timeout: 15000 });
    const title = await viewer.evaluate(() => document.querySelector('#ended-reason').parentElement.innerText);
    if (!(await viewer.isVisible('#btn-selfhost'))) throw new Error(`[${label}] 没有显示「自建服务器教程」按钮`);
    await viewer.screenshot({ path: path.join(SHOTS, `e2e-server-full${label === 'default' ? '' : '-' + label}.png`) });
    if (!title.includes(expectTitle)) throw new Error(`[${label}] 标题不对：${title}`);
    if (!title.includes(expectDetail)) throw new Error(`[${label}] 说明不对：${title}`);
    if (errors.length) throw new Error(`[${label}] 页面报错：${errors.join(' | ')}`);
    console.log(`[${label}] 通过：${title.replace(/\n+/g, ' / ')}`);
  } finally {
    for (const c of cleanups.reverse()) { try { await c(); } catch (_) {} }
    await sleep(300);
  }
}

try {
  await run('default', {}, '免费服务器使用人数已满', '自己搭建服务器');
  await run('message', { SERVER_FULL_MESSAGE: '测试：服务器下发的提示文字' }, '免费服务器使用人数已满', '测试：服务器下发的提示文字');
  console.log('全部通过');
} catch (e) {
  console.error('失败：' + (e && e.stack || e));
  process.exitCode = 1;
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
