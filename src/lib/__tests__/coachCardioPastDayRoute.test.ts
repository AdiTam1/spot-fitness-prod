/**
 * Coach edits walks / runs of a past day from the dashboard: a patch that carries only `cardioLog` plus the cardio base
 * the client held. In-process against the local-file store.
 */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { CardioSession, DailyLog } from '@/types/nutrition';
import { buildCardioLog } from '../cardio';
import { buildDayBase } from '../staleMerge';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-coach-cardio-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'coach-cardio-secret';
env.COACH_EMAIL = 'admin@cc.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cc-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
let ac = '';
let tid = '';
const DATE = '2026-08-03';
const walk: CardioSession = { id: 'walk1', intensity: 'slow-walk', durationMinutes: 30 };
const run: CardioSession = { id: 'run1', intensity: 'slow-run', durationMinutes: 20 };

function mk(url: string, ck: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'x-real-ip': `192.0.12.${(n++ % 250) + 1}`, cookie: ck, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const coachSave = async (sessions: CardioSession[], held: DailyLog | undefined): Promise<DailyLog> => {
  const res = await data.POST(
    mk('/api/data', ac, {
      action: 'patch-day-metrics',
      traineeId: tid,
      date: DATE,
      patch: { cardioLog: buildCardioLog(sessions) },
      base: { cardio: buildDayBase(held).cardio ?? [] },
    })
  );
  assert.equal(res.status, 200);
  return (await res.json()).dayLog;
};

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  const reg = await sess.POST(mk('/api/auth/session', '', { action: 'register', name: 'CC', email: 't@cc.test', password: 'Trainee-Pass-1', inviteCode: 'cc-invite' }));
  tid = (await reg.json()).user.id;
  ac = cookieOf(await sess.POST(mk('/api/auth/session', '', { action: 'login', email: 'admin@cc.test', password: 'Admin-Pass-1' })));
  // the trainee may not write this day (limited window + blocked); the coach may
  await store.updateTraineeAtomic(tid, (t) => ({
    ...t,
    activeDateRange: { pastDays: 1, futureDays: 0, limitPast: true },
    blockedDates: [DATE],
    logs: {
      ...t.logs,
      [DATE]: { date: DATE, dayType: 'rest', waterCups: 7, waterGoal: 12, weightKg: 61.5, steps: 4000, meals: {}, cardioLog: buildCardioLog([walk]) },
    },
  }));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('a client that does not hold the day adds a session: the stored one and all other fields stay', async () => {
  const d = await coachSave([run], undefined);
  assert.deepEqual(d.cardioLog?.sessions?.map((s) => s.id).sort(), ['run1', 'walk1']);
  assert.equal(d.cardioLog?.durationMinutes, 50);
  assert.equal(d.waterCups, 7);
  assert.equal(d.weightKg, 61.5);
  assert.equal(d.dayType, 'rest');
  assert.equal(d.steps, 4000);
});

it('a client that holds the day edits and then removes a session', async () => {
  let held = (await store.getSingleTraineeFromServer(tid))!.logs[DATE];
  held = await coachSave(held.cardioLog!.sessions!.map((s) => (s.id === 'walk1' ? { ...s, durationMinutes: 45 } : s)), held);
  assert.equal(held.cardioLog?.sessions?.find((s) => s.id === 'walk1')?.durationMinutes, 45);
  held = await coachSave(held.cardioLog!.sessions!.filter((s) => s.id !== 'run1'), held);
  assert.deepEqual(held.cardioLog?.sessions?.map((s) => s.id), ['walk1']);
});
