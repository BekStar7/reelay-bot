import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCache } from '../src/cache.js';

test('LRU: вытесняет самый давно использованный ключ', async () => {
  const cache = await createCache({ max: 2 });
  cache.set('a', [1]);
  cache.set('b', [2]);
  cache.get('a'); // a теперь свежее b
  cache.set('c', [3]);
  assert.deepEqual(cache.get('a'), [1]);
  assert.equal(cache.get('b'), undefined);
  assert.deepEqual(cache.get('c'), [3]);
  assert.equal(cache.size, 2);
});

test('переживает перезапуск, если задан файл', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reelay-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'cache.json');

  const first = await createCache({ max: 10, file });
  first.set('youtube:abc', ['file-1']);
  first.set('tiktok:x', ['file-2', 'file-3']);
  first.delete('tiktok:x');
  await first.flush();

  const second = await createCache({ max: 10, file });
  assert.deepEqual(second.get('youtube:abc'), ['file-1']);
  assert.equal(second.get('tiktok:x'), undefined);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [['youtube:abc', ['file-1']]]);
});

test('при загрузке оставляет только последние max записей', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reelay-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cache.json');
  await writeFile(file, JSON.stringify([['a', [1]], ['b', [2]], ['c', [3]]]));

  const cache = await createCache({ max: 2, file });
  assert.equal(cache.get('a'), undefined);
  assert.deepEqual(cache.get('c'), [3]);
});

test('битый файл не ломает запуск', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reelay-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cache.json');
  await writeFile(file, '{not json');

  const warn = t.mock.method(console, 'warn', () => {});
  const cache = await createCache({ file });
  assert.equal(cache.size, 0);
  assert.equal(warn.mock.callCount(), 1);
});
