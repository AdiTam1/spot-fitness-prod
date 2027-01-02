/**
 * MCP stage 2b (trainee): editing existing meal items (also inside groups), meal time, meal history restore,
 * cardio, steps (read only), body metrics (weight history / measurements / weekly check-in), goals, meal export.
 * Same frame as mcpDiary.ts: live guard on every call, CAS writes, idempotency, locked dates, bounded values.
 */
import { sanitizeAiScanExplanation } from '@/lib/aiExplanation';
import crypto from 'node:crypto';
import { switchVersion, type VersionKind } from '@/lib/itemVersions';
import { restoreRemovedItem } from '@/lib/restoreRemovedItem';
import { historyDateTime, historyTime } from '@/lib/historyTime';
import { mealStateAt } from '@/lib/mealPhotoHistory';
import type { AgentCallContext } from '@/lib/mcpGuard';
import {
  agentWrite,
  addDays,
  dayTotalsAll,
  emptyDay,
  fail,
  fingerprint,
  isValidDateKey,
  loadForRead,
  MAX_RANGE_DAYS,
  dayWindow,
  rangeWindow,
  NO_DAYS,
  MAX_KCAL_PER_ITEM,
  projectDish,
  projectItem,
  r1,
  safeText,
  totalsOf,
  type DiaryFail,
} from '@/lib/mcpDiary';
import { israelDateKey } from '@/lib/mcpWater';
import { AGENT_DEVICE_ID, appendMealHistoryEntry, dismissCoachMealAlerts, stripTransientCoachBadges } from '@/lib/mealHistory';
import { acknowledgeCoachEdits, coachEditGate } from '@/lib/mcpCoachEdits';
import { allowedWorkoutTypes, catalogFor } from '@/lib/workoutTypes';
import { resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import { amountLabelForGrams, recalculateParentDish } from '@/lib/compositeDishes';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '@/lib/loggedItemClamp';
import { buildCardioLog, getCardioSessions, isCardioIntensity, newCardioSessionId } from '@/lib/cardio';
import { isMetricScheduledForDate } from '@/lib/dateUtils';
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL } from '@/lib/itemLimits';
import { sanitizeMeasurementsHistory, sanitizeWeeklyCheckIns, sanitizeWeightHistory } from '@/lib/traineeHistorySanitize';
import { applyWeighIn, getWeightForDate } from '@/lib/weightHistory';
import { STEPS_ADJUSTMENT_NOTE, stepsDayForAgent } from '@/lib/mcpSteps';
import type {
  BodyMeasurementEntry,
  DailyLog,
  LoggedFoodItem,
  LoggedMealEntry,
  MacroTargets,
  TraineeProfile,
  WeeklyCheckInEntry,
} from '@/types/nutrition';

/** Multi-day reads answer at most MAX_RANGE_DAYS days per call (any past dates; page with more calls). */
const MAX_EXPORT_DAYS = MAX_RANGE_DAYS;

// ───────────────────────── editing an existing item ─────────────────────────

export interface ItemPatch {
  name?: string;
  grams?: number;
  calories?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  item_time?: string | null;
  /** To the other version of the item (other_versions), like the app's one-tap switch. Comes alone, or with the grams in that version. */
  switch_version?: VersionKind;
}

const MACRO_KEYS = ['calories', 'protein', 'carbs', 'fat'] as const;
const roundMacro = (k: (typeof MACRO_KEYS)[number], v: number) => (k === 'calories' ? Math.round(v) : r1(v));

function sumComponents(comps: LoggedFoodItem[]): { grams: number; macros: MacroTargets } {
  const m = totalsOf(comps);
  return { grams: Math.round(comps.reduce((a, c) => a + (Number(c.grams) || 0), 0) * 10) / 10, macros: m };
}

/** The label text carries the weight, so it follows the grams. A plain item's bare "גרם" unit has no number to update. */
function withAmountLabel(it: LoggedFoodItem): LoggedFoodItem {
  if (!it.components?.length && it.unitLabel === 'גרם') return it;
  return { ...it, unitLabel: amountLabelForGrams(it, it.grams) };
}

function scaleItem(it: LoggedFoodItem, f: number): LoggedFoodItem {
  const next: LoggedFoodItem = {
    ...it,
    grams: Math.round(it.grams * f * 10) / 10,
    quantity: Math.round((Number(it.quantity) || 0) * f * 100) / 100,
    macros: {
      calories: Math.round(it.macros.calories * f),
      protein: r1(it.macros.protein * f),
      carbs: r1(it.macros.carbs * f),
      fat: r1(it.macros.fat * f),
    },
  };
  if (it.components?.length) next.components = it.components.map((c) => scaleItem(c, f));
  return withAmountLabel(next);
}

/** Applies the patch to ONE item (leaf or group). Returns the new item or an error message. */
function patchOneItem(it: LoggedFoodItem, p: ItemPatch): LoggedFoodItem | string {
  if (p.switch_version) return switchVersion(it, p.switch_version, p.grams) ?? `this item has no other version of kind ${p.switch_version} (see other_versions in get_day)`;
  let next: LoggedFoodItem = { ...it };
  if (p.name !== undefined) {
    const n = safeText(p.name, 80);
    if (!n) return 'name must not be empty';
    next.name = n;
  }
  if (p.item_time !== undefined) {
    if (p.item_time === null) delete next.itemTime;
    else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(p.item_time)) next.itemTime = p.item_time;
    else return 'item_time must be HH:MM';
  }
  const explicit = MACRO_KEYS.filter((k) => p[k] !== undefined);
  for (const k of explicit) {
    const v = Number(p[k]);
    if (!Number.isFinite(v) || v < 0) return `${k} must be a non-negative number`;
  }
  const oldGrams = Number(it.grams) || 0;
  if (p.grams !== undefined) {
    const g = Number(p.grams);
    if (!Number.isFinite(g) || g < 1) return 'grams must be at least 1';
    if (oldGrams <= 0) return 'this item has no grams to scale; edit its macros instead';
    // grams change scales macros (and all components) proportionally; explicit macros below then override
    next = { ...scaleItem(it, g / oldGrams), name: next.name, ...(next.itemTime ? { itemTime: next.itemTime } : {}) };
    if (p.item_time === null) delete next.itemTime;
    next = withAmountLabel({ ...next, grams: Math.round(g * 10) / 10 });
    if (it.unitLabel === 'גרם') next.quantity = next.grams;
  }
  if (explicit.length) {
    if (next.components?.length) {
      // group: spread the new total over the components proportionally (per macro)
      const cur = totalsOf(next.components);
      let comps = next.components;
      for (const k of explicit) {
        const target = Number(p[k]);
        const have = cur[k];
        if (have <= 0 && target > 0) return `${k} cannot be raised on a group whose components have none`;
        const ratio = have > 0 ? target / have : 0;
        comps = comps.map((c) => ({ ...c, macros: { ...c.macros, [k]: roundMacro(k, c.macros[k] * ratio) } }));
      }
      next.components = comps;
      next.macros = sumComponents(comps).macros;
    } else {
      next.macros = { ...next.macros };
      for (const k of explicit) next.macros[k] = roundMacro(k, Number(p[k]));
    }
    next.inputConfidence = 'reported';
  }
  const leaf = !next.components?.length;
  if (next.macros.calories > MAX_ITEM_KCAL) return `calories cannot exceed ${MAX_ITEM_KCAL}`;
  if (next.grams > MAX_ITEM_GRAMS) return `grams cannot exceed ${MAX_ITEM_GRAMS}`;
  if (leaf && next.grams > 0 && next.macros.protein + next.macros.carbs + next.macros.fat > next.grams * 1.05) {
    return 'protein + carbs + fat cannot exceed the weight of the item';
  }
  if (leaf && next.grams > 0) {
    const per = {
      calories: Math.round((next.macros.calories / next.grams) * 100),
      protein: r1((next.macros.protein / next.grams) * 100),
      carbs: r1((next.macros.carbs / next.grams) * 100),
      fat: r1((next.macros.fat / next.grams) * 100),
    };
    if (per.calories <= 900) next.per100g = per;
  }
  return next;
}

/** Walks `path` (component ids below the top-level item), patches the target and re-sums every parent on the way back. */
function patchAtPath(items: LoggedFoodItem[], itemId: string, path: string[], p: ItemPatch): LoggedFoodItem[] | string {
  const idx = items.findIndex((i) => i.id === itemId);
  if (idx < 0) return 'item not found';
  const apply = (node: LoggedFoodItem, rest: string[]): LoggedFoodItem | string => {
    if (rest.length === 0) return patchOneItem(node, p);
    const comps = node.components || [];
    const ci = comps.findIndex((c) => c.id === rest[0]);
    if (ci < 0) return 'component not found';
    const child = apply(comps[ci], rest.slice(1));
    if (typeof child === 'string') return child;
    const nextComps = comps.map((c, i) => (i === ci ? child : c));
    // Same re-sum as the app: grams, macros, per100g and label together, and a pot plate keeps its cooked weight.
    return { ...recalculateParentDish({ ...node, components: nextComps }), components: nextComps };
  };
  const out = apply(items[idx], path);
  if (typeof out === 'string') return out;
  return items.map((i, n) => (n === idx ? out : i));
}

export async function updateFoodItemForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; item_id: string; component_path?: string[]; idempotency_key: string; coach_edit_decision_token?: string } & ItemPatch,
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const itemId = safeText(input.item_id, 80);
  const path = (input.component_path || []).slice(0, 4).map((x) => safeText(x, 80));
  const patch: ItemPatch = {};
  for (const k of ['name', 'grams', 'calories', 'protein', 'carbs', 'fat', 'item_time', 'switch_version'] as const) {
    if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
  }
  if (!slotId || !itemId) return fail('INVALID_INPUT', 'meal_slot_id and item_id are required (see get_day)');
  if (Object.keys(patch).length === 0) return fail('INVALID_INPUT', 'Give at least one field to change');
  if (patch.switch_version && Object.keys(patch).some((k) => k !== 'switch_version' && k !== 'grams')) return fail('INVALID_INPUT', 'switch_version comes alone or with grams; change other fields in another call');
  const action = `mcp.update_food_item:${fingerprint([date, slotId, itemId, path, patch])}`;
  return agentWrite<{ date: string; meal_slot_id: string; item: ReturnType<typeof projectItem>; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(
    traineeId,
    ctx,
    now,
    {
      key: input.idempotency_key,
      action,
      date,
      replay: (t) => ({
        ok: true,
        date,
        meal_slot_id: slotId,
        item: projectItem(t.logs?.[date]?.meals?.[slotId]?.items?.find((i) => i.id === itemId) ?? ({ id: itemId, name: '', grams: 0, macros: { calories: 0, protein: 0, carbs: 0, fat: 0 } } as unknown as LoggedFoodItem)),
        slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
        day_consumed: dayTotalsAll(t.logs?.[date]),
        replayed: true,
      }),
      apply: (t) => {
        const day = t.logs?.[date];
        const meal = day?.meals?.[slotId];
        if (!day || !meal) return fail('NOT_FOUND', 'No such meal (see get_day)');
        const gate = coachEditGate({ traineeId, date, slotId, meal, itemId, token: input.coach_edit_decision_token, tool: 'update_food_item', requestSummary: `change ${Object.entries(patch).map(([k, v]) => `${k}=${String(v)}`).join(', ')} on item ${itemId}` });
        if ('block' in gate) return gate.block;
        const patched = patchAtPath(meal.items, itemId, path, patch);
        if (typeof patched === 'string') return fail(patched.includes('not found') ? 'NOT_FOUND' : 'INVALID_INPUT', patched);
        const nextItems = clampLoggedItems(patched);
        const { history } = appendMealHistoryEntry(meal, nextItems, {
          kind: 'manual_edit',
          actorId: t.id,
          actorName: t.name,
          actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
          summary: 'עודכן דרך סוכן AI',
        });
        const changedMeal: LoggedMealEntry = { ...meal, items: nextItems, history, updatedAt: now.toISOString() };
        const nextMeal = gate.cleared ? acknowledgeCoachEdits(changedMeal, now.toISOString()) : changedMeal;
        const nextDay: DailyLog = { ...day, meals: { ...day.meals, [slotId]: nextMeal } };
        const nextT: TraineeProfile = { ...t, logs: { ...(t.logs || {}), [date]: nextDay } };
        return {
          next: gate.cleared ? dismissCoachMealAlerts(nextT, date, slotId) : nextT,
          result: {
            ok: true,
            date,
            meal_slot_id: slotId,
            item: projectItem(nextItems.find((i) => i.id === itemId)!),
            slot_totals: totalsOf(nextItems),
            day_consumed: dayTotalsAll(nextDay),
            replayed: false,
          },
        };
      },
    }
  );
}

export async function setMealTimeForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; meal_time: string | null; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day)');
  if (input.meal_time !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.meal_time))) {
    return fail('INVALID_INPUT', 'meal_time must be HH:MM, or null to clear it');
  }
  const action = `mcp.set_meal_time:${fingerprint([date, slotId, input.meal_time])}`;
  return agentWrite<{ date: string; meal_slot_id: string; meal_time: string | null; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, date, meal_slot_id: slotId, meal_time: t.logs?.[date]?.meals?.[slotId]?.mealTime ?? null, replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date] ?? emptyDay(t, date);
      const existing = day.meals?.[slotId];
      const { isOrphan } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType });
      if (isOrphan && !existing) return fail('UNKNOWN_SLOT', 'meal_slot_id is not a slot of this trainee on that date (see get_day.slots for the same date)');
      const items = existing?.items || [];
      const { history } = appendMealHistoryEntry(existing, items, {
        kind: 'manual_edit',
        actorId: t.id,
        actorName: t.name,
        actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
        prevMealTime: existing?.mealTime,
        nextMealTime: input.meal_time ?? '',
        summary: input.meal_time ? `שעת הארוחה הוגדרה ל-${input.meal_time} דרך סוכן AI` : 'שעת הארוחה אופסה דרך סוכן AI',
      });
      const meal: LoggedMealEntry = {
        ...(existing ?? { mealSlotId: slotId, items: [], updatedAt: '' }),
        mealSlotId: slotId,
        items,
        history,
        mealTime: input.meal_time ?? undefined,
        updatedAt: now.toISOString(),
      };
      if (input.meal_time === null) delete meal.mealTime;
      return {
        next: { ...t, logs: { ...(t.logs || {}), [date]: { ...day, meals: { ...(day.meals || {}), [slotId]: meal } } } },
        result: { ok: true, date, meal_slot_id: slotId, meal_time: input.meal_time, replayed: false },
      };
    },
  });
}

// ───────────────────────── meal history ─────────────────────────

export async function getMealHistoryForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  if (!isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', dayWindow(date, now));
  if (!loaded.ok) return loaded;
  const meal = loaded.t.logs?.[date]?.meals?.[safeText(input.meal_slot_id, 60)];
  if (!meal) return fail('NOT_FOUND', 'No such meal (see get_day)');
  return {
    ok: true as const,
    date,
    meal_slot_id: meal.mealSlotId,
    events: (meal.history || []).slice(0, 30).map((h) => ({
      id: h.id,
      at: h.timestamp,
      time_label: safeText(historyTime(h), 20),
      kind: h.kind,
      actor_role: h.actorRole,
      summary: safeText(h.summary, 200),
      delta_calories: h.deltaCalories ?? null,
      total_calories_after: h.totalCaloriesAfter ?? null,
      restorable: Array.isArray(h.itemsSnapshot),
      ...(() => {
        const gone = (h.itemChanges || []).filter((c) => c.changeKind === 'removed' && c.removedItem);
        return gone.length ? { removed_items: gone.slice(0, 20).map((c) => ({ item_id: c.itemId, name: safeText(c.name, 80), calories: c.removedItem!.macros?.calories })) } : {};
      })(),
      items_in_snapshot: Array.isArray(h.itemsSnapshot) ? h.itemsSnapshot.length : null,
      photos_in_snapshot: h.photosSnapshot ? h.photosSnapshot.length : null,
      ...(() => {
        const ex = sanitizeAiScanExplanation(h.aiDetail?.explanation);
        return ex ? { ai_explanation: { ...(ex.summary ? { summary: ex.summary } : {}), ...(ex.reasons ? { reasons: ex.reasons } : {}) } } : {};
      })(),
    })),
  };
}

export async function restoreMealHistoryForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; history_entry_id: string; idempotency_key: string; coach_edit_decision_token?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const entryId = safeText(input.history_entry_id, 80);
  if (!slotId || !entryId) return fail('INVALID_INPUT', 'meal_slot_id and history_entry_id are required (see get_meal_history)');
  const action = `mcp.restore_meal_history:${fingerprint([date, slotId, entryId])}`;
  return agentWrite<{ date: string; meal_slot_id: string; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, date, meal_slot_id: slotId, slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []), day_consumed: dayTotalsAll(t.logs?.[date]), replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      const ev = (meal?.history || []).find((h) => h.id === entryId);
      if (!day || !meal || !ev || !Array.isArray(ev.itemsSnapshot)) return fail('NOT_FOUND', 'That history entry was not found or cannot be restored');
      const gate = coachEditGate({ traineeId, date, slotId, meal, token: input.coach_edit_decision_token, tool: 'restore_meal_history', requestSummary: `restore the whole meal to the version from ${historyDateTime(ev)}` });
      if ('block' in gate) return gate.block;
      const state = mealStateAt(meal, ev);
      const restored = state.items || [];
      const { history } = appendMealHistoryEntry(meal, restored, {
        timestamp: now.toISOString(),
        kind: 'rollback_snapshot',
        actorId: t.id,
        actorName: t.name,
        actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
        prevMealTime: meal.mealTime,
        nextMealTime: state.mealTime,
        summary: `הוחזר למצב מ-${historyDateTime(ev)} דרך סוכן AI`,
      });
      const restoredMeal: LoggedMealEntry = { ...meal, ...state, history, updatedAt: now.toISOString() };
      const nextMeal = gate.cleared ? acknowledgeCoachEdits(restoredMeal, now.toISOString()) : restoredMeal;
      const nextDay: DailyLog = { ...day, meals: { ...day.meals, [slotId]: nextMeal } };
      const nextT: TraineeProfile = { ...t, logs: { ...(t.logs || {}), [date]: nextDay } };
      return {
        next: gate.cleared ? dismissCoachMealAlerts(nextT, date, slotId) : nextT,
        result: { ok: true, date, meal_slot_id: slotId, slot_totals: totalsOf(restored), day_consumed: dayTotalsAll(nextDay), replayed: false },
      };
    },
  });
}

// ───────────────────────── cardio ─────────────────────────

/** One removed item back into its meal, like the app's restore card; the rest of the meal stays as it is. */
export async function restoreRemovedItemForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; notice_id?: string; history_entry_id?: string; item_id?: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const ref = { noticeId: safeText(input.notice_id, 80), historyEventId: safeText(input.history_entry_id, 80), itemId: safeText(input.item_id, 80) };
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day)');
  if (Boolean(ref.noticeId) === Boolean(ref.historyEventId && ref.itemId)) {
    return fail('INVALID_INPUT', 'Give notice_id (removed_by_coach in get_coach_edits), or history_entry_id + item_id (removed_items in get_meal_history)');
  }
  const action = `mcp.restore_removed_item:${fingerprint([date, slotId, ref])}`;
  return agentWrite<{ date: string; meal_slot_id: string; item?: ReturnType<typeof projectDish>; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, date, meal_slot_id: slotId, slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []), day_consumed: dayTotalsAll(t.logs?.[date]), replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      if (!day || !meal) return fail('NOT_FOUND', 'No such meal (see get_day)');
      if ((meal.items || []).length >= MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This meal has no room for another item');
      const nowIso = now.toISOString();
      const r = restoreRemovedItem(meal, ref, { actorId: t.id, actorName: t.name, deviceId: AGENT_DEVICE_ID, nowIso, updatedAt: nowIso, viaAgent: true });
      if (r.kind === 'not_found') return fail('NOT_FOUND', 'That removed item was not found in this meal');
      if (r.kind === 'already_in_meal') return fail('INVALID_INPUT', 'The item is already in the meal; nothing was added, so it is not counted twice');
      if (r.kind === 'already_in_dish') return fail('INVALID_INPUT', `The food is still in the meal as part of "${safeText(r.dishName, 80)}"; nothing was added, so it is not counted twice`);
      const nextDay: DailyLog = { ...day, meals: { ...day.meals, [slotId]: r.meal } };
      return {
        next: { ...t, logs: { ...(t.logs || {}), [date]: nextDay } },
        result: { ok: true, date, meal_slot_id: slotId, item: projectDish(r.item), slot_totals: totalsOf(r.meal.items), day_consumed: dayTotalsAll(nextDay), replayed: false },
      };
    },
  });
}

export async function addCardioSessionForAgent(
  traineeId: string,
  input: { date?: string; intensity: string; duration_minutes: number; distance_km?: number; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  if (!isCardioIntensity(input.intensity)) return fail('INVALID_INPUT', 'intensity must be slow-walk, fast-walk, slow-run or fast-run');
  const action = `mcp.add_cardio:${fingerprint([date, input.intensity, input.duration_minutes, input.distance_km ?? null])}`;
  const sessionId = newCardioSessionId();
  return agentWrite<{ date: string; session_id: string; sessions: Array<Record<string, unknown>>; total_minutes: number; distance_ignored: boolean; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, date, session_id: '', ...cardioView(t.logs?.[date]), distance_ignored: false, replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date] ?? emptyDay(t, date);
      const existing = getCardioSessions(day.cardioLog);
      const candidate = { id: sessionId, intensity: input.intensity, durationMinutes: input.duration_minutes, ...(input.distance_km ? { distanceKm: input.distance_km } : {}) };
      const log = buildCardioLog([...existing, candidate]);
      const added = log.sessions?.find((s) => s.id === sessionId);
      if (!added) return fail('INVALID_INPUT', 'Session rejected: duration must be a whole number of minutes in the allowed range and the day limits must not be exceeded');
      const nextDay: DailyLog = { ...day, cardioLog: log };
      return {
        next: { ...t, logs: { ...(t.logs || {}), [date]: nextDay } },
        result: { ok: true, date, session_id: sessionId, ...cardioView(nextDay), distance_ignored: Boolean(input.distance_km) && !added.distanceKm, replayed: false },
      };
    },
  });
}

export async function removeCardioSessionForAgent(
  traineeId: string,
  input: { date?: string; session_id: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const sid = safeText(input.session_id, 40);
  const action = `mcp.remove_cardio:${fingerprint([date, sid])}`;
  return agentWrite<{ date: string; removed_session_id: string; sessions: Array<Record<string, unknown>>; total_minutes: number; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, date, removed_session_id: sid, ...cardioView(t.logs?.[date]), replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const existing = getCardioSessions(day?.cardioLog);
      if (!day || !existing.some((s) => s.id === sid)) return fail('NOT_FOUND', 'No such cardio session (see get_day.cardio)');
      const nextDay: DailyLog = { ...day, cardioLog: buildCardioLog(existing.filter((s) => s.id !== sid)) };
      return { next: { ...t, logs: { ...(t.logs || {}), [date]: nextDay } }, result: { ok: true, date, removed_session_id: sid, ...cardioView(nextDay), replayed: false } };
    },
  });
}

export function cardioView(day: DailyLog | undefined) {
  const sessions = getCardioSessions(day?.cardioLog);
  return {
    sessions: sessions.map((s) => ({ id: s.id, intensity: s.intensity, duration_minutes: s.durationMinutes, ...(s.distanceKm ? { distance_km: s.distanceKm } : {}) })),
    total_minutes: sessions.reduce((a, s) => a + s.durationMinutes, 0),
  };
}

// ───────────────────────── steps (read only) ─────────────────────────

export const STEPS_NOTE =
  'Steps come from the user\'s device (phone or watch) and are copied to the account when the user opens the SPOT app. If the app was not opened, today (and recent days) can be missing or out of date. The coach can adjust a day\'s count (see adjustment_note). Agents cannot set steps.';

export async function getStepsForAgent(
  traineeId: string,
  input: { from?: string; to?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const to = input.to ?? israelDateKey(now);
  const from = input.from ?? addDays(to, -6);
  if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) return fail('INVALID_INPUT', 'from/to must be valid YYYY-MM-DD with from <= to');
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (span > MAX_RANGE_DAYS) return fail('INVALID_INPUT', `The range is limited to ${MAX_RANGE_DAYS} days per call (any past dates: split a longer period into several calls)`);
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', rangeWindow(from, to));
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const days = Array.from({ length: span }, (_, i) => {
    const date = addDays(from, i);
    const d = t.logs?.[date];
    return { date, ...stepsDayForAgent(d), source: d?.stepsSource ?? null, synced_at: d?.stepsSyncedAt ?? null };
  });
  return {
    ok: true as const,
    note: STEPS_NOTE,
    adjustment_note: STEPS_ADJUSTMENT_NOTE,
    daily_steps_goal: t.activityTargets?.dailyStepsTarget ?? 8000,
    days,
  };
}

// ───────────────────────── body: goals, weight history, measurements, check-in ─────────────────────────

export async function getBodyOverviewForAgent(traineeId: string, input: { date?: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const date = input.date ?? israelDateKey(now);
  if (!isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', NO_DAYS);
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const a = t.activityTargets;
  return {
    ok: true as const,
    goal: safeText(t.goal, 120) || null,
    current_weight_kg: t.currentWeight ?? null,
    target_weight_kg: t.targetWeight ?? null,
    activity_targets: a
      ? {
          weekly_workouts: a.weeklyWorkoutsTarget,
          workout_types: allowedWorkoutTypes(t).slice(0, 20).map((x) => safeText(x, 40)),
          // additive: the same types with their stable ids (agents keep sending labels; ids are output only)
          workout_type_ids: catalogFor(t).slice(0, 20).map((e) => ({ id: e.id, label: safeText(e.label, 40) })),
          weekly_cardio_sessions: a.weeklyCardioTarget,
          cardio_mode: a.cardioMode,
          weekly_cardio_minutes: a.weeklyCardioMinutesTarget ?? null,
          daily_sleep_hours: a.dailySleepTargetHours,
          daily_steps: a.dailyStepsTarget ?? 8000,
        }
      : null,
    open_for_date: {
      date,
      weight: isMetricScheduledForDate(t, 'weight', date),
      measurements: isMetricScheduledForDate(t, 'measurements', date),
      weekly_check_in: isMetricScheduledForDate(t, 'weeklyCheckIn', date),
    },
    weight_history: (t.weightHistory || []).slice(-60).map((w) => ({ date: w.date, weight_kg: w.weight })),
    measurements: (t.measurementsHistory || []).slice(-20).map((m) => ({ date: m.date, chest_cm: m.chestCm ?? null, waist_navel_cm: m.waistNavelCm ?? null, arm_cm: m.armCm ?? null, thigh_cm: m.thighCm ?? null, weight_kg: m.weightKg ?? null })),
    weekly_check_ins: (t.weeklyCheckIns || []).slice(-12).map((c) => ({ id: c.id, date: c.date, weight_kg: c.weightKg || null, energy: c.energyLevel, hunger: c.hungerLevel, sleep_quality: c.sleepQuality, note: safeText(c.note, 300) || null })),
  };
}

export interface LogBodyInput {
  date?: string;
  idempotency_key: string;
  weight_kg?: number;
  measurements?: { chest_cm?: number; waist_navel_cm?: number; arm_cm?: number; thigh_cm?: number };
  check_in?: { energy: number; hunger: number; sleep_quality: number; note?: string; weight_kg?: number };
}

export async function logBodyForAgent(traineeId: string, input: LogBodyInput, ctx: AgentCallContext, now: Date = new Date()) {
  const date = input.date ?? israelDateKey(now);
  const { weight_kg: w, measurements: m, check_in: c } = input;
  if (w === undefined && !m && !c) return fail('INVALID_INPUT', 'Give weight_kg, measurements and/or check_in');
  if (w !== undefined && !(Number.isFinite(w) && w >= 25 && w <= 300)) return fail('INVALID_INPUT', 'weight_kg must be between 25 and 300');
  if (m) {
    const vals = [m.chest_cm, m.waist_navel_cm, m.arm_cm, m.thigh_cm].filter((v) => v !== undefined) as number[];
    if (vals.length === 0 || !vals.every((v) => Number.isFinite(v) && v > 0 && v <= 300)) return fail('INVALID_INPUT', 'measurements: give at least one value between 1 and 300 cm');
  }
  if (c) {
    for (const v of [c.energy, c.hunger, c.sleep_quality]) {
      if (!Number.isInteger(v) || v < 1 || v > 5) return fail('INVALID_INPUT', 'check_in energy, hunger and sleep_quality must be whole numbers 1-5');
    }
    if (c.weight_kg !== undefined && !(Number.isFinite(c.weight_kg) && c.weight_kg >= 25 && c.weight_kg <= 300)) return fail('INVALID_INPUT', 'check_in.weight_kg must be between 25 and 300');
  }
  const action = `mcp.log_body:${fingerprint([date, w ?? null, m ?? null, c ?? null])}`;
  const checkInId = `ci-${crypto.randomBytes(5).toString('hex')}`;
  type R = { date: string; weight_saved: boolean; measurements_saved: boolean; check_in_saved: boolean; replayed: boolean };
  return agentWrite<R>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: () => ({ ok: true, date, weight_saved: w !== undefined, measurements_saved: Boolean(m), check_in_saved: Boolean(c), replayed: true }),
    apply: (t) => {
      // These three are scheduled by the coach: refuse what the trainee could not enter in the app today.
      const closed: string[] = [];
      if (w !== undefined && !isMetricScheduledForDate(t, 'weight', date)) closed.push('weight');
      if (m && !isMetricScheduledForDate(t, 'measurements', date)) closed.push('measurements');
      if (c && !isMetricScheduledForDate(t, 'weeklyCheckIn', date)) closed.push('check_in');
      if (closed.length) return fail('NOT_OPEN', `Not open for this trainee on ${date}: ${closed.join(', ')}. The coach schedules these (get_body_overview.open_for_date shows the open dates). Save the parts that are open without the closed ones, and tell the user about the rest; do not retry the same call.`) as DiaryFail;
      let next: TraineeProfile = { ...t };
      if (w !== undefined) {
        // Same rule as the app (handleUpdateWeight): undated entries such as the "התחלה" start weight keep their
        // place, no cap here (the server caps the history), current weight moves only for the latest date.
        const weighIn = applyWeighIn(sanitizeWeightHistory(t.weightHistory || []), t.currentWeight, date, Math.round(w * 10) / 10);
        next.weightHistory = weighIn.weightHistory;
        next.currentWeight = weighIn.currentWeight;
        const day = t.logs?.[date] ?? emptyDay(t, date);
        next.logs = { ...(t.logs || {}), [date]: { ...day, weightKg: Math.round(w * 10) / 10 } };
      }
      if (m) {
        const prev = (t.measurementsHistory || []).find((x) => x.date === date);
        const entry: BodyMeasurementEntry = { ...(prev || { date }), date };
        if (m.chest_cm !== undefined) entry.chestCm = m.chest_cm;
        if (m.waist_navel_cm !== undefined) entry.waistNavelCm = m.waist_navel_cm;
        if (m.arm_cm !== undefined) entry.armCm = m.arm_cm;
        if (m.thigh_cm !== undefined) entry.thighCm = m.thigh_cm;
        // The app stores the weight next to each measurement (TraineeMobileView onSaveBodyMeasurement).
        entry.weightKg = getWeightForDate(next.weightHistory || [], date) ?? next.currentWeight ?? entry.weightKg;
        next.measurementsHistory = sanitizeMeasurementsHistory([...(t.measurementsHistory || []).filter((x) => x.date !== date), entry]).sort((a, b) => a.date.localeCompare(b.date)).slice(-60);
      }
      if (c) {
        const entry: WeeklyCheckInEntry = {
          id: checkInId,
          date,
          // Not logs[date].weightKg: that is a snapshot taken when the day was created.
          weightKg: c.weight_kg ?? w ?? getWeightForDate(next.weightHistory || [], date) ?? next.currentWeight ?? 0,
          energyLevel: c.energy,
          hungerLevel: c.hunger,
          sleepQuality: c.sleep_quality,
          ...(c.note ? { note: safeText(c.note, 600) } : {}),
        };
        next.weeklyCheckIns = sanitizeWeeklyCheckIns([...(t.weeklyCheckIns || []).filter((x) => x.date !== date), entry]).slice(-52);
      }
      return { next, result: { ok: true, date, weight_saved: w !== undefined, measurements_saved: Boolean(m), check_in_saved: Boolean(c), replayed: false } };
    },
  });
}

// ───────────────────────── export with item detail ─────────────────────────

export async function exportMealsForAgent(traineeId: string, input: { from: string; to: string }, ctx: AgentCallContext, now: Date = new Date()) {
  if (!isValidDateKey(input.from) || !isValidDateKey(input.to) || input.from > input.to) return fail('INVALID_INPUT', 'from/to must be valid YYYY-MM-DD with from <= to');
  const span = Math.round((Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86400000) + 1;
  if (span > MAX_EXPORT_DAYS) return fail('INVALID_INPUT', `The export is limited to ${MAX_EXPORT_DAYS} days per call (any past dates: split a longer period into several calls)`);
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', rangeWindow(input.from, input.to));
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const days = Array.from({ length: span }, (_, i) => {
    const date = addDays(input.from, i);
    const d = t.logs?.[date];
    const meals = Object.values(d?.meals || {})
      .filter((m) => Array.isArray(m?.items) && m.items.length > 0)
      .map((m) => ({ slot_id: m.mealSlotId, ...(m.mealTime ? { meal_time: safeText(m.mealTime, 5) } : {}), items: m.items.map(projectDish), totals: totalsOf(m.items) }));
    return { date, consumed: dayTotalsAll(d), meals };
  }).filter((d) => d.meals.length > 0);
  return { ok: true as const, from: input.from, to: input.to, days };
}
