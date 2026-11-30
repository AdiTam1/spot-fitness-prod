/**
 * Barcode-as-search: /api/food/search with a barcode query, run in-process against the local-file store.
 * External HTTP (Open Food Facts, retailers) is mocked through globalThis.fetch.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-barcode-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'barcode-test-secret';
env.COACH_EMAIL = 'admin@barcode.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'barcode-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let cookie = '';
const realFetch = globalThis.fetch;

// Barcode present in src/data/israeliFoodCatalog.ts.
const LOCAL_CODE = '7290000066318';
const OFF_CODE = '4006381333931'; // valid GTIN-13, not in the local catalog
const OFF_COMPLETE = {
  status: 1,
  product: {
    product_name: 'Test Bar',
    brands: 'TestBrand',
    nutriments: {
      'energy-kcal_100g': 420,
      proteins_100g: 12,
      carbohydrates_100g: 50,
      fat_100g: 18,
    },
    quantity: '60 g',
  },
};
const OFF_EMPTY_MACROS = { status: 1, product: { product_name: 'Empty Macros', nutriments: {} } };
let offPayload: unknown = OFF_COMPLETE;
let fetchCalls: string[] = [];
let slowRetailersMs = 0;

function mk(url: string, method = 'GET', body?: unknown, withCookie = true) {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}` };
  if (withCookie && cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function search(q: string, mode: 'db' | 'live' = 'db', extra = '') {
  const m = (await import('../../app/api/food/search/route')) as unknown as Record<string, Handler>;
  const res = await m.GET(mk(`/api/food/search?q=${encodeURIComponent(q)}&mode=${mode}${extra}`));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', {
      action: 'register', name: 'Barcode Trainee', email: 't@barcode.test', password: 'Trainee-Pass-1', inviteCode: 'barcode-invite',
    }, false)
  );
  cookie = reg.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  assert.ok(cookie);

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchCalls.push(url);
    if (url.includes('world.openfoodfacts.org/api/v2/product/')) {
      return new Response(JSON.stringify(offPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (slowRetailersMs > 0 && url.includes('victoryonline')) {
      await new Promise((r) => setTimeout(r, slowRetailersMs));
    }
    // Retailers and everything else: nothing found.
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  void realFetch;
});

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('barcode search (mode=db)', () => {
  it('returns the local catalog product as an exact match, never as a bare item', async () => {
    const { status, body } = await search(LOCAL_CODE);
    assert.equal(status, 200);
    assert.equal(body.barcodeSearch.code, LOCAL_CODE);
    assert.equal(body.barcodeSearch.exact.length >= 1, true);
    assert.ok(body.barcodeSearch.exact.every((i: any) => i.barcode === LOCAL_CODE));
    assert.equal(body.needsLiveFallback, false);
    assert.equal(body.barcodeSearch.liveDone, false);
    // `items` stays a flat list so older clients still work: exact first, then similar.
    assert.equal(body.items.length, body.barcodeSearch.exact.length + body.barcodeSearch.similar.length);
  });

  it('similar products never repeat an exact match', async () => {
    const { body } = await search(LOCAL_CODE);
    const exactIds = new Set(body.barcodeSearch.exact.map((i: any) => i.id));
    for (const s of body.barcodeSearch.similar) {
      assert.equal(exactIds.has(s.id), false);
      assert.notEqual(s.barcode, LOCAL_CODE);
    }
  });

  it('accepts spaces and hyphens in the typed barcode', async () => {
    const spaced = `${LOCAL_CODE.slice(0, 3)} ${LOCAL_CODE.slice(3, 8)}-${LOCAL_CODE.slice(8)}`;
    const { body } = await search(spaced);
    assert.equal(body.barcodeSearch.code, LOCAL_CODE);
    assert.ok(body.barcodeSearch.exact.length >= 1);
  });

  it('is deterministic: same query twice gives the same exact order', async () => {
    const a = await search(LOCAL_CODE);
    const b = await search(LOCAL_CODE);
    assert.deepEqual(
      a.body.barcodeSearch.exact.map((i: any) => i.id),
      b.body.barcodeSearch.exact.map((i: any) => i.id)
    );
  });

  it('an unknown barcode asks the client for the live phase and makes no external call yet', async () => {
    fetchCalls = [];
    const { body } = await search(OFF_CODE, 'db');
    assert.equal(body.barcodeSearch.exact.length, 0);
    assert.equal(body.needsLiveFallback, true);
    assert.equal(fetchCalls.filter((u) => u.includes('openfoodfacts')).length, 0);
  });

  it('an unknown barcode shows same-manufacturer products as the similar section', async () => {
    // Same 9-digit manufacturer prefix (729000006) as two catalog products, but not itself a product.
    const { body } = await search('7290000066999', 'db');
    assert.equal(body.barcodeSearch.exact.length, 0);
    assert.equal(body.barcodeSearch.similarKind, 'manufacturer');
    const similar = body.barcodeSearch.similar as Array<{ barcode: string }>;
    assert.ok(similar.length >= 2, 'catalog neighbours are listed');
    assert.ok(similar.every((i) => i.barcode.startsWith('729000006')));
    assert.ok(!similar.some((i) => i.barcode === '7290000066999'));
    // closest barcode first: 7290000066318 shares 10 digits with ...66999, ...68787 only 9
    assert.equal(similar[0].barcode, '7290000066318');
  });

  it('a half-typed barcode (not a product-code length) never asks for the live phase', async () => {
    const { body } = await search('4006381', 'db'); // 7 digits
    assert.equal(body.barcodeSearch.exact.length, 0);
    assert.equal(body.needsLiveFallback, false);
  });

  it('the sectioned client (sections=1) gets every product once, not repeated in a flat list', async () => {
    const flat = (await search(LOCAL_CODE)).body;
    const compact = (await search(LOCAL_CODE, 'db', '&sections=1')).body;
    assert.ok(flat.items.length > 0, 'older clients still get the flat list');
    assert.equal(compact.items.length, 0);
    assert.equal(compact.barcodeSearch.exact.length, flat.barcodeSearch.exact.length);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(flat).length, 'smaller answer');
  });

  it('a half-typed barcode gets no similar-products work and a tiny answer', async () => {
    const { body } = await search('729000006', 'db', '&sections=1'); // 9 digits
    assert.deepEqual(body.barcodeSearch.similar, []);
    assert.deepEqual(body.barcodeSearch.ai, []);
    assert.equal(body.barcodeSearch.aiStatus, 'not_needed');
    assert.ok(JSON.stringify(body).length < 1500, String(JSON.stringify(body).length));
  });

  it('never ships a base64 photo of a custom food in a barcode answer', async () => {
    const bigPhoto = 'data:image/png;base64,' + 'A'.repeat(40_000);
    const custom = (await import('../../app/api/food/custom/route')) as unknown as Record<string, Handler>;
    const saved = await custom.POST(
      mk('/api/food/custom', 'POST', {
        op: 'upsert', name: 'מוצר אישי עם תמונה', barcode: '7290000000555',
        calories: 100, protein: 5, carbs: 10, fat: 3, imageDataUrl: bigPhoto,
      })
    );
    assert.equal(saved.status, 200, await saved.clone().text());
    const { body } = await search('7290000000555', 'db', '&sections=1');
    assert.equal(body.barcodeSearch.exact.length, 1, 'the custom product is an exact match');
    assert.equal(body.barcodeSearch.exact[0].imageDataUrl, undefined);
    assert.ok(!JSON.stringify(body).includes('data:image'), 'no inline image anywhere in the answer');
  });

  it('a text query is not treated as a barcode', async () => {
    const { body } = await search('חלב 3%');
    assert.equal(body.barcodeSearch, undefined);
  });
});

describe('barcode search (mode=live)', () => {
  it('a slow retailer never holds a found Open Food Facts product hostage', async () => {
    const { setRetailerBudgetMsForTests } = await import('../barcodeLookup');
    setRetailerBudgetMsForTests(300);
    slowRetailersMs = 4000;
    offPayload = OFF_COMPLETE;
    const started = Date.now();
    const { status, body } = await search(OFF_CODE, 'live');
    const took = Date.now() - started;
    slowRetailersMs = 0;
    setRetailerBudgetMsForTests(5000);
    assert.equal(status, 200);
    assert.equal(body.barcodeSearch.exact.length, 1, 'OFF product is returned');
    assert.ok(took < 2500, `live phase took ${took} ms with a 4 s retailer`);
  });

  it('finds a product from Open Food Facts and reports it as an exact match', async () => {
    offPayload = OFF_COMPLETE;
    const { status, body } = await search(OFF_CODE, 'live');
    assert.equal(status, 200);
    assert.equal(body.barcodeSearch.liveDone, true);
    assert.equal(body.barcodeSearch.checksumValid, true);
    assert.equal(body.barcodeSearch.exact.length, 1);
    const item = body.barcodeSearch.exact[0];
    assert.equal(item.id, `openfoodfacts-${OFF_CODE}`);
    assert.equal(item.per100g.calories, 420);
    assert.equal(item.incomplete, undefined);
    assert.ok(item.units.some((u: any) => u.grams === 60), 'package unit from the OFF quantity');
  });

  it('an OFF product with missing macros is returned flagged incomplete, not hidden', async () => {
    offPayload = OFF_EMPTY_MACROS;
    const { body } = await search('4006381333948', 'live'); // another code: avoids the miss cache
    // The mock answers every OFF url with the empty-macros payload, so the id carries that code.
    const item = body.barcodeSearch.exact[0];
    assert.ok(item, 'item is still shown so the user can see the warning');
    assert.equal(item.incomplete, true);
    offPayload = OFF_COMPLETE;
  });

  it('repeated live barcode lookups are not throttled by the 6-per-minute free-text quota', async () => {
    offPayload = OFF_COMPLETE;
    for (let i = 0; i < 9; i++) {
      const { status } = await search(OFF_CODE, 'live');
      assert.equal(status, 200, `live lookup #${i + 1}`);
    }
  });

  it('a barcode nobody knows yields zero exact matches', async () => {
    offPayload = { status: 0, status_verbose: 'product not found' };
    const { body } = await search('4006381333986', 'live');
    assert.equal(body.barcodeSearch.exact.length, 0);
    assert.equal(body.barcodeSearch.similar.length, 0);
    offPayload = OFF_COMPLETE;
  });
});

describe('deprecated /api/food/barcode wrapper', () => {
  it('still answers old clients with a single best item', async () => {
    const m = (await import('../../app/api/food/barcode/route')) as unknown as Record<string, Handler>;
    const res = await m.GET(mk(`/api/food/barcode?code=${LOCAL_CODE}`));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.item.barcode, LOCAL_CODE);
  });

  it('answers 400 for a malformed code', async () => {
    const m = (await import('../../app/api/food/barcode/route')) as unknown as Record<string, Handler>;
    const res = await m.GET(mk('/api/food/barcode?code=12ab'));
    assert.equal(res.status, 400);
  });
});
