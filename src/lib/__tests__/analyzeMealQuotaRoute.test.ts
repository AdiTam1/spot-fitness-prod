/**
 * Route-level tests for the AI quota flow of /api/ai/analyze-meal (in-process, local-file store, stubbed
 * Gemini HTTP). Persistent limiter falls back to memory here, so refunds (DB RPC) are not asserted; the
 * charge/refund wrapper itself is covered by chargedCall.test.ts.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-analyze-it-'));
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
env.GEMINI_API_KEY = 'test-key-not-real';

type AnalyzeRoute = typeof import('../../app/api/ai/analyze-meal/route');
type AuthRoute = typeof import('../../app/api/auth/session/route');
let analyze: AnalyzeRoute;
let rl: typeof import('../../lib/roleRateLimit');
let cookie = '';
let userId = '';
let auth: AuthRoute;
let ipCounter = 0;
let geminiCalls = 0;
const realFetch = globalThis.fetch;

function analyzeReq(body: unknown, raw?: string, extra: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost/api/ai/analyze-meal', {
    method: 'POST',
    headers: {
      'x-real-ip': `203.0.113.${(ipCounter++ % 250) + 1}`,
      'content-type': 'application/json',
      cookie,
      ...extra,
    },
    body: raw ?? JSON.stringify(body),
  });
}

before(async () => {
  // Any outbound Gemini call is counted and answered with a provider error.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/generativelanguage|googleapis/.test(url)) {
      geminiCalls++;
      return new Response(JSON.stringify({ error: { code: 503, message: 'unavailable', status: 'UNAVAILABLE' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;

  auth = await import('../../app/api/auth/session/route');
  analyze = await import('../../app/api/ai/analyze-meal/route');
  rl = await import('../../lib/roleRateLimit');
  ({ cookie, userId } = await registerTrainee('quota1@test.local', '198.51.100.9'));
});

async function registerTrainee(email: string, ip: string): Promise<{ cookie: string; userId: string }> {
  const res = await auth.POST(
    new NextRequest('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'x-real-ip': ip, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'register',
        name: 'Quota Trainee',
        email,
        password: 'Trainee-Pass-1',
        inviteCode: 'INV-TEST-1',
      }),
    })
  );
  assert.equal(res.status, 200);
  const raw = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='));
  assert.ok(raw);
  return { cookie: raw.split(';')[0], userId: (await res.json()).user.id };
}

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const PERSIST_USER = () => ({ id: userId, role: 'trainee' as const });

describe('/api/ai/analyze-meal quota flow', () => {
  it('malformed JSON (400) and oversized bodies (413) do not spend hour/day quota or reach Gemini', async () => {
    const bad = await analyze.POST(analyzeReq(undefined, '{not json'));
    assert.equal(bad.status, 400);

    const big = await analyze.POST(analyzeReq(undefined, '{}', { 'content-length': String(50 * 1024 * 1024) }));
    assert.equal(big.status, 413);

    assert.equal(geminiCalls, 0);
    // Exactly one persistent hit is still available to charge from a clean slate.
    const probe = await rl.consumeRoleRateLimit(PERSIST_USER(), 'ai_analyze', 'persistent');
    assert.equal(probe.allowed, true);
    assert.equal(probe.remainingHour, rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee.perHour - 1);
  });

  it('a request that reaches Gemini charges the persistent quota once, even when Gemini fails', async () => {
    const before = await rl.consumeRoleRateLimit(PERSIST_USER(), 'ai_analyze', 'persistent');
    const remainingBefore = before.remainingHour as number;
    const res = await analyze.POST(analyzeReq({ mode: 'analyze', textPrompt: 'ביצה קשה ושתי פרוסות לחם' }));
    assert.notEqual(res.status, 429);
    assert.ok(geminiCalls >= 1, 'stubbed Gemini was called');
    const after2 = await rl.consumeRoleRateLimit(PERSIST_USER(), 'ai_analyze', 'persistent');
    // before-probe consumed 1, the request consumed exactly 1 (not one per Gemini attempt), probe consumed 1.
    assert.equal(after2.remainingHour, remainingBefore - 2);
  });

  it('a correction while the AI is down changes a clear request and refuses an unclear one', async () => {
    // Own user: the tests above spent the minute window.
    ({ cookie, userId } = await registerTrainee('fallback1@test.local', '198.51.100.11'));
    const mk = (id: string, name: string, grams: number, calories: number, components?: unknown[]) => ({
      id, name, grams, quantity: 1, unitLabel: `${grams} גרם`, source: 'manual', macros: { calories, protein: 5, carbs: 10, fat: 3 }, ...(components ? { components } : {}),
    });
    const baseItems = [mk('t', 'טוסט', 300, 800, [mk('a', 'חלה', 240, 600), mk('b', 'גבינה', 60, 200)]), mk('s', 'סלט', 200, 60)];
    const ok = await analyze.POST(analyzeReq({ mode: 'adjust-meal', baseItems, adjustmentPrompt: 'הטוסט היה 150 גרם' }));
    assert.equal(ok.status, 200);
    const items = (await ok.json()).items;
    assert.equal(items[0].grams, 150);
    assert.equal(items[0].macros.calories, 400);
    assert.deepEqual(items[0].components.map((c: { grams: number }) => c.grams), [120, 30]);
    assert.equal(items[1].aiEngine, undefined, 'an untouched item is not marked as AI');

    const unclear = await analyze.POST(analyzeReq({ mode: 'adjust-meal', baseItems, adjustmentPrompt: 'היה גם 30 גרם טחינה' }));
    assert.equal(unclear.status, 422);
    assert.match((await unclear.json()).error, /הארוחה לא שונתה/);
  });

  it('returns 429 from inside the pipeline when the hour budget is exhausted, without calling Gemini', async () => {
    // Fresh user so the minute window (spent by the tests above) is not what blocks.
    const other = await registerTrainee('quota2@test.local', '198.51.100.10');
    cookie = other.cookie;
    userId = other.userId;
    const q = rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee;
    for (let i = 0; i < q.perHour + 2; i++) {
      await rl.consumeRoleRateLimit(PERSIST_USER(), 'ai_analyze', 'persistent');
    }
    const callsBefore = geminiCalls;
    const res = await analyze.POST(analyzeReq({ mode: 'analyze', textPrompt: 'אורז ועוף' }));
    assert.equal(res.status, 429);
    const json = await res.json();
    assert.equal(json.rateLimit.scope, 'ai_analyze');
    assert.ok(['hour', 'day'].includes(json.rateLimit.window));
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    assert.equal(geminiCalls, callsBefore, 'Gemini is not called once the budget is spent');
  });
});
