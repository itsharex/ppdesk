#!/usr/bin/env bash
# PP远程 PPDesk 服务器一键部署（信令 wss + 自动 HTTPS 证书 + TURN 中转）
#
#   curl -fsSL https://raw.githubusercontent.com/prompt2app/ppdesk/main/deploy/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/prompt2app/ppdesk/main/deploy/install.sh | sudo bash -s -- ppdesk.example.com
#
# 不带域名时用「公网IP.sslip.io」这个免费域名（自动解析到本机 IP，也能申请正式证书）。
# 再次运行 = 升级到最新代码，已有的密钥和配置保留不变。
# 可选环境变量：PPDESK_DIR（安装目录，默认 /opt/ppdesk）、PPDESK_MAX_SESSIONS（同时远程会话上限，默认 0 不限）、
#               PPDESK_SRC（代码压缩包地址，默认 GitHub main 分支）
set -euo pipefail

DIR="${PPDESK_DIR:-/opt/ppdesk}"
SRC="${PPDESK_SRC:-https://codeload.github.com/prompt2app/ppdesk/tar.gz/refs/heads/main}"
DOMAIN="${1:-${PPDESK_DOMAIN:-}}"

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[注意]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[失败]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "请用 root 运行（命令前加 sudo）"
[ "$(uname -s)" = Linux ] || die "只支持 Linux 服务器"
command -v curl >/dev/null || die "缺少 curl，请先安装（apt install curl 或 yum install curl）"

# ---------------------------------------------------------------- 公网 IP
PUBLIC_IP=""
for u in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com; do
  PUBLIC_IP=$(curl -4 -fsS --max-time 8 "$u" 2>/dev/null | tr -d '[:space:]') || true
  [[ "$PUBLIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && break
  PUBLIC_IP=""
done
[ -n "$PUBLIC_IP" ] || die "查不到本机公网 IPv4 地址，请确认服务器能上网"
say "本机公网 IP：$PUBLIC_IP"

# 网卡上只有内网 IP（阿里云/腾讯云/谷歌云/AWS 等）时，coturn 需要知道公网 IP
EXTERNAL_IP=""
if ! ip -4 -o addr show 2>/dev/null | grep -qw "$PUBLIC_IP"; then
  PRIVATE_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)
  EXTERNAL_IP="$PUBLIC_IP${PRIVATE_IP:+/$PRIVATE_IP}"
  say "网卡上是内网 IP，中转地址按 $EXTERNAL_IP 配置"
fi

# ---------------------------------------------------------------- 已安装过：沿用原配置
ENV_FILE="$DIR/deploy/.env"
OLD_SECRET=""
if [ -f "$ENV_FILE" ]; then
  OLD_SECRET=$(sed -n 's/^TURN_SECRET=//p' "$ENV_FILE" | head -n1)
  [ -n "$DOMAIN" ] || DOMAIN=$(sed -n 's/^DOMAIN=//p' "$ENV_FILE" | head -n1)
  say "检测到已安装（$DIR），这次是升级，保留原来的密钥"
fi

# ---------------------------------------------------------------- 域名
if [ -z "$DOMAIN" ] && [ -r /dev/tty ] && { exec 3</dev/tty; } 2>/dev/null; then
  printf '有自己的域名吗？已解析到 %s 就直接输入（例如 ppdesk.example.com），没有就直接回车：' "$PUBLIC_IP" >/dev/tty
  read -r DOMAIN <&3 || true
  exec 3<&-
fi
DOMAIN=$(printf '%s' "$DOMAIN" | tr -d '[:space:]' | tr 'A-Z' 'a-z')
DOMAIN=${DOMAIN#wss://}; DOMAIN=${DOMAIN#https://}; DOMAIN=${DOMAIN%%/*}
if [ -z "$DOMAIN" ]; then
  DOMAIN="${PUBLIC_IP//./-}.sslip.io"
  say "没填域名，使用免费域名 $DOMAIN"
fi
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "域名格式不对：$DOMAIN"

RESOLVED=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1{print $1}') || true
if [ "$RESOLVED" != "$PUBLIC_IP" ]; then
  warn "$DOMAIN 解析到的是「${RESOLVED:-没有解析}」，不是本机 $PUBLIC_IP。"
  warn "请把域名的 A 记录指向 $PUBLIC_IP（用 Cloudflare 要关掉小黄云），否则证书申请不下来。"
  case "$DOMAIN" in *.sslip.io) ;; *) die "域名还没解析到本机，解析好后重新运行" ;; esac
fi

# ---------------------------------------------------------------- 端口占用
if command -v ss >/dev/null; then
  for p in 80 443 3478; do
    holder=$(ss -lntpH "sport = :$p" 2>/dev/null | grep -o 'users:(("[^"]*"' | head -n1 | cut -d'"' -f2) || true
    if [ -n "$holder" ] && [ "$holder" != docker-proxy ] && [ "$holder" != turnserver ]; then
      die "端口 $p 已被 $holder 占用。这台服务器已经有网站时，请看 README「进阶：已有 Nginx / Caddy」手动部署"
    fi
  done
fi

# ---------------------------------------------------------------- Docker
if ! command -v docker >/dev/null; then
  say "安装 Docker…"
  if ! curl -fsSL --max-time 60 https://get.docker.com | sh; then
    warn "官方源安装失败，改用阿里云镜像"
    curl -fsSL https://get.docker.com | sh -s -- --mirror Aliyun || die "Docker 安装失败，请手动安装后重新运行"
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true
fi
docker compose version >/dev/null 2>&1 || die "缺少 docker compose 插件（apt install docker-compose-plugin 或 yum install docker-compose-plugin）"

# ---------------------------------------------------------------- 代码
say "下载最新代码到 $DIR …"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --retry 3 --max-time 300 "$SRC" -o "$TMP/src.tgz" || die "下载代码失败：$SRC"
tar -xzf "$TMP/src.tgz" -C "$TMP"
TOP=$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n1)
[ -f "$TOP/deploy/docker-compose.yml" ] && [ -f "$TOP/server/index.js" ] || die "代码包内容不对：$SRC"
mkdir -p "$DIR"
rm -rf "$DIR/server" "$DIR/deploy.new"
cp -a "$TOP/server" "$DIR/server"
cp -a "$TOP/deploy" "$DIR/deploy.new"
[ -f "$ENV_FILE" ] && cp -p "$ENV_FILE" "$DIR/deploy.new/.env"
rm -rf "$DIR/deploy"
mv "$DIR/deploy.new" "$DIR/deploy"

# ---------------------------------------------------------------- .env
set_env() { # set_env KEY VALUE：有就改，没有就加
  if grep -q "^$1=" "$ENV_FILE"; then
    local esc
    esc=$(printf '%s' "$2" | sed 's/[\/&|]/\\&/g')
    sed -i "s|^$1=.*|$1=$esc|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}
if [ ! -f "$ENV_FILE" ]; then
  cp "$DIR/deploy/.env.example" "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"
SECRET="${OLD_SECRET:-}"
case "$SECRET" in ''|*请替换*) SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n') ;; esac
set_env DOMAIN "$DOMAIN"
set_env TURN_SECRET "$SECRET"
set_env EXTERNAL_IP "$EXTERNAL_IP"
[ -n "${PPDESK_MAX_SESSIONS:-}" ] && set_env MAX_TOTAL_SESSIONS "$PPDESK_MAX_SESSIONS"

# ---------------------------------------------------------------- 系统防火墙
MIN_PORT=$(sed -n 's/^MIN_PORT=//p' "$ENV_FILE"); MIN_PORT=${MIN_PORT:-49160}
MAX_PORT=$(sed -n 's/^MAX_PORT=//p' "$ENV_FILE"); MAX_PORT=${MAX_PORT:-49999}
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  say "放行 ufw 防火墙端口"
  for r in 80/tcp 443/tcp 3478/tcp 3478/udp 5349/tcp "$MIN_PORT:$MAX_PORT/udp"; do ufw allow "$r" >/dev/null; done
elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  say "放行 firewalld 防火墙端口"
  for r in 80/tcp 443/tcp 3478/tcp 3478/udp 5349/tcp "$MIN_PORT-$MAX_PORT/udp"; do firewall-cmd -q --permanent --add-port="$r"; done
  firewall-cmd -q --reload
fi

# ---------------------------------------------------------------- 启动
say "构建并启动服务（第一次要拉镜像，约 1-3 分钟）…"
cd "$DIR/deploy"
docker compose --env-file .env up -d --build --remove-orphans

say "等待 HTTPS 证书申请…"
ok=""
for _ in $(seq 1 60); do
  if curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 3
done
if [ -z "$ok" ]; then
  docker compose logs --tail 30 caddy >&2 || true
  die "https://$DOMAIN 3 分钟内没有准备好。多半是云服务器安全组没放行 80/443，放行后重新运行即可"
fi
# coturn 启动时证书可能还没下来（只开了 UDP/TCP），证书就绪后重启一次带上 TLS
if docker compose logs coturn 2>/dev/null | grep -q '没找到.*证书'; then
  docker compose restart coturn >/dev/null
fi

# 证书大约 60 天续期一次，coturn 不会自动重新加载：每月 1 号凌晨 4 点重启一次。
# 用 systemd 定时器（精简系统常常没装 cron）；没有 systemd 时退回 cron
DOCKER_BIN=$(command -v docker)
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
  cat >/etc/systemd/system/ppdesk-coturn-restart.service <<UNIT
[Unit]
Description=PP远程：重启中转服务，加载续期后的证书
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=$DIR/deploy
ExecStart=$DOCKER_BIN compose --env-file .env restart coturn
UNIT
  cat >/etc/systemd/system/ppdesk-coturn-restart.timer <<UNIT
[Unit]
Description=PP远程：每月重启中转服务（加载续期后的证书）

[Timer]
OnCalendar=*-*-01 04:00:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now ppdesk-coturn-restart.timer >/dev/null 2>&1 || warn "每月重启中转服务的定时器没有启用成功，请手动检查：systemctl status ppdesk-coturn-restart.timer"
  rm -f /etc/cron.d/ppdesk-coturn
elif [ -d /etc/cron.d ]; then
  printf '0 4 1 * * root cd %s/deploy && %s compose --env-file .env restart coturn >/dev/null 2>&1\n' "$DIR" "$DOCKER_BIN" >/etc/cron.d/ppdesk-coturn
  command -v cron >/dev/null || command -v crond >/dev/null || warn "系统没有 cron，证书续期后中转服务不会自动重启；请每两个月手动运行一次：cd $DIR/deploy && docker compose restart coturn"
else
  warn "没有 systemd 和 cron，证书续期后请每两个月手动运行一次：cd $DIR/deploy && docker compose restart coturn"
fi

cat <<EOF

$(printf '\033[1;32m')部署完成！$(printf '\033[0m')

  服务器地址：  wss://$DOMAIN

  在两台电脑的 PP远程 里打开「菜单 → 设置 → 信令服务器地址」，填上面这个地址并保存，
  「本机」页显示「已连接」「已加密」就可以用了。

  还要在云服务器控制台的「安全组 / 防火墙」里放行这些端口（不放行时中转连不上）：
    TCP 80、443、3478、5349      UDP 3478、$MIN_PORT-$MAX_PORT

  配置文件：$ENV_FILE（改完后在 $DIR/deploy 里运行 docker compose up -d）
  升级：重新运行这条安装命令
  检查：任意电脑装好 Node 22 后运行 node deploy/check.mjs wss://$DOMAIN
EOF
