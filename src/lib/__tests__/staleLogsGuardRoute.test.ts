/** Profile-level saves (trainee-self-update, coach-update-trainee-log) must not overwrite meals they never touched. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-stale-guard-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'stale-guard-secret';
env.COACH_EMAIL = 'admin@sg.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'sg-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let tc = '';
let ac = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.9.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const meals = async () => (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0].logs[DATE].meals;
/** One meal with its full history (the sync's copy is lite). */
const fullMeal = async (slot: string) => {
  const meal = (await meals())[slot];
  const full = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${slot}`, 'GET', tc))).json();
  return { ...meal, history: full.history };
};
const it0 = (id: string, name: string, kcal: number) => ({ id, name, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// realistic client event: like appendMealHistoryEntry it carries the snapshot of the items it produced
const clientEvent = (id: string, items: unknown[]) => ({
  id, timestamp: new Date().toISOString(), timeLabel: '10:00', kind: 'manual_edit', actorId: tid, actorName: 'T',
  actorRole: 'trainee', summary: 's', itemsSnapshot: items, mealTimeSnapshot: '',
});
const traineeSave = (slot: string, items: unknown[]) =>
  data.POST(mk('/api/data', 'POST', tc, { action: 'upsert-meal-slot', date: DATE, mealSlotId: slot, baseCoachEventId: '', meal: { mealSlotId: slot, items, updatedAt: '08:00', history: [clientEvent(`mh-${slot}-${n}`, items)] } }));
const coachSave = async (slot: string, items: unknown[]) => {
  const cur = (await meals())[slot];
  return data.POST(mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: slot, meal: { ...cur, items } }));
};
const day = (m: Record<string, unknown>, waterCups = 0) => ({ date: DATE, dayType: 'workout', waterCups, waterGoal: 12, meals: m });

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'SG', email: 't@sg.test', password: 'Trainee-Pass-1', inviteCode: 'sg-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@sg.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('profile-level saves and stale meals', () => {
  it('a trainee save of a whole day does not revert a meal the coach edited meanwhile, and keeps the trainee\'s real edit', async () => {
    await traineeSave('x', [it0('a', 'אורז', 200)]);
    await traineeSave('y', [it0('l', 'לחם', 100)]);
    const stale = await meals();
    await sleep(5);
    assert.equal((await coachSave('x', [it0('c', 'עוף', 300)])).status, 200);
    const res = await data.POST(
      mk('/api/data', 'POST', tc, {
        action: 'trainee-self-update',
        trainee: { id: tid, name: 'SG', currentWeight: 80, logs: { [DATE]: day({ x: stale.x, y: { ...stale.y, items: [it0('l', 'לחם', 100), it0('m', 'חמאה', 70)] } }) } },
      })
    );
    assert.equal(res.status, 200);
    const after = await meals();
    assert.deepEqual(after.x.items.map((i: any) => i.name), ['עוף'], 'the coach edit survives');
    assert.deepEqual(after.y.items.map((i: any) => i.name), ['לחם', 'חמאה'], 'the trainee\'s own edit is saved');
  });

  it('a coach full-delta save does not erase an item the trainee added to a meal the coach never touched', async () => {
    await traineeSave('p', [it0('a', 'אורז', 200)]);
    const coachView = await meals();
    await sleep(5);
    await traineeSave('p', [it0('a', 'אורז', 200), it0('z', 'גבינה', 90)]);
    const res = await data.POST(
      mk('/api/data', 'POST', ac, { action: 'coach-update-trainee-log', trainee: { id: tid, name: 'SG', logs: { [DATE]: day({ p: coachView.p }, 3) } } })
    );
    assert.equal(res.status, 200);
    const after = await meals();
    assert.deepEqual(after.p.items.map((i: any) => i.name), ['אורז', 'גבינה']);
    const t = (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
    assert.equal(t.logs[DATE].waterCups, 3, 'the day-level change of the coach was still applied');
  });

  it('when the client really changed a stale meal, its version wins but the replaced version stays in the history', async () => {
    await traineeSave('q', [it0('a', 'אורז', 200)]);
    const stale = await meals();
    await sleep(5);
    await coachSave('q', [it0('c', 'עוף', 300)]);
    const res = await data.POST(
      mk('/api/data', 'POST', tc, {
        action: 'trainee-self-update',
        trainee: { id: tid, name: 'SG', currentWeight: 80, logs: { [DATE]: day({ q: { ...stale.q, items: [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)] } }) } },
      })
    );
    assert.equal(res.status, 200);
    const q = await fullMeal('q');
    assert.deepEqual(q.items.map((i: any) => i.name), ['אורז', 'תפוח']);
    const ev = q.history.find((h: any) => h.kind === 'conflict_override');
    assert.ok(ev, 'a snapshot event exists');
    assert.deepEqual(ev.itemsSnapshot.map((i: any) => i.name), ['עוף'], 'the coach version is restorable');
  });

  it('a normal full-delta save of an up-to-date meal is unchanged', async () => {
    await traineeSave('r', [it0('a', 'אורז', 200)]);
    const fresh = await meals();
    const res = await data.POST(
      mk('/api/data', 'POST', tc, {
        action: 'trainee-self-update',
        trainee: { id: tid, name: 'SG', currentWeight: 80, logs: { [DATE]: day({ r: { ...fresh.r, items: [it0('a', 'אורז', 250)] } }) } },
      })
    );
    assert.equal(res.status, 200);
    const r = (await meals()).r;
    assert.equal(r.items[0].grams, 100);
    assert.equal(r.items[0].macros.calories, 250);
    assert.ok(!r.history.some((h: any) => h.kind === 'conflict_override'));
  });
});
