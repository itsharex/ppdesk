'use strict';
// KeyboardEvent.code → nut-js Key 枚举名映射（纯数据，不依赖 nut-js，便于单元测试）。
// 每个 code 对应一个候选名数组，input.js 运行时取第一个在 Key 枚举中存在的名字。

const MAP = Object.create(null);

function def(code, names) {
  MAP[code] = Array.isArray(names) ? names : [names];
}

// 字母
for (let c = 65; c <= 90; c++) {
  const ch = String.fromCharCode(c);
  def('Key' + ch, ch);
}
// 主键盘数字
for (let i = 0; i <= 9; i++) def('Digit' + i, 'Num' + i);
// 小键盘数字
for (let i = 0; i <= 9; i++) def('Numpad' + i, 'NumPad' + i);
// 功能键
for (let i = 1; i <= 24; i++) def('F' + i, 'F' + i);

// 方向
def('ArrowUp', 'Up');
def('ArrowDown', 'Down');
def('ArrowLeft', 'Left');
def('ArrowRight', 'Right');

// 修饰键
def('ShiftLeft', 'LeftShift');
def('ShiftRight', 'RightShift');
def('ControlLeft', 'LeftControl');
def('ControlRight', 'RightControl');
def('AltLeft', 'LeftAlt');
def('AltRight', 'RightAlt');
def('MetaLeft', ['LeftSuper', 'LeftMeta', 'LeftCmd', 'LeftWin']);
def('MetaRight', ['RightSuper', 'RightMeta', 'RightCmd', 'RightWin']);
// 旧浏览器的 code 名
def('OSLeft', ['LeftSuper', 'LeftMeta', 'LeftCmd', 'LeftWin']);
def('OSRight', ['RightSuper', 'RightMeta', 'RightCmd', 'RightWin']);
def('CapsLock', 'CapsLock');
def('Fn', 'Fn');

// 编辑 / 导航
def('Enter', ['Return', 'Enter']);
def('Tab', 'Tab');
def('Space', 'Space');
def('Backspace', 'Backspace');
def('Delete', 'Delete');
def('Escape', 'Escape');
def('Home', 'Home');
def('End', 'End');
def('PageUp', 'PageUp');
def('PageDown', 'PageDown');
def('Insert', 'Insert');
def('ContextMenu', 'Menu');
def('PrintScreen', 'Print');
def('ScrollLock', 'ScrollLock');
def('Pause', 'Pause');
def('NumLock', 'NumLock');

// 标点
def('Backquote', 'Grave');
def('Minus', 'Minus');
def('Equal', 'Equal');
def('BracketLeft', 'LeftBracket');
def('BracketRight', 'RightBracket');
def('Backslash', 'Backslash');
def('IntlBackslash', 'Backslash');
def('Semicolon', 'Semicolon');
def('Quote', 'Quote');
def('Comma', 'Comma');
def('Period', 'Period');
def('Slash', 'Slash');

// 小键盘运算
def('NumpadAdd', 'Add');
def('NumpadSubtract', 'Subtract');
def('NumpadMultiply', 'Multiply');
def('NumpadDivide', 'Divide');
def('NumpadDecimal', 'Decimal');
def('NumpadComma', 'Decimal');
def('NumpadEnter', ['Enter', 'Return']);
def('NumpadEqual', 'NumPadEqual');
def('NumpadClear', 'Clear');

// 多媒体
def('AudioVolumeMute', 'AudioMute');
def('AudioVolumeDown', 'AudioVolDown');
def('AudioVolumeUp', 'AudioVolUp');
def('MediaPlayPause', 'AudioPlay');
def('MediaStop', 'AudioStop');
def('MediaTrackPrevious', 'AudioPrev');
def('MediaTrackNext', 'AudioNext');

Object.freeze(MAP);

function normPlatform(p) {
  if (p === 'mac' || p === 'darwin') return 'mac';
  if (p === 'win' || p === 'win32') return 'win';
  if (p === 'linux') return 'linux';
  return null;
}

/**
 * 跨平台修饰键转换：
 *  - 控制端 mac → 被控端 win/linux：Meta(⌘) → Control
 *  - 控制端 win/linux → 被控端 mac：Control → Meta(⌘)
 * @param {string} code KeyboardEvent.code
 * @param {string} fromPlatform 控制端平台
 * @param {string} hostPlatform 被控端平台
 * @returns {string} 转换后的 code
 */
function translateModifier(code, fromPlatform, hostPlatform) {
  const from = normPlatform(fromPlatform);
  const host = normPlatform(hostPlatform);
  if (!from || !host || from === host) return code;
  if (from === 'mac' && host !== 'mac') {
    if (code === 'MetaLeft' || code === 'OSLeft') return 'ControlLeft';
    if (code === 'MetaRight' || code === 'OSRight') return 'ControlRight';
  }
  if (from !== 'mac' && host === 'mac') {
    if (code === 'ControlLeft') return 'MetaLeft';
    if (code === 'ControlRight') return 'MetaRight';
  }
  return code;
}

/** code → 候选 Key 名数组（未知 code 返回 null） */
function candidates(code) {
  if (typeof code !== 'string') return null;
  return MAP[code] || null;
}

/**
 * 在给定 Key 枚举对象中解析 code。
 * @returns {{name:string, value:any}|null}
 */
function resolve(code, KeyEnum) {
  const list = candidates(code);
  if (!list) return null;
  for (const name of list) {
    if (KeyEnum && Object.prototype.hasOwnProperty.call(KeyEnum, name) && KeyEnum[name] !== undefined) {
      return { name, value: KeyEnum[name] };
    }
  }
  if (!KeyEnum) return { name: list[0], value: list[0] };
  return null;
}

function isModifierCode(code) {
  return /^(Shift|Control|Alt|Meta|OS)(Left|Right)$/.test(code) || code === 'CapsLock' || code === 'Fn';
}

module.exports = {
  KEY_MAP: MAP,
  candidates,
  resolve,
  translateModifier,
  isModifierCode,
  normPlatform,
};
