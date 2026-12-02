// 注入到控制端 viewer 页面里的测量代码（measure.mjs 用 page.evaluate 注入，要在提交验证码、建立连接之前注入）。
// 不改 viewer 本身：靠包装 RTCDataChannel.send / onmessage、RTCPeerConnection.setRemoteDescription 拿到时刻和连接，
// 用 video.requestVideoFrameCallback 逐帧读画面上指定位置的像素。
// 时刻全部用 performance.now()（同一时钟）；导出时附带 performance.timeOrigin 便于和被控端对时。
/* eslint-disable no-var */
function installLatencyHarness() {
  if (window.__lat) return 'already';
  var now = function () { return performance.now(); };
  var L = window.__lat = {
    timeOrigin: performance.timeOrigin,
    pcs: [],
    ctrl: null,
    trial: null,
    trials: [],
    pings: {},
    rtts: [],
    frames: [],        // 每帧 {pt, rt, ct, pf}，看帧间隔
    recordFrames: false,
    curMsgs: 0,
    timing: [],        // 接收端 googTimingFrameInfo（Chrome 每 ~200ms 抽一帧记录各环节时刻）
  };

  // ---- 发出的消息：记第一条 mm 的时刻和坐标 ----
  var send0 = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (d) {
    var t = now();
    var r = send0.apply(this, arguments);
    if (this.label === 'ctrl') L.ctrl = this;
    // 鼠标移动可能走 ctrl，也可能走新版的 input 通道（不排序、不重传）
    if (this.label === 'ctrl' || this.label === 'input') {
      if (typeof d === 'string' && d.indexOf('{"t":"mm"') === 0) {
        var tr = L.trial;
        if (tr && tr.tEvt != null && tr.tSend == null) {
          try { var m = JSON.parse(d); tr.tSend = t; tr.sx = m.x; tr.sy = m.y; } catch (e) { /* ignore */ }
        }
      }
    }
    return r;
  };

  // ---- 收到的消息：对方光标位置（cur）、我们自己发的 ping 的 pong ----
  function onIn(ch, ev) {
    if (ch.label !== 'ctrl' || typeof ev.data !== 'string') return;
    var t = now();
    if (ev.data.indexOf('{"t":"cur"') === 0) {
      L.curMsgs++;
      var tr = L.trial;
      if (!tr || tr.tSend == null || tr.tCur != null) return;
      var m = JSON.parse(ev.data);
      if (Math.abs(m.x - tr.sx) < 0.002 && Math.abs(m.y - tr.sy) < 0.003) tr.tCur = t;
    } else if (ev.data.indexOf('{"t":"pong"') === 0) {
      var p = JSON.parse(ev.data);
      var s = L.pings[p.ts];
      if (s != null) { L.rtts.push(t - s); delete L.pings[p.ts]; }
    }
  }
  var d = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
  Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
    configurable: true,
    enumerable: d.enumerable,
    get: function () { return d.get.call(this); },
    set: function (fn) {
      var ch = this;
      d.set.call(this, typeof fn === 'function' ? function (ev) {
        try { onIn(ch, ev); } catch (e) { /* ignore */ }
        return fn.apply(this, arguments);
      } : fn);
    },
  });

  var srd = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function () {
    if (L.pcs.indexOf(this) < 0) L.pcs.push(this);
    return srd.apply(this, arguments);
  };

  // ---- 本地鼠标事件时刻（捕获阶段，先于 viewer 自己的监听）----
  window.addEventListener('mousemove', function (e) {
    var tr = L.trial;
    if (tr && tr.armed && tr.tEvt == null) { tr.tEvt = now(); tr.evtStamp = e.timeStamp; }
  }, true);

  // ---- 读像素 ----
  var cv = document.createElement('canvas');
  cv.width = 96; cv.height = 96;
  var cx = cv.getContext('2d', { willReadFrequently: true });
  function patch(v, sx, sy, sw, sh) {
    sx = Math.max(0, Math.round(sx)); sy = Math.max(0, Math.round(sy));
    sw = Math.max(1, Math.min(96, Math.round(sw), v.videoWidth - sx));
    sh = Math.max(1, Math.min(96, Math.round(sh), v.videoHeight - sy));
    cx.drawImage(v, sx, sy, sw, sh, 0, 0, sw, sh);
    return cx.getImageData(0, 0, sw, sh).data;
  }
  // 指示块（屏幕 0..320 × 0..240）中间取一块算平均亮度
  function indicator(v, k) {
    var px = patch(v, 140 * k, 100 * k, 40 * k, 40 * k);
    var sum = 0;
    for (var i = 0; i < px.length; i += 4) sum += px[i] + px[i + 1] + px[i + 2];
    var lum = sum / (px.length / 4) / 3;
    return lum < 60 ? 'black' : lum > 195 ? 'white' : 'mid';
  }
  // 光标：热点在 (x, y)，箭头往右下方伸展；数出和背景灰(128)差得多的像素
  function cursorAt(v, k, x, y) {
    var px = patch(v, x - 2 * k, y - 2 * k, 22 * k, 30 * k);
    var n = 0;
    for (var i = 0; i < px.length; i += 4) {
      var dv = Math.max(Math.abs(px[i] - 128), Math.abs(px[i + 1] - 128), Math.abs(px[i + 2] - 128));
      if (dv > 60) n++;
    }
    return n;
  }
  function detect(v, tr) {
    var k = v.videoWidth / tr.screenW;
    var tx = (tr.sx != null ? tr.sx : tr.nx) * v.videoWidth;
    var ty = (tr.sy != null ? tr.sy : tr.ny) * v.videoHeight;
    var n = cursorAt(v, k, tx, ty);
    return { ind: indicator(v, k), curN: n, cur: n >= 12 * k * k };
  }

  var video = document.getElementById('video');
  function onFrame(t, md) {
    var rec = { now: t, pt: md.presentationTime, edt: md.expectedDisplayTime, rt: md.receiveTime, ct: md.captureTime, pf: md.presentedFrames, w: md.width };
    if (L.recordFrames) L.frames.push({ pt: rec.pt, rt: rec.rt, ct: rec.ct, pf: rec.pf });
    var tr = L.trial;
    if (tr && tr.armed && tr.tEvt != null && !tr.done) {
      var r = detect(video, tr);
      rec.ind = r.ind; rec.curN = r.curN;
      if (tr.firstFrame == null && rec.rt != null && tr.tSend != null && rec.rt > tr.tSend) tr.firstFrame = rec;
      // 只认发出输入之后才收到的帧（rt 缺失时按回调时刻）
      var fresh = tr.tSend != null && (rec.rt != null ? rec.rt > tr.tSend : t > tr.tSend);
      if (fresh && tr.probeAt == null && tr.expectInd && r.ind === tr.expectInd) tr.probeAt = rec;
      if (fresh && tr.cursorAt == null && r.cur) tr.cursorAt = rec;
      tr.nFrames = (tr.nFrames || 0) + 1;
      var probeOk = !tr.expectInd || tr.probeAt;
      if (probeOk && tr.cursorAt && tr.tCur != null) tr.done = true;
    }
    video.requestVideoFrameCallback(onFrame);
  }
  video.requestVideoFrameCallback(onFrame);

  // ---- 对外接口 ----
  /** 远端 0..1 坐标 → 本窗口的 client 坐标 */
  window.__latClient = function (nx, ny) {
    var r = video.getBoundingClientRect();
    var p = window.EDRtc.videoToElement(nx, ny, r, video.videoWidth, video.videoHeight);
    return p ? { x: r.left + p.left, y: r.top + p.top } : null;
  };
  /** 准备一次试验：o = {i, kind, nx, ny, expectInd, screenW} */
  window.__latArm = function (o) {
    var tr = Object.assign({}, o, { armed: true, tEvt: null, tSend: null, tCur: null, probeAt: null, cursorAt: null, firstFrame: null, done: false });
    tr.pre = detect(video, tr);
    L.trial = tr;
    L.trials.push(tr);
    return tr.pre;
  };
  window.__latTrialDone = function () { var tr = L.trial; return !!(tr && tr.done); };
  window.__latFinish = function () {
    var tr = L.trial;
    if (tr) { tr.armed = false; tr.done = true; }
    L.trial = null;
    return tr ? JSON.parse(JSON.stringify(tr)) : null;
  };
  window.__latPing = function () {
    if (!L.ctrl || L.ctrl.readyState !== 'open') return false;
    var ts = Date.now();
    if (L.pings[ts] != null) return false;
    L.pings[ts] = now();
    L.ctrl.send(JSON.stringify({ t: 'ping', ts: ts }));
    return true;
  };
  window.__latStats = async function () {
    var pc = L.pcs[L.pcs.length - 1];
    if (!pc) return null;
    var report = await pc.getStats();
    var out = { at: now(), inbound: null, pair: null, local: null, remote: null };
    var pairs = {}; var cands = {}; var transport = null;
    report.forEach(function (s) {
      if (s.type === 'inbound-rtp' && s.kind === 'video') out.inbound = Object.assign({}, s);
      else if (s.type === 'candidate-pair') pairs[s.id] = s;
      else if (s.type === 'local-candidate' || s.type === 'remote-candidate') cands[s.id] = s;
      else if (s.type === 'transport') transport = s;
    });
    var pair = transport && pairs[transport.selectedCandidatePairId];
    if (pair) {
      out.pair = Object.assign({}, pair);
      var lc = cands[pair.localCandidateId]; var rc = cands[pair.remoteCandidateId];
      out.local = lc ? { type: lc.candidateType, protocol: lc.protocol, relayProtocol: lc.relayProtocol } : null;
      out.remote = rc ? { type: rc.candidateType, protocol: rc.protocol } : null;
    }
    return out;
  };
  // 录制期间每 300ms 读一次 getStats，收集不重复的 googTimingFrameInfo
  var lastTiming = '';
  setInterval(function () {
    var pc = L.pcs[L.pcs.length - 1];
    if (!L.recordFrames || !pc) return;
    pc.getStats().then(function (report) {
      report.forEach(function (st) {
        if (st.type === 'inbound-rtp' && st.kind === 'video' && st.googTimingFrameInfo && st.googTimingFrameInfo !== lastTiming) {
          lastTiming = st.googTimingFrameInfo;
          L.timing.push(lastTiming);
        }
      });
    }, function () { /* ignore */ });
  }, 300);
  window.__latTakeTiming = function () { var t = L.timing; L.timing = []; return t; };
  window.__latTakeFrames = function () { var f = L.frames; L.frames = []; return f; };
  window.__latTakeRtts = function () { var r = L.rtts; L.rtts = []; return r; };
  return 'installed';
}
if (typeof module !== 'undefined') module.exports = { installLatencyHarness };
