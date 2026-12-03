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
//   auth-result ok: { via: t, matched: t, confirm: hex }       被控端确认值，控制端校验（matched 0.1.10 起，同 via）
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

const M = hashToGroup('PPDesk SPAKE2 M v1');
const N = hashToGroup('PPDesk SPAKE2 N v1');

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
  const d = crypto.createHash('sha512').update(`PPDesk-pw|${type}|${normalizeCode(type, code)}`, 'utf8').digest();
  return bufToBig(d) % Q;
}

function deriveKey(ctx, type, X, Y, Z, w) {
  const h = crypto.createHash('sha256');
  h.update(['PPDesk-SPAKE2-v1', type, ctx.nonce, ctx.hostId || '', ctx.viewerId || '', toHex(X), toHex(Y), toHex(Z), w.toString(16)].join('|'));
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

// ---------------------------------------------------------------- 控制端「记住密码」（0.1.10，协议见 docs/protocol.md）

/**
 * 认证成功后要不要保存 / 清除这台设备的密码。只保存固定密码（临时验证码每次会变）：
 * - via：auth-result 里被 confirm 认证过的验证方式（viewerFinish 用 keys[via] 校验，改不了）
 * - matched：0.1.10 起被控端显式给出的同一个值；有且与 via 不一致就不保存（保守）
 * - remember：用户在验证框里勾没勾「记住密码」；没勾就清除以前保存的
 * 返回 'save' | 'clear' | 'keep'
 */
function rememberDecision({ remember, via, matched }) {
  if (remember !== true) return 'clear';
  if (matched !== undefined && matched !== via) return 'keep';
  return via === 'fixed' ? 'save' : 'keep';
}

/** 用保存的密码自动认证时只回应 fixed 份额（不拿它去碰临时码）；对方没开固定密码返回 null（不自动试，免得白白消耗失败次数） */
function fixedOnly(ys) {
  if (!ys || typeof ys !== 'object' || typeof ys.fixed !== 'string') return null;
  return { fixed: ys.fixed };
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

// ---------------------------------------------------------------- SDP 严格检查（纵深防御）
//
// fmac 只保护「sdpFingerprints 提取出的指纹集合」，真正决定 DTLS 跟谁握手的是 WebRTC 栈自己的 SDP 解析器。
// 两边对「哪些行是 a=fingerprint」理解不一致时，信令中间人就能做出「MAC 看到合法指纹、WebRTC 用中间人指纹」的 SDP：
//   sdpFingerprints 的 JS 正则把 \r、U+2028、U+2029 都当行界，\s 又不含 U+0085；
//   中间人把合法指纹藏在 'a=x-pad:1\ra=fingerprint:<合法>' 里（只有 JS 看得到），
//   再加一条 'a=fingerprint:<中间人>\u0085'（只有不认 \r 为行界、对值做 Unicode trim 的解析器看得到）
//   → fmac 照样通过，DTLS 却与中间人握手（Rust 版 webrtc-rs 实际中招，见 feat/rust 3aa1588）。
// Electron 45 / Chromium 156 实测不受影响（解析器只按 \n 分行、指纹行必须严格合规，见 test/security/sdp-fingerprint），
// 但安全性不应押在别人解析器的细节上。所以收到的 SDP 先过这里：
//   - 只允许可打印 ASCII（0x20–0x7E），每行以 \n 或 \r\n 结束；孤立 \r、U+2028/2029/0085、NUL、Tab、
//     任何非 ASCII 字符都直接拒绝——这样「行」的划分在任何解析器里都只有一种理解；
//   - 每行必须是「小写字母=」开头；第一行必须是 v=0；
//   - 属性名里带 fingerprint（不分大小写）的行必须严格是 'a=fingerprint:<sha-*> <XX:XX:..>'，长度与算法相符；
//   - 至少一条指纹，并且严格解析出的集合必须与 sdpFingerprints（fmac 覆盖的集合）完全相同。
// 检查通过后把同一个字符串原样交给渲染进程 setRemoteDescription。

const MAX_SDP_LENGTH = 64 * 1024;
// RFC 8122 的哈希算法及摘要字节数（Chromium 也只认这些；md2/md5 不接受）
const FP_ALGS = { 'sha-1': 20, 'sha-224': 28, 'sha-256': 32, 'sha-384': 48, 'sha-512': 64 };
const FP_LINE = /^a=fingerprint:([A-Za-z0-9-]+) ((?:[0-9A-Fa-f]{2}:)*[0-9A-Fa-f]{2})$/;
const SDP_LINE = /^[a-z]=[\x20-\x7e]*$/;

function normFp(alg, hex) {
  return alg.toLowerCase() + ' ' + hex.toUpperCase();
}

/**
 * 信令里的 sdp 字段转成字符串：只接受字符串，或 {type, sdp}（type 必须与期望一致）。
 * 不认识的形式返回 null（以前 toDescription 会采用对象里的 type，中间人能把 offer 改成别的类型）。
 */
function sdpText(v, expectedType) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof v.sdp === 'string' && (v.type === undefined || v.type === expectedType)) return v.sdp;
  return null;
}

/**
 * 严格检查 SDP。返回 { ok: true, sdp, fingerprints: ['sha-256 AA:..', ...]（排序去重）}
 * 或 { ok: false, reason }。reason 只用于日志。
 */
function inspectSdp(sdp) {
  if (typeof sdp !== 'string' || !sdp) return { ok: false, reason: 'not-string' };
  if (sdp.length > MAX_SDP_LENGTH) return { ok: false, reason: 'too-long' };
  if (!sdp.endsWith('\n')) return { ok: false, reason: 'no-final-newline' };
  const lines = sdp.slice(0, -1).split('\n');
  const fps = new Set();
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.endsWith('\r')) line = line.slice(0, -1);
    // 这里已经去掉唯一允许的 \r；剩下的任何控制字符 / 非 ASCII（含 \r、U+2028/2029/0085）都会被 SDP_LINE 拒绝
    if (!SDP_LINE.test(line)) return { ok: false, reason: `bad-line:${i + 1}` };
    if (i === 0 && line !== 'v=0') return { ok: false, reason: 'no-version' };
    if (line[0] !== 'a') continue;
    const colon = line.indexOf(':');
    const name = colon < 0 ? line.slice(2) : line.slice(2, colon);
    if (!/fingerprint/i.test(name)) continue;
    const m = FP_LINE.exec(line);
    if (!m) return { ok: false, reason: `bad-fingerprint:${i + 1}` };
    const alg = m[1].toLowerCase();
    if (!FP_ALGS[alg] || m[2].length !== FP_ALGS[alg] * 3 - 1) return { ok: false, reason: `bad-fingerprint:${i + 1}` };
    fps.add(normFp(alg, m[2]));
  }
  if (!fps.size) return { ok: false, reason: 'no-fingerprint' };
  const list = Array.from(fps).sort();
  // 严格解析与 fmac 用的提取必须完全一致（上面的规则保证了这一点，这里再兜底核对一次）
  if (list.join(',') !== sdpFingerprints(sdp)) return { ok: false, reason: 'fingerprint-mismatch' };
  return { ok: true, sdp, fingerprints: list };
}

/**
 * 收到对方的 offer/answer：严格检查 + 校验 fmac。
 * 返回 { ok: true, sdp（字符串）, fingerprints } 或 { ok: false, reason }。
 */
function verifySignedSdp(key, role, sdpField, mac) {
  const text = sdpText(sdpField, role);
  if (text === null) return { ok: false, reason: 'bad-sdp-field' };
  const r = inspectSdp(text);
  if (!r.ok) return r;
  if (!verifyFingerprintMac(key, role, text, mac)) return { ok: false, reason: 'bad-fmac' };
  return r;
}

/**
 * 连接建立后核对 DTLS 实际用的远端证书：certs 为渲染进程从 getStats 读出的
 * [{ algorithm: 'sha-256', fingerprint: 'AA:BB:..', der?: base64 }]（每个有远端证书的 transport 一个）。
 * 每张证书都必须对得上 fmac 认证过的某条指纹：算法相同时直接比较 getStats 给的指纹；
 * 算法不同（对端用 sha-384 等）时用 DER 按 SDP 里的算法重新计算再比较。
 */
function dtlsCertMatches(fingerprints, certs) {
  if (!Array.isArray(fingerprints) || !fingerprints.length || !Array.isArray(certs) || !certs.length) return false;
  const set = new Set(fingerprints);
  return certs.every((c) => {
    if (!c || typeof c.algorithm !== 'string' || typeof c.fingerprint !== 'string') return false;
    if (set.has(normFp(c.algorithm, c.fingerprint))) return true;
    if (typeof c.der !== 'string' || !c.der) return false;
    const der = Buffer.from(c.der, 'base64');
    if (!der.length) return false;
    return fingerprints.some((fp) => {
      const [alg, hex] = fp.split(' ');
      if (!FP_ALGS[alg]) return false;
      const d = crypto.createHash(alg.replace('-', '')).update(der).digest('hex').toUpperCase();
      return d.match(/../g).join(':') === hex;
    });
  });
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
  rememberDecision,
  fixedOnly,
  sdpFingerprints,
  fingerprintMac,
  verifyFingerprintMac,
  sdpText,
  inspectSdp,
  verifySignedSdp,
  dtlsCertMatches,
  _internals: { P, Q, G, M, N, modPow },
};
