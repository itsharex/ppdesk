# PP远程 PPDesk 信令服务器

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
| `ICE_SERVERS` | `[]` | JSON 数组，注册成功时下发给客户端；非法时回落默认值（空）。不再默认 Google STUN（大陆不可达） |
| `TURN_HOST` | 空 | TURN 域名，自动生成 `stun:H:3478`、`turn:H:3478?transport=udp`、`turn:H:3478?transport=tcp`、`turns:H:443?transport=tcp` |
| `TURN_PORT` / `TURNS_PORT` | `3478` / `443` | 自动生成地址的端口；`TURNS_PORT=0` 不生成 `turns:` |
| `TURN_URL` | 空 | 直接指定 TURN 地址（逗号分隔，优先于 TURN_HOST）；自动补同主机同端口的 `stun:` |
| `TURN_SECRET` / `TURN_TTL` | 空 / `86400` | coturn `use-auth-secret` 方式：注册时为每台设备签发临时凭证（`username=过期时间戳:deviceId`，`credential=base64(HMAC-SHA1(secret, username))`），`registered` 带 `iceTtl`；客户端可发 `ice-refresh` 续期（每分钟 1 次） |
| `TURN_USER` / `TURN_PASS` | 空 | 静态凭证（兼容旧配置；设了 TURN_SECRET 时忽略） |
| `TRUST_PROXY` | 空 | 设为 `1` 时，若直连方是回环/内网地址（反代），用 `X-Forwarded-For` 最后一个地址作客户端 IP |

## 规则摘要

- 注册：首次分配 9 位 ID（首位非 0、不重复）+ 32 字节随机 deviceKey；之后带 id/key 重注册，sha256 校验通过才沿用该 ID，否则分配新 ID。同一 ID 新连接上线时旧连接先收到 `kicked` 再被关闭（close code 4001）。
- connect：目标需在线；不能连自己；每个控制端同时最多 5 个未结束会话；每个 IP 每分钟最多 30 次 connect。错误以 `connect-error` 返回（`offline`/`self`/`rate-limited`/`invalid`）。
- signal：只有会话两端能互发，服务器原样转发 `data` 并附 `from`。
- bye：转发给另一端并删除会话；任一端断线，服务器给其所有会话的对端发 `bye`（reason `peer-offline`）。
- 心跳：应用层 `ping`→`pong`；协议层服务器每 30s 发 ws ping，60s 内无任何响应则断开。
- 单条消息上限 64KB（超出回 `error`，超过 1MB 直接断开）；非法 JSON、二进制帧、未知类型、未注册就发业务消息都回 `{type:'error', message}`，连接保持。

## Docker

```bash
docker build -t ppdesk-server server/
docker run -d --name ppdesk-server -p 7788:7788 -v ppdesk-data:/data \
  -e TURN_HOST=turn.example.com -e TURN_SECRET=与coturn相同的密钥 \
  ppdesk-server
```

公网部署建议放在 Nginx/Caddy 后面启用 `wss://`（需要转发 `Upgrade`/`Connection` 头），并设置 `TRUST_PROXY=1`。跨网络（对称 NAT）连接需要自建 TURN（如 coturn）。一键部署信令 + Caddy + coturn 见仓库根目录 [deploy/](../deploy/README.md)。
