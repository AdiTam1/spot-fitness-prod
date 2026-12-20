/**
 * Spec A3 (docs/specs/DISH_GROUPING_SPEC.md): a coach who groups a trainee's items into a dish creates no
 * "deleted by coach" notices, and restoring an item that is inside a dish is refused (it would count twice).
 * In-process, local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-dishgroup-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'dish-group-secret';
env.COACH_EMAIL = 'admin@dg.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'dg-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let store: typeof import('../serverStore');
let groupItems: typeof import('../compositeDishes').groupItemsAsCompositeDish;
let n = 0;
let tc = '';
let ac = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.7.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const it0 = (id: string, name: string, kcal: number) => ({
  id, name, grams: 50, quantity: 1, unitLabel: 'גרם', source: 'manual' as const, macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
});
const stored = async () => (await store.getSingleTraineeFromServer(tid))!.logs[DATE].meals.b;

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  groupItems = (await import('../compositeDishes')).groupItemsAsCompositeDish;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'DG', email: 't@dg.test', password: 'Trainee-Pass-1', inviteCode: 'dg-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@dg.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('coach groups items into a dish', () => {
  it('no deleted-item notices; the history records a move', async () => {
    const items = [it0('a', 'חלה', 150), it0('b', 'קטשופ', 20), it0('c', 'גבינה', 100)];
    const save = await data.POST(mk('/api/data', 'POST', tc, {
      action: 'upsert-meal-slot', date: DATE, mealSlotId: 'b',
      meal: { mealSlotId: 'b', items, updatedAt: '09:00', history: [{ id: 'mh-t1', timestamp: new Date().toISOString(), timeLabel: '09:00', kind: 'manual_add', actorId: tid, actorName: 'DG', actorRole: 'trainee', summary: 's' }] },
    }));
    assert.equal(save.status, 200, await save.clone().text());
    const cur = await stored();
    const toast = groupItems(cur.items, 'טוסט');
    const coach = await data.POST(mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'b', meal: { ...cur, items: [toast] } }));
    assert.equal(coach.status, 200, await coach.clone().text());

    const after = await stored();
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].components?.length, 3);
    assert.equal((after.pendingCoachDeletedItems || []).length, 0, JSON.stringify(after.pendingCoachDeletedItems));
    const ev = (after.history || []).find((h) => h.actorRole !== 'trainee')!;
    const moved = (ev.itemChanges || []).filter((c) => c.movedIntoItemId);
    assert.equal(moved.length, 3, JSON.stringify(ev.itemChanges));
    assert.ok(moved.every((c) => !c.removedItem));
  });

  it('restoring an item that sits inside a dish is refused and the stale notice is dropped', async () => {
    const cur = await stored();
    // a notice written before the fix, pointing at "חלה" which is a component of the dish
    await store.updateTraineeAtomic(tid, (t) => {
      const day = t.logs[DATE];
      const m = day.meals.b;
      return {
        ...t,
        logs: { ...t.logs, [DATE]: { ...day, meals: { ...day.meals, b: { ...m, pendingCoachDeletedItems: [{ id: 'cdel-old', item: it0('a', 'חלה', 150), coachName: 'Coach', deletedAt: new Date().toISOString(), historyEventId: '' }] } } } },
      };
    });
    const res = await data.POST(mk('/api/data', 'POST', tc, { action: 'restore-coach-deleted-item', date: DATE, mealSlotId: 'b', noticeId: 'cdel-old' }));
    assert.equal(res.status, 409, await res.clone().text());
    const j = await res.json();
    assert.equal(j.code, 'ITEM_ALREADY_IN_MEAL');
    assert.match(j.error, /טוסט/);
    const after = await stored();
    assert.equal(after.items.length, cur.items.length, 'nothing added');
    assert.equal(after.pendingCoachDeletedItems, undefined, 'stale notice dropped');
    assert.equal(j.meal.pendingCoachDeletedItems, undefined, 'the client gets the cleaned meal');
  });
});

describe('saved meals cap (app)', () => {
  it('a new saved meal past the cap is refused and nothing is dropped; editing one still works', async () => {
    const { MAX_SAVED_MEALS } = await import('../savedMealPreset');
    const one = (i: number) => ({ id: `sm-${i}`, title: `ארוחה ${i}`, items: [it0(`i${i}`, 'ביצה', 90)], createdAt: new Date().toISOString() });
    await store.updateTraineeAtomic(tid, (t) => ({ ...t, savedMeals: Array.from({ length: MAX_SAVED_MEALS }, (_, i) => one(i)) as never }));
    const res = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'upsert', preset: { title: 'חדשה', items: [it0('n1', 'לחם', 100)] } }));
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal((await res.json()).code, 'SAVED_MEALS_FULL');
    const t = (await store.getSingleTraineeFromServer(tid))!;
    assert.equal(t.savedMeals!.length, MAX_SAVED_MEALS);
    assert.ok(t.savedMeals!.some((m) => m.id === `sm-${MAX_SAVED_MEALS - 1}`), 'the oldest one is still there');
    const edit = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'upsert', preset: { id: 'sm-0', title: 'שונה' } }));
    assert.equal(edit.status, 200, await edit.clone().text());
  });
});

describe('pot plate saved through the app', () => {
  it('keeps the plate weight (the server re-sum used to store the raw weight)', async () => {
    const { computeYieldPortionDish } = await import('../compositeDishes');
    const plate = computeYieldPortionDish({ title: 'קציצות', rawIngredients: [it0('m', 'בשר', 2500), { ...it0('s', 'רוטב', 500), grams: 700 }].map((x, i) => (i === 0 ? { ...x, grams: 1500 } : x)), cookedYieldGrams: 2000, servingGrams: 200 });
    const save = await data.POST(mk('/api/data', 'POST', tc, { action: 'upsert-meal-slot', date: DATE, mealSlotId: 'l', meal: { mealSlotId: 'l', items: [plate], updatedAt: '13:00' } }));
    assert.equal(save.status, 200, await save.clone().text());
    const got = (await store.getSingleTraineeFromServer(tid))!.logs[DATE].meals.l.items[0];
    assert.equal(got.grams, 200);
    assert.equal(got.macros.calories, 300);
    assert.equal(got.potCookedPerRawGram, 0.9091);
    assert.ok(got.components!.every((c) => c.potIngredient === true));
  });
});

describe('saved pot turned back into a plain saved meal (app)', () => {
  it('recipeYieldGrams 0 clears the flag on the saved meal and on its dish', async () => {
    const dish = { ...it0('pd', 'קציצות', 3000), grams: 2200, recipeYieldGrams: 2000, components: [it0('m', 'בשר', 2500), it0('s', 'רוטב', 500)] };
    await store.updateTraineeAtomic(tid, (t) => ({ ...t, savedMeals: [{ id: 'sm-pot', title: 'קציצות', presetKind: 'dish', recipeYieldGrams: 2000, items: [dish], createdAt: new Date().toISOString() }] as never }));
    const res = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'upsert', preset: { id: 'sm-pot', title: 'קציצות', recipeYieldGrams: 0 } }));
    assert.equal(res.status, 200, await res.clone().text());
    const sm = (await store.getSingleTraineeFromServer(tid))!.savedMeals!.find((m) => m.id === 'sm-pot')!;
    assert.equal(sm.recipeYieldGrams, undefined);
    assert.equal(sm.items[0].recipeYieldGrams, undefined);
  });
});

describe('saved meals: compact answers (Vercel FOT)', () => {
  it('with compactSaved, upsert answers with the one saved meal and delete with its id; without it, the full list', async () => {
    await store.updateTraineeAtomic(tid, (t) => ({ ...t, savedMeals: [{ id: 'sm-a', title: 'א', items: [it0('x', 'ביצה', 90)], createdAt: new Date().toISOString() }] as never }));
    const up = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'upsert', compactSaved: true, preset: { title: 'חדשה', items: [it0('n1', 'לחם', 100)] } }));
    const uj = await up.json();
    assert.equal(uj.compactSaved, true);
    assert.equal(uj.upsertedPreset.title, 'חדשה');
    assert.equal(uj.savedMeals, undefined, 'no full list');
    const del = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'delete', compactSaved: true, presetId: 'sm-a' }));
    assert.deepEqual(await del.json(), { ok: true, compactSaved: true, deletedPresetId: 'sm-a' });
    const legacy = await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-manage-saved-meals', op: 'upsert', preset: { id: uj.upsertedPreset.id, title: 'שונה' } }));
    const lj = await legacy.json();
    assert.ok(Array.isArray(lj.savedMeals), 'an older client still gets the list');
    assert.equal(lj.savedMeals.length, 1);
  });
});
