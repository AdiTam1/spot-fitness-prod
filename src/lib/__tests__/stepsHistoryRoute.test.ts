/**
 * GET /api/steps/history: access control (trainee / owning coach / foreign coach / admin), input bounds,
 * payload size (FOT), rate limit, and that it is read-only.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { buildCardioLog } from '../cardio';
import { decodeStepsHistory } from '../stepsHistory';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-steps-hist-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'steps-hist-secret';
env.COACH_EMAIL = 'admin@steps.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'steps-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let route: Record<string, Handler>;
let n = 0;
let adminCookie = '', coachX = '', coachY = '', traineeX = '', traineeY = '';
let idX = '', idY = '';
let today = '';
let addDays: (iso: string, d: number) => string;

const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.18.${Math.floor(n / 250) % 250}.${(n++ % 250) + 1}`, cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const get = (cookie: string, qs = '') => route.GET(mk(`/api/steps/history${qs ? `?${qs}` : ''}`, 'GET', cookie));
const post = (cookie: string, body: unknown) => data.POST(mk('/api/data', 'POST', cookie, body));

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  route = (await import('../../app/api/steps/history/route')) as unknown as Record<string, Handler>;
  const { getTodayIso } = await import('../../data/israeliFoodCatalog');
  ({ addDaysIso: addDays } = await import('../dateUtils'));
  today = getTodayIso();
  const login = async (email: string, password: string) => cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email, password })));
  adminCookie = await login('admin@steps.test', 'Admin-Pass-1');
  for (const [name, email, code] of [['Coach X', 'cx@steps.test', 'INV-X'], ['Coach Y', 'cy@steps.test', 'INV-Y']]) {
    assert.equal((await post(adminCookie, { action: 'admin-create-coach', name, email, password: 'Coach-Pass-12', inviteCode: code })).status, 200);
  }
  coachX = await login('cx@steps.test', 'Coach-Pass-12');
  coachY = await login('cy@steps.test', 'Coach-Pass-12');
  const mkTrainee = async (cookie: string, name: string, email: string) => {
    const r = await post(cookie, { action: 'coach-create-trainee', name, email, password: 'Trainee-Pass-12' });
    assert.equal(r.status, 200);
    return (await r.json()).trainee.id as string;
  };
  idX = await mkTrainee(coachX, 'Trainee X', 'tx@steps.test');
  idY = await mkTrainee(coachY, 'Trainee Y', 'ty@steps.test');
  traineeX = await login('tx@steps.test', 'Trainee-Pass-12');
  traineeY = await login('ty@steps.test', 'Trainee-Pass-12');

  // Seed directly (the trainee API only exposes a 14-day window): 100 days of steps, walks every 3rd day.
  const { updateTraineeAtomic } = await import('../serverStore');
  const logs: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) {
    const date = addDays(today, -i);
    logs[date] = {
      date, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {},
      steps: 4000 + i * 50,
      stepsSource: 'manual',
      ...(i % 3 === 0 ? { cardioLog: buildCardioLog([{ id: 'a', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3.2 }, { id: 'b', intensity: 'slow-run', durationMinutes: 20 }]) } : {}),
    };
  }
  await updateTraineeAtomic(idX, (t) => ({ ...t, logs: { ...t.logs, ...logs } as never }));
  await updateTraineeAtomic(idY, (t) => ({ ...t, logs: { [today]: { date: today, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {}, steps: 777 } } as never }));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('GET /api/steps/history', () => {
  it('rejects anonymous callers', async () => {
    assert.ok([401, 403].includes((await get('')).status));
  });

  it('a trainee gets their OWN compact history, including days older than the 14-day window', async () => {
    const res = await get(traineeX, 'days=60');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/, 'per-user data on a shared URL must never be HTTP-cached');
    const json = await res.json();
    assert.deepEqual(Object.keys(json).sort(), ['days', 'from', 'to'], 'no other fields leak');
    assert.equal(json.to, today);
    assert.equal(json.from, addDays(today, -59));
    assert.equal(json.days.length, 60);
    const dates = json.days.map((d: [string]) => d[0]);
    assert.deepEqual(dates, [...dates].sort(), 'oldest first');
    const old = json.days.find((d: [string]) => d[0] === addDays(today, -45));
    assert.equal(old[1], 4000 + 45 * 50);
    const decoded = decodeStepsHistory(json);
    assert.equal(decoded.get(today)!.sessions.length, 2, 'today (i=0) has the two walks');
    assert.equal(decoded.get(addDays(today, -1))!.sessions.length, 0);
    assert.equal(decoded.get(today)!.km, 3.2);
  });

  it('days defaults to 30 when absent, and is clamped to 1..92', async () => {
    const len = async (qs: string) => (await (await get(traineeX, qs)).json()).days.length;
    assert.equal(await len(''), 30);
    assert.equal(await len('days=abc'), 30);
    assert.equal(await len('days=0'), 1);
    assert.equal(await len('days=-4'), 1);
    assert.equal(await len('days=9999'), 92);
    const j = await (await get(traineeX, 'days=9999')).json();
    assert.equal(j.from, addDays(today, -91));
  });

  it('92 fully populated days stay small (FOT): well under 8 KB', async () => {
    const text = await (await get(traineeX, 'days=92')).text();
    assert.ok(text.length < 8000, `payload ${text.length} B`);
    assert.equal(JSON.parse(text).days.length, 92);
  });

  it('a trainee cannot read another trainee, even by passing their id; their own id is fine', async () => {
    assert.equal((await get(traineeX, `traineeId=${idY}`)).status, 403);
    const own = await get(traineeX, `traineeId=${idX}&days=3`);
    assert.equal(own.status, 200);
    const text = await (await get(traineeX, 'days=3')).text();
    assert.ok(!text.includes('777'), "Y's steps must not appear in X's response");
  });

  it('a coach/admin must name a trainee; the owning coach and the admin can read, a foreign coach cannot', async () => {
    assert.equal((await get(coachX, 'days=5')).status, 400);
    assert.equal((await get(adminCookie, 'days=5')).status, 400);
    const okCoach = await get(coachX, `traineeId=${idX}&days=5`);
    assert.equal(okCoach.status, 200);
    assert.equal((await okCoach.json()).days.length, 5);
    assert.equal((await get(adminCookie, `traineeId=${idX}&days=5`)).status, 200);
    assert.equal((await get(coachY, `traineeId=${idX}&days=5`)).status, 403, 'coach Y does not own trainee X');
    assert.equal((await get(coachY, `traineeId=${idY}&days=5`)).status, 200);
    // a coach cannot tell "does not exist" from "not yours"; the admin still gets a real 404
    assert.equal((await get(coachX, 'traineeId=does-not-exist')).status, 403);
    assert.equal((await get(adminCookie, 'traineeId=does-not-exist')).status, 404);
  });

  it('is read-only: repeated reads do not change the stored data', async () => {
    const { getSingleTraineeFromServer } = await import('../serverStore');
    const before = JSON.stringify((await getSingleTraineeFromServer(idX))?.logs);
    for (let i = 0; i < 5; i++) await get(traineeX, 'days=92');
    assert.equal(JSON.stringify((await getSingleTraineeFromServer(idX))?.logs), before);
  });

  it('rate limits a burst (30/min per user) with 429 + Retry-After', async () => {
    let limited: Response | null = null;
    for (let i = 0; i < 40 && !limited; i++) {
      const r = await get(traineeY, 'days=1');
      if (r.status === 429) limited = r;
    }
    assert.ok(limited, 'expected a 429 within 40 rapid calls');
    assert.ok(Number(limited!.headers.get('retry-after')) > 0);
    // other users are unaffected
    assert.equal((await get(traineeX, 'days=1')).status, 200);
  });
});
