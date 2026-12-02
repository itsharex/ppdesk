#!/usr/bin/env node
// PP远程 PPDesk 部署自检：信令 wss + TURN（UDP/TCP/TLS 连通性、STUN 映射地址、用临时凭证真实申请中转）
// 用法：node deploy/check.mjs wss://ppdesk.example.com
// 需要 Node 22+（自带 WebSocket），不依赖任何 npm 包。
// 注意：自检会向信令服务器注册一个临时设备 ID 来拿 TURN 临时凭证（长期不上线会被自动清理）。
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

const COOKIE = 0x2112a442;
const results = [];
const ok = (name, detail = '') => { results.push([true, name]); console.log(`  ✔ ${name}${detail ? '  ' + detail : ''}`); };
const bad = (name, detail = '') => { results.push([false, name]); console.log(`  ✘ ${name}${detail ? '  ' + detail : ''}`); };

function usage() {
  console.log('用法：node deploy/check.mjs wss://你的域名[:端口]');
  process.exit(2);
}

// ---------------------------------------------------------------- STUN/TURN 报文

function attr(type, value) {
  const pad = (4 - (value.length % 4)) % 4;
  const b = Buffer.alloc(4 + value.length + pad);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(value.length, 2);
  value.copy(b, 4);
  return b;
}

/** 生成 STUN 报文；key 不为空时追加 MESSAGE-INTEGRITY 与 FINGERPRINT */
function buildMsg(type, attrs, key) {
  const tid = crypto.randomBytes(12);
  let body = Buffer.concat(attrs);
  const header = (len) => {
    const h = Buffer.alloc(20);
    h.writeUInt16BE(type, 0);
    h.writeUInt16BE(len, 2);
    h.writeUInt32BE(COOKIE, 4);
    tid.copy(h, 8);
    return h;
  };
  if (key) {
    const mac = crypto.createHmac('sha1', key).update(Buffer.concat([header(body.length + 24), body])).digest();
    body = Buffer.concat([body, attr(0x0008, mac)]);
  }
  const crcInput = Buffer.concat([header(body.length + 8), body]);
  const fp = Buffer.alloc(4);
  fp.writeUInt32BE((crc32(crcInput) ^ 0x5354554e) >>> 0, 0);
  body = Buffer.concat([body, attr(0x8028, fp)]);
  return { buf: Buffer.concat([header(body.length), body]), tid };
}

let CRC_TABLE;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function parseMsg(buf) {
  if (buf.length < 20 || buf.readUInt32BE(4) !== COOKIE) return null;
  const type = buf.readUInt16BE(0);
  const len = buf.readUInt16BE(2);
  const attrs = {};
  let off = 20;
  while (off + 4 <= 20 + len && off + 4 <= buf.length) {
    const t = buf.readUInt16BE(off);
    const l = buf.readUInt16BE(off + 2);
    attrs[t] = buf.subarray(off + 4, off + 4 + l);
    off += 4 + l + ((4 - (l % 4)) % 4);
  }
  return { type, tid: buf.subarray(8, 20), attrs };
}

function xorAddr(v) {
  if (!v || v.length < 8) return null;
  const port = v.readUInt16BE(2) ^ (COOKIE >>> 16);
  if (v[1] !== 1) return `IPv6:${port}`;
  const ip = [0, 1, 2, 3].map((i) => v[4 + i] ^ ((COOKIE >>> (24 - 8 * i)) & 0xff)).join('.');
  return `${ip}:${port}`;
}

function errorCode(v) {
  if (!v || v.length < 4) return null;
  return { code: (v[2] & 0x7) * 100 + v[3], reason: v.subarray(4).toString('utf8') };
}

/** UDP 收发一个请求（重传 3 次） */
// TURN 的 nonce 绑定在客户端的「IP:端口」上，同一次申请的多条请求必须走同一个 UDP 端口，所以可以传入共用的 socket
function udpRequest(host, port, buf, tid, shared) {
  return new Promise((resolve, reject) => {
    const sock = shared || dgram.createSocket('udp4');
    let tries = 0;
    let timer;
    const onMsg = (m) => {
      const msg = parseMsg(m);
      if (msg && msg.tid.equals(tid)) done(null, msg);
    };
    const onErr = (e) => done(e);
    const done = (err, msg) => {
      clearTimeout(timer);
      sock.off('message', onMsg);
      sock.off('error', onErr);
      if (!shared) sock.close();
      err ? reject(err) : resolve(msg);
    };
    sock.on('message', onMsg);
    sock.on('error', onErr);
    const send = () => {
      if (tries++ >= 3) return done(new Error('UDP 无响应（检查安全组是否放行 UDP 端口）'));
      sock.send(buf, port, host);
      timer = setTimeout(send, 1500);
    };
    send();
  });
}

// ---------------------------------------------------------------- 检查项

async function checkHealth(u) {
  const httpUrl = (u.protocol === 'wss:' ? 'https://' : 'http://') + u.host + '/health';
  try {
    const r = await fetch(httpUrl, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (r.ok && j.ok) ok('信令 HTTPS 健康检查', `${httpUrl} → 在线 ${j.online} 台`);
    else bad('信令 HTTPS 健康检查', `HTTP ${r.status}`);
  } catch (e) {
    bad('信令 HTTPS 健康检查', `${httpUrl}：${e.cause?.code || e.message}`);
  }
}

function register(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('15 秒内没有收到 registered')); }, 15000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'register', name: 'deploy-check', platform: 'linux', version: 'check' })));
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'registered') { clearTimeout(t); ws.close(); resolve(m); }
      if (m.type === 'error') { clearTimeout(t); ws.close(); reject(new Error(m.message)); }
    });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('WebSocket 连接失败')); });
  });
}

function parseIceUrl(s) {
  const m = /^(stuns?|turns?):(\[[^\]]+\]|[^:?]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i.exec(s);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  return {
    url: s,
    scheme,
    host: m[2].replace(/^\[|\]$/g, ''),
    port: Number(m[3] || (scheme === 'turns' || scheme === 'stuns' ? 5349 : 3478)),
    transport: (m[4] || (scheme === 'turns' ? 'tcp' : 'udp')).toLowerCase(),
  };
}

async function checkStun(e) {
  try {
    const { buf, tid } = buildMsg(0x0001, []);
    const r = await udpRequest(e.host, e.port, buf, tid);
    ok(`STUN ${e.url}`, `本机公网地址 ${xorAddr(r.attrs[0x0020]) || '?'}`);
  } catch (err) {
    bad(`STUN ${e.url}`, err.message);
  }
}

/** 用临时凭证真正申请一次 UDP 中转（验证 TURN_SECRET 与 coturn 一致），然后立即释放 */
async function checkAllocate(e, username, password) {
  const name = `TURN 中转申请（UDP ${e.host}:${e.port}）`;
  const sock = dgram.createSocket('udp4');
  try {
    const req1 = buildMsg(0x0003, [attr(0x0019, Buffer.from([17, 0, 0, 0]))]);
    const r1 = await udpRequest(e.host, e.port, req1.buf, req1.tid, sock);
    const err1 = errorCode(r1.attrs[0x0009]);
    if (!err1 || err1.code !== 401) return bad(name, `预期 401 质询，收到 ${err1 ? err1.code + ' ' + err1.reason : '0x' + r1.type.toString(16)}`);
    const realm = r1.attrs[0x0014];
    const nonce = r1.attrs[0x0015];
    const key = crypto.createHash('md5').update(`${username}:${realm.toString('utf8')}:${password}`).digest();
    const authAttrs = [attr(0x0006, Buffer.from(username)), attr(0x0014, realm), attr(0x0015, nonce)];
    const req2 = buildMsg(0x0003, [attr(0x0019, Buffer.from([17, 0, 0, 0])), ...authAttrs], key);
    const r2 = await udpRequest(e.host, e.port, req2.buf, req2.tid, sock);
    if (r2.type !== 0x0103) {
      const err2 = errorCode(r2.attrs[0x0009]);
      const hint = err2 && err2.code === 401 ? '（凭证被拒：检查信令和 coturn 的 TURN_SECRET 是否一致、服务器时间是否准确）' : '';
      return bad(name, `${err2 ? err2.code + ' ' + err2.reason : '0x' + r2.type.toString(16)}${hint}`);
    }
    ok(name, `中转地址 ${xorAddr(r2.attrs[0x0016]) || '?'}`);
    // 释放（Refresh lifetime=0），失败无所谓，10 分钟后自动过期
    const lt = Buffer.alloc(4);
    const rel = buildMsg(0x0004, [attr(0x000d, lt), ...authAttrs], key);
    await udpRequest(e.host, e.port, rel.buf, rel.tid, sock).catch(() => {});
  } catch (err) {
    bad(name, err.message);
  } finally {
    sock.close();
  }
}

function checkTcp(e) {
  return new Promise((resolve) => {
    const s = net.connect({ host: e.host, port: e.port, timeout: 6000 });
    s.on('connect', () => { ok(`TCP ${e.url}`, '端口可连'); s.destroy(); resolve(); });
    s.on('timeout', () => { bad(`TCP ${e.url}`, '连接超时（检查安全组/防火墙）'); s.destroy(); resolve(); });
    s.on('error', (err) => { bad(`TCP ${e.url}`, err.code || err.message); resolve(); });
  });
}

function checkTls(e) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: e.host, port: e.port, servername: e.host, timeout: 8000 });
    s.on('secureConnect', () => {
      const c = s.getPeerCertificate();
      ok(`TLS ${e.url}`, `证书有效，到期 ${c.valid_to}`);
      s.destroy();
      resolve();
    });
    s.on('timeout', () => { bad(`TLS ${e.url}`, '连接超时'); s.destroy(); resolve(); });
    s.on('error', (err) => { bad(`TLS ${e.url}`, err.code || err.message); resolve(); });
  });
}

// ---------------------------------------------------------------- main

const target = process.argv[2];
if (!target || !/^wss?:\/\//i.test(target)) usage();
const u = new URL(target);
console.log(`PP远程部署自检：${target}\n`);
if (u.protocol !== 'wss:') console.log('  ! 使用的是 ws:// 明文连接，公网部署建议 wss://\n');

await checkHealth(u);

let reg = null;
try {
  reg = await register(target);
  ok('信令注册', `临时设备 ID ${reg.deviceId}`);
} catch (e) {
  bad('信令注册', e.message);
}

if (reg) {
  const servers = Array.isArray(reg.iceServers) ? reg.iceServers : [];
  if (!servers.length) bad('iceServers', '服务器没有下发 STUN/TURN（只能局域网直连），请设置 TURN_HOST + TURN_SECRET');
  else ok('iceServers', reg.iceTtl ? `TURN 临时凭证，有效期 ${reg.iceTtl} 秒` : '静态凭证');
  const turnCred = servers.find((s) => s.username && s.credential);
  for (const s of servers) {
    for (const raw of [].concat(s.urls)) {
      const e = parseIceUrl(raw);
      if (!e) { bad(`地址格式 ${raw}`); continue; }
      if (e.scheme === 'stun') await checkStun(e);
      else if (e.scheme === 'turn' && e.transport === 'udp') {
        if (s.username) await checkAllocate(e, s.username, s.credential);
        else bad(`TURN ${raw}`, '没有凭证');
      } else if (e.scheme === 'turn' && e.transport === 'tcp') await checkTcp(e);
      else if (e.scheme === 'turns') await checkTls(e);
    }
  }
  if (turnCred) {
    console.log('\n在 https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/ 页面验证中转（出现 relay 候选即正常）：');
    for (const raw of [].concat(turnCred.urls)) console.log(`  TURN URI：${raw}`);
    console.log(`  username：${turnCred.username}`);
    console.log(`  credential：${turnCred.credential}`);
  }
}

const failed = results.filter((r) => !r[0]).length;
console.log(`\n${failed ? `✘ ${failed} 项失败` : '✔ 全部通过'}（共 ${results.length} 项）`);
process.exit(failed ? 1 : 0);
