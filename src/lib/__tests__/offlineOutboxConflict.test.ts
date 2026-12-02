/** Outbox flush: HTTP 412 MEAL_EDITED_BY_COACH asks the user; keep-mine resends with an explicit override. */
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
type Call = { body: Record<string, unknown>; key: string | null };

const enqueue = async () =>
  (await mod).enqueueOfflineOutboxItem({
    id: 'ob-1', actorUserId: 'u1', actorRole: 'trainee', traineeId: 'u1', date: '2026-12-01',
    mealSlotId: 'm1', action: 'upsert-meal-slot', label: 'ארוחת בוקר',
    payload: { action: 'upsert-meal-slot', mealSlotId: 'm1', meal: { items: [] }, baseCoachEventId: '' },
  });

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(answers: Response[], calls: Call[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    calls.push({
      body: JSON.parse(String(init?.body)),
      key: new Headers(init?.headers as HeadersInit).get('X-Idempotency-Key'),
    });
    return answers.shift()!;
  }) as unknown as typeof fetch;
}
const CONFLICT = () => json(412, { code: 'MEAL_EDITED_BY_COACH', conflict: true });

beforeEach(() => store.clear());

describe('outbox flush on a coach-edit conflict', () => {
  it('keep_mine: resends the same item with overrideCoachEdit and the same idempotency key', async () => {
    const m = await mod;
    await enqueue();
    const calls: Call[] = [];
    const synced: string[] = [];
    const res = await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT(), json(200, { ok: true })], calls),
      onCoachEditConflict: async () => 'keep_mine' as const,
      onSyncedOne: (i) => synced.push(i.id),
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.overrideCoachEdit, undefined);
    assert.equal(calls[1].body.overrideCoachEdit, true);
    assert.equal(calls[1].key, 'ob-1');
    assert.deepEqual(synced, ['ob-1']);
    assert.equal(res.synced, 1);
    assert.equal((await m.getOfflineOutboxItems('u1')).length, 0);
  });

  it('take_theirs (and no handler at all): drops the item, reports it, never overrides', async () => {
    const m = await mod;
    const handlers: Array<(() => Promise<'take_theirs'>) | undefined> = [
      async () => 'take_theirs',
      undefined,
    ];
    for (const handler of handlers) {
      store.clear();
      await enqueue();
      const calls: Call[] = [];
      const rejected: string[] = [];
      const res = await m.flushOfflineOutbox({
        actorUserId: 'u1',
        fetchFn: fakeFetch([CONFLICT()], calls),
        onCoachEditConflict: handler,
        onPermanentReject: (_i, msg) => rejected.push(msg),
      });
      assert.equal(calls.length, 1);
      assert.equal(res.synced, 0);
      assert.equal(rejected.length, 1);
      assert.ok(rejected[0].includes('גרסת המאמן'));
      assert.equal((await m.getOfflineOutboxItems('u1')).length, 0);
    }
  });

  it('a throwing handler counts as take_theirs; a failing override goes through the normal retry rules', async () => {
    const m = await mod;
    await enqueue();
    const calls: Call[] = [];
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT()], calls),
      onCoachEditConflict: () => {
        throw new Error('dialog broke');
      },
    });
    assert.equal(calls.length, 1);
    assert.equal((await m.getOfflineOutboxItems('u1')).length, 0);

    store.clear();
    await enqueue();
    const calls2: Call[] = [];
    const res = await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT(), json(503, { error: 'busy' })], calls2),
      onCoachEditConflict: () => 'keep_mine',
    });
    assert.equal(calls2.length, 2);
    assert.equal(res.synced, 0);
    const left = await m.getOfflineOutboxItems('u1');
    assert.equal(left.length, 1, 'kept for a later retry');
    assert.equal(left[0].serverFailures, 1);
  });

  it('other 412 bodies keep the old behaviour (permanent rejection, no prompt)', async () => {
    const m = await mod;
    await enqueue();
    let asked = false;
    const rejected: string[] = [];
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([json(412, { error: 'other precondition' })], []),
      onCoachEditConflict: () => {
        asked = true;
        return 'keep_mine';
      },
      onPermanentReject: (_i, msg) => rejected.push(msg),
    });
    assert.equal(asked, false);
    assert.deepEqual(rejected, ['other precondition']);
  });
});
