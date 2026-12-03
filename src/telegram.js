// Минимальный клиент Telegram Bot API на встроенном fetch (Node 24).

export class TelegramError extends Error {
  constructor(method, data, status) {
    super(`${method}: ${data?.description ?? `HTTP ${status}`}`);
    this.code = data?.error_code ?? status;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

export function createApi(token, baseUrl = 'https://api.telegram.org') {
  const root = `${baseUrl.replace(/\/$/, '')}/bot${token}`;

  /** Вызов метода. params — объект (JSON) или FormData (загрузка файлов). */
  async function call(method, params = {}, { signal, retries = 3 } = {}) {
    const isForm = params instanceof FormData;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(`${root}/${method}`, {
          method: 'POST',
          body: isForm ? params : JSON.stringify(params),
          headers: isForm ? undefined : { 'content-type': 'application/json' },
          signal,
        });
      } catch (err) {
        // сетевые сбои: повторяем с паузой, отмену — пробрасываем
        if (signal?.aborted || attempt >= retries) throw err;
        await sleep(1000 * 2 ** attempt, signal);
        continue;
      }
      const data = await res.json().catch(() => null);
      if (data?.ok) return data.result;

      const retryAfter = data?.parameters?.retry_after;
      if ((retryAfter || res.status >= 500) && attempt < retries) {
        await sleep((retryAfter ?? 2 ** attempt) * 1000, signal);
        continue;
      }
      throw new TelegramError(method, data, res.status);
    }
  }

  /** Бесконечный long polling; onUpdate вызывается для каждого апдейта. */
  async function poll(onUpdate, { signal, allowedUpdates = ['message'] } = {}) {
    let offset = 0;
    while (!signal?.aborted) {
      let updates;
      try {
        updates = await call(
          'getUpdates',
          { offset, timeout: 50, allowed_updates: allowedUpdates },
          { signal, retries: 0 },
        );
      } catch (err) {
        if (signal?.aborted) return;
        console.error('[poll]', err.message);
        await sleep(3000, signal).catch(() => {});
        continue;
      }
      for (const u of updates) {
        offset = u.update_id + 1;
        try {
          onUpdate(u);
        } catch (err) {
          console.error('[update]', err);
        }
      }
    }
  }

  return { call, poll };
}
