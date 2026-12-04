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

test('自适应码率：随机丢包（降了码率丢包没少、RTT 不涨）退回原码率，之后不再因丢包降', () => {
  const ceiling = 5000000;
  let r = R.abrStep(R.createAbrState(ceiling), { loss: 0.12, rtt: 45 }, 0);
  assert.equal(r.action, 'down');
  assert.equal(r.state.bitrate, 3500000);
  r = R.abrStep(r.state, { loss: 0.11, rtt: 46 }, 2000);
  assert.equal(r.action, 'random', '丢包没随降码率减少：判为随机丢包');
  assert.equal(r.state.bitrate, ceiling, '退回降之前的码率');
  let s = r.state;
  for (let t = 4000; t < 60000; t += 2000) {
    r = R.abrStep(s, { loss: 0.13, rtt: 47 }, t);
    assert.notEqual(r.action, 'down', 't=' + t);
    s = r.state;
  }
  assert.equal(s.bitrate, ceiling);
  // RTT 明显上涨（排队）：照样降，并退出随机丢包状态
  r = R.abrStep(s, { loss: 0.12, rtt: 120 }, 62000);
  assert.equal(r.action, 'down');
  assert.equal(r.state.random, undefined);
  // 丢包超过 25%：一律当拥塞
  r = R.abrStep(s, { loss: 0.4, rtt: 45 }, 62000);
  assert.equal(r.action, 'down');
});

test('自适应码率：随机丢包采样有起伏（降后 7%）也判为随机；降后 ≤5% 才算拥塞', () => {
  let r = R.abrStep(R.createAbrState(5000000), { loss: 0.14, rtt: 50 }, 0);
  r = R.abrStep(r.state, { loss: 0.07, rtt: 51 }, 2000);
  assert.equal(r.action, 'random');
  assert.equal(r.state.bitrate, 5000000);
});

test('自适应码率：降码率后丢包明显减少（拥塞）继续按原规则降', () => {
  let r = R.abrStep(R.createAbrState(5000000), { loss: 0.15, rtt: 50 }, 0);
  assert.equal(r.state.bitrate, 3500000);
  r = R.abrStep(r.state, { loss: 0.06, rtt: 52 }, 2000);
  assert.equal(r.action, 'down', '丢包随码率下降：拥塞，继续降');
  assert.equal(r.state.bitrate, 2450000);
  assert.equal(r.state.random, undefined);
  r = R.abrStep(r.state, { loss: 0.005, rtt: 50 }, 4000);
  assert.equal(r.action, 'hold');
  assert.equal(r.state.random, undefined);
});

test('自适应码率：随机丢包状态下码率被别的原因降过，没在排队就按好网络回升', () => {
  let s = { ceiling: 5000000, bitrate: 2000000, goodSince: null, rttBase: 40, random: true };
  let r = R.abrStep(s, { loss: 0.1, rtt: 42 }, 0);
  assert.equal(r.changed, false);
  r = R.abrStep(r.state, { loss: 0.1, rtt: 42 }, 10000);
  assert.equal(r.action, 'up');
  assert.equal(r.state.bitrate, 2500000);
});

test('TURN 临时凭证过半时续期；静态凭证不续期；默认不带 Google STUN', () => {
  assert.deepEqual(DEFAULT_ICE, []);
  assert.equal(iceRefreshDelay(undefined), null);
  assert.equal(iceRefreshDelay(0), null);
  assert.equal(iceRefreshDelay(86400), 43200 * 1000);
  assert.equal(iceRefreshDelay(60), 60 * 1000, '最短 60 秒');
});

test('地址类型与掩码：日志只记网段，不记完整 IP', () => {
  assert.equal(R.addrKind('192.168.1.23'), 'lan');
  assert.equal(R.addrKind('10.0.0.8'), 'lan');
  assert.equal(R.addrKind('172.20.48.1'), 'lan');
  assert.equal(R.addrKind('172.32.0.1'), 'public');
  assert.equal(R.addrKind('198.18.0.1'), 'proxy');
  assert.equal(R.addrKind('100.100.1.2'), 'cgnat');
  assert.equal(R.addrKind('abcd-1234.local'), 'mdns');
  assert.equal(R.addrKind('8.8.8.8'), 'public');
  assert.equal(R.addrKind('fdfe:dcba:9876::1'), 'ipv6-lan');
  assert.equal(R.addrKind('2408:8207::1'), 'ipv6');
  assert.equal(R.addrKind(''), 'unknown');
  assert.equal(R.maskAddr('192.168.1.23'), '192.168.1.*');
  assert.equal(R.maskAddr('abcd.local'), '*.local');
  assert.equal(R.maskAddr('2408:8207:1855::1'), '2408:8207:*');
  const d = R.describeCandidate({ candidate: 'candidate:1 1 udp 2122194687 192.168.1.246 54561 typ host generation 0' });
  assert.deepEqual(d, { type: 'host', protocol: 'udp', kind: 'lan', net: '192.168.1.*' });
  assert.equal(R.describeCandidate('garbage'), null);
});

function fakeReport(list) {
  return { forEach: (fn) => list.forEach(fn) };
}

test('ICE 摘要：同一网段却走了中转 → 给出「局域网直连失败」', () => {
  const report = fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p1' },
    { type: 'candidate-pair', id: 'p1', localCandidateId: 'l3', remoteCandidateId: 'r2', state: 'succeeded', currentRoundTripTime: 0.354 },
    { type: 'candidate-pair', id: 'p2', localCandidateId: 'l1', remoteCandidateId: 'r1', state: 'failed' },
    { type: 'local-candidate', id: 'l1', candidateType: 'host', protocol: 'udp', address: '192.168.1.246' },
    { type: 'local-candidate', id: 'l2', candidateType: 'host', protocol: 'udp', address: '198.18.0.1' },
    { type: 'local-candidate', id: 'l3', candidateType: 'relay', protocol: 'udp', relayProtocol: 'udp', address: '47.1.2.3' },
    { type: 'remote-candidate', id: 'r1', candidateType: 'host', protocol: 'udp', address: '192.168.1.188' },
    { type: 'remote-candidate', id: 'r2', candidateType: 'relay', protocol: 'udp', address: '47.1.2.3' }
  ]);
  const sum = R.summarizeIce(report);
  assert.equal(sum.path.relay, true);
  assert.equal(R.pathText(sum.path), '中转 UDP');
  assert.equal(sum.selected.rtt, 354);
  assert.equal(sum.lan.sameSubnet, true);
  assert.equal(sum.lan.proxy, true);
  assert.equal(sum.lanHint, '局域网直连失败');
  assert.equal(sum.path.lanHint, '局域网直连失败');
  assert.deepEqual(sum.pairs, { succeeded: 1, failed: 1 });
  const line = R.formatIceSummary(sum);
  assert.match(line, /选中 中转 UDP：本地 relay\/udp\(public 47\.1\.2\.\*\)/);
  assert.match(line, /同一网段/);
  assert.match(line, /本机有代理 TUN 网卡/);
  assert.doesNotMatch(line, /192\.168\.1\.246|192\.168\.1\.188/, '不记完整局域网地址');
  assert.match(R.lanHintShort(sum.path, 'mac'), /本地网络/);
  assert.match(R.lanHintDetail(sum.path, 'win'), /防火墙/);
  assert.doesNotMatch(R.lanHintDetail(sum.path, 'win'), /本地网络」权限/);
});

test('ICE 摘要：同一局域网却绕公网（本机代理 TUN 接管、只有 198.18 host 候选）→ 提示「绕公网」及 Clash 设置', () => {
  // 0.1.9 现场：Mac 开 Clash Verge TUN，控制端只有 198.18 / IPv6 host 候选，选中 srflx ⇄ prflx，RTT 约 100ms
  const loop = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 's', remoteCandidateId: 'r', state: 'succeeded', currentRoundTripTime: 0.098 },
    { type: 'local-candidate', id: 'h', candidateType: 'host', protocol: 'udp', address: '198.18.0.1' },
    { type: 'local-candidate', id: 's', candidateType: 'srflx', protocol: 'udp', address: '58.1.2.3' },
    { type: 'remote-candidate', id: 'rh', candidateType: 'host', protocol: 'udp', address: '192.168.1.188' },
    { type: 'remote-candidate', id: 'rs', candidateType: 'srflx', protocol: 'udp', address: '58.1.2.3' },
    { type: 'remote-candidate', id: 'r', candidateType: 'prflx', protocol: 'udp', address: '58.1.2.3' }
  ]));
  assert.equal(loop.path.relay, false);
  assert.equal(loop.lan.sameNat, true);
  assert.equal(loop.lan.proxy, true);
  assert.equal(loop.path.loop, true);
  assert.equal(loop.lanHint, '绕公网，未走局域网');
  assert.equal(loop.path.lanHint, '绕公网，未走局域网');
  assert.match(R.formatIceSummary(loop), /⚠ 绕公网/);
  assert.match(R.lanHintShort(loop.path, 'mac'), /TUN/);
  assert.doesNotMatch(R.lanHintShort(loop.path, 'mac'), /中转/);
  assert.match(R.lanHintDetail(loop.path, 'mac'), /直连（DIRECT）/);
  assert.match(R.lanHintDetail(loop.path, 'mac'), /本机开着代理软件/);

  // 选中的是本机 TUN 网卡的 host 地址（流量进了代理）也算
  const viaTun = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'h', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'host', address: '192.168.1.246' },
    { type: 'local-candidate', id: 'h', candidateType: 'host', address: '198.18.0.1' },
    { type: 'remote-candidate', id: 'r', candidateType: 'host', address: '192.168.1.188' }
  ]));
  assert.equal(viaTun.path.loop, true);

  // 修复后：TUN 开着也有局域网 host 候选、选中局域网 host ⇄ host → 不提示
  const fixed = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded', currentRoundTripTime: 0.004 },
    { type: 'local-candidate', id: 'l', candidateType: 'host', address: '192.168.1.246' },
    { type: 'local-candidate', id: 'h', candidateType: 'host', address: '198.18.0.1' },
    { type: 'remote-candidate', id: 'r', candidateType: 'host', address: '192.168.1.188' }
  ]));
  assert.equal(fixed.lanHint, null);
  assert.ok(!fixed.path.loop);

  // 只是公网出口相同（可能是运营商级 NAT 下不相干的两家）、本机也没有 TUN：走 srflx 正常，不提示
  const cgnat = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 's', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'h', candidateType: 'host', address: '10.0.0.5' },
    { type: 'local-candidate', id: 's', candidateType: 'srflx', address: '58.1.2.3' },
    { type: 'remote-candidate', id: 'rh', candidateType: 'host', address: '192.168.3.8' },
    { type: 'remote-candidate', id: 'r', candidateType: 'srflx', address: '58.1.2.3' }
  ]));
  assert.equal(cgnat.lan.sameNat, true);
  assert.equal(cgnat.lanHint, null);
});

test('ICE 摘要：直连或不在同一局域网时不提示；公网出口相同也算同一局域网', () => {
  const direct = R.summarizeIce(fakeReport([
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded', nominated: true },
    { type: 'local-candidate', id: 'l', candidateType: 'host', protocol: 'udp', address: '192.168.1.246' },
    { type: 'remote-candidate', id: 'r', candidateType: 'host', protocol: 'udp', address: '192.168.1.188' }
  ]));
  assert.equal(direct.path.relay, false);
  assert.equal(direct.lanHint, null);
  const far = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'relay', relayProtocol: 'tls', address: '47.1.2.3' },
    { type: 'local-candidate', id: 'h', candidateType: 'host', address: '192.168.1.5' },
    { type: 'remote-candidate', id: 'r', candidateType: 'host', address: '10.0.0.9' }
  ]));
  assert.equal(far.path.relay, true);
  assert.equal(far.lanHint, null);
  const nat = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'relay', relayProtocol: 'udp', address: '47.1.2.3' },
    { type: 'local-candidate', id: 's', candidateType: 'srflx', address: '58.1.2.3' },
    { type: 'remote-candidate', id: 'r', candidateType: 'srflx', address: '58.1.2.3' }
  ]));
  assert.equal(nat.lan.sameNat, true);
  assert.equal(nat.lanHint, '局域网直连失败');
  assert.equal(R.summarizeIce(fakeReport([])).selected, null);
  assert.match(R.formatIceSummary(R.summarizeIce(fakeReport([]))), /尚无选中的候选对/);
});

test('ICE 摘要：同一局域网、对方地址记成 prflx（连通性检查先到）但其实是局域网地址 → 不提示绕公网', () => {
  const prflxLan = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded', currentRoundTripTime: 0.003 },
    { type: 'local-candidate', id: 'l', candidateType: 'host', protocol: 'udp', address: '192.168.1.246' },
    { type: 'local-candidate', id: 'h', candidateType: 'host', protocol: 'udp', address: '198.18.0.1' },
    { type: 'remote-candidate', id: 'rh', candidateType: 'host', protocol: 'udp', address: '192.168.1.188' },
    { type: 'remote-candidate', id: 'r', candidateType: 'prflx', protocol: 'udp', address: '192.168.1.188' }
  ]));
  assert.equal(prflxLan.lan.sameSubnet, true);
  assert.equal(prflxLan.lanHint, null);
  assert.ok(!prflxLan.path.loop);

  // 本机地址是 prflx（被控端一侧也可能这样）同理
  const prflxLocal = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'lh', candidateType: 'host', address: '192.168.1.188' },
    { type: 'local-candidate', id: 'l', candidateType: 'prflx', address: '192.168.1.188' },
    { type: 'remote-candidate', id: 'r', candidateType: 'host', address: '192.168.1.246' }
  ]));
  assert.equal(prflxLocal.lanHint, null);

  // prflx 但地址是公网（经路由器回环）→ 仍提示
  const prflxWan = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'host', address: '192.168.1.246' },
    { type: 'remote-candidate', id: 'rh', candidateType: 'host', address: '192.168.1.188' },
    { type: 'remote-candidate', id: 'r', candidateType: 'prflx', address: '58.1.2.3' }
  ]));
  assert.equal(prflxWan.lanHint, '绕公网，未走局域网');
});

test('ICE 摘要：没有 selectedCandidatePairId 时挑最近在收发的已提名候选对，不取第一个（误显示「中转（对方）」）', () => {
  // WebKit（Rust 版控制端）不给 transport.selectedCandidatePairId；早先提名过的中转候选对排在前面但早已不用
  const sum = R.summarizeIce(fakeReport([
    { type: 'candidate-pair', id: 'old', localCandidateId: 'l', remoteCandidateId: 'rr', state: 'succeeded', nominated: true,
      lastPacketReceivedTimestamp: 1000, bytesReceived: 5000 },
    { type: 'candidate-pair', id: 'cur', localCandidateId: 'l', remoteCandidateId: 'rs', state: 'succeeded', nominated: true,
      lastPacketReceivedTimestamp: 9000, bytesReceived: 900000 },
    { type: 'local-candidate', id: 'l', candidateType: 'host', protocol: 'udp', address: '192.168.1.94' },
    { type: 'remote-candidate', id: 'rr', candidateType: 'relay', protocol: 'udp', address: '34.92.156.98' },
    { type: 'remote-candidate', id: 'rs', candidateType: 'srflx', protocol: 'udp', address: '35.1.2.3' }
  ]));
  assert.equal(sum.path.relay, false);
  assert.equal(R.pathText(sum.path), '直连');
  // 有 selected:true 的优先
  const sel = R.summarizeIce(fakeReport([
    { type: 'candidate-pair', id: 'a', localCandidateId: 'l', remoteCandidateId: 'rs', state: 'succeeded', nominated: true, lastPacketReceivedTimestamp: 9000 },
    { type: 'candidate-pair', id: 'b', localCandidateId: 'l', remoteCandidateId: 'rr', state: 'succeeded', selected: true, lastPacketReceivedTimestamp: 1 },
    { type: 'local-candidate', id: 'l', candidateType: 'host', protocol: 'udp', address: '192.168.1.94' },
    { type: 'remote-candidate', id: 'rr', candidateType: 'relay', protocol: 'udp', address: '34.92.156.98' },
    { type: 'remote-candidate', id: 'rs', candidateType: 'srflx', protocol: 'udp', address: '35.1.2.3' }
  ]));
  assert.equal(R.pathText(sel.path), '中转（对方）');
});

test('ICE 摘要：多个 transport 时用有选中候选对的那个；两端协议对不上的候选对不用', () => {
  const sum = R.summarizeIce(fakeReport([
    { type: 'transport', id: 't0' },
    { type: 'transport', id: 't1', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded', currentRoundTripTime: 0.056 },
    { type: 'local-candidate', id: 'l', candidateType: 'srflx', protocol: 'udp', address: '35.1.2.3' },
    { type: 'remote-candidate', id: 'r', candidateType: 'srflx', protocol: 'udp', address: '111.197.232.1' }
  ]));
  assert.equal(sum.selected.rtt, 56);
  assert.equal(R.pathText(sum.path), '直连');
  // 现场日志「本地 prflx/tcp ⇄ 对方 srflx/udp」：不可能的组合，改用协议一致、在收发的候选对
  const bad = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'x' },
    { type: 'candidate-pair', id: 'x', localCandidateId: 'lt', remoteCandidateId: 'ru', state: 'succeeded' },
    { type: 'candidate-pair', id: 'y', localCandidateId: 'lu', remoteCandidateId: 'ru', state: 'succeeded', nominated: true, bytesSent: 100 },
    { type: 'local-candidate', id: 'lt', candidateType: 'prflx', protocol: 'tcp', address: '198.18.2.5' },
    { type: 'local-candidate', id: 'lu', candidateType: 'srflx', protocol: 'udp', address: '35.1.2.3' },
    { type: 'remote-candidate', id: 'ru', candidateType: 'srflx', protocol: 'udp', address: '111.197.232.1' }
  ]));
  assert.equal(bad.selected.local.type, 'srflx');
  assert.equal(bad.selected.local.protocol, 'udp');
  // 本地和对方候选的 id 相同也不会混（分开查）
  const same = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'c1', remoteCandidateId: 'c1', state: 'succeeded' },
    { type: 'local-candidate', id: 'c1', candidateType: 'host', protocol: 'udp', address: '192.168.1.94' },
    { type: 'remote-candidate', id: 'c1', candidateType: 'relay', protocol: 'udp', address: '34.92.156.98' }
  ]));
  assert.equal(same.selected.local.type, 'host');
  assert.equal(same.selected.remote.type, 'relay');
  assert.equal(R.pathText(same.path), '中转（对方）');
});

test('ICE 摘要：对方 prflx 地址是 TURN 服务器地址 → 中转（对方）；普通 prflx 仍是直连；本地 TURN TCP/TLS 显示协议', () => {
  const viaTurn = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'srflx', protocol: 'udp', address: '111.197.232.1' },
    { type: 'local-candidate', id: 'lr', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tcp', address: '34.92.156.98' },
    { type: 'remote-candidate', id: 'r', candidateType: 'prflx', protocol: 'udp', address: '34.92.156.98' }
  ]));
  assert.equal(R.pathText(viaTurn.path), '中转（对方）');
  const plain = R.summarizeIce(fakeReport([
    { type: 'transport', selectedCandidatePairId: 'p' },
    { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
    { type: 'local-candidate', id: 'l', candidateType: 'srflx', protocol: 'udp', address: '111.197.232.1' },
    { type: 'local-candidate', id: 'lr', candidateType: 'relay', protocol: 'udp', relayProtocol: 'udp', address: '34.92.156.98' },
    { type: 'remote-candidate', id: 'r', candidateType: 'prflx', protocol: 'udp', address: '35.1.2.3' }
  ]));
  assert.equal(R.pathText(plain.path), '直连');
  for (const proto of ['tcp', 'tls']) {
    const s = R.summarizeIce(fakeReport([
      { type: 'transport', selectedCandidatePairId: 'p' },
      { type: 'candidate-pair', id: 'p', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' },
      { type: 'local-candidate', id: 'l', candidateType: 'relay', protocol: 'udp', relayProtocol: proto, address: '34.92.156.98' },
      { type: 'remote-candidate', id: 'r', candidateType: 'srflx', protocol: 'udp', address: '35.1.2.3' }
    ]));
    assert.equal(R.pathText(s.path), '中转 ' + proto.toUpperCase());
  }
});

test('工具栏 RTT：最近 3 次取中位数，偶发一次重传不跳到 500ms，连续变慢才跟着涨', () => {
  const h = [];
  assert.equal(R.rttDisplay(h), null);
  assert.equal(R.rttDisplay(h, 45), 45);
  assert.equal(R.rttDisplay(h, 520), 45);
  assert.equal(R.rttDisplay(h, 48), 48);
  assert.equal(R.rttDisplay(h, 47), 48);
  assert.equal(R.rttDisplay(h, 300), 48);
  assert.equal(R.rttDisplay(h, 310), 300);
  assert.equal(h.length, 3);
});

test('ABR：RTT 长期抬高（线路改道）后基准跟着走，丢包不再一直当拥塞', () => {
  let st = R.createAbrState(5000000);
  let t = 0;
  for (; t < 30000; t += 2000) st = R.abrStep(st, { loss: 0, rtt: 43 }, t).state;
  // RTT 抬到 89 并保持：起初当排队，会降
  let r = R.abrStep(st, { loss: 0.06, rtt: 89 }, t); t += 2000;
  assert.equal(r.action, 'down');
  st = r.state;
  for (; t < 200000; t += 2000) st = R.abrStep(st, { loss: 0.12, rtt: 89 }, t).state;
  assert.equal(st.rttBase, 89, '两个窗口后基准变成 89');
  assert.ok(st.random, '之后的丢包判为随机');
  assert.equal(st.bitrate, 5000000, '码率回到上限');
});

test('ABR：已在下限、丢包高、RTT 没涨 → 判为随机丢包并回升，不会一直卡在下限', () => {
  const floor = 500000;
  let st = Object.assign(R.createAbrState(5000000), { bitrate: floor, rttBase: 43, rttWin: { min: 43, since: 0 } });
  let r = R.abrStep(st, { loss: 0.12, rtt: 44 }, 1000);
  assert.equal(r.action, 'random');
  assert.equal(r.changed, false);
  st = r.state;
  let t = 3000;
  for (; t < 40000; t += 2000) st = R.abrStep(st, { loss: 0.12, rtt: 44 }, t).state;
  assert.ok(st.bitrate > floor, '开始回升：' + st.bitrate);
  // 下限时 RTT 涨（真拥塞）：保持，不判随机
  st = Object.assign(R.createAbrState(5000000), { bitrate: floor, rttBase: 43, rttWin: { min: 43, since: 0 } });
  r = R.abrStep(st, { loss: 0.12, rtt: 130 }, 1000);
  assert.equal(r.action, 'hold');
  assert.ok(!r.state.random);
});
