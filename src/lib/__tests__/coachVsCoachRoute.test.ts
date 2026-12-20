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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-c2c-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'coach-vs-coach-secret';
env.COACH_EMAIL = 'admin@cc.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cc-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let tc = '';
let ac = '';
let bc = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.6.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
// As the meal page does: the sync carries a lite history, the meal's full history is loaded on open.
const readMeal = async (slot: string) => {
  const t = (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
  const meal = t.logs[DATE]?.meals?.[slot];
  if (!meal) return meal;
  const full = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${slot}`, 'GET', tc))).json();
  return { ...meal, history: full.history };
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
  const made = await data.POST(
    mk('/api/data', 'POST', ac, { action: 'admin-create-coach', name: 'Coach B', email: 'b@cc.test', password: 'CoachB-Pass-1', inviteCode: 'CB1' })
  );
  assert.equal(made.status, 200, 'coach B created');
  const coachBId = (await made.json()).coach?.id;
  const shared = await data.POST(
    mk('/api/data', 'POST', ac, { action: 'update-trainee-sharing', traineeId: tid, sharedCoachIds: [coachBId] })
  );
  assert.equal(shared.status, 200, 'trainee shared with coach B');
  bc = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'b@cc.test', password: 'CoachB-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const saveAs = (cookie: string, slot: string, meal: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  data.POST(mk('/api/data', 'POST', cookie, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: slot, meal, ...extra }));

describe('coach vs coach (412 MEAL_EDITED_BY_OTHER_COACH)', () => {
  it('a coach saving from a view older than another coach\'s edit is refused, and override keeps the other version in history', async () => {
    await traineeSave('c1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await sleep(5);
    // coach B opens the meal (sees the trainee's event only)
    const bView = await readMeal('c1');
    const knownTrainee = bView.history.find((h: any) => h.actorRole === 'trainee').id;
    await sleep(5);
    // admin edits meanwhile
    assert.equal((await coachSave('c1', [it0('x', 'עוף', 300)])).status, 200);

    const bStale = (extra: Record<string, unknown> = {}) =>
      saveAs(bc, 'c1', { ...bView, items: [it0('y', 'דג', 250)] }, { baseTraineeEventId: knownTrainee, baseOtherStaffEventId: '', ...extra });
    const refused = await bStale();
    assert.equal(refused.status, 412);
    const body = await refused.json();
    assert.equal(body.code, 'MEAL_EDITED_BY_OTHER_COACH');
    assert.ok(body.conflictEventId);
    assert.deepEqual((await readMeal('c1')).items.map((i: any) => i.name), ['עוף'], 'first coach version untouched');

    assert.equal((await bStale({ overrideConcurrentEdit: true })).status, 200);
    const after = await readMeal('c1');
    assert.deepEqual(after.items.map((i: any) => i.name), ['דג']);
    const kept = after.history.find((h: any) => h.kind === 'conflict_override');
    assert.ok(kept, 'the replaced version is stored in history');
    assert.deepEqual(kept.itemsSnapshot.map((i: any) => i.name), ['עוף']);
  });

  it('a coach who knows the other coach\'s event, or sends no marker, is never blocked', async () => {
    await traineeSave('c2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('c2', [it0('x', 'עוף', 300)]);
    const view = await readMeal('c2');
    const adminEv = view.history.find((h: any) => h.actorRole !== 'trainee');
    const tEv = view.history.find((h: any) => h.actorRole === 'trainee');
    assert.equal(
      (await saveAs(bc, 'c2', { ...view, items: [it0('y', 'דג', 250)] }, { baseTraineeEventId: tEv.id, baseOtherStaffEventId: adminEv.id })).status,
      200,
      'knows the other coach event'
    );
    assert.equal((await saveAs(bc, 'c2', { ...(await readMeal('c2')), items: [it0('z', 'טונה', 100)] })).status, 200, 'legacy client: no marker');
  });
});
