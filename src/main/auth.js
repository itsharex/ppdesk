'use strict';
// 验证码认证（纯函数，不依赖 Electron，便于单元测试）。
//
// 使用 SPAKE2（RFC 9382 的思路，乘法群版本，群为 RFC 3526 的 2048 位 MODP group 14）
// 由验证码协商出会话密钥 K：
//   - 信令服务器和网络上的被动监听者拿到全部消息也无法离线穷举验证码；
//   - 主动中间人每次只能在线猜一个码（受被控端失败次数和锁定限制）；
//   - 双方再用 K 对各自 SDP 里的 DTLS 指纹做 HMAC，对端校验通过才建立 WebRTC，
//     这样即使服务器被控制，也无法在认证通过后替换 offer/answer 劫持会话。
//
// 消息（经服务器转发，服务器不解析）：
//   challenge: { nonce, ys: { temp?: Yhex, fixed?: Yhex } }   被控端为每种可用验证方式各生成一个 Y
//   auth:      { xs: { t: Xhex }, tags: { t: hex } }          控制端对每种方式各生成 X，并附确认值
//   auth-result ok: { via: t, confirm: hex }                   被控端确认值，控制端校验
//   offer / answer 附 fmac = HMAC(K, 'fp|' + role + '|' + 指纹)
const crypto = require('crypto');

// RFC 3526 group 14，p 为安全素数，q = (p-1)/2，g = 2 生成 q 阶子群（p ≡ 7 mod 8，2 是二次剩余）
const P = BigInt(
  '0x' +
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1' +
    '29024E088A67CC74020BBEA63B139B22514A08798E3404DD' +
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245' +
    'E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D' +
    'C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D' +
    '670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9' +
    'DE2BCBF6955817183995497CEA956AE515D2261898FA0510' +
    '15728E5A8AACAA68FFFFFFFFFFFFFFFF'
);
const Q = (P - 1n) / 2n;
const G = 2n;
const ELEM_HEX = 512; // 2048 位 = 256 字节
const VERIFY_TYPES = ['temp', 'fixed'];

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function bufToBig(buf) {
  return BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** 把任意标签映射到 q 阶子群里的元素（离散对数未知）：扩展哈希 mod p 后平方 */
function hashToGroup(label) {
  const parts = [];
  for (let i = 0; i < 5; i++) parts.push(crypto.createHash('sha512').update(`${label}|${i}`).digest());
  const h = bufToBig(Buffer.concat(parts)) % P;
  return modPow(h, 2n, P);
}

const M = hashToGroup('EasyDesk SPAKE2 M v1');
const N = hashToGroup('EasyDesk SPAKE2 N v1');

function randScalar() {
  for (;;) {
    const s = bufToBig(crypto.randomBytes(40)) % Q;
    if (s > 1n) return s;
  }
}

function toHex(x) {
  return x.toString(16).padStart(ELEM_HEX, '0');
}

/** 解析并校验群元素：范围正确且在 q 阶子群内；不合法返回 null */
function parseElement(hex) {
  if (typeof hex !== 'string' || hex.length !== ELEM_HEX || !/^[0-9a-f]+$/i.test(hex)) return null;
  const x = BigInt('0x' + hex);
  if (x <= 1n || x >= P - 1n) return null;
  if (modPow(x, Q, P) !== 1n) return null;
  return x;
}

function newNonce() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 验证码规整：临时码不区分大小写、去空白；固定密码原样比较（只去首尾空白）。
 */
function normalizeCode(type, code) {
  const s = String(code == null ? '' : code);
  if (type === 'temp') return s.replace(/\s+/g, '').toUpperCase();
  return s.trim();
}

function passwordScalar(type, code) {
  const d = crypto.createHash('sha512').update(`EasyDesk-pw|${type}|${normalizeCode(type, code)}`, 'utf8').digest();
  return bufToBig(d) % Q;
}

function deriveKey(ctx, type, X, Y, Z, w) {
  const h = crypto.createHash('sha256');
  h.update(['EasyDesk-SPAKE2-v1', type, ctx.nonce, ctx.hostId || '', ctx.viewerId || '', toHex(X), toHex(Y), toHex(Z), w.toString(16)].join('|'));
  return h.digest();
}

function hmacHex(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  const x = Buffer.from(a.toLowerCase(), 'hex');
  const y = Buffer.from(b.toLowerCase(), 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- 被控端

/**
 * 被控端：为每个候选验证码生成 SPAKE2 份额。
 * @param {{type:'temp'|'fixed', code:string}[]} candidates
 * @returns {{ ys: object, secrets: object }} ys 发给控制端；secrets 留在本地
 */
function hostStart(candidates) {
  const ys = {};
  const secrets = {};
  for (const c of candidates || []) {
    if (!c || !VERIFY_TYPES.includes(c.type) || !c.code || secrets[c.type]) continue;
    const w = passwordScalar(c.type, c.code);
    const y = randScalar();
    const Y = (modPow(G, y, P) * modPow(N, w, P)) % P;
    ys[c.type] = toHex(Y);
    secrets[c.type] = { y, w, Y, code: c.code };
  }
  return { ys, secrets };
}

/**
 * 被控端：校验控制端的 auth 消息。
 * @param {object} secrets hostStart 返回的 secrets
 * @param {object} msg { xs, tags }
 * @param {object} ctx { nonce, hostId, viewerId }
 * @returns {{ok:boolean, type?:string, key?:Buffer, code?:string}}
 */
function hostVerify(secrets, msg, ctx) {
  if (!secrets || !msg || typeof msg.xs !== 'object' || !msg.xs || typeof msg.tags !== 'object' || !msg.tags) return { ok: false };
  let hit = null;
  for (const type of VERIFY_TYPES) {
    const s = secrets[type];
    if (!s) continue;
    const X = parseElement(msg.xs[type]);
    if (!X) continue;
    // Z = (X / M^w)^y
    const Z = modPow((X * modPow(M, Q - s.w, P)) % P, s.y, P);
    const key = deriveKey(ctx, type, X, s.Y, Z, s.w);
    if (safeEqualHex(msg.tags[type], hmacHex(key, 'viewer-confirm')) && !hit) hit = { ok: true, type, key, code: s.code };
  }
  return hit || { ok: false };
}

function hostConfirm(key) {
  return hmacHex(key, 'host-confirm');
}

// ---------------------------------------------------------------- 控制端

/**
 * 控制端：用用户输入的码对每个 Y 计算 X、会话密钥和确认值。
 * @returns {{ msg: {xs, tags}, keys: {[type]: Buffer} } | null}
 */
function viewerRespond(ys, code, ctx) {
  if (!ys || typeof ys !== 'object') return null;
  const xs = {};
  const tags = {};
  const keys = {};
  for (const type of VERIFY_TYPES) {
    const Y = parseElement(ys[type]);
    if (!Y) continue;
    const w = passwordScalar(type, code);
    const x = randScalar();
    const X = (modPow(G, x, P) * modPow(M, w, P)) % P;
    // Z = (Y / N^w)^x
    const Z = modPow((Y * modPow(N, Q - w, P)) % P, x, P);
    const key = deriveKey(ctx, type, X, Y, Z, w);
    xs[type] = toHex(X);
    tags[type] = hmacHex(key, 'viewer-confirm');
    keys[type] = key;
  }
  if (!Object.keys(xs).length) return null;
  return { msg: { xs, tags }, keys };
}

/** 控制端：校验 auth-result 里的被控端确认值，返回协商出的会话密钥或 null */
function viewerFinish(keys, via, confirm) {
  if (!keys || !VERIFY_TYPES.includes(via) || !keys[via]) return null;
  return safeEqualHex(confirm, hostConfirm(keys[via])) ? keys[via] : null;
}

// ---------------------------------------------------------------- DTLS 指纹绑定

/** 从 SDP 中提取 DTLS 指纹，规整后排序拼接；没有指纹返回 '' */
function sdpFingerprints(sdp) {
  const text = typeof sdp === 'string' ? sdp : sdp && typeof sdp.sdp === 'string' ? sdp.sdp : '';
  const set = new Set();
  const re = /^a=fingerprint:([A-Za-z0-9-]+)\s+([0-9A-Fa-f:]+)\s*$/gm;
  let m;
  while ((m = re.exec(text))) set.add(m[1].toLowerCase() + ' ' + m[2].toUpperCase());
  return Array.from(set).sort().join(',');
}

/** 给 offer/answer 计算指纹 MAC；SDP 里没有指纹时返回 null */
function fingerprintMac(key, role, sdp) {
  const fps = sdpFingerprints(sdp);
  if (!key || !fps) return null;
  return hmacHex(key, `fp|${role}|${fps}`);
}

function verifyFingerprintMac(key, role, sdp, mac) {
  const expected = fingerprintMac(key, role, sdp);
  return !!expected && safeEqualHex(mac, expected);
}

module.exports = {
  VERIFY_TYPES,
  sha256hex,
  newNonce,
  normalizeCode,
  parseElement,
  hostStart,
  hostVerify,
  hostConfirm,
  viewerRespond,
  viewerFinish,
  sdpFingerprints,
  fingerprintMac,
  verifyFingerprintMac,
  _internals: { P, Q, G, M, N, modPow },
};
