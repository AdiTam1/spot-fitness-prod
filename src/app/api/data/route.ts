import { agentGuideNoticeFor, markAgentGuideSeen } from '@/lib/agentTokens';
import { parseCatalogRefField, parseInedibleField, parsePrepFields, parseVariantField } from '@/lib/prepState';
import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import {
  ApiTelemetryContext,
  BadJsonBodyError,
  withTelemetryHandler,
} from '@/lib/telemetry/withApiTelemetry';
import { mapDataActionToAudit } from '@/lib/telemetry/dataActionAudit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
import {
  clearSessionCookie,
  generateSecureId,
  generateTemporaryPassword,
  hashPassword,
  sanitizeNumber,
  sanitizeText,
  verifyCsrfOrigin,
} from '@/lib/serverAuth';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { normalizeHhMmTime } from '@/lib/numericInput';
import { buildCardioLog, getCardioSessions, legacyEntryToSession } from '@/lib/cardio';
import { MIN_PASSWORD_LENGTH, PASSWORD_TOO_SHORT_MESSAGE_HE } from '@/lib/passwordPolicy';
import {
  buildCoachDirectory,
  canCoachAccessTrainee,
  canCoachEditTemplate,
  canCoachManageGroup,
  canCoachViewTemplate,
  checkTraineeEmailExistsOnServer,
  createSingleTraineeOnServer,
  deleteCoachWithOrphanProtection,
  deleteGroupOnServer,
  deleteTemplateOnServer,
  deleteTraineeOnServer,
  getRosterSyncStampOnServer,
  getRosterSyncStampPartsOnServer,
  getRosterTraineeIndexOnServer,
  getServerCoachRosterState,
  getServerRosterMetaState,
  loadRosterTraineesOnServer,
  getServerDbState,
  getServerMetaAndCoachesState,
  getSingleCoachFromServer,
  getSingleTraineeFromServer,
  getSingleTraineeWindowFromServer,
  getSingleTraineeOutcomeFromServer,
  getTemplatesOnlyOnServer,
  getTraineeIdsForCoachOnServer,
  getTraineeIdsInGroupOnServer,
  getTraineeSyncBundleOnServer,
  getTraineeSyncStampOnServer,
  isPrimaryOwnerOfTrainee,
  isSuperAdmin,
  parseRosterSyncVersion,
  RosterSyncViewer,
  sanitizeCoachForClient,
  sanitizeCoachPushSettingsForClient,
  sanitizeTraineeForClient,
  sanitizeTraineeForRosterList,
  trimTargetHistoryForLogs,
  trimTraineeLogsToWindow,
  updateServerMetaState,
  updateTraineeAtomic,
  getTraineeAiContextFromServer,
} from '@/lib/serverStore';
import { rosterLogsFrom } from '@/lib/traineeSanitize';
import { getServerWebBuildId } from '@/lib/appVersionServer';
import { israelTodayKey, normalizeTargetEffectiveFrom, targetHistorySignature, targetVersionForDate, type TargetVersion } from '@/lib/targetHistory';
import { liteLogs, liteMeal, liteTraineeHistories } from '@/lib/mealHistoryLite';
import { mealStateAt, withConflictEvent } from '@/lib/mealPhotoHistory';
import { historyDateTime } from '@/lib/historyTime';
import {
  applyPromotedOptionToTraineeTemplates,
  computeNutritionTemplateConflictHash,
  computeTraineePlanConflictHash,
  decodeCombinedSlotKey,
  isMealSlotVisibleContent,
  isTraineePlanLikelyCustomized,
  resolveTraineeMealSlotLabel,
} from '@/lib/mealSlots';
import {
  detectTraineeActivityEvents,
} from '@/lib/coachAlertEngine';
import { enqueueCoachAlerts } from '@/lib/coachAlertQueue';
import { DEFAULT_WORKOUT_TYPES, catalogFor, dedupeWorkoutTypes, mergeWorkoutCatalog, stampRenamedWorkoutLogs, stampWorkoutLog } from '@/lib/workoutTypes';
import { applyStepsPatch, mergeDayStepsForFullSave, STEPS_FIELDS } from '@/lib/stepsOverride';
import { guardMeasurementsHistory, guardWeeklyCheckIns, guardWeightHistory, revertDisallowedTraineeLogChanges, stampWorkoutTypeIds, traineeDateWriteError, traineeWeightWriteError, traineeWorkoutTypeError } from '@/lib/traineeWritePolicy';
import { shouldNotifyTraineeCoachMealChange } from '@/lib/pushDispatcher';
import { pushHistorySignature } from '@/lib/traineeSanitize';
import {
  buildPlanChangeNotice,
  detectCoachChangedLoggedMeals,
  dispatchCoachMealChangePushes,
  planNoticePushItem,
  prependTraineePushHistory,
  type CoachMealPushDispatchItem,
  type PlanChangeNotice,
} from '@/lib/traineeMealPushNotifier';
import { DEFAULT_TEMPLATES, getTodayIso } from '@/data/israeliFoodCatalog';
import { filterUnacceptedSuggestedExtras, MAX_POT_COOKED_PER_RAW, MIN_POT_COOKED_PER_RAW, recalculateParentDish } from '@/lib/compositeDishes';
import { mergeTraineeActiveDateRange, sanitizeMetricsScheduleConfig } from '@/lib/dateUtils';
import { normalizePendingAiJobs } from '@/lib/aiJobs';
import {
  hasTraineeInlineBase64,
  isInlineBase64ImageUrl,
  scheduleSystemMetaCustomFoodsOffloadToR2,
  scheduleTraineeBase64OffloadToR2,
} from '@/lib/mediaOffload';
import {
  appendMealHistoryEntry,
  sanitizeDeviceId,
  buildConflictHistoryEvent,
  prependHistoryEvent,
  buildDetailsEditEvent,
  applyCoachDiffToMeal,
  markCoachMealEditsSeen,
  resolveMealPhotos,
  stripTransientCoachBadges,
} from '@/lib/mealHistory';
import {
  computeOlderUnreadChatAlerts,
  getMealChatSummary,
  getPresetChatSummary,
  materializeLegacyMealChatOnWrite,
  materializeLegacyPresetChatOnWrite,
} from '@/lib/mealChat';
import { clampLoggedItems } from '@/lib/loggedItemClamp';
import { buildSanitizedSavedPreset as buildSavedPresetWith, MAX_SAVED_MEALS } from '@/lib/savedMealPreset';
import {
  diffSections,
  hashSections,
  parseSyncManifest,
  idHash,
  ROSTER_SCOPE,
  rosterOldBefore,
  rosterRowHash,
  rosterSyncSections,
  SYNC_MANIFEST_HEADER,
  traineeSyncSections,
} from '@/lib/syncDelta';
import { MAX_RECIPE_YIELD_GRAMS } from '@/lib/itemLimits';
import { sanitizeTraineeOnboarding } from '@/lib/traineeOnboardingSanitize';
import { MAX_MEALS_PER_DAY, filterTraineePhotoUrls, guardItemCoachMarks, guardMealTime, guardPhotoStore, isAllowedTraineePhotoUrl } from '@/lib/traineeMealGuard';
import { appendOverrideEvents, reconcileIncomingLogs } from '@/lib/staleLogsGuard';
import { applyFullSaveBases, mergeCardioSessions, mergeCounter, readBaseSigs } from '@/lib/staleMerge';
import { sortIsoWeighIns } from '@/lib/weightHistory';
import { sanitizeCustomUnits, sanitizeServingTools } from '@/lib/servingToolsSanitize';
import { buildServerConflictDetail, toLiteItems, type ConflictServerDetail } from '@/lib/conflictDetail';
import {
  isStaleAgainstCoachEdit,
  isStaleAgainstOtherStaffEdit,
  isStaleAgainstOwnOtherDevice,
  isStaleAgainstTraineeEdit,
  mergeHistoryLists,
  newestNonTraineeEventId,
  newestOtherStaffEventId,
  newestOwnOtherDeviceEventId,
  newestTraineeEventId,
  sanitizeTraineeClientHistory,
} from '@/lib/mealHistoryMerge';
import {
  sanitizeMeasurementsHistory,
  sanitizeWeeklyCheckIns,
  sanitizeWeightHistory,
} from '@/lib/traineeHistorySanitize';
import {
  isReservedSystemTemplateId,
  isSystemOwnedTemplate,
  isValidTemplateId,
  resolveDefaultTemplateForNewTrainee,
  sanitizeNutritionTemplate,
} from '@/lib/templateSanitize';
import { diagnoseSupabaseError } from '@/lib/supabase';
import {
  AccountStatus,
  AppReleasePolicy,
  AuthSessionUser,
  CoachOnboardingData,
  CoachProfile,
  DailyLog,
  DayType,
  LoggedFoodItem,
  LoggedMealEntry,
  MealCardShortcutId,
  MealHistoryEntry,
  NutritionTemplate,
  OlderUnreadChatAlert,
  QuickChipCategory,
  QuickContextChip,
  ReferenceObjectKind,
  SavedMealPreset,
  ServingToolKind,
  TraineeActiveDateRange,
  TraineeCoachMealAlert,
  TraineeCustomUnit,
  TraineeGroup,
  TraineeOnboardingData,
  TraineeProfile,
  TraineeServingTool,
} from '@/types/nutrition';

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function requireAccessibleTraineeForCoach(
  session: AuthSessionUser,
  traineeId: string,
  opts?: { primaryOwnerOnly?: boolean; forbiddenMessage?: string }
): Promise<
  | { ok: true; trainee: TraineeProfile }
  | { ok: false; response: NextResponse }
> {
  if (!traineeId) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400 }),
    };
  }
  const outcome = await getSingleTraineeOutcomeFromServer(traineeId);
  if (outcome.dbUnavailable) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            outcome.dbError ||
            'השרת עמוס או מתאושש מחיבור מסד הנתונים, נסו שוב בעוד רגע',
          transient: true,
        },
        { status: 503 }
      ),
    };
  }
  if (!outcome.trainee) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 }),
    };
  }
  const allowed = opts?.primaryOwnerOnly
    ? isPrimaryOwnerOfTrainee(session, outcome.trainee)
    : canCoachAccessTrainee(session, outcome.trainee);
  if (!allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: opts?.forbiddenMessage || 'אין הרשאה לפעולה זו עבור מתאמן זה' },
        { status: 403 }
      ),
    };
  }
  return { ok: true, trainee: outcome.trainee };
}

type MealConflictCode =
  | 'MEAL_EDITED_BY_COACH'
  | 'MEAL_EDITED_BY_TRAINEE'
  | 'MEAL_EDITED_BY_OTHER_COACH'
  | 'MEAL_EDITED_ON_OTHER_DEVICE';

async function runBatched<T>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await Promise.all(items.slice(i, i + batchSize).map((item) => worker(item)));
  }
}

/** The stored coach feedback of a meal (coaches are the only authors), to carry over a trainee save. */
function keepStoredCoachFeedback(prevMeal: LoggedMealEntry | undefined): Partial<LoggedMealEntry> {
  if (!prevMeal) return {};
  return {
    coachFeedback: prevMeal.coachFeedback,
    coachFeedbackAuthor: prevMeal.coachFeedbackAuthor,
    coachFeedbackAt: prevMeal.coachFeedbackAt,
  };
}

/** Server-stored chat threads and read states are edited strictly via /api/chat and never overwritten or injected via meal saves. */
function keepStoredMealChat(prevMeal: LoggedMealEntry | undefined): Partial<LoggedMealEntry> {
  if (!prevMeal) return {};
  return {
    ...(prevMeal.chat !== undefined ? { chat: prevMeal.chat } : {}),
    ...(prevMeal.chatReadState !== undefined ? { chatReadState: prevMeal.chatReadState } : {}),
  };
}

function preserveSavedMealsChat(
  existingSaved: SavedMealPreset[] | undefined,
  incomingSaved: SavedMealPreset[] | undefined
): SavedMealPreset[] | undefined {
  if (!Array.isArray(incomingSaved)) return existingSaved;
  const prevById = new Map((existingSaved || []).map((m) => [m.id, m]));
  return incomingSaved.slice(0, MAX_SAVED_MEALS).map((preset) => {
    if (!preset || typeof preset !== 'object') return preset;
    const prev = prevById.get(preset.id);
    const {
      chat: _dropChat,
      chatReadState: _dropRead,
      chatSummary: _dropSum,
      ...rest
    } = preset;
    return {
      ...rest,
      ...(prev?.chat !== undefined ? { chat: prev.chat } : {}),
      ...(prev?.chatReadState !== undefined ? { chatReadState: prev.chatReadState } : {}),
    };
  });
}

const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : val
  );

/**
 * The full save used to store the trainee's saved meals as sent (only the chat was protected). A preset that differs
 * from the stored one now goes through the same builder as the dedicated preset actions (title, item bounds, photo
 * count/size, coach question stays the stored one); an unchanged preset is kept as is, so nothing is re-stamped.
 */
function sanitizeIncomingSavedMeals(
  existingSaved: SavedMealPreset[] | undefined,
  incomingSaved: SavedMealPreset[] | undefined
): SavedMealPreset[] | undefined {
  const withChat = preserveSavedMealsChat(existingSaved, incomingSaved);
  if (!Array.isArray(withChat) || !Array.isArray(incomingSaved)) return withChat;
  const prevById = new Map((existingSaved || []).map((m) => [m.id, m]));
  const out: SavedMealPreset[] = [];
  for (const preset of withChat) {
    if (!preset || typeof preset !== 'object' || !preset.id) continue;
    const prev = prevById.get(preset.id);
    if (prev && stableJson(preset) === stableJson(prev)) {
      out.push(prev);
      continue;
    }
    const built = buildSanitizedSavedPreset(preset, prev);
    if (built) out.push(built);
    else if (prev) out.push(prev);
  }
  return out;
}

function recordTraineeMealDiffsToHistory(
  existingLogs: Record<string, DailyLog>,
  nextLogs: Record<string, DailyLog>,
  actorId: string,
  actorName: string,
  deviceId = ''
): Record<string, DailyLog> {
  const out = { ...nextLogs };
  const allDates = new Set([
    ...Object.keys(existingLogs || {}),
    ...Object.keys(out || {}),
  ]);
  for (const dateKey of Array.from(allDates)) {
    if (!dateKey || dateKey === '__profile_meta') continue;
    const prevDay = existingLogs?.[dateKey];
    const nextDay = out[dateKey];
    if (!nextDay && !prevDay) continue;

    const prevMeals = prevDay?.meals || {};
    const nextMeals: Record<string, LoggedMealEntry> = {
      ...(nextDay?.meals || {}),
    };
    const slotIds = new Set([
      ...Object.keys(prevMeals),
      ...Object.keys(nextMeals),
    ]);

    let dayMutated = false;
    for (const slotId of Array.from(slotIds)) {
      const prevMeal = prevMeals[slotId];
      const nextMeal = nextMeals[slotId];
      if (!prevMeal && !nextMeal) continue;

      const cleanClientHist = sanitizeTraineeClientHistory(nextMeal?.history, prevMeal?.history, {
        id: actorId,
        name: actorName,
        deviceId,
      });
      const mergedHist = mergeHistoryLists(prevMeal?.history, cleanClientHist);
      // judged on the cleaned list: an event the sanitizer dropped must not suppress the server's own diff event
      const clientAddedOwnEvent =
        Array.isArray(cleanClientHist) &&
        cleanClientHist.length > 0 &&
        !prevMeal?.history?.some((p) => p.id === cleanClientHist[0].id);

      // trainee-only guards (see traineeMealGuard.ts): coach marks on items, photo count/size/scheme
      // An unchanged meal is stored as it is: the limits must not rewrite (and log a trainee edit on) an old meal nobody
      // touched that predates them. Only what the client actually changed is clamped.
      const itemsUnchanged =
        Array.isArray(nextMeal?.items) && Array.isArray(prevMeal?.items) && (nextMeal!.items === prevMeal!.items || stableJson(nextMeal!.items) === stableJson(prevMeal!.items));
      const finalNextItems = itemsUnchanged ? nextMeal!.items : guardItemCoachMarks(clampLoggedItems(nextMeal?.items), prevMeal?.items);
      const storedPhotoUrls = new Set<string>([...resolveMealPhotos(prevMeal), ...Object.values(prevMeal?.photoStore || {})]);
      // a photo moved from another meal of this trainee was accepted once: the guard must not drop it on the way
      if (resolveMealPhotos(nextMeal).some((u) => !isAllowedTraineePhotoUrl(u, storedPhotoUrls))) {
        for (const day of Object.values(existingLogs || {})) {
          for (const m of Object.values(day?.meals || {})) resolveMealPhotos(m).forEach((u) => storedPhotoUrls.add(u));
        }
      }
      const nextMealPhotos = filterTraineePhotoUrls(resolveMealPhotos(nextMeal), storedPhotoUrls);
      const prevMealPhotos = resolveMealPhotos(prevMeal);
      const explicitPhotoArrayProvided = Array.isArray(nextMeal?.photoDataUrls);
      const mergedMealPhotos = explicitPhotoArrayProvided
        ? nextMealPhotos
        : [...nextMealPhotos, ...prevMealPhotos]
            .filter((u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx)
            .slice(0, 16);
      const mergedPrimaryPhoto = explicitPhotoArrayProvided
        ? nextMealPhotos[0]
        : (isAllowedTraineePhotoUrl(nextMeal?.photoDataUrl, storedPhotoUrls) ? nextMeal?.photoDataUrl : undefined) ||
          prevMeal?.photoDataUrl ||
          mergedMealPhotos[0];

      const cleanNextMeal = nextMeal
        ? (() => {
            const {
              chat: _dropChat,
              chatReadState: _dropReadState,
              chatSummary: _dropSummary,
              // coaches are the only authors of feedback; a stored one is carried over below (keepStoredCoachFeedback)
              coachFeedback: _dropFb,
              coachFeedbackAuthor: _dropFbAuthor,
              coachFeedbackAt: _dropFbAt,
              ...rest
            } = nextMeal;
            void _dropFb;
            void _dropFbAuthor;
            void _dropFbAt;
            if (rest.mealTime !== undefined) {
              const t = guardMealTime(rest.mealTime, prevMeal?.mealTime);
              if (t === undefined) delete (rest as { mealTime?: string }).mealTime;
              else rest.mealTime = t;
            }
            if (rest.photoStore) rest.photoStore = guardPhotoStore(rest.photoStore, storedPhotoUrls);
            return rest;
          })()
        : undefined;
      // Did a trainee guard drop or change something in the photo / time fields? Then the cleaned meal must be stored
      // even when nothing else changed (otherwise the raw meal, foreign photo included, would be kept as sent).
      const rawPhotoCount = resolveMealPhotos(nextMeal).length;
      const photosGuarded =
        Boolean(nextMeal) &&
        (rawPhotoCount !== nextMealPhotos.length ||
          (typeof nextMeal?.photoDataUrl === 'string' && nextMeal.photoDataUrl !== '' && !isAllowedTraineePhotoUrl(nextMeal.photoDataUrl, storedPhotoUrls)));
      const fieldsGuarded =
        Boolean(nextMeal && cleanNextMeal) &&
        (cleanNextMeal!.mealTime !== nextMeal!.mealTime || cleanNextMeal!.photoStore !== nextMeal!.photoStore);

      const baseMeal: LoggedMealEntry = cleanNextMeal
        ? {
            ...cleanNextMeal,
            items: finalNextItems,
            ...keepStoredCoachFeedback(prevMeal),
            ...keepStoredMealChat(prevMeal),
            photoDataUrl: mergedPrimaryPhoto,
            photoDataUrls: explicitPhotoArrayProvided
              ? mergedMealPhotos
              : mergedMealPhotos.length > 0
              ? mergedMealPhotos
              : prevMeal?.photoDataUrls, // a stored [] stays [] (see resolveMealPhotos)
            photoStore: {
              ...(prevMeal?.photoStore || {}),
              ...(cleanNextMeal.photoStore || {}),
            },
            photoMetas:
              cleanNextMeal.photoMetas && cleanNextMeal.photoMetas.length > 0
                ? cleanNextMeal.photoMetas
                : explicitPhotoArrayProvided && mergedMealPhotos.length === 0
                ? []
                : prevMeal?.photoMetas,
            coachEditState:
              cleanNextMeal.coachEditState !== undefined
                ? cleanNextMeal.coachEditState
                : prevMeal?.coachEditState,
            pendingCoachDeletedItems:
              cleanNextMeal.pendingCoachDeletedItems !== undefined
                ? cleanNextMeal.pendingCoachDeletedItems
                : prevMeal?.pendingCoachDeletedItems,
            history: mergedHist,
          }
        : {
            mealSlotId: slotId,
            items: [],
            ...keepStoredMealChat(prevMeal),
            photoDataUrl: mergedPrimaryPhoto,
            photoDataUrls: explicitPhotoArrayProvided
              ? mergedMealPhotos
              : mergedMealPhotos.length > 0
              ? mergedMealPhotos
              : prevMeal?.photoDataUrls, // a stored [] stays [] (see resolveMealPhotos)
            photoStore: prevMeal?.photoStore,
            photoMetas: prevMeal?.photoMetas,
            coachEditState: prevMeal?.coachEditState,
            pendingCoachDeletedItems: prevMeal?.pendingCoachDeletedItems,
            history: mergedHist,
            updatedAt: new Date().toLocaleTimeString('he-IL', {
              hour: '2-digit',
              minute: '2-digit',
              timeZone: 'Asia/Jerusalem',
            }),
          };

      if (baseMeal.photoStore && Object.keys(baseMeal.photoStore).length === 0) {
        delete baseMeal.photoStore;
      }

      if (!clientAddedOwnEvent) {
        const prevCount = (prevMeal?.items || []).length;
        const nextCount = finalNextItems.length;
        const kind =
          prevCount === 0 && nextCount > 0
            ? 'manual_add'
            : prevCount > 0 && nextCount === 0
            ? 'manual_remove'
            : 'manual_edit';
        const diffRes = appendMealHistoryEntry(
          { ...(prevMeal || { mealSlotId: slotId, items: [], updatedAt: '' }), history: mergedHist },
          finalNextItems,
          {
            kind,
            actorId,
            actorName,
            actorRole: 'trainee',
            deviceId,
            prevMealTime: prevMeal?.mealTime,
            nextMealTime: nextMeal?.mealTime,
          }
        );
        if (diffRes.entry) {
          baseMeal.history = diffRes.history;
          nextMeals[slotId] = baseMeal;
          dayMutated = true;
          continue;
        }
      }

      if (nextMeal && cleanNextMeal) {
        // Legit saves are untouched (sanitizers return the same objects). Only when the client's meal
        // contained something the server rejects/bounds or omitted stored chat fields is the cleaned meal stored.
        const rawHist = Array.isArray(nextMeal.history) ? nextMeal.history : undefined;
        const historyChanged =
          Array.isArray(rawHist) &&
          Array.isArray(cleanClientHist) &&
          (cleanClientHist.length !== rawHist.length || cleanClientHist.some((e, i) => e !== rawHist[i]));
        const itemsChanged = !Array.isArray(nextMeal.items) || finalNextItems !== nextMeal.items;
        // feedback is written by coaches only: a stale trainee copy must not erase or replace it
        const feedbackChanged =
          Boolean(prevMeal) &&
          ((nextMeal.coachFeedback ?? '') !== (prevMeal?.coachFeedback ?? '') ||
            (nextMeal.coachFeedbackAuthor ?? '') !== (prevMeal?.coachFeedbackAuthor ?? '') ||
            (nextMeal.coachFeedbackAt ?? '') !== (prevMeal?.coachFeedbackAt ?? ''));
        const chatTouchedOrMissing =
          nextMeal.chat !== prevMeal?.chat ||
          nextMeal.chatReadState !== prevMeal?.chatReadState ||
          nextMeal.chatSummary !== undefined;
        if (historyChanged || itemsChanged || feedbackChanged || chatTouchedOrMissing || photosGuarded || fieldsGuarded) {
          nextMeals[slotId] = {
            ...cleanNextMeal,
            items: finalNextItems,
            ...keepStoredCoachFeedback(prevMeal),
            ...keepStoredMealChat(prevMeal),
            ...(photosGuarded ? { photoDataUrl: baseMeal.photoDataUrl, photoDataUrls: baseMeal.photoDataUrls } : {}),
            // the client leaves an unchanged store out; the history thumbnails still need it
            ...(baseMeal.photoStore ? { photoStore: baseMeal.photoStore } : {}),
            history: mergedHist,
          };
          dayMutated = true;
        } else {
          nextMeals[slotId] = baseMeal;
        }
      }
    }

    // A save that changed only photos / description: its own version event (the food diff above writes none for it).
    if (nextDay) {
      for (const slotId of Object.keys(nextMeals)) {
        const sent = nextDay.meals?.[slotId];
        const was = prevMeals[slotId];
        const cur = nextMeals[slotId];
        if (!sent || sent === was) continue;
        const hist = cur.history === undefined ? was?.history : cur.history;
        if (hist?.some((h) => !was?.history?.some((p) => p.id === h.id))) continue;
        const ev = buildDetailsEditEvent(was, cur, { id: actorId, name: actorName, role: 'trainee', deviceId });
        if (!ev) continue;
        nextMeals[slotId] = { ...cur, history: prependHistoryEvent(hist, ev) };
        dayMutated = true;
      }
    }

    if (dayMutated && nextDay) {
      out[dateKey] = {
        ...nextDay,
        meals: nextMeals,
      };
    }
  }
  return out;
}

function mergeLogsPreservingPendingAi(
  existing: TraineeProfile,
  incomingLogs?: Record<string, DailyLog>,
  protectBlockedDates = false
): Record<string, DailyLog> {
  if (!incomingLogs) return existing.logs;
  const merged = { ...incomingLogs };

  // Full-save paths must not be a way around the granular patch sanitizer: rebuild any
  // cardio sessions from scratch (legacy single-entry cardio logs are left untouched).
  for (const [dateKey, day] of Object.entries(merged)) {
    if (day?.cardioLog && Array.isArray(day.cardioLog.sessions)) {
      merged[dateKey] = { ...day, cardioLog: buildCardioLog(day.cardioLog.sessions) };
    }
  }

  // 0. הגנה מפני עדכון ימים חסומים ע"י מתאמן
  if (protectBlockedDates && Array.isArray(existing.blockedDates) && existing.blockedDates.length > 0) {
    for (const blockedIso of existing.blockedDates) {
      if (!blockedIso) continue;
      if (existing.logs?.[blockedIso]) {
        merged[blockedIso] = existing.logs[blockedIso];
      } else {
        delete merged[blockedIso];
      }
    }
  }

  // 1. Steps (stale full-save copies vs. background device sync and coach overrides): the server's override always
  //    survives, and a device reading only replaces the server's when it is at least as new and as high.
  //    Days the client omitted (outside its window) keep the server copy as is.
  for (const [dateKey, serverDay] of Object.entries(existing.logs || {})) {
    if (!serverDay || dateKey === '__profile_meta') continue;
    const clientDay = merged[dateKey];
    if (!clientDay) {
      merged[dateKey] = serverDay;
      continue;
    }
    const mergedDay = mergeDayStepsForFullSave(serverDay, clientDay);
    if (mergedDay !== clientDay) merged[dateKey] = mergedDay;
  }
  //    New days (no server copy): the client cannot bring an override or manual steps of its own.
  for (const [dateKey, clientDay] of Object.entries(merged)) {
    if (!clientDay || dateKey === '__profile_meta' || existing.logs?.[dateKey]) continue;
    const mergedDay = mergeDayStepsForFullSave(undefined, clientDay);
    if (mergedDay !== clientDay) merged[dateKey] = mergedDay;
  }

  // 2. שמירת ארוחות שפוענחו ע"י AI ברקע (הושלמו או ממתינות להבהרה) ואיחוד שדות היסטוריה/מדיה
  const unackedAiJobs = (existing.pendingAiJobs || []).filter(
    (j) =>
      (j.status === 'completed' || j.status === 'awaiting_clarification') &&
      !j.acknowledged &&
      j.autoSyncedToLog
  );
  for (const job of unackedAiJobs) {
    const serverMeal = existing.logs[job.date]?.meals?.[job.mealSlotId];
    if (!serverMeal) continue;
    const clientDay = merged[job.date] || existing.logs[job.date];
    const clientMeal = clientDay?.meals?.[job.mealSlotId];
    const clientItemIds = new Set((clientMeal?.items || []).map((i) => i.id));
    const isReplaceJob = Boolean(job.replaceMealItems || job.mode === 'adjust');
    const missingFromClient = (serverMeal.items || []).filter(
      (i) => !clientItemIds.has(i.id)
    );
    const clientDiffersFromReplace =
      isReplaceJob &&
      ((clientMeal?.items?.length || 0) !== (serverMeal.items?.length || 0) ||
        missingFromClient.length > 0);
    if ((clientDiffersFromReplace || (!isReplaceJob && missingFromClient.length > 0)) && clientDay) {
      const mergedPhotoUrls = [
        ...(clientMeal?.photoDataUrls || []),
        ...(serverMeal.photoDataUrls || []),
      ]
        .filter((u, i, arr) => Boolean(u) && arr.indexOf(u) === i)
        .slice(0, 16);
      const mergedItems = isReplaceJob
        ? [...(serverMeal.items || [])]
        : [...(clientMeal?.items || []), ...missingFromClient];
      const mergedExtras = isReplaceJob
        ? []
        : filterUnacceptedSuggestedExtras(
            clientMeal?.aiSuggestedExtras ?? serverMeal.aiSuggestedExtras,
            mergedItems
          );
      merged[job.date] = {
        ...clientDay,
        meals: {
          ...clientDay.meals,
          [job.mealSlotId]: {
            ...(clientMeal || serverMeal),
            mealTime: clientMeal?.mealTime || serverMeal.mealTime,
            items: mergedItems,
            aiSuggestedExtras: mergedExtras.length > 0 ? mergedExtras : undefined,
            photoDataUrl: clientMeal?.photoDataUrl || serverMeal.photoDataUrl,
            photoDataUrls: mergedPhotoUrls.length > 0 ? mergedPhotoUrls : clientMeal?.photoDataUrls ?? serverMeal.photoDataUrls,
            photoStore: {
              ...(serverMeal.photoStore || {}),
              ...(clientMeal?.photoStore || {}),
            },
            photoMetas:
              serverMeal.photoMetas && serverMeal.photoMetas.length > 0
                ? serverMeal.photoMetas
                : clientMeal?.photoMetas,
            history: mergeHistoryLists(serverMeal.history, clientMeal?.history),
            ...(serverMeal.chat !== undefined ? { chat: serverMeal.chat } : {}),
            ...(serverMeal.chatReadState !== undefined
              ? { chatReadState: serverMeal.chatReadState }
              : {}),
          },
        },
      };
    }
  }
  return merged;
}

const ALLOWED_CHIP_CATEGORIES = new Set<QuickChipCategory>([
  'oil',
  'sauce',
  'prep',
  'portion',
  'drink',
  'source',
  'tool-hint',
]);

const ALLOWED_MEAL_SHORTCUTS = new Set<MealCardShortcutId>([
  'ai-recommend',
  'saved-meals',
  'ai-photo',
  'ai-text',
  'barcode',
  'favorites',
]);

function sanitizeMealShortcuts(raw: unknown): MealCardShortcutId[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: MealCardShortcutId[] = [];
  for (const item of raw) {
    if (ALLOWED_MEAL_SHORTCUTS.has(item as MealCardShortcutId)) {
      const id = item as MealCardShortcutId;
      if (!cleaned.includes(id)) cleaned.push(id);
    }
    if (cleaned.length >= 2) break;
  }
  return cleaned;
}

function sanitizeQuickChips(
  raw: unknown,
  scope: 'user' | 'group' | 'coach' | 'global',
  maxCount: number,
  groupId?: string
): QuickContextChip[] {
  if (!Array.isArray(raw)) return [];
  const list = raw
    .slice(0, maxCount)
    .map((item) => {
      const obj = (item || {}) as Partial<QuickContextChip>;
      const label = sanitizeText(obj.label, 50);
      if (!label) return null;
      const category = ALLOWED_CHIP_CATEGORIES.has(obj.category as QuickChipCategory)
        ? (obj.category as QuickChipCategory)
        : 'prep';
      const dropdownKind =
        obj.dropdownKind === 'oil' ||
        obj.dropdownKind === 'sauce' ||
        obj.dropdownKind === 'portion'
          ? obj.dropdownKind
          : undefined;
      return {
        id: sanitizeText(obj.id, 60) || generateSecureId('chip'),
        label,
        category,
        scope: obj.scope === 'coach' && scope === 'user' ? 'coach' : scope,
        groupId: scope === 'group' ? groupId || obj.groupId : undefined,
        createdBy: obj.createdBy ? sanitizeText(obj.createdBy, 60) : undefined,
        ...(dropdownKind ? { dropdownKind } : {}),
        ...(typeof obj.priorityOrder === 'number'
          ? { priorityOrder: obj.priorityOrder }
          : {}),
        lastUsedAt: obj.lastUsedAt || new Date().toISOString(),
        useCount: sanitizeNumber(obj.useCount, 0, 100000, 1),
      } as QuickContextChip;
    })
    .filter((x): x is QuickContextChip => Boolean(x));

  return list.sort((a, b) =>
    (b.lastUsedAt || '').localeCompare(a.lastUsedAt || '')
  );
}

function sanitizeSingleLoggedItem(
  item: unknown,
  allowComponents: boolean
): LoggedFoodItem {
  const obj = (item || {}) as Partial<LoggedFoodItem>;
  const rawGrams = Number(obj.grams);
  const grams =
    Number.isFinite(rawGrams) && rawGrams > 0
      ? Math.min(10000, Math.max(0.1, Math.round(rawGrams * 10) / 10))
      : 100;
  const rawPer100 = obj.per100g;
  const sanitizedPer100g =
    rawPer100 &&
    typeof rawPer100 === 'object' &&
    Number.isFinite(Number(rawPer100.calories))
      ? {
          calories: Math.round(sanitizeNumber(rawPer100.calories, 0, 950, 0)),
          protein:
            Math.round(sanitizeNumber(rawPer100.protein, 0, 100, 0) * 100) /
            100,
          carbs:
            Math.round(sanitizeNumber(rawPer100.carbs, 0, 100, 0) * 100) / 100,
          fat: Math.round(sanitizeNumber(rawPer100.fat, 0, 100, 0) * 100) / 100,
        }
      : undefined;

  const componentRole =
    obj.componentRole === 'ingredient' ||
    obj.componentRole === 'cooking-oil' ||
    obj.componentRole === 'spice-group' ||
    obj.componentRole === 'sauce'
      ? obj.componentRole
      : undefined;

  const inputConfidence =
    obj.inputConfidence === 'reported' ||
    obj.inputConfidence === 'visual-estimate' ||
    obj.inputConfidence === 'catalog'
      ? obj.inputConfidence
      : undefined;

  const spiceDetails = Array.isArray(obj.spiceDetails)
    ? obj.spiceDetails
        .map((s) => sanitizeText(s, 36))
        .filter(Boolean)
        .slice(0, 15)
    : undefined;

  const sanitizedComponents =
    allowComponents && Array.isArray(obj.components) && obj.components.length > 0
      ? obj.components
          .slice(0, 30)
          .map((comp) => sanitizeSingleLoggedItem(comp, false))
      : undefined;

  const baseItem: LoggedFoodItem = {
    id: sanitizeText(obj.id, 60) || generateSecureId('food'),
    name: sanitizeText(obj.name, 90) || 'פריט מזון',
    unitLabel: sanitizeText(obj.unitLabel, 60) || 'גרם',
    quantity: sanitizeNumber(obj.quantity, 0.05, 500, 1),
    grams,
    ...(sanitizedPer100g ? { per100g: sanitizedPer100g } : {}),
    ...(normalizeHhMmTime(obj.itemTime)
      ? { itemTime: normalizeHhMmTime(obj.itemTime) }
      : {}),
    macros: {
      calories: sanitizeNumber(obj.macros?.calories, 0, 25000, 0),
      protein: sanitizeNumber(obj.macros?.protein, 0, 2000, 0),
      carbs: sanitizeNumber(obj.macros?.carbs, 0, 2000, 0),
      fat: sanitizeNumber(obj.macros?.fat, 0, 2000, 0),
    },
    source:
      obj.source === 'ai-photo' ||
      obj.source === 'ai-text' ||
      obj.source === 'catalog' ||
      obj.source === 'barcode' ||
      obj.source === 'manual'
        ? obj.source
        : 'manual',
    aiEngine: obj.aiEngine ? sanitizeText(obj.aiEngine, 60) : undefined,
    isAiFallback: obj.isAiFallback !== undefined ? Boolean(obj.isAiFallback) : undefined,
    fallbackReason: obj.fallbackReason
      ? sanitizeText(obj.fallbackReason, 160)
      : undefined,
    ...(obj.fromUserText !== undefined
      ? { fromUserText: Boolean(obj.fromUserText) }
      : {}),
    ...(obj.matchedCatalogId
      ? { matchedCatalogId: sanitizeText(obj.matchedCatalogId, 60) }
      : {}),
    // visualReason is not stored: the scan's explanation (meal history) keeps the AI's reasons.
    ...(componentRole ? { componentRole } : {}),
    ...parsePrepFields(obj as Record<string, unknown>, { sanitizeText, sanitizeNumber }),
    ...parseInedibleField(obj as Record<string, unknown>, { sanitizeText, sanitizeNumber }),
    ...parseVariantField(obj as Record<string, unknown>, { sanitizeText, sanitizeNumber }),
    ...parseCatalogRefField(obj as Record<string, unknown>, { sanitizeText, sanitizeNumber }),
    ...(spiceDetails && spiceDetails.length > 0 ? { spiceDetails } : {}),
    ...(inputConfidence ? { inputConfidence } : {}),
    ...(obj.sourcePresetId
      ? { sourcePresetId: sanitizeText(obj.sourcePresetId, 60) }
      : {}),
    ...(obj.recipeYieldGrams !== undefined && Number(obj.recipeYieldGrams) > 0
      ? { recipeYieldGrams: sanitizeNumber(obj.recipeYieldGrams, 1, MAX_RECIPE_YIELD_GRAMS, 0) }
      : {}),
    // A pot plate's cooked/raw ratio: without it the re-sum below shows the raw weight as the plate weight.
    ...(sanitizedComponents && Number(obj.potCookedPerRawGram) >= MIN_POT_COOKED_PER_RAW && Number(obj.potCookedPerRawGram) <= MAX_POT_COOKED_PER_RAW
      ? { potCookedPerRawGram: Number(obj.potCookedPerRawGram) }
      : {}),
    ...(!allowComponents && obj.potIngredient === true ? { potIngredient: true } : {}),
    ...(sanitizedComponents ? { components: sanitizedComponents } : {}),
  };

  return sanitizedComponents && sanitizedComponents.length > 0
    ? recalculateParentDish(baseItem)
    : baseItem;
}

function sanitizeLoggedItems(raw: unknown): LoggedFoodItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 35).map((item) => sanitizeSingleLoggedItem(item, true));
}

function buildSanitizedSavedPreset(
  raw: Partial<SavedMealPreset>,
  existing?: SavedMealPreset
): SavedMealPreset | null {
  return buildSavedPresetWith(raw, existing, sanitizeLoggedItems);
}

export const GET = withTelemetryHandler('/api/data', async (request, ctx) => {
  const reqStartMs = Date.now();
  const auth = await authenticateActiveSession(request, { touchLastSeen: true });
  const authMs = Date.now() - reqStartMs;
  if (!auth.ok) {
    if (auth.diagUid) {
      ctx.setActor({ id: auth.diagUid, role: auth.diagRole || 'trainee' });
    }
    ctx.setErrorCode(auth.diagCode, auth.message);
    ctx.setAiUsage({ diag: { authMs, ...(auth.diagDetails || {}) } });
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  const { searchParams } = new URL(request.url);
  const since = sanitizeText(searchParams.get('since') || '', 160);

  // The full history of ONE meal (the windowed sync sends lite histories): loaded when its page opens.
  // Reads only that day and the access fields (slim RPC), never the whole trainee.
  if (searchParams.get('mealHistory') === '1') {
    const date = sanitizeText(searchParams.get('date') || '', 12);
    const slotId = sanitizeText(searchParams.get('slot') || '', 80);
    const targetId =
      session.role === 'trainee' ? session.id : sanitizeText(searchParams.get('traineeId') || '', 120);
    ctx.setActionName('meal_history');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !slotId || !targetId) {
      return NextResponse.json({ error: 'בקשה לא תקינה' }, { status: 400 });
    }
    let t: TraineeProfile | null;
    try {
      t = await getTraineeAiContextFromServer(targetId, date, date);
    } catch {
      return NextResponse.json({ error: 'מסד הנתונים אינו זמין כרגע', transient: true }, { status: 503 });
    }
    if (!t) return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 });
    if (session.role !== 'trainee' && !canCoachAccessTrainee(session, t)) {
      return NextResponse.json({ error: 'אין הרשאה לצפות במתאמן זה' }, { status: 403 });
    }
    const history = t.logs?.[date]?.meals?.[slotId]?.history || [];
    return NextResponse.json(
      { history },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  }

  // 1. מתאמן מחובר: מקבל אך ורק את הפרופיל של עצמו + צ'יפים קבוצתיים/כלליים לקונטקסט AI
  if (session.role === 'trainee') {
    // `?dayOnly=YYYY-MM-DD`: ONE stored day, nothing else (the trainee opened a day before the 14-day window).
    // Reads only that day's log and answers ~1 day of bytes instead of the whole window + profile (Vercel FOT).
    // `?targetHistory=1`: the whole stored target history (a few KB at most). Asked only when the history changed while
    // the client holds days older than the window (their versions may have changed).
    if (searchParams.has('targetHistory')) {
      ctx.setActionName('trainee_target_history');
      const today = getTodayIso();
      let histProfile: TraineeProfile | null = null;
      try {
        histProfile = await getSingleTraineeWindowFromServer(session.id, today, today);
      } catch {
        histProfile = null;
      }
      if (!histProfile) {
        return NextResponse.json({ error: 'תקלה זמנית — נסה שוב בעוד רגע', transient: true }, { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } });
      }
      const history = histProfile.targetHistory || [];
      return NextResponse.json(
        { targetHistory: history, targetHistorySig: targetHistorySignature(history) },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }
    // `?rangeFrom=YYYY-MM-DD&rangeTo=YYYY-MM-DD`: the stored days of one calendar month (at most 62 days), nothing else.
    // The calendar asks for the month on screen instead of the whole diary (Vercel FOT). Reads only those days.
    if (searchParams.has('rangeFrom') || searchParams.has('rangeTo')) {
      ctx.setActionName('trainee_day_range');
      const from = sanitizeText(searchParams.get('rangeFrom') || '', 12);
      const to = sanitizeText(searchParams.get('rangeTo') || '', 12);
      const isKey = (k: string) => /^\d{4}-\d{2}-\d{2}$/.test(k);
      const spanDays = isKey(from) && isKey(to) ? (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 : NaN;
      if (!Number.isFinite(spanDays) || spanDays < 0 || spanDays > 61) {
        return NextResponse.json({ error: 'טווח תאריכים לא תקין' }, { status: 400 });
      }
      let rangeProfile: TraineeProfile | null = null;
      try {
        rangeProfile = await getSingleTraineeWindowFromServer(session.id, from, to);
      } catch {
        rangeProfile = null;
      }
      if (!rangeProfile) {
        ctx.setErrorCode('PROFILE_LOAD_FAILED', 'טעינת החודש מהשרת נכשלה זמנית');
        return NextResponse.json(
          { error: 'תקלה זמנית בטעינת החודש — נסה שוב בעוד רגע', transient: true },
          { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
      }
      if (rangeProfile.status !== 'active') {
        ctx.setErrorCode('ACCOUNT_BLOCKED', 'החשבון אינו פעיל');
        const res = NextResponse.json(
          { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
          { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
        return clearSessionCookie(res);
      }
      const clean = sanitizeTraineeForClient(rangeProfile);
      const logs: TraineeProfile['logs'] = {};
      for (const [k, v] of Object.entries(liteLogs(clean.logs) || {})) if (isKey(k) && k >= from && k <= to && v) logs[k] = v;
      // the plan versions in force over the range (an empty list = the live plan everywhere in it)
      const versions: TargetVersion[] = [];
      for (const v of rangeProfile.targetHistory || []) {
        if (v.until < from) continue;
        versions.push(v);
        if (v.until >= to) break;
      }
      const body = JSON.stringify({ from, to, logs, targetVersions: versions, targetHistorySig: targetHistorySignature(rangeProfile.targetHistory) });
      const payloadKB = Math.round((Buffer.byteLength(body) / 1024) * 10) / 10;
      ctx.setAiUsage({ diag: { authMs, payloadKB, windowScope: `range:${from}:${to}` } });
      return new NextResponse(body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, max-age=0', 'x-spot-payload-kb': String(payloadKB) },
      });
    }
    const dayOnly = sanitizeText(searchParams.get('dayOnly') || '', 12);
    if (searchParams.has('dayOnly')) {
      ctx.setActionName('trainee_day_only');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayOnly)) {
        return NextResponse.json({ error: 'תאריך לא תקין' }, { status: 400 });
      }
      let dayProfile: TraineeProfile | null = null;
      try {
        dayProfile = await getSingleTraineeWindowFromServer(session.id, dayOnly, dayOnly);
      } catch {
        dayProfile = null;
      }
      if (!dayProfile) {
        ctx.setErrorCode('PROFILE_LOAD_FAILED', 'טעינת היום מהשרת נכשלה זמנית');
        return NextResponse.json(
          { error: 'תקלה זמנית בטעינת היום — נסה שוב בעוד רגע', transient: true },
          { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
      }
      if (dayProfile.status !== 'active') {
        ctx.setErrorCode('ACCOUNT_BLOCKED', 'החשבון אינו פעיל');
        const res = NextResponse.json(
          { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
          { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
        return clearSessionCookie(res);
      }
      // lite meal histories like the window sync: the meal page loads one meal's full history on open
      const dayLog = liteLogs(sanitizeTraineeForClient(dayProfile).logs)?.[dayOnly] ?? null;
      // the plan version in force that day (null = the live plan), so an old day shows its own targets; the client
      // adds it to the versions it holds while the signature matches
      const body = JSON.stringify({
        date: dayOnly,
        dayLog,
        targetVersion: targetVersionForDate(dayProfile, dayOnly),
        targetHistorySig: targetHistorySignature(dayProfile.targetHistory),
      });
      const payloadKB = Math.round((Buffer.byteLength(body) / 1024) * 10) / 10;
      ctx.setAiUsage({ diag: { authMs, payloadKB, windowScope: `day:${dayOnly}` } });
      return new NextResponse(body, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, max-age=0',
          'x-spot-payload-kb': String(payloadKB),
        },
      });
    }
    const hasWindowParam = searchParams.has('windowDays');
    const rawWindowDays = Number(searchParams.get('windowDays') || 0);
    const fullHistoryReq = searchParams.get('fullHistory') === '1';
    const includeDate = sanitizeText(searchParams.get('includeDate') || '', 12);
    const effectiveWindowDays = fullHistoryReq
      ? 0
      : !hasWindowParam
      ? 14
      : Number.isFinite(rawWindowDays) && rawWindowDays > 0
      ? Math.max(7, Math.min(365, Math.round(rawWindowDays)))
      : 14;
    const baseWindowScope = effectiveWindowDays > 0 ? `w${effectiveWindowDays}` : 'full';
    const windowScope =
      includeDate && /^\d{4}-\d{2}-\d{2}$/.test(includeDate) && effectiveWindowDays > 0
        ? `${baseWindowScope}:${includeDate}`
        : baseWindowScope;

    if (since) {
      const stampCheck = await getTraineeSyncStampOnServer(session.id);
      if (stampCheck.status && stampCheck.status !== 'active') {
        ctx.setErrorCode('ACCOUNT_BLOCKED', 'החשבון אינו פעיל');
        const res = NextResponse.json(
          { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
          { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
        return clearSessionCookie(res);
      }
      if (stampCheck.stamp && `${stampCheck.stamp}:${windowScope}` === since) {
        ctx.setActionName('trainee_sync_not_modified');
        ctx.setAiUsage({
          diag: { authMs, payloadKB: 0, notModified: true, windowScope },
        });
        return NextResponse.json(
          { notModified: true, syncVersion: since },
          {
            headers: {
              'Cache-Control': 'no-store, max-age=0',
              'x-spot-payload-kb': '0',
            },
          }
        );
      }
    }

    const profileStartMs = Date.now();
    const [preStampRes, myProfile] = await Promise.all([
      getTraineeSyncStampOnServer(session.id),
      getSingleTraineeFromServer(session.id),
    ]);
    const profileMs = Date.now() - profileStartMs;
    if (!myProfile) {
      ctx.setErrorCode('PROFILE_LOAD_FAILED', 'טעינת הפרופיל מהשרת נכשלה זמנית');
      ctx.setAiUsage({ diag: { authMs, profileMs } });
      return NextResponse.json(
        { error: 'תקלה זמנית בטעינת הפרופיל — נסה שוב בעוד רגע', transient: true },
        { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }
    if (myProfile.status !== 'active') {
      ctx.setErrorCode('ACCOUNT_BLOCKED', 'החשבון אינו פעיל');
      const res = NextResponse.json(
        { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
        { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
      return clearSessionCookie(res);
    }

    const normalizedJobsRes = normalizePendingAiJobs(myProfile.pendingAiJobs);
    if (normalizedJobsRes.changed) {
      const cleanJobs = normalizedJobsRes.jobs;
      const healTask = updateTraineeAtomic(myProfile.id, (prevTr) => ({
        ...prevTr,
        pendingAiJobs: cleanJobs,
      })).catch(() => {});
      try {
        waitUntil(healTask);
      } catch {
        // מחוץ ל-Vercel waitUntil אינו פעיל
      }
    }

    const coachIdsForTrainee = [
      myProfile.primaryCoachId,
      ...(Array.isArray(myProfile.sharedCoachIds) ? myProfile.sharedCoachIds : []),
    ].filter(Boolean);

    const extrasStartMs = Date.now();
    const bundle = await getTraineeSyncBundleOnServer({
      groupId: myProfile.groupId,
      coachIds: coachIdsForTrainee,
    });
    const extrasMs = Date.now() - extrasStartMs;

    const sharedCoachCustomFoods: Record<string, typeof bundle.globalCustomFoods> = {};
    for (const cId of coachIdsForTrainee) {
      const list = bundle.coachCustomFoods[cId];
      if (Array.isArray(list) && list.length > 0) {
        sharedCoachCustomFoods[cId] = list.filter((cf) => cf.scope === 'coach-trainees');
      }
    }

    const guideNotice = agentGuideNoticeFor(myProfile);
    const sanitizedFull: TraineeProfile = {
      ...sanitizeTraineeForClient(myProfile),
      ...(guideNotice ? { agentGuideNotice: guideNotice } : {}),
    };
    const totalLogEntries = Object.values(sanitizedFull.logs || {});
    let clientProfile = sanitizedFull;
    let olderLogsInfo = {
      hasOlderLogs: false,
      olderLogsCount: 0,
      cutoffDateIso: '',
    };
    let olderUnreadChatAlerts: OlderUnreadChatAlert[] = [];

    if (effectiveWindowDays > 0) {
      const coachPastDays = Math.min(
        30,
        Math.max(1, Number(myProfile.activeDateRange?.pastDays) || 1)
      );
      const daysBack = Math.max(effectiveWindowDays, coachPastDays);
      const cutoffDateIso = getTodayIso(-daysBack);
      const preserveDates = [
        getTodayIso(),
        ...(/^\d{4}-\d{2}-\d{2}$/.test(includeDate) ? [includeDate] : []),
        ...(myProfile.pendingAiJobs || [])
          .map((j) => j.date)
          .filter((d): d is string => Boolean(d)),
      ];
      olderUnreadChatAlerts = computeOlderUnreadChatAlerts(
        sanitizedFull,
        cutoffDateIso,
        preserveDates
      );
      const trimmed = trimTraineeLogsToWindow(
        sanitizedFull,
        cutoffDateIso,
        preserveDates
      );
      clientProfile = trimmed.trainee.targetHistory
        ? // the history was cut for the whole diary above; cut it again for the days actually sent (FOT)
          { ...trimmed.trainee, targetHistory: trimTargetHistoryForLogs(myProfile.targetHistory, trimmed.trainee.logs, cutoffDateIso) }
        : trimmed.trainee;
      olderLogsInfo = trimmed.olderLogsInfo;
    }
    // Meal histories go lite: the meal page loads one meal's full history when it opens (?mealHistory=1).
    clientProfile = liteTraineeHistories(clientProfile);
    // the inbox history changes rarely and is the biggest text field: send it only when the client lacks this version
    {
      const pushSig = pushHistorySignature(clientProfile.pushHistory);
      if (pushSig) {
        const heldPushSig = sanitizeText(searchParams.get('phs') || '', 40);
        if (heldPushSig === pushSig) {
          const { pushHistory: _held, ...withoutPush } = clientProfile;
          void _held;
          clientProfile = { ...withoutPush, pushHistorySig: pushSig } as TraineeProfile;
        } else {
          clientProfile = { ...clientProfile, pushHistorySig: pushSig };
        }
      }
    }

    const sentLogEntries = Object.values(clientProfile.logs || {});
    let approxPhotosCount = 0;
    for (const dayLog of sentLogEntries) {
      for (const meal of Object.values(dayLog?.meals || {})) {
        const directCount = Array.isArray(meal?.photoDataUrls)
          ? meal.photoDataUrls.length
          : meal?.photoDataUrl
          ? 1
          : 0;
        const storeCount = meal?.photoStore
          ? Object.keys(meal.photoStore).length
          : 0;
        approxPhotosCount += Math.max(directCount, storeCount);
      }
    }

    const syncVersion = preStampRes.stamp
      ? `${preStampRes.stamp}:${windowScope}`
      : null;

    if (hasTraineeInlineBase64(myProfile)) {
      scheduleTraineeBase64OffloadToR2(myProfile.id, 15);
    }
    if (
      (bundle.globalCustomFoods || []).some((cf) => isInlineBase64ImageUrl(cf?.imageDataUrl)) ||
      Object.values(sharedCoachCustomFoods).some((arr) =>
        arr.some((cf) => isInlineBase64ImageUrl(cf?.imageDataUrl))
      )
    ) {
      scheduleSystemMetaCustomFoodsOffloadToR2();
    }

    // H60 (FOT): a client that sends a section manifest gets the section hashes, and when its manifest is for this
    // window, only the sections it lacks. No header = the full answer exactly as before.
    const manifestHeader = request.headers.get(SYNC_MANIFEST_HEADER);
    const sharedLists = {
      globalQuickChips: bundle.globalQuickChips,
      groupQuickChips: bundle.groupQuickChips,
      globalCustomFoods: bundle.globalCustomFoods,
      sharedCoachCustomFoods,
      semanticSearchEnabled: bundle.semanticSearchEnabled,
    };
    let sectionHashes: Record<string, string> | undefined;
    let partialChanged: Record<string, unknown> | undefined;
    if (manifestHeader !== null && effectiveWindowDays > 0) {
      const sections = traineeSyncSections(clientProfile, sharedLists);
      sectionHashes = hashSections(sections);
      const manifest = parseSyncManifest(manifestHeader);
      if (manifest && manifest.windowScope === windowScope && manifest.hashes.size > 0 && !includeDate) {
        partialChanged = diffSections(sections, sectionHashes, manifest.hashes);
      }
    }
    const responseBody = partialChanged
      ? JSON.stringify({
          partial: true,
          sectionHashes,
          changed: partialChanged,
          olderLogsInfo,
          olderUnreadChatAlerts,
          syncVersion,
          role: 'trainee',
        })
      : JSON.stringify({
          trainees: [clientProfile],
          templates: [],
          groups: [],
          coaches: [],
          coachDirectory: [],
          ...sharedLists,
          olderLogsInfo,
          olderUnreadChatAlerts,
          syncVersion,
          role: 'trainee',
          ...(sectionHashes ? { sectionHashes } : {}),
        });
    const payloadKB = Math.round(Buffer.byteLength(responseBody, 'utf8') / 1024);

    ctx.setActionName(partialChanged ? 'trainee_sync_partial' : 'trainee_sync');
    ctx.setAiUsage({
      diag: {
        ...(partialChanged ? { partialSections: Object.keys(partialChanged).length } : {}),
        authMs,
        profileMs,
        extrasMs,
        payloadKB,
        windowScope,
        logsDaysCount: sentLogEntries.length,
        totalLogsDaysCount: totalLogEntries.length,
        olderLogsOmitted: olderLogsInfo.olderLogsCount,
        approxPhotosCount,
      },
    });

    return new NextResponse(responseBody, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'x-spot-payload-kb': String(payloadKB),
      },
    });
  }

  const requestedTraineeId = sanitizeText(searchParams.get('traineeId') || '', 80);
  if (requestedTraineeId) {
    const singleStartMs = Date.now();
    const singleOutcome = await getSingleTraineeOutcomeFromServer(requestedTraineeId);
    const singleLoadMs = Date.now() - singleStartMs;
    if (singleOutcome.dbUnavailable) {
      ctx.setErrorCode('DB_UNAVAILABLE', singleOutcome.dbError || 'Supabase transient error');
      return NextResponse.json(
        {
          error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע',
          transient: true,
        },
        { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }
    const singleTrainee = singleOutcome.trainee;
    if (!singleTrainee || !canCoachAccessTrainee(session, singleTrainee)) {
      ctx.setErrorCode('FORBIDDEN', 'אין הרשאה לצפות במתאמן זה');
      return NextResponse.json(
        { error: 'אין הרשאה לצפות במתאמן זה' },
        { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }
    if (hasTraineeInlineBase64(singleTrainee)) {
      scheduleTraineeBase64OffloadToR2(singleTrainee.id, 15);
    }
    const singleBody = JSON.stringify({
      trainee: liteTraineeHistories(sanitizeTraineeForClient(singleTrainee)),
    });
    const payloadKB = Math.round(Buffer.byteLength(singleBody, 'utf8') / 1024);
    ctx.setActionName('coach_preview_trainee');
    ctx.setAiUsage({
      diag: {
        authMs,
        singleLoadMs,
        payloadKB,
        traineeId: requestedTraineeId,
      },
    });
    return new NextResponse(singleBody, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'x-spot-payload-kb': String(payloadKB),
      },
    });
  }

  const previewTraineeId = sanitizeText(
    searchParams.get('previewTraineeId') || '',
    80
  );
  const rosterViewer: RosterSyncViewer =
    session.role === 'coach'
      ? { role: 'coach', coachId: session.id }
      : { role: 'admin' };
  let checkedRosterStamp: string | null | undefined;
  if (since) {
    const stampParts = await getRosterSyncStampPartsOnServer(
      previewTraineeId,
      rosterViewer
    );
    checkedRosterStamp = stampParts?.stamp ?? null;
    if (stampParts && stampParts.stamp === since) {
      ctx.setActionName(
        session.role === 'coach' ? 'coach_sync_not_modified' : 'admin_sync_not_modified'
      );
      ctx.setAiUsage({ diag: { authMs, payloadKB: 0, notModified: true } });
      return NextResponse.json(
        { notModified: true, syncVersion: stampParts.stamp },
        {
          headers: {
            'Cache-Control': 'no-store, max-age=0',
            'x-spot-payload-kb': '0',
          },
        }
      );
    }
    const sinceParts = parseRosterSyncVersion(since);
    if (
      stampParts &&
      sinceParts &&
      sinceParts.coreDigest === stampParts.coreDigest &&
      sinceParts.tplDigest !== stampParts.tplDigest
    ) {
      const tplOnlyRes = await getTemplatesOnlyOnServer();
      if (tplOnlyRes.readErrors.length === 0) {
        const visibleTemplates =
          session.role === 'coach'
            ? tplOnlyRes.templates.filter((tpl) => canCoachViewTemplate(session, tpl))
            : tplOnlyRes.templates;
        const deltaBody = JSON.stringify({
          deltaOnly: true,
          templates: visibleTemplates,
          syncVersion: stampParts.stamp,
        });
        const payloadKB = Math.round(Buffer.byteLength(deltaBody, 'utf8') / 1024);
        ctx.setActionName(
          session.role === 'coach' ? 'coach_sync_templates_delta' : 'admin_sync_templates_delta'
        );
        ctx.setAiUsage({
          diag: { authMs, payloadKB, deltaOnly: true, templatesCount: visibleTemplates.length },
        });
        return new NextResponse(deltaBody, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, max-age=0',
            'x-spot-payload-kb': String(payloadKB),
          },
        });
      }
    }
  }

  // H60: a client that sends a section manifest names the row versions it holds. The light index (id + version) then
  // tells which trainee rows to load at all; an unchanged row is never read. No header, or no index = the full load.
  const loadStartMs = Date.now();
  const rosterManifestHeader = request.headers.get(SYNC_MANIFEST_HEADER);
  const rosterToday = israelTodayKey();
  const rosterCoachId = session.role === 'coach' ? session.id : undefined;
  // read before the index and the rows: a write in between then only makes the next poll fetch again
  let preRosterStamp =
    checkedRosterStamp !== undefined || rosterManifestHeader === null
      ? checkedRosterStamp
      : await getRosterSyncStampOnServer(previewTraineeId, rosterViewer);
  const parsedManifest = rosterManifestHeader !== null ? parseSyncManifest(rosterManifestHeader) : null;
  const rosterClaims =
    parsedManifest && parsedManifest.windowScope === ROSTER_SCOPE ? parsedManifest.hashes : new Map<string, string>();
  const rosterIndexRaw = rosterManifestHeader !== null ? await getRosterTraineeIndexOnServer(rosterCoachId) : null;
  // two ids with one short hash cannot be told apart in a manifest: full load
  const rosterIndex =
    rosterIndexRaw && new Set(rosterIndexRaw.map((r) => idHash(r.id))).size === rosterIndexRaw.length ? rosterIndexRaw : null;
  const rosterKeyOf = (id: string) => `${previewTraineeId && id === previewTraineeId ? 'V' : 'R'}:${idHash(id)}`;
  // The opened trainee's sections are cut by date, so its hash moves with the day. A list entry's does not: one made
  // on an earlier day only holds more days than needed.
  const rosterHashOf = (id: string, version: string) =>
    rosterRowHash(version, previewTraineeId && id === previewTraineeId ? rosterToday : '', getServerWebBuildId());
  const rosterFrom = rosterLogsFrom(rosterToday);
  const rosterVersions = new Map<string, string>();
  let rosterRowsError: string | undefined;

  let state: Awaited<ReturnType<typeof getServerMetaAndCoachesState>>;
  if (rosterIndex) {
    const missing = rosterIndex.filter((r) => rosterClaims.get(rosterKeyOf(r.id)) !== rosterHashOf(r.id, r.version)).map((r) => r.id);
    const [metaState, listed, opened] = await Promise.all([
      getServerRosterMetaState(),
      loadRosterTraineesOnServer(missing.filter((id) => id !== previewTraineeId), rosterFrom),
      loadRosterTraineesOnServer(missing.filter((id) => id === previewTraineeId)),
    ]);
    const loaded = { rows: [...listed.rows, ...opened.rows], error: listed.error || opened.error };
    const byId = new Map(loaded.rows.map((r) => [r.trainee.id, r]));
    for (const r of loaded.rows) rosterVersions.set(r.trainee.id, r.version);
    rosterRowsError = loaded.error;
    state = {
      ...metaState,
      trainees: missing.flatMap((id) => (byId.has(id) ? [byId.get(id)!.trainee] : [])),
      readErrors: [...(metaState.readErrors || []), ...(loaded.error ? [loaded.error] : [])],
    };
    // some rows could not be read: no stamp, so that the next poll asks again
    if (loaded.error) preRosterStamp = null;
  } else {
    const [stamp, fullState] = await Promise.all([
      preRosterStamp !== undefined
        ? Promise.resolve(preRosterStamp)
        : getRosterSyncStampOnServer(previewTraineeId, rosterViewer),
      session.role === 'coach' ? getServerCoachRosterState(session.id) : getServerDbState(),
    ]);
    preRosterStamp = stamp;
    state = fullState;
  }
  const loadMs = Date.now() - loadStartMs;

  const sanitizeForRoster = (t: TraineeProfile) =>
    previewTraineeId && t.id === previewTraineeId
      ? liteTraineeHistories(sanitizeTraineeForClient(t))
      : sanitizeTraineeForRosterList(t);

  // H60 (FOT): as for the trainee, a coach/admin client that sends a section manifest gets section hashes, and when
  // it claims any, only the roster entries, preview days and shared lists it lacks. No header = the full answer.
  // `trainees` holds the loaded rows only; the index gives the order and the rows the client already has.
  const buildRosterBody = (
    trainees: TraineeProfile[],
    body: Record<string, unknown>
  ): { json: string; partialSections?: number } => {
    if (!rosterIndex) return { json: JSON.stringify({ trainees, ...body }) };
    const { syncVersion, role, dbError, ...shared } = body;
    const oldBefore = rosterOldBefore(rosterToday);
    const sections = rosterSyncSections(trainees, previewTraineeId, shared, oldBefore);
    if (!sections) return { json: JSON.stringify({ trainees, ...body }) };
    const isRow = (k: string) => k.startsWith('R:');
    const contentHashes = hashSections(new Map([...sections].filter(([k]) => !isRow(k))));
    const loadedIds = new Set(trainees.map((t) => t.id));
    const sectionHashes: Record<string, string> = {};
    const lastSeen: Record<string, string> = {};
    const seenSince = Date.now() - 24 * 60 * 60 * 1000;
    for (const r of rosterIndex) {
      const key = rosterKeyOf(r.id);
      if (loadedIds.has(r.id)) {
        sectionHashes[key] = rosterHashOf(r.id, rosterVersions.get(r.id) || r.version);
        if (!isRow(key)) for (const [k, h] of Object.entries(contentHashes)) if (k.startsWith('P:')) sectionHashes[k] = h;
        continue;
      }
      const claimed = rosterClaims.get(key);
      // held by the client; or its new version could not be read now, and the client keeps the one it has
      if (claimed && (claimed === rosterHashOf(r.id, r.version) || rosterRowsError)) {
        sectionHashes[key] = claimed;
        if (r.lastSeenAt && Date.parse(r.lastSeenAt) >= seenSince) lastSeen[idHash(r.id)] = r.lastSeenAt;
      }
    }
    for (const [k, h] of Object.entries(contentHashes)) if (k.startsWith('@')) sectionHashes[k] = h;
    if (rosterClaims.size > 0) {
      const changed = diffSections(sections, sectionHashes, rosterClaims);
      return {
        json: JSON.stringify({ partial: true, sectionHashes, changed, lastSeen, rosterOldBefore: oldBefore, rosterLogsFrom: rosterFrom, syncVersion, role, dbError }),
        partialSections: Object.keys(changed).length,
      };
    }
    return { json: JSON.stringify({ trainees, ...body, sectionHashes, rosterOldBefore: oldBefore, rosterLogsFrom: rosterFrom }) };
  };

  // 2. מאמן רגיל מחובר: מקבל אך ורק מתאמנים שלו או ששותפו איתו + טמפלייטים מותרים לו
  if (session.role === 'coach') {
    const liveCoach =
      state.coaches.find((c) => c.id === session.id) ||
      (await getSingleCoachFromServer(session.id));
    if (!liveCoach) {
      if ((state.readErrors || []).some((e) => e.includes('coaches'))) {
        ctx.setErrorCode('DB_UNAVAILABLE', 'Transient coaches lookup failure');
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0' } }
        );
      }
      const res = NextResponse.json(
        { error: 'חשבון המאמן מושהה' },
        { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
      return clearSessionCookie(res);
    }
    if (liveCoach.status !== 'active') {
      const res = NextResponse.json(
        { error: 'חשבון המאמן מושהה' },
        { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
      return clearSessionCookie(res);
    }

    const visibleTrainees = state.trainees
      .filter((t) => canCoachAccessTrainee(session, t))
      .map(sanitizeForRoster);

    const visibleTemplates = state.templates.filter((tpl) =>
      canCoachViewTemplate(session, tpl)
    );

    const visibleGroups = state.groups.filter((grp) =>
      canCoachManageGroup(session, grp)
    );

    const coachBuilt = buildRosterBody(visibleTrainees, {
      templates: visibleTemplates,
      groups: visibleGroups,
      coaches: [], // מאמן רגיל לעולם לא מקבל את טבלת המאמנים המלאה
      myCoachProfile: sanitizeCoachForClient(liveCoach),
      coachDirectory: buildCoachDirectory(state), // שמות בלבד לצורך שיתוף
      coachInviteCode: liveCoach.inviteCode,
      globalQuickChips: state.globalQuickChips || [],
      globalCustomFoods: state.globalCustomFoods || [],
      myCoachCustomFoods: state.coachCustomFoods?.[session.id] || [],
      coachPushSettings: sanitizeCoachPushSettingsForClient(
        state.coachPushSettings?.[session.id],
        session.id
      ),
      semanticSearchEnabled: Boolean(state.semanticSearchEnabled),
      syncVersion: preRosterStamp,
      role: 'coach',
    });
    const coachResponseBody = coachBuilt.json;
    const payloadKB = Math.round(Buffer.byteLength(coachResponseBody, 'utf8') / 1024);
    ctx.setActionName(coachBuilt.partialSections !== undefined ? 'coach_sync_partial' : 'coach_sync');
    ctx.setAiUsage({
      diag: {
        ...(coachBuilt.partialSections !== undefined ? { partialSections: coachBuilt.partialSections } : {}),
        authMs,
        loadMs,
        payloadKB,
        traineesCount: rosterIndex ? rosterIndex.length : visibleTrainees.length,
        rowsLoaded: state.trainees.length,
        hasPreviewTrainee: Boolean(previewTraineeId),
      },
    });
    return new NextResponse(coachResponseBody, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'x-spot-payload-kb': String(payloadKB),
      },
    });
  }

  // 3. מנהל ראשי (Super Admin): גישה מלאה לכל המאמנים, המתאמנים, הקבוצות והטמפלייטים
  const dbError =
    state.readErrors && state.readErrors.length > 0
      ? diagnoseSupabaseError(state.readErrors.join(' | '))
      : undefined;

  const adminSelfProfile = state.coaches.find((c) => c.id === 'coach-admin');
  const rosterTrainees = state.trainees.map(sanitizeForRoster);
  const adminBuilt = buildRosterBody(rosterTrainees, {
    templates: state.templates,
    groups: state.groups,
    coaches: state.coaches
      .filter((c) => c.id !== 'coach-admin')
      .map((c) => sanitizeCoachForClient(c)),
    myCoachProfile: adminSelfProfile
      ? sanitizeCoachForClient(adminSelfProfile)
      : undefined,
    coachDirectory: buildCoachDirectory(state),
    coachInviteCode: state.coachInviteCode,
    globalQuickChips: state.globalQuickChips || [],
    globalCustomFoods: state.globalCustomFoods || [],
    myCoachCustomFoods: state.coachCustomFoods?.['coach-admin'] || [],
    coachPushSettings: sanitizeCoachPushSettingsForClient(
      state.coachPushSettings?.[session.id],
      session.id
    ),
    appReleasePolicy: state.appReleasePolicy || {
      androidBlockedUpToVersionCode: 0,
    },
    adminShowScraperSources: Boolean(state.showScraperSourcesToAdmin),
    semanticSearchEnabled: Boolean(state.semanticSearchEnabled),
    syncVersion: preRosterStamp,
    role: 'admin',
    dbError,
  });
  const adminResponseBody = adminBuilt.json;
  const payloadKB = Math.round(Buffer.byteLength(adminResponseBody, 'utf8') / 1024);
  if (payloadKB >= 500) {
    let scheduledTrainees = 0;
    for (const tr of state.trainees) {
      if (scheduledTrainees >= 2) break;
      if (hasTraineeInlineBase64(tr)) {
        scheduleTraineeBase64OffloadToR2(tr.id, 15);
        scheduledTrainees += 1;
      }
    }
    if (
      (state.globalCustomFoods || []).some((cf) => isInlineBase64ImageUrl(cf?.imageDataUrl)) ||
      Object.values(state.coachCustomFoods || {}).some((arr) =>
        arr.some((cf) => isInlineBase64ImageUrl(cf?.imageDataUrl))
      )
    ) {
      scheduleSystemMetaCustomFoodsOffloadToR2();
    }
  }
  ctx.setActionName(adminBuilt.partialSections !== undefined ? 'admin_sync_partial' : 'admin_sync');
  ctx.setAiUsage({
    diag: {
      ...(adminBuilt.partialSections !== undefined ? { partialSections: adminBuilt.partialSections } : {}),
      authMs,
      loadMs,
      payloadKB,
      traineesCount: rosterIndex ? rosterIndex.length : rosterTrainees.length,
      rowsLoaded: state.trainees.length,
      hasPreviewTrainee: Boolean(previewTraineeId),
    },
  });
  return new NextResponse(adminResponseBody, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'x-spot-payload-kb': String(payloadKB),
    },
  });
});

declare global {
  // eslint-disable-next-line no-var
  var __spotDataIdempotencyCache:
    | Map<string, { expiresAt: number; status: number; body: Record<string, unknown> }>
    | undefined;
}

function getCachedIdempotentPostResponse(
  scopeKey: string
): NextResponse | null {
  const map = globalThis.__spotDataIdempotencyCache;
  if (!map) return null;
  const hit = map.get(scopeKey);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    map.delete(scopeKey);
    return null;
  }
  return NextResponse.json(hit.body, { status: hit.status });
}

function saveIdempotentPostResponse(
  scopeKey: string,
  status: number,
  body: Record<string, unknown>
): void {
  if (!globalThis.__spotDataIdempotencyCache) {
    globalThis.__spotDataIdempotencyCache = new Map();
  }
  const map = globalThis.__spotDataIdempotencyCache;
  if (map.size >= 400) {
    const now = Date.now();
    for (const [k, v] of Array.from(map.entries())) {
      if (v.expiresAt < now || map.size >= 380) map.delete(k);
    }
  }
  map.set(scopeKey, {
    expiresAt: Date.now() + 15 * 60 * 1000,
    status,
    body: { ...body, idempotentReplay: true },
  });
}

function hasTraineeDbIdempotencyKey(
  t: TraineeProfile,
  scopeKey: string
): boolean {
  if (!scopeKey || !Array.isArray(t.recentIdempotencyKeys)) return false;
  return t.recentIdempotencyKeys.some((entry) => entry && entry.key === scopeKey);
}

function appendTraineeDbIdempotencyKey(
  t: TraineeProfile,
  scopeKey: string,
  action: string
): { key: string; action: string; at: string }[] | undefined {
  if (!scopeKey) return t.recentIdempotencyKeys;
  const prev = Array.isArray(t.recentIdempotencyKeys)
    ? t.recentIdempotencyKeys.filter((e) => e && e.key !== scopeKey)
    : [];
  return [
    ...prev,
    { key: scopeKey, action, at: new Date().toISOString() },
  ].slice(-30);
}

async function handleDataPost(
  request: NextRequest,
  ctx: ApiTelemetryContext
): Promise<NextResponse> {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_BLOCKED', 'בקשה אינה מורשית');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }

  const auth = await authenticateActiveSession(request, { touchLastSeen: true });
  if (!auth.ok) {
    if (auth.diagUid) {
      ctx.setActor({ id: auth.diagUid, role: auth.diagRole || 'trainee' });
    }
    ctx.setErrorCode(auth.diagCode, auth.message);
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  try {
    const body = await request.json();
    const action = typeof body?.action === 'string' ? body.action : '';
    ctx.setActionName(action);
    const rawIdemKey = sanitizeText(request.headers.get('x-idempotency-key') || '', 100);
    const idemScopeKey =
      rawIdemKey &&
      (action === 'patch-day-metrics' || action === 'upsert-meal-slot')
        ? `${session.id}:${action}:${rawIdemKey}`
        : '';
    if (idemScopeKey) {
      const cached = getCachedIdempotentPostResponse(idemScopeKey);
      if (cached) return cached;
    }
    const mappedAudit = mapDataActionToAudit(action, body);
    if (mappedAudit) {
      ctx.setPendingAudit({
        category: mappedAudit.category,
        action: mappedAudit.auditAction,
        targetTraineeId: mappedAudit.targetTraineeId,
        metadata: mappedAudit.metadata,
      });
    }

    // =========================================================================
    // 0. פעולות משותפות למתאמן ולמאמן (כלי הגשה, יחידות מידה וצ'יפים מהירים עם RBAC)
    // =========================================================================
    if (action === 'manage-custom-tools-and-units') {
      const requestedId =
        session.role === 'trainee'
          ? session.id
          : String(body.traineeId || session.id);

      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }

      const target = await getSingleTraineeFromServer(requestedId);
      if (
        !target ||
        (session.role === 'trainee'
          ? target.status !== 'active'
          : !canCoachAccessTrainee(session, target))
      ) {
        return NextResponse.json({ error: 'אין הרשאה לעדכן כלים למתאמן זה' }, { status: 403 });
      }

      const nextTools =
        body.customServingTools !== undefined
          ? sanitizeServingTools(body.customServingTools)
          : target.customServingTools || [];
      const nextUnits =
        body.customFoodUnits !== undefined
          ? sanitizeCustomUnits(body.customFoodUnits)
          : target.customFoodUnits || [];

      await updateTraineeAtomic(requestedId, (prevTr) => ({
        ...prevTr,
        customServingTools: nextTools,
        customFoodUnits: nextUnits,
      }));

      return NextResponse.json({
        ok: true,
        customServingTools: nextTools,
        customFoodUnits: nextUnits,
      });
    }

    if (action === 'manage-quick-chips') {
      const scope = String(body.scope || 'user') as
        | 'user'
        | 'group'
        | 'coach-trainees'
        | 'global';
      const op = String(body.op || 'touch') as 'touch' | 'upsert' | 'delete' | 'replace';

      if (scope === 'global') {
        if (!isSuperAdmin(session)) {
          return NextResponse.json(
            { error: 'רק מנהל המערכת הראשי רשאי לנהל צ׳יפים לכלל המשתמשים' },
            { status: 403 }
          );
        }
        const state = await getServerMetaAndCoachesState();
        let nextGlobal = [...(state.globalQuickChips || [])];
        if (op === 'replace') {
          nextGlobal = sanitizeQuickChips(body.chips, 'global', 50);
        } else if (op === 'delete') {
          const chipId = String(body.chipId || '');
          nextGlobal = nextGlobal.filter((c) => c.id !== chipId);
        } else {
          const chipInput = (body.chip || {}) as Partial<QuickContextChip>;
          const label = sanitizeText(chipInput.label, 50);
          if (!label) {
            return NextResponse.json({ error: 'חסר טקסט לצ׳יפ' }, { status: 400 });
          }
          const category = ALLOWED_CHIP_CATEGORIES.has(
            chipInput.category as QuickChipCategory
          )
            ? (chipInput.category as QuickChipCategory)
            : 'prep';
          const dropdownKind =
            chipInput.dropdownKind === 'oil' ||
            chipInput.dropdownKind === 'sauce' ||
            chipInput.dropdownKind === 'portion'
              ? chipInput.dropdownKind
              : undefined;
          const existingIdx = nextGlobal.findIndex(
            (c) => c.id === chipInput.id || (c.label === label && c.category === category)
          );
          const nowIso = new Date().toISOString();
          if (existingIdx >= 0) {
            nextGlobal[existingIdx] = {
              ...nextGlobal[existingIdx],
              label,
              category,
              ...(dropdownKind ? { dropdownKind } : {}),
              lastUsedAt: nowIso,
              useCount: (nextGlobal[existingIdx].useCount || 0) + 1,
            };
          } else {
            nextGlobal.unshift({
              id: generateSecureId('gchip'),
              label,
              category,
              scope: 'global',
              createdBy: session.name,
              ...(dropdownKind ? { dropdownKind } : {}),
              lastUsedAt: nowIso,
              useCount: 1,
            });
          }
          nextGlobal = nextGlobal.slice(0, 50);
        }

        await updateServerMetaState((prev) => ({
          ...prev,
          globalQuickChips: nextGlobal,
        }));
        return NextResponse.json({ ok: true, globalQuickChips: nextGlobal });
      }

      if (scope === 'group') {
        if (session.role === 'trainee') {
          return NextResponse.json({ error: 'אין הרשאה לעדכן צ׳יפים קבוצתיים' }, { status: 403 });
        }
        const metaState = await getServerMetaAndCoachesState();
        const groupId = String(body.groupId || '');
        const grp = metaState.groups.find((g) => g.id === groupId);
        if (!grp || !canCoachManageGroup(session, grp)) {
          return NextResponse.json({ error: 'אין הרשאה לקבוצה זו' }, { status: 403 });
        }
        let nextGroupChips = [...(grp.customQuickChips || [])];
        if (op === 'replace') {
          nextGroupChips = sanitizeQuickChips(body.chips, 'group', 40, groupId);
        } else if (op === 'delete') {
          const chipId = String(body.chipId || '');
          nextGroupChips = nextGroupChips.filter((c) => c.id !== chipId);
        } else {
          const chipInput = (body.chip || {}) as Partial<QuickContextChip>;
          const label = sanitizeText(chipInput.label, 50);
          if (!label) {
            return NextResponse.json({ error: 'חסר טקסט לצ׳יפ' }, { status: 400 });
          }
          const category = ALLOWED_CHIP_CATEGORIES.has(
            chipInput.category as QuickChipCategory
          )
            ? (chipInput.category as QuickChipCategory)
            : 'prep';
          const existingIdx = nextGroupChips.findIndex(
            (c) => c.id === chipInput.id || (c.label === label && c.category === category)
          );
          const nowIso = new Date().toISOString();
          if (existingIdx >= 0) {
            nextGroupChips[existingIdx] = {
              ...nextGroupChips[existingIdx],
              label,
              category,
              lastUsedAt: nowIso,
              useCount: (nextGroupChips[existingIdx].useCount || 0) + 1,
            };
          } else {
            nextGroupChips.unshift({
              id: generateSecureId('grpchip'),
              label,
              category,
              scope: 'group',
              groupId,
              createdBy: session.name,
              lastUsedAt: nowIso,
              useCount: 1,
            });
          }
          nextGroupChips = nextGroupChips.slice(0, 40);
        }

        await updateServerMetaState((prev) => ({
          ...prev,
          groups: prev.groups.map((g) =>
            g.id === groupId ? { ...g, customQuickChips: nextGroupChips } : g
          ),
        }));
        return NextResponse.json({ ok: true, groupId, customQuickChips: nextGroupChips });
      }

      if (scope === 'coach-trainees') {
        if (session.role === 'trainee') {
          return NextResponse.json(
            { error: 'רק מאמן או מנהל רשאים לשתף תגים עם מתאמנים' },
            { status: 403 }
          );
        }
        const chipInput = (body.chip || {}) as Partial<QuickContextChip>;
        const label = sanitizeText(chipInput.label, 50);
        if (!label) {
          return NextResponse.json({ error: 'חסר טקסט לצ׳יפ' }, { status: 400 });
        }
        const category = ALLOWED_CHIP_CATEGORIES.has(
          chipInput.category as QuickChipCategory
        )
          ? (chipInput.category as QuickChipCategory)
          : 'prep';
        const dropdownKind =
          chipInput.dropdownKind === 'oil' ||
          chipInput.dropdownKind === 'sauce' ||
          chipInput.dropdownKind === 'portion'
            ? chipInput.dropdownKind
            : undefined;
        const nowIso = new Date().toISOString();

        const state = await getServerMetaAndCoachesState();
        if (state.readErrors && state.readErrors.length > 0) {
          return NextResponse.json(
            {
              error: 'מסד הנתונים עמוס כרגע — נסו שוב בעוד רגע',
              transient: true,
            },
            { status: 503 }
          );
        }
        const ownedGroups = state.groups.filter((g) => canCoachManageGroup(session, g));
        const ownedGroupIds = new Set(ownedGroups.map((g) => g.id));
        const accessibleTraineeIds = await getTraineeIdsForCoachOnServer(
          session.id,
          isSuperAdmin(session)
        );

        const upsertIntoList = (
          existingList: QuickContextChip[],
          chipScope: QuickContextChip['scope'],
          prefix: string,
          groupId?: string
        ): QuickContextChip[] => {
          const list = [...(existingList || [])];
          const idx = list.findIndex((c) => c.label === label && c.category === category);
          if (idx >= 0) {
            list[idx] = {
              ...list[idx],
              ...(dropdownKind ? { dropdownKind } : {}),
              lastUsedAt: nowIso,
              useCount: (list[idx].useCount || 0) + 1,
            };
          } else {
            list.unshift({
              id: generateSecureId(prefix),
              label,
              category,
              scope: chipScope,
              ...(groupId ? { groupId } : {}),
              createdBy: session.name,
              ...(dropdownKind ? { dropdownKind } : {}),
              lastUsedAt: nowIso,
              useCount: 1,
            });
          }
          return list.slice(0, 60);
        };

        const nextMeta = await updateServerMetaState((prev) => ({
          ...prev,
          groups: prev.groups.map((g) =>
            ownedGroupIds.has(g.id)
              ? {
                  ...g,
                  customQuickChips: upsertIntoList(
                    g.customQuickChips || [],
                    'group',
                    'grpchip',
                    g.id
                  ),
                }
              : g
          ),
        }));

        let updatedTraineesCount = 0;
        await runBatched(accessibleTraineeIds, 6, async (tid) => {
          const res = await updateTraineeAtomic(tid, (t) => {
            if (!canCoachAccessTrainee(session, t)) return t;
            updatedTraineesCount++;
            return {
              ...t,
              recentContextChips: upsertIntoList(
                t.recentContextChips || [],
                'coach',
                'cchip'
              ),
            };
          });
          void res;
        });

        return NextResponse.json({
          ok: true,
          scope: 'coach-trainees',
          updatedGroups: nextMeta.groups.filter((g) => ownedGroupIds.has(g.id)),
          updatedTraineesCount,
        });
      }

      // scope === 'user': צ'יפים מהירים פר-משתמש מסודרים לפי MRU (עדכון אטומי למתאמן בודד)
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      const targetOutcome = await getSingleTraineeOutcomeFromServer(targetId);
      if (targetOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: targetOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
          { status: 503 }
        );
      }
      const target = targetOutcome.trainee;
      if (
        !target ||
        (session.role === 'trainee'
          ? target.status !== 'active'
          : !canCoachAccessTrainee(session, target))
      ) {
        return NextResponse.json({ error: 'אין הרשאה לעדכן צ׳יפים למשתמש זה' }, { status: 403 });
      }

      const { next: updatedChipTrainee } = await updateTraineeAtomic(
        targetId,
        (prevTarget) => {
          let nextUserChips = [...(prevTarget.recentContextChips || [])];
          const nowIso = new Date().toISOString();
          if (op === 'replace') {
            nextUserChips = sanitizeQuickChips(body.chips, 'user', 60);
          } else if (op === 'delete') {
            const chipId = String(body.chipId || '');
            nextUserChips = nextUserChips.filter((c) => c.id !== chipId);
          } else {
            const chipsList = Array.isArray(body.chips)
              ? (body.chips as Partial<QuickContextChip>[])
              : body.chip
              ? [body.chip as Partial<QuickContextChip>]
              : [];
            for (const rawC of chipsList) {
              const label = sanitizeText(rawC.label, 50);
              if (!label) continue;
              const category = ALLOWED_CHIP_CATEGORIES.has(rawC.category as QuickChipCategory)
                ? (rawC.category as QuickChipCategory)
                : 'prep';
              const dropdownKind =
                rawC.dropdownKind === 'oil' ||
                rawC.dropdownKind === 'sauce' ||
                rawC.dropdownKind === 'portion'
                  ? rawC.dropdownKind
                  : undefined;
              const idx = nextUserChips.findIndex(
                (c) => c.label === label && c.category === category
              );
              if (idx >= 0) {
                nextUserChips[idx] = {
                  ...nextUserChips[idx],
                  ...(dropdownKind ? { dropdownKind } : {}),
                  lastUsedAt: nowIso,
                  useCount: (nextUserChips[idx].useCount || 0) + 1,
                };
              } else {
                nextUserChips.unshift({
                  id: generateSecureId('uchip'),
                  label,
                  category,
                  scope: 'user',
                  createdBy: session.name,
                  ...(dropdownKind ? { dropdownKind } : {}),
                  lastUsedAt: nowIso,
                  useCount: 1,
                });
              }
            }
            nextUserChips = nextUserChips
              .sort((a, b) => (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''))
              .slice(0, 60);
          }
          return { ...prevTarget, recentContextChips: nextUserChips };
        }
      );

      return NextResponse.json({
        ok: true,
        recentContextChips: updatedChipTrainee?.recentContextChips || [],
      });
    }

    if (action === 'trainee-manage-saved-meals') {
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      const targetOutcome = await getSingleTraineeOutcomeFromServer(targetId);
      if (targetOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: targetOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
          { status: 503 }
        );
      }
      const targetTrainee = targetOutcome.trainee;
      if (
        !targetTrainee ||
        (session.role === 'trainee'
          ? targetTrainee.status !== 'active'
          : !canCoachAccessTrainee(session, targetTrainee))
      ) {
        return NextResponse.json({ error: 'אין הרשאה לניהול ארוחות מתאמן זה' }, { status: 403 });
      }

      const op = String(body.op || 'upsert') as
        | 'upsert'
        | 'toggle-pin'
        | 'toggle-favorite'
        | 'increment-use'
        | 'ask-question'
        | 'delete';
      const presetId = sanitizeText(body.presetId, 60);

      if (op === 'ask-question' && !sanitizeText(body.question, 400)) {
        return NextResponse.json({ error: 'נא להזין שאלה למאמן' }, { status: 400 });
      }

      if (
        op !== 'delete' &&
        op !== 'toggle-pin' &&
        op !== 'toggle-favorite' &&
        op !== 'increment-use' &&
        op !== 'ask-question'
      ) {
        const rawPreset = (body.preset || {}) as Partial<SavedMealPreset>;
        const existingCheck = rawPreset.id
          ? (targetTrainee.savedMeals || []).find((m) => m.id === rawPreset.id)
          : undefined;
        if (!buildSanitizedSavedPreset(rawPreset, existingCheck)) {
          return NextResponse.json(
            { error: 'שם הארוחה או רכיבי המנה חסרים' },
            { status: 400 }
          );
        }
      }

      let presetNotFound = false;
      let savedMealsFull = false;
      let upsertedPresetId = '';
      const { next: updatedSavedTrainee } = await updateTraineeAtomic(
        targetId,
        (prevTr) => {
          presetNotFound = false; // reset per CAS attempt
          savedMealsFull = false;
          upsertedPresetId = '';
          const currentMeals = [...(prevTr.savedMeals || [])];
          let nextMeals = [...currentMeals];

          if (op === 'delete') {
            if (!presetId || !currentMeals.some((m) => m.id === presetId)) {
              presetNotFound = true;
              return prevTr;
            }
            nextMeals = currentMeals.filter((m) => m.id !== presetId);
          } else if (op === 'toggle-pin' || op === 'toggle-favorite' || op === 'increment-use') {
            if (!presetId || !currentMeals.some((m) => m.id === presetId)) {
              presetNotFound = true;
              return prevTr;
            }
            const nowIso = new Date().toISOString();
            nextMeals = currentMeals.map((m) => {
              if (m.id !== presetId) return m;
              if (op === 'toggle-pin') {
                return { ...m, isPinned: !m.isPinned, updatedAt: nowIso };
              }
              if (op === 'toggle-favorite') {
                return { ...m, isFavorite: !m.isFavorite, updatedAt: nowIso };
              }
              return {
                ...m,
                useCount: (m.useCount || 0) + 1,
                lastUsedAt: nowIso,
                updatedAt: nowIso,
              };
            });
          } else if (op === 'ask-question') {
            if (!presetId || !currentMeals.some((m) => m.id === presetId)) {
              presetNotFound = true;
              return prevTr;
            }
            const question = sanitizeText(body.question, 1200);
            const nowIso = new Date().toISOString();
            nextMeals = currentMeals.map((m) => {
              if (m.id !== presetId) return m;
              const mat = materializeLegacyPresetChatOnWrite(m, prevTr);
              const qMsg = {
                id: generateSecureId('chatm'),
                senderId: prevTr.id,
                senderName: prevTr.name || 'מתאמן',
                senderRole: 'trainee' as const,
                text: question,
                createdAt: nowIso,
              };
              return {
                ...m,
                updatedAt: nowIso,
                chat: question ? [...mat.chat, qMsg].slice(-200) : mat.chat,
                chatReadState: {
                  ...(mat.chatReadState || {}),
                  traineeLastReadAt: nowIso,
                },
                coachQuestion: {
                  id: m.coachQuestion?.id || generateSecureId('q'),
                  question: question.slice(0, 400),
                  askedAt: nowIso,
                  status: 'pending',
                },
              };
            });
          } else {
            const rawPreset = (body.preset || {}) as Partial<SavedMealPreset>;
            const existing = rawPreset.id
              ? currentMeals.find((m) => m.id === rawPreset.id)
              : undefined;
            const sanitized = buildSanitizedSavedPreset(rawPreset, existing);
            if (!sanitized) return prevTr;
            upsertedPresetId = sanitized.id;
            if (existing) {
              nextMeals = currentMeals.map((m) => (m.id === existing.id ? sanitized : m));
            } else if (currentMeals.length >= MAX_SAVED_MEALS) {
              // was `.slice(0, 120)`: the 121st saved meal silently deleted the oldest one
              savedMealsFull = true;
              return prevTr;
            } else {
              nextMeals = [sanitized, ...currentMeals];
            }
          }

          return { ...prevTr, savedMeals: nextMeals };
        }
      );

      if (presetNotFound) {
        return NextResponse.json(
          { error: 'הארוחה השמורה לא נמצאה' },
          { status: 404 }
        );
      }
      if (savedMealsFull) {
        return NextResponse.json(
          { error: `אפשר לשמור עד ${MAX_SAVED_MEALS} ארוחות. מחק ארוחה שמורה שכבר לא בשימוש ונסה שוב.`, code: 'SAVED_MEALS_FULL' },
          { status: 409 }
        );
      }

      if (body.compact && presetId) {
        const updatedPreset = (updatedSavedTrainee?.savedMeals || []).find(
          (m) => m.id === presetId
        );
        return NextResponse.json({
          ok: true,
          compact: true,
          presetId,
          updatedPreset,
        });
      }

      // FOT: a client that asks for it gets only the saved meal that changed, not the whole list (up to
      // MAX_SAVED_MEALS presets with all their items). Older clients do not send the flag and keep the full list.
      if (body.compactSaved === true && updatedSavedTrainee) {
        if (op === 'delete') {
          return NextResponse.json({ ok: true, compactSaved: true, deletedPresetId: presetId });
        }
        const upsertedPreset = upsertedPresetId
          ? (updatedSavedTrainee.savedMeals || []).find((m) => m.id === upsertedPresetId)
          : undefined;
        if (upsertedPreset) {
          return NextResponse.json({ ok: true, compactSaved: true, upsertedPreset });
        }
      }

      return NextResponse.json({
        ok: true,
        savedMeals: updatedSavedTrainee?.savedMeals || [],
      });
    }

    if (action === 'ack-ai-jobs') {
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      const targetOutcome = await getSingleTraineeOutcomeFromServer(targetId);
      if (targetOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: targetOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
          { status: 503 }
        );
      }
      const targetTrainee = targetOutcome.trainee;
      if (
        !targetTrainee ||
        (session.role === 'trainee'
          ? targetTrainee.status !== 'active'
          : !canCoachAccessTrainee(session, targetTrainee))
      ) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }

      const jobId = body.jobId ? sanitizeText(body.jobId, 60) : '';
      const clearAllFinished = Boolean(body.clearAllFinished);
      const cancelProcessing = Boolean(body.cancelProcessing);
      const nowIso = new Date().toISOString();

      const { next: updatedTarget } = await updateTraineeAtomic(targetId, (t) => {
        let matchedExisting = false;
        const baseNormalized = normalizePendingAiJobs(t.pendingAiJobs).jobs;
        let nextJobs = baseNormalized
          .map((j) => {
            if (jobId && j.id === jobId) {
              matchedExisting = true;
              if (cancelProcessing || j.status === 'processing') {
                return {
                  ...j,
                  status: 'failed' as const,
                  completedAt: j.completedAt || nowIso,
                  stageText: 'בוטל ע"י המשתמש',
                  errorMsg: 'בוטל ע"י המשתמש',
                  acknowledged: true,
                };
              }
              return null;
            }
            if (clearAllFinished && j.status !== 'processing' && j.status !== 'awaiting_clarification') {
              return null;
            }
            return j;
          })
          .filter((j): j is NonNullable<typeof j> => Boolean(j));

        if (jobId && cancelProcessing && !matchedExisting) {
          nextJobs = [
            {
              id: jobId,
              targetTraineeId: targetId,
              date: getTodayIso(),
              mealSlotId: '',
              mealSlotName: '',
              mode: 'photo' as const,
              status: 'failed' as const,
              startedAt: nowIso,
              completedAt: nowIso,
              stageText: 'בוטל ע"י המשתמש',
              errorMsg: 'בוטל ע"י המשתמש',
              acknowledged: true,
            },
            ...nextJobs,
          ].slice(0, 12);
        }
        return { ...t, pendingAiJobs: nextJobs };
      });

      return NextResponse.json({
        ok: true,
        pendingAiJobs: sanitizeTraineeForClient(updatedTarget || targetTrainee).pendingAiJobs,
      });
    }

    // סימון צפייה של המתאמן עצמו בלבד בהתראות/באדג'ים של עריכות מאמן (אסור למאמן/מנהל!)
    if (action === 'mark-coach-meal-edits-read') {
      if (session.role !== 'trainee') {
        return NextResponse.json(
          { error: 'סימון קריאת עריכות מאמן מתבצע אך ורק מצד המתאמן עצמו' },
          { status: 403 }
        );
      }
      const mode = String(body.mode || 'badges') as 'alert-visit' | 'banner' | 'badges';
      const alertId = body.alertId ? sanitizeText(body.alertId, 80) : '';
      const dateKey = body.date ? sanitizeText(body.date, 20) : '';
      const mealSlotId = body.mealSlotId ? sanitizeText(body.mealSlotId, 60) : '';

      const { next: updated } = await updateTraineeAtomic(session.id, (t) => {
        if (t.status !== 'active') return null;

        if (mode === 'alert-visit') {
          let changed = false;
          const alerts = (t.coachMealAlerts || []).map((a) => {
            if (a.dismissed) return a;
            if (a.shownOnJournalVisit) {
              changed = true;
              return { ...a, dismissed: true };
            }
            changed = true;
            return { ...a, shownOnJournalVisit: true };
          });
          return changed ? { ...t, coachMealAlerts: alerts } : null;
        }

        if (mode === 'banner') {
          let changed = false;
          const alerts = (t.coachMealAlerts || []).map((a) => {
            const match =
              !alertId ||
              a.id === alertId ||
              (dateKey && mealSlotId && a.date === dateKey && a.mealSlotId === mealSlotId);
            if (match && (!a.dismissed || !a.shownOnJournalVisit)) {
              changed = true;
              return { ...a, dismissed: true, shownOnJournalVisit: true };
            }
            return a;
          });
          let nextLogs = t.logs;
          if (dateKey && mealSlotId && t.logs[dateKey]?.meals?.[mealSlotId]) {
            const targetMeal = t.logs[dateKey].meals[mealSlotId];
            if (targetMeal.coachEditState?.unreadBanner) {
              changed = true;
              nextLogs = {
                ...t.logs,
                [dateKey]: {
                  ...t.logs[dateKey],
                  meals: {
                    ...t.logs[dateKey].meals,
                    [mealSlotId]: {
                      ...targetMeal,
                      coachEditState: {
                        ...targetMeal.coachEditState,
                        unreadBanner: false,
                      },
                    },
                  },
                },
              };
            }
          }
          return changed ? { ...t, coachMealAlerts: alerts, logs: nextLogs } : null;
        }

        if (mode === 'badges' && dateKey && mealSlotId && t.logs[dateKey]?.meals?.[mealSlotId]) {
          // Removals seen now stop counting as unseen for agents too (restore cards stay).
          const clearedMeal = markCoachMealEditsSeen(t.logs[dateKey].meals[mealSlotId], new Date().toISOString());
          const alerts = (t.coachMealAlerts || []).map((a) =>
            a.date === dateKey && a.mealSlotId === mealSlotId
              ? { ...a, dismissed: true, shownOnJournalVisit: true }
              : a
          );
          return {
            ...t,
            coachMealAlerts: alerts,
            logs: {
              ...t.logs,
              [dateKey]: {
                ...t.logs[dateKey],
                meals: {
                  ...t.logs[dateKey].meals,
                  [mealSlotId]: clearedMeal,
                },
              },
            },
          };
        }

        return null;
      });

      return NextResponse.json({
        ok: true,
        noop: !updated,
        mode,
        coachMealAlerts: updated?.coachMealAlerts,
        updatedMeal:
          updated && dateKey && mealSlotId
            ? // no history tab is open here: the lite copy is what the next sync would send anyway
              updated.logs?.[dateKey]?.meals?.[mealSlotId] && liteMeal(updated.logs[dateKey].meals[mealSlotId])
            : undefined,
      });
    }

    if (action === 'mark-notifications-read') {
      if (session.role !== 'trainee') {
        return NextResponse.json(
          { error: 'סימון קריאת התראות מתבצע אך ורק מצד המתאמן עצמו' },
          { status: 403 }
        );
      }

      const targetPushIds = Array.isArray(body.pushHistoryIds)
        ? new Set(body.pushHistoryIds.map((id: unknown) => sanitizeText(id, 80)).filter(Boolean))
        : null;
      const targetChatKeys = Array.isArray(body.chatKeys)
        ? new Set(body.chatKeys.map((k: unknown) => sanitizeText(k, 120)).filter(Boolean))
        : null;
      const targetAlertIds = Array.isArray(body.alertIds)
        ? new Set(body.alertIds.map((id: unknown) => sanitizeText(id, 80)).filter(Boolean))
        : null;
      const targetMealEdits = Array.isArray(body.mealEdits)
        ? new Set(
            body.mealEdits
              .map((m: unknown) => {
                if (!m || typeof m !== 'object') return '';
                const rec = m as Record<string, unknown>;
                const d = sanitizeText(rec.date, 20);
                const s = sanitizeText(rec.mealSlotId, 60);
                return d && s ? `${d}:${s}` : '';
              })
              .filter(Boolean)
          )
        : null;
      const isScoped = Boolean(targetPushIds || targetChatKeys || targetAlertIds || targetMealEdits);
      const includeChats = body.includeChats !== false && (!isScoped || Boolean(targetChatKeys));

      let updatedChatsCount = 0;
      let updatedPushCount = 0;
      let updatedAlertsCount = 0;
      const nowIso = new Date().toISOString();

      await updateTraineeAtomic(session.id, (t) => {
        if (t.status !== 'active') return null;
        updatedChatsCount = 0;
        updatedPushCount = 0;
        updatedAlertsCount = 0;

        let changed = false;

        const nextPushHistory = Array.isArray(t.pushHistory)
          ? t.pushHistory.map((entry) => {
              if (!entry || entry.readAt) return entry;
              if (isScoped) {
                const matchesId = Boolean(targetPushIds && targetPushIds.has(entry.id));
                const matchesChat = Boolean(
                  targetChatKeys &&
                    ((entry.sourceChatKey && targetChatKeys.has(entry.sourceChatKey)) ||
                      (entry.presetId && targetChatKeys.has(`preset:${entry.presetId}`)) ||
                      (entry.targetDate &&
                        entry.targetMealSlotId &&
                        targetChatKeys.has(`meal:${entry.targetDate}:${entry.targetMealSlotId}`)))
                );
                const matchesAlert = Boolean(
                  targetAlertIds && entry.sourceAlertId && targetAlertIds.has(entry.sourceAlertId)
                );
                if (!matchesId && !matchesChat && !matchesAlert) return entry;
              }
              changed = true;
              updatedPushCount += 1;
              return { ...entry, readAt: nowIso };
            })
          : t.pushHistory;

        const nextAlerts = Array.isArray(t.coachMealAlerts)
          ? t.coachMealAlerts.map((a) => {
              if (!a || (a.dismissed && a.shownOnJournalVisit)) return a;
              if (isScoped) {
                const matchesAlert = Boolean(targetAlertIds && targetAlertIds.has(a.id));
                const matchesEdit = Boolean(
                  targetMealEdits && targetMealEdits.has(`${a.date}:${a.mealSlotId}`)
                );
                if (!matchesAlert && !matchesEdit) return a;
              }
              changed = true;
              updatedAlertsCount += 1;
              return { ...a, dismissed: true, shownOnJournalVisit: true };
            })
          : t.coachMealAlerts;

        let nextLogs = t.logs;
        if (t.logs && (!isScoped || includeChats || Boolean(targetMealEdits))) {
          for (const [dKey, dVal] of Object.entries(t.logs)) {
            if (!dVal?.meals) continue;
            let dayChanged = false;
            const nextMeals = { ...dVal.meals };
            for (const [slotId, meal] of Object.entries(dVal.meals)) {
              if (!meal) continue;
              let nextMeal = meal;
              let mealChanged = false;
              const matchesEdit = !isScoped || Boolean(targetMealEdits?.has(`${dKey}:${slotId}`));
              const matchesChat =
                includeChats &&
                (!isScoped || Boolean(targetChatKeys?.has(`meal:${dKey}:${slotId}`)));
              if (matchesEdit && meal.coachEditState?.unreadBanner) {
                mealChanged = true;
                nextMeal = {
                  ...nextMeal,
                  coachEditState: {
                    ...meal.coachEditState,
                    unreadBanner: false,
                  },
                };
              }
              if (matchesChat) {
                const summary = getMealChatSummary(meal, { date: dKey, trainee: t });
                if (summary && summary.unreadForTrainee > 0) {
                  const mat = materializeLegacyMealChatOnWrite(meal, {
                    date: dKey,
                    trainee: t,
                  });
                  const lastIso =
                    mat.chat.length > 0 ? mat.chat[mat.chat.length - 1].createdAt : undefined;
                  const readCutoff =
                    lastIso && lastIso > nowIso ? lastIso : nowIso;
                  nextMeal = {
                    ...nextMeal,
                    chat: mat.chat,
                    chatReadState: {
                      ...(mat.chatReadState || {}),
                      traineeLastReadAt: readCutoff,
                    },
                  };
                  mealChanged = true;
                  updatedChatsCount += 1;
                }
              }
              if (mealChanged) {
                dayChanged = true;
                nextMeals[slotId] = nextMeal;
              }
            }
            if (dayChanged) {
              changed = true;
              if (nextLogs === t.logs) nextLogs = { ...t.logs };
              nextLogs[dKey] = { ...dVal, meals: nextMeals };
            }
          }
        }

        let nextSavedMeals = t.savedMeals;
        if (includeChats && Array.isArray(t.savedMeals)) {
          let savedChanged = false;
          const mappedSaved = t.savedMeals.map((preset) => {
            if (!preset) return preset;
            if (isScoped && !targetChatKeys?.has(`preset:${preset.id}`)) return preset;
            const summary = getPresetChatSummary(preset, t);
            if (!summary || summary.unreadForTrainee <= 0) return preset;
            const mat = materializeLegacyPresetChatOnWrite(preset, t);
            const lastIso =
              mat.chat.length > 0 ? mat.chat[mat.chat.length - 1].createdAt : undefined;
            const readCutoff = lastIso && lastIso > nowIso ? lastIso : nowIso;
            savedChanged = true;
            updatedChatsCount += 1;
            return {
              ...preset,
              chat: mat.chat,
              chatReadState: {
                ...(mat.chatReadState || {}),
                traineeLastReadAt: readCutoff,
              },
            };
          });
          if (savedChanged) {
            changed = true;
            nextSavedMeals = mappedSaved;
          }
        }

        const nextAgentTokens =
          body.agentGuideVersion !== undefined ? markAgentGuideSeen(t.agentTokens, body.agentGuideVersion) : t.agentTokens;
        if (nextAgentTokens !== t.agentTokens) changed = true;

        if (!changed) return null;
        return {
          ...t,
          ...(nextAgentTokens ? { agentTokens: nextAgentTokens } : {}),
          pushHistory: nextPushHistory,
          coachMealAlerts: nextAlerts,
          logs: nextLogs,
          savedMeals: nextSavedMeals,
        };
      });

      return NextResponse.json({
        ok: true,
        readAt: nowIso,
        updatedChatsCount,
        updatedPushCount,
        updatedAlertsCount,
      });
    }

    // שחזור פריט שנמחק ע"י מאמן מתוך היסטוריית הארוחה
    if (action === 'restore-coach-deleted-item') {
      if (session.role !== 'trainee') {
        return NextResponse.json({ error: 'פעולה זמינה למתאמן בלבד' }, { status: 403 });
      }
      const dateKey = sanitizeText(body.date, 20);
      const mealSlotId = sanitizeText(body.mealSlotId, 60);
      const noticeId = body.noticeId ? sanitizeText(body.noticeId, 80) : '';
      const historyEventId = body.historyEventId
        ? sanitizeText(body.historyEventId, 80)
        : '';
      const itemId = body.itemId ? sanitizeText(body.itemId, 80) : '';

      if (!dateKey || !mealSlotId) {
        return NextResponse.json({ error: 'חסר תאריך או ארוחה' }, { status: 400 });
      }

      const selfOutcome = await getSingleTraineeOutcomeFromServer(session.id);
      if (selfOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: selfOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
          { status: 503 }
        );
      }
      if (!selfOutcome.trainee || selfOutcome.trainee.status !== 'active') {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date().toLocaleTimeString('he-IL', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jerusalem',
      });

      let notFoundForRestore = false;
      /** the item is already in the meal inside a dish (it was grouped, not deleted): restoring would count it twice */
      let alreadyInDish = '';
      let alreadyInDishSplit = false;
      let alreadyInMeal = false;
      const { next: updated } = await updateTraineeAtomic(session.id, (t) => {
        // The updater re-runs after a CAS conflict: a flag left from an earlier attempt would answer for a state that
        // was not written (e.g. 409 "already in a dish" after the retry did restore the item).
        notFoundForRestore = false;
        alreadyInDish = '';
        alreadyInDishSplit = false;
        alreadyInMeal = false;
        if (t.status !== 'active') return null;
        const dayLog = t.logs[dateKey];
        const meal = dayLog?.meals?.[mealSlotId];
        if (!dayLog || !meal) {
          notFoundForRestore = true;
          return t;
        }

        let restoredItem: LoggedFoodItem | undefined;
        let nextNotices = meal.pendingCoachDeletedItems || [];
        let removedByCoach = false;

        if (noticeId) {
          const found = nextNotices.find((n) => n.id === noticeId);
          if (found) {
            restoredItem = found.item;
            removedByCoach = true;
            nextNotices = nextNotices.filter((n) => n.id !== noticeId);
          }
        }
        if (!restoredItem && historyEventId) {
          const hEv = (meal.history || []).find((h) => h.id === historyEventId);
          const ch = hEv?.itemChanges?.find(
            (c) =>
              c.changeKind === 'removed' &&
              c.removedItem &&
              (!itemId || c.itemId === itemId)
          );
          if (ch?.removedItem) {
            restoredItem = ch.removedItem;
            removedByCoach = hEv?.actorRole !== 'trainee';
            nextNotices = nextNotices.filter((n) => n.item.id !== ch.itemId);
          }
        }
        if (!restoredItem && itemId) {
          const found = nextNotices.find((n) => n.item.id === itemId);
          if (found) {
            restoredItem = found.item;
            removedByCoach = true;
            nextNotices = nextNotices.filter((n) => n.id !== found.id);
          }
        }
        if (!restoredItem) {
          notFoundForRestore = true;
          return t;
        }
        const restoredId = restoredItem.id;
        if ((meal.items || []).some((x) => x.id === restoredId)) {
          // Restored already (a second tap, another device): adding it again would count it twice.
          alreadyInMeal = true;
          const rest = nextNotices.filter((n) => n.item.id !== restoredId);
          return {
            ...t,
            logs: {
              ...t.logs,
              [dateKey]: {
                ...dayLog,
                meals: { ...dayLog.meals, [mealSlotId]: { ...meal, pendingCoachDeletedItems: rest.length > 0 ? rest : undefined } },
              },
            },
          };
        }
        const restoredCompIds = new Set((restoredItem.components || []).map((c) => c.id));
        // still in the meal: the item inside a dish (grouped), or the parts of a split dish as top-level items
        const ownerDish =
          (meal.items || []).find((x) => (x.components || []).some((c) => c.id === restoredId)) ||
          (meal.items || []).find((x) => restoredCompIds.has(x.id) || (x.components || []).some((c) => restoredCompIds.has(c.id)));
        if (ownerDish) {
          // Notices written before grouping was told apart from deleting can point at such an item: drop the stale
          // notice, add nothing.
          alreadyInDish = restoredCompIds.has(ownerDish.id) ? restoredItem.name || 'מנה' : ownerDish.name || 'מנה';
          alreadyInDishSplit = restoredCompIds.size > 0;
          return {
            ...t,
            logs: {
              ...t.logs,
              [dateKey]: {
                ...dayLog,
                meals: {
                  ...dayLog.meals,
                  [mealSlotId]: {
                    ...meal,
                    pendingCoachDeletedItems: nextNotices.length > 0 ? nextNotices : undefined,
                    updatedAt: nowTime,
                  },
                },
              },
            },
          };
        }

        const cleanRestored: LoggedFoodItem = stripTransientCoachBadges([restoredItem])[0];
        const nextItems = [...(meal.items || []), cleanRestored];
        const histRes = appendMealHistoryEntry(meal, nextItems, {
          timestamp: nowIso,
          kind: 'restore_deleted',
          actorId: session.id,
          actorName: t.name,
          actorRole: 'trainee',
          deviceId: sanitizeDeviceId((body as { deviceId?: unknown }).deviceId),
          summary: `${removedByCoach ? 'שחזור פריט שנמחק ע"י מאמן' : 'שחזור פריט שהוסר'}: ${cleanRestored.name}`,
        });

        return {
          ...t,
          logs: {
            ...t.logs,
            [dateKey]: {
              ...dayLog,
              meals: {
                ...dayLog.meals,
                [mealSlotId]: {
                  ...meal,
                  items: nextItems,
                  pendingCoachDeletedItems:
                    nextNotices.length > 0 ? nextNotices : undefined,
                  history: histRes.history,
                  updatedAt: nowTime,
                },
              },
            },
          },
        };
      });

      if (notFoundForRestore || !updated) {
        return NextResponse.json(
          { error: 'הפריט שנמחק לא נמצא בהיסטוריית הארוחה' },
          { status: 404 }
        );
      }
      if (alreadyInMeal) {
        return NextResponse.json(
          {
            error: 'הפריט כבר בארוחה',
            code: 'ITEM_ALREADY_IN_MEAL',
            traineeId: updated.id,
            date: dateKey,
            mealSlotId,
            meal: updated.logs?.[dateKey]?.meals?.[mealSlotId] ?? null,
          },
          { status: 409 }
        );
      }
      if (alreadyInDish) {
        return NextResponse.json(
          {
            error: alreadyInDishSplit
              ? `המנה "${alreadyInDish}" לא נמחקה: המרכיבים שלה כבר בארוחה. לא שוחזרה כדי שלא תיספר פעמיים.`
              : `הפריט לא נמחק: הוא כבר בארוחה, בתוך המנה "${alreadyInDish}". לא שוחזר כדי שלא ייספר פעמיים.`,
            code: 'ITEM_ALREADY_IN_MEAL',
            traineeId: updated.id,
            date: dateKey,
            mealSlotId,
            meal: updated.logs?.[dateKey]?.meals?.[mealSlotId] ?? null,
          },
          { status: 409 }
        );
      }

      // Only the changed meal goes back (the client patches it in): the whole trainee used to be returned and then
      // downloaded again by the client, which is real Fast Origin Transfer for a one-meal change.
      return NextResponse.json({
        ok: true,
        traineeId: updated.id,
        date: dateKey,
        mealSlotId,
        meal: updated.logs?.[dateKey]?.meals?.[mealSlotId] ?? null,
      });
    }

    // שדרוג 1: החזרת ארוחה למצב קודם (Rollback מתוך ההיסטוריה הכללית)
    if (action === 'rollback-meal-history') {
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      const dateKey = sanitizeText(body.date, 20);
      const mealSlotId = sanitizeText(body.mealSlotId, 60);
      const historyEntryId = sanitizeText(body.historyEntryId, 80);
      if (!targetId || !dateKey || !mealSlotId || !historyEntryId) {
        return NextResponse.json({ error: 'חסרים פרמטרים לשחזור' }, { status: 400 });
      }
      const existingOutcome = await getSingleTraineeOutcomeFromServer(targetId);
      if (existingOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: existingOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
          { status: 503 }
        );
      }
      const existingCheck = existingOutcome.trainee;
      if (!existingCheck) {
        return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 });
      }
      if (
        session.role === 'trainee'
          ? existingCheck.id !== session.id || existingCheck.status !== 'active'
          : !canCoachAccessTrainee(session, existingCheck)
      ) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      if (session.role === 'trainee') {
        const rollbackDenied = traineeDateWriteError(existingCheck, dateKey, getTodayIso());
        if (rollbackDenied) {
          return NextResponse.json({ error: rollbackDenied }, { status: 403 });
        }
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date().toLocaleTimeString('he-IL', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jerusalem',
      });

      let notFoundSnapshot = false;
      const { next: updated } = await updateTraineeAtomic(targetId, (t) => {
        notFoundSnapshot = false; // the updater re-runs after a CAS conflict
        const dayLog = t.logs[dateKey];
        const meal = dayLog?.meals?.[mealSlotId];
        if (!dayLog || !meal) {
          notFoundSnapshot = true;
          return t;
        }
        const targetEv = (meal.history || []).find((h) => h.id === historyEntryId);
        if (!targetEv || !Array.isArray(targetEv.itemsSnapshot)) {
          notFoundSnapshot = true;
          return t;
        }

        const restoredState = mealStateAt(meal, targetEv);
        const restoredItems = restoredState.items || [];
        const histRes = appendMealHistoryEntry(meal, restoredItems, {
          timestamp: nowIso,
          kind: 'rollback_snapshot',
          actorId: session.id,
          actorName: session.role === 'trainee' ? t.name : session.name,
          actorRole: session.role,
          deviceId: sanitizeDeviceId((body as { deviceId?: unknown }).deviceId),
          prevMealTime: meal.mealTime,
          nextMealTime: restoredState.mealTime,
          summary:
            session.role === 'trainee'
              ? `הוחזר למצב מ-${historyDateTime(targetEv)}`
              : `המאמן ${session.name} החזיר את הארוחה למצב מ-${historyDateTime(targetEv)}`,
        });

        let updatedMeal: LoggedMealEntry = {
          ...meal,
          ...restoredState,
          history: histRes.history,
          updatedAt: nowTime,
        };
        if (session.role !== 'trainee') {
          const cDiff = applyCoachDiffToMeal({
            prevMeal: meal,
            nextMeal: updatedMeal,
            coachId: session.id,
            coachName: session.name,
            nowIso,
            // keep the rollback event instead of replacing it with a second coach_edit event
            presetHistory: histRes.history,
          });
          updatedMeal = cDiff.meal;
        }
        return {
          ...t,
          logs: {
            ...t.logs,
            [dateKey]: {
              ...dayLog,
              meals: {
                ...dayLog.meals,
                [mealSlotId]: updatedMeal,
              },
            },
          },
        };
      });

      if (notFoundSnapshot || !updated) {
        return NextResponse.json(
          { error: 'גרסת השחזור המבוקשת לא נמצאה בהיסטוריה' },
          { status: 404 }
        );
      }

      return NextResponse.json({
        ok: true,
        traineeId: updated.id,
        date: dateKey,
        mealSlotId,
        meal: updated.logs?.[dateKey]?.meals?.[mealSlotId] ?? null,
      });
    }

    // 0b. מוטציה דקה למדדי יום בודד (מים/סוג יום/שינה/אימון/אירובי/משקל יום) — ~150B במקום כל היומן
    if (action === 'patch-day-metrics') {
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      const dateKey = sanitizeText(body.date, 20);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
        return NextResponse.json({ error: 'תאריך לא תקין' }, { status: 400 });
      }
      const rawPatch =
        body.patch && typeof body.patch === 'object'
          ? (body.patch as Record<string, unknown>)
          : null;
      if (!rawPatch) {
        return NextResponse.json({ error: 'חסרים נתוני עדכון ליום' }, { status: 400 });
      }
      // what the client held before the edit: water is applied as a change, cardio sessions are merged
      const patchBase =
        body.base && typeof body.base === 'object' ? (body.base as Record<string, unknown>) : {};

      if (session.role === 'trainee') {
        const selfOutcome = await getSingleTraineeOutcomeFromServer(session.id);
        if (selfOutcome.dbUnavailable) {
          return NextResponse.json(
            { error: selfOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
            { status: 503 }
          );
        }
        if (!selfOutcome.trainee || selfOutcome.trainee.status !== 'active') {
          return NextResponse.json({ error: 'חשבון אינו פעיל' }, { status: 403 });
        }
        const dateDenied = traineeDateWriteError(selfOutcome.trainee, dateKey, getTodayIso());
        if (dateDenied) {
          return NextResponse.json({ error: dateDenied }, { status: 403 });
        }
      } else {
        const access = await requireAccessibleTraineeForCoach(session, targetId);
        if (!access.ok) return access.response;
      }

      let blockedRejected = false;
      let policyError = '';
      let weightLocked = false;
      let replayedByDbIdem = false;

      const { prev: prevSnap, next: nextSnap } = await updateTraineeAtomic(
        targetId,
        (t) => {
          blockedRejected = false;
          policyError = '';
          weightLocked = false;
          replayedByDbIdem = false;
          if (idemScopeKey && hasTraineeDbIdempotencyKey(t, idemScopeKey)) {
            replayedByDbIdem = true;
            return t;
          }
          if (session.role === 'trainee') {
            policyError = traineeDateWriteError(t, dateKey, getTodayIso()) || '';
            if (policyError) {
              blockedRejected = true;
              return t;
            }
          }
          const curDay: DailyLog = t.logs?.[dateKey] || {
          date: dateKey,
          dayType: 'workout',
          waterCups: 0,
          waterGoal: 12,
          weightKg: t.currentWeight,
          meals: {},
        };
        const nextDay: DailyLog = { ...curDay };

        if (session.role === 'trainee') {
          // Coach schedule and workout list: the UI hides what is closed, the server refuses it too.
          // A closed weigh-in day: the weight field is IGNORED (stored value kept), the rest of the patch still applies.
          // The client fills weightKg into every new day it creates (from its own, possibly stale or unrounded,
          // currentWeight), so refusing the whole patch would lose a plain water tap; the UI hides the weight input there.
          if ('weightKg' in rawPatch && traineeWeightWriteError(t, dateKey)) {
            weightLocked = true;
          }
          const rawWlType = (rawPatch.workoutLog as Record<string, unknown> | null | undefined)?.workoutType;
          if (!policyError && rawWlType) {
            policyError = traineeWorkoutTypeError(t, sanitizeText(rawWlType, 60), curDay.workoutLog?.workoutType) || '';
          }
          if (policyError) {
            blockedRejected = true;
            return t;
          }
        }

        if (rawPatch.dayType === 'workout' || rawPatch.dayType === 'rest') {
          nextDay.dayType = rawPatch.dayType;
        }
        // Observation days belong to the coach (observationDates / coach-manage-observation-days): a trainee setting the
        // flag on a day would hide it from the stats (or lift the logging lock). No trainee screen sends it.
        if (typeof rawPatch.isObservationDay === 'boolean' && session.role !== 'trainee') {
          nextDay.isObservationDay = rawPatch.isObservationDay;
        }
        if ('waterCups' in rawPatch && rawPatch.waterCups !== null) {
          // 2 decimals: the trainee can log free amounts in ml (ml / 250 per cup)
          const incomingCups =
            Math.round(
              sanitizeNumber(rawPatch.waterCups, 0, 50, curDay.waterCups || 0) * 100
            ) / 100;
          nextDay.waterCups = mergeCounter(curDay.waterCups, incomingCups, patchBase.waterCups, 0, 50);
        }
        // The daily water goal is not a trainee setting either (no trainee screen edits it).
        if ('waterGoal' in rawPatch && rawPatch.waterGoal !== null && session.role !== 'trainee') {
          nextDay.waterGoal = Math.round(
            sanitizeNumber(rawPatch.waterGoal, 4, 30, curDay.waterGoal || 12)
          );
        }
        if ('weightKg' in rawPatch && !weightLocked) {
          if (rawPatch.weightKg === null || rawPatch.weightKg === undefined) {
            delete nextDay.weightKg;
          } else {
            nextDay.weightKg =
              Math.round(
                sanitizeNumber(rawPatch.weightKg, 25, 300, curDay.weightKg || t.currentWeight) *
                  10
              ) / 10;
          }
        }
        if ('sleepHours' in rawPatch) {
          if (rawPatch.sleepHours === null || rawPatch.sleepHours === undefined) {
            delete nextDay.sleepHours;
          } else {
            nextDay.sleepHours =
              Math.round(sanitizeNumber(rawPatch.sleepHours, 0, 24, 0) * 10) / 10;
          }
        }
        // Steps: device readings go to deviceSteps*, the coach override (non-trainee roles only) to stepsOverride,
        // and `steps` is recomputed from both. Trainees cannot enter manual steps or touch the override.
        {
          const stepsDay = applyStepsPatch(nextDay, rawPatch, {
            role: session.role,
            actorId: session.id,
            nowIso: new Date().toISOString(),
          });
          if (stepsDay) {
            for (const k of STEPS_FIELDS) delete (nextDay as Partial<DailyLog>)[k];
            Object.assign(nextDay, stepsDay);
          }
        }
        if ('workoutLog' in rawPatch) {
          const rawWl = rawPatch.workoutLog as Record<string, unknown> | null;
          if (!rawWl || typeof rawWl !== 'object') {
            delete nextDay.workoutLog;
          } else {
            nextDay.workoutLog = stampWorkoutLog(t, curDay.workoutLog, {
              completed: Boolean(rawWl.completed),
              ...(rawWl.workoutType
                ? { workoutType: sanitizeText(rawWl.workoutType, 60) }
                : {}),
              ...(Number(rawWl.durationMinutes) > 0
                ? {
                    durationMinutes: Math.round(
                      sanitizeNumber(rawWl.durationMinutes, 1, 600, 45)
                    ),
                  }
                : {}),
              ...(rawWl.note ? { note: sanitizeText(rawWl.note, 240) } : {}),
            });
          }
        }
        if ('cardioLog' in rawPatch) {
          const rawCl = rawPatch.cardioLog as Record<string, unknown> | null;
          if (!rawCl || typeof rawCl !== 'object') {
            delete nextDay.cardioLog;
          } else if ('sessions' in rawCl) {
            // Current format: sessions[] is the source of truth; completed / mode /
            // durationMinutes are derived here and never trusted from the client.
            nextDay.cardioLog = buildCardioLog(
              mergeCardioSessions(curDay, rawCl.sessions, readBaseSigs(patchBase.cardio))
            );
          } else {
            // Legacy single-entry format (stale PWA clients still sending the old shape).
            const existingSessions = Array.isArray(curDay.cardioLog?.sessions)
              ? getCardioSessions(curDay.cardioLog)
              : [];
            if (existingSessions.length > 0) {
              // The day already has sessions that a stale client cannot see: never wipe them.
              // A "completed" tap adds one session; an "un-complete" tap is ignored.
              const added = rawCl.completed
                ? legacyEntryToSession(rawCl, `lg${Date.now().toString(36)}`)
                : null;
              nextDay.cardioLog = buildCardioLog(added ? [...existingSessions, added] : existingSessions);
            } else
            nextDay.cardioLog = {
              completed: Boolean(rawCl.completed),
              ...(rawCl.mode === 'walk' || rawCl.mode === 'run'
                ? { mode: rawCl.mode }
                : {}),
              ...(rawCl.label ? { label: sanitizeText(rawCl.label, 60) } : {}),
              ...(Number(rawCl.durationMinutes) > 0
                ? {
                    durationMinutes: Math.round(
                      sanitizeNumber(rawCl.durationMinutes, 1, 600, 30)
                    ),
                  }
                : {}),
            };
          }
        }

        const updated: TraineeProfile = {
          ...t,
          logs: {
            ...(t.logs || {}),
            [dateKey]: nextDay,
          },
          ...(idemScopeKey
            ? {
                recentIdempotencyKeys: appendTraineeDbIdempotencyKey(
                  t,
                  idemScopeKey,
                  'patch-day-metrics'
                ),
              }
            : {}),
        };
        return updated;
      });

      if (replayedByDbIdem) {
        const replayBody = {
          ok: true,
          idempotentReplay: true,
          date: dateKey,
          dayLog: nextSnap?.logs?.[dateKey],
        };
        if (idemScopeKey) saveIdempotentPostResponse(idemScopeKey, 200, replayBody);
        return NextResponse.json(replayBody);
      }

      if (blockedRejected) {
        return NextResponse.json(
          { error: policyError || 'תאריך זה נחסם לעריכה ע"י המאמן' },
          { status: 403 }
        );
      }

      if (session.role === 'trainee' && prevSnap && nextSnap) {
        const events = detectTraineeActivityEvents(prevSnap, nextSnap);
        if (events.length > 0) {
          const notifyTask = enqueueCoachAlerts({
            source: 'app',
            trainee: nextSnap,
            events,
            origin: request.nextUrl.origin,
          }).catch(() => {});
          try {
            waitUntil(notifyTask);
          } catch {
            // ignore outside Vercel
          }
        }
      }

      const dayOkBody = {
        ok: true,
        date: dateKey,
        dayLog: nextSnap?.logs?.[dateKey],
      };
      if (idemScopeKey) saveIdempotentPostResponse(idemScopeKey, 200, dayOkBody);
      return NextResponse.json(dayOkBody);
    }

    // 0c. מוטציה דקה לארוחה בודדת בתאריך בודד — חוסכת שליחה חוזרת של כל הימים והארוחות האחרות
    if (action === 'upsert-meal-slot') {
      const targetId =
        session.role === 'trainee' ? session.id : String(body.traineeId || '');
      if (session.role === 'trainee' && body.traineeId && body.traineeId !== session.id) {
        return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
      }
      const dateKey = sanitizeText(body.date, 20);
      const mealSlotId = sanitizeText(body.mealSlotId, 60);
      const rawMeal = body.meal as LoggedMealEntry | undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !mealSlotId || !rawMeal || !Array.isArray(rawMeal.items)) {
        return NextResponse.json({ error: 'חסרים פרטי ארוחה תקינים לשמירה' }, { status: 400 });
      }

      if (session.role === 'trainee') {
        const selfOutcome = await getSingleTraineeOutcomeFromServer(session.id);
        if (selfOutcome.dbUnavailable) {
          return NextResponse.json(
            { error: selfOutcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
            { status: 503 }
          );
        }
        if (!selfOutcome.trainee || selfOutcome.trainee.status !== 'active') {
          return NextResponse.json({ error: 'חשבון אינו פעיל' }, { status: 403 });
        }
        const dateDenied = traineeDateWriteError(selfOutcome.trainee, dateKey, getTodayIso());
        if (dateDenied) {
          return NextResponse.json({ error: dateDenied }, { status: 403 });
        }
      } else {
        const access = await requireAccessibleTraineeForCoach(session, targetId);
        if (!access.ok) return access.response;
      }

      let blockedRejected = false;
      let policyError = '';
      let replayedByDbIdem = false;
      let editConflict: { code: MealConflictCode; eventId: string } | null = null;
      let conflictDetail: ConflictServerDetail | null = null;
      let discardRecorded = false;
      // "take their version": nothing is saved except a history event that keeps the caller's version
      const discardConflictingEdit =
        (body as { discardConflictingEdit?: unknown }).discardConflictingEdit === true;
      // Sent by the client: the newest event of the OTHER side it had seen for this meal (opt-in marker too).
      const knownCoachEventId = (body as { baseCoachEventId?: unknown }).baseCoachEventId;
      const knownTraineeEventId = (body as { baseTraineeEventId?: unknown }).baseTraineeEventId;
      const knownOtherStaffEventId = (body as { baseOtherStaffEventId?: unknown }).baseOtherStaffEventId;
      // the sending install, and the newest edit of the same user's OTHER install it had seen (see staleness below)
      const clientDeviceId = sanitizeDeviceId((body as { deviceId?: unknown }).deviceId);
      const knownOwnDeviceEventId = (body as { baseOwnDeviceEventId?: unknown }).baseOwnDeviceEventId;
      const overrideConcurrentEdit =
        (body as { overrideConcurrentEdit?: unknown }).overrideConcurrentEdit === true ||
        (body as { overrideCoachEdit?: unknown }).overrideCoachEdit === true;

      const { prev: prevSnap, next: nextSnap } = await updateTraineeAtomic(
        targetId,
        (t) => {
          blockedRejected = false;
          policyError = '';
          replayedByDbIdem = false;
          editConflict = null;
          if (idemScopeKey && hasTraineeDbIdempotencyKey(t, idemScopeKey)) {
            replayedByDbIdem = true;
            return t;
          }
          if (session.role === 'trainee') {
            policyError = traineeDateWriteError(t, dateKey, getTodayIso()) || '';
            if (policyError) {
              blockedRejected = true;
              return t;
            }
          }
          const storedMeal = t.logs?.[dateKey]?.meals?.[mealSlotId];
          if (
            session.role === 'trainee' &&
            !storedMeal &&
            Object.keys(t.logs?.[dateKey]?.meals || {}).length >= MAX_MEALS_PER_DAY
          ) {
            policyError = 'יותר מדי ארוחות ביום אחד';
            blockedRejected = true;
            return t;
          }
          const conflictNowIso = new Date().toISOString();
          const conflictActor = {
            id: session.id,
            name: session.role === 'trainee' ? t.name : session.name,
            role: session.role,
          };
          discardRecorded = false;

          // The caller chose the OTHER side's version: keep the stored meal exactly as it is and only record the
          // caller's own version in the history, so it can still be restored.
          if (discardConflictingEdit) {
            const ev = buildConflictHistoryEvent({
              kind: 'conflict_discard',
              nowIso: conflictNowIso,
              actor: conflictActor,
              discardedItems: clampLoggedItems(rawMeal.items),
              discardedMealTime: rawMeal.mealTime,
            });
            const day: DailyLog = t.logs?.[dateKey] || {
              date: dateKey,
              dayType: 'workout',
              waterCups: 0,
              waterGoal: 12,
              weightKg: t.currentWeight,
              meals: {},
            };
            // The other side may have removed the meal meanwhile: it then stays empty (their version) and only
            // carries the user's version in its history, so nothing is lost and nothing is "saved" against the choice.
            const meal: LoggedMealEntry = storedMeal ?? ({ mealSlotId, items: [], updatedAt: '' } as LoggedMealEntry);
            // the very same version set aside again right after itself (a retry without the idempotency key) adds nothing
            const lastEv = meal.history?.[0];
            const sameAsLast =
              lastEv?.kind === 'conflict_discard' &&
              lastEv.actorId === conflictActor.id &&
              JSON.stringify(toLiteItems(lastEv.itemsSnapshot)) === JSON.stringify(toLiteItems(ev.itemsSnapshot)) &&
              (lastEv.mealTimeSnapshot ?? '') === (ev.mealTimeSnapshot ?? '');
            discardRecorded = true;
            return {
              ...t,
              logs: {
                ...t.logs,
                [dateKey]: {
                  ...day,
                  meals: { ...(day.meals || {}), [mealSlotId]: sameAsLast
                      ? meal
                      : withConflictEvent(meal, ev, {
                          photoUrls: filterTraineePhotoUrls(
                            resolveMealPhotos(rawMeal),
                            new Set([...resolveMealPhotos(meal), ...Object.values(meal.photoStore || {})])
                          ),
                          photoNote: rawMeal.photoNote,
                        }),
                  },
                },
              },
              ...(idemScopeKey
                ? { recentIdempotencyKeys: appendTraineeDbIdempotencyKey(t, idemScopeKey, 'upsert-meal-slot') }
                : {}),
            };
          }

          // Someone else changed this meal after the client last saw it: refuse (with the details the user needs to
          // choose) instead of silently overwriting it, unless the user explicitly chose to keep their own version.
          const storedHistory = storedMeal?.history;
          const staleCode: MealConflictCode | null =
            session.role === 'trainee'
              ? isStaleAgainstCoachEdit(storedHistory, knownCoachEventId, rawMeal.history)
                ? 'MEAL_EDITED_BY_COACH'
                : null
              : isStaleAgainstTraineeEdit(storedHistory, knownTraineeEventId, rawMeal.history)
              ? 'MEAL_EDITED_BY_TRAINEE'
              : isStaleAgainstOtherStaffEdit(storedHistory, knownOtherStaffEventId, rawMeal.history, session.id)
              ? 'MEAL_EDITED_BY_OTHER_COACH'
              : null;
          // checked last: an edit by the other side is the more important thing to tell
          const ownDeviceStale =
            !staleCode &&
            isStaleAgainstOwnOtherDevice(storedHistory, knownOwnDeviceEventId, rawMeal.history, session.id, clientDeviceId);
          const effectiveStaleCode: MealConflictCode | null = staleCode || (ownDeviceStale ? 'MEAL_EDITED_ON_OTHER_DEVICE' : null);
          if (effectiveStaleCode && !overrideConcurrentEdit) {
            editConflict = {
              code: effectiveStaleCode,
              eventId:
                effectiveStaleCode === 'MEAL_EDITED_BY_COACH'
                  ? newestNonTraineeEventId(storedHistory)
                  : effectiveStaleCode === 'MEAL_EDITED_BY_TRAINEE'
                  ? newestTraineeEventId(storedHistory)
                  : effectiveStaleCode === 'MEAL_EDITED_ON_OTHER_DEVICE'
                  ? newestOwnOtherDeviceEventId(storedHistory, session.id, clientDeviceId)
                  : newestOtherStaffEventId(storedHistory, session.id),
            };
            conflictDetail = buildServerConflictDetail(
              storedMeal,
              rawMeal.history,
              effectiveStaleCode === 'MEAL_EDITED_BY_COACH'
                ? 'trainee'
                : effectiveStaleCode === 'MEAL_EDITED_BY_TRAINEE'
                ? 'coach'
                : effectiveStaleCode === 'MEAL_EDITED_ON_OTHER_DEVICE'
                ? 'own_device'
                : 'staff',
              session.id,
              clientDeviceId
            );
            return t;
          }
          // keep-mine: the version that gets replaced stays in the history as a restorable snapshot
          const overriddenMeal = effectiveStaleCode && overrideConcurrentEdit ? storedMeal : undefined;
          const withOverrideEvent = (u: TraineeProfile): TraineeProfile => {
            const day = u.logs?.[dateKey];
            const m = day?.meals?.[mealSlotId];
            if (!overriddenMeal || !day || !m) return u;
            const ev = buildConflictHistoryEvent({
              kind: 'conflict_override',
              nowIso: conflictNowIso,
              actor: conflictActor,
              discardedItems: overriddenMeal.items || [],
              discardedMealTime: overriddenMeal.mealTime,
            });
            return {
              ...u,
              logs: { ...u.logs, [dateKey]: { ...day, meals: { ...day.meals, [mealSlotId]: withConflictEvent(m, ev, { photoUrls: resolveMealPhotos(overriddenMeal), photoNote: overriddenMeal.photoNote }) } } },
            };
          };
          const curDay: DailyLog = t.logs?.[dateKey] || {
          date: dateKey,
          dayType: 'workout',
          waterCups: 0,
          waterGoal: 12,
          weightKg: t.currentWeight,
          meals: {},
        };
        const {
          chat: _dropUpsertChat,
          chatReadState: _dropUpsertRead,
          chatSummary: _dropUpsertSummary,
          ...cleanRawMeal
        } = rawMeal;
        const incomingMeal: LoggedMealEntry = {
          ...cleanRawMeal,
          mealSlotId,
        };

        if (session.role === 'trainee') {
          const candidateLogs: Record<string, DailyLog> = {
            ...(t.logs || {}),
            [dateKey]: {
              ...curDay,
              meals: {
                ...(curDay.meals || {}),
                [mealSlotId]: incomingMeal,
              },
            },
          };
          const historyAware = recordTraineeMealDiffsToHistory(
            t.logs || {},
            candidateLogs,
            session.id,
            t.name,
            clientDeviceId
          );
          const updated: TraineeProfile = {
            ...t,
            logs: historyAware,
            ...(idemScopeKey
              ? {
                  recentIdempotencyKeys: appendTraineeDbIdempotencyKey(
                    t,
                    idemScopeKey,
                    'upsert-meal-slot'
                  ),
                }
              : {}),
          };
          return withOverrideEvent(updated);
        }

        const nowIso = new Date().toISOString();
        const prevMeal = curDay.meals?.[mealSlotId];
        const slotName = resolveTraineeMealSlotLabel(t, mealSlotId, {
          date: dateKey,
          dayType: curDay.dayType,
        });
        const diffRes = applyCoachDiffToMeal({
          prevMeal,
          nextMeal: incomingMeal,
          coachId: session.id,
          coachName: session.name,
          nowIso,
          slotName,
          deviceId: clientDeviceId,
        });
        const newAlerts = diffRes.changed
          ? [
              {
                id: `calert-${Date.now().toString(36)}-${mealSlotId.slice(0, 8)}`,
                coachId: session.id,
                coachName: session.name,
                date: dateKey,
                mealSlotId,
                mealSlotName: slotName,
                summaryText:
                  diffRes.meal.coachEditState?.summaryText ||
                  `המאמן ${session.name} ערך את ${slotName}`,
                editedAt: nowIso,
                shownOnJournalVisit: false,
                dismissed: false,
              },
              ...(t.coachMealAlerts || []).filter(
                (old) => !(old.date === dateKey && old.mealSlotId === mealSlotId)
              ),
            ].slice(0, 15)
          : t.coachMealAlerts;

        const updated: TraineeProfile = {
          ...t,
          coachMealAlerts: newAlerts,
          logs: {
            ...(t.logs || {}),
            [dateKey]: {
              ...curDay,
              meals: {
                ...(curDay.meals || {}),
                [mealSlotId]: diffRes.meal,
              },
            },
          },
          ...(idemScopeKey
            ? {
                recentIdempotencyKeys: appendTraineeDbIdempotencyKey(
                  t,
                  idemScopeKey,
                  'upsert-meal-slot'
                ),
              }
            : {}),
        };
        return withOverrideEvent(updated);
      });

      if (replayedByDbIdem) {
        const slotReplayBody = {
          ok: true,
          idempotentReplay: true,
          date: dateKey,
          mealSlotId,
        };
        if (idemScopeKey) saveIdempotentPostResponse(idemScopeKey, 200, slotReplayBody);
        return NextResponse.json(slotReplayBody);
      }

      if (blockedRejected) {
        return NextResponse.json(
          { error: policyError || 'תאריך זה נחסם לעריכה ע"י המאמן' },
          { status: 403 }
        );
      }

      const conflict = editConflict as { code: MealConflictCode; eventId: string } | null;
      if (conflict) {
        const byCoach = conflict.code === 'MEAL_EDITED_BY_COACH';
        const errorByCode: Record<MealConflictCode, string> = {
          MEAL_EDITED_BY_COACH:
            'המאמן ערך את הארוחה (או הוסיף משוב) לפני שהשינוי שלך נשמר — הארוחה עודכנה לגרסת המאמן',
          MEAL_EDITED_BY_TRAINEE: 'המתאמן עדכן את הארוחה לפני שהשינוי שלך נשמר — הארוחה עודכנה לגרסת המתאמן',
          MEAL_EDITED_BY_OTHER_COACH: 'מאמן אחר ערך את הארוחה לפני שהשינוי שלך נשמר — הארוחה עודכנה לגרסתו',
          MEAL_EDITED_ON_OTHER_DEVICE:
            'הארוחה עודכנה ממכשיר אחר שלך (או דרך סוכן) לפני שהשינוי שלך נשמר — הארוחה עודכנה לגרסה ההיא',
        };
        ctx.setErrorCode(conflict.code, errorByCode[conflict.code]);
        return NextResponse.json(
          {
            error: errorByCode[conflict.code],
            code: conflict.code,
            conflict: true,
            date: dateKey,
            mealSlotId,
            conflictEventId: conflict.eventId,
            detail: conflictDetail,
            ...(byCoach ? { coachEventId: conflict.eventId } : {}), // field name of earlier client builds
          },
          { status: 412 }
        );
      }

      if (discardRecorded) {
        return NextResponse.json({ ok: true, discarded: true, date: dateKey, mealSlotId });
      }

      if (prevSnap && nextSnap) {
        if (session.role === 'trainee') {
          const events = detectTraineeActivityEvents(prevSnap, nextSnap);
          if (events.length > 0) {
            const notifyTask = enqueueCoachAlerts({
            source: 'app',
              trainee: nextSnap,
              events,
              origin: request.nextUrl.origin,
            }).catch(() => {});
            try {
              waitUntil(notifyTask);
            } catch {
              // ignore
            }
          }
        } else {
          const mealChanges = detectCoachChangedLoggedMeals(
            prevSnap,
            nextSnap.logs
          );
          if (mealChanges.length > 0) {
            const primary = mealChanges[0];
            const title = `המאמן ${session.name} עדכן את ${primary.mealSlotName} ✨`;
            const pushTask = dispatchCoachMealChangePushes([
              {
                trainee: nextSnap,
                coachName: session.name,
                title,
                body: primary.summaryText,
                screen: 'meal',
                mealSlotId: primary.mealSlotId,
                date: primary.date,
                origin: request.nextUrl.origin,
              },
            ]);
            try {
              waitUntil(pushTask);
            } catch {
              // ignore
            }
          }
        }
      }

      const slotOkBody = { ok: true, date: dateKey, mealSlotId };
      if (idemScopeKey) saveIdempotentPostResponse(idemScopeKey, 200, slotOkBody);
      return NextResponse.json(slotOkBody);
    }

    // =========================================================================
    // 1. פעולת מתאמן: עדכון יומן הארוחות, ספריית הארוחות השמורות והמשקל של עצמו בלבד
    // =========================================================================
    if (session.role === 'trainee') {
      const liveOutcome = await getSingleTraineeOutcomeFromServer(session.id);
      if (liveOutcome.dbUnavailable) {
        ctx.setErrorCode('DB_UNAVAILABLE', liveOutcome.dbError || 'Supabase error');
        return NextResponse.json(
          {
            error: 'תקלה זמנית בחיבור למסד הנתונים — הנתונים שלך שמורים ואפשר לנסות שוב בעוד רגע',
            transient: true,
          },
          { status: 503 }
        );
      }
      const liveTrainee = liveOutcome.trainee;
      if (!liveTrainee || liveTrainee.status !== 'active') {
        const res = NextResponse.json(
          { error: 'החשבון אינו פעיל' },
          { status: 403 }
        );
        return clearSessionCookie(res);
      }

      const traineeInput = body.trainee as TraineeProfile | undefined;
      if (
        action !== 'trainee-self-update' ||
        !traineeInput ||
        traineeInput.id !== session.id
      ) {
        return NextResponse.json(
          { error: 'אין הרשאה לבצע פעולה זו' },
          { status: 403 }
        );
      }

      let prevTraineeSnapshot = null as TraineeProfile | null;
      let nextTraineeSnapshot = null as TraineeProfile | null;

      await updateTraineeAtomic(session.id, (existing) => {
        prevTraineeSnapshot = existing;
        // what this device saw before the edit (lists, days): keeps what another device saved meanwhile
        const ti = applyFullSaveBases(existing, traineeInput, (body as { bases?: unknown }).bases);
        const todayBlocked = (existing.blockedDates || []).includes(getTodayIso());
        const mergedLogs = stampWorkoutTypeIds(
          existing,
          existing.logs,
          revertDisallowedTraineeLogChanges(
            existing,
            mergeLogsPreservingPendingAi(existing, ti.logs, true),
            getTodayIso()
          )
        );
        // meals this client never touched but holds in an older version must not overwrite the other side's edit
        const staleGuard = reconcileIncomingLogs(existing.logs, mergedLogs || {});
        const historyAwareLogs = appendOverrideEvents(
          recordTraineeMealDiffsToHistory(existing.logs || {}, staleGuard.logs, session.id, existing.name, sanitizeDeviceId((body as { deviceId?: unknown }).deviceId)),
          staleGuard.overridden,
          { id: session.id, name: existing.name, role: 'trainee' },
          new Date().toISOString()
        );
        const updated: TraineeProfile = {
          ...existing,
          name: sanitizeText(ti.name, 80) || existing.name,
          // not sent = not changed by this save (the onboarding fallback is only for a goal sent empty)
          goal:
            ti.goal === undefined
              ? existing.goal
              : typeof ti.goal === 'string' && sanitizeText(ti.goal, 120)
              ? sanitizeText(ti.goal, 120)
              : ti.onboarding?.goal && sanitizeText(ti.onboarding.goal, 120)
              ? sanitizeText(ti.onboarding.goal, 120)
              : existing.goal,
          // not sent = not changed by this save (a stale copy must not move the weight back)
          currentWeight:
            todayBlocked || ti.currentWeight === undefined
              ? existing.currentWeight
              : sanitizeNumber(ti.currentWeight, 30, 300, existing.currentWeight),
          targetWeight: sanitizeNumber(
            ti.targetWeight,
            30,
            300,
            existing.targetWeight
          ),
          weightHistory:
            !todayBlocked && Array.isArray(ti.weightHistory)
              ? sortIsoWeighIns(
                  guardWeightHistory(existing, existing.weightHistory, sanitizeWeightHistory(ti.weightHistory.slice(-400)), getTodayIso())
                ).slice(-60)
              : existing.weightHistory,
          measurementsHistory:
            !todayBlocked && Array.isArray(ti.measurementsHistory)
              ? guardMeasurementsHistory(existing, existing.measurementsHistory, sanitizeMeasurementsHistory(ti.measurementsHistory.slice(-60)), getTodayIso())
              : existing.measurementsHistory,
          weeklyCheckIns: Array.isArray(ti.weeklyCheckIns)
            ? guardWeeklyCheckIns(existing, existing.weeklyCheckIns, sanitizeWeeklyCheckIns(ti.weeklyCheckIns.slice(-52)), getTodayIso())
            : existing.weeklyCheckIns,
          onboarding: sanitizeTraineeOnboarding(ti.onboarding, existing.onboarding),
          favoriteFoodIds: Array.isArray(ti.favoriteFoodIds)
            ? Array.from(new Set(ti.favoriteFoodIds.map((x: unknown) => sanitizeText(x, 120)).filter(Boolean))).slice(0, 50)
            : existing.favoriteFoodIds,
          mealCardShortcuts:
            ti.mealCardShortcuts !== undefined
              ? sanitizeMealShortcuts(ti.mealCardShortcuts)
              : existing.mealCardShortcuts,
          savedMeals: sanitizeIncomingSavedMeals(
            existing.savedMeals,
            ti.savedMeals
          ),
          customServingTools: Array.isArray(ti.customServingTools)
            ? sanitizeServingTools(ti.customServingTools)
            : existing.customServingTools,
          customFoodUnits: Array.isArray(ti.customFoodUnits)
            ? sanitizeCustomUnits(ti.customFoodUnits)
            : existing.customFoodUnits,
          recentContextChips: Array.isArray(ti.recentContextChips)
            ? sanitizeQuickChips(ti.recentContextChips, 'user', 60)
            : existing.recentContextChips,
          recentLabelProducts: Array.isArray(ti.recentLabelProducts)
            ? Array.from(
                new Set([
                  ...ti.recentLabelProducts
                    .map((s) => sanitizeText(s, 70))
                    .filter(Boolean),
                  ...(existing.recentLabelProducts || []),
                ])
              ).slice(0, 40)
            : existing.recentLabelProducts,
          logs: historyAwareLogs,
        };
        nextTraineeSnapshot = updated;
        return updated;
      });

      if (prevTraineeSnapshot && nextTraineeSnapshot) {
        const events = detectTraineeActivityEvents(
          prevTraineeSnapshot,
          nextTraineeSnapshot
        );
        if (events.length > 0) {
          const notifyTask = enqueueCoachAlerts({
            source: 'app',
            trainee: nextTraineeSnapshot,
            events,
            origin: request.nextUrl.origin,
          }).catch((err) =>
            console.error('Coach activity notification error:', err)
          );
          try {
            waitUntil(notifyTask);
          } catch {
            // בסביבת Dev מקומית waitUntil אינו פעיל
          }
        }
      }

      return NextResponse.json({ ok: true });
    }

    // =========================================================================
    // 2. פעולות מאמן ומנהל ראשי (אכיפת הרשאות פרטנית לכל אובייקט - BOLA/BFLA)
    // =========================================================================
    const state = await getServerMetaAndCoachesState();
    if (state.readErrors && state.readErrors.length > 0) {
      return NextResponse.json(
        {
          error: 'מסד הנתונים עמוס או מתאושש כרגע, נסו שוב בעוד רגע',
          transient: true,
        },
        { status: 503 }
      );
    }

    // השלמת Onboarding למאמן (פרופיל, ברירות מחדל לימי תשקיף, טמפלייטים וקבוצות התחלתיות)
    if (action === 'coach-complete-onboarding') {
      const name = sanitizeText(body.name, 80);
      const phone = sanitizeText(body.phone, 30);
      const newPassword =
        typeof body.newPassword === 'string' ? body.newPassword.trim() : '';
      if (newPassword && newPassword.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: PASSWORD_TOO_SHORT_MESSAGE_HE },
          { status: 400 }
        );
      }
      const onboarding = body.onboarding;
      const starterTemplates = Array.isArray(body.starterTemplates)
        ? (body.starterTemplates as unknown[])
        : [];
      const starterGroupNames = Array.isArray(body.starterGroupNames)
        ? (body.starterGroupNames as string[])
        : [];

      const stampedTemplates: NutritionTemplate[] = [];
      for (const rawTpl of starterTemplates.slice(0, 10)) {
        if (!rawTpl || typeof rawTpl !== 'object') continue;
        const freshId = generateSecureId('tpl');
        const sanitized = sanitizeNutritionTemplate(
          { ...(rawTpl as Record<string, unknown>), id: freshId },
          {
            requireName: true,
            requireValidId: true,
            forcedOwnerCoachId: session.id,
          }
        );
        if (sanitized.ok) {
          stampedTemplates.push(sanitized.template);
        }
      }

      const palette = ['#d67d09', '#38bdf8', '#ff5e7e', '#ffb800', '#22c55e'];
      const cleanedGroupNames = starterGroupNames
        .map((gName) => sanitizeText(gName, 50))
        .filter(Boolean);

      const rawOnboarding = onboarding as CoachOnboardingData | undefined;
      const sanitizedOnboarding: CoachOnboardingData | undefined = rawOnboarding
        ? {
            ...rawOnboarding,
            defaultObservationDays: Math.max(
              0,
              Math.min(90, Math.round(Number(rawOnboarding.defaultObservationDays) || 0))
            ),
            defaultCountObservationInStats: Boolean(
              rawOnboarding.defaultCountObservationInStats
            ),
            defaultTolerancePercent: Math.max(
              1,
              Math.min(30, Math.round(Number(rawOnboarding.defaultTolerancePercent) || 10))
            ),
            defaultWaterGoal: Math.max(
              4,
              Math.min(30, Math.round(Number(rawOnboarding.defaultWaterGoal) || 12))
            ),
            defaultActivePastDays: Math.max(
              0,
              Math.min(
                365,
                Math.round(Number(rawOnboarding.defaultActivePastDays ?? 1) || 0)
              )
            ),
            defaultActiveFutureDays: Math.max(
              0,
              Math.min(
                180,
                Math.round(Number(rawOnboarding.defaultActiveFutureDays ?? 0) || 0)
              )
            ),
            defaultLimitPast: rawOnboarding.defaultLimitPast === true,
            defaultRestrictNonObsOnObsDays: Boolean(
              rawOnboarding.defaultRestrictNonObsOnObsDays
            ),
            defaultFavoriteFoodIds: Array.isArray(rawOnboarding.defaultFavoriteFoodIds)
              ? rawOnboarding.defaultFavoriteFoodIds
                  .map((id) => sanitizeText(id, 80))
                  .filter(Boolean)
                  .slice(0, 50)
              : [],
          }
        : undefined;

      let returnedTemplates: NutritionTemplate[] = [];
      let returnedGroups: TraineeGroup[] = [];
      let updatedCoachProfile: CoachProfile | undefined;

      await updateServerMetaState((prev) => {
        const hasCoachEntry = prev.coaches.some((c) => c.id === session.id);
        const updatedCoaches = hasCoachEntry
          ? prev.coaches.map((c) => {
              if (c.id !== session.id) return c;
              return {
                ...c,
                name: name || c.name,
                phone: phone || c.phone,
                password: newPassword ? hashPassword(newPassword) : c.password,
                onboarding: sanitizedOnboarding || c.onboarding,
              };
            })
          : session.id === 'coach-admin'
          ? [
              ...prev.coaches,
              {
                id: 'coach-admin',
                email: prev.coachEmail,
                name: name || session.name || 'מנהל ראשי',
                avatar: (name || 'מ').charAt(0),
                phone: phone || '',
                inviteCode: prev.coachInviteCode,
                status: 'active' as const,
                onboarding: sanitizedOnboarding,
              },
            ]
          : prev.coaches;

        const newGroups: TraineeGroup[] = cleanedGroupNames
          .filter(
            (gName) =>
              !prev.groups.some(
                (existingG) =>
                  existingG.name === gName &&
                  (existingG.ownerCoachId === session.id ||
                    existingG.ownerCoachId === 'coach-admin')
              )
          )
          .map((gName, idx) => ({
            id: generateSecureId('grp'),
            name: gName,
            color: palette[idx % palette.length],
            ownerCoachId: session.id,
          }));

        const usedIds = new Set(prev.templates.map((t) => t.id));
        const existingNamesForCoach = new Set(
          prev.templates
            .filter((t) => (t.ownerCoachId || 'coach-admin') === session.id)
            .map((t) => t.name.trim().toLowerCase())
            .filter(Boolean)
        );
        const dedupedStarterTemplates = stampedTemplates
          .filter((tpl) => {
            const key = tpl.name.trim().toLowerCase();
            if (!key || existingNamesForCoach.has(key)) return false;
            existingNamesForCoach.add(key);
            return true;
          })
          .map((tpl) => {
            if (!usedIds.has(tpl.id)) {
              usedIds.add(tpl.id);
              return tpl;
            }
            const freshId = generateSecureId('tpl');
            usedIds.add(freshId);
            return { ...tpl, id: freshId };
          });

        returnedTemplates = [...prev.templates, ...dedupedStarterTemplates].filter((tpl) =>
          canCoachViewTemplate(session, tpl)
        );
        returnedGroups = [...prev.groups, ...newGroups].filter((grp) =>
          canCoachManageGroup(session, grp)
        );
        updatedCoachProfile = updatedCoaches.find((c) => c.id === session.id);

        return {
          ...prev,
          coaches: updatedCoaches,
          templates: [...prev.templates, ...dedupedStarterTemplates],
          groups: [...prev.groups, ...newGroups],
        };
      });

      return NextResponse.json({
        ok: true,
        templates: returnedTemplates,
        groups: returnedGroups,
        ...(updatedCoachProfile
          ? { myCoachProfile: sanitizeCoachForClient(updatedCoachProfile) }
          : {}),
      });
    }

    // ניהול פיצול יום אימון/מנוחה (enableWorkoutRestSplit) והערות מאמן/למידת AI למתאמן
    if (action === 'coach-update-ai-notes-and-split') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה לערוך הגדרות מתאמן זה',
      });
      if (!access.ok) return access.response;

      const rawOverrides =
        body.onboardingOverrides && typeof body.onboardingOverrides === 'object'
          ? (body.onboardingOverrides as Record<string, unknown>)
          : null;
      const initializeRestFromWorkout = Boolean(body.initializeRestFromWorkout);
      let restInitialized = false;
      const sanitizeArrayField = (val: unknown, fallback: string[]) =>
        Array.isArray(val)
          ? val.map((x) => sanitizeText(x, 80)).filter(Boolean).slice(0, 20)
          : fallback;

      const splitToday = israelTodayKey();
      let splitNotice: PlanChangeNotice | null = null;
      const { next: updated } = await updateTraineeAtomic(traineeId, (target) => {
        restInitialized = false;
        splitNotice = null;
        const enableWorkoutRestSplit =
          typeof body.enableWorkoutRestSplit === 'boolean'
            ? body.enableWorkoutRestSplit
            : target.enableWorkoutRestSplit;

        const coachAiNotes =
          typeof body.coachAiNotes === 'string'
            ? sanitizeText(body.coachAiNotes, 500)
            : target.coachAiNotes;

        const aiLearnedPreferences = Array.isArray(body.aiLearnedPreferences)
          ? body.aiLearnedPreferences
              .map((p: unknown) => sanitizeText(p, 200))
              .filter(Boolean)
              .slice(-30)
          : target.aiLearnedPreferences;

        const showLearnedPreferencesInRecommendations =
          typeof body.showLearnedPreferencesInRecommendations === 'boolean'
            ? body.showLearnedPreferencesInRecommendations
            : target.showLearnedPreferencesInRecommendations;

        const nextGoal =
          typeof body.goal === 'string' && sanitizeText(body.goal, 120)
            ? sanitizeText(body.goal, 120)
            : target.goal;

        let nextOnboarding = target.onboarding;
        if (rawOverrides || typeof body.goal === 'string') {
          const baseOb = target.onboarding || {
            completed: false,
            measurementsCompleted: false,
            dietaryPreferences: [],
            favoriteMustHaveFoods: [],
            dislikedOrAllergies: [],
            eatingChallenges: [],
          };
          nextOnboarding = {
            ...baseOb,
            ...(nextGoal ? { goal: nextGoal } : {}),
            ...(rawOverrides
              ? {
                  dietaryPreferences: sanitizeArrayField(
                    rawOverrides.dietaryPreferences,
                    baseOb.dietaryPreferences || []
                  ),
                  dietaryPreferencesNote:
                    typeof rawOverrides.dietaryPreferencesNote === 'string'
                      ? sanitizeText(rawOverrides.dietaryPreferencesNote, 300)
                      : baseOb.dietaryPreferencesNote,
                  favoriteMustHaveFoods: sanitizeArrayField(
                    rawOverrides.favoriteMustHaveFoods,
                    baseOb.favoriteMustHaveFoods || []
                  ),
                  favoriteMustHaveFoodsNote:
                    typeof rawOverrides.favoriteMustHaveFoodsNote === 'string'
                      ? sanitizeText(rawOverrides.favoriteMustHaveFoodsNote, 300)
                      : baseOb.favoriteMustHaveFoodsNote,
                  dislikedOrAllergies: sanitizeArrayField(
                    rawOverrides.dislikedOrAllergies,
                    baseOb.dislikedOrAllergies || []
                  ),
                  dislikedOrAllergiesNote:
                    typeof rawOverrides.dislikedOrAllergiesNote === 'string'
                      ? sanitizeText(rawOverrides.dislikedOrAllergiesNote, 300)
                      : baseOb.dislikedOrAllergiesNote,
                  eatingChallenges: sanitizeArrayField(
                    rawOverrides.eatingChallenges,
                    baseOb.eatingChallenges || []
                  ),
                  scheduleAndNotes:
                    typeof rawOverrides.scheduleAndNotes === 'string'
                      ? sanitizeText(rawOverrides.scheduleAndNotes, 400)
                      : baseOb.scheduleAndNotes,
                }
              : {}),
          };
        }

        let nextLogs = target.logs;
        if (target.enableWorkoutRestSplit && enableWorkoutRestSplit === false) {
          const todayIso = getTodayIso();
          const todayLog = target.logs?.[todayIso];
          if (todayLog && todayLog.dayType === 'rest') {
            const hasContent = Object.values(todayLog.meals || {}).some((m) =>
              isMealSlotVisibleContent(m)
            );
            if (!hasContent) {
              nextLogs = {
                ...(target.logs || {}),
                [todayIso]: { ...todayLog, dayType: 'workout' },
              };
            }
          }
        }

        let nextRestTemplate = target.restTemplate;
        if (enableWorkoutRestSplit === true && initializeRestFromWorkout) {
          const clonedWorkout = JSON.parse(
            JSON.stringify(target.workoutTemplate)
          ) as NutritionTemplate;
          const { sourceTemplateId: _dropSource, ...workoutBody } = clonedWorkout;
          const baseName = sanitizeText(target.workoutTemplate?.name, 80);
          const nextRestName = !baseName
            ? 'תפריט מנוחה'
            : baseName.includes('יום אימון')
            ? baseName.replace(/יום אימון/g, 'יום מנוחה').slice(0, 80)
            : !baseName.includes('מנוחה')
            ? `${baseName} (מנוחה)`.slice(0, 80)
            : baseName;
          nextRestTemplate = {
            ...workoutBody,
            id:
              target.restTemplate?.id ||
              `${target.workoutTemplate?.id || 'plan'}-rest`,
            name: nextRestName,
            dayType: 'rest',
            customizedAfterAssign: true,
          };
          restInitialized = true;
        }

        const nextT: TraineeProfile = {
          ...target,
          ...(nextLogs !== target.logs ? { logs: nextLogs } : {}),
          ...(nextRestTemplate !== target.restTemplate
            ? { restTemplate: nextRestTemplate }
            : {}),
          enableWorkoutRestSplit,
          coachAiNotes,
          aiLearnedPreferences,
          showLearnedPreferencesInRecommendations,
          goal: nextGoal,
          onboarding: nextOnboarding,
        };
        // splitting or merging changes the rest days' targets: tell the trainee (GAPS H58)
        splitNotice = buildPlanChangeNotice(target, nextT, {
          coachName: session.name,
          today: splitToday,
          inboxOnly: !shouldNotifyTraineeCoachMealChange(target),
        });
        return splitNotice
          ? { ...nextT, pushHistory: prependTraineePushHistory(target.pushHistory, splitNotice.historyEntry) }
          : nextT;
      });

      const out = updated || access.trainee;
      const sentSplitNotice = splitNotice as PlanChangeNotice | null;
      if (sentSplitNotice && updated) {
        const pushTask = dispatchCoachMealChangePushes([
          planNoticePushItem(sentSplitNotice, updated, session.name, splitToday, request.nextUrl.origin),
        ]);
        try {
          waitUntil(pushTask);
        } catch {
          // ignore outside Vercel lifecycle
        }
      }
      return NextResponse.json({
        ok: true,
        enableWorkoutRestSplit: out.enableWorkoutRestSplit,
        coachAiNotes: out.coachAiNotes,
        aiLearnedPreferences: out.aiLearnedPreferences,
        showLearnedPreferencesInRecommendations: Boolean(
          out.showLearnedPreferencesInRecommendations
        ),
        goal: out.goal,
        onboarding: out.onboarding,
        ...(restInitialized ? { restTemplate: out.restTemplate } : {}),
      });
    }

    // ניהול יעדי אימונים שבועיים, סוגי אימון, הליכות/ריצות ושעות שינה ע"י המאמן
    if (action === 'coach-update-activity-targets') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה לערוך יעדי אימונים למתאמן זה',
      });
      if (!access.ok) return access.response;

      const incoming = body.activityTargets || {};
      const nextTargets = {
        weeklyWorkoutsTarget: sanitizeNumber(
          incoming.weeklyWorkoutsTarget,
          0,
          14,
          4
        ),
        // Labels (and the catalog derived from them) are filled in inside the atomic updater below.
        workoutTypes: [] as string[],
        weeklyCardioTarget: sanitizeNumber(
          incoming.weeklyCardioTarget,
          0,
          14,
          3
        ),
        cardioMode: (['walk', 'run', 'both'].includes(incoming.cardioMode)
          ? incoming.cardioMode
          : 'both') as 'walk' | 'run' | 'both',
        cardioTargetMinutes: sanitizeNumber(
          incoming.cardioTargetMinutes,
          5,
          300,
          35
        ),
        // Optional: when absent the client derives it from weeklyCardioTarget × cardioTargetMinutes.
        // 0 is a valid explicit value meaning "no weekly cardio goal".
        ...(incoming.weeklyCardioMinutesTarget !== null &&
        incoming.weeklyCardioMinutesTarget !== undefined &&
        incoming.weeklyCardioMinutesTarget !== '' &&
        Number.isFinite(Number(incoming.weeklyCardioMinutesTarget))
          ? {
              weeklyCardioMinutesTarget: Math.round(
                sanitizeNumber(incoming.weeklyCardioMinutesTarget, 0, 2000, 0)
              ),
            }
          : {}),
        dailySleepTargetHours: sanitizeNumber(
          incoming.dailySleepTargetHours,
          4,
          14,
          7.5
        ),
        dailyStepsTarget: Math.round(
          sanitizeNumber(incoming.dailyStepsTarget, 1000, 50000, 8000)
        ),
      };

      // Workout types: the labels the coach sent are the source of truth for WHICH types exist; a catalog from the
      // client only supplies id hints (rename), and only when it describes exactly the same labels (a stale catalog
      // next to fresh labels is ignored). Ids are never taken from the client unless they already exist for this trainee.
      const sentLabels: string[] = Array.isArray(incoming.workoutTypes)
        ? dedupeWorkoutTypes(incoming.workoutTypes.map((w: unknown) => sanitizeText(w, 40))).slice(0, 15)
        : [...DEFAULT_WORKOUT_TYPES];
      const sentCatalog: { id?: unknown; label: string }[] = Array.isArray(incoming.workoutTypeCatalog)
        ? incoming.workoutTypeCatalog
            .map((e: { id?: unknown; label?: unknown }) => ({ id: e?.id, label: sanitizeText(e?.label, 40) }))
            .filter((e: { label: string }) => e.label)
        : [];
      const sameLabelSet =
        sentCatalog.length === sentLabels.length &&
        sentCatalog.every((e) => sentLabels.some((l) => l.trim().toLowerCase() === e.label.trim().toLowerCase()));
      const incomingTypes = sameLabelSet ? sentCatalog : sentLabels.map((label) => ({ label }));

      let savedTargets = nextTargets as typeof nextTargets & { workoutTypeCatalog?: { id: string; label: string }[] };
      await updateTraineeAtomic(traineeId, (t) => {
        const prevCatalog = catalogFor(t);
        const catalog = mergeWorkoutCatalog(prevCatalog, incomingTypes);
        savedTargets = { ...nextTargets, workoutTypes: catalog.map((e) => e.label), workoutTypeCatalog: catalog };
        // A rename ties the days logged before ids existed (old label, no id) to the type, while the old label is still known.
        return { ...t, activityTargets: savedTargets, logs: stampRenamedWorkoutLogs(t.logs, prevCatalog, catalog) ?? t.logs };
      });

      return NextResponse.json({ ok: true, activityTargets: savedTargets });
    }

    // ניהול ימי תשקיף (Observation Days) ומתג חישוב ביעדים ע"י המאמן
    if (action === 'coach-manage-observation-days') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה לערוך ימי תשקיף למתאמן זה',
      });
      if (!access.ok) return access.response;

      const toggleDate = body.toggleDate
        ? sanitizeText(body.toggleDate, 20)
        : undefined;
      const addFutureDays = Number(body.addFutureDays) || 0;
      const clearAll = Boolean(body.clearAll);
      const toggleBlockedDate = body.toggleBlockedDate
        ? sanitizeText(body.toggleBlockedDate, 20)
        : undefined;
      const addBlockedFutureDays = Number(body.addBlockedFutureDays) || 0;
      const clearBlockedAll = Boolean(body.clearBlockedAll);
      const toggleCountInStats =
        typeof body.countObservationInStats === 'boolean'
          ? body.countObservationInStats
          : undefined;
      const toggleRestrictToObs =
        typeof body.restrictToObservationDaysWhenTodayIsObservation === 'boolean'
          ? body.restrictToObservationDaysWhenTodayIsObservation
          : undefined;
      let incomingActiveRange: TraineeActiveDateRange | undefined;
      if (body.activeDateRange !== undefined) {
        const merged = mergeTraineeActiveDateRange(
          access.trainee.activeDateRange,
          body.activeDateRange,
          getTodayIso()
        );
        if ('error' in merged) {
          return NextResponse.json({ error: merged.error }, { status: 400 });
        }
        incomingActiveRange = merged.range;
      }

      // Set one explicit day type on many dates at once (coach calendar picker).
      // 'observation' and 'blocked' are mutually exclusive; 'regular' clears both.
      let setDayStatus:
        | { dates: string[]; status: 'observation' | 'blocked' | 'regular' }
        | undefined;
      if (body.setDayStatus && typeof body.setDayStatus === 'object') {
        const raw = body.setDayStatus as { dates?: unknown; status?: unknown };
        const status = raw.status;
        if (status !== 'observation' && status !== 'blocked' && status !== 'regular') {
          return NextResponse.json({ error: 'סוג יום לא תקין' }, { status: 400 });
        }
        const dates = Array.isArray(raw.dates)
          ? Array.from(
              new Set(
                raw.dates
                  .map((d) => sanitizeText(d, 20))
                  .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
              )
            )
          : [];
        if (dates.length === 0 || dates.length > 400) {
          return NextResponse.json({ error: 'יש לבחור בין 1 ל-400 תאריכים' }, { status: 400 });
        }
        setDayStatus = { dates, status };
      }

      const clearedObservationLogDates: string[] = [];
      const { next: updatedObs } = await updateTraineeAtomic(traineeId, (t) => {
        const incomingMetricsSchedule =
          body.metricsSchedule !== undefined
            ? sanitizeMetricsScheduleConfig(body.metricsSchedule, t.metricsSchedule)
            : undefined;

        let nextDates = [...(t.observationDates || [])];
        if (clearAll) {
          nextDates = [];
        } else if (toggleDate) {
          if (nextDates.includes(toggleDate)) {
            nextDates = nextDates.filter((d) => d !== toggleDate);
          } else {
            nextDates.push(toggleDate);
          }
        } else if (addFutureDays > 0 && addFutureDays <= 90) {
          for (let i = 0; i < addFutureDays; i++) {
            const iso = getTodayIso(i);
            if (!nextDates.includes(iso)) {
              nextDates.push(iso);
            }
          }
        }
        nextDates.sort();

        let nextBlockedDates = [...(t.blockedDates || [])];
        if (clearBlockedAll) {
          nextBlockedDates = [];
        } else if (toggleBlockedDate && /^\d{4}-\d{2}-\d{2}$/.test(toggleBlockedDate)) {
          if (nextBlockedDates.includes(toggleBlockedDate)) {
            nextBlockedDates = nextBlockedDates.filter((d) => d !== toggleBlockedDate);
          } else {
            nextBlockedDates.push(toggleBlockedDate);
          }
        } else if (addBlockedFutureDays > 0 && addBlockedFutureDays <= 90) {
          for (let i = 0; i < addBlockedFutureDays; i++) {
            const iso = getTodayIso(i);
            if (!nextBlockedDates.includes(iso)) {
              nextBlockedDates.push(iso);
            }
          }
        }
        nextBlockedDates.sort();

        let nextLogs = t.logs;
        clearedObservationLogDates.length = 0; // the CAS callback can be retried
        if (setDayStatus) {
          const picked = new Set(setDayStatus.dates);
          if (setDayStatus.status === 'observation') {
            nextDates = Array.from(new Set([...nextDates, ...picked]));
            nextBlockedDates = nextBlockedDates.filter((d) => !picked.has(d));
          } else if (setDayStatus.status === 'blocked') {
            nextBlockedDates = Array.from(new Set([...nextBlockedDates, ...picked]));
            nextDates = nextDates.filter((d) => !picked.has(d));
          } else {
            nextDates = nextDates.filter((d) => !picked.has(d));
            nextBlockedDates = nextBlockedDates.filter((d) => !picked.has(d));
          }
          if (setDayStatus.status !== 'observation' && t.logs) {
            // A log flagged as observation would keep the day an observation day.
            for (const iso of picked) {
              if (t.logs[iso]?.isObservationDay) {
                if (nextLogs === t.logs) nextLogs = { ...t.logs };
                nextLogs[iso] = { ...t.logs[iso], isObservationDay: false };
                clearedObservationLogDates.push(iso);
              }
            }
          }
          nextDates.sort();
          nextBlockedDates.sort();
        }

        return {
          ...t,
          logs: nextLogs,
          observationDates: nextDates,
          blockedDates: nextBlockedDates,
          restrictToObservationDaysWhenTodayIsObservation:
            toggleRestrictToObs !== undefined
              ? toggleRestrictToObs
              : t.restrictToObservationDaysWhenTodayIsObservation,
          countObservationInStats:
            toggleCountInStats !== undefined
              ? toggleCountInStats
              : t.countObservationInStats,
          // Re-merged against the row being written (CAS retries can see a newer stored range).
          activeDateRange:
            body.activeDateRange !== undefined && incomingActiveRange !== undefined
              ? (() => {
                  const merged = mergeTraineeActiveDateRange(t.activeDateRange, body.activeDateRange, getTodayIso());
                  return 'error' in merged ? incomingActiveRange : merged.range;
                })()
              : t.activeDateRange,
          metricsSchedule:
            incomingMetricsSchedule !== undefined
              ? incomingMetricsSchedule
              : t.metricsSchedule,
        };
      });

      const outObs = updatedObs || access.trainee;
      return NextResponse.json({
        ok: true,
        observationDates: outObs.observationDates || [],
        blockedDates: outObs.blockedDates || [],
        clearedObservationLogDates,
        restrictToObservationDaysWhenTodayIsObservation:
          outObs.restrictToObservationDaysWhenTodayIsObservation,
        countObservationInStats: outObs.countObservationInStats,
        activeDateRange: outObs.activeDateRange,
        metricsSchedule: outObs.metricsSchedule,
      });
    }

    // א. שמירת ארוחות/מים/משקל ע"י מאמן בתצוגת מתאמן או עדכון תפריט מתאמן
    if (action === 'update-trainee-plan') {
      const traineeId = String(body.traineeId || '');
      const dayType: DayType = body.dayType === 'rest' ? 'rest' : 'workout';
      const rawUpdatedTemplate = body.updatedTemplate as NutritionTemplate | undefined;
      if (
        !rawUpdatedTemplate ||
        typeof rawUpdatedTemplate !== 'object' ||
        !Array.isArray(rawUpdatedTemplate.meals)
      ) {
        return NextResponse.json({ error: 'תבנית תפריט לא תקינה' }, { status: 400 });
      }
      const tolerancePercent = Math.round(
        sanitizeNumber(body.tolerancePercent, 1, 30, 10)
      );
      const requestedSplit =
        typeof body.enableWorkoutRestSplit === 'boolean'
          ? body.enableWorkoutRestSplit
          : undefined;
      const syncUnifiedRest = Boolean(body.syncUnifiedRest);
      const expectedBaseHash =
        typeof body.expectedBaseHash === 'string' && body.expectedBaseHash.trim()
          ? body.expectedBaseHash.trim()
          : undefined;
      const forceOverwrite = Boolean(body.forceOverwrite);
      // first day the new targets apply; past days keep the targets in force then (GAPS H54)
      const targetsEffectiveFrom = normalizeTargetEffectiveFrom(
        body.effectiveFrom,
        israelTodayKey()
      );

      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה לערוך מתאמן זה',
      });
      if (!access.ok) return access.response;

      if (
        dayType === 'rest' &&
        !access.trainee.enableWorkoutRestSplit &&
        requestedSplit !== true
      ) {
        return NextResponse.json(
          {
            error:
              'פיצול יום אימון/מנוחה כבוי למתאמן זה — יש להפעיל פיצול לפני עריכת תפריט יום מנוחה',
          },
          { status: 400 }
        );
      }

      const fallbackTpl =
        dayType === 'workout'
          ? access.trainee.workoutTemplate
          : access.trainee.restTemplate;
      const sanitized = sanitizeNutritionTemplate(rawUpdatedTemplate, {
        requireName: true,
        fallbackId: isValidTemplateId(fallbackTpl?.id)
          ? fallbackTpl.id
          : undefined,
        fallbackName: fallbackTpl?.name,
        forceDayType: dayType,
        forcedOwnerCoachId: fallbackTpl?.ownerCoachId || session.id,
        fallbackTolerance: tolerancePercent,
      });
      if (!sanitized.ok) {
        return NextResponse.json({ error: sanitized.error }, { status: 400 });
      }
      const isLibraryAssign = Boolean(body.markAsLibraryAssign);
      const clearSourceTemplateId = Boolean(body.clearSourceTemplateId);
      const explicitSourceTplId =
        typeof body.sourceTemplateId === 'string' && isValidTemplateId(body.sourceTemplateId)
          ? body.sourceTemplateId.trim()
          : undefined;
      const resolvedSourceId = clearSourceTemplateId
        ? undefined
        : explicitSourceTplId ||
          sanitized.template.sourceTemplateId ||
          fallbackTpl?.sourceTemplateId ||
          (isLibraryAssign ? sanitized.template.id : undefined);
      const { sourceTemplateId: _ignoredSanitizedSource, ...sanitizedWithoutSource } =
        sanitized.template;
      const cleanTemplate: NutritionTemplate = {
        ...sanitizedWithoutSource,
        ...(resolvedSourceId ? { sourceTemplateId: resolvedSourceId } : {}),
        customizedAfterAssign: !isLibraryAssign,
      };

      let planNotice: PlanChangeNotice | null = null;
      const planToday = israelTodayKey();
      let updatedTraineeSnapshot: TraineeProfile | null = null;
      let planConflicted = false;
      let conflictLatestPlan: {
        template: NutritionTemplate;
        tolerancePercent: number;
        enableWorkoutRestSplit: boolean;
      } | null = null;

      const { next } = await updateTraineeAtomic(traineeId, (t) => {
        planNotice = null;
        const nextSplit =
          requestedSplit !== undefined ? requestedSplit : t.enableWorkoutRestSplit;
        const prevTemplate =
          dayType === 'workout' ? t.workoutTemplate : t.restTemplate;
        if (
          !forceOverwrite &&
          expectedBaseHash &&
          computeTraineePlanConflictHash(
            prevTemplate,
            t.tolerancePercent,
            t.enableWorkoutRestSplit
          ) !== expectedBaseHash
        ) {
          planConflicted = true;
          conflictLatestPlan = {
            template: prevTemplate,
            tolerancePercent: t.tolerancePercent,
            enableWorkoutRestSplit: Boolean(t.enableWorkoutRestSplit),
          };
          return t;
        }
        const mirrorUnifiedRest =
          !nextSplit && dayType === 'workout' && syncUnifiedRest
            ? {
                restTemplate: JSON.parse(
                  JSON.stringify(cleanTemplate)
                ) as NutritionTemplate,
              }
            : {};
        const nextT: TraineeProfile = {
          ...t,
          tolerancePercent,
          ...(requestedSplit !== undefined
            ? { enableWorkoutRestSplit: requestedSplit }
            : {}),
          ...(dayType === 'workout'
            ? { workoutTemplate: cleanTemplate, ...mirrorUnifiedRest }
            : { restTemplate: cleanTemplate }),
        };
        planNotice = buildPlanChangeNotice(t, nextT, {
          coachName: session.name,
          today: planToday,
          effectiveFrom: targetsEffectiveFrom,
          inboxOnly: !shouldNotifyTraineeCoachMealChange(t),
        });
        return planNotice
          ? { ...nextT, pushHistory: prependTraineePushHistory(t.pushHistory, planNotice.historyEntry) }
          : nextT;
      }, undefined, { targetsEffectiveFrom });
      if (planConflicted && conflictLatestPlan) {
        return NextResponse.json(
          {
            error:
              'תוכנית המתאמן עודכנה על ידי מאמן אחר בזמן שערכת אותה. ניתן לטעון את הגרסה החדשה או לבחור בדריסה.',
            conflict: true,
            code: 'PLAN_CONFLICT',
            latestPlan: conflictLatestPlan,
          },
          { status: 409 }
        );
      }
      updatedTraineeSnapshot = next;

      const sentPlanNotice = planNotice as PlanChangeNotice | null;
      if (sentPlanNotice && updatedTraineeSnapshot) {
        const pushTask = dispatchCoachMealChangePushes([
          planNoticePushItem(sentPlanNotice, updatedTraineeSnapshot, session.name, planToday, request.nextUrl.origin),
        ]);
        try {
          waitUntil(pushTask);
        } catch {
          // ignore outside Vercel lifecycle
        }
      }
      const savedSplit = Boolean(updatedTraineeSnapshot?.enableWorkoutRestSplit);
      return NextResponse.json({
        ok: true,
        template: cleanTemplate,
        tolerancePercent,
        enableWorkoutRestSplit: savedSplit,
        targetHistory: updatedTraineeSnapshot?.targetHistory || [],
        baseHash: computeTraineePlanConflictHash(
          cleanTemplate,
          tolerancePercent,
          savedSplit
        ),
      });
    }

    // ב. שמירת יומן מתאמן מתוך תצוגת מאמן ("צפה כמתאמן")
    if (action === 'coach-update-trainee-log') {
      const traineeInput = body.trainee as TraineeProfile | undefined;
      if (!traineeInput || !traineeInput.id) {
        return NextResponse.json({ error: 'חסר מתאמן' }, { status: 400 });
      }
      const access = await requireAccessibleTraineeForCoach(
        session,
        String(traineeInput.id),
        { forbiddenMessage: 'אין הרשאה לערוך יומן של מתאמן זה' }
      );
      if (!access.ok) return access.response;

      const resolveSlotDisplayName = (t: TraineeProfile, slotId: string) =>
        t.workoutTemplate?.meals?.find((m) => m.id === slotId)?.name ||
        t.restTemplate?.meals?.find((m) => m.id === slotId)?.name ||
        slotId;

      let prevSnapshot: TraineeProfile | undefined;
      let nextSnapshot: TraineeProfile | undefined;

      await updateTraineeAtomic(traineeInput.id, (t) => {
        prevSnapshot = t;
        // days only: a coach view older than the trainee's latest save must not drop the meals/water added meanwhile
        const baseAwareLogs = applyFullSaveBases(t, { logs: traineeInput.logs }, (body as { bases?: unknown }).bases).logs;
        const mergedLogsRaw = stampWorkoutTypeIds(t, t.logs, mergeLogsPreservingPendingAi(t, baseAwareLogs));
        const nowIso = new Date().toISOString();
        // meals this coach client never touched but holds in an older version must not overwrite the trainee's edit
        const staleGuard = reconcileIncomingLogs(t.logs, mergedLogsRaw || {});
        const coachEditedLogs: Record<string, DailyLog> = { ...staleGuard.logs };
        const newAlerts: TraineeCoachMealAlert[] = [];

        const allDates = new Set([
          ...Object.keys(t.logs || {}),
          ...Object.keys(coachEditedLogs || {}),
        ]);
        for (const dateKey of Array.from(allDates)) {
          if (!dateKey || dateKey === '__profile_meta') continue;
          const prevDay = t.logs?.[dateKey];
          const nextDay = coachEditedLogs[dateKey];
          const prevMeals = prevDay?.meals || {};
          const nextMeals: Record<string, LoggedMealEntry> = { ...(nextDay?.meals || {}) };
          const allSlots = new Set([
            ...Object.keys(prevMeals),
            ...Object.keys(nextMeals),
          ]);
          let dayChanged = false;
          for (const slotId of Array.from(allSlots)) {
            const prevMeal = prevMeals[slotId];
            const nextMeal = nextMeals[slotId];
            if (!prevMeal && !nextMeal) continue;
            const slotName = resolveSlotDisplayName(t, slotId);
            const fallbackEmptyMeal: LoggedMealEntry = nextMeal || {
              mealSlotId: slotId,
              items: [],
              updatedAt: new Date().toLocaleTimeString('he-IL', {
                hour: '2-digit',
                minute: '2-digit',
                timeZone: 'Asia/Jerusalem',
              }),
            };
            const diffRes = applyCoachDiffToMeal({
              prevMeal,
              nextMeal: fallbackEmptyMeal,
              coachId: session.id,
              coachName: session.name,
              nowIso,
              slotName,
            });
            if (diffRes.changed) {
              nextMeals[slotId] = diffRes.meal;
              dayChanged = true;
              newAlerts.push({
                id: `calert-${Date.now().toString(36)}-${slotId.slice(0, 8)}`,
                coachId: session.id,
                coachName: session.name,
                date: dateKey,
                mealSlotId: slotId,
                mealSlotName: slotName,
                summaryText:
                  diffRes.meal.coachEditState?.summaryText ||
                  `המאמן ${session.name} ערך את ${slotName}`,
                editedAt: nowIso,
                shownOnJournalVisit: false,
                dismissed: false,
              });
            }
          }
          if (dayChanged) {
            coachEditedLogs[dateKey] = {
              ...(nextDay || prevDay || {
                date: dateKey,
                dayType: 'workout',
                waterCups: 0,
                waterGoal: 12,
                meals: {},
              }),
              meals: nextMeals,
            };
          }
        }

        const dedupedPrevAlerts = (t.coachMealAlerts || []).filter(
          (old) =>
            !newAlerts.some(
              (na) => na.date === old.date && na.mealSlotId === old.mealSlotId
            )
        );

        const nextT: TraineeProfile = {
          ...t,
          name: sanitizeText(traineeInput.name, 80) || t.name,
          goal:
            typeof traineeInput.goal === 'string' && sanitizeText(traineeInput.goal, 120)
              ? sanitizeText(traineeInput.goal, 120)
              : traineeInput.onboarding?.goal && sanitizeText(traineeInput.onboarding.goal, 120)
              ? sanitizeText(traineeInput.onboarding.goal, 120)
              : t.goal,
          logs: appendOverrideEvents(
            coachEditedLogs,
            staleGuard.overridden,
            { id: session.id, name: session.name, role: session.role },
            nowIso
          ),
          coachMealAlerts: [...newAlerts, ...dedupedPrevAlerts].slice(0, 15),
          currentWeight: traineeInput.currentWeight ?? t.currentWeight,
          targetWeight: traineeInput.targetWeight ?? t.targetWeight,
          weightHistory: Array.isArray(traineeInput.weightHistory)
            ? traineeInput.weightHistory
            : t.weightHistory,
          measurementsHistory: Array.isArray(traineeInput.measurementsHistory)
            ? traineeInput.measurementsHistory
            : t.measurementsHistory,
          onboarding: sanitizeTraineeOnboarding(traineeInput.onboarding, t.onboarding),
          favoriteFoodIds: Array.isArray(traineeInput.favoriteFoodIds)
            ? traineeInput.favoriteFoodIds
            : t.favoriteFoodIds,
          mealCardShortcuts:
            traineeInput.mealCardShortcuts !== undefined
              ? sanitizeMealShortcuts(traineeInput.mealCardShortcuts)
              : t.mealCardShortcuts,
          savedMeals: preserveSavedMealsChat(t.savedMeals, traineeInput.savedMeals),
          customServingTools: Array.isArray(traineeInput.customServingTools)
            ? sanitizeServingTools(traineeInput.customServingTools)
            : t.customServingTools,
          customFoodUnits: Array.isArray(traineeInput.customFoodUnits)
            ? sanitizeCustomUnits(traineeInput.customFoodUnits)
            : t.customFoodUnits,
          recentContextChips: Array.isArray(traineeInput.recentContextChips)
            ? sanitizeQuickChips(traineeInput.recentContextChips, 'user', 60)
            : t.recentContextChips,
        };
        nextSnapshot = nextT;
        return nextT;
      });

      if (prevSnapshot && nextSnapshot) {
        const mealChanges = detectCoachChangedLoggedMeals(
          prevSnapshot,
          nextSnapshot.logs
        );
        if (mealChanges.length > 0) {
          const primary = mealChanges[0];
          const title =
            mealChanges.length === 1
              ? `המאמן ${session.name} עדכן את ${primary.mealSlotName} ✨`
              : `המאמן ${session.name} עדכן ${mealChanges.length} ארוחות שלך ✨`;
          const bodyText =
            mealChanges.length === 1
              ? `${primary.summaryText}`
              : `${mealChanges
                  .slice(0, 2)
                  .map((c) => c.mealSlotName)
                  .join(', ')}${mealChanges.length > 2 ? ` ועוד ${mealChanges.length - 2}` : ''}`;

          const pushTask = dispatchCoachMealChangePushes([
            {
              trainee: nextSnapshot,
              coachName: session.name,
              title,
              body: bodyText,
              screen: 'meal',
              mealSlotId: primary.mealSlotId,
              date: primary.date,
              origin: request.nextUrl.origin,
            },
          ]);
          try {
            waitUntil(pushTask);
          } catch {
            // ignore outside Vercel lifecycle
          }
        }
      }
      return NextResponse.json({ ok: true });
    }

    // ג2. מענה ממוקד של מאמן לשאלה על ארוחה שמורה (+ אופציה לקדם להמלצת תפריט)
    if (action === 'coach-reply-saved-meal') {
      const traineeId = String(body.traineeId || '');
      const presetId = sanitizeText(body.presetId, 60);
      const reply = sanitizeText(body.reply, 600);
      const rawPromoteToSlotId = body.promoteToSlotId
        ? sanitizeText(body.promoteToSlotId, 80)
        : '';
      const decodedPromote = rawPromoteToSlotId
        ? decodeCombinedSlotKey(rawPromoteToSlotId)
        : { slotId: '' };
      const promoteToSlotId =
        decodedPromote.slotId && /^[a-zA-Z0-9_-]{1,64}$/.test(decodedPromote.slotId)
          ? rawPromoteToSlotId
          : '';

      if (!presetId || !reply) {
        return NextResponse.json(
          { error: 'נא להזין תשובה לשאלת המתאמן' },
          { status: 400 }
        );
      }

      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה להגיב למתאמן זה',
      });
      if (!access.ok) return access.response;

      const nowIso = new Date().toISOString();
      let promotedText = '';
      let presetFound = false;
      let deltaPreset: SavedMealPreset | undefined;
      let promotedTemplates:
        | {
            workoutTemplate: NutritionTemplate;
            restTemplate: NutritionTemplate;
            promotedDayType?: DayType | 'both';
          }
        | undefined;

      await updateTraineeAtomic(traineeId, (t) => {
        const currentSaved = t.savedMeals || [];
        if (!currentSaved.some((m) => m.id === presetId)) {
          presetFound = false;
          deltaPreset = undefined;
          promotedTemplates = undefined;
          promotedText = '';
          return t;
        }
        presetFound = true;
        let nextUpdatedPreset: SavedMealPreset | undefined;
        const nextSaved = currentSaved.map((m) => {
          if (m.id !== presetId) return m;
          if (promoteToSlotId) {
            promotedText = `${m.title} (${m.items.map((i) => i.name).join(' + ')} · ${Math.round(
              m.totalCalories
            )} קק״ל · ${Math.round(m.totalProtein)}g חלבון)`;
          }
          const mat = materializeLegacyPresetChatOnWrite(m, t);
          const replyMsg = {
            id: generateSecureId('chatm'),
            senderId: session.id,
            senderName: session.name,
            senderRole: session.role,
            text: reply,
            createdAt: nowIso,
            ...(promotedText ? { promotedOptionText: promotedText } : {}),
          };
          const updatedEntry: SavedMealPreset = {
            ...m,
            updatedAt: nowIso,
            chat: [...mat.chat, replyMsg].slice(-200),
            chatReadState: {
              ...(mat.chatReadState || {}),
              coachLastReadAt: nowIso,
              lastCoachReaderName: session.name,
              lastCoachReaderId: session.id,
            },
            coachQuestion: m.coachQuestion
              ? {
                  ...m.coachQuestion,
                  reply,
                  repliedAt: nowIso,
                  repliedBy: session.name,
                  status: 'answered' as const,
                  recommendedPromoted:
                    Boolean(promoteToSlotId) || m.coachQuestion.recommendedPromoted,
                }
              : {
                  id: generateSecureId('q'),
                  question: 'הערת מאמן על הארוחה',
                  askedAt: nowIso,
                  reply,
                  repliedAt: nowIso,
                  repliedBy: session.name,
                  status: 'answered' as const,
                  recommendedPromoted: Boolean(promoteToSlotId),
                },
          };
          nextUpdatedPreset = updatedEntry;
          return updatedEntry;
        });

        const promotedRes =
          promoteToSlotId && promotedText
            ? applyPromotedOptionToTraineeTemplates(t, promoteToSlotId, promotedText)
            : null;

        if (nextUpdatedPreset) {
          const {
            photoDataUrl: _dropPhoto,
            photoDataUrls: _dropPhotos,
            ...slimRest
          } = nextUpdatedPreset;
          const summary = getPresetChatSummary(nextUpdatedPreset, t);
          deltaPreset = {
            ...slimRest,
            ...(summary ? { chatSummary: summary } : {}),
          };
        }
        promotedTemplates = promotedRes
          ? {
              workoutTemplate: promotedRes.workoutTemplate,
              restTemplate: promotedRes.restTemplate,
              promotedDayType: promotedRes.targetDayType,
            }
          : undefined;

        return {
          ...t,
          savedMeals: nextSaved,
          ...(promotedRes
            ? {
                workoutTemplate: promotedRes.workoutTemplate,
                restTemplate: promotedRes.restTemplate,
              }
            : {}),
        };
      });

      if (!presetFound) {
        return NextResponse.json(
          { error: 'הארוחה השמורה לא נמצאה' },
          { status: 404 }
        );
      }

      return NextResponse.json({
        ok: true,
        repliedBy: session.name,
        repliedAt: nowIso,
        promotedText: promotedText || undefined,
        ...(deltaPreset ? { preset: deltaPreset } : {}),
        ...(promotedTemplates
          ? {
              workoutTemplate: promotedTemplates.workoutTemplate,
              restTemplate: promotedTemplates.restTemplate,
              promotedDayType: promotedTemplates.promotedDayType,
            }
          : {}),
      });
    }

    // ג. שליחת פידבק מאמן על ארוחה (עם חתימת שם המאמן מהעוגייה החתומה!)
    if (action === 'add-coach-feedback') {
      const traineeId = String(body.traineeId || '');
      const date = sanitizeText(body.date, 20);
      const mealSlotId = sanitizeText(body.mealSlotId, 60);
      const feedback = sanitizeText(body.feedback, 400);

      if (!date || !mealSlotId || !feedback) {
        return NextResponse.json(
          { error: 'חסרים תאריך, ארוחה או תוכן משוב' },
          { status: 400 }
        );
      }

      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה להגיב למתאמן זה',
      });
      if (!access.ok) return access.response;

      const nowIso = new Date().toISOString();
      const nowTime = new Date().toLocaleTimeString('he-IL', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jerusalem',
      });

      await updateTraineeAtomic(traineeId, (t) => {
        const currentLog = t.logs[date] || {
          date,
          dayType: 'workout' as const,
          waterCups: 0,
          waterGoal: 12,
          meals: {},
        };
        const existingMeal = currentLog.meals[mealSlotId] || {
          mealSlotId,
          items: [],
          updatedAt: nowTime,
        };
        const slotName =
          t.workoutTemplate?.meals?.find((m) => m.id === mealSlotId)?.name ||
          t.restTemplate?.meals?.find((m) => m.id === mealSlotId)?.name ||
          mealSlotId;
        const diffRes = applyCoachDiffToMeal({
          prevMeal: existingMeal,
          nextMeal: {
            ...existingMeal,
            coachFeedback: feedback,
            coachFeedbackAuthor: session.name, // חתום מהשרת!
            coachFeedbackAt: nowTime,
          },
          coachId: session.id,
          coachName: session.name,
          nowIso,
          slotName,
        });
        const matChat = materializeLegacyMealChatOnWrite(existingMeal, { date, trainee: t });
        const feedbackChatMsg = {
          id: generateSecureId('chatm'),
          senderId: session.id,
          senderName: session.name,
          senderRole: session.role,
          text: feedback,
          createdAt: nowIso,
        };
        const syncedMealWithChat: LoggedMealEntry = {
          ...diffRes.meal,
          chat: [...matChat.chat, feedbackChatMsg].slice(-200),
          chatReadState: {
            ...(matChat.chatReadState || {}),
            coachLastReadAt: nowIso,
            lastCoachReaderName: session.name,
            lastCoachReaderId: session.id,
          },
        };
        const newAlert: TraineeCoachMealAlert = {
          id: `calert-fb-${Date.now().toString(36)}`,
          coachId: session.id,
          coachName: session.name,
          date,
          mealSlotId,
          mealSlotName: slotName,
          summaryText: `המאמן ${session.name} כתב משוב ב${slotName}`,
          editedAt: nowIso,
          shownOnJournalVisit: false,
          dismissed: false,
        };
        return {
          ...t,
          coachMealAlerts: [
            newAlert,
            ...(t.coachMealAlerts || []).filter(
              (a) => !(a.date === date && a.mealSlotId === mealSlotId)
            ),
          ].slice(0, 15),
          logs: {
            ...t.logs,
            [date]: {
              ...currentLog,
              meals: {
                ...currentLog.meals,
                [mealSlotId]: syncedMealWithChat,
              },
            },
          },
        };
      });

      return NextResponse.json({ ok: true, authorName: session.name });
    }

    // ד. פתיחת מתאמן חדש (ע"י מנהל ראשי או מאמן)
    if (action === 'coach-create-trainee') {
      const name = sanitizeText(body.name, 80);
      const email = sanitizeText(body.email, 120).toLowerCase();
      const providedPassword =
        typeof body.password === 'string' ? body.password.trim() : '';
      // No shared default password: when none is given, issue a random temporary one.
      const passwordWasGenerated = !providedPassword;
      const rawPassword = providedPassword || generateTemporaryPassword();
      const phone = sanitizeText(body.phone, 30);
      const goal = sanitizeText(body.goal, 120) || 'חיטוב ותזונה מותאמת';
      const templateId = String(body.templateId || '');
      const groupId = body.groupId ? String(body.groupId) : undefined;

      if (!name || !email || !SIMPLE_EMAIL_RE.test(email)) {
        return NextResponse.json(
          { error: 'נא להזין שם וכתובת אימייל תקינה' },
          { status: 400 }
        );
      }
      if (rawPassword.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: PASSWORD_TOO_SHORT_MESSAGE_HE },
          { status: 400 }
        );
      }

      // בדיקת ייחודיות אימייל גלובלית (בלי SELECT * של כל המתאמנים!)
      const coachEmailMatch =
        email === state.coachEmail.toLowerCase() ||
        state.coaches.some((c) => c.email.toLowerCase() === email);
      if (coachEmailMatch) {
        return NextResponse.json(
          { error: 'כתובת האימייל כבר קיימת במערכת' },
          { status: 409 }
        );
      }
      const traineeEmailCheck = await checkTraineeEmailExistsOnServer(email);
      if (traineeEmailCheck.dbUnavailable) {
        return NextResponse.json(
          {
            error:
              traineeEmailCheck.dbError ||
              'מסד הנתונים אינו זמין כרגע לבדיקת האימייל',
            transient: true,
          },
          { status: 503 }
        );
      }
      if (traineeEmailCheck.exists) {
        return NextResponse.json(
          { error: 'כתובת האימייל כבר קיימת במערכת' },
          { status: 409 }
        );
      }

      // מנהל ראשי יכול לבחור לאיזה מאמן לשייך; מאמן רגיל משייך אך ורק לעצמו
      const primaryCoachId =
        isSuperAdmin(session) && body.primaryCoachId
          ? String(body.primaryCoachId)
          : session.id;
      const coachObj = state.coaches.find((c) => c.id === primaryCoachId);
      if (primaryCoachId !== 'coach-admin' && !coachObj) {
        return NextResponse.json(
          { error: 'מאמן השיוך הנבחר לא נמצא במערכת' },
          { status: 400 }
        );
      }

      if (groupId) {
        const grp = state.groups.find((g) => g.id === groupId);
        if (!grp || !canCoachManageGroup(session, grp)) {
          return NextResponse.json(
            { error: 'קבוצה לא חוקית או ללא הרשאה' },
            { status: 403 }
          );
        }
      }

      const coachDefaults = coachObj?.onboarding;
      const defaultObsCount = Math.max(
        0,
        Math.min(90, Math.round(Number(coachDefaults?.defaultObservationDays ?? 0) || 0))
      );
      const initialObservationDates: string[] = [];
      for (let i = 0; i < defaultObsCount; i++) {
        initialObservationDates.push(getTodayIso(i));
      }

      const explicitTpl = templateId
        ? state.templates.find((t) => t.id === templateId)
        : undefined;
      if (explicitTpl && !canCoachViewTemplate(session, explicitTpl)) {
        return NextResponse.json(
          { error: 'אין הרשאה להשתמש בטמפלייט זה' },
          { status: 403 }
        );
      }
      const rawTpl = explicitTpl || resolveDefaultTemplateForNewTrainee(state.templates);
      const cleanTplRes = sanitizeNutritionTemplate(rawTpl, {
        fallbackId: rawTpl.id,
        fallbackName: rawTpl.name,
        forcedOwnerCoachId: rawTpl.ownerCoachId,
      });
      const tpl = cleanTplRes.ok ? cleanTplRes.template : rawTpl;

      const newTrainee: TraineeProfile = {
        id: generateSecureId('trainee'),
        email,
        password: hashPassword(rawPassword),
        status: 'active',
        name,
        avatar: name.charAt(0) || 'מ',
        phone,
        goal,
        currentWeight: 75,
        targetWeight: 70,
        tolerancePercent: Math.round(
          sanitizeNumber(
            coachDefaults?.defaultTolerancePercent ?? tpl.tolerancePercent,
            1,
            30,
            10
          )
        ),
        primaryCoachId,
        sharedCoachIds: [],
        groupId,
        observationDates: initialObservationDates,
        blockedDates: [],
        restrictToObservationDaysWhenTodayIsObservation: Boolean(
          coachDefaults?.defaultRestrictNonObsOnObsDays
        ),
        countObservationInStats:
          coachDefaults?.defaultCountObservationInStats ?? false,
        activeDateRange: {
          limitPast: coachDefaults?.defaultLimitPast === true,
          pastDays: coachDefaults?.defaultActivePastDays ?? 1,
          futureDays: coachDefaults?.defaultActiveFutureDays ?? 0,
        },
        workoutTemplate: {
          ...(JSON.parse(JSON.stringify(tpl)) as NutritionTemplate),
          sourceTemplateId: tpl.id,
          customizedAfterAssign: false,
        },
        restTemplate: {
          ...(JSON.parse(JSON.stringify(tpl)) as NutritionTemplate),
          sourceTemplateId: tpl.id,
          customizedAfterAssign: false,
        },
        favoriteFoodIds: Array.isArray(coachDefaults?.defaultFavoriteFoodIds)
          ? coachDefaults.defaultFavoriteFoodIds.slice(0, 50)
          : [],
        weightHistory: [{ date: 'התחלה', weight: 75 }],
        logs: {},
      };

      await createSingleTraineeOnServer(newTrainee);

      return NextResponse.json({
        ok: true,
        trainee: sanitizeTraineeForClient(newTrainee),
        ...(passwordWasGenerated ? { temporaryPassword: rawPassword } : {}),
      });
    }

    // ה. שיתוף מתאמן עם מאמנים נוספים / העברת בעלות (בעלים ראשי או מנהל ראשי בלבד!)
    if (action === 'update-trainee-sharing') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        primaryOwnerOnly: true,
        forbiddenMessage:
          'רק המאמן הראשי של המתאמן או המנהל הראשי רשאים לנהל שיתוף',
      });
      if (!access.ok) return access.response;

      const validCoachIds = new Set([
        'coach-admin',
        ...state.coaches.filter((c) => c.status === 'active').map((c) => c.id),
      ]);

      const { next: updated } = await updateTraineeAtomic(traineeId, (target) => {
        const nextPrimaryCoachId =
          isSuperAdmin(session) &&
          body.primaryCoachId &&
          validCoachIds.has(String(body.primaryCoachId))
            ? String(body.primaryCoachId)
            : target.primaryCoachId;

        const incomingShared = Array.isArray(body.sharedCoachIds)
          ? (body.sharedCoachIds as string[])
          : target.sharedCoachIds;

        const cleanShared = Array.from(new Set(incomingShared)).filter(
          (id) => validCoachIds.has(id) && id !== nextPrimaryCoachId
        );

        return {
          ...target,
          primaryCoachId: nextPrimaryCoachId,
          sharedCoachIds: cleanShared,
        };
      });

      const out = updated || access.trainee;
      return NextResponse.json({
        ok: true,
        primaryCoachId: out.primaryCoachId,
        sharedCoachIds: out.sharedCoachIds,
      });
    }

    // ו. שיוך מתאמן לקבוצה
    if (action === 'update-trainee-group') {
      const traineeId = String(body.traineeId || '');
      const groupId = body.groupId ? String(body.groupId) : undefined;

      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        forbiddenMessage: 'אין הרשאה',
      });
      if (!access.ok) return access.response;

      if (groupId) {
        const grp = state.groups.find((g) => g.id === groupId);
        if (!grp || !canCoachManageGroup(session, grp)) {
          return NextResponse.json(
            { error: 'קבוצה לא חוקית או ללא הרשאה' },
            { status: 403 }
          );
        }
      }

      await updateTraineeAtomic(traineeId, (t) => ({ ...t, groupId }));

      return NextResponse.json({ ok: true });
    }

    // ז. יצירת קבוצת מתאמנים חדשה
    if (action === 'create-group') {
      const name = sanitizeText(body.name, 60);
      const color = sanitizeText(body.color, 25) || '#d67d09';
      if (!name) {
        return NextResponse.json({ error: 'חסר שם קבוצה' }, { status: 400 });
      }
      if (state.groups.length >= 60) {
        return NextResponse.json(
          { error: 'הגעת למכסת הקבוצות המקסימלית' },
          { status: 400 }
        );
      }

      const newGroup: TraineeGroup = {
        id: generateSecureId('grp'),
        name,
        color,
        ownerCoachId: session.id,
      };

      await updateServerMetaState((prev) => ({
        ...prev,
        groups: [...prev.groups, newGroup],
      }));

      return NextResponse.json({ ok: true, group: newGroup });
    }

    // ח. מחיקת קבוצה (ללא מחיקת המתאמנים שבה!)
    if (action === 'delete-group') {
      const groupId = String(body.groupId || '');
      const grp = state.groups.find((g) => g.id === groupId);
      if (!grp) {
        return NextResponse.json({ error: 'קבוצה לא נמצאה' }, { status: 404 });
      }
      if (!isSuperAdmin(session) && grp.ownerCoachId !== session.id) {
        return NextResponse.json(
          { error: 'אין הרשאה למחוק קבוצה זו' },
          { status: 403 }
        );
      }

      await deleteGroupOnServer(groupId);
      return NextResponse.json({ ok: true });
    }

    // ט. פעולה קבוצתית: הקצאת טמפלייט לכל חברי הקבוצה המורשים למאמן
    if (action === 'bulk-group-assign-template') {
      const groupId = String(body.groupId || '');
      const templateId = String(body.templateId || '');
      const dayType: DayType = body.dayType === 'rest' ? 'rest' : 'workout';
      const enableSplitIfRest = Boolean(body.enableSplitIfRest);
      const applyTemplateTolerance = Boolean(body.applyTemplateTolerance);
      const skipCustomized = Boolean(body.skipCustomized);

      const grp = state.groups.find((g) => g.id === groupId);
      if (!grp) {
        return NextResponse.json({ error: 'קבוצה לא נמצאה' }, { status: 404 });
      }
      if (!canCoachManageGroup(session, grp)) {
        return NextResponse.json(
          { error: 'אין הרשאה לקבוצה זו' },
          { status: 403 }
        );
      }

      const tpl = state.templates.find(
        (t) => t.id === templateId && canCoachViewTemplate(session, t)
      );
      if (!tpl) {
        return NextResponse.json(
          { error: 'טמפלייט לא נמצא' },
          { status: 404 }
        );
      }

      const groupTraineeIds = await getTraineeIdsInGroupOnServer(groupId);
      let updatedCount = 0;
      let skippedCount = 0;
      const updatedTraineeIds: string[] = [];
      const skippedTraineeIds: string[] = [];
      const bulkPushItems: CoachMealPushDispatchItem[] = [];
      const sanitizedTplRes = sanitizeNutritionTemplate(tpl, {
        fallbackId: tpl.id,
        fallbackName: tpl.name,
        forcedOwnerCoachId: tpl.ownerCoachId,
      });
      const rawBaseTemplate: NutritionTemplate = sanitizedTplRes.ok
        ? sanitizedTplRes.template
        : tpl;
      const baseTemplate: NutritionTemplate = {
        ...rawBaseTemplate,
        sourceTemplateId: rawBaseTemplate.id,
        customizedAfterAssign: false,
      };
      const tplTolerance = Math.round(
        sanitizeNumber(baseTemplate.tolerancePercent, 1, 30, 10)
      );

      const assignToday = israelTodayKey();
      await runBatched(groupTraineeIds, 6, async (tid) => {
        let assignNotice: PlanChangeNotice | null = null;
        let didMutate = false;
        let wasSkippedCustomized = false;
        const { next } = await updateTraineeAtomic(tid, (t) => {
          didMutate = false;
          wasSkippedCustomized = false;
          assignNotice = null;
          if (t.groupId !== groupId || !canCoachAccessTrainee(session, t)) {
            return t;
          }
          const prevTemplate =
            dayType === 'workout' ? t.workoutTemplate : t.restTemplate;
          const customizationCheckPlan =
            dayType === 'workout'
              ? t.workoutTemplate
              : t.enableWorkoutRestSplit
              ? t.restTemplate
              : t.workoutTemplate;
          if (
            skipCustomized &&
            isTraineePlanLikelyCustomized(customizationCheckPlan, state.templates)
          ) {
            wasSkippedCustomized = true;
            return t;
          }
          const cloned = JSON.parse(
            JSON.stringify(baseTemplate)
          ) as NutritionTemplate;
          didMutate = true;
          const nextSplit =
            dayType === 'rest' && enableSplitIfRest
              ? true
              : t.enableWorkoutRestSplit;
          const mirrorUnifiedRest =
            !nextSplit && dayType === 'workout'
              ? {
                  restTemplate: JSON.parse(
                    JSON.stringify(cloned)
                  ) as NutritionTemplate,
                }
              : {};
          const nextT: TraineeProfile = {
            ...t,
            ...(applyTemplateTolerance ? { tolerancePercent: tplTolerance } : {}),
            ...(dayType === 'rest' && enableSplitIfRest
              ? { enableWorkoutRestSplit: true }
              : {}),
            ...(dayType === 'workout'
              ? { workoutTemplate: cloned, ...mirrorUnifiedRest }
              : { restTemplate: cloned }),
          };
          assignNotice = buildPlanChangeNotice(t, nextT, {
            coachName: session.name,
            today: assignToday,
            templateName: baseTemplate.name,
            inboxOnly: !shouldNotifyTraineeCoachMealChange(t),
          });
          return assignNotice
            ? { ...nextT, pushHistory: prependTraineePushHistory(t.pushHistory, assignNotice.historyEntry) }
            : nextT;
        });
        if (wasSkippedCustomized) {
          skippedCount += 1;
          skippedTraineeIds.push(tid);
        } else if (didMutate && next) {
          updatedCount += 1;
          updatedTraineeIds.push(tid);
        }
        const sentAssignNotice = assignNotice as PlanChangeNotice | null;
        if (didMutate && next && sentAssignNotice) {
          bulkPushItems.push(
            planNoticePushItem(sentAssignNotice, next, session.name, assignToday, request.nextUrl.origin)
          );
        }
      });

      if (bulkPushItems.length > 0) {
        const pushTask = dispatchCoachMealChangePushes(bulkPushItems);
        try {
          waitUntil(pushTask);
        } catch {
          // ignore outside Vercel lifecycle
        }
      }

      return NextResponse.json({
        ok: true,
        updatedCount,
        skippedCount,
        updatedTraineeIds,
        skippedTraineeIds,
        appliedTemplate: baseTemplate,
        dayType,
        enableSplitApplied: Boolean(enableSplitIfRest && dayType === 'rest'),
        appliedTolerancePercent: applyTemplateTolerance ? tplTolerance : undefined,
      });
    }

    // י. פעולה קבוצתית: שיתוף כל חברי הקבוצה שבבעלות המאמן עם מאמן שותף נוסף
    if (action === 'bulk-group-share-coach') {
      const groupId = String(body.groupId || '');
      const targetCoachId = String(body.targetCoachId || '');

      const grp = state.groups.find((g) => g.id === groupId);
      if (!grp) {
        return NextResponse.json({ error: 'קבוצה לא נמצאה' }, { status: 404 });
      }
      if (!canCoachManageGroup(session, grp)) {
        return NextResponse.json(
          { error: 'אין הרשאה לקבוצה זו' },
          { status: 403 }
        );
      }

      const validCoach =
        targetCoachId === 'coach-admin' ||
        state.coaches.some(
          (c) => c.id === targetCoachId && c.status === 'active'
        );
      if (!validCoach) {
        return NextResponse.json(
          { error: 'מאמן יעד לא פעיל' },
          { status: 400 }
        );
      }

      const groupTraineeIds = await getTraineeIdsInGroupOnServer(groupId);
      let sharedCount = 0;

      await runBatched(groupTraineeIds, 6, async (tid) => {
        await updateTraineeAtomic(tid, (t) => {
          // בדיקת בעלות פרטנית על כל מתאמן בקבוצה!
          if (
            t.groupId !== groupId ||
            !isPrimaryOwnerOfTrainee(session, t) ||
            t.primaryCoachId === targetCoachId
          ) {
            return t;
          }
          sharedCount++;
          const nextShared = Array.from(
            new Set([...(t.sharedCoachIds || []), targetCoachId])
          );
          return { ...t, sharedCoachIds: nextShared };
        });
      });

      return NextResponse.json({ ok: true, sharedCount });
    }

    // יא. עדכון סטטוס מתאמן (אישור pending / חסימה / הפעלה) - בעלים ראשי או מנהל ראשי בלבד!
    if (action === 'update-trainee-status') {
      const traineeId = String(body.traineeId || '');
      const status = body.status as AccountStatus;
      if (status !== 'active' && status !== 'pending' && status !== 'paused') {
        return NextResponse.json({ error: 'סטטוס חשבון לא חוקי' }, { status: 400 });
      }
      const assignPrimaryCoachId = body.primaryCoachId
        ? String(body.primaryCoachId)
        : undefined;
      if (
        assignPrimaryCoachId &&
        isSuperAdmin(session) &&
        assignPrimaryCoachId !== 'coach-admin' &&
        !state.coaches.some((c) => c.id === assignPrimaryCoachId)
      ) {
        return NextResponse.json(
          { error: 'מאמן היעד לא נמצא במערכת' },
          { status: 400 }
        );
      }

      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        primaryOwnerOnly: true,
        forbiddenMessage:
          'רק המאמן הראשי של המתאמן או המנהל הראשי רשאים לשנות סטטוס מנוי',
      });
      if (!access.ok) return access.response;

      await updateTraineeAtomic(traineeId, (t) => {
        const ownershipChanged = Boolean(
          isSuperAdmin(session) &&
            assignPrimaryCoachId &&
            assignPrimaryCoachId !== t.primaryCoachId
        );
        return {
          ...t,
          status,
          ...(status === 'paused' || ownershipChanged
            ? { sessionVersion: Math.max(1, Number(t.sessionVersion) || 1) + 1 }
            : {}),
          ...(isSuperAdmin(session) && assignPrimaryCoachId
            ? { primaryCoachId: assignPrimaryCoachId }
            : {}),
        };
      });

      return NextResponse.json({ ok: true });
    }

    // יא-2. ניתוק מתאמן מרחוק מכל המכשירים המחוברים (Force Logout ללא חסימת חשבון)
    if (action === 'force-logout-trainee') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        primaryOwnerOnly: true,
        forbiddenMessage:
          'רק המאמן הראשי של המתאמן או המנהל הראשי רשאים לנתק מתאמן מרחוק',
      });
      if (!access.ok) return access.response;

      const { next } = await updateTraineeAtomic(traineeId, (t) => ({
        ...t,
        sessionVersion: Math.max(1, Number(t.sessionVersion) || 1) + 1,
      }));

      return NextResponse.json({
        ok: true,
        sessionVersion: next?.sessionVersion || 2,
      });
    }

    // יא-3. איפוס מתאמן כהתחברות ראשונה מחדש (איפוס Onboarding + ניתוק סשן פעיל להצגה בכניסה הבאה)
    if (action === 'coach-reset-trainee-onboarding') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        primaryOwnerOnly: true,
        forbiddenMessage:
          'רק המאמן הראשי של המתאמן או המנהל הראשי רשאים להגדיר התחברות ראשונה מחדש',
      });
      if (!access.ok) return access.response;

      const resetOnboarding: TraineeOnboardingData = {
        completed: false,
        measurementsCompleted: false,
        dietaryPreferences: [],
        favoriteMustHaveFoods: [],
        dislikedOrAllergies: [],
        eatingChallenges: [],
      };

      const { next } = await updateTraineeAtomic(traineeId, (t) => ({
        ...t,
        onboarding: resetOnboarding,
        lastSeenAt: undefined,
        sessionVersion: Math.max(1, Number(t.sessionVersion) || 1) + 1,
      }));

      return NextResponse.json({
        ok: true,
        sessionVersion: next?.sessionVersion || 2,
        onboarding: resetOnboarding,
      });
    }

    // יב. איפוס אימייל וסיסמה למתאמן - בעלים ראשי או מנהל ראשי בלבד!
    if (action === 'coach-update-credentials') {
      const traineeId = String(body.traineeId || '');
      const access = await requireAccessibleTraineeForCoach(session, traineeId, {
        primaryOwnerOnly: true,
        forbiddenMessage: 'אין הרשאה לאפס סיסמה למתאמן זה',
      });
      if (!access.ok) return access.response;

      const newEmail = sanitizeText(body.email, 120).toLowerCase();
      const rawPassword =
        typeof body.password === 'string' ? body.password.trim() : '';

      if (newEmail && !SIMPLE_EMAIL_RE.test(newEmail)) {
        return NextResponse.json(
          { error: 'כתובת האימייל אינה תקינה' },
          { status: 400 }
        );
      }
      if (rawPassword && rawPassword.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: PASSWORD_TOO_SHORT_MESSAGE_HE },
          { status: 400 }
        );
      }

      if (newEmail && newEmail !== (access.trainee.email || '').toLowerCase()) {
        const coachConflict =
          newEmail === state.coachEmail.toLowerCase() ||
          state.coaches.some((c) => c.email.toLowerCase() === newEmail);
        if (coachConflict) {
          return NextResponse.json(
            { error: 'כתובת האימייל כבר קיימת במערכת' },
            { status: 409 }
          );
        }
        const emailCheck = await checkTraineeEmailExistsOnServer(newEmail);
        if (emailCheck.dbUnavailable) {
          return NextResponse.json(
            { error: emailCheck.dbError || 'מסד הנתונים עמוס כרגע', transient: true },
            { status: 503 }
          );
        }
        if (emailCheck.exists) {
          return NextResponse.json(
            { error: 'כתובת האימייל כבר קיימת אצל מתאמן אחר' },
            { status: 409 }
          );
        }
      }

      await updateTraineeAtomic(traineeId, (t) => {
        const emailChanged = Boolean(newEmail && newEmail !== (t.email || '').toLowerCase());
        const passwordChanged = Boolean(rawPassword);
        return {
          ...t,
          email: newEmail || t.email,
          password: rawPassword ? hashPassword(rawPassword) : t.password,
          ...(emailChanged || passwordChanged
            ? { sessionVersion: Math.max(1, Number(t.sessionVersion) || 1) + 1 }
            : {}),
        };
      });

      return NextResponse.json({ ok: true });
    }

    // יג. מחיקת מתאמן - בעלים ראשי או מנהל ראשי בלבד!
    if (action === 'coach-delete-trainee') {
      const deleteTraineeId = String(body.deleteTraineeId || '');
      const access = await requireAccessibleTraineeForCoach(
        session,
        deleteTraineeId,
        {
          primaryOwnerOnly: true,
          forbiddenMessage: 'רק המאמן הראשי או המנהל הראשי רשאים למחוק מתאמן',
        }
      );
      if (!access.ok) return access.response;

      await deleteTraineeOnServer(deleteTraineeId);
      return NextResponse.json({ ok: true });
    }

    // יד. שמירה / יצירה / שכפול של טמפלייט תזונה (אכיפת בעלות Global מול Personal)
    if (action === 'save-template') {
      const incomingTpl = body.template as NutritionTemplate | undefined;
      if (!incomingTpl || !incomingTpl.id || !Array.isArray(incomingTpl.meals)) {
        return NextResponse.json({ error: 'טמפלייט לא תקין' }, { status: 400 });
      }
      if (
        isReservedSystemTemplateId(incomingTpl.id) ||
        !isValidTemplateId(incomingTpl.id)
      ) {
        return NextResponse.json(
          { error: 'מזהה טמפלייט לא תקין או שמור למערכת' },
          { status: 400 }
        );
      }
      const expectedUpdatedAt =
        typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt.trim()
          ? body.expectedUpdatedAt.trim()
          : undefined;
      const expectedBaseHash =
        typeof body.expectedBaseHash === 'string' && body.expectedBaseHash.trim()
          ? body.expectedBaseHash.trim()
          : undefined;
      const forceOverwrite = Boolean(body.forceOverwrite);
      const syncLinkedTrainees = Boolean(body.syncLinkedTrainees);

      const existing = state.templates.find((t) => t.id === incomingTpl.id);
      if (existing && !canCoachEditTemplate(session, existing)) {
        return NextResponse.json(
          {
            error:
              'טמפלייט מערכתי ראשי מוגן לעריכה ע"י המנהל הראשי בלבד. ניתן ללחוץ על "שכפל לטמפלייטים שלי".',
          },
          { status: 403 }
        );
      }

      const sanitized = sanitizeNutritionTemplate(incomingTpl, {
        requireName: true,
        requireValidId: true,
        forcedOwnerCoachId: existing
          ? existing.ownerCoachId || 'coach-admin'
          : session.id,
      });
      if (!sanitized.ok) {
        return NextResponse.json({ error: sanitized.error }, { status: 400 });
      }
      let stampedTemplate = sanitized.template;
      let conflictLatestTemplate: NutritionTemplate | undefined;
      let duplicateConflictTemplate: NutritionTemplate | undefined;
      let previousLiveExisting: NutritionTemplate | undefined;

      try {
        await updateServerMetaState((prev) => {
          const liveExisting = prev.templates.find(
            (t) => t.id === stampedTemplate.id
          );
          if (liveExisting && !canCoachEditTemplate(session, liveExisting)) {
            throw new Error('TEMPLATE_FORBIDDEN');
          }
          if (!forceOverwrite && liveExisting) {
            const liveHash = computeNutritionTemplateConflictHash(liveExisting);
            const tsMismatch = Boolean(
              expectedUpdatedAt &&
                liveExisting.updatedAt &&
                liveExisting.updatedAt !== expectedUpdatedAt
            );
            const hashMismatch = Boolean(
              expectedBaseHash && liveHash !== expectedBaseHash
            );
            if (tsMismatch || hashMismatch) {
              conflictLatestTemplate = liveExisting;
              throw new Error('TEMPLATE_CONFLICT');
            }
          }
          if (
            !forceOverwrite &&
            !liveExisting &&
            (expectedUpdatedAt || expectedBaseHash)
          ) {
            throw new Error('TEMPLATE_DELETED_CONFLICT');
          }
          const targetOwnerId = liveExisting
            ? liveExisting.ownerCoachId || 'coach-admin'
            : session.id;
          const normalizeTplName = (s: string) =>
            s.trim().replace(/\s+/g, ' ').toLowerCase();
          const normalizedNewName = normalizeTplName(stampedTemplate.name);
          const duplicateByName = prev.templates.find(
            (t) =>
              t.id !== stampedTemplate.id &&
              !isReservedSystemTemplateId(t.id) &&
              (t.ownerCoachId || 'coach-admin') === targetOwnerId &&
              normalizeTplName(t.name) === normalizedNewName
          );
          if (duplicateByName) {
            duplicateConflictTemplate = duplicateByName;
            throw new Error('TEMPLATE_DUPLICATE_NAME');
          }
          previousLiveExisting = liveExisting;
          const prevTs = liveExisting?.updatedAt
            ? Date.parse(liveExisting.updatedAt)
            : 0;
          const nextMs = Number.isFinite(prevTs)
            ? Math.max(Date.now(), prevTs + 1)
            : Date.now();
          stampedTemplate = {
            ...stampedTemplate,
            ownerCoachId: targetOwnerId,
            updatedAt: new Date(nextMs).toISOString(),
          };
          return {
            ...prev,
            templates: liveExisting
              ? prev.templates.map((t) =>
                  t.id === stampedTemplate.id ? stampedTemplate : t
                )
              : [...prev.templates, stampedTemplate],
          };
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'TEMPLATE_FORBIDDEN') {
          return NextResponse.json(
            { error: 'אין הרשאה לערוך טמפלייט זה' },
            { status: 403 }
          );
        }
        if (err instanceof Error && err.message === 'TEMPLATE_CONFLICT') {
          return NextResponse.json(
            {
              error:
                'הטמפלייט עודכן על ידי משתמש אחר בזמן שערכת אותו. טען את הגרסה החדשה או בחר לדרוס.',
              conflict: true,
              code: 'TEMPLATE_CONFLICT',
              latestTemplate: conflictLatestTemplate,
            },
            { status: 409 }
          );
        }
        if (err instanceof Error && err.message === 'TEMPLATE_DELETED_CONFLICT') {
          return NextResponse.json(
            {
              error:
                'הטמפלייט נמחק בשרת בזמן שערכת אותו. שמור אותו כטמפלייט חדש או חזור לספרייה.',
              conflict: true,
              code: 'TEMPLATE_DELETED_CONFLICT',
            },
            { status: 409 }
          );
        }
        if (err instanceof Error && err.message === 'TEMPLATE_DUPLICATE_NAME') {
          return NextResponse.json(
            {
              error: `כבר קיים טמפלייט בשם "${
                duplicateConflictTemplate?.name || stampedTemplate.name
              }" בספרייה שלך. בחר שם אחר או עדכן את הטמפלייט הקיים.`,
              code: 'TEMPLATE_DUPLICATE_NAME',
              duplicateTemplateId: duplicateConflictTemplate?.id,
            },
            { status: 409 }
          );
        }
        throw err;
      }

      const syncedTraineeIds: string[] = [];
      const syncedPlansDelta: Array<{
        traineeId: string;
        workoutTemplate?: NutritionTemplate;
        restTemplate?: NutritionTemplate;
        targetHistory?: TraineeProfile['targetHistory'];
      }> = [];
      if (syncLinkedTrainees && previousLiveExisting) {
        const baseRefList = [previousLiveExisting];
        const candidateIds = await getTraineeIdsForCoachOnServer(
          session.id,
          isSuperAdmin(session)
        );
        const syncPushItems: CoachMealPushDispatchItem[] = [];
        const syncToday = israelTodayKey();

        await runBatched(candidateIds, 6, async (tid) => {
          let syncedDeltaEntry:
            | {
                traineeId: string;
                workoutTemplate?: NutritionTemplate;
                restTemplate?: NutritionTemplate;
              }
            | null = null;
          const pendingPushes: CoachMealPushDispatchItem[] = [];

          const { next } = await updateTraineeAtomic(tid, (t) => {
            syncedDeltaEntry = null;
            pendingPushes.length = 0;
            if (!canCoachAccessTrainee(session, t)) {
              return t;
            }
            const workoutLinked =
              t.workoutTemplate?.sourceTemplateId === stampedTemplate.id &&
              !isTraineePlanLikelyCustomized(t.workoutTemplate, baseRefList);
            const restLinked =
              Boolean(t.enableWorkoutRestSplit) &&
              t.restTemplate?.sourceTemplateId === stampedTemplate.id &&
              !isTraineePlanLikelyCustomized(t.restTemplate, baseRefList);

            if (!workoutLinked && !restLinked) {
              return t;
            }

            const makePlanClone = (
              targetDay: DayType,
              prevPlan: NutritionTemplate | undefined
            ): NutritionTemplate => ({
              ...(JSON.parse(JSON.stringify(stampedTemplate)) as NutritionTemplate),
              dayType: targetDay,
              tolerancePercent:
                prevPlan?.tolerancePercent ?? t.tolerancePercent ?? 10,
              sourceTemplateId: stampedTemplate.id,
              customizedAfterAssign: false,
            });

            const nextWorkout = workoutLinked
              ? makePlanClone('workout', t.workoutTemplate)
              : undefined;
            const nextRest = restLinked
              ? makePlanClone('rest', t.restTemplate)
              : !t.enableWorkoutRestSplit && nextWorkout
              ? makePlanClone('rest', t.restTemplate)
              : undefined;

            syncedDeltaEntry = {
              traineeId: t.id,
              ...(nextWorkout ? { workoutTemplate: nextWorkout } : {}),
              ...(nextRest ? { restTemplate: nextRest } : {}),
            };

            const nextT: TraineeProfile = {
              ...t,
              ...(nextWorkout ? { workoutTemplate: nextWorkout } : {}),
              ...(nextRest ? { restTemplate: nextRest } : {}),
            };
            // one notice for the whole sync (workout and rest together)
            const syncNotice = buildPlanChangeNotice(t, nextT, {
              coachName: session.name,
              today: syncToday,
              inboxOnly: !shouldNotifyTraineeCoachMealChange(t),
            });
            if (!syncNotice) return nextT;
            pendingPushes.push(
              planNoticePushItem(syncNotice, t, session.name, syncToday, request.nextUrl.origin)
            );
            return { ...nextT, pushHistory: prependTraineePushHistory(t.pushHistory, syncNotice.historyEntry) };
          });

          if (syncedDeltaEntry && next) {
            syncedTraineeIds.push(tid);
            syncedPlansDelta.push({
              ...(syncedDeltaEntry as {
                traineeId: string;
                workoutTemplate?: NutritionTemplate;
                restTemplate?: NutritionTemplate;
              }),
              targetHistory: (next as TraineeProfile).targetHistory || [],
            });
            for (const p of pendingPushes) {
              syncPushItems.push({ ...p, trainee: next });
            }
          }
        });

        if (syncPushItems.length > 0) {
          const pushTask = dispatchCoachMealChangePushes(syncPushItems);
          try {
            waitUntil(pushTask);
          } catch {
            // ignore outside Vercel lifecycle
          }
        }
      }

      return NextResponse.json({
        ok: true,
        template: stampedTemplate,
        baseHash: computeNutritionTemplateConflictHash(stampedTemplate),
        syncedTraineeIds,
        ...(syncedPlansDelta.length > 0 ? { syncedPlansDelta } : {}),
      });
    }

    // טו. מחיקת טמפלייט אישי
    if (action === 'delete-template') {
      const templateId = String(body.templateId || '');
      if (
        !templateId ||
        isReservedSystemTemplateId(templateId) ||
        !isValidTemplateId(templateId)
      ) {
        return NextResponse.json({ error: 'מזהה טמפלייט לא תקין' }, { status: 400 });
      }
      const existing = state.templates.find((t) => t.id === templateId);
      if (!existing) {
        return NextResponse.json({ error: 'טמפלייט לא נמצא' }, { status: 404 });
      }
      if (!canCoachEditTemplate(session, existing)) {
        return NextResponse.json(
          { error: 'אין הרשאה למחוק טמפלייט זה' },
          { status: 403 }
        );
      }
      if (isSystemOwnedTemplate(existing)) {
        const remainingSystemTemplates = state.templates.filter(
          (t) =>
            t.id !== templateId &&
            isSystemOwnedTemplate(t) &&
            !isReservedSystemTemplateId(t.id)
        );
        if (remainingSystemTemplates.length === 0) {
          return NextResponse.json(
            { error: 'לא ניתן למחוק את התבנית המערכתית האחרונה במערכת' },
            { status: 400 }
          );
        }
      }
      try {
        await deleteTemplateOnServer(templateId, {
          blockIfLastSystemTemplate: true,
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'LAST_SYSTEM_TEMPLATE') {
          return NextResponse.json(
            { error: 'לא ניתן למחוק את התבנית המערכתית האחרונה במערכת' },
            { status: 400 }
          );
        }
        if (err instanceof Error && err.message === 'TEMPLATE_NOT_FOUND') {
          return NextResponse.json({ error: 'טמפלייט לא נמצא' }, { status: 404 });
        }
        throw err;
      }

      const candidateIds = await getTraineeIdsForCoachOnServer(
        session.id,
        isSuperAdmin(session)
      );
      const unlinkedTraineeIds: string[] = [];
      await runBatched(candidateIds, 6, async (tid) => {
        let didUnlink = false;
        await updateTraineeAtomic(tid, (t) => {
          didUnlink = false;
          if (!canCoachAccessTrainee(session, t)) return t;
          const wLinked = t.workoutTemplate?.sourceTemplateId === templateId;
          const rLinked = t.restTemplate?.sourceTemplateId === templateId;
          if (!wLinked && !rLinked) return t;
          didUnlink = true;
          const unlinkPlan = (tpl: NutritionTemplate): NutritionTemplate => {
            const { sourceTemplateId: _drop, ...rest } = tpl;
            return {
              ...rest,
              customizedAfterAssign: tpl.customizedAfterAssign ?? true,
            };
          };
          return {
            ...t,
            ...(wLinked ? { workoutTemplate: unlinkPlan(t.workoutTemplate) } : {}),
            ...(rLinked ? { restTemplate: unlinkPlan(t.restTemplate) } : {}),
          };
        });
        if (didUnlink) {
          unlinkedTraineeIds.push(tid);
        }
      });

      return NextResponse.json({ ok: true, unlinkedTraineeIds });
    }

    // =========================================================================
    // 3. פעולות מנהל ראשי בלבד (Super Admin Only - ניהול מאמנים)
    // =========================================================================
    if (!isSuperAdmin(session)) {
      return NextResponse.json(
        { error: 'פעולה זו מורשית למנהל הראשי בלבד' },
        { status: 403 }
      );
    }

    if (action === 'admin-create-coach') {
      const name = sanitizeText(body.name, 80);
      const email = sanitizeText(body.email, 120).toLowerCase();
      const providedPassword =
        typeof body.password === 'string' ? body.password.trim() : '';
      // No shared default password: when none is given, issue a random temporary one.
      const passwordWasGenerated = !providedPassword;
      const rawPassword = providedPassword || generateTemporaryPassword();
      const phone = sanitizeText(body.phone, 30);
      const inviteCode = sanitizeText(body.inviteCode, 30).toUpperCase();

      if (!name || !email || !SIMPLE_EMAIL_RE.test(email) || !inviteCode) {
        return NextResponse.json(
          { error: 'נא למלא שם, אימייל תקין וקוד הזמנה אישי למאמן' },
          { status: 400 }
        );
      }
      if (rawPassword.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: PASSWORD_TOO_SHORT_MESSAGE_HE },
          { status: 400 }
        );
      }

      const coachEmailExists =
        email === state.coachEmail.toLowerCase() ||
        state.coaches.some((c) => c.email.toLowerCase() === email);
      if (coachEmailExists) {
        return NextResponse.json(
          { error: 'כתובת האימייל כבר קיימת במערכת' },
          { status: 409 }
        );
      }
      const traineeEmailCheck = await checkTraineeEmailExistsOnServer(email);
      if (traineeEmailCheck.dbUnavailable) {
        return NextResponse.json(
          { error: traineeEmailCheck.dbError || 'מסד הנתונים עמוס כרגע', transient: true },
          { status: 503 }
        );
      }
      if (traineeEmailCheck.exists) {
        return NextResponse.json(
          { error: 'כתובת האימייל כבר קיימת במערכת' },
          { status: 409 }
        );
      }

      const codeExists =
        inviteCode === state.coachInviteCode.toUpperCase() ||
        state.coaches.some((c) => c.inviteCode.toUpperCase() === inviteCode);

      if (codeExists) {
        return NextResponse.json(
          { error: 'קוד ההזמנה הזה כבר תפוס ע"י מאמן אחר' },
          { status: 409 }
        );
      }

      const newCoach: CoachProfile = {
        id: generateSecureId('coach'),
        email,
        password: hashPassword(rawPassword),
        name,
        avatar: name.charAt(0) || 'מ',
        phone,
        inviteCode,
        status: 'active',
        sessionVersion: 1,
      };

      const nextState = await updateServerMetaState((prev) => ({
        ...prev,
        coaches: [...prev.coaches, newCoach],
      }));

      return NextResponse.json({
        ok: true,
        coach: sanitizeCoachForClient(newCoach),
        coachDirectory: buildCoachDirectory(nextState),
        ...(passwordWasGenerated ? { temporaryPassword: rawPassword } : {}),
      });
    }

    if (action === 'admin-update-coach-status') {
      const coachId = String(body.coachId || '');
      if (!state.coaches.some((c) => c.id === coachId)) {
        return NextResponse.json({ error: 'מאמן לא נמצא' }, { status: 404 });
      }
      const status = body.status === 'paused' ? 'paused' : 'active';

      const nextState = await updateServerMetaState((prev) => ({
        ...prev,
        coaches: prev.coaches.map((c) =>
          c.id === coachId
            ? {
                ...c,
                status,
                ...(status === 'paused'
                  ? { sessionVersion: Math.max(1, Number(c.sessionVersion) || 1) + 1 }
                  : {}),
              }
            : c
        ),
      }));

      return NextResponse.json({
        ok: true,
        coachDirectory: buildCoachDirectory(nextState),
      });
    }

    if (action === 'admin-force-logout-coach') {
      const coachId = String(body.coachId || '');
      const targetCoach = state.coaches.find((c) => c.id === coachId);
      if (!targetCoach) {
        return NextResponse.json({ error: 'מאמן לא נמצא' }, { status: 404 });
      }
      let nextSessionVersion = Math.max(1, Number(targetCoach.sessionVersion) || 1) + 1;

      await updateServerMetaState((prev) => ({
        ...prev,
        coaches: prev.coaches.map((c) => {
          if (c.id !== coachId) return c;
          nextSessionVersion = Math.max(1, Number(c.sessionVersion) || 1) + 1;
          return { ...c, sessionVersion: nextSessionVersion };
        }),
      }));

      return NextResponse.json({ ok: true, sessionVersion: nextSessionVersion });
    }

    if (action === 'admin-update-app-policy') {
      const blockedUpTo = Math.round(
        sanitizeNumber(body.androidBlockedUpToVersionCode, 0, 99999999, 0)
      );
      const latestCodeRaw =
        body.androidLatestVersionCode !== undefined &&
        body.androidLatestVersionCode !== '' &&
        body.androidLatestVersionCode !== null
          ? Math.round(sanitizeNumber(body.androidLatestVersionCode, 0, 99999999, 0))
          : undefined;
      const latestNameRaw = sanitizeText(body.androidLatestVersionName, 40);
      const rawUrl =
        typeof body.androidApkDownloadUrl === 'string'
          ? body.androidApkDownloadUrl.trim().slice(0, 500)
          : '';
      if (
        rawUrl &&
        !rawUrl.startsWith('/') &&
        !/^https?:\/\//i.test(rawUrl)
      ) {
        return NextResponse.json(
          { error: 'קישור ה-APK חייב להתחיל ב-https:// או ב-/ (נתיב יחסי בשרת)' },
          { status: 400 }
        );
      }
      const releaseNotesRaw = sanitizeText(body.androidReleaseNotes, 400);
      const apkSizeRaw =
        body.androidApkSizeBytes !== undefined &&
        body.androidApkSizeBytes !== null &&
        Number(body.androidApkSizeBytes) > 0
          ? Math.round(
              sanitizeNumber(body.androidApkSizeBytes, 0, 200_000_000, 0)
            )
          : undefined;

      const nextPolicy: AppReleasePolicy = {
        androidBlockedUpToVersionCode: blockedUpTo,
        androidLatestVersionCode:
          latestCodeRaw && latestCodeRaw > 0 ? latestCodeRaw : undefined,
        androidLatestVersionName: latestNameRaw || undefined,
        androidApkDownloadUrl: rawUrl || undefined,
        androidApkSizeBytes: apkSizeRaw,
        androidReleaseNotes: releaseNotesRaw || undefined,
        updatedAt: new Date().toISOString(),
      };

      await updateServerMetaState((prev) => ({
        ...prev,
        appReleasePolicy: nextPolicy,
      }));

      return NextResponse.json({
        ok: true,
        appReleasePolicy: nextPolicy,
      });
    }

    if (action === 'admin-update-coach-credentials') {
      const coachId = String(body.coachId || '');
      const targetCoach = state.coaches.find((c) => c.id === coachId);
      if (!targetCoach) {
        return NextResponse.json({ error: 'מאמן לא נמצא' }, { status: 404 });
      }
      const newEmail = sanitizeText(body.email, 120).toLowerCase();
      const rawPassword =
        typeof body.password === 'string' ? body.password.trim() : '';
      const newInviteCode = sanitizeText(body.inviteCode, 30).toUpperCase();

      if (newEmail && !SIMPLE_EMAIL_RE.test(newEmail)) {
        return NextResponse.json(
          { error: 'כתובת האימייל אינה תקינה' },
          { status: 400 }
        );
      }
      if (rawPassword && rawPassword.length < MIN_PASSWORD_LENGTH) {
        return NextResponse.json(
          { error: PASSWORD_TOO_SHORT_MESSAGE_HE },
          { status: 400 }
        );
      }

      if (newEmail && newEmail !== targetCoach.email.toLowerCase()) {
        const coachConflict =
          newEmail === state.coachEmail.toLowerCase() ||
          state.coaches.some((c) => c.id !== coachId && c.email.toLowerCase() === newEmail);
        if (coachConflict) {
          return NextResponse.json(
            { error: 'כתובת האימייל כבר קיימת אצל מאמן אחר' },
            { status: 409 }
          );
        }
        const traineeCheck = await checkTraineeEmailExistsOnServer(newEmail);
        if (traineeCheck.dbUnavailable) {
          return NextResponse.json(
            { error: traineeCheck.dbError || 'מסד הנתונים עמוס כרגע', transient: true },
            { status: 503 }
          );
        }
        if (traineeCheck.exists) {
          return NextResponse.json(
            { error: 'כתובת האימייל כבר קיימת אצל מתאמן' },
            { status: 409 }
          );
        }
      }

      if (newInviteCode && newInviteCode !== targetCoach.inviteCode.toUpperCase()) {
        const codeTaken =
          newInviteCode === state.coachInviteCode.toUpperCase() ||
          state.coaches.some(
            (c) => c.id !== coachId && c.inviteCode.toUpperCase() === newInviteCode
          );
        if (codeTaken) {
          return NextResponse.json(
            { error: 'קוד ההזמנה הזה כבר תפוס ע"י מאמן אחר' },
            { status: 409 }
          );
        }
      }

      await updateServerMetaState((prev) => ({
        ...prev,
        coaches: prev.coaches.map((c) => {
          if (c.id !== coachId) return c;
          const emailChanged = Boolean(newEmail && newEmail !== c.email.toLowerCase());
          const passwordChanged = Boolean(rawPassword);
          return {
            ...c,
            email: newEmail || c.email,
            inviteCode: newInviteCode || c.inviteCode,
            password: rawPassword ? hashPassword(rawPassword) : c.password,
            ...(emailChanged || passwordChanged
              ? { sessionVersion: Math.max(1, Number(c.sessionVersion) || 1) + 1 }
              : {}),
          };
        }),
      }));

      return NextResponse.json({ ok: true });
    }

    if (action === 'admin-delete-coach') {
      const coachId = String(body.coachId || '');
      if (coachId === 'coach-admin') {
        return NextResponse.json(
          { error: 'לא ניתן למחוק את המנהל הראשי' },
          { status: 400 }
        );
      }
      if (!state.coaches.some((c) => c.id === coachId)) {
        return NextResponse.json({ error: 'מאמן לא נמצא' }, { status: 404 });
      }
      const nextState = await deleteCoachWithOrphanProtection(coachId);
      return NextResponse.json({
        ok: true,
        coachDirectory: buildCoachDirectory(nextState),
      });
    }

    if (action === 'coach-update-invite-code') {
      const cleanCode =
        sanitizeText(body.inviteCode, 40).toUpperCase() || 'SPOT2026';
      await updateServerMetaState((prev) => ({
        ...prev,
        coachInviteCode: cleanCode,
      }));
      return NextResponse.json({ ok: true, coachInviteCode: cleanCode });
    }

    return NextResponse.json({ error: 'פעולה לא חוקית' }, { status: 400 });
  } catch (err) {
    if (err instanceof BadJsonBodyError) {
      ctx.setErrorCode('BAD_JSON_BODY', 'גוף הבקשה אינו JSON תקין');
      return NextResponse.json({ error: 'גוף הבקשה אינו תקין' }, { status: 400 });
    }
    console.error('[POST /api/data Error]:', err);
    const rawMsg = err instanceof Error ? err.message : '';
    const isConflict = rawMsg.includes('CONCURRENT_CONFLICT');
    const isTransientDb =
      !isConflict &&
      /57014|statement timeout|fetch failed|ECONNRESET|ETIMEDOUT|502|503|504/i.test(rawMsg);
    ctx.setErrorCode(
      isConflict ? 'DATA_CAS_CONFLICT' : isTransientDb ? 'DB_UNAVAILABLE' : 'DATA_POST_ERROR',
      rawMsg
    );
    return NextResponse.json(
      {
        error: rawMsg
          ? diagnoseSupabaseError(rawMsg)
          : 'שגיאת שרת בשמירת נתונים',
        ...(isConflict ? { conflict: true } : {}),
        ...(isTransientDb || isConflict ? { transient: true } : {}),
      },
      { status: isConflict ? 409 : isTransientDb ? 503 : 500 }
    );
  }
}

export const POST = withTelemetryHandler('/api/data', async (request, ctx) => {
  const response = await handleDataPost(request, ctx);
  return response;
});
