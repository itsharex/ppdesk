'use strict';
/* global RTCPeerConnection */
// 见 run.js 的说明。在隐藏窗口里跑，结果通过 ipc 'done' 交给主进程。
const { ipcRenderer } = require('electron');
const auth = require('../../../src/main/auth.js');
const R = require('../../../src/renderer/common/rtc-common.js');
const { EVIL, PLACE, forge, fpOf } = require('./constructs.js');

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
  let certs = [];
  try {
    const stats = await victim.getStats();
    certs = R.remoteCertsFromStats(stats); // 与 host.js / viewer.js 的核对闸门同一个函数
    stats.forEach((r) => {
      if (r.type === 'transport' && r.remoteCertificateId) {
        const c = stats.get(r.remoteCertificateId);
        if (c) remoteCert = c.fingerprintAlgorithm + ' ' + c.fingerprint;
      }
    });
  } catch (_) {}
  return { state, connected: state === 'connected', remoteCert, certs };
}

function closeAll(...pcs) {
  for (const pc of pcs) {
    try {
      pc.close();
    } catch (_) {}
  }
}

/** Chromium 解析后实际保存的指纹：remoteDescription.sdp 是按解析结果重新序列化的 */
function parsedFps(pc) {
  const sdp = (pc.remoteDescription && pc.remoteDescription.sdp) || '';
  return Array.from(new Set((sdp.match(/^a=fingerprint:.*$/gm) || []).map((l) => l.slice(14).trim().toUpperCase())));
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
      // 与 host.js 一致：被控端把发送端带宽估计参数写进 answer 的视频 fmtp 后再设（不能让这一步改变指纹解析结果）
      await host.setRemoteDescription({ type: 'answer', sdp: R.withSendBitrate(sdp, R.SEND_BWE.START_KBPS, R.SEND_BWE.MIN_KBPS) });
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
    // 修复后主进程的检查（auth.verifySignedSdp）：严格格式 + 指纹集合与合法对端（fmac 覆盖的）一致
    guardOk: false,
    renderOk: false, // 渲染进程：Chromium 解析出的指纹都在认证集合里（R.remoteFingerprintsOk）
    certOk: null, // 连接后 getStats 证书核对（auth.dtlsCertMatches）
    accepted: false,
    error: null,
    parsed: [],
    dtls: null,
    exploitableOld: false, // 旧代码（只有 fmac）下可利用
    bypassGuard: false, // 严格检查放行了却与中间人握手
    exploitable: false, // 修复后三层都放行却与中间人握手
  };
  const legitList = auth.sdpFingerprints(legitSdp).split(',');
  const g = auth.inspectSdp(sdp);
  row.guardOk = g.ok && g.fingerprints.join(',') === legitList.join(',');
  let victim;
  try {
    victim = await apply();
    row.accepted = true;
    row.parsed = parsedFps(victim).map((s) => (s === legitFp.toUpperCase() ? 'L' : s === evilFp.toUpperCase() ? 'E' : s));
    row.renderOk = R.remoteFingerprintsOk(victim, legitList);
  } catch (e) {
    row.error = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 160);
  }
  if (row.accepted && doConnect && (row.macOk || row.guardOk || row.parsed.includes('E'))) {
    const r = await doConnect();
    const rc = r.remoteCert && r.remoteCert.toUpperCase();
    row.dtls = { state: r.state, remoteCert: rc === evilFp.toUpperCase() ? 'E' : rc === legitFp.toUpperCase() ? 'L' : rc };
    if (r.connected) row.certOk = auth.dtlsCertMatches(legitList, r.certs);
    row.exploitableOld = row.macOk && r.connected;
    row.bypassGuard = row.guardOk && r.connected;
    row.exploitable = row.guardOk && row.renderOk && row.certOk === true && r.connected;
  }
  return row;
}

/** 没有中间人的正常连接：三层检查都必须放行（不误拒） */
async function runNormal() {
  const host = await newPc();
  const viewer = await newPc();
  try {
    setupOfferer(host);
    await host.setLocalDescription(await host.createOffer());
    const offer = host.localDescription.sdp;
    await viewer.setRemoteDescription({ type: 'offer', sdp: offer });
    await viewer.setLocalDescription(await viewer.createAnswer());
    const answer = viewer.localDescription.sdp;
    await host.setRemoteDescription({ type: 'answer', sdp: R.withSendBitrate(answer, R.SEND_BWE.START_KBPS, R.SEND_BWE.MIN_KBPS) });
    const ga = auth.inspectSdp(answer);
    const go = auth.inspectSdp(offer);
    const r = await connect(host, viewer);
    return {
      guardOk: ga.ok && go.ok,
      renderOk: R.remoteFingerprintsOk(host, ga.fingerprints) && R.remoteFingerprintsOk(viewer, go.fingerprints),
      connected: r.connected,
      certOk: auth.dtlsCertMatches(ga.fingerprints, r.certs),
    };
  } finally {
    closeAll(host, viewer);
  }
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
  // 证书核对这一层自己也要有效：与中间人握手时，getStats 读出的证书必须对不上合法指纹
  sanity.evilCertRejected = base.certOk === false;
  sanity.normal = await runNormal();
  log(`正常连接：${JSON.stringify(sanity.normal)}；与中间人握手时证书核对 = ${base.certOk}`);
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
        const flag = row.exploitable || row.bypassGuard ? '!!! 可利用' : row.exploitableOld ? '旧代码可利用（新检查已挡住）' : row.macOk && row.accepted ? '注意' : '';
        log(
          `[${dir}] ${row.name.padEnd(34)} JS=${JSON.stringify(row.jsSet)} mac=${row.macOk ? '过' : '×'} ` +
            `guard=${row.guardOk ? '过' : '×'} ` +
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
