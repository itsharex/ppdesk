'use strict';

const http = require('node:http');
const { WebSocketServer, WebSocket } = require('ws');
const { DeviceStore } = require('./device-store');
const { SlidingWindowLimiter } = require('./rate-limit');
const { DEFAULT_ICE_SERVERS } = require('./config');

const MAX_MESSAGE_BYTES = 64 * 1024; // 协议规定单条 ≤ 64KB
const HARD_MAX_PAYLOAD = 1024 * 1024; // 超过这个直接断开（ws 1009）
const MAX_PENDING_PER_CONTROLLER = 5;
const CONNECT_PER_IP_PER_MIN = 30;
const MAX_PRESENCE_IDS = 200;
const ID_RE = /^[1-9]\d{8}$/;
const PLATFORMS = new Set(['mac', 'win', 'linux']);
const noopLog = { log() {}, info() {}, warn() {}, error() {} };

function cleanStr(v, max, def = '') {
  if (typeof v !== 'string') return def;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return s || def;
}

/**
 * 创建信令服务器。
 * opts: { port, host, dataFile, iceServers, trustProxy, pingIntervalMs, pingTimeoutMs, log }
 * 返回 { start(): Promise<{port}>, close(): Promise<void>, stats(), httpServer, wss }
 */
function createSignalServer(opts = {}) {
  const log = opts.log === false ? noopLog : opts.log || console;
  const iceServers = opts.iceServers || DEFAULT_ICE_SERVERS;
  const pingIntervalMs = opts.pingIntervalMs || 30000;
  const pingTimeoutMs = opts.pingTimeoutMs || 60000;
  const trustProxy = !!opts.trustProxy;
  const store = new DeviceStore(opts.dataFile || './data/devices.json', log);
  const ipLimiter = new SlidingWindowLimiter(CONNECT_PER_IP_PER_MIN, 60 * 1000);
  const startedAt = Date.now();

  /** deviceId -> client */
  const online = new Map();
  /** connId -> { connId, a, b, createdAt } */
  const sessions = new Map();
  /** deviceId -> Set<connId> */
  const sessionsByDevice = new Map();
  const allClients = new Set();

  // ---------- HTTP ----------
  const httpServer = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/health') {
      const body = JSON.stringify(stats());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('易连远程 EasyDesk 信令服务器运行中\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const wss = new WebSocketServer({ server: httpServer, maxPayload: HARD_MAX_PAYLOAD });

  function stats() {
    return {
      ok: true,
      online: online.size,
      connections: allClients.size,
      sessions: sessions.size,
      devices: store.size,
      uptime: Math.round((Date.now() - startedAt) / 1000),
    };
  }

  // ---------- 工具 ----------
  function send(client, obj) {
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(obj));
    }
  }

  function sendError(client, message) {
    send(client, { type: 'error', message });
  }

  function addSession(s) {
    sessions.set(s.connId, s);
    for (const id of [s.a, s.b]) {
      let set = sessionsByDevice.get(id);
      if (!set) sessionsByDevice.set(id, (set = new Set()));
      set.add(s.connId);
    }
  }

  function removeSession(s) {
    sessions.delete(s.connId);
    for (const id of [s.a, s.b]) {
      const set = sessionsByDevice.get(id);
      if (set) {
        set.delete(s.connId);
        if (!set.size) sessionsByDevice.delete(id);
      }
    }
  }

  function pendingCountAsController(id) {
    const set = sessionsByDevice.get(id);
    if (!set) return 0;
    let n = 0;
    for (const connId of set) {
      const s = sessions.get(connId);
      if (s && s.a === id) n++;
    }
    return n;
  }

  /** 结束某设备的所有会话，给对端发 bye */
  function endSessionsOf(id, reason) {
    const set = sessionsByDevice.get(id);
    if (!set) return;
    for (const connId of [...set]) {
      const s = sessions.get(connId);
      if (!s) continue;
      removeSession(s);
      const other = s.a === id ? s.b : s.a;
      send(online.get(other), { type: 'bye', connId, from: id, reason });
    }
  }

  /** 让一个连接不再代表其设备 ID（断线、被踢、同连接重新注册时） */
  function detach(client) {
    const id = client.deviceId;
    if (!id) return;
    client.deviceId = null;
    if (online.get(id) === client) {
      online.delete(id);
      endSessionsOf(id, 'peer-offline');
      store.update(id, { lastSeenAt: Date.now() });
    }
  }

  // ---------- 消息处理 ----------
  function onRegister(client, msg) {
    const name = cleanStr(msg.name, 64, '未命名设备');
    const platform = PLATFORMS.has(msg.platform) ? msg.platform : 'unknown';
    const version = cleanStr(msg.version, 32, '');

    let deviceId = null;
    let deviceKey = null;
    if (typeof msg.deviceId === 'string' && ID_RE.test(msg.deviceId) && store.verify(msg.deviceId, msg.deviceKey)) {
      deviceId = msg.deviceId;
      deviceKey = msg.deviceKey;
      store.update(deviceId, { name, platform, version, lastSeenAt: Date.now() });
    } else {
      ({ deviceId, deviceKey } = store.create({ name, platform, version }));
      log.info(`[register] 新设备 ${deviceId}（${name} / ${platform}）`);
    }

    // 同一连接重复注册（换了 ID）：先释放旧身份
    if (client.deviceId && client.deviceId !== deviceId) detach(client);

    const old = online.get(deviceId);
    if (old && old !== client) {
      // 同一 ID 新连接上线：踢掉旧连接
      log.info(`[register] ${deviceId} 在新连接上线，踢掉旧连接`);
      send(old, { type: 'kicked' });
      detach(old);
      old.kicked = true;
      try { old.ws.close(4001, 'kicked'); } catch { old.ws.terminate(); }
    }

    client.deviceId = deviceId;
    client.name = name;
    client.platform = platform;
    client.version = version;
    online.set(deviceId, client);
    send(client, { type: 'registered', deviceId, deviceKey, iceServers });
  }

  function onConnect(client, msg) {
    const connId = typeof msg.connId === 'string' ? msg.connId : null;
    const fail = (reason) => send(client, { type: 'connect-error', connId, reason });

    if (!ipLimiter.hit(client.ip)) return fail('rate-limited');
    if (!connId || connId.length > 64 || !/^[\w.:-]+$/.test(connId) || sessions.has(connId)) return fail('invalid');
    const targetId = typeof msg.targetId === 'string' ? msg.targetId.replace(/\s+/g, '') : '';
    if (!ID_RE.test(targetId)) return fail('invalid');
    if (targetId === client.deviceId) return fail('self');
    const target = online.get(targetId);
    if (!target) return fail('offline');
    if (pendingCountAsController(client.deviceId) >= MAX_PENDING_PER_CONTROLLER) return fail('rate-limited');

    addSession({ connId, a: client.deviceId, b: targetId, createdAt: Date.now() });
    send(target, {
      type: 'incoming',
      connId,
      from: client.deviceId,
      fromName: client.name,
      fromPlatform: client.platform,
    });
  }

  /** 查找会话并确认发送者是会话一端，返回对端 ID；否则 null */
  function peerOf(client, connId) {
    if (typeof connId !== 'string') return null;
    const s = sessions.get(connId);
    if (!s) return null;
    if (s.a === client.deviceId) return { s, other: s.b };
    if (s.b === client.deviceId) return { s, other: s.a };
    return null;
  }

  function onSignal(client, msg) {
    const p = peerOf(client, msg.connId);
    if (!p) return sendError(client, '会话不存在或无权访问');
    if (msg.data === undefined) return sendError(client, 'signal 缺少 data');
    send(online.get(p.other), { type: 'signal', connId: msg.connId, from: client.deviceId, data: msg.data });
  }

  function onBye(client, msg) {
    const p = peerOf(client, msg.connId);
    if (!p) return; // 会话已结束，静默忽略（双方可能同时发 bye）
    removeSession(p.s);
    const out = { type: 'bye', connId: msg.connId, from: client.deviceId };
    const reason = cleanStr(msg.reason, 64, '');
    if (reason) out.reason = reason;
    send(online.get(p.other), out);
  }

  function onPresence(client, msg) {
    if (!Array.isArray(msg.ids)) return sendError(client, 'presence 需要 ids 数组');
    if (msg.ids.length > MAX_PRESENCE_IDS) return sendError(client, `presence 一次最多查询 ${MAX_PRESENCE_IDS} 个 ID`);
    const result = {};
    for (const id of msg.ids) {
      if (typeof id !== 'string') continue;
      result[id] = ID_RE.test(id) && online.has(id);
    }
    send(client, { type: 'presence', online: result });
  }

  function onRename(client, msg) {
    const name = cleanStr(msg.name, 64, '');
    if (!name) return sendError(client, '设备名不能为空');
    client.name = name;
    store.update(client.deviceId, { name });
  }

  function handleMessage(client, raw, isBinary) {
    if (isBinary) return sendError(client, '只接受 JSON 文本消息');
    const size = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw));
    if (size > MAX_MESSAGE_BYTES) return sendError(client, '消息过大（单条上限 64KB）');
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(client, '消息不是合法 JSON');
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
      return sendError(client, '消息缺少 type');
    }

    if (msg.type === 'ping') return send(client, { type: 'pong' });
    if (msg.type === 'register') return onRegister(client, msg);

    if (!client.deviceId) return sendError(client, '请先注册（register）');
    switch (msg.type) {
      case 'connect': return onConnect(client, msg);
      case 'signal': return onSignal(client, msg);
      case 'bye': return onBye(client, msg);
      case 'presence': return onPresence(client, msg);
      case 'rename': return onRename(client, msg);
      default: return sendError(client, '未知消息类型：' + msg.type.slice(0, 32));
    }
  }

  // ---------- 连接 ----------
  wss.on('connection', (ws, req) => {
    let ip = req.socket.remoteAddress || 'unknown';
    if (trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) ip = xff.split(',')[0].trim();
    }
    const client = { ws, ip, deviceId: null, name: '', platform: '', version: '', lastPongAt: Date.now(), kicked: false };
    allClients.add(client);

    ws.on('pong', () => { client.lastPongAt = Date.now(); });
    ws.on('message', (data, isBinary) => {
      client.lastPongAt = Date.now(); // 收到任何消息都说明对端活着
      try {
        handleMessage(client, data, isBinary);
      } catch (err) {
        log.error('[ws] 处理消息出错：' + (err && err.stack || err));
        sendError(client, '服务器内部错误');
      }
    });
    ws.on('close', () => {
      allClients.delete(client);
      detach(client);
    });
    ws.on('error', (err) => {
      log.warn('[ws] 连接错误：' + err.message);
    });
  });

  wss.on('error', (err) => log.error('[wss] ' + err.message));

  // ws 协议级心跳：定时 ping，超时未响应断开
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const client of allClients) {
      if (now - client.lastPongAt > pingTimeoutMs) {
        log.info(`[heartbeat] ${client.deviceId || client.ip} 无响应，断开`);
        client.ws.terminate();
        continue;
      }
      if (client.ws.readyState === WebSocket.OPEN) {
        try { client.ws.ping(); } catch { /* 忽略 */ }
      }
    }
    ipLimiter.prune(now);
  }, pingIntervalMs);
  if (heartbeat.unref) heartbeat.unref();

  function start() {
    return new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      httpServer.once('error', onErr);
      httpServer.listen(opts.port ?? 7788, opts.host || '0.0.0.0', () => {
        httpServer.off('error', onErr);
        resolve({ port: httpServer.address().port });
      });
    });
  }

  async function close() {
    clearInterval(heartbeat);
    for (const client of allClients) client.ws.terminate();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await store.flush();
  }

  return { start, close, stats, httpServer, wss, store };
}

module.exports = { createSignalServer, MAX_MESSAGE_BYTES, MAX_PENDING_PER_CONTROLLER, CONNECT_PER_IP_PER_MIN };
