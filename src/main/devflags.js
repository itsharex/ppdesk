'use strict';
// 测试 / 调试用环境变量开关。正式安装包（app.isPackaged）里一律忽略，
// 防止本机其它程序通过环境变量静默绕过「需要本机确认」、替换屏幕或输入等。
const { app } = require('electron');

const DEV = !app.isPackaged;

function flag(name) {
  return DEV && process.env[name] === '1';
}

module.exports = {
  DEV,
  AUTO_ACCEPT: flag('PPDESK_AUTO_ACCEPT'),
  SHOW_HOST: flag('PPDESK_SHOW_HOST'),
  FAKE_SCREEN: flag('PPDESK_FAKE_SCREEN'),
  // 假屏幕的内容：anim（默认，时间戳+移动方块）/ desktop（静止桌面+可拖动窗口，只在有输入时变化，光标不画进画面）/
  // desktop-cursor（同上，但把光标画进画面）。用来在本机复现「只移动鼠标时画面不变」等情况
  FAKE_SCREEN_MODE: DEV && /^(anim|desktop|desktop-cursor)$/.test(process.env.PPDESK_FAKE_SCREEN_MODE || '') ? process.env.PPDESK_FAKE_SCREEN_MODE : 'anim',
  FAKE_INPUT: flag('PPDESK_FAKE_INPUT'),
  // 不弹系统通知（e2e：通知内容仍记在 tray.js 的测试接口里）
  NO_NOTIFY: flag('PPDESK_NO_NOTIFY'),
  // 分辨率用 mock（1：假显示器有一组常见分辨率，可修改；rdp：模拟远程桌面会话；unsupported：模拟不支持）
  FAKE_RESOLUTION: DEV && /^(1|rdp|unsupported)$/.test(process.env.PPDESK_FAKE_RESOLUTION || '') ? process.env.PPDESK_FAKE_RESOLUTION : '',
  DOWNLOAD_DIR: DEV ? process.env.PPDESK_DOWNLOAD_DIR || '' : '',
  // e2e：用假的 safeStorage（可逆混淆，不碰系统钥匙串，免得开发版访问安装版建的钥匙串项时弹授权框）
  FAKE_SAFESTORAGE: flag('PPDESK_FAKE_SAFESTORAGE'),
};

/** 假 safeStorage（只在开发版 + PPDESK_FAKE_SAFESTORAGE=1 时用）：XOR 混淆，配置文件里看不到明文 */
module.exports.fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'fake',
  encryptString: (s) => Buffer.from(Buffer.from('fake:' + s, 'utf8').map((b) => b ^ 0x5a)),
  decryptString: (buf) => {
    const t = Buffer.from(Buffer.from(buf).map((b) => b ^ 0x5a)).toString('utf8');
    if (!t.startsWith('fake:')) throw new Error('fake safeStorage: bad data');
    return t.slice(5);
  },
};
