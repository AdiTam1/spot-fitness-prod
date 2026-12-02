import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createStorageMutex } from '../offlineOutbox';

describe('offline outbox storage mutex', () => {
  it('runs operations one at a time, in order', async () => {
    const run = createStorageMutex(1000);
    const order: string[] = [];
    const a = run(async () => {
      order.push('a:start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a:end');
      return 'A';
    });
    const b = run(async () => {
      order.push('b:start');
      return 'B';
    });
    assert.deepEqual(await Promise.all([a, b]), ['A', 'B']);
    assert.deepEqual(order, ['a:start', 'a:end', 'b:start']);
  });

  it('abandons an operation that never settles (aborted IndexedDB transaction) and keeps the queue alive', async () => {
    const run = createStorageMutex(30);
    const hung = run(() => new Promise<string>(() => {}));
    const next = run(async () => 'next');
    assert.equal(await hung, undefined);
    assert.equal(await next, 'next');
  });

  it('a rejected operation does not block later ones and still rejects its own caller', async () => {
    const run = createStorageMutex(1000);
    const bad = run(async () => {
      throw new Error('boom');
    });
    const ok = run(async () => 42);
    await assert.rejects(bad, /boom/);
    assert.equal(await ok, 42);
  });

  it('a late settle after the timeout is ignored', async () => {
    const run = createStorageMutex(20);
    let release: (v: string) => void = () => {};
    const slow = run(() => new Promise<string>((r) => (release = r)));
    assert.equal(await slow, undefined);
    release('late');
    assert.equal(await run(async () => 'fresh'), 'fresh');
  });
});

import { pickOutboxEvictionVictim } from '../offlineOutbox';
import type { OfflineOutboxItem } from '../offlineOutbox';

const mk = (id: string, queuedAt: number, status: 'pending' | 'dead_letter'): OfflineOutboxItem =>
  ({ id, queuedAt, status }) as unknown as OfflineOutboxItem;

describe('outbox eviction order', () => {
  it('drops failed (dead-letter) items before any pending item', () => {
    const items = [mk('old-pending', 1, 'pending'), mk('dead', 5, 'dead_letter'), mk('new-pending', 9, 'pending')];
    assert.equal(pickOutboxEvictionVictim(items)?.id, 'dead');
  });
  it('drops the oldest pending item when nothing has failed', () => {
    const items = [mk('b', 5, 'pending'), mk('a', 1, 'pending')];
    assert.equal(pickOutboxEvictionVictim(items)?.id, 'a');
  });
  it('returns undefined for an empty list', () => {
    assert.equal(pickOutboxEvictionVictim([]), undefined);
  });
});

import { stableNameId } from '../scrapers/israeliScrapers';

describe('scraper fallback id', () => {
  it('is deterministic, filter-safe and differs per product', () => {
    assert.equal(stableNameId('אורז  בסמטי'), stableNameId('  אורז  בסמטי '));
    assert.notEqual(stableNameId('אורז'), stableNameId('עדשים'));
    assert.match(stableNameId('אורז, (בסמטי)'), /^nm[0-9a-f]{16}$/);
  });
});
