/**
 * Background analyze-meal jobs must apply their result at most once per jobId, even when the same job is
 * delivered twice (client auto-retry on 502/503/504 while the first request is still running).
 * In-process against the local-file store, built-in Hebrew text engine (no Gemini key, no outbound calls).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-analyze-idem-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'GEMINI_API_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'analyze-idem-secret';
env.COACH_EMAIL = 'admin@idem.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'idem-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let sess: Record<string, Handler>;
let analyze: Record<string, Handler>;
let data: Record<string, Handler>;
let cookie = '';
let traineeId = '';
let ip = 0;
const DATE = '2026-03-02';

const mk = (url: string, method: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'x-real-ip': `198.51.100.${(ip++ % 250) + 1}`, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

const bgBody = (jobId: string) => ({
  mode: 'analyze',
  textPrompt: '120 גרם בננה',
  traineeId,
  date: DATE,
  mealSlotId: 'meal-1',
  backgroundJob: { jobId, traineeId, date: DATE, mealSlotId: 'meal-1', mealSlotName: 'ארוחת בוקר', mode: 'text', summaryHint: '120 גרם בננה' },
});

async function mealItems(): Promise<unknown[]> {
  const res = await data.GET(mk('/api/data?fullHistory=1', 'GET'));
  const t = (await res.json()).trainees[0];
  return t.logs?.[DATE]?.meals?.['meal-1']?.items ?? [];
}

before(async () => {
  sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  analyze = (await import('../../app/api/ai/analyze-meal/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
});

// The analyze quota is per user (3/min for trainees), so every test registers its own trainee.
async function registerTrainee(email: string): Promise<void> {
  const res = await sess.POST(
    new NextRequest('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'x-real-ip': `203.0.113.${(ip++ % 250) + 1}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'register', name: 'Idem Trainee', email, password: 'Trainee-Pass-1', inviteCode: 'idem-invite' }),
    })
  );
  assert.equal(res.status, 200);
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  traineeId = (await res.json()).user.id;
}

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('analyze-meal background job idempotency', () => {
  it('applies a result once when the same jobId is delivered twice concurrently', async () => {
    await registerTrainee('idem1@test.local');
    const [a, b] = await Promise.all([
      analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-dup-1'))),
      analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-dup-1'))),
    ]);
    // The second copy is either answered "still running" (202) or, if the first already finished, "already completed".
    for (const r of [a, b]) assert.ok(r.status === 200 || r.status === 202, `unexpected status ${r.status}`);
    assert.equal((await mealItems()).length, 1, 'same jobId must append exactly one item');
  });

  it('answers a sequential replay of a completed job without appending again', async () => {
    await registerTrainee('idem2@test.local');
    assert.equal((await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-dup-1')))).status, 200);
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-dup-1')));
    const json = await res.json();
    assert.equal(json.alreadyCompleted, true);
    assert.equal((await mealItems()).length, 1);
  });

  it('a different jobId is a new, intentional request and does append (by design)', async () => {
    await registerTrainee('idem3@test.local');
    assert.equal((await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-a')))).status, 200);
    assert.equal((await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-b')))).status, 200);
    assert.equal((await mealItems()).length, 2);
  });

  const seedJob = async (jobId: string, heartbeatAgeMs: number) => {
    const { updateTraineeAtomic } = await import('../serverStore');
    const at = new Date(Date.now() - heartbeatAgeMs).toISOString();
    await updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      pendingAiJobs: [
        { id: jobId, targetTraineeId: traineeId, date: DATE, mealSlotId: 'meal-1', mealSlotName: 'ארוחת בוקר', mode: 'text', status: 'processing', startedAt: at, lastHeartbeatAt: at, acknowledged: false },
      ],
    }));
  };

  it('answers 202 and does not analyse again while the same job is running (fresh heartbeat)', async () => {
    await registerTrainee('idem4@test.local');
    await seedJob('aijob-running', 1_000);
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-running')));
    assert.equal(res.status, 202);
    assert.equal((await res.json()).inProgress, true);
    assert.equal((await mealItems()).length, 0, 'the duplicate must not write anything');
  });

  it('takes over a job whose heartbeat is stale (the first request is gone)', async () => {
    await registerTrainee('idem5@test.local');
    await seedJob('aijob-stale', 60_000);
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', bgBody('aijob-stale')));
    assert.equal(res.status, 200);
    assert.equal((await mealItems()).length, 1);
  });
});
