FROM node:24-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Официальный standalone-бинарь yt-dlp (Python внутри). Лежит в /app/bin,
# принадлежит пользователю node — чтобы работало самообновление (YTDLP_AUTO_UPDATE=1).
ARG TARGETARCH
RUN mkdir bin \
 && suffix=$([ "$TARGETARCH" = "arm64" ] && echo "_aarch64" || echo "") \
 && curl -fsSL -o bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux${suffix}" \
 && chmod +x bin/yt-dlp \
 && chown -R node:node bin \
 && mkdir data && chown node:node data

# Cloudflare WARP для YouTube (WARP=1, см. start.sh): wgcf регистрирует аккаунт
# и выдаёт конфиг WireGuard, wireproxy поднимает из него SOCKS5 без root и TUN.
ARG WGCF_VERSION=2.3.1
ARG WIREPROXY_VERSION=1.1.3
RUN arch=$([ "$TARGETARCH" = "arm64" ] && echo "arm64" || echo "amd64") \
 && curl -fsSL -o bin/wgcf "https://github.com/ViRb3/wgcf/releases/download/v${WGCF_VERSION}/wgcf_${WGCF_VERSION}_linux_${arch}" \
 && curl -fsSL "https://github.com/whyvl/wireproxy/releases/download/v${WIREPROXY_VERSION}/wireproxy_linux_${arch}.tar.gz" | tar xz -C bin wireproxy \
 && chmod +x bin/wgcf bin/wireproxy

COPY package.json ./
COPY src ./src
COPY start.sh ./

ENV NODE_ENV=production \
    YTDLP_PATH=/app/bin/yt-dlp \
    YTDLP_AUTO_UPDATE=1 \
    CACHE_FILE=/app/data/cache.json

USER node
CMD ["./start.sh"]
