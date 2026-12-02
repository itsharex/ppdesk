// 用法: node design/logo/_tools/render.mjs <设计目录> [<设计目录> ...]
// 读取 <目录>/icon.svg 与 <目录>/tray.svg（托盘符号用 currentColor 或黑色），输出：
//   icon-1024.png icon-256.png icon-64.png icon-32.png icon-16.png
//   tray-black-32.png tray-black-16.png（白底黑色） tray-white-32.png tray-white-16.png（深底白色）
//   preview.png（浅色/深色背景并排各尺寸 + 小尺寸像素放大）
import { chromium } from '/Users/scott/Code/gitcode-prompt2app/ppdesk/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import path from 'node:path';

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('用法: node render.mjs <设计目录>...'); process.exit(1); }

const b64 = (s) => 'data:image/svg+xml;base64,' + Buffer.from(s).toString('base64');
const pngUrl = (f) => 'data:image/png;base64,' + fs.readFileSync(f).toString('base64');

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

async function renderSvg(svg, size, out, bg = 'transparent', color = '#000') {
  // 托盘 SVG 里的 currentColor 用 color 替换，保证 <img> 渲染时颜色正确
  const s = svg.replace(/currentColor/g, color);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:${bg}"><img id="i" src="${b64(s)}" width="${size}" height="${size}" style="display:block"></body></html>`);
  await page.waitForFunction(() => document.getElementById('i').complete);
  await page.screenshot({ path: out, omitBackground: bg === 'transparent', clip: { x: 0, y: 0, width: size, height: size } });
}

for (const d of dirs) {
  const dir = path.resolve(d);
  const icon = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
  const tray = fs.readFileSync(path.join(dir, 'tray.svg'), 'utf8');
  for (const s of [1024, 256, 64, 32, 16]) await renderSvg(icon, s, path.join(dir, `icon-${s}.png`));
  for (const s of [32, 16]) {
    await renderSvg(tray, s, path.join(dir, `tray-black-${s}.png`), '#ffffff', '#000');
    await renderSvg(tray, s, path.join(dir, `tray-white-${s}.png`), '#1e1e22', '#fff');
  }
  const P = (n) => pngUrl(path.join(dir, n));
  const name = path.basename(dir);
  const row = (bg, fg, trayKind) => `
    <div class="row" style="background:${bg};color:${fg}">
      <figure><img src="${P('icon-256.png')}" width="256" height="256"><figcaption>256</figcaption></figure>
      <figure><img src="${P('icon-64.png')}" width="64" height="64"><figcaption>64</figcaption></figure>
      <figure><img src="${P('icon-32.png')}" width="32" height="32"><figcaption>32</figcaption></figure>
      <figure><img src="${P('icon-16.png')}" width="16" height="16"><figcaption>16</figcaption></figure>
      <figure><img class="px" src="${P('icon-32.png')}" width="128" height="128"><figcaption>32 放大x4</figcaption></figure>
      <figure><img class="px" src="${P('icon-16.png')}" width="128" height="128"><figcaption>16 放大x8</figcaption></figure>
      <div class="sep"></div>
      <figure><img src="${P(`tray-${trayKind}-32.png`)}" width="32" height="32"><figcaption>托盘32</figcaption></figure>
      <figure><img src="${P(`tray-${trayKind}-16.png`)}" width="16" height="16"><figcaption>托盘16</figcaption></figure>
      <figure><img class="px" src="${P(`tray-${trayKind}-16.png`)}" width="128" height="128"><figcaption>托盘16 x8</figcaption></figure>
    </div>`;
  const html = `<html><head><style>
    body{margin:0;font:13px -apple-system,"PingFang SC",sans-serif;width:1280px}
    h1{font-size:15px;margin:0;padding:10px 20px;background:#fff;color:#333}
    .row{display:flex;align-items:flex-end;gap:28px;padding:24px 20px}
    figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:6px}
    figcaption{opacity:.6;font-size:12px}
    .px{image-rendering:pixelated}
    .sep{width:1px;align-self:stretch;background:currentColor;opacity:.2}
  </style></head><body><h1>${name}</h1>${row('#f2f2f5', '#222', 'black')}${row('#1e1e22', '#eee', 'white')}</body></html>`;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.setContent(html);
  await page.waitForLoadState('load');
  const h = await page.evaluate(() => document.body.scrollHeight);
  await page.setViewportSize({ width: 1280, height: h });
  await page.screenshot({ path: path.join(dir, 'preview.png') });
  console.log('OK', dir);
}
await browser.close();
