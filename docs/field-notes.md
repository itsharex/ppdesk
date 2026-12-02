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

## 被控端远程点最小化后卡死（0.1.7，2026-12-02 用户实测复现）

- 现象：控制端远程点被控端（Windows）上 PP远程 主窗口右上角的「最小化」，整个被控端卡死：控制端画面约 1 fps、操作没反应、光标同步 0 次/s，几分钟后控制端提示「网络连接已中断」；服务器上被控端也会显示「对方不在线」。
- 真正原因（看 gwin 的 `%APPDATA%\PP远程\logs\ppdesk.log` 得出）：卡住的是**主进程 UI 线程**，不是 host 页面。host 页面每 10 秒的 [视频] 统计都带着渲染进程时间戳照常生成（4:05:46、4:05:56……），但这些日志要经主进程写文件，16:05:37–16:09:44 一条没写，主进程恢复后一次性补写。
  - 输入注入原来在主进程做（host 页面 → IPC → `input.js`，nut-js / libnut，Windows 上是 SendInput）。
  - 注入的「按下」落在主进程**自己拥有的窗口**的非客户区（标题栏按钮）时，Windows 的 DefWindowProc 在该线程里进入模态跟踪循环，一直等到鼠标抬起；这期间 Electron 主进程的 JS / IPC 都不处理，「抬起」永远注入不了——自己等自己。
  - 同类情形：拖 PP 窗口标题栏、拖边框调大小、点最大化/关闭、点系统菜单等。主进程里的光标轮询（`screen.getCursorScreenPoint`）、信令心跳也一起停，所以控制端光标 0 次/s、服务器判离线。
- 修复（fix/input-utility）：输入注入移到 Electron `utilityProcess`（`src/main/input-worker.js`），主进程用 `MessageChannelMain` 给每个已认证会话的 host 页面和注入子进程之间建一条直连 MessagePort，输入事件 renderer → 子进程直接走，不经主进程 UI 线程；主进程卡在模态循环里时「抬起」照常注入，模态循环随即结束。Windows 上光标位置和指针形状（cursor-shape.js 的常驻 PowerShell）也改由子进程取，主进程卡住时控制端照样看得到光标在动、形状在变。
  - 开关：Windows 默认启用；mac 默认仍在主进程注入（辅助功能权限归属未经真机验证），`PPDESK_INPUT_UTILITY=1` 强制启用、`=0` 强制关闭。
  - 子进程启动失败 / nut-js 加载失败 / 崩溃：自动回退主进程注入（日志 `[input-utility]`）。启动超时、启动后立即退出、运行中崩溃都只算一次失败，下次会话重启子进程；连续失败 3 次才本次运行停用，子进程正常服务完一个会话就清零。nut-js 加载失败这种确定性错误直接停用。
  - 崩溃时子进程记的「仍按着的键 / 鼠标键」会随进程丢失，而 SendInput 注入的按下状态不会因注入进程退出而恢复。所以子进程每次按下状态变化都把 code 和键号同步给主进程，崩溃时主进程按最后同步的状态补抬起（input-log 里是 `release-all`、`why:'utility-exit'`）。host-preload 也监听 port 的 close 事件，尽早改走 IPC。
  - 本机验证：`node test/e2e/input-block.mjs` 在主进程里 busy-wait 3 秒模拟 UI 线程卡住，期间控制端的移动、按下、抬起、按键都由子进程注入（`--control` 对照组走主进程注入，阻塞期间一条都注入不了）。
- 真机验证（gwin，Windows Server 2022，1920×1080 / 100% 缩放，2026-12-02）：
  - 基线 0.1.7 安装版：从控制端远程点 PP 主窗口的最小化按钮 6 次，4 次卡住——主进程写日志空档 18 s / 132 s / 55 s / 49 s，控制端画面 1 fps；132 s 那次控制端约 114 s 时「连接已断开」，主进程恢复后才记「心跳超时，重连」。另 2 次只有几秒抓屏降帧。卡住期间窗口一直没最小化。
  - 「自己等自己」的直接证据：卡住 49 s 时，让**事先常驻**在桌面会话里的另一个进程 SendInput 一次左键抬起：17:46:07.324 注入，主进程 17:46:07.335 恢复写日志（11 ms 后），窗口随即最小化。
  - 坑：卡住时如果**临时**在桌面会话里起一个进程（计划任务起 PowerShell 查窗口），前台切换会把模态循环打断，主进程也会恢复，但窗口不会最小化。用户那边「卡几分钟后自己好了」多半也是这类原因。验证时不要用临时起的进程去判断。
  - 修复版（打包后的 app.asar，独立副本、独立 userData）：子进程从 app.asar 启动，libnut-win32 从 app.asar.unpacked 加载，日志「nut 主屏 1920×1080，主显示器物理 1920×1080」。远程点最小化、拖标题栏移动、点最大化再还原、拖右边框调宽、点关闭（关到托盘）：主进程日志无空档，窗口行为正确，控制端一直 29 fps。标题栏右键弹系统菜单期间主进程照样停住（菜单也是模态循环），由子进程注入 Esc 后结束。
  - 桌面上按住左键拖选、同时按住 Shift 时直接关掉控制端：子进程记「会话输入通道关闭 … session-end」，桌面选框消失，之后再挪光标选框不跟随（左键已抬起）。
  - 杀掉注入子进程：主进程记「子进程已退出…本会话改回主进程注入」，当前会话继续可控；下一次会话重新启动子进程，通路回到 utility。
  - 审查修复后复测（变基到含「同步指针形状」的 main）：指针形状经子进程同步（窗口右边框 ew-resize、右下角 nwse-resize、桌面箭头，控制端「显示本机指针」时形状跟着变；PowerShell 轮询进程的父进程是注入子进程）。按住 Shift + 左键在桌面拖选时杀掉注入子进程：杀之前会话 1 里 GetAsyncKeyState 读到左键、Shift 都按着，杀之后都已抬起，日志「子进程退出时仍按着 1 个键、1 个鼠标键，由主进程抬起」；下一次会话子进程重启，再远程点最小化照常最小化、日志无空档，会话结束时「失败计数（1）清零」。
- 之前的误判：f59649d 以为是 Chromium 把渲染进程当后台降级，给主进程加了 `disable-renderer-backgrounding`、`disable-background-timer-throttling`、`disable-backgrounding-occluded-windows`。当时用计划任务 `ShowWindow(hWnd, 6)` 直接最小化没复现卡死——那条路径根本不经过模态循环，所以验证不成立。三个开关保留作加固（隐藏窗口被遮挡/后台时不降级），但不是这次卡死的原因。真机回归要**从控制端远程点**被控端 PP 窗口的最小化按钮、拖它的标题栏。
- e2e 抓不到：Playwright 启动 Electron 默认带上面几个开关，而且 e2e 用假输入，不会真的点到自己的窗口。
- Rust 版提醒：
  - **输入注入不能放在拥有窗口的 UI 线程。** Tauri 的主线程跑事件循环、拥有所有窗口；在它上面（或任何拥有窗口的线程上）SendInput，远程点到自己窗口的标题栏 / 拖边框时会同样自锁。注入放独立线程（不创建窗口）或独立进程。
  - 光标轮询、信令心跳、数据通道处理也不要依赖 UI 线程，否则模态循环期间控制端看不到光标、服务器判离线。
  - 被控端的逻辑（信令、数据通道、定时器）如果放在 WebView2 / WKWebView 里，窗口隐藏或最小化时一样可能被挂起（WebView2 `IsVisible=false` 会触发 TrySuspend 类行为）；关键路径要放在 Rust 侧。

## 滚动卡、流畅档掉 480p、TURN 486（0.1.8 → 0.1.9，2026-12-02 gwin 实测）

测试：本机控制端 → gwin 独立副本被控端（直连 srflx，RTT 约 55ms），Edge 打开维基长文，慢 / 中 / 快速滚轮滚动和拖窗口各 25 秒，控制端每秒记解码帧率、分辨率、码率，被控端 `[视频]` 日志带 QP、每帧大小、每帧编码耗时。

1. **滚动卡的真正原因因档而异**，看 `[视频]` 行的 QP 和编码耗时分得清：
   - VP8 1080p 中速 / 快速滚动：QP 106（接近上限），每帧 40–60KB，编码耗时 25–55ms，被码率卡到 6–9fps（frame dropper 丢帧）。滚动内容 VP8 预测不好，是「码率不够」不是「CPU 不够」。
   - AV1（libaom）1080p：中速滚动每帧 10–17ms、约 34fps、只要 1.5 Mbps，比 VP8 好得多；快速滚动每帧 110–140ms，**CPU 不够**（gwin 4 核无 GPU），1–4fps。
   - 720p 时两者都能到 30fps 左右（VP8 每帧约 15ms、4–5 Mbps）。
   - 结论：AV1 优先，AV1 太慢几秒内退回 VP8，仍跟不上再降分辨率（1080 → 900 → 720）。不要只看 fps 判断原因。
2. **AV1 退回判断的坑**：编码器慢到一秒一帧都出不来时，那一秒 getStats 里 framesEncoded 没变，算不出每帧耗时；第一版把这种秒当「正常」清零了计数，结果 AV1 1fps 卡了 40 秒才退回。没出帧的秒要沿用上一次的耗时。
3. **AV1 卡住时不要先降分辨率**：先降分辨率 AV1 仍然很慢（720p 快速滚动每帧也要 35–50ms），白降了；先换 VP8，再看要不要降。
4. **流畅档掉 480p / 360p 是 0.1.8 自己设的**：`contentHint='motion'` + `degradationPreference='maintain-framerate'`，WebRTC 按 QP 自动降分辨率（720 → 480 → 360，日志「受限 bandwidth」）。改成三档都 `detail` + `maintain-framerate-and-resolution`，WebRTC 不再降分辨率，我们自己最后才降并提示。
5. **恢复分辨率不能只等「画面平静」**：拖窗口时一直在出帧，采集帧率总是高的，只看平静就永远停在低分辨率。加了「编码很宽裕」也算（编码跟上、QP 低、按恢复后像素数折算编码耗时够用）。
6. **起滚瞬间带宽估计崩**（只在一次 AV1 测试里出现过，VP8 延迟测试里也见过一次「目标 65 Kbps」）：静止画面时实际发送只有十几 Kbps，突然来一帧几十 KB 的大帧，延迟型拥塞检测判过载，新估计 ≈ 0.85 × 最近实际发送码率，一下子掉到几十到几百 Kbps，20–30 秒才爬回来。JS 层没有好办法（不能设最低码率；SDP 的 x-google-min-bitrate 会在真拥塞时加重丢包），没改，留作观察。
7. **TURN 486（配额用完）**：
   - 0.1.8 被控端 `bundlePolicy` 默认 balanced，每会话申请两套候选 × udp/tcp/tls = 6 个中转分配，正好等于线上 `USER_QUOTA=6`。
   - 控制端点「断开」/ 关窗口、被控端结束会话时，0.1.8 直接销毁窗口，**页面里的 RTCPeerConnection 没 close，UDP 中转分配不释放**（TCP / TLS 随连接关闭释放），要等 coturn 10 分钟后过期。本机 TURN 实测：0.1.8 断开后分配一直不释放；0.1.9 断开 125–220ms 内释放。
   - 0.1.9：两端 `max-bundle`（每端每会话 3 个），所有关闭路径都先 `pc.close()` 再销毁窗口（被控端主进程发本地 bye，页面关完回 `session:tornDown`，最多等 500ms）。gwin 连续快速连接 / 断开 10 次：两端 0 次 486，被控端每次都有 3 个中转候选；同时段 coturn 日志分配 +44 / −48（及时释放）。同一 gwin 上 0.1.8 代码跑完两次会话后第三次就出现 `turns:…:5349?transport=tcp 486`。
   - 线上配额放宽见 `deploy/UPGRADE-0.1.9.md`（未上线）。coturn 日志里的 Global allocation count 不准（被拒的分配也加 1）。
8. **Clash TUN 下 TCP / TLS 中转连不上**：用户 Mac 开着 Clash 时，控制端 `turn:…?transport=tcp` 和 `turns:…:5349` 都报 701 Failed to establish connection，只剩 UDP 中转候选（每会话 1 个）。直连能通时没影响，UDP 被封的网络里会连不上中转。
