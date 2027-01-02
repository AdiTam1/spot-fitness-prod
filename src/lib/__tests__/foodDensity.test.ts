/** Serving tool portions: the estimate itself and POST /api/food/density, in-process on the local-file store. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const originalCwd = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-density-'));
process.chdir(tmp);
const env = process.env as Record<string, string | undefined>;
for (const k of Object.keys(env)) if (/SUPABASE/.test(k)) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'density-secret';
env.COACH_EMAIL = 'admin@density.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'density-invite';
env.GEMINI_API_KEY = 'test-key-not-real';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let route: Record<string, Handler>;
let cookie = '';
let n = 0;
let calls = 0;
let answer = '{"gramsPerMl":0.75}';
const realFetch = globalThis.fetch;
const mk = (url: string, body: unknown, c = cookie, origin = 'http://localhost') =>
  new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'x-real-ip': `198.18.1.${(n++ % 250) + 1}`, origin, host: 'localhost', 'content-type': 'application/json', ...(c ? { cookie: c } : {}) },
    body: JSON.stringify(body),
  });
const ask = async (name: unknown) => {
  const r = await route.POST(mk('/api/food/density', { name }));
  return { http: r.status, ...((await r.json()) as Record<string, any>) } as Record<string, any>;
};

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!/generativelanguage/.test(String(input instanceof Request ? input.url : input))) return realFetch(input, init);
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const r = await sess.POST(mk('/api/auth/session', { action: 'register', name: 'D', email: 'd@density.test', password: 'D-Pass-12345', inviteCode: 'density-invite' }, ''));
  cookie = r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  route = (await import('../../app/api/food/density/route')) as unknown as Record<string, Handler>;
});
beforeEach(async () => {
  calls = 0;
  const rl = await import('../roleRateLimit');
  rl.ROLE_RATE_LIMIT_POLICIES.ai_product_lookup.byRole.trainee = { perMinute: 100, perHour: 100, perDay: 100 };
});
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('portion estimate', () => {
  it('the same box weighs differently with rice, leaves and soup, rounded like an estimate', async () => {
    const { estimatePortionGrams, toolsWithVolume, validDensity } = await import('../servingToolPortion');
    assert.equal(estimatePortionGrams(1150, 0.5, 0.75), 430);
    assert.equal(estimatePortionGrams(1150, 0.5, 0.15), 85);
    assert.equal(estimatePortionGrams(1150, 1, 1), 1150);
    assert.equal(estimatePortionGrams(15, 0.25, 0.15), 1);
    assert.deepEqual([0, 5, NaN, null, '0.5'].map(validDensity), [null, null, null, null, null]);
    assert.deepEqual(toolsWithVolume([{ id: 'a', name: 'a', kind: 'box' }, { id: 'b', name: 'b', kind: 'box', volumeMl: 5 }]).map((t) => t.id), ['b']);
  });
});

describe('POST /api/food/density', () => {
  it('asks the AI once per food, also for spelling variants and parallel requests', async () => {
    answer = '{"gramsPerMl":0.75}';
    const both = await Promise.all([ask('אורז לבן מבושל'), ask('אורז לבן מבושל')]);
    assert.deepEqual(both.map((x) => x.gramsPerMl), [0.75, 0.75]);
    assert.equal((await ask(' אורז  לבן, מבושל ')).gramsPerMl, 0.75);
    assert.equal(calls, 1);
  });
  it('an impossible or missing answer is not used and not remembered', async () => {
    for (const bad of ['{"gramsPerMl":null}', '{"gramsPerMl":75}']) {
      answer = bad;
      assert.equal((await ask('מאכל מוזר')).status, 'unavailable', bad);
    }
    answer = '{"gramsPerMl":0.4}';
    assert.equal((await ask('מאכל מוזר')).gramsPerMl, 0.4);
  });
  it('refuses bad names and foreign origins; the quota covers only new foods', async () => {
    for (const bad of ['', '123', 7, null]) assert.equal((await ask(bad)).http, 400, String(bad));
    assert.equal((await route.POST(mk('/api/food/density', { name: 'לחם' }, cookie, 'https://evil.test'))).status, 403);
    assert.equal(calls, 0);
    const rl = await import('../roleRateLimit');
    rl.ROLE_RATE_LIMIT_POLICIES.ai_product_lookup.byRole.trainee = { perMinute: 0, perHour: 0, perDay: 0 };
    assert.equal((await ask('מאכל חדש')).status, 'quota');
    assert.equal((await ask('אורז לבן מבושל')).status, 'ok');
    assert.equal(calls, 0);
  });
});
