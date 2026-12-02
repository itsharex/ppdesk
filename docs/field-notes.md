# 实测踩坑记录（Electron 版 0.1.2–0.1.7，2026-12-02）

给 Rust 版（feat/rust）和以后的改动参考：这些问题都是在真机上碰到的，单元测试和 e2e 没有发现。

## 最终目标与验收标准（用户 2026-12-02 定，所有版本、所有改动都以此为准）

**连接稳定、响应快、远程电脑操作不卡、分辨率好。** 每次发版和每个阶段结束，都在真机（gwin + 用户的 Mac，跨公网）按用户流程验收以下各项，并写明实测值：

| 目标 | 验收标准（跨境公网 RTT 约 70–200ms 条件下） |
|---|---|
| 连接稳定 | 输入 ID + 验证码到出画面 ≤ 5 秒；同网段走直连；连续使用 30 分钟不掉线；断网/切网后自动重连成功；被控端不会出现「已注册却显示对方不在线」；被控端任何操作（最小化、拖标题栏、UAC 等）都不会让会话卡死 |
| 响应快 | 鼠标移动 → 画面跟上：中位数 ≤ RTT + 80ms，p90 ≤ RTT + 150ms（用 test/latency 测）；只显示一个指针、指针形状与远端一致；键盘输入无明显延迟 |
| 操作不卡 | 拖窗口、滚动网页、打字时 ≥ 30fps 且无明显卡顿（卡顿次数/时长在统计里可见）；弱网时降码率而不是降成 1fps 或定格；丢包恢复 ≤ 1 秒 |
| 分辨率好 | 默认按对方屏幕原始分辨率传输（1080p 及以上不缩小），文字清晰可读；高分屏/缩放正确；可在会话中改对方分辨率；带宽不足时先降帧率/码率，最后才降分辨率，并在界面提示 |

## 测试环境

| 机器 | 怎么连 | 说明 |
|---|---|---|
| gwin（谷歌云香港，Windows Server 2022，4 核 16GB） | `ssh gwin`（经 p2a-runner 跳转；用户 ppadmin） | 自动登录桌面会话 1，屏幕 1920×1080，装着最新安装版。不测时关机省钱。 |
| win188（公司局域网，Windows） | `ssh win188`（只在公司网络可达） | 用户日常用微软远程桌面登录它，别对它 tscon/tsdiscon/logoff。 |
| mvn（腾讯云，Windows Server 2008 R2 = Win7 内核，2GB） | `ssh mvn` | Electron 23+ 和 WebView2 都不支持，不作为支持目标。 |
| Mac（用户本机） | — | 用户一直在用 /Applications/PP远程.app，测试不能杀它；测试窗口会弹到用户屏幕上，尽量不抢焦点。 |

- 本机端口 8877–8879 几个任务共用，用前 `lsof` 看，只停自己的进程。
- 测试用的被控端要连本地测试服务器，不要注册到正式服务器（名字和用户的 Mac 一样，容易认错）。

## 画面与延迟

1. **只动鼠标时 0–1 fps**：抓屏画面里不带光标（或光标不算内容变化）时，只移动鼠标屏幕内容不变，编码器不出帧，控制端看到画面卡住。Electron 版的补救：被控端每 33ms 经 ctrl 发光标位置（`{t:'cur'}`），控制端自己画。
2. **鼠标「慢半拍」**：画面里有被控端的光标、控制端本地指针也显示，两个光标一快一慢（画面里的晚 100ms+）。远程桌面产品的通行做法：画面里不画光标，控制端显示本地指针并同步远端光标形状。Rust 版抓屏时就关掉光标（SCK `showsCursor=false`；DXGI 本来就不含光标，指针形状用 GetFramePointerShape 单独取），把光标形状发给控制端。
   - **Electron 版去不掉画面里的光标**（Chromium 156 源码 + gwin 实测）：`content/browser/media/capture/desktop_capture_device.cc` 对屏幕源总是套 `DesktopAndCursorComposer`（没有开关）；mac 的 `screen_capture_kit_device_mac.mm` 写死 `config.showsCursor = YES`；getUserMedia（mandatory/optional `cursor:'never'`）、getDisplayMedia（`cursor:'never'` / `{exact:'never'}`，经 setDisplayMediaRequestHandler 给屏幕源）、`--enable-features=WebRtcAllowWgcUsingTexture,ZeroCopyDesktopCapture`、`--disable-gpu` 在 gwin 上抓出来全都带光标，getDisplayMedia 的 settings 一律报 `cursor:"always"`。WGC 只在 Win11 24H2+ 才用于整屏抓取（Server 2022 走 DXGI）。
   - 0.1.7 之后的做法：控制端默认「只显示对方的指针」（画面上隐藏本机指针，只剩画面里的一个指针，形状天然正确）；可切换「显示本机指针」（立即响应，CSS cursor 跟随对方形状；Windows 被控端用常驻 PowerShell 子进程调 GetCursorInfo 取形状，mac 被控端暂不支持形状）。
3. **谷歌云 Windows 默认 1024×768**：画面很糊不是编码问题，是对方屏幕本身小。分辨率菜单（改对方系统分辨率）要能处理这种情况。
4. **RDP 会话**：用户用远程桌面登录被控机时，分辨率等于 RDP 窗口大小（例如 1152×713）；RDP 断开后会话没有桌面可抓，需要 `tscon <会话id> /dest:console` 把会话切回控制台；DXGI DuplicateOutput 在 RDP 里会失败。
5. **接收端多等一个 RTT**（0.1.7 实测鼠标到画面 p50 约 460ms，其中 jitter buffer 约 200ms ≈ RTT）：WebRTC 的 JitterEstimator 在 60 秒内有 3 帧靠重传补齐后，就把 min(0.9×RTT, 200ms) 加进缓冲，60 秒没重传才撤掉（`video/timing/jitter_estimator.cc` kNackLimit / kRttMult / kNackCountTimeout），`jitterBufferTarget=0` 压不住。Electron 版用 field trial 关掉：`--force-fieldtrials=WebRTC-JitterEstimatorConfig/nack_limit:1000/`（计数最多到 3，永远达不到）；被控端再加 `WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/`，RTP 带 playout-delay 0/0，接收端走低延迟渲染（解码完立即显示，0.1.7 控制端也受益）。代价：弱网时偶尔一帧等重传会顿一下（freezeCount 变多），不再一直多等。Rust 版自己控接收缓冲时同理：不要因为重传把 RTT 加进播放延迟。
6. **抓屏帧率**：`getUserMedia` 的 `maxFrameRate` 定死了上限，之后 applyConstraints 调不上去（0.1.7 高清档实际只有 ~33fps）。之后按 60 抓，各档由编码器 maxFramerate 限（流畅 30、均衡 60、高清 60）。注意 gwin（无 GPU 的虚拟显卡）上 DXGI 抓屏本身就只有 ~33–43fps，测不出这一项的收益。
7. **ctrl 通道队头阻塞**：ctrl 可靠有序，丢一个包后面的消息全等重传（RTT 200ms、丢包时 ping p90 360–600ms、最大 700ms+）。之后加了不排序不重传的 `input` 通道专走鼠标移动（停下后经 ctrl 补发最后位置），同样网络下移动到达 p90 111ms、最大 125ms（RTT/2 ≈ 108）。
8. **编码器**：gwin 上 libvpx VP8 1080p 编码约 8ms，OpenH264（setCodecPreferences 优先 H.264）约 19ms，所以保持 VP8。有硬件编码器的机器 H.264 可能更快，没测。
9. **延迟测量**：`node test/latency/measure.mjs --ssh gwin [--dev-host] [--host-cdp]`（`--dev-host` 把本机 src/ 部署到 gwin 的开发版被控端 `%USERPROFILE%\ppdev\rt-dev`，独立 userData/设备 ID，不影响安装版）。gwin 到用户 Mac 的网络会在 RTT ~50ms（不丢包）和 ~200ms（丢包、重传）两种状态间切换，对比要在同一种状态下做。

## 网络

1. **macOS「本地网络」权限**：安装版没有 `NSLocalNetworkUsageDescription` 时局域网连接被系统直接拒（EHOSTUNREACH，几毫秒内返回），只能走中转。终端拉起的开发版继承终端的权限，所以开发时测不出来。Tauri 版 Info.plist 一样要加；被拒过的只能用户去「系统设置 › 隐私与安全性 › 本地网络」打开（Electron 版启动时探测到被拒会弹窗引导）。
2. **ad-hoc 签名**：TCC 授权（屏幕录制、辅助功能、本地网络）绑在签名上，每次更新都会丢，设置里开关却还显示开着。需要稳定签名。
3. **Clash TUN（用户 Mac 上开着）**：域名被解析成 198.18.x 假地址，WebRTC 流量被代理成 TCP，RTT 从几十 ms 变成 200ms+、丢包 7–13%，码率被自适应一路降到几百 Kbps，看起来就是「糊、卡」。用户的 Clash Verge 已加规则 `PROCESS-NAME,PP远程` / `PP远程 Helper` / `PP远程 Helper (Renderer)` → DIRECT。**Rust 版的进程名不同；WKWebView 的 WebRTC 流量走 `com.apple.WebKit.Networking` 进程**，PROCESS-NAME 规则对不上，要提前考虑（例如媒体走 Rust 端、或者检测到代理时提示）。
4. **mDNS**：Electron 版关掉了 WebRTC 的 `.local` 地址隐藏；WKWebView / WebView2 会把本机 IP 隐藏成 `.local`，Rust 端必须能解析（webrtc-rs MulticastDnsMode::QueryOnly），否则局域网直连失败。
5. 选中的候选对要写日志（类型、协议、网段），同网段却走中转时给用户提示原因。

## Windows 安装与运行

1. 安装方式混用（按用户 / 所有用户）会导致卸载失败；0.1.6 起 NSIS 一键安装、按用户、默认目录 `%LOCALAPPDATA%\Programs\ppdesk`。
2. 安装/卸载前要静默结束正在运行的程序（taskkill /F /T），否则卡在「请关闭」。
3. `/S` 静默升级后不会自动重新启动程序，自动更新要自己拉起。
4. 防火墙放行规则：按用户安装没有管理员权限，netsh 会失败，要静默忽略。
5. 读剪贴板可能卡住几十秒（RDP 剪贴板重定向），不要在主线程同步读，超时就暂停同步。
6. 被控期间要阻止系统睡眠/熄屏，否则测试机中途睡眠断网。
7. 普通权限进程无法操作 UAC 窗口和管理员程序；提示只对每个控制端说一次，别每次连接都弹。
8. PowerShell 脚本含中文要 UTF-8 BOM；老系统（2008 R2）只有 PowerShell 2.0，没有 Get-CimInstance。

## 协议兼容

- webrtc-rs 生成的 SDP 若 `a=msid:` 没有 stream id，Chromium 报「Failed to parse SessionDescription. a=msid: Missing stream ID in msid attribute」，连接直接失败（M2 测试时在用户屏幕上弹出过）。

## Rust 版路线（用户 2026-12-02 定）

- **第三阶段（M3）：控制端原生收流与显示。** 控制端不再用 WebView（WKWebView / WebView2）的 WebRTC 播放画面，改成 Rust 自己收流、硬件解码（mac VideoToolbox、Windows Media Foundation / D3D11）、直接渲染：收到一帧立即显示，自己控制接收缓冲（实测 WebView 的 jitter buffer 在有丢包重传时会多等约一个 RTT，约 190ms），参考 Parsec 的做法。目标是端到端延迟质的下降。界面（工具栏、菜单）仍可用 WebView 叠加。
- **参考项目 CrossDesk**（github.com/kunkundi/crossdesk，C++，GPL-3.0）：定位与 PP远程几乎相同（9 位 ID + 密码、自建服务器、P2P/TURN）。**GPL 有传染性，只看设计、文档和功能，不复制代码**（与 RustDesk AGPL 同样处理）。0.1.8 发布后派任务只读它的文档与公开设计，整理参考报告，重点三块：
  1. 低延迟方案：自研传输层 MiniRTC、H.265/AV1 硬件编解码、原生解码显示（对应上面的 M3）。
  2. Windows 服务模式：登录前远控、绕开 UAC 弹窗与管理员程序无法操作的问题（见下文「Windows 安装与运行」第 7 条）。
  3. Agent / MCP：让 AI 通过 MCP 观察和操作远程电脑、人可随时接管，和 prompt2app 的 AI 定位契合。
- **候选功能（参考 CrossDesk，待排期）**：局域网 IP 直连（不经服务器，IP + 端口 + 密码）、可信设备（密码之外校验设备密钥）、浏览器当控制端、桌面墙（多设备预览 / 群控 / 批量发文件）、手机控制端（已在计划内）。

## 被控端最小化后卡死（0.1.7，2026-12-02 用户实测复现）

- 现象：被控端把 PP远程 主窗口最小化，控制端画面掉到约 1 fps、操作没反应。被控端日志里 host 页面的每 10 秒统计、码率调整全部停写，光标同步 0 次/s。
- 原因：抓屏/发送在一个隐藏窗口（show:false）里，`backgroundThrottling:false` 只管该页的定时器节流；主窗口最小化后 Chromium 认为程序整体在后台，渲染进程降优先级、被遮挡窗口被冻结。
- 修复：主进程加 `disable-renderer-backgrounding`、`disable-background-timer-throttling`、`disable-backgrounding-occluded-windows`。在 gwin 上用安装版带这三个参数启动验证过：最小化后统计、ABR、光标同步照常。
- e2e 抓不到：Playwright 启动 Electron 默认带这几个开关。真机回归用 `pp-min` 计划任务（ShowWindow(hWnd, 6)）在会话中最小化主窗口。
- Rust 版提醒：如果被控端有任何逻辑（信令、数据通道、定时器）放在 WebView2 / WKWebView 里，窗口隐藏或最小化时一样会被挂起（WebView2 `IsVisible=false` 会触发 TrySuspend 类行为）；关键路径要放在 Rust 侧。
