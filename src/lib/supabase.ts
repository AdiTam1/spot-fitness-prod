import { sanitizeTargetHistory } from '@/lib/targetHistory';
import { defaultActivityTargets } from '@/lib/activityDefaults';
import { runInBackground } from './backgroundWork';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { serializeSyncTimestampRows } from '@/lib/traineeSanitize';
import { barcodeManufacturerPrefix, gtinCandidates } from '@/lib/barcode';
import type { TraineeAccessLookupResult } from '@/lib/traineeAccess';
import {
  AccountStatus,
  AppReleasePolicy,
  AppUpdatePushHistoryEntry,
  BodyMeasurementEntry,
  CoachOnboardingData,
  CoachProfile,
  CoachPushSubscriptionSettings,
  CustomFoodItem,
  FoodCatalogItem,
  FoodCatalogSourceId,
  FoodUnit,
  NutritionTemplate,
  PendingAiMealJob,
  QuickContextChip,
  SavedMealPreset,
  ScraperCheckpointSummary,
  ScraperDiagnosticsState,
  ScraperSuiteReport,
  SqlFoodCatalogStats,
  TraineeActivityTargets,
  TraineeCoachMealAlert,
  TraineeCustomUnit,
  TraineeGroup,
  TraineeOnboardingData,
  TraineeProfile,
  TraineeServingTool,
  UserClientVersionInfo,
  UserFoodHistoryItem,
  WeeklyCheckInEntry,
} from '@/types/nutrition';
import {
  escapeSqlLikePattern,
  isValidMacroSet,
  normalizeFoodKey,
  normalizeFoodSearchQuery,
  roundMacros,
} from '@/lib/scrapers/helpers';
import {
  computeFoodCatalogContentHash,
  computeSourceImageHashClient,
  ExistingCatalogCompareEntry,
  normalizeHttpImageUrl,
} from '@/lib/scrapers/catalogHash';
import {
  canonicalizeBrandName,
  extractRealBrandFromProduct,
  getBrandSearchTerms,
} from '@/lib/foodBrands';
import {
  buildFoodEmbeddingDocumentText,
  embedFoodDocumentsBatchDetailed,
  embedSingleSearchQuery,
  FOOD_EMBEDDING_DIMS,
  formatVectorLiteral,
} from '@/lib/foodSemanticEngine';
import { normalizeSemanticQueryText } from '@/lib/foodSynonyms';
import { DEFAULT_TEMPLATES } from '@/data/israeliFoodCatalog';
import { normalizeTemplateFallback } from '@/lib/mealSlots';

const cleanEnv = (v?: string) =>
  (v || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n]+/g, '')
    .trim();

function normalizeSupabaseBaseUrl(raw?: string): string {
  const cleaned = cleanEnv(raw);
  if (!cleaned) return '';
  const withProto = /^https?:\/\//i.test(cleaned)
    ? cleaned
    : `https://${cleaned}`;
  try {
    const parsed = new URL(withProto);
    if (
      parsed.hostname.endsWith('.supabase.co') ||
      parsed.hostname.endsWith('.supabase.in')
    ) {
      return parsed.origin;
    }
    const strippedPath = parsed.pathname
      .replace(/\/(rest|auth|storage|realtime)\/v1.*$/i, '')
      .replace(/\/+$/, '');
    return `${parsed.origin}${strippedPath}`;
  } catch {
    return cleaned
      .replace(/\/(rest|auth|storage|realtime)\/v1.*$/i, '')
      .replace(/\/+$/, '');
  }
}

const supabaseUrl = normalizeSupabaseBaseUrl(
  process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
);
// Server access must use the service-role key. The anon key is a public credential
// (RLS denies it on sensitive tables), so it is only a fallback outside production.
const supabaseKey = cleanEnv(
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
    (process.env.NODE_ENV === 'production'
      ? ''
      : process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)
);

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
      // חיוני ב-Next.js 14: מונע משכבת ה-Data Cache לשמור תשובות GET ישנות מ-Supabase
      global: {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          fetch(input, {
            ...init,
            cache: 'no-store',
          }),
      },
    })
  : null;

/**
 * Compare-and-swap replacement of a stored password value (legacy -> scrypt).
 * Matches on the old value so a concurrent password change is never overwritten.
 */
export async function replacePasswordHashInSupabase(
  table: 'coaches' | 'trainees',
  id: string,
  oldStored: string,
  newHash: string
): Promise<void> {
  if (!supabase || !id || !oldStored || !newHash) return;
  const { error } = await supabase
    .from(table)
    .update({ password: newHash })
    .eq('id', id)
    .eq('password', oldStored);
  if (error) throw new Error(error.message);
}

function mapRowToCoach(row: Record<string, unknown>): CoachProfile {
  const name = String(row.name || 'מאמן');
  const onboarding =
    row.onboarding &&
    typeof row.onboarding === 'object' &&
    Object.keys(row.onboarding as object).length > 0
      ? (row.onboarding as CoachOnboardingData)
      : undefined;

  return {
    id: String(row.id),
    email: String(row.email || ''),
    password: String(row.password || ''),
    name,
    avatar: String(row.avatar || name.charAt(0) || 'מ'),
    phone: String(row.phone || ''),
    inviteCode: String(row.invite_code || ''),
    status: row.status === 'paused' ? 'paused' : 'active',
    sessionVersion:
      typeof row.session_version === 'number' && Number.isFinite(row.session_version)
        ? row.session_version
        : undefined,
    lastSeenAt: typeof row.last_seen_at === 'string' ? row.last_seen_at : undefined,
    onboarding,
  };
}

function mapRowToGroup(row: Record<string, unknown>): TraineeGroup {
  return {
    id: String(row.id),
    name: String(row.name || 'קבוצה'),
    color: String(row.color || '#d67d09'),
    ownerCoachId: String(row.owner_coach_id || 'coach-admin'),
    customQuickChips: Array.isArray(row.custom_quick_chips)
      ? (row.custom_quick_chips as QuickContextChip[])
      : undefined,
  };
}

function mapRowToNutritionTemplate(
  row: Record<string, unknown>
): NutritionTemplate | null {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || '').trim();
  if (!id || id.toLowerCase().startsWith('__spot_system_')) return null;
  const ownerCoachId =
    typeof row.owner_coach_id === 'string' && row.owner_coach_id.trim()
      ? row.owner_coach_id.trim()
      : 'coach-admin';
  return normalizeTemplateFallback({
    id,
    name:
      typeof row.name === 'string' && row.name.trim()
        ? row.name.trim()
        : 'תפריט תזונה',
    description: typeof row.description === 'string' ? row.description : '',
    dayType: row.day_type === 'rest' ? 'rest' : 'workout',
    tolerancePercent: row.tolerance_percent,
    ownerCoachId,
    meals: Array.isArray(row.meals) ? row.meals : [],
    ...(typeof row.updated_at === 'string' && row.updated_at.trim()
      ? { updatedAt: row.updated_at.trim() }
      : {}),
  });
}

interface EmbeddedTraineeMeta {
  onboarding?: TraineeOnboardingData;
  activityTargets?: TraineeActivityTargets;
  enableWorkoutRestSplit?: boolean;
  coachAiNotes?: string;
  aiLearnedPreferences?: string[];
  showLearnedPreferencesInRecommendations?: boolean;
  weeklyCheckIns?: WeeklyCheckInEntry[];
  measurementsHistory?: BodyMeasurementEntry[];
  observationDates?: string[];
  blockedDates?: string[];
  restrictToObservationDaysWhenTodayIsObservation?: boolean;
  countObservationInStats?: boolean;
  activeDateRange?: TraineeProfile['activeDateRange'];
  targetHistory?: unknown;
  metricsSchedule?: TraineeProfile['metricsSchedule'];
  mealCardShortcuts?: TraineeProfile['mealCardShortcuts'];
  savedMeals?: SavedMealPreset[];
  customServingTools?: TraineeServingTool[];
  customFoodUnits?: TraineeCustomUnit[];
  customFoods?: CustomFoodItem[];
  recentContextChips?: QuickContextChip[];
  recentLabelProducts?: string[];
  coachMealAlerts?: TraineeCoachMealAlert[];
  pendingAiJobs?: PendingAiMealJob[];
  fcmTokens?: TraineeProfile['fcmTokens'];
  webPushSubscriptions?: TraineeProfile['webPushSubscriptions'];
  pushPreferences?: TraineeProfile['pushPreferences'];
  lastForegroundState?: TraineeProfile['lastForegroundState'];
  pushHistory?: TraineeProfile['pushHistory'];
  primaryCoachId?: string;
  sharedCoachIds?: string[];
  groupId?: string | null;
  sessionVersion?: number;
  lastSeenAt?: string;
  recentIdempotencyKeys?: TraineeProfile['recentIdempotencyKeys'];
  recentMcpIdempotencyKeys?: TraineeProfile['recentMcpIdempotencyKeys'];
  agentTokens?: TraineeProfile['agentTokens'];
  agentAccessDisabled?: boolean;
  agentUploads?: TraineeProfile['agentUploads'];
}

export function mapRowToTrainee(row: Record<string, unknown>): TraineeProfile {
  const name = String(row.name || 'מתאמן');
  const rawLogs =
    row.logs && typeof row.logs === 'object'
      ? { ...(row.logs as Record<string, unknown>) }
      : {};

  const embeddedMeta = (rawLogs.__profile_meta || {}) as EmbeddedTraineeMeta;
  delete rawLogs.__profile_meta;

  const onboarding =
    row.onboarding &&
    typeof row.onboarding === 'object' &&
    Object.keys(row.onboarding as object).length > 0
      ? (row.onboarding as TraineeOnboardingData)
      : embeddedMeta.onboarding;

  const measurementsHistory = Array.isArray(embeddedMeta.measurementsHistory)
    ? embeddedMeta.measurementsHistory
    : Array.isArray(row.measurements_history)
    ? (row.measurements_history as BodyMeasurementEntry[])
    : [];

  const observationDates = Array.isArray(embeddedMeta.observationDates)
    ? embeddedMeta.observationDates
    : Array.isArray(row.observation_dates)
    ? (row.observation_dates as string[])
    : [];

  const blockedDates = Array.isArray(embeddedMeta.blockedDates)
    ? embeddedMeta.blockedDates
    : Array.isArray(row.blocked_dates)
    ? (row.blocked_dates as string[])
    : [];

  const restrictToObservationDaysWhenTodayIsObservation =
    'restrictToObservationDaysWhenTodayIsObservation' in embeddedMeta
      ? Boolean(embeddedMeta.restrictToObservationDaysWhenTodayIsObservation)
      : Boolean(row.restrict_to_obs_on_obs_days);

  const countObservationInStats =
    'countObservationInStats' in embeddedMeta
      ? Boolean(embeddedMeta.countObservationInStats)
      : Boolean(row.count_observation_in_stats);

  const rowActivityTargets =
    row.activity_targets &&
    typeof row.activity_targets === 'object' &&
    Object.keys(row.activity_targets as object).length > 0
      ? (row.activity_targets as TraineeActivityTargets)
      : undefined;

  const defaultTargets: TraineeActivityTargets = defaultActivityTargets();

  const activityTargets: TraineeActivityTargets = {
    ...defaultTargets,
    ...(embeddedMeta.activityTargets || rowActivityTargets || {}),
    dailyStepsTarget:
      embeddedMeta.activityTargets?.dailyStepsTarget ??
      rowActivityTargets?.dailyStepsTarget ??
      8000,
  };

  return {
    id: String(row.id),
    email: String(row.email || ''),
    password: String(row.password || ''),
    status: (row.status as AccountStatus) || 'active',
    name,
    avatar: String(row.avatar || name.charAt(0) || 'מ'),
    phone: String(row.phone || ''),
    goal: String(row.goal || ''),
    currentWeight: Number(row.current_weight) || 75,
    targetWeight: Number(row.target_weight) || 70,
    tolerancePercent: Number(row.tolerance_percent) || 10,
    primaryCoachId: String(
      embeddedMeta.primaryCoachId || row.primary_coach_id || 'coach-admin'
    ),
    sharedCoachIds: Array.isArray(embeddedMeta.sharedCoachIds)
      ? embeddedMeta.sharedCoachIds
      : Array.isArray(row.shared_coach_ids)
      ? (row.shared_coach_ids as string[])
      : [],
    groupId:
      'groupId' in embeddedMeta
        ? embeddedMeta.groupId || undefined
        : row.group_id
        ? String(row.group_id)
        : undefined,
    workoutTemplate: normalizeTemplateFallback(
      row.workout_template,
      DEFAULT_TEMPLATES[0]
    ),
    restTemplate: normalizeTemplateFallback(
      row.rest_template,
      normalizeTemplateFallback(
        row.workout_template,
        DEFAULT_TEMPLATES[1] || DEFAULT_TEMPLATES[0]
      )
    ),
    favoriteFoodIds: Array.isArray(row.favorite_food_ids)
      ? (row.favorite_food_ids as string[])
      : [],
    weightHistory: Array.isArray(row.weight_history)
      ? (row.weight_history as { date: string; weight: number }[])
      : [],
    measurementsHistory,
    onboarding,
    activityTargets,
    enableWorkoutRestSplit:
      'enableWorkoutRestSplit' in embeddedMeta
        ? Boolean(embeddedMeta.enableWorkoutRestSplit)
        : Boolean(row.enable_workout_rest_split),
    coachAiNotes:
      'coachAiNotes' in embeddedMeta
        ? embeddedMeta.coachAiNotes || ''
        : String(row.coach_ai_notes || ''),
    aiLearnedPreferences: Array.isArray(embeddedMeta.aiLearnedPreferences)
      ? embeddedMeta.aiLearnedPreferences
      : Array.isArray(row.ai_learned_preferences)
      ? (row.ai_learned_preferences as string[])
      : [],
    showLearnedPreferencesInRecommendations: Boolean(
      embeddedMeta.showLearnedPreferencesInRecommendations
    ),
    weeklyCheckIns: Array.isArray(embeddedMeta.weeklyCheckIns)
      ? embeddedMeta.weeklyCheckIns
      : Array.isArray(row.weekly_check_ins)
      ? (row.weekly_check_ins as WeeklyCheckInEntry[])
      : [],
    observationDates,
    blockedDates,
    restrictToObservationDaysWhenTodayIsObservation,
    countObservationInStats,
    activeDateRange: embeddedMeta.activeDateRange,
    ...(Array.isArray(embeddedMeta.targetHistory) && embeddedMeta.targetHistory.length > 0
      ? { targetHistory: sanitizeTargetHistory(embeddedMeta.targetHistory) }
      : {}),
    metricsSchedule: embeddedMeta.metricsSchedule,
    mealCardShortcuts: Array.isArray(embeddedMeta.mealCardShortcuts)
      ? embeddedMeta.mealCardShortcuts
      : undefined,
    savedMeals: Array.isArray(embeddedMeta.savedMeals)
      ? embeddedMeta.savedMeals
      : Array.isArray(row.saved_meals)
      ? (row.saved_meals as SavedMealPreset[])
      : [],
    customServingTools: Array.isArray(embeddedMeta.customServingTools)
      ? embeddedMeta.customServingTools
      : Array.isArray(row.custom_serving_tools)
      ? (row.custom_serving_tools as TraineeServingTool[])
      : [],
    customFoodUnits: Array.isArray(embeddedMeta.customFoodUnits)
      ? embeddedMeta.customFoodUnits
      : Array.isArray(row.custom_food_units)
      ? (row.custom_food_units as TraineeCustomUnit[])
      : [],
    customFoods: Array.isArray(embeddedMeta.customFoods)
      ? (embeddedMeta.customFoods as CustomFoodItem[])
      : [],
    recentContextChips: Array.isArray(embeddedMeta.recentContextChips)
      ? embeddedMeta.recentContextChips
      : Array.isArray(row.recent_context_chips)
      ? (row.recent_context_chips as QuickContextChip[])
      : [],
    recentLabelProducts: Array.isArray(embeddedMeta.recentLabelProducts)
      ? embeddedMeta.recentLabelProducts
      : [],
    coachMealAlerts: Array.isArray(embeddedMeta.coachMealAlerts)
      ? embeddedMeta.coachMealAlerts
      : [],
    pendingAiJobs: Array.isArray(embeddedMeta.pendingAiJobs)
      ? embeddedMeta.pendingAiJobs
      : Array.isArray(row.pending_ai_jobs)
      ? (row.pending_ai_jobs as PendingAiMealJob[])
      : [],
    fcmTokens: Array.isArray(embeddedMeta.fcmTokens)
      ? embeddedMeta.fcmTokens
      : [],
    webPushSubscriptions: Array.isArray(embeddedMeta.webPushSubscriptions)
      ? embeddedMeta.webPushSubscriptions
      : [],
    pushPreferences: embeddedMeta.pushPreferences || {
      aiMealReady: true,
      coachMessages: true,
    },
    lastForegroundState: embeddedMeta.lastForegroundState,
    pushHistory: Array.isArray(embeddedMeta.pushHistory)
      ? embeddedMeta.pushHistory
      : [],
    logs: rawLogs as TraineeProfile['logs'],
    recentIdempotencyKeys: Array.isArray(embeddedMeta.recentIdempotencyKeys)
      ? embeddedMeta.recentIdempotencyKeys
      : [],
    recentMcpIdempotencyKeys: Array.isArray(embeddedMeta.recentMcpIdempotencyKeys)
      ? embeddedMeta.recentMcpIdempotencyKeys
      : [],
    agentTokens: Array.isArray(embeddedMeta.agentTokens) ? embeddedMeta.agentTokens : [],
    agentAccessDisabled: embeddedMeta.agentAccessDisabled === true,
    agentUploads: Array.isArray(embeddedMeta.agentUploads) ? embeddedMeta.agentUploads : [],
    sessionVersion: Math.max(
      1,
      Number(row.session_version) || 1,
      Number(embeddedMeta.sessionVersion) || 1
    ),
    lastSeenAt:
      typeof row.last_seen_at === 'string' &&
      (!embeddedMeta.lastSeenAt ||
        Date.parse(row.last_seen_at) >= Date.parse(embeddedMeta.lastSeenAt))
        ? row.last_seen_at
        : embeddedMeta.lastSeenAt,
  };
}

const SYSTEM_META_TEMPLATE_ID = '__spot_system_coaches_and_groups__';
const SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID = '__spot_system_client_versions__';
const SCRAPER_META_TEMPLATE_ID = '__spot_system_food_scrapers_meta__';
const SCRAPER_CATALOG_TEMPLATE_ID = '__spot_system_food_scrapers_catalog__';
const SCRAPER_SKIPPED_DIAGNOSTICS_TEMPLATE_ID = '__spot_system_food_scrapers_diagnostics__';

type SbErrorLike = {
  message?: string;
  code?: string;
  details?: string;
  hint?: string;
} | null;

function formatSupabaseError(table: string, error: SbErrorLike): string {
  if (!error) return '';
  const code = error.code ? `[${error.code}] ` : '';
  const hint = error.hint ? ` (${error.hint})` : '';
  return `${table}: ${code}${error.message || 'Unknown error'}${hint}`;
}

export function diagnoseSupabaseError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('pgrst125') ||
    lower.includes('invalid path specified')
  ) {
    return `כתובת ה-SUPABASE_URL בשרת אינה תקינה (כוללת נתיב עודף כמו /rest/v1 — יש להגדיר רק https://<project-ref>.supabase.co). (${rawMessage})`;
  }
  if (lower.includes('row-level security') || lower.includes('42501')) {
    return `חסימת הרשאות במסד הנתונים (RLS): יש להריץ את פקודות ה-POLICY מתוך supabase/schema.sql ב-SQL Editor של Supabase, או להגדיר SUPABASE_SERVICE_ROLE_KEY בהגדרות Vercel. (${rawMessage})`;
  }
  if (
    lower.includes('invalid api key') ||
    lower.includes('jwt') ||
    lower.includes('permission denied')
  ) {
    return `מפתח ה-Supabase שמוגדר בשרת אינו תקין או חסר הרשאות כתיבה — בדוק את SUPABASE_URL ו-SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY ב-Vercel. (${rawMessage})`;
  }
  if (
    lower.includes('column') ||
    lower.includes('pgrst204') ||
    lower.includes('42703') ||
    lower.includes('schema cache')
  ) {
    return `מבנה הטבלאות ב-Supabase אינו מעודכן — יש להריץ את supabase/schema.sql המלא ב-SQL Editor. (${rawMessage})`;
  }
  if (lower.includes('duplicate key') || lower.includes('23505')) {
    return `ערך כפול במאגר (אימייל או קוד הזמנה כבר קיימים במסד הנתונים). (${rawMessage})`;
  }
  if (lower.includes('fetch failed') || lower.includes('enotfound')) {
    return `כשל בחיבור הרשת ל-Supabase — בדוק את SUPABASE_URL בהגדרות השרת. (${rawMessage})`;
  }
  return `שגיאה בשמירת נתונים מול Supabase: ${rawMessage}`;
}

let metaWriteQueue: Promise<unknown> = Promise.resolve();

interface TraineeBatchErrorLike {
  message?: string;
  code?: string;
  details?: string;
  hint?: string;
}

/**
 * טוען שורות מתאמנים לפי מזהים באצוות קטנות כדי למנוע [57014] statement timeout
 * בטבלת trainees עם עמודות logs/TOAST כבדות.
 */
async function loadTraineesByIdsBatchedFromSupabase(ids: string[]): Promise<{
  data: Record<string, unknown>[];
  error: TraineeBatchErrorLike | null;
}> {
  if (!supabase || ids.length === 0) {
    return { data: [], error: null };
  }

  const BATCH_SIZE = 3;
  const CONCURRENCY = 2;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    chunks.push(ids.slice(i, i + BATCH_SIZE));
  }

  const rows: Record<string, unknown>[] = [];
  let firstError: TraineeBatchErrorLike | null = null;

  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const windowChunks = chunks.slice(i, i + CONCURRENCY);
    const windowResults = await Promise.all(
      windowChunks.map(async (chunk) => {
        const res = await supabase!
          .from('trainees')
          .select('*')
          .in('id', chunk);
        if (!res.error && Array.isArray(res.data)) {
          return {
            rows: res.data as Record<string, unknown>[],
            error: null as TraineeBatchErrorLike | null,
          };
        }
        // Fallback: שורה-אחר-שורה באצווה שנכשלה כדי שמתאמן כבד אחד לא יפיל את השכנים
        const recovered: Record<string, unknown>[] = [];
        let chunkErr: TraineeBatchErrorLike | null = res.error;
        for (const singleId of chunk) {
          const singleRes = await supabase!
            .from('trainees')
            .select('*')
            .eq('id', singleId)
            .maybeSingle();
          if (!singleRes.error && singleRes.data) {
            recovered.push(singleRes.data as Record<string, unknown>);
          } else if (singleRes.error && !chunkErr) {
            chunkErr = singleRes.error;
          }
        }
        return {
          rows: recovered,
          error: recovered.length === chunk.length ? null : chunkErr,
        };
      })
    );

    for (const r of windowResults) {
      rows.push(...r.rows);
      if (r.error && !firstError) {
        firstError = r.error;
      }
    }
  }

  return { data: rows, error: firstError };
}

async function loadAllTraineesRowsBatchedFromSupabase(): Promise<{
  data: Record<string, unknown>[];
  error: TraineeBatchErrorLike | null;
}> {
  if (!supabase) return { data: [], error: null };

  const idRes = await supabase.from('trainees').select('id');
  if (idRes.error) {
    return { data: [], error: idRes.error };
  }

  const ids = (Array.isArray(idRes.data) ? idRes.data : [])
    .map((r) => String((r as { id?: unknown }).id || '').trim())
    .filter(Boolean);

  return loadTraineesByIdsBatchedFromSupabase(ids);
}

async function loadCoachTraineesRowsBatchedFromSupabase(
  coachId: string
): Promise<{
  data: Record<string, unknown>[];
  error: TraineeBatchErrorLike | null;
}> {
  if (!supabase || !coachId) return { data: [], error: null };

  const { data, error } = await supabase
    .from('trainees')
    .select('id, primary_coach_id, shared_coach_ids');

  if (error) {
    if (isMissingColumnOrSchemaError(error)) {
      return loadAllTraineesRowsBatchedFromSupabase();
    }
    return { data: [], error };
  }

  const ids = (Array.isArray(data) ? data : [])
    .filter((r) => {
      const primary = String(
        (r as { primary_coach_id?: unknown }).primary_coach_id || 'coach-admin'
      );
      const rawShared = (r as { shared_coach_ids?: unknown }).shared_coach_ids;
      const shared = Array.isArray(rawShared) ? rawShared : [];
      return primary === coachId || shared.includes(coachId);
    })
    .map((r) => String((r as { id?: unknown }).id || '').trim())
    .filter(Boolean);

  return loadTraineesByIdsBatchedFromSupabase(ids);
}

/** One roster row without its content: enough to tell whether a client already holds this version of it. */
export interface RosterTraineeIndexRow {
  id: string;
  /** Changes with every write to the row (the CAS column); a `last_seen_at` touch does not change it. */
  version: string;
  lastSeenAt?: string;
}

/** The light index of the roster (no logs, no JSON blobs but the share list). Null = could not be read. */
export async function loadRosterTraineeIndexFromSupabase(coachId?: string): Promise<RosterTraineeIndexRow[] | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('trainees')
    .select('id, updated_at, last_seen_at, primary_coach_id, shared_coach_ids')
    .order('id');
  if (error || !Array.isArray(data)) return null;
  const out: RosterTraineeIndexRow[] = [];
  for (const r of data as Record<string, unknown>[]) {
    const id = String(r.id || '').trim();
    if (!id) continue;
    if (typeof r.updated_at !== 'string' || !r.updated_at) return null;
    if (coachId) {
      const shared = Array.isArray(r.shared_coach_ids) ? r.shared_coach_ids : [];
      if (String(r.primary_coach_id || 'coach-admin') !== coachId && !shared.includes(coachId)) continue;
    }
    out.push({
      id,
      version: r.updated_at,
      ...(typeof r.last_seen_at === 'string' ? { lastSeenAt: r.last_seen_at } : {}),
    });
  }
  return out;
}

let rosterRowsRpcMissingUntil = 0;

/** Roster rows through `get_trainees_roster_rows` (old log days stay in the database); whole rows where it fails. */
async function loadWindowedTraineeRowsFromSupabase(
  ids: string[],
  logsFrom: string
): Promise<{ data: Record<string, unknown>[]; error: TraineeBatchErrorLike | null }> {
  if (!supabase || ids.length === 0) return { data: [], error: null };
  if (Date.now() < rosterRowsRpcMissingUntil) return loadTraineesByIdsBatchedFromSupabase(ids);
  const BATCH_SIZE = 6;
  const CONCURRENCY = 2;
  const rows: Record<string, unknown>[] = [];
  let firstError: TraineeBatchErrorLike | null = null;
  const loadChunk = async (chunk: string[]) => {
    const { data, error } = await supabase!.rpc('get_trainees_roster_rows', { p_ids: chunk, p_from: logsFrom });
    if (!error && Array.isArray(data)) return { data: data as Record<string, unknown>[], error: null };
    // migration not applied yet: do not ask again for every batch of every poll
    if (error?.code === 'PGRST202' || error?.code === '42883') rosterRowsRpcMissingUntil = Date.now() + 5 * 60_000;
    return loadTraineesByIdsBatchedFromSupabase(chunk);
  };
  for (let i = 0; i < ids.length; i += BATCH_SIZE * CONCURRENCY) {
    const chunks: string[][] = [];
    for (let c = 0; c < CONCURRENCY; c++) {
      const chunk = ids.slice(i + c * BATCH_SIZE, i + (c + 1) * BATCH_SIZE);
      if (chunk.length > 0) chunks.push(chunk);
    }
    for (const r of await Promise.all(chunks.map(loadChunk))) {
      rows.push(...r.data);
      firstError = firstError || r.error;
    }
  }
  return { data: rows, error: firstError };
}

/** Rows of the given trainees, each with the version it was read at; `logsFrom` leaves old log days out. */
export async function loadRosterTraineesByIdsFromSupabase(
  ids: string[],
  logsFrom?: string
): Promise<{ rows: { trainee: TraineeProfile; version: string }[]; error?: string }> {
  const res = logsFrom
    ? await loadWindowedTraineeRowsFromSupabase(ids, logsFrom)
    : await loadTraineesByIdsBatchedFromSupabase(ids);
  return {
    rows: res.data.map((r) => ({ trainee: mapRowToTrainee(r), version: String(r.updated_at || '') })),
    ...(res.error ? { error: formatSupabaseError('trainees', res.error) } : {}),
  };
}

export interface TraineeLoginCandidate {
  id: string;
  email: string;
  password: string;
  status: AccountStatus;
  name: string;
  sessionVersion: number;
}

export interface TraineeLoginLookupResult {
  candidate: TraineeLoginCandidate | null;
  dbUnavailable?: boolean;
  dbError?: string;
}

/**
 * שליפה ממוקדת ומהירה לכניסת מתאמן לפי אימייל בלבד — ללא עמודת logs וללא סריקת כל הטבלה.
 */
export async function findTraineeLoginCandidateInSupabase(
  cleanEmail: string
): Promise<TraineeLoginLookupResult> {
  if (!supabase) return { candidate: null };
  const targetEmail = cleanEmail.trim().toLowerCase();
  if (!targetEmail) return { candidate: null };

  try {
    const fastRes = await supabase
      .from('trainees')
      .select('id, email, password, status, name, session_version')
      .ilike('email', targetEmail)
      .limit(25);

    if (!fastRes.error) {
      const matched = (Array.isArray(fastRes.data) ? fastRes.data : []).find(
        (r) =>
          String((r as { email?: unknown }).email || '')
            .trim()
            .toLowerCase() === targetEmail
      ) as Record<string, unknown> | undefined;

      if (!matched) return { candidate: null };
      return {
        candidate: {
          id: String(matched.id),
          email: String(matched.email || ''),
          password: String(matched.password || ''),
          status: (matched.status as AccountStatus) || 'active',
          name: String(matched.name || 'מתאמן'),
          sessionVersion: Math.max(1, Number(matched.session_version) || 1),
        },
      };
    }

    if (!isMissingColumnOrSchemaError(fastRes.error)) {
      return {
        candidate: null,
        dbUnavailable: true,
        dbError:
          diagnoseSupabaseError(
            fastRes.error.message || fastRes.error.code || 'DB error'
          ) || fastRes.error.message,
      };
    }

    // Fallback אם עמודת session_version עדיין לא קיימת בסכמה
    const legacyRes = await supabase
      .from('trainees')
      .select('id, email, password, status, name')
      .ilike('email', targetEmail)
      .limit(25);

    if (legacyRes.error) {
      return {
        candidate: null,
        dbUnavailable: true,
        dbError:
          diagnoseSupabaseError(
            legacyRes.error.message || legacyRes.error.code || 'DB error'
          ) || legacyRes.error.message,
      };
    }

    const legacyMatched = (Array.isArray(legacyRes.data) ? legacyRes.data : []).find(
      (r) =>
        String((r as { email?: unknown }).email || '')
          .trim()
          .toLowerCase() === targetEmail
    ) as Record<string, unknown> | undefined;

    if (!legacyMatched) return { candidate: null };
    const full = await loadSingleTraineeFromSupabase(String(legacyMatched.id));
    if (!full) return { candidate: null };
    return {
      candidate: {
        id: full.id,
        email: full.email || '',
        password: full.password || '',
        status: full.status || 'active',
        name: full.name,
        sessionVersion: Math.max(1, Number(full.sessionVersion) || 1),
      },
    };
  } catch (err) {
    return {
      candidate: null,
      dbUnavailable: true,
      dbError: err instanceof Error ? err.message : 'DB exception',
    };
  }
}

export async function checkTraineeEmailExistsInSupabase(
  cleanEmail: string
): Promise<{ exists: boolean; dbUnavailable?: boolean; dbError?: string }> {
  if (!supabase) return { exists: false };
  const targetEmail = cleanEmail.trim().toLowerCase();
  if (!targetEmail) return { exists: false };

  try {
    const res = await supabase
      .from('trainees')
      .select('id, email')
      .ilike('email', targetEmail)
      .limit(25);

    if (res.error) {
      return {
        exists: false,
        dbUnavailable: true,
        dbError:
          diagnoseSupabaseError(
            res.error.message || res.error.code || 'DB error'
          ) || res.error.message,
      };
    }

    const exists = (Array.isArray(res.data) ? res.data : []).some(
      (r) =>
        String((r as { email?: unknown }).email || '')
          .trim()
          .toLowerCase() === targetEmail
    );
    return { exists };
  } catch (err) {
    return {
      exists: false,
      dbUnavailable: true,
      dbError: err instanceof Error ? err.message : 'DB exception',
    };
  }
}

export type SupabaseLoadedState = {
  coaches: CoachProfile[];
  groups: TraineeGroup[];
  templates: NutritionTemplate[];
  trainees: TraineeProfile[];
  coachInviteCode?: string;
  globalQuickChips: QuickContextChip[];
  globalCustomFoods: CustomFoodItem[];
  coachCustomFoods: Record<string, CustomFoodItem[]>;
  coachPushSettings: Record<string, CoachPushSubscriptionSettings>;
  appReleasePolicy?: AppReleasePolicy;
  showScraperSourcesToAdmin?: boolean;
  semanticSearchEnabled?: boolean;
  userClientVersions?: Record<string, UserClientVersionInfo>;
  appUpdatePushHistory?: AppUpdatePushHistoryEntry[];
  readErrors: string[];
};

export async function loadMetaCoachesGroupsTemplatesFromSupabase(): Promise<SupabaseLoadedState> {
  return loadSupabaseStateInternal(false);
}

export async function loadCoachScopedStateFromSupabase(
  coachId: string
): Promise<SupabaseLoadedState> {
  return loadSupabaseStateInternal(true, coachId);
}

export async function loadStateFromSupabase(): Promise<SupabaseLoadedState> {
  return loadSupabaseStateInternal(true);
}

/** Everything the roster answer needs besides the trainees; templates and shared foods are re-read only when changed. */
export async function loadRosterMetaStateFromSupabase(): Promise<SupabaseLoadedState> {
  return loadSupabaseStateInternal(false, undefined, true);
}

const templateRowCache = new Map<string, Record<string, unknown>>();

/**
 * Template rows (the system meta row with the shared foods is one of them) for the roster GET: ids and versions are
 * read every time, a row itself only when this instance does not hold that version. Without the client-versions row,
 * which moves all the time and which the roster does not use. READ ONLY: rows are shared between requests.
 */
async function loadTemplateRowsCached(): Promise<{ data: Record<string, unknown>[] | null; error: TraineeBatchErrorLike | null }> {
  const all = async () => {
    const res = await supabase!
      .from('nutrition_templates')
      .select('*')
      .not('id', 'like', '__spot_system_food_%')
      .neq('id', SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID);
    return { data: res.data as Record<string, unknown>[] | null, error: res.error as TraineeBatchErrorLike | null };
  };
  const index = await supabase!
    .from('nutrition_templates')
    .select('id, updated_at')
    .not('id', 'like', '__spot_system_food_%')
    .neq('id', SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID);
  if (index.error || !Array.isArray(index.data)) return all();
  const indexed = index.data as { id: string; updated_at: string | null }[];
  const held = (r: { id: string; updated_at: string | null }) =>
    Boolean(r.updated_at) && templateRowCache.get(r.id)?.updated_at === r.updated_at;
  const missing = indexed.filter((r) => !held(r)).map((r) => r.id);
  if (missing.length > 0) {
    const res =
      missing.length > 40 ? await all() : await supabase!.from('nutrition_templates').select('*').in('id', missing);
    if (res.error) return { data: null, error: res.error };
    for (const row of (res.data || []) as Record<string, unknown>[]) templateRowCache.set(String(row.id), row);
  }
  const ids = new Set(indexed.map((r) => r.id));
  for (const id of templateRowCache.keys()) if (!ids.has(id)) templateRowCache.delete(id);
  const rows = indexed.map((r) => templateRowCache.get(r.id)).filter((r): r is Record<string, unknown> => Boolean(r));
  return { data: rows, error: null };
}

async function loadSupabaseStateInternal(
  includeTrainees: boolean,
  traineeScopeCoachId?: string,
  cachedTemplates = false
): Promise<SupabaseLoadedState> {
  if (!supabase) {
    return {
      coaches: [],
      groups: [],
      templates: [],
      trainees: [],
      globalQuickChips: [],
      globalCustomFoods: [],
      coachCustomFoods: {},
      coachPushSettings: {},
      appReleasePolicy: undefined,
      showScraperSourcesToAdmin: false,
      semanticSearchEnabled: false,
      userClientVersions: {},
      appUpdatePushHistory: [],
      readErrors: [],
    };
  }

  const [coachesRes, groupsRes, tplRes, trRes] = await Promise.all([
    supabase.from('coaches').select('*'),
    supabase.from('trainee_groups').select('*'),
    cachedTemplates
      ? loadTemplateRowsCached()
      : supabase
          .from('nutrition_templates')
          .select('*')
          .not('id', 'like', '__spot_system_food_%'),
    includeTrainees
      ? traineeScopeCoachId
        ? loadCoachTraineesRowsBatchedFromSupabase(traineeScopeCoachId)
        : loadAllTraineesRowsBatchedFromSupabase()
      : Promise.resolve({
          data: [] as Record<string, unknown>[],
          error: null as TraineeBatchErrorLike | null,
        }),
  ]);

  const readErrors: string[] = [];
  if (coachesRes.error) {
    readErrors.push(formatSupabaseError('coaches', coachesRes.error));
  }
  if (groupsRes.error) {
    readErrors.push(formatSupabaseError('trainee_groups', groupsRes.error));
  }
  if (tplRes.error) {
    readErrors.push(formatSupabaseError('nutrition_templates', tplRes.error));
  }
  if (trRes.error) {
    readErrors.push(formatSupabaseError('trainees', trRes.error));
  }

  const rawTemplates = Array.isArray(tplRes.data) ? tplRes.data : [];
  const systemMetaRow = rawTemplates.find(
    (r) => r.id === SYSTEM_META_TEMPLATE_ID
  );
  let fallbackCoaches: CoachProfile[] = [];
  let fallbackGroups: TraineeGroup[] = [];
  let coachInviteCode: string | undefined;
  let globalQuickChips: QuickContextChip[] = [];
  let globalCustomFoods: CustomFoodItem[] = [];
  let coachCustomFoods: Record<string, CustomFoodItem[]> = {};
  let coachPushSettings: Record<string, CoachPushSubscriptionSettings> = {};
  let appReleasePolicy: AppReleasePolicy | undefined;
  let showScraperSourcesToAdmin = false;
  let semanticSearchEnabled = false;
  let userClientVersions: Record<string, UserClientVersionInfo> = {};
  let appUpdatePushHistory: AppUpdatePushHistoryEntry[] = [];

  if (
    systemMetaRow &&
    systemMetaRow.meals &&
    typeof systemMetaRow.meals === 'object'
  ) {
    const metaObj = systemMetaRow.meals as {
      coaches?: CoachProfile[];
      groups?: TraineeGroup[];
      coachInviteCode?: string;
      globalQuickChips?: QuickContextChip[];
      globalCustomFoods?: CustomFoodItem[];
      coachCustomFoods?: Record<string, CustomFoodItem[]>;
      coachPushSettings?: Record<string, CoachPushSubscriptionSettings>;
      appReleasePolicy?: AppReleasePolicy;
      showScraperSourcesToAdmin?: boolean;
      semanticSearchEnabled?: boolean;
      userClientVersions?: Record<string, UserClientVersionInfo>;
      appUpdatePushHistory?: AppUpdatePushHistoryEntry[];
    };
    if (typeof metaObj.coachInviteCode === 'string' && metaObj.coachInviteCode.trim()) {
      coachInviteCode = metaObj.coachInviteCode.trim().toUpperCase();
    }
    if (Array.isArray(metaObj.coaches)) {
      fallbackCoaches = metaObj.coaches;
    }
    if (Array.isArray(metaObj.groups)) {
      fallbackGroups = metaObj.groups;
    }
    if (Array.isArray(metaObj.globalQuickChips)) {
      globalQuickChips = metaObj.globalQuickChips;
    }
    if (Array.isArray(metaObj.globalCustomFoods)) {
      globalCustomFoods = metaObj.globalCustomFoods;
    }
    if (
      metaObj.coachCustomFoods &&
      typeof metaObj.coachCustomFoods === 'object'
    ) {
      coachCustomFoods = metaObj.coachCustomFoods;
    }
    if (
      metaObj.coachPushSettings &&
      typeof metaObj.coachPushSettings === 'object'
    ) {
      coachPushSettings = metaObj.coachPushSettings;
    }
    if (
      metaObj.appReleasePolicy &&
      typeof metaObj.appReleasePolicy === 'object'
    ) {
      appReleasePolicy = metaObj.appReleasePolicy;
    }
    if (typeof metaObj.showScraperSourcesToAdmin === 'boolean') {
      showScraperSourcesToAdmin = metaObj.showScraperSourcesToAdmin;
    }
    if (typeof metaObj.semanticSearchEnabled === 'boolean') {
      semanticSearchEnabled = metaObj.semanticSearchEnabled;
    }
    if (
      metaObj.userClientVersions &&
      typeof metaObj.userClientVersions === 'object'
    ) {
      userClientVersions = metaObj.userClientVersions;
    }
    if (Array.isArray(metaObj.appUpdatePushHistory)) {
      appUpdatePushHistory = metaObj.appUpdatePushHistory;
    }
  }

  const clientVersionsRow = rawTemplates.find(
    (r) => r.id === SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID
  );
  if (
    clientVersionsRow &&
    clientVersionsRow.meals &&
    typeof clientVersionsRow.meals === 'object'
  ) {
    const dedicated = (
      clientVersionsRow.meals as {
        userClientVersions?: Record<string, UserClientVersionInfo>;
      }
    ).userClientVersions;
    if (dedicated && typeof dedicated === 'object') {
      userClientVersions = { ...userClientVersions, ...dedicated };
    }
  }

  const tableCoaches: CoachProfile[] = Array.isArray(coachesRes.data)
    ? coachesRes.data.map((r) => mapRowToCoach(r))
    : [];

  // מיזוג חכם: אם טבלת coaches החזירה שורות נשתמש בהן + נשלים מאמנים שנשמרו בגיבוי
  const coachMap = new Map<string, CoachProfile>();
  for (const fc of fallbackCoaches) {
    coachMap.set(fc.id, {
      ...fc,
      sessionVersion: fc.sessionVersion ?? 1,
    });
  }
  for (const tc of tableCoaches) {
    const existingFallback = coachMap.get(tc.id);
    const mergedSv = Math.max(
      1,
      tc.sessionVersion ?? 1,
      existingFallback?.sessionVersion ?? 1
    );
    const mergedLastSeen =
      tc.lastSeenAt &&
      (!existingFallback?.lastSeenAt ||
        Date.parse(tc.lastSeenAt) >= Date.parse(existingFallback.lastSeenAt))
        ? tc.lastSeenAt
        : existingFallback?.lastSeenAt;
    coachMap.set(tc.id, {
      ...tc,
      sessionVersion: mergedSv,
      lastSeenAt: mergedLastSeen,
      onboarding: tc.onboarding || existingFallback?.onboarding,
    });
  }
  const coaches = Array.from(coachMap.values());

  const tableGroups: TraineeGroup[] = Array.isArray(groupsRes.data)
    ? groupsRes.data.map((r) => mapRowToGroup(r))
    : [];
  const groupMap = new Map<string, TraineeGroup>();
  for (const fg of fallbackGroups) {
    groupMap.set(fg.id, fg);
  }
  for (const tg of tableGroups) {
    const existingFallback = groupMap.get(tg.id);
    groupMap.set(tg.id, {
      ...tg,
      customQuickChips:
        tg.customQuickChips !== undefined
          ? tg.customQuickChips
          : existingFallback?.customQuickChips,
    });
  }
  const groups = Array.from(groupMap.values());

  const templates: NutritionTemplate[] = rawTemplates
    .map((row) => mapRowToNutritionTemplate(row))
    .filter((t): t is NutritionTemplate => t !== null);

  const trainees: TraineeProfile[] = Array.isArray(trRes.data)
    ? trRes.data.map((row) => mapRowToTrainee(row))
    : [];

  return {
    coaches,
    groups,
    templates,
    trainees,
    coachInviteCode,
    globalQuickChips,
    globalCustomFoods,
    coachCustomFoods,
    coachPushSettings,
    appReleasePolicy,
    showScraperSourcesToAdmin,
    semanticSearchEnabled,
    userClientVersions,
    appUpdatePushHistory,
    readErrors,
  };
}

export async function loadUserTemplatesOnlyFromSupabase(): Promise<{
  templates: NutritionTemplate[];
  readErrors: string[];
}> {
  if (!supabase) {
    return { templates: [], readErrors: [] };
  }
  const { data, error } = await supabase
    .from('nutrition_templates')
    .select('*')
    .not('id', 'like', '__spot_system_%');
  if (error) {
    return {
      templates: [],
      readErrors: [formatSupabaseError('nutrition_templates', error)],
    };
  }
  const rows = Array.isArray(data) ? data : [];
  const templates = rows
    .map((row) => mapRowToNutritionTemplate(row))
    .filter((t): t is NutritionTemplate => t !== null);
  return { templates, readErrors: [] };
}

export interface LiveAuthRecord {
  id: string;
  role: 'trainee' | 'coach';
  name: string;
  status: AccountStatus;
  sessionVersion: number;
  lastSeenAt?: string;
  dbUnavailable?: boolean;
  dbError?: string;
}

function isMissingColumnOrSchemaError(err?: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === '42703' ||
    err.code === 'PGRST204' ||
    /column .* does not exist|schema cache/i.test(err.message || '')
  );
}

/**
 * Light read for agent-token authentication: only the columns and the three profile-meta JSON paths needed
 * (never the whole `logs` blob, which holds every day's meals). Returns `unsupported` when PostgREST rejects the
 * JSON-path select so the caller can fall back to the full read instead of failing closed for everybody.
 */
export type AgentAuthRow = Pick<
  TraineeProfile,
  'id' | 'status' | 'sessionVersion' | 'agentTokens' | 'agentAccessDisabled'
>;
export async function loadTraineeAgentAuthFromSupabase(
  traineeId: string
): Promise<
  | { kind: 'ok'; trainee: AgentAuthRow | null }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' }
> {
  if (!supabase) return { kind: 'unsupported' };
  try {
    const res = await supabase
      .from('trainees')
      .select(
        'id, status, session_version, tokens:logs->__profile_meta->agentTokens, off:logs->__profile_meta->agentAccessDisabled, metaSv:logs->__profile_meta->sessionVersion'
      )
      .eq('id', traineeId)
      .maybeSingle();
    if (res.error) {
      return isMissingColumnOrSchemaError(res.error) || res.error.code === 'PGRST100'
        ? { kind: 'unsupported' }
        : { kind: 'unavailable' };
    }
    if (!res.data) return { kind: 'ok', trainee: null };
    const row = res.data as unknown as Record<string, unknown>;
    return {
      kind: 'ok',
      trainee: {
        id: String(row.id),
        status: row.status === 'paused' || row.status === 'pending' ? (row.status as AccountStatus) : 'active',
        // Same rule as mapRowToTrainee: the larger of the column and the profile meta.
        sessionVersion: Math.max(1, Number(row.session_version) || 1, Number(row.metaSv) || 1),
        agentTokens: Array.isArray(row.tokens) ? (row.tokens as TraineeProfile['agentTokens']) : [],
        agentAccessDisabled: row.off === true,
      },
    };
  } catch {
    return { kind: 'unavailable' };
  }
}

export async function loadTraineeLiveAuthState(
  traineeId: string
): Promise<LiveAuthRecord | null> {
  if (!supabase) return null;
  try {
    const fastRes = await supabase
      .from('trainees')
      .select('id, status, name, session_version, last_seen_at')
      .eq('id', traineeId)
      .maybeSingle();

    if (!fastRes.error) {
      if (!fastRes.data) return null;
      return {
        id: String(fastRes.data.id),
        role: 'trainee',
        name: String(fastRes.data.name || 'מתאמן'),
        status: (fastRes.data.status as AccountStatus) || 'active',
        sessionVersion: Math.max(1, Number(fastRes.data.session_version) || 1),
        lastSeenAt:
          typeof fastRes.data.last_seen_at === 'string'
            ? fastRes.data.last_seen_at
            : undefined,
      };
    }

    if (!isMissingColumnOrSchemaError(fastRes.error)) {
      return {
        id: traineeId,
        role: 'trainee',
        name: '',
        status: 'active',
        sessionVersion: 1,
        dbUnavailable: true,
        dbError: fastRes.error.message || fastRes.error.code || 'DB error',
      };
    }

    // Fallback אם עמודת session_version טרם הורצה ב-SQL Editor
    const fullRes = await loadSingleTraineeOutcomeFromSupabase(traineeId);
    if (fullRes.dbUnavailable) {
      return {
        id: traineeId,
        role: 'trainee',
        name: '',
        status: 'active',
        sessionVersion: 1,
        dbUnavailable: true,
        dbError: fullRes.dbError || 'DB error',
      };
    }
    const full = fullRes.trainee;
    if (!full) return null;
    return {
      id: full.id,
      role: 'trainee',
      name: full.name,
      status: full.status || 'active',
      sessionVersion: Math.max(1, Number(full.sessionVersion) || 1),
      lastSeenAt: full.lastSeenAt,
    };
  } catch (err) {
    return {
      id: traineeId,
      role: 'trainee',
      name: '',
      status: 'active',
      sessionVersion: 1,
      dbUnavailable: true,
      dbError: err instanceof Error ? err.message : 'DB exception',
    };
  }
}

export async function loadCoachLiveAuthState(
  coachId: string
): Promise<LiveAuthRecord | null> {
  if (!supabase) return null;
  try {
    const fastRes = await supabase
      .from('coaches')
      .select('id, status, name, session_version, last_seen_at')
      .eq('id', coachId)
      .maybeSingle();

    if (!fastRes.error) {
      if (!fastRes.data) return null;
      return {
        id: String(fastRes.data.id),
        role: 'coach',
        name: String(fastRes.data.name || 'מאמן'),
        status: fastRes.data.status === 'paused' ? 'paused' : 'active',
        sessionVersion: Math.max(1, Number(fastRes.data.session_version) || 1),
        lastSeenAt:
          typeof fastRes.data.last_seen_at === 'string'
            ? fastRes.data.last_seen_at
            : undefined,
      };
    }

    if (!isMissingColumnOrSchemaError(fastRes.error)) {
      return {
        id: coachId,
        role: 'coach',
        name: '',
        status: 'active',
        sessionVersion: 1,
        dbUnavailable: true,
        dbError: fastRes.error.message || fastRes.error.code || 'DB error',
      };
    }

    const full = await loadSingleCoachFromSupabase(coachId);
    if (!full) return null;
    return {
      id: full.id,
      role: 'coach',
      name: full.name,
      status: full.status || 'active',
      sessionVersion: Math.max(1, Number(full.sessionVersion) || 1),
      lastSeenAt: full.lastSeenAt,
    };
  } catch (err) {
    return {
      id: coachId,
      role: 'coach',
      name: '',
      status: 'active',
      sessionVersion: 1,
      dbUnavailable: true,
      dbError: err instanceof Error ? err.message : 'DB exception',
    };
  }
}

export async function touchUserLastSeenInSupabase(
  role: 'trainee' | 'coach',
  userId: string,
  nowIso: string
): Promise<void> {
  if (!supabase) return;
  const table = role === 'trainee' ? 'trainees' : 'coaches';
  try {
    await supabase
      .from(table)
      .update({ last_seen_at: nowIso })
      .eq('id', userId);
  } catch {
    // שקט: לא חוסם פעילות אם טרם רצה סכמה מעודכנת
  }
}

export async function loadAppReleasePolicyFromSupabase(): Promise<AppReleasePolicy> {
  const defaultPolicy: AppReleasePolicy = {
    androidBlockedUpToVersionCode: 0,
  };
  if (!supabase) return defaultPolicy;
  try {
    const { data, error } = await supabase
      .from('nutrition_templates')
      .select('meals')
      .eq('id', SYSTEM_META_TEMPLATE_ID)
      .maybeSingle();
    if (error || !data?.meals || typeof data.meals !== 'object') {
      return defaultPolicy;
    }
    const raw = (data.meals as { appReleasePolicy?: AppReleasePolicy })
      .appReleasePolicy;
    if (!raw || typeof raw !== 'object') return defaultPolicy;
    return {
      ...defaultPolicy,
      ...raw,
      androidBlockedUpToVersionCode: Math.max(
        0,
        Math.round(Number(raw.androidBlockedUpToVersionCode) || 0)
      ),
    };
  } catch {
    return defaultPolicy;
  }
}

export async function loadSingleTraineeOutcomeFromSupabase(
  traineeId: string
): Promise<{
  trainee: TraineeProfile | null;
  dbUnavailable?: boolean;
  dbError?: string;
}> {
  if (!supabase) return { trainee: null };
  try {
    const { data, error } = await supabase
      .from('trainees')
      .select('*')
      .eq('id', traineeId)
      .maybeSingle();
    if (error) {
      const diag =
        diagnoseSupabaseError(error.message || error.code || 'DB error') ||
        error.message;
      console.warn(
        `[loadSingleTraineeFromSupabase] DB error for ${traineeId}: ${formatSupabaseError('trainees', error)}`
      );
      return {
        trainee: null,
        dbUnavailable: true,
        dbError: diag,
      };
    }
    if (!data) return { trainee: null };
    return { trainee: mapRowToTrainee(data) };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const diag = diagnoseSupabaseError(rawMsg) || rawMsg;
    console.warn(`[loadSingleTraineeFromSupabase] Exception for ${traineeId}: ${diag}`);
    return {
      trainee: null,
      dbUnavailable: true,
      dbError: diag,
    };
  }
}

/**
 * Windowed single-trainee read: the DB (RPC `get_trainee_logs_window`) returns the full row
 * with `logs` reduced to non-date keys (`__profile_meta`, ...) plus date keys in [from, to].
 * READ-ONLY: the result must never be written back (older days are missing).
 * Falls back to the full-row read if the RPC is missing or fails.
 */
export async function loadSingleTraineeWindowOutcomeFromSupabase(
  traineeId: string,
  fromDate: string,
  toDate: string
): Promise<{
  trainee: TraineeProfile | null;
  dbUnavailable?: boolean;
  dbError?: string;
}> {
  if (!supabase) return { trainee: null };
  try {
    const { data, error } = await supabase.rpc('get_trainee_logs_window', {
      p_id: traineeId,
      p_from: fromDate,
      p_to: toDate,
    });
    if (error) {
      console.warn(
        `[loadSingleTraineeWindow] RPC failed for ${traineeId}, falling back to full read: ${error.message || error.code}`
      );
      return loadSingleTraineeOutcomeFromSupabase(traineeId);
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return { trainee: null };
    return { trainee: mapRowToTrainee(row) };
  } catch (err) {
    console.warn(
      `[loadSingleTraineeWindow] exception for ${traineeId}, falling back: ${err instanceof Error ? err.message : String(err)}`
    );
    return loadSingleTraineeOutcomeFromSupabase(traineeId);
  }
}

let aiContextRpcMissingUntil = 0;
/**
 * Slim trainee read for AI meal analysis (RPC `get_trainee_ai_context`, migration 20261218): the profile fields the AI
 * prompt and the access check use, plus the diary days in [from, to]. No password, templates, histories, saved
 * meals or push data. READ ONLY (an incomplete row: never write it back). Missing function (migration not run) or
 * an error: falls back to the windowed read, which falls back to the full row.
 */
export async function loadTraineeAiContextOutcomeFromSupabase(
  traineeId: string,
  fromDate: string,
  toDate: string
): Promise<{ trainee: TraineeProfile | null; dbUnavailable?: boolean; dbError?: string }> {
  if (!supabase) return { trainee: null };
  if (Date.now() >= aiContextRpcMissingUntil) {
    try {
      const { data, error } = await supabase.rpc('get_trainee_ai_context', { p_id: traineeId, p_from: fromDate, p_to: toDate });
      if (!error) {
        const row = Array.isArray(data) ? data[0] : data;
        return { trainee: row && typeof row === 'object' ? mapRowToTrainee(row as Record<string, unknown>) : null };
      }
      if (error.code === 'PGRST202' || error.code === '42883') aiContextRpcMissingUntil = Date.now() + 10 * 60 * 1000;
      console.warn(`[loadTraineeAiContext] RPC failed for ${traineeId}, using the windowed read: ${error.message || error.code}`);
    } catch (err) {
      console.warn(`[loadTraineeAiContext] exception for ${traineeId}, using the windowed read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return loadSingleTraineeWindowOutcomeFromSupabase(traineeId, fromDate, toDate);
}

export type SavedMealText = { id: string; title: string; itemNames: string };
let savedMealTextsRpcMissingUntil = 0;
/**
 * id + title + item names of one trainee's saved meals (RPC `get_trainee_saved_meal_texts`): what the semantic saved-meal
 * search needs and nothing else (no photos, no diary). null = unavailable (RPC missing or failed): the caller then skips
 * the semantic part. Deliberately NO fallback to the full row: this runs on search keystrokes.
 */
export async function loadTraineeSavedMealTextsFromSupabase(traineeId: string): Promise<SavedMealText[] | null> {
  if (!supabase || Date.now() < savedMealTextsRpcMissingUntil) return null;
  try {
    const { data, error } = await supabase.rpc('get_trainee_saved_meal_texts', { p_id: traineeId });
    if (error) {
      // missing function (migration not run yet): do not retry on every keystroke
      if (error.code === 'PGRST202' || error.code === '42883') savedMealTextsRpcMissingUntil = Date.now() + 10 * 60 * 1000;
      return null;
    }
    return (Array.isArray(data) ? data : [])
      .map((r: { id?: unknown; title?: unknown; item_names?: unknown }) => ({
        id: String(r.id ?? ''),
        title: String(r.title ?? ''),
        itemNames: String(r.item_names ?? ''),
      }))
      .filter((r) => r.id);
  } catch {
    return null;
  }
}

export type TraineeLoggedFoodsResult =
  | { status: 'unchanged'; stamp: string }
  | { status: 'ok'; stamp: string; rows: unknown[] }
  | { status: 'delta'; stamp: string; base: string; upsert: unknown[]; removed: unknown[] }
  | { status: 'not_found' }
  | { status: 'unavailable' };
let loggedFoodsRpcMissingUntil = 0;
const markLoggedFoodsRpcMissing = (code?: string) => {
  // missing function (migration not run yet): do not retry on every call
  if (code === 'PGRST202' || code === '42883') loggedFoodsRpcMissingUntil = Date.now() + 10 * 60 * 1000;
};
/**
 * Every distinct food a trainee ever logged (RPC `get_trainee_logged_foods`, migration 20261218). The database walks
 * the diary JSON and keeps the result per trainee (rebuilt at most every 10 minutes, only after a change), so the
 * route never reads the trainee row and frequent calls never repeat the walk. `since` = the stamp the caller holds:
 * same copy -> 'unchanged' (a few bytes). 'unavailable' = RPC missing or failed: callers treat it as "no logged
 * foods", never as an error for the user.
 */
export async function loadTraineeLoggedFoodsFromSupabase(
  traineeId: string,
  since?: string | null,
  delta = false
): Promise<TraineeLoggedFoodsResult> {
  if (!supabase || Date.now() < loggedFoodsRpcMissingUntil) return { status: 'unavailable' };
  try {
    const { data, error } = await supabase.rpc('get_trainee_logged_foods', {
      p_id: traineeId,
      p_since: since || null,
      p_delta: Boolean(delta && since),
    });
    if (error) {
      markLoggedFoodsRpcMissing(error.code);
      return { status: 'unavailable' };
    }
    if (data == null) return { status: 'not_found' };
    const payload = data as { stamp?: unknown; rows?: unknown; unchanged?: unknown; base?: unknown; upsert?: unknown; removed?: unknown };
    const stamp = String(payload.stamp ?? '');
    if (payload.unchanged === true) return { status: 'unchanged', stamp };
    if (typeof payload.base === 'string' && Array.isArray(payload.upsert)) {
      return {
        status: 'delta',
        stamp,
        base: payload.base,
        upsert: payload.upsert,
        removed: Array.isArray(payload.removed) ? payload.removed : [],
      };
    }
    return { status: 'ok', stamp, rows: Array.isArray(payload.rows) ? payload.rows : [] };
  } catch {
    return { status: 'unavailable' };
  }
}

/**
 * Agents: only the logged foods whose name contains every term (RPC `search_trainee_logged_foods`, filtered on the
 * cached copy in the database), so a search moves a few rows, not the whole list. null = unavailable / not found.
 */
export async function searchTraineeLoggedFoodsFromSupabase(
  traineeId: string,
  query: string,
  terms: string[],
  limit = 60
): Promise<unknown[] | null> {
  if (!supabase || Date.now() < loggedFoodsRpcMissingUntil) return null;
  try {
    const { data, error } = await supabase.rpc('search_trainee_logged_foods', {
      p_id: traineeId,
      p_query: query,
      p_terms: terms,
      p_limit: limit,
    });
    if (error) {
      markLoggedFoodsRpcMissing(error.code);
      return null;
    }
    const rows = (data as { rows?: unknown } | null)?.rows;
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/** One page of a trainee's logged food names (RPC `list_trainee_logged_foods`, cached list). null = unavailable / not found. */
export async function listTraineeLoggedFoodsFromSupabase(
  traineeId: string,
  sort: 'most_used' | 'recent',
  offset: number,
  limit: number
): Promise<{ total: number; rows: unknown[] } | null> {
  if (!supabase || Date.now() < loggedFoodsRpcMissingUntil) return null;
  try {
    const { data, error } = await supabase.rpc('list_trainee_logged_foods', {
      p_id: traineeId,
      p_sort: sort,
      p_offset: offset,
      p_limit: limit,
    });
    if (error) {
      markLoggedFoodsRpcMissing(error.code);
      return null;
    }
    if (data == null) return null;
    const payload = data as { total?: unknown; rows?: unknown };
    return { total: Number(payload.total) || 0, rows: Array.isArray(payload.rows) ? payload.rows : [] };
  } catch {
    return null;
  }
}

export async function loadTraineeAccessStateFromSupabase(
  traineeId: string
): Promise<TraineeAccessLookupResult> {
  if (!supabase) {
    return {
      found: false,
      dbUnavailable: true,
      dbError: 'Supabase client unavailable',
    };
  }
  try {
    const fastRes = await supabase
      .from('trainees')
      .select('id, status, primary_coach_id, shared_coach_ids')
      .eq('id', traineeId)
      .maybeSingle();

    if (!fastRes.error) {
      if (!fastRes.data) {
        return { found: false, dbUnavailable: false };
      }
      return {
        found: true,
        target: {
          id: String(fastRes.data.id),
          status: (fastRes.data.status as AccountStatus) || 'active',
          primaryCoachId: String(fastRes.data.primary_coach_id || 'coach-admin'),
          sharedCoachIds: Array.isArray(fastRes.data.shared_coach_ids)
            ? (fastRes.data.shared_coach_ids as string[])
            : [],
        },
      };
    }

    if (!isMissingColumnOrSchemaError(fastRes.error)) {
      const diag =
        diagnoseSupabaseError(
          fastRes.error.message || fastRes.error.code || 'DB error'
        ) || fastRes.error.message;
      console.warn(
        `[loadTraineeAccessStateFromSupabase] DB error for ${traineeId}: ${formatSupabaseError('trainees', fastRes.error)}`
      );
      return {
        found: false,
        dbUnavailable: true,
        dbError: diag,
      };
    }

    const fallbackRes = await loadSingleTraineeOutcomeFromSupabase(traineeId);
    if (fallbackRes.dbUnavailable) {
      return {
        found: false,
        dbUnavailable: true,
        dbError: fallbackRes.dbError,
      };
    }
    if (!fallbackRes.trainee) {
      return { found: false, dbUnavailable: false };
    }
    return {
      found: true,
      target: {
        id: fallbackRes.trainee.id,
        status: fallbackRes.trainee.status,
        primaryCoachId: fallbackRes.trainee.primaryCoachId,
        sharedCoachIds: fallbackRes.trainee.sharedCoachIds,
      },
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const diag = diagnoseSupabaseError(rawMsg) || rawMsg;
    console.warn(`[loadTraineeAccessStateFromSupabase] Exception for ${traineeId}: ${diag}`);
    return {
      found: false,
      dbUnavailable: true,
      dbError: diag,
    };
  }
}

export async function loadTraineePendingAiJobsFromSupabase(
  traineeId: string
): Promise<PendingAiMealJob[] | null> {
  if (!supabase) return null;
  try {
    const fastRes = await supabase
      .from('trainees')
      .select('pending_ai_jobs')
      .eq('id', traineeId)
      .maybeSingle();

    if (!fastRes.error) {
      if (!fastRes.data) return [];
      return Array.isArray(fastRes.data.pending_ai_jobs)
        ? (fastRes.data.pending_ai_jobs as PendingAiMealJob[])
        : [];
    }

    if (isMissingColumnOrSchemaError(fastRes.error)) {
      const full = await loadSingleTraineeFromSupabase(traineeId);
      return full?.pendingAiJobs || [];
    }

    console.warn(
      `[loadTraineePendingAiJobsFromSupabase] DB error for ${traineeId}: ${formatSupabaseError('trainees', fastRes.error)}`
    );
    return null;
  } catch {
    return null;
  }
}

export async function loadSingleTraineeFromSupabase(
  traineeId: string
): Promise<TraineeProfile | null> {
  const res = await loadSingleTraineeOutcomeFromSupabase(traineeId);
  return res.trainee;
}

export async function loadSingleTraineeWithVersionFromSupabase(
  traineeId: string
): Promise<{ trainee: TraineeProfile; updatedAt: string | null } | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('trainees')
    .select('*')
    .eq('id', traineeId)
    .maybeSingle();
  if (error) {
    if (error.code === 'PGRST116') return null;
    const msg = formatSupabaseError('trainees', error);
    console.warn(`[loadSingleTraineeWithVersionFromSupabase] DB error for ${traineeId}: ${msg}`);
    throw new Error(msg);
  }
  if (!data) return null;
  return {
    trainee: mapRowToTrainee(data),
    updatedAt: typeof data.updated_at === 'string' ? data.updated_at : null,
  };
}

export async function loadSingleCoachFromSupabase(
  coachId: string
): Promise<CoachProfile | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('coaches')
    .select('*')
    .eq('id', coachId)
    .single();
  if (!error && data) {
    return mapRowToCoach(data);
  }
  // גיבוי מרשומת המערכת אם טבלת coaches חסומה ע"י RLS או חסרת עמודה
  const fullState = await loadStateFromSupabase();
  return fullState.coaches.find((c) => c.id === coachId) || null;
}

export async function loadQuickChipsContextForTraineeFromSupabase(
  groupId?: string
): Promise<{
  globalQuickChips: QuickContextChip[];
  groupQuickChips: QuickContextChip[];
}> {
  if (!supabase) return { globalQuickChips: [], groupQuickChips: [] };

  const [metaRes, grpRes] = await Promise.all([
    supabase
      .from('nutrition_templates')
      .select('meals')
      .eq('id', SYSTEM_META_TEMPLATE_ID)
      .maybeSingle(),
    groupId
      ? supabase
          .from('trainee_groups')
          .select('custom_quick_chips')
          .eq('id', groupId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  let globalQuickChips: QuickContextChip[] = [];
  let fallbackGroups: TraineeGroup[] = [];
  const metaMeals = metaRes.data?.meals as
    | { globalQuickChips?: QuickContextChip[]; groups?: TraineeGroup[] }
    | undefined;
  if (metaMeals && typeof metaMeals === 'object') {
    if (Array.isArray(metaMeals.globalQuickChips)) {
      globalQuickChips = metaMeals.globalQuickChips;
    }
    if (Array.isArray(metaMeals.groups)) {
      fallbackGroups = metaMeals.groups;
    }
  }

  let groupQuickChips: QuickContextChip[] = [];
  if (groupId) {
    const rowChips = (grpRes.data as { custom_quick_chips?: QuickContextChip[] } | null)
      ?.custom_quick_chips;
    if (Array.isArray(rowChips)) {
      groupQuickChips = rowChips;
    } else {
      const fb = fallbackGroups.find((g) => g.id === groupId);
      if (Array.isArray(fb?.customQuickChips)) {
        groupQuickChips = fb.customQuickChips;
      }
    }
  }

  return { globalQuickChips, groupQuickChips };
}

export async function loadCustomFoodsContextFromSupabase(
  coachIds?: string[]
): Promise<{
  globalCustomFoods: CustomFoodItem[];
  coachCustomFoods: Record<string, CustomFoodItem[]>;
}> {
  if (!supabase) return { globalCustomFoods: [], coachCustomFoods: {} };
  try {
    const { data } = await supabase
      .from('nutrition_templates')
      .select('meals')
      .eq('id', SYSTEM_META_TEMPLATE_ID)
      .maybeSingle();

    const metaMeals = data?.meals as
      | {
          globalCustomFoods?: CustomFoodItem[];
          coachCustomFoods?: Record<string, CustomFoodItem[]>;
        }
      | undefined;

    const globalCustomFoods = Array.isArray(metaMeals?.globalCustomFoods)
      ? metaMeals.globalCustomFoods
      : [];
    const rawCoachFoods =
      metaMeals?.coachCustomFoods && typeof metaMeals.coachCustomFoods === 'object'
        ? metaMeals.coachCustomFoods
        : {};

    if (!Array.isArray(coachIds)) {
      return { globalCustomFoods, coachCustomFoods: rawCoachFoods };
    }
    const filtered: Record<string, CustomFoodItem[]> = {};
    for (const cId of coachIds) {
      if (Array.isArray(rawCoachFoods[cId])) {
        filtered[cId] = rawCoachFoods[cId];
      }
    }
    return { globalCustomFoods, coachCustomFoods: filtered };
  } catch {
    return { globalCustomFoods: [], coachCustomFoods: {} };
  }
}

export function computeSyncStampDigest(parts: string[]): string {
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Lightweight single-row stamp lookup (~100B from Postgres) for GET /api/chat?since=... polling.
 * Avoids touching nutrition_templates/trainee_groups or loading trainee JSONB columns when unchanged.
 */
export async function getTraineeChatSyncStampFromSupabase(
  traineeId: string
): Promise<{ stamp: string | null; status?: AccountStatus }> {
  if (!supabase || !traineeId) return { stamp: null };
  try {
    const { data, error } = await supabase
      .from('trainees')
      .select('updated_at, status')
      .eq('id', traineeId)
      .maybeSingle();
    if (error || !data) return { stamp: null };
    const status = (data.status as AccountStatus) || 'active';
    const upd = typeof data.updated_at === 'string' ? data.updated_at.trim() : '';
    if (!upd) return { stamp: null, status };
    return {
      stamp: `chat:${computeSyncStampDigest([traineeId, upd])}`,
      status,
    };
  } catch {
    return { stamp: null };
  }
}

/**
 * בדיקת שינויים קלת-משקל למתאמן בודד (~250 בתים בלבד מ-Supabase):
 * בודקת updated_at של שורת המתאמן, מטא-המערכת והקבוצה לפני הורדת JSON מלא.
 */
export async function getTraineeSyncStampFromSupabase(
  traineeId: string
): Promise<{ stamp: string | null; status?: AccountStatus }> {
  if (!supabase) return { stamp: null };
  try {
    const [trRes, metaRes] = await Promise.all([
      supabase
        .from('trainees')
        .select('updated_at, group_id, status')
        .eq('id', traineeId)
        .maybeSingle(),
      supabase
        .from('nutrition_templates')
        .select('updated_at')
        .eq('id', SYSTEM_META_TEMPLATE_ID)
        .maybeSingle(),
    ]);

    if (trRes.error || !trRes.data) {
      return { stamp: null };
    }
    const status = (trRes.data.status as AccountStatus) || 'active';
    const trUpdatedAt =
      typeof trRes.data.updated_at === 'string' ? trRes.data.updated_at : '';
    const metaUpdatedAt =
      !metaRes.error && typeof metaRes.data?.updated_at === 'string'
        ? metaRes.data.updated_at
        : '';

    if (!trUpdatedAt || !metaUpdatedAt) {
      return { stamp: null, status };
    }

    const groupId =
      typeof trRes.data.group_id === 'string' ? trRes.data.group_id.trim() : '';
    let grpUpdatedAt = 'none';
    if (groupId) {
      const grpRes = await supabase
        .from('trainee_groups')
        .select('updated_at')
        .eq('id', groupId)
        .maybeSingle();
      if (grpRes.error) {
        return { stamp: null, status };
      }
      if (grpRes.data) {
        if (typeof grpRes.data.updated_at !== 'string' || !grpRes.data.updated_at) {
          return { stamp: null, status };
        }
        grpUpdatedAt = grpRes.data.updated_at;
      } else {
        grpUpdatedAt = 'meta';
      }
    }

    return {
      stamp: `tr:${computeSyncStampDigest([
        trUpdatedAt,
        metaUpdatedAt,
        `${groupId}:${grpUpdatedAt}`,
      ])}`,
      status,
    };
  } catch {
    return { stamp: null };
  }
}

export interface RosterSyncViewer {
  role: 'admin' | 'coach';
  coachId?: string;
}

export interface RosterSyncStampParts {
  stamp: string;
  coreDigest: string;
  tplDigest: string;
}

export function parseRosterSyncVersion(
  rawSince: string | null | undefined
): { coreDigest: string; tplDigest: string } | null {
  const s = String(rawSince || '').trim();
  if (!s.startsWith('ro2:')) return null;
  const parts = s.split(':');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  return { coreDigest: parts[1], tplDigest: parts[2] };
}

/**
 * בדיקת שינויים קלת-משקל לדאשבורד מאמן/מנהל (~1.5KB מ-Supabase במקום מגה-בייטים בסנכרון סרק).
 * מפרידה בין חותמת הליבה (מתאמנים/מאמנים/קבוצות/מטה) לחותמת הטמפלייטים המסוננת לפי הרשאות הצפייה.
 */
export async function getRosterSyncStampPartsFromSupabase(
  previewTraineeId?: string,
  viewer?: RosterSyncViewer
): Promise<RosterSyncStampParts | null> {
  if (!supabase) return null;
  try {
    const coachIdScope =
      viewer?.role === 'coach' ? (viewer.coachId || '').trim() : '';
    const isCoachScoped = Boolean(coachIdScope);
    let hasOwnerCol = true;
    const [trMetaRes, coachMetaRes, grpMetaRes, firstTplRes] = await Promise.all([
      (async () => {
        if (!isCoachScoped) {
          const res = await supabase!.from('trainees').select('id, updated_at');
          return { rows: res.data, error: res.error, hasOwnershipCols: false };
        }
        const first = await supabase!
          .from('trainees')
          .select('id, updated_at, primary_coach_id, shared_coach_ids');
        if (!first.error) {
          return { rows: first.data, error: null, hasOwnershipCols: true };
        }
        if (isMissingColumnOrSchemaError(first.error)) {
          const retry = await supabase!
            .from('trainees')
            .select('id, updated_at');
          return { rows: retry.data, error: retry.error, hasOwnershipCols: false };
        }
        return { rows: null, error: first.error, hasOwnershipCols: false };
      })(),
      (async () => {
        if (!isCoachScoped) {
          const res = await supabase!.from('coaches').select('id, updated_at');
          return { rows: res.data, error: res.error, hasDirCols: false };
        }
        const first = await supabase!
          .from('coaches')
          .select('id, updated_at, name, status');
        if (!first.error) {
          return { rows: first.data, error: null, hasDirCols: true };
        }
        if (isMissingColumnOrSchemaError(first.error)) {
          const retry = await supabase!.from('coaches').select('id, updated_at');
          return { rows: retry.data, error: retry.error, hasDirCols: false };
        }
        return { rows: null, error: first.error, hasDirCols: false };
      })(),
      (async () => {
        if (!isCoachScoped) {
          const res = await supabase!
            .from('trainee_groups')
            .select('id, updated_at');
          return { rows: res.data, error: res.error, hasOwnerCol: false };
        }
        const first = await supabase!
          .from('trainee_groups')
          .select('id, updated_at, owner_coach_id');
        if (!first.error) {
          return { rows: first.data, error: null, hasOwnerCol: true };
        }
        if (isMissingColumnOrSchemaError(first.error)) {
          const retry = await supabase!
            .from('trainee_groups')
            .select('id, updated_at');
          return { rows: retry.data, error: retry.error, hasOwnerCol: false };
        }
        return { rows: null, error: first.error, hasOwnerCol: false };
      })(),
      supabase
        .from('nutrition_templates')
        .select('id, updated_at, owner_coach_id')
        .not('id', 'like', '__spot_system_food_%')
        .neq('id', SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID),
    ]);

    let tplData: Record<string, unknown>[] | null =
      firstTplRes.data as Record<string, unknown>[] | null;
    let tplError = firstTplRes.error;
    if (tplError && isMissingColumnOrSchemaError(tplError)) {
      hasOwnerCol = false;
      const retry = await supabase
        .from('nutrition_templates')
        .select('id, updated_at')
        .not('id', 'like', '__spot_system_food_%')
        .neq('id', SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID);
      tplData = retry.data as Record<string, unknown>[] | null;
      tplError = retry.error;
    }

    if (trMetaRes.error || coachMetaRes.error || grpMetaRes.error || tplError) {
      return null;
    }

    const visibleTrRows =
      isCoachScoped &&
      trMetaRes.hasOwnershipCols &&
      Array.isArray(trMetaRes.rows)
        ? trMetaRes.rows.filter((r) => {
            const rec = r as {
              primary_coach_id?: unknown;
              shared_coach_ids?: unknown;
            };
            const primary = String(rec.primary_coach_id || 'coach-admin');
            const shared = Array.isArray(rec.shared_coach_ids)
              ? rec.shared_coach_ids
              : [];
            return primary === coachIdScope || shared.includes(coachIdScope);
          })
        : trMetaRes.rows;

    const visibleCoachRows =
      isCoachScoped &&
      coachMetaRes.hasDirCols &&
      Array.isArray(coachMetaRes.rows)
        ? coachMetaRes.rows.map((r) => {
            const rec = r as {
              id?: unknown;
              updated_at?: unknown;
              name?: unknown;
              status?: unknown;
            };
            const id = String(rec.id || '').trim();
            if (id === coachIdScope) return rec;
            return {
              id,
              updated_at: `${String(rec.status || 'active')}|${String(
                rec.name || ''
              )}`,
            };
          })
        : coachMetaRes.rows;

    const visibleGrpRows =
      isCoachScoped && grpMetaRes.hasOwnerCol && Array.isArray(grpMetaRes.rows)
        ? grpMetaRes.rows.filter((r) => {
            const rec = r as { owner_coach_id?: unknown };
            const owner =
              typeof rec.owner_coach_id === 'string' && rec.owner_coach_id.trim()
                ? rec.owner_coach_id.trim()
                : 'coach-admin';
            return owner === 'coach-admin' || owner === coachIdScope;
          })
        : grpMetaRes.rows;

    const trSig = serializeSyncTimestampRows(visibleTrRows);
    const coachSig = serializeSyncTimestampRows(visibleCoachRows);
    const grpSig = serializeSyncTimestampRows(visibleGrpRows);

    const allTplRows = Array.isArray(tplData) ? tplData : [];
    const systemRows = allTplRows.filter((r) =>
      String(r?.id || '').trim().toLowerCase().startsWith('__spot_system_')
    );
    const rawUserTplRows = allTplRows.filter(
      (r) => !String(r?.id || '').trim().toLowerCase().startsWith('__spot_system_')
    );
    const visibleUserTplRows =
      isCoachScoped && hasOwnerCol
        ? rawUserTplRows.filter((r) => {
            const owner =
              typeof r?.owner_coach_id === 'string' && r.owner_coach_id.trim()
                ? r.owner_coach_id.trim()
                : 'coach-admin';
            return owner === 'coach-admin' || owner === coachIdScope;
          })
        : rawUserTplRows;

    const metaSig = serializeSyncTimestampRows(systemRows);
    const tplSig = serializeSyncTimestampRows(visibleUserTplRows);

    if (
      trSig === null ||
      coachSig === null ||
      grpSig === null ||
      metaSig === null ||
      tplSig === null
    ) {
      return null;
    }

    const coreDigest = computeSyncStampDigest([
      trSig,
      coachSig,
      grpSig,
      metaSig,
      `preview:${previewTraineeId || ''}`,
    ]);
    const tplDigest = computeSyncStampDigest([tplSig]);

    return {
      stamp: `ro2:${coreDigest}:${tplDigest}`,
      coreDigest,
      tplDigest,
    };
  } catch {
    return null;
  }
}

export async function getRosterSyncStampFromSupabase(
  previewTraineeId?: string,
  viewer?: RosterSyncViewer
): Promise<string | null> {
  const parts = await getRosterSyncStampPartsFromSupabase(
    previewTraineeId,
    viewer
  );
  return parts?.stamp ?? null;
}

/**
 * שולף את קונטקסט המתאמן (צ׳יפים, מאכלים אישיים וחיפוש סמנטי) בקריאת מטא יחידה במקום 3 קריאות כפולות.
 */
export async function loadTraineeSyncBundleFromSupabase(opts: {
  groupId?: string;
  coachIds?: string[];
}): Promise<{
  globalQuickChips: QuickContextChip[];
  groupQuickChips: QuickContextChip[];
  globalCustomFoods: CustomFoodItem[];
  coachCustomFoods: Record<string, CustomFoodItem[]>;
  semanticSearchEnabled: boolean;
}> {
  if (!supabase) {
    return {
      globalQuickChips: [],
      groupQuickChips: [],
      globalCustomFoods: [],
      coachCustomFoods: {},
      semanticSearchEnabled: false,
    };
  }

  try {
    const [metaRes, grpRes] = await Promise.all([
      supabase
        .from('nutrition_templates')
        .select('meals')
        .eq('id', SYSTEM_META_TEMPLATE_ID)
        .maybeSingle(),
      opts.groupId
        ? supabase
            .from('trainee_groups')
            .select('custom_quick_chips')
            .eq('id', opts.groupId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    const metaMeals = metaRes.data?.meals as
      | {
          globalQuickChips?: QuickContextChip[];
          groups?: TraineeGroup[];
          globalCustomFoods?: CustomFoodItem[];
          coachCustomFoods?: Record<string, CustomFoodItem[]>;
          semanticSearchEnabled?: boolean;
        }
      | undefined;

    const globalQuickChips = Array.isArray(metaMeals?.globalQuickChips)
      ? metaMeals.globalQuickChips
      : [];
    const globalCustomFoods = Array.isArray(metaMeals?.globalCustomFoods)
      ? metaMeals.globalCustomFoods
      : [];
    const rawCoachFoods =
      metaMeals?.coachCustomFoods && typeof metaMeals.coachCustomFoods === 'object'
        ? metaMeals.coachCustomFoods
        : {};

    let coachCustomFoods: Record<string, CustomFoodItem[]> = rawCoachFoods;
    if (Array.isArray(opts.coachIds)) {
      coachCustomFoods = {};
      for (const cId of opts.coachIds) {
        if (Array.isArray(rawCoachFoods[cId])) {
          coachCustomFoods[cId] = rawCoachFoods[cId];
        }
      }
    }

    let groupQuickChips: QuickContextChip[] = [];
    if (opts.groupId) {
      const rowChips = (
        grpRes.data as { custom_quick_chips?: QuickContextChip[] } | null
      )?.custom_quick_chips;
      if (Array.isArray(rowChips)) {
        groupQuickChips = rowChips;
      } else if (Array.isArray(metaMeals?.groups)) {
        const fb = metaMeals.groups.find((g) => g.id === opts.groupId);
        if (Array.isArray(fb?.customQuickChips)) {
          groupQuickChips = fb.customQuickChips;
        }
      }
    }

    return {
      globalQuickChips,
      groupQuickChips,
      globalCustomFoods,
      coachCustomFoods,
      semanticSearchEnabled: Boolean(metaMeals?.semanticSearchEnabled),
    };
  } catch {
    return {
      globalQuickChips: [],
      groupQuickChips: [],
      globalCustomFoods: [],
      coachCustomFoods: {},
      semanticSearchEnabled: false,
    };
  }
}

export interface SystemMetaShape {
  coaches?: CoachProfile[];
  groups?: TraineeGroup[];
  coachInviteCode?: string;
  globalQuickChips?: QuickContextChip[];
  globalCustomFoods?: CustomFoodItem[];
  coachCustomFoods?: Record<string, CustomFoodItem[]>;
  coachPushSettings?: Record<string, CoachPushSubscriptionSettings>;
  appReleasePolicy?: AppReleasePolicy;
  showScraperSourcesToAdmin?: boolean;
  semanticSearchEnabled?: boolean;
  userClientVersions?: Record<string, UserClientVersionInfo>;
  appUpdatePushHistory?: AppUpdatePushHistoryEntry[];
}

export async function mutateSystemMetaBackup(
  buildPartial: (currentMeta: SystemMetaShape) => SystemMetaShape | null
): Promise<{ ok: boolean; error?: string; meta?: SystemMetaShape }> {
  const run = async (): Promise<{
    ok: boolean;
    error?: string;
    meta?: SystemMetaShape;
  }> => {
    if (!supabase) return { ok: false, error: 'Supabase client not configured' };

    const { data: existing, error: readErr } = await supabase
      .from('nutrition_templates')
      .select('*')
      .eq('id', SYSTEM_META_TEMPLATE_ID)
      .maybeSingle();

    const currentMeta: SystemMetaShape =
      existing && existing.meals && typeof existing.meals === 'object'
        ? (existing.meals as SystemMetaShape)
        : {};

    const partial = buildPartial(currentMeta);
    if (!partial) {
      return { ok: true, meta: currentMeta };
    }

    const mergedMeta: SystemMetaShape = {
      coaches:
        partial.coaches !== undefined
          ? partial.coaches
          : currentMeta.coaches || [],
      groups:
        partial.groups !== undefined
          ? partial.groups
          : currentMeta.groups || [],
      coachInviteCode:
        partial.coachInviteCode !== undefined
          ? partial.coachInviteCode
          : currentMeta.coachInviteCode,
      globalQuickChips:
        partial.globalQuickChips !== undefined
          ? partial.globalQuickChips
          : currentMeta.globalQuickChips || [],
      globalCustomFoods:
        partial.globalCustomFoods !== undefined
          ? partial.globalCustomFoods
          : currentMeta.globalCustomFoods || [],
      coachCustomFoods:
        partial.coachCustomFoods !== undefined
          ? partial.coachCustomFoods
          : currentMeta.coachCustomFoods || {},
      coachPushSettings:
        partial.coachPushSettings !== undefined
          ? partial.coachPushSettings
          : currentMeta.coachPushSettings || {},
      appReleasePolicy:
        partial.appReleasePolicy !== undefined
          ? partial.appReleasePolicy
          : currentMeta.appReleasePolicy,
      showScraperSourcesToAdmin:
        partial.showScraperSourcesToAdmin !== undefined
          ? partial.showScraperSourcesToAdmin
          : currentMeta.showScraperSourcesToAdmin,
      semanticSearchEnabled:
        partial.semanticSearchEnabled !== undefined
          ? partial.semanticSearchEnabled
          : currentMeta.semanticSearchEnabled,
      userClientVersions:
        partial.userClientVersions !== undefined
          ? partial.userClientVersions
          : currentMeta.userClientVersions || {},
      appUpdatePushHistory:
        partial.appUpdatePushHistory !== undefined
          ? partial.appUpdatePushHistory
          : currentMeta.appUpdatePushHistory || [],
    };

    const attempts: Record<string, unknown>[] = [
      {
        id: SYSTEM_META_TEMPLATE_ID,
        name: '__SYSTEM_META__',
        description: 'System backup for coaches and groups',
        day_type: 'workout',
        tolerance_percent: 10,
        owner_coach_id: 'coach-admin',
        meals: mergedMeta,
        updated_at: new Date().toISOString(),
      },
      {
        id: SYSTEM_META_TEMPLATE_ID,
        name: '__SYSTEM_META__',
        description: 'System backup for coaches and groups',
        day_type: 'workout',
        tolerance_percent: 10,
        meals: mergedMeta,
        updated_at: new Date().toISOString(),
      },
      {
        id: SYSTEM_META_TEMPLATE_ID,
        name: '__SYSTEM_META__',
        day_type: 'workout',
        tolerance_percent: 10,
        meals: mergedMeta,
      },
    ];

    let lastErr: SbErrorLike = readErr;
    for (const row of attempts) {
      const { error } = await supabase
        .from('nutrition_templates')
        .upsert([row], { onConflict: 'id' });
      if (!error) {
        return { ok: true, meta: mergedMeta };
      }
      lastErr = error;
    }

    return {
      ok: false,
      error: formatSupabaseError('nutrition_templates(meta)', lastErr),
    };
  };

  const queued = metaWriteQueue.then(run, run);
  metaWriteQueue = queued.then(
    () => undefined,
    () => undefined
  );
  return queued;
}

export async function saveSystemMetaBackup(
  partial: SystemMetaShape
): Promise<{ ok: boolean; error?: string }> {
  const res = await mutateSystemMetaBackup(() => partial);
  return { ok: res.ok, error: res.error };
}

let clientVersionsWriteQueue: Promise<void> = Promise.resolve();

export async function recordUserClientVersionInSupabase(
  key: string,
  info: UserClientVersionInfo
): Promise<void> {
  if (!supabase) return;
  const run = async (): Promise<void> => {
    if (!supabase) return;
    const { data: dedicatedRow } = await supabase
      .from('nutrition_templates')
      .select('meals')
      .eq('id', SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID)
      .maybeSingle();

    let existingMap: Record<string, UserClientVersionInfo> =
      (
        dedicatedRow?.meals as
          | { userClientVersions?: Record<string, UserClientVersionInfo> }
          | undefined
      )?.userClientVersions || {};

    if (!dedicatedRow && Object.keys(existingMap).length === 0) {
      const { data: legacyRow } = await supabase
        .from('nutrition_templates')
        .select('meals')
        .eq('id', SYSTEM_META_TEMPLATE_ID)
        .maybeSingle();
      const legacyMap = (
        legacyRow?.meals as
          | { userClientVersions?: Record<string, UserClientVersionInfo> }
          | undefined
      )?.userClientVersions;
      if (legacyMap && typeof legacyMap === 'object') {
        existingMap = legacyMap;
      }
    }

    const prev = existingMap[key];
    if (prev) {
      const prevTs = Date.parse(prev.updatedAt || '');
      const sameVersion =
        prev.platform === info.platform &&
        (prev.appVersionCode ?? null) === (info.appVersionCode ?? null) &&
        (prev.appVersionName ?? null) === (info.appVersionName ?? null) &&
        (prev.webBuildId ?? null) === (info.webBuildId ?? null);
      if (sameVersion && Number.isFinite(prevTs) && Date.now() - prevTs < 30 * 60_000) {
        return;
      }
    }

    const payload = {
      userClientVersions: {
        ...existingMap,
        [key]: info,
      },
    };
    await supabase.from('nutrition_templates').upsert(
      [
        {
          id: SYSTEM_CLIENT_VERSIONS_TEMPLATE_ID,
          name: '__CLIENT_VERSIONS__',
          description: 'Client versions telemetry (isolated from system meta stamp)',
          day_type: 'workout',
          tolerance_percent: 10,
          owner_coach_id: 'coach-admin',
          meals: payload,
          updated_at: new Date().toISOString(),
        },
      ],
      { onConflict: 'id' }
    );
  };

  const queued = clientVersionsWriteQueue.then(run, run);
  clientVersionsWriteQueue = queued.then(
    () => undefined,
    () => undefined
  );
  await queued;
}

export async function appendAppUpdatePushHistoryInSupabase(
  entry: AppUpdatePushHistoryEntry
): Promise<AppUpdatePushHistoryEntry[]> {
  const res = await mutateSystemMetaBackup((current) => {
    const prevList = Array.isArray(current.appUpdatePushHistory)
      ? current.appUpdatePushHistory
      : [];
    return {
      appUpdatePushHistory: [entry, ...prevList].slice(0, 25),
    };
  });
  return res.meta?.appUpdatePushHistory || [entry];
}

export async function saveCoachInviteCodeToSupabase(
  coachInviteCode: string
) {
  const res = await saveSystemMetaBackup({ coachInviteCode });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase coach invite code save failed');
  }
}

export async function saveGlobalQuickChipsToSupabase(
  globalQuickChips: QuickContextChip[]
) {
  const res = await saveSystemMetaBackup({ globalQuickChips });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase global quick chips save failed');
  }
}

export async function saveGlobalCustomFoodsToSupabase(
  globalCustomFoods: CustomFoodItem[]
) {
  const res = await saveSystemMetaBackup({ globalCustomFoods });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase global custom foods save failed');
  }
}

export async function saveCoachCustomFoodsToSupabase(
  coachCustomFoods: Record<string, CustomFoodItem[]>
) {
  const res = await saveSystemMetaBackup({ coachCustomFoods });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase coach custom foods save failed');
  }
}

export async function saveCoachPushSettingsToSupabase(
  coachPushSettings: Record<string, CoachPushSubscriptionSettings>
) {
  const res = await saveSystemMetaBackup({ coachPushSettings });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase coach push settings save failed');
  }
}

export async function saveAppReleasePolicyToSupabase(
  appReleasePolicy: AppReleasePolicy
) {
  const res = await saveSystemMetaBackup({ appReleasePolicy });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase app release policy save failed');
  }
}

export async function saveShowScraperSourcesToSupabase(
  showScraperSourcesToAdmin: boolean
) {
  const res = await saveSystemMetaBackup({ showScraperSourcesToAdmin });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase admin visibility setting save failed');
  }
}

export async function saveSemanticSearchEnabledToSupabase(
  semanticSearchEnabled: boolean
) {
  const res = await saveSystemMetaBackup({ semanticSearchEnabled });
  if (!res.ok) {
    throw new Error(res.error || 'Supabase semantic search setting save failed');
  }
}

/**
 * קריאה קלת משקל של מתג החיפוש הסמנטי מתוך שורת המטה בלבד (ללא טעינת כל טבלאות האפליקציה).
 */
export async function loadSemanticSearchEnabledFromSupabase(): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { data, error } = await supabase
      .from('nutrition_templates')
      .select('meals')
      .eq('id', SYSTEM_META_TEMPLATE_ID)
      .maybeSingle();
    if (error || !data || !data.meals || typeof data.meals !== 'object') {
      return false;
    }
    return Boolean((data.meals as { semanticSearchEnabled?: boolean }).semanticSearchEnabled);
  } catch {
    return false;
  }
}

export async function saveCoachesToSupabase(
  coaches: CoachProfile[],
  options?: { skipMetaBackup?: boolean }
) {
  if (!supabase) return;

  const backupRes = options?.skipMetaBackup
    ? { ok: false, error: undefined }
    : await saveSystemMetaBackup({ coaches });

  if (coaches.length === 0) return;

  const sessionAwareRows = coaches.map((c) => ({
    id: c.id,
    email: c.email,
    password: c.password || '',
    name: c.name,
    avatar: c.avatar,
    phone: c.phone,
    invite_code: c.inviteCode,
    status: c.status,
    session_version: Math.max(1, Number(c.sessionVersion) || 1),
    ...(c.lastSeenAt ? { last_seen_at: c.lastSeenAt } : {}),
    onboarding: c.onboarding || {},
    updated_at: new Date().toISOString(),
  }));

  const withSv = await supabase
    .from('coaches')
    .upsert(sessionAwareRows, { onConflict: 'id' });
  if (!withSv.error) return;

  const fullRows = coaches.map((c) => ({
    id: c.id,
    email: c.email,
    password: c.password || '',
    name: c.name,
    avatar: c.avatar,
    phone: c.phone,
    invite_code: c.inviteCode,
    status: c.status,
    onboarding: c.onboarding || {},
    updated_at: new Date().toISOString(),
  }));

  const first = await supabase
    .from('coaches')
    .upsert(fullRows, { onConflict: 'id' });
  if (!first.error) return;

  const legacyRows = coaches.map((c) => ({
    id: c.id,
    email: c.email,
    password: c.password || '',
    name: c.name,
    avatar: c.avatar,
    phone: c.phone,
    invite_code: c.inviteCode,
    status: c.status,
    updated_at: new Date().toISOString(),
  }));

  const second = await supabase
    .from('coaches')
    .upsert(legacyRows, { onConflict: 'id' });
  if (!second.error) return;

  const minimalRows = coaches.map((c) => ({
    id: c.id,
    email: c.email,
    password: c.password || '',
    name: c.name,
    invite_code: c.inviteCode,
    status: c.status,
  }));

  const third = await supabase
    .from('coaches')
    .upsert(minimalRows, { onConflict: 'id' });
  if (!third.error) return;

  const finalBackup = options?.skipMetaBackup
    ? await saveSystemMetaBackup({ coaches })
    : backupRes;

  if (!finalBackup.ok) {
    const details = [
      formatSupabaseError('coaches', third.error),
      finalBackup.error,
    ]
      .filter(Boolean)
      .join(' | ');
    throw new Error(details || 'Supabase coaches upsert failed');
  }
}

export async function loadTraineeIdsInGroupFromSupabase(
  groupId: string
): Promise<{ ids: string[]; error?: string }> {
  if (!supabase || !groupId) return { ids: [] };
  const { data, error } = await supabase
    .from('trainees')
    .select('id')
    .eq('group_id', groupId);
  if (error) {
    return { ids: [], error: formatSupabaseError('trainees', error) };
  }
  return {
    ids: Array.isArray(data) ? data.map((r) => String(r.id)).filter(Boolean) : [],
  };
}

export async function loadTraineeIdsForCoachFromSupabase(
  coachId: string,
  includeAll = false
): Promise<{ ids: string[]; error?: string }> {
  if (!supabase || (!coachId && !includeAll)) return { ids: [] };
  if (includeAll) {
    const { data, error } = await supabase.from('trainees').select('id');
    if (error) {
      return { ids: [], error: formatSupabaseError('trainees', error) };
    }
    return {
      ids: Array.isArray(data) ? data.map((r) => String(r.id)).filter(Boolean) : [],
    };
  }
  const { data, error } = await supabase
    .from('trainees')
    .select('id, primary_coach_id, shared_coach_ids');
  if (error) {
    return { ids: [], error: formatSupabaseError('trainees', error) };
  }
  const ids = (Array.isArray(data) ? data : [])
    .filter((r) => {
      const primary = String(r.primary_coach_id || '');
      const shared = Array.isArray(r.shared_coach_ids) ? r.shared_coach_ids : [];
      return primary === coachId || shared.includes(coachId);
    })
    .map((r) => String(r.id))
    .filter(Boolean);
  return { ids };
}

export async function deleteCoachFromSupabase(coachId: string) {
  if (!supabase) return;
  await supabase.from('coaches').delete().eq('id', coachId);
  await mutateSystemMetaBackup((cur) => ({
    coaches: (cur.coaches || []).filter((c) => c.id !== coachId),
  }));
}

export async function saveGroupsToSupabase(
  groups: TraineeGroup[],
  options?: { skipMetaBackup?: boolean }
) {
  if (!supabase) return;
  const backupRes = options?.skipMetaBackup
    ? { ok: false, error: undefined }
    : await saveSystemMetaBackup({ groups });
  if (groups.length === 0) return;

  const rows = groups.map((g) => ({
    id: g.id,
    name: g.name,
    color: g.color,
    owner_coach_id: g.ownerCoachId,
    custom_quick_chips: g.customQuickChips || [],
    updated_at: new Date().toISOString(),
  }));
  const first = await supabase
    .from('trainee_groups')
    .upsert(rows, { onConflict: 'id' });
  if (!first.error) return;

  const midRows = groups.map((g) => ({
    id: g.id,
    name: g.name,
    color: g.color,
    owner_coach_id: g.ownerCoachId,
    updated_at: new Date().toISOString(),
  }));
  const mid = await supabase
    .from('trainee_groups')
    .upsert(midRows, { onConflict: 'id' });
  if (!mid.error) return;

  const legacyRows = groups.map((g) => ({
    id: g.id,
    name: g.name,
    color: g.color,
    updated_at: new Date().toISOString(),
  }));
  const second = await supabase
    .from('trainee_groups')
    .upsert(legacyRows, { onConflict: 'id' });
  if (!second.error) return;

  const finalBackup = options?.skipMetaBackup
    ? await saveSystemMetaBackup({ groups })
    : backupRes;

  if (!finalBackup.ok) {
    const details = [
      formatSupabaseError('trainee_groups', second.error),
      finalBackup.error,
    ]
      .filter(Boolean)
      .join(' | ');
    throw new Error(details || 'Supabase groups upsert failed');
  }
}

export async function deleteGroupFromSupabase(groupId: string) {
  if (!supabase) return;
  await supabase.from('trainee_groups').delete().eq('id', groupId);
  await mutateSystemMetaBackup((cur) => ({
    groups: (cur.groups || []).filter((g) => g.id !== groupId),
  }));
}

export async function saveTemplatesToSupabase(templates: NutritionTemplate[]) {
  if (!supabase || templates.length === 0) return;
  const rows = templates.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    day_type: t.dayType,
    tolerance_percent: t.tolerancePercent,
    owner_coach_id: t.ownerCoachId || 'coach-admin',
    meals: t.meals,
    updated_at:
      typeof t.updatedAt === 'string' && t.updatedAt.trim()
        ? t.updatedAt.trim()
        : new Date().toISOString(),
  }));
  const { error } = await supabase
    .from('nutrition_templates')
    .upsert(rows, { onConflict: 'id' });
  if (error) {
    // Fail closed rather than writing without owner_coach_id (which would silently expose personal templates as coach-admin/system)
    throw new Error(formatSupabaseError('nutrition_templates', error));
  }
}

export async function deleteTemplateFromSupabase(templateId: string) {
  if (!supabase) return;
  const { error } = await supabase
    .from('nutrition_templates')
    .delete()
    .eq('id', templateId);
  if (error) {
    throw new Error(formatSupabaseError('nutrition_templates', error));
  }
}

export function packTraineeLogsWithMeta(t: TraineeProfile) {
  return {
    ...t.logs,
    __profile_meta: {
      onboarding: t.onboarding,
      activityTargets: t.activityTargets,
      enableWorkoutRestSplit: Boolean(t.enableWorkoutRestSplit),
      coachAiNotes: t.coachAiNotes || '',
      aiLearnedPreferences: t.aiLearnedPreferences || [],
      showLearnedPreferencesInRecommendations: Boolean(
        t.showLearnedPreferencesInRecommendations
      ),
      weeklyCheckIns: t.weeklyCheckIns || [],
      measurementsHistory: t.measurementsHistory || [],
      observationDates: t.observationDates || [],
      blockedDates: t.blockedDates || [],
      restrictToObservationDaysWhenTodayIsObservation: Boolean(
        t.restrictToObservationDaysWhenTodayIsObservation
      ),
      countObservationInStats: Boolean(t.countObservationInStats),
      activeDateRange: t.activeDateRange,
      ...(t.targetHistory && t.targetHistory.length > 0 ? { targetHistory: t.targetHistory } : {}),
      metricsSchedule: t.metricsSchedule,
      mealCardShortcuts: t.mealCardShortcuts,
      savedMeals: t.savedMeals || [],
      customServingTools: t.customServingTools || [],
      customFoodUnits: t.customFoodUnits || [],
      customFoods: t.customFoods || [],
      recentContextChips: t.recentContextChips || [],
      recentLabelProducts: t.recentLabelProducts || [],
      coachMealAlerts: t.coachMealAlerts || [],
      pendingAiJobs: t.pendingAiJobs || [],
      fcmTokens: t.fcmTokens || [],
      webPushSubscriptions: t.webPushSubscriptions || [],
      pushPreferences: t.pushPreferences || {
        aiMealReady: true,
        coachMessages: true,
      },
      lastForegroundState: t.lastForegroundState,
      pushHistory: t.pushHistory || [],
      primaryCoachId: t.primaryCoachId || 'coach-admin',
      sharedCoachIds: t.sharedCoachIds || [],
      groupId: t.groupId || null,
      sessionVersion: Math.max(1, Number(t.sessionVersion) || 1),
      lastSeenAt: t.lastSeenAt,
      // Without these two lines the keys live only in memory and are dropped on every save.
      recentIdempotencyKeys: t.recentIdempotencyKeys || [],
      recentMcpIdempotencyKeys: t.recentMcpIdempotencyKeys || [],
      agentTokens: t.agentTokens || [],
      agentAccessDisabled: t.agentAccessDisabled === true,
      agentUploads: t.agentUploads || [],
    },
  };
}

function buildTraineeSessionAwareRow(t: TraineeProfile, updatedAtIso: string) {
  return {
    id: t.id,
    // trainees.email is UNIQUE and nullable: an empty string would collide across email-less trainees.
    email: t.email || null,
    password: t.password,
    status: t.status || 'active',
    name: t.name,
    avatar: t.avatar,
    phone: t.phone,
    goal: t.goal,
    current_weight: t.currentWeight,
    target_weight: t.targetWeight,
    tolerance_percent: t.tolerancePercent,
    primary_coach_id: t.primaryCoachId || 'coach-admin',
    shared_coach_ids: t.sharedCoachIds || [],
    group_id: t.groupId || null,
    workout_template: t.workoutTemplate,
    rest_template: t.restTemplate,
    favorite_food_ids: t.favoriteFoodIds,
    weight_history: t.weightHistory,
    measurements_history: t.measurementsHistory || [],
    onboarding: t.onboarding || {},
    observation_dates: t.observationDates || [],
    count_observation_in_stats: Boolean(t.countObservationInStats),
    activity_targets: t.activityTargets || {},
    enable_workout_rest_split: Boolean(t.enableWorkoutRestSplit),
    coach_ai_notes: t.coachAiNotes || '',
    ai_learned_preferences: t.aiLearnedPreferences || [],
    weekly_check_ins: t.weeklyCheckIns || [],
    saved_meals: t.savedMeals || [],
    custom_serving_tools: t.customServingTools || [],
    custom_food_units: t.customFoodUnits || [],
    recent_context_chips: t.recentContextChips || [],
    pending_ai_jobs: t.pendingAiJobs || [],
    logs: packTraineeLogsWithMeta(t),
    session_version: Math.max(1, Number(t.sessionVersion) || 1),
    last_seen_at: t.lastSeenAt || null,
    updated_at: updatedAtIso,
  };
}

/**
 * כתיבה אטומית מוגנת Optimistic CAS של מתאמן בודד למניעת דריסת עדכונים מקבילים
 */
export async function saveSingleTraineeCasToSupabase(
  trainee: TraineeProfile,
  expectedUpdatedAt: string | null
): Promise<{ conflicted: boolean; dbError?: string }> {
  if (!supabase) return { conflicted: false };
  const parsedExpectedMs = expectedUpdatedAt ? new Date(expectedUpdatedAt).getTime() : 0;
  const nextMs = Number.isFinite(parsedExpectedMs)
    ? Math.max(Date.now(), parsedExpectedMs + 1)
    : Date.now();
  const nextUpdatedAt = new Date(nextMs).toISOString();
  if (expectedUpdatedAt) {
    const row = buildTraineeSessionAwareRow(trainee, nextUpdatedAt);
    const { data, error } = await supabase
      .from('trainees')
      .update(row)
      .eq('id', trainee.id)
      .eq('updated_at', expectedUpdatedAt)
      .select('id');
    if (!error) {
      return { conflicted: !data || data.length === 0 };
    }
    if (!isMissingColumnOrSchemaError(error)) {
      return {
        conflicted: true,
        dbError: formatSupabaseError('trainees', error),
      };
    }
    // אם עמודה משנית חסרה בסכמה ישנה, שמירה אטומית עם הגנת updated_at על עמודות הבסיס לפני fallback
    const legacyCas = await supabase
      .from('trainees')
      .update({
        logs: packTraineeLogsWithMeta(trainee),
        updated_at: nextUpdatedAt,
      })
      .eq('id', trainee.id)
      .eq('updated_at', expectedUpdatedAt)
      .select('id');
    if (!legacyCas.error) {
      return { conflicted: !legacyCas.data || legacyCas.data.length === 0 };
    }
  }
  await saveTraineesToSupabase([trainee]);
  return { conflicted: false };
}

export async function saveTraineesToSupabase(trainees: TraineeProfile[]) {
  if (!supabase || trainees.length === 0) return;

  const packLogsWithMeta = packTraineeLogsWithMeta;
  const nowIso = new Date().toISOString();
  const sessionAwareRows = trainees.map((t) =>
    buildTraineeSessionAwareRow(t, nowIso)
  );

  const withSv = await supabase
    .from('trainees')
    .upsert(sessionAwareRows, { onConflict: 'id' });
  if (!withSv.error) return;

  const fullRows = trainees.map((t) => ({
    id: t.id,
    email: t.email || null,
    password: t.password,
    status: t.status || 'active',
    name: t.name,
    avatar: t.avatar,
    phone: t.phone,
    goal: t.goal,
    current_weight: t.currentWeight,
    target_weight: t.targetWeight,
    tolerance_percent: t.tolerancePercent,
    primary_coach_id: t.primaryCoachId || 'coach-admin',
    shared_coach_ids: t.sharedCoachIds || [],
    group_id: t.groupId || null,
    workout_template: t.workoutTemplate,
    rest_template: t.restTemplate,
    favorite_food_ids: t.favoriteFoodIds,
    weight_history: t.weightHistory,
    measurements_history: t.measurementsHistory || [],
    onboarding: t.onboarding || {},
    observation_dates: t.observationDates || [],
    count_observation_in_stats: Boolean(t.countObservationInStats),
    activity_targets: t.activityTargets || {},
    enable_workout_rest_split: Boolean(t.enableWorkoutRestSplit),
    coach_ai_notes: t.coachAiNotes || '',
    ai_learned_preferences: t.aiLearnedPreferences || [],
    weekly_check_ins: t.weeklyCheckIns || [],
    saved_meals: t.savedMeals || [],
    custom_serving_tools: t.customServingTools || [],
    custom_food_units: t.customFoodUnits || [],
    recent_context_chips: t.recentContextChips || [],
    pending_ai_jobs: t.pendingAiJobs || [],
    logs: packLogsWithMeta(t),
    updated_at: new Date().toISOString(),
  }));

  const first = await supabase
    .from('trainees')
    .upsert(fullRows, { onConflict: 'id' });
  if (!first.error) return;

  const schemaV2Rows = trainees.map((t) => ({
    id: t.id,
    email: t.email,
    password: t.password,
    status: t.status || 'active',
    name: t.name,
    avatar: t.avatar,
    phone: t.phone,
    goal: t.goal,
    current_weight: t.currentWeight,
    target_weight: t.targetWeight,
    tolerance_percent: t.tolerancePercent,
    primary_coach_id: t.primaryCoachId || 'coach-admin',
    shared_coach_ids: t.sharedCoachIds || [],
    group_id: t.groupId || null,
    workout_template: t.workoutTemplate,
    rest_template: t.restTemplate,
    favorite_food_ids: t.favoriteFoodIds,
    weight_history: t.weightHistory,
    measurements_history: t.measurementsHistory || [],
    onboarding: t.onboarding || {},
    observation_dates: t.observationDates || [],
    count_observation_in_stats: Boolean(t.countObservationInStats),
    logs: packLogsWithMeta(t),
    updated_at: new Date().toISOString(),
  }));

  const v2 = await supabase
    .from('trainees')
    .upsert(schemaV2Rows, { onConflict: 'id' });
  if (!v2.error) return;

  // ניסיון ביניים: כולל primary_coach_id ו-shared_coach_ids ללא עמודות ההרחבה החדשות
  const midRows = trainees.map((t) => ({
    id: t.id,
    email: t.email,
    password: t.password,
    status: t.status || 'active',
    name: t.name,
    avatar: t.avatar,
    phone: t.phone,
    goal: t.goal,
    current_weight: t.currentWeight,
    target_weight: t.targetWeight,
    tolerance_percent: t.tolerancePercent,
    primary_coach_id: t.primaryCoachId || 'coach-admin',
    shared_coach_ids: t.sharedCoachIds || [],
    workout_template: t.workoutTemplate,
    rest_template: t.restTemplate,
    favorite_food_ids: t.favoriteFoodIds,
    weight_history: t.weightHistory,
    logs: packLogsWithMeta(t),
    updated_at: new Date().toISOString(),
  }));
  const mid = await supabase
    .from('trainees')
    .upsert(midRows, { onConflict: 'id' });
  if (!mid.error) return;

  // גיבוי אוטומטי אם גם עמודות השיוך טרם הורצו ב-SQL Editor: הכל נשמר בתוך logs.__profile_meta!
  const legacyRows = trainees.map((t) => ({
    id: t.id,
    email: t.email,
    password: t.password,
    status: t.status || 'active',
    name: t.name,
    avatar: t.avatar,
    phone: t.phone,
    goal: t.goal,
    current_weight: t.currentWeight,
    target_weight: t.targetWeight,
    tolerance_percent: t.tolerancePercent,
    workout_template: t.workoutTemplate,
    rest_template: t.restTemplate,
    favorite_food_ids: t.favoriteFoodIds,
    weight_history: t.weightHistory,
    logs: packLogsWithMeta(t),
    updated_at: new Date().toISOString(),
  }));
  const legacy = await supabase
    .from('trainees')
    .upsert(legacyRows, { onConflict: 'id' });
  if (legacy.error) {
    throw new Error(formatSupabaseError('trainees', legacy.error));
  }
}

export async function deleteTraineeFromSupabase(traineeId: string) {
  if (!supabase) return;
  const { error } = await supabase.from('trainees').delete().eq('id', traineeId);
  if (error) {
    throw new Error(formatSupabaseError('trainees', error));
  }
}

async function upsertHiddenTemplatePayload(
  id: string,
  description: string,
  payload: unknown
): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: 'Supabase not configured' };
  const now = new Date().toISOString();
  const attempts: Record<string, unknown>[] = [
    {
      id,
      name: '__SYSTEM_SCRAPER__',
      description,
      day_type: 'workout',
      tolerance_percent: 10,
      owner_coach_id: 'coach-admin',
      meals: payload,
      updated_at: now,
    },
    {
      id,
      name: '__SYSTEM_SCRAPER__',
      day_type: 'workout',
      tolerance_percent: 10,
      meals: payload,
    },
  ];
  let lastErr: SbErrorLike = null;
  for (const row of attempts) {
    const { error } = await supabase
      .from('nutrition_templates')
      .upsert([row], { onConflict: 'id' });
    if (!error) return { ok: true };
    lastErr = error;
  }
  return {
    ok: false,
    error: formatSupabaseError(`nutrition_templates(${id})`, lastErr),
  };
}

/**
 * טוען את דוח תקינות הסקרייפרים ואת מאגר המזון המסונכרן מ-Supabase מבלי להכביד על /api/data.
 */
export async function loadScraperSuiteFromSupabase(): Promise<{
  report: ScraperSuiteReport | null;
  catalog: FoodCatalogItem[];
}> {
  if (!supabase) return { report: null, catalog: [] };
  try {
    const { data, error } = await supabase
      .from('nutrition_templates')
      .select('id, meals')
      .in('id', [SCRAPER_META_TEMPLATE_ID, SCRAPER_CATALOG_TEMPLATE_ID]);
    if (error || !Array.isArray(data)) return { report: null, catalog: [] };

    const metaRow = data.find((r) => r.id === SCRAPER_META_TEMPLATE_ID);
    const catalogRow = data.find((r) => r.id === SCRAPER_CATALOG_TEMPLATE_ID);

    const report =
      metaRow?.meals && typeof metaRow.meals === 'object'
        ? (metaRow.meals as ScraperSuiteReport)
        : null;

    const rawCatalogObj =
      catalogRow?.meals && typeof catalogRow.meals === 'object'
        ? (catalogRow.meals as { items?: FoodCatalogItem[] } | FoodCatalogItem[])
        : null;

    const catalog = Array.isArray(rawCatalogObj)
      ? rawCatalogObj
      : Array.isArray(rawCatalogObj?.items)
        ? rawCatalogObj.items
        : [];

    return { report, catalog };
  } catch {
    return { report: null, catalog: [] };
  }
}

export async function saveScraperSuiteMetaToSupabase(
  report: ScraperSuiteReport
): Promise<{ ok: boolean; error?: string }> {
  return upsertHiddenTemplatePayload(
    SCRAPER_META_TEMPLATE_ID,
    'Israeli food scraper health check report',
    report
  );
}

export async function saveScraperSuiteCatalogToSupabase(
  items: FoodCatalogItem[]
): Promise<{ ok: boolean; error?: string }> {
  return upsertHiddenTemplatePayload(
    SCRAPER_CATALOG_TEMPLATE_ID,
    'Synced Israeli food catalog from web scrapers',
    { updatedAt: new Date().toISOString(), count: items.length, items }
  );
}

export async function loadScraperDiagnosticsFromSupabase(): Promise<ScraperDiagnosticsState | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('nutrition_templates')
      .select('id, meals')
      .eq('id', SCRAPER_SKIPPED_DIAGNOSTICS_TEMPLATE_ID)
      .maybeSingle();
    if (error || !data?.meals || typeof data.meals !== 'object') {
      return null;
    }
    return data.meals as ScraperDiagnosticsState;
  } catch {
    return null;
  }
}

export async function saveScraperDiagnosticsToSupabase(
  diagnostics: ScraperDiagnosticsState
): Promise<{ ok: boolean; error?: string }> {
  return upsertHiddenTemplatePayload(
    SCRAPER_SKIPPED_DIAGNOSTICS_TEMPLATE_ID,
    'Skipped scraper item samples and ignored product titles',
    diagnostics
  );
}

// =====================================================================
// טבלת קטלוג המזון המנורמלת והמאונדקסת: public.food_catalog_items
// =====================================================================

const FOOD_CATALOG_SELECT_COLS_LEGACY =
  'id, name, brand, category, barcode, calories, protein, carbs, fat, units, source, source_site_id, source_site_name, source_url, pick_count, updated_at';

const FOOD_CATALOG_SELECT_COLS = `${FOOD_CATALOG_SELECT_COLS_LEGACY}, image_url`;

function isMissingColumnError(err: SbErrorLike): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return code === '42703' || /column .* does not exist/i.test(msg);
}

function isMissingFoodTableError(err: SbErrorLike): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table')
  );
}

function mapSqlRowToFoodCatalogItem(row: Record<string, unknown>): FoodCatalogItem | null {
  const name = String(row.name || '').trim();
  if (!name) return null;
  const per100g = roundMacros({
    calories: Number(row.calories) || 0,
    protein: Number(row.protein) || 0,
    carbs: Number(row.carbs) || 0,
    fat: Number(row.fat) || 0,
  });
  if (!isValidMacroSet(per100g)) return null;

  const rawUnits = Array.isArray(row.units) ? (row.units as FoodUnit[]) : [];
  const units =
    rawUnits.length > 0 ? rawUnits : [{ label: '100 גרם', grams: 100 }];

  const sourceSiteId = row.source_site_id
    ? (String(row.source_site_id) as FoodCatalogSourceId)
    : undefined;
  const resolvedBrand = extractRealBrandFromProduct({
    explicitBrand: row.brand ? String(row.brand) : undefined,
    productName: name,
    sourceSiteId,
  });

  const rawImage = typeof row.image_url === 'string' ? row.image_url.trim() : '';
  const safeImageUrl =
    rawImage &&
    (/^https:\/\//i.test(rawImage) || rawImage.startsWith('/api/media/view?path='))
      ? rawImage
      : undefined;

  return {
    id: String(row.id),
    name,
    ...(resolvedBrand ? { brand: resolvedBrand } : {}),
    category: String(row.category || 'מאגר סופרים'),
    barcode: row.barcode ? String(row.barcode) : undefined,
    ...(safeImageUrl ? { imageDataUrl: safeImageUrl } : {}),
    per100g,
    units,
    source: (row.source as FoodCatalogItem['source']) || 'scraper',
    sourceSiteId,
    sourceSiteName: row.source_site_name ? String(row.source_site_name) : undefined,
    sourceUrl: row.source_url ? String(row.source_url) : undefined,
    pickCount: typeof row.pick_count === 'number' ? row.pick_count : Number(row.pick_count) || 0,
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
  };
}

/**
 * שומר אצוות מוצרי מזון מאומתים לטבלת food_catalog_items באמצעות upsert_food_catalog_batch (אצוות 200):
 * מדלג על שורות זהות לחלוטין (content_hash), משמר image_url מסונכרן, ולא דורס embedding או pick_count.
 */
export async function upsertFoodCatalogItemsToSupabase(
  items: FoodCatalogItem[]
): Promise<{
  ok: boolean;
  tableReady: boolean;
  savedCount: number;
  insertedCount?: number;
  updatedCount?: number;
  skippedUnchangedCount?: number;
  queuedImagesCount?: number;
  error?: string;
}> {
  if (!supabase || items.length === 0) {
    return {
      ok: Boolean(supabase),
      tableReady: true,
      savedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedUnchangedCount: 0,
      queuedImagesCount: 0,
    };
  }

  const dedupedById = new Map<string, Record<string, unknown>>();
  const nowIso = new Date().toISOString();

  for (const item of items) {
    if (!item?.id || !item?.name) continue;
    const rounded = roundMacros(item.per100g);
    if (!isValidMacroSet(rounded)) continue;

    const cleanName = item.name.replace(/\s+/g, ' ').trim().slice(0, 180);
    const extractedBrand = extractRealBrandFromProduct({
      explicitBrand: item.brand,
      productName: cleanName,
      sourceSiteId: item.sourceSiteId,
    });
    const cleanBrand = (extractedBrand || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const cleanCat = (item.category || '').slice(0, 100);
    const cleanBarcode = item.barcode
      ? item.barcode.replace(/[^0-9]/g, '').slice(0, 20) || null
      : null;
    const cleanUnits = Array.isArray(item.units)
      ? item.units.slice(0, 8)
      : [{ label: '100 גרם', grams: 100 }];
    const cleanSourceUrl = item.sourceUrl ? String(item.sourceUrl).slice(0, 500) : null;
    const cleanSourceImg = normalizeHttpImageUrl(item.sourceImageUrl, cleanSourceUrl || undefined) || null;
    const imgHash = computeSourceImageHashClient(cleanSourceImg);
    const contentHash = computeFoodCatalogContentHash({
      name: cleanName,
      brand: cleanBrand,
      category: cleanCat,
      barcode: cleanBarcode,
      per100g: rounded,
      units: cleanUnits,
      sourceUrl: cleanSourceUrl,
    });
    const nameNorm = [normalizeFoodKey(cleanName), normalizeFoodKey(cleanBrand)]
      .filter(Boolean)
      .join(' ')
      .slice(0, 280);

    dedupedById.set(item.id, {
      id: item.id.slice(0, 120),
      name: cleanName,
      name_norm: nameNorm || normalizeFoodKey(cleanName),
      brand: cleanBrand,
      category: cleanCat,
      barcode: cleanBarcode,
      calories: rounded.calories,
      protein: rounded.protein,
      carbs: rounded.carbs,
      fat: rounded.fat,
      units: cleanUnits,
      source: item.source || 'scraper',
      source_site_id: item.sourceSiteId || null,
      source_site_name: item.sourceSiteName || null,
      source_url: cleanSourceUrl,
      source_lastmod: item.sourceLastmod ? String(item.sourceLastmod).slice(0, 80) : null,
      content_hash: contentHash,
      source_image_url: cleanSourceImg,
      source_image_hash: imgHash,
      updated_at: item.updatedAt || nowIso,
    });
  }

  const rows = Array.from(dedupedById.values());
  if (rows.length === 0) {
    return {
      ok: true,
      tableReady: true,
      savedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedUnchangedCount: 0,
      queuedImagesCount: 0,
    };
  }

  // אצוות של 200 פריטים לקריאת RPC אטומית (בטוח למסגרת Statement Timeout)
  const chunks: Record<string, unknown>[][] = [];
  for (let i = 0; i < rows.length; i += 200) {
    chunks.push(rows.slice(i, i + 200));
  }

  let insertedCount = 0;
  let updatedCount = 0;
  let skippedUnchangedCount = 0;
  let queuedImagesCount = 0;
  let rpcMissing = false;

  for (let i = 0; i < chunks.length; i += 2) {
    const wave = chunks.slice(i, i + 2);
    const waveRes = await Promise.all(
      wave.map(async (chunk) => {
        const { data, error } = await supabase!.rpc('upsert_food_catalog_batch', {
          p_items: chunk,
        });
        return { data, error, len: chunk.length };
      })
    );

    for (const r of waveRes) {
      if (r.error) {
        if (isMissingRpcOrTableError(r.error)) {
          rpcMissing = true;
          break;
        }
        if (isMissingFoodTableError(r.error)) {
          return {
            ok: false,
            tableReady: false,
            savedCount: insertedCount + updatedCount,
            error: 'טבלת food_catalog_items טרם נוצרה ב-Supabase',
          };
        }
        return {
          ok: false,
          tableReady: true,
          savedCount: insertedCount + updatedCount,
          error: formatSupabaseError('food_catalog_items', r.error),
        };
      }
      const stat = (r.data || {}) as {
        inserted?: number;
        updated?: number;
        skipped_unchanged?: number;
        queued_images?: number;
      };
      insertedCount += Number(stat.inserted) || 0;
      updatedCount += Number(stat.updated) || 0;
      skippedUnchangedCount += Number(stat.skipped_unchanged) || 0;
      queuedImagesCount += Number(stat.queued_images) || 0;
    }
    if (rpcMissing) break;
  }

  if (!rpcMissing) {
    return {
      ok: true,
      tableReady: true,
      savedCount: insertedCount + updatedCount,
      insertedCount,
      updatedCount,
      skippedUnchangedCount,
      queuedImagesCount,
    };
  }

  // Fallback בטוח אם מיגרציית 20261128 טרם הורצה על DB הפרודקשן
  let legacySaved = 0;
  const legacyRows = rows.map(
    ({
      content_hash: _ch,
      source_image_url: _siu,
      source_image_hash: _sih,
      source_lastmod: _slm,
      ...rest
    }) => rest
  );
  for (let i = 0; i < legacyRows.length; i += 350) {
    const chunk = legacyRows.slice(i, i + 350);
    const { error } = await supabase!
      .from('food_catalog_items')
      .upsert(chunk, { onConflict: 'id' });
    if (error) {
      return {
        ok: false,
        tableReady: !isMissingFoodTableError(error),
        savedCount: legacySaved,
        error: formatSupabaseError('food_catalog_items', error),
      };
    }
    legacySaved += chunk.length;
  }

  return {
    ok: true,
    tableReady: true,
    savedCount: legacySaved,
    updatedCount: legacySaved,
  };
}

function isMissingRpcOrTableError(err: SbErrorLike): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42883' ||
    code === '42P01' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    msg.includes('could not find the function') ||
    msg.includes('does not exist')
  );
}

/**
 * חיפוש היברידי מהיר ישירות מול PostgreSQL ב-Round-Trip יחיד:
 * FTS ('simple' + מוספיות עבריות) + pg_trgm לשגיאות כתיב + מונה פופולריות (pick_count),
 * עם נסיגה בטוחה לשאילתות מאובטחות אם המיגרציה טרם הורצה.
 */
const lastDbWarnAt = new Map<string, number>();
/** One log line per minute and scope, so a DB outage that degrades search to the local catalog is visible in the logs. */
function warnDbErrorThrottled(scope: string, err: unknown): void {
  const now = Date.now();
  if (now - (lastDbWarnAt.get(scope) || 0) < 60_000) return;
  lastDbWarnAt.set(scope, now);
  const msg = err instanceof Error ? err.message : (err as { message?: string } | null)?.message || String(err);
  console.warn(`[supabase] ${scope} failed (results fall back to the local catalog): ${msg}`);
}

export async function searchFoodCatalogSql(opts: {
  query?: string;
  sourceMode?: 'all' | 'retail' | 'moh_gov' | 'openfoodfacts';
  sourceSiteId?: string;
  brand?: string;
  queryEmbeddingText?: string | null;
  semanticWeight?: number;
  limit?: number;
}): Promise<{ items: FoodCatalogItem[]; tableReady: boolean; usedHybridRpc?: boolean; usedSemanticRrf?: boolean; dbError?: boolean }> {
  if (!supabase) return { items: [], tableReady: false };
  const limit = Math.min(60, Math.max(1, opts.limit || 36));
  const qRaw = (opts.query || '').trim();
  const qNorm = normalizeFoodSearchQuery(qRaw);
  const brandFilterRaw =
    opts.brand && opts.brand !== 'all' ? String(opts.brand).trim() : '';
  const brandTermsList = brandFilterRaw
    ? getBrandSearchTerms(brandFilterRaw).slice(0, 6)
    : null;
  const queryEmbeddingText =
    opts.queryEmbeddingText && opts.queryEmbeddingText.trim()
      ? opts.queryEmbeddingText.trim()
      : null;
  const semanticWeight =
    queryEmbeddingText && (opts.semanticWeight ?? 1.0) > 0
      ? Number(opts.semanticWeight ?? 1.0)
      : 0.0;
  const specificSite =
    opts.sourceSiteId &&
    opts.sourceSiteId !== 'all' &&
    opts.sourceSiteId !== 'local' &&
    opts.sourceSiteId !== 'retail' &&
    opts.sourceSiteId !== 'moh_gov' &&
    opts.sourceSiteId !== 'favorites_recent'
      ? opts.sourceSiteId
      : null;

  const sourceMode =
    opts.sourceMode ||
    (opts.sourceSiteId === 'retail'
      ? 'retail'
      : opts.sourceSiteId === 'moh_gov'
      ? 'moh_gov'
      : opts.sourceSiteId === 'openfoodfacts'
      ? 'openfoodfacts'
      : 'all');

  try {
    // ניסיון ראשון: ה-RPC המורחב (תומך בסינון מותג + halfvec RRF סמנטי כשמופעל)
    const { data: upgradedRows, error: upgradedErr } = await supabase.rpc(
      'search_food_catalog_hybrid',
      {
        q_raw: qRaw,
        q_norm: qNorm,
        source_mode: sourceMode,
        source_site: specificSite,
        max_rows: limit,
        brand_terms: brandTermsList && brandTermsList.length > 0 ? brandTermsList : null,
        query_embedding_text: queryEmbeddingText,
        semantic_weight: semanticWeight,
      }
    );

    if (!upgradedErr && Array.isArray(upgradedRows)) {
      const items = upgradedRows
        .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
        .filter((x): x is FoodCatalogItem => Boolean(x));
      return {
        items,
        tableReady: true,
        usedHybridRpc: true,
        usedSemanticRrf: Boolean(queryEmbeddingText && semanticWeight > 0),
      };
    }

    if (upgradedErr && !isMissingRpcOrTableError(upgradedErr)) {
      return {
        items: [],
        tableReady: !isMissingFoodTableError(upgradedErr),
        usedHybridRpc: false,
      };
    }

    // נתיב גיבוי תואם-לאחור (אם המיגרציה 20261126 טרם הורצה):
    if (brandFilterRaw) {
      let req = supabase
        .from('food_catalog_items')
        .select(FOOD_CATALOG_SELECT_COLS);
      if (specificSite) {
        req = req.eq('source_site_id', specificSite);
      } else if (sourceMode === 'retail') {
        req = req.neq('source_site_id', 'moh_gov');
      } else if (sourceMode === 'moh_gov') {
        req = req.eq('source_site_id', 'moh_gov');
      } else if (sourceMode === 'openfoodfacts') {
        req = req.eq('source_site_id', 'openfoodfacts');
      }

      if (/^[0-9]{6,16}$/.test(qRaw)) {
        req = req.or(`barcode.eq.${qRaw},id.eq.shufersal-P_${qRaw}`);
      } else if (qNorm) {
        for (const tok of qNorm.split(/\s+/).filter(Boolean).slice(0, 4)) {
          const safeTok = escapeSqlLikePattern(tok);
          req = tok.length <= 2
            ? req.ilike('name_norm', `${safeTok}%`)
            : req.ilike('name_norm', `%${safeTok}%`);
        }
      }

      const brandTerms = (brandTermsList || []).slice(0, 4);
      const orClauses: string[] = [];
      for (const term of brandTerms) {
        const cleanTerm = escapeSqlLikePattern(term.replace(/[,()]/g, ' ').trim());
        const normTerm = escapeSqlLikePattern(normalizeFoodKey(term));
        if (cleanTerm) orClauses.push(`brand.ilike.%${cleanTerm}%`);
        if (normTerm && normTerm.length >= 2) orClauses.push(`name_norm.ilike.%${normTerm}%`);
      }
      if (orClauses.length > 0) {
        req = req.or(orClauses.join(','));
      }

      const { data, error } = await req
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (error) {
        return { items: [], tableReady: !isMissingFoodTableError(error), usedHybridRpc: false };
      }
      const items = (data || [])
        .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
        .filter((x): x is FoodCatalogItem => Boolean(x));
      return { items, tableReady: true, usedHybridRpc: false };
    }

    const { data: rpcRows, error: rpcErr } = await supabase.rpc(
      'search_food_catalog_hybrid',
      {
        q_raw: qRaw,
        q_norm: qNorm,
        source_mode: sourceMode,
        source_site: specificSite,
        max_rows: limit,
      }
    );

    if (!rpcErr && Array.isArray(rpcRows)) {
      const items = rpcRows
        .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
        .filter((x): x is FoodCatalogItem => Boolean(x));
      return { items, tableReady: true, usedHybridRpc: true };
    }

    if (rpcErr && !isMissingRpcOrTableError(rpcErr)) {
      return {
        items: [],
        tableReady: !isMissingFoodTableError(rpcErr),
        usedHybridRpc: false,
      };
    }

    // Fallback בטוח אם פונקציית ה-RPC טרם הורצה ב-SQL Editor
    const runFilteredQuery = async (mode: 'exact_site' | 'retail_only' | 'moh_only', rowLimit: number) => {
      let req = supabase!
        .from('food_catalog_items')
        .select(FOOD_CATALOG_SELECT_COLS);

      if (mode === 'exact_site' && specificSite) {
        req = req.eq('source_site_id', specificSite);
      } else if (mode === 'retail_only') {
        req = req.neq('source_site_id', 'moh_gov');
      } else if (mode === 'moh_only') {
        req = req.eq('source_site_id', 'moh_gov');
      }

      if (/^[0-9]{6,16}$/.test(qRaw)) {
        req = req.or(`barcode.eq.${qRaw},id.eq.shufersal-P_${qRaw}`);
      } else if (qNorm) {
        const tokens = qNorm.split(/\s+/).filter((t) => t.length >= 1).slice(0, 4);
        for (const tok of tokens) {
          const safeTok = escapeSqlLikePattern(tok);
          // טוקנים קצרים (<3) נמנעים מ-% שמאט GIN ומבצעים התאמת תחילה ממוקדת
          req = tok.length <= 2
            ? req.ilike('name_norm', `${safeTok}%`)
            : req.ilike('name_norm', `%${safeTok}%`);
        }
      }

      return req.order('updated_at', { ascending: false }).limit(rowLimit);
    };

    if (specificSite || sourceMode === 'moh_gov' || sourceMode === 'openfoodfacts') {
      const modeArg =
        specificSite
          ? 'exact_site'
          : sourceMode === 'moh_gov'
          ? 'moh_only'
          : 'retail_only';
      let req = supabase!
        .from('food_catalog_items')
        .select(FOOD_CATALOG_SELECT_COLS);
      if (specificSite) req = req.eq('source_site_id', specificSite);
      else if (modeArg === 'moh_only') req = req.eq('source_site_id', 'moh_gov');
      else req = req.eq('source_site_id', 'openfoodfacts');

      if (/^[0-9]{6,16}$/.test(qRaw)) {
        req = req.or(`barcode.eq.${qRaw},id.eq.shufersal-P_${qRaw}`);
      } else if (qNorm) {
        for (const tok of qNorm.split(/\s+/).filter(Boolean).slice(0, 4)) {
          const safeTok = escapeSqlLikePattern(tok);
          req = tok.length <= 2
            ? req.ilike('name_norm', `${safeTok}%`)
            : req.ilike('name_norm', `%${safeTok}%`);
        }
      }
      const { data, error } = await req.order('updated_at', { ascending: false }).limit(limit);
      if (error) {
        if (!isMissingFoodTableError(error)) warnDbErrorThrottled('searchFoodCatalogSql', error);
        return { items: [], tableReady: !isMissingFoodTableError(error), dbError: !isMissingFoodTableError(error) };
      }
      const items = (data || [])
        .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
        .filter((x): x is FoodCatalogItem => Boolean(x));
      return { items, tableReady: true, usedHybridRpc: false };
    }

    if (sourceMode === 'retail') {
      const { data, error } = await runFilteredQuery('retail_only', limit);
      if (error) {
        if (!isMissingFoodTableError(error)) warnDbErrorThrottled('searchFoodCatalogSql', error);
        return { items: [], tableReady: !isMissingFoodTableError(error), dbError: !isMissingFoodTableError(error) };
      }
      const items = (data || [])
        .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
        .filter((x): x is FoodCatalogItem => Boolean(x));
      return { items, tableReady: true, usedHybridRpc: false };
    }

    const [retailRes, mohRes] = await Promise.all([
      runFilteredQuery('retail_only', Math.min(48, Math.ceil(limit * 0.8))),
      runFilteredQuery('moh_only', Math.min(20, Math.ceil(limit * 0.4))),
    ]);

    if (retailRes.error && isMissingFoodTableError(retailRes.error)) {
      return { items: [], tableReady: false };
    }

    const combinedRows = [...(retailRes.data || []), ...(mohRes.data || [])];
    const items = combinedRows
      .map((r) => mapSqlRowToFoodCatalogItem(r as Record<string, unknown>))
      .filter((x): x is FoodCatalogItem => Boolean(x));

    return { items, tableReady: true, usedHybridRpc: false };
  } catch (err) {
    warnDbErrorThrottled('searchFoodCatalogSql', err);
    return { items: [], tableReady: false, dbError: true };
  }
}

export async function fetchFoodCatalogItemByIdSql(
  itemId: string
): Promise<FoodCatalogItem | null> {
  const cleanId = String(itemId || '').trim().slice(0, 120);
  if (!supabase || !cleanId) return null;
  try {
    let { data, error } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS)
      .eq('id', cleanId)
      .maybeSingle();
    if (error && isMissingColumnError(error)) {
      const legacy = await supabase
        .from('food_catalog_items')
        .select(FOOD_CATALOG_SELECT_COLS_LEGACY)
        .eq('id', cleanId)
        .maybeSingle();
      data = legacy.data as unknown as typeof data;
      error = legacy.error;
    }
    if (error || !data) return null;
    return mapSqlRowToFoodCatalogItem(data as Record<string, unknown>);
  } catch {
    return null;
  }
}

/**
 * שכבה 1 (Pre-Scrape Guard): שולף נתוני השוואה קיימים לפי רשימת IDs או כתובות מקור
 * כדי שסקרייפרים ידלגו מראש על דפי HTML של מוצרים שכבר קיימים ומלאים ב-DB.
 */
export async function loadCatalogCompareMapFromSupabase(keys: {
  ids?: string[];
  sourceUrls?: string[];
}): Promise<Map<string, ExistingCatalogCompareEntry>> {
  const result = new Map<string, ExistingCatalogCompareEntry>();
  if (!supabase) return result;

  const cleanIds = Array.from(new Set((keys.ids || []).filter(Boolean))).slice(0, 250);
  const cleanUrls = Array.from(new Set((keys.sourceUrls || []).filter(Boolean))).slice(0, 250);
  if (cleanIds.length === 0 && cleanUrls.length === 0) return result;

  const cols =
    'id, source_url, content_hash, source_image_hash, image_status, image_url, data_completeness, source_lastmod, updated_at, source_site_id';

  const queries: PromiseLike<{ data: unknown[] | null; error: SbErrorLike }>[] = [];
  if (cleanIds.length > 0) {
    queries.push(
      supabase.from('food_catalog_items').select(cols).in('id', cleanIds)
    );
  }
  if (cleanUrls.length > 0) {
    queries.push(
      supabase.from('food_catalog_items').select(cols).in('source_url', cleanUrls)
    );
  }

  try {
    const responses = await Promise.all(queries);
    for (const r of responses) {
      if (r.error || !Array.isArray(r.data)) continue;
      for (const raw of r.data as Record<string, unknown>[]) {
        const id = String(raw.id || '').trim();
        if (!id) continue;
        const entry: ExistingCatalogCompareEntry = {
          id,
          sourceUrl: raw.source_url ? String(raw.source_url) : undefined,
          contentHash: raw.content_hash ? String(raw.content_hash) : null,
          sourceImageHash: raw.source_image_hash ? String(raw.source_image_hash) : null,
          imageStatus: raw.image_status ? String(raw.image_status) : null,
          imageUrl: raw.image_url ? String(raw.image_url) : null,
          dataCompleteness: Number(raw.data_completeness) || 0,
          sourceLastmod: raw.source_lastmod ? String(raw.source_lastmod) : null,
          updatedAtMs: raw.updated_at ? Date.parse(String(raw.updated_at)) || 0 : 0,
          sourceSiteId: raw.source_site_id ? String(raw.source_site_id) : null,
        };
        result.set(id, entry);
        if (entry.sourceUrl) {
          result.set(entry.sourceUrl, entry);
        }
      }
    }
  } catch {
    // Graceful skip if migration hasn't added compare columns yet
  }

  return result;
}

/** Fallback when the DB lease RPC is missing / Supabase is not configured: at least one process never overlaps itself. */
const memoryLeases = new Map<string, { owner: string; until: number }>();

export function acquireMemoryLease(sourceId: string, owner: string, ttlSeconds: number, now = Date.now()): boolean {
  const cur = memoryLeases.get(sourceId);
  if (cur && cur.until > now && cur.owner !== owner) return false;
  memoryLeases.set(sourceId, { owner, until: now + Math.max(1, ttlSeconds) * 1000 });
  return true;
}

export function releaseMemoryLease(sourceId: string, owner: string): void {
  if (memoryLeases.get(sourceId)?.owner === owner) memoryLeases.delete(sourceId);
}

export async function acquireScraperCheckpointLeaseSql(
  sourceId: string,
  lockOwner: string,
  ttlSeconds = 300
): Promise<{
  acquired: boolean;
  cursorState: Record<string, unknown>;
  cycleCount: number;
  tableReady: boolean;
}> {
  if (!supabase) {
    return { acquired: acquireMemoryLease(sourceId, lockOwner, ttlSeconds), cursorState: {}, cycleCount: 0, tableReady: false };
  }
  try {
    const { data, error } = await supabase.rpc('acquire_scraper_checkpoint_lease', {
      p_source_id: sourceId,
      p_lock_owner: lockOwner,
      p_ttl_seconds: ttlSeconds,
    });
    if (error) {
      if (isMissingRpcOrTableError(error)) {
        // migration not applied: no cross-process lock available, but this process still never overlaps itself
        return { acquired: acquireMemoryLease(sourceId, lockOwner, ttlSeconds), cursorState: {}, cycleCount: 0, tableReady: false };
      }
      return { acquired: false, cursorState: {}, cycleCount: 0, tableReady: true };
    }
    const obj = (data || {}) as {
      acquired?: boolean;
      cursorState?: Record<string, unknown>;
      cycleCount?: number;
    };
    return {
      acquired: Boolean(obj.acquired),
      cursorState: obj.cursorState && typeof obj.cursorState === 'object' ? obj.cursorState : {},
      cycleCount: Number(obj.cycleCount) || 0,
      tableReady: true,
    };
  } catch {
    return { acquired: false, cursorState: {}, cycleCount: 0, tableReady: false };
  }
}

export async function releaseScraperCheckpointLeaseSql(
  sourceId: string,
  lockOwner: string
): Promise<void> {
  releaseMemoryLease(sourceId, lockOwner);
  if (!supabase) return;
  try {
    await supabase.rpc('release_scraper_checkpoint_lease', {
      p_source_id: sourceId,
      p_lock_owner: lockOwner,
    });
  } catch {
    // ignore if table/RPC not migrated yet
  }
}

export async function saveScraperCheckpointProgressSql(params: {
  sourceId: string;
  lockOwner?: string;
  cursorState: Record<string, unknown>;
  status: 'idle' | 'in_progress' | 'completed' | 'error';
  insertedCount: number;
  updatedCount: number;
  skippedCount: number;
  totalInSource?: number;
  completedFullCycle?: boolean;
  lastError?: string | null;
  runnerHost?: string;
}): Promise<void> {
  if (!supabase) return;
  const nowIso = new Date().toISOString();
  try {
    let prevCycles = 0;
    if (params.completedFullCycle) {
      const { data: existing } = await supabase
        .from('scraper_sync_checkpoints')
        .select('cycle_count')
        .eq('source_id', params.sourceId)
        .maybeSingle();
      prevCycles = Number((existing as { cycle_count?: number } | null)?.cycle_count) || 0;
    }

    await supabase.from('scraper_sync_checkpoints').upsert(
      {
        source_id: params.sourceId,
        cursor_state: params.cursorState || {},
        status: params.status,
        last_run_at: nowIso,
        ...(params.completedFullCycle
          ? {
              completed_full_cycle_at: nowIso,
              cycle_count: prevCycles + 1,
            }
          : {}),
        last_inserted_count: Math.max(0, Math.round(params.insertedCount)),
        last_updated_count: Math.max(0, Math.round(params.updatedCount)),
        last_skipped_count: Math.max(0, Math.round(params.skippedCount)),
        ...(params.totalInSource !== undefined
          ? { total_items_in_source: Math.max(0, Math.round(params.totalInSource)) }
          : {}),
        last_error: params.lastError ? String(params.lastError).slice(0, 300) : null,
        runner_host: params.runnerHost ? String(params.runnerHost).slice(0, 60) : null,
      },
      { onConflict: 'source_id' }
    );
  } catch {
    // ignore if table not migrated yet
  }
}

export async function loadScraperCheckpointsSql(): Promise<ScraperCheckpointSummary[]> {
  if (!supabase) return [];
  try {
    const { data, error } = await supabase
      .from('scraper_sync_checkpoints')
      .select(
        'source_id, status, last_run_at, completed_full_cycle_at, last_inserted_count, last_updated_count, last_skipped_count, total_items_in_source, cycle_count, runner_host, last_error'
      )
      .order('last_run_at', { ascending: false });
    if (error || !Array.isArray(data)) return [];
    return (data as Record<string, unknown>[]).map((r) => ({
      sourceId: String(r.source_id || ''),
      status:
        r.status === 'in_progress' || r.status === 'completed' || r.status === 'error'
          ? r.status
          : 'idle',
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      completedFullCycleAt: r.completed_full_cycle_at
        ? String(r.completed_full_cycle_at)
        : null,
      lastInsertedCount: Number(r.last_inserted_count) || 0,
      lastUpdatedCount: Number(r.last_updated_count) || 0,
      lastSkippedCount: Number(r.last_skipped_count) || 0,
      totalItemsInSource: Number(r.total_items_in_source) || 0,
      cycleCount: Number(r.cycle_count) || 0,
      runnerHost: r.runner_host ? String(r.runner_host) : null,
      lastError: r.last_error ? String(r.last_error) : null,
    }));
  } catch {
    return [];
  }
}

export async function incrementFoodPickCountsSql(foodIds: string[]): Promise<void> {
  if (!supabase || !foodIds || foodIds.length === 0) return;
  const cleanIds = Array.from(
    new Set(foodIds.map((id) => String(id || '').trim()).filter((id) => id.length > 0 && id.length <= 120))
  ).slice(0, 20);
  if (cleanIds.length === 0) return;
  try {
    await supabase.rpc('increment_food_pick_counts', { food_ids: cleanIds });
  } catch {
    // ignore if RPC migration not applied yet
  }
}

export async function getUserFoodHistorySql(
  userId: string,
  limit = 80
): Promise<{ items: UserFoodHistoryItem[]; tableReady: boolean }> {
  const cleanUid = String(userId || '').trim();
  if (!supabase || !cleanUid) return { items: [], tableReady: false };
  try {
    const safeLimit = Math.min(120, Math.max(10, limit));
    let { data, error } = await supabase
      .from('user_food_history')
      .select(
        'user_id, food_key, catalog_id, name, brand, category, barcode, calories, protein, carbs, fat, units, last_unit_label, last_grams, source, source_site_id, source_site_name, source_url, image_url, action_kind, use_count, last_used_at'
      )
      .eq('user_id', cleanUid)
      .order('last_used_at', { ascending: false })
      .limit(safeLimit);

    if (error && isMissingColumnError(error)) {
      const legacy = await supabase
        .from('user_food_history')
        .select(
          'user_id, food_key, catalog_id, name, brand, category, barcode, calories, protein, carbs, fat, units, last_unit_label, last_grams, source, source_site_id, source_site_name, source_url, action_kind, use_count, last_used_at'
        )
        .eq('user_id', cleanUid)
        .order('last_used_at', { ascending: false })
        .limit(safeLimit);
      data = legacy.data as typeof data;
      error = legacy.error;
    }

    if (error) {
      return { items: [], tableReady: !isMissingRpcOrTableError(error) };
    }

    const items: UserFoodHistoryItem[] = [];
    for (const row of (data || []) as Record<string, unknown>[]) {
      const per100g = roundMacros({
        calories: Number(row.calories) || 0,
        protein: Number(row.protein) || 0,
        carbs: Number(row.carbs) || 0,
        fat: Number(row.fat) || 0,
      });
      if (!isValidMacroSet(per100g)) continue;
      const rawUnits = Array.isArray(row.units) ? (row.units as FoodUnit[]) : [];
      const units = rawUnits.length > 0 ? rawUnits : [{ label: '100 גרם', grams: 100 }];
      const histImageRaw = typeof row.image_url === 'string' ? row.image_url.trim() : '';
      const safeHistImg =
        histImageRaw &&
        (/^https:\/\//i.test(histImageRaw) || histImageRaw.startsWith('/api/media/view?path='))
          ? histImageRaw
          : undefined;
      items.push({
        id: String(row.catalog_id || row.food_key),
        foodKey: String(row.food_key),
        catalogId: row.catalog_id ? String(row.catalog_id) : undefined,
        name: String(row.name || '').trim(),
        brand: row.brand ? String(row.brand) : undefined,
        category: String(row.category || 'היסטוריה אישית'),
        barcode: row.barcode ? String(row.barcode) : undefined,
        ...(safeHistImg ? { imageDataUrl: safeHistImg } : {}),
        per100g,
        units,
        lastUnitLabel: row.last_unit_label ? String(row.last_unit_label) : undefined,
        lastGrams: row.last_grams != null ? Number(row.last_grams) : undefined,
        source: (row.source as FoodCatalogItem['source']) || 'local',
        sourceSiteId: row.source_site_id
          ? (String(row.source_site_id) as FoodCatalogSourceId)
          : undefined,
        sourceSiteName: row.source_site_name ? String(row.source_site_name) : undefined,
        sourceUrl: row.source_url ? String(row.source_url) : undefined,
        actionKind:
          row.action_kind === 'barcode' || row.action_kind === 'logged'
            ? row.action_kind
            : 'picked',
        useCount: Math.max(1, Number(row.use_count) || 1),
        lastUsedAt: row.last_used_at ? String(row.last_used_at) : new Date().toISOString(),
        updatedAt: row.last_used_at ? String(row.last_used_at) : undefined,
      });
    }

    return { items, tableReady: true };
  } catch {
    return { items: [], tableReady: false };
  }
}

export async function recordUserFoodHistorySql(
  userId: string,
  entries: Array<{
    foodKey: string;
    catalogId?: string;
    name: string;
    brand?: string;
    category?: string;
    barcode?: string;
    per100g: { calories: number; protein: number; carbs: number; fat: number };
    units?: FoodUnit[];
    lastUnitLabel?: string;
    lastGrams?: number;
    source?: FoodCatalogItem['source'];
    sourceSiteId?: string;
    sourceSiteName?: string;
    sourceUrl?: string;
    imageUrl?: string;
    actionKind: 'picked' | 'barcode' | 'logged';
  }>
): Promise<{ ok: boolean; savedCount: number }> {
  const cleanUid = String(userId || '').trim();
  if (!supabase || !cleanUid || entries.length === 0) {
    return { ok: Boolean(supabase), savedCount: 0 };
  }

  const sanitized = entries
    .slice(0, 20)
    .map((e) => {
      const rounded = roundMacros(e.per100g);
      if (!isValidMacroSet(rounded) || !e.name?.trim()) return null;
      return {
        foodKey: String(e.foodKey || e.catalogId || normalizeFoodKey(e.name)).slice(0, 140),
        catalogId: e.catalogId ? String(e.catalogId).slice(0, 120) : null,
        name: e.name.replace(/\s+/g, ' ').trim().slice(0, 180),
        brand: (e.brand || '').replace(/\s+/g, ' ').trim().slice(0, 100),
        category: (e.category || '').slice(0, 100),
        barcode: e.barcode ? e.barcode.replace(/[^0-9]/g, '').slice(0, 20) || null : null,
        calories: rounded.calories,
        protein: rounded.protein,
        carbs: rounded.carbs,
        fat: rounded.fat,
        units: Array.isArray(e.units) ? e.units.slice(0, 8) : [{ label: '100 גרם', grams: 100 }],
        lastUnitLabel: e.lastUnitLabel ? String(e.lastUnitLabel).slice(0, 80) : null,
        lastGrams: e.lastGrams && Number.isFinite(e.lastGrams) ? Math.round(e.lastGrams) : null,
        source: e.source || 'local',
        sourceSiteId: e.sourceSiteId || null,
        sourceSiteName: e.sourceSiteName || null,
        sourceUrl: e.sourceUrl || null,
        imageUrl:
          e.imageUrl &&
          (/^https:\/\//i.test(e.imageUrl) || e.imageUrl.startsWith('/api/media/view?path='))
            ? e.imageUrl.slice(0, 500)
            : null,
        actionKind: e.actionKind,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  if (sanitized.length === 0) return { ok: true, savedCount: 0 };

  try {
    const { data, error } = await supabase.rpc('record_user_food_history_batch', {
      p_user_id: cleanUid,
      p_items: sanitized,
    });
    if (!error) {
      return { ok: true, savedCount: Number(data) || sanitized.length };
    }
    return { ok: false, savedCount: 0 };
  } catch {
    return { ok: false, savedCount: 0 };
  }
}

/** One catalog row by id (admin review: the row a trainee corrected). */
export async function getFoodCatalogItemByIdSql(
  id: string
): Promise<{ item: FoodCatalogItem | null; tableReady: boolean }> {
  const clean = String(id || '').trim().slice(0, 120);
  if (!supabase || !clean) return { item: null, tableReady: Boolean(supabase) };
  try {
    const { data, error } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS)
      .eq('id', clean)
      .maybeSingle();
    if (error) return { item: null, tableReady: !isMissingFoodTableError(error) };
    return { item: data ? mapSqlRowToFoodCatalogItem(data as Record<string, unknown>) : null, tableReady: true };
  } catch {
    return { item: null, tableReady: false };
  }
}

export async function findFoodByBarcodeSql(
  barcode: string
): Promise<{ item: FoodCatalogItem | null; tableReady: boolean }> {
  const clean = String(barcode || '').replace(/[^0-9]/g, '');
  if (!supabase || !/^[0-9]{6,16}$/.test(clean)) {
    return { item: null, tableReady: Boolean(supabase) };
  }
  try {
    const { data, error } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS)
      .or(`barcode.eq.${clean},id.eq.shufersal-P_${clean},id.eq.openfoodfacts-${clean}`)
      .limit(1)
      .maybeSingle();

    if (error) {
      return { item: null, tableReady: !isMissingFoodTableError(error) };
    }
    if (!data) return { item: null, tableReady: true };
    const mapped = mapSqlRowToFoodCatalogItem(data as Record<string, unknown>);
    if (mapped && !mapped.barcode) mapped.barcode = clean;
    return {
      item: mapped,
      tableReady: true,
    };
  } catch {
    return { item: null, tableReady: false };
  }
}

/**
 * Returns EVERY catalog row whose barcode is the same GTIN as `barcode`
 * (all stored spellings via gtinCandidates, plus the legacy id patterns), ordered
 * deterministically. Used by barcode-as-search where all matches are shown.
 */
export async function findFoodsByBarcodeSql(
  barcode: string,
  limit = 20
): Promise<{ items: FoodCatalogItem[]; tableReady: boolean }> {
  const candidates = gtinCandidates(barcode).filter((c) => /^[0-9]{6,16}$/.test(c));
  if (!supabase || candidates.length === 0) {
    return { items: [], tableReady: Boolean(supabase) };
  }
  const ids = candidates.flatMap((c) => [`shufersal-P_${c}`, `openfoodfacts-${c}`]);
  try {
    const { data, error } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS)
      .or(`barcode.in.(${candidates.join(',')}),id.in.(${ids.join(',')})`)
      .order('id', { ascending: true })
      .limit(Math.min(50, Math.max(1, limit)));

    if (error) {
      return { items: [], tableReady: !isMissingFoodTableError(error) };
    }
    const items: FoodCatalogItem[] = [];
    for (const row of (data || []) as Array<Record<string, unknown>>) {
      const mapped = mapSqlRowToFoodCatalogItem(row);
      if (!mapped) continue;
      // The id of these rows IS the barcode by construction, so an empty or odd barcode column
      // must not drop a row that matched through its id.
      const idHit = candidates.find(
        (c) => mapped.id === `shufersal-P_${c}` || mapped.id === `openfoodfacts-${c}`
      );
      if (idHit) mapped.barcode = idHit;
      else if (!mapped.barcode) mapped.barcode = candidates[0];
      items.push(mapped);
    }
    return { items, tableReady: true };
  } catch {
    return { items: [], tableReady: false };
  }
}

/**
 * Catalog rows whose barcode starts with the manufacturer prefix of `barcode` (probably the same
 * maker), for the "product not found, here are similar ones" view. Uses a closed range on the
 * barcode btree (`>= prefix`, `<= prefix99..9`) instead of LIKE, which needs a C collation to use
 * the index; the prefix is re-checked in JS because 13-digit codes are compared as strings.
 */
export async function findFoodsByBarcodePrefixSql(
  barcode: string,
  limit = 30
): Promise<FoodCatalogItem[]> {
  const prefix = barcodeManufacturerPrefix(barcode);
  if (!supabase || !prefix) return [];
  try {
    const { data, error } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS)
      .gte('barcode', prefix)
      .lte('barcode', prefix + '9'.repeat(16 - prefix.length))
      .order('barcode', { ascending: true })
      .limit(Math.min(60, Math.max(1, limit)));
    if (error) return [];
    const items: FoodCatalogItem[] = [];
    for (const row of (data || []) as Array<Record<string, unknown>>) {
      const mapped = mapSqlRowToFoodCatalogItem(row);
      if (mapped?.barcode && barcodeManufacturerPrefix(mapped.barcode) === prefix) items.push(mapped);
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * סורק שורות קיימות ב-food_catalog_items בבאצ'ים ומשלים ברקודים, מידות אריזה ושמות מותגים אמיתיים מתוך שם/מקור המוצר.
 */
export async function backfillFoodCatalogBarcodesAndUnits(): Promise<{
  ok: boolean;
  scanned: number;
  completedAll: boolean;
  updatedBarcodes: number;
  updatedUnits: number;
  updatedBrands: number;
  withBrandCount: number;
  withBarcodeCount: number;
  withPackageUnitCount: number;
  error?: string;
}> {
  if (!supabase) {
    return {
      ok: false,
      scanned: 0,
      completedAll: false,
      updatedBarcodes: 0,
      updatedUnits: 0,
      updatedBrands: 0,
      withBrandCount: 0,
      withBarcodeCount: 0,
      withPackageUnitCount: 0,
      error: 'Supabase לא מוגדר',
    };
  }

  let offset = 0;
  const pageSize = 500;
  const maxOffsetCap = 100000;
  let scanned = 0;
  let completedAll = false;
  let updatedBarcodes = 0;
  let updatedUnits = 0;
  let updatedBrands = 0;
  let withBrandCount = 0;
  let withBarcodeCount = 0;
  let withPackageUnitCount = 0;

  try {
    while (offset < maxOffsetCap) {
      const { data, error } = await supabase
        .from('food_catalog_items')
        .select(FOOD_CATALOG_SELECT_COLS)
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);

      if (error) {
        return {
          ok: false,
          scanned,
          completedAll: false,
          updatedBarcodes,
          updatedUnits,
          updatedBrands,
          withBrandCount,
          withBarcodeCount,
          withPackageUnitCount,
          error: formatSupabaseError('food_catalog_items', error),
        };
      }

      const rows = (data || []) as Record<string, unknown>[];
      if (rows.length === 0) {
        completedAll = true;
        break;
      }
      scanned += rows.length;

      const toUpsert: FoodCatalogItem[] = [];
      for (const row of rows) {
        const rawStoredBrand = row.brand ? String(row.brand).trim() : '';
        const mapped = mapSqlRowToFoodCatalogItem(row);
        if (!mapped) continue;

        let changedBarcode = false;
        let nextBarcode = mapped.barcode;
        if (!nextBarcode) {
          const fromId =
            mapped.id.match(/^shufersal-P_(\d{6,16})$/i)?.[1] ||
            mapped.id.match(/^openfoodfacts-(\d{6,16})$/i)?.[1] ||
            mapped.sourceUrl?.match(/\/p\/P_(\d{6,16})/i)?.[1] ||
            mapped.sourceUrl?.match(/\/product\/(\d{6,16})/i)?.[1];
          if (fromId) {
            nextBarcode = fromId;
            changedBarcode = true;
          }
        }

        let changedUnits = false;
        let nextUnits = mapped.units || [];
        const hasPkgUnitBefore = nextUnits.some((u) => u.grams !== 100);
        if (!hasPkgUnitBefore) {
          const clean = mapped.name.replace(/ל[-\s]?100\s*(?:גרם|ג|מ"ל|מל)/gi, ' ');
          const kgM = clean.match(/(\d+(?:[.,]\d+)?)\s*(?:ק"ג|ק״ג|קג|ליטר|ל'|kg)(?=$|\s|[,.)\]\-/])/i);
          const gM = clean.match(/(\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|ג|מ"ל|מ״ל|מל|g|ml)(?=$|\s|[,.)\]\-/])/i);
          let pkgG = 0;
          if (kgM) {
            const v = Number(kgM[1].replace(',', '.'));
            if (v > 0 && v <= 5) pkgG = Math.round(v * 1000);
          } else if (gM) {
            const v = Number(gM[1].replace(',', '.'));
            if (v >= 5 && v <= 5000) pkgG = Math.round(v);
          }
          if (pkgG > 0 && pkgG !== 100) {
            nextUnits = [{ label: `חבילה / יחידה (${pkgG} גרם)`, grams: pkgG }, ...nextUnits];
            changedUnits = true;
          }
        }

        const nextBrand =
          extractRealBrandFromProduct({
            explicitBrand: rawStoredBrand || undefined,
            productName: mapped.name,
            sourceSiteId: mapped.sourceSiteId,
          }) || '';
        const changedBrand = rawStoredBrand !== nextBrand;

        if (nextBrand) withBrandCount += 1;
        if (nextBarcode) withBarcodeCount += 1;
        if (hasPkgUnitBefore || changedUnits) withPackageUnitCount += 1;

        if (changedBarcode || changedUnits || changedBrand) {
          if (changedBarcode) updatedBarcodes += 1;
          if (changedUnits) updatedUnits += 1;
          if (changedBrand) updatedBrands += 1;
          toUpsert.push({
            ...mapped,
            brand: nextBrand || undefined,
            ...(nextBarcode ? { barcode: nextBarcode } : {}),
            units: nextUnits,
          });
        }
      }

      if (toUpsert.length > 0) {
        await upsertFoodCatalogItemsToSupabase(toUpsert);
      }

      if (rows.length < pageSize) {
        completedAll = true;
        break;
      }
      offset += pageSize;
    }

    return {
      ok: true,
      scanned,
      completedAll,
      updatedBarcodes,
      updatedUnits,
      updatedBrands,
      withBrandCount,
      withBarcodeCount,
      withPackageUnitCount,
    };
  } catch (err) {
    return {
      ok: false,
      scanned,
      completedAll: false,
      updatedBarcodes,
      updatedUnits,
      updatedBrands,
      withBrandCount,
      withBarcodeCount,
      withPackageUnitCount,
      error: err instanceof Error ? err.message : 'שגיאה בעדכון DB',
    };
  }
}

/**
 * שולף וקטור שאילתה שמור מ-Supabase (search_query_embeddings) בלי קריאת Gemini חוזרת.
 */
export async function getCachedQueryEmbeddingTextSql(
  query: string
): Promise<string | null> {
  if (!supabase) return null;
  const qNorm = normalizeSemanticQueryText(query);
  if (!qNorm || qNorm.length < 2) return null;
  try {
    const { data, error } = await supabase.rpc('get_cached_query_embedding', {
      p_query_norm: qNorm,
    });
    if (error || typeof data !== 'string' || !data.trim()) {
      return null;
    }
    return data.trim();
  } catch {
    return null;
  }
}

/**
 * Worker only: writes one row of the shared query-embedding cache and WAITS for it (getOrCreateQueryEmbeddingText writes in
 * the background, which a batch job that exits right after would lose).
 */
export async function upsertCachedQueryEmbeddingAwaited(queryNorm: string, raw: string, vectorText: string): Promise<boolean> {
  if (!supabase || !queryNorm) return false;
  const { error } = await supabase.rpc('upsert_cached_query_embedding', {
    p_query_norm: queryNorm,
    p_query_raw: raw.trim().slice(0, 160),
    p_vector_text: vectorText,
  });
  return !error;
}

/** Worker only: active trainee ids, one page at a time (id + status columns only, never the heavy logs). */
export async function listActiveTraineeIdsPage(offset: number, pageSize = 500): Promise<{ ids: string[]; rows: number } | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('trainees')
    .select('id, status')
    .order('id', { ascending: true })
    .range(offset, offset + pageSize - 1);
  if (error) return null;
  const rows = Array.isArray(data) ? data : [];
  // `rows` (before the status filter) tells the caller whether another page exists.
  const ids = rows
    .filter((r) => (r as { status?: unknown }).status === 'active')
    .map((r) => String((r as { id?: unknown }).id || ''))
    .filter(Boolean);
  return { ids, rows: rows.length };
}

/**
 * משיג או יוצר Embedding לשאילתת חיפוש אחת ושומר אותו אסינכרונית בקאש DB משותף לכל המשתמשים.
 */
export async function getOrCreateQueryEmbeddingText(
  query: string,
  options?: { allowGeminiCall?: boolean }
): Promise<{ vectorText: string | null; cacheHit: boolean }> {
  const cachedSql = await getCachedQueryEmbeddingTextSql(query);
  if (cachedSql) {
    return { vectorText: cachedSql, cacheHit: true };
  }
  if (options?.allowGeminiCall === false) {
    return { vectorText: null, cacheHit: false };
  }

  const vec = await embedSingleSearchQuery(query);
  if (!vec || vec.length !== FOOD_EMBEDDING_DIMS) {
    return { vectorText: null, cacheHit: false };
  }

  const vecText = formatVectorLiteral(vec);
  const qNorm = normalizeSemanticQueryText(query);
  if (supabase && qNorm) {
    runInBackground(
      Promise.resolve(
        supabase.rpc('upsert_cached_query_embedding', {
          p_query_norm: qNorm,
          p_query_raw: query.trim().slice(0, 160),
          p_vector_text: vecText,
        })
      )
    );
  }
  return { vectorText: vecText, cacheHit: false };
}

/**
 * בודק אם מיגרציית pgvector הותקנה ומחזיר כמה מוצרים כבר מאונדקסים עם Embedding.
 */
export async function getFoodCatalogSemanticStatsSql(): Promise<{
  semanticReady: boolean;
  totalCount: number;
  embeddedCount: number;
}> {
  if (!supabase) return { semanticReady: false, totalCount: 0, embeddedCount: 0 };
  try {
    const { data, error } = await supabase.rpc('get_food_catalog_semantic_stats');
    if (error) {
      return { semanticReady: false, totalCount: 0, embeddedCount: 0 };
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== 'object') {
      return { semanticReady: false, totalCount: 0, embeddedCount: 0 };
    }
    return {
      semanticReady: true,
      totalCount: Number((row as { total_count?: number }).total_count) || 0,
      embeddedCount: Number((row as { embedded_count?: number }).embedded_count) || 0,
    };
  } catch {
    return { semanticReady: false, totalCount: 0, embeddedCount: 0 };
  }
}

/**
 * מאנדקס מוצרים שעדיין חסר להם vector embedding (עדיפות לפופולריים ולחדשים ביותר),
 * באמצעות gemini-embedding-001 (halfvec 768) בלי לדרוס מאקרו, מותגים או pick_count.
 */
export async function backfillFoodCatalogEmbeddingsBatch(
  maxRows = 50,
  options?: { bypassCooldown?: boolean }
): Promise<{
  ok: boolean;
  semanticReady: boolean;
  processed: number;
  embedded: number;
  remainingEstimate: number;
  rateLimited?: boolean;
  isDailyQuota?: boolean;
  retryAfterSec?: number;
  errorStatus?: number;
  errorKind?: string;
  errorDetail?: string;
  error?: string;
}> {
  if (!supabase) {
    return {
      ok: false,
      semanticReady: false,
      processed: 0,
      embedded: 0,
      remainingEstimate: 0,
      error: 'Supabase לא מוגדר',
    };
  }

  const batchCap = Math.min(250, Math.max(10, Math.round(maxRows)));
  try {
    const { data, error, count } = await supabase
      .from('food_catalog_items')
      .select(FOOD_CATALOG_SELECT_COLS, { count: 'exact' })
      .is('embedding', null)
      .order('pick_count', { ascending: false })
      .order('updated_at', { ascending: false })
      .limit(batchCap);

    if (error) {
      const msg = String(error.message || '').toLowerCase();
      const missingCol =
        String(error.code || '') === '42703' || msg.includes('embedding');
      return {
        ok: false,
        semanticReady: !missingCol,
        processed: 0,
        embedded: 0,
        remainingEstimate: 0,
        error: missingCol
          ? 'עמודת embedding טרם נוצרה ב-Supabase — יש להריץ תחילה את supabase/migrations/20261126_semantic_food_search.sql'
          : formatSupabaseError('food_catalog_items', error),
      };
    }

    const rows = (data || []) as Record<string, unknown>[];
    const totalMissing = typeof count === 'number' ? count : rows.length;
    if (rows.length === 0) {
      return {
        ok: true,
        semanticReady: true,
        processed: 0,
        embedded: 0,
        remainingEstimate: 0,
      };
    }

    const mapped = rows
      .map((r) => mapSqlRowToFoodCatalogItem(r))
      .filter((x): x is FoodCatalogItem => Boolean(x));

    const embedRes = await embedFoodDocumentsBatchDetailed(
      mapped.map((item) => ({
        text: buildFoodEmbeddingDocumentText(item),
        taskType: 'RETRIEVAL_DOCUMENT',
      })),
      {
        bypassCooldown: Boolean(options?.bypassCooldown),
        chunkSize: 50,
      }
    );

    const idsToSave: string[] = [];
    const vecsToSave: string[] = [];
    for (let i = 0; i < mapped.length; i++) {
      const vec = embedRes.vectors[i];
      if (!vec || vec.length !== FOOD_EMBEDDING_DIMS) continue;
      idsToSave.push(mapped[i].id);
      vecsToSave.push(formatVectorLiteral(vec));
    }

    const hitRetryableLimit =
      embedRes.errorKind === 'rate_limit' ||
      embedRes.errorKind === 'cooldown' ||
      embedRes.errorKind === 'overload_5xx' ||
      embedRes.errorKind === 'timeout';

    if (idsToSave.length === 0) {
      const statusTag = embedRes.errorStatus ? `[HTTP ${embedRes.errorStatus}] ` : '';
      const rawDetail = embedRes.errorDetail || 'שגיאה לא מפורטת מ-Gemini';
      return {
        ok: false,
        semanticReady: true,
        processed: mapped.length,
        embedded: 0,
        remainingEstimate: totalMissing,
        rateLimited: hitRetryableLimit,
        isDailyQuota: Boolean(embedRes.isDailyQuota),
        retryAfterSec: embedRes.retryAfterSec,
        errorStatus: embedRes.errorStatus,
        errorKind: embedRes.errorKind,
        errorDetail: embedRes.errorDetail,
        error: `${statusTag}${rawDetail}`,
      };
    }

    const { data: updatedCount, error: rpcErr } = await supabase.rpc(
      'upsert_food_catalog_embeddings',
      {
        p_ids: idsToSave,
        p_vectors: vecsToSave,
      }
    );

    if (rpcErr) {
      return {
        ok: false,
        semanticReady: !isMissingRpcOrTableError(rpcErr),
        processed: mapped.length,
        embedded: 0,
        remainingEstimate: totalMissing,
        error: isMissingRpcOrTableError(rpcErr)
          ? 'פונקציית upsert_food_catalog_embeddings חסרה ב-DB — יש להריץ את supabase/migrations/20261126_semantic_food_search.sql'
          : formatSupabaseError('upsert_food_catalog_embeddings', rpcErr),
      };
    }

    const saved =
      typeof updatedCount === 'number' ? updatedCount : idsToSave.length;
    return {
      ok: true,
      semanticReady: true,
      processed: mapped.length,
      embedded: saved,
      remainingEstimate: Math.max(0, totalMissing - saved),
      ...(hitRetryableLimit
        ? {
            rateLimited: true,
            isDailyQuota: Boolean(embedRes.isDailyQuota),
            retryAfterSec: embedRes.retryAfterSec,
            errorStatus: embedRes.errorStatus,
            errorKind: embedRes.errorKind,
            errorDetail: embedRes.errorDetail,
          }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      semanticReady: true,
      processed: 0,
      embedded: 0,
      remainingEstimate: 0,
      error: err instanceof Error ? err.message : 'שגיאה ביצירת Embeddings',
    };
  }
}

/**
 * מחזיר סטטיסטיקת כיסוי מלאה (Embeddings + מותגים + ברקודים + מידות אריזה) מה-RPC החדש עם נסיגה נקייה לספירות Head-Only.
 */
export async function getSqlFoodCatalogStats(
  sourceIds: string[] = []
): Promise<SqlFoodCatalogStats> {
  if (!supabase) return { available: false, totalCount: 0, bySource: {} };

  try {
    const [
      totalRes,
      brandRes,
      barcodeRes,
      coverageRpcRes,
      semanticStats,
    ] = await Promise.all([
      supabase
        .from('food_catalog_items')
        .select('id', { count: 'exact', head: true }),
      supabase
        .from('food_catalog_items')
        .select('id', { count: 'exact', head: true })
        .neq('brand', ''),
      supabase
        .from('food_catalog_items')
        .select('id', { count: 'exact', head: true })
        .not('barcode', 'is', null)
        .neq('barcode', ''),
      supabase.rpc('get_food_catalog_coverage_stats'),
      getFoodCatalogSemanticStatsSql(),
    ]);

    if (totalRes.error) {
      return { available: false, totalCount: 0, bySource: {} };
    }

    const covRow =
      !coverageRpcRes.error && coverageRpcRes.data
        ? Array.isArray(coverageRpcRes.data)
          ? coverageRpcRes.data[0]
          : coverageRpcRes.data
        : null;
    const covObj =
      covRow && typeof covRow === 'object'
        ? (covRow as {
            total_count?: number;
            embedded_count?: number;
            with_brand_count?: number;
            with_barcode_count?: number;
            with_package_units_count?: number;
            with_image_count?: number;
            pending_image_count?: number;
            failed_image_count?: number;
            complete_items_count?: number;
          })
        : null;

    const tracked = Array.from(new Set(['shufersal', 'openfoodfacts', ...sourceIds]));
    const countEntries = await Promise.all(
      tracked.map(async (sid) => {
        const res = await supabase!
          .from('food_catalog_items')
          .select('id', { count: 'exact', head: true })
          .eq('source_site_id', sid);
        return [sid, res.count || 0] as const;
      })
    );

    const bySource: Record<string, number> = {};
    for (const [sid, cnt] of countEntries) {
      if (cnt > 0) bySource[sid] = cnt;
    }

    const semanticReady = Boolean(covObj || semanticStats.semanticReady);
    const totalCount = covObj?.total_count ?? totalRes.count ?? 0;
    const embeddedCount = covObj
      ? Number(covObj.embedded_count) || 0
      : semanticStats.semanticReady
        ? semanticStats.embeddedCount
        : 0;
    const withBrandCount =
      covObj?.with_brand_count !== undefined
        ? Number(covObj.with_brand_count) || 0
        : brandRes.error
          ? undefined
          : brandRes.count || 0;
    const withBarcodeCount =
      covObj?.with_barcode_count !== undefined
        ? Number(covObj.with_barcode_count) || 0
        : barcodeRes.error
          ? undefined
          : barcodeRes.count || 0;
    const withPackageUnitCount =
      covObj?.with_package_units_count !== undefined
        ? Number(covObj.with_package_units_count) || 0
        : undefined;
    const withImageCount =
      covObj?.with_image_count !== undefined
        ? Number(covObj.with_image_count) || 0
        : undefined;
    const pendingImageCount =
      covObj?.pending_image_count !== undefined
        ? Number(covObj.pending_image_count) || 0
        : undefined;
    const failedImageCount =
      covObj?.failed_image_count !== undefined
        ? Number(covObj.failed_image_count) || 0
        : undefined;
    const completeItemsCount =
      covObj?.complete_items_count !== undefined
        ? Number(covObj.complete_items_count) || 0
        : undefined;

    return {
      available: true,
      totalCount: Number(totalCount) || 0,
      bySource,
      semanticReady,
      embeddedCount,
      withBrandCount,
      withBarcodeCount,
      withPackageUnitCount,
      withImageCount,
      pendingImageCount,
      failedImageCount,
      completeItemsCount,
    };
  } catch {
    return { available: false, totalCount: 0, bySource: {} };
  }
}

/**
 * בודק ומקדם מונה שעה ויום באופן אטומי מול Supabase (נסיגה בטוחה אם הטבלה טרם הורצה).
 */
/**
 * Gives back one persistent hit (hour + day) of `actorKey`, at most `dailyRefundCap` times per actor and day.
 * Fails open: without the DB function (migration 20261205) or on any error nothing is refunded.
 */
export async function refundPersistentRateLimitSql(opts: {
  actorKey: string;
  dailyRefundCap: number;
}): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { data, error } = await supabase.rpc('refund_api_rate_limit', {
      p_actor_key: opts.actorKey,
      p_daily_refund_cap: opts.dailyRefundCap,
    });
    if (error) return false;
    return data === true;
  } catch {
    return false;
  }
}

export async function consumePersistentRateLimitsSql(opts: {
  actorKey: string;
  hourLimit: number;
  dayLimit: number;
}): Promise<{
  available: boolean;
  allowed: boolean;
  blockedWindow?: 'hour' | 'day';
  hourCount?: number;
  dayCount?: number;
  retryAfterSec?: number;
}> {
  if (!supabase) {
    return { available: false, allowed: true };
  }
  try {
    const { data, error } = await supabase.rpc('consume_api_rate_limits', {
      p_actor_key: opts.actorKey,
      p_hour_limit: opts.hourLimit,
      p_day_limit: opts.dayLimit,
    });

    if (error) {
      if (isMissingRpcOrTableError(error)) {
        return { available: false, allowed: true };
      }
      return { available: false, allowed: true };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== 'object') {
      return { available: false, allowed: true };
    }

    const rec = row as {
      allowed?: boolean;
      blocked_window?: string | null;
      hour_count?: number;
      day_count?: number;
      retry_after_sec?: number;
    };

    const blockedWindow =
      rec.blocked_window === 'hour' || rec.blocked_window === 'day'
        ? rec.blocked_window
        : undefined;

    return {
      available: true,
      allowed: Boolean(rec.allowed),
      blockedWindow,
      hourCount: Number(rec.hour_count) || 0,
      dayCount: Number(rec.day_count) || 0,
      retryAfterSec: Number(rec.retry_after_sec) || 60,
    };
  } catch {
    return { available: false, allowed: true };
  }
}
