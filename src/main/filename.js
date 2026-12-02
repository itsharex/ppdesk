'use strict';
// 接收文件的文件名清理（纯函数，便于单元测试）：去掉路径、控制字符和 Windows 保留名。
const path = require('path');

function sanitizeFileName(name) {
  let n = String(name || '').split(/[\\/]/).pop() || '';
  // eslint-disable-next-line no-control-regex
  n = n.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (!n) n = '未命名文件';
  if (Buffer.byteLength(n) > 200) {
    const ext = path.extname(n).slice(0, 20);
    n = n.slice(0, 80) + ext;
  }
  return n;
}

module.exports = { sanitizeFileName };
