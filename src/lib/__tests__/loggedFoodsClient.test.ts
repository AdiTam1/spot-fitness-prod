import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LOGGED_FOODS_FULL_REFRESH_MS,
  LOGGED_FOODS_TTL_MS,
  addLoggedItemsToCache,
  clearLoggedFoodsCache,
  isLoggedOnlyFood,
  loadLoggedFoods,
  loggedEntryToHistoryItem,
  readLoggedFoodsCache,
} from '../loggedFoodsClient';
import type { LoggedFoodEntry } from '../loggedFoodIndex';

const entry = (n: string, extra: Partial<LoggedFoodEntry> = {}): LoggedFoodEntry => ({
  k: `n:${n}`,
  n,
  c: 1,
  d: '2026-12-01',
  g: 150,
  m: [100, 10, 10, 2],
  ...extra,
});

function fakeFetch(answers: unknown[]) {
  const calls: string[] = [];
  const impl = async (url: string) => {
    calls.push(url);
    const body = answers.shift();
    return { ok: true, status: 200, json: async () => body };
  };
  return { calls, impl };
}

describe('loggedFoodsClient', () => {
  beforeEach(() => clearLoggedFoodsCache());

  it('loads once, then serves the cache until the TTL, then revalidates with since', async () => {
    let t = 1_000_000;
    const now = () => t;
    const f = fakeFetch([
      { stamp: 's1', items: [entry('ביצה')] },
      { stamp: 's1', unchanged: true },
    ]);
    const a = await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    assert.equal(a?.items[0].n, 'ביצה');
    assert.deepEqual(f.calls, ['/api/food/logged']);

    t += LOGGED_FOODS_TTL_MS - 1;
    await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    assert.equal(f.calls.length, 1, 'fresh cache: no request');

    t += 2;
    const b = await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    assert.deepEqual(f.calls[1], '/api/food/logged?since=s1&delta=1');
    assert.equal(b?.items[0].n, 'ביצה', 'unchanged keeps the cached items');
    assert.equal(b?.fetchedAt, t);
  });

  it('a changed diary REPLACES the cached index (a removed food leaves the search)', async () => {
    const f = fakeFetch([
      { stamp: 's1', items: [entry('ביצה'), entry('לחם')] },
      { stamp: 's2', items: [entry('לחם')] },
    ]);
    await loadLoggedFoods('u1', 'u1', { fetchImpl: f.impl });
    const b = await loadLoggedFoods('u1', 'u1', { force: true, fetchImpl: f.impl });
    assert.deepEqual(b?.items.map((e) => e.n), ['לחם']);
    assert.equal(b?.stamp, 's2');
  });

  it('a delta replaces only the foods it names (FOT: a meal save moves a few rows, not the list)', async () => {
    const f = fakeFetch([
      { stamp: 's1', items: [entry('ביצה'), entry('לחם'), entry('גבינה')] },
      { stamp: 's2', base: 's1', upsert: [entry('ביצה', { c: 5, d: '2026-12-18' }), entry('טונה')], remove: ['n:ביצה', 'n:גבינה'] },
    ]);
    await loadLoggedFoods('u1', 'u1', { fetchImpl: f.impl });
    const b = await loadLoggedFoods('u1', 'u1', { force: true, fetchImpl: f.impl });
    assert.match(f.calls[1], /since=s1&delta=1$/);
    assert.equal(b?.stamp, 's2');
    assert.deepEqual(b?.items.map((e) => e.n).sort(), ['ביצה', 'טונה', 'לחם'].sort());
    assert.equal(b?.items.find((e) => e.n === 'ביצה')?.c, 5);
    assert.equal(readLoggedFoodsCache('u1', 'u1')?.stamp, 's2');
  });

  it('a delta made from another version is not applied; the next request asks for the whole list', async () => {
    const f = fakeFetch([
      { stamp: 's1', items: [entry('ביצה')] },
      { stamp: 's3', base: 's2', upsert: [entry('טונה')], remove: [] },
      { stamp: 's3', items: [entry('טונה')] },
    ]);
    await loadLoggedFoods('u1', 'u1', { fetchImpl: f.impl });
    const b = await loadLoggedFoods('u1', 'u1', { force: true, fetchImpl: f.impl });
    assert.deepEqual(b?.items.map((e) => e.n), ['ביצה'], 'kept as it was');
    const c = await loadLoggedFoods('u1', 'u1', { fetchImpl: f.impl });
    assert.equal(f.calls[2], '/api/food/logged', 'no since, no delta');
    assert.deepEqual(c?.items.map((e) => e.n), ['טונה']);
  });

  it('once the last whole list is a day old, no delta is asked for', async () => {
    let t = 5_000_000;
    const now = () => t;
    const f = fakeFetch([
      { stamp: 's1', items: [entry('ביצה')] },
      { stamp: 's2', base: 's1', upsert: [], remove: [] },
      { stamp: 's3', items: [entry('לחם')] },
    ]);
    await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    t += LOGGED_FOODS_TTL_MS + 1;
    await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    t += LOGGED_FOODS_FULL_REFRESH_MS;
    const c = await loadLoggedFoods('u1', 'u1', { now, fetchImpl: f.impl });
    assert.equal(f.calls[2], '/api/food/logged?since=s2');
    assert.deepEqual(c?.items.map((e) => e.n), ['לחם']);
  });

  it('a coach sends traineeId; the cache is per viewer and trainee', async () => {
    const f = fakeFetch([{ stamp: 'x', items: [entry('טונה')] }]);
    await loadLoggedFoods('coach1', 't9', { asCoach: true, fetchImpl: f.impl });
    assert.deepEqual(f.calls, ['/api/food/logged?traineeId=t9']);
    assert.equal(readLoggedFoodsCache('coach1', 't9')?.items.length, 1);
    assert.equal(readLoggedFoodsCache('t9', 't9'), null, "the trainee's own cache is separate");
  });

  it('shares one in-flight request; network failure or unavailable keeps the old cache', async () => {
    let resolve!: (v: unknown) => void;
    let count = 0;
    const slow = async () => {
      count++;
      return { ok: true, status: 200, json: () => new Promise((r) => (resolve = r)) };
    };
    const p1 = loadLoggedFoods('u2', 'u2', { fetchImpl: slow });
    const p2 = loadLoggedFoods('u2', 'u2', { fetchImpl: slow });
    await new Promise((r) => setImmediate(r));
    resolve({ stamp: 'a', items: [entry('אורז')] });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(count, 1);
    assert.equal(r1, r2);

    const failing = async () => {
      throw new Error('offline');
    };
    const r3 = await loadLoggedFoods('u2', 'u2', { force: true, fetchImpl: failing });
    assert.equal(r3?.items[0].n, 'אורז');
    const unavailable = fakeFetch([{ items: [], unavailable: true }]);
    const r4 = await loadLoggedFoods('u2', 'u2', { force: true, fetchImpl: unavailable.impl });
    assert.equal(r4?.items[0].n, 'אורז');
  });

  it('rejects malformed cached data instead of crashing the drawer', async () => {
    const f = fakeFetch([{ stamp: 's', items: [{ k: 1 }, null, 'x', entry('קוטג׳')] }]);
    const r = await loadLoggedFoods('u3', 'u3', { fetchImpl: f.impl });
    assert.deepEqual(r?.items.map((e) => e.n), ['קוטג׳']);
  });

  it('optimistic add after a save makes the new food searchable at once', async () => {
    const f = fakeFetch([{ stamp: 's', items: [entry('ביצה')] }]);
    await loadLoggedFoods('u4', 'u4', { fetchImpl: f.impl });
    const next = addLoggedItemsToCache('u4', 'u4', '2026-12-18', [
      { name: 'חומוס', grams: 100, macros: { calories: 170, protein: 8, carbs: 14, fat: 9 } },
    ]);
    assert.equal(next?.items[0].n, 'חומוס');
    assert.equal(next?.stamp, 's', 'the stamp is kept so the next revalidation replaces the guess');
    clearLoggedFoodsCache();
    assert.equal(readLoggedFoodsCache('u4', 'u4'), null);
  });

  it('maps an entry to a search result: last portion first, catalog id kept when known', () => {
    const plain = loggedEntryToHistoryItem(entry('שקשוקה', { g: 350, pn: undefined }));
    assert.ok(isLoggedOnlyFood(plain));
    assert.equal(plain.units[0].grams, 350);
    assert.equal(plain.lastUnitLabel, plain.units[0].label);
    assert.deepEqual(plain.per100g, { calories: 100, protein: 10, carbs: 10, fat: 2 });
    const matched = loggedEntryToHistoryItem(entry('ביצה', { cid: 'moh-1', g: 100, pn: 'שקשוקה' }));
    assert.equal(matched.id, 'moh-1');
    assert.equal(isLoggedOnlyFood(matched), false);
    assert.equal(matched.units.length, 1, 'no duplicate 100 g unit');
    assert.match(matched.category, /שקשוקה/);
  });
});

describe('drawer search with logged foods', () => {
  it('a logged food in the personal history is found by a plural/stem query; catalog ranking is unchanged', async () => {
    const { getInstantLocalFoods } = await import('../foodSearchClient');
    const hist = loggedEntryToHistoryItem(entry('שקשוקה עם ביצה', { m: [123, 7, 5, 8] }));
    const res = getInstantLocalFoods({
      query: 'ביצים',
      sourceGroup: 'favorites_recent',
      retailSubSite: 'all',
      personalHistory: [hist],
      favoriteIds: [],
    });
    assert.ok(res.some((r) => r.id === hist.id), 'stem match on a history item');
    const none = getInstantLocalFoods({
      query: 'ביצים',
      sourceGroup: 'favorites_recent',
      retailSubSite: 'all',
      personalHistory: [],
      favoriteIds: [],
    });
    assert.equal(none.some((r) => r.id === hist.id), false);
  });
});

describe('list_logged_foods quota', () => {
  it('caps pages per trainee (6 a minute), so a looping agent cannot move unbounded data', async () => {
    const { consumeRoleRateLimit } = await import('../roleRateLimit');
    const who = { id: `quota-${Date.now()}`, role: 'trainee' as const };
    const results: boolean[] = [];
    for (let i = 0; i < 7; i++) results.push((await consumeRoleRateLimit(who, 'agent_logged_foods_list')).allowed);
    assert.deepEqual(results, [true, true, true, true, true, true, false]);
  });
});
