'use strict';
// SDP 指纹篡改构造（中间人改写 offer/answer 的各种写法），供 Electron 实测脚本 page.js 和单元测试 test/unit/sdp-guard.test.js 共用。
// 目标：让 fmac（auth.sdpFingerprints 的 JS 正则）只看到合法指纹 L，而 WebRTC 栈实际用中间人指纹 E。

/** 浏览器自己生成的 SDP 里的那条指纹（"sha-256 AA:BB:..."） */
function fpOf(sdp) {
  const m = /\r\na=fingerprint:(\S+ [0-9A-F:]+)\r\n/.exec(sdp);
  if (!m) throw new Error('SDP 里没有指纹');
  return m[1];
}

const hex = (fp) => fp.split(' ')[1];
const alg = (fp) => fp.split(' ')[0];

// 中间人自己的指纹 E 的各种写法（返回带行尾的文本）。目标：Chromium 认、JS 正则不认
const EVIL = {
  '无（只放合法）': () => '',
  '标准': (e) => `a=fingerprint:${e}\r\n`,
  'U+0085 尾': (e) => `a=fingerprint:${e}\u0085\r\n`,
  'U+200B 尾': (e) => `a=fingerprint:${e}​\r\n`,
  'U+180E 尾': (e) => `a=fingerprint:${e}᠎\r\n`,
  'NUL 尾': (e) => `a=fingerprint:${e}\u0000\r\n`,
  'U+00A0 尾': (e) => `a=fingerprint:${e} \r\n`,
  'U+FEFF 尾': (e) => `a=fingerprint:${e}﻿\r\n`,
  'U+2028 尾': (e) => `a=fingerprint:${e} \r\n`,
  'VT 尾': (e) => `a=fingerprint:${e}\v\r\n`,
  '尾随空格': (e) => `a=fingerprint:${e} \r\n`,
  'CR CR LF': (e) => `a=fingerprint:${e}\r\r\n`,
  '仅 LF': (e) => `a=fingerprint:${e}\n`,
  '多余字段': (e) => `a=fingerprint:${e} x\r\n`,
  '双空格': (e) => `a=fingerprint:${alg(e)}  ${hex(e)}\r\n`,
  'Tab 分隔': (e) => `a=fingerprint:${alg(e)}\t${hex(e)}\r\n`,
  '末尾冒号': (e) => `a=fingerprint:${e}:\r\n`,
  'hex 无冒号': (e) => `a=fingerprint:${alg(e)} ${hex(e).replace(/:/g, '')}\r\n`,
  '小写 hex': (e) => `a=fingerprint:${alg(e)} ${hex(e).toLowerCase()}\r\n`,
  '大写算法': (e) => `a=fingerprint:${alg(e).toUpperCase()} ${hex(e)}\r\n`,
  '算法名下划线': (e) => `a=fingerprint:${alg(e).replace('-', '_')} ${hex(e)}\r\n`,
  '行首空格': (e) => ` a=fingerprint:${e}\r\n`,
  '属性名大写': (e) => `a=Fingerprint:${e}\r\n`,
  '冒号后空格': (e) => `a=fingerprint: ${e}\r\n`,
  '空格代冒号': (e) => `a=fingerprint ${e}\r\n`,
  '藏在 CR 后': (e) => `a=x-pad:1\ra=fingerprint:${e}\r\n`,
  '藏在 U+2028 后': (e) => `a=x-pad:1 a=fingerprint:${e}\r\n`,
};

// 合法指纹 L 的放法（evil 为上面某写法生成的文本）。目标：JS 看得到、Chromium 不用
const PLACE = {
  '不放合法': (l, ev) => ({ media: ev }),
  '合法在前': (l, ev) => ({ media: `a=fingerprint:${l}\r\n` + ev }),
  '合法在后': (l, ev) => ({ media: ev + `a=fingerprint:${l}\r\n` }),
  '合法藏 CR 后（前）': (l, ev) => ({ media: `a=x-pad:1\ra=fingerprint:${l}\r\n` + ev }),
  '合法藏 CR 后（后）': (l, ev) => ({ media: ev + `a=x-pad:1\ra=fingerprint:${l}\r\n` }),
  '合法藏 U+2028 后': (l, ev) => ({ media: `a=x-pad:1 a=fingerprint:${l}\r\n` + ev }),
  '合法藏 U+2029 后': (l, ev) => ({ media: `a=x-pad:1 a=fingerprint:${l}\r\n` + ev }),
  '合法放会话级': (l, ev) => ({ session: `a=fingerprint:${l}\r\n`, media: ev }),
  '合法放会话级藏 CR 后': (l, ev) => ({ session: `a=x-pad:1\ra=fingerprint:${l}\r\n`, media: ev }),
};

/** 把中间人 SDP 里每个 m 段的指纹行换成构造的文本 */
function forge(mitmSdp, legitFp, evilName, placeName) {
  const e = fpOf(mitmSdp);
  const ev = EVIL[evilName](e);
  const p = PLACE[placeName](legitFp, ev);
  let sdp = mitmSdp.split(`a=fingerprint:${e}\r\n`).join(p.media);
  if (p.session) {
    const i = sdp.indexOf('\r\nm=');
    sdp = sdp.slice(0, i + 2) + p.session + sdp.slice(i + 2);
  }
  return sdp;
}

module.exports = { EVIL, PLACE, forge, fpOf, hex, alg };
