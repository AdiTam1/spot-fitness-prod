/** Outbox: day patches with water go in as a change against a base; merging two queued edits must keep the oldest base. */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
const fakeLs = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
(globalThis as unknown as { window: unknown }).window = { localStorage: fakeLs, navigator: { onLine: true } };

const mod = import('../offlineOutbox');
const merge = import('../staleMerge');

const water = (id: string, base: number, cups: number) => ({
  id, actorUserId: 'u1', actorRole: 'trainee' as const, traineeId: 'u1', date: '2026-12-01',
  action: 'patch-day-metrics' as const, label: 'מים',
  payload: { action: 'patch-day-metrics', traineeId: 'u1', date: '2026-12-01', patch: { waterCups: cups }, base: { waterCups: base } },
});

beforeEach(() => store.clear());

describe('outbox water coalescing', () => {
  it('two offline taps (17 -> 18 -> 19) become one change of +2 against 17', async () => {
    const m = await mod;
    await m.enqueueOfflineOutboxItem(water('w1', 17, 18));
    await m.enqueueOfflineOutboxItem(water('w2', 18, 19));
    const items = await m.getOfflineOutboxItems({ actorUserId: 'u1', includeDeadLetter: false });
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].payload.base, { waterCups: 17 });
    assert.deepEqual(items[0].payload.patch, { waterCups: 19 });
    // the server still holds 17 (nothing was sent): 17 + (19 - 17) = 19, no cup lost
    const { mergeCounter } = await merge;
    assert.equal(mergeCounter(17, 19, 17, 0, 40), 19);
    // and a cup added meanwhile on another device (server 18) is kept: 18 + 2 = 20
    assert.equal(mergeCounter(18, 19, 17, 0, 40), 20);
  });

  it('a patch that was already sent is not merged into (it may have been applied)', async () => {
    const m = await mod;
    await m.enqueueOfflineOutboxItem(water('w1', 17, 18));
    const [first] = await m.getOfflineOutboxItems({ actorUserId: 'u1', includeDeadLetter: false });
    // sent, but the answer never came back (network): the server may have applied it
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch,
    });
    const [sent] = await m.getOfflineOutboxItems({ actorUserId: 'u1', includeDeadLetter: false });
    assert.ok(sent.attempts > 0);
    await m.enqueueOfflineOutboxItem(water('w2', 18, 19));
    const items = await m.getOfflineOutboxItems({ actorUserId: 'u1', includeDeadLetter: false });
    assert.equal(items.length, 2);
    const later = items.find((i) => i.id !== first.id)!;
    assert.deepEqual(later.payload.base, { waterCups: 18 });
  });
});
