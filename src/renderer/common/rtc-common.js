/*
 * PP远程 PPDesk — 控制端 / 被控端共用的 WebRTC 工具
 * 以 <script> 引入（渲染进程无 require），挂到 window.EDRtc。
 */
(function () {
  'use strict';

  var CHUNK_SIZE = 16 * 1024;             // 文件分片 16KB（SPEC 第 5 节）
  var HIGH_WATER = 1024 * 1024;           // bufferedAmount 超过 1MB 时等待
  var LOW_WATER = 256 * 1024;             // bufferedamountlow 阈值
  var READ_BLOCK = 1024 * 1024;           // 一次从磁盘读 1MB 再切片，减少 IO 次数
  // DataChannel 单条消息上限是 SCTP maxMessageSize（Chromium 为 256KB），
  // 剪贴板按 JSON 序列化后的 UTF-8 字节限制在 200KB，超出不同步并提示
  var CLIP_MAX = 200 * 1024;
  var FILE_PAUSE_KEY = '__edFilePaused';

  // 画质预设：smooth=2Mbps/30fps/≤1280 宽，balanced=5Mbps/30fps/≤1920 宽，hd=12Mbps/60fps/原始
  var QUALITY = {
    smooth: { label: '流畅', maxBitrate: 2000000, maxFramerate: 30, maxWidth: 1280 },
    balanced: { label: '均衡', maxBitrate: 5000000, maxFramerate: 30, maxWidth: 1920 },
    hd: { label: '高清', maxBitrate: 12000000, maxFramerate: 60, maxWidth: 0 }
  };

  function isQuality(level) {
    return level === 'smooth' || level === 'balanced' || level === 'hd';
  }

  /** '835948575' → '835 948 575' */
  function formatId(id) {
    var s = String(id == null ? '' : id).replace(/\D/g, '');
    if (!s) return '';
    return s.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
  }

  function getQuery() {
    var out = {};
    try {
      var sp = new URLSearchParams(window.location.search);
      sp.forEach(function (v, k) { out[k] = v; });
    } catch (e) { /* ignore */ }
    return out;
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /** 安全发送 JSON 文本；通道未打开时返回 false */
  function sendJson(dc, obj) {
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      console.warn('[EDRtc] send failed', e);
      return false;
    }
  }

  function parseJson(data) {
    if (typeof data !== 'string') return null;
    try {
      var o = JSON.parse(data);
      return o && typeof o === 'object' ? o : null;
    } catch (e) {
      return null;
    }
  }

  /** 把 {sdp} 字段（字符串或 RTCSessionDescriptionInit）统一成 RTCSessionDescriptionInit */
  function toDescription(type, sdp) {
    if (sdp && typeof sdp === 'object') {
      return { type: sdp.type || type, sdp: sdp.sdp };
    }
    return { type: type, sdp: String(sdp || '') };
  }

  /**
   * ICE 候选排队：远端 candidate 在 setRemoteDescription 之前到达时先缓存，
   * 设置远端描述后调用 flush()。
   */
  function createIceQueue(pc) {
    var pending = [];
    function apply(c) {
      return pc.addIceCandidate(c).catch(function (e) {
        console.warn('[EDRtc] addIceCandidate failed', e && e.message);
      });
    }
    return {
      add: function (candidate) {
        if (!candidate) return Promise.resolve();
        if (pc.remoteDescription && pc.remoteDescription.type) return apply(candidate);
        pending.push(candidate);
        return Promise.resolve();
      },
      flush: function () {
        var list = pending;
        pending = [];
        return Promise.all(list.map(apply));
      },
      get size() { return pending.length; }
    };
  }

  /** {t:'clip', text} 序列化后是否在单条消息上限内 */
  function clipFits(text) {
    if (typeof text !== 'string') return false;
    if (text.length > CLIP_MAX) return false;
    return byteLength(JSON.stringify({ t: 'clip', text: text })) <= CLIP_MAX;
  }

  /** 接收端写盘跟不上时会发 file-pause / file-resume，发送端据此暂停 */
  function setFilePaused(dc, paused) {
    if (!dc) return;
    dc[FILE_PAUSE_KEY] = !!paused;
    if (!paused && dc.__edResume) { var r = dc.__edResume; dc.__edResume = null; r(); }
  }

  function waitResumed(dc) {
    return new Promise(function (resolve, reject) {
      if (!dc[FILE_PAUSE_KEY]) { resolve(); return; }
      function fail() { dc.removeEventListener('close', fail); reject(new Error('通道已关闭')); }
      dc.__edResume = function () { dc.removeEventListener('close', fail); resolve(); };
      dc.addEventListener('close', fail);
    });
  }

  /** 等待 DataChannel 缓冲降到阈值以下 */
  function waitBufferedLow(dc) {
    return new Promise(function (resolve, reject) {
      if (dc.readyState !== 'open') { reject(new Error('通道已关闭')); return; }
      if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) { resolve(); return; }
      function done() {
        dc.removeEventListener('bufferedamountlow', done);
        dc.removeEventListener('close', fail);
        resolve();
      }
      function fail() {
        dc.removeEventListener('bufferedamountlow', done);
        dc.removeEventListener('close', fail);
        reject(new Error('通道已关闭'));
      }
      dc.addEventListener('bufferedamountlow', done);
      dc.addEventListener('close', fail);
    });
  }

  /**
   * 通过 file 通道发送一个文件：{t:'file-start'} → ArrayBuffer 分片(16KB) → {t:'file-end'}
   * opts: { id, onProgress(sent, size), isCancelled() }
   */
  async function sendFile(dc, file, opts) {
    opts = opts || {};
    var id = opts.id || uuid();
    if (!dc || dc.readyState !== 'open') throw new Error('文件通道未就绪');
    dc.bufferedAmountLowThreshold = LOW_WATER;
    var size = file.size;
    if (!sendJson(dc, { t: 'file-start', id: id, name: file.name, size: size })) {
      throw new Error('文件通道未就绪');
    }
    var sent = 0;
    var lastReport = 0;
    while (sent < size) {
      if (opts.isCancelled && opts.isCancelled()) throw new Error('已取消');
      var blockEnd = Math.min(size, sent + READ_BLOCK);
      var block = await file.slice(sent, blockEnd).arrayBuffer();
      for (var off = 0; off < block.byteLength; off += CHUNK_SIZE) {
        if (dc.readyState !== 'open') throw new Error('连接已断开');
        if (dc[FILE_PAUSE_KEY]) await waitResumed(dc);
        if (dc.bufferedAmount > HIGH_WATER) await waitBufferedLow(dc);
        var piece = block.slice(off, Math.min(block.byteLength, off + CHUNK_SIZE));
        dc.send(piece);
        sent += piece.byteLength;
        var now = Date.now();
        if (opts.onProgress && (now - lastReport > 100 || sent === size)) {
          lastReport = now;
          opts.onProgress(sent, size);
        }
      }
    }
    if (opts.onProgress) opts.onProgress(sent, size);
    if (!sendJson(dc, { t: 'file-end', id: id })) throw new Error('连接已断开');
    return id;
  }

  /**
   * 统计采样：每秒 getStats，计算码率/帧率/分辨率/RTT。
   * direction: 'inbound'（控制端）或 'outbound'（被控端）
   */
  function createStatsSampler(pc, direction, onSample, interval) {
    var prev = null;
    var timer = null;
    var running = false;

    async function tick() {
      if (!running || pc.connectionState === 'closed') return;
      var report;
      try {
        report = await pc.getStats();
      } catch (e) {
        return;
      }
      var rtpType = direction === 'outbound' ? 'outbound-rtp' : 'inbound-rtp';
      var rtp = null;
      var pair = null;
      var pairsById = {};
      var transport = null;
      var candidates = {};
      report.forEach(function (s) {
        if (s.type === rtpType && (s.kind === 'video' || s.mediaType === 'video')) rtp = s;
        else if (s.type === 'candidate-pair') pairsById[s.id] = s;
        else if (s.type === 'transport') transport = s;
        else if (s.type === 'local-candidate' || s.type === 'remote-candidate') candidates[s.id] = s;
      });
      if (transport && transport.selectedCandidatePairId) pair = pairsById[transport.selectedCandidatePairId];
      if (!pair) {
        Object.keys(pairsById).forEach(function (k) {
          var p = pairsById[k];
          if (!pair && (p.selected || (p.nominated && p.state === 'succeeded'))) pair = p;
        });
      }
      var now = performance.now();
      var bytes = rtp ? (direction === 'outbound' ? rtp.bytesSent : rtp.bytesReceived) || 0 : 0;
      var frames = rtp ? (direction === 'outbound' ? rtp.framesEncoded : rtp.framesDecoded) || 0 : 0;
      var sample = {
        bitrate: 0,
        fps: 0,
        width: rtp ? rtp.frameWidth || 0 : 0,
        height: rtp ? rtp.frameHeight || 0 : 0,
        rtt: pair && typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
        relay: false,
        path: null,
        packetsLost: rtp ? rtp.packetsLost || 0 : 0
      };
      if (pair) {
        sample.path = classifyPath(candidates[pair.localCandidateId], candidates[pair.remoteCandidateId]);
        sample.relay = !!(sample.path && sample.path.relay);
      }
      if (prev) {
        var dt = (now - prev.time) / 1000;
        if (dt > 0) {
          sample.bitrate = Math.max(0, ((bytes - prev.bytes) * 8) / dt);
          sample.fps = Math.max(0, Math.round((frames - prev.frames) / dt));
        }
      }
      if (rtp && typeof rtp.framesPerSecond === 'number' && rtp.framesPerSecond > 0) {
        sample.fps = Math.round(rtp.framesPerSecond);
      }
      prev = { time: now, bytes: bytes, frames: frames };
      try { onSample(sample); } catch (e) { console.error(e); }
    }

    return {
      start: function () {
        if (running) return;
        running = true;
        timer = setInterval(tick, interval || 1000);
        tick();
      },
      stop: function () {
        running = false;
        if (timer) clearInterval(timer);
        timer = null;
        prev = null;
      }
    };
  }

  /**
   * 根据选中 candidate-pair 的本地/远端候选判断连接类型。
   * 本地 host/srflx/prflx 为「直连」，本地 relay 为「中转」（relayProtocol 为到 TURN 的协议 udp/tcp/tls）；
   * 本地不是 relay 但对端是 relay 时也是经 TURN 中转（对端那一段的协议本端看不到）。
   * 返回 {relay, label, localType, remoteType, protocol, via:'local'|'remote'|null}，无候选信息返回 null。
   */
  function classifyPath(local, remote) {
    if (!local && !remote) return null;
    var lt = (local && local.candidateType) || null;
    var rt = (remote && remote.candidateType) || null;
    var via = lt === 'relay' ? 'local' : rt === 'relay' ? 'remote' : null;
    var protocol = null;
    if (via === 'local') {
      protocol = String(local.relayProtocol || local.protocol || '').toLowerCase() || null;
    }
    return {
      relay: !!via,
      label: via ? '中转' : '直连',
      localType: lt,
      remoteType: rt,
      protocol: protocol,
      via: via
    };
  }

  /** 连接类型的展示文字：'直连' / '中转 TLS' / '中转（对方）' */
  function pathText(path) {
    if (!path) return '';
    if (!path.relay) return '直连';
    if (path.protocol) return '中转 ' + path.protocol.toUpperCase();
    return path.via === 'remote' ? '中转（对方）' : '中转';
  }

  // ---------------------------------------------------------------- 弱网自适应码率

  var ABR = {
    INTERVAL: 2000,          // host 每 2s 采样一次
    LOSS_HIGH: 0.05,         // 丢包 > 5% 降码率
    LOSS_LOW: 0.01,          // 丢包 < 1% 持续一段时间后回升
    DOWN_FACTOR: 0.7,        // 每次降 30%
    RECOVER_AFTER: 10000,    // 好网络持续 10s 才开始回升
    UP_STEP: 0.1,            // 每次回升档位上限的 10%
    MIN_BITRATE: 300000,     // 下限 300 Kbps（且不低于档位上限的 10%）
    MIN_PACKETS: 20          // 采样周期内发出的包太少时不判断
  };

  /**
   * 两次 outbound-rtp / remote-inbound-rtp 采样之间的丢包率（0..1）。
   * prev/cur: {packetsSent, packetsLost}（packetsLost 来自 remote-inbound-rtp 的累计值）
   * 包太少或数据异常时返回 null（不据此调整）。
   */
  function computeLossRate(prev, cur, minPackets) {
    if (!prev || !cur) return null;
    var sent = Number(cur.packetsSent) - Number(prev.packetsSent);
    var lost = Number(cur.packetsLost) - Number(prev.packetsLost);
    if (!isFinite(sent) || !isFinite(lost)) return null;
    if (sent < (minPackets == null ? ABR.MIN_PACKETS : minPackets)) return null;
    if (lost < 0) lost = 0;
    return Math.min(1, lost / sent);
  }

  function abrFloor(ceiling) {
    return Math.min(ceiling, Math.max(ABR.MIN_BITRATE, Math.round(ceiling * 0.1)));
  }

  /** 新的自适应码率状态：从档位上限开始 */
  function createAbrState(ceiling) {
    return { ceiling: ceiling, bitrate: ceiling, goodSince: null };
  }

  /**
   * 纯函数：根据一次采样更新自适应码率。
   * state: {ceiling, bitrate, goodSince}；sample: {loss: 0..1|null, rtt?: ms}；now: ms
   * 规则：丢包 > 5% 立即降 30%（不低于下限）；丢包 < 1% 持续 10s 后每次采样回升档位上限的 10%，直到上限；
   *       介于两者之间保持不变并重新计时。loss 为 null（样本不足）时不改变。
   * 返回 {state: 新状态, changed: 码率是否变化, action: 'down'|'up'|'hold'}
   */
  function abrStep(state, sample, now) {
    var next = { ceiling: state.ceiling, bitrate: state.bitrate, goodSince: state.goodSince };
    var loss = sample ? sample.loss : null;
    if (loss == null || !isFinite(loss)) return { state: next, changed: false, action: 'hold' };
    if (loss > ABR.LOSS_HIGH) {
      next.bitrate = Math.max(abrFloor(next.ceiling), Math.round(next.bitrate * ABR.DOWN_FACTOR));
      next.goodSince = null;
      return { state: next, changed: next.bitrate !== state.bitrate, action: next.bitrate !== state.bitrate ? 'down' : 'hold' };
    }
    if (loss < ABR.LOSS_LOW) {
      if (next.goodSince == null) next.goodSince = now;
      if (next.bitrate < next.ceiling && now - next.goodSince >= ABR.RECOVER_AFTER) {
        next.bitrate = Math.min(next.ceiling, Math.round(next.bitrate + next.ceiling * ABR.UP_STEP));
        return { state: next, changed: true, action: 'up' };
      }
      return { state: next, changed: false, action: 'hold' };
    }
    next.goodSince = null;
    return { state: next, changed: false, action: 'hold' };
  }

  function formatBitrate(bps) {
    if (!bps || bps < 0) return '0 Kbps';
    if (bps >= 1000000) return (bps / 1000000).toFixed(bps >= 10000000 ? 0 : 1) + ' Mbps';
    return Math.round(bps / 1000) + ' Kbps';
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  /** 毫秒 → 00:12:34 */
  function formatDuration(ms) {
    var s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    function p(x) { return x < 10 ? '0' + x : String(x); }
    return p(h) + ':' + p(m) + ':' + p(sec);
  }

  function platformLabel(p) {
    if (p === 'mac') return 'macOS';
    if (p === 'win') return 'Windows';
    if (p === 'linux') return 'Linux';
    return '未知系统';
  }

  /** 当前渲染进程所在系统（被控端 host 窗口没有 platform 字段时用） */
  function detectPlatform() {
    var s = '';
    try {
      s = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
    } catch (e) { s = navigator.userAgent || ''; }
    s = String(s).toLowerCase();
    if (s.indexOf('mac') >= 0) return 'mac';
    if (s.indexOf('win') >= 0) return 'win';
    return 'linux';
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /** 字符串的 UTF-8 字节数（剪贴板 1MB 限制用） */
  function byteLength(str) {
    try {
      return new TextEncoder().encode(String(str)).length;
    } catch (e) {
      return String(str).length * 3;
    }
  }

  /**
   * 视频画面坐标换算（object-fit: contain）：客户端坐标 → 远端显示器 0..1。
   * rect 为 video 元素的 {left, top, width, height}；vw/vh 为视频分辨率。
   * 返回 {x, y, inside}（inside 表示落在画面内、不在黑边上），无法换算时返回 null。
   */
  function mapToVideo(clientX, clientY, rect, vw, vh) {
    if (!vw || !vh || !rect || !rect.width || !rect.height) return null;
    var scale = Math.min(rect.width / vw, rect.height / vh);
    var cw = vw * scale;
    var ch = vh * scale;
    var left = rect.left + (rect.width - cw) / 2;
    var top = rect.top + (rect.height - ch) / 2;
    var x = (clientX - left) / cw;
    var y = (clientY - top) / ch;
    return { x: x, y: y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  }

  var api = Object.freeze({
    mapToVideo: mapToVideo,
    CHUNK_SIZE: CHUNK_SIZE,
    HIGH_WATER: HIGH_WATER,
    LOW_WATER: LOW_WATER,
    CLIP_MAX: CLIP_MAX,
    clipFits: clipFits,
    setFilePaused: setFilePaused,
    QUALITY: QUALITY,
    isQuality: isQuality,
    formatId: formatId,
    getQuery: getQuery,
    uuid: uuid,
    sendJson: sendJson,
    parseJson: parseJson,
    toDescription: toDescription,
    createIceQueue: createIceQueue,
    waitBufferedLow: waitBufferedLow,
    sendFile: sendFile,
    createStatsSampler: createStatsSampler,
    classifyPath: classifyPath,
    pathText: pathText,
    ABR: ABR,
    computeLossRate: computeLossRate,
    createAbrState: createAbrState,
    abrStep: abrStep,
    formatBitrate: formatBitrate,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    platformLabel: platformLabel,
    detectPlatform: detectPlatform,
    escapeHtml: escapeHtml,
    byteLength: byteLength
  });
  if (typeof window !== 'undefined') window.EDRtc = api;
  // 供 Node 单元测试 require（渲染进程沙箱里没有 module，不影响）
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})();
