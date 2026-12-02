'use strict';
// 挑战-应答验证（纯函数，不依赖 Electron，便于单元测试）。
// proof = sha256hex(nonce + ':' + code.toUpperCase())，见 SPEC 第 4 节。
const crypto = require('crypto');

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function newNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function computeProof(nonce, code) {
  return sha256hex(String(nonce) + ':' + String(code).trim().toUpperCase());
}

/**
 * 用 timingSafeEqual 依次比对候选验证码（临时码 / 固定密码）。
 * @param {string} nonce
 * @param {string} proof 64 位 hex
 * @param {string[]} codes 候选码（空值忽略）
 */
function verifyProof(nonce, proof, codes) {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/i.test(proof)) return false;
  const got = Buffer.from(proof.toLowerCase(), 'hex');
  let ok = false;
  for (const code of codes || []) {
    if (!code) continue;
    const expected = Buffer.from(computeProof(nonce, code), 'hex');
    if (expected.length === got.length && crypto.timingSafeEqual(expected, got)) ok = true;
  }
  return ok;
}

module.exports = { sha256hex, newNonce, computeProof, verifyProof };
