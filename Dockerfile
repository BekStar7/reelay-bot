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

COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    YTDLP_PATH=/app/bin/yt-dlp \
    YTDLP_AUTO_UPDATE=1 \
    CACHE_FILE=/app/data/cache.json

USER node
CMD ["node", "src/index.js"]
