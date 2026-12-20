// Reelay: бот для групп Telegram. Видит ссылку на TikTok / Instagram / YouTube —
// скачивает видео (или пост с картинками и описанием) и отвечает им прямо в чат.

import { mkdtemp, rm } from 'node:fs/promises';
import { openAsBlob, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createApi } from './telegram.js';
import { extractVideoLinks } from './links.js';
import { download, retryBotCheck, selfUpdate, version, DownloadError } from './downloader.js';
import { fetchPost } from './posts.js';
import { createQueue } from './queue.js';
import { createCache } from './cache.js';

const env = process.env;
const cfg = {
  token: env.BOT_TOKEN,
  apiUrl: env.TELEGRAM_API_URL || 'https://api.telegram.org',
  allowedChats: new Set((env.ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)),
  allowPrivate: env.ALLOW_PRIVATE === '1',
  maxDuration: Number(env.MAX_DURATION_SEC || 900),
  // 50 МБ — лимит облачного Bot API; со своим Bot API сервером (TELEGRAM_API_URL) — до 2000
  maxFileMb: Number(env.MAX_FILE_MB || 50),
  concurrency: Number(env.CONCURRENCY || 2),
  maxQueue: Number(env.MAX_QUEUE || 20),
  timeoutSec: Number(env.DOWNLOAD_TIMEOUT_SEC || 300),
  ytdlpPath: env.YTDLP_PATH || 'yt-dlp',
  ffmpegPath: env.FFMPEG_PATH || '',
  cookiesFile: env.COOKIES_FILE || '',
  proxy: env.PROXY || '',
  // Отдельный прокси только для YouTube (WARP из start.sh): Instagram и TikTok идут напрямую
  youtubeProxy: env.YOUTUBE_PROXY || '',
  autoUpdate: env.YTDLP_AUTO_UPDATE === '1',
  tmpDir: env.TMP_DIR || tmpdir(),
  // Файл кэша file_id; пусто — кэш только в памяти и пропадает при перезапуске
  cacheFile: env.CACHE_FILE || '',
};

// cookies.txt можно передать секретом в base64 (fly secrets): пишем во временный файл
if (env.COOKIES_B64 && !cfg.cookiesFile) {
  cfg.cookiesFile = join(cfg.tmpDir, 'reelay-cookies.txt');
  writeFileSync(cfg.cookiesFile, Buffer.from(env.COOKIES_B64, 'base64'), { mode: 0o600 });
}

if (!cfg.token) {
  console.error('BOT_TOKEN не задан (см. .env.example)');
  process.exit(1);
}

const api = createApi(cfg.token, cfg.apiUrl);

const queue = createQueue({ concurrency: cfg.concurrency, maxQueue: cfg.maxQueue });

// Кэш file_id: повторная ссылка отправляется мгновенно, без скачивания
const cache = await createCache({ max: 1000, file: cfg.cacheFile });

// --- Отправка: видео — без подписи; посты — альбомом с описанием ---------------
function replyTarget(msg) {
  return {
    chat_id: msg.chat.id,
    ...(msg.is_topic_message && { message_thread_id: msg.message_thread_id }),
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
  };
}

async function sendVideoFile(msg, item) {
  const form = new FormData();
  for (const [k, v] of Object.entries({
    ...replyTarget(msg),
    supports_streaming: true,
    duration: item.duration,
    width: item.width,
    height: item.height,
  })) {
    if (v !== undefined) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  form.append('video', await openAsBlob(item.path, { type: 'video/mp4' }), basename(item.path));
  const sent = await api.call('sendVideo', form, { retries: 1 });
  return sent.video?.file_id ?? sent.document?.file_id;
}

// Лимиты Telegram: подпись к медиа — 1024 символа, текст сообщения — 4096
const CAPTION_MAX = 1024;
const TEXT_MAX = 4096;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Отправляет пост: одно фото/видео — с подписью, несколько — альбомом (подпись
 * у первого элемента). Описание длиннее 1024 символов уходит отдельным сообщением.
 * items: [{ type: 'photo'|'video', path? | file_id?, duration, width, height }]
 * @returns {Promise<Array<{type, file_id}>>} file_id для кэша
 */
async function sendPost(msg, items, text) {
  const caption = text && text.length <= CAPTION_MAX ? text : undefined;
  const sent = [];

  const form = new FormData();
  const append = (fields) => {
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  };
  // Файл с диска загружаем, по file_id (из кэша) — ссылаемся
  const attach = async (name, item) => {
    const type = item.type === 'video' ? 'video/mp4' : 'image/jpeg';
    form.append(name, await openAsBlob(item.path, { type }), basename(item.path));
  };
  const videoFields = (item) =>
    item.type === 'video'
      ? { supports_streaming: true, duration: item.duration, width: item.width, height: item.height }
      : {};

  let messages = [];
  if (items.length === 1) {
    const [item] = items;
    append({ ...replyTarget(msg), caption, ...videoFields(item) });
    if (item.file_id) form.append(item.type, item.file_id);
    else await attach(item.type, item);
    messages = [await api.call(item.type === 'video' ? 'sendVideo' : 'sendPhoto', form, { retries: 1 })];
  } else if (items.length > 1) {
    const media = [];
    for (const [i, item] of items.entries()) {
      if (!item.file_id) await attach(`file${i}`, item);
      media.push({
        type: item.type,
        media: item.file_id ?? `attach://file${i}`,
        ...(i === 0 && caption && { caption }),
        ...videoFields(item),
      });
    }
    append({ ...replyTarget(msg), media });
    messages = await api.call('sendMediaGroup', form, { retries: 1 });
  }
  for (const m of messages) {
    const fileId = m.photo?.at(-1)?.file_id ?? m.video?.file_id;
    if (fileId) sent.push({ type: m.photo ? 'photo' : 'video', file_id: fileId });
  }

  // Описание не влезло в подпись (или медиа нет) — отдельным сообщением
  if (text && (!caption || !items.length)) {
    await api.call('sendMessage', {
      ...replyTarget(msg),
      text: clip(text, TEXT_MAX),
      link_preview_options: { is_disabled: true },
    });
  }
  return sent;
}

const PLATFORM = { tiktok: 'TikTok', instagram: 'Instagram', youtube: 'YouTube' };
const NOUN = { video: 'видео', post: 'пост' };

const ERROR_TEXT = {
  too_big: `видео больше ${cfg.maxFileMb} МБ, Telegram не даёт ботам отправлять такие файлы.`,
  too_long: `видео длиннее ${Math.round(cfg.maxDuration / 60)} мин или это прямой эфир.`,
  not_short: 'из YouTube бот качает только Shorts, обычные видео — нет.',
  private: 'видео закрыто или требует входа в аккаунт.',
  bot_check: 'сайт принял сервер бота за робота и не отдаёт видео. Попробуйте позже.',
  unavailable: 'видео недоступно или удалено.',
  blocked: 'видео удалено или недоступно в регионе сервера бота.',
  queue_full: 'сейчас слишком много загрузок, пришлите ссылку через пару минут.',
  failed: 'сайт не отдал видео.',
};
// Для постов — те же причины, но про пост
const POST_ERROR_TEXT = {
  ...ERROR_TEXT,
  private: 'пост закрыт или требует входа в аккаунт.',
  bot_check: 'сайт принял сервер бота за робота и не отдаёт пост. Попробуйте позже.',
  unavailable: 'пост недоступен или удалён.',
  blocked: 'пост удалён или недоступен в регионе сервера бота.',
  failed: 'сайт не отдал пост.',
};

// --- Статус-сообщение: «вижу ссылку» → прогресс-бар → удаляется, когда пришло видео ---
function bar(percent) {
  const filled = Math.round(percent / 10);
  return `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)} ${Math.floor(percent)}%`;
}

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);

function createStatus(msg, text) {
  let id = null;
  let last = text;
  let chain = api
    .call('sendMessage', { ...replyTarget(msg), text, disable_notification: true }, { retries: 1 })
    .then((m) => (id = m.message_id))
    .catch((err) => console.warn('[status]', err.message));

  // Правки идут строго по очереди, чтобы старый текст не перезаписал новый
  const enqueueOp = (op) => (chain = chain.then(op).catch(() => {}));

  return {
    set(next) {
      return enqueueOp(async () => {
        if (!id || next === last) return; // одинаковый текст Telegram отклоняет
        last = next;
        await api.call('editMessageText', { chat_id: msg.chat.id, message_id: id, text: next }, { retries: 1 });
      });
    },
    remove() {
      return enqueueOp(async () => {
        if (id) await api.call('deleteMessage', { chat_id: msg.chat.id, message_id: id });
        id = null;
      });
    },
  };
}

function failureText(name, reason, err, kind = 'video') {
  const texts = kind === 'post' ? POST_ERROR_TEXT : ERROR_TEXT;
  let text = `❌ Не получилось скачать ${NOUN[kind]} из ${name}: ${texts[reason] ?? texts.failed}`;
  if (reason === 'failed' && err?.message) {
    // «ERROR: [TikTok] 123: Unable to …» → «Unable to …»
    const detail = err.message.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]+:\s*)?/, '').slice(0, 200);
    if (detail) text += `\n${detail}`;
  }
  return text;
}

// --- Обработка одной ссылки ---------------------------------------------------
async function sendFromCache(msg, link) {
  const cached = cache.get(link.key);
  if (!cached) return false;
  try {
    // Старый формат — массив file_id видео; пост — { text, media: [{ type, file_id }] }
    if (Array.isArray(cached)) {
      for (const fileId of cached) await api.call('sendVideo', { ...replyTarget(msg), video: fileId });
    } else {
      await sendPost(msg, cached.media, cached.text);
    }
    return true;
  } catch (err) {
    console.warn('[cache]', err.message);
    cache.delete(link.key);
    return false;
  }
}

async function handleLink(msg, link, status) {
  let kind = link.kind;
  const head = () => `👀 Вижу ${NOUN[kind]} из ${PLATFORM[link.platform]}`;
  status.set(`${head()}\n⏳ Загружаю…\n${bar(0)}`);

  // Прогресс-бар: правим сообщение не чаще раза в 2 с (лимиты Telegram на правки)
  let lastEdit = 0;
  const onProgress = (percent, { downloaded, total }) => {
    if (Date.now() - lastEdit < 2000) return;
    lastEdit = Date.now();
    status.set(`${head()}\n⏳ Загружаю…\n${bar(percent)} · ${mb(downloaded)} / ${mb(total)} МБ`);
  };
  // У постов прогресс — по числу файлов
  const onPostProgress = (percent, { downloaded, total }) => {
    if (Date.now() - lastEdit < 2000 && percent < 100) return;
    lastEdit = Date.now();
    status.set(`${head()}\n⏳ Загружаю…\n${bar(percent)} · ${downloaded} / ${total}`);
  };

  // «Отправляет видео…» в шапке чата, пока работаем (действие живёт ~5 с)
  const action = () => api.call('sendChatAction', { chat_id: msg.chat.id, action: 'upload_video', ...(msg.is_topic_message && { message_thread_id: msg.message_thread_id }) }, { retries: 0 }).catch(() => {});
  action();
  const timer = setInterval(action, 4500);

  const dir = await mkdtemp(join(cfg.tmpDir, 'reelay-'));
  const started = Date.now();
  try {
    // Сначала пробуем как пост (картинки + описание); null — значит, обычное видео
    const post = await fetchPost(link, dir, cfg, onPostProgress);
    let count;
    if (post) {
      kind = 'post';
      status.set(`${head()}\n📤 Отправляю в чат…\n${bar(100)}`);
      const media = await sendPost(msg, post.items, post.text);
      if (media.length === post.items.length) cache.set(link.key, { text: post.text, media });
      count = post.items.length;
    } else {
      kind = 'video';
      const items = await retryBotCheck(() => download(link.url, dir, cfg, onProgress), { label: link.url });
      status.set(`${head()}\n📤 Отправляю в чат…\n${bar(100)}`);
      const sent = [];
      for (const item of items) {
        const fileId = await sendVideoFile(msg, item);
        if (fileId) sent.push(fileId);
      }
      if (sent.length) cache.set(link.key, sent);
      count = items.length;
    }
    await status.remove(); // всё пришло — статус больше не нужен
    console.log(`[ok] ${link.url} → ${kind}, ${count} файл(ов), ${((Date.now() - started) / 1000).toFixed(1)} с`);
  } catch (err) {
    const reason = err instanceof DownloadError ? err.reason : err.code === 413 ? 'too_big' : 'failed';
    console.error(`[fail:${reason}] ${link.url}: ${err.message}`);
    await status.set(failureText(PLATFORM[link.platform], reason, err, kind));
  } finally {
    clearInterval(timer);
    await rm(dir, { recursive: true, force: true });
  }
}

async function processLink(msg, link) {
  if (await sendFromCache(msg, link)) return;

  const name = PLATFORM[link.platform];
  const busy = queue.busy;
  // Текст совпадает с первым кадром прогресса в handleLink — лишней правки не будет
  const status = createStatus(msg, `👀 Вижу ${NOUN[link.kind]} из ${name}\n${busy ? '🕒 В очереди…' : `⏳ Загружаю…\n${bar(0)}`}`);
  if (!queue.push(() => handleLink(msg, link, status))) {
    console.warn('[queue] переполнена, пропускаю', link.url);
    await status.set(failureText(name, 'queue_full', null, link.kind));
  }
}

// --- Апдейты ------------------------------------------------------------------
function onUpdate(update) {
  const msg = update.message;
  if (!msg || msg.from?.is_bot || msg.via_bot) return;

  const { type, id } = msg.chat;
  const isGroup = type === 'group' || type === 'supergroup';
  if (!isGroup && !(type === 'private' && cfg.allowPrivate)) return;
  if (cfg.allowedChats.size && !cfg.allowedChats.has(String(id))) return;

  for (const link of extractVideoLinks(msg)) {
    processLink(msg, link).catch((err) => console.error('[link]', err));
  }
}

// --- Запуск -------------------------------------------------------------------
const controller = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    console.log(`\n${sig}: останавливаюсь…`);
    controller.abort();
  });
}

if (cfg.autoUpdate) {
  await selfUpdate(cfg).catch((err) => console.warn('[yt-dlp -U]', err.message));
  setInterval(() => selfUpdate(cfg).catch(() => {}), 24 * 3600_000).unref();
}

const me = await api.call('getMe');
const ytdlp = await version(cfg).catch((err) => {
  console.error(`yt-dlp не найден (${cfg.ytdlpPath}): ${err.message}`);
  process.exit(1);
});
await api.call('deleteWebhook'); // long polling несовместим с вебхуком
console.log(`@${me.username} запущен · yt-dlp ${ytdlp} · Node ${process.version}${cfg.cookiesFile ? " · cookies" : ""}${cfg.proxy ? " · proxy" : ""}${cfg.youtubeProxy ? " · youtube proxy" : ""}`);
if (me.can_read_all_group_messages === false) {
  console.warn('⚠ Privacy mode включён: в группах бот видит только команды и ответы ему.\n  @BotFather → /setprivacy → Disable (или сделайте бота админом группы).');
}

await api.poll(onUpdate, { signal: controller.signal });

// Корректная остановка: новые апдейты не берём, даём текущим загрузкам до 60 с,
// сохраняем кэш и выходим
const SHUTDOWN_TIMEOUT_MS = 60_000;
if (queue.active || queue.size) console.log(`Жду загрузки: ${queue.active} активных, ${queue.size} в очереди…`);
await Promise.race([queue.idle(), new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS).unref())]);
await cache.flush();
process.exit(0);
