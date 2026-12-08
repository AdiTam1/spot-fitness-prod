/**
 * /api/data upsert-meal-slot (trainee): the server-side clamp and history sanitizer must also apply when the
 * client sends its own history event (the usual case), and must leave normal saves untouched.
 */
import { after, before, describe, it } from 'node:test';
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL } from '../itemLimits';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-meal-san-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'meal-san-secret';
env.COACH_EMAIL = 'admin@mealsan.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'ms-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let cookie = '';
let traineeId = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.3.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const meal = async (slot: string) => {
  const t = (await (await data.GET(mk('/api/data', 'GET', cookie))).json()).trainees[0];
  return t.logs[DATE]?.meals?.[slot];
};
const save = (slot: string, m: Record<string, unknown>, key: string) =>
  data.POST(mk('/api/data', 'POST', cookie, { action: 'upsert-meal-slot', date: DATE, mealSlotId: slot, meal: m }));

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', '', { action: 'register', name: 'MS Trainee', email: 't@mealsan.test', password: 'Trainee-Pass-1', inviteCode: 'ms-invite' })
  );
  traineeId = (await res.json()).user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: 'אורז', grams: 150, quantity: 1, unitLabel: 'כוס',
  macros: { calories: 195, protein: 4.1, carbs: 42.3, fat: 0.4 }, ...over,
});
const ev = (id: string, over: Record<string, unknown> = {}) => ({
  id, timestamp: new Date().toISOString(), timeLabel: '10:00', kind: 'manual_add', actorId: traineeId,
  actorName: 'MS Trainee', actorRole: 'trainee', summary: 'נוספו 1', ...over,
});

describe('upsert-meal-slot sanitation (trainee)', () => {
  it('a normal save with the client\'s own event is stored exactly as sent', async () => {
    const res = await save('m-ok', { mealSlotId: 'm-ok', items: [item('a')], updatedAt: '10:00', history: [ev('mh-ok-1')] }, 'k1');
    assert.equal(res.status, 200);
    const m = await meal('m-ok');
    assert.equal(m.items.length, 1);
    assert.equal(m.items[0].grams, 150);
    assert.deepEqual(m.history.map((e: any) => e.id), ['mh-ok-1']);
    assert.equal(m.history[0].actorRole, 'trainee');
  });

  it('garbage numbers are bounded and a forged coach event is dropped even when the client adds its own event', async () => {
    const res = await save(
      'm-bad',
      {
        mealSlotId: 'm-bad',
        items: [item('a', { grams: 1e9, macros: { calories: 9e9, protein: 1, carbs: 1, fat: 1 } }), null],
        updatedAt: '10:00',
        history: [
          ev('mh-bad-1'),
          ev('mh-forged', { kind: 'coach_edit', actorRole: 'coach', actorName: 'המאמן' }),
          ev('mh-ai', { kind: 'ai_analyze' }),
        ],
      },
      'k2'
    );
    assert.equal(res.status, 200);
    const m = await meal('m-bad');
    assert.equal(m.items.length, 1, 'null item removed');
    assert.equal(m.items[0].grams, MAX_ITEM_GRAMS);
    assert.equal(m.items[0].macros.calories, MAX_ITEM_KCAL);
    assert.deepEqual(m.history.map((e: any) => e.id), ['mh-bad-1']);
  });

  it('a forged head event is dropped and the server records its own event for the change', async () => {
    const res = await save(
      'm-head',
      { mealSlotId: 'm-head', items: [item('a')], updatedAt: '10:00', history: [ev('mh-forged-head', { kind: 'coach_feedback', actorRole: 'coach' })] },
      'k3'
    );
    assert.equal(res.status, 200);
    const m = await meal('m-head');
    assert.ok(m.history?.length === 1, 'server added its own manual_add event');
    assert.equal(m.history[0].kind, 'manual_add');
    assert.equal(m.history[0].actorRole, 'trainee');
    assert.notEqual(m.history[0].id, 'mh-forged-head');
  });
});
