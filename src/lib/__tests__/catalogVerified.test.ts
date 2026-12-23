/**
 * Admin review of catalog values ("SPOT verified"): a trainee's "fix values" copy becomes a suggestion; the
 * super admin replaces the catalog values / publishes a new product / dismisses; every action can be undone;
 * verified values override built-in products and are accepted by AI grounding; notifications follow the
 * digest + backlog>=200 rule. In-process on the local-file store with the in-memory review backend.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { FoodCatalogItem } from '@/types/nutrition';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-catver-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET', 'CATALOG_REVIEW_PUSH_BACKLOG',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'cat-verified-secret';
env.COACH_EMAIL = 'admin@catver.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cv-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';
let adminCookie = '';
let traineeId = '';

function mk(url: string, method: string, cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.30.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];

async function custom(cookie: string, body: Record<string, unknown>) {
  const m = (await import('../../app/api/food/custom/route')) as unknown as Record<string, Handler>;
  const res = await m.POST(mk('/api/food/custom', 'POST', cookie, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function review(cookie: string, body: Record<string, unknown>) {
  const m = (await import('../../app/api/admin/catalog-verified/route')) as unknown as Record<string, Handler>;
  const res = await m.POST(mk('/api/admin/catalog-verified', 'POST', cookie, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function reviewGet(cookie: string, qs: string) {
  const m = (await import('../../app/api/admin/catalog-verified/route')) as unknown as Record<string, Handler>;
  const res = await m.GET(mk(`/api/admin/catalog-verified?${qs}`, 'GET', cookie));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const MILK_ID = 'shufersal-P_7290004131074';
const milkRow: FoodCatalogItem = {
  id: MILK_ID,
  name: 'חלב 3%',
  brand: 'תנובה',
  category: 'מוצרי חלב',
  barcode: '7290004131074',
  per100g: { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 },
  units: [{ label: '100 גרם', grams: 100 }],
  source: 'scraper',
  sourceSiteId: 'shufersal',
};
const milkFix = (over: Record<string, unknown> = {}) => ({
  op: 'upsert',
  name: 'חלב 3% מתוקן',
  brand: 'תנובה',
  barcode: '7290004131074',
  inputMode: 'per100g',
  macros: { calories: 62, protein: 3.3, carbs: 4.8, fat: 3 },
  fixedFrom: {
    catalogId: MILK_ID,
    name: 'חלב 3%',
    brand: 'תנובה',
    barcode: '7290004131074',
    sourceSiteId: 'shufersal',
    per100g: { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 },
  },
  ...over,
});

let cv: typeof import('../catalogVerified');
let idx: typeof import('../catalogVerifiedIndex');

before(async () => {
  cv = await import('../catalogVerified');
  idx = await import('../catalogVerifiedIndex');
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', undefined, {
    action: 'register', name: 'Trainee One', email: 't1@catver.test', password: 'Trainee-Pass-1', inviteCode: 'cv-invite',
  }));
  traineeCookie = cookieOf(reg);
  traineeId = ((await reg.json()) as any).user.id;
  const adm = await sess.POST(mk('/api/auth/session', 'POST', undefined, {
    action: 'login', email: 'admin@catver.test', password: 'Admin-Pass-1',
  }));
  adminCookie = cookieOf(adm);
  assert.ok(traineeCookie && adminCookie && traineeId);
});
beforeEach(() => {
  cv.resetLocalCatalogReviewForTests();
  globalThis.__spotVerifiedLocal = undefined;
  idx.invalidateVerifiedIndex();
  cv.seedLocalCatalogRow({ ...milkRow });
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('fix suggestions', () => {
  it('a trainee fix becomes one pending suggestion; saving the same values does not add another', async () => {
    const created = await custom(traineeCookie, milkFix());
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.item.id;
    await custom(traineeCookie, milkFix({ id }));
    const q = await reviewGet(adminCookie, 'view=queue');
    assert.equal(q.status, 200);
    assert.equal(q.body.counts.suggestions, 1);
    assert.equal(q.body.suggestions[0].id, id);
    assert.equal(q.body.suggestions[0].payload.per100g.calories, 62);
    assert.equal(q.body.suggestions[0].payload.ownerName, 'Trainee One');
  });

  it('a copy saved without any correction is not a suggestion', async () => {
    await custom(traineeCookie, milkFix({ macros: { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 } }));
    assert.equal((await reviewGet(adminCookie, 'view=counts')).body.counts.total, 0);
  });

  it('is admin only', async () => {
    assert.equal((await reviewGet(traineeCookie, 'view=queue')).status, 403);
    assert.equal((await review(traineeCookie, { action: 'migrate-globals' })).status, 403);
  });

  it('deleting the product closes its pending suggestion', async () => {
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    const del = await custom(traineeCookie, { op: 'delete', id, scope: 'trainee' });
    assert.equal(del.status, 200);
    assert.equal((await reviewGet(adminCookie, 'view=counts')).body.counts.suggestions, 0);
  });
});

describe('admin actions', () => {
  it('replace locks the row with the fix values; undo restores it and re-opens the suggestion; the trainee copy is untouched', async () => {
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    const detail = await reviewGet(adminCookie, `view=detail&id=${id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.target.per100g.calories, 60, 'compared against the current row');
    assert.deepEqual(detail.body.problems, []);

    const applied = await review(adminCookie, { action: 'apply', id, mode: 'replace' });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.catalogId, MILK_ID);
    const index = await idx.getVerifiedIndex();
    assert.equal(index.get(MILK_ID)?.calories, 62);

    const again = await review(adminCookie, { action: 'apply', id, mode: 'replace' });
    assert.equal(again.status, 409, 'already handled');

    const undo = await review(adminCookie, { action: 'undo', logId: applied.body.logId });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await idx.getVerifiedIndex()).has(MILK_ID), false, 'unlocked');
    const s = await cv.getSuggestion(id);
    assert.equal(s?.status, 'pending', 'back in the queue');

    const { getSingleTraineeFromServer } = await import('../serverStore');
    const tr = await getSingleTraineeFromServer(traineeId);
    assert.equal(tr?.customFoods?.find((c) => c.id === id)?.per100g.calories, 62, 'own product unchanged');
  });

  it('"the catalog was right": replace with the target values confirms them', async () => {
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    const applied = await review(adminCookie, { action: 'apply', id, mode: 'replace', valuesFrom: 'target' });
    assert.equal(applied.status, 200);
    assert.equal((await idx.getVerifiedIndex()).get(MILK_ID)?.calories, 60);
  });

  it('publish creates a new verified product; undo deletes it', async () => {
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    const pub = await review(adminCookie, { action: 'apply', id, mode: 'publish' });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.match(pub.body.catalogId, /^spotv-/);
    assert.equal((await idx.getVerifiedIndex()).get(pub.body.catalogId)?.calories, 62);
    const undo = await review(adminCookie, { action: 'undo', logId: pub.body.logId });
    assert.equal(undo.status, 200);
    assert.equal((await idx.getVerifiedIndex()).has(pub.body.catalogId), false);
  });

  it('a fix of a built-in product overrides it on the server', async () => {
    const builtIn = (await import('@/data/israeliFoodCatalog')).ISRAELI_FOOD_CATALOG[0];
    const fixed = { ...builtIn.per100g, calories: Math.min(950, builtIn.per100g.calories + 5) };
    const r = await custom(traineeCookie, milkFix({
      name: builtIn.name,
      barcode: undefined,
      macros: fixed,
      fixedFrom: { catalogId: builtIn.id, name: builtIn.name, per100g: builtIn.per100g },
    }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const applied = await review(adminCookie, { action: 'apply', id: r.body.item.id, mode: 'replace' });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const patched = (await idx.getBuiltInCatalogWithOverrides()).find((i) => i.id === builtIn.id)!;
    assert.equal(patched.per100g.calories, fixed.calories);
    assert.equal(patched.adminVerified, true);
    assert.notEqual(builtIn.per100g.calories, fixed.calories, 'the shipped array is not mutated');
  });

  it('impossible fix values cannot be applied', async () => {
    const id = (await custom(traineeCookie, milkFix({ macros: { calories: 900, protein: 1, carbs: 1, fat: 1 } }))).body.item.id;
    const applied = await review(adminCookie, { action: 'apply', id, mode: 'publish' });
    assert.equal(applied.status, 422);
    assert.equal(applied.body.reason, 'integrity');
  });

  it('dismiss closes the suggestion', async () => {
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    assert.equal((await review(adminCookie, { action: 'dismiss', id })).status, 200);
    assert.equal((await cv.getSuggestion(id))?.status, 'dismissed');
  });

  it('a source change can be kept or taken, and the answer undone', async () => {
    cv.seedLocalCatalogRow({ ...milkRow });
    const id = (await custom(traineeCookie, milkFix())).body.item.id;
    await review(adminCookie, { action: 'apply', id, mode: 'replace' });
    cv.seedLocalSourceChange(MILK_ID, { calories: 70, protein: 3.4, carbs: 5, fat: 3.5 });
    const q = await reviewGet(adminCookie, 'view=queue');
    assert.equal(q.body.counts.sourceChanges, 1);
    assert.equal(q.body.sourceChanges[0].sourceIncoming.calories, 70);
    const take = await review(adminCookie, { action: 'resolve-source', catalogId: MILK_ID, choice: 'take_source' });
    assert.equal(take.status, 200);
    assert.equal((await idx.getVerifiedIndex()).has(MILK_ID), false, 'source values, lock released');
    const log = (await reviewGet(adminCookie, 'view=queue')).body.log as Array<{ id: number; action: string }>;
    const takeLog = log.find((e) => e.action === 'take_source')!;
    assert.equal((await review(adminCookie, { action: 'undo', logId: takeLog.id })).status, 200);
    assert.equal((await idx.getVerifiedIndex()).get(MILK_ID)?.calories, 62, 'admin values back');
    assert.equal((await reviewGet(adminCookie, 'view=counts')).body.counts.sourceChanges, 1, 'pending again');
  });

  it('a personal product without a fix link can be opened and published', async () => {
    const plain = await custom(traineeCookie, { op: 'upsert', name: 'עוגיות של סבתא', inputMode: 'per100g', macros: { calories: 480, protein: 6, carbs: 60, fat: 24 } });
    const opened = await review(adminCookie, { action: 'open', foodId: plain.body.item.id, traineeId });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const replace = await review(adminCookie, { action: 'apply', id: opened.body.id, mode: 'replace' });
    assert.equal(replace.status, 422, 'nothing to replace without a chosen target');
    const pub = await review(adminCookie, { action: 'apply', id: opened.body.id, mode: 'publish' });
    assert.equal(pub.status, 200);
  });
});

describe('pure rules', () => {
  it('duplicates: barcode first, then similar names; personal products and the target itself excluded', () => {
    const pool: FoodCatalogItem[] = [
      { ...milkRow },
      { ...milkRow, id: 'rami-1', barcode: '7290004131074', name: 'חלב טרי 3% תנובה' },
      { ...milkRow, id: 'off-2', barcode: undefined, name: 'חלב 3% תנובה ליטר' },
      { ...milkRow, id: 'x', barcode: undefined, name: 'גבינה צהובה' },
      { ...milkRow, id: 'cfood-z', source: 'custom' },
    ];
    const out = cv.rankDuplicateCandidates({ name: 'חלב 3% תנובה', barcode: '7290004131074', per100g: milkRow.per100g }, pool, MILK_ID);
    assert.deepEqual(out.map((d) => d.item.id), ['rami-1', 'off-2']);
    assert.ok(out[0].why.includes('barcode'));
  });

  it('israelDateHour uses Israel time', () => {
    assert.deepEqual(cv.israelDateHour(new Date('2026-12-20T07:30:00Z')), { date: '2026-12-20', hour: 9 });
    assert.deepEqual(cv.israelDateHour(new Date('2026-12-20T22:30:00Z')), { date: '2026-12-21', hour: 0 });
  });

  it('mergeUnits keeps the row units and adds new servings only', () => {
    const out = cv.mergeUnits([{ label: '100 גרם', grams: 100 }], [{ label: '100 גרם', grams: 100 }, { label: 'כוס', grams: 240 }]);
    assert.deepEqual(out, [{ label: '100 גרם', grams: 100 }, { label: 'כוס', grams: 240 }]);
  });
});

describe('verified values in AI grounding', () => {
  it('a verified catalog row is accepted even when it disagrees with the model', async () => {
    const { decideCatalogAcceptance } = await import('../aiFoodGrounding');
    const candidate = { ...milkRow, per100g: { calories: 200, protein: 3, carbs: 4, fat: 20 }, adminVerified: true };
    const d = decideCatalogAcceptance({ queryName: 'חלב', geminiPer100g: milkRow.per100g, candidate, others: [] });
    assert.deepEqual(d, { accept: true, reason: 'admin_verified' });
    const plain = decideCatalogAcceptance({ queryName: 'חלב', geminiPer100g: milkRow.per100g, candidate: { ...candidate, adminVerified: false }, others: [] });
    assert.equal(plain.accept, false);
  });
});

describe('notifications', () => {
  async function seedPending(count: number) {
    for (let i = 0; i < count; i++) {
      await cv.recordFixSuggestion(
        {
          id: `cfood-n${i}`, name: `מוצר ${i}`, category: 'x', per100g: { calories: 100 + i, protein: 5, carbs: 10, fat: 4 },
          units: [], scope: 'trainee', ownerId: 'u', ownerRole: 'trainee', ownerName: 'U',
          fixedFrom: { catalogId: `row-${i}`, name: 'x', per100g: { calories: 50, protein: 1, carbs: 1, fat: 1 }, at: 'now' },
        } as any,
        { id: 'u', kind: 'trainee' }
      );
    }
  }

  it('below the backlog threshold: no per-item push, one digest a day from 09:00 Israel time', async () => {
    await seedPending(3);
    const sent: string[] = [];
    const send = async (m: { title: string }) => { sent.push(m.title); };
    const early = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T05:00:00Z'), send });
    assert.equal(early.immediate, 0);
    assert.equal(early.digest, false, '07:00 in Israel');
    const r = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T08:00:00Z'), send });
    assert.equal(r.digest, true);
    const again = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T12:00:00Z'), send });
    assert.equal(again.digest, false, 'once a day');
    assert.equal(sent.length, 1);
  });

  it('at a backlog of 200 or more: one push per new item, at most 10 per run, never twice', async () => {
    env.CATALOG_REVIEW_PUSH_BACKLOG = '5';
    try {
      await seedPending(12);
      const sent: string[] = [];
      const send = async (m: { body: string }) => { sent.push(m.body); };
      const first = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T05:00:00Z'), send });
      assert.equal(first.immediate, 10);
      const second = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T05:01:00Z'), send });
      assert.equal(second.immediate, 2);
      const third = await cv.runCatalogReviewNotifications({ now: new Date('2026-12-20T05:02:00Z'), send });
      assert.equal(third.immediate, 0);
      assert.equal(sent.length, 12);
    } finally {
      delete env.CATALOG_REVIEW_PUSH_BACKLOG;
    }
    assert.equal(cv.getImmediatePushThreshold(), 200, 'default is the owner\'s 200');
  });
});
