/**
 * Integration tests for GET /api/food/logged (logged-food search index), in-process against the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { loggedFoodsFixtureLogs } from './fixtures/loggedFoodsFixture';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-logged-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'logged-test-secret';
env.COACH_EMAIL = 'admin@logged.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'logged-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let route: Record<string, Handler>;
let n = 0;
const A = { email: 'a@logged.test', password: 'A-Pass-12345', cookie: '', id: '' };
const B = { email: 'b@logged.test', password: 'B-Pass-12345', cookie: '', id: '' };
let adminCookie = '';

function mk(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const getLogged = (cookie: string, qs = '') => route.GET(mk(`/api/food/logged${qs}`, 'GET', cookie));

async function signUp(u: typeof A, name: string, sess: Record<string, Handler>) {
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', '', { action: 'register', name, email: u.email, password: u.password, inviteCode: 'logged-invite' })
  );
  const json = await res.json();
  u.id = json.user.id;
  u.cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  route = (await import('../../app/api/food/logged/route')) as unknown as Record<string, Handler>;
  await signUp(A, 'Trainee A', sess);
  await signUp(B, 'Trainee B', sess);
  const store = await import('../serverStore');
  await store.updateTraineeAtomic(A.id, (t) => ({ ...t, logs: structuredClone(loggedFoodsFixtureLogs) as unknown as typeof t.logs }));
  const adm = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@logged.test', password: 'Admin-Pass-1' }));
  adminCookie = adm.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('GET /api/food/logged', () => {
  it('requires a session', async () => {
    const res = await getLogged('');
    assert.equal(res.status, 401);
  });

  it("returns the trainee's own index, built from the diary only", async () => {
    const res = await getLogged(A.cookie);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(typeof json.stamp === 'string' && json.stamp.length > 0);
    assert.ok(Array.isArray(json.items) && json.items.length > 0);
    const names = json.items.map((e: { n: string }) => e.n);
    // history snapshots / AI suggestions / pending coach deletions never enter the index
    for (const trap of ['לא ביומן', 'גם לא', 'פריט שנמחק', 'הצעה שלא התקבלה', 'המאמן מחק', 'מצוטט']) {
      assert.ok(!names.includes(trap), `leaked: ${trap}`);
    }
    assert.ok(names.includes('שקשוקה') && names.includes('שמן זית'), 'items and dish components are indexed');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  });

  it('answers unchanged (no items) when the stamp still matches, and a full list after a write', async () => {
    const first = await (await getLogged(A.cookie)).json();
    const again = await (await getLogged(A.cookie, `?since=${first.stamp}`)).json();
    assert.deepEqual(again, { stamp: first.stamp, unchanged: true });

    const store = await import('../serverStore');
    await store.updateTraineeAtomic(A.id, (t) => ({
      ...t,
      logs: {
        ...t.logs,
        '2026-12-01': { date: '2026-12-01', meals: { breakfast: { items: [{ name: 'קוטג׳ 5%', grams: 100, unitLabel: 'גרם', quantity: 1, macros: { calories: 95, protein: 11, carbs: 4, fat: 5 } }] } } },
      } as unknown as typeof t.logs,
    }));
    const after = await (await getLogged(A.cookie, `?since=${first.stamp}`)).json();
    assert.notEqual(after.stamp, first.stamp);
    assert.ok(after.items.some((e: { n: string }) => e.n === 'קוטג׳ 5%'));
  });

  it("a trainee cannot read another trainee's list", async () => {
    const res = await getLogged(B.cookie, `?traineeId=${A.id}`);
    assert.equal(res.status, 403);
    const own = await (await getLogged(B.cookie)).json();
    assert.deepEqual(own.items, []);
  });

  it('an admin reads a trainee by id; a missing id is 400 and an unknown one is refused', async () => {
    const ok = await getLogged(adminCookie, `?traineeId=${A.id}`);
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).items.length > 0);
    assert.equal((await getLogged(adminCookie)).status, 400);
    const unknown = await getLogged(adminCookie, '?traineeId=nobody-here');
    assert.ok([403, 404].includes(unknown.status), `got ${unknown.status}`);
  });
});
