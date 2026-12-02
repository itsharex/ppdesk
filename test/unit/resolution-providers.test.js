'use strict';
// Windows PowerShell 脚本的输出约定（本机没有 PowerShell，只能检查脚本文本和 Node 端解析）
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/main/resolution-providers');

test('WIN_SCRIPT 纯 ASCII（PowerShell 5.1 按 ANSI 读无 BOM 的脚本）', () => {
  assert.ok(/^[\x00-\x7f]*$/.test(P.WIN_SCRIPT));
});

test('报错里的中文按 \\uXXXX 转义输出、Node 端还原（中文 Windows 的 stdout 是 GBK，直接输出会乱码）', () => {
  // 取脚本里实际用的字符类，按 .NET Regex.Replace + '\u{0:x4}' -f 的效果在 JS 里模拟一遍
  const m = /\[regex\]::Replace\(\$msg, '([^']+)'/.exec(P.WIN_SCRIPT);
  assert.ok(m, '脚本里应有转义非 ASCII 的 Replace');
  const re = new RegExp(m[1], 'g');
  const psEscape = (s) => s.replace(re, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const msg = '无法添加类型。出现编译错误。 c:\\Users\\张三\\AppData\\Local\\Temp\\ubad.cs(12) : 应输入 ; 😀';
  const out = 'ERR|' + psEscape(msg);
  assert.ok(/^[\x20-\x7e]*$/.test(out), '输出应只含可打印 ASCII：' + out);
  assert.equal(P.unescapePs(out.slice(4)), msg);
  // 没转义过的普通英文原样不变
  assert.equal(P.unescapePs('Exception calling "List"'), 'Exception calling "List"');
});
