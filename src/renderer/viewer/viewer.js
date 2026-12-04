/*
 * PP远程 PPDesk — 控制端会话窗口
 * 连接中 → 验证码 → 等待画面 → 远程画面（工具栏/输入转发/剪贴板/文件）→ 断开
 */
(function () {
  'use strict';

  var ED = window.ppdesk;
  var R = window.EDRtc;
  var $ = function (id) { return document.getElementById(id); };

  var CONNECT_TIMEOUT = 30000;   // 迟迟收不到 challenge
  var VERIFY_TIMEOUT = 45000;    // 提交验证码后迟迟没有结果（含对方确认 30s）
  var OFFER_TIMEOUT = 30000;     // 验证通过后迟迟收不到 offer
  var ICE_TIMEOUT = 15000;       // 15s 未建立点对点连接 → 提示 TURN
  var DISCONNECT_GRACE = 10000;
  var PING_INTERVAL = 2000;
  // 远端光标：本地鼠标刚动过（这么多毫秒内）时，对方光标的移动是我们自己造成的，不另画
  var CURSOR_OWN_MS = 500;
  // 对方光标与本地最后发出的位置相差超过这个比例（0..1 坐标）才算对方自己动了
  var CURSOR_TOLERANCE = 0.003;
  // 对方画面里本来就带指针时，只在对方指针自己动的时候（及之后这么久）另画一个，静止时画面里那个就够了；
  // 否则刚连上（本地鼠标还没动）或对方程序把指针挪走后，会在画面里的 I 形等指针上再叠一个箭头，看起来两个指针
  var REMOTE_CUR_LINGER_MS = 1500;
  // 鼠标移动走「input」通道（不排序、不重传，丢了就丢了，下一次移动会补上；不会像 ctrl 通道那样丢一个包就堵住后面所有消息）。
  // 停下这么久后再经 ctrl 可靠地补发一次最后的位置，免得最后一个移动恰好丢了、对方指针停在半路
  var MOVE_SETTLE_MS = 120;
  // ctrl 通道打开后这么久还没收到 res-list：对方是不支持分辨率功能的旧版本
  var RES_OLD_MS = 4000;
  var RES_BUSY_MS = 20000;       // 修改分辨率迟迟没有结果时解除「修改中」
  var CLARITY_KEY = 'ppdesk.viewer.clarity.';  // + 对方 ID：记住每台设备选的传输清晰度
  var CURSOR_MODE_KEY = 'ppdesk.viewer.cursorMode'; // 指针显示方式（rtc-common CURSOR_MODES），所有设备共用

  var ICONS = {
    mac: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/></svg>',
    win: '<svg viewBox="0 0 24 24"><path d="M3 5.5l7.5-1v7H3zM12.5 4.2L21 3v8.5h-8.5zM3 13h7.5v6.8L3 18.8zM12.5 13H21v8l-8.5-1.2z"/></svg>',
    other: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    error: '<svg viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.01"/><circle cx="12" cy="12" r="9"/></svg>',
    info: '<svg viewBox="0 0 24 24"><path d="M12 11v5M12 7.5v.01"/><circle cx="12" cy="12" r="9"/></svg>'
  };

  var query = R.getQuery();
  var myPlatform = (ED && ED.platform) || R.detectPlatform();

  var st = {
    phase: 'connecting',     // connecting | auth | waiting | streaming | ended
    session: null,
    sessionPromise: null,
    peerId: query.peerId || '',
    hostName: '',
    capSlowShown: false,     // 已提示「对方抓屏极慢」（被控端 cap-slow）
    hostPlatform: '',
    hasChallenge: false,
    verifying: false,
    autoAuth: false,         // 主进程正在用保存的密码自动认证（不弹验证框）
    pc: null,
    iceQueue: null,
    earlyIce: [],
    ctrl: null,
    file: null,
    input: null,             // 被控端新版本才有：鼠标移动专用的不可靠通道（旧版被控端没有，全走 ctrl）
    mmSeq: 0,                // 鼠标移动序号（被控端据此丢掉迟到的旧移动）
    unsettledMove: null,     // 最后一次经 input 通道发出、还没经 ctrl 补发的移动
    connected: false,
    gate: null,              // 对端可信闸门：DTLS 远端证书核对通过前不显示画面、不处理对方消息、不发剪贴板（见 onOffer）
    endedByPeer: false,
    quality: 'balanced',
    scale: 'fit',
    clipSync: true,
    lastClip: null,
    displays: [],
    currentDisplay: null,
    fullscreen: false,
    rttApp: null,
    rttHist: [],
    sampler: null,
    timers: {},
    pressedKeys: new Set(),
    pressedButtons: new Set(),
    pendingMove: null,
    wheelX: 0,
    wheelY: 0,
    rafId: 0,
    pan: { vx: 0, vy: 0 },
    remoteCur: null,         // 对方光标 {x,y}（0..1），不在当前显示器时为 null
    lastSentMove: null,      // 本地最后发出的鼠标位置 {x,y}
    lastMoveAt: 0,
    remoteCurKnown: false,   // 本次会话是否已收到过对方光标消息（第一条只是告知当前位置，不算移动）
    remoteCurMovedAt: 0,     // 对方光标位置上一次变化的时刻（含从别的显示器移进当前显示器）
    curCount: 0,             // 收到的光标更新数（视频日志用）
    cursorMode: R.CURSOR_MODE_DEFAULT, // remote：只看画面里对方的指针（隐藏本机指针）| local：显示本机指针（形状跟随对方）
    curInFrame: true,        // 对方画面里是否带指针（被控端 cur-caps 告知；旧版被控端不发，真实抓屏都带）
    remoteShape: null,       // 对方当前指针形状（'arrow' / 'text' / 'hand' / …，被控端支持时才有）
    pointerOnPicture: true,  // 本机鼠标是否在画面内容上（object-fit 留出的黑边、原始大小时窗口外的部分不算）
    vlog: null,
    // 对方屏幕分辨率：status unknown（还没收到）| loading | ok | unsupported | old（对方旧版本）
    res: { status: 'unknown', data: null, busy: false },
    clarity: 'auto'          // 传输清晰度（rtc-common CLARITY）
  };

  // ================================================================ 工具

  function setTimer(name, fn, ms) {
    clearTimer(name);
    st.timers[name] = setTimeout(function () { st.timers[name] = null; fn(); }, ms);
  }
  function clearTimer(name) {
    if (st.timers[name]) { clearTimeout(st.timers[name]); clearInterval(st.timers[name]); st.timers[name] = null; }
  }
  function clearAllTimers() { Object.keys(st.timers).forEach(clearTimer); }

  function toast(msg, ms) {
    var box = $('toasts');
    var el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    box.appendChild(el);
    while (box.children.length > 4) box.removeChild(box.firstChild);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, ms || 3000);
  }

  function banner(msg) {
    var b = $('banner');
    if (msg) { b.textContent = msg; b.classList.add('show'); }
    else { b.textContent = ''; b.classList.remove('show'); }
  }

  function setPhase(phase) {
    var wasStreaming = st.phase === 'streaming';
    st.phase = phase;
    if (wasStreaming !== (phase === 'streaming')) {
      try { if (ED && ED.setCaptureKeys) ED.setCaptureKeys(phase === 'streaming'); } catch (e) { /* ignore */ }
    }
    document.body.className = document.body.className.replace(/\bstate-\w+\b/g, '').trim() + ' state-' + phase;
    if (phase !== 'streaming') { closeMenus(); document.body.classList.remove('dragging'); }
  }

  function peerLabel() {
    var id = R.formatId(st.peerId);
    return st.hostName ? st.hostName + '（' + id + '）' : id;
  }

  function updateTitle(prefix) {
    var t = (prefix ? prefix + ' - ' : '') + peerLabel() + ' - PP远程';
    try { ED.setTitle(t); } catch (e) { /* ignore */ }
    document.title = t;
  }

  function sendCtrl(obj) {
    if (!st.gate || !st.gate.passed) return false; // DTLS 远端证书核对通过前什么都不发给对方
    return R.sendJson(st.ctrl, obj);
  }

  /** 输入消息统一带 fromPlatform，主进程据此做 Meta/Control 跨平台映射 */
  function sendInput(obj) {
    obj.fromPlatform = myPlatform;
    return sendCtrl(obj);
  }

  // ================================================================ 结束原因

  function reasonInfo(reason, extra) {
    var r = String(reason || '');
    var map = {
      offline: ['对方设备不在线', '请确认对方已打开PP远程，并且设备 ID 输入正确。'],
      self: ['不能远程控制本机', '请输入远控伙伴的设备 ID。', 'noretry'],
      'rate-limited': ['连接请求过于频繁', '请稍等一分钟后再试。'],
      invalid: ['设备 ID 无效', '请检查伙伴的 9 位设备 ID。', 'noretry'],
      disabled: ['对方未开启远程协助', '请让对方在「开始协助」页打开「允许他人远程协助」开关。'],
      rejected: ['对方拒绝了本次远程控制请求', '对方未在 30 秒内同意，或点击了拒绝。'],
      locked: ['验证失败次数过多', '为保障安全，请 10 分钟后再试。'],
      'too-many': ['验证码错误次数过多', '本次连接已结束，请向对方确认验证码后重新连接。'],
      'ice-failed': ['无法建立点对点连接', '无法建立点对点连接，可能需要配置 TURN 服务器。\n双方网络可能都处于严格的 NAT / 防火墙之后。'],
      'ice-timeout': ['无法建立点对点连接', '无法建立点对点连接，可能需要配置 TURN 服务器。'],
      'network-lost': ['网络连接已中断', '与对方的连接已断开，请检查网络后重新连接。'],
      'peer-offline': ['对方已离线', '对方设备与服务器的连接已断开。'],
      'peer-closed': ['对方已结束远程控制', ''],
      'host-closed': ['对方已结束远程控制', ''],
      'capture-failed': ['对方无法共享屏幕', 'Mac 需要授予「屏幕录制」权限；Windows 通过远程桌面登录时，断开或最小化远程桌面窗口后也无法抓屏。'],
      'capture-ended': ['对方屏幕共享已停止', ''],
      'host-error': ['对方会话启动失败', '请稍后重新连接。'],
      timeout: ['连接超时', '服务器长时间没有响应，请检查网络后重试。'],
      'verify-timeout': ['验证超时', '对方长时间没有响应。'],
      'no-offer': ['对方没有响应', '验证已通过，但对方没有发送画面。'],
      'session-missing': ['会话已结束', '请回到主界面重新发起连接。', 'noretry'],
      kicked: ['本机已在其他地方登录', ''],
      'server-offline': ['未连接到服务器', '本机与信令服务器的连接已断开，请检查网络或服务器地址。'],
      insecure: ['连接存在安全风险，已中止', '对方的身份或加密指纹校验失败，可能有人在中间拦截或篡改连接。\n请确认网络和信令服务器可信后再试。'],
      'host-disabled': ['对方已关闭远程协助', '对方关闭了「允许他人远程协助」，本次远程控制已结束。'],
      'too-many-sessions': ['同时控制的设备过多', '请先断开一些正在进行的远程控制后再试。'],
      'server-full': ['免费服务器使用人数已满', '官方免费服务器同时使用的人数已达上限，请稍后再试。\n也可以自己搭建服务器（免费开源，一条命令部署），搭好后在主界面「设置 → 信令服务器地址」里填入自己的地址。'],
      busy: ['对方正忙', '对方同时被远程控制的会话已达上限，请稍后再试。'],
      'host-disconnected': ['对方已结束远程控制', '对方在悬浮条上点击了「断开」。'],
      'host-crashed': ['对方会话异常退出', '请重新连接。'],
      closed: ['对方已结束远程控制', '']
    };
    if (r === 'capture-failed' && st.hostPlatform === 'win') {
      map[r] = ['对方电脑没有可显示的桌面', '对方电脑是通过远程桌面（RDP）登录的，远程桌面断开后 Windows 会停止输出画面。\n请对方重新打开远程桌面；以后断开时，改用 PP远程 托盘菜单里的「断开远程桌面（保持可被远控）」。'];
    } else if (r === 'capture-failed' && st.hostPlatform === 'mac') {
      map[r] = ['对方无法共享屏幕', '对方 Mac 尚未给 PP远程 授予「屏幕录制」权限。'];
    }
    var hit = map[r];
    if (!hit) {
      if (/user|disconnect|closed|hangup|bye/i.test(r)) hit = ['对方已结束远程控制', ''];
      else hit = ['连接已断开', r ? '原因：' + r : ''];
    }
    return { title: hit[0], detail: extra || hit[1], retry: hit[2] !== 'noretry' };
  }

  /**
   * 进入「已结束」状态。opts.fromPeer=true 表示是对方/服务器结束的（不需要再通知对方）。
   */
  function end(reason, opts) {
    opts = opts || {};
    if (st.phase === 'ended') return;
    var wasStreaming = st.phase === 'streaming';
    if (!opts.fromPeer) {
      // 本地判定的结束（ICE 失败、超时等）：告知对方，并让主进程结束会话（发 bye，释放双方名额）
      try { ED.sendSignal({ kind: 'hangup', reason: String(reason || 'viewer-closed') }); } catch (e) { /* ignore */ }
      try { if (ED.ended) ED.ended(String(reason || 'viewer-closed')); } catch (e) { /* ignore */ }
    }
    teardown();
    setPhase('ended');
    banner('');
    var info = reasonInfo(reason, opts.detail);
    $('ended-title').textContent = info.title;
    $('ended-reason').textContent = info.detail;
    var normalEnd = /^(peer-closed|host-closed|host-disconnected|closed)$/.test(String(reason));
    $('ended-icon').innerHTML = normalEnd ? ICONS.info : ICONS.error;
    $('ended-icon').classList.toggle('info', normalEnd);
    $('btn-reconnect').style.display = info.retry ? '' : 'none';
    $('btn-selfhost').style.display = reason === 'server-full' && ED.openSelfHostGuide ? '' : 'none';
    updateTitle(wasStreaming ? '已断开' : info.title);
    if (st.fullscreen) setFullScreen(false);
  }

  function teardown() {
    clearAllTimers();
    st.unsettledMove = null;
    releaseAll();
    if (st.sampler) { st.sampler.stop(); st.sampler = null; }
    renderPath(null);
    onAbr({ auto: false });
    onAutoRes({ level: 0 });
    st.remoteCur = null;
    st.remoteCurKnown = false;
    st.remoteCurMovedAt = 0;
    renderRemoteCursor();
    cancelAnimationFrame(st.rafId);
    st.rafId = 0;
    failPendingTransfers('连接已断开');
    var pc = st.pc;
    st.pc = null;
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try { pc.close(); } catch (e) { /* ignore */ }
    }
    st.ctrl = null;
    st.file = null;
    var v = $('video');
    if (v.srcObject) {
      v.srcObject.getTracks().forEach(function (t) { t.stop(); });
      v.srcObject = null;
    }
  }

  // ================================================================ 验证码

  var codeInput = $('code-input');
  var codeSubmit = $('code-submit');

  // 只去空白、不转大小写：临时码不区分大小写（主进程处理），固定密码区分大小写
  function normalizeCode(v) {
    return String(v || '').replace(/\s+/g, '');
  }

  /** 从粘贴的整段分享文字里提取验证码，如「…验证码：LR7BWUPQ」 */
  function extractCode(text) {
    var m = /验证码\s*[:：]\s*(\S{6,32})/.exec(String(text || ''));
    if (m) return m[1].replace(/[，,。.；;]+$/, '');
    return null;
  }

  function setAuthMsg(msg, neutral) {
    var el = $('auth-error');
    el.textContent = msg || '';
    el.style.color = neutral ? '#86868b' : '';
    codeInput.classList.toggle('invalid', !!msg && !neutral);
  }

  function refreshSubmit() {
    var code = normalizeCode(codeInput.value);
    codeSubmit.disabled = st.verifying || !st.hasChallenge || code.length < 6;
    codeSubmit.textContent = st.verifying ? '验证中…' : '连接';
    codeInput.disabled = st.verifying;
  }

  codeInput.addEventListener('input', function () {
    var start = codeInput.selectionStart;
    var v = normalizeCode(codeInput.value).slice(0, 32);
    if (codeInput.value !== v) {
      codeInput.value = v;
      try { codeInput.setSelectionRange(start, start); } catch (e) { /* ignore */ }
    }
    if (codeInput.classList.contains('invalid')) setAuthMsg('');
    refreshSubmit();
  });

  codeInput.addEventListener('paste', function (e) {
    var text = e.clipboardData ? e.clipboardData.getData('text') : '';
    var code = extractCode(text);
    if (!code) return;
    e.preventDefault();
    codeInput.value = code.slice(0, 32);
    if (codeInput.classList.contains('invalid')) setAuthMsg('');
    refreshSubmit();
  });

  $('card-auth').addEventListener('submit', function (e) {
    e.preventDefault();
    submitCode();
  });

  function submitCode() {
    var code = normalizeCode(codeInput.value);
    if (st.verifying || !st.hasChallenge) return;
    if (code.length < 6) { setAuthMsg('请输入 8 位验证码'); return; }
    st.verifying = true;
    st.hasChallenge = false;   // 每个 challenge 只能用一次，失败后对方会发新的
    setAuthMsg('');
    refreshSubmit();
    try {
      var rp = $('remember-pw');
      ED.submitCode(code, !!(rp && rp.checked));
    } catch (err) {
      st.verifying = false;
      st.hasChallenge = true;
      setAuthMsg('提交失败：' + (err && err.message ? err.message : err));
      refreshSubmit();
      return;
    }
    setTimer('confirmHint', function () {
      if (st.verifying) setAuthMsg('验证码已提交，正在等待对方确认…', true);
    }, 2500);
    setTimer('verify', function () { if (st.verifying) end('verify-timeout'); }, VERIFY_TIMEOUT);
  }

  function onChallenge(data) {
    clearTimer('connect');
    st.hasChallenge = true;
    if (typeof data.hostName === 'string' && data.hostName) st.hostName = data.hostName;
    if (typeof data.hostPlatform === 'string') st.hostPlatform = data.hostPlatform;
    $('tb-peer-name').textContent = peerLabel();
    renderKeysMenu();
    if (data.autoAuth) {
      // 主进程正在用保存的密码自动认证：不弹输入框，显示等待；失败时会收到 auth-result（savedInvalid）和新的 challenge
      st.hasChallenge = false;
      st.verifying = true;
      st.autoAuth = true;
      setPhase('waiting');
      $('waiting-title').textContent = '正在使用保存的密码连接…';
      $('waiting-sub').textContent = st.hostName || R.formatId(st.peerId);
      updateTitle('连接中');
      setTimer('verify', function () { if (st.verifying) end('verify-timeout'); }, VERIFY_TIMEOUT);
      return;
    }
    if (st.phase === 'connecting' || st.phase === 'waiting') {
      setPhase('auth');
      $('auth-host-name').textContent = st.hostName || '远程设备';
      $('auth-platform-icon').innerHTML = ICONS[st.hostPlatform] || ICONS.other;
      updateTitle('输入验证码');
      setTimeout(function () { codeInput.focus(); }, 30);
    }
    // 收到新 challenge（首次或验证失败后）都允许再次提交
    if (st.phase === 'auth' && !st.verifying) {
      refreshSubmit();
      codeInput.focus();
      codeInput.select();
    }
  }

  function onAuthResult(data) {
    clearTimer('verify');
    clearTimer('confirmHint');
    st.verifying = false;
    if (data.ok) {
      setPhase('waiting');
      $('waiting-title').textContent = '验证通过，正在等待对方画面…';
      $('waiting-sub').textContent = '正在建立点对点连接';
      updateTitle('连接中');
      try {
        ED.rememberDevice({ id: st.peerId, name: st.hostName || R.formatId(st.peerId), platform: st.hostPlatform || '' });
      } catch (e) { /* ignore */ }
      setTimer('offer', function () { if (!st.pc) end('no-offer'); }, OFFER_TIMEOUT);
      return;
    }
    var reason = data.reason;
    var wasAuto = st.autoAuth;
    st.autoAuth = false;
    if (reason === 'bad-code') {
      var remaining = Number(data.remaining);
      if (isFinite(remaining) && remaining <= 0) { end('too-many', { fromPeer: true }); return; }
      if (st.phase !== 'auth') {
        setPhase('auth');
        $('auth-host-name').textContent = st.hostName || '远程设备';
        $('auth-platform-icon').innerHTML = ICONS[st.hostPlatform] || ICONS.other;
        updateTitle('输入验证码');
      }
      if (data.savedInvalid || wasAuto) setAuthMsg('保存的密码已失效（对方可能改了密码），已清除，请重新输入');
      else setAuthMsg(isFinite(remaining) ? '验证码错误，还可以尝试 ' + remaining + ' 次' : '验证码错误，请重新输入');
      refreshSubmit();
      codeInput.focus();
      codeInput.select();
      return;
    }
    end(reason || 'rejected', { fromPeer: true });
  }

  // ================================================================ WebRTC

  // 连接排障日志（写进 logs/ppdesk.log）：关键时间点相对收到 offer 的时间，候选只记类型和网段
  var iceDiag = { t0: 0, key: '', firstFrame: false, lanHintShown: false };
  function vlog() {
    var args = Array.prototype.slice.call(arguments);
    console.log.apply(console, ['[viewer]'].concat(args));
  }
  function since() { return '+' + (Date.now() - iceDiag.t0) + 'ms'; }
  /** iceServers 摘要：只记协议和传输方式（turn:udp turns:tcp stun），不记主机名和凭证 */
  function iceServersText(list) {
    var out = [];
    list.forEach(function (s) {
      [].concat((s && s.urls) || []).forEach(function (u) {
        var m = /^(stuns?|turns?):[^?]*(?:\?transport=(\w+))?/i.exec(String(u));
        if (m) out.push(m[1].toLowerCase() + (m[2] ? ':' + m[2].toLowerCase() : ''));
      });
    });
    return out.join(' ') || '无';
  }

  async function onOffer(data) {
    if (st.phase === 'ended') return;
    if (st.pc) { console.warn('[viewer] 重复的 offer，忽略'); return; }
    clearTimer('offer');
    iceDiag.t0 = Date.now();
    var session = await st.sessionPromise;
    if (st.phase === 'ended') return;
    var iceServers = session && Array.isArray(session.iceServers) ? session.iceServers : [];
    vlog('收到 offer，开始建立连接；ICE 服务器', iceServersText(iceServers));
    // max-bundle：只收集一套候选（与被控端一致，TURN 中转分配不翻倍）
    var pc = new RTCPeerConnection({ iceServers: iceServers, bundlePolicy: 'max-bundle' });
    st.pc = pc;
    // 主进程已按 fmac 校验 offer 的 DTLS 指纹；连接建立后再用 getStats 核对 DTLS 实际握手的远端证书（纵深防御），
    // 通过前画面不显示、对方的 ctrl / file 消息排队、本端不发任何东西（主进程也不让读写剪贴板）
    st.gate = R.createPeerGate({
      verify: function (certs) { return ED.verifyDtls(certs); },
      onPass: function (certs, ms) { vlog('DTLS 远端证书核对通过', since(), '用时 ' + ms + 'ms', certs[0].algorithm); },
      onFail: function (reason) {
        if (st.phase === 'ended' || st.pc !== pc) return;
        console.warn('[viewer] DTLS 远端证书核对失败，可能遭到中间人攻击', reason);
        end('insecure');
      }
    });
    var gate = st.gate;
    st.iceQueue = R.createIceQueue(pc);
    st.earlyIce.forEach(function (c) { st.iceQueue.add(c); });
    st.earlyIce = [];

    pc.ontrack = function (e) {
      try { e.receiver.jitterBufferTarget = 0; } catch (err) { /* 旧版本 */ }
      try { e.receiver.playoutDelayHint = 0; } catch (err) { /* ignore */ }
      var stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      gate.run(function () {
        if (st.pc !== pc) return;
        var v = $('video');
        v.srcObject = stream;
        v.play().catch(function () { /* muted autoplay，忽略 */ });
      });
    };
    pc.ondatachannel = function (e) {
      var ch = e.channel;
      if (ch.label === 'ctrl') bindCtrl(ch);
      else if (ch.label === 'file') bindFile(ch);
      else if (ch.label === 'input') bindInput(ch);
    };
    var gathered = [];
    pc.onicecandidate = function (e) {
      if (e.candidate) {
        var d = R.describeCandidate(e.candidate);
        if (d) gathered.push(d.type + '/' + d.protocol + ':' + d.kind);
        ED.sendSignal({ kind: 'ice', candidate: e.candidate.toJSON() });
      }
    };
    pc.onicegatheringstatechange = function () {
      if (pc.iceGatheringState === 'complete') vlog('[ICE] 本地候选收集完成', since(), gathered.join(' ') || '无');
    };
    var iceErrors = 0;
    pc.onicecandidateerror = function (e) {
      if (++iceErrors > 6) return;
      vlog('[ICE] 候选收集出错', since(), (e && e.url) || '', (e && e.errorCode) || '', (e && e.errorText) || '');
    };
    pc.oniceconnectionstatechange = function () { vlog('iceConnectionState', pc.iceConnectionState, since()); };
    pc.onconnectionstatechange = onConnectionState;

    setTimer('ice', function () {
      if (st.pc !== pc || st.connected) return;
      logIceNow(pc, '连接超时');
      end('ice-failed');
    }, ICE_TIMEOUT);

    try {
      await pc.setRemoteDescription(R.toDescription('offer', data.sdp));
      // Chromium 实际解析出的指纹必须都在主进程按 fmac 认证过的集合里
      if (!R.remoteFingerprintsOk(pc, data.fps)) {
        console.warn('[viewer] offer 解析出的 DTLS 指纹未经认证，可能遭到中间人攻击');
        end('insecure');
        return;
      }
      await st.iceQueue.flush();
      var answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      ED.sendSignal({ kind: 'answer', sdp: pc.localDescription.sdp });
      vlog('已发送 answer', since());
    } catch (e) {
      console.error('[viewer] 处理 offer 失败', e);
      if (st.pc === pc) end('ice-failed', { detail: '协商失败：' + (e && e.message ? e.message : e) });
    }
  }

  function onRemoteIce(candidate) {
    if (!candidate) return;
    if (!st.iceQueue) { st.earlyIce.push(candidate); return; }
    st.iceQueue.add(candidate);
  }

  /** 立即读一次 getStats 记 ICE 摘要（连接失败/超时时用，此时统计采样还没启动） */
  function logIceNow(pc, tag) {
    pc.getStats().then(function (report) {
      vlog('[ICE]', tag, since(), R.formatIceSummary(R.summarizeIce(report)));
    }).catch(function () { /* ignore */ });
  }

  function onConnectionState() {
    var pc = st.pc;
    if (!pc) return;
    var s = pc.connectionState;
    vlog('connectionState', s, since());
    if (s === 'connected') {
      st.connected = true;
      if (st.gate) st.gate.check(pc);
      clearTimer('ice');
      clearTimer('disconnect');
      banner('');
      document.querySelector('.tb-peer').classList.remove('warn');
      if (st.phase === 'waiting') $('waiting-sub').textContent = '已连接，正在接收画面…';
      if (!st.sampler) {
        st.sampler = R.createStatsSampler(pc, 'inbound', onStats, 1000);
        st.sampler.start();
      }
    } else if (s === 'disconnected') {
      if (st.connected) {
        banner('网络不稳定，正在尝试恢复连接…');
        document.querySelector('.tb-peer').classList.add('warn');
        setTimer('disconnect', function () {
          if (st.pc && st.pc.connectionState !== 'connected') end('network-lost');
        }, DISCONNECT_GRACE);
      }
    } else if (s === 'failed') {
      logIceNow(pc, '连接失败');
      end(st.connected ? 'network-lost' : 'ice-failed');
    }
  }

  function onVideoReady() {
    if (st.phase !== 'waiting') return;
    setPhase('streaming');
    updateTitle('');
    applyScale();
    focusStage();
    tbOnStreaming();
  }

  var video = $('video');
  video.addEventListener('loadeddata', onVideoReady);
  video.addEventListener('playing', onVideoReady);
  video.addEventListener('resize', function () {
    if (st.scale === 'original') applyScale();
    renderRemoteCursor();
  });
  $('stage').addEventListener('scroll', renderRemoteCursor, { passive: true });

  // ================================================================ ctrl 通道

  function bindCtrl(ch) {
    st.ctrl = ch;
    ch.onopen = st.gate.wrap(function () {
      // 手机控制端：告诉被控端（新版据此限制分辨率 / 码率；旧版被控端不认识，忽略）。要在 quality 之前发
      if (R.isMobilePlatform(myPlatform)) sendCtrl({ t: 'client', mobile: true });
      sendCtrl({ t: 'quality', level: st.quality });
      if (st.clarity !== 'auto') sendCtrl({ t: 'clarity', v: st.clarity });
      setTimer('resOld', function () {
        if (st.res.status !== 'unknown') return;
        st.res.status = 'old';
        renderResMenu();
      }, RES_OLD_MS);
      syncClipboardToPeer();
      clearTimer('ping');
      st.timers.ping = setInterval(function () { sendCtrl({ t: 'ping', ts: Date.now() }); }, PING_INTERVAL);
      sendCtrl({ t: 'ping', ts: Date.now() });
      videoLogTick(true);
      clearTimer('vlog');
      st.timers.vlog = setInterval(videoLogTick, R.VIDEO_LOG_INTERVAL);
    });
    ch.onmessage = st.gate.wrap(function (e) {
      var msg = R.parseJson(e.data);
      if (!msg || typeof msg.t !== 'string') return;
      switch (msg.t) {
        case 'displays': onDisplays(msg); break;
        case 'clip': onRemoteClip(msg.text); break;
        case 'toast': if (msg.msg) toast(String(msg.msg), 4000); break;
        case 'abr': if (typeof msg.bitrate === 'number' && typeof msg.ceiling === 'number') onAbr(msg); break;
        case 'res-auto': onAutoRes(msg); break;
        case 'cap-slow':
          if (!st.capSlowShown) {
            st.capSlowShown = true;
            vlog('对方抓屏极慢', msg.fps, 'fps');
            toast(R.slowCaptureText(msg.fps), 15000);
          }
          break;
        case 'cur': onRemoteCursor(msg); break;
        case 'cur-caps': onCursorCaps(msg); break;
        case 'res-list': onResList(msg); break;
        case 'res-result': onResResult(msg); break;
        case 'ping': sendCtrl({ t: 'pong', ts: msg.ts }); break;
        case 'pong':
          if (typeof msg.ts === 'number') { st.rttApp = R.rttDisplay(st.rttHist, Date.now() - msg.ts); renderRtt(); }
          break;
        default: break;
      }
    });
    ch.onclose = function () {
      if (st.ctrl !== ch || st.phase === 'ended') return;
      // 稍等片刻，通常 bye 会带着更准确的原因先到
      setTimer('ctrlClosed', function () {
        if (st.phase !== 'ended') end('peer-closed', { fromPeer: true });
      }, 1200);
    };
  }

  /** 每 10 秒记一行：接收/解码帧率、码率、分辨率、卡顿、丢包、对方光标更新频率（写进 logs/ppdesk.log） */
  function videoLogTick(baseline) {
    var pc = st.pc;
    if (!pc) return;
    pc.getStats().then(function (report) {
      if (st.pc !== pc) return;
      var cur = R.pickVideoStats(report, 'inbound');
      var prev = st.vlog;
      st.vlog = { stats: cur, cursor: st.curCount };
      if (baseline === true || !prev || !prev.stats.has) return;
      var line = R.formatVideoLog(prev.stats, cur, 'inbound', { cursor: st.curCount - prev.cursor });
      vlog('[视频]', line, '画质', st.quality);
      // 同一行也发给被控端记进它的日志（手机上的日志不好取；旧版被控端不认识 vdiag，忽略）
      sendCtrl({ t: 'vdiag', line: String(line).slice(0, R.VDIAG_MAX) });
    }).catch(function () { /* ignore */ });
  }

  function onDisplays(msg) {
    if (!Array.isArray(msg.list)) return;
    var prev = st.currentDisplay;
    st.displays = msg.list;
    st.currentDisplay = msg.current;
    renderDisplays();
    renderResMenu();
    if (prev != null && String(prev) !== String(msg.current)) toast('已切换到 ' + displayName(msg.current));
  }

  // ================================================================ 分辨率

  var RES_REASONS = {
    rdp: '对方正在被远程桌面（RDP）登录，分辨率由远程桌面决定，无法修改',
    unsupported: '对方系统不支持修改分辨率',
    old: '对方版本过旧，不支持',
    'no-device': '找不到对方的这个显示器，无法修改分辨率',
    error: '读取对方支持的分辨率失败',
    'bad-mode': '对方显示器不支持这个分辨率',
    failed: '对方系统拒绝了修改',
    busy: '对方正在修改分辨率，请稍候再试'
  };

  function resReasonText(reason, msg) {
    var t = RES_REASONS[reason] || RES_REASONS.unsupported;
    if (!msg || (reason !== 'failed' && reason !== 'error')) return t;
    // msg 可能是 PowerShell 的原始报错（英文、带路径），菜单 / 提示里只露个开头，完整内容在对方日志里
    msg = String(msg).replace(/\s+/g, ' ').trim();
    if (msg.length > 60) msg = msg.slice(0, 60) + '…';
    return t + '（' + msg + '）';
  }

  function sizeText(o) { return o ? o.w + '×' + o.h : ''; }

  function onResList(msg) {
    clearTimer('resOld');
    if (!msg.loading) clearTimer('resRetry');
    if (msg.loading) {
      if (st.res.status === 'unknown') st.res.status = 'loading';
    } else {
      st.res.data = {
        supported: !!msg.supported,
        reason: typeof msg.reason === 'string' ? msg.reason : '',
        msg: typeof msg.msg === 'string' ? msg.msg.slice(0, 200) : '',
        // 对方发来的数据只取整数宽高、最多 80 档（与被控端发送上限一致），防止异常数据拖垮菜单
        modes: Array.isArray(msg.modes) ? msg.modes.slice(0, 80).filter(function (m) {
          return m && Number.isInteger(m.w) && Number.isInteger(m.h) && m.w > 0 && m.h > 0 && m.w <= 16384 && m.h <= 16384;
        }).map(function (m) { return { w: m.w, h: m.h, cur: !!m.cur, rec: !!m.rec }; }) : [],
        current: msg.current && msg.current.w > 0 ? msg.current : null,
        original: msg.original && msg.original.w > 0 ? msg.original : null
      };
      st.res.status = msg.supported ? 'ok' : 'unsupported';
    }
    renderResMenu();
  }

  function onResResult(msg) {
    clearTimer('resBusy');
    st.res.busy = false;
    if (msg.ok) {
      toast(msg.reset ? '已恢复对方原来的分辨率' : '已把对方分辨率改为 ' + msg.w + '×' + msg.h + '，断开连接后会自动恢复', 4000);
    } else {
      toast((msg.reset ? '恢复对方分辨率失败：' : '修改对方分辨率失败：') + resReasonText(msg.reason, msg.msg), 5000);
    }
    renderResMenu();
  }

  /** 「匹配本地窗口」的目标：不超过本窗口（放不下时用本地屏幕）尺寸、宽高比最接近的一档 */
  function resMatchTarget() {
    var d = st.res.data;
    if (!d || !d.modes.length) return null;
    return R.pickMatch(d.modes, window.innerWidth, window.innerHeight) ||
      R.pickMatch(d.modes, window.screen.width, window.screen.height) ||
      d.modes.reduce(function (a, b) { return a.w * a.h <= b.w * b.h ? a : b; });
  }

  function menuEl(tag, cls, text) {
    var el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function menuItem(attrs, label, small, opts) {
    opts = opts || {};
    var b = menuEl('button', 'menu-item' + (opts.selected ? ' selected' : ''));
    Object.keys(attrs).forEach(function (k) { b.dataset[k] = attrs[k]; });
    b.appendChild(menuEl('span', 'check'));
    b.appendChild(document.createTextNode(label));
    if (small) b.appendChild(menuEl('small', opts.smallClass || '', small));
    if (opts.disabled) b.disabled = true;
    if (opts.title) b.title = opts.title;
    return b;
  }

  function currentDisplayInfo() {
    for (var i = 0; i < st.displays.length; i++) {
      if (String(st.displays[i].id) === String(st.currentDisplay)) return st.displays[i];
    }
    return null;
  }

  function renderResMenu() {
    var list = $('res-list');
    if (!list) return;
    list.innerHTML = '';
    var r = st.res;
    var d = r.data;
    list.appendChild(menuEl('div', 'menu-title', '对方屏幕分辨率（修改对方系统设置）'));
    if (r.status === 'unknown' || r.status === 'loading') {
      list.appendChild(menuEl('div', 'menu-note', '正在读取对方支持的分辨率…'));
    } else if (r.status === 'old') {
      list.appendChild(menuEl('div', 'menu-note warn', RES_REASONS.old));
    } else if (r.status === 'unsupported') {
      list.appendChild(menuEl('div', 'menu-note warn', resReasonText(d && d.reason, d && d.msg)));
      // 读取失败 / 一时没对上显示器可能是临时的（如首次运行 PowerShell 超时），给个重试入口
      if (d && (d.reason === 'error' || d.reason === 'no-device')) {
        list.appendChild(menuItem({ res: 'retry' }, '重新读取', null, {}));
      }
    } else {
      var match = resMatchTarget();
      list.appendChild(menuItem({ res: 'match' }, '匹配本地窗口', match ? sizeText(match) : '无合适的档位', {
        disabled: r.busy || !match,
        title: '选一个不超过本窗口大小、宽高比最接近的分辨率，画面不用缩放'
      }));
      if (d.original) {
        list.appendChild(menuItem({ res: 'reset' }, '恢复原分辨率', sizeText(d.original), { disabled: r.busy }));
      }
      list.appendChild(menuEl('div', 'menu-sep'));
      d.modes.forEach(function (m) {
        var tags = [];
        if (m.cur) tags.push('当前');
        if (m.rec) tags.push('推荐');
        list.appendChild(menuItem({ res: m.w + 'x' + m.h }, m.w + ' × ' + m.h, tags.join(' · '), {
          selected: !!m.cur,
          disabled: r.busy,
          smallClass: m.cur ? 'tag-cur' : m.rec ? 'tag-rec' : ''
        }));
      });
      list.appendChild(menuEl('div', 'menu-note', r.busy ? '正在修改对方分辨率…' : '断开连接后自动恢复对方原来的分辨率'));
    }

    list.appendChild(menuEl('div', 'menu-sep'));
    list.appendChild(menuEl('div', 'menu-title', '传输清晰度（只影响画面传输，不改对方系统）'));
    var old = r.status === 'old';
    if (old) list.appendChild(menuEl('div', 'menu-note warn', RES_REASONS.old));
    var q = R.QUALITY[st.quality] || R.QUALITY.balanced;
    var src = currentDisplayInfo();
    var smalls = {
      auto: '跟随画质「' + q.label + '」' + (q.maxWidth ? '，最宽 ' + q.maxWidth : '，不缩小'),
      orig: src && src.width ? src.width + '×' + src.height : '不缩小',
      '1080': '最高 1920×1080',
      '720': '最高 1280×720'
    };
    ['auto', 'orig', '1080', '720'].forEach(function (v) {
      list.appendChild(menuItem({ clarity: v }, R.CLARITY[v].label, smalls[v], { selected: st.clarity === v, disabled: old }));
    });
  }

  function requestResolution(w, h) {
    if (st.res.busy || st.res.status !== 'ok') return;
    var cur = st.res.data && st.res.data.current;
    if (cur && cur.w === w && cur.h === h) { toast('对方已经是 ' + w + '×' + h); return; }
    if (!sendCtrl({ t: 'res-set', w: w, h: h })) return;
    st.res.busy = true;
    setTimer('resBusy', function () { st.res.busy = false; renderResMenu(); }, RES_BUSY_MS);
    toast('正在把对方分辨率改为 ' + w + '×' + h + '…', 2500);
    renderResMenu();
  }

  function onResMenuClick(key) {
    if (key === 'retry') {
      if (st.res.status !== 'unsupported' || !sendCtrl({ t: 'res-get' })) return;
      st.res.status = 'loading';
      // 对方没回（理论上不会）就回到原来的失败说明，避免一直「正在读取」
      setTimer('resRetry', function () {
        if (st.res.status === 'loading' && st.res.data) { st.res.status = 'unsupported'; renderResMenu(); }
      }, RES_BUSY_MS);
      toast('正在重新读取对方支持的分辨率…', 2000);
      renderResMenu();
    } else if (key === 'match') {
      var m = resMatchTarget();
      if (m) requestResolution(m.w, m.h);
    } else if (key === 'reset') {
      if (st.res.busy || !sendCtrl({ t: 'res-reset' })) return;
      st.res.busy = true;
      setTimer('resBusy', function () { st.res.busy = false; renderResMenu(); }, RES_BUSY_MS);
      renderResMenu();
    } else {
      var p = /^(\d+)x(\d+)$/.exec(key);
      if (p) requestResolution(Number(p[1]), Number(p[2]));
    }
  }

  function setClarity(v, send) {
    if (!R.isClarity(v)) return;
    st.clarity = v;
    if (send) {
      sendCtrl({ t: 'clarity', v: v });
      try { localStorage.setItem(CLARITY_KEY + st.peerId, v); } catch (e) { /* ignore */ }
    }
    renderResMenu();
  }

  function loadClarity() {
    var v = null;
    try { v = localStorage.getItem(CLARITY_KEY + st.peerId); } catch (e) { /* ignore */ }
    setClarity(R.isClarity(v) ? v : 'auto', false);
  }

  function displayName(id) {
    for (var i = 0; i < st.displays.length; i++) {
      if (String(st.displays[i].id) === String(id)) return '显示器 ' + (i + 1);
    }
    return '显示器';
  }

  function renderDisplays() {
    var list = $('display-list');
    list.innerHTML = '';
    var title = document.createElement('div');
    title.className = 'menu-title';
    title.textContent = '选择要查看的显示器';
    list.appendChild(title);
    if (!st.displays.length) {
      var em = document.createElement('div');
      em.className = 'menu-empty';
      em.textContent = '暂无显示器信息';
      list.appendChild(em);
    }
    st.displays.forEach(function (d, i) {
      var b = document.createElement('button');
      b.className = 'menu-item' + (String(d.id) === String(st.currentDisplay) ? ' selected' : '');
      b.dataset.displayId = String(d.id);
      var check = document.createElement('span');
      check.className = 'check';
      b.appendChild(check);
      b.appendChild(document.createTextNode('显示器 ' + (i + 1) + (d.primary ? '（主）' : '')));
      var small = document.createElement('small');
      small.textContent = (d.width || '?') + '×' + (d.height || '?');
      b.appendChild(small);
      b.title = d.name || '';
      list.appendChild(b);
    });
    $('tb-display-label').textContent = st.displays.length > 1 ? displayName(st.currentDisplay) : '显示器';
  }

  // ================================================================ 剪贴板

  var clipTooBig = null; // 上次因过大没同步的内容，避免反复提示

  function syncClipboardToPeer() {
    if (!st.clipSync || !st.gate || !st.gate.passed || !st.ctrl || st.ctrl.readyState !== 'open') return;
    ED.readClipboard().then(function (text) {
      if (typeof text !== 'string' || !text) return;
      if (text === st.lastClip) return;
      if (!R.clipFits(text)) {
        if (clipTooBig !== text) toast('剪贴板内容过大（超过 ' + R.formatBytes(R.CLIP_MAX) + '），未同步到对方');
        clipTooBig = text;
        return;
      }
      // 发送成功后才记为已同步，失败的下次还会再试
      if (sendCtrl({ t: 'clip', text: text })) st.lastClip = text;
    }).catch(function () { /* ignore */ });
  }

  function onRemoteClip(text) {
    if (!st.clipSync || typeof text !== 'string') return;
    st.lastClip = text;
    ED.writeClipboard(text).catch(function () { /* ignore */ });
  }

  function setClipSync(on) {
    st.clipSync = !!on;
    $('btn-clip').classList.toggle('on', st.clipSync);
    $('btn-clip').title = st.clipSync ? '剪贴板同步：已开启（点击关闭）' : '剪贴板同步：已关闭（点击开启）';
    if (st.clipSync) syncClipboardToPeer();
  }

  // ================================================================ 统计

  function renderRtt(statsRtt) {
    var rtt = st.rttApp != null ? st.rttApp : statsRtt;
    var el = $('st-rtt');
    if (rtt == null) { el.textContent = '-- ms'; el.className = ''; return; }
    el.textContent = rtt + ' ms';
    el.className = rtt < 60 ? 'good' : rtt < 150 ? 'mid' : 'bad';
  }

  function onStats(s) {
    renderRtt(s.rtt);
    $('st-bitrate').textContent = R.formatBitrate(s.bitrate);
    $('st-res').textContent = s.width && s.height ? s.width + '×' + s.height : '--';
    $('st-fps').textContent = (s.fps || 0) + ' fps';
    renderPath(s.path, s.rtt);
    logIceStats(s);
  }

  /** 选中的候选对变化时记日志；首帧解码记时间；同一局域网却走中转时提示一次原因 */
  function logIceStats(s) {
    var key = R.selectedKey(s.ice);
    if (key && key !== iceDiag.key) {
      vlog('[ICE]', iceDiag.key ? '候选对变化' : '已连接', since(), R.formatIceSummary(s.ice));
      iceDiag.key = key;
    }
    if (!iceDiag.firstFrame && s.frames > 0) {
      iceDiag.firstFrame = true;
      vlog('首帧已解码', since(), (s.width || 0) + '×' + (s.height || 0));
    }
    if (s.path && s.path.lanHint && !iceDiag.lanHintShown) {
      iceDiag.lanHintShown = true;
      toast(R.lanHintShort(s.path, R.detectPlatform()), 12000);
      vlog('[ICE] 同一局域网却走了中转', R.formatIceSummary(s.ice));
    }
  }

  /** 连接类型：直连（本地 host/srflx/prflx）或 中转（relay，附到 TURN 的协议 udp/tcp/tls） */
  function renderPath(path, rtt) {
    var el = $('st-path');
    if (!path) { el.textContent = ''; el.className = 'path'; el.removeAttribute('title'); return; }
    el.textContent = R.pathText(path) + (path.lanHint ? ' · ' + path.lanHint : '');
    el.className = 'path ' + (path.relay ? 'relay' : 'direct');
    var tip = path.relay ?
      '经 TURN 服务器中转' + (path.protocol ? '（' + path.protocol.toUpperCase() + '）' : path.via === 'remote' ? '（对方经中转）' : '') :
      '点对点直连';
    tip += '\n本地候选：' + (path.localType || '?') + '，对方候选：' + (path.remoteType || '?');
    if (rtt != null) tip += '\nRTT：' + rtt + ' ms';
    if (path.lanHint) tip += '\n\n' + R.lanHintDetail(path, R.detectPlatform());
    el.title = tip;
  }

  /** host 的弱网自适应码率状态：{auto, bitrate, ceiling, loss, rtt} */
  function onAbr(msg) {
    var el = $('st-abr');
    if (!msg.auto) { el.hidden = true; el.removeAttribute('title'); return; }
    el.hidden = false;
    var tip = '网络不佳，被控端已自动把码率上限降到 ' + R.formatBitrate(msg.bitrate) + '（当前画质上限 ' + R.formatBitrate(msg.ceiling) + '）';
    if (typeof msg.loss === 'number') tip += '\n丢包率：' + (msg.loss * 100).toFixed(1) + '%';
    if (typeof msg.rtt === 'number') tip += '\nRTT：' + msg.rtt + ' ms';
    tip += '\n网络恢复后会自动回升';
    el.title = tip;
  }

  /**
   * 被控端编码跟不上（画面变化太快、码率或对方 CPU 不够）时临时降了编码分辨率：{level, w, h}。
   * 先降码率 / 帧率，最后才降分辨率；画面平静后对方自动恢复，这里只负责提示。
   */
  function onAutoRes(msg) {
    var el = $('st-autores');
    var lv = Number(msg && msg.level) || 0;
    var w = Math.round(Number(msg && msg.w)) || 0;
    var h = Math.round(Number(msg && msg.h)) || 0;
    if (lv <= 0) {
      if (!el.hidden && st.phase === 'streaming') toast('画面已平静，已恢复清晰度', 2500);
      el.hidden = true;
      el.removeAttribute('title');
      return;
    }
    var size = w > 0 && h > 0 ? w + '×' + h : '';
    var tip = '画面变化太快，网络或对方电脑跟不上，为保持流畅已临时降低清晰度' + (size ? '（当前 ' + size + '）' : '') +
      '\n滚动 / 拖动停下后会自动恢复';
    if (el.hidden) toast('画面变化太快，已临时降低清晰度' + (size ? '到 ' + size : '') + '，停下后自动恢复', 4000);
    el.hidden = false;
    el.title = tip;
  }

  // ================================================================ 坐标换算与鼠标

  /** 客户端坐标 → 远端显示器 0..1 坐标；考虑 object-fit:contain 黑边与原始大小滚动 */
  function mapPoint(clientX, clientY) {
    var p = R.mapToVideo(clientX, clientY, video.getBoundingClientRect(), video.videoWidth, video.videoHeight);
    if (!p) return null;
    // 只认可见区域（原始大小模式下画面可能超出窗口）
    var stageRect = $('stage').getBoundingClientRect();
    var visible = clientX >= stageRect.left && clientX < stageRect.right && clientY >= stageRect.top && clientY < stageRect.bottom;
    return { x: p.x, y: p.y, inside: visible && p.inside };
  }

  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  function isOverUi(target) {
    return !!(target && target.closest && target.closest('#toolbar-wrap, #transfers, #toasts, .panel-layer'));
  }

  function scheduleFlush() {
    if (!st.rafId) st.rafId = requestAnimationFrame(flushInput);
  }

  function flushInput() {
    st.rafId = 0;
    var wheel = !!(st.wheelX || st.wheelY);
    if (st.pendingMove) {
      // 滚轮作用在指针所在的窗口上：要滚动时位置经 ctrl 可靠发出，免得这次移动恰好丢了、滚到别的窗口
      sendMove(st.pendingMove, wheel);
      st.pendingMove = null;
    } else if (wheel) {
      settleMoveNow();
    }
    if (wheel) {
      sendInput({ t: 'wh', dx: Math.round(st.wheelX), dy: Math.round(st.wheelY) });
      st.wheelX = 0;
      st.wheelY = 0;
    }
    if (st.pan.vx || st.pan.vy) {
      var stage = $('stage');
      stage.scrollLeft += st.pan.vx;
      stage.scrollTop += st.pan.vy;
      st.rafId = requestAnimationFrame(flushInput);
    }
  }

  /** 按下 / 抬起鼠标键之前：把没发的移动经 ctrl 可靠发出，保证点击落在正确位置 */
  function flushMoveNow() {
    if (st.pendingMove) {
      sendMove(st.pendingMove, true);
      st.pendingMove = null;
    }
  }

  /** 最后一次经 input 通道发出的移动还没经 ctrl 补发过：现在补发（停下 MOVE_SETTLE_MS 后 / 滚轮前） */
  function settleMoveNow() {
    var msg = st.unsettledMove;
    st.unsettledMove = null;
    clearTimer('moveSettle');
    if (msg && st.mmSeq === msg.q) sendCtrl(msg);
  }

  function bindInput(ch) {
    st.input = ch;
    ch.onclose = function () { if (st.input === ch) st.input = null; };
  }

  /**
   * 发一次鼠标移动。没按着键时走 input 通道（快，可能丢），停下后经 ctrl 补发最后的位置；
   * 拖动中（按着键）和点击前走 ctrl（可靠、有序，拖动轨迹不缺点）。
   */
  function sendMove(p, reliable) {
    var seq = ++st.mmSeq;
    var msg = { t: 'mm', x: p.x, y: p.y, q: seq, fromPlatform: myPlatform };
    var fast = !reliable && st.pressedButtons.size === 0 && st.gate && st.gate.passed && st.input && st.input.readyState === 'open';
    if (fast && R.sendJson(st.input, msg)) {
      st.unsettledMove = msg;
      setTimer('moveSettle', settleMoveNow, MOVE_SETTLE_MS);
    } else {
      st.unsettledMove = null;
      clearTimer('moveSettle');
      sendCtrl(msg);
    }
    st.lastSentMove = { x: p.x, y: p.y };
    st.lastMoveAt = Date.now();
    renderRemoteCursor();
  }

  // ================================================================ 对方光标

  function onRemoteCursor(msg) {
    st.curCount++;
    if (R.isCursorShape(msg.s) && msg.s !== st.remoteShape) {
      st.remoteShape = msg.s;
      applyPointer();
    }
    var prev = st.remoteCur;
    if (msg.hide) st.remoteCur = null;
    else if (isFinite(msg.x) && isFinite(msg.y)) st.remoteCur = { x: clamp01(Number(msg.x)), y: clamp01(Number(msg.y)) };
    else return;
    var c = st.remoteCur;
    if (st.remoteCurKnown && c && (!prev || Math.abs(c.x - prev.x) > CURSOR_TOLERANCE || Math.abs(c.y - prev.y) > CURSOR_TOLERANCE)) st.remoteCurMovedAt = Date.now();
    st.remoteCurKnown = true;
    renderRemoteCursor();
  }

  // ================================================================ 本机指针

  /**
   * 画面上本机指针的样子：「只显示对方的指针」时隐藏（只看画面里对方的指针，一个指针）；
   * 「显示本机指针」或对方画面里不带指针时显示，形状跟随对方当前的指针形状（对方支持时）。
   */
  function applyPointer() {
    var hide = R.hideLocalPointer(st.cursorMode, st.curInFrame);
    // 黑边上：鼠标移动不发给对方、画面里的指针停在边上，这时再藏本机指针用户就找不到鼠标了，按普通箭头显示
    video.style.cursor = !st.pointerOnPicture ? 'default' : hide ? 'none' : R.cursorCss(st.remoteShape);
    document.body.classList.toggle('pointer-hidden', hide);
    renderCursorMenu();
  }

  function renderCursorMenu() {
    var forced = st.curInFrame === false;
    Array.prototype.forEach.call(document.querySelectorAll('[data-cursor-mode]'), function (b) {
      var m = b.dataset.cursorMode;
      b.classList.toggle('selected', (forced ? 'local' : st.cursorMode) === m);
      b.disabled = forced && m === 'remote';
    });
    var note = $('cursor-note');
    if (!note) return;
    if (forced) {
      note.textContent = '对方画面里没有指针，只能显示本机指针。';
    } else if (st.cursorMode === 'remote') {
      note.textContent = '只看画面里对方的指针（它就是你的鼠标），形状和对方一致；会比手上慢一个网络来回。';
    } else {
      note.textContent = '本机指针立即响应' + (st.remoteShape ? '，形状跟随对方' : '') + '；画面里对方的指针会稍晚跟上，看起来是两个指针。';
    }
  }

  function setCursorMode(mode, save) {
    if (!R.isCursorMode(mode)) return;
    st.cursorMode = mode;
    if (save) { try { localStorage.setItem(CURSOR_MODE_KEY, mode); } catch (e) { /* ignore */ } }
    applyPointer();
  }

  function onCursorCaps(msg) {
    st.curInFrame = msg.inFrame !== false;
    applyPointer();
  }

  /** 对方光标是否是对方自己（或对方的程序）移动的：离本地最后发出的位置较远，且本地鼠标最近没在动 */
  function remoteCursorIsTheirs() {
    var c = st.remoteCur;
    if (!c) return false;
    var m = st.lastSentMove;
    if (m && Math.abs(c.x - m.x) <= CURSOR_TOLERANCE && Math.abs(c.y - m.y) <= CURSOR_TOLERANCE) return false;
    var wait = st.lastMoveAt + CURSOR_OWN_MS - Date.now();
    if (wait > 0) {
      // 本地刚动过：先不画，等这段时间过去再看（期间可能没有新的光标消息）
      setTimer('cursorRecheck', renderRemoteCursor, wait + 20);
      return false;
    }
    if (st.curInFrame !== false) {
      // 画面里带指针：对方指针停下一会儿后就不另画（画面里的那个形状也对）
      var left = st.remoteCurMovedAt + REMOTE_CUR_LINGER_MS - Date.now();
      if (left <= 0) return false;
      setTimer('cursorLinger', renderRemoteCursor, left + 20);
    }
    return true;
  }

  /**
   * 画对方光标：抓屏画面不一定带光标（Windows 上常见），只动鼠标时画面也不会更新，
   * 所以对方自己移动鼠标时由控制端按被控端发来的坐标画出来；本地在操作时本地鼠标就是对方光标，不另画。
   */
  function renderRemoteCursor() {
    var el = $('remote-cursor');
    var show = st.phase === 'streaming' && remoteCursorIsTheirs();
    if (show) {
      var r = video.getBoundingClientRect();
      var p = R.videoToElement(st.remoteCur.x, st.remoteCur.y, r, video.videoWidth, video.videoHeight);
      var sr = $('stage').getBoundingClientRect();
      var x = p ? r.left + p.left : -1;
      var y = p ? r.top + p.top : -1;
      if (!p || x < sr.left || x >= sr.right || y < sr.top || y >= sr.bottom) {
        show = false;
      } else {
        el.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
      }
    }
    el.classList.toggle('show', show);
  }

  function updatePan(e) {
    st.pan.vx = 0;
    st.pan.vy = 0;
    if (st.scale !== 'original') return;
    var stage = $('stage');
    var r = stage.getBoundingClientRect();
    var edge = 28;
    var speed = 14;
    if (stage.scrollWidth > stage.clientWidth) {
      if (e.clientX - r.left < edge) st.pan.vx = -speed;
      else if (r.left + stage.clientWidth - e.clientX < edge) st.pan.vx = speed;
    }
    if (stage.scrollHeight > stage.clientHeight) {
      if (e.clientY - r.top < edge && !isOverUi(e.target)) st.pan.vy = -speed;
      else if (r.top + stage.clientHeight - e.clientY < edge) st.pan.vy = speed;
    }
    if (st.pan.vx || st.pan.vy) scheduleFlush();
  }

  window.addEventListener('mousemove', function (e) {
    if (st.phase !== 'streaming') return;
    var dragging = st.pressedButtons.size > 0;
    if (!dragging && isOverUi(e.target)) { st.pan.vx = st.pan.vy = 0; return; }
    updatePan(e);
    var p = mapPoint(e.clientX, e.clientY);
    var onPicture = !!(p && p.inside);
    if (onPicture !== st.pointerOnPicture) { st.pointerOnPicture = onPicture; applyPointer(); }
    if (!p) return;
    if (!p.inside && !dragging) return;
    st.pendingMove = { x: clamp01(p.x), y: clamp01(p.y) };
    scheduleFlush();
  });

  video.addEventListener('mousedown', function (e) {
    if (st.phase !== 'streaming' || e.button > 2) return;
    var p = mapPoint(e.clientX, e.clientY);
    if (!p || !p.inside) return;
    e.preventDefault();
    closeMenus();
    focusStage();
    st.pendingMove = { x: clamp01(p.x), y: clamp01(p.y) };
    flushMoveNow();
    st.pressedButtons.add(e.button);
    // n：连击次数（mac 被控端据此设置 clickState，才能识别双击）
    sendInput({ t: 'md', b: e.button, n: Math.max(1, Math.min(3, e.detail || 1)) });
  });

  window.addEventListener('mouseup', function (e) {
    if (!st.pressedButtons.has(e.button)) return;
    st.pressedButtons.delete(e.button);
    if (st.phase !== 'streaming') return;
    var p = mapPoint(e.clientX, e.clientY);
    if (p) st.pendingMove = { x: clamp01(p.x), y: clamp01(p.y) };
    flushMoveNow();
    sendInput({ t: 'mu', b: e.button });
  });

  // 鼠标侧键（后退/前进）会让页面导航，屏蔽
  window.addEventListener('auxclick', function (e) { if (st.phase === 'streaming') e.preventDefault(); });
  // 只在远程画面阶段屏蔽右键菜单（验证码输入框需要右键粘贴）
  window.addEventListener('contextmenu', function (e) {
    if (st.phase === 'streaming' || !(e.target && e.target.closest && e.target.closest('input'))) e.preventDefault();
  });

  video.addEventListener('wheel', function (e) {
    if (st.phase !== 'streaming') return;
    e.preventDefault();
    var p = mapPoint(e.clientX, e.clientY);
    if (!p || !p.inside) return;
    var k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
    st.wheelX += e.deltaX * k;
    st.wheelY += e.deltaY * k;
    scheduleFlush();
  }, { passive: false });

  // ================================================================ 键盘

  var MODIFIER_CODES = { ShiftLeft: 1, ShiftRight: 1, ControlLeft: 1, ControlRight: 1, AltLeft: 1, AltRight: 1, MetaLeft: 1, MetaRight: 1, CapsLock: 1, Fn: 1 };

  function capturingKeys() {
    return st.phase === 'streaming';
  }

  window.addEventListener('keydown', function (e) {
    if (!capturingKeys()) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.code || e.code === 'Unidentified') return;
    closeMenus();
    if (isMacCapsLock(e)) { tapCapsLock(); return; }
    st.pressedKeys.add(e.code);
    sendInput({ t: 'kd', code: e.code, key: e.key || '' });
  }, true);

  // macOS 上 Chromium 对 CapsLock 只在开启时发 keydown、关闭时发 keyup，
  // 原样转发会让对方大小写状态错乱。每次都当成「按一下」发送，且不记入按下的键。
  function isMacCapsLock(e) {
    return myPlatform === 'mac' && e.code === 'CapsLock';
  }
  var lastCapsTap = 0;
  function tapCapsLock() {
    // 若这一版 Chromium 一次按键同时给了 keydown 和 keyup，只算一次
    var now = Date.now();
    if (now - lastCapsTap < 600) return;
    lastCapsTap = now;
    sendInput({ t: 'kd', code: 'CapsLock', key: 'CapsLock' });
    sendInput({ t: 'ku', code: 'CapsLock', key: 'CapsLock' });
  }

  window.addEventListener('keyup', function (e) {
    if (!capturingKeys()) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.code || e.code === 'Unidentified') return;
    if (isMacCapsLock(e)) { tapCapsLock(); return; }
    st.pressedKeys.delete(e.code);
    sendInput({ t: 'ku', code: e.code, key: e.key || '' });
    // macOS：按住 Cmd 时普通键不会触发 keyup，Cmd 抬起时补发
    if (myPlatform === 'mac' && (e.code === 'MetaLeft' || e.code === 'MetaRight')) {
      Array.from(st.pressedKeys).forEach(function (code) {
        if (MODIFIER_CODES[code]) return;
        st.pressedKeys.delete(code);
        sendInput({ t: 'ku', code: code, key: '' });
      });
    }
  }, true);

  function releaseAll() {
    var had = st.pressedKeys.size || st.pressedButtons.size;
    st.pressedKeys.clear();
    st.pressedButtons.clear();
    st.pan.vx = st.pan.vy = 0;
    if (st.ctrl && st.ctrl.readyState === 'open') sendInput({ t: 'release-all' });
    return had;
  }

  function onFocusChange(focused) {
    if (!focused) {
      releaseAll();
    } else {
      syncClipboardToPeer();
    }
  }

  window.addEventListener('blur', function () { onFocusChange(false); });
  window.addEventListener('focus', function () { onFocusChange(true); });
  document.addEventListener('visibilitychange', function () { if (document.hidden) releaseAll(); });
  if (ED && typeof ED.onWindowFocus === 'function') {
    ED.onWindowFocus(function (focused) { onFocusChange(!!focused); });
  }

  function focusStage() {
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) {
      document.activeElement.blur();
    }
  }

  // ================================================================ 工具栏

  function closeMenus() {
    var had = false;
    Array.prototype.forEach.call(document.querySelectorAll('.tb-item.open'), function (el) { el.classList.remove('open'); had = true; });
    if (had && typeof tbScheduleHide === 'function') tbScheduleHide();
  }

  function setQuality(level) {
    if (!R.isQuality(level)) return;
    st.quality = level;
    $('tb-quality-label').textContent = R.QUALITY[level].label;
    Array.prototype.forEach.call(document.querySelectorAll('[data-quality]'), function (b) {
      b.classList.toggle('selected', b.dataset.quality === level);
    });
    renderResMenu();
  }

  function applyScale() {
    var stage = $('stage');
    stage.classList.toggle('original', st.scale === 'original');
    stage.classList.toggle('fit', st.scale === 'fit');
    $('tb-scale-label').textContent = st.scale === 'fit' ? '适应窗口' : '原始大小';
    $('btn-scale').classList.toggle('active', st.scale === 'original');
    if (st.scale === 'original' && video.videoWidth) {
      var dpr = window.devicePixelRatio || 1;
      video.style.width = Math.round(video.videoWidth / dpr) + 'px';
      video.style.height = Math.round(video.videoHeight / dpr) + 'px';
    } else {
      video.style.width = '';
      video.style.height = '';
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
    renderRemoteCursor();
  }

  function setFullScreen(on) {
    try { ED.setFullScreen(!!on); } catch (e) { /* ignore */ }
    st.fullscreen = !!on;
    document.body.classList.toggle('fullscreen', st.fullscreen);
    setTimeout(syncFullScreen, 400);
  }

  function syncFullScreen() {
    if (!ED || typeof ED.isFullScreen !== 'function') return;
    ED.isFullScreen().then(function (fs) {
      st.fullscreen = !!fs;
      document.body.classList.toggle('fullscreen', st.fullscreen);
      $('btn-fullscreen').title = st.fullscreen ? '退出全屏' : '全屏';
    }).catch(function () { /* ignore */ });
  }
  window.addEventListener('resize', function () {
    renderRemoteCursor();
    clearTimer('fsSync');
    st.timers.fsSync = setTimeout(syncFullScreen, 200);
  });

  // 快捷键菜单：按被控端系统给出常用组合
  var COMBOS = {
    win: [
      { label: 'Ctrl + Alt + Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
      { label: 'Win 键（开始菜单）', keys: ['MetaLeft'] },
      { label: 'Win + D 显示桌面', keys: ['MetaLeft', 'KeyD'] },
      { label: 'Win + E 文件资源管理器', keys: ['MetaLeft', 'KeyE'] },
      { label: 'Win + L 锁定电脑', keys: ['MetaLeft', 'KeyL'] },
      { label: 'Win + R 运行', keys: ['MetaLeft', 'KeyR'] },
      { label: 'Alt + Tab 切换窗口', keys: ['AltLeft', 'Tab'] },
      { label: 'Alt + F4 关闭窗口', keys: ['AltLeft', 'F4'] },
      { label: 'Ctrl + Shift + Esc 任务管理器', keys: ['ControlLeft', 'ShiftLeft', 'Escape'] },
      { label: 'PrintScreen 截屏', keys: ['PrintScreen'] }
    ],
    mac: [
      { label: 'Cmd 键', keys: ['MetaLeft'] },
      { label: 'Cmd + Space 聚焦搜索', keys: ['MetaLeft', 'Space'] },
      { label: 'Cmd + Tab 切换应用', keys: ['MetaLeft', 'Tab'] },
      { label: 'Cmd + Q 退出应用', keys: ['MetaLeft', 'KeyQ'] },
      { label: 'Cmd + W 关闭窗口', keys: ['MetaLeft', 'KeyW'] },
      { label: 'Cmd + Option + Esc 强制退出', keys: ['MetaLeft', 'AltLeft', 'Escape'] },
      { label: 'Ctrl + Cmd + Q 锁定屏幕', keys: ['ControlLeft', 'MetaLeft', 'KeyQ'] },
      { label: 'Cmd + Shift + 3 截屏', keys: ['MetaLeft', 'ShiftLeft', 'Digit3'] },
      { label: 'Ctrl + ↑ 调度中心', keys: ['ControlLeft', 'ArrowUp'] }
    ]
  };

  function renderKeysMenu() {
    var list = $('keys-list');
    list.innerHTML = '';
    var groups = st.hostPlatform === 'win' ? ['win'] : st.hostPlatform === 'mac' ? ['mac'] : ['win', 'mac'];
    groups.forEach(function (g) {
      var title = document.createElement('div');
      title.className = 'menu-title';
      title.textContent = '发送到对方（' + R.platformLabel(g) + '）';
      list.appendChild(title);
      COMBOS[g].forEach(function (c, i) {
        var b = document.createElement('button');
        b.className = 'menu-item';
        b.dataset.combo = g + ':' + i;
        var check = document.createElement('span');
        check.className = 'check';
        b.appendChild(check);
        b.appendChild(document.createTextNode(c.label));
        list.appendChild(b);
      });
    });
  }

  function sendCombo(group, idx) {
    var c = COMBOS[group] && COMBOS[group][idx];
    if (!c) return;
    // 菜单里的组合键本来就是按对方系统写的，fromPlatform 用对方系统，主进程就不会再做 Meta/Control 互换
    if (sendCtrl({ t: 'combo', keys: c.keys.slice(), fromPlatform: group })) toast('已发送 ' + c.label.split(' ').slice(0, 5).join(' '));
  }

  var toolbar = $('toolbar-wrap');
  // 工具栏按钮不抢焦点（保持键盘转发）
  toolbar.addEventListener('mousedown', function (e) { e.preventDefault(); });

  // ---------------------------------------------------------------- 工具栏自动收起
  // 出画面约 3 秒后自动收起成顶部中间的小把手；只有鼠标在把手上停一下（或点它）才展开——
  // 不再用「窗口顶部一整条」做热区，免得操作远端顶部（标签页、地址栏、菜单栏）时工具栏老是弹出来挡住。
  // 离开工具栏 1.5 秒后再收起；下拉菜单打开期间不收起；「固定工具栏」后不自动收起（记在 localStorage）。
  var TB_FIRST_HIDE_MS = 3000;
  var TB_LEAVE_HIDE_MS = 1500;
  var TB_HANDLE_DWELL_MS = 200; // 鼠标只是快速划过把手不展开
  var TB_PIN_KEY = 'ppdesk.viewer.toolbarPinned';
  var tbHover = false;
  var tbPinned = false;
  try { tbPinned = localStorage.getItem(TB_PIN_KEY) === '1'; } catch (e) { /* ignore */ }

  function tbCollapsed() { return toolbar.classList.contains('collapsed'); }
  function tbMenuOpen() { return !!document.querySelector('.tb-item.open'); }

  function tbShow() {
    clearTimer('tbHotzone');
    toolbar.classList.remove('collapsed');
  }
  function tbHide() {
    clearTimer('tbHide');
    clearTimer('tbHotzone');
    toolbar.classList.add('collapsed');
    closeMenus();
  }
  /** 稍后自动收起（固定、菜单打开、鼠标在工具栏上时不收） */
  function tbScheduleHide(ms) {
    clearTimer('tbHide');
    if (tbPinned || st.phase !== 'streaming' || tbCollapsed()) return;
    setTimer('tbHide', function () {
      if (tbPinned || tbHover || tbMenuOpen() || st.phase !== 'streaming') return;
      tbHide();
    }, ms || TB_LEAVE_HIDE_MS);
  }
  function tbSetPinned(on) {
    tbPinned = !!on;
    try { localStorage.setItem(TB_PIN_KEY, tbPinned ? '1' : '0'); } catch (e) { /* ignore */ }
    var b = $('btn-pin');
    b.classList.toggle('active', tbPinned);
    b.setAttribute('aria-pressed', tbPinned ? 'true' : 'false');
    b.title = tbPinned ? '取消固定（工具栏会自动收起）' : '固定工具栏（不自动收起）';
    if (tbPinned) clearTimer('tbHide');
    else if (!tbHover) tbScheduleHide();
  }
  /** 进入远程画面：先完整显示，约 3 秒后收起 */
  function tbOnStreaming() {
    tbShow();
    tbScheduleHide(TB_FIRST_HIDE_MS);
  }
  tbSetPinned(tbPinned);
  (function () {
    var m = null;
    try { m = localStorage.getItem(CURSOR_MODE_KEY); } catch (e) { /* ignore */ }
    setCursorMode(R.isCursorMode(m) ? m : R.CURSOR_MODE_DEFAULT, false);
  })();

  ['toolbar', 'toolbar-handle'].forEach(function (id) {
    $(id).addEventListener('mouseenter', function () {
      tbHover = true;
      clearTimer('tbHide');
      if (id === 'toolbar-handle') {
        setTimer('tbHotzone', function () {
          if (st.phase !== 'streaming' || !tbCollapsed()) return;
          tbShow();
        }, TB_HANDLE_DWELL_MS);
      }
    });
    $(id).addEventListener('mouseleave', function () {
      tbHover = false;
      if (id === 'toolbar-handle') clearTimer('tbHotzone');
      tbScheduleHide();
    });
  });
  // 鼠标离开窗口（比如移到别的程序）：mouseleave 不一定触发，补一次
  document.addEventListener('mouseleave', function () {
    if (tbHover) { tbHover = false; tbScheduleHide(); }
  });


  toolbar.addEventListener('click', function (e) {
    var menuBtn = e.target.closest('[data-menu]');
    if (menuBtn) {
      var item = menuBtn.parentElement;
      var wasOpen = item.classList.contains('open');
      closeMenus();
      if (!wasOpen) { item.classList.add('open'); clearTimer('tbHide'); }
      return;
    }
    var q = e.target.closest('[data-quality]');
    if (q) {
      closeMenus();
      setQuality(q.dataset.quality);
      sendCtrl({ t: 'quality', level: st.quality });
      toast('画质已切换为「' + R.QUALITY[st.quality].label + '」');
      return;
    }
    var cm = e.target.closest('[data-cursor-mode]');
    if (cm) {
      closeMenus();
      if (cm.disabled) return;
      if (cm.dataset.cursorMode !== st.cursorMode) {
        setCursorMode(cm.dataset.cursorMode, true);
        toast(st.cursorMode === 'remote' ? '已改为只显示对方的指针' : '已改为显示本机指针');
      }
      return;
    }
    var rs = e.target.closest('[data-res]');
    if (rs) {
      closeMenus();
      onResMenuClick(rs.dataset.res);
      return;
    }
    var cl = e.target.closest('[data-clarity]');
    if (cl) {
      closeMenus();
      if (cl.dataset.clarity !== st.clarity) {
        setClarity(cl.dataset.clarity, true);
        toast('传输清晰度已切换为「' + R.CLARITY[st.clarity].label + '」');
      }
      return;
    }
    var d = e.target.closest('[data-display-id]');
    if (d) {
      closeMenus();
      if (String(d.dataset.displayId) !== String(st.currentDisplay)) {
        // 显示器 id 可能是数字或字符串，按 displays 列表里原始类型发回
        var target = st.displays.find(function (x) { return String(x.id) === d.dataset.displayId; });
        sendCtrl({ t: 'switch-display', id: target ? target.id : d.dataset.displayId });
        toast('正在切换显示器…', 1500);
      }
      return;
    }
    var combo = e.target.closest('[data-combo]');
    if (combo) {
      closeMenus();
      var parts = combo.dataset.combo.split(':');
      sendCombo(parts[0], Number(parts[1]));
      return;
    }
    var act = e.target.closest('[data-action]');
    if (!act) return;
    closeMenus();
    switch (act.dataset.action) {
      case 'scale':
        st.scale = st.scale === 'fit' ? 'original' : 'fit';
        applyScale();
        break;
      case 'fullscreen':
        setFullScreen(!st.fullscreen);
        break;
      case 'clip':
        setClipSync(!st.clipSync);
        toast(st.clipSync ? '剪贴板同步已开启' : '剪贴板同步已关闭');
        break;
      case 'file':
        $('file-input').click();
        break;
      case 'disconnect':
        disconnect();
        break;
      case 'collapse':
        tbHide();
        break;
      case 'expand':
        tbShow();
        break;
      case 'pin':
        tbSetPinned(!tbPinned);
        toast(tbPinned ? '工具栏已固定，不再自动收起' : '已取消固定，工具栏会自动收起', 1500);
        break;
      default:
        break;
    }
  });

  document.addEventListener('mousedown', function (e) {
    if (!e.target.closest || !e.target.closest('.tb-item')) closeMenus();
  });

  function disconnect() {
    // 先在页面里关掉连接（pc.close 会通知 TURN 服务器释放中转分配；直接关窗口不会，分配要 10 分钟后才过期，
    // 连续重连几次就会因配额用完 486）。teardown 里会先 releaseAll
    teardown();
    try { ED.close('user'); } catch (e) { /* ignore */ }
  }

  // 连接流程卡片里的按钮
  $('panel').addEventListener('click', function (e) {
    var act = e.target.closest('[data-action]');
    if (!act) return;
    if (act.dataset.action === 'close') {
      try { ED.close(st.phase === 'ended' ? 'ended' : 'user-cancel'); } catch (err) { /* ignore */ }
    } else if (act.dataset.action === 'reconnect') {
      reconnect();
    } else if (act.dataset.action === 'selfhost') {
      try { ED.openSelfHostGuide(); } catch (err) { /* ignore */ }
    }
  });

  /**
   * 重新连接：重新加载本窗口。主进程监听到 viewer 页面再次加载后，会结束旧会话、
   * 生成新的 connId 并重新发起 connect（URL 里的旧 connId 不再使用，以 getSession 为准）。
   * 如果主进程已不认识这个窗口，getSession 会失败，页面提示用户回主界面重新连接。
   */
  function reconnect() {
    $('btn-reconnect').disabled = true;
    window.location.reload();
  }

  // ================================================================ 文件发送

  var transfers = [];
  var sendingFiles = false;

  function bindFile(ch) {
    st.file = ch;
    ch.binaryType = 'arraybuffer';
    ch.onopen = st.gate.wrap(function () { pumpFiles(); });
    ch.onmessage = st.gate.wrap(function (e) {
      var msg = R.parseJson(e.data);
      if (!msg) return;
      if (msg.t === 'file-pause' || msg.t === 'file-resume') { R.setFilePaused(ch, msg.t === 'file-pause'); return; }
      if (msg.t !== 'file-done') return;
      var tf = transfers.find(function (x) { return x.id === msg.id; });
      if (!tf) return;
      if (msg.path) {
        tf.status = 'done';
        tf.path = msg.path;
        toast('「' + tf.name + '」已发送到对方');
      } else {
        tf.status = 'failed';
        tf.error = msg.error || '对方保存失败';
      }
      renderTransfer(tf);
    });
    ch.onclose = function () { failPendingTransfers('连接已断开'); };
  }

  function enqueueFiles(fileList) {
    if (st.phase !== 'streaming') return;
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    files.forEach(function (f) {
      var tf = { id: R.uuid(), file: f, name: f.name, size: f.size, sent: 0, status: 'queued', path: '', error: '', el: null };
      transfers.push(tf);
      renderTransfer(tf);
    });
    $('transfers').classList.add('show');
    pumpFiles();
  }

  async function pumpFiles() {
    if (sendingFiles) return;
    sendingFiles = true;
    try {
      for (;;) {
        var tf = transfers.find(function (x) { return x.status === 'queued'; });
        if (!tf) break;
        var ch = st.file;
        if (!ch || ch.readyState !== 'open') break;
        // DTLS 远端证书核对通过前不发文件（file 通道的 onopen 经闸门包装，核对通过后会再调一次 pumpFiles）
        if (!st.gate || !st.gate.passed) break;
        tf.status = 'sending';
        renderTransfer(tf);
        try {
          await R.sendFile(ch, tf.file, {
            id: tf.id,
            onProgress: function (sent) { tf.sent = sent; renderTransfer(tf); }
          });
          if (tf.status === 'sending') {
            tf.status = 'waiting';
            renderTransfer(tf);
          }
        } catch (e) {
          tf.status = 'failed';
          tf.error = (e && e.message) || '发送失败';
          renderTransfer(tf);
        }
        tf.file = null;
      }
    } finally {
      sendingFiles = false;
    }
  }

  function failPendingTransfers(why) {
    transfers.forEach(function (tf) {
      if (tf.status === 'queued' || tf.status === 'sending' || tf.status === 'waiting') {
        tf.status = 'failed';
        tf.error = why;
        tf.file = null;
        renderTransfer(tf);
      }
    });
  }

  function renderTransfer(tf) {
    if (!tf.el) {
      tf.el = document.createElement('div');
      tf.el.className = 'tf';
      tf.el.innerHTML = '<div class="tf-row"><span class="tf-name"></span><span class="tf-size"></span></div>' +
        '<div class="tf-bar"><span></span></div><div class="tf-status"></div>';
      tf.el.querySelector('.tf-name').textContent = tf.name;
      tf.el.querySelector('.tf-name').title = tf.name;
      tf.el.querySelector('.tf-size').textContent = R.formatBytes(tf.size);
      $('transfers-list').appendChild(tf.el);
    }
    var pct = tf.size ? Math.floor((tf.sent / tf.size) * 100) : (tf.status === 'queued' ? 0 : 100);
    if (tf.status === 'done') pct = 100;
    tf.el.className = 'tf ' + tf.status;
    tf.el.querySelector('.tf-bar span').style.width = pct + '%';
    var text;
    switch (tf.status) {
      case 'queued': text = '等待发送…'; break;
      case 'sending': text = '发送中 ' + pct + '%（' + R.formatBytes(tf.sent) + ' / ' + R.formatBytes(tf.size) + '）'; break;
      case 'waiting': text = '等待对方保存…'; break;
      case 'done': text = '已保存到对方：' + tf.path; break;
      case 'failed': text = '失败：' + tf.error; break;
      default: text = '';
    }
    var s = tf.el.querySelector('.tf-status');
    s.textContent = text;
    s.title = text;
  }

  $('transfers-clear').addEventListener('click', function () {
    transfers = transfers.filter(function (tf) {
      if (tf.status === 'done' || tf.status === 'failed') {
        if (tf.el && tf.el.parentNode) tf.el.parentNode.removeChild(tf.el);
        return false;
      }
      return true;
    });
    if (!transfers.length) $('transfers').classList.remove('show');
  });

  $('file-input').addEventListener('change', function (e) {
    enqueueFiles(e.target.files);
    e.target.value = '';
  });

  // 拖拽发送
  var dragDepth = 0;
  function hasFiles(e) {
    var types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.prototype.indexOf.call(types, 'Files') >= 0;
  }
  window.addEventListener('dragenter', function (e) {
    e.preventDefault();
    if (st.phase !== 'streaming' || !hasFiles(e)) return;
    dragDepth++;
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragover', function (e) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = st.phase === 'streaming' ? 'copy' : 'none';
  });
  window.addEventListener('dragleave', function (e) {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('dragging');
  });
  window.addEventListener('drop', function (e) {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (st.phase !== 'streaming' || !e.dataTransfer) return;
    var files = [];
    var skippedDir = false;
    var items = e.dataTransfer.items;
    var list = e.dataTransfer.files;
    for (var i = 0; i < list.length; i++) {
      var entry = items && items[i] && items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) { skippedDir = true; continue; }
      files.push(list[i]);
    }
    if (skippedDir) toast('暂不支持发送文件夹，请压缩后再发送');
    if (!st.file || st.file.readyState !== 'open') { toast('文件通道尚未就绪，请稍后再试'); return; }
    enqueueFiles(files);
  });

  // ================================================================ 信令

  function onSignal(data) {
    if (!data || typeof data !== 'object') return;
    switch (data.kind) {
      case 'challenge':
        if (st.phase === 'connecting' || st.phase === 'auth' || (st.phase === 'waiting' && st.autoAuth)) onChallenge(data);
        break;
      case 'auth-result':
        // 用保存的密码自动认证时 viewer 停在「等待」页
        if (st.phase === 'auth' || st.phase === 'connecting' || (st.phase === 'waiting' && st.autoAuth)) onAuthResult(data);
        break;
      case 'offer':
        onOffer(data).catch(function (e) { console.error(e); });
        break;
      case 'ice':
        onRemoteIce(data.candidate);
        break;
      case 'connect-error':
        end(data.reason || 'offline', { fromPeer: true, detail: typeof data.message === 'string' ? data.message.slice(0, 300) : '' });
        break;
      case 'bye':
        end(data.reason || 'peer-closed', { fromPeer: true });
        break;
      case 'toast':
        if (data.msg) toast(String(data.msg), 4000);
        break;
      default:
        break;
    }
  }

  // ================================================================ 启动

  function init() {
    Array.prototype.forEach.call(document.querySelectorAll('.peer-id-text'), function (el) {
      el.textContent = R.formatId(st.peerId);
    });
    $('tb-peer-name').textContent = R.formatId(st.peerId);
    setPhase('connecting');
    setClipSync(true);
    setQuality('balanced');
    renderKeysMenu();
    renderDisplays();
    renderResMenu();
    refreshSubmit();

    if (!ED) {
      end('session-missing', { fromPeer: true, detail: '窗口缺少 ppdesk 接口。' });
      return;
    }
    // 先订阅信令，避免 challenge 在 getSession 返回前到达而丢失
    ED.onSignal(onSignal);
    updateTitle('正在连接');
    setTimer('connect', function () { if (st.phase === 'connecting') end('timeout'); }, CONNECT_TIMEOUT);

    st.sessionPromise = Promise.resolve().then(function () { return ED.getSession(); }).then(function (s) {
      if (!s || !s.connId) throw new Error('no session');
      st.session = s;
      if (s.peerId) st.peerId = String(s.peerId);
      if (s.peerName && !st.hostName) st.hostName = String(s.peerName);
      if (R.isQuality(s.defaultQuality)) setQuality(s.defaultQuality);
      loadClarity();
      Array.prototype.forEach.call(document.querySelectorAll('.peer-id-text'), function (el) {
        el.textContent = R.formatId(st.peerId);
      });
      $('tb-peer-name').textContent = peerLabel();
      updateTitle(st.phase === 'connecting' ? '正在连接' : '');
      return s;
    }).catch(function (e) {
      console.error('[viewer] getSession 失败', e);
      end('session-missing', { fromPeer: true });
      return null;
    });
    syncFullScreen();
  }

  // 关窗口（标题栏关闭 / 断开确认 / 退出程序）、重新连接（reload）时：先在页面里关掉连接，让 TURN 中转分配立即释放
  window.addEventListener('beforeunload', function () { if (st.pc) teardown(); });

  init();
})();
