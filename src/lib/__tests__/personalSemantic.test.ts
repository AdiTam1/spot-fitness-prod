/**
 * MCP semantic search (catalog + the trainee's saved meals and personal foods) and log_saved_meal, in-process against the
 * local store. The embedding source is a deterministic fake (no DB cache, no Gemini).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-semantic-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'semantic-test-secret';
env.COACH_EMAIL = 'admin@semantic.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'semantic-invite';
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
const key = () => `sem-key-${String(++k).padStart(6, '0')}`;
async function toolNames(token: string) {
  const j = await (await rpc('tools/list', {}, token)).json();
  return (j.result.tools as { name: string }[]).map((t) => t.name).sort();
}


// Fake embeddings: one dimension per concept; a text gets weight on every concept whose words it contains.
const CONCEPTS: string[][] = [
  ['שייק', 'חלב', 'בננה', 'חלבון', 'smoothie'],
  ['אורז', 'פסטה', 'פחמימה'],
  ['עוף', 'חזה', 'בשר'],
  ['סלט', 'ירקות', 'מלפפון', 'עגבניה'],
  ['מתוק', 'שוקולד', 'עוגה'],
];
let created = 0;
let cachedReads = 0;
function fakeVec(text: string): string {
  const v = new Array(16).fill(0.01);
  CONCEPTS.forEach((words, i) => {
    if (words.some((w) => text.includes(w))) v[i] = 1;
  });
  return `[${v.join(',')}]`;
}
const cache = new Map<string, string>();

let F: { token: string; id: string };
let RD: { token: string; id: string };
let sem: typeof import('../personalSemantic');

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  store = await import('../serverStore');
  diary = await import('../mcpDiary');
  water = await import('../mcpWater');
  sem = await import('../personalSemantic');
  sem.setVectorSourceForTests({
    cached: async (t) => {
      cachedReads++;
      return cache.get(t) ?? null;
    },
    create: async (t) => {
      created++;
      const v = fakeVec(t);
      cache.set(t, v);
      return v;
    },
  });
  // semantic search is an admin switch (off by default): on for these tests, one test switches it off
  await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: true }));
  store.invalidateSemanticSearchFlagCache();
  const res = await sess.POST(mk('/api/auth/session', 'POST', {}, { action: 'register', name: 'Sem Trainee', email: 's@semantic.test', password: PASSWORD, inviteCode: 'semantic-invite' }));
  traineeId = (await res.json()).user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  F = await newToken('food_diary');
  RD = await newToken('diary_read');
  const it = (id: string, name: string, grams: number, kcal: number) => ({ id, name, grams, quantity: grams, unitLabel: 'גרם', macros: { calories: kcal, protein: 10, carbs: 20, fat: 5 } });
  await store.updateTraineeAtomic(traineeId, (t) => ({
    ...t,
    workoutTemplate: { ...t.workoutTemplate, meals: [{ id: 'slot-b', name: 'ארוחת בוקר', timeHint: '08:00', targets: { calories: 500, protein: 30, carbs: 50, fat: 15 } }] },
    savedMeals: [
      { id: 'p-shake', title: 'הקבוע של הבוקר', items: [it('a', 'חלב 1%', 250, 105), it('b', 'בננה', 120, 107), it('c', 'אבקת חלבון', 30, 120)], presetKind: 'meal', totalCalories: 332, totalProtein: 30, totalCarbs: 60, totalFat: 15, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'p-rice', title: 'אורז עם עוף', items: [it('d', 'אורז לבן', 200, 260), it('e', 'חזה עוף', 150, 240)], presetKind: 'dish', totalCalories: 500, totalProtein: 20, totalCarbs: 40, totalFat: 10, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'p-salad', title: 'סלט ירקות', items: [it('f', 'מלפפון', 100, 15)], presetKind: 'meal', totalCalories: 15, totalProtein: 1, totalCarbs: 3, totalFat: 0, updatedAt: '2026-01-01T00:00:00Z' },
    ] as never,
  }));
});
after(() => {
  sem.setVectorSourceForTests(null);
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('pure helpers', () => {
  it('cosine and name match', () => {
    const a = new Float32Array([1, 0, 0]);
    assert.equal(sem.cosine(a, a), 1);
    assert.equal(sem.cosine(a, new Float32Array([0, 1, 0])), 0);
    assert.equal(sem.cosine(a, new Float32Array([1, 0])), 0, 'different lengths never match');
    assert.equal(sem.nameMatches('אורז עוף', 'אורז עם עוף'), true);
    assert.equal(sem.nameMatches('אורז מלא', 'אורז עם עוף'), false);
  });
});

describe('search_food finds saved meals by meaning', () => {
  it('a descriptive query finds the shake preset that shares no word with it, and not the unrelated ones', async () => {
    const r = await call(F.token, 'search_food', { query: 'שייק חלבון' });
    assert.equal(r.isError, false, r.raw.slice(0, 300));
    const ids = (r.data!.saved_meals as { saved_meal_id: string; match: string }[]).map((x) => x.saved_meal_id);
    assert.deepEqual(ids, ['p-shake']);
    assert.equal(r.data!.saved_meals[0].match, 'semantic');
    assert.equal(r.data!.saved_meals[0].items_count, 3);
    assert.ok(r.data!.saved_meals[0].totals.calories > 300);
  });

  it('a name match is always returned and ranked first', async () => {
    const r = await call(F.token, 'search_food', { query: 'אורז' });
    const list = r.data!.saved_meals as { saved_meal_id: string; match: string; score: number }[];
    assert.equal(list[0].saved_meal_id, 'p-rice');
    assert.match(list[0].match, /name/);
  });

  it('new embeddings per search are capped, the quota is checked once, and cached vectors are reused', async () => {
    cache.clear();
    created = 0;
    sem.setVectorSourceForTests({
      cached: async (t) => cache.get(t) ?? null,
      create: async (t) => {
        created++;
        const v = fakeVec(t);
        cache.set(t, v);
        return v;
      },
    });
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      customFoods: Array.from({ length: 12 }, (_, i) => ({ id: `cfood-${i}`, name: `מאכל אישי מספר ${i}`, per100g: { calories: 100, protein: 5, carbs: 10, fat: 3 } })) as never,
    }));
    await call(F.token, 'search_food', { query: 'עוגת שוקולד' });
    assert.ok(created <= sem.MAX_NEW_EMBEDS_PER_CALL, `created ${created}`);
    const first = created;
    await call(F.token, 'search_food', { query: 'עוגת שוקולד' });
    assert.ok(created - first <= sem.MAX_NEW_EMBEDS_PER_CALL);
    assert.ok(created > first, 'the next search embeds the entries the first one skipped');
  });

  it('a read-only token sees saved meals in search but cannot log them', async () => {
    const r = await call(RD.token, 'search_food', { query: 'אורז' });
    assert.ok((r.data!.saved_meals as unknown[]).length >= 1);
    const w = await call(RD.token, 'log_saved_meal', { saved_meal_id: 'p-rice', meal_slot_id: 'slot-b', idempotency_key: key() });
    assert.ok(w.isError || w.error, w.raw.slice(0, 200));
  });
});

describe('stem match and the admin switch', () => {
  it('"קציצה" finds "קציצות ברוטב עגבניות" by stem even with semantic search switched off', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      savedMeals: [...(t.savedMeals || []), { id: 'p-kz', title: 'קציצות ברוטב עגבניות', items: [{ id: 'k1', name: 'קציצות בקר', grams: 200, quantity: 200, unitLabel: 'גרם', macros: { calories: 400, protein: 30, carbs: 10, fat: 25 } }], presetKind: 'meal', totalCalories: 400, totalProtein: 30, totalCarbs: 10, totalFat: 25, updatedAt: '2026-01-01T00:00:00Z' }] as never,
    }));
    await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: false }));
    store.invalidateSemanticSearchFlagCache();
    try {
      const before = created;
      const r = await call(F.token, 'search_food', { query: 'קציצה' });
      const list = r.data!.saved_meals as { saved_meal_id: string; match: string }[];
      assert.deepEqual(list.map((x) => x.saved_meal_id), ['p-kz']);
      assert.equal(list[0].match, 'name');
      // switched off: no semantic-only matches and no embedding work at all
      const s2 = await call(F.token, 'search_food', { query: 'שייק חלבון' });
      assert.deepEqual(s2.data!.saved_meals, []);
      assert.equal(created, before, 'no embeddings created while the switch is off');
    } finally {
      await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: true }));
      store.invalidateSemanticSearchFlagCache();
    }
  });
});

describe('app search box (/api/food/search?mode=saved): related dishes and meaning', () => {
  const search = async (q: string, mode = 'saved') => {
    const route = (await import('../../app/api/food/search/route')) as unknown as Record<string, Handler>;
    const res = await route.GET(mk(`/api/food/search?q=${encodeURIComponent(q)}&mode=${mode}`, 'GET', { cookie }));
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  let pickerCalls = 0;
  before(() => {
    // Fake LLM: for "קובה" it picks the meatball dish (what Flash does for real); nothing for other queries.
    sem.setRelatedPickerForTests(async (q, texts) => {
      pickerCalls++;
      return q.includes('קובה') ? texts.filter((t) => t.title.includes('קציצות')).map((t) => t.id) : [];
    });
  });
  after(() => sem.setRelatedPickerForTests(null));

  it('a meaning match comes back as an id + score only, no titles', async () => {
    const r = await search('שייק חלבון');
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const m = r.json.savedMealMatches as { id: string; match: string; score?: number }[];
    assert.deepEqual(m.map((x) => x.id), ['p-shake']);
    assert.equal(m[0].match, 'semantic');
    assert.ok(!r.text.includes('הקבוע של הבוקר'), 'saved meal titles never travel in the search answer');
  });

  it('with no name match a related dish is picked ("קובה" -> "קציצות ברוטב"), and the answer is cached', async () => {
    const before = pickerCalls;
    const r = await search('קובה');
    const m = r.json.savedMealMatches as { id: string; match: string }[];
    assert.equal(m[0].id, 'p-kz', r.text);
    assert.equal(m[0].match, 'related');
    assert.equal(pickerCalls, before + 1);
    await search('קובה');
    assert.equal(pickerCalls, before + 1, 'the same query and list is answered from the cache');
  });

  it('a name match never asks the LLM', async () => {
    const before = pickerCalls;
    await search('אורז');
    assert.equal(pickerCalls, before);
  });

  it('the catalog search answer carries none of it; a short query or the switch off returns nothing', async () => {
    assert.equal((await search('קובה', 'db')).json.savedMealMatches, undefined);
    assert.deepEqual((await search('של')).json.savedMealMatches, []);
    await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: false }));
    store.invalidateSemanticSearchFlagCache();
    try {
      assert.deepEqual((await search('שייק חלבון')).json.savedMealMatches, []);
    } finally {
      await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: true }));
      store.invalidateSemanticSearchFlagCache();
    }
  });
});

describe('MCP lists the other saved meal titles when nothing matches by name', () => {
  it('"קובה" (no name match) returns other_saved_meals; "אורז" (a name match) does not', async () => {
    // switch off: the fake vectors would call a concept-less word "similar" to everything
    await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: false }));
    store.invalidateSemanticSearchFlagCache();
    try {
      const r = await call(F.token, 'search_food', { query: 'קובה' });
      const others = r.data!.other_saved_meals as { saved_meal_id: string; title: string }[];
      assert.ok(others.some((o) => o.saved_meal_id === 'p-kz' && o.title.includes('קציצות')), r.raw.slice(0, 400));
      assert.deepEqual(Object.keys(others[0]).sort(), ['saved_meal_id', 'title']);
      const n = await call(F.token, 'search_food', { query: 'אורז' });
      assert.equal(n.data!.other_saved_meals, undefined);
    } finally {
      await store.updateServerMetaState((m) => ({ ...m, semanticSearchEnabled: true }));
      store.invalidateSemanticSearchFlagCache();
    }
  });
});

describe('agent guidance from the server', () => {
  it('initialize carries instructions that follow the token scopes and link the guide', async () => {
    const init = async (tok: string) =>
      (await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }, tok)).json();
    const f = await init(F.token);
    assert.match(f.result.instructions, /idempotency_key/);
    assert.match(f.result.instructions, /value_warning/);
    assert.match(f.result.instructions, /http:\/\/localhost\/llms\.txt/);
    const rd = await init(RD.token);
    assert.doesNotMatch(rd.result.instructions, /idempotency_key|log_water/);
  });

  it('search_food flags implausible values; add_food_item refuses impossible ones and warns on a mismatch', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      customFoods: [{ id: 'cf-bad', name: 'מלפפון חשוד', per100g: { calories: 300, protein: 0.7, carbs: 3.6, fat: 0.1 } }] as never,
    }));
    const r = await call(F.token, 'search_food', { query: 'מלפפון חשוד' });
    const bad = (r.data!.results as { catalog_id: string; value_warning?: string }[]).find((x) => x.catalog_id === 'cf-bad');
    assert.ok(bad, r.raw.slice(0, 300));
    assert.match(bad!.value_warning!, /nutrition label/);
    const imp = await call(F.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 100, name: 'x', per_100g: { calories: 500, protein: 60, carbs: 40, fat: 10 }, idempotency_key: key() });
    assert.ok(imp.isError && /impossible/.test(imp.text), imp.raw.slice(0, 200));
    const warn = await call(F.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 100, name: 'מלפפון', per_100g: { calories: 300, protein: 0.7, carbs: 3.6, fat: 0.1 }, idempotency_key: key() });
    assert.equal(warn.isError, false, warn.raw.slice(0, 200));
    assert.match(String(warn.data!.value_warning), /nutrition label/);
    const rm = await call(F.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: warn.data!.item_id, idempotency_key: key() });
    assert.equal(rm.isError, false, rm.raw.slice(0, 200));
  });
});

describe('log_saved_meal', () => {
  it('a meal preset adds its items with fresh ids and the preset id; replay adds nothing', async () => {
    const k1 = key();
    const r = await call(F.token, 'log_saved_meal', { saved_meal_id: 'p-shake', meal_slot_id: 'slot-b', idempotency_key: k1 });
    assert.equal(r.isError, false, r.raw.slice(0, 300));
    assert.equal(r.data!.added.length, 3);
    const again = await call(F.token, 'log_saved_meal', { saved_meal_id: 'p-shake', meal_slot_id: 'slot-b', idempotency_key: k1 });
    assert.equal(again.data!.replayed, true);
    const t = (await store.getSingleTraineeFromServer(traineeId))!;
    const today = Object.keys(t.logs).sort().pop()!;
    const items = t.logs[today].meals['slot-b'].items;
    assert.equal(items.length, 3);
    assert.ok(items.every((i: any) => i.sourcePresetId === 'p-shake' && !['a', 'b', 'c'].includes(i.id)));
    assert.ok((t.savedMeals || []).find((p) => p.id === 'p-shake')!.lastUsedAt, 'lastUsedAt stamped like the app');
    assert.match(t.logs[today].meals['slot-b'].history![0].summary || '', /ארוחה שמורה/);
  });

  it('a dish preset becomes ONE composite item, servings scale it', async () => {
    const r = await call(F.token, 'log_saved_meal', { saved_meal_id: 'p-rice', meal_slot_id: 'slot-b', servings: 0.5, idempotency_key: key() });
    assert.equal(r.isError, false, r.raw.slice(0, 300));
    assert.equal(r.data!.added.length, 1);
    const kcal = r.data!.added[0].macros?.calories ?? r.data!.added[0].calories;
    assert.ok(Math.abs(kcal - 250) <= 2, `half of 500 kcal, got ${kcal}`);
  });

  it('unknown preset and bad servings are refused', async () => {
    assert.equal((await call(F.token, 'log_saved_meal', { saved_meal_id: 'nope', meal_slot_id: 'slot-b', idempotency_key: key() })).isError, true);
    const bad = await call(F.token, 'log_saved_meal', { saved_meal_id: 'p-rice', meal_slot_id: 'slot-b', servings: 50, idempotency_key: key() });
    assert.ok(bad.isError || bad.error);
  });
});
