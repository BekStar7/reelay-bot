// Посты с картинками и описанием: карусели Instagram, фото-посты TikTok,
// посты сообщества YouTube. Видео из карусели качает yt-dlp, картинки — fetch.
//
// fetchPost() возвращает null, если за ссылкой обычное видео: его обрабатывает
// прежний путь (downloader.download) без подписи.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { download, probe, DownloadError } from './downloader.js';

// Telegram: в альбоме не больше 10 элементов, фото — до 10 МБ
export const MAX_POST_ITEMS = 10;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function fetchPage(url, headers = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', ...headers },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new DownloadError('failed', `страница: ${err.message}`);
  }
  if (res.status === 404 || res.status === 410) throw new DownloadError('unavailable', `HTTP ${res.status}`);
  if (!res.ok) throw new DownloadError('failed', `HTTP ${res.status}`);
  return { html: await res.text(), url: res.url };
}

// --- YouTube: посты сообщества -------------------------------------------------

/** Ищет первый объект с ключом name в глубине JSON. */
function findKey(obj, name) {
  const stack = [obj];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (o[name]) return o[name];
    stack.push(...Object.values(o));
  }
  return null;
}

/** Ссылка на картинку в полном размере, в jpeg (без кропа квадратом и без webp). */
export function youtubeImageUrl(thumbnails) {
  const best = thumbnails?.at(-1)?.url;
  if (!best) return null;
  return best.replace(/=[^/]*$/, '') + '=s2048-rj';
}

/** Разбирает HTML страницы youtube.com/post/ID. */
export function parseYoutubePost(html) {
  const m = html.match(/var ytInitialData\s*=\s*(\{.*?\});\s*<\/script>/s);
  if (!m) return null;
  const post = findKey(JSON.parse(m[1]), 'backstagePostRenderer');
  if (!post) return null;

  let text = (post.contentText?.runs ?? []).map((r) => r.text).join('').trim();
  const att = post.backstageAttachment ?? {};
  const renderers = att.postMultiImageRenderer
    ? att.postMultiImageRenderer.images.map((i) => i.backstageImageRenderer)
    : att.backstageImageRenderer
      ? [att.backstageImageRenderer]
      : [];
  const images = renderers.map((r) => youtubeImageUrl(r?.image?.thumbnails)).filter(Boolean);

  // Пост со ссылкой на видео: картинок нет, добавляем ссылку в текст
  const videoId = att.videoRenderer?.videoId;
  if (videoId) text = `${text}\n\nhttps://youtu.be/${videoId}`.trim();

  return {
    text,
    author: post.authorText?.runs?.map((r) => r.text).join('') || undefined,
    images,
  };
}

async function youtubePost(link) {
  // Обычное видео/Shorts — не пост, его качает downloader
  if (link.kind !== 'post') return null;
  // SOCS — согласие с cookie-баннером, иначе из ЕС приходит страница consent.youtube.com
  const { html } = await fetchPage(link.url, { cookie: 'SOCS=CAI' });
  const post = parseYoutubePost(html);
  if (!post) throw new DownloadError('unavailable', 'пост не найден на странице');
  return {
    text: post.text,
    author: post.author,
    media: post.images.map((url) => ({ type: 'photo', url })),
  };
}

// --- TikTok: фото-посты (слайдшоу) ---------------------------------------------

/** itemStruct из HTML страницы ролика/поста TikTok. */
export function parseTiktokItem(html) {
  const m = html.match(/<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)<\/script>/s);
  if (!m) return null;
  const detail = JSON.parse(m[1])?.__DEFAULT_SCOPE__?.['webapp.video-detail'];
  return detail?.itemInfo?.itemStruct ?? null;
}

/** Картинки фото-поста; jpeg предпочтительнее webp. */
export function tiktokImages(item) {
  return (item?.imagePost?.images ?? [])
    .map((img) => {
      const list = img.imageURL?.urlList ?? [];
      return list.find((u) => /\.jpe?g/i.test(u)) ?? list[0];
    })
    .filter(Boolean);
}

async function tiktokPost(link) {
  let page;
  try {
    page = await fetchPage(link.url);
  } catch (err) {
    if (link.kind === 'post') throw err;
    return null; // для видео страница не обязательна — yt-dlp справится сам
  }
  const item = parseTiktokItem(page.html);
  const images = tiktokImages(item);
  if (!images.length) {
    if (link.kind === 'post') throw new DownloadError(item ? 'failed' : 'unavailable', 'в посте нет картинок');
    return null;
  }
  return {
    text: (item.desc ?? '').trim(),
    author: item.author?.uniqueId,
    headers: { referer: 'https://www.tiktok.com/' },
    media: images.map((url) => ({ type: 'photo', url })),
  };
}

// --- Instagram: посты и карусели (через метаданные yt-dlp) ---------------------

/** Из JSON yt-dlp -J: элементы поста по порядку — картинка (url) или видео (index). */
export function parseInstagramInfo(info) {
  const entries = info._type === 'playlist' ? (info.entries ?? []) : [info];
  const media = entries.filter(Boolean).map((e, i) => {
    if (e.formats?.length) return { type: 'video', index: i + 1 };
    // thumbnails отсортированы по возрастанию качества
    const url = e.thumbnails?.at(-1)?.url ?? e.thumbnail;
    return url ? { type: 'photo', url } : null;
  });
  return {
    text: (info.description ?? entries[0]?.description ?? '').trim(),
    author: info.channel ?? entries[0]?.channel,
    headers: { referer: 'https://www.instagram.com/' },
    media: media.filter(Boolean),
  };
}

async function instagramPost(link, cfg) {
  if (link.kind !== 'post') return null; // Reels — обычные видео
  return parseInstagramInfo(await probe(link.url, cfg));
}

// --- Общая часть ----------------------------------------------------------------

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

async function downloadImage(url, path, headers) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, ...headers },
    signal: AbortSignal.timeout(60_000),
  }).catch((err) => {
    throw new DownloadError('failed', `картинка: ${err.message}`);
  });
  if (!res.ok) throw new DownloadError('failed', `картинка: HTTP ${res.status}`);
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_PHOTO_BYTES) return null; // Telegram не примет — пропускаем
  const file = `${path}.${EXT[type] ?? 'jpg'}`;
  await writeFile(file, buf);
  return { path: file, size: buf.length };
}

const EXTRACTORS = { youtube: youtubePost, tiktok: tiktokPost, instagram: instagramPost };

/**
 * Скачивает пост в dir.
 * @returns {Promise<null | {text, author, items: Array<{type: 'photo'|'video', path, size, ...}>}>}
 *   null — за ссылкой обычное видео.
 */
export async function fetchPost(link, dir, cfg, onProgress) {
  const post = await EXTRACTORS[link.platform](link, cfg);
  if (!post) return null;

  const media = post.media.slice(0, MAX_POST_ITEMS);
  const items = new Array(media.length);
  let done = 0;
  const step = () => onProgress?.((++done / media.length) * 100, { downloaded: done, total: media.length });

  // Видео из карусели — одним вызовом yt-dlp, по номерам элементов
  const videos = media.map((m, i) => ({ ...m, pos: i })).filter((m) => m.type === 'video');
  if (videos.length) {
    let files = [];
    try {
      files = await download(link.url, dir, cfg, undefined, {
        playlistItems: videos.map((v) => v.index).join(','),
      });
    } catch (err) {
      // Видео не скачалось (большое, длинное) — картинки поста всё равно отправим
      if (videos.length === media.length) throw err;
      console.warn(`[post] видео из ${link.url} пропущены: ${err.message}`);
    }
    for (const f of files) {
      const v = videos.find((x) => x.index === (f.index ?? 1)) ?? videos[0];
      items[v.pos] = { type: 'video', ...f };
      step();
    }
  }

  await Promise.all(
    media.map(async (m, i) => {
      if (m.type !== 'photo') return;
      const file = await downloadImage(m.url, join(dir, `photo_${String(i + 1).padStart(2, '0')}`), post.headers);
      if (file) items[i] = { type: 'photo', ...file };
      step();
    }),
  );

  const result = items.filter(Boolean);
  if (!result.length && !post.text) throw new DownloadError('unavailable', 'в посте нет ни картинок, ни текста');
  return { text: post.text, author: post.author, items: result };
}
