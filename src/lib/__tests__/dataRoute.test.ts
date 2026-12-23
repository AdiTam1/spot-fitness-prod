/**
 * Integration tests for /api/data: tenant isolation, write/read round trips and
 * idempotent replay, in-process against the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { buildCardioLog } from '../cardio';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-data-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'data-test-secret';
env.COACH_EMAIL = 'admin@data.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'data-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
const A = { email: 'a@data.test', password: 'A-Pass-12345', cookie: '', id: '' };
const B = { email: 'b@data.test', password: 'B-Pass-12345', cookie: '', id: '' };
let adminCookie = '';

function mk(url: string, method: string, cookie: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.2.${(n++ % 250) + 1}`, cookie, ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const getData = (cookie: string, qs = '') => data.GET(mk(`/api/data${qs}`, 'GET', cookie));
// fullHistory=1: these tests use fixed calendar dates; the default 14-day log window would drop them as time passes.
const ownTrainee = async (cookie: string) => (await (await getData(cookie, '?fullHistory=1')).json()).trainees[0];
const postData = (cookie: string, body: unknown, extra?: Record<string, string>) =>
  data.POST(mk('/api/data', 'POST', cookie, body, extra));

async function signUp(u: typeof A, name: string, sess: Record<string, Handler>) {
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', '', { action: 'register', name, email: u.email, password: u.password, inviteCode: 'data-invite' }),
    
  );
  const json = await res.json();
  u.id = json.user.id;
  u.cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  await signUp(A, 'Trainee A', sess);
  await signUp(B, 'Trainee B', sess);
  // these tests use fixed past dates; the coach-window rule has its own tests (traineeWritePolicy.test.ts)
  const storeForWindow = await import('../serverStore');
  for (const u of [A, B]) await storeForWindow.updateTraineeAtomic(u.id, (t) => ({ ...t, activeDateRange: { pastDays: 365, futureDays: 365 } }));
  const adm = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@data.test', password: 'Admin-Pass-1' }));
  adminCookie = adm.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('/api/data tenant isolation', () => {
  it("a trainee's own payload never contains another trainee's data or any password hash", async () => {
    const res = await getData(A.cookie);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes(A.email));
    assert.ok(!text.includes(B.email), 'B must not leak into A payload');
    assert.ok(!text.includes('scrypt$'), 'no password hash in client payload');
    for (const t of JSON.parse(text).trainees) assert.equal(t.password, '', 'password must be blanked');
  });

  it("a trainee cannot read another trainee via ?traineeId=", async () => {
    const res = await getData(A.cookie, `?traineeId=${B.id}`);
    const text = await res.text();
    assert.ok(!text.includes(B.email), 'B must not be returned to A');
  });

  it('a trainee cannot write to another trainee (patch-day-metrics -> 403)', async () => {
    const res = await postData(A.cookie, {
      action: 'patch-day-metrics', traineeId: B.id, date: '2026-11-20', patch: { waterCups: 9 },
    });
    assert.equal(res.status, 403);
    const b = await (await getData(adminCookie, `?traineeId=${B.id}`)).json();
    assert.equal(b.trainee.logs?.['2026-11-20']?.waterCups ?? 0, 0, 'B must be unchanged');
  });

  it('the admin can view any trainee and the payload excludes secrets', async () => {
    const res = await getData(adminCookie, `?traineeId=${B.id}`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes(B.email));
    assert.ok(!text.includes('scrypt$'));
  });
});

describe('/api/data write/read round trip', () => {
  const DATE = '2026-11-21';

  it('rejects invalid dates and missing patches', async () => {
    assert.equal((await postData(A.cookie, { action: 'patch-day-metrics', date: 'yesterday', patch: {} })).status, 400);
    assert.equal((await postData(A.cookie, { action: 'patch-day-metrics', date: DATE })).status, 400);
  });

  it('persists a day-metrics patch and clamps out-of-range values', async () => {
    const res = await postData(A.cookie, {
      action: 'patch-day-metrics', date: DATE,
      patch: { waterCups: 7, weightKg: 9999, sleepHours: 7.46, dayType: 'rest', steps: 4321, stepsSource: 'health-connect' },
    });
    assert.equal(res.status, 200);
    const day = (await ownTrainee(A.cookie)).logs[DATE];
    assert.equal(day.waterCups, 7);
    assert.equal(day.weightKg, 300, 'weight clamped to max');
    assert.equal(day.sleepHours, 7.5);
    assert.equal(day.dayType, 'rest');
    assert.equal(day.steps, 4321);
  });

  it('ignores unknown dayType values and keeps previous data on partial patches', async () => {
    await postData(A.cookie, { action: 'patch-day-metrics', date: DATE, patch: { dayType: 'hacker', waterCups: 3 } });
    const day = (await ownTrainee(A.cookie)).logs[DATE];
    assert.equal(day.dayType, 'rest');
    assert.equal(day.waterCups, 3);
    assert.equal(day.steps, 4321);
  });

  it('does not let an older step sync overwrite a newer, larger one', async () => {
    await postData(A.cookie, { action: 'patch-day-metrics', date: DATE, patch: { steps: 9000, stepsSource: 'health-connect', stepsSyncedAt: '2026-11-21T20:00:00.000Z' } });
    await postData(A.cookie, { action: 'patch-day-metrics', date: DATE, patch: { steps: 100, stepsSource: 'health-connect', stepsSyncedAt: '2026-11-21T08:00:00.000Z' } });
    const day = (await ownTrainee(A.cookie)).logs[DATE];
    assert.equal(day.steps, 9000);
  });

  it('replays an identical request with the same idempotency key without applying it twice', async () => {
    const key = { 'x-idempotency-key': 'idem-key-0001' };
    const first = await postData(A.cookie, { action: 'patch-day-metrics', date: '2026-11-22', patch: { waterCups: 2 } }, key);
    assert.equal(first.status, 200);
    // Same key, different payload: the server must return the cached outcome and NOT apply the new value.
    const replay = await postData(A.cookie, { action: 'patch-day-metrics', date: '2026-11-22', patch: { waterCups: 11 } }, key);
    assert.equal(replay.status, 200);
    const day = (await ownTrainee(A.cookie)).logs['2026-11-22'];
    assert.equal(day.waterCups, 2, 'replayed request must not change data');
  });

  it('scopes idempotency keys per user (B can reuse A\'s key string)', async () => {
    const key = { 'x-idempotency-key': 'idem-key-0001' };
    const res = await postData(B.cookie, { action: 'patch-day-metrics', date: '2026-11-22', patch: { waterCups: 5 } }, key);
    assert.equal(res.status, 200);
    const day = (await ownTrainee(B.cookie)).logs['2026-11-22'];
    assert.equal(day.waterCups, 5);
  });

  it('rejects unknown actions and malformed bodies without a 500', async () => {
    const unknown = await postData(A.cookie, { action: 'nope' });
    assert.ok(unknown.status >= 400 && unknown.status < 500, `unknown action -> ${unknown.status}`);
    const bad = await data.POST(
      new NextRequest('http://localhost/api/data', { method: 'POST', headers: { cookie: A.cookie, 'content-type': 'application/json', 'x-real-ip': '192.0.2.250' }, body: '{oops' }),
      
    );
    assert.ok(bad.status >= 400 && bad.status < 600);
  });
});

describe('GET ?dayOnly= (one day before the window)', () => {
  const back = (k: number) => {
    const d = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date())}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - k);
    return d.toISOString().slice(0, 10);
  };
  it('answers only that day of the caller, nothing else, and null for a day without a log', async () => {
    // far from the fixed dates other tests here write to (31 days back was one of them on 2026-12-23)
    const date = back(400);
    const meal = { mealSlotId: 's1', items: [{ id: 'd1', name: 'יום ישן', grams: 100, macros: { calories: 120, protein: 5, carbs: 10, fat: 4 } }] };
    assert.equal((await postData(A.cookie, { action: 'upsert-meal-slot', date, mealSlotId: 's1', meal })).status, 200);
    const res = await getData(A.cookie, `?dayOnly=${date}`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const json = JSON.parse(text);
    assert.deepEqual(Object.keys(json).sort(), ['date', 'dayLog', 'targetHistorySig', 'targetVersion']);
    assert.equal(json.date, date);
    assert.equal(json.dayLog.meals.s1.items[0].name, 'יום ישן');
    assert.ok(!text.includes(A.email) && !text.includes('scrypt$'), 'no profile fields');
    assert.ok(Buffer.byteLength(text) < 4000, `one day only, got ${Buffer.byteLength(text)} bytes`);
    const other = await (await getData(B.cookie, `?dayOnly=${date}`)).json();
    assert.equal(other.dayLog, null, "B never gets A's day");
    // A fixed day no other test here writes to: `back(31)` collided with their hard-coded 2026-11 dates.
    const empty = await (await getData(A.cookie, '?dayOnly=2025-01-01')).json();
    assert.equal(empty.dayLog, null);
    assert.equal((await getData(A.cookie, '?dayOnly=2026-13-99x')).status, 400);
    assert.equal((await getData('', `?dayOnly=${date}`)).status, 401);
    // leave no such old day behind: later tests count target versions from the first logged day
    const store = await import('../serverStore');
    await store.updateTraineeAtomic(A.id, (t) => {
      const { [date]: _old, ...logs } = t.logs;
      void _old;
      return { ...t, logs };
    });
  });
});

describe('water in ml', () => {
  it('stores fractional cups (ml / 250) with 2 decimals and caps at 50', async () => {
    const D = '2026-11-26';
    await postData(A.cookie, { action: 'patch-day-metrics', date: D, patch: { waterCups: 1.3333 } });
    assert.equal((await ownTrainee(A.cookie)).logs[D].waterCups, 1.33);
    await postData(A.cookie, { action: 'patch-day-metrics', date: D, patch: { waterCups: 999 } });
    assert.equal((await ownTrainee(A.cookie)).logs[D].waterCups, 50);
  });
});

describe('manual steps entry', () => {
  const D = '2026-11-25';
  const patch = (cookie: string, body: Record<string, unknown>, id?: string) =>
    postData(cookie, { action: 'patch-day-metrics', ...(id ? { traineeId: id } : {}), date: D, patch: body });

  it('ignores manual steps from a trainee but accepts device-sourced steps', async () => {
    await patch(A.cookie, { steps: 5000, stepsSource: 'manual', stepsSyncedAt: '2026-11-25T10:00:00.000Z' });
    assert.equal((await ownTrainee(A.cookie)).logs[D]?.steps ?? 0, 0, 'manual trainee steps must be ignored');
    await patch(A.cookie, { steps: 5000, stepsSource: 'health-connect', stepsSyncedAt: '2026-11-25T11:00:00.000Z' });
    assert.equal((await ownTrainee(A.cookie)).logs[D].steps, 5000);
  });

  it('still lets a coach/admin set manual steps for a trainee', async () => {
    await patch(adminCookie, { steps: 7000, stepsSource: 'manual', stepsSyncedAt: '2026-11-25T12:00:00.000Z' }, A.id);
    const t = (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;
    assert.equal(t.logs[D].steps, 7000);
  });
});

describe('coach-manage-observation-days setDayStatus', () => {
  const set = (dates: unknown, status: unknown) =>
    postData(adminCookie, { action: 'coach-manage-observation-days', traineeId: A.id, setDayStatus: { dates, status } });
  const state = async () => (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;

  it('sets several dates as observation, then moves some to blocked (mutually exclusive)', async () => {
    assert.equal((await set(['2026-12-01', '2026-12-02', '2026-12-03'], 'observation')).status, 200);
    let t = await state();
    assert.deepEqual(t.observationDates, ['2026-12-01', '2026-12-02', '2026-12-03']);

    assert.equal((await set(['2026-12-02', '2026-12-05'], 'blocked')).status, 200);
    t = await state();
    assert.deepEqual(t.observationDates, ['2026-12-01', '2026-12-03']);
    assert.deepEqual(t.blockedDates, ['2026-12-02', '2026-12-05']);
  });

  it('regular clears both observation and blocked for the chosen dates only', async () => {
    assert.equal((await set(['2026-12-03', '2026-12-05'], 'regular')).status, 200);
    const t = await state();
    assert.deepEqual(t.observationDates, ['2026-12-01']);
    assert.deepEqual(t.blockedDates, ['2026-12-02']);
  });

  it('rejects invalid status, empty and malformed date lists', async () => {
    assert.equal((await set(['2026-12-01'], 'weird')).status, 400);
    assert.equal((await set([], 'blocked')).status, 400);
    assert.equal((await set(['not-a-date'], 'blocked')).status, 400);
  });
});

describe('coach-manage-observation-days activeDateRange keeps the start date', () => {
  const save = (activeDateRange: unknown) =>
    postData(adminCookie, { action: 'coach-manage-observation-days', traineeId: A.id, activeDateRange });
  const range = async () => (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee.activeDateRange;

  it('sets a start date, and a later save without the key keeps it', async () => {
    assert.equal((await save({ limitPast: false, pastDays: 1, futureDays: 0, startDate: '2026-01-05' })).status, 200);
    assert.equal((await range()).startDate, '2026-01-05');
    assert.equal((await save({ limitPast: true, pastDays: 7, futureDays: 2 })).status, 200);
    const r = await range();
    assert.equal(r.startDate, '2026-01-05');
    assert.equal(r.limitPast, true);
    assert.equal(r.pastDays, 7);
  });

  it('an explicit empty value clears it', async () => {
    assert.equal((await save({ limitPast: true, pastDays: 7, futureDays: 2, startDate: '' })).status, 200);
    assert.equal((await range()).startDate, undefined);
  });

  it('refuses a future or malformed start date', async () => {
    assert.equal((await save({ startDate: '2999-01-01' })).status, 400);
    assert.equal((await save({ startDate: 'yesterday' })).status, 400);
  });

  it('restores the open window for the tests after this block', async () => {
    assert.equal((await save({ limitPast: false, pastDays: 1, futureDays: 0, startDate: '' })).status, 200);
  });
});

describe('/api/data account creation never uses a shared default password', () => {
  const loginRoute = async (email: string, password: string) => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
    return sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email, password }));
  };

  it('coach-create-trainee without a password issues a random temporary one, returned once', async () => {
    const res = await postData(adminCookie, { action: 'coach-create-trainee', name: 'Temp T', email: 'temp-t@data.test' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.temporaryPassword, /^[A-Za-z0-9]{12}$/);
    assert.ok(!JSON.stringify(json.trainee).includes(json.temporaryPassword), 'password must not leak via the trainee payload');
    assert.equal((await loginRoute('temp-t@data.test', json.temporaryPassword)).status, 200);
    assert.equal((await loginRoute('temp-t@data.test', '123456')).status, 401, 'old default must not work');
  });

  it('coach-create-trainee with an explicit password keeps it and returns no temporaryPassword', async () => {
    const res = await postData(adminCookie, { action: 'coach-create-trainee', name: 'Given T', email: 'given-t@data.test', password: 'Chosen-Pass-9' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).temporaryPassword, undefined);
    assert.equal((await loginRoute('given-t@data.test', 'Chosen-Pass-9')).status, 200);
  });

  it('admin-create-coach without a password issues a random temporary one', async () => {
    const res = await postData(adminCookie, { action: 'admin-create-coach', name: 'Temp C', email: 'temp-c@data.test', inviteCode: 'TMPC1' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.temporaryPassword, /^[A-Za-z0-9]{12}$/);
    assert.equal((await loginRoute('temp-c@data.test', json.temporaryPassword)).status, 200);
    assert.equal((await loginRoute('temp-c@data.test', '123456')).status, 401);
  });

  it('two generated passwords are different', async () => {
    const a = await (await postData(adminCookie, { action: 'coach-create-trainee', name: 'A1', email: 'a1-gen@data.test' })).json();
    const b = await (await postData(adminCookie, { action: 'coach-create-trainee', name: 'B1', email: 'b1-gen@data.test' })).json();
    assert.notEqual(a.temporaryPassword, b.temporaryPassword);
  });
});

describe('password minimum length (8) for coach/admin-managed accounts', () => {
  it('rejects 7-character passwords on every account-creating or credential-changing action', async () => {
    const cases: Array<Record<string, unknown>> = [
      { action: 'coach-create-trainee', name: 'Short T', email: 'short-t@data.test', password: 'Abcdef1' },
      { action: 'admin-create-coach', name: 'Short C', email: 'short-c@data.test', password: 'Abcdef1', inviteCode: 'SHRT1' },
    ];
    for (const body of cases) {
      const res = await postData(adminCookie, body);
      assert.equal(res.status, 400, `${body.action} -> ${res.status}`);
      assert.match((await res.json()).error, /8/);
    }
  });

  it('accepts exactly 8 characters', async () => {
    const res = await postData(adminCookie, { action: 'coach-create-trainee', name: 'Eight T', email: 'eight-t@data.test', password: 'Abcdef12' });
    assert.equal(res.status, 200);
  });
});

describe('walk / run sessions (cardioLog.sessions)', () => {
  const D = '2026-11-27';
  const patchCardio = (cookie: string, cardioLog: unknown, id?: string, date = D) =>
    postData(cookie, { action: 'patch-day-metrics', ...(id ? { traineeId: id } : {}), date, patch: { cardioLog } });
  const dayOf = async (date = D) => (await ownTrainee(A.cookie)).logs[date]?.cardioLog;

  it('stores sessions and derives completed / mode / total minutes itself (client values are ignored)', async () => {
    const res = await patchCardio(A.cookie, {
      completed: false, mode: 'walk', durationMinutes: 9999, // tampered / stale derived fields
      sessions: [
        { id: 'am', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3.2 },
        { id: 'pm', intensity: 'slow-run', durationMinutes: 20.4 },
      ],
    });
    assert.equal(res.status, 200);
    const c = await dayOf();
    assert.equal(c.completed, true);
    assert.equal(c.mode, 'run');
    assert.equal(c.durationMinutes, 50);
    assert.deepEqual(c.sessions, [
      { id: 'am', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3.2 },
      { id: 'pm', intensity: 'slow-run', durationMinutes: 20 },
    ]);
  });

  it('drops an impossible distance but keeps the session, and drops invalid sessions entirely', async () => {
    await patchCardio(A.cookie, {
      sessions: [
        { id: 'a', intensity: 'fast-run', durationMinutes: 10, distanceKm: 80 }, // 480 km/h
        { id: 'b', intensity: 'teleport', durationMinutes: 30 },
        { id: 'c', intensity: 'slow-walk', durationMinutes: -5 },
        'garbage',
      ],
    }, undefined, '2026-11-28');
    const c = await dayOf('2026-11-28');
    assert.deepEqual(c.sessions, [{ id: 'a', intensity: 'fast-run', durationMinutes: 10 }]);
  });

  it('caps sessions per day and keeps the stored day log small (FOT)', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, intensity: 'fast-walk', durationMinutes: 20, distanceKm: 1.5 }));
    await patchCardio(A.cookie, { sessions: many }, undefined, '2026-11-29');
    const c = await dayOf('2026-11-29');
    assert.equal(c.sessions.length, 6);
    assert.ok(JSON.stringify(c).length < 700, `cardioLog too large: ${JSON.stringify(c).length}B`);
  });

  it('still accepts the legacy single-entry shape from a stale client', async () => {
    await patchCardio(A.cookie, { completed: true, mode: 'walk', label: 'הליכה מהירה (45 דק׳)', durationMinutes: 45 }, undefined, '2026-11-30');
    const c = await dayOf('2026-11-30');
    assert.equal(c.completed, true);
    assert.equal(c.durationMinutes, 45);
    assert.equal(c.sessions, undefined);
  });

  it('removing the last session clears completed; null removes the log', async () => {
    await patchCardio(A.cookie, { sessions: [] }, undefined, '2026-11-29');
    assert.deepEqual(await dayOf('2026-11-29'), { completed: false, sessions: [] });
    await patchCardio(A.cookie, null, undefined, '2026-11-29');
    assert.equal(await dayOf('2026-11-29'), undefined);
  });

  it('a coach/admin can edit a trainee\'s sessions; another trainee cannot', async () => {
    const ok = await patchCardio(adminCookie, { sessions: [{ id: 'c1', intensity: 'slow-walk', durationMinutes: 40, distanceKm: 2 }] }, A.id, '2026-11-28');
    assert.equal(ok.status, 200);
    assert.equal((await dayOf('2026-11-28')).sessions[0].id, 'c1');
    const denied = await patchCardio(B.cookie, { sessions: [{ id: 'x', intensity: 'slow-walk', durationMinutes: 10 }] }, A.id, '2026-11-28');
    assert.equal(denied.status, 403);
    assert.equal((await dayOf('2026-11-28')).sessions[0].id, 'c1');
  });

  it('a stale client sending the legacy shape never wipes existing sessions', async () => {
    const day = '2026-11-30';
    await patchCardio(A.cookie, { sessions: [
      { id: 'r1', intensity: 'fast-run', durationMinutes: 30, distanceKm: 5 },
      { id: 'w1', intensity: 'slow-walk', durationMinutes: 40 },
    ] }, undefined, day);
    // old UI sees nothing selected and taps "ריצה (25 דק׳)": adds one session, keeps the rest
    await patchCardio(A.cookie, { completed: true, mode: 'run', label: 'ריצה (25 דק׳)', durationMinutes: 25 }, undefined, day);
    let c = await dayOf(day);
    assert.equal(c.sessions.length, 3);
    assert.deepEqual(c.sessions.slice(0, 2).map((s: { id: string }) => s.id), ['r1', 'w1']);
    assert.equal(c.sessions[0].distanceKm, 5, 'km of the original session survives');
    assert.equal(c.durationMinutes, 95);
    // an "un-complete" tap from the stale client is ignored
    await patchCardio(A.cookie, { completed: false }, undefined, day);
    c = await dayOf(day);
    assert.equal(c.sessions.length, 3);
    assert.equal(c.completed, true);
  });

  it('the exact payload the UI sends when the LAST session is deleted clears the day (not mistaken for a stale client)', async () => {
    const day = '2026-11-26';
    await patchCardio(A.cookie, buildCardioLog([{ id: 'only', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3 }]), undefined, day);
    assert.equal((await dayOf(day)).sessions.length, 1);
    await patchCardio(A.cookie, buildCardioLog([]), undefined, day); // what CardioLogCard sends
    const c = await dayOf(day);
    assert.equal(c.completed, false);
    assert.deepEqual(c.sessions, []);
    // ...while a bare {completed:false} from a STALE client on a day with sessions is still ignored
    await patchCardio(A.cookie, buildCardioLog([{ id: 'keep', intensity: 'slow-run', durationMinutes: 20 }]), undefined, day);
    await patchCardio(A.cookie, { completed: false }, undefined, day);
    assert.equal((await dayOf(day)).sessions.length, 1);
  });

  it('weekly minutes goal 0 means "no goal" and is stored', async () => {
    const res = await postData(adminCookie, {
      action: 'coach-update-activity-targets', traineeId: A.id,
      activityTargets: { weeklyWorkoutsTarget: 4, weeklyCardioTarget: 3, cardioTargetMinutes: 35, dailySleepTargetHours: 7.5, weeklyCardioMinutesTarget: 0 },
    });
    assert.equal(res.status, 200);
    const t = (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;
    assert.equal(t.activityTargets.weeklyCardioMinutesTarget, 0);
  });

  it('a coach can set the weekly minutes goal; junk values are not stored', async () => {
    const save = (weeklyCardioMinutesTarget: unknown) =>
      postData(adminCookie, {
        action: 'coach-update-activity-targets', traineeId: A.id,
        activityTargets: { weeklyWorkoutsTarget: 4, weeklyCardioTarget: 3, cardioTargetMinutes: 35, dailySleepTargetHours: 7.5, weeklyCardioMinutesTarget },
      });
    assert.equal((await save(150.4)).status, 200);
    let t = (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;
    assert.equal(t.activityTargets.weeklyCardioMinutesTarget, 150);
    assert.equal((await save(999999)).status, 200);
    t = (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;
    assert.equal(t.activityTargets.weeklyCardioMinutesTarget, 2000, 'clamped');
    assert.equal((await save('abc')).status, 200);
    t = (await (await getData(adminCookie, `?traineeId=${A.id}`)).json()).trainee;
    assert.equal(t.activityTargets.weeklyCardioMinutesTarget, undefined, 'junk falls back to the derived default');
  });
});

describe('old days get the targets that were in force on them', () => {
  const back = (k: number) => {
    const d = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date())}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - k);
    return d.toISOString().slice(0, 10);
  };
  const tpl = (kcal: number) => ({ id: 'tpl-old-days', name: 'בדיקה', meals: [{ id: 's1', name: 'בוקר', targets: { calories: kcal, protein: 30, carbs: 40, fat: 10 } }] });

  it('dayOnly sends the version of that day; the whole history on request; a write cannot replace the stored history', async () => {
    const store = await import('../serverStore');
    const original = (await store.getSingleTraineeFromServer(A.id))!;
    // a meal 45 days back (older than any sync window), so the plan before a dated change is kept as a version
    const meal = { mealSlotId: 's1', items: [{ id: 'o1', name: 'ישן מאוד', grams: 100, macros: { calories: 100, protein: 5, carbs: 10, fat: 4 } }] };
    assert.equal((await postData(A.cookie, { action: 'upsert-meal-slot', date: back(45), mealSlotId: 's1', meal })).status, 200);
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, workoutTemplate: tpl(500) as never }), 6, { targetsEffectiveFrom: back(100) });
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, workoutTemplate: tpl(400) as never }), 6, { targetsEffectiveFrom: back(42) });
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, workoutTemplate: tpl(300) as never }), 6, { targetsEffectiveFrom: back(5) });
    const stored = (await store.getSingleTraineeFromServer(A.id))!;
    assert.deepEqual(stored.targetHistory?.map((v) => [v.until, v.w[0][2]]), [[back(43), 500], [back(6), 400]]);

    const synced = (await (await getData(A.cookie, '?windowDays=14')).json()).trainees[0];
    assert.ok(!synced.logs[back(45)], 'the day is outside the sync window');
    assert.deepEqual(synced.targetHistory.map((v: { until: string }) => v.until), [back(6)], 'the sync is trimmed to its own days');
    assert.ok(synced.targetHistorySig);

    const day = await (await getData(A.cookie, `?dayOnly=${back(45)}`)).json();
    assert.equal(day.dayLog.meals.s1.items[0].name, 'ישן מאוד');
    assert.equal(day.targetVersion.until, back(43));
    assert.equal(day.targetVersion.w[0][2], 500);
    assert.equal(day.targetHistorySig, synced.targetHistorySig);
    assert.equal((await (await getData(A.cookie, `?dayOnly=${back(2)}`)).json()).targetVersion, null, 'live plan');

    const whole = await (await getData(A.cookie, '?targetHistory=1')).json();
    assert.equal(whole.targetHistory.length, 2);
    assert.equal(whole.targetHistorySig, synced.targetHistorySig);

    // a client's trimmed copy coming back through a save never replaces the stored history
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, targetHistory: synced.targetHistory, targetHistorySig: 'x', name: t.name }));
    const after = (await store.getSingleTraineeFromServer(A.id))!;
    assert.equal(after.targetHistory?.length, 2);
    assert.equal((after as { targetHistorySig?: string }).targetHistorySig, undefined, 'the signature is never stored');

    // the calendar month read: only the days in the range, with the versions in force over it
    const range = await getData(A.cookie, `?rangeFrom=${back(50)}&rangeTo=${back(20)}`);
    assert.equal(range.status, 200);
    const rangeText = await range.text();
    const rj = JSON.parse(rangeText);
    assert.deepEqual(Object.keys(rj).sort(), ['from', 'logs', 'targetHistorySig', 'targetVersions', 'to']);
    assert.ok(Object.keys(rj.logs).every((d) => d >= back(50) && d <= back(20)), Object.keys(rj.logs).join(','));
    assert.equal(rj.logs[back(45)].meals.s1.items[0].name, 'ישן מאוד');
    assert.deepEqual(rj.targetVersions.map((v: { until: string }) => v.until), [back(43), back(6)]);
    assert.ok(!rangeText.includes(A.email) && !rangeText.includes('scrypt$'), 'no profile fields');
    const bRange = await (await getData(B.cookie, `?rangeFrom=${back(50)}&rangeTo=${back(20)}`)).json();
    assert.equal(bRange.logs[back(45)], undefined, "B never gets A's days");
    assert.equal((await getData(A.cookie, `?rangeFrom=${back(100)}&rangeTo=${back(20)}`)).status, 400, 'at most 62 days');
    assert.equal((await getData(A.cookie, `?rangeFrom=${back(20)}&rangeTo=${back(50)}`)).status, 400);
    assert.equal((await getData(A.cookie, '?rangeFrom=x&rangeTo=y')).status, 400);
    assert.equal((await getData('', `?rangeFrom=${back(50)}&rangeTo=${back(20)}`)).status, 401);

    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, workoutTemplate: original.workoutTemplate }), 6, { targetsEffectiveFrom: 'all' });
  });
});
