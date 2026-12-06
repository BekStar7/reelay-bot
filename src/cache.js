// LRU-кэш file_id. Если задан file, кэш переживает перезапуск: читается при старте
// и сохраняется на диск (с задержкой, атомарно через временный файл + rename).

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function createCache({ max = 1000, file = '', saveDelayMs = 2000 } = {}) {
  const map = new Map(); // key -> value; порядок вставки = порядок давности использования
  let timer = null;
  let saving = Promise.resolve();

  if (file) {
    try {
      const entries = JSON.parse(await readFile(file, 'utf8'));
      for (const [k, v] of entries.slice(-max)) map.set(k, v);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`[cache] не удалось прочитать ${file}: ${err.message}`);
    }
  }

  function write() {
    const data = JSON.stringify([...map]);
    const tmp = `${file}.tmp`;
    saving = saving
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(tmp, data);
        await rename(tmp, file);
      })
      .catch((err) => console.warn('[cache] не удалось сохранить:', err.message));
    return saving;
  }

  function scheduleSave() {
    if (!file || timer) return;
    timer = setTimeout(() => {
      timer = null;
      write();
    }, saveDelayMs);
    timer.unref();
  }

  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key); // освежаем позицию в LRU
      map.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > max) map.delete(map.keys().next().value);
      scheduleSave();
    },
    delete(key) {
      if (map.delete(key)) scheduleSave();
    },
    get size() {
      return map.size;
    },
    /** Немедленно сохраняет кэш на диск (при остановке). */
    async flush() {
      if (!file) return;
      clearTimeout(timer);
      timer = null;
      await write();
    },
  };
}
