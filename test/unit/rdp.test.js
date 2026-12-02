'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseCurrentSession } = require('../../src/main/rdp');

test('解析 qwinsta：远程桌面会话', () => {
  const out = ' SESSIONNAME       USERNAME                 ID  STATE   TYPE        DEVICE\r\n services                                    0  Disc\r\n console                                     1  Conn\r\n>rdp-tcp#0         administrator             2  Active\r\n rdp-tcp                                 65536  Listen\r\n';
  assert.deepStrictEqual(parseCurrentSession(out), { name: 'rdp-tcp#0', id: 2 });
});

test('解析 qwinsta：本机控制台（中文系统）', () => {
  const out = ' 会话名            用户名                   ID  状态    类型        设备\r\n>console           administrator             2  运行中\r\n';
  assert.deepStrictEqual(parseCurrentSession(out), { name: 'console', id: 2 });
});

test('解析 qwinsta：没有当前会话标记', () => {
  assert.strictEqual(parseCurrentSession(' services  0  Disc\r\n'), null);
});

test('解析 qwinsta：断开的会话（会话名为空，中文系统）', () => {
  const out = ' 会话名            用户名                   ID  状态    类型        设备 \r\n services                                    0  断开\r\n>                  Administrator             2  断开\r\n console                                    56  已连接\r\n';
  assert.deepStrictEqual(parseCurrentSession(out), { name: '', id: 2 });
});
