// Скачивание видео (и метаданные постов) через локальный yt-dlp (+ ffmpeg для склейки дорожек).
// Никаких сторонних API: yt-dlp сам ходит на сайты и разбирает страницы.

import { spawn } from 'node:child_process';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export class DownloadError extends Error {
  constructor(reason, message) {
    super(message ?? reason);
    this.reason = reason; // too_big | too_long | not_short | blocked | bot_check | private | unavailable | failed
  }
}

// Строки прогресса (см. --progress-template) — не копим, а отдаём в onLine
const PROGRESS = 'REELAY_PROGRESS';

function run(bin, args, { timeoutMs, onLine, onStdout }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: AbortSignal.timeout(timeoutMs),
    });
    let stdout = '';
    let stderr = '';
    const lines = (handle) => {
      let buf = '';
      return (d) => {
        buf += d;
        const parts = buf.split('\n');
        buf = parts.pop();
        for (const line of parts) handle(line);
      };
    };
    const route = (line, store) => {
      if (line.includes(PROGRESS)) onLine?.(line);
      else store(line);
    };
    child.stdout.setEncoding('utf8').on('data', lines((l) => route(l, (x) => {
      stdout += `${x}\n`;
      onStdout?.(x);
    })));
    child.stderr.setEncoding('utf8').on('data', lines((l) => route(l, (x) => (stderr = `${stderr}${x}\n`.slice(-4000)))));
    child.on('error', (err) =>
      reject(err.name === 'AbortError' ? new DownloadError('failed', 'yt-dlp: timeout') : err),
    );
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export function classify(stderr) {
  const s = stderr.toLowerCase();
  if (/file is larger than max-filesize/.test(s)) return 'too_big';
  // TikTok так отвечает и на гео-блок, и на удалённые посты
  // YouTube: «The uploader has not made this video available in your country»
  // TikTok: «Video not available, status code 10231» — ролик скрыт в стране сервера
  if (/ip address is blocked|available in your (country|region)|geo.?restrict|status code 10231/.test(s)) return 'blocked';
  // YouTube: «Sign in to confirm you’re not a bot» — IP сервера под подозрением, нужны cookies или прокси
  if (/not a bot/.test(s)) return 'bot_check';
  if (/login|log in|sign in|private|cookies|age-restricted|confirm your age/.test(s)) return 'private';
  if (/not available|unavailable|removed|404|does not exist|no video formats/.test(s)) return 'unavailable';
  return 'failed';
}

/**
 * Считает общий прогресс по строкам yt-dlp.
 * Видео и звук качаются отдельными дорожками. Считаем общий прогресс по байтам;
 * размер ещё не начатой дорожки неизвестен — для звука закладываем 10 %.
 */
export function createProgressTracker(onProgress) {
  const parts = new Map(); // format_id -> { done, total }
  let expectedParts = 1;
  const sum = (k) => [...parts.values()].reduce((a, p) => a + p[k], 0);

  return {
    /** «REELAY_SELECTED 137+140» — выбранный формат: сколько дорожек будет. */
    onSelected(line) {
      const m = line.match(/REELAY_SELECTED (\S+)/);
      if (m) expectedParts = m[1].split('+').length;
    },
    /** «REELAY_PROGRESS <format_id> <downloaded> <total>» */
    onLine(line) {
      const [, formatId, done, total] = line.trim().split(/\s+/);
      const d = Number(done);
      const t = Number(total);
      if (!Number.isFinite(d)) return;
      parts.set(formatId, { done: d, total: Number.isFinite(t) && t > 0 ? t : d });
      const downloaded = sum('done');
      const knownTotal = sum('total');
      const expected = parts.size < expectedParts ? knownTotal / 0.9 : knownTotal;
      onProgress?.(Math.min(100, (downloaded / expected) * 100), { downloaded, total: expected });
    },
  };
}

const YOUTUBE_HOST = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/;

/** Прокси для ссылки: у YouTube свой (WARP), если задан, иначе общий. */
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function proxyFor(url, cfg) {
  return (cfg.youtubeProxy && YOUTUBE_HOST.test(hostOf(url)) ? cfg.youtubeProxy : cfg.proxy) || '';
}

/** Общие аргументы сети: cookies, прокси, путь к ffmpeg. */
function netArgs(cfg, url) {
  const args = [];
  if (cfg.ffmpegPath) args.push('--ffmpeg-location', cfg.ffmpegPath);
  if (cfg.cookiesFile) args.push('--cookies', cfg.cookiesFile);
  const proxy = proxyFor(url, cfg);
  if (proxy) args.push('--proxy', proxy);
  return args;
}

/**
 * Повторяет fn, если YouTube ответил «not a bot»: через WARP проверка срабатывает
 * не на каждый запрос, и вторая-третья попытка через пару секунд обычно проходит.
 */
export async function retryBotCheck(fn, { attempts = 3, delayMs = 3000, label = '' } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err?.reason !== 'bot_check' || i >= attempts) throw err;
      console.warn(`[retry] ${label} bot_check, попытка ${i + 1} из ${attempts}`);
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
}

/**
 * Метаданные без скачивания (yt-dlp -J). Для постов без видео (картинки Instagram)
 * форматов нет — это не ошибка, картинки берём из thumbnails.
 */
export async function probe(url, cfg) {
  const args = [
    '--ignore-config', '--no-warnings',
    '-J', '--ignore-no-formats-error',
    '--socket-timeout', '20', '--retries', '3',
    '--js-runtimes', `node:${process.execPath}`,
    ...netArgs(cfg, url),
    '--', url,
  ];
  const { code, stdout, stderr } = await run(cfg.ytdlpPath, args, { timeoutMs: 60_000 });
  const json = stdout.trim().split('\n').find((l) => l.startsWith('{'));
  if (code === 0 && json) return JSON.parse(json);
  throw new DownloadError(classify(stderr), stderr.trim().split('\n').at(-1));
}

/** Размер формата в байтах: точный, примерный или по битрейту и длительности. */
function formatSize(f, duration) {
  return f.filesize || f.filesize_approx || (f.tbr && duration ? Math.round((f.tbr * 1000 / 8) * duration) : 0);
}

/**
 * Shorts ли это. YouTube сам помечает ролик (yt-dlp: media_type = short), даже если
 * прислали обычную ссылку watch?v=…; без пометки — вертикальный и не длиннее 3 минут.
 */
export function isYoutubeShort(info) {
  if (info.media_type) return info.media_type === 'short';
  return info.height > info.width && info.duration > 0 && info.duration <= 180;
}

/** Основное качество YouTube: 480p — быстро качается и почти всегда влезает в лимит. */
export const YOUTUBE_HEIGHT = 480;

/**
 * Порядок высот: сначала целевая и ниже (480 → 360 → 240…), затем выше, от меньшей
 * (720 → 1080…) — если низкого качества у видео нет, берём то, что есть.
 */
function heightRank(h, target) {
  return h <= target ? [0, -h] : [1, h];
}

/**
 * Выбирает формат YouTube, который влезает в лимит Telegram вместе со звуком:
 * 480p, если нет — ниже, если и ниже нет — то, что есть.
 * @returns {null | {format: string, height: number, size: number}}
 */
export function pickYoutubeFormat(info, maxBytes, target = YOUTUBE_HEIGHT) {
  const budget = maxBytes * 0.95; // запас на контейнер mp4 и неточность оценки
  const dur = info.duration;
  // «480p» — по короткой стороне кадра: у вертикальных Shorts это 480×854, а не 270×480
  const res = (f) => (f.width && f.height ? Math.min(f.width, f.height) : f.height ?? 0);
  const formats = (info.formats ?? [])
    .map((f) => ({ ...f, size: formatSize(f, dur), res: res(f) }))
    .filter((f) => f.size > 0);
  const has = (c) => c && c !== 'none';
  const byHeight = (a, b) => {
    const [ga, ha] = heightRank(a.res, target);
    const [gb, hb] = heightRank(b.res, target);
    return ga - gb || ha - hb;
  };

  // Звук: AAC (m4a), без «-drc» (сжатая динамика), с наибольшим битрейтом
  const audios = formats
    .filter((f) => !has(f.vcodec) && has(f.acodec))
    .sort((a, b) =>
      (/^mp4a/.test(b.acodec) - /^mp4a/.test(a.acodec)) ||
      (/drc/.test(a.format_id) - /drc/.test(b.format_id)) ||
      ((b.abr ?? 0) - (a.abr ?? 0)));
  const audio = audios[0];

  // Видео без звука: по высоте (см. heightRank), на одной высоте — сначала H.264
  // (играет во всех клиентах Telegram), затем с большим битрейтом
  const videos = formats
    .filter((f) => has(f.vcodec) && !has(f.acodec) && f.res)
    .sort((a, b) => byHeight(a, b) || (/^avc1/.test(b.vcodec) - /^avc1/.test(a.vcodec)) || (b.size - a.size));
  if (audio) {
    for (const v of videos) {
      if (v.size + audio.size <= budget) return { format: `${v.format_id}+${audio.format_id}`, height: v.res, size: v.size + audio.size };
    }
  }

  // Готовые mp4 со звуком (обычно 360p, формат 18)
  const muxed = formats.filter((f) => has(f.vcodec) && has(f.acodec) && f.ext === 'mp4').sort(byHeight);
  const m = muxed.find((f) => f.size <= budget);
  return m ? { format: m.format_id, height: m.res, size: m.size } : null;
}

/**
 * Скачивает видео по ссылке в dir.
 * onProgress(percent 0..100, { downloaded, total }) — общий прогресс по всем дорожкам.
 * opts.playlistItems — какие элементы карусели качать («2,4»), по умолчанию первые 4.
 * @returns {Promise<Array<{path, size, title, duration, width, height, url, index}>>}
 */
export async function download(url, dir, cfg, onProgress, { playlistItems = '1:4' } = {}) {
  const maxBytes = cfg.maxFileMb * 1024 * 1024;
  const args = [
    '--ignore-config',
    '--no-warnings',
    // Прогресс — одной строкой не чаще раза в секунду, в разбираемом формате
    '--progress', '--newline', '--progress-delta', '1',
    '--progress-template',
    `download:${PROGRESS} %(info.format_id)s %(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s`,
    '--no-playlist', // youtube watch?v=…&list=… → только само видео
    '--playlist-items', playlistItems, // карусели Instagram — по умолчанию не больше 4 роликов
    // Совместимость с Telegram: H.264 + AAC в mp4. Сначала — самый крупный вариант,
    // который влезает в лимит (≈90 % на видео, остальное звук), затем до 720p.
    '-S', `vcodec:h264,size:${Math.floor(maxBytes * 0.9)},res:720,acodec:aac,ext:mp4:m4a`,
    '-f', 'bv*+ba/b',
    '--merge-output-format', 'mp4',
    '--max-filesize', String(maxBytes),
    '--match-filter', `!is_live & duration <=? ${cfg.maxDuration}`,
    '--socket-timeout', '20',
    '--retries', '3',
    '--concurrent-fragments', '4',
    '--restrict-filenames',
    '-P', dir,
    '-o', '%(id).60s_%(autonumber)s.%(ext)s',
    // YouTube требует JS-движок для расшифровки подписей — используем этот же Node
    '--js-runtimes', `node:${process.execPath}`,
    // Печатаем JSON по каждому готовому файлу (после склейки/перемещения)
    '--no-simulate',
    // прошёл --match-filter, формат выбран; format_id вида «137+140» = видео + звук
    '--print', 'video:REELAY_SELECTED %(format_id)s',
    '--print', 'after_move:%(.{filepath,title,duration,width,height,webpage_url,playlist_index})j',
  ];
  let source = ['--', url];
  if (YOUTUBE_HOST.test(hostOf(url))) {
    // YouTube: сначала форматы и длительность, затем качество под лимит (720p → 480p → 360p).
    // Качаем по уже полученному JSON — второго запроса страницы не будет.
    const info = await probe(url, cfg);
    // Из YouTube бот качает только Shorts
    if (!isYoutubeShort(info)) throw new DownloadError('not_short');
    if (info.is_live || info.duration > cfg.maxDuration) throw new DownloadError('too_long');
    const has = (c) => c && c !== 'none';
    const playable = (info.formats ?? []).filter((f) => has(f.vcodec) || has(f.acodec));
    // Одни раскадровки: YouTube не отдал видео (обычно — ограничение по IP), а не «слишком большое»
    if (!playable.length) throw new DownloadError('failed', 'YouTube не отдал ни одного формата видео');
    const pick = pickYoutubeFormat(info, maxBytes);
    if (pick) {
      console.log(`[yt] ${info.id}: ${pick.height}p, ~${(pick.size / 1048576).toFixed(1)} МБ (${pick.format})`);
      args[args.indexOf('bv*+ba/b')] = pick.format;
    } else if (playable.some((f) => formatSize(f, info.duration) > 0)) {
      throw new DownloadError('too_big');
    } else {
      // Размеры неизвестны — выбирает yt-dlp по -S (до 480p), лимит проверит --max-filesize
      console.log(`[yt] ${info.id}: размеры форматов неизвестны, выбирает yt-dlp`);
      const i = args.indexOf('-S') + 1;
      args[i] = `vcodec:h264,res:${YOUTUBE_HEIGHT},acodec:aac,ext:mp4:m4a`;
    }
    const infoPath = join(dir, 'info.json');
    await writeFile(infoPath, JSON.stringify(info));
    source = ['--load-info-json', infoPath];
  }
  args.push(...netArgs(cfg, url), ...source);

  const progress = createProgressTracker(onProgress);

  const { code, stdout, stderr } = await run(cfg.ytdlpPath, args, {
    timeoutMs: cfg.timeoutSec * 1000,
    onLine: progress.onLine,
    onStdout: progress.onSelected,
  });

  const items = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const info = JSON.parse(line);
    const st = await stat(info.filepath).catch(() => null);
    if (!st) continue;
    if (st.size > maxBytes) throw new DownloadError('too_big');
    items.push({
      path: info.filepath,
      size: st.size,
      title: info.title,
      duration: info.duration ? Math.round(info.duration) : undefined,
      width: info.width ?? undefined,
      height: info.height ?? undefined,
      url: info.webpage_url ?? url,
      index: info.playlist_index ?? undefined,
    });
  }
  if (items.length) return items;

  if (code === 0) {
    // Успешный выход без файлов: формат выбран, но не скачан → упёрлись в --max-filesize;
    // до выбора формата не дошло → отсёк --match-filter (длинное видео или эфир).
    throw new DownloadError(stdout.includes('REELAY_SELECTED') ? 'too_big' : 'too_long');
  }
  throw new DownloadError(classify(stderr), stderr.trim().split('\n').at(-1));
}

/** Обновление самого yt-dlp (сайты часто меняются — держим свежую версию). */
export async function selfUpdate(cfg) {
  const { code, stdout, stderr } = await run(cfg.ytdlpPath, ['-U'], { timeoutMs: 120_000 });
  const msg = (stdout + stderr).trim().split('\n').at(-1);
  console.log(`[yt-dlp -U] exit ${code}: ${msg}`);
}

export async function version(cfg) {
  const { stdout } = await run(cfg.ytdlpPath, ['--version'], { timeoutMs: 15_000 });
  return stdout.trim();
}
