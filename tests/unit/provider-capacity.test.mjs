import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderCapacity } from '../../capabilities/models/provider-capacity.mjs';

test('restored media jobs and text share a budget while independent services run', async () => {
  const pool = new ProviderCapacity();
  const route = { providerId: 'shared', concurrency: 1 };
  pool.restore(route.providerId, 'projectA/model');
  pool.restore(route.providerId, 'projectA/model');
  const order = [];
  const first = pool.run(route, () => order.push('first'));
  const second = pool.run(route, () => order.push('second'));
  assert.equal(pool.tryAcquire(route, 'projectB/image'), false);
  assert.equal(await pool.run({ providerId: 'other', concurrency: 1 }, () => 42), 42);
  assert.deepEqual(order, []);
  pool.release(route.providerId, 'projectA/model');
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(pool.tryAcquire(route, 'projectB/image'), true);
});

test('changing capacity preserves active jobs and cancels unstarted requests', async () => {
  const pool = new ProviderCapacity();
  const route = { providerId: 'gateway', concurrency: 1 };
  pool.tryAcquire(route, 'media1');
  const controller = new AbortController();
  const waiting = pool.run(route, () => assert.fail('cancelled task ran'), controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  const next = pool.run(route, () => 1);
  pool.setLimit(route.providerId, 2);
  assert.equal(await next, 1);
  assert.ok(pool.tryAcquire(route, 'media2'));
  pool.setLimit(route.providerId, 1);
  pool.release(route.providerId, 'media2');
  assert.equal(pool.tryAcquire(route, 'media3'), false);
  const pending = pool.run(route, () => assert.fail('closed pool ran work'));
  pool.close();
  await assert.rejects(pending, /关闭/);
});
