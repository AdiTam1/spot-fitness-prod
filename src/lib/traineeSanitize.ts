import { isDateKey, israelTodayKey, shiftDateKey, targetHistorySignature, trimTargetHistoryFrom } from '@/lib/targetHistory';
import type {
  MealChatSummary,
  TraineeFcmTokenEntry,
  TraineeProfile,
  TraineeWebPushSubscriptionEntry,
} from '../types/nutrition';
import { normalizePendingAiJobs } from './aiJobs';
import {
  buildMealChatSummary,
  getMealChatSummary,
  getPresetChatSummary,
} from './mealChat';

function isSameChatSummary(
  a?: MealChatSummary,
  b?: MealChatSummary
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.count === b.count &&
    a.unreadForCoach === b.unreadForCoach &&
    a.unreadForTrainee === b.unreadForTrainee &&
    a.lastMessageId === b.lastMessageId &&
    a.lastAt === b.lastAt &&
    a.lastPreview === b.lastPreview
  );
}

export function redactFcmTokens(
  tokens?: TraineeFcmTokenEntry[]
): TraineeFcmTokenEntry[] {
  return (tokens || []).map((entry) => ({
    ...entry,
    token: entry.token ? `fcm_${entry.token.slice(-6)}` : '',
  }));
}

export function redactWebPushSubscriptions(
  subs?: TraineeWebPushSubscriptionEntry[]
): TraineeWebPushSubscriptionEntry[] {
  return (subs || []).map((sub, idx) => ({
    ...sub,
    endpoint: `webpush_${idx}_${sub.endpoint ? sub.endpoint.slice(-8) : ''}`,
    keys: { p256dh: '', auth: '' },
  }));
}

/**
 * Target history for a payload: only the versions that can cover the days in it and every day from the window start
 * (default: the last 14 days). Older days the
 * client holds keep their versions on the client (dayOnly sends each one; see mergeKnownTargetVersions).
 */
export function trimTargetHistoryForLogs(
  history: TraineeProfile['targetHistory'],
  logs: TraineeProfile['logs'] | undefined,
  windowStartDate?: string
): TraineeProfile['targetHistory'] {
  const dateKeys = Object.keys(logs || {}).filter(isDateKey).sort();
  // every day from the window start on (empty ones too) must find its version in the copy
  const windowStart = windowStartDate && isDateKey(windowStartDate) ? windowStartDate : shiftDateKey(israelTodayKey(), -14);
  const historyFrom = dateKeys.length > 0 && dateKeys[0] < windowStart ? dateKeys[0] : windowStart;
  return trimTargetHistoryFrom(history, historyFrom);
}

/** Days of log a roster entry carries (the dashboard's list looks at today; the opened trainee is sent whole). */
export const ROSTER_LOG_DAYS = 14;

export const rosterLogsFrom = (todayIso: string): string => shiftDateKey(todayIso, -(ROSTER_LOG_DAYS - 1));

/**
 * The log days of a roster entry: from `from` on, plus older days with a conversation (the coach inbox lists them
 * whatever their age). Twin of the SQL in `get_trainees_roster_rows`. The result is incomplete: never write it back.
 */
export function windowRosterLogs(trainee: TraineeProfile, from: string): TraineeProfile {
  const logs: TraineeProfile['logs'] = {};
  for (const [date, day] of Object.entries(trainee.logs || {})) {
    if (
      !isDateKey(date) ||
      date >= from ||
      Object.values(day?.meals || {}).some((m) => (getMealChatSummary(m, { date, trainee })?.count || 0) > 0)
    ) {
      logs[date] = day;
    }
  }
  return { ...trainee, logs };
}

/**
 * A roster answer asked for before the coach opened this trainee holds only its recent days: keep the older ones
 * already loaded for it, until an answer that carries it whole.
 */
export function keepOlderLogs(incoming: TraineeProfile, prev: TraineeProfile | undefined, from: string): TraineeProfile {
  if (!prev || prev === incoming) return incoming;
  const older = Object.entries(prev.logs || {}).filter(([d]) => d < from && !incoming.logs?.[d]);
  return older.length > 0 ? { ...incoming, logs: { ...Object.fromEntries(older), ...incoming.logs } } : incoming;
}

/**
 * Signature of the trainee's inbox entries (ids and read marks). A sync whose client already holds this signature
 * gets no `pushHistory` (it can be up to 60 entries of Hebrew text: the biggest field that changes rarely).
 */
export function pushHistorySignature(history: TraineeProfile['pushHistory']): string {
  if (!Array.isArray(history) || history.length === 0) return '';
  let h = 0x811c9dc5;
  const src = history.map((e) => `${e?.id || ''}|${e?.readAt || ''}`).join(';');
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${history.length}-${h.toString(36)}`;
}

/** The coach roster shows only the latest few pushes per trainee (CoachPushModal); the preview loads the rest. */
export const ROSTER_PUSH_HISTORY_KEEP = 4;

export function sanitizeTraineeForClient(
  trainee: TraineeProfile
): TraineeProfile {
  const {
    recentIdempotencyKeys: _ignoredIdem,
    recentMcpIdempotencyKeys: _ignoredMcpIdem,
    agentTokens: _ignoredAgentTokens,
    agentAccessDisabled: _ignoredAgentAccess,
    agentUploads: _ignoredAgentUploads,
    agentGuideNotice: _ignoredAgentGuideNotice, // derived for the trainee's own sync only
    ...publicFields
  } = trainee;
  return {
    ...publicFields,
    // signature of the WHOLE stored history, so a client holding a trimmed copy can tell whether the versions it keeps
    // for older days are still the stored ones (see mergeKnownTargetVersions)
    ...(publicFields.targetHistory && publicFields.targetHistory.length > 0
      ? { targetHistorySig: targetHistorySignature(publicFields.targetHistory) }
      : {}),
    password: '',
    pendingAiJobs: normalizePendingAiJobs(publicFields.pendingAiJobs).jobs,
    fcmTokens: redactFcmTokens(publicFields.fcmTokens),
    webPushSubscriptions: redactWebPushSubscriptions(
      publicFields.webPushSubscriptions
    ),
  };
}

/**
 * גרסה קלת-משקל לדאשבורד מאמן/מנהל: שומרת את כל מדדי התזונה, הפריטים, התפריטים והפעילות,
 * ומשמיטה Base64 כבדים (photoStore, photoDataUrls, history, retryPayload) ואת מערכי הצ׳אט המלאים (משאירה chatSummary זעיר בלבד).
 * כשמאמן נכנס ל-Preview על מתאמן מסוים נטען המתאמן המלא ישירות עם ?traineeId=...
 */
export function sanitizeTraineeForRosterList(
  trainee: TraineeProfile
): TraineeProfile {
  const full = sanitizeTraineeForClient(trainee);
  const base: TraineeProfile = Array.isArray(full.pushHistory) && full.pushHistory.length > ROSTER_PUSH_HISTORY_KEEP
    ? { ...full, pushHistory: full.pushHistory.slice(0, ROSTER_PUSH_HISTORY_KEEP) }
    : full;
  const rawLogs = base.logs || {};
  const slimLogs: TraineeProfile['logs'] = {};

  for (const [dateKey, dayLog] of Object.entries(rawLogs)) {
    if (!dayLog || typeof dayLog !== 'object') continue;
    const rawMeals = dayLog.meals || {};
    const slimMeals: typeof rawMeals = {};
    for (const [slotId, meal] of Object.entries(rawMeals)) {
      if (!meal || typeof meal !== 'object') continue;
      const summary = getMealChatSummary(meal, { date: dateKey, trainee: base });
      const {
        photoDataUrl: _photoDataUrl,
        photoDataUrls: _photoDataUrls,
        photoMetas: _photoMetas,
        photoStore: _photoStore,
        history: _history,
        chat: _chat,
        chatReadState: _chatReadState,
        chatSummary: _oldSummary,
        ...restMeal
      } = meal;
      slimMeals[slotId] = summary
        ? { ...restMeal, chatSummary: summary }
        : restMeal;
    }
    slimLogs[dateKey] = {
      ...dayLog,
      meals: slimMeals,
    };
  }

  const slimSavedMeals = Array.isArray(base.savedMeals)
    ? base.savedMeals.map((preset) => {
        if (!preset || typeof preset !== 'object') return preset;
        const summary = getPresetChatSummary(preset, base);
        const {
          photoDataUrl,
          photoDataUrls,
          chat: _chat,
          chatReadState: _chatReadState,
          chatSummary: _oldSummary,
          ...restPreset
        } = preset;
        // השמטת תמונות Base64 כבדות מרשימת הרוסטר (נשלפות לפי דרישה בכניסה למתאמן) תוך שמירת קישורי HTTPS/Storage קצרים
        const singleRemoteUrl = [photoDataUrl, ...(photoDataUrls || [])].find(
          (u) =>
            typeof u === 'string' &&
            (/^https?:\/\//i.test(u.trim()) || u.trim().startsWith('/api/media/view?path='))
        );
        return {
          ...restPreset,
          ...(singleRemoteUrl ? { photoDataUrl: singleRemoteUrl } : {}),
          ...(summary ? { chatSummary: summary } : {}),
        };
      })
    : base.savedMeals;

  const slimPendingJobs = Array.isArray(base.pendingAiJobs)
    ? base.pendingAiJobs.map((job) => {
        if (!job || typeof job !== 'object') return job;
        const {
          photoDataUrls: _jobPhotos,
          retryPayload: _retryPayload,
          ...restJob
        } = job;
        return restJob;
      })
    : base.pendingAiJobs;

  const slimTargetHistory = trimTargetHistoryForLogs(base.targetHistory, slimLogs);

  return {
    ...base,
    logs: slimLogs,
    savedMeals: slimSavedMeals,
    pendingAiJobs: slimPendingJobs,
    ...(base.targetHistory ? { targetHistory: slimTargetHistory } : {}),
  };
}

/**
 * משמר תמונות savedMeals שכבר נטענו נקודתית עבור מתאמן בודד כאשר פולינג רקע מחזיר רשימת רוסטר רזה,
 * רק כל עוד אותו פריט (id + updatedAt) לא השתנה בשרת.
 */
export interface TraineeUpdateDeltaPayload {
  id: string;
  name?: string;
  goal?: string;
  currentWeight?: number;
  targetWeight?: number;
  logs?: TraineeProfile['logs'];
  weightHistory?: TraineeProfile['weightHistory'];
  measurementsHistory?: TraineeProfile['measurementsHistory'];
  weeklyCheckIns?: TraineeProfile['weeklyCheckIns'];
  onboarding?: TraineeProfile['onboarding'];
  favoriteFoodIds?: TraineeProfile['favoriteFoodIds'];
  mealCardShortcuts?: TraineeProfile['mealCardShortcuts'];
  savedMeals?: TraineeProfile['savedMeals'];
  customServingTools?: TraineeProfile['customServingTools'];
  customFoodUnits?: TraineeProfile['customFoodUnits'];
  recentContextChips?: TraineeProfile['recentContextChips'];
  recentLabelProducts?: TraineeProfile['recentLabelProducts'];
}

/**
 * בונה Payload רזה לשמירת עדכון מתאמן (שולח רק ימי logs שהשתנו ושדות שהשתנו בפועל)
 * כדי למנוע חריגת מגבלת 4.5MB ב-Vercel (HTTP 413) כשליומן היסטוריה ארוכה או תמונות ישנות.
 */
export function buildTraineeUpdateDeltaPayload(
  prev: TraineeProfile | undefined,
  next: TraineeProfile
): TraineeUpdateDeltaPayload {
  if (!prev) {
    return next;
  }

  // Scalars only when this edit changed them: a stale copy sending its old weight / goal / target would undo a
  // change made meanwhile on another device or by the coach (the server keeps the stored value when one is absent).
  const delta: TraineeUpdateDeltaPayload = { id: next.id };
  if (next.name !== prev.name) delta.name = next.name;
  if (next.goal !== prev.goal) delta.goal = next.goal;
  if (next.currentWeight !== prev.currentWeight) delta.currentWeight = next.currentWeight;
  if (next.targetWeight !== prev.targetWeight) delta.targetWeight = next.targetWeight;

  const prevLogs = prev.logs || {};
  const nextLogs = next.logs || {};
  const changedLogs: TraineeProfile['logs'] = {};
  let hasChangedLogs = false;
  for (const [dateKey, dayVal] of Object.entries(nextLogs)) {
    if (prevLogs[dateKey] !== dayVal) {
      changedLogs[dateKey] = dayVal;
      hasChangedLogs = true;
    }
  }
  if (hasChangedLogs) {
    delta.logs = changedLogs;
  }

  if (next.weightHistory !== prev.weightHistory) delta.weightHistory = next.weightHistory;
  if (next.measurementsHistory !== prev.measurementsHistory) {
    delta.measurementsHistory = next.measurementsHistory;
  }
  if (next.weeklyCheckIns !== prev.weeklyCheckIns) delta.weeklyCheckIns = next.weeklyCheckIns;
  if (next.onboarding !== prev.onboarding) delta.onboarding = next.onboarding;
  if (next.favoriteFoodIds !== prev.favoriteFoodIds) delta.favoriteFoodIds = next.favoriteFoodIds;
  if (next.mealCardShortcuts !== prev.mealCardShortcuts) {
    delta.mealCardShortcuts = next.mealCardShortcuts;
  }
  if (next.savedMeals !== prev.savedMeals) delta.savedMeals = next.savedMeals;
  if (next.customServingTools !== prev.customServingTools) {
    delta.customServingTools = next.customServingTools;
  }
  if (next.customFoodUnits !== prev.customFoodUnits) delta.customFoodUnits = next.customFoodUnits;
  if (next.recentContextChips !== prev.recentContextChips) {
    delta.recentContextChips = next.recentContextChips;
  }
  if (next.recentLabelProducts !== prev.recentLabelProducts) {
    delta.recentLabelProducts = next.recentLabelProducts;
  }

  return delta;
}

export function mergeHydratedTraineeFieldsForRoster(
  rosterTrainees: TraineeProfile[],
  prevTrainees: TraineeProfile[]
): TraineeProfile[] {
  if (!Array.isArray(prevTrainees) || prevTrainees.length === 0) {
    return rosterTrainees;
  }
  const prevById = new Map(prevTrainees.map((t) => [t.id, t]));
  return rosterTrainees.map((rawIncoming) => {
    const prev = prevById.get(rawIncoming.id);
    if (!prev) return rawIncoming;
    // the sync left pushHistory out because this client holds the same version: keep it
    const incoming: TraineeProfile =
      rawIncoming.pushHistory === undefined &&
      rawIncoming.pushHistorySig &&
      rawIncoming.pushHistorySig === prev.pushHistorySig &&
      Array.isArray(prev.pushHistory)
        ? { ...rawIncoming, pushHistory: prev.pushHistory }
        : rawIncoming;

    let nextSavedMeals = incoming.savedMeals;
    let savedRestored = false;
    if (Array.isArray(incoming.savedMeals) && Array.isArray(prev.savedMeals)) {
      const prevMealById = new Map(prev.savedMeals.map((m) => [m.id, m]));
      const mergedSavedMeals = incoming.savedMeals.map((meal) => {
        const prevMeal = prevMealById.get(meal.id);
        if (!prevMeal) return meal;
        const restoreMedia =
          !meal.photoDataUrl &&
          !(meal.photoDataUrls && meal.photoDataUrls.length > 0) &&
          prevMeal.updatedAt === meal.updatedAt &&
          Boolean(prevMeal.photoDataUrl || (prevMeal.photoDataUrls && prevMeal.photoDataUrls.length > 0));
        const prevChatSum = Array.isArray(prevMeal.chat)
          ? buildMealChatSummary(prevMeal.chat, prevMeal.chatReadState)
          : undefined;
        const restoreChat =
          !Array.isArray(meal.chat) &&
          Array.isArray(prevMeal.chat) &&
          isSameChatSummary(meal.chatSummary, prevChatSum);
        if (restoreMedia || restoreChat) {
          savedRestored = true;
          return {
            ...meal,
            ...(restoreMedia && prevMeal.photoDataUrl ? { photoDataUrl: prevMeal.photoDataUrl } : {}),
            ...(restoreMedia && prevMeal.photoDataUrls ? { photoDataUrls: prevMeal.photoDataUrls } : {}),
            ...(restoreChat && prevMeal.chat ? { chat: prevMeal.chat } : {}),
            ...(restoreChat && prevMeal.chatReadState ? { chatReadState: prevMeal.chatReadState } : {}),
          };
        }
        return meal;
      });
      if (savedRestored) nextSavedMeals = mergedSavedMeals;
    }

    let nextLogs = incoming.logs;
    let logsRestored = false;
    if (incoming.logs && prev.logs) {
      const mergedLogs: TraineeProfile['logs'] = { ...incoming.logs };
      for (const [dateKey, incDay] of Object.entries(incoming.logs)) {
        const prevDay = prev.logs[dateKey];
        if (!incDay?.meals || !prevDay?.meals) continue;
        let dayChanged = false;
        const mergedMeals = { ...incDay.meals };
        for (const [slotId, incMeal] of Object.entries(incDay.meals)) {
          const prevMeal = prevDay.meals[slotId];
          if (!incMeal || !prevMeal) continue;
          const incomingWasStripped =
            !incMeal.photoDataUrl &&
            !(incMeal.photoDataUrls && incMeal.photoDataUrls.length > 0) &&
            !incMeal.photoStore &&
            !incMeal.history;
          const prevHasHydratedMediaOrHistory = Boolean(
            prevMeal.photoDataUrl ||
              (prevMeal.photoDataUrls && prevMeal.photoDataUrls.length > 0) ||
              prevMeal.photoStore ||
              (prevMeal.history && prevMeal.history.length > 0)
          );
          const canRestoreMediaOrHistory =
            incomingWasStripped &&
            prevHasHydratedMediaOrHistory &&
            prevMeal.updatedAt === incMeal.updatedAt &&
            (prevMeal.items?.length || 0) === (incMeal.items?.length || 0);

          const prevChatSum = Array.isArray(prevMeal.chat)
            ? buildMealChatSummary(prevMeal.chat, prevMeal.chatReadState)
            : undefined;
          const canRestoreChat =
            !Array.isArray(incMeal.chat) &&
            Array.isArray(prevMeal.chat) &&
            isSameChatSummary(incMeal.chatSummary, prevChatSum);

          if (canRestoreMediaOrHistory || canRestoreChat) {
            dayChanged = true;
            mergedMeals[slotId] = {
              ...incMeal,
              ...(canRestoreMediaOrHistory && prevMeal.photoDataUrl
                ? { photoDataUrl: prevMeal.photoDataUrl }
                : {}),
              ...(canRestoreMediaOrHistory && prevMeal.photoDataUrls
                ? { photoDataUrls: prevMeal.photoDataUrls }
                : {}),
              ...(canRestoreMediaOrHistory && prevMeal.photoMetas
                ? { photoMetas: prevMeal.photoMetas }
                : {}),
              ...(canRestoreMediaOrHistory && prevMeal.photoStore
                ? { photoStore: prevMeal.photoStore }
                : {}),
              ...(canRestoreMediaOrHistory && prevMeal.history
                ? { history: prevMeal.history }
                : {}),
              ...(canRestoreChat && prevMeal.chat ? { chat: prevMeal.chat } : {}),
              ...(canRestoreChat && prevMeal.chatReadState
                ? { chatReadState: prevMeal.chatReadState }
                : {}),
            };
          }
        }
        if (dayChanged) {
          logsRestored = true;
          mergedLogs[dateKey] = {
            ...incDay,
            meals: mergedMeals,
          };
        }
      }
      if (logsRestored) nextLogs = mergedLogs;
    }

    let nextJobs = incoming.pendingAiJobs;
    let jobsRestored = false;
    if (Array.isArray(incoming.pendingAiJobs) && Array.isArray(prev.pendingAiJobs)) {
      const prevJobById = new Map(prev.pendingAiJobs.map((j) => [j.id, j]));
      const mergedJobs = incoming.pendingAiJobs.map((job) => {
        if (job.photoDataUrls && job.photoDataUrls.length > 0) return job;
        const prevJob = prevJobById.get(job.id);
        if (
          prevJob &&
          prevJob.status === job.status &&
          prevJob.photoDataUrls &&
          prevJob.photoDataUrls.length > 0
        ) {
          jobsRestored = true;
          return {
            ...job,
            photoDataUrls: prevJob.photoDataUrls,
            ...(prevJob.retryPayload && !job.retryPayload
              ? { retryPayload: prevJob.retryPayload }
              : {}),
          };
        }
        return job;
      });
      if (jobsRestored) nextJobs = mergedJobs;
    }

    if (!savedRestored && !logsRestored && !jobsRestored) {
      return incoming;
    }
    return {
      ...incoming,
      savedMeals: nextSavedMeals,
      logs: nextLogs,
      pendingAiJobs: nextJobs,
    };
  });
}

/**
 * סידרה דטרמיניסטית של מזהים וחותמות זמן לבדיקת ?since= ללא סריקת תוכן.
 * מחזירה null אם קיימת שורה חסרת id או updated_at כדי להבטיח טעינה מלאה בטוחה.
 */
export function serializeSyncTimestampRows(rows: unknown): string | null {
  if (!Array.isArray(rows)) return null;
  const items: string[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as { id?: unknown; updated_at?: unknown };
    const id = String(rec.id || '').trim();
    const upd =
      typeof rec.updated_at === 'string' ? rec.updated_at.trim() : '';
    if (!id || !upd) return null;
    items.push(`${id}:${upd}`);
  }
  items.sort();
  return items.join(',');
}

export interface OlderLogsInfo {
  hasOlderLogs: boolean;
  olderLogsCount: number;
  cutoffDateIso: string;
  /** The oldest stored day before the cutoff ('' = none): lets the client load older days in chunks and stop there. */
  oldestDateIso?: string;
}

/**
 * חותך יומני מתאמן לטווח ימים אחרונים בלבד לפתיחה מהירה, תוך שמירה של ימים מוגנים (היום/משימות AI פתוחות/תאריך נבחר)
 * וללא מוטציה על אובייקט המקור.
 */
export function trimTraineeLogsToWindow(
  trainee: TraineeProfile,
  cutoffDateIso: string,
  preserveDates: string[] = []
): { trainee: TraineeProfile; olderLogsInfo: OlderLogsInfo } {
  const rawLogs = trainee.logs || {};
  const preserveSet = new Set(preserveDates.filter(Boolean));
  const windowedLogs: TraineeProfile['logs'] = {};
  let olderLogsCount = 0;
  let oldestDateIso = '';

  for (const [dateKey, dayLog] of Object.entries(rawLogs)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      windowedLogs[dateKey] = dayLog;
      continue;
    }
    if (dateKey >= cutoffDateIso || preserveSet.has(dateKey)) {
      windowedLogs[dateKey] = dayLog;
    } else {
      olderLogsCount += 1;
      if (!oldestDateIso || dateKey < oldestDateIso) oldestDateIso = dateKey;
    }
  }

  return {
    trainee:
      olderLogsCount > 0
        ? { ...trainee, logs: windowedLogs }
        : trainee,
    olderLogsInfo: {
      hasOlderLogs: olderLogsCount > 0,
      olderLogsCount,
      cutoffDateIso,
      oldestDateIso,
    },
  };
}

export type GranularDayMetricsPatch = {
  dayType?: TraineeProfile['logs'][string]['dayType'];
  isObservationDay?: boolean;
  waterCups?: number;
  waterGoal?: number;
  weightKg?: number | null;
  sleepHours?: number | null;
  steps?: number;
  stepsSource?: TraineeProfile['logs'][string]['stepsSource'];
  stepsSyncedAt?: string;
  workoutLog?: TraineeProfile['logs'][string]['workoutLog'] | null;
  cardioLog?: TraineeProfile['logs'][string]['cardioLog'] | null;
};

export type GranularTraineeMutationPayload =
  | {
      kind: 'patch-day-metrics';
      traineeId: string;
      date: string;
      patch: GranularDayMetricsPatch;
    }
  | {
      kind: 'upsert-meal-slot';
      traineeId: string;
      date: string;
      mealSlotId: string;
      meal: TraineeProfile['logs'][string]['meals'][string];
    }
  | {
      kind: 'full-delta';
      delta: TraineeUpdateDeltaPayload;
    };

const DAY_METRIC_KEYS = [
  'dayType',
  'isObservationDay',
  'waterCups',
  'waterGoal',
  'weightKg',
  'sleepHours',
  'steps',
  'stepsSource',
  'stepsSyncedAt',
  'workoutLog',
  'cardioLog',
] as const;

/**
 * מפרק מוטציית מתאמן למוטציה אטומית דקה (patch-day-metrics ~150B או upsert-meal-slot)
 * כל אימת שרק יום בודד או ארוחה בודדת השתנו — ומונע שליחה חוזרת של יומנים/תמונות שלמות.
 */
export function extractGranularTraineeMutation(
  prev: TraineeProfile | undefined,
  next: TraineeProfile
): GranularTraineeMutationPayload {
  if (!prev || prev.id !== next.id) {
    return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
  }

  const profileFieldsSame =
    next.name === prev.name &&
    next.goal === prev.goal &&
    next.currentWeight === prev.currentWeight &&
    next.targetWeight === prev.targetWeight &&
    next.weightHistory === prev.weightHistory &&
    next.measurementsHistory === prev.measurementsHistory &&
    next.weeklyCheckIns === prev.weeklyCheckIns &&
    next.onboarding === prev.onboarding &&
    next.favoriteFoodIds === prev.favoriteFoodIds &&
    next.mealCardShortcuts === prev.mealCardShortcuts &&
    next.savedMeals === prev.savedMeals &&
    next.customServingTools === prev.customServingTools &&
    next.customFoodUnits === prev.customFoodUnits &&
    next.recentContextChips === prev.recentContextChips &&
    next.recentLabelProducts === prev.recentLabelProducts &&
    next.customFoods === prev.customFoods &&
    next.pendingAiJobs === prev.pendingAiJobs &&
    next.coachMealAlerts === prev.coachMealAlerts;

  if (!profileFieldsSame) {
    return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
  }

  const prevLogs = prev.logs || {};
  const nextLogs = next.logs || {};
  const allDates = new Set([...Object.keys(prevLogs), ...Object.keys(nextLogs)]);
  const changedDates: string[] = [];
  for (const d of Array.from(allDates)) {
    if (prevLogs[d] !== nextLogs[d]) {
      changedDates.push(d);
    }
  }

  if (changedDates.length !== 1) {
    return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
  }

  const dateKey = changedDates[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
  }

  const prevDay = prevLogs[dateKey];
  const nextDay = nextLogs[dateKey];
  if (!nextDay) {
    return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
  }

  const mealsMapSameRef = Boolean(prevDay && nextDay.meals === prevDay.meals);
  const nextMealEntries = Object.entries(nextDay.meals || {});

  if (mealsMapSameRef || (!prevDay && nextMealEntries.length === 0)) {
    const patch: GranularDayMetricsPatch = {};
    let hasMetricDiff = false;
    for (const k of DAY_METRIC_KEYS) {
      if (!prevDay || nextDay[k] !== prevDay[k]) {
        if (nextDay[k] !== undefined || (prevDay && prevDay[k] !== undefined)) {
          (patch as Record<string, unknown>)[k] = nextDay[k] ?? null;
          hasMetricDiff = true;
        }
      }
    }
    if (hasMetricDiff) {
      return {
        kind: 'patch-day-metrics',
        traineeId: next.id,
        date: dateKey,
        patch,
      };
    }
  }

  // בדיקה אם רק תא ארוחה בודד השתנה באותו יום (ללא שינויי מדדי יום אחרים)
  const scalarsEqual =
    Boolean(prevDay) &&
    DAY_METRIC_KEYS.every((k) => nextDay[k] === prevDay![k]);

  if (scalarsEqual || (!prevDay && nextMealEntries.length === 1)) {
    const prevMeals = prevDay?.meals || {};
    const nextMeals = nextDay.meals || {};
    const allSlotIds = new Set([
      ...Object.keys(prevMeals),
      ...Object.keys(nextMeals),
    ]);
    const changedSlots = Array.from(allSlotIds).filter(
      (sid) => prevMeals[sid] !== nextMeals[sid]
    );
    if (changedSlots.length === 1) {
      const slotId = changedSlots[0];
      const nextMeal = nextMeals[slotId];
      const prevMeal = prevMeals[slotId];
      if (nextMeal) {
        const compactMeal = { ...nextMeal };
        if (prevMeal && nextMeal.photoStore === prevMeal.photoStore) {
          delete compactMeal.photoStore;
        }
        if (prevMeal && nextMeal.history === prevMeal.history) {
          delete compactMeal.history;
        }
        if (prevMeal && nextMeal.chat === prevMeal.chat) {
          delete compactMeal.chat;
        }
        if (prevMeal && nextMeal.chatReadState === prevMeal.chatReadState) {
          delete compactMeal.chatReadState;
        }
        delete compactMeal.chatSummary;
        return {
          kind: 'upsert-meal-slot',
          traineeId: next.id,
          date: dateKey,
          mealSlotId: slotId,
          meal: compactMeal,
        };
      }
    }
  }

  return { kind: 'full-delta', delta: buildTraineeUpdateDeltaPayload(prev, next) };
}
