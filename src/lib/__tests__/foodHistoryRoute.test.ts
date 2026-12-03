/** /api/food/history: one malformed entry must not fail the batch (in-process, local-file store). */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-foodhist-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'food-history-secret';
env.COACH_EMAIL = 'admin@foodhist.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'fh-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let cookie = '';

function mk(url: string, method = 'GET', ck?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.19.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (ck) headers.cookie = ck;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'FH Trainee', email: 't@foodhist.test', password: 'Trainee-Pass-1', inviteCode: 'fh-invite',
    })
  );
  cookie = reg.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  assert.ok(cookie);
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const goodItem = {
  id: 'cat-1', name: 'יוגורט', per100g: { calories: 60, protein: 5, carbs: 6, fat: 2 },
  units: [{ label: 'גביע', grams: 150 }],
};

describe('POST /api/food/history', () => {
  it('a malformed entry (numeric barcode, bad source fields) does not fail the whole request', async () => {
    const m = (await import('../../app/api/food/history/route')) as unknown as Record<string, Handler>;
    const res = await m.POST(
      mk('/api/food/history', 'POST', cookie, {
        entries: [
          { item: { ...goodItem, barcode: 7290000000001, source: { x: 1 }, sourceSiteId: '<script>' }, actionKind: 'logged' },
          { item: goodItem, actionKind: 'picked', lastGrams: 150 },
        ],
      })
    );
    assert.equal(res.status, 200);
  });

  it('GET still answers for an authenticated trainee', async () => {
    const m = (await import('../../app/api/food/history/route')) as unknown as Record<string, Handler>;
    const res = await m.GET(mk('/api/food/history', 'GET', cookie));
    assert.equal(res.status, 200);
  });
});
