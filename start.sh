#!/bin/sh
# Запуск в Docker. При WARP=1 поднимает бесплатный Cloudflare WARP как SOCKS5-прокси
# на 127.0.0.1:40000 и пускает через него YouTube: IP дата-центров YouTube часто
# встречает проверкой «Sign in to confirm you're not a bot».
set -u

WARP_DIR=/app/data/warp
# Адреса WARP по очереди: туннель через engage.cloudflareclient.com со временем
# переставал пропускать трафик, по IP — работает. Сторож переключает их при сбое.
WARP_ENDPOINTS="162.159.192.1:2408 162.159.192.1:4500 [2606:4700:d0::a29f:c001]:2408"

# Запускает wireproxy с адресом номер $1 (по кругу), печатает его PID
start_wireproxy() {
  n=$(echo $WARP_ENDPOINTS | wc -w)
  ep=$(echo $WARP_ENDPOINTS | cut -d' ' -f$(( $1 % n + 1 )))
  sed "s#^Endpoint = .*#Endpoint = $ep#" "$WARP_DIR/wgcf-profile.conf" > "$WARP_DIR/profile.conf"
  printf 'WGConfig = %s/profile.conf\n\n[Socks5]\nBindAddress = 127.0.0.1:40000\n' "$WARP_DIR" > "$WARP_DIR/wireproxy.conf"
  /app/bin/wireproxy -s -c "$WARP_DIR/wireproxy.conf" >/dev/null 2>&1 &
  echo "[warp] туннель через $ep" >&2
  echo $!
}

# Раз в минуту проверяет туннель; после двух неудач подряд перезапускает wireproxy со следующим адресом
watchdog() {
  i=0
  pid=$(start_wireproxy $i)
  fails=0
  while sleep 60; do
    if curl -s -m 15 -o /dev/null --socks5-hostname 127.0.0.1:40000 https://www.youtube.com/generate_204; then
      fails=0
    else
      fails=$((fails + 1))
      if [ "$fails" -ge 2 ]; then
        echo "[warp] туннель не отвечает, перезапускаю" >&2
        kill "$pid" 2>/dev/null
        i=$((i + 1))
        pid=$(start_wireproxy $i)
        fails=0
      fi
    fi
  done
}

if [ "${WARP:-0}" = "1" ] && [ -z "${YOUTUBE_PROXY:-}" ]; then
  mkdir -p "$WARP_DIR" && cd "$WARP_DIR"
  # Регистрация бесплатного аккаунта WARP (принимает условия Cloudflare WARP)
  [ -f wgcf-account.toml ] || /app/bin/wgcf register --accept-tos >/dev/null 2>&1
  if /app/bin/wgcf generate >/dev/null 2>&1; then
    watchdog &
    export YOUTUBE_PROXY=socks5://127.0.0.1:40000
    echo "[warp] прокси для YouTube запущен"
  else
    echo "[warp] не удалось зарегистрироваться в WARP, YouTube пойдёт напрямую"
  fi
  cd /app
fi

exec node src/index.js
