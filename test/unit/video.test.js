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

test('控制端统计：解码不了时向对方要关键帧（PLI/FIR/NACK）也记下来；手机控制端识别', () => {
  const mk = (ts, pli, fir, nack, kf) => report([
    { type: 'inbound-rtp', kind: 'video', timestamp: ts, framesReceived: 10, framesDecoded: 10, bytesReceived: 1000,
      pliCount: pli, firCount: fir, nackCount: nack, keyFramesDecoded: kf },
  ]);
  const quiet = R.formatVideoLog(R.pickVideoStats(mk(0, 1, 0, 2, 1), 'inbound'), R.pickVideoStats(mk(10000, 1, 0, 2, 1), 'inbound'), 'inbound');
  assert.doesNotMatch(quiet, /PLI/);
  const storm = R.formatVideoLog(R.pickVideoStats(mk(0, 1, 0, 2, 1), 'inbound'), R.pickVideoStats(mk(10000, 9, 1, 40, 8), 'inbound'), 'inbound');
  assert.match(storm, /关键帧 \+7 PLI \+9 NACK \+38/);
  assert.equal(R.isMobilePlatform('android'), true);
  assert.equal(R.isMobilePlatform('ios'), true);
  assert.equal(R.isMobilePlatform('mac'), false);
  assert.ok(R.VDIAG_MAX >= 200);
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

test('各档优先编码器：流畅档 VP8（2 Mbps 下 AV1 成串丢帧、卡顿多），均衡 / 高清 AV1；两个都协商上以便会话中切换', () => {
  assert.equal(R.tierCodec('smooth'), 'video/vp8');
  assert.equal(R.tierCodec('balanced'), 'video/av1');
  assert.equal(R.tierCodec('hd'), 'video/av1');
  assert.deepEqual(R.codecOrderFor('smooth'), ['video/vp8', 'video/av1']);
  assert.deepEqual(R.codecOrderFor('hd'), ['video/av1', 'video/vp8']);
  const caps = [{ mimeType: 'video/VP8' }, { mimeType: 'video/H264' }, { mimeType: 'video/AV1' }];
  assert.deepEqual(R.orderCodecs(caps, R.codecOrderFor('smooth')).map((c) => c.mimeType), ['video/VP8', 'video/AV1', 'video/H264']);
});

test('三档都按屏幕内容编码，帧率和分辨率都不让 WebRTC 自己降', () => {
  assert.equal(R.CONTENT_HINT, 'detail');
  assert.equal(R.DEGRADATION_PREFERENCES[0], 'maintain-framerate-and-resolution');
  assert.equal(R.HANDOFF_PREFERENCES[0], 'maintain-framerate');
});

test('QP 是否到顶：按编码器的范围判断', () => {
  assert.equal(R.qpHigh('video/VP8', 106), true);
  assert.equal(R.qpHigh('video/VP8', 23), false);
  assert.equal(R.qpHigh('video/AV1', 160), true);
  assert.equal(R.qpHigh('video/AV1', 60), false);
  assert.equal(R.qpHigh('video/H264', 45), true);
  assert.equal(R.qpHigh('video/VP8', null), false);
});

test('最后手段降分辨率：CPU 受限且编码持续掉到 20fps 以下、QP 到顶 / CPU 满才降，一次一级、两次至少隔 DOWN_GAP；最后一级仍不够交还 WebRTC', () => {
  const A = R.AUTO_RES;
  let s = R.createAutoResState();
  assert.equal(R.autoResFactor(s), 1);
  const fast = { cap: 36, enc: 8, qp: 106, codec: 'video/VP8', maxFps: 60, limit: 'cpu' };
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
  for (let i = 0; i < 5; i++) t = R.autoResStep(t, { cap: 36, enc: 8, qp: 30, codec: 'video/VP8', limit: 'cpu' }, now + i * 1000).state;
  assert.equal(t.level, 0);
  // 编码器忙（CPU 跟不上）也算
  t = R.createAutoResState();
  for (let i = 0; i < 2; i++) t = R.autoResStep(t, { cap: 36, enc: 12, qp: 40, codec: 'video/AV1', busy: true }, now + i * 1000).state;
  assert.equal(t.level, 1);
  // 流畅档 / 弱机器：采集只有 18–22fps（不到旧阈值 24）但编码只出 12fps、QP 到顶：照样降
  t = R.createAutoResState();
  for (let i = 0; i < 2; i++) t = R.autoResStep(t, { cap: 19, enc: 12, qp: 200, codec: 'video/AV1', maxFps: 30, limit: 'cpu' }, now + i * 1000).state;
  assert.equal(t.level, 1);
  // 编码帧率和采集差不多（采集本身就低，编码器没在丢帧）：不降
  t = R.createAutoResState();
  for (let i = 0; i < 5; i++) t = R.autoResStep(t, { cap: 17, enc: 16.5, qp: 110, codec: 'video/VP8', limit: 'cpu' }, now + i * 1000).state;
  assert.equal(t.level, 0);
  // 画面静止（采集帧率低）时编码帧率低是正常的：不降
  t = R.createAutoResState();
  for (let i = 0; i < 5; i++) t = R.autoResStep(t, { cap: 3, enc: 3, qp: 110, codec: 'video/VP8', limit: 'cpu' }, now + i * 1000).state;
  assert.equal(t.level, 0);
  // 刚降过：DOWN_GAP 之内不再降（每次改分辨率都出关键帧，别连降两级）
  const downAt = now;
  r = R.autoResStep(s, fast, (now += 1000)); s = r.state;
  r = R.autoResStep(s, fast, (now += 1000)); s = r.state;
  assert.equal(s.level, 1, '2 秒后仍在 DOWN_GAP 内');
  while (now - downAt < A.DOWN_GAP) s = R.autoResStep(s, fast, (now += 1000)).state;
  assert.equal(s.level, 2);
  // 继续掉帧 → 第三级（最后一级），再不够就交还 WebRTC
  for (let i = 0; i < 6; i++) s = R.autoResStep(s, fast, (now += 1000)).state;
  assert.equal(s.level, A.FACTORS.length - 1);
  assert.equal(R.autoResFactor(s), A.FACTORS[A.FACTORS.length - 1]);
  let handed = false;
  for (let i = 0; i < 10 && !handed; i++) { r = R.autoResStep(s, fast, (now += 1000)); s = r.state; handed = r.action === 'handoff'; }
  assert.equal(handed, true);
  assert.equal(s.handoff, true);
  // 还在滚动、编码 < 25fps（没稳定）、QP 偏高：不升
  for (let i = 0; i < 30; i++) s = R.autoResStep(s, { cap: 36, enc: 22, qp: 70, encMs: 5, kbPerFrame: 15, pixels: 960 * 540, codec: 'video/VP8' }, (now += 1000)).state;
  assert.equal(s.level, 3);
  assert.equal(s.handoff, true);
  // 帧率稳定 ≥ 25fps（QP 偏高也算）：每 STEADY_AFTER 秒逐级升回：先收回 WebRTC 自适应，再 3 → 2 → 1 → 0
  const ok = { cap: 36, enc: 30, qp: 70, encMs: 5, kbPerFrame: 15, pixels: 960 * 540, codec: 'video/VP8', maxFps: 60 };
  const seen = [];
  for (let i = 0; i < 40 && (s.level || s.handoff); i++) {
    r = R.autoResStep(s, ok, (now += 1000)); s = r.state;
    if (r.changed) { assert.equal(r.action, 'up'); seen.push((s.handoff ? 'h' : '') + s.level); }
  }
  assert.deepEqual(seen, ['3', '2', '1', '0'], '逐级升回');
});

test('恢复分辨率：画面平静（含只有光标在动、gwin 静止也一直采集 30fps）几秒直接回原分辨率；在动但很宽裕时过了 hold 试探升一级，升了又掉就翻倍 hold', () => {
  const A = R.AUTO_RES;
  const fast = { cap: 36, enc: 8, qp: 106, codec: 'video/VP8', maxFps: 60, limit: 'cpu' };
  let now = 100000;
  const down = (st, n = 1) => { for (let k = 0; k < n; k++) { const at = now; while (true) { const r = R.autoResStep(st, fast, (now += 1000)); st = r.state; if (r.action === 'down' || now - at > 20000) break; } } return st; };
  let s = down(R.createAutoResState(), 2);
  assert.equal(s.level, 2);
  // gwin 静止：采集 33fps、编码跟上、QP 低、每帧 2.3KB @1280×720（0.02 bpp 以下）→ 平静
  const idle = { cap: 33, enc: 33, qp: 20, encMs: 8, kbPerFrame: 1.5, pixels: 1280 * 720, codec: 'video/VP8', maxFps: 60 };
  assert.equal(R.isQuiet(idle), true);
  // 拖窗口：每帧 6.5KB @1600×900（0.036 bpp）→ 不算平静
  assert.equal(R.isQuiet({ cap: 36, enc: 36, qp: 15, encMs: 11.5, kbPerFrame: 6.5, pixels: 1600 * 900, codec: 'video/VP8' }), false);
  let r;
  let n = 0;
  do { r = R.autoResStep(s, idle, (now += 1000)); s = r.state; n++; } while (r.action !== 'up' && n < 30);
  assert.equal(r.action, 'up');
  assert.equal(s.level, 0, '平静直接回到原分辨率');
  assert.ok(n <= Math.max(A.QUIET_AFTER, A.QUIET_HOLD / 1000) + 1, '平静恢复不用等 hold：' + n + ' 秒');
  // 平静恢复后马上又开始滚动而降：不算试探失败，hold 不翻倍
  assert.equal(down(s, 1).hold, A.HOLD);
  // 拖窗口（VP8 900p、36fps）：帧率稳定 ≥ 25fps，STEADY_GAP 后升一级（不用等 HOLD）
  s = down(R.createAutoResState(), 1);
  const drag = { cap: 36, enc: 36, qp: 15, encMs: 11.5, kbPerFrame: 6.5, pixels: 1600 * 900, codec: 'video/VP8', maxFps: 60 };
  const downAt = now;
  n = 0;
  do { r = R.autoResStep(s, drag, (now += 1000)); s = r.state; n++; } while (r.action !== 'up' && n < 60);
  assert.equal(r.action, 'up');
  assert.equal(s.level, 0);
  assert.ok(now - downAt >= A.STEADY_GAP && now - downAt <= A.STEADY_GAP + 2000, String(now - downAt));
  // 试探升级后很快又掉帧：再降，下次试探的 hold 翻倍；接着再降一级不再翻倍（每次试探只翻一次）
  s = down(s, 1);
  assert.equal(s.level, 1);
  assert.equal(s.hold, A.HOLD * 2);
  let s2 = down(s, 1);
  assert.equal(s2.level, 2);
  assert.equal(s2.hold, A.HOLD * 2);
  // 试探失败后：帧率稳定也要等翻倍后的 hold（免得来回切）；但停下来平静仍然很快恢复
  const at2 = now;
  for (let i = 0; i < A.HOLD / 1000 + 2; i++) s = R.autoResStep(s, drag, (now += 1000)).state;
  assert.equal(s.level, 1);
  for (let i = 0; i < A.QUIET_AFTER + 2 && s.level; i++) s = R.autoResStep(s, idle, (now += 1000)).state;
  assert.equal(s.level, 0);
  assert.ok(now - at2 < A.HOLD * 2);
  // 很久之后再降：hold 回到默认
  now += A.HOLD_MAX + 1000;
  s = down(s, 1);
  assert.equal(s.hold, A.HOLD);
  // 在动、帧率没到 25（没稳定）、QP 偏高（码率紧）不算宽裕；按升级后像素数折算 CPU 不够也不算
  let u = s;
  now += A.HOLD;
  for (let i = 0; i < 10; i++) u = R.autoResStep(u, { ...drag, enc: 22, cap: 22, qp: 70 }, (now += 1000)).state;
  assert.equal(u.level, 1);
  for (let i = 0; i < 10; i++) u = R.autoResStep(u, { ...drag, enc: 22, cap: 22, encMs: 40 }, (now += 1000)).state;
  assert.equal(u.level, 1);
  // 编码器忙（每秒编码耗时占满）时帧率再高也不算稳定
  for (let i = 0; i < 10; i++) u = R.autoResStep(u, { ...drag, encMs: 25, busy: true }, (now += 1000)).state;
  assert.equal(u.level, 1);
});

test('0.1.10：带宽受限 / 连上后爬坡期不因帧率低降分辨率，只在 CPU 受限时降', () => {
  const A = R.AUTO_RES;
  assert.equal(A.RAMP_MS, 15000);
  // gwin 0.1.9 现场：经中转连上后带宽估计爬坡，VP8 1–3fps、QP 106、码率 85–136Kbps
  const ramp = { cap: 33, enc: 2, qp: 106, codec: 'video/VP8', maxFps: 60, kbPerFrame: 7, pixels: 1920 * 1080 };
  let now = 100000;
  // 爬坡期：受限原因 bandwidth 或还没给出原因都不降
  let s = R.createAutoResState();
  for (let i = 0; i < 15; i++) s = R.autoResStep(s, { ...ramp, ramp: true, limit: i % 2 ? 'bandwidth' : '' }, (now += 1000)).state;
  assert.equal(s.level, 0, '爬坡期不降');
  // 爬坡期即使 WebRTC 报 cpu 也不降（起步 VP8 很省 CPU，真 CPU 不够交给 AV1 退回 / 爬坡后再判断）
  s = R.createAutoResState();
  for (let i = 0; i < 10; i++) s = R.autoResStep(s, { ...ramp, ramp: true, limit: 'cpu', busy: true }, (now += 1000)).state;
  assert.equal(s.level, 0);
  // 爬坡期过后：bandwidth 受限、编码器不忙 → 帧率再低也不降（降分辨率解决不了带宽）
  s = R.createAutoResState();
  for (let i = 0; i < 30; i++) s = R.autoResStep(s, { ...ramp, limit: 'bandwidth' }, (now += 1000)).state;
  assert.equal(s.level, 0, '带宽受限不降');
  // 没有受限原因（none / 空）且编码器不忙：也不降
  for (let i = 0; i < 10; i++) s = R.autoResStep(s, { ...ramp, limit: 'none' }, (now += 1000)).state;
  assert.equal(s.level, 0);
  // CPU 受限：WebRTC 报 cpu，或者每秒编码耗时占满（busy，哪怕报的是 bandwidth）→ 降
  s = R.createAutoResState();
  for (let i = 0; i < 2; i++) s = R.autoResStep(s, { ...ramp, limit: 'cpu' }, (now += 1000)).state;
  assert.equal(s.level, 1);
  s = R.createAutoResState();
  for (let i = 0; i < 2; i++) s = R.autoResStep(s, { ...ramp, limit: 'bandwidth', busy: true }, (now += 1000)).state;
  assert.equal(s.level, 1);
  assert.equal(R.cpuLimited({ limit: 'cpu' }), true);
  assert.equal(R.cpuLimited({ limit: 'bandwidth' }), false);
  assert.equal(R.cpuLimited({ busy: true }), true);
});

test('0.1.10：降档后帧率稳定 ≥ 25fps 约 5 秒就逐级升回（gwin 现场停在 960×540 不回升）', () => {
  const A = R.AUTO_RES;
  let now = 100000;
  // 已降到 scale 2.00（level 3），编码回到 27fps，QP 偏高（码率还紧）、编码器不忙
  let s = { ...R.createAutoResState(), level: 3, changedAt: now };
  const back = { cap: 30, enc: 27, qp: 80, encMs: 6, kbPerFrame: 5, pixels: 960 * 540, codec: 'video/VP8', maxFps: 60, limit: 'bandwidth' };
  const ups = [];
  for (let i = 0; i < 30 && s.level; i++) {
    const r = R.autoResStep(s, back, (now += 1000)); s = r.state;
    if (r.changed) ups.push([r.action, s.level, now - 100000]);
  }
  assert.deepEqual(ups.map((u) => u[1]), [2, 1, 0], '每次只升一级');
  assert.ok(ups.every((u) => u[0] === 'up'));
  assert.ok(ups[0][2] >= A.STEADY_GAP && ups[0][2] <= A.STEADY_GAP + 1000, '约 5 秒升第一级：' + ups[0][2]);
  assert.ok(ups[2][2] <= 20000, '20 秒内回到原分辨率：' + ups[2][2]);
  // 中间掉到 25 以下要重新计
  s = { ...R.createAutoResState(), level: 2, changedAt: now };
  for (let i = 0; i < 4; i++) s = R.autoResStep(s, back, (now += 1000)).state;
  s = R.autoResStep(s, { ...back, enc: 18 }, (now += 1000)).state;
  for (let i = 0; i < 4; i++) s = R.autoResStep(s, back, (now += 1000)).state;
  assert.equal(s.level, 2);
  s = R.autoResStep(s, back, (now += 1000)).state;
  assert.equal(s.level, 1);
  // 流畅档上限 30fps：按 0.85 × 30 = 25.5 算稳定
  s = { ...R.createAutoResState(), level: 1, changedAt: now };
  for (let i = 0; i < 6; i++) s = R.autoResStep(s, { ...back, enc: 26, maxFps: 30 }, (now += 1000)).state;
  assert.equal(s.level, 0);
});

test('受限原因：取这一秒 qualityLimitationDurations 增量最多的；没有时长统计用瞬时原因', () => {
  const prev = { limitDur: { none: 10, cpu: 1, bandwidth: 2, other: 0 } };
  assert.equal(R.limitReason(prev, { limit: 'none', limitDur: { none: 10.2, cpu: 1, bandwidth: 2.8, other: 0 } }), 'bandwidth');
  assert.equal(R.limitReason(prev, { limit: 'bandwidth', limitDur: { none: 10.1, cpu: 1.9, bandwidth: 2, other: 0 } }), 'cpu');
  assert.equal(R.limitReason(prev, { limit: 'cpu', limitDur: { none: 11, cpu: 1, bandwidth: 2, other: 0 } }), 'none');
  assert.equal(R.limitReason(null, { limit: 'bandwidth', limitDur: null }), 'bandwidth');
  assert.equal(R.limitReason({}, { limit: 'cpu' }), 'cpu');
  assert.equal(R.limitReason(null, null), '');
});

test('带宽估计暴跌：几秒内目标码率掉到最近最高值的 1/4 以下才算；期间不降不升', () => {
  assert.equal(R.bweDropped([5e6, 4.9e6, 5e6], 32e3), true);
  assert.equal(R.bweDropped([5e6, 4.9e6, 5e6], 2.8e6), false, '正常波动');
  // 持续低（弱网）：最近几秒都低，不算暴跌，照常降分辨率
  assert.equal(R.bweDropped([4e5, 3.5e5, 4e5, 3.8e5, 4e5, 4e5, 3.9e5, 4e5], 3.7e5), false);
  // 只看最近 WINDOW 秒
  const old = [5e6].concat(new Array(R.BWE_DROP.WINDOW).fill(2e5));
  assert.equal(R.bweDropped(old, 1.5e5), false);
  assert.equal(R.bweDropped([], 1e5), false);
  assert.equal(R.bweDropped([5e6], 0), false);
  // 暴跌期间：掉帧也不降、平静也不升
  const fast = { cap: 36, enc: 1, qp: 208, codec: 'video/AV1', busy: false, encMs: 142, bweDrop: true, limit: 'cpu' };
  let s = R.createAutoResState();
  for (let i = 0; i < 10; i++) s = R.autoResStep(s, fast, 100000 + i * 1000).state;
  assert.equal(s.level, 0);
  s = { ...R.createAutoResState(), level: 2, changedAt: 0 };
  for (let i = 0; i < 10; i++) s = R.autoResStep(s, { cap: 2, enc: 2, bweDrop: true }, 100000 + i * 1000).state;
  assert.equal(s.level, 2);
});

test('AV1 退回 VP8：每帧超过 50ms 且每秒编码耗时 ≥ 700ms（CPU 真的满了）连续 3 秒；带宽崩时的 1fps × 142ms 不算', () => {
  let st = null;
  // gwin 带宽正常时 1080p 快速滚动：每帧 56ms × 17fps ≈ 950ms/s
  const slow = { codec: 'video/AV1', encMs: 56, enc: 17, cap: 27 };
  for (let i = 0; i < R.CODEC_FALLBACK.AFTER - 1; i++) {
    const r = R.codecFallbackStep(st, slow);
    st = r.state;
    assert.equal(r.fallback, false);
  }
  assert.equal(R.codecFallbackStep(st, slow).fallback, true);
  // 中间有一秒正常就重新计
  st = R.codecFallbackStep(st, { codec: 'video/AV1', encMs: 20, enc: 30, cap: 30 }).state;
  assert.equal(st.slow, 0);
  // 带宽估计崩：每帧 142ms 但一秒只出 1 帧（每秒 142ms，CPU 很闲）——不退
  st = null;
  for (let i = 0; i < 10; i++) st = R.codecFallbackStep(st, { codec: 'video/AV1', encMs: 142, enc: 1, cap: 34 }).state;
  assert.equal(st.slow, 0);
  // 一秒一帧都没出：没有信息，计数不变
  st = R.codecFallbackStep({ slow: 2 }, { codec: 'video/AV1', encMs: null, enc: 0, cap: 35 }).state;
  assert.equal(st.slow, 2);
  // 带宽估计暴跌期间清零
  assert.equal(R.codecFallbackStep({ slow: 2 }, { ...slow, bweDrop: true }).state.slow, 0);
  // VP8 不退；画面静止时不算
  assert.equal(R.codecFallbackStep({ slow: 99 }, { codec: 'video/VP8', encMs: 70, enc: 12, cap: 30 }).fallback, false);
  assert.equal(R.codecFallbackStep({ slow: 2 }, { codec: 'video/AV1', encMs: 70, enc: 14, cap: 12 }).fallback, false);
});

test('AV1 退回 VP8 时同时降一级分辨率（已降过就保持），算一次「降」', () => {
  const s0 = R.createAutoResState();
  assert.equal(R.autoResFallbackLevel(s0), 1);
  assert.equal(R.autoResFallbackLevel({ ...s0, level: 2 }), 2);
  const s1 = R.autoResAt(s0, 1, 5000);
  assert.equal(s1.level, 1);
  assert.equal(s1.changedAt, 5000);
  assert.equal(R.autoResFactor(s1), R.AUTO_RES.FACTORS[1]);
  // 刚降过：DOWN_GAP 内不会再降
  const fast = { cap: 36, enc: 8, qp: 106, codec: 'video/VP8' };
  let s = s1;
  for (let t = 6000; t < 5000 + R.AUTO_RES.DOWN_GAP; t += 1000) s = R.autoResStep(s, fast, t).state;
  assert.equal(s.level, 1);
  // 级别没变时不改 changedAt
  assert.equal(R.autoResAt({ ...s0, level: 2, changedAt: 100 }, 2, 9000).changedAt, 100);
});

test('退回 VP8 后再试 AV1：过了等待时间且画面平静 5 秒；再退回时等待翻倍，最多 RETRY_MAX', () => {
  const C = R.CODEC_FALLBACK;
  assert.equal(R.codecRetryWait(0, 0), C.RETRY);
  assert.equal(R.codecRetryWait(C.RETRY, 30000), C.RETRY * 2);
  assert.equal(R.codecRetryWait(C.RETRY_MAX, 30000), C.RETRY_MAX);
  assert.equal(R.codecRetryWait(C.RETRY * 4, C.RETRY_MAX + 1), C.RETRY, 'AV1 撑了很久才退回：从头算');
  const idle = { cap: 33, enc: 33, qp: 20, encMs: 8, kbPerFrame: 1.5, pixels: 1920 * 1080, codec: 'video/VP8', maxFps: 60 };
  const busy = { cap: 36, enc: 30, qp: 95, encMs: 15, kbPerFrame: 17, pixels: 1920 * 1080, codec: 'video/VP8', maxFps: 60 };
  let st = { since: 0, wait: C.RETRY, quiet: 0 };
  let r;
  // 等待时间内平静也不试
  for (let t = 1000; t < C.RETRY; t += 1000) { r = R.codecRetryStep(st, idle, t); st = r.state; assert.equal(r.retry, false); }
  // 到时间了但在滚动：不试
  for (let t = C.RETRY; t < C.RETRY + 10000; t += 1000) { r = R.codecRetryStep(st, busy, t); st = r.state; assert.equal(r.retry, false); }
  let t = C.RETRY + 10000;
  for (let i = 0; i < C.RETRY_QUIET - 1; i++) { r = R.codecRetryStep(st, idle, (t += 1000)); st = r.state; assert.equal(r.retry, false); }
  assert.equal(R.codecRetryStep(st, idle, (t += 1000)).retry, true);
  // 带宽估计暴跌期间不试
  assert.equal(R.codecRetryStep({ since: 0, wait: 1, quiet: 10 }, { ...idle, bweDrop: true }, C.RETRY_MAX).retry, false);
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

test('发送端带宽估计起点 / 下限：写进 answer 里视频编码器的 fmtp，其余行（含指纹、换行符）原样', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const FIX = path.join(__dirname, '..', 'fixtures', 'sdp');
  const ext = 'x-google-start-bitrate=2000;x-google-min-bitrate=400';
  for (const f of ['chromium-answer.sdp', 'chromium-answer-candidates.sdp', 'rust-viewer-webkit-answer.sdp']) {
    const sdp = fs.readFileSync(path.join(FIX, f), 'utf8');
    const out = R.withSendBitrate(sdp, 2000, 400);
    assert.deepEqual(R.sdpFingerprintList(out), R.sdpFingerprintList(sdp), f + ' 指纹不变');
    // 删掉新增 / 追加的部分应和原文一样（只加了这两个参数）
    const back = out.split(/(\r\n|\n)/).reduce((acc, x, i, arr) => {
      if (i % 2) return acc;
      if (new RegExp('^a=fmtp:\\d+ ' + ext + '$').test(x)) return acc; // 补的行（连同后面的换行）
      return acc + x.replace(';' + ext, '') + (arr[i + 1] || '');
    }, '');
    assert.equal(back, sdp, f + ' 其余原样');
    assert.equal(R.withSendBitrate(out, 2000, 400), out, f + ' 重复处理结果不变');
    // 视频 m 段里每个 VP8 / AV1 / H264 都带上
    const lines = out.split(/\r?\n/);
    const pts = lines.map((l) => /^a=rtpmap:(\d+) (VP8|AV1|H264)\//.exec(l)).filter(Boolean).map((m) => m[1]);
    assert.ok(pts.length >= 2, f);
    for (const pt of pts) {
      const fm = lines.filter((l) => l.startsWith('a=fmtp:' + pt + ' '));
      assert.equal(fm.length, 1, f + ' pt ' + pt + ' 只有一行 fmtp');
      assert.ok(fm[0].endsWith(ext), fm[0]);
    }
    // rtx / red / 音频不动
    assert.ok(!lines.some((l) => /x-google/.test(l) && /apt=/.test(l)), f + ' rtx 不加');
    assert.ok(!lines.some((l) => /x-google/.test(l) && /opus|minptime/i.test(l)), f + ' 音频不加');
  }
});

test('发送端带宽估计：已有的同名参数替换掉；只给其中一个；非字符串 / 空串原样返回', () => {
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96 45\r\na=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-min-bitrate=30;x-google-start-bitrate=100\r\n' +
    'a=rtpmap:45 AV1/90000\r\na=fmtp:45\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=rtpmap:96 VP8/90000\r\n';
  const out = R.withSendBitrate(sdp, 1500, 0);
  assert.match(out, /a=fmtp:96 x-google-start-bitrate=1500\r\n/);
  assert.match(out, /a=fmtp:45 x-google-start-bitrate=1500\r\n/, '没有参数的 fmtp 行');
  assert.ok(!/min-bitrate/.test(out), '旧值去掉、没给的不加');
  assert.ok(out.endsWith('m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=rtpmap:96 VP8/90000\r\n'), '非视频段不动');
  assert.equal(R.withSendBitrate(sdp, 0, 0), sdp);
  assert.equal(R.withSendBitrate('', 2000, 400), '');
  assert.equal(R.withSendBitrate(null, 2000, 400), null);
  assert.ok(R.SEND_BWE.START_KBPS > 300 && R.SEND_BWE.MIN_KBPS >= 300, '起点高于 WebRTC 默认 300K，下限不低于 ABR 下限');
});

test('起步先用 VP8：首帧后画面平静 2 秒换 AV1；一开始就在滚动（VP8 码率不够）2 秒立即换；最多等 10 秒；带宽暴跌期间不计', () => {
  const t0 = 1000;
  const quiet = { cap: 33, enc: 33, qp: 15, codec: 'video/VP8', kbPerFrame: 0.6, pixels: 1920 * 1080, maxFps: 60 };
  const starving = { cap: 36, enc: 3, qp: 106, codec: 'video/VP8', kbPerFrame: 40, pixels: 1920 * 1080, maxFps: 60 };
  const moving = { cap: 36, enc: 30, qp: 60, codec: 'video/VP8', kbPerFrame: 8, pixels: 1920 * 1080, maxFps: 60 };
  let s = R.createCodecWarm(t0);
  let r = R.codecWarmStep(s, quiet, t0 + 2000);
  assert.equal(r.done, false);
  r = R.codecWarmStep(r.state, quiet, t0 + 3000);
  assert.deepEqual([r.done, r.why], [true, 'quiet']);
  // 平静被打断要重新计
  r = R.codecWarmStep(R.createCodecWarm(t0), quiet, t0 + 2000);
  r = R.codecWarmStep(r.state, moving, t0 + 3000);
  r = R.codecWarmStep(r.state, quiet, t0 + 4000);
  assert.equal(r.done, false);
  // 滚动：VP8 QP 到顶、丢帧
  r = R.codecWarmStep(R.createCodecWarm(t0), starving, t0 + 2000);
  assert.equal(r.done, false);
  r = R.codecWarmStep(r.state, starving, t0 + 3000);
  assert.deepEqual([r.done, r.why], [true, 'starve']);
  // 带宽估计暴跌期间不计
  r = R.codecWarmStep(R.createCodecWarm(t0), { ...starving, bweDrop: true }, t0 + 2000);
  r = R.codecWarmStep(r.state, { ...starving, bweDrop: true }, t0 + 3000);
  assert.equal(r.done, false);
  // 一直在动但不缺码率：最多 10 秒
  r = R.codecWarmStep(R.createCodecWarm(t0), moving, t0 + 9000);
  assert.equal(r.done, false);
  r = R.codecWarmStep(r.state, moving, t0 + R.CODEC_WARM.MAX);
  assert.deepEqual([r.done, r.why], [true, 'timeout']);
  assert.equal(R.codecWarmStep(null, null, t0).done, false, '没有采样');
});

test('抓屏极慢（对方没有显示器）：动鼠标时连续 4 秒平均采集 ≤ 2.5fps 才判定；不动鼠标、抓屏正常、锁屏抓不到都不算', () => {
  const run = (samples) => {
    let s = R.createSlowCapture();
    const out = [];
    for (const x of samples) {
      const r = R.slowCaptureStep(s, { dt: 1, ...x });
      s = r.state;
      out.push(r.slow);
    }
    return out;
  };
  // win188 现场：每帧约 630ms + CPU 节流，约 0.8–1.6fps
  const slow = [{ cap: 1, moves: 30 }, { cap: 0, moves: 30 }, { cap: 2, moves: 30 }, { cap: 1, moves: 30 }];
  assert.deepEqual(run(slow), [false, false, false, true]);
  // 继续慢：窗口滑动，下一秒还是 true
  assert.deepEqual(run([...slow, { cap: 1, moves: 25 }]).slice(-1), [true]);
  // 只有 3 秒
  assert.deepEqual(run(slow.slice(0, 3)), [false, false, false]);
  // 中间有一秒没动鼠标（静止画面本来就不出帧）：重新计
  assert.deepEqual(run([slow[0], slow[1], { cap: 0, moves: 0 }, slow[2], slow[3]]), [false, false, false, false, false]);
  // 鼠标移动太少
  assert.deepEqual(run(slow.map((x) => ({ ...x, moves: 4 }))), [false, false, false, false]);
  // 抓屏正常：动鼠标时 20–60fps
  assert.deepEqual(run(slow.map(() => ({ cap: 30, moves: 30 }))), [false, false, false, false]);
  // 某一秒正常（> 5fps）就重新计
  assert.deepEqual(run([slow[0], slow[1], { cap: 12, moves: 30 }, slow[2], slow[3]]), [false, false, false, false, false]);
  // 锁屏 / UAC 安全桌面：一帧都抓不到，不算「没有显示器」
  assert.deepEqual(run(slow.map((x) => ({ ...x, cap: 0 }))), [false, false, false, false]);
  // 4 秒平均 3fps（> 2.5）不算
  assert.deepEqual(run(slow.map((x) => ({ ...x, cap: 3 }))), [false, false, false, false]);
  // 采样无效（重新抓屏期间）不改变状态
  const st = { secs: 2, frames: 2, dt: 2 };
  assert.equal(R.slowCaptureStep(st, { cap: null, dt: 1, moves: 30 }).state, st);
  assert.equal(R.slowCaptureStep(st, null).state, st);
  // dt 不是 1 秒：按每秒移动次数算
  assert.equal(R.slowCaptureStep(null, { cap: 1, dt: 2, moves: 8 }).state.secs, 0, '每秒 4 次不算在动');
  // 控制端提示
  assert.match(R.slowCaptureText(1.2), /每秒约 1 帧/);
  assert.match(R.slowCaptureText(0.4), /每秒约 1 帧/);
  assert.match(R.slowCaptureText(), /没有接显示器/);
});

test('抓屏极慢：鼠标移动次数取「收到的」和「指针真正动了的」较小者（注入失败、指针没动不算）', () => {
  assert.equal(R.slowCaptureMoves(30, 25), 25);
  assert.equal(R.slowCaptureMoves(30, 0), 0);
  assert.equal(R.slowCaptureMoves(3, 20), 3);
  assert.equal(R.slowCaptureMoves(undefined, 10), 0);
  // mac 没给辅助功能权限：控制端一直在动鼠标、指针不动，静止画面只按变化出帧（约 1fps）→ 不判定
  let s = null;
  for (let i = 0; i < 6; i++) {
    const r = R.slowCaptureStep(s, { cap: 1, dt: 1, moves: R.slowCaptureMoves(30, 0) });
    s = r.state;
    assert.equal(r.slow, false);
  }
  // 指针真的在动（没有显示器、DXGI 每帧等 500ms）→ 照样判定
  s = null;
  let slow = false;
  for (let i = 0; i < 4; i++) {
    const r = R.slowCaptureStep(s, { cap: 1, dt: 1, moves: R.slowCaptureMoves(30, 25) });
    s = r.state;
    slow = slow || r.slow;
  }
  assert.equal(slow, true);
});

test('画面刚停下时临时提高采集帧率下限（补刷新帧让糊帧变清楚）；没动过、没有显示器的 1fps 抓屏不触发', () => {
  const B = R.REFRESH_BOOST;
  const run = (caps, t0 = 0) => {
    let s = R.createRefreshBoost();
    return caps.map((cap, i) => {
      const r = R.refreshBoostStep(s, cap, t0 + i * 1000);
      s = r.state;
      return (r.on ? 'on' : 'off') + (r.changed ? '*' : '');
    });
  };
  // 拖窗口 3 秒后停下：停下那一秒开（改一次约束），MS 后撤（再改一次）
  const secs = B.MS / 1000;
  const out = run([30, 35, 30, 1, ...Array(secs + 1).fill(1)]);
  assert.deepEqual(out.slice(0, 4), ['off', 'off', 'off', 'on*']);
  assert.equal(out.filter((x) => x.endsWith('*')).length, 2, '只改两次约束');
  assert.equal(out.at(-1), 'off');
  assert.equal(out.indexOf('off*'), 3 + secs);
  // 开着期间刷新帧 5fps：不算在动，也不算停下，不续期
  assert.deepEqual(run([30, 1, B.FPS, B.FPS]).slice(1), ['on*', 'on', 'on']);
  // 开着时又动起来：续期，不撤也不重改约束；再停下后从那时起再算 MS
  const again = run([30, 1, 30, 30, 1, ...Array(secs).fill(1)]);
  assert.deepEqual(again.slice(0, 5), ['off', 'on*', 'on', 'on', 'on']);
  assert.equal(again.at(-1), 'off*', '最后一次停下后 MS 才撤');
  // 一直静止 / 只有光标小变化：不开
  assert.ok(run([1, 1, 2, 1, 0, 1]).every((x) => x === 'off'));
  // 没有显示器（DXGI 每帧等 500ms，约 1fps）一直在动鼠标：采集到不了 MOVING_CAP，不开
  assert.ok(run([1, 2, 1, 1, 2, 1, 1]).every((x) => x === 'off'));
  // 慢慢变化（3–11fps）不算停下
  assert.ok(run([30, 8, 6, 4, 3]).every((x) => x === 'off'));
  // 采样无效（重新抓屏期间）不改变状态
  const st = { moving: true, until: 0 };
  assert.equal(R.refreshBoostStep(st, null, 0).state, st);
  assert.equal(R.refreshBoostStep(st, NaN, 0).changed, false);
  assert.equal(R.refreshBoostStep(null, 1, 0).on, false);
});
