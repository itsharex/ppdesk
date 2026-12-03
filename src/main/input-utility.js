'use strict';
// 主进程侧：管理输入注入子进程（input-worker.js，Electron utilityProcess），给每个被控会话的 host 页面建一条直连 MessagePort。
//
// 通路：主进程建 MessageChannelMain，一端经 webContents.postMessage 交给该会话的 host 页面（host-preload 收下），
// 另一端经 utilityProcess.postMessage 交给注入子进程，并由主进程绑定 connId。之后输入事件 host 页面 → 子进程直接走，
// 不经主进程 UI 线程（主进程卡在 Windows 模态循环里时也能把「抬起」注入进去，详见 input-worker.js 开头）。
//
// 开关：Windows 默认启用；macOS 默认关闭（辅助功能权限归属未经真机验证），PPDESK_INPUT_UTILITY=1 强制启用、=0 强制关闭。
// 子进程启动失败 / nut-js 加载失败 / 崩溃：自动回退到主进程注入（host-preload 没有 port 时走原来的 IPC）。
// 启动超时、启动后立即退出、运行中崩溃都算一次失败，下次会话重新启动；连续失败 MAX_CRASHES 次后本次运行不再启用。
// 子进程正常服务完一个会话（会话结束时它还活着）就把计数清零。nut-js 加载失败这类确定性错误直接停用。
// 崩溃时子进程记录的「仍按着的键 / 鼠标键」随进程丢失，所以子进程每次按下状态变化都同步一份（只有 code 和键号）给主进程，
// 崩溃时由主进程注入器补抬起（o.releaseHeld）。
const path = require('path');
const { utilityProcess, MessageChannelMain, screen } = require('electron');

const WORKER = path.join(__dirname, 'input-worker.js');
const READY_TIMEOUT_MS = 8000;
const MAX_CRASHES = 3;

function enabledByEnv() {
  const v = process.env.PPDESK_INPUT_UTILITY;
  if (v === '1') return true;
  if (v === '0') return false;
  return process.platform === 'win32';
}

/**
 * @param {object} o
 *   fake          假输入（PPDESK_FAKE_INPUT）
 *   userDataDir   userData 目录
 *   displayTable() 当前显示器表（见 input.js buildDisplayTable）
 *   axTrusted()   mac 辅助功能是否已授权
 *   releaseHeld(connId, codes, buttons, why)  子进程退出时抬起它记录的仍按着的键（主进程注入器执行）
 *   onActivity()  子进程收到了远程输入（悬浮条据此判断「隐藏」是不是控制端点的）
 *   log(...a)
 */
function createInputUtility(o) {
  const enabled = enabledByEnv();
  let child = null;
  let ready = null; // Promise<boolean>
  let crashes = 0;
  let disabled = !enabled;
  const attached = new Map(); // connId -> webContents
  const held = new Map(); // connId -> {codes, buttons}：子进程同步来的仍按着的键（换算后的 code）/ 鼠标键号

  function log(...a) {
    o.log('[input-utility]', ...a);
  }

  function pipeStd(stream, tag) {
    if (!stream) return;
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) log(tag, line);
      }
    });
  }

  // 记一次失败（启动超时 / 启动后立即退出 / 运行中崩溃）；连续 MAX_CRASHES 次后本次运行不再启用
  function countFailure() {
    crashes++;
    if (crashes >= MAX_CRASHES && !disabled) {
      disabled = true;
      log(`子进程连续失败 ${crashes} 次，本次运行不再启用，一律在主进程注入`);
    }
  }

  // 子进程没了：它记录的仍按着的键由主进程补抬起（Windows 上 SendInput 注入的按下状态不会因注入进程退出而恢复）
  function releaseOrphans(why) {
    for (const [connId, h] of held) {
      if (!h.codes.length && !h.buttons.length) continue;
      log(`会话 ${connId} 子进程退出时仍按着 ${h.codes.length} 个键、${h.buttons.length} 个鼠标键，由主进程抬起`);
      try { o.releaseHeld(connId, h.codes, h.buttons, why); } catch (e) { log('补抬起失败：', e && e.message); }
    }
    held.clear();
  }

  function onExit(proc, code) {
    if (child !== proc) return;
    child = null;
    ready = null;
    releaseOrphans('utility-exit');
    // 还没就绪就退出的由 start() 里的 finish 记失败，这里不重复计数
    if (proc.ppReady) {
      countFailure();
      log(`子进程已退出（code=${code}），连续第 ${crashes} 次；本会话改回主进程注入，下次会话${disabled ? '不再' : '重新'}启动子进程`);
    }
    // 还连着的 host 页面：丢掉 port，改走 IPC（主进程注入）
    for (const [connId, wc] of attached) {
      try { if (!wc.isDestroyed()) wc.send('host:inputPortLost'); } catch (_) { /* ignore */ }
      log('会话', connId, '回退到主进程注入');
    }
    attached.clear();
  }

  function start() {
    let proc;
    try {
      proc = utilityProcess.fork(WORKER, [], {
        serviceName: 'PP远程 输入注入',
        stdio: 'pipe',
        // mac：libnut 原生模块由第三方签名
        allowLoadingUnsignedLibraries: process.platform === 'darwin',
      });
    } catch (e) {
      countFailure();
      log('启动失败，本会话回退到主进程注入：', e && e.message);
      return Promise.resolve(false);
    }
    child = proc;
    pipeStd(proc.stdout, 'stdout');
    pipeStd(proc.stderr, 'stderr');
    proc.on('exit', (code) => onExit(proc, code));
    return new Promise((resolve) => {
      let done = false;
      // fatal：确定性错误（nut-js 加载失败），重试也没用，直接停用；其它（超时、立即退出）记一次失败，下次会话再试
      const finish = (ok, why, fatal) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (ok) {
          proc.ppReady = true;
        } else {
          if (fatal) disabled = true;
          else countFailure();
          log(`不可用，${disabled ? '本次运行停用' : '本会话'}回退到主进程注入：`, why);
          if (child === proc) {
            child = null;
            ready = null;
          }
          try { proc.kill(); } catch (_) { /* ignore */ }
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false, `${READY_TIMEOUT_MS}ms 内没有就绪`), READY_TIMEOUT_MS);
      proc.on('message', (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'log') {
          log(String(m.msg || ''));
        } else if (m.type === 'activity') {
          // 收到了远程输入（只是一个信号，不带内容）
          if (o.onActivity) o.onActivity();
        } else if (m.type === 'held') {
          // 只认主进程交付过 port 的会话；内容只是 code 字符串和 0..2 的键号
          if (typeof m.connId !== 'string' || !attached.has(m.connId)) return;
          const codes = Array.isArray(m.codes) ? m.codes.filter((c) => typeof c === 'string' && c.length <= 64).slice(0, 64) : [];
          const buttons = Array.isArray(m.buttons) ? m.buttons.filter((b) => b === 0 || b === 1 || b === 2) : [];
          if (codes.length || buttons.length) held.set(m.connId, { codes, buttons });
          else held.delete(m.connId);
        } else if (m.type === 'ready') {
          if (!m.nut) {
            finish(false, 'nut-js 加载失败：' + (m.error || ''), true);
            return;
          }
          let extra = '';
          if (m.screen) {
            const t = o.displayTable();
            const p = t.list && t.list.find((d) => d.id === t.primaryId);
            const want = p && (p.phys || p.bounds);
            extra = ` nut 主屏 ${m.screen.w}×${m.screen.h}` + (want ? `，主显示器${process.platform === 'win32' ? '物理' : ''} ${want.width}×${want.height}` : '');
            if (want && (want.width !== m.screen.w || want.height !== m.screen.h)) extra += '（不一致：坐标可能有偏差）';
          }
          log(`已就绪 pid=${m.pid}${o.fake ? '（假输入）' : ''}${extra}`);
          finish(true);
        }
      });
      proc.on('exit', () => finish(false, '子进程启动后立即退出'));
      proc.postMessage({ type: 'init', fake: !!o.fake, userDataDir: o.userDataDir });
      proc.postMessage({ type: 'displays', table: o.displayTable() });
    });
  }

  function ensure() {
    if (disabled) return Promise.resolve(false);
    if (!ready) ready = start();
    return ready;
  }

  /**
   * 给已认证、正在被控的会话的 host 页面交付直连 port。调用方负责确认会话状态和页面身份。
   * @returns {Promise<boolean>} 是否交付成功（false 时 host 页面继续走 IPC → 主进程注入）
   */
  async function attach(connId, wc, peerPlatform, isStillValid) {
    const ok = await ensure();
    if (!ok || !child) return false;
    if (wc.isDestroyed() || (isStillValid && !isStillValid())) return false;
    const { port1, port2 } = new MessageChannelMain();
    child.postMessage({ type: 'displays', table: o.displayTable() });
    child.postMessage({ type: 'port', connId, peerPlatform: peerPlatform || '', ax: o.axTrusted() }, [port2]);
    // 光标位置也从子进程取（主进程卡住时控制端照样看得到光标在动）。只在 Windows：mac 上 libnut 取光标在未授权「辅助功能」时
    // 每次都会弹授权请求，mac 继续用主进程 screen.getCursorScreenPoint（不需要权限）。假输入时也走主进程（e2e 在主进程打桩）。
    wc.postMessage('host:inputPort', { cursor: !o.fake && process.platform === 'win32' }, [port1]);
    attached.set(connId, wc);
    log('会话', connId, '输入改由子进程注入');
    return true;
  }

  /** 预先启动子进程（不交付 port）；失败照常计数，下次 attach 时按规则重试或回退主进程注入 */
  function warm() {
    ensure().catch(() => {});
  }

  function detach(connId, why) {
    if (!attached.has(connId)) return;
    attached.delete(connId);
    // 子进程收到 close 会自己抬起这个会话仍按着的键（endSession），这里不再重复
    held.delete(connId);
    if (child) {
      child.postMessage({ type: 'close', connId, why: why || 'session-end' });
      // 子进程完整服务了一个会话：「连续失败」计数清零
      if (crashes) {
        log(`子进程正常服务完一个会话，失败计数（${crashes}）清零`);
        crashes = 0;
      }
    }
  }

  function displaysChanged() {
    if (child) child.postMessage({ type: 'displays', table: o.displayTable() });
  }

  function stop() {
    disabled = true;
    if (child) {
      const c = child;
      child = null;
      try { c.kill(); } catch (_) { /* ignore */ }
    }
  }

  if (enabled) log('已启用（' + (process.env.PPDESK_INPUT_UTILITY ? `PPDESK_INPUT_UTILITY=${process.env.PPDESK_INPUT_UTILITY}` : '平台默认') + '）');

  return { enabled, warm, attach, detach, displaysChanged, stop, isAttached: (connId) => attached.has(connId) };
}

/** 显示器表：给子进程做坐标换算 / 光标位置。Windows 上附带每个显示器的物理像素矩形（dipToScreenRect） */
function buildDisplayTable(displays) {
  if (displays.isFakeScreen()) {
    const d = displays.findDisplay(null);
    return { fake: { bounds: Object.assign({}, d.bounds) }, primaryId: 'fake-1', list: [] };
  }
  const all = screen.getAllDisplays();
  const primaryId = String(screen.getPrimaryDisplay().id);
  const list = all.map((d) => {
    const e = { id: String(d.id), bounds: Object.assign({}, d.bounds) };
    if (process.platform === 'win32' && typeof screen.dipToScreenRect === 'function') {
      try { e.phys = Object.assign({}, screen.dipToScreenRect(null, d.bounds)); } catch (_) { /* ignore */ }
    }
    return e;
  });
  return { fake: null, primaryId, list };
}

module.exports = { createInputUtility, buildDisplayTable, enabledByEnv };
