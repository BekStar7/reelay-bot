// Поиск ссылок на видео и посты TikTok / Instagram / YouTube в сообщении Telegram.

const PLATFORMS = [
  {
    name: 'tiktok',
    host: /(^|\.)tiktok\.com$/,
    // vm.tiktok.com/XXXX, vt.tiktok.com/XXXX, tiktok.com/t/XXXX, tiktok.com/@user/video/123
    path: (u) =>
      /^(vm|vt)\./.test(u.hostname) ||
      /^\/t\/[\w-]+/.test(u.pathname) ||
      /^\/@[^/]+\/(video|photo)\/\d+/.test(u.pathname),
  },
  {
    name: 'instagram',
    host: /(^|\.)(instagram\.com|instagr\.am)$/,
    // /reel/ID, /reels/ID, /p/ID, /tv/ID, /share/reel/ID, /share/ID, /user/reel/ID
    path: (u) => /^\/(?:[\w.]+\/)?(reels?|p|tv|share)\/[\w-]+/.test(u.pathname),
  },
  {
    name: 'youtube',
    host: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/,
    path: (u) => youtubeId(u) !== null || youtubePostId(u) !== null,
  },
];

const YT_ID = /^[\w-]{11}$/;

function youtubeId(u) {
  if (u.hostname.endsWith('youtu.be')) {
    const id = u.pathname.slice(1).split('/')[0];
    return YT_ID.test(id) ? id : null;
  }
  const v = u.searchParams.get('v');
  if (u.pathname === '/watch' && v && YT_ID.test(v)) return v;
  const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})(?:\/|$)/);
  return m ? m[1] : null;
}

// Посты сообщества: youtube.com/post/ID, youtube.com/channel/UC…/community?lb=ID
function youtubePostId(u) {
  const m = u.pathname.match(/^\/post\/([\w-]{10,})\/?$/);
  if (m) return m[1];
  const lb = u.searchParams.get('lb');
  return /\/community\/?$/.test(u.pathname) && lb && /^[\w-]{10,}$/.test(lb) ? lb : null;
}

/**
 * Что, скорее всего, за ссылкой: пост (картинки/карусель с описанием) или видео.
 * Короткие ссылки TikTok (vm./t/) могут оказаться фото-постом — это выяснится при загрузке.
 */
function linkKind(platform, u) {
  if (platform === 'youtube') return youtubePostId(u) ? 'post' : 'video';
  if (platform === 'tiktok') return /\/photo\/\d+/.test(u.pathname) ? 'post' : 'video';
  return /^\/(?:[\w.]+\/)?p\//.test(u.pathname) ? 'post' : 'video';
}

/** Разбирает строку в URL, если это поддерживаемая ссылка на видео. */
export function matchVideoUrl(raw) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.hostname = u.hostname.toLowerCase();

  const platform = PLATFORMS.find((p) => p.host.test(u.hostname) && p.path(u));
  if (!platform) return null;

  const kind = linkKind(platform.name, u);
  // Ключ кэша: одно и то же видео по разным ссылкам → один ключ.
  let key;
  if (platform.name === 'youtube' && kind === 'post') {
    const id = youtubePostId(u);
    key = `youtube:post:${id}`;
    u = new URL(`https://www.youtube.com/post/${id}`);
  } else if (platform.name === 'youtube') {
    key = `youtube:${youtubeId(u)}`;
    u = new URL(`https://www.youtube.com/watch?v=${youtubeId(u)}`);
  } else {
    u.hash = '';
    u.search = ''; // ?igsh=…, ?is_from_webapp=… — трекинг, видео не меняет
    // instagram.com/user/p/ID и instagram.com/p/ID — один пост
    const path = u.pathname.replace(/\/$/, '').replace(/^\/[\w.]+\/(reels?|p|tv)\//, '/$1/');
    key = `${platform.name}:${u.hostname.replace(/^(www|m)\./, '')}${path}`;
  }
  return { platform: platform.name, kind, url: u.toString(), key };
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+|\b(?:[\w-]+\.)*(?:tiktok\.com|instagram\.com|instagr\.am|youtube\.com|youtu\.be)\/[^\s<>"']+/gi;

/** Все поддерживаемые ссылки из сообщения (text/caption + entities), без дублей. */
export function extractVideoLinks(message, limit = 3) {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];

  const candidates = [];
  for (const e of entities) {
    // offset/length в UTF-16 — так же индексируются строки JS
    if (e.type === 'url') candidates.push(text.slice(e.offset, e.offset + e.length));
    else if (e.type === 'text_link') candidates.push(e.url);
  }
  if (candidates.length === 0) candidates.push(...(text.match(URL_RE) ?? []));

  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const m = matchVideoUrl(c.replace(/[).,!?»]+$/, ''));
    if (m && !seen.has(m.key)) {
      seen.add(m.key);
      out.push(m);
      if (out.length >= limit) break;
    }
  }
  return out;
}
