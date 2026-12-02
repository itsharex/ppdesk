'use strict';

// TURN 临时凭证：registered 下发按设备签发的凭证，ice-refresh 续期
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, TestClient } = require('./helpers');

const SECRET = 'test-turn-secret';
const TTL = 3600;
let fakeNow = 1_700_000_000_000;
let server;

function expectCred(entry, deviceId, nowMs) {
  const expiry = Math.floor(nowMs / 1000) + TTL;
  assert.equal(entry.username, `${expiry}:${deviceId}`);
  assert.equal(entry.credential, crypto.createHmac('sha1', SECRET).update(entry.username).digest('base64'));
}

test('TURN_SECRET 临时凭证', async (t) => {
  server = await startServer({
    iceServers: [{ urls: 'stun:relay.example.com:3478' }],
    turn: { urls: ['turn:relay.example.com:3478?transport=udp', 'turns:relay.example.com:443?transport=tcp'], secret: SECRET, ttl: TTL },
    now: () => fakeNow,
  });

  await t.test('registered 下发 STUN + 按设备签发的 TURN 凭证和 iceTtl', async () => {
    const a = new TestClient();
    const reg = await a.register();
    assert.equal(reg.iceTtl, TTL);
    assert.equal(reg.iceServers.length, 2);
    assert.deepEqual(reg.iceServers[0], { urls: 'stun:relay.example.com:3478' });
    assert.deepEqual(reg.iceServers[1].urls, ['turn:relay.example.com:3478?transport=udp', 'turns:relay.example.com:443?transport=tcp']);
    expectCred(reg.iceServers[1], reg.deviceId, fakeNow);

    // 不同设备凭证不同
    const b = new TestClient();
    const regB = await b.register();
    assert.notEqual(regB.deviceId, reg.deviceId);
    assert.notEqual(regB.iceServers[1].credential, reg.iceServers[1].credential);
    expectCred(regB.iceServers[1], regB.deviceId, fakeNow);
    await a.close();
    await b.close();
  });

  await t.test('重连重新注册拿到新的（更晚过期的）凭证', async () => {
    const a = new TestClient();
    const r1 = await a.register();
    await a.close();
    fakeNow += 5 * 60 * 1000;
    const a2 = new TestClient();
    const r2 = await a2.register({ deviceId: r1.deviceId, deviceKey: r1.deviceKey });
    assert.equal(r2.deviceId, r1.deviceId);
    assert.notEqual(r2.iceServers[1].username, r1.iceServers[1].username);
    expectCred(r2.iceServers[1], r1.deviceId, fakeNow);
    await a2.close();
  });

  await t.test('ice-refresh 续期，频率受限，未注册不可用', async () => {
    const anon = new TestClient();
    await anon.open();
    anon.send({ type: 'ice-refresh' });
    const err = await anon.next('error');
    assert.match(err.message, /注册/);
    await anon.close();

    const a = new TestClient();
    const reg = await a.register();
    fakeNow += 30 * 60 * 1000;
    a.send({ type: 'ice-refresh' });
    const m = await a.next('ice-servers');
    assert.equal(m.iceTtl, TTL);
    expectCred(m.iceServers[1], reg.deviceId, fakeNow);
    a.send({ type: 'ice-refresh' });
    const err2 = await a.next('error');
    assert.match(err2.message, /频繁/);
    fakeNow += 61 * 1000;
    a.send({ type: 'ice-refresh' });
    const m2 = await a.next('ice-servers');
    expectCred(m2.iceServers[1], reg.deviceId, fakeNow);
    await a.close();
  });
});

test('静态 TURN_USER/TURN_PASS 原样下发，无 iceTtl', async () => {
  if (server) { await server.close(); server = null; }
  const ice = [{ urls: 'stun:r:3478' }, { urls: 'turn:r:3478', username: 'u', credential: 'p' }];
  server = await startServer({ iceServers: ice });
  const a = new TestClient();
  const reg = await a.register();
  assert.deepEqual(reg.iceServers, ice);
  assert.equal(reg.iceTtl, undefined);
  await a.close();
});

after(async () => {
  if (server) await server.close();
});
