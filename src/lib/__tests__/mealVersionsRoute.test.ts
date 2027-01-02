import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { LoggedFoodItem, LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';

/**
 * Meal history versions through the real /api/data route (docs/specs/MEAL_HISTORY_FIX_SPEC.md): the history shows
 * exactly what the meal was (food, time, photos, description) and every version can be restored.
 */
process.env.TZ = 'UTC'; // like Vercel
const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-meal-versions-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'test-secret-meal-versions';
env.COACH_EMAIL = 'admin@mv.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'mv-invite';

let data: typeof import('../../app/api/data/route');
let store: typeof import('../serverStore');
let H: typeof import('../mealHistory');
let V: typeof import('../mealPhotoHistory');
let S: typeof import('../traineeSanitize');
let media: typeof import('../mcpMedia');
let offload: typeof import('../mediaOffload');
let n = 0;
let trainee = '';
let admin = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

const photo = (x: string) => `/api/media/view?path=${encodeURIComponent(`trainees/${tid}/meal/2026-12-30/${x}9f8e7d6c5b4a.webp`)}`;
const mk = (url: string, method: string, ck: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'x-real-ip': `192.0.7.${(n++ % 250) + 1}`, cookie: ck, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const food = (id: string, name: string, calories: number) =>
  ({ id, name, grams: 100, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories, protein: 1, carbs: 1, fat: 1 } }) as unknown as LoggedFoodItem;
const actor = () => ({ actorId: tid, actorName: 'MV', actorRole: 'trainee' as const });
const stored = async (slot: string): Promise<LoggedMealEntry> => (await store.getSingleTraineeFromServer(tid))!.logs[DATE].meals[slot];
const post = async (who: string, body: Record<string, unknown>) => {
  const r = await data.POST(mk('/api/data', 'POST', who, body));
  return { status: r.status, body: await r.json() };
};
const sync = async () => (await (await data.GET(mk('/api/data', 'GET', trainee))).json()).trainees[0];

async function put(slot: string, meal: Partial<LoggedMealEntry>) {
  await store.updateTraineeAtomic(tid, (t) => ({
    ...t,
    logs: {
      ...t.logs,
      [DATE]: {
        ...(t.logs[DATE] || { date: DATE, dayType: 'workout', waterCups: 0, waterGoal: 12 }),
        meals: { ...(t.logs[DATE]?.meals || {}), [slot]: { mealSlotId: slot, updatedAt: '09:00', ...meal } as LoggedMealEntry },
      },
    },
  }) as typeof t);
}
/** A meal after an AI photo scan, with a second photo the user added. */
async function seed(slot: string) {
  const items = [food('a', 'אורז', 200), food('b', 'טונה', 100)];
  const key = H.computeShortPhotoHash(photo('1'));
  const { history } = H.appendMealHistoryEntry(undefined, items, { kind: 'ai_analyze', ...actor(), nextMealTime: '12:00', aiDetail: { mode: 'photo', photos: [{ hash: key, angle: 'unset' }] } });
  await put(slot, { items, mealTime: '12:00', photoStore: { [key]: photo('1') }, photoMetas: [{ hash: key, angle: 'unset' }], photoDataUrl: photo('1'), photoDataUrls: [photo('1'), photo('2')], photoNote: 'first', history });
}
/** One save exactly like the app's: starts from the synced (lite) meal and sends the granular mutation. */
async function save(slot: string, f: (m: LoggedMealEntry) => LoggedMealEntry, fullClient = false) {
  const t = await sync();
  if (fullClient) t.logs[DATE].meals[slot] = JSON.parse(JSON.stringify(await stored(slot)));
  const next = { ...t, logs: { ...t.logs, [DATE]: { ...t.logs[DATE], meals: { ...t.logs[DATE].meals, [slot]: f(t.logs[DATE].meals[slot]) } } } };
  const g = S.extractGranularTraineeMutation(t, next) as { meal: LoggedMealEntry };
  return post(trainee, { action: 'upsert-meal-slot', date: DATE, mealSlotId: slot, meal: g.meal, deviceId: 'device-aaaa' });
}
const withFood = (m: LoggedMealEntry, items: LoggedFoodItem[]): LoggedMealEntry => ({ ...m, items, history: H.appendMealHistoryEntry(m, items, { kind: 'manual_edit', ...actor() }).history });
const withPhotos = (m: LoggedMealEntry, urls: string[]): LoggedMealEntry => ({ ...m, photoDataUrl: urls[0], photoDataUrls: urls });
const rollback = (slot: string, historyEntryId: string, who = trainee) => post(who, { action: 'rollback-meal-history', traineeId: tid, date: DATE, mealSlotId: slot, historyEntryId });
const versionOf = (m: LoggedMealEntry) => ({ items: m.items.map((i) => i.id), time: m.mealTime, photos: H.resolveMealPhotos(m), note: m.photoNote || '' });

before(async () => {
  const sess = await import('../../app/api/auth/session/route');
  data = await import('../../app/api/data/route');
  store = await import('../serverStore');
  H = await import('../mealHistory');
  V = await import('../mealPhotoHistory');
  S = await import('../traineeSanitize');
  media = await import('../mcpMedia');
  offload = await import('../mediaOffload');
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'MV', email: 't@mv.test', password: 'Trainee-Pass-1', inviteCode: 'mv-invite' }));
  tid = (await reg.json()).user.id;
  trainee = cookieOf(reg);
  admin = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@mv.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('every version is complete and can be restored', () => {
  for (const fullClient of [false, true]) {
    it(`trainee saves keep the photos and history, and each version comes back exactly (client history: ${fullClient ? 'full' : 'lite'})`, async () => {
      const slot = `v-${fullClient}`;
      await seed(slot);
      const states = [versionOf(await stored(slot))];
      const steps: Array<(m: LoggedMealEntry) => LoggedMealEntry> = [
        (m) => withPhotos(m, [photo('2')]),
        (m) => ({ ...withPhotos(m, []), photoNote: 'second' }),
        (m) => withFood(m, [m.items[0]]),
        (m) => withPhotos(withFood(m, [m.items[0], food('c', 'תפוח', 50)]), [photo('3')]),
      ];
      for (const step of steps) {
        assert.equal((await save(slot, step, fullClient)).status, 200);
        states.push(versionOf(await stored(slot)));
      }
      let meal = await stored(slot);
      assert.deepEqual(meal.history!.map((h) => h.kind), ['manual_edit', 'manual_edit', 'details_edit', 'details_edit', 'ai_analyze']);
      assert.equal(meal.history![3].summary, 'הוסרה תמונה');
      assert.equal(meal.history![2].summary, 'הוסרה תמונה · התיאור השתנה');
      assert.ok(meal.history!.every((h) => h.photosSnapshot && h.itemsSnapshot && !h.lite));
      assert.equal(meal.historyLite, undefined);
      const ids = [...meal.history!].reverse().map((h) => h.id);
      for (const i of [0, 3, 1, 4, 2]) {
        assert.equal((await rollback(slot, ids[i], i % 2 ? admin : trainee)).status, 200);
        meal = await stored(slot);
        assert.deepEqual(versionOf(meal), states[i], `version ${i}`);
      }
      assert.equal(Object.keys(meal.photoStore!).length, 3, 'one pointer per photo, no duplicates');
      assert.deepEqual(H.resolveMealPhotos((await sync()).logs[DATE].meals[slot]), states[2].photos, 'removed photos are not live after a sync');
    });
  }

  it('the undo of a rollback gives back exactly the meal before it, also when that state had no version yet', async () => {
    const { mealRollbackResult } = await import('../mealHistoryMerge');
    for (const legacy of [false, true]) {
      const slot = `undo-${legacy}`;
      await seed(slot);
      await save(slot, (m) => ({ ...withPhotos(withFood(m, [m.items[0]]), [photo('2')]), photoNote: 'later' }));
      if (legacy) {
        const m = await stored(slot);
        await put(slot, { ...m, history: undefined });
        const bare = await stored(slot);
        await put(slot, { ...bare, history: m.history!.map(({ photosSnapshot: _p, photoNoteSnapshot: _n, ...e }) => e as MealHistoryEntry) });
      }
      const was = versionOf(await stored(slot));
      const first = (await stored(slot)).history!.at(-1)!;
      const res = await rollback(slot, first.id);
      const undo = mealRollbackResult(res.body.meal.history).rollback!;
      assert.equal((await rollback(slot, undo.undoEntryId)).status, 200);
      assert.deepEqual(versionOf(await stored(slot)), was, `legacy ${legacy}`);
    }
  });

  it('the file of a removed photo stays referenced by the diary, so the agent upload sweep keeps it', async () => {
    await seed('sweep');
    await save('sweep', (m) => withPhotos(m, []));
    const logs = JSON.stringify((await store.getSingleTraineeFromServer(tid))!.logs);
    const p = `trainees/${tid}/meal/2026-12-30/19f8e7d6c5b4a.webp`;
    assert.ok(media.referencedInDiary(logs, p));
    assert.deepEqual(media.planUploadSweep([{ path: p, at: '2020-01-01T00:00:00.000Z' }], logs, Date.now()).remove, []);
  });

  it('a coach photo-only change is recorded without a coach alert, and food + photos come back', async () => {
    await seed('coach');
    const first = await stored('coach');
    const before = versionOf(first);
    assert.equal((await post(admin, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'coach', meal: withPhotos(first, [photo('1')]) })).status, 200);
    let meal = await stored('coach');
    assert.equal(meal.history![0].kind, 'details_edit');
    assert.equal(meal.history![0].actorRole, 'coach');
    assert.equal(meal.coachEditState, undefined);
    assert.equal((await post(admin, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'coach', meal: { ...withPhotos(meal, []), items: [meal.items[0]] } })).status, 200);
    meal = await stored('coach');
    assert.deepEqual(meal.history![0].photosSnapshot, []);
    assert.equal((await rollback('coach', first.history![0].id)).status, 200);
    assert.deepEqual(versionOf(await stored('coach')), before);
  });

  it('a note-only trainee save does not block the next coach save', async () => {
    await seed('nb');
    const coachCopy = await stored('nb');
    await save('nb', (m) => ({ ...m, photoNote: 'changed' }));
    const r = await post(admin, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'nb', baseTraineeEventId: coachCopy.history![0].id, baseOtherStaffEventId: '', meal: { ...coachCopy, items: [coachCopy.items[0]] } });
    assert.equal(r.status, 200);
  });

  it('a version set aside in a conflict keeps its own photos and description', async () => {
    await seed('cf');
    const mine = await stored('cf');
    await post(admin, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'cf', meal: { ...withPhotos(mine, []), photoNote: 'coach', items: [mine.items[0]] } });
    const base = { action: 'upsert-meal-slot', date: DATE, mealSlotId: 'cf', baseCoachEventId: '' };
    const myMeal = { ...withPhotos(mine, [photo('5')]), photoNote: 'mine', items: [food('m', 'שלי', 70)] };
    assert.equal((await post(trainee, { ...base, meal: myMeal })).status, 412);
    assert.equal((await post(trainee, { ...base, meal: myMeal, discardConflictingEdit: true })).status, 200);
    let meal = await stored('cf');
    const aside = meal.history!.find((h) => h.kind === 'conflict_discard')!;
    assert.deepEqual(H.resolveMealPhotos(meal), [], 'the coach version stays as it is');
    assert.equal((await rollback('cf', aside.id)).status, 200);
    meal = await stored('cf');
    assert.deepEqual(versionOf(meal), { items: ['m'], time: '12:00', photos: [photo('5')], note: 'mine' });
  });
});

describe('the photo registry', () => {
  it('inline photo → moved to storage → stale client resends the bytes: one pointer, same key', async () => {
    const inline = `data:image/jpeg;base64,${Buffer.from('x'.repeat(3000) + Math.PI).toString('base64')}`;
    const items = [food('a', 'אורז', 1)];
    await put('inl', { items, photoDataUrl: inline, photoDataUrls: [inline], history: H.appendMealHistoryEntry(undefined, items, { kind: 'manual_add', ...actor() }).history });
    const keys = (await stored('inl')).history![0].photosSnapshot!;
    await store.updateTraineeAtomic(tid, (t) => offload.replaceInlineBase64InTrainee(t, new Map([[inline, photo('9')]])).trainee);
    assert.deepEqual((await stored('inl')).photoStore, { [keys[0]]: photo('9') });
    await save('inl', (m) => withPhotos(withFood(m, [food('a', 'אורז', 5)]), [inline]));
    const meal = await stored('inl');
    assert.deepEqual(meal.photoStore, { [keys[0]]: photo('9') });
    assert.deepEqual(meal.photoDataUrls, [photo('9')]);
    assert.deepEqual(meal.history![0].photosSnapshot, keys);
    assert.equal(Object.keys(H.mergeMealPhotoStore(meal.photoStore, [{ dataUrl: photo('9') }]).photoStore).length, 1);
  });

  it('a client cannot write the photo record of a version', async () => {
    await seed('forge');
    await save('forge', (m) => {
      const e = withFood(m, [m.items[0]]);
      return { ...e, history: [{ ...e.history![0], photosSnapshot: ['zzz'], photoNoteSnapshot: 'forged' }, ...e.history!.slice(1)] };
    });
    const h = (await stored('forge')).history![0];
    assert.equal(h.photosSnapshot!.length, 2);
    assert.equal(h.photoNoteSnapshot, 'first');
  });

  it('a meal from before versions had photos: the first change keeps what was there, once', async () => {
    await seed('old');
    const full = await stored('old');
    const old = { ...full, history: full.history!.map(({ photosSnapshot: _p, photoNoteSnapshot: _n, ...e }) => e as MealHistoryEntry) };
    const wrap = (m: LoggedMealEntry) => ({ logs: { [DATE]: { meals: { m } } } }) as never;
    const seal = (a: LoggedMealEntry, b: LoggedMealEntry) => V.sealMealHistories(wrap(a), wrap(b)).logs[DATE].meals.m;
    const one = seal(old, withPhotos(withFood(old, [old.items[0]]), []));
    assert.deepEqual(one.history!.map((h) => h.kind), ['manual_edit', 'baseline', 'ai_analyze']);
    assert.deepEqual(V.mealStateAt(one, one.history![1]).photoDataUrls, [photo('1'), photo('2')]);
    assert.ok(!('photoDataUrls' in V.mealStateAt(one, one.history![2])), 'not recorded: the current photos stay');
    const two = seal(one, withFood(one, []));
    assert.equal(two.history!.filter((h) => h.kind === 'baseline').length, 1);
  });

  it('past 45 events only the OLDEST version leaves, and a photo only it used leaves with it', async () => {
    const wrap = (m: LoggedMealEntry | undefined) => ({ logs: { [DATE]: { meals: m ? { m } : {} } } }) as never;
    let cur: LoggedMealEntry | undefined;
    for (let i = 0; i < 46; i++) {
      const items = [food('a', 'אורז', 100 + i)];
      const ts = new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString();
      const next = withPhotos({ ...(cur || { mealSlotId: 'm', updatedAt: '' }), items, history: H.appendMealHistoryEntry(cur, items, { kind: 'manual_edit', ...actor(), timestamp: ts }).history } as LoggedMealEntry, [photo(`k${i}`)]);
      cur = V.sealMealHistories(wrap(cur), wrap(next)).logs[DATE].meals.m;
    }
    assert.equal(cur!.history!.length, 45);
    for (const [idx, ev] of cur!.history!.entries()) {
      const v = V.mealStateAt(cur!, ev);
      assert.equal(v.items![0].macros.calories, 145 - idx);
      assert.deepEqual(v.photoDataUrls, [photo(`k${45 - idx}`)]);
    }
    assert.equal(Object.keys(cur!.photoStore!).length, 45);
  });
});

describe('restoring a removed item', () => {
  it('a second tap does not add the item again; after another removal it can be restored again', async () => {
    await seed('rs');
    await save('rs', (m) => withFood(m, [m.items[0]]));
    const ev = (await stored('rs')).history![0];
    const go = () => post(trainee, { action: 'restore-coach-deleted-item', date: DATE, mealSlotId: 'rs', historyEventId: ev.id, itemId: 'b' });
    const first = await go();
    assert.equal(first.status, 200);
    assert.equal(first.body.meal.history[0].summary, 'שחזור פריט שהוסר: טונה', 'the trainee removed it, not a coach');
    const second = await go();
    assert.deepEqual([second.status, second.body.code], [409, 'ITEM_ALREADY_IN_MEAL']);
    assert.equal((await stored('rs')).items.length, 2);
    await save('rs', (m) => withFood(m, [m.items[0]]));
    assert.equal((await go()).status, 200);
  });

  it('an item a coach removed says so', async () => {
    await seed('rc');
    const m = await stored('rc');
    await post(admin, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'rc', meal: { ...m, items: [m.items[0]] } });
    const notice = (await stored('rc')).pendingCoachDeletedItems![0];
    const r = await post(trainee, { action: 'restore-coach-deleted-item', date: DATE, mealSlotId: 'rc', noticeId: notice.id });
    assert.equal(r.body.meal.history[0].summary, 'שחזור פריט שנמחק ע"י מאמן: טונה');
  });
});

describe('times', () => {
  it('the server writes Israel time, and a rollback names the version by date and time', async () => {
    assert.equal(H.formatHebrewTimeLabel('2026-12-31T22:30:00.000Z'), '00:30');
    const items = [food('a', 'אורז', 200)];
    const { history } = H.appendMealHistoryEntry(undefined, items, { kind: 'manual_add', ...actor(), timestamp: '2026-12-31T22:30:00.000Z' });
    await put('tm', { items, history: [{ ...history[0], timeLabel: '22:30' }] });
    await save('tm', (m) => withFood(m, []));
    await rollback('tm', history[0].id);
    assert.equal((await stored('tm')).history![0].summary, 'הוחזר למצב מ-01.01 00:30');
  });
});
