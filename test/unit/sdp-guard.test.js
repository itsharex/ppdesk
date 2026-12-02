'use strict';
// SDP 严格检查 + DTLS 远端证书核对（防信令中间人利用「fmac 提取规则 ≠ WebRTC 解析规则」替换 DTLS 证书）
//   - 回归样本必须放行：Electron 45 / Chromium 实际生成的 offer / answer（含候选、RSA 证书、重新序列化的），
//     以及与 Rust 版（feat/rust）互通时实际收到的 webrtc-rs 被控端 offer、Rust 控制端（WKWebView）answer；
//   - 攻击构造：test/security/sdp-fingerprint/constructs.js 的全部写法 × 放法，凡 fmac 能通过的都不能带中间人指纹；
//   - 渲染进程侧：解析后指纹核对、getStats 证书提取、对端可信闸门。
// 真实 WebRTC 栈上的实测见 test/security/sdp-fingerprint/run.js（npm run test:security）。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const auth = require('../../src/main/auth');
const R = require('../../src/renderer/common/rtc-common');
const { EVIL, PLACE, forge, fpOf } = require('../security/sdp-fingerprint/constructs');

const FIX = path.join(__dirname, '..', 'fixtures', 'sdp');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const SAMPLES = fs.readdirSync(FIX).filter((f) => f.endsWith('.sdp'));
const KEY = crypto.randomBytes(32);

test('回归样本：Chromium / webrtc-rs / WebKit 实际生成的 offer / answer 全部放行，指纹与 fmac 提取一致', () => {
  assert.ok(SAMPLES.length >= 9, '样本数');
  assert.ok(SAMPLES.includes('webrtc-rs-offer.sdp') && SAMPLES.includes('rust-viewer-webkit-answer.sdp'), '含 Rust 互通样本');
  for (const f of SAMPLES) {
    const sdp = fixture(f);
    const r = auth.inspectSdp(sdp);
    assert.equal(r.ok, true, `${f}: ${r.reason}`);
    assert.equal(r.sdp, sdp, '原样返回');
    assert.equal(r.fingerprints.join(','), auth.sdpFingerprints(sdp));
    const role = /answer/.test(f) ? 'answer' : 'offer';
    const v = auth.verifySignedSdp(KEY, role, sdp, auth.fingerprintMac(KEY, role, sdp));
    assert.equal(v.ok, true, f);
  }
});

test('回归样本的合法变体：只用 LF、小写 hex、大写算法名、{type,sdp} 形式仍放行', () => {
  const sdp = fixture('chromium-offer.sdp');
  const fp = fpOf(sdp);
  assert.equal(auth.inspectSdp(sdp.replace(/\r\n/g, '\n')).ok, true);
  const lower = sdp.split(fp).join(fp.split(' ')[0] + ' ' + fp.split(' ')[1].toLowerCase());
  assert.deepEqual(auth.inspectSdp(lower).fingerprints, [fp]);
  const upperAlg = sdp.split(fp).join('SHA-256 ' + fp.split(' ')[1]);
  assert.deepEqual(auth.inspectSdp(upperAlg).fingerprints, [fp]);
  assert.equal(auth.sdpText({ type: 'offer', sdp }, 'offer'), sdp);
  assert.equal(auth.sdpText({ sdp }, 'offer'), sdp);
});

test('格式不合规的 SDP 一律拒绝', () => {
  const sdp = fixture('chromium-answer.sdp');
  const fp = fpOf(sdp);
  const bad = {
    '空': '',
    '非字符串': 42,
    '末尾没有换行': sdp.slice(0, -2),
    '孤立 \\r': sdp.replace('a=ice-options:trickle\r\n', 'a=ice-options:trickle\ra=x:1\r\n'),
    'U+2028': sdp.replace('s=-', 's=- '),
    'U+2029': sdp.replace('s=-', 's=- '),
    'U+0085': sdp.replace('s=-', 's=-\u0085'),
    'NUL': sdp.replace('s=-', 's=-\u0000'),
    'Tab': sdp.replace('s=-', 's=\t-'),
    '非 ASCII': sdp.replace('s=-', 's=会话'),
    '空行': sdp.replace('s=-\r\n', 's=-\r\n\r\n'),
    '行首空格': sdp.replace('s=-', ' s=-'),
    '大写类型字母': sdp.replace('s=-', 'S=-'),
    '不以 v=0 开头': sdp.replace('v=0', 'v=1'),
    '没有指纹': sdp.split(`a=fingerprint:${fp}\r\n`).join(''),
    'Fingerprint 大写属性名': sdp.split(`a=fingerprint:${fp}`).join(`a=Fingerprint:${fp}`),
    '指纹 md5': sdp.split(`a=fingerprint:${fp}`).join('a=fingerprint:md5 ' + Array(16).fill('AB').join(':')),
    '指纹长度与算法不符': sdp.split(`a=fingerprint:${fp}`).join('a=fingerprint:sha-256 ' + Array(20).fill('AB').join(':')),
    '指纹多余字段': sdp.split(`a=fingerprint:${fp}`).join(`a=fingerprint:${fp} x`),
    '指纹尾随空格': sdp.split(`a=fingerprint:${fp}`).join(`a=fingerprint:${fp} `),
    '指纹双空格': sdp.split(`a=fingerprint:${fp}`).join(`a=fingerprint:${fp.replace(' ', '  ')}`),
    'x-fingerprint 伪属性': sdp.replace('s=-', 's=-\r\na=x-fingerprint:whatever'),
  };
  for (const [name, s] of Object.entries(bad)) {
    const r = auth.inspectSdp(s);
    assert.equal(r.ok, false, `应拒绝：${name}`);
  }
  // sdp 字段是对象且 type 不对（中间人把 offer 改成 answer 等）
  assert.equal(auth.sdpText({ type: 'answer', sdp }, 'offer'), null);
  assert.equal(auth.verifySignedSdp(KEY, 'offer', { type: 'answer', sdp }, auth.fingerprintMac(KEY, 'offer', sdp)).ok, false);
});

test('Rust 版 3aa1588 的构造：fmac 能通过（旧逻辑会放行），严格检查拒绝', () => {
  const legitSdp = fixture('chromium-answer.sdp');
  const mitmSdp = fixture('chromium-answer-to-rsa.sdp');
  const L = fpOf(legitSdp);
  const E = fpOf(mitmSdp);
  const forged = mitmSdp.split(`a=fingerprint:${E}\r\n`).join(`a=fingerprint:${E}\u0085\r\na=x-pad:1\ra=fingerprint:${L}\r\n`);
  const mac = auth.fingerprintMac(KEY, 'answer', legitSdp);
  assert.equal(auth.verifyFingerprintMac(KEY, 'answer', forged, mac), true, '旧的 fmac 校验确实会放行');
  const r = auth.verifySignedSdp(KEY, 'answer', forged, mac);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^bad-line/);
});

test('攻击构造全集：fmac 能通过的 SDP 里不可能出现中间人指纹（两个方向、两种证书）', () => {
  const cases = [
    { role: 'answer', legit: 'chromium-answer.sdp', mitm: 'chromium-answer-to-rsa.sdp' },
    { role: 'offer', legit: 'chromium-offer.sdp', mitm: 'chromium-offer-rsa.sdp' },
    { role: 'offer', legit: 'chromium-offer-rsa.sdp', mitm: 'chromium-offer-candidates.sdp' },
    { role: 'offer', legit: 'webrtc-rs-offer.sdp', mitm: 'chromium-offer.sdp' },
  ];
  let total = 0;
  let passed = 0;
  for (const c of cases) {
    const legitSdp = fixture(c.legit);
    const mitmSdp = fixture(c.mitm);
    const L = auth.sdpFingerprints(legitSdp);
    const E = fpOf(mitmSdp);
    assert.notEqual(L, E);
    const mac = auth.fingerprintMac(KEY, c.role, legitSdp);
    const eHex = E.split(' ')[1].replace(/:/g, '').toUpperCase();
    for (const ev of Object.keys(EVIL)) {
      for (const pl of Object.keys(PLACE)) {
        if (ev === '无（只放合法）' && pl === '不放合法') continue;
        total++;
        const forged = forge(mitmSdp, L, ev, pl);
        const r = auth.verifySignedSdp(KEY, c.role, forged, mac);
        if (!r.ok) continue;
        passed++;
        // 放行的只能是「中间人指纹已经被完全去掉」的 SDP（此时 DTLS 只会信任合法对端）
        assert.deepEqual(r.fingerprints, [L], `${c.role}/${ev}+${pl}`);
        assert.ok(!forged.toUpperCase().replace(/:/g, '').includes(eHex), `${c.role}/${ev}+${pl} 放行了但带着中间人指纹`);
      }
    }
  }
  assert.equal(total, cases.length * (Object.keys(EVIL).length * Object.keys(PLACE).length - 1));
  // 只有「中间人什么都没加、只放合法指纹」那几种会放行
  assert.ok(passed > 0 && passed <= cases.length * 9, `放行 ${passed}`);
});

test('DTLS 远端证书核对：同算法比指纹，不同算法用 DER 重新计算', () => {
  const der = crypto.randomBytes(400);
  const colon = (h) => h.toUpperCase().match(/../g).join(':');
  const fp256 = colon(crypto.createHash('sha256').update(der).digest('hex'));
  const fp384 = colon(crypto.createHash('sha384').update(der).digest('hex'));
  const other = colon(crypto.randomBytes(32).toString('hex'));
  const b64 = der.toString('base64');
  assert.equal(auth.dtlsCertMatches([`sha-256 ${fp256}`], [{ algorithm: 'sha-256', fingerprint: fp256 }]), true);
  assert.equal(auth.dtlsCertMatches([`sha-256 ${fp256}`], [{ algorithm: 'SHA-256', fingerprint: fp256.toLowerCase() }]), true);
  assert.equal(auth.dtlsCertMatches([`sha-384 ${fp384}`], [{ algorithm: 'sha-256', fingerprint: fp256, der: b64 }]), true, '对端用 sha-384 指纹');
  assert.equal(auth.dtlsCertMatches([`sha-384 ${fp384}`], [{ algorithm: 'sha-256', fingerprint: fp256 }]), false, '没有 DER 无法换算');
  assert.equal(auth.dtlsCertMatches([`sha-256 ${other}`], [{ algorithm: 'sha-256', fingerprint: fp256, der: b64 }]), false, '中间人证书');
  assert.equal(auth.dtlsCertMatches([`sha-256 ${fp256}`], [{ algorithm: 'sha-256', fingerprint: fp256 }, { algorithm: 'sha-256', fingerprint: other }]), false, '每个 transport 都要对得上');
  assert.equal(auth.dtlsCertMatches([`sha-256 ${fp256}`], []), false);
  assert.equal(auth.dtlsCertMatches([], [{ algorithm: 'sha-256', fingerprint: fp256 }]), false);
  assert.equal(auth.dtlsCertMatches([`sha-256 ${fp256}`], [{ algorithm: '', fingerprint: '' }]), false);
});

test('渲染进程：setRemoteDescription 后解析出的指纹必须都经过认证', () => {
  const sdp = fixture('chromium-offer-reserialized.sdp');
  const fp = fpOf(sdp);
  assert.deepEqual(R.sdpFingerprintList(sdp), [fp]);
  assert.deepEqual(R.sdpFingerprintList(sdp.replace(/\r\n/g, '\n')), [fp]);
  const pc = { remoteDescription: { sdp } };
  assert.equal(R.remoteFingerprintsOk(pc, [fp]), true);
  assert.equal(R.remoteFingerprintsOk(pc, ['sha-256 ' + Array(32).fill('00').join(':')]), false);
  assert.equal(R.remoteFingerprintsOk(pc, undefined), false, '主进程没给认证集合（旧主进程）也不放行');
  assert.equal(R.remoteFingerprintsOk({ remoteDescription: { sdp: 'v=0\r\n' } }, [fp]), false, '没有指纹');
  assert.deepEqual(R.toDescription('offer', { type: 'answer', sdp }), { type: 'offer', sdp: '' }, '不再采用对象里的 type');
  assert.deepEqual(R.toDescription('answer', sdp), { type: 'answer', sdp });
});

function report(list) {
  return { forEach: (fn) => list.forEach(fn) };
}

test('渲染进程：从 getStats 取 DTLS 已连上的 transport 的远端证书', () => {
  const rep = report([
    { id: 'T1', type: 'transport', dtlsState: 'connected', remoteCertificateId: 'C1' },
    { id: 'T2', type: 'transport', dtlsState: 'new' },
    { id: 'C1', type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: 'AA:BB', base64Certificate: 'Zm9v' },
    { id: 'C0', type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: 'LOCAL' },
  ]);
  assert.deepEqual(R.remoteCertsFromStats(rep), [{ algorithm: 'sha-256', fingerprint: 'AA:BB', der: 'Zm9v' }]);
  assert.deepEqual(R.remoteCertsFromStats(report([{ id: 'T1', type: 'transport', dtlsState: 'connecting' }])), []);
  // transport 指向的证书统计缺失：放一条空记录，主进程判为不一致
  assert.deepEqual(R.remoteCertsFromStats(report([{ id: 'T1', type: 'transport', dtlsState: 'connected', remoteCertificateId: 'CX' }])),
    [{ algorithm: '', fingerprint: '', der: '' }]);
});

function fakePc(seq) {
  let i = 0;
  return { getStats: () => Promise.resolve(report(seq[Math.min(i++, seq.length - 1)])) };
}
const CONNECTED = [
  { id: 'T', type: 'transport', dtlsState: 'connected', remoteCertificateId: 'C' },
  { id: 'C', type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: 'AA' },
];
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('对端可信闸门：核对通过前排队，通过后按顺序执行', async () => {
  const done = [];
  let passArgs = null;
  const g = R.createPeerGate({ verify: (certs) => Promise.resolve(certs[0].fingerprint === 'AA'), onPass: (c) => { passArgs = c; done.push('pass'); }, onFail: () => done.push('fail') });
  g.run(() => done.push(1));
  const h = g.wrap(function (ev) { done.push(ev); });
  h('msg');
  assert.deepEqual(done, []);
  g.check(fakePc([[], CONNECTED])); // 第一次还读不到证书，稍后重试
  g.check(fakePc([CONNECTED])); // 重复调用无效
  await tick(80);
  assert.deepEqual(done, ['pass', 1, 'msg']);
  assert.equal(passArgs[0].fingerprint, 'AA');
  g.run(() => done.push(2));
  assert.deepEqual(done.slice(-1), [2], '通过后立即执行');
});

test('对端可信闸门：核对失败丢弃排队的数据，之后也不再执行', async () => {
  const done = [];
  const g = R.createPeerGate({ verify: () => Promise.resolve(false), onFail: (r) => done.push('fail:' + r) });
  g.run(() => done.push('input'));
  g.check(fakePc([CONNECTED]));
  await tick(10);
  g.run(() => done.push('late'));
  assert.deepEqual(done, ['fail:certificate-mismatch']);
});

test('对端可信闸门：一直读不到远端证书按失败处理；排队有上限', async () => {
  const done = [];
  const g = R.createPeerGate({ verify: () => true, onFail: (r) => done.push(r), timeout: 50, max: 2 });
  g.run(() => done.push(1));
  g.run(() => done.push(2));
  g.run(() => done.push(3));
  assert.equal(g.dropped, 1);
  g.check(fakePc([[]]));
  await tick(150);
  assert.deepEqual(done, ['no-remote-certificate']);
});
