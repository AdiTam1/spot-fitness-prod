/**
 * Lite meal histories in the windowed sync, the one-meal full-history load, and the write-side rehydration that
 * guarantees a client sending back a lite copy never overwrites the stored events.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { LoggedFoodItem, LoggedMealEntry, MealHistoryEntry, TraineeProfile } from '@/types/nutrition';
import { liteMealHistory, liteTraineeHistories, rehydrateLiteHistories } from '../mealHistoryLite';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-hist-lite-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'hist-lite-secret';
env.COACH_EMAIL = 'admin@hist.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'hist-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
const A = { email: 'a@hist.test', password: 'A-Pass-12345', cookie: '', id: '' };
const B = { email: 'b@hist.test', password: 'B-Pass-12345', cookie: '', id: '' };
let adminCookie = '';
const DATE = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const SLOT = 'meal-1';

function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, cookie, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

const item = (id: string, name: string, kcal: number): LoggedFoodItem => ({
  id, name, unitLabel: '100 גרם', quantity: 1, grams: 100, source: 'manual',
  macros: { calories: kcal, protein: 10, carbs: 10, fat: 5 }, per100g: { calories: kcal, protein: 10, carbs: 10, fat: 5 },
});
const ev = (id: string, ts: string, kind: MealHistoryEntry['kind'], items: LoggedFoodItem[], extra: Partial<MealHistoryEntry> = {}): MealHistoryEntry => ({
  id, timestamp: ts, timeLabel: '08:00', kind, actorId: 'x', actorName: 'X', actorRole: 'trainee', summary: kind, itemsSnapshot: items, ...extra,
});
function seedMeal(): LoggedMealEntry {
  const i1 = item('i1', 'אורז', 130);
  const i2 = item('i2', 'עוף', 165);
  return {
    mealSlotId: SLOT,
    items: [i1, i2],
    history: [
      ev('h3', `${DATE}T08:30:00.000Z`, 'manual_edit', [i1, i2], { itemChanges: [{ itemId: 'i9', name: 'לחם', changeKind: 'removed', summary: 'הוסר', removedItem: item('i9', 'לחם', 250) }] }),
      ev('h2', `${DATE}T08:10:00.000Z`, 'ai_analyze', [i1], {
        aiDetail: { mode: 'text', prompt: 'אורז', engine: 'gemini', explanation: { summary: 'זוהה אורז', reasons: [{ name: 'אורז', text: 'צלחת' }] } },
      }),
      ev('h1', `${DATE}T08:00:00.000Z`, 'manual_add', [i1]),
    ],
    updatedAt: '08:30',
  };
}

async function signUp(u: typeof A, name: string, sess: Record<string, Handler>) {
  const res = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name, email: u.email, password: u.password, inviteCode: 'hist-invite' }));
  const json = await res.json();
  u.id = json.user.id;
  u.cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  await signUp(A, 'Trainee A', sess);
  await signUp(B, 'Trainee B', sess);
  const adm = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@hist.test', password: 'Admin-Pass-1' }));
  adminCookie = adm.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function seed() {
  await store.updateTraineeAtomic(A.id, (t) => ({ ...t, logs: { ...(t.logs || {}), [DATE]: { ...(t.logs?.[DATE] || ({} as never)), meals: { [SLOT]: seedMeal() } } } }));
}
const storedMeal = async () => (await store.getSingleTraineeFromServer(A.id))!.logs[DATE].meals[SLOT];

describe('lite history helpers', () => {
  it('keeps ids, kinds and summaries, the newest snapshot only, drops explanations and removed items', () => {
    const lite = liteMealHistory(seedMeal().history)!;
    assert.deepEqual(lite.map((e) => e.id), ['h3', 'h2', 'h1']);
    assert.ok(lite.every((e) => e.lite === true));
    assert.ok(Array.isArray(lite[0].itemsSnapshot), 'newest snapshot kept for the stale-save guard');
    assert.equal(lite[1].itemsSnapshot, undefined);
    assert.equal(lite[2].itemsSnapshot, undefined);
    assert.equal(lite[1].aiDetail?.explanation, undefined);
    assert.equal(lite[1].aiDetail?.hasExplanation, true);
    assert.equal(lite[1].aiDetail?.mode, 'text');
    assert.equal(lite[0].itemChanges?.[0].removedItem, undefined);
    assert.equal(lite[0].itemChanges?.[0].name, 'לחם');
    const full = JSON.stringify(seedMeal().history);
    assert.ok(JSON.stringify(lite).length < full.length);
  });

  it('rehydrate swaps lite events for the stored ones, keeps a new client event, and is a no-op without lite', () => {
    const prev = { id: 't', logs: { [DATE]: { meals: { [SLOT]: seedMeal() } } } } as unknown as TraineeProfile;
    const liteT = liteTraineeHistories(prev);
    const newEv = ev('h4', `${DATE}T09:00:00.000Z`, 'manual_edit', [item('i1', 'אורז', 130)]);
    const sent = { ...liteT, logs: { [DATE]: { meals: { [SLOT]: { ...liteT.logs[DATE].meals[SLOT], history: [newEv, ...liteT.logs[DATE].meals[SLOT].history!] } } } } } as unknown as TraineeProfile;
    const out = rehydrateLiteHistories(prev, sent);
    const meal = out.logs[DATE].meals[SLOT];
    assert.equal(meal.historyLite, undefined);
    assert.deepEqual(meal.history!.map((e) => e.id), ['h4', 'h3', 'h2', 'h1']);
    assert.ok(meal.history!.every((e) => !e.lite));
    assert.equal(meal.history![2].aiDetail?.explanation?.summary, 'זוהה אורז');
    assert.ok(Array.isArray(meal.history![3].itemsSnapshot));
    assert.equal(rehydrateLiteHistories(prev, prev), prev);
  });
});

describe('/api/data: lite in the sync, full on demand, never stored lite', () => {
  it('the trainee sync carries lite histories; ?mealHistory=1 returns that meal in full', async () => {
    await seed();
    const t = (await (await data.GET(mk('/api/data', 'GET', A.cookie))).json()).trainees[0];
    const meal = t.logs[DATE].meals[SLOT];
    assert.equal(meal.historyLite, true);
    assert.equal(meal.history.length, 3);
    assert.equal(meal.history[1].aiDetail.explanation, undefined);
    const res = await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${SLOT}`, 'GET', A.cookie));
    assert.equal(res.status, 200);
    const full = (await res.json()).history as MealHistoryEntry[];
    assert.equal(full.length, 3);
    assert.equal(full[1].aiDetail?.explanation?.summary, 'זוהה אורז');
    assert.ok(full.every((e) => Array.isArray(e.itemsSnapshot)));
  });

  it('the month-range and single-day loads send lite histories too', async () => {
    await seed();
    const range = await (await data.GET(mk(`/api/data?rangeFrom=${DATE}&rangeTo=${DATE}`, 'GET', A.cookie))).json();
    const rm = range.logs[DATE].meals[SLOT];
    assert.equal(rm.historyLite, true);
    assert.equal(rm.history[1].aiDetail.explanation, undefined);
    const day = await (await data.GET(mk(`/api/data?dayOnly=${DATE}`, 'GET', A.cookie))).json();
    const dm = day.dayLog.meals[SLOT];
    assert.equal(dm.historyLite, true);
    assert.equal(dm.history.filter((e: MealHistoryEntry) => e.itemsSnapshot).length, 1);
  });

  it('access: a trainee always gets their own meal; the admin may read any trainee; bad input is refused', async () => {
    await seed();
    const asB = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${SLOT}&traineeId=${A.id}`, 'GET', B.cookie))).json();
    assert.deepEqual(asB.history, [], 'B asked for A but reads B (nothing there)');
    const asAdmin = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${SLOT}&traineeId=${A.id}`, 'GET', adminCookie))).json();
    assert.equal(asAdmin.history.length, 3);
    assert.equal((await data.GET(mk(`/api/data?mealHistory=1&date=bad&slot=${SLOT}`, 'GET', A.cookie))).status, 400);
  });

  it('saving the meal back with its lite history (upsert-meal-slot) keeps every stored event in full', async () => {
    await seed();
    const t = (await (await data.GET(mk('/api/data', 'GET', A.cookie))).json()).trainees[0];
    const liteMeal = t.logs[DATE].meals[SLOT] as LoggedMealEntry;
    const res = await data.POST(mk('/api/data', 'POST', A.cookie, {
      action: 'upsert-meal-slot', date: DATE, mealSlotId: SLOT,
      meal: { ...liteMeal, items: [...liteMeal.items, item('i3', 'סלט', 40)] },
    }));
    assert.equal(res.status, 200, await res.clone().text());
    const meal = await storedMeal();
    assert.equal(meal.historyLite, undefined);
    assert.ok(meal.history!.length >= 4, 'the edit added an event');
    assert.ok(meal.history!.every((e) => !e.lite));
    assert.equal(meal.history!.find((e) => e.id === 'h2')?.aiDetail?.explanation?.summary, 'זוהה אורז');
    assert.ok(['h1', 'h2', 'h3'].every((id) => Array.isArray(meal.history!.find((e) => e.id === id)?.itemsSnapshot)));
    assert.ok(meal.history!.find((e) => e.id === 'h3')?.itemChanges?.[0].removedItem, 'removed item kept for restore');
  });

  it('a whole-profile save of an UNCHANGED meal with lite history does not replace the stored history', async () => {
    await seed();
    const t = (await (await data.GET(mk('/api/data', 'GET', A.cookie))).json()).trainees[0];
    const res = await data.POST(mk('/api/data', 'POST', A.cookie, { action: 'trainee-self-update', trainee: t }));
    assert.equal(res.status, 200, await res.clone().text());
    const meal = await storedMeal();
    assert.equal(meal.historyLite, undefined);
    assert.equal(meal.history!.length, 3);
    assert.ok(meal.history!.every((e) => !e.lite && Array.isArray(e.itemsSnapshot)));
    assert.equal(meal.history![1].aiDetail?.explanation?.summary, 'זוהה אורז');
  });
});
