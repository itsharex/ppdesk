'use strict';
// 打包后检查 mac 应用签名是否完整（ad-hoc 签名也要求 bundle 资源已封存），
// 否则 Apple Silicon 上下载的应用会提示「已损坏，无法打开」。
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.platform !== 'darwin') {
  console.log('[verify-mac-sign] 非 macOS，跳过');
  process.exit(0);
}
const dist = path.join(__dirname, '..', 'dist');
const apps = [];
for (const d of fs.existsSync(dist) ? fs.readdirSync(dist) : []) {
  if (!/^mac/.test(d)) continue;
  const dir = path.join(dist, d);
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.app')) apps.push(path.join(dir, f));
}
if (!apps.length) {
  console.error('[verify-mac-sign] 没找到 dist/mac*/*.app');
  process.exit(1);
}
let failed = false;
for (const app of apps) {
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'pipe' });
    const info = execFileSync('codesign', ['-dv', app], { stdio: 'pipe', encoding: 'utf8' }).toString();
    console.log(`[verify-mac-sign] 通过 ${path.relative(dist, app)}`);
    void info;
  } catch (e) {
    failed = true;
    console.error(`[verify-mac-sign] 签名校验失败 ${app}\n${(e.stderr || e.message).toString()}`);
  }
}
process.exit(failed ? 1 : 0);
