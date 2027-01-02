/**
 * Access-control matrix for every API route, run in-process against the local-file store:
 *  - anonymous callers are refused (401/403) everywhere except the intentionally public endpoints
 *  - a trainee session is refused (403) on every admin/coach-only route
 *  - an admin session is not refused by authentication on admin routes
 *  - cron routes require the CRON_SECRET bearer token
 * Status codes are asserted on authorization outcome only, not on business payloads.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-acl-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'acl-test-secret';
env.COACH_EMAIL = 'admin@acl.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'acl-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let n = 0;
let traineeCookie = '';
let adminCookie = '';

function mk(url: string, method: string, cookie?: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.2.${(n++ % 250) + 1}`, ...extra };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function call(mod: string, method: string, url: string, cookie?: string): Promise<number> {
  const m = (await import(`../../app/api/${mod}/route`)) as unknown as Record<string, Handler>;
  const res = await m[method](mk(url, method, cookie, method === 'POST' ? {} : undefined));
  return res.status;
}

function cookieOf(res: Response): string {
  return res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
}

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'ACL Trainee', email: 'trainee@acl.test', password: 'Trainee-Pass-1', inviteCode: 'acl-invite',
    }),
    
  );
  traineeCookie = cookieOf(reg);
  const adm = await sess.POST(
    mk('/api/auth/session', 'POST', undefined, { action: 'login', email: 'admin@acl.test', password: 'Admin-Pass-1' }),
    
  );
  adminCookie = cookieOf(adm);
  assert.ok(traineeCookie && adminCookie);
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// [module, method, url]
const PROTECTED: Array<[string, string, string]> = [
  ['admin/apk-release', 'GET', '/api/admin/apk-release'],
  ['admin/apk-release', 'POST', '/api/admin/apk-release'],
  ['admin/ai-usage', 'GET', '/api/admin/ai-usage'],
  ['admin/ai-grounding-stats', 'GET', '/api/admin/ai-grounding-stats'],
  ['admin/ai-grounding-review', 'GET', '/api/admin/ai-grounding-review'],
  ['admin/ai-grounding-review', 'POST', '/api/admin/ai-grounding-review'],
  ['admin/ai-review', 'GET', '/api/admin/ai-review'],
  ['admin/ai-review', 'POST', '/api/admin/ai-review'],
  ['admin/monitoring', 'GET', '/api/admin/monitoring'],
  ['admin/monitoring', 'POST', '/api/admin/monitoring'],
  ['admin/scrapers', 'GET', '/api/admin/scrapers'],
  ['admin/scrapers', 'POST', '/api/admin/scrapers'],
  ['admin/catalog-review', 'GET', '/api/admin/catalog-review'],
  ['admin/catalog-merges', 'GET', '/api/admin/catalog-merges'],
  ['admin/catalog-review', 'POST', '/api/admin/catalog-review'],
  ['admin/catalog-merges', 'POST', '/api/admin/catalog-merges'],
  ['ai/analyze-meal', 'POST', '/api/ai/analyze-meal'],
  ['ai/recommend-meal', 'POST', '/api/ai/recommend-meal'],
  ['data', 'GET', '/api/data'],
  ['export/trainee-meals', 'GET', '/api/export/trainee-meals?traineeId=x&from=2026-11-01&to=2026-11-02'],
  ['admin/meals-export', 'GET', '/api/admin/meals-export?traineeId=x&from=2026-11-01&to=2026-11-02'],
  ['data', 'POST', '/api/data'],
  ['food/barcode', 'GET', '/api/food/barcode?code=7290000000001'],
  ['food/ai-lookup', 'GET', '/api/food/ai-lookup?code=7290000000001'],
  ['food/ai-lookup', 'POST', '/api/food/ai-lookup'],
  ['food/density', 'POST', '/api/food/density'],
  ['food/custom', 'GET', '/api/food/custom'],
  ['food/custom', 'POST', '/api/food/custom'],
  ['food/enrich', 'POST', '/api/food/enrich'],
  ['food/history', 'GET', '/api/food/history'],
  ['food/history', 'POST', '/api/food/history'],
  ['food/search', 'GET', '/api/food/search?q=milk'],
  ['media/sign-upload', 'POST', '/api/media/sign-upload'],
  ['media/view', 'GET', '/api/media/view?path=x'],
  ['profile', 'POST', '/api/profile'],
  ['push/coach-alerts', 'POST', '/api/push/coach-alerts'],
  ['push/register', 'POST', '/api/push/register'],
  ['push/send', 'POST', '/api/push/send'],
  ['steps/sync', 'GET', '/api/steps/sync'],
  ['steps/sync', 'POST', '/api/steps/sync'],
];

const ADMIN_OR_COACH_ONLY: Array<[string, string, string]> = [
  ['admin/apk-release', 'GET', '/api/admin/apk-release'],
  ['admin/apk-release', 'POST', '/api/admin/apk-release'],
  ['admin/ai-usage', 'GET', '/api/admin/ai-usage'],
  ['admin/ai-grounding-stats', 'GET', '/api/admin/ai-grounding-stats'],
  ['admin/ai-grounding-review', 'GET', '/api/admin/ai-grounding-review'],
  ['admin/ai-grounding-review', 'POST', '/api/admin/ai-grounding-review'],
  ['admin/meals-export', 'GET', '/api/admin/meals-export?traineeId=x&from=2026-11-01&to=2026-11-02'],
  ['export/trainee-meals', 'GET', '/api/export/trainee-meals?traineeId=x&from=2026-11-01&to=2026-11-02'],
  ['admin/ai-review', 'GET', '/api/admin/ai-review'],
  ['admin/ai-review', 'POST', '/api/admin/ai-review'],
  ['admin/monitoring', 'GET', '/api/admin/monitoring'],
  ['admin/monitoring', 'POST', '/api/admin/monitoring'],
  ['admin/scrapers', 'GET', '/api/admin/scrapers'],
  ['admin/scrapers', 'POST', '/api/admin/scrapers'],
  ['admin/catalog-review', 'GET', '/api/admin/catalog-review'],
  ['admin/catalog-merges', 'GET', '/api/admin/catalog-merges'],
  ['admin/catalog-review', 'POST', '/api/admin/catalog-review'],
  ['admin/catalog-merges', 'POST', '/api/admin/catalog-merges'],
  ['push/coach-alerts', 'POST', '/api/push/coach-alerts'],
  ['push/send', 'POST', '/api/push/send'],
];

describe('anonymous access', () => {
  for (const [mod, method, url] of PROTECTED) {
    it(`${method} ${url.split('?')[0]} refuses anonymous callers`, async () => {
      const status = await call(mod, method, url);
      assert.ok(status === 401 || status === 403, `got ${status}`);
    });
  }

  it('heartbeat is public but reports authenticated:false', async () => {
    const m = (await import('../../app/api/auth/heartbeat/route')) as unknown as Record<string, Handler>;
    const res = await m.GET(mk('/api/auth/heartbeat', 'GET'));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.authenticated, false);
    assert.ok(typeof json.webBuildId === 'string');
  });

  it('a forged cookie is treated as anonymous on protected routes', async () => {
    assert.ok([401, 403].includes(await call('data', 'GET', '/api/data', 'spot_session_token=forged.value')));
  });
});

describe('trainee session on privileged routes', () => {
  it('media/view?raw=1 returns the bytes from our origin instead of the R2 link, for the same people only', async () => {
    const data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
    const own = (await (await data.GET(mk('/api/data', 'GET', traineeCookie))).json()).trainees[0].id as string;
    const media = await import('../mediaServer');
    const view = (await import('../../app/api/media/view/route')) as unknown as Record<string, Handler>;
    const r2Env = { CLOUDFLARE_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', MEDIA_PRIVATE_DRIVER: 'r2' };
    Object.assign(process.env, r2Env);
    media.setMealMediaDownloadForTests(async () => ({ buffer: Buffer.from('img'), mime: 'image/webp' }));
    try {
      const url = (id: string) => `/api/media/view?path=${encodeURIComponent(`trainees/${id}/meal_chat/2026-12-05/photo-1.webp`)}`;
      const plain = await view.GET(mk(url(own), 'GET', traineeCookie));
      assert.equal(plain.status, 307);
      const raw = await view.GET(mk(`${url(own)}&raw=1`, 'GET', traineeCookie));
      assert.equal(raw.status, 200);
      assert.equal(await raw.text(), 'img');
      assert.equal((await view.GET(mk(`${url('someone-else')}&raw=1`, 'GET', traineeCookie))).status, 403);
    } finally {
      media.setMealMediaDownloadForTests(null);
      for (const k of Object.keys(r2Env)) delete process.env[k];
    }
  });

  for (const [mod, method, url] of ADMIN_OR_COACH_ONLY) {
    it(`${method} ${url} is forbidden for a trainee`, async () => {
      assert.equal(await call(mod, method, url, traineeCookie), 403);
    });
  }

  it('a trainee can use their own endpoints (not refused by auth)', async () => {
    for (const [mod, method, url] of [
      ['data', 'GET', '/api/data'],
      ['food/search', 'GET', '/api/food/search?q=milk'],
      ['food/history', 'GET', '/api/food/history'],
    ] as const) {
      const status = await call(mod, method, url, traineeCookie);
      assert.ok(status !== 401 && status !== 403, `${url} -> ${status}`);
    }
  });
});

describe('admin session', () => {
  it('is accepted by the admin routes (any non-auth outcome)', async () => {
    for (const [mod, method, url] of [
      ['admin/apk-release', 'GET', '/api/admin/apk-release'],
      ['admin/ai-usage', 'GET', '/api/admin/ai-usage'],
      ['admin/ai-grounding-stats', 'GET', '/api/admin/ai-grounding-stats'],
      ['admin/ai-grounding-review', 'GET', '/api/admin/ai-grounding-review'],
      ['admin/ai-review', 'GET', '/api/admin/ai-review'],
      ['admin/monitoring', 'GET', '/api/admin/monitoring'],
      ['admin/scrapers', 'GET', '/api/admin/scrapers'],
      ['admin/catalog-review', 'GET', '/api/admin/catalog-review'],
      ['admin/catalog-merges', 'GET', '/api/admin/catalog-merges'],
    ] as const) {
      const status = await call(mod, method, url, adminCookie);
      assert.ok(status !== 401 && status !== 403, `${url} -> ${status}`);
    }
  });
});

describe('cron routes', () => {
  const run = async (mod: string, authorization?: string) => {
    const m = (await import(`../../app/api/${mod}/route`)) as unknown as Record<string, Handler>;
    const res = await m.GET(
      mk(`/api/${mod}`, 'GET', undefined, undefined, authorization ? { authorization } : {}),
      
    );
    return res.status;
  };

  it('fail closed with 500 when CRON_SECRET is not configured', async () => {
    delete env.CRON_SECRET;
    assert.equal(await run('cron/scrapers', 'Bearer anything'), 500);
    assert.equal(await run('cron/telemetry', 'Bearer anything'), 500);
  });

  it('reject missing, wrong and differently-cased bearer tokens with 401', async () => {
    env.CRON_SECRET = 'cron-secret-value';
    for (const mod of ['cron/scrapers', 'cron/telemetry']) {
      assert.equal(await run(mod), 401, `${mod} no header`);
      assert.equal(await run(mod, 'Bearer wrong'), 401, `${mod} wrong`);
      assert.equal(await run(mod, 'bearer cron-secret-value'), 401, `${mod} case`);
      assert.equal(await run(mod, 'cron-secret-value'), 401, `${mod} no scheme`);
    }
  });

  it('telemetry cron accepts the right secret and skips cleanly without a DB', async () => {
    env.CRON_SECRET = 'cron-secret-value';
    const m = (await import('../../app/api/cron/telemetry/route')) as unknown as Record<string, Handler>;
    const res = await m.GET(mk('/api/cron/telemetry', 'GET', undefined, undefined, { authorization: 'Bearer cron-secret-value' }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).skipped, true);
  });
});

describe('POST /api/telemetry/events (public, abuse-limited)', () => {
  const post = async (body: string, extra: Record<string, string> = {}, ip = '198.51.100.77') => {
    const m = (await import('../../app/api/telemetry/events/route')) as unknown as Record<string, Handler>;
    const headers = { 'content-type': 'application/json', 'x-real-ip': ip, ...extra };
    return m.POST(new NextRequest('http://localhost/api/telemetry/events', { method: 'POST', headers, body }));
  };

  it('rejects cross-site, oversized and malformed bodies', async () => {
    assert.equal((await post('{}', { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post('x'.repeat(30_000))).status, 400);
    assert.equal((await post('{not json')).status, 400);
    assert.equal((await post('')).status, 400);
  });

  it('accepts an empty batch without storing anything', async () => {
    const res = await post(JSON.stringify({ sessionId: 's1', events: [] }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accepted, 0);
  });

  it('rate-limits a single source after 30 requests per minute', async () => {
    const ip = '198.51.100.99';
    let last = 0;
    for (let i = 0; i < 32; i++) last = (await post(JSON.stringify({ sessionId: 's', events: [] }), {}, ip)).status;
    assert.equal(last, 429);
  });
});
