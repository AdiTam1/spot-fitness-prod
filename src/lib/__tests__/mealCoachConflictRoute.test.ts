/**
 * P5: a trainee save based on a version older than a coach edit is refused (412) instead of silently
 * overwriting the coach, unless the trainee explicitly overrides. In-process, local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-coachconf-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'coach-conflict-secret';
env.COACH_EMAIL = 'admin@cc.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cc-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let tc = '';
let ac = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.5.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const readMeal = async (slot: string) => {
  const t = (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
  return t.logs[DATE]?.meals?.[slot];
};
const it0 = (id: string, name: string, kcal: number) => ({
  id, name, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
});
const evt = (id: string) => ({
  id, timestamp: new Date().toISOString(), timeLabel: '10:00', kind: 'manual_edit', actorId: tid,
  actorName: 'T', actorRole: 'trainee', summary: 's',
});
const traineeSave = (slot: string, items: unknown[], extra: Record<string, unknown> = {}, evId = `mh-${n}`) =>
  data.POST(
    mk('/api/data', 'POST', tc, {
      action: 'upsert-meal-slot', date: DATE, mealSlotId: slot,
      meal: { mealSlotId: slot, items, updatedAt: '09:00', history: [evt(evId)] }, ...extra,
    })
  );
const coachSave = async (slot: string, items: unknown[]) => {
  const cur = await readMeal(slot);
  return data.POST(
    mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: slot, meal: { ...cur, items } })
  );
};

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'CC', email: 't@cc.test', password: 'Trainee-Pass-1', inviteCode: 'cc-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@cc.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('both directions (412)', () => {
  it('a save that does not touch the history (no history field) is still checked by the known coach event id', async () => {
    await traineeSave('m6', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m6', [it0('c', 'עוף', 300)]);
    const coachEv = (await readMeal('m6')).history.find((h: any) => h.actorRole !== 'trainee');
    const noHistory = (known: string, extra: Record<string, unknown> = {}) =>
      data.POST(
        mk('/api/data', 'POST', tc, {
          action: 'upsert-meal-slot', date: DATE, mealSlotId: 'm6',
          meal: { mealSlotId: 'm6', items: [it0('a', 'אורז', 200), it0('p', 'תמונה', 0)], updatedAt: '09:30' },
          baseCoachEventId: known, ...extra,
        })
      );
    assert.equal((await noHistory('')).status, 412, 'photo-only style save from a stale client');
    assert.equal((await noHistory(coachEv.id)).status, 200, 'client that knows the coach event');
  });

  it('a coach/admin save from a stale view is refused when the trainee changed the meal meanwhile', async () => {
    await traineeSave('m5', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await sleep(5);
    const coachView = await readMeal('m5');
    const known = [...coachView.history].find((h: any) => h.actorRole === 'trainee').id;
    await sleep(5);
    await traineeSave('m5', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });

    const coachStale = (extra: Record<string, unknown> = {}) =>
      data.POST(
        mk('/api/data', 'POST', ac, {
          action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'm5',
          meal: { ...coachView, items: [it0('c', 'עוף', 300)] }, baseTraineeEventId: known, ...extra,
        })
      );
    const refused = await coachStale();
    assert.equal(refused.status, 412);
    const body = await refused.json();
    assert.equal(body.code, 'MEAL_EDITED_BY_TRAINEE');
    assert.deepEqual((await readMeal('m5')).items.map((i: any) => i.name), ['אורז', 'תפוח'], 'trainee version untouched');

    assert.equal((await coachStale({ overrideConcurrentEdit: true })).status, 200);
    assert.deepEqual((await readMeal('m5')).items.map((i: any) => i.name), ['עוף']);
  });

  it('coach saves without the marker (legacy / no history loaded) are never blocked', async () => {
    await traineeSave('m7', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    const view = await readMeal('m7');
    await sleep(5);
    await traineeSave('m7', [it0('b', 'לחם', 90)], { baseCoachEventId: '' });
    const res = await data.POST(
      mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'm7', meal: { ...view, items: [it0('c', 'עוף', 300)] } })
    );
    assert.equal(res.status, 200);
  });

  it('the old override flag name is still accepted', async () => {
    await traineeSave('m8', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m8', [it0('c', 'עוף', 300)]);
    assert.equal((await traineeSave('m8', [it0('a', 'אורז', 200)], { baseCoachEventId: '', overrideCoachEdit: true })).status, 200);
  });
});

describe('trainee save vs coach edit (412)', () => {
  it('refuses a stale save, keeps the coach version, and accepts an explicit override', async () => {
    assert.equal((await traineeSave('m1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' })).status, 200);
    assert.equal((await coachSave('m1', [it0('c', 'עוף', 300)])).status, 200);

    // the trainee's queued change was made before the coach edit (client knew no coach event)
    const stale = await traineeSave('m1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });
    assert.equal(stale.status, 412);
    const body = await stale.json();
    assert.equal(body.code, 'MEAL_EDITED_BY_COACH');
    const coachEv = (await readMeal('m1')).history.find((h: any) => h.actorRole !== 'trainee');
    assert.equal(body.conflictEventId, coachEv.id, 'the answer names the coach event so a decision applies to that edit only');
    assert.deepEqual((await readMeal('m1')).items.map((i: any) => i.name), ['עוף'], 'coach version untouched');

    const forced = await traineeSave('m1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '', overrideConcurrentEdit: true });
    assert.equal(forced.status, 200);
    assert.deepEqual((await readMeal('m1')).items.map((i: any) => i.name), ['אורז', 'תפוח']);
  });

  it('a client that has seen the coach edit saves normally', async () => {
    await traineeSave('m2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m2', [it0('c', 'עוף', 300)]);
    const known = (await readMeal('m2')).history.find((h: any) => h.actorRole !== 'trainee').id;
    const ok = await traineeSave('m2', [it0('c', 'עוף', 300), it0('b', 'תפוח', 80)], { baseCoachEventId: known });
    assert.equal(ok.status, 200);
    assert.equal((await readMeal('m2')).items.length, 2);
  });

  it('legacy clients (no field) and meals without coach events are never blocked', async () => {
    assert.equal((await traineeSave('m3', [it0('a', 'אורז', 200)])).status, 200);
    assert.equal((await traineeSave('m3', [it0('a', 'אורז', 250)], { baseCoachEventId: '' })).status, 200);
    await coachSave('m3', [it0('c', 'עוף', 300)]);
    assert.equal((await traineeSave('m3', [it0('d', 'לחם', 90)])).status, 200, 'no baseCoachEventId = legacy client, no check');
  });

  it('a coach save is never blocked by this check', async () => {
    await traineeSave('m4', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    assert.equal((await coachSave('m4', [it0('c', 'עוף', 300)])).status, 200);
    assert.equal((await coachSave('m4', [it0('e', 'דג', 250)])).status, 200);
  });
});
