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

  // ---------------------------------------------------------------- 编码策略（屏幕内容）
  //
  // 0.1.8 实测（docs/field-notes.md「快速滚动掉帧」）：VP8 的运动搜索只覆盖约 16 像素/帧，快速滚动网页时几乎整帧重编，
  // QP 到顶每帧仍要 60KB+，5 Mbps 只能出 7–9fps；AV1（libaom 屏幕内容工具）同样 5 Mbps 能到 30fps，字也更清楚。
  // 所以发送端优先 AV1，对方不支持时自动协商到 VP8（Rust 版控制端只支持 H.264 / VP8）。

  /** 发送端编码器优先顺序（setCodecPreferences）：靠前的优先，其余保持浏览器默认顺序 */
  var VIDEO_CODEC_PREFERENCE = ['video/av1', 'video/vp8'];
  /** AV1 编码太慢（CPU 不够）时退回的编码器 */
  var VIDEO_CODEC_FALLBACK = 'video/vp8';
  /**
   * 三档统一：屏幕内容（detail：WebRTC 按屏幕共享处理，保清晰度、开 AV1 屏幕内容工具）+ 帧率和分辨率都不让 WebRTC 自己降。
   * 0.1.8 流畅档用 motion + maintain-framerate，WebRTC 会按画质自动降分辨率（1280×720 → 853×480 → 640×360），
   * 违反「最后才降分辨率」。分辨率改由我们自己按 autoResStep 最后一步降、并提示。
   */
  var CONTENT_HINT = 'detail';
  var DEGRADATION_PREFERENCES = ['maintain-framerate-and-resolution', 'maintain-resolution'];
  /** 我们降到最后一级仍跟不上时交还 WebRTC：保帧率、由它再降分辨率（autoResStep 'handoff'） */
  var HANDOFF_PREFERENCES = ['maintain-framerate', 'balanced'];

  /**
   * 各画质档优先用的编码器。流畅档（2 Mbps）用 VP8：gwin 实测 AV1 在码率吃紧时（QP 130–180）编码器会成串丢帧，
   * 慢 / 中速滚动每 25 秒卡顿 7–18 次（每次约 0.2 秒），VP8 同场景 0–1 次；均衡 / 高清码率宽裕，AV1 没有这个问题。
   */
  function tierCodec(level) {
    return level === 'smooth' ? VIDEO_CODEC_FALLBACK : VIDEO_CODEC_PREFERENCE[0];
  }

  /** setCodecPreferences 用的顺序：该档优先的编码器在前（另一个也协商上，会话中换档时不用重新协商就能切换） */
  function codecOrderFor(level) {
    var first = tierCodec(level);
    return [first].concat(VIDEO_CODEC_PREFERENCE.filter(function (m) { return m !== first; }));
  }

  function mimeOf(c) { return String((c && c.mimeType) || '').toLowerCase(); }

  /**
   * 按 prefer 排序编码器列表（RTCRtpSender.getCapabilities('video').codecs）：prefer 里的按其顺序排最前，
   * 其余（含 rtx / red / ulpfec 等辅助项）保持原顺序跟在后面。不改原数组。
   */
  function orderCodecs(codecs, prefer) {
    if (!Array.isArray(codecs)) return [];
    prefer = (prefer || VIDEO_CODEC_PREFERENCE).map(function (m) { return String(m).toLowerCase(); });
    var head = [];
    prefer.forEach(function (m) {
      codecs.forEach(function (c) { if (mimeOf(c) === m) head.push(c); });
    });
    return head.concat(codecs.filter(function (c) { return prefer.indexOf(mimeOf(c)) < 0; }));
  }

  // ---------------------------------------------------------------- 发送端带宽估计的起点 / 下限
  //
  // 0.1.10 交替 A/B（docs/field-notes.md「0.1.9 比 0.1.8 慢？」）：
  // 1) WebRTC 发送端带宽估计默认从 300 Kbps 起步，pacer 按 2.5 倍发，1080p 首个关键帧（VP8 约 39KB、AV1 约 55KB）
  //    要排队 300ms 左右才发完，AV1 关键帧更大、出画面更慢；
  // 2) 弱网（丢包 5–10%）时带宽估计被限制在「实际发出码率」附近：AV1 静止画面每帧只有 0.1KB（每秒约 20 Kbps），
  //    估计跟着掉到 40–150 Kbps；一开始拖窗口，编码器只能在这么低的码率下成串丢帧（VP8 静止时每秒 150 Kbps，估计还在 500K 左右）。
  // 被控端在 setRemoteDescription 前把起点 / 下限写进 answer 里视频编码器的 fmtp（x-google-start-bitrate / x-google-min-bitrate，
  // Chromium 发送端按它设带宽估计的起点和下限；对方不会看到，指纹不受影响）。
  var SEND_BWE = { START_KBPS: 1500, MIN_KBPS: 400 };
  var BWE_CODECS = /^(VP8|VP9|AV1|H264|H265)$/i;
  /**
   * 首帧前编码器码率上限：带宽估计起点提高后编码器按 1.2 Mbps 左右编首个关键帧，VP8 1080p 关键帧从约 36KB 变成约 70KB，
   * 省下的发送时间又被吃掉；首帧前把上限压到这里（关键帧和 0.1.8 一样小），pacer 仍按带宽估计的速度发。
   */
  var FIRST_FRAME_BPS = 300000;
  /** offer 里的编码器顺序：VP8 在前（首帧用 VP8，见 CODEC_WARM），AV1 也协商上，之后 setParameters 切换 */
  var START_CODEC_ORDER = ['video/vp8', 'video/av1'];

  /**
   * 纯函数：给 SDP 里每个视频 m 段的 VP8 / VP9 / AV1 / H264 / H265 的 fmtp 加上 x-google-start-bitrate / x-google-min-bitrate（kbps），
   * 已有的同名参数先去掉；没有 fmtp 行的在 rtpmap 后面补一行。只动这两个参数，其余行原样保留（含换行符风格）。
   */
  function withSendBitrate(sdp, startKbps, minKbps) {
    if (typeof sdp !== 'string' || !sdp) return sdp;
    var extra = [];
    if (startKbps > 0) extra.push('x-google-start-bitrate=' + Math.round(startKbps));
    if (minKbps > 0) extra.push('x-google-min-bitrate=' + Math.round(minKbps));
    if (!extra.length) return sdp;
    // 按行拆开、换行符原样保留（parts 偶数位是行，奇数位是它后面的换行符）
    var parts = sdp.split(/(\r\n|\n)/);
    var nl = sdp.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    // 先找出视频 m 段里要改的 payload type（值：是否已有 fmtp 行）
    var pts = {};
    var video = false;
    var i;
    for (i = 0; i < parts.length; i += 2) {
      if (/^m=/.test(parts[i])) video = /^m=video /.test(parts[i]);
      var m = video && /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(parts[i]);
      if (m && BWE_CODECS.test(m[2])) pts[m[1]] = false;
    }
    video = false;
    for (i = 0; i < parts.length; i += 2) {
      if (/^m=/.test(parts[i])) video = /^m=video /.test(parts[i]);
      var f = video && /^a=fmtp:(\d+)(?: (.*))?$/.exec(parts[i]);
      if (f && pts[f[1]] === false) {
        pts[f[1]] = true;
        var params = (f[2] || '').split(';').filter(function (p) { return p && !/^\s*x-google-(start|min)-bitrate=/i.test(p); });
        parts[i] = 'a=fmtp:' + f[1] + ' ' + params.concat(extra).join(';');
      }
    }
    // 没有 fmtp 的（Chromium 的 VP8 一般没有）：rtpmap 行后面补一行
    var out = '';
    video = false;
    for (i = 0; i < parts.length; i += 2) {
      var sep = i + 1 < parts.length ? parts[i + 1] : '';
      out += parts[i] + sep;
      if (/^m=/.test(parts[i])) video = /^m=video /.test(parts[i]);
      var r = video && /^a=rtpmap:(\d+) /.exec(parts[i]);
      if (r && pts[r[1]] === false) {
        pts[r[1]] = true;
        out += 'a=fmtp:' + r[1] + ' ' + extra.join(';') + (sep || nl);
      }
    }
    return out;
  }

  /** 'video/AV1' → 'AV1' */
  function codecName(mime) {
    var m = /^video\/(.+)$/i.exec(String(mime || ''));
    return m ? m[1].toUpperCase() : '';
  }

  /**
   * 编码 QP 是否已很高（接近各编码器在 WebRTC 里的上限：VP8 约 106–127，VP9 / AV1 约 224，H.264 51）。
   * 高 QP + 帧率掉 = 码率不够、编码器只能丢帧。
   */
  function qpHighThreshold(codec) {
    var c = String(codec || '').toLowerCase().replace(/^video\//, '');
    if (c === 'vp8') return 90;
    if (c === 'vp9' || c === 'av1') return 150;
    if (c === 'h264') return 40;
    return null;
  }

  function qpHigh(codec, qp) {
    if (!(qp > 0)) return false;
    var hi = qpHighThreshold(codec);
    return hi != null && qp >= hi;
  }

  // ---------------------------------------------------------------- 最后才降分辨率 / AV1 太慢退回 VP8
  //
  // 被控端每秒采样一次（host perfTick → videoRates）。判断时要分清三种「卡」（docs/field-notes.md）：
  //   码率不够：QP 到顶、每帧很大，编码器丢帧；CPU 不够：每秒编码耗时（每帧耗时 × 编码帧率）接近 1000ms；
  //   带宽估计刚崩（起滚瞬间目标码率几秒内掉到几十 Kbps）：编码器每帧也很慢、帧率 1fps，但 CPU 其实很闲，
  //   这时降分辨率 / 换编码器只会在最没带宽的时候连发关键帧，什么都不做、等估计回升反而最好。

  // 最后手段：编码帧率持续掉到 20 以下（码率 / CPU 跟不上、编码器在丢帧）时，我们自己逐级降编码分辨率
  // （在画质档 / 清晰度算出的尺寸上再缩：1080 → 900 → 720 → 540，流畅档 720 → 600 → 480 → 360），并在控制端提示；
  // 降到最后一级仍跟不上，交还 WebRTC（degradationPreference 改 maintain-framerate，由它再降）。
  // 画面平静（只有光标之类的小变化）几秒后直接恢复原分辨率；一直在动但编码很宽裕时按 hold 试探着升一级，
  // 升了很快又跟不上就退回、下次试探的间隔翻倍。
  var AUTO_RES = {
    FACTORS: [1, 1.2, 1.5, 2], // 额外的 scaleResolutionDownBy 倍数
    LOW_FPS: 20,             // 编码帧率低于它算「掉帧」
    MIN_CAP: 15,             // 采集帧率不低于它才判断（画面确实在变；不用固定的 24：流畅档 30fps 上限、弱机器采集本身就低）
    DROP_RATIO: 0.85,        // 编码帧率 ≤ 采集 × 它：编码器在丢帧
    DOWN_AFTER: 2,           // 连续几秒掉帧才降一级
    DOWN_GAP: 4000,          // 两次改分辨率至少隔多久（每次改都出一个关键帧，别连着降两级）
    HANDOFF_AFTER: 3,        // 降到最后一级后仍连续几秒掉帧：交还 WebRTC 自己降
    CALM_CAP: 12,            // 采集帧率低于它算「平静」
    QUIET_BPP: 0.02,         // 或者编码跟得上、QP 低且每像素每帧不到这么多比特（只有光标 / 光标闪烁这类小变化；
                             // gwin 实测静止 0.003–0.011，拖窗口 / 滚动 0.027 以上。gwin 静止时也一直采集 30fps+，只看采集帧率永远不平静）
    QUIET_AFTER: 4,          // 连续平静几秒直接恢复原分辨率
    QUIET_HOLD: 6000,        // 平静恢复：距上次改分辨率至少多久
    UP_AFTER: 5,             // 画面在动但编码很宽裕：连续几秒试探升一级
    ROOM_BUDGET: 800,        // 「很宽裕」：按升一级后的像素数折算，每秒编码耗时不超过这么多毫秒
    HOLD: 15000,             // 降级后至少多久才试探升级（平静恢复不受它限制）
    HOLD_MAX: 120000,        // 试探升级后很快又降：hold 翻倍，最多到这里
    REBOUND: 20000,          // 升级后多久之内又降算「试探失败」
    // 0.1.10：只在 CPU 受限时降。gwin 0.1.9 现场：经中转连上后带宽估计爬坡，VP8 编码 1–3fps、QP 到顶，
    // 6 秒、12 秒连降两级到 960×540；30 秒后编码回到 27fps 仍停在 960×540（升级要等 hold 且要 QP 低），一直很糊。
    // 带宽不够时降分辨率没用（编码器自己会降码率 / 帧率），所以连上后 RAMP_MS 内、或 qualityLimitationReason
    // 为 bandwidth 且编码器不忙时，帧率再低也不降。
    RAMP_MS: 15000,          // 连上后带宽估计爬坡期
    STEADY_FPS: 25,          // 降过之后编码帧率稳定在它以上（档位上限更低时取上限的 0.85）……
    STEADY_AFTER: 5,         // ……连续这么多秒，且编码器不忙，就升回一级（逐级）
    STEADY_GAP: 5000         // 稳定升级距上次改分辨率至少多久（试探失败、hold 翻倍后改等 hold）
  };

  function createAutoResState() {
    return { level: 0, low: 0, quiet: 0, room: 0, steady: 0, changedAt: 0, upAt: 0, probeAt: 0, hold: AUTO_RES.HOLD, handoff: false };
  }

  /**
   * 这一秒的受限原因：优先用 qualityLimitationDurations 两次采样之差里占时最多的（'cpu' / 'bandwidth' / 'other'），
   * 这一秒一直没受限给 'none'；没有时长统计时用瞬时的 qualityLimitationReason。
   */
  function limitReason(prev, cur) {
    if (!cur) return '';
    var a = prev && prev.limitDur, b = cur.limitDur;
    if (a && b && typeof b === 'object') {
      var best = '', bestD = 0;
      Object.keys(b).forEach(function (k) {
        var d = (Number(b[k]) || 0) - (Number(a[k]) || 0);
        if (k !== 'none' && d > bestD) { best = k; bestD = d; }
      });
      if (best) return best;
      return 'none';
    }
    return cur.limit || '';
  }

  /** CPU 受限：每秒编码耗时占满（busy），或 WebRTC 报 qualityLimitationReason = cpu */
  function cpuLimited(sample) {
    return !!sample && (!!sample.busy || sample.limit === 'cpu');
  }

  /** 降过之后帧率稳定：编码 ≥ STEADY_FPS（档位上限低时按上限 0.85），编码器不忙 */
  function steadyFps(sample) {
    if (!sample || sample.busy || !isFinite(sample.enc)) return false;
    var need = AUTO_RES.STEADY_FPS;
    if (sample.maxFps > 0) need = Math.min(need, sample.maxFps * 0.85);
    return sample.enc >= need;
  }

  function autoResFactor(state) {
    var lv = state && state.level > 0 ? Math.min(state.level, AUTO_RES.FACTORS.length - 1) : 0;
    return AUTO_RES.FACTORS[lv];
  }

  /** 编码跟得上采集（maxFps 为档位帧率上限，采集超过它的部分不算） */
  function keepsUp(sample) {
    var cap = sample.maxFps > 0 ? Math.min(sample.cap, sample.maxFps) : sample.cap;
    return sample.enc >= cap * 0.9;
  }

  /** 每像素每帧编码比特数（sample.kbPerFrame、sample.pixels 为当前编码尺寸的像素数） */
  function bitsPerPixel(sample) {
    if (!sample || !(sample.kbPerFrame > 0) || !(sample.pixels > 0)) return null;
    return sample.kbPerFrame * 8000 / sample.pixels;
  }

  /**
   * 画面平静：采集帧率低，或者编码跟得上、QP 不到上限一半、每像素每帧比特数很小（只有光标之类的小变化）。
   * 平静时升分辨率几乎不花码率和 CPU。
   */
  function isQuiet(sample) {
    if (!sample || !isFinite(sample.cap)) return false;
    if (sample.cap < AUTO_RES.CALM_CAP) return true;
    var hi = qpHighThreshold(sample.codec);
    var bpp = bitsPerPixel(sample);
    return keepsUp(sample) && hi != null && sample.qp != null && sample.qp <= hi / 2 && bpp != null && bpp <= AUTO_RES.QUIET_BPP;
  }

  /** 编码跟不上：画面在变、编码帧率低于 20 且明显低于采集，并且 QP 到顶（码率不够）或编码耗时占满（CPU 不够） */
  function isStarving(sample) {
    if (!(sample.cap >= AUTO_RES.MIN_CAP) || !(sample.enc < AUTO_RES.LOW_FPS)) return false;
    if (sample.busy) return true;
    return qpHigh(sample.codec, sample.qp) && sample.enc <= sample.cap * AUTO_RES.DROP_RATIO;
  }

  /** 画面在动、但编码很宽裕：跟得上、QP 不到上限的 2/3，且按升一级后的像素数折算每秒编码耗时仍够用 */
  function roomy(level, sample) {
    if (!(level > 0) || sample.encMs == null || !isFinite(sample.encMs) || sample.qp == null) return false;
    if (!keepsUp(sample)) return false;
    var hi = qpHighThreshold(sample.codec);
    if (hi == null || sample.qp > hi * 2 / 3) return false;
    var F = AUTO_RES.FACTORS;
    var lv = Math.min(level, F.length - 1);
    var ratio = Math.pow(F[lv] / F[lv - 1], 2);
    return sample.encMs * sample.enc * ratio <= AUTO_RES.ROOM_BUDGET;
  }

  /**
   * 纯函数：每秒一次采样，决定要不要降 / 恢复编码分辨率。
   * sample: {cap: 采集 fps, enc: 编码 fps, qp: 平均 QP, codec: 'video/AV1', busy: 每秒编码耗时 ≥ 700ms,
   *          encMs: 每帧编码耗时, kbPerFrame: 每帧 KB, pixels: 当前编码像素数, maxFps: 档位帧率上限,
   *          bweDrop: 带宽估计几秒内暴跌（bweDropped）, limit: 这一秒的受限原因（limitReason）,
   *          ramp: 连上后还在带宽爬坡期（RAMP_MS 内）}
   * 只在 CPU 受限（cpuLimited）时降；爬坡期不降。降过之后帧率稳定 ≥ STEADY_FPS 连续 STEADY_AFTER 秒逐级升回。
   * 返回 {state, changed, action: 'down'|'up'|'handoff'|'hold'}；'up' 时 state.level 可能直接回到 0（平静恢复）。
   */
  function autoResStep(state, sample, now) {
    var s = state || createAutoResState();
    var next = {
      level: s.level || 0, low: s.low || 0, quiet: s.quiet || 0, room: s.room || 0, steady: s.steady || 0,
      changedAt: s.changedAt || 0, upAt: s.upAt || 0, probeAt: s.probeAt || 0, hold: s.hold || AUTO_RES.HOLD, handoff: !!s.handoff
    };
    if (!sample || !isFinite(sample.cap) || !isFinite(sample.enc)) return { state: next, changed: false, action: 'hold' };
    if (sample.bweDrop) {
      // 带宽估计刚崩：不降也不升（都要出关键帧），等估计回升
      next.low = 0; next.quiet = 0; next.room = 0; next.steady = 0;
      return { state: next, changed: false, action: 'hold' };
    }
    // 掉帧但不是 CPU 不够（带宽爬坡 / 码率不够）：降分辨率没用，不计
    var starving = isStarving(sample) && cpuLimited(sample) && !sample.ramp;
    next.low = starving ? next.low + 1 : 0;
    next.quiet = !starving && isQuiet(sample) ? next.quiet + 1 : 0;
    next.room = !starving && roomy(next.level, sample) ? next.room + 1 : 0;
    // 平静时交给 quiet（直接回原分辨率），不按帧率稳定逐级升
    next.steady = !starving && !next.quiet && steadyFps(sample) ? next.steady + 1 : 0;
    var maxLevel = AUTO_RES.FACTORS.length - 1;
    var sinceChange = now - next.changedAt;
    if (next.low >= AUTO_RES.DOWN_AFTER && sinceChange >= AUTO_RES.DOWN_GAP) {
      if (next.level < maxLevel) {
        // 试探升级（编码很宽裕时升的那一级）后很快又降：试探失败，hold 翻倍（每次试探只翻一次）；
        // 平静恢复后又开始滚动而降，不算试探失败。很久没升过级则 hold 回到默认
        if (next.probeAt && now - next.probeAt < AUTO_RES.REBOUND) next.hold = Math.min(AUTO_RES.HOLD_MAX, next.hold * 2);
        else if (next.upAt && now - next.upAt > AUTO_RES.HOLD_MAX) next.hold = AUTO_RES.HOLD;
        next.probeAt = 0;
        next.level++;
        next.low = 0; next.quiet = 0; next.room = 0; next.steady = 0;
        next.changedAt = now;
        return { state: next, changed: true, action: 'down' };
      }
      if (!next.handoff && next.low >= AUTO_RES.HANDOFF_AFTER) {
        next.handoff = true;
        next.low = 0; next.quiet = 0; next.room = 0; next.steady = 0;
        next.changedAt = now;
        return { state: next, changed: true, action: 'handoff' };
      }
    }
    if (next.level > 0 || next.handoff) {
      if (next.quiet >= AUTO_RES.QUIET_AFTER && sinceChange >= AUTO_RES.QUIET_HOLD) {
        next.level = 0;
        next.handoff = false;
        next.low = 0; next.quiet = 0; next.room = 0; next.steady = 0;
        next.changedAt = now;
        next.upAt = now;
        next.probeAt = 0;
        return { state: next, changed: true, action: 'up' };
      }
      // 帧率稳定：逐级升回。等 STEADY_GAP；上次试探升级很快又降过（hold 已翻倍）就等 hold，免得来回切
      var steadyWait = next.hold > AUTO_RES.HOLD ? next.hold : AUTO_RES.STEADY_GAP;
      var steadyUp = next.steady >= AUTO_RES.STEADY_AFTER && sinceChange >= steadyWait;
      if (steadyUp || (next.room >= AUTO_RES.UP_AFTER && sinceChange >= next.hold)) {
        if (next.handoff) next.handoff = false;
        else next.level--;
        next.low = 0; next.quiet = 0; next.room = 0; next.steady = 0;
        next.changedAt = now;
        next.upAt = now;
        next.probeAt = now;
        return { state: next, changed: true, action: 'up' };
      }
    }
    return { state: next, changed: false, action: 'hold' };
  }

  // 带宽估计暴跌：目标码率不到最近几秒最高值的 1/4（起滚瞬间 5 Mbps → 32 Kbps 这类）。
  // 持续低的弱网不算（几秒后最近最高值也低了），那种情况照常降分辨率。
  var BWE_DROP = { WINDOW: 8, RATIO: 0.25 };

  /** hist：最近 WINDOW 秒的目标码率（不含本次）；target：本次目标码率 */
  function bweDropped(hist, target) {
    if (!(target > 0) || !Array.isArray(hist) || !hist.length) return false;
    var peak = 0;
    for (var i = Math.max(0, hist.length - BWE_DROP.WINDOW); i < hist.length; i++) if (hist[i] > peak) peak = hist[i];
    return target < peak * BWE_DROP.RATIO;
  }

  // AV1 编码太慢（CPU 不够）时退回 VP8：每帧编码超过 SLOW_MS（撑不住 20fps）、每秒编码耗时 ≥ BUSY_MS（CPU 真的满了）
  // 且画面在变，连续 AFTER 秒；退回时同时降一级分辨率（autoResFallbackLevel，只出一个关键帧）。gwin 实测：
  // AV1 降到 900p 每帧仍 50–55ms（省不了 CPU），VP8 1080p 快速滚动被码率卡在 6–8fps，VP8 900p 16–30fps。
  // host 在 AV1 疑似太慢、正在计数的几秒内不单独降分辨率。
  // 只看每帧耗时会误判：带宽估计崩时 libaom 每帧 86–142ms，但一秒只出 1 帧，每秒编码耗时才 100 多 ms，CPU 很闲。
  // gwin（4 核无 GPU）带宽正常时 1080p 快速滚动 AV1 每帧 49–56ms、17–19fps，每秒约 950ms，是真的 CPU 不够。
  // 退回后不是永久的：RETRY 之后画面平静时再试 AV1（codecRetryStep），又退回就把间隔翻倍。
  var CODEC_FALLBACK = { SLOW_MS: 50, BUSY_MS: 700, MIN_CAP: 15, AFTER: 3, RETRY: 60000, RETRY_MAX: 600000, RETRY_QUIET: 5 };

  /**
   * 纯函数：sample {codec, encMs, enc, cap, bweDrop}；返回 {state: {slow}, fallback: 是否该退回}。
   * 一秒一帧都没出（enc 0）时没有信息：计数不变。带宽估计暴跌期间清零（慢是码率导致的）。
   */
  function codecFallbackStep(state, sample) {
    var slow = state && state.slow ? state.slow : 0;
    var av1 = String(sample && sample.codec || '').toLowerCase() === 'video/av1';
    if (!av1 || !sample || sample.bweDrop) return { state: { slow: 0 }, fallback: false };
    if (!(sample.enc > 0) || sample.encMs == null || !isFinite(sample.encMs)) return { state: { slow: slow }, fallback: false };
    var cpuFull = sample.encMs * sample.enc >= CODEC_FALLBACK.BUSY_MS;
    if (cpuFull && sample.encMs > CODEC_FALLBACK.SLOW_MS && sample.cap >= CODEC_FALLBACK.MIN_CAP) slow++;
    else slow = 0;
    return { state: { slow: slow }, fallback: slow >= CODEC_FALLBACK.AFTER };
  }

  /** AV1 太慢退回 VP8 时的自动降分辨率级别：至少降一级（已经降过就保持） */
  function autoResFallbackLevel(state) {
    var lv = state && state.level > 0 ? state.level : 0;
    return Math.min(AUTO_RES.FACTORS.length - 1, Math.max(1, lv));
  }

  /** 把自动降分辨率直接设到 level（算一次「降」：计数清零、记变化时间，DOWN_GAP / hold 照常） */
  function autoResAt(state, level, now) {
    var s = state || createAutoResState();
    var next = { level: s.level || 0, low: 0, quiet: 0, room: 0, changedAt: s.changedAt || 0, upAt: s.upAt || 0, probeAt: 0, hold: s.hold || AUTO_RES.HOLD, handoff: !!s.handoff };
    if (level !== next.level) { next.level = level; next.changedAt = now; }
    return next;
  }

  /** 退回 VP8 后多久再试 AV1：第一次 RETRY，之后每退回一次翻倍（AV1 撑过 RETRY_MAX 没再退回就从头算） */
  function codecRetryWait(prevWait, av1Lasted) {
    if (!(prevWait > 0) || av1Lasted > CODEC_FALLBACK.RETRY_MAX) return CODEC_FALLBACK.RETRY;
    return Math.min(CODEC_FALLBACK.RETRY_MAX, prevWait * 2);
  }

  /**
   * 纯函数：已退回 VP8 时每秒一次，决定要不要再试 AV1。state {since: 退回时间, wait: 至少等多久, quiet: 连续平静秒数}。
   * 平静时切换（切换要出关键帧；平静时关键帧小，而且接着滚动时 AV1 的优势最大）。返回 {state, retry}
   */
  function codecRetryStep(state, sample, now) {
    var s = state || { since: now, wait: CODEC_FALLBACK.RETRY, quiet: 0 };
    var quiet = !!sample && !sample.bweDrop && isQuiet(sample) ? (s.quiet || 0) + 1 : 0;
    var next = { since: s.since, wait: s.wait, quiet: quiet };
    return { state: next, retry: now - s.since >= s.wait && quiet >= CODEC_FALLBACK.RETRY_QUIET };
  }

  // 起步先用 VP8 出首帧，再换 AV1（0.1.10 交替 A/B）：gwin 上 libaom 编 1080p 首个关键帧要约 150ms（VP8 约 40ms），
  // 关键帧还大约 40%，出画面比 0.1.8 慢约 200ms。均衡 / 高清档连上时先用 VP8，首帧出来后画面平静 QUIET 秒
  // （切换要出一个关键帧，平静时关键帧小、用户也不在操作）就换 AV1；一开始就在滚动（VP8 码率不够、丢帧）STARVE 秒立即换；
  // 最多等 MAX 毫秒。
  var CODEC_WARM = { QUIET: 2, STARVE: 2, MAX: 10000 };

  function createCodecWarm(now) {
    return { since: now, quiet: 0, starve: 0 };
  }

  /** 纯函数：起步 VP8 阶段每秒一次，决定要不要换 AV1。返回 {state, done, why: 'quiet'|'starve'|'timeout'} */
  function codecWarmStep(state, sample, now) {
    var s = state || createCodecWarm(now);
    var ok = !!sample && !sample.bweDrop;
    var next = {
      since: s.since,
      quiet: ok && isQuiet(sample) ? (s.quiet || 0) + 1 : 0,
      starve: ok && isFinite(sample.cap) && isFinite(sample.enc) && isStarving(sample) ? (s.starve || 0) + 1 : 0
    };
    var why = next.quiet >= CODEC_WARM.QUIET ? 'quiet' : next.starve >= CODEC_WARM.STARVE ? 'starve' : now - s.since >= CODEC_WARM.MAX ? 'timeout' : '';
    return { state: next, done: !!why, why: why };
  }

  // ---------------------------------------------------------------- 抓屏极慢（对方没有显示器 / 显示器已关闭）
  //
  // win188（没插显示器，只有 GameViewer 虚拟显卡）实测：Chromium 每抓一帧先初始化 DXGI 桌面复制（约 70ms），
  // 再等 500ms 还拿不到帧（dxgi_duplicator_controller「Failed to capture 1 frames within 500 milliseconds」）才退回 GDI，
  // 每帧约 630ms，加上抓屏 CPU 上限 50% 的节流，实际约 1fps，怎么动都一样。Chromium 这版没有能关 DXGI 或改用 WGC 抓整屏的开关
  // （Windows 版 Electron 45 里找不到 AllowWgcScreenCapturer 一类特性，DesktopCaptureOptions allow_wgc_screen_capturer 固定 0），
  // 只能检测出来告诉控制端。
  // 判断：画面里带系统指针，对方在移动鼠标时画面一定在变；连续 MOVE_SECS 秒每秒都收到 ≥ MIN_MOVES 次鼠标移动，
  // 这几秒平均采集帧率仍在 (MIN_FPS, MAX_FPS] 之间就算「抓屏极慢」。某一秒移动时采集 > RESET_FPS 说明抓屏正常，重新计；
  // 平均 ≤ MIN_FPS（锁屏 / UAC 安全桌面抓不到）不算。
  var SLOW_CAPTURE = { MIN_MOVES: 5, MOVE_SECS: 4, MAX_FPS: 2.5, MIN_FPS: 0.3, RESET_FPS: 5 };

  function createSlowCapture() {
    return { secs: 0, frames: 0, dt: 0 };
  }

  /**
   * 纯函数：每秒一次。sample: {cap: 采集 fps, dt: 秒, moves: 这段时间收到的鼠标移动次数}。
   * 返回 {state, slow: 是否判定抓屏极慢, fps: 判定时的平均采集帧率}
   */
  function slowCaptureStep(state, sample) {
    var s = state || createSlowCapture();
    var S = SLOW_CAPTURE;
    if (!sample || !(sample.dt > 0) || sample.cap == null || !isFinite(sample.cap)) return { state: s, slow: false, fps: 0 };
    var movesPerSec = (Number(sample.moves) || 0) / sample.dt;
    if (movesPerSec < S.MIN_MOVES) return { state: createSlowCapture(), slow: false, fps: 0 }; // 没在动鼠标：不判断
    if (sample.cap > S.RESET_FPS) return { state: createSlowCapture(), slow: false, fps: 0 };
    var next = { secs: s.secs + 1, frames: s.frames + sample.cap * sample.dt, dt: s.dt + sample.dt };
    if (next.secs < S.MOVE_SECS) return { state: next, slow: false, fps: 0 };
    var fps = next.frames / next.dt;
    var slow = fps > S.MIN_FPS && fps <= S.MAX_FPS;
    // 窗口往前滑：保留最近 MOVE_SECS-1 秒的平均
    var keep = (S.MOVE_SECS - 1) / S.MOVE_SECS;
    return { state: { secs: S.MOVE_SECS - 1, frames: next.frames * keep, dt: next.dt * keep }, slow: slow, fps: fps };
  }

  /**
   * 判断抓屏极慢用的「鼠标移动次数」：收到的移动和本机指针真正动了的次数（光标轮询发出的更新）取小。
   * 只数收到的不够：对方没给辅助功能权限（mac）、前台是管理员程序（Windows UIPI）等注入失败时指针不动，
   * 静止画面在只按变化出帧的抓屏（mac ScreenCaptureKit）下本来就只有 0–2fps，会被误判成「没有显示器」。
   */
  function slowCaptureMoves(received, cursorMoves) {
    var a = Number(received) || 0;
    var b = Number(cursorMoves) || 0;
    return Math.max(0, Math.min(a, b));
  }

  // 画面刚停下（滚动 / 拖窗口结束）时最后几帧常是码率不够时编出来的高 QP 糊帧。Chromium 抓屏画面不变就不出新帧，
  // 只靠约 1fps 的刷新帧，编码器要很久才把它补清楚（gwin 均衡档限 250K 实测：停下后 QP 196→40 约 16 秒，期间一直糊）。
  // 0.1.9 没这个问题是碰巧：被控端提示条一直在跳秒和闪红点，屏幕一直在变，采集一直 30fps+；0.1.10 提示条缩成小标签后
  // 静止时只剩 ~1fps。做法：刚动过（采集 ≥ MOVING_CAP）、停下来（采集 < STILL_CAP）后 MS 毫秒内把采集帧率下限提到 FPS
  // （applyConstraints frameRate.min，Chromium 按它补刷新帧），同条件约 7 秒变清楚，不限码率时 1–2 秒；之后撤掉，
  // 静止时不多耗 CPU / 流量。没有显示器、抓屏约 1fps 的机器采集到不了 MOVING_CAP，不会触发，不影响 slowCaptureStep。
  // 不用 frameRate.min = 0（WebRTC 零赫兹屏幕共享）：它在带宽不够时按最高帧率一直重复编码，4 核机器上 CPU 吃满。
  var REFRESH_BOOST = { FPS: 5, MOVING_CAP: 12, STILL_CAP: 3, MS: 10000 };

  function createRefreshBoost() {
    return { moving: false, until: 0 };
  }

  /**
   * 纯函数：每秒一次。cap: 这一秒采集帧率；now: 毫秒。
   * 返回 {state, on: 现在该不该提高采集下限, changed: on 和上次比变了没有（变了才 applyConstraints）}。
   * 动着的时候已开着就一直续期（不来回改约束），停下后 MS 才撤。
   */
  function refreshBoostStep(state, cap, now) {
    var s = state || createRefreshBoost();
    var B = REFRESH_BOOST;
    var wasOn = s.until > 0;
    if (cap == null || !isFinite(cap)) return { state: s, on: wasOn, changed: false };
    var next = { moving: s.moving, until: s.until };
    if (cap >= B.MOVING_CAP) {
      next.moving = true;
      if (next.until) next.until = now + B.MS;
    } else if (cap < B.STILL_CAP && s.moving) {
      next.moving = false;
      next.until = now + B.MS;
    }
    if (next.until && now >= next.until) next.until = 0;
    var on = next.until > 0;
    return { state: next, on: on, changed: on !== wasOn };
  }

  /** 控制端提示文字（被控端发来 {t:'cap-slow', fps}） */
  function slowCaptureText(fps) {
    var n = Math.max(1, Math.round(Number(fps) || 1));
    return '对方电脑抓屏很慢（每秒约 ' + n + ' 帧），画面会很卡：对方可能没有接显示器，或显示器已关闭 / 休眠。' +
      '给对方接上显示器并保持开着（或用 HDMI 显卡欺骗器、虚拟显示器）后会恢复流畅';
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
  function classifyPath(local, remote, relayAddrs) {
    if (!local && !remote) return null;
    var lt = (local && local.candidateType) || null;
    var rt = (remote && remote.candidateType) || null;
    // 对方的 prflx 地址正好是 TURN 服务器的地址：对方是经中转发过来的（它的 relay 候选还没到），也算中转（对方）
    var ra = remote && (remote.address || remote.ip);
    var remoteViaTurn = rt === 'prflx' && !!relayAddrs && !!ra && relayAddrs[String(ra).toLowerCase()] === 1;
    var via = lt === 'relay' ? 'local' : (rt === 'relay' || remoteViaTurn) ? 'remote' : null;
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
   * 选中候选对的一端是不是「局域网内的地址」：host 候选（代理 TUN 网卡 198.18 除外），
   * 或地址本身是私网 / 链路本地的 prflx（同一局域网里很常见：对方的连通性检查先于它的候选到达，
   * 对方地址就记成 prflx，实际是 192.168.x 直连，不能当成绕公网）。IPv6 没有 NAT，prflx 的公网 IPv6 也是对方本机地址。
   */
  function lanEnd(c) {
    if (!c || c.kind === 'proxy') return false;
    if (c.type === 'host') return true;
    if (c.type === 'prflx' && c.kind === 'ipv6') return true;
    return c.kind === 'lan' || c.kind === 'ipv6-lan' || c.kind === 'linklocal';
  }

  /** 候选对两端的传输协议对得上（有一端是 relay 时不判：到 TURN 的协议和到对端的不同；不知道的不判） */
  function pairConsistent(pair, localById, remoteById) {
    var lc = localById[pair.localCandidateId];
    var rc = remoteById[pair.remoteCandidateId];
    if (!lc || !rc) return false;
    if (lc.candidateType === 'relay' || rc.candidateType === 'relay') return true;
    var lp = String(lc.protocol || '').toLowerCase();
    var rp = String(rc.protocol || '').toLowerCase();
    return !lp || !rp || lp === rp;
  }

  /** 候选对最近有没有在收发：用于在多个「已提名」的候选对里挑真正在用的那个 */
  function pairActivity(p) {
    var t = Math.max(Number(p.lastPacketReceivedTimestamp) || 0, Number(p.lastPacketSentTimestamp) || 0);
    var b = (Number(p.bytesReceived) || 0) + (Number(p.bytesSent) || 0);
    return [t, b];
  }

  /**
   * 找当前真正在用的候选对：
   * 1. 有 selectedCandidatePairId 的 transport（可能有多个 transport，不能只看第一个），且该候选对两端都查得到、协议对得上；
   * 2. 否则（WebKit / 部分 Chromium 不给 selectedCandidatePairId）在 selected → 已提名且成功 → 成功 的候选对里，
   *    挑最近收发过数据的（以前取「第一个已提名且成功的」，有多个时会挑到早已不用的中转候选对，误显示「中转（对方）」）。
   */
  function pickSelectedPair(pairsById, transports, localById, remoteById) {
    for (var i = 0; i < transports.length; i++) {
      var id = transports[i].selectedCandidatePairId;
      var p = id ? pairsById[id] : null;
      if (p && pairConsistent(p, localById, remoteById)) return p;
    }
    var all = Object.keys(pairsById).map(function (k) { return pairsById[k]; })
      .filter(function (p) { return pairConsistent(p, localById, remoteById); });
    var tiers = [
      function (p) { return p.selected === true; },
      function (p) { return p.nominated && p.state === 'succeeded'; },
      function (p) { return p.state === 'succeeded'; }
    ];
    for (var t = 0; t < tiers.length; t++) {
      var best = null;
      var bestAct = null;
      all.forEach(function (p) {
        if (!tiers[t](p)) return;
        var a = pairActivity(p);
        if (!best || a[0] > bestAct[0] || (a[0] === bestAct[0] && a[1] > bestAct[1])) { best = p; bestAct = a; }
      });
      if (best) return best;
    }
    return null;
  }

  /** TURN 服务器的地址：任一端 relay 候选的 IP（对方经中转发来的连通性检查先到时，对方地址会记成这个 IP 的 prflx） */
  function relayServerAddrs(localById, remoteById) {
    var m = {};
    [localById, remoteById].forEach(function (byId) {
      Object.keys(byId).forEach(function (k) {
        var c = byId[k];
        var a = c && (c.address || c.ip);
        if (c && c.candidateType === 'relay' && a) m[String(a).toLowerCase()] = 1;
      });
    });
    return m;
  }

  /**
   * 从 getStats 报告里整理 ICE 状态：选中的候选对、双方候选的类型统计、候选对状态统计，
   * 以及「双方明明在同一局域网却走了中转」的判断。
   * 返回 {pair, path, selected:{local, remote, rtt, state}|null, local:[], remote:[], pairs:{state:n}, lan:{...}, lanHint}
   */
  function summarizeIce(report) {
    var pairsById = {};
    var transports = [];
    var localById = {};
    var remoteById = {};
    var locals = [];
    var remotes = [];
    report.forEach(function (s) {
      if (s.type === 'candidate-pair') pairsById[s.id] = s;
      else if (s.type === 'transport') transports.push(s);
      else if (s.type === 'local-candidate') { localById[s.id] = s; locals.push(candInfo(s)); }
      else if (s.type === 'remote-candidate') { remoteById[s.id] = s; remotes.push(candInfo(s)); }
    });
    var pair = pickSelectedPair(pairsById, transports, localById, remoteById);
    var pairs = {};
    Object.keys(pairsById).forEach(function (k) {
      var st = pairsById[k].state || '?';
      pairs[st] = (pairs[st] || 0) + 1;
    });
    var out = { pair: pair, path: null, selected: null, local: locals, remote: remotes, pairs: pairs, lan: null, lanHint: null };
    if (pair) {
      var lc = localById[pair.localCandidateId];
      var rc = remoteById[pair.remoteCandidateId];
      out.path = classifyPath(lc, rc, relayServerAddrs(localById, remoteById));
      out.selected = {
        local: candInfo(lc),
        remote: candInfo(rc),
        rtt: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
        state: pair.state || null
      };
    }
    out.lan = lanInfo(locals, remotes);
    if (out.path && (out.lan.sameSubnet || out.lan.sameNat)) {
      if (out.path.relay) {
        out.lanHint = '局域网直连失败';
      } else if ((out.lan.sameSubnet || out.lan.proxy) &&
        !(lanEnd(out.selected.local) && lanEnd(out.selected.remote))) {
        // 双方在同一局域网，却选了 srflx / prflx（经路由器公网地址回环）或本机代理 TUN 网卡的地址：
        // 典型是开着 Clash 等代理的 TUN 模式，局域网流量被接管，RTT 从几 ms 变成近百 ms。
        // 只凭「公网出口相同」不提示（运营商级 NAT 下不相干的两家也可能出口相同），要么同网段、要么本机有 TUN 网卡
        out.lanHint = '绕公网，未走局域网';
        out.path.loop = true;
      }
      if (out.lanHint) out.path.lanHint = out.lanHint;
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
    if (path.loop) {
      return '双方在同一局域网，但连接绕到了公网（延迟更高、容易丢包，鼠标会发黏）。' +
        (path.proxy ? '本机开着代理软件的 TUN/增强模式（如 Clash），局域网流量被它接管。' : '常见原因是代理软件（如 Clash 的 TUN/增强模式）接管了局域网流量。') +
        '可以：\n1. 在代理软件里把局域网网段（如 192.168.0.0/16、10.0.0.0/8）和 PP远程 设为直连（DIRECT），或在 TUN 设置里排除局域网\n' +
        '2. 暂时关闭 TUN/增强模式后重新连接';
    }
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
    MIN_PACKETS: 20,         // 采样周期内发出的包太少时不判断
    // 随机丢包（跨境 / 无线链路：丢包率和发送速率无关）：降了码率丢包却没少、RTT 也没涨，说明不是我们发多了，
    // 退回降之前的码率，之后只在 RTT 涨（排队）或丢包超过 RANDOM_MAX 时才降。
    // win188↔gwin 实测：原始 UDP 0.5–8 Mbps 各档都丢约 12%，旧规则把码率压到 500 Kbps，快速滚动 4fps。
    RANDOM_MAX: 0.25,        // 丢包超过它一律当拥塞
    RANDOM_KEEP: 0.7,        // 降码率后丢包仍 ≥ 降之前的这么多倍：丢包与速率无关
    RANDOM_KEEP_HIGH: 0.5,   // 或仍 > LOSS_HIGH 且 ≥ 降之前的一半（随机丢包每 2 秒的采样在 3%–17% 间跳；拥塞时降 30% 丢包一般大幅减少）
    QUEUE_MS: 30,            // RTT 比最小值高出 max(它, 最小值 × QUEUE_RATIO)：在排队（拥塞）
    QUEUE_RATIO: 0.3,
    // RTT 基准取「上一个 60s 窗口里的最小值」（且随时被更小的值刷新）：线路改道后 RTT 长期抬高（S4 长稳实测 43→89ms 持续 5 分钟），
    // 若一直拿整场最小值比，会一直当成在排队、每次丢包都降，降到下限后再也回不来
    RTT_WINDOW: 60000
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
   * 工具栏显示的 ctrl 往返时延：取最近 3 次 ping/pong 的中位数。ctrl 通道是可靠有序的 SCTP，
   * 随机丢包时偶尔一次 ping 要等重传（约 0.5s），只看最新一次会让数字在 50ms 和 500ms 之间乱跳；
   * 连续两次都高（真的变慢了）中位数才会跟着涨。hist 原地更新。
   */
  function rttDisplay(hist, ms) {
    if (typeof ms === 'number' && isFinite(ms)) {
      hist.push(Math.max(0, Math.round(ms)));
      while (hist.length > 3) hist.shift();
    }
    if (!hist.length) return null;
    var s = hist.slice().sort(function (a, b) { return a - b; });
    return s[(s.length - 1) >> 1];
  }

  /** RTT 是否明显高于基准（在排队 = 拥塞） */
  function abrQueued(rttBase, rtt) {
    if (rtt == null || !isFinite(rtt) || rttBase == null) return false;
    return rtt > rttBase + Math.max(ABR.QUEUE_MS, rttBase * ABR.QUEUE_RATIO);
  }

  /**
   * 纯函数：根据一次采样更新自适应码率。
   * state: {ceiling, bitrate, goodSince, [rttBase, probe, random]}；sample: {loss: 0..1|null, rtt?: ms}；now: ms
   * 规则：丢包 > 5% 立即降 30%（不低于下限）；丢包 < 1% 持续 10s 后每次采样回升档位上限的 10%，直到上限；
   *       介于两者之间保持不变并重新计时。loss 为 null（样本不足）时不改变。
   * 随机丢包（有 RTT 时才判断）：降码率后的下一次采样丢包没少（≥ 降之前 × 0.7，或仍 > 5% 且 ≥ 降之前一半）、RTT 没涨、丢包 ≤ RANDOM_MAX，
   *       就退回降之前的码率、进入 random 状态：之后丢包高也不降（除非 RTT 涨或丢包 > RANDOM_MAX，这时退出 random），
   *       没在排队就按「好网络」计时回升。已在下限时直接按随机丢包处理。
   *       RTT 基准 = min(上一个 RTT_WINDOW 窗口的最小值, 之后见到的更小值)，线路改道 RTT 长期变化时跟着走。
   * 返回 {state: 新状态, changed: 码率是否变化, action: 'down'|'up'|'hold'|'random'}
   */
  function abrStep(state, sample, now) {
    var next = { ceiling: state.ceiling, bitrate: state.bitrate, goodSince: state.goodSince };
    if (state.rttBase != null) next.rttBase = state.rttBase;
    if (state.rttWin) next.rttWin = { min: state.rttWin.min, since: state.rttWin.since };
    if (state.probe) next.probe = state.probe;
    if (state.random) next.random = true;
    var loss = sample ? sample.loss : null;
    if (loss == null || !isFinite(loss)) return { state: next, changed: false, action: 'hold' };
    var rtt = sample && sample.rtt != null && isFinite(sample.rtt) && sample.rtt >= 0 ? sample.rtt : null;
    if (rtt != null) {
      next.rttBase = next.rttBase == null ? rtt : Math.min(next.rttBase, rtt);
      if (!next.rttWin) next.rttWin = { min: rtt, since: now };
      else {
        next.rttWin.min = Math.min(next.rttWin.min, rtt);
        if (now - next.rttWin.since >= ABR.RTT_WINDOW) {
          next.rttBase = next.rttWin.min;
          next.rttWin = { min: rtt, since: now };
        }
      }
    }
    var queued = abrQueued(next.rttBase, rtt);
    if (queued || loss > ABR.RANDOM_MAX) delete next.random;
    // 上一步刚降过码率：看丢包有没有跟着少
    if (next.probe) {
      var pr = next.probe;
      delete next.probe;
      if (rtt != null && !queued && loss <= ABR.RANDOM_MAX && (loss >= pr.loss * ABR.RANDOM_KEEP || (loss > ABR.LOSS_HIGH && loss >= pr.loss * ABR.RANDOM_KEEP_HIGH)) && loss > ABR.LOSS_LOW) {
        next.random = true;
        next.goodSince = now;
        next.bitrate = Math.max(next.bitrate, pr.from);
        return { state: next, changed: next.bitrate !== state.bitrate, action: 'random' };
      }
    }
    if (loss > ABR.LOSS_HIGH) {
      if (next.random) {
        // 随机丢包：不降；没在排队就当好网络，继续回升计时
        return recover(next, now, state);
      }
      var from = next.bitrate;
      next.bitrate = Math.max(abrFloor(next.ceiling), Math.round(next.bitrate * ABR.DOWN_FACTOR));
      next.goodSince = null;
      if (rtt != null && !queued && loss <= ABR.RANDOM_MAX) {
        if (next.bitrate === from) {
          // 已在下限、降不了了，丢包仍在而 RTT 没涨：降码率不能减少这种丢包，按随机丢包处理（否则会一直卡在下限）
          next.random = true;
          next.goodSince = now;
          return { state: next, changed: false, action: 'random' };
        }
        next.probe = { from: from, loss: loss, at: now };
      }
      return { state: next, changed: next.bitrate !== state.bitrate, action: next.bitrate !== state.bitrate ? 'down' : 'hold' };
    }
    if (loss < ABR.LOSS_LOW || (next.random && !queued)) return recover(next, now, state);
    next.goodSince = null;
    return { state: next, changed: false, action: 'hold' };
  }

  function recover(next, now, state) {
    if (next.goodSince == null) next.goodSince = now;
    if (next.bitrate < next.ceiling && now - next.goodSince >= ABR.RECOVER_AFTER) {
      next.bitrate = Math.min(next.ceiling, Math.round(next.bitrate + next.ceiling * ABR.UP_STEP));
      return { state: next, changed: next.bitrate !== state.bitrate, action: 'up' };
    }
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
    var codecs = {};
    var srcId = null;
    var codecId = null;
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
        o.qpSum = s.qpSum || 0;
        o.encTime = s.totalEncodeTime || 0;
        o.pkts = s.packetsSent || 0;
        o.sendDelay = s.totalPacketSendDelay || 0;
        codecId = s.codecId || null;
      } else if (direction === 'outbound' && s.type === 'media-source' && video) {
        sources[s.id] = s;
      } else if (direction === 'inbound' && s.type === 'inbound-rtp' && video) {
        o.has = true;
        o.ts = s.timestamp;
        o.frames = s.framesDecoded || 0;
        o.recvFrames = s.framesReceived || 0;
        o.dropped = s.framesDropped || 0;
        o.pli = s.pliCount || 0;
        o.nack = s.nackCount || 0;
        o.fir = s.firCount || 0;
        o.keyFrames = s.keyFramesDecoded || 0;
        o.bytes = s.bytesReceived || 0;
        o.width = s.frameWidth || 0;
        o.height = s.frameHeight || 0;
        o.freezes = s.freezeCount || 0;
        o.freezeDur = s.totalFreezesDuration || 0;
        o.lost = s.packetsLost || 0;
        o.jitter = typeof s.jitter === 'number' ? Math.round(s.jitter * 1000) : null;
        o.impl = s.decoderImplementation || '';
        o.qpSum = s.qpSum || 0;
        o.decTime = s.totalDecodeTime || 0;
        codecId = s.codecId || null;
      } else if (s.type === 'codec') {
        codecs[s.id] = s;
      } else if (s.type === 'transport') {
        // 有多个 transport 时取有选中候选对的那个
        if (!transport || (!transport.selectedCandidatePairId && s.selectedCandidatePairId)) transport = s;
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
    if (pair && typeof pair.currentRoundTripTime === 'number') o.rtt = Math.round(pair.currentRoundTripTime * 1000);
    o.codec = codecId && codecs[codecId] && codecs[codecId].mimeType ? String(codecs[codecId].mimeType) : '';
    return o;
  }

  /**
   * 两次 pickVideoStats 之间的速率：{dt, cap, enc, qp, encMs, kbPerFrame, codec, capChanged}。
   * 被控端用（每秒决定要不要降分辨率 / 换编码器），也用于日志。cap 在期间重新抓过屏时为 null。
   */
  function videoRates(prev, cur) {
    var out = { dt: 0, cap: null, enc: 0, qp: null, encMs: null, kbPerFrame: null, codec: (cur && cur.codec) || '', capChanged: false };
    if (!cur || !cur.has || !prev || !prev.has || !(cur.ts > prev.ts)) return out;
    var dt = (cur.ts - prev.ts) / 1000;
    out.dt = dt;
    var frames = (cur.frames || 0) - (prev.frames || 0);
    out.enc = frames > 0 ? frames / dt : 0;
    if (cur.capFrames != null && prev.capFrames != null) {
      if (prev.capId !== cur.capId) out.capChanged = true;
      else out.cap = Math.max(0, (cur.capFrames - prev.capFrames) / dt);
    }
    if (frames > 0) {
      var dq = (cur.qpSum || 0) - (prev.qpSum || 0);
      if (dq > 0) out.qp = dq / frames;
      var de = (cur.encTime || 0) - (prev.encTime || 0);
      if (de > 0) out.encMs = de / frames * 1000;
      var db = (cur.bytes || 0) - (prev.bytes || 0);
      if (db > 0) out.kbPerFrame = db / frames / 1000;
    }
    return out;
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
      // 排查「卡」：QP 到顶 + 每帧很大 = 码率不够、编码器在丢帧；每帧编码耗时大 = CPU 跟不上
      var r = videoRates(p, cur);
      if (r.qp != null) parts.push('QP ' + Math.round(r.qp));
      if (r.kbPerFrame != null) parts.push('每帧 ' + r.kbPerFrame.toFixed(1) + 'KB');
      if (r.encMs != null) parts.push('编码耗时 ' + r.encMs.toFixed(1) + 'ms');
      // 发送排队（pacer）：每个包在本机等了多久才发出去；大帧 / 关键帧超过可用带宽时会涨，是「延迟变大」的来源之一
      var dp = (cur.pkts || 0) - (p.pkts || 0);
      var dd = (cur.sendDelay || 0) - (p.sendDelay || 0);
      if (dp > 0 && dd >= 0) parts.push('排队 ' + Math.round(dd / dp * 1000) + 'ms');
      if (cur.rtt != null) parts.push('RTT ' + cur.rtt + 'ms');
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
      // 本端解码不了时会不停向对方要关键帧（PLI/FIR），对方画面卡住时先看这里
      var ikf = (cur.keyFrames || 0) - (p.keyFrames || 0);
      var ipli = (cur.pli || 0) - (p.pli || 0) + (cur.fir || 0) - (p.fir || 0);
      var inack = (cur.nack || 0) - (p.nack || 0);
      if (ikf > 0 || ipli > 0 || inack > 0) parts.push('关键帧 +' + ikf + ' PLI +' + ipli + ' NACK +' + inack);
    }
    if (extra && typeof extra.cursor === 'number' && dt) parts.push('光标 ' + (extra.cursor / dt).toFixed(1) + '次/s');
    if (cur.codec) parts.push(codecName(cur.codec));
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
  /** 控制端是不是手机（手机 App 的 ED.platform 为 android / ios） */
  function isMobilePlatform(p) {
    return p === 'android' || p === 'ios';
  }
  // vdiag（控制端视频统计行，发给被控端记日志）的最大长度
  var VDIAG_MAX = 400;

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
    if (path.loop) {
      return '双方在同一局域网，但连接绕到了公网（延迟更高）。可能是代理软件（如 Clash）的 TUN 模式接管了局域网：在代理里把局域网设为直连，或关闭 TUN 后重新连接';
    }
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
    videoRates: videoRates,
    VIDEO_CODEC_PREFERENCE: VIDEO_CODEC_PREFERENCE,
    VIDEO_CODEC_FALLBACK: VIDEO_CODEC_FALLBACK,
    CONTENT_HINT: CONTENT_HINT,
    DEGRADATION_PREFERENCES: DEGRADATION_PREFERENCES,
    HANDOFF_PREFERENCES: HANDOFF_PREFERENCES,
    orderCodecs: orderCodecs,
    tierCodec: tierCodec,
    codecOrderFor: codecOrderFor,
    codecName: codecName,
    qpHigh: qpHigh,
    AUTO_RES: AUTO_RES,
    createAutoResState: createAutoResState,
    autoResFactor: autoResFactor,
    autoResStep: autoResStep,
    limitReason: limitReason,
    cpuLimited: cpuLimited,
    CODEC_FALLBACK: CODEC_FALLBACK,
    codecFallbackStep: codecFallbackStep,
    codecRetryStep: codecRetryStep,
    autoResFallbackLevel: autoResFallbackLevel,
    autoResAt: autoResAt,
    codecRetryWait: codecRetryWait,
    CODEC_WARM: CODEC_WARM,
    SLOW_CAPTURE: SLOW_CAPTURE,
    createSlowCapture: createSlowCapture,
    slowCaptureStep: slowCaptureStep,
    REFRESH_BOOST: REFRESH_BOOST,
    createRefreshBoost: createRefreshBoost,
    refreshBoostStep: refreshBoostStep,
    slowCaptureText: slowCaptureText,
    slowCaptureMoves: slowCaptureMoves,
    lanEnd: lanEnd,
    createCodecWarm: createCodecWarm,
    codecWarmStep: codecWarmStep,
    isQuiet: isQuiet,
    BWE_DROP: BWE_DROP,
    bweDropped: bweDropped,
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
    SEND_BWE: SEND_BWE,
    FIRST_FRAME_BPS: FIRST_FRAME_BPS,
    START_CODEC_ORDER: START_CODEC_ORDER,
    withSendBitrate: withSendBitrate,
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
    rttDisplay: rttDisplay,
    formatBitrate: formatBitrate,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    platformLabel: platformLabel,
    detectPlatform: detectPlatform,
    isMobilePlatform: isMobilePlatform,
    VDIAG_MAX: VDIAG_MAX,
    escapeHtml: escapeHtml,
    byteLength: byteLength
  });
  if (typeof window !== 'undefined') window.EDRtc = api;
  // 供 Node 单元测试 require（渲染进程沙箱里没有 module，不影响）
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})();
