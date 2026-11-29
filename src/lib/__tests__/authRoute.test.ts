/**
 * Integration tests for /api/auth/session, run in-process against the app's
 * local-file store (no Supabase configured). The store path is
 * <cwd>/.data, so we chdir into a temp dir BEFORE importing the app modules.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-auth-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
delete env.SUPABASE_URL;
delete env.SUPABASE_SERVICE_ROLE_KEY;
delete env.SUPABASE_ANON_KEY;
delete env.NEXT_PUBLIC_SUPABASE_URL;
delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'integration-test-secret';
env.COACH_EMAIL = 'Admin@Test.Local';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'inv-test-1';

type Route = typeof import('../../app/api/auth/session/route');
let route: Route;
let ipCounter = 0;

function req(
  method: 'GET' | 'POST' | 'DELETE',
  body?: unknown,
  opts: { cookie?: string; headers?: Record<string, string>; ip?: string; raw?: string } = {}
): NextRequest {
  const headers: Record<string, string> = {
    'x-real-ip': opts.ip ?? `198.51.100.${(ipCounter++ % 250) + 1}`,
    ...(opts.headers || {}),
  };
  if (body !== undefined || opts.raw !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  return new NextRequest('http://localhost/api/auth/session', {
    method,
    headers,
    body: opts.raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
}

function sessionCookie(res: Response): string | null {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='));
  if (!raw) return null;
  const pair = raw.split(';')[0];
  return pair === 'spot_session_token=' ? null : pair;
}

const post = (body: unknown, opts?: Parameters<typeof req>[2]) => route.POST(req('POST', body, opts));
const login = (email: string, password: string, opts?: Parameters<typeof req>[2]) =>
  post({ action: 'login', email, password }, opts);
const register = (over: Record<string, unknown> = {}) =>
  post({
    action: 'register',
    name: 'Test Trainee',
    email: 'trainee1@test.local',
    password: 'Trainee-Pass-1',
    inviteCode: 'INV-TEST-1',
    ...over,
  });

before(async () => {
  route = await import('../../app/api/auth/session/route');
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('/api/auth/session: anonymous and validation', () => {
  it('GET without a cookie returns user:null (not an error)', async () => {
    const res = await route.GET(req('GET'));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user, null);
  });

  it('rejects malformed JSON, unknown actions and missing credentials', async () => {
    const bad = await route.POST(req('POST', undefined, { raw: '{not json' }));
    assert.equal(bad.status, 400);
    assert.equal((await post({ action: 'drop-tables' })).status, 400);
    assert.equal((await login('', '')).status, 400);
    assert.equal((await login('a@b.c', '')).status, 400);
  });

  it('blocks cross-site POSTs (CSRF)', async () => {
    const res = await login('admin@test.local', 'Admin-Pass-1', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(res.status, 403);
    assert.equal(sessionCookie(res), null);
  });
});

describe('/api/auth/session: bootstrap admin login', () => {
  it('logs the admin in (case-insensitive email) and sets an httpOnly session cookie', async () => {
    const res = await login('ADMIN@test.local', 'Admin-Pass-1');
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.user.role, 'admin');
    assert.equal(json.user.id, 'coach-admin');
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!;
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=lax/i);
    assert.ok(sessionCookie(res));
  });

  it('rejects a wrong password and an unknown account with the same generic 401', async () => {
    const wrong = await login('admin@test.local', 'nope');
    const unknown = await login('ghost@test.local', 'Admin-Pass-1');
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json(), 'no user enumeration');
    assert.equal(sessionCookie(wrong), null);
  });

  it('GET with the admin cookie restores the session', async () => {
    const cookie = sessionCookie(await login('admin@test.local', 'Admin-Pass-1'))!;
    const res = await route.GET(req('GET', undefined, { cookie }));
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.user.role, 'admin');
  });

  it('rejects a forged cookie', async () => {
    const res = await route.GET(req('GET', undefined, { cookie: 'spot_session_token=abc.def' }));
    assert.equal((await res.json()).user, null);
  });
});

describe('/api/auth/session: trainee registration and login', () => {
  it('validates registration input', async () => {
    assert.equal((await register({ name: '' })).status, 400);
    assert.equal((await register({ email: 'not-an-email' })).status, 400);
    assert.equal((await register({ password: 'abc' })).status, 400);
    // minimum length is 8 (after trimming)
    const short = await register({ email: 'short1@test.local', password: 'Abcdef1' });
    assert.equal(short.status, 400);
    assert.match((await short.json()).error, /8/);
    assert.equal((await register({ email: 'short2@test.local', password: '   1234567   ' })).status, 400, 'whitespace does not count');
    assert.equal((await register({ email: 'exact8@test.local', password: 'Abcdef12' })).status, 200);
  });

  it('registers with the owner invite code as active, stores a scrypt hash, and sets a cookie', async () => {
    const res = await register();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.isPending, false);
    assert.equal(json.user.role, 'trainee');
    assert.ok(sessionCookie(res));

    const db = JSON.parse(fs.readFileSync(path.join(tmp, '.data', 'spot-server-db.json'), 'utf8'));
    const stored = db.trainees.find((t: { email: string }) => t.email === 'trainee1@test.local');
    assert.ok(stored, 'trainee persisted');
    assert.match(stored.password, /^scrypt\$/, 'password must be stored as scrypt, never plaintext');
    assert.ok(!JSON.stringify(db).includes('Trainee-Pass-1'), 'plaintext password must not appear in the store');
  });

  it('rejects duplicate emails, including the admin email', async () => {
    assert.equal((await register()).status, 409);
    assert.equal((await register({ email: 'admin@test.local' })).status, 409);
  });

  it('registers without a valid invite as pending: no cookie, and login is refused with 403', async () => {
    const res = await register({ email: 'pending1@test.local', inviteCode: 'WRONG-CODE' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.isPending, true);
    assert.equal(sessionCookie(res), null);

    const attempt = await login('pending1@test.local', 'Trainee-Pass-1');
    assert.equal(attempt.status, 403);
    assert.equal((await attempt.json()).isPending, true);
    assert.equal(sessionCookie(attempt), null);
  });

  it('logs an active trainee in, restores the session and signs out', async () => {
    const ok = await login('Trainee1@Test.Local', 'Trainee-Pass-1');
    assert.equal(ok.status, 200);
    const cookie = sessionCookie(ok)!;
    assert.ok(cookie);

    const restored = await route.GET(req('GET', undefined, { cookie }));
    assert.equal((await restored.json()).user.email, 'trainee1@test.local');

    const out = await route.DELETE(req('DELETE', undefined, { cookie }));
    assert.ok([200, 204].includes(out.status), `logout status ${out.status}`);

    assert.equal((await login('trainee1@test.local', 'wrong')).status, 401);
  });
});

describe('/api/auth/session: brute-force limiter', () => {
  it('returns 429 after 12 attempts from one IP within a minute, but not for other IPs', async () => {
    const ip = '203.0.113.200';
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await login('x@test.local', `bad${i}`, { ip })).status);
    assert.deepEqual(statuses.slice(0, 12), Array(12).fill(401));
    assert.deepEqual(statuses.slice(12), [429, 429]);
    assert.equal((await login('x@test.local', 'bad', { ip: '203.0.113.201' })).status, 401);
  });
});
