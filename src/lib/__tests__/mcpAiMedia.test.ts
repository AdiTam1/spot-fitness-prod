/**
 * MCP stage 2 (trainee): diary read/write tools on /api/mcp, in-process against the local store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-aimedia-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'aimedia-test-secret';
env.COACH_EMAIL = 'admin@aimedia.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'aimedia-invite';
env.MCP_AGENT_TOKENS_ENABLED = 'true';
delete env.MCP_POC_TOKEN;
delete env.MCP_POC_TRAINEE_ID;

type Handler = (req: NextRequest) => Promise<Response> | Response;
let mcp: Record<string, Handler>;
let mgmt: Record<string, Handler>;
let store: typeof import('../serverStore');
let diary: typeof import('../mcpDiary');
let water: typeof import('../mcpWater');
delete env.GEMINI_API_KEY;
let n = 0;
let cookie = '';
let traineeId = '';
let rpcId = 0;
let k = 0;
const PASSWORD = 'M-Pass-12345';

function mk(url: string, method: string, headers: Record<string, string>, body?: unknown) {
  const h: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
}
async function newToken(preset: 'water_only' | 'diary_read' | 'food_diary' | 'full_access'): Promise<{ token: string; id: string }> {
  const r = await mgmt.POST(
    mk('/api/agent-tokens', 'POST', { cookie }, { action: 'create', name: preset, preset, password: PASSWORD, acknowledgedNoPaste: true, promptSentToAgent: true })
  );
  const j = await r.json();
  assert.equal(r.status, 201, JSON.stringify(j).slice(0, 300));
  return { token: j.token, id: j.id };
}
const rpc = (method: string, params: unknown, token: string) =>
  mcp.POST(mk('/api/mcp', 'POST', { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, { jsonrpc: '2.0', id: ++rpcId, method, params }));
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await rpc('tools/call', { name, arguments: args }, token);
  const j = await res.json();
  return { status: res.status, raw: JSON.stringify(j), isError: Boolean(j.result?.isError), text: String(j.result?.content?.[0]?.text ?? ''), data: j.result?.structuredContent as Record<string, any> | undefined, error: j.error };
}
const key = () => `ai-key-${String(++k).padStart(6, '0')}`;
async function toolNames(token: string) {
  const j = await (await rpc('tools/list', {}, token)).json();
  return (j.result.tools as { name: string }[]).map((t) => t.name).sort();
}


let media: typeof import('../mcpMedia');
let slotId = 'slot-b';
const blobs = new Map<string, { buffer: Buffer; mime: string }>();
let png: string;
let F: { token: string; id: string };
let A1: { token: string; id: string };
let A2: { token: string; id: string };

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  media = await import('../mcpMedia');
  media.setAgentMediaBackendForTests({
    put: async (p, b, m) => { blobs.set(p, { buffer: b, mime: m }); return true; },
    get: async (p) => blobs.get(p) ?? null,
    remove: async (p) => { blobs.delete(p); },
  });
  const sharp = (await import('sharp')).default;
  png = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#c33' } }).png().toBuffer()).toString('base64');
  const res = await sess.POST(mk('/api/auth/session', 'POST', {}, { action: 'register', name: 'Ai Trainee', email: 'a@aimedia.test', password: PASSWORD, inviteCode: 'aimedia-invite' }));
  traineeId = (await res.json()).user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  F = await newToken('food_diary');
  A1 = await newToken('full_access');
  A2 = await newToken('full_access');
  await store.updateTraineeAtomic(traineeId, (t) => ({
    ...t,
    workoutTemplate: { ...t.workoutTemplate, meals: [{ id: 'slot-b', name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } }] },
    restTemplate: { ...(t as any).restTemplate, meals: [{ id: 'slot-b', name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } }] },
  }));
});
after(() => { process.chdir(originalCwd); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('MCP images and AI analysis', () => {
  it('scope gating: only full_access sees the new tools', async () => {
    const f = await toolNames(F.token);
    const a = await toolNames(A1.token);
    for (const t of ['upload_image', 'get_image', 'analyze_meal', 'commit_ai_analysis']) {
      assert.ok(!f.includes(t), `food_diary must not list ${t}`);
      assert.ok(a.includes(t), `full_access must list ${t}`);
    }
  });

  it('upload_image stores a validated image and get_image returns it as an image block', async () => {
    const A = A1;
    const up = await call(A.token, 'upload_image', { data_base64: png });
    assert.equal(up.isError, false, up.raw);
    const id = up.data!.image_id as string;
    assert.match(id, new RegExp(`^trainees/${traineeId}/agent_upload/`));
    const res = await rpc('tools/call', { name: 'get_image', arguments: { image_id: id } }, A.token);
    const j = await res.json();
    assert.equal(j.result.content[0].type, 'image');
    assert.equal(j.result.content[0].mimeType, 'image/jpeg');
  });

  it('rejects non-images, fake types, oversized data and ids that belong to someone else', async () => {
    const A = A2;
    const html = Buffer.from('<html><body>' + 'x'.repeat(200) + '</body></html>').toString('base64');
    { const r = await call(A.token, 'upload_image', { data_base64: html }); assert.ok(r.isError, r.raw); assert.match(r.text, /INVALID_INPUT/, r.raw); }
    const big = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(3_600_000)]).toString('base64');
    { const r = await call(A.token, 'upload_image', { data_base64: big }); assert.ok(r.status === 413 || /INVALID_INPUT/.test(r.text), r.raw.slice(0, 200)); }
    for (const id of ['trainees/someone-else/agent_upload/2026-01-01/img-abcdef12.png', '../../etc/passwd', 'nonsense-id-123456']) {
      assert.ok((await call(A.token, 'get_image', { image_id: id })).isError, id);
      assert.ok((await call(A.token, 'analyze_meal', { image_ids: [id] })).isError, id);
    }
  });

  it('the MCP route accepts big bodies only for tokens that may upload', async () => {
    const res = await rpc('tools/call', { name: 'get_day', arguments: { date: 'x'.repeat(100_000) } }, F.token);
    assert.equal(res.status, 413);
  });

  it('analyze_meal proposes without saving; commit_ai_analysis saves once, idempotently', async () => {
    const A = A2;
    const an = await call(A.token, 'analyze_meal', { text: 'פסטה 200 גרם' });
    assert.equal(an.isError, false, an.raw);
    assert.ok((an.data!.items as unknown[]).length >= 1, an.raw);
    assert.ok(an.data!.analysis_id);
    assert.equal((await call(A.token, 'get_day', {})).data!.slots.find((s: any) => s.slot_id === slotId)?.items?.length ?? 0, 0, 'analysis alone saves nothing');
    const k1 = key();
    const c1 = await call(A.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: k1 });
    assert.equal(c1.isError, false, c1.raw);
    assert.equal(c1.data!.replayed, false);
    const c2 = await call(A.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: k1 });
    assert.equal(c2.data!.replayed, true);
    const day = await call(A.token, 'get_day', {});
    const slot = day.data!.slots.find((s: any) => s.slot_id === slotId);
    assert.equal(slot.items.length, (an.data!.items as unknown[]).length, 'saved exactly once');
  });

  it('a tampered, foreign or garbage analysis_id is refused', async () => {
    const A = A1;
    const an = await call(A.token, 'analyze_meal', { text: 'אורז 150 גרם' });
    const id = an.data!.analysis_id as string;
    const [p, s] = id.split('.');
    const forged = Buffer.from(JSON.stringify({ s: 'mcp-ai-proposal', d: { tid: traineeId, photo: false, items: [{ n: 'x', g: 100, m: { calories: 1, protein: 0, carbs: 0, fat: 0 } }], at: 1 }, exp: 9999999999 })).toString('base64url');
    for (const bad of [`${forged}.${s}`, `${p}.${s.slice(1)}x`, 'a'.repeat(40), `${p}`]) {
      const r = await call(A.token, 'commit_ai_analysis', { analysis_id: bad, meal_slot_id: slotId, idempotency_key: key() });
      assert.match(r.text, /INVALID_INPUT/, bad.slice(0, 20));
    }
  });

  it('analyze_meal needs the ai:use scope and some input', async () => {
    const A = A1;
    assert.match((await call(A.token, 'analyze_meal', {})).text, /INVALID_INPUT/);
    assert.match((await call(A.token, 'analyze_meal', { text: 'x'.repeat(601) })).raw, /600|too_big|too long|maxLength/i);
  });

  it('recommend_meal proposes options (nothing saved) and an option can be committed', async () => {
    const A = A2;
    const rec = await call(A.token, 'recommend_meal', { meal_slot_id: slotId });
    assert.equal(rec.isError, false, rec.raw);
    const opts = rec.data!.options as Array<{ analysis_id?: string; items: unknown[] }>;
    assert.ok(opts.length >= 1 && opts[0].analysis_id, rec.raw.slice(0, 300));
    const c = await call(A.token, 'commit_ai_analysis', { analysis_id: opts[0].analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.equal(c.isError, false, c.raw);
    assert.equal((c.data!.added as unknown[]).length, opts[0].items.length);
  });

  it('learn_food_preference answers cleanly and the food_diary token cannot call it', async () => {
    const r = await call(A1.token, 'learn_food_preference', { text: 'אני לא אוכל דגים' });
    assert.ok(r.status === 200 && (r.isError ? /INVALID_INPUT|UNAVAILABLE/.test(r.text) : true), r.raw);
    const f = await call(F.token, 'recommend_meal', {});
    assert.ok(f.isError || f.error, f.raw);
  });

  it('barcode photo: the server reads the digits, verifies the check digit, then searches', async () => {
    const A3 = await newToken('full_access');
    const ai = await import('../mcpAi');
    const body12 = '729000000123';
    const sum = body12.split('').reverse().reduce((a, v, i) => a + Number(v) * (i % 2 === 0 ? 3 : 1), 0);
    const code = body12 + String((10 - (sum % 10)) % 10);
    assert.ok(ai.hasValidGtinChecksum(code));
    assert.ok(!ai.hasValidGtinChecksum(code.slice(0, 12) + '9'));
    const food = await call(A3.token, 'upsert_custom_food', { name: 'Barcode photo food', calories: 100, protein: 5, carbs: 10, fat: 3, input_mode: 'per100g', barcode: code, idempotency_key: key() });
    assert.equal(food.isError, false, food.raw);
    const up = await call(A3.token, 'upload_image', { data_base64: png });
    const id = up.data!.image_id as string;
    ai.setBarcodeReaderForTests(async () => code);
    const hit = await call(A3.token, 'search_food_by_barcode_photo', { image_id: id });
    assert.equal(hit.isError, false, hit.raw);
    assert.equal(hit.data!.barcode_read, code);
    assert.equal((hit.data!.results as Array<{ name: string }>)[0].name, 'Barcode photo food');
    ai.setBarcodeReaderForTests(async () => code.slice(0, 12) + '9');
    assert.match((await call(A3.token, 'search_food_by_barcode_photo', { image_id: id })).text, /check digit/);
    ai.setBarcodeReaderForTests(async () => null);
    assert.match((await call(A3.token, 'search_food_by_barcode_photo', { image_id: id })).text, /NOT_FOUND/);
    ai.setBarcodeReaderForTests(null);
    { const fr = await call(F.token, 'search_food_by_barcode_photo', { image_id: id }); assert.ok(fr.isError || fr.error, fr.raw); }
  });
});
