'use strict';
// 各平台读写屏幕分辨率（接口见 resolution.js 的 createResolutionManager 注释）。
// 不引入需要编译的原生模块：
//   Windows：PowerShell + Add-Type 调 user32 EnumDisplaySettingsEx / ChangeDisplaySettingsEx。
//            dwflags 用 0（只改当前、不写注册表），注销 / 重启后自动回到原分辨率；不用 CDS_FULLSCREEN，
//            因为它在调用进程退出时会还原，而 PowerShell 改完就退出了。
//   macOS：osascript -l JavaScript（JXA）用 ObjC.bindFunction 调 CoreGraphics，
//          CGCompleteDisplayConfiguration(kCGConfigureForSession)：只在本次登录有效。
//   开发 / 测试：PPDESK_FAKE_RESOLUTION 时用 mock（只在开发构建生效）。
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const R = require('./resolution');

const RUN_TIMEOUT = 10000;

// ---------------------------------------------------------------- Windows

// 纯 ASCII（PowerShell 5.1 按 ANSI 读无 BOM 的脚本）；C# 部分用单引号 here-string，避免 $ 被 PowerShell 展开。
// C# 5 语法（Windows PowerShell 5.1 的 Add-Type 用 .NET Framework 自带编译器）。
const WIN_SCRIPT = `param([string]$Action = 'list', [string]$Device = '', [int]$Width = 0, [int]$Height = 0, [int]$Hz = 0, [int]$Bpp = 0)
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class PPDeskDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
    public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DISPLAY_DEVICE {
    public int cb;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
    public int StateFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool EnumDisplaySettingsEx(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode, uint dwFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int ChangeDisplaySettingsEx(string lpszDeviceName, ref DEVMODE lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "ChangeDisplaySettingsExW", ExactSpelling = true)]
  static extern int ChangeDisplaySettingsExNull(string lpszDeviceName, IntPtr lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

  const int ENUM_CURRENT_SETTINGS = -1;
  const int DM_BITSPERPEL = 0x40000, DM_PELSWIDTH = 0x80000, DM_PELSHEIGHT = 0x100000, DM_DISPLAYFREQUENCY = 0x400000;
  const uint CDS_TEST = 2;

  static DEVMODE NewMode() {
    DEVMODE m = new DEVMODE();
    m.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
    return m;
  }

  public static string List() {
    StringBuilder sb = new StringBuilder();
    for (uint i = 0; i < 64; i++) {
      DISPLAY_DEVICE d = new DISPLAY_DEVICE();
      d.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
      if (!EnumDisplayDevices(null, i, ref d, 0)) break;
      if ((d.StateFlags & 1) == 0) continue;
      DEVMODE c = NewMode();
      if (!EnumDisplaySettingsEx(d.DeviceName, ENUM_CURRENT_SETTINGS, ref c, 0)) continue;
      sb.Append("DEV|" + d.DeviceName + "|" + ((d.StateFlags & 4) != 0 ? "1" : "0") + "|" + c.dmPositionX + "|" + c.dmPositionY + "|" +
        c.dmPelsWidth + "|" + c.dmPelsHeight + "|" + c.dmDisplayFrequency + "|" + c.dmBitsPerPel + "|" + c.dmDisplayOrientation + "\\n");
      Dictionary<string, bool> seen = new Dictionary<string, bool>();
      for (int n = 0; n < 10000; n++) {
        DEVMODE m = NewMode();
        if (!EnumDisplaySettingsEx(d.DeviceName, n, ref m, 0)) break;
        string key = m.dmPelsWidth + "|" + m.dmPelsHeight + "|" + m.dmDisplayFrequency + "|" + m.dmBitsPerPel;
        if (!seen.ContainsKey(key)) { seen[key] = true; sb.Append("MODE|" + d.DeviceName + "|" + key + "\\n"); }
      }
    }
    return sb.ToString();
  }

  public static int Set(string dev, int w, int h, int hz, int bpp) {
    DEVMODE m = NewMode();
    if (!EnumDisplaySettingsEx(dev, ENUM_CURRENT_SETTINGS, ref m, 0)) return -100;
    m.dmPelsWidth = w; m.dmPelsHeight = h; m.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
    if (hz > 0) { m.dmDisplayFrequency = hz; m.dmFields |= DM_DISPLAYFREQUENCY; }
    if (bpp > 0) { m.dmBitsPerPel = bpp; m.dmFields |= DM_BITSPERPEL; }
    int r = ChangeDisplaySettingsEx(dev, ref m, IntPtr.Zero, CDS_TEST, IntPtr.Zero);
    if (r != 0) return r;
    return ChangeDisplaySettingsEx(dev, ref m, IntPtr.Zero, 0, IntPtr.Zero);
  }

  // Back to the mode saved in the registry (we never write it, so it is the original mode)
  public static int Reset(string dev) {
    return ChangeDisplaySettingsExNull(dev, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
  }
}
'@
try {
  if (-not ('PPDeskDisplay' -as [type])) { Add-Type -TypeDefinition $src -Language CSharp }
  if ($Action -eq 'list') {
    [Console]::Out.Write([PPDeskDisplay]::List())
  } elseif ($Action -eq 'set') {
    'RESULT|' + [PPDeskDisplay]::Set($Device, $Width, $Height, $Hz, $Bpp)
  } elseif ($Action -eq 'restore') {
    $r = [PPDeskDisplay]::Set($Device, $Width, $Height, $Hz, $Bpp)
    if ($r -ne 0) { $r = [PPDeskDisplay]::Reset($Device) }
    'RESULT|' + $r
  } else {
    'ERR|unknown action'
  }
} catch {
  # Non-ASCII (localized .NET / compiler messages) and backslash are escaped as \\uXXXX: redirected stdout uses the
  # OEM code page (GBK on Chinese Windows), which Node would read as garbled UTF-8. Node turns them back (unescapePs).
  $msg = $_.Exception.Message -replace '[\\r\\n|]', ' '
  'ERR|' + [regex]::Replace($msg, '[^\\x20-\\x5B\\x5D-\\x7E]', { param($c) '\\u{0:x4}' -f [int][char]$c.Value })
}
`;

const WIN_DEVICE_RE = /^\\\\\.\\DISPLAY\d{1,3}$/i;

/** 还原 WIN_SCRIPT 报错里转义成 \\uXXXX 的非 ASCII 字符（中文）和反斜杠 */
function unescapePs(text) {
  return String(text || '').replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function execText(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeout || RUN_TIMEOUT, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) {
        reject(new Error(err.killed ? '超时' : (String(stderr || '').trim() || err.message).slice(0, 300)));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function winProvider(opts) {
  const { screen } = require('electron');
  const scriptPath = path.join(opts.dir, 'ppdesk-resolution.ps1');
  const isRdp = opts.isRdp || (() => require('./rdp').isRdpSession());
  let cache = null; // { at, devices } 最近一次 list，resolveDevice + query 连着调用时只跑一次 PowerShell

  function ensureScript() {
    let old = null;
    try { old = fs.readFileSync(scriptPath, 'utf8'); } catch (_) { /* 首次 */ }
    if (old !== WIN_SCRIPT) fs.writeFileSync(scriptPath, WIN_SCRIPT, 'ascii');
  }

  async function ps(args) {
    ensureScript();
    const ps1 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const exe = fs.existsSync(ps1) ? ps1 : 'powershell.exe';
    const out = await execText(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath].concat(args));
    const parsed = R.parseWinOutput(out);
    if (parsed.error) throw new Error(unescapePs(parsed.error));
    return parsed;
  }

  async function devices(fresh) {
    if (!fresh && cache && Date.now() - cache.at < 3000) return cache.devices;
    const r = await ps(['-Action', 'list']);
    cache = { at: Date.now(), devices: r.devices };
    return r.devices;
  }

  return {
    platform: 'win',
    async support() {
      try {
        if (await isRdp()) return { ok: false, reason: 'rdp' };
      } catch (_) { /* 判断不了就当不是 */ }
      return { ok: true };
    },
    async resolveDevice(displayId) {
      const d = screen.getAllDisplays().find((x) => String(x.id) === String(displayId));
      if (!d) return null;
      const phys = typeof screen.dipToScreenRect === 'function' ? screen.dipToScreenRect(null, d.bounds) : d.bounds;
      const primary = screen.getPrimaryDisplay().id === d.id;
      const hit = R.matchDevice({ x: phys.x, y: phys.y, w: phys.width, h: phys.height, primary }, await devices(true));
      return hit ? hit.name : null;
    },
    async query(device) {
      const d = (await devices(false)).find((x) => x.name === device);
      if (!d) return null;
      return { current: d.current, modes: d.modes };
    },
    async apply(device, mode, o) {
      if (!WIN_DEVICE_RE.test(device)) return { ok: false, gone: true, msg: '设备名无效' };
      // 通常紧跟在 resolveDevice / query 之后，用 3 秒内的列表缓存，少跑一次 PowerShell
      const list = await devices(false);
      if (!list.some((x) => x.name === device)) return { ok: false, gone: true, msg: '找不到该显示器' };
      cache = null;
      const r = await ps(['-Action', o && o.restore ? 'restore' : 'set', '-Device', device,
        '-Width', String(mode.w | 0), '-Height', String(mode.h | 0), '-Hz', String(mode.hz | 0), '-Bpp', String(mode.bpp | 0)]);
      if (r.result === 0) return { ok: true, code: 0 };
      return { ok: false, code: r.result, msg: R.winResultText(r.result) };
    },
  };
}

// ---------------------------------------------------------------- macOS

// JXA：run(argv) → JSON。argv: list <displayId> | set <displayId> <w> <h> <pw> <hz> <dry 1/0>
// kCGDisplayShowDuplicateLowResolutionModes 的实际键名是 "kCGDisplayResolution"（带上才列出 HiDPI 模式）。
const MAC_SCRIPT = `ObjC.import('CoreGraphics');
ObjC.import('Foundation');
ObjC.bindFunction('CGDisplayCopyAllDisplayModes', ['id', ['unsigned int', 'id']]);
ObjC.bindFunction('CGDisplayCopyDisplayMode', ['id', ['unsigned int']]);
ObjC.bindFunction('CGDisplayModeGetWidth', ['unsigned long', ['id']]);
ObjC.bindFunction('CGDisplayModeGetHeight', ['unsigned long', ['id']]);
ObjC.bindFunction('CGDisplayModeGetPixelWidth', ['unsigned long', ['id']]);
ObjC.bindFunction('CGDisplayModeGetPixelHeight', ['unsigned long', ['id']]);
ObjC.bindFunction('CGDisplayModeGetRefreshRate', ['double', ['id']]);
ObjC.bindFunction('CGDisplayModeGetIOFlags', ['unsigned int', ['id']]);
ObjC.bindFunction('CGDisplayModeIsUsableForDesktopGUI', ['bool', ['id']]);
ObjC.bindFunction('CGGetActiveDisplayList', ['int', ['unsigned int', 'void *', 'void *']]);
ObjC.bindFunction('CGBeginDisplayConfiguration', ['int', ['void **']]);
ObjC.bindFunction('CGConfigureDisplayWithDisplayMode', ['int', ['void *', 'unsigned int', 'id', 'void *']]);
ObjC.bindFunction('CGCompleteDisplayConfiguration', ['int', ['void *', 'unsigned int']]);
ObjC.bindFunction('CGCancelDisplayConfiguration', ['int', ['void *']]);
function desc(m) {
  var f = $.CGDisplayModeGetIOFlags(m);
  return { w: Number($.CGDisplayModeGetWidth(m)), h: Number($.CGDisplayModeGetHeight(m)), pw: Number($.CGDisplayModeGetPixelWidth(m)), ph: Number($.CGDisplayModeGetPixelHeight(m)),
    hz: Math.round($.CGDisplayModeGetRefreshRate(m) * 100) / 100, native: (f & 4) !== 0, gui: !!$.CGDisplayModeIsUsableForDesktopGUI(m) };
}
function active(id) {
  var ids = Ref('unsigned int', 32); var cnt = Ref('unsigned int');
  if ($.CGGetActiveDisplayList(32, ids, cnt) !== 0) return false;
  for (var i = 0; i < Number(cnt[0]); i++) if (Number(ids[i]) === id) return true;
  return false;
}
function modes(id) {
  var opts = $.NSMutableDictionary.alloc.init;
  opts.setObjectForKey($.NSNumber.numberWithBool(true), 'kCGDisplayResolution');
  var a = $.CGDisplayCopyAllDisplayModes(id, opts);
  var out = [];
  for (var i = 0; i < a.count; i++) out.push({ m: a.objectAtIndex(i), d: desc(a.objectAtIndex(i)) });
  return out;
}
function run(argv) {
  var id = parseInt(argv[1], 10);
  if (!(id > 0) || !active(id)) return JSON.stringify({ ok: false, gone: true, msg: 'display not found' });
  if (argv[0] === 'list') {
    var cur = desc($.CGDisplayCopyDisplayMode(id));
    return JSON.stringify({ ok: true, current: cur, modes: modes(id).map(function (x) { return x.d; }).filter(function (d) { return d.gui; }) });
  }
  if (argv[0] === 'set') {
    var w = +argv[2], h = +argv[3], pw = +argv[4], hz = +argv[5], dry = argv[6] === '1';
    var list = modes(id), hit = null;
    for (var i = 0; i < list.length; i++) {
      var d = list[i].d;
      if (d.w === w && d.h === h && (!pw || d.pw === pw) && (!(hz > 0) || Math.abs(d.hz - hz) < 0.5)) { hit = list[i].m; break; }
    }
    if (!hit) return JSON.stringify({ ok: false, code: -2, msg: 'mode not found' });
    var cfg = Ref('void *');
    var r = $.CGBeginDisplayConfiguration(cfg);
    if (r !== 0) return JSON.stringify({ ok: false, code: r, msg: 'begin' });
    r = $.CGConfigureDisplayWithDisplayMode(cfg[0], id, hit, null);
    if (r !== 0) { $.CGCancelDisplayConfiguration(cfg[0]); return JSON.stringify({ ok: false, code: r, msg: 'configure' }); }
    r = dry ? $.CGCancelDisplayConfiguration(cfg[0]) : $.CGCompleteDisplayConfiguration(cfg[0], 1);
    return JSON.stringify({ ok: r === 0, code: r, dry: dry });
  }
  return JSON.stringify({ ok: false, msg: 'unknown action' });
}
`;

async function osa(args) {
  const out = await execText('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SCRIPT].concat(args));
  const line = out.trim().split('\n').pop();
  return JSON.parse(line);
}

function macProvider() {
  return {
    platform: 'mac',
    support: async () => ({ ok: true }),
    async resolveDevice(displayId) {
      // Electron 在 mac 上的显示器 id 就是 CGDirectDisplayID
      return /^\d{1,10}$/.test(String(displayId)) ? String(displayId) : null;
    },
    async query(device) {
      const r = await osa(['list', device]);
      if (!r.ok) return null;
      return { current: r.current, modes: r.modes };
    },
    async apply(device, mode, o) {
      const r = await osa(['set', device, String(mode.w | 0), String(mode.h | 0), String(mode.pw | 0), String(mode.hz || 0), o && o.dryRun ? '1' : '0']);
      return { ok: !!r.ok, gone: !!r.gone, code: r.code, msg: r.msg || '' };
    },
  };
}

// ---------------------------------------------------------------- 开发 / 测试用 mock

// PPDESK_FAKE_RESOLUTION=1：假显示器 fake-1 有一组常见分辨率，改分辨率会真的改变假屏幕尺寸（测试抓屏自动适配）；
// 「系统」当前分辨率存在 <userData>/fake-resolution.json（模拟程序崩溃后系统分辨率仍是改过的）；
// 每次调用追加一行 JSON 到 <userData>/resolution-log.jsonl，e2e 据此检查修改和恢复。
// =rdp：模拟远程桌面会话；=unsupported：模拟不支持。
const MOCK_MODES = [
  [1920, 1080, 60, true], [1920, 1080, 30], [1680, 1050, 60], [1600, 900, 60], [1440, 900, 60], [1366, 768, 60],
  [1280, 1024, 60], [1280, 800, 60], [1280, 720, 60], [1280, 720, 59], [1024, 768, 60], [800, 600, 60],
].map(([w, h, hz, native]) => ({ w, h, hz, bpp: 32, native: !!native }));

function mockProvider(opts) {
  const kind = opts.kind;
  const stateFile = path.join(opts.dir, 'fake-resolution.json');
  const logFile = path.join(opts.dir, 'resolution-log.jsonl');
  const displays = require('./displays');
  let cur = { w: 1280, h: 720 };
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (s.w > 0 && s.h > 0) cur = { w: s.w, h: s.h };
  } catch (_) { /* 默认 1280×720 */ }
  displays.setFakeSize(cur.w, cur.h);
  const note = (o) => {
    try { fs.appendFileSync(logFile, JSON.stringify(Object.assign({ ts: Date.now() }, o)) + '\n'); } catch (_) { /* ignore */ }
  };
  return {
    platform: 'mock',
    async support() {
      if (kind === 'rdp') return { ok: false, reason: 'rdp' };
      if (kind === 'unsupported') return { ok: false, reason: 'unsupported' };
      return { ok: true };
    },
    resolveDevice: async (displayId) => (String(displayId) === 'fake-1' ? 'fake-1' : null),
    async query(device) {
      if (device !== 'fake-1') return null;
      return { current: { w: cur.w, h: cur.h, hz: 60, bpp: 32 }, modes: MOCK_MODES };
    },
    async apply(device, mode, o) {
      const op = o && o.restore ? 'restore' : 'set';
      note({ op, device, w: mode.w, h: mode.h, from: { w: cur.w, h: cur.h } });
      await new Promise((r) => setTimeout(r, 150)); // 模拟系统切换分辨率的耗时
      cur = { w: mode.w, h: mode.h };
      fs.writeFileSync(stateFile, JSON.stringify(cur));
      displays.setFakeSize(cur.w, cur.h);
      return { ok: true, code: 0 };
    },
  };
}

function unsupportedProvider(reason) {
  return {
    platform: 'none',
    support: async () => ({ ok: false, reason: reason || 'unsupported' }),
    resolveDevice: async () => null,
    query: async () => null,
    apply: async () => ({ ok: false, gone: true, msg: '不支持' }),
  };
}

/** 按平台 / 开发开关选 provider */
function createProvider({ dir, fakeResolution, fakeScreen }) {
  if (fakeResolution) return mockProvider({ dir, kind: fakeResolution });
  if (fakeScreen) return unsupportedProvider('unsupported'); // 假屏幕不对应真实显示器
  if (process.platform === 'win32') return winProvider({ dir });
  if (process.platform === 'darwin') return macProvider();
  return unsupportedProvider('unsupported');
}

module.exports = { createProvider, winProvider, macProvider, mockProvider, WIN_SCRIPT, MAC_SCRIPT, osa, unescapePs };
