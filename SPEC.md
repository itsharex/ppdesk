# PP远程 PPDesk — 设计规格（所有实现必须遵守本文件）

类似「UU远程」的跨平台远程桌面工具，支持 macOS 与 Windows。原创名称与界面，不使用网易/UU 的名字、Logo、素材。

## 1. 总体架构

```
控制端 Electron ──┐                         ┌── 被控端 Electron
  viewer 窗口      │  WebSocket(JSON) 信令    │   host 隐藏窗口
  (RTCPeerConnection)──── server/ (Node+ws) ───(RTCPeerConnection)
        ◀═══════════ WebRTC 点对点：视频轨 + DataChannel(输入/控制/文件) ═══════════▶
```

- 技术栈：Electron 45（纯 JS，CommonJS，无打包器、无 TypeScript、无前端框架），`@nut-tree-fork/nut-js` 注入鼠标键盘，`ws` 作信令服务器。
- 信令连接放在**主进程**（Node 22 自带全局 `WebSocket`，直接用它，不用 ws 包），主进程是消息路由中心；WebRTC 只在渲染进程（viewer 窗口 / host 窗口）里跑。
- 服务器**不知道验证码**：验证在被控端用 SPAKE2 口令认证完成，协商出的会话密钥再绑定双方 DTLS 指纹（见第 4 节），服务器或网络中间人无法离线穷举验证码，也无法在认证后替换 offer/answer 劫持会话。

## 2. 目录结构（谁负责哪些文件）

```
ppdesk/
  package.json              # Electron 应用（已建好，别删依赖）
  SPEC.md
  README.md                 # 集成阶段写
  server/                   # 【服务端 agent】
    package.json  index.js  lib/*.js  test/*.test.js  Dockerfile
  (渲染进程不能 require，两端共享的常量直接写在各自文件里)
  src/main/                 # 【主进程 agent】
    main.js  signaling.js  store.js  session-manager.js  input.js  keymap.js  displays.js  tray.js
    overlay-logic.js（悬浮条形态 / 位置纯函数）  overlay-window.js（悬浮条窗口）  tray-state.js（托盘「远控中」纯函数）
  src/preload/              # 【主进程 agent】
    app-preload.js  viewer-preload.js  host-preload.js  overlay-preload.js
  src/renderer/app/         # 【主界面 agent】主窗口：index.html app.css app.js
  src/renderer/viewer/      # 【远控会话 agent】控制端窗口：viewer.html viewer.css viewer.js
  src/renderer/host/        # 【远控会话 agent】被控端隐藏窗口：host.html host.js
  src/renderer/overlay/     # 【远控会话 agent】被控端悬浮条：overlay.html overlay.css overlay.js
  src/renderer/common/      # 【远控会话 agent】rtc-common.js（两端共享的 DataChannel 消息编解码、ICE 处理、文件分片），以 <script> 引入，挂到 window.EDRtc
  src/renderer/assets/      # 【主界面 agent】图标 SVG
  deploy/                   # 服务端部署：docker-compose.yml（signal + caddy wss + coturn）、coturn 配置模板、.env.example、check.mjs 自检
  build/                    # 【集成 agent】icon、entitlements.mac.plist
  test/                     # 【集成 agent】e2e
```

渲染进程全部 `contextIsolation: true, nodeIntegration: false, sandbox: true`，只能通过 preload 暴露的 `window.ppdesk` 访问能力。CSP：`default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; style-src 'self' 'unsafe-inline'`.

## 3. 环境变量（测试与部署用）

| 变量 | 作用 |
|---|---|
| `PPDESK_SERVER` | 信令地址，默认 `wss://desk.prompt2app.dev`（官方中心服务器，香港；设置里也能改，环境变量优先） |
| `PPDESK_USER_DATA` | 覆盖 userData 目录；设置后**不加单实例锁**，用于同机跑两个实例 |
| `PPDESK_FAKE_SCREEN=1` | host 不抓真实屏幕，改用 1280x720 canvas 动画流（显示时间戳和移动方块），displays 返回一个假显示器 `{id:'fake-1',name:'Fake Display',width:1280,height:720,primary:true}` |
| `PPDESK_FAKE_SCREEN_MODE` | 假屏幕内容：`anim`（默认）/ `desktop`（静止桌面 + 可拖动窗口、可打字，只在内容变化时出新帧，光标不画进画面，模拟 Windows 抓屏不带光标）/ `desktop-cursor`（同上但光标画进画面）。排查帧率问题用 |
| `PPDESK_FAKE_RESOLUTION` | 分辨率用 mock：`1`（假显示器 fake-1 有一组常见分辨率，修改会真的改变假屏幕尺寸，用来测抓屏自动适配；「系统」当前分辨率存在 `<userData>/fake-resolution.json`，每次修改/恢复追加一行到 `<userData>/resolution-log.jsonl`）/ `rdp`（模拟远程桌面会话）/ `unsupported`。不设时假屏幕不支持修改分辨率 |
| `PPDESK_FAKE_INPUT=1` | 输入不调用 nut-js，改为逐行追加 JSON 到 `<userData>/input-log.jsonl` |
| `PPDESK_AUTO_ACCEPT=1` | 测试用：requireConfirm 时自动同意 |
| `PPDESK_SHOW_HOST=1` | host 窗口可见（调试） |
| `PPDESK_DOWNLOAD_DIR` | 覆盖接收文件的保存目录（默认系统「下载」目录），e2e 测试用 |

`PPDESK_FAKE_SCREEN`、`PPDESK_FAKE_SCREEN_MODE`、`PPDESK_FAKE_RESOLUTION`、`PPDESK_FAKE_INPUT`、`PPDESK_AUTO_ACCEPT`、`PPDESK_SHOW_HOST`、`PPDESK_DOWNLOAD_DIR` 只在开发构建（`app.isPackaged === false`）生效，正式安装包里忽略。`PPDESK_SERVER` 生效时界面会标明「由环境变量锁定」。

服务端：`PORT`（默认 7788）、`HOST`（默认 0.0.0.0）、`DATA_FILE`（默认 `./data/devices.json`）、`TRUST_PROXY=1`（只在直连方是回环/私网地址时读 `X-Forwarded-For` 的**最后一个**地址）、`NEW_ID_PER_IP_PER_HOUR`（默认 20）、`MAX_CONN_PER_IP`（默认 200）、`MAX_CONNECTIONS`（默认 20000）、`DEVICE_TTL_DAYS`（默认 180，超过这么久没上线的设备记录被清理）、`ICE_SERVERS`（JSON 数组，**默认空**；不再默认 Google STUN，中国大陆不可达）。TURN：
- 地址：`TURN_HOST=域名` 自动生成 `turn:H:3478?transport=udp`、`turn:H:3478?transport=tcp`、`turns:H:443?transport=tcp`（`TURN_PORT` 默认 3478，`TURNS_PORT` 默认 443，设 0 不生成 turns:）；或 `TURN_URL`（逗号分隔，原样使用，优先于 TURN_HOST）。配置了 TURN 时自动在 iceServers 里加同主机同端口的 `stun:` 地址（已存在则不重复）。
- 凭证：`TURN_SECRET`（coturn `use-auth-secret` / `static-auth-secret`，TURN REST API）时按设备签发临时凭证：`username = 过期时间戳(秒):deviceId`、`credential = base64(HMAC-SHA1(secret, username))`，有效期 `TURN_TTL` 秒（默认 86400，最小 600）；否则 `TURN_USER`/`TURN_PASS` 静态凭证原样下发（兼容旧配置）。两者都设时以 TURN_SECRET 为准并打印警告。

## 4. 信令协议（WebSocket，JSON 文本帧，单条 ≤ 64KB）

### 客户端 → 服务器
| type | 字段 | 说明 |
|---|---|---|
| `register` | `deviceId?`, `deviceKey?`, `name`, `platform`('mac'\|'win'\|'linux'), `version` | 首次不带 id/key；服务器分配 9 位数字 ID（首位非 0，不重复）和 32 字节随机 deviceKey(hex)。之后带上，服务器校验 sha256(key) 与存档一致才认这个 ID；不一致或不存在 → 分配新 ID。同一 ID 新连接上线时踢掉旧连接（给旧连接发 `kicked` 后关闭）。 |
| `connect` | `targetId`, `connId` | 控制端请求。connId 由控制端生成（uuid）。服务器检查目标在线；建立会话记录 `{connId, a: 控制端id, b: 被控端id}`，转发 `incoming` 给被控端。每个控制端同时最多 5 个未完成会话（已建立的不算）、最多 20 个会话（超出 reason `'too-many-sessions'`）；每 IP 每分钟最多 30 次 connect。 |
| `session-active` | `connId` | 被控端验证通过后发送，服务器把会话标记为「已建立」（只认被控端 b 发的）。 |
| `signal` | `connId`, `data` | 只有该 connId 的两端可以互发，服务器原样转发给另一端（`{type:'signal', connId, from, data}`）。 |
| `bye` | `connId`, `reason?` | 结束会话，转发 `{type:'bye', connId, from, reason}` 给另一端并删除会话。 |
| `presence` | `ids: string[]`(≤200) | 查询在线状态 |
| `rename` | `name` | 修改设备名 |
| `ping` | — | 应用层心跳，回 `pong` |
| `ice-refresh` | — | 续期 TURN 临时凭证，回 `ice-servers`；每连接每分钟最多 1 次（超出回 `error`） |

### 服务器 → 客户端
| type | 字段 |
|---|---|
| `registered` | `deviceId`, `deviceKey`, `iceServers`, `iceTtl?`（TURN_SECRET 临时凭证的有效秒数；静态凭证时不带） |
| `ice-servers` | `iceServers`, `iceTtl?`（对 `ice-refresh` 的回复，内容同 registered） |
| `incoming` | `connId`, `from`(控制端 ID), `fromName`, `fromPlatform` |
| `connect-error` | `connId`, `reason`: `'offline'\|'self'\|'rate-limited'\|'invalid'\|'too-many-sessions'\|'server-full'`，可选 `message`（服务器给用户的提示文字，客户端原样显示）。`server-full`：整台服务器同时进行的会话数达到 `MAX_TOTAL_SESSIONS`（公共服务器用来控制中转流量费，默认 0 不限） |
| `signal` / `bye` | 如上 |
| `presence` | `online: {[id]: boolean}` |
| `kicked` | — |
| `pong` | — |
| `error` | `message` |

客户端保存最近一次下发的 iceServers，会话发起时（viewer/host `getSession`）取当前值；带 `iceTtl` 时在有效期过半时发 `ice-refresh` 续期（最短 60s 后），重连重新 register 也会拿到新凭证。

任一端 WebSocket 断开 → 服务器对其**未建立**的会话立即给另一端发 `bye`（reason `'peer-offline'`）；**已建立**的会话（WebRTC 点对点，不依赖信令）保留 30 秒宽限期，期间同一 ID 重新注册就继续，否则再发 `bye`。被踢（kicked）时立即发。服务器 30s 一次 ws ping，60s 无响应断开。客户端信令断开时只结束未建立的会话，进行中的远控保留；离线期间没发出去的 `bye` 在重新注册后补发。

服务器防滥用：每 IP 每小时最多分配 `NEW_ID_PER_IP_PER_HOUR` 个新 ID；每个连接最多 register 3 次；每连接消息令牌桶（50 条/秒，突发 200，超出断开 4008）；presence 每连接每分钟 30 次；单 IP 并发连接 / 全局连接数上限（超出关闭 1013）。

### 端到端 signal.data（经服务器转发，服务器不解析）

认证用 SPAKE2（`src/main/auth.js`，乘法群 RFC 3526 group 14，M/N 由固定标签哈希到 q 阶子群）。口令标量 `w = SHA-512('PPDesk-pw|' + type + '|' + 规整后的码) mod q`；临时码（type `temp`）去空白并转大写，固定密码（type `fixed`）**区分大小写**。会话密钥 `K = SHA-256('PPDesk-SPAKE2-v1'|type|nonce|被控端ID|控制端ID|X|Y|Z|w)`。所有计算都在主进程，渲染进程拿不到 K。

被控端收到 `incoming` 后：
1. 若「允许他人远程协助」关闭 → 发 `{kind:'auth-result', ok:false, reason:'disabled'}` 并 bye。被控端处于锁定中 → reason `'locked'`；进行中会话已满 3 个 → `'busy'`。同一控制端 ID 最多 2 个待验证会话（再来新的就结束最早的）；待验证会话总数满 10 个时淘汰最早的、还没提交过验证码的会话。待验证会话 2 分钟超时。
2. 否则对每种当前可用的验证方式各生成 `Y = g^y·N^w`，发 `{kind:'challenge', nonce: 16字节hex, ys:{temp?: hex, fixed?: hex}, hostName, hostPlatform}`（群元素为 512 位 hex）。
3. 控制端用户输入验证码后，主进程对 `ys` 里每种方式算 `X = g^x·M^w`、`Z = (Y/N^w)^x`、K，发 `{kind:'auth', xs:{type: hex}, tags:{type: HMAC(K,'viewer-confirm')}}`。
4. 被控端对每种方式算 `Z = (X/M^w)^y`、K 并校验 tag（`timingSafeEqual`，同时校验群元素在子群内）。失败 → `{kind:'auth-result', ok:false, reason:'bad-code', remaining}`，同一 connId 最多试 5 次；同一控制端 ID 10 分钟内失败 10 次则拒绝该 ID 10 分钟；**不论对方 ID**，10 分钟内累计失败 20 次则暂停接受所有连接 10 分钟（reason `'locked'`，主界面提示），锁定时结束相应的待验证会话。失败时**生成新 nonce 和新 Y** 重发 challenge。发出 challenge 后验证码被刷新或验证方式被改，旧码作废。
5. 若开启 requireConfirm → 被控端弹系统对话框「设备 XXX 请求远程控制本机，是否允许？」（30 秒超时拒绝，reason `'rejected'`）。确认返回后再检查一次「允许远程协助」。
6. 成功 → `{kind:'auth-result', ok:true, via: type, matched: type, confirm: HMAC(K,'host-confirm')}`（`matched` 0.1.10 起，同 `via`；控制端据此只「记住」固定密码，见 docs/protocol.md），并向服务器发 `session-active`。控制端主进程校验 confirm，不通过 → bye（reason `'insecure'`）。被控端主进程创建 host 窗口，host 窗口创建 RTCPeerConnection、加视频轨、建 DataChannel，发 `{kind:'offer', sdp}`；**被控端主进程附加 `fmac = HMAC(K, 'fp|offer|' + SDP 中排序后的 DTLS 指纹)`**，控制端主进程校验通过才交给 viewer；控制端回 `{kind:'answer', sdp}`，同样由控制端主进程附加 `fmac`（role `answer`），被控端主进程校验。任一方校验失败 → bye（reason `'insecure'`）。**纵深防御**（防「fmac 提取指纹的规则」与「WebRTC 解析 SDP 的规则」不一致被利用）：① 收到的 offer/answer 先过 `auth.inspectSdp` 严格检查——只允许可打印 ASCII、每行以 `\n` 或 `\r\n` 结尾（孤立 `\r`、U+2028/2029/0085 等一律拒绝）、指纹行必须严格是 `a=fingerprint:<sha-*> <XX:..>`，严格解析出的指纹集合必须与 fmac 覆盖的集合完全一致，`sdp` 只接受字符串；每个会话只认第一份 offer/answer；② 渲染进程 `setRemoteDescription` 后，Chromium 实际解析出的指纹（`remoteDescription.sdp`）必须都在主进程随信令给出的认证集合 `fps` 里；③ `connectionState=connected` 后渲染进程用 getStats 读 DTLS 远端证书（transport.remoteCertificateId），经 `session:verifyDtls` 交主进程核对（`auth.dtlsCertMatches`）。核对通过前：双方渲染进程对方发来的 ctrl / input / file 消息排队不处理、控制端不显示画面也不发任何消息，主进程拒绝注入键鼠、写文件、改分辨率、读写剪贴板、读光标、显示悬浮条；任一层失败 → bye（reason `'insecure'`）。核对在 connected 后 1~2ms 完成，首帧耗时不变；被控端视频不在编码层拦（静止画面会等不到首帧），核对实际总是先于首帧（首帧在 connected 后约 50ms 以上）。双方 `{kind:'ice', candidate}`（candidate 为 `RTCIceCandidate.toJSON()`）。
7. 渲染进程只能发：viewer `answer/ice/hangup`，host `offer/ice/hangup`；`challenge/auth/auth-result` 只由主进程生成。认证通过前，控制端主进程只把 challenge/auth-result 交给 viewer。
8. 任一方结束发服务器 `bye`。控制端在验证阶段放弃时发 `{kind:'hangup'}`，被控端立即释放待验证名额。**结束时先在页面里 `pc.close()` 再关窗口**（直接销毁窗口时 TURN 中转分配不会释放，要等 coturn 10 分钟后过期，配额小时连续重连就 486）：控制端「断开」先 teardown 再关窗口，窗口关闭 / 重新加载时 `beforeunload` 里 teardown；被控端主进程 `_endHost` 先给 host 页面发本地事件 `{kind:'bye'}`，页面关掉连接后回 `session:tornDown`（`ppdesk.tornDown()`），主进程收到或最多等 500ms 再销毁窗口（期间页面角色已注销，其它 IPC 一律不执行）。关闭「允许他人远程协助」会立即结束所有被控会话（进行中的 reason `'host-disabled'`）。会话结束后若 `refreshAfterSession` 则被控端刷新临时码。

## 5. DataChannel

host 创建三个通道：
- `ctrl`（ordered, reliable）：JSON 文本消息
- `file`（ordered, reliable）：文件传输，JSON 头 + ArrayBuffer 分片（16KB），`bufferedAmount` 超过 1MB 时等待 `bufferedamountlow`
- `input`（unordered, maxRetransmits:0）：只走没按着鼠标键时的 `mm`。ctrl 是可靠有序的，弱网丢一个包会堵住后面所有消息（实测 RTT 200ms、丢包时 ctrl ping p90/最大 比 p50 多 200~500ms），移动丢了无所谓、下一次就是新位置。控制端停下 120ms 后经 ctrl 再可靠地发一次最后位置；按下/抬起鼠标键前、拖动中的移动都走 ctrl。旧版 host 没有这个通道，控制端全走 ctrl；旧版控制端不认识它，忽略即可

`ctrl` 消息（字段名都短）：
| 方向 | 消息 |
|---|---|
| C→H | `{t:'mm', x, y, q?}` 鼠标移动，x/y 为相对当前显示器的 0..1 浮点；q 为递增序号（ctrl 和 input 两条通道共用），host 丢掉序号比已处理的小的（迟到的旧位置）。旧版控制端不带 q |
| C→H | `{t:'md', b, n?}` / `{t:'mu', b}` 按下/抬起，b: 0 左 1 中 2 右；n 为连击次数（`MouseEvent.detail`，2/3），mac 被控端据此注入 clickState=2 的点击才能识别双击 |
| C→H | `{t:'wh', dx, dy}` 滚轮（像素，原始 deltaY 方向） |
| C→H | `{t:'kd', code, key}` / `{t:'ku', code, key}` 用 `KeyboardEvent.code` |
| C→H | `{t:'combo', keys:['ControlLeft','AltLeft','Delete']}` 组合键（Windows 下 Ctrl+Alt+Del 无法注入，忽略并回 `{t:'toast', msg}`） |
| C→H | `{t:'clip', text}` 推送剪贴板文本到被控端（序列化后 ≤ 200KB，见下） |
| C→H | `{t:'switch-display', id}` |
| C→H | `{t:'quality', level:'smooth'\|'balanced'\|'hd'}` → host 调整 maxBitrate/maxFramerate/scaleResolutionDownBy |
| C→H | `{t:'release-all'}` 失焦时释放所有按下的键和鼠标键 |
| C→H | `{t:'clarity', v:'auto'\|'orig'\|'1080'\|'720'}` 传输清晰度（只改编码尺寸，见下「分辨率」） |
| C→H | `{t:'res-get'}` 重新读分辨率列表；`{t:'res-set', w, h}` 修改对方当前显示器的系统分辨率（必须是 res-list 里的档）；`{t:'res-reset'}` 立即恢复原分辨率 |
| H→C | `{t:'res-list', loading:true}` ctrl 打开时立即发（表示支持分辨率功能、正在读取）；随后 `{t:'res-list', displayId, supported, reason, msg, modes:[{w,h,cur,rec}], current:{w,h}, original:{w,h}\|null, busy}`，切换显示器、分辨率变化后重发。reason：`rdp` / `unsupported` / `no-device` / `error`；`original` 不为空表示本机分辨率被（某个会话）改过 |
| H→C | `{t:'res-result', ok, reset, w, h, reason, msg}` 修改 / 恢复的结果；reason：`busy` / `bad-mode` / `failed` / `rdp` / `unsupported` / `no-device` |
| H→C | `{t:'displays', list:[{id,name,width,height,primary}], current}` 连接建立后和切换后发送 |
| H→C | `{t:'clip', text}` 被控端剪贴板变化（host 每 1s 轮询主进程，变化才发）。DataChannel 单条消息上限是 SCTP maxMessageSize（Chromium 256KB），剪贴板按 JSON 序列化后的 UTF-8 字节限制在 200KB，超出不同步并 toast 提示；发送成功后才记为已同步 |
| H→C | `{t:'toast', msg}` |
| H→C | `{t:'abr', auto, bitrate, ceiling, loss, rtt}` 弱网自适应码率状态变化时发送：`auto` 为 bitrate < ceiling（档位上限），viewer 统计栏显示「自动降码率」，悬停显示丢包率/RTT |
| H→C | `{t:'cur', x, y, s?}` / `{t:'cur', hide:true}` 被控端本机光标在当前显示器上的位置（0..1），host 每 33ms 查一次主进程（`screen.getCursorScreenPoint`），位置或形状变化才发；不在当前显示器上发 hide。`s` 为指针形状，只在变化时带：`arrow` / `text` / `hand` / `wait` / `progress` / `crosshair` / `move` / `ew-resize` / `ns-resize` / `nwse-resize` / `nesw-resize` / `not-allowed` / `help` / `none`（目前只有 Windows host 能取到：常驻 PowerShell 子进程调 GetCursorInfo，见 `src/main/cursor-shape.js`）。对方自己移动鼠标时由控制端画出来（见第 9 节） |
| H→C | `{t:'res-auto', level, w, h}` 编码跟不上时被控端临时降了编码分辨率（level 1–3，w×h 为当前编码尺寸）/ 恢复（level 0）时发送，viewer 统计栏显示「临时降清晰度」并 toast 一次；旧版控制端忽略（见下文「编码与最后才降分辨率」） |
| H→C | `{t:'cur-caps', inFrame}` ctrl 打开时发：抓屏画面里是否带系统指针。Electron 的抓屏一定带（Chromium 把指针画进画面，关不掉），只有假屏幕 desktop 模式为 false；旧版 host 不发，控制端按 true 处理 |
| 双向 | `{t:'ping', ts}` / `{t:'pong', ts}` 测延迟，2s 一次 |

`file` 通道：`{t:'file-start', id, name, size}` → 若干 ArrayBuffer → `{t:'file-end', id}`；接收方把分片攒到约 1MB 再写盘，待写入超过 8MB 时回 `{t:'file-pause'}`，降到 2MB 以下回 `{t:'file-resume'}`，发送方据此暂停/继续；接收方存到「下载」目录（重名自动加 (1)），完成后回 `{t:'file-done', id, path}`（在 ctrl 通道回也可以，统一走 file 通道的 JSON 文本消息）。控制端可把文件拖进 viewer 窗口或点工具栏「发送文件」发给被控端。本期只做 控制端 → 被控端。

### 弱网自适应码率（host）
host 每 2s 读 `getStats` 的视频 `outbound-rtp.packetsSent` 与 `remote-inbound-rtp.packetsLost / roundTripTime`，按两次采样差值算丢包率（发包 < 20 个不判断），在用户所选画质档位的 `maxBitrate` 之下调整编码器 `maxBitrate`：丢包 > 5% 立即降 30%（下限 max(300 Kbps, 档位 10%)）；丢包 < 1% 持续 10s 后每 2s 回升档位上限的 10%，直到上限；1%~5% 保持并重新计时。用户切换画质档位时从新档位上限重新开始；切换显示器保留当前自适应码率。纯逻辑在 `rtc-common.js`（`computeLossRate` / `createAbrState` / `abrStep`），有单元测试。

### 编码与最后才降分辨率（host，0.1.9）
- 编码器：host 在 offer 前对视频 transceiver `setCodecPreferences`，顺序 AV1 > VP8 > 其余（`rtc-common` `VIDEO_CODEC_PREFERENCE` / `orderCodecs`）。对方不支持 AV1（如 Rust 版控制端只有 H.264 / VP8）时自动协商到 VP8。gwin 实测（4 核无 GPU，1080p，均衡档 5 Mbps）：中速滚动 VP8 只有约 6fps（滚动内容预测不好，QP 到顶每帧仍 40–60KB，被码率卡住），AV1 约 34fps、码率 1.5 Mbps；带宽正常时快速滚动 AV1 1080p 每帧 49–56ms、17–19fps（每秒编码约 950ms，CPU 满），这时退回 VP8 并降一级分辨率。
- 每秒一次（host `perfTick`）读 `outbound-rtp` / `media-source` / 选中候选对，算采集帧率、编码帧率、平均 QP、每帧编码耗时、每帧大小（`videoRates`）和目标码率，按下面几步处理（代码里先判断第 1 步，再判断第 2 步）：
  0. **带宽估计暴跌**（`bweDropped`：目标码率不到最近 8 秒最高值的 1/4，起滚瞬间常见 5 Mbps → 32 Kbps）：这几秒不降分辨率、不换编码器、也不升分辨率（都要出关键帧，最没带宽时连发大帧只会排队更久），日志记一次。持续的低带宽（最近 8 秒都低）不算，照常处理。
  1. **AV1 太慢退回 VP8**（`codecFallbackStep`）：AV1 每帧编码 > 50ms、**且每秒编码耗时（每帧耗时 × 编码帧率）≥ 700ms**（CPU 真的满了；带宽崩时 libaom 每帧 86–142ms 但一秒 1 帧，CPU 很闲，不算），画面在变（采集 ≥ 15fps），连续 3 秒 → `setParameters` 把 `encodings[0].codec` 换成已协商的 VP8（不重新协商），**同时降一级分辨率**（`autoResFallbackLevel` / `autoResAt`，已降过则保持；编码器和画质参数一次 setParameters 设下去，只出一个关键帧）。一秒没出帧时计数不变；计数期间不单独降分辨率。gwin 实测：AV1 1080p 快速滚动每帧 54ms、18fps；AV1 降到 900p 每帧仍 50–55ms（省不了 CPU）；VP8 1080p 被码率卡在 6–8fps，VP8 900p 16–30fps。**退回不是永久的**（`codecRetryStep`）：60 秒后画面平静 5 秒时再换回 AV1，又退回时间隔翻倍（最多 10 分钟；AV1 撑过 10 分钟再退回则从 60 秒重新算）。
     各档优先的编码器（`tierCodec`）：流畅档 VP8（2 Mbps 下 AV1 成串丢帧、卡顿多），均衡 / 高清 AV1；offer 前按当前档排序（`codecOrderFor`），两个都协商上，换档时用同样的 `setParameters` 切换。
  2. **最后手段降分辨率**（`autoResStep`）：「跟不上」= 采集 ≥ 15fps、编码 < 20fps，且编码耗时占满（每秒 ≥ 700ms）或 QP 很高（VP8 ≥ 90、VP9 / AV1 ≥ 150、H.264 ≥ 40）并且编码帧率 ≤ 采集 × 0.85（编码器在丢帧），连续 2 秒 → 在画质档 / 清晰度算出的缩放上再乘 1.2 / 1.5 / 2（1080 → 900 → 720 → 540，流畅档 720 → 600 → 480 → 360），两次改分辨率至少隔 4 秒；降到最后一级仍连续 3 秒跟不上，`degradationPreference` 改 `maintain-framerate` 交还 WebRTC（由它再降），恢复时改回。每次变化发 `res-auto` 给控制端提示。
  - 恢复：**画面平静**（采集 < 12fps；或编码跟得上、QP 不到上述阈值一半、每像素每帧 ≤ 0.02 比特——只有光标 / 光标闪烁这类小变化。gwin 静止时也一直采集 30fps+，所以不能只看采集帧率）连续 4 秒、且距上次改分辨率 ≥ 6 秒 → 直接回到原分辨率；**在动但编码很宽裕**（跟得上、QP 不到阈值 2/3、按升一级后的像素数折算每秒编码耗时 ≤ 800ms）连续 5 秒、且距上次改分辨率 ≥ hold（默认 15 秒）→ 试探升一级；试探升级后 20 秒内又降（试探失败），hold 翻倍（每次试探只翻一次，最多 120 秒；平静恢复后又开始滚动而降不算），最近 120 秒没升过级则回到 15 秒。控制端换画质档或清晰度时清零。
- 三档都 `contentHint='detail'`（屏幕内容）、`degradationPreference='maintain-framerate-and-resolution'`（不认时退到 `maintain-resolution`）：码率不够时由编码器降画质 / 丢帧，WebRTC 不再自己降分辨率（0.1.8 流畅档 motion + maintain-framerate 会把 720p 降到 480p / 360p），分辨率由上面的第 2 步最后才降。
- 日志：host 每 10 秒的 `[视频]` 行带 QP、每帧大小、每帧编码耗时、发送排队（`totalPacketSendDelay` / `packetsSent`，pacer 里每个包等了多久）、RTT、编码器名称（`videoRates`），排查「卡」时可直接看出是码率不够（QP 到顶、每帧大）、CPU 不够（每帧耗时 × 帧率接近 1000ms）还是带宽估计崩（目标码率几十 Kbps、排队变长）。
- 两端 `RTCPeerConnection` 都用 `bundlePolicy:'max-bundle'`：只收集一套候选，TURN 中转分配每端每会话 3 个（udp/tcp/tls），0.1.8 的 balanced 是 6 个。

### 分辨率（控制端工具栏「分辨率」菜单）
- **A. 对方屏幕分辨率**（改被控端系统设置）：被控端列出当前显示器支持的分辨率（`src/main/resolution.js` `filterModes`：按宽×高去重、面积降序，只留与当前刷新率相差 ≤1.5Hz、色深相同、宽 ≥1024 的档，当前值总保留；标「当前」「推荐」——mac 用系统 default 标志，Windows 取面积最大的一档）。「匹配本地窗口」（`rtc-common` `pickMatch`）：不超过本地窗口 CSS 尺寸（放不下时用本地屏幕尺寸）、宽高比最接近（比例相差 1% 内取面积大的）的一档。
  - 修改前把原分辨率写进 `<userData>/resolution-restore.json`（按设备一项），恢复成功后删除该项、无项删文件。会话结束（断开、对方关闭、网络断、host 崩溃——都走 SessionManager `_endHost`）时，该显示器已没有其它会话在用就恢复；程序退出（`before-quit`）先等恢复完（最多 12 秒）；启动时发现残留就恢复（当前已是原分辨率只删记录）。所有读写在主进程排队执行。
  - Windows：PowerShell 5.1（`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <userData>/ppdesk-resolution.ps1`，纯 ASCII，超时 10 秒）+ `Add-Type` 调 user32 `EnumDisplayDevices` / `EnumDisplaySettingsEx` / `ChangeDisplaySettingsEx`。先 `CDS_TEST` 再以 dwflags=0 修改（不写注册表，注销/重启自动还原；不用 CDS_FULLSCREEN，它会在 PowerShell 退出时还原）；恢复时按原模式设置，失败则 `ChangeDisplaySettingsEx(dev, NULL)` 回到注册表模式。Electron 显示器 → 设备名（`\\.\DISPLAY1`）：用 `screen.dipToScreenRect` 得到物理位置，与 `dmPosition` 对应（`matchDevice`）。远程桌面（RDP）会话（`rdp.js isRdpSession`）不支持，菜单写明原因。
  - macOS：`osascript -l JavaScript`（JXA `ObjC.bindFunction` 调 CoreGraphics；列 HiDPI 模式要带选项键 `kCGDisplayResolution`），显示逻辑分辨率；修改用 `CGBeginDisplayConfiguration` / `CGConfigureDisplayWithDisplayMode` / `CGCompleteDisplayConfiguration(kCGConfigureForSession)`（只在本次登录有效）。同宽×高的多个模式按「与当前同为 HiDPI、刷新率最接近」挑（`pickVariant`）。
  - 抓屏自适配：主进程监听 `screen` 的 `display-metrics-changed` / `display-added` / `display-removed`（mock 修改后主动通知），给 host 发本地事件 `{kind:'displays-changed'}`；host 去抖 500ms 后重新枚举，当前显示器尺寸/缩放/采集源变了就重新 getUserMedia + `replaceTrack`（不重新协商、不断开），当前显示器没了就切到主显示器；随后重发 `displays` 和 `res-list`。控制端坐标按 0..1 发送，host 主进程每次按最新 `display.bounds` 换算，无需额外处理。
  - 兼容：旧版被控端不发 `res-list`，控制端 ctrl 打开 4 秒内没收到就显示「对方版本过旧，不支持」（A、B 两组都不可用）；旧版控制端忽略 `res-list`。
- **B. 传输清晰度**（只影响编码，不改对方系统）：自动（默认，沿用画质档 `QUALITY.maxWidth` 与自适应码率）/ 原画（不缩小）/ 1080p / 720p（长边、短边放进 1920×1080 / 1280×720 框）。选了原画/1080p/720p 时以它为准、不再受画质档宽度上限限制（否则「原画」与「自动」没有区别），码率、帧率仍按画质档（`rtc-common` `encodeScale`）。按对端 ID 记在 localStorage `ppdesk.viewer.clarity.<ID>`，ctrl 打开时发给被控端。统计栏分辨率显示实际收到的 `inbound-rtp.frameWidth×frameHeight`。

### 视频统计日志 / 被控期间不睡眠
- host 与 viewer 每 10s 各记一行 `[视频]` 日志（`rtc-common.js` 的 `pickVideoStats` / `formatVideoLog`）。host：采集帧率（`media-source.frames`，抓屏实际出了多少帧）、编码帧率、发送码率、目标码率、可用带宽、编码分辨率、`qualityLimitationReason` 及这段时间 cpu/bandwidth 受限秒数、关键帧/PLI、光标更新频率；viewer：接收/解码帧率、码率、分辨率、丢帧、卡顿、丢包、抖动、光标更新频率。「采集帧率低」= 抓屏不出帧（画面没变或抓屏慢），「采集高编码低」= 编码器/网络跟不上。
- host 的「画质」日志标明来源：被控端默认设置（会话开始，控制端连上后会覆盖）/ 控制端选择 / 切换显示器。
- 主进程有活跃的被控会话时 `powerSaveBlocker.start('prevent-display-sleep')`，全部结束时 stop（`src/main/power-block.js`，在 SessionManager `_changed` 里更新）。

## 6. 主进程 ⇄ 渲染进程 API（preload 暴露 `window.ppdesk`，严格按此实现与调用）

### app-preload.js（主窗口）
```js
window.ppdesk = {
  platform,                                   // 'mac' | 'win' | 'linux'
  getState(): Promise<AppState>,
  onState(cb: (AppState) => void): () => void, // 返回取消订阅函数；任何状态变化都推送完整 AppState
  setAllowRemote(bool): Promise<void>,
  setVerifyMode('temp'|'fixed'|'both'): Promise<void>,
  refreshTempCode(): Promise<void>,
  setFixedPassword(pw: string): Promise<{ok, error?}>, // 6-32 位；空字符串 = 清除
  setSettings(partial: {deviceName?, refreshAfterSession?, requireConfirm?, serverUrl?, launchAtLogin?, defaultQuality?, overlayShow?}): Promise<void|{ok:false, error}>, // 控制端正在操作时关 overlayShow 返回 ok:false
  connect(targetId: string): Promise<{ok, error?}>,  // 打开 viewer 窗口；ID 去掉空格后需 9 位数字
  getDevices(): Promise<Device[]>,
  setDeviceFavorite(id, bool): Promise<void>,
  setDeviceRemark(id, remark): Promise<void>,
  removeDevice(id): Promise<void>,
  clearDevicePassword(id): Promise<void>,      // 清除「记住密码」保存的密码（getDevices 每项带 savedPassword: boolean，不给密文）
  copyText(text): Promise<void>,
  openExternal(url): Promise<void>,            // 仅允许 https://
  checkPermissions(): Promise<{screen:'granted'|'denied'|'not-determined'|'restricted'|'unknown', accessibility: boolean}>, // mac 有意义，win 返回 granted/true
  openPermissionSettings(kind: 'screen'|'accessibility'): Promise<void>,
  quit(): Promise<void>,                       // 集成阶段补充：菜单「退出」真正退出应用（关闭窗口只隐藏到托盘）
}
AppState = {
  deviceId: string|null, deviceName, platform, online: boolean, serverUrl,
  allowRemote: boolean, verifyMode, tempCode: string, hasFixedPassword: boolean,
  refreshAfterSession: boolean, requireConfirm: boolean, launchAtLogin: boolean, defaultQuality,
  overlayShow: boolean,      // 被远程控制时显示顶部提示条（设置项，默认 true）
  overlayHidden: boolean,    // 本次远控的提示条当前被隐藏（点了「隐藏」或设置关闭）
  activeSessions: [{connId, role:'host'|'controller', peerId, peerName, startedAt}],
  version: string,
  serverInsecure: boolean,   // ws:// 连非本机/局域网地址（显示「未加密」）
  serverSecure: boolean,     // wss://（显示「已加密」）
}
Device = { id, name, platform, remark, favorite: boolean, lastConnectedAt: number, online: boolean|null }
```
主进程每 30s（以及 getDevices 时）对历史设备发 presence 更新 online。

### viewer-preload.js（控制端会话窗口，每个会话一个窗口，URL 带 `?connId=..&peerId=..`）
```js
window.ppdesk = {
  platform,
  getSession(): Promise<{connId, peerId, peerName, iceServers, defaultQuality}>,
  submitCode(code, remember): void,            // 由主进程计算 proof 并发 auth（主进程保存最近 challenge 的 nonce）；remember：勾了「记住密码」，见 docs/protocol.md
  sendSignal(data): void,                      // 发 answer / ice 等
  onSignal(cb: (data) => void): () => void,    // 收到 challenge/auth-result/offer/ice 等 data；另有本地事件 {kind:'connect-error', reason} 与 {kind:'bye', reason}
  close(reason?): void,                        // 发 bye 并关闭窗口
  ended(reason): void,                         // viewer 本地判定结束（ICE 失败、超时等）：主进程发 bye 并结束会话，窗口保留
  setCaptureKeys(bool): void,                  // 进入远程画面 true：忽略本地菜单快捷键（转发给远端）；其它阶段 false（保证 ⌘V 能粘贴验证码）
  setTitle(title): void,
  readClipboard(): Promise<string>, writeClipboard(text): Promise<void>,
  setFullScreen(bool): void, isFullScreen(): Promise<boolean>,
  onWindowFocus(cb: (focused: boolean) => void): () => void,
  rememberDevice({id, name, platform}): void,  // 认证成功后加入历史
  getPathForFile(file: File): string,          // webUtils.getPathForFile（仅为显示名，可选）
}
```
viewer 打开后先显示「正在连接 123 456 789…」，主进程发 `connect`；收到 challenge → 显示验证码输入框（不改大小写、可粘贴；粘贴整段「…验证码：XXXX」时自动提取），收到 `auth-result ok:false` 显示原因并允许重试；ok 后等 offer。

### host-preload.js（被控端隐藏窗口，每个会话一个，URL 带 `?connId=..`）
```js
window.ppdesk = {
  getSession(): Promise<{connId, peerId, peerName, iceServers, quality}>,
  getDisplays(): Promise<[{id, name, width, height, primary, sourceId}]>, // sourceId 给 getUserMedia chromeMediaSourceId 用；FAKE_SCREEN 时 sourceId:'fake'
  sendSignal(data): void, onSignal(cb): () => void,
  input(evt): void,                            // 把 ctrl 通道的输入消息（mm/md/mu/wh/kd/ku/combo/release-all，附 displayId）交去注入：
                                               // 有主进程交付的直连 MessagePort（host:inputPort）时发给注入子进程，否则 IPC 交给主进程
  inputVia(): 'utility'|'main',                // 当前输入通路（测试/日志用）
  readClipboard(): Promise<string>, writeClipboard(text): Promise<void>,
  getCursor(displayId): Promise<{x, y}|null>,
  resolutionList(displayId): Promise<{supported, reason?, msg?, modes:[{w,h,current,native}], current, original}>,
  resolutionSet(displayId, w, h): Promise<{ok, w, h, reason?, msg?}>,  // 会话结束主进程自动恢复
  resolutionReset(displayId): Promise<{ok, reason?}>,
  saveFileStart(id, name, size): Promise<{ok}>, saveFileChunk(id, ArrayBuffer): Promise<void>, saveFileEnd(id): Promise<{path}>, saveFileAbort(id): void,
  sessionReady(): void,                        // DataChannel 打开后调用 → 主进程显示 overlay 悬浮条
  close(reason?): void,
  isFakeScreen: boolean,
}
```
视频获取：`navigator.mediaDevices.getUserMedia({audio:false, video:{mandatory:{chromeMediaSource:'desktop', chromeMediaSourceId: sourceId, maxWidth, maxHeight, maxFrameRate:60}}})`（按最高档抓，抓屏帧率之后只能往下调；各档实际帧率由编码器 maxFramerate 限制：流畅 30、均衡 60、高清 60）。

### overlay-preload.js（被控端悬浮条，置顶、可拖动，完整条显示「设备 123 456 789（名字）正在远程控制本机 · 00:12:34  [隐藏] [断开]」，多个会话时显示数量）
```js
window.ppdesk = { onSessions(cb), getSessions(): Promise<[...]>, disconnect(connId|'all'): void, hide(): void, platform: 'mac'|'win'|'linux' }
```
形态（主进程 `overlay-window.js` 按 `overlay-logic.js` 每 120ms 读鼠标位置推进，窗口真的缩放，不靠透明遮挡）：
- **开始被控**：完整条显示 3 秒（从窗口真正显示时算起：`ready-to-show` 之前不计时，2 秒内没等到也先显示再计时），之后缩成小标签。**新会话接入**、托盘点「显示提示条」也一样先完整显示 3 秒。
- **小标签**：96×22（多会话 116×22，多一个数量角标），只有红点 + 计时「● 00:12:34」；不悬停时不透明度 0.75，**鼠标点击穿透**（`setIgnoreMouseEvents`，不挡本机操作）；鼠标停在上面先变不透明，停留 600ms 才展开（掠过不展开）。
- **完整条**：高 42（条 34 + 留白），宽度按内容量（240~760，名字过长只截断名字）；鼠标离开 1 秒缩回。可拖动；拖到离左/右边缘 40px 内贴边。展开方向：贴边时靠边，否则小标签在屏幕右三分之一往左展开、左三分之一往右展开、中间居中——不越出屏幕，也不比需要的多盖。往左展开时按钮排到最左边，原来小标签的位置是计时和文字：鼠标停在小标签上展开后紧接着点下去，不会正好点到「断开」「隐藏」。拖动跨在两块屏幕交界处时，位置算在重叠多的那块屏幕上。会话进行中悬浮条窗口不能被关掉（Alt+F4 / Cmd+W 拦下；意外关闭会重建）。
- **位置**：默认在主屏顶部偏右（小标签右边离工作区右边缘 160px）：顶部正中通常是标签页、标题、地址栏（mac 还有刘海），标签栏右侧多为空白拖动区；再往右留出 Windows 窗口右上角三个按钮（约 138px）。拖动后的位置连同所在显示器范围存到配置 `overlayPos`，下次会话沿用；那个显示器不在了或分辨率变了就回到默认位置。
- **隐藏**：完整条上的「隐藏」按钮（眼睛图标，tooltip 说明）→ 本次远控期间不显示（新会话接入时仍完整显示 3 秒后再隐藏，并切到新连进来的设备）；托盘 / 菜单栏仍提示「远控中」，菜单「显示提示条」恢复。每次隐藏都发一条系统通知（Windows 托盘气泡 / mac 通知）说明谁仍在控制、去哪里找图标（Windows 托盘图标常被收进「^」）。
  - **只有本机用户能隐藏**：控制端看得到也点得到悬浮条。点「隐藏」前 1.5 秒内有远程输入（主进程注入时记时间；子进程通路由 `input-worker.js` 报 `{type:'activity'}`）就不隐藏，完整显示 3 秒并在文字处说明「对方正在操作这台电脑，不能替你隐藏提示条」。设置页把 `overlayShow` 从开改成关时同样检查，返回 `{ok:false, error}`，不保存。
  - **托盘图标不在**（创建失败）时不能隐藏：不显示「隐藏」按钮，设置关闭也照常显示小标签，否则隐藏后哪里都看不到「远控中」。设置「被远程控制时显示顶部提示条」（`overlayShow`，默认开）关闭时：有人连进来仍完整显示 3 秒（防诈骗底线：本机用户必须知道有人连进来了），之后自动隐藏、只留托盘提示；会话进行中改设置立即生效。所有会话结束后关掉窗口，隐藏状态不带到下次。

## 7. 主进程职责
- `store.js`：JSON 文件存 `<userData>/config.json`（原子写：写 tmp 再 rename）。字段：deviceId, deviceKey, deviceName(默认 os.hostname()), allowRemote(默认 false，和截图一致), verifyMode('temp'), tempCode, fixedPassword（用 `safeStorage` 加密后 base64；不可用时明文并记日志）, refreshAfterSession(true), requireConfirm(false), serverUrl, launchAtLogin(false), defaultQuality('balanced'), overlayShow(true), overlayPos(null，见第 6 节 overlay), devices[]。
- 临时码：8 位，字符集 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`，`crypto.randomInt`。
- `signaling.js`：自动重连（指数退避 1s→30s），25s 发一次 ping，状态变化推送 AppState。
- `session-manager.js`：会话表、挑战 nonce、失败计数与锁定、requireConfirm 对话框、创建/销毁 viewer/host/overlay 窗口、把 signal 路由到正确窗口、会话结束刷新临时码。被控端最多同时 3 个会话。
- `input.js` / `input-core.js` / `input-utility.js` / `input-worker.js`：输入注入。逻辑在 `input-core.js`（不依赖 electron，主进程与注入子进程共用）。Windows 默认在 Electron utilityProcess（`input-worker.js`）里注入：host 页面加载完成时预先启动子进程，**DTLS 远端证书核对通过（`session:verifyDtls`）后**主进程才建 `MessageChannelMain`，一端交 host 页面、一端交子进程并绑定 connId（核对通过前 port 不存在，子进程通路无从注入、读光标；页面重新加载会把 dtlsOk 清零），输入直连、不经主进程 UI 线程（远程点到本机 PP 窗口标题栏时主进程会卡在 Windows 模态循环里，见 docs/field-notes.md）；子进程不可用 / 崩溃时回退主进程注入（子进程把按下状态同步给主进程，崩溃时由主进程补抬起）；Windows 上光标位置和形状也由子进程回给 host 页面（`{x, y, shape?}`，与 `host:cursor` 一致）。nut-js 注入。`mouse.config.autoDelayMs = 0`、`keyboard.config.autoDelayMs = 0`。坐标：把 0..1 映射到所选显示器 `bounds`（Electron DIP），**Windows 上用 `screen.dipToScreenPoint` 转物理像素**，mac 用逻辑点。按下的键记录在集合里，release-all / 会话结束时全部抬起。nut-js 加载失败（缺权限/缺依赖）时不崩溃，记录错误并通过 toast 告诉控制端。
- `keymap.js`：`KeyboardEvent.code` → nut-js `Key` 枚举的完整映射（字母、数字、F1-F12、方向、修饰键左右、Enter/Tab/Space/Backspace/Delete/Escape/Home/End/PageUp/PageDown/Insert、标点、小键盘、CapsLock）。跨平台修饰键：控制端 mac → 被控端 win 时把 Meta 映射成 Control；控制端 win → 被控端 mac 时把 Control 映射成 Meta（viewer 在消息里带 `fromPlatform`，host 主进程决定）。
- `displays.js`：`desktopCapturer.getSources({types:['screen']})` 与 `screen.getAllDisplays()` 按 `display_id` 对应。
- `tray.js`：托盘/菜单栏图标，菜单：显示主窗口、本机 ID（点击复制）、允许远程协助（勾选）、退出。关闭主窗口时隐藏到托盘而不是退出（mac 下 Dock 点击恢复）。**被远程控制时**（有 active 的被控会话）进入「远控中」状态（`tray-state.js`）：图标右下角加圆点（Windows 红点；mac 模板图标同色圆点，菜单栏另显示文字「远控中」），提示文字写明谁在控制（「PP远程 · 远控中：设备 123 456 789（名字） 正在远程控制本机」，多台时写台数），菜单顶部列出每台正在控制本机的设备，加「显示提示条」「断开所有远控」；会话全部结束后恢复普通图标。
- 权限（mac）：`systemPreferences.getMediaAccessStatus('screen')`、`systemPreferences.isTrustedAccessibilityClient(false)`；打开设置用 `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture` / `?Privacy_Accessibility`。开启「允许他人远程协助」时若 mac 权限未授予，主界面要提示并给按钮。
- 安全：所有窗口 `setWindowOpenHandler` 拒绝、`will-navigate` 阻止；IPC 只接受来自本应用 file:// 页面的 sender；校验所有 IPC 参数类型。
- 被控端媒体权限：`session.setPermissionRequestHandler` 只允许本应用页面的 media；或用 `setDisplayMediaRequestHandler`。选 getUserMedia + chromeMediaSourceId 方案。

## 8. 主界面视觉（参照用户截图，原创实现）
- 窗口 1000x720，最小 860x600；mac 用 `titleBarStyle:'hiddenInset'`（红绿灯在左上），win 用默认框架或 `titleBarOverlay`。
- 左侧栏 260px 浅灰 `#f5f5f7`：分组「我的设备」（展开箭头）→ 本机（显示本机名，Windows/mac 图标）、全部设备；分组「远程协助」→ 开始协助（默认选中，高亮圆角灰底）、收藏设备。
- 右侧顶部标题栏：当前页标题（如「远程协助」），右上角胶囊形按钮组：会话（有活动会话时角标）、通知（占位，显示最近连接记录）、账号（点开显示“本机设备信息 / 无需登录”）、菜单（设置、关于、检查权限、退出）。
- 「开始协助」页：
  - 卡片「本设备」+ 右侧「允许他人远程协助」开关。关闭时卡片内容变灰（opacity .5）但仍可见。
  - 「本设备 ID」大号数字 `835 948 575`（3-3-3 分组）；「验证方式：仅使用临时验证码 ⌃⌄」下拉（仅临时验证码 / 仅固定密码 / 临时验证码和固定密码）；验证码大号显示，眼睛按钮切换显示/隐藏（隐藏时 `••••••••`），齿轮按钮打开设置（刷新验证码、设置固定密码、每次远控结束刷新开关、需要本机确认开关），「复制并分享」按钮复制文本「我的PP远程设备 ID：835 948 575，验证码：LR7BWUPQ」并提示“已复制”；下方小字「每次远控结束刷新」。离线时 ID 显示「连接服务器中…」。
  - 卡片「远控伙伴设备」：说明文字；「伙伴的设备 ID」输入框（自动 3-3-3 格式化，回车连接），「连接」按钮（ID 不足 9 位时禁用变灰）。下方「最近连接」横向卡片列表（最多 6 个，点击填入并连接）。
- 「全部设备」页：历史设备卡片网格（平台图标、备注/名称、ID、在线圆点、上次连接时间、收藏星标、更多菜单：改备注/删除）、搜索框。
- 「收藏设备」页：同上只显示收藏。
- 「本机」页：本机信息（名称可编辑、ID、系统、版本、服务器状态、权限状态 + 去授权按钮）。
- 设置弹窗：设备名、信令服务器地址（占位 `wss://ppdesk.example.com`，提示支持 wss:// 加密与 ws:// 明文）、默认画质、开机启动、关于。
- 服务器加密状态：左下角状态「已连接服务器 · 已加密」（wss://）/「· 未加密」（ws:// 连公网地址）；「本机」页信令服务器一行同样显示「已加密」或「未加密」标签。
- 配色：主色蓝 `#1f6fff`，正文 `#1d1d1f`，次要 `#86868b`，卡片 `#fafafa` + 1px `#e5e5ea` 边框 + 12px 圆角；字体 `-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`。所有图标为内联 SVG。

## 9. viewer 窗口
- 默认 1280x800，黑底，视频 `object-fit: contain` 居中；坐标换算要考虑 letterbox 黑边（只在视频画面区域内的事件才发送）。
- 顶部居中可收起的悬浮工具栏：显示器切换、画质（流畅/均衡/高清）、分辨率（对方屏幕分辨率 + 传输清晰度，见第 5 节「分辨率」）、适应窗口/原始大小、全屏、发送 Ctrl+Alt+Del / Win/Cmd 键 等快捷键菜单、剪贴板同步开关（默认开）、发送文件、延迟/码率/分辨率/帧率/连接类型统计（getStats 每秒）、断开。
- 键盘：viewer 获得焦点时捕获所有 keydown/keyup 并 preventDefault（Cmd+Q/Cmd+W 等本地快捷键在 viewer 里也转发）。失焦发 `release-all`。控制端是 mac 时 CapsLock 的每次事件都按「按一下」（kd+ku）发送。远控进行中关闭窗口（标题栏关闭按钮、Windows 的 Alt+F4）会先弹确认框；Win 键、Alt+Tab 会作用在本机，请用快捷键菜单发送。
- 鼠标指针（工具栏「指针」菜单，记在 localStorage `ppdesk.viewer.cursorMode`，所有设备共用）：
  - 「只显示对方的指针」（默认）：画面上隐藏本机指针（`#video` cursor:none），只看画面里对方的指针——它就是你的鼠标，形状和对方一致，但要等画面回来才动（≈ 一个 RTT + 抓屏编码约 40ms）。
  - 「显示本机指针」：本机指针立即响应，CSS cursor 跟随 `cur.s`（rtc-common `cursorCss`）；画面里对方的指针稍晚跟上，看起来是两个指针。
  - host 声明画面里没有指针（`cur-caps inFrame:false`）时只能显示本机指针，菜单里「只显示对方的指针」不可选。
  - 为什么不做成「画面里不画指针 + 本机指针」：Electron 45（Chromium 156）的抓屏在 Windows 上总是用 DesktopAndCursorComposer 把指针画进画面，mac 的 ScreenCaptureKit 写死 showsCursor=YES；getUserMedia / getDisplayMedia 的 cursor:'never' 约束都不生效（gwin 实测，见 docs/field-notes.md）。Rust 版自己抓屏可以不画。
- 对方光标：收到 host 的 `cur` 后，在画面上（按 letterbox 换算位置，`EDRtc.videoToElement`）画一个带蓝色光晕的箭头，只在「对方自己移动」时显示：光标位置离本地最后发出的 `mm` 超过 0.3%，且本地鼠标 500ms 内没动；本地鼠标一动就隐藏（本地鼠标就是对方光标）。
- 鼠标移动节流到每帧一次（requestAnimationFrame）；远程画面阶段右键阻止上下文菜单（验证码输入框可右键粘贴）；滚轮转发。
- 剪贴板：viewer 获得焦点时读本地剪贴板，与上次不同则发 `clip`；收到 host 的 clip 写入本地剪贴板。
- 统计栏连接类型：取 selected candidate-pair，本地候选 host/srflx/prflx 显示「直连」（绿色），本地 relay 显示「中转 UDP/TCP/TLS」（`relayProtocol`，黄色），本地非 relay 但对端 relay 显示「中转（对方）」；悬停显示双方候选类型和 RTT。host 发来 `abr` 且 auto 时显示「自动降码率」。
- 连接失败（ICE failed 15s）给出提示「无法建立点对点连接，可能需要配置 TURN 服务器」。
- 同一局域网却走了中转（双方 host 候选在同一 /24 私网网段，或 STUN 探到的公网出口相同，而选中的是 relay）：连接类型后面加「· 局域网直连失败」，弹一次提示说明可能原因（mac：本机没有「本地网络」权限；代理软件 TUN 模式；对方防火墙），悬停显示完整原因。
- 连接排障日志（写进 `logs/ppdesk.log`，只记候选类型、协议、地址类型和掩码网段如 `192.168.1.*`，不记完整 IP）：viewer/host 记收到 offer、answer、候选收集完成、candidate 出错、connectionState、选中的候选对（及其变化）、首帧编码/解码的相对时间；主进程启动时记网卡网段，mac 上探测一次「本地网络」权限（向本网段 .1 发 TCP 连接，几毫秒内 EHOSTUNREACH 视为被系统拦截）。
- 主进程关闭 WebRTC 的 mDNS 地址隐藏（`--disable-features=WebRtcHideLocalIpsWithMdns`），候选里直接是局域网地址，不依赖组播解析 `xxx.local`。
- mac 安装包 Info.plist 带 `NSLocalNetworkUsageDescription`；Windows 安装包（`build/installer.nsh`）给 PP远程.exe 加防火墙入站放行规则（无管理员权限时静默失败），卸载时删除；安装/卸载前 `taskkill /F /T` 结束正在运行的 PP远程。
- 主进程读剪贴板是同步调用：单次超过 1s（Windows 远程桌面剪贴板重定向卡住时会卡几十秒）就暂停剪贴板同步 30s 起、逐次加长，避免整个主进程（信令、认证）每秒被卡一次。
- 断开后显示原因与「重新连接」按钮。
