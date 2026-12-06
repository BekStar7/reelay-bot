import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../src/queue.js';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

test('не запускает больше concurrency задач одновременно', async () => {
  const q = createQueue({ concurrency: 2, maxQueue: 10 });
  let running = 0;
  let peak = 0;
  const gates = [];
  for (let i = 0; i < 5; i++) {
    const gate = deferred();
    gates.push(gate);
    q.push(async () => {
      running++;
      peak = Math.max(peak, running);
      await gate.promise;
      running--;
    });
  }
  await Promise.resolve();
  assert.equal(q.active, 2);
  assert.equal(q.size, 3);
  assert.equal(q.busy, true);

  for (const g of gates) g.resolve();
  await q.idle();
  assert.equal(peak, 2);
  assert.equal(q.active, 0);
  assert.equal(q.busy, false);
});

test('отбрасывает задачи сверх maxQueue', async () => {
  const q = createQueue({ concurrency: 1, maxQueue: 1 });
  const gate = deferred();
  assert.equal(q.push(() => gate.promise), true); // сразу запускается
  assert.equal(q.push(async () => {}), true); // ждёт в очереди
  assert.equal(q.push(async () => {}), false); // очередь полна
  gate.resolve();
  await q.idle();
});

test('ошибка в задаче не останавливает очередь', async () => {
  const errors = [];
  const q = createQueue({ concurrency: 1, maxQueue: 5, onError: (e) => errors.push(e.message) });
  const done = [];
  q.push(async () => {
    throw new Error('boom');
  });
  q.push(() => {
    throw new Error('sync boom');
  });
  q.push(async () => done.push('ok'));
  await q.idle();
  assert.deepEqual(errors, ['boom', 'sync boom']);
  assert.deepEqual(done, ['ok']);
});

test('idle() сразу выполняется на пустой очереди', async () => {
  const q = createQueue({ concurrency: 1, maxQueue: 1 });
  await q.idle();
});
