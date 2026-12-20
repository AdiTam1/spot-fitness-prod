/**
 * Opening an AI-found product must keep its nutrition values: /api/food/enrich used to rebuild it from its
 * name with zero values (AI rows are not catalog rows) and the drawer replaced the item with that copy.
 * The route runs in-process on the local-file store; outbound fetches are stubbed (no network).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { FoodCatalogItem } from '@/types/nutrition';
import { isAiResolvedFood, mergeEnrichedFood, shouldEnrichCatalogFood } from '../foodEnrichClient';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-enrich-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'enrich-secret';
env.COACH_EMAIL = 'admin@enrich.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'enrich-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let cookie = '';
const outbound: string[] = [];
const realFetch = globalThis.fetch;

function mk(url: string, body?: unknown, withCookie = true) {
  const headers: Record<string, string> = { 'x-real-ip': `198.19.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (withCookie && cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const aiItem = (over: Partial<FoodCatalogItem> = {}): FoodCatalogItem => ({
  id: 'ai-q1a2b3c4d-0',
  name: 'חטיף חלבון בטעם שוקולד',
  category: 'חטיפים',
  per100g: { calories: 380, protein: 30, carbs: 35, fat: 12 },
  units: [{ label: '100 גרם', grams: 100 }],
  source: 'scraper',
  sourceSiteId: 'ai_web',
  sourceUrl: 'https://www.shufersal.co.il/online/he/p/P_7290000000001',
  aiOrigin: 'sourced',
  ...over,
});

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', {
      action: 'register', name: 'Enrich Trainee', email: 't@enrich.test', password: 'Trainee-Pass-1', inviteCode: 'enrich-invite',
    }, false)
  );
  cookie = reg.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  assert.ok(cookie);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('http://localhost')) {
      outbound.push(url);
      throw new Error('network disabled in tests');
    }
    return realFetch(input, init);
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('enrich decision (client)', () => {
  it('never enriches an AI product, even with an allowed source page and no barcode', () => {
    assert.equal(isAiResolvedFood(aiItem()), true);
    assert.equal(isAiResolvedFood(aiItem({ id: 'x-1', aiOrigin: undefined })), true, 'ai_web site id alone marks it');
    assert.equal(isAiResolvedFood(aiItem({ id: 'ai-7296073294825-1', aiOrigin: undefined, sourceSiteId: undefined })), true);
    assert.equal(shouldEnrichCatalogFood(aiItem()), false);
  });

  it('still enriches a catalog product that lacks a barcode or package units', () => {
    const catalog = aiItem({ id: 'shufersal-P_7290000000001', sourceSiteId: 'shufersal', aiOrigin: undefined });
    assert.equal(shouldEnrichCatalogFood(catalog), true);
    assert.equal(shouldEnrichCatalogFood({ ...catalog, sourceUrl: undefined }), false);
    assert.equal(
      shouldEnrichCatalogFood({ ...catalog, barcode: '7290000000001', units: [{ label: 'חבילה (50 גרם)', grams: 50 }] }),
      false,
      'barcode and a package unit already known'
    );
  });
});

describe('merging an enrichment answer (client)', () => {
  it('keeps the shown nutrition values when the answer carries zeros', () => {
    const current = aiItem();
    const zeroed: FoodCatalogItem = {
      ...current,
      per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      units: [{ label: 'חבילה (50 גרם)', grams: 50 }, { label: '100 גרם', grams: 100 }],
      barcode: '7290000000001',
    };
    const merged = mergeEnrichedFood(current, zeroed);
    assert.deepEqual(merged.per100g, current.per100g);
    assert.equal(merged.barcode, '7290000000001', 'the useful parts of the answer are applied');
    assert.equal(merged.units.length, 2);
    assert.equal(merged.aiOrigin, 'sourced', 'client-only fields survive');
  });

  it('takes the answer values when they are real', () => {
    const fresh = { calories: 400, protein: 31, carbs: 36, fat: 13 };
    const merged = mergeEnrichedFood(aiItem(), { ...aiItem(), per100g: fresh });
    assert.deepEqual(merged.per100g, fresh);
  });
});

describe('POST /api/food/enrich', () => {
  it('does not rebuild an AI product with zero values and does not scrape its source', async () => {
    const m = (await import('../../app/api/food/enrich/route')) as unknown as Record<string, Handler>;
    const item = aiItem();
    const res = await m.POST(
      mk('/api/food/enrich', { itemId: item.id, name: item.name, sourceUrl: item.sourceUrl, sourceSiteId: item.sourceSiteId })
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { item: FoodCatalogItem | null; improved: boolean };
    assert.equal(body.item, null, 'no zero-valued stand-in for the client to adopt');
    assert.equal(body.improved, false);
    assert.deepEqual(outbound, [], 'no outbound scrape for an AI product');
  });
});
