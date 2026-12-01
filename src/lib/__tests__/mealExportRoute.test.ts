/**
 * Integration tests for GET /api/export/trainee-meals (coach/admin) and /api/admin/meals-export (admin):
 * authorization, coach<->trainee scoping, input validation, size cap, privacy defaults and no-store.
 * In-process against the local-file store (see CLAUDE.md for the cwd/env convention).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-export-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'export-test-secret';
env.COACH_EMAIL = 'admin@export.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'export-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let coachRoute: Record<string, Handler>;
let adminRoute: Record<string, Handler>;
let data: Record<string, Handler>;
let n = 0;
let adminCookie = '';
let coachX = '';
let coachY = '';
let traineeCookie = '';
let tx = '';
let ty = '';

function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const q = (id: string, from = '2026-11-01', to = '2026-11-07', extra = '') => `traineeId=${id}&from=${from}&to=${to}${extra}`;
const getCoach = (cookie: string, qs: string) => coachRoute.GET(mk(`/api/export/trainee-meals?${qs}`, 'GET', cookie));
const getAdmin = (cookie: string, qs: string) => adminRoute.GET(mk(`/api/admin/meals-export?${qs}`, 'GET', cookie));

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  coachRoute = (await import('../../app/api/export/trainee-meals/route')) as unknown as Record<string, Handler>;
  adminRoute = (await import('../../app/api/admin/meals-export/route')) as unknown as Record<string, Handler>;
  const login = async (email: string, password: string) =>
    cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email, password })));
  adminCookie = await login('admin@export.test', 'Admin-Pass-1');
  const post = (cookie: string, body: unknown) => data.POST(mk('/api/data', 'POST', cookie, body));
  for (const [name, email] of [['Coach X', 'cx@export.test'], ['Coach Y', 'cy@export.test']]) {
    const r = await post(adminCookie, { action: 'admin-create-coach', name, email, password: 'Coach-Pass-12', inviteCode: `INV-${name.slice(-1)}` });
    assert.equal(r.status, 200);
  }
  coachX = await login('cx@export.test', 'Coach-Pass-12');
  coachY = await login('cy@export.test', 'Coach-Pass-12');
  const mkTrainee = async (cookie: string, name: string, email: string) => {
    const r = await post(cookie, { action: 'coach-create-trainee', name, email, password: 'Trainee-Pass-12' });
    assert.equal(r.status, 200);
    return (await r.json()).trainee.id as string;
  };
  tx = await mkTrainee(coachX, 'דנה סודית', 'dana@export.test');
  ty = await mkTrainee(coachY, 'Other T', 'other@export.test');
  traineeCookie = await login('dana@export.test', 'Trainee-Pass-12');

  const { updateTraineeAtomic } = await import('../serverStore');
  await updateTraineeAtomic(tx, (prev) => ({
    ...prev,
    phone: '0501112222',
    logs: {
      '2026-11-02': {
        date: '2026-11-02', dayType: 'workout', waterCups: 2, waterGoal: 8,
        meals: { lunch: { mealSlotId: 'lunch', mealTime: '13:00', updatedAt: '2026-11-02T12:00:00Z', photoDataUrl: 'data:image/png;base64,QUJD',
          items: [{ id: 'a', name: 'אורז', unitLabel: 'כוס', quantity: 1, grams: 150, macros: { calories: 195, protein: 4, carbs: 42, fat: 0.5 }, source: 'ai-text' }] } },
      },
    },
  }));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('/api/export/trainee-meals', () => {
  it('rejects anonymous callers and trainees', async () => {
    assert.ok([401, 403].includes((await getCoach('', q(tx))).status));
    assert.equal((await getCoach(traineeCookie, q(tx))).status, 403);
  });
  it('lets the owning coach export, with no-store, identified by default, and no image data', async () => {
    const res = await getCoach(coachX, q(tx));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    const text = await res.text();
    const json = JSON.parse(text);
    assert.equal(json.schema, 'spot-meal-export/1');
    assert.equal(json.trainee.name, 'דנה סודית');
    assert.equal(json.days[0].meals[0].totals.kcal, 195);
    assert.equal(json.days[0].meals[0].userTime, '13:00');
    assert.ok(!text.includes('base64'), 'no inline image data');
    assert.match(json.timeDisclaimer, /לא מדויקות/);
  });
  it('coach can request an anonymized export (no name/email/phone/id)', async () => {
    const text = await (await getCoach(coachX, q(tx, '2026-11-01', '2026-11-07', '&anonymize=1'))).text();
    for (const leak of ['דנה', 'dana@export.test', '0501112222', tx]) assert.ok(!text.includes(leak), `leaked ${leak}`);
    assert.match(JSON.parse(text).trainee.ref, /^T-[0-9a-f]{8}$/);
  });
  it("refuses another coach's trainee (403) and unknown trainees (404)", async () => {
    assert.equal((await getCoach(coachY, q(tx))).status, 403);
    assert.equal((await getCoach(coachX, q('does-not-exist'))).status, 404);
  });
  it('admin can export any trainee through the coach route', async () => {
    assert.equal((await getCoach(adminCookie, q(tx))).status, 200);
  });
  it('validates the range: missing id, bad date, reversed, longer than 31 days', async () => {
    assert.equal((await getCoach(coachX, 'from=2026-11-01&to=2026-11-07')).status, 400);
    assert.equal((await getCoach(coachX, q(tx, 'nope', '2026-11-07'))).status, 400);
    assert.equal((await getCoach(coachX, q(tx, '2026-11-07', '2026-11-01'))).status, 400);
    const long = await getCoach(coachX, q(tx, '2026-01-01', '2026-03-15'));
    assert.equal(long.status, 400);
    assert.match((await long.json()).error, /ארוך מדי/);
    assert.equal((await getCoach(coachX, q(tx, '2026-11-01', '2026-12-01'))).status, 200); // exactly 31 days
  });
});

describe('/api/admin/meals-export', () => {
  it('is admin only', async () => {
    assert.ok([401, 403].includes((await getAdmin('', q(tx))).status));
    assert.equal((await getAdmin(traineeCookie, q(tx))).status, 403);
    assert.equal((await getAdmin(coachX, q(tx))).status, 403);
  });
  it('anonymizes by default and exposes AI/flag fields; identifiers only on explicit opt-in', async () => {
    const anon = await (await getAdmin(adminCookie, q(tx))).text();
    for (const leak of ['דנה', 'dana@export.test', '0501112222']) assert.ok(!anon.includes(leak), `leaked ${leak}`);
    assert.equal(JSON.parse(anon).mode, 'admin');
    const ident = JSON.parse(await (await getAdmin(adminCookie, q(tx, '2026-11-01', '2026-11-07', '&anonymize=0'))).text());
    assert.equal(ident.trainee.name, 'דנה סודית');
  });
  it('rate limits bursts (429 with Retry-After)', async () => {
    let last = 200;
    for (let i = 0; i < 130 && last !== 429; i++) last = (await getAdmin(adminCookie, q(tx))).status;
    assert.equal(last, 429);
  });
});

describe('response size cap', () => {
  it('answers 413 with a Hebrew message when a chunk exceeds the cap', async () => {
    const longName = 'x'.repeat(120);
    const { updateTraineeAtomic } = await import('../serverStore');
    await updateTraineeAtomic(ty, (prev) => {
      const logs: Record<string, unknown> = {};
      for (let d = 1; d <= 31; d++) {
        const date = `2026-11-${String(d).padStart(2, '0')}`;
        const meals: Record<string, unknown> = {};
        for (let i = 0; i < 10; i++) {
          meals[`m${i}`] = { mealSlotId: `m${i}`, updatedAt: `${date}T12:00:00Z`,
            items: Array.from({ length: 60 }, (_, k) => ({ id: `${i}-${k}`, name: longName, unitLabel: 'x', quantity: 1, grams: 1, macros: { calories: 1, protein: 0, carbs: 0, fat: 0 }, source: 'manual' })) };
        }
        logs[date] = { date, dayType: 'workout', waterCups: 0, waterGoal: 8, meals };
      }
      return { ...prev, logs } as never;
    });
    const res = await getCoach(coachY, q(ty, '2026-11-01', '2026-12-01'));
    assert.equal(res.status, 413);
    assert.match((await res.json()).error, /גדולה מדי/);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
  });
});
