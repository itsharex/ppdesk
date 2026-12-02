// 首帧耗时测量（本机两个实例 + 本地信令服务器，被控端假屏幕）：反复连接 N 次，在控制端 viewer 页面里记
//   提交验证码 → 收到 offer（setRemoteDescription）→ connectionState=connected → 首帧（video loadeddata）
// 用来对比改动前后的连接耗时（例如 DTLS 证书核对闸门：connected 之后才放行画面）。
// 用法：E2E_PORT=8878 node test/latency/first-frame.mjs [次数=8] [模式=anim|desktop]
//   PPDESK_ROOT=<另一份代码目录> 可以测别的版本（例如 git archive 出来的 origin/main）；
//   PPDESK_ROOT_A / PPDESK_ROOT_B 分别指定被控端 / 控制端的代码，测新旧版本互通。
//   每次连上后在画面上移动鼠标，确认被控端（假输入 input-log.jsonl）收到了输入。
//   desktop 模式是静止画面（内容不变就不出新帧），用来确认「核对通过后才打开编码」不会等不到首帧。
import { _electron as electron } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(process.env.PPDESK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const ROOT_A = path.resolve(process.env.PPDESK_ROOT_A || ROOT);
const ROOT_B = path.resolve(process.env.PPDESK_ROOT_B || ROOT);
const PORT = Number(process.env.E2E_PORT || 8877);
const N = Number(process.argv[2] || 8);
const MODE = process.argv[3] || 'anim';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-ff-'));
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, desc, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (_) { /* retry */ }
    await sleep(50);
  }
  throw new Error('等待超时：' + desc);
}

async function launch(root, dir, env) {
  const e = { ...process.env, PPDESK_SERVER: `ws://127.0.0.1:${PORT}`, PPDESK_USER_DATA: dir, ...env };
  delete e.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: [root], cwd: root, env: e, timeout: 60000 });
  cleanups.push(() => app.close().catch(() => {}));
  const main = await app.firstWindow();
  await main.waitForLoadState('domcontentloaded');
  return { app, main };
}

const cfg = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const hostWindows = (inst) => inst.app.windows().filter((w) => { try { return w.url().includes('/host/'); } catch (_) { return false; } });

function stats(a) {
  const s = [...a].sort((x, y) => x - y);
  const avg = s.reduce((x, y) => x + y, 0) / s.length;
  return `中位 ${s[Math.floor(s.length / 2)].toFixed(0)}ms  平均 ${avg.toFixed(0)}ms  最小 ${s[0].toFixed(0)}  最大 ${s[s.length - 1].toFixed(0)}`;
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_FILE: path.join(TMP, 'devices.json'), ICE_SERVERS: '[]' },
    stdio: 'ignore',
  });
  cleanups.push(() => server.kill('SIGTERM'));
  await waitFor(() => fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok), '信令服务器');

  const dirA = path.join(TMP, 'A');
  const dirB = path.join(TMP, 'B');
  const A = await launch(ROOT_A, dirA, { PPDESK_FAKE_SCREEN: '1', PPDESK_FAKE_SCREEN_MODE: MODE, PPDESK_FAKE_INPUT: '1' });
  const B = await launch(ROOT_B, dirB, {});
  const idA = await waitFor(async () => {
    const d = ((await A.main.textContent('#self-id')) || '').replace(/\s/g, '');
    return /^\d{9}$/.test(d) ? d : null;
  }, 'A 设备 ID');
  await waitFor(async () => /^\d{9}$/.test(((await B.main.textContent('#self-id')) || '').replace(/\s/g, '')), 'B 设备 ID');
  await A.main.click('.allow-switch .switch');
  await waitFor(() => cfg(dirA).allowRemote === true, 'A 允许远程');

  const rows = [];
  for (let i = 0; i < N + 1; i++) {
    const wp = B.app.waitForEvent('window', { timeout: 15000 });
    await B.main.evaluate((id) => window.ppdesk.connect(id), idA);
    const v = await wp;
    await v.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
    await v.evaluate(() => {
      const T = (window.__ff = {});
      const PC = window.RTCPeerConnection;
      const srd = PC.prototype.setRemoteDescription;
      PC.prototype.setRemoteDescription = function () {
        if (T.offer == null) T.offer = performance.now();
        const pc = this;
        pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'connected' && T.connected == null) T.connected = performance.now(); });
        return srd.apply(this, arguments);
      };
      document.getElementById('video').addEventListener('loadeddata', () => { if (T.frame == null) T.frame = performance.now(); });
    });
    await v.fill('#code-input', cfg(dirA).tempCode);
    await waitFor(() => v.isEnabled('#code-submit'), '提交按钮');
    await v.evaluate(() => { window.__ff.submit = performance.now(); document.getElementById('code-submit').click(); });
    const t = await waitFor(() => v.evaluate(() => (window.__ff.frame != null ? window.__ff : null)), '首帧', 20000);
    if (i > 0) rows.push(t); // 第一次是预热（编码器、GPU 进程初始化），不计
    // 输入能到达被控端（DTLS 证书核对通过后才放行）
    const inputLog = path.join(dirA, 'input-log.jsonl');
    const mm0 = fs.existsSync(inputLog) ? fs.readFileSync(inputLog, 'utf8').split('\n').filter((l) => l.includes('"mm"')).length : 0;
    const box = await v.locator('#video').boundingBox();
    await v.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await v.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 3 });
    await waitFor(() => fs.existsSync(inputLog) && fs.readFileSync(inputLog, 'utf8').split('\n').filter((l) => l.includes('"mm"')).length > mm0, '被控端收到鼠标移动', 5000);
    await v.evaluate(() => window.ppdesk.close('closed'));
    await waitFor(() => hostWindows(A).length === 0, 'A 会话结束');
    await sleep(300);
  }
  const total = rows.map((t) => t.frame - t.submit);
  const conn = rows.map((t) => t.connected - t.offer);
  const after = rows.map((t) => t.frame - t.connected);
  console.log(`被控端 ${ROOT_A}\n控制端 ${ROOT_B}\n模式 ${MODE}  次数 ${rows.length}（每次都收到画面、被控端收到鼠标输入）`);
  console.log(`  提交验证码 → 首帧      ${stats(total)}`);
  console.log(`  收到 offer → connected ${stats(conn)}`);
  console.log(`  connected → 首帧       ${stats(after)}`);
  console.log(JSON.stringify(rows.map((t) => ({ total: Math.round(t.frame - t.submit), afterConnected: Math.round(t.frame - t.connected) }))));
}

let code = 0;
try {
  await main();
} catch (e) {
  console.error(e);
  code = 1;
  // 失败时打出被控端 / 控制端日志的最后几十行，方便排查
  for (const who of ['A', 'B']) {
    const f = path.join(TMP, who, 'logs', 'ppdesk.log');
    if (fs.existsSync(f)) console.error(`---- ${who} 日志 ----\n` + fs.readFileSync(f, 'utf8').split('\n').slice(-40).join('\n'));
  }
}
for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {});
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(code);
