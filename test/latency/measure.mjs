// 端到端鼠标延迟测量：本机起一个开发版控制端连接被控端，被控端桌面上跑探针窗口（probe.ps1），
// 每次用 Playwright 发一次鼠标移动，逐帧（requestVideoFrameCallback）看画面上的变化，记录：
//   事件 → 发出 ctrl 消息 → 收到对方光标坐标(cur) → 第一帧新画面到达 → 画面上探针指示块变色 / 光标出现在新位置
// 同时采集网络 RTT（ctrl ping/pong + ICE 候选对）、接收端 jitterBuffer / 解码耗时；
// 加 --host-cdp 时再从被控端拿：渲染进程收到 mm 的时刻、主进程注入耗时、编码耗时、抓屏帧率（见 host-cdp.mjs）。
//
// 用法：
//   node test/latency/measure.mjs --ssh gwin [--quality balanced,hd] [--n 60] [--host-cdp] [--label 基线]
//   node test/latency/measure.mjs --id 145094057 --code ABCD1234   （不用 ssh：自己在被控端开好探针 probe.ps1）
// 选项：
//   --ssh <host>      经 ssh 读验证码、起/停探针、取探针日志（Windows 被控端）
//   --server <url>    信令服务器，默认 wss://desk.prompt2app.dev
//   --quality a,b     依次测的画质档（smooth/balanced/hd），默认 balanced,hd
//   --n <次数>        每档试验次数，默认 60（一半跨半屏：探针+光标都变；一半同半屏：只有光标变）
//   --warmup <秒>     切档后等多久再测，默认 6
//   --host-cdp        被控端以 --remote-debugging-port=9222 --inspect=9229 启动时，经 ssh 隧道拿被控端打点
//   --restart-host    （配合 --ssh --host-cdp）先把被控端安装版以调试参数重启，测完再正常重启恢复
//   --out <file>      结果 JSON，默认 test/latency/results/<时间>-<label>.json
//   --no-wait         被控端有别人在连时不等待，直接退出
//   --dev-host        （配合 --ssh）被控端用 gwin 上的开发版（gwin.mjs useDevHost）：先把本机 src/ 部署过去
//                     （--no-deploy 跳过），以独立 userData / 设备 ID 启动，测完停掉；安装版不受影响
//   --viewer-data <dir> 控制端 userData 目录，默认固定的 <tmp>/ppdesk-lat-viewer（沿用同一个设备 ID；
//                     每次用新目录会注册新设备，连跑几次就被服务器「新设备注册过于频繁」拒绝）
//   --root <dir>      用另一份代码（例如主工作区 / 旧版本的检出）当控制端、部署到开发版被控端，做新旧对比；默认本仓库。
//                     gwin 上的开发版目录可用环境变量 PPDESK_GWIN_DEV 换（见 gwin.mjs）
//   --viewer-args "…" 控制端（本机开发版）额外的 Chromium 命令行参数，例如对比时关掉默认的 WebRTC 低延迟设置：
//                     --viewer-args "--force-fieldtrials=PPDeskBaseline/On/"
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gwin from './gwin.mjs';
import { summarize, printReport } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function parseArgs(argv) {
  const o = { server: 'wss://desk.prompt2app.dev', quality: 'balanced,hd', n: 60, warmup: 6, label: '', wait: true, deploy: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--ssh') o.ssh = next();
    else if (a === '--id') o.id = next();
    else if (a === '--code') o.code = next();
    else if (a === '--server') o.server = next();
    else if (a === '--quality') o.quality = next();
    else if (a === '--n') o.n = Number(next());
    else if (a === '--warmup') o.warmup = Number(next());
    else if (a === '--label') o.label = next();
    else if (a === '--out') o.out = next();
    else if (a === '--host-cdp') o.hostCdp = true;
    else if (a === '--no-wait') o.wait = false;
    else if (a === '--restart-host') o.restartHost = true;
    else if (a === '--screen') o.screen = next();
    else if (a === '--dev-host') o.devHost = true;
    else if (a === '--no-deploy') o.deploy = false;
    else if (a === '--viewer-data') o.viewerData = next();
    else if (a === '--viewer-args') o.viewerArgs = next().split(' ').filter(Boolean);
    else if (a === '--root') o.root = path.resolve(next());
    else { console.error('未知参数', a); process.exit(2); }
  }
  return o;
}

const opt = parseArgs(process.argv.slice(2));
const APP_ROOT = opt.root || ROOT;
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 试验位置：L1/L2 在左半屏，R1/R2 在右半屏；循环 L1→R1(跨) R1→R2(同) R2→L2(跨) L2→L1(同)
const POS = { L1: [0.3, 0.55], L2: [0.3, 0.8], R1: [0.7, 0.55], R2: [0.7, 0.8] };
const CYCLE = [['R1', 'cross'], ['R2', 'same'], ['L2', 'cross'], ['L1', 'same']];

async function waitIdle() {
  for (let i = 0; ; i++) {
    const s = await gwin.activeSession(opt.ssh);
    if (!s.active) return;
    if (!opt.wait) throw new Error(`被控端正在被 ${s.peer} 连接（${s.since} 起），先不测`);
    if (i === 0) log(`被控端正在被 ${s.peer} 连接（${s.since} 起），等它结束……`);
    if (i > 60) throw new Error('等了 30 分钟还在连接，放弃');
    await sleep(30000);
  }
}

async function main() {
  let id = opt.id;
  let code = opt.code;
  let screenW = 1920;
  let screenH = 1080;
  if (opt.screen) [screenW, screenH] = opt.screen.split('x').map(Number);
  let hostCdp = null;
  let restarted = false;
  if (opt.ssh) {
    if (opt.devHost) {
      gwin.useDevHost();
      if (opt.deploy) log('部署开发版被控端', (await gwin.deployDevHost(opt.ssh, APP_ROOT)).trim());
      log('启动开发版被控端', (await gwin.startDevHost(opt.ssh, opt.hostCdp ? '--remote-debugging-port=9222 --inspect=9229' : '')).trim());
    }
    await waitIdle();
    if (opt.restartHost && !opt.devHost) {
      log('以调试参数重启被控端……');
      log(await gwin.restartHost(opt.ssh, '--remote-debugging-port=9222 --inspect=9229'));
      restarted = true;
    }
    const c = await gwin.readCode(opt.ssh);
    id = id || c.id;
    code = code || c.code;
    log('被控端', id, '探针启动中');
    await gwin.startProbe(opt.ssh, path.join(HERE, 'probe.ps1'), { minutes: 30 });
    log('探针已启动');
  }
  if (!id || !code) throw new Error('缺少设备 ID / 验证码（--ssh 或 --id/--code）');

  const userData = opt.viewerData || path.join(os.tmpdir(), 'ppdesk-lat-viewer');
  fs.mkdirSync(userData, { recursive: true });
  const env = { ...process.env, PPDESK_SERVER: opt.server, PPDESK_USER_DATA: userData };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    args: [APP_ROOT, '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', ...(opt.viewerArgs || [])],
    cwd: APP_ROOT,
    env,
    timeout: 60000,
  });
  const result = { label: opt.label, root: APP_ROOT, devHost: !!opt.devHost, viewerArgs: opt.viewerArgs || [], startedAt: new Date().toISOString(), id, server: opt.server, host: opt.ssh || null, runs: [] };
  let probeLog = '';
  try {
    const main = await app.firstWindow();
    await main.waitForLoadState('domcontentloaded');
    // 沿用的 userData 一启动就显示上次的设备 ID，要等到真正连上服务器（「已连接服务器」）再点连接
    await main.waitForFunction(() => /\d{3} \d{3} \d{3}/.test(document.body.innerText) && /已连接服务器/.test(document.body.innerText), null, { timeout: 30000 });
    await main.click('#partner-id');
    // 沿用的 userData 里可能留着上次输入的 ID，先清空
    await main.fill('#partner-id', '');
    await main.keyboard.type(String(id), { delay: 10 });
    const vp = app.waitForEvent('window', { timeout: 15000 });
    await main.click('#btn-connect');
    const viewer = await vp;
    viewer.on('console', (m) => { if (m.type() === 'error') log('[viewer error]', m.text()); });
    await viewer.waitForSelector('#code-input', { state: 'visible', timeout: 20000 });
    const harness = fs.readFileSync(path.join(HERE, 'harness.js'), 'utf8');
    log('注入测量代码', await viewer.evaluate(harness + '\n;installLatencyHarness()'));
    await viewer.fill('#code-input', code);
    await viewer.click('#code-submit');
    await viewer.waitForFunction(() => document.getElementById('video').videoWidth > 0, null, { timeout: 60000 });
    log('出画面', await viewer.evaluate(() => `${document.getElementById('video').videoWidth}×${document.getElementById('video').videoHeight}`));
    await viewer.bringToFront().catch(() => {});

    if (opt.hostCdp) {
      const { attachHost } = await import('./host-cdp.mjs');
      hostCdp = await attachHost(opt.ssh);
      log('已接上被控端调试端口');
    }

    // ping 循环：ctrl 通道上的应用层 RTT（和输入走的是同一条路）
    const pingTimer = setInterval(() => { viewer.evaluate(() => window.__latPing()).catch(() => {}); }, 300);
    let cur = 'L1';
    for (const quality of opt.quality.split(',').map((s) => s.trim()).filter(Boolean)) {
      log('切换画质', quality);
      await viewer.evaluate((q) => { const b = document.querySelector(`[data-quality="${q}"]`); if (b) b.click(); }, quality);
      // 先把光标放到起点
      await moveTo(viewer, POS[cur]);
      await sleep(opt.warmup * 1000);
      await viewer.evaluate(() => { window.__latTakeRtts(); window.__latTakeFrames(); window.__latTakeTiming(); window.__lat.recordFrames = true; });
      const s0 = await viewer.evaluate(() => window.__latStats());
      const h0 = hostCdp ? await hostCdp.snapshot() : null;
      const run = { quality, trials: [], stats0: s0, host0: h0 };
      for (let i = 0; i < opt.n; i++) {
        const [to, kind] = CYCLE[i % CYCLE.length];
        const [nx, ny] = POS[to];
        const expectInd = kind === 'cross' ? (nx > 0.5 ? 'white' : 'black') : null;
        const pre = await viewer.evaluate((o) => window.__latArm(o), { i, kind, from: cur, to, nx, ny, expectInd, screenW });
        await moveTo(viewer, [nx, ny]);
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          if (await viewer.evaluate(() => window.__latTrialDone())) break;
          await sleep(15);
        }
        const tr = await viewer.evaluate(() => window.__latFinish());
        tr.preState = pre;
        run.trials.push(tr);
        cur = to;
        if ((i + 1) % 10 === 0) log(`${quality} ${i + 1}/${opt.n}`);
        await sleep(150 + Math.random() * 350); // 打散和抓屏周期的相位
      }
      run.stats1 = await viewer.evaluate(() => window.__latStats());
      run.host1 = hostCdp ? await hostCdp.snapshot() : null;
      run.rtts = await viewer.evaluate(() => window.__latTakeRtts());
      run.frames = await viewer.evaluate(() => { window.__lat.recordFrames = false; return window.__latTakeFrames(); });
      run.timing = await viewer.evaluate(() => window.__latTakeTiming());
      run.hostEvents = hostCdp ? await hostCdp.takeEvents() : null;
      result.runs.push(run);
    }
    clearInterval(pingTimer);
    result.timeOrigin = await viewer.evaluate(() => performance.timeOrigin);
  } finally {
    if (hostCdp) await hostCdp.close().catch(() => {});
    await app.close().catch(() => {});
    if (opt.ssh) {
      probeLog = await gwin.stopProbe(opt.ssh).catch((e) => { log('停探针失败', e.message); return ''; });
      log('探针已关闭');
    }
    if (opt.devHost) log('停止开发版被控端', (await gwin.stopDevHost(opt.ssh).catch((e) => e.message)).trim());
    if (restarted) {
      await sleep(2000);
      log('恢复被控端正常启动', await gwin.restartHost(opt.ssh, '').catch((e) => '失败：' + e.message));
    }
  }
  result.probe = gwin.parseProbeLog(probeLog);
  result.screen = { w: screenW, h: screenH };
  const out = opt.out || path.join(HERE, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}${opt.label ? '-' + opt.label : ''}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const summary = summarize(result);
  result.summary = summary;
  fs.writeFileSync(out, JSON.stringify(result, null, 1));
  printReport(summary);
  log('结果已写入', out);
}

async function moveTo(viewer, [nx, ny]) {
  const p = await viewer.evaluate(([x, y]) => window.__latClient(x, y), [nx, ny]);
  if (!p) throw new Error('算不出窗口坐标');
  await viewer.mouse.move(p.x, p.y);
}

main().catch((e) => { console.error(e); process.exit(1); });
