'use strict';
// 连接类型判断、弱网自适应码率（纯函数）、TURN 临时凭证续期时机
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../../src/renderer/common/rtc-common');
const { iceRefreshDelay, DEFAULT_ICE } = require('../../src/main/signaling');

test('连接类型：本地 host/srflx/prflx 为直连', () => {
  for (const t of ['host', 'srflx', 'prflx']) {
    const p = R.classifyPath({ candidateType: t, protocol: 'udp' }, { candidateType: 'host' });
    assert.equal(p.relay, false);
    assert.equal(p.label, '直连');
    assert.equal(p.localType, t);
    assert.equal(R.pathText(p), '直连');
  }
});

test('连接类型：本地 relay 为中转，显示到 TURN 的协议', () => {
  const tls = R.classifyPath({ candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' }, { candidateType: 'srflx' });
  assert.equal(tls.relay, true);
  assert.equal(tls.protocol, 'tls');
  assert.equal(R.pathText(tls), '中转 TLS');
  const udp = R.classifyPath({ candidateType: 'relay', relayProtocol: 'udp' }, { candidateType: 'host' });
  assert.equal(R.pathText(udp), '中转 UDP');
  const tcp = R.classifyPath({ candidateType: 'relay', relayProtocol: 'TCP' }, null);
  assert.equal(R.pathText(tcp), '中转 TCP');
  // 对端走中转、本端直连到对端的 relay 地址：仍是中转，协议本端不可见
  const remote = R.classifyPath({ candidateType: 'srflx' }, { candidateType: 'relay' });
  assert.equal(remote.relay, true);
  assert.equal(remote.via, 'remote');
  assert.equal(remote.protocol, null);
  assert.equal(R.pathText(remote), '中转（对方）');
  assert.equal(R.classifyPath(null, null), null);
  assert.equal(R.pathText(null), '');
});

test('丢包率：按两次采样的差值计算，样本不足返回 null', () => {
  assert.equal(R.computeLossRate(null, { packetsSent: 100, packetsLost: 0 }), null);
  assert.equal(R.computeLossRate({ packetsSent: 0, packetsLost: 0 }, { packetsSent: 200, packetsLost: 20 }), 0.1);
  assert.equal(R.computeLossRate({ packetsSent: 100, packetsLost: 5 }, { packetsSent: 110, packetsLost: 9 }), null, '包太少');
  assert.equal(R.computeLossRate({ packetsSent: 100, packetsLost: 9 }, { packetsSent: 300, packetsLost: 5 }), 0, '累计值回退按 0');
  assert.equal(R.computeLossRate({ packetsSent: 0, packetsLost: 0 }, { packetsSent: 100, packetsLost: 500 }), 1);
});

test('自适应码率：丢包 > 5% 降 30%，不低于下限', () => {
  const ceiling = 5000000;
  let s = R.createAbrState(ceiling);
  assert.deepEqual(s, { ceiling, bitrate: ceiling, goodSince: null });
  let r = R.abrStep(s, { loss: 0.08 }, 0);
  assert.equal(r.action, 'down');
  assert.equal(r.changed, true);
  assert.equal(r.state.bitrate, 3500000);
  assert.equal(s.bitrate, ceiling, '不修改入参');
  s = r.state;
  for (let i = 0; i < 50; i++) s = R.abrStep(s, { loss: 0.5 }, i * 2000).state;
  assert.equal(s.bitrate, 500000, '下限为档位上限 10%（且 ≥300Kbps）');
  r = R.abrStep(s, { loss: 0.5 }, 200000);
  assert.equal(r.changed, false);
  // 档位很低时下限 300Kbps
  let low = R.createAbrState(2000000);
  for (let i = 0; i < 50; i++) low = R.abrStep(low, { loss: 0.2 }, i).state;
  assert.equal(low.bitrate, 300000);
});

test('自适应码率：丢包 < 1% 持续 10s 后逐步回升到档位上限', () => {
  const ceiling = 5000000;
  let s = R.abrStep(R.createAbrState(ceiling), { loss: 0.1 }, 0).state; // 3.5M
  s = R.abrStep(s, { loss: 0.1 }, 2000).state; // 2.45M
  assert.equal(s.bitrate, 2450000);
  let t = 4000;
  // 好网络开始计时，10s 内不回升
  for (; t < 14000; t += 2000) {
    const r = R.abrStep(s, { loss: 0.002 }, t);
    assert.equal(r.changed, false, 't=' + t);
    s = r.state;
  }
  let r = R.abrStep(s, { loss: 0 }, t); // 刚满 10s
  assert.equal(r.action, 'up');
  assert.equal(r.state.bitrate, 2950000);
  s = r.state;
  const steps = [];
  for (let i = 0; i < 10; i++) {
    t += 2000;
    r = R.abrStep(s, { loss: 0 }, t);
    s = r.state;
    steps.push(s.bitrate);
  }
  assert.equal(s.bitrate, ceiling, '回升到档位上限为止');
  assert.ok(steps.every((b, i) => i === 0 || b >= steps[i - 1]));
  r = R.abrStep(s, { loss: 0 }, t + 2000);
  assert.equal(r.changed, false, '到上限后不再变化');
});

test('自适应码率：1%~5% 保持并重新计时；样本不足不改变', () => {
  let s = R.abrStep(R.createAbrState(5000000), { loss: 0.1 }, 0).state;
  s = R.abrStep(s, { loss: 0 }, 2000).state;
  assert.equal(s.goodSince, 2000);
  let r = R.abrStep(s, { loss: 0.03 }, 4000);
  assert.equal(r.changed, false);
  assert.equal(r.state.goodSince, null, '中等丢包打断回升计时');
  s = r.state;
  r = R.abrStep(s, { loss: 0 }, 12000);
  assert.equal(r.changed, false, '重新计时，还没到 10s');
  s = r.state;
  assert.equal(R.abrStep(s, { loss: 0 }, 21000).changed, false);
  assert.equal(R.abrStep(s, { loss: 0 }, 22000).changed, true);
  const same = R.abrStep(s, { loss: null }, 50000);
  assert.equal(same.changed, false);
  assert.deepEqual(same.state, s);
});

test('TURN 临时凭证过半时续期；静态凭证不续期；默认不带 Google STUN', () => {
  assert.deepEqual(DEFAULT_ICE, []);
  assert.equal(iceRefreshDelay(undefined), null);
  assert.equal(iceRefreshDelay(0), null);
  assert.equal(iceRefreshDelay(86400), 43200 * 1000);
  assert.equal(iceRefreshDelay(60), 60 * 1000, '最短 60 秒');
});
