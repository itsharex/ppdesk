// 用法: node design/logo/_tools/compare.mjs
// 读取 TOP（前 4 稿）与 ALL（全部稿）的 icon.svg / tray.svg，输出 compare.png（前 4 稿多场景对比）和 compare-all.png（全部稿 256 缩略图网格）
import { chromium } from '/Users/scott/Code/gitcode-prompt2app/ppdesk/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOP = [
  { dir: 'cursor-1', score: 92, idea: '光标冲破显示器边框：伸手进远处那台电脑去操作' },
  { dir: 'bold-1', score: 83, idea: '跃迁光标：指针拖着残影从远端一下跳到你的屏幕上' },
  { dir: 'portal-1', score: 80, idea: '交汇之窗：两块屏幕斜向重叠，交汇处亮成一扇门' },
  { dir: 'pp-mark-1', score: 79, idea: '对扣双P：白色 P 与黄色另一半扣成方块，两端握手连上' },
];
const ALL = [
  ['cursor-1', 92], ['bold-1', 83], ['portal-1', 80], ['pp-mark-1', 79], ['link-1', 79],
  ['cursor-2', 77], ['bold-2', 75], ['portal-2', 73], ['pp-mark-2', 69], ['link-2', 68],
];

const read = (d, f) => fs.readFileSync(path.join(ROOT, d, f), 'utf8');
const uri = (s) => 'data:image/svg+xml;base64,' + Buffer.from(s).toString('base64');
const icon = (d) => uri(read(d, 'icon.svg'));
const tray = (d, color) => uri(read(d, 'tray.svg').replace(/currentColor/g, color));
const png = (d, f) => 'data:image/png;base64,' + fs.readFileSync(path.join(ROOT, d, f)).toString('base64');
const img = (src, s, cls = '') => `<img class="${cls}" src="${src}" width="${s}" height="${s}">`;

const css = `
  body{margin:0;font:14px -apple-system,"PingFang SC","Helvetica Neue",sans-serif;color:#1d1d22;background:#fff}
  .px{image-rendering:pixelated}
  table{border-collapse:collapse}
  th{font-size:12px;font-weight:600;color:#666;text-align:center;padding:12px 10px 8px;background:#fafafa;border-bottom:1px solid #e5e5ea}
  td{padding:16px 12px;border-bottom:1px solid #ececf0;vertical-align:middle;text-align:center}
  .label{text-align:left;width:230px}
  .no{display:inline-flex;width:30px;height:30px;border-radius:15px;background:#1d1d22;color:#fff;font-weight:700;align-items:center;justify-content:center;font-size:16px;margin-bottom:8px}
  .name{font-weight:700;font-size:15px;margin-left:8px}
  .score{color:#7a4dff;font-weight:700;font-size:12px;margin-left:6px}
  .idea{font-size:13px;color:#444;line-height:1.5;margin-top:4px}
  .dock{display:inline-flex;align-items:flex-end;gap:14px;padding:12px 16px;border-radius:22px}
  .dock.dark{background:linear-gradient(#3a3d4a,#1f2029);border:1px solid rgba(255,255,255,.14)}
  .dock.light{background:linear-gradient(#ffffff,#e4e5ea);border:1px solid rgba(0,0,0,.1)}
  .cap{font-size:10px;opacity:.55;margin-top:4px}
  .dock.dark .cap{color:#fff}
  .cell{display:flex;flex-direction:column;align-items:center}
  .task{display:inline-flex;align-items:center;gap:10px;height:48px;padding:0 14px;background:#1c1c1c;border-radius:6px}
  .slot{width:40px;height:40px;display:flex;align-items:center;justify-content:center;border-radius:4px;position:relative}
  .slot.on{background:rgba(255,255,255,.08)}
  .slot.on::after{content:"";position:absolute;bottom:1px;width:14px;height:3px;border-radius:2px;background:#5ac8fa}
  .ghost{width:24px;height:24px;border-radius:5px;background:#3a3a3a}
  .tray{display:flex;flex-direction:column;gap:8px}
  .bar{display:flex;align-items:center;gap:12px;height:28px;padding:0 10px;border-radius:5px}
  .bar.mac{background:#ececec;color:#222}
  .bar.win{background:#1c1c1c;color:#fff}
  .bar span{font-size:11px;opacity:.6}
`;

const rows = TOP.map((t, i) => `
  <tr>
    <td class="label"><div><span class="no">${i + 1}</span><span class="name">${t.dir}</span><span class="score">${t.score} 分</span></div><div class="idea">${t.idea}</div></td>
    <td>${img(icon(t.dir), 160)}</td>
    <td><div class="dock dark">
      <div class="cell">${img(icon(t.dir), 64)}<div class="cap">64</div></div>
      <div class="cell">${img(icon(t.dir), 32)}<div class="cap">32</div></div>
      <div class="cell">${img(icon(t.dir), 16)}<div class="cap">16</div></div>
      <div class="cell">${img(png(t.dir, 'icon-16.png'), 64, 'px')}<div class="cap">16×4</div></div>
    </div></td>
    <td><div class="dock light">
      <div class="cell">${img(icon(t.dir), 64)}<div class="cap">64</div></div>
      <div class="cell">${img(icon(t.dir), 32)}<div class="cap">32</div></div>
      <div class="cell">${img(icon(t.dir), 16)}<div class="cap">16</div></div>
    </div></td>
    <td><div class="task"><div class="slot"><div class="ghost"></div></div><div class="slot on">${img(icon(t.dir), 32)}</div><div class="slot"><div class="ghost"></div></div></div></td>
    <td><div class="tray">
      <div class="bar mac"><span>菜单栏</span>${img(tray(t.dir, '#000'), 16)}${img(tray(t.dir, '#000'), 32)}</div>
      <div class="bar win"><span>托盘</span>${img(tray(t.dir, '#fff'), 16)}${img(tray(t.dir, '#fff'), 32)}</div>
    </div></td>
  </tr>`).join('');

const compareHtml = `<html><head><style>${css}</style></head><body>
  <div style="padding:18px 20px 6px;font-size:18px;font-weight:700">PP远程 / PPDesk 图标 · 评审前 4 稿对比 <span style="font-size:12px;font-weight:400;color:#888;margin-left:8px">3 位评审合计分（满分 120），已按评审意见小幅修正</span></div>
  <table>
    <tr><th>编号 / 理念</th><th>大图</th><th>macOS Dock 深色（64 / 32 / 16 / 16 像素放大）</th><th>macOS Dock 浅色（64 / 32 / 16）</th><th>Windows 任务栏 32px</th><th>托盘单色 16 / 32</th></tr>
    ${rows}
  </table></body></html>`;

const allHtml = `<html><head><style>${css}
  .grid{display:grid;grid-template-columns:repeat(5,256px);gap:28px 24px;padding:20px 24px 28px}
  .it{display:flex;flex-direction:column;align-items:center;gap:8px;font-size:14px;font-weight:600}
  .it small{font-weight:400;color:#888;margin-left:6px}
  .rank{color:#7a4dff}
</style></head><body>
  <div style="padding:18px 24px 0;font-size:18px;font-weight:700">PP远程 / PPDesk 图标 · 全部 ${ALL.length} 稿（按评审合计分排序）</div>
  <div class="grid">${ALL.map(([d, s], i) => `<div class="it">${img(icon(d), 256)}<div><span class="rank">#${i + 1}</span> ${d}<small>${s} 分</small></div></div>`).join('')}</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1, viewport: { width: 1400, height: 800 } });
async function shot(html, out, width) {
  await page.setViewportSize({ width, height: 800 });
  await page.setContent(html);
  await page.waitForLoadState('load');
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  const h = await page.evaluate(() => document.body.scrollHeight);
  const w = await page.evaluate(() => document.body.scrollWidth);
  await page.setViewportSize({ width: Math.max(width, w), height: h });
  await page.screenshot({ path: out, fullPage: true });
  console.log('OK', out);
}
await shot(compareHtml, path.join(ROOT, 'compare.png'), 1300);
await shot(allHtml, path.join(ROOT, 'compare-all.png'), 1440);
await browser.close();
