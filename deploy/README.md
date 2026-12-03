# 自建 PP远程 服务器

自己的服务器自己用：不限人数，不和别人抢官方免费服务器的名额。一台 1 核 1G 的 Linux 云服务器就够。

## 三步部署

**1. 准备一台云服务器**

- 系统：Ubuntu 20.04+ / Debian 11+ / CentOS 8+ 等常见 Linux。
- 地区：两边都在国内选国内机房；跨境（比如一边在日本、一边在国内）选**香港或东京**，线路选 CN2。
- 带宽：大部分连接是点对点直连，不经过服务器；直连不通时才走服务器中转，一路约 2–5 Mbps。

**2. 在云服务器控制台的「安全组 / 防火墙」里放行端口**

| 协议 | 端口 |
|---|---|
| TCP | 80、443、3478、5349 |
| UDP | 3478、49160-49999 |

**3. 登录服务器，运行一条命令**

```bash
curl -fsSL https://raw.githubusercontent.com/prompt2app/ppdesk/main/deploy/install.sh | sudo bash
```

脚本会自动装好 Docker、生成密钥、申请 HTTPS 证书并启动服务，最后打印服务器地址，比如 `wss://1-2-3-4.sslip.io`。

- 没有域名也能用：自动使用免费域名 `公网IP.sslip.io`。
- 想用自己的域名：先把域名 A 记录指向服务器 IP（用 Cloudflare 要关掉小黄云），再运行
  `curl -fsSL https://raw.githubusercontent.com/prompt2app/ppdesk/main/deploy/install.sh | sudo bash -s -- ppdesk.example.com`

## 客户端填地址

两台电脑的 PP远程 都打开「菜单 → 设置 → 信令服务器地址」，填脚本打印的地址并保存。「本机」页显示「已连接」「已加密」就可以用了。

## 常用操作

| 要做什么 | 怎么做 |
|---|---|
| 升级到最新版 | 重新运行安装命令（密钥和配置保留不变） |
| 看日志 | `cd /opt/ppdesk/deploy && docker compose logs -f` |
| 改配置 | 编辑 `/opt/ppdesk/deploy/.env`，然后 `docker compose up -d` |
| 限制同时远程的人数 | `.env` 里设 `MAX_TOTAL_SESSIONS=20`（0 = 不限） |
| 限制中转带宽 | `.env` 里设 `BPS_CAPACITY`（总带宽，字节/秒，如 30Mbps 填 3750000）、`MAX_BPS`（每路上限） |
| 检查服务器 | 任意装了 Node 22 的电脑运行 `node deploy/check.mjs wss://你的地址`，7 项全过即正常 |

连不上时先查：安全组端口是否都放行了（最常见）；电脑上开着 Clash 等代理软件时，给服务器地址加直连规则。

---

## 进阶

### 已有 Nginx / Caddy（80、443 被占用）

一键脚本发现 80/443 被别的程序占用时会停下来。这时改用 `docker-compose.external-caddy.yml`，只跑信令（`127.0.0.1:7788`）和中转：

1. `git clone https://github.com/prompt2app/ppdesk.git && cd ppdesk/deploy && cp .env.example .env`，填 `DOMAIN`、`TURN_SECRET`（`openssl rand -hex 32`），网卡上只有内网 IP 的云服务器还要填 `EXTERNAL_IP=公网IP`；
2. 在现有网站服务里把 `wss://域名` 反代到 `127.0.0.1:7788`（Caddy：`desk.example.com { reverse_proxy 127.0.0.1:7788 }`；Nginx 记得转发 `Upgrade`/`Connection` 头）；
3. Caddy 用户在 `.env` 里填 `CADDY_DATA_VOLUME=<Caddy 数据卷名>`，中转服务会复用它的证书；
4. `docker compose -f docker-compose.external-caddy.yml --env-file .env up -d --build`。

### 只放行 443 的公司网络

默认信令用 443、TLS 中转用 5349。要让中转也走 443（流量看起来和普通 HTTPS 一样）：`.env` 里设 `TURNS_PORT=443`、`WSS_PORT=8443`，安全组放行 8443，客户端地址改成 `wss://域名:8443`。

### 不用 Docker

- 信令：`server/` 目录 `npm install && node index.js`，环境变量 `TURN_HOST=域名`、`TURN_SECRET=…`、`TRUST_PROXY=1`，前面放 Nginx/Caddy 反代 wss。
- 中转：`apt install coturn`，把 `coturn/turnserver.conf.template` 里的 `__XXX__` 占位符替换后存为 `/etc/turnserver.conf`，`systemctl restart coturn`。

### 工作原理

| 服务 | 作用 | 端口 |
|---|---|---|
| `caddy` | 自动申请证书，把 `wss://域名` 转给信令 | 80、443 |
| `signal` | 信令：设备注册、牵线、下发中转临时凭证 | 只在内部 |
| `coturn` | STUN + TURN 中转（直连不通时用） | 3478、5349、49160-49999 |

- 中转凭证是临时的（默认 24 小时，`TURN_TTL`），泄露了过期就失效；`TURN_SECRET` 两个服务共用。
- 中转服务禁止转发到内网和本机地址，防止被当成跳板。
- 证书由 Caddy 自动续期（约 60 天一次）；中转服务只在启动时读证书，脚本装了每月 1 号凌晨 4 点重启它的 systemd 定时器（`systemctl list-timers ppdesk-coturn-restart.timer` 查看）。
- 国内服务器拉 Docker 镜像可能很慢，需要先配置镜像加速；国内机房用 80/443 跑网站一般要求域名备案。
