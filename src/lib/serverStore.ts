import { sectionHash } from '@/lib/syncDelta';
import { windowRosterLogs } from '@/lib/traineeSanitize';
import fs from 'fs';
import path from 'path';
import { rehydrateLiteHistories } from '@/lib/mealHistoryLite';
import { sealMealHistories } from '@/lib/mealPhotoHistory';
import {
  DEFAULT_TEMPLATES,
  stripLegacySeededRecommendedOptionsFromTemplate,
  stripLegacySeededRecommendedOptionsFromTrainee,
} from '@/data/israeliFoodCatalog';
import {
  AccountStatus,
  AppReleasePolicy,
  AppUpdatePushHistoryEntry,
  AuthSessionUser,
  CoachDirectoryItem,
  CoachProfile,
  CoachPushSubscriptionSettings,
  CustomFoodItem,
  NutritionTemplate,
  PendingAiMealJob,
  QuickContextChip,
  TraineeFcmTokenEntry,
  TraineeGroup,
  TraineeProfile,
  TraineeWebPushSubscriptionEntry,
  UserClientVersionInfo,
  UserRole,
} from '@/types/nutrition';
import { hashPassword, passwordNeedsRehash } from '@/lib/serverAuth';
import {
  OlderLogsInfo,
  redactFcmTokens,
  redactWebPushSubscriptions,
  sanitizeTraineeForClient,
  sanitizeTraineeForRosterList,
  trimTargetHistoryForLogs,
  trimTraineeLogsToWindow,
} from '@/lib/traineeSanitize';
export {
  sanitizeTraineeForClient,
  sanitizeTraineeForRosterList,
  trimTargetHistoryForLogs,
  trimTraineeLogsToWindow,
};
export type { OlderLogsInfo };
import { normalizeTemplateFallback } from '@/lib/mealSlots';
import {
  AiTargetAuthorizationResult,
  canCoachAccessTraineeTarget,
  evaluateTraineeAiTargetAuthorization,
  TraineeAccessLookupResult,
} from '@/lib/traineeAccess';
export type { AiTargetAuthorizationResult };
import {
  checkTraineeEmailExistsInSupabase,
  computeSyncStampDigest,
  deleteCoachFromSupabase,
  deleteGroupFromSupabase,
  deleteTemplateFromSupabase,
  deleteTraineeFromSupabase,
  findTraineeLoginCandidateInSupabase,
  getRosterSyncStampFromSupabase,
  getRosterSyncStampPartsFromSupabase,
  loadRosterTraineeIndexFromSupabase,
  loadRosterMetaStateFromSupabase,
  loadRosterTraineesByIdsFromSupabase,
  type RosterTraineeIndexRow,
  getTraineeChatSyncStampFromSupabase,
  getTraineeSyncStampFromSupabase,
  isSupabaseConfigured,
  LiveAuthRecord,
  loadAppReleasePolicyFromSupabase,
  loadCoachLiveAuthState,
  loadCoachScopedStateFromSupabase,
  loadCustomFoodsContextFromSupabase,
  loadMetaCoachesGroupsTemplatesFromSupabase,
  loadQuickChipsContextForTraineeFromSupabase,
  loadSemanticSearchEnabledFromSupabase,
  loadSingleCoachFromSupabase,
  loadSingleTraineeFromSupabase,
  loadSingleTraineeOutcomeFromSupabase,
  loadSingleTraineeWindowOutcomeFromSupabase,
  loadTraineeAiContextOutcomeFromSupabase,
  loadSingleTraineeWithVersionFromSupabase,
  loadStateFromSupabase,
  loadTraineeAccessStateFromSupabase,
  loadTraineeIdsForCoachFromSupabase,
  loadTraineeIdsInGroupFromSupabase,
  loadTraineeLiveAuthState,
  loadTraineePendingAiJobsFromSupabase,
  loadTraineeSyncBundleFromSupabase,
  loadUserTemplatesOnlyFromSupabase,
  parseRosterSyncVersion,
  RosterSyncStampParts,
  RosterSyncViewer,
  saveAppReleasePolicyToSupabase,
  saveCoachCustomFoodsToSupabase,
  saveCoachInviteCodeToSupabase,
  saveCoachPushSettingsToSupabase,
  saveCoachesToSupabase,
  saveGlobalCustomFoodsToSupabase,
  saveGlobalQuickChipsToSupabase,
  saveGroupsToSupabase,
  saveSemanticSearchEnabledToSupabase,
  saveShowScraperSourcesToSupabase,
  saveSingleTraineeCasToSupabase,
  saveTemplatesToSupabase,
  saveTraineesToSupabase,
  touchUserLastSeenInSupabase,
  TraineeLoginLookupResult,
  recordUserClientVersionInSupabase,
  appendAppUpdatePushHistoryInSupabase,
  replacePasswordHashInSupabase,
  loadTraineeSavedMealTextsFromSupabase,
  type SavedMealText,
  loadTraineeLoggedFoodsFromSupabase,
  searchTraineeLoggedFoodsFromSupabase,
  listTraineeLoggedFoodsFromSupabase,
  type TraineeLoggedFoodsResult,
} from '@/lib/supabase';
import { createHash } from 'crypto';
import { applyTargetHistory, israelTodayKey, type TargetEffectiveFrom } from '@/lib/targetHistory';
import { buildLoggedFoodIndex, loggedFoodRowsFromLogs, loggedFoodSearchTerms } from '@/lib/loggedFoodIndex';
export { parseRosterSyncVersion };
export type { RosterSyncStampParts, RosterSyncViewer };

export interface ServerDatabaseState {
  coachEmail: string;
  coachPasswordHash: string;
  coachInviteCode: string;
  coaches: CoachProfile[];
  groups: TraineeGroup[];
  templates: NutritionTemplate[];
  trainees: TraineeProfile[];
  globalQuickChips?: QuickContextChip[];
  globalCustomFoods?: CustomFoodItem[];
  coachCustomFoods?: Record<string, CustomFoodItem[]>;
  coachPushSettings?: Record<string, CoachPushSubscriptionSettings>;
  appReleasePolicy?: AppReleasePolicy;
  showScraperSourcesToAdmin?: boolean;
  semanticSearchEnabled?: boolean;
  userClientVersions?: Record<string, UserClientVersionInfo>;
  appUpdatePushHistory?: AppUpdatePushHistoryEntry[];
  readErrors?: string[];
}

const LOCAL_DB_DIR = path.join(process.cwd(), '.data');
const LOCAL_DB_FILE = path.join(LOCAL_DB_DIR, 'spot-server-db.json');

declare global {
  // eslint-disable-next-line no-var
  var __spotServerDbCache: ServerDatabaseState | undefined;
  // eslint-disable-next-line no-var
  var __spotLastClientVersionCache: Map<string, UserClientVersionInfo> | undefined;
  // eslint-disable-next-line no-var
  var __spotSemanticFlagCache: { value: boolean; expiresAt: number } | undefined;
  // eslint-disable-next-line no-var
  var __spotTraineeWriteLocks: Map<string, Promise<unknown>> | undefined;
  // eslint-disable-next-line no-var
  var __spotMetaWriteLock: Promise<unknown> | undefined;
  // eslint-disable-next-line no-var
  var __spotLocalTraineeChatVersions: Map<string, number> | undefined;
}

function bumpLocalTraineeChatVersion(traineeId: string): void {
  if (!traineeId) return;
  const map = (global.__spotLocalTraineeChatVersions ||= new Map());
  map.set(traineeId, (map.get(traineeId) || 1) + 1);
}

async function runWithMetaLock<T>(task: () => Promise<T>): Promise<T> {
  const prev = global.__spotMetaWriteLock || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  global.__spotMetaWriteLock = chained;
  await prev.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (global.__spotMetaWriteLock === chained) {
      global.__spotMetaWriteLock = undefined;
    }
  }
}

async function runWithTraineeLock<T>(
  traineeId: string,
  task: () => Promise<T>
): Promise<T> {
  if (!global.__spotTraineeWriteLocks) {
    global.__spotTraineeWriteLocks = new Map();
  }
  const prev = global.__spotTraineeWriteLocks.get(traineeId) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  global.__spotTraineeWriteLocks.set(traineeId, chained);
  await prev.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (global.__spotTraineeWriteLocks.get(traineeId) === chained) {
      global.__spotTraineeWriteLocks.delete(traineeId);
    }
  }
}

const DEFAULT_GROUPS: TraineeGroup[] = [
  {
    id: 'grp-cut',
    name: 'חיטוב ומיצוק',
    color: '#d67d09',
    ownerCoachId: 'coach-admin',
  },
  {
    id: 'grp-bulk',
    name: 'עלייה במסת שריר',
    color: '#38bdf8',
    ownerCoachId: 'coach-admin',
  },
  {
    id: 'grp-vip',
    name: 'ליווי VIP',
    color: '#ff5e7e',
    ownerCoachId: 'coach-admin',
  },
];

interface BootstrapCoachConfig {
  email: string;
  passwordHash: string;
  inviteCode: string;
}

let cachedBootstrapCoach: BootstrapCoachConfig | null = null;

/**
 * Bootstrap super-admin credentials come ONLY from COACH_EMAIL / COACH_PASSWORD /
 * COACH_INVITE_CODE. Insecure defaults exist for local development only; in
 * production a missing value disables that credential (fail closed).
 * Memoized because scrypt hashing is intentionally slow.
 */
function getBootstrapCoachConfig(): BootstrapCoachConfig {
  if (cachedBootstrapCoach) return cachedBootstrapCoach;
  const isProd = process.env.NODE_ENV === 'production';
  const email = (process.env.COACH_EMAIL || (isProd ? '' : 'coach@spot.co.il'))
    .trim()
    .toLowerCase();
  const password = (process.env.COACH_PASSWORD || (isProd ? '' : '123456')).trim();
  const inviteCode = (process.env.COACH_INVITE_CODE || (isProd ? '' : 'SPOT2026')).trim();
  cachedBootstrapCoach = {
    email,
    passwordHash: password ? hashPassword(password) : '',
    inviteCode,
  };
  return cachedBootstrapCoach;
}

function createCleanInitialState(): ServerDatabaseState {
  const bootstrap = getBootstrapCoachConfig();
  return {
    coachEmail: bootstrap.email,
    coachPasswordHash: bootstrap.passwordHash,
    coachInviteCode: bootstrap.inviteCode,
    coaches: [],
    groups: DEFAULT_GROUPS,
    templates: DEFAULT_TEMPLATES,
    trainees: [],
    globalQuickChips: [],
    globalCustomFoods: [],
    coachCustomFoods: {},
    coachPushSettings: {},
    appReleasePolicy: { androidBlockedUpToVersionCode: 0 },
    showScraperSourcesToAdmin: false,
    semanticSearchEnabled: false,
    userClientVersions: {},
    appUpdatePushHistory: [],
  };
}

function loadLocalServerFile(): ServerDatabaseState {
  if (global.__spotServerDbCache) {
    return global.__spotServerDbCache;
  }

  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      const raw = fs.readFileSync(LOCAL_DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as ServerDatabaseState;
      parsed.coaches = Array.isArray(parsed.coaches) ? parsed.coaches : [];
      parsed.groups =
        Array.isArray(parsed.groups) && parsed.groups.length > 0
          ? parsed.groups
          : DEFAULT_GROUPS;
      parsed.globalQuickChips = Array.isArray(parsed.globalQuickChips)
        ? parsed.globalQuickChips
        : [];
      parsed.globalCustomFoods = Array.isArray(parsed.globalCustomFoods)
        ? parsed.globalCustomFoods
        : [];
      parsed.coachCustomFoods =
        parsed.coachCustomFoods && typeof parsed.coachCustomFoods === 'object'
          ? parsed.coachCustomFoods
          : {};
      parsed.coachPushSettings =
        parsed.coachPushSettings && typeof parsed.coachPushSettings === 'object'
          ? parsed.coachPushSettings
          : {};
      global.__spotServerDbCache = parsed;
      return parsed;
    }
  } catch {
    // ignore
  }

  const fresh = createCleanInitialState();
  global.__spotServerDbCache = fresh;
  saveLocalServerFile(fresh);
  return fresh;
}

function saveLocalServerFile(state: ServerDatabaseState) {
  global.__spotServerDbCache = state;
  try {
    if (!fs.existsSync(LOCAL_DB_DIR)) {
      fs.mkdirSync(LOCAL_DB_DIR, { recursive: true });
    }
    fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch {
    // Serverless environment uses Supabase directly
  }
}

async function loadServerStateInternal(
  includeTrainees: boolean,
  traineeScopeCoachId?: string,
  forRoster = false
): Promise<ServerDatabaseState> {
  const bootstrap = getBootstrapCoachConfig();
  const coachEmail = bootstrap.email;
  const coachPasswordHash = bootstrap.passwordHash;
  const coachInviteCode = bootstrap.inviteCode;

  if (isSupabaseConfigured) {
    const remote = forRoster
      ? await loadRosterMetaStateFromSupabase()
      : !includeTrainees
      ? await loadMetaCoachesGroupsTemplatesFromSupabase()
      : traineeScopeCoachId
      ? await loadCoachScopedStateFromSupabase(traineeScopeCoachId)
      : await loadStateFromSupabase();

    let templates = remote.templates;
    if (templates.length === 0) {
      templates = DEFAULT_TEMPLATES;
      if (remote.readErrors.length === 0) {
        try {
          await saveTemplatesToSupabase(templates);
        } catch {
          // ignore auto-seed errors on initial read
        }
      }
    }

    let groups = remote.groups;
    if (groups.length === 0) {
      groups = DEFAULT_GROUPS;
      if (remote.readErrors.length === 0) {
        try {
          await saveGroupsToSupabase(groups);
        } catch {
          // ignore auto-seed errors on initial read
        }
      }
    }

    const cleanedTemplates = templates.map(
      (tpl) => stripLegacySeededRecommendedOptionsFromTemplate(tpl).template
    );
    const cleanedTrainees = includeTrainees
      ? remote.trainees.map(
          (t) => stripLegacySeededRecommendedOptionsFromTrainee(t).trainee
        )
      : [];

    return {
      coachEmail,
      coachPasswordHash,
      coachInviteCode: remote.coachInviteCode || coachInviteCode,
      coaches: remote.coaches,
      groups,
      templates: cleanedTemplates,
      trainees: cleanedTrainees,
      globalQuickChips: remote.globalQuickChips || [],
      globalCustomFoods: remote.globalCustomFoods || [],
      coachCustomFoods: remote.coachCustomFoods || {},
      coachPushSettings: remote.coachPushSettings || {},
      appReleasePolicy: remote.appReleasePolicy || {
        androidBlockedUpToVersionCode: 0,
      },
      showScraperSourcesToAdmin: Boolean(remote.showScraperSourcesToAdmin),
      semanticSearchEnabled: Boolean(remote.semanticSearchEnabled),
      userClientVersions: remote.userClientVersions || {},
      appUpdatePushHistory: remote.appUpdatePushHistory || [],
      readErrors: remote.readErrors,
    };
  }

  const localState = loadLocalServerFile();
  const rawTrainees = includeTrainees ? localState.trainees || [] : [];
  const scopedTrainees =
    includeTrainees && traineeScopeCoachId
      ? rawTrainees.filter(
          (t) =>
            t.primaryCoachId === traineeScopeCoachId ||
            (Array.isArray(t.sharedCoachIds) &&
              t.sharedCoachIds.includes(traineeScopeCoachId))
        )
      : rawTrainees;

  return {
    ...localState,
    coachEmail,
    coachPasswordHash,
    coachInviteCode: localState.coachInviteCode || coachInviteCode,
    templates: (localState.templates || []).map(
      (tpl) => stripLegacySeededRecommendedOptionsFromTemplate(tpl).template
    ),
    trainees: scopedTrainees.map(
      (t) => stripLegacySeededRecommendedOptionsFromTrainee(t).trainee
    ),
    appReleasePolicy: localState.appReleasePolicy || {
      androidBlockedUpToVersionCode: 0,
    },
  };
}

/**
 * טוען את מטא-המערכת, המאמנים, הקבוצות והתבניות ללא סריקה של טבלת trainees.
 */
export async function getServerMetaAndCoachesState(): Promise<ServerDatabaseState> {
  return loadServerStateInternal(false);
}

/**
 * טוען רק את מתאמני המאמן המורשים יחד עם מטא-המערכת כדי להימנע מסריקת כל הטבלה.
 */
export async function getServerCoachRosterState(
  coachId: string
): Promise<ServerDatabaseState> {
  return loadServerStateInternal(true, coachId);
}

/** Ids and versions of the roster (of one coach, or all), without loading the rows. Null = use the full load. */
export async function getRosterTraineeIndexOnServer(coachId?: string): Promise<RosterTraineeIndexRow[] | null> {
  if (isSupabaseConfigured) return loadRosterTraineeIndexFromSupabase(coachId);
  const { trainees } = await loadServerStateInternal(true, coachId);
  return trainees.map((t) => {
    const { lastSeenAt, ...content } = t;
    return { id: t.id, version: sectionHash(content), ...(lastSeenAt ? { lastSeenAt } : {}) };
  });
}

/** What the roster answer needs besides the trainees. READ ONLY (parts are shared between requests; no client versions). */
export async function getServerRosterMetaState(): Promise<ServerDatabaseState> {
  return loadServerStateInternal(false, undefined, true);
}

/**
 * Profiles of the given roster ids only; with `logsFrom`, without old log days (see windowRosterLogs) — never write
 * those back. A row that could not be read is missing, and `error` is set.
 */
export async function loadRosterTraineesOnServer(
  ids: string[],
  logsFrom?: string
): Promise<{ rows: { trainee: TraineeProfile; version: string }[]; error?: string }> {
  if (ids.length === 0) return { rows: [] };
  const windowed = (t: TraineeProfile) => (logsFrom ? windowRosterLogs(t, logsFrom) : t);
  if (isSupabaseConfigured) {
    const res = await loadRosterTraineesByIdsFromSupabase(ids, logsFrom);
    return {
      ...res,
      rows: res.rows.map((r) => ({
        ...r,
        trainee: windowed(stripLegacySeededRecommendedOptionsFromTrainee(r.trainee).trainee),
      })),
    };
  }
  const wanted = new Set(ids);
  const { trainees } = await loadServerStateInternal(true);
  return {
    rows: trainees
      .filter((t) => wanted.has(t.id))
      .map((t) => {
        const { lastSeenAt: _seen, ...content } = t;
        void _seen;
        return { trainee: windowed(t), version: sectionHash(content) };
      }),
  };
}

export async function getServerDbState(): Promise<ServerDatabaseState> {
  return loadServerStateInternal(true);
}

export async function findTraineeLoginCandidateOnServer(
  cleanEmail: string
): Promise<TraineeLoginLookupResult> {
  if (isSupabaseConfigured) {
    return await findTraineeLoginCandidateInSupabase(cleanEmail);
  }
  const targetEmail = cleanEmail.trim().toLowerCase();
  const state = loadLocalServerFile();
  const matched = (state.trainees || []).find(
    (t) => (t.email || '').trim().toLowerCase() === targetEmail
  );
  if (!matched) return { candidate: null };
  return {
    candidate: {
      id: matched.id,
      email: matched.email || '',
      password: matched.password || '',
      status: matched.status || 'active',
      name: matched.name,
      sessionVersion: Math.max(1, Number(matched.sessionVersion) || 1),
    },
  };
}

export async function checkTraineeEmailExistsOnServer(
  cleanEmail: string
): Promise<{ exists: boolean; dbUnavailable?: boolean; dbError?: string }> {
  if (isSupabaseConfigured) {
    return await checkTraineeEmailExistsInSupabase(cleanEmail);
  }
  const targetEmail = cleanEmail.trim().toLowerCase();
  const state = loadLocalServerFile();
  const exists = (state.trainees || []).some(
    (t) => (t.email || '').trim().toLowerCase() === targetEmail
  );
  return { exists };
}

export async function createSingleTraineeOnServer(
  trainee: TraineeProfile
): Promise<void> {
  if (isSupabaseConfigured) {
    await saveTraineesToSupabase([trainee]);
    return;
  }
  const current = loadLocalServerFile();
  saveLocalServerFile({
    ...current,
    trainees: [...(current.trainees || []), trainee],
  });
}

export function invalidateSemanticSearchFlagCache(nextValue?: boolean): void {
  if (typeof nextValue === 'boolean') {
    globalThis.__spotSemanticFlagCache = {
      value: nextValue,
      expiresAt: Date.now() + 20_000,
    };
    return;
  }
  globalThis.__spotSemanticFlagCache = undefined;
}

/**
 * קריאה מהירה (~0ms בקאש, או שאילתת מטה בודדת) למצב מתג החיפוש הסמנטי,
 * כדי לא לעכב את מסלול החיפוש המהיר בשליפת כל טבלאות האפליקציה.
 */
export async function getSemanticSearchEnabledFast(): Promise<boolean> {
  const cached = globalThis.__spotSemanticFlagCache;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let enabled = false;
  if (isSupabaseConfigured) {
    enabled = await loadSemanticSearchEnabledFromSupabase();
  } else {
    enabled = Boolean(loadLocalServerFile().semanticSearchEnabled);
  }

  globalThis.__spotSemanticFlagCache = {
    value: enabled,
    expiresAt: Date.now() + 20_000,
  };
  return enabled;
}

export async function getAppReleasePolicyFromServer(): Promise<AppReleasePolicy> {
  if (isSupabaseConfigured) {
    return await loadAppReleasePolicyFromSupabase();
  }
  const state = await getServerDbState();
  return (
    state.appReleasePolicy || {
      androidBlockedUpToVersionCode: 0,
    }
  );
}

export async function getTraineeAuthStateFromServer(
  traineeId: string
): Promise<LiveAuthRecord | null> {
  if (isSupabaseConfigured) {
    return await loadTraineeLiveAuthState(traineeId);
  }
  const state = await getServerDbState();
  const found = state.trainees.find((t) => t.id === traineeId);
  if (!found) return null;
  return {
    id: found.id,
    role: 'trainee',
    name: found.name,
    status: found.status || 'active',
    sessionVersion: Math.max(1, Number(found.sessionVersion) || 1),
    lastSeenAt: found.lastSeenAt,
  };
}

export async function getCoachAuthStateFromServer(
  coachId: string
): Promise<LiveAuthRecord | null> {
  if (isSupabaseConfigured) {
    return await loadCoachLiveAuthState(coachId);
  }
  const state = await getServerDbState();
  const found = state.coaches.find((c) => c.id === coachId);
  if (!found) return null;
  return {
    id: found.id,
    role: 'coach',
    name: found.name,
    status: found.status || 'active',
    sessionVersion: Math.max(1, Number(found.sessionVersion) || 1),
    lastSeenAt: found.lastSeenAt,
  };
}

export async function touchUserLastSeenOnServer(
  role: 'trainee' | 'coach',
  userId: string,
  prevLastSeenAt?: string
): Promise<void> {
  const prevTs = prevLastSeenAt ? Date.parse(prevLastSeenAt) : 0;
  if (Number.isFinite(prevTs) && prevTs > 0 && Date.now() - prevTs < 45_000) {
    return;
  }
  const nowIso = new Date().toISOString();
  if (isSupabaseConfigured) {
    await touchUserLastSeenInSupabase(role, userId, nowIso);
    return;
  }
  const state = loadLocalServerFile();
  if (role === 'trainee') {
    state.trainees = state.trainees.map((t) =>
      t.id === userId ? { ...t, lastSeenAt: nowIso } : t
    );
  } else {
    state.coaches = state.coaches.map((c) =>
      c.id === userId ? { ...c, lastSeenAt: nowIso } : c
    );
  }
  saveLocalServerFile(state);
}

export async function recordUserClientVersionOnServer(
  role: UserRole,
  userId: string,
  info: Omit<UserClientVersionInfo, 'updatedAt'>
): Promise<void> {
  const key = `${role}:${userId}`;
  const cache = (global.__spotLastClientVersionCache ||= new Map());
  const cached = cache.get(key);
  const nowMs = Date.now();
  const normalized: UserClientVersionInfo = {
    platform: String(info.platform || 'unknown').slice(0, 32),
    appVersionCode:
      typeof info.appVersionCode === 'number' && Number.isFinite(info.appVersionCode)
        ? Math.round(info.appVersionCode)
        : null,
    appVersionName: info.appVersionName
      ? String(info.appVersionName).slice(0, 48)
      : null,
    webBuildId: info.webBuildId ? String(info.webBuildId).slice(0, 64) : null,
    updatedAt: new Date(nowMs).toISOString(),
  };

  if (cached) {
    const cachedTs = Date.parse(cached.updatedAt || '');
    const sameVersion =
      cached.platform === normalized.platform &&
      (cached.appVersionCode ?? null) === (normalized.appVersionCode ?? null) &&
      (cached.appVersionName ?? null) === (normalized.appVersionName ?? null) &&
      (cached.webBuildId ?? null) === (normalized.webBuildId ?? null);
    if (sameVersion && Number.isFinite(cachedTs) && nowMs - cachedTs < 30 * 60_000) {
      return;
    }
  }
  cache.set(key, normalized);

  if (isSupabaseConfigured) {
    try {
      await recordUserClientVersionInSupabase(key, normalized);
    } catch {
      // שקט: לא חוסם פעילות heartbeat רגילה
    }
    return;
  }

  const state = loadLocalServerFile();
  state.userClientVersions = {
    ...(state.userClientVersions || {}),
    [key]: normalized,
  };
  saveLocalServerFile(state);
}

export async function appendAppUpdatePushHistoryOnServer(
  entry: AppUpdatePushHistoryEntry
): Promise<AppUpdatePushHistoryEntry[]> {
  if (isSupabaseConfigured) {
    return await appendAppUpdatePushHistoryInSupabase(entry);
  }
  const state = loadLocalServerFile();
  const nextList = [
    entry,
    ...(Array.isArray(state.appUpdatePushHistory) ? state.appUpdatePushHistory : []),
  ].slice(0, 25);
  state.appUpdatePushHistory = nextList;
  saveLocalServerFile(state);
  return nextList;
}

export async function getSingleTraineeOutcomeFromServer(
  traineeId: string
): Promise<{
  trainee: TraineeProfile | null;
  dbUnavailable?: boolean;
  dbError?: string;
}> {
  if (isSupabaseConfigured) {
    const res = await loadSingleTraineeOutcomeFromSupabase(traineeId);
    return {
      trainee: res.trainee
        ? stripLegacySeededRecommendedOptionsFromTrainee(res.trainee).trainee
        : null,
      dbUnavailable: res.dbUnavailable,
      dbError: res.dbError,
    };
  }
  const state = await getServerDbState();
  const found = state.trainees.find((t) => t.id === traineeId);
  return {
    trainee: found
      ? stripLegacySeededRecommendedOptionsFromTrainee(found).trainee
      : null,
  };
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Pure: keep non-date keys (meta) and date keys within [from, to]. */
export function filterLogsToRange(
  logs: TraineeProfile['logs'],
  from: string,
  to: string
): TraineeProfile['logs'] {
  const out: TraineeProfile['logs'] = {};
  for (const [k, v] of Object.entries(logs || {})) {
    if (!DATE_KEY_RE.test(k) || (k >= from && k <= to)) out[k] = v;
  }
  return out;
}

/**
 * READ-ONLY windowed trainee load (logs limited to [from, to] inclusive; profile and meta intact).
 * Never pass the result to an updater / save path.
 */
export async function getSingleTraineeWindowFromServer(
  traineeId: string,
  from: string,
  to: string
): Promise<TraineeProfile | null> {
  if (isSupabaseConfigured) {
    const res = await loadSingleTraineeWindowOutcomeFromSupabase(traineeId, from, to);
    if (res.dbUnavailable) throw new Error(res.dbError || 'DB unavailable');
    return res.trainee
      ? stripLegacySeededRecommendedOptionsFromTrainee(res.trainee).trainee
      : null;
  }
  const full = await getSingleTraineeFromServer(traineeId);
  return full ? { ...full, logs: filterLogsToRange(full.logs, from, to) } : null;
}

/**
 * The trainee as an AI meal analysis needs it: profile fields for the prompt and the access check, plus the diary
 * days in [from, to]. READ ONLY: the row is incomplete (no password, templates, histories, saved meals...).
 */
export async function getTraineeAiContextFromServer(
  traineeId: string,
  from: string,
  to: string
): Promise<TraineeProfile | null> {
  if (isSupabaseConfigured) {
    const res = await loadTraineeAiContextOutcomeFromSupabase(traineeId, from, to);
    if (res.dbUnavailable) throw new Error(res.dbError || 'DB unavailable');
    return res.trainee;
  }
  return getSingleTraineeWindowFromServer(traineeId, from, to);
}

/** Texts of a trainee's saved meals for the semantic saved-meal search (see loadTraineeSavedMealTextsFromSupabase). */
export async function getTraineeSavedMealTexts(traineeId: string): Promise<SavedMealText[] | null> {
  if (isSupabaseConfigured) return loadTraineeSavedMealTextsFromSupabase(traineeId);
  const t = await getSingleTraineeFromServer(traineeId);
  if (!t) return null;
  return (t.savedMeals || [])
    .filter((p) => p && p.id)
    // cut like the RPC (title 90, names 60) so the embedding text matches savedMealEmbedText
    .map((p) => ({ id: p.id, title: String(p.title || '').slice(0, 90), itemNames: (p.items || []).slice(0, 12).map((i) => String(i.name || '').slice(0, 60)).join(', ') }));
}

/**
 * Every distinct food a trainee ever logged, for the logged-food search (see loadTraineeLoggedFoodsFromSupabase).
 * Supabase: the database builds the list; the trainee row never leaves Postgres. Local file store (dev/tests): the
 * same rows from the TypeScript twin, stamped with a hash of the diary.
 */
export async function getTraineeLoggedFoods(
  traineeId: string,
  since?: string | null,
  delta = false
): Promise<TraineeLoggedFoodsResult> {
  // local store: no previous version is kept, so a changed diary always gets the whole list
  if (isSupabaseConfigured) return loadTraineeLoggedFoodsFromSupabase(traineeId, since, delta);
  const t = await getSingleTraineeFromServer(traineeId);
  if (!t) return { status: 'not_found' };
  const stamp = createHash('sha1').update(JSON.stringify(t.logs ?? {})).digest('hex').slice(0, 16);
  if (since && since === stamp) return { status: 'unchanged', stamp };
  return { status: 'ok', stamp, rows: loggedFoodRowsFromLogs(t.logs) };
}

/**
 * Logged foods that may match `query` (agents' search_food). Supabase: filtered in the database on the cached list
 * (see searchTraineeLoggedFoodsFromSupabase); local file store: all rows (the caller ranks and cuts them).
 */
export async function searchTraineeLoggedFoodRows(traineeId: string, query: string): Promise<unknown[]> {
  if (isSupabaseConfigured) {
    return (await searchTraineeLoggedFoodsFromSupabase(traineeId, query, loggedFoodSearchTerms(query))) ?? [];
  }
  const t = await getSingleTraineeFromServer(traineeId);
  return t ? loggedFoodRowsFromLogs(t.logs) : [];
}

/**
 * One page of the trainee's logged food names for agents (list_logged_foods). Supabase: sliced from the cached list in
 * the database; local file store: the same order computed here. null = unavailable.
 */
export async function listTraineeLoggedFoods(
  traineeId: string,
  sort: 'most_used' | 'recent',
  offset: number,
  limit: number
): Promise<{ total: number; rows: Array<{ name: string; uses: number; lastDate: string; parentName: string | null }> } | null> {
  type Row = { name: string; uses: number; lastDate: string; parentName: string | null };
  if (isSupabaseConfigured) {
    const res = await listTraineeLoggedFoodsFromSupabase(traineeId, sort, offset, limit);
    if (!res) return null;
    const rows: Row[] = [];
    for (const r of res.rows as Array<Record<string, unknown>>) {
      const name = String(r?.name ?? '').trim();
      if (!name) continue;
      rows.push({ name, uses: Number(r.uses) || 1, lastDate: String(r.lastDate ?? ''), parentName: typeof r.parentName === 'string' ? r.parentName : null });
    }
    return { total: res.total, rows };
  }
  const t = await getSingleTraineeFromServer(traineeId);
  if (!t) return null;
  const all = buildLoggedFoodIndex(loggedFoodRowsFromLogs(t.logs), 5000).map((e) => ({ name: e.n, uses: e.c, lastDate: e.d, parentName: e.pn ?? null }));
  if (sort === 'most_used') all.sort((a, b) => b.uses - a.uses || (a.lastDate < b.lastDate ? 1 : a.lastDate > b.lastDate ? -1 : 0));
  return { total: all.length, rows: all.slice(offset, offset + limit) };
}

export async function getSingleTraineeFromServer(
  traineeId: string
): Promise<TraineeProfile | null> {
  const res = await getSingleTraineeOutcomeFromServer(traineeId);
  return res.trainee;
}

/**
 * בדיקת הרשאה קלת-משקל ומהירה עבור משימות AI ברקע:
 * - עבור מתאמן: אימות זהות ישיר מול ה-Session הפעיל (0ms, ללא SELECT * כבד).
 * - עבור מאמן/אדמין: שליפת עמודות גישה בלבד, והבחנה ברורה בין 403 (חוסר הרשאה) ל-503 (כשל/עומס DB).
 */
export async function authorizeTraineeAiTargetOnServer(
  sessionUser: AuthSessionUser,
  targetTraineeId: string
): Promise<AiTargetAuthorizationResult> {
  if (sessionUser.role === 'trainee') {
    return evaluateTraineeAiTargetAuthorization(sessionUser, targetTraineeId);
  }

  let lookup: TraineeAccessLookupResult;
  if (isSupabaseConfigured) {
    lookup = await loadTraineeAccessStateFromSupabase(targetTraineeId);
  } else {
    const state = await getServerDbState();
    const found = state.trainees.find((t) => t.id === targetTraineeId);
    lookup = found
      ? {
          found: true,
          target: {
            id: found.id,
            status: found.status,
            primaryCoachId: found.primaryCoachId,
            sharedCoachIds: found.sharedCoachIds,
          },
        }
      : { found: false };
  }

  return evaluateTraineeAiTargetAuthorization(sessionUser, targetTraineeId, lookup);
}

export async function getTraineePendingAiJobsOnServer(
  traineeId: string
): Promise<PendingAiMealJob[] | null> {
  if (isSupabaseConfigured) {
    return await loadTraineePendingAiJobsFromSupabase(traineeId);
  }
  const state = await getServerDbState();
  const found = state.trainees.find((t) => t.id === traineeId);
  return found?.pendingAiJobs || [];
}

export async function getSingleCoachFromServer(
  coachId: string
): Promise<CoachProfile | null> {
  if (isSupabaseConfigured) {
    const remoteCoach = await loadSingleCoachFromSupabase(coachId);
    if (remoteCoach) return remoteCoach;
  }
  const state = await getServerDbState();
  return state.coaches.find((c) => c.id === coachId) || null;
}

export async function getTraineeSyncStampOnServer(
  traineeId: string
): Promise<{ stamp: string | null; status?: AccountStatus }> {
  if (isSupabaseConfigured) {
    return await getTraineeSyncStampFromSupabase(traineeId);
  }
  return { stamp: null };
}

export async function getTraineeChatSyncStampOnServer(
  traineeId: string
): Promise<{ stamp: string | null; status?: AccountStatus }> {
  if (!traineeId) return { stamp: null };
  if (isSupabaseConfigured) {
    return await getTraineeChatSyncStampFromSupabase(traineeId);
  }
  const ver = global.__spotLocalTraineeChatVersions?.get(traineeId) ?? 1;
  return { stamp: `chat:local:${traineeId}:${ver}` };
}

export async function getRosterSyncStampPartsOnServer(
  previewTraineeId?: string,
  viewer?: RosterSyncViewer
): Promise<RosterSyncStampParts | null> {
  if (isSupabaseConfigured) {
    return await getRosterSyncStampPartsFromSupabase(previewTraineeId, viewer);
  }
  const localState = loadLocalServerFile();
  const coachId = viewer?.role === 'coach' ? (viewer.coachId || '').trim() : '';
  const isCoachScoped = Boolean(coachId);

  const visibleTemplates = (localState.templates || []).filter((tpl) => {
    if (!isCoachScoped) return true;
    const owner = tpl.ownerCoachId || 'coach-admin';
    return owner === 'coach-admin' || owner === coachId;
  });

  const scopedCorePayload = isCoachScoped
    ? {
        globalQuickChips: localState.globalQuickChips || [],
        globalCustomFoods: localState.globalCustomFoods || [],
        myCoachCustomFoods: localState.coachCustomFoods?.[coachId] || [],
        myCoachPushSettings: localState.coachPushSettings?.[coachId] || null,
        semanticSearchEnabled: Boolean(localState.semanticSearchEnabled),
        coaches: (localState.coaches || []).map((c) =>
          c.id === coachId ? c : { id: c.id, name: c.name, status: c.status }
        ),
        groups: (localState.groups || []).filter((g) => {
          const owner = g.ownerCoachId || 'coach-admin';
          return owner === 'coach-admin' || owner === coachId;
        }),
        trainees: (localState.trainees || []).filter(
          (t) =>
            t.primaryCoachId === coachId ||
            (Array.isArray(t.sharedCoachIds) && t.sharedCoachIds.includes(coachId))
        ),
        preview: previewTraineeId || '',
      }
    : {
        ...localState,
        templates: undefined,
        preview: previewTraineeId || '',
      };

  const coreDigest = computeSyncStampDigest([
    JSON.stringify(scopedCorePayload),
  ]);
  const tplDigest = computeSyncStampDigest([JSON.stringify(visibleTemplates)]);
  return {
    stamp: `ro2:${coreDigest}:${tplDigest}`,
    coreDigest,
    tplDigest,
  };
}

export async function getRosterSyncStampOnServer(
  previewTraineeId?: string,
  viewer?: RosterSyncViewer
): Promise<string | null> {
  const parts = await getRosterSyncStampPartsOnServer(previewTraineeId, viewer);
  return parts?.stamp ?? null;
}

export async function getTemplatesOnlyOnServer(): Promise<{
  templates: NutritionTemplate[];
  readErrors: string[];
}> {
  if (isSupabaseConfigured) {
    const remote = await loadUserTemplatesOnlyFromSupabase();
    let templates = remote.templates;
    if (templates.length === 0) {
      templates = DEFAULT_TEMPLATES;
      if (remote.readErrors.length === 0) {
        try {
          await saveTemplatesToSupabase(templates);
        } catch {
          // ignore auto-seed errors on initial read
        }
      }
    }
    return {
      templates: templates.map(
        (tpl) => stripLegacySeededRecommendedOptionsFromTemplate(tpl).template
      ),
      readErrors: remote.readErrors,
    };
  }
  const localState = loadLocalServerFile();
  return {
    templates: (localState.templates || [])
      .filter((tpl) => tpl?.id && !tpl.id.toLowerCase().startsWith('__spot_system_'))
      .map((tpl) => {
        const normalized = normalizeTemplateFallback(tpl);
        return stripLegacySeededRecommendedOptionsFromTemplate(normalized).template;
      }),
    readErrors: [],
  };
}

export async function getTraineeSyncBundleOnServer(opts: {
  groupId?: string;
  coachIds?: string[];
}): Promise<{
  globalQuickChips: QuickContextChip[];
  groupQuickChips: QuickContextChip[];
  globalCustomFoods: CustomFoodItem[];
  coachCustomFoods: Record<string, CustomFoodItem[]>;
  semanticSearchEnabled: boolean;
}> {
  if (isSupabaseConfigured) {
    return await loadTraineeSyncBundleFromSupabase(opts);
  }
  const state = await getServerMetaAndCoachesState();
  const globalQuickChips = Array.isArray(state.globalQuickChips)
    ? state.globalQuickChips
    : [];
  const groupQuickChips = opts.groupId
    ? state.groups.find((g) => g.id === opts.groupId)?.customQuickChips || []
    : [];
  const globalCustomFoods = Array.isArray(state.globalCustomFoods)
    ? state.globalCustomFoods
    : [];
  const rawCoach = state.coachCustomFoods || {};
  let coachCustomFoods: Record<string, CustomFoodItem[]> = rawCoach;
  if (Array.isArray(opts.coachIds)) {
    coachCustomFoods = {};
    for (const id of opts.coachIds) {
      if (Array.isArray(rawCoach[id])) {
        coachCustomFoods[id] = rawCoach[id];
      }
    }
  }
  return {
    globalQuickChips,
    groupQuickChips,
    globalCustomFoods,
    coachCustomFoods,
    semanticSearchEnabled: Boolean(state.semanticSearchEnabled),
  };
}

export async function getQuickChipsContextForTrainee(
  groupId?: string
): Promise<{
  globalQuickChips: QuickContextChip[];
  groupQuickChips: QuickContextChip[];
}> {
  if (isSupabaseConfigured) {
    return await loadQuickChipsContextForTraineeFromSupabase(groupId);
  }
  const state = await getServerDbState();
  const globalQuickChips = Array.isArray(state.globalQuickChips)
    ? state.globalQuickChips
    : [];
  const groupQuickChips = groupId
    ? state.groups.find((g) => g.id === groupId)?.customQuickChips || []
    : [];
  return { globalQuickChips, groupQuickChips };
}

export async function getCustomFoodsContextForUser(opts: {
  coachIds?: string[];
}): Promise<{
  globalCustomFoods: CustomFoodItem[];
  coachCustomFoods: Record<string, CustomFoodItem[]>;
}> {
  if (isSupabaseConfigured) {
    return await loadCustomFoodsContextFromSupabase(opts.coachIds);
  }
  const state = await getServerDbState();
  const globalCustomFoods = Array.isArray(state.globalCustomFoods)
    ? state.globalCustomFoods
    : [];
  const rawCoach = state.coachCustomFoods || {};
  if (!Array.isArray(opts.coachIds)) {
    return { globalCustomFoods, coachCustomFoods: rawCoach };
  }
  const coachCustomFoods: Record<string, CustomFoodItem[]> = {};
  for (const id of opts.coachIds) {
    if (Array.isArray(rawCoach[id])) {
      coachCustomFoods[id] = rawCoach[id];
    }
  }
  return { globalCustomFoods, coachCustomFoods };
}

async function persistUpdatedStateDiff(
  current: ServerDatabaseState,
  next: ServerDatabaseState,
  options: { skipTrainees: boolean }
): Promise<ServerDatabaseState> {
  if (isSupabaseConfigured) {
    const tasks: Promise<unknown>[] = [];
    if (next.coaches !== current.coaches) {
      tasks.push(saveCoachesToSupabase(next.coaches));
    }
    if (next.coachInviteCode !== current.coachInviteCode) {
      tasks.push(saveCoachInviteCodeToSupabase(next.coachInviteCode));
    }
    if (next.groups !== current.groups) {
      tasks.push(saveGroupsToSupabase(next.groups));
    }
    if (next.templates !== current.templates) {
      const prevById = new Map(current.templates.map((t) => [t.id, t]));
      const changedTemplates = next.templates.filter(
        (nt) => prevById.get(nt.id) !== nt
      );
      if (changedTemplates.length > 0) {
        tasks.push(saveTemplatesToSupabase(changedTemplates));
      }
    }
    if (!options.skipTrainees && next.trainees !== current.trainees) {
      // שליחת עדכון אך ורק לשורות המתאמנים שהשתנו בפועל (מונע דריסות צולבות ועומס מיותר)
      const changedTrainees = next.trainees
        .filter((nt) => {
          const ct = current.trainees.find((x) => x.id === nt.id);
          return ct !== nt;
        })
        // same safety net as updateTraineeAtomic: a lite history never replaces the stored events
        .map((nt) => {
          const ct = current.trainees.find((x) => x.id === nt.id);
          return sealMealHistories(ct, rehydrateLiteHistories(ct, nt));
        });
      if (changedTrainees.length > 0) {
        tasks.push(saveTraineesToSupabase(changedTrainees));
      }
    }
    if (next.globalQuickChips !== current.globalQuickChips) {
      tasks.push(saveGlobalQuickChipsToSupabase(next.globalQuickChips || []));
    }
    if (next.globalCustomFoods !== current.globalCustomFoods) {
      tasks.push(saveGlobalCustomFoodsToSupabase(next.globalCustomFoods || []));
    }
    if (next.coachCustomFoods !== current.coachCustomFoods) {
      tasks.push(saveCoachCustomFoodsToSupabase(next.coachCustomFoods || {}));
    }
    if (next.coachPushSettings !== current.coachPushSettings) {
      tasks.push(saveCoachPushSettingsToSupabase(next.coachPushSettings || {}));
    }
    if (next.appReleasePolicy !== current.appReleasePolicy && next.appReleasePolicy) {
      tasks.push(saveAppReleasePolicyToSupabase(next.appReleasePolicy));
    }
    if (next.showScraperSourcesToAdmin !== current.showScraperSourcesToAdmin) {
      tasks.push(saveShowScraperSourcesToSupabase(Boolean(next.showScraperSourcesToAdmin)));
    }
    if (next.semanticSearchEnabled !== current.semanticSearchEnabled) {
      const nextSem = Boolean(next.semanticSearchEnabled);
      invalidateSemanticSearchFlagCache(nextSem);
      tasks.push(saveSemanticSearchEnabledToSupabase(nextSem));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    return next;
  }

  if (next.semanticSearchEnabled !== current.semanticSearchEnabled) {
    invalidateSemanticSearchFlagCache(Boolean(next.semanticSearchEnabled));
  }
  if (options.skipTrainees) {
    const existingLocal = loadLocalServerFile();
    const merged: ServerDatabaseState = {
      ...next,
      trainees: existingLocal.trainees || [],
    };
    saveLocalServerFile(merged);
    return merged;
  }
  saveLocalServerFile(next);
  return next;
}

/**
 * מעדכן הגדרות מערכת / מאמנים / קבוצות / מוצרים מערכתיים מבלי לסרוק את טבלת trainees.
 */
export async function updateServerMetaState(
  updater: (prev: ServerDatabaseState) => ServerDatabaseState
): Promise<ServerDatabaseState> {
  return runWithMetaLock(async () => {
    const current = await getServerMetaAndCoachesState();
    const next = updater(current);
    return persistUpdatedStateDiff(current, next, { skipTrainees: true });
  });
}

export async function updateServerDbState(
  updater: (prev: ServerDatabaseState) => ServerDatabaseState
): Promise<ServerDatabaseState> {
  const current = await getServerDbState();
  const next = updater(current);
  return persistUpdatedStateDiff(current, next, { skipTrainees: false });
}

/**
 * עדכון אטומי מוגן-מקביליות עבור מתאמן בודד (Per-Trainee Lock + Optimistic CAS Retry).
 * מונע דריסות בין בקשות AI ברקע, שמירת ארוחה מהטלפון, עריכת מאמן וסנכרון צעדים.
 */
export async function getTraineeIdsInGroupOnServer(
  groupId: string
): Promise<string[]> {
  if (isSupabaseConfigured) {
    const res = await loadTraineeIdsInGroupFromSupabase(groupId);
    if (res.error) {
      throw new Error(res.error);
    }
    return res.ids;
  }
  const state = await getServerDbState();
  return state.trainees.filter((t) => t.groupId === groupId).map((t) => t.id);
}

export async function getTraineeIdsForCoachOnServer(
  coachId: string,
  includeAll = false
): Promise<string[]> {
  if (isSupabaseConfigured) {
    const res = await loadTraineeIdsForCoachFromSupabase(coachId, includeAll);
    if (res.error) {
      throw new Error(res.error);
    }
    return res.ids;
  }
  const state = await getServerDbState();
  if (includeAll) {
    return state.trainees.map((t) => t.id);
  }
  return state.trainees
    .filter(
      (t) =>
        t.primaryCoachId === coachId ||
        (Array.isArray(t.sharedCoachIds) && t.sharedCoachIds.includes(coachId))
    )
    .map((t) => t.id);
}

export interface UpdateTraineeAtomicOptions {
  /**
   * When the update changes the trainee's nutrition targets: the first day the new targets apply
   * (YYYY-MM-DD, or 'all' for every day). Default: today (Israel). See targetHistory.ts.
   */
  targetsEffectiveFrom?: TargetEffectiveFrom;
}

/**
 * Every plan change is recorded in the dated target history here, whatever writer made it, so past
 * days keep the targets that were in force (GAPS H54).
 */
function withTargetHistory(
  prev: TraineeProfile,
  next: TraineeProfile,
  opts: UpdateTraineeAtomicOptions | undefined
): TraineeProfile {
  // The history is server-owned: whatever the updater returned (e.g. a client's trimmed copy) is ignored, and only
  // applyTargetHistory changes it. The signature is transport only and never stored.
  const { targetHistorySig: _sig, ...rest } = next;
  return applyTargetHistory(prev, { ...rest, targetHistory: prev.targetHistory }, opts?.targetsEffectiveFrom, israelTodayKey());
}

export async function updateTraineeAtomic(
  traineeId: string,
  updater: (prev: TraineeProfile) => TraineeProfile | null,
  maxCasAttempts = 6,
  opts?: UpdateTraineeAtomicOptions
): Promise<{ prev: TraineeProfile | null; next: TraineeProfile | null }> {
  return runWithTraineeLock(traineeId, async () => {
    if (isSupabaseConfigured) {
      let lastDbError: string | undefined;
      for (let attempt = 0; attempt < maxCasAttempts; attempt++) {
        const loaded = await loadSingleTraineeWithVersionFromSupabase(traineeId);
        if (!loaded) return { prev: null, next: null };
        const raw = updater(loaded.trainee);
        if (!raw || raw === loaded.trainee) {
          return { prev: loaded.trainee, next: loaded.trainee };
        }
        // A client may send back the lite history the sync gave it: never store that over the full events.
        const updated = withTargetHistory(loaded.trainee, sealMealHistories(loaded.trainee, rehydrateLiteHistories(loaded.trainee, raw)), opts);
        const { conflicted, dbError } = await saveSingleTraineeCasToSupabase(
          updated,
          loaded.updatedAt
        );
        if (!conflicted) {
          return { prev: loaded.trainee, next: updated };
        }
        if (dbError) {
          lastDbError = dbError;
        }
        await new Promise((r) => setTimeout(r, 35 + Math.floor(Math.random() * 65)));
      }
      throw new Error(
        lastDbError ||
          'CONCURRENT_CONFLICT: התקבלו מספר עדכונים במקביל — אנא נסה לשמור שוב בעוד רגע'
      );
    }

    return runWithMetaLock(async () => {
      const current = await getServerDbState();
      const existing = current.trainees.find((t) => t.id === traineeId);
      if (!existing) return { prev: null, next: null };
      const raw = updater(existing);
      if (!raw || raw === existing) {
        return { prev: existing, next: existing };
      }
      // A client may send back the lite history the sync gave it: never store that over the full events.
      const updated = withTargetHistory(existing, sealMealHistories(existing, rehydrateLiteHistories(existing, raw)), opts);
      const nextState: ServerDatabaseState = {
        ...current,
        trainees: current.trainees.map((t) => (t.id === traineeId ? updated : t)),
      };
      saveLocalServerFile(nextState);
      bumpLocalTraineeChatVersion(traineeId);
      return { prev: existing, next: updated };
    });
  });
}

/**
 * מחיקת מאמן ע"י המנהל הראשי + הגנת Anti-Orphan:
 * כל המתאמנים שהיו בבעלותו עוברים אוטומטית לבעלות המנהל הראשי ('coach-admin')
 */
export async function deleteCoachWithOrphanProtection(
  coachId: string
): Promise<ServerDatabaseState> {
  if (isSupabaseConfigured) {
    const [affectedRes, metaState] = await Promise.all([
      loadTraineeIdsForCoachFromSupabase(coachId),
      runWithMetaLock(async () => {
        const meta = await getServerMetaAndCoachesState();
        const orphanedTemplates = meta.templates
          .filter((t) => t.ownerCoachId === coachId)
          .map((t) => ({ ...t, ownerCoachId: 'coach-admin' }));
        if (orphanedTemplates.length > 0) {
          await saveTemplatesToSupabase(orphanedTemplates);
        }
        await deleteCoachFromSupabase(coachId);
        return meta;
      }),
    ]);
    for (const tid of affectedRes.ids) {
      await updateTraineeAtomic(tid, (t) => {
        if (t.primaryCoachId !== coachId && !(t.sharedCoachIds || []).includes(coachId)) {
          return t;
        }
        return {
          ...t,
          primaryCoachId:
            t.primaryCoachId === coachId ? 'coach-admin' : t.primaryCoachId,
          sharedCoachIds: (t.sharedCoachIds || []).filter((id) => id !== coachId),
        };
      }).catch(() => {});
    }
    return {
      ...metaState,
      coaches: metaState.coaches.filter((c) => c.id !== coachId),
      templates: metaState.templates.map((t) =>
        t.ownerCoachId === coachId ? { ...t, ownerCoachId: 'coach-admin' } : t
      ),
      trainees: [],
    };
  }

  return runWithMetaLock(async () => {
    const current = await getServerDbState();
    const next: ServerDatabaseState = {
      ...current,
      coaches: current.coaches.filter((c) => c.id !== coachId),
      templates: current.templates.map((t) =>
        t.ownerCoachId === coachId ? { ...t, ownerCoachId: 'coach-admin' } : t
      ),
      trainees: current.trainees.map((t) => ({
        ...t,
        primaryCoachId:
          t.primaryCoachId === coachId ? 'coach-admin' : t.primaryCoachId,
        sharedCoachIds: (t.sharedCoachIds || []).filter((id) => id !== coachId),
      })),
    };
    saveLocalServerFile(next);
    return next;
  });
}

export async function deleteGroupOnServer(
  groupId: string
): Promise<ServerDatabaseState> {
  if (isSupabaseConfigured) {
    const [groupIdsRes, metaState] = await Promise.all([
      loadTraineeIdsInGroupFromSupabase(groupId),
      runWithMetaLock(async () => {
        const meta = await getServerMetaAndCoachesState();
        await deleteGroupFromSupabase(groupId);
        return meta;
      }),
    ]);
    for (const tid of groupIdsRes.ids) {
      await updateTraineeAtomic(tid, (t) =>
        t.groupId === groupId ? { ...t, groupId: undefined } : t
      ).catch(() => {});
    }
    return {
      ...metaState,
      groups: metaState.groups.filter((g) => g.id !== groupId),
      trainees: [],
    };
  }

  return runWithMetaLock(async () => {
    const current = await getServerDbState();
    const next: ServerDatabaseState = {
      ...current,
      groups: current.groups.filter((g) => g.id !== groupId),
      // מחיקת קבוצה אינה מוחקת את המתאמנים שבה! רק מנתקת את שיוך הקבוצה
      trainees: current.trainees.map((t) =>
        t.groupId === groupId ? { ...t, groupId: undefined } : t
      ),
    };
    saveLocalServerFile(next);
    return next;
  });
}

export async function deleteTemplateOnServer(
  templateId: string,
  options?: { blockIfLastSystemTemplate?: boolean }
): Promise<ServerDatabaseState> {
  const assertNotLastSystemTemplate = (templates: NutritionTemplate[]) => {
    if (!options?.blockIfLastSystemTemplate) return;
    const target = templates.find((t) => t.id === templateId);
    if (!target) {
      throw new Error('TEMPLATE_NOT_FOUND');
    }
    const isSystem = !target.ownerCoachId || target.ownerCoachId === 'coach-admin';
    if (isSystem) {
      const remainingSystem = templates.filter(
        (t) =>
          t.id !== templateId &&
          (!t.ownerCoachId || t.ownerCoachId === 'coach-admin') &&
          !t.id.toLowerCase().startsWith('__spot_system_')
      );
      if (remainingSystem.length === 0) {
        throw new Error('LAST_SYSTEM_TEMPLATE');
      }
    }
  };

  if (isSupabaseConfigured) {
    return runWithMetaLock(async () => {
      const current = await getServerMetaAndCoachesState();
      assertNotLastSystemTemplate(current.templates);
      await deleteTemplateFromSupabase(templateId);
      return {
        ...current,
        templates: current.templates.filter((t) => t.id !== templateId),
        trainees: [],
      };
    });
  }

  return runWithMetaLock(async () => {
    const current = await getServerDbState();
    assertNotLastSystemTemplate(current.templates);
    const next: ServerDatabaseState = {
      ...current,
      templates: current.templates.filter((t) => t.id !== templateId),
    };
    saveLocalServerFile(next);
    return next;
  });
}

export async function deleteTraineeOnServer(traineeId: string): Promise<void> {
  if (isSupabaseConfigured) {
    await deleteTraineeFromSupabase(traineeId);
    return;
  }
  const current = await getServerDbState();
  const next: ServerDatabaseState = {
    ...current,
    trainees: current.trainees.filter((t) => t.id !== traineeId),
  };
  saveLocalServerFile(next);
}

// ============================================================================
// פונקציות שער הרשאות (Zero-Trust Object-Level Authorization Guards)
// ============================================================================

export function isSuperAdmin(session: AuthSessionUser): boolean {
  return session.role === 'admin';
}

export function isPrimaryOwnerOfTrainee(
  session: AuthSessionUser,
  trainee: TraineeProfile
): boolean {
  if (session.role === 'admin') return true;
  if (session.role === 'coach') {
    return trainee.primaryCoachId === session.id;
  }
  return false;
}

export function canCoachAccessTrainee(
  session: AuthSessionUser,
  trainee: TraineeProfile
): boolean {
  return canCoachAccessTraineeTarget(session, trainee);
}

export function canCoachViewTemplate(
  session: AuthSessionUser,
  template: NutritionTemplate
): boolean {
  if (session.role === 'admin') return true;
  if (session.role === 'coach') {
    const owner = template.ownerCoachId || 'coach-admin';
    return owner === 'coach-admin' || owner === session.id;
  }
  return false;
}

export function canCoachEditTemplate(
  session: AuthSessionUser,
  template: NutritionTemplate
): boolean {
  if (session.role === 'admin') return true;
  if (session.role === 'coach') {
    return template.ownerCoachId === session.id;
  }
  return false;
}

export function canCoachManageGroup(
  session: AuthSessionUser,
  group: TraineeGroup
): boolean {
  if (session.role === 'admin') return true;
  if (session.role === 'coach') {
    return (
      group.ownerCoachId === 'coach-admin' || group.ownerCoachId === session.id
    );
  }
  return false;
}

export function createDefaultCoachPushSettings(
  coachId: string
): CoachPushSubscriptionSettings {
  return {
    coachId,
    enabled: true,
    traineeIds: [],
    groupIds: [],
    events: {
      meals: true,
      weight: true,
      workouts: true,
      water: false,
    },
    webPushSubscriptions: [],
    fcmTokens: [],
    updatedAt: '',
  };
}

export function sanitizeCoachPushSettingsForClient(
  raw: CoachPushSubscriptionSettings | undefined,
  coachId: string
): CoachPushSubscriptionSettings {
  const base = raw || createDefaultCoachPushSettings(coachId);
  return {
    ...base,
    coachId,
    webPushSubscriptions: redactWebPushSubscriptions(base.webPushSubscriptions),
    fcmTokens: redactFcmTokens(base.fcmTokens),
  };
}

export function sanitizeCoachForClient(coach: CoachProfile): CoachProfile {
  return {
    ...coach,
    password: '',
  };
}

export function buildCoachDirectory(
  state: ServerDatabaseState
): CoachDirectoryItem[] {
  const list: CoachDirectoryItem[] = [
    {
      id: 'coach-admin',
      name: 'מנהל ראשי',
      isSuperAdmin: true,
    },
  ];
  for (const c of state.coaches) {
    if (c.status === 'active') {
      list.push({
        id: c.id,
        name: c.name,
        isSuperAdmin: false,
      });
    }
  }
  return list;
}

/**
 * Best-effort, non-fatal upgrade of a legacy (HMAC/plaintext) password to scrypt
 * after a successful login. Never throws; login must not fail because of it.
 */
export async function upgradeLegacyPasswordOnLogin(
  table: 'coaches' | 'trainees',
  id: string,
  plainPassword: string,
  storedPassword: string
): Promise<void> {
  try {
    if (!id || !passwordNeedsRehash(storedPassword)) return;
    await replacePasswordHashInSupabase(
      table,
      id,
      storedPassword,
      hashPassword(plainPassword)
    );
  } catch {
    // ignore: the legacy hash keeps working and is retried on the next login
  }
}
