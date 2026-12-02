'use strict';
// 指针显示方式与形状映射（rtc-common）
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../../src/renderer/common/rtc-common');

test('默认只显示对方画面里的指针：隐藏本机指针', () => {
  assert.equal(R.CURSOR_MODE_DEFAULT, 'remote');
  assert.equal(R.hideLocalPointer('remote', true), true);
  assert.equal(R.hideLocalPointer('remote', undefined), true, '旧版被控端不发 cur-caps：真实抓屏都带指针，按带指针处理');
  assert.equal(R.hideLocalPointer(null, true), true, '没选过时用默认');
});

test('选「显示本机指针」或对方画面里没有指针时显示本机指针', () => {
  assert.equal(R.hideLocalPointer('local', true), false);
  assert.equal(R.hideLocalPointer('remote', false), false, '画面里没有指针时隐藏本机指针就什么都看不到了');
});

test('isCursorMode 只认 remote / local', () => {
  assert.ok(R.isCursorMode('remote') && R.isCursorMode('local'));
  for (const v of ['', 'both', null, undefined, 1]) assert.equal(R.isCursorMode(v), false);
});

test('指针形状 → CSS cursor', () => {
  const cases = {
    arrow: 'default', text: 'text', hand: 'pointer', wait: 'wait', progress: 'progress', crosshair: 'crosshair',
    move: 'move', 'ew-resize': 'ew-resize', 'ns-resize': 'ns-resize', 'nwse-resize': 'nwse-resize',
    'nesw-resize': 'nesw-resize', 'not-allowed': 'not-allowed', help: 'help', none: 'none',
  };
  for (const [k, v] of Object.entries(cases)) assert.equal(R.cursorCss(k), v, k);
  for (const v of ['other', '', null, undefined, 'url(x)', '__proto__', 'toString']) {
    assert.equal(R.cursorCss(v), 'default', String(v));
    assert.equal(R.isCursorShape(v), false, String(v));
  }
});

test('被控端指针形状：非 Windows 不支持，get() 返回 null、不起子进程', { skip: process.platform === 'win32' }, () => {
  const cs = require('../../src/main/cursor-shape');
  assert.equal(cs.supported(), false);
  assert.equal(cs.get(), null);
  cs.stop();
});
