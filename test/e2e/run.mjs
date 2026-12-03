// PP远程 端到端测试：信令服务器 + 两个 Electron 实例（A 被控端 / B 控制端）
// 运行：npm run e2e
// 被控端使用 PPDESK_FAKE_SCREEN / PPDESK_FAKE_INPUT，不需要真实的屏幕录制、辅助功能权限。
import { _electron as electron } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.E2E_PORT || 8877);
const SERVER_URL = process.env.E2E_SERVER_URL || `ws://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'test', 'screenshots');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-e2e-'));
const DIR_A = path.join(TMP, 'userA');
const DIR_B = path.join(TMP, 'userB');
const DL_A = path.join(TMP, 'downloadsA');
const DL_B = path.join(TMP, 'downloadsB');
fs.mkdirSync(SHOTS, { recursive: true });
const Rtc = createRequire(import.meta.url)('../../src/renderer/common/rtc-common.js');
// 输入通路：Windows 默认、或 PPDESK_INPUT_UTILITY=1 时经注入子进程（utilityProcess，input-log 每行带 via:'utility'），
// 否则在主进程注入（input-log 行没有 via，格式与以前一致）。mac 上用 PPDESK_INPUT_UTILITY=1 把子进程通路也跑一遍。
const EXPECT_VIA = process.env.PPDESK_INPUT_UTILITY === '1' || (process.platform === 'win32' && process.env.PPDESK_INPUT_UTILITY !== '0') ? 'utility' : 'main';

const errors = [];
const cleanups = [];
let step = 0;

function log(...a) {
  console.log(`[e2e ${new Date().toISOString().slice(11, 23)}]`, ...a);
}
function stepLog(name) {
  step++;
  log(`步骤 ${step}：${name}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ---------------------------------------------------------------- 信令服务器
async function startServer() {
  const busy = await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false);
  if (busy) throw new Error(`端口 ${PORT} 已被占用，请先停掉占用它的进程（或设 E2E_PORT 换端口）`);
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_FILE: path.join(TMP, 'server', 'devices.json'),
      ICE_SERVERS: '[]', // 同机测试只用 host 候选，不依赖外网 STUN
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write('[server] ' + d));
  proc.stderr.on('data', (d) => {
    const s = String(d);
    process.stderr.write('[server:err] ' + s);
    errors.push(`[server stderr] ${s.trim()}`);
  });
  cleanups.push(() => {
    if (proc.exitCode === null) proc.kill('SIGTERM');
  });
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error('服务器已退出，端口可能被占用');
    const r = await fetch(`http://127.0.0.1:${PORT}/health`);
    return r.ok && (await r.json());
  }, '信令服务器 /health');
  log(`信令服务器已启动 pid=${proc.pid} 端口 ${PORT}`);
  return proc;
}

// ---------------------------------------------------------------- Electron 实例
function watchPage(tag, page) {
  const label = () => {
    try {
      return `${tag}:${path.basename(new URL(page.url()).pathname) || 'blank'}`;
    } catch (_) {
      return tag;
    }
  };
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`[${label()} console.error] ${msg.text()}`);
    if (process.env.E2E_VERBOSE) console.log(`  [${label()} ${msg.type()}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`[${label()} pageerror] ${err.message}`));
}

async function launch(tag, userData, extraEnv) {
  const env = { ...process.env, PPDESK_SERVER: SERVER_URL, PPDESK_USER_DATA: userData, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env, timeout: 60000 });
  cleanups.push(() => app.close().catch(() => {}));
  const proc = app.process();
  proc.stderr.on('data', (d) => {
    const s = String(d);
    if (process.env.E2E_VERBOSE) process.stderr.write(`[${tag} stderr] ${s}`);
    for (const line of s.split('\n')) {
      // Chromium 自身的噪声（GPU / 共享内存 / 安全提示等）不算应用错误
      if (!line.trim()) continue;
      if (/^\[\d+:\d+\/[\d.]+:(INFO|WARNING|VERBOSE)/.test(line)) continue;
      // Chromium 内部 ERROR 日志里已知无害的：会话关闭时 SCTP/DataChannel 中止
      if (/:ERROR:.*(dcsctp_transport|rtc_data_channel)\.cc.*(User-Initiated Abort|Close called)/.test(line)) continue;
      // macOS 输入法框架噪声、Playwright 调试器断开提示
      if (/IMKCFRunLoopWakeUpReliable|Debugger ending on|For help, see: https:\/\/nodejs.org/.test(line)) continue;
      if (/DevTools listening|Electron Security Warning|ExtensionDisabledByDefault|Failed to load the ANGLE|task_policy_set|CoreText note|SetApplicationIsDaemon|Unable to open the Keychain/.test(line)) continue;
      errors.push(`[${tag} main stderr] ${line}`);
    }
  });
  proc.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`[${tag} stdout] ${d}`));
  app.on('window', (p) => watchPage(tag, p));
  const main = await app.firstWindow();
  watchPage(tag, main);
  await main.waitForLoadState('domcontentloaded');

  // 剪贴板打桩：两个实例在同一台机器上共享系统剪贴板，而且不能动用户的剪贴板。
  // 让 clipboard.readText 返回 globalThis.__e2eClip，writeText 记录到 globalThis.__e2eWrites。
  await app.evaluate(({ clipboard }) => {
    globalThis.__e2eClip = '';
    globalThis.__e2eWrites = [];
    clipboard.readText = () => globalThis.__e2eClip;
    clipboard.writeText = (t) => {
      globalThis.__e2eWrites.push(String(t));
    };
  });
  // 鼠标位置打桩：被控端悬浮条按 screen.getCursorScreenPoint() 判断展开/缩回，
  // 测试用 globalThis.__e2eCursor 指定位置；没指定时当作在屏幕外，避免本机真实鼠标干扰。
  await app.evaluate(({ screen }) => {
    globalThis.__e2eCursor = null;
    screen.getCursorScreenPoint = () => globalThis.__e2eCursor || { x: -99999, y: -99999 };
  });
  // 指针形状打桩：被控端主进程的 cursor-shape（Windows 上读系统指针）换成 globalThis.__e2eShape
  await app.evaluate((_e, file) => {
    globalThis.__e2eShape = null;
    process.mainModule.require(file).get = () => globalThis.__e2eShape;
  }, path.join(ROOT, 'src', 'main', 'cursor-shape.js'));
  // 记录 powerSaveBlocker 的调用（被控期间应阻止系统睡眠，结束后恢复）
  await app.evaluate(({ powerSaveBlocker }) => {
    globalThis.__e2ePower = [];
    const start = powerSaveBlocker.start.bind(powerSaveBlocker);
    const stop = powerSaveBlocker.stop.bind(powerSaveBlocker);
    powerSaveBlocker.start = (type) => {
      const id = start(type);
      globalThis.__e2ePower.push({ op: 'start', type, id });
      return id;
    };
    powerSaveBlocker.stop = (id) => {
      globalThis.__e2ePower.push({ op: 'stop', id });
      return stop(id);
    };
  });
  return { app, main, tag };
}

/** 正在生效的 powerSaveBlocker：[{id, type}] */
function powerBlocks(inst) {
  return inst.app.evaluate(({ powerSaveBlocker }) => {
    const live = new Map();
    for (const e of globalThis.__e2ePower) {
      if (e.op === 'start') live.set(e.id, e.type);
      else live.delete(e.id);
    }
    return Array.from(live, ([id, type]) => ({ id, type, started: powerSaveBlocker.isStarted(id) }));
  });
}

// 被控端悬浮条窗口的位置大小
function overlayBounds(inst) {
  return inst.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/overlay/'));
    return w ? w.getBounds() : null;
  });
}
function setShape(inst, shape) {
  return inst.app.evaluate((_e, v) => { globalThis.__e2eShape = v; }, shape);
}
const videoCursor = (page) => page.evaluate(() => getComputedStyle(document.getElementById('video')).cursor);
function setCursor(inst, pt) {
  return inst.app.evaluate((_e, p) => {
    globalThis.__e2eCursor = p;
  }, pt);
}
const isMini = (b) => b && b.width <= 120 && b.height <= 24;
const isFull = (b) => b && b.width >= 240 && b.height >= 40;
// 悬浮条窗口的完整状态：位置大小、是否显示、不透明度
function overlayInfo(inst) {
  return inst.app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/overlay/'));
    if (!w) return null;
    return { bounds: w.getBounds(), visible: w.isVisible(), opacity: w.getOpacity(), wa: screen.getPrimaryDisplay().workArea };
  });
}
// 托盘 / 菜单栏（tray.js 的测试接口）
const TRAY_FILE = path.join(ROOT, 'src', 'main', 'tray.js');
function traySnap(inst) {
  return inst.app.evaluate((_e, f) => process.mainModule.require(f).debugSnapshot(), TRAY_FILE);
}
function trayClick(inst, label) {
  return inst.app.evaluate((_e, [f, l]) => process.mainModule.require(f).debugClick(l), [TRAY_FILE, label]);
}
const trayLabels = (t) => (t ? t.items.map((i) => i.label) : []);

// 控制端工具栏
const toolbarCollapsed = (page) => page.evaluate(() => document.getElementById('toolbar-wrap').classList.contains('collapsed'));
/** 像用户一样把鼠标移到窗口最顶部热区，等工具栏展开，再移到工具栏上 */
async function showToolbar(page) {
  // 工具栏可能正好在检查之后自动收起（上一步关菜单后排了 1.5 秒收起）：移上去后再确认一次，最多试 3 次
  for (let i = 0; i < 3; i++) {
    await showToolbarOnce(page);
    await sleep(60);
    if (!(await toolbarCollapsed(page))) return;
  }
  throw new Error('工具栏无法展开');
}
async function showToolbarOnce(page) {
  if (await toolbarCollapsed(page)) {
    const r = await page.evaluate(() => {
      const b = document.getElementById('toolbar-handle').getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    await page.mouse.move(r.x, r.y);
    await waitFor(async () => !(await toolbarCollapsed(page)), '鼠标停在中间把手上后工具栏展开', 3000, 50);
  }
  const box = await page.locator('#toolbar').boundingBox();
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
}

function windowsOf(inst, file) {
  return inst.app.windows().filter((p) => {
    try {
      return p.url().includes(`/renderer/${file}/`);
    } catch (_) {
      return false;
    }
  });
}

function readInputLog() {
  const f = path.join(DIR_A, 'input-log.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// 被控端分辨率 mock（PPDESK_FAKE_RESOLUTION=1）的调用记录
function readResLog() {
  const f = path.join(DIR_A, 'resolution-log.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const RES_RESTORE = () => path.join(DIR_A, 'resolution-restore.json');
const videoSize = (page) => page.evaluate(() => {
  const v = document.getElementById('video');
  return v.videoWidth + 'x' + v.videoHeight;
});
async function openResMenu(page) {
  await showToolbar(page);
  if (!(await page.evaluate(() => document.getElementById('menu-res').classList.contains('open')))) {
    await page.click('#menu-res [data-menu="res"]');
  }
  await page.waitForSelector('#res-list .menu-item', { state: 'visible', timeout: 3000 });
}

function readConfig(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
}

function readAppLog(dir) {
  const f = path.join(dir, 'logs', 'ppdesk.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
}

const SM_FILE = path.join(ROOT, 'src', 'main', 'session-manager.js');
const AUTH_FILE = path.join(ROOT, 'src', 'main', 'auth.js');

/**
 * 模拟信令中间人篡改 SDP（Rust 版 3aa1588 的构造）：把合法指纹藏在孤立 \r 后面（只有按 JS 正则提取的 fmac 看得到），
 * 再加一条末尾带 U+0085 的中间人指纹（只有对值做 Unicode trim 的解析器看得到）。fmac 是篡改前算的，照样能对上。
 * kind：要篡改哪种消息（被控端发出的 offer / 控制端发出的 answer）。在发送方的主进程里包装 SessionManager._sendSignal。
 */
function installSdpTamper(inst, kind) {
  return inst.app.evaluate((_e, [file, kind]) => {
    const SM = process.mainModule.require(file).SessionManager;
    if (!globalThis.__e2eSend0) globalThis.__e2eSend0 = SM.prototype._sendSignal;
    globalThis.__e2eTampered = 0;
    SM.prototype._sendSignal = function (connId, data) {
      if (data && data.kind === kind && typeof data.sdp === 'string') {
        const m = /\r\na=fingerprint:(\S+ \S+)\r\n/.exec(data.sdp);
        if (m) {
          const evil = 'sha-256 ' + Array(32).fill('AB').join(':');
          const sdp = data.sdp.split(`a=fingerprint:${m[1]}\r\n`).join(`a=fingerprint:${evil}\u0085\r\na=x-pad:1\ra=fingerprint:${m[1]}\r\n`);
          data = { ...data, sdp };
          globalThis.__e2eTampered++;
        }
      }
      return globalThis.__e2eSend0.call(this, connId, data);
    };
  }, [SM_FILE, kind]);
}

/**
 * 模拟「fmac 覆盖的指纹」与「WebRTC 实际握手的证书」不一致（即 SDP 解析差异被利用之后的状态）：
 * 控制端主进程记下的认证指纹换成一条假的，渲染进程拿到的仍是真的（让 SDP 那层检查放行），
 * 只剩连接建立后的 getStats 证书核对能发现问题。
 */
function installFpMismatch(inst) {
  return inst.app.evaluate((_e, [smFile, authFile]) => {
    const SM = process.mainModule.require(smFile).SessionManager;
    const auth = process.mainModule.require(authFile);
    if (!globalThis.__e2eVerify0) globalThis.__e2eVerify0 = auth.verifySignedSdp;
    if (!globalThis.__e2eDeliver0) globalThis.__e2eDeliver0 = SM.prototype._deliverViewer;
    auth.verifySignedSdp = function (...a) {
      const r = globalThis.__e2eVerify0.apply(this, a);
      if (!r.ok || a[1] !== 'offer') return r;
      globalThis.__e2eRealFps = r.fingerprints;
      return { ...r, fingerprints: ['sha-256 ' + Array(32).fill('00').join(':')] };
    };
    SM.prototype._deliverViewer = function (c, data) {
      if (data && data.kind === 'offer') data = { ...data, fps: globalThis.__e2eRealFps };
      return globalThis.__e2eDeliver0.call(this, c, data);
    };
  }, [SM_FILE, AUTH_FILE]);
}

function removeTampers(inst) {
  return inst.app.evaluate((_e, [smFile, authFile]) => {
    const SM = process.mainModule.require(smFile).SessionManager;
    const auth = process.mainModule.require(authFile);
    if (globalThis.__e2eSend0) SM.prototype._sendSignal = globalThis.__e2eSend0;
    if (globalThis.__e2eDeliver0) SM.prototype._deliverViewer = globalThis.__e2eDeliver0;
    if (globalThis.__e2eVerify0) auth.verifySignedSdp = globalThis.__e2eVerify0;
  }, [SM_FILE, AUTH_FILE]);
}

const fmt = (id) => id.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');

async function shot(page, name) {
  const file = path.join(SHOTS, `e2e-${name}.png`);
  await page.screenshot({ path: file }).catch((e) => log('截图失败', name, e.message));
}

// ---------------------------------------------------------------- 主流程
async function main() {
  if (!process.env.E2E_SERVER_URL) await startServer();

  stepLog('启动 A（被控端，假屏幕 + 假输入 + 分辨率 mock）和 B（控制端）');
  // 模拟上次被控时改了分辨率（1280×720 → 1600×900）后程序崩溃：A 启动时应自动恢复成 1280×720
  fs.mkdirSync(DIR_A, { recursive: true });
  fs.writeFileSync(path.join(DIR_A, 'fake-resolution.json'), JSON.stringify({ w: 1600, h: 900 }));
  fs.writeFileSync(RES_RESTORE(), JSON.stringify({ entries: { 'fake-1': { device: 'fake-1', displayId: 'fake-1', platform: 'mock', mode: { w: 1280, h: 720, hz: 60, bpp: 32 }, savedAt: Date.now() } } }));
  const A = await launch('A', DIR_A, {
    ...(process.env.E2E_REAL_SCREEN ? {} : { PPDESK_FAKE_SCREEN: '1' }),
    PPDESK_FAKE_INPUT: '1',
    PPDESK_FAKE_RESOLUTION: '1',
    PPDESK_DOWNLOAD_DIR: DL_A,
    PPDESK_NO_NOTIFY: '1', // 「提示条已隐藏」不弹真的系统通知（内容记在托盘测试接口里）
    PPDESK_FAKE_SAFESTORAGE: '1', // 不碰系统钥匙串（固定密码 / 记住的密码）
  });
  const B = await launch('B', DIR_B, { PPDESK_DOWNLOAD_DIR: DL_B, PPDESK_FAKE_SAFESTORAGE: '1' });

  // 等两边都注册上
  const idA = await waitFor(async () => {
    const t = (await A.main.textContent('#self-id')) || '';
    const d = t.replace(/\s/g, '');
    return /^\d{9}$/.test(d) ? d : null;
  }, 'A 显示设备 ID', 20000);
  const idB = await waitFor(async () => {
    const d = ((await B.main.textContent('#self-id')) || '').replace(/\s/g, '');
    return /^\d{9}$/.test(d) ? d : null;
  }, 'B 显示设备 ID', 20000);
  assert(idA !== idB, 'A、B 的 ID 应不同');
  await waitFor(() => !fs.existsSync(RES_RESTORE()), 'A 启动时恢复上次残留的分辨率并删除恢复记录', 8000);
  const startRestore = readResLog();
  assert(startRestore.length === 1 && startRestore[0].op === 'restore' && startRestore[0].w === 1280 && startRestore[0].h === 720,
    '启动时应把残留的 1600×900 恢复成 1280×720：' + JSON.stringify(startRestore));
  log(`A=${fmt(idA)}  B=${fmt(idB)}`);

  stepLog('A 打开「允许他人远程协助」');
  assert(readConfig(DIR_A).allowRemote === false, '默认应关闭允许远程协助');
  await A.main.click('.allow-switch .switch');
  await waitFor(() => readConfig(DIR_A).allowRemote === true, 'A 的 allowRemote 写入配置');
  assert(await A.main.isChecked('#sw-allow'), '开关应为选中');
  const codeA = (await A.main.textContent('#self-code')).trim();
  assert(/^[A-HJ-NP-Z2-9]{8}$/.test(codeA), `A 的验证码格式不对：${codeA}`);
  assert(codeA === readConfig(DIR_A).tempCode, '界面验证码与配置一致');
  log(`A 验证码 ${codeA}`);
  await sleep(600); // 等开关动画和提示结束再截图
  await shot(A.main, '01-host-main');

  stepLog('B 输入 A 的 ID 并点击连接');
  await B.main.click('#partner-id');
  await B.main.keyboard.type(idA, { delay: 20 });
  assert((await B.main.inputValue('#partner-id')) === fmt(idA), 'ID 输入框应自动 3-3-3 格式化');
  assert(await B.main.isEnabled('#btn-connect'), '9 位后连接按钮可用');
  const viewerPromise = B.app.waitForEvent('window', { timeout: 15000 });
  await B.main.click('#btn-connect');
  const viewer = await viewerPromise;
  await viewer.waitForLoadState('domcontentloaded');
  assert(viewer.url().includes('/renderer/viewer/viewer.html'), 'B 打开了 viewer 窗口');

  stepLog('先输入错误验证码，应提示错误并可重试');
  await viewer.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  await shot(viewer, '02-viewer-auth');
  const wrong = codeA === 'WRONG234' ? 'WRONG235' : 'WRONG234';
  await viewer.fill('#code-input', wrong);
  await viewer.click('#code-submit');
  await waitFor(async () => /验证码错误/.test((await viewer.textContent('#auth-error')) || ''), '错误提示');
  const errText = await viewer.textContent('#auth-error');
  assert(/4/.test(errText), `应提示剩余 4 次：${errText}`);
  log(`错误提示：${errText.trim()}`);
  await shot(viewer, '03-viewer-bad-code');

  stepLog('输入正确验证码（小写，验证不区分大小写），等待真实画面');
  // 记录 viewer 每条通道发出的鼠标移动（鼠标移动应走 input 通道，停下后经 ctrl 补发最后位置）
  await viewer.evaluate(() => {
    window.__e2eMm = { ctrl: 0, input: 0 };
    window.__e2eSent = []; // 'ctrl:mm' / 'input:mm' / 'ctrl:wh' …（看发送顺序）
    const send0 = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (d) {
      if (typeof d === 'string' && d.indexOf('{"t":"mm"') === 0 && this.label in window.__e2eMm) window.__e2eMm[this.label]++;
      const m = typeof d === 'string' && /^\{"t":"(mm|wh)"/.exec(d);
      if (m && window.__e2eSent.length < 5000) window.__e2eSent.push(this.label + ':' + m[1]);
      return send0.apply(this, arguments);
    };
  });
  await viewer.fill('#code-input', codeA.toLowerCase());
  await waitFor(() => viewer.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await viewer.click('#code-submit');
  const vsize = await waitFor(
    () => viewer.evaluate(() => {
      const v = document.getElementById('video');
      return v && v.videoWidth > 0 ? { w: v.videoWidth, h: v.videoHeight } : null;
    }),
    'video.videoWidth > 0（收到被控端画面）',
    30000
  );
  log(`收到画面 ${vsize.w}x${vsize.h}`);
  assert(vsize.w === 1280 && vsize.h === 720, '假屏幕应为 1280x720');
  // 等画面真的在动（假屏幕带时间戳动画）
  await sleep(1200);
  // 统计栏显示连接类型：同机两个实例走 host 候选，应为「直连」
  const pathText = await waitFor(
    () => viewer.evaluate(() => {
      const t = (document.getElementById('tb-stats').innerText || '').trim();
      return t.includes('直连') ? t : null;
    }),
    '统计栏显示「直连」',
    10000
  );
  assert(!pathText.includes('中转'), '本机直连不应显示中转：' + pathText);
  assert(await viewer.evaluate(() => document.getElementById('st-abr').hidden), '正常网络不应显示「自动降码率」');
  log('统计栏：' + pathText.replace(/\s+/g, ' '));
  await shot(viewer, '04-viewer-streaming');
  const hostWins = windowsOf(A, 'host');
  assert(hostWins.length === 1, 'A 应有 1 个 host 窗口');
  await waitFor(() => windowsOf(A, 'overlay').length === 1, 'A 显示悬浮条');
  const overlay = windowsOf(A, 'overlay')[0];
  await waitFor(async () => ((await overlay.textContent('body')) || '').includes(fmt(idB)), '悬浮条显示控制端 ID');
  await shot(overlay, '05-host-overlay');

  stepLog('被控端悬浮条：完整显示 3 秒后缩成半透明小标签（默认在顶部偏右），掠过不展开，停留 0.6 秒展开，离开 1 秒缩回');
  const fullB = await overlayBounds(A);
  assert(isFull(fullB), '刚开始被控时悬浮条应完整显示：' + JSON.stringify(fullB));
  {
    const t = await traySnap(A);
    assert(t && t.remote, '被控时托盘进入「远控中」状态：' + JSON.stringify(t));
    assert(t.tooltip.includes(fmt(idB)) && /正在远程控制本机/.test(t.tooltip), '托盘提示写明谁在控制：' + t.tooltip);
    assert(trayLabels(t).includes('显示提示条') && trayLabels(t).includes('断开所有远控'), '托盘菜单有「显示提示条」「断开所有远控」：' + trayLabels(t));
    if (process.platform === 'darwin') assert(t.title === '远控中', 'mac 菜单栏显示「远控中」：' + t.title);
  }
  const t0 = Date.now();
  const miniB = await waitFor(async () => {
    const b = await overlayBounds(A);
    return isMini(b) ? b : null;
  }, '悬浮条窗口缩成小标签（窗口尺寸真的变小）', 8000, 100);
  const introMs = Date.now() - t0;
  const ovInfo = await overlayInfo(A);
  const wa0 = ovInfo.wa;
  assert(miniB.y === wa0.y + 4, '小标签在屏幕顶部：' + JSON.stringify(miniB));
  assert(miniB.x + miniB.width === wa0.x + wa0.width - 160, '默认在顶部偏右（右边留出窗口按钮）：' + JSON.stringify({ miniB, wa0 }));
  assert(fullB.x + fullB.width === miniB.x + miniB.width, '偏右时完整条往左展开，右边缘与小标签对齐：' + JSON.stringify({ fullB, miniB }));
  assert(Math.abs(ovInfo.opacity - 0.75) < 0.02, '小标签不悬停时半透明：' + ovInfo.opacity);
  await waitFor(() => overlay.evaluate(() => getComputedStyle(document.getElementById('mini')).display === 'flex' && getComputedStyle(document.getElementById('bar')).visibility === 'hidden'), '小标签形态的样式');
  await sleep(200);
  await shot(overlay, '05b-host-overlay-mini');
  log(`悬浮条 ${fullB.width}x${fullB.height} → 小标签 ${miniB.width}x${miniB.height}（约 ${introMs}ms 后缩）`);
  const miniCenter = { x: miniB.x + miniB.width / 2, y: miniB.y + miniB.height / 2 };
  // 掠过：停 300ms 就离开，不展开
  await setCursor(A, miniCenter);
  await sleep(300);
  await setCursor(A, null);
  await sleep(700);
  assert(isMini(await overlayBounds(A)), '鼠标短暂掠过小标签不应展开');
  // 停留：悬停时先变不透明，约 0.6 秒后展开
  await setCursor(A, miniCenter);
  await waitFor(async () => (await overlayInfo(A)).opacity === 1, '悬停时小标签恢复不透明', 1000, 50);
  await sleep(250);
  assert(isMini(await overlayBounds(A)), '停留不到 0.6 秒不应展开');
  await waitFor(async () => isFull(await overlayBounds(A)), '鼠标停留后展开成完整条', 2000, 50);
  await overlay.waitForSelector('#disconnect', { state: 'visible', timeout: 3000 });
  await overlay.waitForSelector('#hide', { state: 'visible', timeout: 3000 });
  {
    // 展开后鼠标还停在原来小标签的位置：紧接着点下去不能正好点到「断开」「隐藏」（往左展开时按钮在最左边）
    const fb = await overlayBounds(A);
    const hit = await overlay.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      return el ? { tag: el.tagName, id: el.id, btn: !!el.closest('button'), cls: el.className } : null;
    }, [miniCenter.x - fb.x, miniCenter.y - fb.y]);
    assert(hit && !hit.btn, '原来小标签的位置（展开后鼠标所在处）不是按钮：' + JSON.stringify(hit));
    for (const [x, y] of [[miniB.x + 4, miniCenter.y], [miniB.x + miniB.width - 4, miniCenter.y]]) {
      const b2 = await overlay.evaluate(([px, py]) => { const el = document.elementFromPoint(px, py); return !!(el && el.closest('button')); }, [x - fb.x, y - fb.y]);
      assert(!b2, '小标签范围内任何位置展开后都不是按钮：' + JSON.stringify({ x, y }));
    }
    // 会话进行中关不掉悬浮条窗口（模拟 Alt+F4 / Cmd+W）
    await A.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/overlay/'));
      w.close();
    });
    await sleep(300);
    assert(await overlayInfo(A), '会话进行中悬浮条窗口不能被关掉');
  }
  await shot(overlay, '05c-host-overlay-full');
  await setCursor(A, null);
  await sleep(500);
  assert(isFull(await overlayBounds(A)), '鼠标离开不到 1 秒不应缩回');
  await waitFor(async () => isMini(await overlayBounds(A)), '鼠标离开约 1 秒后缩回小标签', 2500, 100);

  stepLog('被控端悬浮条：展开后拖到屏幕左边缘附近自动贴边，位置存到配置');
  await setCursor(A, miniCenter);
  await waitFor(async () => isFull(await overlayBounds(A)), '停留展开', 3000, 50);
  const waA = await A.app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/overlay/'));
    const b = w.getBounds();
    const wa = screen.getDisplayMatching(b).workArea;
    w.setPosition(wa.x + 15, b.y + 30); // 模拟用户拖动（光标跟着走）
    globalThis.__e2eCursor = { x: wa.x + 15 + 20, y: b.y + 30 + 10 };
    return wa;
  });
  const fullSnap = await waitFor(async () => {
    const b = await overlayBounds(A);
    return b && b.x === waA.x && isFull(b) ? b : null;
  }, '完整条贴到左边缘', 3000, 100);
  await setCursor(A, null);
  const snapped = await waitFor(async () => {
    const b = await overlayBounds(A);
    return b && b.x === waA.x && isMini(b) ? b : null;
  }, '离开后缩成的小标签也在左边缘', 3000, 100);
  assert(snapped.y === fullSnap.y, '小标签与完整条同一高度');
  const savedPos = await waitFor(() => readConfig(DIR_A).overlayPos, '拖动后的位置存到配置 overlayPos', 3000);
  assert(savedPos.side === 'left' && savedPos.y === snapped.y, '存下贴左边的位置：' + JSON.stringify(savedPos));
  await setCursor(A, { x: snapped.x + 10, y: snapped.y + 10 });
  const fullLeft = await waitFor(async () => {
    const b = await overlayBounds(A);
    return isFull(b) ? b : null;
  }, '贴边后悬停展开', 3000, 50);
  assert(fullLeft.x === waA.x && fullLeft.y === snapped.y, '贴左边时完整条也从左边缘展开：' + JSON.stringify(fullLeft));
  await setCursor(A, null);
  await waitFor(async () => isMini(await overlayBounds(A)), '离开后缩回', 4000, 100);

  stepLog('控制端工具栏：出画面约 3 秒后自动收起，只有停在中间把手上才展开，离开 1.5 秒收起');
  await waitFor(() => toolbarCollapsed(viewer), '工具栏自动收起', 8000);
  {
    // 鼠标停在窗口顶部（把手以外，比如远端浏览器标签栏位置）不应弹出工具栏
    const tb = await viewer.evaluate(() => {
      const b = document.getElementById('toolbar').getBoundingClientRect();
      return { x: b.left + 40 };
    });
    await viewer.mouse.move(tb.x, 2);
    await sleep(600);
    assert(await toolbarCollapsed(viewer), '鼠标停在顶部把手以外的位置，工具栏不应展开');
  }
  const hit = await viewer.evaluate(() => {
    const r = document.getElementById('toolbar').getBoundingClientRect();
    const el = document.elementFromPoint(r.left + 30, 30);
    return el && el.id;
  });
  assert(hit === 'video', '收起后工具栏原位置应能点到远程画面，实际：' + hit);
  await sleep(300);
  await shot(viewer, '04b-viewer-toolbar-collapsed');
  const vbox = await viewer.locator('#video').boundingBox();
  await viewer.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
  await showToolbar(viewer);
  await viewer.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
  await sleep(900);
  assert(!(await toolbarCollapsed(viewer)), '离开工具栏不到 1.5 秒不应收起');
  await waitFor(() => toolbarCollapsed(viewer), '离开工具栏约 1.5 秒后收起', 3000, 50);

  stepLog('控制端工具栏：固定后不自动收起');
  await showToolbar(viewer);
  await viewer.click('#btn-pin');
  assert(await viewer.evaluate(() => localStorage.getItem('ppdesk.viewer.toolbarPinned') === '1'), '固定状态写入 localStorage');
  await viewer.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
  await sleep(2200);
  assert(!(await toolbarCollapsed(viewer)), '固定后不应自动收起');
  await showToolbar(viewer);
  await viewer.click('#btn-pin');
  assert(await viewer.evaluate(() => localStorage.getItem('ppdesk.viewer.toolbarPinned') === '0'), '取消固定写入 localStorage');
  await viewer.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
  await waitFor(() => toolbarCollapsed(viewer), '取消固定后自动收起', 4000);

  stepLog('A 主界面显示活动会话');
  await waitFor(() => A.main.locator('#badge-sessions').evaluate((e) => !e.classList.contains('hidden') && e.textContent.trim() === '1'), 'A 会话角标显示 1', 5000);
  await waitFor(() => B.main.locator('#badge-sessions').evaluate((e) => !e.classList.contains('hidden') && e.textContent.trim() === '1'), 'B 会话角标显示 1', 5000);

  stepLog('被控期间 A 阻止系统睡眠，B（控制端）不阻止');
  const pbA = await powerBlocks(A);
  assert(pbA.length === 1 && pbA[0].type === 'prevent-display-sleep' && pbA[0].started, 'A 应有一个生效的 prevent-display-sleep：' + JSON.stringify(pbA));
  assert((await powerBlocks(B)).length === 0, 'B 不应阻止睡眠');

  stepLog('在画面上移动、点击、按键，检查 A 的 input-log.jsonl');
  const box = await viewer.locator('#video').boundingBox();
  assert(box && box.width > 0, 'video 尺寸');
  const before = readInputLog().length;
  await viewer.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await sleep(100);
  await viewer.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 5 });
  await sleep(100);
  await viewer.mouse.down({ button: 'left' });
  await sleep(50);
  await viewer.mouse.up({ button: 'left' });
  await viewer.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5, { button: 'right' });
  await viewer.mouse.wheel(0, 120);
  await viewer.mouse.dblclick(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await viewer.keyboard.press('KeyA');
  await viewer.keyboard.down('Shift');
  await viewer.keyboard.press('Digit1');
  await viewer.keyboard.up('Shift');
  const evts = await waitFor(() => {
    const all = readInputLog().slice(before);
    const has = (fn) => all.some(fn);
    const ok =
      has((e) => e.t === 'mm') &&
      has((e) => e.t === 'md' && e.b === 0) &&
      has((e) => e.t === 'mu' && e.b === 0) &&
      has((e) => e.t === 'md' && e.b === 2) &&
      has((e) => e.t === 'wh') &&
      has((e) => e.t === 'kd' && e.code === 'KeyA') &&
      has((e) => e.t === 'ku' && e.code === 'KeyA') &&
      has((e) => e.t === 'kd' && e.code === 'ShiftLeft') &&
      has((e) => e.t === 'md' && e.b === 0 && e.n === 2); // 双击的第二次按下带连击次数
    return ok ? all : null;
  }, 'input-log 出现 mm/md/mu/wh/kd/ku', 10000);
  const mms = evts.filter((e) => e.t === 'mm');
  for (const m of mms) {
    assert(m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1, `mm 坐标应在 0..1：${JSON.stringify(m)}`);
    assert(m.displayId === 'fake-1', 'mm 应带假显示器 displayId');
  }
  const lastMm = mms[mms.length - 1];
  assert(Math.abs(lastMm.x - 0.5) < 0.02 && Math.abs(lastMm.y - 0.5) < 0.02, `中心点换算应约为 0.5：${JSON.stringify(lastMm)}`);
  assert(lastMm.px === 640 && lastMm.py === 360, `像素坐标应为 640,360：${lastMm.px},${lastMm.py}`);
  {
    const mmc = await viewer.evaluate(() => window.__e2eMm);
    assert(mmc.input > 0, '鼠标移动应走 input 通道：' + JSON.stringify(mmc));
    assert(mmc.ctrl > 0, '点击前 / 停下后应经 ctrl 可靠发送位置：' + JSON.stringify(mmc));
  }
  {
    // 移动后马上滚轮：滚轮前位置要经 ctrl 可靠送到（input 通道的移动可能丢，滚轮会滚到别的窗口）
    await sleep(300);
    await viewer.evaluate(() => { window.__e2eSent.length = 0; });
    await viewer.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.6, { steps: 3 });
    await viewer.mouse.wheel(0, 120);
    const seq = await waitFor(() => viewer.evaluate(() => (window.__e2eSent.indexOf('ctrl:wh') >= 0 ? window.__e2eSent.slice() : null)), '滚轮已发出', 3000, 50);
    const iw = seq.indexOf('ctrl:wh');
    assert(seq[iw - 1] === 'ctrl:mm', '滚轮前应经 ctrl 补发位置：' + seq.join(','));
  }
  const kdA = evts.find((e) => e.t === 'kd' && e.code === 'KeyA');
  assert(kdA.mapped === 'A', 'KeyA 应映射为 nut-js Key.A');
  {
    const hostPage = windowsOf(A, 'host')[0];
    const via = await hostPage.evaluate(() => window.ppdesk.inputVia());
    assert(via === EXPECT_VIA, `host 页面输入通路应为 ${EXPECT_VIA}，实际 ${via}`);
    const wrong = evts.filter((e) => (EXPECT_VIA === 'utility' ? e.via !== 'utility' : 'via' in e));
    assert(!wrong.length, `输入事件应全部经 ${EXPECT_VIA} 注入：` + JSON.stringify(wrong.slice(0, 3)));
    log(`输入通路：${via}`);
  }
  log(`输入事件 ${evts.length} 条，最后一次移动 x=${lastMm.x.toFixed(3)} y=${lastMm.y.toFixed(3)} → (${lastMm.px},${lastMm.py})`);

  stepLog('对方自己移动鼠标：控制端按被控端发来的坐标画出对方光标，本地一动鼠标就隐藏');
  await setCursor(A, { x: 320, y: 540 }); // 假显示器 1280×720 上的 (0.25, 0.75)
  const rc = await waitFor(() => viewer.evaluate(() => {
    const el = document.getElementById('remote-cursor');
    if (!el.classList.contains('show')) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top };
  }), '控制端显示对方光标', 5000, 50);
  {
    const vb = await viewer.locator('#video').boundingBox();
    const sc = Math.min(vb.width / 1280, vb.height / 720);
    const ex = vb.x + (vb.width - 1280 * sc) / 2 + 0.25 * 1280 * sc;
    const ey = vb.y + (vb.height - 720 * sc) / 2 + 0.75 * 720 * sc;
    assert(Math.abs(rc.x - ex) <= 2 && Math.abs(rc.y - ey) <= 2, `对方光标位置应约为 (${ex.toFixed(0)},${ey.toFixed(0)})，实际 (${rc.x},${rc.y})`);
  }
  await shot(viewer, '04c-viewer-remote-cursor');
  // 对方继续移动：位置跟着变
  await setCursor(A, { x: 960, y: 180 });
  await waitFor(() => viewer.evaluate((x0) => {
    const el = document.getElementById('remote-cursor');
    return el.classList.contains('show') && el.getBoundingClientRect().left > x0 + 50;
  }, rc.x), '对方光标跟着移动', 5000, 50);
  // 本地鼠标在画面上一动，对方光标就是本地鼠标，不另画
  await viewer.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.4);
  await waitFor(() => viewer.evaluate(() => !document.getElementById('remote-cursor').classList.contains('show')), '本地移动鼠标后隐藏对方光标', 3000, 50);
  // 真实系统里对方光标会被移到本地鼠标处（假输入不会动光标，这里手动对齐）
  // 等这次移动（0.6, 0.4）真正写进输入日志，别拿到上一步留下的旧位置
  const mmNow = await waitFor(() => {
    const m = readInputLog().filter((e) => e.t === 'mm').pop();
    return m && Math.abs(m.x - 0.6) < 0.02 && Math.abs(m.y - 0.4) < 0.02 ? m : null;
  }, '最后一次移动', 5000, 50);
  await setCursor(A, { x: mmNow.px, y: mmNow.py });
  await sleep(900);
  assert(!(await viewer.evaluate(() => document.getElementById('remote-cursor').classList.contains('show'))), '本地停下后（对方光标就在本地鼠标处）也不应显示');
  // 画面里本来带指针：对方指针停下一会儿后不再另画（否则会叠在画面里的 I 形等指针上，看起来两个指针）
  await setCursor(A, { x: 200, y: 200 });
  await waitFor(() => viewer.evaluate(() => document.getElementById('remote-cursor').classList.contains('show')), '对方再动时显示对方光标', 5000, 50);
  await waitFor(() => viewer.evaluate(() => !document.getElementById('remote-cursor').classList.contains('show')), '对方指针停下后隐藏另画的光标', 4000, 50);
  await setCursor(A, null);

  stepLog('指针：默认只显示对方画面里的指针（画面上隐藏本机指针）；改成「显示本机指针」后形状跟随对方');
  assert((await videoCursor(viewer)) === 'none', '对方画面带指针时默认隐藏本机指针，实际 ' + (await videoCursor(viewer)));
  await showToolbar(viewer);
  await viewer.click('#menu-cursor [data-menu="cursor"]');
  await sleep(200);
  assert(await viewer.evaluate(() => document.querySelector('[data-cursor-mode="remote"]').classList.contains('selected')), '默认选中「只显示对方的指针」');
  await shot(viewer, '06b-viewer-cursor-menu');
  await viewer.click('[data-cursor-mode="local"]');
  await waitFor(async () => (await videoCursor(viewer)) === 'default', '显示本机指针（对方形状未知时为箭头）', 3000, 50);
  assert(await viewer.evaluate(() => localStorage.getItem('ppdesk.viewer.cursorMode') === 'local'), '指针方式写入 localStorage');
  await setShape(A, 'text');
  await setCursor(A, { x: 640, y: 360 });
  await waitFor(async () => (await videoCursor(viewer)) === 'text', '对方指针变成文本 I 形，本机指针跟着变', 5000, 50);
  await setShape(A, 'hand');
  await waitFor(async () => (await videoCursor(viewer)) === 'pointer', '对方指针变成手形（位置不动也同步）', 5000, 50);
  await setShape(A, 'ew-resize');
  await setCursor(A, { x: 600, y: 300 });
  await waitFor(async () => (await videoCursor(viewer)) === 'ew-resize', '左右调整大小', 5000, 50);
  await showToolbar(viewer);
  await viewer.click('#menu-cursor [data-menu="cursor"]');
  await sleep(150);
  await viewer.click('[data-cursor-mode="remote"]');
  await waitFor(async () => (await videoCursor(viewer)) === 'none', '改回只显示对方的指针', 3000, 50);
  {
    // 黑边（object-fit:contain 留出的空白）上不藏本机指针：那里的移动不发给对方，藏了就找不到鼠标
    const bar = await viewer.evaluate(() => {
      const v = document.getElementById('video');
      const r = v.getBoundingClientRect();
      const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
      const bx = (r.width - v.videoWidth * s) / 2, by = (r.height - v.videoHeight * s) / 2;
      if (by >= 8) return { x: r.left + r.width / 2, y: r.bottom - by / 2 };
      if (bx >= 8) return { x: r.right - bx / 2, y: r.top + r.height / 2 };
      return null;
    });
    if (bar) {
      await viewer.mouse.move(bar.x, bar.y);
      await waitFor(async () => (await videoCursor(viewer)) === 'default', '黑边上显示本机指针', 3000, 50);
      await viewer.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
      await waitFor(async () => (await videoCursor(viewer)) === 'none', '回到画面上又只显示对方的指针', 3000, 50);
    } else {
      log('画面没有黑边，跳过黑边指针检查');
    }
  }
  await setShape(A, null);
  await setCursor(A, null);

  stepLog('快捷键菜单：发送组合键（菜单打开期间工具栏不收起）');
  await showToolbar(viewer);
  await viewer.click('#menu-keys [data-menu="keys"]');
  await sleep(200);
  await shot(viewer, '06-viewer-keys-menu');
  await viewer.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.8);
  await sleep(2000);
  assert(!(await toolbarCollapsed(viewer)), '下拉菜单打开期间工具栏不应收起');
  assert(await viewer.evaluate(() => document.getElementById('menu-keys').classList.contains('open')), '菜单仍打开');
  // 被控端是 mac：菜单只列 mac 组合键，「Cmd + Shift + 3」按对方系统编写，⌘ 应映射到 LeftSuper
  await viewer.locator('#keys-list [data-combo]', { hasText: 'Shift + 3' }).first().click();
  const combo = await waitFor(() => readInputLog().find((e) => e.t === 'combo'), 'input-log 出现 combo', 5000);
  assert(combo.keys.join('+') === 'MetaLeft+ShiftLeft+Digit3', `combo 键：${combo.keys}`);
  assert(combo.mapped[0] === 'LeftSuper', `combo 映射：${combo.mapped}`);

  stepLog('分辨率菜单：列出对方支持的分辨率，修改后画面自动适配，传输清晰度、匹配本地窗口');
  await openResMenu(viewer);
  await waitFor(() => viewer.locator('#res-list [data-res="1920x1080"]').count(), '菜单列出对方支持的分辨率', 8000);
  const resMenu = await viewer.evaluate(() => Array.from(document.querySelectorAll('#res-list [data-res]')).map((b) => ({
    k: b.dataset.res, sel: b.classList.contains('selected'), small: (b.querySelector('small') || {}).textContent || '', dis: b.disabled,
  })));
  const resKeys = resMenu.map((x) => x.k).filter((k) => /^\d/.test(k));
  assert(resKeys.join(' ') === '1920x1080 1680x1050 1600x900 1280x1024 1440x900 1366x768 1280x800 1280x720 1024x768',
    '分辨率按面积降序、去重、不含 800×600：' + resKeys.join(' '));
  const r720 = resMenu.find((x) => x.k === '1280x720');
  assert(r720.sel && /当前/.test(r720.small), '当前 1280×720 应打勾并标「当前」');
  assert(/推荐/.test(resMenu.find((x) => x.k === '1920x1080').small), '1920×1080 标「推荐」');
  assert(!resMenu.some((x) => x.k === 'reset'), '还没改过时不显示「恢复原分辨率」');
  assert(await viewer.evaluate(() => document.querySelector('#res-list [data-clarity="auto"]').classList.contains('selected')), '清晰度默认「自动」');
  await shot(viewer, '11-viewer-res-menu');
  assert(await viewer.evaluate(() => getComputedStyle(document.getElementById('toasts')).zIndex === '29'),
    '菜单打开时提示条应退到工具栏（含菜单）下面，不挡菜单项');
  // 加了「分辨率」按钮后，常见窗口宽度下工具栏仍应一行放下（「收起」不被挤到第二行）
  {
    const setViewerContentSize = (w, h) => B.app.evaluate(({ BrowserWindow }, [w, h]) => {
      const x = BrowserWindow.getAllWindows().find((v) => v.webContents.getURL().includes('/viewer/'));
      x.setContentSize(w, h);
    }, [w, h]);
    const orig = await viewer.evaluate(() => [window.innerWidth, window.innerHeight]);
    for (const w of [1280, 1120, 1000]) {
      await setViewerContentSize(w, orig[1]);
      await waitFor(() => viewer.evaluate((w) => window.innerWidth === w, w), `viewer 宽度变为 ${w}`, 3000);
      const h = await viewer.evaluate(() => document.getElementById('toolbar').getBoundingClientRect().height);
      assert(h < 50, `窗口宽 ${w} 时工具栏应一行放下：高 ${h}`);
    }
    await setViewerContentSize(orig[0], orig[1]);
    await waitFor(() => viewer.evaluate((w) => window.innerWidth === w, orig[0]), '恢复 viewer 宽度', 3000);
    await openResMenu(viewer);
  }
  await viewer.click('#res-list [data-res="1600x900"]');
  await waitFor(() => readResLog().some((e) => e.op === 'set' && e.w === 1600 && e.h === 900), 'A 收到修改为 1600×900', 8000);
  await waitFor(async () => (await videoSize(viewer)) === '1600x900', '画面自动适配为 1600×900（不断开会话）', 10000);
  await waitFor(async () => /已把对方分辨率改为 1600×900/.test((await viewer.textContent('#toasts')) || ''), '提示已修改', 5000);
  await waitFor(async () => (await viewer.textContent('#st-res')) === '1600×900', '统计栏显示实际收到的 1600×900', 5000);
  assert(fs.existsSync(RES_RESTORE()), '修改后应记下原分辨率');
  {
    const vb = await viewer.locator('#video').boundingBox();
    const sc = Math.min(vb.width / 1600, vb.height / 900);
    await viewer.mouse.move(vb.x + (vb.width - 1600 * sc) / 2 + 0.25 * 1600 * sc, vb.y + (vb.height - 900 * sc) / 2 + 0.5 * 900 * sc);
    const mm = await waitFor(() => {
      const m = readInputLog().filter((e) => e.t === 'mm').pop();
      return m && Math.abs(m.px - 400) <= 2 ? m : null;
    }, '改分辨率后坐标按新尺寸换算', 5000);
    assert(Math.abs(mm.py - 450) <= 2, `y 应约为 450：${mm.py}`);
  }
  await openResMenu(viewer);
  await waitFor(() => viewer.evaluate(() => {
    const b = document.querySelector('#res-list [data-res="1600x900"]');
    const r = document.querySelector('#res-list [data-res="reset"]');
    return b && b.classList.contains('selected') && r && /1280×720/.test(r.textContent);
  }), '菜单显示当前 1600×900 和「恢复原分辨率 1280×720」', 5000);
  await shot(viewer, '11b-viewer-res-changed');
  // 传输清晰度 720p：只缩小编码尺寸，对方系统分辨率不变
  const setsBefore = readResLog().length;
  await viewer.click('#res-list [data-clarity="720"]');
  await waitFor(async () => (await viewer.textContent('#st-res')) === '1280×720', '清晰度 720p：收到的画面缩到 1280×720', 10000);
  assert(readResLog().length === setsBefore, '改清晰度不应改对方分辨率');
  assert(await viewer.evaluate((id) => localStorage.getItem('ppdesk.viewer.clarity.' + id) === '720', idA), '清晰度按对方 ID 记住');
  await openResMenu(viewer);
  await viewer.click('#res-list [data-clarity="auto"]');
  await waitFor(async () => (await viewer.textContent('#st-res')) === '1600×900', '清晰度改回自动：恢复 1600×900', 10000);
  // 匹配本地窗口
  await openResMenu(viewer);
  const win = await viewer.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const modes = resKeys.map((k) => ({ w: Number(k.split('x')[0]), h: Number(k.split('x')[1]) }));
  const expect = Rtc.pickMatch(modes, win.w, win.h);
  assert(expect, '本地窗口应能放下至少一档');
  const matchText = await viewer.textContent('#res-list [data-res="match"]');
  assert(matchText.includes(`${expect.w}×${expect.h}`), `「匹配本地窗口」应为 ${expect.w}×${expect.h}（窗口 ${win.w}×${win.h}）：${matchText}`);
  await viewer.click('#res-list [data-res="match"]');
  await waitFor(() => readResLog().some((e, i) => i >= setsBefore && e.op === 'set' && e.w === expect.w && e.h === expect.h), `匹配本地窗口：改为 ${expect.w}×${expect.h}`, 8000);
  await waitFor(async () => (await videoSize(viewer)) === `${expect.w}x${expect.h}`, '画面适配', 10000);
  // 再改成 1600×900，留到断开时检查自动恢复
  await openResMenu(viewer);
  await viewer.click('#res-list [data-res="1600x900"]');
  await waitFor(async () => (await videoSize(viewer)) === '1600x900', '再次改为 1600×900', 10000);
  log('分辨率：' + readResLog().map((e) => `${e.op} ${e.w}x${e.h}`).join(' → '));

  stepLog('剪贴板同步：B → A');
  const clipB = 'e2e 控制端剪贴板 ' + crypto.randomBytes(4).toString('hex');
  await B.app.evaluate(({ BrowserWindow }, text) => {
    globalThis.__e2eClip = text;
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('/viewer/'));
    w.emit('blur');
    w.emit('focus');
  }, clipB);
  await waitFor(() => A.app.evaluate((_e, t) => globalThis.__e2eWrites.includes(t), clipB), 'A 收到 B 的剪贴板', 8000);

  stepLog('剪贴板同步：A → B');
  const clipA = 'e2e 被控端剪贴板 ' + crypto.randomBytes(4).toString('hex');
  await A.app.evaluate((_e, t) => {
    globalThis.__e2eClip = t;
  }, clipA);
  await waitFor(() => B.app.evaluate((_e, t) => globalThis.__e2eWrites.includes(t), clipA), 'B 收到 A 的剪贴板', 8000);

  stepLog('发送文件到 A 的下载目录（含重名）');
  const srcDir = path.join(TMP, 'send');
  fs.mkdirSync(srcDir);
  const payload = crypto.randomBytes(200 * 1024 + 123);
  const srcFile = path.join(srcDir, 'e2e 测试文件.bin');
  fs.writeFileSync(srcFile, payload);
  fs.mkdirSync(DL_A, { recursive: true });
  fs.writeFileSync(path.join(DL_A, 'e2e 测试文件.bin'), 'existing');
  await viewer.setInputFiles('#file-input', srcFile);
  const savedPath = path.join(DL_A, 'e2e 测试文件 (1).bin');
  await waitFor(() => fs.existsSync(savedPath) && fs.statSync(savedPath).size === payload.length, '文件完整写入', 20000);
  assert(fs.readFileSync(savedPath).equals(payload), '文件内容一致');
  assert(fs.readFileSync(path.join(DL_A, 'e2e 测试文件.bin'), 'utf8') === 'existing', '原同名文件未被覆盖');
  await waitFor(async () => /已发送到对方/.test((await viewer.textContent('#toasts')) || ''), 'viewer 提示「已发送到对方」', 10000);
  await shot(viewer, '07-viewer-file-sent');
  log('文件已保存到', savedPath);

  stepLog('B 点击断开（断开前被控端还按着左键和 Shift：会话结束要全部抬起）');
  await windowsOf(A, 'host')[0].evaluate(() => {
    window.ppdesk.input({ t: 'md', b: 0, displayId: 'fake-1' });
    window.ppdesk.input({ t: 'kd', code: 'ShiftLeft', key: 'Shift', displayId: 'fake-1' });
  });
  await waitFor(() => readInputLog().some((e) => e.t === 'kd' && e.code === 'ShiftLeft' && e.ts > Date.now() - 5000), '按下左键和 Shift 已注入', 5000);
  const heldFrom = readInputLog().length;
  const tempBefore = readConfig(DIR_A).tempCode;
  const closed = viewer.waitForEvent('close', { timeout: 10000 });
  await showToolbar(viewer);
  await viewer.click('#btn-disconnect');
  await closed;
  await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
  await waitFor(() => windowsOf(A, 'overlay').length === 0, 'A 的悬浮条关闭', 10000);
  const tempAfter = await waitFor(() => {
    const t = readConfig(DIR_A).tempCode;
    return t !== tempBefore ? t : null;
  }, 'A 的临时码刷新');
  await waitFor(async () => (await A.main.textContent('#self-code')).trim() === tempAfter, 'A 界面显示新验证码');
  log(`A 临时码 ${tempBefore} → ${tempAfter}`);
  const lastRelease = readInputLog().filter((e) => e.t === 'release-all').pop();
  assert(lastRelease, '会话结束应 release-all');
  {
    const rel = readInputLog().slice(heldFrom).find((e) => e.t === 'release-all' && e.buttons.length);
    assert(rel && rel.buttons.includes(0) && rel.keys.includes('LeftShift'), '会话结束时应抬起仍按着的左键和 Shift：' + JSON.stringify(readInputLog().slice(heldFrom)));
    assert(EXPECT_VIA === 'utility' ? rel.via === 'utility' : !('via' in rel), `抬起应由 ${EXPECT_VIA} 执行`);
  }
  await waitFor(async () => (await powerBlocks(A)).length === 0, '会话结束后 A 恢复系统睡眠', 5000);
  await waitFor(() => {
    const last = readResLog().pop();
    return last && last.op === 'restore' && last.w === 1280 && last.h === 720;
  }, '断开后 A 自动恢复原分辨率 1280×720', 8000);
  await waitFor(() => !fs.existsSync(RES_RESTORE()), '恢复后删除恢复记录', 3000);

  stepLog('B 的历史设备里有 A');
  const devB = readConfig(DIR_B).devices;
  assert(devB.some((d) => d.id === idA && d.platform), 'B 的配置里有 A');
  await waitFor(async () => ((await B.main.textContent('#recent-list')) || '').includes(fmt(idA)), 'B 最近连接显示 A');
  await B.main.click('.nav-item[data-page="all"]');
  await waitFor(async () => ((await B.main.textContent('#grid-all')) || '').includes(fmt(idA)), 'B 全部设备页显示 A');
  await shot(B.main, '08-controller-devices');

  stepLog('A 关闭允许远程协助后，B 再连接应被拒绝（disabled）');
  await A.main.click('.allow-switch .switch');
  await waitFor(() => readConfig(DIR_A).allowRemote === false, 'A 的 allowRemote=false');
  await B.main.click('.nav-item[data-page="assist"]');
  const v2Promise = B.app.waitForEvent('window', { timeout: 15000 });
  await B.main.locator('#recent-list .recent-item', { hasText: fmt(idA) }).first().click();
  const viewer2 = await v2Promise;
  await viewer2.waitForLoadState('domcontentloaded');
  await waitFor(async () => /未开启远程协助/.test((await viewer2.textContent('#card-ended')) || ''), 'viewer 显示「对方未开启远程协助」', 15000);
  await shot(viewer2, '09-viewer-disabled');

  stepLog('A 重新允许后，viewer 点「重新连接」（换新 connId 重新发起）');
  await A.main.click('.allow-switch .switch');
  await waitFor(() => readConfig(DIR_A).allowRemote === true, 'A 的 allowRemote=true');
  const codeA2 = readConfig(DIR_A).tempCode;
  await viewer2.click('#btn-reconnect');
  await viewer2.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  // 粘贴整段分享文字时自动提取验证码
  await viewer2.evaluate((text) => {
    const input = document.getElementById('code-input');
    input.focus();
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, `我的PP远程设备 ID：${fmt(idA)}，验证码：${codeA2}`);
  assert((await viewer2.inputValue('#code-input')) === codeA2, '粘贴分享文字应自动提取验证码');
  await viewer2.fill('#code-input', codeA2);
  await waitFor(() => viewer2.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await viewer2.click('#code-submit');
  await waitFor(
    () => viewer2.evaluate(() => document.getElementById('video').videoWidth > 0),
    '重新连接后收到画面',
    30000
  );

  stepLog('新会话沿用上次拖到的位置（左边缘），A 在悬浮条上点「断开」，B 显示对方已结束');
  const ov = await waitFor(() => windowsOf(A, 'overlay')[0], 'A 的悬浮条', 10000);
  const ovFull2 = await waitFor(async () => {
    const b = await overlayBounds(A);
    return isFull(b) ? b : null;
  }, '新会话开始时完整显示', 5000, 50);
  assert(ovFull2.x === waA.x && ovFull2.y === snapped.y, '新会话的完整条在上次拖到的位置：' + JSON.stringify(ovFull2));
  const ovMini = await waitFor(async () => {
    const b = await overlayBounds(A);
    return isMini(b) ? b : null;
  }, '悬浮条缩成小标签', 8000);
  assert(ovMini.x === waA.x && ovMini.y === snapped.y, '小标签沿用上次的位置：' + JSON.stringify(ovMini));
  await setCursor(A, { x: ovMini.x + ovMini.width / 2, y: ovMini.y + ovMini.height / 2 });
  await ov.waitForSelector('#disconnect', { state: 'visible' });
  await ov.click('#disconnect');
  await setCursor(A, null);
  await waitFor(async () => /对方已结束远程控制/.test((await viewer2.textContent('#card-ended')) || ''), 'viewer 显示「对方已结束远程控制」', 10000);
  await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
  await shot(viewer2, '10-viewer-host-disconnected');
  const c2 = viewer2.waitForEvent('close', { timeout: 5000 });
  await viewer2.click('#card-ended [data-action="close"]');
  await c2;

  stepLog('第三次连接（先测隐藏提示条，再在会话进行中关闭「允许远程协助」）');
  const v3Promise = B.app.waitForEvent('window', { timeout: 15000 });
  await B.main.locator('#recent-list .recent-item', { hasText: fmt(idA) }).first().click();
  const viewer3 = await v3Promise;
  await viewer3.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  await viewer3.fill('#code-input', readConfig(DIR_A).tempCode);
  await waitFor(() => viewer3.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await viewer3.click('#code-submit');
  await waitFor(() => viewer3.evaluate(() => document.getElementById('video').videoWidth > 0), '第三次连接收到画面', 30000);

  stepLog('悬浮条点「隐藏」：提示条消失，托盘仍是「远控中」；托盘「显示提示条」恢复');
  {
    const ov3 = await waitFor(() => windowsOf(A, 'overlay')[0], 'A 的悬浮条', 10000);
    // 鼠标停在悬浮条上（上次拖到的左边缘）：3 秒介绍结束后也保持展开
    await setCursor(A, { x: waA.x + 10, y: snapped.y + 10 });
    await ov3.waitForSelector('#hide', { state: 'visible', timeout: 5000 });
    const tip = await ov3.getAttribute('#hide', 'title');
    assert(/本次远控期间不再显示/.test(tip || ''), '「隐藏」按钮有说明：' + tip);
    // 控制端正在操作（刚有远程输入）时点「隐藏」：可能是控制端替本机用户点的，不隐藏，完整条上说明原因
    const vb3 = await viewer3.locator('#video').boundingBox();
    const remoteWiggle = async () => {
      for (let i = 0; i < 4; i++) await viewer3.mouse.move(vb3.x + vb3.width / 2 + i * 7, vb3.y + vb3.height / 2 + i * 5);
    };
    await remoteWiggle();
    await ov3.click('#hide');
    await sleep(600);
    assert((await overlayInfo(A)).visible, '刚有远程输入时点「隐藏」不生效');
    await waitFor(async () => /对方正在操作/.test((await ov3.textContent('#text')) || ''), '完整条说明不能替本机用户隐藏', 2000, 50);
    await sleep(200);
    await shot(ov3, '05d-host-overlay-hide-refused');
    // 控制端在设置页关提示条同样不行
    await remoteWiggle();
    const rej = await A.main.evaluate(() => window.ppdesk.setSettings({ overlayShow: false }));
    assert(rej && rej.ok === false && /对方正在操作/.test(rej.error || ''), '刚有远程输入时关不掉「显示顶部提示条」：' + JSON.stringify(rej));
    assert(readConfig(DIR_A).overlayShow !== false, '配置没被改');
    // 控制端停手 1.5 秒以上，本机用户点「隐藏」才生效
    await sleep(1700);
    await ov3.click('#hide');
    await waitFor(async () => (await overlayInfo(A)).visible === false, '点「隐藏」后提示条消失', 3000, 50);
    const t = await waitFor(async () => {
      const x = await traySnap(A);
      return x && x.remote ? x : null;
    }, '托盘仍是「远控中」', 3000);
    assert(t.items.some((i) => i.label.includes(fmt(idB)) && /正在远程控制本机/.test(i.label)), '托盘菜单列出谁在控制：' + trayLabels(t));
    {
      const n = t.notices[t.notices.length - 1];
      assert(n && n.body.includes(fmt(idB)) && /仍在远程控制本机/.test(n.body) && /断开/.test(n.body), '隐藏时发系统通知说明仍在被控、去哪里找：' + JSON.stringify(n));
      log('隐藏通知：' + n.body);
    }
    // 隐藏后鼠标一直停在原位置、等过 3 秒也不出现
    await sleep(3200);
    assert((await overlayInfo(A)).visible === false, '隐藏后不会因为鼠标经过或时间到了又出现');
    await setCursor(A, null);
    assert(await trayClick(A, '显示提示条'), '托盘菜单点「显示提示条」');
    await waitFor(async () => {
      const i = await overlayInfo(A);
      return i.visible && isFull(i.bounds);
    }, '托盘「显示提示条」后完整显示', 3000, 50);
    await waitFor(async () => {
      const i = await overlayInfo(A);
      return i.visible && isMini(i.bounds);
    }, '约 3 秒后缩成小标签（不再隐藏）', 6000, 100);
  }

  stepLog('进行中的会话里 A 关闭「允许远程协助」，会话立即结束，托盘恢复正常');
  await A.main.click('.allow-switch .switch');
  await waitFor(() => readConfig(DIR_A).allowRemote === false, 'A 的 allowRemote=false');
  await waitFor(async () => /对方已关闭远程协助/.test((await viewer3.textContent('#card-ended')) || ''), 'viewer 显示「对方已关闭远程协助」', 10000);
  await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
  await waitFor(async () => {
    const t = await traySnap(A);
    return t && !t.remote && !trayLabels(t).includes('断开所有远控') && (process.platform !== 'darwin' || t.title === '');
  }, '会话结束后托盘恢复正常', 5000);
  const c3 = viewer3.waitForEvent('close', { timeout: 5000 });
  await viewer3.click('#card-ended [data-action="close"]');
  await c3;

  // ---- SDP / DTLS 指纹安全：模拟信令中间人 ----
  await A.main.click('.allow-switch .switch');
  await waitFor(() => readConfig(DIR_A).allowRemote === true, 'A 的 allowRemote=true');

  /** B 从最近连接发起一次连接并输入正确验证码，返回 viewer 页面 */
  async function connectAgain() {
    const p = B.app.waitForEvent('window', { timeout: 15000 });
    await B.main.locator('#recent-list .recent-item', { hasText: fmt(idA) }).first().click();
    const v = await p;
    await v.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
    await v.fill('#code-input', readConfig(DIR_A).tempCode);
    await waitFor(() => v.isEnabled('#code-submit'), '提交按钮可用', 5000);
    await v.click('#code-submit');
    return v;
  }
  async function expectInsecure(v, what, shotName) {
    await waitFor(async () => /安全风险/.test((await v.textContent('#card-ended')) || ''), `viewer 显示「连接存在安全风险」（${what}）`, 20000);
    assert(await v.evaluate(() => !document.getElementById('video').srcObject), `${what}：不应显示画面`);
    await waitFor(() => windowsOf(A, 'host').length === 0, `${what}：A 的 host 窗口关闭`, 10000);
    if (shotName) await shot(v, shotName);
    const c = v.waitForEvent('close', { timeout: 5000 });
    await v.click('#card-ended [data-action="close"]');
    await c;
  }
  const realInputs = () => readInputLog().filter((e) => e.t !== 'release-all').length;
  const inputsBefore = realInputs();

  stepLog('中间人篡改 offer（合法指纹藏在 \\r 后、加 U+0085 结尾的中间人指纹，fmac 不变）→ 控制端拒绝');
  await installSdpTamper(A, 'offer');
  const vOffer = await connectAgain();
  await expectInsecure(vOffer, '篡改 offer', '20-viewer-insecure');
  assert((await A.app.evaluate(() => globalThis.__e2eTampered)) === 1, '应篡改了 1 份 offer');
  assert(/offer 的 SDP \/ DTLS 指纹校验失败.*bad-line/.test(readAppLog(DIR_B)), 'B 的日志应记录 offer 因格式不合规被拒');
  await removeTampers(A);

  stepLog('中间人篡改 answer（同样的构造）→ 被控端拒绝');
  await installSdpTamper(B, 'answer');
  const vAnswer = await connectAgain();
  await expectInsecure(vAnswer, '篡改 answer');
  assert((await B.app.evaluate(() => globalThis.__e2eTampered)) === 1, '应篡改了 1 份 answer');
  assert(/answer 的 SDP \/ DTLS 指纹校验失败.*bad-line/.test(readAppLog(DIR_A)), 'A 的日志应记录 answer 因格式不合规被拒');
  await removeTampers(B);

  stepLog('认证过的指纹与 DTLS 实际证书不一致（模拟解析差异被利用）→ 连接建立后 getStats 核对发现并断开');
  await installFpMismatch(B);
  const vCert = await connectAgain();
  await expectInsecure(vCert, '证书不一致');
  assert(/DTLS 远端证书与认证过的指纹不一致/.test(readAppLog(DIR_B)), 'B 的日志应记录 DTLS 证书核对失败');
  await removeTampers(B);
  assert(realInputs() === inputsBefore, '被拒绝的会话里 A 不应注入任何键鼠输入');

  stepLog(`被控端 DTLS 核对通过前：两条输入通路（当前 ${EXPECT_VIA}）、光标、剪贴板、文件、分辨率都不放行，核对通过后才交付输入直连通道`);
  {
    // 在 A 的主进程里把被控端的 verifyDtls 挡住，直到测试放行；期间从 host 页面直接调各项本机能力（绕过页面自己的闸门）
    await A.app.evaluate((_e, file) => {
      const SM = process.mainModule.require(file).SessionManager;
      globalThis.__e2eVerifyDtls0 = SM.prototype.verifyDtls;
      globalThis.__e2eHoldDtls = new Promise((r) => { globalThis.__e2eReleaseDtls = r; });
      globalThis.__e2eHeldDtls = 0;
      SM.prototype.verifyDtls = function (role, ...a) {
        if (role !== 'host') return globalThis.__e2eVerifyDtls0.call(this, role, ...a);
        globalThis.__e2eHeldDtls++;
        return globalThis.__e2eHoldDtls.then(() => globalThis.__e2eVerifyDtls0.call(this, role, ...a));
      };
    }, SM_FILE);
    const utilLog = () => (readAppLog(DIR_A).match(/\[input-utility\] 会话 \S+ 输入改由子进程注入/g) || []).length;
    const utilBefore = utilLog();
    const nIn = readInputLog().length;
    const nRes = readResLog().length;
    await setCursor(A, { x: 320, y: 540 });
    await A.app.evaluate(() => { globalThis.__e2eClip = 'secret-before-dtls'; globalThis.__e2eWrites = []; });
    const vGate = await connectAgain();
    await waitFor(() => A.app.evaluate(() => globalThis.__e2eHeldDtls > 0), 'A 的 host 页面已提交 DTLS 核对（被挡住）', 20000);
    const hp = windowsOf(A, 'host')[0];
    assert(hp, 'A 应有 host 窗口');
    const pre = await hp.evaluate(async () => {
      const P = window.ppdesk;
      P.input({ t: 'mm', x: 0.5, y: 0.5, displayId: 'fake-1' });
      P.input({ t: 'md', b: 0, displayId: 'fake-1' });
      P.input({ t: 'mu', b: 0, displayId: 'fake-1' });
      P.input({ t: 'kd', code: 'KeyZ', key: 'z', displayId: 'fake-1' });
      P.input({ t: 'ku', code: 'KeyZ', key: 'z', displayId: 'fake-1' });
      const cursor = await P.getCursor('fake-1');
      const clip = await P.readClipboard();
      await P.writeClipboard('written-before-dtls');
      const file = await P.saveFileStart('e2e-gate', 'gate.txt', 3);
      const res = await P.resolutionSet('fake-1', 1024, 768);
      return { via: P.inputVia(), cursor, clip, file, res };
    });
    await sleep(800); // 给子进程 / 主进程留出注入时间：不该有任何一条
    log('核对通过前从 host 页面直接调用的结果', JSON.stringify(pre));
    assert(pre.via === 'main', `核对通过前不应交付输入直连通道，实际 ${pre.via}`);
    assert(utilLog() === utilBefore, '核对通过前主进程不应给子进程建输入通道');
    assert(readInputLog().length === nIn, '核对通过前不应注入任何键鼠：' + JSON.stringify(readInputLog().slice(nIn)));
    assert(pre.cursor === null, '核对通过前不应读光标位置 / 形状');
    assert(pre.clip === null, '核对通过前不应读剪贴板');
    assert((await A.app.evaluate(() => globalThis.__e2eWrites.length)) === 0, '核对通过前不应写剪贴板');
    assert(pre.file && pre.file.ok === false, '核对通过前不应接收文件');
    assert(pre.res && pre.res.ok === false && readResLog().length === nRes, '核对通过前不应改分辨率');
    await A.app.evaluate(() => globalThis.__e2eReleaseDtls());
    await waitFor(() => vGate.evaluate(() => document.getElementById('video').videoWidth > 0), '放行后收到画面', 30000);
    const via = await waitFor(async () => {
      const v = await hp.evaluate(() => window.ppdesk.inputVia());
      return v === EXPECT_VIA ? v : null;
    }, `核对通过后输入通路为 ${EXPECT_VIA}`, 5000);
    if (EXPECT_VIA === 'utility') assert(utilLog() === utilBefore + 1, '核对通过后应交付一次输入直连通道');
    const box = await vGate.locator('#video').boundingBox();
    const n2 = readInputLog().length;
    await vGate.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
    await vGate.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
    const ev = await waitFor(() => readInputLog().slice(n2).find((e) => e.t === 'mm'), '核对通过后输入被注入', 5000);
    assert(EXPECT_VIA === 'utility' ? ev.via === 'utility' : !('via' in ev), `核对通过后输入应由 ${EXPECT_VIA} 注入：` + JSON.stringify(ev));
    log(`核对通过前 0 条注入、通路 main（无直连 port）；通过后通路 ${via}`);
    await A.app.evaluate((_e, file) => {
      process.mainModule.require(file).SessionManager.prototype.verifyDtls = globalThis.__e2eVerifyDtls0;
    }, SM_FILE);
    await setCursor(A, null);
    await A.app.evaluate(() => { globalThis.__e2eClip = ''; });
    const cGate = vGate.waitForEvent('close', { timeout: 10000 });
    await showToolbar(vGate);
    await vGate.click('#btn-disconnect');
    await cGate;
    await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
  }

  stepLog('A 在设置里关掉「被远程控制时显示顶部提示条」');
  await A.main.click('#btn-menu');
  await A.main.locator('.menu-item', { hasText: '设置' }).first().click();
  await A.main.waitForSelector('#st-overlay', { state: 'attached', timeout: 5000 });
  assert(await A.main.isChecked('#st-overlay'), '默认显示顶部提示条');
  await A.main.locator('.switch', { has: A.main.locator('#st-overlay') }).click();
  assert(!(await A.main.isChecked('#st-overlay')), '开关已关');
  await sleep(300); // 等开关动画
  await shot(A.main, '11-settings-overlay-off');
  await A.main.locator('.modal-foot button', { hasText: '保存' }).click();
  await waitFor(() => readConfig(DIR_A).overlayShow === false, 'A 的配置 overlayShow=false');

  stepLog('去掉中间人后正常连接不受影响，两端都核对通过 DTLS 证书；提示条关闭时开始仍完整显示 3 秒再隐藏，托盘「断开所有远控」');
  const okLogsA = (readAppLog(DIR_A).match(/DTLS 远端证书核对通过/g) || []).length;
  // 后台每 50ms 看一次悬浮条：记下第一次显示（完整条）和之后隐藏的时间
  const seen = { shownAt: 0, fullAt: 0, hiddenAt: 0, stop: false };
  const watcher = (async () => {
    while (!seen.stop && !seen.hiddenAt) {
      const i = await overlayInfo(A).catch(() => null);
      const now = Date.now();
      if (i && i.visible && !seen.shownAt) seen.shownAt = now;
      if (i && i.visible && isFull(i.bounds) && !seen.fullAt) seen.fullAt = now;
      if (seen.shownAt && i && !i.visible) seen.hiddenAt = now;
      await sleep(50);
    }
  })();
  const vOk = await connectAgain();
  await waitFor(() => vOk.evaluate(() => document.getElementById('video').videoWidth > 0), '恢复后收到画面', 30000);
  await waitFor(() => (readAppLog(DIR_A).match(/DTLS 远端证书核对通过/g) || []).length > okLogsA, 'A 记录 DTLS 证书核对通过', 5000);
  {
    await waitFor(() => seen.hiddenAt, '关了提示条：完整显示后自动隐藏', 10000, 100);
    seen.stop = true;
    await watcher;
    const shownMs = seen.hiddenAt - seen.shownAt;
    log(`提示条关闭：有人连进来时完整显示 ${shownMs}ms 后隐藏`);
    assert(seen.fullAt && seen.fullAt - seen.shownAt < 300, '关了提示条：有人连进来时仍完整显示（不是小标签）');
    assert(shownMs >= 2700 && shownMs <= 4500, '完整显示约 3 秒后才隐藏：' + shownMs);
    await sleep(1000);
    assert((await overlayInfo(A)).visible === false, '隐藏后不再出现');
    const t = await traySnap(A);
    assert(t && t.remote, '隐藏后托盘仍是「远控中」');
  }
  const cOk = vOk.waitForEvent('close', { timeout: 10000 });
  assert(await trayClick(A, '断开所有远控'), '托盘菜单点「断开所有远控」');
  await waitFor(async () => /对方已结束远程控制/.test((await vOk.textContent('#card-ended')) || ''), 'viewer 显示「对方已结束远程控制」', 10000);
  await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
  await waitFor(async () => {
    const t = await traySnap(A);
    return t && !t.remote;
  }, '会话结束后托盘恢复正常', 5000);
  await vOk.click('#card-ended [data-action="close"]');
  await cOk;
  await A.main.evaluate(() => window.ppdesk.setSettings({ overlayShow: true }));

  // ---- 控制端「记住密码」 ----
  const pwDevB = () => (readConfig(DIR_B).devices || []).find((d) => d.id === idA) || {};
  /** 从最近连接点 A，返回 viewer 页面 */
  async function openFromRecent() {
    const p = B.app.waitForEvent('window', { timeout: 15000 });
    await B.main.locator('#recent-list .recent-item', { hasText: fmt(idA) }).first().click();
    const v = await p;
    await v.waitForLoadState('domcontentloaded');
    return v;
  }
  async function hostHangup(v) {
    const c = v.waitForEvent('close', { timeout: 10000 });
    assert(await trayClick(A, '断开所有远控'), '托盘菜单点「断开所有远控」');
    await waitFor(async () => /对方已结束远程控制/.test((await v.textContent('#card-ended')) || ''), 'viewer 显示「对方已结束远程控制」', 10000);
    await waitFor(() => windowsOf(A, 'host').length === 0, 'A 的 host 窗口关闭', 10000);
    await v.click('#card-ended [data-action="close"]');
    await c;
  }
  const FIXED1 = 'Fixed-Pw-9x';
  const FIXED2 = 'Fixed-Pw-10y';

  stepLog('记住密码：前面几次用临时验证码（默认勾着「记住密码」）都没有保存');
  assert(pwDevB().id === idA && !pwDevB().savedPw, '临时验证码不保存：' + JSON.stringify(pwDevB()));

  stepLog('记住密码：A 开固定密码，B 输入固定密码（默认勾选记住）→ 加密保存，日志和配置里没有明文');
  await A.main.evaluate(() => window.ppdesk.setVerifyMode('both'));
  assert((await A.main.evaluate((pw) => window.ppdesk.setFixedPassword(pw), FIXED1)).ok, 'A 设置固定密码');
  let vp = await openFromRecent();
  await vp.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  assert(await vp.isChecked('#remember-pw'), '「记住密码（下次自动连接）」默认勾选');
  assert(/记住密码（下次自动连接）/.test(await vp.textContent('label.remember-pw')), '勾选框文字');
  await vp.fill('#code-input', FIXED1);
  await waitFor(() => vp.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await shot(vp, '22-viewer-remember-pw');
  await vp.click('#code-submit');
  await waitFor(() => vp.evaluate(() => document.getElementById('video').videoWidth > 0), '固定密码连接收到画面', 30000);
  await waitFor(() => /^enc:/.test(pwDevB().savedPw || ''), 'B 的历史设备里保存了加密的密码', 5000);
  assert(!fs.readFileSync(path.join(DIR_B, 'config.json'), 'utf8').includes(FIXED1), 'B 配置文件里没有明文密码');
  assert(!readAppLog(DIR_B).includes(FIXED1), 'B 日志里没有明文密码');
  assert(/已保存对方的固定密码（加密）/.test(readAppLog(DIR_B)), 'B 日志记录已保存');
  {
    const list = await B.main.evaluate(() => window.ppdesk.getDevices());
    const d = list.find((x) => x.id === idA);
    assert(d && d.savedPassword === true && !('savedPw' in d), '设备列表只告诉界面「有保存的密码」，不给密文：' + JSON.stringify(d));
  }
  await hostHangup(vp);

  stepLog('记住密码：再次连接自动用保存的密码，不弹验证框');
  vp = await openFromRecent();
  const sawAuth = { v: false };
  const authWatch = (async () => {
    while (!sawAuth.stop) {
      const on = await vp.evaluate(() => document.body.classList.contains('state-auth')).catch(() => false);
      if (on) sawAuth.v = true;
      await sleep(50);
    }
  })();
  await waitFor(() => vp.evaluate(() => document.getElementById('video').videoWidth > 0), '自动认证后收到画面', 30000);
  sawAuth.stop = true;
  await authWatch;
  assert(!sawAuth.v, '保存了密码时不应出现验证框');
  assert(/使用保存的密码自动认证/.test(readAppLog(DIR_B)), 'B 日志记录自动认证');
  await hostHangup(vp);

  stepLog('记住密码：A 改了固定密码 → B 弹验证框提示「保存的密码已失效」并清除；不勾记住时不保存');
  assert((await A.main.evaluate((pw) => window.ppdesk.setFixedPassword(pw), FIXED2)).ok, 'A 修改固定密码');
  vp = await openFromRecent();
  await vp.waitForSelector('#code-input', { state: 'visible', timeout: 20000 });
  await waitFor(async () => /保存的密码已失效/.test((await vp.textContent('#auth-error')) || ''), '提示「保存的密码已失效」', 10000);
  await waitFor(() => !pwDevB().savedPw, 'B 清除了失效的密码', 5000);
  await shot(vp, '23-viewer-saved-pw-invalid');
  await vp.uncheck('#remember-pw');
  await vp.fill('#code-input', FIXED2);
  await waitFor(() => vp.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await vp.click('#code-submit');
  await waitFor(() => vp.evaluate(() => document.getElementById('video').videoWidth > 0), '新固定密码连接收到画面', 30000);
  await sleep(500);
  assert(!pwDevB().savedPw, '没勾「记住密码」不保存');
  await hostHangup(vp);

  stepLog('记住密码：设备列表「清除保存的密码」');
  vp = await openFromRecent();
  await vp.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  await vp.fill('#code-input', FIXED2);
  await waitFor(() => vp.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await vp.click('#code-submit');
  await waitFor(() => vp.evaluate(() => document.getElementById('video').videoWidth > 0), '收到画面', 30000);
  await waitFor(() => /^enc:/.test(pwDevB().savedPw || ''), '再次保存', 5000);
  await hostHangup(vp);
  await B.main.bringToFront();
  {
    // 设备页「更多」菜单
    await B.main.locator('.nav-item[data-page="all"]').click();
    const card = B.main.locator('.device-card', { hasText: fmt(idA) }).first();
    await card.waitFor({ state: 'visible', timeout: 10000 });
    await waitFor(async () => (await card.locator('.dc-saved-pw').count()) > 0, '设备卡片显示已记住密码的标记', 5000);
    await card.locator('.more-btn').click();
    await B.main.locator('text=清除保存的密码').first().click();
    await waitFor(() => !pwDevB().savedPw, '「清除保存的密码」后配置里没有了', 5000);
    await waitFor(async () => (await B.main.locator('.device-card', { hasText: fmt(idA) }).first().locator('.dc-saved-pw').count()) === 0, '卡片上的标记消失', 5000);
    await B.main.locator('.nav-item[data-page="assist"]').click();
  }
  await A.main.evaluate(() => window.ppdesk.setVerifyMode('temp'));

  stepLog('同一 ID 连本机应被拒绝');
  const self = await A.main.evaluate((id) => window.ppdesk.connect(id), idA);
  assert(self && !self.ok && /本机/.test(self.error), '不能连接本机');

  await sleep(500);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {});
    process.exit(130);
  });
}

// 等待中的 waitForEvent 先于 await 失败时不让进程直接崩溃（否则跳过清理留下子进程）
process.on('unhandledRejection', (e) => {
  errors.push(`[e2e unhandledRejection] ${e && e.message ? e.message.split('\n')[0] : e}`);
});

let failed = null;
try {
  await main();
} catch (e) {
  failed = e;
}

for (const fn of cleanups.reverse()) {
  try {
    await fn();
  } catch (_) {
    /* ignore */
  }
}

// 过滤非应用问题（浏览器内部的 WebRTC 统计弃用提示等不会出现在 error 级别）
// 「Window move completed without beginning」是 macOS 在测试期间有人拖动/点击测试窗口时打印的系统警告，与应用无关
// 「SharedImageManager::ProduceOverlay … non-existent mailbox」「Invalid mailbox」是 Chromium GPU 进程在视频画面销毁瞬间偶发的内部日志
// （会话结束时 video 层已释放、合成器还在用旧帧），5 次里约 1 次，与应用逻辑无关
const realErrors = errors.filter((e) => !/Autofill\.|Request Autofill|Window move completed without beginning|ProduceOverlay: Trying to Produce a Overlay representation from a non-existent mailbox|skia_output_device_buffer_queue\.cc:\d+\] Invalid mailbox/.test(e));
if (realErrors.length) {
  console.log('\n收集到的错误：');
  for (const e of realErrors) console.log('  ' + e);
}
// 程序可能还在写日志，删不干净时不要盖住真正的失败原因
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { console.warn('清理临时目录失败：', e.message); }

if (failed) {
  console.error('\nE2E 失败：', failed.stack || failed.message);
  process.exit(1);
}
if (realErrors.length) {
  console.error(`\nE2E 失败：有 ${realErrors.length} 条错误输出`);
  process.exit(1);
}
console.log(`\nE2E 全部通过（${step} 个步骤），截图在 test/screenshots/e2e-*.png`);
process.exit(0);
