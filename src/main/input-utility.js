'use strict';
// 主进程侧：管理输入注入子进程（input-worker.js，Electron utilityProcess），给每个被控会话的 host 页面建一条直连 MessagePort。
//
// 通路：主进程建 MessageChannelMain，一端经 webContents.postMessage 交给该会话的 host 页面（host-preload 收下），
// 另一端经 utilityProcess.postMessage 交给注入子进程，并由主进程绑定 connId。之后输入事件 host 页面 → 子进程直接走，
// 不经主进程 UI 线程（主进程卡在 Windows 模态循环里时也能把「抬起」注入进去，详见 input-worker.js 开头）。
//
// 开关：Windows 默认启用；macOS 默认关闭（辅助功能权限归属未经真机验证），PPDESK_INPUT_UTILITY=1 强制启用、=0 强制关闭。
// 子进程启动失败 / nut-js 加载失败 / 崩溃：自动回退到主进程注入（host-preload 没有 port 时走原来的 IPC）；
// 崩溃后下次会话重新启动，连续崩溃 MAX_CRASHES 次后本次运行不再启用。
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
 *   log(...a)
 */
function createInputUtility(o) {
  const enabled = enabledByEnv();
  let child = null;
  let ready = null; // Promise<boolean>
  let crashes = 0;
  let disabled = !enabled;
  const attached = new Map(); // connId -> webContents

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

  function onExit(proc, code) {
    if (child !== proc) return;
    child = null;
    ready = null;
    crashes++;
    log(`子进程已退出（code=${code}），第 ${crashes} 次；本会话改回主进程注入`);
    if (crashes >= MAX_CRASHES) {
      disabled = true;
      log(`子进程连续退出 ${crashes} 次，本次运行不再启用，一律在主进程注入`);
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
      log('启动失败，回退到主进程注入：', e && e.message);
      disabled = true;
      return Promise.resolve(false);
    }
    child = proc;
    pipeStd(proc.stdout, 'stdout');
    pipeStd(proc.stderr, 'stderr');
    proc.on('exit', (code) => onExit(proc, code));
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok, why) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!ok) {
          log('不可用，回退到主进程注入：', why);
          disabled = true;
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
        } else if (m.type === 'ready') {
          if (!m.nut) {
            finish(false, 'nut-js 加载失败：' + (m.error || ''));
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

  function detach(connId, why) {
    if (!attached.has(connId)) return;
    attached.delete(connId);
    if (child) child.postMessage({ type: 'close', connId, why: why || 'session-end' });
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

  return { enabled, attach, detach, displaysChanged, stop, isAttached: (connId) => attached.has(connId) };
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
