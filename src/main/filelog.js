'use strict';
// 把主进程（以及转发过来的被控端/控制端页面）日志写到 <userData>/logs/ppdesk.log，便于排查真机问题。
// 超过 5MB 时把旧文件改名为 ppdesk.old.log 再重新开始。
const fs = require('fs');
const path = require('path');
const util = require('util');

const MAX = 5 * 1024 * 1024;
let file = null;

function write(level, args) {
  if (!file) return;
  try {
    const line = `${new Date().toISOString()} ${level} ${util.format(...args)}\n`;
    try {
      if (fs.statSync(file).size > MAX) fs.renameSync(file, file.replace(/\.log$/, '.old.log'));
    } catch (_) { /* 文件还不存在 */ }
    fs.appendFileSync(file, line);
  } catch (_) { /* 写日志失败不影响程序 */ }
}

function init(userDataDir) {
  try {
    const dir = path.join(userDataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'ppdesk.log');
  } catch (_) {
    file = null;
    return null;
  }
  for (const [name, level] of [['log', 'INFO'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
    const orig = console[name].bind(console);
    console[name] = (...args) => {
      orig(...args);
      write(level, args);
    };
  }
  process.on('uncaughtException', (e) => write('FATAL', ['uncaughtException', e && e.stack ? e.stack : e]));
  return file;
}

/** 把某个窗口的页面 console 输出也记进日志（tag 例如 host / viewer） */
function attachWebContents(wc, tag) {
  wc.on('console-message', (...a) => {
    // Electron 新版：(event) 带 event.message / event.level；旧版：(event, level, message, line, sourceId)
    const e = a[0] || {};
    const message = typeof e.message === 'string' ? e.message : a[2];
    const level = typeof e.level === 'string' ? e.level : a[1];
    write('PAGE', [`[${tag}]`, level, message]);
  });
}

module.exports = { init, attachWebContents, logFile: () => file };
