/**
 * Whose food-pick history /api/food/history reads and writes (GAPS H48 item: a coach adding food
 * for a trainee saw and filled the coach's own history). In-process against the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-history-owner-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'history-owner-secret';
env.COACH_EMAIL = 'admin@hist.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'hist-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let route: Record<string, Handler>;
let n = 0;
const A = { email: 'a@hist.test', password: 'A-Pass-12345', cookie: '', id: '' };
const B = { email: 'b@hist.test', password: 'B-Pass-12345', cookie: '', id: '' };
let adminCookie = '';

function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, cookie, origin: 'http://localhost' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  route = (await import('../../app/api/food/history/route')) as unknown as Record<string, Handler>;
  for (const [u, name] of [[A, 'Trainee A'], [B, 'Trainee B']] as const) {
    const res = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name, email: u.email, password: u.password, inviteCode: 'hist-invite' }));
    u.id = (await res.json()).user.id;
    u.cookie = cookieOf(res);
  }
  adminCookie = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@hist.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveHistoryOwner', () => {
  it('own history without a trainee id, or with the caller id', async () => {
    const { resolveHistoryOwner } = await import('../foodHistoryOwner');
    const me = { id: A.id, email: A.email, name: 'A', role: 'trainee' as const, status: 'active' as const };
    assert.deepEqual(await resolveHistoryOwner(me, undefined), { ok: true, userId: A.id });
    assert.deepEqual(await resolveHistoryOwner(me, A.id), { ok: true, userId: A.id });
  });

  it("a trainee cannot name another trainee", async () => {
    const { resolveHistoryOwner } = await import('../foodHistoryOwner');
    const me = { id: A.id, email: A.email, name: 'A', role: 'trainee' as const, status: 'active' as const };
    const r = await resolveHistoryOwner(me, B.id);
    assert.equal(r.ok, false);
  });

  it("a coach without access to the trainee is refused; one with access gets the trainee's history", async () => {
    const { resolveHistoryOwner } = await import('../foodHistoryOwner');
    const stranger = { id: 'coach-stranger', email: 's@hist.test', name: 'S', role: 'coach' as const, status: 'active' as const };
    const refused = await resolveHistoryOwner(stranger, A.id);
    assert.equal(refused.ok, false);
    const store = await import('../serverStore');
    await store.updateTraineeAtomic(A.id, (t) => ({ ...t, primaryCoachId: 'coach-stranger' }));
    assert.deepEqual(await resolveHistoryOwner(stranger, A.id), { ok: true, userId: A.id });
  });
});

describe('/api/food/history', () => {
  it("GET: a trainee asking for another trainee's history is 403; an admin may read a trainee", async () => {
    assert.equal((await route.GET(mk(`/api/food/history?traineeId=${A.id}`, 'GET', B.cookie))).status, 403);
    assert.equal((await route.GET(mk('/api/food/history', 'GET', B.cookie))).status, 200);
    const adm = await route.GET(mk(`/api/food/history?traineeId=${A.id}`, 'GET', adminCookie));
    assert.equal(adm.status, 200);
    const unknown = await route.GET(mk('/api/food/history?traineeId=nobody-here', 'GET', adminCookie));
    assert.ok([403, 404].includes(unknown.status), `got ${unknown.status}`);
  });

  it("POST: a trainee cannot write into another trainee's history", async () => {
    const item = { name: 'ביצה', per100g: { calories: 150, protein: 12, carbs: 1, fat: 10 } };
    const res = await route.POST(mk('/api/food/history', 'POST', B.cookie, { traineeId: A.id, item }));
    assert.equal(res.status, 403);
    const ok = await route.POST(mk('/api/food/history', 'POST', adminCookie, { traineeId: A.id, item }));
    assert.equal(ok.status, 200);
  });
});
