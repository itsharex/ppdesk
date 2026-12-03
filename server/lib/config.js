'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

// 默认不下发任何公共 STUN：Google STUN 在中国大陆不可达，会拖慢 ICE 收集；
// 同一局域网/本机直连不需要 STUN。公网部署请配置自己的 TURN（自动附带同地址的 STUN）。
const DEFAULT_ICE_SERVERS = [];
const DEFAULT_TURN_TTL = 24 * 3600; // TURN 临时凭证有效期（秒）
const MIN_TURN_TTL = 600;

function isValidIceServer(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  if (typeof s.urls === 'string') return s.urls.length > 0;
  if (Array.isArray(s.urls)) return s.urls.length > 0 && s.urls.every((u) => typeof u === 'string' && u.length > 0);
  return false;
}

function intEnv(value, def) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function urlsOf(server) {
  return Array.isArray(server.urls) ? server.urls : [server.urls];
}

/** 'turn:host:3478?transport=udp' → 'stun:host:3478'；turns:/非 turn 地址返回 null */
function stunFromTurn(url) {
  const m = /^turn:([^?]+)/i.exec(String(url).trim());
  if (!m) return null;
  let hostPort = m[1];
  // 没写端口时补默认 3478（IPv6 字面量形如 [::1] 或 [::1]:3478）
  if (!/(\]|^[^:\]]+):\d+$/.test(hostPort)) hostPort += ':3478';
  return 'stun:' + hostPort;
}

/**
 * 计算 TURN 地址列表：
 * - TURN_URL：逗号分隔的 turn:/turns: 地址，原样使用（兼容旧配置）
 * - 否则 TURN_HOST（域名）：自动生成 turn:H:3478?transport=udp、turn:H:3478?transport=tcp、
 *   turns:H:443?transport=tcp（TURN_PORT / TURNS_PORT 可改端口，TURNS_PORT=0 不生成 turns:）
 */
function buildTurnUrls(env) {
  const explicit = (env.TURN_URL || '').split(',').map((u) => u.trim()).filter(Boolean);
  if (explicit.length) return explicit;
  const host = (env.TURN_HOST || '').trim();
  if (!host) return [];
  const port = intEnv(env.TURN_PORT, 3478) || 3478;
  const tlsPort = env.TURNS_PORT === undefined || env.TURNS_PORT === '' ? 443 : intEnv(env.TURNS_PORT, 443);
  const urls = [`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`];
  if (tlsPort) urls.push(`turns:${host}:${tlsPort}?transport=tcp`);
  return urls;
}

/**
 * 根据环境变量计算 ICE 配置：
 * - ICE_SERVERS：JSON 数组，默认空；解析失败或格式不对时回落默认值并打印警告
 * - TURN_URL 或 TURN_HOST：配置了 TURN 时自动追加同主机同端口的 stun: 地址和 turn:/turns: 地址
 * - 凭证：TURN_SECRET（coturn use-auth-secret，按设备签发临时凭证，优先）或 TURN_USER/TURN_PASS（静态）
 * 返回 { iceServers: 固定下发部分, turn: null | { urls, secret, ttl } }（turn 非空时注册时按设备生成凭证）
 */
function buildIceConfig(env = process.env, log = console) {
  let list = DEFAULT_ICE_SERVERS.map((s) => ({ ...s }));
  const raw = env.ICE_SERVERS;
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every(isValidIceServer)) {
        list = parsed;
      } else {
        log.warn('[config] ICE_SERVERS 不是合法的 iceServers 数组，使用默认值');
      }
    } catch (err) {
      log.warn('[config] ICE_SERVERS 不是合法 JSON，使用默认值：' + err.message);
    }
  }
  const turnUrls = buildTurnUrls(env);
  if (!turnUrls.length) {
    if (env.TURN_SECRET) log.warn('[config] 设置了 TURN_SECRET 但没有 TURN_HOST / TURN_URL，忽略');
    return { iceServers: list, turn: null };
  }

  // 自动补 STUN（与 TURN 同主机同端口；coturn 默认同时提供 STUN），已存在的不重复加
  const existing = new Set(list.flatMap(urlsOf));
  const stuns = [];
  for (const u of turnUrls) {
    const s = stunFromTurn(u);
    if (s && !existing.has(s) && !stuns.includes(s)) stuns.push(s);
  }
  if (stuns.length) list = list.concat([{ urls: stuns.length === 1 ? stuns[0] : stuns }]);

  const urls = turnUrls.length === 1 ? turnUrls[0] : turnUrls;
  const secret = (env.TURN_SECRET || '').trim();
  if (secret) {
    if (env.TURN_USER || env.TURN_PASS) log.warn('[config] 同时设置了 TURN_SECRET 和 TURN_USER/TURN_PASS，使用 TURN_SECRET 临时凭证');
    const ttl = Math.max(MIN_TURN_TTL, intEnv(env.TURN_TTL, DEFAULT_TURN_TTL) || DEFAULT_TURN_TTL);
    return { iceServers: list, turn: { urls, secret, ttl } };
  }
  const turn = { urls };
  if (env.TURN_USER) turn.username = env.TURN_USER;
  if (env.TURN_PASS) turn.credential = env.TURN_PASS;
  return { iceServers: list.concat([turn]), turn: null };
}

/** 兼容旧接口：只返回固定下发的 iceServers（TURN_SECRET 方式的 TURN 不在其中） */
function buildIceServers(env = process.env, log = console) {
  return buildIceConfig(env, log).iceServers;
}

/**
 * TURN REST API 临时凭证（coturn use-auth-secret / static-auth-secret）：
 * username = 过期时间戳(秒):deviceId，credential = base64(HMAC-SHA1(secret, username))
 */
function turnCredential(secret, deviceId, ttlSec, nowMs = Date.now()) {
  const expiry = Math.floor(nowMs / 1000) + ttlSec;
  const username = `${expiry}:${deviceId}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, expiry };
}

/**
 * 给某台设备生成要下发的 iceServers。
 * 返回 { iceServers, iceTtl }：iceTtl 为临时凭证剩余秒数（静态配置时为 undefined）。
 */
function iceServersFor(iceServers, turn, deviceId, nowMs = Date.now()) {
  if (!turn || !turn.secret) return { iceServers, iceTtl: undefined };
  const { username, credential } = turnCredential(turn.secret, deviceId, turn.ttl, nowMs);
  return { iceServers: iceServers.concat([{ urls: turn.urls, username, credential }]), iceTtl: turn.ttl };
}

function loadConfig(env = process.env, log = console) {
  const ice = buildIceConfig(env, log);
  return {
    port: intEnv(env.PORT, 7788),
    host: env.HOST || '0.0.0.0',
    dataFile: path.resolve(env.DATA_FILE || './data/devices.json'),
    iceServers: ice.iceServers,
    turn: ice.turn,
    trustProxy: env.TRUST_PROXY === '1',
    newIdPerIpPerHour: intEnv(env.NEW_ID_PER_IP_PER_HOUR, 20),
    maxConnPerIp: intEnv(env.MAX_CONN_PER_IP, 200),
    maxConnections: intEnv(env.MAX_CONNECTIONS, 20000),
    deviceTtlDays: intEnv(env.DEVICE_TTL_DAYS, 180),
    maxTotalSessions: intEnv(env.MAX_TOTAL_SESSIONS, 0),
    serverFullMessage: (env.SERVER_FULL_MESSAGE || '').trim().slice(0, 300),
  };
}

module.exports = {
  DEFAULT_ICE_SERVERS,
  DEFAULT_TURN_TTL,
  buildIceServers,
  buildIceConfig,
  turnCredential,
  iceServersFor,
  stunFromTurn,
  loadConfig,
};
