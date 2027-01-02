'use client';

import { clearLoggedFoodsCache } from '@/lib/loggedFoodsClient';
import { setFoodClipboard } from '@/lib/foodClipboard';
import { noteAfterMove, refsPresentInTarget, removeCutSources, removeMovedPhotos, type MealMove, type MealMoveOutcome } from '@/lib/mealClipboard';
import { notifyAiCompleteness } from '@/lib/aiCompleteness';
import { clearStepsHistoryCache } from '@/lib/stepsHistoryClient';
import { clearMealHistoryCache, mealHistoryCacheKey, putFullMealHistory } from '@/lib/mealHistoryCache';
import { applyWeighIn } from '@/lib/weightHistory';
import { readDayStepsState, writeDayStepsState } from '@/lib/stepsOverride';
import { conflictBasesForSave, mealRollbackResult, type MealRollbackResult } from '@/lib/mealHistoryMerge';
import { getClientDeviceId } from '@/lib/clientDeviceId';
import { buildDayBase, buildFullSaveBases } from '@/lib/staleMerge';
import { requestDecision } from '@/lib/decisionPrompt';
import { buildConflictDialogDetail, toLiteItems, type ConflictServerDetail } from '@/lib/conflictDetail';
import {
  coachConflictKey,
  recentCoachConflictChoice,
  rememberCoachConflictChoice,
} from '@/lib/coachConflictDecision';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Modal } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  extractGranularTraineeMutation,
  mergeHydratedTraineeFieldsForRoster,
  keepOlderLogs,
} from '@/lib/traineeSanitize';
import {
  applyPendingOutboxOverlayToTrainees,
  claimOutboxItem,
  clearOfflineOutbox,
  discardDeadLetterOutboxItems,
  enqueueOfflineOutboxItem,
  flushOfflineOutbox,
  generateOutboxItemId,
  getOfflineOutboxItems,
  pruneOutboxItemsNotOwnedBy,
  removeOfflineOutboxItem,
  retryDeadLetterOutboxItems,
  subscribeOfflineOutboxChanges,
  subscribeOutboxEvictions,
} from '@/lib/offlineOutbox';
import {
  claimableHashes,
  encodeSyncManifest,
  localSectionValue,
  memoAfterApply,
  rebuildFromPartial,
  rebuildRosterFromPartial,
  ROSTER_SCOPE,
  rosterClaimableHashes,
  rosterMemoFromAnswer,
  type RosterMemo,
  SYNC_MANIFEST_HEADER,
  type PartialSyncAnswer,
  type SyncSectionMemo,
} from '@/lib/syncDelta';
import {
  Crown,
  LogOut,
  ShieldCheck,
  User,
  Loader2,
  WifiOff,
  AlertTriangle,
  RefreshCw,
  ArrowRight,
  Download,
  Bell,
  Share,
  Smartphone,
} from 'lucide-react';
import {
  AccountStatus,
  AiContextParams,
  AppReleasePolicy,
  AuthRejectionCode,
  AuthSessionUser,
  BodyMeasurementEntry,
  CoachDirectoryItem,
  CoachProfile,
  CoachOnboardingData,
  CoachPushSubscriptionSettings,
  CustomFoodItem,
  DailyCardioLog,
  DailyLog,
  DailyWorkoutLog,
  DayType,
  LoggedFoodItem,
  LoggedMealEntry,
  MealCardShortcutId,
  MealChatMessage,
  MealChatQuotedTarget,
  MealChatReadState,
  MealChatTargetKind,
  NutritionTemplate,
  OlderUnreadChatAlert,
  PendingAiMealJob,
  PhotoAngleKind,
  QuickContextChip,
  SavedMealPreset,
  StepsSyncSource,
  StepsOverride,
  TraineeActiveDateRange,
  TraineeActivityTargets,
  TraineeCustomUnit,
  TraineeGroup,
  TraineeMetricsScheduleConfig,
  TraineeOnboardingData,
  TraineeProfile,
  TraineePushPreferences,
  TraineeServingTool,
  WeeklyCheckInEntry,
} from '@/types/nutrition';
import { TraineeMobileView } from '@/components/TraineeMobileView';
import { buildTraineeNotificationFeed } from '@/components/TraineeNotificationsSheet';
import { PendingApprovalView } from '@/components/PendingApprovalView';
import AgentStatusRegion from '@/components/AgentStatusRegion';
import { CoachDashboardView } from '@/components/CoachDashboardView';
import { AuthGateView } from '@/components/AuthGateView';
import { CoachOnboardingWizard } from '@/components/CoachOnboardingWizard';
import { BackgroundAiSyncBanner } from '@/components/BackgroundAiSyncBanner';
import type { CustomFoodsMutationResult } from '@/components/CustomFoodModal';
import {
  resolveVisibleCustomFoodsForCoach,
  resolveVisibleCustomFoodsForTrainee,
} from '@/lib/customFoods';
import {
  AI_JOB_STALE_TIMEOUT_MS,
  isAiJobActivelyProcessing,
  normalizePendingAiJobs,
} from '@/lib/aiJobs';
import {
  buildMealChatSummary,
  getEffectiveMealChat,
  getEffectiveMealChatReadState,
  getEffectivePresetChat,
  getEffectivePresetChatReadState,
} from '@/lib/mealChat';
import {
  clearFailedAiDraft,
  loadFailedAiDraft,
  saveFailedAiDraft,
} from '@/lib/aiDraftStore';
import { filterUnacceptedSuggestedExtras } from '@/lib/compositeDishes';
import {
  appendMealHistoryEntry,
  computeMealItemChanges,
  photoLabelFields,
  resolveMealPhotos,
  type PhotoLabel,
} from '@/lib/mealHistory';
import { applyPromotedOptionToTraineeTemplates } from '@/lib/mealSlots';
import { AndroidForceUpdateGate } from '@/components/AndroidForceUpdateGate';
import {
  AppUpdateInfo,
  RemoteAndroidPolicyPayload,
  buildAppUpdateInfoFromRemote,
  checkNativeAppUpdate,
  configureBackgroundStepsSync,
  downloadAndInstallAndroidApk,
  getLocalDateOffsetIso,
  getNativeInstalledAppVersion,
  isNativeAndroidApp,
  readNativeDailySteps,
  subscribeAndroidAppResume,
} from '@/lib/capacitorSteps';
import {
  cleanRefreshQueryParamOnMount,
  CLIENT_WEB_BUILD_ID,
  isSpotEditingBusy,
  isWebVersionMismatch,
  canAutoHardRefresh,
  reportAutoRefreshBlocked,
  performHardRefresh,
  subscribeAuthKicked,
  subscribeSpotEditingBusy,
} from '@/lib/webVersionGuard';
import {
  clearKnownAuthSessionHint,
  detectClientPlatform,
  getClientRuntimeContext,
  getKnownAuthSessionHint,
  initClientTelemetry,
  recordKnownAuthSessionHint,
  trackClientEvent,
} from '@/lib/telemetry/clientTracker';
import { normalizeHhMmTime } from '@/lib/numericInput';
import {
  applyTargetHistory,
  israelTodayKey,
  mergeKnownTargetVersions,
  type TargetEffectiveFrom,
  type TargetVersion,
} from '@/lib/targetHistory';
import {
  PushDeepLinkTarget,
  getAndroidPushStatus,
  hasPromptedAndroidPushBefore,
  markAndroidPushPrompted,
  requestAndRegisterAndroidPush,
  sendPushForegroundHeartbeat,
  subscribeAndroidPushLifecycle,
  unregisterAndroidPushOnLogout,
} from '@/lib/capacitorPush';
import {
  dismissIosAddToHomeBanner,
  ensurePushServiceWorkerRegistered,
  getWebPushEnvironmentStatus,
  requestAndSubscribeWebPush,
  shouldShowIosAddToHomeBanner,
  subscribeWebPushLifecycle,
  syncExistingWebPushIfGranted,
  unregisterWebPushOnLogout,
} from '@/lib/webPushClient';

type ConflictEditor = 'coach' | 'trainee' | 'other_coach' | 'own_device';
function editorForConflictCode(code: string): ConflictEditor {
  return code === 'MEAL_EDITED_BY_COACH'
    ? 'coach'
    : code === 'MEAL_EDITED_BY_OTHER_COACH'
    ? 'other_coach'
    : code === 'MEAL_EDITED_ON_OTHER_DEVICE'
    ? 'own_device'
    : 'trainee';
}
function otherSideLabel(editor: ConflictEditor): string {
  return editor === 'coach'
    ? 'המאמן'
    : editor === 'other_coach'
    ? 'מאמן אחר'
    : editor === 'own_device'
    ? 'מכשיר אחר שלך'
    : 'המתאמן';
}

export default function HomePage() {
  const [currentUser, setCurrentUser] = useState<AuthSessionUser | null>(null);
  const [coachPreviewTraineeId, setCoachPreviewTraineeId] = useState<
    string | null
  >(null);

  const [templates, setTemplates] = useState<NutritionTemplate[]>([]);
  const [trainees, setTrainees] = useState<TraineeProfile[]>([]);
  const [groups, setGroups] = useState<TraineeGroup[]>([]);
  const [globalQuickChips, setGlobalQuickChips] = useState<QuickContextChip[]>([]);
  const [traineeGroupQuickChips, setTraineeGroupQuickChips] = useState<
    QuickContextChip[]
  >([]);
  const [globalCustomFoods, setGlobalCustomFoods] = useState<CustomFoodItem[]>([]);
  const [myCoachCustomFoods, setMyCoachCustomFoods] = useState<CustomFoodItem[]>([]);
  const [sharedCoachCustomFoods, setSharedCoachCustomFoods] = useState<
    Record<string, CustomFoodItem[]>
  >({});
  const [coaches, setCoaches] = useState<CoachProfile[]>([]);
  const [myCoachProfile, setMyCoachProfile] = useState<CoachProfile | null>(
    null
  );
  const [editingCoachOnboarding, setEditingCoachOnboarding] = useState(false);
  const [skippedCoachOnboarding, setSkippedCoachOnboarding] = useState(false);
  const [coachDirectory, setCoachDirectory] = useState<CoachDirectoryItem[]>(
    []
  );
  const [coachInviteCode, setCoachInviteCode] = useState<string>('SPOT2026');
  const [hydrated, setHydrated] = useState(false);

  const [syncingCount, setSyncingCount] = useState(0);
  const [olderLogsInfo, setOlderLogsInfo] = useState<{
    hasOlderLogs: boolean;
    olderLogsCount: number;
    cutoffDateIso: string;
    oldestDateIso?: string;
  } | null>(null);
  const [olderUnreadChatAlerts, setOlderUnreadChatAlerts] = useState<
    OlderUnreadChatAlert[]
  >([]);
  const loadedIncludeDatesRef = useRef<Set<string>>(new Set());
  const pendingDeepLinkRef = useRef<{
    target: import('@/lib/capacitorPush').PushDeepLinkTarget;
    traineeId: string;
  } | null>(null);
  const [loadingOlderLogs, setLoadingOlderLogs] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(false);
  const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
  const [deadLetterOutboxCount, setDeadLetterOutboxCount] = useState(0);
  const outboxCountRef = useRef(0);
  const outboxRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchAuthorizedDataRef = useRef<
    ((opts?: { force?: boolean; includeDate?: string }) => Promise<void>) | null
  >(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [manualSyncing, setManualSyncing] = useState(false);
  const [androidUpdateInfo, setAndroidUpdateInfo] = useState<AppUpdateInfo | null>(
    null
  );
  const [appReleasePolicy, setAppReleasePolicy] = useState<AppReleasePolicy>({
    androidBlockedUpToVersionCode: 0,
  });
  const [adminShowScraperSources, setAdminShowScraperSources] = useState(false);
  const [semanticSearchEnabled, setSemanticSearchEnabled] = useState(false);
  const [pendingWebUpdateBuildId, setPendingWebUpdateBuildId] = useState<
    string | null
  >(null);
  const [sessionNotice, setSessionNotice] = useState<{
    code: AuthRejectionCode;
    message: string;
  } | null>(null);
  const [optionalApkDownloading, setOptionalApkDownloading] = useState(false);
  const [dismissedUpdateBanner, setDismissedUpdateBanner] = useState(false);
  const [localBgJobs, setLocalBgJobs] = useState<PendingAiMealJob[]>([]);
  const [liveBgJobIds, setLiveBgJobIds] = useState<string[]>([]);
  const bgJobAbortControllersRef = useRef<Map<string, AbortController>>(
    new Map()
  );
  const acknowledgedAiJobIdsRef = useRef<Set<string>>(new Set());
  const [externalOpenMealRequest, setExternalOpenMealRequest] = useState<{
    traineeId: string;
    date: string;
    mealSlotId: string;
    dayType?: DayType;
    initialTab?: string;
    openAdjustWithDraft?: boolean;
    openClarificationJobId?: string;
    focusChat?: boolean;
    highlightMessageId?: string;
    /** Opened from an AI notification: show the AI explanation panel (of that scan when known). */
    focusAiExplanation?: boolean;
    aiJobId?: string;
    nonce: number;
  } | null>(null);
  const [coachPushSettings, setCoachPushSettings] =
    useState<CoachPushSubscriptionSettings | null>(null);
  const [externalInspectTraineeRequest, setExternalInspectTraineeRequest] =
    useState<{
      traineeId: string;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
      focusChat?: boolean;
      nonce: number;
    } | null>(null);
  const [externalOpenCoachAlertsNonce, setExternalOpenCoachAlertsNonce] =
    useState(0);
  const [externalSectionRequest, setExternalSectionRequest] = useState<{
    traineeId: string;
    section: 'journal' | 'saved-meals' | 'metrics' | 'profile';
    date?: string;
    presetId?: string;
    focusChat?: boolean;
    nonce: number;
  } | null>(null);
  const [pushPromptOpen, setPushPromptOpen] = useState(false);
  const [webPushPromptOpen, setWebPushPromptOpen] = useState(false);
  const [showIosA2hsBanner, setShowIosA2hsBanner] = useState(false);
  const [pushPromptBusy, setPushPromptBusy] = useState(false);
  const [headerOpenNotificationsNonce, setHeaderOpenNotificationsNonce] = useState(0);

  const currentUserRef = useRef<AuthSessionUser | null>(null);
  const coachPreviewTraineeIdRef = useRef<string | null>(null);
  /** The trainee open in the coach's inspector: the roster sync carries that one whole, the others with recent days. */
  const coachInspectedTraineeIdRef = useRef<string | null>(null);
  const traineesRef = useRef<TraineeProfile[]>([]);
  const syncingCountRef = useRef<number>(0);
  const liveBgJobIdsRef = useRef<string[]>([]);
  const activePostOpsRef = useRef<Map<symbol, AbortController>>(new Map());
  const mutationEpochRef = useRef<number>(0);
  const lastFetchAtRef = useRef<number>(0);
  const inFlightDataFetchRef = useRef<Promise<void> | null>(null);
  const lastSyncVersionRef = useRef<string | null>(null);
  const lastSyncUserKeyRef = useRef<string | null>(null);
  /** H60: per section of the trainee sync, the server's hash and the local object that stood for it (syncDelta.ts). */
  const syncSectionMemoRef = useRef<SyncSectionMemo>(new Map());
  const syncSectionMemoKeyRef = useRef<string>('');
  /** The shared lists of the trainee sync as they are in state now (claimed in the manifest only while unchanged). */
  const syncSharedListsRef = useRef<Record<string, unknown>>({});
  /** H60: per section of the coach/admin roster sync, the server's hash and the value last received (content-addressed). */
  const rosterSectionMemoRef = useRef<RosterMemo>(new Map());
  const rosterSectionMemoKeyRef = useRef<string>('');
  const traineeFullHistoryLoadedRef = useRef<boolean>(false);
  const previewLoadingTraineeIdRef = useRef<string | null>(null);
  const hydratedTraineeSyncRef = useRef<Map<string, string>>(new Map());
  const hydratingTraineeIdsRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const traineeMutationQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const traineeMutationDepthRef = useRef<Map<string, number>>(new Map());
  const lastHeartbeatAtRef = useRef<number>(0);
  const lastSlowDataDiagAtRef = useRef<number>(0);
  const lastDataFetchDiagRef = useRef<{
    ok: boolean;
    status: number;
    durationMs: number;
    payloadKB: number;
  }>({ ok: false, status: 0, durationMs: 0, payloadKB: 0 });
  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);
  useEffect(() => {
    coachPreviewTraineeIdRef.current = coachPreviewTraineeId;
  }, [coachPreviewTraineeId]);
  useEffect(() => {
    traineesRef.current = trainees;
  }, [trainees]);
  useEffect(() => {
    syncSharedListsRef.current = {
      globalQuickChips,
      groupQuickChips: traineeGroupQuickChips,
      globalCustomFoods,
      sharedCoachCustomFoods,
      semanticSearchEnabled,
    };
  }, [globalQuickChips, traineeGroupQuickChips, globalCustomFoods, sharedCoachCustomFoods, semanticSearchEnabled]);
  useEffect(() => {
    liveBgJobIdsRef.current = liveBgJobIds;
  }, [liveBgJobIds]);

  const abortAllPendingPostActions = useCallback(() => {
    activePostOpsRef.current.forEach((ctrl) => ctrl.abort());
    activePostOpsRef.current.clear();
    syncingCountRef.current = 0;
    setSyncingCount(0);
  }, []);

  const clearAllClientSessionState = useCallback(
    (
      notice?: { code: AuthRejectionCode; message: string },
      source = 'unknown',
      opts?: { clearOutbox?: boolean }
    ) => {
      const prevUser = currentUserRef.current;
      const hadUser = Boolean(prevUser);
      if (hadUser || notice) {
        trackClientEvent('client_error', 'session_kicked_mid_use', {
          screen: prevUser?.role === 'trainee' ? 'trainee_app' : 'auth_gate',
          flushNow: true,
          details: {
            source,
            hadUser,
            code: notice?.code || 'UNAUTHENTICATED',
            message: notice?.message,
            userId: prevUser?.id,
            role: prevUser?.role,
            ...getClientRuntimeContext(),
          },
        });
      }
      abortAllPendingPostActions();
      clearKnownAuthSessionHint();
      coachInspectedTraineeIdRef.current = null;
      hydratedTraineeSyncRef.current.clear();
      hydratingTraineeIdsRef.current.clear();
      traineeMutationQueueRef.current.clear();
      traineeMutationDepthRef.current.clear();
      currentUserRef.current = null;
      lastSyncVersionRef.current = null;
      lastSyncUserKeyRef.current = null;
      traineeFullHistoryLoadedRef.current = false;
      loadedIncludeDatesRef.current.clear();
      pendingDeepLinkRef.current = null;
      setOlderLogsInfo(null);
      setOlderUnreadChatAlerts([]);
      setSyncError(null);
      if (outboxRetryTimerRef.current) {
        clearTimeout(outboxRetryTimerRef.current);
        outboxRetryTimerRef.current = null;
      }
      outboxCountRef.current = 0;
      setPendingOutboxCount(0);
      setDeadLetterOutboxCount(0);
      // משמר את תור האופליין בעת פקיעת סשן (401/SESSION_REVOKED) כדי ששינויי המשתמש יסתנכרנו בהתחברות חוזרת;
      // מוחק רק בהתנתקות מפורשת או חסימת חשבון.
      const shouldWipeOutbox =
        opts?.clearOutbox === true ||
        notice?.code === 'ACCOUNT_BLOCKED' ||
        notice?.code === 'ANDROID_VERSION_BLOCKED';
      if (shouldWipeOutbox) {
        void clearOfflineOutbox();
      }
      setManualSyncing(false);
      setCurrentUser(null);
      setTrainees([]);
      traineesRef.current = [];
      setTemplates([]);
      setGroups([]);
      setGlobalQuickChips([]);
      setTraineeGroupQuickChips([]);
      setGlobalCustomFoods([]);
      setMyCoachCustomFoods([]);
      setSharedCoachCustomFoods({});
      setCoaches([]);
      setMyCoachProfile(null);
      setCoachDirectory([]);
      setCoachPreviewTraineeId(null);
      setCoachPushSettings(null);
      setAdminShowScraperSources(false);
      setSemanticSearchEnabled(false);
      bgJobAbortControllersRef.current.forEach((ctrl) => ctrl.abort());
      bgJobAbortControllersRef.current.clear();
      setLiveBgJobIds([]);
      setLocalBgJobs([]);
      acknowledgedAiJobIdsRef.current.clear();
      setExternalOpenMealRequest(null);
      setExternalSectionRequest(null);
      setPushPromptOpen(false);
      setWebPushPromptOpen(false);
      setShowIosA2hsBanner(false);
      if (notice) {
        setSessionNotice(notice);
        if (hadUser) {
          notifications.show({
            color: notice.code === 'ACCOUNT_BLOCKED' ? 'red' : 'orange',
            title:
              notice.code === 'ACCOUNT_BLOCKED'
                ? 'החשבון נחסם / הושהה'
                : 'נותקת מהמערכת',
            message: notice.message,
          });
        }
      }
      if (isNativeAndroidApp()) {
        void configureBackgroundStepsSync({
          baseUrl: '',
          syncToken: '',
          enabled: false,
        }).catch(() => {});
      }
    },
    [abortAllPendingPostActions]
  );

  useEffect(() => {
    cleanRefreshQueryParamOnMount();
    const stopClientTelemetry = initClientTelemetry();
    const unsubKick = subscribeAuthKicked((detail) => {
      clearAllClientSessionState(detail, 'auth_kicked_event');
    });

    const handleChunkFailure = (rawReason: unknown) => {
      const text =
        rawReason instanceof Error
          ? `${rawReason.name} ${rawReason.message}`
          : String(rawReason || '');
      if (
        !/ChunkLoadError|Loading chunk .* failed|Failed to fetch dynamically imported module/i.test(
          text
        )
      ) {
        return;
      }
      trackClientEvent('performance', 'chunk_load_recovery', {
        details: { message: text.slice(0, 180) },
      });
      void fetch(`/api/app-version?t=${Date.now()}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { webBuildId?: string } | null) => {
          if (data?.webBuildId) {
            void performHardRefresh(data.webBuildId);
          }
        })
        .catch(() => {});
    };

    const onWinErr = (ev: ErrorEvent) => handleChunkFailure(ev.error || ev.message);
    const onUnhandled = (ev: PromiseRejectionEvent) =>
      handleChunkFailure(ev.reason);

    window.addEventListener('error', onWinErr);
    window.addEventListener('unhandledrejection', onUnhandled);
    return () => {
      stopClientTelemetry();
      unsubKick();
      window.removeEventListener('error', onWinErr);
      window.removeEventListener('unhandledrejection', onUnhandled);
    };
  }, [clearAllClientSessionState]);

  useEffect(() => {
    if (!hydrated) return;
    const screenKey = !currentUser
      ? 'auth_gate'
      : currentUser.status === 'pending'
      ? 'pending_approval'
      : currentUser.role === 'trainee'
      ? 'trainee_app'
      : coachPreviewTraineeId
      ? 'coach_preview_trainee'
      : 'coach_dashboard';
    trackClientEvent('screen_view', `view_${screenKey}`, {
      screen: screenKey,
      details: { role: currentUser?.role || 'guest' },
    });
  }, [hydrated, currentUser, coachPreviewTraineeId]);

  const refreshOutboxCount = useCallback(async (explicitActorId?: string) => {
    const actorId = explicitActorId || currentUserRef.current?.id;
    if (!actorId) {
      outboxCountRef.current = 0;
      setPendingOutboxCount(0);
      setDeadLetterOutboxCount(0);
      return 0;
    }
    const items = await getOfflineOutboxItems({
      actorUserId: actorId,
      includeDeadLetter: true,
    });
    const pendingCnt = items.filter((i) => i.status === 'pending').length;
    const deadCnt = items.filter((i) => i.status === 'dead_letter').length;
    outboxCountRef.current = pendingCnt;
    setPendingOutboxCount(pendingCnt);
    setDeadLetterOutboxCount(deadCnt);
    return pendingCnt;
  }, []);

  // Cut food whose target meal still waits in the offline queue. Memory only: if the app closes first, the food simply
  // stays in both meals (a visible duplicate, never a loss).
  const pendingMealMovesRef = useRef<MealMove[]>([]);
  const completeMealMoveRef = useRef<((move: MealMove, opts?: { retry?: boolean }) => Promise<MealMoveOutcome>) | null>(null);
  const dropPendingMealMoves = (item: { traineeId: string; date: string; mealSlotId?: string }) => {
    pendingMealMovesRef.current = pendingMealMovesRef.current.filter(
      ({ target }) =>
        target.traineeId !== item.traineeId || target.date !== item.date || target.mealSlotId !== item.mealSlotId
    );
  };
  // The food clipboard belongs to the signed-in user: logout, session loss and account switch all empty it.
  useEffect(() => {
    setFoodClipboard(null);
    pendingMealMovesRef.current = [];
  }, [currentUser?.id]);

  const flushPendingOutboxNow = useCallback(
    async (opts?: { refreshAfter?: boolean; ignoreBackoff?: boolean }) => {
      const actorId = currentUserRef.current?.id;
      if (!actorId || typeof window === 'undefined' || !window.navigator.onLine) {
        return 0;
      }
      if (outboxRetryTimerRef.current) {
        clearTimeout(outboxRetryTimerRef.current);
        outboxRetryTimerRef.current = null;
      }
      const res = await flushOfflineOutbox({
        actorUserId: actorId,
        ignoreBackoff: opts?.ignoreBackoff,
        onPermanentReject: (item, errorMsg) => {
          dropPendingMealMoves(item);
          notifications.show({
            title: `שמירת ${item.label || 'הנתונים'} מהתור המקומי נדחתה`,
            message: errorMsg,
            color: 'red',
            autoClose: 8000,
          });
        },
        // the blocking dialog (ConflictDecisionHost); same key as the online save path, so one question is asked once
        onEditConflict: (item, info) => {
          const meal = (item.payload as { meal?: { items?: LoggedFoodItem[]; mealTime?: string } }).meal;
          return requestDecision({
            key: coachConflictKey(
              item.traineeId,
              item.date,
              item.mealSlotId || String(item.payload?.mealSlotId || ''),
              info.eventId
            ),
            editor: editorForConflictCode(info.code),
            mealLabel: item.label,
            detail: buildConflictDialogDetail({
              mealName: item.label,
              date: item.date,
              baseLite: item.conflictBase ?? null,
              mineItems: meal?.items ?? [],
              mineMealTime: meal?.mealTime,
              mineEditedAt: new Date(item.queuedAt).toISOString(),
              server: info.detail ?? null,
            }),
          });
        },
        onConflictResolved: (item, outcome, code) => {
          if (outcome !== 'kept_mine') dropPendingMealMoves(item);
          const other = otherSideLabel(editorForConflictCode(code));
          notifications.show({
            title: outcome === 'kept_mine' ? 'נשמרה הגרסה שלך' : `נטענה הגרסה של ${other}`,
            message:
              outcome === 'kept_mine'
                ? `הגרסה של ${other} נשמרה בהיסטוריית הארוחה וניתן להחזיר אותה.`
                : 'הגרסה שלך נשמרה בהיסטוריית הארוחה וניתן להחזיר אותה.',
            color: 'teal',
            autoClose: 7000,
          });
        },
        onDeadLetter: (item, errorMsg) => {
          dropPendingMealMoves(item);
          notifications.show({
            title: `שמירת ${item.label || 'הנתונים'} נכשלה לאחר מספר ניסיונות`,
            message: `${errorMsg} — ניתן לנסות שוב או לבטל מהפס העליון.`,
            color: 'red',
            autoClose: 9000,
          });
        },
        onAuthRejected: (status, body) => {
          clearAllClientSessionState(
            {
              code: (body?.code as AuthRejectionCode) || 'SESSION_REVOKED',
              message:
                body?.error ||
                'נותקת מהמערכת או שחשבונך הושהה. השינויים המקומיים נשמרו בבטחה ויסתנכרנו בהתחברות מחדש.',
            },
            `outbox_flush_${status}`,
            { clearOutbox: body?.code === 'ACCOUNT_BLOCKED' }
          );
        },
      });
      outboxCountRef.current = res.remaining;
      setPendingOutboxCount(res.remaining);
      setDeadLetterOutboxCount(res.deadLetterCount);

      if (res.earliestNextRetryAt && typeof window !== 'undefined' && window.navigator.onLine) {
        const delayMs = Math.min(
          65_000,
          Math.max(1200, res.earliestNextRetryAt - Date.now() + 150)
        );
        outboxRetryTimerRef.current = setTimeout(() => {
          outboxRetryTimerRef.current = null;
          if (currentUserRef.current?.id && window.navigator.onLine) {
            void flushPendingOutboxNow();
          }
        }, delayMs);
      }

      if (res.synced > 0) {
        notifications.show({
          title: 'הנתונים המקומיים סונכרנו לענן',
          message: `${res.synced} עדכונים שנשמרו אופליין סונכרנו בהצלחה.`,
          color: 'teal',
          autoClose: 4500,
        });
      }

      // Cut food whose target has now reached the server leaves its source BEFORE the refresh is read; a refresh that
      // was already on its way would put the food back on the screen. A caller that refreshes by itself may be inside
      // the trainee's save queue, so it is never made to wait for another save: a second refresh follows instead.
      if (res.remaining === 0 && pendingMealMovesRef.current.length > 0) {
        const moves = pendingMealMovesRef.current;
        pendingMealMovesRef.current = [];
        const finishMoves = async () => {
          for (const move of moves) await completeMealMoveRef.current?.(move, { retry: true });
        };
        if (opts?.refreshAfter !== false) await finishMoves();
        else {
          void finishMoves().then(() => {
            lastSyncVersionRef.current = null;
            if (currentUserRef.current) void fetchAuthorizedDataRef.current?.({ force: true });
          });
        }
      }

      if (res.reconcileNeeded || (res.synced > 0 && res.remaining === 0)) {
        lastSyncVersionRef.current = null;
        if (opts?.refreshAfter !== false && currentUserRef.current) {
          void fetchAuthorizedDataRef.current?.({ force: true });
        }
      }
      return res.synced;
    },
    [clearAllClientSessionState]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setIsOffline(!window.navigator.onLine);
    const unsubscribeBroadcast = subscribeOfflineOutboxChanges(() => {
      void refreshOutboxCount();
    });
    const unsubscribeEvictions = subscribeOutboxEvictions((count) => {
      pendingMealMovesRef.current = [];
      notifications.show({
        id: 'outbox-evicted',
        title: 'חלק מהשינויים המקומיים לא נשמרו',
        message: `האחסון במכשיר מלא או שתור האופליין הגיע למגבלה — ${count} שינויים ישנים שטרם סונכרנו הוסרו מהתור. חבר את המכשיר לרשת ובדוק את הארוחות האחרונות.`,
        color: 'red',
        autoClose: 10000,
      });
    });
    const goOnline = () => {
      setIsOffline(false);
      if (currentUserRef.current?.id) {
        void flushPendingOutboxNow();
      }
    };
    const goOffline = () => setIsOffline(true);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      unsubscribeBroadcast();
      unsubscribeEvictions();
      if (outboxRetryTimerRef.current) {
        clearTimeout(outboxRetryTimerRef.current);
        outboxRetryTimerRef.current = null;
      }
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, [refreshOutboxCount, flushPendingOutboxNow]);

  // `fullHistory`: one fetch of the trainee's whole log (the "load older" action). Polling always stays on the 14-day
  // window; the older days this client already holds are kept by the merge below (Vercel FOT: a full-history poll
  // re-sent every day ever logged on each change).
  // Trainee only: the whole stored target history (a few KB). Asked when the stored history changed while this client
  // holds days older than the window, so those days pick up the versions that now cover them.
  const targetHistoryFetchRef = useRef(false);
  const refreshTraineeTargetHistory = useCallback(async (traineeId: string): Promise<void> => {
    if (targetHistoryFetchRef.current) return;
    targetHistoryFetchRef.current = true;
    try {
      const res = await fetch(`/api/data?targetHistory=1&t=${Date.now()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      });
      if (!res.ok) return;
      const json = (await res.json().catch(() => null)) as { targetHistory?: TargetVersion[]; targetHistorySig?: string } | null;
      if (!json || !Array.isArray(json.targetHistory)) return;
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === traineeId
            ? { ...t, targetHistory: json.targetHistory, targetHistorySig: json.targetHistorySig || undefined }
            : t
        )
      );
    } catch {
      // the next poll tries again
    } finally {
      targetHistoryFetchRef.current = false;
    }
  }, []);

  const fetchAuthorizedData = useCallback(async (opts?: { force?: boolean; includeDate?: string; fullHistory?: boolean }): Promise<void> => {
    const includeDateParam =
      opts?.includeDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.includeDate)
        ? opts.includeDate
        : '';
    if (includeDateParam) {
      loadedIncludeDatesRef.current.add(includeDateParam);
    }
    if (!opts?.force && !includeDateParam && syncingCountRef.current > 0) {
      lastDataFetchDiagRef.current = { ok: true, status: 200, durationMs: 0, payloadKB: 0 };
      return;
    }
    const actorId = currentUserRef.current?.id;
    if (actorId) {
      const queuedItems = await getOfflineOutboxItems({
        actorUserId: actorId,
        includeDeadLetter: false,
      });
      outboxCountRef.current = queuedItems.length;
      setPendingOutboxCount(queuedItems.length);
      if (
        queuedItems.length > 0 &&
        typeof window !== 'undefined' &&
        window.navigator.onLine &&
        queuedItems.some((it) => !it.nextRetryAt || it.nextRetryAt <= Date.now())
      ) {
        await flushPendingOutboxNow({ refreshAfter: false });
      }
    }
    if (!opts?.force && !includeDateParam && inFlightDataFetchRef.current) {
      return inFlightDataFetchRef.current;
    }
    const runFetch = (async () => {
      const actorIdAtFetch = currentUserRef.current?.id;
      const startEpoch = mutationEpochRef.current;
      const reqStartedAt = Date.now();
      lastFetchAtRef.current = reqStartedAt;
      try {
        const isTraineeRole = currentUserRef.current?.role === 'trainee';
        const activePreviewId =
          coachPreviewTraineeIdRef.current || (isTraineeRole ? null : coachInspectedTraineeIdRef.current);
        const useWindowed = isTraineeRole && !opts?.fullHistory;
        const previewQuery =
          activePreviewId && !isTraineeRole
            ? `&previewTraineeId=${encodeURIComponent(activePreviewId)}`
            : '';
        const windowQuery = isTraineeRole
          ? useWindowed
            ? '&windowDays=14'
            : '&fullHistory=1'
          : '';
        const includeDateQuery =
          isTraineeRole && includeDateParam
            ? `&includeDate=${encodeURIComponent(includeDateParam)}`
            : '';
        const historyScope = isTraineeRole
          ? useWindowed
            ? 'w14'
            : 'full'
          : activePreviewId || '';
        const curUserKey = currentUserRef.current
          ? `${currentUserRef.current.id}:${currentUserRef.current.role}:${historyScope}`
          : '';
        const canUseSince =
          !opts?.force &&
          !includeDateParam &&
          Boolean(lastSyncVersionRef.current) &&
          Boolean(curUserKey) &&
          lastSyncUserKeyRef.current === curUserKey;
        const sinceQuery = canUseSince
          ? `&since=${encodeURIComponent(lastSyncVersionRef.current!)}`
          : '';
        // H60 (FOT): the windowed self-sync sends the hashes of the sections it still holds unchanged, so the server
        // answers with only what changed. A forced fetch sends an empty manifest: a full answer, with fresh hashes.
        const useSectionSync = useWindowed && !includeDateParam && Boolean(curUserKey);
        const selfAtFetch = traineesRef.current.find((p) => p.id === actorIdAtFetch);
        const sharedAtFetch = syncSharedListsRef.current;
        const claimed =
          useSectionSync && !opts?.force && syncSectionMemoKeyRef.current === curUserKey
            ? claimableHashes(syncSectionMemoRef.current, selfAtFetch, sharedAtFetch)
            : {};
        // Coach/admin roster: claims the sections of earlier answers (hashes are of content, so any of them still
        // matching on the server can be rebuilt from what was received). A forced fetch claims nothing.
        const rosterMemoKey = currentUserRef.current ? `${currentUserRef.current.id}:${currentUserRef.current.role}` : '';
        const useRosterSections = !isTraineeRole && Boolean(rosterMemoKey);
        if (useRosterSections && rosterSectionMemoKeyRef.current !== rosterMemoKey) {
          rosterSectionMemoRef.current = new Map();
          rosterSectionMemoKeyRef.current = rosterMemoKey;
        }
        const rosterClaimed =
          useRosterSections && !opts?.force ? rosterClaimableHashes(rosterSectionMemoRef.current) : {};
        // the inbox history comes only when it changed (the server compares this signature)
        const heldSelf = isTraineeRole
          ? traineesRef.current.find((t) => t.id === currentUserRef.current?.id)
          : undefined;
        const pushSigQuery =
          heldSelf?.pushHistorySig && Array.isArray(heldSelf.pushHistory)
            ? `&phs=${encodeURIComponent(heldSelf.pushHistorySig)}`
            : '';
        const dataRes = await fetch(
          `/api/data?t=${Date.now()}${previewQuery}${windowQuery}${includeDateQuery}${sinceQuery}${pushSigQuery}`,
          {
            cache: 'no-store',
            headers: {
              'Cache-Control': 'no-cache',
              Pragma: 'no-cache',
              ...(useSectionSync ? { [SYNC_MANIFEST_HEADER]: encodeSyncManifest('w14', claimed) } : {}),
              ...(useRosterSections ? { [SYNC_MANIFEST_HEADER]: encodeSyncManifest(ROSTER_SCOPE, rosterClaimed) } : {}),
            },
          }
        );
        const durationMs = Math.max(0, Date.now() - reqStartedAt);
        const payloadKBHeader = Number(dataRes.headers.get('x-spot-payload-kb') || 0);
        if (dataRes.status === 401 || dataRes.status === 403) {
          const errBody = (await dataRes.json().catch(() => null)) as {
            code?: AuthRejectionCode;
            error?: string;
          } | null;
          clearAllClientSessionState(
            errBody?.code && errBody.code !== 'UNAUTHENTICATED' && errBody.error
              ? { code: errBody.code, message: errBody.error }
              : undefined,
            `api_data_${dataRes.status}`
          );
          lastDataFetchDiagRef.current = { ok: false, status: dataRes.status, durationMs, payloadKB: 0 };
          return;
        }
        if (dataRes.ok) {
          const remoteData = await dataRes.json().catch(() => null);
          if (!remoteData) {
            lastDataFetchDiagRef.current = { ok: false, status: dataRes.status, durationMs, payloadKB: 0 };
            return;
          }
          if (remoteData?.notModified === true) {
            if (typeof remoteData.syncVersion === 'string') {
              lastSyncVersionRef.current = remoteData.syncVersion;
            }
            lastDataFetchDiagRef.current = {
              ok: true,
              status: dataRes.status,
              durationMs,
              payloadKB: 0,
            };
            return;
          }
          const resolvedPayloadKB =
            Number.isFinite(payloadKBHeader) && payloadKBHeader > 0
              ? payloadKBHeader
              : Math.round(JSON.stringify(remoteData).length / 1024);

          if (remoteData?.deltaOnly === true) {
            if (
              !opts?.force &&
              !includeDateParam &&
              syncingCountRef.current > 0
            ) {
              lastDataFetchDiagRef.current = {
                ok: true,
                status: dataRes.status,
                durationMs,
                payloadKB: resolvedPayloadKB,
              };
              return;
            }
            if (Array.isArray(remoteData.templates)) {
              setTemplates(remoteData.templates);
            }
            if (typeof remoteData.syncVersion === 'string' && curUserKey) {
              lastSyncVersionRef.current = remoteData.syncVersion;
              lastSyncUserKeyRef.current = curUserKey;
            }
            lastDataFetchDiagRef.current = {
              ok: true,
              status: dataRes.status,
              durationMs,
              payloadKB: resolvedPayloadKB,
            };
            return;
          }

          if (
            (durationMs >= 1500 || resolvedPayloadKB >= 300) &&
            Date.now() - lastSlowDataDiagAtRef.current >= 90_000
          ) {
            lastSlowDataDiagAtRef.current = Date.now();
            trackClientEvent('performance', 'api_data_profile', {
              screen: currentUserRef.current?.role === 'trainee' ? 'trainee_app' : 'coach_dashboard',
              flushNow: true,
              details: {
                durationMs,
                payloadKB: resolvedPayloadKB,
                forced: Boolean(opts?.force),
                ...getClientRuntimeContext(),
              },
            });
          }

          // אם בוצעה בינתיים שמירה מקומית חדשה בזמן שהמשיכה הייתה באוויר — אל תדרוס state טרי
          if (
            !opts?.force &&
            !includeDateParam &&
            (syncingCountRef.current > 0 || mutationEpochRef.current !== startEpoch)
          ) {
            lastDataFetchDiagRef.current = { ok: true, status: dataRes.status, durationMs, payloadKB: resolvedPayloadKB };
            return;
          }
          if (useRosterSections) {
            const rosterMemo = rosterSectionMemoRef.current;
            if (remoteData.partial === true) {
              const rebuiltRoster = rebuildRosterFromPartial(remoteData as PartialSyncAnswer, rosterMemo);
              if (!rebuiltRoster) {
                rosterSectionMemoRef.current = new Map();
                lastDataFetchDiagRef.current = { ok: true, status: dataRes.status, durationMs, payloadKB: resolvedPayloadKB };
                void fetchAuthorizedData({ force: true });
                return;
              }
              delete remoteData.partial;
              delete remoteData.changed;
              remoteData.trainees = rebuiltRoster.trainees;
              remoteData.sectionHashes = rebuiltRoster.sectionHashes;
              Object.assign(remoteData, rebuiltRoster.shared);
            }
            if (
              Array.isArray(remoteData.trainees) &&
              remoteData.sectionHashes &&
              typeof remoteData.sectionHashes === 'object' &&
              typeof remoteData.rosterOldBefore === 'string' &&
              rosterSectionMemoKeyRef.current === rosterMemoKey
            ) {
              const {
                trainees: _t,
                syncVersion: _v,
                role: _r,
                dbError: _e,
                sectionHashes: _h,
                rosterOldBefore: _o,
                lastSeen: _s,
                rosterLogsFrom: _f,
                ...rosterShared
              } = remoteData as Record<string, unknown>;
              void _t; void _v; void _r; void _e; void _h; void _o; void _s; void _f;
              rosterSectionMemoRef.current = rosterMemoFromAnswer(
                remoteData.sectionHashes as Record<string, string>,
                remoteData.trainees as TraineeProfile[],
                activePreviewId || '',
                rosterShared,
                remoteData.rosterOldBefore
              );
            } else {
              rosterSectionMemoRef.current = new Map();
            }
          }
          if (remoteData.partial === true) {
            // Rebuild a full answer: changed sections from the server, the others from the local objects the
            // manifest claimed (the state may have moved on since the request: rebuild only from what was claimed).
            const selfNow = traineesRef.current.find((p) => p.id === actorIdAtFetch);
            const stillClaimed =
              selfNow === selfAtFetch ||
              Object.keys(claimed).every(
                (k) => localSectionValue(selfNow, k, syncSharedListsRef.current) === localSectionValue(selfAtFetch, k, sharedAtFetch)
              );
            const rebuilt = stillClaimed
              ? rebuildFromPartial(remoteData as PartialSyncAnswer, selfAtFetch, sharedAtFetch)
              : null;
            if (!rebuilt) {
              syncSectionMemoRef.current = new Map();
              syncSectionMemoKeyRef.current = '';
              lastDataFetchDiagRef.current = { ok: true, status: dataRes.status, durationMs, payloadKB: resolvedPayloadKB };
              void fetchAuthorizedData({ force: true });
              return;
            }
            remoteData.trainees = [rebuilt.trainee];
            Object.assign(remoteData, rebuilt.extras);
          }
          const answerHashes =
            useSectionSync && remoteData.sectionHashes && typeof remoteData.sectionHashes === 'object'
              ? (remoteData.sectionHashes as Record<string, string>)
              : null;
          if (useSectionSync && !answerHashes) {
            syncSectionMemoRef.current = new Map();
            syncSectionMemoKeyRef.current = '';
          }
          if (Array.isArray(remoteData.trainees)) {
            const freshPending = actorIdAtFetch
              ? await getOfflineOutboxItems({
                  actorUserId: actorIdAtFetch,
                  includeDeadLetter: false,
                })
              : [];
            setTrainees((prev) => {
              let mergedRoster = mergeHydratedTraineeFieldsForRoster(
                remoteData.trainees,
                prev
              );
              const openId = coachPreviewTraineeIdRef.current || coachInspectedTraineeIdRef.current;
              if (!isTraineeRole && openId && openId !== activePreviewId && typeof remoteData.rosterLogsFrom === 'string') {
                // opened while this answer was on its way: it does not carry that trainee's older days
                const from = remoteData.rosterLogsFrom;
                mergedRoster = mergedRoster.map((t) =>
                  t.id === openId ? keepOlderLogs(t, prev.find((p) => p.id === openId), from) : t
                );
              }
              // A windowed answer leaves out days before its cutoff: keep the ones this client already holds (loaded
              // one by one, or once through the "load older" action). Days inside the window always come from the server.
              const windowCutoff =
                remoteData.olderLogsInfo && typeof remoteData.olderLogsInfo === 'object'
                  ? String((remoteData.olderLogsInfo as { cutoffDateIso?: string }).cutoffDateIso || '')
                  : '';
              const keepOlderDays = traineeFullHistoryLoadedRef.current && Boolean(windowCutoff);
              const holdsOlderDays = loadedIncludeDatesRef.current.size > 0 || keepOlderDays;
              if (isTraineeRole && holdsOlderDays) {
                // the answer's target history is trimmed to its own days; a changed stored history may also change
                // the versions of the older days this client holds, so fetch it whole once
                const prevSelf = traineesRef.current.find((p) => p.id === actorIdAtFetch);
                const remoteSelf = (remoteData.trainees as TraineeProfile[]).find((p) => p && p.id === actorIdAtFetch);
                if (prevSelf && remoteSelf && (prevSelf.targetHistorySig || '') !== (remoteSelf.targetHistorySig || '')) {
                  void refreshTraineeTargetHistory(remoteSelf.id);
                }
              }
              if (isTraineeRole && holdsOlderDays) {
                const prevById = new Map(prev.map((p) => [p.id, p]));
                mergedRoster = mergedRoster.map((rt) => {
                  const pt = prevById.get(rt.id);
                  if (!pt) return rt;
                  let augmentedLogs: Record<string, typeof rt.logs[string]> | undefined;
                  const keep = (d: string) => {
                    if (!rt.logs?.[d] && pt.logs?.[d]) {
                      if (!augmentedLogs) augmentedLogs = { ...(rt.logs || {}) };
                      augmentedLogs[d] = pt.logs[d];
                    }
                  };
                  for (const d of loadedIncludeDatesRef.current) keep(d);
                  if (keepOlderDays) {
                    for (const d of Object.keys(pt.logs || {})) if (d < windowCutoff) keep(d);
                  }
                  // keep the plan versions of those older days while the stored history is the same one
                  const mergedHistory = mergeKnownTargetVersions(
                    rt.targetHistory,
                    pt.targetHistory,
                    (rt.targetHistorySig || '') === (pt.targetHistorySig || '')
                  );
                  const withHistory = mergedHistory !== rt.targetHistory ? { targetHistory: mergedHistory } : {};
                  return augmentedLogs || mergedHistory !== rt.targetHistory ? { ...rt, ...withHistory, ...(augmentedLogs ? { logs: augmentedLogs } : {}) } : rt;
                });
              }
              if (answerHashes && curUserKey) {
                // recorded before the offline overlay: a day it changes is not claimed, so it is sent again
                const shared: Record<string, unknown> = {};
                for (const k of ['globalQuickChips', 'groupQuickChips', 'globalCustomFoods', 'sharedCoachCustomFoods', 'semanticSearchEnabled']) {
                  if (remoteData[k] !== undefined) shared[k] = remoteData[k];
                }
                syncSectionMemoRef.current = memoAfterApply(
                  answerHashes,
                  mergedRoster.find((p) => p.id === actorIdAtFetch),
                  shared
                );
                syncSectionMemoKeyRef.current = curUserKey;
              }
              return freshPending.length > 0 && actorIdAtFetch
                ? applyPendingOutboxOverlayToTrainees(
                    mergedRoster,
                    freshPending,
                    actorIdAtFetch
                  )
                : mergedRoster;
            });
          }
          if (Array.isArray(remoteData.templates)) {
            setTemplates(remoteData.templates);
          }
          if (Array.isArray(remoteData.groups)) {
            setGroups(remoteData.groups);
          }
          if (Array.isArray(remoteData.globalQuickChips)) {
            setGlobalQuickChips(remoteData.globalQuickChips);
          }
          if (Array.isArray(remoteData.groupQuickChips)) {
            setTraineeGroupQuickChips(remoteData.groupQuickChips);
          }
          if (Array.isArray(remoteData.globalCustomFoods)) {
            setGlobalCustomFoods(remoteData.globalCustomFoods);
          }
          if (Array.isArray(remoteData.myCoachCustomFoods)) {
            setMyCoachCustomFoods(remoteData.myCoachCustomFoods);
          }
          if (
            remoteData.sharedCoachCustomFoods &&
            typeof remoteData.sharedCoachCustomFoods === 'object'
          ) {
            setSharedCoachCustomFoods(remoteData.sharedCoachCustomFoods);
          }
          if (Array.isArray(remoteData.coaches)) {
            setCoaches(remoteData.coaches);
          }
          if (remoteData.myCoachProfile) {
            setMyCoachProfile(remoteData.myCoachProfile);
          }
          if (Array.isArray(remoteData.coachDirectory)) {
            setCoachDirectory(remoteData.coachDirectory);
          }
          if (remoteData.coachInviteCode) {
            setCoachInviteCode(remoteData.coachInviteCode);
          }
          if (remoteData.coachPushSettings) {
            setCoachPushSettings(remoteData.coachPushSettings);
          }
          if (remoteData.appReleasePolicy) {
            setAppReleasePolicy(remoteData.appReleasePolicy as AppReleasePolicy);
          }
          if (typeof remoteData.adminShowScraperSources === 'boolean') {
            setAdminShowScraperSources(remoteData.adminShowScraperSources);
          }
          if (typeof remoteData.semanticSearchEnabled === 'boolean') {
            setSemanticSearchEnabled(remoteData.semanticSearchEnabled);
          }
          if (remoteData.dbError) {
            setSyncError(remoteData.dbError);
          }
          if (isTraineeRole) {
            const info =
              remoteData.olderLogsInfo && typeof remoteData.olderLogsInfo === 'object'
                ? remoteData.olderLogsInfo
                : { hasOlderLogs: false, olderLogsCount: 0, cutoffDateIso: '' };
            // older days already loaded once (and kept by the merge): nothing more to load
            setOlderLogsInfo(
              traineeFullHistoryLoadedRef.current
                ? { ...info, hasOlderLogs: false, olderLogsCount: 0 }
                : info
            );
            if (Array.isArray(remoteData.olderUnreadChatAlerts)) {
              setOlderUnreadChatAlerts(remoteData.olderUnreadChatAlerts);
            } else if (!includeDateParam) {
              setOlderUnreadChatAlerts([]);
            }
          } else {
            setOlderLogsInfo(null);
            setOlderUnreadChatAlerts([]);
          }
          if (!includeDateParam) {
            if (typeof remoteData.syncVersion === 'string' && curUserKey) {
              lastSyncVersionRef.current = remoteData.syncVersion;
              lastSyncUserKeyRef.current = curUserKey;
            } else {
              lastSyncVersionRef.current = null;
            }
          }
          lastDataFetchDiagRef.current = { ok: true, status: dataRes.status, durationMs, payloadKB: resolvedPayloadKB };
          return;
        }
        lastDataFetchDiagRef.current = { ok: false, status: dataRes.status, durationMs, payloadKB: 0 };
        if (opts?.force && dataRes.status >= 500) {
          setSyncError('תקלה זמנית בסנכרון מול השרת — נסה לרענן שוב בעוד רגע.');
        }
      } catch {
        lastDataFetchDiagRef.current = {
          ok: false,
          status: 0,
          durationMs: Math.max(0, Date.now() - reqStartedAt),
          payloadKB: 0,
        };
      }
    })();

    if (!includeDateParam) {
      inFlightDataFetchRef.current = runFetch;
    }
    try {
      await runFetch;
    } finally {
      if (inFlightDataFetchRef.current === runFetch) {
        inFlightDataFetchRef.current = null;
      }
    }
  }, [clearAllClientSessionState, flushPendingOutboxNow, refreshTraineeTargetHistory]);

  useEffect(() => {
    fetchAuthorizedDataRef.current = fetchAuthorizedData;
  }, [fetchAuthorizedData]);

  const forceRollbackRefresh = useCallback(async () => {
    lastSyncVersionRef.current = null;
    await fetchAuthorizedData({ force: true });
  }, [fetchAuthorizedData]);

  const handleLoadOlderTraineeLogs = useCallback(async () => {
    if (
      currentUserRef.current?.role !== 'trainee' ||
      traineeFullHistoryLoadedRef.current
    ) {
      return;
    }
    setLoadingOlderLogs(true);
    traineeFullHistoryLoadedRef.current = true;
    lastSyncVersionRef.current = null;
    lastSyncUserKeyRef.current = null;
    try {
      await fetchAuthorizedData({ force: true, fullHistory: true });
      if (!lastDataFetchDiagRef.current.ok) {
        traineeFullHistoryLoadedRef.current = false;
      }
    } catch {
      traineeFullHistoryLoadedRef.current = false;
    } finally {
      setLoadingOlderLogs(false);
    }
  }, [fetchAuthorizedData]);

  const fetchAndMergeSingleTrainee = useCallback(
    (id: string, opts?: { checkPreviewMatch?: boolean }): Promise<boolean> => {
      if (!id) return Promise.resolve(false);
      const running = hydratingTraineeIdsRef.current.get(id);
      if (running) return running;
      const run = (async (): Promise<boolean> => {
        try {
          const res = await fetch(
            `/api/data?traineeId=${encodeURIComponent(id)}&t=${Date.now()}`,
            {
              cache: 'no-store',
              headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
            }
          );
          if (!res.ok) return false;
          const data = (await res.json().catch(() => null)) as {
            trainee?: TraineeProfile;
          } | null;
          if (!data?.trainee) return false;
          if (opts?.checkPreviewMatch && coachPreviewTraineeIdRef.current !== id) {
            return false;
          }
          const fullTrainee = data.trainee;
          const hydratedKey =
            (fullTrainee as { updatedAt?: string }).updatedAt ||
            lastSyncVersionRef.current ||
            '__loaded__';
          hydratedTraineeSyncRef.current.set(id, hydratedKey);
          setTrainees((prev) =>
            prev.map((t) => (t.id === fullTrainee.id ? fullTrainee : t))
          );
          return true;
        } catch {
          // במקרה כשל רגעי הרוסטר כבר מוצג למאמן
          return false;
        }
      })();
      hydratingTraineeIdsRef.current.set(id, run);
      void run.finally(() => {
        if (hydratingTraineeIdsRef.current.get(id) === run) hydratingTraineeIdsRef.current.delete(id);
      });
      return run;
    },
    []
  );

  const ensureTraineeDetailsLoaded = useCallback(
    async (id: string): Promise<boolean> => {
      if (!id) return false;
      const currentMatch = traineesRef.current.find((t) => t.id === id);
      if (!currentMatch) return false;
      coachInspectedTraineeIdRef.current = id;
      const syncTag =
        (currentMatch as { updatedAt?: string }).updatedAt ||
        lastSyncVersionRef.current ||
        '__loaded__';
      if (hydratedTraineeSyncRef.current.get(id) === syncTag) return true;
      return fetchAndMergeSingleTrainee(id);
    },
    [fetchAndMergeSingleTrainee]
  );

  const enterCoachPreview = useCallback(
    async (id: string) => {
      coachPreviewTraineeIdRef.current = id;
      setCoachPreviewTraineeId(id);
      previewLoadingTraineeIdRef.current = id;
      try {
        await fetchAndMergeSingleTrainee(id, { checkPreviewMatch: true });
      } finally {
        if (previewLoadingTraineeIdRef.current === id) {
          previewLoadingTraineeIdRef.current = null;
        }
      }
    },
    [fetchAndMergeSingleTrainee]
  );

  const runHeartbeatAndVersionCheck = useCallback(async () => {
    if (typeof window === 'undefined' || !window.navigator.onLine) return;
    lastHeartbeatAtRef.current = Date.now();
    try {
      const localAndroid = isNativeAndroidApp()
        ? await getNativeInstalledAppVersion()
        : null;
      const hbHeaders: Record<string, string> = {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'x-spot-client-platform': detectClientPlatform(),
        'x-spot-web-build-id': CLIENT_WEB_BUILD_ID,
      };
      if (localAndroid) {
        hbHeaders['x-spot-android-version-code'] = String(
          localAndroid.versionCode
        );
        if (localAndroid.versionName) {
          hbHeaders['x-spot-android-version-name'] = String(
            localAndroid.versionName
          );
        }
      }

      const res = await fetch(`/api/auth/heartbeat?t=${Date.now()}`, {
        cache: 'no-store',
        headers: hbHeaders,
      });

      const data = (await res.json().catch(() => null)) as {
        authenticated?: boolean;
        code?: AuthRejectionCode;
        error?: string;
        webBuildId?: string;
        androidPolicy?: RemoteAndroidPolicyPayload;
      } | null;

      if (localAndroid && data?.androidPolicy) {
        const nextUpdateInfo = buildAppUpdateInfoFromRemote(
          localAndroid,
          data.androidPolicy
        );
        setAndroidUpdateInfo((prev) => ({
          ...nextUpdateInfo,
          // שמור releaseNotes / latestVersionName מ-GitHub אם שרת ה-heartbeat לא כלל אותם
          latestVersionName:
            nextUpdateInfo.latestVersionName !== '1.0.0' || !prev
              ? nextUpdateInfo.latestVersionName
              : prev.latestVersionName,
          latestVersionCode: Math.max(
            nextUpdateInfo.latestVersionCode,
            prev?.latestVersionCode || 1
          ),
        }));
      }

      if (
        (res.status === 401 || res.status === 403) &&
        currentUserRef.current &&
        data?.code &&
        data.code !== 'UNAUTHENTICATED'
      ) {
        clearAllClientSessionState(
          {
            code: data.code,
            message:
              data.error ||
              'החיבור למערכת הופסק מרחוק. אנא התחבר מחדש.',
          },
          `heartbeat_${res.status}`
        );
        return;
      }

      if (res.status === 401 && currentUserRef.current) {
        clearAllClientSessionState(
          {
            code: 'SESSION_REVOKED',
            message: 'פג תוקף החיבור או שנותקת מהמערכת. אנא התחבר מחדש.',
          },
          'heartbeat_401'
        );
        return;
      }

      if (data?.webBuildId && isWebVersionMismatch(data.webBuildId)) {
        if (!canAutoHardRefresh(data.webBuildId)) {
          // Already auto-refreshed once for this build in this opening: banner + button only.
          reportAutoRefreshBlocked(data.webBuildId);
          setPendingWebUpdateBuildId(data.webBuildId);
        } else if (
          isSpotEditingBusy() ||
          syncingCountRef.current > 0 ||
          liveBgJobIdsRef.current.length > 0
        ) {
          setPendingWebUpdateBuildId(data.webBuildId);
        } else {
          void performHardRefresh(data.webBuildId);
        }
      }
    } catch {
      // Fail-open ברשת זמנית: לא חוסמים או מנתקים על שגיאת אינטרנט רגעית
    }
  }, [clearAllClientSessionState]);

  useEffect(() => {
    if (!pendingWebUpdateBuildId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tryFlushRefresh = () => {
      if (
        isSpotEditingBusy() ||
        syncingCountRef.current > 0 ||
        liveBgJobIdsRef.current.length > 0
      ) {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (
          !isSpotEditingBusy() &&
          syncingCountRef.current === 0 &&
          liveBgJobIdsRef.current.length === 0
        ) {
          void performHardRefresh(pendingWebUpdateBuildId);
        }
      }, 250);
    };
    tryFlushRefresh();
    const unsub = subscribeSpotEditingBusy(tryFlushRefresh);
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, [pendingWebUpdateBuildId, syncingCount, liveBgJobIds.length]);

  useEffect(() => {
    async function initSecureSession() {
      const bootStartAt = Date.now();
      const priorHint = getKnownAuthSessionHint();
      let sessionMs = 0;
      let hbMs = 0;
      try {
        const sessionStartAt = Date.now();
        const sessionPromise = fetch(`/api/auth/session?t=${Date.now()}`, {
          cache: 'no-store',
        }).then((r) => {
          sessionMs = Math.max(0, Date.now() - sessionStartAt);
          return r;
        });
        const hbStartAt = Date.now();
        const hbPromise = runHeartbeatAndVersionCheck().finally(() => {
          hbMs = Math.max(0, Date.now() - hbStartAt);
        });
        const [sessionRes] = await Promise.all([sessionPromise, hbPromise]);

        if (sessionRes.ok) {
          const sessionData = (await sessionRes.json().catch(() => null)) as {
            user?: AuthSessionUser | null;
            code?: AuthRejectionCode;
            diagCode?: string;
            error?: string;
          } | null;
          if (sessionData?.user) {
            recordKnownAuthSessionHint(sessionData.user);
            currentUserRef.current = sessionData.user;
            lastSyncVersionRef.current = null;
            lastSyncUserKeyRef.current = null;
            setCurrentUser(sessionData.user);
            await pruneOutboxItemsNotOwnedBy(sessionData.user.id);
            await refreshOutboxCount(sessionData.user.id);
            await fetchAuthorizedData();
            const dataDiag = lastDataFetchDiagRef.current;
            const totalReadyMs = Math.max(0, Date.now() - bootStartAt);
            if (
              totalReadyMs >= 2000 ||
              sessionMs >= 800 ||
              dataDiag.payloadKB >= 250 ||
              !dataDiag.ok
            ) {
              trackClientEvent(
                dataDiag.ok ? 'performance' : 'client_error',
                'app_startup_profile',
                {
                  screen:
                    sessionData.user.role === 'trainee'
                      ? 'trainee_app'
                      : 'coach_dashboard',
                  flushNow: true,
                  details: {
                    sessionMs,
                    hbMs,
                    dataMs: dataDiag.durationMs,
                    dataStatus: dataDiag.status,
                    dataPayloadKB: dataDiag.payloadKB,
                    totalReadyMs,
                    hadPriorSession: Boolean(priorHint),
                    userId: sessionData.user.id,
                    ...getClientRuntimeContext(),
                  },
                }
              );
            }
          } else {
            if (priorHint) {
              trackClientEvent('client_error', 'session_lost_on_startup', {
                screen: 'auth_gate',
                flushNow: true,
                details: {
                  priorUserId: priorHint.userId,
                  priorRole: priorHint.role,
                  priorPlatform: priorHint.platform,
                  priorAgeMin: priorHint.setAt
                    ? Math.max(0, Math.round((Date.now() - priorHint.setAt) / 60_000))
                    : null,
                  sessionStatus: sessionRes.status,
                  diagCode: sessionData?.diagCode || 'UNAUTHENTICATED_NO_COOKIE',
                  code: sessionData?.code,
                  sessionMs,
                  hbMs,
                  totalReadyMs: Math.max(0, Date.now() - bootStartAt),
                  ...getClientRuntimeContext(),
                },
              });
            }
            if (
              sessionData?.code &&
              sessionData.code !== 'UNAUTHENTICATED' &&
              sessionData.error
            ) {
              setSessionNotice({
                code: sessionData.code,
                message: sessionData.error,
              });
            }
          }
        } else if (priorHint && sessionRes.status !== 503) {
          trackClientEvent('client_error', 'session_lost_on_startup', {
            screen: 'auth_gate',
            flushNow: true,
            details: {
              priorUserId: priorHint.userId,
              priorRole: priorHint.role,
              priorPlatform: priorHint.platform,
              sessionStatus: sessionRes.status,
              diagCode: `HTTP_${sessionRes.status}`,
              sessionMs,
              hbMs,
              ...getClientRuntimeContext(),
            },
          });
        }
      } catch (err) {
        if (priorHint) {
          trackClientEvent('client_error', 'session_startup_network_error', {
            screen: 'auth_gate',
            flushNow: true,
            details: {
              priorUserId: priorHint.userId,
              priorRole: priorHint.role,
              message: err instanceof Error ? err.message : 'network error',
              sessionMs,
              hbMs,
              ...getClientRuntimeContext(),
            },
          });
        }
      } finally {
        setHydrated(true);
      }
    }
    initSecureSession();
  }, [fetchAuthorizedData, runHeartbeatAndVersionCheck]);

  // דופק אבטחה וגרסאות כל 5 שניות כשהמשתמש מחובר וצופה במסך + סנכרון מלא כל 25 שניות + חזרה מרקע
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onReturnToForeground = () => {
      if (document.visibilityState === 'hidden') return;
      if (!window.navigator.onLine) return;
      if (outboxCountRef.current > 0) {
        void flushPendingOutboxNow().then((synced) => {
          if (synced > 0 && currentUserRef.current) {
            void fetchAuthorizedData({ force: true });
          }
        });
      }
      if (Date.now() - lastHeartbeatAtRef.current >= 1500) {
        void runHeartbeatAndVersionCheck();
      }
      if (
        currentUserRef.current &&
        Date.now() - lastFetchAtRef.current >= 3500
      ) {
        void fetchAuthorizedData();
      }
    };

    window.addEventListener('focus', onReturnToForeground);
    document.addEventListener('visibilitychange', onReturnToForeground);

    // ריווח חכם של בדיקת הסשן והנוכחות (35s למשתמש מחובר, 60s למסך כניסה) כדי לשמור על מכסת Vercel/Supabase
    const hbIntervalMs = currentUser ? 35000 : 60000;
    const hbInterval = setInterval(() => {
      if (document.visibilityState === 'visible' && window.navigator.onLine) {
        void runHeartbeatAndVersionCheck();
      }
    }, hbIntervalMs);

    const dataPollMs = currentUser?.role === 'trainee' ? 30000 : 60000;
    const dataInterval = currentUser
      ? setInterval(() => {
          if (document.visibilityState === 'visible' && window.navigator.onLine) {
            void fetchAuthorizedData();
          }
        }, dataPollMs)
      : null;

    return () => {
      window.removeEventListener('focus', onReturnToForeground);
      document.removeEventListener('visibilitychange', onReturnToForeground);
      clearInterval(hbInterval);
      if (dataInterval) clearInterval(dataInterval);
    };
  }, [currentUser, fetchAuthorizedData, runHeartbeatAndVersionCheck]);

  // סנכרון צעדים אוטומטי מאפליקציית האנדרואיד (Health Connect + Google Play Services Local Recording + WorkManager)
  const syncNativeAndroidSteps = useCallback(async () => {
    if (!isNativeAndroidApp() || !currentUser || currentUser.role !== 'trainee') {
      return;
    }
    try {
      const datesToSync = [getLocalDateOffsetIso(1), getLocalDateOffsetIso(0)];
      const [tokenRes, readings] = await Promise.all([
        fetch('/api/steps/sync', { cache: 'no-store' }).catch(() => null),
        readNativeDailySteps(datesToSync),
      ]);

      if (tokenRes && tokenRes.ok && typeof window !== 'undefined') {
        const tokenJson = (await tokenRes.json().catch(() => null)) as {
          syncToken?: string;
        } | null;
        if (tokenJson?.syncToken) {
          await configureBackgroundStepsSync({
            baseUrl: window.location.origin,
            syncToken: tokenJson.syncToken,
            enabled: true,
          });
        }
      }

      if (readings.length === 0) return;

      const syncRes = await fetch('/api/steps/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: readings.map((r) => ({
            date: r.date,
            steps: r.steps,
            source: r.source,
            syncedAt: new Date().toISOString(),
          })),
        }),
      });

      if (syncRes.ok) {
        const result = (await syncRes.json().catch(() => ({}))) as {
          synced?: Record<
            string,
            {
              steps: number;
              stepsSource: StepsSyncSource;
              stepsSyncedAt: string;
              deviceSteps?: number;
              deviceStepsSource?: DailyLog['deviceStepsSource'];
              deviceStepsSyncedAt?: string;
              stepsOverride?: StepsOverride | null;
            }
          >;
        };
        const syncedMap = result?.synced || {};
        if (Object.keys(syncedMap).length > 0) {
          const applyStepsUpdate = (list: TraineeProfile[]) =>
            list.map((t) => {
              if (t.id !== currentUser.id) return t;
              const nextLogs = { ...t.logs };
              for (const [dKey, sInfo] of Object.entries(syncedMap)) {
                const prevDay = nextLogs[dKey] || {
                  date: dKey,
                  dayType: 'workout',
                  waterCups: 0,
                  waterGoal: 12,
                  weightKg: t.currentWeight,
                  meals: {},
                };
                // The server answers with the EFFECTIVE steps (device reading + any coach override) and the raw device fields.
                const syncedDay: DailyLog = {
                  ...prevDay,
                  steps: sInfo.steps,
                  stepsSource: sInfo.stepsSource,
                  stepsSyncedAt: sInfo.stepsSyncedAt,
                };
                if (typeof sInfo.deviceSteps === 'number') {
                  syncedDay.deviceSteps = sInfo.deviceSteps;
                  if (sInfo.deviceStepsSource) syncedDay.deviceStepsSource = sInfo.deviceStepsSource;
                  if (sInfo.deviceStepsSyncedAt) syncedDay.deviceStepsSyncedAt = sInfo.deviceStepsSyncedAt;
                }
                if (sInfo.stepsOverride) syncedDay.stepsOverride = sInfo.stepsOverride;
                else if (sInfo.stepsOverride === null) delete syncedDay.stepsOverride;
                nextLogs[dKey] = syncedDay;
              }
              return { ...t, logs: nextLogs };
            });
          traineesRef.current = applyStepsUpdate(traineesRef.current);
          setTrainees((prev) => applyStepsUpdate(prev));
        }
      }
    } catch {
      // שקט: לא חוסם את האפליקציה
    }
  }, [currentUser]);

  const refreshAndroidVersionGate = useCallback(async () => {
    if (!isNativeAndroidApp()) return null;
    const info = await checkNativeAppUpdate();
    if (info) {
      setAndroidUpdateInfo(info);
    }
    return info;
  }, []);

  useEffect(() => {
    if (!isNativeAndroidApp()) return;
    let active = true;
    checkNativeAppUpdate().then((info) => {
      if (active && info) {
        setAndroidUpdateInfo(info);
      }
    });
    const unsubResume = subscribeAndroidAppResume(() => {
      void refreshAndroidVersionGate();
    });
    return () => {
      active = false;
      unsubResume();
    };
  }, [refreshAndroidVersionGate]);

  useEffect(() => {
    if (!isNativeAndroidApp() || !currentUser || currentUser.role !== 'trainee') {
      return;
    }
    void syncNativeAndroidSteps();
    const unsub = subscribeAndroidAppResume(() => {
      void syncNativeAndroidSteps();
    });
    return unsub;
  }, [currentUser, syncNativeAndroidSteps]);

  const activeAndroidTraineeId =
    isNativeAndroidApp() && currentUser?.role === 'trainee'
      ? currentUser.id
      : '';
  const activeWebTraineeId =
    !isNativeAndroidApp() && currentUser?.role === 'trainee'
      ? currentUser.id
      : '';
  const activeCoachWebId =
    !isNativeAndroidApp() &&
    (currentUser?.role === 'coach' || currentUser?.role === 'admin')
      ? currentUser.id
      : '';

  const handleAppUpdatePushSignal = useCallback(
    async (customTitle?: string, customBody?: string) => {
      void runHeartbeatAndVersionCheck();
      if (isNativeAndroidApp()) {
        setDismissedUpdateBanner(false);
        const info = await refreshAndroidVersionGate();
        if (info?.updateAvailable) {
          notifications.show({
            title:
              customTitle || `גרסה חדשה זמינה (v${info.latestVersionName})`,
            message:
              customBody ||
              'לחץ על "עדכן גרסה" בסרגל העליון להורדה והתקנה.',
            color: 'teal',
            autoClose: 7000,
          });
        } else if (info) {
          notifications.show({
            title: customTitle || 'האפליקציה מעודכנת',
            message:
              customBody ||
              `מותקנת אצלך הגרסה העדכנית (v${info.localVersionName}).`,
            color: 'green',
            autoClose: 5000,
          });
        }
        return;
      }

      if (typeof window !== 'undefined') {
        try {
          if ('serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration();
            await reg?.update();
          }
        } catch {
          // ignore
        }
        notifications.show({
          title: customTitle || 'עדכון חדש לאפליקציה',
          message:
            customBody ||
            'בודק גרסה חדשה... אם ישנו עדכון הוא ייטען אוטומטית בדפדפן.',
          color: 'teal',
          autoClose: 6000,
        });
      }
    },
    [refreshAndroidVersionGate, runHeartbeatAndVersionCheck]
  );

  const applyPushDeepLinkTarget = useCallback(
    (target: PushDeepLinkTarget, traineeId: string) => {
      if (target.kind === 'app-update' || target.screen === 'app-update') {
        void handleAppUpdatePushSignal();
        return;
      }
      if (!traineeId) return;
      const matchedTrainee = traineesRef.current.find((t) => t.id === traineeId);
      if (!matchedTrainee) {
        pendingDeepLinkRef.current = { target, traineeId };
        return;
      }

      const targetDate = target.date || getLocalDateOffsetIso(0);
      if (target.screen === 'meal' && target.mealSlotId) {
        const dispatchMealOpen = () => {
          setExternalOpenMealRequest({
            traineeId,
            date: targetDate,
            mealSlotId: target.mealSlotId!,
            ...(target.dayType ? { dayType: target.dayType } : {}),
            initialTab:
              target.kind === 'ai-meal' || target.focusChat ? 'meal-items' : undefined,
            ...(target.focusChat ? { focusChat: true } : {}),
            ...(target.kind === 'ai-meal' ? { focusAiExplanation: true } : {}),
            nonce: Date.now(),
          });
        };
        if (target.date && !matchedTrainee.logs?.[targetDate]) {
          void fetchAuthorizedData({ includeDate: targetDate }).finally(dispatchMealOpen);
        } else {
          dispatchMealOpen();
        }
        return;
      }

      if (target.screen === 'saved-meals') {
        setExternalSectionRequest({
          traineeId,
          section: 'saved-meals',
          ...(target.presetId ? { presetId: target.presetId } : {}),
          ...(target.focusChat ? { focusChat: true } : {}),
          nonce: Date.now(),
        });
        return;
      }

      const nextSection =
        target.screen === 'meal' || target.screen === 'inspector'
          ? 'journal'
          : target.screen;
      const dispatchSectionOpen = () => {
        setExternalSectionRequest({
          traineeId,
          section: nextSection,
          date: target.date,
          nonce: Date.now(),
        });
      };
      // today is always in the synced window: an empty today needs no extra fetch
      if (target.date && targetDate < israelTodayKey() && !matchedTrainee.logs?.[targetDate]) {
        void fetchAuthorizedData({ includeDate: targetDate }).finally(dispatchSectionOpen);
      } else {
        dispatchSectionOpen();
      }
    },
    [fetchAuthorizedData, handleAppUpdatePushSignal]
  );

  useEffect(() => {
    if (!hydrated || trainees.length === 0 || !pendingDeepLinkRef.current) return;
    const queued = pendingDeepLinkRef.current;
    pendingDeepLinkRef.current = null;
    applyPushDeepLinkTarget(queued.target, queued.traineeId);
  }, [hydrated, trainees.length, applyPushDeepLinkTarget]);

  const handleConsumeExternalMealRequest = useCallback((nonce: number) => {
    setExternalOpenMealRequest((prev) =>
      prev && prev.nonce === nonce ? null : prev
    );
  }, []);

  const handleConsumeExternalSectionRequest = useCallback((nonce: number) => {
    setExternalSectionRequest((prev) =>
      prev && prev.nonce === nonce ? null : prev
    );
  }, []);

  useEffect(() => {
    if (!activeAndroidTraineeId) {
      return;
    }

    let cancelled = false;

    void getAndroidPushStatus().then((status) => {
      if (cancelled || !status.firebaseConfigured) return;
      if (
        status.permissionState === 'granted' &&
        status.systemNotificationsEnabled
      ) {
        void requestAndRegisterAndroidPush();
      } else if (
        status.permissionState === 'prompt' &&
        !hasPromptedAndroidPushBefore()
      ) {
        setPushPromptOpen(true);
      }
    });

    sendPushForegroundHeartbeat(!document.hidden);
    const heartbeatTimer = window.setInterval(() => {
      if (!document.hidden) {
        sendPushForegroundHeartbeat(true);
      }
    }, 25000);
    const onVisibilityChange = () => {
      sendPushForegroundHeartbeat(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const unsubPush = subscribeAndroidPushLifecycle({
      onDeepLinkTarget: (target) => {
        if (!cancelled) applyPushDeepLinkTarget(target, activeAndroidTraineeId);
      },
      onForegroundCoachPush: (notif) => {
        if (cancelled) return;
        if (
          notif.target?.kind === 'app-update' ||
          notif.target?.screen === 'app-update'
        ) {
          void handleAppUpdatePushSignal(notif.title, notif.body);
          return;
        }
        void fetchAuthorizedData({ force: true });
        // בסיום ניתוח AI מוצג כבר באנר השלמה מובנה בתוך האפליקציה — מונעים טוסט כפול
        if (notif.target?.kind === 'ai-meal') {
          return;
        }
        notifications.show({
          title: notif.title || 'הודעה אישית מהמאמן',
          message: notif.body || 'המאמן שלך שלח לך עדכון חדש',
          color: 'orange',
          autoClose: 6000,
        });
      },
    });

    return () => {
      cancelled = true;
      window.clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubPush();
    };
  }, [
    activeAndroidTraineeId,
    applyPushDeepLinkTarget,
    fetchAuthorizedData,
    handleAppUpdatePushSignal,
  ]);

  useEffect(() => {
    if (!activeWebTraineeId) {
      return;
    }

    let cancelled = false;

    void ensurePushServiceWorkerRegistered().then(async () => {
      if (cancelled) return;
      await syncExistingWebPushIfGranted();
      if (cancelled) return;

      if (shouldShowIosAddToHomeBanner()) {
        setShowIosA2hsBanner(true);
      }

      const webSt = await getWebPushEnvironmentStatus();
      if (cancelled) return;
      let alreadyPrompted = true;
      try {
        alreadyPrompted =
          localStorage.getItem('spot_web_push_prompted_v1') === '1';
      } catch {
        alreadyPrompted = false;
      }

      if (
        webSt.webPushSupported &&
        webSt.vapidConfigured &&
        webSt.permissionState === 'default' &&
        !alreadyPrompted
      ) {
        setWebPushPromptOpen(true);
      }
    });

    const unsubWebPush = subscribeWebPushLifecycle({
      onDeepLinkTarget: (target) => {
        if (!cancelled) applyPushDeepLinkTarget(target, activeWebTraineeId);
      },
    });

    return () => {
      cancelled = true;
      unsubWebPush();
    };
  }, [activeWebTraineeId, applyPushDeepLinkTarget]);

  useEffect(() => {
    if (!activeCoachWebId) return;
    let cancelled = false;

    void ensurePushServiceWorkerRegistered().then(async () => {
      if (cancelled) return;
      await syncExistingWebPushIfGranted({
        apiPath: '/api/push/coach-alerts',
      });
      if (cancelled) return;
      if (shouldShowIosAddToHomeBanner()) {
        setShowIosA2hsBanner(true);
      }
    });

    const unsubCoachPush = subscribeWebPushLifecycle({
      enableHeartbeat: false,
      onDeepLinkTarget: (target) => {
        if (cancelled) return;
        if (target.kind === 'app-update' || target.screen === 'app-update') {
          void handleAppUpdatePushSignal();
          return;
        }
        if (target.traineeId) {
          setCoachPreviewTraineeId(null);
          const inRoster = traineesRef.current.some((t) => t.id === target.traineeId);
          if (inRoster) {
            void fetchAndMergeSingleTrainee(target.traineeId);
          } else {
            void fetchAuthorizedData({ force: true });
          }
          setExternalInspectTraineeRequest({
            traineeId: target.traineeId,
            ...(target.date ? { date: target.date } : {}),
            ...(target.mealSlotId ? { mealSlotId: target.mealSlotId } : {}),
            ...(target.presetId ? { presetId: target.presetId } : {}),
            ...(target.focusChat ? { focusChat: true } : {}),
            nonce: Date.now(),
          });
        } else {
          void fetchAuthorizedData({ force: true });
        }
      },
    });

    return () => {
      cancelled = true;
      unsubCoachPush();
    };
  }, [activeCoachWebId, fetchAndMergeSingleTrainee, fetchAuthorizedData, handleAppUpdatePushSignal]);

  const handleRenameTraineeProfile = useCallback(
    async (newName: string): Promise<{ error?: string }> => {
      if (!currentUser || currentUser.role !== 'trainee') {
        return { error: 'שינוי שם זמין רק במצב מתאמן' };
      }
      try {
        const res = await fetch('/api/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: newName }),
        });
        const data = (await res.json().catch(() => null)) as {
          error?: string;
          name?: string;
          avatar?: string;
          user?: AuthSessionUser;
        } | null;
        if (!res.ok || !data) {
          return { error: data?.error || 'שגיאה בעדכון שם המשתמש' };
        }
        const cleanName = data.name || newName.trim();
        const nextAvatar = data.avatar || cleanName.charAt(0) || 'מ';
        if (data.user) {
          setCurrentUser(data.user);
        } else {
          setCurrentUser((prev) => (prev ? { ...prev, name: cleanName } : prev));
        }
        const updateList = (list: TraineeProfile[]) =>
          list.map((t) =>
            t.id === currentUser.id
              ? { ...t, name: cleanName, avatar: nextAvatar }
              : t
          );
        traineesRef.current = updateList(traineesRef.current);
        setTrainees((prev) => updateList(prev));
        return {};
      } catch {
        return { error: 'שגיאת תקשורת בעדכון השם' };
      }
    },
    [currentUser]
  );

  const handlePushPreferencesUpdated = useCallback(
    (prefs: TraineePushPreferences) => {
      if (!currentUser || currentUser.role !== 'trainee') return;
      const updateList = (list: TraineeProfile[]) =>
        list.map((t) =>
          t.id === currentUser.id ? { ...t, pushPreferences: prefs } : t
        );
      traineesRef.current = updateList(traineesRef.current);
      setTrainees((prev) => updateList(prev));
    },
    [currentUser]
  );

  interface TraineeSaveDiagContext {
    operation: string;
    operationLabel?: string;
    date?: string;
    mealSlotId?: string;
    mealSlotName?: string;
    itemsCount?: number;
    itemNamesPreview?: string;
    calories?: number;
    photoCount?: number;
  }

  const postDataActionDetailed = async (
    payload: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<{
    res: Response | null;
    payloadKB: number;
    durationMs: number;
    timedOut: boolean;
    networkError: boolean;
  }> => {
    const opToken = Symbol('postDataAction');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20_000);
    activePostOpsRef.current.set(opToken, controller);
    syncingCountRef.current = activePostOpsRef.current.size;
    mutationEpochRef.current += 1;
    setSyncingCount(activePostOpsRef.current.size);
    setSyncError(null);
    // every write carries this install's id (stamped by the server on the meal-history events it writes)
    const bodyStr = JSON.stringify(payload.deviceId ? payload : { ...payload, deviceId: getClientDeviceId() });
    const payloadKB = Math.round(bodyStr.length / 1024);
    const startedAt = Date.now();
    try {
      const res = await fetch('/api/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
        body: bodyStr,
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        const cloned = await res
          .clone()
          .json()
          .catch(() => null) as {
          code?: AuthRejectionCode;
          error?: string;
        } | null;
        if (
          res.status === 401 ||
          cloned?.code === 'SESSION_REVOKED' ||
          cloned?.code === 'ACCOUNT_BLOCKED'
        ) {
          clearAllClientSessionState(
            {
              code: cloned?.code || 'SESSION_REVOKED',
              message:
                cloned?.error ||
                'נותקת מהמערכת או שחשבונך הושהה. אנא התחבר מחדש.',
            },
            `post_action_${res.status}`
          );
        }
      }
      return {
        res,
        payloadKB,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut: false,
        networkError: false,
      };
    } catch {
      const timedOut = controller.signal.aborted;
      if (currentUserRef.current) {
        setSyncError(
          timedOut
            ? 'בקשת השמירה ארכה זמן רב מדי – נסה שוב'
            : 'אין תקשורת עם השרת – השינויים האחרונים לא נשמרו'
        );
      }
      return {
        res: null,
        payloadKB,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        networkError: !timedOut,
      };
    } finally {
      clearTimeout(timeoutId);
      activePostOpsRef.current.delete(opToken);
      const remaining = activePostOpsRef.current.size;
      syncingCountRef.current = remaining;
      setSyncingCount(remaining);
    }
  };

  const postDataAction = async (payload: Record<string, unknown>) => {
    const out = await postDataActionDetailed(payload);
    return out.res;
  };
  const postDataActionRef = useRef(postDataAction);
  postDataActionRef.current = postDataAction;

  const parseApiErrorDetails = async (
    res: Response | null,
    fallbackMsg: string,
    timedOut = false
  ): Promise<{ message: string; httpStatus: number; rawSnippet?: string }> => {
    if (!res) {
      return {
        message: timedOut
          ? 'בקשת השמירה ארכה זמן רב מדי (Timeout) – נסה שוב'
          : 'שגיאת רשת – בדוק את החיבור לאינטרנט ונסה שוב',
        httpStatus: 0,
      };
    }
    const rawText = await res.text().catch(() => '');
    try {
      const json = rawText ? (JSON.parse(rawText) as { error?: unknown }) : null;
      if (json && typeof json.error === 'string' && json.error) {
        return {
          message: json.error,
          httpStatus: res.status,
          rawSnippet: rawText.slice(0, 200),
        };
      }
    } catch {
      // non-JSON response (e.g. Vercel 413 Request Entity Too Large)
    }
    if (res.status === 413) {
      return {
        message: 'נפח הנתונים לשמירה חרג ממגבלת השרת (413) — הארוחה לא נשמרה',
        httpStatus: 413,
        rawSnippet: rawText.slice(0, 200),
      };
    }
    const statusHint = res.status >= 400 ? ` (HTTP ${res.status})` : '';
    return {
      message: `${fallbackMsg}${statusHint}`,
      httpStatus: res.status,
      rawSnippet: rawText ? rawText.slice(0, 200) : undefined,
    };
  };

  const extractApiError = async (
    res: Response | null,
    fallbackMsg: string
  ): Promise<string> => {
    const parsed = await parseApiErrorDetails(res, fallbackMsg);
    return parsed.message;
  };

  const syncTraineeLogUpdate = async (
    updatedProfile: TraineeProfile,
    prevProfile?: TraineeProfile,
    contextMeta?: TraineeSaveDiagContext
  ) => {
    const granular = extractGranularTraineeMutation(prevProfile, updatedProfile);
    const actorUser = currentUserRef.current;
    const actorUserId = actorUser?.id || '';
    const actorRole = actorUser?.role || 'trainee';
    const isGranularOutboxEligible =
      Boolean(actorUserId) &&
      (granular.kind === 'patch-day-metrics' ||
        granular.kind === 'upsert-meal-slot');
    const action =
      granular.kind === 'patch-day-metrics'
        ? 'patch-day-metrics'
        : granular.kind === 'upsert-meal-slot'
        ? 'upsert-meal-slot'
        : currentUser?.role === 'trainee'
        ? 'trainee-self-update'
        : 'coach-update-trainee-log';

    // What this client had seen of the meal BEFORE the edit (the full local meal, not the slimmed granular one).
    // A meal copy that exists but carries no history (slim roster copy) sends no base at all: it cannot know,
    // so it must not claim "I have seen no events". '' is sent only when the slot was empty before the edit.
    const knownEventBases =
      granular.kind === 'upsert-meal-slot' && prevProfile
        ? conflictBasesForSave(
            actorRole,
            prevProfile.logs?.[granular.date]?.meals?.[granular.mealSlotId],
            String(currentUser?.id || ''),
            getClientDeviceId()
          )
        : [];

    const requestPayload: Record<string, unknown> =
      granular.kind === 'patch-day-metrics'
        ? {
            action: 'patch-day-metrics',
            traineeId: granular.traineeId,
            date: granular.date,
            patch: granular.patch,
            // what this device held before the edit: water goes in as a change, cardio sessions are merged
            ...(() => {
              const before = buildDayBase(prevProfile?.logs?.[granular.date]);
              const base: Record<string, unknown> = {};
              if ('waterCups' in granular.patch && typeof before.waterCups === 'number') base.waterCups = before.waterCups;
              if ('cardioLog' in granular.patch && before.cardio) base.cardio = before.cardio;
              return prevProfile?.logs?.[granular.date] && Object.keys(base).length > 0 ? { base } : {};
            })(),
          }
        : granular.kind === 'upsert-meal-slot'
        ? {
            action: 'upsert-meal-slot',
            traineeId: granular.traineeId,
            date: granular.date,
            mealSlotId: granular.mealSlotId,
            meal: granular.meal,
            // lets the server detect that the OTHER side (coach <-> trainee), or this user's other device, changed
            // this meal after we last saw it. The device id is stored with the queued payload: a replay keeps it.
            ...Object.fromEntries(knownEventBases.map((b) => [b.field, b.id])),
            deviceId: getClientDeviceId(),
          }
        : (() => {
            const bases = buildFullSaveBases(prevProfile, granular.delta);
            return { action, trainee: granular.delta, ...(bases ? { bases } : {}) };
          })();

    const idemKey = isGranularOutboxEligible ? generateOutboxItemId() : '';
    const granularDate = granular.kind === 'full-delta' ? '' : granular.date;
    const granularSlotId =
      granular.kind === 'upsert-meal-slot' ? granular.mealSlotId : undefined;

    // what the user last saw of the meal before this edit: shown later by the conflict dialog if the queued edit conflicts
    const conflictBaseForQueue = (() => {
      if (granular.kind !== 'upsert-meal-slot' || !prevProfile) return undefined;
      const before = prevProfile.logs?.[granular.date]?.meals?.[granular.mealSlotId];
      return before ? { items: toLiteItems(before.items), mealTime: before.mealTime } : undefined;
    })();

    const tryQueueOfflineFallback = async (
      reasonMsg: string,
      queueOpts?: { silent?: boolean; noRetryTimer?: boolean }
    ): Promise<boolean> => {
      if (!isGranularOutboxEligible || !idemKey || !actorUserId) return false;
      const queued = await enqueueOfflineOutboxItem({
        id: idemKey,
        actorUserId,
        actorRole,
        traineeId: updatedProfile.id,
        date: granularDate,
        ...(granularSlotId ? { mealSlotId: granularSlotId } : {}),
        action: granular.kind as 'patch-day-metrics' | 'upsert-meal-slot',
        payload: requestPayload,
        label: contextMeta?.operationLabel || contextMeta?.mealSlotName || 'נתונים',
        ...(conflictBaseForQueue ? { conflictBase: conflictBaseForQueue } : {}),
      });
      if (!queued) return false;
      await refreshOutboxCount(actorUserId);
      if (!queueOpts?.silent) {
        notifications.show({
          title: 'נשמר מקומית (תור אופליין)',
          message: `${reasonMsg} — השינוי יסתנכרן אוטומטית כשהחיבור יתייצב.`,
          color: 'yellow',
          autoClose: 5000,
        });
      }
      if (
        !queueOpts?.noRetryTimer &&
        typeof window !== 'undefined' &&
        window.navigator.onLine &&
        !outboxRetryTimerRef.current
      ) {
        outboxRetryTimerRef.current = setTimeout(() => {
          outboxRetryTimerRef.current = null;
          if (currentUserRef.current?.id && window.navigator.onLine) {
            void flushPendingOutboxNow();
          }
        }, 4000);
      }
      return true;
    };

    if (
      isGranularOutboxEligible &&
      typeof window !== 'undefined' &&
      window.navigator.onLine === false
    ) {
      if (await tryQueueOfflineFallback('אין חיבור לאינטרנט')) {
        return;
      }
    }

    // מניעת עקיפה כרונולוגית: אם יש עדכון מוקדם יותר באותו נתיב שממתין בתור האופליין,
    // מנסים לסנכרן קודם או מצטרפים לתור כדי ששינוי חדש לא יידרס ע"י עדכון ישן יותר
    if (actorUserId && outboxCountRef.current > 0) {
      const queuedBefore = await getOfflineOutboxItems({
        actorUserId,
        traineeId: updatedProfile.id,
        includeDeadLetter: false,
      });
      if (queuedBefore.length > 0 && typeof window !== 'undefined' && window.navigator.onLine) {
        await flushPendingOutboxNow({ refreshAfter: false });
      }
      if (isGranularOutboxEligible) {
        const remainingAfterFlush = await getOfflineOutboxItems({
          actorUserId,
          traineeId: updatedProfile.id,
          includeDeadLetter: false,
        });
        const hasBlockingSameLane = remainingAfterFlush.some(
          (it) =>
            it.date === granularDate &&
            it.action === granular.kind &&
            (granular.kind !== 'upsert-meal-slot' || it.mealSlotId === granularSlotId)
        );
        if (hasBlockingSameLane) {
          if (await tryQueueOfflineFallback('שמירה ברצף התור המקומי')) {
            return;
          }
        }
      }
    }

    let conflictPersisted = false;
    let posted = await postDataActionDetailed(
      requestPayload,
      idemKey ? { 'X-Idempotency-Key': idemKey } : undefined
    );
    if (posted.res?.status === 412 && granular.kind === 'upsert-meal-slot') {
      const conflict = (await posted.res.clone().json().catch(() => null)) as {
        code?: string;
        conflictEventId?: string;
        detail?: ConflictServerDetail | null;
      } | null;
      if (
        conflict?.code === 'MEAL_EDITED_BY_COACH' ||
        conflict?.code === 'MEAL_EDITED_BY_TRAINEE' ||
        conflict?.code === 'MEAL_EDITED_BY_OTHER_COACH' ||
        conflict?.code === 'MEAL_EDITED_ON_OTHER_DEVICE'
      ) {
        const decisionKey = coachConflictKey(
          granular.traineeId,
          granular.date,
          granular.mealSlotId,
          String(conflict.conflictEventId || '')
        );
        // Safety net: persist the unsaved change BEFORE asking, so leaving or killing the app while the
        // dialog is open loses nothing (the offline queue asks again next time the user is back).
        conflictPersisted = await tryQueueOfflineFallback('', { silent: true, noRetryTimer: true });
        // while this path waits for the user, the queue flush must not act on the same item
        const releaseClaim = conflictPersisted ? claimOutboxItem(idemKey) : () => {};
        const editor = editorForConflictCode(conflict.code);
        const otherLabel = otherSideLabel(editor);
        try {
          const remembered = recentCoachConflictChoice(decisionKey);
          const choice =
            remembered ??
            (await requestDecision({
              key: decisionKey,
              editor,
              mealLabel: contextMeta?.mealSlotName,
              detail: buildConflictDialogDetail({
                mealName: contextMeta?.mealSlotName,
                date: granular.date,
                baseMeal: prevProfile?.logs?.[granular.date]?.meals?.[granular.mealSlotId],
                mineItems: granular.meal.items,
                mineMealTime: granular.meal.mealTime,
                mineEditedAt: new Date().toISOString(),
                server: conflict.detail ?? null,
              }),
            }));
          if (choice !== 'defer' && !remembered) rememberCoachConflictChoice(decisionKey, choice);
          if (choice === 'defer' && conflictPersisted) {
            // nobody could answer (app in the background / dialog withdrawn): the change stays queued
            notifications.show({
              title: 'ההחלטה נדחתה',
              message: 'השינוי שלך שמור במכשיר ונשאל שוב כשתחזור לאפליקציה.',
              color: 'yellow',
              autoClose: 6000,
            });
            return;
          }
          if (choice === 'keep_mine') {
            // explicit override chosen by the user; kept on the payload so a queued retry of this same request
            // does not ask again. The server keeps the other side's version in the meal history.
            Object.assign(requestPayload, { overrideConcurrentEdit: true });
            posted = await postDataActionDetailed(
              requestPayload,
              idemKey ? { 'X-Idempotency-Key': idemKey } : undefined
            );
            if (posted.res?.ok) {
              if (conflictPersisted) {
                await removeOfflineOutboxItem(idemKey);
                conflictPersisted = false;
                await refreshOutboxCount(actorUserId);
              }
              notifications.show({
                title: 'נשמרה הגרסה שלך',
                message: `הגרסה של ${otherLabel} נשמרה בהיסטוריית הארוחה וניתן להחזיר אותה.`,
                color: 'teal',
                autoClose: 7000,
              });
              // learn the other side's events (one refetch, only after a resolved conflict) so the next save is not stale
              lastSyncVersionRef.current = null;
              void fetchAuthorizedData({ force: true });
            }
          } else if (choice === 'take_theirs') {
            // the user's version goes into the meal history (nothing else changes on the server), then the
            // other side's version is loaded as the current one
            const discard = await postDataActionDetailed(
              { ...requestPayload, discardConflictingEdit: true },
              idemKey ? { 'X-Idempotency-Key': idemKey } : undefined
            );
            if (discard.res?.ok) {
              if (conflictPersisted) {
                await removeOfflineOutboxItem(idemKey);
                conflictPersisted = false;
                await refreshOutboxCount(actorUserId);
              }
              notifications.show({
                title: `נטענה הגרסה של ${otherLabel}`,
                message: 'הגרסה שלך נשמרה בהיסטוריית הארוחה וניתן להחזיר אותה.',
                color: 'teal',
                autoClose: 7000,
              });
              lastSyncVersionRef.current = null;
              await fetchAuthorizedData({ force: true });
              return;
            }
            if (conflictPersisted) {
              // could not record the user's version right now: it stays queued and the remembered answer
              // finishes the job on the next sync, so nothing is lost
              notifications.show({
                title: 'הגרסה שלך עדיין לא נשמרה בהיסטוריה',
                message: 'אין חיבור יציב כרגע. ננסה שוב אוטומטית.',
                color: 'yellow',
                autoClose: 6000,
              });
              if (typeof window !== 'undefined' && !outboxRetryTimerRef.current) {
                outboxRetryTimerRef.current = setTimeout(() => {
                  outboxRetryTimerRef.current = null;
                  if (currentUserRef.current?.id && window.navigator.onLine) {
                    void flushPendingOutboxNow({ ignoreBackoff: true });
                  }
                }, 15000);
              }
              return;
            }
            posted = discard;
          }
        } finally {
          releaseClaim();
        }
      }
    }
    const { res, payloadKB, durationMs, timedOut, networkError } = posted;
    if (!res || !res.ok) {
      const isTransientOutage =
        networkError ||
        timedOut ||
        res?.status === 408 ||
        res?.status === 409 ||
        res?.status === 429 ||
        res?.status === 500 ||
        res?.status === 502 ||
        res?.status === 503 ||
        res?.status === 504;
      if (isTransientOutage && isGranularOutboxEligible) {
        const reason = timedOut
          ? 'הבקשה ארכה זמן רב'
          : networkError
          ? 'הרשת נקטעה זמנית'
          : res?.status === 409
          ? 'התנגשות שמירה מקבילית'
          : res?.status === 429
          ? 'עומס רגעי בשרת'
          : 'השרת עמוס זמנית';
        if (await tryQueueOfflineFallback(reason)) {
          return;
        }
      }

      if (conflictPersisted && !isTransientOutage) {
        // the safety copy of a conflicting change must not outlive a definitive failure
        await removeOfflineOutboxItem(idemKey);
        conflictPersisted = false;
        await refreshOutboxCount(actorUserId);
      }
      const errInfo = await parseApiErrorDetails(
        res,
        'שגיאה בשמירת הנתונים בשרת',
        timedOut
      );
      if (prevProfile) {
        const reverted = traineesRef.current.map((t) =>
          t.id === prevProfile.id ? prevProfile : t
        );
        traineesRef.current = reverted;
        setTrainees(reverted);
      }
      lastSyncVersionRef.current = null;
      setSyncError(errInfo.message);
      notifications.show({
        title: 'השמירה נכשלה — הנתונים לא נשמרו',
        message: errInfo.message,
        color: 'red',
        autoClose: 8000,
      });
      trackClientEvent('client_error', 'trainee_save_failed', {
        screen:
          currentUserRef.current?.role === 'trainee'
            ? 'trainee_app'
            : 'coach_dashboard',
        flushNow: true,
        details: {
          action,
          targetTraineeId: updatedProfile.id,
          operation: contextMeta?.operation || 'update_trainee',
          operationLabel: contextMeta?.operationLabel,
          date: contextMeta?.date,
          mealSlotId: contextMeta?.mealSlotId,
          mealSlotName: contextMeta?.mealSlotName,
          itemsCount: contextMeta?.itemsCount,
          itemNamesPreview: contextMeta?.itemNamesPreview,
          calories: contextMeta?.calories,
          photoCount: contextMeta?.photoCount,
          httpStatus: errInfo.httpStatus,
          timedOut,
          networkError,
          payloadKB,
          durationMs,
          message: errInfo.message,
          serverResponseSnippet: errInfo.rawSnippet,
          ...getClientRuntimeContext(),
        },
      });
      void fetchAuthorizedData({ force: (traineeMutationDepthRef.current.get(updatedProfile.id) || 0) <= 1 });
      throw new Error(errInfo.message);
    }

    if (outboxCountRef.current > 0 && typeof window !== 'undefined' && window.navigator.onLine) {
      void flushPendingOutboxNow({ refreshAfter: false });
    }
  };

  const commitTraineeMutation = async (
    traineeId: string,
    mutate: (t: TraineeProfile) => TraineeProfile,
    contextMeta?: TraineeSaveDiagContext
  ) => {
    const prevDepth = traineeMutationDepthRef.current.get(traineeId) || 0;
    traineeMutationDepthRef.current.set(traineeId, prevDepth + 1);
    const prevQueue =
      traineeMutationQueueRef.current.get(traineeId) || Promise.resolve();

    const runTask = prevQueue
      .catch(() => {})
      .then(async () => {
        const target = traineesRef.current.find((t) => t.id === traineeId);
        if (!target) return;
        const updatedTrainee = mutate(target);
        const nextList = traineesRef.current.map((t) =>
          t.id === traineeId ? updatedTrainee : t
        );
        traineesRef.current = nextList;
        setTrainees(nextList);
        await syncTraineeLogUpdate(updatedTrainee, target, contextMeta);
      });

    const settledMarker = runTask.then(
      () => undefined,
      () => undefined
    );
    traineeMutationQueueRef.current.set(traineeId, settledMarker);

    try {
      await runTask;
    } finally {
      const rem = Math.max(0, (traineeMutationDepthRef.current.get(traineeId) || 1) - 1);
      traineeMutationDepthRef.current.set(traineeId, rem);
      if (traineeMutationQueueRef.current.get(traineeId) === settledMarker) {
        traineeMutationQueueRef.current.delete(traineeId);
      }
    }
  };

  const handleLoginSuccess = async (user: AuthSessionUser) => {
    abortAllPendingPostActions();
    recordKnownAuthSessionHint(user);
    currentUserRef.current = user;
    lastSyncVersionRef.current = null;
    lastSyncUserKeyRef.current = null;
    traineeFullHistoryLoadedRef.current = false;
    setOlderLogsInfo(null);
    coachPreviewTraineeIdRef.current = null;
    coachInspectedTraineeIdRef.current = null;
    setSessionNotice(null);
    setCurrentUser(user);
    setCoachPreviewTraineeId(null);
    setSkippedCoachOnboarding(false);
    setSyncError(null);
    await pruneOutboxItemsNotOwnedBy(user.id);
    await refreshOutboxCount(user.id);
    await fetchAuthorizedData({ force: true });
    void runHeartbeatAndVersionCheck();
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    clearKnownAuthSessionHint();
    abortAllPendingPostActions();
    if (outboxRetryTimerRef.current) {
      clearTimeout(outboxRetryTimerRef.current);
      outboxRetryTimerRef.current = null;
    }
    outboxCountRef.current = 0;
    setPendingOutboxCount(0);
    setDeadLetterOutboxCount(0);
    void clearOfflineOutbox();
    clearStepsHistoryCache();
    clearMealHistoryCache();
    clearLoggedFoodsCache();
    try {
      await Promise.all([
        configureBackgroundStepsSync({
          baseUrl: '',
          syncToken: '',
          enabled: false,
        }).catch(() => {}),
        unregisterAndroidPushOnLogout().catch(() => {}),
        unregisterWebPushOnLogout({
          apiPath:
            currentUser?.role === 'trainee'
              ? '/api/push/register'
              : '/api/push/coach-alerts',
        }).catch(() => {}),
      ]);
      setPushPromptOpen(false);
      setWebPushPromptOpen(false);
      setShowIosA2hsBanner(false);
      setCoachPushSettings(null);
      setAdminShowScraperSources(false);
      setSemanticSearchEnabled(false);
      await fetch('/api/auth/session', { method: 'DELETE' }).catch(() => {});
      setCurrentUser(null);
      setTrainees([]);
      traineesRef.current = [];
      setTemplates([]);
      setGroups([]);
      setGlobalQuickChips([]);
      setTraineeGroupQuickChips([]);
      setGlobalCustomFoods([]);
      setMyCoachCustomFoods([]);
      setSharedCoachCustomFoods({});
      setCoaches([]);
      setMyCoachProfile(null);
      setCoachDirectory([]);
      setCoachPreviewTraineeId(null);
      setLocalBgJobs([]);
      acknowledgedAiJobIdsRef.current.clear();
    } finally {
      setLoggingOut(false);
    }
  };

  const handleCompleteTraineeOnboarding = async (
    traineeId: string,
    data: {
      name: string;
      goal?: string;
      currentWeight: number;
      targetWeight: number;
      onboarding: TraineeOnboardingData;
      measurement?: BodyMeasurementEntry;
    }
  ) => {
    await commitTraineeMutation(traineeId, (t) => {
      const nextMeas = data.measurement
        ? [...(t.measurementsHistory || []), data.measurement]
        : t.measurementsHistory || [];
      return {
        ...t,
        name: data.name || t.name,
        goal: data.goal?.trim() || data.onboarding.goal?.trim() || t.goal,
        currentWeight: data.currentWeight,
        targetWeight: data.targetWeight,
        onboarding: data.onboarding,
        measurementsHistory: nextMeas,
        weightHistory:
          t.weightHistory.length === 0 ||
          (!t.onboarding?.completed &&
            t.weightHistory.length === 1 &&
            t.weightHistory[0]?.date === 'התחלה')
            ? [{ date: 'התחלה', weight: data.currentWeight }]
            : [
                ...t.weightHistory,
                {
                  date: data.onboarding.completedAt || 'היום',
                  weight: data.currentWeight,
                },
              ],
      };
    });
  };

  const handleSaveBodyMeasurement = async (
    traineeId: string,
    measurement: BodyMeasurementEntry
  ) => {
    await commitTraineeMutation(traineeId, (t) => ({
      ...t,
      measurementsHistory: [...(t.measurementsHistory || []), measurement],
      onboarding: t.onboarding
        ? { ...t.onboarding, measurementsCompleted: true }
        : {
            completed: true,
            measurementsCompleted: true,
            dietaryPreferences: [],
            favoriteMustHaveFoods: [],
            dislikedOrAllergies: [],
            eatingChallenges: [],
          },
    }));
  };

  const handleCompleteCoachOnboarding = async (data: {
    name: string;
    phone: string;
    newPassword?: string;
    onboarding: CoachOnboardingData;
    starterTemplates: NutritionTemplate[];
    starterGroupNames: string[];
  }) => {
    const res = await postDataAction({
      action: 'coach-complete-onboarding',
      ...data,
    });
    if (res && res.ok) {
      const json = (await res.json().catch(() => null)) as {
        templates?: NutritionTemplate[];
        groups?: TraineeGroup[];
        myCoachProfile?: CoachProfile;
      } | null;
      setEditingCoachOnboarding(false);
      if (json && Array.isArray(json.templates) && Array.isArray(json.groups)) {
        setTemplates(json.templates);
        setGroups(json.groups);
        if (json.myCoachProfile) {
          const updatedProfile = json.myCoachProfile;
          setMyCoachProfile(updatedProfile);
          setCoaches((prev) =>
            prev.some((c) => c.id === updatedProfile.id)
              ? prev.map((c) => (c.id === updatedProfile.id ? updatedProfile : c))
              : [...prev, updatedProfile]
          );
          if (updatedProfile.name) {
            setCurrentUser((prev) =>
              prev && prev.id === updatedProfile.id && prev.name !== updatedProfile.name
                ? { ...prev, name: updatedProfile.name }
                : prev
            );
          }
        }
        lastSyncVersionRef.current = null;
      } else {
        await fetchAuthorizedData();
      }
    } else {
      const msg = await extractApiError(res, 'שגיאה בשמירת הגדרות המאמן');
      setSyncError(msg);
    }
  };

  const handleUpdateDailyActivity = async (
    traineeId: string,
    date: string,
    payload: {
      sleepHours?: number;
      steps?: number;
      stepsSource?: StepsSyncSource;
      stepsSyncedAt?: string;
      workoutLog?: DailyWorkoutLog;
      cardioLog?: DailyCardioLog;
    }
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date] || {
        date,
        dayType: 'workout',
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            ...(payload.sleepHours !== undefined
              ? { sleepHours: payload.sleepHours }
              : {}),
            ...(payload.steps !== undefined
              ? { steps: payload.steps }
              : {}),
            ...(payload.stepsSource !== undefined
              ? { stepsSource: payload.stepsSource }
              : {}),
            ...(payload.stepsSyncedAt !== undefined
              ? { stepsSyncedAt: payload.stepsSyncedAt }
              : {}),
            ...(payload.workoutLog !== undefined
              ? { workoutLog: payload.workoutLog }
              : {}),
            ...(payload.cardioLog !== undefined
              ? { cardioLog: payload.cardioLog }
              : {}),
          },
        },
      };
    });
  };

  // Coach-only: set (or clear with null) a day's step override. Sent as a patch carrying ONLY stepsOverride, so a
  // stale or slim local copy of the day can never overwrite its other fields; the server recomputes `steps`.
  const handleSetStepsOverride = async (
    traineeId: string,
    date: string,
    override: Pick<StepsOverride, 'mode' | 'value'> | null
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    const applyDay = (list: TraineeProfile[], day: DailyLog) =>
      list.map((t) => (t.id === traineeId ? { ...t, logs: { ...t.logs, [date]: day } } : t));
    const localDay = prevTrainees.find((t) => t.id === traineeId)?.logs?.[date];
    if (localDay) {
      const state = readDayStepsState(localDay);
      const optimistic = writeDayStepsState(localDay, {
        device: state.device,
        override: override
          ? { mode: override.mode, value: override.value, setAt: new Date().toISOString(), setBy: currentUser.id }
          : undefined,
      });
      traineesRef.current = applyDay(traineesRef.current, optimistic);
      setTrainees((prev) => applyDay(prev, optimistic));
    }
    const res = await postDataAction({
      action: 'patch-day-metrics',
      traineeId,
      date,
      patch: { stepsOverride: override ? { mode: override.mode, value: override.value } : null },
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      return { error: await extractApiError(res, 'שגיאה בעדכון הצעדים') };
    }
    clearStepsHistoryCache();
    try {
      const saved = (await res.clone().json()) as { dayLog?: DailyLog };
      if (saved?.dayLog) {
        const serverDay = saved.dayLog;
        traineesRef.current = applyDay(traineesRef.current, serverDay);
        setTrainees((prev) => applyDay(prev, serverDay));
      }
    } catch {
      /* the optimistic copy stays until the next refresh */
    }
    return {};
  };

  // Coach dashboard: replace one day's walk / run sessions. Sent as a patch carrying ONLY cardioLog (like the steps
  // override above): the generic day save fills a day that is not held locally with default water / weight values.
  // The base always goes along, empty when the day is not held, so sessions this client never saw are kept.
  const handleSetCardioLog = async (
    traineeId: string,
    date: string,
    cardioLog: DailyCardioLog
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return { error: 'אין הרשאה' };
    const localDay = traineesRef.current.find((t) => t.id === traineeId)?.logs?.[date];
    const res = await postDataAction({
      action: 'patch-day-metrics',
      traineeId,
      date,
      patch: { cardioLog },
      base: { cardio: buildDayBase(localDay).cardio ?? [] },
    });
    if (!res || !res.ok) return { error: await extractApiError(res, 'שגיאה בעדכון ההליכה') };
    clearStepsHistoryCache();
    const saved = (await res.json().catch(() => null)) as { dayLog?: DailyLog } | null;
    const serverDay = saved?.dayLog;
    if (serverDay) {
      const applyDay = (list: TraineeProfile[]) =>
        list.map((t) => (t.id === traineeId ? { ...t, logs: { ...t.logs, [date]: serverDay } } : t));
      traineesRef.current = applyDay(traineesRef.current);
      setTrainees(applyDay);
    }
    return {};
  };

  const handleUpdateActivityTargets = async (
    traineeId: string,
    activityTargets: TraineeActivityTargets
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    // A catalog that no longer describes the labels (chip toggled, type added) would mislead the rename list: drop it until the server answers.
    const keys = new Set((activityTargets.workoutTypes || []).map((x) => x.trim().toLowerCase()));
    const catalogMatches =
      Array.isArray(activityTargets.workoutTypeCatalog) &&
      activityTargets.workoutTypeCatalog.length === keys.size &&
      activityTargets.workoutTypeCatalog.every((e) => keys.has(e.label.trim().toLowerCase()));
    const optimistic: TraineeActivityTargets = catalogMatches
      ? activityTargets
      : { ...activityTargets, workoutTypeCatalog: undefined };
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId ? { ...t, activityTargets: optimistic } : t
      )
    );
    const res = await postDataAction({
      action: 'coach-update-activity-targets',
      traineeId,
      activityTargets,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בעדכון יעדי פעילות') };
    }
    // The server owns the workout type ids: adopt what it stored.
    try {
      const saved = (await res.clone().json()) as { activityTargets?: TraineeActivityTargets };
      if (saved?.activityTargets) {
        const serverTargets = saved.activityTargets;
        setTrainees((prev) => prev.map((t) => (t.id === traineeId ? { ...t, activityTargets: serverTargets } : t)));
      }
    } catch {
      /* the optimistic value stays; the next refresh brings the stored one */
    }
    return {};
  };

  const handleUpdateAiNotesAndSplit = async (
    traineeId: string,
    payload: {
      enableWorkoutRestSplit?: boolean;
      initializeRestFromWorkout?: boolean;
      coachAiNotes?: string;
      aiLearnedPreferences?: string[];
      showLearnedPreferencesInRecommendations?: boolean;
      goal?: string;
      onboardingOverrides?: {
        dietaryPreferences?: string[];
        dietaryPreferencesNote?: string;
        favoriteMustHaveFoods?: string[];
        favoriteMustHaveFoodsNote?: string;
        dislikedOrAllergies?: string[];
        dislikedOrAllergiesNote?: string;
        eatingChallenges?: string[];
        scheduleAndNotes?: string;
      };
    }
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    setTrainees((prev) =>
      prev.map((t) => {
        if (t.id !== traineeId) return t;
        const nextGoal = payload.goal?.trim() ? payload.goal.trim() : t.goal;
        const baseOb = t.onboarding || {
          completed: false,
          measurementsCompleted: false,
          dietaryPreferences: [],
          favoriteMustHaveFoods: [],
          dislikedOrAllergies: [],
          eatingChallenges: [],
        };
        const nextOnboarding =
          payload.onboardingOverrides || payload.goal !== undefined
            ? {
                ...baseOb,
                ...(nextGoal ? { goal: nextGoal } : {}),
                ...(payload.onboardingOverrides || {}),
              }
            : t.onboarding;
        let nextRestTemplate = t.restTemplate;
        if (
          payload.enableWorkoutRestSplit === true &&
          payload.initializeRestFromWorkout
        ) {
          const cloned = JSON.parse(
            JSON.stringify(t.workoutTemplate)
          ) as NutritionTemplate;
          const { sourceTemplateId: _dropSource, ...body } = cloned;
          nextRestTemplate = {
            ...body,
            id: t.restTemplate?.id || `${t.workoutTemplate?.id || 'plan'}-rest`,
            name:
              t.workoutTemplate?.name &&
              !t.workoutTemplate.name.includes('מנוחה')
                ? `${t.workoutTemplate.name} (מנוחה)`.slice(0, 80)
                : t.workoutTemplate?.name || 'תפריט מנוחה',
            dayType: 'rest',
            customizedAfterAssign: true,
          };
        }
        return {
          ...t,
          ...(payload.enableWorkoutRestSplit !== undefined
            ? { enableWorkoutRestSplit: payload.enableWorkoutRestSplit }
            : {}),
          ...(nextRestTemplate !== t.restTemplate
            ? { restTemplate: nextRestTemplate }
            : {}),
          ...(payload.coachAiNotes !== undefined
            ? { coachAiNotes: payload.coachAiNotes }
            : {}),
          ...(payload.aiLearnedPreferences !== undefined
            ? { aiLearnedPreferences: payload.aiLearnedPreferences }
            : {}),
          ...(payload.showLearnedPreferencesInRecommendations !== undefined
            ? {
                showLearnedPreferencesInRecommendations:
                  payload.showLearnedPreferencesInRecommendations,
              }
            : {}),
          goal: nextGoal,
          onboarding: nextOnboarding,
        };
      })
    );
    const res = await postDataAction({
      action: 'coach-update-ai-notes-and-split',
      traineeId,
      ...payload,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בשמירת הנחיות AI') };
    }
    const json = await res.json().catch(() => null);
    if (json && json.ok) {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === traineeId
            ? {
                ...t,
                ...(typeof json.enableWorkoutRestSplit === 'boolean'
                  ? { enableWorkoutRestSplit: json.enableWorkoutRestSplit }
                  : {}),
                ...(json.restTemplate ? { restTemplate: json.restTemplate } : {}),
                ...(json.goal !== undefined ? { goal: json.goal } : {}),
                ...(json.onboarding !== undefined ? { onboarding: json.onboarding } : {}),
                ...(json.coachAiNotes !== undefined ? { coachAiNotes: json.coachAiNotes } : {}),
                ...(Array.isArray(json.aiLearnedPreferences)
                  ? { aiLearnedPreferences: json.aiLearnedPreferences }
                  : {}),
                ...(typeof json.showLearnedPreferencesInRecommendations === 'boolean'
                  ? {
                      showLearnedPreferencesInRecommendations:
                        json.showLearnedPreferencesInRecommendations,
                    }
                  : {}),
              }
            : t
        )
      );
    }
    return {};
  };

  const handleSaveWeeklyCheckIn = async (
    traineeId: string,
    checkIn: WeeklyCheckInEntry
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => ({
      ...t,
      weeklyCheckIns: [...(t.weeklyCheckIns || []), checkIn],
    }));
  };

  const handlePreferenceLearned = (traineeId: string, prefs: string[]) => {
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId ? { ...t, aiLearnedPreferences: prefs } : t
      )
    );
  };

  const handleManageObservationDays = async (
    traineeId: string,
    payload: {
      toggleDate?: string;
      addFutureDays?: number;
      clearAll?: boolean;
      toggleBlockedDate?: string;
      addBlockedFutureDays?: number;
      clearBlockedAll?: boolean;
      restrictToObservationDaysWhenTodayIsObservation?: boolean;
      countObservationInStats?: boolean;
      setDayStatus?: { dates: string[]; status: 'observation' | 'blocked' | 'regular' };
      activeDateRange?: TraineeActiveDateRange;
      metricsSchedule?: TraineeMetricsScheduleConfig;
    }
  ): Promise<{ error?: string }> => {
    const res = await postDataAction({
      action: 'coach-manage-observation-days',
      traineeId,
      ...payload,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בעדכון הגדרות ימים') };
    }
    const json = await res.json().catch(() => null);
    if (!json) return { error: 'תגובה לא תקינה מהשרת' };
    const clearedObsLogs: string[] = Array.isArray(json.clearedObservationLogDates)
      ? json.clearedObservationLogDates
      : [];
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId
          ? {
              ...t,
              logs: clearedObsLogs.length
                ? clearedObsLogs.reduce(
                    (acc, iso) =>
                      acc[iso] ? { ...acc, [iso]: { ...acc[iso], isObservationDay: false } } : acc,
                    t.logs
                  )
                : t.logs,
              observationDates:
                json.observationDates ?? t.observationDates,
              blockedDates: json.blockedDates ?? t.blockedDates,
              restrictToObservationDaysWhenTodayIsObservation:
                json.restrictToObservationDaysWhenTodayIsObservation ??
                t.restrictToObservationDaysWhenTodayIsObservation,
              countObservationInStats:
                json.countObservationInStats ?? t.countObservationInStats,
              activeDateRange:
                json.activeDateRange !== undefined
                  ? json.activeDateRange
                  : t.activeDateRange,
              metricsSchedule:
                json.metricsSchedule !== undefined
                  ? json.metricsSchedule
                  : t.metricsSchedule,
            }
          : t
      )
    );
    return {};
  };

  const handleUpdateMealShortcuts = async (
    traineeId: string,
    shortcuts: MealCardShortcutId[]
  ): Promise<void> => {
    await commitTraineeMutation(traineeId, (t) => ({
      ...t,
      mealCardShortcuts: shortcuts.slice(0, 2),
    }));
  };

  const handleSavedMealAction = async (
    traineeId: string,
    payload: {
      op:
        | 'upsert'
        | 'toggle-pin'
        | 'toggle-favorite'
        | 'increment-use'
        | 'ask-question'
        | 'delete';
      preset?: Partial<SavedMealPreset>;
      presetId?: string;
      question?: string;
    }
  ): Promise<{ error?: string }> => {
    const isCompactOp =
      payload.op === 'toggle-pin' ||
      payload.op === 'toggle-favorite' ||
      payload.op === 'increment-use';
    const { res, payloadKB, durationMs, timedOut, networkError } =
      await postDataActionDetailed({
        action: 'trainee-manage-saved-meals',
        traineeId,
        ...payload,
        ...(isCompactOp ? { compact: true } : {}),
        // upsert/delete: answer with the changed saved meal only, not the whole list (Vercel FOT)
        ...(payload.op === 'upsert' || payload.op === 'delete' ? { compactSaved: true } : {}),
      });
    if (!res || !res.ok) {
      const errInfo = await parseApiErrorDetails(
        res,
        'שגיאה בשמירת הארוחה בספרייה',
        timedOut
      );
      trackClientEvent('client_error', 'saved_meal_upsert_failed', {
        screen:
          currentUserRef.current?.role === 'trainee'
            ? 'trainee_app'
            : 'coach_dashboard',
        flushNow: true,
        details: {
          action: 'trainee-manage-saved-meals',
          op: payload.op,
          operationLabel: `ספריית ארוחות (${payload.op})`,
          targetTraineeId: traineeId,
          mealSlotId: payload.preset?.mealSlotId,
          itemsCount: payload.preset?.items?.length,
          itemNamesPreview: payload.preset?.title,
          photoCount:
            payload.preset?.photoDataUrls?.length ||
            (payload.preset?.photoDataUrl ? 1 : 0),
          httpStatus: errInfo.httpStatus,
          timedOut,
          networkError,
          payloadKB,
          durationMs,
          message: errInfo.message,
          serverResponseSnippet: errInfo.rawSnippet,
          ...getClientRuntimeContext(),
        },
      });
      return { error: errInfo.message };
    }
    const json = await res.json().catch(() => null);
    if (json?.compactSaved && json?.upsertedPreset?.id) {
      const up = json.upsertedPreset as SavedMealPreset;
      setTrainees((prev) =>
        prev.map((t) => {
          if (t.id !== traineeId) return t;
          const list = t.savedMeals || [];
          return {
            ...t,
            savedMeals: list.some((m) => m.id === up.id)
              ? list.map((m) => (m.id === up.id ? up : m))
              : [up, ...list],
          };
        })
      );
    } else if (json?.compactSaved && typeof json?.deletedPresetId === 'string') {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === traineeId
            ? { ...t, savedMeals: (t.savedMeals || []).filter((m) => m.id !== json.deletedPresetId) }
            : t
        )
      );
    } else if (json?.compact && json?.updatedPreset) {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === traineeId
            ? {
                ...t,
                savedMeals: (t.savedMeals || []).map((m) =>
                  m.id === json.updatedPreset.id ? json.updatedPreset : m
                ),
              }
            : t
        )
      );
    } else if (json && Array.isArray(json.savedMeals)) {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === traineeId ? { ...t, savedMeals: json.savedMeals } : t
        )
      );
    }
    return {};
  };

  const handleManageToolsAndUnits = async (
    traineeId: string,
    payload: {
      customServingTools?: TraineeServingTool[];
      customFoodUnits?: TraineeCustomUnit[];
    }
  ): Promise<{ error?: string }> => {
    const res = await postDataAction({
      action: 'manage-custom-tools-and-units',
      traineeId,
      ...payload,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בשמירת הכלים והיחידות') };
    }
    const json = await res.json().catch(() => null);
    if (!json) return { error: 'תגובה לא תקינה מהשרת' };
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId
          ? {
              ...t,
              customServingTools:
                json.customServingTools ?? t.customServingTools,
              customFoodUnits: json.customFoodUnits ?? t.customFoodUnits,
            }
          : t
      )
    );
    return {};
  };

  const handleCustomFoodsUpdated = (res: CustomFoodsMutationResult) => {
    if (res.traineeId && Array.isArray(res.traineeCustomFoods)) {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === res.traineeId
            ? { ...t, customFoods: res.traineeCustomFoods }
            : t
        )
      );
    }
    if (Array.isArray(res.myCoachCustomFoods)) {
      setMyCoachCustomFoods(res.myCoachCustomFoods);
    }
    if (Array.isArray(res.globalCustomFoods)) {
      setGlobalCustomFoods(res.globalCustomFoods);
    }
  };

  const handleManageQuickChips = async (payload: {
    scope: 'user' | 'group' | 'coach-trainees' | 'global';
    op: 'touch' | 'upsert' | 'delete' | 'replace';
    traineeId?: string;
    groupId?: string;
    chip?: Partial<QuickContextChip>;
    chips?: Partial<QuickContextChip>[];
    chipId?: string;
  }): Promise<{ error?: string }> => {
    const res = await postDataAction({
      action: 'manage-quick-chips',
      ...payload,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בעדכון תגיות הקשר מהיר') };
    }
    const json = await res.json().catch(() => null);
    if (!json) return { error: 'תגובה לא תקינה מהשרת' };
    if (payload.scope === 'global' && Array.isArray(json.globalQuickChips)) {
      setGlobalQuickChips(json.globalQuickChips);
    } else if (
      payload.scope === 'coach-trainees' &&
      Array.isArray(json.updatedGroups)
    ) {
      const grpById = new Map(
        (json.updatedGroups as TraineeGroup[]).map((g) => [g.id, g])
      );
      setGroups((prev) => prev.map((g) => grpById.get(g.id) || g));
      if (payload.chip?.label) {
        const sharedChip: QuickContextChip = {
          id: `shared-${Date.now()}`,
          label: payload.chip.label,
          category: (payload.chip.category as QuickContextChip['category']) || 'prep',
          scope: 'coach',
          ...(payload.chip.dropdownKind ? { dropdownKind: payload.chip.dropdownKind } : {}),
          lastUsedAt: new Date().toISOString(),
          useCount: 1,
        };
        setTrainees((prev) =>
          prev.map((t) => ({
            ...t,
            recentContextChips: [
              sharedChip,
              ...(t.recentContextChips || []).filter(
                (c) => !(c.label === sharedChip.label && c.category === sharedChip.category)
              ),
            ],
          }))
        );
      }
    } else if (
      payload.scope === 'group' &&
      json.groupId &&
      Array.isArray(json.customQuickChips)
    ) {
      setGroups((prev) =>
        prev.map((g) =>
          g.id === json.groupId
            ? { ...g, customQuickChips: json.customQuickChips }
            : g
        )
      );
    } else if (
      payload.scope === 'user' &&
      payload.traineeId &&
      Array.isArray(json.recentContextChips)
    ) {
      setTrainees((prev) =>
        prev.map((t) =>
          t.id === payload.traineeId
            ? { ...t, recentContextChips: json.recentContextChips }
            : t
        )
      );
    }
    return {};
  };

  const handleReplySavedMeal = async (
    traineeId: string,
    payload: {
      presetId: string;
      reply: string;
      promoteToSlotId?: string;
    }
  ): Promise<{ error?: string }> => {
    const res = await postDataAction({
      action: 'coach-reply-saved-meal',
      traineeId,
      ...payload,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בשליחת תשובה למתאמן') };
    }
    const data = await res.json().catch(() => null);
    setTrainees((prev) =>
      prev.map((t) => {
        if (t.id !== traineeId) return t;
        const replyAt =
          typeof data?.repliedAt === 'string' ? data.repliedAt : new Date().toISOString();
        const replyBy =
          typeof data?.repliedBy === 'string'
            ? data.repliedBy
            : currentUser?.name || 'מאמן';
        const nextSaved = (t.savedMeals || []).map((m) => {
          if (m.id !== payload.presetId) return m;
          if (data?.preset && typeof data.preset === 'object') {
            return {
              ...m,
              ...(data.preset as SavedMealPreset),
              photoDataUrl: m.photoDataUrl,
              photoDataUrls: m.photoDataUrls,
            };
          }
          return {
            ...m,
            updatedAt: replyAt,
            coachQuestion: m.coachQuestion
              ? {
                  ...m.coachQuestion,
                  reply: payload.reply,
                  repliedAt: replyAt,
                  repliedBy: replyBy,
                  status: 'answered' as const,
                  recommendedPromoted:
                    Boolean(payload.promoteToSlotId) || m.coachQuestion.recommendedPromoted,
                }
              : undefined,
          };
        });
        return {
          ...t,
          savedMeals: nextSaved,
          ...(data?.workoutTemplate
            ? { workoutTemplate: data.workoutTemplate as NutritionTemplate }
            : {}),
          ...(data?.restTemplate
            ? { restTemplate: data.restTemplate as NutritionTemplate }
            : {}),
        };
      })
    );
    return {};
  };

  const patchTraineeChatThread = useCallback(
    (
      traineeId: string,
      target:
        | { targetKind: 'logged_meal'; date: string; mealSlotId: string }
        | { targetKind: 'saved_preset'; presetId: string },
      nextChat: MealChatMessage[],
      nextReadState?: MealChatReadState,
      opts?: { promotedOptionText?: string; promoteToSlotId?: string; viewerRole?: 'trainee' | 'coach' | 'admin' }
    ) => {
      const nowIso = new Date().toISOString();
      const actorIsTrainee = opts?.viewerRole === 'trainee' && !coachPreviewTraineeIdRef.current;

      const applyPatch = (list: TraineeProfile[]): TraineeProfile[] =>
        list.map((t) => {
          if (t.id !== traineeId) return t;
          if (target.targetKind === 'saved_preset') {
            const nextSummary = buildMealChatSummary(nextChat, nextReadState);
            const nextSaved = (t.savedMeals || []).map((p) =>
              p.id === target.presetId
                ? {
                    ...p,
                    chat: nextChat,
                    ...(nextReadState ? { chatReadState: nextReadState } : {}),
                    ...(nextSummary ? { chatSummary: nextSummary } : { chatSummary: undefined }),
                  }
                : p
            );
            const promotedRes =
              opts?.promotedOptionText && opts?.promoteToSlotId
                ? applyPromotedOptionToTraineeTemplates(
                    t,
                    opts.promoteToSlotId,
                    opts.promotedOptionText
                  )
                : null;
            const nextPushHistory =
              actorIsTrainee && Array.isArray(t.pushHistory)
                ? t.pushHistory.map((e) =>
                    (e.presetId === target.presetId || e.sourceChatKey === `preset:${target.presetId}`) &&
                    !e.readAt
                      ? { ...e, readAt: nowIso }
                      : e
                  )
                : t.pushHistory;
            return {
              ...t,
              savedMeals: nextSaved,
              ...(promotedRes
                ? {
                    workoutTemplate: promotedRes.workoutTemplate,
                    restTemplate: promotedRes.restTemplate,
                  }
                : {}),
              ...(nextPushHistory ? { pushHistory: nextPushHistory } : {}),
            };
          }

          const day = t.logs?.[target.date] || {
            date: target.date,
            dayType: 'workout' as const,
            waterCups: 0,
            waterGoal: 12,
            weightKg: t.currentWeight,
            meals: {},
          };
          const existingMeal = day.meals?.[target.mealSlotId] || {
            mealSlotId: target.mealSlotId,
            items: [],
            updatedAt: nowIso,
          };
          const nextSummary = buildMealChatSummary(nextChat, nextReadState);
          const updatedMeal: LoggedMealEntry = {
            ...existingMeal,
            chat: nextChat,
            ...(nextReadState ? { chatReadState: nextReadState } : {}),
            ...(nextSummary ? { chatSummary: nextSummary } : { chatSummary: undefined }),
            ...(actorIsTrainee && existingMeal.coachEditState
              ? { coachEditState: { ...existingMeal.coachEditState, unreadBanner: false } }
              : {}),
          };
          const nextAlerts =
            actorIsTrainee && Array.isArray(t.coachMealAlerts)
              ? t.coachMealAlerts.map((a) =>
                  a.date === target.date && a.mealSlotId === target.mealSlotId
                    ? { ...a, dismissed: true, shownOnJournalVisit: true }
                    : a
                )
              : t.coachMealAlerts;
          const nextPushHistory =
            actorIsTrainee && Array.isArray(t.pushHistory)
              ? t.pushHistory.map((e) =>
                  (e.sourceChatKey === `meal:${target.date}:${target.mealSlotId}` ||
                    (e.targetMealSlotId === target.mealSlotId &&
                      (!e.targetDate || e.targetDate === target.date))) &&
                  !e.readAt
                    ? { ...e, readAt: nowIso }
                    : e
                )
              : t.pushHistory;
          return {
            ...t,
            ...(nextAlerts ? { coachMealAlerts: nextAlerts } : {}),
            ...(nextPushHistory ? { pushHistory: nextPushHistory } : {}),
            logs: {
              ...(t.logs || {}),
              [target.date]: {
                ...day,
                meals: {
                  ...(day.meals || {}),
                  [target.mealSlotId]: updatedMeal,
                },
              },
            },
          };
        });

      traineesRef.current = applyPatch(traineesRef.current);
      setTrainees(applyPatch);

      if (actorIsTrainee && target.targetKind === 'logged_meal') {
        setOlderUnreadChatAlerts((prev) =>
          prev.filter(
            (a) => !(a.date === target.date && a.mealSlotId === target.mealSlotId)
          )
        );
      }
    },
    []
  );

  const handleSendChatMessage = useCallback(
    async (params: {
      traineeId: string;
      targetKind: MealChatTargetKind;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
      text: string;
      photoUrls: string[];
      quotedTargets?: MealChatQuotedTarget[];
      replyToMessageId?: string;
      clientMessageId: string;
      promoteToSlotId?: string;
    }): Promise<{ ok: boolean; error?: string; promotedOptionText?: string }> => {
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'send', ...params }),
        });
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
          chat?: MealChatMessage[];
          chatReadState?: MealChatReadState;
          promotedOptionText?: string;
        } | null;
        if (!res.ok || !json?.ok || !Array.isArray(json.chat)) {
          return {
            ok: false,
            error: json?.error || 'שליחת ההודעה נכשלה — נסה שוב',
          };
        }
        const target =
          params.targetKind === 'saved_preset'
            ? { targetKind: 'saved_preset' as const, presetId: params.presetId || '' }
            : {
                targetKind: 'logged_meal' as const,
                date: params.date || '',
                mealSlotId: params.mealSlotId || '',
              };
        patchTraineeChatThread(params.traineeId, target, json.chat, json.chatReadState, {
          promotedOptionText: json.promotedOptionText,
          promoteToSlotId: params.promoteToSlotId,
          viewerRole: currentUserRef.current?.role,
        });
        return { ok: true, promotedOptionText: json.promotedOptionText };
      } catch {
        return { ok: false, error: 'שגיאת תקשורת בשליחת ההודעה' };
      }
    },
    [patchTraineeChatThread]
  );

  const handleEditChatMessage = useCallback(
    async (params: {
      traineeId: string;
      targetKind: MealChatTargetKind;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
      messageId: string;
      text: string;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'edit', ...params }),
        });
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
          chat?: MealChatMessage[];
          chatReadState?: MealChatReadState;
        } | null;
        if (!res.ok || !json?.ok || !Array.isArray(json.chat)) {
          return { ok: false, error: json?.error || 'עריכת ההודעה נכשלה' };
        }
        const target =
          params.targetKind === 'saved_preset'
            ? { targetKind: 'saved_preset' as const, presetId: params.presetId || '' }
            : {
                targetKind: 'logged_meal' as const,
                date: params.date || '',
                mealSlotId: params.mealSlotId || '',
              };
        patchTraineeChatThread(params.traineeId, target, json.chat, json.chatReadState, {
          viewerRole: currentUserRef.current?.role,
        });
        return { ok: true };
      } catch {
        return { ok: false, error: 'שגיאת תקשורת בעריכת ההודעה' };
      }
    },
    [patchTraineeChatThread]
  );

  const handleDeleteChatMessage = useCallback(
    async (params: {
      traineeId: string;
      targetKind: MealChatTargetKind;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
      messageId: string;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'delete', ...params }),
        });
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
          chat?: MealChatMessage[];
          chatReadState?: MealChatReadState;
        } | null;
        if (!res.ok || !json?.ok || !Array.isArray(json.chat)) {
          return { ok: false, error: json?.error || 'מחיקת ההודעה נכשלה' };
        }
        const target =
          params.targetKind === 'saved_preset'
            ? { targetKind: 'saved_preset' as const, presetId: params.presetId || '' }
            : {
                targetKind: 'logged_meal' as const,
                date: params.date || '',
                mealSlotId: params.mealSlotId || '',
              };
        patchTraineeChatThread(params.traineeId, target, json.chat, json.chatReadState, {
          viewerRole: currentUserRef.current?.role,
        });
        return { ok: true };
      } catch {
        return { ok: false, error: 'שגיאת תקשורת במחיקת ההודעה' };
      }
    },
    [patchTraineeChatThread]
  );

  const handleMarkChatRead = useCallback(
    async (params: {
      traineeId: string;
      targetKind: MealChatTargetKind;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
    }) => {
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'mark-read', ...params }),
        });
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          chat?: MealChatMessage[];
          chatReadState?: MealChatReadState;
        } | null;
        if (res.ok && json?.ok && Array.isArray(json.chat)) {
          const target =
            params.targetKind === 'saved_preset'
              ? { targetKind: 'saved_preset' as const, presetId: params.presetId || '' }
              : {
                  targetKind: 'logged_meal' as const,
                  date: params.date || '',
                  mealSlotId: params.mealSlotId || '',
                };
          patchTraineeChatThread(params.traineeId, target, json.chat, json.chatReadState, {
            viewerRole: currentUserRef.current?.role,
          });
        }
      } catch {
        // quiet background mark-read
      }
    },
    [patchTraineeChatThread]
  );

  const handleSyncActiveChatThread = useCallback(
    async (params: {
      traineeId: string;
      targetKind: MealChatTargetKind;
      date?: string;
      mealSlotId?: string;
      presetId?: string;
      since?: string;
    }): Promise<{ chatSyncStamp?: string }> => {
      try {
        const qs = new URLSearchParams({
          traineeId: params.traineeId,
          targetKind: params.targetKind,
        });
        if (params.date) qs.set('date', params.date);
        if (params.mealSlotId) qs.set('mealSlotId', params.mealSlotId);
        if (params.presetId) qs.set('presetId', params.presetId);
        if (params.since) qs.set('since', params.since);

        const res = await fetch(`/api/chat?${qs.toString()}`, { cache: 'no-store' });
        if (!res.ok) return {};
        const json = (await res.json().catch(() => null)) as {
          notModified?: boolean;
          chatSyncStamp?: string;
          chat?: MealChatMessage[];
          chatReadState?: MealChatReadState;
        } | null;
        if (!json) return {};
        if (!json.notModified && Array.isArray(json.chat)) {
          const target =
            params.targetKind === 'saved_preset'
              ? { targetKind: 'saved_preset' as const, presetId: params.presetId || '' }
              : {
                  targetKind: 'logged_meal' as const,
                  date: params.date || '',
                  mealSlotId: params.mealSlotId || '',
                };
          patchTraineeChatThread(params.traineeId, target, json.chat, json.chatReadState, {
            viewerRole: currentUserRef.current?.role,
          });
        }
        return { chatSyncStamp: json.chatSyncStamp };
      } catch {
        return {};
      }
    },
    [patchTraineeChatThread]
  );

  const handleMarkAllNotificationsRead = useCallback(async () => {
    const actor = currentUserRef.current;
    if (!actor || actor.role !== 'trainee' || coachPreviewTraineeIdRef.current) return;
    const prevTrainees = traineesRef.current;
    const prevOlder = olderUnreadChatAlerts;
    const localIso = new Date().toISOString();
    const guideVersion = prevTrainees.find((t) => t.id === actor.id)?.agentGuideNotice?.version;

    const applyReadAll = (list: TraineeProfile[]): TraineeProfile[] =>
      list.map((t) => {
        if (t.id !== actor.id) return t;
        const nextLogs: TraineeProfile['logs'] = { ...(t.logs || {}) };
        for (const [dKey, dayLog] of Object.entries(nextLogs)) {
          if (!dayLog?.meals) continue;
          const nextMeals = { ...dayLog.meals };
          let dayChanged = false;
          for (const [sId, m] of Object.entries(nextMeals)) {
            if (!m) continue;
            const effChat = getEffectiveMealChat(m, { date: dKey, trainee: t });
            const effRead = getEffectiveMealChatReadState(m, effChat);
            const hasChat = effChat.length > 0;
            const hasBanner = Boolean(m.coachEditState?.unreadBanner);
            if (hasChat || hasBanner) {
              nextMeals[sId] = {
                ...m,
                ...(hasChat
                  ? {
                      chat: effChat,
                      chatReadState: { ...(effRead || {}), traineeLastReadAt: localIso },
                    }
                  : {}),
                ...(hasBanner && m.coachEditState
                  ? { coachEditState: { ...m.coachEditState, unreadBanner: false } }
                  : {}),
              };
              dayChanged = true;
            }
          }
          if (dayChanged) {
            nextLogs[dKey] = { ...dayLog, meals: nextMeals };
          }
        }
        const nextSaved = (t.savedMeals || []).map((p) => {
          const effChat = getEffectivePresetChat(p, t);
          if (effChat.length === 0) return p;
          const effRead = getEffectivePresetChatReadState(p, effChat);
          return {
            ...p,
            chat: effChat,
            chatReadState: { ...(effRead || {}), traineeLastReadAt: localIso },
          };
        });
        const nextAlerts = (t.coachMealAlerts || []).map((a) =>
          a.dismissed ? a : { ...a, dismissed: true, shownOnJournalVisit: true }
        );
        const nextPush = (t.pushHistory || []).map((e) =>
          e.readAt ? e : { ...e, readAt: localIso }
        );
        return {
          ...t,
          logs: nextLogs,
          savedMeals: nextSaved,
          coachMealAlerts: nextAlerts,
          pushHistory: nextPush,
          ...(t.agentGuideNotice ? { agentGuideNotice: { ...t.agentGuideNotice, read: true } } : {}),
        };
      });

    traineesRef.current = applyReadAll(traineesRef.current);
    setTrainees(applyReadAll);
    setOlderUnreadChatAlerts([]);

    try {
      const res = await fetch('/api/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'mark-notifications-read',
          includeChats: true,
          ...(guideVersion ? { agentGuideVersion: guideVersion } : {}),
        }),
      });
      if (!res.ok) {
        traineesRef.current = prevTrainees;
        setTrainees(prevTrainees);
        setOlderUnreadChatAlerts(prevOlder);
      }
    } catch {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      setOlderUnreadChatAlerts(prevOlder);
    }
  }, [olderUnreadChatAlerts]);

  const handleMarkSingleNotificationRead = useCallback(
    async (item: {
      kind?: string;
      focusChat?: boolean;
      sourceChatKey?: string;
      sourceAlertId?: string;
      pushHistoryId?: string;
      mealEditKey?: { date: string; mealSlotId: string };
      presetId?: string;
      date?: string;
      mealSlotId?: string;
      agentGuideVersion?: number;
    }) => {
      const actor = currentUserRef.current;
      if (!actor || actor.role !== 'trainee' || coachPreviewTraineeIdRef.current) return;

      const isChatRelated = Boolean(
        item.sourceChatKey ||
          item.kind === 'meal_chat' ||
          item.kind === 'preset_chat' ||
          item.focusChat
      );
      const resolvedChatKey = isChatRelated
        ? item.sourceChatKey ||
          (item.presetId
            ? `preset:${item.presetId}`
            : item.date && item.mealSlotId
            ? `meal:${item.date}:${item.mealSlotId}`
            : undefined)
        : undefined;
      const localIso = new Date().toISOString();
      const prevTrainees = traineesRef.current;
      const prevOlder = olderUnreadChatAlerts;

      const applySingleRead = (list: TraineeProfile[]): TraineeProfile[] =>
        list.map((t) => {
          if (t.id !== actor.id) return t;
          let nextLogs = t.logs;
          let nextSaved = t.savedMeals;

          if (resolvedChatKey?.startsWith('meal:')) {
            const parts = resolvedChatKey.slice(5).split(':');
            const dKey = parts[0];
            const sId = parts.slice(1).join(':');
            const dayLog = t.logs?.[dKey];
            const meal = dayLog?.meals?.[sId];
            if (dayLog && meal) {
              const effChat = getEffectiveMealChat(meal, { date: dKey, trainee: t });
              const effRead = getEffectiveMealChatReadState(meal, effChat);
              const lastMsgIso = effChat.length > 0 ? effChat[effChat.length - 1].createdAt : undefined;
              const cutoff = lastMsgIso && lastMsgIso > localIso ? lastMsgIso : localIso;
              nextLogs = {
                ...(t.logs || {}),
                [dKey]: {
                  ...dayLog,
                  meals: {
                    ...dayLog.meals,
                    [sId]: {
                      ...meal,
                      chat: effChat,
                      chatReadState: { ...(effRead || {}), traineeLastReadAt: cutoff },
                      ...(item.mealEditKey &&
                      item.mealEditKey.date === dKey &&
                      item.mealEditKey.mealSlotId === sId &&
                      meal.coachEditState
                        ? {
                            coachEditState: {
                              ...meal.coachEditState,
                              unreadBanner: false,
                            },
                          }
                        : {}),
                    },
                  },
                },
              };
            }
          } else if (resolvedChatKey?.startsWith('preset:')) {
            const pId = resolvedChatKey.slice('preset:'.length);
            nextSaved = (t.savedMeals || []).map((p) => {
              if (p.id !== pId) return p;
              const effChat = getEffectivePresetChat(p, t);
              const effRead = getEffectivePresetChatReadState(p, effChat);
              const lastMsgIso = effChat.length > 0 ? effChat[effChat.length - 1].createdAt : undefined;
              const cutoff = lastMsgIso && lastMsgIso > localIso ? lastMsgIso : localIso;
              return {
                ...p,
                chat: effChat,
                chatReadState: { ...(effRead || {}), traineeLastReadAt: cutoff },
              };
            });
          } else if (item.mealEditKey) {
            const { date: dKey, mealSlotId: sId } = item.mealEditKey;
            const dayLog = t.logs?.[dKey];
            const meal = dayLog?.meals?.[sId];
            if (dayLog && meal?.coachEditState?.unreadBanner) {
              nextLogs = {
                ...(t.logs || {}),
                [dKey]: {
                  ...dayLog,
                  meals: {
                    ...dayLog.meals,
                    [sId]: {
                      ...meal,
                      coachEditState: { ...meal.coachEditState, unreadBanner: false },
                    },
                  },
                },
              };
            }
          }

          const nextAlerts = (t.coachMealAlerts || []).map((a) => {
            if (!a || (a.dismissed && a.shownOnJournalVisit)) return a;
            const matchAlert = item.sourceAlertId && a.id === item.sourceAlertId;
            const matchEdit =
              item.mealEditKey &&
              a.date === item.mealEditKey.date &&
              a.mealSlotId === item.mealEditKey.mealSlotId;
            if (!matchAlert && !matchEdit) return a;
            return { ...a, dismissed: true, shownOnJournalVisit: true };
          });

          const nextPush = (t.pushHistory || []).map((e) => {
            if (!e || e.readAt) return e;
            const matchId = item.pushHistoryId && e.id === item.pushHistoryId;
            const matchChat =
              resolvedChatKey &&
              (e.sourceChatKey === resolvedChatKey ||
                (e.presetId && resolvedChatKey === `preset:${e.presetId}`) ||
                (e.targetDate &&
                  e.targetMealSlotId &&
                  resolvedChatKey === `meal:${e.targetDate}:${e.targetMealSlotId}`));
            const matchAlert = item.sourceAlertId && e.sourceAlertId === item.sourceAlertId;
            if (!matchId && !matchChat && !matchAlert) return e;
            return { ...e, readAt: localIso };
          });

          return {
            ...t,
            logs: nextLogs,
            savedMeals: nextSaved,
            coachMealAlerts: nextAlerts,
            pushHistory: nextPush,
            ...(item.agentGuideVersion && t.agentGuideNotice
              ? { agentGuideNotice: { ...t.agentGuideNotice, read: true } }
              : {}),
          };
        });

      traineesRef.current = applySingleRead(traineesRef.current);
      setTrainees(applySingleRead);
      if (resolvedChatKey?.startsWith('meal:')) {
        const parts = resolvedChatKey.slice(5).split(':');
        const dKey = parts[0];
        const sId = parts.slice(1).join(':');
        setOlderUnreadChatAlerts((prev) =>
          prev.filter((o) => !(o.date === dKey && o.mealSlotId === sId))
        );
      }

      try {
        const res = await fetch('/api/data', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'mark-notifications-read',
            ...(item.pushHistoryId ? { pushHistoryIds: [item.pushHistoryId] } : {}),
            ...(resolvedChatKey ? { chatKeys: [resolvedChatKey] } : {}),
            ...(item.sourceAlertId ? { alertIds: [item.sourceAlertId] } : {}),
            ...(item.mealEditKey ? { mealEdits: [item.mealEditKey] } : {}),
            // the empty id list keeps the call scoped: without any scope it would mark everything as read
            ...(item.agentGuideVersion ? { agentGuideVersion: item.agentGuideVersion, pushHistoryIds: [] } : {}),
          }),
        });
        if (!res.ok) {
          traineesRef.current = prevTrainees;
          setTrainees(prevTrainees);
          setOlderUnreadChatAlerts(prevOlder);
        }
      } catch {
        traineesRef.current = prevTrainees;
        setTrainees(prevTrainees);
        setOlderUnreadChatAlerts(prevOlder);
      }
    },
    [olderUnreadChatAlerts]
  );

  const handleLoadSpecificDate = useCallback(
    async (dateIso: string): Promise<boolean> => {
      if (!dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return false;
      const me = currentUserRef.current;
      if (me?.role !== 'trainee') {
        await fetchAuthorizedData({ includeDate: dateIso });
        return lastDataFetchDiagRef.current.ok;
      }
      // A trainee asks for that ONE day only (not the 14-day window again); polls keep it (loadedIncludeDatesRef).
      loadedIncludeDatesRef.current.add(dateIso);
      try {
        const res = await fetch(`/api/data?dayOnly=${encodeURIComponent(dateIso)}&t=${Date.now()}`, {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        });
        if (res.status === 401 || res.status === 403) {
          // the normal sync path owns session / account rejections
          await fetchAuthorizedData({ force: true });
          return false;
        }
        if (!res.ok) return false;
        const json = (await res.json()) as {
          date?: string;
          dayLog?: TraineeProfile['logs'][string] | null;
          targetVersion?: TargetVersion | null;
          targetHistorySig?: string;
        };
        const dayLog = json.dayLog;
        const heldSig = traineesRef.current.find((t) => t.id === me.id)?.targetHistorySig || '';
        const sameHistory = (json.targetHistorySig || '') === heldSig;
        if (json.date === dateIso && (dayLog || (sameHistory && json.targetVersion))) {
          setTrainees((prev) =>
            prev.map((t) => {
              if (t.id !== me.id) return t;
              const withDay = dayLog && !t.logs?.[dateIso] ? { logs: { ...(t.logs || {}), [dateIso]: dayLog } } : {};
              // the version in force that day, so the old day shows its own targets (null = the live plan)
              const withVersion =
                sameHistory && json.targetVersion
                  ? { targetHistory: mergeKnownTargetVersions([json.targetVersion], t.targetHistory, true) }
                  : {};
              return { ...t, ...withDay, ...withVersion };
            })
          );
        }
        if (json.date === dateIso && !sameHistory) void refreshTraineeTargetHistory(me.id);
        return json.date === dateIso;
      } catch {
        return false;
      }
    },
    [fetchAuthorizedData, refreshTraineeTargetHistory]
  );

  /**
   * Trainee calendar: the stored days of ONE month (`?rangeFrom&rangeTo`), instead of the whole diary. The days are
   * kept across polls like single old days (loadedIncludeDatesRef), with the plan versions in force over the month.
   * `ok` false when the range could not be loaded (the caller offers a retry); `mealDays` = stored days with meals.
   */
  const handleLoadTraineeDateRange = useCallback(
    async (from: string, to: string): Promise<{ ok: boolean; mealDays: number }> => {
      const fail = { ok: false, mealDays: 0 };
      const me = currentUserRef.current;
      if (me?.role !== 'trainee' || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return fail;
      try {
        const res = await fetch(
          `/api/data?rangeFrom=${encodeURIComponent(from)}&rangeTo=${encodeURIComponent(to)}&t=${Date.now()}`,
          { cache: 'no-store', headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }
        );
        if (res.status === 401 || res.status === 403) {
          await fetchAuthorizedData({ force: true });
          return fail;
        }
        if (!res.ok) return fail;
        const json = (await res.json()) as {
          from?: string;
          to?: string;
          logs?: TraineeProfile['logs'];
          targetVersions?: TargetVersion[];
          targetHistorySig?: string;
        };
        if (json.from !== from || json.to !== to) return fail;
        const logs = json.logs && typeof json.logs === 'object' ? json.logs : {};
        for (const d of Object.keys(logs)) loadedIncludeDatesRef.current.add(d);
        const heldSig = traineesRef.current.find((t) => t.id === me.id)?.targetHistorySig || '';
        const sameHistory = (json.targetHistorySig || '') === heldSig;
        const versions = Array.isArray(json.targetVersions) ? json.targetVersions : [];
        setTrainees((prev) =>
          prev.map((t) => {
            if (t.id !== me.id) return t;
            let nextLogs = t.logs;
            for (const [d, dayLog] of Object.entries(logs)) {
              if (dayLog && !nextLogs?.[d]) nextLogs = { ...(nextLogs || {}), [d]: dayLog };
            }
            const withVersions =
              sameHistory && versions.length > 0
                ? { targetHistory: mergeKnownTargetVersions(versions, t.targetHistory, true) }
                : {};
            return nextLogs === t.logs && !('targetHistory' in withVersions) ? t : { ...t, logs: nextLogs, ...withVersions };
          })
        );
        if (!sameHistory) void refreshTraineeTargetHistory(me.id);
        const mealDays = Object.values(logs).filter((d) => d && Object.keys(d.meals || {}).length > 0).length;
        return { ok: true, mealDays };
      } catch {
        return fail;
      }
    },
    [fetchAuthorizedData, refreshTraineeTargetHistory]
  );

  // סנכרון משימות AI פתוחות ב-localStorage וניקוי אוטומטי כשמשימות הסתיימו בשרת
  useEffect(() => {
    if (typeof window === 'undefined' || !currentUser) return;
    const storageKey = `spot_bg_jobs_${currentUser.id}`;
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved) as PendingAiMealJob[];
        if (Array.isArray(parsed)) {
          setLocalBgJobs(parsed.slice(0, 8));
        }
      }
    } catch {
      // ignore
    }
  }, [currentUser]);

  useEffect(() => {
    if (typeof window === 'undefined' || !currentUser) return;
    const storageKey = `spot_bg_jobs_${currentUser.id}`;
    try {
      localStorage.setItem(storageKey, JSON.stringify(localBgJobs.slice(0, 8)));
    } catch {
      // ignore
    }
  }, [localBgJobs, currentUser]);

  // פולינג עדין כל 6 שניות כל עוד יש משימת AI פעילה שטרם פג תוקפה (מונע פולינג אינסופי על משימות יתומות)
  useEffect(() => {
    if (!currentUser) return;
    const hasServerProcessing = trainees.some((t) =>
      (t.pendingAiJobs || []).some((j) => isAiJobActivelyProcessing(j))
    );
    const hasLocalProcessing = localBgJobs.some((j) =>
      isAiJobActivelyProcessing(j)
    );
    if (!hasServerProcessing && !hasLocalProcessing) return;

    const timer = setInterval(() => {
      setLocalBgJobs((prev) => {
        const res = normalizePendingAiJobs(prev);
        return res.changed ? res.jobs : prev;
      });
      setTrainees((prev) => {
        let anyChanged = false;
        const next = prev.map((t) => {
          const res = normalizePendingAiJobs(t.pendingAiJobs);
          if (!res.changed) return t;
          anyChanged = true;
          return { ...t, pendingAiJobs: res.jobs };
        });
        return anyChanged ? next : prev;
      });
      void fetchAuthorizedData();
    }, 6000);
    return () => clearInterval(timer);
  }, [currentUser, trainees, localBgJobs, fetchAuthorizedData]);

  // סנכרון אוטומטי של localBgJobs כשהשרת כבר סיים ועדכן pendingAiJobs ב-DB או פג תוקף
  useEffect(() => {
    if (localBgJobs.length === 0) return;
    const nowMs = Date.now();
    setLocalBgJobs((prev) =>
      prev.filter((lj) => {
        const owner = trainees.find((t) => t.id === lj.targetTraineeId);
        const serverJob = owner?.pendingAiJobs?.find((sj) => sj.id === lj.id);
        if (serverJob && serverJob.status !== 'processing') return false;
        if (
          lj.status === 'processing' &&
          nowMs - Date.parse(lj.startedAt) > AI_JOB_STALE_TIMEOUT_MS
        ) {
          return false;
        }
        return true;
      })
    );
  }, [trainees, localBgJobs.length]);

  const mergeTraineeBgJobs = (profile: TraineeProfile): PendingAiMealJob[] => {
    const serverJobs = profile.pendingAiJobs || [];
    const merged = [...serverJobs];
    for (const lj of localBgJobs) {
      if (lj.targetTraineeId === profile.id && !merged.some((sj) => sj.id === lj.id)) {
        merged.unshift(lj);
      }
    }
    return normalizePendingAiJobs(merged).jobs.filter(
      (j) => !acknowledgedAiJobIdsRef.current.has(j.id)
    );
  };

  const handleStartBackgroundAiAnalysis = async (payload: {
    traineeId: string;
    date: string;
    mealSlotId: string;
    mealSlotName: string;
    mode: 'photo' | 'text' | 'adjust';
    imageDataUrl?: string;
    imageDataUrls?: string[];
    imageMetas?: { angle: PhotoAngleKind; labelProductName?: string }[];
    textPrompt?: string;
    baseItems?: LoggedFoodItem[];
    selectedTargetIds?: string[];
    correctionHistory?: { beforeNames?: string[]; prompt: string; at?: string }[];
    adjustmentPrompt?: string;
    contextParams?: AiContextParams;
  }): Promise<{ jobId: string }> => {
    const jobId = `aijob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nowIso = new Date().toISOString();
    const isAdjust = payload.mode === 'adjust';
    const draftMode: 'photo' | 'text' | 'adjust' = isAdjust
      ? 'adjust'
      : payload.mode === 'photo'
      ? 'photo'
      : 'text';
    const photosSnapshot = (payload.imageDataUrls || (payload.imageDataUrl ? [payload.imageDataUrl] : [])).map(
      (dataUrl, idx) => ({
        dataUrl,
        angle: payload.imageMetas?.[idx]?.angle || payload.contextParams?.imageAngles?.[idx] || 'unset',
        labelProductName:
          payload.imageMetas?.[idx]?.labelProductName ||
          payload.contextParams?.imageLabelProducts?.[idx],
      })
    );
    const failedDraftBase = {
      traineeId: payload.traineeId,
      date: payload.date,
      mealSlotId: payload.mealSlotId,
      mode: draftMode,
      photos: photosSnapshot.length > 0 ? photosSnapshot : undefined,
      textPrompt: payload.textPrompt,
      adjustmentPrompt: payload.adjustmentPrompt,
      selectedTargetIds: payload.selectedTargetIds,
      activeChipLabels: payload.contextParams?.activeChipLabels,
      chipQuantities: payload.contextParams?.chipQuantities,
      contextParams: payload.contextParams,
      includePreviousMealPhotos: Boolean(payload.contextParams?.includePreviousMealPhotos),
      failedAt: nowIso,
    };
    void saveFailedAiDraft(failedDraftBase);

    const startedJob: PendingAiMealJob = {
      id: jobId,
      targetTraineeId: payload.traineeId,
      date: payload.date,
      mealSlotId: payload.mealSlotId,
      mealSlotName: payload.mealSlotName,
      mode: payload.mode,
      replaceMealItems: isAdjust,
      summaryHint: (payload.adjustmentPrompt || payload.textPrompt || '').slice(0, 70),
      retryPayload: failedDraftBase,
      status: 'processing',
      startedAt: nowIso,
      lastHeartbeatAt: nowIso,
      stageText: isAdjust
        ? 'מעביר בקשת תיקון לעיבוד בשרת...'
        : payload.mode === 'photo'
        ? 'מעלה תמונות ומפעיל פענוח בשרת...'
        : 'שולח תיאור ארוחה למודל ה-AI...',
      acknowledged: false,
    };

    const abortController = new AbortController();
    bgJobAbortControllersRef.current.set(jobId, abortController);
    liveBgJobIdsRef.current = [jobId, ...liveBgJobIdsRef.current.filter((id) => id !== jobId)];
    setLiveBgJobIds((prev) => [jobId, ...prev.filter((id) => id !== jobId)]);
    setLocalBgJobs((prev) => [startedJob, ...prev.slice(0, 5)]);

    void (async () => {
      try {
        const reqBody = JSON.stringify({
          mode: isAdjust ? 'adjust-meal' : 'analyze',
          imageDataUrl:
            !payload.imageDataUrls || payload.imageDataUrls.length === 0
              ? payload.imageDataUrl
              : undefined,
          imageDataUrls: payload.imageDataUrls,
          textPrompt: payload.textPrompt,
          baseItems: payload.baseItems,
          selectedTargetIds: payload.selectedTargetIds,
          correctionHistory: payload.correctionHistory,
          adjustmentPrompt: payload.adjustmentPrompt,
          traineeId: payload.traineeId,
          date: payload.date,
          mealSlotId: payload.mealSlotId,
          contextParams: payload.contextParams,
          backgroundJob: {
            jobId,
            traineeId: payload.traineeId,
            date: payload.date,
            mealSlotId: payload.mealSlotId,
            mealSlotName: payload.mealSlotName,
            mode: payload.mode,
            summaryHint: (payload.adjustmentPrompt || payload.textPrompt || '').slice(0, 70),
          },
        });

        let res: Response | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (abortController.signal.aborted) return;
          try {
            const candidate = await fetch('/api/ai/analyze-meal', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: abortController.signal,
              body: reqBody,
            });
            res = candidate;
            // שגיאות 502/503/504 בעת Deploy או עומס שרת זמני מקבלות Retry אוטומטי שקט
            if (
              candidate.status !== 502 &&
              candidate.status !== 503 &&
              candidate.status !== 504
            ) {
              break;
            }
          } catch (fetchErr) {
            if (abortController.signal.aborted) throw fetchErr;
            res = null;
          }
          if (attempt < 2) {
            setLocalBgJobs((prev) =>
              prev.map((j) =>
                j.id === jobId
                  ? {
                      ...j,
                      stageText: `השרת בתהליך עדכון/סנכרון — מנסה שוב אוטומטית (${attempt + 2}/3)...`,
                    }
                  : j
              )
            );
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          }
        }

        if (abortController.signal.aborted) return;
        const data = res ? await res.json().catch(() => ({})) : {};
        if (res?.status === 202 && data?.inProgress) {
          // Another copy of this job is still running on the server. Keep the local job as "processing": the job
          // poll below adopts the server's result (completed or failed) when it lands.
          return;
        }
        if (data?.cancelled) {
          setLocalBgJobs((prev) => prev.filter((j) => j.id !== jobId));
          return;
        }
        const hasClarifications =
          Array.isArray(data.clarificationQuestions) &&
          data.clarificationQuestions.length > 0;
        const hasItems = Array.isArray(data.items) && data.items.length > 0;

        if (res && res.ok && (hasItems || hasClarifications || data?.alreadyCompleted)) {
          void clearFailedAiDraft(payload.traineeId, payload.date, payload.mealSlotId, draftMode);
          const completedJobFromServer = data?.syncedJob as PendingAiMealJob | undefined;
          setLocalBgJobs((prev) =>
            prev.map((j) =>
              j.id === jobId
                ? {
                    ...j,
                    status: hasClarifications ? 'awaiting_clarification' : 'completed',
                    completedAt: hasClarifications
                      ? undefined
                      : completedJobFromServer?.completedAt || new Date().toISOString(),
                    lastHeartbeatAt: new Date().toISOString(),
                    stageText: hasClarifications
                      ? 'ממתין להבהרה קצרה על תווית הערכים'
                      : isAdjust
                      ? 'התיקון הושלם וסונכרן ליומן'
                      : 'הושלם וסונכרן ליומן',
                    itemsCount: hasItems
                      ? data.items.length
                      : completedJobFromServer?.itemsCount ?? j.itemsCount ?? 0,
                    clarificationQuestions: hasClarifications
                      ? data.clarificationQuestions
                      : undefined,
                    engine: data.engine || completedJobFromServer?.engine,
                    isAiFallback: Boolean(data.isAiFallback),
                    fallbackReason: data.fallbackReason,
                    autoSyncedToLog: hasItems || Boolean(data?.alreadyCompleted),
                    replaceMealItems: isAdjust,
                  }
                : j
            )
          );
          notifyAiCompleteness(
            data,
            (n) => notifications.show({ ...n, color: 'orange', autoClose: 9000 }),
            payload.mealSlotName
          );
          await fetchAuthorizedData({ force: true });
        } else {
          const errMsg =
            data?.error ||
            (!res
              ? 'שגיאת רשת או השרת עבר אתחול — הפרטים נשמרו לשליחה חוזרת'
              : 'פענוח ה-AI נכשל — ניתן לנסות שוב');
          void saveFailedAiDraft({
            ...failedDraftBase,
            errorMsg: errMsg,
            failedAt: new Date().toISOString(),
          });
          setLocalBgJobs((prev) =>
            prev.map((j) =>
              j.id === jobId
                ? {
                    ...j,
                    status: 'failed',
                    completedAt: new Date().toISOString(),
                    lastHeartbeatAt: new Date().toISOString(),
                    stageText: 'הפענוח נכשל',
                    errorMsg: errMsg,
                    retryPayload: {
                      ...failedDraftBase,
                      errorMsg: errMsg,
                      failedAt: new Date().toISOString(),
                    },
                  }
                : j
            )
          );
          await fetchAuthorizedData();
        }
      } catch {
        if (abortController.signal.aborted) {
          setLocalBgJobs((prev) => prev.filter((j) => j.id !== jobId));
          return;
        }
        const netMsg = 'החיבור מהדפדפן נקטע זמנית — אפשר להמתין או ללחוץ שלח שוב';
        void saveFailedAiDraft({ ...failedDraftBase, errorMsg: netMsg, failedAt: new Date().toISOString() });
        setLocalBgJobs((prev) =>
          prev.map((j) =>
            j.id === jobId
              ? {
                  ...j,
                  status: 'failed',
                  completedAt: new Date().toISOString(),
                  stageText: netMsg,
                  errorMsg: netMsg,
                  retryPayload: {
                    ...failedDraftBase,
                    errorMsg: netMsg,
                    failedAt: new Date().toISOString(),
                  },
                }
              : j
          )
        );
      } finally {
        bgJobAbortControllersRef.current.delete(jobId);
        liveBgJobIdsRef.current = liveBgJobIdsRef.current.filter((id) => id !== jobId);
        setLiveBgJobIds((prev) => prev.filter((id) => id !== jobId));
      }
    })();

    return { jobId };
  };

  const handleRetryFailedAiJob = async (job: PendingAiMealJob) => {
    const targetTrainee = traineesRef.current.find((t) => t.id === job.targetTraineeId);
    const mealEntry = targetTrainee?.logs?.[job.date]?.meals?.[job.mealSlotId];
    const idbDraft = await loadFailedAiDraft(
      job.targetTraineeId,
      job.date,
      job.mealSlotId,
      job.mode
    );
    const draft =
      job.retryPayload && idbDraft
        ? {
            ...idbDraft,
            ...job.retryPayload,
            photos:
              job.retryPayload.photos && job.retryPayload.photos.length > 0
                ? job.retryPayload.photos
                : idbDraft.photos,
          }
        : job.retryPayload || idbDraft || undefined;

    const retryPhotos =
      draft?.photos && draft.photos.length > 0
        ? draft.photos.filter((p) => Boolean(p.dataUrl))
        : (job.photoDataUrls || []).map((dataUrl, idx) => ({
            dataUrl,
            angle: (job.photoMetas?.[idx]?.angle || 'unset') as PhotoAngleKind,
            labelProductName: job.photoMetas?.[idx]?.labelProductName,
          }));

    const baseItems = mealEntry?.items || [];
    const canRetryAdjust =
      job.mode === 'adjust' &&
      Boolean(draft?.adjustmentPrompt?.trim()) &&
      baseItems.length > 0;
    const canRetryPhoto =
      job.mode === 'photo' &&
      (retryPhotos.length > 0 || Boolean(draft?.textPrompt?.trim()));
    const canRetryText =
      job.mode === 'text' && Boolean(draft?.textPrompt?.trim());

    if (canRetryAdjust || canRetryPhoto || canRetryText) {
      void handleAcknowledgeAiJob(job.id, job.targetTraineeId);
      const mealPhotos =
        mealEntry?.photoDataUrls && mealEntry.photoDataUrls.length > 0
          ? mealEntry.photoDataUrls
          : mealEntry?.photoDataUrl
          ? [mealEntry.photoDataUrl]
          : undefined;
      await handleStartBackgroundAiAnalysis({
        traineeId: job.targetTraineeId,
        date: job.date,
        mealSlotId: job.mealSlotId,
        mealSlotName: job.mealSlotName,
        mode: job.mode,
        imageDataUrl: canRetryPhoto
          ? retryPhotos[0]?.dataUrl
          : canRetryAdjust
          ? mealPhotos?.[0]
          : undefined,
        imageDataUrls: canRetryPhoto
          ? retryPhotos.map((p) => p.dataUrl)
          : canRetryAdjust
          ? mealPhotos
          : undefined,
        imageMetas: canRetryPhoto
          ? retryPhotos.map((p) => ({
              angle: p.angle,
              labelProductName: p.labelProductName,
            }))
          : undefined,
        textPrompt: draft?.textPrompt,
        baseItems: canRetryAdjust ? baseItems : undefined,
        selectedTargetIds: canRetryAdjust ? draft?.selectedTargetIds : undefined,
        adjustmentPrompt: canRetryAdjust ? draft?.adjustmentPrompt : undefined,
        contextParams: draft?.contextParams,
      });
      return;
    }

    if (draft) {
      void saveFailedAiDraft(draft);
    }
    setExternalOpenMealRequest({
      traineeId: job.targetTraineeId,
      date: job.date,
      mealSlotId: job.mealSlotId,
      initialTab:
        job.mode === 'photo'
          ? 'ai-photo'
          : job.mode === 'adjust'
          ? 'meal-items'
          : 'ai-text',
      openAdjustWithDraft: job.mode === 'adjust',
      nonce: Date.now(),
    });
  };

  const handleAcknowledgeAiJob = async (jobId: string, traineeId?: string) => {
    const prevLocalJobs = localBgJobs;
    acknowledgedAiJobIdsRef.current.add(jobId);
    setLocalBgJobs((prev) => prev.filter((j) => j.id !== jobId));
    const targetId =
      traineeId ||
      traineesRef.current.find((t) =>
        (t.pendingAiJobs || []).some((j) => j.id === jobId)
      )?.id ||
      currentUserRef.current?.id;
    if (!targetId) return;

    const prevTrainee = traineesRef.current.find((t) => t.id === targetId);
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === targetId
          ? {
              ...t,
              pendingAiJobs: (t.pendingAiJobs || []).filter((j) => j.id !== jobId),
            }
          : t
      )
    );
    const res = await postDataAction({
      action: 'ack-ai-jobs',
      traineeId: targetId,
      jobId,
    });
    if (!res || !res.ok) {
      acknowledgedAiJobIdsRef.current.delete(jobId);
      setLocalBgJobs(prevLocalJobs);
      if (prevTrainee) {
        setTrainees((prev) =>
          prev.map((t) => (t.id === targetId ? prevTrainee : t))
        );
      }
      const errMsg = await extractApiError(res, 'שגיאה בסגירת התראת ה-AI');
      notifications.show({
        title: 'סנכרון סטטוס נכשל',
        message: errMsg,
        color: 'red',
        autoClose: 5000,
      });
    }
  };

  const handleCancelAiJob = async (jobId: string, traineeId?: string) => {
    const controller = bgJobAbortControllersRef.current.get(jobId);
    if (controller) {
      controller.abort();
      bgJobAbortControllersRef.current.delete(jobId);
    }
    const prevLocalJobs = localBgJobs;
    setLiveBgJobIds((prev) => prev.filter((id) => id !== jobId));
    acknowledgedAiJobIdsRef.current.add(jobId);
    setLocalBgJobs((prev) => prev.filter((j) => j.id !== jobId));

    const targetId =
      traineeId ||
      traineesRef.current.find((t) =>
        (t.pendingAiJobs || []).some((j) => j.id === jobId)
      )?.id ||
      currentUserRef.current?.id;
    if (!targetId) return;

    const prevTrainee = traineesRef.current.find((t) => t.id === targetId);
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === targetId
          ? {
              ...t,
              pendingAiJobs: (t.pendingAiJobs || []).filter((j) => j.id !== jobId),
            }
          : t
      )
    );
    const res = await postDataAction({
      action: 'ack-ai-jobs',
      traineeId: targetId,
      jobId,
      cancelProcessing: true,
    });
    if (!res || !res.ok) {
      acknowledgedAiJobIdsRef.current.delete(jobId);
      setLocalBgJobs(prevLocalJobs);
      if (prevTrainee) {
        setTrainees((prev) =>
          prev.map((t) => (t.id === targetId ? prevTrainee : t))
        );
      }
      const errMsg = await extractApiError(res, 'שגיאה בביטול פעולת ה-AI');
      notifications.show({
        title: 'ביטול המשימה נכשל בשרת',
        message: errMsg,
        color: 'red',
        autoClose: 5000,
      });
    }
  };

  const handleSaveMeal = async (
    traineeId: string,
    date: string,
    mealSlotId: string,
    items: LoggedFoodItem[],
    photoDataUrl?: string,
    photoNote?: string,
    photoDataUrls?: string[],
    mealTime?: string,
    aiSuggestedExtras?: LoggedFoodItem[],
    photoLabels?: PhotoLabel[]
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) {
      return;
    }

    const nowTime = new Date().toLocaleTimeString('he-IL', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jerusalem',
    });

    const cleanMealTime =
      mealTime !== undefined && /^\d{1,2}:\d{2}$/.test(mealTime.trim())
        ? mealTime.trim()
        : undefined;

    const currentTarget = traineesRef.current.find((t) => t.id === traineeId);
    const prevMealBeforeSave = currentTarget?.logs?.[date]?.meals?.[mealSlotId];
    const cleanNextExtras = filterUnacceptedSuggestedExtras(
      aiSuggestedExtras !== undefined
        ? aiSuggestedExtras
        : prevMealBeforeSave?.aiSuggestedExtras,
      items
    );
    if (prevMealBeforeSave) {
      const nextPhotosArr =
        photoDataUrls && photoDataUrls.length > 0
          ? photoDataUrls.slice(0, 16)
          : photoDataUrl
          ? [photoDataUrl]
          : [];
      const prevPhotosArr = resolveMealPhotos(prevMealBeforeSave);
      const samePhotos =
        nextPhotosArr.length === prevPhotosArr.length &&
        nextPhotosArr.every((u, i) => u === prevPhotosArr[i]);
      const sameMealTime =
        (cleanMealTime ?? prevMealBeforeSave.mealTime ?? '') ===
        (prevMealBeforeSave.mealTime || '');
      const samePhotoNote =
        (photoNote || '') === (prevMealBeforeSave.photoNote || '');
      const prevExtrasArr = prevMealBeforeSave.aiSuggestedExtras || [];
      const sameSuggestedExtras =
        prevExtrasArr.length === cleanNextExtras.length &&
        prevExtrasArr.every((e, i) => e.id === cleanNextExtras[i]?.id);
      const itemDiffs = computeMealItemChanges(prevMealBeforeSave.items || [], items);
      if (
        itemDiffs.length === 0 &&
        samePhotos &&
        sameMealTime &&
        samePhotoNote &&
        sameSuggestedExtras
      ) {
        return;
      }
    }

    const saveMealSlotName =
      currentTarget?.workoutTemplate?.meals?.find((m) => m.id === mealSlotId)?.name ||
      currentTarget?.restTemplate?.meals?.find((m) => m.id === mealSlotId)?.name ||
      mealSlotId;
    const saveItemNamesPreview = items
      .slice(0, 6)
      .map((i) => `${i.name} (${Math.round(i.macros.calories)}קק״ל)`)
      .join(', ');
    const saveCaloriesTotal = Math.round(
      items.reduce((sum, i) => sum + (Number(i.macros?.calories) || 0), 0)
    );
    const savePhotoCount =
      photoDataUrls && photoDataUrls.length > 0
        ? photoDataUrls.length
        : photoDataUrl
        ? 1
        : 0;

    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date] || {
        date,
        dayType: 'workout',
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };
      const existingMeal = currentLog.meals[mealSlotId];
      const nextPhotos =
        photoDataUrls && photoDataUrls.length > 0
          ? photoDataUrls.slice(0, 16)
          : photoDataUrl
          ? [photoDataUrl]
          : undefined;
      const resolvedSuggestedExtras = filterUnacceptedSuggestedExtras(
        aiSuggestedExtras !== undefined
          ? aiSuggestedExtras
          : existingMeal?.aiSuggestedExtras,
        items
      );
      const isCoachActor =
        currentUser?.role === 'coach' || currentUser?.role === 'admin';
      const nextMealTime = cleanMealTime ?? existingMeal?.mealTime;

      const prevPhotosForCommit = resolveMealPhotos(existingMeal);
      const nextPhotosForCommit = nextPhotos || [];
      const isExtrasOnlyUpdate =
        Boolean(existingMeal) &&
        computeMealItemChanges(existingMeal!.items || [], items).length === 0 &&
        nextPhotosForCommit.length === prevPhotosForCommit.length &&
        nextPhotosForCommit.every((u, i) => u === prevPhotosForCommit[i]) &&
        (nextMealTime || '') === (existingMeal?.mealTime || '') &&
        (photoNote || '') === (existingMeal?.photoNote || '');

      const prevCount = existingMeal?.items?.length || 0;
      const nextCount = items.length;
      const histKind = isCoachActor
        ? 'coach_edit'
        : prevCount === 0 && nextCount > 0
        ? 'manual_add'
        : prevCount > 0 && nextCount === 0
        ? 'manual_remove'
        : 'manual_edit';
      const histRes = isExtrasOnlyUpdate
        ? { history: existingMeal?.history }
        : appendMealHistoryEntry(existingMeal, items, {
            kind: histKind,
            actorId: currentUser?.id || traineeId,
            actorName: isCoachActor ? currentUser?.name || 'מאמן' : t.name,
            actorRole: currentUser?.role || 'trainee',
            prevMealTime: existingMeal?.mealTime,
            nextMealTime,
          });
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            meals: {
              ...currentLog.meals,
              [mealSlotId]: {
                ...existingMeal,
                mealSlotId,
                items,
                aiSuggestedExtras:
                  resolvedSuggestedExtras.length > 0
                    ? resolvedSuggestedExtras
                    : undefined,
                mealTime: nextMealTime,
                photoDataUrl: nextPhotos?.[0] ?? photoDataUrl,
                photoDataUrls: nextPhotos ?? [],
                ...photoLabelFields(existingMeal, photoLabels || []),
                photoNote,
                history: histRes.history,
                coachFeedback: existingMeal?.coachFeedback,
                coachFeedbackAuthor: existingMeal?.coachFeedbackAuthor,
                coachFeedbackAt: existingMeal?.coachFeedbackAt,
                updatedAt: isExtrasOnlyUpdate
                  ? existingMeal?.updatedAt || nowTime
                  : nowTime,
              },
            },
          },
        },
      };
    }, {
      operation: 'save_meal',
      operationLabel: 'שמירת ארוחה',
      date,
      mealSlotId,
      mealSlotName: saveMealSlotName,
      itemsCount: items.length,
      itemNamesPreview: saveItemNamesPreview,
      calories: saveCaloriesTotal,
      photoCount: savePhotoCount,
    });
  };

  /**
   * Second half of a cut between two meals: called after the TARGET meal was saved, takes the food out of the source.
   * Never before the target is on the server, and never an item that is missing there or was edited since the cut.
   */
  const handleCompleteMealMove = async (move: MealMove, opts?: { retry?: boolean }): Promise<MealMoveOutcome> => {
    const { source, target } = move;
    const actorUserId = currentUserRef.current?.id;
    if (!actorUserId) return 'kept';
    const queued = await getOfflineOutboxItems({ actorUserId, traineeId: target.traineeId });
    if (
      queued.some(
        (it) => it.action === 'upsert-meal-slot' && it.date === target.date && it.mealSlotId === target.mealSlotId
      )
    ) {
      pendingMealMovesRef.current.push(move);
      if (!opts?.retry) {
        notifications.show({
          title: 'הפריט יוסר מהמקור כשהחיבור יחזור',
          message: 'עד שהארוחה החדשה תישמר בשרת, הפריט מופיע בשתי הארוחות.',
          color: 'yellow',
          autoClose: 7000,
        });
      }
      return 'pending';
    }
    const logs = traineesRef.current.find((t) => t.id === target.traineeId)?.logs;
    const targetMeal = logs?.[target.date]?.meals?.[target.mealSlotId];
    const refs = refsPresentInTarget(move, targetMeal?.items || []);
    const sourceMeal = logs?.[source.date]?.meals?.[source.mealSlotId];
    if (!sourceMeal) return 'kept';
    const res = removeCutSources(sourceMeal.items || [], refs);
    const sourcePhotos = resolveMealPhotos(sourceMeal);
    const photosLeft = removeMovedPhotos(move, sourcePhotos, resolveMealPhotos(targetMeal));
    const noteLeft = noteAfterMove(move, sourceMeal.photoNote, targetMeal?.photoNote);
    const anythingLeaves =
      res.removed > 0 || photosLeft.length < sourcePhotos.length || noteLeft !== sourceMeal.photoNote;
    let failed = false;
    if (anythingLeaves) {
      try {
        await handleSaveMeal(
          source.traineeId,
          source.date,
          source.mealSlotId,
          res.items,
          photosLeft[0],
          noteLeft,
          photosLeft,
          sourceMeal.mealTime,
          sourceMeal.aiSuggestedExtras
        );
      } catch {
        failed = true; // the save error itself was already shown
      }
    }
    if (failed || res.changed > 0) {
      notifications.show({
        title: 'הפריט נשאר גם בארוחת המקור',
        message: failed
          ? 'ההדבקה נשמרה, אבל ההסרה מהמקור נכשלה. אפשר למחוק אותו משם ידנית.'
          : 'הוא השתנה מאז שנגזר, ולכן לא הוסר משם.',
        color: 'orange',
        autoClose: 8000,
      });
    }
    return !failed && anythingLeaves ? 'moved' : 'kept';
  };
  completeMealMoveRef.current = handleCompleteMealMove;

  const handleMarkCoachMealEditsRead = useCallback(
    async (params: {
      mode: 'alert-visit' | 'banner' | 'badges';
      alertId?: string;
      date?: string;
      mealSlotId?: string;
    }): Promise<{ error?: string }> => {
      // לעולם לא מאפסים צפייה כשמאמן או מנהל פותחים את תצוגת המתאמן
      const actorId = currentUserRef.current?.id;
      if (currentUserRef.current?.role !== 'trainee' || coachPreviewTraineeId || !actorId) {
        return {};
      }
      const res = await postDataActionRef.current({
        action: 'mark-coach-meal-edits-read',
        ...params,
      });
      if (!res || !res.ok) {
        const errMsg = await extractApiError(res, 'שגיאה בעדכון סימון הצפייה');
        void forceRollbackRefresh();
        return { error: errMsg };
      }
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        noop?: boolean;
        trainee?: TraineeProfile;
        coachMealAlerts?: TraineeProfile['coachMealAlerts'];
        updatedMeal?: LoggedMealEntry;
      } | null;
      if (json?.trainee) {
        setTrainees((prev) =>
          prev.map((t) => (t.id === json.trainee!.id ? json.trainee! : t))
        );
      } else if (json?.ok && !json.noop) {
        setTrainees((prev) =>
          prev.map((t) => {
            if (t.id !== actorId) return t;
            let nextLogs = t.logs;
            if (params.date && params.mealSlotId && json.updatedMeal) {
              const curDay = t.logs[params.date];
              if (curDay) {
                nextLogs = {
                  ...t.logs,
                  [params.date]: {
                    ...curDay,
                    meals: {
                      ...curDay.meals,
                      [params.mealSlotId]: json.updatedMeal,
                    },
                  },
                };
              }
            }
            return {
              ...t,
              ...(Array.isArray(json.coachMealAlerts)
                ? { coachMealAlerts: json.coachMealAlerts }
                : {}),
              logs: nextLogs,
            };
          })
        );
      }
      return {};
    },
    [coachPreviewTraineeId, forceRollbackRefresh]
  );

  /**
   * Patches ONE meal returned by a rollback / restore into the local state (no full download). Returns false when the
   * answer carries no meal (older server): the caller then falls back to a forced refresh.
   */
  const applyServerMeal = (json: {
    traineeId?: string;
    date?: string;
    mealSlotId?: string;
    meal?: LoggedMealEntry | null;
  } | null): boolean => {
    if (!json?.meal || !json.traineeId || !json.date || !json.mealSlotId) return false;
    const { traineeId, date, mealSlotId, meal } = json as Required<Pick<typeof json, 'traineeId' | 'date' | 'mealSlotId'>> & { meal: LoggedMealEntry };
    // the answer carries the full history: the next sync brings a lite one and nothing has to be downloaded again
    if (Array.isArray(meal.history)) putFullMealHistory(mealHistoryCacheKey(traineeId, date, mealSlotId), meal.history);
    const patch = (list: TraineeProfile[]): TraineeProfile[] =>
      list.map((t) => {
        if (t.id !== traineeId) return t;
        const day = t.logs?.[date] ?? {
          date,
          dayType: 'workout' as const,
          waterCups: 0,
          waterGoal: 12,
          weightKg: t.currentWeight,
          meals: {},
        };
        return {
          ...t,
          logs: { ...t.logs, [date]: { ...day, meals: { ...(day.meals || {}), [mealSlotId]: meal } } },
        };
      });
    traineesRef.current = patch(traineesRef.current);
    setTrainees(patch);
    return true;
  };

  const handleRestoreCoachDeletedItem = async (params: {
    date: string;
    mealSlotId: string;
    noticeId?: string;
    historyEventId?: string;
    itemId?: string;
  }): Promise<{ error?: string }> => {
    const res = await postDataAction({
      action: 'restore-coach-deleted-item',
      ...params,
    });
    if (res && res.status === 409) {
      // ITEM_ALREADY_IN_MEAL: restored already, or grouped into a dish; the server dropped the stale notice.
      const json = await res.clone().json().catch(() => null);
      if (json?.meal) applyServerMeal(json);
      if (json?.code === 'ITEM_ALREADY_IN_MEAL') {
        notifications.show({ title: 'אין מה לשחזר', message: json.error || 'הפריט כבר בארוחה', color: 'blue', autoClose: 6000 });
        return {};
      }
    }
    if (!res || !res.ok) {
      const errMsg = await extractApiError(res, 'שגיאה בשחזור הפריט שנמחק');
      notifications.show({
        title: 'השחזור נכשל',
        message: errMsg,
        color: 'red',
        autoClose: 6000,
      });
      return { error: errMsg };
    }
    const json = await res.json().catch(() => null);
    if (!applyServerMeal(json)) await forceRollbackRefresh();
    return {};
  };

  const handleRollbackMealHistory = async (params: {
    traineeId: string;
    date: string;
    mealSlotId: string;
    historyEntryId: string;
  }): Promise<MealRollbackResult> => {
    const res = await postDataAction({
      action: 'rollback-meal-history',
      ...params,
    });
    if (!res || !res.ok) {
      const errMsg = await extractApiError(res, 'שגיאה בשחזור גרסת הארוחה');
      notifications.show({
        title: 'שחזור הגרסה נכשל',
        message: errMsg,
        color: 'red',
        autoClose: 6000,
      });
      return { error: errMsg };
    }
    const json = await res.json().catch(() => null);
    if (!applyServerMeal(json)) await forceRollbackRefresh();
    return mealRollbackResult(json?.meal?.history);
  };

  const handleUpdateMealTime = async (
    traineeId: string,
    date: string,
    mealSlotId: string,
    mealTime: string
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) {
      return;
    }
    const clean = mealTime.trim();
    if (!/^\d{1,2}:\d{2}$/.test(clean)) return;

    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date] || {
        date,
        dayType: 'workout',
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };
      const existingMeal = currentLog.meals[mealSlotId] || {
        mealSlotId,
        items: [],
        updatedAt: clean,
      };
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            meals: {
              ...currentLog.meals,
              [mealSlotId]: {
                ...existingMeal,
                mealTime: clean,
              },
            },
          },
        },
      };
    }, {
      operation: 'update_meal_time',
      operationLabel: 'עדכון שעת ארוחה',
      date,
      mealSlotId,
    });
  };

  const handleUpdateMealItemTime = async (
    traineeId: string,
    date: string,
    mealSlotId: string,
    itemId: string,
    itemTime: string
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) {
      return;
    }
    const clean = normalizeHhMmTime(itemTime);
    const currentTrainee = traineesRef.current.find((t) => t.id === traineeId);
    const prevMealForTime = currentTrainee?.logs?.[date]?.meals?.[mealSlotId];
    const targetItemForTime = prevMealForTime?.items?.find((it) => it.id === itemId);
    if (!currentTrainee || !prevMealForTime || !targetItemForTime) return;
    const slotDefaultTime =
      normalizeHhMmTime(
        prevMealForTime.mealTime ||
          currentTrainee.workoutTemplate?.meals?.find((m) => m.id === mealSlotId)?.timeHint ||
          currentTrainee.restTemplate?.meals?.find((m) => m.id === mealSlotId)?.timeHint ||
          ''
      ) || '';
    const effectiveTime =
      !targetItemForTime.itemTime && clean && slotDefaultTime && clean === slotDefaultTime
        ? undefined
        : clean;
    if (
      (effectiveTime || '') ===
      (normalizeHhMmTime(targetItemForTime.itemTime || '') || '')
    ) {
      return;
    }
    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date];
      if (!currentLog) return t;
      const existingMeal = currentLog.meals?.[mealSlotId];
      if (!existingMeal || !Array.isArray(existingMeal.items)) return t;
      const nextItems = existingMeal.items.map((it) => {
        if (it.id !== itemId) return it;
        const { itemTime: _old, ...rest } = it;
        return effectiveTime ? { ...rest, itemTime: effectiveTime } : rest;
      });
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            meals: {
              ...currentLog.meals,
              [mealSlotId]: {
                ...existingMeal,
                items: nextItems,
              },
            },
          },
        },
      };
    }, {
      operation: 'update_item_time',
      operationLabel: 'עדכון שעת פריט',
      date,
      mealSlotId,
    }).catch(() => {});
  };

  const handleUpdateDayType = async (
    traineeId: string,
    date: string,
    dayType: DayType
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date] || {
        date,
        dayType,
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            dayType,
          },
        },
      };
    }, {
      operation: 'update_day_type',
      operationLabel: 'שינוי סוג יום',
      date,
    }).catch(() => {});
  };

  const handleUpdateWater = async (
    traineeId: string,
    date: string,
    cups: number
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => {
      const currentLog = t.logs[date] || {
        date,
        dayType: 'workout',
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };
      return {
        ...t,
        logs: {
          ...t.logs,
          [date]: {
            ...currentLog,
            waterCups: cups,
          },
        },
      };
    }, {
      operation: 'update_water',
      operationLabel: 'עדכון כוסות מים',
      date,
    }).catch(() => {});
  };

  const handleUpdateWeight = async (
    traineeId: string,
    date: string,
    weightKg: number
  ) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => ({
      ...t,
      ...applyWeighIn(t.weightHistory, t.currentWeight, date, weightKg),
    }), {
      operation: 'update_weight',
      operationLabel: 'עדכון משקל',
      date,
    });
  };

  const handleToggleFavorite = async (traineeId: string, foodId: string) => {
    if (currentUser?.role === 'trainee' && currentUser.id !== traineeId) return;
    await commitTraineeMutation(traineeId, (t) => {
      const exists = t.favoriteFoodIds.includes(foodId);
      return {
        ...t,
        favoriteFoodIds: exists
          ? t.favoriteFoodIds.filter((id) => id !== foodId)
          : [...t.favoriteFoodIds, foodId],
      };
    }, {
      operation: 'toggle_favorite',
      operationLabel: 'עדכון מועדפים',
    }).catch(() => {});
  };

  const handleSaveTemplate = async (
    updatedTemplate: NutritionTemplate,
    opts?: {
      expectedUpdatedAt?: string;
      expectedBaseHash?: string;
      forceOverwrite?: boolean;
      syncLinkedTrainees?: boolean;
    }
  ): Promise<{
    error?: string;
    template?: NutritionTemplate;
    syncedCount?: number;
    conflict?: boolean;
    conflictCode?: string;
    latestTemplate?: NutritionTemplate;
  }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'save-template',
      template: updatedTemplate,
      ...(opts?.expectedUpdatedAt ? { expectedUpdatedAt: opts.expectedUpdatedAt } : {}),
      ...(opts?.expectedBaseHash ? { expectedBaseHash: opts.expectedBaseHash } : {}),
      ...(opts?.forceOverwrite ? { forceOverwrite: true } : {}),
      ...(opts?.syncLinkedTrainees ? { syncLinkedTrainees: true } : {}),
    });
    if (!res || !res.ok) {
      if (res && res.status === 409) {
        const errJson = await res.clone().json().catch(() => null);
        const latestTemplate = errJson?.latestTemplate as
          | NutritionTemplate
          | undefined;
        if (latestTemplate) {
          setTemplates((prev) =>
            prev.some((t) => t.id === latestTemplate.id)
              ? prev.map((t) => (t.id === latestTemplate.id ? latestTemplate : t))
              : [...prev, latestTemplate]
          );
        }
        if (errJson?.conflict) {
          return {
            error:
              typeof errJson.error === 'string' && errJson.error
                ? errJson.error
                : 'הטמפלייט עודכן על ידי משתמש אחר',
            conflict: true,
            conflictCode:
              typeof errJson.code === 'string' ? errJson.code : undefined,
            latestTemplate,
          };
        }
      }
      return { error: await extractApiError(res, 'שגיאה בשמירת הטמפלייט') };
    }
    const data = await res.json().catch(() => ({}));
    const saved = (data.template as NutritionTemplate) || updatedTemplate;
    setTemplates((prev) => {
      const exists = prev.some((t) => t.id === saved.id);
      return exists
        ? prev.map((t) => (t.id === saved.id ? saved : t))
        : [...prev, saved];
    });
    const syncedPlansDelta = Array.isArray(data?.syncedPlansDelta)
      ? (data.syncedPlansDelta as Array<{
          traineeId: string;
          workoutTemplate?: NutritionTemplate;
          restTemplate?: NutritionTemplate;
          targetHistory?: TraineeProfile['targetHistory'];
        }>)
      : [];
    if (syncedPlansDelta.length > 0) {
      const deltaMap = new Map(syncedPlansDelta.map((d) => [d.traineeId, d]));
      setTrainees((prev) =>
        prev.map((t) => {
          const delta = deltaMap.get(t.id);
          if (!delta) return t;
          return {
            ...t,
            ...(delta.workoutTemplate ? { workoutTemplate: delta.workoutTemplate } : {}),
            ...(delta.restTemplate ? { restTemplate: delta.restTemplate } : {}),
            ...(Array.isArray(delta.targetHistory) ? { targetHistory: delta.targetHistory } : {}),
          };
        })
      );
    }
    const syncedCount = Array.isArray(data?.syncedTraineeIds)
      ? data.syncedTraineeIds.length
      : syncedPlansDelta.length;
    return { template: saved, syncedCount };
  };

  const handleDeleteTemplate = async (
    templateId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'delete-template',
      templateId,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה במחיקת הטמפלייט') };
    }
    setTemplates((prev) => prev.filter((t) => t.id !== templateId));
    setTrainees((prev) =>
      prev.map((t) => {
        const wLinked = t.workoutTemplate?.sourceTemplateId === templateId;
        const rLinked = t.restTemplate?.sourceTemplateId === templateId;
        if (!wLinked && !rLinked) return t;
        const unlink = (tpl: NutritionTemplate): NutritionTemplate => {
          const { sourceTemplateId: _drop, ...rest } = tpl;
          return { ...rest, customizedAfterAssign: tpl.customizedAfterAssign ?? true };
        };
        return {
          ...t,
          ...(wLinked ? { workoutTemplate: unlink(t.workoutTemplate) } : {}),
          ...(rLinked ? { restTemplate: unlink(t.restTemplate) } : {}),
        };
      })
    );
    return {};
  };

  const handleAssignTemplateToTrainee = async (
    traineeId: string,
    dayType: DayType,
    template: NutritionTemplate,
    opts?: {
      applyTemplateTolerance?: boolean;
      enableSplitIfRest?: boolean;
      markAsLibraryAssign?: boolean;
    }
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const target = trainees.find((t) => t.id === traineeId);
    if (!target) return { error: 'מתאמן לא נמצא' };
    const asLibraryLink = opts?.markAsLibraryAssign !== false;
    const rawCloned = JSON.parse(JSON.stringify(template)) as NutritionTemplate;
    const { sourceTemplateId: _dropSource, ...clonedWithoutSource } = rawCloned;
    const cloned: NutritionTemplate = asLibraryLink
      ? {
          ...rawCloned,
          sourceTemplateId: template.id,
          customizedAfterAssign: false,
        }
      : {
          ...clonedWithoutSource,
          customizedAfterAssign: true,
        };
    const nextTolerance = opts?.applyTemplateTolerance
      ? Math.min(30, Math.max(1, Math.round(Number(template.tolerancePercent) || 10)))
      : target.tolerancePercent;
    const enableWorkoutRestSplit =
      dayType === 'rest' && opts?.enableSplitIfRest ? true : undefined;
    const syncUnifiedRest =
      dayType === 'workout' && !target.enableWorkoutRestSplit;
    return await handleUpdateTraineePlan(
      traineeId,
      dayType,
      cloned,
      nextTolerance,
      {
        enableWorkoutRestSplit,
        syncUnifiedRest,
        markAsLibraryAssign: asLibraryLink,
        clearSourceTemplateId: !asLibraryLink,
        ...(asLibraryLink ? { sourceTemplateId: template.id } : {}),
      }
    );
  };

  const handleUpdateTraineePlan = async (
    traineeId: string,
    dayType: DayType,
    updatedTemplate: NutritionTemplate,
    tolerancePercent: number,
    opts?: {
      enableWorkoutRestSplit?: boolean;
      syncUnifiedRest?: boolean;
      markAsLibraryAssign?: boolean;
      clearSourceTemplateId?: boolean;
      sourceTemplateId?: string;
      expectedBaseHash?: string;
      forceOverwrite?: boolean;
      /** First day the new targets apply (YYYY-MM-DD or 'all'); default today. */
      effectiveFrom?: TargetEffectiveFrom;
    }
  ): Promise<{
    error?: string;
    template?: NutritionTemplate;
    tolerancePercent?: number;
    conflict?: boolean;
    latestPlan?: {
      template: NutritionTemplate;
      tolerancePercent: number;
      enableWorkoutRestSplit: boolean;
    };
  }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    const enableWorkoutRestSplitOpt = opts?.enableWorkoutRestSplit;
    const syncUnifiedRest = Boolean(opts?.syncUnifiedRest);
    const isLibraryAssign = Boolean(opts?.markAsLibraryAssign);
    const clearSourceTemplateId = Boolean(opts?.clearSourceTemplateId);
    const resolvedSourceId = clearSourceTemplateId
      ? undefined
      : opts?.sourceTemplateId ||
        updatedTemplate.sourceTemplateId ||
        (isLibraryAssign ? updatedTemplate.id : undefined);
    const { sourceTemplateId: _dropOptSource, ...updatedTplWithoutSource } =
      updatedTemplate;
    const optimisticTemplate: NutritionTemplate = {
      ...updatedTplWithoutSource,
      ...(resolvedSourceId ? { sourceTemplateId: resolvedSourceId } : {}),
      customizedAfterAssign: !isLibraryAssign,
    };

    // 'record': apply the dated-history rule locally (optimistic); 'keep': leave the history as is;
    // an array: the server's history after the save
    const applyLocalPlanState = (
      tplToStore: NutritionTemplate,
      tolToStore: number,
      splitOverride?: boolean,
      historyMode: 'record' | 'keep' | NonNullable<TraineeProfile['targetHistory']> = 'record'
    ) => {
      setTrainees((prev) =>
        prev.map((t) => {
          if (t.id !== traineeId) return t;
          const nextSplit =
            splitOverride !== undefined ? splitOverride : t.enableWorkoutRestSplit;
          const mirrorRest =
            !nextSplit && dayType === 'workout' && syncUnifiedRest
              ? {
                  restTemplate: JSON.parse(
                    JSON.stringify(tplToStore)
                  ) as NutritionTemplate,
                }
              : {};
          const nextTrainee: TraineeProfile = {
            ...t,
            tolerancePercent: tolToStore,
            ...(splitOverride !== undefined
              ? { enableWorkoutRestSplit: splitOverride }
              : {}),
            ...(dayType === 'workout'
              ? { workoutTemplate: tplToStore, ...mirrorRest }
              : { restTemplate: tplToStore }),
          };
          if (Array.isArray(historyMode)) return { ...nextTrainee, targetHistory: historyMode };
          if (historyMode === 'keep') return nextTrainee;
          return applyTargetHistory(t, nextTrainee, opts?.effectiveFrom, israelTodayKey());
        })
      );
    };

    applyLocalPlanState(
      optimisticTemplate,
      tolerancePercent,
      enableWorkoutRestSplitOpt
    );

    const res = await postDataAction({
      action: 'update-trainee-plan',
      traineeId,
      dayType,
      updatedTemplate,
      tolerancePercent,
      ...(enableWorkoutRestSplitOpt !== undefined
        ? { enableWorkoutRestSplit: enableWorkoutRestSplitOpt }
        : {}),
      ...(syncUnifiedRest ? { syncUnifiedRest: true } : {}),
      ...(isLibraryAssign ? { markAsLibraryAssign: true } : {}),
      ...(clearSourceTemplateId ? { clearSourceTemplateId: true } : {}),
      ...(resolvedSourceId ? { sourceTemplateId: resolvedSourceId } : {}),
      ...(opts?.expectedBaseHash ? { expectedBaseHash: opts.expectedBaseHash } : {}),
      ...(opts?.forceOverwrite ? { forceOverwrite: true } : {}),
      ...(opts?.effectiveFrom ? { effectiveFrom: opts.effectiveFrom } : {}),
    });
    if (!res || !res.ok) {
      if (res && res.status === 409) {
        const errJson = await res.clone().json().catch(() => null);
        const latestPlan = errJson?.latestPlan as
          | {
              template: NutritionTemplate;
              tolerancePercent: number;
              enableWorkoutRestSplit: boolean;
            }
          | undefined;
        if (errJson?.conflict && latestPlan?.template) {
          traineesRef.current = prevTrainees;
          setTrainees(prevTrainees);
          applyLocalPlanState(
            latestPlan.template,
            latestPlan.tolerancePercent,
            latestPlan.enableWorkoutRestSplit,
            'keep'
          );
          return {
            error:
              typeof errJson.error === 'string' && errJson.error
                ? errJson.error
                : 'תוכנית המתאמן עודכנה על ידי מאמן אחר',
            conflict: true,
            latestPlan,
          };
        }
      }
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      if (!res || res.status === 409 || res.status >= 500) {
        void forceRollbackRefresh();
      }
      return { error: await extractApiError(res, 'שגיאה בעדכון תוכנית המתאמן') };
    }
    const json = await res.json().catch(() => null);
    if (json?.template) {
      const serverTol =
        typeof json.tolerancePercent === 'number'
          ? json.tolerancePercent
          : tolerancePercent;
      applyLocalPlanState(
        json.template as NutritionTemplate,
        serverTol,
        typeof json.enableWorkoutRestSplit === 'boolean'
          ? json.enableWorkoutRestSplit
          : enableWorkoutRestSplitOpt,
        Array.isArray(json.targetHistory)
          ? (json.targetHistory as NonNullable<TraineeProfile['targetHistory']>)
          : 'keep'
      );
      return {
        template: json.template as NutritionTemplate,
        tolerancePercent: serverTol,
      };
    }
    return {};
  };

  const handleAddCoachFeedback = async (
    traineeId: string,
    date: string,
    mealSlotId: string,
    feedback: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const nowTime = new Date().toLocaleTimeString('he-IL', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jerusalem',
    });

    const prevTrainees = traineesRef.current;
    setTrainees((prev) =>
      prev.map((t) => {
        if (t.id !== traineeId) return t;
        const currentLog = t.logs[date] || {
          date,
          dayType: 'workout',
          waterCups: 0,
          waterGoal: 12,
          meals: {},
        };
        const existingMeal = currentLog.meals[mealSlotId] || {
          mealSlotId,
          items: [],
          updatedAt: nowTime,
        };
        return {
          ...t,
          logs: {
            ...t.logs,
            [date]: {
              ...currentLog,
              meals: {
                ...currentLog.meals,
                [mealSlotId]: {
                  ...existingMeal,
                  coachFeedback: feedback,
                  coachFeedbackAuthor: currentUser.name,
                  coachFeedbackAt: nowTime,
                },
              },
            },
          },
        };
      })
    );

    const res = await postDataAction({
      action: 'add-coach-feedback',
      traineeId,
      date,
      mealSlotId,
      feedback,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בשליחת פידבק המאמן') };
    }
    return {};
  };

  const handleAddTraineeByCoach = async (data: {
    name: string;
    email: string;
    password: string;
    phone: string;
    goal: string;
    templateId: string;
    primaryCoachId?: string;
    groupId?: string;
  }): Promise<{ error?: string; temporaryPassword?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'coach-create-trainee',
      ...data,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בפתיחת חשבון המתאמן') };
    }
    const json = await res.json().catch(() => null);
    if (json?.trainee) {
      const created = json.trainee as TraineeProfile;
      setTrainees((prev) =>
        prev.some((t) => t.id === created.id)
          ? prev.map((t) => (t.id === created.id ? created : t))
          : [...prev, created]
      );
    } else {
      await fetchAuthorizedData();
    }
    return typeof json?.temporaryPassword === 'string'
      ? { temporaryPassword: json.temporaryPassword }
      : {};
  };

  const handleUpdateTraineeStatus = async (
    traineeId: string,
    status: AccountStatus,
    primaryCoachId?: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId
          ? {
              ...t,
              status,
              ...(primaryCoachId ? { primaryCoachId } : {}),
            }
          : t
      )
    );
    const res = await postDataAction({
      action: 'update-trainee-status',
      traineeId,
      status,
      primaryCoachId,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בעדכון סטטוס המתאמן') };
    }
    return {};
  };

  const handleUpdateTraineeCredentials = async (
    traineeId: string,
    email: string,
    password: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    setTrainees((prev) =>
      prev.map((t) => (t.id === traineeId ? { ...t, email } : t))
    );
    const res = await postDataAction({
      action: 'coach-update-credentials',
      traineeId,
      email,
      password,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בעדכון פרטי הגישה') };
    }
    return {};
  };

  const handleUpdateTraineeSharing = async (
    traineeId: string,
    primaryCoachId: string,
    sharedCoachIds: string[]
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'update-trainee-sharing',
      traineeId,
      primaryCoachId,
      sharedCoachIds,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בשמירת הגדרות השיתוף') };
    }
    await fetchAuthorizedData();
    return {};
  };

  const handleUpdateTraineeGroup = async (
    traineeId: string,
    groupId?: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    setTrainees((prev) =>
      prev.map((t) => (t.id === traineeId ? { ...t, groupId } : t))
    );
    const res = await postDataAction({
      action: 'update-trainee-group',
      traineeId,
      groupId,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בשיוך הקבוצה') };
    }
    return {};
  };

  const handleCreateGroup = async (
    name: string,
    color: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'create-group',
      name,
      color,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה ביצירת הקבוצה') };
    }
    const data = await res.json().catch(() => ({}));
    if (data.group) {
      setGroups((prev) => [...prev, data.group as TraineeGroup]);
    }
    return {};
  };

  const handleDeleteGroup = async (
    groupId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevGroups = groups;
    const prevTrainees = traineesRef.current;
    setGroups((prev) => prev.filter((g) => g.id !== groupId));
    setTrainees((prev) =>
      prev.map((t) =>
        t.groupId === groupId ? { ...t, groupId: undefined } : t
      )
    );
    const res = await postDataAction({
      action: 'delete-group',
      groupId,
    });
    if (!res || !res.ok) {
      setGroups(prevGroups);
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה במחיקת הקבוצה') };
    }
    return {};
  };

  const handleBulkGroupAssignTemplate = async (
    groupId: string,
    templateId: string,
    dayType: DayType,
    opts?: {
      enableSplitIfRest?: boolean;
      applyTemplateTolerance?: boolean;
      skipCustomized?: boolean;
    }
  ): Promise<{ error?: string; updatedCount?: number; skippedCount?: number }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'bulk-group-assign-template',
      groupId,
      templateId,
      dayType,
      ...(opts?.enableSplitIfRest ? { enableSplitIfRest: true } : {}),
      ...(opts?.applyTemplateTolerance ? { applyTemplateTolerance: true } : {}),
      ...(opts?.skipCustomized ? { skipCustomized: true } : {}),
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בהחלת הטמפלייט לקבוצה') };
    }
    const json = await res.json().catch(() => null);
    const updatedIds = Array.isArray(json?.updatedTraineeIds)
      ? new Set(json.updatedTraineeIds as string[])
      : null;
    const appliedTemplate = json?.appliedTemplate as NutritionTemplate | undefined;
    if (updatedIds && appliedTemplate) {
      setTrainees((prev) =>
        prev.map((t) => {
          if (!updatedIds.has(t.id)) return t;
          const cloned: NutritionTemplate = {
            ...(JSON.parse(JSON.stringify(appliedTemplate)) as NutritionTemplate),
            sourceTemplateId: appliedTemplate.id,
            customizedAfterAssign: false,
          };
          const nextSplit =
            dayType === 'rest' && json.enableSplitApplied
              ? true
              : t.enableWorkoutRestSplit;
          const mirrorRest =
            !nextSplit && dayType === 'workout'
              ? {
                  restTemplate: JSON.parse(
                    JSON.stringify(cloned)
                  ) as NutritionTemplate,
                }
              : {};
          const nextTrainee: TraineeProfile = {
            ...t,
            ...(typeof json.appliedTolerancePercent === 'number'
              ? { tolerancePercent: json.appliedTolerancePercent }
              : {}),
            ...(dayType === 'rest' && json.enableSplitApplied
              ? { enableWorkoutRestSplit: true }
              : {}),
            ...(dayType === 'workout'
              ? { workoutTemplate: cloned, ...mirrorRest }
              : { restTemplate: cloned }),
          };
          // same rule as the server: the new targets apply from today, past days keep theirs
          return applyTargetHistory(t, nextTrainee, undefined, israelTodayKey());
        })
      );
    } else {
      await fetchAuthorizedData();
    }
    return {
      updatedCount:
        typeof json?.updatedCount === 'number' ? json.updatedCount : undefined,
      skippedCount:
        typeof json?.skippedCount === 'number' ? json.skippedCount : undefined,
    };
  };

  const handleBulkGroupShareCoach = async (
    groupId: string,
    targetCoachId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'bulk-group-share-coach',
      groupId,
      targetCoachId,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בשיתוף הקבוצה') };
    }
    await fetchAuthorizedData();
    return {};
  };

  const handleDeleteTrainee = async (
    traineeId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const prevTrainees = traineesRef.current;
    setTrainees((prev) => prev.filter((t) => t.id !== traineeId));
    const res = await postDataAction({
      action: 'coach-delete-trainee',
      deleteTraineeId: traineeId,
    });
    if (!res || !res.ok) {
      traineesRef.current = prevTrainees;
      setTrainees(prevTrainees);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה במחיקת המתאמן') };
    }
    return {};
  };

  const handleCreateCoach = async (data: {
    name: string;
    email: string;
    password: string;
    phone: string;
    inviteCode: string;
  }): Promise<{ error?: string; temporaryPassword?: string }> => {
    if (currentUser?.role !== 'admin') {
      return { error: 'פעולה זו מותרת למנהל הראשי בלבד' };
    }
    const res = await postDataAction({
      action: 'admin-create-coach',
      ...data,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה ביצירת מאמן') };
    }
    const json = await res.json().catch(() => null);
    if (!json) return { error: 'תגובה לא תקינה מהשרת' };
    if (json.coach) {
      setCoaches((prev) => [...prev, json.coach as CoachProfile]);
    }
    if (Array.isArray(json.coachDirectory)) {
      setCoachDirectory(json.coachDirectory);
    }
    await forceRollbackRefresh();
    return typeof json.temporaryPassword === 'string'
      ? { temporaryPassword: json.temporaryPassword }
      : {};
  };

  const handleUpdateCoachStatus = async (
    coachId: string,
    status: 'active' | 'paused'
  ): Promise<{ error?: string }> => {
    if (currentUser?.role !== 'admin') return {};
    const prevCoaches = coaches;
    setCoaches((prev) =>
      prev.map((c) => (c.id === coachId ? { ...c, status } : c))
    );
    const res = await postDataAction({
      action: 'admin-update-coach-status',
      coachId,
      status,
    });
    if (!res || !res.ok) {
      setCoaches(prevCoaches);
      void forceRollbackRefresh();
      return { error: await extractApiError(res, 'שגיאה בעדכון סטטוס המאמן') };
    }
    await forceRollbackRefresh();
    return {};
  };

  const handleUpdateCoachCredentials = async (
    coachId: string,
    email: string,
    password: string,
    inviteCode: string
  ): Promise<{ error?: string }> => {
    if (currentUser?.role !== 'admin') return {};
    const res = await postDataAction({
      action: 'admin-update-coach-credentials',
      coachId,
      email,
      password,
      inviteCode,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בעדכון פרטי המאמן') };
    }
    await fetchAuthorizedData();
    return {};
  };

  const handleDeleteCoach = async (
    coachId: string
  ): Promise<{ error?: string }> => {
    if (currentUser?.role !== 'admin') return {};
    const res = await postDataAction({
      action: 'admin-delete-coach',
      coachId,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה במחיקת המאמן') };
    }
    await fetchAuthorizedData();
    return {};
  };

  const handleForceLogoutTrainee = async (
    traineeId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'force-logout-trainee',
      traineeId,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בניתוק המתאמן מרחוק') };
    }
    return {};
  };

  const handleResetTraineeOnboarding = async (
    traineeId: string
  ): Promise<{ error?: string }> => {
    if (!currentUser || currentUser.role === 'trainee') return {};
    const res = await postDataAction({
      action: 'coach-reset-trainee-onboarding',
      traineeId,
    });
    if (!res || !res.ok) {
      return {
        error: await extractApiError(res, 'שגיאה בהגדרת התחברות ראשונה מחדש'),
      };
    }
    const data = await res.json().catch(() => null);
    const resetOnboarding: TraineeOnboardingData = data?.onboarding || {
      completed: false,
      measurementsCompleted: false,
      dietaryPreferences: [],
      favoriteMustHaveFoods: [],
      dislikedOrAllergies: [],
      eatingChallenges: [],
    };
    setTrainees((prev) =>
      prev.map((t) =>
        t.id === traineeId
          ? {
              ...t,
              onboarding: resetOnboarding,
              lastSeenAt: undefined,
              sessionVersion:
                typeof data?.sessionVersion === 'number'
                  ? data.sessionVersion
                  : (t.sessionVersion || 1) + 1,
            }
          : t
      )
    );
    return {};
  };

  const handleForceLogoutCoach = async (
    coachId: string
  ): Promise<{ error?: string }> => {
    if (currentUser?.role !== 'admin') return {};
    const res = await postDataAction({
      action: 'admin-force-logout-coach',
      coachId,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בניתוק המאמן מרחוק') };
    }
    return {};
  };

  const handleUpdateAppPolicy = async (
    policy: AppReleasePolicy
  ): Promise<{ error?: string }> => {
    if (currentUser?.role !== 'admin') {
      return { error: 'מותר למנהל הראשי בלבד' };
    }
    const res = await postDataAction({
      action: 'admin-update-app-policy',
      ...policy,
    });
    if (!res || !res.ok) {
      return { error: await extractApiError(res, 'שגיאה בשמירת מדיניות הגרסאות') };
    }
    const data = (await res.json().catch(() => null)) as {
      appReleasePolicy?: AppReleasePolicy;
    } | null;
    if (data?.appReleasePolicy) {
      setAppReleasePolicy(data.appReleasePolicy);
    } else {
      setAppReleasePolicy(policy);
    }
    return {};
  };

  const activeTraineeForHeader =
    currentUser?.role === 'trainee'
      ? trainees.find((t) => t.id === currentUser.id)
      : (currentUser?.role === 'admin' || currentUser?.role === 'coach') && coachPreviewTraineeId
      ? trainees.find((t) => t.id === coachPreviewTraineeId)
      : undefined;
  const headerBellUnreadCount = useMemo(() => {
    if (!activeTraineeForHeader) return 0;
    return buildTraineeNotificationFeed(activeTraineeForHeader, olderUnreadChatAlerts).unreadCount;
  }, [activeTraineeForHeader, olderUnreadChatAlerts]);
  const handleHeaderManualRefresh = useCallback(async () => {
    setManualSyncing(true);
    try {
      await fetchAuthorizedData({ force: true });
    } finally {
      setManualSyncing(false);
    }
  }, [fetchAuthorizedData]);

  // שער נעילה הרמטי לאנדרואיד — נבדק ראשון לפני הכל (גם במסך התחברות וגם כשמחוברים)
  if (androidUpdateInfo?.isForceUpdateBlocked) {
    return (
      <AndroidForceUpdateGate
        info={androidUpdateInfo}
        onRecheckVersion={refreshAndroidVersionGate}
      />
    );
  }

  if (!hydrated) {
    return (
      <div
        style={{
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 16,
          padding: 20,
        }}
      >
        <img
          src="/app-logo.png"
          alt="SPOT Fitness"
          style={{
            width: 72,
            height: 72,
            borderRadius: 20,
            objectFit: 'cover',
            boxShadow: 'none',
          }}
        />
        <Loader2 size={22} className="spot-spinner" color="var(--accent-volt)" />
      </div>
    );
  }

  if (!currentUser) {
    return (
      <>
        {pendingWebUpdateBuildId && (
          <div
            style={{
              background: 'var(--surface-2)',
              borderBottom: '1px solid var(--line-2)',
              color: 'var(--accent-volt)',
              padding: '8px 14px',
              fontSize: 12,
              fontWeight: 800,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
            }}
          >
            <span>עדכון גרסה חדש של SPOT מוכן</span>
            <button
              type="button"
              onClick={() =>
                void performHardRefresh(pendingWebUpdateBuildId, { force: true })
              }
              className="btn-volt"
              style={{
                padding: '4px 12px',
                fontSize: 11,
                fontWeight: 900,
                borderRadius: 999,
                cursor: 'pointer',
              }}
            >
              רענן עכשיו
            </button>
          </div>
        )}
        <AuthGateView
          onLoginSuccess={handleLoginSuccess}
          sessionNotice={sessionNotice}
          onClearSessionNotice={() => setSessionNotice(null)}
        />
      </>
    );
  }

  const loggedInTraineeProfile =
    currentUser.role === 'trainee'
      ? trainees.find((t) => t.id === currentUser.id)
      : coachPreviewTraineeId
      ? trainees.find((t) => t.id === coachPreviewTraineeId)
      : null;

  if (
    currentUser.role === 'trainee' &&
    (!loggedInTraineeProfile || loggedInTraineeProfile.status !== 'active')
  ) {
    return (
      <PendingApprovalView
        name={currentUser.name}
        paused={loggedInTraineeProfile?.status === 'paused'}
        loggingOut={loggingOut}
        onRecheck={() => fetchAuthorizedData({ force: true })}
        onLogout={handleLogout}
      />
    );
  }

  const shouldShowCoachOnboarding =
    editingCoachOnboarding ||
    (currentUser.role === 'coach' &&
      myCoachProfile &&
      !myCoachProfile.onboarding?.completed &&
      !skippedCoachOnboarding);

  return (
    <div style={{ minHeight: '100dvh' }}>
      {pendingWebUpdateBuildId && (
        <div
          style={{
            background: 'var(--surface-2)',
            borderBottom: '1px solid var(--line-2)',
            color: 'var(--accent-volt)',
            padding: '8px 14px',
            fontSize: 12,
            fontWeight: 800,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            flexWrap: 'wrap',
            zIndex: 130,
            position: 'relative',
          }}
        >
          <RefreshCw size={14} />
          <span>
            {canAutoHardRefresh(pendingWebUpdateBuildId)
              ? 'גרסה חדשה של SPOT זמינה — תתרענן אוטומטית בסגירת החלונית'
              : 'גרסה חדשה של SPOT זמינה — לחץ לרענון'}
          </span>
          <button
            type="button"
            onClick={() =>
              void performHardRefresh(pendingWebUpdateBuildId, { force: true })
            }
            style={{
              background: 'var(--btn-primary)',
              color: '#ffffff',
              border: 'none',
              padding: '3px 12px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 900,
              cursor: 'pointer',
            }}
          >
            רענן עכשיו
          </button>
        </div>
      )}

      {currentUser && (
        <AgentStatusRegion
          outboxPending={pendingOutboxCount}
          outboxDead={deadLetterOutboxCount}
          jobs={loggedInTraineeProfile ? mergeTraineeBgJobs(loggedInTraineeProfile) : []}
        />
      )}

      {isOffline && (
        <div
          role="alert"
          style={{
            background: '#991b1b',
            color: 'var(--text)',
            padding: '8px 16px',
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            zIndex: 120,
            position: 'relative',
          }}
        >
          <WifiOff size={15} />
          <span>
            {pendingOutboxCount > 0
              ? `אין חיבור לאינטרנט – ${pendingOutboxCount} שינויים נשמרו בתור אופליין ויסתנכרנו אוטומטית בחזרת הרשת`
              : 'אין חיבור לאינטרנט – שינויים חדשים לא יישמרו עד לחזרת החיבור'}
          </span>
        </div>
      )}

      {!isOffline && pendingOutboxCount > 0 && (
        <div
          role="status"
          style={{
            background: 'rgba(214, 125, 9, 0.16)',
            borderBottom: '1px solid rgba(214, 125, 9, 0.4)',
            color: '#f59e0b',
            padding: '8px 16px',
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            zIndex: 119,
            position: 'relative',
          }}
        >
          <RefreshCw size={14} />
          <span>{pendingOutboxCount} עדכונים מקומיים ממתינים לסנכרון לענן</span>
          <button
            type="button"
            onClick={() =>
              void flushPendingOutboxNow({ ignoreBackoff: true }).then((synced) => {
                if (synced > 0) void fetchAuthorizedData({ force: true });
              })
            }
            style={{
              background: 'var(--btn-primary)',
              color: '#ffffff',
              border: 'none',
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            סנכרן עכשיו
          </button>
        </div>
      )}

      {!isOffline && deadLetterOutboxCount > 0 && currentUser && (
        <div
          role="alert"
          style={{
            background: 'rgba(239, 68, 68, 0.16)',
            borderBottom: '1px solid rgba(239, 68, 68, 0.45)',
            color: 'var(--danger-text)',
            padding: '8px 16px',
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            flexWrap: 'wrap',
            zIndex: 118,
            position: 'relative',
          }}
        >
          <AlertTriangle size={14} />
          <span>{deadLetterOutboxCount} עדכוני אופליין נתקעו לאחר ניסיונות חוזרים</span>
          <button
            type="button"
            onClick={() =>
              void retryDeadLetterOutboxItems(currentUser.id).then(async () => {
                await refreshOutboxCount(currentUser.id);
                const synced = await flushPendingOutboxNow({ ignoreBackoff: true });
                if (synced > 0) void fetchAuthorizedData({ force: true });
              })
            }
            style={{
              background: 'var(--btn-primary)',
              color: '#ffffff',
              border: 'none',
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            נסה שוב
          </button>
          <button
            type="button"
            onClick={() =>
              void discardDeadLetterOutboxItems(currentUser.id).then(async () => {
                await refreshOutboxCount(currentUser.id);
                void fetchAuthorizedData({ force: true });
              })
            }
            style={{
              background: 'transparent',
              color: 'var(--danger-text)',
              border: '1px solid rgba(239, 68, 68, 0.5)',
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            בטל עדכונים תקולים
          </button>
        </div>
      )}

      {!isOffline && syncError && (
        <div
          role="alert"
          style={{
            background: 'rgba(239, 68, 68, 0.16)',
            borderBottom: '1px solid rgba(239, 68, 68, 0.4)',
            color: 'var(--danger-text)',
            padding: '8px 16px',
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
          }}
        >
          <AlertTriangle size={15} />
          <span>{syncError}</span>
          <button
            type="button"
            onClick={() => setSyncError(null)}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--danger-text)',
              cursor: 'pointer',
              fontWeight: 800,
              marginRight: 8,
            }}
          >
            ✕
          </button>
        </div>
      )}

      <header className="spot-sticky-header">
        <div className="spot-header-row">
          <div className="spot-header-brand">
            <span className="spot-header-brand-badge">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/app-logo.png" alt="SPOT" width={38} height={38} />
            </span>
            <span className="num-mono spot-header-wordmark">SPOT</span>
          </div>

          <div className="spot-header-actions">
            {syncingCount > 0 && (
              <span className="spot-header-saving" role="status">
                <Loader2 size={13} className="spot-spinner" />
                <span>שומר</span>
              </span>
            )}

            <span className="glass spot-header-user" title={currentUser.name}>
              {currentUser.role === 'admin' ? (
                <Crown size={14} style={{ flexShrink: 0 }} />
              ) : currentUser.role === 'coach' ? (
                <ShieldCheck size={14} style={{ flexShrink: 0 }} />
              ) : (
                <User size={14} style={{ flexShrink: 0 }} />
              )}
              <span className="spot-header-user-name">
                {currentUser.name}
                {currentUser.role === 'admin' ? ' (מנהל)' : currentUser.role === 'coach' ? ' (מאמן)' : ''}
              </span>
            </span>

            {(currentUser.role === 'coach' || currentUser.role === 'admin') && coachPreviewTraineeId && (
              <button
                type="button"
                className="glass spot-header-btn spot-header-btn-wide"
                onClick={() => setCoachPreviewTraineeId(null)}
                aria-label="חזרה לדאשבורד מאמן"
              >
                <ArrowRight size={16} />
                <span>חזרה</span>
              </button>
            )}

            {activeTraineeForHeader ? (
              <div style={{ position: 'relative', flex: 'none' }}>
                <button
                  type="button"
                  className="glass spot-header-btn"
                  aria-label={
                    headerBellUnreadCount > 0
                      ? `התראות והודעות (${headerBellUnreadCount} שלא נקראו)`
                      : 'התראות והודעות'
                  }
                  onClick={() => setHeaderOpenNotificationsNonce((n) => n + 1)}
                >
                  <Bell size={18} />
                </button>
                {headerBellUnreadCount > 0 && (
                  <span
                    aria-hidden
                    className="num-mono"
                    style={{
                      position: 'absolute',
                      top: -4,
                      left: -4,
                      minWidth: 18,
                      height: 18,
                      padding: '0 4px',
                      borderRadius: 999,
                      background: 'var(--accent)',
                      color: '#050608',
                      fontSize: 10.5,
                      fontWeight: 900,
                      lineHeight: '18px',
                      textAlign: 'center',
                      pointerEvents: 'none',
                      boxShadow: '0 0 0 2px var(--bg)',
                    }}
                  >
                    {headerBellUnreadCount > 99 ? '99+' : headerBellUnreadCount}
                  </span>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="glass spot-header-btn"
                aria-label="סנכרן נתונים עדכניים מהשרת"
                disabled={manualSyncing || isOffline}
                onClick={() => void handleHeaderManualRefresh()}
              >
                <RefreshCw size={18} className={manualSyncing ? 'spot-spinner' : undefined} />
              </button>
            )}

            <button
              type="button"
              className="glass spot-header-btn"
              aria-label={loggingOut ? 'מתנתק' : 'התנתק מהחשבון'}
              disabled={loggingOut}
              onClick={handleLogout}
            >
              {loggingOut ? <Loader2 size={18} className="spot-spinner" /> : <LogOut size={18} />}
            </button>
          </div>
        </div>
      </header>

      {androidUpdateInfo?.updateAvailable &&
        !androidUpdateInfo.isForceUpdateBlocked &&
        !dismissedUpdateBanner && (
          <div
            style={{
              background: 'var(--surface-2)',
              borderBottom: '1px solid var(--line-2)',
              color: 'var(--accent-volt)',
              padding: '8px 16px',
              fontSize: 12,
              fontWeight: 800,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <Download size={15} />
            <span>
              גרסה חדשה לאפליקציית האנדרואיד זמינה (v
              {androidUpdateInfo.latestVersionName})
            </span>
            <button
              type="button"
              disabled={optionalApkDownloading}
              onClick={async () => {
                setOptionalApkDownloading(true);
                try {
                  const res = await downloadAndInstallAndroidApk(
                    androidUpdateInfo.apkDownloadUrl
                  );
                  if (res.needsInstallPermission) {
                    notifications.show({
                      color: 'orange',
                      title: 'נדרשת הרשאת התקנה',
                      message:
                        'אשר בהגדרות שפתחנו "הרשה ממקור זה" וחזור לאפליקציה להשלמת העדכון.',
                    });
                  } else if (!res.started && res.error) {
                    window.open(androidUpdateInfo.apkDownloadUrl, '_blank');
                  }
                } finally {
                  setOptionalApkDownloading(false);
                }
              }}
              style={{
                background: 'var(--btn-primary)',
                color: '#ffffff',
                border: 'none',
                padding: '4px 12px',
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 900,
                cursor: optionalApkDownloading ? 'wait' : 'pointer',
              }}
            >
              {optionalApkDownloading ? 'מוריד ומפעיל התקנה...' : 'עדכן והתקן'}
            </button>
            <button
              type="button"
              onClick={() => setDismissedUpdateBanner(true)}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 800,
              }}
            >
              ✕
            </button>
          </div>
        )}

      {showIosA2hsBanner && (
        <div
          style={{
            background: 'var(--surface-2)',
            borderBottom: '1px solid var(--line-2)',
            color: 'var(--text)',
            padding: '9px 14px',
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <Smartphone size={15} color="var(--text-2)" />
          <span>
            לקבלת התראות באייפון: לחץ על{' '}
            <Share
              size={13}
              style={{ display: 'inline', verticalAlign: 'middle' }}
            />{' '}
            <strong>שתף</strong> &larr; <strong>הוסף למסך הבית</strong>
          </span>
          <button
            type="button"
            onClick={() => {
              dismissIosAddToHomeBanner();
              setShowIosA2hsBanner(false);
              if (currentUser.role === 'trainee') {
                setExternalSectionRequest({
                  traineeId: currentUser.id,
                  section: 'profile',
                  nonce: Date.now(),
                });
              } else {
                setCoachPreviewTraineeId(null);
                setExternalOpenCoachAlertsNonce((n) => n + 1);
              }
            }}
            style={{
              background: 'var(--btn-primary)',
              color: '#ffffff',
              border: 'none',
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 900,
              cursor: 'pointer',
            }}
          >
            {currentUser.role === 'trainee' ? 'מדריך מלא בפרופיל' : 'פתח הגדרות התראות'}
          </button>
          <button
            type="button"
            onClick={() => {
              dismissIosAddToHomeBanner();
              setShowIosA2hsBanner(false);
            }}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              fontWeight: 800,
            }}
          >
            ✕
          </button>
        </div>
      )}

      <main className="spot-main-content">
        {shouldShowCoachOnboarding ? (
          <CoachOnboardingWizard
            coachName={myCoachProfile?.name || currentUser.name}
            coachPhone={myCoachProfile?.phone || ''}
            existingOnboarding={myCoachProfile?.onboarding}
            onCompleteCoachOnboarding={handleCompleteCoachOnboarding}
            onSkip={() => {
              setSkippedCoachOnboarding(true);
              setEditingCoachOnboarding(false);
            }}
          />
        ) : currentUser.role === 'trainee' && loggedInTraineeProfile ? (
          <TraineeMobileView
            trainee={loggedInTraineeProfile}
            isCoachPreview={false}
            onUpdateDayType={handleUpdateDayType}
            onSaveMeal={handleSaveMeal}
            onCompleteMealMove={handleCompleteMealMove}
            onUpdateMealTime={handleUpdateMealTime}
            onUpdateItemTime={handleUpdateMealItemTime}
            onUpdateWater={handleUpdateWater}
            onUpdateWeight={handleUpdateWeight}
            onToggleFavorite={handleToggleFavorite}
            onCompleteOnboarding={handleCompleteTraineeOnboarding}
            onSaveBodyMeasurement={handleSaveBodyMeasurement}
            onUpdateDailyActivity={handleUpdateDailyActivity}
            onSetStepsOverride={handleSetStepsOverride}
            onSaveWeeklyCheckIn={handleSaveWeeklyCheckIn}
            onPreferenceLearned={handlePreferenceLearned}
            globalQuickChips={globalQuickChips}
            groupQuickChips={traineeGroupQuickChips}
            onSavedMealAction={handleSavedMealAction}
            onManageToolsAndUnits={handleManageToolsAndUnits}
            onManageQuickChips={handleManageQuickChips}
            actorRole={currentUser.role}
            customFoods={resolveVisibleCustomFoodsForTrainee(
              loggedInTraineeProfile,
              sharedCoachCustomFoods,
              globalCustomFoods
            )}
            onCustomFoodsUpdated={handleCustomFoodsUpdated}
            backgroundAiJobs={mergeTraineeBgJobs(loggedInTraineeProfile)}
            onStartBackgroundAiAnalysis={handleStartBackgroundAiAnalysis}
            onAcknowledgeAiJob={handleAcknowledgeAiJob}
            onCancelAiJob={handleCancelAiJob}
            onMarkCoachMealEditsRead={handleMarkCoachMealEditsRead}
            onRestoreCoachDeletedItem={handleRestoreCoachDeletedItem}
            onRollbackMealHistory={handleRollbackMealHistory}
            onRefreshDataFromServer={handleHeaderManualRefresh}
            isRefreshingData={manualSyncing}
            externalOpenNotificationsNonce={headerOpenNotificationsNonce}
            externalOpenMealRequest={externalOpenMealRequest}
            externalSectionRequest={externalSectionRequest}
            onConsumeExternalOpenMealRequest={handleConsumeExternalMealRequest}
            onConsumeExternalSectionRequest={handleConsumeExternalSectionRequest}
            onRenameProfile={handleRenameTraineeProfile}
            onPushPreferencesUpdated={handlePushPreferencesUpdated}
            onUpdateMealShortcuts={handleUpdateMealShortcuts}
            onSyncNativeStepsNow={syncNativeAndroidSteps}
            showScraperSources={false}
            semanticSearchEnabled={semanticSearchEnabled}
            olderLogsInfo={olderLogsInfo}
            loadingOlderLogs={loadingOlderLogs}
            onLoadOlderLogs={handleLoadOlderTraineeLogs}
            currentUserId={currentUser.id}
            olderUnreadChatAlerts={olderUnreadChatAlerts}
            onSendChatMessage={handleSendChatMessage}
            onEditChatMessage={handleEditChatMessage}
            onDeleteChatMessage={handleDeleteChatMessage}
            onMarkChatRead={handleMarkChatRead}
            onSyncActiveChatThread={handleSyncActiveChatThread}
            onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
            onMarkSingleNotificationRead={handleMarkSingleNotificationRead}
            onLoadSpecificDate={handleLoadSpecificDate}
            onLoadDateRange={handleLoadTraineeDateRange}
          />
        ) : (currentUser.role === 'admin' || currentUser.role === 'coach') &&
          coachPreviewTraineeId &&
          loggedInTraineeProfile ? (
          <TraineeMobileView
            trainee={loggedInTraineeProfile}
            isCoachPreview={true}
            onExitCoachPreview={() => setCoachPreviewTraineeId(null)}
            onUpdateDayType={handleUpdateDayType}
            onSaveMeal={handleSaveMeal}
            onCompleteMealMove={handleCompleteMealMove}
            onUpdateMealTime={handleUpdateMealTime}
            onUpdateItemTime={handleUpdateMealItemTime}
            onUpdateWater={handleUpdateWater}
            onUpdateWeight={handleUpdateWeight}
            onToggleFavorite={handleToggleFavorite}
            onCompleteOnboarding={handleCompleteTraineeOnboarding}
            onSaveBodyMeasurement={handleSaveBodyMeasurement}
            onUpdateDailyActivity={handleUpdateDailyActivity}
            onSetStepsOverride={handleSetStepsOverride}
            onSaveWeeklyCheckIn={handleSaveWeeklyCheckIn}
            onPreferenceLearned={handlePreferenceLearned}
            globalQuickChips={globalQuickChips}
            groupQuickChips={
              groups.find((g) => g.id === loggedInTraineeProfile.groupId)
                ?.customQuickChips || []
            }
            onSavedMealAction={handleSavedMealAction}
            onManageToolsAndUnits={handleManageToolsAndUnits}
            onManageQuickChips={handleManageQuickChips}
            actorRole={currentUser.role}
            customFoods={resolveVisibleCustomFoodsForTrainee(
              loggedInTraineeProfile,
              {
                ...sharedCoachCustomFoods,
                [currentUser.id]: myCoachCustomFoods,
              },
              globalCustomFoods
            )}
            onCustomFoodsUpdated={handleCustomFoodsUpdated}
            backgroundAiJobs={mergeTraineeBgJobs(loggedInTraineeProfile)}
            onStartBackgroundAiAnalysis={handleStartBackgroundAiAnalysis}
            onAcknowledgeAiJob={handleAcknowledgeAiJob}
            onCancelAiJob={handleCancelAiJob}
            onMarkCoachMealEditsRead={handleMarkCoachMealEditsRead}
            onRestoreCoachDeletedItem={handleRestoreCoachDeletedItem}
            onRollbackMealHistory={handleRollbackMealHistory}
            onRefreshDataFromServer={handleHeaderManualRefresh}
            isRefreshingData={manualSyncing}
            externalOpenNotificationsNonce={headerOpenNotificationsNonce}
            externalOpenMealRequest={externalOpenMealRequest}
            externalSectionRequest={externalSectionRequest}
            onConsumeExternalOpenMealRequest={handleConsumeExternalMealRequest}
            onConsumeExternalSectionRequest={handleConsumeExternalSectionRequest}
            onUpdateMealShortcuts={handleUpdateMealShortcuts}
            onSyncNativeStepsNow={syncNativeAndroidSteps}
            showScraperSources={
              currentUser.role === 'admin' && adminShowScraperSources
            }
            semanticSearchEnabled={semanticSearchEnabled}
            currentUserId={currentUser.id}
            olderUnreadChatAlerts={olderUnreadChatAlerts}
            onSendChatMessage={handleSendChatMessage}
            onEditChatMessage={handleEditChatMessage}
            onDeleteChatMessage={handleDeleteChatMessage}
            onMarkChatRead={handleMarkChatRead}
            onSyncActiveChatThread={handleSyncActiveChatThread}
            onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
            onMarkSingleNotificationRead={handleMarkSingleNotificationRead}
            onLoadSpecificDate={handleLoadSpecificDate}
          />
        ) : (
          <CoachDashboardView
            currentUser={currentUser}
            trainees={trainees}
            templates={templates}
            groups={groups}
            coaches={coaches}
            coachDirectory={coachDirectory}
            coachInviteCode={coachInviteCode}
            globalQuickChips={globalQuickChips}
            myCoachCustomFoods={resolveVisibleCustomFoodsForCoach(
              currentUser.id,
              currentUser.role,
              { [currentUser.id]: myCoachCustomFoods },
              []
            )}
            globalCustomFoods={globalCustomFoods}
            onCustomFoodsUpdated={handleCustomFoodsUpdated}
            onManageToolsAndUnits={handleManageToolsAndUnits}
            onManageQuickChips={handleManageQuickChips}
            onReplySavedMeal={handleReplySavedMeal}
            onSavedMealAction={handleSavedMealAction}
            onSaveMeal={handleSaveMeal}
            onCompleteMealMove={handleCompleteMealMove}
            onSendChatMessage={handleSendChatMessage}
            onEditChatMessage={handleEditChatMessage}
            onDeleteChatMessage={handleDeleteChatMessage}
            onMarkChatRead={handleMarkChatRead}
            onSyncActiveChatThread={handleSyncActiveChatThread}
            onRefreshData={() => fetchAuthorizedData({ force: true })}
            coachPushSettings={coachPushSettings}
            onCoachPushSettingsUpdated={setCoachPushSettings}
            externalInspectTraineeRequest={externalInspectTraineeRequest}
            externalOpenCoachAlertsNonce={externalOpenCoachAlertsNonce}
            onUpdateCoachInviteCode={async (code) => {
              const prev = coachInviteCode;
              setCoachInviteCode(code);
              const res = await postDataAction({
                action: 'coach-update-invite-code',
                inviteCode: code,
              });
              if (!res || !res.ok) {
                setCoachInviteCode(prev);
                return { error: await extractApiError(res, 'שגיאה בעדכון קוד ההזמנה') };
              }
              return {};
            }}
            onSaveTemplate={handleSaveTemplate}
            onDeleteTemplate={handleDeleteTemplate}
            onAssignTemplateToTrainee={handleAssignTemplateToTrainee}
            onUpdateTraineePlan={handleUpdateTraineePlan}
            onAddCoachFeedback={handleAddCoachFeedback}
            onAddTrainee={handleAddTraineeByCoach}
            onUpdateTraineeStatus={handleUpdateTraineeStatus}
            onUpdateTraineeCredentials={handleUpdateTraineeCredentials}
            onUpdateTraineeSharing={handleUpdateTraineeSharing}
            onUpdateTraineeGroup={handleUpdateTraineeGroup}
            onCreateGroup={handleCreateGroup}
            onDeleteGroup={handleDeleteGroup}
            onBulkGroupAssignTemplate={handleBulkGroupAssignTemplate}
            onBulkGroupShareCoach={handleBulkGroupShareCoach}
            onManageObservationDays={handleManageObservationDays}
            onUpdateDayType={handleUpdateDayType}
            onUpdateActivityTargets={handleUpdateActivityTargets}
            onSetStepsOverride={handleSetStepsOverride}
            onSetCardioLog={handleSetCardioLog}
            onUpdateAiNotesAndSplit={handleUpdateAiNotesAndSplit}
            onOpenCoachOnboarding={() => setEditingCoachOnboarding(true)}
            onDeleteTrainee={handleDeleteTrainee}
            onForceLogoutTrainee={handleForceLogoutTrainee}
            onResetTraineeOnboarding={handleResetTraineeOnboarding}
            onCreateCoach={handleCreateCoach}
            onUpdateCoachStatus={handleUpdateCoachStatus}
            onForceLogoutCoach={handleForceLogoutCoach}
            onUpdateCoachCredentials={handleUpdateCoachCredentials}
            onDeleteCoach={handleDeleteCoach}
            appReleasePolicy={appReleasePolicy}
            adminShowScraperSources={adminShowScraperSources}
            onAdminShowScraperSourcesChange={setAdminShowScraperSources}
            adminSemanticSearchEnabled={semanticSearchEnabled}
            onAdminSemanticSearchEnabledChange={setSemanticSearchEnabled}
            onUpdateAppPolicy={handleUpdateAppPolicy}
            onApkReleasePublished={(policy) => setAppReleasePolicy(policy)}
            onPreviewTraineeMobile={(id) => void enterCoachPreview(id)}
            onInspectTraineeDetails={ensureTraineeDetailsLoaded}
          />
        )}
      </main>

      {loggedInTraineeProfile && (
        <BackgroundAiSyncBanner
          jobs={mergeTraineeBgJobs(loggedInTraineeProfile)}
          liveJobIds={liveBgJobIds}
          onAcknowledgeJob={(jobId) =>
            void handleAcknowledgeAiJob(jobId, loggedInTraineeProfile.id)
          }
          onCancelJob={(jobId) =>
            void handleCancelAiJob(jobId, loggedInTraineeProfile.id)
          }
          onOpenJobMeal={(job) => {
            if (job.status === 'completed') {
              acknowledgedAiJobIdsRef.current.add(job.id);
            }
            void fetchAuthorizedData({ force: true });
            setExternalOpenMealRequest({
              traineeId: job.targetTraineeId,
              date: job.date,
              mealSlotId: job.mealSlotId,
              initialTab:
                job.status === 'awaiting_clarification'
                  ? 'ai-clarify'
                  : job.status === 'completed'
                  ? 'meal-items'
                  : job.mode === 'photo'
                  ? 'ai-photo'
                  : job.mode === 'adjust'
                  ? 'meal-items'
                  : 'ai-text',
              openClarificationJobId:
                job.status === 'awaiting_clarification' ? job.id : undefined,
              openAdjustWithDraft: job.status === 'failed' && job.mode === 'adjust',
              ...(job.status === 'completed' ? { focusAiExplanation: true, aiJobId: job.id } : {}),
              nonce: Date.now(),
            });
          }}
          onRetryFailedJob={(job) => {
            void handleRetryFailedAiJob(job);
          }}
        />
      )}

      {isNativeAndroidApp() && currentUser.role === 'trainee' && (
        <Modal
          opened={pushPromptOpen}
          onClose={() => {
            markAndroidPushPrompted();
            setPushPromptOpen(false);
          }}
          centered
          radius="lg"
          title={
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                fontWeight: 800,
                fontSize: 16,
              }}
            >
              <Bell size={18} color="currentColor" />
              <span>הפעלת התראות חכמות באנדרואיד</span>
            </span>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div
              style={{
                fontSize: 13,
                color: 'var(--text-secondary)',
                lineHeight: 1.6,
              }}
            >
              רוצה לקבל עדכון כשסריקת הארוחה של ה-AI מסתיימת ברקע, וגם תזכורות
              אישיות מהמאמן שלך?
            </div>
            <div
              style={{
                fontSize: 12,
                color: 'var(--text-secondary)',
                background: 'var(--bg-surface-2)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 12,
                padding: '10px 12px',
              }}
            >
              אפשר לשנות או לאשר מחדש בכל רגע מתוך <strong>פרופיל &gt; הגדרות פושים</strong>.
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                disabled={pushPromptBusy}
                onClick={async () => {
                  setPushPromptBusy(true);
                  try {
                    const res = await requestAndRegisterAndroidPush();
                    setPushPromptOpen(false);
                    if (res.ok) {
                      notifications.show({
                        title: 'התראות הופעלו בהצלחה',
                        message:
                          'תקבל/י התראה בסיום זיהוי AI ברקע והודעות מהמאמן',
                        color: 'orange',
                      });
                    } else if (res.reason === 'denied') {
                      notifications.show({
                        title: 'ההרשאה לא אושרה כעת',
                        message:
                          'ניתן לאשר בכל עת ממסך הפרופיל > הגדרות התראות',
                        color: 'yellow',
                      });
                    }
                  } finally {
                    setPushPromptBusy(false);
                  }
                }}
                className="btn-volt"
                style={{
                  flex: 1,
                  padding: '11px 14px',
                  fontSize: 13,
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                {pushPromptBusy && <Loader2 size={14} className="spot-spinner" />}
                <span>כן, הפעל התראות</span>
              </button>
              <button
                type="button"
                disabled={pushPromptBusy}
                onClick={() => {
                  markAndroidPushPrompted();
                  setPushPromptOpen(false);
                }}
                className="btn-surface"
                style={{
                  padding: '11px 14px',
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                לא עכשיו
              </button>
            </div>
          </div>
        </Modal>
      )}

      {!isNativeAndroidApp() && currentUser.role === 'trainee' && (
        <Modal
          opened={webPushPromptOpen}
          onClose={() => {
            try {
              localStorage.setItem('spot_web_push_prompted_v1', '1');
            } catch {
              // ignore
            }
            setWebPushPromptOpen(false);
          }}
          centered
          radius="lg"
          title={
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                fontWeight: 800,
                fontSize: 16,
              }}
            >
              <Bell size={18} color="currentColor" />
              <span>הפעלת התראות SPOT במכשיר זה</span>
            </span>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div
              style={{
                fontSize: 13,
                color: 'var(--text-secondary)',
                lineHeight: 1.6,
              }}
            >
              אשר/י קבלת התראות כדי להתעדכן אוטומטית כשה-AI מסיים לפענח ארוחה
              אחרי שיצאת מהאפליקציה, ולקבל הודעות אישיות מהמאמן שלך.
            </div>
            <div
              style={{
                fontSize: 12,
                color: 'var(--text-secondary)',
                background: 'var(--bg-surface-2)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 12,
                padding: '10px 12px',
              }}
            >
              ניתן לכבות או לשנות הגדרות התראה בכל עת מתוך{' '}
              <strong>פרופיל &gt; הגדרות פושים</strong>.
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                disabled={pushPromptBusy}
                onClick={async () => {
                  try {
                    localStorage.setItem('spot_web_push_prompted_v1', '1');
                  } catch {
                    // ignore
                  }
                  setPushPromptBusy(true);
                  try {
                    const res = await requestAndSubscribeWebPush();
                    setWebPushPromptOpen(false);
                    if (res.ok) {
                      notifications.show({
                        title: 'התראות הופעלו בהצלחה',
                        message:
                          'תקבל/י התראות ממאמן האישי ובסיום פענוח AI ברקע',
                        color: 'orange',
                      });
                    } else if (res.reason === 'denied') {
                      notifications.show({
                        title: 'הרשאת ההתראות לא אושרה',
                        message: 'ניתן לאשר בכל עת ממסך הפרופיל / הגדרות המכשיר',
                        color: 'yellow',
                      });
                    }
                  } finally {
                    setPushPromptBusy(false);
                  }
                }}
                className="btn-volt"
                style={{
                  flex: 1,
                  padding: '11px 14px',
                  fontSize: 13,
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                {pushPromptBusy && <Loader2 size={14} className="spot-spinner" />}
                <span>כן, הפעל התראות</span>
              </button>
              <button
                type="button"
                disabled={pushPromptBusy}
                onClick={() => {
                  try {
                    localStorage.setItem('spot_web_push_prompted_v1', '1');
                  } catch {
                    // ignore
                  }
                  setWebPushPromptOpen(false);
                }}
                className="btn-surface"
                style={{
                  padding: '11px 14px',
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                לא עכשיו
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
