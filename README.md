# Reelay

[![CI](https://github.com/BekStar7/reelay-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/BekStar7/reelay-bot/actions/workflows/ci.yml)
![Node.js 24](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Русский** · [English](README.en.md)

Бот для групп Telegram. Когда кто-то присылает ссылку на TikTok, Instagram (Reels и посты) или YouTube (видео и Shorts), бот отвечает на это сообщение самим видео. Переходить по ссылке не нужно.

Посты с картинками тоже поддерживаются: карусели Instagram, фото-посты (слайдшоу) TikTok и посты сообщества YouTube (`youtube.com/post/…`). Бот присылает их альбомом, а описание поста ставит подписью. Если описание длиннее 1024 символов (лимит Telegram на подпись), оно приходит отдельным сообщением. Пост без картинок отправляется просто текстом.

Сразу после ссылки бот пишет «👀 Вижу видео из TikTok» (или «Вижу пост») с прогресс-баром загрузки. Когда всё готово, статус удаляется, а видео или пост приходит ответом на сообщение со ссылкой. Видео приходит без подписи. Если скачать не вышло, в статусе появляется причина.

- Node.js 24, **ни одной npm-зависимости**: Bot API вызывается через встроенный `fetch`, файлы загружаются через `FormData` и `fs.openAsBlob`.
- Скачивает локальный [yt-dlp](https://github.com/yt-dlp/yt-dlp): он сам заходит на сайты и разбирает страницы, сторонние сервисы и API не используются. ffmpeg склеивает видео и звук в mp4.
- Из YouTube — только Shorts (и посты сообщества): на обычное видео бот отвечает, что качает только Shorts.
- Видео в формате H.264/AAC mp4. YouTube Shorts — в 480p; если ролик не влезает в лимит, бот берёт качество ниже, а если низкого нет — то, что есть.
- Файлы до 80 МБ через свой сервер Bot API на fly.io (`bot-api/`); у облачного api.telegram.org лимит для ботов — 50 МБ.
- Кэш `file_id` (LRU, сохраняется на диск): если ссылку пришлют повторно, бот отправит видео сразу, без скачивания, в том числе после перезапуска.
- Очередь с ограничением параллельности, таймауты, повтор при 429 и 5xx. Корректная остановка: бот дожидается текущих загрузок и сохраняет кэш.

## Как устроено

```
src/
  index.js       конфиг, обработка сообщений, статус с прогрессом, отправка видео
  links.js       поиск и нормализация ссылок (entities + regex)
  downloader.js  запуск yt-dlp, расчёт прогресса, классификация ошибок
  posts.js       посты: картинки и описание (Instagram через yt-dlp -J, TikTok и YouTube — со страницы)
  telegram.js    клиент Bot API: call() + long polling
  queue.js       очередь с ограничением параллельности
  cache.js       LRU-кэш file_id с сохранением на диск
test/            тесты на встроенном node:test
```

```
сообщение → links.js → кэш? ── да ──→ sendVideo / sendMediaGroup(file_id)
                          └─ нет → queue.js → posts.js: пост? ── да ──→ sendMediaGroup(картинки + описание) → кэш
                                                           └─ нет → downloader.js (yt-dlp + ffmpeg) → sendVideo(файл) → кэш
```

## Запуск локально

```bash
brew install yt-dlp ffmpeg        # macOS; на Linux — см. Dockerfile
cp .env.example .env              # впишите BOT_TOKEN
npm start
```

Тесты: `npm test`.

## Настройка бота в @BotFather

1. `/newbot` → получите токен.
2. **`/setprivacy` → Disable.** Иначе в группах бот видит только команды. Можно вместо этого сделать бота админом группы.
3. Добавьте бота в группу. Если privacy mode отключили после добавления, удалите бота из группы и добавьте снова.

## Docker

```bash
docker build -t reelay .
docker run -d --name reelay --restart unless-stopped --env-file .env \
  -v reelay-data:/app/data reelay
```

Том `reelay-data` хранит кэш (`CACHE_FILE=/app/data/cache.json`), чтобы он не пропадал при пересоздании контейнера.

В образе yt-dlp обновляется сам при старте и раз в сутки (`YTDLP_AUTO_UPDATE=1`). Это важно: TikTok, Instagram и YouTube регулярно меняют сайты, и свежие версии yt-dlp это учитывают.

## Если что-то перестало качать

| Симптом | Что сделать |
|---|---|
| Сломались все ссылки одной платформы | Обновите yt-dlp: `yt-dlp -U` или пересоберите образ |
| TikTok / YouTube-посты не качаются, а видео качаются | Страницы постов бот читает сам, без yt-dlp и без `PROXY`. Если сайт блокирует IP сервера, поможет только смена IP |
| Instagram: «требует входа» | Экспортируйте cookies.txt из браузера (лучше со второго аккаунта) и укажите путь в `COOKIES_FILE` |
| YouTube: «Sign in to confirm you’re not a bot» | IP сервера в блоке у YouTube: в Docker включите `WARP=1` (бесплатный Cloudflare WARP только для YouTube), либо задайте `YOUTUBE_PROXY` / `PROXY` (резидентный) или `COOKIES_FILE` |
| Видео больше лимита | Поднимите свой [telegram-bot-api](https://github.com/tdlib/telegram-bot-api) (для fly.io — `bot-api/fly.toml`), один раз вызовите `logOut` у облачного Bot API, затем задайте `TELEGRAM_API_URL` и `MAX_FILE_MB` (до 2000) |

Все настройки описаны в `.env.example`.

## Лицензия

[MIT](LICENSE)
