'use strict';

const path = require('node:path');

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.qq.com:3478' },
];

function isValidIceServer(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  if (typeof s.urls === 'string') return s.urls.length > 0;
  if (Array.isArray(s.urls)) return s.urls.length > 0 && s.urls.every((u) => typeof u === 'string' && u.length > 0);
  return false;
}

/**
 * 根据环境变量计算 iceServers：
 * - ICE_SERVERS：JSON 数组，解析失败或格式不对时回落默认值并打印警告
 * - TURN_URL / TURN_USER / TURN_PASS：可选，追加一个 TURN 服务器（TURN_URL 可用逗号分隔多个地址）
 */
function buildIceServers(env = process.env, log = console) {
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
  const turnUrl = (env.TURN_URL || '').trim();
  if (turnUrl) {
    const urls = turnUrl.split(',').map((u) => u.trim()).filter(Boolean);
    const turn = { urls: urls.length === 1 ? urls[0] : urls };
    if (env.TURN_USER) turn.username = env.TURN_USER;
    if (env.TURN_PASS) turn.credential = env.TURN_PASS;
    list = list.concat([turn]);
  }
  return list;
}

function intEnv(value, def) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function loadConfig(env = process.env, log = console) {
  return {
    port: intEnv(env.PORT, 7788),
    host: env.HOST || '0.0.0.0',
    dataFile: path.resolve(env.DATA_FILE || './data/devices.json'),
    iceServers: buildIceServers(env, log),
    trustProxy: env.TRUST_PROXY === '1',
    newIdPerIpPerHour: intEnv(env.NEW_ID_PER_IP_PER_HOUR, 20),
    maxConnPerIp: intEnv(env.MAX_CONN_PER_IP, 200),
    maxConnections: intEnv(env.MAX_CONNECTIONS, 20000),
    deviceTtlDays: intEnv(env.DEVICE_TTL_DAYS, 180),
  };
}

module.exports = { DEFAULT_ICE_SERVERS, buildIceServers, loadConfig };
