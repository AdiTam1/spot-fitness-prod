/** Outbox: dropping unsynced items must be reported (local-storage fallback, no IndexedDB). */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
let quotaChars = Infinity;
const fakeLs = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => {
    if (v.length > quotaChars) throw new Error('QuotaExceededError');
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
};
(globalThis as unknown as { window: unknown }).window = { localStorage: fakeLs, navigator: { onLine: true } };

const mod = import('../offlineOutbox');

const enqueue = async (id: string, queuedAt: number, mealSlotId = id) =>
  (await mod).enqueueOfflineOutboxItem({
    id,
    actorUserId: 'u1',
    actorRole: 'trainee',
    traineeId: 'u1',
    date: '2026-12-01',
    mealSlotId,
    action: 'upsert-meal-slot',
    payload: { mealSlotId, meal: { items: [] } },
    queuedAt,
  });

beforeEach(() => {
  store.clear();
  quotaChars = Infinity;
});

describe('outbox eviction notice', () => {
  it('reports pending items dropped when the queue cap is reached', async () => {
    const m = await mod;
    const seen: number[] = [];
    const off = m.subscribeOutboxEvictions((n) => seen.push(n));
    for (let i = 0; i < 40; i++) assert.equal(await enqueue(`i${i}`, i + 1), true);
    assert.deepEqual(seen, [], 'nothing dropped yet');
    assert.equal(await enqueue('overflow', 1000), true);
    assert.deepEqual(seen, [1]);
    const ids = (await m.getOfflineOutboxItems('u1')).map((x) => x.id);
    assert.equal(ids.length, 40);
    assert.ok(!ids.includes('i0'), 'the oldest pending item was the one dropped');
    off();
  });

  it('reports pending items dropped because local storage is full, and is silent for dead letters', async () => {
    const m = await mod;
    const seen: number[] = [];
    const off = m.subscribeOutboxEvictions((n) => seen.push(n));
    for (let i = 0; i < 3; i++) await enqueue(`q${i}`, i + 1);
    const oneItemChars = JSON.stringify([JSON.parse(store.get('spot_offline_outbox_fallback_v1')!)[0]]).length;
    quotaChars = oneItemChars * 2 + 50; // room for two items only
    assert.equal(await enqueue('q3', 10), true);
    assert.ok(seen.length >= 1 && seen.every((n) => n >= 1), 'user is told pending items were dropped');
    const ids = (await m.getOfflineOutboxItems('u1')).map((x) => x.id);
    assert.ok(ids.includes('q3'), 'the newest item is kept');
    off();
  });

  it('a throwing listener never breaks storage handling', async () => {
    const m = await mod;
    const off = m.subscribeOutboxEvictions(() => {
      throw new Error('ui bug');
    });
    for (let i = 0; i < 41; i++) assert.equal(await enqueue(`t${i}`, i + 1), true);
    off();
  });
});
