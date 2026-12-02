// 由 build/icon.svg（App 图标，带 Apple 网格边距）和 build/tray.svg（单色托盘符号）生成打包用的 PNG：
//   build/icon.png            1024，mac 用（electron-builder 由它生成 icns）
//   build/icon-win.png        1024，Windows 用：底板铺满画布，任务栏里不显小（electron-builder 由它生成 ico）
//   build/trayTemplate.png    16 / @2x 32，mac 菜单栏模板图标（黑色 + 透明）
//   build/tray.png            16 / @2x 32，Windows 托盘（彩色，铺满）
// 用法：node scripts/build-icons.mjs
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build');
const icon = fs.readFileSync(path.join(BUILD, 'icon.svg'), 'utf8');
const tray = fs.readFileSync(path.join(BUILD, 'tray.svg'), 'utf8');
// Windows 版：把 824 的底板放大铺满 1024（x/y 100 → 0）
const iconWin = icon.replace(/<svg([^>]*)>/, '<svg$1><g transform="scale(1.2427) translate(-100 -100)">').replace(/<\/svg>\s*$/, '</g></svg>');

const b64 = (s) => 'data:image/svg+xml;base64,' + Buffer.from(s).toString('base64');
const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
async function render(svg, size, out) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent"><img id="i" src="${b64(svg)}" width="${size}" height="${size}" style="display:block"></body></html>`);
  await page.waitForFunction(() => document.getElementById('i').complete);
  await page.screenshot({ path: path.join(BUILD, out), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  console.log('生成', out, size);
}
await render(icon, 1024, 'icon.png');
await render(iconWin, 1024, 'icon-win.png');
const black = tray.replace(/currentColor/g, '#000');
await render(black, 16, 'trayTemplate.png');
await render(black, 32, 'trayTemplate@2x.png');
await render(iconWin, 16, 'tray.png');
await render(iconWin, 32, 'tray@2x.png');
await browser.close();
