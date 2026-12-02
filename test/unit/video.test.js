'use strict';
// 视频统计日志、远端光标坐标换算
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../../src/renderer/common/rtc-common');

function report(list) {
  return { forEach: (fn) => list.forEach(fn) };
}

test('被控端统计：采集帧率、编码帧率、码率、受限原因与时长', () => {
  const mk = (ts, cap, enc, bytes, cpu) => report([
    { type: 'outbound-rtp', kind: 'video', timestamp: ts, framesEncoded: enc, bytesSent: bytes, frameWidth: 1920, frameHeight: 1080,
      qualityLimitationReason: cpu ? 'cpu' : 'none', qualityLimitationDurations: { none: 1, cpu: cpu, bandwidth: 0, other: 0 }, targetBitrate: 4800000, keyFramesEncoded: 1, pliCount: 0 },
    { type: 'media-source', kind: 'video', frames: cap, width: 2560, height: 1440 },
    { type: 'transport', selectedCandidatePairId: 'p1' },
    { type: 'candidate-pair', id: 'p1', availableOutgoingBitrate: 5600000 },
  ]);
  const a = R.pickVideoStats(mk(1000, 100, 100, 0, 0), 'outbound');
  const b = R.pickVideoStats(mk(11000, 400, 120, 1250000, 6), 'outbound');
  assert.equal(b.avail, 5600000);
  const line = R.formatVideoLog(a, b, 'outbound', { cursor: 250 });
  assert.match(line, /采集 30\.0fps\(2560×1440\)/);
  assert.match(line, /编码 2\.0fps/);
  assert.match(line, /发送 1\.0 Mbps/);
  assert.match(line, /目标 4\.8 Mbps/);
  assert.match(line, /可用带宽 5\.6 Mbps/);
  assert.match(line, /1920×1080/);
  assert.match(line, /受限 cpu（cpu 6\.0s）/);
  assert.match(line, /光标 25\.0次\/s/);
});

test('被控端统计：重新抓屏（replaceTrack 换了 media-source，帧数从 0 算起）时不误报「采集 0fps」', () => {
  const mk = (ts, srcId, cap, sources) => report([
    { type: 'outbound-rtp', kind: 'video', timestamp: ts, mediaSourceId: srcId, framesEncoded: ts / 100, bytesSent: ts * 100, frameWidth: 1600, frameHeight: 900 },
  ].concat(sources.map((id) => ({ type: 'media-source', kind: 'video', id, frames: id === srcId ? cap : 99999, width: 1600, height: 900 }))));
  const a = R.pickVideoStats(mk(1000, 'SV1', 900, ['SV1']), 'outbound');
  // 新源排在旧源前面也要按 mediaSourceId 取当前在用的那个
  const b = R.pickVideoStats(mk(11000, 'SV2', 60, ['SV2', 'SV1']), 'outbound');
  assert.equal(b.capId, 'SV2');
  assert.equal(b.capFrames, 60);
  const line = R.formatVideoLog(a, b, 'outbound');
  assert.match(line, /采集 --fps\(1600×900\)（期间重新抓屏）/);
  assert.doesNotMatch(line, /采集 0\.0fps/);
  // 下一段同一个源照常算
  const c = R.pickVideoStats(mk(21000, 'SV2', 360, ['SV2']), 'outbound');
  assert.match(R.formatVideoLog(b, c, 'outbound'), /采集 30\.0fps/);
});

test('控制端统计：接收/解码帧率、丢帧、卡顿、丢包', () => {
  const mk = (ts, f, bytes, freezes, lost) => report([
    { type: 'inbound-rtp', kind: 'video', timestamp: ts, framesReceived: f, framesDecoded: f - 1, framesDropped: 0, bytesReceived: bytes,
      frameWidth: 1280, frameHeight: 720, freezeCount: freezes, totalFreezesDuration: freezes * 0.5, packetsLost: lost, jitter: 0.004 },
  ]);
  const line = R.formatVideoLog(R.pickVideoStats(mk(0, 1, 0, 0, 0), 'inbound'), R.pickVideoStats(mk(10000, 251, 2500000, 2, 3), 'inbound'), 'inbound', { cursor: 0 });
  assert.match(line, /接收 25\.0fps/);
  assert.match(line, /码率 2\.0 Mbps/);
  assert.match(line, /卡顿 2 次 1\.0s/);
  assert.match(line, /丢包 3/);
  assert.match(line, /抖动 4ms/);
  assert.match(line, /光标 0\.0次\/s/);
  assert.equal(R.formatVideoLog(null, R.pickVideoStats(report([]), 'inbound'), 'inbound'), '无视频统计');
});

test('远端光标：0..1 坐标 → video 元素内位置，与 mapToVideo 互逆（含黑边）', () => {
  const rect = { left: 10, top: 20, width: 1000, height: 1000 };
  const p = R.videoToElement(0.25, 0.5, rect, 1920, 1080);
  // 1920×1080 放进 1000×1000：宽 1000，高 562.5，上下黑边各 218.75
  assert.ok(Math.abs(p.left - 250) < 1e-9, String(p.left));
  assert.ok(Math.abs(p.top - (218.75 + 281.25)) < 1e-9, String(p.top));
  const back = R.mapToVideo(rect.left + p.left, rect.top + p.top, rect, 1920, 1080);
  assert.ok(Math.abs(back.x - 0.25) < 1e-9 && Math.abs(back.y - 0.5) < 1e-9);
  assert.equal(R.videoToElement(0.5, 0.5, rect, 0, 0), null);
  assert.equal(R.cursorMoved({ x: 0.5, y: 0.5 }, { x: 0.5002, y: 0.5 }), false);
  assert.equal(R.cursorMoved({ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.5 }), true);
  assert.equal(R.cursorMoved(null, { x: 0, y: 0 }), true);
});

// ---------------------------------------------------------------- 编码策略（0.1.9：快速滚动掉帧、流畅档先降分辨率）

test('编码器优先顺序：AV1 > VP8 在前，其余（含 rtx 等辅助项）保持原顺序', () => {
  const caps = [
    { mimeType: 'video/VP8', clockRate: 90000 },
    { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=96' },
    { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/AV1', clockRate: 90000, sdpFmtpLine: 'level-idx=5;profile=0;tier=0' },
    { mimeType: 'video/H264', clockRate: 90000 },
    { mimeType: 'video/AV1', clockRate: 90000, sdpFmtpLine: 'level-idx=5;profile=1;tier=0' },
  ];
  const out = R.orderCodecs(caps);
  assert.deepEqual(out.map((c) => c.mimeType), ['video/AV1', 'video/AV1', 'video/VP8', 'video/rtx', 'video/VP9', 'video/H264']);
  assert.equal(out[0].sdpFmtpLine, 'level-idx=5;profile=0;tier=0', '同一编码器的多个配置保持原顺序');
  assert.equal(caps[0].mimeType, 'video/VP8', '不改原数组');
  // 没有 AV1（对方 / 本机不支持）：VP8 排最前
  assert.equal(R.orderCodecs(caps.filter((c) => c.mimeType !== 'video/AV1'))[0].mimeType, 'video/VP8');
  assert.deepEqual(R.orderCodecs(null), []);
  assert.equal(R.codecName('video/AV1'), 'AV1');
});

test('三档都按屏幕内容编码，帧率和分辨率都不让 WebRTC 自己降', () => {
  assert.equal(R.CONTENT_HINT, 'detail');
  assert.equal(R.DEGRADATION_PREFERENCES[0], 'maintain-framerate-and-resolution');
});

test('QP 是否到顶：按编码器的范围判断', () => {
  assert.equal(R.qpHigh('video/VP8', 106), true);
  assert.equal(R.qpHigh('video/VP8', 23), false);
  assert.equal(R.qpHigh('video/AV1', 160), true);
  assert.equal(R.qpHigh('video/AV1', 60), false);
  assert.equal(R.qpHigh('video/H264', 45), true);
  assert.equal(R.qpHigh('video/VP8', null), false);
});

test('最后手段降分辨率：编码持续掉到 20fps 以下且 QP 到顶才降，一次一级，最多两级；平静后逐级恢复', () => {
  const A = R.AUTO_RES;
  let s = R.createAutoResState();
  assert.equal(R.autoResFactor(s), 1);
  const fast = { cap: 36, enc: 8, qp: 106, codec: 'video/VP8' };
  let now = 100000;
  // 第一次掉帧不降
  let r = R.autoResStep(s, fast, now); s = r.state;
  assert.equal(r.changed, false);
  r = R.autoResStep(s, fast, (now += 1000)); s = r.state;
  assert.equal(r.action, 'down');
  assert.equal(s.level, 1);
  assert.equal(R.autoResFactor(s), A.FACTORS[1]);
  // 帧率低但 QP 不高、编码器也不忙（不是码率 / CPU 问题）：不降
  let t = R.createAutoResState();
  for (let i = 0; i < 5; i++) t = R.autoResStep(t, { cap: 36, enc: 8, qp: 30, codec: 'video/VP8' }, now + i * 1000).state;
  assert.equal(t.level, 0);
  // 编码器忙（CPU 跟不上）也算
  t = R.createAutoResState();
  for (let i = 0; i < 2; i++) t = R.autoResStep(t, { cap: 36, enc: 12, qp: 40, codec: 'video/AV1', busy: true }, now + i * 1000).state;
  assert.equal(t.level, 1);
  // 画面静止（采集帧率低）时编码帧率低是正常的：不降
  t = R.createAutoResState();
  for (let i = 0; i < 5; i++) t = R.autoResStep(t, { cap: 3, enc: 3, qp: 110, codec: 'video/VP8' }, now + i * 1000).state;
  assert.equal(t.level, 0);
  // 继续掉帧 → 第二级，之后不再降
  for (let i = 0; i < 6; i++) s = R.autoResStep(s, fast, (now += 1000)).state;
  assert.equal(s.level, 2);
  assert.equal(R.autoResFactor(s), A.FACTORS[2]);
  // 还在滚动（采集帧率高）但编码跟上了：不恢复
  for (let i = 0; i < 30; i++) s = R.autoResStep(s, { cap: 36, enc: 34, qp: 50, codec: 'video/VP8' }, (now += 1000)).state;
  assert.equal(s.level, 2);
  // 还在滚动、编码跟上了但按恢复后的像素数折算就不够用了（每帧 15ms × 34fps × 1.56）：不恢复
  for (let i = 0; i < 30; i++) s = R.autoResStep(s, { cap: 36, enc: 34, qp: 50, encMs: 15, codec: 'video/VP8' }, (now += 1000)).state;
  assert.equal(s.level, 2);
  // 编码很宽裕（QP 低、每帧 5ms，恢复后也够用）：不用等画面停，过了 HOLD 就恢复一级
  let u = s;
  for (let i = 0; i < A.UP_AFTER; i++) u = R.autoResStep(u, { cap: 36, enc: 35, qp: 30, encMs: 5, codec: 'video/VP8' }, now + (i + 1) * 1000).state;
  assert.equal(u.level, 1);
  // QP 偏高（码率紧）就不算宽裕
  u = s;
  for (let i = 0; i < A.UP_AFTER; i++) u = R.autoResStep(u, { cap: 36, enc: 35, qp: 70, encMs: 5, codec: 'video/VP8' }, now + (i + 1) * 1000).state;
  assert.equal(u.level, 2);
  // 停下来平静 UP_AFTER 秒、且距上次变化超过 HOLD：恢复一级
  for (let i = 0; i < A.UP_AFTER - 1; i++) s = R.autoResStep(s, { cap: 0, enc: 0 }, (now += 1000)).state;
  assert.equal(s.level, 2);
  r = R.autoResStep(s, { cap: 0, enc: 0 }, (now += 1000)); s = r.state;
  assert.equal(r.action, 'up');
  assert.equal(s.level, 1);
  // 刚恢复一级：要再等 HOLD 才恢复下一级
  for (let i = 0; i < A.UP_AFTER + 2; i++) s = R.autoResStep(s, { cap: 0, enc: 0 }, (now += 1000)).state;
  assert.equal(s.level, 1);
  now += A.HOLD;
  for (let i = 0; i < A.UP_AFTER; i++) s = R.autoResStep(s, { cap: 0, enc: 0 }, (now += 1000)).state;
  assert.equal(s.level, 0);
  // 恢复后很快又掉帧：再降时保持时间翻倍，避免来回切
  for (let i = 0; i < 2; i++) s = R.autoResStep(s, fast, (now += 1000)).state;
  assert.equal(s.level, 1);
  assert.equal(s.hold, A.HOLD * 2);
});

test('AV1 编码太慢（每帧超过 50ms、画面在变）连续 3 秒才退回 VP8；出不来帧的秒沿用上次耗时', () => {
  let st = null;
  const slow = { codec: 'video/AV1', encMs: 70, enc: 12, cap: 30 };
  for (let i = 0; i < R.CODEC_FALLBACK.AFTER - 1; i++) {
    const r = R.codecFallbackStep(st, slow);
    st = r.state;
    assert.equal(r.fallback, false);
  }
  assert.equal(R.codecFallbackStep(st, slow).fallback, true);
  // 中间有一秒正常就重新计
  st = R.codecFallbackStep(st, { codec: 'video/AV1', encMs: 20, enc: 30, cap: 30 }).state;
  assert.equal(st.slow, 0);
  // 每帧 140ms、一秒一帧都出不来（enc 0、没有 encMs）：沿用上次的 140ms 继续累计，不清零
  st = R.codecFallbackStep(null, { codec: 'video/AV1', encMs: 140, enc: 1, cap: 33 }).state;
  st = R.codecFallbackStep(st, { codec: 'video/AV1', encMs: null, enc: 0, cap: 35 }).state;
  assert.equal(st.slow, 2);
  assert.equal(R.codecFallbackStep(st, { codec: 'video/AV1', encMs: null, enc: 0, cap: 34 }).fallback, true);
  // VP8 不退；画面静止时不算
  assert.equal(R.codecFallbackStep({ slow: 99 }, { codec: 'video/VP8', encMs: 70, enc: 12, cap: 30 }).fallback, false);
  assert.equal(R.codecFallbackStep({ slow: 99 }, { codec: 'video/AV1', encMs: 70, enc: 2, cap: 2 }).fallback, false);
});

test('被控端统计：每帧 QP / 大小 / 编码耗时、编码器名称；videoRates 每秒采样', () => {
  const mk = (ts, cap, enc, bytes, qpSum, encTime) => report([
    { type: 'outbound-rtp', kind: 'video', timestamp: ts, framesEncoded: enc, bytesSent: bytes, frameWidth: 1920, frameHeight: 1080,
      qualityLimitationReason: 'none', targetBitrate: 5000000, qpSum, totalEncodeTime: encTime, codecId: 'C1', encoderImplementation: 'libaom' },
    { type: 'codec', id: 'C1', mimeType: 'video/AV1' },
    { type: 'media-source', kind: 'video', id: 'S1', frames: cap, width: 1920, height: 1080 },
  ]);
  const a = R.pickVideoStats(mk(1000, 100, 100, 0, 1000, 1.0), 'outbound');
  const b = R.pickVideoStats(mk(2000, 136, 130, 600000, 1000 + 30 * 110, 1.0 + 30 * 0.032), 'outbound');
  assert.equal(b.codec, 'video/AV1');
  const r = R.videoRates(a, b);
  assert.equal(Math.round(r.cap), 36);
  assert.equal(Math.round(r.enc), 30);
  assert.equal(Math.round(r.qp), 110);
  assert.equal(Math.round(r.encMs), 32);
  assert.equal(r.kbPerFrame, 20);
  const line = R.formatVideoLog(a, b, 'outbound');
  assert.match(line, /QP 110 每帧 20\.0KB 编码耗时 32\.0ms/);
  assert.match(line, /AV1 libaom$/);
  // 没有上一份：全为空
  assert.equal(R.videoRates(null, b).cap, null);
});
