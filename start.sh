#!/bin/sh
# Запуск в Docker. При WARP=1 поднимает бесплатный Cloudflare WARP как SOCKS5-прокси
# на 127.0.0.1:40000 и пускает через него YouTube: IP дата-центров YouTube часто
# встречает проверкой «Sign in to confirm you're not a bot».
set -u

if [ "${WARP:-0}" = "1" ] && [ -z "${YOUTUBE_PROXY:-}" ]; then
  dir=/app/data/warp
  mkdir -p "$dir" && cd "$dir"
  # Регистрация бесплатного аккаунта WARP (принимает условия Cloudflare WARP)
  [ -f wgcf-account.toml ] || /app/bin/wgcf register --accept-tos >/dev/null 2>&1
  if /app/bin/wgcf generate >/dev/null 2>&1; then
    printf 'WGConfig = %s/wgcf-profile.conf\n\n[Socks5]\nBindAddress = 127.0.0.1:40000\n' "$dir" > wireproxy.conf
    /app/bin/wireproxy -s -c wireproxy.conf &
    export YOUTUBE_PROXY=socks5://127.0.0.1:40000
    echo "[warp] прокси для YouTube запущен"
  else
    echo "[warp] не удалось зарегистрироваться в WARP, YouTube пойдёт напрямую"
  fi
  cd /app
fi

exec node src/index.js
