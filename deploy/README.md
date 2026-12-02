# PP远程 服务端部署（信令 wss + TURN 中转）

一台 VPS 上用 Docker Compose 跑三个服务：

| 服务 | 作用 | 对外端口 |
|---|---|---|
| `caddy` | 自动申请 Let's Encrypt 证书，把 `wss://域名` 反代到信令服务器 | 80/TCP、443/TCP（或 `WSS_PORT`） |
| `signal` | 信令服务器（`server/`），只在 compose 内部网络监听 | 无（只经 caddy） |
| `coturn` | STUN + TURN 中转，用宿主机网络 | 3478/UDP+TCP、5349/TCP（或 443）、49160-49999/UDP |

客户端先尝试点对点直连（局域网、或两端 NAT 能打洞时），连不上时自动改走 TURN 中转：优先 UDP 3478，UDP 被限速/封锁时回落 TCP 3478，再不行走 TLS（`turns:`）。控制端工具栏会显示「直连」或「中转 UDP/TCP/TLS」。

## 1. 选服务器：跨境场景选香港 / 东京 CN2

典型场景：被控 Mac 在日本，控制端在中国大陆。中转服务器要放在**两端都能稳定访问**的地方：

- **香港或东京**，线路选 **CN2 GIA**（或标明「三网优化」「CN2」的线路）。普通国际线路晚高峰丢包严重，远控会卡。
- 带宽：中转时画面流量都经过服务器。「均衡」档约 5 Mbps，「高清」12 Mbps；同时中转 N 路就要 N 倍带宽。按流量计费的机器注意费用。弱网时被控端会自动降码率。
- 配置：1 核 1GB 足够（TURN 中转主要吃带宽，不吃 CPU）。
- 系统：Debian 12 / Ubuntu 22.04+，装好 Docker：`curl -fsSL https://get.docker.com | sh`

> 大陆的 VPS 需要备案才能用 80/443 跑 HTTPS，且对端在海外时国际出口同样拥堵，所以推荐香港/东京。

## 2. 域名解析

准备一个域名，例如 `ppdesk.example.com`，添加 **A 记录** 指向 VPS 公网 IP（如果用 Cloudflare，**关闭小黄云代理**，设为「仅 DNS」，否则 TURN 连不上）。

```bash
dig +short ppdesk.example.com   # 应返回 VPS 的公网 IP
```

## 3. 开放端口（云厂商安全组 + 系统防火墙都要放行）

| 端口 | 协议 | 用途 |
|---|---|---|
| 80 | TCP | Let's Encrypt 证书验证、跳转 https |
| 443 | TCP | `wss://` 信令（方案 A）或 `turns:` 中转（方案 B） |
| 3478 | **UDP + TCP** | STUN / TURN（`turn:…?transport=udp` / `tcp`） |
| 5349 | TCP | `turns:` TLS 中转（方案 A） |
| 8443 | TCP | 仅方案 B：`wss://` 信令 |
| 49160-49999 | UDP | TURN 中转端口段（`MIN_PORT`-`MAX_PORT`） |

Ubuntu ufw 示例（方案 A）：

```bash
ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 3478 && ufw allow 5349/tcp && ufw allow 49160:49999/udp
```

### 443 二选一

TCP 443 只能被一个程序占用：

- **方案 A（默认）**：`WSS_PORT=443` 给信令，`TURNS_PORT=5349` 给 TURN TLS。客户端填 `wss://ppdesk.example.com`。大多数网络够用。
- **方案 B**：`TURNS_PORT=443` 给 TURN TLS，`WSS_PORT=8443` 给信令。客户端填 `wss://ppdesk.example.com:8443`。适合只放行 443 的公司网络或 UDP/非常用端口被严重 QoS 的线路——此时中转流量看起来和普通 HTTPS 一样。

两个都想用 443：给 VPS 再加一个 IP、用另一个域名指过去，或用 SNI 分流（超出本文范围）。

## 4. 启动

```bash
git clone https://github.com/prompt2app/ppdesk.git && cd ppdesk/deploy
cp .env.example .env
openssl rand -hex 32          # 生成 TURN_SECRET，填进 .env
vi .env                       # 至少改 DOMAIN、TURN_SECRET；方案 B 改 WSS_PORT/TURNS_PORT
docker compose config -q      # 校验配置
docker compose up -d --build
docker compose logs -f        # 看到 caddy 申请证书成功、coturn「使用证书 …」即可
```

- **云服务器网卡上只有内网 IP**（阿里云/腾讯云 VPC、AWS 等，`ip addr` 看不到公网 IP）时，必须在 `.env` 里填 `EXTERNAL_IP=公网IP`（或 `公网IP/内网IP`），否则中转地址是内网 IP，客户端连不上。普通 VPS 网卡上就是公网 IP，不用填。
- coturn 启动时会等 caddy 申请到证书（最多 3 分钟），用同一张证书提供 `turns:`。证书 60 天左右会自动续期，**coturn 不会自动重新加载**，建议加个每月重启的定时任务：
  ```bash
  echo '0 4 1 * * root cd /path/to/ppdesk/deploy && docker compose restart coturn' > /etc/cron.d/ppdesk-coturn
  ```
- TURN 认证用 coturn 的 `use-auth-secret`（TURN REST API）：信令服务器给每台设备签发 `用户名=过期时间戳:设备ID`、`密码=base64(HMAC-SHA1(TURN_SECRET, 用户名))` 的临时凭证，默认 24 小时有效（`TURN_TTL`），客户端过半时自动续期、重连时重新获取。泄露的凭证过期即失效，不用改密码。
- coturn 配置模板在 `coturn/turnserver.conf.template`：已禁止中转到内网/本机地址（`denied-peer-ip`，防止被当成跳板访问 VPS 内网），限制单会话码率 `MAX_BPS`、每设备分配数 `USER_QUOTA`、总分配数 `TOTAL_QUOTA`、总带宽 `BPS_CAPACITY`，按需在 `.env` 里调整。
- 升级：`git pull && docker compose up -d --build`。设备存档在 `signal-data` 卷里。

## 5. 客户端设置

两台电脑的 PP远程 都打开「菜单 → 设置 → 信令服务器地址」，填：

- 方案 A：`wss://ppdesk.example.com`
- 方案 B：`wss://ppdesk.example.com:8443`

保存后「本机」页的信令服务器显示「已连接」「已加密」。STUN/TURN 地址和凭证由服务器自动下发，客户端不用配。

## 6. 验证

**自带检查脚本**（任意装了 Node 22 的电脑上运行，最好就在控制端所在网络里跑）：

```bash
node deploy/check.mjs wss://ppdesk.example.com
```

会依次检查：HTTPS 健康检查 → 信令注册 → 下发的 iceServers → STUN（拿到本机公网地址）→ **用临时凭证真实申请一次 UDP 中转**（验证 TURN_SECRET 两边一致）→ TCP 3478 → TLS `turns:` 证书。最后打印一组可用于 trickle-ice 页面的凭证。（脚本会注册一个临时设备 ID，长期不上线会被自动清理。）

**trickle-ice 页面**：浏览器打开 <https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/>，删掉默认服务器，把脚本打印的 TURN URI、username、credential 填进去，点「Gather candidates」：

- 出现 `srflx` 候选 → STUN 正常
- 出现 `relay` 候选 → TURN 正常（`Protocol` 列 udp/tcp 分别对应不同 URI；只填 `turns:` 地址可单独验证 TLS）
- 只有 `host` 候选 → 端口没放行、`EXTERNAL_IP` 没填，或凭证不对（看 `docker compose logs coturn`）

**实际远控**：控制端工具栏统计区显示「直连」表示点对点；「中转 UDP」「中转 TCP」「中转 TLS」表示经过这台服务器及所用协议。出现「自动降码率」表示被控端检测到丢包，已临时降低码率，网络恢复后会自动回升。

## 不用 Docker

- 信令：见根目录 README「部署信令服务器」，设置 `TURN_HOST=域名`、`TURN_SECRET=…`、`TRUST_PROXY=1`，前面放 Nginx/Caddy 反代 wss。
- coturn：`apt install coturn`，把 `coturn/turnserver.conf.template` 里的 `__XXX__` 占位符手工替换后存为 `/etc/turnserver.conf`，`cert`/`pkey` 指向你的证书，`systemctl restart coturn`。

## 已有 Caddy（80/443 被占用）的服务器

服务器上已经跑着别的 Caddy 时，不要再起一个 Caddy，改用 `docker-compose.external-caddy.yml`，只跑信令（`127.0.0.1:7788`）和 coturn：

1. `.env` 里额外填 `CADDY_DATA_VOLUME=<已有 Caddy 的数据卷名>`（`docker volume ls` 查），coturn 从里面读证书；
2. 在已有的 Caddyfile 里加一段并 `caddy reload`：
   ```
   desk.example.com {
       reverse_proxy 127.0.0.1:7788
   }
   ```
3. `docker compose -f docker-compose.external-caddy.yml --env-file .env up -d --build`；
4. 证书申请下来后 `docker restart ppdesk-coturn-1`，让 coturn 带上 TLS（5349）。
