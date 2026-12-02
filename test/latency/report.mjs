// 把 measure.mjs 的原始结果算成各环节耗时（ms），并打印成表。
// 也可以单独跑：node test/latency/report.mjs <结果.json>  重新出报告。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function quant(arr) {
  const a = arr.filter((x) => typeof x === 'number' && isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const q = (p) => {
    const i = (a.length - 1) * p;
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  };
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return { n: a.length, min: a[0], p50: q(0.5), p90: q(0.9), max: a[a.length - 1], mean };
}

function d(a, b) { return typeof a === 'number' && typeof b === 'number' ? a - b : null; }

function delta(s1, s0, key) {
  const a = s1 && s1[key];
  const b = s0 && s0[key];
  return typeof a === 'number' && typeof b === 'number' ? a - b : null;
}
function ratioMs(s1, s0, num, den) {
  const n = delta(s1, s0, num);
  const m = delta(s1, s0, den);
  return n != null && m ? (n / m) * 1000 : null;
}

/** 接收端统计（两次快照之差） */
function viewerStats(st0, st1) {
  const a = st0 && st0.inbound;
  const b = st1 && st1.inbound;
  if (!a || !b) return null;
  const dt = (b.timestamp - a.timestamp) / 1000;
  return {
    seconds: dt,
    decoder: b.decoderImplementation,
    codec: b.codecId,
    size: `${b.frameWidth}×${b.frameHeight}`,
    recvFps: delta(b, a, 'framesReceived') / dt,
    decodedFps: delta(b, a, 'framesDecoded') / dt,
    kbps: (delta(b, a, 'bytesReceived') * 8) / dt / 1000,
    jitterBufferMs: ratioMs(b, a, 'jitterBufferDelay', 'jitterBufferEmittedCount'),
    jitterBufferTargetMs: ratioMs(b, a, 'jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
    jitterBufferMinMs: ratioMs(b, a, 'jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
    decodeMs: ratioMs(b, a, 'totalDecodeTime', 'framesDecoded'),
    processingMs: ratioMs(b, a, 'totalProcessingDelay', 'framesDecoded'),
    assemblyMs: ratioMs(b, a, 'totalAssemblyTime', 'framesAssembledFromMultiplePackets'),
    interFrameMs: ratioMs(b, a, 'totalInterFrameDelay', 'framesDecoded'),
    framesDropped: delta(b, a, 'framesDropped'),
    freezes: delta(b, a, 'freezeCount'),
    packetsLost: delta(b, a, 'packetsLost'),
    nacks: delta(b, a, 'nackCount'),
    plis: delta(b, a, 'pliCount'),
    jitterMs: typeof b.jitter === 'number' ? b.jitter * 1000 : null,
    rttMs: st1.pair && typeof st1.pair.currentRoundTripTime === 'number' ? st1.pair.currentRoundTripTime * 1000 : null,
    path: st1.local && st1.remote ? `${st1.local.type}/${st1.local.protocol} ⇄ ${st1.remote.type}/${st1.remote.protocol}` : null,
  };
}

/** 被控端统计（host-cdp 快照之差） */
function hostStats(h0, h1) {
  const a = h0 && h0.outbound;
  const b = h1 && h1.outbound;
  if (!a || !b) return null;
  const dt = (b.timestamp - a.timestamp) / 1000;
  const sa = h0.source || {};
  const sb = h1.source || {};
  return {
    seconds: dt,
    encoder: b.encoderImplementation,
    size: `${b.frameWidth}×${b.frameHeight}`,
    captureFps: sa.id === sb.id && typeof sb.frames === 'number' ? (sb.frames - sa.frames) / dt : sb.framesPerSecond,
    captureSize: sb.width ? `${sb.width}×${sb.height}` : null,
    encodedFps: delta(b, a, 'framesEncoded') / dt,
    sentFps: delta(b, a, 'framesSent') / dt,
    encodeMs: ratioMs(b, a, 'totalEncodeTime', 'framesEncoded'),
    packetSendDelayMs: ratioMs(b, a, 'totalPacketSendDelay', 'packetsSent'),
    kbps: (delta(b, a, 'bytesSent') * 8) / dt / 1000,
    targetKbps: b.targetBitrate ? b.targetBitrate / 1000 : null,
    qualityLimitation: b.qualityLimitationReason,
    limitDurations: b.qualityLimitationDurations,
    hugeFrames: delta(b, a, 'hugeFramesSent'),
    keyFrames: delta(b, a, 'keyFramesEncoded'),
  };
}

/**
 * 解析接收端 googTimingFrameInfo（WebRTC TimingFrameInfo::ToString）：
 * rtp, capture, encodeStart, encodeFinish, packetizationFinish, pacerExit, network, network2,
 * receiveStart, receiveFinish, decodeStart, decodeFinish, render, isOutlier, isTimerTriggered
 * 发送端各时刻由 RTP 扩展里的差值推出、按估计的时钟偏移换到接收端时钟，所以「网络」一段含对时误差。
 */
function timingFrames(list) {
  const rows = (list || []).map((s) => s.split(',').map(Number)).filter((a) => a.length >= 13 && a[1] > 0);
  const col = (f) => quant(rows.map(f));
  return {
    n: rows.length,
    captureToEncodeStart: col((a) => a[2] - a[1]),
    encode: col((a) => a[3] - a[2]),
    packetize: col((a) => a[4] - a[3]),
    pacer: col((a) => a[5] - a[4]),
    network: col((a) => a[8] - a[5]),
    receiveSpread: col((a) => a[9] - a[8]),
    jitterBufferWait: col((a) => a[10] - a[9]),
    decode: col((a) => a[11] - a[10]),
    decodeToRender: col((a) => a[12] - a[11]),
    captureToRender: col((a) => a[12] - a[1]),
  };
}

/** 探针日志和试验对上号：按顺序找坐标一致的 WM_MOUSEMOVE 记录 */
function matchProbe(trials, probe, screen, state) {
  let k = state.k;
  for (const tr of trials) {
    if (tr.sx == null) continue;
    const px = Math.round(Math.min(tr.sx * screen.w, screen.w - 1));
    const py = Math.round(Math.min(tr.sy * screen.h, screen.h - 1));
    for (let j = k; j < probe.length; j++) {
      if (Math.abs(probe[j].x - px) <= 1 && Math.abs(probe[j].y - py) <= 1) {
        tr.probeLog = probe[j];
        k = j + 1;
        break;
      }
    }
  }
  state.k = k;
}

/** 被控端事件（host-cdp）和试验对上号：渲染进程收到 mm、主进程 handle、setPosition 完成 */
function matchHost(trials, events) {
  if (!events) return;
  const recv = events.recv || [];
  const inj = events.inject || [];
  const hd = events.handle || [];
  let a = 0;
  let b = 0;
  let c = 0;
  for (const tr of trials) {
    if (tr.sx == null) continue;
    for (let j = a; j < recv.length; j++) {
      if (Math.abs(recv[j].x - tr.sx) < 1e-6 && Math.abs(recv[j].y - tr.sy) < 1e-6) { tr.hostRecv = recv[j].t; a = j + 1; break; }
    }
    for (let j = b; j < inj.length; j++) {
      if (Math.abs(inj[j].x - tr.sx) < 1e-6 && Math.abs(inj[j].y - tr.sy) < 1e-6) { tr.hostInject = inj[j]; b = j + 1; break; }
    }
    for (let j = c; j < hd.length; j++) {
      if (Math.abs(hd[j].x - tr.sx) < 1e-6 && Math.abs(hd[j].y - tr.sy) < 1e-6) { tr.hostHandle = hd[j].t; c = j + 1; break; }
    }
  }
}

export function summarize(result) {
  const out = { label: result.label, startedAt: result.startedAt, runs: [] };
  const probeState = { k: 0 }; // 探针日志是整次测量共用的，按顺序往后对
  for (const run of result.runs) {
    const trials = run.trials;
    matchProbe(trials, result.probe || [], result.screen || { w: 1920, h: 1080 }, probeState);
    matchHost(trials, run.hostEvents);
    const T = result.timeOrigin || 0;
    const rtts = run.rtts || [];
    const rttQ = quant(rtts);
    // 对时：被控端时钟 = 本机时钟 + offset。用「被控端收到 mm」（没有 host-cdp 时用探针收到 WM_MOUSEMOVE，含注入耗时）
    // 减「本机发出」的最小值，再减去最小 RTT 的一半（假设去回对称）。
    const fwdRaw = trials.map((tr) => {
      const h = tr.hostRecv != null ? tr.hostRecv : tr.probeLog ? tr.probeLog.t0 : null;
      return h != null && tr.tSend != null ? h - (T + tr.tSend) : null;
    });
    const fwdQ = quant(fwdRaw);
    const offset = fwdQ && rttQ ? fwdQ.min - rttQ.min / 2 : null;
    const toLocal = (hostT) => (offset != null && hostT != null ? hostT - offset - T : null); // → 本机 performance.now 时间轴

    const row = (sel) => quant(trials.map(sel));
    const cross = trials.filter((t) => t.kind === 'cross');
    const same = trials.filter((t) => t.kind === 'same');
    const rowOf = (list, sel) => quant(list.map(sel));
    const s = {
      quality: run.quality,
      trials: trials.length,
      ok: { probe: cross.filter((t) => t.probeAt).length + '/' + cross.length, cursorCross: cross.filter((t) => t.cursorAt).length + '/' + cross.length, cursorSame: same.filter((t) => t.cursorAt).length + '/' + same.length, cur: trials.filter((t) => t.tCur != null).length + '/' + trials.length, probeLog: trials.filter((t) => t.probeLog).length + '/' + trials.length, hostRecv: trials.filter((t) => t.hostRecv != null).length },
      badPre: trials.filter((t) => t.preState && t.preState.cur).length,
      rttApp: rttQ,
      e2e: {
        // 主指标：事件 → 画面帧提交合成（presentationTime，不含本机显示器扫描）
        probePresent: rowOf(cross, (t) => t.probeAt && d(t.probeAt.pt, t.tEvt)),
        cursorPresentCross: rowOf(cross, (t) => t.cursorAt && d(t.cursorAt.pt, t.tEvt)),
        cursorPresentSame: rowOf(same, (t) => t.cursorAt && d(t.cursorAt.pt, t.tEvt)),
        probeExpectedDisplay: rowOf(cross, (t) => t.probeAt && d(t.probeAt.edt, t.tEvt)),
        curMsg: row((t) => d(t.tCur, t.tEvt)),
      },
      split: {
        evtToSend: row((t) => d(t.tSend, t.tEvt)),
        sendToHostRecv: row((t) => (t.hostRecv != null ? toLocal(t.hostRecv) - t.tSend : null)),
        hostRecvToMainHandle: row((t) => (t.hostRecv != null && t.hostHandle != null ? t.hostHandle - t.hostRecv : null)),
        mainHandleToInjectStart: row((t) => (t.hostHandle != null && t.hostInject ? t.hostInject.t0 - t.hostHandle : null)),
        hostRecvToInjectDone: row((t) => (t.hostRecv != null && t.hostInject ? t.hostInject.t1 - t.hostRecv : null)),
        injectCall: row((t) => (t.hostInject ? t.hostInject.t1 - t.hostInject.t0 : null)),
        injectDoneToProbeMove: row((t) => (t.hostInject && t.probeLog ? t.probeLog.t0 - t.hostInject.t1 : null)),
        hostRecvToProbeMove: row((t) => (t.hostRecv != null && t.probeLog ? t.probeLog.t0 - t.hostRecv : null)),
        sendToProbeMove: row((t) => (t.probeLog ? toLocal(t.probeLog.t0) - t.tSend : null)),
        probePaint: rowOf(cross, (t) => (t.probeLog ? t.probeLog.t1 - t.probeLog.t0 : null)),
        // 探针画完 → 带变化的帧最后一个包到达本机（抓屏等待 + 编码 + 发送排队 + 回程网络）
        probePaintedToRecv: rowOf(cross, (t) => (t.probeAt && t.probeLog ? t.probeAt.rt - toLocal(t.probeLog.t1) : null)),
        cursorMovedToRecvSame: rowOf(same, (t) => (t.cursorAt && t.probeLog ? t.cursorAt.rt - toLocal(t.probeLog.t0) : null)),
        // 帧的采集时刻（Chrome 按 RTCP SR 换算到本机时钟，有误差）
        probePaintedToCapture: rowOf(cross, (t) => (t.probeAt && t.probeAt.ct && t.probeLog ? t.probeAt.ct - toLocal(t.probeLog.t1) : null)),
        captureToRecv: rowOf(cross, (t) => (t.probeAt && t.probeAt.ct ? t.probeAt.rt - t.probeAt.ct : null)),
        recvToPresentProbe: rowOf(cross, (t) => t.probeAt && d(t.probeAt.pt, t.probeAt.rt)),
        recvToPresentCursorSame: rowOf(same, (t) => t.cursorAt && d(t.cursorAt.pt, t.cursorAt.rt)),
        evtToRecvProbe: rowOf(cross, (t) => t.probeAt && d(t.probeAt.rt, t.tEvt)),
        evtToRecvCursorSame: rowOf(same, (t) => t.cursorAt && d(t.cursorAt.rt, t.tEvt)),
        // 发出后第一个到达的帧（不一定含变化）：看有没有「等帧」
        evtToFirstFrameRecv: row((t) => t.firstFrame && d(t.firstFrame.rt, t.tEvt)),
        cursorLagBehindProbe: rowOf(cross, (t) => (t.cursorAt && t.probeAt ? t.cursorAt.pt - t.probeAt.pt : null)),
      },
      clockOffsetMs: offset,
      viewer: viewerStats(run.stats0, run.stats1),
      timingFrames: timingFrames(run.timing),
      host: hostStats(run.host0, run.host1),
    };
    // 帧到达间隔
    const fr = run.frames || [];
    const gaps = [];
    for (let i = 1; i < fr.length; i++) if (fr[i].rt != null && fr[i - 1].rt != null) gaps.push(fr[i].rt - fr[i - 1].rt);
    s.frameRecvGap = quant(gaps);
    s.frameCount = fr.length;
    out.runs.push(s);
  }
  return out;
}

const f1 = (x) => (x == null ? '--' : x.toFixed(1));
function line(name, q) {
  if (!q) return `  ${name.padEnd(34)} --`;
  return `  ${name.padEnd(34)} p50 ${f1(q.p50).padStart(6)}  p90 ${f1(q.p90).padStart(6)}  mean ${f1(q.mean).padStart(6)}  min ${f1(q.min).padStart(6)}  max ${f1(q.max).padStart(6)}  n=${q.n}`;
}

export function printReport(sum) {
  for (const r of sum.runs) {
    console.log(`\n=== 画质 ${r.quality}  试验 ${r.trials}  成功 探针${r.ok.probe} 光标(跨)${r.ok.cursorCross} 光标(同)${r.ok.cursorSame} cur${r.ok.cur} 探针日志${r.ok.probeLog} 被控端打点${r.ok.hostRecv}  起点就有光标${r.badPre}`);
    console.log(line('ctrl RTT（ping/pong）', r.rttApp));
    console.log('端到端（事件 → 帧提交合成）：');
    console.log(line('探针指示块变色', r.e2e.probePresent));
    console.log(line('光标到位（同时有画面变化）', r.e2e.cursorPresentCross));
    console.log(line('光标到位（只有光标动）', r.e2e.cursorPresentSame));
    console.log(line('探针（预计显示时刻）', r.e2e.probeExpectedDisplay));
    console.log(line('收到对方光标坐标 cur', r.e2e.curMsg));
    console.log('拆分：');
    for (const [k, v] of Object.entries(r.split)) console.log(line(k, v));
    console.log(`  对时偏移 ${f1(r.clockOffsetMs)} ms；帧到达间隔 ${r.frameRecvGap ? `p50 ${f1(r.frameRecvGap.p50)} p90 ${f1(r.frameRecvGap.p90)} max ${f1(r.frameRecvGap.max)}` : '--'}（${r.frameCount} 帧）`);
    if (r.timingFrames && r.timingFrames.n) {
      console.log(`接收端 timing frame（Chrome 抽样，${r.timingFrames.n} 帧，capture 起算）：`);
      for (const [k, v] of Object.entries(r.timingFrames)) if (k !== 'n') console.log(line('tf.' + k, v));
    }
    if (r.viewer) console.log('  接收端', JSON.stringify(r.viewer, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
    if (r.host) console.log('  被控端', JSON.stringify(r.host, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  printReport(summarize(result));
}
