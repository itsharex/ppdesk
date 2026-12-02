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

  // 画质预设：smooth=2Mbps/30fps/≤1280 宽，balanced=5Mbps/60fps/≤1920 宽，hd=12Mbps/60fps/原始
  var QUALITY = {
    smooth: { label: '流畅', maxBitrate: 2000000, maxFramerate: 30, maxWidth: 1280 },
    balanced: { label: '均衡', maxBitrate: 5000000, maxFramerate: 60, maxWidth: 1920 },
    hd: { label: '高清', maxBitrate: 12000000, maxFramerate: 60, maxWidth: 0 }
  };

  function isQuality(level) {
    return level === 'smooth' || level === 'balanced' || level === 'hd';
  }

  // 传输清晰度（只影响编码尺寸，不改对方系统分辨率）：
  // auto = 跟随画质档（QUALITY.maxWidth，原有行为）；orig = 原画（不缩小）；1080 / 720 = 缩到 1920×1080 / 1280×720 框内。
  // 用户明确选了清晰度时以它为准（不再受画质档宽度上限限制），码率 / 帧率仍按画质档。
  var CLARITY = {
    auto: { label: '自动' },
    orig: { label: '原画' },
    '1080': { label: '1080p', w: 1920, h: 1080 },
    '720': { label: '720p', w: 1280, h: 720 }
  };

  function isClarity(v) {
    return v === 'auto' || v === 'orig' || v === '1080' || v === '720';
  }

  /** 源尺寸 w×h 在画质档 level、清晰度 clarity 下的 scaleResolutionDownBy（≥1） */
  function encodeScale(w, h, level, clarity) {
    if (!(w > 0) || !(h > 0)) return 1;
    if (clarity === 'orig') return 1;
    var c = CLARITY[clarity];
    if (c && c.w) {
      // 按长边 / 短边放进框里（竖屏也一样）
      return Math.max(1, Math.max(w, h) / c.w, Math.min(w, h) / c.h);
    }
    var q = QUALITY[level] || QUALITY.balanced;
    return q.maxWidth && w > q.maxWidth ? w / q.maxWidth : 1;
  }

  /**
   * 「匹配本地窗口」：从对方支持的分辨率里选不超过 maxW×maxH、宽高比最接近的一档（比例差不多时取面积大的）。
   * 都放不下返回 null（调用方可改用本地屏幕尺寸再试）。modes: [{w, h}]
   */
  function pickMatch(modes, maxW, maxH) {
    if (!Array.isArray(modes) || !(maxW > 0) || !(maxH > 0)) return null;
    var want = maxW / maxH;
    var best = null;
    modes.forEach(function (m) {
      if (!m || !(m.w > 0) || !(m.h > 0) || m.w > maxW || m.h > maxH) return;
      var diff = Math.abs(Math.log((m.w / m.h) / want));
      if (!best || diff < best.diff - 0.01 || (Math.abs(diff - best.diff) <= 0.01 && m.w * m.h > best.m.w * best.m.h)) {
        best = { m: m, diff: diff };
      }
    });
    return best ? best.m : null;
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

  /**
   * 信令里的 sdp 转成 RTCSessionDescriptionInit。type 一律用调用方给的（offer / answer），
   * 只接受字符串：以前允许 {type, sdp} 并采用里面的 type，中间人可以把校验过的 SDP 换个类型塞进来。
   * 主进程交给渲染进程的一定是检查过的字符串（auth.inspectSdp）。
   */
  function toDescription(type, sdp) {
    return { type: type, sdp: typeof sdp === 'string' ? sdp : '' };
  }

  // ---------------------------------------------------------------- DTLS 指纹 / 远端证书核对（纵深防御）

  /** SDP 里的 a=fingerprint，规整成 'sha-256 AA:BB:..'（与主进程 auth.sdpFingerprints 相同），去重排序 */
  function sdpFingerprintList(sdp) {
    var set = {};
    var re = /^a=fingerprint:(\S+) (\S+?)\r?$/gm;
    var m;
    var text = typeof sdp === 'string' ? sdp : '';
    while ((m = re.exec(text))) set[m[1].toLowerCase() + ' ' + m[2].toUpperCase()] = 1;
    return Object.keys(set).sort();
  }

  /**
   * setRemoteDescription 之后：WebRTC 栈实际解析出的指纹（remoteDescription.sdp 是按解析结果重新序列化的）
   * 必须全部在主进程按 fmac 认证过的集合 fps 里。用来兜住「MAC 提取规则和 WebRTC 解析规则不一致」这一类问题。
   */
  function remoteFingerprintsOk(pc, fps) {
    if (!pc || !pc.remoteDescription || !Array.isArray(fps) || !fps.length) return false;
    var list = sdpFingerprintList(pc.remoteDescription.sdp);
    return list.length > 0 && list.every(function (f) { return fps.indexOf(f) >= 0; });
  }

  /**
   * 从 getStats 报告里取 DTLS 已连上的 transport 的远端证书：[{algorithm, fingerprint, der}]。
   * transport 指向的证书统计缺失时放一条空记录（主进程会判为不一致，宁可断开也不放行）。
   */
  function remoteCertsFromStats(report) {
    var out = [];
    var seen = {};
    var byId = {};
    report.forEach(function (s) { if (s && s.id) byId[s.id] = s; });
    report.forEach(function (s) {
      if (!s || s.type !== 'transport' || !s.remoteCertificateId) return;
      if (s.dtlsState && s.dtlsState !== 'connected') return;
      if (seen[s.remoteCertificateId]) return;
      seen[s.remoteCertificateId] = 1;
      var c = byId[s.remoteCertificateId];
      out.push({
        algorithm: c && c.fingerprintAlgorithm ? String(c.fingerprintAlgorithm) : '',
        fingerprint: c && c.fingerprint ? String(c.fingerprint) : '',
        der: c && typeof c.base64Certificate === 'string' ? c.base64Certificate : ''
      });
    });
    return out;
  }

  var DTLS_CHECK_TIMEOUT = 5000;
  var DTLS_CHECK_RETRY = 20;

  /**
   * 对端可信闸门：连接建立后核对 DTLS 远端证书，通过前对方发来的数据（键鼠 / 文件 / 剪贴板 / 控制消息）
   * 和本端要做的事（显示画面、发剪贴板等）都先排队，通过后按顺序执行；核对失败则全部丢弃。
   * opts: { verify(certs) → Promise<boolean>（主进程核对）, onPass(certs, ms), onFail(reason), max }
   * gate.run(fn) 排队或立即执行；gate.wrap(fn) 包装事件处理函数；gate.check(pc) 发起核对（幂等）。
   */
  function createPeerGate(opts) {
    var max = opts.max || 4000;
    var g = { passed: false, failed: false, checking: false, queue: [], dropped: 0 };
    function fail(reason) {
      g.checking = false;
      g.failed = true;
      g.queue = [];
      if (opts.onFail) opts.onFail(reason);
    }
    g.run = function (fn) {
      if (g.passed) { fn(); return; }
      if (g.failed) return;
      if (g.queue.length < max) g.queue.push(fn);
      else g.dropped++;
    };
    g.wrap = function (fn) {
      return function () {
        var self = this;
        var args = arguments;
        g.run(function () { fn.apply(self, args); });
      };
    };
    g.check = function (pc) {
      if (g.passed || g.failed || g.checking || !pc) return;
      g.checking = true;
      var t0 = Date.now();
      function attempt() {
        if (g.failed) return;
        pc.getStats().then(function (report) {
          var certs = remoteCertsFromStats(report);
          if (!certs.length) {
            // connectionState 已是 connected 时通常第一次就能读到；读不到就稍等重试
            if (Date.now() - t0 > (opts.timeout || DTLS_CHECK_TIMEOUT)) { fail('no-remote-certificate'); return; }
            setTimeout(attempt, DTLS_CHECK_RETRY);
            return;
          }
          return Promise.resolve(opts.verify(certs)).then(function (ok) {
            if (g.failed) return;
            if (!ok) { fail('certificate-mismatch'); return; }
            g.checking = false;
            g.passed = true;
            var q = g.queue;
            g.queue = [];
            if (opts.onPass) opts.onPass(certs, Date.now() - t0);
            q.forEach(function (fn) {
              try { fn(); } catch (e) { console.error('[gate]', e); }
            });
          });
        }).catch(function (e) { fail('error: ' + (e && e.message ? e.message : e)); });
      }
      attempt();
    };
    return g;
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
      report.forEach(function (s) {
        if (s.type === rtpType && (s.kind === 'video' || s.mediaType === 'video')) rtp = s;
      });
      var ice = summarizeIce(report);
      var pair = ice.pair;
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
        ice: ice,
        frames: frames,
        packetsLost: rtp ? rtp.packetsLost || 0 : 0
      };
      if (pair) {
        sample.path = ice.path;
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

  // ---------------------------------------------------------------- ICE 排障信息
  // 日志里只记地址的「类型」和掩码后的网段（192.168.1.*），不记完整 IP。

  function ipv4(addr) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(addr || ''));
    if (!m) return null;
    var p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    return p.every(function (x) { return x <= 255; }) ? p : null;
  }

  /**
   * 地址类型：lan（私网）/ cgnat（100.64/10，运营商级 NAT 或 Tailscale 一类）/ proxy（198.18/15，
   * Clash 等代理软件 TUN 网卡常用）/ loopback / linklocal / mdns（*.local，浏览器隐藏的本机地址）/
   * public / ipv6-lan / ipv6 / unknown
   */
  function addrKind(addr) {
    var a = String(addr || '').toLowerCase();
    if (!a) return 'unknown';
    if (/\.local\.?$/.test(a)) return 'mdns';
    var p = ipv4(a);
    if (p) {
      if (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168)) return 'lan';
      if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return 'cgnat';
      if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return 'proxy';
      if (p[0] === 127) return 'loopback';
      if (p[0] === 169 && p[1] === 254) return 'linklocal';
      return 'public';
    }
    if (a.indexOf(':') >= 0) {
      if (a === '::1') return 'loopback';
      if (/^fe[89ab]/.test(a)) return 'linklocal';
      if (/^f[cd]/.test(a)) return 'ipv6-lan';
      return 'ipv6';
    }
    return 'unknown';
  }

  /** 192.168.1.23 → 192.168.1.*；IPv6 只留前两段；mDNS 名 → *.local */
  function maskAddr(addr) {
    var a = String(addr || '');
    if (!a) return '';
    if (/\.local\.?$/i.test(a)) return '*.local';
    var p = ipv4(a);
    if (p) return p[0] + '.' + p[1] + '.' + p[2] + '.*';
    if (a.indexOf(':') >= 0) return a.split(':').slice(0, 2).join(':') + ':*';
    return '?';
  }

  function candInfo(c) {
    if (!c) return null;
    var addr = c.address || c.ip || '';
    return {
      type: c.candidateType || '?',
      protocol: String(c.protocol || '').toLowerCase() || null,
      relayProtocol: c.relayProtocol ? String(c.relayProtocol).toLowerCase() : null,
      kind: addrKind(addr),
      net: maskAddr(addr),
      networkType: c.networkType || null,
      _subnet: (function () { var p = ipv4(addr); return p ? p[0] + '.' + p[1] + '.' + p[2] : null; })(),
      _addr: addr
    };
  }

  /** 解析 candidate 字符串（a=candidate:... typ host ...）→ {type, protocol, kind, net} */
  function describeCandidate(cand) {
    var s = cand && typeof cand === 'object' ? cand.candidate : cand;
    var parts = String(s || '').replace(/^a=/, '').split(/\s+/);
    if (parts.length < 8) return null;
    var typIdx = parts.indexOf('typ');
    var info = {
      type: typIdx >= 0 ? parts[typIdx + 1] : '?',
      protocol: String(parts[2] || '').toLowerCase(),
      kind: addrKind(parts[4]),
      net: maskAddr(parts[4])
    };
    var tcpIdx = parts.indexOf('tcptype');
    if (tcpIdx >= 0) info.tcptype = parts[tcpIdx + 1];
    return info;
  }

  function candText(c) {
    if (!c) return '?';
    var s = c.type + '/' + (c.relayProtocol ? c.relayProtocol : c.protocol || '?');
    return s + '(' + c.kind + (c.net && c.net !== '?' ? ' ' + c.net : '') + ')';
  }

  /**
   * 从 getStats 报告里整理 ICE 状态：选中的候选对、双方候选的类型统计、候选对状态统计，
   * 以及「双方明明在同一局域网却走了中转」的判断。
   * 返回 {pair, path, selected:{local, remote, rtt, state}|null, local:[], remote:[], pairs:{state:n}, lan:{...}, lanHint}
   */
  function summarizeIce(report) {
    var pairsById = {};
    var transport = null;
    var cands = {};
    var locals = [];
    var remotes = [];
    report.forEach(function (s) {
      if (s.type === 'candidate-pair') pairsById[s.id] = s;
      else if (s.type === 'transport') transport = transport || s;
      else if (s.type === 'local-candidate' || s.type === 'remote-candidate') {
        cands[s.id] = s;
        (s.type === 'local-candidate' ? locals : remotes).push(candInfo(s));
      }
    });
    var pair = null;
    if (transport && transport.selectedCandidatePairId) pair = pairsById[transport.selectedCandidatePairId] || null;
    if (!pair) {
      Object.keys(pairsById).forEach(function (k) {
        var p = pairsById[k];
        if (!pair && (p.selected || (p.nominated && p.state === 'succeeded'))) pair = p;
      });
    }
    var pairs = {};
    Object.keys(pairsById).forEach(function (k) {
      var st = pairsById[k].state || '?';
      pairs[st] = (pairs[st] || 0) + 1;
    });
    var out = { pair: pair, path: null, selected: null, local: locals, remote: remotes, pairs: pairs, lan: null, lanHint: null };
    if (pair) {
      var lc = cands[pair.localCandidateId];
      var rc = cands[pair.remoteCandidateId];
      out.path = classifyPath(lc, rc);
      out.selected = {
        local: candInfo(lc),
        remote: candInfo(rc),
        rtt: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
        state: pair.state || null
      };
    }
    out.lan = lanInfo(locals, remotes);
    if (out.path && out.path.relay && (out.lan.sameSubnet || out.lan.sameNat)) {
      out.lanHint = '局域网直连失败';
      out.path.lanHint = out.lanHint;
    }
    if (out.path) out.path.proxy = out.lan.proxy;
    return out;
  }

  /**
   * 双方是否像在同一局域网：本地与对方的 host 候选在同一 /24 私网网段（sameSubnet），
   * 或双方 STUN 探到的公网出口地址相同（sameNat，host 地址被 mDNS 隐藏时靠它判断）。
   * proxy：本机有 198.18/15 的 host 候选（代理软件的 TUN 虚拟网卡）。
   */
  function lanInfo(locals, remotes) {
    var info = { sameSubnet: false, sameNat: false, proxy: false };
    var localNets = {};
    var localPub = {};
    locals.forEach(function (c) {
      if (c.type === 'host' && c.kind === 'lan' && c._subnet) localNets[c._subnet] = 1;
      if (c.type === 'host' && c.kind === 'proxy') info.proxy = true;
      if ((c.type === 'srflx' || c.type === 'prflx') && c.kind === 'public' && c._addr) localPub[c._addr] = 1;
    });
    remotes.forEach(function (c) {
      if (c.type === 'host' && c.kind === 'lan' && c._subnet && localNets[c._subnet]) info.sameSubnet = true;
      if (c.type === 'srflx' && c.kind === 'public' && c._addr && localPub[c._addr]) info.sameNat = true;
    });
    return info;
  }

  function countTypes(list) {
    var m = {};
    list.forEach(function (c) {
      var k = c.type + '/' + (c.relayProtocol || c.protocol || '?') + (c.kind && c.kind !== 'unknown' ? ':' + c.kind : '');
      m[k] = (m[k] || 0) + 1;
    });
    return Object.keys(m).map(function (k) { return k + (m[k] > 1 ? '×' + m[k] : ''); }).join(' ') || '无';
  }

  /** 一行日志：选中候选对 + 双方候选统计 + 候选对状态 */
  function formatIceSummary(sum) {
    if (!sum) return '无 ICE 统计';
    var parts = [];
    if (sum.selected) {
      parts.push('选中 ' + pathText(sum.path) + '：本地 ' + candText(sum.selected.local) + ' ⇄ 对方 ' + candText(sum.selected.remote) +
        (sum.selected.rtt != null ? ' RTT ' + sum.selected.rtt + 'ms' : ''));
    } else {
      parts.push('尚无选中的候选对');
    }
    parts.push('本地候选 ' + countTypes(sum.local));
    parts.push('对方候选 ' + countTypes(sum.remote));
    parts.push('候选对 ' + (Object.keys(sum.pairs).map(function (k) { return k + '×' + sum.pairs[k]; }).join(' ') || '无'));
    if (sum.lan) {
      var flags = [];
      if (sum.lan.sameSubnet) flags.push('同一网段');
      else if (sum.lan.sameNat) flags.push('同一公网出口');
      if (sum.lan.proxy) flags.push('本机有代理 TUN 网卡');
      if (flags.length) parts.push(flags.join('，'));
    }
    if (sum.lanHint) parts.push('⚠ ' + sum.lanHint);
    return parts.join('；');
  }

  /** 选中候选对的指纹（变化时重新记日志） */
  function selectedKey(sum) {
    if (!sum || !sum.selected) return '';
    return candText(sum.selected.local) + '|' + candText(sum.selected.remote);
  }

  /**
   * 「局域网直连失败、改走中转」的可读原因。platform 为本机系统（'mac'/'win'/...）。
   */
  function lanHintDetail(path, platform) {
    if (!path || !path.lanHint) return '';
    var reasons = [];
    if (platform === 'mac') reasons.push('本机的 PP远程 没有「本地网络」权限（系统设置 › 隐私与安全性 › 本地网络，打开 PP远程 后重新连接）');
    reasons.push(path.proxy ? '本机开着代理软件的 TUN/增强模式（如 Clash），局域网流量被它接管' : '代理软件（如 Clash 的 TUN/增强模式）接管了局域网流量');
    reasons.push('对方电脑的防火墙拦截了 PP远程');
    return '双方在同一局域网，但直连失败，已改走中转服务器（延迟更高、画质受限）。可能原因：\n' +
      reasons.map(function (r, i) { return (i + 1) + '. ' + r; }).join('\n');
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

  // ---------------------------------------------------------------- 视频统计日志（每 10 秒一行，排查「卡」用）

  var VIDEO_LOG_INTERVAL = 10000;

  /**
   * 从 getStats 报告里取视频收发的累计计数。direction: 'outbound'（被控端）/ 'inbound'（控制端）。
   * 被控端额外取 media-source（采集源实际出了多少帧）——区分「抓屏不出帧」和「编码/网络跟不上」。
   */
  function pickVideoStats(report, direction) {
    var o = { ts: 0, has: false };
    var transport = null;
    var pairs = {};
    var sources = {};
    var srcId = null;
    report.forEach(function (s) {
      var video = s.kind === 'video' || s.mediaType === 'video';
      if (direction === 'outbound' && s.type === 'outbound-rtp' && video) {
        srcId = s.mediaSourceId || null;
        o.has = true;
        o.ts = s.timestamp;
        o.frames = s.framesEncoded || 0;
        o.bytes = s.bytesSent || 0;
        o.width = s.frameWidth || 0;
        o.height = s.frameHeight || 0;
        o.limit = s.qualityLimitationReason || '';
        o.limitDur = s.qualityLimitationDurations || null;
        o.target = s.targetBitrate || 0;
        o.impl = s.encoderImplementation || '';
        o.keyFrames = s.keyFramesEncoded || 0;
        o.pli = s.pliCount || 0;
      } else if (direction === 'outbound' && s.type === 'media-source' && video) {
        sources[s.id] = s;
      } else if (direction === 'inbound' && s.type === 'inbound-rtp' && video) {
        o.has = true;
        o.ts = s.timestamp;
        o.frames = s.framesDecoded || 0;
        o.recvFrames = s.framesReceived || 0;
        o.dropped = s.framesDropped || 0;
        o.bytes = s.bytesReceived || 0;
        o.width = s.frameWidth || 0;
        o.height = s.frameHeight || 0;
        o.freezes = s.freezeCount || 0;
        o.freezeDur = s.totalFreezesDuration || 0;
        o.lost = s.packetsLost || 0;
        o.jitter = typeof s.jitter === 'number' ? Math.round(s.jitter * 1000) : null;
        o.impl = s.decoderImplementation || '';
      } else if (s.type === 'transport') {
        transport = transport || s;
      } else if (s.type === 'candidate-pair') {
        pairs[s.id] = s;
      }
    });
    // 采集源：取发送端当前在用的那个（mediaSourceId）；replaceTrack（切换显示器 / 改分辨率后重新抓屏）后
    // 会换成新的 media-source，帧数从 0 重新累计，formatVideoLog 据 capId 判断换没换源
    var src = (srcId && sources[srcId]) || null;
    if (!src) Object.keys(sources).forEach(function (k) { src = sources[k]; });
    if (src) {
      o.capId = src.id || '';
      o.capFrames = src.frames || 0;
      o.capWidth = src.width || 0;
      o.capHeight = src.height || 0;
    }
    var pair = transport && transport.selectedCandidatePairId ? pairs[transport.selectedCandidatePairId] : null;
    if (pair && typeof pair.availableOutgoingBitrate === 'number') o.avail = pair.availableOutgoingBitrate;
    return o;
  }

  function perSec(cur, prev, key, dt) {
    var d = (Number(cur[key]) || 0) - (Number(prev[key]) || 0);
    return dt > 0 && d > 0 ? d / dt : 0;
  }

  /**
   * 两次 pickVideoStats 之间的一行日志。extra: {cursor: 次数}（这段时间收发的远端光标位置更新数）。
   * 例（被控端）：采集 30fps 编码 30fps 发送 1.2 Mbps 目标 4.8 Mbps 可用 5.6 Mbps 1920×1080 受限 none
   */
  function formatVideoLog(prev, cur, direction, extra) {
    if (!cur || !cur.has) return '无视频统计';
    var dt = prev && prev.has && cur.ts > prev.ts ? (cur.ts - prev.ts) / 1000 : 0;
    var p = prev && prev.has ? prev : cur;
    var parts = [];
    var size = cur.width && cur.height ? cur.width + '×' + cur.height : '--';
    if (direction === 'outbound') {
      if (cur.capFrames != null) {
        var capSize = cur.capWidth ? '(' + cur.capWidth + '×' + cur.capHeight + ')' : '';
        if (p !== cur && p.capId !== cur.capId) {
          // 这段时间里重新抓过屏：新采集源的帧数从 0 算起，没法和上次相减，别记成「采集 0fps」误导排查
          parts.push('采集 --fps' + capSize + '（期间重新抓屏）');
        } else {
          parts.push('采集 ' + perSec(cur, p, 'capFrames', dt).toFixed(1) + 'fps' + capSize);
        }
      }
      parts.push('编码 ' + perSec(cur, p, 'frames', dt).toFixed(1) + 'fps');
      parts.push('发送 ' + formatBitrate(perSec(cur, p, 'bytes', dt) * 8));
      if (cur.target) parts.push('目标 ' + formatBitrate(cur.target));
      if (cur.avail) parts.push('可用带宽 ' + formatBitrate(cur.avail));
      parts.push(size);
      var lim = '受限 ' + (cur.limit || '?');
      if (cur.limitDur && p.limitDur && dt) {
        var busy = ['cpu', 'bandwidth', 'other'].map(function (k) {
          var d = (cur.limitDur[k] || 0) - (p.limitDur[k] || 0);
          return d > 0.05 ? k + ' ' + d.toFixed(1) + 's' : '';
        }).filter(Boolean);
        if (busy.length) lim += '（' + busy.join(' ') + '）';
      }
      parts.push(lim);
      var kf = (cur.keyFrames || 0) - (p.keyFrames || 0);
      var pli = (cur.pli || 0) - (p.pli || 0);
      if (kf > 0 || pli > 0) parts.push('关键帧 +' + kf + ' PLI +' + pli);
    } else {
      parts.push('接收 ' + perSec(cur, p, 'recvFrames', dt).toFixed(1) + 'fps');
      parts.push('解码 ' + perSec(cur, p, 'frames', dt).toFixed(1) + 'fps');
      parts.push('码率 ' + formatBitrate(perSec(cur, p, 'bytes', dt) * 8));
      parts.push(size);
      var dropped = (cur.dropped || 0) - (p.dropped || 0);
      if (dropped > 0) parts.push('丢弃 ' + dropped + ' 帧');
      var fz = (cur.freezes || 0) - (p.freezes || 0);
      if (fz > 0) parts.push('卡顿 ' + fz + ' 次 ' + Math.max(0, (cur.freezeDur || 0) - (p.freezeDur || 0)).toFixed(1) + 's');
      var lost = (cur.lost || 0) - (p.lost || 0);
      if (lost > 0) parts.push('丢包 ' + lost);
      if (cur.jitter != null) parts.push('抖动 ' + cur.jitter + 'ms');
    }
    if (extra && typeof extra.cursor === 'number' && dt) parts.push('光标 ' + (extra.cursor / dt).toFixed(1) + '次/s');
    if (cur.impl) parts.push(cur.impl);
    return parts.join(' ');
  }

  // ---------------------------------------------------------------- 远端光标

  /**
   * mapToVideo 的反向：远端显示器 0..1 坐标 → 相对 video 元素左上角的像素位置（object-fit: contain）。
   * rect 只用 width/height。无法换算时返回 null。
   */
  function videoToElement(x, y, rect, vw, vh) {
    if (!vw || !vh || !rect || !rect.width || !rect.height || !isFinite(x) || !isFinite(y)) return null;
    var scale = Math.min(rect.width / vw, rect.height / vh);
    var cw = vw * scale;
    var ch = vh * scale;
    return { left: (rect.width - cw) / 2 + x * cw, top: (rect.height - ch) / 2 + y * ch };
  }

  /** 光标位置是否明显变化（0..1 坐标，阈值约万分之五，2560 宽时约 1 像素） */
  function cursorMoved(a, b) {
    if (!a || !b) return a !== b;
    return Math.abs(a.x - b.x) > 0.0005 || Math.abs(a.y - b.y) > 0.0005;
  }

  // ---- 指针（光标） ----
  // 控制端两种显示方式：
  //   remote：画面上不显示本机指针，只看对方画面里的指针（一个指针，形状就是对方的真实形状，但要等画面回来才动）；
  //   local ：显示本机指针（立即响应），形状跟随对方当前的指针形状；对方画面里的指针会稍晚跟上（看到两个指针）。
  // 被控端抓屏画面里本来就带系统指针（Chromium 抓屏一定会把指针画进去，见 docs/field-notes.md），去不掉，
  // 所以默认 remote；被控端声明画面里没有指针（cur-caps inFrame:false）时只能用 local。
  var CURSOR_MODES = { remote: '只显示对方的指针', local: '显示本机指针' };
  var CURSOR_MODE_DEFAULT = 'remote';
  function isCursorMode(v) { return v === 'remote' || v === 'local'; }
  /** 实际是否隐藏本机指针：mode 为用户选择，inFrame 为对方画面里是否带指针（未知时按带指针算） */
  function hideLocalPointer(mode, inFrame) {
    return (isCursorMode(mode) ? mode : CURSOR_MODE_DEFAULT) === 'remote' && inFrame !== false;
  }
  // 被控端报的指针形状 → CSS cursor（未知形状按箭头）
  var CURSOR_CSS = {
    arrow: 'default', text: 'text', vtext: 'vertical-text', hand: 'pointer', wait: 'wait', progress: 'progress',
    crosshair: 'crosshair', move: 'move', 'ew-resize': 'ew-resize', 'ns-resize': 'ns-resize',
    'nwse-resize': 'nwse-resize', 'nesw-resize': 'nesw-resize', 'not-allowed': 'not-allowed', help: 'help', none: 'none'
  };
  function cursorCss(shape) {
    return (typeof shape === 'string' && Object.prototype.hasOwnProperty.call(CURSOR_CSS, shape)) ? CURSOR_CSS[shape] : 'default';
  }
  function isCursorShape(shape) {
    return typeof shape === 'string' && Object.prototype.hasOwnProperty.call(CURSOR_CSS, shape);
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

  /** 一句话版本（弹出提示用，单行） */
  function lanHintShort(path, platform) {
    if (!path || !path.lanHint) return '';
    return '双方在同一局域网，但直连失败，已改走中转（延迟更高）。' + (platform === 'mac' ?
      '请在「系统设置 › 隐私与安全性 › 本地网络」里打开 PP远程，或关闭代理软件的 TUN 模式后重新连接' :
      '可能是代理软件（TUN 模式）或防火墙拦截了局域网连接');
  }

  var api = Object.freeze({
    mapToVideo: mapToVideo,
    videoToElement: videoToElement,
    cursorMoved: cursorMoved,
    CURSOR_MODES: CURSOR_MODES,
    CURSOR_MODE_DEFAULT: CURSOR_MODE_DEFAULT,
    isCursorMode: isCursorMode,
    hideLocalPointer: hideLocalPointer,
    cursorCss: cursorCss,
    isCursorShape: isCursorShape,
    VIDEO_LOG_INTERVAL: VIDEO_LOG_INTERVAL,
    pickVideoStats: pickVideoStats,
    formatVideoLog: formatVideoLog,
    CHUNK_SIZE: CHUNK_SIZE,
    HIGH_WATER: HIGH_WATER,
    LOW_WATER: LOW_WATER,
    CLIP_MAX: CLIP_MAX,
    clipFits: clipFits,
    setFilePaused: setFilePaused,
    QUALITY: QUALITY,
    isQuality: isQuality,
    CLARITY: CLARITY,
    isClarity: isClarity,
    encodeScale: encodeScale,
    pickMatch: pickMatch,
    formatId: formatId,
    getQuery: getQuery,
    uuid: uuid,
    sendJson: sendJson,
    parseJson: parseJson,
    toDescription: toDescription,
    sdpFingerprintList: sdpFingerprintList,
    remoteFingerprintsOk: remoteFingerprintsOk,
    remoteCertsFromStats: remoteCertsFromStats,
    createPeerGate: createPeerGate,
    createIceQueue: createIceQueue,
    waitBufferedLow: waitBufferedLow,
    sendFile: sendFile,
    createStatsSampler: createStatsSampler,
    classifyPath: classifyPath,
    pathText: pathText,
    addrKind: addrKind,
    maskAddr: maskAddr,
    describeCandidate: describeCandidate,
    summarizeIce: summarizeIce,
    formatIceSummary: formatIceSummary,
    selectedKey: selectedKey,
    lanHintDetail: lanHintDetail,
    lanHintShort: lanHintShort,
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
