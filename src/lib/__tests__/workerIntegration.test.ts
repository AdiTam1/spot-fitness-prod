/**
 * The catalog worker code paths (Shufersal probe/bailout, checkpoint leases, bulk-dump import, monitoring rows,
 * skipped-items diagnostics) against a REAL Postgres through PostgREST. Same gating as supabaseIntegration.test.ts:
 * skipped unless SPOT_TEST_SUPABASE_URL / SPOT_TEST_SERVICE_KEY / SPOT_TEST_ANON_KEY are set; loopback only.
 * Third-party sites (Shufersal, Open Food Facts) are mocked; the database is real. See docs/WORKFLOWS.md.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

const URL_ = process.env.SPOT_TEST_SUPABASE_URL || '';
const SERVICE = process.env.SPOT_TEST_SERVICE_KEY || '';
const ANON = process.env.SPOT_TEST_ANON_KEY || '';
const enabled = Boolean(URL_ && SERVICE && ANON);
const opts = { skip: enabled ? false : 'SPOT_TEST_SUPABASE_URL / _SERVICE_KEY / _ANON_KEY not set' };

const realFetch = globalThis.fetch;
let store: typeof import('../scrapers/scraperStore');
let dump: typeof import('../../workers/offDumpEntry');
let health: typeof import('../scrapers/workerHealth');
let supa: typeof import('../supabase');
let off: typeof import('../scrapers/israeliScrapers');

const CODE = (n: number) => `72909900000${String(n).padStart(2, '0')}`;
let calls: string[] = [];

const rest = (path: string, init: RequestInit = {}) =>
  realFetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      'content-type': 'application/json',
      Prefer: 'return=representation',
    },
  });
const checkpoint = async (id: string) =>
  (await (await rest(`scraper_sync_checkpoints?source_id=eq.${id}&select=*`)).json())[0];
const foodRow = async (id: string) =>
  (await (await rest(`food_catalog_items?id=eq.${id}&select=id,name,source_site_id,barcode,source_image_url`)).json())[0];

async function eventually<T>(fn: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const WAF = '<html>_Incapsula_Resource Request unsuccessful. Incapsula incident ID: 1</html>';
const israeli = (code: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    code,
    lang: 'en',
    product_name: `IT product ${code}`,
    brands: 'ITBrand',
    countries_tags: ['en:israel'],
    nutriments: { 'energy-kcal_100g': 200, proteins_100g: 10, carbohydrates_100g: 20, fat_100g: 5 },
    images: { selected: { front: { en: { rev: '3', sizes: { '200': {} } } } } },
    last_modified_t: 1752468866,
    ...extra,
  });

type Mode = { shufersal: 'blocked'; offApi?: 'one-product'; dump?: string[] | 'http503' };
function mockNet(mode: Partial<Mode>) {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(URL_)) return realFetch(input, init); // the real test database
    calls.push(url);
    if (url.includes('shufersal.co.il')) return new Response(WAF, { status: 403 });
    if (url.includes('world.openfoodfacts.org/api/v2/search')) {
      const products =
        mode.offApi === 'one-product'
          ? [{ code: CODE(10), product_name: 'IT api product', brands: 'ITBrand', nutriments: { 'energy-kcal_100g': 100, proteins_100g: 5, carbohydrates_100g: 10, fat_100g: 2 } }]
          : [];
      return new Response(JSON.stringify({ count: products.length, products }), { status: 200 });
    }
    if (url.includes('static.openfoodfacts.org') || url.includes('openfoodfacts-products.jsonl.gz')) {
      if (mode.dump === 'http503') return new Response('busy', { status: 503 });
      return new Response(zlib.gzipSync(Buffer.from((mode.dump as string[] | undefined)?.join('\n') ?? '')), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
}

async function cleanup() {
  await rest(`food_catalog_items?id=like.openfoodfacts-72909900000*`, { method: 'DELETE' });
  for (const id of ['shufersal', 'openfoodfacts', 'openfoodfacts_dump']) {
    await rest(`scraper_sync_checkpoints?source_id=eq.${id}`, { method: 'DELETE' });
  }
}

before(async () => {
  if (!enabled) return;
  const host = new globalThis.URL(URL_).hostname;
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), `refusing non-loopback SUPABASE URL ${host}`);
  const env = process.env as Record<string, string | undefined>;
  env.SUPABASE_URL = URL_;
  env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  delete env.SUPABASE_ANON_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  env.NODE_ENV = 'test';
  supa = await import('../supabase');
  store = await import('../scrapers/scraperStore');
  off = await import('../scrapers/israeliScrapers');
  dump = await import('../../workers/offDumpEntry');
  health = await import('../scrapers/workerHealth');
  off.offRetryConfig.minIntervalMs = 0;
  off.offRetryConfig.delaysMs = [1, 1];
  await cleanup();
});

after(async () => {
  globalThis.fetch = realFetch;
  if (enabled) await cleanup();
});

describe('Shufersal blocked from a foreign IP (real checkpoints table)', opts, () => {
  it('step returns a soft block, writes a clean checkpoint and releases the lease', async () => {
    mockNet({ shufersal: 'blocked' });
    const step = await store.syncScraperSourceCheckpointStep({ sourceId: 'shufersal', runnerHost: 'it-worker' });
    assert.equal(step.softBlocked, true);
    assert.equal(step.error, undefined);
    const probeCalls = calls.filter((u) => u.includes('shufersal.co.il'));
    assert.equal(probeCalls.length, 3, 'only the probe ran, not the 57-category crawl');

    const row = await checkpoint('shufersal');
    assert.equal(row.status, 'error');
    assert.equal(row.runner_host, 'it-worker');
    assert.match(row.last_error, /חסום לשרת חו״ל/);
    assert.equal(typeof row.cursor_state.blockedAt, 'string');
    assert.equal(row.lock_owner, null, 'lease released');
    assert.notEqual(row.completed_full_cycle_at !== null, true, 'a blocked run is never a completed cycle');
  });

  it('the diagnostics inspector gets exactly one clean WAF sample', async () => {
    const sample = await eventually(async () => {
      const diag = await store.getScraperDiagnosticsState(true);
      return diag.samples.find((s) => s.sourceSiteId === 'shufersal' && s.reason === 'waf_blocked');
    });
    assert.match(sample.title, /חסום משרת חו״ל/);
  });

  it('inside the cooldown no request leaves the box; after it the next cycle re-probes automatically', async () => {
    mockNet({ shufersal: 'blocked' });
    await store.syncScraperSourceCheckpointStep({ sourceId: 'shufersal', runnerHost: 'it-worker' });
    assert.equal(calls.filter((u) => u.includes('shufersal.co.il')).length, 0);

    // pretend the block happened 7h ago
    const row = await checkpoint('shufersal');
    const old = new Date(Date.now() - 7 * 3600_000).toISOString();
    await rest(`scraper_sync_checkpoints?source_id=eq.shufersal`, {
      method: 'PATCH',
      body: JSON.stringify({ cursor_state: { ...row.cursor_state, blockedAt: old } }),
    });
    mockNet({ shufersal: 'blocked' });
    await store.syncScraperSourceCheckpointStep({ sourceId: 'shufersal', runnerHost: 'it-worker' });
    assert.equal(calls.filter((u) => u.includes('shufersal.co.il')).length, 3, 're-probed after the cooldown');
  });

  it('a batch with a blocked Shufersal still runs the other sources and reports the block as expected', async () => {
    mockNet({ shufersal: 'blocked', offApi: 'one-product' });
    const batch = await store.syncCatalogStepBatch({
      sourceIds: ['shufersal', 'openfoodfacts'],
      force: true,
      timeBudgetMs: 30_000,
      runnerHost: 'it-worker',
    });
    assert.deepEqual(batch.expectedBlockedSourceIds, ['shufersal']);
    assert.ok(!batch.blockedOrErroredSourceIds.includes('shufersal'));
    const offStep = batch.steps.find((s) => s.sourceId === 'openfoodfacts');
    assert.ok(offStep && !offStep.error, 'Open Food Facts API step ran fine');
    assert.ok(await foodRow(`openfoodfacts-${CODE(10)}`), 'row written by the other source');
  });
});

describe('Open Food Facts bulk-dump import (real DB, mocked dump download)', opts, () => {
  const lines = [
    israeli(CODE(21)),
    israeli(CODE(22), { nutriments: { energy_100g: 836, proteins_100g: 4, carbohydrates_100g: 30, fat_100g: 1 } }), // kJ only
    israeli(CODE(23), { nutriments: {} }), // no nutrition -> rejected
    JSON.stringify({ code: CODE(24), countries_tags: ['en:germany'], product_name: 'DE', nutriments: {} }),
  ];

  it('imports valid Israeli products, converts kJ, writes monitoring rows and diagnostics samples', async () => {
    mockNet({ dump: lines });
    const res = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as {
      failure?: string;
      stats?: { scannedLines: number; israeliProducts: number; mappedItems: number; savedCount: number; rejectedReasons: Record<string, number> };
    };
    assert.equal(res.failure, undefined);
    assert.equal(res.stats?.scannedLines, 4);
    assert.equal(res.stats?.israeliProducts, 3);
    assert.equal(res.stats?.mappedItems, 2);
    assert.equal(res.stats?.savedCount, 2);
    assert.deepEqual(res.stats?.rejectedReasons, { no_kcal: 1 });

    const a = await foodRow(`openfoodfacts-${CODE(21)}`);
    assert.equal(a.source_site_id, 'openfoodfacts');
    assert.equal(a.barcode, CODE(21));
    assert.match(a.source_image_url, /images\.openfoodfacts\.org\/images\/products\/.*front_en\.3\.200\.jpg$/);
    assert.ok(await foodRow(`openfoodfacts-${CODE(22)}`), 'kJ-only product imported');
    assert.equal(await foodRow(`openfoodfacts-${CODE(23)}`), undefined, 'rejected product not stored');
    assert.equal(await foodRow(`openfoodfacts-${CODE(24)}`), undefined, 'non-Israeli product not stored');

    const dumpRow = await checkpoint('openfoodfacts_dump');
    assert.equal(dumpRow.status, 'completed');
    assert.equal(dumpRow.last_inserted_count, 2);
    assert.equal(dumpRow.last_skipped_count, 1);
    assert.equal(dumpRow.total_items_in_source, 3);
    assert.equal(dumpRow.runner_host, 'it-worker');
    assert.equal(dumpRow.lock_owner, null);
    const srcRow = await checkpoint('openfoodfacts');
    assert.equal(srcRow.status, 'completed');
    assert.equal(srcRow.lock_owner, null);

    const sample = await eventually(async () => {
      const diag = await store.getScraperDiagnosticsState(true);
      return diag.samples.find((s) => s.sourceSiteId === 'openfoodfacts' && s.barcode === CODE(23));
    });
    assert.equal(sample.reason, 'no_nutrition_block');
    assert.match(sample.detailError || '', /אין נתוני אנרגיה/);
  });

  it('the dashboard health evaluation reads the real checkpoint rows as healthy', async () => {
    // only the rows this file creates: a developer database may hold unrelated checkpoint rows
    const own = ['openfoodfacts_dump', 'openfoodfacts', 'shufersal'];
    const cps = (await supa.loadScraperCheckpointsSql()).filter((c) => own.includes(c.sourceId));
    const d = health.evaluateOffDumpHealth(cps);
    assert.equal(d.state, 'ok');
    assert.equal(d.savedCount, 2);
    assert.equal(d.israeliProducts, 3);
    const h = health.evaluateWorkerHealth(cps, ['openfoodfacts', 'shufersal']);
    assert.equal(h.neverRan, true, 'the monthly dump row is not the nightly worker');
  });

  it('a second run over the same data is idempotent', async () => {
    mockNet({ dump: lines });
    const res = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as { failure?: string; stats?: { mappedItems: number } };
    assert.equal(res.failure, undefined);
    assert.equal(res.stats?.mappedItems, 2);
    const rows = await (await rest(`food_catalog_items?id=like.openfoodfacts-72909900000*&select=id`)).json();
    assert.equal(rows.filter((r: { id: string }) => [CODE(21), CODE(22)].some((c) => r.id.endsWith(c))).length, 2, 'no duplicates');
  });

  it('is skipped (no download) while another run holds the dump lease, then runs once it is free', async () => {
    assert.ok((await supa.acquireScraperCheckpointLeaseSql('openfoodfacts_dump', 'other-run', 300)).acquired);
    mockNet({ dump: lines });
    const blocked = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as { skippedLock?: boolean };
    assert.equal(blocked.skippedLock, true);
    assert.equal(calls.filter((u) => u.includes('openfoodfacts-products.jsonl.gz')).length, 0, 'nothing downloaded');
    await supa.releaseScraperCheckpointLeaseSql('openfoodfacts_dump', 'other-run');
    const ok = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as { failure?: string; skippedLock?: boolean };
    assert.equal(ok.skippedLock, undefined);
    assert.equal(ok.failure, undefined);
  });

  it('does not leak its own lease when the shared Open Food Facts source is locked by the API sync', async () => {
    assert.ok((await supa.acquireScraperCheckpointLeaseSql('openfoodfacts', 'api-sync', 300)).acquired);
    mockNet({ dump: lines });
    const res = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as { skippedLock?: boolean };
    assert.equal(res.skippedLock, true);
    const free = await supa.acquireScraperCheckpointLeaseSql('openfoodfacts_dump', 'probe', 60);
    assert.equal(free.acquired, true, 'the dump lease was released after the failed second acquisition');
    await supa.releaseScraperCheckpointLeaseSql('openfoodfacts_dump', 'probe');
    await supa.releaseScraperCheckpointLeaseSql('openfoodfacts', 'api-sync');
  });

  it('a failed download marks both rows as error and the dashboard health turns red', async () => {
    mockNet({ dump: 'http503' });
    const res = (await dump.runOffDumpImport({ runnerHost: 'it-worker' })) as { failure?: string };
    assert.match(res.failure || '', /HTTP 503/);
    for (const id of ['openfoodfacts_dump', 'openfoodfacts']) {
      const row = await checkpoint(id);
      assert.equal(row.status, 'error', id);
      assert.match(row.last_error, /OFF dump: .*HTTP 503/);
      assert.equal(row.lock_owner, null);
    }
    const d = health.evaluateOffDumpHealth(await supa.loadScraperCheckpointsSql());
    assert.equal(d.state, 'error');
  });
});

describe("worker writes never invalidate the trainees' ?since= stamp (Vercel Fast Origin Transfer)", opts, () => {
  /**
   * npm test runs the test files in parallel against the SAME database, and other files write trainees/coaches,
   * which legitimately changes the stamp. So: an action "leaves the stamp unchanged" if, in at least one of a few
   * attempts, the stamp is identical before and after it. A real invalidation would differ in EVERY attempt,
   * while unrelated concurrent writers can only disturb some of them.
   */
  const leavesStampUnchanged = async (action: () => Promise<unknown>): Promise<boolean> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const s1 = await supa.getRosterSyncStampFromSupabase();
      await action();
      const s2 = await supa.getRosterSyncStampFromSupabase();
      if (s1 && s1 === s2) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  };

  it('negative control: a real roster-relevant write DOES change the stamp (the check can fail)', async () => {
    const id = `it-stamp-control-${Date.now()}`;
    const before = await supa.getRosterSyncStampFromSupabase();
    const res = await rest('nutrition_templates', { method: 'POST', body: JSON.stringify({ id, name: 'stamp control', meals: [] }) });
    assert.ok(res.ok, 'control row inserted');
    const after_ = await supa.getRosterSyncStampFromSupabase();
    await rest(`nutrition_templates?id=eq.${id}`, { method: 'DELETE' });
    assert.notEqual(after_, before, 'adding a normal template must change the stamp');
  });

  it('skipped-item diagnostics writes leave the stamp unchanged', async () => {
    let i = 0;
    assert.ok(
      await leavesStampUnchanged(() =>
        store.recordScraperSkippedDiagnostics({
          sourceSiteId: 'shufersal',
          samples: [
            {
              sampleKey: `stamp:test:${Date.now()}:${i++}`, sourceSiteId: 'shufersal', sourceSiteName: 'x', reason: 'waf_blocked',
              reasonLabelHe: 'x', title: 'stamp test', normalizedTitle: `stamp test ${i}`,
              firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), seenCount: 1,
            },
          ],
          reasonCounts: { waf_blocked: 1 },
        })
      )
    );
  });

  it('scraper meta/catalog rows (syncCatalogStepBatch) and checkpoints leave the stamp unchanged', async () => {
    assert.ok(
      await leavesStampUnchanged(async () => {
        mockNet({ shufersal: 'blocked', offApi: 'one-product' });
        await store.syncCatalogStepBatch({ sourceIds: ['shufersal', 'openfoodfacts'], force: true, timeBudgetMs: 30_000, runnerHost: 'it-worker' });
      })
    );
  });

  it('a bulk-dump import (food rows, checkpoints, monitoring rows, diagnostics) leaves the stamp unchanged', async () => {
    assert.ok(
      await leavesStampUnchanged(async () => {
        mockNet({ dump: [israeli(CODE(31)), israeli(CODE(32), { nutriments: {} })] });
        await dump.runOffDumpImport({ runnerHost: 'it-worker' });
      })
    );
  });
});
