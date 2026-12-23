/**
 * SQL-level integration tests against a REAL Postgres with the project's schema + migrations applied.
 * Skipped unless SPOT_TEST_DATABASE_URL is set. The database name must contain "test" (safety guard:
 * these tests write and delete rows). See docs/WORKFLOWS.md "Running DB integration tests".
 *
 * Not covered here: semantic/hybrid food search (needs pgvector >= 0.7 for halfvec).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.SPOT_TEST_DATABASE_URL;
const enabled = Boolean(url);
let pool: pg.Pool;
const q = <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
  pool.query<T>(sql, params);

before(async () => {
  if (!enabled) return;
  pool = new pg.Pool({ connectionString: url, max: 20 });
  // Safety guard: these tests write and delete rows. Ask the server which database we are really on.
  const { rows } = await pool.query('select current_database() as db');
  if (!/test/i.test(rows[0].db)) {
    await pool.end();
    throw new Error(`refusing to run DB tests against "${rows[0].db}": database name must contain "test"`);
  }
});
after(async () => {
  if (enabled) await pool.end();
});

const opts = { skip: enabled ? false : 'SPOT_TEST_DATABASE_URL not set' };

describe('consume_api_rate_limits (persistent limiter)', opts, () => {
  const consume = async (key: string, hour: number, day: number) =>
    (await q('select * from consume_api_rate_limits($1,$2,$3)', [key, hour, day])).rows[0];

  it('allows up to the hour limit, then blocks with window=hour and a retry hint', async () => {
    const key = `t:hour:${Date.now()}`;
    for (let i = 0; i < 3; i++) assert.equal((await consume(key, 3, 100)).allowed, true, `call ${i}`);
    const blocked = await consume(key, 3, 100);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.blocked_window, 'hour');
    assert.ok(blocked.retry_after_sec >= 1 && blocked.retry_after_sec <= 3600);
  });

  it('blocks on the day limit even when the hour limit is fine', async () => {
    const key = `t:day:${Date.now()}`;
    for (let i = 0; i < 2; i++) await consume(key, 100, 2);
    const blocked = await consume(key, 100, 2);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.blocked_window, 'day');
  });

  it('keeps separate counters per key and refuses empty keys', async () => {
    const a = `t:a:${Date.now()}`;
    const b = `t:b:${Date.now()}`;
    await consume(a, 1, 10);
    assert.equal((await consume(a, 1, 10)).allowed, false);
    assert.equal((await consume(b, 1, 10)).allowed, true);
    assert.equal((await consume('   ', 5, 5)).allowed, false);
  });

  it('is atomic under concurrency: 40 parallel calls with limit 10 allow exactly 10', async () => {
    const key = `t:race:${Date.now()}`;
    const results = await Promise.all(Array.from({ length: 40 }, () => consume(key, 10, 1000)));
    assert.equal(results.filter((r) => r.allowed).length, 10);
  });
});

describe('scraper checkpoint leases', opts, () => {
  const acquire = async (src: string, owner: string, ttl = 300) =>
    (await q('select acquire_scraper_checkpoint_lease($1,$2,$3) as r', [src, owner, ttl])).rows[0].r;
  const release = async (src: string, owner: string) =>
    (await q('select release_scraper_checkpoint_lease($1,$2) as r', [src, owner])).rows[0].r;

  it('grants one owner at a time, lets the owner re-acquire, and frees on release', async () => {
    const src = `lease-${Date.now()}`;
    assert.equal((await acquire(src, 'worker-1')).acquired, true);
    const other = await acquire(src, 'worker-2');
    assert.equal(other.acquired, false);
    assert.equal(other.reason, 'already_locked');
    assert.equal((await acquire(src, 'worker-1')).acquired, true, 'same owner can renew');
    assert.equal(await release(src, 'worker-2'), false, 'non-owner cannot release');
    assert.equal(await release(src, 'worker-1'), true);
    assert.equal((await acquire(src, 'worker-2')).acquired, true);
  });

  it('takes over an expired lease and rejects invalid arguments', async () => {
    const src = `lease-exp-${Date.now()}`;
    await acquire(src, 'worker-1');
    await q("update scraper_sync_checkpoints set locked_until = now() - interval '1 minute' where source_id = $1", [src]);
    assert.equal((await acquire(src, 'worker-2')).acquired, true);
    assert.equal((await acquire('', 'x')).acquired, false);
    assert.equal((await acquire(src, '')).reason, 'invalid_args');
  });

  it('exactly one of 20 racing workers wins the lease', async () => {
    const src = `lease-race-${Date.now()}`;
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => acquire(src, `w-${i}`)));
    assert.equal(results.filter((r) => r.acquired).length, 1);
  });
});

describe('upsert_food_catalog_batch', opts, () => {
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: `מוצר ${id}`, name_norm: `מוצר ${id}`, brand: 'Test', category: 'x',
    calories: 120, protein: 10, carbs: 5, fat: 2, source: 'scraper', content_hash: `h-${id}`, ...over,
  });
  const upsert = async (items: unknown[]) =>
    (await q('select upsert_food_catalog_batch($1::jsonb) as r', [JSON.stringify(items)])).rows[0].r;

  it('inserts new rows, skips unchanged ones, and updates when the content hash changes', async () => {
    const id = `ub-${Date.now()}`;
    const first = await upsert([item(id)]);
    assert.equal(first.inserted, 1);
    const again = await upsert([item(id)]);
    assert.equal(again.inserted, 0);
    assert.equal(again.updated, 0);
    assert.equal(again.skipped_unchanged, 1);
    const changed = await upsert([item(id, { calories: 200, content_hash: 'new-hash' })]);
    assert.equal(changed.updated, 1);
    const row = (await q('select calories from food_catalog_items where id=$1', [id])).rows[0];
    assert.equal(Number(row.calories), 200);
  });

  it('deduplicates repeated ids within one batch (no 21000 error)', async () => {
    const id = `ub-dup-${Date.now()}`;
    const res = await upsert([item(id), item(id, { name: 'dup', name_norm: 'dup' })]);
    assert.equal(res.total, 2);
    assert.equal(res.inserted, 1);
  });

  it('drops invalid rows (no name / all-zero macros) and clamps macros to sane ranges', async () => {
    const ok = `ub-ok-${Date.now()}`;
    const res = await upsert([
      item(`ub-zero-${Date.now()}`, { calories: 0, protein: 0, carbs: 0, fat: 0 }),
      { id: `ub-noname-${Date.now()}`, name: '', name_norm: '', calories: 10 },
      item(ok, { calories: 99999, protein: 5000 }),
    ]);
    assert.equal(res.inserted, 1);
    const row = (await q('select calories, protein from food_catalog_items where id=$1', [ok])).rows[0];
    assert.equal(Number(row.calories), 950);
    assert.equal(Number(row.protein), 100);
  });

  it('handles non-array / empty input gracefully', async () => {
    assert.equal((await upsert([])).total, 0);
    assert.equal((await q("select upsert_food_catalog_batch('{}'::jsonb) as r")).rows[0].r.total, 0);
    assert.equal((await q('select upsert_food_catalog_batch(null) as r')).rows[0].r.total, 0);
  });

  it('strips non-digits from barcodes', async () => {
    const id = `ub-bar-${Date.now()}`;
    await upsert([item(id, { barcode: '729-000 0012' })]);
    assert.equal((await q('select barcode from food_catalog_items where id=$1', [id])).rows[0].barcode, '7290000012');
  });
});

describe('insert_ai_trace_with_prune', opts, () => {
  const trace = (id: string, over: Record<string, unknown> = {}) => ({
    id, userId: 'u1', userName: 'U', userRole: 'trainee', mode: 'analyze', queueType: 'crashed', ...over,
  });
  const insert = async (t: unknown, media: unknown[] = []) =>
    (await q('select insert_ai_trace_with_prune($1::jsonb,$2::jsonb) as r', [JSON.stringify(t), JSON.stringify(media)])).rows[0].r;

  it('caps the crashed queue at 100 while never evicting pinned (saved) traces', async () => {
    await q("delete from ai_trace_conversations where queue_type='crashed'");
    await insert(trace('pinned-1', { isSaved: true, createdAt: '2020-01-01T00:00:00Z' }));
    for (let i = 0; i < 120; i++) {
      await insert(trace(`c-${i}`, { createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
    }
    const { rows } = await q("select count(*)::int as n, bool_or(id='pinned-1') as pinned from ai_trace_conversations where queue_type='crashed'");
    assert.equal(rows[0].n, 100);
    assert.equal(rows[0].pinned, true, 'pinned trace survives pruning even though it is the oldest');
    const oldest = (await q("select id from ai_trace_conversations where queue_type='crashed' and id like 'c-%' order by created_at asc limit 1")).rows[0].id;
    assert.equal(oldest, 'c-21', 'FIFO: oldest unpinned traces are evicted first');
  });

  it('is idempotent on the same id and stores media rows', async () => {
    const id = `m-${Date.now()}`;
    await insert(trace(id, { queueType: 'history' }), [{ hash: 'h1', angle: 'top', dataUrl: 'data:image/png;base64,AA' }]);
    await insert(trace(id, { queueType: 'history', errorCode: 'E1' }), [{ hash: 'h2', angle: 'side', dataUrl: 'data:x' }]);
    assert.equal((await q('select count(*)::int n from ai_trace_conversations where id=$1', [id])).rows[0].n, 1);
    const media = (await q('select media_hash from ai_trace_media where trace_id=$1', [id])).rows;
    assert.deepEqual(media.map((m) => m.media_hash), ['h2'], 'media is replaced, not duplicated');
  });
});

describe('row level security and grants', opts, () => {
  async function asRole<T>(role: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query(`set role ${role}`);
      return await fn(c);
    } finally {
      await c.query('reset role');
      c.release();
    }
  }

  for (const table of ['coaches', 'trainees', 'trainee_groups', 'nutrition_templates']) {
    it(`anon and authenticated cannot read or write ${table}`, async () => {
      for (const role of ['anon', 'authenticated']) {
        await asRole(role, async (c) => {
          await assert.rejects(c.query(`select * from ${table} limit 1`), /permission denied/i, `${role} select`);
          await assert.rejects(c.query(`delete from ${table}`), /permission denied/i, `${role} delete`);
        });
      }
    });
  }

  it('service_role can still read and write the sensitive tables', async () => {
    await asRole('service_role', async (c) => {
      const id = `rls-${Date.now()}`;
      await c.query(
        `insert into coaches (id,email,password,name,invite_code) values ($1,$2,'x','n',$3)`,
        [id, `${id}@t.l`, id]
      );
      assert.equal((await c.query('select count(*)::int n from coaches where id=$1', [id])).rows[0].n, 1);
      await c.query('delete from coaches where id=$1', [id]);
    });
  });

  it('anon can read the public food catalog but RLS blocks writes', async () => {
    const id = `rls-food-${Date.now()}`;
    await q(
      `insert into food_catalog_items (id,name,name_norm,calories,protein,carbs,fat) values ($1,'n','n',1,1,1,1)`,
      [id]
    );
    await asRole('anon', async (c) => {
      assert.equal((await c.query('select id from food_catalog_items where id=$1', [id])).rowCount, 1);
      assert.equal((await c.query('delete from food_catalog_items where id=$1', [id])).rowCount, 0, 'delete filtered by RLS');
      assert.equal((await c.query("update food_catalog_items set name='hacked' where id=$1", [id])).rowCount, 0);
      await assert.rejects(
        c.query(`insert into food_catalog_items (id,name,name_norm,calories,protein,carbs,fat) values ('x-anon','n','n',1,1,1,1)`),
        /row-level security|permission denied/i
      );
    });
    assert.equal((await q('select name from food_catalog_items where id=$1', [id])).rows[0].name, 'n');
  });

  it('privileged RPCs are not executable by anon', async () => {
    await asRole('anon', async (c) => {
      await assert.rejects(c.query("select increment_food_pick_counts(array['x'])"), /permission denied/i);
      await assert.rejects(c.query("select record_user_food_history_batch('u','[]'::jsonb)"), /permission denied/i);
    });
  });
});

describe('rollup_and_prune_telemetry', opts, () => {
  const YESTERDAY_NOON = "(((now() at time zone 'Asia/Jerusalem')::date - 1 + time '12:00') at time zone 'Asia/Jerusalem')";

  it("rolls up yesterday's API logs per route, prunes old raw rows, keeps recent ones, and is idempotent", async () => {
    await q('truncate api_request_logs, client_telemetry_events, audit_activity_events, telemetry_daily_rollups');
    const ins = (rid: string, route: string, status: number, ms: number, when: string) =>
      q(
        `insert into api_request_logs (request_id, method, route_pattern, status_code, duration_ms, created_at)
         values ($1,'GET',$2,$3,$4,${when})`,
        [rid, route, status, ms]
      );
    await ins('y1', '/api/data', 200, 100, YESTERDAY_NOON);
    await ins('y2', '/api/data', 200, 300, YESTERDAY_NOON);
    await ins('y3', '/api/data', 500, 200, YESTERDAY_NOON);
    await ins('y4', '/api/food/search', 200, 50, YESTERDAY_NOON);
    await ins('old', '/api/data', 200, 10, "now() - interval '20 days'");
    await ins('today', '/api/data', 200, 10, 'now()');

    const first = (await q('select rollup_and_prune_telemetry() as r')).rows[0].r;
    assert.equal(first.deletedApi, 1, 'only the 20-day-old row is pruned');
    const left = (await q('select request_id from api_request_logs order by request_id')).rows.map((r) => r.request_id);
    assert.deepEqual(left, ['today', 'y1', 'y2', 'y3', 'y4']);

    const roll = (
      await q("select dimension, total_count::int t, error_count::int e, avg_duration_ms a from telemetry_daily_rollups where metric_key='api_route' order by dimension")
    ).rows;
    assert.deepEqual(roll, [
      { dimension: '/api/data', t: 3, e: 1, a: 200 },
      { dimension: '/api/food/search', t: 1, e: 0, a: 50 },
    ]);

    await q('select rollup_and_prune_telemetry()');
    const again = (await q("select count(*)::int n, sum(total_count)::int t from telemetry_daily_rollups where metric_key='api_route'")).rows[0];
    assert.deepEqual(again, { n: 2, t: 4 }, 're-running does not double-count');
  });
});

describe('get_trainee_logged_foods / search_trainee_logged_foods (logged-food search, cached per trainee)', opts, () => {
  const id = `t-logged-${Date.now()}`;
  const tpl = JSON.stringify({ id: 'tpl', name: 't', meals: [] });
  before(async () => {
    if (!enabled) return;
    const { loggedFoodsFixtureLogs } = await import('./fixtures/loggedFoodsFixture');
    await q('insert into trainees (id, name, workout_template, rest_template, logs) values ($1, $2, $3::jsonb, $3::jsonb, $4::jsonb)', [
      id,
      'בדיקה',
      tpl,
      JSON.stringify(loggedFoodsFixtureLogs),
    ]);
  });
  after(async () => {
    if (enabled) await q('delete from trainees where id = $1', [id]);
  });
  const call = async (tid: string, since: string | null = null, minAge = 600, delta = false) =>
    (await q('select get_trainee_logged_foods($1, $2, $3, $4) as r', [tid, since, minAge, delta])).rows[0].r;
  const builtAt = async () => (await q('select built_at::text as b from trainee_logged_foods_cache where trainee_id = $1', [id])).rows[0]?.b;

  it('returns the same grouped rows as the TypeScript twin (loggedFoodRowsFromLogs)', async () => {
    const { loggedFoodsFixtureLogs } = await import('./fixtures/loggedFoodsFixture');
    const { loggedFoodRowsFromLogs, buildLoggedFoodIndex } = await import('@/lib/loggedFoodIndex');
    const r = await call(id);
    assert.match(String(r.stamp), /^[0-9a-f]{32}$/, 'a hash of the list content');
    const norm = (rows: Array<Record<string, unknown>>) =>
      rows
        .map((x): Record<string, unknown> => ({ ...x, grams: Number(x.grams), calories: Number(x.calories), protein: Number(x.protein), carbs: Number(x.carbs), fat: Number(x.fat), uses: Number(x.uses) }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    assert.deepEqual(norm(r.rows), norm(loggedFoodRowsFromLogs(loggedFoodsFixtureLogs) as unknown as Array<Record<string, unknown>>));
    assert.deepEqual(buildLoggedFoodIndex(r.rows), buildLoggedFoodIndex(loggedFoodRowsFromLogs(loggedFoodsFixtureLogs)));
  });

  it('repeated calls read the cached copy; a change is picked up only after the minimum age', async () => {
    const first = await call(id);
    const t1 = await builtAt();
    assert.ok(t1, 'the list is cached');
    assert.deepEqual(await call(id, first.stamp), { stamp: first.stamp, unchanged: true });
    await q("update trainees set name = name || ' ' where id = $1", [id]);
    // changed, but the copy is younger than 10 minutes: no rebuild, same stamp
    assert.deepEqual(await call(id, first.stamp), { stamp: first.stamp, unchanged: true });
    assert.equal(String(await builtAt()), String(t1));
    // with no minimum age the change rebuilds the copy, but the list did not change: the stamp stays (FOT)
    assert.deepEqual(await call(id, first.stamp, 0), { stamp: first.stamp, unchanged: true });
    assert.notEqual(String(await builtAt()), String(t1), 'rebuilt');
    assert.deepEqual(await call(id, first.stamp, 0), { stamp: first.stamp, unchanged: true }, 'unchanged row: no rebuild even at age 0');
  });

  it('a changed list comes as a delta to the previous version; applied, it equals the whole list', async () => {
    const { buildLoggedFoodIndex, loggedFoodDeltaFromRows, applyLoggedFoodDelta } = await import('@/lib/loggedFoodIndex');
    const { item } = await import('./fixtures/loggedFoodsFixture');
    const before = await call(id);
    const beforeIndex = buildLoggedFoodIndex(before.rows);
    // a new food, and one more use of a food already in the list (its count and last date change)
    await q(
      `update trainees set logs = jsonb_set(logs, '{2026-12-01}', $2::jsonb, true) where id = $1`,
      [id, JSON.stringify({ meals: { dinner: { items: [item('טונה במים', 80, 110), item('לחם מלא', 30, 250)] } } })]
    );
    const d = await call(id, before.stamp, 0, true);
    assert.equal(d.base, before.stamp);
    assert.notEqual(d.stamp, before.stamp);
    assert.ok(Array.isArray(d.upsert) && Array.isArray(d.removed));
    assert.ok(d.upsert.length < before.rows.length, 'only the changed foods');
    const names = d.upsert.map((r: { name: string }) => r.name);
    assert.ok(names.includes('טונה במים') && names.includes('לחם מלא'), names.join(','));
    const full = await call(id, null, 0);
    const delta = loggedFoodDeltaFromRows(d.upsert, d.removed);
    assert.deepEqual(applyLoggedFoodDelta(beforeIndex, delta), buildLoggedFoodIndex(full.rows));
    // without p_delta, or from an older stamp: the whole list
    assert.ok(Array.isArray((await call(id, before.stamp, 0)).rows));
    assert.ok(Array.isArray((await call(id, 'not-a-stamp', 0, true)).rows));
    // a removed food is reported in 'removed'
    const mid = await call(id);
    await q(`update trainees set logs = logs - '2026-12-01' where id = $1`, [id]);
    const d2 = await call(id, mid.stamp, 0, true);
    assert.ok(d2.removed.some((r: { name: string }) => r.name === 'טונה במים'));
    assert.deepEqual(applyLoggedFoodDelta(buildLoggedFoodIndex(mid.rows), loggedFoodDeltaFromRows(d2.upsert, d2.removed)), buildLoggedFoodIndex((await call(id, null, 0)).rows));
  });

  it('search filters the cached copy in the database with the stems; ranking stays in TypeScript', async () => {
    const { loggedFoodSearchTerms, searchLoggedFoods, buildLoggedFoodIndex, loggedFoodRowsFromLogs } = await import('@/lib/loggedFoodIndex');
    const { loggedFoodsFixtureLogs } = await import('./fixtures/loggedFoodsFixture');
    const all = loggedFoodRowsFromLogs(loggedFoodsFixtureLogs);
    for (const query of ['ביצים', 'ביצה קשה', 'שקשוקה', 'שמן', 'לחם', 'רוטב עגבניות', 'zz-none']) {
      const terms = loggedFoodSearchTerms(query);
      const r = (await q('select search_trainee_logged_foods($1, $2, $3, 60) as r', [id, query, terms])).rows[0].r;
      assert.ok(r.rows.length <= all.length);
      // the database pre-filter never drops a result the full TypeScript search would return
      assert.deepEqual(
        searchLoggedFoods(buildLoggedFoodIndex(r.rows), query, 10),
        searchLoggedFoods(buildLoggedFoodIndex(all), query, 10),
        query
      );
    }
    const none = (await q('select search_trainee_logged_foods($1, $2, $3, 60) as r', [id, 'zz-none', ['zz']])).rows[0].r;
    assert.deepEqual(none.rows, []);
  });

  it('list pages the cached names (most used / recent), names, counts and dates only', async () => {
    const full = (await call(id)).rows as Array<Record<string, unknown>>;
    const page = async (sort: string, offset: number, limit: number) =>
      (await q('select list_trainee_logged_foods($1, $2, $3, $4) as r', [id, sort, offset, limit])).rows[0].r;
    const p1 = await page('most_used', 0, 2);
    assert.equal(p1.total, full.length);
    assert.equal(p1.rows.length, Math.min(2, full.length));
    assert.deepEqual(Object.keys(p1.rows[0]).sort(), ['lastDate', 'name', 'parentName', 'uses']);
    const uses = (await page('most_used', 0, 300)).rows.map((r: { uses: number }) => Number(r.uses));
    assert.deepEqual(uses, [...uses].sort((a, b) => b - a));
    const dates = (await page('recent', 0, 300)).rows.map((r: { lastDate: string }) => r.lastDate);
    assert.deepEqual(dates, [...dates].sort().reverse());
    const all = [...(await page('most_used', 0, 2)).rows, ...(await page('most_used', 2, 300)).rows].map((r: { name: string }) => r.name);
    assert.equal(new Set(all).size, full.length, 'two pages cover the list without overlap');
    assert.deepEqual((await page('most_used', full.length, 10)).rows, []);
  });

  it('unknown trainee: null; anon and authenticated cannot call the functions or read the cache', async () => {
    assert.equal(await call('no-such-trainee'), null);
    assert.equal((await q('select search_trainee_logged_foods($1, $2, $3) as r', ['no-such-trainee', 'x', ['x']])).rows[0].r, null);
    assert.equal((await q('select list_trainee_logged_foods($1) as r', ['no-such-trainee'])).rows[0].r, null);
    for (const role of ['anon', 'authenticated']) {
      const c = await pool.connect();
      try {
        await c.query(`set role ${role}`);
        await assert.rejects(c.query('select get_trainee_logged_foods($1)', [id]), /permission denied/i, role);
        await assert.rejects(c.query('select search_trainee_logged_foods($1, $2, $3)', [id, 'x', ['x']]), /permission denied/i, role);
        await assert.rejects(c.query('select list_trainee_logged_foods($1)', [id]), /permission denied/i, role);
        await assert.rejects(c.query('select * from trainee_logged_foods_cache'), /permission denied/i, role);
      } finally {
        await c.query('reset role');
        c.release();
      }
    }
  });

  it('deleting the trainee deletes the cached list', async () => {
    const tmp = `${id}-del`;
    await q('insert into trainees (id, name, workout_template, rest_template, logs) values ($1, $2, $3::jsonb, $3::jsonb, $4::jsonb)', [tmp, 'x', tpl, '{}']);
    await call(tmp);
    assert.equal((await q('select count(*)::int n from trainee_logged_foods_cache where trainee_id = $1', [tmp])).rows[0].n, 1);
    await q('delete from trainees where id = $1', [tmp]);
    assert.equal((await q('select count(*)::int n from trainee_logged_foods_cache where trainee_id = $1', [tmp])).rows[0].n, 0);
  });
});

describe('get_trainee_ai_context (slim read for AI meal analysis)', opts, () => {
  it('returns only the AI fields and the diary days in range; nothing heavy or secret', async () => {
    const id = `t-aictx-${Date.now()}`;
    const logs = {
      '2026-12-10': { date: '2026-12-10', meals: { b: { items: [{ name: 'old' }] } } },
      '2026-12-17': { date: '2026-12-17', meals: { b: { items: [{ name: 'in range' }] } } },
      '2026-12-18': { date: '2026-12-18', meals: { b: { items: [{ name: 'meal day' }] } } },
      __profile_meta: {
        coachAiNotes: 'no pork',
        aiLearnedPreferences: ['soy milk'],
        sharedCoachIds: ['coach-2'],
        savedMeals: [{ id: 's1', photoDataUrls: ['data:image/png;base64,AAAA'] }],
        pushHistory: [{ at: 'x' }],
        agentTokens: [{ id: 'tok', hash: 'secret-hash' }],
        customFoods: [{ id: 'cf' }],
      },
    };
    await q(
      `insert into trainees (id,email,password,name,workout_template,rest_template,onboarding,logs,weight_history,current_weight,target_weight,goal)
       values ($1,$2,'scrypt$secret','AI Trainee','{"meals":[1]}','{"meals":[2]}','{"dietaryPreferences":["vegan"]}',$3,'[{"date":"2026-12-01","weight":80}]',80,72,'cut')`,
      [id, `${id}@test.local`, JSON.stringify(logs)]
    );
    try {
      const row = (await q('select get_trainee_ai_context($1,$2,$3) as r', [id, '2026-12-17', '2026-12-18'])).rows[0].r;
      assert.equal(row.name, 'AI Trainee');
      assert.equal(row.goal, 'cut');
      assert.deepEqual(row.onboarding, { dietaryPreferences: ['vegan'] });
      assert.deepEqual(Object.keys(row.logs).sort(), ['2026-12-17', '2026-12-18', '__profile_meta']);
      assert.deepEqual(row.logs.__profile_meta, { coachAiNotes: 'no pork', aiLearnedPreferences: ['soy milk'], sharedCoachIds: ['coach-2'] });
      const text = JSON.stringify(row);
      for (const absent of ['scrypt$secret', 'secret-hash', 'photoDataUrls', 'pushHistory', 'customFoods', 'workout_template', 'weight_history', '"email"']) {
        assert.ok(!text.includes(absent), `must not return ${absent}`);
      }
      assert.equal((await q('select get_trainee_ai_context($1,$2,$3) as r', ['nobody', '2026-12-17', '2026-12-18'])).rows[0].r, null);
    } finally {
      await q('delete from trainees where id = $1', [id]);
    }
  });

  it('is callable by service_role only', async () => {
    const grants = (await q(
      `select grantee from information_schema.routine_privileges where routine_name = 'get_trainee_ai_context' and privilege_type = 'EXECUTE'`
    )).rows.map((r) => r.grantee);
    assert.ok(grants.includes('service_role'));
    assert.ok(!grants.includes('anon') && !grants.includes('authenticated') && !grants.includes('PUBLIC'), grants.join(','));
  });
});

describe('get_trainees_roster_rows', opts, () => {
  const ids = [`roster-a-${Date.now()}`, `roster-b-${Date.now()}`];
  const logs = {
    __profile_meta: { groupId: 'g' },
    '2026-01-01': { meals: { m: { items: [] } } },
    '2026-01-02': { meals: { m: { chat: [] }, n: { chat: [{ id: 'x' }] } } },
    '2026-01-03': { meals: { m: { coachFeedback: ' ' } } },
    '2026-01-04': { meals: { m: { coachFeedback: ' יפה' } } },
    '2026-01-05': { waterCups: 1 },
    '2026-12-20': { meals: {} },
  };
  before(async () => {
    if (!enabled) return;
    for (const id of ids)
      await q(`insert into trainees (id, name, workout_template, rest_template, logs, updated_at) values ($1, 'n', '{}', '{}', $2, '2026-12-20T10:00:00.123Z')`, [id, JSON.stringify(id === ids[0] ? logs : {})]);
  });
  after(async () => {
    if (enabled) await q('delete from trainees where id = any($1)', [ids]);
  });
  it('keeps recent days, older days with a conversation and non-date keys; every other column as stored', async () => {
    const { rows } = await q('select to_jsonb(r) as r from get_trainees_roster_rows($1, $2) r order by id', [ids, '2026-12-10']);
    assert.deepEqual(rows.map((x) => x.r.id), ids);
    assert.deepEqual(Object.keys(rows[0].r.logs).sort(), ['2026-01-02', '2026-01-04', '2026-12-20', '__profile_meta']);
    assert.deepEqual(rows[1].r.logs, {});
    const stored = (await q('select to_jsonb(t) as r from trainees t where id = $1', [ids[0]])).rows[0].r;
    assert.deepEqual({ ...rows[0].r, logs: 0 }, { ...stored, logs: 0 });
  });
  it('is not callable by the public roles', async () => {
    for (const role of ['anon', 'authenticated'])
      assert.equal((await q("select has_function_privilege($1, 'public.get_trainees_roster_rows(text[], text)', 'execute') as ok", [role])).rows[0].ok, false);
  });
});
