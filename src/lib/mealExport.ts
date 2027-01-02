/**
 * Meal export: pure, isomorphic logic (no server imports) shared by the export routes and the client.
 *
 * FOT discipline: everything heavy (HTML report, prompts) is generated in the browser from the compact
 * JSON produced here. The server only ships compact JSON, in per-trainee, per-N-day chunks.
 *
 * Timestamps (verified against the code, see docs/WORKFLOWS.md "Meal export"):
 *  - `userTime`      = LoggedMealEntry.mealTime — HH:MM the user picked. Can be backfilled / wrong.
 *  - `firstEventAt`  = oldest MealHistoryEntry.timestamp still kept (history is capped at 45 events, so
 *                      for heavily edited meals this is NOT the original creation time).
 *  - `lastUpdatedAt` = LoggedMealEntry.updatedAt — last write, including coach edits.
 *  Nothing is guaranteed to be the real eating time.
 */
import type {
  DailyLog,
  LoggedFoodItem,
  LoggedMealEntry,
  MacroTargets,
  MealHistoryEntry,
  NutritionTemplate,
  TraineeProfile,
  UserRole,
} from '@/types/nutrition';
import { displayAmountLabel } from '@/lib/compositeDishes';
import { cardioTotalsForLogs, formatCardioSummary, getWeeklyCardioMinutesTarget } from '@/lib/cardio';
import { getEffectiveMealChat } from '@/lib/mealChat';
import { resolveMealPhotos } from '@/lib/mealHistory';
import { displayWorkoutLabel } from '@/lib/workoutTypes';
import { traineePlanForDate } from '@/lib/targetHistory';

// ---------------------------------------------------------------- limits
/** Max days a single request may cover (trainee-days per response). */
export const EXPORT_MAX_DAYS_PER_REQUEST = 31;
/** Max days in one whole export (the client splits it into chunks). */
export const EXPORT_MAX_TOTAL_DAYS = 186;
/** Max trainees in one admin export (the client sends one request per trainee). */
export const EXPORT_MAX_TRAINEES = 40;
/** Hard cap for one response body, before compression (bytes). Above this the API answers 413. */
export const EXPORT_MAX_RESPONSE_BYTES = 1_500_000;
/** Max items kept per meal / max components per item, as a guard against corrupt rows. */
export const EXPORT_MAX_ITEMS_PER_MEAL = 60;

export const EXPORT_TIME_DISCLAIMER_HE =
  'שימו לב: שעות הארוחות עשויות להיות לא מדויקות. מתאמנים מתעדים לעיתים באיחור או בדיעבד ובוחרים שעה ידנית. ' +
  'שעת המשתמש היא מה שנבחר בארוחה, וחותמות הזמן של המערכת (תיעוד ראשון / עדכון אחרון) משקפות מתי נשמר הרישום ולא בהכרח מתי נאכל.';

export const EXPORT_TIME_FIELD_HELP = {
  userTime: 'שעה שהמשתמש בחר בארוחה (HH:MM). עלולה להיות שגויה או מדיעבד.',
  firstEventAt: 'חותמת הזמן של האירוע העתיק ביותר בהיסטוריית הארוחה (היסטוריה מוגבלת ל-45 אירועים).',
  lastUpdatedAt: 'מועד השמירה האחרון של הארוחה, כולל עריכות מאמן.',
} as const;

// ---------------------------------------------------------------- types
export type MealExportMode = 'coach' | 'admin';

export interface ExportItem {
  name: string;
  unit: string;
  qty: number;
  grams: number;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  /** FoodEntrySource: ai-photo | ai-text | catalog | barcode | manual */
  source: string;
  confidence?: string;
  itemTime?: string;
  catalogId?: string;
  /** Sub-ingredients (already included in the parent's macros — never add them again). */
  components?: ExportItem[];
}

export interface ExportMacros {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface ExportAiSnapshot {
  /** Items as saved by the last AI event (post-grounding), from history[].itemsSnapshot. */
  savedByAi?: ExportItem[];
  savedByAiTotals?: ExportMacros;
  /** Kind of the last AI event (ai_analyze | ai_adjust | ai_clarify | ai_failed | coach_ai). */
  lastAiEventKind?: string;
  lastAiEventAt?: string;
  engine?: string;
  mode?: string;
  prompt?: string;
  errorMsg?: string;
  errorStage?: string;
  /** True when the final items differ from what the AI saved (the user/coach edited after). */
  editedAfterAi?: boolean;
  /** Raw trace (admin + includeAiTrace only). Only the last 250 traces exist in the DB. */
  trace?: ExportAiTrace;
}

export interface ExportAiTrace {
  traceId: string;
  createdAt: string;
  model?: string;
  mode?: string;
  promptText?: string;
  parsedItems?: ExportItem[];
  rawResponseSummary?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export type SuspicionFlagCode =
  | 'NO_ITEMS'
  | 'ZERO_KCAL'
  | 'ABSURD_KCAL_MEAL'
  | 'KCAL_MACRO_MISMATCH'
  | 'ITEM_KCAL_MACRO_MISMATCH'
  | 'ABSURD_GRAMS'
  | 'ZERO_GRAMS'
  | 'KCAL_DENSITY_HIGH'
  | 'NEGATIVE_VALUE'
  | 'ITEM_MISSING_NAME'
  | 'AI_ITEMS_EDITED'
  | 'AI_FAILED';

export interface SuspicionFlag {
  code: SuspicionFlagCode;
  detail: string;
  itemName?: string;
}

export interface ExportMealChatMessage {
  at: string;
  role: UserRole;
  author?: string;
  text: string;
}

export interface ExportMeal {
  slotId: string;
  slotName: string;
  /** User-picked time (HH:MM). See header comment: may be inaccurate. */
  userTime?: string;
  firstEventAt?: string;
  lastUpdatedAt?: string;
  items: ExportItem[];
  totals: ExportMacros;
  photoCount?: number;
  /** Coach-facing only; dropped in anonymized exports. */
  coachFeedback?: string;
  /** Coach-facing / unified meal conversation; dropped in anonymized exports (no images exported). */
  chatMessages?: ExportMealChatMessage[];
  ai?: ExportAiSnapshot;
  flags?: SuspicionFlag[];
}

export interface ExportDay {
  date: string;
  dayType: string;
  targets?: ExportMacros;
  totals: ExportMacros;
  waterCups?: number;
  waterGoal?: number;
  weightKg?: number;
  steps?: number;
  sleepHours?: number;
  workout?: { completed: boolean; type?: string; minutes?: number };
  cardio?: { completed: boolean; mode?: string; minutes?: number; km?: number; summary?: string };
  isObservationDay?: boolean;
  meals: ExportMeal[];
}

export interface ExportTraineeInfo {
  /** Real id for identified exports, stable pseudonym (T-xxxxxx) for anonymized ones. */
  ref: string;
  anonymized: boolean;
  name?: string;
  email?: string;
  phone?: string;
  goal?: string;
  currentWeightKg?: number;
  targetWeightKg?: number;
  tolerancePercent?: number;
  gender?: string;
  age?: number;
  heightCm?: number;
  activityLevel?: string;
  dietaryPreferences?: string[];
  dislikedOrAllergies?: string[];
  activityTargets?: {
    weeklyWorkouts?: number;
    weeklyCardio?: number;
    weeklyCardioMinutes?: number;
    dailySleepHours?: number;
    dailySteps?: number;
  };
  templates?: {
    workout?: { name: string; meals: Array<{ name: string; timeHint?: string; targets: ExportMacros }> };
    rest?: { name: string; meals: Array<{ name: string; timeHint?: string; targets: ExportMacros }> };
  };
  /** Coach notes injected into the AI prompt (identified exports, coach mode only). */
  coachAiNotes?: string;
}

export interface MealExportChunk {
  schema: 'spot-meal-export/1';
  mode: MealExportMode;
  generatedAt: string;
  range: { from: string; to: string };
  trainee: ExportTraineeInfo;
  /** Present on the first chunk only (clients merge chunks). */
  weighIns?: Array<{ date: string; weightKg: number }>;
  weeklyCheckIns?: Array<{
    date: string;
    weightKg: number;
    energy: number;
    hunger: number;
    sleep: number;
    note?: string;
  }>;
  measurements?: Array<Record<string, number | string | undefined>>;
  days: ExportDay[];
  timeDisclaimer: string;
  timeFields: typeof EXPORT_TIME_FIELD_HELP;
  fieldNotes: {
    micronutrients: string;
    anonymization: string;
    aiRaw?: string;
  };
}

// ---------------------------------------------------------------- date logic
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function toUtcMs(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

export function addDaysIso(iso: string, days: number): string {
  return new Date(toUtcMs(iso) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Inclusive number of days between two ISO dates. */
export function inclusiveDayCount(from: string, to: string): number {
  return Math.round((toUtcMs(to) - toUtcMs(from)) / 86_400_000) + 1;
}

export type RangeValidation =
  | { ok: true; from: string; to: string; days: number }
  | { ok: false; code: 'INVALID_DATE' | 'RANGE_REVERSED' | 'RANGE_TOO_LONG'; messageHe: string };

export function validateExportRange(
  from: unknown,
  to: unknown,
  maxDays: number
): RangeValidation {
  if (!isIsoDate(from) || !isIsoDate(to)) {
    return { ok: false, code: 'INVALID_DATE', messageHe: 'תאריכים לא תקינים (נדרש פורמט YYYY-MM-DD)' };
  }
  if (from > to) {
    return { ok: false, code: 'RANGE_REVERSED', messageHe: 'תאריך ההתחלה מאוחר מתאריך הסיום' };
  }
  const days = inclusiveDayCount(from, to);
  if (days > maxDays) {
    return {
      ok: false,
      code: 'RANGE_TOO_LONG',
      messageHe: `טווח התאריכים ארוך מדי (מקסימום ${maxDays} ימים)`,
    };
  }
  return { ok: true, from, to, days };
}

/** Splits [from, to] into consecutive inclusive chunks of at most `chunkDays` days. */
export function splitRangeIntoChunks(
  from: string,
  to: string,
  chunkDays = EXPORT_MAX_DAYS_PER_REQUEST
): Array<{ from: string; to: string }> {
  const size = Math.max(1, Math.floor(chunkDays));
  const out: Array<{ from: string; to: string }> = [];
  let cursor = from;
  while (cursor <= to) {
    const end = addDaysIso(cursor, size - 1);
    out.push({ from: cursor, to: end < to ? end : to });
    cursor = addDaysIso(end, 1);
  }
  return out;
}

// ---------------------------------------------------------------- numbers
const r1 = (n: number): number => Math.round((Number.isFinite(n) ? n : 0) * 10) / 10;
const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
/** Like num() but accepts numeric strings ("4"); anything else (markup, empty, missing) becomes 0. */
const numLoose = (n: unknown): number => {
  if (n === null || n === undefined || n === '') return 0;
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
};

function sumMacros(items: Array<{ kcal: number; protein: number; carbs: number; fat: number }>): ExportMacros {
  const t = { kcal: 0, protein: 0, carbs: 0, fat: 0 };
  for (const i of items) {
    t.kcal += i.kcal;
    t.protein += i.protein;
    t.carbs += i.carbs;
    t.fat += i.fat;
  }
  return { kcal: Math.round(t.kcal), protein: r1(t.protein), carbs: r1(t.carbs), fat: r1(t.fat) };
}

export function macrosFromTargets(m?: MacroTargets): ExportMacros | undefined {
  if (!m) return undefined;
  return { kcal: Math.round(num(m.calories)), protein: r1(num(m.protein)), carbs: r1(num(m.carbs)), fat: r1(num(m.fat)) };
}

// ---------------------------------------------------------------- item/meal mapping
export function toExportItem(item: LoggedFoodItem, depth = 0): ExportItem {
  const out: ExportItem = {
    name: String(item.name ?? '').slice(0, 120),
    // A bare gram unit stays as is: `qty` is its number. Any other label is the whole amount text.
    unit: (item.unitLabel === 'גרם' ? item.unitLabel : displayAmountLabel(item)).slice(0, 40),
    qty: r1(num(item.quantity)),
    grams: r1(num(item.grams)),
    kcal: Math.round(num(item.macros?.calories)),
    protein: r1(num(item.macros?.protein)),
    carbs: r1(num(item.macros?.carbs)),
    fat: r1(num(item.macros?.fat)),
    source: String(item.source ?? 'manual'),
  };
  if (item.inputConfidence) out.confidence = item.inputConfidence;
  if (item.itemTime) out.itemTime = item.itemTime;
  if (item.matchedCatalogId) out.catalogId = String(item.matchedCatalogId).slice(0, 80);
  if (depth < 2 && Array.isArray(item.components) && item.components.length > 0) {
    out.components = item.components.slice(0, EXPORT_MAX_ITEMS_PER_MEAL).map((c) => toExportItem(c, depth + 1));
  }
  return out;
}

function toExportItems(items: LoggedFoodItem[] | undefined): ExportItem[] {
  return (Array.isArray(items) ? items : []).slice(0, EXPORT_MAX_ITEMS_PER_MEAL).map((i) => toExportItem(i));
}

const AI_EVENT_KINDS = new Set(['ai_analyze', 'ai_adjust', 'ai_clarify', 'coach_ai']);

function itemsFingerprint(items: ExportItem[]): string {
  return items
    .map((i) => `${i.name}|${i.grams}|${i.kcal}|${i.protein}|${i.carbs}|${i.fat}`)
    .sort()
    .join(';');
}

/** Oldest kept history timestamp (history is stored newest first, but do not rely on the order). */
export function firstHistoryTimestamp(history: MealHistoryEntry[] | undefined): string | undefined {
  if (!Array.isArray(history) || history.length === 0) return undefined;
  let min: string | undefined;
  for (const h of history) {
    if (typeof h?.timestamp === 'string' && h.timestamp && (!min || h.timestamp < min)) min = h.timestamp;
  }
  return min;
}

export function buildAiSnapshot(meal: LoggedMealEntry, finalItems: ExportItem[]): ExportAiSnapshot | undefined {
  const history = Array.isArray(meal.history) ? meal.history : [];
  const aiEvents = history
    .filter((h) => h && (AI_EVENT_KINDS.has(h.kind) || h.kind === 'ai_failed'))
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  if (aiEvents.length === 0) return undefined;
  const lastOk = aiEvents.find((h) => h.kind !== 'ai_failed' && Array.isArray(h.itemsSnapshot));
  const last = aiEvents[0];
  const snap: ExportAiSnapshot = {
    lastAiEventKind: last.kind,
    lastAiEventAt: last.timestamp,
  };
  const detail = (lastOk ?? last).aiDetail;
  if (detail) {
    if (detail.engine) snap.engine = detail.engine;
    if (detail.mode) snap.mode = detail.mode;
    if (detail.prompt) snap.prompt = String(detail.prompt).slice(0, 1500);
  }
  const failedDetail = aiEvents.find((h) => h.kind === 'ai_failed')?.aiDetail;
  if (failedDetail?.errorMsg) snap.errorMsg = String(failedDetail.errorMsg).slice(0, 300);
  if (failedDetail?.errorStage) snap.errorStage = failedDetail.errorStage;
  if (lastOk?.itemsSnapshot) {
    const saved = toExportItems(lastOk.itemsSnapshot);
    snap.savedByAi = saved;
    snap.savedByAiTotals = sumMacros(saved);
    snap.editedAfterAi = itemsFingerprint(saved) !== itemsFingerprint(finalItems);
  }
  return snap;
}

export interface BuildExportOptions {
  mode: MealExportMode;
  anonymize: boolean;
  /** Admin: include AI saved-snapshot vs final comparison and suspicion flags. */
  includeAi: boolean;
  /** Admin: include a persisted AI trace per meal when one is provided. */
  traceLookup?: (date: string, slotId: string) => ExportAiTrace | undefined;
  /** Stable pseudonym generator (server-side, keyed). Required when anonymize = true. */
  pseudonym?: (traineeId: string) => string;
  nowIso?: string;
}

function templateTotals(t: NutritionTemplate | undefined): ExportMacros | undefined {
  if (!t || !Array.isArray(t.meals) || t.meals.length === 0) return undefined;
  const sum = { calories: 0, protein: 0, carbs: 0, fat: 0 };
  for (const m of t.meals) {
    sum.calories += num(m?.targets?.calories);
    sum.protein += num(m?.targets?.protein);
    sum.carbs += num(m?.targets?.carbs);
    sum.fat += num(m?.targets?.fat);
  }
  return macrosFromTargets(sum);
}

function slotNameOf(t: NutritionTemplate | undefined, slotId: string): string | undefined {
  return t?.meals?.find((m) => m.id === slotId)?.name;
}

export function buildMealExportChunk(
  trainee: TraineeProfile,
  from: string,
  to: string,
  opts: BuildExportOptions,
  isFirstChunk = true
): MealExportChunk {
  const splitEnabled = Boolean(trainee.enableWorkoutRestSplit);

  // `plan`: the trainee's plan as it was on that day (target history, GAPS H54)
  const slotNameFallback = (plan: TraineeProfile, slotId: string, dayType: string): string => {
    const planSplit = Boolean(plan.enableWorkoutRestSplit);
    const useRestPrimary = planSplit && dayType === 'rest';
    const primary = useRestPrimary ? plan.restTemplate : plan.workoutTemplate;
    const inPrimary = slotNameOf(primary, slotId);
    if (inPrimary) return inPrimary;
    if (planSplit) {
      const other = useRestPrimary ? plan.workoutTemplate : plan.restTemplate;
      const inOther = slotNameOf(other, slotId);
      if (inOther) return inOther;
    }
    if (plan !== trainee) return slotNameFallback(trainee, slotId, dayType);
    return slotId;
  };

  const days: ExportDay[] = [];
  const logs = trainee.logs || {};
  for (const date of Object.keys(logs).sort()) {
    if (date < from || date > to) continue;
    const log: DailyLog = logs[date];
    if (!log) continue;
    const dayType = log.dayType === 'rest' ? 'rest' : 'workout';
    const dayPlan = traineePlanForDate(trainee, date);
    const meals: ExportMeal[] = [];
    for (const [slotId, meal] of Object.entries(log.meals || {})) {
      if (!meal) continue;
      const items = toExportItems(meal.items);
      if (items.length === 0 && !(meal.history && meal.history.length > 0)) continue;
      const em: ExportMeal = {
        slotId,
        slotName: slotNameFallback(dayPlan, slotId, dayType),
        items,
        totals: sumMacros(items),
      };
      if (meal.mealTime) em.userTime = meal.mealTime;
      const first = firstHistoryTimestamp(meal.history);
      if (first) em.firstEventAt = first;
      if (meal.updatedAt) em.lastUpdatedAt = meal.updatedAt;
      const photos = Array.isArray(meal.photoDataUrls)
        ? resolveMealPhotos(meal).length
        : (meal.photoMetas?.length ?? 0) || (meal.photoDataUrl ? 1 : 0);
      if (photos > 0) em.photoCount = photos; // count only: never the image itself
      if (meal.coachFeedback && !opts.anonymize) em.coachFeedback = String(meal.coachFeedback).slice(0, 600);
      if (!opts.anonymize) {
        const activeChat = getEffectiveMealChat(meal, { date, trainee })
          .filter((msg) => !msg.deleted && (msg.text.trim().length > 0 || (msg.photoUrls?.length ?? 0) > 0))
          .slice(-30);
        if (activeChat.length > 0) {
          em.chatMessages = activeChat.map((msg) => {
            const text = msg.text.trim()
              ? String(msg.text).slice(0, 600)
              : `[${msg.photoUrls?.length ?? 0} תמונות מצורפות]`;
            return {
              at: msg.createdAt,
              role: msg.senderRole,
              ...(msg.senderName ? { author: String(msg.senderName).slice(0, 60) } : {}),
              text,
            };
          });
          if (!em.coachFeedback) {
            const lastCoachMsg = [...activeChat].reverse().find((m) => m.senderRole !== 'trainee' && m.text.trim().length > 0);
            if (lastCoachMsg) em.coachFeedback = String(lastCoachMsg.text).slice(0, 600);
          }
        }
      }
      if (opts.includeAi) {
        const ai = buildAiSnapshot(meal, items);
        if (ai) em.ai = ai;
        const trace = opts.traceLookup?.(date, slotId);
        if (trace) {
          em.ai = { ...(em.ai ?? {}), trace };
        }
        const flags = computeMealSuspicionFlags(em);
        if (flags.length > 0) em.flags = flags;
      }
      meals.push(em);
    }
    const t =
      dayPlan.enableWorkoutRestSplit && dayType === 'rest'
        ? dayPlan.restTemplate || dayPlan.workoutTemplate
        : dayPlan.workoutTemplate;
    const day: ExportDay = {
      date,
      dayType,
      targets: templateTotals(t),
      totals: sumMacros(meals.map((m) => m.totals)),
      meals,
    };
    if (log.waterCups !== undefined) {
      day.waterCups = log.waterCups;
      day.waterGoal = log.waterGoal;
    }
    if (typeof log.weightKg === 'number') day.weightKg = log.weightKg;
    if (typeof log.steps === 'number') day.steps = log.steps;
    if (typeof log.sleepHours === 'number') day.sleepHours = log.sleepHours;
    if (log.workoutLog) {
      day.workout = {
        completed: Boolean(log.workoutLog.completed),
        type: displayWorkoutLabel(trainee, log.workoutLog),
        minutes: log.workoutLog.durationMinutes,
      };
    }
    if (log.cardioLog) {
      const cardioKm = cardioTotalsForLogs({ d: { cardioLog: log.cardioLog } }, ['d']).km;
      const cardioSummary = formatCardioSummary(log.cardioLog);
      day.cardio = {
        completed: Boolean(log.cardioLog.completed),
        mode: log.cardioLog.mode,
        minutes: log.cardioLog.durationMinutes,
        ...(cardioKm > 0 ? { km: cardioKm } : {}),
        ...(cardioSummary ? { summary: cardioSummary } : {}),
      };
    }
    if (log.isObservationDay) day.isObservationDay = true;
    if (meals.length > 0 || day.weightKg !== undefined || day.steps !== undefined || day.workout || day.cardio) {
      days.push(day);
    }
  }

  const ob = trainee.onboarding;
  const info: ExportTraineeInfo = {
    ref: opts.anonymize ? (opts.pseudonym ? opts.pseudonym(trainee.id) : 'T-anon') : trainee.id,
    anonymized: opts.anonymize,
    goal: trainee.goal || undefined,
    currentWeightKg: trainee.currentWeight,
    targetWeightKg: trainee.targetWeight,
    tolerancePercent: trainee.tolerancePercent,
    gender: ob?.gender,
    age: ob?.age,
    heightCm: ob?.heightCm,
    activityLevel: ob?.activityLevel,
    dietaryPreferences: ob?.dietaryPreferences?.length ? ob.dietaryPreferences : undefined,
    dislikedOrAllergies: ob?.dislikedOrAllergies?.length ? ob.dislikedOrAllergies : undefined,
    activityTargets: trainee.activityTargets
      ? {
          weeklyWorkouts: trainee.activityTargets.weeklyWorkoutsTarget,
          weeklyCardio: trainee.activityTargets.weeklyCardioTarget,
          weeklyCardioMinutes: getWeeklyCardioMinutesTarget(trainee.activityTargets),
          dailySleepHours: trainee.activityTargets.dailySleepTargetHours,
          dailySteps: trainee.activityTargets.dailyStepsTarget,
        }
      : undefined,
  };
  if (!opts.anonymize) {
    info.name = trainee.name;
    info.email = trainee.email;
    info.phone = trainee.phone;
    if (opts.mode === 'coach' && trainee.coachAiNotes) info.coachAiNotes = String(trainee.coachAiNotes).slice(0, 1000);
  }
  const tpl = (t: NutritionTemplate | undefined) =>
    t && Array.isArray(t.meals)
      ? {
          name: t.name,
          meals: t.meals.map((m) => ({
            name: m.name,
            timeHint: m.timeHint,
            targets: macrosFromTargets(m.targets) as ExportMacros,
          })),
        }
      : undefined;
  info.templates = splitEnabled
    ? { workout: tpl(trainee.workoutTemplate), rest: tpl(trainee.restTemplate) }
    : { workout: tpl(trainee.workoutTemplate) };

  const chunk: MealExportChunk = {
    schema: 'spot-meal-export/1',
    mode: opts.mode,
    generatedAt: opts.nowIso ?? new Date().toISOString(),
    range: { from, to },
    trainee: info,
    days,
    timeDisclaimer: EXPORT_TIME_DISCLAIMER_HE,
    timeFields: EXPORT_TIME_FIELD_HELP,
    fieldNotes: {
      micronutrients:
        'המערכת שומרת רק קלוריות, חלבון, פחמימות ושומן לכל פריט. אין נתוני סיבים, סוכר, נתרן או מיקרו-נוטריינטים.',
      anonymization: opts.anonymize
        ? 'הייצוא אנונימי: ללא שם, אימייל וטלפון; מזהה פסאודונימי קבוע לכל מתאמן. טקסט חופשי (למשל תיאור ארוחה שהמתאמן כתב) עלול עדיין לכלול פרטים מזהים.'
        : 'הייצוא כולל פרטים מזהים.',
    },
  };
  if (opts.includeAi) {
    chunk.fieldNotes.aiRaw =
      'savedByAi = הפריטים כפי שה-AI שמר (לאחר הצמדה לקטלוג) מתוך היסטוריית הארוחה; editedAfterAi = הערכים הסופיים שונים. ' +
      'פלט גולמי של המודל (trace) קיים רק עבור 250 העקבות האחרונות ורק אם התבקש.';
  }
  if (isFirstChunk) {
    chunk.weighIns = (Array.isArray(trainee.weightHistory) ? trainee.weightHistory : [])
      .filter((w) => w && typeof w.date === 'string' && w.date >= from && w.date <= to)
      .map((w) => ({ date: w.date, weightKg: num(w.weight) }));
    chunk.weeklyCheckIns = (Array.isArray(trainee.weeklyCheckIns) ? trainee.weeklyCheckIns : [])
      .filter((c) => c && c.date >= from && c.date <= to)
      .map((c) => ({
        date: c.date,
        weightKg: numLoose(c.weightKg),
        energy: numLoose(c.energyLevel),
        hunger: numLoose(c.hungerLevel),
        sleep: numLoose(c.sleepQuality),
        note: opts.anonymize ? undefined : c.note,
      }));
    chunk.measurements = (Array.isArray(trainee.measurementsHistory) ? trainee.measurementsHistory : [])
      .filter((m) => m && m.date >= from && m.date <= to)
      .map((m) => ({ ...m }));
  }
  return chunk;
}

/** Merges consecutive chunks of the same trainee (client side). Weigh-ins etc. live on the first chunk. */
export function mergeExportChunks(chunks: MealExportChunk[]): MealExportChunk {
  if (chunks.length === 0) throw new Error('mergeExportChunks: no chunks');
  const sorted = [...chunks].sort((a, b) => a.range.from.localeCompare(b.range.from));
  const first = sorted[0];
  const seen = new Set<string>();
  const days: ExportDay[] = [];
  for (const c of sorted) {
    for (const d of c.days) {
      if (seen.has(d.date)) continue;
      seen.add(d.date);
      days.push(d);
    }
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  return {
    ...first,
    range: { from: first.range.from, to: sorted[sorted.length - 1].range.to },
    days,
  };
}

// ---------------------------------------------------------------- suspicion flags
export const SUSPICION_THRESHOLDS = {
  /** |kcal - (4P+4C+9F)| allowed as max(abs, rel * reported kcal). */
  macroMismatchAbsKcal: 60,
  macroMismatchRel: 0.2,
  /** Items below this kcal are not judged for macro mismatch (rounding noise). */
  macroMismatchMinKcal: 40,
  absurdMealKcal: 2500,
  absurdItemGrams: 1500,
  /** Pure fat is ~9 kcal/g; above this a non-oil/non-liquid item is not physically plausible. */
  maxKcalPerGram: 9.5,
} as const;

export function macroKcal(p: number, c: number, f: number): number {
  return 4 * p + 4 * c + 9 * f;
}

export function computeMealSuspicionFlags(meal: ExportMeal): SuspicionFlag[] {
  const T = SUSPICION_THRESHOLDS;
  const flags: SuspicionFlag[] = [];
  if (meal.items.length === 0) {
    flags.push({ code: 'NO_ITEMS', detail: 'ארוחה ללא פריטים' });
  }
  if (meal.ai?.lastAiEventKind === 'ai_failed') {
    flags.push({ code: 'AI_FAILED', detail: meal.ai.errorMsg || 'אירוע ה-AI האחרון נכשל' });
  }
  if (meal.ai?.editedAfterAi) {
    flags.push({ code: 'AI_ITEMS_EDITED', detail: 'הערכים הסופיים שונים ממה שה-AI שמר' });
  }
  if (meal.items.length > 0 && meal.totals.kcal <= 0) {
    flags.push({ code: 'ZERO_KCAL', detail: 'סה"כ קלוריות 0 עם פריטים בארוחה' });
  }
  if (meal.totals.kcal > T.absurdMealKcal) {
    flags.push({ code: 'ABSURD_KCAL_MEAL', detail: `${meal.totals.kcal} קק"ל בארוחה אחת` });
  }
  const mealKcalFromMacros = macroKcal(meal.totals.protein, meal.totals.carbs, meal.totals.fat);
  if (
    meal.totals.kcal >= T.macroMismatchMinKcal &&
    Math.abs(meal.totals.kcal - mealKcalFromMacros) >
      Math.max(T.macroMismatchAbsKcal, T.macroMismatchRel * meal.totals.kcal)
  ) {
    flags.push({
      code: 'KCAL_MACRO_MISMATCH',
      detail: `קלוריות ${meal.totals.kcal} לעומת ${Math.round(mealKcalFromMacros)} לפי 4/4/9`,
    });
  }
  const checkItem = (item: ExportItem) => {
    const n = item.name || '(ללא שם)';
    if (!item.name.trim()) flags.push({ code: 'ITEM_MISSING_NAME', detail: 'פריט ללא שם' });
    if (item.kcal < 0 || item.protein < 0 || item.carbs < 0 || item.fat < 0 || item.grams < 0) {
      flags.push({ code: 'NEGATIVE_VALUE', detail: 'ערך שלילי', itemName: n });
    }
    if (item.grams > T.absurdItemGrams) {
      flags.push({ code: 'ABSURD_GRAMS', detail: `${item.grams} גרם`, itemName: n });
    }
    if (item.grams === 0 && item.kcal > 0) {
      flags.push({ code: 'ZERO_GRAMS', detail: `0 גרם עם ${item.kcal} קק"ל`, itemName: n });
    }
    if (item.grams > 0 && item.kcal / item.grams > T.maxKcalPerGram) {
      flags.push({
        code: 'KCAL_DENSITY_HIGH',
        detail: `${r1(item.kcal / item.grams)} קק"ל לגרם (מעל המקסימום הפיזי ~9)`,
        itemName: n,
      });
    }
    const fromMacros = macroKcal(item.protein, item.carbs, item.fat);
    if (
      item.kcal >= T.macroMismatchMinKcal &&
      Math.abs(item.kcal - fromMacros) > Math.max(T.macroMismatchAbsKcal, T.macroMismatchRel * item.kcal)
    ) {
      flags.push({
        code: 'ITEM_KCAL_MACRO_MISMATCH',
        detail: `קלוריות ${item.kcal} לעומת ${Math.round(fromMacros)} לפי 4/4/9`,
        itemName: n,
      });
    }
  };
  for (const it of meal.items) checkItem(it); // components are already inside the parent; not judged twice
  return flags;
}

// ---------------------------------------------------------------- anonymization
/** Pure helper (hash injected by the server so this file stays isomorphic). */
export function makePseudonym(hexDigest: string): string {
  return `T-${hexDigest.slice(0, 8)}`;
}

// ---------------------------------------------------------------- size guard
export function utf8ByteLength(s: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
  return Buffer.byteLength(s, 'utf8');
}

export function exceedsResponseCap(serialized: string, cap = EXPORT_MAX_RESPONSE_BYTES): boolean {
  return utf8ByteLength(serialized) > cap;
}
