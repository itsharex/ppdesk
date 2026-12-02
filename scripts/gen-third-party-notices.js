'use strict';
// 生成 THIRD_PARTY_NOTICES.txt：安装包里实际带上的第三方组件（生产依赖 + Electron 运行时）及其许可原文。
// 打包前自动运行（package.json 的 dist:* 脚本），输出到 build/THIRD_PARTY_NOTICES.txt，再由 electron-builder
// 的 extraResources 放进安装包（mac：PP远程.app/Contents/Resources/；Windows：安装目录\resources\）。
//
// 依赖清单取自 package-lock.json 里非 dev 的包，只收本机 node_modules 里确实装了的
// （按平台的可选依赖，例如只在 mac 装的 node-mac-permissions，在 Windows 上没装也不会被打进包）。
// 许可文本取包里的 LICENSE / LICENCE / COPYING / NOTICE 文件；包里没带许可文件的，
// 写明 package.json 声明的许可和作者，并在文末附该许可的标准原文。
//
// 用法：node scripts/gen-third-party-notices.js [输出路径]
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.resolve(root, process.argv[2] || 'build/THIRD_PARTY_NOTICES.txt');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-_.].*)?$/i;
const SEP = '='.repeat(78);

// 包根目录的许可文件，加上子目录里随包带的许可文件（例如 jimp 自带字体的「Apache License.txt」、
// 打包后代码的 *.LICENSE.txt）；不进嵌套的 node_modules（那些是别的包，单独列）
const SUB_LICENSE_FILE = /(licen[cs]e|copying|notice)[^/]*(\.txt|\.md)?$/i;
function licenseFiles(dir) {
  const found = [];
  const walk = (rel, depth) => {
    const abs = path.join(dir, rel);
    for (const f of fs.readdirSync(abs).sort()) {
      const r = rel ? rel + '/' + f : f;
      const st = fs.statSync(path.join(abs, f));
      if (st.isDirectory()) {
        if (depth < 4 && f !== 'node_modules' && !f.startsWith('.')) walk(r, depth + 1);
      } else if (st.isFile() && (rel ? SUB_LICENSE_FILE.test(f) && /(\.txt|\.md|^[^.]+)$/i.test(f) : LICENSE_FILE.test(f))) {
        found.push(r);
      }
    }
  };
  walk('', 0);
  // 根目录的排在前面
  return found.sort((a, b) => (a.includes('/') - b.includes('/')) || (a < b ? -1 : a > b ? 1 : 0));
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
}

function licenseOf(j) {
  if (typeof j.license === 'string') return j.license;
  if (j.license && j.license.type) return j.license.type;
  if (Array.isArray(j.licenses)) return j.licenses.map((l) => (typeof l === 'string' ? l : l.type)).join(' OR ');
  return '';
}

function personOf(a) {
  if (!a) return '';
  if (typeof a === 'string') return a;
  return [a.name, a.email ? '<' + a.email + '>' : ''].filter(Boolean).join(' ');
}

function repoOf(j) {
  const r = j.repository;
  const u = (r && (typeof r === 'string' ? r : r.url)) || j.homepage || '';
  return String(u).replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '');
}

// 标准许可原文（只在包里没带许可文件时用到）
const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const packages = [];
const missingLicense = [];
const seen = new Set();
for (const [rel, meta] of Object.entries(lock.packages || {})) {
  if (!rel || meta.dev || meta.link) continue;
  const dir = path.join(root, rel);
  const pj = path.join(dir, 'package.json');
  if (!fs.existsSync(pj)) continue; // 别的平台才装的可选依赖
  const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
  const key = j.name + '@' + j.version;
  if (seen.has(key)) continue;
  seen.add(key);
  const files = licenseFiles(dir);
  const license = licenseOf(j) || meta.license || '';
  if (!license && !files.length) missingLicense.push(key);
  packages.push({ name: j.name, version: j.version, license, author: personOf(j.author), repo: repoOf(j), dir, files });
}
packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.version < b.version ? -1 : 1));

if (missingLicense.length) {
  console.error('[third-party-notices] 以下依赖既没声明许可也没带许可文件，请人工确认后再发版：\n  ' + missingLicense.join('\n  '));
  process.exit(1);
}

// 没带许可文件的包要附的标准原文：Apache-2.0 取依赖树里任意一份完整原文
const needStd = new Set();
for (const p of packages) if (!p.files.length) needStd.add(p.license);
let apacheText = '';
if (needStd.has('Apache-2.0')) {
  for (const p of packages) {
    for (const f of p.files) {
      const t = readText(path.join(p.dir, f));
      if (/Apache License\s+Version 2\.0, January 2004/.test(t) && /END OF TERMS AND CONDITIONS/.test(t)) { apacheText = t; break; }
    }
    if (apacheText) break;
  }
}
for (const id of needStd) {
  if (id === 'MIT') continue;
  if (id === 'Apache-2.0' && apacheText) continue;
  console.error('[third-party-notices] 有依赖未带许可文件、许可为 ' + id + '，脚本里没有它的标准原文，请补上');
  process.exit(1);
}

const lines = [];
lines.push('PP远程（PPDesk）第三方组件许可声明 / Third-Party Notices');
lines.push('');
lines.push(`PP远程 ${pkg.version} 以 ${pkg.license} 许可发布，源代码：${pkg.homepage}`);
lines.push('本程序的许可原文见同目录下的 LICENSE 文件。');
lines.push('');
lines.push('本程序包含以下第三方组件，各自按其许可发布，许可原文附后。');
lines.push('This application bundles the following third-party components, each distributed under its own license.');
lines.push('');

// Electron 运行时（含 Chromium、Node.js）
const electronDir = path.join(root, 'node_modules', 'electron');
const electronVer = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
const electronLicense = path.join(electronDir, 'dist', 'LICENSE');
const list = [{ name: 'electron', version: electronVer, license: 'MIT' }].concat(packages);
for (const p of list) lines.push(`  - ${p.name} ${p.version}  (${p.license || '见许可文件'})`);
lines.push('');

lines.push(SEP);
lines.push(`electron ${electronVer}  (MIT)`);
lines.push('https://github.com/electron/electron');
lines.push('Electron 内含 Chromium、Node.js 等组件，它们的许可原文见安装包内的 LICENSES.chromium.html。');
lines.push('Chromium and other components bundled with Electron are listed in LICENSES.chromium.html.');
lines.push(SEP);
lines.push('');
lines.push(fs.existsSync(electronLicense) ? readText(electronLicense) : 'Copyright (c) Electron contributors\nCopyright (c) 2013-2020 GitHub Inc.\n\n' + MIT_TEXT);
lines.push('');

for (const p of packages) {
  lines.push(SEP);
  lines.push(`${p.name} ${p.version}  (${p.license || '见许可文件'})`);
  if (p.repo) lines.push(p.repo);
  lines.push(SEP);
  lines.push('');
  if (p.files.length) {
    for (const f of p.files) {
      if (p.files.length > 1) lines.push(`--- ${f} ---`);
      lines.push(readText(path.join(p.dir, f)));
      lines.push('');
    }
  } else if (p.license === 'MIT') {
    lines.push('（该组件未附许可文件，按其声明的 MIT 许可：）');
    lines.push('');
    lines.push('Copyright (c) ' + (p.author || p.name + ' contributors'));
    lines.push('');
    lines.push(MIT_TEXT);
    lines.push('');
  } else {
    lines.push(`（该组件未附许可文件，按其声明的 ${p.license} 许可，原文见文末附录。` + (p.author ? `作者：${p.author}` : '') + '）');
    lines.push('');
  }
}

if (apacheText) {
  lines.push(SEP);
  lines.push('附录：Apache License 2.0 原文 / Appendix: Apache License, Version 2.0');
  lines.push(SEP);
  lines.push('');
  lines.push(apacheText);
  lines.push('');
}

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, lines.join('\n'));
console.log(`[third-party-notices] 已生成 ${path.relative(root, out)}：${packages.length + 1} 个组件`);
