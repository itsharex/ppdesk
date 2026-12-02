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
  AUTO_ACCEPT: flag('EASYDESK_AUTO_ACCEPT'),
  SHOW_HOST: flag('EASYDESK_SHOW_HOST'),
  FAKE_SCREEN: flag('EASYDESK_FAKE_SCREEN'),
  FAKE_INPUT: flag('EASYDESK_FAKE_INPUT'),
  DOWNLOAD_DIR: DEV ? process.env.EASYDESK_DOWNLOAD_DIR || '' : '',
};
