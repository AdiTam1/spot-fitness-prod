'use client';

import { AdminCatalogVerifiedCard } from './AdminCatalogVerifiedCard';
import { defaultActivityTargets } from '@/lib/activityDefaults';
import { DEFAULT_WORKOUT_TYPES, DEFAULT_WORKOUT_TYPE_IDS, WORKOUT_TYPE_SUGGESTIONS, catalogFor, dedupeWorkoutTypes } from '@/lib/workoutTypes';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { GlassDock } from './ui/GlassDock';
import { SegmentedPill } from './ui/SegmentedPill';
import {
  Modal,
  NativeSelect,
  TextInput,
  Textarea,
  NumberInput,
  Select,
  PasswordInput,
  Checkbox,
  Switch,
  Button,
} from '@mantine/core';
import {
  Users,
  LayoutTemplate,
  Plus,
  Trash2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  MoreHorizontal,
  Check,
  Send,
  Sliders,
  UserPlus,
  ArrowUpLeft,
  ShieldCheck,
  UserCheck,
  PauseCircle,
  PlayCircle,
  KeyRound,
  Copy,
  Share2,
  FolderPlus,
  Crown,
  Layers,
  Brain,
  Loader2,
  AlertTriangle,
  Search,
  MessageCircle,
  MessageSquare,
  Bell,
  BellOff,
  BellRing,
  Globe,
  LayoutGrid,
  Table2,
  CalendarRange,
  Ban,
  Lock,
  LogOut,
  Reply,
  RotateCcw,
  Smartphone,
  Activity,
  Scale,
  Ruler,
  ClipboardCheck,
  ArrowUp,
  ArrowDown,
  BookmarkPlus,
} from 'lucide-react';
import {
  AccountStatus,
  AppReleasePolicy,
  AuthSessionUser,
  CoachDirectoryItem,
  CoachProfile,
  CoachPushSubscriptionSettings,
  CustomFoodItem,
  DayType,
  LoggedFoodItem,
  MealChatMessage,
  MealChatQuotedTarget,
  MealChatTargetKind,
  MealTemplateSlot,
  NutritionTemplate,
  QuickContextChip,
  ScraperSuiteReport,
  TraineeActiveDateRange,
  TraineeActivityTargets,
  TraineeCustomUnit,
  TraineeGroup,
  TraineeMetricSchedule,
  TraineeMetricsScheduleConfig,
  TraineeProfile,
  TraineeServingTool,
  StepsOverride,
  DailyCardioLog,
} from '@/types/nutrition';
import { CalendarSheet } from './journal/CalendarSheet';
import {
  HEBREW_MONTH_NAMES,
  HEBREW_WEEKDAY_LETTERS,
  TraineeMetricScheduleKey,
  computeAgeFromBirthDate,
  formatMetricScheduleSummary,
  getResolvedMetricSchedule,
  isMetricScheduledForDate,
  addDaysIso,
  sanitizeMetricsScheduleConfig,
} from '@/lib/dateUtils';
import { cardioTotalsForLogs, formatKm, getWeeklyCardioMinutesTarget } from '@/lib/cardio';
import { CoachDayActivityEditor } from './CoachDayActivityEditor';
import {
  normalizeHhMmTime,
  parseOptionalDecimal,
  resolveNumericValue,
} from '@/lib/numericInput';
import {
  countUnreadChatMessages,
  getEffectiveMealChat,
  getEffectiveMealChatReadState,
  getMealChatSummary,
  getPresetChatSummary,
} from '@/lib/mealChat';
import { MealChatSection } from './chat/MealChatSection';
import { MealChatComposer } from './chat/MealChatComposer';
import { ImageLightbox } from './ui/ImageLightbox';
import { QuickChipsAdminPanel } from './QuickChipsAdminPanel';
import { CoachSavedMealsPanel, type SavedMealActionFn } from './CoachSavedMealsPanel';
import { CARD_PRESS_STYLE, useMealCardClipboard, type CompleteMealMoveFn, type SaveMealFn } from './useMealCardClipboard';
import { CustomFoodsLibraryPanel } from './CustomFoodsLibraryPanel';
import type { CustomFoodsMutationResult } from './CustomFoodModal';
import {
  CLIENT_WEB_BUILD_ID,
  useSpotUnsavedEditing,
} from '@/lib/webVersionGuard';
import { CoachPushModal } from './CoachPushModal';
import { CoachMealExportModal } from './CoachMealExportModal';
import { CoachAlertSettingsModal } from './CoachAlertSettingsModal';
import { AdminScrapersPanel } from './AdminScrapersPanel';
import { AdminApkUploadPanel } from './AdminApkUploadPanel';
import { AdminAppVersionsAndPushPanel } from './AdminAppVersionsAndPushPanel';
import { AdminMonitoringPanel } from './AdminMonitoringPanel';
import { buildTraineeAiContextLines } from '@/lib/aiTraineeContext';
import { displayAmountLabel, hasCompositeComponents, isAiInvolvedItem } from '@/lib/compositeDishes';
import { aiValuesLabel, itemStateSummary } from '@/lib/prepState';
import {
  collectDayConsumedItems,
  computeNutritionTemplateConflictHash,
  computeTraineePlanConflictHash,
  countLoggedMealsInDay,
  formatRecommendedOptionsText,
  getActiveTraineeTemplate,
  getMacroCalorieDeviation,
  getOrphanedLoggedSlots,
  isTraineePlanLikelyCustomized,
  moveMealSlotInList,
  normalizedTemplateBodySignature,
  parseRecommendedOptionsText,
} from '@/lib/mealSlots';
import {
  israelTodayKey,
  livePlanStartDate,
  normalizeTargetEffectiveFrom,
  shiftDateKey,
  traineePlanForDate,
  TARGET_EFFECTIVE_MAX_FUTURE_DAYS,
  TARGET_EFFECTIVE_MAX_PAST_DAYS,
  type TargetEffectiveFrom,
} from '@/lib/targetHistory';
import {
  DEFAULT_TEMPLATES,
  getTodayIso,
  sumMacros,
} from '@/data/israeliFoodCatalog';

interface CoachDashboardViewProps {
  currentUser: AuthSessionUser;
  trainees: TraineeProfile[];
  templates: NutritionTemplate[];
  groups: TraineeGroup[];
  coaches: CoachProfile[];
  coachDirectory: CoachDirectoryItem[];
  coachInviteCode: string;
  onUpdateCoachInviteCode: (newCode: string) => Promise<{ error?: string }> | void;
  onSaveTemplate: (
    template: NutritionTemplate,
    opts?: {
      expectedUpdatedAt?: string;
      expectedBaseHash?: string;
      forceOverwrite?: boolean;
      syncLinkedTrainees?: boolean;
    }
  ) => Promise<{
    error?: string;
    template?: NutritionTemplate;
    syncedCount?: number;
    conflict?: boolean;
    conflictCode?: string;
    latestTemplate?: NutritionTemplate;
  }> | void;
  onDeleteTemplate: (templateId: string) => Promise<{ error?: string }> | void;
  onAssignTemplateToTrainee: (
    traineeId: string,
    dayType: DayType,
    template: NutritionTemplate,
    opts?: {
      applyTemplateTolerance?: boolean;
      enableSplitIfRest?: boolean;
      markAsLibraryAssign?: boolean;
    }
  ) => Promise<{ error?: string }> | void;
  onUpdateTraineePlan: (
    traineeId: string,
    dayType: DayType,
    updatedTemplate: NutritionTemplate,
    tolerancePercent: number,
    opts?: {
      enableWorkoutRestSplit?: boolean;
      syncUnifiedRest?: boolean;
      expectedBaseHash?: string;
      forceOverwrite?: boolean;
      effectiveFrom?: TargetEffectiveFrom;
    }
  ) => Promise<{
    error?: string;
    template?: NutritionTemplate;
    tolerancePercent?: number;
    conflict?: boolean;
    latestPlan?: {
      template: NutritionTemplate;
      tolerancePercent: number;
      enableWorkoutRestSplit: boolean;
    };
  }> | void;
  onAddCoachFeedback: (
    traineeId: string,
    date: string,
    mealSlotId: string,
    feedback: string
  ) => Promise<{ error?: string }> | void;
  onAddTrainee: (data: {
    name: string;
    email: string;
    password: string;
    phone: string;
    goal: string;
    templateId: string;
    primaryCoachId?: string;
    groupId?: string;
  }) => Promise<{ error?: string; temporaryPassword?: string }> | void;
  onUpdateTraineeStatus: (
    traineeId: string,
    status: AccountStatus,
    primaryCoachId?: string
  ) => Promise<{ error?: string }> | void;
  onUpdateTraineeCredentials: (
    traineeId: string,
    email: string,
    password: string
  ) => Promise<{ error?: string }> | void;
  onUpdateTraineeSharing: (
    traineeId: string,
    primaryCoachId: string,
    sharedCoachIds: string[]
  ) => Promise<{ error?: string }> | void;
  onUpdateTraineeGroup: (traineeId: string, groupId?: string) => Promise<{ error?: string }> | void;
  onCreateGroup: (name: string, color: string) => Promise<{ error?: string }> | void;
  onDeleteGroup: (groupId: string) => Promise<{ error?: string }> | void;
  onBulkGroupAssignTemplate: (
    groupId: string,
    templateId: string,
    dayType: DayType,
    opts?: {
      enableSplitIfRest?: boolean;
      applyTemplateTolerance?: boolean;
      skipCustomized?: boolean;
    }
  ) => Promise<{ error?: string; updatedCount?: number; skippedCount?: number }> | void;
  onBulkGroupShareCoach: (groupId: string, targetCoachId: string) => Promise<{ error?: string }> | void;
  onManageObservationDays: (
    traineeId: string,
    payload: {
      toggleDate?: string;
      addFutureDays?: number;
      clearAll?: boolean;
      toggleBlockedDate?: string;
      addBlockedFutureDays?: number;
      clearBlockedAll?: boolean;
      setDayStatus?: { dates: string[]; status: 'observation' | 'blocked' | 'regular' };
      restrictToObservationDaysWhenTodayIsObservation?: boolean;
      countObservationInStats?: boolean;
      activeDateRange?: TraineeActiveDateRange;
      metricsSchedule?: TraineeMetricsScheduleConfig;
    }
  ) => Promise<{ error?: string }> | void;
  onUpdateDayType?: (
    traineeId: string,
    date: string,
    dayType: DayType
  ) => Promise<{ error?: string } | void> | void;
  onUpdateActivityTargets: (
    traineeId: string,
    activityTargets: TraineeActivityTargets
  ) => Promise<{ error?: string }> | void;
  /** Replace a day's walk / run sessions (any date; merged on the server with changes made elsewhere). */
  onSetCardioLog?: (
    traineeId: string,
    date: string,
    cardioLog: DailyCardioLog
  ) => Promise<{ error?: string }>;
  /** Set (or clear with null) a trainee's step override for one day. */
  onSetStepsOverride?: (
    traineeId: string,
    date: string,
    override: Pick<StepsOverride, 'mode' | 'value'> | null
  ) => Promise<{ error?: string }>;
  onUpdateAiNotesAndSplit?: (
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
  ) => Promise<{ error?: string }> | void;
  onOpenCoachOnboarding?: () => void;
  onDeleteTrainee: (traineeId: string) => Promise<{ error?: string }> | void;
  onForceLogoutTrainee?: (traineeId: string) => Promise<{ error?: string }> | void;
  onResetTraineeOnboarding?: (traineeId: string) => Promise<{ error?: string }> | void;
  onCreateCoach: (data: {
    name: string;
    email: string;
    password: string;
    phone: string;
    inviteCode: string;
  }) => Promise<{ error?: string; temporaryPassword?: string }>;
  onUpdateCoachStatus: (coachId: string, status: 'active' | 'paused') => Promise<{ error?: string }> | void;
  onForceLogoutCoach?: (coachId: string) => Promise<{ error?: string }> | void;
  onUpdateCoachCredentials: (
    coachId: string,
    email: string,
    password: string,
    inviteCode: string
  ) => Promise<{ error?: string }> | void;
  onDeleteCoach: (coachId: string) => Promise<{ error?: string }> | void;
  appReleasePolicy?: AppReleasePolicy;
  adminShowScraperSources?: boolean;
  onAdminShowScraperSourcesChange?: (next: boolean) => void;
  adminSemanticSearchEnabled?: boolean;
  onAdminSemanticSearchEnabledChange?: (next: boolean) => void;
  onUpdateAppPolicy?: (policy: AppReleasePolicy) => Promise<{ error?: string }> | void;
  onApkReleasePublished?: (policy: AppReleasePolicy) => void;
  onPreviewTraineeMobile: (traineeId: string) => void;
  /** Resolves to false when the trainee's full diary could not be loaded. */
  onInspectTraineeDetails?: (traineeId: string) => Promise<boolean | void> | boolean | void;
  globalQuickChips?: QuickContextChip[];
  myCoachCustomFoods?: CustomFoodItem[];
  globalCustomFoods?: CustomFoodItem[];
  onCustomFoodsUpdated?: (res: CustomFoodsMutationResult) => void;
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
  onSavedMealAction?: SavedMealActionFn;
  onSaveMeal?: SaveMealFn;
  onCompleteMealMove?: CompleteMealMoveFn;
  onReplySavedMeal?: (
    traineeId: string,
    payload: { presetId: string; reply: string; promoteToSlotId?: string }
  ) => Promise<{ error?: string }>;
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
  onRefreshData?: () => Promise<void> | void;
  coachPushSettings?: CoachPushSubscriptionSettings | null;
  onCoachPushSettingsUpdated?: (next: CoachPushSubscriptionSettings) => void;
  externalInspectTraineeRequest?: {
    traineeId: string;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    focusChat?: boolean;
    nonce: number;
  } | null;
  externalOpenCoachAlertsNonce?: number;
}

const GROUP_COLOR_SWATCHES = [
  { label: 'ספוט כתום', value: '#d67d09' },
  { label: 'כחול חלבון', value: '#38bdf8' },
  { label: 'ורוד פחמימה', value: '#ff5e7e' },
  { label: 'כתום שומן', value: '#ff8c1a' },
  { label: 'ירוק אמרלד', value: '#22c55e' },
  { label: 'סגול פרימיום', value: '#a855f7' },
];

const WORKOUT_TYPE_PRESETS = WORKOUT_TYPE_SUGGESTIONS;

interface CoachInboxItem {
  key: string;
  traineeId: string;
  traineeName: string;
  traineeAvatar: string;
  targetKind: MealChatTargetKind;
  date?: string;
  mealSlotId?: string;
  presetId?: string;
  targetLabel: string;
  unreadCount: number;
  totalCount: number;
  lastSenderName?: string;
  lastSenderRole?: string;
  lastPreview?: string;
  lastAt: string;
}

export function CoachDashboardView({
  currentUser,
  trainees,
  templates,
  groups,
  coaches,
  coachDirectory,
  coachInviteCode,
  onUpdateCoachInviteCode,
  onSaveTemplate,
  onDeleteTemplate,
  onAssignTemplateToTrainee,
  onUpdateTraineePlan,
  onAddCoachFeedback,
  onAddTrainee,
  onUpdateTraineeStatus,
  onUpdateTraineeCredentials,
  onUpdateTraineeSharing,
  onUpdateTraineeGroup,
  onCreateGroup,
  onDeleteGroup,
  onBulkGroupAssignTemplate,
  onBulkGroupShareCoach,
  onManageObservationDays,
  onUpdateDayType,
  onUpdateActivityTargets,
  onSetStepsOverride,
  onSetCardioLog,
  onUpdateAiNotesAndSplit,
  onOpenCoachOnboarding,
  onDeleteTrainee,
  onForceLogoutTrainee,
  onResetTraineeOnboarding,
  onCreateCoach,
  onUpdateCoachStatus,
  onForceLogoutCoach,
  onUpdateCoachCredentials,
  onDeleteCoach,
  appReleasePolicy,
  adminShowScraperSources,
  onAdminShowScraperSourcesChange,
  adminSemanticSearchEnabled,
  onAdminSemanticSearchEnabledChange,
  onUpdateAppPolicy,
  onApkReleasePublished,
  onPreviewTraineeMobile,
  onInspectTraineeDetails,
  globalQuickChips = [],
  myCoachCustomFoods = [],
  globalCustomFoods = [],
  onCustomFoodsUpdated,
  onManageToolsAndUnits,
  onManageQuickChips,
  onReplySavedMeal,
  onSavedMealAction,
  onSaveMeal,
  onCompleteMealMove,
  onSendChatMessage,
  onEditChatMessage,
  onDeleteChatMessage,
  onMarkChatRead,
  onSyncActiveChatThread,
  onRefreshData,
  coachPushSettings = null,
  onCoachPushSettingsUpdated,
  externalInspectTraineeRequest,
  externalOpenCoachAlertsNonce = 0,
}: CoachDashboardViewProps) {
  const today = getTodayIso();
  const isSuperAdmin = currentUser.role === 'admin';

  // Zero-FOT inbox built directly from roster chatSummary + hydrated logs/savedMeals
  const { coachInboxItems, unreadCountByTraineeId, totalUnreadMessages } = useMemo(() => {
    const items: CoachInboxItem[] = [];
    const byTrainee: Record<string, number> = {};
    let totalUnread = 0;

    for (const tr of trainees) {
      let trUnread = 0;
      const allSlots = [
        ...(tr.workoutTemplate?.meals || []),
        ...(tr.restTemplate?.meals || []),
      ];
      for (const [dKey, dayLog] of Object.entries(tr.logs || {})) {
        for (const [slotId, meal] of Object.entries(dayLog?.meals || {})) {
          if (!meal) continue;
          const summary = getMealChatSummary(meal, { date: dKey, trainee: tr });
          if (!summary || summary.count <= 0) continue;
          const unread = summary.unreadForCoach || 0;
          trUnread += unread;
          const slotName =
            allSlots.find((s) => s.id === slotId)?.name || 'ארוחה';
          items.push({
            key: `meal:${tr.id}:${dKey}:${slotId}`,
            traineeId: tr.id,
            traineeName: tr.name,
            traineeAvatar: tr.avatar,
            targetKind: 'logged_meal',
            date: dKey,
            mealSlotId: slotId,
            targetLabel: `${slotName} · ${dKey}`,
            unreadCount: unread,
            totalCount: summary.count,
            lastSenderName: summary.lastSenderName,
            lastSenderRole: summary.lastSenderRole,
            lastPreview: summary.lastPreview,
            lastAt: summary.lastAt || `${dKey}T12:00:00.000Z`,
          });
        }
      }
      for (const preset of tr.savedMeals || []) {
        const summary = getPresetChatSummary(preset);
        if (!summary || summary.count <= 0) continue;
        const unread = summary.unreadForCoach || 0;
        trUnread += unread;
        items.push({
          key: `preset:${tr.id}:${preset.id}`,
          traineeId: tr.id,
          traineeName: tr.name,
          traineeAvatar: tr.avatar,
          targetKind: 'saved_preset',
          presetId: preset.id,
          targetLabel: `מנה שמורה: ${preset.title}`,
          unreadCount: unread,
          totalCount: summary.count,
          lastSenderName: summary.lastSenderName,
          lastSenderRole: summary.lastSenderRole,
          lastPreview: summary.lastPreview,
          lastAt: summary.lastAt || preset.updatedAt || '',
        });
      }
      if (trUnread > 0) {
        byTrainee[tr.id] = trUnread;
        totalUnread += trUnread;
      }
    }

    items.sort((a, b) => {
      if ((b.unreadCount > 0 ? 1 : 0) !== (a.unreadCount > 0 ? 1 : 0)) {
        return b.unreadCount > 0 ? 1 : -1;
      }
      if (b.unreadCount !== a.unreadCount) return b.unreadCount - a.unreadCount;
      return (b.lastAt || '').localeCompare(a.lastAt || '');
    });

    return {
      coachInboxItems: items,
      unreadCountByTraineeId: byTrainee,
      totalUnreadMessages: totalUnread,
    };
  }, [trainees]);
  const totalPendingMealQuestions = totalUnreadMessages;

  const [activeSection, setActiveSection] = useState<
    'roster' | 'templates' | 'inspector' | 'users' | 'coaches' | 'scrapers' | 'monitoring'
  >('roster');
  const [mealExportOpen, setMealExportOpen] = useState(false);
  const [dayActivityOpen, setDayActivityOpen] = useState(false);
  const [monitoringTabRequest, setMonitoringTabRequest] = useState<{
    tab: 'diagnostics' | 'ai';
    nonce: number;
  } | null>(null);
  const [healthPulseAlert, setHealthPulseAlert] = useState<{
    dbErrors24h: number;
    slowData24h: number;
    heavyPayload24h: number;
    maxPayloadKB24h: number;
  } | null>(null);
  const [healthAlertDismissed, setHealthAlertDismissed] = useState<boolean>(false);
  const [expandedCoachDishIds, setExpandedCoachDishIds] = useState<Record<string, boolean>>({});

  const [scraperReport, setScraperReport] = useState<ScraperSuiteReport | null>(
    null
  );
  const [scraperLoading, setScraperLoading] = useState<boolean>(false);
  const [embeddingConfigured, setEmbeddingConfigured] = useState<boolean>(true);

  useEffect(() => {
    if (!isSuperAdmin) return;
    let cancelled = false;
    setScraperLoading(true);
    fetch('/api/admin/scrapers?autoCheck=1', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (typeof data?.showScraperSourcesToAdmin === 'boolean') {
          onAdminShowScraperSourcesChange?.(data.showScraperSourcesToAdmin);
        }
        if (typeof data?.semanticSearchEnabled === 'boolean') {
          onAdminSemanticSearchEnabledChange?.(data.semanticSearchEnabled);
        }
        if (typeof data?.embeddingConfigured === 'boolean') {
          setEmbeddingConfigured(data.embeddingConfigured);
        }
        if (data?.report) {
          setScraperReport(data.report as ScraperSuiteReport);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setScraperLoading(false);
      });

    fetch('/api/admin/monitoring?healthPulse=1', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.alerts) return;
        const a = data.alerts as {
          dbErrors24h?: number;
          slowData24h?: number;
          heavyPayload24h?: number;
          maxPayloadKB24h?: number;
        };
        const dbErr = Number(a.dbErrors24h) || 0;
        const slow = Number(a.slowData24h) || 0;
        const heavy = Number(a.heavyPayload24h) || 0;
        if (dbErr > 0 || slow > 0 || heavy > 0) {
          setHealthPulseAlert({
            dbErrors24h: dbErr,
            slowData24h: slow,
            heavyPayload24h: heavy,
            maxPayloadKB24h: Number(a.maxPayloadKB24h) || 0,
          });
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [isSuperAdmin]);

  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string>('all');
  const [selectedCoachFilter, setSelectedCoachFilter] = useState<string>('all');
  const [rosterSearchQuery, setRosterSearchQuery] = useState<string>('');

  const [selectedTraineeId, setSelectedTraineeId] = useState<string>(
    trainees[0]?.id || ''
  );
  const [coachAlertsModalOpen, setCoachAlertsModalOpen] = useState(false);

  const [policyBlockedUpTo, setPolicyBlockedUpTo] = useState<number | string>(
    appReleasePolicy?.androidBlockedUpToVersionCode ?? 0
  );
  const [policyLatestCode, setPolicyLatestCode] = useState<string>(
    appReleasePolicy?.androidLatestVersionCode
      ? String(appReleasePolicy.androidLatestVersionCode)
      : ''
  );
  const [policyLatestName, setPolicyLatestName] = useState<string>(
    appReleasePolicy?.androidLatestVersionName || ''
  );
  const [policyApkUrl, setPolicyApkUrl] = useState<string>(
    appReleasePolicy?.androidApkDownloadUrl || ''
  );
  const [policyReleaseNotes, setPolicyReleaseNotes] = useState<string>(
    appReleasePolicy?.androidReleaseNotes || ''
  );
  const [releaseRefreshNonce, setReleaseRefreshNonce] = useState(0);

  useEffect(() => {
    if (!appReleasePolicy) return;
    setPolicyBlockedUpTo(appReleasePolicy.androidBlockedUpToVersionCode ?? 0);
    setPolicyLatestCode(
      appReleasePolicy.androidLatestVersionCode
        ? String(appReleasePolicy.androidLatestVersionCode)
        : ''
    );
    setPolicyLatestName(appReleasePolicy.androidLatestVersionName || '');
    setPolicyApkUrl(appReleasePolicy.androidApkDownloadUrl || '');
    setPolicyReleaseNotes(appReleasePolicy.androidReleaseNotes || '');
  }, [appReleasePolicy]);

  const formatLiveActivityBadge = (lastSeenAt?: string) => {
    if (!lastSeenAt) return null;
    const ts = Date.parse(lastSeenAt);
    if (!Number.isFinite(ts)) return null;
    const diffMs = Date.now() - ts;
    if (diffMs < 75_000) {
      return { label: 'מחובר כעת', isOnline: true };
    }
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 60) return { label: `נראה לפני ${mins} דק׳`, isOnline: false };
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return { label: `נראה לפני ${hrs} שע׳`, isOnline: false };
    const days = Math.floor(hrs / 24);
    return { label: `נראה לפני ${days} ימים`, isOnline: false };
  };

  const [inboxExpanded, setInboxExpanded] = useState(true);
  const [inboxUnreadOnly, setInboxUnreadOnly] = useState(false);
  const [coachJournalDate, setCoachJournalDate] = useState<string>(today);
  const [focusedPresetChat, setFocusedPresetChat] = useState<{
    traineeId: string;
    presetId: string;
    nonce: number;
  } | null>(null);
  const [coachMealChatTarget, setCoachMealChatTarget] = useState<{
    traineeId: string;
    date: string;
    mealSlotId: string;
  } | null>(null);
  const [coachChatQuotedTargets, setCoachChatQuotedTargets] = useState<MealChatQuotedTarget[]>([]);
  const [coachChatReplyTo, setCoachChatReplyTo] = useState<MealChatMessage | null>(null);
  const [coachChatEditing, setCoachChatEditing] = useState<MealChatMessage | null>(null);
  const [coachChatFocusNonce, setCoachChatFocusNonce] = useState(0);
  const [coachHighlightedItemId, setCoachHighlightedItemId] = useState<string | null>(null);
  const [coachChatLightboxImages, setCoachChatLightboxImages] = useState<string[]>([]);
  const [coachChatLightboxIdx, setCoachChatLightboxIdx] = useState<number | null>(null);
  const [mutingChatTraineeId, setMutingChatTraineeId] = useState<string | null>(null);

  const coachMealSyncStampRef = useRef<string | undefined>(undefined);
  const coachMealLastActivityRef = useRef<number>(Date.now());
  const coachMealLastMarkedSigRef = useRef<string>('');

  const [inspTab, setInspTab] = useState<'data' | 'plan' | 'journal'>('data');

  useEffect(() => {
    if (!externalInspectTraineeRequest?.traineeId) return;
    setSelectedTraineeId(externalInspectTraineeRequest.traineeId);
    setActiveSection('inspector');
    void onInspectTraineeDetails?.(externalInspectTraineeRequest.traineeId);
    if (externalInspectTraineeRequest.presetId) {
      setInspTab('data');
      setCoachMealChatTarget(null);
      setFocusedPresetChat({
        traineeId: externalInspectTraineeRequest.traineeId,
        presetId: externalInspectTraineeRequest.presetId,
        nonce: externalInspectTraineeRequest.nonce,
      });
    } else if (
      externalInspectTraineeRequest.date ||
      externalInspectTraineeRequest.mealSlotId
    ) {
      const targetDate = externalInspectTraineeRequest.date || today;
      setInspTab('journal');
      setCoachJournalDate(targetDate);
      if (externalInspectTraineeRequest.mealSlotId && externalInspectTraineeRequest.focusChat) {
        setCoachMealChatTarget({
          traineeId: externalInspectTraineeRequest.traineeId,
          date: targetDate,
          mealSlotId: externalInspectTraineeRequest.mealSlotId,
        });
        setCoachChatFocusNonce((n) => n + 1);
      }
    }
  }, [externalInspectTraineeRequest, onInspectTraineeDetails, today]);

  useEffect(() => {
    if (externalOpenCoachAlertsNonce > 0) {
      setCoachAlertsModalOpen(true);
    }
  }, [externalOpenCoachAlertsNonce]);

  const followedTraineesCount = coachPushSettings
    ? trainees.filter(
        (t) =>
          (coachPushSettings.traineeIds || []).includes(t.id) ||
          Boolean(
            t.groupId && (coachPushSettings.groupIds || []).includes(t.groupId)
          )
      ).length
    : 0;
  const coachAlertsDeviceReady = Boolean(
    coachPushSettings?.enabled !== false &&
      ((coachPushSettings?.webPushSubscriptions?.length || 0) +
        (coachPushSettings?.fcmTokens?.length || 0) >
        0) &&
      followedTraineesCount > 0
  );

  // ניהול טמפלייטים
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    templates[0]?.id || DEFAULT_TEMPLATES[0].id
  );
  const currentTemplate =
    templates.find((t) => t.id === selectedTemplateId) ||
    templates[0] ||
    DEFAULT_TEMPLATES[0];
  const [editableTemplate, setEditableTemplate] = useState<NutritionTemplate>(
    () => JSON.parse(JSON.stringify(currentTemplate))
  );
  const [tplBaseVersion, setTplBaseVersion] = useState<{
    id: string;
    updatedAt?: string;
    baseHash: string;
  }>(() => ({
    id: currentTemplate.id,
    updatedAt: currentTemplate.updatedAt,
    baseHash: computeNutritionTemplateConflictHash(currentTemplate),
  }));
  const [tplConflictModal, setTplConflictModal] = useState<{
    pendingTemplate: NutritionTemplate;
    latestTemplate?: NutritionTemplate;
    errorMessage: string;
    isDeleted?: boolean;
    syncLinkedTrainees?: boolean;
  } | null>(null);
  const [syncLinkedOnSave, setSyncLinkedOnSave] = useState(false);
  const [singleAssignConfirmModal, setSingleAssignConfirmModal] = useState<{
    traineeId: string;
    traineeName: string;
    dayType: DayType;
    flushedTemplate: NutritionTemplate;
    serverSavedTemplate: NutritionTemplate;
    dirtyBeforeFlush: boolean;
    isTargetCustomized: boolean;
    applyTemplateTolerance: boolean;
    enableSplitIfRest: boolean;
    canSaveToLibrary: boolean;
  } | null>(null);
  const [assignTraineeId, setAssignTraineeId] = useState<string>(
    trainees[0]?.id || ''
  );
  const [assignDayType, setAssignDayType] = useState<DayType>('workout');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const selectedTrainee: TraineeProfile | undefined =
    trainees.find((t) => t.id === selectedTraineeId) || trainees[0];
  const mealClipboard = useMealCardClipboard({ trainee: selectedTrainee, date: coachJournalDate, onSaveMeal, onCompleteMealMove });

  useEffect(() => {
    if (activeSection !== 'inspector' || !selectedTrainee?.id) return;
    onInspectTraineeDetails?.(selectedTrainee.id);
  }, [activeSection, selectedTrainee?.id, onInspectTraineeDetails]);

  useEffect(() => {
    setCoachChatQuotedTargets([]);
    setCoachChatReplyTo(null);
    setCoachChatEditing(null);
    coachMealSyncStampRef.current = undefined;
  }, [coachMealChatTarget?.traineeId, coachMealChatTarget?.date, coachMealChatTarget?.mealSlotId]);

  const coachModalTrainee = coachMealChatTarget
    ? trainees.find((t) => t.id === coachMealChatTarget.traineeId) || null
    : null;
  const coachModalEntry =
    coachModalTrainee && coachMealChatTarget
      ? coachModalTrainee.logs?.[coachMealChatTarget.date]?.meals?.[
          coachMealChatTarget.mealSlotId
        ]
      : undefined;
  const coachModalMessages = useMemo(
    () =>
      coachMealChatTarget && coachModalTrainee
        ? getEffectiveMealChat(coachModalEntry, {
            date: coachMealChatTarget.date,
            trainee: coachModalTrainee,
          })
        : [],
    [coachMealChatTarget, coachModalTrainee, coachModalEntry]
  );
  const coachModalReadState = useMemo(
    () =>
      coachMealChatTarget
        ? getEffectiveMealChatReadState(coachModalEntry, coachModalMessages)
        : undefined,
    [coachMealChatTarget, coachModalEntry, coachModalMessages]
  );
  const coachModalUnreadCount = useMemo(
    () =>
      countUnreadChatMessages(
        coachModalMessages,
        coachModalReadState,
        currentUser.role === 'admin' ? 'admin' : 'coach'
      ),
    [coachModalMessages, coachModalReadState, currentUser.role]
  );

  // Mark chat read when opening the Coach Meal Chat modal
  useEffect(() => {
    if (
      !coachMealChatTarget ||
      !onMarkChatRead ||
      coachModalUnreadCount <= 0
    ) {
      return;
    }
    const latestId = coachModalMessages[coachModalMessages.length - 1]?.id || 'empty';
    const sig = `${coachMealChatTarget.traineeId}:${coachMealChatTarget.date}:${coachMealChatTarget.mealSlotId}:${latestId}`;
    if (coachMealLastMarkedSigRef.current === sig) return;
    coachMealLastMarkedSigRef.current = sig;
    void onMarkChatRead({
      traineeId: coachMealChatTarget.traineeId,
      targetKind: 'logged_meal',
      date: coachMealChatTarget.date,
      mealSlotId: coachMealChatTarget.mealSlotId,
    });
  }, [coachMealChatTarget, coachModalMessages, coachModalUnreadCount, onMarkChatRead]);

  // 8-second ?since= Active-Chat Poll ONLY while Coach Meal Chat modal is open
  useEffect(() => {
    if (!coachMealChatTarget || !onSyncActiveChatThread) return;
    coachMealLastActivityRef.current = Date.now();
    const bump = () => {
      coachMealLastActivityRef.current = Date.now();
    };
    window.addEventListener('pointerdown', bump, { passive: true });
    window.addEventListener('keydown', bump, { passive: true });

    let cancelled = false;
    const runSync = async () => {
      if (cancelled || document.visibilityState !== 'visible' || !window.navigator.onLine) {
        return;
      }
      if (Date.now() - coachMealLastActivityRef.current > 180_000) return;
      const res = await onSyncActiveChatThread({
        traineeId: coachMealChatTarget.traineeId,
        targetKind: 'logged_meal',
        date: coachMealChatTarget.date,
        mealSlotId: coachMealChatTarget.mealSlotId,
        since: coachMealSyncStampRef.current,
      });
      if (!cancelled && res?.chatSyncStamp) {
        coachMealSyncStampRef.current = res.chatSyncStamp;
      }
    };

    void runSync();
    const timer = setInterval(() => {
      void runSync();
    }, 8000);

    return () => {
      cancelled = true;
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      clearInterval(timer);
    };
  }, [coachMealChatTarget, onSyncActiveChatThread]);

  const handleToggleMuteChatTrainee = async (traineeId: string, currentlyMuted: boolean) => {
    if (mutingChatTraineeId) return;
    setMutingChatTraineeId(traineeId);
    try {
      const res = await fetch('/api/push/coach-alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'toggle-mute-chat-trainee',
          traineeId,
          muted: !currentlyMuted,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        coachPushSettings?: CoachPushSubscriptionSettings;
      } | null;
      if (!res.ok || !json?.coachPushSettings) {
        showToast(json?.error || 'עדכון השתקת התראות צ׳אט נכשל', true);
        return;
      }
      onCoachPushSettingsUpdated?.(json.coachPushSettings);
      showToast(
        !currentlyMuted
          ? 'התראות צ׳אט ממתאמן זה הושתקו'
          : 'התראות צ׳אט ממתאמן זה הופעלו ✓'
      );
    } catch {
      showToast('שגיאת תקשורת בעדכון השתקת התראות', true);
    } finally {
      setMutingChatTraineeId(null);
    }
  };

  const openInboxConversation = (item: CoachInboxItem) => {
    if (!handleSelectTrainee(item.traineeId)) return;
    setActiveSection('inspector');
    void onInspectTraineeDetails?.(item.traineeId);
    if (item.targetKind === 'saved_preset' && item.presetId) {
      setInspTab('data');
      setCoachMealChatTarget(null);
      setFocusedPresetChat({
        traineeId: item.traineeId,
        presetId: item.presetId,
        nonce: Date.now(),
      });
      return;
    }
    const targetDate = item.date || today;
    setInspTab('journal');
    setCoachJournalDate(targetDate);
    if (item.mealSlotId) {
      setCoachMealChatTarget({
        traineeId: item.traineeId,
        date: targetDate,
        mealSlotId: item.mealSlotId,
      });
      setCoachChatFocusNonce((n) => n + 1);
    }
  };
  const [editingDayType, setEditingDayType] = useState<DayType>('workout');
  const [feedbackDrafts, setFeedbackDrafts] = useState<Record<string, string>>(
    {}
  );

  // מודאל הוספת מתאמן חדש
  const [newTraineeModal, setNewTraineeModal] = useState(false);
  const [newTraineeName, setNewTraineeName] = useState('');
  const [newTraineeEmail, setNewTraineeEmail] = useState('');
  const [newTraineePassword, setNewTraineePassword] = useState('');
  const [newTraineePhone, setNewTraineePhone] = useState('');
  const [newTraineeGoal, setNewTraineeGoal] = useState(
    'חיטוב וירידה באחוזי שומן'
  );
  const [newTraineeTplId, setNewTraineeTplId] = useState(
    templates[0]?.id || DEFAULT_TEMPLATES[0].id
  );
  const [newTraineeCoachId, setNewTraineeCoachId] = useState('coach-admin');
  const [newTraineeGroupId, setNewTraineeGroupId] = useState<string>('');

  // מודאל שיתוף מתאמן עם מאמנים נוספים
  const [sharingModalTrainee, setSharingModalTrainee] =
    useState<TraineeProfile | null>(null);
  // מודאל שליחת התראת פוש אישית למתאמן (נשמר לפי ID כדי להסתנכרן עם רענון הנתונים)
  const [pushModalTraineeId, setPushModalTraineeId] = useState<string | null>(
    null
  );
  const pushModalTrainee = pushModalTraineeId
    ? trainees.find((tr) => tr.id === pushModalTraineeId) || null
    : null;
  const openPushModalForTrainee = (traineeId: string) => {
    setPushModalTraineeId(traineeId);
    void onRefreshData?.();
  };
  const [sharingPrimaryId, setSharingPrimaryId] =
    useState<string>('coach-admin');
  const [sharingCollaboratorIds, setSharingCollaboratorIds] = useState<
    string[]
  >([]);

  // מודאל יצירת קבוצה חדשה
  const [newGroupModal, setNewGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] = useState('#d67d09');

  // פעולות קבוצתיות (Bulk Actions)
  const [bulkTplId, setBulkTplId] = useState<string>(
    templates[0]?.id || DEFAULT_TEMPLATES[0].id
  );
  const [bulkDayType, setBulkDayType] = useState<DayType>('workout');
  const [bulkShareCoachId, setBulkShareCoachId] = useState<string>('');
  const [bulkConfirmState, setBulkConfirmState] = useState<{
    groupId: string;
    groupName: string;
    templateId: string;
    templateName: string;
    dayType: DayType;
    enableSplitIfRest: boolean;
    applyTemplateTolerance: boolean;
    totalCount: number;
    customNames: string[];
  } | null>(null);
  const [bulkSkipCustomized, setBulkSkipCustomized] = useState<boolean>(true);

  // מודאל עריכת פרטי התחברות למתאמן קיים
  const [credModalTrainee, setCredModalTrainee] =
    useState<TraineeProfile | null>(null);
  const [editEmail, setEditEmail] = useState('');
  const [editPassword, setEditPassword] = useState('');

  // ניהול מאמנים (Super Admin בלבד)
  const [newCoachModal, setNewCoachModal] = useState(false);
  const [newCoachName, setNewCoachName] = useState('');
  const [newCoachEmail, setNewCoachEmail] = useState('');
  const [newCoachPassword, setNewCoachPassword] = useState('');
  // One-time display of a server-generated temporary password after creating an account.
  const [tempPasswordNotice, setTempPasswordNotice] = useState<{
    kind: 'trainee' | 'coach';
    email: string;
    password: string;
  } | null>(null);
  const [newCoachPhone, setNewCoachPhone] = useState('');
  const [newCoachInviteCode, setNewCoachInviteCode] = useState('');
  const [coachModalError, setCoachModalError] = useState<string | null>(null);

  const [credModalCoach, setCredModalCoach] = useState<CoachProfile | null>(
    null
  );
  const [editCoachEmail, setEditCoachEmail] = useState('');
  const [editCoachPassword, setEditCoachPassword] = useState('');
  const [editCoachInvite, setEditCoachInvite] = useState('');
  const [dayTypeCalendarOpen, setDayTypeCalendarOpen] = useState(false);
  const [dayTypePicked, setDayTypePicked] = useState<string[]>([]);
  const [dayTypeCursor, setDayTypeCursor] = useState(() => {
    const [y, m] = getTodayIso().split('-').map(Number);
    return { year: y, month: m - 1 };
  });
  const [rosterViewMode, setRosterViewMode] = useState<'cards' | 'table'>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'cards' : 'table'
  );
  const [rosterViewPinned, setRosterViewPinned] = useState(false);
  const [openMealIds, setOpenMealIds] = useState<Record<string, boolean>>({});
  const [accountsFilter, setAccountsFilter] = useState<'all' | 'pending' | 'active' | 'paused'>('all');
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  const [tplScope, setTplScope] = useState<'all' | 'system' | 'mine' | 'foods'>('all');
  const [tplSearchQuery, setTplSearchQuery] = useState<string>('');
  const [tplDayTypeFilter, setTplDayTypeFilter] = useState<'all' | 'workout' | 'rest'>('all');
  const [savePlanAsTplModal, setSavePlanAsTplModal] = useState<{
    open: boolean;
    name: string;
    description: string;
    dayType: DayType;
    overwriteExistingMatch?: boolean;
  }>({
    open: false,
    name: '',
    description: '',
    dayType: 'workout',
    overwriteExistingMatch: false,
  });
  const [splitInitModal, setSplitInitModal] = useState<{
    traineeId: string;
    traineeName: string;
  } | null>(null);
  const coachAndGlobalFoods = React.useMemo(() => {
    const map = new Map<string, CustomFoodItem>();
    for (const f of [...myCoachCustomFoods, ...globalCustomFoods]) {
      if (f?.id && !map.has(f.id)) map.set(f.id, f);
    }
    return Array.from(map.values());
  }, [myCoachCustomFoods, globalCustomFoods]);

  useEffect(() => {
    if (typeof window === 'undefined' || rosterViewPinned) return;
    const syncViewport = () => {
      setRosterViewMode(window.innerWidth < 768 ? 'cards' : 'table');
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, [rosterViewPinned]);

  const [activePastDraft, setActivePastDraft] = useState<number | string>(
    selectedTrainee?.activeDateRange?.pastDays ?? 1
  );
  const [activeFutureDraft, setActiveFutureDraft] = useState<number | string>(
    selectedTrainee?.activeDateRange?.futureDays ?? 0
  );
  const [activeLimitPastDraft, setActiveLimitPastDraft] = useState<boolean>(
    selectedTrainee?.activeDateRange?.limitPast === true
  );
  const [activeStartDraft, setActiveStartDraft] = useState<string>(
    selectedTrainee?.activeDateRange?.startDate || ''
  );
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string | number>>({});
  const draftCommitTimersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    draftCommitTimersRef.current.forEach((t, key) => {
      if (key.startsWith('tpl:') || key.startsWith('tplMeal:')) {
        clearTimeout(t);
        draftCommitTimersRef.current.delete(key);
      }
    });
    setNumericDrafts((prev) => {
      let changed = false;
      const next: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith('tpl:') || k.startsWith('tplMeal:')) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, [selectedTemplateId]);

  useEffect(() => {
    const timers = draftCommitTimersRef.current;
    return () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  const getNumDraft = (key: string, currentValue: number): string | number =>
    numericDrafts[key] !== undefined ? numericDrafts[key] : currentValue;

  const handleNumDraftChange = (
    key: string,
    val: string | number,
    onValidCommit: (num: number) => void,
    opts?: { min?: number; max?: number; integer?: boolean; roundDecimals?: number }
  ) => {
    setNumericDrafts((prev) => ({ ...prev, [key]: val }));
    const parsed = parseOptionalDecimal(val);
    if (parsed === undefined) return;
    let num = parsed;
    if (opts?.integer) {
      num = Math.round(num);
    } else if (opts?.roundDecimals !== undefined) {
      const factor = 10 ** opts.roundDecimals;
      num = Math.round(num * factor) / factor;
    }
    if (opts?.min !== undefined && num < opts.min) return;
    if (opts?.max !== undefined && num > opts.max) return;
    const prevTimer = draftCommitTimersRef.current.get(key);
    if (prevTimer) clearTimeout(prevTimer);
    draftCommitTimersRef.current.set(
      key,
      setTimeout(() => {
        draftCommitTimersRef.current.delete(key);
        onValidCommit(num);
      }, 450)
    );
  };

  useEffect(() => {
    setActivePastDraft(selectedTrainee?.activeDateRange?.pastDays ?? 1);
    setActiveFutureDraft(selectedTrainee?.activeDateRange?.futureDays ?? 0);
    setActiveLimitPastDraft(selectedTrainee?.activeDateRange?.limitPast === true);
    setActiveStartDraft(selectedTrainee?.activeDateRange?.startDate || '');
  }, [
    selectedTrainee?.id,
    selectedTrainee?.activeDateRange?.pastDays,
    selectedTrainee?.activeDateRange?.futureDays,
    selectedTrainee?.activeDateRange?.limitPast,
    selectedTrainee?.activeDateRange?.startDate,
  ]);

  const [metricsIntervalDrafts, setMetricsIntervalDrafts] = useState<
    Partial<Record<TraineeMetricScheduleKey, string | number>>
  >({});
  useEffect(() => {
    setMetricsIntervalDrafts({});
  }, [selectedTrainee?.id, selectedTrainee?.metricsSchedule]);

  const saveTraineeMetricSchedule = (
    key: TraineeMetricScheduleKey,
    nextSchedule: TraineeMetricSchedule,
    toastMsg: string
  ) => {
    if (!selectedTrainee) return;
    const mergedSchedule = sanitizeMetricsScheduleConfig(
      {
        ...(selectedTrainee.metricsSchedule || {}),
        [key]: nextSchedule,
      },
      selectedTrainee.metricsSchedule
    );
    void runBusy(
      `metric-sched-${key}`,
      () =>
        onManageObservationDays(selectedTrainee.id, {
          metricsSchedule: mergedSchedule,
        }),
      toastMsg
    );
  };

  const [coachGoalDraft, setCoachGoalDraft] = useState<string>(
    selectedTrainee?.onboarding?.goal || selectedTrainee?.goal || ''
  );
  const [coachAiNotesDraft, setCoachAiNotesDraft] = useState<string>(
    selectedTrainee?.coachAiNotes || ''
  );
  const [prefDietNoteDraft, setPrefDietNoteDraft] = useState<string>(
    selectedTrainee?.onboarding?.dietaryPreferencesNote || ''
  );
  const [prefFavNoteDraft, setPrefFavNoteDraft] = useState<string>(
    selectedTrainee?.onboarding?.favoriteMustHaveFoodsNote || ''
  );
  const [prefAllergiesNoteDraft, setPrefAllergiesNoteDraft] = useState<string>(
    selectedTrainee?.onboarding?.dislikedOrAllergiesNote || ''
  );
  const [prefScheduleNoteDraft, setPrefScheduleNoteDraft] = useState<string>(
    selectedTrainee?.onboarding?.scheduleAndNotes || ''
  );
  const [newAiRuleDraft, setNewAiRuleDraft] = useState<string>('');
  const [coachAiConfirmedAt, setCoachAiConfirmedAt] = useState<string | null>(null);
  const [recOptionDrafts, setRecOptionDrafts] = useState<Record<string, string>>({});
  const [tplRecOptionDrafts, setTplRecOptionDrafts] = useState<Record<string, string>>({});
  const [applyTplTolerance, setApplyTplTolerance] = useState<boolean>(false);
  const [enableSplitOnAssign, setEnableSplitOnAssign] = useState<boolean>(true);
  const [bulkApplyTolerance, setBulkApplyTolerance] = useState<boolean>(false);
  const [bulkEnableSplitIfRest, setBulkEnableSplitIfRest] = useState<boolean>(true);
  const [planDraft, setPlanDraft] = useState<NutritionTemplate>(() =>
    JSON.parse(
      JSON.stringify(
        selectedTrainee
          ? !selectedTrainee.enableWorkoutRestSplit
            ? selectedTrainee.workoutTemplate
            : editingDayType === 'workout'
            ? selectedTrainee.workoutTemplate
            : selectedTrainee.restTemplate
          : currentTemplate
      )
    )
  );
  const [planToleranceDraft, setPlanToleranceDraft] = useState<number>(
    () => selectedTrainee?.tolerancePercent ?? 10
  );
  // when the targets being saved take effect; past days keep the targets in force then (GAPS H54)
  const [planEffectiveMode, setPlanEffectiveMode] = useState<'today' | 'date' | 'all'>('today');
  const [planEffectiveDate, setPlanEffectiveDate] = useState<string>('');
  const [planDraftKey, setPlanDraftKey] = useState<string>(() =>
    selectedTrainee
      ? `${selectedTrainee.id}:${
          selectedTrainee.enableWorkoutRestSplit ? editingDayType : 'workout'
        }`
      : ''
  );
  const [planBaseHash, setPlanBaseHash] = useState<string>(() => {
    if (!selectedTrainee) return '';
    const initialPlan = !selectedTrainee.enableWorkoutRestSplit
      ? selectedTrainee.workoutTemplate
      : editingDayType === 'workout'
      ? selectedTrainee.workoutTemplate
      : selectedTrainee.restTemplate;
    return computeTraineePlanConflictHash(
      initialPlan,
      selectedTrainee.tolerancePercent,
      selectedTrainee.enableWorkoutRestSplit
    );
  });
  const [planConflictModal, setPlanConflictModal] = useState<{
    traineeId: string;
    traineeName: string;
    dayType: DayType;
    pendingTemplate: NutritionTemplate;
    pendingTolerance: number;
    syncUnifiedRest: boolean;
    effectiveFrom?: TargetEffectiveFrom;
    latestPlan?: {
      template: NutritionTemplate;
      tolerancePercent: number;
      enableWorkoutRestSplit: boolean;
    };
    errorMessage: string;
  } | null>(null);

  useEffect(() => {
    setCoachGoalDraft(selectedTrainee?.onboarding?.goal || selectedTrainee?.goal || '');
    setCoachAiNotesDraft(selectedTrainee?.coachAiNotes || '');
    setPrefDietNoteDraft(selectedTrainee?.onboarding?.dietaryPreferencesNote || '');
    setPrefFavNoteDraft(selectedTrainee?.onboarding?.favoriteMustHaveFoodsNote || '');
    setPrefAllergiesNoteDraft(selectedTrainee?.onboarding?.dislikedOrAllergiesNote || '');
    setPrefScheduleNoteDraft(selectedTrainee?.onboarding?.scheduleAndNotes || '');
    setNewAiRuleDraft('');
    setCoachAiConfirmedAt(null);
  }, [
    selectedTrainee?.id,
    selectedTrainee?.goal,
    selectedTrainee?.coachAiNotes,
    selectedTrainee?.onboarding?.goal,
    selectedTrainee?.onboarding?.dietaryPreferencesNote,
    selectedTrainee?.onboarding?.favoriteMustHaveFoodsNote,
    selectedTrainee?.onboarding?.dislikedOrAllergiesNote,
    selectedTrainee?.onboarding?.scheduleAndNotes,
  ]);

  const coachAiDirty = Boolean(
    selectedTrainee &&
      (coachGoalDraft.trim() !==
        (selectedTrainee.onboarding?.goal || selectedTrainee.goal || '').trim() ||
        coachAiNotesDraft.trim() !== (selectedTrainee.coachAiNotes || '').trim() ||
        prefDietNoteDraft.trim() !==
          (selectedTrainee.onboarding?.dietaryPreferencesNote || '').trim() ||
        prefFavNoteDraft.trim() !==
          (selectedTrainee.onboarding?.favoriteMustHaveFoodsNote || '').trim() ||
        prefAllergiesNoteDraft.trim() !==
          (selectedTrainee.onboarding?.dislikedOrAllergiesNote || '').trim() ||
        prefScheduleNoteDraft.trim() !==
          (selectedTrainee.onboarding?.scheduleAndNotes || '').trim())
  );

  // אישור מתאמן Pending עם בחירת מאמן משויך
  const [pendingAssignCoachMap, setPendingAssignCoachMap] = useState<
    Record<string, string>
  >({});

  const [inviteCodeDraft, setInviteCodeDraft] = useState(coachInviteCode);
  const [customWorkoutTypeInput, setCustomWorkoutTypeInput] = useState('');
  const [renameWorkoutTypeId, setRenameWorkoutTypeId] = useState('');
  const [renameWorkoutTypeInput, setRenameWorkoutTypeInput] = useState('');

  // סנכרון אוטומטי אם נתוני השרת (קוד הזמנה, טמפלייטים, מתאמנים) משתנים או נמחקים
  useEffect(() => {
    setInviteCodeDraft(coachInviteCode);
  }, [coachInviteCode]);

  useEffect(() => {
    if (
      templates.length > 0 &&
      !templates.some((t) => t.id === newTraineeTplId)
    ) {
      setNewTraineeTplId(templates[0].id);
    }
    if (templates.length > 0 && !templates.some((t) => t.id === bulkTplId)) {
      setBulkTplId(templates[0].id);
    }
  }, [templates, newTraineeTplId, bulkTplId]);

  useEffect(() => {
    if (
      trainees.length > 0 &&
      !trainees.some((t) => t.id === assignTraineeId)
    ) {
      setAssignTraineeId(trainees[0].id);
    }
  }, [trainees, assignTraineeId]);

  const pendingTrainees = trainees.filter((t) => t.status === 'pending');

  const [toastIsError, setToastIsError] = useState(false);
  const toastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (msg: string, isError = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToastIsError(isError);
    setToastMessage(msg);
    toastTimerRef.current = setTimeout(() => setToastMessage(null), 3500);
  };

  // מנגנון מניעת לחיצה כפולה + מצב טעינה לכל פעולה אסינכרונית (מזוהה לפי מפתח)
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = React.useRef<string | null>(null);
  const isBusy = (key: string) => busyKey === key;

  const runBusy = async (
    key: string,
    action: () => unknown,
    successMsg?: string
  ): Promise<boolean> => {
    if (busyRef.current) return false; // נעילה סינכרונית – חוסם לחיצה כפולה מיידית
    busyRef.current = key;
    setBusyKey(key);
    try {
      const result = (await action()) as { error?: string } | undefined;
      if (result && typeof result === 'object' && result.error) {
        showToast(result.error, true);
        return false;
      }
      if (successMsg) showToast(successMsg);
      return true;
    } catch {
      showToast('הפעולה נכשלה – בדוק את החיבור לאינטרנט ונסה שוב', true);
      return false;
    } finally {
      busyRef.current = null;
      setBusyKey(null);
    }
  };

  const confirmDanger = (message: string) =>
    typeof window === 'undefined' ? false : window.confirm(message);

  const BusyIcon = ({ size = 14 }: { size?: number }) => (
    <Loader2 size={size} className="spot-spinner" />
  );

  // בדיקה האם המשתמש הנוכחי הוא הבעלים הראשי של המתאמן (ולא רק מאמן שותף)
  const isOwnerOfTrainee = (t: TraineeProfile) => {
    return isSuperAdmin || t.primaryCoachId === currentUser.id;
  };

  const triggerResetTraineeOnboarding = (trainee: TraineeProfile) => {
    if (!onResetTraineeOnboarding || !trainee.onboarding?.completed) return;
    if (
      !confirmDanger(
        `להגדיר את "${trainee.name}" כלא התחבר בפעם הראשונה מחדש? החשבון ינותק ממכשירים פעילים ובכניסה הבאה יוצג לו כל שאלון ה-Onboarding (יומני התזונה והתפריט יישמרו).`
      )
    ) {
      return;
    }
    runBusy(
      `rst-ob-${trainee.id}`,
      () => onResetTraineeOnboarding(trainee.id),
      `${trainee.name} הוגדר כהתחברות ראשונה — בפעם הבאה שיתחבר יוצג לו ה-Onboarding המלא`
    );
  };

  const getCoachNameById = (coachId: string) => {
    if (!coachId || coachId === 'coach-admin') return 'מנהל ראשי';
    const found =
      coachDirectory.find((c) => c.id === coachId) ||
      coaches.find((c) => c.id === coachId);
    return found ? found.name : 'מאמן';
  };

  const canEditCurrentTemplate =
    isSuperAdmin || editableTemplate.ownerCoachId === currentUser.id;

  const normalizeTplForCompare = (tpl: NutritionTemplate, fallbackTol?: number) => {
    const tolRaw = Number(tpl.tolerancePercent ?? fallbackTol ?? 10);
    const tol = Number.isFinite(tolRaw)
      ? Math.min(30, Math.max(1, Math.round(tolRaw)))
      : 10;
    return {
      name: (tpl.name || '').trim(),
      description: (tpl.description || '').trim(),
      dayType: tpl.dayType === 'rest' ? 'rest' : 'workout',
      tolerancePercent: tol,
      meals: (tpl.meals || []).map((m) => ({
        id: m.id,
        name: (m.name || '').trim(),
        timeHint: (m.timeHint || '').trim(),
        calories: Math.round(Number(m.targets?.calories) || 0),
        protein: Math.round((Number(m.targets?.protein) || 0) * 10) / 10,
        carbs: Math.round((Number(m.targets?.carbs) || 0) * 10) / 10,
        fat: Math.round((Number(m.targets?.fat) || 0) * 10) / 10,
        recommendedOptions: Array.isArray(m.recommendedOptions)
          ? m.recommendedOptions.map((s) => s.trim()).filter(Boolean)
          : [],
      })),
    };
  };

  const clearDraftEntriesByPrefixes = (prefixes: string[]) => {
    draftCommitTimersRef.current.forEach((timer, key) => {
      if (prefixes.some((p) => key.startsWith(p))) {
        clearTimeout(timer);
        draftCommitTimersRef.current.delete(key);
      }
    });
    setNumericDrafts((prev) => {
      let changed = false;
      const next: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (prefixes.some((p) => k.startsWith(p))) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  };

  const flushTemplateDraftSnapshot = (base: NutritionTemplate): NutritionTemplate => {
    const tolKey = `tpl:${base.id}:tolerance`;
    const nextTolerance = resolveNumericValue(
      numericDrafts[tolKey],
      base.tolerancePercent ?? 10,
      { min: 1, max: 30, integer: true }
    );
    return {
      ...base,
      tolerancePercent: nextTolerance,
      meals: base.meals.map((m) => {
        const recRaw = tplRecOptionDrafts[m.id];
        const nextRec =
          recRaw !== undefined
            ? parseRecommendedOptionsText(recRaw)
            : m.recommendedOptions;
        return {
          ...m,
          timeHint: normalizeHhMmTime(m.timeHint),
          targets: {
            calories: resolveNumericValue(
              numericDrafts[`tplMeal:${base.id}:${m.id}:calories`],
              m.targets.calories,
              { min: 0, integer: true }
            ),
            protein: resolveNumericValue(
              numericDrafts[`tplMeal:${base.id}:${m.id}:protein`],
              m.targets.protein,
              { min: 0, roundDecimals: 1 }
            ),
            carbs: resolveNumericValue(
              numericDrafts[`tplMeal:${base.id}:${m.id}:carbs`],
              m.targets.carbs,
              { min: 0, roundDecimals: 1 }
            ),
            fat: resolveNumericValue(
              numericDrafts[`tplMeal:${base.id}:${m.id}:fat`],
              m.targets.fat,
              { min: 0, roundDecimals: 1 }
            ),
          },
          ...(nextRec && nextRec.length > 0
            ? { recommendedOptions: nextRec }
            : { recommendedOptions: undefined }),
        };
      }),
    };
  };

  const flushAndClearTemplateDrafts = (base: NutritionTemplate): NutritionTemplate => {
    const flushed = flushTemplateDraftSnapshot(base);
    clearDraftEntriesByPrefixes([`tplMeal:${base.id}:`, `tpl:${base.id}:`]);
    setTplRecOptionDrafts({});
    return flushed;
  };

  const isTemplateDirty = useMemo(() => {
    const serverMatch = templates.find((t) => t.id === editableTemplate.id);
    if (!serverMatch) return false;
    const flushed = flushTemplateDraftSnapshot(editableTemplate);
    return (
      JSON.stringify(normalizeTplForCompare(flushed)) !==
      JSON.stringify(normalizeTplForCompare(serverMatch))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editableTemplate, templates, numericDrafts, tplRecOptionDrafts]);

  const nextUniqueMealSlotId = (meals: MealTemplateSlot[]): string => {
    const used = new Set((meals || []).map((m) => m.id));
    let n = (meals?.length || 0) + 1;
    let cand = `meal-${Date.now()}-${n}`;
    while (used.has(cand)) {
      n += 1;
      cand = `meal-${Date.now()}-${n}`;
    }
    return cand;
  };

  const linkedCountByTemplateId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const trainee of trainees) {
      const seenForTrainee = new Set<string>();
      const wId = trainee.workoutTemplate?.sourceTemplateId;
      if (wId) seenForTrainee.add(wId);
      const rId = trainee.enableWorkoutRestSplit
        ? trainee.restTemplate?.sourceTemplateId
        : undefined;
      if (rId) seenForTrainee.add(rId);
      for (const tplId of seenForTrainee) {
        counts.set(tplId, (counts.get(tplId) || 0) + 1);
      }
    }
    return counts;
  }, [trainees]);

  const linkedStatsForEditable = useMemo(() => {
    const tplId = editableTemplate.id;
    const baseServerTpl = templates.find((t) => t.id === tplId);
    if (!baseServerTpl) {
      return { totalCount: 0, uncustomizedCount: 0, customizedCount: 0 };
    }
    const baseRefList = [baseServerTpl];
    let totalCount = 0;
    let uncustomizedCount = 0;
    let customizedCount = 0;
    for (const trainee of trainees) {
      const wMatch = trainee.workoutTemplate?.sourceTemplateId === tplId;
      const rMatch =
        Boolean(trainee.enableWorkoutRestSplit) &&
        trainee.restTemplate?.sourceTemplateId === tplId;
      if (!wMatch && !rMatch) continue;
      totalCount += 1;
      const wCanSync =
        wMatch &&
        !isTraineePlanLikelyCustomized(trainee.workoutTemplate, baseRefList);
      const rCanSync =
        rMatch &&
        !isTraineePlanLikelyCustomized(trainee.restTemplate, baseRefList);
      if (wCanSync || rCanSync) {
        uncustomizedCount += 1;
      } else {
        customizedCount += 1;
      }
    }
    return { totalCount, uncustomizedCount, customizedCount };
  }, [editableTemplate.id, templates, trainees]);

  const tplServerDiverged = useMemo(() => {
    const found = templates.find((t) => t.id === editableTemplate.id);
    if (!found || !isTemplateDirty) return null;
    if (tplBaseVersion.id !== found.id) return null;
    const serverHash = computeNutritionTemplateConflictHash(found);
    if (
      serverHash !== tplBaseVersion.baseHash ||
      (found.updatedAt &&
        tplBaseVersion.updatedAt &&
        found.updatedAt !== tplBaseVersion.updatedAt)
    ) {
      return found;
    }
    return null;
  }, [templates, editableTemplate.id, isTemplateDirty, tplBaseVersion]);

  useEffect(() => {
    const found = templates.find((t) => t.id === selectedTemplateId);
    if (!found && templates.length > 0) {
      setSelectedTemplateId(templates[0].id);
      setEditableTemplate(JSON.parse(JSON.stringify(templates[0])));
      setAssignDayType(templates[0].dayType === 'rest' ? 'rest' : 'workout');
      setTplBaseVersion({
        id: templates[0].id,
        updatedAt: templates[0].updatedAt,
        baseHash: computeNutritionTemplateConflictHash(templates[0]),
      });
      setTplRecOptionDrafts({});
      setSyncLinkedOnSave(false);
      return;
    }
    if (found && !isTemplateDirty) {
      setTplBaseVersion({
        id: found.id,
        updatedAt: found.updatedAt,
        baseHash: computeNutritionTemplateConflictHash(found),
      });
      setEditableTemplate((prev) => {
        if (
          prev.id === found.id &&
          JSON.stringify(normalizeTplForCompare(prev)) ===
            JSON.stringify(normalizeTplForCompare(found))
        ) {
          return prev;
        }
        return JSON.parse(JSON.stringify(found));
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templates, selectedTemplateId, isTemplateDirty]);

  useEffect(() => {
    const found = templates.find((t) => t.id === selectedTemplateId);
    if (found && !isTemplateDirty) {
      setAssignDayType(found.dayType === 'rest' ? 'rest' : 'workout');
    }
  }, [templates, selectedTemplateId, isTemplateDirty]);

  const handleSelectTemplate = (tplId: string) => {
    if (tplId !== selectedTemplateId && isTemplateDirty) {
      if (
        !confirmDanger(
          `ישנם שינויים שלא נשמרו בטמפלייט "${editableTemplate.name}". לעבור ולהשליך שינויים?`
        )
      ) {
        return;
      }
    }
    setSelectedTemplateId(tplId);
    clearDraftEntriesByPrefixes(['tplMeal:', 'tpl:']);
    setTplRecOptionDrafts({});
    setSyncLinkedOnSave(false);
    const found = templates.find((t) => t.id === tplId);
    if (found) {
      setEditableTemplate(JSON.parse(JSON.stringify(found)));
      setAssignDayType(found.dayType === 'rest' ? 'rest' : 'workout');
      setTplBaseVersion({
        id: found.id,
        updatedAt: found.updatedAt,
        baseHash: computeNutritionTemplateConflictHash(found),
      });
    }
  };

  const makeUniqueTemplateName = (baseName: string, ownerId: string): string => {
    const cleanBase = baseName.trim().replace(/\s+/g, ' ') || 'טמפלייט';
    const existingNames = new Set(
      templates
        .filter((t) => (t.ownerCoachId || 'coach-admin') === ownerId)
        .map((t) => t.name.trim().replace(/\s+/g, ' ').toLowerCase())
    );
    const baseClipped = cleanBase.slice(0, 80).trim() || 'טמפלייט';
    if (!existingNames.has(baseClipped.toLowerCase())) {
      return baseClipped;
    }
    let idx = 2;
    while (idx < 200) {
      const suffix = ` (${idx})`;
      const candidate = `${cleanBase.slice(0, Math.max(1, 80 - suffix.length)).trim()}${suffix}`;
      if (!existingNames.has(candidate.toLowerCase())) {
        return candidate;
      }
      idx += 1;
    }
    return `${cleanBase.slice(0, 68).trim()} ${Date.now() % 100000}`;
  };

  const handleCreateNewTemplate = () => {
    if (isTemplateDirty) {
      if (
        !confirmDanger(
          `ישנם שינויים שלא נשמרו בטמפלייט "${editableTemplate.name}". ליצור טמפלייט חדש ולהשליך שינויים?`
        )
      ) {
        return;
      }
    }
    const baseNewName = isSuperAdmin
      ? `טמפלייט מערכת #${templates.length + 1}`
      : `טמפלייט אישי (${currentUser.name}) #${templates.length + 1}`;
    const newTpl: NutritionTemplate = {
      id: `tpl-${Date.now()}`,
      name: makeUniqueTemplateName(baseNewName, currentUser.id),
      description: 'הגדרת ארוחות ויעדי מאקרו יומיים',
      dayType: 'workout',
      tolerancePercent: 10,
      ownerCoachId: currentUser.id,
      meals: [
        {
          id: `meal-1`,
          name: 'ארוחת בוקר',
          timeHint: '08:00',
          targets: { calories: 450, protein: 35, carbs: 45, fat: 14 },
        },
        {
          id: `meal-2`,
          name: 'ארוחת צהריים',
          timeHint: '13:30',
          targets: { calories: 650, protein: 50, carbs: 70, fat: 18 },
        },
        {
          id: `meal-3`,
          name: 'ארוחת ערב',
          timeHint: '20:00',
          targets: { calories: 500, protein: 40, carbs: 40, fat: 20 },
        },
      ],
    };
    runBusy(
      'create-tpl',
      async () => {
        const res = await onSaveTemplate(newTpl);
        if (res && typeof res === 'object' && res.error) return res;
        const storedTpl =
          res && typeof res === 'object' && 'template' in res && res.template
            ? res.template
            : newTpl;
        clearDraftEntriesByPrefixes(['tplMeal:', 'tpl:']);
        setTplRecOptionDrafts({});
        setSyncLinkedOnSave(false);
        setSelectedTemplateId(storedTpl.id);
        setEditableTemplate(JSON.parse(JSON.stringify(storedTpl)));
        setAssignDayType(storedTpl.dayType === 'rest' ? 'rest' : 'workout');
        setTplBaseVersion({
          id: storedTpl.id,
          updatedAt: storedTpl.updatedAt,
          baseHash: computeNutritionTemplateConflictHash(storedTpl),
        });
        if (!isSuperAdmin) {
          setTplScope('mine');
        } else if (tplScope === 'mine' || tplScope === 'foods') {
          setTplScope('system');
        }
        return undefined;
      },
      'נוצר טמפלייט חדש בבעלותך'
    );
  };

  const handleDuplicateTemplateToPersonal = () => {
    const baseSource = flushTemplateDraftSnapshot(editableTemplate);
    const cloned: NutritionTemplate = {
      ...JSON.parse(JSON.stringify(baseSource)),
      id: `tpl-${Date.now()}`,
      updatedAt: undefined,
      name: makeUniqueTemplateName(
        `${baseSource.name} (עותק של ${currentUser.name})`,
        currentUser.id
      ),
      ownerCoachId: currentUser.id,
    };
    runBusy(
      'dup-tpl',
      async () => {
        const res = await onSaveTemplate(cloned);
        if (res && typeof res === 'object' && res.error) return res;
        const storedTpl =
          res && typeof res === 'object' && 'template' in res && res.template
            ? res.template
            : cloned;
        clearDraftEntriesByPrefixes(['tplMeal:', 'tpl:']);
        setTplRecOptionDrafts({});
        setSyncLinkedOnSave(false);
        setSelectedTemplateId(storedTpl.id);
        setEditableTemplate(JSON.parse(JSON.stringify(storedTpl)));
        setAssignDayType(storedTpl.dayType === 'rest' ? 'rest' : 'workout');
        setTplBaseVersion({
          id: storedTpl.id,
          updatedAt: storedTpl.updatedAt,
          baseHash: computeNutritionTemplateConflictHash(storedTpl),
        });
        if (!isSuperAdmin) {
          setTplScope('mine');
        } else if (tplScope === 'mine' || tplScope === 'foods') {
          setTplScope('system');
        }
        return undefined;
      },
      'הטמפלייט שוכפל בהצלחה וכעת ניתן לעריכה מלאה'
    );
  };

  const updateTemplateMealField = (
    mealId: string,
    field:
      | 'name'
      | 'timeHint'
      | 'calories'
      | 'protein'
      | 'carbs'
      | 'fat'
      | 'recommendedOptions',
    value: string | number
  ) => {
    setEditableTemplate((prev) => ({
      ...prev,
      meals: prev.meals.map((m) => {
        if (m.id !== mealId) return m;
        if (field === 'recommendedOptions') {
          const opts = parseRecommendedOptionsText(String(value));
          return {
            ...m,
            recommendedOptions: opts.length > 0 ? opts : undefined,
          };
        }
        if (field === 'name' || field === 'timeHint') {
          return { ...m, [field]: String(value) };
        }
        return {
          ...m,
          targets: {
            ...m.targets,
            [field]: Math.max(0, Number(value) || 0),
          },
        };
      }),
    }));
  };

  const addMealSlotToTemplate = () => {
    setEditableTemplate((prev) => ({
      ...prev,
      meals: [
        ...prev.meals,
        {
          id: nextUniqueMealSlotId(prev.meals),
          name: `ארוחה ${prev.meals.length + 1}`,
          timeHint: '17:00',
          targets: { calories: 350, protein: 30, carbs: 35, fat: 10 },
        },
      ],
    }));
  };

  const removeMealSlotFromTemplate = (mealId: string) => {
    if (editableTemplate.meals.length <= 1) return;
    const target = editableTemplate.meals.find((m) => m.id === mealId);
    if (
      !confirmDanger(
        `להסיר את "${target?.name || 'הארוחה'}" מהטמפלייט "${editableTemplate.name}"?`
      )
    ) {
      return;
    }
    clearDraftEntriesByPrefixes([`tplMeal:${editableTemplate.id}:${mealId}:`]);
    setTplRecOptionDrafts((prev) => {
      if (!(mealId in prev)) return prev;
      const next = { ...prev };
      delete next[mealId];
      return next;
    });
    setEditableTemplate((prev) => ({
      ...prev,
      meals: prev.meals.filter((m) => m.id !== mealId),
    }));
  };

  const moveTemplateMealSlot = (index: number, delta: -1 | 1) => {
    if (!canEditCurrentTemplate) return;
    setEditableTemplate((prev) => ({
      ...prev,
      meals: moveMealSlotInList(prev.meals, index, delta),
    }));
  };

  const getTraineeStatus = (t: TraineeProfile) => {
    const log = t.logs[today];
    const planT = traineePlanForDate(t, today);
    const tpl = getActiveTraineeTemplate(planT, log?.dayType);
    const target = sumMacros(tpl.meals.map((m) => m.targets));
    const loggedMealsCount = countLoggedMealsInDay(log);
    const isTodayObs =
      (t.observationDates || []).includes(today) ||
      Boolean(log?.isObservationDay);

    const allItems = collectDayConsumedItems(log, tpl);
    const consumed = sumMacros(allItems.map((i) => i.macros));

    // אם היום הוא יום תשקיף והמאמן בחר להחריג ימי תשקיף מחישוב החריגות
    if (isTodayObs && !t.countObservationInStats) {
      return {
        statusColor: '#38bdf8',
        statusBg: 'var(--surface-2)',
        label: 'יום תשקיף (מוחרג מיעד)',
        consumed,
        target,
        loggedMealsCount,
        totalMeals: tpl.meals.length,
        isTodayObs: true,
      };
    }

    if (!log || loggedMealsCount === 0) {
      return {
        statusColor: 'var(--status-danger)',
        statusBg: 'rgba(239, 68, 68, 0.12)',
        label: isTodayObs ? 'תשקיף (טרם הוזן)' : 'טרם הוזן היום',
        consumed: { calories: 0, protein: 0, carbs: 0, fat: 0 },
        target,
        loggedMealsCount: 0,
        totalMeals: tpl.meals.length,
        isTodayObs,
      };
    }

    const maxAllowed = target.calories * (1 + planT.tolerancePercent / 100);

    if (consumed.calories > maxAllowed) {
      return {
        statusColor: 'var(--status-warn)',
        statusBg: 'var(--surface-2)',
        label: isTodayObs ? 'תשקיף (נספר - חריגה)' : 'חריגה מהיעד',
        consumed,
        target,
        loggedMealsCount,
        totalMeals: tpl.meals.length,
        isTodayObs,
      };
    }

    return {
      statusColor: 'var(--status-ok)',
      statusBg: 'var(--surface-2)',
      label: isTodayObs ? 'תשקיף (נספר - ביעד)' : 'עומד ביעדים',
      consumed,
      target,
      loggedMealsCount,
      totalMeals: tpl.meals.length,
      isTodayObs,
    };
  };

  // חישוב ממוצע קלוריות ומאקרו של ימי התשקיף עבור מתאמן
  const getObservationAverage = (t: TraineeProfile) => {
    const obsDates = t.observationDates || [];
    const loggedObsDays = obsDates.filter(
      (d) => t.logs[d] && Object.keys(t.logs[d].meals || {}).length > 0
    );
    if (loggedObsDays.length === 0) {
      return { count: obsDates.length, loggedCount: 0, calories: 0, protein: 0 };
    }
    let totalCal = 0;
    let totalProt = 0;
    for (const d of loggedObsDays) {
      const log = t.logs[d];
      const items = Object.values(log.meals || {}).flatMap(
        (m) => m.items || []
      );
      const macros = sumMacros(items.map((i) => i.macros));
      totalCal += macros.calories;
      totalProt += macros.protein;
    }
    return {
      count: obsDates.length,
      loggedCount: loggedObsDays.length,
      calories: Math.round(totalCal / loggedObsDays.length),
      protein: Math.round(totalProt / loggedObsDays.length),
    };
  };

  const templateTotals = sumMacros(
    (editableTemplate?.meals || []).map((m) => m.targets)
  );
  const activeTraineePlan = selectedTrainee
    ? !selectedTrainee.enableWorkoutRestSplit
      ? selectedTrainee.workoutTemplate
      : editingDayType === 'workout'
      ? selectedTrainee.workoutTemplate
      : selectedTrainee.restTemplate
    : currentTemplate;

  const activePlanScopeKey = selectedTrainee
    ? `${selectedTrainee.id}:${
        selectedTrainee.enableWorkoutRestSplit ? editingDayType : 'workout'
      }`
    : '';

  const flushPlanDraftSnapshot = (
    basePlan: NutritionTemplate,
    baseTol: number
  ): { template: NutritionTemplate; tolerancePercent: number } => {
    if (!selectedTrainee) {
      return { template: basePlan, tolerancePercent: baseTol };
    }
    const effectiveDay: DayType = selectedTrainee.enableWorkoutRestSplit
      ? editingDayType
      : 'workout';
    const nextTol = resolveNumericValue(
      numericDrafts[`plan:${selectedTrainee.id}:tolerance`],
      baseTol,
      { min: 1, max: 30, integer: true }
    );
    const nextTpl: NutritionTemplate = {
      ...basePlan,
      meals: basePlan.meals.map((m) => {
        const scopeKey = `${selectedTrainee.id}:${effectiveDay}:${m.id}`;
        const rawRec = recOptionDrafts[scopeKey];
        const nextRec =
          rawRec !== undefined
            ? parseRecommendedOptionsText(rawRec)
            : m.recommendedOptions;
        return {
          ...m,
          timeHint: normalizeHhMmTime(m.timeHint),
          targets: {
            calories: resolveNumericValue(
              numericDrafts[`planMeal:${scopeKey}:calories`],
              m.targets.calories,
              { min: 0, integer: true }
            ),
            protein: resolveNumericValue(
              numericDrafts[`planMeal:${scopeKey}:protein`],
              m.targets.protein,
              { min: 0, roundDecimals: 1 }
            ),
            carbs: resolveNumericValue(
              numericDrafts[`planMeal:${scopeKey}:carbs`],
              m.targets.carbs,
              { min: 0, roundDecimals: 1 }
            ),
            fat: resolveNumericValue(
              numericDrafts[`planMeal:${scopeKey}:fat`],
              m.targets.fat,
              { min: 0, roundDecimals: 1 }
            ),
          },
          ...(nextRec && nextRec.length > 0
            ? { recommendedOptions: nextRec }
            : { recommendedOptions: undefined }),
        };
      }),
    };
    return { template: nextTpl, tolerancePercent: nextTol };
  };

  const isPlanDirty = useMemo(() => {
    if (!selectedTrainee || planDraftKey !== activePlanScopeKey) return false;
    const flushed = flushPlanDraftSnapshot(planDraft, planToleranceDraft);
    return (
      JSON.stringify(
        normalizeTplForCompare(flushed.template, flushed.tolerancePercent)
      ) !==
        JSON.stringify(
          normalizeTplForCompare(
            activeTraineePlan,
            selectedTrainee.tolerancePercent
          )
        ) || flushed.tolerancePercent !== selectedTrainee.tolerancePercent
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedTrainee,
    planDraft,
    planToleranceDraft,
    planDraftKey,
    activePlanScopeKey,
    activeTraineePlan,
    numericDrafts,
    recOptionDrafts,
  ]);

  const planServerDiverged = useMemo(() => {
    if (!selectedTrainee || planDraftKey !== activePlanScopeKey || !isPlanDirty) {
      return false;
    }
    const serverHash = computeTraineePlanConflictHash(
      activeTraineePlan,
      selectedTrainee.tolerancePercent,
      selectedTrainee.enableWorkoutRestSplit
    );
    return Boolean(planBaseHash && serverHash !== planBaseHash);
  }, [
    selectedTrainee,
    planDraftKey,
    activePlanScopeKey,
    isPlanDirty,
    activeTraineePlan,
    planBaseHash,
  ]);

  useEffect(() => {
    if (!selectedTrainee) return;
    const nextHash = computeTraineePlanConflictHash(
      activeTraineePlan,
      selectedTrainee.tolerancePercent,
      selectedTrainee.enableWorkoutRestSplit
    );
    if (planDraftKey !== activePlanScopeKey) {
      setPlanDraft(JSON.parse(JSON.stringify(activeTraineePlan)));
      setPlanToleranceDraft(selectedTrainee.tolerancePercent ?? 10);
      setPlanDraftKey(activePlanScopeKey);
      setPlanEffectiveMode('today');
      setPlanEffectiveDate('');
      setPlanBaseHash(nextHash);
      clearDraftEntriesByPrefixes(['plan:', 'planMeal:']);
      setRecOptionDrafts({});
      return;
    }
    if (!isPlanDirty) {
      setPlanDraft(JSON.parse(JSON.stringify(activeTraineePlan)));
      setPlanToleranceDraft(selectedTrainee.tolerancePercent ?? 10);
      setPlanBaseHash(nextHash);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePlanScopeKey, activeTraineePlan, selectedTrainee?.tolerancePercent, selectedTrainee?.enableWorkoutRestSplit]);

  useSpotUnsavedEditing('coach-template-plan-editor', isTemplateDirty || isPlanDirty);

  const handleSelectTrainee = (nextTraineeId: string): boolean => {
    if (nextTraineeId !== selectedTrainee?.id && isPlanDirty) {
      if (
        !confirmDanger(
          `ישנם שינויים שלא נשמרו בתוכנית התזונה של ${selectedTrainee?.name || 'המתאמן'}. לעבור ולהשליך שינויים?`
        )
      ) {
        return false;
      }
    }
    setSelectedTraineeId(nextTraineeId);
    return true;
  };

  const handleSwitchPlanDayType = (nextDayType: DayType) => {
    if (nextDayType !== editingDayType && isPlanDirty) {
      if (
        !confirmDanger(
          'ישנם שינויים שלא נשמרו בתוכנית היום הנוכחית. לעבור יום ולהשליך שינויים?'
        )
      ) {
        return;
      }
    }
    setEditingDayType(nextDayType);
  };

  const updatePlanDraftMeal = (
    mealId: string,
    field:
      | 'name'
      | 'timeHint'
      | 'calories'
      | 'protein'
      | 'carbs'
      | 'fat'
      | 'recommendedOptions',
    value: string | number
  ) => {
    setPlanDraft((prev) => ({
      ...prev,
      meals: prev.meals.map((m) => {
        if (m.id !== mealId) return m;
        if (field === 'recommendedOptions') {
          const opts = parseRecommendedOptionsText(String(value));
          return {
            ...m,
            recommendedOptions: opts.length > 0 ? opts : undefined,
          };
        }
        if (field === 'name' || field === 'timeHint') {
          return { ...m, [field]: String(value) };
        }
        return {
          ...m,
          targets: {
            ...m.targets,
            [field]: Math.max(0, Number(value) || 0),
          },
        };
      }),
    }));
  };

  const addMealToPlanDraft = () => {
    setPlanDraft((prev) => ({
      ...prev,
      meals: [
        ...prev.meals,
        {
          id: nextUniqueMealSlotId(prev.meals),
          name: `ארוחה ${prev.meals.length + 1}`,
          timeHint: '16:30',
          targets: { calories: 300, protein: 25, carbs: 30, fat: 8 },
        },
      ],
    }));
  };

  const removeMealFromPlanDraft = (mealId: string) => {
    if (!selectedTrainee || planDraft.meals.length <= 1) return;
    const meal = planDraft.meals.find((m) => m.id === mealId);
    const hasTodayItems =
      (selectedTrainee.logs?.[today]?.meals?.[mealId]?.items?.length || 0) > 0;
    const msg = hasTodayItems
      ? `להסיר את "${meal?.name || 'הארוחה'}" מהתפריט? תיעודי היום הקיימים בה יישמרו כ"ארוחה מתפריט קודם" וימשיכו להיחשב בסך היומי.`
      : `להסיר את "${meal?.name || 'הארוחה'}" מתוכנית התזונה?`;
    if (!confirmDanger(msg)) return;
    const effectiveDay: DayType = selectedTrainee.enableWorkoutRestSplit
      ? editingDayType
      : 'workout';
    const scopeKey = `${selectedTrainee.id}:${effectiveDay}:${mealId}`;
    clearDraftEntriesByPrefixes([`planMeal:${scopeKey}:`]);
    setRecOptionDrafts((prev) => {
      if (!(scopeKey in prev)) return prev;
      const next = { ...prev };
      delete next[scopeKey];
      return next;
    });
    setPlanDraft((prev) => ({
      ...prev,
      meals: prev.meals.filter((m) => m.id !== mealId),
    }));
  };

  const movePlanDraftMealSlot = (index: number, delta: -1 | 1) => {
    setPlanDraft((prev) => ({
      ...prev,
      meals: moveMealSlotInList(prev.meals, index, delta),
    }));
  };

  const handleCopyOppositeDayPlan = () => {
    if (!selectedTrainee || !selectedTrainee.enableWorkoutRestSplit) return;
    const sourceDay: DayType = editingDayType === 'workout' ? 'rest' : 'workout';
    const sourcePlan =
      sourceDay === 'rest'
        ? selectedTrainee.restTemplate
        : selectedTrainee.workoutTemplate;
    const sourceLabel = sourceDay === 'workout' ? 'יום אימון' : 'יום מנוחה';
    if (
      !sourcePlan ||
      !Array.isArray(sourcePlan.meals) ||
      sourcePlan.meals.length === 0
    ) {
      showToast(`תוכנית ה${sourceLabel} ריקה — אין ארוחות להעתיק`, true);
      return;
    }
    const targetLabel =
      editingDayType === 'workout' ? 'יום אימון' : 'יום מנוחה';
    if (
      !confirmDanger(
        `להעתיק את כל הארוחות, היעדים והאופציות מ${sourceLabel} אל טיוטת ${targetLabel}?`
      )
    ) {
      return;
    }
    const prefix = `planMeal:${selectedTrainee.id}:${editingDayType}:`;
    clearDraftEntriesByPrefixes([prefix]);
    setRecOptionDrafts((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(`${selectedTrainee.id}:${editingDayType}:`)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    const clonedMeals = JSON.parse(
      JSON.stringify(sourcePlan.meals)
    ) as MealTemplateSlot[];
    setPlanDraft((prev) => {
      const { sourceTemplateId: _dropSrc, ...restPrev } = prev;
      return {
        ...restPrev,
        dayType: editingDayType,
        description: sourcePlan.description || prev.description,
        meals: clonedMeals,
        customizedAfterAssign: true,
      };
    });
    showToast(
      `הארוחות והיעדים הועתקו מ${sourceLabel} — לחץ על "שמור תוכנית" כדי לשמור לשרת`
    );
  };

  const openSavePlanAsTemplateModal = () => {
    if (!selectedTrainee) return;
    const flushed = flushPlanDraftSnapshot(planDraft, planToleranceDraft);
    const effectiveDay: DayType = selectedTrainee.enableWorkoutRestSplit
      ? editingDayType
      : 'workout';
    setSavePlanAsTplModal({
      open: true,
      name: `${flushed.template.name || selectedTrainee.name} (תבנית)`.slice(0, 80),
      description:
        flushed.template.description || `נוצר מתפריט ${selectedTrainee.name}`,
      dayType: effectiveDay,
      overwriteExistingMatch: false,
    });
  };

  const handleConfirmSavePlanAsTemplate = () => {
    if (!selectedTrainee) return;
    const cleanName = savePlanAsTplModal.name.trim();
    if (!cleanName) {
      showToast('נא להזין שם לתבנית החדשה', true);
      return;
    }
    const normalizedClean = cleanName.replace(/\s+/g, ' ').toLowerCase();
    const sameNameExisting = templates.find(
      (t) =>
        (t.ownerCoachId || 'coach-admin') === currentUser.id &&
        t.name.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedClean
    );
    if (sameNameExisting && !savePlanAsTplModal.overwriteExistingMatch) {
      showToast(
        `כבר קיים טמפלייט בשם "${sameNameExisting.name}" — שנה שם או סמן עדכון קיים`,
        true
      );
      return;
    }
    const flushed = flushPlanDraftSnapshot(planDraft, planToleranceDraft);
    const strippedMeals = flushed.template.meals.map((m) => ({
      ...m,
      targets: { ...m.targets },
      ...(Array.isArray(m.recommendedOptions) && m.recommendedOptions.length > 0
        ? { recommendedOptions: [...m.recommendedOptions] }
        : {}),
    }));
    const targetTpl: NutritionTemplate = {
      id: sameNameExisting ? sameNameExisting.id : `tpl-${Date.now()}`,
      name: cleanName.slice(0, 80),
      description: savePlanAsTplModal.description.trim().slice(0, 300),
      dayType: savePlanAsTplModal.dayType,
      tolerancePercent: flushed.tolerancePercent,
      ownerCoachId: sameNameExisting
        ? sameNameExisting.ownerCoachId || currentUser.id
        : currentUser.id,
      meals: strippedMeals,
    };
    const saveOpts = sameNameExisting
      ? {
          expectedUpdatedAt: sameNameExisting.updatedAt,
          expectedBaseHash: computeNutritionTemplateConflictHash(sameNameExisting),
        }
      : undefined;
    void runBusy(
      'save-plan-as-tpl',
      async () => {
        const res = await onSaveTemplate(targetTpl, saveOpts);
        if (res && typeof res === 'object' && res.error) return res;
        if (res && typeof res === 'object' && res.conflict) {
          return {
            error:
              res.error ||
              'הטמפלייט הקיים עודכן במקביל. פתח מחדש או בחר שם אחר.',
          };
        }
        setSavePlanAsTplModal((prev) => ({
          ...prev,
          open: false,
          overwriteExistingMatch: false,
        }));
        return res;
      },
      sameNameExisting
        ? `התבנית "${targetTpl.name}" עודכנה בספריית הטמפלייטים!`
        : `התבנית "${targetTpl.name}" נשמרה בספריית הטמפלייטים תחת "האישיים שלי"!`
    );
  };

  const resetPlanDraft = () => {
    if (!selectedTrainee) return;
    clearDraftEntriesByPrefixes(['plan:', 'planMeal:']);
    setRecOptionDrafts({});
    setPlanDraft(JSON.parse(JSON.stringify(activeTraineePlan)));
    setPlanToleranceDraft(selectedTrainee.tolerancePercent ?? 10);
    showToast('השינויים בוטלו ושוחזרו לתוכנית השמורה');
  };

  const handleSaveTraineePlan = () => {
    if (!selectedTrainee) return;
    const effectiveDayType: DayType = selectedTrainee.enableWorkoutRestSplit
      ? editingDayType
      : 'workout';
    const flushed = flushPlanDraftSnapshot(planDraft, planToleranceDraft);
    if (!flushed.template.name.trim()) {
      showToast('נא להזין שם לתוכנית התזונה לפני השמירה', true);
      return;
    }
    const syncUnifiedRest =
      effectiveDayType === 'workout' && !selectedTrainee.enableWorkoutRestSplit;
    const todayKey = israelTodayKey();
    if (planEffectiveMode === 'date' && !planEffectiveDate) {
      showToast('נא לבחור תאריך שממנו השינוי חל', true);
      return;
    }
    const effectiveFrom: TargetEffectiveFrom =
      planEffectiveMode === 'all'
        ? 'all'
        : planEffectiveMode === 'date'
        ? normalizeTargetEffectiveFrom(planEffectiveDate, todayKey)
        : todayKey;
    if (
      planEffectiveMode === 'date' &&
      effectiveFrom !== planEffectiveDate
    ) {
      showToast(
        `אפשר לבחור תאריך עד ${TARGET_EFFECTIVE_MAX_PAST_DAYS} ימים אחורה ועד ${TARGET_EFFECTIVE_MAX_FUTURE_DAYS} ימים קדימה`,
        true
      );
      return;
    }
    clearDraftEntriesByPrefixes(['plan:', 'planMeal:']);
    setRecOptionDrafts({});
    setPlanDraft(flushed.template);
    setPlanToleranceDraft(flushed.tolerancePercent);
    const expectedHashSnapshot =
      planBaseHash ||
      computeTraineePlanConflictHash(
        activeTraineePlan,
        selectedTrainee.tolerancePercent,
        selectedTrainee.enableWorkoutRestSplit
      );
    void runBusy(
      'save-trainee-plan',
      async () => {
        const res = await onUpdateTraineePlan(
          selectedTrainee.id,
          effectiveDayType,
          flushed.template,
          flushed.tolerancePercent,
          { syncUnifiedRest, expectedBaseHash: expectedHashSnapshot, effectiveFrom }
        );
        if (res && typeof res === 'object' && res.conflict) {
          setPlanConflictModal({
            traineeId: selectedTrainee.id,
            traineeName: selectedTrainee.name,
            dayType: effectiveDayType,
            pendingTemplate: flushed.template,
            pendingTolerance: flushed.tolerancePercent,
            syncUnifiedRest,
            effectiveFrom,
            latestPlan: res.latestPlan,
            errorMessage:
              res.error ||
              'תוכנית המתאמן עודכנה על ידי מאמן אחר בזמן שערכת אותה.',
          });
          return undefined;
        }
        const savedTpl =
          res && typeof res === 'object' && 'template' in res && res.template
            ? res.template
            : flushed.template;
        const savedTol =
          res &&
          typeof res === 'object' &&
          'tolerancePercent' in res &&
          typeof res.tolerancePercent === 'number'
            ? res.tolerancePercent
            : flushed.tolerancePercent;
        setPlanDraft(JSON.parse(JSON.stringify(savedTpl)));
        setPlanToleranceDraft(savedTol);
        if (!res || typeof res !== 'object' || !res.error) {
          setPlanBaseHash(
            computeTraineePlanConflictHash(
              savedTpl,
              savedTol,
              Boolean(selectedTrainee.enableWorkoutRestSplit)
            )
          );
          showToast(
            effectiveFrom === 'all'
              ? `תוכנית התזונה של ${selectedTrainee.name} נשמרה, וחלה על כל הימים`
              : effectiveFrom === todayKey
              ? `תוכנית התזונה של ${selectedTrainee.name} נשמרה. ימים קודמים לא השתנו`
              : `תוכנית התזונה של ${selectedTrainee.name} נשמרה, וחלה מ־${effectiveFrom.split('-').reverse().join('/')}`
          );
          setPlanEffectiveMode('today');
          setPlanEffectiveDate('');
        }
        return res;
      }
    );
  };

  // סינון מתאמנים לפי קבוצה ולפי מאמן
  const filteredTrainees = trainees.filter((t) => {
    if (selectedGroupFilter === 'unassigned' && t.groupId) return false;
    if (
      selectedGroupFilter !== 'all' &&
      selectedGroupFilter !== 'unassigned' &&
      t.groupId !== selectedGroupFilter
    ) {
      return false;
    }

    if (selectedCoachFilter !== 'all') {
      if (
        t.primaryCoachId !== selectedCoachFilter &&
        !(t.sharedCoachIds || []).includes(selectedCoachFilter)
      ) {
        return false;
      }
    }

    if (rosterSearchQuery.trim()) {
      const q = rosterSearchQuery.trim().toLowerCase();
      const hit =
        t.name.toLowerCase().includes(q) ||
        (t.email || '').toLowerCase().includes(q) ||
        (t.phone || '').toLowerCase().includes(q);
      if (!hit) return false;
    }

    return true;
  });

  const activeGroupObj = groups.find((g) => g.id === selectedGroupFilter);

  return (
    <div className="coach-dashboard-root" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* תור אישור מתאמנים שנרשמו ללא קוד מאמן (גלוי למנהל הראשי בלבד) — design: AdminApprovals */}
      {pendingTrainees.length > 0 && (
        <section aria-label="ממתינים לאישור" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <h2 style={{ margin: 0, fontSize: 22, fontWeight: 700, lineHeight: 1.2 }}>ממתינים לאישור</h2>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
              נרשמו ללא קוד מאמן · <bdi className="ltr-num">{pendingTrainees.length}</bdi>
            </span>
          </div>
          <span style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.45 }}>
            בחר לאיזה מאמן לשייך כל מתאמן ולחץ על אישור כדי לפתוח לו גישה.
          </span>
          {pendingTrainees.map((p) => {
            const targetCoach = pendingAssignCoachMap[p.id] || p.primaryCoachId || 'coach-admin';
            const initials = p.name
              .trim()
              .split(/\s+/)
              .map((w) => w[0])
              .join('')
              .slice(0, 2);
            return (
              <article
                key={p.id}
                style={{
                  background: 'var(--card)',
                  border: '1px solid var(--line)',
                  borderRadius: 24,
                  padding: '14px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  boxShadow: 'var(--card-shadow)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span
                    aria-hidden
                    style={{
                      width: 42,
                      height: 42,
                      borderRadius: 999,
                      background: 'var(--surface-3)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 13,
                      fontWeight: 700,
                      flex: 'none',
                    }}
                  >
                    {initials}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                    <span style={{ fontSize: 15, fontWeight: 600 }}>{p.name}</span>
                    <bdi dir="ltr" style={{ fontSize: 13, color: 'var(--text-2)', textAlign: 'start', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {p.email}
                    </bdi>
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
                  {isSuperAdmin && (
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Select
                        aria-label="שיוך למאמן"
                        value={targetCoach}
                        onChange={(val) =>
                          val && setPendingAssignCoachMap((prev) => ({ ...prev, [p.id]: val }))
                        }
                        data={coachDirectory.map((c) => ({ value: c.id, label: `מאמן: ${c.name}` }))}
                        allowDeselect={false}
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={isBusy(`approve-${p.id}`)}
                    onClick={() =>
                      runBusy(
                        `approve-${p.id}`,
                        () => onUpdateTraineeStatus(p.id, 'active', targetCoach),
                        `${p.name} אושר ושויך למאמן ${getCoachNameById(targetCoach)}!`
                      )
                    }
                    className="btn-volt"
                    style={{
                      height: 52,
                      padding: '0 18px',
                      fontSize: 14,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      flex: isSuperAdmin ? 'none' : 1,
                    }}
                  >
                    {isBusy(`approve-${p.id}`) ? <BusyIcon size={15} /> : <Check size={15} />}
                    <span>{isBusy(`approve-${p.id}`) ? 'מאשר...' : 'אשר ושייך'}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </section>
      )}

      {/* סרגל ניווט ראשי של הדשבורד */}
      <div
        className="pro-card coach-nav-card"
        style={{
          padding: '14px 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div
          className="coach-nav-tabs"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          {[
            {
              id: 'roster',
              label: `מתאמנים וקבוצות (${trainees.length})`,
              icon: Users,
              show: true,
            },
            {
              id: 'inspector',
              label: `תוכנית ויומן (${selectedTrainee?.name || 'ללא מתאמן'})${
                totalPendingMealQuestions > 0
                  ? ` · ${totalPendingMealQuestions}`
                  : ''
              }`,
              icon: Sliders,
              show: true,
            },
            {
              id: 'templates',
              label: `ספריית טמפלייטים (${templates.length})`,
              icon: LayoutTemplate,
              show: true,
            },
            {
              id: 'users',
              label: `חשבונות מתאמנים ושיתוף`,
              icon: ShieldCheck,
              show: true,
            },
            {
              id: 'coaches',
              label: `ניהול מאמנים (${coaches.length})`,
              icon: Crown,
              show: isSuperAdmin, // מוצג אך ורק למנהל הראשי!
            },
            {
              id: 'scrapers',
              label: scraperReport
                ? scraperReport.totalBroken > 0
                  ? `סקרייפרים (${scraperReport.totalBroken} שבור)`
                  : `סקרייפרים ומאגר (${scraperReport.totalHealthy}/${scraperReport.results.length} תקין)`
                : scraperLoading
                  ? 'בודק סקרייפרים...'
                  : 'סקרייפרים ורשתות שיווק',
              icon: Globe,
              show: isSuperAdmin, // בדיקה אוטומטית אצל מנהל המערכת!
            },
            {
              id: 'monitoring',
              label: 'ניטור ומערכת',
              icon: Activity,
              show: isSuperAdmin,
            },
          ]
            .filter((t) => t.show)
            .map((tab) => {
              const Icon = tab.icon;
              const active = activeSection === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() =>
                    setActiveSection(
                      tab.id as
                        | 'roster'
                        | 'templates'
                        | 'inspector'
                        | 'users'
                        | 'coaches'
                        | 'scrapers'
                        | 'monitoring'
                    )
                  }
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '9px 15px',
                    borderRadius: 18,
                    border: active ? '1px solid var(--sel-border)'
                      : '1px solid transparent',
                    background: active ? 'var(--sel-bg)'
                      : 'transparent',
                    color: active ? 'var(--sel-text)'
                      : 'var(--text-secondary)',
                    fontSize: 13,
                    fontWeight: 700,
                    cursor: 'pointer',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <Icon size={15} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
        </div>

        <div className="coach-nav-tabs" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => setCoachAlertsModalOpen(true)}
            className="btn-surface"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '9px 14px',
              fontSize: 13,
              cursor: 'pointer',
              borderColor: coachAlertsDeviceReady
                ? 'var(--surface-2)'
                : undefined,
            }}
          >
            <BellRing
              size={14}
              color={
                coachAlertsDeviceReady
                  ? 'var(--accent-volt)'
                  : 'var(--text-secondary)'
              }
            />
            <span>
              התראות בזמן אמת
              {followedTraineesCount > 0 ? ` (${followedTraineesCount})` : ''}
            </span>
          </button>

          {onOpenCoachOnboarding && (
            <button
              onClick={onOpenCoachOnboarding}
              className="btn-surface"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '9px 14px',
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              <Sliders size={14} />
              <span>הגדרות פרופיל מאמן</span>
            </button>
          )}

          <button
            onClick={() => setNewGroupModal(true)}
            className="btn-surface"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '9px 14px',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            <FolderPlus size={15} color="currentColor" />
            <span>+ קבוצה חדשה</span>
          </button>

          <button
            onClick={() => setNewTraineeModal(true)}
            className="btn-volt"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '9px 18px',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            <UserPlus size={15} />
            <span>+ מתאמן חדש</span>
          </button>
        </div>
      </div>

      {isSuperAdmin &&
        healthPulseAlert &&
        !healthAlertDismissed &&
        activeSection !== 'monitoring' && (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              padding: '10px 14px',
              marginBottom: 14,
              borderRadius: 18,
              background:
                healthPulseAlert.dbErrors24h > 0
                  ? 'rgba(239, 68, 68, 0.12)'
                  : 'rgba(245, 158, 11, 0.12)',
              border:
                healthPulseAlert.dbErrors24h > 0
                  ? '1px solid rgba(239, 68, 68, 0.4)'
                  : '1px solid rgba(245, 158, 11, 0.4)',
              fontSize: 13,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <AlertTriangle
                size={16}
                color={
                  healthPulseAlert.dbErrors24h > 0
                    ? 'var(--danger-text, #ef4444)'
                    : 'var(--warn-text, #d97706)'
                }
              />
              <strong>התראת תשתית וביצועים (24 שעות אחרונות):</strong>
              <span>
                {[
                  healthPulseAlert.dbErrors24h > 0
                    ? `${healthPulseAlert.dbErrors24h} שגיאות DB/שרת`
                    : null,
                  healthPulseAlert.slowData24h > 0
                    ? `${healthPulseAlert.slowData24h} טעינות /api/data איטיות (>3.5s)`
                    : null,
                  healthPulseAlert.heavyPayload24h > 0
                    ? `${healthPulseAlert.heavyPayload24h} סנכרונים כבדים (שיא ${healthPulseAlert.maxPayloadKB24h} KB)`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn-surface"
                onClick={() => {
                  setMonitoringTabRequest({ tab: 'diagnostics', nonce: Date.now() });
                  setActiveSection('monitoring');
                }}
                style={{
                  padding: '6px 12px',
                  fontSize: 12,
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                פתח אבחון וניתוקים
              </button>
              <button
                type="button"
                aria-label="סגור התראת מערכת"
                onClick={() => setHealthAlertDismissed(true)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--text-secondary)',
                  fontSize: 14,
                  fontWeight: 800,
                  cursor: 'pointer',
                  padding: '4px 6px',
                }}
              >
                ✕
              </button>
            </div>
          </div>
        )}

      {/* Mobile-only floating coach dock (desktop keeps the top navigation) */}
      <div className="only-mobile">
        <GlassDock
          ariaLabel="ניווט מאמן"
          tabs={[
            { id: 'roster', label: 'מתאמנים', icon: <Users size={22} strokeWidth={1.8} /> },
            { id: 'templates', label: 'טמפלייטים', icon: <LayoutTemplate size={22} strokeWidth={1.8} /> },
            { id: 'users', label: 'חשבונות', icon: <ShieldCheck size={22} strokeWidth={1.8} /> },
          ]}
          active={activeSection}
          onChange={(id) => setActiveSection(id as 'roster' | 'templates' | 'users')}
          action={{
            label: 'מתאמן חדש',
            icon: <UserPlus size={26} strokeWidth={2.2} />,
            onClick: () => setNewTraineeModal(true),
          }}
        />
      </div>

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            bottom: 24,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 400,
            maxWidth: 'calc(100% - 32px)',
            padding: '12px 18px',
            borderRadius: 20,
            background: 'var(--card)',
            border: toastIsError
              ? '1px solid rgba(239, 68, 68, 0.55)'
              : '1px solid var(--line-2)',
            color: toastIsError ? 'var(--status-danger)' : 'var(--text)',
            fontSize: 13,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            boxShadow: 'var(--glass-shadow)',
          }}
        >
          {toastIsError ? <AlertTriangle size={16} /> : <Check size={16} />}
          <span>{toastMessage}</span>
        </div>
      )}

      {/* ===================================================================== */}
      {/* תצוגה 1: מצבת מתאמנים, סינון לפי קבוצות ופעולות קבוצתיות              */}
      {/* ===================================================================== */}
      {activeSection === 'roster' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* סרגל סינון קבוצות מתאמנים + סינון לפי מאמן (למנהל ראשי) */}
          <header style={{ display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
              שלום, {currentUser.name.trim().split(/\s+/)[0]}
            </span>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, lineHeight: 1.2 }}>המתאמנים שלי</h1>
          </header>

          {/* Super admin: catalog value fixes / source changes waiting for a decision (in-app inbox + badge) */}
          {isSuperAdmin && <AdminCatalogVerifiedCard />}

          {/* שיחות ממתאמנים — אינבוקס מרכזי מאוחד על בסיס chatSummary מהרוסטר (0 קריאות נוספות) */}
          {(coachInboxItems.length > 0 || totalUnreadMessages > 0) && (() => {
            const visibleInbox = inboxUnreadOnly
              ? coachInboxItems.filter((it) => it.unreadCount > 0)
              : coachInboxItems;
            return (
              <section
                aria-label="שיחות ממתאמנים"
                className="pro-card"
                style={{
                  padding: '14px 16px',
                  borderRadius: 24,
                  border:
                    totalUnreadMessages > 0
                      ? '1.5px solid var(--accent-soft)'
                      : '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setInboxExpanded((v) => !v)}
                    style={{
                      border: 0,
                      background: 'transparent',
                      padding: 0,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      color: 'var(--text)',
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                    }}
                  >
                    <MessageSquare
                      size={17}
                      color={totalUnreadMessages > 0 ? 'var(--accent-volt)' : 'currentColor'}
                    />
                    <span style={{ fontSize: 15.5, fontWeight: 800 }}>
                      שיחות ממתאמנים ({coachInboxItems.length})
                    </span>
                    {totalUnreadMessages > 0 && (
                      <span
                        className="num-mono"
                        style={{
                          padding: '2px 8px',
                          borderRadius: 999,
                          fontSize: 11.5,
                          fontWeight: 800,
                          background: 'var(--accent-volt)',
                          color: '#050608',
                        }}
                      >
                        {totalUnreadMessages} חדשות
                      </span>
                    )}
                    {inboxExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </button>

                  {inboxExpanded && totalUnreadMessages > 0 && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        onClick={() => setInboxUnreadOnly(false)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: 999,
                          fontSize: 12,
                          fontWeight: 700,
                          border: !inboxUnreadOnly ? '1px solid var(--sel-border)' : '1px solid var(--line)',
                          background: !inboxUnreadOnly ? 'var(--sel-bg)' : 'transparent',
                          color: !inboxUnreadOnly ? 'var(--sel-text)' : 'var(--text-2)',
                          cursor: 'pointer',
                          fontFamily: 'inherit',
                        }}
                      >
                        הכל ({coachInboxItems.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setInboxUnreadOnly(true)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: 999,
                          fontSize: 12,
                          fontWeight: 700,
                          border: inboxUnreadOnly ? '1px solid var(--sel-border)' : '1px solid var(--line)',
                          background: inboxUnreadOnly ? 'var(--sel-bg)' : 'transparent',
                          color: inboxUnreadOnly ? 'var(--sel-text)' : 'var(--text-2)',
                          cursor: 'pointer',
                          fontFamily: 'inherit',
                        }}
                      >
                        לא נקראו ({coachInboxItems.filter((x) => x.unreadCount > 0).length})
                      </button>
                    </div>
                  )}
                </div>

                {inboxExpanded && (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))',
                      gap: 8,
                      maxHeight: 260,
                      overflowY: 'auto',
                    }}
                  >
                    {visibleInbox.slice(0, 18).map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => openInboxConversation(item)}
                        style={{
                          textAlign: 'right',
                          background: item.unreadCount > 0 ? 'var(--surface-2)' : 'var(--card)',
                          border:
                            item.unreadCount > 0
                              ? '1px solid var(--accent-soft)'
                              : '1px solid var(--line)',
                          borderRadius: 16,
                          padding: '10px 12px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          cursor: 'pointer',
                          fontFamily: 'inherit',
                        }}
                      >
                        <span
                          aria-hidden
                          style={{
                            width: 34,
                            height: 34,
                            borderRadius: 999,
                            background: 'var(--surface-3)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontWeight: 800,
                            fontSize: 12.5,
                            flexShrink: 0,
                          }}
                        >
                          {item.traineeAvatar}
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 6,
                            }}
                          >
                            <span style={{ fontSize: 13.5, fontWeight: 800, color: 'var(--text)' }}>
                              {item.traineeName}
                            </span>
                            {item.unreadCount > 0 ? (
                              <span
                                className="num-mono"
                                style={{
                                  padding: '1px 7px',
                                  borderRadius: 999,
                                  fontSize: 11,
                                  fontWeight: 800,
                                  background: 'var(--accent-volt)',
                                  color: '#050608',
                                  flexShrink: 0,
                                }}
                              >
                                חדש ({item.unreadCount})
                              </span>
                            ) : (
                              <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                                {item.totalCount} הודעות
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 1 }}>
                            {item.targetLabel}
                          </div>
                          {item.lastPreview && (
                            <div
                              style={{
                                fontSize: 12,
                                color: 'var(--text-3)',
                                marginTop: 2,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {item.lastSenderName ? `${item.lastSenderName}: ` : ''}
                              {item.lastPreview}
                            </div>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            );
          })()}
          <div
            className="pro-card coach-filter-card"
            style={{
              padding: '12px 18px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div
              className="coach-filter-groups"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <span
                className="only-desktop"
                style={{
                  fontSize: 13,
                  fontWeight: 700,
                  color: 'var(--text-muted)',
                  marginLeft: 4,
                }}
              >
                קבוצות:
              </span>

              <button
                onClick={() => setSelectedGroupFilter('all')}
                style={{
                  padding: '6px 12px',
                  borderRadius: 999,
                  border:
                    selectedGroupFilter === 'all' ? '1px solid var(--sel-border)'
                      : '1px solid var(--line-2)',
                  background:
                    selectedGroupFilter === 'all' ? 'var(--sel-bg)'
                      : 'transparent',
                  color:
                    selectedGroupFilter === 'all' ? 'var(--sel-text)'
                      : 'var(--text-secondary)',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                הכל ({trainees.length})
              </button>

              {groups.map((grp) => {
                const count = trainees.filter(
                  (t) => t.groupId === grp.id
                ).length;
                const active = selectedGroupFilter === grp.id;
                return (
                  <button
                    key={grp.id}
                    onClick={() => setSelectedGroupFilter(grp.id)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 12px',
                      borderRadius: 999,
                      border: active ? '1px solid var(--sel-border)' : '1px solid var(--line-2)',
                      background: active ? 'var(--sel-bg)' : 'transparent',
                      color: active ? 'var(--sel-text)' : 'var(--text)',
                      fontSize: 13,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: grp.color,
                      }}
                    />
                    <span>
                      {grp.name} ({count})
                    </span>
                  </button>
                );
              })}

              <button
                onClick={() => setSelectedGroupFilter('unassigned')}
                style={{
                  padding: '6px 12px',
                  borderRadius: 999,
                  border:
                    selectedGroupFilter === 'unassigned' ? '1px solid var(--sel-border)'
                      : '1px solid var(--line-2)',
                  background:
                    selectedGroupFilter === 'unassigned' ? 'var(--sel-bg)'
                      : 'transparent',
                  color:
                    selectedGroupFilter === 'unassigned' ? 'var(--sel-text)'
                      : 'var(--text-secondary)',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                ללא קבוצה ({trainees.filter((t) => !t.groupId).length})
              </button>
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <TextInput
                size="xs"
                w={195}
                placeholder="חיפוש לפי שם / אימייל / טלפון..."
                leftSection={<Search size={13} />}
                value={rosterSearchQuery}
                onChange={(e) => setRosterSearchQuery(e.currentTarget.value)}
              />

              {isSuperAdmin && coachDirectory.length > 1 && (
                <Select
                  size="xs"
                  w={185}
                  placeholder="סנן לפי מאמן אחראי"
                  value={selectedCoachFilter}
                  onChange={(val) => setSelectedCoachFilter(val || 'all')}
                  data={[
                    { value: 'all', label: 'כל המאמנים במערכת' },
                    ...coachDirectory.map((c) => ({
                      value: c.id,
                      label: `מאמן: ${c.name}`,
                    })),
                  ]}
                />
              )}
            </div>
          </div>

          {/* סרגל פעולות קבוצתיות (מופיע כשנבחרה קבוצה ספציפית) */}
          {activeGroupObj && (
            <div
              className="pro-card coach-group-actions"
              style={{
                padding: 16,
                borderRadius: 26,
                borderColor: activeGroupObj.color,
                background: 'var(--card)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 14,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Layers size={18} color={activeGroupObj.color} />
                <div>
                  <div style={{ fontSize: 14, fontWeight: 800 }}>
                    פעולות קבוצתיות על &ldquo;{activeGroupObj.name}&rdquo; (
                    {filteredTrainees.length} מתאמנים)
                  </div>
                  <div
                    style={{ fontSize: 13, color: 'var(--text-secondary)' }}
                  >
                    החל טמפלייט תזונה או שתף מאמן נוסף על כל חברי הקבוצה בלחיצה
                    אחת
                  </div>
                </div>
              </div>

              <div
                className="coach-group-controls"
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                {(() => {
                  const groupMembers = trainees.filter(
                    (t) => t.groupId === activeGroupObj.id
                  );
                  const groupNoSplitCount = groupMembers.filter(
                    (t) => !t.enableWorkoutRestSplit
                  ).length;
                  const bulkTplList =
                    templates.length > 0 ? templates : DEFAULT_TEMPLATES;
                  const needsBulkSplitWarning =
                    bulkDayType === 'rest' && groupNoSplitCount > 0;
                  return (
                    <>
                      <Select
                        size="xs"
                        label="בחר טמפלייט להחלה קבוצתית"
                        w={200}
                        value={bulkTplId}
                        onChange={(val) => val && setBulkTplId(val)}
                        data={bulkTplList.map((t) => ({
                          value: t.id,
                          label: t.name,
                        }))}
                      />
                      <Select
                        size="xs"
                        label="עבור יום"
                        w={110}
                        value={bulkDayType}
                        onChange={(val) =>
                          val && setBulkDayType(val as DayType)
                        }
                        data={[
                          { value: 'workout', label: 'יום אימון' },
                          { value: 'rest', label: 'יום מנוחה' },
                        ]}
                      />
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                          justifyContent: 'center',
                        }}
                      >
                        <Checkbox
                          size="xs"
                          checked={bulkApplyTolerance}
                          onChange={(e) =>
                            setBulkApplyTolerance(e.currentTarget.checked)
                          }
                          label="החל גמישות (%)"
                        />
                        {needsBulkSplitWarning && (
                          <Checkbox
                            size="xs"
                            color="orange"
                            checked={bulkEnableSplitIfRest}
                            onChange={(e) =>
                              setBulkEnableSplitIfRest(e.currentTarget.checked)
                            }
                            label={`הפעל פיצול אימון/מנוחה (${groupNoSplitCount} ללא פיצול)`}
                          />
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={isBusy('bulk-assign')}
                        onClick={() => {
                          if (groupMembers.length === 0) {
                            showToast('אין מתאמנים בקבוצה זו כרגע', true);
                            return;
                          }
                          if (needsBulkSplitWarning && !bulkEnableSplitIfRest) {
                            showToast(
                              'למתאמנים בקבוצה זו תפריט אחיד. סמן הפעלת פיצול או בחר יום אימון.',
                              true
                            );
                            return;
                          }
                          const selectedBulkTpl =
                            bulkTplList.find((t) => t.id === bulkTplId) ||
                            bulkTplList[0];
                          const customNames = groupMembers
                            .filter((m) => {
                              const relevantPlan =
                                bulkDayType === 'workout'
                                  ? m.workoutTemplate
                                  : m.enableWorkoutRestSplit
                                  ? m.restTemplate
                                  : m.workoutTemplate;
                              return isTraineePlanLikelyCustomized(
                                relevantPlan,
                                bulkTplList
                              );
                            })
                            .map((m) => m.name);
                          setBulkSkipCustomized(customNames.length > 0);
                          setBulkConfirmState({
                            groupId: activeGroupObj.id,
                            groupName: activeGroupObj.name,
                            templateId: bulkTplId,
                            templateName: selectedBulkTpl?.name || 'טמפלייט',
                            dayType: bulkDayType,
                            enableSplitIfRest:
                              needsBulkSplitWarning && bulkEnableSplitIfRest,
                            applyTemplateTolerance: bulkApplyTolerance,
                            totalCount: groupMembers.length,
                            customNames,
                          });
                        }}
                        className="btn-volt"
                        style={{
                          padding: '7px 14px',
                          fontSize: 13,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        {isBusy('bulk-assign') && <BusyIcon size={13} />}
                        <span>
                          {isBusy('bulk-assign')
                            ? 'מחיל...'
                            : 'החל טמפלייט לקבוצה'}
                        </span>
                      </button>
                    </>
                  );
                })()}

                {coachDirectory.length > 1 && (
                  <>
                    <Select
                      size="xs"
                      label="שתף קבוצה עם מאמן"
                      w={150}
                      placeholder="בחר מאמן שותף"
                      value={bulkShareCoachId}
                      onChange={(val) => setBulkShareCoachId(val || '')}
                      data={coachDirectory
                        .filter((c) => c.id !== currentUser.id)
                        .map((c) => ({
                          value: c.id,
                          label: c.name,
                        }))}
                    />
                    <button
                      disabled={!bulkShareCoachId || isBusy('bulk-share')}
                      onClick={() => {
                        if (!bulkShareCoachId) return;
                        runBusy(
                          'bulk-share',
                          () =>
                            onBulkGroupShareCoach(
                              activeGroupObj.id,
                              bulkShareCoachId
                            ),
                          `כל מתאמני קבוצת "${activeGroupObj.name}" שותפו עם ${getCoachNameById(
                            bulkShareCoachId
                          )}!`
                        );
                      }}
                      className="btn-surface"
                      style={{
                        padding: '7px 12px',
                        fontSize: 13,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      {isBusy('bulk-share') && <BusyIcon size={13} />}
                      <span>
                        {isBusy('bulk-share') ? 'משתף...' : 'שתף קבוצה'}
                      </span>
                    </button>
                  </>
                )}

                {(isSuperAdmin ||
                  activeGroupObj.ownerCoachId === currentUser.id) && (
                  <button
                    title="מחק קבוצה (המתאמנים לא יימחקו)"
                    disabled={isBusy(`del-group-${activeGroupObj.id}`)}
                    onClick={async () => {
                      if (
                        !confirmDanger(
                          `למחוק את הקבוצה "${activeGroupObj.name}"? המתאמנים שבקבוצה יישארו במערכת.`
                        )
                      ) {
                        return;
                      }
                      const ok = await runBusy(
                        `del-group-${activeGroupObj.id}`,
                        () => onDeleteGroup(activeGroupObj.id),
                        `הקבוצה "${activeGroupObj.name}" הוסרה`
                      );
                      if (ok) setSelectedGroupFilter('all');
                    }}
                    className="btn-surface"
                    style={{
                      padding: '7px 10px',
                      cursor: 'pointer',
                    }}
                  >
                    {isBusy(`del-group-${activeGroupObj.id}`) ? (
                      <BusyIcon size={14} />
                    ) : (
                      <Trash2 size={14} color="#ef4444" />
                    )}
                  </button>
                )}
              </div>

              <div style={{ width: '100%', marginTop: 10 }}>
                <QuickChipsAdminPanel
                  scope="group"
                  groupId={activeGroupObj.id}
                  title={`צ׳יפים מהירים לקבוצת "${activeGroupObj.name}"`}
                  subtitle="הוסף צ׳יפים קבוצתיים (רטבים/כמויות/הרגלי בישול) שיוצגו בקליק אחד לכל מתאמני הקבוצה במסך זיהוי ה-AI."
                  chips={activeGroupObj.customQuickChips || []}
                  onManageQuickChips={onManageQuickChips}
                />
              </div>
            </div>
          )}

          {/* סרגל החלפת תצוגה כרטיסיות / טבלה (ברירת מחדל כרטיסיות במובייל) */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 10,
              gap: 8,
            }}
          >
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)' }}>
              {filteredTrainees.length} מתאמנים מוצגים
            </span>
            <div
              style={{
                display: 'inline-flex',
                background: 'var(--surface-2)',
                border: '1px solid var(--line-2)',
                borderRadius: 16,
                padding: 3,
                gap: 2,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setRosterViewMode('cards');
                  setRosterViewPinned(true);
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '5px 9px',
                  borderRadius: 7,
                  border: 'none',
                  background:
                    rosterViewMode === 'cards' ? 'var(--sel-bg)' : 'transparent',
                  color:
                    rosterViewMode === 'cards' ? 'var(--sel-text)' : 'var(--text-secondary)',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <LayoutGrid size={12} />
                <span>כרטיסיות</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setRosterViewMode('table');
                  setRosterViewPinned(true);
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '5px 9px',
                  borderRadius: 7,
                  border: 'none',
                  background:
                    rosterViewMode === 'table' ? 'var(--sel-bg)' : 'transparent',
                  color:
                    rosterViewMode === 'table' ? 'var(--sel-text)' : 'var(--text-secondary)',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <Table2 size={12} />
                <span>טבלה</span>
              </button>
            </div>
          </div>

          {rosterViewMode === 'cards' ? (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
                gap: 12,
              }}
            >
              {filteredTrainees.length === 0 ? (
                <div
                  className="pro-card"
                  style={{
                    padding: 28,
                    textAlign: 'center',
                    color: 'var(--text-muted)',
                    fontSize: 13,
                  }}
                >
                  אין מתאמנים בקטגוריה זו כרגע. לחץ על &ldquo;+ מתאמן חדש&rdquo; למעלה כדי להוסיף.
                </div>
              ) : (
                filteredTrainees.map((t) => {
                  const st = getTraineeStatus(t);
                  const calPct = Math.min(
                    100,
                    Math.round(
                      (st.consumed.calories / Math.max(1, st.target.calories)) * 100
                    )
                  );
                  const isOwner = isOwnerOfTrainee(t);
                  const groupObj = groups.find((g) => g.id === t.groupId);
                  const pendingQ = unreadCountByTraineeId[t.id] || 0;

                  const iconBtn: React.CSSProperties = {
                    width: 44,
                    height: 44,
                    borderRadius: 999,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    flex: 'none',
                  };
                  const pushReady =
                    (t.fcmTokens?.length || 0) + (t.webPushSubscriptions?.length || 0) > 0;
                  return (
                    <article
                      key={t.id}
                      style={{
                        background: 'var(--card)',
                        border: '1px solid var(--line)',
                        borderRadius: 28,
                        padding: 16,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 12,
                        boxShadow: 'var(--card-shadow)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span
                          aria-hidden
                          style={{
                            width: 44,
                            height: 44,
                            borderRadius: 999,
                            background: 'var(--surface-3)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontWeight: 700,
                            fontSize: 15,
                            flex: 'none',
                          }}
                        >
                          {t.avatar}
                        </span>
                        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                          <span style={{ fontSize: 17, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {t.name}
                          </span>
                          <span style={{ fontSize: 13, color: 'var(--text-2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {groupObj ? groupObj.name : 'ללא קבוצה'}
                            {groupObj ? ` · ראשי: ${getCoachNameById(t.primaryCoachId)}` : ''}
                          </span>
                        </span>
                        {pendingQ > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const firstUnread = coachInboxItems.find(
                                (it) => it.traineeId === t.id && it.unreadCount > 0
                              );
                              if (firstUnread) {
                                openInboxConversation(firstUnread);
                              } else {
                                if (!handleSelectTrainee(t.id)) return;
                                setActiveSection('inspector');
                              }
                            }}
                            aria-label={`${pendingQ} הודעות חדשות בצ׳אט`}
                            style={{
                              height: 28,
                              padding: '0 10px',
                              borderRadius: 999,
                              background: 'var(--accent)',
                              color: 'var(--on-accent)',
                              border: 'none',
                              fontFamily: 'inherit',
                              fontSize: 13,
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              cursor: 'pointer',
                              flex: 'none',
                            }}
                          >
                            <MessageCircle size={12} />
                            <bdi className="ltr-num">{pendingQ}</bdi> הודעות
                          </button>
                        ) : (
                          <span
                            style={{
                              height: 26,
                              padding: '0 10px',
                              borderRadius: 999,
                              background: 'var(--surface-2)',
                              color: st.statusColor,
                              fontSize: 13,
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              whiteSpace: 'nowrap',
                              flex: 'none',
                            }}
                          >
                            {st.label} (<bdi className="ltr-num">{st.loggedMealsCount}/{st.totalMeals}</bdi>)
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 13, color: 'var(--text-2)' }}>
                          <span>ביצוע היום</span>
                          <span>
                            <bdi dir="ltr" className="num-mono ltr-num" style={{ color: 'var(--text)', fontWeight: 600 }}>
                              {st.consumed.calories}
                            </bdi>{' '}
                            /{' '}
                            <bdi dir="ltr" className="num-mono ltr-num">{st.target.calories}</bdi> קק״ל ·{' '}
                            <span style={{ color: 'var(--macro-protein)' }}>
                              ח׳ <bdi dir="ltr" className="num-mono ltr-num">{st.consumed.protein}</bdi>
                            </span>
                          </span>
                        </div>
                        <div style={{ height: 6, background: 'var(--surface-3)', borderRadius: 999, overflow: 'hidden' }}>
                          <div style={{ height: '100%', width: `${calPct}%`, background: 'var(--accent)', borderRadius: 999 }} />
                        </div>
                      </div>

                      <Select
                        aria-label="קבוצה"
                        placeholder="ללא קבוצה"
                        value={t.groupId || ''}
                        allowDeselect={false}
                        onChange={(val) => onUpdateTraineeGroup(t.id, val ? val : undefined)}
                        data={[{ value: '', label: 'ללא קבוצה' }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
                      />

                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        {isOwner && (
                          <button
                            type="button"
                            className="glass"
                            aria-label="שתף מתאמן עם מאמנים נוספים"
                            onClick={() => {
                              setSharingModalTrainee(t);
                              setSharingPrimaryId(t.primaryCoachId || 'coach-admin');
                              setSharingCollaboratorIds(t.sharedCoachIds || []);
                            }}
                            style={iconBtn}
                          >
                            <Share2 size={18} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="glass"
                          aria-label="תצוגת מובייל של המתאמן"
                          onClick={() => onPreviewTraineeMobile(t.id)}
                          style={iconBtn}
                        >
                          <ArrowUpLeft size={18} />
                        </button>
                        <button
                          type="button"
                          className="glass"
                          aria-label="שלח פוש אישי למתאמן"
                          onClick={() => openPushModalForTrainee(t.id)}
                          style={{ ...iconBtn, color: pushReady ? 'var(--text)' : 'var(--text-2)' }}
                        >
                          <Bell size={18} />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (!handleSelectTrainee(t.id)) return;
                            setActiveSection('inspector');
                          }}
                          className="btn-volt"
                          style={{ flex: 1, height: 44, fontSize: 15, cursor: 'pointer' }}
                        >
                          תפריט ויומן
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          ) : (
            <div className="pro-card" style={{ overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  textAlign: 'right',
                }}
              >
                <thead>
                  <tr
                    style={{
                      borderBottom: '1px solid var(--line)',
                      color: 'var(--text-muted)',
                      fontSize: 13,
                      fontWeight: 700,
                    }}
                  >
                    <th style={{ padding: '14px 20px' }}>מתאמן</th>
                    <th style={{ padding: '14px 12px' }}>קבוצה</th>
                    <th style={{ padding: '14px 12px' }}>
                      מאמן ראשי ושותפים
                    </th>
                    <th style={{ padding: '14px 12px' }}>ביצוע יומי</th>
                    <th style={{ padding: '14px 12px' }}>קלוריות ומאקרו</th>
                    <th style={{ padding: '14px 20px', textAlign: 'left' }}>
                      פעולות
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTrainees.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        style={{
                          padding: 32,
                          textAlign: 'center',
                          color: 'var(--text-muted)',
                          fontSize: 13,
                        }}
                      >
                        אין מתאמנים בקטגוריה זו כרגע. לחץ על &ldquo;+ מתאמן
                        חדש&rdquo; למעלה כדי להוסיף.
                      </td>
                    </tr>
                  ) : (
                    filteredTrainees.map((t) => {
                      const st = getTraineeStatus(t);
                      const calPct = Math.min(
                        100,
                        Math.round(
                          (st.consumed.calories /
                            Math.max(1, st.target.calories)) *
                            100
                        )
                      );
                      const isOwner = isOwnerOfTrainee(t);
                      const sharedNames = (t.sharedCoachIds || []).map((id) =>
                        getCoachNameById(id)
                      );

                      return (
                        <tr
                          key={t.id}
                          style={{
                            borderBottom: '1px solid var(--line)',
                          }}
                        >
                          <td style={{ padding: '14px 20px' }}>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 10,
                              }}
                            >
                              <div
                                style={{
                                  width: 34,
                                  height: 34,
                                  borderRadius: '50%',
                                  background: 'var(--bg-surface-3)',
                                  border: '1px solid var(--border-strong)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontWeight: 800,
                                  fontSize: 13,
                                  color: 'var(--accent-volt)',
                                }}
                              >
                                {t.avatar}
                              </div>
                              <div>
                                <div style={{ fontSize: 14, fontWeight: 800 }}>
                                  {t.name}
                                </div>
                                <div
                                  className="num-mono"
                                  style={{
                                    fontSize: 13,
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {t.email}
                                </div>
                                {(() => {
                                  const pendingQ = unreadCountByTraineeId[t.id] || 0;
                                  if (pendingQ === 0) return null;
                                  return (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const firstUnread = coachInboxItems.find(
                                          (it) => it.traineeId === t.id && it.unreadCount > 0
                                        );
                                        if (firstUnread) {
                                          openInboxConversation(firstUnread);
                                        } else {
                                          if (!handleSelectTrainee(t.id)) return;
                                          setActiveSection('inspector');
                                        }
                                      }}
                                      style={{
                                        marginTop: 4,
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        background: 'var(--surface-2)',
                                        border: '1px solid var(--line-2)',
                                        color: 'var(--accent-volt)',
                                        fontSize: 13,
                                        fontWeight: 700,
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 4,
                                        cursor: 'pointer',
                                      }}
                                    >
                                      <MessageCircle size={10} />
                                      <span>{pendingQ} הודעות חדשות</span>
                                    </button>
                                  );
                                })()}
                              </div>
                            </div>
                          </td>

                          {/* שיוך מהיר לקבוצה */}
                          <td style={{ padding: '14px 12px' }}>
                            <Select
                              size="xs"
                              w={135}
                              placeholder="ללא קבוצה"
                              value={t.groupId || ''}
                              onChange={(val) =>
                                onUpdateTraineeGroup(
                                  t.id,
                                  val ? val : undefined
                                )
                              }
                              data={[
                                { value: '', label: 'ללא קבוצה' },
                                ...groups.map((g) => ({
                                  value: g.id,
                                  label: g.name,
                                })),
                              ]}
                            />
                          </td>

                          {/* מאמן ראשי + מאמנים שותפים */}
                          <td style={{ padding: '14px 12px' }}>
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 3,
                              }}
                            >
                              <div
                                style={{
                                  fontSize: 13,
                                  fontWeight: 700,
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 5,
                                }}
                              >
                                <span>
                                  ראשי: {getCoachNameById(t.primaryCoachId)}
                                </span>
                                {!isOwner && (
                                  <span
                                    style={{
                                      fontSize: 13,
                                      padding: '1px 6px',
                                      borderRadius: 999,
                                      background: 'var(--surface-2)',
                                      color: '#38bdf8',
                                    }}
                                  >
                                    שותף
                                  </span>
                                )}
                              </div>
                              {sharedNames.length > 0 && (
                                <div
                                  style={{
                                    fontSize: 13,
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  שותפים: {sharedNames.join(', ')}
                                </div>
                              )}
                            </div>
                          </td>

                          <td style={{ padding: '14px 12px' }}>
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 5,
                                alignItems: 'flex-start',
                              }}
                            >
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  padding: '4px 10px',
                                  borderRadius: 999,
                                  background: st.statusBg,
                                  color: st.statusColor,
                                  fontSize: 13,
                                  fontWeight: 700,
                                }}
                              >
                                {st.label} ({st.loggedMealsCount}/{st.totalMeals}
                                )
                              </span>

                              {/* כפתורי קליק זריז למאמן על ימי תשקיף */}
                              <div style={{ display: 'flex', gap: 4 }}>
                                {((t.observationDates || []).length > 0 ||
                                  st.isTodayObs) && (
                                  <button
                                    title="בחר בקליק זריז אם ימי תשקיף נחשבים בספירת היעדים או לא"
                                    disabled={isBusy(`obs-count-${t.id}`)}
                                    onClick={() => {
                                      const nextVal =
                                        !t.countObservationInStats;
                                      runBusy(
                                        `obs-count-${t.id}`,
                                        () =>
                                          onManageObservationDays(t.id, {
                                            countObservationInStats: nextVal,
                                          }),
                                        nextVal
                                          ? `ימי תשקיף של ${t.name} נכללים כעת בספירת היעדים`
                                          : `ימי תשקיף של ${t.name} מוחרגים מחישוב חריגות (הקלוריות נספרות בתשקיף)`
                                      );
                                    }}
                                    style={{
                                      padding: '2px 8px',
                                      borderRadius: 6,
                                      border: t.countObservationInStats
                                        ? '1px solid var(--accent-volt)'
                                        : '1px solid var(--line)',
                                      background: t.countObservationInStats
                                        ? 'var(--surface-2)'
                                        : 'var(--surface-2)',
                                      color: t.countObservationInStats
                                        ? 'var(--accent-volt)'
                                        : 'var(--text-secondary)',
                                      fontSize: 13,
                                      fontWeight: 700,
                                      cursor: 'pointer',
                                    }}
                                  >
                                    {t.countObservationInStats
                                      ? 'תשקיף: נספר ביעד'
                                      : 'תשקיף: לא נחשב ביעד'}
                                  </button>
                                )}
                              </div>
                            </div>
                          </td>

                          <td style={{ padding: '14px 12px', minWidth: 185 }}>
                            <div
                              className="num-mono"
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                fontSize: 13,
                                marginBottom: 4,
                              }}
                            >
                              <span style={{ fontWeight: 800 }}>
                                <bdi dir="ltr" className="num-mono ltr-num">
                                  {st.consumed.calories} / {st.target.calories}
                                </bdi>{' '}
                                קק״ל
                              </span>
                              <span style={{ color: 'var(--macro-protein)' }}>
                                ח׳{' '}
                                <bdi dir="ltr" className="num-mono ltr-num">
                                  {st.consumed.protein}/{st.target.protein}g
                                </bdi>
                              </span>
                            </div>
                            <div
                              style={{
                                height: 5,
                                background: 'var(--line)',
                                borderRadius: 999,
                                overflow: 'hidden',
                              }}
                            >
                              <div
                                style={{
                                  height: '100%',
                                  width: `${calPct}%`,
                                  background: st.statusColor,
                                  borderRadius: 999,
                                }}
                              />
                            </div>
                          </td>

                          <td
                            style={{ padding: '14px 20px', textAlign: 'left' }}
                          >
                            <div style={{ display: 'inline-flex', gap: 6 }}>
                              <button
                                onClick={() => {
                                  if (!handleSelectTrainee(t.id)) return;
                                  setActiveSection('inspector');
                                }}
                                className="btn-surface"
                                style={{
                                  padding: '6px 12px',
                                  fontSize: 13,
                                  cursor: 'pointer',
                                }}
                              >
                                תפריט ויומן
                              </button>

                              <button
                                title="שלח פוש אישי למתאמן"
                                onClick={() => openPushModalForTrainee(t.id)}
                                className="btn-surface"
                                style={{
                                  padding: '6px 10px',
                                  fontSize: 13,
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  color:
                                    (t.fcmTokens?.length || 0) +
                                      (t.webPushSubscriptions?.length || 0) >
                                    0
                                      ? 'var(--accent-volt)'
                                      : 'var(--text-secondary)',
                                }}
                              >
                                <Bell size={13} />
                                <span>פוש</span>
                              </button>

                              {isOwner && (
                                <button
                                  title="שתף מתאמן עם מאמנים נוספים"
                                  onClick={() => {
                                    setSharingModalTrainee(t);
                                    setSharingPrimaryId(
                                      t.primaryCoachId || 'coach-admin'
                                    );
                                    setSharingCollaboratorIds(
                                      t.sharedCoachIds || []
                                    );
                                  }}
                                  className="btn-surface"
                                  style={{
                                    padding: '6px 10px',
                                    fontSize: 13,
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 4,
                                  }}
                                >
                                  <Share2
                                    size={13}
                                    color="currentColor"
                                  />
                                  <span>שיתוף</span>
                                </button>
                              )}

                              <button
                                onClick={() => onPreviewTraineeMobile(t.id)}
                                className="btn-surface"
                                style={{
                                  padding: '6px 10px',
                                  fontSize: 13,
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 4,
                                }}
                              >
                                <span>מובייל</span>
                                <ArrowUpLeft size={13} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* תצוגה 2: מסך מפוצל לניהול תפריט, שאלון Onboarding, היקפים ויומן מתאמן  */}
      {/* ===================================================================== */}
      {activeSection === 'inspector' && selectedTrainee && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* כרטיס עליון: נתוני Onboarding, היקפים, BMR/TDEE וניהול ימי תשקיף */}
          {/* Header + tabs (design: CoachTrainee) */}
          <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700, lineHeight: 1.2 }}>{selectedTrainee.name}</h1>
              <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
                {groups.find((g) => g.id === selectedTrainee.groupId)?.name || 'ללא קבוצה'}
              </span>
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
              {(() => {
                const isMuted = Boolean(
                  coachPushSettings?.mutedChatTraineeIds?.includes(selectedTrainee.id)
                );
                const busyMute = mutingChatTraineeId === selectedTrainee.id;
                return (
                  <button
                    type="button"
                    disabled={busyMute}
                    aria-label={
                      isMuted
                        ? `הפעל התראות צ׳אט מ-${selectedTrainee.name}`
                        : `השתק התראות צ׳אט מ-${selectedTrainee.name}`
                    }
                    title={
                      isMuted
                        ? 'התראות צ׳אט ממתאמן זה מושתקות — לחץ להפעלה'
                        : 'התראות צ׳אט ממתאמן זה דלוקות — לחץ להשתקה'
                    }
                    onClick={() =>
                      void handleToggleMuteChatTrainee(selectedTrainee.id, isMuted)
                    }
                    className="glass"
                    style={{
                      height: 44,
                      padding: '0 12px',
                      borderRadius: 999,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      cursor: busyMute ? 'wait' : 'pointer',
                      borderColor: isMuted
                        ? 'rgba(245, 158, 11, 0.55)'
                        : undefined,
                      color: isMuted ? 'var(--warn-text)' : 'var(--text)',
                      fontSize: 12.5,
                      fontWeight: 700,
                      fontFamily: 'inherit',
                    }}
                  >
                    {busyMute ? (
                      <Loader2 size={15} className="spot-spinner" />
                    ) : isMuted ? (
                      <BellOff size={16} />
                    ) : (
                      <MessageSquare size={16} />
                    )}
                    <span>{isMuted ? 'צ׳אט מושתק' : 'התראות צ׳אט'}</span>
                  </button>
                );
              })()}
              <button
                type="button"
                className="glass"
                aria-label="שלח פוש אישי למתאמן"
                onClick={() => openPushModalForTrainee(selectedTrainee.id)}
                style={{ width: 44, height: 44, borderRadius: 999, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flex: 'none' }}
              >
                <Bell size={18} />
              </button>
            </div>
          </header>
          <SegmentedPill
            ariaLabel="אזור בפרופיל המתאמן"
            value={inspTab}
            onChange={(v) => setInspTab(v as 'data' | 'plan' | 'journal')}
            options={[
              { value: 'data', label: 'נתונים ויעדים' },
              { value: 'plan', label: 'תפריט' },
              { value: 'journal', label: 'יומן' },
            ]}
          />
          <div hidden={inspTab !== 'data'}>
          <div className="pro-card" style={{ padding: 20 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                flexWrap: 'wrap',
                gap: 16,
                paddingBottom: 16,
                marginBottom: 16,
                borderBottom: '1px solid var(--line)',
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 800 }}>
                  נתוני קליטה (Onboarding), היקפים וימי תשקיף —{' '}
                  {selectedTrainee.name}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {selectedTrainee.onboarding?.completed
                    ? `הושלם בתאריך ${
                        selectedTrainee.onboarding.completedAt || ''
                      } · גיל: ${computeAgeFromBirthDate(
                        selectedTrainee.onboarding.birthDate,
                        selectedTrainee.onboarding.age
                      )} · גובה: ${
                        selectedTrainee.onboarding.heightCm || '—'
                      } ס״מ · משקל: ${selectedTrainee.currentWeight} ק״ג`
                    : 'המתאמן טרם השלים את שאלון ה-Onboarding בכניסה הראשונה'}
                </div>
              </div>

              {/* חישוב BMR, TDEE וממוצע ימי תשקיף */}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {selectedTrainee.onboarding?.estimatedBmr && (
                  <div
                    style={{
                      background: 'var(--surface-2)',
                      padding: '8px 14px',
                      borderRadius: 18,
                      border: '1px solid var(--line)',
                    }}
                  >
                    <div
                      style={{ fontSize: 13, color: 'var(--text-secondary)' }}
                    >
                      BMR / TDEE משוער
                    </div>
                    <div
                      className="num-mono"
                      style={{
                        fontSize: 14,
                        fontWeight: 800,
                        color: 'var(--text)',
                      }}
                    >
                      BMR {selectedTrainee.onboarding.estimatedBmr} · TDEE{' '}
                      {selectedTrainee.onboarding.estimatedTdee} קק״ל
                    </div>
                  </div>
                )}

                {(() => {
                  const obsAvg = getObservationAverage(selectedTrainee);
                  return (
                    <div
                      style={{
                        background: 'var(--surface-2)',
                        padding: '8px 14px',
                        borderRadius: 18,
                        border: '1px solid var(--line-2)',
                      }}
                    >
                      <div style={{ fontSize: 13, color: 'var(--text)' }}>
                        ממוצע ימי תשקיף ({obsAvg.loggedCount} מתוך {obsAvg.count}{' '}
                        ימים)
                      </div>
                      <div
                        className="num-mono"
                        style={{
                          fontSize: 14,
                          fontWeight: 800,
                          color: 'var(--text)',
                        }}
                      >
                        {obsAvg.loggedCount > 0
                          ? `${obsAvg.calories} קק״ל · חלבון ${obsAvg.protein}g`
                          : 'טרם הוזנו ארוחות בתשקיף'}
                      </div>
                    </div>
                  );
                })()}

                <button
                  type="button"
                  onClick={() => openPushModalForTrainee(selectedTrainee.id)}
                  className="btn-surface"
                  style={{
                    padding: '8px 14px',
                    borderRadius: 18,
                    fontSize: 13,
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    color: 'var(--text)',
                    borderColor: 'var(--line-2)',
                    alignSelf: 'center',
                  }}
                >
                  <Bell size={14} />
                  <span>שלח פוש אישי</span>
                </button>
                {onResetTraineeOnboarding &&
                  isOwnerOfTrainee(selectedTrainee) &&
                  Boolean(selectedTrainee.onboarding?.completed) && (
                  <button
                    type="button"
                    disabled={isBusy(`rst-ob-${selectedTrainee.id}`)}
                    onClick={() => triggerResetTraineeOnboarding(selectedTrainee)}
                    className="btn-surface"
                    style={{
                      padding: '8px 14px',
                      borderRadius: 18,
                      fontSize: 13,
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      color: 'var(--warn-text)',
                      borderColor: 'var(--line-2)',
                      alignSelf: 'center',
                    }}
                  >
                    {isBusy(`rst-ob-${selectedTrainee.id}`) ? (
                      <BusyIcon size={14} />
                    ) : (
                      <RotateCcw size={14} />
                    )}
                    <span>
                      {isBusy(`rst-ob-${selectedTrainee.id}`)
                        ? 'מאפס…'
                        : 'אפס להתחברות ראשונה (Onboarding)'}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {/* שורת שליטה מהירה בימי תשקיף למאמן */}
            {(() => {
              const act = {
                ...defaultActivityTargets(),
                ...(selectedTrainee.activityTargets || {}),
              };

              const loggedWorkoutsCount = Object.values(
                selectedTrainee.logs || {}
              ).filter((l) => l.workoutLog?.completed).length;
              const last7Dates = Array.from({ length: 7 }, (_, i) => addDaysIso(today, -i));
              const cardio7 = cardioTotalsForLogs(selectedTrainee.logs, last7Dates);
              const weekCardioTargetMinutes = getWeeklyCardioMinutesTarget(act);
              const todaySleep = selectedTrainee.logs[today]?.sleepHours;
              const todaySteps = selectedTrainee.logs[today]?.steps;
              const todayStepsSource = selectedTrainee.logs[today]?.stepsSource;
              const todayLog = selectedTrainee.logs[today];
              const stepsOverrideModeText = todayLog?.stepsOverride
                ? todayLog.stepsOverride.mode === 'fixed'
                  ? ' (קבוע ע״י מאמן)'
                  : todayLog.stepsOverride.mode === 'atLeast'
                    ? ' (מינימום מאמן)'
                    : ' (כולל תוספת מאמן)'
                : '';

              return (
                <div
                  style={{
                    background: 'var(--surface-2)',
                    padding: 14,
                    borderRadius: 20,
                    border: '1px solid var(--line-2)',
                    marginBottom: 14,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 10,
                      marginBottom: 12,
                    }}
                  >
                    <div>
                      <div
                        style={{
                          fontSize: 13,
                          fontWeight: 800,
                          color: 'var(--text)',
                        }}
                      >
                        הגדרת יעדי אימונים, סוגי אימון, הליכות/ריצות ושעות שינה
                        ל-{selectedTrainee.name}
                      </div>
                      <div
                        style={{ fontSize: 13, color: 'var(--text-secondary)' }}
                      >
                        יעדים אלו מוצגים למתאמן להזנה יומית ביומן שלו
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 8, fontSize: 13, flexWrap: 'wrap' }}>
                      <span
                        className="num-mono"
                        style={{
                          padding: '4px 10px',
                          whiteSpace: 'nowrap',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--text)',
                          fontWeight: 800,
                        }}
                      >
                        אימונים שתועדו: {loggedWorkoutsCount} /{' '}
                        {act.weeklyWorkoutsTarget}
                      </span>
                      <span
                        className="num-mono"
                        style={{
                          padding: '4px 10px',
                          whiteSpace: 'nowrap',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--text)',
                          fontWeight: 800,
                        }}
                      >
                        הליכה/ריצה (7 ימים): {cardio7.minutes} /{' '}
                        {weekCardioTargetMinutes > 0 ? weekCardioTargetMinutes : '—'} דק׳
                        {cardio7.km > 0 ? ` · ${formatKm(cardio7.km)} ק״מ` : ''}
                      </span>
                      <span
                        className="num-mono"
                        style={{
                          padding: '4px 10px',
                          whiteSpace: 'nowrap',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--text)',
                          fontWeight: 800,
                        }}
                      >
                        שינה היום: {todaySleep ?? '—'} /{' '}
                        {act.dailySleepTargetHours}h
                      </span>
                      <span
                        className="num-mono"
                        style={{
                          padding: '4px 10px',
                          whiteSpace: 'nowrap',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--ok-text)',
                          fontWeight: 800,
                        }}
                      >
                        צעדים היום: {(todaySteps ?? 0).toLocaleString()} /{' '}
                        {(act.dailyStepsTarget ?? 8000).toLocaleString()}
                        {stepsOverrideModeText ||
                          (todayStepsSource && todayStepsSource !== 'manual' ? ' (אוטומטי)' : '')}
                      </span>
                      {onSetStepsOverride && onSetCardioLog && (
                        <button
                          type="button"
                          className="glass"
                          onClick={() => setDayActivityOpen(true)}
                          style={{
                            padding: '4px 10px',
                            borderRadius: 999,
                            fontSize: 13,
                            fontWeight: 700,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                          }}
                        >
                          עדכון הליכה וצעדים
                        </button>
                      )}
                      {onSetStepsOverride && onSetCardioLog && (
                        <Modal
                          opened={dayActivityOpen}
                          onClose={() => setDayActivityOpen(false)}
                          title={`עדכון הליכה וצעדים — ${selectedTrainee.name}`}
                          centered
                          radius="lg"
                        >
                          <CoachDayActivityEditor
                            key={selectedTrainee.id}
                            trainee={selectedTrainee}
                            activityTargets={act}
                            today={today}
                            onSetCardioLog={onSetCardioLog}
                            onSetStepsOverride={onSetStepsOverride}
                            onLoadFullDiary={onInspectTraineeDetails}
                          />
                        </Modal>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns:
                        'repeat(auto-fit, minmax(150px, 1fr))',
                      alignItems: 'end',
                      gap: 10,
                      marginBottom: 12,
                    }}
                  >
                    <NumberInput
                      size="xs"
                      label="מינימום ימי אימון בשבוע"
                      placeholder="0"
                      clampBehavior="none"
                      value={getNumDraft(
                        `act:${selectedTrainee.id}:workouts`,
                        act.weeklyWorkoutsTarget
                      )}
                      min={0}
                      max={14}
                      allowDecimal={false}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `act:${selectedTrainee.id}:workouts`,
                          val,
                          (num) =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              weeklyWorkoutsTarget: num,
                            }),
                          { min: 0, max: 14, integer: true }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="יעד דקות הליכה / ריצה בשבוע"
                      description="0 = ללא יעד"
                      placeholder="120"
                      clampBehavior="none"
                      value={getNumDraft(
                        `act:${selectedTrainee.id}:cardioWeekMin`,
                        weekCardioTargetMinutes
                      )}
                      min={0}
                      max={2000}
                      step={15}
                      allowDecimal={false}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `act:${selectedTrainee.id}:cardioWeekMin`,
                          val,
                          (num) =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              weeklyCardioMinutesTarget: num,
                            }),
                          { min: 0, max: 2000, integer: true }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="משך ברירת מחדל לפעילות (דקות)"
                      placeholder="35"
                      clampBehavior="none"
                      value={getNumDraft(
                        `act:${selectedTrainee.id}:cardioMin`,
                        act.cardioTargetMinutes
                      )}
                      min={10}
                      max={180}
                      step={5}
                      allowDecimal={false}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `act:${selectedTrainee.id}:cardioMin`,
                          val,
                          (num) =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              cardioTargetMinutes: num,
                            }),
                          { min: 10, max: 180, integer: true }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="יעד שעות שינה בלילה"
                      placeholder="7.5"
                      clampBehavior="none"
                      value={getNumDraft(
                        `act:${selectedTrainee.id}:sleep`,
                        act.dailySleepTargetHours
                      )}
                      min={4}
                      max={12}
                      step={0.5}
                      decimalScale={1}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `act:${selectedTrainee.id}:sleep`,
                          val,
                          (num) =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              dailySleepTargetHours: num,
                            }),
                          { min: 4, max: 12, roundDecimals: 1 }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="יעד צעדים יומי"
                      placeholder="8000"
                      clampBehavior="none"
                      value={getNumDraft(
                        `act:${selectedTrainee.id}:steps`,
                        act.dailyStepsTarget ?? 8000
                      )}
                      min={1000}
                      max={50000}
                      step={500}
                      allowDecimal={false}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `act:${selectedTrainee.id}:steps`,
                          val,
                          (num) =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              dailyStepsTarget: num,
                            }),
                          { min: 1000, max: 50000, integer: true }
                        )
                      }
                    />
                  </div>

                  {/* בחירת סוגי האימון שהמתאמן יכול לסמן */}
                  <div>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        marginBottom: 6,
                      }}
                    >
                      סוגי אימון מוגדרים למתאמן (לחץ להוספה/הסרה):
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 6,
                        marginBottom: 8,
                      }}
                    >
                      {dedupeWorkoutTypes([
                        // the coach's own types first (a renamed type keeps its place), then suggestions; a default
                        // suggestion the coach renamed is not offered again under its old name
                        ...(act.workoutTypes || []),
                        ...WORKOUT_TYPE_PRESETS.filter((s) => {
                          const idx = DEFAULT_WORKOUT_TYPES.findIndex((d) => d.toLowerCase() === s.toLowerCase());
                          if (idx < 0) return true;
                          const owned = catalogFor(selectedTrainee).find((e) => e.id === DEFAULT_WORKOUT_TYPE_IDS[idx]);
                          return !owned || owned.label.trim().toLowerCase() === s.toLowerCase();
                        }),
                      ]).map((wType) => {
                        const key = wType.toLowerCase();
                        const active = (act.workoutTypes || []).some(
                          (x) => x.trim().toLowerCase() === key
                        );
                        return (
                          <button
                            key={wType}
                            type="button"
                            onClick={() => {
                              const nextTypes = active
                                ? act.workoutTypes.filter((x) => x.trim().toLowerCase() !== key)
                                : [...act.workoutTypes, wType];
                              if (nextTypes.length === 0) return;
                              onUpdateActivityTargets(selectedTrainee.id, {
                                ...act,
                                workoutTypes: nextTypes,
                              });
                            }}
                            style={{
                              padding: '5px 10px',
                              borderRadius: 999,
                              border: active ? '1px solid var(--sel-border)'
                                : '1px solid var(--line)',
                              background: active ? 'var(--sel-bg)'
                                : 'var(--card)',
                              color: active ? 'var(--sel-text)'
                                : 'var(--text-muted)',
                              fontSize: 13,
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {active ? `✓ ${wType}` : `+ ${wType}`}
                          </button>
                        );
                      })}
                    </div>

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const clean = customWorkoutTypeInput.trim().replace(/\s+/g, ' ');
                        if (!clean) return;
                        const sameKey = (x: string) => x.trim().toLowerCase().replace(/\s+/g, ' ') === clean.toLowerCase();
                        const existing = (act.workoutTypes || []).find(sameKey);
                        if (existing) {
                          // nothing to add: say so instead of a success message
                          showToast(`סוג האימון "${existing}" כבר מוגדר למתאמן`, true);
                          setCustomWorkoutTypeInput('');
                          return;
                        }
                        const nextTypes = dedupeWorkoutTypes([
                          ...(act.workoutTypes || []),
                          clean,
                        ]);
                        runBusy(
                          'add-wtype',
                          () =>
                            onUpdateActivityTargets(selectedTrainee.id, {
                              ...act,
                              workoutTypes: nextTypes,
                            }),
                          `סוג האימון "${clean}" נוסף למתאמן`
                        );
                        setCustomWorkoutTypeInput('');
                      }}
                      style={{ display: 'flex', gap: 8 }}
                    >
                      <TextInput
                        size="xs"
                        style={{ flex: 1 }}
                        placeholder="סוג אימון חדש (למשל: רגליים וישבן, שחייה)"
                        value={customWorkoutTypeInput}
                        disabled={isBusy('add-wtype')}
                        onChange={(e) =>
                          setCustomWorkoutTypeInput(e.currentTarget.value)
                        }
                      />
                      <button
                        type="submit"
                        disabled={!customWorkoutTypeInput.trim() || isBusy('add-wtype')}
                        className="btn-surface"
                        style={{
                          padding: '6px 12px',
                          fontSize: 13,
                          cursor: 'pointer',
                        }}
                      >
                        {isBusy('add-wtype') ? 'מוסיף...' : '+ הוסף סוג אימון'}
                      </button>
                    </form>

                    {(() => {
                      // Rename keeps the type's stable id, so days already logged under it follow the new name.
                      const entries = catalogFor(selectedTrainee);
                      const picked = entries.find((e) => e.id === renameWorkoutTypeId);
                      const newLabel = renameWorkoutTypeInput.trim().replace(/\s+/g, ' ');
                      const clash = Boolean(
                        picked &&
                          newLabel &&
                          entries.some((e) => e.id !== picked.id && e.label.trim().toLowerCase().replace(/\s+/g, ' ') === newLabel.toLowerCase())
                      );
                      return (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!picked || !newLabel || clash || newLabel === picked.label) return;
                            const nextCatalog = entries.map((x) => (x.id === picked.id ? { id: x.id, label: newLabel } : x));
                            runBusy(
                              'rename-wtype',
                              () =>
                                onUpdateActivityTargets(selectedTrainee.id, {
                                  ...act,
                                  workoutTypes: nextCatalog.map((x) => x.label),
                                  workoutTypeCatalog: nextCatalog,
                                }),
                              `"${picked.label}" שונה ל-"${newLabel}" (אימונים שכבר דווחו יציגו את השם החדש)`
                            );
                            setRenameWorkoutTypeInput('');
                            setRenameWorkoutTypeId('');
                          }}
                          style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}
                        >
                          <NativeSelect
                            size="xs"
                            aria-label="סוג אימון לשינוי שם"
                            value={renameWorkoutTypeId}
                            onChange={(e) => setRenameWorkoutTypeId(e.currentTarget.value)}
                            disabled={isBusy('rename-wtype')}
                            style={{ minWidth: 170, flex: '1 1 170px' }}
                            data={[{ value: '', label: 'שנה שם של סוג אימון...' }, ...entries.map((e) => ({ value: e.id, label: e.label }))]}
                          />
                          <TextInput
                            size="xs"
                            style={{ flex: '2 1 160px', minWidth: 140 }}
                            placeholder="השם החדש"
                            value={renameWorkoutTypeInput}
                            disabled={!picked || isBusy('rename-wtype')}
                            error={clash ? 'כבר קיים סוג אימון בשם הזה' : undefined}
                            onChange={(e) => setRenameWorkoutTypeInput(e.currentTarget.value)}
                          />
                          <button
                            type="submit"
                            disabled={!picked || !newLabel || clash || newLabel === picked?.label || isBusy('rename-wtype')}
                            className="btn-surface"
                            style={{ padding: '6px 12px', fontSize: 13, cursor: 'pointer', alignSelf: 'flex-start', whiteSpace: 'nowrap' }}
                          >
                            {isBusy('rename-wtype') ? 'משנה...' : 'שנה שם'}
                          </button>
                        </form>
                      );
                    })()}
                  </div>
                </div>
              );
            })()}
            <div className="coach-form-block"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
                background: 'var(--surface-2)',
                padding: '12px 14px',
                borderRadius: 20,
                marginBottom: 14,
              }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--text)' }}>
                  ניהול ימי תשקיף ({selectedTrainee.observationDates?.length || 0}{' '}
                  ימים מוגדרים)
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  הגדר ימי תשקיף מראש או בדיעבד, ובחר בקליק אם הקלוריות שלהם
                  נחשבות בספירת היעדים
                </div>
              </div>

              <div className="coach-form-actions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setDayTypePicked([]);
                    setDayTypeCalendarOpen(true);
                  }}
                  className="btn-volt"
                  style={{
                    padding: '7px 14px',
                    fontSize: 13,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <CalendarRange size={14} />
                  בחר תאריכים בלוח (תשקיף / חסימה / רגיל)
                </button>

                {/* מתג קליק זריז למאמן: האם ימי תשקיף נחשבים בספירה או לא */}
                <button
                  disabled={isBusy('obs-ins-count')}
                  onClick={() => {
                    const nextVal = !selectedTrainee.countObservationInStats;
                    runBusy(
                      'obs-ins-count',
                      () =>
                        onManageObservationDays(selectedTrainee.id, {
                          countObservationInStats: nextVal,
                        }),
                      nextVal
                        ? 'ימי תשקיף נחשבים כעת בספירת היעדים'
                        : 'ימי תשקיף מוחרגים מחישוב חריגות היעד'
                    );
                  }}
                  className={
                    selectedTrainee.countObservationInStats
                      ? 'btn-volt'
                      : 'btn-surface'
                  }
                  style={{
                    padding: '7px 14px',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  {isBusy('obs-ins-count')
                    ? 'מעדכן...'
                    : selectedTrainee.countObservationInStats
                    ? '✓ ימי תשקיף נחשבים בספירה'
                    : 'ימי תשקיף לא נחשבים ביעד (לחץ להכללה)'}
                </button>

                <button
                  disabled={isBusy('obs-ins-restrict')}
                  onClick={() => {
                    const nextVal =
                      !selectedTrainee.restrictToObservationDaysWhenTodayIsObservation;
                    runBusy(
                      'obs-ins-restrict',
                      () =>
                        onManageObservationDays(selectedTrainee.id, {
                          restrictToObservationDaysWhenTodayIsObservation: nextVal,
                        }),
                      nextVal
                        ? 'כאשר היום בארץ הוא יום תשקיף, המתאמן יוכל לעבור רק בין ימי תשקיף'
                        : 'בוטלה נעילת הניווט בימי תשקיף'
                    );
                  }}
                  className={
                    selectedTrainee.restrictToObservationDaysWhenTodayIsObservation
                      ? 'btn-volt'
                      : 'btn-surface'
                  }
                  style={{
                    padding: '7px 14px',
                    fontSize: 13,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <Lock size={13} />
                  {isBusy('obs-ins-restrict')
                    ? 'מעדכן...'
                    : selectedTrainee.restrictToObservationDaysWhenTodayIsObservation
                    ? '✓ נעול לימי תשקיף בלבד ביום תשקיף (בארץ)'
                    : 'הגבלת מעבר בימי תשקיף: כבוי (לחץ להפעלה)'}
                </button>

                {(selectedTrainee.observationDates || []).length > 0 && (
                  <button
                    disabled={isBusy('obs-ins-clear')}
                    onClick={() => {
                      if (
                        !confirmDanger(
                          `לנקות את כל ימי התשקיף של ${selectedTrainee.name}?`
                        )
                      ) {
                        return;
                      }
                      runBusy(
                        'obs-ins-clear',
                        () =>
                          onManageObservationDays(selectedTrainee.id, {
                            clearAll: true,
                          }),
                        'כל ימי התשקיף נוקו'
                      );
                    }}
                    className="btn-surface"
                    style={{
                      padding: '7px 10px',
                      fontSize: 13,
                      color: '#ef4444',
                      cursor: 'pointer',
                    }}
                  >
                    {isBusy('obs-ins-clear') ? 'מנקה...' : 'נקה ימי תשקיף'}
                  </button>
                )}
              </div>

              {/* ניהול טווח תאריכים פעילים לניווט המתאמן (שבועי וחודשי) */}
              <div className="coach-form-block"
                style={{
                  marginTop: 12,
                  paddingTop: 12,
                  borderTop: '1px solid var(--line)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 10,
                }}
              >
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      fontWeight: 800,
                      color: 'var(--text)',
                    }}
                  >
                    <CalendarRange size={14} />
                    <span>חלון תאריכים פעילים לניווט המתאמן</span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                    ברירת המחדל: המתאמן יכול להזין כל יום שעבר, החל מתאריך תחילת העבודה אם נקבע. הפעל הגבלה כדי לפתוח רק מספר ימים אחורה (ימי תשקיף וימים מתועדים זמינים תמיד).
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4 }} data-testid="active-start-date">
                    <TextInput
                      size="xs"
                      type="date"
                      label="תאריך תחילת עבודה"
                      value={activeStartDraft}
                      max={getTodayIso()}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setActiveStartDraft(e.currentTarget.value)
                      }
                      style={{ width: 150 }}
                    />
                    {activeStartDraft ? (
                      <button
                        type="button"
                        className="btn-ghost"
                        aria-label="נקה תאריך תחילת עבודה"
                        onClick={() => setActiveStartDraft('')}
                        style={{ padding: '6px 8px', fontSize: 12, cursor: 'pointer' }}
                      >
                        נקה
                      </button>
                    ) : null}
                  </div>
                  <Switch
                    size="xs"
                    color="orange"
                    checked={activeLimitPastDraft}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setActiveLimitPastDraft(e.currentTarget.checked)
                    }
                    label="הגבל ימים אחורה"
                    style={{ alignSelf: 'center' }}
                  />
                  <NumberInput
                    size="xs"
                    label="ימים אחורה"
                    placeholder="0"
                    disabled={!activeLimitPastDraft}
                    value={activePastDraft}
                    min={0}
                    max={365}
                    allowDecimal={false}
                    clampBehavior="none"
                    onChange={setActivePastDraft}
                    style={{ width: 92 }}
                  />
                  <NumberInput
                    size="xs"
                    label="ימים קדימה"
                    placeholder="0"
                    value={activeFutureDraft}
                    min={0}
                    max={180}
                    allowDecimal={false}
                    clampBehavior="none"
                    onChange={setActiveFutureDraft}
                    style={{ width: 92 }}
                  />
                  <button
                    type="button"
                    disabled={isBusy('active-range-save')}
                    onClick={() => {
                      const safePast = resolveNumericValue(activePastDraft, 0, {
                        min: 0,
                        max: 365,
                        integer: true,
                      });
                      const safeFuture = resolveNumericValue(activeFutureDraft, 0, {
                        min: 0,
                        max: 180,
                        integer: true,
                      });
                      const startIso = activeStartDraft.trim();
                      if (startIso && (!/^\d{4}-\d{2}-\d{2}$/.test(startIso) || startIso > getTodayIso())) {
                        showToast('תאריך תחילת העבודה חייב להיות היום או בעבר', true);
                        return;
                      }
                      setActivePastDraft(safePast);
                      setActiveFutureDraft(safeFuture);
                      runBusy(
                        'active-range-save',
                        () =>
                          onManageObservationDays(selectedTrainee.id, {
                            activeDateRange: {
                              limitPast: activeLimitPastDraft,
                              pastDays: safePast,
                              futureDays: safeFuture,
                              // '' clears the stored start date; the server keeps it when the key is absent
                              startDate: startIso,
                            },
                          }),
                        'טווח התאריכים הפעילים למתאמן עודכן'
                      );
                    }}
                    className="btn-volt"
                    style={{
                      padding: '6px 12px',
                      fontSize: 12.5,
                      cursor: 'pointer',
                    }}
                  >
                    {isBusy('active-range-save') ? 'שומר...' : 'עדכן טווח תאריכים'}
                  </button>
                </div>
              </div>

              {/* ניהול ימים חסומים להזנה (כשיום חסום, לא ניתן להזין בו כלום) */}
              <div
                style={{
                  marginTop: 12,
                  paddingTop: 12,
                  borderTop: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div className="coach-form-block"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 10,
                  }}
                >
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12.5,
                        fontWeight: 800,
                        color: 'var(--danger-text)',
                      }}
                    >
                      <Ban size={14} />
                      <span>
                        ניהול ימים חסומים ({selectedTrainee.blockedDates?.length || 0} ימים חסומים)
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                      ביום חסום המתאמן לא יוכל להזין ארוחות, מדדים, מים, משקל או פעילות.
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => {
                        setDayTypePicked([]);
                        setDayTypeCalendarOpen(true);
                      }}
                      className="btn-volt"
                      style={{
                        padding: '6px 12px',
                        fontSize: 12.5,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <CalendarRange size={14} />
                      בחר תאריכים בלוח (חסימה / תשקיף / רגיל)
                    </button>
                    <CalendarSheet
                      opened={dayTypeCalendarOpen}
                      onClose={() => setDayTypeCalendarOpen(false)}
                      cursor={dayTypeCursor}
                      onCursorChange={setDayTypeCursor}
                      selectedDate=""
                      todayIso={today}
                      onSelectDate={() => {}}
                      isDateActive={() => true}
                      isObservation={(iso) => (selectedTrainee.observationDates || []).includes(iso)}
                      isBlocked={(iso) => (selectedTrainee.blockedDates || []).includes(iso)}
                      hasLog={() => false}
                      monthNames={HEBREW_MONTH_NAMES}
                      weekdayLetters={HEBREW_WEEKDAY_LETTERS}
                      title={`סוג יום · ${selectedTrainee.name}`}
                      subtitle="בחר תאריך, כמה תאריכים או טווח, ואז קבע מה הם יהיו"
                      multiSelect={{
                        selectedDates: dayTypePicked,
                        onSelectedDatesChange: setDayTypePicked,
                        actions: (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                              {dayTypePicked.length === 0
                                ? 'לא נבחרו תאריכים'
                                : `נבחרו ${dayTypePicked.length} תאריכים — קבע אותם כ:`}
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                              {(
                                [
                                  { status: 'regular', label: 'יום רגיל', done: 'הוגדרו כימים רגילים' },
                                  { status: 'observation', label: 'יום תשקיף', done: 'הוגדרו כימי תשקיף' },
                                  { status: 'blocked', label: 'יום חסום', done: 'נחסמו להזנה' },
                                ] as const
                              ).map((opt) => (
                                <button
                                  key={opt.status}
                                  type="button"
                                  disabled={dayTypePicked.length === 0 || isBusy(`day-status-${opt.status}`)}
                                  onClick={() =>
                                    runBusy(
                                      `day-status-${opt.status}`,
                                      async () => {
                                        const res = await onManageObservationDays(selectedTrainee.id, {
                                          setDayStatus: { dates: dayTypePicked, status: opt.status },
                                        });
                                        if (!res?.error) setDayTypePicked([]);
                                        return res;
                                      },
                                      `${dayTypePicked.length} תאריכים ${opt.done}`
                                    )
                                  }
                                  className={opt.status === 'blocked' ? 'btn-surface' : 'btn-volt'}
                                  style={{
                                    padding: '10px 6px',
                                    fontSize: 13,
                                    fontWeight: 700,
                                    cursor: dayTypePicked.length === 0 ? 'not-allowed' : 'pointer',
                                    color: opt.status === 'blocked' ? 'var(--danger-text)' : undefined,
                                    borderColor: opt.status === 'blocked' ? '#ef4444' : undefined,
                                  }}
                                >
                                  {isBusy(`day-status-${opt.status}`) ? 'שומר...' : opt.label}
                                </button>
                              ))}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                              יום רגיל = מבטל תשקיף וחסימה. יום חסום והמתאמן לא יכול להזין בו כלום. יום תשקיף = יום מעקב ללא יעד.
                            </div>
                          </div>
                        ),
                      }}
                    />

                    {(selectedTrainee.blockedDates || []).length > 0 && (
                      <button
                        type="button"
                        disabled={isBusy('block-clear')}
                        onClick={() => {
                          if (
                            !confirmDanger(
                              `לבטל את כל הימים החסומים של ${selectedTrainee.name}?`
                            )
                          ) {
                            return;
                          }
                          runBusy(
                            'block-clear',
                            () =>
                              onManageObservationDays(selectedTrainee.id, {
                                clearBlockedAll: true,
                              }),
                            'כל הימים החסומים נוקו'
                          );
                        }}
                        className="btn-surface"
                        style={{
                          padding: '6px 10px',
                          fontSize: 13,
                          color: '#ef4444',
                          cursor: 'pointer',
                        }}
                      >
                        {isBusy('block-clear') ? 'מנקה...' : 'נקה חסומים'}
                      </button>
                    )}
                  </div>
                </div>

                {(selectedTrainee.blockedDates || []).length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {(selectedTrainee.blockedDates || []).map((iso) => (
                      <button
                        key={iso}
                        type="button"
                        disabled={isBusy(`block-chip-${iso}`)}
                        onClick={() =>
                          runBusy(
                            `block-chip-${iso}`,
                            () =>
                              onManageObservationDays(selectedTrainee.id, {
                                toggleBlockedDate: iso,
                              }),
                            `בוטלה חסימת ${iso}`
                          )
                        }
                        title="לחץ להסרת חסימה מתאריך זה"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          padding: '4px 10px',
                          whiteSpace: 'nowrap',
                          borderRadius: 999,
                          fontSize: 13,
                          fontWeight: 700,
                          background: 'rgba(239, 68, 68, 0.14)',
                          border: '1px solid rgba(239, 68, 68, 0.38)',
                          color: 'var(--danger-text)',
                          cursor: 'pointer',
                        }}
                      >
                        <span>{iso}</span>
                        <span style={{ opacity: 0.85 }}>✕</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* ניהול תזמון פתיחה נפרד לצ'ק-אין שבועי, שקילה והיקפי גוף אצל המתאמן */}
            <div
              style={{
                background: 'var(--surface-2)',
                padding: '14px 16px',
                borderRadius: 22,
                border: '1px solid var(--line)',
                marginBottom: 14,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 800, color: 'var(--text)' }}>
                  תזמון פתיחת סקשנים למתאמן (צ׳ק-אין שבועי, שקילה והיקפים)
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  כל סקשן מוסתר אצל המתאמן בימים שאינם תואמים לתזמון שקבעת לו — אפשר לבחור כל X ימים (1 = כל יום) או ימים קבועים בשבוע.
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
                  gap: 10,
                }}
              >
                {(
                  [
                    {
                      key: 'weeklyCheckIn' as TraineeMetricScheduleKey,
                      title: 'צ׳ק-אין שבועי למאמן',
                      hint: 'כברירת מחדל מוסתר עד שתקבע תדירות או יום.',
                      Icon: ClipboardCheck,
                      quickIntervals: [
                        { days: 1, label: 'כל יום' },
                        { days: 7, label: 'כל שבוע (7)' },
                        { days: 14, label: 'כל שבועיים (14)' },
                      ],
                      defaultWeekdays: [5],
                      defaultIntervalDays: 7,
                    },
                    {
                      key: 'weight' as TraineeMetricScheduleKey,
                      title: 'שקילה ומשקל גוף',
                      hint: 'כברירת מחדל פתוח כל יום עד שתצמצם.',
                      Icon: Scale,
                      quickIntervals: [
                        { days: 1, label: 'כל יום' },
                        { days: 3, label: 'כל 3 ימים' },
                        { days: 7, label: 'כל שבוע (7)' },
                      ],
                      defaultWeekdays: [5],
                      defaultIntervalDays: 1,
                    },
                    {
                      key: 'measurements' as TraineeMetricScheduleKey,
                      title: 'מדידת היקפי גוף',
                      hint: 'כברירת מחדל פתוח כל יום עד שתצמצם.',
                      Icon: Ruler,
                      quickIntervals: [
                        { days: 1, label: 'כל יום' },
                        { days: 7, label: 'כל שבוע (7)' },
                        { days: 14, label: 'כל שבועיים (14)' },
                      ],
                      defaultWeekdays: [5],
                      defaultIntervalDays: 14,
                    },
                  ]
                ).map((cfg) => {
                  const currentSched = getResolvedMetricSchedule(selectedTrainee, cfg.key);
                  const openToday = isMetricScheduledForDate(selectedTrainee, cfg.key, today);
                  const summaryLabel = formatMetricScheduleSummary(currentSched, today);
                  const busy = isBusy(`metric-sched-${cfg.key}`);
                  const everyDaysDraft =
                    metricsIntervalDrafts[cfg.key] !== undefined
                      ? metricsIntervalDrafts[cfg.key]!
                      : currentSched.everyDays ?? cfg.defaultIntervalDays;

                  const commitCustomDays = () => {
                    const safeDays = resolveNumericValue(everyDaysDraft, cfg.defaultIntervalDays, {
                      min: 1,
                      max: 90,
                      integer: true,
                    });
                    setMetricsIntervalDrafts((prev) => ({ ...prev, [cfg.key]: safeDays }));
                    const nextStart =
                      safeDays === 1
                        ? currentSched.startDate
                        : currentSched.startDate || today;
                    saveTraineeMetricSchedule(
                      cfg.key,
                      {
                        mode: 'interval',
                        everyDays: safeDays,
                        ...(nextStart ? { startDate: nextStart } : {}),
                      },
                      `עודכן תזמון "${cfg.title}"`
                    );
                  };

                  return (
                    <div
                      key={cfg.key}
                      style={{
                        background: 'var(--card)',
                        border: '1px solid var(--line)',
                        borderRadius: 18,
                        padding: 12,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span
                            style={{
                              width: 30,
                              height: 30,
                              borderRadius: 999,
                              background: 'var(--surface-2)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            <cfg.Icon size={15} />
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13.5, fontWeight: 800, color: 'var(--text)' }}>
                              {cfg.title}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              {cfg.hint}
                            </div>
                          </div>
                        </div>
                        <span
                          style={{
                            flexShrink: 0,
                            padding: '3px 8px',
                            borderRadius: 999,
                            fontSize: 11.5,
                            fontWeight: 700,
                            background: openToday
                              ? 'rgba(16, 185, 129, 0.14)'
                              : 'var(--surface-2)',
                            color: openToday ? 'var(--ok-text)' : 'var(--text-muted)',
                            border: openToday
                              ? '1px solid rgba(16, 185, 129, 0.35)'
                              : '1px solid var(--line)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {openToday ? `פתוח היום · ${summaryLabel}` : summaryLabel}
                        </span>
                      </div>

                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {(
                          [
                            { mode: 'hidden' as const, label: 'מוסתר' },
                            { mode: 'interval' as const, label: 'כל יום / X ימים' },
                            { mode: 'weekdays' as const, label: 'ימים בשבוע' },
                          ]
                        ).map((opt) => {
                          const active = currentSched.mode === opt.mode;
                          return (
                            <button
                              key={opt.mode}
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                if (active) return;
                                if (opt.mode === 'hidden') {
                                  saveTraineeMetricSchedule(
                                    cfg.key,
                                    { mode: 'hidden' },
                                    `${cfg.title} הוסתר מהמתאמן`
                                  );
                                } else if (opt.mode === 'interval') {
                                  const days = cfg.defaultIntervalDays;
                                  saveTraineeMetricSchedule(
                                    cfg.key,
                                    {
                                      mode: 'interval',
                                      everyDays: days,
                                      ...(days > 1 ? { startDate: today } : {}),
                                    },
                                    `עודכן תזמון "${cfg.title}"`
                                  );
                                } else {
                                  saveTraineeMetricSchedule(
                                    cfg.key,
                                    {
                                      mode: 'weekdays',
                                      weekdays:
                                        currentSched.weekdays && currentSched.weekdays.length > 0
                                          ? currentSched.weekdays
                                          : cfg.defaultWeekdays,
                                    },
                                    `עודכן תזמון "${cfg.title}"`
                                  );
                                }
                              }}
                              style={{
                                padding: '5px 9px',
                                borderRadius: 999,
                                fontSize: 12,
                                fontWeight: 700,
                                fontFamily: 'inherit',
                                cursor: busy ? 'wait' : 'pointer',
                                border: active
                                  ? '1px solid var(--sel-border)'
                                  : '1px solid var(--line)',
                                background: active ? 'var(--sel-bg)' : 'var(--surface-2)',
                                color: active ? 'var(--sel-text)' : 'var(--text-2)',
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>

                      {currentSched.mode === 'interval' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                            {cfg.quickIntervals.map((preset) => {
                              const presetActive =
                                (currentSched.everyDays || 1) === preset.days &&
                                (preset.days === 1 ? !currentSched.startDate : true);
                              return (
                                <button
                                  key={preset.days}
                                  type="button"
                                  disabled={busy}
                                  onClick={() => {
                                    setMetricsIntervalDrafts((prev) => ({
                                      ...prev,
                                      [cfg.key]: preset.days,
                                    }));
                                    saveTraineeMetricSchedule(
                                      cfg.key,
                                      {
                                        mode: 'interval',
                                        everyDays: preset.days,
                                        ...(preset.days > 1
                                          ? { startDate: currentSched.startDate || today }
                                          : {}),
                                      },
                                      `${cfg.title}: ${preset.label}`
                                    );
                                  }}
                                  className="btn-surface"
                                  style={{
                                    padding: '4px 9px',
                                    fontSize: 11.5,
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                    borderColor: presetActive ? 'var(--sel-border)' : undefined,
                                    background: presetActive ? 'var(--sel-bg)' : undefined,
                                    color: presetActive ? 'var(--sel-text)' : undefined,
                                  }}
                                >
                                  {preset.label}
                                </button>
                              );
                            })}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                            <NumberInput
                              size="xs"
                              label="כל X ימים (1 = כל יום)"
                              min={1}
                              max={90}
                              allowDecimal={false}
                              clampBehavior="none"
                              value={everyDaysDraft}
                              onChange={(val) =>
                                setMetricsIntervalDrafts((prev) => ({
                                  ...prev,
                                  [cfg.key]: val,
                                }))
                              }
                              style={{ width: 120 }}
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={commitCustomDays}
                              className="btn-volt"
                              style={{
                                height: 30,
                                padding: '0 10px',
                                fontSize: 12,
                                cursor: 'pointer',
                              }}
                            >
                              {busy ? 'שומר...' : 'שמור ימים'}
                            </button>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <label style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 600 }}>
                              מתאריך התחלה:
                            </label>
                            <input
                              type="date"
                              value={currentSched.startDate || ''}
                              disabled={busy}
                              onChange={(e) => {
                                const picked = e.target.value;
                                saveTraineeMetricSchedule(
                                  cfg.key,
                                  {
                                    mode: 'interval',
                                    everyDays: Math.max(1, Number(currentSched.everyDays) || 1),
                                    ...(picked ? { startDate: picked } : {}),
                                  },
                                  picked
                                    ? `${cfg.title} יתחיל מתאריך ${picked}`
                                    : `${cfg.title} הוגדר ללא תאריך התחלה`
                                );
                              }}
                              style={{
                                background: 'var(--surface-2)',
                                color: 'var(--text)',
                                border: '1px solid var(--line)',
                                borderRadius: 10,
                                padding: '3px 8px',
                                fontSize: 12,
                                colorScheme: 'dark',
                              }}
                            />
                            {currentSched.startDate && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  saveTraineeMetricSchedule(
                                    cfg.key,
                                    {
                                      mode: 'interval',
                                      everyDays: Math.max(1, Number(currentSched.everyDays) || 1),
                                    },
                                    `${cfg.title}: תאריך ההתחלה נוקה`
                                  )
                                }
                                style={{
                                  background: 'transparent',
                                  border: 'none',
                                  color: 'var(--text-secondary)',
                                  fontSize: 11.5,
                                  textDecoration: 'underline',
                                  cursor: 'pointer',
                                  fontFamily: 'inherit',
                                }}
                              >
                                נקה תאריך
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {currentSched.mode === 'weekdays' && (
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {HEBREW_WEEKDAY_LETTERS.map((letter, idx) => {
                            const selectedDays = currentSched.weekdays || [];
                            const isDayOn = selectedDays.includes(idx);
                            return (
                              <button
                                key={idx}
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const nextDays = isDayOn
                                    ? selectedDays.filter((d) => d !== idx)
                                    : [...selectedDays, idx].sort((a, b) => a - b);
                                  if (nextDays.length === 0) {
                                    saveTraineeMetricSchedule(
                                      cfg.key,
                                      { mode: 'hidden' },
                                      `${cfg.title} הוסתר (לא נבחרו ימים)`
                                    );
                                    return;
                                  }
                                  saveTraineeMetricSchedule(
                                    cfg.key,
                                    { mode: 'weekdays', weekdays: nextDays },
                                    `עודכנו ימי "${cfg.title}"`
                                  );
                                }}
                                style={{
                                  width: 34,
                                  height: 32,
                                  borderRadius: 999,
                                  border: isDayOn
                                    ? '1px solid var(--sel-border)'
                                    : '1px solid var(--line)',
                                  background: isDayOn ? 'var(--sel-bg)' : 'var(--surface-2)',
                                  color: isDayOn ? 'var(--sel-text)' : 'var(--text-2)',
                                  fontSize: 12.5,
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  fontFamily: 'inherit',
                                }}
                              >
                                {letter}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* פירוט תשובות ה-Onboarding וההיקפים של המתאמן */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 12,
              }}
            >
              <div
                style={{
                  background: 'var(--surface-2)',
                  padding: 16,
                  borderRadius: 22,
                  fontSize: 14,
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 15,
                    color: 'var(--text)',
                    marginBottom: 6,
                  }}
                >
                  אימונים, הליכה ואורח חיים
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>אורח חיים</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {selectedTrainee.onboarding?.activityLevel || '—'}{' '}
                  {selectedTrainee.onboarding?.activityLevelNote
                    ? `(${selectedTrainee.onboarding.activityLevelNote})`
                    : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>אימוני כוח</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {selectedTrainee.onboarding?.strengthWorkoutsPerWeek || '—'}{' '}
                  {selectedTrainee.onboarding?.strengthWorkoutsNote
                    ? `(${selectedTrainee.onboarding.strengthWorkoutsNote})`
                    : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>הליכה בשבוע</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {selectedTrainee.onboarding?.walkingSessionsPerWeek || '—'}{' '}
                  {selectedTrainee.onboarding?.walkingSessionsNote
                    ? `(${selectedTrainee.onboarding.walkingSessionsNote})`
                    : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>שעות שינה</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {selectedTrainee.onboarding?.sleepHours || '—'}
                  </span>
                </div>
              </div>

              <div
                style={{
                  background: 'var(--surface-2)',
                  padding: 16,
                  borderRadius: 22,
                  fontSize: 14,
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 15,
                    color: 'var(--text)',
                    marginBottom: 6,
                  }}
                >
                  היקפי גוף אחרונים (ס״מ)
                </div>
                {(() => {
                  const m =
                    selectedTrainee.measurementsHistory?.[
                      selectedTrainee.measurementsHistory.length - 1
                    ];
                  if (!m) {
                    return (
                      <div style={{ color: 'var(--text-muted)' }}>
                        המתאמן טרם הזין מדידת היקפים
                      </div>
                    );
                  }
                  return (
                    <div
                      className="num-mono"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr',
                        gap: 6,
                      }}
                    >
                      <div>
                        <b>חזה:</b> {m.chestCm ?? '—'} ס״מ
                      </div>
                      <div>
                        <b>בטן (פופיק):</b> {m.waistNavelCm ?? '—'} ס״מ
                      </div>
                      <div>
                        <b>זרוע:</b> {m.armCm ?? '—'} ס״מ
                      </div>
                      <div>
                        <b>ירך:</b> {m.thighCm ?? '—'} ס״מ
                      </div>
                    </div>
                  );
                })()}
              </div>

              <div
                style={{
                  background: 'var(--surface-2)',
                  padding: 16,
                  borderRadius: 22,
                  fontSize: 14,
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 15,
                    color: 'var(--text)',
                    marginBottom: 6,
                  }}
                >
                  העדפות תזונה, מטרה ואוכל מהשאלון (משפיע ישירות על ה-AI)
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>מטרה פעילה</span>
                  <span style={{ textAlign: 'end', minWidth: 0, fontWeight: 700 }}>
                    {selectedTrainee.onboarding?.goal || selectedTrainee.goal || 'לא הוגדרה'}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>סגנון</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {(
                    selectedTrainee.onboarding?.dietaryPreferences || []
                  ).join(', ') || '—'}{' '}
                  {selectedTrainee.onboarding?.dietaryPreferencesNote || ''}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>לא מוותר על</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {(
                    selectedTrainee.onboarding?.favoriteMustHaveFoods || []
                  ).join(', ') || '—'}{' '}
                  {selectedTrainee.onboarding?.favoriteMustHaveFoodsNote || ''}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                  <span style={{ color: 'var(--text-2)', flex: 'none' }}>אלרגיות / לא אוכל</span>
                  <span style={{ textAlign: 'end', minWidth: 0 }}>
                  {(
                    selectedTrainee.onboarding?.dislikedOrAllergies || []
                  ).join(', ') || '—'}{' '}
                  {selectedTrainee.onboarding?.dislikedOrAllergiesNote || ''}
                  </span>
                </div>
                {selectedTrainee.onboarding?.scheduleAndNotes && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
                    <span style={{ color: 'var(--text-2)', flex: 'none' }}>הערות למאמן</span>
                    <span style={{ textAlign: 'end', minWidth: 0 }}>
                    {selectedTrainee.onboarding.scheduleAndNotes}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* פאנל הנחיות מאמן, התאמת מטרה/שאלון ל-AI ואישור שליחה מפורש */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: 12,
                marginTop: 14,
              }}
            >
              <div
                style={{
                  background: 'var(--surface-2)',
                  padding: 16,
                  borderRadius: 20,
                  border: coachAiDirty
                    ? '1.5px solid rgba(245, 158, 11, 0.55)'
                    : '1px solid var(--line-2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 14,
                      fontWeight: 800,
                      color: 'var(--text)',
                    }}
                  >
                    <Brain size={16} />
                    <span>
                      מרכז הדרכה ושליחה ל-AI ({selectedTrainee.name})
                    </span>
                  </div>
                  <span
                    style={{
                      padding: '3px 10px',
                      borderRadius: 999,
                      fontSize: 12,
                      fontWeight: 700,
                      background: coachAiDirty
                        ? 'rgba(245, 158, 11, 0.14)'
                        : 'rgba(16, 185, 129, 0.14)',
                      color: coachAiDirty ? 'var(--warn-text)' : 'var(--ok-text)',
                      border: coachAiDirty
                        ? '1px solid rgba(245, 158, 11, 0.35)'
                        : '1px solid rgba(16, 185, 129, 0.35)',
                    }}
                  >
                    {coachAiDirty
                      ? '● יש שינויים שממתינים לאישור ושליחה ל-AI'
                      : coachAiConfirmedAt
                      ? `✓ נשמר ונשלח ל-AI (${coachAiConfirmedAt})`
                      : '✓ שמור ומחובר ל-AI'}
                  </span>
                </div>

                <div
                  style={{
                    padding: '8px 12px',
                    borderRadius: 14,
                    background: 'var(--card)',
                    border: '1px solid var(--line)',
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                    lineHeight: 1.45,
                  }}
                >
                  <strong style={{ color: 'var(--text)' }}>מה ה-AI מקבל כעת בפרומפט: </strong>
                  {buildTraineeAiContextLines(selectedTrainee).summaryLine}
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    בחיטוב, מאכלים אהובים משמינים מהשאלון מומרים אוטומטית לחלופות בריאות/כמות מדודה; במסה ניתנת עדיפות לצפיפות קלורית וחלבון.
                  </div>
                </div>

                {/* מטרת המתאמן עבור ה-AI */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)' }}>
                    מטרת המתאמן ל-AI:
                  </span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {[
                      'חיטוב וירידה באחוזי שומן',
                      'עלייה במסת שריר',
                      'שמירה ואורח חיים בריא',
                    ].map((gOpt) => {
                      const active = coachGoalDraft.trim() === gOpt;
                      return (
                        <button
                          key={gOpt}
                          type="button"
                          onClick={() => setCoachGoalDraft(gOpt)}
                          style={{
                            padding: '5px 11px',
                            borderRadius: 999,
                            border: active
                              ? '1px solid var(--sel-border)'
                              : '1px solid var(--line-2)',
                            background: active ? 'var(--sel-bg)' : 'var(--card)',
                            color: active ? 'var(--sel-text)' : 'var(--text)',
                            fontSize: 12.5,
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          {gOpt}
                        </button>
                      );
                    })}
                  </div>
                  <TextInput
                    size="xs"
                    placeholder="או כתוב מטרה מותאמת אישית..."
                    value={coachGoalDraft}
                    onChange={(e) => setCoachGoalDraft(e.currentTarget.value)}
                  />
                </div>

                {/* דגשים משלימים ישירות לפרופיל ה-AI מהשאלון */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                    gap: 8,
                  }}
                >
                  <TextInput
                    size="xs"
                    label="סגנון / הגבלות תזונה ל-AI"
                    placeholder="למשל: כשר, ללא לקטוז, ללא גלוטן"
                    value={prefDietNoteDraft}
                    onChange={(e) => setPrefDietNoteDraft(e.currentTarget.value)}
                  />
                  <TextInput
                    size="xs"
                    label="איסורים, אלרגיות ומה לא אוכל"
                    placeholder="למשל: לא אוכל דגים, רגיש לבוטנים"
                    value={prefAllergiesNoteDraft}
                    onChange={(e) => setPrefAllergiesNoteDraft(e.currentTarget.value)}
                  />
                  <TextInput
                    size="xs"
                    label="מאכלים אהובים שה-AI יתחשב בהם"
                    placeholder="למשל: שוקולד (יקבל חלופת חיטוב אם בחיטוב)"
                    value={prefFavNoteDraft}
                    onChange={(e) => setPrefFavNoteDraft(e.currentTarget.value)}
                  />
                  <TextInput
                    size="xs"
                    label="לו״ז אימונים והערות שגרה"
                    placeholder="למשל: מתאמן ב-19:00, רעב בערב"
                    value={prefScheduleNoteDraft}
                    onChange={(e) => setPrefScheduleNoteDraft(e.currentTarget.value)}
                  />
                </div>

                <div>
                  <Textarea
                    size="xs"
                    minRows={2}
                    label="הנחיות המאמן האישי ל-AI (עדיפות עליונה)"
                    description="לדוגמה: להמליץ בערב על חלבון רזה ונפח גבוה, להימנע מהצעות חלביות אחרי בשר, או להעדיף תחליפי חיטוב דלי קלוריות."
                    placeholder="למשל: המתאמן רגיש לגלוטן, מעדיף ארוחות בוקר קלות או חזה עוף/טונה בערב..."
                    value={coachAiNotesDraft}
                    onChange={(e) => setCoachAiNotesDraft(e.currentTarget.value)}
                  />
                </div>

                {onUpdateAiNotesAndSplit && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 10,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      לחץ לאישור כדי לשמור ולעדכן את מנוע ההמלצות והפיענוח של ה-AI:
                    </span>
                    <button
                      type="button"
                      disabled={isBusy(`ai-ctx-${selectedTrainee.id}`)}
                      onClick={() =>
                        runBusy(
                          `ai-ctx-${selectedTrainee.id}`,
                          async () => {
                            const res = await onUpdateAiNotesAndSplit(
                              selectedTrainee.id,
                              {
                                coachAiNotes: coachAiNotesDraft,
                                goal: coachGoalDraft.trim() || selectedTrainee.goal,
                                onboardingOverrides: {
                                  dietaryPreferencesNote: prefDietNoteDraft,
                                  favoriteMustHaveFoodsNote: prefFavNoteDraft,
                                  dislikedOrAllergiesNote: prefAllergiesNoteDraft,
                                  scheduleAndNotes: prefScheduleNoteDraft,
                                },
                              }
                            );
                            if (!res || !res.error) {
                              setCoachAiConfirmedAt(
                                new Date().toLocaleTimeString('he-IL', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })
                              );
                            }
                            return res;
                          },
                          'המידע נשמר בהצלחה ונשלח ישירות למנוע ה-AI!'
                        )
                      }
                      className="btn-volt"
                      style={{
                        height: 44,
                        padding: '0 20px',
                        borderRadius: 999,
                        fontSize: 14,
                        fontWeight: 800,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        cursor: 'pointer',
                      }}
                    >
                      {isBusy(`ai-ctx-${selectedTrainee.id}`) ? (
                        <BusyIcon size={15} />
                      ) : (
                        <Send size={15} />
                      )}
                      <span>
                        {isBusy(`ai-ctx-${selectedTrainee.id}`)
                          ? 'שומר ושולח ל-AI…'
                          : 'אשר ושמור שליחה ל-AI'}
                      </span>
                    </button>
                  </div>
                )}

                {/* הצגת כללי ההעדפות שה-AI למד + הוספת כלל ישיר ע"י המאמן */}
                <div style={{ marginTop: 4, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                      marginBottom: 8,
                    }}
                  >
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        color: 'var(--text-secondary)',
                      }}
                    >
                      כללים קבועים שה-AI שומר עבור המתאמן (
                      {(selectedTrainee.aiLearnedPreferences || []).length}):
                    </div>
                    {onUpdateAiNotesAndSplit && (
                      <Switch
                        size="xs"
                        color="teal"
                        disabled={isBusy(`ai-pref-vis-${selectedTrainee.id}`)}
                        checked={Boolean(selectedTrainee.showLearnedPreferencesInRecommendations)}
                        onChange={(e) => {
                          const nextVal = e.currentTarget.checked;
                          void runBusy(
                            `ai-pref-vis-${selectedTrainee.id}`,
                            () =>
                              onUpdateAiNotesAndSplit(selectedTrainee.id, {
                                showLearnedPreferencesInRecommendations: nextVal,
                              }),
                            nextVal
                              ? 'העדפות יוצגו למתאמן בדף ההצעות'
                              : 'העדפות הוסתרו מדף ההצעות של המתאמן'
                          );
                        }}
                        label={
                          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-2)' }}>
                            הצג בדף ההצעות למתאמן
                          </span>
                        }
                      />
                    )}
                  </div>
                  {(selectedTrainee.aiLearnedPreferences || []).length === 0 ? (
                    <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 8 }}>
                      טרם נלמדו או הוגדרו כללים קבועים.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                      {(selectedTrainee.aiLearnedPreferences || []).map(
                        (rule, idx) => (
                          <span
                            key={idx}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '4px 10px',
                              borderRadius: 999,
                              background: 'var(--fill-1)',
                              border: '1px solid var(--line-2)',
                              fontSize: 13,
                              color: 'var(--text)',
                              fontWeight: 700,
                            }}
                          >
                            <span>{rule}</span>
                            <button
                              type="button"
                              title="הסר כלל זה"
                              onClick={() => {
                                if (onUpdateAiNotesAndSplit) {
                                  const nextRules = (
                                    selectedTrainee.aiLearnedPreferences || []
                                  ).filter((_, i) => i !== idx);
                                  void runBusy(
                                    `ai-rule-del-${selectedTrainee.id}-${idx}`,
                                    () =>
                                      onUpdateAiNotesAndSplit(selectedTrainee.id, {
                                        aiLearnedPreferences: nextRules,
                                      }),
                                    'הכלל הוסר ועודכן ב-AI'
                                  );
                                }
                              }}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: '#ef4444',
                                cursor: 'pointer',
                                fontWeight: 800,
                                padding: 0,
                              }}
                            >
                              ×
                            </button>
                          </span>
                        )
                      )}
                    </div>
                  )}
                  {onUpdateAiNotesAndSplit && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <TextInput
                        size="xs"
                        style={{ flex: 1 }}
                        placeholder="הוסף כלל ישיר ל-AI (למשל: לא אוהב טונה, לא אוכל אבוקדו)..."
                        value={newAiRuleDraft}
                        onChange={(e) => setNewAiRuleDraft(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        disabled={!newAiRuleDraft.trim() || isBusy(`ai-rule-add-${selectedTrainee.id}`)}
                        onClick={() => {
                          const rule = newAiRuleDraft.trim();
                          if (!rule) return;
                          const nextRules = Array.from(
                            new Set([
                              ...(selectedTrainee.aiLearnedPreferences || []),
                              rule,
                            ])
                          ).slice(-30);
                          void runBusy(
                            `ai-rule-add-${selectedTrainee.id}`,
                            async () => {
                              const res = await onUpdateAiNotesAndSplit(selectedTrainee.id, {
                                aiLearnedPreferences: nextRules,
                              });
                              if (!res || !res.error) setNewAiRuleDraft('');
                              return res;
                            },
                            'הכלל נוסף ונשלח ל-AI!'
                          );
                        }}
                        className="btn-surface"
                        style={{
                          height: 32,
                          padding: '0 12px',
                          borderRadius: 999,
                          fontSize: 12.5,
                          fontWeight: 700,
                          cursor: newAiRuleDraft.trim() ? 'pointer' : 'not-allowed',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        + הוסף כלל ל-AI
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* פאנל ספריית ארוחות שמורות, שיחות מתאמן וניהול כלים מוגדרים */}
              <CoachSavedMealsPanel
                trainee={selectedTrainee}
                currentUserId={currentUser.id}
                actorRole={currentUser.role}
                initialExpandedPresetId={
                  focusedPresetChat?.traineeId === selectedTrainee.id
                    ? focusedPresetChat.presetId
                    : null
                }
                focusChatNonce={
                  focusedPresetChat?.traineeId === selectedTrainee.id
                    ? focusedPresetChat.nonce
                    : 0
                }
                onReplySavedMeal={onReplySavedMeal}
                onSavedMealAction={onSavedMealAction}
                onSendChatMessage={onSendChatMessage}
                onEditChatMessage={onEditChatMessage}
                onDeleteChatMessage={onDeleteChatMessage}
                onMarkChatRead={onMarkChatRead}
                onSyncActiveChatThread={onSyncActiveChatThread}
                onManageToolsAndUnits={onManageToolsAndUnits}
                onCustomFoodsUpdated={onCustomFoodsUpdated}
              />

              {/* כרטיס צ'ק-אין שבועי אחרון של המתאמן + העתקת דו"ח לוואטסאפ */}
              <div
                style={{
                  background: 'var(--surface-2)',
                  padding: 14,
                  borderRadius: 20,
                  border: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                }}
              >
                <div>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 8,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 800,
                        color: 'var(--text)',
                      }}
                    >
                      צ׳ק-אין שבועי אחרון ודו״ח סיכום
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const lastChk =
                          selectedTrainee.weeklyCheckIns?.[
                            selectedTrainee.weeklyCheckIns.length - 1
                          ];
                        const lastM =
                          selectedTrainee.measurementsHistory?.[
                            selectedTrainee.measurementsHistory.length - 1
                          ];
                        const act = selectedTrainee.activityTargets || {
                          weeklyWorkoutsTarget: 4,
                          weeklyCardioTarget: 3,
                          dailySleepTargetHours: 7.5,
                          dailyStepsTarget: 8000,
                        };
                        const allLogs = Object.values(
                          selectedTrainee.logs || {}
                        );
                        const workoutsDone = allLogs.filter(
                          (l) => l?.workoutLog?.completed
                        ).length;
                        const cardioReport = cardioTotalsForLogs(
                          selectedTrainee.logs,
                          Array.from({ length: 7 }, (_, i) => addDaysIso(today, -i))
                        );
                        const cardioReportTarget = getWeeklyCardioMinutesTarget(act);
                        const todayStepsReport =
                          selectedTrainee.logs?.[today]?.steps;
                        const stepsGoalReport = act.dailyStepsTarget ?? 8000;
                        const report = [
                          `📊 *דו"ח מתאמן SPOT - ${selectedTrainee.name}* (${today})`,
                          `• משקל נוכחי: ${selectedTrainee.currentWeight} ק"ג (יעד: ${selectedTrainee.targetWeight} ק"ג)`,
                          `• אימונים שתועדו: ${workoutsDone} (יעד שבועי: ${act.weeklyWorkoutsTarget})`,
                          `• צעדים היום: ${(todayStepsReport ?? 0).toLocaleString()} (יעד: ${stepsGoalReport.toLocaleString()})`,
                          `• הליכה/ריצה ב-7 הימים האחרונים: ${cardioReport.minutes} דק׳${cardioReport.km > 0 ? ` · ${formatKm(cardioReport.km)} ק"מ` : ''} (יעד שבועי: ${cardioReportTarget} דק׳)`,
                          lastM
                            ? `• היקפים: חזה ${lastM.chestCm || '—'} | בטן ${lastM.waistNavelCm || '—'} | זרוע ${lastM.armCm || '—'} | ירך ${lastM.thighCm || '—'} ס"מ`
                            : '',
                          lastChk
                            ? `• צ'ק-אין הרגשה (${lastChk.date}): אנרגיה ${lastChk.energyLevel}/5 | שובע ${lastChk.hungerLevel}/5 | שינה ${lastChk.sleepQuality}/5 ${lastChk.note ? `| "${lastChk.note}"` : ''}`
                            : '',
                        ]
                          .filter(Boolean)
                          .join('\n');
                        try {
                          if (
                            typeof navigator !== 'undefined' &&
                            navigator.clipboard?.writeText
                          ) {
                            await navigator.clipboard.writeText(report);
                          } else if (typeof document !== 'undefined') {
                            const ta = document.createElement('textarea');
                            ta.value = report;
                            ta.style.position = 'fixed';
                            ta.style.opacity = '0';
                            document.body.appendChild(ta);
                            ta.select();
                            document.execCommand('copy');
                            document.body.removeChild(ta);
                          }
                          showToast('דו״ח הסיכום הועתק ללוח (מוכן לוואטסאפ)');
                        } catch {
                          showToast('לא ניתן להעתיק ללוח בדפדפן זה', true);
                        }
                      }}
                      className="btn-surface"
                      style={{
                        padding: '5px 10px',
                        fontSize: 13,
                        fontWeight: 700,
                        cursor: 'pointer',
                        color: 'var(--text)',
                      }}
                    >
                      העתק דו״ח לוואטסאפ
                    </button>
                    <button
                      type="button"
                      onClick={() => setMealExportOpen(true)}
                      className="btn-surface"
                      style={{ padding: '5px 10px', fontSize: 13, fontWeight: 700, cursor: 'pointer', color: 'var(--text)' }}
                    >
                      ייצוא נתונים / פרומפט AI
                    </button>
                  </div>

                  {(() => {
                    const lastChk =
                      selectedTrainee.weeklyCheckIns?.[
                        selectedTrainee.weeklyCheckIns.length - 1
                      ];
                    if (!lastChk) {
                      return (
                        <div
                          style={{
                            fontSize: 13,
                            color: 'var(--text-muted)',
                            marginTop: 10,
                          }}
                        >
                          המתאמן טרם שלח צ׳ק-אין שבועי מהאפליקציה שלו.
                        </div>
                      );
                    }
                    return (
                      <div
                        style={{
                          fontSize: 13,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div>
                          <b>תאריך דיווח:</b> {lastChk.date} ·{' '}
                          <b>משקל בדיווח:</b> {lastChk.weightKg} ק״ג
                        </div>
                        <div style={{ display: 'flex', gap: 12 }}>
                          <span>
                            <b>אנרגיה:</b> {lastChk.energyLevel}/5
                          </span>
                          <span>
                            <b>שובע:</b> {lastChk.hungerLevel}/5
                          </span>
                          <span>
                            <b>איכות שינה:</b> {lastChk.sleepQuality}/5
                          </span>
                        </div>
                        {lastChk.note && (
                          <div
                            style={{
                              padding: '6px 10px',
                              borderRadius: 16,
                              background: 'var(--fill-1)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            &ldquo;{lastChk.note}&rdquo;
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>
          </div>
          </div>

          <div hidden={inspTab !== 'plan'}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))',
              gap: 20,
            }}
          >
            <div className="pro-card" style={{ padding: 22 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 18,
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>הגדרת ארוחות ומאקרו — {selectedTrainee.name}</span>
                  {isPlanDirty && (
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 800,
                        padding: '2px 8px',
                        borderRadius: 999,
                        background: 'rgba(245, 158, 11, 0.16)',
                        color: '#f59e0b',
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                      }}
                    >
                      יש שינויים שלא נשמרו
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  מאמן ראשי: {getCoachNameById(selectedTrainee.primaryCoachId)}
                </div>
              </div>

              <Select
                size="xs"
                w={160}
                value={selectedTrainee.id}
                onChange={(val) => val && handleSelectTrainee(val)}
                data={trainees.map((t) => ({ value: t.id, label: t.name }))}
              />
            </div>

            {planServerDiverged && (
              <div
                style={{
                  marginBottom: 14,
                  padding: '10px 12px',
                  borderRadius: 14,
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.42)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 700, color: '#f59e0b' }}>
                  תוכנית המתאמן עודכנה בשרת על ידי מאמן אחר בזמן שערכת. שמירה עלולה לדרוס שינויים.
                </span>
                <Button
                  size="xs"
                  variant="light"
                  color="orange"
                  onClick={() => {
                    clearDraftEntriesByPrefixes(['plan:', 'planMeal:']);
                    setRecOptionDrafts({});
                    setPlanDraft(JSON.parse(JSON.stringify(activeTraineePlan)));
                    setPlanToleranceDraft(selectedTrainee.tolerancePercent ?? 10);
                    setPlanBaseHash(
                      computeTraineePlanConflictHash(
                        activeTraineePlan,
                        selectedTrainee.tolerancePercent,
                        selectedTrainee.enableWorkoutRestSplit
                      )
                    );
                    showToast('נטענה גרסת התוכנית המעודכנת מהשרת');
                  }}
                >
                  טען גרסת שרת
                </Button>
              </div>
            )}

            {/* מתג בשליטת המאמן: האם לפתוח למתאמן פיצול לתפריט יום אימון / יום מנוחה */}
            <div
              style={{
                background: 'var(--surface-2)',
                padding: '10px 12px',
                borderRadius: 18,
                border: '1px solid var(--line)',
                marginBottom: 14,
              }}
            >
              <Switch
                color="orange"
                label="הפעל למתאמן זה תפריט נפרד ליום אימון וליום מנוחה (אם כבוי – למתאמן יוצג תפריט יומי אחיד ללא מתג אימון/מנוחה)"
                checked={Boolean(selectedTrainee.enableWorkoutRestSplit)}
                onChange={async (e) => {
                  const nextSplit = e.currentTarget.checked;
                  if (
                    !nextSplit &&
                    editingDayType === 'rest' &&
                    isPlanDirty &&
                    !confirmDanger(
                      'ישנם שינויים שלא נשמרו בתפריט יום המנוחה. לכבות פיצול ולהשליך שינויים?'
                    )
                  ) {
                    return;
                  }
                  if (!onUpdateAiNotesAndSplit) return;
                  if (nextSplit) {
                    const restMeals = selectedTrainee.restTemplate?.meals || [];
                    if (restMeals.length === 0) {
                      const res = await onUpdateAiNotesAndSplit(selectedTrainee.id, {
                        enableWorkoutRestSplit: true,
                        initializeRestFromWorkout: true,
                      });
                      if (res?.error) {
                        showToast(res.error, true);
                        return;
                      }
                      setPlanBaseHash(
                        computeTraineePlanConflictHash(
                          activeTraineePlan,
                          selectedTrainee.tolerancePercent,
                          true
                        )
                      );
                      showToast(
                        'נפתח למתאמן פיצול אימון/מנוחה ותפריט המנוחה הועתק מיום האימון'
                      );
                      return;
                    }
                    const differsFromWorkout =
                      normalizedTemplateBodySignature(selectedTrainee.restTemplate) !==
                      normalizedTemplateBodySignature(selectedTrainee.workoutTemplate);
                    if (differsFromWorkout) {
                      setSplitInitModal({
                        traineeId: selectedTrainee.id,
                        traineeName: selectedTrainee.name,
                      });
                      return;
                    }
                  }
                  const res = await onUpdateAiNotesAndSplit(selectedTrainee.id, {
                    enableWorkoutRestSplit: nextSplit,
                  });
                  if (res?.error) {
                    showToast(res.error, true);
                    return;
                  }
                  setPlanBaseHash(
                    computeTraineePlanConflictHash(
                      !nextSplit ? selectedTrainee.workoutTemplate : activeTraineePlan,
                      selectedTrainee.tolerancePercent,
                      nextSplit
                    )
                  );
                  if (!nextSplit) {
                    setEditingDayType('workout');
                  }
                  showToast(
                    nextSplit
                      ? 'נפתח למתאמן פיצול תפריט יום אימון / יום מנוחה'
                      : 'הוגדר תפריט יומי אחיד למתאמן (תפריט המנוחה נשמר ברקע במידה ותפעיל פיצול בעתיד)'
                  );
                }}
              />
            </div>

            <div
              style={{
                display: 'flex',
                gap: 10,
                marginBottom: 12,
                alignItems: 'flex-end',
                flexWrap: 'wrap',
              }}
            >
              {Boolean(selectedTrainee.enableWorkoutRestSplit) ? (
                <>
                  <Select
                    label="תפריט יום"
                    size="xs"
                    style={{ flex: '1 1 160px' }}
                    value={editingDayType}
                    onChange={(val) =>
                      val && handleSwitchPlanDayType(val as DayType)
                    }
                    data={[
                      { value: 'workout', label: 'יום אימון' },
                      { value: 'rest', label: 'יום מנוחה' },
                    ]}
                  />
                  <button
                    type="button"
                    onClick={handleCopyOppositeDayPlan}
                    className="btn-surface"
                    style={{
                      height: 30,
                      padding: '0 12px',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    <Copy size={13} />
                    <span>
                      {editingDayType === 'workout'
                        ? 'העתק מיום מנוחה'
                        : 'העתק מיום אימון'}
                    </span>
                  </button>
                </>
              ) : (
                <div
                  style={{
                    flex: '1 1 180px',
                    fontSize: 13,
                    fontWeight: 700,
                    color: 'var(--text-secondary)',
                    padding: '6px 0',
                  }}
                >
                  מצב פעיל: תפריט יומי אחיד לכל ימות השבוע
                </div>
              )}
              <NumberInput
                label="טווח גמישות (%)"
                placeholder="10"
                size="xs"
                w={120}
                value={getNumDraft(
                  `plan:${selectedTrainee.id}:tolerance`,
                  planToleranceDraft
                )}
                min={1}
                max={30}
                allowDecimal={false}
                clampBehavior="none"
                suffix="%"
                onChange={(val) =>
                  handleNumDraftChange(
                    `plan:${selectedTrainee.id}:tolerance`,
                    val,
                    (num) => setPlanToleranceDraft(num),
                    { min: 1, max: 30, integer: true }
                  )
                }
              />
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: 10,
                marginBottom: 14,
              }}
            >
              <TextInput
                size="xs"
                label="שם התוכנית"
                value={planDraft.name}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setPlanDraft((prev) => ({ ...prev, name: v }));
                }}
              />
              <TextInput
                size="xs"
                label="תיאור ודגשים לתוכנית"
                value={planDraft.description || ''}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setPlanDraft((prev) => ({ ...prev, description: v }));
                }}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {planDraft.meals.map((meal: MealTemplateSlot, index: number) => {
                const effectiveDayType: DayType =
                  selectedTrainee.enableWorkoutRestSplit ? editingDayType : 'workout';
                const planSlotScopeKey = `${selectedTrainee.id}:${effectiveDayType}:${meal.id}`;
                const savedOptsStr = formatRecommendedOptionsText(
                  meal.recommendedOptions
                );
                const draftOptsStr =
                  recOptionDrafts[planSlotScopeKey] !== undefined
                    ? recOptionDrafts[planSlotScopeKey]
                    : savedOptsStr;
                return (
                <div
                  key={meal.id}
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 20,
                    padding: 12,
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) 92px auto',
                      gap: 8,
                      alignItems: 'center',
                      marginBottom: 8,
                    }}
                  >
                    <input
                      aria-label={`שם ${meal.name}`}
                      value={meal.name}
                      onChange={(e) =>
                        updatePlanDraftMeal(meal.id, 'name', e.target.value)
                      }
                      style={{
                        background: 'var(--card)',
                        border: '1px solid var(--line)',
                        borderRadius: 10,
                        padding: '5px 9px',
                        color: 'var(--text-primary)',
                        fontWeight: 800,
                        fontSize: 13.5,
                        outline: 'none',
                        width: '100%',
                      }}
                    />
                    <TextInput
                      size="xs"
                      dir="ltr"
                      placeholder="08:00"
                      aria-label={`שעה עבור ${meal.name}`}
                      value={meal.timeHint || ''}
                      onChange={(e) =>
                        updatePlanDraftMeal(
                          meal.id,
                          'timeHint',
                          e.currentTarget.value
                        )
                      }
                      onBlur={(e) => {
                        const normalized = normalizeHhMmTime(
                          e.currentTarget.value
                        );
                        updatePlanDraftMeal(meal.id, 'timeHint', normalized || '');
                      }}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                      <button
                        type="button"
                        disabled={index === 0}
                        onClick={() => movePlanDraftMealSlot(index, -1)}
                        aria-label={`העלה את ${meal.name || 'הארוחה'} למעלה`}
                        title="העלה סלוט למעלה"
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: index === 0 ? 'var(--text-muted)' : 'var(--text-2)',
                          cursor: index === 0 ? 'not-allowed' : 'pointer',
                          padding: 4,
                          minWidth: 28,
                          minHeight: 28,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: index === 0 ? 0.45 : 1,
                        }}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        disabled={index === planDraft.meals.length - 1}
                        onClick={() => movePlanDraftMealSlot(index, 1)}
                        aria-label={`הורד את ${meal.name || 'הארוחה'} למטה`}
                        title="הורד סלוט למטה"
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color:
                            index === planDraft.meals.length - 1
                              ? 'var(--text-muted)'
                              : 'var(--text-2)',
                          cursor:
                            index === planDraft.meals.length - 1
                              ? 'not-allowed'
                              : 'pointer',
                          padding: 4,
                          minWidth: 28,
                          minHeight: 28,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: index === planDraft.meals.length - 1 ? 0.45 : 1,
                        }}
                      >
                        <ArrowDown size={14} />
                      </button>
                      <button
                        type="button"
                        disabled={planDraft.meals.length <= 1}
                        onClick={() => removeMealFromPlanDraft(meal.id)}
                        aria-label={`הסר את ${meal.name || 'הארוחה'}`}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color:
                            planDraft.meals.length <= 1
                              ? 'var(--text-muted)'
                              : '#ef4444',
                          cursor:
                            planDraft.meals.length <= 1 ? 'not-allowed' : 'pointer',
                          padding: 4,
                        }}
                        title="הסר ארוחה מהתפריט"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="spot-macro-4-grid">
                    <NumberInput
                      size="xs"
                      label="קלוריות"
                      placeholder="0"
                      clampBehavior="none"
                      value={getNumDraft(
                        `planMeal:${planSlotScopeKey}:calories`,
                        meal.targets.calories
                      )}
                      min={0}
                      step={25}
                      allowDecimal={false}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `planMeal:${planSlotScopeKey}:calories`,
                          val,
                          (num) =>
                            updatePlanDraftMeal(meal.id, 'calories', num),
                          { min: 0, integer: true }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="חלבון (g)"
                      placeholder="0"
                      clampBehavior="none"
                      value={getNumDraft(
                        `planMeal:${planSlotScopeKey}:protein`,
                        meal.targets.protein
                      )}
                      min={0}
                      decimalScale={1}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `planMeal:${planSlotScopeKey}:protein`,
                          val,
                          (num) =>
                            updatePlanDraftMeal(meal.id, 'protein', num),
                          { min: 0, roundDecimals: 1 }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="פחמימה (g)"
                      placeholder="0"
                      clampBehavior="none"
                      value={getNumDraft(
                        `planMeal:${planSlotScopeKey}:carbs`,
                        meal.targets.carbs
                      )}
                      min={0}
                      decimalScale={1}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `planMeal:${planSlotScopeKey}:carbs`,
                          val,
                          (num) => updatePlanDraftMeal(meal.id, 'carbs', num),
                          { min: 0, roundDecimals: 1 }
                        )
                      }
                    />
                    <NumberInput
                      size="xs"
                      label="שומן (g)"
                      placeholder="0"
                      clampBehavior="none"
                      value={getNumDraft(
                        `planMeal:${planSlotScopeKey}:fat`,
                        meal.targets.fat
                      )}
                      min={0}
                      decimalScale={1}
                      onChange={(val) =>
                        handleNumDraftChange(
                          `planMeal:${planSlotScopeKey}:fat`,
                          val,
                          (num) => updatePlanDraftMeal(meal.id, 'fat', num),
                          { min: 0, roundDecimals: 1 }
                        )
                      }
                    />
                  </div>
                  {(() => {
                    const liveCal = resolveNumericValue(
                      numericDrafts[`planMeal:${planSlotScopeKey}:calories`],
                      meal.targets.calories,
                      { min: 0, integer: true }
                    );
                    const liveProt = resolveNumericValue(
                      numericDrafts[`planMeal:${planSlotScopeKey}:protein`],
                      meal.targets.protein,
                      { min: 0, roundDecimals: 1 }
                    );
                    const liveCarbs = resolveNumericValue(
                      numericDrafts[`planMeal:${planSlotScopeKey}:carbs`],
                      meal.targets.carbs,
                      { min: 0, roundDecimals: 1 }
                    );
                    const liveFat = resolveNumericValue(
                      numericDrafts[`planMeal:${planSlotScopeKey}:fat`],
                      meal.targets.fat,
                      { min: 0, roundDecimals: 1 }
                    );
                    const macroDev = getMacroCalorieDeviation({
                      calories: liveCal,
                      protein: liveProt,
                      carbs: liveCarbs,
                      fat: liveFat,
                    });
                    if (!macroDev.isMismatch) return null;
                    return (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                          marginTop: 8,
                          padding: '6px 10px',
                          borderRadius: 10,
                          background: 'rgba(245, 158, 11, 0.12)',
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                          fontSize: 11.5,
                          color: '#f59e0b',
                          fontWeight: 700,
                        }}
                      >
                        <span>
                          פער מאקרו↔קלוריות: 4P+4C+9F = {macroDev.expectedCalories} קק״ל (פער {macroDev.diffCalories})
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            clearDraftEntriesByPrefixes([
                              `planMeal:${planSlotScopeKey}:calories`,
                            ]);
                            updatePlanDraftMeal(
                              meal.id,
                              'calories',
                              macroDev.expectedCalories
                            );
                          }}
                          style={{
                            background: 'rgba(245, 158, 11, 0.2)',
                            border: '1px solid rgba(245, 158, 11, 0.45)',
                            borderRadius: 8,
                            color: '#f59e0b',
                            fontWeight: 800,
                            fontSize: 11,
                            padding: '3px 8px',
                            cursor: 'pointer',
                          }}
                        >
                          התאם ל-{macroDev.expectedCalories}
                        </button>
                      </div>
                    );
                  })()}
                  <div style={{ marginTop: 8 }}>
                    <TextInput
                      size="xs"
                      label="אופציות ארוחה מומלצות למתאמן (מופרדות ב- | )"
                      placeholder="למשל: 2 ביצים + חצי קוטג' + 2 פרוסות לחם | יוגורט חלבון + בננה + 10 שקדים"
                      value={draftOptsStr}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setRecOptionDrafts((prev) => ({
                          ...prev,
                          [planSlotScopeKey]: v,
                        }));
                      }}
                      onBlur={() => {
                        if (recOptionDrafts[planSlotScopeKey] === undefined) return;
                        const raw = recOptionDrafts[planSlotScopeKey];
                        updatePlanDraftMeal(meal.id, 'recommendedOptions', raw);
                      }}
                    />
                  </div>
                </div>
                );
              })}
            </div>

            {(() => {
              const planTotals = sumMacros(
                planDraft.meals.map((m) => m.targets)
              );
              return (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginTop: 16,
                    flexWrap: 'wrap',
                    gap: 10,
                  }}
                >
                  <button
                    type="button"
                    onClick={addMealToPlanDraft}
                    className="btn-surface"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '8px 14px',
                      fontSize: 13,
                      cursor: 'pointer',
                    }}
                  >
                    <Plus size={14} />
                    <span>הוסף ארוחה ({planDraft.meals.length + 1})</span>
                  </button>

                  <div
                    className="num-mono"
                    style={{
                      fontSize: 13,
                      fontWeight: 800,
                      color: 'var(--text)',
                    }}
                  >
                    סה״כ יומי:{' '}
                    <span style={{ color: 'var(--accent-volt)' }}>
                      {planTotals.calories} קק״ל
                    </span>{' '}
                    · ח׳ {planTotals.protein}g · פ׳ {planTotals.carbs}g · ש׳{' '}
                    {planTotals.fat}g
                  </div>

                  {(() => {
                    const todayKey = israelTodayKey();
                    const liveStart = livePlanStartDate(selectedTrainee);
                    const pending = liveStart && liveStart > todayKey;
                    if (!isPlanDirty && !pending) return null;
                    const fmt = (iso: string) => {
                      const [y, m, d] = iso.split('-');
                      return `${Number(d)}/${Number(m)}/${y.slice(2)}`;
                    };
                    return (
                      <div
                        data-testid="plan-effective-from"
                        style={{
                          width: '100%',
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: 8,
                          fontSize: 12.5,
                          color: 'var(--text-dim)',
                        }}
                      >
                        {pending && (
                          <span style={{ width: '100%' }}>
                            התוכנית השמורה נכנסת לתוקף ב־{fmt(liveStart)}. עד אז חלה התוכנית הקודמת.
                          </span>
                        )}
                        {isPlanDirty && (
                          <>
                            <NativeSelect
                              size="xs"
                              label="השינוי חל"
                              value={planEffectiveMode}
                              onChange={(e) =>
                                setPlanEffectiveMode(
                                  e.currentTarget.value as 'today' | 'date' | 'all'
                                )
                              }
                              data={[
                                { value: 'today', label: 'מהיום (ימים קודמים לא משתנים)' },
                                { value: 'date', label: 'מתאריך שאבחר' },
                                { value: 'all', label: 'על כל הימים, גם בעבר' },
                              ]}
                            />
                            {planEffectiveMode === 'date' && (
                              <TextInput
                                size="xs"
                                type="date"
                                label="מתאריך"
                                value={planEffectiveDate}
                                min={shiftDateKey(todayKey, -TARGET_EFFECTIVE_MAX_PAST_DAYS)}
                                max={shiftDateKey(todayKey, TARGET_EFFECTIVE_MAX_FUTURE_DAYS)}
                                onChange={(e) => setPlanEffectiveDate(e.currentTarget.value)}
                              />
                            )}
                            {planEffectiveMode === 'all' && (
                              <span style={{ color: 'var(--status-warn)', width: '100%' }}>
                                היעדים של כל הימים שעברו יחושבו מחדש לפי התוכנית הזו.
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })()}

                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={openSavePlanAsTemplateModal}
                      className="btn-surface"
                      style={{
                        padding: '9px 12px',
                        fontSize: 12.5,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                      }}
                    >
                      <BookmarkPlus size={14} />
                      <span>שמור כתבנית אישית</span>
                    </button>
                    {isPlanDirty && (
                      <button
                        type="button"
                        disabled={isBusy('save-trainee-plan')}
                        onClick={resetPlanDraft}
                        className="btn-surface"
                        style={{
                          padding: '9px 14px',
                          fontSize: 13,
                          cursor: 'pointer',
                        }}
                      >
                        ביטול שינויים
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy('save-trainee-plan') || !isPlanDirty}
                      onClick={handleSaveTraineePlan}
                      className={isPlanDirty ? 'btn-volt' : 'btn-surface'}
                      style={{
                        padding: '10px 18px',
                        fontSize: 13,
                        fontWeight: 800,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        cursor:
                          isBusy('save-trainee-plan') || !isPlanDirty
                            ? 'default'
                            : 'pointer',
                        opacity: !isPlanDirty ? 0.72 : 1,
                      }}
                    >
                      {isBusy('save-trainee-plan') ? (
                        <BusyIcon size={14} />
                      ) : (
                        <Check size={14} />
                      )}
                      <span>
                        {isBusy('save-trainee-plan')
                          ? 'שומר תוכנית...'
                          : isPlanDirty
                          ? 'שמור תוכנית למתאמן *'
                          : '✓ התוכנית שמורה'}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
          </div>
          </div>

          {mealClipboard.renderMenu(false)}
          <div className="pro-card" hidden={inspTab !== 'journal'} style={{ padding: 22 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 10,
                marginBottom: 14,
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 800 }}>
                  יומן אכילה וצ׳אט — {selectedTrainee.name}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  הודעות הצ׳אט נשלחות חתומות על שמך ({currentUser.name}) בזמן אמת
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  aria-label="יום קודם"
                  className="btn-surface"
                  onClick={() => setCoachJournalDate((d) => addDaysIso(d, -1))}
                  style={{ width: 32, height: 32, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
                >
                  <ChevronRight size={15} />
                </button>
                <input
                  type="date"
                  aria-label="בחר תאריך ביומן המתאמן"
                  value={coachJournalDate}
                  onChange={(e) => {
                    if (e.target.value) setCoachJournalDate(e.target.value);
                  }}
                  style={{
                    height: 32,
                    borderRadius: 10,
                    border: '1px solid var(--line)',
                    background: 'var(--surface-2)',
                    color: 'var(--text)',
                    padding: '0 8px',
                    fontSize: 13,
                    colorScheme: 'dark',
                  }}
                />
                <button
                  type="button"
                  aria-label="יום הבא"
                  className="btn-surface"
                  onClick={() => setCoachJournalDate((d) => addDaysIso(d, 1))}
                  style={{ width: 32, height: 32, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
                >
                  <ChevronLeft size={15} />
                </button>
                {coachJournalDate !== today && (
                  <button
                    type="button"
                    className="btn-surface"
                    onClick={() => setCoachJournalDate(today)}
                    style={{ height: 32, padding: '0 10px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                  >
                    היום
                  </button>
                )}
                {selectedTrainee.enableWorkoutRestSplit && (() => {
                  const journalDayType: DayType =
                    selectedTrainee.logs?.[coachJournalDate]?.dayType === 'rest'
                      ? 'rest'
                      : 'workout';
                  const isRest = journalDayType === 'rest';
                  const nextDayType: DayType = isRest ? 'workout' : 'rest';
                  return (
                    <button
                      type="button"
                      disabled={!onUpdateDayType || isBusy('journal-daytype')}
                      title="לחץ להחלפת סוג היום של המתאמן בתאריך זה"
                      onClick={() => {
                        if (!onUpdateDayType) return;
                        void runBusy(
                          'journal-daytype',
                          () =>
                            onUpdateDayType(
                              selectedTrainee.id,
                              coachJournalDate,
                              nextDayType
                            ),
                          `התאריך ${coachJournalDate} עודכן ל${
                            nextDayType === 'rest' ? 'יום מנוחה' : 'יום אימון'
                          }`
                        );
                      }}
                      style={{
                        height: 32,
                        padding: '0 10px',
                        borderRadius: 10,
                        border: isRest
                          ? '1px solid rgba(56, 189, 248, 0.45)'
                          : '1px solid rgba(214, 125, 9, 0.45)',
                        background: isRest
                          ? 'rgba(56, 189, 248, 0.14)'
                          : 'rgba(214, 125, 9, 0.14)',
                        color: isRest ? '#38bdf8' : 'var(--accent)',
                        fontSize: 12,
                        fontWeight: 700,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        cursor: onUpdateDayType ? 'pointer' : 'default',
                      }}
                    >
                      {isBusy('journal-daytype') && <BusyIcon size={12} />}
                      <span>{isRest ? 'יום מנוחה' : 'יום אימון'}</span>
                      {onUpdateDayType && (
                        <span style={{ opacity: 0.75, fontSize: 11 }}>⇄</span>
                      )}
                    </button>
                  );
                })()}
              </div>
            </div>

            {(() => {
              const unreadDates = coachInboxItems
                .filter(
                  (it) =>
                    it.traineeId === selectedTrainee.id &&
                    it.targetKind === 'logged_meal' &&
                    it.unreadCount > 0 &&
                    it.date &&
                    it.date !== coachJournalDate
                )
                .slice(0, 5);
              if (unreadDates.length === 0) return null;
              return (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
                  {unreadDates.map((ud) => (
                    <button
                      key={ud.key}
                      type="button"
                      onClick={() => openInboxConversation(ud)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 999,
                        border: '1px solid var(--accent-soft)',
                        background: 'rgba(204, 255, 0, 0.1)',
                        color: 'var(--accent-volt)',
                        fontSize: 12,
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        fontFamily: 'inherit',
                      }}
                    >
                      <MessageSquare size={12} />
                      <span>
                        {ud.targetLabel} ({ud.unreadCount} חדש)
                      </span>
                    </button>
                  ))}
                </div>
              );
            })()}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {(() => {
                const journalDayLog = selectedTrainee.logs?.[coachJournalDate];
                // the plan in force on that day (target history, GAPS H54)
                const activeJournalTpl = getActiveTraineeTemplate(
                  selectedTrainee,
                  journalDayLog?.dayType,
                  coachJournalDate
                );
                return [
                  ...activeJournalTpl.meals.map((slot) => ({
                    slot,
                    isOrphan: false,
                  })),
                  ...getOrphanedLoggedSlots(
                    journalDayLog,
                    activeJournalTpl,
                    selectedTrainee
                  ).map(({ slot }) => ({
                    slot,
                    isOrphan: true,
                  })),
                ];
              })().map(({ slot, isOrphan }) => {
                const entry = selectedTrainee.logs?.[coachJournalDate]?.meals?.[slot.id];
                const items = entry?.items || [];
                const mealTotals = sumMacros(items.map((i) => i.macros));
                const draftKey = `${selectedTrainee.id}-${coachJournalDate}-${slot.id}`;
                const draftVal =
                  feedbackDrafts[draftKey] ?? entry?.coachFeedback ?? '';
                const chatSummary = getMealChatSummary(entry, {
                  date: coachJournalDate,
                  trainee: selectedTrainee,
                });
                const unreadChat = chatSummary?.unreadForCoach || 0;
                const totalChat = chatSummary?.count || 0;
                const openSlotChatModal = (quoteTarget?: MealChatQuotedTarget) => {
                  setCoachMealChatTarget({
                    traineeId: selectedTrainee.id,
                    date: coachJournalDate,
                    mealSlotId: slot.id,
                  });
                  if (quoteTarget) {
                    setTimeout(() => {
                      setCoachChatQuotedTargets((prev) => {
                        const key = `${quoteTarget.itemId}:${quoteTarget.componentId || ''}`;
                        if (
                          prev.some(
                            (q) => `${q.itemId}:${q.componentId || ''}` === key
                          )
                        ) {
                          return prev;
                        }
                        return [...prev, quoteTarget].slice(0, 20);
                      });
                    }, 30);
                  }
                  setCoachChatFocusNonce((n) => n + 1);
                };

                return (
                  <div
                    key={slot.id}
                    {...mealClipboard.cardProps(slot)}
                    style={{
                      ...CARD_PRESS_STYLE,
                      opacity: mealClipboard.isCutFrom(slot.id) ? 0.55 : 1,
                      background: 'var(--surface-2)',
                      border:
                        unreadChat > 0
                          ? '1.5px solid var(--accent-soft)'
                          : isOrphan
                          ? '1px dashed var(--line-2, var(--line))'
                          : '1px solid var(--line)',
                      borderRadius: 20,
                      padding: 14,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 8,
                      }}
                    >
                      <div style={{ fontWeight: 800, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{slot.name}</span>
                        {isOrphan && (
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              padding: '1px 7px',
                              borderRadius: 999,
                              background: 'var(--surface-3, var(--card))',
                              color: 'var(--text-2)',
                              border: '1px solid var(--line)',
                            }}
                          >
                            מתפריט קודם
                          </span>
                        )}
                        {(entry?.mealTime || slot.timeHint) && (
                          <span
                            dir="ltr"
                            className="num-mono"
                            style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)' }}
                          >
                            {entry?.mealTime || slot.timeHint}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                        <div
                          className="num-mono"
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            color: items.length > 0 ? 'var(--text)' : 'var(--text-muted)',
                          }}
                        >
                          <span dir="ltr">{mealTotals.calories} / {slot.targets.calories}</span> קק״ל · ח׳{' '}
                          {mealTotals.protein}g
                        </div>
                        {mealClipboard.menuButton(slot, 34)}
                      </div>
                    </div>

                    {items.length === 0 ? (
                      <div
                        style={{
                          fontSize: 13,
                          color: 'var(--text-muted)',
                          marginBottom: 10,
                        }}
                      >
                        טרם הוזנו פריטים לארוחה זו.
                      </div>
                    ) : (
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                          marginBottom: 10,
                          padding: '8px 10px',
                          background: 'var(--surface-2)',
                          borderRadius: 16,
                        }}
                      >
                        {items.map((it) => {
                          const isComposite = hasCompositeComponents(it);
                          const isExpanded = Boolean(expandedCoachDishIds[it.id]);
                          return (
                          <div key={it.id} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              fontSize: 13,
                              gap: 8,
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              {it.itemTime && (
                                <span
                                  dir="ltr"
                                  className="num-mono"
                                  style={{ color: 'var(--text-2)', marginLeft: 5 }}
                                >
                                  {it.itemTime} ·
                                </span>
                              )}
                              <span>{it.name}</span>{' '}
                              <span style={{ color: 'var(--text-muted)' }}>
                                ({displayAmountLabel(it)})
                              </span>
                              {/* How the trainee's weight is counted: cooked/raw, with bones, skinless... */}
                              {itemStateSummary(it) && (
                                <span data-testid="coach-item-state" style={{ color: 'var(--text-2)', fontSize: 11.5 }}>
                                  · {itemStateSummary(it)}
                                </span>
                              )}
                              {isAiInvolvedItem(it) && (
                                <span style={{ color: 'var(--warn-text)', fontSize: 11.5, fontWeight: 700, marginInlineStart: 4 }}>
                                  · {aiValuesLabel(it)}
                                </span>
                              )}
                              {isComposite && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedCoachDishIds((prev) => ({
                                      ...prev,
                                      [it.id]: !prev[it.id],
                                    }))
                                  }
                                  style={{
                                    border: '1px solid var(--line)',
                                    background: 'var(--card)',
                                    color: 'var(--text-2)',
                                    borderRadius: 999,
                                    padding: '1px 7px',
                                    fontSize: 11,
                                    fontWeight: 700,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 3,
                                    cursor: 'pointer',
                                  }}
                                >
                                  <Layers size={10} />
                                  <span>{it.components!.length} מרכיבים</span>
                                </button>
                              )}
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                              <span className="num-mono" style={{ fontWeight: 700 }}>
                                {it.macros.calories} קק״ל
                              </span>
                              {onSendChatMessage && (
                                <button
                                  type="button"
                                  title={`צטט את ${it.name} בצ׳אט`}
                                  onClick={() =>
                                    openSlotChatModal({
                                      itemId: it.id,
                                      name: it.name,
                                      grams: Math.round(it.grams),
                                      calories: Math.round(it.macros.calories),
                                    })
                                  }
                                  className="btn-surface"
                                  style={{
                                    height: 24,
                                    padding: '0 8px',
                                    borderRadius: 999,
                                    fontSize: 11,
                                    fontWeight: 700,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 3,
                                    cursor: 'pointer',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  <Reply size={11} />
                                  <span>הגב</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {isComposite && isExpanded && (
                            <div
                              style={{
                                paddingInlineStart: 12,
                                borderInlineStart: '2px solid var(--line-2)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 3,
                                fontSize: 11.5,
                                color: 'var(--text-2)',
                              }}
                            >
                              {it.components!.map((comp) => (
                                <div key={comp.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                  <span>
                                    {comp.name} ({comp.grams % 1 === 0 ? Math.round(comp.grams) : comp.grams}g)
                                    {itemStateSummary(comp) ? ` · ${itemStateSummary(comp)}` : ''}
                                    {(isAiInvolvedItem(comp) && !isAiInvolvedItem(it)) || comp.catalogRef?.applied
                                      ? ` · ${aiValuesLabel(comp)}`
                                      : ''}
                                    {comp.spiceDetails && comp.spiceDetails.length > 0 ? ` · ${comp.spiceDetails.join(', ')}` : ''}
                                  </span>
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                                    <span className="num-mono">
                                      {comp.macros.calories} קק״ל
                                    </span>
                                    {onSendChatMessage && (
                                      <button
                                        type="button"
                                        title={`צטט את ${comp.name} בצ׳אט`}
                                        onClick={() =>
                                          openSlotChatModal({
                                            itemId: it.id,
                                            componentId: comp.id,
                                            name: comp.name,
                                            parentDishName: it.name,
                                            grams: Math.round(comp.grams),
                                            calories: Math.round(comp.macros.calories),
                                          })
                                        }
                                        style={{
                                          border: '1px solid var(--line)',
                                          background: 'transparent',
                                          color: 'var(--accent)',
                                          borderRadius: 999,
                                          padding: '1px 6px',
                                          fontSize: 10.5,
                                          fontWeight: 700,
                                          cursor: 'pointer',
                                          fontFamily: 'inherit',
                                        }}
                                      >
                                        צטט
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                          </div>
                          );
                        })}
                      </div>
                    )}

                        {onSendChatMessage ? (
                          <button
                            type="button"
                            onClick={() => openSlotChatModal()}
                            style={{
                              width: '100%',
                              textAlign: 'right',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              padding: '10px 12px',
                              borderRadius: 14,
                              background:
                                unreadChat > 0 ? 'rgba(204, 255, 0, 0.08)' : 'var(--card)',
                              border:
                                unreadChat > 0
                                  ? '1px solid var(--accent-soft)'
                                  : '1px solid var(--line)',
                              cursor: 'pointer',
                              fontFamily: 'inherit',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                              <MessageSquare
                                size={15}
                                color={unreadChat > 0 ? 'var(--accent-volt)' : 'var(--accent)'}
                                style={{ flexShrink: 0 }}
                              />
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                                    {totalChat > 0 ? `צ׳אט ארוחה (${totalChat} הודעות)` : 'פתח צ׳אט ארוחה עם המתאמן'}
                                  </span>
                                  {unreadChat > 0 && (
                                    <span
                                      className="num-mono"
                                      style={{
                                        padding: '1px 7px',
                                        borderRadius: 999,
                                        fontSize: 11,
                                        fontWeight: 800,
                                        background: 'var(--accent-volt)',
                                        color: '#050608',
                                      }}
                                    >
                                      חדש ({unreadChat})
                                    </span>
                                  )}
                                </div>
                                {chatSummary?.lastPreview && (
                                  <div
                                    style={{
                                      fontSize: 12,
                                      color: 'var(--text-2)',
                                      marginTop: 2,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {chatSummary.lastSenderName ? `${chatSummary.lastSenderName}: ` : ''}
                                    {chatSummary.lastPreview}
                                  </div>
                                )}
                              </div>
                            </div>
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 700,
                                color: 'var(--accent)',
                                flexShrink: 0,
                              }}
                            >
                              פתח צ׳אט
                            </span>
                          </button>
                        ) : (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        runBusy(
                          `fb-${selectedTrainee.id}-${slot.id}`,
                          () =>
                            onAddCoachFeedback(
                              selectedTrainee.id,
                              coachJournalDate,
                              slot.id,
                              draftVal
                            ),
                          `הפידבק נשמר תחת השם "${currentUser.name}"`
                        );
                      }}
                      style={{ display: 'flex', gap: 8 }}
                    >
                      <input
                        placeholder={`כתוב פידבק בשם ${currentUser.name}...`}
                        value={draftVal}
                        disabled={isBusy(`fb-${selectedTrainee.id}-${slot.id}`)}
                        onChange={(e) => {
                          const val = e.target.value;
                          setFeedbackDrafts((prev) => ({
                            ...prev,
                            [draftKey]: val,
                          }));
                        }}
                        style={{
                          flex: 1,
                          background: 'var(--card)',
                          border: '1px solid var(--line)',
                          borderRadius: 16,
                          padding: '7px 12px',
                          color: 'var(--text-primary)',
                          fontSize: 13,
                        }}
                      />
                      <button
                        type="submit"
                        disabled={isBusy(`fb-${selectedTrainee.id}-${slot.id}`)}
                        className="btn-volt"
                        style={{
                          padding: '7px 14px',
                          fontSize: 13,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 5,
                          cursor: 'pointer',
                        }}
                      >
                        {isBusy(`fb-${selectedTrainee.id}-${slot.id}`) ? (
                          <BusyIcon size={12} />
                        ) : (
                          <Send size={12} />
                        )}
                        <span>
                          {isBusy(`fb-${selectedTrainee.id}-${slot.id}`)
                            ? 'שולח...'
                            : 'שלח'}
                        </span>
                      </button>
                    </form>
                        )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* תצוגה 3: ספריית טמפלייטים דו-שכבתית (מערכתיים + אישיים של המאמן)     */}
      {/* ===================================================================== */}
      {activeSection === 'templates' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Library list (design: CoachTemplates) — picking a card selects it for editing below */}
          <header style={{ display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>תפריטים</span>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, lineHeight: 1.2 }}>ספריית טמפלייטים</h1>
          </header>
          <SegmentedPill
            ariaLabel="סוג טמפלייט"
            value={tplScope}
            onChange={(v) => setTplScope(v as 'all' | 'system' | 'mine' | 'foods')}
            options={[
              { value: 'all', label: 'הכל' },
              { value: 'system', label: 'מערכת' },
              {
                value: 'mine',
                label: isSuperAdmin ? 'אישיים של מאמנים' : 'האישיים שלי',
              },
              { value: 'foods', label: `מוצרים אישיים (${coachAndGlobalFoods.length})` },
            ]}
          />
          {tplScope === 'foods' ? (
            <CustomFoodsLibraryPanel
              mode="coach-library"
              actorRole={currentUser.role}
              foods={coachAndGlobalFoods}
              onMutated={(res) => onCustomFoodsUpdated?.(res)}
              title={
                isSuperAdmin
                  ? 'מאגר מוצרים אישיים וגלובליים (מנהל ראשי)'
                  : 'המוצרים האישיים שלי'
              }
              subtitle={
                isSuperAdmin
                  ? 'צור מוצרים פרטיים למאמן, משותפים למתאמנים שלך, או משותפים לכל המשתמשים באפליקציה.'
                  : 'מוצר שתסמן כמשותף יופיע אצל כל המתאמנים שלך בחיפוש ובפענוח ה-AI. תוכל גם לשתף מוצר של מתאמן ספציפי מכרטיס המתאמן.'
              }
            />
          ) : (
            <>
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                }}
              >
                <TextInput
                  size="xs"
                  placeholder="חפש טמפלייט או ארוחה..."
                  leftSection={<Search size={14} />}
                  style={{ flex: '1 1 200px' }}
                  value={tplSearchQuery}
                  onChange={(e) => setTplSearchQuery(e.currentTarget.value)}
                />
                <div style={{ display: 'flex', gap: 4 }}>
                  {(
                    [
                      { value: 'all', label: 'כל הימים' },
                      { value: 'workout', label: 'יום אימון' },
                      { value: 'rest', label: 'יום מנוחה' },
                    ] as const
                  ).map((opt) => {
                    const active = tplDayTypeFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setTplDayTypeFilter(opt.value)}
                        style={{
                          padding: '6px 10px',
                          borderRadius: 999,
                          fontSize: 12,
                          fontWeight: 700,
                          cursor: 'pointer',
                          border: active
                            ? '1px solid var(--accent-volt, #a3e635)'
                            : '1px solid var(--line-2)',
                          background: active
                            ? 'rgba(163, 230, 53, 0.16)'
                            : 'var(--surface-2)',
                          color: active ? 'var(--text)' : 'var(--text-2)',
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
          {(() => {
            const q = tplSearchQuery.trim().toLowerCase();
            const visibleTemplates = templates.filter((t) => {
              const isGlobal = !t.ownerCoachId || t.ownerCoachId === 'coach-admin';
              if (tplScope === 'system' && !isGlobal) return false;
              if (
                tplScope === 'mine' &&
                !(isSuperAdmin ? !isGlobal : t.ownerCoachId === currentUser.id)
              ) {
                return false;
              }
              if (tplDayTypeFilter !== 'all') {
                const effDt = t.dayType === 'rest' ? 'rest' : 'workout';
                if (effDt !== tplDayTypeFilter) return false;
              }
              if (q) {
                const matchesMeta =
                  t.name.toLowerCase().includes(q) ||
                  (t.description || '').toLowerCase().includes(q);
                const matchesMeal = (t.meals || []).some((m) =>
                  (m.name || '').toLowerCase().includes(q)
                );
                if (!matchesMeta && !matchesMeal) return false;
              }
              return true;
            });
            if (visibleTemplates.length === 0) {
              return (
                <div
                  className="pro-card"
                  style={{
                    padding: 20,
                    textAlign: 'center',
                    color: 'var(--text-2)',
                    fontSize: 13.5,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 10,
                  }}
                >
                  <span>
                    {q || tplDayTypeFilter !== 'all'
                      ? 'לא נמצאו טמפלייטים התואמים לחיפוש או לסינון שנבחר.'
                      : tplScope === 'mine'
                      ? isSuperAdmin
                        ? 'אין עדיין טמפלייטים אישיים של מאמנים.'
                        : 'אין לך עדיין טמפלייטים אישיים — לחץ על "+ טמפלייט חדש" או שכפל טמפלייט מערכתי.'
                      : 'לא נמצאו טמפלייטים בסינון הנוכחי.'}
                  </span>
                  {(q || tplDayTypeFilter !== 'all') && (
                    <button
                      type="button"
                      className="btn-surface"
                      onClick={() => {
                        setTplSearchQuery('');
                        setTplDayTypeFilter('all');
                      }}
                      style={{ padding: '6px 12px', fontSize: 12, cursor: 'pointer' }}
                    >
                      נקה חיפוש וסינון
                    </button>
                  )}
                </div>
              );
            }
            return visibleTemplates.map((t) => {
              const isGlobal = !t.ownerCoachId || t.ownerCoachId === 'coach-admin';
              const on = t.id === selectedTemplateId;
              const badgeLabel = isGlobal
                ? 'מערכת'
                : isSuperAdmin && t.ownerCoachId
                ? `אישי · ${getCoachNameById(t.ownerCoachId)}`
                : 'אישי';
              const linkedCount = linkedCountByTemplateId.get(t.id) || 0;
              return (
                <article
                  key={t.id}
                  style={{
                    background: 'var(--card)',
                    border: `1px solid ${on ? 'var(--line-2)' : 'var(--line)'}`,
                    borderRadius: 28,
                    padding: 16,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    boxShadow: 'var(--card-shadow)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <span style={{ fontSize: 17, fontWeight: 700 }}>{t.name}</span>
                      {t.description && <span style={{ fontSize: 13, color: 'var(--text-2)' }}>{t.description}</span>}
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', flexShrink: 0 }}>
                      <span
                        style={{
                          height: 26,
                          padding: '0 10px',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--text-2)',
                          fontSize: 12,
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                        }}
                      >
                        {t.dayType === 'rest' ? 'יום מנוחה' : 'יום אימון'} · {t.tolerancePercent ?? 10}%
                      </span>
                      <span
                        style={{
                          height: 26,
                          padding: '0 10px',
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          color: 'var(--text-2)',
                          fontSize: 12.5,
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                        }}
                      >
                        {badgeLabel}
                      </span>
                      {linkedCount > 0 && (
                        <span
                          style={{
                            height: 26,
                            padding: '0 10px',
                            borderRadius: 999,
                            background: 'rgba(56, 189, 248, 0.14)',
                            color: '#38bdf8',
                            fontSize: 12,
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                          }}
                        >
                          בשימוש אצל {linkedCount}
                        </span>
                      )}
                    </div>
                  </div>
                  <div data-h-scroll style={{ display: 'flex', gap: 6 }}>
                    {t.meals.map((m) => (
                      <span
                        key={m.id}
                        style={{
                          flex: 'none',
                          height: 30,
                          padding: '0 12px',
                          borderRadius: 999,
                          border: '1px solid var(--line-2)',
                          fontSize: 13,
                          display: 'inline-flex',
                          alignItems: 'center',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {m.name}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSelectTemplate(t.id)}
                    aria-pressed={on}
                    className={on ? 'btn-volt' : 'glass'}
                    style={{
                      height: 48,
                      borderRadius: 999,
                      fontFamily: 'inherit',
                      fontSize: 15,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {on ? 'נבחר לעריכה ✓' : 'בחר לעריכה ושיוך'}
                  </button>
                </article>
              );
            });
          })()}
        <div className="pro-card" style={{ padding: 22 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-end',
              flexWrap: 'wrap',
              gap: 16,
              paddingBottom: 18,
              marginBottom: 18,
              borderBottom: '1px solid var(--line)',
            }}
          >
            <div
              style={{
                display: 'flex',
                gap: 10,
                alignItems: 'flex-end',
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                disabled={isBusy('create-tpl')}
                onClick={handleCreateNewTemplate}
                className="btn-surface"
                style={{
                  padding: '9px 14px',
                  fontSize: 13,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                }}
              >
                {isBusy('create-tpl') ? (
                  <BusyIcon size={14} />
                ) : (
                  <Plus size={14} />
                )}
                <span>
                  {isBusy('create-tpl') ? 'יוצר טמפלייט...' : '+ טמפלייט חדש'}
                </span>
              </button>

              <button
                type="button"
                disabled={isBusy('dup-tpl')}
                onClick={handleDuplicateTemplateToPersonal}
                className={!canEditCurrentTemplate ? 'btn-volt' : 'btn-surface'}
                style={{
                  padding: '9px 14px',
                  fontSize: 13,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                }}
              >
                {isBusy('dup-tpl') ? (
                  <BusyIcon size={14} />
                ) : (
                  <Copy size={14} />
                )}
                <span>
                  {isBusy('dup-tpl')
                    ? 'משכפל...'
                    : canEditCurrentTemplate
                    ? 'שכפל לעותק חדש'
                    : 'שכפל לטמפלייטים האישיים שלי לעריכה'}
                </span>
              </button>
            </div>

            {trainees.length > 0 && (() => {
              const assignTargetTrainee = trainees.find(
                (t) => t.id === assignTraineeId
              );
              const needsSplitWarning =
                assignDayType === 'rest' &&
                Boolean(assignTargetTrainee) &&
                !assignTargetTrainee?.enableWorkoutRestSplit;
              return (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    background: 'var(--surface-2)',
                    padding: 16,
                    borderRadius: 22,
                    border: '1px solid var(--line)',
                    width: '100%',
                  }}
                >
                  <Select
                    size="xs"
                    label="הקצה טמפלייט זה למתאמן"
                    value={assignTraineeId}
                    onChange={(val) => val && setAssignTraineeId(val)}
                    data={trainees.map((t) => ({ value: t.id, label: t.name }))}
                  />
                  <Select
                    size="xs"
                    label="סוג יום"
                    value={assignDayType}
                    onChange={(val) => val && setAssignDayType(val as DayType)}
                    data={[
                      { value: 'workout', label: 'יום אימון' },
                      { value: 'rest', label: 'יום מנוחה' },
                    ]}
                  />
                  <Checkbox
                    size="xs"
                    checked={applyTplTolerance}
                    onChange={(e) => setApplyTplTolerance(e.currentTarget.checked)}
                    label={`החל גם את טווח הגמישות של הטמפלייט (${
                      editableTemplate.tolerancePercent ?? 10
                    }%)`}
                  />
                  {needsSplitWarning && (
                    <div
                      style={{
                        padding: '8px 10px',
                        borderRadius: 12,
                        background: 'rgba(245, 158, 11, 0.12)',
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                        fontSize: 12,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <span style={{ fontWeight: 700, color: '#f59e0b' }}>
                        שימו לב: אצל {assignTargetTrainee?.name} פיצול יום אימון/מנוחה כבוי כרגע.
                      </span>
                      <Checkbox
                        size="xs"
                        checked={enableSplitOnAssign}
                        onChange={(e) =>
                          setEnableSplitOnAssign(e.currentTarget.checked)
                        }
                        label="הפעל פיצול אימון/מנוחה אוטומטית כדי שתפריט יום המנוחה יהיה פעיל למתאמן"
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={isBusy('assign-tpl')}
                    onClick={() => {
                      if (needsSplitWarning && !enableSplitOnAssign) {
                        showToast(
                          'למתאמן זה תפריט אחיד. סמן הפעלת פיצול או הקצה ליום אימון.',
                          true
                        );
                        return;
                      }
                      const tName = assignTargetTrainee?.name || '';
                      const dirtyBeforeFlush = isTemplateDirty;
                      const serverSavedTpl = templates.find(
                        (t) => t.id === editableTemplate.id
                      );
                      const effectiveTargetPlan =
                        assignDayType === 'rest' &&
                        (assignTargetTrainee?.enableWorkoutRestSplit ||
                          enableSplitOnAssign)
                          ? assignTargetTrainee?.restTemplate
                          : assignTargetTrainee?.workoutTemplate;
                      const isTargetCustomized = Boolean(
                        assignTargetTrainee &&
                          isTraineePlanLikelyCustomized(
                            effectiveTargetPlan,
                            templates
                          )
                      );
                      if (dirtyBeforeFlush || isTargetCustomized) {
                        const draftSnapshot =
                          flushTemplateDraftSnapshot(editableTemplate);
                        setSingleAssignConfirmModal({
                          traineeId: assignTraineeId,
                          traineeName: tName,
                          dayType: assignDayType,
                          flushedTemplate: draftSnapshot,
                          serverSavedTemplate: serverSavedTpl || draftSnapshot,
                          dirtyBeforeFlush,
                          isTargetCustomized,
                          applyTemplateTolerance: applyTplTolerance,
                          enableSplitIfRest:
                            needsSplitWarning && enableSplitOnAssign,
                          canSaveToLibrary:
                            canEditCurrentTemplate && Boolean(serverSavedTpl),
                        });
                        return;
                      }
                      const flushedTpl = flushAndClearTemplateDrafts(editableTemplate);
                      setEditableTemplate(flushedTpl);
                      runBusy(
                        'assign-tpl',
                        () =>
                          onAssignTemplateToTrainee(
                            assignTraineeId,
                            assignDayType,
                            flushedTpl,
                            {
                              applyTemplateTolerance: applyTplTolerance,
                              enableSplitIfRest:
                                needsSplitWarning && enableSplitOnAssign,
                              markAsLibraryAssign: true,
                            }
                          ),
                        `הטמפלייט "${flushedTpl.name}" שויך למתאמן ${tName}`
                      );
                    }}
                    className="btn-volt"
                    style={{
                      height: 52,
                      fontSize: 16,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                    }}
                  >
                    {isBusy('assign-tpl') && <BusyIcon size={15} />}
                    <span>
                      {isBusy('assign-tpl') ? 'משייך...' : 'שייך למתאמן'}
                    </span>
                  </button>
                </div>
              );
            })()}
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: 14,
              marginBottom: 18,
            }}
          >
            <TextInput
              label="שם הטמפלייט"
              disabled={!canEditCurrentTemplate}
              value={editableTemplate.name}
              onChange={(e) => {
                const val = e.currentTarget.value;
                setEditableTemplate((prev) => ({ ...prev, name: val }));
              }}
            />
            <TextInput
              label="תיאור ודגשים"
              disabled={!canEditCurrentTemplate}
              value={editableTemplate.description}
              onChange={(e) => {
                const val = e.currentTarget.value;
                setEditableTemplate((prev) => ({ ...prev, description: val }));
              }}
            />
            <Select
              label="סוג יום ברירת מחדל"
              disabled={!canEditCurrentTemplate}
              value={editableTemplate.dayType || 'workout'}
              onChange={(val) => {
                if (!val) return;
                const nextType = val as DayType;
                setEditableTemplate((prev) => ({ ...prev, dayType: nextType }));
                setAssignDayType(nextType);
              }}
              data={[
                { value: 'workout', label: 'יום אימון' },
                { value: 'rest', label: 'יום מנוחה' },
              ]}
            />
            <NumberInput
              label="טווח גמישות (%)"
              disabled={!canEditCurrentTemplate}
              value={getNumDraft(
                `tpl:${editableTemplate.id}:tolerance`,
                editableTemplate.tolerancePercent ?? 10
              )}
              min={1}
              max={30}
              allowDecimal={false}
              clampBehavior="none"
              suffix="%"
              onChange={(val) =>
                handleNumDraftChange(
                  `tpl:${editableTemplate.id}:tolerance`,
                  val,
                  (num) =>
                    setEditableTemplate((prev) => ({
                      ...prev,
                      tolerancePercent: num,
                    })),
                  { min: 1, max: 30, integer: true }
                )
              }
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {editableTemplate.meals.map((meal, index) => (
              <div
                key={meal.id}
                style={{
                  background: 'var(--surface-2)',
                  padding: 14,
                  borderRadius: 20,
                  border: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <button
                  type="button"
                  aria-expanded={Boolean(openMealIds[meal.id])}
                  onClick={() => setOpenMealIds((prev) => ({ ...prev, [meal.id]: !prev[meal.id] }))}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    minHeight: 44,
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                    color: 'var(--text)',
                    textAlign: 'start',
                  }}
                >
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    <span style={{ fontSize: 16, fontWeight: 600 }}>
                      {meal.name || `ארוחה ${index + 1}`}
                      {meal.timeHint ? (
                        <span style={{ color: 'var(--text-2)', fontWeight: 500 }}>
                          {' · '}
                          <bdi dir="ltr" className="ltr-num">{meal.timeHint}</bdi>
                        </span>
                      ) : null}
                    </span>
                    <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
                      <bdi dir="ltr" className="num-mono ltr-num">{meal.targets.calories}</bdi> קק״ל · ח׳{' '}
                      <bdi dir="ltr" className="ltr-num">{meal.targets.protein}</bdi> · פ׳{' '}
                      <bdi dir="ltr" className="ltr-num">{meal.targets.carbs}</bdi> · ש׳{' '}
                      <bdi dir="ltr" className="ltr-num">{meal.targets.fat}</bdi>
                    </span>
                  </span>
                  <ChevronDown
                    size={20}
                    style={{ flex: 'none', transform: openMealIds[meal.id] ? 'rotate(180deg)' : 'none', transition: 'transform .15s ease' }}
                  />
                </button>
                <div hidden={!openMealIds[meal.id]} style={{ display: openMealIds[meal.id] ? 'flex' : 'none', flexDirection: 'column', gap: 8, paddingTop: 6 }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1fr) 96px auto',
                    gap: 8,
                    alignItems: 'flex-end',
                  }}
                >
                  <TextInput
                    label={`שם ארוחה #${index + 1}`}
                    disabled={!canEditCurrentTemplate}
                    value={meal.name}
                    onChange={(e) =>
                      updateTemplateMealField(
                        meal.id,
                        'name',
                        e.currentTarget.value
                      )
                    }
                  />
                  <TextInput
                    label="שעה"
                    placeholder="08:00"
                    dir="ltr"
                    disabled={!canEditCurrentTemplate}
                    value={meal.timeHint || ''}
                    onChange={(e) =>
                      updateTemplateMealField(
                        meal.id,
                        'timeHint',
                        e.currentTarget.value
                      )
                    }
                    onBlur={(e) => {
                      const normalized = normalizeHhMmTime(e.currentTarget.value);
                      updateTemplateMealField(meal.id, 'timeHint', normalized || '');
                    }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      disabled={!canEditCurrentTemplate || index === 0}
                      onClick={() => moveTemplateMealSlot(index, -1)}
                      aria-label={`העלה את ${meal.name || 'הארוחה'} למעלה`}
                      title="העלה סלוט למעלה"
                      className="btn-surface"
                      style={{
                        height: 36,
                        width: 32,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor:
                          !canEditCurrentTemplate || index === 0
                            ? 'not-allowed'
                            : 'pointer',
                        opacity: !canEditCurrentTemplate || index === 0 ? 0.4 : 1,
                      }}
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      disabled={
                        !canEditCurrentTemplate ||
                        index === editableTemplate.meals.length - 1
                      }
                      onClick={() => moveTemplateMealSlot(index, 1)}
                      aria-label={`הורד את ${meal.name || 'הארוחה'} למטה`}
                      title="הורד סלוט למטה"
                      className="btn-surface"
                      style={{
                        height: 36,
                        width: 32,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor:
                          !canEditCurrentTemplate ||
                          index === editableTemplate.meals.length - 1
                            ? 'not-allowed'
                            : 'pointer',
                        opacity:
                          !canEditCurrentTemplate ||
                          index === editableTemplate.meals.length - 1
                            ? 0.4
                            : 1,
                      }}
                    >
                      <ArrowDown size={14} />
                    </button>
                    <button
                      type="button"
                      disabled={
                        !canEditCurrentTemplate ||
                        editableTemplate.meals.length <= 1
                      }
                      onClick={() => removeMealSlotFromTemplate(meal.id)}
                      aria-label={`הסר את ${meal.name || 'הארוחה'}`}
                      className="btn-surface"
                      style={{
                        height: 36,
                        width: 36,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor:
                          !canEditCurrentTemplate ||
                          editableTemplate.meals.length <= 1
                            ? 'not-allowed'
                            : 'pointer',
                      }}
                    >
                      <Trash2 size={15} color="#ef4444" />
                    </button>
                  </div>
                </div>
                <div className="spot-macro-4-grid" style={{ alignItems: 'flex-end' }}>
                  <NumberInput
                    label="קלוריות"
                    placeholder="0"
                    clampBehavior="none"
                    disabled={!canEditCurrentTemplate}
                    value={getNumDraft(
                      `tplMeal:${editableTemplate.id}:${meal.id}:calories`,
                      meal.targets.calories
                    )}
                    min={0}
                    step={25}
                    allowDecimal={false}
                    onChange={(val) =>
                      handleNumDraftChange(
                        `tplMeal:${editableTemplate.id}:${meal.id}:calories`,
                        val,
                        (num) => updateTemplateMealField(meal.id, 'calories', num),
                        { min: 0, integer: true }
                      )
                    }
                  />
                  <NumberInput
                    label="חלבון (g)"
                    placeholder="0"
                    clampBehavior="none"
                    disabled={!canEditCurrentTemplate}
                    value={getNumDraft(
                      `tplMeal:${editableTemplate.id}:${meal.id}:protein`,
                      meal.targets.protein
                    )}
                    min={0}
                    decimalScale={1}
                    onChange={(val) =>
                      handleNumDraftChange(
                        `tplMeal:${editableTemplate.id}:${meal.id}:protein`,
                        val,
                        (num) => updateTemplateMealField(meal.id, 'protein', num),
                        { min: 0, roundDecimals: 1 }
                      )
                    }
                  />
                  <NumberInput
                    label="פחמימות (g)"
                    placeholder="0"
                    clampBehavior="none"
                    disabled={!canEditCurrentTemplate}
                    value={getNumDraft(
                      `tplMeal:${editableTemplate.id}:${meal.id}:carbs`,
                      meal.targets.carbs
                    )}
                    min={0}
                    decimalScale={1}
                    onChange={(val) =>
                      handleNumDraftChange(
                        `tplMeal:${editableTemplate.id}:${meal.id}:carbs`,
                        val,
                        (num) => updateTemplateMealField(meal.id, 'carbs', num),
                        { min: 0, roundDecimals: 1 }
                      )
                    }
                  />
                  <NumberInput
                    label="שומנים (g)"
                    placeholder="0"
                    clampBehavior="none"
                    disabled={!canEditCurrentTemplate}
                    value={getNumDraft(
                      `tplMeal:${editableTemplate.id}:${meal.id}:fat`,
                      meal.targets.fat
                    )}
                    min={0}
                    decimalScale={1}
                    onChange={(val) =>
                      handleNumDraftChange(
                        `tplMeal:${editableTemplate.id}:${meal.id}:fat`,
                        val,
                        (num) => updateTemplateMealField(meal.id, 'fat', num),
                        { min: 0, roundDecimals: 1 }
                      )
                    }
                  />
                </div>

                {(() => {
                  const liveCal = resolveNumericValue(
                    numericDrafts[`tplMeal:${editableTemplate.id}:${meal.id}:calories`],
                    meal.targets.calories,
                    { min: 0, integer: true }
                  );
                  const liveProt = resolveNumericValue(
                    numericDrafts[`tplMeal:${editableTemplate.id}:${meal.id}:protein`],
                    meal.targets.protein,
                    { min: 0, roundDecimals: 1 }
                  );
                  const liveCarbs = resolveNumericValue(
                    numericDrafts[`tplMeal:${editableTemplate.id}:${meal.id}:carbs`],
                    meal.targets.carbs,
                    { min: 0, roundDecimals: 1 }
                  );
                  const liveFat = resolveNumericValue(
                    numericDrafts[`tplMeal:${editableTemplate.id}:${meal.id}:fat`],
                    meal.targets.fat,
                    { min: 0, roundDecimals: 1 }
                  );
                  const macroDev = getMacroCalorieDeviation({
                    calories: liveCal,
                    protein: liveProt,
                    carbs: liveCarbs,
                    fat: liveFat,
                  });
                  if (!macroDev.isMismatch) return null;
                  return (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        padding: '6px 10px',
                        borderRadius: 10,
                        background: 'rgba(245, 158, 11, 0.12)',
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                        fontSize: 11.5,
                        color: '#f59e0b',
                        fontWeight: 700,
                      }}
                    >
                      <span>
                        פער מאקרו↔קלוריות: 4P+4C+9F = {macroDev.expectedCalories} קק״ל (פער {macroDev.diffCalories})
                      </span>
                      {canEditCurrentTemplate && (
                        <button
                          type="button"
                          onClick={() => {
                            clearDraftEntriesByPrefixes([
                              `tplMeal:${editableTemplate.id}:${meal.id}:calories`,
                            ]);
                            updateTemplateMealField(
                              meal.id,
                              'calories',
                              macroDev.expectedCalories
                            );
                          }}
                          style={{
                            background: 'rgba(245, 158, 11, 0.2)',
                            border: '1px solid rgba(245, 158, 11, 0.45)',
                            borderRadius: 8,
                            color: '#f59e0b',
                            fontWeight: 800,
                            fontSize: 11,
                            padding: '3px 8px',
                            cursor: 'pointer',
                          }}
                        >
                          התאם ל-{macroDev.expectedCalories}
                        </button>
                      )}
                    </div>
                  );
                })()}

                <TextInput
                  size="xs"
                  disabled={!canEditCurrentTemplate}
                  label="אופציות ארוחה מומלצות למתאמן (מופרדות ב- | )"
                  placeholder="למשל: 2 ביצים + חצי קוטג' + 2 פרוסות לחם | יוגורט חלבון + בננה + 10 שקדים"
                  value={
                    tplRecOptionDrafts[meal.id] !== undefined
                      ? tplRecOptionDrafts[meal.id]
                      : formatRecommendedOptionsText(meal.recommendedOptions)
                  }
                  onChange={(e) => {
                    const v = e.currentTarget.value;
                    setTplRecOptionDrafts((prev) => ({
                      ...prev,
                      [meal.id]: v,
                    }));
                  }}
                  onBlur={() => {
                    if (tplRecOptionDrafts[meal.id] === undefined) return;
                    const raw = tplRecOptionDrafts[meal.id];
                    updateTemplateMealField(meal.id, 'recommendedOptions', raw);
                  }}
                />
                </div>
              </div>
            ))}
          </div>

          {tplServerDiverged && (
            <div
              style={{
                marginTop: 14,
                padding: '10px 12px',
                borderRadius: 14,
                background: 'rgba(245, 158, 11, 0.14)',
                border: '1px solid rgba(245, 158, 11, 0.42)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: 12.5, fontWeight: 700, color: '#f59e0b' }}>
                הטמפלייט &ldquo;{tplServerDiverged.name}&rdquo; עודכן בשרת בסשן אחר בזמן שערכת אותו. שמירה עלולה לדרוס שינויים.
              </span>
              <Button
                size="xs"
                variant="light"
                color="orange"
                onClick={() => {
                  const srv = tplServerDiverged;
                  clearDraftEntriesByPrefixes([`tplMeal:${srv.id}:`, `tpl:${srv.id}:`]);
                  setTplRecOptionDrafts({});
                  setEditableTemplate(JSON.parse(JSON.stringify(srv)));
                  setAssignDayType(srv.dayType === 'rest' ? 'rest' : 'workout');
                  setTplBaseVersion({
                    id: srv.id,
                    updatedAt: srv.updatedAt,
                    baseHash: computeNutritionTemplateConflictHash(srv),
                  });
                  setSyncLinkedOnSave(false);
                  showToast('נטענה גרסת הטמפלייט העדכנית מהשרת');
                }}
              >
                טען גרסת שרת
              </Button>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginTop: 18,
              flexWrap: 'wrap',
              gap: 12,
            }}
          >
            {canEditCurrentTemplate ? (
              <button
                type="button"
                onClick={addMealSlotToTemplate}
                className="btn-surface"
                style={{
                  padding: '9px 16px',
                  fontSize: 13,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                }}
              >
                <Plus size={15} />
                <span>הוסף ארוחה לטמפלייט</span>
              </button>
            ) : (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                זהו טמפלייט מערכתי של המנהל הראשי (לקריאה והקצאה). לעריכה לחץ על
                &ldquo;שכפל לטמפלייטים האישיים שלי&rdquo;.
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div
                className="num-mono"
                style={{ fontSize: 14, fontWeight: 700 }}
              >
                סה״כ בטמפלייט:{' '}
                <span style={{ color: 'var(--accent-volt)' }}>
                  {templateTotals.calories} קק״ל
                </span>{' '}
                · ח׳ {templateTotals.protein}g · פ׳ {templateTotals.carbs}g · ש׳{' '}
                {templateTotals.fat}g
              </div>

              {canEditCurrentTemplate && (() => {
                const isEditedTplSystem =
                  !editableTemplate.ownerCoachId ||
                  editableTemplate.ownerCoachId === 'coach-admin';
                const remainingSystemCount = templates.filter(
                  (t) =>
                    t.id !== editableTemplate.id &&
                    (!t.ownerCoachId || t.ownerCoachId === 'coach-admin')
                ).length;
                const canDeleteThisTemplate =
                  templates.length > 1 &&
                  (!isEditedTplSystem || remainingSystemCount >= 1);
                return (
                <>
                  {linkedStatsForEditable.totalCount > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        padding: '6px 10px',
                        borderRadius: 12,
                        background: 'var(--surface-2)',
                        border: '1px solid var(--line)',
                        fontSize: 12,
                      }}
                    >
                      {linkedStatsForEditable.uncustomizedCount > 0 ? (
                        <Checkbox
                          size="xs"
                          checked={syncLinkedOnSave}
                          onChange={(e) =>
                            setSyncLinkedOnSave(e.currentTarget.checked)
                          }
                          label={`עדכן גם את ${linkedStatsForEditable.uncustomizedCount} המתאמנים המקושרים לתבנית זו (שלא נערכו ידנית)`}
                        />
                      ) : (
                        <span style={{ color: 'var(--text-2)' }}>
                          בשימוש אצל {linkedStatsForEditable.totalCount} מתאמנים
                        </span>
                      )}
                      {linkedStatsForEditable.customizedCount > 0 && (
                        <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                          {linkedStatsForEditable.customizedCount} מתאמנים מקושרים עם התאמה אישית — התפריט שלהם יישמר ולא יידרס
                        </span>
                      )}
                    </div>
                  )}
                  {canDeleteThisTemplate && (
                    <button
                      type="button"
                      disabled={isBusy('del-tpl')}
                      onClick={() => {
                        const deleteMsg =
                          linkedStatsForEditable.totalCount > 0
                            ? `למחוק לצמיתות את הטמפלייט "${editableTemplate.name}"?\n\nשים לב: הטמפלייט משויך כרגע ל-${linkedStatsForEditable.totalCount} מתאמנים. התפריטים הקיימים שלהם לא יימחקו, אך הקישור לטמפלייט הספרייה ינותק.`
                            : `למחוק לצמיתות את הטמפלייט "${editableTemplate.name}"?`;
                        if (!confirmDanger(deleteMsg)) {
                          return;
                        }
                        runBusy(
                          'del-tpl',
                          () => onDeleteTemplate(editableTemplate.id),
                          'הטמפלייט נמחק'
                        );
                      }}
                      className="btn-surface"
                      style={{
                        padding: '10px 14px',
                        fontSize: 13,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      {isBusy('del-tpl') && <BusyIcon size={13} />}
                      <span>{isBusy('del-tpl') ? 'מוחק...' : 'מחק טמפלייט'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isBusy('save-tpl')}
                    onClick={() => {
                      const rawTrimmedName = editableTemplate.name.trim();
                      if (!rawTrimmedName) {
                        showToast('נא להזין שם לטמפלייט לפני השמירה', true);
                        return;
                      }
                      const normalizedTemplateName = rawTrimmedName
                        .replace(/\s+/g, ' ')
                        .toLowerCase();
                      const ownerBucket =
                        editableTemplate.ownerCoachId || 'coach-admin';
                      const dupByName = templates.find(
                        (t) =>
                          t.id !== editableTemplate.id &&
                          (t.ownerCoachId || 'coach-admin') === ownerBucket &&
                          t.name.trim().replace(/\s+/g, ' ').toLowerCase() ===
                            normalizedTemplateName
                      );
                      if (dupByName) {
                        showToast(
                          `כבר קיים טמפלייט בשם "${dupByName.name}" בספרייה זו — בחר שם אחר`,
                          true
                        );
                        return;
                      }
                      const flushed = flushAndClearTemplateDrafts(editableTemplate);
                      setEditableTemplate(flushed);
                      const existingMatch = templates.find((t) => t.id === flushed.id);
                      const hasMatchingBase = tplBaseVersion.id === flushed.id;
                      const shouldSyncLinked =
                        syncLinkedOnSave && linkedStatsForEditable.uncustomizedCount > 0;
                      const baseVersionOpts = existingMatch
                        ? {
                            expectedUpdatedAt: hasMatchingBase
                              ? tplBaseVersion.updatedAt
                              : existingMatch.updatedAt,
                            expectedBaseHash: hasMatchingBase
                              ? tplBaseVersion.baseHash
                              : computeNutritionTemplateConflictHash(existingMatch),
                          }
                        : hasMatchingBase && tplBaseVersion.baseHash
                        ? {
                            expectedUpdatedAt: tplBaseVersion.updatedAt,
                            expectedBaseHash: tplBaseVersion.baseHash,
                          }
                        : {};
                      const saveOpts =
                        Object.keys(baseVersionOpts).length > 0 || shouldSyncLinked
                          ? {
                              ...baseVersionOpts,
                              ...(shouldSyncLinked ? { syncLinkedTrainees: true } : {}),
                            }
                          : undefined;
                      void runBusy('save-tpl', async () => {
                        const res = await onSaveTemplate(flushed, saveOpts);
                        if (res && typeof res === 'object' && res.conflict) {
                          setTplConflictModal({
                            pendingTemplate: flushed,
                            latestTemplate: res.latestTemplate,
                            errorMessage:
                              res.error ||
                              'הטמפלייט עודכן על ידי משתמש אחר בזמן שערכת אותו.',
                            isDeleted: res.conflictCode === 'TEMPLATE_DELETED_CONFLICT',
                            syncLinkedTrainees: shouldSyncLinked,
                          });
                          return undefined;
                        }
                        if (res && typeof res === 'object' && res.error) {
                          return res;
                        }
                        const savedTpl =
                          res && typeof res === 'object' && 'template' in res && res.template
                            ? res.template
                            : flushed;
                        setEditableTemplate(JSON.parse(JSON.stringify(savedTpl)));
                        setAssignDayType(
                          savedTpl.dayType === 'rest' ? 'rest' : 'workout'
                        );
                        setTplBaseVersion({
                          id: savedTpl.id,
                          updatedAt: savedTpl.updatedAt,
                          baseHash: computeNutritionTemplateConflictHash(savedTpl),
                        });
                        setSyncLinkedOnSave(false);
                        const syncedCount =
                          res && typeof res === 'object' && typeof res.syncedCount === 'number'
                            ? res.syncedCount
                            : 0;
                        showToast(
                          syncedCount > 0
                            ? `הטמפלייט "${savedTpl.name.trim()}" נשמר ועדכן ${syncedCount} מתאמנים מקושרים`
                            : `הטמפלייט "${savedTpl.name.trim()}" נשמר`
                        );
                        return undefined;
                      });
                    }}
                    className="btn-volt"
                    style={{
                      padding: '10px 20px',
                      fontSize: 13,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      cursor: 'pointer',
                    }}
                  >
                    {isBusy('save-tpl') ? (
                      <BusyIcon size={16} />
                    ) : (
                      <Check size={16} />
                    )}
                    <span>
                      {isBusy('save-tpl')
                        ? 'שומר טמפלייט...'
                        : isTemplateDirty
                        ? 'שמור טמפלייט *'
                        : 'שמור טמפלייט'}
                    </span>
                  </button>
                </>
                );
              })()}
            </div>
          </div>
        </div>
            </>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* תצוגה 4: ניהול חשבונות מתאמנים ושיתוף בין מאמנים                      */}
      {/* ===================================================================== */}
      {activeSection === 'users' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <header style={{ display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>ניהול</span>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, lineHeight: 1.2 }}>חשבונות מתאמנים</h1>
          </header>
          <div className="pro-card" style={{ padding: 20, borderRadius: 28 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 14,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 13, color: 'var(--text-2)' }}>קוד ההזמנה האישי שלך</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 30, fontWeight: 700, lineHeight: 1 }}>
                    {coachInviteCode}
                  </bdi>
                  <button
                    type="button"
                    className="glass"
                    onClick={() => {
                      void navigator.clipboard?.writeText(coachInviteCode).catch(() => {});
                    }}
                    style={{ height: 44, padding: '0 16px', borderRadius: 999, display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: 'inherit', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
                  >
                    <Copy size={16} />
                    העתק
                  </button>
                </div>
                <span style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.45 }}>
                  מתאמן שנרשם באפליקציה ומזין את הקוד משויך אליך אוטומטית ומופעל מיד
                </span>
              </div>

              {isSuperAdmin && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runBusy(
                      'save-invite',
                      () =>
                        onUpdateCoachInviteCode(
                          inviteCodeDraft.trim().toUpperCase() || 'SPOT2026'
                        ),
                      'קוד ההזמנה עודכן'
                    );
                  }}
                  style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}
                >
                  <TextInput
                    dir="ltr"
                    label="קוד מנהל ראשי"
                    value={inviteCodeDraft}
                    disabled={isBusy('save-invite')}
                    onChange={(e) => setInviteCodeDraft(e.currentTarget.value)}
                  />
                  <button
                    type="submit"
                    disabled={isBusy('save-invite')}
                    className="btn-volt"
                    style={{
                      padding: '9px 16px',
                      fontSize: 13,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    {isBusy('save-invite') && <BusyIcon size={12} />}
                    <span>{isBusy('save-invite') ? 'שומר...' : 'שמור קוד'}</span>
                  </button>
                </form>
              )}
            </div>
          </div>

          {/* Accounts list (design: CoachAccounts) */}
          {(() => {
            const counts = {
              all: trainees.length,
              pending: trainees.filter((t) => t.status === 'pending').length,
              active: trainees.filter((t) => t.status === 'active').length,
              paused: trainees.filter((t) => t.status === 'paused').length,
            };
            const shown = trainees.filter((t) => accountsFilter === 'all' || t.status === accountsFilter);
            const pill = (label: string, tone: 'ok' | 'warn' | 'off'): React.ReactNode => (
              <span
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 999,
                  background: 'var(--surface-2)',
                  color: tone === 'warn' ? 'var(--warn-text)' : tone === 'ok' ? 'var(--text)' : 'var(--text-2)',
                  fontSize: 12,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  whiteSpace: 'nowrap',
                  flex: 'none',
                }}
              >
                {label}
              </span>
            );
            const act: React.CSSProperties = {
              height: 44,
              padding: '0 16px',
              borderRadius: 999,
              fontFamily: 'inherit',
              fontSize: 14,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              cursor: 'pointer',
            };
            return (
              <>
                <div data-h-scroll style={{ display: 'flex', gap: 8, paddingBottom: 2 }}>
                  {(
                    [
                      ['all', 'הכל'],
                      ['pending', 'ממתינים'],
                      ['active', 'פעילים'],
                      ['paused', 'מושהים'],
                    ] as const
                  ).map(([id, label]) => {
                    const on = accountsFilter === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setAccountsFilter(id)}
                        style={{
                          flex: 'none',
                          minHeight: 40,
                          padding: '0 16px',
                          borderRadius: 999,
                          fontFamily: 'inherit',
                          fontSize: 14,
                          fontWeight: on ? 700 : 500,
                          cursor: 'pointer',
                          whiteSpace: 'nowrap',
                          border: `1px solid ${on ? 'var(--sel-border)' : 'var(--line-2)'}`,
                          background: on ? 'var(--sel-bg)' : 'transparent',
                          color: on ? 'var(--sel-text)' : 'var(--text)',
                        }}
                      >
                        {label} · <bdi className="ltr-num">{counts[id]}</bdi>
                      </button>
                    );
                  })}
                </div>

                {shown.length === 0 && (
                  <div style={{ padding: 22, textAlign: 'center', color: 'var(--text-2)', fontSize: 14, border: '1.5px dashed var(--line-2)', borderRadius: 22 }}>
                    אין חשבונות בקטגוריה זו
                  </div>
                )}

                {shown.map((t) => {
                  const isOwner = isOwnerOfTrainee(t);
                  const liveBadge = formatLiveActivityBadge(t.lastSeenAt);
                  const open = expandedAccountId === t.id;
                  const initials = t.name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2);
                  const shared = (t.sharedCoachIds || []).map((id) => getCoachNameById(id)).join(', ');
                  return (
                    <article
                      key={t.id}
                      style={{
                        background: 'var(--card)',
                        border: '1px solid var(--line)',
                        borderRadius: 24,
                        padding: '12px 14px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                        boxShadow: 'var(--card-shadow)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span
                          aria-hidden
                          style={{ width: 44, height: 44, borderRadius: 999, background: 'var(--surface-3)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, fontWeight: 700, flex: 'none' }}
                        >
                          {t.avatar || initials}
                        </span>
                        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                          <span style={{ fontSize: 16, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</span>
                          <span style={{ fontSize: 13, color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            ראשי: {getCoachNameById(t.primaryCoachId)}
                            {shared ? ` · שותפים: ${shared}` : ''}
                          </span>
                          {liveBadge && (
                            <span style={{ fontSize: 12, color: liveBadge.isOnline ? 'var(--ok-text)' : 'var(--text-3)' }}>{liveBadge.label}</span>
                          )}
                        </span>
                        {!t.onboarding?.completed && pill('ממתין ל-Onboarding', 'warn')}
                        {t.status === 'active' ? pill('פעיל', 'ok') : t.status === 'pending' ? pill('ממתין לאישור', 'warn') : pill('מושהה', 'off')}
                        {isOwner && (
                          <button
                            type="button"
                            className="glass"
                            aria-label={open ? 'סגור פעולות' : `פעולות ל${t.name}`}
                            aria-expanded={open}
                            onClick={() => setExpandedAccountId(open ? null : t.id)}
                            style={{ width: 44, height: 44, borderRadius: 999, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flex: 'none' }}
                          >
                            <MoreHorizontal size={20} />
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--text-2)' }}>
                        <bdi dir="ltr" className="ltr-num">{t.email}</bdi>
                      </div>

                      {!isOwner && (
                        <span style={{ fontSize: 13, color: 'var(--text-3)' }}>שותף בצוות (ניהול חשבון ע״י המאמן הראשי)</span>
                      )}

                      {isOwner && open && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                          <button
                            type="button"
                            className="glass"
                            style={act}
                            onClick={() => {
                              setSharingModalTrainee(t);
                              setSharingPrimaryId(t.primaryCoachId || 'coach-admin');
                              setSharingCollaboratorIds(t.sharedCoachIds || []);
                            }}
                          >
                            <Share2 size={16} />
                            שתף מאמנים
                          </button>
                          {t.status !== 'active' ? (
                            <button
                              type="button"
                              disabled={isBusy(`st-tr-${t.id}`)}
                              className="btn-volt"
                              style={act}
                              onClick={() =>
                                runBusy(`st-tr-${t.id}`, () => onUpdateTraineeStatus(t.id, 'active'), `הגישה של ${t.name} הופעלה והחסימה הוסרה`)
                              }
                            >
                              {isBusy(`st-tr-${t.id}`) ? <BusyIcon size={15} /> : <PlayCircle size={16} />}
                              {isBusy(`st-tr-${t.id}`) ? 'מפעיל…' : t.status === 'paused' ? 'בטל חסימה' : 'הפעל'}
                            </button>
                          ) : (
                            <>
                              {onForceLogoutTrainee && (
                                <button
                                  type="button"
                                  className="glass"
                                  style={act}
                                  disabled={isBusy(`fl-tr-${t.id}`)}
                                  onClick={() => runBusy(`fl-tr-${t.id}`, () => onForceLogoutTrainee(t.id), `${t.name} נותק מכל המכשירים מרחוק`)}
                                >
                                  {isBusy(`fl-tr-${t.id}`) ? <BusyIcon size={15} /> : <LogOut size={16} />}
                                  {isBusy(`fl-tr-${t.id}`) ? 'מנתק…' : 'נתק מכשירים'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="glass"
                                style={act}
                                disabled={isBusy(`st-tr-${t.id}`)}
                                onClick={() => runBusy(`st-tr-${t.id}`, () => onUpdateTraineeStatus(t.id, 'paused'), `החשבון של ${t.name} נחסם ונותק מהמכשירים`)}
                              >
                                {isBusy(`st-tr-${t.id}`) ? <BusyIcon size={15} /> : <PauseCircle size={16} />}
                                {isBusy(`st-tr-${t.id}`) ? 'חוסם…' : 'חסום'}
                              </button>
                            </>
                          )}
                          {onResetTraineeOnboarding && Boolean(t.onboarding?.completed) && (
                            <button
                              type="button"
                              className="glass"
                              style={act}
                              disabled={isBusy(`rst-ob-${t.id}`)}
                              onClick={() => triggerResetTraineeOnboarding(t)}
                            >
                              {isBusy(`rst-ob-${t.id}`) ? <BusyIcon size={15} /> : <RotateCcw size={16} />}
                              {isBusy(`rst-ob-${t.id}`) ? 'מאפס…' : 'התחברות ראשונה (Onboarding)'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="glass"
                            style={act}
                            onClick={() => {
                              setCredModalTrainee(t);
                              setEditEmail(t.email);
                              setEditPassword('');
                            }}
                          >
                            <KeyRound size={16} />
                            איפוס סיסמה
                          </button>
                          <button
                            type="button"
                            className="glass"
                            style={{ ...act, color: 'var(--danger-text)' }}
                            disabled={isBusy(`del-tr-${t.id}`)}
                            onClick={() => {
                              if (!confirmDanger(`למחוק לצמיתות את המתאמן "${t.name}" וכל נתוניו? פעולה זו אינה הפיכה.`)) return;
                              runBusy(`del-tr-${t.id}`, () => onDeleteTrainee(t.id), `המתאמן ${t.name} הוסר`);
                            }}
                          >
                            {isBusy(`del-tr-${t.id}`) ? <BusyIcon size={15} /> : <Trash2 size={16} />}
                            מחק
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </>
            );
          })()}
        </div>
      )}

      {/* ===================================================================== */}
      {/* תצוגה 5: ניהול מאמנים (Super Admin בלבד!)                              */}
      {/* ===================================================================== */}
      {activeSection === 'coaches' && isSuperAdmin && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <header style={{ display: 'flex', flexDirection: 'column' }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>מנהל ראשי</span>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, lineHeight: 1.2 }}>ניהול מאמנים</h1>
          </header>
          <div
            className="pro-card"
            style={{
              padding: '18px 22px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 12,
            }}
          >
            <div>
              <div style={{ fontSize: 17, fontWeight: 800 }}>
                ניהול מאמנים
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                הוסף מאמנים חדשים, הגדר להם קוד הזמנה אישי, או השהה מאמן (במחיקת
                מאמן כל המתאמנים שלו עוברים אוטומטית אליך)
              </div>
            </div>

            <button
              onClick={() => {
                setCoachModalError(null);
                setNewCoachModal(true);
              }}
              className="btn-volt"
              style={{
                padding: '9px 18px',
                fontSize: 13,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                cursor: 'pointer',
              }}
            >
              <UserPlus size={15} />
              <span>+ הוסף מאמן חדש</span>
            </button>
          </div>

          <div className="pro-card" style={{ overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  textAlign: 'right',
                }}
              >
                <thead>
                  <tr
                    style={{
                      borderBottom: '1px solid var(--line)',
                      color: 'var(--text-muted)',
                      fontSize: 13,
                      fontWeight: 700,
                    }}
                  >
                    <th style={{ padding: '14px 22px' }}>שם המאמן</th>
                    <th style={{ padding: '14px 14px' }}>אימייל כניסה</th>
                    <th style={{ padding: '14px 14px' }}>קוד הזמנה אישי</th>
                    <th style={{ padding: '14px 14px' }}>מתאמנים משויכים</th>
                    <th style={{ padding: '14px 14px' }}>סטטוס</th>
                    <th style={{ padding: '14px 22px', textAlign: 'left' }}>
                      פעולות מנהל ראשי
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {coaches.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        style={{
                          padding: 30,
                          textAlign: 'center',
                          color: 'var(--text-muted)',
                          fontSize: 13,
                        }}
                      >
                        טרם הוספת מאמנים נוספים למערכת. לחץ על &ldquo;+ הוסף
                        מאמן חדש&rdquo; למעלה.
                      </td>
                    </tr>
                  ) : (
                    coaches.map((c) => {
                      const primaryCount = trainees.filter(
                        (t) => t.primaryCoachId === c.id
                      ).length;
                      const sharedCount = trainees.filter((t) =>
                        (t.sharedCoachIds || []).includes(c.id)
                      ).length;

                      return (
                        <tr
                          key={c.id}
                          style={{
                            borderBottom: '1px solid var(--line)',
                          }}
                        >
                          <td
                            style={{ padding: '14px 22px', fontWeight: 800 }}
                          >
                            <div>{c.name}</div>
                            {(() => {
                              const liveBadge = formatLiveActivityBadge(c.lastSeenAt);
                              if (!liveBadge) return null;
                              return (
                                <div
                                  style={{
                                    marginTop: 4,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    fontSize: 12.5,
                                    fontWeight: 700,
                                    color: liveBadge.isOnline
                                      ? '#22c55e'
                                      : 'var(--text-muted)',
                                  }}
                                >
                                  <span
                                    style={{
                                      width: 6,
                                      height: 6,
                                      borderRadius: '50%',
                                      background: liveBadge.isOnline
                                        ? '#22c55e'
                                        : 'var(--text-muted)',
                                    }}
                                  />
                                  <span>{liveBadge.label}</span>
                                </div>
                              );
                            })()}
                          </td>
                          <td
                            className="num-mono"
                            style={{ padding: '14px 14px', fontSize: 13 }}
                          >
                            {c.email}
                          </td>
                          <td style={{ padding: '14px 14px' }}>
                            <span
                              className="num-mono"
                              style={{
                                padding: '3px 10px',
                                borderRadius: 16,
                                background: 'var(--surface-2)',
                                color: 'var(--accent-volt)',
                                fontSize: 13,
                                fontWeight: 800,
                              }}
                            >
                              {c.inviteCode}
                            </span>
                          </td>
                          <td style={{ padding: '14px 14px', fontSize: 12 }}>
                            <b>{primaryCount}</b> ראשיים · <b>{sharedCount}</b>{' '}
                            משותפים
                          </td>
                          <td style={{ padding: '14px 14px' }}>
                            {c.status === 'active' ? (
                              <span
                                style={{
                                  padding: '4px 10px',
                                  borderRadius: 999,
                                  background: 'var(--surface-2)',
                                  color: '#22c55e',
                                  fontSize: 13,
                                  fontWeight: 700,
                                }}
                              >
                                פעיל
                              </span>
                            ) : (
                              <span
                                style={{
                                  padding: '4px 10px',
                                  borderRadius: 999,
                                  background: 'rgba(239, 68, 68, 0.14)',
                                  color: '#ef4444',
                                  fontSize: 13,
                                  fontWeight: 700,
                                }}
                              >
                                מושהה
                              </span>
                            )}
                          </td>
                          <td
                            style={{ padding: '14px 22px', textAlign: 'left' }}
                          >
                            <div style={{ display: 'inline-flex', gap: 6 }}>
                              {c.status === 'active' ? (
                                <>
                                  {onForceLogoutCoach && (
                                    <button
                                      title="נתק את המאמן מכל המכשירים המחוברים בלייב (ללא חסימה)"
                                      disabled={isBusy(`fl-co-${c.id}`)}
                                      onClick={() =>
                                        runBusy(
                                          `fl-co-${c.id}`,
                                          () => onForceLogoutCoach(c.id),
                                          `המאמן ${c.name} נותק מכל המכשירים מרחוק`
                                        )
                                      }
                                      className="btn-surface"
                                      style={{
                                        padding: '6px 10px',
                                        fontSize: 13,
                                        cursor: 'pointer',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 4,
                                        color: 'var(--warn-text)',
                                        borderColor: 'var(--surface-2)',
                                      }}
                                    >
                                      {isBusy(`fl-co-${c.id}`) ? (
                                        <BusyIcon size={12} />
                                      ) : (
                                        <LogOut size={12} />
                                      )}
                                      <span>
                                        {isBusy(`fl-co-${c.id}`)
                                          ? 'מנתק...'
                                          : 'נתק מאמן'}
                                      </span>
                                    </button>
                                  )}
                                  <button
                                    title="חסום מאמן ונתק אותו מיידית מהאפליקציה"
                                    disabled={isBusy(`st-co-${c.id}`)}
                                    onClick={() =>
                                      runBusy(
                                        `st-co-${c.id}`,
                                        () => onUpdateCoachStatus(c.id, 'paused'),
                                        `חשבון המאמן ${c.name} נחסם ונותק מרחוק`
                                      )
                                    }
                                    className="btn-surface"
                                    style={{
                                      padding: '6px 10px',
                                      fontSize: 13,
                                      cursor: 'pointer',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: 4,
                                      color: 'var(--danger-text)',
                                      borderColor: 'rgba(239, 68, 68, 0.3)',
                                    }}
                                  >
                                    {isBusy(`st-co-${c.id}`) && <BusyIcon size={12} />}
                                    <span>
                                      {isBusy(`st-co-${c.id}`)
                                        ? 'חוסם...'
                                        : 'חסום מאמן'}
                                    </span>
                                  </button>
                                </>
                              ) : (
                                <button
                                  disabled={isBusy(`st-co-${c.id}`)}
                                  onClick={() =>
                                    runBusy(
                                      `st-co-${c.id}`,
                                      () => onUpdateCoachStatus(c.id, 'active'),
                                      `חשבון המאמן ${c.name} הופעל`
                                    )
                                  }
                                  className="btn-volt"
                                  style={{
                                    padding: '6px 10px',
                                    fontSize: 13,
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                  }}
                                >
                                  {isBusy(`st-co-${c.id}`) && <BusyIcon size={12} />}
                                  <span>
                                    {isBusy(`st-co-${c.id}`)
                                      ? 'מפעיל...'
                                      : 'הפעל מאמן'}
                                  </span>
                                </button>
                              )}

                              <button
                                onClick={() => {
                                  setCredModalCoach(c);
                                  setEditCoachEmail(c.email);
                                  setEditCoachInvite(c.inviteCode);
                                  setEditCoachPassword('');
                                }}
                                className="btn-surface"
                                style={{
                                  padding: '6px 10px',
                                  fontSize: 13,
                                  cursor: 'pointer',
                                }}
                              >
                                סיסמה וקוד
                              </button>

                              <button
                                title="מחק מאמן והעבר את מתאמניו למנהל הראשי"
                                disabled={isBusy(`del-co-${c.id}`)}
                                onClick={() => {
                                  if (
                                    !confirmDanger(
                                      `למחוק את המאמן "${c.name}"? כל מתאמניו יעברו אוטומטית לבעלותך.`
                                    )
                                  ) {
                                    return;
                                  }
                                  runBusy(
                                    `del-co-${c.id}`,
                                    () => onDeleteCoach(c.id),
                                    `המאמן ${c.name} הוסר וכל מתאמניו הועברו לבעלותך`
                                  );
                                }}
                                className="btn-surface"
                                style={{
                                  padding: '6px 8px',
                                  cursor: 'pointer',
                                }}
                              >
                                {isBusy(`del-co-${c.id}`) ? (
                                  <BusyIcon size={13} />
                                ) : (
                                  <Trash2 size={13} color="#ef4444" />
                                )}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {onUpdateAppPolicy && (
            <div className="pro-card" style={{ padding: 20, borderRadius: 28 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: 12,
                  flexWrap: 'wrap',
                  marginBottom: 14,
                }}
              >
                <div>
                  <div
                    style={{
                      fontSize: 20,
                      fontWeight: 700,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <Smartphone size={18} color="currentColor" />
                    <span>בקרת גרסאות, Web Hard Refresh ועדכוני APK לאנדרואיד</span>
                  </div>
                  <div
                    style={{
                      fontSize: 13,
                      color: 'var(--text-secondary)',
                      marginTop: 4,
                    }}
                  >
                    בווב/PWA מתבצע Hard Refresh אוטומטי בעליית גרסה. באנדרואיד, כל
                    גרסה ש־<bdi dir="ltr">versionCode ≤</bdi> לסף החסימה תינעל
                    הרמטית עד להתקנת ה-APK החדש.
                  </div>
                </div>
                <div
                  className="num-mono"
                  style={{
                    fontSize: 13,
                    padding: '5px 10px',
                    borderRadius: 999,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    color: 'var(--text-secondary)',
                  }}
                  dir="ltr"
                >
                  Web Build: <bdi dir="ltr">{CLIENT_WEB_BUILD_ID || 'dev'}</bdi>
                </div>
              </div>

              <div
                style={{
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line)',
                  borderRadius: 16,
                  padding: '10px 14px',
                  marginBottom: 12,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                    קישור ציבורי להורדת האפליקציה למשתמשים
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }} dir="ltr">
                    /download · /downloads/spot-fitness-release.apk
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-surface"
                    onClick={() => {
                      const shareUrl =
                        typeof window !== 'undefined'
                          ? `${window.location.origin}/download`
                          : '/download';
                      void navigator.clipboard
                        ?.writeText(shareUrl)
                        .then(() => {
                          showToast('קישור דף ההורדה הועתק לשליחה למשתמשים');
                        })
                        .catch(() => {
                          showToast('לא ניתן להעתיק ללוח במכשיר זה', true);
                        });
                    }}
                    style={{
                      padding: '6px 12px',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <Copy size={13} />
                    <span>העתק קישור למשתמשים</span>
                  </button>
                  <button
                    type="button"
                    className="btn-surface"
                    onClick={() => {
                      const rawPath =
                        policyApkUrl.trim() || '/downloads/spot-fitness-release.apk';
                      const directUrl = /^https?:\/\//i.test(rawPath)
                        ? rawPath
                        : typeof window !== 'undefined'
                        ? `${window.location.origin}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`
                        : rawPath;
                      void navigator.clipboard
                        ?.writeText(directUrl)
                        .then(() => {
                          showToast('הלינק הישיר לקובץ ה-APK הועתק');
                        })
                        .catch(() => {
                          showToast('לא ניתן להעתיק ללוח במכשיר זה', true);
                        });
                    }}
                    style={{
                      padding: '6px 12px',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <Copy size={13} />
                    <span>העתק לינק ישיר ל-APK</span>
                  </button>
                </div>
              </div>

              <AdminApkUploadPanel
                currentBlockedUpToVersionCode={
                  appReleasePolicy?.androidBlockedUpToVersionCode ?? 0
                }
                onPublished={(policy) => {
                  onApkReleasePublished?.(policy);
                  setReleaseRefreshNonce((n) => n + 1);
                }}
                onBroadcastDone={() => {
                  setReleaseRefreshNonce((n) => n + 1);
                }}
                onNotify={(msg, isErr) => showToast(msg, isErr)}
              />

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const parsedLatestCode = policyLatestCode.trim()
                    ? Math.max(0, Math.round(Number(policyLatestCode) || 0))
                    : undefined;
                  const cleanUrl = policyApkUrl.trim() || undefined;
                  const preservedSize =
                    cleanUrl &&
                    cleanUrl === appReleasePolicy?.androidApkDownloadUrl
                      ? appReleasePolicy?.androidApkSizeBytes
                      : undefined;
                  runBusy(
                    'save-app-policy',
                    () => {
                      const safeBlocked = resolveNumericValue(policyBlockedUpTo, 0, {
                        min: 0,
                        integer: true,
                      });
                      setPolicyBlockedUpTo(safeBlocked);
                      return onUpdateAppPolicy({
                        androidBlockedUpToVersionCode: safeBlocked,
                        androidLatestVersionCode: parsedLatestCode,
                        androidLatestVersionName:
                          policyLatestName.trim() || undefined,
                        androidApkDownloadUrl: cleanUrl,
                        androidApkSizeBytes: preservedSize,
                        androidReleaseNotes:
                          policyReleaseNotes.trim() || undefined,
                      });
                    },
                    'מדיניות הגרסאות והחסימה באנדרואיד עודכנה'
                  );
                }}
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                    gap: 12,
                  }}
                >
                  <NumberInput
                    label={<>חסום אפליקציית אנדרואיד עד וכולל (<bdi dir="ltr">versionCode ≤</bdi>)</>}
                    description="0 = ללא חסימה. למשל 10002 יחסום גרסאות 10002 ומטה"
                    placeholder="0"
                    min={0}
                    max={99999999}
                    allowDecimal={false}
                    clampBehavior="none"
                    value={policyBlockedUpTo}
                    onChange={setPolicyBlockedUpTo}
                  />
                  <TextInput
                    dir="ltr"
                    label="גרסת APK אחרונה להצגה (אופציונלי)"
                    placeholder="למשל 1.0.3 (ברירת מחדל: אוטומטי)"
                    value={policyLatestName}
                    onChange={(e) => setPolicyLatestName(e.currentTarget.value)}
                  />
                  <TextInput
                    dir="ltr"
                    label={<><bdi dir="ltr">versionCode</bdi> אחרון (אופציונלי)</>}
                    placeholder="למשל 10003"
                    value={policyLatestCode}
                    onChange={(e) =>
                      setPolicyLatestCode(
                        e.currentTarget.value.replace(/[^0-9]/g, '')
                      )
                    }
                  />
                </div>

                <div>
                  <TextInput
                    dir="ltr"
                    label="כתובת הורדת קובץ ה-APK (שמור אצלכם בשרת או Storage)"
                    description={<>ניתן להשאיר ריק לזיהוי אוטומטי מקובץ <bdi dir="ltr">public/downloads/spot-fitness-release.apk</bdi> או מ-<bdi dir="ltr">GitHub Releases</bdi></>}
                    placeholder="https://… או /downloads/spot-fitness-release.apk"
                    value={policyApkUrl}
                    onChange={(e) => setPolicyApkUrl(e.currentTarget.value)}
                  />
                  <div
                    style={{
                      display: 'flex',
                      gap: 8,
                      flexWrap: 'wrap',
                      marginTop: 6,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setPolicyApkUrl('/downloads/spot-fitness-release.apk')
                      }
                      className="btn-surface"
                      style={{
                        padding: '4px 10px',
                        fontSize: 13,
                        cursor: 'pointer',
                      }}
                    >
                      הגדר נתיב שרת מקומי (<bdi dir="ltr">/downloads/spot-fitness-release.apk</bdi>)
                    </button>
                    <button
                      type="button"
                      onClick={() => setPolicyApkUrl('')}
                      className="btn-surface"
                      style={{
                        padding: '4px 10px',
                        fontSize: 13,
                        cursor: 'pointer',
                      }}
                    >
                      זיהוי אוטומטי (<bdi dir="ltr">GitHub Releases</bdi>)
                    </button>
                  </div>
                </div>

                <Textarea
                  label="הערות גרסה שיוצגו במסך העדכון באנדרואיד (אופציונלי)"
                  placeholder="מה חדש בעדכון זה..."
                  minRows={2}
                  value={policyReleaseNotes}
                  onChange={(e) => setPolicyReleaseNotes(e.currentTarget.value)}
                />

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="submit"
                    disabled={isBusy('save-app-policy')}
                    className="btn-volt"
                    style={{
                      padding: '10px 18px',
                      fontSize: 13,
                      fontWeight: 800,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    {isBusy('save-app-policy') ? (
                      <BusyIcon size={14} />
                    ) : (
                      <Check size={14} />
                    )}
                    <span>
                      {isBusy('save-app-policy')
                        ? 'שומר מדיניות...'
                        : 'שמור מדיניות גרסאות וחסימה'}
                    </span>
                  </button>
                </div>
              </form>

              <AdminAppVersionsAndPushPanel
                appReleasePolicy={appReleasePolicy}
                refreshNonce={releaseRefreshNonce}
                onNotify={(msg, isErr) => showToast(msg, isErr)}
              />
            </div>
          )}

          <QuickChipsAdminPanel
            scope="global"
            title="צ׳יפים מהירים גלובליים לכלל המשתמשים (Super Admin)"
            subtitle="צ׳יפים שתוסיף כאן יהיו זמינים לבחירה בקליק אחד לכל המתאמנים והמאמנים באפליקציה במסך ניתוח ה-AI."
            chips={globalQuickChips}
            onManageQuickChips={onManageQuickChips}
          />
        </div>
      )}

      {/* ===================================================================== */}
      {/* לשונית סקרייפרים וניטור מאגר המזון (SUPER ADMIN בלבד)                */}
      {/* ===================================================================== */}
      {activeSection === 'scrapers' && isSuperAdmin && (
        <AdminScrapersPanel
          report={scraperReport}
          loading={scraperLoading}
          showScraperSourcesToAdmin={adminShowScraperSources}
          onShowScraperSourcesChange={onAdminShowScraperSourcesChange}
          semanticSearchEnabled={adminSemanticSearchEnabled}
          onSemanticSearchChange={onAdminSemanticSearchEnabledChange}
          embeddingConfigured={embeddingConfigured}
          onReportUpdate={(next) => setScraperReport(next)}
          onNotify={(msg, isErr) => showToast(msg, isErr)}
        />
      )}

      {/* ===================================================================== */}
      {/* לשונית ניטור, פעילות משתמשים ולוגים (SUPER ADMIN בלבד)              */}
      {/* ===================================================================== */}
      {activeSection === 'monitoring' && isSuperAdmin && (
        <AdminMonitoringPanel
          trainees={trainees}
          coaches={coaches}
          onNotify={(msg, isErr) => showToast(msg, isErr)}
          requestedTab={monitoringTabRequest?.tab}
          requestedTabNonce={monitoringTabRequest?.nonce}
        />
      )}

      {/* ===================================================================== */}
      {/* מודאלים: מתאמן חדש, קבוצה חדשה, שיתוף מאמנים, ומאמן חדש              */}
      {/* ===================================================================== */}

      {/* הצגת סיסמה זמנית שנוצרה בשרת (פעם אחת) */}
      <Modal
        opened={tempPasswordNotice !== null}
        onClose={() => setTempPasswordNotice(null)}
        title={<span style={{ fontWeight: 800, fontSize: 16 }}>סיסמה זמנית נוצרה</span>}
        centered
        radius="lg"
      >
        {tempPasswordNotice && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {tempPasswordNotice.kind === 'coach' ? 'המאמן' : 'המתאמן'}{' '}
              <bdi dir="ltr">{tempPasswordNotice.email}</bdi> נוצר עם סיסמה זמנית. הסיסמה מוצגת
              <b> פעם אחת בלבד</b> — העתק ושלח אותה בצורה מאובטחת, ובקש להחליף אותה בכניסה הראשונה.
            </div>
            <div
              dir="ltr"
              style={{
                fontFamily: 'monospace',
                fontSize: 20,
                fontWeight: 800,
                letterSpacing: 1,
                textAlign: 'center',
                padding: '14px 12px',
                borderRadius: 16,
                userSelect: 'all',
                background: 'var(--surface-2, rgba(128,128,128,0.12))',
              }}
            >
              {tempPasswordNotice.password}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                fullWidth
                variant="light"
                onClick={() => {
                  void navigator.clipboard?.writeText(tempPasswordNotice.password).catch(() => {});
                  showToast('הסיסמה הועתקה');
                }}
              >
                העתק סיסמה
              </Button>
              <Button fullWidth onClick={() => setTempPasswordNotice(null)}>
                סגור
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* מודאל פתיחת מתאמן חדש */}
      <Modal
        opened={newTraineeModal}
        onClose={() => !isBusy('create-trainee') && setNewTraineeModal(false)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            פתיחת משתמש חדש למתאמן
          </span>
        }
        centered
        radius="lg"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newTraineeName.trim() || !newTraineeEmail.trim()) return;
            let generatedPassword: string | undefined;
            const ok = await runBusy('create-trainee', async () => {
              const res = await onAddTrainee({
                name: newTraineeName.trim(),
                email: newTraineeEmail.trim().toLowerCase(),
                password: newTraineePassword.trim(),
                phone: newTraineePhone.trim(),
                goal: newTraineeGoal.trim(),
                templateId: newTraineeTplId,
                primaryCoachId: isSuperAdmin
                  ? newTraineeCoachId
                  : currentUser.id,
                groupId: newTraineeGroupId || undefined,
              });
              generatedPassword = res?.temporaryPassword;
              return res;
            });
            if (!ok) return;
            const createdEmail = newTraineeEmail.trim().toLowerCase();
            setNewTraineeName('');
            setNewTraineeEmail('');
            setNewTraineePassword('');
            setNewTraineePhone('');
            setNewTraineeModal(false);
            if (generatedPassword) {
              setTempPasswordNotice({ kind: 'trainee', email: createdEmail, password: generatedPassword });
            }
            showToast('חשבון המתאמן נוצר והופעל!');
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <TextInput
            label="שם מלא של המתאמן"
            placeholder="למשל: דניאל אברהם"
            value={newTraineeName}
            onChange={(e) => setNewTraineeName(e.currentTarget.value)}
            required
          />
          <TextInput
            type="email"
            dir="ltr"
            label="אימייל כניסה של המתאמן"
            placeholder="daniel@gmail.com"
            value={newTraineeEmail}
            onChange={(e) => setNewTraineeEmail(e.currentTarget.value)}
            required
          />
          <PasswordInput
            dir="ltr"
            label="סיסמה ראשונית למתאמן"
            description="השאר ריק כדי ליצור סיסמה זמנית אקראית (תוצג פעם אחת)"
            value={newTraineePassword}
            onChange={(e) => setNewTraineePassword(e.currentTarget.value)}
          />

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: 10,
            }}
          >
            <TextInput
              type="tel"
              dir="ltr"
              label="טלפון"
              placeholder="054-0000000"
              value={newTraineePhone}
              onChange={(e) => setNewTraineePhone(e.currentTarget.value)}
            />
            <Select
              label="שיוך לקבוצה"
              placeholder="ללא קבוצה"
              value={newTraineeGroupId}
              onChange={(val) => setNewTraineeGroupId(val || '')}
              data={[
                { value: '', label: 'ללא קבוצה' },
                ...groups.map((g) => ({ value: g.id, label: g.name })),
              ]}
            />
          </div>

          {isSuperAdmin && (
            <Select
              label="מאמן ראשי אחראי למתאמן"
              value={newTraineeCoachId}
              onChange={(val) => val && setNewTraineeCoachId(val)}
              data={coachDirectory.map((c) => ({
                value: c.id,
                label: c.name,
              }))}
            />
          )}

          <TextInput
            label="מטרה תזונתית"
            value={newTraineeGoal}
            onChange={(e) => setNewTraineeGoal(e.currentTarget.value)}
          />
          <Select
            label="שיוך טמפלייט ארוחות התחלתי"
            value={newTraineeTplId}
            onChange={(val) => val && setNewTraineeTplId(val)}
            data={(templates.length > 0 ? templates : DEFAULT_TEMPLATES).map((t) => {
              const isSystem = !t.ownerCoachId || t.ownerCoachId === 'coach-admin';
              const suffix = isSuperAdmin && !isSystem
                ? ` (${getCoachNameById(t.ownerCoachId || '')})`
                : isSystem
                ? ''
                : ' (אישי)';
              return { value: t.id, label: `${t.name}${suffix}` };
            })}
          />
          <button
            type="submit"
            disabled={
              isBusy('create-trainee') ||
              !newTraineeName.trim() ||
              !newTraineeEmail.trim()
            }
            className="btn-volt"
            style={{
              marginTop: 8,
              padding: '11px',
              fontSize: 14,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            {isBusy('create-trainee') && <BusyIcon size={16} />}
            <span>
              {isBusy('create-trainee')
                ? 'יוצר חשבון מתאמן...'
                : 'צור והפעל חשבון מתאמן'}
            </span>
          </button>
        </form>
      </Modal>

      {/* מודאל שיתוף מתאמן בין מאמנים */}
      <Modal
        opened={Boolean(sharingModalTrainee)}
        onClose={() => !isBusy('save-sharing') && setSharingModalTrainee(null)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            ניהול מאמנים והרשאות שיתוף — {sharingModalTrainee?.name}
          </span>
        }
        centered
        radius="lg"
      >
        {sharingModalTrainee && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const ok = await runBusy(
                'save-sharing',
                () =>
                  onUpdateTraineeSharing(
                    sharingModalTrainee.id,
                    sharingPrimaryId,
                    sharingCollaboratorIds
                  ),
                'הרשאות השיתוף של המתאמן עודכנו!'
              );
              if (ok) setSharingModalTrainee(null);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            {isSuperAdmin && (
              <Select
                label="מאמן ראשי של המתאמן (Owner)"
                description="המאמן הראשי יכול לשתף מאמנים נוספים ולנהל את סטטוס החשבון"
                value={sharingPrimaryId}
                onChange={(val) => {
                  if (val) {
                    setSharingPrimaryId(val);
                    setSharingCollaboratorIds((prev) =>
                      prev.filter((id) => id !== val)
                    );
                  }
                }}
                data={coachDirectory.map((c) => ({
                  value: c.id,
                  label: c.name,
                }))}
              />
            )}

            <div>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>
                מאמנים שותפים (Collaborators):
              </div>
              <div
                style={{
                  fontSize: 13,
                  color: 'var(--text-secondary)',
                  marginBottom: 10,
                }}
              >
                מאמן שותף יכול לערוך למתאמן תפריט, ארוחות ומאקרו ולכתוב לו
                פידבק ביומן, אך אינו יכול למחוק/להשהות אותו.
              </div>

              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  background: 'var(--surface-2)',
                  padding: 12,
                  borderRadius: 18,
                  border: '1px solid var(--line)',
                }}
              >
                {coachDirectory.filter((c) => c.id !== sharingPrimaryId)
                  .length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    אין מאמנים פעילים נוספים במערכת לשיתוף כרגע.
                  </div>
                ) : (
                  coachDirectory
                    .filter((c) => c.id !== sharingPrimaryId)
                    .map((c) => {
                      const checked = sharingCollaboratorIds.includes(c.id);
                      return (
                        <Checkbox
                          key={c.id}
                          label={c.name}
                          checked={checked}
                          onChange={(e) => {
                            const isChecked = e.currentTarget.checked;
                            setSharingCollaboratorIds((prev) =>
                              isChecked
                                ? [...prev, c.id]
                                : prev.filter((id) => id !== c.id)
                            );
                          }}
                        />
                      );
                    })
                )}
              </div>
            </div>

            <button
              type="submit"
              disabled={isBusy('save-sharing')}
              className="btn-volt"
              style={{
                padding: '10px',
                fontSize: 13,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
              }}
            >
              {isBusy('save-sharing') && <BusyIcon />}
              <span>
                {isBusy('save-sharing') ? 'שומר הרשאות...' : 'שמור הגדרות שיתוף'}
              </span>
            </button>
          </form>
        )}
      </Modal>

      {/* מודאל יצירת קבוצה חדשה */}
      <Modal
        opened={newGroupModal}
        onClose={() => !isBusy('create-group') && setNewGroupModal(false)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            יצירת קבוצת מתאמנים חדשה
          </span>
        }
        centered
        radius="lg"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newGroupName.trim()) return;
            const ok = await runBusy(
              'create-group',
              () => onCreateGroup(newGroupName.trim(), newGroupColor),
              'הקבוצה נוצרה בהצלחה'
            );
            if (!ok) return;
            setNewGroupName('');
            setNewGroupModal(false);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          <TextInput
            label="שם הקבוצה"
            placeholder="למשל: חיטוב קיץ, נבחרת בוקר, ליווי VIP..."
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.currentTarget.value)}
            required
          />
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>
              צבע תגית הקבוצה
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              {GROUP_COLOR_SWATCHES.map((sw) => (
                <button
                  key={sw.value}
                  type="button"
                  aria-label={`בחר צבע ${sw.label ?? sw.value}`}
                  onClick={() => setNewGroupColor(sw.value)}
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: '50%',
                    background: sw.value,
                    border:
                      newGroupColor === sw.value
                        ? '3px solid #ffffff'
                        : '1px solid var(--line-2)',
                    cursor: 'pointer',
                  }}
                />
              ))}
            </div>
          </div>
          <button
            type="submit"
            disabled={isBusy('create-group') || !newGroupName.trim()}
            className="btn-volt"
            style={{
              padding: '10px',
              fontSize: 13,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            {isBusy('create-group') && <BusyIcon />}
            <span>{isBusy('create-group') ? 'יוצר קבוצה...' : 'צור קבוצה'}</span>
          </button>
        </form>
      </Modal>

      {/* מודאל הוספת מאמן חדש (Super Admin בלבד) */}
      <Modal
        opened={newCoachModal}
        onClose={() => !isBusy('create-coach') && setNewCoachModal(false)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            הוספת מאמן חדש
          </span>
        }
        centered
        radius="lg"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              !newCoachName.trim() ||
              !newCoachEmail.trim() ||
              !newCoachInviteCode.trim()
            ) {
              return;
            }
            setCoachModalError(null);
            let errorMsg: string | undefined;
            let generatedCoachPassword: string | undefined;
            const createdCoachEmail = newCoachEmail.trim().toLowerCase();
            const ok = await runBusy('create-coach', async () => {
              const res = await onCreateCoach({
                name: newCoachName.trim(),
                email: newCoachEmail.trim().toLowerCase(),
                password: newCoachPassword.trim(),
                phone: newCoachPhone.trim(),
                inviteCode: newCoachInviteCode.trim().toUpperCase(),
              });
              errorMsg = res.error;
              generatedCoachPassword = res.temporaryPassword;
              return undefined;
            });
            if (!ok) return;
            if (errorMsg) {
              setCoachModalError(errorMsg);
              return;
            }
            setNewCoachName('');
            setNewCoachEmail('');
            setNewCoachPassword('');
            setNewCoachPhone('');
            setNewCoachInviteCode('');
            setNewCoachModal(false);
            if (generatedCoachPassword) {
              setTempPasswordNotice({ kind: 'coach', email: createdCoachEmail, password: generatedCoachPassword });
            }
            showToast('חשבון המאמן נוצר ונשמר בהצלחה!');
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          {coachModalError && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: 16,
                background: 'rgba(239, 68, 68, 0.14)',
                color: 'var(--danger-text)',
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              {coachModalError}
            </div>
          )}
          <TextInput
            label="שם מלא של המאמן"
            placeholder="למשל: דני כהן"
            value={newCoachName}
            onChange={(e) => setNewCoachName(e.currentTarget.value)}
            required
          />
          <TextInput
            type="email"
            dir="ltr"
            label="אימייל כניסה למאמן"
            placeholder="dani@spot.co.il"
            value={newCoachEmail}
            onChange={(e) => setNewCoachEmail(e.currentTarget.value)}
            required
          />
          <PasswordInput
            dir="ltr"
            label="סיסמה ראשונית למאמן"
            description="השאר ריק כדי ליצור סיסמה זמנית אקראית (תוצג פעם אחת)"
            value={newCoachPassword}
            onChange={(e) => setNewCoachPassword(e.currentTarget.value)}
          />
          <TextInput
            type="tel"
            dir="ltr"
            label="טלפון"
            placeholder="052-0000000"
            value={newCoachPhone}
            onChange={(e) => setNewCoachPhone(e.currentTarget.value)}
          />
          <TextInput
            dir="ltr"
            label="קוד הזמנה אישי וייחודי למתאמנים של מאמן זה"
            description="מתאמנים שיירשמו עם הקוד הזה ישויכו אוטומטית למאמן זה"
            placeholder="למשל: DANI10"
            value={newCoachInviteCode}
            onChange={(e) =>
              setNewCoachInviteCode(e.currentTarget.value.toUpperCase())
            }
            required
          />
          <button
            type="submit"
            disabled={
              isBusy('create-coach') ||
              !newCoachName.trim() ||
              !newCoachEmail.trim() ||
              !newCoachInviteCode.trim()
            }
            className="btn-volt"
            style={{
              marginTop: 8,
              padding: '11px',
              fontSize: 14,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            {isBusy('create-coach') && <BusyIcon size={16} />}
            <span>
              {isBusy('create-coach')
                ? 'יוצר מאמן ושומר במסד הנתונים...'
                : 'צור מאמן חדש'}
            </span>
          </button>
        </form>
      </Modal>

      {/* מודאל עדכון אימייל וסיסמה למתאמן */}
      <Modal
        opened={Boolean(credModalTrainee)}
        onClose={() => !isBusy('trainee-cred') && setCredModalTrainee(null)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            עריכת פרטי גישה — {credModalTrainee?.name}
          </span>
        }
        centered
        radius="lg"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!credModalTrainee || !editEmail.trim()) return;
            const ok = await runBusy(
              'trainee-cred',
              () =>
                onUpdateTraineeCredentials(
                  credModalTrainee.id,
                  editEmail.trim().toLowerCase(),
                  editPassword.trim()
                ),
              'פרטי ההתחברות של המתאמן עודכנו'
            );
            if (ok) setCredModalTrainee(null);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <TextInput
            type="email"
            dir="ltr"
            label="אימייל כניסה"
            value={editEmail}
            onChange={(e) => setEditEmail(e.currentTarget.value)}
            required
          />
          <TextInput
            dir="ltr"
            label="סיסמה חדשה (הזן סיסמה חדשה לאיפוס)"
            placeholder="הקלד סיסמה חדשה עבור המתאמן"
            value={editPassword}
            onChange={(e) => setEditPassword(e.currentTarget.value)}
          />
          <button
            type="submit"
            disabled={isBusy('trainee-cred') || !editEmail.trim()}
            className="btn-volt"
            style={{
              marginTop: 8,
              padding: '10px',
              fontSize: 13,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            {isBusy('trainee-cred') && <BusyIcon />}
            <span>
              {isBusy('trainee-cred') ? 'שומר...' : 'שמור סיסמה ואימייל'}
            </span>
          </button>
        </form>
      </Modal>

      {/* מודאל עדכון סיסמה וקוד הזמנה למאמן (Super Admin בלבד) */}
      <Modal
        opened={Boolean(credModalCoach)}
        onClose={() => !isBusy('coach-cred') && setCredModalCoach(null)}
        title={
          <span style={{ fontWeight: 800, fontSize: 16 }}>
            עריכת פרטי מאמן — {credModalCoach?.name}
          </span>
        }
        centered
        radius="lg"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!credModalCoach || !editCoachEmail.trim() || !editCoachInvite.trim()) {
              return;
            }
            const ok = await runBusy(
              'coach-cred',
              () =>
                onUpdateCoachCredentials(
                  credModalCoach.id,
                  editCoachEmail.trim().toLowerCase(),
                  editCoachPassword.trim(),
                  editCoachInvite.trim().toUpperCase()
                ),
              'פרטי המאמן עודכנו'
            );
            if (ok) setCredModalCoach(null);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <TextInput
            type="email"
            dir="ltr"
            label="אימייל כניסה של המאמן"
            value={editCoachEmail}
            onChange={(e) => setEditCoachEmail(e.currentTarget.value)}
            required
          />
          <TextInput
            dir="ltr"
            label="קוד הזמנה אישי למתאמנים"
            value={editCoachInvite}
            onChange={(e) =>
              setEditCoachInvite(e.currentTarget.value.toUpperCase())
            }
            required
          />
          <TextInput
            dir="ltr"
            label="סיסמה חדשה למאמן (אופציונלי)"
            placeholder="השאר ריק לשמירת הסיסמה הקיימת"
            value={editCoachPassword}
            onChange={(e) => setEditCoachPassword(e.currentTarget.value)}
          />
          <button
            type="submit"
            disabled={
              isBusy('coach-cred') ||
              !editCoachEmail.trim() ||
              !editCoachInvite.trim()
            }
            className="btn-volt"
            style={{
              marginTop: 8,
              padding: '10px',
              fontSize: 13,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            {isBusy('coach-cred') && <BusyIcon />}
            <span>{isBusy('coach-cred') ? 'שומר...' : 'שמור שינויים'}</span>
          </button>
        </form>
      </Modal>

      <CoachMealExportModal
        opened={mealExportOpen}
        onClose={() => setMealExportOpen(false)}
        trainee={selectedTrainee ?? null}
        todayIso={today}
        onNotify={(msg, isErr) => showToast(msg, isErr)}
      />

      <CoachPushModal
        opened={Boolean(pushModalTrainee)}
        onClose={() => setPushModalTraineeId(null)}
        trainee={pushModalTrainee}
        todayIso={today}
        onPushSent={onRefreshData}
      />

      <CoachAlertSettingsModal
        opened={coachAlertsModalOpen}
        onClose={() => setCoachAlertsModalOpen(false)}
        coachId={currentUser.id}
        trainees={trainees}
        groups={groups}
        settings={coachPushSettings}
        onSettingsUpdated={(next) => onCoachPushSettingsUpdated?.(next)}
        onRefreshData={onRefreshData}
      />

      {coachMealChatTarget && coachModalTrainee && onSendChatMessage && (() => {
        const allModalSlots: MealTemplateSlot[] = [
          ...(coachModalTrainee.workoutTemplate?.meals || []),
          ...(coachModalTrainee.restTemplate?.meals || []),
        ];
        const modalSlotName =
          allModalSlots.find((s) => s.id === coachMealChatTarget.mealSlotId)?.name ||
          'ארוחה';
        const modalItems: LoggedFoodItem[] = coachModalEntry?.items || [];
        return (
          <Modal
            opened={Boolean(coachMealChatTarget)}
            onClose={() => setCoachMealChatTarget(null)}
            centered
            size="md"
            radius="lg"
            zIndex={310}
            overlayProps={{ backgroundOpacity: 0.72, blur: 5 }}
            styles={{
              content: {
                maxWidth: 'calc(100vw - 24px)',
                maxHeight: '88dvh',
                display: 'flex',
                flexDirection: 'column',
                borderRadius: 24,
              },
              body: {
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                paddingTop: 4,
              },
            }}
            title={
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <MessageSquare size={17} color="var(--accent)" />
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontWeight: 800, fontSize: 15 }}>
                    צ׳אט · {coachModalTrainee.name} · {modalSlotName}
                  </span>
                  <span className="num-mono" style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                    {coachMealChatTarget.date}
                  </span>
                </div>
              </div>
            }
          >
            <div
              dir="rtl"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: 'auto',
                overflowX: 'clip',
                overscrollBehavior: 'contain',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              {modalItems.length > 0 && (
                <div
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 16,
                    padding: '8px 10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-3)' }}>
                    לחץ על פריט כדי לצטט בהודעה:
                  </span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {modalItems.map((it) => {
                      const isHil = coachHighlightedItemId === it.id;
                      return (
                        <button
                          key={it.id}
                          id={`spot-coach-chat-item-${it.id}`}
                          type="button"
                          onClick={() => {
                            coachMealLastActivityRef.current = Date.now();
                            setCoachChatEditing(null);
                            setCoachChatQuotedTargets((prev) => {
                              if (
                                prev.some(
                                  (q) => q.itemId === it.id && !q.componentId
                                )
                              ) {
                                return prev;
                              }
                              return [
                                ...prev,
                                {
                                  itemId: it.id,
                                  name: it.name,
                                  grams: Math.round(it.grams),
                                  calories: Math.round(it.macros.calories),
                                },
                              ].slice(0, 20);
                            });
                            setCoachChatFocusNonce((n) => n + 1);
                          }}
                          style={{
                            padding: '4px 9px',
                            borderRadius: 999,
                            border: isHil
                              ? '1.5px solid var(--accent-volt)'
                              : '1px solid var(--line)',
                            background: isHil ? 'rgba(204,255,0,0.14)' : 'var(--card)',
                            color: 'var(--text)',
                            fontSize: 12,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                          }}
                        >
                          <Reply size={11} color="var(--accent)" />
                          <span>
                            {it.name} ({displayAmountLabel(it)} · {it.macros.calories} קק״ל)
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <MealChatSection
                messages={coachModalMessages}
                readState={coachModalReadState}
                currentUserId={currentUser.id}
                currentUserRole={currentUser.role}
                emptyHint="אין הודעות בארוחה זו עדיין — כתוב פידבק למתאמן למטה."
                sectionId={`spot-coach-meal-chat-${coachMealChatTarget.mealSlotId}`}
                onReplyToMessage={(msg) => {
                  coachMealLastActivityRef.current = Date.now();
                  setCoachChatEditing(null);
                  setCoachChatReplyTo(msg);
                  setCoachChatFocusNonce((n) => n + 1);
                }}
                onEditMessage={(msg) => {
                  coachMealLastActivityRef.current = Date.now();
                  setCoachChatReplyTo(null);
                  setCoachChatEditing(msg);
                  setCoachChatFocusNonce((n) => n + 1);
                }}
                onDeleteMessage={
                  onDeleteChatMessage
                    ? async (msg) =>
                        onDeleteChatMessage({
                          traineeId: coachMealChatTarget.traineeId,
                          targetKind: 'logged_meal',
                          date: coachMealChatTarget.date,
                          mealSlotId: coachMealChatTarget.mealSlotId,
                          messageId: msg.id,
                        })
                    : undefined
                }
                onJumpToQuotedTarget={(target) => {
                  const targetId = target.itemId;
                  setCoachHighlightedItemId(targetId);
                  const el = document.getElementById(`spot-coach-chat-item-${targetId}`);
                  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  setTimeout(() => {
                    setCoachHighlightedItemId((prev) =>
                      prev === targetId ? null : prev
                    );
                  }, 2000);
                }}
                onOpenPhoto={(url, all) => {
                  const list = all.length > 0 ? all : [url];
                  const idx = list.indexOf(url);
                  setCoachChatLightboxImages(list);
                  setCoachChatLightboxIdx(idx >= 0 ? idx : 0);
                }}
              />
            </div>

            <div style={{ flexShrink: 0, borderTop: '1px solid var(--line)', paddingTop: 8 }}>
              <MealChatComposer
                traineeId={coachMealChatTarget.traineeId}
                senderId={currentUser.id}
                existingChat={coachModalMessages}
                replyToMessage={coachChatReplyTo}
                onClearReplyMessage={() => setCoachChatReplyTo(null)}
                quotedTargets={coachChatQuotedTargets}
                onRemoveQuotedTarget={(i) =>
                  setCoachChatQuotedTargets((prev) =>
                    prev.filter((_, idx) => idx !== i)
                  )
                }
                onClearQuotedTargets={() => setCoachChatQuotedTargets([])}
                editingMessage={coachChatEditing}
                onCancelEdit={() => setCoachChatEditing(null)}
                isCoach
                focusInputNonce={coachChatFocusNonce}
                placeholder={`כתוב הודעה בשם ${currentUser.name}...`}
                onInputFocusScroll={() => {
                  coachMealLastActivityRef.current = Date.now();
                }}
                onSubmitSend={async (payload) => {
                  coachMealLastActivityRef.current = Date.now();
                  return onSendChatMessage({
                    traineeId: coachMealChatTarget.traineeId,
                    targetKind: 'logged_meal',
                    date: coachMealChatTarget.date,
                    mealSlotId: coachMealChatTarget.mealSlotId,
                    text: payload.text,
                    photoUrls: payload.photoUrls,
                    quotedTargets: payload.quotedTargets,
                    replyToMessageId: payload.replyToMessageId,
                    clientMessageId: payload.clientMessageId,
                    promoteToSlotId: payload.promoteToSlotId,
                  });
                }}
                onSubmitEdit={
                  onEditChatMessage
                    ? async (payload) => {
                        coachMealLastActivityRef.current = Date.now();
                        return onEditChatMessage({
                          traineeId: coachMealChatTarget.traineeId,
                          targetKind: 'logged_meal',
                          date: coachMealChatTarget.date,
                          mealSlotId: coachMealChatTarget.mealSlotId,
                          messageId: payload.messageId,
                          text: payload.text,
                        });
                      }
                    : undefined
                }
              />
            </div>
          </Modal>
        );
      })()}

      <Modal
        opened={Boolean(bulkConfirmState)}
        onClose={() => {
          if (!isBusy('bulk-assign')) setBulkConfirmState(null);
        }}
        title="אישור החלת טמפלייט לקבוצה"
        centered
        size="md"
        zIndex={340}
      >
        {bulkConfirmState && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>
              אתה עומד להחיל את הטמפלייט{' '}
              <strong>&quot;{bulkConfirmState.templateName}&quot;</strong> על קבוצת{' '}
              <strong>&quot;{bulkConfirmState.groupName}&quot;</strong> עבור{' '}
              <strong>
                {bulkConfirmState.dayType === 'workout' ? 'יום אימון' : 'יום מנוחה'}
              </strong>{' '}
              ({bulkConfirmState.totalCount} מתאמנים).
            </div>

            {bulkConfirmState.customNames.length > 0 && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.38)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  fontSize: 12.5,
                }}
              >
                <div style={{ fontWeight: 800, color: '#f59e0b' }}>
                  זוהו {bulkConfirmState.customNames.length} מתאמנים עם תוכנית אישית מותאמת:
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>
                  {bulkConfirmState.customNames.slice(0, 5).join(', ')}
                  {bulkConfirmState.customNames.length > 5
                    ? ` ועוד ${bulkConfirmState.customNames.length - 5}`
                    : ''}
                </div>
                <Checkbox
                  size="xs"
                  checked={bulkSkipCustomized}
                  onChange={(e) => setBulkSkipCustomized(e.currentTarget.checked)}
                  label={`דלג על מתאמנים עם תוכנית מותאמת אישית (יעודכנו ${Math.max(
                    0,
                    bulkConfirmState.totalCount - bulkConfirmState.customNames.length
                  )} מתאמנים)`}
                />
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <Button
                variant="subtle"
                size="xs"
                disabled={isBusy('bulk-assign')}
                onClick={() => setBulkConfirmState(null)}
              >
                ביטול
              </Button>
              <Button
                size="xs"
                color="lime"
                loading={isBusy('bulk-assign')}
                onClick={() => {
                  const snap = bulkConfirmState;
                  const shouldSkip = snap.customNames.length > 0 && bulkSkipCustomized;
                  void runBusy('bulk-assign', async () => {
                    const res = await onBulkGroupAssignTemplate(
                      snap.groupId,
                      snap.templateId,
                      snap.dayType,
                      {
                        enableSplitIfRest: snap.enableSplitIfRest,
                        applyTemplateTolerance: snap.applyTemplateTolerance,
                        skipCustomized: shouldSkip,
                      }
                    );
                    if (res && typeof res === 'object' && res.error) return res;
                    const updated =
                      res && typeof res === 'object' && typeof res.updatedCount === 'number'
                        ? res.updatedCount
                        : undefined;
                    const skipped =
                      res && typeof res === 'object' && typeof res.skippedCount === 'number'
                        ? res.skippedCount
                        : 0;
                    setBulkConfirmState(null);
                    if (skipped > 0 && updated !== undefined) {
                      showToast(
                        updated === 0
                          ? `כל ${skipped} המתאמנים בקבוצה בעלי תוכנית מותאמת ודולגו`
                          : `הוחל על ${updated} מתאמנים (דולגו ${skipped} בעלי תוכנית מותאמת)`
                      );
                    } else {
                      showToast(
                        `הטמפלייט הוחל בהצלחה על ${updated ?? snap.totalCount} מתאמנים בקבוצת "${snap.groupName}"!`
                      );
                    }
                    return res;
                  });
                }}
              >
                אשר והחל לקבוצה
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        opened={savePlanAsTplModal.open}
        onClose={() => {
          if (!isBusy('save-plan-as-tpl')) {
            setSavePlanAsTplModal((prev) => ({ ...prev, open: false }));
          }
        }}
        title="שמירת תוכנית המתאמן כטמפלייט בספרייה"
        centered
        size="sm"
        zIndex={340}
      >
        {(() => {
          const cleanInputName = savePlanAsTplModal.name
            .trim()
            .replace(/\s+/g, ' ')
            .toLowerCase();
          const sameNameExisting = cleanInputName
            ? templates.find(
                (t) =>
                  (t.ownerCoachId || 'coach-admin') === currentUser.id &&
                  t.name.trim().replace(/\s+/g, ' ').toLowerCase() === cleanInputName
              )
            : undefined;
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <TextInput
                size="xs"
                label="שם הטמפלייט"
                value={savePlanAsTplModal.name}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setSavePlanAsTplModal((prev) => ({
                    ...prev,
                    name: v,
                    overwriteExistingMatch: false,
                  }));
                }}
              />
              {sameNameExisting && (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 10,
                    background: 'rgba(245, 158, 11, 0.12)',
                    border: '1px solid rgba(245, 158, 11, 0.38)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <span style={{ fontWeight: 700, color: '#f59e0b' }}>
                    קיים כבר טמפלייט בספרייה שלך בשם &quot;{sameNameExisting.name}&quot;.
                  </span>
                  <Checkbox
                    size="xs"
                    checked={Boolean(savePlanAsTplModal.overwriteExistingMatch)}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setSavePlanAsTplModal((prev) => ({
                        ...prev,
                        overwriteExistingMatch: checked,
                      }));
                    }}
                    label="עדכן ודרוס את הטמפלייט הקיים בשם זה"
                  />
                </div>
              )}
              <TextInput
                size="xs"
                label="תיאור ודגשים"
                value={savePlanAsTplModal.description}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setSavePlanAsTplModal((prev) => ({ ...prev, description: v }));
                }}
              />
              <Select
                size="xs"
                label="סוג יום ברירת מחדל לטמפלייט"
                value={savePlanAsTplModal.dayType}
                onChange={(v) =>
                  v && setSavePlanAsTplModal((prev) => ({ ...prev, dayType: v as DayType }))
                }
                data={[
                  { value: 'workout', label: 'יום אימון' },
                  { value: 'rest', label: 'יום מנוחה' },
                ]}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <Button
                  variant="subtle"
                  size="xs"
                  disabled={isBusy('save-plan-as-tpl')}
                  onClick={() => setSavePlanAsTplModal((prev) => ({ ...prev, open: false }))}
                >
                  ביטול
                </Button>
                <Button
                  size="xs"
                  color={
                    sameNameExisting && savePlanAsTplModal.overwriteExistingMatch
                      ? 'orange'
                      : 'lime'
                  }
                  disabled={
                    !cleanInputName ||
                    Boolean(sameNameExisting && !savePlanAsTplModal.overwriteExistingMatch)
                  }
                  loading={isBusy('save-plan-as-tpl')}
                  onClick={handleConfirmSavePlanAsTemplate}
                >
                  {sameNameExisting && savePlanAsTplModal.overwriteExistingMatch
                    ? 'עדכן טמפלייט קיים'
                    : 'שמור לספרייה'}
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      <Modal
        opened={Boolean(tplConflictModal)}
        onClose={() => {
          if (!isBusy('save-tpl-force')) setTplConflictModal(null);
        }}
        title="התנגשות עריכה בטמפלייט"
        centered
        size="sm"
        zIndex={350}
      >
        {tplConflictModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--text)' }}>
              {tplConflictModal.errorMessage}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {tplConflictModal.latestTemplate ? (
                <Button
                  size="xs"
                  variant="light"
                  color="blue"
                  onClick={() => {
                    const latest = tplConflictModal.latestTemplate!;
                    clearDraftEntriesByPrefixes([`tplMeal:${latest.id}:`, `tpl:${latest.id}:`]);
                    setTplRecOptionDrafts({});
                    setEditableTemplate(JSON.parse(JSON.stringify(latest)));
                    setAssignDayType(latest.dayType === 'rest' ? 'rest' : 'workout');
                    setTplBaseVersion({
                      id: latest.id,
                      updatedAt: latest.updatedAt,
                      baseHash: computeNutritionTemplateConflictHash(latest),
                    });
                    setSyncLinkedOnSave(false);
                    setTplConflictModal(null);
                    showToast('נטענה גרסת הטמפלייט העדכנית מהשרת');
                  }}
                >
                  טען גרסת שרת מעודכנת (בטל עריכה מקומית)
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="light"
                  color="blue"
                  onClick={() => {
                    const fallback = templates[0] || DEFAULT_TEMPLATES[0];
                    clearDraftEntriesByPrefixes(['tplMeal:', 'tpl:']);
                    setTplRecOptionDrafts({});
                    setSelectedTemplateId(fallback.id);
                    setEditableTemplate(JSON.parse(JSON.stringify(fallback)));
                    setTplBaseVersion({
                      id: fallback.id,
                      updatedAt: fallback.updatedAt,
                      baseHash: computeNutritionTemplateConflictHash(fallback),
                    });
                    setSyncLinkedOnSave(false);
                    setTplConflictModal(null);
                  }}
                >
                  חזור לספריית הטמפלייטים
                </Button>
              )}

              {tplConflictModal.isDeleted ? (
                <Button
                  size="xs"
                  color="lime"
                  loading={isBusy('save-tpl-force')}
                  onClick={() => {
                    const clonedPending = JSON.parse(
                      JSON.stringify(tplConflictModal.pendingTemplate)
                    ) as NutritionTemplate;
                    const { updatedAt: _dropTs, ...pendingBody } = clonedPending;
                    const copyAsNew: NutritionTemplate = {
                      ...pendingBody,
                      id: `tpl-${Date.now()}`,
                      name: makeUniqueTemplateName(
                        pendingBody.name,
                        currentUser.id
                      ),
                      ownerCoachId: currentUser.id,
                    };
                    void runBusy(
                      'save-tpl-force',
                      async () => {
                        const res = await onSaveTemplate(copyAsNew);
                        if (res && typeof res === 'object' && res.error) return res;
                        const stored = res?.template || copyAsNew;
                        setSelectedTemplateId(stored.id);
                        setEditableTemplate(JSON.parse(JSON.stringify(stored)));
                        setTplBaseVersion({
                          id: stored.id,
                          updatedAt: stored.updatedAt,
                          baseHash: computeNutritionTemplateConflictHash(stored),
                        });
                        setSyncLinkedOnSave(false);
                        setTplConflictModal(null);
                        return undefined;
                      },
                      `נשמר כטמפלייט חדש "${copyAsNew.name}"`
                    );
                  }}
                >
                  שמור כטמפלייט חדש בספרייה
                </Button>
              ) : (
                <Button
                  size="xs"
                  color="orange"
                  loading={isBusy('save-tpl-force')}
                  onClick={() => {
                    const pending = tplConflictModal.pendingTemplate;
                    const shouldSyncLinked = Boolean(tplConflictModal.syncLinkedTrainees);
                    void runBusy('save-tpl-force', async () => {
                      const res = await onSaveTemplate(pending, {
                        forceOverwrite: true,
                        ...(shouldSyncLinked ? { syncLinkedTrainees: true } : {}),
                      });
                      if (res && typeof res === 'object' && res.error) return res;
                      const stored = res?.template || pending;
                      setEditableTemplate(JSON.parse(JSON.stringify(stored)));
                      setAssignDayType(stored.dayType === 'rest' ? 'rest' : 'workout');
                      setTplBaseVersion({
                        id: stored.id,
                        updatedAt: stored.updatedAt,
                        baseHash: computeNutritionTemplateConflictHash(stored),
                      });
                      setTplConflictModal(null);
                      setSyncLinkedOnSave(false);
                      const syncedCount =
                        res && typeof res === 'object' && typeof res.syncedCount === 'number'
                          ? res.syncedCount
                          : 0;
                      showToast(
                        syncedCount > 0
                          ? `הטמפלייט "${stored.name}" נשמר ודרס את הגרסה הקודמת (עודכנו ${syncedCount} מתאמנים מקושרים)`
                          : `הטמפלייט "${stored.name}" נשמר ודרס את הגרסה הקודמת`
                      );
                      return undefined;
                    });
                  }}
                >
                  דרוס ושמור את הגרסה שלי בכל זאת
                </Button>
              )}

              <Button
                size="xs"
                variant="subtle"
                disabled={isBusy('save-tpl-force')}
                onClick={() => setTplConflictModal(null)}
              >
                המשך לערוך (ביטול שמירה)
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        opened={Boolean(planConflictModal)}
        onClose={() => {
          if (!isBusy('save-plan-force')) setPlanConflictModal(null);
        }}
        title={
          planConflictModal
            ? `התנגשות עריכה בתוכנית — ${planConflictModal.traineeName}`
            : 'התנגשות עריכה בתוכנית'
        }
        centered
        size="sm"
        zIndex={350}
      >
        {planConflictModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--text)' }}>
              {planConflictModal.errorMessage}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {planConflictModal.latestPlan && (
                <Button
                  size="xs"
                  variant="light"
                  color="blue"
                  onClick={() => {
                    const lp = planConflictModal.latestPlan!;
                    clearDraftEntriesByPrefixes(['plan:', 'planMeal:']);
                    setRecOptionDrafts({});
                    setPlanDraft(JSON.parse(JSON.stringify(lp.template)));
                    setPlanToleranceDraft(lp.tolerancePercent);
                    setPlanBaseHash(
                      computeTraineePlanConflictHash(
                        lp.template,
                        lp.tolerancePercent,
                        lp.enableWorkoutRestSplit
                      )
                    );
                    setPlanConflictModal(null);
                    showToast('נטענה גרסת התוכנית המעודכנת מהשרת');
                  }}
                >
                  טען גרסת שרת מעודכנת (בטל שינויים מקומיים)
                </Button>
              )}
              <Button
                size="xs"
                color="orange"
                loading={isBusy('save-plan-force')}
                onClick={() => {
                  const snap = planConflictModal;
                  void runBusy(
                    'save-plan-force',
                    async () => {
                      const res = await onUpdateTraineePlan(
                        snap.traineeId,
                        snap.dayType,
                        snap.pendingTemplate,
                        snap.pendingTolerance,
                        {
                          syncUnifiedRest: snap.syncUnifiedRest,
                          forceOverwrite: true,
                          ...(snap.effectiveFrom ? { effectiveFrom: snap.effectiveFrom } : {}),
                        }
                      );
                      if (res && typeof res === 'object' && res.error) return res;
                      const savedTpl = res?.template || snap.pendingTemplate;
                      const savedTol =
                        typeof res?.tolerancePercent === 'number'
                          ? res.tolerancePercent
                          : snap.pendingTolerance;
                      setPlanDraft(JSON.parse(JSON.stringify(savedTpl)));
                      setPlanToleranceDraft(savedTol);
                      setPlanBaseHash(
                        computeTraineePlanConflictHash(
                          savedTpl,
                          savedTol,
                          snap.latestPlan?.enableWorkoutRestSplit ??
                            Boolean(selectedTrainee?.enableWorkoutRestSplit)
                        )
                      );
                      setPlanConflictModal(null);
                      return undefined;
                    },
                    `תוכנית התזונה של ${snap.traineeName} נשמרה ודרסה את הגרסה הקודמת`
                  );
                }}
              >
                דרוס ושמור את הגרסה שלי בכל זאת
              </Button>
              <Button
                size="xs"
                variant="subtle"
                disabled={isBusy('save-plan-force')}
                onClick={() => setPlanConflictModal(null)}
              >
                המשך לערוך (ביטול שמירה)
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        opened={Boolean(singleAssignConfirmModal)}
        onClose={() => {
          if (!isBusy('assign-tpl')) setSingleAssignConfirmModal(null);
        }}
        title="אישור שיוך טמפלייט למתאמן"
        centered
        size="md"
        zIndex={345}
      >
        {singleAssignConfirmModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>
              אתה עומד לשייך את הטמפלייט{' '}
              <strong>&quot;{singleAssignConfirmModal.flushedTemplate.name}&quot;</strong> למתאמן{' '}
              <strong>{singleAssignConfirmModal.traineeName}</strong> עבור{' '}
              <strong>
                {singleAssignConfirmModal.dayType === 'rest' ? 'יום מנוחה' : 'יום אימון'}
              </strong>
              .
            </div>

            {singleAssignConfirmModal.isTargetCustomized && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.38)',
                  fontSize: 12.5,
                  lineHeight: 1.5,
                }}
              >
                <strong style={{ color: '#f59e0b' }}>
                  שימו לב: למתאמן זה קיימות התאמות אישיות בתפריט.
                </strong>{' '}
                שיוך הטמפלייט יחליף את התפריט הקיים שלו ליום זה.
              </div>
            )}

            {singleAssignConfirmModal.dirtyBeforeFlush && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'rgba(56, 189, 248, 0.1)',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  fontSize: 12.5,
                  lineHeight: 1.5,
                }}
              >
                <strong style={{ color: '#38bdf8' }}>
                  ישנם שינויים בטמפלייט שטרם נשמרו לספרייה.
                </strong>{' '}
                בחר האם לשמור תחילה את הטמפלייט בספרייה ולשייך כמקושר, או לשייך את השינויים
                למתאמן כעותק חד-פעמי בלבד.
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {singleAssignConfirmModal.dirtyBeforeFlush ? (
                <>
                  {singleAssignConfirmModal.canSaveToLibrary && (
                    <Button
                      size="xs"
                      color="lime"
                      loading={isBusy('assign-tpl')}
                      onClick={() => {
                        const snap = singleAssignConfirmModal;
                        void runBusy('assign-tpl', async () => {
                          const hasMatchingBase =
                            tplBaseVersion.id === snap.flushedTemplate.id;
                          const saveOpts = {
                            expectedUpdatedAt: hasMatchingBase
                              ? tplBaseVersion.updatedAt
                              : snap.serverSavedTemplate.updatedAt,
                            expectedBaseHash: hasMatchingBase
                              ? tplBaseVersion.baseHash
                              : computeNutritionTemplateConflictHash(snap.serverSavedTemplate),
                          };
                          const saveRes = await onSaveTemplate(snap.flushedTemplate, saveOpts);
                          if (saveRes && typeof saveRes === 'object' && saveRes.conflict) {
                            setSingleAssignConfirmModal(null);
                            setTplConflictModal({
                              pendingTemplate: snap.flushedTemplate,
                              latestTemplate: saveRes.latestTemplate,
                              errorMessage:
                                saveRes.error ||
                                'הטמפלייט עודכן על ידי משתמש אחר בזמן שערכת אותו.',
                              isDeleted:
                                saveRes.conflictCode === 'TEMPLATE_DELETED_CONFLICT',
                            });
                            return undefined;
                          }
                          if (saveRes && typeof saveRes === 'object' && saveRes.error) {
                            return saveRes;
                          }
                          const storedTpl =
                            (saveRes &&
                            typeof saveRes === 'object' &&
                            'template' in saveRes &&
                            saveRes.template
                              ? saveRes.template
                              : snap.flushedTemplate) as NutritionTemplate;
                          flushAndClearTemplateDrafts(storedTpl);
                          setEditableTemplate(JSON.parse(JSON.stringify(storedTpl)));
                          setTplBaseVersion({
                            id: storedTpl.id,
                            updatedAt: storedTpl.updatedAt,
                            baseHash: computeNutritionTemplateConflictHash(storedTpl),
                          });
                          const assignRes = await onAssignTemplateToTrainee(
                            snap.traineeId,
                            snap.dayType,
                            storedTpl,
                            {
                              applyTemplateTolerance: snap.applyTemplateTolerance,
                              enableSplitIfRest: snap.enableSplitIfRest,
                              markAsLibraryAssign: true,
                            }
                          );
                          if (assignRes && typeof assignRes === 'object' && assignRes.error) {
                            return assignRes;
                          }
                          setSingleAssignConfirmModal(null);
                          showToast(
                            `הטמפלייט "${storedTpl.name}" נשמר בספרייה ושויך למתאמן ${snap.traineeName}`
                          );
                          return undefined;
                        });
                      }}
                    >
                      שמור טמפלייט בספרייה ושייך למתאמן (מקושר)
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="light"
                    color="orange"
                    loading={isBusy('assign-tpl')}
                    onClick={() => {
                      const snap = singleAssignConfirmModal;
                      void runBusy('assign-tpl', async () => {
                        const assignRes = await onAssignTemplateToTrainee(
                          snap.traineeId,
                          snap.dayType,
                          snap.flushedTemplate,
                          {
                            applyTemplateTolerance: snap.applyTemplateTolerance,
                            enableSplitIfRest: snap.enableSplitIfRest,
                            markAsLibraryAssign: false,
                          }
                        );
                        if (assignRes && typeof assignRes === 'object' && assignRes.error) {
                          return assignRes;
                        }
                        setSingleAssignConfirmModal(null);
                        showToast(
                          `השינויים שויכו למתאמן ${snap.traineeName} כעותק חד-פעמי (תבנית הספרייה לא שונתה)`
                        );
                        return undefined;
                      });
                    }}
                  >
                    שייך כעותק חד-פעמי (ללא שמירה בספרייה)
                  </Button>
                </>
              ) : (
                <Button
                  size="xs"
                  color="orange"
                  loading={isBusy('assign-tpl')}
                  onClick={() => {
                    const snap = singleAssignConfirmModal;
                    void runBusy('assign-tpl', async () => {
                      const clearedTpl = flushAndClearTemplateDrafts(snap.flushedTemplate);
                      setEditableTemplate(clearedTpl);
                      const assignRes = await onAssignTemplateToTrainee(
                        snap.traineeId,
                        snap.dayType,
                        clearedTpl,
                        {
                          applyTemplateTolerance: snap.applyTemplateTolerance,
                          enableSplitIfRest: snap.enableSplitIfRest,
                          markAsLibraryAssign: true,
                        }
                      );
                      if (assignRes && typeof assignRes === 'object' && assignRes.error) {
                        return assignRes;
                      }
                      setSingleAssignConfirmModal(null);
                      showToast(`הטמפלייט "${clearedTpl.name}" שויך למתאמן ${snap.traineeName}`);
                      return undefined;
                    });
                  }}
                >
                  החלף תפריט קיים ושייך טמפלייט (מקושר)
                </Button>
              )}
              <Button
                size="xs"
                variant="subtle"
                disabled={isBusy('assign-tpl')}
                onClick={() => setSingleAssignConfirmModal(null)}
              >
                ביטול
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        opened={Boolean(splitInitModal)}
        onClose={() => {
          if (!isBusy('split-init')) setSplitInitModal(null);
        }}
        title="הפעלת תפריט נפרד ליום אימון וליום מנוחה"
        centered
        size="md"
        zIndex={345}
      >
        {splitInitModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>
              למתאמן <strong>{splitInitModal.traineeName}</strong> שמור ברקע תפריט
              יום מנוחה קודם ששונה מתפריט יום האימון הנוכחי. כיצד תרצה לפתוח את יום המנוחה?
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Button
                size="xs"
                color="lime"
                loading={isBusy('split-init')}
                onClick={() => {
                  const snap = splitInitModal;
                  if (!onUpdateAiNotesAndSplit) return;
                  void runBusy('split-init', async () => {
                    const res = await onUpdateAiNotesAndSplit(snap.traineeId, {
                      enableWorkoutRestSplit: true,
                      initializeRestFromWorkout: true,
                    });
                    if (res && typeof res === 'object' && res.error) return res;
                    if (
                      selectedTrainee?.id === snap.traineeId &&
                      editingDayType === 'workout'
                    ) {
                      setPlanBaseHash(
                        computeTraineePlanConflictHash(
                          selectedTrainee.workoutTemplate,
                          selectedTrainee.tolerancePercent,
                          true
                        )
                      );
                    }
                    setSplitInitModal(null);
                    showToast(
                      'פיצול אימון/מנוחה הופעל ותפריט המנוחה הועתק מיום האימון הנוכחי'
                    );
                    return undefined;
                  });
                }}
              >
                התחל מהעתק יום האימון הנוכחי (מומלץ)
              </Button>
              <Button
                size="xs"
                variant="light"
                color="orange"
                loading={isBusy('split-init')}
                onClick={() => {
                  const snap = splitInitModal;
                  if (!onUpdateAiNotesAndSplit) return;
                  void runBusy('split-init', async () => {
                    const res = await onUpdateAiNotesAndSplit(snap.traineeId, {
                      enableWorkoutRestSplit: true,
                      initializeRestFromWorkout: false,
                    });
                    if (res && typeof res === 'object' && res.error) return res;
                    if (selectedTrainee?.id === snap.traineeId) {
                      setPlanBaseHash(
                        computeTraineePlanConflictHash(
                          editingDayType === 'rest'
                            ? selectedTrainee.restTemplate
                            : selectedTrainee.workoutTemplate,
                          selectedTrainee.tolerancePercent,
                          true
                        )
                      );
                    }
                    setSplitInitModal(null);
                    showToast('פיצול אימון/מנוחה הופעל עם תפריט המנוחה השמור מהעבר');
                    return undefined;
                  });
                }}
              >
                שחזר תפריט מנוחה שמור מהעבר
              </Button>
              <Button
                size="xs"
                variant="subtle"
                disabled={isBusy('split-init')}
                onClick={() => setSplitInitModal(null)}
              >
                ביטול
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ImageLightbox
        images={coachChatLightboxImages}
        index={coachChatLightboxIdx}
        onIndexChange={setCoachChatLightboxIdx}
        onClose={() => {
          setCoachChatLightboxIdx(null);
          setCoachChatLightboxImages([]);
        }}
        zIndex={360}
        alt="תמונה מצ׳אט ארוחת מתאמן"
      />
    </div>
  );
}
