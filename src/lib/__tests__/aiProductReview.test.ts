/**
 * Implausible AI values are kept as FLAGGED: shown with an "invalid values" badge, not addable, and an admin
 * approves / edits / blocks them. In-process on the local-file store; the model is stubbed.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-aireview-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'review-secret';
env.COACH_EMAIL = 'admin@review.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'review-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';
let adminCookie = '';
let modelCalls = 0;

function ean13(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return first12 + String((10 - (sum % 10)) % 10);
}
const CODE = ean13('729002039875');

function mk(url: string, method = 'GET', cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.20.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const json = async (res: Response) => (await res.json()) as Record<string, any>;

async function route(mod: string) {
  return (await import(`../../app/api/${mod}/route`)) as unknown as Record<string, Handler>;
}

before(async () => {
  const sess = await route('auth/session');
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'Review Trainee', email: 't@review.test', password: 'Trainee-Pass-1', inviteCode: 'review-invite',
    })
  );
  traineeCookie = cookieOf(reg);
  adminCookie = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', undefined, { action: 'login', email: 'admin@review.test', password: 'Admin-Pass-1' })));
  assert.ok(traineeCookie && adminCookie);
  const ai = await import('../barcodeAi');
  ai.setBarcodeAiModelForTests(async () => {
    modelCalls += 1;
    return {
      text: JSON.stringify({
        candidates: [{
          name: 'זוג פנקייק חלבון בתוספת סירופ', brand: 'פרוטאין מקס', size: '60 גרם', category: 'חטיפים',
          confidence: 'sourced', basis: 'per100g',
          per100: { calories: 496, protein: 48, carbs: 130, fat: 4.7 }, // two tables added up
          units: [{ label: 'חבילה שלמה', grams: 60 }], barcode_on_page: true,
          source_urls: ['https://foodpedia.co.il/p/1'], note: '',
        }],
      }),
      sources: [{ uri: 'https://vertexaisearch.cloud.google.com/x', title: 'foodpedia.co.il' }],
      model: 'test-model',
    } as never;
  });
});
after(async () => {
  (await import('../barcodeAi')).setBarcodeAiModelForTests(null);
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('flagged AI products', () => {
  let flaggedId = '';

  it('are returned to the user with the invalid-values flag', async () => {
    const lookup = await route('food/ai-lookup');
    const res = await json(await lookup.GET(mk(`/api/food/ai-lookup?code=${CODE}`, 'GET', traineeCookie)));
    assert.equal(res.status, 'found');
    assert.equal(res.items.length, 1);
    const item = res.items[0];
    assert.equal(item.aiReview, 'flagged');
    assert.equal(item.aiOrigin, 'estimate', 'never shown as sourced');
    assert.match(item.aiReviewReason, /חורג|סכום|אנרגטית/);
    flaggedId = item.id;

    const search = await route('food/search');
    const s = await json(await search.GET(mk(`/api/food/search?q=${CODE}&mode=db&sections=1`, 'GET', traineeCookie)));
    assert.equal(s.barcodeSearch.ai.length, 1);
    assert.equal(s.barcodeSearch.ai[0].aiReview, 'flagged');
  });

  it('cannot become trusted through user confirmations (not even a coach/admin add)', async () => {
    const lookup = await route('food/ai-lookup');
    for (const cookie of [traineeCookie, adminCookie]) {
      const r = await json(await lookup.POST(mk('/api/food/ai-lookup', 'POST', cookie, { id: flaggedId })));
      assert.equal(r.ok, true);
      assert.equal(r.trusted, false);
    }
  });

  it('are listed for the admin only', async () => {
    const review = await route('admin/ai-review');
    assert.equal((await review.GET(mk('/api/admin/ai-review', 'GET', traineeCookie))).status, 403);
    assert.ok([401, 403].includes((await review.GET(mk('/api/admin/ai-review', 'GET'))).status));
    const res = await review.GET(mk('/api/admin/ai-review', 'GET', adminCookie));
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].id, flaggedId);
    assert.equal(body.items[0].per100g.carbs, 130);
    assert.equal(body.items[0].acceptable, false);
  });

  it('a trainee cannot decide; approving impossible values is refused; invalid edits are refused', async () => {
    const review = await route('admin/ai-review');
    assert.equal((await review.POST(mk('/api/admin/ai-review', 'POST', traineeCookie, { id: flaggedId, action: 'block' }))).status, 403);
    const approve = await review.POST(mk('/api/admin/ai-review', 'POST', adminCookie, { id: flaggedId, action: 'approve' }));
    assert.equal(approve.status, 400);
    assert.equal((await json(approve)).code, 'invalid_values');
    const badEdit = await review.POST(
      mk('/api/admin/ai-review', 'POST', adminCookie, {
        id: flaggedId, action: 'edit', edit: { name: 'x מוצר', brand: '', per100g: { calories: 300, protein: 40, carbs: 140, fat: 4 } },
      })
    );
    assert.equal(badEdit.status, 400);
    assert.equal((await review.POST(mk('/api/admin/ai-review', 'POST', adminCookie, { id: 'nope', action: 'approve' }))).status, 400);
  });

  it('an admin edit saves the corrected values as trusted: it becomes an exact match for everyone', async () => {
    const review = await route('admin/ai-review');
    const res = await review.POST(
      mk('/api/admin/ai-review', 'POST', adminCookie, {
        id: flaggedId,
        action: 'edit',
        edit: { name: 'זוג פנקייק חלבון בתוספת סירופ', brand: 'פרוטאין מקס', per100g: { calories: 293, protein: 40, carbs: 60.3, fat: 3.9 } },
      })
    );
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.item.trusted, true);
    assert.equal(body.item.reviewStatus, null);

    const search = await route('food/search');
    const s = await json(await search.GET(mk(`/api/food/search?q=${CODE}&mode=db&sections=1`, 'GET', traineeCookie)));
    assert.equal(s.barcodeSearch.exact.length, 1);
    assert.equal(s.barcodeSearch.exact[0].per100g.carbs, 60.3);
    assert.equal(s.barcodeSearch.exact[0].aiReview, undefined);
    // nothing is waiting any more
    const list = await json(await review.GET(mk('/api/admin/ai-review', 'GET', adminCookie)));
    assert.equal(list.items.length, 0);
    // a decided product cannot be decided twice
    assert.equal((await review.POST(mk('/api/admin/ai-review', 'POST', adminCookie, { id: flaggedId, action: 'block' }))).status, 400);
  });
});

describe('blocking a flagged AI product', () => {
  it('hides it from every user and does not ask the model again', async () => {
    const code = ean13('729002039876');
    const lookup = await route('food/ai-lookup');
    const first = await json(await lookup.GET(mk(`/api/food/ai-lookup?code=${code}`, 'GET', traineeCookie)));
    assert.equal(first.status, 'found');
    const id = first.items[0].id as string;
    const callsBefore = modelCalls;

    const review = await route('admin/ai-review');
    const res = await review.POST(mk('/api/admin/ai-review', 'POST', adminCookie, { id, action: 'block' }));
    assert.equal(res.status, 200);
    assert.equal((await json(res)).item.reviewStatus, 'blocked');

    const search = await route('food/search');
    const s = await json(await search.GET(mk(`/api/food/search?q=${code}&mode=db&sections=1`, 'GET', traineeCookie)));
    assert.equal(s.barcodeSearch.ai.length, 0);
    assert.equal(s.barcodeSearch.exact.length, 0);

    const again = await json(await lookup.GET(mk(`/api/food/ai-lookup?code=${code}`, 'GET', traineeCookie)));
    assert.equal(again.status, 'no_data');
    assert.equal(modelCalls, callsBefore, 'the model is not asked again');
  });
});
