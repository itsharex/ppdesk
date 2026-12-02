'use strict';
// SDP 指纹解析一致性实测（Electron / Chromium）。
//
// 背景：会话安全依赖 fmac = HMAC(K, 'fp|role|' + auth.sdpFingerprints(sdp))。auth.js 用 JS 正则
// （^/$ 以 \n、\r、U+2028、U+2029 为行界，\s 不含 U+0085）提取 DTLS 指纹；真正决定 DTLS 跟谁握手的
// 是 Chromium 的 SDP 解析器。两边理解不一致时，信令中间人可能构造出「JS 只看到合法指纹、
// Chromium 实际用中间人指纹」的 SDP（Rust 版 3aa1588 就是这个问题）。
//
// 本脚本在隐藏窗口里建真实的 RTCPeerConnection：受害端 + 合法对端 + 中间人（各用自己的证书），
// 对两种方向（被控端收 answer、控制端收 offer）把中间人的 SDP 按各种构造改写，检查：
//   1) auth.sdpFingerprints(伪造) 是否等于合法对端 SDP 的集合（即 fmac 校验能否通过）；
//   2) Chromium setRemoteDescription 是否接受、remoteDescription 里解析出的指纹是哪条；
//   3) fmac 能通过且被接受的构造，再真的跑 ICE + DTLS，看受害端是否和中间人连上。
// 修复后（fix/sdp-fingerprint）还检查新加的三层：主进程严格检查 auth.verifySignedSdp、渲染进程解析后指纹核对
// R.remoteFingerprintsOk、连接后 getStats 证书核对 auth.dtlsCertMatches（与 host.js / viewer.js 用同一套函数）。
// 任何构造「严格检查放行却与中间人握手」或「三层都放行却与中间人握手」即判定可利用，退出码 1；
// 只校验 fmac 的旧逻辑下可利用的构造另行列出（新检查已挡住，不算失败）；
// 基线不成立（不改指纹的中间人连不上、只放合法指纹却连上了、与中间人握手时证书核对没拒绝、
// 正常连接被任何一层误拒）退出码 3；未发现可利用构造退出码 0。
//
// 实测结论（Electron 45.6.0 / Chromium 156.0.8078.114，2026-12-02）：不可利用。
// Chromium 只按 \n 分行、去掉行尾一个 \r；a=fingerprint 必须恰好是「算法 空格 XX:XX:..」，
// 行内多余字符（U+0085/NUL/NBSP/Tab/多空格/多余字段/尾随冒号/无冒号 hex 等）一律整份 SDP 拒绝。
// 它认的指纹行全是 JS 正则也认的行（JS 的行界是 Chromium 行界的超集），所以藏不住中间人指纹；
// 一个段里多条指纹 Chromium 取最后一条、媒体级覆盖会话级，但都在 JS 集合里，fmac 不会通过。
// Rust 版同款构造（E\u0085 + 'a=x-pad:1\ra=fingerprint:L'）fmac 能过，但 Chromium 直接拒绝该 SDP。
//
// 用法：npm run test:security（= electron test/security/sdp-fingerprint/run.js），加 --json 输出明细
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('disable-gpu');
// 每个构造都新建 3 个 PeerConnection，关掉的要靠 GC 才释放（Chromium 上限 500 个）
app.commandLine.appendSwitch('js-flags', '--expose-gc');
// 同机两端互连：不用 mDNS 隐藏本机地址，直接用 host 候选
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.dock && app.dock.hide();

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false },
  });
  const timer = setTimeout(() => {
    console.error('超时');
    app.exit(2);
  }, 10 * 60 * 1000);
  ipcMain.on('log', (_e, s) => console.log(s));
  ipcMain.on('done', (_e, res) => {
    clearTimeout(timer);
    if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    const bad = res.rows.filter((r) => r.exploitable || r.bypassGuard);
    const old = res.rows.filter((r) => r.exploitableOld);
    const s = res.sanity;
    const n = s.normal || {};
    const sane = s.evilConnects && !s.legitConnects && s.evilCertRejected && n.connected && n.guardOk && n.renderOk && n.certOk;
    console.log('\n==== 结论 ====');
    console.log('Chromium', process.versions.chrome, '/ Electron', process.versions.electron);
    console.log('构造总数', res.rows.length, '，fmac 能通过且 Chromium 接受的', res.rows.filter((r) => r.macOk && r.accepted).length,
      '，严格检查（auth.verifySignedSdp）放行的', res.rows.filter((r) => r.guardOk).length);
    console.log('基线：中间人不改指纹时 DTLS 连上 =', s.evilConnects, '；只放合法指纹时连上 =', s.legitConnects,
      '；与中间人握手时证书核对拒绝 =', s.evilCertRejected);
    console.log('正常连接（不误拒）：', JSON.stringify(n));
    if (old.length) console.log('旧代码（只校验 fmac）可利用、新检查已挡住：' + old.map((r) => r.dir + '/' + r.name).join('; '));
    console.log(bad.length ? '可利用的构造：' + bad.map((r) => r.dir + '/' + r.name).join('; ') : '未发现可利用的构造');
    app.exit(bad.length ? 1 : sane ? 0 : 3);
  });
  win.webContents.on('console-message', (e, _level, message) => {
    const m = (e && e.message) || message;
    if (m) console.log('[page]', m);
  });
  win.loadFile(path.join(__dirname, 'page.html'));
});
