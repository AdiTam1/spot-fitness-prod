/**
 * Personal products: "fix values" keeps a link to the corrected row, and sharing a trainee's product to
 * everyone follows the safety rules (no silent loss at the cap, barcode-first duplicates, plausibility checks,
 * the photo only on explicit opt-in). In-process on the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { CustomFoodItem } from '@/types/nutrition';
import {
  buildSharedCopy,
  findShareDuplicateIndex,
  insertWithinCap,
  shareIntegrityProblems,
} from '../customFoodShare';
import { sanitizeFixSource } from '../customFoodBuild';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-cfshare-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'cf-share-secret';
env.COACH_EMAIL = 'admin@cfshare.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cf-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';
let trainee2Cookie = '';
let adminCookie = '';
let traineeId = '';
let trainee2Id = '';

function mk(url: string, method: string, cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.20.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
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

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const milkFix = (over: Record<string, unknown> = {}) => ({
  op: 'upsert',
  name: 'חלב 3% מתוקן',
  brand: 'תנובה',
  barcode: '7290004131074',
  inputMode: 'per100g',
  macros: { calories: 62, protein: 3.3, carbs: 4.8, fat: 3 },
  imageDataUrl: PNG,
  fixedFrom: {
    catalogId: 'shufersal-P_7290004131074',
    name: 'חלב 3%',
    brand: 'תנובה',
    barcode: '7290004131074',
    sourceSiteId: 'shufersal',
    per100g: { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 },
  },
  ...over,
});

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', undefined, {
    action: 'register', name: 'Trainee One', email: 't1@cfshare.test', password: 'Trainee-Pass-1', inviteCode: 'cf-invite',
  }));
  traineeCookie = cookieOf(reg);
  traineeId = ((await reg.json()) as any).user.id;
  const reg2 = await sess.POST(mk('/api/auth/session', 'POST', undefined, {
    action: 'register', name: 'Trainee Two', email: 't2@cfshare.test', password: 'Trainee-Pass-1', inviteCode: 'cf-invite',
  }));
  trainee2Cookie = cookieOf(reg2);
  trainee2Id = ((await reg2.json()) as any).user.id;
  const adm = await sess.POST(mk('/api/auth/session', 'POST', undefined, {
    action: 'login', email: 'admin@cfshare.test', password: 'Admin-Pass-1',
  }));
  adminCookie = cookieOf(adm);
  assert.ok(traineeCookie && trainee2Cookie && adminCookie);
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('fix source link', () => {
  it('is stored on creation and cannot be re-pointed by an edit', async () => {
    const created = await custom(traineeCookie, milkFix());
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const item = created.body.item as CustomFoodItem;
    assert.equal(item.fixedFrom?.catalogId, 'shufersal-P_7290004131074');
    assert.deepEqual(item.fixedFrom?.per100g, { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 });

    const edited = await custom(traineeCookie, milkFix({
      id: item.id,
      macros: { calories: 63, protein: 3.3, carbs: 4.8, fat: 3 },
      fixedFrom: { catalogId: 'other-row', name: 'x', per100g: { calories: 1, protein: 0, carbs: 0, fat: 0 } },
    }));
    assert.equal(edited.status, 200);
    assert.equal(edited.body.item.fixedFrom.catalogId, 'shufersal-P_7290004131074', 'link kept on edit');
    assert.equal(edited.body.item.per100g.calories, 63);
  });

  it('rejects a malformed or custom-to-custom link', () => {
    const now = '2026-12-20T00:00:00.000Z';
    assert.equal(sanitizeFixSource(null, now), undefined);
    assert.equal(sanitizeFixSource({ catalogId: 'x' }, now), undefined, 'no values');
    assert.equal(sanitizeFixSource({ catalogId: 'cfood-1', name: 'a', per100g: { calories: 1 } }, now), undefined);
    const ok = sanitizeFixSource({ catalogId: 'ai-q1a2b3c4d-0', name: 'חטיף', per100g: { calories: 9999, protein: -1 } }, now);
    assert.equal(ok?.per100g.calories, 950, 'clamped');
    assert.equal(ok?.per100g.protein, 0);
  });
});

describe('share a trainee product to everyone', () => {
  it('leaves the photo out unless the admin includes it, and never changes the trainee copy', async () => {
    const created = await custom(traineeCookie, milkFix({ name: 'חלב לשיתוף', barcode: '7290004131081' }));
    const src = created.body.item as CustomFoodItem;
    const shared = await custom(adminCookie, { op: 'share-global', sourceItemId: src.id, sourceTraineeId: traineeId });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.item.imageDataUrl, undefined, 'photo not copied by default');
    assert.equal(shared.body.item.scope, 'global');
    assert.notEqual(shared.body.item.id, src.id, 'a copy, not the trainee item');
    assert.equal(shared.body.item.traineeId, undefined);

    const again = await custom(adminCookie, {
      op: 'share-global', sourceItemId: src.id, sourceTraineeId: traineeId, includeImage: true,
    });
    assert.equal(again.body.item.id, shared.body.item.id, 'same product updated, not duplicated');
    assert.equal(again.body.item.imageDataUrl, PNG, 'photo copied after explicit opt-in');
    assert.equal(again.body.globalCustomFoods.length, shared.body.globalCustomFoods.length);

    const list = await import('../../app/api/food/custom/route').then((m: any) =>
      m.GET(mk('/api/food/custom', 'GET', traineeCookie))
    );
    const mine = ((await list.json()) as any).customFoods as CustomFoodItem[];
    const original = mine.find((c) => c.id === src.id)!;
    assert.equal(original.imageDataUrl, PNG, 'trainee keeps their own photo');
    assert.equal(original.scope, 'trainee');
  });

  it('matches an already shared product by barcode even when the calories differ', async () => {
    const other = await custom(trainee2Cookie, milkFix({
      name: 'חלב תנובה שלושה אחוז', barcode: '7290004131081', macros: { calories: 61, protein: 3.3, carbs: 4.8, fat: 3 },
    }));
    const first = await custom(adminCookie, { op: 'share-global', sourceItemId: other.body.item.id, sourceTraineeId: trainee2Id });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const sameBarcode = (first.body.globalCustomFoods as CustomFoodItem[]).filter((c) => c.barcode === '7290004131081');
    assert.equal(sameBarcode.length, 1, 'one shared product per barcode');
    assert.equal(sameBarcode[0].per100g.calories, 61);
  });

  it('refuses impossible values', async () => {
    const bad = await custom(traineeCookie, milkFix({
      name: 'ערכים שגויים', barcode: '7290004131098', macros: { calories: 900, protein: 1, carbs: 1, fat: 1 },
    }));
    assert.equal(bad.status, 200);
    const shared = await custom(adminCookie, { op: 'share-global', sourceItemId: bad.body.item.id, sourceTraineeId: traineeId });
    assert.equal(shared.status, 422);
    assert.match(shared.body.error, /4\/4\/9/);
  });

  it('is admin-only', async () => {
    const res = await custom(traineeCookie, { op: 'share-global', sourceItemId: 'x', sourceTraineeId: traineeId });
    assert.equal(res.status, 403);
  });
});

describe('share rules (pure)', () => {
  const base: CustomFoodItem = {
    id: 'cfood-a', name: 'מוצר', per100g: { calories: 100, protein: 5, carbs: 10, fat: 4 }, units: [],
    scope: 'trainee', ownerId: 't', ownerRole: 'trainee', createdAt: '', updatedAt: '', imageDataUrl: PNG,
  };

  it('a full list is refused, nothing is dropped', () => {
    const list = [1, 2, 3];
    const full = insertWithinCap(list, 4, 3);
    assert.equal(full.ok, false);
    assert.deepEqual(list, [1, 2, 3]);
    const ok = insertWithinCap(list, 4, 4);
    assert.ok(ok.ok && ok.list.length === 4 && ok.list[0] === 4);
  });

  it('duplicate order: id, barcode, name + calories', () => {
    const list: CustomFoodItem[] = [
      { ...base, id: 'g1', name: 'אחר', barcode: '7290004131074' },
      { ...base, id: 'g2', name: 'מוצר' },
    ];
    assert.equal(findShareDuplicateIndex(list, { ...base, barcode: '7290004131074', per100g: { ...base.per100g, calories: 1 } }), 0);
    assert.equal(findShareDuplicateIndex(list, base), 1);
    assert.equal(findShareDuplicateIndex(list, { ...base, name: 'חדש' }), -1);
  });

  it('integrity problems are readable and all-zero is refused', () => {
    assert.deepEqual(shareIntegrityProblems(base), []);
    assert.ok(shareIntegrityProblems({ ...base, per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 } }).length > 0);
    assert.ok(shareIntegrityProblems({ ...base, per100g: { calories: 100, protein: 60, carbs: 60, fat: 0 } }).length > 0);
  });

  it('the shared copy drops the photo by default and keeps the fix link', () => {
    const src = { ...base, fixedFrom: { catalogId: 'c1', name: 'x', per100g: base.per100g, at: '' } };
    const copy = buildSharedCopy(src, {
      id: 'gcfood-1', scope: 'global', ownerId: 'coach-admin', ownerRole: 'admin', ownerName: 'Admin', includeImage: false, nowIso: 'now',
    });
    assert.equal(copy.imageDataUrl, undefined);
    assert.equal(copy.fixedFrom?.catalogId, 'c1');
    assert.equal(src.imageDataUrl, PNG, 'source untouched');
  });
});
