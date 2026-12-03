// 重拍 README 用的界面截图，输出到 docs/screenshots/*.png
// 用法：node scripts/screenshots.mjs            （端口默认 8878，可用 SHOT_PORT 换；SHOT_KEEP=1 保留临时目录）
//       SHOT_RAW=1 node scripts/screenshots.mjs  只拍不压缩（保留原图）
//       SHOT_OPT_ONLY=1 node scripts/screenshots.mjs  只压缩 docs/screenshots 里的原图（配合 SHOT_RAW=1 调压缩参数用；已压缩过的调色板图会跳过）
//
// 全程在本机跑：临时信令服务器（只监听 127.0.0.1）+ 两个开发版 Electron 实例，数据目录都在系统临时目录里，
// 设备 ID / 验证码是这次临时分配的，不连官方服务器，也不会拍到本机真实桌面、文件、用户名：
// - A（被控端）：假屏幕 + 假输入 + 分辨率 mock，下载目录指向临时目录；假屏幕的内容换成下面 SCENE_PATCH 画的示意桌面
// - B（控制端）：也开假屏幕 / 假输入，避免触发 macOS 屏幕录制、辅助功能权限检查
// - 两边的剪贴板、鼠标位置都打桩（同 test/e2e/run.mjs），不读写本机剪贴板，悬浮条不受真实鼠标影响
// - 设备名固定为「办公室电脑」「我的 MacBook」，不用本机主机名
// - 设置里的信令地址、左下角的连接状态只改显示值（不保存），按安装包默认的 wss:// 官方服务器显示，不出现这次用的本机端口
// 拍完后用 python3 + Pillow 压缩（没有 Pillow 时保留原图并提示）：原图尺寸相同的几张为一组、缩放比例一致，
// 先试无损（可缩到 0.85 倍），放不进上限再量化成 256 色。
import { _electron as electron } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SHOT_PORT || 8878);
const SERVER_URL = `ws://127.0.0.1:${PORT}`;
const OUT = path.join(ROOT, 'docs', 'screenshots');
const TMP = process.env.SHOT_OPT_ONLY ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-shots-'));
const DIR_A = path.join(TMP, 'userA');
const DIR_B = path.join(TMP, 'userB');
// 文件传输列表会显示对方保存的完整路径：用一个短的、不含用户名、以 Downloads 结尾的目录
// （正式版默认存到对方的「下载」目录；系统临时目录在 mac 上是 /var/folders/…，Windows 上含用户名）
function demoDownloads() {
  // 目录名尽量短：传输列表一行放得下完整的「…/Downloads/季度报告.pdf」
  let base = process.platform === 'win32' ? 'C:\\pp' : '/tmp/pp';
  if (fs.existsSync(base)) base = fs.mkdtempSync(base + '-'); // 不动已有的同名目录
  else fs.mkdirSync(base);
  fs.mkdirSync(path.join(base, 'Downloads'));
  return base;
}
const DL_BASE = process.env.SHOT_OPT_ONLY ? '' : demoDownloads();
const DL_A = DL_BASE && path.join(DL_BASE, 'Downloads');
const DL_B = path.join(TMP, 'downloadsB');
const NAME_A = '办公室电脑';
const NAME_B = '我的 MacBook';
const DEFAULT_SERVER = 'wss://desk.prompt2app.dev';
const MAX_BYTES = 300 * 1000; // 每张不超过 300KB（十进制）

const cleanups = [];
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[shots]', ...a);
const fmt = (id) => id.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');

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

// ---------------------------------------------------------------- 示意桌面（替换假屏幕内容）
// 作为 init script 注入 A 的 host 页面（主世界）：host.js 对假屏幕 canvas 调 captureStream 时，
// 改为返回另一块 canvas 的流，上面画一个示意桌面（菜单栏、两个窗口、程序坞、鼠标指针），内容全是虚构的。
const SCENE_PATCH = `(() => {
  if (!/\\/renderer\\/host\\//.test(location.pathname)) return;
  const FONT = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function win(ctx, x, y, w, h, title) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 6;
    rr(ctx, x, y, w, h, 12); ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.restore();
    ctx.save(); rr(ctx, x, y, w, h, 12); ctx.clip();
    ctx.fillStyle = '#f2f3f5'; ctx.fillRect(x, y, w, 44);
    ctx.fillStyle = '#e3e5e8'; ctx.fillRect(x, y + 44, w, 1);
    ctx.restore();
    ['#ff5f57', '#febc2e', '#28c840'].forEach((c, i) => { ctx.beginPath(); ctx.arc(x + 22 + i * 20, y + 22, 6.5, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill(); });
    ctx.fillStyle = '#3c4048'; ctx.font = '600 16px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(title, x + w / 2, y + 22); ctx.textAlign = 'left';
  }
  function paint(ctx, W, H) {
    ctx.save();
    ctx.scale(W / 1920, H / 1080);
    // 纯色壁纸、少用渐变：截图要量化成 256 色，大面积渐变会出色带、文件也大
    ctx.fillStyle = '#3a6ea5'; ctx.fillRect(0, 0, 1920, 1080);
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.beginPath(); ctx.arc(1650, 160, 380, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(180, 980, 300, 0, Math.PI * 2); ctx.fill();
    // 菜单栏
    ctx.fillStyle = 'rgba(255,255,255,0.82)'; ctx.fillRect(0, 0, 1920, 30);
    ctx.fillStyle = '#1d1d1f'; ctx.textBaseline = 'middle';
    ctx.font = '600 14px ' + FONT; ctx.fillText('访达', 22, 15);
    ctx.font = '14px ' + FONT;
    ['文件', '编辑', '显示', '前往', '窗口', '帮助'].forEach((t, i) => ctx.fillText(t, 76 + i * 52, 15));
    const d = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    ctx.textAlign = 'right'; ctx.fillText('周三 ' + hm, 1900, 15); ctx.textAlign = 'left';
    // 文档窗口
    win(ctx, 230, 130, 880, 620, '会议纪要.txt');
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#1d1d1f'; ctx.font = '600 28px ' + FONT; ctx.fillText('产品周会纪要', 270, 222);
    ctx.fillStyle = '#6b7280'; ctx.font = '16px ' + FONT; ctx.fillText('时间：周三 14:00　地点：三楼会议室', 270, 260);
    ctx.fillStyle = '#1d1d1f'; ctx.font = '20px ' + FONT;
    ['一、上周进展', '　· 新版安装包已发布，下载页同步更新', '　· 帮助文档补充了常见问题', '二、本周计划', '　· 整理用户反馈，排期下个版本',
      '　· 和设计组确认新图标', '三、待办', '　· 周五前提交测试报告'].forEach((t, i) => {
      ctx.font = (/^[一二三]/.test(t) ? '600 ' : '') + '20px ' + FONT;
      ctx.fillText(t, 270, 318 + i * 44);
    });
    // 图表窗口
    win(ctx, 1170, 250, 560, 430, '销售数据');
    ctx.fillStyle = '#6b7280'; ctx.font = '15px ' + FONT; ctx.fillText('季度销售额（万元）', 1200, 330);
    ctx.fillStyle = '#e5e7eb'; for (let i = 0; i < 5; i++) ctx.fillRect(1200, 380 + i * 56, 500, 1);
    [120, 165, 140, 205, 238, 190].forEach((v, i) => {
      const bh = v; const x = 1222 + i * 80; const y = 604 - bh;
      rr(ctx, x, y, 44, bh, 6); ctx.fillStyle = i === 4 ? '#2f6fed' : '#93b4f5'; ctx.fill();
      ctx.fillStyle = '#6b7280'; ctx.font = '14px ' + FONT; ctx.textAlign = 'center'; ctx.fillText((i + 1) + '月', x + 22, 630); ctx.textAlign = 'left';
    });
    // 程序坞
    ctx.save(); rr(ctx, 660, 990, 600, 76, 22); ctx.fillStyle = 'rgba(255,255,255,0.32)'; ctx.fill(); ctx.restore();
    ['#2f6fed', '#34c759', '#ff9f0a', '#ff375f', '#5e5ce6', '#64d2ff', '#8e8e93'].forEach((c, i) => {
      rr(ctx, 684 + i * 82, 1001, 56, 56, 14); ctx.fillStyle = c; ctx.fill();
    });
    // 鼠标指针（假屏幕把指针画进画面）
    const cx = 1500, cy = 470;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx, cy + 26); ctx.lineTo(cx + 6.5, cy + 19.5); ctx.lineTo(cx + 11, cy + 29);
    ctx.lineTo(cx + 15, cy + 27); ctx.lineTo(cx + 10.5, cy + 18); ctx.lineTo(cx + 19, cy + 18); ctx.closePath();
    ctx.fillStyle = '#000'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.fill(); ctx.stroke();
    ctx.restore();
  }
  window.__shotPaint = paint;
  const orig = HTMLCanvasElement.prototype.captureStream;
  HTMLCanvasElement.prototype.captureStream = function (fps) {
    if (this.__shotScene) return orig.call(this, fps);
    const c = document.createElement('canvas');
    c.width = this.width; c.height = this.height; c.__shotScene = true;
    const ctx = c.getContext('2d');
    const tick = () => paint(ctx, c.width, c.height);
    tick();
    setInterval(tick, 1000 / 30);
    return orig.call(c, fps);
  };
})();`;

// ---------------------------------------------------------------- 信令服务器
/** 端口上有任何程序在监听（不管是不是 HTTP）都算占用 */
function portBusy(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(1000, () => { sock.destroy(); resolve(true); });
  });
}

async function startServer() {
  const busy = await portBusy(PORT);
  if (busy) throw new Error(`端口 ${PORT} 已被占用，请换一个（SHOT_PORT=...）`);
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_FILE: path.join(TMP, 'server', 'devices.json'), ICE_SERVERS: '[]' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  proc.stderr.on('data', (d) => errors.push('[server] ' + String(d).trim()));
  cleanups.push(() => { if (proc.exitCode === null) proc.kill('SIGTERM'); });
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error('信令服务器已退出');
    return (await fetch(`http://127.0.0.1:${PORT}/health`)).ok;
  }, '信令服务器 /health');
  log(`信令服务器 pid=${proc.pid} 端口 ${PORT}`);
}

// ---------------------------------------------------------------- Electron 实例
function watchPage(tag, page) {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${tag} console.error] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[${tag} pageerror] ${e.message}`));
}

async function launch(tag, dir, name, extraEnv, initScript) {
  fs.mkdirSync(dir, { recursive: true });
  // 设备名、信令地址写进配置（不用环境变量 PPDESK_SERVER，界面上就不会出现「由环境变量锁定」）
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ deviceName: name, serverUrl: SERVER_URL }));
  const env = { ...process.env, PPDESK_USER_DATA: dir, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.PPDESK_SERVER;
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env, timeout: 60000 });
  cleanups.push(() => app.close().catch(() => {}));
  if (initScript) await app.context().addInitScript(initScript);
  app.on('window', (p) => watchPage(tag, p));
  const main = await app.firstWindow();
  watchPage(tag, main);
  await main.waitForLoadState('domcontentloaded');
  // 主窗口常被别的窗口挡住：关掉后台节流，否则 setTimeout 会被推迟好几秒（弹窗自动聚焦等时机就对不上）
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.setBackgroundThrottling(false);
  });
  await app.evaluate(({ clipboard, screen }) => {
    globalThis.__shotClip = '';
    clipboard.readText = () => globalThis.__shotClip;
    clipboard.writeText = () => {};
    globalThis.__shotCursor = null;
    screen.getCursorScreenPoint = () => globalThis.__shotCursor || { x: -99999, y: -99999 };
  });
  return { app, main, tag };
}

function windowsOf(inst, file) {
  return inst.app.windows().filter((p) => {
    try { return p.url().includes(`/renderer/${file}/`); } catch (_) { return false; }
  });
}

const toolbarCollapsed = (page) => page.evaluate(() => document.getElementById('toolbar-wrap').classList.contains('collapsed'));
/** 鼠标移到窗口顶部热区展开工具栏，再停在左侧设备名上（不落在按钮上，避免悬停高亮） */
async function showToolbar(page) {
  for (let i = 0; i < 3; i++) {
    if (await toolbarCollapsed(page)) {
      const x = await page.evaluate(() => { const b = document.getElementById('toolbar').getBoundingClientRect(); return b.left + b.width / 2; });
      await page.mouse.move(x, 2);
      await waitFor(async () => !(await toolbarCollapsed(page)), '工具栏展开', 3000, 50);
    }
    const box = await page.locator('.tb-peer').boundingBox();
    await page.mouse.move(box.x + 12, box.y + box.height / 2);
    await sleep(80);
    if (!(await toolbarCollapsed(page))) return;
  }
  throw new Error('工具栏无法展开');
}

async function shot(page, name, opts = {}) {
  const file = path.join(OUT, name + '.png');
  await page.screenshot({ path: file, ...opts });
  log('截图', path.relative(ROOT, file));
  return file;
}

async function openMainMenuItem(page, text) {
  await page.click('#btn-menu');
  await page.locator('#popover-layer button', { hasText: text }).first().click();
  await page.waitForSelector('#modal-layer .modal', { state: 'visible', timeout: 5000 });
  await sleep(400); // 等弹窗动画结束
  // 弹窗打开时会自动聚焦第一个输入框（setTimeout，窗口在后台时会被推迟）：等它聚焦后再去掉，截图里不出现输入框的高亮边框
  if (await page.locator('#modal-layer .modal input').count()) {
    await waitFor(() => page.evaluate(() => document.activeElement && document.activeElement.tagName === 'INPUT' && !!document.activeElement.closest('.modal')), '弹窗输入框自动聚焦', 3000, 50).catch(() => {});
  }
  const still = await page.evaluate(() => {
    const a = document.activeElement;
    if (a && a !== document.body && a.blur) a.blur();
    return document.activeElement && document.activeElement !== document.body ? document.activeElement.id || document.activeElement.tagName : '';
  });
  if (still) log('弹窗里仍有聚焦元素', still);
}
async function closeModal(page) {
  await page.keyboard.press('Escape');
  await waitFor(async () => (await page.locator('#modal-layer .modal').count()) === 0, '关闭弹窗', 3000).catch(() => {});
  await sleep(200);
}

/**
 * 左下角连接状态按连官方服务器（wss://）时的样子显示「已连接服务器 · 已加密」（同 app.js renderSidebar），
 * 和设置里显示的默认地址一致；这次实际连的是本机 ws://，只改显示文字
 */
async function showDefaultServer(page) {
  await page.evaluate(() => {
    const foot = document.getElementById('foot-status');
    if (foot && /^已连接服务器/.test(foot.textContent)) {
      foot.textContent = '已连接服务器 · 已加密';
      foot.title = '信令经 wss://（TLS）加密传输';
    }
  });
}

// ---------------------------------------------------------------- 主流程
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await startServer();

  // A 的「系统」分辨率设成 1920×1080（分辨率 mock 从这里读当前值）
  fs.mkdirSync(DIR_A, { recursive: true });
  fs.writeFileSync(path.join(DIR_A, 'fake-resolution.json'), JSON.stringify({ w: 1920, h: 1080 }));
  const A = await launch('A', DIR_A, NAME_A, {
    PPDESK_FAKE_SCREEN: '1', PPDESK_FAKE_SCREEN_MODE: 'desktop-cursor', PPDESK_FAKE_INPUT: '1', PPDESK_FAKE_RESOLUTION: '1', PPDESK_DOWNLOAD_DIR: DL_A,
  }, SCENE_PATCH);
  const B = await launch('B', DIR_B, NAME_B, { PPDESK_FAKE_SCREEN: '1', PPDESK_FAKE_INPUT: '1', PPDESK_DOWNLOAD_DIR: DL_B });

  const readId = (inst) => waitFor(async () => {
    const d = ((await inst.main.textContent('#self-id')) || '').replace(/\s/g, '');
    return /^\d{9}$/.test(d) ? d : null;
  }, inst.tag + ' 显示设备 ID', 20000);
  const idA = await readId(A);
  await readId(B);

  // 两边都打开「允许他人远程协助」
  for (const inst of [A, B]) {
    await inst.main.click('.allow-switch .switch');
    await waitFor(() => inst.main.isChecked('#sw-allow'), inst.tag + ' 开关打开');
  }
  const codeA = (await A.main.textContent('#self-code')).trim();
  log(`A=${fmt(idA)} 验证码 ${codeA}（临时）`);

  // B 输入 A 的 ID 连接
  await B.main.click('#partner-id');
  await B.main.keyboard.type(idA, { delay: 20 });
  const viewerP = B.app.waitForEvent('window', { timeout: 15000 });
  await B.main.click('#btn-connect');
  const viewer = await viewerP;
  await viewer.waitForLoadState('domcontentloaded');
  await viewer.waitForSelector('#code-input', { state: 'visible', timeout: 15000 });
  await viewer.click('#code-input');
  await viewer.keyboard.type(codeA, { delay: 30 });
  await waitFor(() => viewer.isEnabled('#code-submit'), '提交按钮可用', 5000);
  await viewer.mouse.move(5, 300);
  // 验证码卡片后面是「连接中」的转圈动画，透过半透明背景能看到残影：截图时先藏起来
  const hideSpinner = await viewer.addStyleTag({ content: '.spinner { visibility: hidden !important; }' });
  await sleep(300);
  // 只截验证码卡片和四周一圈背景：宽高比和主界面（1000×720）一致，README 里两张并排时一样高；
  // 深色渐变背景面积小，也能无损保存（整窗口的渐变量化成 256 色会出色带或噪点）
  const authClip = await viewer.evaluate(() => {
    const r = document.getElementById('card-auth').getBoundingClientRect();
    const w = Math.min(window.innerWidth, Math.round(r.width + 270));
    const h = Math.min(window.innerHeight, Math.round((w * 720) / 1000));
    const x = Math.max(0, Math.min(window.innerWidth - w, Math.round(r.left + r.width / 2 - w / 2)));
    const y = Math.max(0, Math.min(window.innerHeight - h, Math.round(r.top + r.height / 2 - h / 2)));
    return { x, y, width: w, height: h };
  });
  await shot(viewer, 'auth', { clip: authClip });
  await hideSpinner.evaluate((el) => el.remove());

  await viewer.click('#code-submit');
  await waitFor(() => viewer.evaluate(() => document.getElementById('video').videoWidth > 0), '收到画面', 30000);
  await waitFor(() => viewer.evaluate(() => (document.getElementById('tb-stats').innerText || '').includes('直连')), '统计栏显示直连', 10000);
  await sleep(3500); // 等码率、帧率统计稳定

  // 远程画面 + 工具栏
  await showToolbar(viewer);
  await sleep(1200);
  await showToolbar(viewer);
  await shot(viewer, 'viewer');

  // 分辨率菜单
  await showToolbar(viewer);
  await viewer.click('#menu-res [data-menu="res"]');
  await viewer.waitForSelector('#res-list [data-res="1920x1080"]', { state: 'visible', timeout: 8000 });
  await sleep(300);
  await shot(viewer, 'viewer-menu');
  await viewer.click('#menu-res [data-menu="res"]');
  await sleep(300);

  // 快捷键菜单
  await showToolbar(viewer);
  await viewer.click('#menu-keys [data-menu="keys"]');
  await viewer.waitForSelector('#keys-list [data-combo]', { state: 'visible', timeout: 5000 });
  await sleep(300);
  await shot(viewer, 'viewer-keys');
  await viewer.click('#menu-keys [data-menu="keys"]');
  await sleep(300);

  // 发送文件
  const srcDir = path.join(TMP, 'send');
  fs.mkdirSync(srcDir);
  const src = path.join(srcDir, '季度报告.pdf');
  fs.writeFileSync(src, crypto.randomBytes(1200 * 1024 + 4567));
  await viewer.setInputFiles('#file-input', src);
  await waitFor(async () => /已发送到对方/.test((await viewer.textContent('#toasts')) || ''), '提示「已发送到对方」', 20000);
  // 本机回环上传文件时 DataChannel 会短暂挤占，延迟统计跳高；等它回落再拍（传输列表一直在，提示条可能已消失）
  await waitFor(async () => {
    const t = (await viewer.textContent('#st-rtt')) || '';
    const ms = parseInt(t, 10);
    return Number.isFinite(ms) && ms < 30;
  }, '延迟回落', 15000, 100).catch(() => log('延迟没有回落，照常截图'));
  await showToolbar(viewer);
  await sleep(300);
  await shot(viewer, 'file-transfer');

  // 被控端悬浮条：鼠标（打桩）停在悬浮条上让它保持完整显示，拍下后合成到示意桌面顶部
  const overlay = await waitFor(() => windowsOf(A, 'overlay')[0], 'A 的悬浮条', 5000);
  const ob = await A.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/overlay/'));
    return w.getBounds();
  });
  await A.app.evaluate((_e, p) => { globalThis.__shotCursor = p; }, { x: ob.x + 20, y: ob.y + 10 });
  await waitFor(() => overlay.evaluate(() => getComputedStyle(document.getElementById('bar')).visibility !== 'hidden'), '悬浮条完整显示', 5000);
  await sleep(1000);
  // 红点在闪烁（opacity 1 ↔ .35），等它亮的时候再拍
  await waitFor(() => overlay.evaluate(() => Number(getComputedStyle(document.querySelector('#bar .rec')).opacity) > 0.95), '红点亮起', 3000, 20);
  const ovPng = await overlay.screenshot({ omitBackground: true });
  const ovCss = await overlay.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await A.app.evaluate(() => { globalThis.__shotCursor = null; });
  const host = windowsOf(A, 'host')[0];
  const dataUrl = await host.evaluate(async ([b64, css]) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    // 截取示意桌面（1920×1080 逻辑坐标）顶部居中的窄条：菜单栏 + 悬浮条 + 少量壁纸，不露出被截断的窗口文字；
    // 按 2 倍像素画，悬浮条按真实位置放在菜单栏下方 4px
    const crop = { x: 960 - 380, y: 0, w: 760, h: 112 };
    const c = document.createElement('canvas');
    c.width = crop.w * 2; c.height = crop.h * 2;
    const ctx = c.getContext('2d');
    ctx.scale(2, 2);
    ctx.translate(-crop.x, -crop.y);
    window.__shotPaint(ctx, 1920, 1080);
    ctx.drawImage(img, 960 - css.w / 2, 30 + 4, css.w, css.h);
    return c.toDataURL('image/png');
  }, [ovPng.toString('base64'), ovCss]);
  fs.writeFileSync(path.join(OUT, 'overlay.png'), Buffer.from(dataUrl.split(',')[1], 'base64'));
  log('截图 docs/screenshots/overlay.png');

  // 断开
  const closed = viewer.waitForEvent('close', { timeout: 10000 });
  await showToolbar(viewer);
  await viewer.click('#btn-disconnect');
  await closed;
  await waitFor(() => windowsOf(A, 'overlay').length === 0, 'A 的悬浮条关闭', 10000);

  // B 主界面：本机 ID / 验证码，伙伴 ID 输入框，最近连接里有刚才的 A
  await B.main.bringToFront().catch(() => {});
  await waitFor(async () => ((await B.main.textContent('#recent-list')) || '').includes(fmt(idA)), 'B 最近连接显示 A', 10000);
  await B.main.fill('#partner-id', '');
  await B.main.click('#partner-id');
  await B.main.keyboard.type(idA, { delay: 10 });
  await B.main.mouse.move(5, 700);
  await sleep(500);
  await showDefaultServer(B.main);
  await shot(B.main, 'main');

  // 窗口被挡住时 CSS 过渡动画不推进（输入框失焦后的高亮边框会停在半路）：截图前关掉主界面的过渡和动画，直接显示最终状态
  await B.main.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });

  // 设置：信令地址一栏显示安装包默认的官方服务器地址（只改输入框的显示值、不保存），不出现这次临时用的本机端口
  await openMainMenuItem(B.main, '设置');
  await B.main.evaluate((v) => { document.getElementById('st-server').value = v; }, DEFAULT_SERVER);
  await B.main.mouse.move(5, 700);
  await showDefaultServer(B.main);
  await shot(B.main, 'settings');
  await closeModal(B.main);

  // 关于
  await openMainMenuItem(B.main, '关于');
  await B.main.mouse.move(5, 700);
  await showDefaultServer(B.main);
  await shot(B.main, 'about');
  await closeModal(B.main);
}

// ---------------------------------------------------------------- 压缩
// 原图尺寸相同的为一组（同一个窗口拍的几张），组内用同一个缩放比例，点开大图时清晰度一致：
// 1. 先试无损（PNG 压缩优化），可缩到 0.85 倍；组内每张都放得进上限就用这个
// 2. 否则量化成 256 色（带抖动，避免渐变出色带），从原尺寸开始逐步缩小，直到组内每张都放得进
// SHOT_OPT_ONLY 时跳过已经是调色板模式、且不超上限的图（已压缩过，再量化一次只会更糊）
function optimize() {
  const files = fs.readdirSync(OUT).filter((f) => f.endsWith('.png')).map((f) => path.join(OUT, f));
  const py = `
import sys, os, io
from collections import OrderedDict
from PIL import Image
LIMIT = int(sys.argv[1]); SKIP_PAL = sys.argv[2] == '1'
groups = OrderedDict()
for f in sys.argv[3:]:
    im = Image.open(f)
    if SKIP_PAL and im.mode == 'P' and os.path.getsize(f) <= LIMIT:
        print('%s 已压缩过，跳过' % os.path.basename(f)); continue
    im = im.convert('RGB')
    groups.setdefault(im.size, []).append((f, im))
def lossless(im):
    b = io.BytesIO(); im.save(b, 'PNG', optimize=True); return b.getvalue()
def quant(im):
    pal = im.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
    b = io.BytesIO(); im.quantize(palette=pal, dither=Image.Dither.FLOYDSTEINBERG).save(b, 'PNG', optimize=True); return b.getvalue()
def resize(im, s):
    return im if s == 1.0 else im.resize((round(im.width * s), round(im.height * s)), Image.LANCZOS)
def attempt(items, scale, fn):
    out = []
    for f, im in items:
        cur = resize(im, scale); data = fn(cur)
        if len(data) > LIMIT: return None
        out.append((f, cur.size, data))
    return out
for size, items in groups.items():
    res = None; kind = ''
    for s in (1.0, 0.95, 0.9, 0.875, 0.85):
        res = attempt(items, s, lossless)
        if res: kind = '无损'; break
    if not res:
        s = 1.0
        while s >= 0.5:
            res = attempt(items, s, quant)
            if res: kind = '256色'; break
            s = round(s - 0.05, 3)
    if not res:
        print('%dx%d 一组压不到上限，保留原图' % size); continue
    for f, sz, data in res:
        open(f, 'wb').write(data)
        print('%s %dx%d %dKB %s（原图 %dx%d）' % (os.path.basename(f), sz[0], sz[1], len(data) // 1000, kind, size[0], size[1]))
`;
  const r = spawnSync('python3', ['-c', py, String(MAX_BYTES), process.env.SHOT_OPT_ONLY ? '1' : '0', ...files], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.warn('[shots] 压缩失败（需要 python3 + Pillow），保留原图：', (r.stderr || r.error || '').toString().trim());
    return;
  }
  process.stdout.write(r.stdout);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {});
    process.exit(130);
  });
}

if (process.env.SHOT_OPT_ONLY) {
  // 只压缩 docs/screenshots 里已有的图（先用 SHOT_RAW=1 拍原图，再用这个调压缩参数）
  optimize();
  process.exit(0);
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
if (!process.env.SHOT_KEEP) {
  for (const d of [TMP, DL_BASE]) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) { /* ignore */ }
  }
} else log('临时目录', TMP, DL_BASE);
if (errors.length) {
  console.log('\n页面 / 服务器报错：');
  for (const e of errors) console.log('  ' + e);
}
if (failed) {
  console.error('\n截图失败：', failed.stack || failed.message);
  process.exit(1);
}
if (!process.env.SHOT_RAW) optimize();
console.log('\n完成，截图在 docs/screenshots/');
process.exit(0);
