# 0.1.9 服务器侧调整：TURN 中转配额（待上线）

客户端 0.1.9 已经修好了 TURN 486 的主要原因：每个会话的中转分配减半（max-bundle），会话结束时先关闭连接、立即释放分配。
线上 coturn 的配额偏紧，0.1.8 及以前的客户端还会继续漏分配，建议同时放宽。**这一步要重启 coturn，正在走中转的会话会断开**，
挑低峰时段做。信令服务不用动。

## 线上现状（2026-12-02 只读查看）

- 部署目录 `/srv/ppdesk/deploy`，compose 项目名 `ppdesk`，用的是 `docker-compose.external-caddy.yml`，容器 `ppdesk-coturn-1`（coturn/coturn:4.6）
- `.env`：`USER_QUOTA=6`、`TOTAL_QUOTA=60`、`MAX_BPS=500000`、`BPS_CAPACITY=6250000`
- `coturn/turnserver.conf.template`、`coturn/run.sh` 与仓库 main 分支一致

## 为什么要改

| 项 | 现在 | 问题 | 建议 |
|---|---|---|---|
| `USER_QUOTA`（每台设备同时最多几个中转分配） | 6 | 0.1.8 被控端每次会话一下子申请 6 个（两套 × udp/tcp/tls），正好顶满；上一次会话没释放的分配要 10 分钟才过期，连续快速连接 5–6 次就 486，中转候选全没了。0.1.9 每端每会话 3 个，同时被控 + 控制别人就要 6 个 | **24** |
| `TOTAL_QUOTA`（全服务器） | 60 | 每个会话两端最多 6 个，按 60 算只够约 10 个会话同时能用中转；旧客户端漏的分配也占着 | **300**（中转端口段 49160–49999 有 840 个） |
| `MAX_BPS`（单个中转会话，字节/秒） | 500000（≈4 Mbps） | 比「均衡」档 5 Mbps、「高清」档 12 Mbps 都低，走中转的用户画质被卡在 4 Mbps | 可选：**1000000**（≈8 Mbps，够均衡档）；总带宽仍由 `BPS_CAPACITY=6250000`（50 Mbps）兜底。按 VPS 带宽决定，不改也能用 |
| 模板里的 `no-loopback-peers` | 有 | coturn 4.6 已不认，启动日志 `WARNING: Bad configuration format: no-loopback-peers`；本机地址本来就由 `denied-peer-ip` 禁止 | 删掉（本分支已删） |

说明：coturn 日志里的「Global turn allocation count」不可信（被 486 拒绝的分配也会加 1、之后不减），看实际占用用 `ss -uanp | grep turnserver | wc -l`。

## 上线步骤

在 p2a-runner 上：

```bash
cd /srv/ppdesk/deploy
sudo cp .env .env.bak-0.1.9
sudo cp coturn/turnserver.conf.template coturn/turnserver.conf.template.bak-0.1.9

# 1) 配额（MAX_BPS 那行按需要决定改不改）
sudo sed -i -e 's/^USER_QUOTA=.*/USER_QUOTA=24/' -e 's/^TOTAL_QUOTA=.*/TOTAL_QUOTA=300/' .env
# sudo sed -i 's/^MAX_BPS=.*/MAX_BPS=1000000/' .env
sudo grep -E '^(USER_QUOTA|TOTAL_QUOTA|MAX_BPS|BPS_CAPACITY)=' .env

# 2) 模板：用本分支的 deploy/coturn/turnserver.conf.template 覆盖（只删了 no-loopback-peers、加了注释），
#    或者手工删掉那一行：
sudo sed -i '/^no-loopback-peers$/d' coturn/turnserver.conf.template

# 3) 低峰时重建 coturn（会断开正在中转的会话；信令不受影响，直连会话不受影响）
sudo docker compose -p ppdesk -f docker-compose.external-caddy.yml up -d coturn

# 4) 检查
sudo docker logs --since 2m ppdesk-coturn-1 2>&1 | grep -iE 'quota|bad configuration|error|使用证书' | head
sudo docker exec ppdesk-coturn-1 grep -E '^(user-quota|total-quota|max-bps)' /tmp/turnserver.conf
```

验证：两台设备连续快速连接 8 次以上，两端日志里不应再出现 `[ICE] 候选收集出错 … 486`，统计栏能看到中转候选（`本地候选 … relay/udp`）。

## 回滚

```bash
cd /srv/ppdesk/deploy
sudo cp .env.bak-0.1.9 .env
sudo cp coturn/turnserver.conf.template.bak-0.1.9 coturn/turnserver.conf.template
sudo docker compose -p ppdesk -f docker-compose.external-caddy.yml up -d coturn
```

## 和客户端版本的关系

- 只升级客户端（不改服务器）：0.1.9 自己不会再漏分配、每端每会话 3 个，配额 6 时同一设备同时只能有 2 个中转会话；对端还是 0.1.8 时对端照旧漏。
- 只改服务器（客户端还是 0.1.8）：0.1.8 每次会话结束漏 1 个 UDP 分配（TCP / TLS 的随连接关闭释放）、开始时一次申请 6 个，配额 24 时 10 分钟内连续重连约 18 次才会碰到 486（配额 6 时第 1–2 次就会）。
- 两边都做：正常使用碰不到配额。
