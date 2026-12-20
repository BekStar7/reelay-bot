# Reelay

[![CI](https://github.com/BekStar7/reelay-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/BekStar7/reelay-bot/actions/workflows/ci.yml)
![Node.js 24](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Русский](README.md) · **English**

A Telegram bot for group chats. When someone posts a link to TikTok, Instagram (Reels and posts) or YouTube (videos and Shorts), the bot replies to that message with the video itself, so nobody has to leave the chat.

Image posts work too: Instagram carousels, TikTok photo posts (slideshows) and YouTube community posts (`youtube.com/post/…`). The bot sends them as an album with the post's description as the caption. A description longer than 1024 characters (Telegram's caption limit) comes as a separate message. A post with no images is sent as plain text.

Right after the link, the bot posts a status ("video" or "post") with a download progress bar. Once everything is ready, the status message is deleted and the video or post arrives as a reply to the original message. Videos are sent without a caption. If the download fails, the status shows the reason.

- Node.js 24 with **zero npm dependencies**: the Bot API is called with the built-in `fetch`, files are uploaded with `FormData` and `fs.openAsBlob`.
- Downloads with a local [yt-dlp](https://github.com/yt-dlp/yt-dlp): no third-party services or APIs. ffmpeg merges video and audio into mp4.
- From YouTube, only Shorts (and community posts): for a regular video the bot replies that it downloads Shorts only.
- H.264/AAC mp4. YouTube Shorts come in 480p; if a video doesn't fit the limit, the bot takes a lower quality, and if there is none, whatever is available.
- Files up to 80 MB through its own Bot API server on fly.io (`bot-api/`); the cloud api.telegram.org caps bots at 50 MB.
- `file_id` cache (LRU, persisted to disk): a repeated link is sent instantly without downloading, even after a restart.
- Bounded concurrency queue, timeouts, retries on 429 and 5xx. Graceful shutdown waits for in-flight downloads and saves the cache.

## How it works

```
src/
  index.js       config, message handling, progress status, sending videos
  links.js       link detection and normalization (entities + regex)
  downloader.js  runs yt-dlp, computes progress, classifies errors
  posts.js       posts: images and description (Instagram via yt-dlp -J, TikTok and YouTube from the page)
  telegram.js    Bot API client: call() + long polling
  queue.js       bounded concurrency queue
  cache.js       LRU file_id cache persisted to disk
test/            tests on the built-in node:test
```

```
message → links.js → cached? ── yes ──→ sendVideo / sendMediaGroup(file_id)
                        └─ no → queue.js → posts.js: post? ── yes ──→ sendMediaGroup(images + description) → cache
                                                      └─ no → downloader.js (yt-dlp + ffmpeg) → sendVideo(file) → cache
```

## Running locally

```bash
brew install yt-dlp ffmpeg        # macOS; for Linux see the Dockerfile
cp .env.example .env              # set BOT_TOKEN
npm start
```

Tests: `npm test`.

## Setting up the bot in @BotFather

1. `/newbot` → get a token.
2. **`/setprivacy` → Disable.** Otherwise the bot only sees commands in groups. Alternatively, make the bot a group admin.
3. Add the bot to a group. If you disabled privacy mode after adding it, remove the bot and add it again.

## Docker

```bash
docker build -t reelay .
docker run -d --name reelay --restart unless-stopped --env-file .env \
  -v reelay-data:/app/data reelay
```

The `reelay-data` volume keeps the cache (`CACHE_FILE=/app/data/cache.json`) across container re-creation.

The image updates yt-dlp on startup and once a day (`YTDLP_AUTO_UPDATE=1`). This matters: TikTok, Instagram and YouTube change their sites regularly, and fresh yt-dlp releases keep up.

## Troubleshooting

| Symptom | Fix |
|---|---|
| All links from one platform broke | Update yt-dlp: `yt-dlp -U`, or rebuild the image |
| TikTok / YouTube posts fail while videos work | The bot reads post pages itself, without yt-dlp and without `PROXY`. If the site blocks the server IP, only a different IP helps |
| Instagram: "login required" | Export cookies.txt from a browser (preferably a secondary account) and set `COOKIES_FILE` |
| YouTube: "Sign in to confirm you're not a bot" | The server IP is blocked by YouTube: set `COOKIES_FILE` or a residential `PROXY` |
| Video over the limit | Run your own [telegram-bot-api](https://github.com/tdlib/telegram-bot-api) (for fly.io see `bot-api/fly.toml`), call `logOut` on the cloud Bot API once, then set `TELEGRAM_API_URL` and `MAX_FILE_MB` (up to 2000) |

All settings are documented in `.env.example`.

## License

[MIT](LICENSE)
