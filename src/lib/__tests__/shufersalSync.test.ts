import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  probeShufersalAccess,
  SHUFERSAL_PROBE_ATTEMPTS,
  SHUFERSAL_SEARCH_TERMS,
  syncShufersalCatalogPage,
} from '../scrapers/shufersalSync';
import { buildIgnoredTitleSet } from '../scrapers/titleFilter';
import { offRetryConfig, syncOpenFoodFactsIsraelPage } from '../scrapers/israeliScrapers';
import { syncCatalogStepBatch, syncScraperSourceCheckpointStep } from '../scrapers/scraperStore';

const realFetch = globalThis.fetch;
let calls: string[] = [];

type Handler = (url: string) => Response | Promise<Response>;
function mockFetch(handler: Handler) {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
}

const wafHtml = '<html><body>_Incapsula_Resource Request unsuccessful. Incapsula incident ID: 1</body></html>';
const blockedHandler: Handler = () => new Response(wafHtml, { status: 403 });

function productHtml(title: string, kcal: number, protein: number, carbs: number, fat: number) {
  const row = (v: number, label: string) =>
    `<div class="nutritionItem"><div class="number" title="${v}">${v}</div><div class="text">${label}</div></div>`;
  return `<html><head><meta property="og:image" content="https://res.cloudinary.com/shufersal/img.png"></head><body>
    <h1 class="title">${title}</h1>
    <div class="smallText">500 גרם</div>
    <div class="nutritionListTitle">ערכים תזונתיים</div>
    <div class="subInfo">ל-100 גרם</div>
    ${row(kcal, 'אנרגיה')}${row(protein, 'חלבונים')}${row(carbs, 'פחמימות')}${row(fat, 'שומנים')}
  </body></html>`;
}

const openHandler: Handler = (url) => {
  if (url.includes('/search/results')) {
    const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
    const page = new URL(url).searchParams.get('page');
    if (page !== '0') return new Response(JSON.stringify({ results: [] }), { status: 200 });
    return new Response(
      JSON.stringify({
        results: [
          { code: 'P_7290001', name: 'קוטג׳ 5%', brandName: 'תנובה', ean: '7290001', imageUrl: '' },
          { code: 'P_7290002', name: 'מוצר חסום', brandName: 'מותג', ean: '7290002' },
          ...(q === 'חלב' ? [] : []),
        ],
      }),
      { status: 200 }
    );
  }
  if (url.includes('/p/P_7290001')) return new Response(productHtml('קוטג׳ 5%', 105, 11, 3.5, 5), { status: 200 });
  if (url.includes('/p/P_7290002')) return new Response(productHtml('מוצר חסום', 50, 1, 1, 1), { status: 200 });
  return new Response('', { status: 404 });
};

describe('Shufersal probe + fast bailout', () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('probe: all attempts blocked => closed, exactly N requests', async () => {
    mockFetch(blockedHandler);
    const probe = await probeShufersalAccess();
    assert.equal(probe.open, false);
    assert.equal(calls.length, SHUFERSAL_PROBE_ATTEMPTS);
    assert.ok(probe.attempts.every((a) => a.outcome === 'blocked'));
  });

  it('probe: network timeout/failure (status 0) and empty results also count as closed', async () => {
    mockFetch(() => {
      throw new Error('ETIMEDOUT');
    });
    assert.equal((await probeShufersalAccess()).open, false);
    mockFetch(() => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    assert.equal((await probeShufersalAccess()).open, false);
  });

  it('blocked: stops after the probe (no 57-category crawl), records clean diagnostics, keeps retry cursor', async () => {
    mockFetch(blockedHandler);
    const res = await syncShufersalCatalogPage({}, { maxRequests: 6, nowMs: Date.UTC(2026, 10, 30) });
    assert.equal(calls.length, SHUFERSAL_PROBE_ATTEMPTS);
    assert.ok(calls.length < SHUFERSAL_SEARCH_TERMS.length);
    assert.equal(res.blocked, true);
    assert.equal(res.softBlocked, true);
    assert.equal(res.done, false);
    assert.equal(res.items.length, 0);
    assert.equal(res.skipReasonCounts?.waf_blocked, 1);
    assert.equal(res.skippedSamples?.[0].reason, 'waf_blocked');
    assert.match(res.softBlockedMessage || '', /חסום לשרת חו״ל/);
    assert.equal(typeof res.nextCursor.blockedAt, 'string');
  });

  it('cooldown: no HTTP inside the retry window, force bypasses it, and it retries automatically afterwards', async () => {
    const t0 = Date.UTC(2026, 10, 30, 4, 0, 0);
    mockFetch(blockedHandler);
    const first = await syncShufersalCatalogPage({}, { nowMs: t0 });
    const cursor = first.nextCursor;

    calls = [];
    const inside = await syncShufersalCatalogPage(cursor, { nowMs: t0 + 3600_000 });
    assert.equal(calls.length, 0, 'no requests inside the cooldown window');
    assert.equal(inside.softBlocked, true);
    assert.equal(inside.nextCursor.blockedAt, cursor.blockedAt, 'blockedAt must not slide forward');

    calls = [];
    await syncShufersalCatalogPage(cursor, { nowMs: t0 + 3600_000, force: true });
    assert.equal(calls.length, SHUFERSAL_PROBE_ATTEMPTS, 'force re-probes');

    // IP got unblocked: next cycle (after the cooldown) goes through automatically.
    mockFetch(openHandler);
    const later = await syncShufersalCatalogPage(cursor, { nowMs: t0 + 24 * 3600_000, terms: ['קוטג'], maxItems: 20 });
    assert.equal(later.softBlocked, undefined);
    assert.equal(later.items.length, 2);
    assert.equal(later.nextCursor.blockedAt, undefined);
  });

  it('open: extracts 4 macros / barcode / package units / image and honors ignoredTitles before fetching product pages', async () => {
    mockFetch(openHandler);
    const ignored = buildIgnoredTitleSet([
      { normalizedTitle: 'מוצר חסום', title: 'מוצר חסום', addedAt: new Date().toISOString() },
    ]);
    const res = await syncShufersalCatalogPage(
      {},
      { terms: ['קוטג'], maxRequests: 4, maxItems: 20, ignoredSet: ignored }
    );
    assert.equal(res.softBlocked, undefined);
    assert.equal(res.items.length, 1);
    assert.equal(res.ignoredSkippedCount, 1);
    assert.ok(!calls.some((u) => u.includes('P_7290002')), 'ignored product page must never be fetched');

    const item = res.items[0];
    assert.equal(item.id, 'shufersal-P_7290001');
    assert.equal(item.sourceSiteId, 'shufersal');
    assert.deepEqual(item.per100g, { calories: 105, protein: 11, carbs: 3.5, fat: 5 });
    assert.equal(item.barcode, '7290001');
    assert.ok(item.sourceImageUrl?.startsWith('https://'));
    assert.ok(item.units.some((u) => u.grams === 500));
    assert.equal(res.done, true);
    assert.deepEqual(res.nextCursor, {});
  });

  it('open: pages without nutrition block are reported to diagnostics, not saved', async () => {
    mockFetch((url) =>
      url.includes('/search/results')
        ? new Response(JSON.stringify({ results: [{ code: 'P_1234567', name: 'ללא טבלה' }] }), { status: 200 })
        : new Response('<html><h1 class="title">ללא טבלה</h1></html>', { status: 200 })
    );
    const res = await syncShufersalCatalogPage({}, { terms: ['x'], maxRequests: 1 });
    assert.equal(res.items.length, 0);
    assert.equal(res.skipReasonCounts?.no_nutrition_block, 1);
  });

  it('checkpoint step + batch: blocked Shufersal is an expected block and the other sources still run', async () => {
    mockFetch((url) => {
      if (url.includes('shufersal.co.il')) return new Response(wafHtml, { status: 403 });
      if (url.includes('openfoodfacts.org')) return new Response(JSON.stringify({ count: 0, products: [] }), { status: 200 });
      return new Response('', { status: 404 });
    });

    const single = await syncScraperSourceCheckpointStep({ sourceId: 'shufersal', runnerHost: 'test' });
    assert.equal(single.softBlocked, true);
    assert.equal(single.error, undefined);

    const batch = await syncCatalogStepBatch({
      sourceIds: ['shufersal', 'openfoodfacts'],
      force: true,
      timeBudgetMs: 20_000,
      runnerHost: 'test',
    });
    assert.deepEqual(batch.expectedBlockedSourceIds, ['shufersal']);
    assert.ok(!batch.blockedOrErroredSourceIds.includes('shufersal'));
    assert.ok(batch.steps.some((s) => s.sourceId === 'openfoodfacts'), 'other sources keep running');
    assert.equal(batch.report.totalBroken >= 0, true);
  });
});

describe('Open Food Facts failure handling', () => {
  const savedDelays = offRetryConfig.delaysMs;
  const savedInterval = offRetryConfig.minIntervalMs;
  beforeEach(() => {
    offRetryConfig.delaysMs = [1, 1, 1];
    offRetryConfig.minIntervalMs = 0;
  });
  afterEach(() => {
    offRetryConfig.delaysMs = savedDelays;
    offRetryConfig.minIntervalMs = savedInterval;
    globalThis.fetch = realFetch;
  });

  it('OFF 503 is reported as a step error (worker stops looping) and is not marked completed', async () => {
    mockFetch(() => new Response('<html>503</html>', { status: 503 }));
    const step = await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.match(step.error || '', /Open Food Facts HTTP 503/);
    assert.equal(step.done, false);
    // size 25: first try + 2 retries; fallback size 10 (last): first try + every retry
    assert.equal(calls.length, 3 + 1 + offRetryConfig.delaysMs.length);
  });
});

describe('Open Food Facts cache mode', () => {
  const savedDelays = offRetryConfig.delaysMs;
  const savedInterval = offRetryConfig.minIntervalMs;
  beforeEach(() => {
    offRetryConfig.delaysMs = [1, 1, 1];
    offRetryConfig.minIntervalMs = 0;
  });
  afterEach(() => {
    offRetryConfig.delaysMs = savedDelays;
    offRetryConfig.minIntervalMs = savedInterval;
    globalThis.fetch = realFetch;
  });

  it('search requests never ask for no-store (OFF rejects no-cache with 503) and recover from a transient 503', async () => {
    const seen: Array<RequestCache | undefined> = [];
    let n = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.cache);
      n++;
      if (n === 1) return new Response('busy', { status: 503 });
      return new Response(JSON.stringify({ count: 0, products: [] }), { status: 200 });
    }) as typeof fetch;
    const step = await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.equal(step.error, undefined);
    assert.ok(seen.length >= 2, 'retried after the 503');
    assert.ok(seen.every((c) => c === 'default'));
  });
});

describe('Open Food Facts transient 503 backoff', () => {
  const savedDelays = offRetryConfig.delaysMs;
  const savedInterval = offRetryConfig.minIntervalMs;
  beforeEach(() => {
    offRetryConfig.delaysMs = [1, 1, 1];
    offRetryConfig.minIntervalMs = 0;
  });
  afterEach(() => {
    offRetryConfig.delaysMs = savedDelays;
    offRetryConfig.minIntervalMs = savedInterval;
    globalThis.fetch = realFetch;
  });

  it('recovers when the 2nd/3rd attempt succeeds (first request 503, later 200)', async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return n < 3
        ? new Response('busy', { status: 503 })
        : new Response(JSON.stringify({ count: 0, products: [] }), { status: 200 });
    }) as typeof fetch;
    const step = await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.equal(step.error, undefined);
    assert.equal(n, 3);
  });

  it('does not retry non-transient failures (404)', async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const step = await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.match(step.error || '', /HTTP 404/);
    assert.equal(n, 1);
  });
});

describe('Open Food Facts pacing and 401 handling', () => {
  const savedDelays = offRetryConfig.delaysMs;
  const savedInterval = offRetryConfig.minIntervalMs;
  afterEach(() => {
    offRetryConfig.delaysMs = savedDelays;
    offRetryConfig.minIntervalMs = savedInterval;
    globalThis.fetch = realFetch;
  });

  it('retries a transient 401 and recovers', async () => {
    offRetryConfig.delaysMs = [1, 1, 1];
    offRetryConfig.minIntervalMs = 0;
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return n === 1
        ? new Response('unauthorized', { status: 401 })
        : new Response(JSON.stringify({ count: 0, products: [] }), { status: 200 });
    }) as typeof fetch;
    const step = await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.equal(step.error, undefined);
    assert.equal(n, 2);
  });

  it('enforces a minimum interval between consecutive search requests', async () => {
    offRetryConfig.delaysMs = [];
    offRetryConfig.minIntervalMs = 300;
    const stamps: number[] = [];
    globalThis.fetch = (async () => {
      stamps.push(Date.now());
      return new Response(JSON.stringify({ count: 0, products: [] }), { status: 200 });
    }) as typeof fetch;
    await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test', force: true });
    assert.equal(stamps.length, 2);
    assert.ok(stamps[1] - stamps[0] >= 280, `gap was ${stamps[1] - stamps[0]}ms`);
  });
});

describe('Open Food Facts adaptive page size', () => {
  const savedDelays = offRetryConfig.delaysMs;
  const savedInterval = offRetryConfig.minIntervalMs;
  beforeEach(() => {
    offRetryConfig.delaysMs = [1, 1, 1];
    offRetryConfig.minIntervalMs = 0;
  });
  afterEach(() => {
    offRetryConfig.delaysMs = savedDelays;
    offRetryConfig.minIntervalMs = savedInterval;
    globalThis.fetch = realFetch;
  });

  const sizeOf = (url: string) => Number(new URL(url).searchParams.get('page_size'));
  const pageOf = (url: string) => Number(new URL(url).searchParams.get('page'));
  const okBody = () => new Response(JSON.stringify({ count: 100, products: [] }), { status: 200 });

  it('starts at 25 (sizes 100/50 are rejected by OFF)', async () => {
    const sizes: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      sizes.push(sizeOf(String(input)));
      return okBody();
    }) as typeof fetch;
    await syncScraperSourceCheckpointStep({ sourceId: 'openfoodfacts', runnerHost: 'test' });
    assert.deepEqual(sizes, [25]);
  });

  it('falls back to a smaller page size at the same offset and persists it in the cursor', async () => {
    const seen: Array<{ size: number; page: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push({ size: sizeOf(url), page: pageOf(url) });
      return sizeOf(url) > 10 ? new Response('<html>503</html>', { status: 503 }) : okBody();
    }) as typeof fetch;
    const res = await syncOpenFoodFactsIsraelPage({ page: 3, pageSize: 25 }, { maxRequests: 1 });
    assert.equal(res.error, undefined);
    assert.ok(seen.some((s) => s.size === 25 && s.page === 3));
    const fallback = seen.find((s) => s.size === 10);
    assert.ok(fallback, 'fell back to 10');
    assert.equal(fallback!.page, Math.floor((2 * 25) / 10) + 1, 'same item offset (50) at the smaller size');
  });

  it('legacy cursor ({page} saved when pages had 100 items) keeps its item offset at the new size', async () => {
    let seen = { size: 0, page: 0 };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen = { size: sizeOf(String(input)), page: pageOf(String(input)) };
      return okBody();
    }) as typeof fetch;
    await syncOpenFoodFactsIsraelPage({ page: 2 }, { maxRequests: 1 });
    assert.equal(seen.size, 25);
    assert.equal(seen.page, 5, 'offset 100 => page 5 of 25');
  });
});
