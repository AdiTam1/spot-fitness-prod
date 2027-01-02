/**
 * AI meal correction: the app route (`adjust-meal` with optional new photos) and the MCP path
 * (correct_meal_analysis -> commit_ai_analysis, including attaching analysed photos to the meal).
 * In-process against the local store; Gemini HTTP is stubbed and every request to it is captured,
 * images are served from an in-memory media backend.
 */
import type { LoggedFoodItem } from '@/types/nutrition';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-correction-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'correction-test-secret';
env.COACH_EMAIL = 'admin@correction.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'correction-invite';
env.MCP_AGENT_TOKENS_ENABLED = 'true';
env.GEMINI_API_KEY = 'test-key-not-real';
delete env.MCP_POC_TOKEN;
delete env.MCP_POC_TRAINEE_ID;

type Handler = (req: NextRequest) => Promise<Response> | Response;
type Part = { text?: string; inlineData?: { mimeType: string; data: string } };
let mcp: Record<string, Handler>;
let mgmt: Record<string, Handler>;
let sess: Record<string, Handler>;
let analyze: Record<string, Handler>;
let store: typeof import('../serverStore');
let n = 0;
let rpcId = 0;
let k = 0;
let u = 0;
const PASSWORD = 'M-Pass-12345';
const slotId = 'slot-b';
const blobs = new Map<string, { buffer: Buffer; mime: string }>();
let png: string;
const realFetch = globalThis.fetch;

/** Every Gemini request (its parts) and the answer the next ones get. */
const geminiRequests: Part[][] = [];
type StubItem = { name: string; grams: number; calories: number; protein?: number; carbs?: number; fat?: number; raw?: Record<string, unknown> };
/** When set, Gemini answers with this exact text (e.g. a JSON cut in the middle). */
let geminiRawText: string | null = null;
/** When true, a raw (cut) answer comes back with no finishReason at all, as reported for some models. */
let omitFinishReason = false;
/** One-shot answers, used in order before geminiRawText (null = the normal stub answer). */
const geminiRawQueue: Array<string | null> = [];
/** generationConfig of the last Gemini request. */
let lastGenerationConfig: Record<string, unknown> | undefined;
/** When true, a request that sets maxOutputTokens is refused like a model that does not accept the value. */
let refuseOutputCeiling = false;
let geminiItems: StubItem[] = [{ name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 }];

/** The stub's suggestedExtras. */
let geminiExtras: Record<string, unknown>[] = [];

function geminiAnswer() {
  const items = geminiItems.map((it) => {
    const f = 100 / it.grams;
    const protein = it.protein ?? 8;
    const carbs = it.carbs ?? 40;
    const fat = it.fat ?? 6;
    return {
      name: it.name,
      unitLabel: `${it.grams} גרם`,
      quantity: 1,
      grams: it.grams,
      fromUserText: true,
      inputConfidence: 'reported',
      per100g: { calories: it.calories * f, protein: protein * f, carbs: carbs * f, fat: fat * f },
      macros: { calories: it.calories, protein, carbs, fat },
      ...(it.raw || {}),
    };
  });
  return { summary: 'stub', items, ...(geminiExtras.length ? { suggestedExtras: geminiExtras } : {}) };
}

function mk(url: string, method: string, headers: Record<string, string>, body?: unknown) {
  const h: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const rpc = (method: string, params: unknown, token: string) =>
  mcp.POST(mk('/api/mcp', 'POST', { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, { jsonrpc: '2.0', id: ++rpcId, method, params }));
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await rpc('tools/call', { name, arguments: args }, token);
  const j = await res.json();
  return { status: res.status, raw: JSON.stringify(j), isError: Boolean(j.result?.isError), text: String(j.result?.content?.[0]?.text ?? ''), data: j.result?.structuredContent as Record<string, any> | undefined };
}
const key = () => `corr-key-${String(++k).padStart(6, '0')}`;

interface User { id: string; cookie: string; token: string }
async function makeUser(preset: 'food_diary' | 'full_access' = 'full_access'): Promise<User> {
  const i = ++u;
  const res = await sess.POST(mk('/api/auth/session', 'POST', {}, { action: 'register', name: `Corr ${i}`, email: `c${i}@correction.test`, password: PASSWORD, inviteCode: 'correction-invite' }));
  const id = (await res.json()).user.id as string;
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  const r = await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'create', name: preset, preset, password: PASSWORD, acknowledgedNoPaste: true, promptSentToAgent: true }));
  const j = await r.json();
  assert.equal(r.status, 201, JSON.stringify(j).slice(0, 300));
  const slots = [{ id: slotId, name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } }];
  await store.updateTraineeAtomic(id, (t) => ({
    ...t,
    workoutTemplate: { ...t.workoutTemplate, meals: slots },
    restTemplate: { ...(t as any).restTemplate, meals: slots },
  }));
  return { id, cookie, token: j.token };
}

async function upload(user: User, purpose?: 'general' | 'meal'): Promise<string> {
  const up = await call(user.token, 'upload_image', { data_base64: png, ...(purpose ? { purpose } : {}) });
  assert.equal(up.isError, false, up.raw);
  return up.data!.image_id as string;
}

const textOf = (parts: Part[]) => parts.filter((p) => p.text).map((p) => p.text).join('\n');
const imageLabels = (parts: Part[]) =>
  parts
    .map((p, i) => (p.inlineData ? parts[i - 1]?.text ?? '' : null))
    .filter((x): x is string => x !== null);
const lastRequest = () => geminiRequests[geminiRequests.length - 1];
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });

before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/generativelanguage|googleapis/.test(url)) {
      const body = JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : '{}')));
      geminiRequests.push((body.contents?.[0]?.parts ?? []) as Part[]);
      lastGenerationConfig = body.generationConfig;
      if (refuseOutputCeiling && body.generationConfig?.maxOutputTokens) {
        return new Response(JSON.stringify({ error: { code: 400, message: 'max_output_tokens is out of range', status: 'INVALID_ARGUMENT' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const raw = geminiRawQueue.length > 0 ? geminiRawQueue.shift()! : geminiRawText;
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: raw ?? JSON.stringify(geminiAnswer()) }] }, ...(raw && omitFinishReason ? {} : { finishReason: raw ? 'MAX_TOKENS' : 'STOP' }) }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;

  sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  analyze = (await import('../../app/api/ai/analyze-meal/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  const media = await import('../mcpMedia');
  media.setAgentMediaBackendForTests({
    put: async (p, b, m) => { blobs.set(p, { buffer: b, mime: m }); return true; },
    get: async (p) => blobs.get(p) ?? null,
    remove: async (p) => { blobs.delete(p); },
  });
  (await import('../mediaServer')).setMealMediaDownloadForTests(async (p) => blobs.get(p) ?? null);
  // Many AI calls per trainee in a few seconds: lift the per-minute quota (the quota itself is covered elsewhere).
  const rl = await import('../roleRateLimit');
  rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee = { perMinute: 1000, perHour: 1000, perDay: 1000 };
  const sharp = (await import('sharp')).default;
  png = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3a3' } }).png().toBuffer()).toString('base64');
});
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('app route: AI correction with optional new photos', () => {
  const base = [{ id: 'b1', name: 'פסטה ברוטב עגבניות', unitLabel: 'גרם', quantity: 200, grams: 200, macros: { calories: 300, protein: 8, carbs: 40, fat: 6 } }];
  const post = (user: User, body: Record<string, unknown>) =>
    analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, body));

  it('new vs original: only the listed photo is "new", the other is context', async () => {
    const user = await makeUser();
    const sharp = (await import('sharp')).default;
    const other = (await sharp({ create: { width: 20, height: 20, channels: 3, background: '#33a' } }).png().toBuffer()).toString('base64');
    const original = `data:image/png;base64,${png}`;
    const newPhoto = `data:image/png;base64,${other}`;
    geminiItems = [{ name: 'אורז לבן מבושל', grams: 150, calories: 195 }, { name: 'סלט ירקות', grams: 100, calories: 40 }];
    const res = await post(user, {
      mode: 'adjust-meal',
      baseItems: base,
      imageDataUrls: [newPhoto, original],
      contextParams: { correctionPhotoUrls: [newPhoto] },
    });
    const j = await res.json();
    assert.equal(res.status, 200, JSON.stringify(j).slice(0, 300));
    const labels = imageLabels(lastRequest());
    assert.equal(labels.length, 2);
    assert.match(labels[0], /^תמונה חדשה לתיקון 1/);
    assert.match(labels[1], /^תמונה מקורית \(הקשר בלבד\) 2/);
    // Photo-only correction: no text needed, the prompt says the photos are the correction.
    assert.match(textOf(lastRequest()), /לא כתב הוראת תיקון/);
    assert.equal((j.items as unknown[]).length, 2);
  });

  it('refuses a correction with neither text nor a new photo (original photos alone are not a correction)', async () => {
    const user = await makeUser();
    const before = geminiRequests.length;
    const res = await post(user, {
      mode: 'adjust-meal',
      baseItems: base,
      imageDataUrls: [`data:image/png;base64,${png}`],
      contextParams: { correctionPhotoUrls: ['data:image/png;base64,somethingElse'] },
    });
    assert.equal(res.status, 400);
    assert.equal(geminiRequests.length, before, 'no AI call, no quota used');
  });

  it('a ticked photo is the focus, with or without text; the others stay context', async () => {
    const user = await makeUser();
    const sharp = (await import('sharp')).default;
    const other = `data:image/png;base64,${(await sharp({ create: { width: 20, height: 20, channels: 3, background: '#a33' } }).png().toBuffer()).toString('base64')}`;
    const ticked = `data:image/png;base64,${png}`;
    for (const adjustmentPrompt of [undefined, 'הפסטה 150 גרם']) {
      const res = await post(user, { mode: 'adjust-meal', baseItems: base, adjustmentPrompt, imageDataUrls: [other, ticked], contextParams: { focusPhotoUrls: [ticked] } });
      assert.equal(res.status, 200, JSON.stringify(await res.json()).slice(0, 300));
      const labels = imageLabels(lastRequest());
      assert.match(labels[0], /^תמונה מקורית/);
      assert.match(labels[1], /^תמונה שהמתאמן סימן 2/);
      assert.match(textOf(lastRequest()), /סימן 1 מהתמונות/);
      assert.doesNotMatch(textOf(lastRequest()), /תמונות חדשות לתיקון/);
    }
    const gone = await post(user, { mode: 'adjust-meal', baseItems: base, imageDataUrls: [other], contextParams: { focusPhotoUrls: [ticked] } });
    assert.equal(gone.status, 400, 'a ticked photo that was not sent is not a correction');
  });

  it('older clients (no correctionPhotoUrls) keep the old behaviour: same labels, no new-photo block', async () => {
    const user = await makeUser();
    const res = await post(user, { mode: 'adjust-meal', baseItems: base, imageDataUrls: [`data:image/png;base64,${png}`] });
    assert.equal(res.status, 200);
    assert.match(imageLabels(lastRequest())[0], /^תמונה מהארוחה 1/);
    assert.doesNotMatch(textOf(lastRequest()), /תמונות חדשות לתיקון/, 'original photos are not presented as new evidence');
  });
});

describe('MCP: correct_meal_analysis and photos on commit', () => {
  it('only tokens with AI access list the tool', async () => {
    const full = await makeUser('full_access');
    const food = await makeUser('food_diary');
    const names = async (t: string) => ((await (await rpc('tools/list', {}, t)).json()).result.tools as { name: string }[]).map((x) => x.name);
    assert.ok((await names(full.token)).includes('correct_meal_analysis'));
    assert.ok(!(await names(food.token)).includes('correct_meal_analysis'));
  });

  it('corrects a proposal with text + a new photo, then commit saves it and attaches all analysed photos', async () => {
    const user = await makeUser();
    const imgA = await upload(user);
    const imgB = await upload(user);
    geminiItems = [{ name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 }];
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה', image_ids: [imgA] });
    assert.equal(an.isError, false, an.raw);

    geminiItems = [{ name: 'אורז לבן מבושל', grams: 150, calories: 195 }];
    const before = geminiRequests.length;
    const cor = await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'זה אורז ולא פסטה', image_ids: [imgB] });
    assert.equal(cor.isError, false, cor.raw);
    assert.equal(geminiRequests.length, before + 1, 'one AI call for the correction');
    const parts = lastRequest();
    const labels = imageLabels(parts);
    assert.equal(labels.length, 2, labels.join(' | '));
    assert.match(labels[0], /תמונה חדשה לתיקון/);
    assert.match(labels[1], /תמונה מקורית/);
    assert.match(textOf(parts), /זה אורז ולא פסטה/);
    assert.match(textOf(parts), /פסטה ברוטב עגבניות/, 'the previous items are the base');
    assert.equal(cor.data!.replaces_meal, undefined);
    assert.notEqual(cor.data!.analysis_id, an.data!.analysis_id);
    assert.equal((cor.data!.items as Array<{ name: string }>)[0].name, 'אורז לבן מבושל');

    const day0 = await call(user.token, 'get_day', {});
    assert.equal(day0.data!.slots.find((s: any) => s.slot_id === slotId)?.items?.length ?? 0, 0, 'correction saves nothing');

    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
    assert.equal(c.data!.replaced, false);
    assert.equal(c.data!.photos_attached, 2);
    const photos = await call(user.token, 'get_meal_photos', { meal_slot_id: slotId });
    assert.equal(photos.data!.count, 2);
    const t = await store.getSingleTraineeFromServer(user.id);
    const tracked = new Set((t!.agentUploads || []).map((e) => e.path));
    assert.ok(!tracked.has(imgA) && !tracked.has(imgB), 'attached uploads leave the sweep list, so they are never deleted');
    assert.ok(blobs.has(imgA) && blobs.has(imgB));
  });

  it('analyze_meal -> commit attaches the photo (no second upload), attach_photos=false skips it', async () => {
    const user = await makeUser();
    const img = await upload(user);
    geminiItems = [{ name: 'שקשוקה', grams: 250, calories: 280 }];
    const an = await call(user.token, 'analyze_meal', { image_ids: [img] });
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.data!.photos_attached, 1, c.raw);
    assert.match(c.text, /1 photos attached/);

    const user2 = await makeUser();
    const img2 = await upload(user2);
    const an2 = await call(user2.token, 'analyze_meal', { image_ids: [img2] });
    const c2 = await call(user2.token, 'commit_ai_analysis', { analysis_id: an2.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key(), attach_photos: false });
    assert.equal(c2.data!.photos_attached, 0);
    assert.equal((await call(user2.token, 'get_meal_photos', { meal_slot_id: slotId })).data!.count, 0);
  });

  it('a swept (no longer tracked) analysis photo is skipped, and the 8-photo cap is respected', async () => {
    const user = await makeUser();
    const gone = await upload(user);
    const kept = await upload(user);
    geminiItems = [{ name: 'טוסט', grams: 120, calories: 300 }];
    const an = await call(user.token, 'analyze_meal', { image_ids: [gone, kept] });
    // The sweep already deleted one of them.
    await store.updateTraineeAtomic(user.id, (t) => ({ ...t, agentUploads: (t.agentUploads || []).filter((e) => e.path !== gone) }));
    // The meal already has 7 photos.
    const date = today();
    await store.updateTraineeAtomic(user.id, (t) => {
      const day = t.logs?.[date] ?? ({ date, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {} } as any);
      const urls = Array.from({ length: 7 }, (_, i) => `data:image/png;base64,${png}${'A'.repeat(i)}`);
      return {
        ...t,
        logs: { ...t.logs, [date]: { ...day, meals: { ...day.meals, [slotId]: { mealSlotId: slotId, items: [{ id: 'x1', name: 'קפה', grams: 200, quantity: 200, unitLabel: 'גרם', source: 'manual', macros: { calories: 10, protein: 1, carbs: 1, fat: 0 } }], photoDataUrls: urls, photoDataUrl: urls[0], updatedAt: '' } } } },
      };
    });
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
    assert.equal(c.data!.photos_attached, 1);
    assert.match(String(c.data!.photos_note), /no longer available/);
    assert.equal((await call(user.token, 'get_meal_photos', { meal_slot_id: slotId })).data!.count, 8);

    const more = await upload(user);
    const an2 = await call(user.token, 'analyze_meal', { image_ids: [more] });
    const c2 = await call(user.token, 'commit_ai_analysis', { analysis_id: an2.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c2.data!.photos_attached, 0);
    assert.match(String(c2.data!.photos_note), /at most 8/);
  });

  it('corrects a LOGGED meal: original photos go along, commit replaces the items, history and idempotency hold', async () => {
    const user = await makeUser();
    const img = await upload(user);
    geminiItems = [
      { name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 },
      { name: 'סלט ירקות', grams: 100, calories: 40 },
    ];
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה וסלט', image_ids: [img] });
    const c0 = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key(), meal_time: '08:30' });
    assert.equal(c0.isError, false, c0.raw);
    const salad = (c0.data!.added as Array<{ id: string; name: string }>).find((x) => x.name === 'סלט ירקות')!;

    geminiItems = [
      { name: 'אורז לבן מבושל', grams: 150, calories: 195 },
      { name: 'סלט ירקות', grams: 100, calories: 40 },
    ];
    const cor = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'הפסטה היא בעצם אורז 150 גרם' });
    assert.equal(cor.isError, false, cor.raw);
    const labels = imageLabels(lastRequest());
    assert.equal(labels.length, 1, 'the meal photo is sent as context');
    assert.match(labels[0], /^תמונה מהארוחה 1/, 'no new photos: the route keeps the legacy label');
    assert.deepEqual(cor.data!.replaces_meal, { date: today(), meal_slot_id: slotId });
    assert.equal(cor.data!.routing_hint, undefined, 'a changed food is a real correction');

    // Wrong target / partial save are refused.
    assert.match((await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: 'slot-x', idempotency_key: key() })).text, /INVALID_INPUT/);
    assert.match((await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key(), item_indexes: [0] })).text, /INVALID_INPUT/);

    const k1 = key();
    const c1 = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: k1 });
    assert.equal(c1.isError, false, c1.raw);
    assert.equal(c1.data!.replaced, true);
    assert.match(c1.text, /Meal replaced/);
    const t = await store.getSingleTraineeFromServer(user.id);
    const meal = t!.logs[today()].meals[slotId];
    assert.deepEqual(meal.items.map((i) => i.name).sort(), ['אורז לבן מבושל', 'סלט ירקות'].sort());
    assert.equal(meal.items.find((i) => i.name === 'סלט ירקות')!.id, salad.id, 'an untouched item keeps its id');
    assert.equal(meal.items.find((i) => i.name === 'אורז לבן מבושל')!.itemTime, undefined);
    assert.equal(meal.history![0].kind, 'ai_adjust', 'history is newest first');
    assert.equal(meal.photoDataUrls?.length, 1, 'no duplicate photo');

    const replay = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: k1 });
    assert.equal(replay.data!.replayed, true);
    const again = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.match(again.text, /MEAL_CHANGED/, 'the same correction cannot be applied twice');

    // A later correction of the same meal carries the earlier one as history (as the app does).
    const cor2 = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'בלי סלט' });
    assert.equal(cor2.isError, false, cor2.raw);
    assert.equal(cor2.data!.routing_hint.code, 'USE_REMOVE_FOOD_ITEM');
    assert.match(cor2.text, /remove_food_item/, 'also in the text, for clients that show only text');
    assert.match(textOf(lastRequest()), /היסטוריית תיקונים[\s\S]*הפסטה היא בעצם אורז 150 גרם/);
  });

  it('MEAL_CHANGED when the meal changed between the correction and the commit', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'חביתה', grams: 120, calories: 200 }];
    const an = await call(user.token, 'analyze_meal', { text: 'חביתה' });
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const cor = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'שתי ביצים' });
    assert.equal(cor.isError, false, cor.raw);
    const add = await call(user.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: slotId, grams: 30, name: 'לחם', per_100g: { calories: 250, protein: 9, carbs: 48, fat: 3 } });
    assert.equal(add.isError, false, add.raw);
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.match(c.text, /MEAL_CHANGED/);
  });

  it('a coach edit the user has not seen blocks the replacement until the user decided', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'יוגורט', grams: 150, calories: 120 }];
    const an = await call(user.token, 'analyze_meal', { text: 'יוגורט' });
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const cor = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'יוגורט 3%' });
    await store.updateTraineeAtomic(user.id, (t) => {
      const day = t.logs[today()];
      const meal = day.meals[slotId];
      return { ...t, logs: { ...t.logs, [today()]: { ...day, meals: { ...day.meals, [slotId]: { ...meal, items: meal.items.map((i) => ({ ...i, coachBadge: 'edited' as const })) } } } } };
    });
    const blocked = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.match(blocked.text, /COACH_EDIT_UNSEEN/);
    const token = blocked.data!.coach_edit_decision_token as string;
    const ok = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key(), coach_edit_decision_token: token });
    assert.equal(ok.isError, false, ok.raw);
    const meal = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId];
    assert.ok(meal.items.every((i) => !i.coachBadge), 'badges cleared after the user decided');
  });

  it('scoped correction (item_ids) and photo-only correction reach the route as in the app', async () => {
    const user = await makeUser();
    geminiItems = [
      { name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 },
      { name: 'סלט ירקות', grams: 100, calories: 40 },
    ];
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה וסלט' });
    const c0 = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const pasta = (c0.data!.added as Array<{ id: string; name: string }>).find((x) => x.name.startsWith('פסטה'))!;
    geminiItems = [{ name: 'פסטה ברוטב עגבניות', grams: 300, calories: 450 }];
    const cor = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'הפסטה 300 גרם', item_ids: [pasta.id] });
    assert.equal(cor.isError, false, cor.raw);
    assert.match(textOf(lastRequest()), /מצב תיקון ממוקד/);
    const names = (cor.data!.items as Array<{ name: string }>).map((x) => x.name);
    assert.ok(names.includes('סלט ירקות'), 'locked items stay in the whole-meal proposal');

    const img = await upload(user);
    const photoOnly = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, image_ids: [img] });
    assert.equal(photoOnly.isError, false, photoOnly.raw);
    assert.match(imageLabels(lastRequest())[0], /תמונה חדשה לתיקון/);
  });

  it('removal hint: by words or by a part that disappeared, only for a logged meal', async () => {
    const { removalRoutingHint } = await import('../mcpAi');
    const dish = [{ components: [{}, {}, {}] }];
    for (const s of ['תוריד רק את השמן', 'בלי שמן', 'לא היה שמן', 'no oil', 'Remove the oil']) assert.ok(removalRoutingHint(s, dish, dish), s);
    for (const s of ['השמן היה 5 גרם', 'the rice is 120 g', 'not sure, maybe noodles']) assert.equal(removalRoutingHint(s, dish, dish), undefined, s);
    assert.ok(removalRoutingHint('השמן מיותר', dish, [{ components: [{}, {}] }]), 'one part fewer');

    const user = await makeUser();
    geminiItems = [{ name: 'פסטה', grams: 200, calories: 300 }, { name: 'סלט ירקות', grams: 100, calories: 40 }];
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה וסלט' });
    geminiItems = [{ name: 'פסטה', grams: 200, calories: 300 }];
    const cor = await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'בלי סלט' });
    assert.equal(cor.isError, false, cor.raw);
    assert.equal(cor.data!.routing_hint, undefined, 'nothing is in the diary yet');
  });

  it('input validation', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'בננה', grams: 120, calories: 105 }];
    const an = await call(user.token, 'analyze_meal', { text: 'בננה' });
    const id = an.data!.analysis_id as string;
    const before = geminiRequests.length;
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: id })).text, /INVALID_INPUT/, 'needs text or images');
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: id, meal_slot_id: slotId, text: 'x' })).text, /INVALID_INPUT/, 'one source only');
    assert.match((await call(user.token, 'correct_meal_analysis', { text: 'x' })).text, /INVALID_INPUT/, 'a source is required');
    assert.match((await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'x' })).text, /NOT_FOUND/, 'empty meal');
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: id, text: 'x', image_ids: ['trainees/someone-else/agent_upload/2026-01-01/img-abcdef12.png'] })).text, /INVALID_INPUT/);
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: id, text: 'x', item_ids: ['a'] })).text, /INVALID_INPUT/);
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: `${id.slice(0, -2)}xx`, text: 'x' })).text, /INVALID_INPUT/);
    assert.equal(geminiRequests.length, before, 'invalid input never reaches the AI');
  });
});

describe('MCP parity: per-item AI data, history kind, meal context (spec items 4-6)', () => {
  it('commit keeps unit, quantity, input confidence, fromUserText and up to 20 components', async () => {
    const user = await makeUser();
    const comps = Array.from({ length: 20 }, (_, i) => ({
      name: `רכיב ${i + 1}`, unitLabel: '10 גרם', quantity: 1, grams: 10, inputConfidence: 'visual-estimate', componentRole: 'ingredient',
      per100g: { calories: 100, protein: 5, carbs: 10, fat: 4 }, macros: { calories: 10, protein: 0.5, carbs: 1, fat: 0.4 },
    }));
    geminiItems = [{ name: 'קערת פוקי', grams: 200, calories: 200, raw: { unitLabel: 'קערה (200 גרם)', quantity: 1, inputConfidence: 'reported', fromUserText: true, components: comps } }];
    const an = await call(user.token, 'analyze_meal', { text: 'קערת פוקי אחת' });
    assert.equal(an.isError, false, an.raw);
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
    const item = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].items[0];
    assert.notEqual(item.unitLabel, 'גרם', 'the serving unit the route produced survives the proposal');
    assert.match(item.unitLabel, /200 גרם/);
    assert.equal(item.quantity, 1);
    assert.equal(item.inputConfidence, 'reported');
    assert.equal(item.fromUserText, true);
    assert.equal(item.components?.length, 20, 'was cut to 12 before');
  });

  it('components beyond the cap are cut and the parent is re-summed from what is kept', async () => {
    const { proposalRoundTripForTests } = await import('../mcpAi');
    const comp = (i: number) => ({ id: `c${i}`, name: `רכיב ${i}`, unitLabel: 'גרם', quantity: 10, grams: 10, source: 'ai-text' as const, macros: { calories: 10, protein: 1, carbs: 1, fat: 0.5 } });
    const parent = { id: 'p', name: 'מנה', unitLabel: 'מנה', quantity: 1, grams: 250, source: 'ai-text' as const, macros: { calories: 250, protein: 25, carbs: 25, fat: 12.5 }, components: Array.from({ length: 25 }, (_, i) => comp(i)) };
    const out = proposalRoundTripForTests(parent);
    assert.equal(out.components?.length, 20);
    assert.equal(out.macros.calories, 200);
    assert.equal(out.grams, 200);
    assert.equal(out.unitLabel, 'גרם', 'a re-summed parent falls back to grams');
    assert.equal(out.per100g?.calories, 100);
  });

  it('the commit is an ai_analyze history event with a short prompt, the engine and photo hashes only', async () => {
    const user = await makeUser();
    const img = await upload(user);
    geminiItems = [{ name: 'שקשוקה', grams: 250, calories: 280 }];
    const longText = 'שקשוקה עם שתי ביצים '.repeat(20).slice(0, 400);
    const an = await call(user.token, 'analyze_meal', { text: longText, image_ids: [img] });
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const meal = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId];
    const ev = meal.history![0];
    assert.equal(ev.kind, 'ai_analyze');
    assert.equal(ev.aiDetail?.mode, 'photo');
    assert.ok((ev.aiDetail?.prompt || '').length > 0 && (ev.aiDetail?.prompt || '').length <= 200);
    assert.ok(ev.aiDetail?.engine);
    assert.equal(ev.aiDetail?.photos?.length, 1);
    assert.doesNotMatch(JSON.stringify(ev), /base64|\/api\/media|trainees\//, 'no image data or URLs in history');
    const hash = ev.aiDetail!.photos![0].hash;
    assert.ok(meal.photoStore?.[hash], 'the photo store resolves the hash, like after an app analysis');
  });

  it('analyze_meal with meal_slot_id sees what is already logged there and writes nothing', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'חביתה', grams: 120, calories: 200 }];
    const an0 = await call(user.token, 'analyze_meal', { text: 'חביתה' });
    await call(user.token, 'commit_ai_analysis', { analysis_id: an0.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const before = JSON.stringify((await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId]);

    geminiItems = [{ name: 'לחם מחמצת', grams: 60, calories: 150 }];
    const an = await call(user.token, 'analyze_meal', { text: 'ועוד פרוסת לחם', meal_slot_id: slotId });
    assert.equal(an.isError, false, an.raw);
    const prompt = textOf(lastRequest());
    assert.match(prompt, /אל תכפיל פריטים שכבר רשומים/);
    assert.match(prompt, /חביתה/);
    const t = (await store.getSingleTraineeFromServer(user.id))!;
    assert.equal(JSON.stringify(t.logs[today()].meals[slotId]), before, 'the route did not write the proposal');
    assert.equal((t.pendingAiJobs || []).length, 0);
    assert.match((await call(user.token, 'analyze_meal', { text: 'x', meal_slot_id: slotId, date: '2026-13-40' })).text, /INVALID_INPUT/);
  });
});

describe('proposal lifetime: 6 hours, with reminder times for the agent', () => {
  it('analyze and correct answers carry the deadline and two reminders; commit works within it', async () => {
    const { proposalExpiry, PROPOSAL_TTL_S } = await import('../mcpAi');
    assert.equal(PROPOSAL_TTL_S, 6 * 3600);
    const e = proposalExpiry(new Date('2026-12-18T10:00:00Z')); // 12:00 Israel time
    assert.equal(e.expires_in_minutes, 360);
    assert.equal(e.expires_at, '2026-12-18T16:00:00.000Z');
    assert.equal(e.expires_at_israel, '2026-12-18 18:00');
    assert.deepEqual(e.remind_user_at, [{ minutes_left: 120, at_israel: '2026-12-18 16:00' }, { minutes_left: 30, at_israel: '2026-12-18 17:30' }]);
    assert.match(e.expiry_note, /2 hours before \(16:00\) and again 30 minutes before \(17:30\)/);

    const user = await makeUser();
    geminiItems = [{ name: 'בננה', grams: 120, calories: 105 }];
    const an = await call(user.token, 'analyze_meal', { text: 'בננה' });
    assert.equal(an.data!.expires_in_minutes, 360);
    assert.equal((an.data!.remind_user_at as unknown[]).length, 2);
    const cor = await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'בננה קטנה 90 גרם' });
    assert.equal(cor.data!.expires_in_minutes, 360);
    assert.ok(cor.data!.expiry_note);
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
  });
});

describe('itemization: every component with its own amount, nothing merged or lost silently', () => {
  it('the analysis and correction prompts forbid merging and summing', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'סלט', grams: 190, calories: 120 }];
    const an = await call(user.token, 'analyze_meal', { text: 'סלט: 100 גרם עגבנייה, 80 גרם מלפפון, 10 גרם שמן זית' });
    assert.equal(an.isError, false, an.raw);
    const p1 = textOf(lastRequest());
    assert.match(p1, /פירוט מלא — לעולם לא סיכום/);
    assert.match(p1, /אל תחבר שני פריטים או מרכיבים לשורה אחת/);
    assert.match(p1, /כל אחד מהם מתחת ל-10 קק״ל/);
    assert.match(p1, /כל פריט של \*\*10 קק״ל ומעלה\*\*[^\n]*תמיד שורה משלו/);
    await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'המלפפון 60 גרם' });
    const p2 = textOf(lastRequest());
    assert.match(p2, /8א\. \*\*פירוט מלא/);
    assert.doesNotMatch(p2, /ומאוחדים/);
  });

  it('decimal grams survive the proposal and the commit', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'שמן זית', grams: 7.5, calories: 66, protein: 0, carbs: 0, fat: 7.5 }];
    const an = await call(user.token, 'analyze_meal', { text: '7.5 גרם שמן זית' });
    assert.equal((an.data!.items as Array<{ grams: number }>)[0].grams, 7.5);
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const item = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].items[0];
    assert.equal(item.grams, 7.5);
  });

  it('an item without grams from the AI is flagged instead of silently becoming 100 g', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'טחינה', grams: 30, calories: 180, raw: { grams: 0, macros: { calories: 0, protein: 0, carbs: 0, fat: 0 } } }];
    const an = await call(user.token, 'analyze_meal', { text: 'טחינה' });
    assert.deepEqual(an.data!.grams_warning?.items, ['טחינה']);
    assert.match(String(an.data!.grams_warning?.message), /placeholder/);
  });

  it('a cut AI answer reaches the app (truncated) and the agent (incomplete_warning)', async () => {
    const user = await makeUser();
    // More components than the route keeps.
    const comps = Array.from({ length: 24 }, (_, i) => ({ name: `רכיב ${i + 1}`, unitLabel: 'גרם', quantity: 5, grams: 5, per100g: { calories: 100, protein: 1, carbs: 1, fat: 1 }, macros: { calories: 5, protein: 0.1, carbs: 0.1, fat: 0.1 } }));
    geminiItems = [{ name: 'סלט גדול', grams: 120, calories: 120, raw: { components: comps } }];
    const an = await call(user.token, 'analyze_meal', { text: 'סלט גדול' });
    assert.match(String(an.data!.incomplete_warning), /"סלט גדול" had more than 20 components; only the first 20 were kept/);

    // A JSON answer cut in the middle: the complete items are kept and the cut is reported.
    geminiItems = [];
    geminiRawText =
      '{"summary":"x","items":[{"name":"לחם","unitLabel":"גרם","quantity":60,"grams":60,"per100g":{"calories":250,"protein":9,"carbs":48,"fat":3},"macros":{"calories":150,"protein":5.4,"carbs":28.8,"fat":1.8}},{"name":"חומ';
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'לחם וחומוס' }));
    const j = await res.json();
    geminiRawText = null;
    assert.equal(res.status, 200, JSON.stringify(j).slice(0, 200));
    // The continuation was cut again (same stub answer): still incomplete, and the message says how many arrived.
    assert.equal(j.truncated, true);
    assert.deepEqual(j.incomplete, { reason: 'cut', kept: 1 });
    assert.equal((j.items as Array<{ name: string }>).length, 1);
    assert.match(textOf(lastRequest()), /המשך תשובה שנקטעה[\s\S]*לחם \(60 גרם\)/);
  });

  it('a cut answer is completed by one continuation call; the output ceiling is sent', async () => {
    const user = await makeUser();
    const cut =
      '{"summary":"x","items":[{"name":"לחם","unitLabel":"גרם","quantity":60,"grams":60,"per100g":{"calories":250,"protein":9,"carbs":48,"fat":3},"macros":{"calories":150,"protein":5.4,"carbs":28.8,"fat":1.8}},{"name":"חומ';
    geminiRawQueue.push(cut);
    // The continuation answers with the missing item (and repeats the bread, which must not be duplicated).
    geminiItems = [{ name: 'לחם', grams: 60, calories: 150 }, { name: 'חומוס', grams: 100, calories: 170 }];
    const before = geminiRequests.length;
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'לחם וחומוס' }));
    const j = await res.json();
    assert.equal(res.status, 200, JSON.stringify(j).slice(0, 200));
    assert.equal(geminiRequests.length, before + 2, 'one continuation call');
    assert.equal(j.truncated, undefined);
    assert.deepEqual((j.items as Array<{ name: string }>).map((i) => i.name).sort(), ['חומוס', 'לחם'].sort());
    assert.equal(lastGenerationConfig?.maxOutputTokens, 65535);
  });

  it('notice wording: how many items arrived, which dish lost components, which items had no grams', async () => {
    const { aiCompletenessMessages } = await import('../aiCompleteness');
    const m = aiCompletenessMessages({ truncated: true, incomplete: { reason: 'cut', kept: 7, componentsCutDish: 'סלט', componentsKept: 20 }, gramsMissing: ['טחינה'] }, 'ארוחת צהריים');
    assert.equal(m.length, 3);
    assert.match(m[0].message, /עבור ארוחת צהריים .*נשמרו 7 פריטים שלמים — ייתכן שהיו עוד אחריהם/);
    assert.match(m[1].message, /במנה "סלט".*נשמרו רק 20 הראשונים/);
    assert.match(m[2].message, /טחינה/);
    assert.deepEqual(aiCompletenessMessages({}), []);
    assert.match(aiCompletenessMessages({ truncated: true })[0].message, /נקטעה/, 'older server: generic wording');
  });

  it('add_food_item with several foods in one free-text name gets a SPLIT_FOODS hint', async () => {
    const user = await makeUser();
    const r = await call(user.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: slotId, grams: 300, name: 'חזה עוף ואורז', per_100g: { calories: 150, protein: 15, carbs: 15, fat: 3 } });
    assert.equal(r.isError, false, r.raw);
    assert.equal(r.data!.routing_hint?.code, 'SPLIT_FOODS');
    const ok = await call(user.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: slotId, grams: 150, name: 'חזה עוף', per_100g: { calories: 165, protein: 31, carbs: 0, fat: 3.6 } });
    assert.equal(ok.data!.routing_hint, undefined);
  });
});

describe('output size: ceiling fallback, compact JSON, one meal per call', () => {
  it('a model that refuses the output ceiling keeps JSON mode (never drops to plain text)', async () => {
    const user = await makeUser();
    refuseOutputCeiling = true;
    geminiItems = [{ name: 'בננה', grams: 120, calories: 105 }];
    try {
      const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'בננה' }));
      const j = await res.json();
      assert.equal(res.status, 200, JSON.stringify(j).slice(0, 200));
      assert.equal((j.items as unknown[]).length, 1);
      assert.equal(j.isAiFallback, false, 'the AI answered; not the built-in fallback parser');
      assert.equal(lastGenerationConfig?.responseMimeType, 'application/json');
      assert.equal(lastGenerationConfig?.maxOutputTokens, undefined);
    } finally {
      refuseOutputCeiling = false;
    }
  });

  it('the analysis and correction prompts ask for compact one-line JSON', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'בננה', grams: 120, calories: 105 }];
    const an = await call(user.token, 'analyze_meal', { text: 'בננה' });
    assert.match(textOf(lastRequest()), /JSON דחוס בשורה אחת/);
    await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'בננה קטנה' });
    assert.match(textOf(lastRequest()), /JSON דחוס בשורה אחת/);
  });

  it('hitting the per-minute AI limit tells the agent how long to wait', async () => {
    const rl = await import('../roleRateLimit');
    const saved = rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee;
    rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee = { perMinute: 1, perHour: 1000, perDay: 1000 };
    try {
      const user = await makeUser();
      geminiItems = [{ name: 'בננה', grams: 120, calories: 105 }];
      assert.equal((await call(user.token, 'analyze_meal', { text: 'בננה' })).isError, false);
      const r = await call(user.token, 'analyze_meal', { text: 'תפוח' });
      assert.match(r.text, /^UNAVAILABLE: Per-minute AI limit reached\. Nothing was lost: wait \d+ seconds/);
      assert.equal(r.data!.rate_limit?.window, 'minute');
      assert.ok(Number(r.data!.rate_limit?.retry_after_seconds) >= 1);
    } finally {
      rl.ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee = saved;
    }
  });
});

describe('MCP proposals keep the spice/sauce group details, component roles and prep state', () => {
  it('round trip keeps role, group items with amounts, prep state and the prep alternative', async () => {
    const { proposalRoundTripForTests } = await import('../mcpAi');
    const out = proposalRoundTripForTests({
      id: 'p', name: 'מוקפץ', unitLabel: 'מנה', quantity: 1, grams: 300, source: 'ai-text',
      macros: { calories: 420, protein: 30, carbs: 40, fat: 15 },
      components: [
        { id: 'a', name: 'אורז לבן', unitLabel: 'גרם', quantity: 150, grams: 150, source: 'ai-text', componentRole: 'ingredient', prepState: 'מבושל',
          prepAlternative: { stateLabel: 'יבש', gramsRatio: 0.4, per100g: { calories: 360, protein: 7, carbs: 79, fat: 0.6 } },
          macros: { calories: 195, protein: 4, carbs: 42, fat: 0.5 } },
        { id: 'b', name: 'שמן קנולה', unitLabel: 'גרם', quantity: 10, grams: 10, source: 'ai-text', componentRole: 'cooking-oil', macros: { calories: 88, protein: 0, carbs: 0, fat: 10 } },
        { id: 'c', name: 'תבלינים ורטבים', unitLabel: 'גרם', quantity: 11, grams: 11, source: 'ai-text', componentRole: 'spice-group', spiceDetails: ['שום 3 גרם', 'רוטב סויה 5 גרם', 'פפריקה 3 גרם'], macros: { calories: 9, protein: 0.5, carbs: 1.5, fat: 0.1 } },
      ],
    });
    const [rice, oil, group] = out.components!;
    assert.equal(rice.componentRole, 'ingredient');
    assert.equal(rice.prepState, 'מבושל');
    assert.deepEqual(rice.prepAlternative, { stateLabel: 'יבש', per100g: { calories: 360, protein: 7, carbs: 79, fat: 0.6 }, gramsRatio: 0.4 });
    assert.equal(oil.componentRole, 'cooking-oil');
    assert.equal(group.componentRole, 'spice-group');
    assert.deepEqual(group.spiceDetails, ['שום 3 גרם', 'רוטב סויה 5 גרם', 'פפריקה 3 גרם']);
  });

  it('analyze -> commit stores them in the diary and shows the group items to the agent', async () => {
    const user = await makeUser();
    const comps = [
      { name: 'עוף מוקפץ', unitLabel: 'גרם', quantity: 150, grams: 150, componentRole: 'ingredient', prepState: 'מטוגן', per100g: { calories: 190, protein: 27, carbs: 0, fat: 9 }, macros: { calories: 285, protein: 40.5, carbs: 0, fat: 13.5 } },
      { name: 'תבלינים ורטבים', unitLabel: 'גרם', quantity: 8, grams: 8, componentRole: 'spice-group', spiceDetails: ['שום 3 גרם', 'רוטב סויה 5 גרם'], per100g: { calories: 90, protein: 5, carbs: 15, fat: 1 }, macros: { calories: 7, protein: 0.4, carbs: 1.2, fat: 0.1 } },
    ];
    geminiItems = [{ name: 'מוקפץ עוף', grams: 158, calories: 292, raw: { components: comps } }];
    const an = await call(user.token, 'analyze_meal', { text: 'מוקפץ עוף עם שום ורוטב סויה' });
    assert.equal(an.isError, false, an.raw);
    const viewComps = (an.data!.items as Array<{ components: Array<{ name: string; includes?: string[]; prep_state?: string }> }>)[0].components;
    assert.deepEqual(viewComps.find((x) => x.name === 'תבלינים ורטבים')?.includes, ['שום 3 גרם', 'רוטב סויה 5 גרם']);
    assert.equal(viewComps.find((x) => x.name === 'עוף מוקפץ')?.prep_state, 'מטוגן');
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const stored = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].items[0].components!;
    const group = stored.find((x) => x.componentRole === 'spice-group')!;
    assert.deepEqual(group.spiceDetails, ['שום 3 גרם', 'רוטב סויה 5 גרם']);
    assert.equal(stored.find((x) => x.name === 'עוף מוקפץ')?.prepState, 'מטוגן');
  });
});

describe('AI explanation: stored per scan for the meal page panel', () => {
  it('helpers: built from the summary and reasons, sanitized, listed oldest first', async () => {
    const ex = await import('../aiExplanation');
    const built = ex.buildAiScanExplanation(' זוהתה צלחת <b>פסטה</b> ', [
      { id: 'a', name: 'פסטה', unitLabel: 'גרם', quantity: 1, grams: 200, source: 'ai-photo', macros: { calories: 1, protein: 0, carbs: 0, fat: 0 },
        components: [{ id: 'b', name: 'רוטב', unitLabel: 'גרם', quantity: 1, grams: 50, source: 'ai-photo', visualReason: 'שכבה אדומה', macros: { calories: 1, protein: 0, carbs: 0, fat: 0 } }] },
    ]);
    assert.deepEqual(built, { summary: 'זוהתה צלחת b פסטה /b', reasons: [{ name: 'פסטה · רוטב', text: 'שכבה אדומה' }] });
    assert.equal(ex.buildAiScanExplanation('', []), undefined);
    const list = ex.listMealAiExplanations([
      { id: 'n', timestamp: '2026-12-18T10:00:00Z', timeLabel: '12:00', kind: 'ai_adjust', actorId: 'x', actorName: 'x', actorRole: 'trainee', summary: '', aiDetail: { mode: 'adjust', explanation: { summary: 'new' } } },
      { id: 'o', timestamp: '2026-12-18T08:00:00Z', timeLabel: '10:00', kind: 'ai_analyze', actorId: 'x', actorName: 'x', actorRole: 'trainee', summary: '', aiDetail: { mode: 'photo', explanation: { summary: 'old' } } },
      { id: 'z', timestamp: '2026-12-18T09:00:00Z', timeLabel: '11:00', kind: 'manual_add', actorId: 'x', actorName: 'x', actorRole: 'trainee', summary: '' },
    ]);
    assert.deepEqual(list.map((e) => e.entryId), ['o', 'n']);
  });

  it('the app route stores the explanation on the scan history entry', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'שקשוקה', grams: 250, calories: 280, raw: { visualReason: 'מחבת עם שתי ביצים ברוטב' } }];
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'שקשוקה', traineeId: user.id, date: today(), mealSlotId: slotId }));
    assert.equal(res.status, 200);
    const ev = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].history![0];
    assert.equal(ev.aiDetail?.explanation?.summary, 'stub');
    assert.deepEqual(ev.aiDetail?.explanation?.reasons, [{ name: 'שקשוקה', text: 'מחבת עם שתי ביצים ברוטב' }]);
    const stored = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId];
    assert.equal(stored.items[0].visualReason, undefined, 'the reason is kept once, in the explanation');
  });

  it('an agent commit stores the reasons in the explanation only (not repeated on the items / snapshots)', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'טוסט', grams: 120, calories: 300, raw: { visualReason: 'שתי פרוסות קלויות עם גבינה' } }];
    const an = await call(user.token, 'analyze_meal', { text: 'טוסט' });
    assert.equal((an.data!.items as Array<{ ai_reason?: string }>)[0].ai_reason, 'שתי פרוסות קלויות עם גבינה');
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const meal = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId];
    assert.equal(meal.items[0].visualReason, undefined);
    assert.equal(meal.history![0].itemsSnapshot?.[0].visualReason, undefined);
    assert.deepEqual(meal.history![0].aiDetail?.explanation, { summary: 'stub', reasons: [{ name: 'טוסט', text: 'שתי פרוסות קלויות עם גבינה' }] });
    const hist = await call(user.token, 'get_meal_history', { meal_slot_id: slotId });
    assert.deepEqual(hist.data!.events[0].ai_explanation, { summary: 'stub', reasons: [{ name: 'טוסט', text: 'שתי פרוסות קלויות עם גבינה' }] });
  });
});

describe('"הערכת AI" badge = the AI was involved, not where the grams came from', () => {
  it('isAiInvolvedItem', async () => {
    const { isAiInvolvedItem } = await import('../compositeDishes');
    assert.equal(isAiInvolvedItem({ source: 'ai-text' }), true, 'text analysis with reported grams is still AI');
    assert.equal(isAiInvolvedItem({ source: 'ai-photo' }), true);
    assert.equal(isAiInvolvedItem({ source: 'catalog', aiEngine: 'gemini-3.8-flash' }), true);
    assert.equal(isAiInvolvedItem({ source: 'catalog' }), false);
    assert.equal(isAiInvolvedItem({ source: 'manual' }), false);
    assert.equal(isAiInvolvedItem(null), false);
  });
});

describe('AI routes load only the diary days they use', () => {
  it('photo-only analysis: recent history references are kept, older days are not loaded; the meal day is', async () => {
    const user = await makeUser();
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
    const item = (id: string, name: string) => ({ id, name, unitLabel: 'גרם', quantity: 100, grams: 100, source: 'catalog' as const, per100g: { calories: 120, protein: 10, carbs: 10, fat: 4 }, macros: { calories: 120, protein: 10, carbs: 10, fat: 4 } });
    await store.updateTraineeAtomic(user.id, (t) => ({
      ...t,
      logs: {
        ...t.logs,
        [day(5)]: { date: day(5), dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { [slotId]: { mealSlotId: slotId, updatedAt: '', items: [item('r1', 'גבינת קוטג׳ טרייה')] } } } as any,
        [day(40)]: { date: day(40), dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { [slotId]: { mealSlotId: slotId, updatedAt: '', items: [item('o1', 'חומוס ישן מאוד')] } } } as any,
      },
    }));
    geminiItems = [{ name: 'קוטג׳', grams: 100, calories: 95 }];
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', imageDataUrls: [`data:image/png;base64,${png}`] }));
    assert.equal(res.status, 200);
    const prompt = textOf(lastRequest());
    assert.match(prompt, /גבינת קוטג׳ טרייה/, 'a food logged 5 days ago is offered as a reference');
    assert.doesNotMatch(prompt, /חומוס ישן מאוד/, 'a day outside the 21-day window is not loaded');
  });
});

describe('slim AI context row (get_trainee_ai_context) maps to what the AI route needs', () => {
  it('prompt context, coach access and the meal day survive; nothing else is invented', async () => {
    const { mapRowToTrainee } = await import('../supabase');
    const { buildCompactAnalyzeContext } = await import('../aiTraineeContext');
    const { canCoachAccessTrainee } = await import('../serverStore');
    // Exactly the shape the SQL function returns (see dbFunctions.test.ts).
    const t = mapRowToTrainee({
      id: 't1', name: 'AI Trainee', status: 'active', goal: 'cut', current_weight: 80, target_weight: 72,
      onboarding: { dietaryPreferences: ['טבעוני'] }, coach_ai_notes: '', ai_learned_preferences: [],
      primary_coach_id: 'coach-1', shared_coach_ids: [], group_id: null,
      logs: {
        '2026-12-18': { date: '2026-12-18', meals: { b: { mealSlotId: 'b', items: [{ id: 'x', name: 'ביצה' }], updatedAt: '' } } },
        __profile_meta: { coachAiNotes: 'בלי חזיר', aiLearnedPreferences: ['חלב סויה'], sharedCoachIds: ['coach-2'] },
      },
    });
    const ctx = buildCompactAnalyzeContext(t);
    assert.match(ctx, /טבעוני/);
    assert.match(ctx, /בלי חזיר/);
    assert.match(ctx, /חלב סויה/);
    assert.equal(canCoachAccessTrainee({ id: 'coach-2', role: 'coach' } as never, t), true);
    assert.equal(canCoachAccessTrainee({ id: 'coach-9', role: 'coach' } as never, t), false);
    assert.equal(t.logs['2026-12-18'].meals.b.items[0].name, 'ביצה');
    assert.equal(t.password, '');
    assert.deepEqual(t.savedMeals ?? [], []);
  });
});

describe('weight with bones / peel: one-tap toggle, only when the user gave the grams', () => {
  const bone = { inedible: { part: 'עצמות', edibleFraction: 0.6, included: true } };
  it('app route: reported grams with bones are scaled and keep the toggle; an estimated weight loses it', async () => {
    const user = await makeUser();
    geminiItems = [
      { name: 'כנפיים ברוטב הבית', grams: 300, calories: 600, protein: 60, carbs: 0, fat: 39, raw: bone },
      { name: 'שוקיים בתנור', grams: 200, calories: 400, protein: 40, carbs: 0, fat: 26, raw: { ...bone, inputConfidence: 'visual-estimate', fromUserText: false } },
    ];
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: '300 גרם כנפיים ושוקיים' }));
    assert.equal(res.status, 200);
    const items = ((await res.json()) as { items: LoggedFoodItem[] }).items;
    const w = items.find((x) => x.name === 'כנפיים ברוטב הבית')!;
    assert.equal(w.grams, 300);
    assert.deepEqual(w.inedible, { part: 'עצמות', edibleFraction: 0.6, included: true });
    assert.equal(w.macros.calories, 360, 'counted as weighed with bones');
    const d = items.find((x) => x.name === 'שוקיים בתנור')!;
    assert.equal(d.inedible, undefined);
    assert.equal(d.macros.calories, 400);
  });

  it('the correction prompt shows edible per100g, so an echoed item is not scaled twice', async () => {
    const user = await makeUser();
    const base: LoggedFoodItem = {
      id: 'b1', name: 'כנפיים ברוטב הבית', unitLabel: '300 גרם', quantity: 1, grams: 300, source: 'ai-text', inputConfidence: 'reported',
      per100g: { calories: 120, protein: 12, carbs: 0, fat: 7.8 }, macros: { calories: 360, protein: 36, carbs: 0, fat: 23.4 },
      inedible: { part: 'עצמות', edibleFraction: 0.6, included: true },
    };
    geminiItems = [{ name: 'כנפיים ברוטב הבית', grams: 300, calories: 600, protein: 60, carbs: 0, fat: 39, raw: bone }];
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'adjust-meal', adjustmentPrompt: 'הרוטב היה חריף', baseItems: [base] }));
    assert.equal(res.status, 200);
    const prompt = lastRequest().map((p) => ('text' in p ? p.text : '')).join('\n');
    assert.match(prompt, /"per100g":\{"calories":200/);
    assert.match(prompt, /inedible/);
    const items = ((await res.json()) as { items: LoggedFoodItem[] }).items;
    assert.equal(items[0].macros.calories, 360);
  });

  it('agent: analyze shows the weight basis, commit stores the toggle', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'כנפיים ברוטב הבית', grams: 300, calories: 600, protein: 60, carbs: 0, fat: 39, raw: bone }];
    const an = await call(user.token, 'analyze_meal', { text: '300 גרם כנפיים' });
    assert.equal(an.isError, false, an.raw);
    const v = (an.data!.items as Array<{ weighed?: string; calories: number }>)[0];
    assert.equal(v.weighed, 'עם עצמות');
    assert.equal(v.calories, 360);
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const stored = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].items[0];
    assert.deepEqual(stored.inedible, { part: 'עצמות', edibleFraction: 0.6, included: true });
    assert.equal(stored.macros.calories, 360);
  });
});

describe('composition variant (skin / drained) reaches the app, the agent and the diary', () => {
  const skin = { variantAlternative: { currentLabel: 'עם עור', otherLabel: 'בלי עור', per100g: { calories: 180, protein: 26, carbs: 0, fat: 8.5 } } };
  it('app route keeps it; with bones it is scaled to the weight as weighed like the item', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'פרגיות על האש מיוחדות', grams: 200, calories: 460, protein: 48, carbs: 0, fat: 30,
      raw: { ...skin, inedible: { part: 'עצמות', edibleFraction: 0.75, included: true } } }];
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: '200 גרם פרגיות' }));
    assert.equal(res.status, 200);
    const it0 = ((await res.json()) as { items: LoggedFoodItem[] }).items[0];
    assert.equal(it0.macros.calories, 346, '230 x 0.75 = 173 per 100 g as weighed');
    assert.deepEqual(it0.variantAlternative?.per100g.calories, 135);
    assert.equal(it0.variantAlternative?.currentLabel, 'עם עור');
  });

  it('agent sees the variant and the commit stores it', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'טונה בקופסה', grams: 100, calories: 190, protein: 27, carbs: 0, fat: 9,
      raw: { variantAlternative: { currentLabel: 'בשמן', otherLabel: 'מסוננת', per100g: { calories: 130, protein: 28, carbs: 0, fat: 2 } } } }];
    const an = await call(user.token, 'analyze_meal', { text: 'קופסת טונה' });
    assert.equal(an.isError, false, an.raw);
    const v = (an.data!.items as Array<{ variant?: string; variant_other?: string }>)[0];
    assert.equal(v.variant, 'בשמן');
    assert.equal(v.variant_other, 'מסוננת');
    await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const stored = (await store.getSingleTraineeFromServer(user.id))!.logs[today()].meals[slotId].items[0];
    assert.equal(stored.variantAlternative?.otherLabel, 'מסוננת');
  });
});

describe('proposal tokens: compressed, old tokens still valid, length checked before handing one out', () => {
  it('a compressed token round-trips, an uncompressed (older) one still verifies, a tampered one does not', async () => {
    const { signScopedBlob, verifyScopedBlob } = await import('@/lib/serverAuth');
    const data = { items: Array.from({ length: 30 }, (_, i) => ({ n: `אורז לבן מבושל ${i}`, vr: 'נראית מנה בגודל בינוני על צלחת לבנה' })) };
    const z = signScopedBlob('t-scope', data, 60, { compress: true });
    const plain = signScopedBlob('t-scope', data, 60);
    assert.ok(z.startsWith('z~'));
    assert.ok(z.length * 3 < plain.length, `compressed ${z.length} vs plain ${plain.length}`);
    assert.deepEqual(verifyScopedBlob('t-scope', z), data);
    assert.deepEqual(verifyScopedBlob('t-scope', plain), data);
    assert.equal(verifyScopedBlob('other-scope', z), null);
    assert.equal(verifyScopedBlob('t-scope', `${z.slice(0, -3)}abc`), null);
  });

  it('analyze_meal answers with a compressed analysis_id that commit accepts', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'סלט ירקות', grams: 200, calories: 120, raw: { visualReason: 'קערה גדולה של ירקות חתוכים' } }];
    const an = await call(user.token, 'analyze_meal', { text: 'סלט' });
    assert.ok(String(an.data!.analysis_id).startsWith('z~'));
    const c = await call(user.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
  });
});

describe('review hardening: cut answers without a finish reason', () => {
  it('a cut answer that comes back with no finishReason is still salvaged and reported as cut', async () => {
    const user = await makeUser();
    geminiItems = [];
    omitFinishReason = true;
    geminiRawText =
      '{"summary":"x","items":[{"name":"לחם","unitLabel":"גרם","quantity":60,"grams":60,"per100g":{"calories":250,"protein":9,"carbs":48,"fat":3},"macros":{"calories":150,"protein":5.4,"carbs":28.8,"fat":1.8}},{"name":"חומ';
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'לחם וחומוס' }));
    const j = await res.json();
    geminiRawText = null;
    omitFinishReason = false;
    assert.equal(res.status, 200, JSON.stringify(j).slice(0, 200));
    assert.equal(j.truncated, true);
    assert.equal((j.items as Array<{ name: string }>)[0].name, 'לחם');
  });
});

describe('MCP: serving_tool_id reaches the AI like the serving-tool tag in the app', () => {
  const trayLine = 'כלי הגשה בשימוש: מגשית פלסטיק מלבנית (מלבני, אורך 23.5 ס"מ, רוחב 11 ס"מ, עומק 4.5 ס"מ, נפח 1150 מ"ל)';
  async function withTray() {
    geminiItems = [{ name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 }];
    const user = await makeUser();
    const made = await call(user.token, 'upsert_serving_tool', {
      name: 'מגשית פלסטיק מלבנית', kind: 'box', shape: 'rectangular', length_cm: 23.5, width_cm: 11, depth_cm: 4.5, volume_ml: 1150, idempotency_key: key(),
    });
    assert.equal(made.isError, false, made.raw);
    await call(user.token, 'upsert_custom_unit', { unit_name: 'כף גדולה', grams: 45, idempotency_key: key() });
    return { user, toolId: made.data!.tool.id as string };
  }

  it('the prompt is the same one the app gets for the same tool', async () => {
    const { user, toolId } = await withTray();
    const { withServingTool } = await import('../servingToolContext');
    const t = (await store.getSingleTraineeFromServer(user.id))!;
    const contextParams = withServingTool({}, t.customServingTools!.find((x) => x.id === toolId)!, t.customFoodUnits!);
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'פסטה במגשית', contextParams }));
    assert.equal(res.status, 200);
    const appPrompt = textOf(lastRequest());

    const an = await call(user.token, 'analyze_meal', { text: 'פסטה במגשית', serving_tool_id: toolId });
    assert.equal(an.isError, false, an.raw);
    assert.equal(textOf(lastRequest()), appPrompt);
    for (const line of [trayLine, 'הנפח (1150 מ"ל) הוא כשהכלי מלא עד הסוף', 'נפח × חלק מלא × משקל למ"ל', 'כף גדולה = 45g']) assert.ok(appPrompt.includes(line), line);
    assert.ok(!appPrompt.includes('כמויות/משקל שדווחו'), 'nothing about the tool is a reported amount');
    assert.deepEqual(an.data!.serving_tool, { id: toolId, name: 'מגשית פלסטיק מלבנית', weight_basis: null });
  });

  it('corrections take it too: a proposal with a new photo, and a logged meal', async () => {
    const { user, toolId } = await withTray();
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה' });
    assert.ok(!textOf(lastRequest()).includes('כלי הגשה בשימוש'), 'no tool given, none sent');
    assert.equal(an.data!.serving_tool, undefined);
    const img = await upload(user);
    const cor = await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'זה היה במגשית', image_ids: [img], serving_tool_id: toolId });
    assert.equal(cor.isError, false, cor.raw);
    assert.ok(textOf(lastRequest()).includes(trayLine));
    assert.match(imageLabels(lastRequest())[0], /תמונה חדשה לתיקון/, 'the new photo is still marked as new');
    assert.equal(cor.data!.serving_tool.id, toolId);

    await call(user.token, 'commit_ai_analysis', { analysis_id: cor.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    const logged = await call(user.token, 'correct_meal_analysis', { meal_slot_id: slotId, text: 'המגשית הייתה מלאה', serving_tool_id: toolId });
    assert.equal(logged.isError, false, logged.raw);
    assert.ok(textOf(lastRequest()).includes(trayLine));
  });

  it('a weight with a tool: the user must say whether it includes the tool, before any AI call', async () => {
    const { user, toolId } = await withTray();
    const before = geminiRequests.length;
    const ask = await call(user.token, 'analyze_meal', { text: 'פסטה, שקלתי 350 גרם', serving_tool_id: toolId });
    assert.match(ask.text, /INVALID_INPUT: weight_basis is missing/);
    assert.match((await call(user.token, 'analyze_meal', { text: 'פסטה', weight_basis: 'with_tool' })).text, /INVALID_INPUT: weight_basis goes with/);
    assert.equal(geminiRequests.length, before);

    const unknown = await call(user.token, 'analyze_meal', { text: 'פסטה, שקלתי 350 גרם', serving_tool_id: toolId, weight_basis: 'with_tool' });
    assert.match(textOf(lastRequest()), /את משקל הכלי הריק, שאינו ידוע/);
    assert.match(unknown.data!.serving_tool.note, /empty weight of this tool is not saved/);

    // The empty weight is saved, and an edit by an agent that does not know the field keeps it.
    const edit = (extra: Record<string, unknown>) =>
      call(user.token, 'upsert_serving_tool', { id: toolId, name: 'מגשית פלסטיק מלבנית', kind: 'box', volume_ml: 1150, idempotency_key: key(), ...extra });
    await edit({ empty_weight_grams: 30 });
    assert.equal((await edit({ notes: 'x' })).data!.tool.empty_weight_grams, 30);
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה, שקלתי 350 גרם', serving_tool_id: toolId, weight_basis: 'with_tool' });
    assert.match(textOf(lastRequest()), /החסר 30 גרם \(משקל הכלי הריק\)/);
    await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'הפסטה 200 גרם', serving_tool_id: toolId, weight_basis: 'food_only' });
    assert.match(textOf(lastRequest()), /של האוכל בלבד, בלי הכלי/);
    assert.match((await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'הפסטה 200 גרם', serving_tool_id: toolId })).text, /weight_basis is missing/);
  });

  it('shape: rectangular tools have no diameter, an older agent\'s edit keeps the sides, unknown shapes are said so', async () => {
    const { user, toolId } = await withTray();
    // An agent with an old tool description may still send the removed field; it is ignored, a stored value is kept.
    await store.updateTraineeAtomic(user.id, (t) => ({ ...t, customServingTools: t.customServingTools!.map((x) => ({ ...x, defaultFoodGrams: 450 })) }));
    const edit = (extra: Record<string, unknown>) =>
      call(user.token, 'upsert_serving_tool', { id: toolId, name: 'מגשית', default_food_grams: 99, kind: 'box', idempotency_key: key(), ...extra });
    const kept = (await edit({ volume_ml: 1150 })).data!.tool;
    assert.deepEqual([kept.shape, kept.length_cm, kept.width_cm, kept.diameter_cm], ['rectangular', 23.5, 11, undefined]);
    assert.equal(kept.default_food_grams, undefined);
    assert.equal((await store.getSingleTraineeFromServer(user.id))!.customServingTools![0].defaultFoodGrams, 450);
    assert.match((await edit({ shape: 'rectangular', diameter_cm: 20 })).text, /INVALID_INPUT: A rectangular or oval tool has no diameter/);
    assert.match((await edit({ diameter_cm: 20, width_cm: 11 })).text, /INVALID_INPUT: .*Do not mix/);
    const round = (await edit({ shape: 'round', diameter_cm: 20 })).data!.tool;
    assert.deepEqual([round.shape, round.diameter_cm, round.width_cm], ['round', 20, undefined]);

    const oval = (await edit({ shape: 'oval', length_cm: 30, width_cm: 20 })).data!.tool;
    assert.deepEqual([oval.shape, oval.length_cm, oval.width_cm, oval.diameter_cm], ['oval', 30, 20, undefined]);
    const resized = (await edit({ width_cm: 18 })).data!.tool;
    assert.deepEqual([resized.shape, resized.length_cm, resized.width_cm], ['oval', 30, 18]);
    assert.match((await edit({ shape: 'oval', diameter_cm: 20 })).text, /INVALID_INPUT: .*oval tool has no diameter/);

    const { servingToolPromptLines, servingToolSizeLabel, withServingTool } = await import('../servingToolContext');
    const line = (t: Record<string, unknown>) => servingToolPromptLines(withServingTool({}, { id: 'a', name: 'כלי', ...t } as never, []))[0];
    assert.match(line({ kind: 'box', diameterCm: 23.5 }), /קוטר או אורך 23.5 ס"מ, הצורה לא נשמרה/);
    assert.match(line({ kind: 'plate', diameterCm: 26 }), /\(קוטר 26 ס"מ\)/);
    assert.match(line({ kind: 'box', shape: 'rect', diameterCm: 23.5 }), /אורך 23.5 ס"מ, הרוחב לא ידוע/);
    assert.match(line({ kind: 'plate', shape: 'oval', diameterCm: 30, widthCm: 20 }), /אליפסה, אורך 30 ס"מ, רוחב 20 ס"מ/);
    assert.match(line({ kind: 'plate', shape: 'oval', diameterCm: 30 }), /אליפסה, אורך 30 ס"מ, הרוחב לא ידוע/);
    assert.equal(servingToolSizeLabel({ shape: 'rect', diameterCm: 23.5, widthCm: 11 }), '23.5×11 ס״מ');
  });

  it('without the AI, the empty tool is not logged as food', async () => {
    const { user } = await withTray();
    const ctx = { servingToolLabel: 'מגשית', servingToolEmptyWeightGrams: 30 };
    geminiRawText = 'not json';
    try {
      const run = async (body: Record<string, unknown>) => {
        const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, body));
        return { status: res.status, j: await res.json() };
      };
      const gross = await run({ mode: 'analyze', textPrompt: 'אורז לבן מבושל 330 גרם', contextParams: { ...ctx, reportedWeightBasis: 'with-tool' } });
      const net = await run({ mode: 'analyze', textPrompt: 'אורז לבן מבושל 300 גרם', contextParams: { ...ctx, reportedWeightBasis: 'food-only' } });
      assert.equal(gross.j.isAiFallback, true);
      assert.equal(gross.j.items[0].grams, 300);
      assert.ok(Math.abs(gross.j.items[0].macros.calories - net.j.items[0].macros.calories) <= 1);
      const fix = await run({ mode: 'adjust-meal', baseItems: net.j.items, adjustmentPrompt: 'היה 330 גרם', contextParams: { ...ctx, reportedWeightBasis: 'with-tool' } });
      assert.equal(fix.status, 422);
    } finally {
      geminiRawText = null;
    }
  });

  it('weights are told from volumes and counts; the old automatic portion text is dropped, the user\'s own is kept', async () => {
    const { dropAutoPortion, needsWeightBasis } = await import('../servingToolContext');
    const ctx = { servingToolLabel: 'מגשית' };
    for (const s of ['350 גרם', '350גר׳', '350 ג', '350g', '0.5 ק"ג', '1 קילו']) assert.equal(needsWeightBasis(ctx, s), true, s);
    for (const s of ['', 'מלא עד חצי', '200 מ"ל', '3 גרגרים', '5 גביעים', '3%']) assert.equal(needsWeightBasis(ctx, s), false, s);
    assert.equal(needsWeightBasis({}, '350 גרם'), false);
    assert.equal(dropAutoPortion({ ...ctx, portionOrGrams: 'כ-450 גרם (מגשית)' }).portionOrGrams, undefined);
    assert.equal(dropAutoPortion({ ...ctx, portionOrGrams: 'כ-300 גרם' }).portionOrGrams, 'כ-300 גרם');
  });

  it('an unknown id, another user\'s tool, or a tool alone is refused before any AI call', async () => {
    const { toolId } = await withTray();
    const other = await makeUser();
    const an = await call(other.token, 'analyze_meal', { text: 'פסטה' });
    const before = geminiRequests.length;
    for (const id of ['nope', toolId]) {
      assert.match((await call(other.token, 'analyze_meal', { text: 'פסטה', serving_tool_id: id })).text, /INVALID_INPUT: serving_tool_id does not exist/);
      assert.match((await call(other.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'x', serving_tool_id: id })).text, /INVALID_INPUT: serving_tool_id does not exist/);
    }
    assert.match((await call(other.token, 'analyze_meal', { serving_tool_id: toolId })).text, /INVALID_INPUT: Give text/);
    assert.equal(geminiRequests.length, before);
  });
});

describe('MCP: meal_tags reach the AI like the tags in the app', () => {
  const mine = { id: 'c1', label: 'חמאה', category: 'oil' as const, scope: 'user' as const, dropdownKind: 'oil' as const };
  async function withTags() {
    geminiItems = [{ name: 'פסטה ברוטב עגבניות', grams: 200, calories: 300 }];
    const user = await makeUser();
    await store.updateTraineeAtomic(user.id, (t) => ({ ...t, recentContextChips: [mine] }));
    return user;
  }

  it('the prompt is the same one the app gets for the same tags and tool', async () => {
    const user = await withTags();
    const made = await call(user.token, 'upsert_serving_tool', { name: 'קערה', kind: 'bowl', shape: 'round', diameter_cm: 16, volume_ml: 600, idempotency_key: key() });
    const { withServingTool } = await import('../servingToolContext');
    const { mergeQuickChips, rebuildContextFields } = await import('../quickTags');
    const t = (await store.getSingleTraineeFromServer(user.id))!;
    // As the panel does it: the tool picked first, then the tags.
    const contextParams = rebuildContextFields(
      withServingTool({}, t.customServingTools![0], t.customFoodUnits || []),
      ['עם שמן', 'עם רוטב', 'מסעדה', 'חמאה'],
      { 'עם שמן': { amount: 1.5, unit: 'tbsp' }, 'חמאה': { amount: 10, unit: 'g' } },
      new Map(mergeQuickChips([mine], [], []).map((c) => [c.label, c]))
    );
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, { mode: 'analyze', textPrompt: 'פסטה', contextParams }));
    assert.equal(res.status, 200);
    const appPrompt = textOf(lastRequest());

    const an = await call(user.token, 'analyze_meal', {
      text: 'פסטה',
      serving_tool_id: made.data!.tool.id,
      meal_tags: [{ tag: 'עם שמן', amount: 1.5, unit: 'tbsp' }, { tag: 'עם רוטב' }, { tag: 'מסעדה' }, { tag: 'חמאה', amount: 10, unit: 'g' }],
    });
    assert.equal(an.isError, false, an.raw);
    assert.equal(textOf(lastRequest()), appPrompt);
    for (const line of ['עם שמן: 1.5 כפות | חמאה: 10 גרם', 'componentRole="cooking-oil"', 'אוכל ממסעדה / משלוח', 'קערה']) assert.ok(appPrompt.includes(line), line);
    assert.deepEqual(an.data!.meal_tags[0], { tag: 'עם שמן', amount: 1.5, unit: 'tbsp' });
    assert.equal(an.data!.serving_tool.name, 'קערה');
  });

  it('corrections take tags; contradicting oil tags are reported, spelling of spaces and quotes is forgiven', async () => {
    const user = await withTags();
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה' });
    assert.ok(!textOf(lastRequest()).includes('צ׳יפים/תגיות מהירות שנבחרו'), 'no tags given, none sent');
    assert.equal(an.data!.meal_tags, undefined);
    const cor = await call(user.token, 'correct_meal_analysis', {
      analysis_id: an.data!.analysis_id, text: 'זה היה מטוגן', meal_tags: [{ tag: 'מטוגן' }, { tag: 'ללא שמן בכלל' }, { tag: 'אפוי/גריל' }],
    });
    assert.equal(cor.isError, false, cor.raw);
    assert.ok(textOf(lastRequest()).includes('תגיות מהירות שנבחרו: מטוגן, ללא שמן בכלל, אפוי / גריל'));
    assert.match(cor.data!.meal_tags_note, /contradict/);
  });

  it('bad tags are refused before any AI call, with the list of tags', async () => {
    const user = await withTags();
    const before = geminiRequests.length;
    const bad = async (meal_tags: unknown[], extra: Record<string, unknown> = {}) => (await call(user.token, 'analyze_meal', { text: 'פסטה', meal_tags, ...extra })).text;
    assert.match(await bad([{ tag: 'קטשופ' }]), /INVALID_INPUT: There is no meal tag "קטשופ".*חמאה.*עם שמן/);
    assert.match(await bad([{ tag: 'מסעדה' }, { tag: 'הכנה ביתית' }]), /Only one source tag/);
    assert.match(await bad([{ tag: 'מטוגן', amount: 1, unit: 'tbsp' }]), /takes no amount/);
    assert.match(await bad([{ tag: 'עם שמן', amount: 1 }]), /both amount and unit/);
    assert.match(await bad([{ tag: 'עם שמן' }, { tag: 'עם שמן' }]), /given twice/);
    assert.match((await call(user.token, 'analyze_meal', { meal_tags: [{ tag: 'מטוגן' }] })).text, /Give text, image_ids/);
    assert.equal(geminiRequests.length, before);
  });

  it('get_preferences lists them, system tags included, and a system tag can be used', async () => {
    const user = await withTags();
    await store.updateServerMetaState((s) => ({ ...s, globalQuickChips: [{ id: 'g1', label: 'טחינה בצד', category: 'sauce', scope: 'global', dropdownKind: 'sauce' }] }));
    const tags = (await call(user.token, 'get_preferences', {})).data!.meal_tags as Array<{ tag: string; category: string; takes_amount: boolean }>;
    const by = (n: string) => tags.find((x) => x.tag === n);
    assert.deepEqual([by('עם שמן')!.takes_amount, by('מטוגן')!.takes_amount, by('חמאה')!.category, by('טחינה בצד')!.category], [true, false, 'oil', 'sauce']);
    const an = await call(user.token, 'analyze_meal', { text: 'פסטה', meal_tags: [{ tag: 'טחינה בצד', amount: 2, unit: 'tbsp' }] });
    assert.equal(an.isError, false, an.raw);
    assert.ok(textOf(lastRequest()).includes('רטבים ותוספות נוזליות: טחינה בצד (2 כפות)'));
  });
});

describe('MCP: the remaining details of the app form', () => {
  const day = async (user: User) => (await call(user.token, 'get_day', {})).data!;
  const mealOf = (d: Record<string, any>) => d.slots.find((x: any) => x.slot_id === slotId);
  const save = (user: User, analysis_id: string, extra: Record<string, unknown> = {}) =>
    call(user.token, 'commit_ai_analysis', { analysis_id, meal_slot_id: slotId, idempotency_key: key(), ...extra });
  const oil = { name: 'שמן זית', unitLabel: '10 גרם', quantity: 1, grams: 10, per100g: { calories: 884, protein: 0, carbs: 0, fat: 100 }, macros: { calories: 88, protein: 0, carbs: 0, fat: 10 } };
  const rawAlt = { prepState: 'מבושל', prepAlternative: { stateLabel: 'גולמי', per100g: { calories: 350, protein: 7, carbs: 78, fat: 0.6 }, gramsRatio: 0.4 } };

  it('suggested extras are shown apart, never saved unasked, saved with extra_indexes', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'סלט ירקות', grams: 200, calories: 50 }];
    geminiExtras = [oil];
    try {
      const an = await call(user.token, 'analyze_meal', { text: 'סלט ירקות 200 גרם' });
      assert.equal(an.data!.suggested_extras?.[0]?.name, 'שמן זית', an.raw);
      assert.equal(an.data!.items.length, 1);
      assert.equal(an.data!.totals.calories, an.data!.items[0].calories);
      assert.match((await save(user, an.data!.analysis_id, { extra_indexes: [3] })).text, /extra_indexes match no suggested_extras/);
      const plain = await save(user, an.data!.analysis_id);
      assert.deepEqual(plain.data!.added.map((x: any) => x.name), ['סלט ירקות']);
      const both = await save(await makeUser(), an.data!.analysis_id, { extra_indexes: [0] });
      assert.equal(both.isError, true, "another user's proposal");
      const u2 = await makeUser();
      const an2 = await call(u2.token, 'analyze_meal', { text: 'סלט ירקות 200 גרם' });
      geminiExtras = [];
      const cor = await call(u2.token, 'correct_meal_analysis', { analysis_id: an2.data!.analysis_id, text: 'הסלט בלי בצל' });
      assert.equal(cor.data!.suggested_extras?.[0]?.name, 'שמן זית', 'still unanswered after a correction');
      const ok = await save(u2, cor.data!.analysis_id, { extra_indexes: [0] });
      assert.deepEqual(ok.data!.added.map((x: any) => x.name), ['סלט ירקות', 'שמן זית'], ok.raw);
    } finally {
      geminiExtras = [];
    }
  });

  it('the prompt is the one the app gets: listed everything, net weight, label photo, own units', async () => {
    const user = await makeUser();
    await store.updateTraineeAtomic(user.id, (t) => ({ ...t, customFoodUnits: [{ id: 'cu1', unitName: 'הכוס שלי', grams: 180 }] as never }));
    const plain = await call(user.token, 'analyze_meal', { text: 'אורז' });
    assert.equal(plain.isError, false, plain.raw);
    assert.ok(textOf(lastRequest()).includes('הכוס שלי'), 'own units go without a tool or tags');
    const a = await upload(user);
    const b = await upload(user);
    const an = await call(user.token, 'analyze_meal', {
      text: 'אורז ויוגורט', image_ids: [a, b], listed_everything: true, net_food_weight_grams: 420,
      image_details: [{ image_id: b, kind: 'label', product_name: 'יוגורט 3%' }],
    });
    assert.equal(an.isError, false, an.raw);
    const mcpPrompt = textOf(lastRequest());
    const t = (await store.getSingleTraineeFromServer(user.id))!;
    const { imageViewUrl } = await import('../mcpMedia');
    const urls = (t.agentUploads || []).map((e) => e.path).filter((p) => [a, b].some((id) => p.includes(id) || id === p)).map(imageViewUrl);
    assert.equal(urls.length, 2);
    const res = await analyze.POST(mk('/api/ai/analyze-meal', 'POST', { cookie: user.cookie }, {
      mode: 'analyze', textPrompt: 'אורז ויוגורט', imageDataUrls: urls,
      contextParams: { customUnits: t.customFoodUnits, strictUserList: true, netFoodWeightGrams: 420, imageAngles: ['other', 'label'], imageLabelProducts: [undefined, 'יוגורט 3%'] },
    }));
    assert.equal(res.status, 200);
    assert.equal(mcpPrompt, textOf(lastRequest()));
    assert.ok(mcpPrompt.includes('420') && mcpPrompt.includes('יוגורט 3%'));
    const cor = await call(user.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'התווית של היוגורט', net_food_weight_grams: 400, image_details: [{ image_id: b, kind: 'label', product_name: 'יוגורט 5%' }] });
    assert.equal(cor.isError, false, cor.raw);
    assert.ok(textOf(lastRequest()).includes('יוגורט 5%'));
  });

  it('details that cannot be right are refused before any AI call', async () => {
    const user = await makeUser();
    const a = await upload(user);
    const before = geminiRequests.length;
    assert.match((await call(user.token, 'analyze_meal', { image_ids: [a], listed_everything: true })).text, /listed_everything needs text/);
    assert.match((await call(user.token, 'analyze_meal', { text: 'אורז', image_details: [{ image_id: a, kind: 'label' }] })).text, /one of the images of this call/);
    assert.match((await call(user.token, 'analyze_meal', { image_ids: [a], image_details: [{ image_id: a, kind: 'side', product_name: 'x' }] })).text, /goes with kind label/);
    assert.match((await call(user.token, 'analyze_meal', { text: 'אורז', include_meal_photos: true })).text, /needs meal_slot_id/);
    assert.equal(geminiRequests.length, before);
  });

  it('include_meal_photos sends the photos already on the meal', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'אורז', grams: 150, calories: 195 }];
    const an = await call(user.token, 'analyze_meal', { image_ids: [await upload(user)] });
    assert.equal((await save(user, an.data!.analysis_id)).data!.photos_attached, 1);
    const left = await upload(user);
    await call(user.token, 'analyze_meal', { text: 'מה נשאר', image_ids: [left], meal_slot_id: slotId });
    assert.equal(imageLabels(lastRequest()).length, 1);
    await call(user.token, 'analyze_meal', { text: 'מה נשאר', image_ids: [left], meal_slot_id: slotId, include_meal_photos: true });
    assert.equal(imageLabels(lastRequest()).length, 2);
  });

  it('raw / cooked: shown with numbers, switched on save and on a logged item, without AI', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'אורז', grams: 200, calories: 260, protein: 5, carbs: 56, fat: 0.6, raw: rawAlt }];
    const an = await call(user.token, 'analyze_meal', { text: 'אורז 200 גרם' });
    const v = an.data!.items[0].other_versions?.find((x: any) => x.switch === 'prep_state');
    assert.ok(v, an.raw);
    assert.deepEqual([v.now, v.other], ['מבושל', 'גולמי']);
    const calls = geminiRequests.length;
    assert.match((await save(user, an.data!.analysis_id, { switch_versions: [{ item_index: 0, switch: 'variant' }] })).text, /no other version of kind variant/);
    const saved = await save(user, an.data!.analysis_id, { switch_versions: [{ item_index: 0, switch: 'prep_state' }] });
    assert.deepEqual([saved.data!.added[0].grams, saved.data!.added[0].calories], [v.grams, v.calories], saved.raw);
    const it0 = mealOf(await day(user)).items[0];
    assert.equal(it0.other_versions.find((x: any) => x.switch === 'prep_state').other, 'מבושל');
    const args = { meal_slot_id: slotId, item_id: it0.id, switch_version: 'prep_state' };
    assert.match((await call(user.token, 'update_food_item', { ...args, name: 'x', idempotency_key: key() })).text, /comes alone/);
    const back = await call(user.token, 'update_food_item', { ...args, idempotency_key: key() });
    assert.equal(back.data!.item.calories, an.data!.items[0].calories, back.raw);
    assert.equal(back.data!.slot_totals.calories, an.data!.items[0].calories);
    // "The 200 g were raw": the same grams in the other version, on a logged item and on a proposal.
    const raw200 = await call(user.token, 'update_food_item', { ...args, grams: 200, idempotency_key: key() });
    assert.deepEqual([raw200.data!.item.grams, raw200.data!.item.calories], [200, 700], raw200.raw);
    const u2 = await makeUser();
    const an2 = await call(u2.token, 'analyze_meal', { text: 'אורז 200 גרם' });
    const s2 = await save(u2, an2.data!.analysis_id, { switch_versions: [{ item_index: 0, switch: 'prep_state', grams: 200 }] });
    assert.deepEqual([s2.data!.added[0].grams, s2.data!.added[0].calories], [200, 700], s2.raw);
    assert.equal(geminiRequests.length, calls + 1, 'only the second analysis called the AI');
  });

  it('a switched component re-sums its dish', async () => {
    const user = await makeUser();
    const comp = (name: string, grams: number, kcal: number, extra = {}) => ({ name, unitLabel: 'גרם', quantity: grams, grams, per100g: { calories: kcal, protein: 2, carbs: 20, fat: 1 }, macros: { calories: (kcal * grams) / 100, protein: (2 * grams) / 100, carbs: (20 * grams) / 100, fat: grams / 100 }, ...extra });
    geminiItems = [{ name: 'קערת אורז', grams: 300, calories: 360, raw: { components: [comp('אורז', 200, 130, rawAlt), comp('עוף', 100, 100)] } }];
    const an = await call(user.token, 'analyze_meal', { text: 'קערת אורז עם עוף' });
    const dish = an.data!.items[0];
    const i = dish.components.findIndex((c: any) => c.other_versions);
    assert.ok(i >= 0, an.raw);
    const v = dish.components[i].other_versions[0];
    const saved = await save(user, an.data!.analysis_id, { switch_versions: [{ item_index: 0, component_index: i, switch: 'prep_state' }] });
    assert.equal(saved.isError, false, saved.raw);
    const got = mealOf(await day(user)).items[0];
    assert.equal(got.calories, got.components.reduce((a: number, c: any) => a + c.calories, 0));
    assert.equal(got.components[i].calories, v.calories);
  });

  it('one removed item comes back alone, once, by notice or by history', async () => {
    const user = await makeUser();
    geminiItems = [{ name: 'אורז', grams: 150, calories: 195 }, { name: 'עוף', grams: 100, calories: 165 }];
    const an = await call(user.token, 'analyze_meal', { text: 'אורז ועוף' });
    await save(user, an.data!.analysis_id);
    const d = today();
    await store.updateTraineeAtomic(user.id, (t) => {
      const m = t.logs![d].meals![slotId];
      return { ...t, logs: { ...t.logs, [d]: { ...t.logs![d], meals: { ...t.logs![d].meals, [slotId]: { ...m, items: m.items.slice(0, 1), pendingCoachDeletedItems: [{ id: 'nt1', item: m.items[1], coachName: 'דנה', deletedAt: new Date().toISOString(), historyEventId: 'h' }] } } } } };
    });
    const edits = await call(user.token, 'get_coach_edits', {});
    assert.equal(edits.data!.meals[0].removed_by_coach[0].notice_id, 'nt1');
    const restore = (a: Record<string, unknown>) => call(user.token, 'restore_removed_item', { meal_slot_id: slotId, idempotency_key: key(), ...a });
    assert.match((await restore({})).text, /Give notice_id/);
    assert.match((await restore({ notice_id: 'nope' })).text, /NOT_FOUND/);
    const k1 = key();
    const ok = await restore({ notice_id: 'nt1', idempotency_key: k1 });
    assert.equal(ok.data!.item.name, 'עוף', ok.raw);
    assert.equal((await restore({ notice_id: 'nt1', idempotency_key: k1 })).data!.replayed, true);
    assert.equal(mealOf(await day(user)).items.length, 2);
    await call(user.token, 'remove_food_item', { meal_slot_id: slotId, item_id: ok.data!.item.id, idempotency_key: key() });
    const ev = (await call(user.token, 'get_meal_history', { meal_slot_id: slotId })).data!.events.find((e: any) => e.removed_items);
    const ref = { history_entry_id: ev.id, item_id: ev.removed_items[0].item_id };
    assert.equal((await restore(ref)).data!.item.name, 'עוף');
    assert.match((await restore(ref)).text, /already in the meal/);
    const m = (await store.getSingleTraineeFromServer(user.id))!.logs![d].meals![slotId];
    assert.equal(m.items.length, 2);
    assert.equal(m.pendingCoachDeletedItems, undefined);
    assert.equal(m.history![0].summary, 'שחזור פריט שהוסר דרך סוכן AI: עוף');
  });
});
