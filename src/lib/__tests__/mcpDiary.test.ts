/**
 * MCP stage 2 (trainee): diary read/write tools on /api/mcp, in-process against the local store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { resolveMealPhotos } from '../mealHistory';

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
    assert.deepEqual(await toolNames(r.token), ['export_meals', 'get_body_overview', 'get_day', 'get_meal_history', 'get_range_summary', 'get_steps', 'list_logged_foods', 'search_food']);
    assert.deepEqual(await toolNames(f.token), ['add_cardio_session', 'add_food_item', 'copy_food_items', 'delete_saved_meal', 'export_meals', 'get_body_overview', 'get_day', 'get_meal_history', 'get_range_summary', 'get_steps', 'group_food_items', 'list_logged_foods', 'log_body', 'log_metrics', 'log_saved_meal', 'log_water', 'move_food_items', 'remove_cardio_session', 'remove_food_item', 'restore_meal_history', 'restore_removed_item', 'search_food', 'set_day_type', 'set_meal_time', 'ungroup_food_item', 'update_food_item', 'upsert_saved_meal']);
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
    for (const bad of ['photo', 'history', 'chat', 'coachFeedback', 'password', 'agentTokens', 'email', 'phone_number']) {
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

  it('search_food lists foods from the diary (logged_foods), with the last portion and per-100g values', async () => {
    // seeded through the store, not add_food_item: the shared write token has a per-minute call budget in these tests
    const date = '2026-02-03';
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      logs: {
        ...t.logs,
        [date]: { ...(t.logs[date] || { date, dayType: 'rest', waterCups: 0, waterGoal: 8 }), meals: { 'slot-l': { items: [{ id: 'lf1', name: 'פשטידת זוקיני של אמא', grams: 230, unitLabel: '230 גרם', quantity: 1, per100g: { calories: 140, protein: 7, carbs: 9, fat: 8 }, macros: { calories: 322, protein: 16.1, carbs: 20.7, fat: 18.4 }, source: 'ai-photo' }] } } },
      } as unknown as typeof t.logs,
    }));
    const res = await call(R.token, 'search_food', { query: 'פשטידת זוקיני' });
    assert.equal(res.isError, false, res.raw);
    const hit = (res.data!.logged_foods || []).find((x: any) => x.name === 'פשטידת זוקיני של אמא');
    assert.ok(hit, res.raw);
    assert.equal(hit.last_grams, 230);
    assert.deepEqual(hit.per_100g, { calories: 140, protein: 7, carbs: 9, fat: 8 });
    assert.ok(hit.times_logged >= 1 && /^\d{4}-\d{2}-\d{2}$/.test(hit.last_date));
    const none = await call(R.token, 'search_food', { query: 'ממש לא קיים בכלל' });
    assert.equal(none.data!.logged_foods, undefined);
    assert.match(String(none.data!.logged_foods_note), /list_logged_foods/);
    // by meaning: the agent reads the names and picks the one it means
    const list = await call(R.token, 'list_logged_foods', {});
    assert.equal(list.isError, false, list.raw);
    assert.ok(list.data!.total >= 1);
    assert.deepEqual(list.data!.columns, ['name', 'times_logged', 'last_date', 'part_of']);
    const entry = list.data!.foods.find((x: any) => x[0] === 'פשטידת זוקיני של אמא');
    assert.ok(entry && entry.length === 4 && entry[1] >= 1 && /^\d{4}-\d{2}-\d{2}$/.test(entry[2]), list.raw);
    assert.ok(!/per_100g|calories|grams/.test(list.raw), 'names, counts and dates only');
    const page = await call(R.token, 'list_logged_foods', { limit: 1, sort: 'recent' });
    assert.equal(page.data!.foods.length, 1);
    if (page.data!.total > 1) assert.equal(page.data!.next_offset, 1);
    else assert.equal(page.data!.next_offset, undefined);
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      delete logs[date];
      return { ...t, logs };
    });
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

  it('log_metrics only accepts workout types the trainee has (coach list, or the app default)', async () => {
    const f = F;
    const setTypes = (workoutTypes: string[]) =>
      store.updateTraineeAtomic(traineeId, (t) => ({
        ...t,
        activityTargets: { ...(t.activityTargets || ({} as never)), workoutTypes } as never,
      }));
    const today = new Date().toISOString().slice(0, 10);
    const logToday = (workout: Record<string, unknown>) => call(f.token, 'log_metrics', { idempotency_key: key(), date: today, workout });

    await setTypes(['אימון פונקציונלי']);
    const bad = await logToday({ completed: true, type: 'אימון כוח' });
    assert.equal(bad.isError, true, bad.raw);
    assert.match(bad.text, /INVALID_INPUT/);
    assert.match(bad.text, /אימון פונקציונלי/, 'the error lists the allowed types');
    const good = await logToday({ completed: true, type: '  אימון פונקציונלי ' });
    assert.equal(good.isError, false, good.raw);
    assert.equal(good.data!.workout.type, 'אימון פונקציונלי');
    // logging only weight leaves the stored workout (and its type) untouched
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: key(), date: today, weight_kg: 70 })).data!.workout.type, 'אימון פונקציונלי');
    // omitting the type is always allowed
    assert.equal((await logToday({ completed: true })).isError, false);
    // empty coach list = app default
    await setTypes([]);
    assert.equal((await logToday({ completed: true, type: 'full body' })).data!.workout.type, 'Full Body');
    assert.equal((await logToday({ completed: true, type: 'Yoga' })).isError, true);
    const overview = await call(f.token, 'get_body_overview', {});
    assert.equal(overview.isError, false, overview.raw);
    const ids = overview.data!.activity_targets.workout_type_ids as { id: string; label: string }[];
    assert.deepEqual(ids.map((e) => e.label), overview.data!.activity_targets.workout_types, 'ids are listed in the same order as the labels');
    assert.deepEqual(ids.map((e) => e.id), ['strength_a', 'strength_b', 'full_body']);
    // the server stamps the stable id next to the label (default type -> fixed id)
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[today].workoutLog!.workoutTypeId, 'full_body');
  });

  it('reads reach any past date, but one answer covers at most 14 days', async () => {
    const r = await newToken('diary_read');
    const today = water.israelDateKey();
    const back = (n: number) => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - n);
      return d.toISOString().slice(0, 10);
    };
    const old = await call(r.token, 'get_day', { date: back(40) });
    assert.equal(old.isError, false, old.raw);
    for (const tool of ['get_range_summary', 'export_meals', 'get_steps']) {
      const ok = await call(r.token, tool, { from: back(60), to: back(47) });
      assert.equal(ok.isError, false, `${tool} 14 days long ago: ${ok.raw.slice(0, 200)}`);
      const tooLong = await call(r.token, tool, { from: back(60), to: back(46) });
      assert.equal(tooLong.isError, true, `${tool} 15 days`);
      assert.match(tooLong.text, /14 days per call/);
    }
  });

  it('writes follow the coach window (activeDateRange, observation lock) and the weigh-in schedule', async () => {
    // own token: the shared one may be at its per-minute call limit by now
    const f = await newToken('food_diary');
    const today = water.israelDateKey();
    const back = (n: number) => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - n);
      return d.toISOString().slice(0, 10);
    };
    const reset = () =>
      store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: undefined, observationDates: [], restrictToObservationDaysWhenTodayIsObservation: false, metricsSchedule: undefined }));
    const sleepOn = (date: string) => call(f.token, 'log_metrics', { idempotency_key: key(), date, sleep_hours: 7 });
    await reset();

    // no coach limit: every past day is open (agents still have their own outer bound)
    assert.equal((await sleepOn(back(3))).isError, false);
    // a coach limit: today and yesterday only
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: { limitPast: true, pastDays: 1, futureDays: 0 } }));
    assert.equal((await sleepOn(back(1))).isError, false);
    const tooOld = await sleepOn(back(3));
    assert.equal(tooOld.isError, true);
    assert.match(tooOld.text, /DATE_NOT_ACTIVE/);
    // the coach widens the window
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: { limitPast: true, pastDays: 7, futureDays: 0 } }));
    assert.equal((await sleepOn(back(3))).isError, false);
    assert.match((await sleepOn(back(9))).text, /DATE_NOT_ACTIVE/);
    // a day that already has meals stays editable even outside the window (same as the app's day picker)
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      activeDateRange: { limitPast: true, pastDays: 1, futureDays: 0 },
      logs: { ...t.logs, [back(5)]: { date: back(5), dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { 'slot-b': { mealSlotId: 'slot-b', items: [{ id: 'x1', name: 'x', grams: 10, macros: { calories: 10, protein: 1, carbs: 1, fat: 1 } }], updatedAt: '' } } } as never },
    }));
    assert.equal((await sleepOn(back(5))).isError, false);

    // observation lock: today is an observation day and the coach restricts the trainee to observation days
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: undefined, observationDates: [today], restrictToObservationDaysWhenTodayIsObservation: true }));
    const locked = await sleepOn(back(1));
    assert.equal(locked.isError, true);
    assert.match(locked.text, /DATE_NOT_ACTIVE/);
    assert.equal((await sleepOn(today)).isError, false);
    await reset();

    // weigh-ins the coach hid: log_metrics refuses weight (like log_body) but still takes sleep
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: { weight: { mode: 'hidden' } } as never }));
    const w = await call(f.token, 'log_metrics', { idempotency_key: key(), weight_kg: 70 });
    assert.equal(w.isError, true);
    assert.match(w.text, /NOT_OPEN/);
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: key(), sleep_hours: 6 })).isError, false);
    await reset();
    assert.equal((await call(f.token, 'log_metrics', { idempotency_key: key(), weight_kg: 70 })).isError, false);
    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke', id: f.id })); // keep the per-trainee token cap free
  });

  it('writes more than 14 days back need a per-date confirmation token; the coach rules still win', async () => {
    const f = await newToken('food_diary');
    const today = water.israelDateKey();
    const back = (n: number) => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - n);
      return d.toISOString().slice(0, 10);
    };
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: undefined, observationDates: [], restrictToObservationDaysWhenTodayIsObservation: false, metricsSchedule: undefined }));
    const sleepOn = (token: string, date: string, extra: Record<string, unknown> = {}) =>
      call(token, 'log_metrics', { idempotency_key: key(), date, sleep_hours: 6.5, ...extra });
    const tokenOf = (text: string) => /old_date_confirm_token="([^"]+)"/.exec(text)?.[1] ?? '';
    const sleepStored = async (date: string) => (await store.getSingleTraineeFromServer(traineeId))?.logs?.[date]?.sleepHours;

    // 14 days back: no question asked
    assert.equal((await sleepOn(f.token, back(14))).isError, false);

    // 20 days back: refused, nothing saved, and the error explains what to ask
    const first = await sleepOn(f.token, back(20));
    assert.equal(first.isError, true);
    assert.match(first.text, /OLD_DATE_CONFIRM/);
    assert.match(first.text, /20 days ago/);
    assert.equal(await sleepStored(back(20)), undefined);
    const tok = tokenOf(first.text);
    assert.ok(tok.length > 20, first.text.slice(0, 300));

    // a forged or foreign token does not pass
    assert.match((await sleepOn(f.token, back(20), { old_date_confirm_token: `${tok}x` })).text, /OLD_DATE_CONFIRM/);
    assert.match((await sleepOn(F.token, back(20), { old_date_confirm_token: tok })).text, /OLD_DATE_CONFIRM/);
    // nor on another date
    assert.match((await sleepOn(f.token, back(21), { old_date_confirm_token: tok })).text, /OLD_DATE_CONFIRM/);

    // confirmed: saved, and the same token serves further writes on that date (water too)
    const ok = await sleepOn(f.token, back(20), { old_date_confirm_token: tok });
    assert.equal(ok.isError, false, ok.raw.slice(0, 300));
    assert.equal(await sleepStored(back(20)), 6.5);
    const waterNo = await call(f.token, 'log_water', { idempotency_key: key(), amount_ml: 250, date: back(20) });
    assert.equal(waterNo.isError, true);
    assert.match(waterNo.text, /OLD_DATE_CONFIRM/);
    const waterOk = await call(f.token, 'log_water', { idempotency_key: key(), amount_ml: 250, date: back(20), old_date_confirm_token: tok });
    assert.equal(waterOk.isError, false, waterOk.raw.slice(0, 300));

    // the coach limits the past: the coach's answer comes first, no confirmation is offered
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: { limitPast: true, pastDays: 7, futureDays: 0 } }));
    const limited = await sleepOn(f.token, back(25), { old_date_confirm_token: tok });
    assert.match(limited.text, /DATE_NOT_ACTIVE/);
    assert.doesNotMatch(limited.text, /old_date_confirm_token=/);
    // a coach-locked old date
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, activeDateRange: undefined, blockedDates: [back(30)] }));
    assert.match((await sleepOn(f.token, back(30))).text, /DATE_BLOCKED/);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, blockedDates: [] }));

    // future dates stay refused outright
    const tomorrow = (() => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
    assert.match((await sleepOn(f.token, tomorrow)).text, /Future dates/);

    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke', id: f.id }));
  });

  it('changes to items the coach edited are held back as a dilemma until the user decides', async () => {
    const f = await newToken('food_diary');
    const today0 = water.israelDateKey();
    const savedMeal = (await store.getSingleTraineeFromServer(traineeId))!.logs?.[today0]?.meals?.['slot-b'];
    try {
      const today = today0;
      const mkItem = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `food ${id}`, grams: 100, macros: { calories: 200, protein: 10, carbs: 20, fat: 5 }, ...extra });
      const seed = (items: unknown[], extra: Record<string, unknown> = {}) =>
        store.updateTraineeAtomic(traineeId, (t) => {
          const day = t.logs?.[today] ?? { date: today, dayType: 'workout' as const, waterCups: 0, waterGoal: 12, meals: {} };
          return { ...t, logs: { ...t.logs, [today]: { ...day, meals: { ...day.meals, 'slot-b': { mealSlotId: 'slot-b', items, updatedAt: '', ...extra } } } as never } };
        });
      const badge = { coachBadge: 'edited', coachPrevSummary: 'was 80 g', coachEditedAt: '2026-12-08T08:00:00.000Z', coachEditedBy: 'Dan' };
      await seed([mkItem('c1', badge), mkItem('p1')]);
      const upd = (extra: Record<string, unknown>) => call(f.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: 'c1', grams: 150, idempotency_key: key(), ...extra });

      // 1. held back, with the dilemma and a token
      const held = await upd({});
      assert.equal(held.isError, true);
      assert.match(held.text, /COACH_EDIT_UNSEEN/);
      assert.match(held.text, /was 80 g/);
      assert.equal(held.data!.options.length, 4);
      const token = held.data!.coach_edit_decision_token as string;
      assert.ok(token.length > 20);
      assert.equal((await water.israelDateKey(), (await call(f.token, 'get_day', {})).data!.slots.find((x: any) => x.slot_id === 'slot-b').items?.find?.((i: any) => i.id === 'c1')?.grams ?? 100), 100, 'nothing changed');

      // 2. an item the coach did not touch is not held back
      assert.equal((await call(f.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: 'p1', grams: 120, idempotency_key: key() })).isError, false);
      // adding is never held back
      assert.equal((await call(f.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 50, catalog_id: catalogId, idempotency_key: key() })).isError, false);

      // 3. a made-up token does nothing; the real one applies the change AND marks the coach edits as seen
      assert.match((await upd({ coach_edit_decision_token: 'x'.repeat(40) })).text, /COACH_EDIT_UNSEEN/);
      const applied = await upd({ coach_edit_decision_token: token });
      assert.equal(applied.isError, false, applied.raw);
      const after = await store.getSingleTraineeFromServer(traineeId);
      const items = after!.logs[today].meals['slot-b'].items;
      assert.equal(items.find((i) => i.id === 'c1')!.grams, 150);
      assert.equal(items.find((i) => i.id === 'c1')!.coachBadge, undefined, 'the user saw it, so the badge is cleared');
      // and the next change on that item is no longer held back
      assert.equal((await upd({ grams: 160 })).isError, false);

      // 4. a token is tied to the coach's version: a newer coach edit makes it invalid
      await seed([mkItem('c2', badge)]);
      const d2 = await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: 'c2', idempotency_key: key() });
      assert.match(d2.text, /COACH_EDIT_UNSEEN/);
      await seed([mkItem('c2', { ...badge, coachEditedAt: '2026-12-08T09:30:00.000Z', grams: 100 })]);
      assert.match((await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: 'c2', idempotency_key: key(), coach_edit_decision_token: d2.data!.coach_edit_decision_token })).text, /COACH_EDIT_UNSEEN/);

      // 5. removal after a fresh decision works; restoring a whole meal with coach edits is held back too
      const d3 = await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: 'c2', idempotency_key: key() });
      assert.equal((await call(f.token, 'remove_food_item', { meal_slot_id: 'slot-b', item_id: 'c2', idempotency_key: key(), coach_edit_decision_token: d3.data!.coach_edit_decision_token })).isError, false);
      await seed([mkItem('c3', badge)], { history: [{ id: 'h1', timestamp: '2026-12-08T07:00:00.000Z', kind: 'manual_add', actorId: 'x', actorName: 'x', actorRole: 'trainee', itemsSnapshot: [mkItem('old')] }] });
      assert.match((await call(f.token, 'restore_meal_history', { meal_slot_id: 'slot-b', history_entry_id: 'h1', idempotency_key: key() })).text, /COACH_EDIT_UNSEEN/);
    } finally {
      // leave the shared trainee exactly as this test found it
      await store.updateTraineeAtomic(traineeId, (t) => {
        const day = t.logs?.[today0];
        if (!day) return t;
        const meals = { ...day.meals };
        if (savedMeal) meals['slot-b'] = savedMeal;
        else delete meals['slot-b'];
        return { ...t, logs: { ...t.logs, [today0]: { ...day, meals } } };
      });
      await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke', id: f.id }));
    }
  });

  it('agent writes alert subscribed coaches like the app does (and a replay does not)', async () => {
    // own token: the shared one may be at its per-minute call limit by now
    const f = await newToken('food_diary');
    const notify = await import('../mcpCoachNotify');
    const seen: string[][] = [];
    notify.setCoachNotifierForTests(async ({ events }) => { seen.push(events.map((e) => e.type)); });
    try {
      const idem = key();
      const add = await call(f.token, 'add_food_item', { meal_slot_id: 'slot-l', grams: 120, catalog_id: catalogId, idempotency_key: idem });
      assert.equal(add.isError, false, add.raw);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(seen.some((e) => e.includes('meals' as never) || e.length > 0), JSON.stringify(seen));
      const before = seen.length;
      await call(f.token, 'add_food_item', { meal_slot_id: 'slot-l', grams: 120, catalog_id: catalogId, idempotency_key: idem });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(seen.length, before, 'a replay changes nothing, so no alert');
      const wk = await call(f.token, 'log_metrics', { idempotency_key: key(), workout: { completed: true } });
      assert.equal(wk.isError, false, wk.raw);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(seen.slice(before).some((e) => e.includes('workouts')), JSON.stringify(seen));
    } finally {
      notify.setCoachNotifierForTests(null);
      await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke', id: f.id }));
    }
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

describe('editing, history, cardio, steps, body, export', () => {
  before(async () => {
    // the previous suite revoked every token
    F = await newToken('food_diary');
    R = await newToken('diary_read');
  });
  const today = () => water.israelDateKey();
  const seedGroup = async () => {
    const date = today();
    await store.updateTraineeAtomic(traineeId, (t) => {
      const day = t.logs?.[date] ?? { date, dayType: 'workout' as const, waterCups: 0, waterGoal: 12, meals: {} };
      const mk = (id: string, name: string, grams: number, c: number, p: number, cb: number, f: number) => ({ id, name, unitLabel: 'גרם', quantity: grams, grams, macros: { calories: c, protein: p, carbs: cb, fat: f }, source: 'manual' as const });
      const rice = mk('c-rice', 'אורז', 200, 260, 5, 56, 1);
      const chick = mk('c-chick', 'עוף', 100, 165, 31, 0, 4);
      const group = { ...mk('g-bowl', 'קערה', 300, 425, 36, 56, 5), components: [rice, chick] };
      return { ...t, logs: { ...(t.logs || {}), [date]: { ...day, meals: { ...(day.meals || {}), 'slot-l': { mealSlotId: 'slot-l', items: [group], updatedAt: '' } } } } };
    });
  };

  it('update_food_item scales a group by grams, edits one component and re-sums the parent', async () => {
    await seedGroup();
    const scaled = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-l', item_id: 'g-bowl', grams: 600, idempotency_key: key() });
    assert.equal(scaled.isError, false, scaled.raw);
    assert.equal(scaled.data!.item.grams, 600);
    assert.equal(scaled.data!.item.calories, 850);
    const comp = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-l', item_id: 'g-bowl', component_path: ['c-chick'], grams: 100, calories: 300, idempotency_key: key() });
    assert.equal(comp.isError, false, comp.raw);
    const t = await store.getSingleTraineeFromServer(traineeId);
    const g = t!.logs[today()].meals['slot-l'].items[0];
    const chick = g.components!.find((c) => c.id === 'c-chick')!;
    assert.equal(chick.macros.calories, 300);
    assert.equal(g.macros.calories, g.components!.reduce((a, c) => a + c.macros.calories, 0));
    assert.equal(t!.logs[today()].meals['slot-l'].history![0].kind, 'manual_edit');
  });

  it('update_food_item keeps the stored amount label in step with the grams (the diary row prints it)', async () => {
    const date = today();
    const mk = (id: string, name: string, unitLabel: string, grams: number, c: number, p: number, cb: number, f: number) => ({ id, name, unitLabel, quantity: 1, grams, macros: { calories: c, protein: p, carbs: cb, fat: f }, source: 'manual' as const });
    const toast = {
      ...mk('g-toast', 'טוסט חלה', 'מנה (305 גרם · 3 מרכיבים)', 305, 814, 35.4, 114.9, 23.5),
      components: [
        mk('t-bread', 'חלה', '200 גרם', 200, 560, 18, 104, 8),
        mk('t-cheese', 'גבינה צהובה', '2 פרוסות (60 גרם)', 60, 210, 17, 1, 15.5),
        mk('t-ketchup', 'קטשופ', 'גרם', 45, 44, 0.4, 9.9, 0),
      ],
    };
    // A plate from a home pot: the plate weighs 200 g cooked, its pot ingredients are raw-relative (x2).
    const pot = {
      ...mk('g-pot', 'תבשיל', 'מנה מהסיר (200 גרם · מתוך 2000g)', 200, 300, 20, 20, 10),
      recipeYieldGrams: 2000,
      potCookedPerRawGram: 2,
      components: [{ ...mk('p-raw', 'עדשים', '100 גרם (גלם יחסי)', 100, 300, 20, 20, 10), potIngredient: true }],
    };
    await store.updateTraineeAtomic(traineeId, (t) => {
      const day = t.logs[date];
      return { ...t, logs: { ...t.logs, [date]: { ...day, meals: { ...day.meals, 'slot-l': { mealSlotId: 'slot-l', items: [toast, pot], updatedAt: '' } } } } };
    });
    const items = async () => (await store.getSingleTraineeFromServer(traineeId))!.logs[date].meals['slot-l'].items;

    const scaled = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-l', item_id: 'g-toast', grams: 274, idempotency_key: key() });
    assert.equal(scaled.isError, false, scaled.raw);
    let g = (await items())[0];
    assert.equal(g.macros.calories, 731);
    assert.equal(g.unitLabel, 'מנה (274 גרם · 3 מרכיבים)');
    assert.deepEqual(g.components!.map((c) => [c.grams, c.unitLabel]), [[179.7, '179.7 גרם'], [53.9, '53.9 גרם'], [40.4, 'גרם']]);

    const comp = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-l', item_id: 'g-toast', component_path: ['t-bread'], grams: 100, idempotency_key: key() });
    assert.equal(comp.isError, false, comp.raw);
    g = (await items())[0];
    assert.equal(g.grams, 194.3);
    assert.equal(g.unitLabel, 'מנה (194 גרם · 3 מרכיבים)');

    const potEdit = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-l', item_id: 'g-pot', component_path: ['p-raw'], grams: 150, idempotency_key: key() });
    assert.equal(potEdit.isError, false, potEdit.raw);
    const plate = (await items())[1];
    assert.equal(plate.grams, 300, 'the plate keeps its cooked weight, not the raw sum');
    assert.equal(plate.unitLabel, 'מנה מהסיר (300 גרם · מתוך 2000g)');
    assert.equal(plate.components![0].unitLabel, '150 גרם (גלם יחסי)');
    await seedGroup(); // the export test below reads this meal
  });

  it('update_food_item edits calories/macros of a leaf, rejects impossible values and unknown ids', async () => {
    const add = await call(F.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 100, name: 'Edit me', per_100g: { calories: 100, protein: 10, carbs: 10, fat: 2 }, idempotency_key: key() });
    const id = add.data!.item_id as string;
    const ok = await call(F.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: id, calories: 150, protein: 12, name: 'Edited', idempotency_key: key() });
    assert.equal(ok.isError, false, ok.raw);
    assert.equal(ok.data!.item.calories, 150);
    assert.equal(ok.data!.item.name, 'Edited');
    assert.equal((await call(F.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: id, protein: 400, idempotency_key: key() })).isError, true, 'macros cannot outweigh the item');
    assert.match((await call(F.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: 'nope', grams: 5, idempotency_key: key() })).text, /NOT_FOUND/);
    assert.equal((await call(F.token, 'update_food_item', { meal_slot_id: 'slot-b', item_id: id, idempotency_key: key() })).isError, true, 'empty patch');
  });

  it('set_meal_time sets and clears; history lists events and restore brings an old version back', async () => {
    const set = await call(F.token, 'set_meal_time', { meal_slot_id: 'slot-b', meal_time: '09:15', idempotency_key: key() });
    assert.equal(set.isError, false, set.raw);
    assert.equal((await call(F.token, 'get_day', {})).data!.slots[0].meal_time, '09:15');
    assert.equal((await call(F.token, 'set_meal_time', { meal_slot_id: 'slot-b', meal_time: '25:00', idempotency_key: key() })).isError, true);
    assert.equal((await call(F.token, 'set_meal_time', { meal_slot_id: 'slot-b', meal_time: null, idempotency_key: key() })).isError, false);
    const hist = await call(F.token, 'get_meal_history', { meal_slot_id: 'slot-b' });
    assert.equal(hist.isError, false, hist.raw);
    const events = hist.data!.events as any[];
    assert.ok(events.length >= 3);
    const before = (await call(F.token, 'get_day', {})).data!.slots[0].items.length;
    const addEv = events.find((e) => e.kind === 'manual_add' && e.restorable)!;
    // restoring the very first add event brings back that snapshot (and records a rollback event)
    const res = await call(F.token, 'restore_meal_history', { meal_slot_id: 'slot-b', history_entry_id: addEv.id, idempotency_key: key() });
    assert.equal(res.isError, false, res.raw);
    const after = (await call(F.token, 'get_meal_history', { meal_slot_id: 'slot-b' })).data!.events as any[];
    assert.equal(after[0].kind, 'rollback_snapshot');
    assert.ok(before >= 1);
    assert.match((await call(F.token, 'restore_meal_history', { meal_slot_id: 'slot-b', history_entry_id: 'nope', idempotency_key: key() })).text, /NOT_FOUND/);
  });

  it('cardio sessions are added, validated, listed in get_day and removed', async () => {
    const a = await call(F.token, 'add_cardio_session', { intensity: 'fast-walk', duration_minutes: 30, distance_km: 3, idempotency_key: key() });
    assert.equal(a.isError, false, a.raw);
    assert.equal(a.data!.total_minutes, 30);
    const day = await call(F.token, 'get_day', {});
    assert.equal(day.data!.cardio.sessions.length, 1);
    assert.equal((await call(F.token, 'add_cardio_session', { intensity: 'jog', duration_minutes: 30, idempotency_key: key() })).isError, true);
    const rm = await call(F.token, 'remove_cardio_session', { session_id: a.data!.session_id, idempotency_key: key() });
    assert.equal(rm.isError, false, rm.raw);
    assert.equal(rm.data!.total_minutes, 0);
    assert.match((await call(F.token, 'remove_cardio_session', { session_id: 'zzz', idempotency_key: key() })).text, /NOT_FOUND/);
  });

  it('get_steps is read-only, carries the "only when the app is opened" note and caps the range', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => {
      const date = today();
      const day = t.logs?.[date] ?? { date, dayType: 'workout' as const, waterCups: 0, waterGoal: 12, meals: {} };
      return { ...t, logs: { ...(t.logs || {}), [date]: { ...day, steps: 4321, stepsSource: 'health-connect' as const, stepsSyncedAt: new Date().toISOString() } } };
    });
    const s = await call(F.token, 'get_steps', {});
    assert.equal(s.isError, false, s.raw);
    assert.match(s.data!.note, /opens the SPOT app/);
    assert.equal(s.data!.days.at(-1).steps, 4321);
    assert.equal((await call(F.token, 'get_steps', { from: '2026-01-01', to: '2026-03-01' })).isError, true);
    assert.ok(!(await toolNames(F.token)).some((n) => /set_steps|log_steps/.test(n)));
  });

  it('get_steps / get_day / get_range_summary show the coach steps adjustment and the raw device count', async () => {
    const d = today();
    await store.updateTraineeAtomic(traineeId, (t) => {
      const day = t.logs?.[d] ?? { date: d, dayType: 'workout' as const, waterCups: 0, waterGoal: 12, meals: {} };
      return {
        ...t,
        logs: {
          ...(t.logs || {}),
          [d]: {
            ...day,
            deviceSteps: 4000,
            deviceStepsSource: 'health-connect' as const,
            deviceStepsSyncedAt: new Date().toISOString(),
            stepsOverride: { mode: 'add' as const, value: 3000, setAt: '2026-12-01T10:00:00.000Z', setBy: 'coach-x' },
            steps: 7000,
            stepsSource: 'manual' as const,
            stepsSyncedAt: new Date().toISOString(),
          },
        },
      };
    });
    const FS = await newToken('food_diary'); // per-token rate limit: use a fresh token
    const s = await call(FS.token, 'get_steps', {});
    assert.equal(s.isError, false, s.raw);
    const last = s.data!.days.at(-1);
    assert.equal(last.steps, 7000);
    assert.equal(last.device_steps, 4000);
    assert.equal(last.device_source, 'health-connect');
    assert.deepEqual(last.coach_adjustment, { mode: 'add', value: 3000, set_at: '2026-12-01T10:00:00.000Z' });
    assert.ok(!JSON.stringify(last).includes('coach-x'), 'the coach id is not sent to the agent');
    assert.match(s.data!.adjustment_note, /at_least/);
    const plainDay = s.data!.days.find((x: any) => x.date !== d);
    assert.equal(plainDay.coach_adjustment, null);

    const day = await call(FS.token, 'get_day', {});
    assert.equal(day.isError, false, day.raw);
    assert.equal(day.data!.steps, 7000);
    assert.equal(day.data!.steps_device, 4000);
    assert.equal(day.data!.steps_coach_adjustment.mode, 'add');

    const range = await call(FS.token, 'get_range_summary', { from: diary.addDays(d, -1), to: d });
    assert.equal(range.isError, false, range.raw);
    assert.equal(range.data!.days.at(-1).steps_coach_adjusted, true);
    assert.equal(range.data!.days[0].steps_coach_adjusted, undefined);
  });

  it('log_body honours the coach schedule, replaces a date, and updates weight history', async () => {
    const d = today();
    const FB = await newToken('food_diary'); // per-token rate limit: use a fresh token
    const ok = await call(FB.token, 'log_body', { idempotency_key: key(), weight_kg: 70.4, measurements: { waist_navel_cm: 82, chest_cm: 100 } });
    assert.equal(ok.isError, false, ok.raw);
    const ov = await call(FB.token, 'get_body_overview', {});
    assert.equal(ov.data!.weight_history.at(-1).weight_kg, 70.4);
    assert.equal(ov.data!.measurements.at(-1).waist_navel_cm, 82);
    assert.equal(ov.data!.open_for_date.weekly_check_in, false, 'check-in is hidden by default');
    const closed = await call(FB.token, 'log_body', { idempotency_key: key(), check_in: { energy: 3, hunger: 2, sleep_quality: 4 } });
    assert.match(closed.text, /NOT_OPEN/, closed.raw);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: { ...(t.metricsSchedule || {}), weeklyCheckIn: { mode: 'interval', everyDays: 1 } } }));
    const ci = await call(FB.token, 'log_body', { idempotency_key: key(), check_in: { energy: 3, hunger: 2, sleep_quality: 4, note: 'ok' } });
    assert.equal(ci.isError, false, ci.raw);
    assert.equal((await call(FB.token, 'get_body_overview', {})).data!.weekly_check_ins.at(-1).energy, 3);
    assert.equal((await call(FB.token, 'log_body', { idempotency_key: key(), check_in: { energy: 9, hunger: 2, sleep_quality: 4 } })).isError, true);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: { ...(t.metricsSchedule || {}), weight: { mode: 'hidden' } } }));
    { const r2 = await call(FB.token, 'log_body', { idempotency_key: key(), weight_kg: 71 }); assert.match(r2.text, /NOT_OPEN/, r2.raw); }
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: { ...(t.metricsSchedule || {}), weight: { mode: 'interval', everyDays: 1 } } }));
    assert.ok(d);
  });

  it('get_body_overview returns goals; export_meals returns items with components', async () => {
    const ov = await call(R.token, 'get_body_overview', {});
    assert.equal(ov.isError, false, ov.raw);
    assert.ok('target_weight_kg' in ov.data! && 'goal' in ov.data!);
    const ex = await call(R.token, 'export_meals', { from: today(), to: today() });
    assert.equal(ex.isError, false, ex.raw);
    const lunch = ex.data!.days[0].meals.find((m: any) => m.slot_id === 'slot-l');
    assert.ok(lunch.items[0].components.length === 2);
    assert.equal((await call(R.token, 'export_meals', { from: '2026-01-01', to: '2026-03-01' })).isError, true);
  });

  it('read-only tokens cannot use the new write tools', async () => {
    for (const [name, args] of [['update_food_item', { meal_slot_id: 'slot-b', item_id: 'x', grams: 5 }], ['set_meal_time', { meal_slot_id: 'slot-b', meal_time: '08:00' }], ['log_body', { weight_kg: 70 }], ['add_cardio_session', { intensity: 'slow-walk', duration_minutes: 20 }]] as const) {
      const res = await call(R.token, name, { ...args, idempotency_key: key() });
      assert.ok(res.isError || res.error, `${name}: ${res.raw}`);
    }
  });
});

describe('preferences, personal foods, barcode, push prefs (full access)', () => {
  let P: { token: string; id: string };
  before(async () => {
    await mgmt.POST(mk('/api/agent-tokens', 'POST', { cookie }, { action: 'revoke-all' }));
    P = await newToken('full_access');
  });

  it('full_access lists the preference tools; food_diary does not', async () => {
    const names = await toolNames(P.token);
    for (const n of ['get_preferences', 'set_favorite_food', 'upsert_serving_tool', 'delete_serving_tool', 'upsert_custom_unit', 'delete_custom_unit', 'upsert_custom_food', 'delete_custom_food', 'set_push_prefs', 'update_food_item', 'log_body']) {
      assert.ok(names.includes(n), n);
    }
    const f = await newToken('food_diary');
    assert.ok(!(await toolNames(f.token)).includes('get_preferences'));
    assert.ok(!(await toolNames(f.token)).includes('upsert_custom_food'));
  });

  it('personal foods: create, search by name and barcode, log, edit, delete (and clean the favorite)', async () => {
    const mkFood = await call(P.token, 'upsert_custom_food', { name: 'Protein bar test', calories: 200, protein: 20, carbs: 20, fat: 6, input_mode: 'serving', serving_label: 'bar', serving_grams: 50, barcode: '7290000000001', idempotency_key: key() });
    assert.equal(mkFood.isError, false, mkFood.raw);
    const id = mkFood.data!.food.id as string;
    assert.equal(mkFood.data!.food.per_100g.calories, 400, 'per-serving values are converted to per 100 g');
    const byName = await call(P.token, 'search_food', { query: 'Protein bar' });
    assert.equal(byName.data!.results[0].catalog_id, id);
    assert.equal(byName.data!.results[0].custom, true);
    const byCode = await call(P.token, 'search_food', { barcode: '7290000000001' });
    assert.equal(byCode.isError, false, byCode.raw);
    assert.equal(byCode.data!.results[0].catalog_id, id);
    assert.equal((await call(P.token, 'search_food', { barcode: 'abc' })).isError, true);
    assert.equal((await call(P.token, 'search_food', {})).isError, true);
    const add = await call(P.token, 'add_food_item', { meal_slot_id: 'slot-b', grams: 50, catalog_id: id, idempotency_key: key() });
    assert.equal(add.isError, false, add.raw);
    assert.equal(add.data!.added.calories, 200);
    assert.equal((await call(P.token, 'set_favorite_food', { food_id: id, favorite: true, idempotency_key: key() })).isError, false);
    const edit = await call(P.token, 'upsert_custom_food', { id, name: 'Protein bar test', calories: 220, protein: 20, carbs: 20, fat: 6, input_mode: 'serving', serving_label: 'bar', serving_grams: 50, idempotency_key: key() });
    assert.equal(edit.data!.food.per_100g.calories, 440);
    const prefs = await call(P.token, 'get_preferences', {});
    assert.equal(prefs.data!.favorites[0].name, 'Protein bar test');
    assert.equal((await call(P.token, 'delete_custom_food', { id, idempotency_key: key() })).isError, false);
    const after = await call(P.token, 'get_preferences', {});
    assert.equal(after.data!.custom_foods.length, 0);
    assert.equal(after.data!.favorites.length, 0, 'the favorite goes with the food');
    assert.match((await call(P.token, 'delete_custom_food', { id, idempotency_key: key() })).text, /NOT_FOUND/);
    assert.equal((await call(P.token, 'upsert_custom_food', { name: 'x', calories: 1, protein: 0, carbs: 0, fat: 0, idempotency_key: key() })).isError, true, 'too-short name');
  });

  it('favorites need a real food; serving tools and units can be created, edited and deleted', async () => {
    assert.equal((await call(P.token, 'set_favorite_food', { food_id: 'no-such-food-id', favorite: true, idempotency_key: key() })).isError, true);
    assert.equal((await call(P.token, 'set_favorite_food', { food_id: catalogId, favorite: true, idempotency_key: key() })).isError, false);
    const tool = await call(P.token, 'upsert_serving_tool', { name: 'Blue bowl', kind: 'bowl', volume_ml: 400, idempotency_key: key() });
    assert.equal(tool.isError, false, tool.raw);
    const toolId = tool.data!.tool.id as string;
    const renamed = await call(P.token, 'upsert_serving_tool', { id: toolId, name: 'Big blue bowl', kind: 'bowl', volume_ml: 500, idempotency_key: key() });
    assert.equal(renamed.data!.tool.volume_ml, 500);
    assert.match((await call(P.token, 'upsert_serving_tool', { id: 'nope', name: 'x', idempotency_key: key() })).text, /NOT_FOUND/);
    const unit = await call(P.token, 'upsert_custom_unit', { unit_name: 'big scoop', grams: 45, serving_tool_id: toolId, idempotency_key: key() });
    assert.equal(unit.isError, false, unit.raw);
    assert.equal((await call(P.token, 'upsert_custom_unit', { unit_name: 'bad', grams: 45, serving_tool_id: 'missing', idempotency_key: key() })).isError, true);
    assert.equal((await call(P.token, 'upsert_custom_unit', { unit_name: 'bad', grams: 99999, idempotency_key: key() })).isError, true);
    assert.equal((await call(P.token, 'delete_serving_tool', { id: toolId, idempotency_key: key() })).isError, false);
    const prefs = await call(P.token, 'get_preferences', {});
    assert.equal(prefs.data!.serving_tools.length, 0);
    assert.equal(prefs.data!.custom_units[0].serving_tool_id, null, 'the unit keeps its grams but loses the link');
    assert.equal((await call(P.token, 'delete_custom_unit', { id: unit.data!.unit.id, idempotency_key: key() })).isError, false);
    assert.equal((await call(P.token, 'get_preferences', {})).data!.custom_units.length, 0);
  });

  it('notifications: turning on is refused without an allowed device; turning off always works', async () => {
    const PN = await newToken('full_access'); // per-token rate limit: fresh token
    const on = await call(PN.token, 'set_push_prefs', { coach_messages: true, idempotency_key: key() });
    assert.match(on.text, /NOT_ENABLED_ON_DEVICE/);
    const off = await call(PN.token, 'set_push_prefs', { coach_messages: false, ai_meal_ready: false, idempotency_key: key() });
    assert.equal(off.isError, false, off.raw);
    assert.equal(off.data!.push.coach_messages, false);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, fcmTokens: [{ token: 'x'.repeat(30), createdAt: new Date().toISOString() } as never] }));
    const ok = await call(PN.token, 'set_push_prefs', { coach_messages: true, idempotency_key: key() });
    assert.equal(ok.isError, false, ok.raw);
    assert.equal(ok.data!.push.coach_messages, true);
    assert.equal((await call(PN.token, 'get_preferences', {})).data!.push.device_push_enabled, true);
    { const r3 = await call(PN.token, 'set_push_prefs', { idempotency_key: key() }); assert.equal(r3.isError, true, r3.raw); }
  });

  it('a food_diary token cannot touch preferences even by name', async () => {
    const f = await newToken('food_diary');
    for (const [name, args] of [['get_preferences', {}], ['set_favorite_food', { food_id: catalogId, favorite: true }], ['upsert_custom_food', { name: 'abc', calories: 1, protein: 0, carbs: 0, fat: 0 }], ['set_push_prefs', { coach_messages: false }]] as const) {
      const res = await call(f.token, name, { ...args, idempotency_key: key() });
      assert.ok(res.isError || res.error, `${name}: ${res.raw}`);
    }
  });
});

describe('tool routing: one weight, steering hints, size limits', () => {
  // Earlier suites revoke their tokens: this one uses its own.
  let T: { token: string; id: string };
  before(async () => {
    T = await newToken('full_access');
  });
  it('a weight logged in the app shows in get_day, and log_metrics weight reaches the app history', async () => {
    const today = water.israelDateKey(new Date());
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: undefined, blockedDates: [], weightHistory: [...(t.weightHistory || []).filter((w) => w.date !== today), { date: today, weight: 68.4 }] }));
    const day = await call(T.token, 'get_day', {});
    assert.equal(day.data!.weight_kg, 68.4, day.raw.slice(0, 300));
    const lm = await call(T.token, 'log_metrics', { idempotency_key: key(), weight_kg: 69.1 });
    assert.equal(lm.isError, false, lm.raw);
    const t = await store.getSingleTraineeFromServer(traineeId);
    assert.equal(t!.weightHistory.filter((w) => w.date === today).at(-1)!.weight, 69.1);
    assert.equal(t!.currentWeight, 69.1);
    assert.equal((await call(T.token, 'get_day', {})).data!.weight_kg, 69.1);
  });

  it('add_food_item named like a saved meal returns a routing_hint to log_saved_meal', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      savedMeals: [{ id: 'sm-kz', title: 'קציצות ברוטב עגבניות', items: [{ id: 'i1', name: 'קציצות', grams: 200, quantity: 200, unitLabel: 'גרם', macros: { calories: 400, protein: 30, carbs: 10, fat: 25 } }] }] as never,
    }));
    const r = await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-l', grams: 150, name: 'קציצות ברוטב', per_100g: { calories: 200, protein: 15, carbs: 5, fat: 13 } });
    assert.equal(r.isError, false, r.raw);
    assert.equal(r.data!.routing_hint.code, 'SAVED_MEAL_AVAILABLE');
    assert.equal(r.data!.routing_hint.saved_meal_id, 'sm-kz');
    const plain = await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-l', grams: 100, catalog_id: catalogId });
    assert.equal(plain.data!.routing_hint, undefined);
  });

  it('NOT_OPEN tells the agent what to do next instead of retrying', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: { weight: { mode: 'hidden' } } as never }));
    const r = await call(T.token, 'log_body', { idempotency_key: key(), weight_kg: 70 });
    assert.match(r.text, /NOT_OPEN/);
    assert.match(r.text, /do not retry/i);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: undefined }));
  });

  it('every tool description and the server instructions fit the 2 KB that Claude Code keeps', async () => {
    const j = await (await rpc('tools/list', {}, T.token)).json();
    for (const tool of j.result.tools as { name: string; description: string }[]) {
      assert.ok(tool.description.length <= 2000, `${tool.name}: ${tool.description.length} chars`);
    }
    const init = await (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, T.token)).json();
    const instructions = String(init.result.instructions || '');
    assert.ok(instructions.length > 200 && instructions.length <= 2000, `instructions ${instructions.length}`);
    assert.match(instructions, /Which tool/);
  });
});

describe('MCP / app parity round (docs/MCP_UI_PARITY_SPEC.md)', () => {
  let T: { token: string; id: string };
  const today = () => water.israelDateKey(new Date());
  const back = (n: number) => diary.addDays(today(), -n);
  const reset = (extra: Record<string, unknown> = {}) =>
    store.updateTraineeAtomic(traineeId, (t) => ({ ...t, metricsSchedule: undefined, blockedDates: [], enableWorkoutRestSplit: false, restrictToObservationDaysWhenTodayIsObservation: false, ...extra }) as never);
  before(async () => {
    // The trainee is at the active-token limit after earlier suites: start this suite with none.
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    T = await newToken('full_access');
  });

  it('1: a past weigh-in keeps the history in date order and does not replace the current weight', async () => {
    await reset({ weightHistory: [{ date: 'התחלה', weight: 80 }, { date: back(1), weight: 70 }], currentWeight: 70 });
    const r = await call(T.token, 'log_body', { idempotency_key: key(), date: back(5), weight_kg: 72 });
    assert.equal(r.isError, false, r.raw);
    const t = await store.getSingleTraineeFromServer(traineeId);
    assert.deepEqual(t!.weightHistory.map((w) => w.date), ['התחלה', back(5), back(1)]);
    assert.equal(t!.currentWeight, 70, 'the latest weigh-in stays the current weight');
  });

  it('1: the repair job sorts an out-of-order history and leaves an ordered one alone', async () => {
    const { repairWeighIns } = await import('../../workers/weightHistoryRepairEntry');
    const fixed = repairWeighIns([{ date: 'התחלה', weight: 80 }, { date: '2026-12-05', weight: 70 }, { date: '2026-12-01', weight: 72 }], 72);
    assert.deepEqual(fixed!.weightHistory.map((w) => w.date), ['התחלה', '2026-12-01', '2026-12-05']);
    assert.equal(fixed!.currentWeight, 70);
    assert.equal(repairWeighIns([{ date: '2026-12-01', weight: 72 }, { date: '2026-12-05', weight: 70 }], 70), null);
  });

  it('2: editing a custom food keeps the barcode, brand, category and extra units it did not send', async () => {
    const mkFood = await call(T.token, 'upsert_custom_food', { name: 'Parity bar', brand: 'BrandX', category: 'חטיפים', barcode: '7290000000099', calories: 400, protein: 20, carbs: 40, fat: 15, input_mode: 'per100g', idempotency_key: key() });
    assert.equal(mkFood.isError, false, mkFood.raw);
    const id = mkFood.data!.food.id as string;
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, customFoods: (t.customFoods || []).map((c) => (c.id === id ? { ...c, units: [{ label: 'חטיף', grams: 40 }] } : c)) }));
    const edit = await call(T.token, 'upsert_custom_food', { id, name: 'Parity bar', calories: 380, protein: 20, carbs: 40, fat: 15, input_mode: 'per100g', idempotency_key: key() });
    assert.equal(edit.isError, false, edit.raw);
    const food = (await store.getSingleTraineeFromServer(traineeId))!.customFoods!.find((c) => c.id === id)!;
    assert.equal(food.barcode, '7290000000099');
    assert.equal(food.brand, 'BrandX');
    assert.equal(food.category, 'חטיפים');
    assert.ok((food.units || []).some((u) => u.label === 'חטיף' && u.grams === 40), JSON.stringify(food.units));
    assert.equal(food.per100g.calories, 380);
  });

  it('3: mark_coach_edits_seen dismisses the coach alert, keeps the restore cards, and the gate stops blocking', async () => {
    await reset();
    const add = await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-b', grams: 100, catalog_id: catalogId });
    assert.equal(add.isError, false, add.raw);
    const itemId = add.data!.item_id as string;
    const removedAt = new Date(Date.now() - 60_000).toISOString();
    await store.updateTraineeAtomic(traineeId, (t) => {
      const day = t.logs[today()];
      const meal = day.meals['slot-b'];
      return {
        ...t,
        coachMealAlerts: [{ id: 'al-1', coachName: 'Dan', date: today(), mealSlotId: 'slot-b', mealSlotName: 'ארוחת בוקר', summaryText: 'הסיר פריט', editedAt: removedAt }],
        logs: { ...t.logs, [today()]: { ...day, meals: { ...day.meals, 'slot-b': { ...meal, pendingCoachDeletedItems: [{ id: 'del-1', item: { ...meal.items[0], id: 'gone-1', name: 'עוגה' }, coachName: 'Dan', deletedAt: removedAt, historyEventId: 'h-1' }], coachEditState: { unreadBanner: true, unreadBadges: true, lastCoachName: 'Dan', lastEditedAt: removedAt, summaryText: 'הסיר פריט' } } } } },
      } as never;
    });
    const { unseenCoachEdits } = await import('../mcpCoachEdits');
    const before = (await store.getSingleTraineeFromServer(traineeId))!.logs[today()].meals['slot-b'];
    assert.equal(unseenCoachEdits(before)!.removed.length, 1, 'an unseen coach removal blocks whole-meal agent writes');
    const seen = await call(T.token, 'mark_coach_edits_seen', { idempotency_key: key(), meal_slot_id: 'slot-b' });
    assert.equal(seen.isError, false, seen.raw);
    const t = (await store.getSingleTraineeFromServer(traineeId))!;
    const meal = t.logs[today()].meals['slot-b'];
    assert.equal(meal.pendingCoachDeletedItems!.length, 1, 'the restore card stays, like the app');
    assert.equal(meal.coachEditState!.unreadBanner, false);
    assert.ok(meal.coachEditState!.removedSeenAt);
    assert.equal(t.coachMealAlerts!.find((a) => a.id === 'al-1')!.dismissed, true);
    assert.equal(unseenCoachEdits(meal), null, 'seen removals no longer block (the restore cards would otherwise lock the meal)');
    const later = { ...meal, pendingCoachDeletedItems: [...meal.pendingCoachDeletedItems!, { ...meal.pendingCoachDeletedItems![0], id: 'del-2', deletedAt: new Date(Date.now() + 60_000).toISOString() }] };
    assert.equal(unseenCoachEdits(later)!.removed.length, 1, 'a newer coach removal blocks again');
    assert.ok(itemId);
  });

  it('7: a done workout makes it a workout day only with the split; set_day_type changes the targets', async () => {
    await reset({ enableWorkoutRestSplit: false });
    const off = await call(T.token, 'set_day_type', { idempotency_key: key(), day_type: 'rest' });
    assert.match(off.text, /NOT_OPEN/);
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      enableWorkoutRestSplit: true,
      restTemplate: { ...(t.restTemplate || t.workoutTemplate), meals: [{ id: 'slot-b', name: 'ארוחת בוקר', targets: { calories: 300, protein: 20, carbs: 30, fat: 10 } }] },
    }) as never);
    const rest = await call(T.token, 'set_day_type', { idempotency_key: key(), day_type: 'rest' });
    assert.equal(rest.isError, false, rest.raw);
    assert.equal(rest.data!.day_type, 'rest');
    assert.equal(rest.data!.daily_targets.calories, 300);
    const w = await call(T.token, 'log_metrics', { idempotency_key: key(), workout: { completed: true } });
    assert.equal(w.isError, false, w.raw);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[today()].dayType, 'workout');
    await reset({ blockedDates: [back(2)], enableWorkoutRestSplit: true });
    assert.match((await call(T.token, 'set_day_type', { idempotency_key: key(), date: back(2), day_type: 'rest' })).text, /DATE_BLOCKED/);
    await reset();
  });

  it('8: log_saved_meal copies a stored photo to a meal without one, never an inline (data:) photo', async () => {
    const hostUrl = `/api/media/view?path=trainees/${traineeId}/meal_chat/${today()}/preset.webp`;
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      if (logs[back(1)]) logs[back(1)] = { ...logs[back(1)], meals: {} };
      return {
        ...t,
        logs,
        savedMeals: [
          { id: 'sm-ph', title: 'עם תמונה', photoDataUrl: hostUrl, items: [{ id: 'i1', name: 'ביצה', grams: 60, quantity: 60, unitLabel: 'גרם', macros: { calories: 90, protein: 7, carbs: 1, fat: 6 } }] },
          { id: 'sm-inline', title: 'תמונה פנימית', photoDataUrl: 'data:image/png;base64,AAAA', items: [{ id: 'i2', name: 'לחם', grams: 30, quantity: 30, unitLabel: 'גרם', macros: { calories: 75, protein: 3, carbs: 14, fat: 1 } }] },
        ],
      } as never;
    });
    const a = await call(T.token, 'log_saved_meal', { idempotency_key: key(), saved_meal_id: 'sm-ph', date: back(1), meal_slot_id: 'slot-b' });
    assert.equal(a.isError, false, a.raw);
    assert.equal(a.data!.photo_copied, true);
    const b = await call(T.token, 'log_saved_meal', { idempotency_key: key(), saved_meal_id: 'sm-inline', date: back(1), meal_slot_id: 'slot-l' });
    assert.equal(b.data!.photo_copied, undefined);
    const t = (await store.getSingleTraineeFromServer(traineeId))!;
    assert.equal(t.logs[back(1)].meals['slot-b'].photoDataUrl, hostUrl);
    assert.equal(t.logs[back(1)].meals['slot-l'].photoDataUrl, undefined, 'base64 is never copied into the row');
  });

  it('A1: a home-pot saved meal is logged as one plate of serving_grams, never as the whole pot', async () => {
    // its own token: the MCP route allows 30 calls a minute per token
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    const D = await newToken('full_access');
    T = D;
    const potDish = {
      id: 'pot-d1', name: 'קציצות בסיר', unitLabel: 'מנה', quantity: 1, grams: 2200, source: 'manual',
      macros: { calories: 3000, protein: 200, carbs: 100, fat: 180 },
      components: [
        { id: 'pot-r1', name: 'בשר טחון', unitLabel: 'גרם', quantity: 1, grams: 1500, source: 'manual', macros: { calories: 2500, protein: 180, carbs: 0, fat: 170 } },
        { id: 'pot-r2', name: 'רוטב עגבניות', unitLabel: 'גרם', quantity: 1, grams: 700, source: 'manual', macros: { calories: 500, protein: 20, carbs: 100, fat: 10 } },
      ],
    };
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      if (logs[back(1)]) logs[back(1)] = { ...logs[back(1)], meals: {} };
      return {
        ...t,
        logs,
        savedMeals: [
          { id: 'sm-pot', title: 'קציצות בסיר', presetKind: 'dish', recipeYieldGrams: 2000, items: [potDish] },
          { id: 'sm-plain', title: 'ביצה קשה', items: [{ id: 'e1', name: 'ביצה', grams: 60, quantity: 60, unitLabel: 'גרם', source: 'manual', macros: { calories: 90, protein: 7, carbs: 1, fat: 6 } }] },
        ],
      } as never;
    });

    const found = await call(D.token, 'search_food', { query: 'קציצות' });
    const sm = (found.data!.saved_meals as Record<string, any>[]).find((m) => m.saved_meal_id === 'sm-pot');
    assert.ok(sm, found.raw.slice(0, 400));
    assert.equal(sm.recipe_yield_grams, 2000);
    assert.equal(sm.per_100g_cooked.calories, 150, 'whole pot 3000 kcal / 2000 g cooked');

    const base = { saved_meal_id: 'sm-pot', date: back(1), meal_slot_id: 'slot-b' };
    const missing = await call(D.token, 'log_saved_meal', { ...base, idempotency_key: key() });
    assert.match(missing.text, /POT_NEEDS_SERVING_GRAMS/, missing.raw);
    assert.match((await call(D.token, 'log_saved_meal', { ...base, servings: 2, idempotency_key: key() })).text, /INVALID_INPUT/);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)]?.meals?.['slot-b'], undefined, 'nothing written');

    const k1 = key();
    const ok = await call(D.token, 'log_saved_meal', { ...base, serving_grams: 200, idempotency_key: k1 });
    assert.equal(ok.isError, false, ok.raw);
    const again = await call(D.token, 'log_saved_meal', { ...base, serving_grams: 200, idempotency_key: k1 });
    assert.equal(again.data!.replayed, true);
    const meal = (await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-b'];
    assert.equal(meal.items.length, 1, 'one plate, the retry added nothing');
    const plate = meal.items[0];
    assert.equal(plate.grams, 200);
    assert.equal(plate.macros.calories, 300, '200 / 2000 of the pot');
    assert.equal(plate.sourcePresetId, 'sm-pot');
    assert.equal(plate.components!.length, 2);
    assert.ok(plate.components!.every((c) => c.id !== 'pot-r1' && c.id !== 'pot-r2'), 'fresh component ids');
    assert.match(meal.history!.at(-1)!.summary || meal.history![0].summary || '', /מנת צלחת \(200g\)/);

    assert.match((await call(D.token, 'log_saved_meal', { saved_meal_id: 'sm-plain', date: back(1), meal_slot_id: 'slot-l', serving_grams: 100, idempotency_key: key() })).text, /INVALID_INPUT/);
    const plain = await call(D.token, 'log_saved_meal', { saved_meal_id: 'sm-plain', date: back(1), meal_slot_id: 'slot-l', servings: 2, idempotency_key: key() });
    assert.equal(plain.isError, false, plain.raw);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-l'].items[0].grams, 120);
  });

  it('C1/C2: group_food_items makes one dish the app shows; ungroup_food_item splits it back', async () => {
    // its own token: the MCP route allows 30 calls a minute per token
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    const D = await newToken('full_access');
    T = D;
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      if (logs[back(1)]) logs[back(1)] = { ...logs[back(1)], meals: {} };
      return { ...t, logs };
    });
    const add = async (name: string, grams: number, kcal: number) => {
      const r = await call(D.token, 'add_food_item', { idempotency_key: key(), date: back(1), meal_slot_id: 'slot-b', grams, name, per_100g: { calories: kcal, protein: 5, carbs: 30, fat: 5 } });
      assert.equal(r.isError, false, r.raw);
      return r.data!.item_id as string;
    };
    const a = await add('חלה', 60, 280);
    const b = await add('קטשופ', 15, 100);
    const c = await add('גבינה צהובה', 30, 330);
    const egg = await add('ביצה', 60, 150);
    const base = { date: back(1), meal_slot_id: 'slot-b' };

    assert.match((await call(D.token, 'group_food_items', { ...base, item_ids: [a, a], title: 'טוסט', idempotency_key: key() })).text, /INVALID_INPUT/);
    assert.match((await call(D.token, 'group_food_items', { ...base, item_ids: [a, 'nope'], title: 'טוסט', idempotency_key: key() })).text, /NOT_FOUND/);

    const k1 = key();
    const g = await call(D.token, 'group_food_items', { ...base, item_ids: [b, a, c], title: 'טוסט', idempotency_key: k1 });
    assert.equal(g.isError, false, g.raw);
    assert.equal(g.data!.dish.name, 'טוסט');
    assert.deepEqual((g.data!.dish.components as { id: string }[]).map((x) => x.id), [a, b, c], 'meal order, not argument order');
    assert.equal(g.data!.flattened, undefined);
    assert.equal((await call(D.token, 'group_food_items', { ...base, item_ids: [b, a, c], title: 'טוסט', idempotency_key: k1 })).data!.replayed, true);

    let meal = (await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-b'];
    assert.deepEqual(meal.items.map((i) => i.name), ['טוסט', 'ביצה'], 'the dish takes the first item\'s place');
    const dish = meal.items[0];
    assert.equal(dish.macros.calories, Math.round(168) + 15 + 99);
    const ev = meal.history!.find((h) => /אוחדו/.test(h.summary || ''))!;
    assert.ok(ev, JSON.stringify(meal.history!.map((h) => h.summary)));
    assert.equal(ev.itemChanges!.filter((x) => x.movedIntoItemId === dish.id).length, 3, 'recorded as a move, not deletes');
    assert.match((await call(D.token, 'group_food_items', { ...base, item_ids: [a, egg], title: 'x', idempotency_key: key() })).text, /INVALID_INPUT|Input validation/, 'too-short title');
    assert.match((await call(D.token, 'group_food_items', { ...base, item_ids: [a, egg], title: 'xyz', idempotency_key: key() })).text, /component inside a dish/);

    const g2 = await call(D.token, 'group_food_items', { ...base, item_ids: [dish.id, egg], title: 'בוקר', idempotency_key: key() });
    assert.equal(g2.isError, false, g2.raw);
    assert.deepEqual(g2.data!.flattened, ['טוסט']);
    assert.equal((g2.data!.dish.components as unknown[]).length, 4);

    const u = await call(D.token, 'ungroup_food_item', { ...base, item_id: g2.data!.dish.id, idempotency_key: key() });
    assert.equal(u.isError, false, u.raw);
    assert.equal((u.data!.items as unknown[]).length, 4);
    meal = (await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-b'];
    assert.deepEqual(meal.items.map((i) => i.id).sort(), [a, b, c, egg].sort(), 'same ids back');
    const split = meal.history!.find((h) => /פורקה/.test(h.summary || ''))!;
    assert.ok(split.itemChanges!.some((x) => x.ungrouped), JSON.stringify(split.itemChanges));
    assert.ok(split.itemChanges!.every((x) => !x.removedItem), 'nothing to restore after a split');
    assert.match((await call(D.token, 'ungroup_food_item', { ...base, item_id: egg, idempotency_key: key() })).text, /not a dish/);
  });

  it('C3: add_food_item into a dish and remove_food_item of one part', async () => {
    // its own token: the MCP route allows 30 calls a minute per token
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    const D = await newToken('full_access');
    T = D;
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      if (logs[back(1)]) logs[back(1)] = { ...logs[back(1)], meals: {} };
      return { ...t, logs };
    });
    const base = { date: back(1), meal_slot_id: 'slot-l' };
    const p100 = { calories: 200, protein: 5, carbs: 30, fat: 5 };
    const a = (await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 60, name: 'לחם', per_100g: p100 })).data!.item_id as string;
    const b = (await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 40, name: 'גבינה', per_100g: p100 })).data!.item_id as string;
    const g = await call(D.token, 'group_food_items', { ...base, item_ids: [a, b], title: 'כריך', idempotency_key: key() });
    const dishId = g.data!.dish.id as string;

    const into = await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 10, name: 'חמאה', per_100g: { calories: 700, protein: 1, carbs: 1, fat: 80 }, into_dish_item_id: dishId });
    assert.equal(into.isError, false, into.raw);
    assert.equal(into.data!.dish.calories, 120 + 80 + 70);
    let meal = (await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-l'];
    assert.equal(meal.items.length, 1, 'added inside the dish, not next to it');
    assert.equal(meal.items[0].components!.length, 3);
    assert.match((await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 10, name: 'x', per_100g: p100, into_dish_item_id: a })).text, /component inside a dish/);

    const rm = await call(D.token, 'remove_food_item', { ...base, item_id: dishId, component_path: [b], idempotency_key: key() });
    assert.equal(rm.isError, false, rm.raw);
    assert.equal(rm.data!.dish_removed, false);
    meal = (await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-l'];
    assert.deepEqual(meal.items[0].components!.map((c) => c.name), ['לחם', 'חמאה']);
    assert.equal(meal.items[0].macros.calories, 190);
    assert.match((await call(D.token, 'remove_food_item', { ...base, item_id: dishId, component_path: ['nope'], idempotency_key: key() })).text, /NOT_FOUND/);
    const comps = meal.items[0].components!.map((c) => c.id);
    await call(D.token, 'remove_food_item', { ...base, item_id: dishId, component_path: [comps[0]], idempotency_key: key() });
    const last = await call(D.token, 'remove_food_item', { ...base, item_id: dishId, component_path: [comps[1]], idempotency_key: key() });
    assert.equal(last.data!.dish_removed, true);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-l'].items.length, 0);
  });

  it('C3: only the cooking oil comes out of a stuffed pepper: ids from get_day, other parts untouched, restorable', async () => {
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    const D = await newToken('full_access');
    T = D;
    const date = back(1);
    const mk = (id: string, name: string, grams: number, c: number, p: number, cb: number, f: number) => ({ id, name, unitLabel: 'גרם', quantity: grams, grams, macros: { calories: c, protein: p, carbs: cb, fat: f }, source: 'ai-text' as const });
    const parts = [mk('p-pep', 'פלפל', 150, 40, 1.5, 9, 0.3), mk('p-meat', 'בשר טחון', 80, 180, 16, 0, 12.5), mk('p-oil', 'שמן בישול', 10, 88, 0, 0, 10), mk('p-rice', 'אורז', 60, 78, 1.6, 17, 0.2)];
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      logs: { ...t.logs, [date]: { ...t.logs[date], meals: { 'slot-l': { mealSlotId: 'slot-l', updatedAt: '', items: [{ ...mk('d-pep', 'פלפל ממולא', 300, 386, 19.1, 26, 23), components: parts }, mk('i-salad', 'סלט', 100, 20, 1, 4, 0)] } } } },
    }) as typeof t);
    const stored = async () => (await store.getSingleTraineeFromServer(traineeId))!.logs[date].meals['slot-l'];
    // a meal written without `history` keeps the stored events of this slot (omitted = unchanged)
    const earlier = (await stored()).history?.length || 0;
    // any earlier recorded change gives the meal a snapshot that still has the oil
    assert.equal((await call(D.token, 'update_food_item', { date, meal_slot_id: 'slot-l', item_id: 'i-salad', name: 'סלט ירקות', idempotency_key: key() })).isError, false);
    const before = await stored();

    const day = await call(D.token, 'get_day', { date });
    const dish = day.data!.slots.find((s: any) => s.slot_id === 'slot-l').items[0];
    const oil = dish.components.find((c: any) => c.name === 'שמן בישול');
    assert.equal(oil.id, 'p-oil', 'get_day gives the part id');

    const args = { date, meal_slot_id: 'slot-l', item_id: dish.id, component_path: [oil.id], idempotency_key: key() };
    const rm = await call(D.token, 'remove_food_item', args);
    assert.equal(rm.isError, false, rm.raw);
    assert.equal(rm.data!.dish.grams, 290);
    assert.equal(rm.data!.dish.calories, 298);
    assert.equal(rm.data!.dish.components.length, 3);
    assert.equal(rm.data!.slot_totals.calories, 318);
    assert.equal(rm.data!.day_consumed.calories, 318);

    const after = await stored();
    assert.deepEqual(after.items[0].components, before.items[0].components!.filter((c) => c.id !== 'p-oil'), 'other parts untouched');
    assert.deepEqual(after.items[1], before.items[1], 'other items untouched');
    assert.match(after.history![0].summary, /שמן בישול/);

    const again = await call(D.token, 'remove_food_item', args);
    assert.equal(again.data!.replayed, true);
    assert.equal(again.data!.dish_removed, false);
    assert.equal(again.data!.dish.components.length, 3);
    assert.equal((await stored()).history!.length, after.history!.length, 'a retry writes nothing');
    assert.match((await call(D.token, 'remove_food_item', { ...args, component_path: ['p-rice'] })).text, /IDEMPOTENCY_CONFLICT/);

    const R1 = await newToken('diary_read');
    assert.equal((await call(R1.token, 'remove_food_item', { ...args, component_path: ['p-rice'], idempotency_key: key() })).isError, true, 'read-only token');

    const hist = await call(D.token, 'get_meal_history', { date, meal_slot_id: 'slot-l' });
    const events = hist.data!.events as any[];
    assert.equal(events.length, earlier + 2, hist.raw);
    const back1 = await call(D.token, 'restore_meal_history', { date, meal_slot_id: 'slot-l', history_entry_id: events[1].id, idempotency_key: key() });
    assert.equal(back1.isError, false, back1.raw);
    const restored = await stored();
    assert.deepEqual(restored.items[0].components!.map((c) => c.id), ['p-pep', 'p-meat', 'p-oil', 'p-rice'], 'restore brings the oil back');
    assert.equal(restored.items[0].macros.calories, 386);
  });

  it('C4: upsert_saved_meal saves logged items (as a dish or a pot), edits it; delete_saved_meal; the cap refuses', async () => {
    // its own token: the MCP route allows 30 calls a minute per token
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [] }));
    const D = await newToken('full_access');
    T = D;
    await store.updateTraineeAtomic(traineeId, (t) => {
      const logs = { ...t.logs };
      if (logs[back(1)]) logs[back(1)] = { ...logs[back(1)], meals: {} };
      return { ...t, logs, savedMeals: [] };
    });
    const base = { date: back(1), meal_slot_id: 'slot-b' };
    const p100 = { calories: 200, protein: 5, carbs: 30, fat: 5 };
    const a = (await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 60, name: 'חלה', per_100g: p100 })).data!.item_id as string;
    const b = (await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 20, name: 'קטשופ', per_100g: p100 })).data!.item_id as string;
    await call(D.token, 'add_food_item', { ...base, idempotency_key: key(), grams: 100, name: 'תפוח', per_100g: p100 });

    assert.match((await call(D.token, 'upsert_saved_meal', { title: 'טוסט', idempotency_key: key() })).text, /from_meal is required/);
    const k1 = key();
    const made = await call(D.token, 'upsert_saved_meal', { title: 'טוסט', kind: 'dish', from_meal: { ...base, item_ids: [a, b] }, idempotency_key: k1 });
    assert.equal(made.isError, false, made.raw);
    assert.equal(made.data!.created, true);
    const smId = made.data!.saved_meal.saved_meal_id as string;
    assert.equal(made.data!.saved_meal.totals.calories, 160);
    const again = await call(D.token, 'upsert_saved_meal', { title: 'טוסט', kind: 'dish', from_meal: { ...base, item_ids: [a, b] }, idempotency_key: k1 });
    assert.equal(again.data!.replayed, true);
    assert.equal(again.data!.saved_meal.saved_meal_id, smId, 'a retry finds the same saved meal');
    let tr = (await store.getSingleTraineeFromServer(traineeId))!;
    assert.equal(tr.savedMeals!.length, 1, 'the retry saved nothing more');
    const preset = tr.savedMeals![0];
    assert.equal(preset.presetKind, 'dish');
    assert.equal(preset.items.length, 1, 'a dish is saved as one dish holding the items, like the app');
    assert.deepEqual(preset.items[0].components!.map((c) => c.name), ['חלה', 'קטשופ']);
    assert.equal(preset.mealSlotId, 'slot-b');

    // it logs back as one dish
    const logged = await call(D.token, 'log_saved_meal', { saved_meal_id: smId, date: back(1), meal_slot_id: 'slot-l', idempotency_key: key() });
    assert.equal(logged.isError, false, logged.raw);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].meals['slot-l'].items.length, 1);

    // edit: rename + pin, items kept; then make it a pot and clear it again
    const ed = await call(D.token, 'upsert_saved_meal', { saved_meal_id: smId, title: 'טוסט גבינה', pinned: true, idempotency_key: key() });
    assert.equal(ed.isError, false, ed.raw);
    assert.equal(ed.data!.created, false);
    assert.equal(ed.data!.saved_meal.pinned, true);
    assert.equal(ed.data!.saved_meal.items_count, 1);
    assert.match((await call(D.token, 'upsert_saved_meal', { saved_meal_id: smId, kind: 'meal', recipe_yield_grams: 500, idempotency_key: key() })).text, /needs kind 'dish'/);
    const pot = await call(D.token, 'upsert_saved_meal', { saved_meal_id: smId, recipe_yield_grams: 500, idempotency_key: key() });
    assert.equal(pot.data!.saved_meal.recipe_yield_grams, 500);
    assert.equal(pot.data!.saved_meal.per_100g_cooked.calories, 32, '160 kcal over 500 g cooked');
    assert.match((await call(D.token, 'log_saved_meal', { saved_meal_id: smId, date: back(1), meal_slot_id: 'slot-l', idempotency_key: key() })).text, /POT_NEEDS_SERVING_GRAMS/);
    const unpot = await call(D.token, 'upsert_saved_meal', { saved_meal_id: smId, recipe_yield_grams: 0, idempotency_key: key() });
    assert.equal(unpot.data!.saved_meal.recipe_yield_grams, undefined);
    tr = (await store.getSingleTraineeFromServer(traineeId))!;
    assert.equal(tr.savedMeals![0].recipeYieldGrams, undefined);
    assert.equal(tr.savedMeals![0].items[0].recipeYieldGrams, undefined, 'the dish inside lost the yield too');

    // whole meal as a 'meal' (default kind): items stay separate
    const whole = await call(D.token, 'upsert_saved_meal', { title: 'בוקר רגיל', from_meal: base, idempotency_key: key() });
    assert.equal(whole.data!.saved_meal.kind, 'meal');
    assert.equal(whole.data!.saved_meal.items_count, 3);
    assert.match((await call(D.token, 'upsert_saved_meal', { title: 'x1', from_meal: { ...base, item_ids: ['nope'] }, idempotency_key: key() })).text, /NOT_FOUND/);

    // delete
    const wholeId = whole.data!.saved_meal.saved_meal_id as string;
    const wrong = await call(D.token, 'delete_saved_meal', { saved_meal_id: wholeId, title: 'טוסט גבינה', idempotency_key: key() });
    assert.match(wrong.text, /Nothing was deleted/, 'id and title must name the same saved meal');
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.savedMeals!.length, 2);
    const del = await call(D.token, 'delete_saved_meal', { saved_meal_id: wholeId, title: ' בוקר  רגיל ', idempotency_key: key() });
    assert.equal(del.data!.deleted.title, 'בוקר רגיל');
    assert.match((await call(D.token, 'delete_saved_meal', { saved_meal_id: 'nope', title: 'x', idempotency_key: key() })).text, /NOT_FOUND/);

    // a retry after its key left the replay window finds the saved meal its key made: no second copy
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, recentMcpIdempotencyKeys: [] }));
    const late = await call(D.token, 'upsert_saved_meal', { title: 'טוסט', kind: 'dish', from_meal: { ...base, item_ids: [a, b] }, idempotency_key: k1 });
    assert.equal(late.data!.replayed, true, late.raw);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.savedMeals!.filter((m) => m.id === smId).length, 1);

    // the cap refuses a new one and keeps every existing one (the app used to drop the oldest)
    const { MAX_SAVED_MEALS } = await import('../savedMealPreset');
    await store.updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      savedMeals: Array.from({ length: MAX_SAVED_MEALS }, (_, i) => ({ ...t.savedMeals![0], id: `cap-${i}`, title: `ארוחה ${i}` })),
    }));
    const full = await call(D.token, 'upsert_saved_meal', { title: 'עוד אחת', from_meal: base, idempotency_key: key() });
    assert.match(full.text, /SAVED_MEALS_FULL/, full.raw);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.savedMeals!.length, MAX_SAVED_MEALS);
    // an edit still works at the cap
    assert.equal((await call(D.token, 'upsert_saved_meal', { saved_meal_id: 'cap-0', favorite: true, idempotency_key: key() })).isError, false);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, savedMeals: [] }));
  });

  it('9: log_water follows the coach window and can fix a past day with mode set', async () => {
    await reset({ blockedDates: [back(2)] });
    const set = await call(T.token, 'log_water', { idempotency_key: key(), date: back(1), mode: 'set', amount_ml: 1500 });
    assert.equal(set.isError, false, set.raw);
    assert.equal(set.data!.totalMl, 1500);
    assert.equal((await store.getSingleTraineeFromServer(traineeId))!.logs[back(1)].waterCups, 6);
    const k1 = key();
    assert.equal((await call(T.token, 'log_water', { idempotency_key: k1, date: back(1), amount_ml: 250 })).data!.totalMl, 1750);
    assert.equal((await call(T.token, 'log_water', { idempotency_key: k1, date: back(1), amount_ml: 250 })).data!.replayed, true, 'a retry does not add twice');
    assert.match((await call(T.token, 'log_water', { idempotency_key: key(), date: back(2), amount_ml: 250 })).text, /DATE_BLOCKED/);
    assert.match((await call(T.token, 'log_water', { idempotency_key: key(), date: back(20), amount_ml: 250 })).text, /OLD_DATE_CONFIRM/);
    assert.match((await call(T.token, 'log_water', { idempotency_key: key(), amount_ml: 20 })).text, /INVALID_INPUT/, 'add keeps its 50 ml minimum');
    // Observation-only trainee: today is not an observation day -> today is closed for agents, like the app.
    await reset({ restrictToObservationDaysWhenTodayIsObservation: true, observationDates: [today()] });
    const obsDenied = await call(T.token, 'log_water', { idempotency_key: key(), date: back(1), amount_ml: 250 });
    assert.match(obsDenied.text, /DATE_NOT_ACTIVE/, obsDenied.raw);
    await reset({ observationDates: [] });
  });

  it('10: catalog adds keep a real unit, refuse a unit that disagrees with grams, and mark barcode adds', async () => {
    await reset();
    const { ISRAELI_FOOD_CATALOG } = await import('../../data/israeliFoodCatalog');
    const withUnit = ISRAELI_FOOD_CATALOG.find((x) => (x.units || []).some((u) => u.grams > 0 && u.grams !== 100))!;
    const unit = withUnit.units!.find((u) => u.grams > 0 && u.grams !== 100)!;
    const bad = await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-l', catalog_id: withUnit.id, unit_name: unit.label, quantity: 2, grams: unit.grams * 2 + 50 });
    assert.match(bad.text, /INVALID_INPUT/);
    const good = await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-l', catalog_id: withUnit.id, unit_name: unit.label, quantity: 2, grams: unit.grams * 2, via_barcode: true });
    assert.equal(good.isError, false, good.raw);
    const item = (await store.getSingleTraineeFromServer(traineeId))!.logs[today()].meals['slot-l'].items.find((i) => i.id === good.data!.item_id)!;
    assert.equal(item.unitLabel, `2 × ${unit.label}`);
    assert.equal(item.quantity, 2);
    assert.equal(item.source, 'barcode');
    assert.match((await call(T.token, 'add_food_item', { idempotency_key: key(), meal_slot_id: 'slot-l', name: 'x', per_100g: { calories: 1, protein: 0, carbs: 0, fat: 0 }, grams: 10, unit_name: 'כוס' })).text, /INVALID_INPUT/);
  });

  describe('copy_food_items / move_food_items', () => {
    const it0 = (id: string, name: string, grams: number, c: number, extra: Record<string, unknown> = {}) => ({ id, name, unitLabel: 'גרם', quantity: grams, grams, macros: { calories: c, protein: 1, carbs: 2, fat: 3 }, source: 'manual' as const, ...extra });
    const salad = () => ({ ...it0('d-salad', 'סלט', 210, 121), components: [it0('c-tom', 'עגבנייה', 100, 18), it0('c-cuc', 'מלפפון', 100, 15), it0('c-oil', 'שמן', 10, 88)] });
    const meals = async (date: string) => (await store.getSingleTraineeFromServer(traineeId))!.logs[date].meals;
    const seed = async (byDate: Record<string, Record<string, unknown[]>>, extra: Record<string, unknown> = {}) => {
      await store.updateTraineeAtomic(traineeId, (t) => {
        const logs = { ...t.logs } as Record<string, any>;
        for (const [d, slots] of Object.entries(byDate)) {
          logs[d] = { date: d, dayType: 'workout', waterCups: 0, waterGoal: 12, ...(logs[d] || {}), meals: Object.fromEntries(Object.entries(slots).map(([m, items]) => [m, { mealSlotId: m, updatedAt: '', items }])) };
        }
        return { ...t, logs, agentTokens: [], blockedDates: [], ...extra } as typeof t;
      });
      return newToken('full_access');
    };
    const kcal = (items: { macros: { calories: number } }[]) => items.reduce((n, i) => n + i.macros.calories, 0);

    it('copies a whole meal to another day, a picked part as its own item, and replays once', async () => {
      const D = await seed({ [back(1)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90, { itemTime: '08:00', coachBadge: 'new' }), salad()] }, [back(0)]: { 'slot-l': [it0('i-old', 'לחם', 50, 120)] } });
      const args = { from_meal: { date: back(1), meal_slot_id: 'slot-b' }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() };
      const r = await call(D.token, 'copy_food_items', args);
      assert.equal(r.isError, false, r.raw);
      assert.equal(r.data!.date, back(0), 'the target defaults to today');
      assert.equal((await call(D.token, 'copy_food_items', args)).data!.replayed, true);
      let m = await meals(back(0));
      assert.deepEqual(m['slot-l'].items.map((i) => i.name), ['לחם', 'ביצה', 'סלט'], 'added once, nothing replaced');
      assert.equal(m['slot-l'].items[2].components!.length, 3);
      assert.ok(!m['slot-l'].items.some((i) => ['i-egg', 'd-salad'].includes(i.id)), 'fresh ids');
      assert.equal(m['slot-l'].items[1].coachBadge, undefined);
      assert.equal(m['slot-l'].items[1].itemTime, undefined);
      assert.equal((await meals(back(1)))['slot-b'].items.length, 2, 'the source stays');

      await call(D.token, 'copy_food_items', { from_meal: { date: back(1), meal_slot_id: 'slot-b', item_ids: ['c-tom'] }, to_meal: { meal_slot_id: 'slot-b' }, idempotency_key: key() });
      m = await meals(back(0));
      assert.deepEqual(m['slot-b'].items.map((i) => i.name), ['עגבנייה']);
      assert.match((await call(D.token, 'copy_food_items', { ...args, idempotency_key: key(), to_meal: { meal_slot_id: 'nope' } })).text, /UNKNOWN_SLOT/);
      assert.match((await call(D.token, 'copy_food_items', { from_meal: { date: back(1), meal_slot_id: 'slot-b', item_ids: ['zz'] }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() })).text, /NOT_FOUND/);
    });

    it('a dish put into a dish is one part; a plain item is refused as a target', async () => {
      const plate = { ...it0('d-plate', 'צלחת', 100, 200), components: [it0('c-rice', 'אורז', 100, 200)] };
      const D = await seed({ [back(0)]: { 'slot-b': [salad(), it0('i-egg', 'ביצה', 60, 90)], 'slot-l': [plate] } });
      const into = (id: string, slot: string) => call(D.token, 'copy_food_items', { from_meal: { meal_slot_id: 'slot-b', item_ids: ['d-salad'] }, to_meal: { meal_slot_id: slot, into_dish_ids: [id] }, idempotency_key: key() });
      const r = await into('d-plate', 'slot-l');
      assert.equal(r.isError, false, r.raw);
      const dish = (await meals(back(0)))['slot-l'].items[0];
      assert.deepEqual(dish.components!.map((c) => [c.name, c.grams, c.components]), [['אורז', 100, undefined], ['סלט', 210, undefined]]);
      assert.equal(dish.macros.calories, 321);
      assert.match((await into('i-egg', 'slot-b')).text, /not a dish/);
    });

    it('moves between meals and days in one write; the food is in exactly one place', async () => {
      const D = await seed({ [back(1)]: { 'slot-b': [salad(), it0('i-egg', 'ביצה', 60, 90)] }, [back(0)]: { 'slot-l': [] } });
      const r = await call(D.token, 'move_food_items', { from_meal: { date: back(1), meal_slot_id: 'slot-b', item_ids: ['i-egg', 'c-oil'] }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() });
      assert.equal(r.isError, false, r.raw);
      const src = (await meals(back(1)))['slot-b'];
      const dst = (await meals(back(0)))['slot-l'];
      assert.deepEqual(dst.items.map((i) => i.name).sort(), ['ביצה', 'שמן'].sort());
      assert.deepEqual(src.items.map((i) => i.name), ['סלט']);
      assert.equal(src.items[0].components!.length, 2);
      assert.equal(kcal(src.items) + kcal(dst.items), 121 + 90);
      assert.equal(r.data!.source.slot_totals.calories, 33);
      assert.ok(src.history!.length > 0 && dst.history!.length > 0);
    });

    it('photos, their label mark and the description go along with the whole meal, or with all the food of their upload', async () => {
      const u = (n: string) => `/api/media/view?path=trainees%2Fx%2F${n}.jpg`;
      const from = { date: back(1), meal_slot_id: 'slot-b' };
      const setup = async () => {
        const D = await seed({ [back(1)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90), it0('i-old', 'לחם', 50, 120)] }, [back(0)]: { 'slot-l': [] } });
        await store.updateTraineeAtomic(traineeId, (t) => {
          const day = t.logs[back(1)];
          return { ...t, logs: { ...t.logs, [back(1)]: { ...day, meals: { 'slot-b': { ...day.meals['slot-b'], photoDataUrl: u('a'), photoDataUrls: [u('a'), u('b')], photoStore: { h: u('a') }, photoMetas: [{ hash: 'h', angle: 'label', labelProductName: 'לחם' }], photoNote: 'ביצה ולחם', history: [{ id: 'ai1', kind: 'ai_analyze', timestamp: '2026-01-01T08:00:00.000Z', timeLabel: '', actorId: 'x', actorName: 'x', actorRole: 'trainee', itemsSnapshot: [], summary: '', itemChanges: [{ itemId: 'i-old', name: 'לחם', changeKind: 'added' }], aiDetail: { mode: 'analyze', prompt: 'לחם', photos: [{ hash: 'h', angle: 'label' }] } }] } } } } } as never;
        });
        return D;
      };
      const photos = async () => [resolveMealPhotos((await meals(back(1)))['slot-b']), resolveMealPhotos((await meals(back(0)))['slot-l'])];
      const D = await setup();
      const target = async () => (await meals(back(0)))['slot-l'];
      // not the food of any photo: nothing goes along
      await call(D.token, 'copy_food_items', { from_meal: { ...from, item_ids: ['i-egg'] }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() });
      assert.deepEqual(await photos(), [[u('a'), u('b')], []]);
      // all the food of photo a; the description is of the whole meal
      await call(D.token, 'copy_food_items', { from_meal: { ...from, item_ids: ['i-old'] }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() });
      assert.deepEqual(await photos(), [[u('a'), u('b')], [u('a')]]);
      assert.equal((await target()).photoNote || '', '');
      assert.deepEqual((await target()).photoMetas!.map((m) => [m.angle, m.labelProductName]), [['label', 'לחם']]);
      const c = await call(D.token, 'copy_food_items', { from_meal: from, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() });
      assert.equal(c.data!.images_copied, 2, c.raw);
      assert.equal(c.data!.note_copied, true);
      assert.deepEqual(await photos(), [[u('a'), u('b')], [u('a'), u('b')]]);
      assert.equal((await meals(back(1)))['slot-b'].photoNote, 'ביצה ולחם');
      const args = { from_meal: from, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() };
      const r = await call(D.token, 'move_food_items', args);
      assert.equal(r.data!.images_moved, 2, r.raw);
      assert.equal((await target()).photoNote, 'ביצה ולחם'); // once, not twice
      assert.equal((await meals(back(1)))['slot-b'].photoNote || '', '');
      assert.equal((await call(D.token, 'move_food_items', args)).data!.replayed, true);
      assert.deepEqual(await photos(), [[], [u('a'), u('b')]]);
    });

    it('duplicates under the source and takes a part out of its dish', async () => {
      const D = await seed({ [back(0)]: { 'slot-b': [salad(), it0('i-egg', 'ביצה', 60, 90)] } });
      const from = (ids: string[]) => ({ from_meal: { meal_slot_id: 'slot-b', item_ids: ids }, idempotency_key: key() });
      assert.equal((await call(D.token, 'copy_food_items', from(['d-salad']))).isError, false);
      let items = (await meals(back(0)))['slot-b'].items;
      assert.deepEqual(items.map((i) => i.name), ['סלט', 'סלט', 'ביצה']);
      const out = await call(D.token, 'move_food_items', from(['c-tom', 'c-cuc']));
      assert.equal(out.isError, false, out.raw);
      items = (await meals(back(0)))['slot-b'].items;
      assert.deepEqual(items.map((i) => i.name), ['סלט', 'עגבנייה', 'מלפפון', 'סלט', 'ביצה']);
      assert.equal((out.data!.items as unknown[]).length, 2);
      assert.equal(kcal(items), 121 * 2 + 90, 'the calories do not change');
      assert.match((await call(D.token, 'move_food_items', from(['c-oil']))).text, /at least one part/);
      assert.match((await call(D.token, 'move_food_items', from(['i-egg']))).text, /already a separate item/);
      assert.match((await call(D.token, 'copy_food_items', { from_meal: { meal_slot_id: 'slot-b' }, idempotency_key: key() })).text, /INVALID_INPUT/);
    });

    it('a locked day can be copied from, never moved from; a full meal changes nothing', async () => {
      const many = Array.from({ length: 100 }, (_, i) => it0(`m${i}`, `פריט ${i}`, 10, 10));
      const D = await seed({ [back(1)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90)] }, [back(0)]: { 'slot-b': many, 'slot-l': [] } }, { blockedDates: [back(1)] });
      const args = (slot: string) => ({ from_meal: { date: back(1), meal_slot_id: 'slot-b' }, to_meal: { meal_slot_id: slot }, idempotency_key: key() });
      assert.match((await call(D.token, 'move_food_items', args('slot-l'))).text, /DATE_BLOCKED/);
      assert.equal((await call(D.token, 'copy_food_items', args('slot-l'))).isError, false);
      assert.match((await call(D.token, 'copy_food_items', { from_meal: { meal_slot_id: 'slot-l' }, to_meal: { date: back(1), meal_slot_id: 'slot-b' }, idempotency_key: key() })).text, /DATE_BLOCKED/);
      await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, blockedDates: [] }));
      assert.match((await call(D.token, 'move_food_items', args('slot-b'))).text, /MEAL_FULL/);
      assert.equal((await meals(back(1)))['slot-b'].items.length, 1, 'a refused move leaves the source alone');
      assert.equal((await meals(back(0)))['slot-b'].items.length, 100);
    });

    it('moving an old day out needs the user to confirm that date; two old dates take one confirmation for both', async () => {
      const D = await seed({ [back(20)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90)] }, [back(0)]: { 'slot-l': [] } });
      const args = { from_meal: { date: back(20), meal_slot_id: 'slot-b' }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() };
      const held = await call(D.token, 'move_food_items', args);
      assert.match(held.text, /OLD_DATE_CONFIRM/);
      assert.equal(held.data!.token_valid_minutes, 360);
      assert.equal((await meals(back(20)))['slot-b'].items.length, 1);
      const ok = await call(D.token, 'move_food_items', { ...args, old_date_confirm_token: held.data!.old_date_confirm_token });
      assert.equal(ok.isError, false, ok.raw);
      assert.equal((await meals(back(20)))['slot-b'].items.length, 0);

      const E = await seed({ [back(20)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90)] }, [back(21)]: { 'slot-b': [] } });
      const two = { ...args, to_meal: { date: back(21), meal_slot_id: 'slot-b' }, idempotency_key: key() };
      const heldTwo = await call(E.token, 'move_food_items', two);
      assert.match(heldTwo.text, /OLD_DATE_CONFIRM/);
      assert.ok(heldTwo.text.includes(back(20)) && heldTwo.text.includes(back(21)), 'the user is asked about both dates');
      const one = await call(E.token, 'move_food_items', { ...args, idempotency_key: key() });
      assert.match((await call(E.token, 'move_food_items', { ...two, old_date_confirm_token: one.data!.old_date_confirm_token })).text, /OLD_DATE_CONFIRM/, 'a token for one date does not cover the other');
      assert.equal((await meals(back(20)))['slot-b'].items.length, 1);
      const okTwo = await call(E.token, 'move_food_items', { ...two, old_date_confirm_token: heldTwo.data!.old_date_confirm_token });
      assert.equal(okTwo.isError, false, okTwo.raw);
      assert.equal((await meals(back(20)))['slot-b'].items.length, 0);
      assert.equal((await meals(back(21)))['slot-b'].items.length, 1);
    });

    it('moving food the coach changed waits for the user; copying it does not', async () => {
      const D = await seed({ [back(0)]: { 'slot-b': [it0('i-egg', 'ביצה', 60, 90, { coachBadge: 'edited', coachEditedAt: new Date().toISOString(), coachEditedBy: 'Dan' })], 'slot-l': [] } });
      const args = () => ({ from_meal: { meal_slot_id: 'slot-b' }, to_meal: { meal_slot_id: 'slot-l' }, idempotency_key: key() });
      const held = await call(D.token, 'move_food_items', args());
      assert.match(held.text, /COACH_EDIT_UNSEEN/);
      assert.equal((await meals(back(0)))['slot-l'].items.length, 0);
      assert.equal((await call(D.token, 'copy_food_items', args())).isError, false);
      const ok = await call(D.token, 'move_food_items', { ...args(), coach_edit_decision_token: held.data!.coach_edit_decision_token });
      assert.equal(ok.isError, false, ok.raw);
      const m = await meals(back(0));
      assert.equal(m['slot-b'].items.length, 0);
      assert.deepEqual(m['slot-l'].items.map((i) => i.coachBadge), [undefined, undefined]);
    });
  });
});
