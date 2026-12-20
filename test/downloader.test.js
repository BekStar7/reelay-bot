import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, createProgressTracker, proxyFor, retryBotCheck, pickYoutubeFormat, DownloadError } from '../src/downloader.js';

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

test('pickYoutubeFormat: качество под лимит вместе со звуком', () => {
  const MB = 1024 * 1024;
  const info = (videoMb) => ({
    duration: 600,
    formats: [
      { format_id: '140-drc', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 10 * MB },
      { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 10 * MB },
      { format_id: '251', vcodec: 'none', acodec: 'opus', abr: 140, filesize: 11 * MB },
      { format_id: '137', vcodec: 'avc1.640028', acodec: 'none', height: 1080, filesize: videoMb[1080] * MB },
      { format_id: '136', vcodec: 'avc1.4d401f', acodec: 'none', height: 720, filesize: videoMb[720] * MB },
      { format_id: '247', vcodec: 'vp9', acodec: 'none', height: 720, filesize: 5 * MB },
      { format_id: '135', vcodec: 'avc1.4d401e', acodec: 'none', height: 480, filesize_approx: videoMb[480] * MB },
      { format_id: '134', vcodec: 'avc1.4d401e', acodec: 'none', height: 360, tbr: 300 },
      { format_id: '18', vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', ext: 'mp4', height: 360, filesize: 30 * MB },
    ],
  });
  // 720p влезает — 1080p не берём
  assert.equal(pickYoutubeFormat(info({ 1080: 30, 720: 20, 480: 10 }), 50 * MB).format, '136+140');
  // 720p + звук = 55 МБ > 50 → 480p
  assert.deepEqual(pickYoutubeFormat(info({ 1080: 90, 720: 45, 480: 30 }), 50 * MB), { format: '135+140', height: 480, size: 40 * MB });
  // 480p тоже не влезает → 360p (размер по битрейту: 300 кбит/с × 600 с ≈ 21 МБ)
  assert.equal(pickYoutubeFormat(info({ 1080: 90, 720: 60, 480: 45 }), 50 * MB).format, '134+140');
  // H.264 не влезает ни в каком качестве → VP9
  assert.equal(pickYoutubeFormat(info({ 1080: 90, 720: 60, 480: 45 }), 20 * MB).format, '247+140');
  // ничего не влезает
  assert.equal(pickYoutubeFormat(info({ 1080: 90, 720: 60, 480: 45 }), 10 * MB), null);
});
