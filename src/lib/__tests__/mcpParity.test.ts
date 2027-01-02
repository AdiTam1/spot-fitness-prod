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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-parity-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'parity-test-secret';
env.COACH_EMAIL = 'admin@parity.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'parity-invite';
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




let png: string;
const blobs = new Map<string, { buffer: Buffer; mime: string }>();
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const dayOffset = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const slotId = 'slot-b';
let sess: Record<string, Handler>;
let u = 0;
interface User { id: string; cookie: string; token: string; tokenId: string }

async function makeUser(preset: 'water_only' | 'diary_read' | 'food_diary' | 'full_access' = 'full_access'): Promise<User> {
  const i = ++u;
  const res = await sess.POST(mk('/api/auth/session', 'POST', {}, { action: 'register', name: `Parity ${i}`, email: `p${i}@parity.test`, password: PASSWORD, inviteCode: 'parity-invite' }));
  const id = (await res.json()).user.id as string;
  const ck = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  const meals = [{ id: slotId, name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } }];
  await store.updateTraineeAtomic(id, (t) => ({ ...t, workoutTemplate: { ...t.workoutTemplate, meals }, restTemplate: { ...(t as any).restTemplate, meals } }));
  const saved = cookie;
  cookie = ck;
  const tk = await newToken(preset);
  cookie = saved;
  return { id, cookie: ck, token: tk.token, tokenId: tk.id };
}
async function addFood(user: User, date?: string) {
  const { ISRAELI_FOOD_CATALOG } = await import('../../data/israeliFoodCatalog');
  return call(user.token, 'add_food_item', { meal_slot_id: slotId, catalog_id: ISRAELI_FOOD_CATALOG[0].id, grams: 100, idempotency_key: key(), ...(date ? { date } : {}) });
}

// Every tool and the scopes it needs. If a tool is registered under another scope the matrix below fails.
const TOOL_SCOPES: Record<string, string[]> = {
  log_water: ['water:write'],
  get_day: ['diary:read'], get_range_summary: ['diary:read'], get_meal_history: ['diary:read'], get_steps: ['diary:read'], get_body_overview: ['diary:read'], export_meals: ['diary:read'], list_logged_foods: ['diary:read'],
  search_food: ['foods:read'],
  add_food_item: ['diary:write'], log_saved_meal: ['diary:write'], remove_food_item: ['diary:write'], log_metrics: ['diary:write'], set_day_type: ['diary:write'], update_food_item: ['diary:write'], set_meal_time: ['diary:write'],
  restore_meal_history: ['diary:write'], restore_removed_item: ['diary:write'], add_cardio_session: ['diary:write'], remove_cardio_session: ['diary:write'], log_body: ['diary:write'],
  group_food_items: ['diary:write'], ungroup_food_item: ['diary:write'], copy_food_items: ['diary:write'], move_food_items: ['diary:write'], upsert_saved_meal: ['diary:write'], delete_saved_meal: ['diary:write'],
  get_preferences: ['prefs:read'],
  set_favorite_food: ['prefs:write'], upsert_serving_tool: ['prefs:write'], delete_serving_tool: ['prefs:write'], upsert_custom_unit: ['prefs:write'], delete_custom_unit: ['prefs:write'],
  upsert_custom_food: ['prefs:write'], delete_custom_food: ['prefs:write'], set_push_prefs: ['prefs:write'],
  upload_image: ['media:write'], add_meal_photo: ['media:write', 'diary:write'], remove_meal_photo: ['media:write', 'diary:write'], set_meal_photo_note: ['media:write', 'diary:write'],
  get_image: ['media:read'], get_meal_photos: ['media:read'], get_meal_photo: ['media:read'],
  analyze_meal: ['ai:use'], recommend_meal: ['ai:use'], learn_food_preference: ['ai:use'],
  search_food_by_barcode_photo: ['ai:use', 'foods:read'], commit_ai_analysis: ['ai:use', 'diary:write'], correct_meal_analysis: ['ai:use'],
  get_meal_chat: ['chat:read'], get_coach_edits: ['chat:read'],
  send_meal_chat_message: ['chat:write'], edit_meal_chat_message: ['chat:write'], delete_meal_chat_message: ['chat:write'], mark_meal_chat_read: ['chat:write'], mark_coach_edits_seen: ['chat:write'],
};
const PRESET_SCOPES: Record<string, string[]> = {
  water_only: ['water:write'],
  diary_read: ['diary:read', 'foods:read'],
  food_diary: ['water:write', 'diary:read', 'diary:write', 'foods:read'],
  full_access: ['water:write', 'diary:read', 'diary:write', 'foods:read', 'prefs:read', 'prefs:write', 'ai:use', 'media:read', 'media:write', 'chat:read', 'chat:write'],
};

before(async () => {
  sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  const media = await import('../mcpMedia');
  media.setAgentMediaBackendForTests({
    put: async (p, b, m) => { blobs.set(p, { buffer: b, mime: m }); return true; },
    get: async (p) => blobs.get(p) ?? null,
    remove: async (p) => { blobs.delete(p); },
  });
  const sharp = (await import('sharp')).default;
  png = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#39c' } }).png().toBuffer()).toString('base64');
});
after(() => { process.chdir(originalCwd); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('scope matrix: every preset lists exactly the tools its scopes allow', () => {
  for (const preset of Object.keys(PRESET_SCOPES) as Array<keyof typeof PRESET_SCOPES>) {
    it(preset, async () => {
      const user = await makeUser(preset as 'full_access');
      const listed = await toolNames(user.token);
      const expected = Object.entries(TOOL_SCOPES).filter(([, need]) => need.every((s) => PRESET_SCOPES[preset].includes(s))).map(([n]) => n).sort();
      assert.deepEqual(listed, expected);
      // a tool that is not listed cannot be called by name either
      const hidden = Object.keys(TOOL_SCOPES).filter((n) => !listed.includes(n)).slice(0, 6);
      for (const n of hidden) {
        const r = await call(user.token, n, { meal_slot_id: slotId, idempotency_key: key() });
        assert.ok(r.isError || r.error, `${preset} must not be able to call ${n}: ${r.raw.slice(0, 160)}`);
      }
    });
  }
  it('no tool can touch passwords, tokens, accounts, sharing or other people', async () => {
    const user = await makeUser('full_access');
    const names = await toolNames(user.token);
    assert.ok(!names.some((n) => /password|token|account|share|coach_|trainee|admin|logout|delete_account/.test(n.replace('get_coach_edits', '').replace('mark_coach_edits_seen', ''))), names.join(','));
    assert.deepEqual(names.filter((n) => !(n in TOOL_SCOPES)), [], 'every registered tool must be in the matrix');
  });
});

describe('revocation reaches every kind of tool', () => {
  const probes: Array<[string, Record<string, unknown>]> = [
    ['get_day', {}], ['add_food_item', { meal_slot_id: slotId, grams: 10, name: 'x', per_100g: { calories: 1, protein: 0, carbs: 0, fat: 0 } }],
    ['get_preferences', {}], ['set_push_prefs', { coach_messages: false }], ['upload_image', {}], ['analyze_meal', { text: 'לחם' }], ['recommend_meal', {}],
    ['get_meal_chat', { meal_slot_id: slotId }], ['send_meal_chat_message', { meal_slot_id: slotId, text: 'hi' }], ['get_coach_edits', {}], ['get_meal_photos', { meal_slot_id: slotId }],
  ];
  const attempt = async (token: string) => {
    const out: string[] = [];
    for (const [n, a] of probes) {
      const args = n === 'upload_image' ? { data_base64: png } : { ...a };
      const r = await call(token, n, { ...args, idempotency_key: key() });
      out.push(`${n}:${r.status}:${r.status !== 200 || r.isError || r.error ? 'refused' : 'OK'}`);
    }
    return out;
  };
  it('works before, refused after: agent access switch, suspended account, password change (session version), revoked token', async () => {
    const mkOne = async () => { const x = await makeUser('full_access'); await addFood(x); return x; };
    // control: the same probes succeed while the token is healthy (at least the cheap ones)
    const ok = await mkOne();
    assert.equal((await call(ok.token, 'get_day', {})).isError, false);
    assert.equal((await call(ok.token, 'get_meal_chat', { meal_slot_id: slotId })).isError, false);

    const a = await mkOne();
    await store.updateTraineeAtomic(a.id, (t) => ({ ...t, agentAccessDisabled: true }));
    const b = await mkOne();
    await store.updateTraineeAtomic(b.id, (t) => ({ ...t, status: 'suspended' as never }));
    const c = await mkOne();
    await store.updateTraineeAtomic(c.id, (t) => ({ ...t, sessionVersion: (t.sessionVersion || 1) + 1 }));
    const d = await mkOne();
    await store.updateTraineeAtomic(d.id, (t) => ({ ...t, agentTokens: (t.agentTokens || []).map((e) => ({ ...e, revokedAt: new Date().toISOString() })) }));
    for (const [label, user] of [['agent switch', a], ['suspended', b], ['sessionVersion', c], ['revoked', d]] as const) {
      const res = await attempt(user.token);
      for (const line of res) {
        assert.ok(!line.endsWith(':OK'), `${label}: ${line}\n${res.join('\n')}`);
      }
    }
  });
});

describe('isolation between trainees', () => {
  it('another trainee cannot use my image ids, my analysis, my chat or my photos', async () => {
    const x = await makeUser();
    const y = await makeUser();
    await addFood(x);
    await addFood(y);
    const up = await call(x.token, 'upload_image', { data_base64: png, purpose: 'chat' });
    const imageId = up.data!.image_id as string;
    for (const [tool, args] of [
      ['get_image', { image_id: imageId }],
      ['analyze_meal', { image_ids: [imageId] }],
      ['add_meal_photo', { meal_slot_id: slotId, image_id: imageId, idempotency_key: key() }],
      ['send_meal_chat_message', { meal_slot_id: slotId, image_ids: [imageId], idempotency_key: key() }],
      ['search_food_by_barcode_photo', { image_id: imageId }],
      ['correct_meal_analysis', { analysis_id: 'x'.repeat(30), image_ids: [imageId] }],
    ] as const) {
      const r = await call(y.token, tool, args as Record<string, unknown>);
      assert.ok(r.isError, `${tool}: ${r.raw.slice(0, 200)}`);
      assert.match(r.text, /INVALID_INPUT|NOT_FOUND/, tool);
    }
    const an = await call(x.token, 'analyze_meal', { text: 'פסטה 150 גרם' });
    const stolen = await call(y.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() });
    assert.match(stolen.text, /INVALID_INPUT/);
    const corrected = await call(y.token, 'correct_meal_analysis', { analysis_id: an.data!.analysis_id, text: 'אורז' });
    assert.match(corrected.text, /INVALID_INPUT/);
    await call(x.token, 'send_meal_chat_message', { meal_slot_id: slotId, text: 'private note', idempotency_key: key() });
    const yChat = await call(y.token, 'get_meal_chat', { meal_slot_id: slotId });
    assert.ok(!yChat.raw.includes('private note'));
    assert.equal(yChat.data!.total_messages, 0);
  });
});

describe('dates and locked days follow the app', () => {
  it('writes refuse future days and coach-locked days; days older than 14 ask for a date confirmation', async () => {
    const x = await makeUser();
    await addFood(x);
    const locked = dayOffset(-2);
    await store.updateTraineeAtomic(x.id, (t) => ({ ...t, blockedDates: [locked] }));
    const up = await call(x.token, 'upload_image', { data_base64: png, purpose: 'meal' });
    const an = await call(x.token, 'analyze_meal', { text: 'אורז 100 גרם' });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['add_food_item', { grams: 10, name: 'a', per_100g: { calories: 1, protein: 0, carbs: 0, fat: 0 } }],
      ['commit_ai_analysis', { analysis_id: an.data!.analysis_id }],
      ['add_meal_photo', { image_id: up.data!.image_id }],
      ['set_meal_time', { meal_time: '09:00' }],
      ['log_metrics', { weight_kg: 80 }],
    ];
    for (const [tool, extra] of cases) {
      for (const [label, date, re] of [['future', dayOffset(2), /INVALID_INPUT/], ['too old', dayOffset(-20), /OLD_DATE_CONFIRM/], ['locked', locked, /DATE_BLOCKED/]] as const) {
        const r = await call(x.token, tool, { meal_slot_id: slotId, date, idempotency_key: key(), ...extra });
        assert.ok(r.isError && re.test(r.text), `${tool} ${label}: ${r.raw.slice(0, 200)}`);
      }
    }
  });
  it('the chat belongs to a logged meal: no chat on an empty meal or an unknown slot', async () => {
    const x = await makeUser();
    const r = await call(x.token, 'send_meal_chat_message', { meal_slot_id: slotId, text: 'hello', idempotency_key: key() });
    assert.match(r.text, /NOT_FOUND/);
    await addFood(x);
    assert.equal((await call(x.token, 'send_meal_chat_message', { meal_slot_id: slotId, text: 'hello', idempotency_key: key() })).isError, false);
    assert.match((await call(x.token, 'send_meal_chat_message', { meal_slot_id: 'nope', text: 'hello', idempotency_key: key() })).text, /NOT_FOUND/);
  });
  it('an analysis cannot be saved twice into the same meal with a new key', async () => {
    const x = await makeUser();
    const an = await call(x.token, 'analyze_meal', { text: 'עוף 120 גרם' });
    assert.equal((await call(x.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() })).isError, false);
    assert.match((await call(x.token, 'commit_ai_analysis', { analysis_id: an.data!.analysis_id, meal_slot_id: slotId, idempotency_key: key() })).text, /IDEMPOTENCY_CONFLICT.*already saved/);
  });
});

describe('answers are clear', () => {
  it('failures start with a stable code and say what to do', async () => {
    const x = await makeUser();
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['add_food_item', { meal_slot_id: slotId, grams: 10, name: 'x' }, /^INVALID_INPUT: .*(catalog_id|per_100g)/],
      ['add_food_item', { meal_slot_id: 'zzz', grams: 10, name: 'x', per_100g: { calories: 1, protein: 0, carbs: 0, fat: 0 }, idempotency_key: 'short' }, /idempotency|Input validation/i],
      ['get_meal_photo', { meal_slot_id: slotId }, /^NOT_FOUND: .*no photos/i],
      ['get_image', { image_id: 'trainees/other/agent_upload/2026-01-01/img-aaaa.png' }, /^INVALID_INPUT: image_id is not valid/],
      ['analyze_meal', {}, /^INVALID_INPUT: Give text, image_ids, or both/],
      ['commit_ai_analysis', { analysis_id: 'a'.repeat(40), meal_slot_id: slotId, idempotency_key: key() }, /^INVALID_INPUT: analysis_id is invalid or expired\. Run analyze_meal again/],
      ['upload_image', { data_base64: 'A'.repeat(200) }, /^INVALID_INPUT: data_base64 must be a JPEG\/PNG\/WebP\/HEIC image/],
    ];
    for (const [tool, args, re] of cases) {
      const r = await call(x.token, tool, { idempotency_key: key(), ...args });
      assert.ok(r.isError, `${tool}: ${r.raw.slice(0, 160)}`);
      assert.match(r.text, re, tool);
    }
  });
});

describe('payload sizes (Vercel Fast Origin Transfer)', () => {
  it('every tool answer stays small; images are normalised', async () => {
    const x = await makeUser();
    await addFood(x);
    const sharp = (await import('sharp')).default;
    const noisy = (w: number, h: number, q: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 50 } } }).jpeg({ quality: q }).toBuffer();
    // An agent image above the agent cap (1.5 MB) is refused: every byte of it crosses Vercel.
    const tooBig = await noisy(2400, 1800, 85);
    assert.ok(tooBig.length > 1_500_000, `test image ${tooBig.length}`);
    const refusedRes = await rpc('tools/call', { name: 'upload_image', arguments: { data_base64: tooBig.toString('base64'), purpose: 'meal' } }, x.token);
    assert.equal(refusedRes.status, 413, 'the route refuses the body before any work');
    // Just under the body limit but over the image cap: the tool refuses it and tells the agent what to do.
    const overCap = Buffer.concat([await noisy(1600, 1200, 80), Buffer.alloc(1_000_000, 1)]).subarray(0, 1_510_000);
    const refused = await call(x.token, 'upload_image', { data_base64: overCap.toString('base64'), purpose: 'meal' });
    assert.equal(refused.isError, true);
    assert.match(refused.raw, /1\.5 MB/);
    const big = await noisy(1600, 1200, 80);
    assert.ok(big.length > 500_000 && big.length < 1_500_000, `test image ${big.length}`);
    const up = await call(x.token, 'upload_image', { data_base64: big.toString('base64'), purpose: 'meal' });
    assert.equal(up.isError, false, up.raw.slice(0, 200));
    // pure noise is the worst case for JPEG; real photos come out at roughly 150-400 KB
    assert.ok((up.data!.bytes as number) < 1_000_000 && (up.data!.bytes as number) < big.length, `stored image should be normalised, got ${up.data!.bytes} from ${big.length}`);
    await call(x.token, 'add_meal_photo', { meal_slot_id: slotId, image_id: up.data!.image_id, idempotency_key: key() });
    const sizes: Record<string, number> = {};
    const measure = async (label: string, name: string, args: Record<string, unknown>) => {
      const res = await rpc('tools/call', { name, arguments: args }, x.token);
      const text = await res.text();
      sizes[label] = Buffer.byteLength(text);
    };
    await measure('get_day', 'get_day', {});
    await measure('export_meals(14d)', 'export_meals', { from: dayOffset(-13), to: today() });
    await measure('get_range_summary(14d)', 'get_range_summary', { from: dayOffset(-13), to: today() });
    await measure('get_image', 'get_image', { image_id: up.data!.image_id });
    await measure('get_meal_photo', 'get_meal_photo', { meal_slot_id: slotId, index: 0 });
    await measure('analyze_meal', 'analyze_meal', { text: 'פסטה 200 גרם עם רוטב, סלט ירקות, חזה עוף 150 גרם' });
    await measure('get_meal_chat', 'get_meal_chat', { meal_slot_id: slotId, limit: 40 });
    await measure('get_preferences', 'get_preferences', {});
    console.log('PAYLOAD_BYTES', JSON.stringify(sizes));
    for (const [k2, v] of Object.entries(sizes)) {
      const cap = k2.startsWith('get_image') || k2.startsWith('get_meal_photo') ? 150_000 : 60_000;
      assert.ok(v < cap, `${k2} answered ${v} bytes (cap ${cap})`);
    }
  });
});

describe('emergency switch for image traffic', () => {
  it('MCP_MEDIA_DISABLED=true hides every image tool and the big body limit, nothing else changes', async () => {
    const x = await makeUser();
    const before = await toolNames(x.token);
    assert.ok(before.includes('upload_image') && before.includes('get_meal_photo'));
    env.MCP_MEDIA_DISABLED = 'true';
    try {
      const names = await toolNames(x.token);
      for (const t of ['upload_image', 'get_image', 'get_meal_photos', 'get_meal_photo', 'add_meal_photo', 'remove_meal_photo', 'set_meal_photo_note']) assert.ok(!names.includes(t), t);
      for (const t of ['get_day', 'analyze_meal', 'get_meal_chat', 'send_meal_chat_message']) assert.ok(names.includes(t), t);
      const res = await rpc('tools/call', { name: 'get_day', arguments: { date: 'x'.repeat(100_000) } }, x.token);
      assert.equal(res.status, 413);
    } finally {
      delete env.MCP_MEDIA_DISABLED;
    }
  });
});

describe('photo tools change the diary, so they need diary:write too', () => {
  it('a token with media:write but without diary:write does not get add/remove/note photo tools', async () => {
    const x = await makeUser();
    await store.updateTraineeAtomic(x.id, (t) => ({ ...t, agentTokens: (t.agentTokens || []).map((e) => ({ ...e, scopes: e.scopes.filter((s) => s !== 'diary:write') })) }));
    const names = await toolNames(x.token);
    assert.ok(names.includes('upload_image') && names.includes('get_meal_photo'));
    for (const t of ['add_meal_photo', 'remove_meal_photo', 'set_meal_photo_note', 'add_food_item']) assert.ok(!names.includes(t), t);
  });
  it('attaching needs an upload made for a meal; analysis uploads cannot be attached', async () => {
    const x = await makeUser();
    await addFood(x);
    const general = await call(x.token, 'upload_image', { data_base64: png });
    const r = await call(x.token, 'add_meal_photo', { meal_slot_id: slotId, image_id: general.data!.image_id, idempotency_key: key() });
    assert.match(r.text, /INVALID_INPUT.*purpose "meal"/);
  });
});

describe('cleanup of unused uploads', () => {
  it('plan: general after a day, attachable after a week unless the diary uses it, overflow trimmed', async () => {
    const { planUploadSweep } = await import('../mcpMedia');
    const now = Date.parse('2026-12-10T12:00:00Z');
    const iso = (h: number) => new Date(now - h * 3600_000).toISOString();
    const g = (n: string) => `trainees/t1/agent_upload/2026-12-01/img-${n}.jpg`;
    const m = (n: string) => `trainees/t1/meal/2026-12-01/img-${n}.jpg`;
    const plan = planUploadSweep(
      [{ path: g('new1'), at: iso(2) }, { path: g('old1'), at: iso(30) }, { path: m('used'), at: iso(24 * 8) }, { path: m('orphan'), at: iso(24 * 8) }, { path: m('fresh'), at: iso(24 * 2) }],
      `{"photo":"/api/media/view?path=${encodeURIComponent(m('used'))}"}`,
      now
    );
    assert.deepEqual(plan.remove.sort(), [g('old1'), m('orphan')].sort());
    assert.deepEqual(plan.keep.map((e) => e.path).sort(), [g('new1'), m('fresh')].sort());
    const many = Array.from({ length: 105 }, (_, i) => ({ path: g(`x${String(i).padStart(3, '0')}`), at: iso(1 + i / 1000) }));
    assert.equal(planUploadSweep(many, '', now).keep.length, 100);
  });
  it('an upload sweeps the trainee\'s stale images and keeps the used and the fresh ones', async () => {
    const x = await makeUser();
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    const week = new Date(Date.now() - 9 * 86400_000).toISOString();
    const gOld = `trainees/${x.id}/agent_upload/2026-11-01/img-oldgeneral.jpg`;
    const mUsed = `trainees/${x.id}/meal/2026-11-01/img-usedmeal01.jpg`;
    const mOrphan = `trainees/${x.id}/meal/2026-11-01/img-orphanmeal.jpg`;
    for (const p of [gOld, mUsed, mOrphan]) blobs.set(p, { buffer: Buffer.from(png, 'base64'), mime: 'image/png' });
    await store.updateTraineeAtomic(x.id, (t) => ({
      ...t,
      agentUploads: [{ path: gOld, at: old }, { path: mUsed, at: week }, { path: mOrphan, at: week }],
      logs: { ...t.logs, '2026-11-01': { date: '2026-11-01', dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { [slotId]: { mealSlotId: slotId, items: [], photoDataUrls: [`/api/media/view?path=${encodeURIComponent(mUsed)}`], updatedAt: '' } } } as never },
    }));
    const up = await call(x.token, 'upload_image', { data_base64: png });
    assert.equal(up.isError, false, up.raw);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!blobs.has(gOld), 'stale general upload deleted');
    assert.ok(!blobs.has(mOrphan), 'unused meal upload deleted');
    assert.ok(blobs.has(mUsed), 'a photo the diary still uses is kept');
    assert.ok(blobs.has(up.data!.image_id as string), 'the new upload is kept');
    const list = ((await store.getSingleTraineeFromServer(x.id))!.agentUploads || []).map((e) => e.path);
    assert.deepEqual(list, [up.data!.image_id]);
  });
});

