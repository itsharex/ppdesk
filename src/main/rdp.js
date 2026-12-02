'use strict';
// Windows 远程桌面（RDP）相关：
// 用户通过远程桌面登录这台电脑时，一旦断开远程桌面，Windows 就不再渲染这个会话的桌面，谁都抓不到屏幕。
// 解决办法：断开时不要直接关远程桌面窗口，而是把会话切回本机显示器（tscon <会话ID> /dest:console），
// 这样桌面继续显示在本机显示器上，伙伴仍能远程控制。tscon 需要管理员权限，所以用 UAC 提权运行。
const { execFile } = require('child_process');
const path = require('path');

const SYSTEM32 = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');

/** 解析 qwinsta 输出里本进程所在的会话（行首带 '>'）：{ name, id } */
function parseCurrentSession(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.startsWith('>')) continue;
    // 第一列（会话名）是固定宽度；会话断开时会话名为空，不能按空白分词，否则会把用户名当成会话名
    const name = line.slice(1, 19).trim();
    const m = line.match(/\s(\d+)\s/);
    return { name, id: m ? Number(m[1]) : null };
  }
  return null;
}

function currentSession() {
  return new Promise((resolve) => {
    execFile(path.join(SYSTEM32, 'qwinsta.exe'), [], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      resolve(err && !stdout ? null : parseCurrentSession(stdout));
    });
  });
}

/** 当前是不是远程桌面会话 */
async function isRdpSession() {
  const s = await currentSession();
  return !!(s && /^rdp-/i.test(s.name));
}

function tsconPlain(id) {
  return new Promise((resolve) => {
    execFile(path.join(SYSTEM32, 'tscon.exe'), [String(id), '/dest:console'], { windowsHide: true, timeout: 10000 }, (err) => resolve(!err));
  });
}

/**
 * 被控时发现没有可抓的屏幕：如果本会话是断开的远程桌面会话（会话名为空），不提权直接切回本机显示器。
 * @returns {Promise<boolean>} 是否执行了切换
 */
async function ensureDesktop() {
  const s = await currentSession();
  if (!s || s.id == null || s.name.toLowerCase() === 'console') return false;
  return tsconPlain(s.id);
}

/**
 * 把本会话切回本机显示器：先不提权直接试，不行再弹 UAC。
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function switchToConsole() {
  const s = await currentSession();
  if (!s || s.id == null) return { ok: false, reason: 'unknown' };
  if (!/^rdp-/i.test(s.name)) return { ok: false, reason: 'not-rdp' };
  if (await tsconPlain(s.id)) return { ok: true };
  const tscon = path.join(SYSTEM32, 'tscon.exe');
  const ps = `Start-Process -FilePath '${tscon.replace(/'/g, "''")}' -ArgumentList '${s.id} /dest:console' -Verb RunAs -WindowStyle Hidden`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 120000 }, (err) => {
      // 用户在 UAC 里点了「否」时 Start-Process 报错
      resolve(err ? { ok: false, reason: 'cancelled' } : { ok: true });
    });
  });
}

module.exports = { parseCurrentSession, currentSession, isRdpSession, ensureDesktop, switchToConsole };
