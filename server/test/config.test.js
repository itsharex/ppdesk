'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildIceServers, loadConfig, DEFAULT_ICE_SERVERS } = require('../lib/config');
const { SlidingWindowLimiter } = require('../lib/rate-limit');

const quiet = { warn() {} };

test('默认 iceServers', () => {
  assert.deepEqual(buildIceServers({}, quiet), DEFAULT_ICE_SERVERS);
});

test('ICE_SERVERS 覆盖默认值，非法时回落默认值', () => {
  const custom = [{ urls: 'stun:example.com:3478' }];
  assert.deepEqual(buildIceServers({ ICE_SERVERS: JSON.stringify(custom) }, quiet), custom);
  assert.deepEqual(buildIceServers({ ICE_SERVERS: 'not json' }, quiet), DEFAULT_ICE_SERVERS);
  assert.deepEqual(buildIceServers({ ICE_SERVERS: '{"urls":"x"}' }, quiet), DEFAULT_ICE_SERVERS);
});

test('TURN_* 追加到 iceServers', () => {
  const list = buildIceServers({ TURN_URL: 'turn:t.example.com:3478', TURN_USER: 'u', TURN_PASS: 'p' }, quiet);
  assert.equal(list.length, DEFAULT_ICE_SERVERS.length + 1);
  assert.deepEqual(list.at(-1), { urls: 'turn:t.example.com:3478', username: 'u', credential: 'p' });
  const multi = buildIceServers({ TURN_URL: 'turn:a:3478, turns:a:5349' }, quiet);
  assert.deepEqual(multi.at(-1), { urls: ['turn:a:3478', 'turns:a:5349'] });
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
