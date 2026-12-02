'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const auth = require('../../src/main/auth');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

test('proof = sha256hex(nonce + ":" + code.toUpperCase())', () => {
  const nonce = '00112233445566778899aabbccddeeff';
  assert.equal(auth.computeProof(nonce, 'lr7bwupq'), sha(nonce + ':LR7BWUPQ'));
  assert.equal(auth.computeProof(nonce, ' LR7BWUPQ '), sha(nonce + ':LR7BWUPQ'));
  assert.match(auth.computeProof(nonce, 'X'), /^[0-9a-f]{64}$/);
});

test('nonce 为 16 字节 hex 且每次不同', () => {
  const a = auth.newNonce();
  const b = auth.newNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test('verifyProof：临时码或固定密码任一匹配即通过，大小写不敏感', () => {
  const nonce = auth.newNonce();
  const codes = ['ABCD2345', 'MyPass!9'];
  assert.ok(auth.verifyProof(nonce, auth.computeProof(nonce, 'abcd2345'), codes));
  assert.ok(auth.verifyProof(nonce, auth.computeProof(nonce, 'mypass!9'), codes));
  assert.ok(auth.verifyProof(nonce, auth.computeProof(nonce, 'abcd2345').toUpperCase(), codes));
});

test('verifyProof：错码、换 nonce、格式错误都不通过', () => {
  const nonce = auth.newNonce();
  const proof = auth.computeProof(nonce, 'ABCD2345');
  assert.ok(!auth.verifyProof(nonce, auth.computeProof(nonce, 'ABCD2346'), ['ABCD2345']));
  assert.ok(!auth.verifyProof(auth.newNonce(), proof, ['ABCD2345']));
  assert.ok(!auth.verifyProof(nonce, 'xyz', ['ABCD2345']));
  assert.ok(!auth.verifyProof(nonce, proof.slice(2), ['ABCD2345']));
  assert.ok(!auth.verifyProof(nonce, null, ['ABCD2345']));
  assert.ok(!auth.verifyProof(nonce, proof, ['', null]));
  assert.ok(!auth.verifyProof(nonce, proof, []));
});
