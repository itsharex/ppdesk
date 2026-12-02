'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const keymap = require('../../src/main/keymap');
const { Key } = require('@nut-tree-fork/shared');

const REQUIRED = [];
for (let c = 65; c <= 90; c++) REQUIRED.push('Key' + String.fromCharCode(c));
for (let i = 0; i <= 9; i++) REQUIRED.push('Digit' + i, 'Numpad' + i);
for (let i = 1; i <= 12; i++) REQUIRED.push('F' + i);
REQUIRED.push(
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'Enter', 'Tab', 'Space', 'Backspace', 'Delete', 'Escape', 'Home', 'End', 'PageUp', 'PageDown', 'Insert',
  'Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash',
  'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter', 'CapsLock'
);

test('SPEC 要求的 KeyboardEvent.code 全部有映射', () => {
  for (const code of REQUIRED) assert.ok(keymap.candidates(code), `缺少 ${code}`);
});

test('每个映射都能在 nut-js 4.x 的 Key 枚举里解析', () => {
  for (const code of Object.keys(keymap.KEY_MAP)) {
    const r = keymap.resolve(code, Key);
    assert.ok(r, `${code} 无法解析为 nut-js Key`);
    assert.equal(r.value, Key[r.name]);
  }
});

test('典型键名', () => {
  assert.equal(keymap.resolve('KeyA', Key).name, 'A');
  assert.equal(keymap.resolve('Digit1', Key).name, 'Num1');
  assert.equal(keymap.resolve('MetaLeft', Key).name, 'LeftSuper');
  assert.equal(keymap.resolve('Enter', Key).name, 'Return');
  assert.equal(keymap.resolve('NoSuchKey', Key), null);
  assert.equal(keymap.resolve(123, Key), null);
  // 无枚举时返回首选名（FAKE_INPUT 日志用）
  assert.deepEqual(keymap.resolve('ControlLeft', null), { name: 'LeftControl', value: 'LeftControl' });
});

test('跨平台修饰键：mac → win 时 Meta 变 Control', () => {
  assert.equal(keymap.translateModifier('MetaLeft', 'mac', 'win'), 'ControlLeft');
  assert.equal(keymap.translateModifier('MetaRight', 'mac', 'win'), 'ControlRight');
  assert.equal(keymap.translateModifier('ControlLeft', 'mac', 'win'), 'ControlLeft');
});

test('跨平台修饰键：win → mac 时 Control 变 Meta', () => {
  assert.equal(keymap.translateModifier('ControlLeft', 'win', 'mac'), 'MetaLeft');
  assert.equal(keymap.translateModifier('ControlRight', 'win', 'darwin'), 'MetaRight');
  assert.equal(keymap.translateModifier('MetaLeft', 'win', 'mac'), 'MetaLeft');
});

test('同平台或未知平台不转换', () => {
  assert.equal(keymap.translateModifier('MetaLeft', 'mac', 'mac'), 'MetaLeft');
  assert.equal(keymap.translateModifier('ControlLeft', 'win', 'win'), 'ControlLeft');
  assert.equal(keymap.translateModifier('MetaLeft', '', 'win'), 'MetaLeft');
  assert.equal(keymap.translateModifier('KeyC', 'mac', 'win'), 'KeyC');
});

test('isModifierCode', () => {
  assert.ok(keymap.isModifierCode('ShiftLeft'));
  assert.ok(keymap.isModifierCode('MetaRight'));
  assert.ok(!keymap.isModifierCode('KeyA'));
});
