import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYoutubePost, youtubeImageUrl, parseTiktokItem, tiktokImages, parseInstagramInfo } from '../src/posts.js';

const img = (id, crop = '') => ({
  thumbnails: [
    { url: `https://yt3.ggpht.com/${id}=s288${crop}-rw-nd-v1`, width: 288 },
    { url: `https://yt3.ggpht.com/${id}=s994${crop}-rw-nd-v1`, width: 994 },
  ],
});

const ytPage = (post) =>
  `<html><script>var ytInitialData = ${JSON.stringify({ contents: { a: [{ backstagePostRenderer: post }] } })};</script></html>`;

test('youtube: картинка в полном размере, без кропа и webp', () => {
  assert.equal(youtubeImageUrl(img('abc').thumbnails), 'https://yt3.ggpht.com/abc=s2048-rj');
  assert.equal(
    youtubeImageUrl(img('xyz', '-c-fcrop64=1,00001000ffffefff').thumbnails),
    'https://yt3.ggpht.com/xyz=s2048-rj',
  );
  assert.equal(youtubeImageUrl([]), null);
});

test('youtube: пост с несколькими картинками и текстом', () => {
  const post = parseYoutubePost(
    ytPage({
      authorText: { runs: [{ text: 'Channel' }] },
      contentText: { runs: [{ text: 'Привет, ' }, { text: 'https://example.com' }, { text: ' 👋' }] },
      backstageAttachment: {
        postMultiImageRenderer: {
          images: [{ backstageImageRenderer: { image: img('one') } }, { backstageImageRenderer: { image: img('two') } }],
        },
      },
    }),
  );
  assert.deepEqual(post, {
    text: 'Привет, https://example.com 👋',
    author: 'Channel',
    images: ['https://yt3.ggpht.com/one=s2048-rj', 'https://yt3.ggpht.com/two=s2048-rj'],
  });
});

test('youtube: одна картинка, видео-вложение, текстовый пост', () => {
  assert.deepEqual(
    parseYoutubePost(ytPage({ contentText: { runs: [{ text: 'x' }] }, backstageAttachment: { backstageImageRenderer: { image: img('a') } } })).images,
    ['https://yt3.ggpht.com/a=s2048-rj'],
  );
  const withVideo = parseYoutubePost(ytPage({ contentText: { runs: [{ text: 'Новое видео' }] }, backstageAttachment: { videoRenderer: { videoId: 'dQw4w9WgXcQ' } } }));
  assert.equal(withVideo.text, 'Новое видео\n\nhttps://youtu.be/dQw4w9WgXcQ');
  assert.deepEqual(withVideo.images, []);
  assert.deepEqual(parseYoutubePost(ytPage({ contentText: { runs: [{ text: 'просто текст' }] } })).images, []);
  assert.equal(parseYoutubePost('<html></html>'), null);
});

const ttPage = (itemStruct) =>
  `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
    __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct }, statusCode: 0 } },
  })}</script>`;

test('tiktok: фото-пост — картинки (jpeg предпочтительнее webp) и описание', () => {
  const item = parseTiktokItem(
    ttPage({
      desc: 'Подпись #тег',
      imagePost: {
        images: [
          { imageURL: { urlList: ['https://p16.tiktokcdn.com/a~tplv-photomode.webp', 'https://p16.tiktokcdn.com/a~tplv-photomode.jpeg?x=1'] } },
          { imageURL: { urlList: ['https://p16.tiktokcdn.com/b.webp'] } },
          { imageURL: { urlList: [] } },
        ],
      },
    }),
  );
  assert.equal(item.desc, 'Подпись #тег');
  assert.deepEqual(tiktokImages(item), ['https://p16.tiktokcdn.com/a~tplv-photomode.jpeg?x=1', 'https://p16.tiktokcdn.com/b.webp']);
});

test('tiktok: обычное видео и чужая страница', () => {
  assert.deepEqual(tiktokImages(parseTiktokItem(ttPage({ desc: 'видео', video: {} }))), []);
  assert.equal(parseTiktokItem('<html>captcha</html>'), null);
  assert.deepEqual(tiktokImages(null), []);
});

test('instagram: карусель из картинок и видео', () => {
  const post = parseInstagramInfo({
    _type: 'playlist',
    description: '  Описание поста  ',
    channel: 'nasa',
    entries: [
      { formats: [], thumbnails: [{ url: 'https://cdn/small.jpg' }, { url: 'https://cdn/big.jpg' }] },
      { formats: [{ url: 'https://cdn/v.mp4' }], thumbnails: [{ url: 'https://cdn/cover.jpg' }] },
      { thumbnail: 'https://cdn/only.jpg' },
      { formats: [] }, // ни видео, ни картинки — пропускаем
    ],
  });
  assert.equal(post.text, 'Описание поста');
  assert.equal(post.author, 'nasa');
  assert.deepEqual(post.media, [
    { type: 'photo', url: 'https://cdn/big.jpg' },
    { type: 'video', index: 2 },
    { type: 'photo', url: 'https://cdn/only.jpg' },
  ]);
});

test('instagram: пост из одной картинки', () => {
  const post = parseInstagramInfo({ description: 'x', formats: [], thumbnails: [{ url: 'https://cdn/1.jpg' }] });
  assert.deepEqual(post.media, [{ type: 'photo', url: 'https://cdn/1.jpg' }]);
});

test('fetchPost: обычное видео YouTube — не пост (null, без запроса страницы)', async () => {
  const { fetchPost } = await import('../src/posts.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('страница не должна запрашиваться'); };
  try {
    const link = { platform: 'youtube', kind: 'video', url: 'https://www.youtube.com/watch?v=jUJ6k4RXjIM' };
    assert.equal(await fetchPost(link, '/tmp', {}), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});
