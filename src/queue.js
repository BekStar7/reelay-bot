// Очередь задач с ограничением параллельности и максимальной длиной.

export function createQueue({ concurrency, maxQueue, onError = (err) => console.error('[job]', err) }) {
  let active = 0;
  const pending = [];
  let idleWaiters = [];

  function drain() {
    while (active < concurrency && pending.length) {
      const job = pending.shift();
      active++;
      Promise.resolve()
        .then(job)
        .catch(onError)
        .finally(() => {
          active--;
          drain();
        });
    }
    if (active === 0 && pending.length === 0) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters = [];
    }
  }

  return {
    /** Ставит задачу в очередь. false — очередь переполнена, задача отброшена. */
    push(job) {
      if (pending.length >= maxQueue) return false;
      pending.push(job);
      drain();
      return true;
    },
    /** true — все слоты заняты, новая задача будет ждать. */
    get busy() {
      return active >= concurrency;
    },
    get active() {
      return active;
    },
    get size() {
      return pending.length;
    },
    /** Промис, который выполнится, когда не останется ни активных, ни ждущих задач. */
    idle() {
      if (active === 0 && pending.length === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}
