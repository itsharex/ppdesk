# PP远程 PPDesk

仓库地址：<https://github.com/prompt2app/ppdesk> · 许可证：[AGPL-3.0](LICENSE)

跨平台（macOS / Windows）远程桌面协助工具，使用方式和常见的「设备 ID + 验证码」类远程软件一样：把本机 ID 和验证码告诉伙伴，伙伴输入后就能看到并操作你的电脑。名称、界面和图标都是原创的。

- 画面和输入走 **WebRTC 点对点** 直连，服务器只转发信令，不经手画面数据
- **服务器不知道验证码**：验证用 SPAKE2 口令认证完成，信令服务器和网络上的监听者拿到全部消息也无法离线穷举验证码；协商出的会话密钥再绑定双方 WebRTC 的 DTLS 指纹，即使信令服务器被控制，也无法在验证通过后替换连接劫持会话
- 纯 JavaScript：Electron 45 + `@nut-tree-fork/nut-js`（注入键鼠），信令服务器用 Node + `ws`

> ✨ 本项目通过 **[Prompt2App](https://prompt2app.dev)** 在线生成：一句话描述想要的软件，AI 自动写出完整工程并打包。想要类似的软件？[一句话生成一个 →](https://prompt2app.dev/create)
> <br/>
> Generated online with **[Prompt2App](https://prompt2app.dev)** — describe the app you want in one sentence and AI builds it.

## 截图

以下为 macOS 上的 v0.1.9。

<table>
<tr>
<td width="50%"><img src="docs/screenshots/main.png" alt="主界面" width="100%"></td>
<td width="50%"><img src="docs/screenshots/auth.png" alt="输入验证码" width="100%"></td>
</tr>
<tr>
<td><b>主界面</b>：「本设备」显示本机 ID 和临时验证码，打开「允许他人远程协助」后伙伴就能连进来；下方输入伙伴的设备 ID 发起连接，最近连接过的设备点一下就能再连</td>
<td><b>输入验证码</b>：连接时输入对方告诉你的验证码（临时验证码不区分大小写），也可以输入对方设置的固定密码</td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/viewer.png" alt="远程画面" width="100%"></td>
</tr>
<tr>
<td colspan="2"><b>远程控制窗口</b>：顶部悬浮工具栏可切换显示器、画质（流畅 / 均衡 / 高清）、分辨率、适应窗口 / 原始大小、全屏，还有快捷键、指针、剪贴板同步和发送文件；右侧实时显示延迟、码率、分辨率、帧率和连接方式（直连，或中转 UDP / TCP / TLS）。工具栏不用时自动收起</td>
</tr>
<tr>
<td><img src="docs/screenshots/viewer-menu.png" alt="分辨率菜单" width="100%"></td>
<td><img src="docs/screenshots/viewer-keys.png" alt="快捷键菜单" width="100%"></td>
</tr>
<tr>
<td><b>分辨率菜单</b>：直接修改对方屏幕的分辨率（含「匹配本地窗口」，断开后自动恢复），或者只调传输清晰度、不动对方系统设置</td>
<td><b>快捷键菜单</b>：按对方的系统列出常用组合键，点一下发给对方，不会作用在本机</td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/file-transfer.png" alt="发送文件" width="100%"></td>
</tr>
<tr>
<td colspan="2"><b>发送文件</b>：点「发送文件」或把文件拖进窗口，默认保存到对方的「下载」目录，右下角显示进度和保存位置（截图里的 <code>/tmp/pp/Downloads</code> 是演示用的临时目录）</td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/overlay.png" alt="被控端悬浮条" width="100%"></td>
</tr>
<tr>
<td colspan="2"><b>被控端悬浮条</b>：被控制的电脑屏幕顶部显示谁在控制、控制了多久，随时可以点「断开」；3 秒后缩成半透明的小计时标签（不挡鼠标点击），鼠标停一下再展开；可以拖到别处（下次记住位置），也可以隐藏，只在托盘 / 菜单栏显示「远控中」</td>
</tr>
<tr>
<td><img src="docs/screenshots/settings.png" alt="设置" width="100%"></td>
<td><img src="docs/screenshots/about.png" alt="关于" width="100%"></td>
</tr>
<tr>
<td><b>设置</b>：设备名称、信令服务器地址（可以换成自己部署的服务器）、默认画质、开机自动启动</td>
<td><b>关于</b>：开源协议 AGPL-3.0，可以直接打开源代码仓库</td>
</tr>
</table>

截图由 `node scripts/screenshots.mjs` 生成：两个开发版客户端连本机的临时信令服务器（界面上的服务器地址和「已加密」状态按安装包默认的官方服务器显示），被控端的画面是程序画的示意桌面（不是真实屏幕），设备名、设备 ID、验证码都是临时的。两端在同一台电脑上，所以延迟显示接近 0 ms；示意桌面基本不动，码率也很低。

## 功能

| 模块 | 说明 |
|---|---|
| 设备 ID | 9 位数字，首次连上服务器时分配，设备密钥保存在本机，之后 ID 不变 |
| 验证方式 | 仅临时验证码 / 仅固定密码 / 两者都可；临时验证码 8 位，可设为每次远控结束后自动刷新 |
| 安全 | 同一次连接最多试 5 次；同一设备 10 分钟内错 10 次锁 10 分钟；不论来自哪个设备，10 分钟内累计错 20 次暂停接受连接 10 分钟；固定密码区分大小写；可开启「需要本机确认」（30 秒不处理自动拒绝）；关闭「允许他人远程协助」立即断开所有被控会话 |
| 远程控制 | 鼠标（移动/按键/滚轮）、键盘（含 ⌘/Ctrl 跨平台互换）、Ctrl+Alt+Del、Win/Cmd 等快捷键菜单 |
| 画面 | 多显示器切换、流畅/均衡/高清三档画质、修改对方屏幕分辨率（含「匹配本地窗口」，断开后自动恢复）与传输清晰度（自动/原画/1080p/720p）、适应窗口/原始大小、全屏，实时显示延迟、码率、分辨率、帧率、连接类型（直连 / 中转 UDP·TCP·TLS）；弱网时被控端自动降码率、网络恢复后回升 |
| 剪贴板 | 双向文本同步（可关闭） |
| 文件 | 拖进窗口或点「发送文件」，发到对方的「下载」目录，重名时自动加 (1) |
| 被控端提示 | 屏幕顶部悬浮条显示谁在控制、时长，可随时断开；平时缩成半透明小标签「● 00:12:34」（点击穿透、不挡操作，默认在顶部偏右），鼠标停留约 0.6 秒展开；拖动后记住位置；可隐藏（或在设置里关闭「被远程控制时显示顶部提示条」），有人连进来时仍完整显示 3 秒，之后托盘 / 菜单栏图标显示「远控中」并弹系统通知，菜单里可重新显示或断开所有远控；对方正在操作时不能替本机用户隐藏 |
| 设备管理 | 最近连接、全部设备、收藏、备注、在线状态 |
| 托盘 | 关闭主窗口时隐藏到托盘或菜单栏，可在菜单里复制 ID、开关远程协助；被远程控制时图标带圆点、提示谁在控制 |

## 架构

```
 控制端（B）                     信令服务器 server/                    被控端（A）
┌─────────────────┐  WebSocket   ┌──────────────────┐  WebSocket   ┌──────────────────┐
│ 主进程           │◀───JSON────▶│ 注册 / 分配 ID    │◀───JSON────▶│ 主进程            │
│  signaling.js   │              │ connect/signal 转发│              │  session-manager │
│  session-manager│              │ presence / 限流   │              │  input.js(nut-js)│
│      ▲ IPC      │              └──────────────────┘              │      ▲ IPC       │
│ viewer 窗口      │                                                 │ host 隐藏窗口     │
│ RTCPeerConnection│◀═════ WebRTC：视频轨 + DataChannel(ctrl / file) ═════▶│ RTCPeerConnection │
└─────────────────┘                                                 │ overlay 悬浮条    │
                                                                    └──────────────────┘
```

- 信令连接在**主进程**，主进程是消息路由中心；WebRTC 只在渲染进程里跑
- 渲染进程都开了 `contextIsolation`、`sandbox`、CSP，只能通过 preload 暴露的 `window.ppdesk` 访问能力
- 协议细节见 [SPEC.md](SPEC.md)

```
src/main/       主进程：main.js signaling.js store.js session-manager.js input.js keymap.js displays.js tray.js auth.js filename.js
src/preload/    4 个 preload
src/renderer/   app（主界面） viewer（控制端窗口） host（被控端隐藏窗口） overlay（悬浮条） common/rtc-common.js
server/         信令服务器（独立 package）
deploy/         一键部署：docker compose（信令 + Caddy 自动 HTTPS/wss + coturn）、自检脚本
test/unit/      纯 Node 单元测试      test/e2e/  Playwright + Electron 端到端测试
```

## 本地运行

需要 Node 22 及以上。

```bash
npm install                       # 国内网络慢可加 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm install --prefix server

npm run server                    # 终端 1：信令服务器，默认 ws://0.0.0.0:7788
PPDESK_SERVER=ws://127.0.0.1:7788 npm start   # 终端 2：客户端连本地信令（不设则连官方服务器 wss://desk.prompt2app.dev）
```

同一台电脑上跑两个客户端互相测试：

```bash
PPDESK_USER_DATA=/tmp/ed-a PPDESK_FAKE_SCREEN=1 PPDESK_FAKE_INPUT=1 npx electron .
PPDESK_USER_DATA=/tmp/ed-b npx electron .
```

客户端环境变量：

| 变量 | 作用 |
|---|---|
| `PPDESK_SERVER` | 信令地址（优先于设置里的地址） |
| `PPDESK_USER_DATA` | 指定数据目录，设置后不做单实例限制 |
| `PPDESK_FAKE_SCREEN=1` | 不抓屏，改发 1280x720 的测试动画 |
| `PPDESK_FAKE_SCREEN_MODE` | 假屏幕内容：`anim`（默认动画）/ `desktop`（静止桌面，只在操作时变化，光标不进画面）/ `desktop-cursor`（光标画进画面） |
| `PPDESK_FAKE_INPUT=1` | 不注入键鼠，改写到 `<数据目录>/input-log.jsonl` |
| `PPDESK_AUTO_ACCEPT=1` | 开启「需要本机确认」时自动同意（测试用） |
| `PPDESK_SHOW_HOST=1` | 显示被控端的 host 窗口（调试） |
| `PPDESK_DOWNLOAD_DIR` | 接收文件的保存目录（默认系统「下载」目录） |
| `PPDESK_INPUT_UTILITY` | 输入注入放到独立子进程（utilityProcess）：`1` 强制启用、`0` 强制关闭；不设时 Windows 启用、mac 关闭。安装包里也有效 |

`FAKE_*`、`AUTO_ACCEPT`、`SHOW_HOST`、`DOWNLOAD_DIR` 这几个测试开关只在开发运行（`npm start` / `npx electron .`）时生效，打包后的安装包会忽略。`PPDESK_SERVER` 在安装包里仍然有效，主界面「本机」页和设置里会标明「由环境变量锁定」。

## 部署信令服务器

**推荐一键部署**（详见 [deploy/README.md](deploy/README.md)）：云服务器安全组放行 TCP 80/443/3478/5349、UDP 3478/49160-49999 后，运行

```bash
curl -fsSL https://raw.githubusercontent.com/prompt2app/ppdesk/main/deploy/install.sh | sudo bash
```

自动装 Docker、生成密钥、申请 HTTPS 证书，起信令 + Caddy（wss）+ coturn 中转，没有域名时用免费的 `公网IP.sslip.io`。跨境场景（例如被控 Mac 在日本、控制端在中国大陆）把服务器放在香港或东京的 CN2 线路上，国内对国际 UDP 限速时客户端会自动回落 TCP/TLS 中转。

信令服务器本身只转发很小的 JSON 消息，1 核 512MB 的云服务器就够用；走中转时画面流量经过 TURN，主要吃带宽。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_FILE` | `./data/devices.json` | 设备存档（只存设备密钥的 sha256） |
| `ICE_SERVERS` | 空 | JSON 数组，原样下发给客户端。默认不带任何公共 STUN（Google STUN 在大陆不可达，只会拖慢连接） |
| `TURN_HOST` | 空 | TURN 域名：自动下发 `stun:域名:3478`、`turn:域名:3478?transport=udp`、`turn:域名:3478?transport=tcp`、`turns:域名:443?transport=tcp` |
| `TURN_PORT` / `TURNS_PORT` | `3478` / `443` | 上面自动生成地址用的端口；`TURNS_PORT=0` 不下发 `turns:` |
| `TURN_URL` | 空 | 也可以直接写 TURN 地址（逗号分隔，优先于 `TURN_HOST`），同样会自动补同地址的 `stun:` |
| `TURN_SECRET` | 空 | 推荐。与 coturn 的 `static-auth-secret` 相同，为每台设备签发临时凭证（`用户名=过期时间戳:设备ID`，`密码=base64(HMAC-SHA1(secret, 用户名))`） |
| `TURN_TTL` | `86400` | 临时凭证有效期（秒）；客户端在过半时自动续期，重连时也会重新获取 |
| `TURN_USER` / `TURN_PASS` | 空 | 旧的静态凭证方式，仍然兼容（设了 `TURN_SECRET` 时忽略） |
| `TRUST_PROXY=1` | 关 | 在反向代理后面时取真实 IP 限流：只在直连方是本机/内网地址（即你的反代）时读 `X-Forwarded-For`，并取**最后一个**地址 |
| `NEW_ID_PER_IP_PER_HOUR` | `20` | 每个 IP 每小时最多分配多少个新设备 ID |
| `MAX_CONN_PER_IP` / `MAX_CONNECTIONS` | `200` / `20000` | 单 IP 并发连接数、总连接数上限 |
| `DEVICE_TTL_DAYS` | `180` | 超过这么多天没上线的设备记录会被清理（0 = 不清理） |

服务器还会对每个连接限速（每秒 50 条消息，超出断开）、限制 presence 查询频率；已建立的远控会话在一端信令短暂掉线时保留 30 秒，期间重连不影响远控。

健康检查：`GET /health`。

### Docker

```bash
cd server
docker build -t ppdesk-server .
docker run -d --name ppdesk-server --restart=always \
  -p 7788:7788 -v ppdesk-data:/data \
  -e TURN_HOST=your.domain -e TURN_SECRET=与coturn相同的密钥 \
  ppdesk-server
```

### 云服务器直接跑

```bash
cd server && npm ci --omit=dev
PORT=7788 DATA_FILE=/var/lib/ppdesk/devices.json node index.js
# 建议用 systemd 或 pm2 守护；公网部署请用 Nginx/Caddy 反代成 wss（记得开 TRUST_PROXY=1）
```

Nginx 反代 wss 的关键配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:7788;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    # 用 $remote_addr 覆盖，不要用 $proxy_add_x_forwarded_for（后者保留客户端自己填的值）
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 120s;
}
```

客户端在「菜单 → 设置 → 信令服务器地址」里填 `wss://你的域名`（左下角和「本机」页会显示「已加密」）。用了反代时，把服务端的 `HOST` 设成 `127.0.0.1`（或用防火墙只允许反代访问 7788），不要让 7788 直接暴露在公网。

客户端连非本机、非局域网的 `ws://` 地址时，「本机」页会标「未加密」。验证码本身不会因此泄露（SPAKE2），但设备名、在线状态等信令内容是明文，公网部署请用 `wss://`。

### 配置 TURN（跨运营商、跨境、公司网络必备）

两端都在对称 NAT 后面、或跨境 UDP 被限速时，P2P 直连会失败或很卡，控制端会提示「无法建立点对点连接，可能需要配置 TURN 服务器」。这时需要一台有公网 IP 的 TURN 中转。完整步骤（含 coturn 配置模板、端口清单、证书、验证方法）见 [deploy/README.md](deploy/README.md)，要点：

- coturn 开 `use-auth-secret` + `static-auth-secret=<密钥>`，信令服务器设 `TURN_HOST=域名`、`TURN_SECRET=<同一个密钥>`
- 同时开 UDP/TCP 3478 和 TLS（5349 或 443），UDP 不通时浏览器自动回落 TCP、TLS
- coturn 用 `denied-peer-ip` 禁止中转到内网地址，并限制单会话码率和分配数，防止被滥用
- 部署后运行 `node deploy/check.mjs wss://你的域名` 自检（会用临时凭证真实申请一次中转），或用 trickle-ice 页面看是否出现 relay 候选

走中转时控制端工具栏显示「中转 UDP」「中转 TCP」或「中转 TLS」，点对点时显示「直连」。

## macOS 权限

被控端（开启「允许他人远程协助」的那台 Mac）需要两项权限，主界面会出现提示条，点按钮直接打开对应的系统设置：

1. **屏幕录制**（系统设置 → 隐私与安全性 → 屏幕录制）：没有它伙伴只能看到桌面背景或黑屏。授权后通常需要重启应用。
2. **辅助功能**（系统设置 → 隐私与安全性 → 辅助功能）：没有它无法注入鼠标键盘，控制端会收到提示。

只作为控制端使用时不需要任何权限。

**升级或重新安装后**：未签名构建每次打包的签名都不同，系统里「屏幕录制」「辅助功能」的开关看起来还开着，实际已失效。请在这两个列表里选中「PP远程」点「−」删掉，再重新添加授权。

## Windows 注意事项

- 系统限制程序模拟 Ctrl+Alt+Del，这个组合键会被忽略并提示。
- 安装包按用户安装、以普通权限运行。被控端弹出 UAC 授权框（安全桌面）、锁屏，或前台是「以管理员身份运行」的程序（任务管理器、安装程序等）时，Windows 会静默丢弃模拟的键鼠输入，画面也可能暂停。会话建立时控制端会收到提示；需要操作这类窗口时，请让对方手动处理，或右键「以管理员身份运行」PP远程。
- 控制端是 Windows 时，Win 键、Alt+Tab 会作用在本机；Alt+F4 会弹出「要断开远程控制吗」确认框。要发给对方，请用工具栏「快捷键」菜单。

## 测试

```bash
npm test        # 单元测试（keymap、SPAKE2 认证与 DTLS 指纹绑定、SDP 严格检查与中间人篡改构造、临时码字符集、配置原子写、坐标换算、文件名清理）、连接类型判断、弱网自适应码率 + 服务端 51 条用例（含 TURN 临时凭证）
npm run e2e     # 先跑 test:security，再端到端：信令服务器(8877，可用 E2E_PORT 换) + 两个 Electron 实例完整走一遍
npm run test:security  # 真实 WebRTC 栈上实测 484 种 SDP 指纹篡改构造（中间人能否绕过 fmac 与 DTLS 证书核对），约 5 秒
node test/latency/first-frame.mjs 8 anim   # 首帧耗时（提交验证码 → 首帧 / connected → 首帧），PPDESK_ROOT_A/B 可测新旧版本互通
```

e2e 的流程：A 打开允许远程协助 → B 输入 A 的 ID 连接 → 先输错验证码看到「还可以尝试 4 次」→ 输对码 → 等 `video.videoWidth > 0`，统计栏显示「直连」→ 在画面上移动、点击、双击、滚轮、按键，检查 A 的 `input-log.jsonl` 里坐标在 0..1、双击带连击次数 → 快捷键菜单发组合键 → 剪贴板双向同步 → 发文件到 A 的下载目录（含重名）→ 断开后 A 的临时码已刷新、B 的历史设备里有 A → A 关闭允许后再连显示「对方未开启远程协助」→ 重新允许后点「重新连接」（粘贴整段分享文字自动提取验证码）→ A 的悬浮条（3 秒后缩成默认在顶部偏右的小标签、掠过不展开、停留展开、离开缩回，拖到左边缘贴边，下次会话沿用位置）→ A 在悬浮条上断开 → 再连上后控制端刚动过鼠标时点「隐藏」、在设置里关提示条都被拒绝，停手后本机点「隐藏」生效，托盘仍是「远控中」并记下系统通知，托盘「显示提示条」恢复 → A 关闭允许，进行中的会话立即结束、托盘恢复 → 模拟信令中间人篡改 offer / answer（合法指纹藏在孤立 `\r` 后、加中间人指纹）和「认证指纹与 DTLS 实际证书不一致」，三种都显示「连接存在安全风险」且 A 不注入任何输入 → 设置里关掉「显示顶部提示条」后正常连接：仍完整显示约 3 秒再隐藏，托盘「断开所有远控」→ 不能连接本机。全程收集所有窗口的 console error 和主进程 stderr，有报错就算失败。关键步骤截图保存在 `test/screenshots/e2e-*.png`。

e2e 会短暂弹出 Electron 窗口，被控端用 FAKE 模式，不需要真实权限，也不会改动系统剪贴板（测试里对剪贴板打了桩）。

## 打包

```bash
npm run dist:mac      # dist/PPDesk-<版本>-mac-arm64.dmg 和 -mac-x64.dmg（ad-hoc 签名，打包后自动 codesign --verify --deep --strict 检查）
npm run dist:win      # dist/PPDesk-<版本>-win-x64.exe（NSIS 安装包）
npm run dist:win:zip  # dist/PPDesk-<版本>-win-x64.zip（免安装版，在 Mac 上也能打）
```

- 配置在 `package.json` 的 `build` 字段：appId `dev.prompt2app.ppdesk`，mac 开了 hardenedRuntime，entitlements 在 `build/entitlements.mac.plist`，Info.plist 写了屏幕录制、辅助功能的用途说明；nut-js 的原生库通过 `asarUnpack` 放在 asar 外
- 没有开发者证书时 `mac.identity` 为 `"-"`，对整个 app 做 ad-hoc 签名（否则 Apple Silicon 上会提示「已损坏」）。从网上下载的 dmg 第一次打开会被 Gatekeeper 拦截：
  - Intel / Apple Silicon 都可以：先打开一次，再到「系统设置 → 隐私与安全性」底部点「仍要打开」
  - 或在终端执行 `xattr -cr /Applications/PP远程.app` 去掉隔离属性后再打开
- 正式发布需要 Apple Developer ID 签名和公证：设置 `CSC_LINK`、`CSC_KEY_PASSWORD`，把 `mac.identity` 删掉（或改成证书名），并配置 notarize
- 在 Apple Silicon 的 Mac 上打 NSIS 安装包需要 Rosetta 2（electron-builder 自带的 makensis 是 x86_64 程序）；没装 Rosetta 时可以用 `dist:win:zip` 或 GitHub Actions
- `.github/workflows/release.yml`：推 `v*` 标签或手动触发后，先跑测试，再在 `macos-latest` / `windows-latest` 上分别打包，产物上传到 Release；Release 说明取自 [CHANGELOG.md](CHANGELOG.md) 里对应版本的一节（发版前先写好）
- 打包前自动运行 `npm run notices`（`scripts/gen-third-party-notices.js`），按 package-lock.json 和实际安装的生产依赖生成 `build/THIRD_PARTY_NOTICES.txt`（第三方组件及许可原文）。它和本项目的 `LICENSE` 一起经 `extraResources` 放进安装包：mac 在 `PP远程.app/Contents/Resources/`（另附 Electron 的 `LICENSES.chromium.html`），Windows 在安装目录的 `resources\` 下

## 分支

| 分支 | 用途 | 发版 |
|---|---|---|
| `main` | Electron 版正式代码，每个发布版本都从这里出 | 标签 `v*`（如 `v0.1.10`），GitHub Actions 打包上传 Release |
| `feat/rust` | Rust 重写版（PP远程 Rust）：`desktop/` 下的 Rust 程序 + 与 Electron 共用的界面代码（`src/renderer`，定期从 `main` 同步） | 标签 `rs-v*`（如 `rs-v0.2.1`），预览版 |
| `feat/mobile` | 手机端（安卓，Capacitor，只做控制电脑），代码在 `mobile/`，复用 Electron 的远程画面页；定期合并 `main` | 暂未正式发布 |

约定：
- `main` 上改了共用的界面代码（`src/renderer/common`、`src/renderer/viewer`）后，要同步到这两个分支。
- 只改 Rust 或手机端的提交直接进对应的长期分支。

## 许可

[GNU AGPL-3.0-only](LICENSE) © 2026 prompt2app

- 0.1.7 及以前发布的版本仍按当时的 MIT 许可；之后的版本按 AGPL-3.0-only 发布。
- 修改本项目（包括 `server/` 信令服务器）后通过网络对外提供服务的，按 AGPL 第 13 条需要向使用者提供修改后的对应源码。
