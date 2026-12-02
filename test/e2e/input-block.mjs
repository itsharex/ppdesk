// 核心不变量测试：被控端主进程 UI 线程被阻塞期间，控制端的输入仍然被注入。
//
// 背景（docs/field-notes.md「被控端远程点最小化后卡死」）：远程点到 PP远程 自己窗口的标题栏按钮时，
// Windows 让主进程 UI 线程停在模态跟踪循环里等鼠标抬起；注入如果在主进程做，「抬起」就永远注入不了。
// 本测试在 mac 上用 busy-wait 模拟「主进程 UI 线程卡住 N 秒」，期间从控制端移动鼠标、点击、按键，
// 检查被控端 input-log.jsonl（PPDESK_FAKE_INPUT）里有时间戳落在阻塞区间内的事件，且来自注入子进程（via:'utility'）。
//
// 运行：
//   node test/e2e/input-block.mjs            # 子进程通路（自动设 PPDESK_INPUT_UTILITY=1），期望阻塞期间照常注入；
//                                            # 再杀掉子进程：本会话回退主进程注入，下次会话重启子进程
//   node test/e2e/input-block.mjs --control  # 对照：PPDESK_INPUT_UTILITY=0（主进程注入），期望阻塞期间一条都注入不了
// 端口：E2E_PORT（默认 8879）。
import { _electron as electron } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.E2E_PORT || 8879);
const CONTROL = process.argv.includes('--control');
const BLOCK_MS = Number(process.env.BLOCK_MS || 3000);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-block-'));
const DIR_A = path.join(TMP, 'userA');
const DIR_B = path.join(TMP, 'userB');
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t00 = Date.now();
const log = (...a) => console.log(`[block ${((Date.now() - t00) / 1000).toFixed(1)}s]`, ...a);

async function waitFor(fn, desc, timeout = 15000, interval = 150) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时（${timeout}ms）：${desc}${last instanceof Error ? '，最后错误：' + last.message : ''}`);
}

function readInputLog() {
  const f = path.join(DIR_A, 'input-log.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function startServer() {
  const busy = await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false);
  if (busy) throw new Error(`端口 ${PORT} 已被占用（设 E2E_PORT 换端口）`);
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_FILE: path.join(TMP, 'server', 'devices.json'), ICE_SERVERS: '[]' },
    stdio: 'ignore',
  });
  cleanups.push(() => { if (proc.exitCode === null) proc.kill('SIGTERM'); });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/health`)).ok, '信令服务器 /health');
}

async function launch(userData, extraEnv) {
  const env = { ...process.env, PPDESK_SERVER: `ws://127.0.0.1:${PORT}`, PPDESK_USER_DATA: userData, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env, timeout: 60000 });
  cleanups.push(() => app.close().catch(() => {}));
  const main = await app.firstWindow();
  await main.waitForLoadState('domcontentloaded');
  // 两个实例共享系统剪贴板：打桩，不动用户的剪贴板
  await app.evaluate(({ clipboard }) => {
    clipboard.readText = () => '';
    clipboard.writeText = () => {};
  });
  return { app, main };
}

const selfId = async (page) => {
  const d = ((await page.textContent('#self-id')) || '').replace(/\s/g, '');
  return /^\d{9}$/.test(d) ? d : null;
};

async function main() {
  await startServer();
  const A = await launch(DIR_A, {
    PPDESK_FAKE_SCREEN: '1',
    PPDESK_FAKE_INPUT: '1',
    PPDESK_INPUT_UTILITY: CONTROL ? '0' : '1',
  });
  const B = await launch(DIR_B, {});
  const idA = await waitFor(() => selfId(A.main), 'A 设备 ID', 20000);
  await waitFor(() => selfId(B.main), 'B 设备 ID', 20000);
  await A.main.click('.allow-switch .switch');
  await waitFor(async () => JSON.parse(fs.readFileSync(path.join(DIR_A, 'config.json'), 'utf8')).allowRemote === true, 'A 允许远程');
  const code = (await A.main.textContent('#self-code')).trim();

  async function connect(c) {
    await B.main.fill('#partner-id', '');
    await B.main.click('#partner-id');
    await B.main.keyboard.type(idA, { delay: 10 });
    const vp = B.app.waitForEvent('window', { timeout: 15000 });
    await B.main.click('#btn-connect');
    const v = await vp;
    await v.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
    await v.fill('#code-input', c);
    await v.click('#code-submit');
    await waitFor(() => v.evaluate(() => document.getElementById('video').videoWidth > 0), '收到画面', 30000);
    await sleep(800);
    const hp = await waitFor(() => A.app.windows().find((p) => !p.isClosed() && p.url().includes('/renderer/host/')), 'A 的 host 窗口');
    return { viewer: v, hostPage: hp };
  }
  const { viewer, hostPage } = await connect(code);
  const via = await hostPage.evaluate(() => window.ppdesk.inputVia());
  log(`被控端输入通路：${via}（${CONTROL ? '对照组：主进程注入' : '子进程注入'}）`);

  const box = await viewer.locator('#video').boundingBox();
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  // 先确认通路正常
  await viewer.mouse.move(...at(0.2, 0.2));
  await waitFor(() => readInputLog().some((e) => e.t === 'mm'), '阻塞前输入正常', 5000);

  const before = readInputLog().length;
  log(`阻塞被控端主进程 ${BLOCK_MS}ms（busy-wait），期间从控制端移动、按下/抬起左键、按键`);
  const blockP = A.app.evaluate((_e, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { /* busy-wait：模拟 UI 线程卡在模态循环里 */ }
    return { t0, t1: Date.now() };
  }, BLOCK_MS);
  await sleep(400);
  const sent = [];
  for (let i = 0; i < 5; i++) {
    await viewer.mouse.move(...at(0.3 + i * 0.1, 0.5));
    sent.push('mm');
    await sleep(60);
  }
  await viewer.mouse.down({ button: 'left' });
  await sleep(80);
  await viewer.mouse.up({ button: 'left' });
  await viewer.keyboard.press('KeyB');
  const sentEnd = Date.now();
  const { t0, t1 } = await blockP;
  log(`主进程阻塞区间 ${new Date(t0).toISOString().slice(11, 23)} ~ ${new Date(t1).toISOString().slice(11, 23)}（${t1 - t0}ms），控制端最后一次操作在阻塞开始后 ${sentEnd - t0}ms`);
  if (sentEnd > t1) throw new Error('控制端操作没能在阻塞期间发完（机器太慢？调大 BLOCK_MS）');

  // 等阻塞结束后补进来的事件也写完
  await waitFor(() => readInputLog().slice(before).some((e) => e.t === 'ku' && e.code === 'KeyB'), '阻塞结束后所有事件都已注入', 8000);
  const evts = readInputLog().slice(before);
  const during = evts.filter((e) => e.ts >= t0 && e.ts <= t1);
  const after = evts.filter((e) => e.ts > t1);
  const fmt = (list) => list.map((e) => `${e.t}${e.b !== undefined ? e.b : ''}${e.code ? ':' + e.code : ''}@+${e.ts - t0}ms${e.via ? '/' + e.via : ''}`).join(' ');
  log(`阻塞期间注入 ${during.length} 条：${fmt(during)}`);
  log(`阻塞结束后才注入 ${after.length} 条：${fmt(after)}`);

  const has = (list, fn) => list.some(fn);
  if (CONTROL) {
    if (via !== 'main') throw new Error('对照组应走主进程注入');
    if (during.length) throw new Error('对照组（主进程注入）在主进程阻塞期间不应注入任何事件，测试设计有问题');
    if (!has(after, (e) => e.t === 'mu' && e.b === 0)) throw new Error('对照组：阻塞结束后应补注入抬起');
    log('对照组符合预期：主进程卡住时一条输入都注入不了（与 Windows 模态循环自锁同理）');
  } else {
    if (via !== 'utility') throw new Error('应走子进程注入');
    const need = [
      ['mm', (e) => e.t === 'mm'],
      ['md 左键', (e) => e.t === 'md' && e.b === 0],
      ['mu 左键（抬起）', (e) => e.t === 'mu' && e.b === 0],
      ['kd KeyB', (e) => e.t === 'kd' && e.code === 'KeyB'],
      ['ku KeyB', (e) => e.t === 'ku' && e.code === 'KeyB'],
    ];
    const miss = need.filter(([, fn]) => !has(during, fn)).map(([n]) => n);
    if (miss.length) throw new Error('主进程阻塞期间以下事件没有被注入：' + miss.join('、'));
    if (!during.every((e) => e.via === 'utility')) throw new Error('阻塞期间的事件应全部来自注入子进程');
    log('通过：主进程 UI 线程卡住期间，移动、按下、抬起、按键都由注入子进程照常注入');

    // ---- 子进程崩溃：本会话自动回退到主进程注入；下次会话重新启动子进程 ----
    const logFile = path.join(DIR_A, 'logs', 'ppdesk.log');
    const readyPids = () => Array.from(fs.readFileSync(logFile, 'utf8').matchAll(/\[input-utility\] 已就绪 pid=(\d+)/g), (m) => Number(m[1]));
    const pid1 = (await waitFor(() => readyPids().pop(), 'ppdesk.log 里有注入子进程 pid'));
    // 崩溃前按住 Shift 和左键（只记在子进程里）：崩溃后应由主进程按子进程同步来的按下状态补抬起
    const n0 = readInputLog().length;
    await viewer.mouse.move(...at(0.6, 0.6));
    await viewer.keyboard.down('Shift');
    await viewer.mouse.down({ button: 'left' });
    await waitFor(() => {
      const l = readInputLog().slice(n0);
      return l.some((e) => e.t === 'kd' && e.code === 'ShiftLeft' && e.via === 'utility') && l.some((e) => e.t === 'md' && e.b === 0 && e.via === 'utility');
    }, '子进程注入了 Shift 和左键按下', 5000);
    await sleep(200); // 等按下状态同步到主进程
    const n0k = readInputLog().length;
    log(`按住 Shift 和左键时杀掉注入子进程 pid=${pid1}（模拟崩溃）`);
    process.kill(pid1, 'SIGKILL');
    await waitFor(async () => (await hostPage.evaluate(() => window.ppdesk.inputVia())) === 'main', '崩溃后 host 页面改走主进程注入', 5000);
    const orphan = await waitFor(() => readInputLog().slice(n0k).find((e) => e.t === 'release-all' && e.why === 'utility-exit'), '崩溃后主进程补抬起仍按着的键', 5000);
    if ('via' in orphan || JSON.stringify(orphan.buttons) !== '[0]' || !orphan.keys.includes('LeftShift')) {
      throw new Error('崩溃后补抬起不对：' + JSON.stringify(orphan));
    }
    log(`崩溃后主进程已补抬起：键 ${orphan.keys.join(',')}、鼠标键 ${orphan.buttons.join(',')}`);
    await viewer.mouse.up({ button: 'left' });
    await viewer.keyboard.up('Shift');
    const n1 = readInputLog().length;
    await viewer.mouse.move(...at(0.7, 0.7));
    const fb = await waitFor(() => readInputLog().slice(n1).find((e) => e.t === 'mm'), '崩溃后输入仍被注入（主进程）', 5000);
    if ('via' in fb) throw new Error('崩溃后应由主进程注入：' + JSON.stringify(fb));
    log('崩溃后本会话已回退到主进程注入');

    await hostPage.evaluate(() => window.ppdesk.close('test-crash'));
    await waitFor(() => !A.app.windows().some((p) => !p.isClosed() && p.url().includes('/renderer/host/')), 'A 的 host 窗口关闭', 10000);
    const code2 = JSON.parse(fs.readFileSync(path.join(DIR_A, 'config.json'), 'utf8')).tempCode;
    const s2 = await connect(code2);
    const via2 = await waitFor(async () => {
      const v = await s2.hostPage.evaluate(() => window.ppdesk.inputVia());
      return v === 'utility' ? v : null;
    }, '下次会话重新用注入子进程', 10000);
    const pid2 = readyPids().pop();
    if (!pid2 || pid2 === pid1) throw new Error('下次会话应重启注入子进程');
    const box2 = await s2.viewer.locator('#video').boundingBox();
    const n2 = readInputLog().length;
    await s2.viewer.mouse.move(box2.x + box2.width * 0.4, box2.y + box2.height * 0.4);
    const ev2 = await waitFor(() => readInputLog().slice(n2).find((e) => e.t === 'mm'), '新会话输入被注入', 5000);
    if (ev2.via !== 'utility') throw new Error('新会话应由重启后的子进程注入');
    log(`下次会话已重启注入子进程 pid=${pid2}，通路 ${via2}`);
  }
}

let failed = null;
try {
  await main();
} catch (e) {
  failed = e;
}
for (const fn of cleanups.reverse()) {
  try { await fn(); } catch (_) { /* ignore */ }
}
fs.rmSync(TMP, { recursive: true, force: true });
if (failed) {
  console.error('\n失败：', failed.stack || failed.message);
  process.exit(1);
}
console.log('\n输入阻塞测试通过' + (CONTROL ? '（对照组）' : ''));
process.exit(0);
