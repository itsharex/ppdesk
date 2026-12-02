// 手动排障用：本机启动一个控制端实例，连接线上服务器上的真实设备，等画面并截图。
// 用法：node test/e2e/connect-remote.mjs <设备ID> <验证码> [服务器，默认 wss://desk.prompt2app.dev]
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [id, code, server = 'wss://desk.prompt2app.dev'] = process.argv.slice(2);
if (!id || !code) { console.log('用法：node test/e2e/connect-remote.mjs <设备ID> <验证码> [服务器]'); process.exit(2); }
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-ctl-'));
const env = { ...process.env, PPDESK_SERVER: server, PPDESK_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({ args: [ROOT], cwd: ROOT, env, timeout: 60000 });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
app.on('window', (p) => p.on('console', (m) => log(`[page ${m.type()}]`, m.text())));
try {
  const main = await app.firstWindow();
  await main.waitForLoadState('domcontentloaded');
  await main.waitForFunction(() => /\d{3} \d{3} \d{3}/.test(document.body.innerText), null, { timeout: 20000 });
  await main.click('#partner-id');
  await main.keyboard.type(id, { delay: 10 });
  const vp = app.waitForEvent('window', { timeout: 15000 });
  await main.click('#btn-connect');
  const viewer = await vp;
  await viewer.waitForSelector('#code-input', { state: 'visible', timeout: 20000 });
  log('出现验证码框');
  await viewer.fill('#code-input', code);
  await viewer.click('#code-submit');
  log('已提交验证码');
  const tSubmit = Date.now();
  const deadline = Date.now() + 60000;
  let got = null;
  while (Date.now() < deadline) {
    got = await viewer.evaluate(() => {
      const v = document.getElementById('video');
      const ended = document.querySelector('.ended, #ended, [data-state="ended"]');
      return { w: v ? v.videoWidth : 0, h: v ? v.videoHeight : 0, title: document.title, text: (document.body.innerText || '').slice(0, 300) };
    });
    if (got.w > 0) { log(`出画面，距提交验证码 ${((Date.now() - tSubmit) / 1000).toFixed(1)}s`); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  log('结果', JSON.stringify(got));
  if (got && got.w > 0) await new Promise((r) => setTimeout(r, 3000));
  const shot = path.join(ROOT, 'test', 'screenshots', 'remote-connect.png');
  await viewer.screenshot({ path: shot });
  log('截图', shot, '统计：', await viewer.evaluate(() => (document.getElementById('tb-stats') || {}).innerText || ''));
} finally {
  await app.close().catch(() => {});
}
