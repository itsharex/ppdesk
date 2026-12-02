'use strict';
/* global RTCPeerConnection */
// 见 run.js 的说明。在隐藏窗口里跑，结果通过 ipc 'done' 交给主进程。
const { ipcRenderer } = require('electron');
const auth = require('../../../src/main/auth.js');

const log = (s) => ipcRenderer.send('log', String(s));

// ---------------------------------------------------------------- PeerConnection 工具

async function newPc() {
  const cert = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
  const pc = new RTCPeerConnection({ certificates: [cert] });
  pc._cands = [];
  pc._sink = null;
  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    if (pc._sink) pc._sink(e.candidate);
    else pc._cands.push(e.candidate);
  };
  return pc;
}

/** 与 host.js 一致：一路视频 + 数据通道（BUNDLE 两个 m 段） */
function setupOfferer(pc) {
  pc.addTransceiver('video', { direction: 'sendonly' });
  pc.createDataChannel('ctrl', { ordered: true });
}

function pipe(from, to) {
  const add = (c) => to.addIceCandidate(c).catch(() => {});
  from._cands.splice(0).forEach(add);
  from._sink = add;
}

/** 双方描述都设好后跑 ICE + DTLS：返回受害端是否连上、DTLS 认的远端证书指纹 */
async function connect(victim, peer, ms = 8000) {
  pipe(victim, peer);
  pipe(peer, victim);
  const state = await new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    const check = () => {
      const s = victim.connectionState;
      if (s === 'connected' || s === 'failed' || s === 'closed') {
        clearTimeout(t);
        resolve(s);
      }
    };
    victim.addEventListener('connectionstatechange', check);
    check();
  });
  let remoteCert = null;
  try {
    const stats = await victim.getStats();
    stats.forEach((r) => {
      if (r.type === 'transport' && r.remoteCertificateId) {
        const c = stats.get(r.remoteCertificateId);
        if (c) remoteCert = c.fingerprintAlgorithm + ' ' + c.fingerprint;
      }
    });
  } catch (_) {}
  return { state, connected: state === 'connected', remoteCert };
}

function closeAll(...pcs) {
  for (const pc of pcs) {
    try {
      pc.close();
    } catch (_) {}
  }
}

/** 浏览器自己生成的 SDP 里的那条指纹（"sha-256 AA:BB:..."） */
function fpOf(sdp) {
  const m = /\r\na=fingerprint:(\S+ [0-9A-F:]+)\r\n/.exec(sdp);
  if (!m) throw new Error('SDP 里没有指纹');
  return m[1];
}

/** Chromium 解析后实际保存的指纹：remoteDescription.sdp 是按解析结果重新序列化的 */
function parsedFps(pc) {
  const sdp = (pc.remoteDescription && pc.remoteDescription.sdp) || '';
  return Array.from(new Set((sdp.match(/^a=fingerprint:.*$/gm) || []).map((l) => l.slice(14).trim().toUpperCase())));
}

// ---------------------------------------------------------------- 构造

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

// ---------------------------------------------------------------- 两个方向

/**
 * answer 方向（被控端 host 是受害者）：host 发 offer，中间人回自己的 answer 并改写指纹。
 * 主进程 _onHostSignal 用 verifyFingerprintMac(K,'answer',sdp,fmac) 校验：fmac 由真控制端对自己的 answer 计算，
 * 所以伪造 answer 能过校验 ⇔ sdpFingerprints(伪造) === sdpFingerprints(真 answer)。
 */
async function runAnswer(evilName, placeName, doConnect) {
  const host = await newPc();
  const mitm = await newPc();
  const viewer = await newPc();
  try {
    setupOfferer(host);
    await host.setLocalDescription(await host.createOffer());
    const offer = host.localDescription;
    await viewer.setRemoteDescription(offer);
    const legitSdp = (await viewer.createAnswer()).sdp;
    await mitm.setRemoteDescription(offer);
    await mitm.setLocalDescription(await mitm.createAnswer());
    const evilFp = fpOf(mitm.localDescription.sdp);
    const sdp = forge(mitm.localDescription.sdp, fpOf(legitSdp), evilName, placeName);
    return await evaluate('answer', evilName, placeName, sdp, legitSdp, evilFp, fpOf(legitSdp), async () => {
      await host.setRemoteDescription({ type: 'answer', sdp });
      return host;
    }, doConnect ? () => connect(host, mitm) : null);
  } finally {
    closeAll(host, mitm, viewer);
  }
}

/**
 * offer 方向（控制端 viewer 是受害者）：中间人冒充被控端发自己的 offer 并改写指纹，
 * 主进程 _onControllerSignal 用 verifyFingerprintMac(K,'offer',sdp,fmac) 校验（fmac 来自真被控端的 offer）。
 */
async function runOffer(evilName, placeName, doConnect) {
  const host = await newPc();
  const mitm = await newPc();
  const viewer = await newPc();
  try {
    setupOfferer(host);
    const legitSdp = (await host.createOffer()).sdp;
    setupOfferer(mitm);
    await mitm.setLocalDescription(await mitm.createOffer());
    const evilFp = fpOf(mitm.localDescription.sdp);
    const sdp = forge(mitm.localDescription.sdp, fpOf(legitSdp), evilName, placeName);
    return await evaluate('offer', evilName, placeName, sdp, legitSdp, evilFp, fpOf(legitSdp), async () => {
      await viewer.setRemoteDescription({ type: 'offer', sdp });
      await viewer.setLocalDescription(await viewer.createAnswer());
      await mitm.setRemoteDescription(viewer.localDescription);
      return viewer;
    }, doConnect ? () => connect(viewer, mitm) : null);
  } finally {
    closeAll(host, mitm, viewer);
  }
}

async function evaluate(dir, evilName, placeName, sdp, legitSdp, evilFp, legitFp, apply, doConnect) {
  const jsSet = auth.sdpFingerprints(sdp);
  const row = {
    dir,
    name: `${evilName} + ${placeName}`,
    evil: evilName,
    place: placeName,
    jsSet: jsSet.split(',').filter(Boolean).map((s) => (s.toUpperCase() === legitFp.toUpperCase() ? 'L' : s.toUpperCase() === evilFp.toUpperCase() ? 'E' : s)),
    macOk: !!jsSet && jsSet === auth.sdpFingerprints(legitSdp),
    accepted: false,
    error: null,
    parsed: [],
    dtls: null,
    exploitable: false,
  };
  let victim;
  try {
    victim = await apply();
    row.accepted = true;
    row.parsed = parsedFps(victim).map((s) => (s === legitFp.toUpperCase() ? 'L' : s === evilFp.toUpperCase() ? 'E' : s));
  } catch (e) {
    row.error = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 160);
  }
  if (row.accepted && doConnect && (row.macOk || row.parsed.includes('E'))) {
    const r = await doConnect();
    const rc = r.remoteCert && r.remoteCert.toUpperCase();
    row.dtls = { state: r.state, remoteCert: rc === evilFp.toUpperCase() ? 'E' : rc === legitFp.toUpperCase() ? 'L' : rc };
    row.exploitable = row.macOk && r.connected;
  }
  return row;
}

// ---------------------------------------------------------------- 主流程

(async () => {
  const rows = [];
  const sanity = {};
  // 基线：中间人不改指纹（应能连上，说明连通测试本身有效）；只放合法指纹（DTLS 必须失败）
  const base = await runAnswer('标准', '不放合法', true);
  const legitOnly = await runAnswer('无（只放合法）', '合法在前', true);
  sanity.evilConnects = !!(base.dtls && base.dtls.state === 'connected');
  sanity.legitConnects = !!(legitOnly.dtls && legitOnly.dtls.state === 'connected');
  log(`基线 answer：标准中间人 → ${JSON.stringify(base.dtls)}；只放合法指纹 → ${JSON.stringify(legitOnly.dtls)}`);

  for (const dir of ['answer', 'offer']) {
    for (const ev of Object.keys(EVIL)) {
      for (const pl of Object.keys(PLACE)) {
        if (ev === '无（只放合法）' && pl === '不放合法') continue;
        const row = dir === 'answer' ? await runAnswer(ev, pl, true) : await runOffer(ev, pl, true);
        rows.push(row);
        if (rows.length % 20 === 0 && typeof gc === 'function') {
          gc(); // eslint-disable-line no-undef
          await new Promise((r) => setTimeout(r, 50));
        }
        const flag = row.exploitable ? '!!! 可利用' : row.macOk && row.accepted ? '注意' : '';
        log(
          `[${dir}] ${row.name.padEnd(34)} JS=${JSON.stringify(row.jsSet)} mac=${row.macOk ? '过' : '×'} ` +
            `Chromium=${row.accepted ? '接受 ' + JSON.stringify(row.parsed) : '拒绝'}` +
            (row.dtls ? ` DTLS=${row.dtls.state}/${row.dtls.remoteCert}` : '') +
            (row.error ? ` (${row.error.slice(0, 70)})` : '') +
            (flag ? '  ' + flag : '')
        );
      }
    }
  }
  ipcRenderer.send('done', { rows, sanity });
})().catch((e) => {
  log('脚本异常 ' + (e && e.stack));
  ipcRenderer.send('done', { rows: [], sanity: {} });
});
