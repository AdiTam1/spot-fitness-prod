/**
 * Production fail-closed behaviour of the bootstrap super-admin.
 * With NODE_ENV=production and no COACH_* variables, the old insecure
 * defaults (coach@spot.co.il / 123456 / SPOT2026) must NOT work.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-prod-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'COACH_EMAIL', 'COACH_PASSWORD', 'COACH_INVITE_CODE',
]) delete env[k];
env.NODE_ENV = 'production';
env.AUTH_SECRET = 'integration-test-secret';

let route: typeof import('../../app/api/auth/session/route');
let n = 0;
const call = (body: unknown) =>
  route.POST(
    new NextRequest('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': `192.0.2.${++n}` },
      body: JSON.stringify(body),
    }),
    
  );

before(async () => {
  route = await import('../../app/api/auth/session/route');
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('production without COACH_* env', () => {
  it('rejects the former default admin credentials', async () => {
    const res = await call({ action: 'login', email: 'coach@spot.co.il', password: '123456' });
    assert.equal(res.status, 401);
  });

  it('rejects an empty-credential attempt without crashing', async () => {
    const res = await call({ action: 'login', email: 'coach@spot.co.il', password: ' ' });
    assert.equal(res.status, 400);
  });

  it('does not treat the former default invite code as valid (account stays pending)', async () => {
    const res = await call({
      action: 'register',
      name: 'Prod Trainee',
      email: 'prod1@test.local',
      password: 'Prod-Pass-1',
      inviteCode: 'SPOT2026',
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).isPending, true);
  });
});
