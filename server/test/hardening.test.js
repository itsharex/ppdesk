'use strict';

// 安全加固相关：XFF 取值、注册限流、消息限速、已建立会话的计数与掉线宽限、设备清理
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, TestClient, newClient, sleep, tmpDataFile } = require('./helpers');
const { clientIp } = require('../lib/signal-server');

async function withServer(extra, fn) {
  const srv = await startServer(extra);
  const list = [];
  const mk = async (reg, wsOpts) => {
    const c = await newClient(reg, wsOpts);
    list.push(c);
    return c;
  };
  try {
    await fn(srv, mk, list);
  } finally {
    for (const c of list) if (!c.closed) c.ws.terminate();
    await srv.close();
  }
}

test('clientIp：只信任来自私网代理的 X-Forwarded-For，且取最后一跳', () => {
  const req = (remote, headers) => ({ socket: { remoteAddress: remote }, headers: headers || {} });
  assert.equal(clientIp(req('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }), true), '1.2.3.4');
  assert.equal(clientIp(req('::ffff:10.0.0.2', { 'x-forwarded-for': '1.2.3.4' }), true), '1.2.3.4');
  assert.equal(clientIp(req('8.8.8.8', { 'x-forwarded-for': '1.2.3.4' }), true), '8.8.8.8', '直连公网地址时忽略 XFF');
  assert.equal(clientIp(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' }), false), '127.0.0.1', '未开 TRUST_PROXY');
  assert.equal(clientIp(req('127.0.0.1', { 'x-real-ip': '5.5.5.5' }), true), '5.5.5.5');
});

test('每 IP 每小时新设备 ID 有上限；带正确 id/key 的老设备不受影响', async () => {
  await withServer({ newIdPerIpPerHour: 2 }, async (srv, mk) => {
    const a = await mk();
    await mk();
    const c = new TestClient();
    await c.open();
    c.send({ type: 'register', name: 'x', platform: 'mac', version: '1' });
    const err = await c.next('error');
    assert.match(err.message, /频繁/);
    await c.closedPromise;
    const again = await mk({ deviceId: a.id, deviceKey: a.key });
    assert.equal(again.id, a.id);
  });
});

test('同一连接最多注册 3 次', async () => {
  await withServer({}, async (srv, mk) => {
    const c = await mk();
    c.send({ type: 'register', deviceId: c.id, deviceKey: c.key, name: 'a', platform: 'mac', version: '1' });
    await c.next('registered');
    c.send({ type: 'register', deviceId: c.id, deviceKey: c.key, name: 'a', platform: 'mac', version: '1' });
    await c.next('registered');
    c.send({ type: 'register', deviceId: c.id, deviceKey: c.key, name: 'a', platform: 'mac', version: '1' });
    await c.next('error');
    await c.closedPromise;
  });
});

test('消息令牌桶：短时间发太多消息被断开', async () => {
  await withServer({ msgRatePerSec: 5, msgBurst: 10 }, async (srv, mk) => {
    const c = await mk();
    for (let i = 0; i < 30; i++) c.send({ type: 'ping' });
    const code = await Promise.race([c.closedPromise, sleep(2000).then(() => 'timeout')]);
    assert.equal(code, 4008);
  });
});

test('单 IP 连接数上限', async () => {
  await withServer({ maxConnPerIp: 2 }, async (srv, mk) => {
    await mk();
    await mk();
    const c = new TestClient();
    const code = await Promise.race([c.closedPromise, sleep(2000).then(() => 'timeout')]);
    assert.equal(code, 1013);
  });
});

test('被控端发 session-active 后会话不再计入「未完成会话」上限', async () => {
  await withServer({}, async (srv, mk) => {
    const ctrl = await mk();
    for (let i = 0; i < 6; i++) {
      const host = await mk();
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'act' + i });
      const inc = await host.next('incoming');
      host.send({ type: 'session-active', connId: inc.connId });
    }
    await sleep(100);
    const host7 = await mk();
    ctrl.send({ type: 'connect', targetId: host7.id, connId: 'act7' });
    await host7.next('incoming');
    await ctrl.none('connect-error');
  });
});

test('控制端不能自己标记 session-active', async () => {
  await withServer({}, async (srv, mk) => {
    const ctrl = await mk();
    for (let i = 0; i < 5; i++) {
      const host = await mk();
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'p' + i });
      await host.next('incoming');
      ctrl.send({ type: 'session-active', connId: 'p' + i });
    }
    const host6 = await mk();
    ctrl.send({ type: 'connect', targetId: host6.id, connId: 'p6' });
    const err = await ctrl.next('connect-error');
    assert.equal(err.reason, 'rate-limited');
  });
});

test('已建立会话：一端短暂掉线并在宽限期内重新上线，对端不会收到 bye', async () => {
  await withServer({ offlineGraceMs: 400 }, async (srv, mk) => {
    const ctrl = await mk();
    const host = await mk();
    ctrl.send({ type: 'connect', targetId: host.id, connId: 'g1' });
    await host.next('incoming');
    host.send({ type: 'session-active', connId: 'g1' });
    await sleep(50);
    host.ws.terminate();
    await sleep(100);
    const host2 = await mk({ deviceId: host.id, deviceKey: host.key });
    await sleep(500);
    await ctrl.none('bye');
    // 会话仍可用
    ctrl.send({ type: 'signal', connId: 'g1', data: { kind: 'x' } });
    const sig = await host2.next('signal');
    assert.equal(sig.connId, 'g1');
  });
});

test('已建立会话：服务器还没发现旧连接已死、同一设备就用新连接重新注册，对端不会收到 bye，会话由新连接接上', async () => {
  await withServer({ offlineGraceMs: 300 }, async (srv, mk) => {
    const ctrl = await mk();
    const host = await mk();
    ctrl.send({ type: 'connect', targetId: host.id, connId: 'k1' });
    await host.next('incoming');
    ctrl.send({ type: 'connect', targetId: host.id, connId: 'k2' });
    await host.next('incoming');
    host.send({ type: 'session-active', connId: 'k1' });
    await sleep(50);
    // 旧连接没断（服务器不知道它已死），新连接直接注册同一 ID
    const host2 = await mk({ deviceId: host.id, deviceKey: host.key });
    // 未建立的 k2 立即结束
    const bye = await ctrl.next('bye');
    assert.equal(bye.connId, 'k2');
    await sleep(500);
    await ctrl.none('bye');
    ctrl.send({ type: 'signal', connId: 'k1', data: { kind: 'x' } });
    const sig = await host2.next('signal');
    assert.equal(sig.connId, 'k1');
  });
});

test('已建立会话：掉线超过宽限期，对端收到 bye peer-offline；未建立的会话立即收到', async () => {
  await withServer({ offlineGraceMs: 300 }, async (srv, mk) => {
    const ctrl = await mk();
    const host = await mk();
    ctrl.send({ type: 'connect', targetId: host.id, connId: 'e1' });
    await host.next('incoming');
    ctrl.send({ type: 'connect', targetId: host.id, connId: 'e2' });
    await host.next('incoming');
    host.send({ type: 'session-active', connId: 'e1' });
    await sleep(50);
    host.ws.terminate();
    const first = await ctrl.next('bye', 200);
    assert.equal(first.connId, 'e2');
    const second = await ctrl.next('bye', 1000);
    assert.equal(second.connId, 'e1');
    assert.equal(second.reason, 'peer-offline');
  });
});

test('启动时清理超过 TTL 未上线的设备', async () => {
  const dataFile = tmpDataFile();
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  const old = Date.now() - 200 * 24 * 3600 * 1000;
  fs.writeFileSync(dataFile, JSON.stringify({
    version: 1,
    devices: {
      123456789: { keyHash: 'a'.repeat(64), lastSeenAt: old, createdAt: old },
      223456789: { keyHash: 'b'.repeat(64), lastSeenAt: Date.now(), createdAt: Date.now() },
    },
  }));
  await withServer({ dataFile, deviceTtlDays: 180 }, async (srv) => {
    assert.equal(srv.store.has('123456789'), false);
    assert.equal(srv.store.has('223456789'), true);
  });
});

test('整台服务器会话上限：满了返回 server-full（带提示文字），会话结束后又能连', async () => {
  const message = '官方免费服务器人数已满，请自建服务器';
  await withServer({ maxTotalSessions: 2, serverFullMessage: message }, async (srv, mk) => {
    const a = await mk();
    const b = await mk();
    const hosts = [await mk(), await mk(), await mk()];
    a.send({ type: 'connect', targetId: hosts[0].id, connId: 'full1' });
    await hosts[0].next('incoming');
    b.send({ type: 'connect', targetId: hosts[1].id, connId: 'full2' });
    await hosts[1].next('incoming');

    b.send({ type: 'connect', targetId: hosts[2].id, connId: 'full3' });
    const err = await b.next('connect-error');
    assert.equal(err.connId, 'full3');
    assert.equal(err.reason, 'server-full');
    assert.equal(err.message, message);
    await hosts[2].none('incoming');

    a.send({ type: 'bye', connId: 'full1' });
    await hosts[0].next('bye');
    b.send({ type: 'connect', targetId: hosts[2].id, connId: 'full4' });
    await hosts[2].next('incoming');
  });
});

test('默认不限整台服务器会话数', async () => {
  await withServer({}, async (srv, mk) => {
    const ctrl = await mk();
    for (let i = 0; i < 4; i++) {
      const host = await mk();
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'nolimit' + i });
      await host.next('incoming');
    }
    await ctrl.none('connect-error');
  });
});
