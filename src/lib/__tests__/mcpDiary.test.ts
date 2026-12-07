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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-diary-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'diary-test-secret';
env.COACH_EMAIL = 'admin@diary.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'diary-invite';
env.MCP_AGENT_TOKENS_ENABLED = 'true';
delete env.MCP_POC_TOKEN;
delete env.MCP_POC_TRAINEE_ID;

type Handler = (req: NextRequest) => Promise<Response> | Response;
let mcp: Record<string, Handler>;
let mgmt: Record<string, Handler>;
let store: typeof import('../serverStore');
let diary: typeof import('../mcpDiary');
let water: typeof import('../mcpWater');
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
async function newToken(preset: 'water_only' | 'diary_read' | 'food_diary'): Promise<{ token: string; id: string }> {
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
const key = () => `diary-key-${String(++k).padStart(6, '0')}`;
async function toolNames(token: string) {
  const j = await (await rpc('tools/list', {}, token)).json();
  return (j.result.tools as { name: string }[]).map((t) => t.name).sort();
}

let W: { token: string; id: string };
let R: { token: string; id: string };
let F: { token: string; id: string };
let catalogId = '';
let slotId = '';

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  diary = await import('../mcpDiary');
  water = await import('../mcpWater');
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', {}, { action: 'register', name: 'Diary Trainee', email: 'd@diary.test', password: PASSWORD, inviteCode: 'diary-invite' })
  );
  traineeId = (await res.json()).user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  const { ISRAELI_FOOD_CATALOG } = await import('../../data/israeliFoodCatalog');
  catalogId = ISRAELI_FOOD_CATALOG.find((x) => x.per100g.calories > 50)!.id;
  W = await newToken('water_only');
  R = await newToken('diary_read');
  F = await newToken('food_diary');
  // give the trainee a deterministic meal template
  await store.updateTraineeAtomic(traineeId, (t) => ({
    ...t,
    workoutTemplate: {
      ...t.workoutTemplate,
      meals: [
        { id: 'slot-b', name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } },
        { id: 'slot-l', name: 'ארוחת צהריים', timeHint: '13:00', targets: { calories: 700, protein: 40, carbs: 70, fat: 20 } },
      ],
    },
  }));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('scope gating', () => {
  it('each preset lists exactly its tools', async () => {
    const [w, r, f] = [W, R, F];
    assert.deepEqual(await toolNames(w.token), ['log_water']);
    assert.deepEqual(await toolNames(r.token), ['get_day', 'get_range_summary', 'search_food']);
    assert.deepEqual(await toolNames(f.token), ['add_food_item', 'get_day', 'get_range_summary', 'log_metrics', 'log_water', 'remove_food_item', 'search_food']);
  });

  it('a read-only token cannot call a write tool even by name', async () => {
    const r = R;
    const res = await call(r.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 100, catalog_id: catalogId, idempotency_key: key() });
    assert.ok(res.isError || res.error, res.raw);
    const day = await call(r.token, 'get_day', {});
    assert.equal(day.data!.consumed.calories, 0);
  });

  it('a water-only token cannot read the diary', async () => {
    const w = W;
    const res = await call(w.token, 'get_day', {});
    assert.ok(res.isError || res.error, res.raw);
  });
});

describe('reads', () => {
  it('get_day returns slots, targets and no private fields', async () => {
    const r = R;
    const res = await call(r.token, 'get_day', {});
    assert.equal(res.isError, false, res.raw);
    const d = res.data!;
    assert.deepEqual(d.slots.map((s: any) => s.slot_id), ['slot-b', 'slot-l']);
    assert.equal(d.daily_targets.calories, 1200);
    for (const bad of ['photo', 'history', 'chat', 'coachFeedback', 'password', 'agentTokens', 'email', 'phone']) {
      assert.ok(!res.raw.includes(bad), `${bad} leaked`);
    }
  });

  it('get_day validates the date; get_range_summary caps the range at 14 days', async () => {
    const r = R;
    assert.equal((await call(r.token, 'get_day', { date: '2026-13-40' })).isError, true);
    assert.equal((await call(r.token, 'get_range_summary', { from: '2026-01-01', to: '2026-01-20' })).isError, true);
    assert.equal((await call(r.token, 'get_range_summary', { from: '2026-02-01', to: '2026-01-20' })).isError, true);
    const ok = await call(r.token, 'get_range_summary', { from: '2026-01-01', to: '2026-01-14' });
    assert.equal(ok.isError, false, ok.raw);
    assert.equal(ok.data!.days.length, 14);
  });

  it('search_food returns catalog ids with per-100g values', async () => {
    const r = R;
    const res = await call(r.token, 'search_food', { query: 'חזה' });
    assert.equal(res.isError, false, res.raw);
    assert.ok(Array.isArray(res.data!.results));
    assert.ok((await call(r.token, 'search_food', { query: 'a' })).isError);
  });
});

describe('writes', () => {
  it('add_food_item computes macros server-side, is idempotent, and removal works', async () => {
    const f = F;
    const idem = key();
    const add = await call(f.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 200, catalog_id: catalogId, idempotency_key: idem });
    assert.equal(add.isError, false, add.raw);
    const { ISRAELI_FOOD_CATALOG } = await import('../../data/israeliFoodCatalog');
    const cat = ISRAELI_FOOD_CATALOG.find((x) => x.id === catalogId)!;
    assert.equal(add.data!.added.calories, Math.round(cat.per100g.calories * 2));
    const itemId = add.data!.item_id as string;

    const replay = await call(f.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 200, catalog_id: catalogId, idempotency_key: idem });
    assert.equal(replay.data!.replayed, true);
    const conflict = await call(f.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 300, catalog_id: catalogId, idempotency_key: idem });
    assert.match(conflict.text, /IDEMPOTENCY_CONFLICT/);

    const day = await call(f.token, 'get_day', {});
    const slot = day.data!.slots.find((s: any) => s.slot_id === 'slot-b');
    assert.equal(slot.items.length, 1, 'the replay must not add a second item');
    assert.equal(slot.items[0].id, itemId);

    // the app's own history was written, so "restore" keeps working
    const t = await store.getSingleTraineeFromServer(traineeId);
    const meal = t!.logs[day.data!.date].meals['slot-b'];
    assert.equal(meal.history![0].kind, 'manual_add');
    assert.equal(meal.history![0].actorRole, 'trainee');

    const rm = await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: itemId, idempotency_key: key() });
    assert.equal(rm.isError, false, rm.raw);
    assert.equal(rm.data!.slot_totals.calories, 0);
    assert.equal((await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: itemId, idempotency_key: key() })).isError, true);
    const t2 = await store.getSingleTraineeFromServer(traineeId);
    assert.equal(t2!.logs[day.data!.date].meals['slot-b'].history![0].kind, 'manual_remove');
  });

  it('free items need plausible per-100g values; unknown slots, huge grams and bad times are refused', async () => {
    const f = F;
    const base = { meal_slot_id: 'slot-l', grams: 100, idempotency_key: key() };
    const ok = await call(f.token, 'add_food_item', { ...base, name: 'Test food', per_100g: { calories: 120, protein: 10, carbs: 10, fat: 4 } });
    assert.equal(ok.isError, false, ok.raw);
    const bad = await call(f.token, 'add_food_item', { ...base, idempotency_key: key(), name: 'Impossible', per_100g: { calories: 100, protein: 90, carbs: 90, fat: 90 } });
    assert.match(bad.text + bad.raw, /not plausible|INVALID/);
    assert.match((await call(f.token, 'add_food_item', { ...base, idempotency_key: key(), catalog_id: catalogId, meal_slot_id: 'nope' })).text, /UNKNOWN_SLOT/);
    assert.equal((await call(f.token, 'add_food_item', { ...base, idempotency_key: key(), catalog_id: catalogId, grams: 99999 })).isError, true);
    assert.equal((await call(f.token, 'add_food_item', { ...base, idempotency_key: key(), catalog_id: catalogId, meal_time: '25:99' })).isError, true);
    assert.equal((await call(f.token, 'add_food_item', { ...base, idempotency_key: key(), catalog_id: 'does-not-exist-123' })).isError, true);
    assert.equal((await call(f.token, 'add_food_item', { ...base, idempotency_key: 'short' , catalog_id: catalogId })).isError, true);
  });

  it('refuses future dates, dates older than 14 days, and coach-locked dates', async () => {
    const f = F;
    const today = water.israelDateKey();
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const old = new Date(Date.parse(`${today}T00:00:00Z`) - 20 * 86400000).toISOString().slice(0, 10);
    const args = { meal_slot_id: 'slot-b', grams: 50, catalog_id: catalogId };
    assert.equal((await call(f.token, 'add_food_item', { ...args, idempotency_key: key(), date: tomorrow })).isError, true);
    assert.equal((await call(f.token, 'add_food_item', { ...args, idempotency_key: key(), date: old })).isError, true);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, blockedDates: [today] }));
    const blocked = await call(f.token, 'add_food_item', { ...args, idempotency_key: key() });
    assert.match(blocked.text, /DATE_BLOCKED/);
    assert.match((await call(f.token, 'log_metrics', { idempotency_key: key(), weight_kg: 70 })).text, /DATE_BLOCKED/);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, blockedDates: [] }));
  });

  it('log_metrics sets weight, sleep and workout, validates ranges, and is idempotent', async () => {
    const f = F;
    const idem = key();
    const ok = await call(f.token, 'log_metrics', { idempotency_key: idem, weight_kg: 71.26, sleep_hours: 7.5, workout: { completed: true, type: 'Full Body', duration_minutes: 50 } });
    assert.equal(ok.isError, false, ok.raw);
    assert.equal(ok.data!.weight_kg, 71.3);
    assert.equal(ok.data!.workout.duration_minutes, 50);
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: idem, weight_kg: 71.26, sleep_hours: 7.5, workout: { completed: true, type: 'Full Body', duration_minutes: 50 } })).data!.replayed, true);
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: key(), weight_kg: 5 })).isError, true);
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: key() })).isError, true);
  });
});

describe('revocation and isolation', () => {
  it('a revoked token fails immediately on reads and writes', async () => {
    const f = await newToken('food_diary');
    assert.equal((await call(f.token, 'get_day', {})).isError, false);
    const r = await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke', id: f.id }));
    assert.equal(r.status, 200);
    const after = await call(f.token, 'get_day', {});
    assert.ok(after.status === 401 || after.isError || after.error, after.raw);
  });

  it('the master switch blocks diary reads and writes of live tokens', async () => {
    const f = F;
    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'set-access', disabled: true }));
    const res = await call(f.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 50, catalog_id: catalogId, idempotency_key: key() });
    assert.ok(res.status === 401 || res.isError || res.error, res.raw);
    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'set-access', disabled: false }));
  });

  it('library calls without a personal token (static token path) cannot use diary tools', async () => {
    const r = await diary.getDayForAgent(traineeId, {}, {});
    assert.equal(r.ok, false);
    const w = await diary.addFoodItemForAgent(traineeId, { meal_slot_id: 'slot-b', grams: 10, catalog_id: catalogId, idempotency_key: key() }, {});
    assert.equal(w.ok, false);
  });

  it('safeText strips control and bidi characters and tags', () => {
    assert.equal(diary.safeText('a‮b<script>\n c'), 'a b script c');
  });
});

describe('connection prompt follows the permissions', () => {
  it('describes only the tools the preset really has', async () => {
    const { buildAgentConnectionPrompt: b } = await import('../agentPrompt');
    const url = 'https://x.test/api/mcp';
    for (const lang of ['he', 'en'] as const) {
      const water = b(url, lang, 'water_only');
      const read = b(url, lang, 'diary_read');
      const full = b(url, lang, 'food_diary');
      assert.ok(!/add_food_item|get_day/.test(water));
      assert.ok(/get_day/.test(read) && !/add_food_item/.test(read) && !/log_water/.test(read));
      assert.ok(/add_food_item/.test(full) && /remove_food_item/.test(full) && /log_metrics/.test(full) && /log_water/.test(full));
      for (const p of [water, read, full]) assert.ok(!/spot_pat_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{20,}/.test(p));
    }
  });
  it('the create route returns the prompt of the chosen preset', async () => {
    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke-all' }));
    const r = await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'create', name: 'p', preset: 'food_diary', password: PASSWORD, acknowledgedNoPaste: true, promptSentToAgent: true, lang: 'en' }));
    const j = await r.json();
    assert.match(j.connectionPrompt, /add_food_item/);
  });
});
