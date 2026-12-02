'use strict';
// 被控端当前的系统指针形状（箭头 / 文本 I 形 / 手形 / 调整大小 / 等待……），发给控制端，
// 控制端选「显示本机指针」时用 CSS cursor 显示同样的形状。
//
// Windows：常驻一个 PowerShell 子进程（C# 小循环，每 30ms 调一次 GetCursorInfo，和 LoadCursor 取到的系统指针句柄比对），
// 形状变化时往 stdout 写一行。不用原生模块、不加依赖；没人问（会话结束）5 秒后自动退出。
// 其他平台：暂不支持，get() 返回 null（控制端按箭头显示）。
const { spawn } = require('child_process');

const IDLE_STOP_MS = 5000;
const MAX_FAILS = 3;

// IDC_* → 形状名（与 rtc-common CURSOR_CSS 的键一致）
const WIN_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class PPCursor {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT pt; }
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO ci);
  [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr h, IntPtr id);
  static readonly int[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 };
  static readonly string[] Names = { "arrow", "text", "wait", "crosshair", "arrow", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "hand", "progress", "help" };
  public static void Run(int parentPid, int intervalMs) {
    IntPtr[] handles = new IntPtr[Ids.Length];
    string last = null;
    int tick = 0;
    Process parent = null;
    try { parent = Process.GetProcessById(parentPid); } catch { }
    while (true) {
      if (tick % 100 == 0) {
        // 每 3 秒左右重新取一次系统指针句柄（用户换了指针方案时句柄会变），顺便看父进程还在不在
        for (int i = 0; i < Ids.Length; i++) handles[i] = LoadCursor(IntPtr.Zero, new IntPtr(Ids[i]));
        if (parent != null) { parent.Refresh(); if (parent.HasExited) return; }
      }
      tick++;
      CURSORINFO ci = new CURSORINFO();
      ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
      string name = "arrow";
      if (GetCursorInfo(ref ci)) {
        if ((ci.flags & 1) == 0) name = "none";
        else {
          name = "other";
          for (int i = 0; i < Ids.Length; i++) if (handles[i] == ci.hCursor) { name = Names[i]; break; }
        }
      }
      if (name != last) { last = name; Console.Out.WriteLine(name); Console.Out.Flush(); }
      Thread.Sleep(intervalMs);
    }
  }
}
"@
[PPCursor]::Run(__PARENT__, 30)
`;

let proc = null;
let shape = null;
let lastUse = 0;
let idleTimer = null;
let fails = 0;
let startedAt = 0;

function supported() {
  return process.platform === 'win32';
}

function start() {
  if (proc || !supported() || fails >= MAX_FAILS) return;
  const script = WIN_SCRIPT.replace('__PARENT__', String(process.pid));
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  try {
    proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    fails++;
    console.warn('[cursor-shape] 启动失败：', e.message);
    proc = null;
    return;
  }
  startedAt = Date.now();
  const p = proc;
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (/^[a-z-]{2,16}$/.test(line)) shape = line === 'other' ? 'arrow' : line;
    }
  });
  let err = '';
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
  p.on('error', (e) => { console.warn('[cursor-shape] 子进程出错：', e.message); });
  p.on('exit', (code) => {
    if (proc === p) { proc = null; shape = null; }
    // 自己很快就退出（Add-Type 失败、PowerShell 被禁用等）才算失败，连续失败几次后不再尝试；被 stop() 结束的不算
    if (!p.ppStopped && Date.now() - startedAt < 10000) {
      fails++;
      console.warn('[cursor-shape] 子进程退出', code, err.slice(0, 300));
    }
  });
  if (!idleTimer) {
    idleTimer = setInterval(() => {
      if (Date.now() - lastUse > IDLE_STOP_MS) stop();
    }, 1000);
    if (idleTimer.unref) idleTimer.unref();
  }
}

function stop() {
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
  const p = proc;
  proc = null;
  shape = null;
  if (p) {
    p.ppStopped = true;
    try { p.kill(); } catch (_) { /* ignore */ }
  }
}

/** 当前指针形状（'arrow' / 'text' / 'hand' / …）；不支持或还没取到时为 null。调用即保持子进程运行 */
function get() {
  lastUse = Date.now();
  start();
  return shape;
}

module.exports = { get, stop, supported };
