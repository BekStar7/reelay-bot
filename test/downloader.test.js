import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, createProgressTracker, proxyFor, retryBotCheck, pickYoutubeFormat, isYoutubeShort, DownloadError } from '../src/downloader.js';

test('classify: причины ошибок yt-dlp', () => {
  const cases = {
    'ERROR: [generic] File is larger than max-filesize (60000000 bytes > 52428800 bytes)': 'too_big',
    'ERROR: [TikTok] 123: Your IP address is blocked from accessing this post': 'blocked',
    'ERROR: [youtube] abc: The uploader has not made this video available in your country': 'blocked',
    'ERROR: [Instagram] C1a2: Requested content is not available, rate-limit reached or login required': 'private',
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot": 'bot_check',
    'ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies': 'bot_check',
    'ERROR: [TikTok] 7719869580608392449: Video not available, status code 10231; please report this issue': 'blocked',
    'ERROR: [youtube] abc: Video unavailable': 'unavailable',
    'ERROR: [TikTok] 123: HTTP Error 404: Not Found': 'unavailable',
    'ERROR: something completely unexpected': 'failed',
    '': 'failed',
  };
  for (const [stderr, reason] of Object.entries(cases)) {
    assert.equal(classify(stderr), reason, stderr);
  }
});

function track() {
  const calls = [];
  const t = createProgressTracker((percent, info) => calls.push({ percent, ...info }));
  return { t, calls, last: () => calls.at(-1) };
}

test('прогресс: одна дорожка', () => {
  const { t, last } = track();
  t.onSelected('REELAY_SELECTED 18');
  t.onLine('REELAY_PROGRESS 18 500 1000');
  assert.equal(last().percent, 50);
  t.onLine('REELAY_PROGRESS 18 1000 1000');
  assert.equal(last().percent, 100);
});

test('прогресс: видео + звук — пока звук не начат, на него закладываем 10 %', () => {
  const { t, last } = track();
  t.onSelected('REELAY_SELECTED 137+140');
  t.onLine('REELAY_PROGRESS 137 900 900');
  // видео скачано целиком, но звук ещё впереди: 900 / (900 / 0.9) = 90 %
  assert.equal(Math.round(last().percent), 90);
  t.onLine('REELAY_PROGRESS 140 50 100');
  assert.equal(Math.round(last().percent), 95); // 950 / 1000
  t.onLine('REELAY_PROGRESS 140 100 100');
  assert.equal(last().percent, 100);
  assert.equal(last().total, 1000);
});

test('прогресс: неизвестный размер и мусорные строки', () => {
  const { t, calls, last } = track();
  t.onLine('REELAY_PROGRESS 18 300 NA'); // размер неизвестен → считаем по скачанному
  assert.equal(last().percent, 100);
  t.onLine('REELAY_PROGRESS 18 NA NA'); // нечисловые байты — игнорируем
  t.onSelected('[download] Destination: x.mp4'); // не строка выбора формата
  assert.equal(calls.length, 1);
});

test('прогресс: не больше 100 %', () => {
  const { t, last } = track();
  t.onLine('REELAY_PROGRESS 18 1200 1000'); // оценка total бывает меньше факта
  assert.equal(last().percent, 100);
});

test('proxyFor: YouTube через свой прокси, остальное — через общий', () => {
  const cfg = { proxy: 'http://common:1', youtubeProxy: 'socks5://127.0.0.1:40000' };
  assert.equal(proxyFor('https://www.youtube.com/watch?v=jNQXAC9IVRw', cfg), cfg.youtubeProxy);
  assert.equal(proxyFor('https://youtu.be/jNQXAC9IVRw', cfg), cfg.youtubeProxy);
  assert.equal(proxyFor('https://www.instagram.com/reel/abc/', cfg), cfg.proxy);
  assert.equal(proxyFor('https://www.youtube.com/watch?v=x', { proxy: 'http://common:1' }), 'http://common:1');
  assert.equal(proxyFor('https://www.tiktok.com/@a/video/1', { youtubeProxy: 'socks5://x:1' }), '');
});

test('retryBotCheck: повторяет только bot_check и не больше attempts раз', async () => {
  let n = 0;
  const ok = await retryBotCheck(async () => {
    if (++n < 3) throw new DownloadError('bot_check');
    return 'done';
  }, { delayMs: 0 });
  assert.equal(ok, 'done');
  assert.equal(n, 3);

  n = 0;
  await assert.rejects(retryBotCheck(async () => { n++; throw new DownloadError('bot_check'); }, { delayMs: 0 }), { reason: 'bot_check' });
  assert.equal(n, 3);

  n = 0;
  await assert.rejects(retryBotCheck(async () => { n++; throw new DownloadError('too_big'); }, { delayMs: 0 }), { reason: 'too_big' });
  assert.equal(n, 1);
});

test('pickYoutubeFormat: 480p, если нет — ниже, если и ниже нет — что есть', () => {
  const MB = 1024 * 1024;
  const audio = [
    { format_id: '140-drc', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 10 * MB },
    { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 10 * MB },
    { format_id: '251', vcodec: 'none', acodec: 'opus', abr: 140, filesize: 11 * MB },
  ];
  const v = (id, height, mb, vcodec = 'avc1.4d401e') => ({ format_id: id, vcodec, acodec: 'none', height, filesize: mb * MB });
  const info = (...videos) => ({ duration: 600, formats: [...audio, ...videos] });

  // Есть 720p и 1080p, но берём 480p
  assert.deepEqual(pickYoutubeFormat(info(v('137', 1080, 20), v('136', 720, 15), v('135', 480, 8), v('134', 360, 5)), 50 * MB),
    { format: '135+140', height: 480, size: 18 * MB });
  // На 480p — H.264 раньше VP9
  assert.equal(pickYoutubeFormat(info(v('244', 480, 6, 'vp9'), v('135', 480, 8)), 50 * MB).format, '135+140');
  // 480p не влезает → 360p
  assert.equal(pickYoutubeFormat(info(v('135', 480, 45), v('134', 360, 20)), 50 * MB).format, '134+140');
  // Нет 480p и ниже → 720p, а не 1080p
  assert.equal(pickYoutubeFormat(info(v('137', 1080, 20), v('136', 720, 15)), 50 * MB).format, '136+140');
  // Размер по битрейту: 300 кбит/с × 600 с ≈ 21 МБ
  assert.equal(pickYoutubeFormat(info({ format_id: '134', vcodec: 'avc1', acodec: 'none', height: 360, tbr: 300 }), 50 * MB).format, '134+140');
  // Без отдельного звука — готовый mp4
  assert.equal(pickYoutubeFormat({ duration: 60, formats: [{ format_id: '18', vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4', height: 360, filesize: 5 * MB }] }, 50 * MB).format, '18');
  // Вертикальный Shorts: 480p — по короткой стороне (480×854), а не 240×426
  assert.equal(pickYoutubeFormat(info(
    { format_id: '229', vcodec: 'avc1', acodec: 'none', width: 240, height: 426, filesize: 1 * MB },
    { format_id: '231', vcodec: 'avc1', acodec: 'none', width: 480, height: 854, filesize: 3 * MB },
    { format_id: '232', vcodec: 'avc1', acodec: 'none', width: 720, height: 1280, filesize: 5 * MB },
  ), 50 * MB).format, '231+140');
  // Ничего не влезает
  assert.equal(pickYoutubeFormat(info(v('135', 480, 45), v('134', 360, 40)), 30 * MB), null);
});

test('isYoutubeShort: по пометке YouTube, без неё — вертикальное до 3 минут', () => {
  assert.equal(isYoutubeShort({ media_type: 'short', width: 1080, height: 1920, duration: 27 }), true);
  assert.equal(isYoutubeShort({ media_type: 'video', width: 1920, height: 1080, duration: 105 }), false);
  // открыли через /shorts/, но YouTube считает обычным видео
  assert.equal(isYoutubeShort({ media_type: 'video', width: 320, height: 240, duration: 19 }), false);
  assert.equal(isYoutubeShort({ media_type: 'livestream', width: 720, height: 1280, duration: 60 }), false);
  assert.equal(isYoutubeShort({ width: 1080, height: 1920, duration: 59 }), true);
  assert.equal(isYoutubeShort({ width: 1080, height: 1920, duration: 600 }), false);
  assert.equal(isYoutubeShort({ width: 1920, height: 1080, duration: 30 }), false);
});
