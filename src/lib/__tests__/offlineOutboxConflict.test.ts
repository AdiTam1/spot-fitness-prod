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
const decisions = import('../coachConflictDecision');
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
const CONFLICT = (conflictEventId = 'c1', code = 'MEAL_EDITED_BY_COACH') => json(412, { code, conflict: true, conflictEventId });

beforeEach(async () => {
  store.clear();
  (await decisions).clearCoachConflictChoicesForTests();
});

describe('outbox flush on a coach-edit conflict', () => {
  it('keep_mine: resends the same item with overrideConcurrentEdit and the same idempotency key', async () => {
    const m = await mod;
    await enqueue();
    const calls: Call[] = [];
    const synced: string[] = [];
    const res = await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT(), json(200, { ok: true })], calls),
      onEditConflict: async () => 'keep_mine' as const,
      onSyncedOne: (i) => synced.push(i.id),
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.overrideConcurrentEdit, undefined);
    assert.equal(calls[1].body.overrideConcurrentEdit, true);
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
        onEditConflict: handler,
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
      onEditConflict: () => {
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
      onEditConflict: () => 'keep_mine',
    });
    assert.equal(calls2.length, 2);
    assert.equal(res.synced, 0);
    const left = await m.getOfflineOutboxItems('u1');
    assert.equal(left.length, 1, 'kept for a later retry');
    assert.equal(left[0].serverFailures, 1);
  });

  it('keep_mine asks the page to reconcile (reload) so the next save is not stale', async () => {
    const m = await mod;
    await enqueue();
    const res = await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT(), json(200, { ok: true })], []),
      onEditConflict: async () => 'keep_mine' as const,
    });
    assert.equal(res.reconcileNeeded, true);
  });

  it('defer (nobody is looking) keeps the item untouched, sends nothing more and does not remember a decision', async () => {
    const m = await mod;
    await enqueue();
    const calls: Call[] = [];
    const res = await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT()], calls),
      onEditConflict: () => 'defer',
    });
    assert.equal(calls.length, 1);
    assert.equal(res.synced, 0);
    const left = await m.getOfflineOutboxItems('u1');
    assert.equal(left.length, 1);
    assert.equal(left[0].status, 'pending');
    assert.equal(left[0].serverFailures, 0);
    // a later flush with someone present asks normally
    let asked = 0;
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      ignoreBackoff: true,
      fetchFn: fakeFetch([CONFLICT(), json(200, { ok: true })], []),
      onEditConflict: () => {
        asked += 1;
        return 'keep_mine';
      },
    });
    assert.equal(asked, 1);
  });

  it('the same answer is reused for the same coach edit (no second dialog) but a newer coach edit asks again', async () => {
    const m = await mod;
    let asked = 0;
    const handler = () => {
      asked += 1;
      return 'keep_mine' as const;
    };
    await enqueue();
    await m.flushOfflineOutbox({ actorUserId: 'u1', fetchFn: fakeFetch([CONFLICT('c1'), json(200, {})], []), onEditConflict: handler });
    await enqueue();
    await m.flushOfflineOutbox({ actorUserId: 'u1', fetchFn: fakeFetch([CONFLICT('c1'), json(200, {})], []), onEditConflict: handler });
    assert.equal(asked, 1, 'same coach event: remembered');
    await enqueue();
    await m.flushOfflineOutbox({ actorUserId: 'u1', fetchFn: fakeFetch([CONFLICT('c2'), json(200, {})], []), onEditConflict: handler });
    assert.equal(asked, 2, 'a newer coach edit must ask again');
  });

  it('take_theirs blocks later queued edits of the same meal for this flush', async () => {
    const m = await mod;
    await enqueue();
    // a second item of the same lane that could not be merged (it was in flight when queued)
    store.set(
      'spot_offline_outbox_fallback_v1',
      JSON.stringify([
        ...JSON.parse(store.get('spot_offline_outbox_fallback_v1')!),
        { id: 'ob-2', actorUserId: 'u1', actorRole: 'trainee', traineeId: 'u1', date: '2026-12-01', mealSlotId: 'm1',
          action: 'upsert-meal-slot', payload: { action: 'upsert-meal-slot', mealSlotId: 'm1', meal: { items: [] } },
          queuedAt: Date.now() + 1000, status: 'pending', attempts: 0, serverFailures: 0 },
      ])
    );
    const calls: Call[] = [];
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT()], calls),
      onEditConflict: () => 'take_theirs',
    });
    assert.equal(calls.length, 1, 'ob-2 was not sent in the same pass');
    assert.deepEqual((await m.getOfflineOutboxItems('u1')).map((i) => i.id), ['ob-2']);
  });

  it('the coach direction (MEAL_EDITED_BY_TRAINEE) is handled the same way and the handler is told which side edited', async () => {
    const m = await mod;
    await enqueue();
    const seen: string[] = [];
    const rejected: string[] = [];
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([CONFLICT('t9', 'MEAL_EDITED_BY_TRAINEE')], []),
      onEditConflict: (_i, info) => {
        seen.push(`${info.code}:${info.eventId}`);
        return 'take_theirs';
      },
      onPermanentReject: (_i, msg) => rejected.push(msg),
    });
    assert.deepEqual(seen, ['MEAL_EDITED_BY_TRAINEE:t9']);
    assert.ok(rejected[0].includes('המתאמן'));
  });

  it('other 412 bodies keep the old behaviour (permanent rejection, no prompt)', async () => {
    const m = await mod;
    await enqueue();
    let asked = false;
    const rejected: string[] = [];
    await m.flushOfflineOutbox({
      actorUserId: 'u1',
      fetchFn: fakeFetch([json(412, { error: 'other precondition' })], []),
      onEditConflict: () => {
        asked = true;
        return 'keep_mine';
      },
      onPermanentReject: (_i, msg) => rejected.push(msg),
    });
    assert.equal(asked, false);
    assert.deepEqual(rejected, ['other precondition']);
  });
});
