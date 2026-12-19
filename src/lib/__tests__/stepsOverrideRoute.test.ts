/**
 * Coach step overrides through every write path: /api/data patch-day-metrics, the full-save merge guard
 * (trainee-self-update, coach-update-trainee-log) and /api/steps/sync. In-process against the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { DailyLog, StepsOverrideMode } from '@/types/nutrition';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-steps-override-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'steps-override-secret';
env.COACH_EMAIL = 'admin@so.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'so-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let stepsSync: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
let tc = '';
let ac = '';
let tid = '';

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.11.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const post = (ck: string, body: unknown) => data.POST(mk('/api/data', 'POST', ck, body));
const dayOf = async (date: string): Promise<DailyLog> =>
  (await (await data.GET(mk('/api/data?fullHistory=1', 'GET', tc))).json()).trainees[0].logs[date];
const coachOverride = (date: string, stepsOverride: { mode: StepsOverrideMode; value: number } | null) =>
  post(ac, { action: 'patch-day-metrics', traineeId: tid, date, patch: { stepsOverride } });
const deviceSyncPatch = (date: string, steps: number, at: string) =>
  post(tc, { action: 'patch-day-metrics', date, patch: { steps, stepsSource: 'health-connect', stepsSyncedAt: at } });
const syncRoute = (entries: unknown[]) => stepsSync.POST(mk('/api/steps/sync', 'POST', tc, { entries }));

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  stepsSync = (await import('../../app/api/steps/sync/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'SO', email: 't@so.test', password: 'Trainee-Pass-1', inviteCode: 'so-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@so.test', password: 'Admin-Pass-1' })));
  // fixed past dates below; the trainee date-window rule has its own tests
  await store.updateTraineeAtomic(tid, (t) => ({ ...t, activeDateRange: { pastDays: 365, futureDays: 365 } }));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('coach override via patch-day-metrics, then device syncs', () => {
  // device starts at 5,000; coach value 8,000; then lower (4,000) and higher (12,000, newer) readings arrive
  const cases: Array<{ mode: StepsOverrideMode; date: string; afterHigher: number }> = [
    { mode: 'fixed', date: '2026-11-01', afterHigher: 8000 },
    { mode: 'atLeast', date: '2026-11-02', afterHigher: 12000 },
    { mode: 'add', date: '2026-11-03', afterHigher: 20000 },
  ];
  for (const c of cases) {
    it(`'${c.mode}': effective steps follow the mode and the override survives device syncs`, async () => {
      assert.equal((await deviceSyncPatch(c.date, 5000, `${c.date}T10:00:00.000Z`)).status, 200);
      assert.equal((await coachOverride(c.date, { mode: c.mode, value: 8000 })).status, 200);
      let d = await dayOf(c.date);
      assert.equal(d.stepsOverride?.mode, c.mode);
      assert.equal(d.stepsSource, 'manual');
      assert.equal(d.deviceSteps, 5000);

      // lower and older: refused for deviceSteps; the override stays
      await deviceSyncPatch(c.date, 4000, `${c.date}T09:00:00.000Z`);
      d = await dayOf(c.date);
      assert.equal(d.deviceSteps, 5000);
      assert.equal(d.steps, c.mode === 'fixed' ? 8000 : c.mode === 'atLeast' ? 8000 : 13000);

      // lower but NEWER: the old bug overwrote the coach value here
      await deviceSyncPatch(c.date, 4000, `${c.date}T11:00:00.000Z`);
      d = await dayOf(c.date);
      assert.equal(d.deviceSteps, 4000);
      assert.equal(d.steps, c.mode === 'add' ? 12000 : 8000);
      assert.ok(d.stepsOverride, 'override kept after a newer, lower device sync');

      // higher and newer
      await deviceSyncPatch(c.date, 12000, `${c.date}T20:00:00.000Z`);
      d = await dayOf(c.date);
      assert.equal(d.deviceSteps, 12000);
      assert.equal(d.steps, c.afterHigher);
      assert.equal(d.stepsOverride?.mode, c.mode);
      assert.equal(d.stepsOverride?.value, 8000);
      assert.equal(d.stepsSource, 'manual');
    });
  }

  it('clearing the override falls back to the device reading', async () => {
    const date = '2026-11-03';
    assert.equal((await coachOverride(date, null)).status, 200);
    const d = await dayOf(date);
    assert.equal(d.stepsOverride, undefined);
    assert.equal(d.steps, 12000);
    assert.equal(d.stepsSource, 'health-connect');
  });
});

describe('trainee patches', () => {
  it('a trainee patch with stepsOverride is ignored (set and clear), the rest still applies', async () => {
    const date = '2026-11-04';
    await deviceSyncPatch(date, 3000, `${date}T10:00:00.000Z`);
    const res = await post(tc, { action: 'patch-day-metrics', date, patch: { waterCups: 5, stepsOverride: { mode: 'fixed', value: 50000 } } });
    assert.equal(res.status, 200);
    let d = await dayOf(date);
    assert.equal(d.stepsOverride, undefined);
    assert.equal(d.steps, 3000);
    assert.equal(d.waterCups, 5);

    await coachOverride(date, { mode: 'add', value: 1000 });
    await post(tc, { action: 'patch-day-metrics', date, patch: { stepsOverride: null } });
    d = await dayOf(date);
    assert.equal(d.stepsOverride?.mode, 'add', 'a trainee cannot clear it either');
    assert.equal(d.steps, 4000);
  });

  it('a trainee still cannot enter manual steps', async () => {
    const date = '2026-11-05';
    await post(tc, { action: 'patch-day-metrics', date, patch: { steps: 25000, stepsSource: 'manual', waterCups: 1 } });
    const d = await dayOf(date);
    assert.equal(d.steps, undefined);
    assert.equal(d.stepsSource, undefined);
  });
});

describe('full-save merge guard', () => {
  it('a stale trainee full save without the override does not erase it', async () => {
    const date = '2026-11-06';
    await deviceSyncPatch(date, 6000, `${date}T10:00:00.000Z`);
    const stale = await dayOf(date);
    await coachOverride(date, { mode: 'atLeast', value: 10000 });
    const res = await post(tc, {
      action: 'trainee-self-update',
      trainee: { id: tid, name: 'SO', currentWeight: 80, logs: { [date]: { ...stale, waterCups: 7 } } },
    });
    assert.equal(res.status, 200);
    const d = await dayOf(date);
    assert.equal(d.stepsOverride?.mode, 'atLeast');
    assert.equal(d.steps, 10000);
    assert.equal(d.waterCups, 7);
  });

  it('a stale coach full save without the override does not erase it, and cannot invent one', async () => {
    const date = '2026-11-06';
    const current = await dayOf(date);
    const { stepsOverride: _drop, deviceSteps: _d, deviceStepsSource: _s, deviceStepsSyncedAt: _a, ...staleCopy } = current;
    void _drop; void _d; void _s; void _a;
    const res = await post(ac, {
      action: 'coach-update-trainee-log',
      trainee: { id: tid, name: 'SO', logs: { [date]: { ...staleCopy, steps: 6000, stepsSource: 'health-connect', waterCups: 2 } } },
    });
    assert.equal(res.status, 200);
    let d = await dayOf(date);
    assert.equal(d.stepsOverride?.mode, 'atLeast');
    assert.equal(d.steps, 10000);
    assert.equal(d.waterCups, 2);

    // a trainee full save cannot add an override of its own
    const other = '2026-11-07';
    await deviceSyncPatch(other, 2000, `${other}T10:00:00.000Z`);
    const base = await dayOf(other);
    await post(tc, {
      action: 'trainee-self-update',
      trainee: { id: tid, name: 'SO', currentWeight: 80, logs: { [other]: { ...base, steps: 30000, stepsSource: 'manual', stepsOverride: { mode: 'fixed', value: 30000, setAt: new Date().toISOString() } } } },
    });
    d = await dayOf(other);
    assert.equal(d.stepsOverride, undefined);
    assert.equal(d.steps, 2000);
  });
});

describe('/api/steps/sync', () => {
  it('stores device readings in deviceSteps and keeps the override', async () => {
    const date = '2026-11-08';
    await coachOverride(date, { mode: 'add', value: 2500 });
    let res = await syncRoute([{ date, steps: 3000, source: 'health-connect', syncedAt: `${date}T10:00:00.000Z` }]);
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.synced[date].steps, 5500, 'the client is told the effective value');
    assert.equal(body.synced[date].deviceSteps, 3000);
    assert.equal(body.synced[date].stepsOverride.mode, 'add');
    let d = await dayOf(date);
    assert.equal(d.steps, 5500);
    assert.equal(d.stepsSource, 'manual');

    // a lower reading is refused for deviceSteps (watch -> phone fallback); the override is untouched
    res = await syncRoute([{ date, steps: 1000, source: 'device-sensor', syncedAt: `${date}T11:00:00.000Z` }]);
    body = await res.json();
    assert.equal(body.synced[date].steps, 5500);
    d = await dayOf(date);
    assert.equal(d.deviceSteps, 3000);
    assert.equal(d.stepsOverride?.value, 2500);

    await syncRoute([{ date, steps: 7000, source: 'health-connect', syncedAt: `${date}T18:00:00.000Z` }]);
    d = await dayOf(date);
    assert.equal(d.deviceSteps, 7000);
    assert.equal(d.steps, 9500);
  });

  it("'fixed' ignores higher device readings but still stores them", async () => {
    const date = '2026-11-09';
    await coachOverride(date, { mode: 'fixed', value: 4000 });
    await syncRoute([{ date, steps: 9000, source: 'health-connect', syncedAt: `${date}T18:00:00.000Z` }]);
    const d = await dayOf(date);
    assert.equal(d.steps, 4000);
    assert.equal(d.deviceSteps, 9000);
  });

  it("refuses 'manual' entries: trainees cannot enter manual steps through the sync endpoint", async () => {
    const res = await syncRoute([{ date: '2026-11-10', steps: 40000, source: 'manual' }]);
    assert.equal(res.status, 400);
    assert.equal((await dayOf('2026-11-10'))?.steps, undefined);
  });
});

describe('legacy manual days', () => {
  const date = '2026-11-12';
  before(async () => {
    await store.updateTraineeAtomic(tid, (t) => ({
      ...t,
      logs: {
        ...t.logs,
        [date]: { date, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {}, steps: 6500, stepsSource: 'manual', stepsSyncedAt: `${date}T09:00:00.000Z` },
      },
    }));
  });

  it('an unrelated write leaves the legacy steps fields exactly as stored', async () => {
    await post(tc, { action: 'patch-day-metrics', date, patch: { waterCups: 3 } });
    const stale = await dayOf(date);
    await post(tc, { action: 'trainee-self-update', trainee: { id: tid, name: 'SO', currentWeight: 80, logs: { [date]: { ...stale, waterCups: 4 } } } });
    const d = await dayOf(date);
    assert.equal(d.steps, 6500);
    assert.equal(d.stepsSource, 'manual');
    assert.equal(d.stepsOverride, undefined);
    assert.equal(d.deviceSteps, undefined);
    assert.equal(d.waterCups, 4);
  });

  it('the first device sync treats it as a fixed override, so the value does not change', async () => {
    await syncRoute([{ date, steps: 9000, source: 'health-connect', syncedAt: `${date}T20:00:00.000Z` }]);
    let d = await dayOf(date);
    assert.equal(d.steps, 6500);
    assert.deepEqual({ mode: d.stepsOverride?.mode, value: d.stepsOverride?.value }, { mode: 'fixed', value: 6500 });
    assert.equal(d.deviceSteps, 9000);
    // and a newer, lower patch sync (the original bug) does not touch it either
    await deviceSyncPatch(date, 100, `${date}T23:00:00.000Z`);
    d = await dayOf(date);
    assert.equal(d.steps, 6500);
  });
});
