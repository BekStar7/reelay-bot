// Скачивание видео через локальный yt-dlp (+ ffmpeg для склейки дорожек).
// Никаких сторонних API: yt-dlp сам ходит на сайты и разбирает страницы.

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

export class DownloadError extends Error {
  constructor(reason, message) {
    super(message ?? reason);
    this.reason = reason; // too_big | too_long | blocked | private | unavailable | failed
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

function classify(stderr) {
  const s = stderr.toLowerCase();
  if (/file is larger than max-filesize/.test(s)) return 'too_big';
  // TikTok так отвечает и на гео-блок, и на удалённые посты
  if (/ip address is blocked|not available in your (country|region)|geo.?restrict/.test(s)) return 'blocked';
  if (/login|log in|sign in|private|cookies|age-restricted|confirm your age/.test(s)) return 'private';
  if (/not available|unavailable|removed|404|does not exist|no video formats/.test(s)) return 'unavailable';
  return 'failed';
}

/**
 * Скачивает видео по ссылке в dir.
 * onProgress(percent 0..100, { downloaded, total }) — общий прогресс по всем дорожкам.
 * @returns {Promise<Array<{path, size, title, duration, width, height, url}>>}
 */
export async function download(url, dir, cfg, onProgress) {
  const maxBytes = cfg.maxFileMb * 1024 * 1024;
  const args = [
    '--ignore-config',
    '--no-warnings',
    // Прогресс — одной строкой не чаще раза в секунду, в разбираемом формате
    '--progress', '--newline', '--progress-delta', '1',
    '--progress-template',
    `download:${PROGRESS} %(info.format_id)s %(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s`,
    '--no-playlist', // youtube watch?v=…&list=… → только само видео
    '--playlist-items', '1:4', // карусели Instagram — не больше 4 роликов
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
    '--print', 'after_move:%(.{filepath,title,duration,width,height,webpage_url})j',
  ];
  if (cfg.ffmpegPath) args.push('--ffmpeg-location', cfg.ffmpegPath);
  if (cfg.cookiesFile) args.push('--cookies', cfg.cookiesFile);
  if (cfg.proxy) args.push('--proxy', cfg.proxy);
  args.push('--', url);

  // Видео и звук качаются отдельными дорожками. Считаем общий прогресс по байтам;
  // размер ещё не начатой дорожки неизвестен — для звука закладываем 10 %.
  const parts = new Map(); // format_id -> { done, total }
  const onLine = (line) => {
    const [, formatId, done, total] = line.trim().split(/\s+/);
    const d = Number(done);
    const t = Number(total);
    if (!Number.isFinite(d)) return;
    parts.set(formatId, { done: d, total: Number.isFinite(t) && t > 0 ? t : d });
    const sum = (k) => [...parts.values()].reduce((a, p) => a + p[k], 0);
    const downloaded = sum('done');
    const knownTotal = sum('total');
    const expected = parts.size < expectedParts ? knownTotal / 0.9 : knownTotal;
    onProgress?.(Math.min(100, (downloaded / expected) * 100), { downloaded, total: expected });
  };
  let expectedParts = 1;
  const watchSelected = (line) => {
    const m = line.match(/REELAY_SELECTED (\S+)/);
    if (m) expectedParts = m[1].split('+').length;
  };

  const { code, stdout, stderr } = await run(cfg.ytdlpPath, args, {
    timeoutMs: cfg.timeoutSec * 1000,
    onLine,
    onStdout: watchSelected,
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
