import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchVideoUrl, extractVideoLinks } from '../src/links.js';

test('распознаёт видео-ссылки', () => {
  const ok = {
    'https://vm.tiktok.com/ZMabc123/': 'tiktok',
    'https://vt.tiktok.com/ZSxyz/': 'tiktok',
    'https://www.tiktok.com/@user.name/video/7312345678901234567?is_from_webapp=1': 'tiktok',
    'https://www.tiktok.com/t/ZT8abc/': 'tiktok',
    'https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=abc': 'instagram',
    'https://instagram.com/p/C1a2B3c4D5e/': 'instagram',
    'https://www.instagram.com/reels/C1a2B3c4D5e/': 'instagram',
    'https://www.instagram.com/share/reel/BAabc123/': 'instagram',
    'https://youtu.be/dQw4w9WgXcQ?si=xyz': 'youtube',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123': 'youtube',
    'https://youtube.com/shorts/dQw4w9WgXcQ?feature=share': 'youtube',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ': 'youtube',
    'youtu.be/dQw4w9WgXcQ': 'youtube',
  };
  for (const [url, platform] of Object.entries(ok)) {
    assert.equal(matchVideoUrl(url)?.platform, platform, url);
  }
});

test('игнорирует не-видео', () => {
  for (const url of [
    'https://www.instagram.com/someuser/',
    'https://www.tiktok.com/@someuser',
    'https://www.youtube.com/@channel',
    'https://www.youtube.com/playlist?list=PL123',
    'https://example.com/reel/abc',
    'https://evil-youtube.com/watch?v=dQw4w9WgXcQ',
    'not a url',
  ]) {
    assert.equal(matchVideoUrl(url), null, url);
  }
});

test('один ролик по разным ссылкам → один ключ', () => {
  const a = matchVideoUrl('https://youtu.be/dQw4w9WgXcQ?si=1');
  const b = matchVideoUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ');
  assert.equal(a.key, b.key);
  assert.equal(a.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  const c = matchVideoUrl('https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=abc');
  const d = matchVideoUrl('https://instagram.com/reel/C1a2B3c4D5e');
  assert.equal(c.key, d.key);
});

test('extractVideoLinks: entities, text_link, кириллица и эмодзи перед ссылкой', () => {
  const text = 'Смотри 🔥 https://youtu.be/dQw4w9WgXcQ и вот';
  const offset = text.indexOf('https');
  const msg = {
    text,
    entities: [
      { type: 'url', offset, length: 'https://youtu.be/dQw4w9WgXcQ'.length },
      { type: 'text_link', offset: text.length - 3, length: 3, url: 'https://vm.tiktok.com/ZMabc123/' },
    ],
  };
  assert.deepEqual(
    extractVideoLinks(msg).map((l) => l.platform),
    ['youtube', 'tiktok'],
  );
});

test('extractVideoLinks: подпись к фото и без entities, без дублей', () => {
  const msg = { caption: 'тут instagram.com/reel/C1a2B3c4D5e и снова https://www.instagram.com/reel/C1a2B3c4D5e/).' };
  const links = extractVideoLinks(msg);
  assert.equal(links.length, 1);
  assert.equal(links[0].platform, 'instagram');
});
