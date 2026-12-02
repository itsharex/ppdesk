'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { startServer, TestClient, newClient, httpGet, sleep } = require('./helpers');
const { DEFAULT_ICE_SERVERS } = require('../lib/config');

let server;
let clients;

async function client(extra, wsOpts) {
  const c = await newClient(extra, wsOpts);
  clients.push(c);
  return c;
}

function rawClient(wsOpts) {
  const c = new TestClient(wsOpts);
  clients.push(c);
  return c;
}

async function connectPair() {
  const ctrl = await client({ name: '控制端', platform: 'win' });
  const host = await client({ name: '被控端', platform: 'mac' });
  const connId = crypto.randomUUID();
  ctrl.send({ type: 'connect', targetId: host.id, connId });
  const inc = await host.next('incoming');
  return { ctrl, host, connId, inc };
}

describe('信令服务器', () => {
  beforeEach(async () => {
    clients = [];
    server = await startServer();
  });

  afterEach(async () => {
    for (const c of clients) if (!c.closed) c.ws.terminate();
    await server.close();
  });

  describe('register', () => {
    test('首次注册分配 9 位 ID 与 64 位 hex key，并返回 iceServers', async () => {
      const c = rawClient();
      const msg = await c.register();
      assert.match(msg.deviceId, /^[1-9]\d{8}$/);
      assert.match(msg.deviceKey, /^[0-9a-f]{64}$/);
      assert.deepEqual(msg.iceServers, DEFAULT_ICE_SERVERS);
    });

    test('多次注册 ID 不重复', async () => {
      const ids = new Set();
      for (let i = 0; i < 20; i++) {
        const c = await client();
        ids.add(c.id);
      }
      assert.equal(ids.size, 20);
    });

    test('带正确 id/key 重注册保持 ID，且持久化到 DATA_FILE（只存 key 的 sha256）', async () => {
      const a = await client();
      await a.close();
      const b = rawClient();
      const msg = await b.register({ deviceId: a.id, deviceKey: a.key });
      assert.equal(msg.deviceId, a.id);
      assert.equal(msg.deviceKey, a.key);

      await server.store.flush();
      const saved = JSON.parse(fs.readFileSync(server.dataFile, 'utf8'));
      const rec = saved.devices[a.id];
      assert.ok(rec, '设备应写入存档');
      assert.equal(rec.keyHash, crypto.createHash('sha256').update(a.key).digest('hex'));
      assert.ok(!JSON.stringify(saved).includes(a.key), '存档中不应出现明文 key');
    });

    test('服务器重启后用存档里的 id/key 仍能保持 ID', async () => {
      const a = await client();
      const dataFile = server.dataFile;
      for (const c of clients) c.ws.terminate();
      clients = [];
      await server.close();
      server = await startServer({ dataFile });
      const b = rawClient();
      const msg = await b.register({ deviceId: a.id, deviceKey: a.key });
      assert.equal(msg.deviceId, a.id);
    });

    test('错误 key 或不存在的 ID 分配新 ID', async () => {
      const a = await client();
      await a.close();
      const b = rawClient();
      const msg = await b.register({ deviceId: a.id, deviceKey: 'f'.repeat(64) });
      assert.notEqual(msg.deviceId, a.id);
      assert.notEqual(msg.deviceKey, a.key);

      const c = rawClient();
      const msg2 = await c.register({ deviceId: '123456789', deviceKey: 'abc' });
      assert.match(msg2.deviceId, /^[1-9]\d{8}$/);
      assert.notEqual(msg2.deviceId, '123456789');
    });

    test('同一 ID 新连接上线踢掉旧连接（先收 kicked 再被关闭），旧会话对端收到 bye peer-offline', async () => {
      const { ctrl, host, connId } = await connectPair();
      const host2 = rawClient();
      await host2.register({ deviceId: host.id, deviceKey: host.key });
      const kicked = await host.next('kicked');
      assert.deepEqual(kicked, { type: 'kicked' });
      await host.closedPromise;
      const bye = await ctrl.next('bye');
      assert.deepEqual(bye, { type: 'bye', connId, from: host.id, reason: 'peer-offline' });

      // 新连接正常可用
      const connId2 = crypto.randomUUID();
      ctrl.send({ type: 'connect', targetId: host.id, connId: connId2 });
      const inc = await host2.next('incoming');
      assert.equal(inc.connId, connId2);
      // 旧连接关闭不应让新连接下线
      ctrl.send({ type: 'presence', ids: [host.id] });
      const p = await ctrl.next('presence');
      assert.equal(p.online[host.id], true);
    });
  });

  describe('connect', () => {
    test('目标在线时转发 incoming（带控制端 ID、名称、平台）', async () => {
      const { ctrl, inc, connId } = await connectPair();
      assert.deepEqual(inc, { type: 'incoming', connId, from: ctrl.id, fromName: '控制端', fromPlatform: 'win' });
    });

    test('目标离线返回 offline，连接自己返回 self，参数非法返回 invalid', async () => {
      const a = await client();
      const b = await client();
      const bId = b.id;
      await b.close();
      await sleep(50);

      a.send({ type: 'connect', targetId: bId, connId: 'c1' });
      assert.deepEqual(await a.next('connect-error'), { type: 'connect-error', connId: 'c1', reason: 'offline' });

      a.send({ type: 'connect', targetId: a.id, connId: 'c2' });
      assert.equal((await a.next('connect-error')).reason, 'self');

      a.send({ type: 'connect', targetId: '12345', connId: 'c3' });
      assert.equal((await a.next('connect-error')).reason, 'invalid');

      a.send({ type: 'connect', targetId: a.id });
      assert.deepEqual(await a.next('connect-error'), { type: 'connect-error', connId: null, reason: 'invalid' });
    });

    test('目标 ID 允许带空格（3-3-3 格式）', async () => {
      const a = await client();
      const b = await client();
      const spaced = `${b.id.slice(0, 3)} ${b.id.slice(3, 6)} ${b.id.slice(6)}`;
      a.send({ type: 'connect', targetId: spaced, connId: 'sp1' });
      const inc = await b.next('incoming');
      assert.equal(inc.from, a.id);
    });

    test('重复 connId 返回 invalid', async () => {
      const { ctrl, host, connId } = await connectPair();
      ctrl.send({ type: 'connect', targetId: host.id, connId });
      assert.equal((await ctrl.next('connect-error')).reason, 'invalid');
    });

    test('每个控制端最多 5 个未完成会话，bye 后释放名额', async () => {
      const ctrl = await client();
      const host = await client();
      for (let i = 0; i < 5; i++) {
        ctrl.send({ type: 'connect', targetId: host.id, connId: 'p' + i });
        await host.next('incoming');
      }
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'p5' });
      assert.deepEqual(await ctrl.next('connect-error'), { type: 'connect-error', connId: 'p5', reason: 'rate-limited' });

      ctrl.send({ type: 'bye', connId: 'p0' });
      await host.next('bye');
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'p6' });
      assert.equal((await host.next('incoming')).connId, 'p6');
    });

    test('每 IP 每分钟最多 30 次 connect', async () => {
      const ctrl = await client();
      const host = await client();
      for (let i = 0; i < 30; i++) {
        // 每次立即 bye，避免触发「5 个未完成会话」限制
        ctrl.send({ type: 'connect', targetId: host.id, connId: 'r' + i });
        await host.next('incoming');
        ctrl.send({ type: 'bye', connId: 'r' + i });
        await host.next('bye');
      }
      // 同一 IP 的另一个设备也受限
      const other = await client();
      other.send({ type: 'connect', targetId: host.id, connId: 'r30' });
      assert.deepEqual(await other.next('connect-error'), { type: 'connect-error', connId: 'r30', reason: 'rate-limited' });
    });
  });

  describe('signal / bye', () => {
    test('会话两端可以互发 signal，原样转发并带 from', async () => {
      const { ctrl, host, connId } = await connectPair();
      const data = { kind: 'challenge', nonce: 'ab'.repeat(16), hostName: '被控端', hostPlatform: 'mac' };
      host.send({ type: 'signal', connId, data });
      assert.deepEqual(await ctrl.next('signal'), { type: 'signal', connId, from: host.id, data });

      const data2 = { kind: 'auth', proof: 'cd'.repeat(32) };
      ctrl.send({ type: 'signal', connId, data: data2 });
      assert.deepEqual(await host.next('signal'), { type: 'signal', connId, from: ctrl.id, data: data2 });
    });

    test('非会话成员不能发 signal，也收不到', async () => {
      const { ctrl, host, connId } = await connectPair();
      const intruder = await client();
      intruder.send({ type: 'signal', connId, data: { kind: 'offer', sdp: 'x' } });
      const err = await intruder.next('error');
      assert.equal(typeof err.message, 'string');
      intruder.send({ type: 'signal', connId: 'no-such-conn', data: {} });
      await intruder.next('error');
      await ctrl.none('signal');
      await host.none('signal');
    });

    test('bye 转发给另一端并删除会话，之后 signal 失败', async () => {
      const { ctrl, host, connId } = await connectPair();
      ctrl.send({ type: 'bye', connId, reason: 'user' });
      assert.deepEqual(await host.next('bye'), { type: 'bye', connId, from: ctrl.id, reason: 'user' });
      host.send({ type: 'signal', connId, data: { kind: 'ice' } });
      await host.next('error');
      await ctrl.none('signal');
      assert.equal(server.stats().sessions, 0);
    });

    test('被控端也能发 bye', async () => {
      const { ctrl, host, connId } = await connectPair();
      host.send({ type: 'bye', connId });
      assert.deepEqual(await ctrl.next('bye'), { type: 'bye', connId, from: host.id });
    });

    test('一端断线，另一端收到 bye peer-offline', async () => {
      const { ctrl, host, connId } = await connectPair();
      await ctrl.close();
      assert.deepEqual(await host.next('bye'), { type: 'bye', connId, from: ctrl.id, reason: 'peer-offline' });
      assert.equal(server.stats().sessions, 0);
    });

    test('被控端断线，控制端的多个会话都收到 bye', async () => {
      const { ctrl, host, connId } = await connectPair();
      const connId2 = crypto.randomUUID();
      ctrl.send({ type: 'connect', targetId: host.id, connId: connId2 });
      await host.next('incoming');
      host.ws.terminate();
      const b1 = await ctrl.next((m) => m.type === 'bye' && m.connId === connId);
      const b2 = await ctrl.next((m) => m.type === 'bye' && m.connId === connId2);
      assert.equal(b1.reason, 'peer-offline');
      assert.equal(b2.reason, 'peer-offline');
    });
  });

  describe('presence / rename / ping', () => {
    test('presence 返回在线状态，超过 200 个报错', async () => {
      const a = await client();
      const b = await client();
      const c = await client();
      const cId = c.id;
      await c.close();
      await sleep(50);
      a.send({ type: 'presence', ids: [b.id, cId, '999999999', 'bad'] });
      const p = await a.next('presence');
      assert.deepEqual(p, { type: 'presence', online: { [b.id]: true, [cId]: false, '999999999': false, bad: false } });

      a.send({ type: 'presence', ids: Array.from({ length: 201 }, (_, i) => String(100000000 + i)) });
      await a.next('error');
      a.send({ type: 'presence', ids: 'x' });
      await a.next('error');
    });

    test('rename 后 incoming 中显示新名字，并写入存档', async () => {
      const a = await client({ name: '旧名字' });
      const b = await client();
      a.send({ type: 'rename', name: '新名字' });
      a.send({ type: 'connect', targetId: b.id, connId: 'rn1' });
      assert.equal((await b.next('incoming')).fromName, '新名字');
      await server.store.flush();
      const saved = JSON.parse(fs.readFileSync(server.dataFile, 'utf8'));
      assert.equal(saved.devices[a.id].name, '新名字');
    });

    test('ping 回 pong（未注册也可以）', async () => {
      const c = rawClient();
      await c.open();
      c.send({ type: 'ping' });
      assert.deepEqual(await c.next('pong'), { type: 'pong' });
    });
  });

  describe('异常输入', () => {
    test('非法 JSON / 缺 type / 未知类型 回 error，连接保持', async () => {
      const c = await client();
      c.send('not json{');
      await c.next('error');
      c.send({ foo: 1 });
      await c.next('error');
      c.send({ type: 'whatever' });
      await c.next('error');
      c.send({ type: 'ping' });
      await c.next('pong');
    });

    test('未注册就发 connect/signal 回 error', async () => {
      const c = rawClient();
      await c.open();
      c.send({ type: 'connect', targetId: '123456789', connId: 'x' });
      const err = await c.next('error');
      assert.match(err.message, /注册/);
      c.send({ type: 'presence', ids: [] });
      await c.next('error');
    });

    test('单条超过 64KB 回 error，不转发', async () => {
      const { ctrl, host, connId } = await connectPair();
      ctrl.send({ type: 'signal', connId, data: { sdp: 'x'.repeat(70 * 1024) } });
      const err = await ctrl.next('error');
      assert.match(err.message, /64KB/);
      await host.none('signal');
      // 接近上限但未超过的消息正常转发
      ctrl.send({ type: 'signal', connId, data: { sdp: 'y'.repeat(60 * 1024) } });
      assert.equal((await host.next('signal')).data.sdp.length, 60 * 1024);
    });

    test('二进制帧回 error', async () => {
      const c = await client();
      c.ws.send(Buffer.from([1, 2, 3]));
      await c.next('error');
    });
  });

  describe('HTTP', () => {
    test('GET /health 返回 JSON 在线数', async () => {
      await client();
      await client();
      const res = await httpGet('/health');
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /application\/json/);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.equal(body.online, 2);
      assert.equal(body.sessions, 0);
    });

    test('未知路径 404', async () => {
      const res = await httpGet('/nope');
      assert.equal(res.status, 404);
    });
  });
});

describe('协议级心跳', () => {
  test('不回应 ws ping 的连接被断开，会话对端收到 bye', async () => {
    const srv = await startServer({ pingIntervalMs: 100, pingTimeoutMs: 300 });
    const list = [];
    try {
      const ctrl = await newClient({}, { autoPong: false });
      const host = await newClient();
      list.push(ctrl, host);
      ctrl.send({ type: 'connect', targetId: host.id, connId: 'hb1' });
      await host.next('incoming');
      const code = await Promise.race([ctrl.closedPromise, sleep(3000).then(() => 'timeout')]);
      assert.notEqual(code, 'timeout', '应被服务器断开');
      const bye = await host.next('bye');
      assert.equal(bye.reason, 'peer-offline');
      assert.equal(host.closed, false, '正常回应 ping 的连接应保持');
    } finally {
      for (const c of list) if (!c.closed) c.ws.terminate();
      await srv.close();
    }
  });
});
