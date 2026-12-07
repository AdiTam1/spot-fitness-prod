/**
 * End-to-end tests of the real route handlers against a real Postgres through PostgREST
 * (the exact path supabase-js uses in production). Skipped unless all of these are set:
 *   SPOT_TEST_SUPABASE_URL   e.g. http://127.0.0.1:3011   (PostgREST behind scripts/test-db/rest-proxy.mjs)
 *   SPOT_TEST_SERVICE_KEY    a service_role JWT signed with the PostgREST jwt-secret
 *   SPOT_TEST_ANON_KEY       an anon JWT signed with the same secret
 * Only loopback URLs are accepted (these tests write and delete data). See docs/WORKFLOWS.md.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';

const URL_ = process.env.SPOT_TEST_SUPABASE_URL || '';
const SERVICE = process.env.SPOT_TEST_SERVICE_KEY || '';
const ANON = process.env.SPOT_TEST_ANON_KEY || '';
const enabled = Boolean(URL_ && SERVICE && ANON);
const opts = { skip: enabled ? false : 'SPOT_TEST_SUPABASE_URL / _SERVICE_KEY / _ANON_KEY not set' };

type Handler = (req: NextRequest) => Promise<Response> | Response;
let session: Record<string, Handler>;
let data: Record<string, Handler>;
let supa: typeof import('../supabase');
let n = 0;
const RUN = crypto.randomBytes(3).toString('hex');
const RUN_OCTETS = [parseInt(RUN.slice(0, 2), 16), parseInt(RUN.slice(2, 4), 16)];

const rest = (path: string, init: RequestInit & { key?: string } = {}) =>
  fetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: init.key || SERVICE,
      Authorization: `Bearer ${init.key || SERVICE}`,
      'content-type': 'application/json',
      Prefer: 'return=representation',
      ...(init.headers || {}),
    },
  });

function mk(url: string, method: string, cookie?: string, body?: unknown, extra: Record<string, string> = {}) {
  // Unique source IP per run AND per request: the persistent limiter keeps counters in the DB across runs.
  const headers: Record<string, string> = { 'x-real-ip': `10.${RUN_OCTETS[0]}.${RUN_OCTETS[1]}.${(n % 250) + 1}`, ...extra };
  n++;
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))?.split(';')[0] || '';
const login = (email: string, password: string, extra?: Record<string, string>) =>
  session.POST(mk('/api/auth/session', 'POST', undefined, { action: 'login', email, password }, extra));
const register = (email: string, password = 'Passw0rd-1234') =>
  session.POST(mk('/api/auth/session', 'POST', undefined, { action: 'register', name: `User ${email}`, email, password, inviteCode: 'it-invite' }));
const patch = (cookie: string, date: string, p: Record<string, unknown>, extra?: Record<string, string>) =>
  data.POST(mk('/api/data', 'POST', cookie, { action: 'patch-day-metrics', date, patch: p }, extra));
const getTraineeRow = async (id: string) => (await (await rest(`trainees?id=eq.${id}&select=*`)).json())[0];

before(async () => {
  if (!enabled) return;
  const host = new globalThis.URL(URL_).hostname;
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), `refusing non-loopback SUPABASE URL ${host}`);
  const env = process.env as Record<string, string | undefined>;
  env.SUPABASE_URL = URL_;
  env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  delete env.SUPABASE_ANON_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  env.NODE_ENV = 'test';
  env.AUTH_SECRET = 'supabase-it-secret';
  env.COACH_EMAIL = `admin-${RUN}@it.test`;
  env.COACH_PASSWORD = 'Admin-Pass-1';
  env.COACH_INVITE_CODE = 'it-invite';
  supa = await import('../supabase');
  session = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  assert.equal(supa.isSupabaseConfigured, true);
});
after(async () => {
  if (!enabled) return;
  await rest(`trainees?email=like.*-${RUN}@it.test`, { method: 'DELETE' });
});

describe('PostgREST access control (what a holder of the public anon key can do)', opts, () => {
  for (const table of ['trainees', 'coaches', 'trainee_groups', 'nutrition_templates']) {
    it(`anon key cannot read or write ${table}`, async () => {
      const read = await rest(`${table}?select=*&limit=1`, { key: ANON });
      assert.ok([401, 403].includes(read.status), `read ${read.status}`);
      const write = await rest(table, { key: ANON, method: 'POST', body: JSON.stringify({ id: 'x' }) });
      assert.ok([401, 403].includes(write.status), `write ${write.status}`);
      assert.ok([401, 403].includes((await rest(table, { key: ANON, method: 'DELETE' })).status));
    });
  }

  it('anon key can read the public food catalog but cannot modify it', async () => {
    assert.equal((await rest('food_catalog_items?select=id&limit=1', { key: ANON })).status, 200);
    const del = await rest('food_catalog_items?id=eq.nonexistent', { key: ANON, method: 'DELETE' });
    assert.ok([200, 204, 401, 403].includes(del.status));
    const ins = await rest('food_catalog_items', {
      key: ANON, method: 'POST',
      body: JSON.stringify({ id: `anon-${RUN}`, name: 'n', name_norm: 'n', calories: 1, protein: 1, carbs: 1, fat: 1 }),
    });
    assert.ok([401, 403].includes(ins.status), `anon insert ${ins.status}`);
  });

  it('anon key cannot call privileged RPCs', async () => {
    const res = await rest('rpc/increment_food_pick_counts', { key: ANON, method: 'POST', body: JSON.stringify({ food_ids: ['x'] }) });
    assert.ok([401, 403].includes(res.status), `rpc ${res.status}`);
  });
});

describe('auth routes backed by Postgres', opts, () => {
  it('registers a trainee: scrypt hash in the DB, and login works', async () => {
    const email = `reg-${RUN}@it.test`;
    const res = await register(email);
    assert.equal(res.status, 200);
    const { user } = await res.json();
    const row = await getTraineeRow(user.id);
    assert.match(row.password, /^scrypt\$/);
    assert.equal((await login(email, 'Passw0rd-1234')).status, 200);
    assert.equal((await login(email, 'wrong-pass')).status, 401);
  });

  it('upgrades a legacy HMAC hash to scrypt on successful login (and keeps working)', async () => {
    const email = `legacy-${RUN}@it.test`;
    const { user } = await (await register(email, 'Legacy-Pass-1')).json();
    const legacy = crypto.createHmac('sha256', 'spot-nutrition-os-salt-v1').update('Legacy-Pass-1').digest('hex');
    await rest(`trainees?id=eq.${user.id}`, { method: 'PATCH', body: JSON.stringify({ password: legacy }) });
    assert.equal((await getTraineeRow(user.id)).password, legacy);

    assert.equal((await login(email, 'Legacy-Pass-1')).status, 200);
    const upgraded = (await getTraineeRow(user.id)).password;
    assert.match(upgraded, /^scrypt\$/, 'hash upgraded in the database');
    assert.equal((await login(email, 'Legacy-Pass-1')).status, 200, 'still logs in after upgrade');
    assert.equal((await login(email, 'nope')).status, 401);
  });

  it('upgrades a legacy plaintext password on login', async () => {
    const email = `plain-${RUN}@it.test`;
    const { user } = await (await register(email, 'Plain-Pass-1')).json();
    await rest(`trainees?id=eq.${user.id}`, { method: 'PATCH', body: JSON.stringify({ password: 'Plain-Pass-1' }) });
    assert.equal((await login(email, 'Plain-Pass-1')).status, 200);
    const stored = (await getTraineeRow(user.id)).password;
    assert.match(stored, /^scrypt\$/);
    assert.ok(!JSON.stringify(await getTraineeRow(user.id)).includes('Plain-Pass-1'));
  });

  it('existing accounts with a short legacy password can still log in (policy applies only when setting)', async () => {
    const email = `short-${RUN}@it.test`;
    const { user } = await (await register(email, 'Longer-Pass-1')).json();
    await rest(`trainees?id=eq.${user.id}`, { method: 'PATCH', body: JSON.stringify({ password: 'ab12' }) });
    assert.equal((await login(email, 'ab12')).status, 200);
    assert.match((await getTraineeRow(user.id)).password, /^scrypt\$/, 'upgraded to scrypt on login');
    assert.equal((await login(email, 'ab12')).status, 200);
  });

  it('the password upgrade is compare-and-swap: a stale old value never overwrites a newer password', async () => {
    const email = `cas-${RUN}@it.test`;
    const { user } = await (await register(email, 'Cas-Pass-1')).json();
    const current = (await getTraineeRow(user.id)).password;
    await supa.replacePasswordHashInSupabase('trainees', user.id, 'some-stale-value', 'scrypt$overwritten');
    assert.equal((await getTraineeRow(user.id)).password, current, 'stale swap is a no-op');
    await supa.replacePasswordHashInSupabase('trainees', user.id, current, 'scrypt$replaced');
    assert.equal((await getTraineeRow(user.id)).password, 'scrypt$replaced');
  });

  it('bootstrap admin can log in with the DB connected', async () => {
    const res = await login(process.env.COACH_EMAIL!, 'Admin-Pass-1');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.role, 'admin');
  });

  it('persistent per-account limiter returns 429 + Retry-After after 20 attempts, even from rotating IPs', async () => {
    const email = `brute-${RUN}@it.test`;
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 24; i++) {
      const res = await login(email, `guess-${i}`);
      statuses.push(res.status);
      if (res.status === 429 && !retryAfter) retryAfter = res.headers.get('retry-after');
    }
    assert.deepEqual(statuses.slice(0, 20), Array(20).fill(401));
    assert.deepEqual(statuses.slice(20), [429, 429, 429, 429]);
    assert.ok(Number(retryAfter) >= 1, `Retry-After ${retryAfter}`);
    // other accounts from fresh IPs are unaffected
    assert.equal((await login(`other-${RUN}@it.test`, 'x')).status, 401);
  });
});

describe('/api/data persistence and concurrency (CAS) in Postgres', opts, () => {
  let cookie = '';
  let id = '';
  before(async () => {
    if (!enabled) return;
    const res = await register(`data-${RUN}@it.test`);
    cookie = cookieOf(res);
    id = (await res.json()).user.id;
    assert.ok(cookie && id);
  });

  it('persists a day patch to the trainees row', async () => {
    assert.equal((await patch(cookie, '2026-11-10', { waterCups: 6, sleepHours: 7.5 })).status, 200);
    const row = await getTraineeRow(id);
    assert.equal(row.logs['2026-11-10'].waterCups, 6);
    assert.equal(row.logs['2026-11-10'].sleepHours, 7.5);
  });

  it('keeps every write when 15 patches for different dates race (no lost updates)', async () => {
    const dates = Array.from({ length: 15 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
    const results = await Promise.all(dates.map((d, i) => patch(cookie, d, { waterCups: i + 1 })));
    assert.deepEqual(results.map((r) => r.status), Array(15).fill(200));
    const logs = (await getTraineeRow(id)).logs;
    for (let i = 0; i < dates.length; i++) assert.equal(logs[dates[i]]?.waterCups, i + 1, `date ${dates[i]} lost`);
  });

  it('merges concurrent patches to the same day touching different fields', async () => {
    const date = '2026-09-15';
    const rs = await Promise.all([
      patch(cookie, date, { waterCups: 4 }),
      patch(cookie, date, { sleepHours: 6.5 }),
      patch(cookie, date, { weightKg: 71.4 }),
      patch(cookie, date, { steps: 5000, stepsSource: 'health-connect', stepsSyncedAt: '2026-09-15T10:00:00.000Z' }),
    ]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200]);
    const day = (await getTraineeRow(id)).logs[date];
    assert.equal(day.waterCups, 4);
    assert.equal(day.sleepHours, 6.5);
    assert.equal(day.weightKg, 71.4);
    assert.equal(day.steps, 5000);
  });

  it('idempotency keys are persisted in the database: a replay with a different payload is ignored', async () => {
    const key = { 'x-idempotency-key': `idem-${RUN}-0001` };
    assert.equal((await patch(cookie, '2026-08-01', { waterCups: 3 }, key)).status, 200);
    assert.equal((await patch(cookie, '2026-08-01', { waterCups: 9 }, key)).status, 200);
    assert.equal((await getTraineeRow(id)).logs['2026-08-01'].waterCups, 3);
  });

  it('the roster payload sent to the client never contains the password hash', async () => {
    const res = await data.GET(mk('/api/data', 'GET', cookie));
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('scrypt$'));
    assert.ok(text.includes(`data-${RUN}@it.test`));
  });
});

describe('coach / admin scoping and account control (Postgres)', opts, () => {
  const post = (cookie: string, body: Record<string, unknown>) => data.POST(mk('/api/data', 'POST', cookie, body));
  const roster = async (cookie: string) => {
    const res = await data.GET(mk('/api/data', 'GET', cookie));
    return { status: res.status, text: await res.text() };
  };
  const coaches: Record<string, { email: string; cookie: string; id: string; code: string }> = {};
  const trainees: Record<string, { email: string; cookie: string; id: string }> = {};
  let adminCookie = '';

  before(async () => {
    if (!enabled) return;
    adminCookie = cookieOf(await login(process.env.COACH_EMAIL!, 'Admin-Pass-1'));
    assert.ok(adminCookie);
    for (const k of ['c1', 'c2']) {
      const email = `coach-${k}-${RUN}@it.test`;
      const code = `${k}-${RUN}`.toUpperCase();
      const res = await post(adminCookie, { action: 'admin-create-coach', name: `Coach ${k}`, email, password: 'Coach-Pass-1', inviteCode: code });
      assert.equal(res.status, 200, `create ${k}: ${await res.clone().text()}`);
      const loginRes = await login(email, 'Coach-Pass-1');
      assert.equal(loginRes.status, 200);
      coaches[k] = { email, code, cookie: cookieOf(loginRes), id: (await loginRes.json()).user.id };
    }
    for (const [k, coach] of [['t1', 'c1'], ['t2', 'c2']] as const) {
      const email = `trainee-${k}-${RUN}@it.test`;
      const res = await session.POST(
        mk('/api/auth/session', 'POST', undefined, { action: 'register', name: k, email, password: 'Trainee-Pass-1', inviteCode: coaches[coach].code })
      );
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.isPending, false, 'coach invite code activates the trainee');
      trainees[k] = { email, cookie: cookieOf(res), id: json.user.id };
    }
  });
  after(async () => {
    if (!enabled) return;
    await rest(`trainees?email=like.*-${RUN}@it.test`, { method: 'DELETE' });
    await rest(`coaches?email=like.*-${RUN}@it.test`, { method: 'DELETE' });
  });

  it('assigns each trainee to the coach whose invite code was used', async () => {
    assert.equal((await getTraineeRow(trainees.t1.id)).primary_coach_id, coaches.c1.id);
    assert.equal((await getTraineeRow(trainees.t2.id)).primary_coach_id, coaches.c2.id);
  });

  it('a coach sees only their own trainees in the roster', async () => {
    const c1 = await roster(coaches.c1.cookie);
    assert.equal(c1.status, 200);
    assert.ok(c1.text.includes(trainees.t1.email));
    assert.ok(!c1.text.includes(trainees.t2.email), 'c1 must not see c2 trainee');
    const c2 = await roster(coaches.c2.cookie);
    assert.ok(c2.text.includes(trainees.t2.email) && !c2.text.includes(trainees.t1.email));
    for (const t of [c1.text, c2.text]) assert.ok(!t.includes('scrypt$'));
  });

  it("an admin sees every trainee, still without password hashes", async () => {
    const all = await roster(adminCookie);
    assert.ok(all.text.includes(trainees.t1.email) && all.text.includes(trainees.t2.email));
    assert.ok(!all.text.includes('scrypt$'));
  });

  it("a coach cannot open or modify another coach's trainee", async () => {
    const view = await data.GET(mk(`/api/data?traineeId=${trainees.t2.id}`, 'GET', coaches.c1.cookie));
    assert.equal(view.status, 403);
    assert.equal((await post(coaches.c1.cookie, { action: 'patch-day-metrics', traineeId: trainees.t2.id, date: '2026-07-01', patch: { waterCups: 5 } })).status, 403);
    assert.equal((await post(coaches.c1.cookie, { action: 'update-trainee-status', traineeId: trainees.t2.id, status: 'paused' })).status, 403);
    assert.equal((await post(coaches.c1.cookie, { action: 'force-logout-trainee', traineeId: trainees.t2.id })).status, 403);
    assert.equal((await post(coaches.c1.cookie, { action: 'coach-delete-trainee', deleteTraineeId: trainees.t2.id })).status, 403);
    assert.equal((await getTraineeRow(trainees.t2.id)).status, 'active');
    assert.equal(((await getTraineeRow(trainees.t2.id)).logs || {})['2026-07-01'], undefined);
  });

  it('a coach may edit their own trainee', async () => {
    assert.equal((await post(coaches.c1.cookie, { action: 'patch-day-metrics', traineeId: trainees.t1.id, date: '2026-07-02', patch: { waterCups: 8 } })).status, 200);
    assert.equal((await getTraineeRow(trainees.t1.id)).logs['2026-07-02'].waterCups, 8);
  });

  it('a coach cannot use admin-only actions', async () => {
    for (const body of [
      { action: 'admin-create-coach', name: 'x', email: `evil-${RUN}@it.test`, password: 'Evil-Pass-1', inviteCode: 'EVIL' },
      { action: 'admin-delete-coach', coachId: coaches.c2.id },
      { action: 'admin-update-coach-status', coachId: coaches.c2.id, status: 'paused' },
      { action: 'admin-update-app-policy', androidBlockedUpToVersionCode: 99999 },
    ]) {
      const res = await post(coaches.c1.cookie, body);
      assert.equal(res.status, 403, `${body.action} -> ${res.status}`);
    }
    assert.equal((await (await rest(`coaches?id=eq.${coaches.c2.id}&select=status`)).json())[0].status, 'active');
  });

  it('pausing a trainee blocks their live session and their login immediately', async () => {
    const res = await post(coaches.c1.cookie, { action: 'update-trainee-status', traineeId: trainees.t1.id, status: 'paused' });
    assert.equal(res.status, 200);
    assert.equal((await roster(trainees.t1.cookie)).status, 403, 'existing cookie rejected');
    assert.equal((await login(trainees.t1.email, 'Trainee-Pass-1')).status, 403, 'new login rejected');
    await post(coaches.c1.cookie, { action: 'update-trainee-status', traineeId: trainees.t1.id, status: 'active' });
    assert.equal((await login(trainees.t1.email, 'Trainee-Pass-1')).status, 200, 'works again once reactivated');
  });

  it('force-logout revokes old sessions (session_version) but not a fresh login', async () => {
    const before = trainees.t2.cookie;
    assert.equal((await roster(before)).status, 200);
    const res = await post(coaches.c2.cookie, { action: 'force-logout-trainee', traineeId: trainees.t2.id });
    assert.equal(res.status, 200);
    assert.ok([401, 403].includes((await roster(before)).status), 'old cookie must be rejected');
    const fresh = await login(trainees.t2.email, 'Trainee-Pass-1');
    assert.equal(fresh.status, 200);
    assert.equal((await roster(cookieOf(fresh))).status, 200);
  });

  it('changing a coach password revokes that coach\'s existing sessions', async () => {
    const old = coaches.c2.cookie;
    assert.equal((await roster(old)).status, 200);
    const res = await post(adminCookie, { action: 'admin-update-coach-credentials', coachId: coaches.c2.id, password: 'New-Coach-Pass-2' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok([401, 403].includes((await roster(old)).status));
    assert.equal((await login(coaches.c2.email, 'Coach-Pass-1')).status, 401);
    assert.equal((await login(coaches.c2.email, 'New-Coach-Pass-2')).status, 200);
    assert.match((await (await rest(`coaches?id=eq.${coaches.c2.id}&select=password`)).json())[0].password, /^scrypt\$/);
  });
});
