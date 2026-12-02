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
