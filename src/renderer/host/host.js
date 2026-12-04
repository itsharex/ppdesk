/*
 * PP远程 PPDesk — 被控端会话（隐藏窗口）
 * 职责：抓屏 → RTCPeerConnection（视频轨 + ctrl/file 通道）→ 把控制端输入交给注入子进程（直连 MessagePort）或主进程注入，
 * 处理画质、显示器切换、剪贴板双向同步、文件接收、心跳。
 */
(function () {
  'use strict';

  var ED = window.ppdesk;
  var R = window.EDRtc;

  var INPUT_TYPES = { mm: 1, md: 1, mu: 1, wh: 1, kd: 1, ku: 1, combo: 1, 'release-all': 1 };
  var CONNECT_TIMEOUT = 45000;      // 迟迟连不上（ICE 失败）时放弃
  var DISCONNECT_GRACE = 10000;     // disconnected 状态持续多久算断开
  var PING_INTERVAL = 2000;
  var CLIP_POLL = 1000;
  // 远端光标：轮询本机光标位置，变化时经 ctrl 通道发给控制端，由控制端自己画出来。
  // 抓屏画面里不一定有光标（Windows 上光标可能不画进帧），只动鼠标时画面不变、编码器不出新帧，
  // 控制端就看不到光标在动；单独发位置不依赖视频帧率，延迟只有一个 RTT。
  var CURSOR_POLL = 33;
  var CAPTURE_FPS = 60;
  // 每秒看一次编码情况：编码跟不上时最后一步降分辨率（R.autoResStep）、AV1 太慢时退回 VP8（R.codecFallbackStep）
  var PERF_INTERVAL = 1000;

  var state = {
    session: null,
    displays: [],
    current: null,          // 当前显示器（含 sourceId）
    quality: 'balanced',
    clarity: 'auto',         // 传输清晰度（控制端选的，见 rtc-common CLARITY）
    resBusy: false,          // 正在修改分辨率
    stream: null,
    track: null,
    sender: null,
    pc: null,
    iceQueue: null,
    ctrl: null,
    file: null,
    input: null,             // 鼠标移动专用通道（不排序、不重传）
    mmSeq: 0,                // 已处理的最大鼠标移动序号（控制端发的 q），更早的移动迟到了就丢掉
    ready: false,
    closing: false,
    connected: false,
    lastClip: null,
    clipTooBig: null,
    clipBusy: false,
    fake: null,              // 假屏幕动画句柄
    abr: null,               // 弱网自适应码率状态 {ceiling, bitrate, goodSince}
    abrPrev: null,           // 上次采样 {packetsSent, packetsLost}
    abrBusy: false,
    autoRes: R.createAutoResState(), // 编码跟不上时我们自己降的分辨率级别（见 rtc-common autoResStep）
    autoResSent: 0,          // 上次告诉控制端的级别
    codecFb: null,           // AV1 编码太慢的计数（codecFallbackStep）
    codecRetry: null,        // AV1 太慢已退回 VP8：什么时候再试 AV1（codecRetryStep）；null = 没退回
    connectedAt: 0,          // 第一次 connected 的时间（连上后 AUTO_RES.RAMP_MS 内带宽在爬坡，不因帧率低降分辨率）
    firstCap: true,          // 首帧前压低编码器码率上限（R.FIRST_FRAME_BPS），第一次 perfTick 恢复
    codecWarm: null,         // 起步先用 VP8 出首帧、之后换 AV1（codecWarmStep）；null = 不在起步阶段
    moveCount: 0,            // 收到的鼠标移动次数（判断抓屏极慢用，slowCaptureStep）
    movePrev: 0,
    cursorPrevSlow: 0,       // 上次 perfTick 时的 cursorCount（指针真正动了的次数，见 slowCaptureMoves）
    slowCap: null,           // 抓屏极慢的计数（对方没有显示器 / 显示器已关闭）
    slowCapSent: false,      // 已告诉控制端（每会话一次）
    refreshBoost: null,      // 画面刚停下时临时提高采集帧率下限，让编码器尽快把糊帧补清楚（R.refreshBoostStep）
    codecNoSwitch: false,    // 对方没协商 VP8 / AV1、切换失败：本会话不再切换编码器
    av1Since: 0,             // 本次开始用 AV1 的时间（算退回间隔）
    lastRetryWait: 0,        // 上次退回 VP8 后等了多久再试 AV1（再退回时翻倍）
    targetHist: [],          // 最近几秒的目标码率（判断带宽估计暴跌，R.bweDropped）
    bweDropLogged: false,
    perfPrev: null,          // 上次每秒采样（pickVideoStats）
    perfBusy: false,
    encSize: null,           // 当前编码尺寸 {w, h}
    cursorSent: undefined,   // 上次发给控制端的光标位置 {x,y}（0..1）/ null（不在当前显示器）
    cursorShapeSent: null,   // 上次发给控制端的指针形状（'arrow' / 'text' / …）
    cursorBusy: false,
    cursorCount: 0,          // 累计发出的光标更新数（视频日志里折算成每秒次数）
    vlog: null,              // 上次视频统计采样 {stats, cursor}
    timers: { connect: null, disconnect: null, ping: null, clip: null, abr: null, iceLog: null, cursor: null, vlog: null, displays: null, resList: null, perf: null },
    t0: Date.now(),          // 会话开始时间（日志里的关键时间点都相对它）
    iceKey: '',              // 上次记日志的选中候选对
    firstFrameLogged: false,
    switching: Promise.resolve(),
    hostPlatform: R.detectPlatform(),
    gate: null               // 对端可信闸门：DTLS 远端证书核对通过前不处理控制端的任何数据（见 setupGate）
  };

  var logEl = document.getElementById('log');
  function log() {
    var parts = Array.prototype.map.call(arguments, function (a) {
      if (a instanceof Error || (a && a.name && a.message !== undefined)) return (a.name || 'Error') + ': ' + a.message;
      if (typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
      return String(a);
    });
    var line = new Date().toLocaleTimeString() + '  ' + parts.join(' ');
    console.log('[host]', line);
    if (logEl) {
      logEl.textContent += line + '\n';
      if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-15000);
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  /** 距会话开始的毫秒数，日志里标关键时间点用 */
  function since() { return '+' + (Date.now() - state.t0) + 'ms'; }

  // ---------------------------------------------------------------- 抓屏

  /** PPDESK_FAKE_SCREEN：用 canvas 画动画（时间戳 + 移动方块），captureStream(30) */
  function createFakeStream(display) {
    var canvas = document.getElementById('fake-canvas') || document.createElement('canvas');
    var w = (display && display.width) || 1280;
    var h = (display && display.height) || 720;
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    var start = performance.now();
    var cur = null;
    var name = (display && display.name) || 'Fake Display';
    function draw() {
      var t = (performance.now() - start) / 1000;
      var g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#16233f');
      g.addColorStop(1, '#2a4d8f');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      // 网格，方便检查坐标换算
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1;
      for (var x = 0; x <= w; x += 80) { ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); ctx.stroke(); }
      for (var y = 0; y <= h; y += 80) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); ctx.stroke(); }
      // 移动方块
      var size = Math.round(Math.min(w, h) / 8);
      var bx = (Math.sin(t * 0.9) * 0.5 + 0.5) * (w - size);
      var by = (Math.cos(t * 1.3) * 0.5 + 0.5) * (h - size);
      ctx.fillStyle = '#1f6fff';
      ctx.fillRect(bx, by, size, size);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(bx + size * 0.35, by + size * 0.35, size * 0.3, size * 0.3);
      // 文本
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold ' + Math.round(h / 12) + 'px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0'), 40, 40);
      ctx.font = Math.round(h / 28) + 'px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.fillText('PP远程 · 测试画面 · ' + name + ' · ' + w + '×' + h, 40, 40 + h / 10);
      // 四角标记
      ctx.fillStyle = '#ffcc00';
      var m = 12;
      ctx.fillRect(0, 0, m, m); ctx.fillRect(w - m, 0, m, m); ctx.fillRect(0, h - m, m, m); ctx.fillRect(w - m, h - m, m, m);
      // 指针：和真实抓屏一样画进画面（位置跟着控制端发来的移动）
      if (cur) drawArrow(ctx, cur.x, cur.y);
    }
    draw();
    // 隐藏窗口里 rAF 会被暂停，用定时器驱动
    var timer = setInterval(draw, 1000 / 30);
    var stream = canvas.captureStream(30);
    return {
      stream: stream,
      onInput: function (evt) { if (evt.t === 'mm') cur = { x: evt.x * w, y: evt.y * h }; },
      stop: function () { clearInterval(timer); }
    };
  }

  function drawArrow(ctx, x, y) {
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y); ctx.lineTo(x, y + 20); ctx.lineTo(x + 5, y + 15);
    ctx.lineTo(x + 13, y + 15); ctx.closePath();
    ctx.fill(); ctx.stroke();
  }

  /**
   * PPDESK_FAKE_SCREEN_MODE=desktop / desktop-cursor：模拟真实桌面——静止背景 + 一个可拖动的窗口（标题栏可拖，
   * 打字会出现在窗口里），只有内容变化时才重画（像真实抓屏一样，画面不变就不出新帧）。
   * desktop-cursor 把光标画进画面；desktop 不画（模拟抓屏不含光标的情况）。
   */
  function createFakeDesktop(display, withCursor) {
    var canvas = document.getElementById('fake-canvas') || document.createElement('canvas');
    var w = (display && display.width) || 1280;
    var h = (display && display.height) || 720;
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    var cur = { x: w / 2, y: h / 2 };
    var win = { x: 160, y: 120, w: 520, h: 320 };
    var drag = null;
    var text = '';
    var dirty = true;
    function draw() {
      var g = ctx.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#1d3557');
      g.addColorStop(1, '#457b9d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (var i = 0; i < 6; i++) { ctx.fillRect(24, 24 + i * 90, 48, 48); }
      ctx.fillStyle = '#f1faee';
      ctx.fillRect(win.x, win.y, win.w, win.h);
      ctx.fillStyle = '#e63946';
      ctx.fillRect(win.x, win.y, win.w, 32);
      ctx.fillStyle = '#fff';
      ctx.font = '16px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText('PP远程 · 测试窗口（拖动标题栏）', win.x + 12, win.y + 16);
      ctx.fillStyle = '#1d3557';
      ctx.textBaseline = 'top';
      var lines = (text || '在这里打字…').match(/.{1,40}/g) || [''];
      lines.slice(-12).forEach(function (l, i) { ctx.fillText(l, win.x + 12, win.y + 48 + i * 22); });
      if (withCursor) drawArrow(ctx, cur.x, cur.y);
    }
    var timer = setInterval(function () { if (dirty) { dirty = false; draw(); } }, 1000 / 60);
    var stream = canvas.captureStream(30);
    dirty = true; // 建流之后再画第一帧
    return {
      stream: stream,
      // 指针形状也模拟一下（e2e 测「本机指针跟随对方形状」）：标题栏上为移动、窗口正文里为文本 I 形、其余为箭头
      cursor: function () {
        var inWin = cur.x >= win.x && cur.x <= win.x + win.w && cur.y >= win.y && cur.y <= win.y + win.h;
        var shape = !inWin ? 'arrow' : cur.y <= win.y + 32 ? 'move' : 'text';
        return { x: cur.x / w, y: cur.y / h, shape: shape };
      },
      refresh: function () { dirty = true; },
      onInput: function (evt) {
        if (evt.t === 'mm') {
          var nx = evt.x * w, ny = evt.y * h;
          if (drag) { win.x = nx - drag.dx; win.y = ny - drag.dy; dirty = true; }
          if (withCursor && (nx !== cur.x || ny !== cur.y)) dirty = true;
          cur.x = nx; cur.y = ny;
        } else if (evt.t === 'md' && evt.b === 0) {
          if (cur.x >= win.x && cur.x <= win.x + win.w && cur.y >= win.y && cur.y <= win.y + 32) drag = { dx: cur.x - win.x, dy: cur.y - win.y };
        } else if (evt.t === 'mu') {
          drag = null;
        } else if (evt.t === 'kd' && evt.key && evt.key.length === 1) {
          text += evt.key;
          dirty = true;
        }
      },
      stop: function () { clearInterval(timer); }
    };
  }

  async function captureDisplay(display) {
    if (ED.isFakeScreen || display.sourceId === 'fake') {
      if (state.fake) { state.fake.stop(); state.fake = null; }
      var mode = ED.fakeScreenMode || 'anim';
      var fake = mode === 'anim' ? createFakeStream(display) : createFakeDesktop(display, mode === 'desktop-cursor');
      state.fake = fake;
      return fake.stream;
    }
    var scale = display.scaleFactor || 1;
    var maxWidth = Math.min(7680, Math.max(640, Math.round((display.width || 1920) * scale)));
    var maxHeight = Math.min(4320, Math.max(480, Math.round((display.height || 1080) * scale)));
    var stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: display.sourceId,
          maxWidth: maxWidth,
          maxHeight: maxHeight,
          // 按最高档（60）抓：抓屏帧率在这里定死，之后 applyConstraints 只能往下调、调不上去（实测高清档只有 ~33fps）。
          // 画面不变时不出新帧，静止时不多耗流量；各档的实际帧率由编码器 maxFramerate 限制。
          // 抓得越密，画面变化到被抓到的等待越短（30fps 平均等 ~16ms，60fps ~8ms）
          maxFrameRate: CAPTURE_FPS
        }
      }
    });
    if (state.fake) { state.fake.stop(); state.fake = null; }
    return stream;
  }

  /** 采集帧率约束：上限按画质档；画面刚停下时加下限补刷新帧（R.refreshBoostStep） */
  function captureConstraints(q) {
    var fr = { max: q.maxFramerate };
    if (state.refreshBoost && state.refreshBoost.until > 0) fr.min = Math.min(R.REFRESH_BOOST.FPS, q.maxFramerate);
    return { frameRate: fr };
  }

  /** 采集轨道的实际尺寸（取不到时用显示器尺寸） */
  function trackSize(track, display) {
    var s = track && track.getSettings ? track.getSettings() : {};
    if (s.width && s.height) return { w: s.width, h: s.height };
    return { w: (display && display.width) || 1920, h: (display && display.height) || 1080 };
  }

  // ---------------------------------------------------------------- 画质

  /**
   * level 为画质档位；自适应码率在档位上限以下调整（切换显示器时保留当前自适应码率）。
   * why：日志里标明是谁改的（被控端默认设置 / 控制端选择 / 切换显示器），排查「画质怎么变了」用
   */
  async function applyQuality(level, why, codec) {
    if (!R.isQuality(level)) return false;
    state.quality = level;
    var q = R.QUALITY[level];
    var wasAuto = !!(state.abr && state.abr.bitrate < state.abr.ceiling);
    if (!state.abr || state.abr.ceiling !== q.maxBitrate) {
      state.abr = R.createAbrState(q.maxBitrate);
      if (wasAuto) sendAbr(null);
    }
    var track = state.track;
    if (track) {
      // 三档都按屏幕内容编码（见 rtc-common CONTENT_HINT）：0.1.8 流畅档用 motion，WebRTC 会自己把 720p 降到 480p / 360p
      try { track.contentHint = R.CONTENT_HINT; } catch (e) { /* ignore */ }
      if (!ED.isFakeScreen && track.applyConstraints) {
        track.applyConstraints(captureConstraints(q)).catch(function () { /* 部分采集源不支持 */ });
      }
    }
    var sender = state.sender;
    if (!sender) return false;
    var params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    var size = trackSize(track, state.current);
    var w = size.w;
    var enc = params.encodings[0];
    // 首帧前把编码器码率上限压到 FIRST_FRAME_BPS（关键帧小），发送仍按带宽估计起点（SEND_BWE）的速度发，首帧更快到；第一次 perfTick 时恢复
    enc.maxBitrate = state.firstCap ? Math.min(state.abr.bitrate, R.FIRST_FRAME_BPS) : state.abr.bitrate;
    enc.maxFramerate = q.maxFramerate;
    // 编码尺寸：清晰度「自动」跟随画质档的宽度上限，选了原画 / 1080p / 720p 就按它（rtc-common encodeScale）；
    // 编码跟不上时再乘上自动降级的倍数（最后手段，见 perfTick）
    enc.scaleResolutionDownBy = R.encodeScale(size.w, size.h, level, state.clarity) * R.autoResFactor(state.autoRes);
    // 帧率和分辨率都不让 WebRTC 自己降（旧版本不认 maintain-framerate-and-resolution 时退到 maintain-resolution，再不行就不设）；
    // 我们降到最后一级仍跟不上时交还 WebRTC（maintain-framerate：它可以再降分辨率保帧率）
    var prefs = (state.autoRes.handoff ? R.HANDOFF_PREFERENCES : R.DEGRADATION_PREFERENCES).concat([null]);
    var used = null;
    var lastErr = null;
    for (var i = 0; i < prefs.length; i++) {
      try {
        var p2 = i === 0 ? params : sender.getParameters();
        if (!p2.encodings || !p2.encodings.length) p2.encodings = [{}];
        p2.encodings[0].maxBitrate = enc.maxBitrate;
        p2.encodings[0].maxFramerate = enc.maxFramerate;
        p2.encodings[0].scaleResolutionDownBy = enc.scaleResolutionDownBy;
        if (codec) p2.encodings[0].codec = codec; // 换编码器（useCodec）和画质参数一起设，只出一个关键帧
        if (prefs[i]) p2.degradationPreference = prefs[i];
        await sender.setParameters(p2);
        used = prefs[i] || '默认';
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (lastErr) {
      log('设置画质失败', lastErr);
      return false;
    }
    state.encSize = { w: Math.round(w / enc.scaleResolutionDownBy), h: Math.round(size.h / enc.scaleResolutionDownBy) };
    log('画质', level, '清晰度', state.clarity, 'bitrate', enc.maxBitrate, 'fps', q.maxFramerate, 'scale', enc.scaleResolutionDownBy.toFixed(2),
      '编码 ' + state.encSize.w + '×' + state.encSize.h, '降级策略 ' + used,
      state.autoRes.level ? '自动降分辨率 ' + state.autoRes.level + ' 级' + (state.autoRes.handoff ? '（已交给 WebRTC）' : '') : '',
      why ? '（' + why + '）' : '');
    return true;
  }

  // ---------------------------------------------------------------- 编码器 / 最后才降分辨率

  /** 发 offer 前：按当前画质档排编码器顺序（均衡 / 高清 AV1 > VP8，流畅 VP8 > AV1；rtc-common codecOrderFor），对方不支持 AV1 时协商到 VP8 */
  function preferCodecs(pc, sender, order) {
    var tr = null;
    try { tr = pc.getTransceivers().find(function (t) { return t.sender === sender; }); } catch (e) { /* ignore */ }
    if (!tr || typeof tr.setCodecPreferences !== 'function') return;
    // setCodecPreferences 要求列表里的编码器在本端能力里；先用发送能力，不认就用接收能力
    var sources = [
      window.RTCRtpSender && RTCRtpSender.getCapabilities ? RTCRtpSender.getCapabilities('video') : null,
      window.RTCRtpReceiver && RTCRtpReceiver.getCapabilities ? RTCRtpReceiver.getCapabilities('video') : null
    ];
    for (var i = 0; i < sources.length; i++) {
      var caps = sources[i];
      if (!caps || !Array.isArray(caps.codecs) || !caps.codecs.length) continue;
      try {
        var list = R.orderCodecs(caps.codecs, order);
        tr.setCodecPreferences(list);
        var names = [];
        list.forEach(function (c) { var n = R.codecName(c.mimeType); if (n && !/^(RTX|RED|ULPFEC|FLEXFEC-03)$/.test(n) && names.indexOf(n) < 0) names.push(n); });
        log('编码器优先顺序', names.join(' > '));
        return;
      } catch (e) {
        log('设置编码器优先顺序失败', e);
      }
    }
  }

  /** 告诉控制端当前是否因编码跟不上临时降了分辨率（控制端统计栏提示）。旧版控制端不认识，忽略 */
  function sendAutoRes(force) {
    var lv = state.autoRes.level;
    if (!force && lv === state.autoResSent) return;
    var sz = state.encSize || {};
    if (R.sendJson(state.ctrl, { t: 'res-auto', level: lv, w: lv ? sz.w || 0 : 0, h: lv ? sz.h || 0 : 0 })) state.autoResSent = lv;
  }

  /** 控制端换画质档 / 清晰度：用户的选择优先，自动降级从头开始 */
  function resetAutoRes() {
    state.autoRes = R.createAutoResState();
    state.perfPrev = null;
    state.targetHist = [];
  }

  /** 已协商的编码器 mime 对应的 RTCRtpCodec（给 encodings[0].codec 用）；对方没协商它返回 null */
  function negotiatedCodec(mime) {
    var sender = state.sender;
    if (!sender) return null;
    var want = String(mime).toLowerCase();
    var c = (sender.getParameters().codecs || []).find(function (x) { return String(x.mimeType || '').toLowerCase() === want; });
    if (!c) return null;
    var codec = { mimeType: c.mimeType, clockRate: c.clockRate };
    if (c.sdpFmtpLine) codec.sdpFmtpLine = c.sdpFmtpLine;
    return codec;
  }

  /** AV1 编码太慢（CPU 真的满了）：换成 VP8；之后画面平静时再试 AV1（间隔逐次翻倍） */
  async function fallbackCodec(r) {
    var now = Date.now();
    var wait = R.codecRetryWait(state.lastRetryWait, state.av1Since ? now - state.av1Since : 0);
    state.codecRetry = { since: now, wait: wait, quiet: 0 };
    state.lastRetryWait = wait;
    state.codecFb = null;
    // 换 VP8 的同时降一级分辨率（只出一个关键帧）：gwin 实测 VP8 1080p 快速滚动被码率卡在 6–8fps，换完还是得降；
    // AV1 降分辨率省不了多少 CPU（libaom 900p 每帧仍 50–55ms，低分辨率时 WebRTC 给它的速度档更慢）
    var lv = R.autoResFallbackLevel(state.autoRes);
    state.autoRes = R.autoResAt(state.autoRes, lv, now);
    log('AV1 每帧编码 ' + Math.round(r.encMs) + 'ms、' + r.enc.toFixed(1) + 'fps（每秒编码 ' + Math.round(r.encMs * r.enc) + 'ms，采集 ' +
      r.cap.toFixed(1) + 'fps），CPU 跟不上，改用 ' + R.codecName(R.VIDEO_CODEC_FALLBACK) + (lv ? ' 并降到 ' + lv + ' 级分辨率' : '') +
      '；' + Math.round(wait / 1000) + ' 秒后画面平静时再试 AV1');
    await useCodec(R.VIDEO_CODEC_FALLBACK, 'AV1 太慢');
  }

  /**
   * 均衡 / 高清档起步先用 VP8 出首帧（libaom 1080p 关键帧编码约 150ms、VP8 约 40ms）：offer 里 VP8 排在 AV1 前面（R.START_CODEC_ORDER），
   * 协商出的默认编码器就是 VP8；perfTick 里 codecWarmStep 决定何时用 setParameters 换 AV1。
   * 不在连上前用 encodings[0].codec 指定 VP8：gwin 实测这样首帧反而晚 300–400ms（控制端选画质时 setParameters 带着 codec，编码器被重建）。
   */
  function armCodecWarm() {
    state.codecWarm = null;
    if (R.tierCodec(state.quality) === R.VIDEO_CODEC_FALLBACK) return;
    if (!negotiatedCodec(R.VIDEO_CODEC_FALLBACK) || !negotiatedCodec('video/av1')) return;
    state.codecWarm = R.createCodecWarm(Date.now());
  }

  /**
   * 不重新协商，用 setParameters 换编码器（对方必须已在 answer 里协商过它），和画质参数（含自动降分辨率级别）一次设下去，
   * 只出一个关键帧。对方没协商 / 设置失败：本会话不再切换编码器。
   */
  async function useCodec(mime, why) {
    var codec = negotiatedCodec(mime);
    if (!codec) {
      log('对方没有协商 ' + R.codecName(mime) + '，不切换编码器');
      state.codecNoSwitch = true;
      return;
    }
    state.codecFb = null;
    state.perfPrev = null;
    if (!(await applyQuality(state.quality, '改用 ' + R.codecName(mime) + (why ? '：' + why : ''), codec))) {
      state.codecNoSwitch = true;
      return;
    }
    if (String(mime).toLowerCase() === 'video/av1') state.av1Since = Date.now();
    sendAutoRes();
  }

  /**
   * 每秒：采集帧率、编码帧率、QP、编码耗时、目标码率 →
   * 0) 带宽估计几秒内暴跌（起滚瞬间常见）：什么都不改，等估计回升（降分辨率 / 换编码器都要出关键帧，最没带宽时连发大帧只会更卡）；
   * 1) AV1 每帧编码太慢且 CPU 真的满了，退回 VP8、同时降一级分辨率；退回后画面平静时再试 AV1；
   * 2) 编码帧率持续掉到 20 以下且 QP 到顶 / 编码器满负荷时，逐级降编码分辨率并提示；画面平静或编码很宽裕后恢复。
   * 码率不够时先降码率 / 帧率（编码器自己做），分辨率是最后才降的。
   */
  async function perfTick() {
    var pc = state.pc;
    if (!pc || !state.sender || state.perfBusy || pc.connectionState !== 'connected') return;
    state.perfBusy = true;
    try {
      if (state.firstCap) {
        // 连上约 1 秒后（首帧早已编出）恢复画质档的码率上限
        state.firstCap = false;
        await applyQuality(state.quality, '首帧已出，恢复码率上限');
        return;
      }
      var cur = R.pickVideoStats(await pc.getStats(), 'outbound');
      var prev = state.perfPrev;
      state.perfPrev = cur;
      // 收到的移动和指针真正动了的次数取小（注入失败、指针没动时画面不变，不能据此判断抓屏慢）
      var moves = R.slowCaptureMoves(state.moveCount - state.movePrev, state.cursorCount - state.cursorPrevSlow);
      state.movePrev = state.moveCount;
      state.cursorPrevSlow = state.cursorCount;
      var hist = state.targetHist;
      var bweDrop = R.bweDropped(hist, cur.target);
      if (cur.target > 0) { hist.push(cur.target); if (hist.length > R.BWE_DROP.WINDOW) hist.shift(); }
      if (!prev) return;
      var r = R.videoRates(prev, cur);
      if (r.cap == null || !r.dt) return; // 期间重新抓屏
      if (bweDrop && !state.bweDropLogged) {
        state.bweDropLogged = true;
        log('带宽估计暴跌（目标码率 ' + R.formatBitrate(cur.target) + '），暂不降分辨率 / 换编码器，等它回升');
      } else if (!bweDrop) state.bweDropLogged = false;
      var busy = r.encMs != null && r.enc > 0 && r.encMs * r.enc >= R.CODEC_FALLBACK.BUSY_MS; // 编码耗时占了七成以上的时间
      var sz = state.encSize || {};
      var q = R.QUALITY[state.quality] || {};
      var sample = { cap: r.cap, enc: r.enc, qp: r.qp, codec: r.codec, busy: busy, encMs: r.encMs, kbPerFrame: r.kbPerFrame,
        pixels: cur.width && cur.height ? cur.width * cur.height : (sz.w || 0) * (sz.h || 0), maxFps: q.maxFramerate || 0, bweDrop: bweDrop,
        limit: R.limitReason(prev, cur), ramp: !state.connectedAt || Date.now() - state.connectedAt < R.AUTO_RES.RAMP_MS };
      checkSlowCapture(r, moves);
      var rb = R.refreshBoostStep(state.refreshBoost, r.cap, Date.now());
      state.refreshBoost = rb.state;
      if (rb.changed && q.maxFramerate && state.track && state.track.applyConstraints && !ED.isFakeScreen) {
        state.track.applyConstraints(captureConstraints(q)).catch(function () { /* 部分采集源不支持 */ });
      }
      if (!state.codecNoSwitch && r.codec) {
        var av1 = 'video/av1';
        var tier = R.tierCodec(state.quality);
        var cur0 = String(r.codec).toLowerCase();
        var retried = false;
        var warmed = '';
        if (state.codecWarm && tier !== av1) state.codecWarm = null; // 流畅档本来就用 VP8
        if (state.codecWarm) {
          var wm = R.codecWarmStep(state.codecWarm, sample, Date.now());
          state.codecWarm = wm.state;
          if (wm.done) {
            warmed = { quiet: '首帧已出、画面平静', starve: '一开始就在大幅变化、VP8 码率不够', timeout: '首帧已出' }[wm.why];
            state.codecWarm = null;
          }
        }
        if (state.codecRetry && tier === av1) {
          var rt = R.codecRetryStep(state.codecRetry, sample, Date.now());
          state.codecRetry = rt.state;
          if (rt.retry) {
            log('画面平静，再试 AV1（上次退回 ' + Math.round((Date.now() - state.codecRetry.since) / 1000) + ' 秒前）');
            state.codecRetry = null;
            retried = true;
          }
        }
        // 该用的编码器：流畅档 VP8；均衡 / 高清 AV1，AV1 太慢退回后等再试之前用 VP8
        var want = tier === av1 && !state.codecRetry && !state.codecWarm ? av1 : String(R.VIDEO_CODEC_FALLBACK).toLowerCase();
        if (cur0 !== want) {
          await useCodec(want, retried ? '再试 AV1' : warmed ? warmed + '，换 AV1' : '画质 ' + state.quality);
          return;
        }
        if (cur0 === av1) {
          if (!state.av1Since) state.av1Since = Date.now();
          var f = R.codecFallbackStep(state.codecFb, sample);
          state.codecFb = f.state;
          if (f.fallback) { await fallbackCodec(r); return; }
          if (f.state.slow > 0) return; // AV1 可能太慢：先看要不要换 VP8（换的同时降一级），这期间不单独降分辨率
        }
      }
      var step = R.autoResStep(state.autoRes, sample, Date.now());
      state.autoRes = step.state;
      if (step.changed) {
        var what = { down: 'CPU 跟不上，降低分辨率', up: step.state.level ? '编码很宽裕，试着升一级分辨率' : '画面平静 / 编码跟得上了，恢复分辨率',
          handoff: '降到最低一级仍跟不上，交给 WebRTC 自适应' }[step.action];
        log(what, '级别 ' + step.state.level, '采集 ' + r.cap.toFixed(1) + 'fps', '编码 ' + r.enc.toFixed(1) + 'fps',
          'QP ' + (r.qp == null ? '-' : Math.round(r.qp)), '编码耗时 ' + (r.encMs == null ? '-' : r.encMs.toFixed(1) + 'ms'),
          '每帧 ' + (r.kbPerFrame == null ? '-' : r.kbPerFrame.toFixed(1) + 'KB'), '目标 ' + R.formatBitrate(cur.target || 0), '受限 ' + (sample.limit || '-'), R.codecName(r.codec),
          step.action === 'up' || step.action === 'down' ? '下次试探升级至少隔 ' + Math.round(step.state.hold / 1000) + 's' : '');
        state.perfPrev = null; // 改尺寸后重新计
        await applyQuality(state.quality, { down: '编码跟不上，自动降分辨率', up: '自动恢复分辨率', handoff: '交给 WebRTC 自适应' }[step.action]);
        sendAutoRes();
      }
    } catch (e) {
      /* getStats 失败忽略 */
    } finally {
      state.perfBusy = false;
    }
  }

  /**
   * 抓屏极慢（对方没有显示器 / 显示器已关闭：Chromium DXGI 每帧等 500ms 再退 GDI，约 1fps）：对方在动鼠标而采集只有 1–2fps，
   * 告诉控制端（每会话一次；旧版控制端不认识这条消息，忽略）。见 rtc-common SLOW_CAPTURE
   */
  function checkSlowCapture(r, moves) {
    var sc = R.slowCaptureStep(state.slowCap, { cap: r.cap, dt: r.dt, moves: moves });
    state.slowCap = sc.state;
    if (!sc.slow || state.slowCapSent) return;
    state.slowCapSent = true;
    log('抓屏极慢：对方移动鼠标时采集只有 ' + sc.fps.toFixed(1) + 'fps（可能没有接显示器或显示器已关闭；Chromium 每帧先等 DXGI 500ms 再退 GDI），已提示控制端');
    R.sendJson(state.ctrl, { t: 'cap-slow', fps: Math.round(sc.fps * 10) / 10 });
  }

  // ---------------------------------------------------------------- 弱网自适应码率

  async function setMaxBitrate(bps) {
    var sender = state.sender;
    if (!sender) return;
    var params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = state.firstCap ? Math.min(bps, R.FIRST_FRAME_BPS) : bps;
    try {
      await sender.setParameters(params);
    } catch (e) {
      log('调整码率失败', e);
    }
  }

  /** 告诉控制端当前自适应码率状态（viewer 统计栏显示「自动降码率」） */
  function sendAbr(info) {
    var a = state.abr;
    if (!a) return;
    R.sendJson(state.ctrl, {
      t: 'abr',
      auto: a.bitrate < a.ceiling,
      bitrate: a.bitrate,
      ceiling: a.ceiling,
      loss: info && info.loss != null ? Math.round(info.loss * 1000) / 1000 : null,
      rtt: info && info.rtt != null ? info.rtt : null
    });
  }

  /** 每 2s：读 outbound-rtp 与 remote-inbound-rtp 算丢包率和 RTT，按规则调整 maxBitrate */
  async function abrTick() {
    var pc = state.pc;
    if (!pc || !state.sender || !state.abr || state.abrBusy || pc.connectionState !== 'connected') return;
    state.abrBusy = true;
    try {
      var report = await pc.getStats();
      var out = null;
      var rin = null;
      report.forEach(function (s) {
        if (s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) out = s;
        else if (s.type === 'remote-inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) rin = s;
      });
      if (!out || !rin) return;
      var cur = { packetsSent: out.packetsSent || 0, packetsLost: rin.packetsLost || 0 };
      var loss = R.computeLossRate(state.abrPrev, cur);
      state.abrPrev = cur;
      var rtt = typeof rin.roundTripTime === 'number' ? Math.round(rin.roundTripTime * 1000) : null;
      var r = R.abrStep(state.abr, { loss: loss, rtt: rtt }, Date.now());
      state.abr = r.state;
      if (r.changed) {
        await setMaxBitrate(state.abr.bitrate);
        log('自适应码率', r.action, R.formatBitrate(state.abr.bitrate), '丢包', loss == null ? '-' : (loss * 100).toFixed(1) + '%', 'RTT', rtt);
        sendAbr({ loss: loss, rtt: rtt });
      }
    } catch (e) {
      /* getStats 失败忽略 */
    } finally {
      state.abrBusy = false;
    }
  }

  // ---------------------------------------------------------------- 显示器

  function publicDisplays() {
    return state.displays.map(function (d) {
      return { id: d.id, name: d.name, width: d.width, height: d.height, primary: !!d.primary };
    });
  }

  function sendDisplays() {
    R.sendJson(state.ctrl, { t: 'displays', list: publicDisplays(), current: state.current ? state.current.id : null });
  }

  function setPreview(stream) {
    var v = document.getElementById('preview');
    if (v) { v.srcObject = stream; v.play().catch(function () {}); }
  }

  function switchDisplay(id) {
    state.switching = state.switching.then(function () { return doSwitchDisplay(id); }).catch(function (e) {
      log('切换显示器失败', e);
      toast('切换显示器失败：' + (e && e.message ? e.message : e));
      sendDisplays();
    });
    return state.switching;
  }

  async function doSwitchDisplay(id) {
    try {
      var fresh = await ED.getDisplays();
      if (Array.isArray(fresh) && fresh.length) state.displays = fresh;
    } catch (e) { /* 用旧列表 */ }
    var target = state.displays.find(function (d) { return String(d.id) === String(id); });
    if (!target) { toast('找不到该显示器'); sendDisplays(); return; }
    if (state.current && String(state.current.id) === String(target.id) && state.track && state.track.readyState === 'live') {
      sendDisplays();
      return;
    }
    // 切屏前释放按下的键，避免在新屏幕上“粘键”
    if (state.current) ED.input({ t: 'release-all', displayId: state.current.id });
    await recapture(target, '切换显示器');
    sendDisplays();
    sendResList();
    log('已切换到显示器', target.id, target.name);
  }

  /** 重新抓取 target 显示器，replaceTrack 换到发送端（不重新协商、不断开会话） */
  async function recapture(target, why) {
    var stream = await captureDisplay(target);
    var track = stream.getVideoTracks()[0];
    if (!track) throw new Error('没有视频轨');
    var oldStream = state.stream;
    if (state.sender) await state.sender.replaceTrack(track);
    state.stream = stream;
    state.track = track;
    state.current = target;
    watchTrack(track);
    setPreview(stream);
    if (oldStream && oldStream !== stream) oldStream.getTracks().forEach(function (t) { t.stop(); });
    await applyQuality(state.quality, why);
    var ts = track.getSettings ? track.getSettings() : {};
    log('采集已更新（' + why + '）', target.width + '×' + target.height, '采集轨道', (ts.width || '?') + '×' + (ts.height || '?'));
  }

  // ---------------------------------------------------------------- 显示器尺寸变化（改分辨率 / 缩放 / 插拔）

  /** 主进程通知显示器变化：去抖后重新枚举，当前显示器尺寸变了才重新抓屏；当前显示器没了就切到主显示器 */
  function onDisplaysChanged(why) {
    clearTimeout(state.timers.displays);
    state.timers.displays = setTimeout(function () {
      state.timers.displays = null;
      state.switching = state.switching.then(function () { return refreshDisplays(why); }).catch(function (e) {
        log('显示器变化后重新抓屏失败', e);
      });
    }, 500);
  }

  async function refreshDisplays(why) {
    if (state.closing || !state.current) return;
    var fresh = await ED.getDisplays();
    if (!Array.isArray(fresh) || !fresh.length) return;
    state.displays = fresh;
    var old = state.current;
    var cur = fresh.find(function (d) { return String(d.id) === String(old.id); });
    if (!cur) {
      var target = fresh.find(function (d) { return d.primary; }) || fresh[0];
      ED.input({ t: 'release-all', displayId: old.id });
      await recapture(target, '显示器已移除，改看主显示器');
      toast('对方的显示器已断开，已切换到主显示器');
    } else if (cur.width !== old.width || cur.height !== old.height || (cur.scaleFactor || 1) !== (old.scaleFactor || 1) || cur.sourceId !== old.sourceId) {
      log('显示器尺寸变化', old.width + '×' + old.height, '→', cur.width + '×' + cur.height, why || '');
      await recapture(cur, '显示器尺寸变化');
    } else {
      state.current = cur;
    }
    sendDisplays();
    sendResList();
  }

  // ---------------------------------------------------------------- 分辨率（改对方系统分辨率）

  /** 把当前显示器支持的分辨率发给控制端：{t:'res-list', displayId, supported, reason?, modes, current, original} */
  function sendResList() {
    clearTimeout(state.timers.resList);
    state.timers.resList = setTimeout(doSendResList, 100);
  }

  async function doSendResList() {
    state.timers.resList = null;
    if (!state.current || !state.ctrl || state.ctrl.readyState !== 'open') return;
    var id = state.current.id;
    var r;
    if (typeof ED.resolutionList !== 'function') {
      r = { supported: false, reason: 'unsupported' };
    } else {
      try { r = await ED.resolutionList(id); } catch (e) { r = { supported: false, reason: 'error', msg: e && e.message }; }
    }
    if (!state.current || String(state.current.id) !== String(id)) return; // 期间切换了显示器，会再发
    r = r || {};
    var modes = Array.isArray(r.modes) ? r.modes.slice(0, 80).map(function (m) {
      return { w: m.w, h: m.h, cur: !!m.current, rec: !!m.native };
    }) : [];
    R.sendJson(state.ctrl, {
      t: 'res-list',
      displayId: id,
      supported: !!r.supported,
      reason: r.reason || '',
      msg: r.msg ? String(r.msg).slice(0, 200) : '',
      modes: modes,
      current: r.current || null,
      original: r.original || null,
      busy: state.resBusy
    });
  }

  function setResolution(msg, reset) {
    if (state.resBusy) {
      R.sendJson(state.ctrl, { t: 'res-result', ok: false, reason: 'busy' });
      return;
    }
    var w = Math.round(Number(msg.w));
    var h = Math.round(Number(msg.h));
    if (!reset && !(w > 0 && h > 0)) return;
    if (!state.current) return;
    var id = state.current.id;
    var call = reset ? ED.resolutionReset : ED.resolutionSet;
    if (typeof call !== 'function') {
      R.sendJson(state.ctrl, { t: 'res-result', ok: false, reason: 'unsupported' });
      return;
    }
    state.resBusy = true;
    log(reset ? '控制端要求恢复原分辨率' : '控制端要求修改分辨率为 ' + w + '×' + h);
    // 与切换显示器 / 重新抓屏排队，改完后主进程发来的 displays-changed 会在它之后处理
    state.switching = state.switching.then(function () {
      return reset ? call(id) : call(id, w, h);
    }).then(function (r) {
      r = r || {};
      log('分辨率', reset ? '恢复' : '修改', r.ok ? '成功' : '失败', r.reason || '', r.msg || '');
      R.sendJson(state.ctrl, { t: 'res-result', ok: !!r.ok, reset: !!reset, w: r.w || w, h: r.h || h, reason: r.reason || '', msg: r.msg ? String(r.msg).slice(0, 200) : '' });
    }, function (e) {
      R.sendJson(state.ctrl, { t: 'res-result', ok: false, reset: !!reset, w: w, h: h, reason: 'failed', msg: (e && e.message) || '' });
    }).then(function () {
      state.resBusy = false;
      sendResList();
    });
  }

  /** 控制端选的传输清晰度：只改编码尺寸 */
  function setClarity(v) {
    if (!R.isClarity(v) || v === state.clarity) return;
    state.clarity = v;
    resetAutoRes();
    applyQuality(state.quality, '控制端选择清晰度').then(function () { sendAutoRes(); });
  }

  function watchTrack(track) {
    track.onended = function () {
      if (state.closing || track !== state.track) return;
      log('采集轨道结束');
      toast('被控端屏幕采集已停止');
      close('capture-ended');
    };
  }

  // ---------------------------------------------------------------- 通道

  function toast(msg) {
    R.sendJson(state.ctrl, { t: 'toast', msg: String(msg) });
  }

  function isCtrlAltDel(keys) {
    if (!Array.isArray(keys)) return false;
    var hasCtrl = false, hasAlt = false, hasDel = false;
    keys.forEach(function (k) {
      if (k === 'ControlLeft' || k === 'ControlRight') hasCtrl = true;
      else if (k === 'AltLeft' || k === 'AltRight') hasAlt = true;
      else if (k === 'Delete' || k === 'NumpadDecimal') hasDel = true;
    });
    return hasCtrl && hasAlt && hasDel;
  }

  function handleInput(msg) {
    if (!state.current) return;
    var evt = { t: msg.t, displayId: state.current.id };
    switch (msg.t) {
      case 'mm':
        if (!isFinite(msg.x) || !isFinite(msg.y)) return;
        // 移动经两条通道到达（input 不排序、ctrl 补发最后位置），序号比已处理的小就是迟到的旧位置
        if (typeof msg.q === 'number' && isFinite(msg.q)) {
          if (msg.q < state.mmSeq) return;
          state.mmSeq = msg.q;
        }
        state.moveCount++;
        evt.x = Math.min(1, Math.max(0, Number(msg.x)));
        evt.y = Math.min(1, Math.max(0, Number(msg.y)));
        break;
      case 'md':
      case 'mu':
        if (msg.b !== 0 && msg.b !== 1 && msg.b !== 2) return;
        evt.b = msg.b;
        if (msg.t === 'md' && (msg.n === 2 || msg.n === 3)) evt.n = msg.n;
        break;
      case 'wh':
        evt.dx = isFinite(msg.dx) ? Number(msg.dx) : 0;
        evt.dy = isFinite(msg.dy) ? Number(msg.dy) : 0;
        if (!evt.dx && !evt.dy) return;
        break;
      case 'kd':
      case 'ku':
        if (typeof msg.code !== 'string' || !msg.code) return;
        evt.code = msg.code;
        evt.key = typeof msg.key === 'string' ? msg.key : '';
        break;
      case 'combo':
        if (!Array.isArray(msg.keys) || !msg.keys.length) return;
        evt.keys = msg.keys.filter(function (k) { return typeof k === 'string'; }).slice(0, 8);
        if (state.hostPlatform === 'win' && isCtrlAltDel(evt.keys)) {
          toast('Windows 系统限制，无法远程发送 Ctrl+Alt+Del');
          return;
        }
        break;
      case 'release-all':
        break;
      default:
        return;
    }
    if (typeof msg.fromPlatform === 'string') evt.fromPlatform = msg.fromPlatform;
    if (state.fake && state.fake.onInput) state.fake.onInput(evt);
    try {
      ED.input(evt);
    } catch (e) {
      log('input 调用失败', e);
    }
  }

  function writeClip(text) {
    if (typeof text !== 'string') return;
    if (R.byteLength(text) > R.CLIP_MAX) return;
    state.lastClip = text;
    ED.writeClipboard(text).catch(function (e) { log('写剪贴板失败', e); });
  }

  function onCtrlMessage(ev) {
    var msg = R.parseJson(ev.data);
    if (!msg || typeof msg.t !== 'string') return;
    if (INPUT_TYPES[msg.t]) { handleInput(msg); return; }
    switch (msg.t) {
      case 'ping':
        R.sendJson(state.ctrl, { t: 'pong', ts: msg.ts });
        break;
      case 'pong':
        break;
      case 'vdiag':
        // 控制端的视频统计行（手机上的日志不好取，记在被控端这边方便排查）
        if (typeof msg.line === 'string') log('[控制端视频]', msg.line.slice(0, R.VDIAG_MAX));
        break;
      case 'clip':
        writeClip(msg.text);
        break;
      case 'switch-display':
        switchDisplay(msg.id);
        break;
      case 'res-get':
        sendResList();
        break;
      case 'res-set':
        setResolution(msg, false);
        break;
      case 'res-reset':
        setResolution(msg, true);
        break;
      case 'clarity':
        setClarity(msg.v);
        break;
      case 'quality':
        if (R.isQuality(msg.level)) {
          var wasAuto = !!(state.abr && state.abr.bitrate < state.abr.ceiling);
          state.abr = null; // 用户重新选档：从新档位上限开始自适应
          resetAutoRes();
          applyQuality(msg.level, '控制端选择').then(function () { if (wasAuto) sendAbr(null); sendAutoRes(); });
        }
        break;
      default:
        break;
    }
  }

  function onCtrlOpen() {
    log('ctrl 通道已打开，输入通路', ED.inputVia ? ED.inputVia() : 'main');
    if (state.fake && state.fake.refresh) state.fake.refresh();
    sendCursorCaps();
    sendDisplays();
    // 先告诉控制端「支持分辨率功能、正在读取」（旧版被控端不发 res-list，控制端据此判断版本），
    // 再读列表（Windows 要跑 PowerShell，约 1~2 秒）
    R.sendJson(state.ctrl, { t: 'res-list', loading: true });
    sendResList();
    if (!state.ready) {
      state.ready = true;
      try { ED.sessionReady(); } catch (e) { log('sessionReady 失败', e); }
    }
    state.timers.ping = setInterval(function () {
      R.sendJson(state.ctrl, { t: 'ping', ts: Date.now() });
    }, PING_INTERVAL);
    startClipboardPoll();
    state.timers.abr = setInterval(abrTick, R.ABR.INTERVAL);
    state.timers.perf = setInterval(perfTick, PERF_INTERVAL);
    if (state.autoRes.level) sendAutoRes(true);
    state.timers.cursor = setInterval(pollCursor, CURSOR_POLL);
    videoLogTick(true);
    state.timers.vlog = setInterval(videoLogTick, R.VIDEO_LOG_INTERVAL);
  }

  // ---------------------------------------------------------------- 远端光标 / 视频统计日志

  /** p: {x, y, shape?}（0..1）或 null（不在当前显示器）；位置或形状变了才发。形状只在变化时带上（s 字段） */
  function sendCursor(p) {
    var prev = state.cursorSent;
    var shape = p && R.isCursorShape(p.shape) ? p.shape : null;
    var newShape = shape && shape !== state.cursorShapeSent ? shape : null;
    if (p) {
      if (prev && !R.cursorMoved(p, prev) && !newShape) return;
      p = { x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 };
    } else if (prev === null) {
      return;
    }
    var msg = p ? { t: 'cur', x: p.x, y: p.y } : { t: 'cur', hide: true };
    if (p && newShape) msg.s = newShape;
    if (R.sendJson(state.ctrl, msg)) {
      state.cursorSent = p || null;
      if (msg.s) state.cursorShapeSent = msg.s;
      state.cursorCount++;
    }
  }

  /**
   * 告诉控制端指针相关的能力：inFrame = 抓屏画面里是否带系统指针。
   * 真实抓屏一定带（Chromium 的抓屏会把指针画进画面，关不掉，见 docs/field-notes.md），
   * 控制端据此默认只显示画面里的指针、隐藏本机指针（避免一快一慢两个指针）。假屏幕除了 desktop 模式都带指针。
   */
  function sendCursorCaps() {
    var inFrame = ED.isFakeScreen ? ED.fakeScreenMode !== 'desktop' : true;
    R.sendJson(state.ctrl, { t: 'cur-caps', inFrame: inFrame });
  }

  function pollCursor() {
    if (state.cursorBusy || !state.current || !state.ctrl || state.ctrl.readyState !== 'open') return;
    if (state.fake && state.fake.cursor) { sendCursor(state.fake.cursor()); return; }
    if (!ED.getCursor) return;
    state.cursorBusy = true;
    ED.getCursor(state.current.id).then(function (p) {
      state.cursorBusy = false;
      sendCursor(p && isFinite(p.x) && isFinite(p.y) ? p : null);
    }, function () { state.cursorBusy = false; });
  }

  /** 每 10 秒记一行：采集/编码帧率、发送码率、目标码率、受限原因（cpu/bandwidth）、光标更新频率 */
  async function videoLogTick(baseline) {
    var pc = state.pc;
    if (!pc) return;
    var cur;
    try { cur = R.pickVideoStats(await pc.getStats(), 'outbound'); } catch (e) { return; }
    var prev = state.vlog;
    state.vlog = { stats: cur, cursor: state.cursorCount };
    if (baseline === true || !prev || !prev.stats.has) return;
    log('[视频]', R.formatVideoLog(prev.stats, cur, 'outbound', { cursor: state.cursorCount - prev.cursor }), '画质', state.quality);
  }

  function startClipboardPoll() {
    // 先记下本机原有的剪贴板内容（不发给对方）；主进程暂停剪贴板同步时读到 null，留到下次轮询再记
    ED.readClipboard().then(function (t) {
      if (state.lastClip === null && typeof t === 'string') state.lastClip = t;
    }).catch(function () { /* 下次轮询再记 */ });
    state.timers.clip = setInterval(function () {
      if (state.clipBusy || !state.ctrl || state.ctrl.readyState !== 'open') return;
      state.clipBusy = true;
      ED.readClipboard().then(function (text) {
        state.clipBusy = false;
        if (typeof text !== 'string') return;
        if (state.lastClip === null) { state.lastClip = text; return; }
        if (text === state.lastClip || !text) return;
        if (!R.clipFits(text)) {
          if (state.clipTooBig !== text) toast('对方剪贴板内容过大（超过 ' + R.formatBytes(R.CLIP_MAX) + '），未同步');
          state.clipTooBig = text;
          return;
        }
        // 发送成功后才记为已同步，失败的下次轮询还会再试
        if (R.sendJson(state.ctrl, { t: 'clip', text: text })) state.lastClip = text;
      }).catch(function () { state.clipBusy = false; });
    }, CLIP_POLL);
  }

  // ---------------------------------------------------------------- 文件接收

  // 接收端背压：把 16KB 分片攒成约 1MB 再交给主进程写盘（减少 IPC 次数）；
  // 待写入数据超过 RX_HIGH 时让发送端暂停（file-pause），降到 RX_LOW 以下再继续（file-resume）
  var RX_BATCH = 1024 * 1024 - R.CHUNK_SIZE;
  var RX_HIGH = 8 * 1024 * 1024;
  var RX_LOW = 2 * 1024 * 1024;
  var fileRx = { cur: null, chain: Promise.resolve(), inflight: 0, paused: false };

  function checkRxPressure() {
    if (!fileRx.paused && fileRx.inflight > RX_HIGH) {
      fileRx.paused = true;
      R.sendJson(state.file, { t: 'file-pause' });
    } else if (fileRx.paused && fileRx.inflight < RX_LOW) {
      fileRx.paused = false;
      R.sendJson(state.file, { t: 'file-resume' });
    }
  }

  function flushParts(f) {
    if (!f.parts.length) return;
    var parts = f.parts;
    var len = f.partsLen;
    f.parts = [];
    f.partsLen = 0;
    var merged;
    if (parts.length === 1) {
      merged = parts[0];
    } else {
      var u = new Uint8Array(len);
      var off = 0;
      parts.forEach(function (p) { u.set(new Uint8Array(p), off); off += p.byteLength; });
      merged = u.buffer;
    }
    fileRx.chain = fileRx.chain.then(function () { return writeChunk(f, merged); }).then(function () {
      fileRx.inflight -= len;
      checkRxPressure();
    });
  }

  function pushPart(f, buf) {
    f.parts.push(buf);
    f.partsLen += buf.byteLength;
    fileRx.inflight += buf.byteLength;
    if (f.partsLen >= RX_BATCH) flushParts(f);
    checkRxPressure();
  }

  function onFileMessage(ev) {
    var data = ev.data;
    if (typeof data === 'string') {
      var msg = R.parseJson(data);
      if (!msg) return;
      if (msg.t === 'file-start') startFile(msg);
      else if (msg.t === 'file-end') endFile(msg);
      return;
    }
    var f = fileRx.cur;
    if (!f) return;
    if (data instanceof Blob) {
      flushParts(f);
      fileRx.chain = fileRx.chain.then(function () { return data.arrayBuffer(); }).then(function (buf) { return writeChunk(f, buf); });
    } else if (data instanceof ArrayBuffer) {
      pushPart(f, data);
    }
  }

  function writeChunk(f, buf) {
    if (!f.ok || f.failed) return null;
    f.received += buf.byteLength;
    if (f.received > f.size) { f.failed = '数据长度超出声明大小'; return null; }
    return ED.saveFileChunk(f.id, buf).catch(function (e) {
      f.failed = (e && e.message) || '写入失败';
    });
  }

  function startFile(msg) {
    if (typeof msg.id !== 'string' || typeof msg.name !== 'string' || !(msg.size >= 0)) return;
    if (fileRx.cur) abortCurrentFile();
    var f = { id: msg.id, name: msg.name, size: Number(msg.size), received: 0, ok: false, failed: null, parts: [], partsLen: 0 };
    fileRx.cur = f;
    log('开始接收文件', f.name, R.formatBytes(f.size));
    fileRx.chain = fileRx.chain.then(function () {
      return ED.saveFileStart(f.id, f.name, f.size);
    }).then(function (r) {
      f.ok = !!(r && r.ok);
      if (!f.ok) f.failed = (r && r.error) || '被控端无法创建文件';
    }).catch(function (e) {
      f.failed = (e && e.message) || '被控端无法创建文件';
    });
  }

  function endFile(msg) {
    var f = fileRx.cur;
    if (!f || f.id !== msg.id) return;
    fileRx.cur = null;
    flushParts(f);
    fileRx.chain = fileRx.chain.then(function () {
      if (f.ok && !f.failed && f.received !== f.size) f.failed = '文件不完整';
      if (!f.ok || f.failed) {
        if (f.ok) ED.saveFileAbort(f.id);
        R.sendJson(state.file, { t: 'file-done', id: f.id, path: '', error: f.failed || '接收失败' });
        log('文件接收失败', f.name, f.failed);
        return;
      }
      return ED.saveFileEnd(f.id).then(function (r) {
        var p = (r && r.path) || '';
        R.sendJson(state.file, { t: 'file-done', id: f.id, path: p });
        log('文件已保存', p);
      });
    }).catch(function (e) {
      R.sendJson(state.file, { t: 'file-done', id: f.id, path: '', error: (e && e.message) || '保存失败' });
    });
  }

  function abortCurrentFile() {
    var f = fileRx.cur;
    if (!f) return;
    fileRx.cur = null;
    f.failed = '传输中断';
    fileRx.inflight -= f.partsLen;
    f.parts = [];
    f.partsLen = 0;
    checkRxPressure();
    fileRx.chain = fileRx.chain.then(function () {
      if (f.ok) ED.saveFileAbort(f.id);
    });
  }

  // ---------------------------------------------------------------- 对端可信闸门（DTLS 远端证书核对）

  /**
   * 主进程已按 fmac 校验过 answer 里的 DTLS 指纹，但「哪条指纹真正被 WebRTC 用来握手」取决于 Chromium 的解析器。
   * 纵深防御：连接建立（connectionState=connected，此时 DTLS 已握手完成）后立即用 getStats 读远端证书，
   * 交主进程核对它是 fmac 认证过的指纹。通过前控制端发来的 ctrl / input / file 消息全部排队不处理
   * （主进程也拒绝注入键鼠、写文件、读写剪贴板、读光标），核对失败立即以 insecure 结束会话（关闭连接）。
   *
   * 视频不在编码层拦（encodings[0].active=false 到核对通过再打开）：实测静止画面时抓屏不出新帧，
   * 打开编码层后可能永远等不到首帧（假屏幕 desktop 模式稳定复现）。核对在 connected 后 1~2ms 完成，
   * 而首帧在 connected 后约 50~100ms 才编码发出，核对实际总是先于首帧；控制端也要核对通过才显示画面。
   */
  function setupGate() {
    state.gate = R.createPeerGate({
      verify: function (certs) { return ED.verifyDtls(certs); },
      onPass: function (certs, ms) {
        log('DTLS 远端证书核对通过', since(), '用时 ' + ms + 'ms', certs[0].algorithm);
      },
      onFail: function (reason) {
        if (state.closing) return;
        log('DTLS 远端证书核对失败，可能遭到中间人攻击', reason);
        close('insecure');
      }
    });
  }

  // ---------------------------------------------------------------- 连接

  function setupChannels(pc) {
    var ctrl = pc.createDataChannel('ctrl', { ordered: true });
    var file = pc.createDataChannel('file', { ordered: true });
    // 鼠标移动专用：不排序、不重传。ctrl 是可靠有序的，弱网丢一个包会把后面的移动全堵住（实测 ping p90 比 p50 多 200~400ms）；
    // 移动丢了无所谓，下一次移动就是新位置。旧版控制端不认识这个通道，照旧全走 ctrl
    var input = pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 });
    input.onmessage = state.gate.wrap(function (ev) {
      var msg = R.parseJson(ev.data);
      if (msg && msg.t === 'mm') handleInput(msg);
    });
    state.input = input;
    file.binaryType = 'arraybuffer';
    ctrl.binaryType = 'arraybuffer';
    // 通道打开、收到消息都要等 DTLS 远端证书核对通过（见 setupGate）
    ctrl.onopen = state.gate.wrap(onCtrlOpen);
    ctrl.onmessage = state.gate.wrap(onCtrlMessage);
    ctrl.onclose = function () {
      log('ctrl 通道关闭');
      if (state.current) ED.input({ t: 'release-all', displayId: state.current.id });
      if (state.ready) close('peer-closed');
    };
    file.onopen = function () { log('file 通道已打开'); };
    file.onmessage = state.gate.wrap(onFileMessage);
    file.onclose = function () { abortCurrentFile(); };
    state.ctrl = ctrl;
    state.file = file;
  }

  /** 读一次 getStats，记选中的候选对（类型/协议/地址类型）；选中对变化或首帧编码出来时也记 */
  async function logIce(tag, force) {
    var pc = state.pc;
    if (!pc) return null;
    var report;
    try { report = await pc.getStats(); } catch (e) { return null; }
    var sum = R.summarizeIce(report);
    var key = R.selectedKey(sum);
    if (force || (key && key !== state.iceKey)) {
      state.iceKey = key || state.iceKey;
      log('[ICE]', tag, since(), R.formatIceSummary(sum));
    }
    if (!state.firstFrameLogged) {
      report.forEach(function (s) {
        if (!state.firstFrameLogged && s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video') && s.framesEncoded > 0) {
          state.firstFrameLogged = true;
          log('首帧已编码', since(), (s.frameWidth || 0) + '×' + (s.frameHeight || 0), s.encoderImplementation || '');
        }
      });
    }
    return sum;
  }

  /** 连上后 1s 记一次 ICE 摘要，之后每 5s 检查选中的候选对是否变化（网络切换、ICE 重启） */
  function startIceLog() {
    if (state.timers.iceLog) return;
    var n = 0;
    function tick() {
      n++;
      logIce(n === 1 ? '已连接' : '候选对变化', n === 1).finally(function () {
        if (state.closing || !state.pc) return;
        state.timers.iceLog = setTimeout(tick, state.firstFrameLogged ? 5000 : 1000);
      });
    }
    state.timers.iceLog = setTimeout(tick, 1000);
  }

  function onConnectionState() {
    var pc = state.pc;
    if (!pc) return;
    var s = pc.connectionState;
    log('connectionState', s);
    if (s === 'connected') {
      if (!state.connected) { log('连接建立', since()); state.connectedAt = Date.now(); }
      state.connected = true;
      if (state.gate) state.gate.check(pc);
      clearTimeout(state.timers.connect);
      clearTimeout(state.timers.disconnect);
      state.timers.disconnect = null;
      startIceLog();
    } else if (s === 'disconnected') {
      clearTimeout(state.timers.disconnect);
      state.timers.disconnect = setTimeout(function () {
        if (state.pc && state.pc.connectionState !== 'connected') close('network-lost');
      }, DISCONNECT_GRACE);
    } else if (s === 'failed') {
      var why = state.connected ? 'network-lost' : 'ice-failed';
      logIce('连接失败', true).finally(function () { close(why); });
    } else if (s === 'closed') {
      close('peer-closed');
    }
  }

  async function onSignal(data) {
    if (!data || typeof data !== 'object') return;
    try {
      switch (data.kind) {
        case 'answer':
          if (!state.pc || state.pc.signalingState !== 'have-local-offer') return;
          // 发送端带宽估计的起点 / 下限写进 answer 的视频 fmtp（rtc-common SEND_BWE）；只改这两个参数，指纹核对照旧用原样的 fmac 结果
          await state.pc.setRemoteDescription(R.toDescription('answer',
            typeof data.sdp === 'string' ? R.withSendBitrate(data.sdp, R.SEND_BWE.START_KBPS, R.SEND_BWE.MIN_KBPS) : data.sdp));
          // Chromium 实际解析出的指纹必须都在主进程按 fmac 认证过的集合里
          if (!R.remoteFingerprintsOk(state.pc, data.fps)) {
            log('answer 解析出的 DTLS 指纹未经认证，可能遭到中间人攻击');
            close('insecure');
            return;
          }
          await state.iceQueue.flush();
          log('已设置 answer', since());
          armCodecWarm();
          break;
        case 'ice':
          if (state.iceQueue && data.candidate) await state.iceQueue.add(data.candidate);
          break;
        case 'toast':
          if (data.msg) toast(data.msg);
          break;
        case 'displays-changed':
          onDisplaysChanged(data.why);
          break;
        case 'hangup':
          close(data.reason || 'peer-closed');
          break;
        case 'bye':
          // 主进程结束会话、马上要销毁本窗口：先关掉连接（pc.close 会给 TURN 服务器发释放请求，
          // 直接销毁窗口则中转分配要等 10 分钟才过期，连续重连几次就会 486 配额用完），关完告诉主进程
          state.closing = true;
          cleanup();
          if (typeof ED.tornDown === 'function') { try { ED.tornDown(); } catch (e) { /* ignore */ } }
          break;
        default:
          break;
      }
    } catch (e) {
      log('处理信令失败', data.kind, e);
    }
  }

  async function start() {
    if (!ED) { log('缺少 window.ppdesk'); return; }
    ED.onSignal(onSignal);

    var session = await ED.getSession();
    state.session = session || {};
    if (R.isQuality(state.session.quality)) state.quality = state.session.quality;
    log('会话', state.session.connId, '控制端', state.session.peerId, state.session.peerName || '');

    var displays = await ED.getDisplays();
    log('枚举显示器', since(), Array.isArray(displays) ? displays.length + ' 个' : '失败');
    if (!Array.isArray(displays) || !displays.length) {
      // 没有可抓的屏幕：mac 未授权屏幕录制，或 Windows 远程桌面会话已断开/最小化
      log('没有可用的显示器');
      close('capture-failed');
      return;
    }
    state.displays = displays;
    state.current = displays.find(function (d) { return d.primary; }) || displays[0];

    var stream;
    try {
      stream = await captureDisplay(state.current);
    } catch (e) {
      log('抓屏失败', e);
      close('capture-failed');
      return;
    }
    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    watchTrack(state.track);
    setPreview(stream);
    var ts = state.track && state.track.getSettings ? state.track.getSettings() : {};
    log('抓屏已开始', since(), state.current.width + '×' + state.current.height, '缩放', state.current.scaleFactor || 1,
      '采集轨道', (ts.width || '?') + '×' + (ts.height || '?') + '@' + (ts.frameRate || '?') + 'fps');

    // max-bundle：视频和数据通道共用一条传输，只收集一套候选（balanced 时每段各一套：中转分配翻倍，TURN 配额很快用完）
    var pc = new RTCPeerConnection({
      iceServers: Array.isArray(state.session.iceServers) ? state.session.iceServers : [],
      bundlePolicy: 'max-bundle'
    });
    state.pc = pc;
    state.iceQueue = R.createIceQueue(pc);
    var gathered = [];
    pc.onicecandidate = function (e) {
      if (e.candidate) {
        var d = R.describeCandidate(e.candidate);
        if (d) gathered.push(d.type + '/' + d.protocol + ':' + d.kind);
        ED.sendSignal({ kind: 'ice', candidate: e.candidate.toJSON() });
      }
    };
    pc.onicegatheringstatechange = function () {
      if (pc.iceGatheringState === 'complete') log('[ICE] 本地候选收集完成', since(), gathered.join(' ') || '无');
    };
    var iceErrors = 0;
    pc.onicecandidateerror = function (e) {
      // TURN/STUN 不可达时会报，只记服务器地址和错误码（最多 6 条），便于排查「中转连不上」
      if (++iceErrors > 6) return;
      log('[ICE] 候选收集出错', since(), (e && e.url) || '', (e && e.errorCode) || '', (e && e.errorText) || '');
    };
    pc.onconnectionstatechange = onConnectionState;
    pc.oniceconnectionstatechange = function () { log('iceConnectionState', pc.iceConnectionState, since()); };

    state.sender = pc.addTrack(state.track, stream);
    preferCodecs(pc, state.sender, R.START_CODEC_ORDER);
    setupGate();
    setupChannels(pc);

    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ED.sendSignal({ kind: 'offer', sdp: pc.localDescription.sdp });
    log('已发送 offer', since());
    // 编码器参数需要在 setLocalDescription 之后设置；控制端连上后会再发它选的画质
    applyQuality(state.quality, '被控端默认设置');

    state.timers.connect = setTimeout(function () {
      if (state.connected) return;
      logIce('连接超时', true).finally(function () { close('ice-timeout'); });
    }, CONNECT_TIMEOUT);
  }

  function cleanup() {
    Object.keys(state.timers).forEach(function (k) {
      clearTimeout(state.timers[k]);
      clearInterval(state.timers[k]);
      state.timers[k] = null;
    });
    abortCurrentFile();
    if (state.current) {
      try { ED.input({ t: 'release-all', displayId: state.current.id }); } catch (e) { /* ignore */ }
    }
    if (state.fake) { state.fake.stop(); state.fake = null; }
    if (state.stream) state.stream.getTracks().forEach(function (t) { t.stop(); });
    if (state.track) state.track.stop();
    var pc = state.pc;
    state.pc = null;
    if (pc) {
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch (e) { /* ignore */ }
    }
  }

  function close(reason) {
    if (state.closing) return;
    state.closing = true;
    log('结束会话', reason || '');
    cleanup();
    try { ED.close(reason || 'host-closed'); } catch (e) { /* ignore */ }
  }

  window.addEventListener('beforeunload', cleanup);

  start().catch(function (e) {
    log('启动失败', e);
    close('host-error');
  });
})();
