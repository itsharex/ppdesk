'use strict';

const http = require('node:http');
const { WebSocketServer, WebSocket } = require('ws');
const { DeviceStore } = require('./device-store');
const { SlidingWindowLimiter } = require('./rate-limit');
const { DEFAULT_ICE_SERVERS, iceServersFor } = require('./config');

const MAX_MESSAGE_BYTES = 64 * 1024; // 协议规定单条 ≤ 64KB
const HARD_MAX_PAYLOAD = 1024 * 1024; // 超过这个直接断开（ws 1009）
const MAX_PENDING_PER_CONTROLLER = 5; // 每个控制端同时「未建立」的会话
const MAX_SESSIONS_PER_CONTROLLER = 20; // 每个控制端同时存在的会话（含已建立）
const CONNECT_PER_IP_PER_MIN = 30;
const NEW_ID_PER_IP_PER_HOUR = 20; // 每 IP 每小时最多分配的新设备 ID
const PRESENCE_PER_CONN_PER_MIN = 30;
const MAX_REGISTER_PER_CONN = 3;
const ICE_REFRESH_MIN_INTERVAL_MS = 60 * 1000; // ice-refresh 每连接每分钟最多 1 次
const MSG_RATE_PER_SEC = 50; // 每连接消息令牌桶：每秒补充
const MSG_BURST = 200; // 桶容量
const MAX_CONN_PER_IP = 200;
const MAX_CONNECTIONS = 20000;
const OFFLINE_GRACE_MS = 30 * 1000; // 已建立会话的一端掉线后，等这么久没回来才通知另一端
const DEVICE_TTL_DAYS = 180; // 超过这么久没上线的设备记录会被清理
const MAX_PRESENCE_IDS = 200;
const ID_RE = /^[1-9]\d{8}$/;
const PLATFORMS = new Set(['mac', 'win', 'linux']);
const noopLog = { log() {}, info() {}, warn() {}, error() {} };

/** 回环 / 私有网段地址（反向代理通常在这些地址上） */
function isPrivateAddr(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '').toLowerCase();
  if (a === '::1' || /^127\./.test(a)) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^169\.254\./.test(a)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(a) || /^fe80:/.test(a)) return true;
  return false;
}

/**
 * 取客户端真实 IP。只有直连方是回环/私网地址（即我们自己的反向代理）时才读 X-Forwarded-For，
 * 并取最后一个地址（最近一跳代理追加的那个）；第一个值是客户端自己填的，可以伪造。
 */
function clientIp(req, trustProxy) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!trustProxy || !isPrivateAddr(remote)) return remote;
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  return remote;
}

function cleanStr(v, max, def = '') {
  if (typeof v !== 'string') return def;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return s || def;
}

/**
 * 创建信令服务器。
 * opts: { port, host, dataFile, iceServers, turn, trustProxy, pingIntervalMs, pingTimeoutMs, log }
 *   turn: null | { urls, secret, ttl } —— 设置后注册时按设备签发 TURN 临时凭证（coturn use-auth-secret）
 * 返回 { start(): Promise<{port}>, close(): Promise<void>, stats(), httpServer, wss }
 */
function createSignalServer(opts = {}) {
  const log = opts.log === false ? noopLog : opts.log || console;
  const iceServers = opts.iceServers || DEFAULT_ICE_SERVERS;
  const turn = opts.turn && opts.turn.secret ? opts.turn : null;
  const clock = opts.now || Date.now;
  const pingIntervalMs = opts.pingIntervalMs || 30000;
  const pingTimeoutMs = opts.pingTimeoutMs || 60000;
  const trustProxy = !!opts.trustProxy;
  const limits = {
    newIdPerIpPerHour: opts.newIdPerIpPerHour ?? NEW_ID_PER_IP_PER_HOUR,
    maxConnPerIp: opts.maxConnPerIp ?? MAX_CONN_PER_IP,
    maxConnections: opts.maxConnections ?? MAX_CONNECTIONS,
    msgRate: opts.msgRatePerSec ?? MSG_RATE_PER_SEC,
    msgBurst: opts.msgBurst ?? MSG_BURST,
    offlineGraceMs: opts.offlineGraceMs ?? OFFLINE_GRACE_MS,
    deviceTtlDays: opts.deviceTtlDays ?? DEVICE_TTL_DAYS,
    // 整台服务器同时存在的远程会话上限（含未建立的；0 = 不限）。公共免费服务器用它控制中转流量费
    maxTotalSessions: opts.maxTotalSessions ?? 0,
    serverFullMessage: opts.serverFullMessage || '',
  };
  const store = new DeviceStore(opts.dataFile || './data/devices.json', log);
  const ipLimiter = new SlidingWindowLimiter(CONNECT_PER_IP_PER_MIN, 60 * 1000);
  const newIdLimiter = new SlidingWindowLimiter(limits.newIdPerIpPerHour, 60 * 60 * 1000);
  /** ip -> 当前连接数 */
  const connPerIp = new Map();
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
      res.end('PP远程 PPDesk 信令服务器运行中\n');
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
    if (s.graceTimer) clearTimeout(s.graceTimer);
    s.graceTimer = null;
    sessions.delete(s.connId);
    for (const id of [s.a, s.b]) {
      const set = sessionsByDevice.get(id);
      if (set) {
        set.delete(s.connId);
        if (!set.size) sessionsByDevice.delete(id);
      }
    }
  }

  /** 控制端的会话数：{pending: 未建立, total: 全部} */
  function sessionCountAsController(id) {
    const set = sessionsByDevice.get(id);
    const out = { pending: 0, total: 0 };
    if (!set) return out;
    for (const connId of set) {
      const s = sessions.get(connId);
      if (s && s.a === id) {
        out.total++;
        if (!s.established) out.pending++;
      }
    }
    return out;
  }

  function endSession(s, fromId, reason) {
    removeSession(s);
    const other = s.a === fromId ? s.b : s.a;
    send(online.get(other), { type: 'bye', connId: s.connId, from: fromId, reason });
  }

  /**
   * 结束某设备的所有会话，给对端发 bye。
   * graceful=true 时，已建立的会话（WebRTC 点对点，不依赖信令）先保留 OFFLINE_GRACE_MS，
   * 期间同一 ID 重新上线就继续，否则再通知对端。
   */
  function endSessionsOf(id, reason, graceful) {
    const set = sessionsByDevice.get(id);
    if (!set) return;
    for (const connId of [...set]) {
      const s = sessions.get(connId);
      if (!s) continue;
      if (graceful && s.established && limits.offlineGraceMs > 0) {
        if (s.graceTimer) continue;
        s.graceTimer = setTimeout(() => {
          s.graceTimer = null;
          if (sessions.get(connId) === s && !online.has(id)) endSession(s, id, reason);
        }, limits.offlineGraceMs);
        if (s.graceTimer.unref) s.graceTimer.unref();
        continue;
      }
      endSession(s, id, reason);
    }
  }

  /** 设备重新上线：取消它名下会话的掉线宽限计时 */
  function resumeSessionsOf(id) {
    const set = sessionsByDevice.get(id);
    if (!set) return;
    for (const connId of set) {
      const s = sessions.get(connId);
      if (s && s.graceTimer) {
        clearTimeout(s.graceTimer);
        s.graceTimer = null;
      }
    }
  }

  /** 让一个连接不再代表其设备 ID（断线、被踢、同连接重新注册时） */
  function detach(client, graceful) {
    const id = client.deviceId;
    if (!id) return;
    client.deviceId = null;
    if (online.get(id) === client) {
      online.delete(id);
      endSessionsOf(id, 'peer-offline', graceful);
      store.update(id, { lastSeenAt: Date.now() });
    }
  }

  // ---------- 消息处理 ----------
  function onRegister(client, msg) {
    client.registers = (client.registers || 0) + 1;
    if (client.registers > MAX_REGISTER_PER_CONN) {
      sendError(client, '注册次数过多');
      try { client.ws.close(4008, 'too many registers'); } catch { client.ws.terminate(); }
      return;
    }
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
      if (!newIdLimiter.hit(client.ip)) {
        sendError(client, '新设备注册过于频繁，请稍后再试');
        try { client.ws.close(4029, 'rate limited'); } catch { client.ws.terminate(); }
        return;
      }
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
      // 已建立的会话（点对点，不依赖信令）按掉线宽限处理、随即被新连接接上（resumeSessionsOf），不给对端发 bye：
      // 断网 10 秒左右时，服务器常常还没发现旧连接已死，设备就用新连接重新注册了；以前这里直接结束会话，
      // 点对点其实已经恢复的会话被对端当成「对方下线」结束（S5 断网测试 5 次中 1 次）。
      // 真是另一个进程顶替了这个 ID 时，旧会话的对端会因点对点断开自己结束，并发 bye 清掉记录。
      detach(old, true);
      old.kicked = true;
      try { old.ws.close(4001, 'kicked'); } catch { old.ws.terminate(); }
    }

    client.deviceId = deviceId;
    client.name = name;
    client.platform = platform;
    client.version = version;
    online.set(deviceId, client);
    resumeSessionsOf(deviceId);
    send(client, { type: 'registered', deviceId, deviceKey, ...iceFor(deviceId) });
  }

  /** 该设备要下发的 { iceServers, iceTtl? }（TURN_SECRET 方式每次都签发新的临时凭证） */
  function iceFor(deviceId) {
    const r = iceServersFor(iceServers, turn, deviceId, clock());
    return r.iceTtl ? { iceServers: r.iceServers, iceTtl: r.iceTtl } : { iceServers: r.iceServers };
  }

  /** 客户端在临时凭证过半时请求续期 */
  function onIceRefresh(client) {
    const t = clock();
    if (client.lastIceRefresh && t - client.lastIceRefresh < ICE_REFRESH_MIN_INTERVAL_MS) {
      return sendError(client, 'ice-refresh 过于频繁');
    }
    client.lastIceRefresh = t;
    send(client, { type: 'ice-servers', ...iceFor(client.deviceId) });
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
    if (limits.maxTotalSessions > 0 && sessions.size >= limits.maxTotalSessions) {
      log.warn(`[connect] 服务器会话已满（${sessions.size}/${limits.maxTotalSessions}），拒绝 ${client.deviceId}`);
      const out = { type: 'connect-error', connId, reason: 'server-full' };
      if (limits.serverFullMessage) out.message = limits.serverFullMessage;
      return send(client, out);
    }
    const count = sessionCountAsController(client.deviceId);
    if (count.total >= MAX_SESSIONS_PER_CONTROLLER) return fail('too-many-sessions');
    if (count.pending >= MAX_PENDING_PER_CONTROLLER) return fail('rate-limited');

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

  /** 被控端验证通过后告知：会话已建立（不再计入未完成会话上限，掉线时有宽限期） */
  function onSessionActive(client, msg) {
    const p = peerOf(client, msg.connId);
    if (!p || p.s.b !== client.deviceId) return; // 只有被控端能标记
    p.s.established = true;
  }

  function onPresence(client, msg) {
    if (!client.presenceLimiter) client.presenceLimiter = new SlidingWindowLimiter(PRESENCE_PER_CONN_PER_MIN, 60 * 1000);
    if (!client.presenceLimiter.hit('p')) return sendError(client, 'presence 查询过于频繁');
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
      case 'session-active': return onSessionActive(client, msg);
      case 'rename': return onRename(client, msg);
      case 'ice-refresh': return onIceRefresh(client);
      default: return sendError(client, '未知消息类型：' + msg.type.slice(0, 32));
    }
  }

  // ---------- 连接 ----------
  wss.on('connection', (ws, req) => {
    const ip = clientIp(req, trustProxy);
    const ipCount = connPerIp.get(ip) || 0;
    if (allClients.size >= limits.maxConnections || ipCount >= limits.maxConnPerIp) {
      try { ws.close(1013, 'too many connections'); } catch { ws.terminate(); }
      return;
    }
    connPerIp.set(ip, ipCount + 1);
    const client = {
      ws, ip, deviceId: null, name: '', platform: '', version: '', lastPongAt: Date.now(), kicked: false,
      tokens: limits.msgBurst, tokensAt: Date.now(),
    };
    allClients.add(client);

    ws.on('pong', () => { client.lastPongAt = Date.now(); });
    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      client.lastPongAt = now; // 收到任何消息都说明对端活着
      // 令牌桶限速：超出就断开
      client.tokens = Math.min(limits.msgBurst, client.tokens + ((now - client.tokensAt) / 1000) * limits.msgRate);
      client.tokensAt = now;
      if (client.tokens < 1) {
        log.warn(`[ws] ${client.deviceId || client.ip} 消息过于频繁，断开`);
        try { ws.close(4008, 'rate limited'); } catch { ws.terminate(); }
        return;
      }
      client.tokens -= 1;
      try {
        handleMessage(client, data, isBinary);
      } catch (err) {
        log.error('[ws] 处理消息出错：' + (err && err.stack || err));
        sendError(client, '服务器内部错误');
      }
    });
    ws.on('close', () => {
      allClients.delete(client);
      const n = (connPerIp.get(ip) || 1) - 1;
      if (n > 0) connPerIp.set(ip, n);
      else connPerIp.delete(ip);
      detach(client, !client.kicked);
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
    newIdLimiter.prune(now);
  }, pingIntervalMs);
  if (heartbeat.unref) heartbeat.unref();

  // 定期清理长期不上线的设备记录（防止 devices.json 无限增长）
  function pruneDevices() {
    if (!limits.deviceTtlDays) return;
    const removed = store.prune(limits.deviceTtlDays * 24 * 3600 * 1000, (id) => online.has(id));
    if (removed) log.info(`[store] 清理了 ${removed} 个超过 ${limits.deviceTtlDays} 天未上线的设备`);
  }
  pruneDevices();
  const pruneTimer = setInterval(pruneDevices, 24 * 3600 * 1000);
  if (pruneTimer.unref) pruneTimer.unref();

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
    clearInterval(pruneTimer);
    for (const s of sessions.values()) if (s.graceTimer) clearTimeout(s.graceTimer);
    for (const client of allClients) client.ws.terminate();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await store.flush();
  }

  return { start, close, stats, httpServer, wss, store };
}

module.exports = { createSignalServer, clientIp, isPrivateAddr, MAX_MESSAGE_BYTES, MAX_PENDING_PER_CONTROLLER, CONNECT_PER_IP_PER_MIN };
