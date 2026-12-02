#!/bin/sh
# 用环境变量填充 turnserver.conf.template，等 caddy 申请到证书后启动 coturn（TLS 用同一张证书）
set -eu

: "${DOMAIN:?缺少 DOMAIN}"
: "${TURN_SECRET:?缺少 TURN_SECRET}"
# 拒绝 .env.example 里的占位值和过短的密钥（任何人都能用它签发 TURN 凭证，把服务器当免费中转）
case "$TURN_SECRET" in
  *请替换*) echo "[coturn] 错误：TURN_SECRET 还是 .env.example 里的占位值，请用 openssl rand -hex 32 生成后填进 .env" >&2; exit 1 ;;
esac
if [ "${#TURN_SECRET}" -lt 16 ]; then
  echo "[coturn] 错误：TURN_SECRET 太短（至少 16 个字符），请用 openssl rand -hex 32 生成" >&2
  exit 1
fi
TURN_PORT="${TURN_PORT:-3478}"
TURNS_PORT="${TURNS_PORT:-5349}"
MIN_PORT="${MIN_PORT:-49160}"
MAX_PORT="${MAX_PORT:-49999}"
MAX_BPS="${MAX_BPS:-3000000}"
BPS_CAPACITY="${BPS_CAPACITY:-0}"
USER_QUOTA="${USER_QUOTA:-24}"
TOTAL_QUOTA="${TOTAL_QUOTA:-300}"
EXTERNAL_IP="${EXTERNAL_IP:-}"

# caddy 的证书目录（Let's Encrypt 或 ZeroSSL），最多等 3 分钟
CERT=""
KEY=""
i=0
while [ $i -lt 90 ]; do
  CERT=$(find /caddy-data/caddy/certificates -type f -name "$DOMAIN.crt" 2>/dev/null | head -n 1 || true)
  if [ -n "$CERT" ]; then
    KEY="${CERT%.crt}.key"
    [ -f "$KEY" ] && break
  fi
  [ $i -eq 0 ] && echo "[coturn] 等待 caddy 为 $DOMAIN 申请证书…"
  i=$((i + 1))
  sleep 2
done

if [ -n "$CERT" ] && [ -f "$KEY" ]; then
  echo "[coturn] 使用证书 $CERT"
  CERT_LINES="cert=$CERT
pkey=$KEY"
else
  echo "[coturn] 警告：没找到 $DOMAIN 的证书，turns:（TLS $TURNS_PORT）不可用，只提供 UDP/TCP $TURN_PORT"
  CERT_LINES="no-tls
no-dtls"
fi

if [ -n "$EXTERNAL_IP" ]; then
  EXTERNAL_IP_LINE="external-ip=$EXTERNAL_IP"
else
  EXTERNAL_IP_LINE="# external-ip 未设置（网卡上就是公网 IP 时不需要）"
fi

OUT=/tmp/turnserver.conf
# 替换占位符：值从 ENVIRON 读，按字面量替换（密钥里有 & \ / 等字符也不会出错）
export DOMAIN TURN_SECRET TURN_PORT TURNS_PORT MIN_PORT MAX_PORT MAX_BPS BPS_CAPACITY USER_QUOTA TOTAL_QUOTA
export EXTERNAL_IP_LINE CERT_LINES
awk '
  function repl(line, key, val,   i, out) {
    out = ""
    while ((i = index(line, key)) > 0) {
      out = out substr(line, 1, i - 1) val
      line = substr(line, i + length(key))
    }
    return out line
  }
  {
    if ($0 == "__EXTERNAL_IP_LINE__") { print ENVIRON["EXTERNAL_IP_LINE"]; next }
    if ($0 == "__CERT_LINES__") { print ENVIRON["CERT_LINES"]; next }
    n = split("DOMAIN TURN_SECRET TURN_PORT TURNS_PORT MIN_PORT MAX_PORT MAX_BPS BPS_CAPACITY USER_QUOTA TOTAL_QUOTA", keys, " ")
    line = $0
    for (k = 1; k <= n; k++) line = repl(line, "__" keys[k] "__", ENVIRON[keys[k]])
    print line
  }' /etc/coturn/turnserver.conf.template > "$OUT"
chmod 600 "$OUT"

exec turnserver -c "$OUT"
