// 经 ssh 操作被控端 Windows 测试机的小工具（延迟测量用）。
// 所有 PowerShell 都用 -EncodedCommand（UTF-16LE base64）传，避免引号和中文转义问题。
import { execFile } from 'node:child_process';
import fs from 'node:fs';

const PRELUDE = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ";
// 被控端用的是安装版（默认）还是 gwin 上的开发版（useDevHost()：%USERPROFILE%\\ppdev\\rt-dev，独立 userData 和设备 ID，
// 与安装版同时运行、互不影响；用来在真机上测改过的被控端代码）
const INSTALLED_DIR = '$env:APPDATA\\PP远程';
// 开发版目录名 = exe 名（默认 ppdev：%USERPROFILE%\\ppdev\\rt-dev\\ppdev.exe）。几个任务要各用一份时设 PPDESK_GWIN_DEV=xxx
// （%USERPROFILE%\\xxx\\rt-dev\\xxx.exe、userData 在 xxx\\ud），进程名、计划任务名也随之不同，互不影响
const DEV_NAME = /^[A-Za-z0-9_-]{1,32}$/.test(process.env.PPDESK_GWIN_DEV || '') ? process.env.PPDESK_GWIN_DEV : 'ppdev';
export const DEV_ROOT = '$env:USERPROFILE\\' + DEV_NAME;
const DEV_DIR = DEV_ROOT + '\\ud';
let APPDATA_DIR = INSTALLED_DIR;
let devHost = false;
export function useDevHost() { devHost = true; APPDATA_DIR = DEV_DIR; }
export function isDevHost() { return devHost; }
export const LAT_DIR = '$env:USERPROFILE\\pplat';
const PROBE_TASK = 'pp-lat-probe';
// 被控端 Windows 交互登录的用户名（计划任务在他的桌面会话里启动程序）；gwin 是 ppadmin，别的机器用 PPDESK_WIN_USER 指定
const WIN_USER = /^[A-Za-z0-9_.-]{1,64}$/.test(process.env.PPDESK_WIN_USER || '') ? process.env.PPDESK_WIN_USER : 'ppadmin';

function run(host, args, input, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const p = execFile('ssh', [host, ...args], { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) { err.message += '\n' + stderr; reject(err); return; }
      resolve(stdout);
    });
    if (input != null) { p.stdin.end(input); }
  });
}

/** 在 host 上执行一段 PowerShell，返回 stdout（UTF-8） */
export function ps(host, script, timeout) {
  const enc = Buffer.from(PRELUDE + script, 'utf16le').toString('base64');
  return run(host, ['powershell -NoProfile -NonInteractive -EncodedCommand ' + enc], null, timeout);
}

/** 上传本地文件到 host（按字节原样写入）；remotePath 可以用 PowerShell 表达式，例如 "$env:USERPROFILE\\pplat\\x.ps1" */
export async function upload(host, localPath, remotePath) {
  const b64 = fs.readFileSync(localPath).toString('base64');
  const script = `$p = "${remotePath}"; New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null; ` +
    '[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String([Console]::In.ReadToEnd())); "ok"';
  const enc = Buffer.from(PRELUDE + script, 'utf16le').toString('base64');
  return run(host, ['powershell -NoProfile -NonInteractive -EncodedCommand ' + enc], b64);
}

/** 读被控端当前的设备 ID 和临时验证码（config.json） */
export async function readCode(host) {
  const out = await ps(host, `Get-Content "${APPDATA_DIR}\\config.json" -Raw -Encoding UTF8`);
  const cfg = JSON.parse(out.replace(/^﻿/, ''));
  return { id: cfg.deviceId, code: cfg.verifyMode === 'fixed' ? cfg.fixedPassword : cfg.tempCode, cfg };
}

/** 被控端日志最后 n 行 */
export function logTail(host, n = 40) {
  return ps(host, `Get-Content "${APPDATA_DIR}\\logs\\ppdesk.log" -Encoding UTF8 -Tail ${n}`);
}

/**
 * 被控端是否有会话正在进行（看日志：最后一个「会话 <id> 控制端」之后有没有「被控会话结束 <id>」）。
 * 返回 { active, id, peer, since }
 */
export async function activeSession(host) {
  const out = await ps(host, `Select-String -Path "${APPDATA_DIR}\\logs\\ppdesk.log" -Encoding UTF8 -Pattern '会话 [0-9a-f-]{36} 控制端|被控会话结束|已注册，设备 ID' -ErrorAction SilentlyContinue | select -Last 30 | % { $_.Line }`);
  const lines = out.split(/\r?\n/).filter(Boolean);
  let cur = null;
  for (const l of lines) {
    let m = l.match(/会话 ([0-9a-f-]{36}) 控制端 (\S+)(?: (.*))?$/);
    if (m) { cur = { id: m[1], peer: m[2] + (m[3] ? ' ' + m[3] : ''), since: l.slice(0, 24) }; continue; }
    m = l.match(/被控会话结束 ([0-9a-f-]{36})/);
    if (m && cur && cur.id === m[1]) cur = null;
    if (/已注册，设备 ID/.test(l)) cur = null; // 程序重启过
  }
  return cur ? { active: true, ...cur } : { active: false };
}

/** 在桌面会话（交互式登录用户）里起探针窗口 */
export async function startProbe(host, localProbe, { minutes = 20, user = WIN_USER } = {}) {
  await upload(host, localProbe, `${LAT_DIR}\\probe.ps1`);
  const script = `
$dir = "${LAT_DIR}"; $log = Join-Path $dir 'probe.log'; Remove-Item $log -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ? { $_.CommandLine -like '*pplat\\probe.ps1*' } | % { Stop-Process -Id $_.ProcessId -Force }
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'probe.ps1') + '" -Minutes ${minutes} -Log "' + $log + '"')
$p = New-ScheduledTaskPrincipal -UserId '${user}' -LogonType Interactive
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes ${minutes + 5}) -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName '${PROBE_TASK}' -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask -TaskName '${PROBE_TASK}'
for ($i = 0; $i -lt 40; $i++) { if ((Test-Path $log) -and (Select-String -Path $log -Pattern '# start' -Quiet)) { 'started'; break }; Start-Sleep -Milliseconds 500 }
`;
  const out = await ps(host, script);
  if (!/started/.test(out)) throw new Error('探针没有启动：' + out);
}

/** 关探针、删计划任务，返回探针日志 */
export async function stopProbe(host) {
  const script = `
$log = Join-Path "${LAT_DIR}" 'probe.log'
Stop-ScheduledTask -TaskName '${PROBE_TASK}' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ? { $_.CommandLine -like '*pplat\\probe.ps1*' } | % { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName '${PROBE_TASK}' -Confirm:$false -ErrorAction SilentlyContinue
if (Test-Path $log) { Get-Content $log }
`;
  return ps(host, script);
}

/** 解析探针日志：[{t0, t1, x, y, side, flip}]（时刻为被控端系统时间 ms） */
export function parseProbeLog(text) {
  return String(text || '').split(/\r?\n/).filter((l) => /^\d/.test(l)).map((l) => {
    const [t0, t1, x, y, side, flip] = l.trim().split(/\s+/).map(Number);
    return { t0, t1, x, y, side, flip: !!flip };
  });
}

/**
 * 重启被控端安装版 PP远程（在桌面会话里）。args 例如 '--remote-debugging-port=9222 --inspect=9229'（测量被控端内部耗时用），
 * 空字符串 = 正常启动（测完恢复）。返回新进程启动后的日志尾。
 */
export async function restartHost(host, args = '', { user = WIN_USER } = {}) {
  const script = `
$exe = Join-Path $env:LOCALAPPDATA 'Programs\\ppdesk\\PP远程.exe'
$log = "${APPDATA_DIR}\\logs\\ppdesk.log"
$before = @(Get-Content $log -Encoding UTF8).Count
Get-Process | ? { $_.Path -eq $exe } | Stop-Process -Force
Start-Sleep -Milliseconds 1500
$a = New-ScheduledTaskAction -Execute $exe ${args ? `-Argument '${args}'` : ''}
$p = New-ScheduledTaskPrincipal -UserId '${user}' -LogonType Interactive
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName 'pp-lat-app' -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask -TaskName 'pp-lat-app'
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  $t = Get-Content $log -Encoding UTF8 | Select-Object -Skip $before
  if (($t -join "\`n") -match '已注册，设备 ID') { break }
}
Get-CimInstance Win32_Process | ? { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=' } | % { 'PID ' + $_.ProcessId + ' ' + $_.CommandLine }
Get-Content $log -Encoding UTF8 -Tail 4
`;
  return ps(host, script, 90000);
}

// ---------------------------------------------------------------- 开发版被控端（测改过的被控端代码）
// 准备（一次）：%USERPROFILE%\ppdev\rt-dev = 安装目录的拷贝（exe 改名 ppdev.exe，删掉 resources\app.asar），
// resources\app\node_modules = 打包版 app.asar 解出的 node_modules（含 app.asar.unpacked 里的 Windows 原生模块）。
// deployDevHost 每次只传 src/ 和 package.json。

/** 经 ssh 反向隧道让被控端从本机 HTTP 下载一个文件（ssh 标准输入传大文件会卡住，scp 不可用） */
export async function fetchToHost(host, localFile, remotePath, port = 18931) {
  const http = await import('node:http');
  const path = await import('node:path');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    fs.createReadStream(localFile).pipe(res);
  });
  await new Promise((r, j) => server.listen(port, '127.0.0.1', r).on('error', j));
  try {
    const script = `$ProgressPreference='SilentlyContinue'; $p = "${remotePath}"; New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null; ` +
      `Invoke-WebRequest "http://127.0.0.1:${port}/${encodeURIComponent(path.basename(localFile))}" -OutFile $p -UseBasicParsing; (Get-Item $p).Length`;
    const enc = Buffer.from(PRELUDE + script, 'utf16le').toString('base64');
    const out = await new Promise((resolve, reject) => {
      execFile('ssh', ['-o', 'ExitOnForwardFailure=yes', '-R', `${port}:127.0.0.1:${port}`, host, 'powershell -NoProfile -NonInteractive -EncodedCommand ' + enc],
        { timeout: 300000, encoding: 'utf8' }, (err, stdout, stderr) => (err ? reject(new Error(err.message + stderr)) : resolve(stdout)));
    });
    if (Number(out.trim()) !== fs.statSync(localFile).size) throw new Error('上传大小不对：' + out);
  } finally {
    server.close();
  }
}

/** 把本机仓库的 src/ 和 package.json 部署到 gwin 的开发版被控端 */
export async function deployDevHost(host, root) {
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const tgz = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ppdev-')), 'src.tgz');
  execFileSync('tar', ['czf', tgz, '-C', root, 'src', 'package.json']);
  await fetchToHost(host, tgz, `${DEV_ROOT}\\src.tgz`);
  return ps(host, `$app = "${DEV_ROOT}\\rt-dev\\resources\\app"; Remove-Item "$app\\src" -Recurse -Force -ErrorAction SilentlyContinue; ` +
    `tar xzf "${DEV_ROOT}\\src.tgz" -C $app; if ($LASTEXITCODE) { throw 'tar 失败' }; 'deployed'`);
}

function devTask() { return DEV_NAME === 'ppdev' ? 'pp-lat-dev' : 'pp-lat-' + DEV_NAME; }

/** 停掉开发版被控端（不碰安装版） */
export function stopDevHost(host) {
  return ps(host, `Get-Process ${DEV_NAME} -ErrorAction SilentlyContinue | Stop-Process -Force; ` +
    `Unregister-ScheduledTask -TaskName '${devTask()}' -Confirm:$false -ErrorAction SilentlyContinue; 'stopped'`);
}

/** 在桌面会话里（重新）启动开发版被控端；args 例如 '--remote-debugging-port=9222 --inspect=9229' */
export async function startDevHost(host, args = '', { user = WIN_USER } = {}) {
  const script = `
$root = "${DEV_ROOT}"; $ud = "${DEV_DIR}"; $log = "$ud\\logs\\ppdesk.log"
Get-Process ${DEV_NAME} -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 1000
$before = 0; if (Test-Path $log) { $before = @(Get-Content $log -Encoding UTF8).Count }
$cmd = "@echo off\`r\`nset PPDESK_USER_DATA=$ud\`r\`nstart \`"\`" \`"$root\\rt-dev\\${DEV_NAME}.exe\`" ${args}\`r\`n"
[IO.File]::WriteAllText("$root\\start-dev.cmd", $cmd, (New-Object Text.UTF8Encoding $false))
$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c \`"$root\\start-dev.cmd\`""
$p = New-ScheduledTaskPrincipal -UserId '${user}' -LogonType Interactive
Register-ScheduledTask -TaskName '${devTask()}' -Action $a -Principal $p -Force | Out-Null
Start-ScheduledTask -TaskName '${devTask()}'
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Path $log) { $t = Get-Content $log -Encoding UTF8 | Select-Object -Skip $before; if (($t -join "\`n") -match '已注册，设备 ID') { break } }
}
Get-Process ${DEV_NAME} -ErrorAction SilentlyContinue | select -First 1 | % { 'PID ' + $_.Id }
Get-Content $log -Encoding UTF8 -Tail 3
`;
  return ps(host, script, 90000);
}
