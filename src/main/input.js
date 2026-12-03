'use strict';
// 输入注入（主进程入口）。注入逻辑在 input-core.js（主进程与注入子进程共用）。
//
// 两条通路：
//   1. 子进程通路（Windows 默认）：host 页面经 MessagePort 直接发给 input-worker.js（utilityProcess）注入，不经主进程 UI 线程。
//      见 input-utility.js。会话的 host 页面加载完成时只预先启动子进程（warmUp），
//      DTLS 远端证书核对通过后 session-manager 才调 attachHost 交付 port（核对通过前 port 不存在，子进程通路无从注入）。
//   2. 主进程通路（mac 默认、子进程不可用时回退）：host 页面 → IPC host:input → handle() 在主进程注入。
// PPDESK_FAKE_INPUT=1 时两条通路都不注入，写 <userData>/input-log.jsonl（子进程写的行多一个 via:'utility'）。
const { app, screen, systemPreferences } = require('electron');
const core = require('./input-core');
const displays = require('./displays');

const FAKE_INPUT = require('./devflags').FAKE_INPUT;
const HOST_PLATFORM = core.HOST_PLATFORM;

const axTrusted = () => process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false);

// 最近一次远程输入（任一会话、任一通路）的时间：悬浮条「隐藏」/ 设置关提示条前据此判断是不是控制端在点（见 overlay-window.js）
const REMOTE_BUSY_MS = 1500;
let lastRemoteAt = 0;
function noteRemoteInput() {
  lastRemoteAt = Date.now();
}
/** 最近 ms 毫秒内有没有远程输入 */
function recentRemoteInput(ms = REMOTE_BUSY_MS) {
  return Date.now() - lastRemoteAt < ms;
}

const local = core.createInjector({
  fake: FAKE_INPUT,
  userDataDir: () => app.getPath('userData'),
  findDisplay: displays.findDisplay,
  toScreen: (p) => (typeof screen.dipToScreenPoint === 'function' ? screen.dipToScreenPoint(p) : p),
  isAxTrusted: axTrusted,
});

// ---- 注入子进程（懒创建：第一个被控会话开始时才启动） ----
let utility = null;
function getUtility() {
  if (!utility) {
    const { createInputUtility, buildDisplayTable } = require('./input-utility');
    utility = createInputUtility({
      fake: FAKE_INPUT,
      userDataDir: app.getPath('userData'),
      displayTable: () => buildDisplayTable(displays),
      axTrusted,
      // 子进程崩溃时它记录的仍按着的键由主进程注入器抬起
      releaseHeld: (connId, codes, buttons, why) => local.releaseHeld(connId, codes, buttons, why),
      // 子进程通路的输入不经主进程：子进程收到输入时报一声
      onActivity: noteRemoteInput,
      log: (...a) => console.log(...a),
    });
  }
  return utility;
}

/** 预先启动注入子进程（不交付任何 port）：等 DTLS 核对通过再交付时不用现等子进程启动 */
function warmUp() {
  const u = getUtility();
  if (u.enabled) u.warm();
}

/**
 * 交付直连注入子进程的 MessagePort（子进程通路启用且可用时）。
 * 只能对已通过验证码认证、正在被控（state === 'active'）且 DTLS 远端证书已核对通过的会话调用；
 * isStillValid 在异步启动子进程后再确认一次。
 */
function attachHost(connId, wc, peerPlatform, isStillValid) {
  const u = getUtility();
  if (!u.enabled) return Promise.resolve(false);
  return u.attach(connId, wc, peerPlatform, isStillValid).catch((e) => {
    console.log('[input-utility] 交付输入通道失败，改用主进程注入：', e && e.message);
    return false;
  });
}

/** 显示器增减 / 分辨率 / 缩放变化：更新子进程的显示器表 */
function displaysChanged() {
  if (utility) utility.displaysChanged();
}

/** 主进程通路：处理一个输入事件（参数已校验）。ctx：{ connId, displayId, fromPlatform, toast(msg) } */
function handle(evt, ctx) {
  // 控制端窗口失焦时自动发的「全部抬起」不算对方在操作（点不了任何东西）
  if (evt.t !== 'release-all') noteRemoteInput();
  local.handle(evt, ctx);
}

function releaseAll(connId) {
  local.releaseAll(connId);
}

/** 会话结束：两条通路都抬起仍按着的键、清理状态 */
function endSession(connId) {
  local.endSession(connId);
  if (utility) utility.detach(connId, 'session-end');
}

module.exports = {
  handle,
  recentRemoteInput,
  releaseAll,
  endSession,
  attachHost,
  warmUp,
  displaysChanged,
  mapPoint: local.mapPoint,
  sanitizeInput: core.sanitizeInput,
  pickFromPlatform: core.pickFromPlatform,
  HOST_PLATFORM,
};
