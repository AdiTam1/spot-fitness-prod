/**
 * Every AI call is recorded (tokens, searches, outcome, actor): the shared recorder, the Gemini JSON client,
 * the embedding calls and the web-grounded call, plus the admin endpoint. Network is mocked via fetch.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-aiusage-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET', 'BARCODE_AI_DISABLED',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'ai-usage-secret';
env.COACH_EMAIL = 'admin@aiusage.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'usage-invite';
env.GEMINI_API_KEY = 'test-key-123';

type Handler = (req: NextRequest) => Promise<Response> | Response;
const realFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
let responder: (url: string) => Response | Promise<Response> = () => new Response('{}', { status: 404 });

let log: typeof import('../aiUsageLog');
let traineeCookie = '';
let adminCookie = '';
let n = 0;

const tick = () => new Promise((r) => setTimeout(r, 30));
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function mk(url: string, method = 'GET', cookie?: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `198.19.0.${(n++ % 250) + 1}`, origin: 'http://localhost' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];

before(async () => {
  log = await import('../aiUsageLog');
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  traineeCookie = cookieOf(
    await sess.POST(mk('/api/auth/session', 'POST', undefined, {
      action: 'register', name: 'Usage Trainee', email: 't@aiusage.test', password: 'Trainee-Pass-1', inviteCode: 'usage-invite',
    }))
  );
  adminCookie = cookieOf(
    await sess.POST(mk('/api/auth/session', 'POST', undefined, { action: 'login', email: 'admin@aiusage.test', password: 'Admin-Pass-1' }))
  );
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('generativelanguage.googleapis.com')) return realFetch(input as RequestInfo, init);
    fetchCalls.push({ url, headers: Object.fromEntries(new Headers(init?.headers as HeadersInit).entries()) });
    return responder(url);
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  log.resetAiUsageForTests();
  fetchCalls = [];
});

const summary = async () => log.summarizeAiUsage(await log.loadAiUsageStats(24), 24);

describe('recorder', () => {
  it('records an event with tokens, normalizes numbers, and aggregates it with an estimated cost', async () => {
    log.recordAiUsage({
      module: 'unit_test', kind: 'generate', model: 'gemini-2.5-flash', ok: true, durationMs: 1200,
      inputTokens: 1000, outputTokens: 200, thinkingTokens: 50, actorId: 'u1', actorRole: 'trainee',
    });
    log.recordAiUsage({ module: 'unit_test', kind: 'generate', model: 'gemini-2.5-flash', ok: false, errorKind: 'timeout', durationMs: 800 });
    await tick();
    const s = await summary();
    const line = s.byModule.find((l) => l.key === 'unit_test')!;
    assert.equal(line.calls, 2);
    assert.equal(line.failedCalls, 1);
    assert.equal(line.inputTokens, 1000);
    assert.equal(line.thinkingTokens, 50);
    assert.ok(line.costUsd > 0);
    assert.equal(s.totals.calls, 2);
    assert.equal(s.byActor[0].key, 'u1');
    assert.equal(s.source, 'memory');
  });

  it('never throws on garbage input', () => {
    assert.doesNotThrow(() =>
      log.recordAiUsage({ kind: 'generate', model: undefined as unknown as string, ok: true, durationMs: NaN, inputTokens: -5 })
    );
  });
});

describe('Gemini JSON client', () => {
  it('records tokens (prompt, candidates, thoughts) of a successful call', async () => {
    const { callGeminiJson } = await import('../geminiClient');
    responder = () =>
      json({
        candidates: [{ content: { role: 'model', parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 321, candidatesTokenCount: 45, thoughtsTokenCount: 67, totalTokenCount: 433 },
      });
    const res = await callGeminiJson('test-key-123', 'hello', ['gemini-test-model'], { usageModule: 'unit_json' });
    assert.deepEqual(res.parsed, { ok: true });
    await tick();
    const line = (await summary()).byModule.find((l) => l.key === 'unit_json')!;
    assert.equal(line.calls, 1);
    assert.equal(line.inputTokens, 321);
    assert.equal(line.outputTokens, 45);
    assert.equal(line.thinkingTokens, 67);
  });

  it('records a failed attempt with its error kind', async () => {
    const { callGeminiJson } = await import('../geminiClient');
    responder = () => json({ error: { code: 400, message: 'API key not valid' } }, 400);
    const res = await callGeminiJson('test-key-123', 'hello', ['gemini-test-model'], { usageModule: 'unit_json_fail', totalBudgetMs: 5000 });
    assert.equal(res.parsed, null);
    await tick();
    const line = (await summary()).byModule.find((l) => l.key === 'unit_json_fail');
    assert.ok(line && line.failedCalls >= 1);
  });
});

describe('embeddings', () => {
  it('records a query embedding with estimated tokens, and a catalog batch', async () => {
    const { embedSingleSearchQuery, embedFoodDocumentsBatchDetailed, FOOD_EMBEDDING_DIMS } = await import('../foodSemanticEngine');
    const vec = Array.from({ length: FOOD_EMBEDDING_DIMS }, (_, i) => (i % 7) + 1);
    responder = (url) =>
      url.includes('batchEmbedContents')
        ? json({ embeddings: [{ values: vec }, { values: vec }] })
        : json({ embedding: { values: vec } });
    assert.ok(await embedSingleSearchQuery('קוטג׳ שלוש אחוז'));
    assert.equal((await embedFoodDocumentsBatchDetailed([{ text: 'מוצר א' }, { text: 'מוצר ב' }])).succeededCount, 2);
    await tick();
    const s = await summary();
    const q = s.byModule.find((l) => l.key === 'embed_query')!;
    const c = s.byModule.find((l) => l.key === 'embed_catalog')!;
    assert.equal(q.calls, 1);
    assert.ok(q.inputTokens > 0);
    assert.equal(c.calls, 1);
    assert.ok(c.inputTokens > 0);
    assert.ok(s.totals.estimatedTokenCalls >= 2);
  });
});

describe('web-grounded lookup + admin endpoint', () => {
  it('records tokens, tool tokens and search queries, attributed to the user who triggered it', async () => {
    const answer = {
      no_data: false,
      candidates: [{
        name: 'תערובת לעוגה', brand: 'אשבל', category: 'אפייה', confidence: 'sourced', basis: 'per100g',
        per100: { calories: 382, protein: 1.4, carbs: 85.2, fat: 3.7 }, units: [{ label: 'כף', grams: 15 }],
        barcode_on_page: true, source_urls: ['https://www.shufersal.co.il/p/1'], note: '',
      }],
    };
    responder = () =>
      json({
        candidates: [{
          content: { parts: [{ text: JSON.stringify(answer) }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/x', title: 'shufersal.co.il' } }],
            webSearchQueries: ['7296073294825', 'אשבל תערובת לעוגה'],
          },
        }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 400, thoughtsTokenCount: 700, toolUsePromptTokenCount: 5000 },
      });
    const lookup = (await import('../../app/api/food/ai-lookup/route')) as unknown as Record<string, Handler>;
    const res = await lookup.GET(mk('/api/food/ai-lookup?code=7296073294825', 'GET', traineeCookie));
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.status, 'found');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].headers['x-goog-api-key'], 'test-key-123', 'key travels in a header');
    assert.ok(!fetchCalls[0].url.includes('test-key-123'), 'never in the URL');
    await tick();

    const adminRoute = (await import('../../app/api/admin/ai-usage/route')) as unknown as Record<string, Handler>;
    const denied = await adminRoute.GET(mk('/api/admin/ai-usage', 'GET', traineeCookie));
    assert.equal(denied.status, 403);
    const ok = await adminRoute.GET(mk('/api/admin/ai-usage?hours=24', 'GET', adminCookie));
    assert.equal(ok.status, 200);
    const data = (await ok.json()) as { summary: Awaited<ReturnType<typeof summary>> };
    const line = data.summary.byModule.find((l) => l.key === 'ai_lookup_barcode')!;
    assert.equal(line.calls, 1);
    assert.equal(line.inputTokens + line.toolTokens, 900 + 5000);
    assert.equal(line.outputTokens + line.thinkingTokens, 400 + 700);
    assert.equal(line.searchQueries, 2);
    assert.ok(line.costUsd > 0.028, 'two Gemini-3 search queries alone cost 0.028');
    assert.notEqual(data.summary.byActor[0].key, 'system', 'attributed to the trainee through the request context');
    assert.equal(data.summary.byActor[0].role, 'trainee');

    // per-call detail in the calls log
    const recentRes = await adminRoute.GET(mk('/api/admin/ai-usage?hours=24&recent=10&module=ai_lookup_barcode', 'GET', adminCookie));
    const recent = ((await recentRes.json()) as { recent: Array<Record<string, any>> }).recent;
    assert.equal(recent.length, 1);
    assert.equal(recent[0].module, 'ai_lookup_barcode');
    assert.equal(recent[0].detail.httpStatus, 200);
    assert.deepEqual(recent[0].detail.webSearchQueries, ['7296073294825', 'אשבל תערובת לעוגה']);
    assert.deepEqual(recent[0].detail.sourceDomains, ['shufersal.co.il']);
    assert.ok(recent[0].detail.promptChars > 500);
    assert.ok(recent[0].requestId);

    // full step-by-step trace in the AI center
    const { listAdminAiTraces, getAdminAiTraceDetail } = await import('../aiTracing');
    const list = await listAdminAiTraces({ queueType: 'history', limit: 20 });
    const t = list.traces.find((x) => x.mode === 'barcode-ai');
    assert.ok(t, 'a barcode-ai trace was recorded');
    const detail = (await getAdminAiTraceDetail(t!.id)) as { trace?: Record<string, any> } & Record<string, any>;
    const trace = (detail.trace ?? detail) as Record<string, any>;
    const stages = (trace.stepsTimeline as Array<{ stage: string }>).map((x) => x.stage);
    for (const st of ['request', 'cache', 'quota', 'prompt', 'model_call', 'web_search', 'parse', 'candidate', 'store', 'result']) {
      assert.ok(stages.includes(st), `step ${st} present in ${stages.join(',')}`);
    }
    assert.match(trace.promptText, /9?7296073294825|7296073294825/);
    assert.equal(trace.forensics.geminiAttempts[0].usageMetadata.promptTokenCount, 900);
    assert.deepEqual(trace.forensics.finalResponseSnapshot.searchQueries, ['7296073294825', 'אשבל תערובת לעוגה']);
    assert.equal(trace.forensics.finalResponseSnapshot.items[0].confidence, 'sourced');
    assert.ok(String(trace.forensics.rawGeminiResponseText).includes('תערובת לעוגה'));
    assert.equal(trace.forensics.requestInputs.userId.startsWith('trainee-'), true);
  });
});
