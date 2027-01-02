'use client';

import type { MealRollbackResult } from '@/lib/mealHistoryMerge';
import { defaultActivityTargets } from '@/lib/activityDefaults';
import { catalogFor, isWorkoutTypeSelected } from '@/lib/workoutTypes';
import { ResilientImage } from './ui/ResilientImage';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { readViewState, writeViewState } from '@/lib/viewState';
import { titleClampStyle } from './ui/titleClamp';
import { CoachEditedMark } from './ui/CoachEditedMark';
import { Modal } from '@mantine/core';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  Plus,
  Sparkles,
  Activity,
  User,
  MessageSquare,
  Ruler,
  Eye,
  Lightbulb,
  Share2,
  Check,
  Minus,
  Loader2,
  Bookmark,
  CalendarDays,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  Layers,
  Mic,
  NotebookText,
  Barcode,
  Heart,
  Footprints,
  Clock,
  Ban,
  Lock,
  AlertTriangle,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  AiContextParams,
  BodyMeasurementEntry,
  CustomFoodItem,
  DailyCardioLog,
  DailyWorkoutLog,
  DayType,
  LoggedFoodItem,
  MealCardShortcutId,
  MealChatQuotedTarget,
  MealChatTargetKind,
  MealTemplateSlot,
  PendingAiMealJob,
  PhotoAngleKind,
  QuickContextChip,
  SavedMealPreset,
  StepsSyncSource,
  StepsOverride,
  TraineeCustomUnit,
  TraineeOnboardingData,
  TraineeProfile,
  TraineePushPreferences,
  TraineeServingTool,
  OlderUnreadChatAlert,
  UserRole,
  WeeklyCheckInEntry,
} from '@/types/nutrition';
import type { CustomFoodsMutationResult } from '@/components/CustomFoodModal';
import { getTodayIso, sumMacros } from '@/data/israeliFoodCatalog';
import {
  collectDayConsumedItems,
  countLoggedMealsInDay,
  findSlotsBecomingOrphanedOnDayTypeSwitch,
  getActiveTraineeTemplate,
  getOrphanedLoggedSlots,
  resolveTraineeMealSlotForEditing,
} from '@/lib/mealSlots';
import { traineePlanForDate } from '@/lib/targetHistory';
import { displayAmountLabel, hasCompositeComponents } from '@/lib/compositeDishes';
import { getMealChatSummary } from '@/lib/mealChat';
import { resolveMealPhotos, type PhotoLabel } from '@/lib/mealHistory';
import {
  ALL_MEAL_SHORTCUT_OPTIONS,
  DEFAULT_MEAL_CARD_SHORTCUTS,
  HEBREW_MONTH_NAMES,
  HEBREW_WEEKDAY_LETTERS,
  addDaysIso,
  diffDaysIso,
  formatMetricScheduleSummary,
  getResolvedMetricSchedule,
  getWeekDaysAroundDate,
  isDateActiveForTrainee,
  isDayBlockedForTrainee,
  isMetricScheduledForDate,
  isObservationDateForTrainee,
  isTodayObservationRestricted,
} from '@/lib/dateUtils';
import { isNativeAndroidApp } from '@/lib/capacitorSteps';
import { CardioLogCard } from '@/components/CardioLogCard';
import { StepsHistoryChart } from '@/components/StepsHistoryChart';
import { cardioTotalsForLogs, formatKm, getCardioSessions, getWeeklyCardioMinutesTarget } from '@/lib/cardio';
import { parseOptionalDecimal, sanitizeDecimalInput, normalizeHhMmTime } from '@/lib/numericInput';
import { AddMealDrawer } from './AddMealDrawer';
import { CARD_PRESS_STYLE, useMealCardClipboard, type CompleteMealMoveFn } from './useMealCardClipboard';
import {
  buildTraineeNotificationFeed,
  type NormalizedTraineeNotification,
  TraineeNotificationsSheet,
} from './TraineeNotificationsSheet';
import { ItemTimePill } from './ui/ItemTimePill';
import { TraineeOnboardingWizard } from './TraineeOnboardingWizard';
import { BodyMeasurementGuide } from './BodyMeasurementGuide';
import { DailyStepsCard } from './DailyStepsCard';
import { getDeviceSteps, getEffectiveStepsOverride } from '@/lib/stepsOverride';
import { TraineeProfileView } from './TraineeProfileView';
import { CalendarSheet } from './journal/CalendarSheet';
import { WeightChart } from './journal/WeightChart';
import { getWeightForDate } from '@/lib/weightHistory';
import { WaterAmountSheet, cupsToMl, mlToCups, WATER_CUP_ML } from './journal/WaterAmountSheet';
import { GlassButton } from './ui/GlassButton';
import { GlassDock } from './ui/GlassDock';
import { TimeWheel } from './ui/TimeWheel';
import { ProgressRing } from './ui/ProgressRing';

interface TraineeMobileViewProps {
  trainee: TraineeProfile;
  isCoachPreview?: boolean;
  onExitCoachPreview?: () => void;
  onUpdateDayType: (traineeId: string, date: string, dayType: DayType) => void;
  onSaveMeal: (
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
  ) => void | Promise<void>;
  /** second half of a cut between two meals (page.tsx): takes the food out of the source once the target is saved */
  onCompleteMealMove?: CompleteMealMoveFn;
  onUpdateMealTime?: (
    traineeId: string,
    date: string,
    mealSlotId: string,
    mealTime: string
  ) => void | Promise<void>;
  onUpdateItemTime?: (
    traineeId: string,
    date: string,
    mealSlotId: string,
    itemId: string,
    itemTime: string
  ) => void | Promise<void>;
  onUpdateWater: (traineeId: string, date: string, cups: number) => void | Promise<void>;
  onUpdateWeight: (traineeId: string, date: string, weightKg: number) => void | Promise<void>;
  onToggleFavorite: (traineeId: string, foodId: string) => void;
  onCompleteOnboarding: (
    traineeId: string,
    data: {
      name: string;
      goal?: string;
      currentWeight: number;
      targetWeight: number;
      onboarding: TraineeOnboardingData;
      measurement?: BodyMeasurementEntry;
    }
  ) => void | Promise<void>;
  onSaveBodyMeasurement: (
    traineeId: string,
    measurement: BodyMeasurementEntry
  ) => void | Promise<void>;
  /** Coach preview: set (or clear with null) a day's step override. */
  onSetStepsOverride?: (
    traineeId: string,
    date: string,
    override: Pick<StepsOverride, 'mode' | 'value'> | null
  ) => Promise<{ error?: string }>;
  onUpdateDailyActivity: (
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
  ) => void | Promise<void>;
  onSaveWeeklyCheckIn?: (
    traineeId: string,
    checkIn: WeeklyCheckInEntry
  ) => void | Promise<void>;
  onPreferenceLearned?: (traineeId: string, prefs: string[]) => void;
  globalQuickChips?: QuickContextChip[];
  groupQuickChips?: QuickContextChip[];
  onSavedMealAction?: (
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
  ) => Promise<{ error?: string }>;
  onManageToolsAndUnits?: (
    traineeId: string,
    payload: {
      customServingTools?: TraineeServingTool[];
      customFoodUnits?: TraineeCustomUnit[];
    }
  ) => Promise<{ error?: string }>;
  onManageQuickChips?: (payload: {
    scope: 'user' | 'group' | 'coach-trainees' | 'global';
    op: 'touch' | 'upsert' | 'delete' | 'replace';
    traineeId?: string;
    groupId?: string;
    chip?: Partial<QuickContextChip>;
    chips?: Partial<QuickContextChip>[];
    chipId?: string;
  }) => Promise<{ error?: string }>;
  actorRole?: UserRole;
  customFoods?: CustomFoodItem[];
  onCustomFoodsUpdated?: (res: CustomFoodsMutationResult) => void;
  backgroundAiJobs?: PendingAiMealJob[];
  onStartBackgroundAiAnalysis?: (payload: {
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
  }) => Promise<{ jobId: string }>;
  onAcknowledgeAiJob?: (jobId: string, traineeId?: string) => void | Promise<void>;
  onCancelAiJob?: (jobId: string, traineeId?: string) => void | Promise<void>;
  onMarkCoachMealEditsRead?: (params: {
    mode: 'alert-visit' | 'banner' | 'badges';
    alertId?: string;
    date?: string;
    mealSlotId?: string;
  }) => Promise<{ error?: string } | void>;
  onRestoreCoachDeletedItem?: (params: {
    date: string;
    mealSlotId: string;
    noticeId?: string;
    historyEventId?: string;
    itemId?: string;
  }) => Promise<{ error?: string } | void>;
  onRollbackMealHistory?: (params: {
    traineeId: string;
    date: string;
    mealSlotId: string;
    historyEntryId: string;
  }) => Promise<MealRollbackResult | void>;
  onRefreshDataFromServer?: () => void | Promise<void>;
  isRefreshingData?: boolean;
  externalOpenNotificationsNonce?: number;
  currentUserId?: string;
  olderUnreadChatAlerts?: OlderUnreadChatAlert[];
  onSendChatMessage?: (payload: {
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
  }) => Promise<{ ok: boolean; error?: string; promotedOptionText?: string }>;
  onEditChatMessage?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    messageId: string;
    text: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onDeleteChatMessage?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    messageId: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onMarkChatRead?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
  }) => Promise<void> | void;
  onSyncActiveChatThread?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    since?: string;
  }) => Promise<{ chatSyncStamp?: string }>;
  onMarkAllNotificationsRead?: () => Promise<void> | void;
  onMarkSingleNotificationRead?: (item: NormalizedTraineeNotification) => Promise<void> | void;
  /** Loads one day outside the 14-day window (windowed fetch + that date). Resolves true when the fetch succeeded. */
  onLoadSpecificDate?: (dateIso: string) => Promise<boolean | void>;
  /** Trainee calendar: load the stored days of one month (from..to) instead of the whole diary. */
  onLoadDateRange?: (from: string, to: string) => Promise<{ ok: boolean; mealDays: number }>;
  externalOpenMealRequest?: {
    traineeId: string;
    date: string;
    mealSlotId: string;
    dayType?: DayType;
    initialTab?: string;
    openAdjustWithDraft?: boolean;
    openClarificationJobId?: string;
    focusChat?: boolean;
    focusCoachEdits?: boolean;
    highlightMessageId?: string;
    focusAiExplanation?: boolean;
    aiJobId?: string;
    nonce: number;
  } | null;
  externalSectionRequest?: {
    traineeId: string;
    section: 'journal' | 'saved-meals' | 'metrics' | 'profile';
    date?: string;
    presetId?: string;
    focusChat?: boolean;
    nonce: number;
  } | null;
  onConsumeExternalOpenMealRequest?: (nonce: number) => void;
  onConsumeExternalSectionRequest?: (nonce: number) => void;
  onRenameProfile?: (name: string) => Promise<{ error?: string }>;
  onPushPreferencesUpdated?: (prefs: TraineePushPreferences) => void;
  onUpdateMealShortcuts?: (
    traineeId: string,
    shortcuts: MealCardShortcutId[]
  ) => void | Promise<void>;
  onSyncNativeStepsNow?: () => Promise<void>;
  showScraperSources?: boolean;
  semanticSearchEnabled?: boolean;
  olderLogsInfo?: {
    hasOlderLogs: boolean;
    olderLogsCount: number;
    cutoffDateIso: string;
    oldestDateIso?: string;
  } | null;
  loadingOlderLogs?: boolean;
  onLoadOlderLogs?: () => Promise<void> | void;
}

function CompactMiniRing({
  current,
  target,
  color,
  size = 48,
}: {
  current: number;
  target: number;
  color: string;
  size?: number;
}) {
  const r = (size - 8) / 2;
  const c = 2 * Math.PI * r;
  const ratio = Math.min(1, Math.max(0, current / Math.max(1, target)));
  const dash = c * ratio;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }}>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="var(--surface-3)"
        strokeWidth={4}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={4}
        strokeLinecap="round"
        strokeDasharray={`${dash} ${c}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

/** How long the trainee must stay on a day before the screen fetches it from before the 14-day window. */
const OLD_DAY_LOAD_DELAY_MS = 700;

/** YYYY-MM-DD shifted by whole days (UTC noon, so no DST edge). */
function shiftIsoDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function TraineeMobileView({
  trainee,
  isCoachPreview = false,
  onExitCoachPreview,
  onUpdateDayType,
  onSaveMeal,
  onCompleteMealMove,
  onUpdateMealTime,
  onUpdateItemTime,
  onUpdateWater,
  onUpdateWeight,
  onToggleFavorite,
  onCompleteOnboarding,
  onSaveBodyMeasurement,
  onUpdateDailyActivity,
  onSetStepsOverride,
  onSaveWeeklyCheckIn,
  onPreferenceLearned,
  globalQuickChips = [],
  groupQuickChips = [],
  onSavedMealAction,
  onManageToolsAndUnits,
  onManageQuickChips,
  actorRole = 'trainee',
  customFoods = [],
  onCustomFoodsUpdated,
  backgroundAiJobs = [],
  onStartBackgroundAiAnalysis,
  onAcknowledgeAiJob,
  onCancelAiJob,
  onMarkCoachMealEditsRead,
  onRestoreCoachDeletedItem,
  onRollbackMealHistory,
  onRefreshDataFromServer,
  isRefreshingData = false,
  externalOpenNotificationsNonce = 0,
  currentUserId,
  olderUnreadChatAlerts = [],
  onSendChatMessage,
  onEditChatMessage,
  onDeleteChatMessage,
  onMarkChatRead,
  onSyncActiveChatThread,
  onMarkAllNotificationsRead,
  onMarkSingleNotificationRead,
  onLoadSpecificDate,
  onLoadDateRange,
  externalOpenMealRequest,
  externalSectionRequest,
  onConsumeExternalOpenMealRequest,
  onConsumeExternalSectionRequest,
  onRenameProfile,
  onPushPreferencesUpdated,
  onUpdateMealShortcuts,
  onSyncNativeStepsNow,
  showScraperSources = false,
  semanticSearchEnabled = false,
  olderLogsInfo,
  loadingOlderLogs = false,
  onLoadOlderLogs,
}: TraineeMobileViewProps) {
  const todayIso = getTodayIso();
  // Restored once on mount (not for the coach's read-only preview of a trainee).
  const restoredView = useRef(isCoachPreview ? null : readViewState(trainee.id, todayIso)).current;
  const [selectedDate, setSelectedDate] = useState<string>(restoredView?.date ?? todayIso);

  // An old day (before the 14-day window) is fetched on its own, NOT through the full history: loading the full
  // history switches every later poll of the session to `fullHistory=1` (Vercel FOT). One automatic attempt per day;
  // the banner offers a retry. A day fetched without a stored log is known to be empty (`checkedOldDates`).
  const [checkedOldDates, setCheckedOldDates] = useState<Set<string>>(() => new Set());
  const [loadingOldDay, setLoadingOldDay] = useState<string | null>(null);
  const attemptedOldDatesRef = useRef<Set<string>>(new Set());
  /** Every day of from..to is now known (stored or empty): no per-day fetch for them. */
  const markRangeKnown = useCallback((from: string, to: string) => {
    setCheckedOldDates((prev) => {
      const next = new Set(prev);
      const cur = new Date(`${from}T12:00:00Z`);
      for (let i = 0; i < 62; i++) {
        const k = cur.toISOString().slice(0, 10);
        if (k > to) break;
        next.add(k);
        attemptedOldDatesRef.current.add(k);
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
      return next;
    });
  }, []);
  const loadOldDay = useCallback(
    async (date: string) => {
      if (!onLoadSpecificDate) {
        await onLoadOlderLogs?.();
        return;
      }
      attemptedOldDatesRef.current.add(date);
      setLoadingOldDay(date);
      try {
        const ok = await onLoadSpecificDate(date);
        if (ok !== false) setCheckedOldDates((prev) => new Set(prev).add(date));
      } finally {
        setLoadingOldDay((cur) => (cur === date ? null : cur));
      }
    },
    [onLoadSpecificDate, onLoadOlderLogs]
  );
  useEffect(() => {
    if (
      !isCoachPreview &&
      olderLogsInfo?.hasOlderLogs &&
      !loadingOlderLogs &&
      olderLogsInfo.cutoffDateIso &&
      selectedDate < olderLogsInfo.cutoffDateIso &&
      !trainee.logs[selectedDate] &&
      !attemptedOldDatesRef.current.has(selectedDate)
    ) {
      // wait until the trainee stops on the day: stepping back with the arrows must not fetch every day passed
      const timer = setTimeout(() => void loadOldDay(selectedDate), OLD_DAY_LOAD_DELAY_MS);
      return () => clearTimeout(timer);
    }
  }, [
    isCoachPreview,
    olderLogsInfo?.hasOlderLogs,
    olderLogsInfo?.cutoffDateIso,
    loadingOlderLogs,
    selectedDate,
    trainee.logs,
    loadOldDay,
  ]);
  const [focusAgentCard, setFocusAgentCard] = useState(false);
  const [notificationsSheetOpen, setNotificationsSheetOpen] = useState(false);
  const lastHeaderBellNonceRef = useRef(0);
  useEffect(() => {
    if (
      externalOpenNotificationsNonce > 0 &&
      externalOpenNotificationsNonce !== lastHeaderBellNonceRef.current
    ) {
      lastHeaderBellNonceRef.current = externalOpenNotificationsNonce;
      setMeasureAlertOpen(false);
      setWeekStripOpen(false);
      setNotificationsSheetOpen(true);
    }
  }, [externalOpenNotificationsNonce]);
  const [drawerFocusChat, setDrawerFocusChat] = useState(false);
  const [drawerAiExplanationFocus, setDrawerAiExplanationFocus] = useState<{ jobId?: string; nonce: number } | null>(null);
  const [drawerFocusCoachEdits, setDrawerFocusCoachEdits] = useState(false);
  const [drawerHighlightMsgId, setDrawerHighlightMsgId] = useState<string | null>(null);
  const [externalSavedPresetId, setExternalSavedPresetId] = useState<string | null>(null);
  const [externalFocusSavedPresetChat, setExternalFocusSavedPresetChat] = useState(false);
  const [externalOpenAdjustNonce, setExternalOpenAdjustNonce] = useState<number>(0);
  const [externalClarifyJobId, setExternalClarifyJobId] = useState<string | undefined>(undefined);
  const [calendarModalOpen, setCalendarModalOpen] = useState(false);
  const [dayTypeSwitchConfirm, setDayTypeSwitchConfirm] = useState<{
    nextDayType: DayType;
    orphanedSlotNames: string[];
  } | null>(null);
  const [drawerTargetDayType, setDrawerTargetDayType] = useState<DayType | null>(null);
  const [waterSheetOpen, setWaterSheetOpen] = useState<null | 'add' | 'subtract'>(null);
  const waterLongPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waterLongPressedRef = useRef(false);
  const clearWaterLongPress = () => {
    if (waterLongPressTimerRef.current) {
      clearTimeout(waterLongPressTimerRef.current);
      waterLongPressTimerRef.current = null;
    }
  };
  const [calendarCursor, setCalendarCursor] = useState<{ year: number; month: number }>(() => {
    const [y, m] = todayIso.split('-').map(Number);
    return { year: y, month: m - 1 };
  });
  // Calendar months before the sync window are loaded one at a time (onLoadDateRange), never the whole diary.
  const [loadedMonths, setLoadedMonths] = useState<Set<string>>(() => new Set());
  const [monthLoad, setMonthLoad] = useState<{ month: string; state: 'loading' | 'failed' } | null>(null);
  const monthLoadingRef = useRef<string | null>(null);
  const olderCutoff = !isCoachPreview && olderLogsInfo?.hasOlderLogs ? olderLogsInfo.cutoffDateIso || '' : '';
  /** A month with days before the window whose stored days this client has not loaded yet. */
  const isMonthPending = useCallback(
    (year: number, month: number) => {
      const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
      return Boolean(olderCutoff) && `${prefix}-01` < olderCutoff && !loadedMonths.has(prefix);
    },
    [olderCutoff, loadedMonths]
  );
  const loadCalendarMonth = useCallback(
    async (year: number, month: number) => {
      if (!onLoadDateRange || !isMonthPending(year, month)) return;
      const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
      if (monthLoadingRef.current === prefix) return;
      monthLoadingRef.current = prefix;
      const from = `${prefix}-01`;
      const last = `${prefix}-${String(new Date(year, month + 1, 0).getDate()).padStart(2, '0')}`;
      // days from the window cutoff on are already in the sync
      const dayBeforeCutoff = shiftIsoDays(olderCutoff, -1);
      const to = last < olderCutoff ? last : dayBeforeCutoff;
      setMonthLoad({ month: prefix, state: 'loading' });
      try {
        const { ok } = await onLoadDateRange(from, to);
        if (ok) {
          setLoadedMonths((prev) => new Set(prev).add(prefix));
          markRangeKnown(from, to);
          setMonthLoad((cur) => (cur?.month === prefix ? null : cur));
        } else {
          setMonthLoad({ month: prefix, state: 'failed' });
        }
      } catch {
        setMonthLoad({ month: prefix, state: 'failed' });
      } finally {
        if (monthLoadingRef.current === prefix) monthLoadingRef.current = null;
      }
    },
    [onLoadDateRange, isMonthPending, olderCutoff, markRangeKnown]
  );

  // Profile "older meals": 62 days at a time, older and older, down to the oldest stored day (never the whole diary).
  const [profileOlderFrom, setProfileOlderFrom] = useState('');
  const [profileOlderLoading, setProfileOlderLoading] = useState(false);
  const olderOldest = olderCutoff ? olderLogsInfo?.oldestDateIso || '' : '';
  const profileHasMoreOlder = Boolean(olderCutoff && olderOldest && (profileOlderFrom || olderCutoff) > olderOldest);
  const loadOlderForProfile = useCallback(async () => {
    if (!onLoadDateRange || !olderCutoff || !olderOldest || profileOlderLoading) return;
    setProfileOlderLoading(true);
    try {
      let start = profileOlderFrom || olderCutoff;
      // keep going while a chunk held no meal (a quiet stretch), at most a year per tap
      for (let i = 0; i < 6 && start > olderOldest; i++) {
        const to = shiftIsoDays(start, -1);
        const back = shiftIsoDays(to, -61);
        const from = back < olderOldest ? olderOldest : back;
        const { ok, mealDays } = await onLoadDateRange(from, to);
        if (!ok) break;
        markRangeKnown(from, to);
        setProfileOlderFrom(from);
        start = from;
        if (mealDays > 0) break;
      }
    } finally {
      setProfileOlderLoading(false);
    }
  }, [onLoadDateRange, olderCutoff, olderOldest, profileOlderFrom, profileOlderLoading, markRangeKnown]);
  const [mobileSection, setMobileSection] = useState<
    'journal' | 'metrics' | 'profile'
  >(restoredView?.section ?? 'journal');
  const [editingOnboarding, setEditingOnboarding] = useState(false);
  const [measurementModalOpen, setMeasurementModalOpen] = useState(false);
  const [measureAlertOpen, setMeasureAlertOpen] = useState(false);
  const [weekStripOpen, setWeekStripOpen] = useState(false);
  const [journalSubTab, setJournalSubTab] = useState<'meals' | 'activity'>(
    restoredView?.journalSubTab ?? 'meals'
  );
  const [expandedMealIds, setExpandedMealIds] = useState<Record<string, boolean>>({});
  const [expandedDishIds, setExpandedDishIds] = useState<Record<string, boolean>>({});
  const [stepsModalOpen, setStepsModalOpen] = useState(false);
  const [showStickyCalBar, setShowStickyCalBar] = useState(false);
  const calorieCardRef = useRef<HTMLElement | null>(null);

  const [activeMealSlot, setActiveMealSlot] = useState<MealTemplateSlot | null>(
    null
  );
  const [drawerTab, setDrawerTab] = useState<string>('hub');
  const [drawerReturnTarget, setDrawerReturnTarget] = useState<{
    section: 'journal' | 'metrics' | 'profile';
    date: string;
  } | null>(null);
  const [timeEditSlot, setTimeEditSlot] = useState<MealTemplateSlot | null>(null);
  const [draftMealTime, setDraftMealTime] = useState<string>('12:00');
  const [savingMealTime, setSavingMealTime] = useState(false);
  const [customSleepOpen, setCustomSleepOpen] = useState(false);
  const [customSleepDraft, setCustomSleepDraft] = useState('');
  // The weigh-in of the selected day (latest entry for that exact date), not the global current weight.
  const weightOfDay = (t: typeof trainee, iso: string) => getWeightForDate(t.weightHistory, iso);
  const [weightInput, setWeightInput] = useState<string>(() => {
    const w = weightOfDay(trainee, selectedDate);
    return w === undefined ? '' : String(w);
  });
  const isWeightFocusedRef = useRef(false);
  const prevWeightSyncRef = useRef<{ id: string; date: string; weight: number | undefined }>({
    id: trainee.id,
    date: selectedDate,
    weight: weightOfDay(trainee, selectedDate),
  });

  const latestCheckIn =
    trainee.weeklyCheckIns?.[trainee.weeklyCheckIns.length - 1];
  const [energyLevel, setEnergyLevel] = useState<number>(
    latestCheckIn?.energyLevel || 4
  );
  const [hungerLevel, setHungerLevel] = useState<number>(
    latestCheckIn?.hungerLevel || 3
  );
  const [sleepQuality, setSleepQuality] = useState<number>(
    latestCheckIn?.sleepQuality || 4
  );
  const [checkInNote, setCheckInNote] = useState<string>('');
  const [checkInSavedBanner, setCheckInSavedBanner] = useState(false);
  const [reportCopiedBanner, setReportCopiedBanner] = useState(false);
  const [reportCopyError, setReportCopyError] = useState(false);
  const [savingWeight, setSavingWeight] = useState(false);
  const [weightFeedback, setWeightFeedback] = useState<{ msg: string; isError?: boolean } | null>(null);
  const [savingCheckIn, setSavingCheckIn] = useState(false);
  const [savingMeasurements, setSavingMeasurements] = useState(false);
  const weightLockRef = useRef(false);
  const checkInLockRef = useRef(false);
  const latestTraineeRef = useRef(trainee);
  latestTraineeRef.current = trainee;
  const lastHandledMealNonceRef = useRef<number | null>(null);
  const lastHandledSectionNonceRef = useRef<number | null>(null);

  // סנכרון שדה השקילה: לפי התאריך שנבחר (ולא המשקל הנוכחי הכללי), כשעוברים יום/מתאמן או כשהנתונים מתעדכנים
  const selectedDayWeight = weightOfDay(trainee, selectedDate);
  useEffect(() => {
    const prev = prevWeightSyncRef.current;
    const changedTarget = prev.id !== trainee.id || prev.date !== selectedDate;
    const changedWeight = prev.weight !== selectedDayWeight;
    prevWeightSyncRef.current = { id: trainee.id, date: selectedDate, weight: selectedDayWeight };
    if (changedTarget) {
      setWeightInput(selectedDayWeight === undefined ? '' : String(selectedDayWeight));
      setWeightFeedback(null);
    } else if (changedWeight && !isWeightFocusedRef.current) {
      setWeightInput(selectedDayWeight === undefined ? '' : String(selectedDayWeight));
    }
  }, [trainee.id, selectedDate, selectedDayWeight]);

  const lastWeeklyCheckInId =
    trainee.weeklyCheckIns?.[trainee.weeklyCheckIns.length - 1]?.id || '';
  useEffect(() => {
    const chk = trainee.weeklyCheckIns?.[trainee.weeklyCheckIns.length - 1];
    setEnergyLevel(chk?.energyLevel || 4);
    setHungerLevel(chk?.hungerLevel || 3);
    setSleepQuality(chk?.sleepQuality || 4);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trainee.id, lastWeeklyCheckInId]);

  type ExternalMealRequest = NonNullable<typeof externalOpenMealRequest>;
  // A notification, an AI job or the history can ask to open a meal of any day. The drawer has no lock of its own, so
  // the request is held while an older day's data loads (a save before that would replace meals the screen does not
  // show) and dropped on a blocked/closed day unless it only opens the chat or the coach's edits (same rule as
  // openMealDrawer). The day itself is still selected, so its banner explains why.
  const deferredExternalMealRef = useRef<{ req: ExternalMealRequest; reached: boolean } | null>(null);
  // Same rule as isCoachBlockedDay / isOutsideWindowDay / isDayDataPending below, for any date (those exist only for
  // selectedDate and are computed after the onboarding early return, where no hook may use them).
  const externalDayLock = (date: string) => {
    const t = latestTraineeRef.current;
    const coachBlocked = isDayBlockedForTrainee(date, t);
    const outside = !isCoachPreview && !coachBlocked && !isDateActiveForTrainee(date, t, todayIso);
    const pending =
      !isCoachPreview &&
      Boolean(
        olderLogsInfo?.hasOlderLogs &&
          olderLogsInfo.cutoffDateIso &&
          date < olderLogsInfo.cutoffDateIso &&
          !t.logs?.[date] &&
          !checkedOldDates.has(date)
      );
    return { closed: coachBlocked || outside, pending };
  };
  const openExternalMeal = (req: ExternalMealRequest) => {
    const latestT = latestTraineeRef.current;
    const existingLog = latestT.logs?.[req.date];
    // A chat/coach-edits request may open a locked day read-only: never write its day type (the server refuses it).
    const reqLock = externalDayLock(req.date);
    if (
      !reqLock.closed &&
      !reqLock.pending &&
      latestT.enableWorkoutRestSplit &&
      req.dayType &&
      existingLog &&
      countLoggedMealsInDay(existingLog) === 0 &&
      (existingLog.dayType === 'rest' ? 'rest' : 'workout') !==
        req.dayType
    ) {
      onUpdateDayType(
        latestT.id,
        req.date,
        req.dayType
      );
    }
    const { slot: targetSlot } = resolveTraineeMealSlotForEditing(
      latestT,
      req.mealSlotId,
      {
        date: req.date,
        dayType: req.dayType,
      }
    );
    setDrawerTargetDayType(req.dayType || null);
    setExternalSavedPresetId(null);
    setExternalFocusSavedPresetChat(false);
    setDrawerFocusChat(Boolean(req.focusChat));
    setDrawerAiExplanationFocus(
      req.focusAiExplanation
        ? { jobId: req.aiJobId, nonce: req.nonce }
        : null
    );
    setDrawerFocusCoachEdits(Boolean(req.focusCoachEdits));
    setDrawerHighlightMsgId(req.highlightMessageId || null);
    setActiveMealSlot(targetSlot);
    setDrawerTab(
      req.initialTab === 'ai-clarify'
        ? 'meal-items'
        : req.initialTab || 'hub'
    );
    if (req.openAdjustWithDraft) {
      setExternalOpenAdjustNonce(req.nonce);
    }
    if (req.openClarificationJobId) {
      setExternalClarifyJobId(req.openClarificationJobId);
    } else {
      setExternalClarifyJobId(undefined);
    }
  };
  useEffect(() => {
    if (
      !externalOpenMealRequest ||
      externalOpenMealRequest.traineeId !== trainee.id ||
      lastHandledMealNonceRef.current === externalOpenMealRequest.nonce
    ) {
      return;
    }
    lastHandledMealNonceRef.current = externalOpenMealRequest.nonce;
    setDrawerReturnTarget(null);
    setMobileSection('journal');
    setJournalSubTab('meals');
    setSelectedDate(externalOpenMealRequest.date);
    const [cy, cm] = externalOpenMealRequest.date.split('-').map(Number);
    if (Number.isFinite(cy) && Number.isFinite(cm)) {
      setCalendarCursor({ year: cy, month: cm - 1 });
    }
    const req = externalOpenMealRequest;
    const reqLock = externalDayLock(req.date);
    deferredExternalMealRef.current = null;
    if (reqLock.pending) {
      deferredExternalMealRef.current = { req, reached: false };
    } else if (!(reqLock.closed && !req.focusChat && !req.focusCoachEdits)) {
      openExternalMeal(req);
    }
    onConsumeExternalOpenMealRequest?.(externalOpenMealRequest.nonce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalOpenMealRequest, trainee.id, onConsumeExternalOpenMealRequest]);
  // A meal request held while its day loaded (see openExternalMeal): open it once the data is there, or drop it if the
  // trainee moved to another day or the loaded day turns out closed.
  useEffect(() => {
    const held = deferredExternalMealRef.current;
    if (!held) return;
    const req = held.req;
    if (req.date !== selectedDate) {
      // the request's own navigation may not have rendered yet; drop only once the day was shown and left
      if (held.reached) deferredExternalMealRef.current = null;
      return;
    }
    held.reached = true;
    const lock = externalDayLock(req.date);
    if (lock.pending) return;
    deferredExternalMealRef.current = null;
    if (lock.closed && !req.focusChat && !req.focusCoachEdits) return;
    openExternalMeal(req);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDate, trainee.logs, trainee.blockedDates, trainee.activeDateRange, olderLogsInfo, checkedOldDates]);

  useEffect(() => {
    if (
      !externalSectionRequest ||
      externalSectionRequest.traineeId !== trainee.id ||
      lastHandledSectionNonceRef.current === externalSectionRequest.nonce
    ) {
      return;
    }
    lastHandledSectionNonceRef.current = externalSectionRequest.nonce;
    if (externalSectionRequest.section === 'saved-meals') {
      setDrawerReturnTarget(null);
      setMobileSection('journal');
      setJournalSubTab('meals');
      const fallbackSlot =
        latestTraineeRef.current.workoutTemplate?.meals?.[0] ||
        latestTraineeRef.current.restTemplate?.meals?.[0];
      if (fallbackSlot) {
        setDrawerFocusChat(false);
        setDrawerFocusCoachEdits(false);
        setDrawerHighlightMsgId(null);
        setExternalSavedPresetId(externalSectionRequest.presetId || null);
        setExternalFocusSavedPresetChat(Boolean(externalSectionRequest.focusChat));
        setActiveMealSlot(fallbackSlot);
        setDrawerTab('saved-meals');
      }
      onConsumeExternalSectionRequest?.(externalSectionRequest.nonce);
      return;
    }
    setMobileSection(externalSectionRequest.section);
    if (externalSectionRequest.section === 'journal') {
      setJournalSubTab('meals');
    }
    if (externalSectionRequest.date) {
      const reqDate =
        externalSectionRequest.date > todayIso ? todayIso : externalSectionRequest.date;
      setSelectedDate(reqDate);
      const [cy, cm] = reqDate.split('-').map(Number);
      if (Number.isFinite(cy) && Number.isFinite(cm)) {
        setCalendarCursor({ year: cy, month: cm - 1 });
      }
    }
    onConsumeExternalSectionRequest?.(externalSectionRequest.nonce);
  }, [externalSectionRequest, trainee.id, onConsumeExternalSectionRequest]);

  // נעילה אוטומטית לימי תשקיף אם היום יום תשקיף בארץ והגדרה זו פעילה אצל המתאמן
  useEffect(() => {
    if (
      isTodayObservationRestricted(trainee, todayIso) &&
      !isObservationDateForTrainee(selectedDate, trainee)
    ) {
      setSelectedDate(todayIso);
    }
  }, [trainee, todayIso, selectedDate]);

  useEffect(() => {
    setCustomSleepOpen(false);
  }, [selectedDate, trainee.id]);

  useEffect(() => {
    if (isCoachPreview) return;
    writeViewState(trainee.id, { section: mobileSection, journalSubTab, date: selectedDate });
  }, [isCoachPreview, trainee.id, mobileSection, journalSubTab, selectedDate]);

  useEffect(() => {
    if (mobileSection !== 'journal') {
      setShowStickyCalBar(false);
      return;
    }
    const el = calorieCardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        const pastTop = !entry.isIntersecting && entry.boundingClientRect.bottom < 85;
        setShowStickyCalBar(pastTop);
      },
      { root: null, rootMargin: '-72px 0px 0px 0px', threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [mobileSection, selectedDate, journalSubTab]);

  // Every hook must run before the onboarding early return below: a hook that runs only after onboarding is finished
  // crashed the page ("Rendered more hooks than during the previous render") the moment the wizard was completed.
  const { items: notificationFeedItems, unreadCount: bellUnreadCount } = useMemo(
    () => buildTraineeNotificationFeed(trainee, olderUnreadChatAlerts),
    [trainee, olderUnreadChatAlerts]
  );

  // אם המתאמן מתחבר בפעם הראשונה וטרם השלים Onboarding -> מציג את אשף ה-Onboarding
  const mealClipboard = useMealCardClipboard({ trainee, date: selectedDate, onSaveMeal, onCompleteMealMove });

  if (
    (!trainee.onboarding?.completed && !isCoachPreview) ||
    editingOnboarding
  ) {
    const canReturnToProfile = Boolean(trainee.onboarding?.completed || isCoachPreview);
    return (
      <TraineeOnboardingWizard
        trainee={trainee}
        onCancel={
          canReturnToProfile
            ? () => {
                setEditingOnboarding(false);
                setMobileSection('profile');
              }
            : undefined
        }
        onCompleteOnboarding={async (data) => {
          try {
            await onCompleteOnboarding(trainee.id, data);
            setEditingOnboarding(false);
          } catch (err) {
            throw err;
          }
        }}
      />
    );
  }

  const weekDays = getWeekDaysAroundDate(selectedDate, todayIso);
  // Weekly summary shared by the check-in stats grid and the WhatsApp report (same numbers as before).
  const buildWeeklySummary = () => {
    const actTargets = trainee.activityTargets || {
      weeklyWorkoutsTarget: 4,
      weeklyCardioTarget: 3,
      dailySleepTargetHours: 7.5,
      dailyStepsTarget: 8000,
    };
    const workoutsDone = weekDays.filter((wd) => trainee.logs[wd.iso]?.workoutLog?.completed).length;
    const cardioWeekTotals = cardioTotalsForLogs(trainee.logs, weekDays.map((wd) => wd.iso));
    const cardioTargetMinutes = getWeeklyCardioMinutesTarget(actTargets);
    const cardioText = `${cardioWeekTotals.minutes}/${cardioTargetMinutes} דק׳${
      cardioWeekTotals.km > 0 ? ` · ${formatKm(cardioWeekTotals.km)} ק״מ` : ''
    }`;
    const sleepDays = weekDays
      .map((wd) => trainee.logs[wd.iso]?.sleepHours)
      .filter((v): v is number => typeof v === 'number' && v > 0);
    const avgSleep = sleepDays.length > 0 ? (sleepDays.reduce((a, b) => a + b, 0) / sleepDays.length).toFixed(1) : '—';
    const hasAutoSyncedWeek = weekDays.some((wd) => {
      const day = trainee.logs[wd.iso];
      const src = day?.stepsSource;
      // a coach override sets stepsSource 'manual', but the device reading is still there
      return Boolean((src && src !== 'manual') || typeof day?.deviceSteps === 'number');
    });
    const stepDays = weekDays
      .map((wd) => trainee.logs[wd.iso]?.steps)
      .filter((v): v is number => typeof v === 'number' && v > 0);
    const avgSteps =
      stepDays.length > 0
        ? Math.round(stepDays.reduce((a, b) => a + b, 0) / stepDays.length).toLocaleString()
        : '—';
    const stepsGoal = actTargets.dailyStepsTarget ?? 8000;
    return {
      stats: [
        { label: 'אימונים', value: `${workoutsDone}/${actTargets.weeklyWorkoutsTarget}` },
        { label: 'הליכה / ריצה', value: cardioText },
        { label: 'שינה ממוצעת', value: avgSleep },
        { label: 'צעדים ממוצע', value: avgSteps },
        { label: 'משקל נוכחי', value: String(trainee.currentWeight) },
        { label: 'משקל יעד', value: String(trainee.targetWeight) },
      ],
      report: (note: string) =>
        [
          `📊 *דו"ח סיכום שבועי SPOT - ${trainee.name}* (${todayIso})`,
          `• משקל נוכחי: ${trainee.currentWeight} ק"ג (יעד: ${trainee.targetWeight} ק"ג)`,
          `• אימונים השבוע: ${workoutsDone}/${actTargets.weeklyWorkoutsTarget}`,
          hasAutoSyncedWeek ? `• ממוצע צעדים יומי: ${avgSteps} (יעד: ${stepsGoal.toLocaleString()})` : '',
          `• הליכה/ריצה השבוע: ${cardioText}`,
          `• ממוצע שעות שינה: ${avgSleep} שעות (יעד: ${actTargets.dailySleepTargetHours})`,
          latestMeasurement
            ? `• היקפים אחרונים: חזה ${latestMeasurement.chestCm || '—'} | בטן ${latestMeasurement.waistNavelCm || '—'} | זרוע ${latestMeasurement.armCm || '—'} | ירך ${latestMeasurement.thighCm || '—'} ס"מ`
            : '',
          `• הרגשה שבועית (1-5): אנרגיה ${energyLevel}/5 | שובע ${hungerLevel}/5 | איכות שינה ${sleepQuality}/5`,
          note ? `• הערת מתאמן: ${note}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
    };
  };

  const prevWeekAnchor = addDaysIso(selectedDate, -7);
  const nextWeekAnchor = addDaysIso(selectedDate, 7);
  const canPrevWeek = getWeekDaysAroundDate(prevWeekAnchor, todayIso).some((d) =>
    isDateActiveForTrainee(d.iso, trainee, todayIso)
  );
  const canNextWeek = getWeekDaysAroundDate(nextWeekAnchor, todayIso).some((d) =>
    isDateActiveForTrainee(d.iso, trainee, todayIso)
  );

  const dailyLog = trainee.logs[selectedDate] || {
    date: selectedDate,
    dayType: 'workout',
    waterCups: 0,
    waterGoal: 12,
    weightKg: trainee.currentWeight,
    meals: {},
  };

  // בדיקה האם היום הנבחר מוגדר כ"יום תשקיף" (Observation Day) או כיום חסום להזנה
  const isObservationDay =
    (trainee.observationDates || []).includes(selectedDate) ||
    Boolean(dailyLog.isObservationDay);
  // Entry is locked when the coach blocked the day, when the day is outside the coach's window (reachable through a
  // chart, a notification or a restored view; the server would refuse the save) or while an older day's stored data has
  // not loaded yet: a save then would replace meals the screen does not show. The coach's preview is not locked here.
  const isCoachBlockedDay = isDayBlockedForTrainee(selectedDate, trainee);
  const isOutsideWindowDay =
    !isCoachPreview && !isCoachBlockedDay && !isDateActiveForTrainee(selectedDate, trainee, todayIso);
  const isDayDataPending =
    !isCoachPreview &&
    Boolean(
      olderLogsInfo?.hasOlderLogs &&
        olderLogsInfo.cutoffDateIso &&
        selectedDate < olderLogsInfo.cutoffDateIso &&
        !trainee.logs[selectedDate] &&
        !checkedOldDates.has(selectedDate)
    );
  const isBlockedDay = isCoachBlockedDay || isOutsideWindowDay || isDayDataPending;
  // The drawer still opens on such a day for the chat or the coach's edits (openMealDrawer): it is read-only then.
  const drawerReadOnlyReason = isCoachPreview
    ? null
    : isCoachBlockedDay
    ? 'היום נעול להזנה על ידי המאמן'
    : isOutsideWindowDay
    ? 'היום הזה סגור להזנה'
    : isDayDataPending
    ? 'נתוני היום עוד נטענים'
    : null;
  const obsLockedToObservation = isTodayObservationRestricted(trainee, todayIso);
  const isWeightScheduled = isMetricScheduledForDate(trainee, 'weight', selectedDate);
  const isMeasurementsScheduled = isMetricScheduledForDate(
    trainee,
    'measurements',
    selectedDate
  );
  const isWeeklyCheckInScheduled = isMetricScheduledForDate(
    trainee,
    'weeklyCheckIn',
    selectedDate
  );

  // the plan in force on the selected day (coach target changes do not rewrite the past, GAPS H54)
  const planTrainee = traineePlanForDate(trainee, selectedDate);
  const activeTemplate = getActiveTraineeTemplate(planTrainee, dailyLog.dayType);
  const orphanedLoggedSlots = getOrphanedLoggedSlots(
    dailyLog,
    activeTemplate,
    trainee
  );

  const dailyTarget = sumMacros(activeTemplate.meals.map((m) => m.targets));
  const allLoggedItems: LoggedFoodItem[] = collectDayConsumedItems(
    dailyLog,
    activeTemplate
  );
  const dailyConsumed = sumMacros(allLoggedItems.map((i) => i.macros));

  const remainingCalories = dailyTarget.calories - dailyConsumed.calories;
  const calRatio = Math.min(
    1.15,
    dailyConsumed.calories / Math.max(1, dailyTarget.calories)
  );

  const isOverLimit =
    !isObservationDay &&
    dailyConsumed.calories >
      dailyTarget.calories * (1 + planTrainee.tolerancePercent / 100);

  const radius = 78;
  const circumference = 2 * Math.PI * radius;
  const arcLength = circumference * 0.72;
  const filledArc = isObservationDay
    ? arcLength * (dailyConsumed.calories > 0 ? 0.5 : 0)
    : Math.min(arcLength, arcLength * Math.min(1, calRatio));

  // Default slot for quick-add / FAB: on today, the slot whose time hint is
  // closest to now; otherwise (or without hints) the first unlogged slot.
  const pickDefaultMealSlot = (): MealTemplateSlot | undefined => {
    const firstUnlogged =
      activeTemplate.meals.find((m) => !(dailyLog.meals[m.id]?.items?.length > 0)) ||
      activeTemplate.meals[0];
    if (selectedDate !== todayIso) return firstUnlogged;
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    let best: { slot: MealTemplateSlot; d: number } | null = null;
    for (const m of activeTemplate.meals) {
      const hint = dailyLog.meals[m.id]?.mealTime || m.timeHint;
      const match = hint?.match(/^(\d{1,2}):(\d{2})/);
      if (!match) continue;
      const d = Math.abs(Number(match[1]) * 60 + Number(match[2]) - nowMin);
      if (!best || d < best.d) best = { slot: m, d };
    }
    return best?.slot || firstUnlogged;
  };

  const openMealDrawer = (
    slot: MealTemplateSlot,
    tab = 'hub',
    opts?: {
      focusChat?: boolean;
      focusCoachEdits?: boolean;
      highlightMessageId?: string | null;
      savedPresetId?: string | null;
      focusPresetChat?: boolean;
    }
  ) => {
    if (isBlockedDay && !opts?.focusChat && !opts?.focusCoachEdits) return;
    setDrawerReturnTarget(null);
    setDrawerFocusChat(Boolean(opts?.focusChat));
    setDrawerAiExplanationFocus(null);
    setDrawerFocusCoachEdits(Boolean(opts?.focusCoachEdits));
    setDrawerHighlightMsgId(opts?.highlightMessageId || null);
    setExternalSavedPresetId(opts?.savedPresetId ?? null);
    setExternalFocusSavedPresetChat(Boolean(opts?.focusPresetChat));
    setActiveMealSlot(slot);
    setDrawerTab(tab);
  };

  const latestMeasurement =
    trainee.measurementsHistory?.[trainee.measurementsHistory.length - 1];
  const needsInitialMeasurements =
    isMeasurementsScheduled &&
    !trainee.onboarding?.measurementsCompleted &&
    !latestMeasurement;
  const loggedMealsCount = countLoggedMealsInDay(dailyLog);
  const findAdjacentActiveDate = (dir: -1 | 1): string | null => {
    for (let step = 1; step <= 90; step++) {
      const cand = addDaysIso(selectedDate, dir * step);
      if (isDateActiveForTrainee(cand, trainee, todayIso)) return cand;
    }
    return null;
  };
  const prevActiveDate = findAdjacentActiveDate(-1);
  const nextActiveDate = findAdjacentActiveDate(1);
  const stickyCalPct = isObservationDay
    ? dailyConsumed.calories > 0
      ? 50
      : 0
    : Math.min(100, Math.round((dailyConsumed.calories / Math.max(1, dailyTarget.calories)) * 100));

  return (
    <div
      style={{
        maxWidth: 460,
        margin: '0 auto',
        paddingBottom: 'calc(104px + var(--sa-bottom))',
        position: 'relative',
      }}
    >
      {mobileSection === 'journal' && showStickyCalBar && (
        <div className="spot-sticky-cal-bar">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              background: 'var(--card)',
              border: '1px solid var(--line)',
              borderRadius: 20,
              padding: '12px 14px',
              boxShadow: 'var(--glass-shadow)',
            }}
          >
            <span className="num-mono" style={{ fontSize: 22, fontWeight: 700, lineHeight: 1 }}>
              {isObservationDay
                ? dailyConsumed.calories.toLocaleString()
                : Math.abs(remainingCalories).toLocaleString()}
            </span>
            <span style={{ fontSize: 13, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
              {isObservationDay
                ? 'קק״ל ביום תשקיף'
                : remainingCalories >= 0
                ? 'קק״ל נותרו'
                : 'קק״ל מעל היעד'}
            </span>
            <div style={{ flex: 1, height: 6, borderRadius: 9, background: 'var(--surface-3)', overflow: 'hidden', minWidth: 36 }}>
              <div
                style={{
                  width: `${stickyCalPct}%`,
                  height: '100%',
                  background: isObservationDay
                    ? 'var(--macro-protein)'
                    : isOverLimit
                    ? 'var(--status-warn)'
                    : 'var(--accent)',
                  borderRadius: 9,
                  transition: 'width 0.3s ease',
                }}
              />
            </div>
            {!isObservationDay && (
              <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 12, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
                {dailyConsumed.calories.toLocaleString()}/{dailyTarget.calories.toLocaleString()}
              </bdi>
            )}
          </div>
        </div>
      )}
      {isCoachPreview && onExitCoachPreview && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '12px 16px',
            borderRadius: 24,
            background: 'var(--card)',
            border: '1px solid var(--line)',
            boxShadow: 'var(--card-shadow)',
            marginBottom: 14,
          }}
        >
          <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>תצוגת מאמן</span>
            <span style={{ fontSize: 16, fontWeight: 700 }}>צופה באפליקציה של {trainee.name}</span>
          </span>
          <button
            type="button"
            onClick={onExitCoachPreview}
            className="btn-volt"
            style={{ height: 44, padding: '0 18px', fontSize: 15, cursor: 'pointer', flex: 'none' }}
          >
            חזרה לדשבורד
          </button>
        </div>
      )}

      {(weekStripOpen || measureAlertOpen) && (
        <div
          aria-hidden="true"
          onClick={() => {
            setWeekStripOpen(false);
            setMeasureAlertOpen(false);
          }}
          style={{ position: 'fixed', inset: 0, zIndex: 3 }}
        />
      )}

      {/* Journal & metrics share the date bar + collapsible week drawer; profile has its own header */}
      {mobileSection !== 'profile' && (
        <>
      {/* Journal & metrics header + date bar + alert popover + collapsible week drawer */}
      {(() => {
        const now = new Date();
        const hour = now.getHours();
        const greeting =
          hour < 5 ? 'לילה טוב' : hour < 12 ? 'בוקר טוב' : hour < 17 ? 'צהריים טובים' : hour < 21 ? 'ערב טוב' : 'לילה טוב';
        const [sy, sm, sd] = selectedDate.split('-').map(Number);
        const dateObj = new Date(sy, (sm || 1) - 1, sd || 1);
        const weekdayNames = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
        const dateLabel = `יום ${weekdayNames[dateObj.getDay()]}, ${sd} ב${HEBREW_MONTH_NAMES[(sm || 1) - 1]} ${sy}`;
        const firstName = (trainee.name || '').trim().split(/\s+/)[0] || trainee.name;

        return (
          <>
            {mobileSection === 'metrics' && (
              <header style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, marginBottom: 14 }}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: 13, color: 'var(--text-2)' }}>{dateLabel}</span>
                  <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, lineHeight: 1.15 }}>מדדים</h1>
                </div>
                {isMeasurementsScheduled && (
                  <GlassButton label="מדידת היקפים מודרכת" onClick={() => setMeasurementModalOpen(true)}>
                    <Ruler size={20} />
                  </GlassButton>
                )}
              </header>
            )}

            {/* Date row + alert & calendar buttons + collapsible glass week strip (01 / 02) */}
            <section
              aria-label="בחירת יום"
              style={{
                position: 'relative',
                zIndex: measureAlertOpen ? 12 : 5,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                marginBottom: mobileSection === 'journal' ? 10 : 16,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 38, gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                  <button
                    type="button"
                    aria-label="יום קודם"
                    disabled={!prevActiveDate}
                    onClick={() => {
                      if (prevActiveDate) setSelectedDate(prevActiveDate);
                    }}
                    style={{
                      width: 30,
                      height: 36,
                      borderRadius: 999,
                      border: 'none',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--text-2)',
                      cursor: prevActiveDate ? 'pointer' : 'not-allowed',
                      opacity: prevActiveDate ? 1 : 0.35,
                      flex: 'none',
                    }}
                  >
                    <ChevronRight size={17} />
                  </button>
                  <button
                    type="button"
                    aria-expanded={weekStripOpen}
                    aria-label="הצג את ימי השבוע"
                    onClick={() => {
                      setMeasureAlertOpen(false);
                      setWeekStripOpen((v) => !v);
                    }}
                    style={{
                      height: 36,
                      padding: '0 4px',
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--text)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      fontSize: 14.5,
                      fontWeight: 600,
                      fontFamily: 'inherit',
                      cursor: 'pointer',
                      minWidth: 0,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    <span>{dateLabel}</span>
                    <ChevronDown
                      size={14}
                      style={{
                        color: 'var(--text-2)',
                        transform: weekStripOpen ? 'rotate(180deg)' : 'none',
                        transition: 'transform 0.18s ease',
                        flexShrink: 0,
                      }}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label="יום הבא"
                    disabled={!nextActiveDate}
                    onClick={() => {
                      if (nextActiveDate) setSelectedDate(nextActiveDate);
                    }}
                    style={{
                      width: 30,
                      height: 36,
                      borderRadius: 999,
                      border: 'none',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--text-2)',
                      cursor: nextActiveDate ? 'pointer' : 'not-allowed',
                      opacity: nextActiveDate ? 1 : 0.35,
                      flex: 'none',
                    }}
                  >
                    <ChevronLeft size={17} />
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                  {mobileSection === 'journal' && needsInitialMeasurements && (
                    <GlassButton
                      label="התראה: מדידת היקפים לא הושלמה"
                      size={38}
                      dot
                      aria-expanded={measureAlertOpen}
                      onClick={() => {
                        setWeekStripOpen(false);
                        setMeasureAlertOpen((v) => !v);
                      }}
                    >
                      <AlertTriangle size={17} />
                    </GlassButton>
                  )}
                  <GlassButton
                    label="רענן נתונים מהשרת"
                    size={mobileSection === 'journal' ? 38 : 36}
                    disabled={Boolean(isRefreshingData)}
                    onClick={() => {
                      setMeasureAlertOpen(false);
                      setWeekStripOpen(false);
                      void onRefreshDataFromServer?.();
                    }}
                  >
                    <RefreshCw
                      size={16}
                      className={isRefreshingData ? 'spot-spinner' : undefined}
                    />
                  </GlassButton>
                  <GlassButton
                    label="פתח לוח שנה חודשי"
                    size={mobileSection === 'journal' ? 38 : 36}
                    onClick={() => {
                      setMeasureAlertOpen(false);
                      setWeekStripOpen(false);
                      const [y, m] = selectedDate.split('-').map(Number);
                      if (y && m) setCalendarCursor({ year: y, month: m - 1 });
                      setCalendarModalOpen(true);
                    }}
                  >
                    <CalendarDays size={16} />
                  </GlassButton>
                </div>
              </div>

              {mobileSection === 'journal' && needsInitialMeasurements && measureAlertOpen && (
                <div
                  role="dialog"
                  aria-label="מדידת היקפים ראשונית"
                  className="glass"
                  style={{
                    position: 'absolute',
                    top: 46,
                    left: 0,
                    zIndex: 15,
                    width: 270,
                    maxWidth: 'calc(100vw - 32px)',
                    borderRadius: 20,
                    padding: 14,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 700 }}>
                    <Ruler size={17} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    מדידת היקפים ראשונית
                  </span>
                  <span style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.45 }}>
                    טרם השלמת את המדידה. יש הדרכה מונפשת שלוקחת כ-3 דקות.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMeasureAlertOpen(false);
                      setMeasurementModalOpen(true);
                    }}
                    style={{
                      height: 40,
                      borderRadius: 999,
                      border: 'none',
                      background: 'var(--btn-primary)',
                      color: 'var(--btn-primary-text)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 14,
                      fontWeight: 700,
                      fontFamily: 'inherit',
                      cursor: 'pointer',
                    }}
                  >
                    השלם עכשיו
                  </button>
                </div>
              )}

        {weekStripOpen && (
          <div
            className="glass"
            style={{
              borderRadius: 22,
              padding: '8px 6px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <nav
              aria-label="ימי השבוע"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))' }}
            >
              {weekDays.map((d) => {
                const isSelected = d.iso === selectedDate;
                const isActive = isDateActiveForTrainee(d.iso, trainee, todayIso);
                const isObs =
                  (trainee.observationDates || []).includes(d.iso) ||
                  Boolean(trainee.logs[d.iso]?.isObservationDay);
                const isBlockedCell = isDayBlockedForTrainee(d.iso, trainee);
                const hasLog =
                  trainee.logs[d.iso] && Object.keys(trainee.logs[d.iso].meals || {}).length > 0;
                const circleBg = isSelected
                  ? isBlockedCell
                    ? 'var(--status-danger)'
                    : 'var(--text)'
                  : 'transparent';
                const circleColor = isSelected
                  ? isBlockedCell
                    ? '#ffffff'
                    : 'var(--bg)'
                  : isBlockedCell
                  ? 'var(--status-danger)'
                  : isActive
                  ? 'var(--text)'
                  : 'var(--text-3)';
                const circleRing = isSelected
                  ? 'inset 0 0 0 1.5px transparent'
                  : d.isToday
                  ? 'inset 0 0 0 1.5px var(--text-2)'
                  : isObs
                  ? 'inset 0 0 0 1.5px var(--macro-protein)'
                  : 'inset 0 0 0 1.5px transparent';

                return (
                  <button
                    key={d.iso}
                    type="button"
                    disabled={!isActive}
                    aria-pressed={isSelected}
                    aria-label={`${d.dayLetter} ${d.dayNumber}${d.isToday ? ', היום' : ''}${
                      isObs ? ', יום תשקיף' : ''
                    }${isBlockedCell ? ', חסום' : ''}`}
                    onClick={() => {
                      if (isActive) setSelectedDate(d.iso);
                    }}
                    style={{
                      height: 60,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 3,
                      border: 'none',
                      background: 'transparent',
                      padding: 0,
                      fontFamily: 'inherit',
                      cursor: isActive ? 'pointer' : 'not-allowed',
                      opacity: isActive ? 1 : 0.45,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{d.dayLetter}</span>
                    <span
                      className="num-mono"
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 999,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 16,
                        fontWeight: isSelected || d.isToday ? 700 : 500,
                        background: circleBg,
                        color: circleColor,
                        boxShadow: circleRing,
                        textDecoration: isBlockedCell ? 'line-through' : 'none',
                        position: 'relative',
                      }}
                    >
                      {d.dayNumber}
                      {hasLog && (
                        <span
                          aria-hidden
                          style={{
                            position: 'absolute',
                            bottom: 3,
                            width: 4,
                            height: 4,
                            borderRadius: 9,
                            background: isSelected ? 'var(--accent)' : 'var(--accent)',
                          }}
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </nav>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 8px' }}>
              <button
                type="button"
                aria-label="שבוע קודם"
                disabled={!canPrevWeek}
                onClick={() => {
                  const candidates = getWeekDaysAroundDate(prevWeekAnchor, todayIso).filter((d) =>
                    isDateActiveForTrainee(d.iso, trainee, todayIso)
                  );
                  if (candidates.length > 0) {
                    setSelectedDate(candidates[candidates.length - 1].iso);
                  }
                }}
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 999,
                  border: 'none',
                  background: 'transparent',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--text-2)',
                  cursor: canPrevWeek ? 'pointer' : 'not-allowed',
                  opacity: canPrevWeek ? 1 : 0.35,
                }}
              >
                <ChevronRight size={16} />
              </button>
              <button
                type="button"
                disabled={selectedDate === todayIso}
                onClick={() => setSelectedDate(todayIso)}
                style={{
                  height: 32,
                  padding: '0 14px',
                  borderRadius: 999,
                  border: 'none',
                  background: 'var(--surface-2)',
                  color: 'var(--text)',
                  fontSize: 12,
                  fontWeight: 600,
                  fontFamily: 'inherit',
                  cursor: selectedDate === todayIso ? 'default' : 'pointer',
                  opacity: selectedDate === todayIso ? 0.5 : 1,
                }}
              >
                חזור להיום
              </button>
              <button
                type="button"
                aria-label="שבוע הבא"
                disabled={!canNextWeek}
                onClick={() => {
                  const candidates = getWeekDaysAroundDate(nextWeekAnchor, todayIso).filter((d) =>
                    isDateActiveForTrainee(d.iso, trainee, todayIso)
                  );
                  if (candidates.length > 0) {
                    setSelectedDate(candidates[0].iso);
                  }
                }}
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 999,
                  border: 'none',
                  background: 'transparent',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--text-2)',
                  cursor: canNextWeek ? 'pointer' : 'not-allowed',
                  opacity: canNextWeek ? 1 : 0.35,
                }}
              >
                <ChevronLeft size={16} />
              </button>
            </div>
          </div>
        )}
            </section>

            {mobileSection === 'journal' && (
              <header style={{ marginBottom: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <h1
                  style={{
                    margin: 0,
                    fontSize: 24,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {greeting}, {firstName}
                </h1>
              </header>
            )}
          </>
        );
      })()}

      {/* Workout / rest day switch (kept outside the journal tabs so it stays accessible from both Meals & Activity) */}
      {Boolean(trainee.enableWorkoutRestSplit) && (
        <div
          role="radiogroup"
          aria-label="סוג יום"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 14,
          }}
        >
          <span style={{ fontSize: 13, color: 'var(--text-2)' }}>סוג היום</span>
          <span style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-2)' }}>
            {(
              [
                { id: 'workout' as DayType, label: 'יום אימון' },
                { id: 'rest' as DayType, label: 'מנוחה' },
              ] as const
            ).map((opt) => {
              const on = (dailyLog.dayType === 'rest' ? 'rest' : 'workout') === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={isBlockedDay}
                  onClick={() => {
                    if (isBlockedDay) return;
                    const curType = dailyLog.dayType === 'rest' ? 'rest' : 'workout';
                    if (opt.id === curType) return;
                    const wouldOrphan = findSlotsBecomingOrphanedOnDayTypeSwitch(
                      dailyLog,
                      planTrainee,
                      opt.id
                    );
                    if (wouldOrphan.length > 0) {
                      setDayTypeSwitchConfirm({
                        nextDayType: opt.id,
                        orphanedSlotNames: wouldOrphan.map((s) => s.name),
                      });
                      return;
                    }
                    onUpdateDayType(trainee.id, selectedDate, opt.id);
                  }}
                  style={{
                    height: 36,
                    padding: '0 14px',
                    borderRadius: 999,
                    border: 'none',
                    background: on ? 'var(--btn-primary)' : 'transparent',
                    color: on ? 'var(--btn-primary-text)' : 'var(--text-2)',
                    fontSize: 13,
                    fontWeight: on ? 700 : 500,
                    fontFamily: 'inherit',
                    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                    opacity: isBlockedDay ? 0.45 : 1,
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </span>
        </div>
      )}

        </>
      )}

      <AnimatePresence mode="wait">
        {mobileSection === 'journal' ? (
          <motion.div
            key="journal"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
          >
            {/* באנר הסבר אם היום הנבחר חסום להזנה */}
            {isBlockedDay && (
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: 14,
                  background: 'rgba(239, 68, 68, 0.12)',
                  border: '1px solid rgba(239, 68, 68, 0.42)',
                  marginBottom: 14,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                }}
              >
                <Ban size={18} color="var(--danger-text)" style={{ flexShrink: 0 }} />
                <div style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 800, color: 'var(--danger-text)' }}>
                    {isCoachBlockedDay
                      ? 'יום חסום להזנה'
                      : isOutsideWindowDay
                      ? 'היום הזה סגור להזנה'
                      : loadingOlderLogs || loadingOldDay === selectedDate
                      ? 'טוען את נתוני היום...'
                      : 'נתוני היום עוד לא נטענו'}
                  </div>
                  <div style={{ color: 'var(--text-2)' }}>
                    {isCoachBlockedDay
                      ? 'היום הנבחר מוגדר כיום חסום — לא ניתן להזין או לערוך ארוחות, פעילות, מים או מדדים.'
                      : isOutsideWindowDay
                      ? 'המאמן הגביל את התאריכים הפתוחים להזנה, והיום הזה מחוץ להם.'
                      : 'ההזנה תיפתח כשההיסטוריה תיטען, כדי לא לדרוס ארוחות שכבר שמורות ביום הזה.'}
                  </div>
                  {isDayDataPending && !loadingOlderLogs && loadingOldDay !== selectedDate && (onLoadSpecificDate || onLoadOlderLogs) && (
                    <button
                      type="button"
                      onClick={() => void loadOldDay(selectedDate)}
                      style={{
                        marginTop: 6,
                        height: 30,
                        padding: '0 12px',
                        borderRadius: 999,
                        border: '1px solid var(--line-2)',
                        background: 'var(--surface-2)',
                        color: 'var(--text)',
                        fontFamily: 'inherit',
                        fontSize: 12,
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      נסה לטעון שוב
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* באנר הסבר אם היום הוא יום תשקיף */}
            {isObservationDay && (
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: 14,
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line-2)',
                  marginBottom: 14,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                }}
              >
                <Eye size={18} color="var(--text-2)" style={{ flexShrink: 0 }} />
                <div style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 800, color: '#38bdf8' }}>
                    יום תשקיף (ללא מטרת יעד קלורי)
                  </div>
                  <div style={{ color: 'var(--text-2)' }}>
                    תיעוד חופשי ללא חישוב חריגה מהיעד.
                  </div>
                  {obsLockedToObservation && (
                    <div
                      style={{
                        marginTop: 3,
                        fontSize: 13,
                        fontWeight: 700,
                        color: 'var(--info-text)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <Lock size={11} />
                      <span>נעילת יום תשקיף פעילה — היום ניתן לעבור רק לימי תשקיף</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Calorie ring + macros (01) */}
            <section
              ref={calorieCardRef}
              aria-label="סיכום קלורי"
              style={{
                background: 'var(--card)',
                border: `1px solid ${isObservationDay ? 'var(--surface-2)' : 'var(--line)'}`,
                borderRadius: 28,
                padding: 20,
                marginBottom: 18,
                display: 'flex',
                flexDirection: 'column',
                gap: 20,
                boxShadow: 'var(--card-shadow)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
                <ProgressRing
                  value={
                    isObservationDay
                      ? dailyConsumed.calories > 0
                        ? 0.5
                        : 0
                      : dailyConsumed.calories
                  }
                  max={isObservationDay ? 1 : dailyTarget.calories}
                  color={
                    isObservationDay
                      ? 'var(--macro-protein)'
                      : isOverLimit
                      ? 'var(--status-warn)'
                      : 'var(--accent)'
                  }
                  ariaLabel={
                    isObservationDay
                      ? `נאכלו ${dailyConsumed.calories} קלוריות ביום תשקיף`
                      : `נאכלו ${dailyConsumed.calories} מתוך ${dailyTarget.calories} קלוריות`
                  }
                >
                  <span className="num-mono" style={{ fontSize: 32, fontWeight: 700, lineHeight: 1 }}>
                    {isObservationDay
                      ? dailyConsumed.calories.toLocaleString()
                      : Math.abs(remainingCalories).toLocaleString()}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      marginTop: 4,
                      color: isObservationDay
                        ? 'var(--macro-protein)'
                        : isOverLimit
                        ? 'var(--status-warn)'
                        : 'var(--text-2)',
                    }}
                  >
                    {isObservationDay
                      ? 'קק״ל ביום תשקיף'
                      : remainingCalories >= 0
                      ? 'קק״ל נותרו'
                      : 'קק״ל מעל היעד'}
                  </span>
                </ProgressRing>

                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
                  {[
                    { label: 'נאכל', value: dailyConsumed.calories.toLocaleString() },
                    {
                      label: isObservationDay ? 'מצב יום' : 'יעד יומי',
                      value: isObservationDay ? 'תשקיף' : dailyTarget.calories.toLocaleString(),
                    },
                    { label: 'ארוחות', value: `${loggedMealsCount}/${activeTemplate.meals.length}` },
                  ].map((row, idx) => (
                    <React.Fragment key={row.label}>
                      {idx > 0 && <div style={{ height: 1, background: 'var(--line)' }} />}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                        <span style={{ fontSize: 14, color: 'var(--text-2)' }}>{row.label}</span>
                        <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 18, fontWeight: 600 }}>
                          {row.value}
                        </bdi>
                      </div>
                    </React.Fragment>
                  ))}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 14 }}>
                {[
                  { label: 'חלבון', consumed: dailyConsumed.protein, target: dailyTarget.protein, color: 'var(--macro-protein)' },
                  { label: 'פחמימות', consumed: dailyConsumed.carbs, target: dailyTarget.carbs, color: 'var(--macro-carbs)' },
                  { label: 'שומן', consumed: dailyConsumed.fat, target: dailyTarget.fat, color: 'var(--macro-fat)' },
                ].map((m) => {
                  const pct = isObservationDay
                    ? m.consumed > 0
                      ? 50
                      : 0
                    : Math.min(100, Math.round((m.consumed / Math.max(1, m.target)) * 100));
                  return (
                    <div key={m.label} style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ width: 7, height: 7, borderRadius: 9, background: m.color, flex: 'none' }} />
                        <span style={{ fontSize: 13, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>{m.label}</span>
                      </div>
                      <div style={{ height: 5, borderRadius: 9, background: 'var(--surface-3)', overflow: 'hidden' }}>
                        <div
                          style={{
                            height: '100%',
                            width: `${pct}%`,
                            background: m.color,
                            borderRadius: 9,
                            transition: 'width .4s ease',
                          }}
                        />
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <bdi
                          dir="ltr"
                          className="num-mono ltr-num"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'baseline',
                            gap: 3,
                            fontSize: 14,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <span>{Math.round(m.consumed)}</span>
                          {!isObservationDay && (
                            <span style={{ color: 'var(--text-3)', fontWeight: 500 }}>
                              / {Math.round(m.target)}
                            </span>
                          )}
                          <span dir="rtl" style={{ color: 'var(--text-3)', fontWeight: 500 }}>
                            ג׳
                          </span>
                        </bdi>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Quick add: 4 compact 54x54 glass buttons (01) */}
            {!isBlockedDay && activeTemplate.meals.length > 0 && (() => {
              const quickSlot = pickDefaultMealSlot();
              if (!quickSlot) return null;
              const quickItems: { id: string; label: string; icon: React.ReactNode; tab: string }[] = [
                { id: 'photo', label: 'צילום AI', icon: <Camera size={22} strokeWidth={1.8} />, tab: 'ai-photo' },
                { id: 'text', label: 'במילים', icon: <Mic size={22} strokeWidth={1.8} />, tab: 'ai-text' },
                { id: 'barcode', label: 'ברקוד', icon: <Barcode size={22} strokeWidth={1.8} />, tab: 'barcode' },
                { id: 'saved', label: 'שמורות', icon: <Bookmark size={22} strokeWidth={1.8} />, tab: 'saved-meals' },
              ];
              return (
                <section aria-label="הוספה מהירה" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
                    הוספה מהירה · {quickSlot.name}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {quickItems.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        onClick={() => openMealDrawer(quickSlot, it.tab)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 6,
                          background: 'transparent',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          color: 'var(--text)',
                          fontFamily: 'inherit',
                        }}
                      >
                        <span
                          className="glass"
                          style={{
                            width: 54,
                            height: 54,
                            borderRadius: 18,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          {it.icon}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>{it.label}</span>
                      </button>
                    ))}
                  </div>
                </section>
              );
            })()}

            {/* Segmented switch: Meals vs Activity (01 / 03 / 04) */}
            <div
              role="tablist"
              aria-label="תצוגת יומן"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: 4,
                padding: 4,
                borderRadius: 999,
                background: 'var(--surface-2)',
                marginBottom: 18,
              }}
            >
              {(
                [
                  { id: 'meals' as const, label: `ארוחות · ${activeTemplate.meals.length}` },
                  { id: 'activity' as const, label: 'פעילות' },
                ] as const
              ).map((tab) => {
                const selected = journalSubTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setJournalSubTab(tab.id)}
                    style={{
                      height: 40,
                      borderRadius: 999,
                      border: 'none',
                      fontFamily: 'inherit',
                      fontSize: 14,
                      fontWeight: selected ? 700 : 500,
                      background: selected ? 'var(--card)' : 'transparent',
                      color: selected ? 'var(--text)' : 'var(--text-2)',
                      boxShadow: selected ? '0 1px 4px rgba(0,0,0,.12)' : 'none',
                      cursor: 'pointer',
                      transition: 'background-color 0.16s ease, color 0.16s ease',
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Activity Tab (04): weekly orange rings + unified card + Steps Modal trigger */}
            {journalSubTab === 'activity' && (() => {
              const actTargets = trainee.activityTargets || defaultActivityTargets();
              const workoutsThisWeek = weekDays.filter((wd) => trainee.logs[wd.iso]?.workoutLog?.completed).length;
              const cardioWeek = cardioTotalsForLogs(trainee.logs, weekDays.map((wd) => wd.iso));
              const weekCardioTargetMinutes = getWeeklyCardioMinutesTarget(actTargets);
              const sleepDaysMet = weekDays.filter(
                (wd) => (trainee.logs[wd.iso]?.sleepHours ?? 0) >= actTargets.dailySleepTargetHours
              ).length;
              const todayWorkout = dailyLog.workoutLog;
              const todayCardio = dailyLog.cardioLog;
              const todaySleep = dailyLog.sleepHours;
              const dailyStepsTarget = actTargets.dailyStepsTarget ?? 8000;
              const hasSyncedSteps =
                isNativeAndroidApp() ||
                Boolean(dailyLog.stepsSource && dailyLog.stepsSource !== 'manual') ||
                typeof dailyLog.deviceSteps === 'number';
              const currentSteps = dailyLog.steps ?? 0;

              const rings: { key: string; label: string; value: string; current: number; target: number }[] = [
                { key: 'w', label: 'אימונים', value: `${workoutsThisWeek}/${actTargets.weeklyWorkoutsTarget}`, current: workoutsThisWeek, target: actTargets.weeklyWorkoutsTarget },
                ...(weekCardioTargetMinutes > 0 ? [{ key: 'c', label: 'הליכה / ריצה', value: `${Math.min(100, Math.round((cardioWeek.minutes / Math.max(1, weekCardioTargetMinutes)) * 100))}%`, current: cardioWeek.minutes, target: weekCardioTargetMinutes }] : []),
                ...(hasSyncedSteps || currentSteps > 0
                  ? [{ key: 's', label: 'צעדים', value: `${Math.min(100, Math.round((currentSteps / Math.max(1, dailyStepsTarget)) * 100))}%`, current: currentSteps, target: dailyStepsTarget }]
                  : []),
                { key: 'z', label: 'שינה', value: `${sleepDaysMet}/7`, current: sleepDaysMet, target: 7 },
              ];

              const workoutTypes = catalogFor({ activityTargets: actTargets });
              const stepSleep = (delta: number) => {
                if (isBlockedDay) return;
                const base = todaySleep ?? actTargets.dailySleepTargetHours;
                const next = Math.min(14, Math.max(0, Math.round((base + delta) * 2) / 2));
                void Promise.resolve(
                  onUpdateDailyActivity(trainee.id, selectedDate, { sleepHours: next })
                ).catch(() => {});
              };
              const stepsSubtitle =
                currentSteps > 0 ? (
                  <>
                    <bdi dir="ltr" className="num-mono ltr-num">
                      {currentSteps.toLocaleString()} / {dailyStepsTarget.toLocaleString()}
                    </bdi>{' '}
                    צעדים
                  </>
                ) : hasSyncedSteps ? (
                  'סנכרון צעדים'
                ) : (
                  'חבר מד צעדים'
                );

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                  <section
                    aria-label="ביצוע שבועי"
                    style={{ display: 'grid', gridTemplateColumns: `repeat(${rings.length}, minmax(0, 1fr))`, gap: 8 }}
                  >
                    {rings.map((r) => (
                      <div
                        key={r.key}
                        style={{
                          background: 'var(--card)',
                          border: '1px solid var(--line)',
                          borderRadius: 20,
                          padding: '12px 6px',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 6,
                          boxShadow: 'var(--card-shadow)',
                        }}
                      >
                        <div style={{ position: 'relative', width: 48, height: 48, display: 'grid', placeItems: 'center' }}>
                          <CompactMiniRing current={r.current} target={r.target} color="var(--accent)" size={48} />
                          <bdi dir="ltr" className="num-mono ltr-num" style={{ position: 'absolute', fontSize: 13, fontWeight: 700 }}>
                            {r.value}
                          </bdi>
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--text-2)', textAlign: 'center' }}>{r.label}</span>
                      </div>
                    ))}
                  </section>

                  <div
                    style={{
                      background: 'var(--card)',
                      border: '1px solid var(--line)',
                      borderRadius: 24,
                      padding: '6px 16px',
                      boxShadow: 'var(--card-shadow)',
                    }}
                  >
                    {/* אימון היום */}
                    <div style={{ padding: '12px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 15, fontWeight: 600 }}>אימון היום</span>
                        <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                          השבוע: <bdi dir="ltr" className="num-mono ltr-num">{workoutsThisWeek}</bdi> אימונים
                        </span>
                      </div>
                      <div role="radiogroup" aria-label="סוג אימון" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {workoutTypes.map((wEntry) => {
                          const wType = wEntry.label;
                          // by stable id when the log has one (a rename keeps the selection), else by label
                          const isSelected = Boolean(todayWorkout?.completed && isWorkoutTypeSelected({ activityTargets: actTargets }, todayWorkout, wEntry));
                          return (
                            <button
                              key={wEntry.id}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              disabled={isBlockedDay}
                              style={{
                                height: 38,
                                padding: '0 12px',
                                borderRadius: 999,
                                fontFamily: 'inherit',
                                fontSize: 13,
                                fontWeight: isSelected ? 700 : 400,
                                cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                                opacity: isBlockedDay ? 0.45 : 1,
                                border: isSelected ? 'none' : '1px solid var(--line-2)',
                                background: isSelected ? 'var(--btn-primary)' : 'transparent',
                                color: isSelected ? 'var(--btn-primary-text)' : 'var(--text)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                              }}
                              onClick={() => {
                                if (isBlockedDay) return;
                                const nextCompleted = !isSelected;
                                void Promise.resolve(
                                  onUpdateDailyActivity(trainee.id, selectedDate, {
                                    workoutLog: isSelected
                                      ? { completed: false }
                                      : { completed: true, workoutType: wType, durationMinutes: 50 },
                                  })
                                ).catch(() => {});
                                if (nextCompleted && Boolean(trainee.enableWorkoutRestSplit)) {
                                  void Promise.resolve(
                                    onUpdateDayType(trainee.id, selectedDate, 'workout')
                                  ).catch(() => {});
                                }
                              }}
                            >
                              {isSelected && <Check size={14} strokeWidth={2.6} />}
                              {wType}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* הליכה / ריצה: מספר פעילויות ביום, קצב + משך חופשי + ק״מ אופציונלי */}
                    <CardioLogCard
                      key={selectedDate}
                      log={todayCardio}
                      defaultMinutes={actTargets.cardioTargetMinutes}
                      weekMinutes={cardioWeek.minutes}
                      weekKm={cardioWeek.km}
                      weekTargetMinutes={weekCardioTargetMinutes}
                      isBlockedDay={isBlockedDay}
                      onChange={(nextCardio) =>
                        Promise.resolve(
                          onUpdateDailyActivity(trainee.id, selectedDate, { cardioLog: nextCardio })
                        )
                      }
                    />

                    {/* שינה */}
                    <div style={{ padding: '10px 0', borderTop: '1px solid var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                      <span style={{ display: 'flex', flexDirection: 'column' }}>
                        <span style={{ fontSize: 15, fontWeight: 600 }}>שינה</span>
                        <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                          כמה שעות ישנת? (יעד <bdi dir="ltr" className="num-mono ltr-num">{actTargets.dailySleepTargetHours}</bdi>)
                        </span>
                      </span>
                      <span
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 999, background: 'var(--surface-2)', flex: 'none' }}
                      >
                        <button
                          type="button"
                          aria-label="פחות שעות שינה"
                          disabled={isBlockedDay}
                          onClick={() => stepSleep(-0.5)}
                          style={{ width: 36, height: 36, borderRadius: 999, border: 0, background: 'transparent', color: 'var(--text-2)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: isBlockedDay ? 'not-allowed' : 'pointer', opacity: isBlockedDay ? 0.45 : 1 }}
                        >
                          <Minus size={14} strokeWidth={2.4} />
                        </button>
                        <bdi dir="ltr" className="num-mono ltr-num" style={{ minWidth: 44, textAlign: 'center', fontSize: 15, fontWeight: 700 }}>
                          {todaySleep ?? '—'}
                        </bdi>
                        <button
                          type="button"
                          aria-label="יותר שעות שינה"
                          disabled={isBlockedDay}
                          onClick={() => stepSleep(0.5)}
                          style={{ width: 36, height: 36, borderRadius: 999, border: 0, background: 'transparent', color: 'var(--text)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: isBlockedDay ? 'not-allowed' : 'pointer', opacity: isBlockedDay ? 0.45 : 1 }}
                        >
                          <Plus size={14} strokeWidth={2.4} />
                        </button>
                      </span>
                    </div>

                    {/* מד צעדים (לחיצה פותחת מודאל מלא עם Health Connect, סנכרון ועריכה ידנית) */}
                    <button
                      type="button"
                      onClick={() => setStepsModalOpen(true)}
                      style={{
                        width: '100%',
                        padding: '14px 0',
                        borderTop: '1px solid var(--line)',
                        borderBottom: 'none',
                        borderInline: 'none',
                        background: 'transparent',
                        color: 'var(--text)',
                        fontFamily: 'inherit',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ fontSize: 15, fontWeight: 600 }}>מד צעדים</span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-2)' }}>
                        <span>{stepsSubtitle}</span>
                        <ChevronLeft size={14} />
                      </span>
                    </button>
                  </div>

                  {/* גרף צעדים + ימי הליכה/ריצה מתועדים (שבוע/חודש). ימים ישנים נטענים רק לפי צורך מנקודת קצה קומפקטית */}
                  {(hasSyncedSteps ||
                    Object.values(trainee.logs || {}).some(
                      (l) =>
                        (typeof l?.steps === 'number' && l.steps > 0) ||
                        getCardioSessions(l?.cardioLog).length > 0
                    )) && (
                    <StepsHistoryChart
                      key={trainee.id}
                      logs={trainee.logs}
                      todayIso={todayIso}
                      selectedDate={selectedDate}
                      dailyTarget={dailyStepsTarget}
                      hasOlderData={Boolean(olderLogsInfo?.hasOlderLogs)}
                      cutoffDateIso={olderLogsInfo?.cutoffDateIso || undefined}
                      cacheKey={trainee.id}
                      traineeId={isCoachPreview ? trainee.id : undefined}
                      canSelectDate={(iso) =>
                        isDateActiveForTrainee(iso, trainee, todayIso) &&
                        // a day older than the loaded window is loaded on its own when selected (loadOldDay), except
                        // in the coach preview, which does not load single days
                        (!(isCoachPreview || (!onLoadSpecificDate && !onLoadOlderLogs)) ||
                          !olderLogsInfo?.hasOlderLogs ||
                          !olderLogsInfo.cutoffDateIso ||
                          iso >= olderLogsInfo.cutoffDateIso)
                      }
                      onSelectDate={(iso) => {
                        setSelectedDate(iso);
                        setJournalSubTab('activity');
                      }}
                    />
                  )}
                </div>
              );
            })()}

            {/* Meals Tab (01 / 03): Timeline header + compact meal cards with expandable full item list */}
            {journalSubTab === 'meals' && (
              <div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>ציר זמן ארוחות</h2>
                    {activeTemplate.meals.length > 0 && (() => {
                      const unreadSavedCount = notificationFeedItems.filter(
                        (n) =>
                          n.unread &&
                          (n.kind === 'preset_chat' || (n.kind === 'push' && Boolean(n.presetId)))
                      ).length;
                      const savedCount = trainee.savedMeals?.length || 0;
                      return (
                        <button
                          type="button"
                          onClick={() => openMealDrawer(activeTemplate.meals[0], 'saved-meals')}
                          style={{
                            height: 34,
                            padding: '0 12px',
                            borderRadius: 999,
                            border: unreadSavedCount > 0 ? '1px solid var(--accent-soft)' : 'none',
                            background: 'var(--surface-2)',
                            color: unreadSavedCount > 0 ? 'var(--accent-volt)' : 'var(--text)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 12,
                            fontWeight: 600,
                            fontFamily: 'inherit',
                            cursor: 'pointer',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Bookmark size={14} />
                          <span>
                            הארוחות והכלים שלי
                            {unreadSavedCount > 0 ? (
                              <> · <span className="num-mono">חדש ({unreadSavedCount})</span></>
                            ) : savedCount > 0 ? (
                              <> · <span className="num-mono">{savedCount}</span></>
                            ) : null}
                          </span>
                        </button>
                      );
                    })()}
                  </div>
                  <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
                    {isObservationDay
                      ? 'יום תשקיף (תיעוד חופשי ללא יעד קלורי)'
                      : `תפריט: ${activeTemplate.name} · ${dailyTarget.calories.toLocaleString()} קל׳`}
                  </span>
                </div>

                {/* רשימת כרטיסי הארוחות */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {activeTemplate.meals.map((slot, idx) => {
                    const entry = dailyLog.meals[slot.id];
                    const loggedItems = entry?.items || [];
                    const mealMacros = sumMacros(loggedItems.map((i) => i.macros));
                    const hasItems = loggedItems.length > 0;
                    const photoThumb = resolveMealPhotos(entry)[0];
                    const isExpanded = Boolean(expandedMealIds[slot.id]);
                    const itemSummaryText = hasItems
                      ? `${loggedItems.length} ${loggedItems.length === 1 ? 'פריט' : 'פריטים'} · ${loggedItems.map((it) => it.name).join(', ')}`
                      : 'טרם הוזנו פריטים';
                    const slotMacrosList = [
                      { k: 'ח׳', v: mealMacros.protein, t: slot.targets.protein, c: 'var(--macro-protein)' },
                      { k: 'פ׳', v: mealMacros.carbs, t: slot.targets.carbs, c: 'var(--macro-carbs)' },
                      { k: 'ש׳', v: mealMacros.fat, t: slot.targets.fat, c: 'var(--macro-fat)' },
                    ];

                    return (
                      <article
                        key={slot.id}
                        className="pro-card"
                        {...mealClipboard.cardProps(slot)}
                        onClick={(e) => {
                          if (!hasItems || isBlockedDay) return;
                          if (
                            (e.target as HTMLElement).closest(
                              'button, input, a, select, label'
                            )
                          ) {
                            return;
                          }
                          openMealDrawer(slot, 'meal-items');
                        }}
                        style={{
                          ...CARD_PRESS_STYLE,
                          opacity: mealClipboard.isCutFrom(slot.id) ? 0.55 : 1,
                          padding: 14,
                          borderRadius: 24,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 12,
                          cursor: hasItems && !isBlockedDay ? 'pointer' : 'default',
                          borderColor:
                            hasItems && isObservationDay
                              ? 'var(--surface-2)'
                              : 'var(--line)',
                        }}
                      >
                        {/* Row 1: Photo/Placeholder + Title & Summary + Calories */}
                        <button
                          type="button"
                          disabled={isBlockedDay}
                          onClick={(e) => {
                            e.stopPropagation();
                            openMealDrawer(slot, hasItems ? 'meal-items' : 'hub');
                          }}
                          style={{
                            width: '100%',
                            padding: 0,
                            border: 'none',
                            background: 'transparent',
                            color: 'inherit',
                            fontFamily: 'inherit',
                            textAlign: 'start',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 12,
                            cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                          }}
                        >
                          {photoThumb ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <ResilientImage
                              src={photoThumb}
                              alt={`תמונת ${slot.name}`}
                              style={{
                                width: 58,
                                height: 58,
                                borderRadius: 16,
                                objectFit: 'cover',
                                flex: 'none',
                                display: 'block',
                              }}
                            />
                          ) : (
                            <span
                              aria-hidden="true"
                              style={{
                                width: 58,
                                height: 58,
                                borderRadius: 16,
                                background: 'var(--surface-2)',
                                border: '1px solid var(--line-2)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: 'var(--text-3)',
                                flex: 'none',
                              }}
                            >
                              <Camera size={22} strokeWidth={1.8} />
                            </span>
                          )}
                          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span className="num-mono" style={{ fontSize: 12, color: 'var(--text-3)' }}>
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <span
                                title={slot.name}
                                style={{
                                  fontSize: 16,
                                  fontWeight: 700,
                                  ...titleClampStyle(2),
                                  // overflowWrap:anywhere makes the min-content width one letter; without a floor the
                                  // badge next to it squeezes the name into a column of letters
                                  minWidth: '5em',
                                  // shrinks before anything else but never below 5em; the coach pencil sits right after it
                                  flex: '0 1 auto',
                                }}
                              >
                                {slot.name}
                              </span>
                              {entry?.coachEditState?.unreadBadges && (
                                <CoachEditedMark coachName={entry.coachEditState.lastCoachName} />
                              )}
                            </span>
                            <span
                              style={{
                                fontSize: 12,
                                color: 'var(--text-2)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {itemSummaryText}
                            </span>
                          </span>
                          <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, flex: 'none' }}>
                            <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 20, fontWeight: 700, lineHeight: 1 }}>
                              {mealMacros.calories}
                            </bdi>
                            <span className="num-mono" style={{ fontSize: 11, color: 'var(--text-3)', whiteSpace: 'nowrap' }}>
                              {!isObservationDay ? (
                                <>
                                  מתוך{' '}
                                  <bdi dir="ltr" className="num-mono ltr-num">
                                    {slot.targets.calories}
                                  </bdi>{' '}
                                  קק״ל
                                </>
                              ) : (
                                'קק״ל'
                              )}
                            </span>
                          </span>
                        </button>

                        {/* Row 2: 3-column macro progress bars */}
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
                          {slotMacrosList.map((mc) => {
                            const barPct = isObservationDay
                              ? hasItems && mc.v > 0
                                ? 50
                                : 0
                              : Math.min(100, Math.round((mc.v / Math.max(1, mc.t)) * 100));
                            return (
                              <div key={mc.k} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                                <span style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-2)' }}>
                                  <span>{mc.k}</span>
                                  <span dir="ltr" className="num-mono">
                                    <span style={{ color: 'var(--text)', fontWeight: 600 }}>{mc.v}</span>
                                    {!isObservationDay ? `/${mc.t}g` : 'g'}
                                  </span>
                                </span>
                                <div style={{ height: 4, borderRadius: 9, background: 'var(--surface-3)', overflow: 'hidden' }}>
                                  <div
                                    style={{
                                      width: `${barPct}%`,
                                      height: '100%',
                                      borderRadius: 9,
                                      background: mc.c,
                                      transition: 'width 0.35s ease',
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {/* Optional expandable full item list (User choice A2) */}
                        {hasItems && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedMealIds((prev) => ({
                                  ...prev,
                                  [slot.id]: !prev[slot.id],
                                }));
                              }}
                              style={{
                                width: '100%',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                padding: '6px 10px',
                                borderRadius: 12,
                                background: 'var(--surface-2)',
                                border: '1px solid var(--fill-1)',
                                color: 'var(--text-2)',
                                fontSize: 12,
                                fontWeight: 600,
                                fontFamily: 'inherit',
                                cursor: 'pointer',
                              }}
                            >
                              <span>
                                {isExpanded ? 'הסתר פירוט פריטים' : `פירוט פריטים (${loggedItems.length})`}
                              </span>
                              <ChevronDown
                                size={14}
                                style={{
                                  transform: isExpanded ? 'rotate(180deg)' : 'none',
                                  transition: 'transform 0.18s ease',
                                }}
                              />
                            </button>

                            {isExpanded && (
                              <div
                                style={{
                                  background: 'var(--surface-2)',
                                  borderRadius: 14,
                                  padding: '4px 12px',
                                  border: '1px solid var(--fill-1)',
                                }}
                              >
                                {entry?.photoNote && (
                                  <div
                                    style={{
                                      padding: '6px 0',
                                      borderBottom: '1px solid var(--line)',
                                      fontSize: 12,
                                      color: 'var(--text-2)',
                                    }}
                                  >
                                    {entry.photoNote}
                                  </div>
                                )}
                                {loggedItems.map((item, i) => {
                                  const isComposite = hasCompositeComponents(item);
                                  const isDishExpanded = Boolean(expandedDishIds[item.id]);
                                  return (
                                  <div
                                    key={item.id}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (!isBlockedDay) openMealDrawer(slot, 'meal-items');
                                    }}
                                    style={{
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: 4,
                                      padding: '7px 0',
                                      cursor: isBlockedDay ? 'default' : 'pointer',
                                      borderBottom: i < loggedItems.length - 1 ? '1px solid var(--line)' : 'none',
                                    }}
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: 8,
                                      }}
                                    >
                                      <div style={{ minWidth: 0, flex: 1 }}>
                                        <div
                                          style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: 6,
                                            flexWrap: 'wrap',
                                          }}
                                        >
                                          <span
                                            style={{
                                              fontSize: 13,
                                              fontWeight: 600,
                                              color: 'var(--text)',
                                              ...titleClampStyle(3),
                                            }}
                                          >
                                            {item.name
                                              .replace(/&#x27;|&#39;|&apos;/gi, "'")
                                              .replace(/&quot;/gi, '"')
                                              .replace(/&amp;/gi, '&')}
                                          </span>
                                          {item.coachBadge && (
                                            <span
                                              style={{
                                                fontSize: 10.5,
                                                fontWeight: 800,
                                                padding: '1px 6px',
                                                borderRadius: 999,
                                                background:
                                                  item.coachBadge === 'new'
                                                    ? 'rgba(34, 197, 94, 0.16)'
                                                    : 'var(--sel-bg)',
                                                color:
                                                  item.coachBadge === 'new'
                                                    ? 'var(--ok-text)'
                                                    : 'var(--sel-text)',
                                                flexShrink: 0,
                                              }}
                                            >
                                              {item.coachBadge === 'new' ? 'חדש' : 'נערך'}
                                            </span>
                                          )}
                                          {isComposite && (
                                            <button
                                              type="button"
                                              aria-expanded={isDishExpanded}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setExpandedDishIds((prev) => ({
                                                  ...prev,
                                                  [item.id]: !prev[item.id],
                                                }));
                                              }}
                                              style={{
                                                border: '1px solid var(--line)',
                                                background: 'var(--surface-2)',
                                                color: 'var(--text-2)',
                                                borderRadius: 999,
                                                padding: '1px 7px',
                                                fontSize: 11,
                                                fontWeight: 700,
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: 3,
                                                cursor: 'pointer',
                                                flexShrink: 0,
                                              }}
                                            >
                                              <Layers size={10} />
                                              <span>{item.components!.length} מרכיבים</span>
                                              {isDishExpanded ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
                                            </button>
                                          )}
                                        </div>
                                        <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                                          {displayAmountLabel(item)} · ח׳ {item.macros.protein}g · פ׳ {item.macros.carbs}g · ש׳ {item.macros.fat}g
                                        </div>
                                      </div>
                                      <div
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: 6,
                                          flexShrink: 0,
                                        }}
                                      >
                                        {!isBlockedDay && onUpdateItemTime ? (
                                          <ItemTimePill
                                            value={item.itemTime}
                                            fallbackTime={entry?.mealTime || slot.timeHint || '12:00'}
                                            placeholderLabel={entry?.mealTime || slot.timeHint || '12:00'}
                                            ariaLabel={`שינוי שעה עבור ${item.name}`}
                                            clearAriaLabel={`אפס שעה עבור ${item.name}`}
                                            height={24}
                                            onChange={(val) =>
                                              onUpdateItemTime(
                                                trainee.id,
                                                selectedDate,
                                                slot.id,
                                                item.id,
                                                normalizeHhMmTime(val) || ''
                                              )
                                            }
                                          />
                                        ) : item.itemTime ? (
                                          <span dir="ltr" className="num-mono ltr-num" style={{ fontSize: 12, color: 'var(--text-2)' }}>
                                            {item.itemTime}
                                          </span>
                                        ) : null}
                                        <div
                                          className="num-mono"
                                          style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', whiteSpace: 'nowrap' }}
                                        >
                                          {item.macros.calories}{' '}
                                          <span style={{ fontSize: 12, color: 'var(--text-3)', fontWeight: 500 }}>קק״ל</span>
                                        </div>
                                      </div>
                                    </div>
                                    {isComposite && isDishExpanded && (
                                      <div
                                        onClick={(e) => e.stopPropagation()}
                                        style={{
                                          paddingInlineStart: 12,
                                          borderInlineStart: '2px solid var(--line-2)',
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: 3,
                                          marginTop: 2,
                                        }}
                                      >
                                        {item.components!.map((comp) => (
                                          <div
                                            key={comp.id}
                                            style={{
                                              display: 'flex',
                                              justifyContent: 'space-between',
                                              fontSize: 11.5,
                                              color: 'var(--text-2)',
                                              gap: 8,
                                            }}
                                          >
                                            <span>
                                              {comp.name} ({comp.grams % 1 === 0 ? Math.round(comp.grams) : comp.grams}g)
                                              {comp.spiceDetails && comp.spiceDetails.length > 0
                                                ? ` · ${comp.spiceDetails.join(', ')}`
                                                : ''}
                                            </span>
                                            <span className="num-mono" style={{ flexShrink: 0 }}>
                                              {comp.macros.calories} קק״ל
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}

                        {(() => {
                          const chatSummary = getMealChatSummary(entry, {
                            date: selectedDate,
                            trainee,
                          });
                          if (!chatSummary || chatSummary.count <= 0) return null;
                          const viewerIsTrainee = actorRole === 'trainee' && !isCoachPreview;
                          const unreadChat = viewerIsTrainee
                            ? chatSummary.unreadForTrainee
                            : chatSummary.unreadForCoach;
                          return (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openMealDrawer(slot, 'meal-items', { focusChat: true });
                              }}
                              style={{
                                width: '100%',
                                textAlign: 'right',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 10,
                                padding: '10px 12px',
                                borderRadius: 14,
                                background:
                                  unreadChat > 0
                                    ? 'rgba(204, 255, 0, 0.08)'
                                    : 'var(--fill-1)',
                                border:
                                  unreadChat > 0
                                    ? '1px solid var(--accent-soft)'
                                    : '1px solid var(--line-2)',
                                cursor: 'pointer',
                                fontFamily: 'inherit',
                              }}
                            >
                              <MessageSquare
                                size={15}
                                color={unreadChat > 0 ? 'var(--accent-volt)' : 'currentColor'}
                                style={{ flexShrink: 0 }}
                              />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    flexWrap: 'wrap',
                                    fontSize: 12,
                                  }}
                                >
                                  <span
                                    style={{
                                      fontWeight: 700,
                                      color: 'var(--accent-volt)',
                                    }}
                                  >
                                    {chatSummary.lastSenderName
                                      ? `${chatSummary.lastSenderName}:`
                                      : 'צ׳אט ארוחה'}
                                  </span>
                                  {unreadChat > 0 ? (
                                    <span
                                      style={{
                                        padding: '1px 7px',
                                        borderRadius: 999,
                                        fontSize: 10.5,
                                        fontWeight: 800,
                                        background: 'var(--accent-volt)',
                                        color: '#050608',
                                      }}
                                    >
                                      חדש מהמאמן ({unreadChat})
                                    </span>
                                  ) : (
                                    <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                                      ({chatSummary.count} הודעות)
                                    </span>
                                  )}
                                </div>
                                {chatSummary.lastPreview && (
                                  <div
                                    style={{
                                      fontSize: 12,
                                      color: 'var(--text-primary)',
                                      marginTop: 2,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {chatSummary.lastPreview}
                                  </div>
                                )}
                              </div>
                              <ChevronLeft
                                size={14}
                                color="var(--text-3)"
                                style={{ flexShrink: 0 }}
                              />
                            </button>
                          );
                        })()}

                        {/* Row 3: Time pill + 2 circular glass shortcuts + הצג / הזן ארוחה */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          {(entry?.mealTime || slot.timeHint || onUpdateMealTime) && (
                            <button
                              type="button"
                              disabled={isBlockedDay || !onUpdateMealTime}
                              aria-label={`שינוי שעת ${slot.name}`}
                              title={isBlockedDay ? 'יום חסום להזנה' : 'שינוי שעת הארוחה'}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isBlockedDay || !onUpdateMealTime) return;
                                const baseTime = entry?.mealTime || slot.timeHint || '12:00';
                                const timeMatch = baseTime.match(/^(\d{1,2}):(\d{2})$/);
                                setDraftMealTime(
                                  timeMatch
                                    ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}`
                                    : '12:00'
                                );
                                setTimeEditSlot(slot);
                              }}
                              style={{
                                height: 36,
                                padding: '0 10px',
                                borderRadius: 999,
                                border: 'none',
                                background: 'var(--surface-2)',
                                color: 'var(--text)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                fontSize: 12,
                                fontFamily: 'inherit',
                                opacity: isBlockedDay ? 0.5 : 1,
                                cursor: isBlockedDay || !onUpdateMealTime ? 'default' : 'pointer',
                              }}
                            >
                              <Clock size={14} />
                              <span dir="ltr" className="num-mono">
                                {entry?.mealTime || slot.timeHint || 'שעה'}
                              </span>
                            </button>
                          )}

                          <span style={{ flex: 1 }} />

                          {(trainee.mealCardShortcuts ?? DEFAULT_MEAL_CARD_SHORTCUTS)
                            .slice(0, 2)
                            .map((scId) => {
                              const meta = ALL_MEAL_SHORTCUT_OPTIONS.find((o) => o.id === scId);
                              if (!meta) return null;
                              const renderIcon = () => {
                                switch (scId) {
                                  case 'ai-recommend':
                                    return <Lightbulb size={16} />;
                                  case 'saved-meals':
                                    return <Bookmark size={16} />;
                                  case 'ai-photo':
                                    return <Camera size={16} />;
                                  case 'ai-text':
                                    return <Sparkles size={16} />;
                                  case 'barcode':
                                    return <Barcode size={16} />;
                                  case 'favorites':
                                    return <Heart size={16} />;
                                }
                              };
                              return (
                                <GlassButton
                                  key={scId}
                                  label={meta.shortLabel}
                                  title={isBlockedDay ? 'יום חסום להזנה' : meta.description}
                                  size={36}
                                  disabled={isBlockedDay}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openMealDrawer(slot, scId);
                                  }}
                                >
                                  {renderIcon()}
                                </GlassButton>
                              );
                            })}

                          <button
                            type="button"
                            disabled={isBlockedDay}
                            onClick={(e) => {
                              e.stopPropagation();
                              openMealDrawer(slot, hasItems ? 'meal-items' : 'hub');
                            }}
                            style={{
                              height: 36,
                              padding: '0 14px',
                              borderRadius: 999,
                              border: 'none',
                              background: hasItems ? 'var(--surface-2)' : 'var(--btn-primary)',
                              color: hasItems ? 'var(--text)' : 'var(--btn-primary-text)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 5,
                              fontSize: 13,
                              fontWeight: 700,
                              fontFamily: 'inherit',
                              whiteSpace: 'nowrap',
                              opacity: isBlockedDay ? 0.45 : 1,
                              cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                            }}
                          >
                            {!hasItems && <Plus size={14} strokeWidth={2.6} style={{ flexShrink: 0 }} />}
                            <span>{hasItems ? 'הצג' : 'הזן ארוחה'}</span>
                          </button>
                          {mealClipboard.menuButton(slot)}
                        </div>
                      </article>
                    );
                  })}
                  {orphanedLoggedSlots.length > 0 && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: 12,
                        borderRadius: 18,
                        border: '1px dashed var(--line-2, var(--line))',
                        background: 'var(--surface-2)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: 'var(--text-2)',
                        }}
                      >
                        ארוחות מתועדות מתפריט קודם (מחושבות בסך היומי)
                      </div>
                      {orphanedLoggedSlots.map(({ slot, entry }) => {
                        const orphanMacros = sumMacros(
                          (entry.items || []).map((i) => i.macros)
                        );
                        const itemCount = entry.items?.length || 0;
                        return (
                          <div
                            key={slot.id}
                            {...mealClipboard.cardProps(slot)}
                            style={{ ...CARD_PRESS_STYLE, display: 'flex', alignItems: 'center', gap: 6, opacity: mealClipboard.isCutFrom(slot.id) ? 0.55 : 1 }}
                          >
                          <button
                            type="button"
                            disabled={isBlockedDay}
                            onClick={() => openMealDrawer(slot, 'meal-items')}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              textAlign: 'start',
                              padding: '10px 12px',
                              borderRadius: 14,
                              border: '1px solid var(--line)',
                              background: 'var(--surface)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              cursor: isBlockedDay ? 'default' : 'pointer',
                              color: 'var(--text)',
                              fontFamily: 'inherit',
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 700 }}>
                                {slot.name}
                              </div>
                              <div
                                style={{
                                  fontSize: 11.5,
                                  color: 'var(--text-2)',
                                }}
                              >
                                {itemCount} פריטים •{' '}
                                <bdi dir="ltr" className="num-mono">
                                  {Math.round(orphanMacros.calories)}
                                </bdi>{' '}
                                קל׳ •{' '}
                                <bdi dir="ltr" className="num-mono">
                                  {Math.round(orphanMacros.protein)}g
                                </bdi>{' '}
                                ח׳
                              </div>
                            </div>
                            <span
                              style={{
                                fontSize: 11.5,
                                fontWeight: 700,
                                color: 'var(--accent)',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              עריכה / צפייה
                            </span>
                          </button>
                          {mealClipboard.menuButton(slot)}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </motion.div>
        ) : mobileSection === 'metrics' ? (
          /* טאב מדדים: כל מדד בסקשן נפרד ונפתח אך ורק לפי התזמון שהמאמן הגדיר */
          <motion.div
            key="metrics"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
            style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
          >
            {/* סקשן משקל גוף ושקילה (נפרד ונפתח רק בימים שהמאמן הגדיר) */}
            {isWeightScheduled && (
              <section aria-label="שקילה ומשקל גוף" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <h2 style={{ margin: 0, fontSize: 22, fontWeight: 700, lineHeight: 1.2 }}>שקילה ומשקל גוף</h2>
                  <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
                    תדירות מהמאמן: {formatMetricScheduleSummary(getResolvedMetricSchedule(trainee, 'weight'), todayIso)}
                  </span>
                </div>
            <div className="pro-card" style={{ padding: 18, borderRadius: 28 }}>
              {(() => {
                const first = trainee.weightHistory[0]?.weight;
                const delta = first != null ? Math.round((trainee.currentWeight - first) * 10) / 10 : 0;
                const target = trainee.targetWeight;
                return (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
                        {Boolean(target) && (
                          <span style={{ fontSize: 12, fontWeight: 600, padding: '4px 10px', borderRadius: 999, background: 'var(--surface-3)', color: 'var(--text-2)' }}>
                            יעד מאמן: <bdi dir="ltr" className="ltr-num">{target}</bdi> ק״ג
                          </span>
                        )}
                        {trainee.weightHistory.length > 1 && (
                          <span style={{ fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 999, background: 'var(--accent)', color: 'var(--on-accent)' }}>
                            <bdi dir="ltr" className="ltr-num">{delta > 0 ? '+' : delta < 0 ? '−' : ''}{Math.abs(delta)}</bdi> ק״ג מההתחלה
                          </span>
                        )}
                      </div>
                      <div style={{ textAlign: 'start' }}>
                        <div style={{ fontSize: 13, color: 'var(--text-2)' }}>משקל נוכחי</div>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                          <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 44, fontWeight: 700, lineHeight: 1.05 }}>
                            {trainee.currentWeight}
                          </bdi>
                          <span style={{ fontSize: 15, color: 'var(--text-2)' }}>ק״ג</span>
                        </div>
                      </div>
                    </div>
                    <WeightChart
                      history={trainee.weightHistory}
                      target={target || undefined}
                      todayIso={todayIso}
                      selectedDate={selectedDate}
                      onSelectDate={setSelectedDate}
                      canSelectDate={(iso) => isDateActiveForTrainee(iso, trainee, todayIso)}
                    />
                  </>
                );
              })()}

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (isBlockedDay || !isWeightScheduled || weightLockRef.current) return;
                  const num = parseOptionalDecimal(weightInput);
                  if (num === undefined || num < 30 || num > 250) {
                    setWeightFeedback({
                      msg: 'נא להזין משקל תקין בין 30 ל-250 ק״ג',
                      isError: true,
                    });
                    return;
                  }
                  weightLockRef.current = true;
                  setSavingWeight(true);
                  setWeightFeedback(null);
                  try {
                    await onUpdateWeight(trainee.id, selectedDate, num);
                    setWeightFeedback({ msg: `✓ שקילה (${num} ק״ג) נשמרה בהצלחה!` });
                    setTimeout(() => setWeightFeedback(null), 3000);
                  } catch {
                    setWeightFeedback({
                      msg: 'שגיאה בשמירת השקילה – נסה שוב',
                      isError: true,
                    });
                  } finally {
                    weightLockRef.current = false;
                    setSavingWeight(false);
                  }
                }}
                style={{ display: 'flex', gap: 8 }}
              >
                <input
                  type="text"
                  inputMode="decimal"
                  dir="ltr"
                  aria-label="שקילת היום בק״ג"
                  placeholder="שקילת היום (ק״ג)"
                  disabled={savingWeight || isBlockedDay}
                  value={weightInput}
                  onFocus={() => {
                    isWeightFocusedRef.current = true;
                  }}
                  onBlur={() => {
                    isWeightFocusedRef.current = false;
                  }}
                  onChange={(e) => setWeightInput(sanitizeDecimalInput(e.target.value))}
                  className="num-mono"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 52,
                    background: 'transparent',
                    border: '1px solid var(--line-2)',
                    borderRadius: 999,
                    padding: '0 18px',
                    color: 'var(--text)',
                    fontSize: 18,
                    fontWeight: 600,
                    outline: 'none',
                    opacity: isBlockedDay ? 0.5 : 1,
                  }}
                />
                <button
                  type="submit"
                  disabled={savingWeight || isBlockedDay}
                  className="btn-volt"
                  aria-label="תיעוד שקילה"
                  style={{
                    height: 52,
                    padding: '0 22px',
                    fontSize: 16,
                    whiteSpace: 'nowrap',
                    flex: 'none',
                    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                    opacity: isBlockedDay ? 0.45 : 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {savingWeight && <Loader2 size={16} className="spot-spinner" />}
                  <span>{savingWeight ? 'שומר...' : 'תיעוד'}</span>
                </button>
              </form>
              {weightFeedback && (
                <div
                  style={{
                    marginTop: 8,
                    fontSize: 13,
                    fontWeight: 700,
                    color: weightFeedback.isError ? 'var(--danger-text)' : 'var(--ok-text)',
                  }}
                >
                  {weightFeedback.msg}
                </div>
              )}
            </div>
              </section>
            )}

            {/* כרטיס הידרציה / שתיית מים (design: Metrics) */}
            <div className="pro-card" style={{ padding: 18, borderRadius: 28 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 'none' }}>
                  <button
                    type="button"
                    aria-label="הוסף כוס מים"
                    data-haptic="light"
                    disabled={isBlockedDay}
                    title="לחיצה: כוס אחת · לחיצה ארוכה: בחירת כמות במ״ל"
                    onPointerDown={() => {
                      if (isBlockedDay) return;
                      waterLongPressedRef.current = false;
                      clearWaterLongPress();
                      waterLongPressTimerRef.current = setTimeout(() => {
                        waterLongPressedRef.current = true;
                        waterLongPressTimerRef.current = null;
                        setWaterSheetOpen('add');
                      }, 500);
                    }}
                    onPointerUp={clearWaterLongPress}
                    onPointerLeave={clearWaterLongPress}
                    onPointerCancel={clearWaterLongPress}
                    onContextMenu={(e) => e.preventDefault()}
                    onClick={() => {
                      if (waterLongPressedRef.current) {
                        waterLongPressedRef.current = false;
                        return;
                      }
                      if (!isBlockedDay) onUpdateWater(trainee.id, selectedDate, Math.min(50, dailyLog.waterCups + 1));
                    }}
                    className="btn-volt hit-44"
                    style={{ width: 52, height: 52, borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, opacity: isBlockedDay ? 0.45 : 1, userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none', touchAction: 'manipulation' }}
                  >
                    <Plus size={22} />
                  </button>
                  <button
                    type="button"
                    aria-label="הורד כוס מים"
                    data-haptic="light"
                    disabled={isBlockedDay || dailyLog.waterCups <= 0}
                    title="לחיצה: להוריד כוס · לחיצה ארוכה: הורדת כמות במ״ל"
                    onPointerDown={() => {
                      if (isBlockedDay || dailyLog.waterCups <= 0) return;
                      waterLongPressedRef.current = false;
                      clearWaterLongPress();
                      waterLongPressTimerRef.current = setTimeout(() => {
                        waterLongPressedRef.current = true;
                        waterLongPressTimerRef.current = null;
                        setWaterSheetOpen('subtract');
                      }, 500);
                    }}
                    onPointerUp={clearWaterLongPress}
                    onPointerLeave={clearWaterLongPress}
                    onPointerCancel={clearWaterLongPress}
                    onContextMenu={(e) => e.preventDefault()}
                    onClick={() => {
                      if (waterLongPressedRef.current) {
                        waterLongPressedRef.current = false;
                        return;
                      }
                      if (!isBlockedDay) onUpdateWater(trainee.id, selectedDate, Math.max(0, dailyLog.waterCups - 1));
                    }}
                    className="btn-surface hit-44"
                    style={{ width: 52, height: 52, padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: isBlockedDay || dailyLog.waterCups <= 0 ? 0.45 : 1, userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none', touchAction: 'manipulation' }}
                  >
                    <Minus size={22} />
                  </button>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>מאזן נוזלים</div>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
                    <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 40, fontWeight: 700, lineHeight: 1 }}>
                      {Number(dailyLog.waterCups.toFixed(1))}
                    </bdi>
                    <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
                      כוסות · <bdi dir="ltr" className="ltr-num">{cupsToMl(dailyLog.waterCups).toLocaleString()}</bdi> מ״ל
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 4 }} aria-label={`${Number(dailyLog.waterCups.toFixed(1))} מתוך ${dailyLog.waterGoal} כוסות`}>
                    {Array.from({ length: Math.ceil(Math.max(dailyLog.waterGoal, dailyLog.waterCups)) }).map((_, i) => (
                      <span
                        key={i}
                        style={{
                          flex: 1,
                          height: 16,
                          borderRadius: 5,
                          background: 'var(--surface-3)',
                          overflow: 'hidden',
                          display: 'block',
                        }}
                      >
                        <span
                          style={{
                            display: 'block',
                            height: '100%',
                            width: `${Math.max(0, Math.min(1, dailyLog.waterCups - i)) * 100}%`,
                            background: 'var(--accent)',
                          }}
                        />
                      </span>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 8 }}>
                    כל כוס = 250 מ״ל · יעד <bdi dir="ltr" className="ltr-num">{dailyLog.waterGoal}</bdi> כוסות
                  </div>
                </div>
              </div>
            </div>

            {/* סקשן היקפי גוף ומדריך מדידה מונפש (נפרד ונפתח רק בימים שהמאמן הגדיר) */}
            {isMeasurementsScheduled && (
              <section aria-label="מדידת היקפי גוף" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <h2 style={{ margin: 0, fontSize: 22, fontWeight: 700, lineHeight: 1.2 }}>היקפי גוף</h2>
                  <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
                    תדירות מהמאמן: {formatMetricScheduleSummary(getResolvedMetricSchedule(trainee, 'measurements'), todayIso)}
                  </span>
                </div>
            <div className="pro-card" style={{ padding: 18, borderRadius: 28 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 14,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      background: 'var(--surface-2)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Ruler size={18} color="currentColor" />
                  </div>
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 800 }}>
                      מדידת היקפי גוף (חזה, בטן, זרוע, ירך)
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-2)' }}>
                      כולל מדריך מדידה מונפש שלב-אחר-שלב
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isBlockedDay}
                  onClick={() => {
                    if (!isBlockedDay) setMeasurementModalOpen(true);
                  }}
                  className="btn-volt"
                  style={{
                    height: 44,
                    padding: '0 16px',
                    fontSize: 14,
                    whiteSpace: 'nowrap',
                    flex: 'none',
                    opacity: isBlockedDay ? 0.45 : 1,
                    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                  }}
                >
                  {latestMeasurement ? 'עדכן היקפים' : 'הזן היקפים'}
                </button>
              </div>

              {latestMeasurement ? (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, 1fr)',
                    gap: 8,
                  }}
                >
                  {[
                    { label: 'חזה', val: latestMeasurement.chestCm },
                    { label: 'בטן (פופיק)', val: latestMeasurement.waistNavelCm },
                    { label: 'זרוע', val: latestMeasurement.armCm },
                    { label: 'ירך', val: latestMeasurement.thighCm },
                  ].map((item) => (
                    <div
                      key={item.label}
                      style={{
                        background: 'var(--surface-2)',
                        padding: '10px 6px',
                        borderRadius: 18,
                        textAlign: 'center',
                        border: '1px solid var(--line)',
                      }}
                    >
                      <div
                        className="num-mono"
                        style={{
                          fontSize: 16,
                          fontWeight: 800,
                          color: 'var(--accent-volt)',
                        }}
                      >
                        {item.val ? `${item.val}` : '—'}
                      </div>
                      <div
                        style={{ fontSize: 13, color: 'var(--text-2)' }}
                      >
                        {item.label} (ס״מ)
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  style={{
                    fontSize: 13,
                    color: 'var(--text-3)',
                    textAlign: 'center',
                    padding: 10,
                  }}
                >
                  טרם הוזנו היקפים. לחץ על &ldquo;הזן היקפים&rdquo; לפתיחת
                  המדריך המונפש.
                </div>
              )}
            </div>
              </section>
            )}

            {/* צ'ק-אין שבועי + דו"ח סיכום (מוסתר לגמרי ונפתח רק בימים שהמאמן הגדיר) */}
            {isWeeklyCheckInScheduled && (
            <section aria-label="צ׳ק-אין שבועי" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <h2 style={{ margin: 0, fontSize: 22, fontWeight: 700, lineHeight: 1.2 }}>צ׳ק-אין שבועי</h2>
                <span style={{ fontSize: 13, color: 'var(--text-2)' }}>סיכום השבוע · נשלח למאמן</span>
              </div>

              <div
                aria-label="סיכום השבוע"
                style={{
                  background: 'var(--card)',
                  border: '1px solid var(--line)',
                  borderRadius: 26,
                  padding: 16,
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  rowGap: 14,
                  columnGap: 8,
                  boxShadow: 'var(--card-shadow)',
                }}
              >
                {buildWeeklySummary().stats.map((s) => (
                  <div key={s.label} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                    <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 20, fontWeight: 700 }}>
                      {s.value}
                    </bdi>
                    <span style={{ fontSize: 13, color: 'var(--text-2)' }}>{s.label}</span>
                  </div>
                ))}
              </div>

              <div
                aria-label="הרגשה שבועית"
                style={{
                  background: 'var(--card)',
                  border: '1px solid var(--line)',
                  borderRadius: 26,
                  padding: 16,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 16,
                  boxShadow: 'var(--card-shadow)',
                }}
              >
                {[
                  { label: 'רמת אנרגיה באימונים וביום-יום', val: energyLevel, setVal: setEnergyLevel },
                  { label: 'תחושת שובע ונוחות עם התפריט', val: hungerLevel, setVal: setHungerLevel },
                  { label: 'איכות השינה וההתאוששות השבוע', val: sleepQuality, setVal: setSleepQuality },
                ].map((row) => (
                  <div key={row.label} role="radiogroup" aria-label={row.label} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span style={{ fontSize: 14, fontWeight: 500 }}>{row.label}</span>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 6 }}>
                      {[1, 2, 3, 4, 5].map((num) => {
                        const on = row.val === num;
                        return (
                          <button
                            key={num}
                            type="button"
                            role="radio"
                            aria-checked={on}
                            onClick={() => row.setVal(num)}
                            className="num-mono"
                            style={{
                              height: 44,
                              borderRadius: 18,
                              border: `1px solid ${on ? 'var(--sel-border)' : 'var(--line-2)'}`,
                              background: on ? 'var(--sel-bg)' : 'transparent',
                              color: on ? 'var(--sel-text)' : 'var(--text)',
                              fontSize: 16,
                              fontWeight: on ? 700 : 600,
                              cursor: 'pointer',
                              fontFamily: 'inherit',
                            }}
                          >
                            {num}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label htmlFor="ci-note" style={{ fontSize: 13, color: 'var(--text-2)' }}>
                  הערה למאמן
                </label>
                <textarea
                  id="ci-note"
                  rows={2}
                  placeholder="סיכום קצר או שאלה למאמן לקראת השבוע הבא..."
                  value={checkInNote}
                  onChange={(e) => setCheckInNote(e.target.value)}
                  style={{
                    font: 'inherit',
                    fontSize: 16,
                    color: 'var(--text)',
                    background: 'var(--card)',
                    border: '1px solid var(--line-2)',
                    borderRadius: 20,
                    padding: '12px 14px',
                    resize: 'none',
                    outline: 'none',
                  }}
                />
              </div>

              {reportCopiedBanner && (
                <div
                  role="status"
                  style={{ padding: '10px 14px', borderRadius: 16, background: 'var(--surface-2)', fontSize: 13, fontWeight: 600 }}
                >
                  ✓ הדו״ח השבועי הועתק! ניתן להדביק ישירות בוואטסאפ למאמן.
                </div>
              )}
              {reportCopyError && (
                <div
                  role="alert"
                  style={{ padding: '10px 14px', borderRadius: 16, background: 'var(--surface-2)', color: 'var(--danger-text)', fontSize: 13, fontWeight: 600 }}
                >
                  לא ניתן להעתיק ללוח בדפדפן זה – בדוק הרשאות העתקה.
                </div>
              )}
              {checkInSavedBanner && (
                <div role="status" style={{ fontSize: 13, color: 'var(--ok-text)', fontWeight: 700, textAlign: 'center' }}>
                  ✓ הצ׳ק-אין השבועי נשמר ונשלח למאמן!
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <button
                  type="button"
                  disabled={savingCheckIn || isBlockedDay || !isWeeklyCheckInScheduled}
                  onClick={async () => {
                    if (!onSaveWeeklyCheckIn || isBlockedDay || !isWeeklyCheckInScheduled || checkInLockRef.current) return;
                    checkInLockRef.current = true;
                    setSavingCheckIn(true);
                    try {
                      await onSaveWeeklyCheckIn(trainee.id, {
                        id: `chk-${Date.now()}`,
                        date: todayIso,
                        weightKg: trainee.currentWeight,
                        energyLevel,
                        hungerLevel,
                        sleepQuality,
                        note: checkInNote.trim() || undefined,
                      });
                      setCheckInNote('');
                      setCheckInSavedBanner(true);
                      setTimeout(() => setCheckInSavedBanner(false), 3000);
                    } catch {
                      // השגיאה מוצגת למשתמש דרך notifications.show והטיוטה נשמרת
                    } finally {
                      checkInLockRef.current = false;
                      setSavingCheckIn(false);
                    }
                  }}
                  className="btn-volt"
                  style={{ height: 56, fontSize: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, cursor: 'pointer' }}
                >
                  {savingCheckIn ? <Loader2 size={18} className="spot-spinner" /> : <Check size={18} />}
                  <span>{savingCheckIn ? 'שומר צ׳ק-אין...' : 'שמור צ׳ק-אין למאמן'}</span>
                </button>
                <button
                  type="button"
                  className="glass"
                  onClick={async () => {
                    const lines = buildWeeklySummary().report(checkInNote);
                    setReportCopyError(false);
                    try {
                      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                        await navigator.clipboard.writeText(lines);
                      } else if (typeof document !== 'undefined') {
                        const ta = document.createElement('textarea');
                        ta.value = lines;
                        ta.style.position = 'fixed';
                        ta.style.opacity = '0';
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand('copy');
                        document.body.removeChild(ta);
                      } else {
                        throw new Error('Clipboard unavailable');
                      }
                      setReportCopiedBanner(true);
                      setTimeout(() => setReportCopiedBanner(false), 3500);
                    } catch {
                      setReportCopyError(true);
                      setTimeout(() => setReportCopyError(false), 4000);
                    }
                  }}
                  style={{ height: 52, borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, fontSize: 15, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' }}
                >
                  <Share2 size={18} />
                  <span>העתק דו״ח לוואטסאפ</span>
                </button>
              </div>
            </section>
            )}
          </motion.div>
        ) : (
          /* טאב פרופיל: היסטוריית ארוחות, סטטיסטיקות, הגדרות פושים ושינוי שם */
          <motion.div
            key="profile"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.2 }}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <TraineeProfileView
              trainee={trainee}
              focusAgentCard={focusAgentCard}
              onAgentCardFocused={() => setFocusAgentCard(false)}
              onAgentGuideCopied={(version) => void onMarkSingleNotificationRead?.({
                id: `agent-guide:${version}`,
                kind: 'agent_guide',
                title: '',
                body: '',
                timestampIso: '',
                unread: true,
                agentGuideVersion: version,
              })}
              todayIso={todayIso}
              isCoachPreview={isCoachPreview}
              onRenameProfile={
                onRenameProfile ??
                (async () => ({
                  error: 'שינוי שם זמין רק מהחשבון של המתאמן עצמו',
                }))
              }
              onPushPreferencesUpdated={onPushPreferencesUpdated}
              onUpdateMealShortcuts={onUpdateMealShortcuts}
              onOpenOnboarding={() => setEditingOnboarding(true)}
              {...(onLoadDateRange && !isCoachPreview
                ? {
                    olderLogsInfo: olderLogsInfo ? { ...olderLogsInfo, hasOlderLogs: profileHasMoreOlder } : olderLogsInfo,
                    loadingOlderLogs: profileOlderLoading,
                    onLoadOlderLogs: loadOlderForProfile,
                    olderListFrom: profileOlderFrom,
                  }
                : { olderLogsInfo, loadingOlderLogs, onLoadOlderLogs })}
              onOpenMealFromHistory={async (date, mealSlotId) => {
                if (date && !latestTraineeRef.current.logs[date] && onLoadSpecificDate) {
                  await onLoadSpecificDate(date);
                }
                setDrawerReturnTarget({ section: mobileSection, date: selectedDate });
                setMobileSection('journal');
                setSelectedDate(date);
                const [cy, cm] = date.split('-').map(Number);
                if (Number.isFinite(cy) && Number.isFinite(cm)) {
                  setCalendarCursor({ year: cy, month: cm - 1 });
                }
                const { slot: targetSlot } = resolveTraineeMealSlotForEditing(
                  latestTraineeRef.current,
                  mealSlotId,
                  { date }
                );
                setDrawerTargetDayType(null);
                setActiveMealSlot(targetSlot);
                setDrawerTab('meal-items');
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating glass dock: 3 tabs + separate orange add-meal button */}
      <GlassDock
        tabs={[
          { id: 'journal', label: 'יומן', icon: <NotebookText size={22} strokeWidth={1.8} /> },
          { id: 'metrics', label: 'מדדים', icon: <Activity size={22} strokeWidth={1.8} /> },
          { id: 'profile', label: 'פרופיל', icon: <User size={22} strokeWidth={1.8} /> },
        ]}
        active={mobileSection}
        onChange={(id) => setMobileSection(id)}
        action={{
          label: isBlockedDay ? 'יום חסום להזנה' : 'הוספת ארוחה',
          disabled: isBlockedDay,
          onClick: () => {
            if (isBlockedDay) return;
            const slot = pickDefaultMealSlot();
            if (slot) openMealDrawer(slot, 'hub');
          },
        }}
      />

      {/* Journal date picker (bottom sheet with month / year picker) */}
      <CalendarSheet
        opened={calendarModalOpen}
        onClose={() => setCalendarModalOpen(false)}
        cursor={calendarCursor}
        onCursorChange={setCalendarCursor}
        selectedDate={selectedDate}
        todayIso={todayIso}
        onSelectDate={setSelectedDate}
        isDateActive={(iso) => isDateActiveForTrainee(iso, trainee, todayIso)}
        isObservation={(iso) =>
          (trainee.observationDates || []).includes(iso) || Boolean(trainee.logs[iso]?.isObservationDay)
        }
        isBlocked={(iso) => isDayBlockedForTrainee(iso, trainee)}
        hasLog={(iso) => Boolean(trainee.logs[iso] && Object.keys(trainee.logs[iso].meals || {}).length > 0)}
        monthNames={HEBREW_MONTH_NAMES}
        weekdayLetters={HEBREW_WEEKDAY_LETTERS}
        olderLogsInfo={olderLogsInfo}
        loadingOlderLogs={loadingOlderLogs}
        onLoadOlderLogs={onLoadOlderLogs}
        {...(onLoadDateRange && !isCoachPreview
          ? {
              monthLoader: {
                isMonthPending,
                onLoadMonth: (y: number, m: number) => void loadCalendarMonth(y, m),
                state:
                  monthLoad && monthLoad.month === `${calendarCursor.year}-${String(calendarCursor.month + 1).padStart(2, '0')}`
                    ? monthLoad.state
                    : null,
              },
            }
          : {})}
      />

      <WaterAmountSheet
        opened={waterSheetOpen !== null}
        mode={waterSheetOpen ?? 'add'}
        onClose={() => setWaterSheetOpen(null)}
        currentMl={cupsToMl(dailyLog.waterCups)}
        goalMl={dailyLog.waterGoal * WATER_CUP_ML}
        onAddMl={(ml) =>
          onUpdateWater(
            trainee.id,
            selectedDate,
            waterSheetOpen === 'subtract'
              ? Math.max(0, Math.round((dailyLog.waterCups - mlToCups(ml)) * 100) / 100)
              : Math.min(50, Math.round((dailyLog.waterCups + mlToCups(ml)) * 100) / 100)
          )
        }
      />

      {/* מודאל מדידת היקפים מונפש */}
      <Modal
        opened={isMeasurementsScheduled && measurementModalOpen}
        onClose={() => !savingMeasurements && setMeasurementModalOpen(false)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            מדידת היקפי גוף מודרכת (חזה, בטן, זרוע, ירך)
          </span>
        }
        centered
        radius="lg"
        size="lg"
      >
        <BodyMeasurementGuide
          initialValues={latestMeasurement}
          showSaveButtons
          onSkip={() => setMeasurementModalOpen(false)}
          onSave={async (vals) => {
            setSavingMeasurements(true);
            try {
              await onSaveBodyMeasurement(trainee.id, {
                date: todayIso,
                ...vals,
                weightKg: trainee.currentWeight,
              });
              setMeasurementModalOpen(false);
            } catch {
              // השגיאה מוצגת למשתמש והמודאל נשאר פתוח
            } finally {
              setSavingMeasurements(false);
            }
          }}
        />
      </Modal>

      {/* מודאל מד צעדים מלא */}
      <Modal
        opened={stepsModalOpen}
        onClose={() => setStepsModalOpen(false)}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 16 }}>
            <Footprints size={18} />
            <span>מד צעדים יומי</span>
          </span>
        }
        centered
        radius="lg"
        size="md"
        overlayProps={{ backgroundOpacity: 0.72, blur: 4 }}
      >
        <DailyStepsCard
          selectedDate={selectedDate}
          todayIso={todayIso}
          steps={dailyLog.steps ?? 0}
          stepsSource={dailyLog.stepsSource}
          stepsSyncedAt={dailyLog.stepsSyncedAt}
          dailyStepsTarget={(trainee.activityTargets?.dailyStepsTarget) ?? 8000}
          isCoachPreview={isCoachPreview}
          isBlockedDay={isBlockedDay}
          deviceSteps={getDeviceSteps(dailyLog)}
          stepsOverride={dailyLog.stepsOverride}
          coachEditorOverride={getEffectiveStepsOverride(dailyLog)}
          onSetStepsOverride={
            isCoachPreview && onSetStepsOverride
              ? (override) => onSetStepsOverride(trainee.id, selectedDate, override)
              : undefined
          }
          onSyncNativeStepsNow={onSyncNativeStepsNow}
        />
      </Modal>

      <TraineeNotificationsSheet
        opened={notificationsSheetOpen}
        onClose={() => setNotificationsSheetOpen(false)}
        trainee={trainee}
        olderUnreadChatAlerts={olderUnreadChatAlerts}
        isCoachPreview={isCoachPreview}
        onOpenMealChat={async ({
          date,
          mealSlotId,
          dayType,
          focusChat,
          focusCoachEdits,
          highlightMessageId,
          alertId,
        }) => {
          if (alertId && actorRole === 'trainee' && !isCoachPreview) {
            void onMarkCoachMealEditsRead?.({
              mode: 'banner',
              alertId,
              date,
              mealSlotId,
            });
          }
          if (date && !latestTraineeRef.current.logs[date] && onLoadSpecificDate) {
            await onLoadSpecificDate(date);
          }
          setDrawerReturnTarget(null);
          setMobileSection('journal');
          setJournalSubTab('meals');
          const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : selectedDate;
          if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            setSelectedDate(date);
            const [cy, cm] = date.split('-').map(Number);
            if (Number.isFinite(cy) && Number.isFinite(cm)) {
              setCalendarCursor({ year: cy, month: cm - 1 });
            }
          }
          const latestT = latestTraineeRef.current;
          const existingLog = latestT.logs?.[targetDate];
          // The chat opens read-only on a locked day; its day type is never written there (the server refuses it).
          const targetLock = externalDayLock(targetDate);
          if (
            !targetLock.closed &&
            !targetLock.pending &&
            latestT.enableWorkoutRestSplit &&
            dayType &&
            existingLog &&
            countLoggedMealsInDay(existingLog) === 0 &&
            (existingLog.dayType === 'rest' ? 'rest' : 'workout') !== dayType
          ) {
            onUpdateDayType(latestT.id, targetDate, dayType);
          }
          const { slot: targetSlot } = resolveTraineeMealSlotForEditing(
            latestT,
            mealSlotId,
            { date: targetDate, dayType }
          );
          setDrawerTargetDayType(dayType || null);
          setExternalSavedPresetId(null);
          setExternalFocusSavedPresetChat(false);
          setDrawerFocusChat(Boolean(focusChat));
          setDrawerFocusCoachEdits(Boolean(focusCoachEdits ?? !focusChat));
          setDrawerHighlightMsgId(highlightMessageId || null);
          setActiveMealSlot(targetSlot);
          setDrawerTab('meal-items');
        }}
        onOpenSavedPresetChat={({ presetId, focusChat }) => {
          setDrawerReturnTarget(null);
          setMobileSection('journal');
          setJournalSubTab('meals');
          const fallbackSlot =
            latestTraineeRef.current.workoutTemplate?.meals?.[0] ||
            latestTraineeRef.current.restTemplate?.meals?.[0] || {
              id: 'meal-saved',
              name: 'ארוחות שמורות',
              targets: { calories: 0, protein: 0, carbs: 0, fat: 0 },
            };
          setDrawerFocusChat(false);
          setDrawerFocusCoachEdits(false);
          setDrawerHighlightMsgId(null);
          setExternalSavedPresetId(presetId || null);
          setExternalFocusSavedPresetChat(Boolean(focusChat));
          setActiveMealSlot(fallbackSlot);
          setDrawerTab('saved-meals');
        }}
        onOpenSection={async (section, rawDate, focus) => {
          setFocusAgentCard(focus === 'agents');
          // a plan change that starts later opens today: the journal does not show future days
          const date = rawDate && rawDate > todayIso ? todayIso : rawDate;
          if (date && date !== todayIso && !latestTraineeRef.current.logs[date] && onLoadSpecificDate) {
            await onLoadSpecificDate(date);
          }
          setMobileSection(section);
          if (section === 'journal') {
            setJournalSubTab('meals');
          }
          if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
            setSelectedDate(date);
            const [cy, cm] = date.split('-').map(Number);
            if (Number.isFinite(cy) && Number.isFinite(cm)) {
              setCalendarCursor({ year: cy, month: cm - 1 });
            }
          }
        }}
        onMarkAllRead={onMarkAllNotificationsRead}
        onMarkSingleRead={onMarkSingleNotificationRead}
      />

      <Modal
        opened={Boolean(dayTypeSwitchConfirm)}
        onClose={() => setDayTypeSwitchConfirm(null)}
        centered
        size="sm"
        radius="lg"
        zIndex={320}
        title={
          <span style={{ fontWeight: 800, fontSize: 15 }}>
            מעבר ל{dayTypeSwitchConfirm?.nextDayType === 'rest' ? 'יום מנוחה' : 'יום אימון'}
          </span>
        }
      >
        {dayTypeSwitchConfirm && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--text-2)' }}>
              בארוחות הבאות כבר תועד תוכן היום והן אינן מופיעות בתפריט יום ה
              {dayTypeSwitchConfirm.nextDayType === 'rest' ? 'מנוחה' : 'אימון'}:{' '}
              <strong style={{ color: 'var(--text)' }}>
                {dayTypeSwitchConfirm.orphanedSlotNames.join(', ')}
              </strong>
              . הארוחות יישמרו תחת &ldquo;ארוחות מתפריט קודם&rdquo; וימשיכו להיספר בסך היומי. לעבור בכל זאת?
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn-surface"
                onClick={() => setDayTypeSwitchConfirm(null)}
                style={{ flex: 1, height: 42, fontSize: 14, cursor: 'pointer' }}
              >
                ביטול
              </button>
              <button
                type="button"
                className="btn-volt"
                onClick={() => {
                  const next = dayTypeSwitchConfirm.nextDayType;
                  setDayTypeSwitchConfirm(null);
                  onUpdateDayType(trainee.id, selectedDate, next);
                }}
                style={{ flex: 1, height: 42, fontSize: 14, fontWeight: 700, cursor: 'pointer' }}
              >
                עבור לסוג יום זה
              </button>
            </div>
          </div>
        )}
      </Modal>

      {mealClipboard.renderMenu(isBlockedDay)}
      <AddMealDrawer
        opened={Boolean(activeMealSlot)}
        onCompleteMealMove={onCompleteMealMove}
        onAiJobStarted={() => setMobileSection('journal')}
        onClose={() => {
          setActiveMealSlot(null);
          setDrawerTargetDayType(null);
          setDrawerFocusChat(false);
          setDrawerFocusCoachEdits(false);
          setDrawerHighlightMsgId(null);
          setExternalSavedPresetId(null);
          setExternalFocusSavedPresetChat(false);
          if (drawerReturnTarget) {
            setMobileSection(drawerReturnTarget.section);
            setSelectedDate(drawerReturnTarget.date);
            setDrawerReturnTarget(null);
          }
        }}
        mealSlot={activeMealSlot}
        {...(() => {
          const hasLoggedMealsInDay = countLoggedMealsInDay(dailyLog) > 0;
          const currentLogDayType: DayType =
            dailyLog.dayType === 'rest' ? 'rest' : 'workout';
          const effectiveDrawerDayType: DayType =
            planTrainee.enableWorkoutRestSplit &&
            !hasLoggedMealsInDay &&
            drawerTargetDayType
              ? drawerTargetDayType
              : planTrainee.enableWorkoutRestSplit
              ? currentLogDayType
              : 'workout';
          const effectiveDrawerTpl = getActiveTraineeTemplate(
            planTrainee,
            effectiveDrawerDayType
          );
          const effectiveDrawerOrphans = getOrphanedLoggedSlots(
            dailyLog,
            effectiveDrawerTpl,
            trainee
          );
          const base = [...effectiveDrawerTpl.meals];
          const seen = new Set(base.map((m) => m.id));
          for (const o of effectiveDrawerOrphans) {
            if (!seen.has(o.slot.id)) {
              seen.add(o.slot.id);
              base.push(o.slot);
            }
          }
          if (activeMealSlot && !seen.has(activeMealSlot.id)) {
            base.push(activeMealSlot);
          }
          const dayTypeConflictPrompt =
            !drawerReadOnlyReason &&
            trainee.enableWorkoutRestSplit &&
            drawerTargetDayType &&
            hasLoggedMealsInDay &&
            currentLogDayType !== drawerTargetDayType
              ? {
                  currentDayType: currentLogDayType,
                  targetDayType: drawerTargetDayType,
                  onSwitchDayType: () => {
                    onUpdateDayType(trainee.id, selectedDate, drawerTargetDayType);
                    if (activeMealSlot) {
                      const { slot } = resolveTraineeMealSlotForEditing(
                        latestTraineeRef.current,
                        activeMealSlot.id,
                        { date: selectedDate, dayType: drawerTargetDayType }
                      );
                      setActiveMealSlot(slot);
                    }
                  },
                }
              : undefined;
          return {
            mealSlotOptions: base,
            isActiveSlotOrphan: Boolean(
              activeMealSlot &&
                !effectiveDrawerTpl.meals.some((m) => m.id === activeMealSlot.id)
            ),
            dayType: effectiveDrawerDayType,
            dayTypeConflictPrompt,
          };
        })()}
        onChangeMealSlot={(slot) => setActiveMealSlot(slot)}
        readOnlyReason={drawerReadOnlyReason}
        existingEntry={
          activeMealSlot ? dailyLog.meals[activeMealSlot.id] : undefined
        }
        favoriteIds={trainee.favoriteFoodIds}
        onToggleFavorite={(foodId) => onToggleFavorite(trainee.id, foodId)}
        onSaveMeal={(slotId, items, photoDataUrl, photoNote, photoDataUrls, mealTime, aiSuggestedExtras, photoLabels) =>
          onSaveMeal(
            trainee.id,
            selectedDate,
            slotId,
            items,
            photoDataUrl,
            photoNote,
            photoDataUrls,
            mealTime,
            aiSuggestedExtras,
            photoLabels
          )
        }
        initialTab={drawerTab}
        isObservationDay={isObservationDay}
        traineeId={trainee.id}
        traineeName={trainee.name}
        learnedPreferences={trainee.aiLearnedPreferences || []}
        showLearnedPreferences={Boolean(trainee.showLearnedPreferencesInRecommendations)}
        onPreferenceLearned={(prefs) => {
          if (onPreferenceLearned) {
            onPreferenceLearned(trainee.id, prefs);
          }
        }}
        savedMeals={trainee.savedMeals || []}
        customServingTools={trainee.customServingTools || []}
        customFoodUnits={trainee.customFoodUnits || []}
        recentContextChips={trainee.recentContextChips || []}
        groupQuickChips={groupQuickChips}
        globalQuickChips={globalQuickChips}
        traineeLogs={trainee.logs}
        onSavedMealAction={
          onSavedMealAction
            ? (payload) => onSavedMealAction(trainee.id, payload)
            : undefined
        }
        onManageToolsAndUnits={
          onManageToolsAndUnits
            ? (payload) => onManageToolsAndUnits(trainee.id, payload)
            : undefined
        }
        onManageQuickChips={onManageQuickChips}
        actorRole={actorRole}
        isCoachPreview={isCoachPreview}
        recentLabelProducts={trainee.recentLabelProducts || []}
        externalOpenAdjustNonce={externalOpenAdjustNonce}
        externalClarificationJobId={externalClarifyJobId}
        onMarkCoachBadgesRead={(slotId) => {
          if (actorRole === 'trainee' && !isCoachPreview) {
            void onMarkCoachMealEditsRead?.({
              mode: 'badges',
              date: selectedDate,
              mealSlotId: slotId,
            });
          }
        }}
        onRestoreCoachDeletedItem={
          actorRole === 'trainee' && !isCoachPreview && onRestoreCoachDeletedItem
            ? (payload) =>
                onRestoreCoachDeletedItem({
                  date: selectedDate,
                  mealSlotId: payload.mealSlotId,
                  noticeId: payload.noticeId,
                  historyEventId: payload.historyEventId,
                  itemId: payload.itemId,
                })
            : undefined
        }
        onRollbackMealHistory={
          onRollbackMealHistory
            ? (payload) =>
                onRollbackMealHistory({
                  traineeId: trainee.id,
                  date: selectedDate,
                  mealSlotId: payload.mealSlotId,
                  historyEntryId: payload.historyEntryId,
                })
            : undefined
        }
        onRefreshDataFromServer={onRefreshDataFromServer}
        showScraperSources={actorRole === 'admin' && Boolean(showScraperSources)}
        semanticSearchEnabled={Boolean(semanticSearchEnabled)}
        customFoods={customFoods}
        onCustomFoodsUpdated={onCustomFoodsUpdated}
        selectedDate={selectedDate}
        backgroundAiJobs={backgroundAiJobs}
        onStartBackgroundAiAnalysis={onStartBackgroundAiAnalysis}
        onAcknowledgeAiJob={onAcknowledgeAiJob}
        onCancelAiJob={onCancelAiJob}
        currentUserId={currentUserId || trainee.id}
        focusChat={drawerFocusChat}
        focusAiExplanation={drawerAiExplanationFocus}
        focusCoachEdits={drawerFocusCoachEdits}
        highlightMessageId={drawerHighlightMsgId}
        externalSavedPresetId={externalSavedPresetId}
        externalFocusSavedPresetChat={externalFocusSavedPresetChat}
        onSendChatMessage={onSendChatMessage}
        onEditChatMessage={onEditChatMessage}
        onDeleteChatMessage={onDeleteChatMessage}
        onMarkChatRead={onMarkChatRead}
        onSyncActiveChatThread={onSyncActiveChatThread}
      />

      {/* מודאל עדכון שעת הזנת ארוחה */}
      <Modal
        opened={Boolean(timeEditSlot)}
        onClose={() => !savingMealTime && setTimeEditSlot(null)}
        centered
        size="sm"
        radius="lg"
        overlayProps={{ backgroundOpacity: 0.78, blur: 5 }}
        styles={{
          content: { overflow: 'hidden', maxWidth: 'calc(100vw - 24px)' },
          body: { overflow: 'hidden' },
        }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Clock size={15} color="currentColor" />
            <span style={{ fontWeight: 800, fontSize: 14 }}>
              שעת ארוחה — {timeEditSlot?.name}
            </span>
          </div>
        }
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            width: '100%',
            boxSizing: 'border-box',
          }}
        >
          <TimeWheel value={draftMealTime} onChange={setDraftMealTime} />

          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={savingMealTime}
              onClick={() => {
                const now = new Date();
                setDraftMealTime(
                  `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
                );
              }}
              className="glass"
              style={{ height: 44, padding: '0 18px', borderRadius: 999, fontFamily: 'inherit', fontSize: 15, fontWeight: 600, cursor: 'pointer' }}
            >
              עכשיו
            </button>
            {timeEditSlot?.timeHint && (
              <button
                type="button"
                disabled={savingMealTime}
                onClick={() => {
                  const m = timeEditSlot.timeHint!.match(/^(\d{1,2}):(\d{2})$/);
                  setDraftMealTime(m ? `${m[1].padStart(2, '0')}:${m[2]}` : timeEditSlot.timeHint!);
                }}
                className="glass"
                style={{ height: 44, padding: '0 18px', borderRadius: 999, fontFamily: 'inherit', fontSize: 15, fontWeight: 600, cursor: 'pointer' }}
              >
                לפי התפריט · <bdi dir="ltr" className="ltr-num">{timeEditSlot.timeHint}</bdi>
              </button>
            )}
          </div>
          <button
            type="button"
            disabled={savingMealTime || !onUpdateMealTime || isBlockedDay}
            onClick={async () => {
              if (!timeEditSlot || !onUpdateMealTime || isBlockedDay) return;
              setSavingMealTime(true);
              try {
                await onUpdateMealTime(
                  trainee.id,
                  selectedDate,
                  timeEditSlot.id,
                  draftMealTime
                );
                setTimeEditSlot(null);
              } catch {
                // הודעת שגיאה מוצגת דרך התראה ובאנר השמירה
              } finally {
                setSavingMealTime(false);
              }
            }}
            className="btn-volt"
            style={{
              height: 56,
              fontSize: 16,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              cursor: isBlockedDay ? 'not-allowed' : 'pointer',
            }}
          >
            {savingMealTime ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <Check size={14} />
            )}
            <span>שמור שעה</span>
          </button>
        </div>
      </Modal>
    </div>
  );
}
