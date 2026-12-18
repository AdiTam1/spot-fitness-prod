/**
 * Coach restrictions enforced by the server for trainee writes (not only hidden by the UI):
 * date window (+ grace), observation lock, blocked days, weigh-in schedule, workout types.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { DATE_WINDOW_GRACE_DAYS, revertDisallowedTraineeLogChanges, traineeDateWriteError, traineeWeightWriteError, traineeWorkoutTypeError } from '../traineeWritePolicy';
import type { TraineeProfile } from '@/types/nutrition';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-policy-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'policy-secret';
env.COACH_EMAIL = 'admin@policy.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'policy-invite';

const TODAY = '2026-12-08';
const day = (n: number) => {
  const d = new Date(`${TODAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const base = (extra: Partial<TraineeProfile> = {}) => ({ logs: {}, ...extra }) as unknown as TraineeProfile;

describe('traineeDateWriteError (pure)', () => {
  it('by default every past day is open (a forgotten day can be filled in) and the future is closed', () => {
    const t = base();
    assert.equal(traineeDateWriteError(t, TODAY, TODAY), null);
    assert.equal(traineeDateWriteError(t, day(-1), TODAY), null);
    assert.equal(traineeDateWriteError(t, day(-45), TODAY), null, 'an empty day long ago');
    assert.match(traineeDateWriteError(t, day(1), TODAY)!, /אינו פתוח/, 'future is closed by default');
  });
  it('a stored pastDays without limitPast is the old system default, not a coach limit', () => {
    const legacy = base({ activeDateRange: { pastDays: 1, futureDays: 0 } });
    assert.equal(traineeDateWriteError(legacy, day(-30), TODAY), null);
  });
  it('a startDate bounds the open past', () => {
    const t = base({ activeDateRange: { startDate: day(-10) } });
    assert.equal(traineeDateWriteError(t, day(-10), TODAY), null);
    assert.equal(traineeDateWriteError(t, day(-10 - DATE_WINDOW_GRACE_DAYS), TODAY), null, 'grace');
    assert.match(traineeDateWriteError(t, day(-11 - DATE_WINDOW_GRACE_DAYS), TODAY)!, /אינו פתוח/);
  });
  it('a coach limit is the last pastDays days, plus the grace for offline replays', () => {
    const t = base({ activeDateRange: { limitPast: true, pastDays: 1 } });
    assert.equal(traineeDateWriteError(t, day(-1), TODAY), null);
    assert.equal(traineeDateWriteError(t, day(-1 - DATE_WINDOW_GRACE_DAYS), TODAY), null, 'grace');
    assert.match(traineeDateWriteError(t, day(-2 - DATE_WINDOW_GRACE_DAYS), TODAY)!, /אינו פתוח/);
  });
  it('the coach can set the window, and days that already hold meals stay open', () => {
    assert.equal(traineeDateWriteError(base({ activeDateRange: { limitPast: true, pastDays: 14, futureDays: 2 } }), day(-14), TODAY), null);
    assert.equal(traineeDateWriteError(base({ activeDateRange: { limitPast: true, pastDays: 14, futureDays: 2 } }), day(2), TODAY), null);
    const withMeal = base({ activeDateRange: { limitPast: true, pastDays: 1 }, logs: { [day(-30)]: { meals: { a: { items: [{ id: 'x' }] } } } } as never });
    assert.equal(traineeDateWriteError(withMeal, day(-30), TODAY), null);
  });
  it('blocked days and the observation lock are exact (no grace)', () => {
    assert.match(traineeDateWriteError(base({ blockedDates: [TODAY] }), TODAY, TODAY)!, /נחסם/);
    const locked = base({ observationDates: [TODAY], restrictToObservationDaysWhenTodayIsObservation: true });
    assert.match(traineeDateWriteError(locked, day(-1), TODAY)!, /תשקיף/);
    assert.equal(traineeDateWriteError(locked, TODAY, TODAY), null);
  });
});

describe('weight and workout rules (pure)', () => {
  it('weight follows the coach schedule', () => {
    assert.equal(traineeWeightWriteError(base(), TODAY), null);
    assert.match(traineeWeightWriteError(base({ metricsSchedule: { weight: { mode: 'hidden' } } as never }), TODAY)!, /שקילה/);
  });
  it('workout type must be on the list, but the stored type may stay', () => {
    const t = base({ activityTargets: { workoutTypes: ['אימון פונקציונלי'] } as never });
    assert.match(traineeWorkoutTypeError(t, 'אימון כוח')!, /ברשימה/);
    assert.equal(traineeWorkoutTypeError(t, ' אימון פונקציונלי '), null);
    assert.equal(traineeWorkoutTypeError(t, 'אימון כוח', 'אימון כוח'), null, 'an old stored type is not an error');
    assert.equal(traineeWorkoutTypeError(base(), 'Full Body'), null, 'empty coach list = app default');
    assert.match(traineeWorkoutTypeError(base(), 'Yoga')!, /ברשימה/);
  });
});

describe('revertDisallowedTraineeLogChanges (full-save path)', () => {
  it('undoes closed days, closed weight and a foreign workout type; keeps the rest', () => {
    const existing = base({
      activeDateRange: { limitPast: true, pastDays: 1 },
      metricsSchedule: { weight: { mode: 'hidden' } } as never,
      activityTargets: { workoutTypes: ['אימון פונקציונלי'] } as never,
      logs: { [day(0)]: { date: day(0), waterCups: 1 }, [day(-20)]: { date: day(-20), waterCups: 2 } } as never,
    });
    const incoming = {
      [day(0)]: { date: day(0), waterCups: 5, weightKg: 70, workoutLog: { completed: true, workoutType: 'אימון כוח' } },
      [day(-20)]: { date: day(-20), waterCups: 9 },
      [day(-15)]: { date: day(-15), waterCups: 3 },
    } as never;
    const out = revertDisallowedTraineeLogChanges(existing, incoming, TODAY) as Record<string, any>;
    assert.equal(out[day(0)].waterCups, 5, 'allowed field passes');
    assert.equal(out[day(0)].weightKg, undefined, 'closed weight dropped');
    assert.equal(out[day(0)].workoutLog, undefined, 'foreign workout type dropped');
    assert.equal(out[day(-20)].waterCups, 2, 'closed day reverted');
    assert.equal(out[day(-15)], undefined, 'new closed day dropped');
  });
});

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
const A = { email: 'a@policy.test', password: 'Policy-Pass-1', id: '', cookie: '' };
function mk(method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `203.0.113.${(n++ % 250) + 1}`, origin: 'http://localhost', host: 'localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest('http://localhost/api/data', { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const post = (body: unknown) => data.POST(mk('POST', A.cookie, body));

describe('/api/data enforces the same rules (no UI needed)', () => {
  before(async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
    data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
    store = await import('../serverStore');
    const r = await sess.POST(new NextRequest('http://localhost/api/auth/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.250', origin: 'http://localhost', host: 'localhost' }, body: JSON.stringify({ action: 'register', name: 'Pol', email: A.email, password: A.password, inviteCode: 'policy-invite' }) }));
    const j = await r.json();
    A.id = j.user.id;
    A.cookie = r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  });
  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const today = () => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return parts;
  };
  const back = (k: number) => {
    const d = new Date(`${today()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - k);
    return d.toISOString().slice(0, 10);
  };

  it('patch-day-metrics: window, weight schedule and workout types', async () => {
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, activeDateRange: undefined }));
    assert.equal((await post({ action: 'patch-day-metrics', date: back(20), patch: { waterCups: 1 } })).status, 200, 'no coach limit: a forgotten day is open');
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, activeDateRange: { limitPast: true, pastDays: 1 }, metricsSchedule: undefined, activityTargets: { ...(t.activityTargets || ({} as never)), workoutTypes: ['אימון פונקציונלי'] } as never }));
    assert.equal((await post({ action: 'patch-day-metrics', date: today(), patch: { waterCups: 2 } })).status, 200);
    const tooOld = await post({ action: 'patch-day-metrics', date: back(20), patch: { waterCups: 2 } });
    assert.equal(tooOld.status, 403);
    assert.match((await tooOld.json()).error, /אינו פתוח/);
    const bad = await post({ action: 'patch-day-metrics', date: today(), patch: { workoutLog: { completed: true, workoutType: 'אימון כוח' } } });
    assert.equal(bad.status, 403);
    assert.equal((await post({ action: 'patch-day-metrics', date: today(), patch: { workoutLog: { completed: true, workoutType: 'אימון פונקציונלי' } } })).status, 200);
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, metricsSchedule: { weight: { mode: 'hidden' } } as never }));
    const before = (await store.getSingleTraineeFromServer(A.id))!.logs?.[today()]?.weightKg;
    const w = await post({ action: 'patch-day-metrics', date: today(), patch: { weightKg: 71 } });
    assert.equal(w.status, 200, 'a closed weigh-in day ignores the weight instead of refusing the patch');
    assert.equal((await store.getSingleTraineeFromServer(A.id))!.logs?.[today()]?.weightKg, before, 'weight not changed');
    assert.equal((await post({ action: 'patch-day-metrics', date: today(), patch: { sleepHours: 7 } })).status, 200, 'other fields still work');
    // The real client: the first water tap of a NEW day carries weightKg = its own (unrounded / stale) currentWeight.
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, currentWeight: 80.25, logs: Object.fromEntries(Object.entries(t.logs || {}).filter(([k]) => k !== back(1))) }));
    const tap = await post({ action: 'patch-day-metrics', date: back(1), patch: { waterCups: 3, weightKg: 80.25, dayType: 'workout' } });
    assert.equal(tap.status, 200, 'water on a closed weigh-in day is saved');
    const day = (await store.getSingleTraineeFromServer(A.id))!.logs?.[back(1)];
    assert.equal(day?.waterCups, 3);
    assert.equal(day?.weightKg, 80.25, 'weight stays the stored one');
  });

  it('upsert-meal-slot and rollback-meal-history refuse days outside the window', async () => {
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, activeDateRange: { limitPast: true, pastDays: 1 } }));
    const meal = { items: [{ id: 'i1', name: 'x', grams: 10, macros: { calories: 10, protein: 1, carbs: 1, fat: 1 } }], mealSlotId: 's' };
    const r = await post({ action: 'upsert-meal-slot', date: back(20), mealSlotId: 's', meal });
    assert.equal(r.status, 403);
    const rb = await post({ action: 'rollback-meal-history', date: back(20), mealSlotId: 's', historyEntryId: 'h' });
    assert.equal(rb.status, 403);
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, blockedDates: [today()] }));
    const rbBlocked = await post({ action: 'rollback-meal-history', date: today(), mealSlotId: 's', historyEntryId: 'h' });
    assert.equal(rbBlocked.status, 403, 'rollback now honours blocked days');
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, blockedDates: [] }));
  });
});
