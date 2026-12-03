'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  buildIceServers, buildIceConfig, loadConfig, DEFAULT_ICE_SERVERS, DEFAULT_TURN_TTL,
  turnCredential, iceServersFor, stunFromTurn,
} = require('../lib/config');
const { SlidingWindowLimiter } = require('../lib/rate-limit');

const quiet = { warn() {} };

test('默认 iceServers 为空（不再默认 Google STUN）', () => {
  assert.deepEqual(DEFAULT_ICE_SERVERS, []);
  assert.deepEqual(buildIceServers({}, quiet), []);
  const all = JSON.stringify(loadConfig({}, quiet).iceServers);
  assert.ok(!/google/i.test(all));
  assert.equal(loadConfig({}, quiet).turn, null);
});

test('ICE_SERVERS 覆盖默认值，非法时回落默认值', () => {
  const custom = [{ urls: 'stun:example.com:3478' }];
  assert.deepEqual(buildIceServers({ ICE_SERVERS: JSON.stringify(custom) }, quiet), custom);
  assert.deepEqual(buildIceServers({ ICE_SERVERS: 'not json' }, quiet), DEFAULT_ICE_SERVERS);
  assert.deepEqual(buildIceServers({ ICE_SERVERS: '{"urls":"x"}' }, quiet), DEFAULT_ICE_SERVERS);
});

test('TURN_URL + 静态 TURN_USER/TURN_PASS：自动加同地址 STUN，再追加 TURN', () => {
  const list = buildIceServers({ TURN_URL: 'turn:t.example.com:3478', TURN_USER: 'u', TURN_PASS: 'p' }, quiet);
  assert.deepEqual(list, [
    { urls: 'stun:t.example.com:3478' },
    { urls: 'turn:t.example.com:3478', username: 'u', credential: 'p' },
  ]);
  const multi = buildIceServers({ TURN_URL: 'turn:a:3478?transport=udp, turn:a:3478?transport=tcp, turns:a:443?transport=tcp' }, quiet);
  assert.deepEqual(multi, [
    { urls: 'stun:a:3478' },
    { urls: ['turn:a:3478?transport=udp', 'turn:a:3478?transport=tcp', 'turns:a:443?transport=tcp'] },
  ]);
  // 没写端口时 STUN 补 3478；ICE_SERVERS 里已有的 STUN 不重复加
  assert.equal(stunFromTurn('turn:a'), 'stun:a:3478');
  assert.equal(stunFromTurn('turn:[::1]:3479'), 'stun:[::1]:3479');
  assert.equal(stunFromTurn('turns:a:443'), null);
  const dedup = buildIceServers({ ICE_SERVERS: '[{"urls":"stun:a:3478"}]', TURN_URL: 'turn:a:3478' }, quiet);
  assert.deepEqual(dedup, [{ urls: 'stun:a:3478' }, { urls: 'turn:a:3478' }]);
});

test('TURN_HOST 自动生成 stun:/turn:(udp,tcp)/turns: 地址', () => {
  const { iceServers, turn } = buildIceConfig({ TURN_HOST: 'relay.example.com', TURN_USER: 'u', TURN_PASS: 'p' }, quiet);
  assert.equal(turn, null);
  assert.deepEqual(iceServers, [
    { urls: 'stun:relay.example.com:3478' },
    {
      urls: [
        'turn:relay.example.com:3478?transport=udp',
        'turn:relay.example.com:3478?transport=tcp',
        'turns:relay.example.com:443?transport=tcp',
      ],
      username: 'u',
      credential: 'p',
    },
  ]);
  const noTls = buildIceConfig({ TURN_HOST: 'r', TURN_PORT: '3479', TURNS_PORT: '0' }, quiet);
  assert.deepEqual(noTls.iceServers.at(-1).urls, ['turn:r:3479?transport=udp', 'turn:r:3479?transport=tcp']);
  const tls5349 = buildIceConfig({ TURN_HOST: 'r', TURNS_PORT: '5349' }, quiet);
  assert.equal(tls5349.iceServers.at(-1).urls[2], 'turns:r:5349?transport=tcp');
});

test('TURN_SECRET：TURN 不进固定列表，按设备签发临时凭证', () => {
  const warns = [];
  const cfg = loadConfig({ TURN_HOST: 'r.example.com', TURN_SECRET: 's3cret', TURN_USER: 'old' }, { warn: (m) => warns.push(m) });
  assert.ok(warns.some((w) => /TURN_SECRET/.test(w)), '同时配静态账号应警告');
  assert.deepEqual(cfg.iceServers, [{ urls: 'stun:r.example.com:3478' }]);
  assert.equal(cfg.turn.secret, 's3cret');
  assert.equal(cfg.turn.ttl, DEFAULT_TURN_TTL);
  assert.equal(DEFAULT_TURN_TTL, 86400);
  assert.equal(loadConfig({ TURN_HOST: 'r', TURN_SECRET: 'x', TURN_TTL: '3600' }, quiet).turn.ttl, 3600);
  assert.equal(loadConfig({ TURN_HOST: 'r', TURN_SECRET: 'x', TURN_TTL: '5' }, quiet).turn.ttl, 600, 'TTL 下限 600 秒');
  // 没有 TURN 地址时 secret 被忽略
  assert.equal(loadConfig({ TURN_SECRET: 'x' }, quiet).turn, null);
});

test('turnCredential 符合 coturn REST API 算法', () => {
  const nowMs = 1_700_000_000_000;
  const c = turnCredential('s3cret', '123456789', 3600, nowMs);
  assert.equal(c.username, '1700003600:123456789');
  assert.equal(c.expiry, 1700003600);
  const expected = crypto.createHmac('sha1', 's3cret').update('1700003600:123456789').digest('base64');
  assert.equal(c.credential, expected);
  const r = iceServersFor([{ urls: 'stun:r:3478' }], { urls: ['turn:r:3478'], secret: 's3cret', ttl: 3600 }, '123456789', nowMs);
  assert.equal(r.iceTtl, 3600);
  assert.deepEqual(r.iceServers, [
    { urls: 'stun:r:3478' },
    { urls: ['turn:r:3478'], username: '1700003600:123456789', credential: expected },
  ]);
  const plain = iceServersFor([{ urls: 'stun:r:3478' }], null, '123456789', nowMs);
  assert.equal(plain.iceTtl, undefined);
  assert.deepEqual(plain.iceServers, [{ urls: 'stun:r:3478' }]);
});

test('loadConfig 默认值', () => {
  const c = loadConfig({}, quiet);
  assert.equal(c.port, 7788);
  assert.equal(c.host, '0.0.0.0');
  assert.equal(c.dataFile, path.resolve('./data/devices.json'));
  const c2 = loadConfig({ PORT: '9000', HOST: '127.0.0.1', DATA_FILE: '/tmp/x.json' }, quiet);
  assert.equal(c2.port, 9000);
  assert.equal(c2.host, '127.0.0.1');
  assert.equal(c2.dataFile, '/tmp/x.json');
});

test('滑动窗口限流', () => {
  const l = new SlidingWindowLimiter(3, 1000);
  assert.equal(l.hit('a', 0), true);
  assert.equal(l.hit('a', 10), true);
  assert.equal(l.hit('a', 20), true);
  assert.equal(l.hit('a', 30), false);
  assert.equal(l.hit('b', 30), true);
  assert.equal(l.hit('a', 1001), true);
  l.prune(5000);
  assert.equal(l.hits.size, 0);
});

test('loadConfig：MAX_TOTAL_SESSIONS / SERVER_FULL_MESSAGE', () => {
  const { loadConfig } = require('../lib/config');
  const quiet = { warn() {}, log() {}, info() {}, error() {} };
  assert.equal(loadConfig({}, quiet).maxTotalSessions, 0);
  const c = loadConfig({ MAX_TOTAL_SESSIONS: '20', SERVER_FULL_MESSAGE: '  满了  ' }, quiet);
  assert.equal(c.maxTotalSessions, 20);
  assert.equal(c.serverFullMessage, '满了');
});
