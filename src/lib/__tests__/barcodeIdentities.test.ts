/**
 * barcode_identities: normalization, batching, collector hook, and the read paths
 * (barcode search "identity" + AI lookup prompt), in-process on the local-file store / memory backend.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-identities-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'identities-secret';
env.COACH_EMAIL = 'admin@ident.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'ident-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';

/** Builds a checksum-valid EAN-13 from 12 digits. */
function ean13(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return first12 + String((10 - (sum % 10)) % 10);
}
const CODE = ean13('729607329482');
const OTHER = ean13('729607329999');

function mk(url: string, method = 'GET', cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.19.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'Ident Trainee', email: 't@ident.test', password: 'Trainee-Pass-1', inviteCode: 'ident-invite',
    })
  );
  traineeCookie = cookieOf(reg);
  assert.ok(traineeCookie);
});
after(async () => {
  (await import('../barcodeAi')).setBarcodeAiModelForTests(null);
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('normalizeIdentityInput', () => {
  it('accepts a valid GTIN with a real name and canonicalizes the key', async () => {
    const { normalizeIdentityInput } = await import('../barcodeIdentities');
    const r = normalizeIdentityInput({ barcode: CODE, name: '  עוגיות   שוקולד ', source: 'victory' });
    assert.ok(r);
    assert.equal(r!.barcode, CODE);
    assert.equal(r!.name, 'עוגיות שוקולד');
  });

  it('decodes HTML entities left by the sources', async () => {
    const { normalizeIdentityInput } = await import('../barcodeIdentities');
    const r = normalizeIdentityInput({ barcode: CODE, name: 'כיסונים במילוי תפו&quot;א', brand: 'A &amp; B', source: 'x' });
    assert.equal(r!.name, 'כיסונים במילוי תפו"א');
    assert.equal(r!.brand, 'A & B');
    // Open Food Facts stores some names double-encoded
    const d = normalizeIdentityInput({ barcode: CODE, name: 'ממרח בטעם שוקולד בד&amp;quot;ץ', source: 'x' });
    assert.equal(d!.name, 'ממרח בטעם שוקולד בד"ץ');
  });

  it('rejects bad checksum, short codes, placeholder and numeric names', async () => {
    const { normalizeIdentityInput } = await import('../barcodeIdentities');
    const bad = CODE.slice(0, 12) + String((Number(CODE[12]) + 1) % 10);
    assert.equal(normalizeIdentityInput({ barcode: bad, name: 'עוגיות', source: 'x' }), null);
    assert.equal(normalizeIdentityInput({ barcode: '12345', name: 'עוגיות', source: 'x' }), null);
    assert.equal(normalizeIdentityInput({ barcode: CODE, name: `ברקוד ${CODE}`, source: 'x' }), null);
    assert.equal(normalizeIdentityInput({ barcode: CODE, name: '12345', source: 'x' }), null);
    assert.equal(normalizeIdentityInput({ barcode: CODE, name: 'ab', source: 'x' }), null);
  });
});

describe('queue + flush (memory backend)', () => {
  it('batches, dedupes by barcode and can be disabled for dry runs', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    m.queueBarcodeIdentity({ barcode: CODE, name: 'חלב', source: 'a' });
    m.queueBarcodeIdentity({ barcode: CODE, name: 'חלב תנובה 3%', brand: 'תנובה', source: 'b' });
    assert.equal(m.pendingBarcodeIdentityCount(), 1);
    assert.equal(await m.flushBarcodeIdentities(), 1);
    const got = await m.getBarcodeIdentity(CODE);
    assert.equal(got?.name, 'חלב תנובה 3%');
    assert.equal(got?.brand, 'תנובה');

    m.resetBarcodeIdentitiesForTests();
    m.setBarcodeIdentityWritesEnabled(false);
    m.queueBarcodeIdentity({ barcode: CODE, name: 'חלב תנובה', source: 'a' });
    assert.equal(m.pendingBarcodeIdentityCount(), 0);
    assert.equal(await m.getBarcodeIdentity(CODE), null);
    m.setBarcodeIdentityWritesEnabled(true);
  });

  it('finds the 8-, 12- and 13-digit spellings of the same GTIN', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    m.queueBarcodeIdentity({ barcode: CODE, name: 'שוקולד מריר', source: 'a' });
    await m.flushBarcodeIdentities();
    assert.equal((await m.getBarcodeIdentity(`0${CODE}`))?.name, 'שוקולד מריר');
  });
});

describe('SkippedSampleCollector hook', () => {
  const base = { sourceSiteId: 'victory', sourceSiteName: 'Victory', title: 'במבה אסם 80 גרם', barcode: CODE };

  it('keeps identity only for nutrition-related skip reasons', async () => {
    const m = await import('../barcodeIdentities');
    const { SkippedSampleCollector } = await import('../scrapers/skippedSampleBuilder');
    m.resetBarcodeIdentitiesForTests();
    const c = new SkippedSampleCollector(new Set(), { maxPerReason: 1, maxTotal: 1 });
    c.record({ ...base, reason: 'http_error' });
    assert.equal(m.pendingBarcodeIdentityCount(), 0, 'http_error says nothing about the product');
    c.record({ ...base, reason: 'missing_macro_labels' });
    assert.equal(m.pendingBarcodeIdentityCount(), 1);
    // sample caps must not stop identities
    c.record({ ...base, barcode: OTHER, title: 'ביסלי גריל', reason: 'not_per_100g' });
    assert.equal(m.pendingBarcodeIdentityCount(), 2);
    m.clearBarcodeIdentityQueue();
  });

  it('does not keep ignored titles or invalid barcodes', async () => {
    const m = await import('../barcodeIdentities');
    const { SkippedSampleCollector } = await import('../scrapers/skippedSampleBuilder');
    const { buildIgnoredTitleSet } = await import('../scrapers/titleFilter');
    m.resetBarcodeIdentitiesForTests();
    const ignored = buildIgnoredTitleSet([{ title: 'במבה אסם 80 גרם' } as never]);
    const c = new SkippedSampleCollector(ignored);
    c.record({ ...base, reason: 'missing_macro_labels' });
    c.record({ ...base, title: 'מוצר אחר', barcode: '1234567890123', reason: 'missing_macro_labels' });
    assert.equal(m.pendingBarcodeIdentityCount(), 0);
  });
});

describe('read paths', () => {
  it('barcode search returns the identity and uses its name for similar products', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    m.queueBarcodeIdentity({ barcode: CODE, name: 'בורקס גבינה', brand: 'מאפיה', sizeText: '400 גרם', source: 'victory' });
    await m.flushBarcodeIdentities();
    const route = (await import('../../app/api/food/search/route')) as unknown as Record<string, Handler>;
    const res = await route.GET(mk(`/api/food/search?q=${CODE}&mode=db&sections=1`, 'GET', traineeCookie));
    const body = (await res.json()) as Record<string, any>;
    assert.equal(res.status, 200);
    assert.equal(body.barcodeSearch.identity?.name, 'בורקס גבינה');
    assert.equal(body.barcodeSearch.identity?.sizeText, '400 גרם');
    assert.equal(body.barcodeSearch.similarKind, 'name');
    assert.ok(!JSON.stringify(body).includes(`identity-${CODE}`), 'the zero-macro seed never reaches the client');
  });

  it('an unknown barcode has no identity field', async () => {
    const route = (await import('../../app/api/food/search/route')) as unknown as Record<string, Handler>;
    const res = await route.GET(mk(`/api/food/search?q=${OTHER}&mode=db&sections=1`, 'GET', traineeCookie));
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.barcodeSearch.identity, undefined);
  });

  it('AI lookup gets name + barcode, and "sourced" still needs the barcode on the page', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    m.queueBarcodeIdentity({ barcode: CODE, name: 'בורקס גבינה', brand: 'מאפיה', source: 'victory' });
    await m.flushBarcodeIdentities();
    const ai = await import('../barcodeAi');
    let prompt = '';
    ai.setBarcodeAiModelForTests(async (p: string) => {
      prompt = p;
      return {
        text: JSON.stringify({
          candidates: [{
            name: 'בורקס גבינה', brand: 'מאפיה', category: 'מאפים', confidence: 'sourced', basis: 'per100g',
            per100: { calories: 300, protein: 8, carbs: 30, fat: 16 },
            units: [{ label: 'יחידה', grams: 80 }], barcode_on_page: false,
            source_urls: ['https://www.shufersal.co.il/online/he/p/P_9'], note: '',
          }],
        }),
        sources: [{ uri: 'https://vertexaisearch.cloud.google.com/x', title: 'shufersal.co.il' }],
        model: 'test-model',
      } as never;
    });
    const route = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
    const res = await route.GET(mk(`/api/food/ai-lookup?code=${CODE}`, 'GET', traineeCookie));
    const body = (await res.json()) as Record<string, any>;
    assert.ok(prompt.includes(CODE) && prompt.includes('בורקס גבינה'), 'prompt carries barcode and known name');
    assert.ok(/trust the barcode/i.test(prompt));
    assert.equal(body.status, 'found');
    assert.equal(body.items[0].aiOrigin, 'estimate', 'name-only page match is downgraded to an estimate');
  });
});

describe('AI lookup whose candidates are all dropped', () => {
  const answer = (over: Record<string, unknown>) => async () =>
    ({
      text: JSON.stringify({
        candidates: [{
          name: 'זוג פנקייק חלבון בתוספת סירופ', brand: 'פרוטאין מקס', size: '60 גרם', category: 'חטיפים',
          confidence: 'sourced', basis: 'per100g',
          per100: { calories: 0, protein: 0, carbs: 0, fat: 0 }, // nothing usable at all (implausible numbers are flagged instead)
          units: [{ label: 'חבילה שלמה', grams: 60 }], barcode_on_page: true,
          source_urls: ['https://foodpedia.co.il/p/1'], note: '', ...over,
        }],
      }),
      sources: [],
      model: 'test-model',
    }) as never;

  it('keeps the identified name as an identity hint and returns it to the client', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    const ai = await import('../barcodeAi');
    ai.setBarcodeAiModelForTests(answer({}));
    const route = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
    const code = ean13('729002039875');
    const res = await route.GET(mk(`/api/food/ai-lookup?code=${code}`, 'GET', traineeCookie));
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.status, 'no_data');
    assert.equal(body.items.length, 0, 'no nutrition values are returned');
    assert.equal(body.identity.name, 'זוג פנקייק חלבון בתוספת סירופ');
    assert.deepEqual(body.identity.sources, ['ai_lookup']);
    await m.flushBarcodeIdentities();
    assert.equal((await m.getBarcodeIdentity(code))?.brand, 'פרוטאין מקס');
    // the cached no_data answer still carries the identity
    const again = (await (await route.GET(mk(`/api/food/ai-lookup?code=${code}`, 'GET', traineeCookie))).json()) as Record<string, any>;
    assert.equal(again.status, 'no_data');
    assert.equal(again.identity?.name, 'זוג פנקייק חלבון בתוספת סירופ');
  });

  it('does not keep an identity when the barcode was not confirmed on a cited page', async () => {
    const m = await import('../barcodeIdentities');
    m.resetBarcodeIdentitiesForTests();
    const ai = await import('../barcodeAi');
    ai.setBarcodeAiModelForTests(answer({ barcode_on_page: false }));
    const route = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
    const code = ean13('729002039876');
    const body = (await (await route.GET(mk(`/api/food/ai-lookup?code=${code}`, 'GET', traineeCookie))).json()) as Record<string, any>;
    assert.equal(body.status, 'no_data');
    assert.equal(body.identity, undefined);
    assert.equal(m.pendingBarcodeIdentityCount(), 0);
  });
});

describe('OFF live lookup name decoding', () => {
  it('decodes HTML entities in the product name and brand', async () => {
    const { fetchOffProductByBarcode } = await import('../barcodeLookup');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: 1,
          product: {
            product_name_he: 'כיסונים במילוי תפו&quot;א',
            brands: 'A &amp; B',
            nutriments: { 'energy-kcal_100g': 200, proteins_100g: 5, carbohydrates_100g: 30, fat_100g: 7 },
          },
        }),
        { status: 200 }
      )) as typeof fetch;
    try {
      const r = await fetchOffProductByBarcode(CODE);
      assert.equal(r.item?.name, 'כיסונים במילוי תפו"א');
      assert.ok(!/&(quot|amp);/.test(`${r.item?.name} ${r.item?.brand ?? ''}`));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
