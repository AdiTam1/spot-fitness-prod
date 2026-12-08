/**
 * Workout type ids, phase 2 (docs/specs/WORKOUT_TYPE_IDS_PLAN.md): the server owns `workoutTypeId`.
 * Covers risks R1 (full save compare), R2 (writes keep the id), R4 (old label-only clients), R6 (case variants), R8 (alerts).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { stampWorkoutLog, stampRenamedWorkoutLogs } from '../workoutTypes';
import { stampWorkoutTypeIds, revertDisallowedTraineeLogChanges } from '../traineeWritePolicy';
import { detectTraineeActivityEvents } from '../coachAlertDetector';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-wtid-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'wtid-secret';
env.COACH_EMAIL = 'admin@wtid.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'wtid-invite';

const T = (labels: string[], catalog?: { id: string; label: string }[]) =>
  ({ activityTargets: { workoutTypes: labels, ...(catalog ? { workoutTypeCatalog: catalog } : {}) } }) as any;

describe('stampWorkoutLog / stampWorkoutTypeIds (pure)', () => {
  const t = T(['Yoga', 'Push'], [{ id: 'wt_yoga0000', label: 'Yoga' }, { id: 'wt_push0000', label: 'Push' }]);
  it('drops a client-sent id and derives the real one', () => {
    assert.equal(stampWorkoutLog(t, undefined, { completed: true, workoutType: 'yoga', workoutTypeId: 'forged' })?.workoutTypeId, 'wt_yoga0000');
  });
  it('no label -> no id; unknown label -> no id (label stays)', () => {
    assert.equal(stampWorkoutLog(t, undefined, { completed: true })?.workoutTypeId, undefined);
    const free = stampWorkoutLog(t, undefined, { completed: true, workoutType: 'Zumba', workoutTypeId: 'x' });
    assert.equal(free?.workoutTypeId, undefined);
    assert.equal(free?.workoutType, 'Zumba');
  });
  it('same label as stored keeps the stored id even after the coach removed the type', () => {
    const removed = T(['Push'], [{ id: 'wt_push0000', label: 'Push' }]);
    const out = stampWorkoutLog(removed, { completed: true, workoutType: 'Yoga', workoutTypeId: 'wt_yoga0000' }, { completed: true, workoutType: ' yoga ', durationMinutes: 30 });
    assert.equal(out?.workoutTypeId, 'wt_yoga0000');
  });
  it('R1: an unchanged day without the id (old client) is not "edited" and the id is kept', () => {
    const existing = {
      ...t,
      logs: { '2026-12-08': { date: '2026-12-08', workoutLog: { completed: true, workoutType: 'Yoga', workoutTypeId: 'wt_yoga0000' } } },
      activeDateRange: { pastDays: 0, futureDays: 0 },
    } as never;
    const incoming = { '2026-12-08': { date: '2026-12-08', workoutLog: { completed: true, workoutType: 'Yoga' } } } as never;
    const reverted = revertDisallowedTraineeLogChanges(existing, incoming, '2026-12-08');
    const stamped = stampWorkoutTypeIds(existing, (existing as any).logs, reverted) as any;
    assert.equal(stamped['2026-12-08'].workoutLog.workoutTypeId, 'wt_yoga0000');
  });
  it('R8: rename-only does not look like a new workout; a different type does', () => {
    const day = (type: string, id?: string) => ({ date: '2026-12-08', workoutLog: { completed: true, workoutType: type, ...(id ? { workoutTypeId: id } : {}), durationMinutes: 40 } });
    const prev = { id: 'x', name: 'x', logs: { '2026-12-08': day('Yoga', 'wt_yoga0000') } } as never;
    const same = { id: 'x', name: 'x', logs: { '2026-12-08': day('Hot Yoga', 'wt_yoga0000') } } as never;
    const other = { id: 'x', name: 'x', logs: { '2026-12-08': day('Push', 'wt_push0000') } } as never;
    const ev = (a: unknown, b: unknown) => (detectTraineeActivityEvents as any)(a, b).filter((e: any) => e.type === 'workouts');
    assert.equal(ev(prev, same).length, 0);
    assert.equal(ev(prev, other).length, 1);
  });
});

describe('rename-time backfill (pure)', () => {
  const prev = [{ id: 'wt_yoga0000', label: 'Yoga' }, { id: 'wt_push0000', label: 'Push' }];
  const logs = {
    '2026-12-01': { workoutLog: { completed: true, workoutType: 'Yoga' } },
    '2026-12-02': { workoutLog: { completed: true, workoutType: ' yoga ' } },
    '2026-12-03': { workoutLog: { completed: true, workoutType: 'Yoga', workoutTypeId: 'wt_yoga0000' } },
    '2026-12-04': { workoutLog: { completed: true, workoutType: 'Push' } },
    '2026-12-05': { workoutLog: { completed: false } },
    '2026-12-06': {},
  } as any;
  it('stamps only days with the old label and no id, when that type was renamed', () => {
    const out = stampRenamedWorkoutLogs(logs, prev, [{ id: 'wt_yoga0000', label: 'Hot Yoga' }, prev[1]]) as any;
    assert.equal(out['2026-12-01'].workoutLog.workoutTypeId, 'wt_yoga0000');
    assert.equal(out['2026-12-02'].workoutLog.workoutTypeId, 'wt_yoga0000');
    assert.equal(out['2026-12-04'].workoutLog.workoutTypeId, undefined, 'a type that was not renamed is untouched');
    assert.equal(out['2026-12-01'].workoutLog.workoutType, 'Yoga', 'the stored label is not rewritten');
    assert.equal(logs['2026-12-01'].workoutLog.workoutTypeId, undefined, 'input not mutated');
  });
  it('no rename, case-only rename or removal -> same object back', () => {
    assert.equal(stampRenamedWorkoutLogs(logs, prev, prev), logs);
    assert.equal(stampRenamedWorkoutLogs(logs, prev, [{ id: 'wt_yoga0000', label: 'YOGA' }, prev[1]]), logs);
    assert.equal(stampRenamedWorkoutLogs(logs, prev, [prev[1]]), logs);
    assert.equal(stampRenamedWorkoutLogs(undefined, prev, prev), undefined);
  });
});

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
const A = { email: 'a@wtid.test', password: 'Wtid-Pass-123', id: '', cookie: '' };
let adminCookie = '';
function mk(method: string, cookie: string, body?: unknown, url = '/api/data') {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, origin: 'http://localhost', host: 'localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const traineePost = (body: unknown) => data.POST(mk('POST', A.cookie, body));
const coachPost = (body: unknown) => data.POST(mk('POST', adminCookie, body));
const base = { weeklyWorkoutsTarget: 4, weeklyCardioTarget: 3, cardioTargetMinutes: 35, dailySleepTargetHours: 7.5 };
const saveTypes = (extra: Record<string, unknown>) => coachPost({ action: 'coach-update-activity-targets', traineeId: A.id, activityTargets: { ...base, ...extra } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stored = async (): Promise<any> => (await store.getSingleTraineeFromServer(A.id))!;
const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

describe('/api/data keeps workout type ids', () => {
  before(async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
    data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
    store = await import('../serverStore');
    const reg = await sess.POST(mk('POST', '', { action: 'register', name: 'Wt', email: A.email, password: A.password, inviteCode: 'wtid-invite' }, '/api/auth/session'));
    A.id = (await reg.json()).user.id;
    A.cookie = cookieOf(reg);
    adminCookie = cookieOf(await sess.POST(mk('POST', '', { action: 'login', email: 'admin@wtid.test', password: 'Admin-Pass-1' }, '/api/auth/session')));
  });
  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('coach save by labels builds a catalog; defaults get their fixed ids; case variants collapse (R6)', async () => {
    const res = await saveTypes({ workoutTypes: ['אימון כוח A', 'Yoga', 'yoga ', 'Full Body'] });
    assert.equal(res.status, 200);
    const targets = (await res.json()).activityTargets;
    assert.deepEqual(targets.workoutTypes, ['אימון כוח A', 'Yoga', 'Full Body']);
    assert.deepEqual(targets.workoutTypeCatalog.map((e: any) => e.id).filter((id: string) => !id.startsWith('wt_')), ['strength_a', 'full_body']);
    assert.match(targets.workoutTypeCatalog[1].id, /^wt_[a-z0-9]{8}$/);
    assert.deepEqual((await stored()).activityTargets.workoutTypeCatalog, targets.workoutTypeCatalog, 'persisted');
  });

  it('R4: an old client that sends labels only keeps every id; an empty list falls back to the defaults', async () => {
    const before = (await stored()).activityTargets.workoutTypeCatalog!;
    await saveTypes({ workoutTypes: ['Yoga', 'אימון כוח A', 'Full Body'] });
    const after = (await stored()).activityTargets.workoutTypeCatalog!;
    assert.deepEqual(after.map((e: { id: string; label: string }) => e.id).sort(), before.map((e: { id: string; label: string }) => e.id).sort());
    await saveTypes({ workoutTypes: [] });
    const t = await stored();
    assert.deepEqual(t.activityTargets.workoutTypes, []);
    assert.deepEqual(t.activityTargets.workoutTypeCatalog, []);
    const { allowedWorkoutTypes } = await import('../workoutTypes');
    assert.equal(allowedWorkoutTypes(t).length, 3, 'empty = defaults (R11)');
    await saveTypes({ workoutTypes: ['Yoga', 'Push'] });
  });

  it('a trainee workout is stored with the id; a forged id is ignored; rename keeps the id and history follows it', async () => {
    const date = todayIso();
    const yogaId = (await stored()).activityTargets.workoutTypeCatalog!.find((e: { id: string; label: string }) => e.label === 'Yoga')!.id;
    const ok = await traineePost({ action: 'patch-day-metrics', date, patch: { workoutLog: { completed: true, workoutType: ' yoga', workoutTypeId: 'forged', durationMinutes: 50 } } });
    assert.equal(ok.status, 200);
    let wl = (await stored()).logs[date].workoutLog!;
    assert.equal(wl.workoutTypeId, yogaId);
    assert.equal(wl.workoutType, 'yoga', 'the label is kept as sent (trimmed)');
    // rename: the client sends catalog + labels that describe the same set
    const renamed = await saveTypes({ workoutTypes: ['Hot Yoga', 'Push'], workoutTypeCatalog: [{ id: yogaId, label: 'Hot Yoga' }, { id: 'evil', label: 'Push' }] });
    assert.equal(renamed.status, 200);
    const cat = (await stored()).activityTargets.workoutTypeCatalog!;
    assert.equal(cat.find((e: { id: string; label: string }) => e.id === yogaId)?.label, 'Hot Yoga');
    assert.ok(!cat.some((e: { id: string; label: string }) => e.id === 'evil'), 'forged id ignored');
    const { displayWorkoutLabel } = await import('../workoutTypes');
    wl = (await stored()).logs[date].workoutLog!;
    assert.equal(displayWorkoutLabel(await stored(), wl), 'Hot Yoga');
    // re-sending the same day under the new name keeps the same id
    assert.equal((await traineePost({ action: 'patch-day-metrics', date, patch: { workoutLog: { completed: true, workoutType: 'Hot Yoga' } } })).status, 200);
    assert.equal((await stored()).logs[date].workoutLog!.workoutTypeId, yogaId);
  });

  it('a rename through the API ties pre-id days (old label, no id) to the type', async () => {
    const d1 = '2026-11-20';
    const cat = (await stored()).activityTargets.workoutTypeCatalog!;
    const pull = cat.find((e: { label: string }) => e.label === 'Push')!;
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, logs: { ...t.logs, [d1]: { date: d1, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {}, workoutLog: { completed: true, workoutType: 'Push' } } as never } }));
    assert.equal((await stored()).logs[d1].workoutLog.workoutTypeId, undefined, 'legacy day has no id');
    const res = await saveTypes({ workoutTypes: ['Hot Yoga', 'Pull day'], workoutTypeCatalog: cat.map((e: { id: string; label: string }) => (e.id === pull.id ? { id: e.id, label: 'Pull day' } : e)) });
    assert.equal(res.status, 200);
    const t = await stored();
    assert.equal(t.logs[d1].workoutLog.workoutTypeId, pull.id);
    const { displayWorkoutLabel } = await import('../workoutTypes');
    assert.equal(displayWorkoutLabel(t, t.logs[d1].workoutLog), 'Pull day', 'old day follows the rename');
  });

  it('a stale client catalog next to fresh labels is ignored (labels win)', async () => {
    const cat = (await stored()).activityTargets.workoutTypeCatalog!;
    const res = await saveTypes({ workoutTypes: ['Hot Yoga', 'Pull'], workoutTypeCatalog: cat });
    assert.equal(res.status, 200);
    const after = (await stored()).activityTargets;
    assert.deepEqual(after.workoutTypes, ['Hot Yoga', 'Pull']);
    assert.equal(after.workoutTypeCatalog!.find((e: { id: string; label: string }) => e.label === 'Hot Yoga')?.id, cat.find((e: { id: string; label: string }) => e.label === 'Hot Yoga')!.id);
    const pushId = cat.find((e: { id: string; label: string }) => e.label === 'Pull day')!.id;
    assert.ok(!after.workoutTypeCatalog!.some((e: { id: string; label: string }) => e.id === pushId), 'removed id is gone and not reused');
  });

  it('R1/R2: a full save from a client that does not know ids keeps the stored id', async () => {
    const date = todayIso();
    const t = await stored();
    const id = t.logs[date].workoutLog!.workoutTypeId;
    assert.ok(id);
    const clientDay = { ...t.logs[date], workoutLog: { completed: true, workoutType: t.logs[date].workoutLog!.workoutType, durationMinutes: t.logs[date].workoutLog!.durationMinutes } };
    const res = await traineePost({ action: 'trainee-self-update', trainee: { id: A.id, name: t.name, currentWeight: t.currentWeight, logs: { [date]: clientDay } } });
    assert.equal(res.status, 200);
    assert.equal((await stored()).logs[date].workoutLog!.workoutTypeId, id);
  });
});
