'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../../src/main/auth');

const HOST = '111111111';
const VIEWER = '222222222';
const ctxOf = (nonce) => ({ nonce, hostId: HOST, viewerId: VIEWER });

const SDP_HOST = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
const SDP_EVIL = 'v=0\r\na=fingerprint:sha-256 11:22:33:44\r\n';

/** 跑一遍完整握手，返回 { host结果, viewer 最终密钥 } */
function handshake(candidates, typed, nonce = auth.newNonce()) {
  const h = auth.hostStart(candidates);
  const v = auth.viewerRespond(h.ys, typed, ctxOf(nonce));
  const r = v ? auth.hostVerify(h.secrets, v.msg, ctxOf(nonce)) : { ok: false };
  const key = r.ok ? auth.viewerFinish(v.keys, r.type, auth.hostConfirm(r.key)) : null;
  return { h, v, r, key };
}

test('nonce 为 16 字节 hex 且每次不同', () => {
  const a = auth.newNonce();
  const b = auth.newNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test('SPAKE2：临时码正确（不区分大小写、忽略空白）→ 双方得到同一会话密钥', () => {
  const { r, key } = handshake([{ type: 'temp', code: 'ABCD2345' }], ' abcd 2345 ');
  assert.ok(r.ok);
  assert.equal(r.type, 'temp');
  assert.ok(Buffer.isBuffer(key) && key.equals(r.key));
});

test('SPAKE2：固定密码区分大小写；临时码 + 固定密码任一匹配即通过', () => {
  const cands = [{ type: 'temp', code: 'ABCD2345' }, { type: 'fixed', code: 'MyPass!9' }];
  assert.equal(handshake(cands, 'MyPass!9').r.type, 'fixed');
  assert.ok(!handshake(cands, 'mypass!9').r.ok, '固定密码大小写不同应失败');
  assert.ok(!handshake(cands, 'MYPASS!9').r.ok);
  assert.equal(handshake(cands, 'abcd2345').r.type, 'temp');
});

test('SPAKE2：错码、不同 nonce / 设备 ID、篡改消息都不通过', () => {
  const cands = [{ type: 'temp', code: 'ABCD2345' }];
  assert.ok(!handshake(cands, 'ABCD2346').r.ok);

  const nonce = auth.newNonce();
  const h = auth.hostStart(cands);
  const v = auth.viewerRespond(h.ys, 'ABCD2345', ctxOf(nonce));
  assert.ok(!auth.hostVerify(h.secrets, v.msg, ctxOf(auth.newNonce())).ok, '换 nonce');
  assert.ok(!auth.hostVerify(h.secrets, v.msg, { nonce, hostId: HOST, viewerId: '333333333' }).ok, '换控制端 ID');
  assert.ok(!auth.hostVerify(h.secrets, { xs: v.msg.xs, tags: { temp: '00'.repeat(32) } }, ctxOf(nonce)).ok, '篡改确认值');
  assert.ok(!auth.hostVerify(h.secrets, { xs: { temp: '01' }, tags: v.msg.tags }, ctxOf(nonce)).ok, '非法群元素');
  assert.ok(!auth.hostVerify(h.secrets, { xs: {}, tags: {} }, ctxOf(nonce)).ok, '空消息');
  assert.ok(!auth.hostVerify(h.secrets, null, ctxOf(nonce)).ok);
  assert.ok(auth.hostVerify(h.secrets, v.msg, ctxOf(nonce)).ok, '原消息仍可通过');
});

test('SPAKE2：没有可用验证码时 challenge 为空，控制端无法应答', () => {
  const h = auth.hostStart([{ type: 'fixed', code: '' }]);
  assert.deepEqual(h.ys, {});
  assert.equal(auth.viewerRespond(h.ys, 'whatever', ctxOf(auth.newNonce())), null);
});

test('SPAKE2：传输内容不含可离线验证的哈希（同一码两次握手的消息完全不同）', () => {
  const a = handshake([{ type: 'temp', code: 'ABCD2345' }], 'ABCD2345');
  const b = handshake([{ type: 'temp', code: 'ABCD2345' }], 'ABCD2345');
  assert.notEqual(a.h.ys.temp, b.h.ys.temp);
  assert.notEqual(a.v.msg.xs.temp, b.v.msg.xs.temp);
  assert.ok(!a.r.key.equals(b.r.key));
});

test('控制端校验被控端确认值：冒充的被控端（不知道验证码）通不过', () => {
  const { v, r } = handshake([{ type: 'temp', code: 'ABCD2345' }], 'ABCD2345');
  assert.equal(auth.viewerFinish(v.keys, r.type, 'ab'.repeat(32)), null);
  assert.equal(auth.viewerFinish(v.keys, 'fixed', auth.hostConfirm(r.key)), null);
  assert.equal(auth.viewerFinish(v.keys, r.type, undefined), null);
});

test('群元素校验：拒绝 0、1、p-1 和子群外的元素', () => {
  const { P } = auth._internals;
  const hex = (x) => x.toString(16).padStart(512, '0');
  assert.equal(auth.parseElement(hex(0n)), null);
  assert.equal(auth.parseElement(hex(1n)), null);
  assert.equal(auth.parseElement(hex(P - 1n)), null);
  assert.equal(auth.parseElement(hex(P - 2n)), null); // p ≡ 3 (mod 4)，-2 是非二次剩余，不在 q 阶子群
  assert.ok(auth.parseElement(hex(4n)));
});

test('DTLS 指纹：提取、MAC 绑定会话密钥，替换指纹或换密钥都校验失败', () => {
  assert.equal(auth.sdpFingerprints(SDP_HOST), 'sha-256 AA:BB:CC:DD');
  assert.equal(auth.sdpFingerprints('v=0\r\n'), '');
  const { r } = handshake([{ type: 'temp', code: 'ABCD2345' }], 'ABCD2345');
  const mac = auth.fingerprintMac(r.key, 'offer', SDP_HOST);
  assert.match(mac, /^[0-9a-f]{64}$/);
  assert.ok(auth.verifyFingerprintMac(r.key, 'offer', SDP_HOST, mac));
  assert.ok(!auth.verifyFingerprintMac(r.key, 'offer', SDP_EVIL, mac), '中间人换了指纹');
  assert.ok(!auth.verifyFingerprintMac(r.key, 'answer', SDP_HOST, mac), 'offer 的 MAC 不能用于 answer');
  const other = handshake([{ type: 'temp', code: 'ABCD2345' }], 'ABCD2345').r.key;
  assert.ok(!auth.verifyFingerprintMac(other, 'offer', SDP_HOST, mac), '其它会话的密钥');
  assert.equal(auth.fingerprintMac(r.key, 'offer', 'v=0\r\n'), null, '没有指纹的 SDP');
  assert.ok(!auth.verifyFingerprintMac(r.key, 'offer', 'v=0\r\n', mac));
});

test('记住密码：只有固定密码（via=fixed）且勾了记住才保存；没勾清除；matched 与 via 不一致不保存', () => {
  const D = (o) => auth.rememberDecision(o);
  assert.equal(D({ remember: true, via: 'fixed', matched: 'fixed' }), 'save');
  assert.equal(D({ remember: true, via: 'fixed' }), 'save', '0.1.9 及更早被控端没有 matched，via 已被 confirm 认证，照样能存');
  assert.equal(D({ remember: true, via: 'temp', matched: 'temp' }), 'keep', '临时验证码不存');
  assert.equal(D({ remember: true, via: 'temp' }), 'keep');
  assert.equal(D({ remember: true, via: 'fixed', matched: 'temp' }), 'keep', '不一致时保守不存');
  assert.equal(D({ remember: true, via: 'fixed', matched: null }), 'keep');
  assert.equal(D({ remember: false, via: 'fixed', matched: 'fixed' }), 'clear', '没勾：清除以前保存的');
  assert.equal(D({ via: 'fixed' }), 'clear');
});

test('记住密码：自动认证只回应 fixed 份额；对方没开固定密码不自动试', () => {
  const host = auth.hostStart([{ type: 'temp', code: 'ABCD2345' }, { type: 'fixed', code: 'secret-pw' }]);
  assert.deepEqual(auth.fixedOnly(host.ys), { fixed: host.ys.fixed });
  assert.equal(auth.fixedOnly({ temp: host.ys.temp }), null);
  assert.equal(auth.fixedOnly(null), null);
  // 用保存的固定密码只回应 fixed：被控端按 fixed 认证通过，via = fixed
  const ctx = ctxOf(auth.newNonce());
  const r = auth.viewerRespond(auth.fixedOnly(host.ys), 'secret-pw', ctx);
  assert.deepEqual(Object.keys(r.msg.xs), ['fixed']);
  const v = auth.hostVerify(host.secrets, r.msg, ctx);
  assert.equal(v.ok, true);
  assert.equal(v.type, 'fixed');
  assert.ok(auth.viewerFinish(r.keys, 'fixed', auth.hostConfirm(v.key)));
  // 对方改了固定密码：保存的旧密码失败
  const host2 = auth.hostStart([{ type: 'temp', code: 'ABCD2345' }, { type: 'fixed', code: 'new-pw' }]);
  const r2 = auth.viewerRespond(auth.fixedOnly(host2.ys), 'secret-pw', ctx);
  assert.equal(auth.hostVerify(host2.secrets, r2.msg, ctx).ok, false);
  // 保存的密码碰巧等于临时码也不会用临时码通过（只回应 fixed）
  const r3 = auth.viewerRespond(auth.fixedOnly(host.ys), 'ABCD2345', ctx);
  assert.equal(auth.hostVerify(host.secrets, r3.msg, ctx).ok, false);
});
