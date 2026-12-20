/**
 * The same user on two devices: a meal save based on a version older than an edit made on the user's OTHER device
 * is refused (412 MEAL_EDITED_ON_OTHER_DEVICE) instead of silently overwriting it. The device id is a random
 * per-install id the client sends (`deviceId`) and the server stamps on the history events it writes.
 * In-process, local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  conflictBasesForSave,
  newestOwnOtherDeviceEventId,
  sanitizeTraineeClientHistory,
} from '../mealHistoryMerge';
import { sanitizeDeviceId } from '../mealHistory';
import type { MealHistoryEntry } from '../../types/nutrition';
import { buildFullSaveBases } from '../staleMerge';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-owndev-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'own-device-secret';
env.COACH_EMAIL = 'admin@od.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'od-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let tc = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);
const DEV_A = 'deviceAAAA1111';
const DEV_B = 'deviceBBBB2222';

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.9.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const readMeal = async (slot: string) => {
  const t = (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
  return t.logs[DATE]?.meals?.[slot];
};
const item = (id: string, name: string, kcal: number) => ({
  id, name, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a save the way the app sends it: the meal as edited, plus the bases computed from the meal as it was before */
const save = (device: string | null, slot: string, before: any, items: unknown[], extra: Record<string, unknown> = {}) => {
  const bases = device ? conflictBasesForSave('trainee', before, tid, device) : conflictBasesForSave('trainee', before);
  return data.POST(
    mk('/api/data', 'POST', tc, {
      action: 'upsert-meal-slot',
      date: DATE,
      mealSlotId: slot,
      meal: { ...(before || {}), mealSlotId: slot, items, updatedAt: '09:00' },
      ...Object.fromEntries(bases.map((b) => [b.field, b.id])),
      ...(device ? { deviceId: device } : {}),
      ...extra,
    })
  );
};

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'OD', email: 't@od.test', password: 'Trainee-Pass-1', inviteCode: 'od-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('same trainee, two devices (412 MEAL_EDITED_ON_OTHER_DEVICE)', () => {
  it('a save from a device that has not seen the other device\'s edit is refused; override keeps the other version in history', async () => {
    assert.equal((await save(DEV_A, 'm1', undefined, [item('a', 'אורז', 200)])).status, 200);
    await sleep(5);
    const viewOnB = await readMeal('m1'); // device B syncs here
    assert.equal(viewOnB.history[0].deviceId, DEV_A, 'the server stamps the writing device on the event');
    await sleep(5);
    // device A adds a banana; B has not synced since
    const viewOnA = await readMeal('m1');
    assert.equal((await save(DEV_A, 'm1', viewOnA, [item('a', 'אורז', 200), item('b', 'בננה', 90)])).status, 200);
    await sleep(5);

    const bStale = (extra: Record<string, unknown> = {}) =>
      save(DEV_B, 'm1', viewOnB, [item('a', 'אורז', 200), item('y', 'יוגורט', 120)], extra);
    const refused = await bStale();
    assert.equal(refused.status, 412);
    const body = await refused.json();
    assert.equal(body.code, 'MEAL_EDITED_ON_OTHER_DEVICE');
    assert.ok(body.conflictEventId);
    assert.ok(body.detail?.events?.length >= 1, 'the dialog gets the other device\'s change');
    assert.deepEqual((await readMeal('m1')).items.map((i: any) => i.name), ['אורז', 'בננה'], 'the banana is not lost');

    assert.equal((await bStale({ overrideConcurrentEdit: true })).status, 200);
    const afterOverride = await readMeal('m1');
    assert.deepEqual(afterOverride.items.map((i: any) => i.name), ['אורז', 'יוגורט']);
    // the sync carries a lite history; the meal page loads the full one (snapshots included)
    const full = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=m1`, 'GET', tc))).json();
    const kept = (full.history || []).find((h: any) => h.kind === 'conflict_override');
    assert.ok(kept, 'the replaced version is restorable from history');
    assert.deepEqual(kept.itemsSnapshot.map((i: any) => i.name), ['אורז', 'בננה']);
  });

  it('"take the other version" stores nothing but a history event', async () => {
    assert.equal((await save(DEV_A, 'm2', undefined, [item('a', 'עוף', 300)])).status, 200);
    const viewOnB = await readMeal('m2');
    await sleep(5);
    assert.equal((await save(DEV_A, 'm2', await readMeal('m2'), [item('a', 'עוף', 300), item('c', 'סלט', 50)])).status, 200);
    const res = await save(DEV_B, 'm2', viewOnB, [item('z', 'פסטה', 400)], { discardConflictingEdit: true });
    assert.equal(res.status, 200);
    const meal = await readMeal('m2');
    assert.deepEqual(meal.items.map((i: any) => i.name), ['עוף', 'סלט']);
    assert.ok(meal.history.some((h: any) => h.kind === 'conflict_discard'));
  });

  it('edits queued on ONE device never conflict with each other (same base, same device)', async () => {
    assert.equal((await save(DEV_A, 'm3', undefined, [item('a', 'ביצה', 70)])).status, 200);
    const base = await readMeal('m3');
    // two offline edits replayed in order, both computed from the same local copy
    assert.equal((await save(DEV_A, 'm3', base, [item('a', 'ביצה', 70), item('b', 'לחם', 100)])).status, 200);
    await sleep(5);
    assert.equal((await save(DEV_A, 'm3', base, [item('a', 'ביצה', 70), item('b', 'לחם', 100), item('c', 'גבינה', 80)])).status, 200);
    assert.equal((await readMeal('m3')).items.length, 3);
  });

  it('a device that has seen the other device\'s edit, or an old client without a device id, is never blocked', async () => {
    assert.equal((await save(DEV_A, 'm4', undefined, [item('a', 'תפוח', 50)])).status, 200);
    await sleep(5);
    assert.equal((await save(DEV_B, 'm4', await readMeal('m4'), [item('a', 'תפוח', 50), item('b', 'אגס', 60)])).status, 200, 'B synced first');
    const viewOnA = await readMeal('m4');
    await sleep(5);
    assert.equal((await save(DEV_B, 'm4', await readMeal('m4'), [item('b', 'אגס', 60)])).status, 200);
    // a build without device ids: no marker, no check (unchanged behavior)
    assert.equal((await save(null, 'm4', viewOnA, [item('x', 'מלון', 40)])).status, 200);
  });
});

describe('same trainee, two devices: water, weigh-ins and days are merged, not overwritten', () => {
  const me = async () => (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
  const patch = (p: Record<string, unknown>, base?: Record<string, unknown>) =>
    data.POST(mk('/api/data', 'POST', tc, { action: 'patch-day-metrics', date: DATE, patch: p, ...(base ? { base } : {}) }));

  it('two devices adding water from the same count both count', async () => {
    assert.equal((await patch({ waterCups: 3 })).status, 200);
    // both devices show 3; A adds 2, B (not synced) adds 1
    assert.equal((await patch({ waterCups: 5 }, { waterCups: 3 })).status, 200);
    assert.equal((await patch({ waterCups: 4 }, { waterCups: 3 })).status, 200);
    assert.equal((await me()).logs[DATE].waterCups, 6);
    // an old build (no base) still sets the absolute value
    assert.equal((await patch({ waterCups: 2 })).status, 200);
    assert.equal((await me()).logs[DATE].waterCups, 2);
  });

  it('a weigh-in saved from a stale copy keeps the other device\'s weigh-in, weight and goal', async () => {
    const prev = await me(); // device B's copy
    const d1 = '2026-12-01';
    const d2 = '2026-12-02';
    // device A weighs in on d1 and changes the goal
    const aDelta = { id: tid, currentWeight: 80, goal: 'חיטוב', weightHistory: [...(prev.weightHistory || []), { date: d1, weight: 80 }] };
    assert.equal(
      (await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-self-update', trainee: aDelta, bases: buildFullSaveBases(prev, aDelta) }))).status,
      200
    );
    // device B (copy from before A's save) weighs in on d2: only the list it changed is sent, with its base
    const bDelta = { id: tid, weightHistory: [...(prev.weightHistory || []), { date: d2, weight: 79 }] };
    assert.equal(
      (await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-self-update', trainee: bDelta, bases: buildFullSaveBases(prev, bDelta) }))).status,
      200
    );
    const now = await me();
    const dates = (now.weightHistory || []).map((e: any) => e.date);
    assert.ok(dates.includes(d1) && dates.includes(d2), `both weigh-ins kept: ${dates.join(',')}`);
    assert.equal(now.goal, 'חיטוב', 'goal not reverted by the stale save');
    assert.equal(now.currentWeight, 80, 'weight not reverted by the stale save');
  });

  it('a multi-day save from a stale copy keeps a meal the other device added that day', async () => {
    assert.equal((await save(DEV_A, 'd1', undefined, [item('a', 'קפה', 5)])).status, 200);
    const prev = await me(); // device B's copy: slot d1 only
    assert.equal((await save(DEV_A, 'd2', undefined, [item('b', 'טוסט', 250)])).status, 200); // A adds slot d2
    const day = prev.logs[DATE];
    const bDelta = { id: tid, logs: { [DATE]: { ...day, waterCups: (day.waterCups || 0) + 1 } } };
    assert.equal(
      (await data.POST(mk('/api/data', 'POST', tc, { action: 'trainee-self-update', trainee: bDelta, bases: buildFullSaveBases(prev, bDelta) }))).status,
      200
    );
    const meals = (await me()).logs[DATE].meals;
    assert.ok(meals.d1 && meals.d2, 'the toast A added is still there');
  });
});

describe('device-id helpers', () => {
  const ev = (id: string, actorId: string, deviceId: string | undefined, ts: number, kind = 'manual_edit'): MealHistoryEntry =>
    ({ id, timestamp: new Date(ts).toISOString(), timeLabel: '', kind, actorId, actorName: 'T', actorRole: 'trainee', summary: '', ...(deviceId ? { deviceId } : {}) } as MealHistoryEntry);

  it('newestOwnOtherDeviceEventId counts the user\'s other devices and agents, not this device, other users or untagged events', () => {
    const h = [
      ev('mine', 'u1', DEV_A, 5),
      ev('legacy', 'u1', undefined, 6),
      ev('coach', 'c1', 'coachdev123', 7),
      ev('agent', 'u1', 'agent', 3),
      ev('other', 'u1', DEV_B, 2),
    ];
    assert.equal(newestOwnOtherDeviceEventId(h, 'u1', DEV_A), 'agent');
    assert.equal(newestOwnOtherDeviceEventId(h, 'u1', DEV_B), 'mine');
    assert.equal(newestOwnOtherDeviceEventId(h, 'u1', ''), '', 'no device id: no check');
  });

  it('conflictBasesForSave adds the own-device marker only with a device id', () => {
    assert.deepEqual(conflictBasesForSave('trainee', undefined, 'u1', DEV_A).map((b) => b.field), ['baseCoachEventId', 'baseOwnDeviceEventId']);
    assert.deepEqual(conflictBasesForSave('trainee', undefined).map((b) => b.field), ['baseCoachEventId']);
    assert.deepEqual(conflictBasesForSave('coach', { history: [] }, 'c1', DEV_A).map((b) => b.field), [
      'baseTraineeEventId',
      'baseOtherStaffEventId',
      'baseOwnDeviceEventId',
    ]);
  });

  it('a new client event is stamped with the sending device, whatever device id the client wrote on it', () => {
    const forged = ev('new1', 'u1', DEV_B, Date.now() - 1000, 'manual_add');
    const out = sanitizeTraineeClientHistory([forged], [], { id: 'u1', name: 'T', deviceId: DEV_A });
    assert.equal(out?.[0]?.deviceId, DEV_A);
    const noDevice = sanitizeTraineeClientHistory([forged], [], { id: 'u1', name: 'T' });
    assert.equal(noDevice?.[0]?.deviceId, undefined);
  });

  it('sanitizeDeviceId accepts only short url-safe ids', () => {
    assert.equal(sanitizeDeviceId(DEV_A), DEV_A);
    assert.equal(sanitizeDeviceId('short'), '');
    assert.equal(sanitizeDeviceId('bad id with spaces'), '');
    assert.equal(sanitizeDeviceId(42), '');
  });
});
