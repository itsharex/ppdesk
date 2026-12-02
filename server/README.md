# 易连远程 EasyDesk 信令服务器

Node 22 + [ws](https://github.com/websockets/ws)。负责设备注册（分配 9 位设备 ID）、在线状态、会话建立与 WebRTC 信令转发。服务器**不接触验证码**，验证在被控端用挑战-应答完成；音视频和输入走 WebRTC 点对点，不经过服务器。

协议见仓库根目录 `SPEC.md` 第 4 节。

## 运行

```bash
cd server
npm install
npm start            # 默认 ws://0.0.0.0:7788
npm test             # node --test，测试在 8877 端口起真实服务器（可用 TEST_PORT 覆盖）
```

健康检查：`GET /health` →

```json
{"ok":true,"online":2,"connections":2,"sessions":1,"devices":15,"uptime":3600}
```

`online` 为已注册在线设备数，`connections` 为 WebSocket 连接数（含未注册），`sessions` 为进行中的会话数，`devices` 为存档中的设备总数。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口（HTTP 与 WebSocket 共用） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_FILE` | `./data/devices.json` | 设备存档（只存 deviceKey 的 sha256；原子写：写 tmp 再 rename） |
| `ICE_SERVERS` | `[{"urls":"stun:stun.l.google.com:19302"},{"urls":"stun:stun.qq.com:3478"}]` | JSON 数组，注册成功时下发给客户端；非法时回落默认值 |
| `TURN_URL` / `TURN_USER` / `TURN_PASS` | 空 | 可选，追加一个 TURN 服务器到 iceServers；`TURN_URL` 可逗号分隔多个地址 |
| `TRUST_PROXY` | 空 | 设为 `1` 时用 `X-Forwarded-For` 第一个地址作客户端 IP（放在 Nginx 等反代后面时用于按 IP 限流） |

## 规则摘要

- 注册：首次分配 9 位 ID（首位非 0、不重复）+ 32 字节随机 deviceKey；之后带 id/key 重注册，sha256 校验通过才沿用该 ID，否则分配新 ID。同一 ID 新连接上线时旧连接先收到 `kicked` 再被关闭（close code 4001）。
- connect：目标需在线；不能连自己；每个控制端同时最多 5 个未结束会话；每个 IP 每分钟最多 30 次 connect。错误以 `connect-error` 返回（`offline`/`self`/`rate-limited`/`invalid`）。
- signal：只有会话两端能互发，服务器原样转发 `data` 并附 `from`。
- bye：转发给另一端并删除会话；任一端断线，服务器给其所有会话的对端发 `bye`（reason `peer-offline`）。
- 心跳：应用层 `ping`→`pong`；协议层服务器每 30s 发 ws ping，60s 内无任何响应则断开。
- 单条消息上限 64KB（超出回 `error`，超过 1MB 直接断开）；非法 JSON、二进制帧、未知类型、未注册就发业务消息都回 `{type:'error', message}`，连接保持。

## Docker

```bash
docker build -t easydesk-server server/
docker run -d --name easydesk-server -p 7788:7788 -v easydesk-data:/data \
  -e TURN_URL=turn:turn.example.com:3478 -e TURN_USER=user -e TURN_PASS=pass \
  easydesk-server
```

公网部署建议放在 Nginx/Caddy 后面启用 `wss://`（需要转发 `Upgrade`/`Connection` 头），并设置 `TRUST_PROXY=1`。跨网络（对称 NAT）连接需要自建 TURN（如 coturn）。
