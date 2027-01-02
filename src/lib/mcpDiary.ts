/**
 * MCP stage 2 (trainee only): read and write the trainee's OWN diary.
 *
 * Rules (see docs/MCP_STAGE2_DESIGN.md):
 * - Every call re-checks the live trainee (status, sessionVersion pin, token not revoked/expired, scope) with
 *   checkAgentCall: reads right after loading the trainee, writes INSIDE the CAS updater.
 * - Reads return a numeric/textual projection only: never photos, chat, coach feedback, history, tokens, contact data.
 * - Writes are append/remove-style, idempotent (key + fingerprint), bounded, never touch locked dates, and leave a
 *   meal history event so the app's existing "restore" keeps working. Free text from agents is sanitised and capped.
 * - Macros of a food item are computed HERE from per-100g values (catalog value when a catalog id is given), not
 *   trusted from the agent.
 */
import { otherVersions, type OtherVersion } from '@/lib/itemVersions';
import { describeIssues, hasImpossibleValues, plausibilityWarning } from '@/lib/nutritionPlausibility';
import crypto from 'node:crypto';
import { consumeRoleRateLimit } from '@/lib/roleRateLimit';
import { getSemanticSearchEnabledFast, getSingleTraineeFromServer, getSingleTraineeWindowFromServer, listTraineeLoggedFoods, searchTraineeLoggedFoodRows, updateTraineeAtomic } from '@/lib/serverStore';
import { buildLoggedFoodIndex, searchLoggedFoods, type LoggedFoodEntry } from '@/lib/loggedFoodIndex';
import { checkAgentCall, type AgentCallContext, type GuardFailure } from '@/lib/mcpGuard';
import { israelDateKey, MCP_IDEMPOTENCY_KEY_RE } from '@/lib/mcpWater';
import { notifyCoachesOfAgentWrite } from '@/lib/mcpCoachNotify';
import { acknowledgeCoachEdits, coachEditGate } from '@/lib/mcpCoachEdits';
import { allowedWorkoutTypes, displayWorkoutLabel, matchWorkoutType, stampWorkoutLog } from '@/lib/workoutTypes';
import { isMetricScheduledForDate } from '@/lib/dateUtils';
import { getActiveTraineeTemplate, resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import { AGENT_DEVICE_ID, appendMealHistoryEntry, dismissCoachMealAlerts, resolveMealPhotos } from '@/lib/mealHistory';
import { extractMediaPathFromUrl } from '@/lib/mediaServer';
import { agentDateDenial, agentDateInputError, agentOldDateGate } from '@/lib/mcpDateGuard';
import { getCardioSessions } from '@/lib/cardio';
import { applyWeighIn, getWeightForDate } from '@/lib/weightHistory';
import { stepsDayForAgent } from '@/lib/mcpSteps';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '@/lib/loggedItemClamp';
import { buildItemsFromSavedMeal, isPotPreset, potPlateSummaryHe } from '@/lib/savedMealLog';
import { addItemsToDish, removeComponentFromDish, type DishEditError } from '@/lib/compositeDishes';
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL } from '@/lib/itemLimits';
import { fetchFoodCatalogItemByIdSql, recordUserFoodHistorySql } from '@/lib/supabase';
import { getDisplayBrandForFood } from '@/lib/foodBrands';
import { searchSqlAndCachedCatalog } from '@/lib/scrapers/scraperStore';
import { shouldEscalateToSemanticSearch } from '@/lib/foodSynonyms';
import { customFoodEmbedText, nameMatches, queryVectorLiteral, rankPersonal, savedMealEmbedText, semanticSession } from '@/lib/personalSemantic';
import { barcodesEqual, normalizeBarcodeInput } from '@/lib/barcode';
import { findExactBarcodeMatchesDb } from '@/lib/barcodeSearchServer';
import { lookupLiveBarcodeMatches } from '@/lib/barcodeLookup';
import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import type {
  AgentScope,
  DailyLog,
  DayType,
  FoodCatalogItem,
  LoggedFoodItem,
  LoggedMealEntry,
  MacroTargets,
  SavedMealPreset,
  TraineeProfile,
} from '@/types/nutrition';

/** Most days one multi-day read answers. The dates themselves have no lower bound for reads (writes: see mcpDateGuard). */
export const MAX_RANGE_DAYS = 14;
export const MAX_GRAMS_PER_ITEM = MAX_ITEM_GRAMS;
export const MAX_KCAL_PER_ITEM = MAX_ITEM_KCAL;
export const MAX_SEARCH_RESULTS = 25;
/** Titles listed for the agent to judge when no saved meal matches by name (~60 bytes each). */
export const MAX_OTHER_SAVED_MEALS = 100;
const MCP_IDEMPOTENCY_WINDOW = 50;
const WATER_CUP_ML = 250;

export type DiaryErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'INACTIVE'
  | 'REVOKED'
  | 'DATE_BLOCKED'
  | 'DATE_NOT_ACTIVE'
  | 'OLD_DATE_CONFIRM'
  | 'COACH_EDIT_UNSEEN'
  | 'UNKNOWN_SLOT'
  | 'NOT_OPEN'
  | 'NOT_ENABLED_ON_DEVICE'
  | 'MEAL_FULL'
  | 'POT_NEEDS_SERVING_GRAMS'
  | 'SAVED_MEALS_FULL'
  | 'IDEMPOTENCY_CONFLICT'
  | 'MEAL_CHANGED'
  | 'UNAVAILABLE';
export type DiaryFail = { ok: false; code: DiaryErrorCode; message: string; details?: Record<string, unknown> };
export type DiaryResult<T> = ({ ok: true } & T) | DiaryFail;

export const fail = (code: DiaryErrorCode, message: string, details?: Record<string, unknown>): DiaryFail => ({ ok: false, code, message, ...(details ? { details } : {}) });
/** A dish edit refused by src/lib/compositeDishes.ts, worded for an agent. */
export function dishEditFail(error: DishEditError, id?: string): DiaryFail {
  const ref = id ? ` (${safeText(id, 80)})` : '';
  switch (error) {
    case 'NOT_FOUND':
      return fail('NOT_FOUND', `Item not in this meal${ref}: use the ids from get_day for the same date and meal`);
    case 'NOT_TOP_LEVEL':
      return fail('INVALID_INPUT', `That id is a component inside a dish${ref}, not a top-level item of the meal. Split the dish first (ungroup_food_item) or use component_path`);
    case 'NOT_A_DISH':
      return fail('INVALID_INPUT', `That item is not a dish${ref}: it has no components`);
    case 'TOO_FEW':
      return fail('INVALID_INPUT', 'Give at least two different items');
    case 'DUPLICATE':
      return fail('INVALID_INPUT', 'An id is given twice');
    case 'POT_PLATE':
      return fail('INVALID_INPUT', `That dish is a plate from a home pot${ref}: its parts are raw-pot proportions, so it cannot be split or added to. Edit the plate's grams instead`);
    case 'DISH_NOT_ALLOWED':
      return fail('INVALID_INPUT', `That item is itself a dish${ref}: only plain items can be added into a dish`);
  }
}

export const guardFail = (g: GuardFailure): DiaryFail => fail(g.code, g.message);

/** Text from users/AI that is shown to an agent: control/bidi stripped, whitespace collapsed, capped. It is DATA, never instructions. */
export function safeText(raw: unknown, max = 80): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function isValidDateKey(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(dateKey: string, n: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const r1 = (n: number) => Math.round(n * 10) / 10;

export function totalsOf(items: LoggedFoodItem[]): MacroTargets {
  let calories = 0;
  let protein = 0;
  let carbs = 0;
  let fat = 0;
  for (const it of items) {
    calories += Number(it?.macros?.calories) || 0;
    protein += Number(it?.macros?.protein) || 0;
    carbs += Number(it?.macros?.carbs) || 0;
    fat += Number(it?.macros?.fat) || 0;
  }
  return { calories: Math.round(calories), protein: r1(protein), carbs: r1(carbs), fat: r1(fat) };
}

export function projectItem(it: LoggedFoodItem) {
  return {
    id: String(it.id || ''),
    name: safeText(it.name, 80),
    grams: Math.round((Number(it.grams) || 0) * 10) / 10,
    calories: Math.round(Number(it.macros?.calories) || 0),
    protein: r1(Number(it.macros?.protein) || 0),
    carbs: r1(Number(it.macros?.carbs) || 0),
    fat: r1(Number(it.macros?.fat) || 0),
    ...(it.itemTime ? { time: safeText(it.itemTime, 5) } : {}),
  };
}

/** An item with its parts and their ids, so the agent can edit or remove one part next (component_path). */
export function projectDish(it: LoggedFoodItem): ProjectedDish {
  const other = otherVersions(it);
  return {
    ...projectItem(it),
    ...(other.length ? { other_versions: other } : {}),
    ...(it.components?.length ? { components: it.components.slice(0, MAX_ITEMS_PER_MEAL).map(projectDish) } : {}),
  };
}
export type ProjectedDish = ReturnType<typeof projectItem> & { other_versions?: OtherVersion[]; components?: ProjectedDish[] };

export function dayTotalsAll(day: DailyLog | undefined): MacroTargets {
  const items: LoggedFoodItem[] = [];
  for (const m of Object.values(day?.meals || {})) if (Array.isArray(m?.items)) items.push(...m.items);
  return totalsOf(items);
}

// ───────────────────────────── reads ─────────────────────────────

/** A window that matches no real diary day: profile + meta only (guard-only loads). */
export const NO_DAYS: ReadWindow = { from: '9999-12-31', to: '9999-12-31' };
export type ReadWindow = { from: string; to: string };

/** Window for a single day; an invalid date yields NO_DAYS (the caller's own validation reports it). */
export function dayWindow(date: string | undefined, now: Date): ReadWindow {
  const d = date ?? israelDateKey(now);
  return isValidDateKey(d) ? { from: d, to: d } : NO_DAYS;
}

/** Window for an inclusive range; invalid or reversed input yields NO_DAYS. */
export function rangeWindow(from: string | undefined, to: string | undefined): ReadWindow {
  return from && to && isValidDateKey(from) && isValidDateKey(to) && from <= to ? { from, to } : NO_DAYS;
}

/**
 * Read-only load of the trainee. With `window`, only logs for days in [from, to] are fetched
 * (profile + `__profile_meta` always intact, so guard checks are unaffected).
 * The returned row must NEVER be written back; writes go through agentWrite (full row, CAS).
 */
export async function loadForRead(
  traineeId: string,
  ctx: AgentCallContext,
  now: Date,
  scope: AgentScope = 'diary:read',
  window?: ReadWindow
): Promise<{ ok: true; t: TraineeProfile } | DiaryFail> {
  let t: TraineeProfile | null | undefined;
  try {
    t = window
      ? await getSingleTraineeWindowFromServer(traineeId, window.from, window.to)
      : await getSingleTraineeFromServer(traineeId);
  } catch {
    return fail('UNAVAILABLE', 'Temporarily unavailable');
  }
  if (!t) return fail('NOT_FOUND', 'Trainee not found');
  const denied = checkAgentCall(t, ctx, scope, now.getTime());
  if (denied) return guardFail(denied);
  return { ok: true, t };
}

/**
 * The app keeps a day's weight in the weigh-in history (handleUpdateWeight -> applyWeighIn) and
 * shows it from there; the per-day weightKg field is only a legacy fallback.
 */
function weightOfDate(t: TraineeProfile, date: string, day: DailyLog | undefined): number | null {
  return getWeightForDate(t.weightHistory || [], date) ?? day?.weightKg ?? null;
}

export async function getDayForAgent(
  traineeId: string,
  input: { date?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  if (!isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', dayWindow(date, now));
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const day = t.logs?.[date];
  const dayType: DayType = day?.dayType ?? 'workout';
  // the plan in force on that date, not today's (GAPS H54)
  const tpl = getActiveTraineeTemplate(t, dayType, date);
  const slotIds = new Set<string>();
  const slots = [] as Array<Record<string, unknown>>;
  const pushSlot = (id: string, name: string, targets?: MacroTargets, timeHint?: string) => {
    slotIds.add(id);
    const entry: LoggedMealEntry | undefined = day?.meals?.[id];
    const items = Array.isArray(entry?.items) ? entry!.items : [];
    slots.push({
      slot_id: id,
      slot_name: safeText(name, 40),
      ...(timeHint ? { time_hint: safeText(timeHint, 5) } : {}),
      ...(entry?.mealTime ? { meal_time: safeText(entry.mealTime, 5) } : {}),
      ...(targets ? { targets: { calories: targets.calories, protein: targets.protein, carbs: targets.carbs, fat: targets.fat } } : {}),
      items: items.map(projectDish),
      totals: totalsOf(items),
    });
  };
  for (const s of tpl.meals) pushSlot(s.id, s.name, s.targets, s.timeHint);
  for (const [id, entry] of Object.entries(day?.meals || {})) {
    if (!slotIds.has(id) && Array.isArray(entry?.items) && entry.items.length > 0) pushSlot(id, 'ארוחה מתפריט קודם');
  }
  const dayTargets = tpl.meals.reduce(
    (a, s) => ({
      calories: a.calories + (Number(s.targets?.calories) || 0),
      protein: a.protein + (Number(s.targets?.protein) || 0),
      carbs: a.carbs + (Number(s.targets?.carbs) || 0),
      fat: a.fat + (Number(s.targets?.fat) || 0),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 }
  );
  const stepsView = stepsDayForAgent(day);
  return {
    ok: true as const,
    date,
    locked: (t.blockedDates || []).includes(date),
    day_type: dayType,
    water_ml: Math.round((day?.waterCups || 0) * WATER_CUP_ML),
    water_goal_cups: day?.waterGoal || 12,
    weight_kg: weightOfDate(t, date, day),
    sleep_hours: day?.sleepHours ?? null,
    steps: day?.steps ?? null,
    steps_device: stepsView.device_steps,
    steps_coach_adjustment: stepsView.coach_adjustment,
    workout: day?.workoutLog
      ? {
          completed: Boolean(day.workoutLog.completed),
          type: safeText(displayWorkoutLabel(t, day.workoutLog), 60) || null,
          duration_minutes: day.workoutLog.durationMinutes ?? null,
        }
      : null,
    cardio_minutes: day?.cardioLog?.durationMinutes ?? null,
    cardio: {
      sessions: getCardioSessions(day?.cardioLog).map((x) => ({ id: x.id, intensity: x.intensity, duration_minutes: x.durationMinutes, ...(x.distanceKm ? { distance_km: x.distanceKm } : {}) })),
    },
    steps_synced_at: day?.stepsSyncedAt ?? null,
    steps_note:
      'Steps are copied from the device (phone or watch) only when the user opens the SPOT app; they can be missing or outdated. ' +
      '`steps` is what the app shows; `steps_device` is the raw phone/watch count. When `steps_coach_adjustment` is set the coach adjusted the day ' +
      "(fixed: replaces the device count; at_least: the higher of the two; add: added to the device count). Agents cannot set steps or change the coach's adjustment.",
    consumed: dayTotalsAll(day),
    daily_targets: { calories: Math.round(dayTargets.calories), protein: r1(dayTargets.protein), carbs: r1(dayTargets.carbs), fat: r1(dayTargets.fat) },
    slots,
  };
}

export async function getRangeSummaryForAgent(
  traineeId: string,
  input: { from: string; to: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  if (!isValidDateKey(input.from) || !isValidDateKey(input.to)) return fail('INVALID_INPUT', 'from and to must be YYYY-MM-DD');
  if (input.from > input.to) return fail('INVALID_INPUT', 'from must not be after to');
  const span = Math.round((Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86400000) + 1;
  if (span > MAX_RANGE_DAYS) return fail('INVALID_INPUT', `The range is limited to ${MAX_RANGE_DAYS} days per call (any past dates: split a longer period into several calls)`);
  const loaded = await loadForRead(traineeId, ctx, now, 'diary:read', rangeWindow(input.from, input.to));
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const days = [] as Array<Record<string, unknown>>;
  let logged = 0;
  const sum = { calories: 0, protein: 0, carbs: 0, fat: 0 };
  for (let i = 0; i < span; i++) {
    const date = addDays(input.from, i);
    const day = t.logs?.[date];
    const consumed = dayTotalsAll(day);
    const hasFood = consumed.calories > 0;
    if (hasFood) {
      logged++;
      sum.calories += consumed.calories;
      sum.protein += consumed.protein;
      sum.carbs += consumed.carbs;
      sum.fat += consumed.fat;
    }
    days.push({
      date,
      consumed,
      water_ml: Math.round((day?.waterCups || 0) * WATER_CUP_ML),
      weight_kg: weightOfDate(t, date, day),
      steps: day?.steps ?? null,
      ...(day?.stepsOverride ? { steps_coach_adjusted: true } : {}),
      workout_done: Boolean(day?.workoutLog?.completed),
    });
  }
  return {
    ok: true as const,
    from: input.from,
    to: input.to,
    days,
    days_with_food: logged,
    average_per_logged_day: logged
      ? { calories: Math.round(sum.calories / logged), protein: r1(sum.protein / logged), carbs: r1(sum.carbs / logged), fat: r1(sum.fat / logged) }
      : null,
  };
}

/** Per 100 g of the cooked pot: whole-pot totals / cooked yield. */
function per100CookedOf(p: SavedMealPreset): MacroTargets {
  const t = totalsOf(p.items);
  const f = 100 / Math.max(1, Number(p.recipeYieldGrams) || 1);
  const r1 = (v: number) => Math.round(v * f * 10) / 10;
  return { calories: Math.round(t.calories * f), protein: r1(t.protein), carbs: r1(t.carbs), fat: r1(t.fat) };
}

/** A saved meal (the trainee's own preset) as search_food returns it; log it with log_saved_meal. */
function projectSavedMeal(p: SavedMealPreset, score: number, match: string) {
  return {
    ...projectSavedMealCore(p),
    score: Math.round(score * 100) / 100,
    match,
  };
}

/** A saved meal without search ranking (search_food, upsert_saved_meal). */
export function projectSavedMealCore(p: SavedMealPreset) {
  return {
    saved_meal_id: p.id,
    title: safeText(p.title, 90),
    kind: p.presetKind === 'dish' ? 'dish' : 'meal',
    items: p.items.slice(0, 12).map((i) => ({ name: safeText(i.name, 60), grams: Math.round(Number(i.grams) || 0) })),
    items_count: p.items.length,
    totals: totalsOf(p.items),
    // A home pot: items/totals are the RAW ingredients of the WHOLE pot; log a plate with serving_grams.
    ...(isPotPreset(p)
      ? { recipe_yield_grams: Math.round(Number(p.recipeYieldGrams)), per_100g_cooked: per100CookedOf(p) }
      : {}),
  };
}

function withValueWarning(p: FoodCatalogItem['per100g'] | undefined): { value_warning?: string } {
  const w = p ? plausibilityWarning(p) : undefined;
  return w ? { value_warning: w } : {};
}

function projectCatalogItem(it: FoodCatalogItem) {
  return {
    catalog_id: String(it.id),
    name: safeText(it.name, 80),
    ...(it.brand ? { brand: safeText(it.brand, 40) } : {}),
    per_100g: { calories: it.per100g.calories, protein: it.per100g.protein, carbs: it.per100g.carbs, fat: it.per100g.fat },
    ...withValueWarning(it.per100g),
    units: (it.units || []).slice(0, 5).map((u) => ({ label: safeText(u.label, 30), grams: u.grams })),
  };
}

/** Foods from the user's own diary that match the query (any date, AI-recognised and dish components included). */
const MAX_LOGGED_FOOD_RESULTS = 8;
function projectLoggedFood(e: LoggedFoodEntry) {
  const [calories, protein, carbs, fat] = e.m;
  return {
    name: safeText(e.n, 80),
    times_logged: e.c,
    last_date: e.d,
    last_grams: Math.round(e.g),
    per_100g: { calories, protein, carbs, fat },
    ...(e.cid ? { catalog_id: e.cid } : {}),
    ...(e.pn ? { part_of: safeText(e.pn, 80) } : {}),
  };
}
// Agents may call search_food for every food they log: the database filters its cached list (never a diary walk per
// call, never the whole list over the network); only the matching rows are ranked here.
async function loggedFoodsForAgent(traineeId: string, query: string, limit: number) {
  const rows = await searchTraineeLoggedFoodRows(traineeId, query).catch(() => [] as unknown[]);
  if (rows.length === 0) return [];
  return searchLoggedFoods(buildLoggedFoodIndex(rows), query, Math.min(limit, MAX_LOGGED_FOOD_RESULTS)).map(projectLoggedFood);
}

export const LOGGED_FOODS_PAGE_DEFAULT = 100;
export const LOGGED_FOODS_PAGE_MAX = 200;

/**
 * list_logged_foods: the names of every food the user ever logged, one page at a time (most used or most recent
 * first), so the agent itself can match by meaning what search_food's name match missed. Names, counts and dates only.
 */
export async function listLoggedFoodsForAgent(
  traineeId: string,
  input: { sort?: 'most_used' | 'recent'; offset?: number; limit?: number },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const sort = input.sort === 'recent' ? 'recent' : 'most_used';
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
  const limit = Math.min(LOGGED_FOODS_PAGE_MAX, Math.max(1, Math.floor(Number(input.limit) || LOGGED_FOODS_PAGE_DEFAULT)));
  let t: TraineeProfile | null | undefined;
  try {
    t = await getSingleTraineeWindowFromServer(traineeId, NO_DAYS.from, NO_DAYS.to);
  } catch {
    return fail('UNAVAILABLE', 'Temporarily unavailable');
  }
  if (!t) return fail('NOT_FOUND', 'Trainee not found');
  const denied = checkAgentCall(t, ctx, 'diary:read', now.getTime());
  if (denied) return guardFail(denied);
  // Per-trainee cap (DB-backed, hourly/daily): bounds the transfer a looping agent can cause.
  const rl = await consumeRoleRateLimit({ id: traineeId, role: 'trainee' }, 'agent_logged_foods_list').catch(() => null);
  if (!rl?.allowed) {
    return fail('UNAVAILABLE', 'Too many pages of the logged-food list for now. Answer from the pages you already read, or search_food a likely name.');
  }
  const page = await listTraineeLoggedFoods(traineeId, sort, offset, limit).catch(() => null);
  if (!page) return fail('UNAVAILABLE', 'The list of logged foods is temporarily unavailable');
  const next = offset + page.rows.length;
  return {
    ok: true as const,
    sort,
    total: page.total,
    offset,
    // rows as [name, times_logged, last_date, part_of|null]: a third smaller than objects with repeated keys
    columns: ['name', 'times_logged', 'last_date', 'part_of'],
    foods: page.rows.map((r) => [safeText(r.name, 80), r.uses, r.lastDate, r.parentName ? safeText(r.parentName, 80) : null]),
    ...(next < page.total && page.rows.length > 0 ? { next_offset: next } : {}),
  };
}

export async function searchFoodForAgent(
  traineeId: string,
  input: { query?: string; barcode?: string; limit?: number },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const rawBarcode = input.barcode ? normalizeBarcodeInput(input.barcode) : null;
  if (input.barcode && !rawBarcode) return fail('INVALID_INPUT', 'barcode must be 6-14 digits (read the digits from the picture yourself; the server does not decode images)');
  const query = safeText(input.query, 80);
  if (!rawBarcode && query.length < 2) return fail('INVALID_INPUT', 'Give query (2+ characters) or barcode');
  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(Number(input.limit) || 5)));
  // Scope check needs the live trainee; the public catalog holds no personal data, custom foods are the trainee's own.
  let t: TraineeProfile | null | undefined;
  try {
    // No days needed (custom foods live outside the logs): skip loading the whole diary.
    t = await getSingleTraineeWindowFromServer(traineeId, NO_DAYS.from, NO_DAYS.to);
  } catch {
    return fail('UNAVAILABLE', 'Temporarily unavailable');
  }
  if (!t) return fail('NOT_FOUND', 'Trainee not found');
  const denied = checkAgentCall(t, ctx, 'foods:read', now.getTime());
  if (denied) return guardFail(denied);
  try {
    if (rawBarcode) {
      const customOut = (t.customFoods || [])
        .filter((c) => barcodesEqual(c.barcode, rawBarcode))
        .slice(0, limit)
        .map((c) => ({ ...projectCatalogItem(c as unknown as FoodCatalogItem), custom: true }));
      const session = { id: t.id, email: t.email, name: t.name, role: 'trainee' as const, status: t.status };
      let found = await findExactBarcodeMatchesDb(session, rawBarcode);
      let source = 'database';
      if (found.length === 0) {
        const live = await lookupLiveBarcodeMatches(rawBarcode);
        found = live.items || [];
        source = found.length ? 'live lookup' : 'none';
      }
      return {
        ok: true as const,
        barcode: rawBarcode,
        source,
        results: [...customOut, ...found.filter((i) => i?.per100g).slice(0, limit).map(projectCatalogItem)].slice(0, limit),
        note: found.length === 0 && customOut.length === 0 ? 'No product with this barcode. Ask the user for the product name or per-100g values from the label.' : undefined,
      };
    }
    // Same approach as the app's search: lexical first, then the semantic (vector) hybrid when the lexical answer is weak
    // or the query is descriptive. The trainee's own saved meals and personal foods are ranked by name AND meaning.
    const sem = semanticSession(traineeId, query);
    const presets = (t.savedMeals || []).filter((p) => p && Array.isArray(p.items) && p.items.length > 0);
    const customs = t.customFoods || [];
    const lexical = await searchSqlAndCachedCatalog({ query, limit: Math.max(8, limit) });
    const lexItems = lexical.items.filter((i) => i?.per100g);
    const escalate = shouldEscalateToSemanticSearch({
      query,
      lexicalStrongHits: lexItems.filter((i) => nameMatches(query, i.name || '')).length,
      lexicalTotalHits: lexItems.length,
      isBarcode: false,
    });
    // The admin switch for semantic search (Gemini embedding cost) applies to agents as well: off = name/stem match only.
    const semanticOn = await getSemanticSearchEnabledFast().catch(() => false);
    const qv = semanticOn && (escalate || presets.length > 0 || customs.length > 0) ? await queryVectorLiteral(sem) : null;
    let catalogItems = lexItems;
    let semantic = false;
    if (qv && escalate) {
      const hybrid = await searchSqlAndCachedCatalog({ query, limit: Math.max(8, limit), queryEmbeddingText: qv.literal, semanticWeight: 1.0 }).catch(() => null);
      if (hybrid?.usedSemanticRrf && hybrid.items.length > 0) {
        semantic = true;
        const seen = new Set<string>();
        catalogItems = [...hybrid.items, ...lexItems].filter((i) => i?.per100g && !seen.has(i.id) && Boolean(seen.add(i.id)));
      }
    }
    // What the user ate is diary data: only a token that may read the diary gets the logged foods.
    const mayReadDiary = checkAgentCall(t, ctx, 'diary:read', now.getTime()) === null;
    const [rankedCustoms, rankedPresets, loggedFoods] = await Promise.all([
      rankPersonal(sem, qv?.vec ?? null, customs, (c) => customFoodEmbedText(c.name), limit),
      rankPersonal(sem, qv?.vec ?? null, presets, (p) => savedMealEmbedText(p.title, p.items.map((i) => i.name)), Math.min(limit, 10)),
      mayReadDiary ? loggedFoodsForAgent(traineeId, query, limit) : Promise.resolve([]),
    ]);
    const customOut = rankedCustoms.map((r) => ({ ...projectCatalogItem(r.entry as unknown as FoodCatalogItem), custom: true, match: r.match }));
    // No saved meal matches by name: list the other titles so the agent (itself a language model) can spot a related
    // dish ("קובה" -> "קציצות ברוטב"), which embeddings cannot do reliably on short Hebrew names. Titles + ids only.
    const nameHit = rankedPresets.some((r) => r.match !== 'semantic');
    const shown = new Set(rankedPresets.map((r) => r.entry.id));
    const otherSaved = nameHit
      ? []
      : presets
          .filter((p) => !shown.has(p.id))
          .slice(0, MAX_OTHER_SAVED_MEALS)
          .map((p) => ({ saved_meal_id: p.id, title: safeText(p.title, 70), ...(isPotPreset(p) ? { recipe_yield_grams: Math.round(Number(p.recipeYieldGrams)) } : {}) }));
    return {
      ok: true as const,
      results: [...customOut, ...catalogItems.map(projectCatalogItem)].slice(0, limit),
      saved_meals: rankedPresets.map((r) => projectSavedMeal(r.entry, r.score, r.match)),
      ...(otherSaved.length > 0 ? { other_saved_meals: otherSaved } : {}),
      ...(loggedFoods.length > 0
        ? { logged_foods: loggedFoods }
        : mayReadDiary
        ? { logged_foods_note: 'No food in the user\'s diary matches this name. To match by meaning (another word, another language, part of a dish), read the names with list_logged_foods and search_food the one that fits.' }
        : {}),
      semantic,
    };
  } catch {
    return fail('UNAVAILABLE', 'Food search is temporarily unavailable');
  }
}

// ───────────────────────────── writes ─────────────────────────────

export function fingerprint(parts: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

export type TxOutcome<T> = DiaryResult<T> | null;

/** Common write frame: validation of the key, CAS, guard, locked date, idempotency, lastUsedAt, key bookkeeping. */
export async function agentWrite<T extends object>(
  traineeId: string,
  ctx: AgentCallContext,
  now: Date,
  p: {
    key: string;
    action: string;
    scope?: AgentScope;
    /** Further scopes the token must hold too (e.g. photo tools change the diary, so they need diary:write as well). */
    alsoScopes?: AgentScope[];
    /** Omit for writes that are not tied to a day (preferences, custom foods...). */
    date?: string;
    /** A second day this write changes (moving food between days): the same date rules apply to it. */
    alsoDate?: string;
    /** false: a date older than 14 days needs no user confirmation (bookkeeping such as marking coach edits seen). */
    confirmOldDate?: false;
    apply: (t: TraineeProfile) => { next: TraineeProfile; result: DiaryResult<T> } | DiaryFail;
    replay: (t: TraineeProfile) => DiaryResult<T>;
  }
): Promise<DiaryResult<T>> {
  if (typeof p.key !== 'string' || !MCP_IDEMPOTENCY_KEY_RE.test(p.key)) {
    return fail('INVALID_INPUT', 'idempotency_key is required: 8-64 chars of A-Z a-z 0-9 _ -');
  }
  for (const d of [p.date, p.alsoDate]) {
    if (d === undefined) continue;
    const dateError = agentDateInputError(d, israelDateKey(now));
    if (dateError) return fail('INVALID_INPUT', dateError);
  }
  let outcome: TxOutcome<T> = null;
  const { prev, next: writtenNext } = await updateTraineeAtomic(traineeId, (t: TraineeProfile) => {
    outcome = null; // the updater can re-run after a CAS conflict
    const denied =
      checkAgentCall(t, ctx, p.scope ?? 'diary:write', now.getTime()) ??
      (p.alsoScopes || []).map((s) => checkAgentCall(t, ctx, s, now.getTime())).find(Boolean) ??
      null;
    if (denied) {
      outcome = guardFail(denied);
      return t;
    }
    if (p.date !== undefined) {
      // Coach lock, coach window, observation-day lock: shared with log_water (mcpDateGuard).
      const today = israelDateKey(now);
      const dateDenied = agentDateDenial(t, p.date, today) ?? (p.alsoDate ? agentDateDenial(t, p.alsoDate, today) : null);
      if (dateDenied) {
        outcome = fail(dateDenied.code, dateDenied.message);
        return t;
      }
      // After the coach rules, so the user is never asked to confirm a date the coach closed.
      const old = p.confirmOldDate === false ? null : agentOldDateGate({
        traineeId,
        agentTokenId: ctx.agentToken?.id,
        date: p.date,
        alsoDate: p.alsoDate,
        today,
        token: ctx.oldDateConfirmToken,
        tool: /^mcp\.([a-z_]+)/.exec(p.action)?.[1] ?? 'the same tool',
      });
      if (old) {
        outcome = fail(old.code, old.message, old.details);
        return t;
      }
    }
    const seen = (t.recentMcpIdempotencyKeys || []).find((e) => e && e.key === p.key);
    if (seen) {
      outcome = seen.action !== p.action
        ? fail('IDEMPOTENCY_CONFLICT', 'This idempotency_key was already used for a different request')
        : p.replay(t);
      return t;
    }
    const applied = p.apply(t);
    if ('ok' in applied) {
      outcome = applied; // DiaryFail
      return t;
    }
    outcome = applied.result;
    const keys = [...(t.recentMcpIdempotencyKeys || []), { key: p.key, action: p.action, at: now.toISOString() }].slice(-MCP_IDEMPOTENCY_WINDOW);
    const agentTokens =
      ctx.agentToken && t.agentTokens
        ? t.agentTokens.map((e) =>
            e.id === ctx.agentToken!.id && (!e.lastUsedAt || now.getTime() - Date.parse(e.lastUsedAt) > 10 * 60 * 1000)
              ? { ...e, lastUsedAt: now.toISOString() }
              : e
          )
        : t.agentTokens;
    return { ...applied.next, recentMcpIdempotencyKeys: keys, ...(agentTokens ? { agentTokens } : {}) };
  });
  if (!prev) return fail('NOT_FOUND', 'Trainee not found');
  const done = outcome as DiaryResult<T> | null;
  if (done && done.ok) notifyCoachesOfAgentWrite(prev, writtenNext);
  return done ?? fail('NOT_FOUND', 'Trainee not found');
}

export function emptyDay(t: TraineeProfile, date: string): DailyLog {
  return { date, dayType: 'workout', waterCups: 0, waterGoal: 12, weightKg: t.currentWeight, meals: {} };
}

export async function resolveCatalog(id: string, traineeId?: string): Promise<FoodCatalogItem | null> {
  const clean = String(id || '').trim().slice(0, 120);
  if (!clean) return null;
  if (traineeId && clean.startsWith('cfood')) {
    const t = await getSingleTraineeWindowFromServer(traineeId, NO_DAYS.from, NO_DAYS.to);
    const mine = t?.customFoods?.find((c) => c.id === clean);
    if (mine) return mine as unknown as FoodCatalogItem;
  }
  const local = ISRAELI_FOOD_CATALOG.find((x) => x.id === clean);
  if (local) return local;
  try {
    return await fetchFoodCatalogItemByIdSql(clean);
  } catch {
    return null;
  }
}

export interface AddFoodInput {
  date?: string;
  meal_slot_id: string;
  grams: number;
  idempotency_key: string;
  /** Preferred: the server takes per-100g values from the catalog. */
  catalog_id?: string;
  /** Free item (no catalog match): name and per-100g values are required and plausibility-checked. */
  name?: string;
  per_100g?: { calories: number; protein: number; carbs: number; fat: number };
  meal_time?: string;
  /** Display only: one of the catalog item's units (search_food units[].label); grams stay the macro source. */
  unit_name?: string;
  quantity?: number;
  /** The product was found by a barcode search: recorded as a barcode add, like the app. */
  via_barcode?: boolean;
  /** Add the food as a part of this dish (a top-level item with components), like the app's "הוסף מרכיב למנה". */
  into_dish_item_id?: string;
  coach_edit_decision_token?: string;
}

/** The app's recent-foods list (user_food_history). Fire and forget: never fails or slows the write. */
function recordAgentFoodHistory(traineeId: string, cat: FoodCatalogItem, unitLabel: string, grams: number, viaBarcode: boolean) {
  try {
    const units = (cat.units || [])
      .filter((u) => u && typeof u.label === 'string' && Number.isFinite(Number(u.grams)) && Number(u.grams) > 0)
      .slice(0, 12)
      .map((u) => ({ label: safeText(u.label, 60), grams: Math.round(Number(u.grams)) }));
    void recordUserFoodHistorySql(traineeId, [
      {
        foodKey: cat.id,
        catalogId: cat.id,
        name: safeText(cat.name, 180),
        ...(cat.brand ? { brand: safeText(cat.brand, 100) } : {}),
        category: safeText(cat.category || 'מאגר מוצרים', 100),
        ...(typeof cat.barcode === 'string' && cat.barcode.replace(/[^0-9]/g, '') ? { barcode: cat.barcode.replace(/[^0-9]/g, '').slice(0, 20) } : {}),
        per100g: { calories: cat.per100g.calories, protein: cat.per100g.protein, carbs: cat.per100g.carbs, fat: cat.per100g.fat },
        units: units.length > 0 ? units : [{ label: '100 גרם', grams: 100 }],
        lastUnitLabel: safeText(unitLabel, 80),
        lastGrams: Math.max(1, Math.min(MAX_ITEM_GRAMS, Math.round(grams))),
        ...(cat.source ? { source: cat.source } : {}),
        actionKind: viaBarcode ? 'barcode' : 'logged',
      },
    ]).catch(() => undefined);
  } catch {
    // history is a convenience; the meal is already saved
  }
}

/**
 * Soft steering after add_food_item: the user has a saved meal with this name, which is what they
 * really eat and what log_saved_meal logs with their own portions. The item is already added; the
 * agent is told so it can ask the user (and fix it with remove_food_item + log_saved_meal).
 */
function savedMealRoutingHint(t: TraineeProfile, itemName: string) {
  const name = safeText(itemName, 80);
  if (!name) return null;
  const hit = (t.savedMeals || []).find(
    (p) => p && Array.isArray(p.items) && p.items.length > 0 && p.title && (nameMatches(name, p.title) || nameMatches(p.title, name))
  );
  if (!hit) return null;
  return {
    code: 'SAVED_MEAL_AVAILABLE',
    saved_meal_id: hit.id,
    title: safeText(hit.title, 70),
    message:
      'The user has a saved meal with this name. If this is that meal, log_saved_meal records it with the user\'s own items and portions: ask the user, and if so remove this item (remove_food_item) and use log_saved_meal. Next time check search_food.saved_meals first.',
  };
}

/**
 * Soft steering after add_food_item with a free-text name: the name looks like SEVERAL foods merged into one item
 * ("עוף ואורז", "יוגורט + גרנולה", "טוסט, ביצה"), so their grams and values were summed by the agent. The item is
 * already added; the agent is told to keep every food as its own item. Never for a catalog item (its own name).
 */
export function mergedFoodsRoutingHint(itemName: string) {
  const name = safeText(itemName, 80);
  if (!name) return null;
  const looksMerged = /\s\+|\+\s|,|\s&\s|\sעם\s|\sו(?=[\u05D0-\u05EA]{3,})/.test(` ${name} `);
  if (!looksMerged) return null;
  return {
    code: 'SPLIT_FOODS',
    message:
      'This item name looks like several foods in one row. Every food must be its own item with its own grams, never a sum you computed: if the user gave amounts per food, remove this item (remove_food_item, after asking) and add each food separately (search_food + add_food_item), or send the full list to analyze_meal. A single product whose name contains "with" (e.g. a packaged yogurt with granola) is fine.',
  };
}

export async function addFoodItemForAgent(
  traineeId: string,
  input: AddFoodInput,
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const grams = Number(input.grams);
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day.slots)');
  if (!Number.isFinite(grams) || grams < 1 || grams > MAX_GRAMS_PER_ITEM) {
    return fail('INVALID_INPUT', `grams must be between 1 and ${MAX_GRAMS_PER_ITEM}`);
  }
  if (input.meal_time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meal_time)) {
    return fail('INVALID_INPUT', 'meal_time must be HH:MM');
  }
  let name: string;
  let per100: MacroTargets;
  let catalogId: string | undefined;
  let catalogItem: FoodCatalogItem | null = null;
  let unitLabel = 'גרם';
  let quantity = grams;
  if ((input.unit_name !== undefined || input.quantity !== undefined) && !input.catalog_id) {
    return fail('INVALID_INPUT', 'unit_name and quantity need catalog_id (a unit from search_food units[])');
  }
  if (input.catalog_id) {
    const cat = await resolveCatalog(input.catalog_id, traineeId);
    if (!cat || !cat.per100g) return fail('INVALID_INPUT', 'catalog_id was not found (use search_food)');
    // Same name as the app: the product name with its brand, unless the name already has it.
    const brand = getDisplayBrandForFood(cat);
    name = safeText(brand && !String(cat.name || '').includes(brand) ? `${cat.name} (${brand})` : cat.name, 80);
    per100 = { calories: cat.per100g.calories, protein: cat.per100g.protein, carbs: cat.per100g.carbs, fat: cat.per100g.fat };
    catalogId = cat.id;
    catalogItem = cat;
    if (input.unit_name !== undefined) {
      const wanted = safeText(input.unit_name, 60);
      const unit = (cat.units || []).find((u) => u && safeText(u.label, 60) === wanted && Number(u.grams) > 0);
      if (!unit) {
        const labels = (cat.units || []).slice(0, 8).map((u) => safeText(u.label, 30)).filter(Boolean);
        return fail('INVALID_INPUT', `unit_name "${wanted}" is not a unit of this product${labels.length ? `: use one of ${labels.join(', ')}` : ' (it has none): omit unit_name'}.`);
      }
      const q = input.quantity === undefined ? 1 : Number(input.quantity);
      if (!Number.isFinite(q) || q <= 0 || q > 50) return fail('INVALID_INPUT', 'quantity must be more than 0 and at most 50');
      const expected = Number(unit.grams) * q;
      // The unit is display only, so it must agree with grams (the macro source) or the meal would show one thing and count another.
      if (Math.abs(expected - grams) > Math.max(2, expected * 0.05)) {
        return fail('INVALID_INPUT', `${q} x "${wanted}" is ${Math.round(expected)} g, not ${grams} g. Send grams ${Math.round(expected)}, or fix the quantity.`);
      }
      quantity = q;
      unitLabel = q === 1 ? safeText(unit.label, 60) : `${q} × ${safeText(unit.label, 60)}`;
    } else if (input.quantity !== undefined) {
      return fail('INVALID_INPUT', 'quantity needs unit_name');
    }
  } else {
    name = safeText(input.name, 80);
    const p = input.per_100g;
    if (!name || !p) return fail('INVALID_INPUT', 'Give catalog_id, or name together with per_100g');
    per100 = { calories: Number(p.calories), protein: Number(p.protein), carbs: Number(p.carbs), fat: Number(p.fat) };
  }
  if (hasImpossibleValues(per100)) {
    return fail(
      'INVALID_INPUT',
      `per-100g values are impossible (${describeIssues(per100)}). Ask the user to check the nutrition label, or use catalog_id from search_food.`
    );
  }
  const valueWarning = plausibilityWarning(per100);
  const factor = grams / 100;
  const macros: MacroTargets = {
    calories: Math.round(per100.calories * factor),
    protein: r1(per100.protein * factor),
    carbs: r1(per100.carbs * factor),
    fat: r1(per100.fat * factor),
  };
  if (macros.calories > MAX_KCAL_PER_ITEM) return fail('INVALID_INPUT', `One item cannot exceed ${MAX_KCAL_PER_ITEM} kcal`);

  const viaBarcode = input.via_barcode === true && Boolean(catalogId);
  // Unit and barcode are part of the request only when sent, so keys stored before they existed still replay.
  const intoDishId = input.into_dish_item_id === undefined ? '' : safeText(input.into_dish_item_id, 80);
  if (input.into_dish_item_id !== undefined && !intoDishId) return fail('INVALID_INPUT', 'into_dish_item_id must be a dish id from get_day');
  const action = `mcp.add_food_item:${fingerprint([date, slotId, grams, catalogId ?? name, per100, input.meal_time ?? '', ...(unitLabel !== 'גרם' ? [unitLabel] : []), ...(viaBarcode ? ['bc'] : []), ...(intoDishId ? [`dish:${intoDishId}`] : [])])}`;
  const itemId = `mcp-${crypto.randomBytes(6).toString('hex')}`;
  const item: LoggedFoodItem = {
    id: itemId,
    name,
    unitLabel,
    quantity,
    grams,
    macros,
    per100g: per100,
    source: viaBarcode ? 'barcode' : catalogId ? 'catalog' : 'manual',
    ...(catalogId ? { matchedCatalogId: catalogId } : {}),
    inputConfidence: catalogId ? 'catalog' : 'reported',
    fromUserText: true,
  };

  const res = await agentWrite<{ date: string; meal_slot_id: string; item_id: string; added: ReturnType<typeof projectItem>; dish?: ReturnType<typeof projectItem>; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(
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
        item_id: '',
        added: projectItem({ ...item, id: '' }),
        slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
        day_consumed: dayTotalsAll(t.logs?.[date]),
        replayed: true,
      }),
      apply: (t) => {
        const day = t.logs?.[date] ?? emptyDay(t, date);
        const existing = day.meals?.[slotId];
        const { isOrphan } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType });
        if (isOrphan && !existing) return fail('UNKNOWN_SLOT', 'meal_slot_id is not a slot of this trainee on that date (see get_day.slots for the same date)');
        const prevItems = existing?.items || [];
        const stamped: LoggedFoodItem = { ...item, ...(input.meal_time ? { itemTime: input.meal_time } : {}) };
        let nextItems: LoggedFoodItem[];
        let dish: LoggedFoodItem | undefined;
        let cleared = false;
        if (intoDishId) {
          if (!existing) return fail('NOT_FOUND', 'No such meal (see get_day)');
          const target = prevItems.find((i) => i.id === intoDishId);
          const gate = coachEditGate({ traineeId, date, slotId, meal: existing, itemId: intoDishId, token: input.coach_edit_decision_token, tool: 'add_food_item', requestSummary: `add ${name} ${grams} g into the dish "${safeText(target?.name, 60)}"` });
          if ('block' in gate) return gate.block;
          cleared = gate.cleared;
          const added = addItemsToDish(prevItems, intoDishId, { newItems: [stamped] });
          if (!added.ok) return dishEditFail(added.error, added.id);
          if ((added.dish.components || []).length > MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This dish already has the maximum number of parts');
          nextItems = clampLoggedItems(added.items);
          dish = nextItems.find((i) => i.id === intoDishId);
        } else {
          if (prevItems.length >= MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This meal already has the maximum number of items');
          nextItems = clampLoggedItems([...prevItems, stamped]);
        }
        const { history } = appendMealHistoryEntry(existing, nextItems, {
          kind: dish ? 'manual_edit' : 'manual_add',
          actorId: t.id,
          actorName: t.name,
          actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
          summary: dish ? `נוסף למנה "${safeText(dish.name, 60)}" דרך סוכן AI: ${name} ${grams} גרם` : `נוסף דרך סוכן AI: ${name} ${grams} גרם`,
        });
        const changedMeal: LoggedMealEntry = { ...(existing ?? { mealSlotId: slotId, items: [], updatedAt: '' }), mealSlotId: slotId, items: nextItems, history, updatedAt: now.toISOString() };
        const meal = cleared ? acknowledgeCoachEdits(changedMeal, now.toISOString()) : changedMeal;
        const nextDay: DailyLog = { ...day, meals: { ...(day.meals || {}), [slotId]: meal } };
        const savedMealHint = dish ? null : savedMealRoutingHint(t, name) ?? (catalogId ? null : mergedFoodsRoutingHint(name));
        const nextT: TraineeProfile = { ...t, logs: { ...(t.logs || {}), [date]: nextDay } };
        return {
          next: cleared ? dismissCoachMealAlerts(nextT, date, slotId) : nextT,
          result: {
            ok: true,
            date,
            meal_slot_id: slotId,
            item_id: itemId,
            added: projectItem(stamped),
            ...(dish ? { dish: projectItem(dish) } : {}),
            slot_totals: totalsOf(nextItems),
            day_consumed: dayTotalsAll(nextDay),
            replayed: false,
            ...(valueWarning ? { value_warning: valueWarning } : {}),
            ...(savedMealHint ? { routing_hint: savedMealHint } : {}),
          },
        };
      },
    }
  );
  // Recent foods, like the app: catalog products only (not the user's own foods), and not on a replay.
  if (res.ok && !res.replayed && catalogItem && !String(catalogItem.id).startsWith('cfood')) {
    recordAgentFoodHistory(traineeId, catalogItem, unitLabel === 'גרם' ? `${grams} גרם` : unitLabel, grams, viaBarcode);
  }
  return res;
}

/**
 * Logs one of the trainee's saved meals (presets) into a meal, the way the app's "add saved meal" button does: a dish
 * preset with several items becomes one composite dish, a meal preset adds its items; every item gets fresh ids and keeps
 * `sourcePresetId`. `servings` scales the whole preset (0.25-5). A home pot (`recipeYieldGrams`) is logged as one plate
 * of `serving_grams` (required; `servings` refused), like the app's plate-weight prompt (src/lib/savedMealLog.ts).
 */
export async function logSavedMealForAgent(
  traineeId: string,
  input: { saved_meal_id: string; date?: string; meal_slot_id: string; servings?: number; serving_grams?: number; meal_time?: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const presetId = safeText(input.saved_meal_id, 60);
  if (!slotId || !presetId) return fail('INVALID_INPUT', 'saved_meal_id (from search_food.saved_meals) and meal_slot_id (from get_day.slots) are required');
  const servings = input.servings === undefined ? 1 : Number(input.servings);
  if (!Number.isFinite(servings) || servings < 0.25 || servings > 5) return fail('INVALID_INPUT', 'servings must be between 0.25 and 5');
  const servingGrams = input.serving_grams === undefined ? undefined : Number(input.serving_grams);
  if (servingGrams !== undefined && (!Number.isFinite(servingGrams) || servingGrams < 1 || servingGrams > MAX_ITEM_GRAMS)) {
    return fail('INVALID_INPUT', `serving_grams must be between 1 and ${MAX_ITEM_GRAMS}`);
  }
  if (input.meal_time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meal_time)) return fail('INVALID_INPUT', 'meal_time must be HH:MM');
  const action = `mcp.log_saved_meal:${fingerprint([date, slotId, presetId, servings, servingGrams ?? '', input.meal_time ?? ''])}`;
  return agentWrite<{ date: string; meal_slot_id: string; saved_meal_id: string; added: ReturnType<typeof projectItem>[]; slot_totals: MacroTargets; day_consumed: MacroTargets; photo_copied?: boolean; replayed: boolean }>(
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
        saved_meal_id: presetId,
        added: [],
        slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
        day_consumed: dayTotalsAll(t.logs?.[date]),
        replayed: true,
      }),
      apply: (t) => {
        const preset = (t.savedMeals || []).find((p) => p && p.id === presetId);
        if (!preset || !Array.isArray(preset.items) || preset.items.length === 0) return fail('NOT_FOUND', 'No such saved meal (use search_food and its saved_meals)');
        const day = t.logs?.[date] ?? emptyDay(t, date);
        const existing = day.meals?.[slotId];
        const { isOrphan } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType });
        if (isOrphan && !existing) return fail('UNKNOWN_SLOT', 'meal_slot_id is not a slot of this trainee on that date (see get_day.slots for the same date)');
        const built = buildItemsFromSavedMeal(preset, {
          idPrefix: 'mcp-pre',
          ...(input.servings !== undefined ? { servings } : {}),
          ...(servingGrams !== undefined ? { servingGrams } : {}),
        });
        if (!built.ok) {
          const yieldG = Math.round(Number(preset.recipeYieldGrams) || 0);
          const title = safeText(preset.title, 60);
          if (built.error === 'POT_NEEDS_SERVING_GRAMS') {
            return fail('POT_NEEDS_SERVING_GRAMS', `"${title}" is a home pot (whole cooked pot ${yieldG} g; its items are the raw ingredients of the whole pot). Ask the user how many grams were on the plate and pass serving_grams. Nothing was logged.`, { recipe_yield_grams: yieldG });
          }
          if (built.error === 'SERVINGS_NOT_FOR_POT') {
            return fail('INVALID_INPUT', `"${title}" is a home pot: log a plate with serving_grams (grams on the plate), not servings`);
          }
          if (built.error === 'SERVING_GRAMS_NOT_FOR_POT') {
            return fail('INVALID_INPUT', 'serving_grams is only for a home-pot saved meal (search_food shows recipe_yield_grams); use servings for this one');
          }
          return fail('NOT_FOUND', 'No such saved meal (use search_food and its saved_meals)');
        }
        const added = built.items.map((it) => ({ ...it, ...(input.meal_time ? { itemTime: input.meal_time } : {}) }) as LoggedFoodItem);
        const prevItems = existing?.items || [];
        if (prevItems.length + added.length > MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This meal would exceed the maximum number of items');
        const nextItems = clampLoggedItems([...prevItems, ...added]);
        const { history } = appendMealHistoryEntry(existing, nextItems, {
          kind: 'manual_add',
          actorId: t.id,
          actorName: t.name,
          actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
          summary:
            built.potPlateGrams !== undefined
              ? `${potPlateSummaryHe(safeText(preset.title, 60), built.potPlateGrams)} (דרך סוכן AI)`
              : `נוספה ארוחה שמורה דרך סוכן AI: ${safeText(preset.title, 60)}${servings !== 1 ? ` x${servings}` : ''}`,
        });
        // Like the app: the saved meal's photo goes to a meal that has none. Only a stored-media URL:
        // an old inline (data:) photo would copy base64 into the trainee row and cost FOT on every read.
        const presetPhoto = typeof preset.photoDataUrl === 'string' ? preset.photoDataUrl : '';
        const copyPhoto = Boolean(presetPhoto) && Boolean(extractMediaPathFromUrl(presetPhoto)) && resolveMealPhotos(existing).length === 0;
        const meal: LoggedMealEntry = {
          ...(existing ?? { mealSlotId: slotId, items: [], updatedAt: '' }),
          mealSlotId: slotId,
          items: nextItems,
          history,
          ...(copyPhoto ? { photoDataUrl: presetPhoto, photoDataUrls: [presetPhoto] } : {}),
          updatedAt: now.toISOString(),
        };
        const nextDay: DailyLog = { ...day, meals: { ...(day.meals || {}), [slotId]: meal } };
        const savedMeals = (t.savedMeals || []).map((p) => (p.id === preset.id ? { ...p, lastUsedAt: now.toISOString() } : p));
        return {
          next: { ...t, savedMeals, logs: { ...(t.logs || {}), [date]: nextDay } },
          result: {
            ok: true,
            date,
            meal_slot_id: slotId,
            saved_meal_id: preset.id,
            added: nextItems.slice(prevItems.length).map(projectItem),
            slot_totals: totalsOf(nextItems),
            day_consumed: dayTotalsAll(nextDay),
            ...(copyPhoto ? { photo_copied: true } : {}),
            replayed: false,
          },
        };
      },
    }
  );
}

export async function removeFoodItemForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; item_id: string; component_path?: string[]; idempotency_key: string; coach_edit_decision_token?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  const itemId = safeText(input.item_id, 80);
  if (!slotId || !itemId) return fail('INVALID_INPUT', 'meal_slot_id and item_id are required (see get_day)');
  // A dish has one level of parts (meal -> dish -> parts), so a path is one component id.
  const path = (input.component_path || []).map((x) => safeText(x, 80));
  if (path.length > 1 || path.some((x) => !x)) return fail('INVALID_INPUT', 'component_path is one component id of the dish item_id (dishes have one level of parts)');
  const componentId = path[0] || '';
  const action = `mcp.remove_food_item:${fingerprint(componentId ? [date, slotId, itemId, componentId] : [date, slotId, itemId])}`;
  return agentWrite<{ date: string; meal_slot_id: string; removed_item_id: string; dish_removed?: boolean; dish?: ProjectedDish; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(
    traineeId,
    ctx,
    now,
    {
      key: input.idempotency_key,
      action,
      date,
      replay: (t) => {
        const items = t.logs?.[date]?.meals?.[slotId]?.items || [];
        const dish = componentId ? items.find((i) => i.id === itemId) : undefined;
        return {
          ok: true,
          date,
          meal_slot_id: slotId,
          removed_item_id: componentId || itemId,
          ...(componentId ? { dish_removed: !dish } : {}),
          ...(dish ? { dish: projectDish(dish) } : {}),
          slot_totals: totalsOf(items),
          day_consumed: dayTotalsAll(t.logs?.[date]),
          replayed: true,
        };
      },
      apply: (t) => {
        const day = t.logs?.[date];
        const meal = day?.meals?.[slotId];
        const target = meal?.items?.find((i) => i.id === itemId);
        if (!day || !meal || !target) return fail('NOT_FOUND', 'No such item in that meal (see get_day)');
        const comp = componentId ? (target.components || []).find((c) => c.id === componentId) : undefined;
        if (componentId && !comp) return dishEditFail(target.components?.length ? 'NOT_FOUND' : 'NOT_A_DISH', componentId);
        const what = comp ? `"${safeText(comp.name, 60)}" from the dish "${safeText(target.name, 60)}"` : `"${safeText(target.name, 60)}"`;
        const gate = coachEditGate({ traineeId, date, slotId, meal, itemId, token: input.coach_edit_decision_token, tool: 'remove_food_item', requestSummary: `remove ${what} (${Math.round(Number((comp || target).grams) || 0)} g)` });
        if ('block' in gate) return gate.block;
        let nextItems = meal.items.filter((i) => i.id !== itemId);
        let dishRemoved: boolean | undefined;
        let dishAfter: LoggedFoodItem | undefined;
        if (comp) {
          const res = removeComponentFromDish(meal.items, itemId, componentId);
          if (!res.ok) return dishEditFail(res.error, res.id);
          nextItems = clampLoggedItems(res.items);
          dishRemoved = res.dishRemoved;
          dishAfter = nextItems.find((i) => i.id === itemId);
        }
        const { history } = appendMealHistoryEntry(meal, nextItems, {
          kind: comp && !dishRemoved ? 'manual_edit' : 'manual_remove',
          actorId: t.id,
          actorName: t.name,
          actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
          summary: comp
            ? `הוסר מהמנה "${safeText(target.name, 60)}" דרך סוכן AI: ${safeText(comp.name, 60)}`
            : `הוסר דרך סוכן AI: ${safeText(target.name, 60)}`,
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
            removed_item_id: comp ? componentId : itemId,
            ...(dishRemoved !== undefined ? { dish_removed: dishRemoved } : {}),
            ...(dishAfter ? { dish: projectDish(dishAfter) } : {}),
            slot_totals: totalsOf(nextItems),
            day_consumed: dayTotalsAll(nextDay),
            replayed: false,
          },
        };
      },
    }
  );
}

export interface LogMetricsInput {
  date?: string;
  idempotency_key: string;
  weight_kg?: number;
  sleep_hours?: number;
  workout?: { completed: boolean; type?: string; duration_minutes?: number };
}

export async function logMetricsForAgent(
  traineeId: string,
  input: LogMetricsInput,
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const { weight_kg: w, sleep_hours: sl, workout } = input;
  if (w === undefined && sl === undefined && workout === undefined) {
    return fail('INVALID_INPUT', 'Give at least one of weight_kg, sleep_hours, workout');
  }
  if (w !== undefined && !(Number.isFinite(w) && w >= 25 && w <= 300)) return fail('INVALID_INPUT', 'weight_kg must be between 25 and 300');
  if (sl !== undefined && !(Number.isFinite(sl) && sl >= 0 && sl <= 24)) return fail('INVALID_INPUT', 'sleep_hours must be between 0 and 24');
  if (workout !== undefined) {
    if (typeof workout.completed !== 'boolean') return fail('INVALID_INPUT', 'workout.completed must be true or false');
    if (workout.duration_minutes !== undefined && !(Number.isFinite(workout.duration_minutes) && workout.duration_minutes >= 1 && workout.duration_minutes <= 600)) {
      return fail('INVALID_INPUT', 'workout.duration_minutes must be between 1 and 600');
    }
  }
  const action = `mcp.log_metrics:${fingerprint([date, w ?? null, sl ?? null, workout ?? null])}`;
  type R = { date: string; weight_kg: number | null; sleep_hours: number | null; workout: { completed: boolean; type: string | null; duration_minutes: number | null } | null; replayed: boolean };
  const view = (d: DailyLog | undefined, replayed: boolean, tt?: TraineeProfile): R => ({
    date,
    weight_kg: tt ? weightOfDate(tt, date, d) : d?.weightKg ?? null,
    sleep_hours: d?.sleepHours ?? null,
    workout: d?.workoutLog
      ? { completed: Boolean(d.workoutLog.completed), type: safeText(d.workoutLog.workoutType, 60) || null, duration_minutes: d.workoutLog.durationMinutes ?? null }
      : null,
    replayed,
  });
  return agentWrite<R>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => ({ ok: true, ...view(t.logs?.[date], true, t) }),
    apply: (t) => {
      if (w !== undefined && !isMetricScheduledForDate(t, 'weight', date)) {
        // The coach schedules weigh-ins; the app hides the weight field on other days.
        return fail('NOT_OPEN', `Weight is not open for this trainee on ${date}: the coach schedules weigh-ins (get_body_overview.open_for_date shows the open dates). Tell the user; do not retry with log_body, it has the same rule.`);
      }
      const day = t.logs?.[date] ?? emptyDay(t, date);
      const nextDay: DailyLog = { ...day };
      if (w !== undefined) nextDay.weightKg = Math.round(w * 10) / 10;
      if (sl !== undefined) nextDay.sleepHours = Math.round(sl * 10) / 10;
      if (workout !== undefined) {
        let type = safeText(workout.type, 60);
        if (type) {
          // Same list the trainee's UI offers (coach's workoutTypes, or the app default when empty).
          const canonical = matchWorkoutType(t, type);
          if (!canonical) {
            const list = allowedWorkoutTypes(t);
            return fail('INVALID_INPUT', `workout.type "${type}" is not one of this trainee's workout types: ${list.map((x) => safeText(x, 40)).join(', ')}. Use one of them, or omit type.`);
          }
          type = safeText(canonical, 60);
        }
        nextDay.workoutLog = stampWorkoutLog(t, day.workoutLog, {
          completed: workout.completed,
          ...(type ? { workoutType: type } : {}),
          ...(workout.duration_minutes ? { durationMinutes: Math.round(workout.duration_minutes) } : {}),
        });
      }
      // Same as the app: a done workout makes it a workout day when the coach splits workout/rest targets.
      // Never switches back to rest on its own (the app does not either).
      if (workout?.completed === true && t.enableWorkoutRestSplit) nextDay.dayType = 'workout';
      // Weight goes where the app keeps it (weigh-in history + current weight), like log_body.
      const weighIn = w !== undefined ? applyWeighIn(t.weightHistory || [], t.currentWeight, date, Math.round(w * 10) / 10) : null;
      const next: TraineeProfile = { ...t, ...(weighIn || {}), logs: { ...(t.logs || {}), [date]: nextDay } };
      return { next, result: { ok: true, ...view(nextDay, false, next) } };
    },
  });
}

export interface SetDayTypeInput {
  date?: string;
  day_type: DayType;
  idempotency_key: string;
}

/** Same as the app's day-type switch. Only meaningful when the coach splits workout/rest targets. */
export async function setDayTypeForAgent(
  traineeId: string,
  input: SetDayTypeInput,
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const date = input.date ?? israelDateKey(now);
  const dayType = input.day_type;
  if (dayType !== 'workout' && dayType !== 'rest') return fail('INVALID_INPUT', "day_type must be 'workout' or 'rest'");
  const action = `mcp.set_day_type:${fingerprint([date, dayType])}`;
  const view = (t: TraineeProfile, replayed: boolean) => {
    const tpl = getActiveTraineeTemplate(t, t.logs?.[date]?.dayType ?? 'workout', date);
    const sum = (k: 'calories' | 'protein' | 'carbs' | 'fat') => tpl.meals.reduce((a, s) => a + (Number(s.targets?.[k]) || 0), 0);
    return {
      ok: true as const,
      date,
      day_type: t.logs?.[date]?.dayType ?? 'workout',
      daily_targets: { calories: Math.round(sum('calories')), protein: r1(sum('protein')), carbs: r1(sum('carbs')), fat: r1(sum('fat')) },
      replayed,
    };
  };
  type R = ReturnType<typeof view>;
  return agentWrite<R>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    date,
    replay: (t) => view(t, true),
    apply: (t) => {
      if (!t.enableWorkoutRestSplit) {
        return fail('NOT_OPEN', 'This trainee has one set of targets for every day (the coach did not split workout/rest days), so the day type changes nothing. Tell the user; do not retry.');
      }
      const day = t.logs?.[date] ?? emptyDay(t, date);
      const next: TraineeProfile = { ...t, logs: { ...(t.logs || {}), [date]: { ...day, dayType } } };
      return { next, result: view(next, false) };
    },
  });
}
