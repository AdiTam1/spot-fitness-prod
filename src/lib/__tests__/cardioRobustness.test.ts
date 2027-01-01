/**
 * Robustness of the walk/run sessions feature: seeded fuzzing of the shared normalizer, junk payloads
 * through the real /api/data route, and concurrent writes to different fields of the same day.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  CARDIO_INTENSITIES,
  MAX_CARDIO_DAY_MINUTES,
  MAX_CARDIO_DISTANCE_KM,
  MAX_CARDIO_SESSIONS_PER_DAY,
  MAX_CARDIO_SESSION_MINUTES,
  MAX_CARDIO_SPEED_KMH,
  MIN_CARDIO_SPEED_KMH,
  buildCardioLog,
  cardioSpeedKmh,
  cardioTotalsForLogs,
  formatCardioSummary,
  getCardioSessions,
  getWeeklyCardioMinutesTarget,
  normalizeCardioSessions,
} from '../cardio';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-cardio-rb-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'cardio-rb-secret';
env.COACH_EMAIL = 'admin@rb.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'rb-invite';

// ---------------------------------------------------------------- seeded junk generator
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = prng(20261202);
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(R() * xs.length)];
const JUNK_NUMBERS: unknown[] = [NaN, Infinity, -Infinity, -1, 0, 0.4, 0.5, 1, 7.5, 29.99, 30, 599.6, 600, 601, 1e9, 1e-9, '12', '1e3', ' 5 ', '', 'abc', null, undefined, true, false, [], {}, [5], { valueOf: () => 12 }];
const JUNK_IDS: unknown[] = ['a', 'same', '__proto__', 'constructor', '<script>', 'x'.repeat(100), '', 42, null, undefined, {}, 'ok-1_2'];
function junkSession(): unknown {
  const r = R();
  if (r < 0.1) return pick<unknown>([null, undefined, 5, 'str', [], true, NaN]);
  const o: Record<string, unknown> = {};
  if (R() < 0.9) o.id = pick(JUNK_IDS);
  if (R() < 0.9) o.intensity = R() < 0.75 ? pick(CARDIO_INTENSITIES) : pick<unknown>(['walk', 'SLOW-WALK', '', null, 7, {}, '__proto__']);
  if (R() < 0.95) o.durationMinutes = R() < 0.6 ? Math.floor(R() * 700) : pick(JUNK_NUMBERS);
  if (R() < 0.6) o.distanceKm = R() < 0.6 ? Math.round(R() * 400) / 4 : pick(JUNK_NUMBERS);
  if (R() < 0.1) Object.defineProperty(o, '__proto__', { value: { polluted: true }, enumerable: true });
  if (R() < 0.1) o.extra = { deep: [1, 2, 3] };
  return o;
}
function junkSessions(): unknown {
  const r = R();
  if (r < 0.08) return pick<unknown>([null, undefined, 'x', 5, {}, true, NaN]);
  const n = R() < 0.1 ? 200 + Math.floor(R() * 300) : Math.floor(R() * 12);
  return Array.from({ length: n }, junkSession);
}

function assertValidSessions(sessions: ReturnType<typeof normalizeCardioSessions>) {
  assert.ok(sessions.length <= MAX_CARDIO_SESSIONS_PER_DAY);
  const ids = new Set<string>();
  let total = 0;
  for (const s of sessions) {
    assert.ok(/^[A-Za-z0-9_-]{1,24}$/.test(s.id), `bad id ${s.id}`);
    assert.ok(!ids.has(s.id), `duplicate id ${s.id}`);
    ids.add(s.id);
    assert.ok((CARDIO_INTENSITIES as readonly string[]).includes(s.intensity));
    assert.ok(Number.isInteger(s.durationMinutes) && s.durationMinutes >= 1 && s.durationMinutes <= MAX_CARDIO_SESSION_MINUTES);
    total += s.durationMinutes;
    if (s.distanceKm !== undefined) {
      assert.ok(Number.isFinite(s.distanceKm) && s.distanceKm > 0 && s.distanceKm <= MAX_CARDIO_DISTANCE_KM);
      assert.ok(Math.abs(s.distanceKm * 100 - Math.round(s.distanceKm * 100)) < 1e-6, 'max 2 decimals');
      const sp = cardioSpeedKmh(s.durationMinutes, s.distanceKm)!;
      assert.ok(sp >= MIN_CARDIO_SPEED_KMH && sp <= MAX_CARDIO_SPEED_KMH, `impossible speed ${sp} survived`);
    }
    assert.deepEqual(Object.keys(s).filter((k) => !['id', 'intensity', 'durationMinutes', 'distanceKm'].includes(k)), [], 'no extra keys survive');
  }
  assert.ok(total <= MAX_CARDIO_DAY_MINUTES);
}

describe('cardio normalizer fuzz (20k seeded hostile inputs)', () => {
  it('never throws, always yields valid sessions, is idempotent and JSON-safe, never pollutes prototypes', () => {
    for (let i = 0; i < 20000; i++) {
      const input = junkSessions();
      const sessions = normalizeCardioSessions(input);
      assertValidSessions(sessions);
      const log = buildCardioLog(input);
      assert.equal(log.completed, sessions.length > 0);
      assert.deepEqual(log.sessions, sessions);
      if (sessions.length) assert.equal(log.durationMinutes, sessions.reduce((n, s) => n + s.durationMinutes, 0));
      else assert.equal(log.durationMinutes, undefined);
      // idempotent: rebuilding from its own output changes nothing
      assert.deepEqual(buildCardioLog(log.sessions), log);
      assert.deepEqual(JSON.parse(JSON.stringify(log)), log);
      // readers never throw on what was stored
      assert.deepEqual(getCardioSessions(log), sessions);
      formatCardioSummary(log);
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined, 'Object.prototype must stay clean');
  });

  it('readers survive arbitrary stored garbage (legacy or corrupt logs)', () => {
    const garbage: unknown[] = [null, undefined, 5, 'x', [], {}, { completed: true }, { completed: true, durationMinutes: 'abc' }, { completed: true, durationMinutes: NaN }, { completed: true, durationMinutes: -5 }, { completed: true, durationMinutes: 1e9, mode: 'run' }, { sessions: 'nope' }, { sessions: [null, 1, {}] }, { completed: true, sessions: { 0: {} } }];
    for (const g of garbage) {
      const s = getCardioSessions(g as never);
      assertValidSessions(s);
      formatCardioSummary(g as never);
      cardioTotalsForLogs({ d: { cardioLog: g as never } }, ['d']);
    }
    for (const t of [null, undefined, {}, { weeklyCardioMinutesTarget: 'x' as never }, { weeklyCardioTarget: NaN, cardioTargetMinutes: NaN }, { weeklyCardioMinutesTarget: -5 }, { weeklyCardioMinutesTarget: 1e12 }]) {
      const v = getWeeklyCardioMinutesTarget(t as never);
      assert.ok(Number.isFinite(v) && v >= 0, `target ${JSON.stringify(t)} -> ${v}`);
    }
  });
});

// ---------------------------------------------------------------- route-level
type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
const A = { email: 'rb@rb.test', password: 'Rb-Pass-12345', cookie: '', id: '' };
let adminCookie = '';
function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `203.0.113.${(n++ % 250) + 1}`, cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const post = (cookie: string, body: unknown) => data.POST(mk('/api/data', 'POST', cookie, body));
const dayOf = async (date: string) => (await (await data.GET(mk('/api/data', 'GET', A.cookie))).json()).trainees[0].logs[date];

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const r = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'RB', email: A.email, password: A.password, inviteCode: 'rb-invite' }));
  const j = await r.json();
  A.id = j.user.id;
  A.cookie = r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  // fixed past dates below: widen the coach window (the window rule has its own tests)
  const storeForWindow = await import('../serverStore');
  await storeForWindow.updateTraineeAtomic(A.id, (t) => ({ ...t, activeDateRange: { pastDays: 365, futureDays: 365 } }));
  const adm = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@rb.test', password: 'Admin-Pass-1' }));
  adminCookie = adm.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Inside the 14-day sync window that `dayOf` reads through, whatever today is. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

describe('junk through the real /api/data route', () => {
  it('300 hostile cardioLog payloads: never a 5xx, stored value always valid', async () => {
    const date = daysAgo(1);
    for (let i = 0; i < 300; i++) {
      const shape = R();
      const cardioLog: unknown =
        shape < 0.55 ? { sessions: junkSessions(), completed: pick(JUNK_NUMBERS), durationMinutes: pick(JUNK_NUMBERS), mode: pick<unknown>(['run', 'walk', 'x', 7]) }
        : shape < 0.8 ? { completed: pick<unknown>([true, false, 'yes', 1, null]), mode: pick<unknown>(['run', 'walk', 'x', 7]), label: pick<unknown>(['הליכה', '<b>x</b>', 'y'.repeat(500), 9, null]), durationMinutes: pick(JUNK_NUMBERS) }
        : pick<unknown>([null, 5, 'x', [], true, { sessions: null }, { sessions: 'x' }, { sessions: {} }]);
      const res = await post(A.cookie, { action: 'patch-day-metrics', date, patch: { cardioLog } });
      assert.ok(res.status < 500, `status ${res.status} for ${JSON.stringify(cardioLog).slice(0, 200)}`);
      const stored = (await dayOf(date))?.cardioLog;
      if (stored && Array.isArray(stored.sessions)) {
        assertValidSessions(stored.sessions);
        assert.equal(stored.completed, stored.sessions.length > 0);
      }
      if (stored) assert.ok(stored.durationMinutes === undefined || (Number.isFinite(stored.durationMinutes) && stored.durationMinutes <= MAX_CARDIO_DAY_MINUTES + 600));
    }
  });
});

describe('concurrency: different fields of the same day written in parallel', () => {
  it('30 parallel patches (cardio / water / sleep / workout) lose nothing and do not corrupt the day', async () => {
    const date = daysAgo(2);
    const sessions = [{ id: 'p1', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3 }, { id: 'p2', intensity: 'slow-run', durationMinutes: 20 }];
    const jobs: Promise<Response>[] = [];
    for (let i = 0; i < 30; i++) {
      const patch =
        i % 4 === 0 ? { cardioLog: { sessions } }
        : i % 4 === 1 ? { waterCups: 6 }
        : i % 4 === 2 ? { sleepHours: 7.5 }
        : { workoutLog: { completed: true, workoutType: 'Full Body', durationMinutes: 50 } };
      jobs.push(Promise.resolve(post(A.cookie, { action: 'patch-day-metrics', date, patch })));
    }
    const statuses = (await Promise.all(jobs)).map((r) => r.status);
    assert.ok(statuses.every((s) => s === 200), `statuses: ${statuses.join(',')}`);
    const day = await dayOf(date);
    assert.equal(day.cardioLog.sessions.length, 2);
    assert.equal(day.cardioLog.durationMinutes, 50);
    assert.equal(day.waterCups, 6);
    assert.equal(day.sleepHours, 7.5);
    assert.equal(day.workoutLog.workoutType, 'Full Body');
  });

  it('trainee and coach writing the SAME day in parallel: the result is exactly one of the two (never a mix), data stays valid', async () => {
    const date = daysAgo(3);
    const mine = [{ id: 'm1', intensity: 'slow-walk', durationMinutes: 40 }];
    const coach = [{ id: 'c1', intensity: 'fast-run', durationMinutes: 15, distanceKm: 3 }];
    await Promise.all([
      post(A.cookie, { action: 'patch-day-metrics', date, patch: { cardioLog: { sessions: mine } } }),
      post(adminCookie, { action: 'patch-day-metrics', traineeId: A.id, date, patch: { cardioLog: { sessions: coach } } }),
    ]);
    const c = (await dayOf(date)).cardioLog;
    const ids = c.sessions.map((s: { id: string }) => s.id).join(',');
    assert.ok(ids === 'm1' || ids === 'c1', `mixed result: ${ids}`);
    assert.equal(c.durationMinutes, c.sessions[0].durationMinutes);
  });

  it('an idempotency-key replay of a session add is applied once', async () => {
    const date = daysAgo(4);
    const key = 'idem-cardio-1';
    const send = (sessions: unknown[]) =>
      data.POST(
        (() => {
          const headers: Record<string, string> = { 'x-real-ip': `203.0.113.${(n++ % 250) + 1}`, cookie: A.cookie, 'content-type': 'application/json', 'x-idempotency-key': key };
          return new NextRequest('http://localhost/api/data', { method: 'POST', headers, body: JSON.stringify({ action: 'patch-day-metrics', date, patch: { cardioLog: { sessions } } }) });
        })()
      );
    await send([{ id: 'first', intensity: 'fast-walk', durationMinutes: 30 }]);
    await send([{ id: 'second', intensity: 'slow-run', durationMinutes: 99 }]); // same key => replay, must be ignored
    const c = (await dayOf(date)).cardioLog;
    assert.deepEqual(c.sessions.map((s: { id: string }) => s.id), ['first']);
  });
});
