/**
 * /api/food/ai-lookup + its integration with the barcode search, in-process on the local-file store.
 * The web-grounded model is replaced through setBarcodeAiModelForTests (no network).
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-ailookup-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'ai-lookup-secret';
env.COACH_EMAIL = 'admin@ailookup.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'ai-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';
let adminCookie = '';
let modelCalls = 0;
let modelAnswer: () => Promise<any> = async () => ({ text: '{"no_data":true,"candidates":[]}', sources: [] });

const GROUND = [{ uri: 'https://vertexaisearch.cloud.google.com/x', title: 'shufersal.co.il' }];
const cand = (over: Record<string, unknown> = {}) => ({
  name: 'תערובת לעוגה ללא גלוטן',
  brand: 'אשבל',
  category: 'אפייה',
  confidence: 'sourced',
  basis: 'per100g',
  per100: { calories: 382, protein: 1.4, carbs: 85.2, fat: 3.7 },
  units: [{ label: 'כף', grams: 15 }, { label: 'כפית', grams: 5 }],
  barcode_on_page: true,
  source_urls: ['https://www.shufersal.co.il/online/he/p/P_1'],
  note: '',
  ...over,
});

function mk(url: string, method = 'GET', cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.18.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];

async function lookup(qs: string, cookie = traineeCookie) {
  const m = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
  const res = await m.GET(mk(`/api/food/ai-lookup?${qs}`, 'GET', cookie));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function confirm(id: string, cookie: string) {
  const m = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
  const res = await m.POST(mk('/api/food/ai-lookup', 'POST', cookie, { id }));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function search(q: string) {
  const m = (await import('../../app/api/food/search/route')) as unknown as Record<string, Handler>;
  const res = await m.GET(mk(`/api/food/search?q=${encodeURIComponent(q)}&mode=db`, 'GET', traineeCookie));
  return (await res.json()) as Record<string, any>;
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'AI Trainee', email: 't@ailookup.test', password: 'Trainee-Pass-1', inviteCode: 'ai-invite',
    })
  );
  traineeCookie = cookieOf(reg);
  const adm = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, { action: 'login', email: 'admin@ailookup.test', password: 'Admin-Pass-1' })
  );
  adminCookie = cookieOf(adm);
  assert.ok(traineeCookie && adminCookie);
  const ai = await import('../barcodeAi');
  ai.setBarcodeAiModelForTests(async () => {
    modelCalls += 1;
    return modelAnswer();
  });
});
after(async () => {
  (await import('../barcodeAi')).setBarcodeAiModelForTests(null);
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  delete env.BARCODE_AI_DISABLED;
});

const CODE = '7296073294825';

describe('ai-lookup by barcode', () => {
  it('rejects malformed codes and barcode-looking text', async () => {
    assert.equal((await lookup('code=12ab')).status, 400);
    assert.equal((await lookup('code=1234567')).status, 400, 'not a product-code length');
    assert.equal((await lookup('q=7296073294825')).status, 400, 'digits belong to the code path');
    assert.equal((await lookup('q=ab')).status, 400);
    assert.equal((await lookup('')).status, 400);
  });

  it('resolves once, returns badge-ready items with household units, then answers from the cache', async () => {
    modelCalls = 0;
    modelAnswer = async () => ({
      text: JSON.stringify({
        candidates: [
          cand(),
          cand({ name: 'תערובת לעוגה שוקולד', confidence: 'estimate', per100: { calories: 390, protein: 2, carbs: 80, fat: 5 }, source_urls: [] }),
        ],
      }),
      sources: GROUND,
      model: 'test-model',
    });
    const first = await lookup(`code=${CODE}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'found');
    assert.equal(modelCalls, 1);
    const items = first.body.items as any[];
    assert.equal(items.length, 2);
    assert.equal(items[0].aiOrigin, 'sourced');
    assert.equal(items[1].aiOrigin, 'estimate');
    assert.deepEqual(items.map((i) => i.id), ['ai-7296073294825-1', 'ai-7296073294825-2']);
    assert.ok(items[0].units.some((u: any) => u.label === 'כף (15 גרם)'));
    assert.ok(items[0].units.some((u: any) => u.label === 'כפית (5 גרם)'));
    assert.ok(items[0].units.some((u: any) => u.grams === 100));

    const second = await lookup(`code=${CODE}`);
    assert.equal(second.body.status, 'cached');
    assert.equal(second.body.items.length, 2);
    assert.equal(modelCalls, 1, 'no second model call');
  });

  it('the barcode search lists the AI products in their own section (not as exact matches)', async () => {
    const body = await search(CODE);
    assert.equal(body.barcodeSearch.exact.length, 0);
    assert.equal(body.barcodeSearch.ai.length, 2);
    assert.equal(body.barcodeSearch.aiStatus, 'cached');
    assert.ok(!body.items.some((i: any) => i.id?.startsWith('ai-')), 'old clients never see unconfirmed AI items');
  });

  it('remembers "no data" and errors, and the search reports it', async () => {
    modelCalls = 0;
    modelAnswer = async () => ({ text: '{"no_data":true,"candidates":[]}', sources: [] });
    assert.equal((await lookup('code=7290000000100')).body.status, 'no_data');
    assert.equal((await lookup('code=7290000000100')).body.status, 'no_data');
    assert.equal(modelCalls, 1);
    assert.equal((await search('7290000000100')).barcodeSearch.aiStatus, 'no_data');

    modelAnswer = async () => ({ error: 'boom' }) as any;
    assert.equal((await lookup('code=7290000000117')).body.status, 'error');
    assert.equal((await lookup('code=7290000000117')).body.status, 'error');
    assert.equal(modelCalls, 2, 'the failed lookup is not retried for 10 minutes');
  });

  it('does nothing when the barcode already has a complete catalog product', async () => {
    modelCalls = 0;
    const r = await lookup('code=7290000066318');
    assert.equal(r.body.status, 'not_needed');
    assert.equal(modelCalls, 0);
    assert.equal((await search('7290000066318')).barcodeSearch.aiStatus, 'not_needed');
  });

  it('an unknown barcode is "needed" for the client; the kill switch disables it', async () => {
    assert.equal((await search('7290000000124')).barcodeSearch.aiStatus, 'needed');
    env.BARCODE_AI_DISABLED = '1';
    assert.equal((await search('7290000000131')).barcodeSearch.aiStatus, 'disabled');
    modelCalls = 0;
    assert.equal((await lookup('code=7290000000131')).body.status, 'disabled');
    assert.equal(modelCalls, 0);
  });
});

describe('ai-lookup by text', () => {
  it('resolves a text query once and caches it for everyone', async () => {
    modelCalls = 0;
    modelAnswer = async () => ({
      text: JSON.stringify({ candidates: [cand({ name: 'שטוחלה מאיר מלח', barcode_on_page: false })] }),
      sources: GROUND,
    });
    const a = await lookup(`q=${encodeURIComponent('שטוחלה מאיר')}`);
    assert.equal(a.body.status, 'found');
    assert.equal(a.body.items[0].aiOrigin, 'sourced', 'text mode does not need the barcode on the page');
    assert.match(a.body.items[0].id, /^ai-q[0-9a-f]{8}-1$/);
    assert.equal(a.body.items[0].barcode, undefined);
    // same words, different spelling/punctuation, another user's cookie
    const b = await lookup(`q=${encodeURIComponent('  שטוחלה   מאיר! ')}`, adminCookie);
    assert.equal(b.body.status, 'cached');
    assert.equal(modelCalls, 1);
  });
});

describe('confirmation and trust', () => {
  it('a trainee confirmation counts, a coach/admin makes the product trusted and an exact match', async () => {
    const id = 'ai-7296073294825-1';
    const t = await confirm(id, traineeCookie);
    assert.equal(t.status, 200);
    assert.deepEqual([t.body.trusted, t.body.confirmations], [false, 1]);
    assert.equal((await search(CODE)).barcodeSearch.exact.length, 0);

    const a = await confirm(id, adminCookie);
    assert.deepEqual([a.body.trusted, a.body.newlyTrusted], [true, true]);

    const body = await search(CODE);
    assert.equal(body.barcodeSearch.exact.length, 1, 'trusted AI product is now a normal exact match');
    assert.equal(body.barcodeSearch.exact[0].id, id);
    assert.equal(body.barcodeSearch.exact[0].aiOrigin, 'sourced');
    assert.deepEqual(body.barcodeSearch.ai.map((i: any) => i.id), ['ai-7296073294825-2'], 'only the unconfirmed one stays in the AI section');
    assert.equal(body.barcodeSearch.aiStatus, 'not_needed');
  });

  it('rejects bad ids, unknown ids and anonymous callers', async () => {
    assert.equal((await confirm('nope', traineeCookie)).status, 400);
    assert.equal((await confirm('ai-7296073294825-99', traineeCookie)).status, 404);
    const m = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
    const anon = await m.POST(mk('/api/food/ai-lookup', 'POST', undefined, { id: 'ai-7296073294825-1' }));
    assert.ok(anon.status === 401 || anon.status === 403);
  });
});

describe('quota', () => {
  it('the per-minute quota stops AI calls after 8 products and says so', async () => {
    modelAnswer = async () => ({ text: '{"no_data":true,"candidates":[]}', sources: [] });
    const statuses: string[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await lookup(`code=72900002${String(i).padStart(5, '0')}`)).body.status);
    }
    assert.equal(statuses.filter((s) => s === 'no_data').length <= 8, true);
    assert.equal(statuses.includes('quota'), true, JSON.stringify(statuses));
  });
});
