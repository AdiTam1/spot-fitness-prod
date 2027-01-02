export interface MacroTargets {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface MealTemplateSlot {
  id: string;
  name: string;
  timeHint?: string;
  targets: MacroTargets;
  recommendedOptions?: string[]; // אופציות ארוחה מומלצות של המאמן לארוחה זו
}

export type DayType = 'workout' | 'rest';

export interface NutritionTemplate {
  id: string;
  name: string;
  description: string;
  dayType: DayType;
  tolerancePercent: number;
  meals: MealTemplateSlot[];
  ownerCoachId?: string;
  sourceTemplateId?: string;
  customizedAfterAssign?: boolean;
  updatedAt?: string;
}

export interface FoodUnit {
  label: string;
  grams: number;
}

export type ScraperSourceId =
  | 'victory'
  | 'nizat'
  | 'tevabari'
  | 'fuder'
  | 'foodgroups'
  | 'sugat'
  | 'tara'
  | 'berman'
  | 'foodsdictionary'
  | 'foodik'
  | 'netogreen'
  | 'moh_gov';

export type FoodCatalogSourceId =
  | ScraperSourceId
  | 'shufersal'
  /** Local low-rate pull only (see scripts/scrape-foodiepedia.ts) — NOT in ISRAELI_SCRAPERS. */
  | 'foodiepedia'
  | 'openfoodfacts'
  | 'local'
  /** Found on the web by the AI from a reliable source (badge "AI"). */
  | 'ai_web'
  /** Estimated by the AI, no reliable source (badge "השערת AI"). */
  | 'ai_estimate'
  /** Published or corrected by a super admin (food_catalog_items.values_locked), see catalogReview.ts. */
  | 'spot_verified';

export interface SqlFoodCatalogStats {
  available: boolean;
  totalCount: number;
  bySource: Record<string, number>;
  semanticReady?: boolean;
  embeddedCount?: number;
  withBrandCount?: number;
  withBarcodeCount?: number;
  withPackageUnitCount?: number;
  withImageCount?: number;
  pendingImageCount?: number;
  failedImageCount?: number;
  completeItemsCount?: number;
}

export interface ScraperCheckpointSummary {
  sourceId: string;
  status: 'idle' | 'in_progress' | 'completed' | 'error';
  lastRunAt?: string | null;
  completedFullCycleAt?: string | null;
  lastInsertedCount?: number;
  lastUpdatedCount?: number;
  lastSkippedCount?: number;
  totalItemsInSource?: number;
  cycleCount?: number;
  runnerHost?: string | null;
  lastError?: string | null;
}

export type ScraperHealthStatus = 'healthy' | 'warning' | 'broken';

export interface ScraperHealthResult {
  id: ScraperSourceId;
  name: string;
  domain: string;
  category: string;
  mode: 'hybrid' | 'live' | 'sync';
  estimatedCatalogSize: string;
  description: string;
  targetUrl: string;
  status: ScraperHealthStatus;
  httpStatus: number;
  latencyMs: number;
  checkedAt: string;
  schemaValid: boolean;
  itemsExtracted: number;
  syncedCatalogCount: number;
  needsUpdate: boolean;
  sampleItem?: {
    name: string;
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    unitLabel?: string;
  };
  errorDiagnosis?: string;
}

export interface ScraperCheckHistoryEntry {
  checkedAt: string;
  trigger: 'auto' | 'manual' | 'cron';
  healthy: number;
  warning: number;
  broken: number;
}

export interface ScraperSuiteReport {
  lastCheckedAt: string | null;
  lastSyncedAt: string | null;
  nextAutoCheckAt: string | null;
  trigger: 'auto' | 'manual' | 'cron';
  totalHealthy: number;
  totalWarning: number;
  totalBroken: number;
  totalScrapedCatalogItems: number;
  results: ScraperHealthResult[];
  history: ScraperCheckHistoryEntry[];
  sqlCatalogStats?: SqlFoodCatalogStats;
  checkpoints?: ScraperCheckpointSummary[];
}

export type ScraperSkipReason =
  | 'http_error'
  | 'waf_blocked'
  | 'no_nutrition_block'
  | 'not_per_100g'
  | 'missing_macro_labels'
  | 'zero_calories_product'
  | 'invalid_macro_values'
  | 'image_sync_failed'
  | 'parse_error';

export interface ScraperSkippedSampleEntry {
  sampleKey: string;
  sourceSiteId: string;
  sourceSiteName: string;
  reason: ScraperSkipReason;
  reasonLabelHe: string;
  title: string;
  normalizedTitle: string;
  searchTerm?: string;
  productCode?: string;
  barcode?: string;
  brand?: string;
  categoryText?: string;
  packageText?: string;
  sourceUrl?: string;
  sourceImageUrl?: string;
  httpStatus?: number;
  subInfoText?: string;
  extractedMacros?: {
    calories?: number | null;
    protein?: number | null;
    carbs?: number | null;
    fat?: number | null;
  };
  rawNutritionRows?: Array<{ label: string; valueText: string }>;
  rawPageSnippet?: string;
  detailError?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  seenCount: number;
}

export interface IgnoredProductTitleRule {
  normalizedTitle: string;
  title: string;
  sourceSiteId?: string;
  reason?: string;
  addedAt: string;
}

export interface ScraperDiagnosticsState {
  updatedAt: string | null;
  lastSourceSiteId?: string;
  reasonCounts: Record<string, number>;
  ignoredSkippedCount: number;
  samples: ScraperSkippedSampleEntry[];
  ignoredTitles: IgnoredProductTitleRule[];
}

export interface FoodCatalogItem {
  id: string;
  name: string;
  brand?: string;
  category: string;
  barcode?: string;
  imageDataUrl?: string;
  sourceImageUrl?: string;
  sourceLastmod?: string;
  per100g: MacroTargets;
  units: FoodUnit[];
  isPopular?: boolean;
  pickCount?: number;
  source?: 'local' | 'moh' | 'openfoodfacts' | 'scraper' | 'custom';
  sourceSiteId?: FoodCatalogSourceId;
  sourceSiteName?: string;
  sourceUrl?: string;
  customScope?: CustomFoodScope;
  customFoodOwnerId?: string;
  updatedAt?: string;
  /** Set by barcode lookup when the source returned missing/invalid macros (shown with a warning, never persisted). */
  incomplete?: boolean;
  /** AI-resolved product: 'sourced' = values read from a reliable page, 'estimate' = AI guess. */
  aiOrigin?: 'sourced' | 'estimate';
  aiSourceUrls?: string[];
  aiNote?: string;
  /** True once a coach/admin or 3 different users confirmed an AI product (it then also lives in the catalog). */
  aiTrusted?: boolean;
  /** AI values that failed the plausibility checks: shown with a badge, not addable until an admin reviews them. */
  aiReview?: 'flagged';
  aiReviewReason?: string;
  /** A super admin set or confirmed these values (food_catalog_items.values_locked): trusted like a personal product. */
  adminVerified?: boolean;
}

export type CustomFoodScope =
  | 'trainee'
  | 'coach-private'
  | 'coach-trainees'
  | 'global';

export interface CustomFoodItem {
  id: string;
  name: string;
  brand?: string;
  category?: string;
  barcode?: string;
  imageDataUrl?: string;
  per100g: MacroTargets;
  units: FoodUnit[];
  inputMode?: 'per100g' | 'serving';
  defaultServingLabel?: string;
  defaultServingGrams?: number;
  scope: CustomFoodScope;
  ownerId: string;
  ownerRole: UserRole;
  ownerName?: string;
  traineeId?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Set when the product was created with "fix values" from a catalog/AI product: which row it corrects and the
   * values that row showed at that moment. Lets an admin apply the fix to the right row and see the difference.
   */
  fixedFrom?: CustomFoodFixSource;
}

export interface CustomFoodFixSource {
  catalogId: string;
  name: string;
  brand?: string;
  barcode?: string;
  sourceSiteId?: string;
  sourceSiteName?: string;
  per100g: MacroTargets;
  at: string;
}

export interface UserFoodHistoryItem extends FoodCatalogItem {
  foodKey: string;
  catalogId?: string;
  actionKind: 'picked' | 'barcode' | 'logged';
  useCount: number;
  lastUsedAt: string;
  lastUnitLabel?: string;
  lastGrams?: number;
}

export type FoodEntrySource =
  | 'ai-photo'
  | 'ai-text'
  | 'catalog'
  | 'barcode'
  | 'manual';

export type FoodComponentRole =
  | 'ingredient'
  | 'cooking-oil'
  | 'spice-group'
  | 'sauce';

export type FoodInputConfidence =
  | 'reported'
  | 'visual-estimate'
  | 'catalog';

/** Other serving state of the same portion. `gramsRatio` = weight in that state / weight in the current state (1 = same grams). */
export interface PrepAlternative {
  stateLabel: string;
  per100g: MacroTargets;
  gramsRatio: number;
}

/**
 * The reported weight may include a part that is not eaten (bones, peel, pit, shell). `edibleFraction` = eaten
 * share of that weight. While `included`, per100g/macros are for the weight AS WEIGHED (edible values x fraction);
 * the UI toggles it with one tap, grams stay as reported. Only offered when the user gave the grams.
 */
export interface InediblePartBasis {
  part: string;
  edibleFraction: number;
  included: boolean;
}

/**
 * A composition the AI could not settle (with skin / skinless, tuna drained / in oil, fat trimmed / not, with
 * the syrup / drained...). `per100g` is the OTHER option in the item's current serving state and weight basis;
 * the UI swaps with one tap, grams unchanged. One per item.
 */
export interface VariantAlternative {
  currentLabel: string;
  otherLabel: string;
  per100g: MacroTargets;
}

/**
 * A generic catalog match whose values differ from the AI's. The AI values stay the default; the user can switch
 * to the catalog's ("AI ומאגר") with one tap on the badge. Personal products and brand matches still apply the
 * catalog directly (no toggle). Only the set NOT shown is stored (`otherPer100g`): the shown one is the item's
 * per100g. While `applied`, the item shows the catalog values and `otherPer100g` holds the AI's; otherwise the
 * reverse. Always on the item's current serving state, composition and weight basis.
 */
export interface CatalogValueRef {
  id: string;
  name: string;
  otherPer100g: MacroTargets;
  applied: boolean;
}

export interface LoggedFoodItem {
  /** Set while mapping the model answer (`grams_defaulted`, `per100g_clamped`); moved to the grounding decision, never persisted. */
  aiQualityFlags?: string[];
  /** What the model says its per100g is based on when it was shown catalog references. Transient (grounding only). */
  aiValueBasis?: 'own' | 'catalog' | 'blend' | 'label';
  /** The reference code (R1..) the model relied on. Transient. */
  aiRefId?: string;
  id: string;
  name: string;
  unitLabel: string;
  quantity: number;
  grams: number;
  macros: MacroTargets;
  per100g?: MacroTargets;
  itemTime?: string; // שעה ייעודית למנה/פריט בתוך הארוחה (HH:MM)
  source: FoodEntrySource;
  aiEngine?: string;
  isAiFallback?: boolean;
  fallbackReason?: string;
  fromUserText?: boolean;
  matchedCatalogId?: string;
  visualReason?: string;
  /** רכיבים פנימיים (רמה 3: ארוחה <- מנה <- מרכיבים). נסכמים תמיד למנה */
  components?: LoggedFoodItem[];
  componentRole?: FoodComponentRole;
  spiceDetails?: string[];
  inputConfidence?: FoodInputConfidence;
  /** Serving state this item's grams/per100g refer to, e.g. 'מבושל' / 'גולמי' / 'אפוי' / 'מטוגן'. */
  prepState?: string;
  /** The same portion in the other state, offered when the state could not be told (UI button swaps). */
  prepAlternative?: PrepAlternative;
  /** Weight that includes bones/peel/pit... and the one-tap toggle to the edible-only weight. */
  inedible?: InediblePartBasis;
  /** Composition alternative (skin / drained / fat trimmed) and its one-tap swap. */
  variantAlternative?: VariantAlternative;
  /** Generic catalog values offered next to the AI's (see CatalogValueRef). */
  catalogRef?: CatalogValueRef;
  sourcePresetId?: string;
  recipeYieldGrams?: number;
  /**
   * A plate from a home pot: cooked grams per raw gram of the pot's ingredients (cooked pot / raw pot). The plate's
   * components are RAW-relative amounts, so the plate weight is (pot ingredients × this) + any other component.
   * Set by `computeYieldPortionDish`; without it a re-sum would show the raw weight as the plate weight.
   */
  potCookedPerRawGram?: number;
  /** A component of a pot plate that is a share of the pot's raw ingredients (vs. something added on the plate). */
  potIngredient?: boolean;
  /** חיווי זמני לעריכת מאמן שטרם נצפתה ע"י המתאמן עצמו */
  coachBadge?: 'new' | 'edited';
  coachPrevSummary?: string;
  coachEditedAt?: string;
  coachEditedBy?: string;
}

export type PhotoAngleKind =
  | 'unset'
  | 'label'
  | 'top-down'
  | 'side-45'
  | 'other';

export interface SubmittedMealPhotoMeta {
  hash: string;
  angle: PhotoAngleKind;
  labelProductName?: string;
}

export interface AiClarificationQuestion {
  id: string;
  photoIndex: number;
  photoHash?: string;
  extractedTableSummary: string;
  questionText: string;
  suggestedOptions: string[];
  allowCustomOther?: boolean;
  defaultGramsHint?: number;
  per100gEstimate?: MacroTargets;
  perServingEstimate?: MacroTargets;
  servingGramsHint?: number;
}

export interface AiClarificationAnswer {
  questionId: string;
  selectedOption: string;
  isCustomOther?: boolean;
  customProductName?: string;
  gramsOrPortionText?: string;
  answeredAt: string;
}

export interface AiFailedDraftSnapshot {
  traineeId: string;
  date: string;
  mealSlotId: string;
  mode: 'photo' | 'text' | 'adjust';
  photos?: {
    dataUrl: string;
    angle: PhotoAngleKind;
    labelProductName?: string;
  }[];
  textPrompt?: string;
  adjustmentPrompt?: string;
  selectedTargetIds?: string[];
  activeChipLabels?: string[];
  chipQuantities?: Record<string, AiChipQuantityEntry>;
  contextParams?: AiContextParams;
  includePreviousMealPhotos?: boolean;
  errorMsg?: string;
  failedAt: string;
}

export type MealHistoryEventKind =
  | 'ai_analyze'
  | 'ai_adjust'
  | 'ai_clarify'
  | 'ai_failed'
  | 'manual_add'
  | 'manual_edit'
  | 'manual_remove'
  | 'coach_edit'
  | 'coach_ai'
  | 'coach_feedback'
  | 'restore_deleted'
  | 'rollback_snapshot'
  | 'conflict_override'
  | 'conflict_discard'
  /** photos / description changed without a food change (written by the server) */
  | 'details_edit'
  /** the version before the first recorded change of a meal that had none (written by the server) */
  | 'baseline';

export interface MealHistoryItemChange {
  itemId: string;
  name: string;
  changeKind: 'added' | 'updated' | 'removed';
  summary: string;
  prevSummary?: string;
  removedItem?: LoggedFoodItem;
  /**
   * The item left the top level because it was grouped into this dish (it is now one of its components), so it was
   * not deleted: no `removedItem`, no "deleted by coach" notice, nothing to restore. `changeKind` stays 'removed'.
   */
  movedIntoItemId?: string;
  movedIntoName?: string;
  /** 'added': the item was a component of this dish and was taken out of it (ungroup / "הוצא מהמנה"), not a new food. */
  movedOutOfItemId?: string;
  movedOutOfName?: string;
  /** 'removed': the dish was split into its components (they are now top-level items); nothing to restore. */
  ungrouped?: boolean;
}

/** The AI's own free-text explanation of one scan: its summary and why it chose each item (visualReason). */
export interface AiScanExplanation {
  summary?: string;
  reasons?: { name: string; text: string }[];
}

export interface MealHistoryAiDetail {
  jobId?: string;
  /** Shown on the meal page in a closable panel (once automatically after the scan, and from the AI notification). */
  explanation?: AiScanExplanation;
  /** Lite history only: this scan has an explanation (load the meal's full history to read it). */
  hasExplanation?: boolean;
  mode: 'photo' | 'text' | 'adjust' | 'clarify';
  prompt?: string;
  chips?: string[];
  chipQuantities?: Record<string, AiChipQuantityEntry>;
  photos?: SubmittedMealPhotoMeta[];
  clarificationQuestions?: AiClarificationQuestion[];
  clarificationAnswers?: AiClarificationAnswer[];
  adjustmentPrompt?: string;
  selectedTargetIds?: string[];
  engine?: string;
  isFallback?: boolean;
  errorMsg?: string;
  errorStage?: 'client' | 'validation' | 'vision_api' | 'parser' | 'db_save';
  retryDraftPayload?: AiFailedDraftSnapshot;
}

export interface MealHistoryEntry {
  id: string;
  timestamp: string;
  timeLabel: string;
  kind: MealHistoryEventKind;
  actorId: string;
  actorName: string;
  actorRole: UserRole;
  summary: string;
  deltaCalories?: number;
  deltaProtein?: number;
  deltaCarbs?: number;
  deltaFat?: number;
  totalCaloriesAfter?: number;
  itemChanges?: MealHistoryItemChange[];
  aiDetail?: MealHistoryAiDetail;
  itemsSnapshot?: LoggedFoodItem[];
  /** A lite copy from the windowed sync: snapshot / details left out (see mealHistoryLite.ts). Never stored. */
  lite?: boolean;
  mealTimeSnapshot?: string;
  /** Photos of this version: keys of the meal's `photoStore`, in order. [] = none; undefined = not recorded (old event). */
  photosSnapshot?: string[];
  /** Description of this version. '' = none; undefined = not recorded (old event). */
  photoNoteSnapshot?: string;
  /**
   * Which install wrote the event (a random id kept in the browser's localStorage; 'agent' for MCP writes).
   * Lets a save from one device detect an edit made on the same user's OTHER device after it last synced.
   */
  deviceId?: string;
}

export interface CoachDeletedItemNotice {
  id: string;
  item: LoggedFoodItem;
  coachName: string;
  deletedAt: string;
  historyEventId: string;
}

export interface CoachMealEditState {
  unreadBanner: boolean;
  unreadBadges: boolean;
  lastCoachName: string;
  lastCoachId?: string;
  lastEditedAt: string;
  summaryText: string;
  /** When the trainee last saw the coach's removals; pending removals deleted before it no longer count as unseen. */
  removedSeenAt?: string;
}

export type MealChatTargetKind = 'logged_meal' | 'saved_preset';

export interface MealChatQuotedTarget {
  itemId: string;
  componentId?: string;
  name: string;
  parentDishName?: string;
  grams?: number;
  calories?: number;
  unitLabel?: string;
}

export interface MealChatMessageReply {
  messageId: string;
  senderName: string;
  senderRole: UserRole;
  previewText: string;
}

export interface MealChatMessage {
  id: string;
  clientMessageId?: string;
  senderId: string;
  senderName: string;
  senderRole: UserRole;
  text: string;
  photoUrls?: string[];
  quotedTargets?: MealChatQuotedTarget[];
  replyToMessage?: MealChatMessageReply;
  createdAt: string;
  editedAt?: string;
  deleted?: boolean;
  promotedOptionText?: string;
  legacySource?: 'coach_feedback' | 'coach_question' | 'coach_question_reply';
}

export interface MealChatReadState {
  traineeLastReadAt?: string;
  coachLastReadAt?: string;
  lastCoachReaderName?: string;
  lastCoachReaderId?: string;
}

export interface MealChatSummary {
  count: number;
  unreadForCoach: number;
  unreadForTrainee: number;
  lastMessageId?: string;
  lastSenderRole?: UserRole;
  lastSenderName?: string;
  lastPreview?: string;
  lastAt?: string;
}

export interface OlderUnreadChatAlert {
  date: string;
  mealSlotId: string;
  mealSlotName: string;
  unreadCount: number;
  lastSenderName: string;
  lastPreview: string;
  lastAt: string;
  lastMessageId?: string;
}

export interface LoggedMealEntry {
  /** Set by the windowed sync when `history` is the lite copy (see mealHistoryLite.ts). Never stored. */
  historyLite?: boolean;
  mealSlotId: string;
  items: LoggedFoodItem[];
  aiSuggestedExtras?: LoggedFoodItem[];
  mealTime?: string; // שעה מותאמת אישית לבחירת המשתמש (HH:MM)
  photoDataUrl?: string;
  photoDataUrls?: string[];
  photoMetas?: SubmittedMealPhotoMeta[];
  /** מילון תמונות ממופה לפי Hash למניעת שכפול Base64 בהיסטוריית הארוחה */
  photoStore?: Record<string, string>;
  photoNote?: string;
  coachFeedback?: string;
  coachFeedbackAuthor?: string;
  coachFeedbackAt?: string;
  coachEditState?: CoachMealEditState;
  pendingCoachDeletedItems?: CoachDeletedItemNotice[];
  history?: MealHistoryEntry[];
  chat?: MealChatMessage[];
  chatReadState?: MealChatReadState;
  /** Lightweight summary attached by roster list projection; omitted in full profile payloads. */
  chatSummary?: MealChatSummary;
  updatedAt: string;
}

export interface WorkoutTypeCatalogEntry {
  id: string;
  label: string;
}

export interface DailyWorkoutLog {
  completed: boolean;
  workoutType?: string; // label snapshot at write time (always kept, old readers use it)
  /** Stable id of the type in the trainee's workoutTypeCatalog; set by the server only (see docs/specs/WORKOUT_TYPE_IDS_PLAN.md). */
  workoutTypeId?: string;
  durationMinutes?: number;
  note?: string;
}

export type CardioIntensity = 'slow-walk' | 'fast-walk' | 'slow-run' | 'fast-run';

/** A single walk/run entry inside a day (see src/lib/cardio.ts for limits and helpers). */
export interface CardioSession {
  id: string;
  intensity: CardioIntensity;
  durationMinutes: number;
  distanceKm?: number; // optional, entered by hand
}

export interface DailyCardioLog {
  /** Derived server-side: true when at least one session (or a legacy entry) exists. */
  completed: boolean;
  /** Derived summary kept for older readers: 'run' if any session is a run. */
  mode?: 'walk' | 'run';
  /** Legacy single-entry label (pre-sessions logs only). */
  label?: string;
  /** Derived: total minutes across sessions (or the legacy single entry). */
  durationMinutes?: number;
  sessions?: CardioSession[];
}

export type StepsSyncSource =
  | 'health-connect'
  | 'play-services-local'
  | 'device-sensor'
  | 'manual';

export type StepsOverrideMode = 'fixed' | 'atLeast' | 'add';

/**
 * A coach's adjustment of one day's step count (see src/lib/stepsOverride.ts).
 * - fixed: the day shows `value`, device readings are stored but ignored for display
 * - atLeast: max(value, device reading)
 * - add: value + device reading
 */
export interface StepsOverride {
  mode: StepsOverrideMode;
  value: number;
  setAt: string;
  setBy?: string;
}

export interface TraineeActivityTargets {
  weeklyWorkoutsTarget: number; // מינימום אימונים בשבוע
  workoutTypes: string[]; // סוגי אימונים שהמאמן הגדיר למתאמן (תוויות; תמיד נגזר מהקטלוג כשיש קטלוג)
  /** Labels with stable ids, owned by the server. Optional: absent for all legacy trainees. */
  workoutTypeCatalog?: WorkoutTypeCatalogEntry[];
  weeklyCardioTarget: number; // מינימום הליכות / ריצות בשבוע
  cardioMode: 'walk' | 'run' | 'both';
  cardioTargetMinutes: number; // ברירת מחדל למשך פעילות אחת (דקות) בטופס ההזנה
  weeklyCardioMinutesTarget?: number; // יעד דקות הליכה/ריצה בשבוע (ברירת מחדל: weeklyCardioTarget × cardioTargetMinutes)
  dailySleepTargetHours: number; // יעד שעות שינה בלילה
  dailyStepsTarget?: number; // יעד צעדים יומי (ברירת מחדל: 8000)
}

export interface DailyLog {
  date: string; // YYYY-MM-DD
  dayType: DayType;
  isObservationDay?: boolean;
  waterCups: number;
  waterGoal: number;
  weightKg?: number;
  sleepHours?: number;
  /** EFFECTIVE steps for the day (device reading combined with a coach override). Every reader uses this. */
  steps?: number;
  /** 'manual' while a coach override is active, otherwise the device source of `deviceSteps`. */
  stepsSource?: StepsSyncSource;
  stepsSyncedAt?: string;
  /** Latest raw device reading for the day (never overwritten by a coach). */
  deviceSteps?: number;
  deviceStepsSource?: Exclude<StepsSyncSource, 'manual'>;
  deviceStepsSyncedAt?: string;
  /** Coach adjustment; only non-trainee roles can set or clear it (server-enforced). */
  stepsOverride?: StepsOverride;
  workoutLog?: DailyWorkoutLog;
  cardioLog?: DailyCardioLog;
  meals: Record<string, LoggedMealEntry>;
}

export type UserRole = 'admin' | 'coach' | 'trainee';
export type AccountStatus = 'active' | 'pending' | 'paused';
export type AuthRejectionCode =
  | 'UNAUTHENTICATED'
  | 'SESSION_REVOKED'
  | 'ACCOUNT_BLOCKED'
  | 'ANDROID_VERSION_BLOCKED';

export interface AppReleasePolicy {
  androidBlockedUpToVersionCode: number; // חסימה מלאה באנדרואיד כאשר versionCode <= ערך זה (0 = ללא חסימה)
  androidLatestVersionCode?: number;
  androidLatestVersionName?: string;
  androidApkDownloadUrl?: string;
  androidApkSizeBytes?: number;
  androidReleaseNotes?: string;
  updatedAt?: string;
}

export interface UserClientVersionInfo {
  platform: string; // 'android-apk' | 'pwa-ios' | 'pwa-android' | 'web' | 'unknown'
  appVersionCode?: number | null;
  appVersionName?: string | null;
  webBuildId?: string | null;
  updatedAt: string;
}

export type AppUpdatePushAudience =
  | 'all'
  | 'trainees'
  | 'coaches'
  | 'android-outdated'
  | 'web-outdated'
  | 'single-user';

export interface AppUpdatePushHistoryEntry {
  id: string;
  title: string;
  body: string;
  audience: AppUpdatePushAudience;
  targetUserId?: string;
  targetVersionName?: string;
  targetVersionCode?: number;
  sentUsers: number;
  sentDevices: number;
  failedDevices: number;
  sentByName: string;
  sentAt: string;
}

export interface BodyMeasurementEntry {
  date: string;
  chestCm?: number;
  waistNavelCm?: number;
  armCm?: number;
  thighCm?: number;
  weightKg?: number;
}

export interface WeeklyCheckInEntry {
  id: string;
  date: string;
  weightKg: number;
  energyLevel: number; // 1..5
  hungerLevel: number; // 1..5
  sleepQuality: number; // 1..5
  note?: string;
}

export interface AiMealSuggestionOption {
  id: string;
  title: string;
  whyItFits: string;
  items: LoggedFoodItem[];
  totals: MacroTargets;
  aiEngine?: string;
  isAiFallback?: boolean;
  fallbackReason?: string;
}

export interface TraineeOnboardingData {
  completed: boolean;
  measurementsCompleted: boolean;
  goal?: string;
  age?: number;
  birthDate?: string; // YYYY-MM-DD — משמש לחישוב גיל אוטומטי בכל שנה
  gender?: 'male' | 'female';
  heightCm?: number;
  activityLevel?: string;
  activityLevelNote?: string;
  strengthWorkoutsPerWeek?: string;
  strengthWorkoutsNote?: string;
  walkingSessionsPerWeek?: string;
  walkingSessionsNote?: string;
  sleepHours?: string;
  sleepHoursNote?: string;
  dietaryPreferences: string[];
  dietaryPreferencesNote?: string;
  favoriteMustHaveFoods: string[];
  favoriteMustHaveFoodsNote?: string;
  dislikedOrAllergies: string[];
  dislikedOrAllergiesNote?: string;
  eatingChallenges: string[];
  scheduleAndNotes?: string;
  estimatedBmr?: number;
  estimatedTdee?: number;
  completedAt?: string;
}

export interface CoachOnboardingData {
  completed: boolean;
  title?: string;
  specialties: string[];
  specialtiesNote?: string;
  welcomeMessage?: string;
  defaultObservationDays: number;
  defaultCountObservationInStats: boolean;
  defaultTolerancePercent: number;
  defaultWaterGoal: number;
  /** New trainees start with the past limited to defaultActivePastDays days. Off = open past. */
  defaultLimitPast?: boolean;
  defaultActivePastDays?: number;
  defaultActiveFutureDays?: number;
  defaultRestrictNonObsOnObsDays?: boolean;
  defaultFavoriteFoodIds?: string[];
  completedAt?: string;
}

export interface CoachProfile {
  id: string;
  email: string;
  password?: string;
  name: string;
  avatar: string;
  phone: string;
  inviteCode: string;
  status: 'active' | 'paused';
  sessionVersion?: number;
  lastSeenAt?: string;
  lastClientInfo?: UserClientVersionInfo;
  onboarding?: CoachOnboardingData;
  createdAt?: string;
}

export interface CoachDirectoryItem {
  id: string;
  name: string;
  isSuperAdmin?: boolean;
}

export type QuickChipCategory =
  | 'oil'
  | 'sauce'
  | 'prep'
  | 'portion'
  | 'drink'
  | 'source'
  | 'tool-hint';

export type QuickChipDropdownKind = 'oil' | 'sauce' | 'portion';

export interface QuickContextChip {
  id: string;
  label: string;
  category: QuickChipCategory;
  scope: 'user' | 'group' | 'coach' | 'global';
  groupId?: string;
  createdBy?: string;
  lastUsedAt?: string;
  useCount?: number;
  dropdownKind?: QuickChipDropdownKind;
  priorityOrder?: number;
}

export type ReferenceObjectKind =
  | 'credit-card'
  | 'coin-10'
  | 'coin-5'
  | 'cutlery'
  | 'none';

export type ServingToolKind = 'plate' | 'bowl' | 'box' | 'cup' | 'spoon' | 'custom';

/** Seen from above. Square = rect. */
export type ServingToolShape = 'round' | 'oval' | 'rect';

export interface TraineeServingTool {
  id: string;
  name: string;
  kind: ServingToolKind;
  /** Missing on tools saved before 2027-01: then the shape is unknown, not round. */
  shape?: ServingToolShape;
  /** Diameter of a round tool; the LENGTH (long side / long axis) of a rectangular or oval one. */
  diameterCm?: number;
  /** Rectangular and oval tools only: the short side / short axis. */
  widthCm?: number;
  depthCm?: number;
  volumeMl?: number;
  /** @deprecated No longer asked, shown or used (2027-01): it depends on the food. Stored values are kept. */
  defaultFoodGrams?: number;
  /** The tool itself, empty. */
  emptyWeightGrams?: number;
  notes?: string;
  measuredByAi?: boolean;
  referenceObject?: ReferenceObjectKind;
  confidenceNote?: string;
  updatedAt?: string;
}

export interface TraineeCustomUnit {
  id: string;
  unitName: string;
  foodNameKeyword?: string;
  grams: number;
  servingToolId?: string;
  notes?: string;
  updatedAt?: string;
}

export interface AiChipQuantityEntry {
  amount: number;
  unit: 'tbsp' | 'tsp' | 'g' | 'ml';
}

export interface AiContextParams {
  servingToolId?: string;
  servingToolLabel?: string;
  servingToolKind?: ServingToolKind;
  servingToolShape?: ServingToolShape;
  servingToolDiameterCm?: number;
  servingToolWidthCm?: number;
  servingToolDepthCm?: number;
  servingToolVolumeMl?: number;
  servingToolEmptyWeightGrams?: number;
  /** Do the weights the user gave include the serving tool? Asked, never guessed (servingToolContext.ts). */
  reportedWeightBasis?: 'food-only' | 'with-tool';
  saucesAndOils?: string;
  portionOrGrams?: string;
  netFoodWeightGrams?: number;
  prepState?: string;
  drinksAndSides?: string;
  mealSource?: 'home' | 'restaurant' | 'packaged' | '';
  activeChipLabels?: string[];
  chipQuantities?: Record<string, AiChipQuantityEntry>;
  imageAngles?: ('top-down' | 'side-45' | 'label' | 'other')[];
  imageLabelProducts?: (string | undefined)[];
  includePreviousMealPhotos?: boolean;
  customUnits?: TraineeCustomUnit[];
  strictUserList?: boolean;
  /**
   * AI correction only (`adjust-meal`): the subset of the request's images that the user added WITH this correction.
   * The other images are the meal's original photos, sent as context. Lets the model tell new evidence from old.
   */
  correctionPhotoUrls?: string[];
  /** AI correction only: photos already on the meal that the user ticked ("look at these"). */
  focusPhotoUrls?: string[];
}

export interface SavedMealCoachQuestion {
  id: string;
  question: string;
  askedAt: string;
  reply?: string;
  repliedAt?: string;
  repliedBy?: string;
  status: 'pending' | 'answered';
  recommendedPromoted?: boolean;
}

export interface SavedMealPreset {
  id: string;
  title: string;
  mealSlotId?: string;
  presetKind?: 'dish' | 'meal';
  recipeYieldGrams?: number;
  items: LoggedFoodItem[];
  totalCalories: number;
  totalProtein: number;
  totalCarbs: number;
  totalFat: number;
  photoDataUrls?: string[];
  photoDataUrl?: string;
  contextSummary?: string;
  contextParams?: AiContextParams;
  aiEngine?: string;
  isAiFallback?: boolean;
  fallbackReason?: string;
  isFavorite: boolean;
  isPinned: boolean;
  useCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
  coachQuestion?: SavedMealCoachQuestion;
  chat?: MealChatMessage[];
  chatReadState?: MealChatReadState;
  /** Lightweight summary attached by roster list projection; omitted in full profile payloads. */
  chatSummary?: MealChatSummary;
}

export type MealCardShortcutId =
  | 'ai-recommend'
  | 'saved-meals'
  | 'ai-photo'
  | 'ai-text'
  | 'barcode'
  | 'favorites';

export interface TraineeActiveDateRange {
  /** The coach limited logging to the last `pastDays` days. Off (absent) = the past is open, back to `startDate` if set. */
  limitPast?: boolean;
  pastDays?: number; // number of days back, applied only when limitPast is true
  futureDays?: number; // כמה ימים קדימה מהיום (ברירת מחדל: 0)
  startDate?: string; // אופציונלי YYYY-MM-DD
  endDate?: string; // אופציונלי YYYY-MM-DD
}

export type TraineeMetricScheduleMode = 'hidden' | 'interval' | 'weekdays';

export interface TraineeMetricSchedule {
  mode: TraineeMetricScheduleMode;
  everyDays?: number; // במצב 'interval': כל כמה ימים נפתח (1 = כל יום, 7 = כל שבוע וכו')
  startDate?: string; // במצב 'interval': תאריך התחלה/עוגן (YYYY-MM-DD)
  weekdays?: number[]; // במצב 'weekdays': ימים בשבוע 0=א'..6=ש'
}

export interface TraineeMetricsScheduleConfig {
  weeklyCheckIn?: TraineeMetricSchedule;
  weight?: TraineeMetricSchedule;
  measurements?: TraineeMetricSchedule;
}

export interface PendingAiMealJob {
  id: string;
  targetTraineeId: string;
  date: string;
  mealSlotId: string;
  mealSlotName: string;
  mode: 'photo' | 'text' | 'adjust';
  replaceMealItems?: boolean;
  summaryHint?: string;
  photoDataUrls?: string[];
  photoMetas?: SubmittedMealPhotoMeta[];
  status: 'processing' | 'awaiting_clarification' | 'completed' | 'failed';
  startedAt: string;
  lastHeartbeatAt?: string;
  stageText?: string;
  completedAt?: string;
  engine?: string;
  isAiFallback?: boolean;
  fallbackReason?: string;
  itemsCount?: number;
  errorMsg?: string;
  errorStage?: 'client' | 'validation' | 'vision_api' | 'parser' | 'db_save';
  clarificationQuestions?: AiClarificationQuestion[];
  clarificationToken?: string;
  retryPayload?: AiFailedDraftSnapshot;
  autoSyncedToLog?: boolean;
  acknowledged?: boolean;
}

export interface TraineeCoachMealAlert {
  id: string;
  coachId?: string;
  coachName: string;
  date: string;
  mealSlotId: string;
  mealSlotName: string;
  summaryText: string;
  editedAt: string;
  shownOnJournalVisit?: boolean;
  dismissed?: boolean;
}

export interface AiTraceStepItem {
  stage: string;
  status: 'ok' | 'info' | 'warn' | 'error';
  timestamp: string;
  summary: string;
  details?: unknown;
}

export interface AiSentPromptPartSummary {
  index: number;
  kind:
    | 'system'
    | 'user_text'
    | 'context'
    | 'profile'
    | 'timeline'
    | 'custom_catalog'
    | 'adjust_base'
    | 'image_label'
    | 'image'
    | 'audio'
    | 'clarify'
    | 'other';
  label: string;
  charCount: number;
  text?: string;
  truncated?: boolean;
  imageMeta?: {
    mimeType: string;
    kb: number;
    hash?: string;
    angle?: string;
    angleLabel?: string;
  };
  audioMeta?: {
    mimeType: string;
    kb: number;
  };
}

export interface AiGeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  thoughtsTokenCount?: number;
  /** Prompt tokens served from Gemini's implicit/explicit cache (cheaper). */
  cachedContentTokenCount?: number;
}

export interface AiGeminiAttemptRecord {
  model: string;
  attemptIdx: number;
  configMode: string;
  durationMs: number;
  status: 'ok' | 'error' | 'aborted';
  errorKind?: string;
  errorMessage?: string;
  finishReason?: string;
  usageMetadata?: AiGeminiUsageMetadata;
  rawSnippet?: string;
}

export type AiGroundingSource =
  | 'gemini'
  | 'custom_catalog'
  | 'local_catalog'
  | 'sql_lexical'
  | 'sql_semantic_rrf'
  | 'water_lock'
  | 'sanity_clamp'
  | 'deterministic_fallback';

export interface AiGroundingDecisionRecord {
  path: string;
  itemName: string;
  parentName?: string;
  grams: number;
  source: AiGroundingSource;
  geminiPer100g?: MacroTargets;
  finalPer100g: MacroTargets;
  matchedCatalogId?: string;
  matchedCatalogName?: string;
  matchScore?: number;
  calorieDeltaPer100g: number;
  isAnomalousDrift?: boolean;
  reason?: string;
  /** Why a catalog match replaced the model's values (custom / agrees_with_model / brand_match / corroborated). */
  acceptReason?: string;
  /** A catalog match existed but disagreed with the model and no independent row corroborated it: model values kept. */
  needsReview?: boolean;
  rejectedCatalog?: { id: string; name: string; per100g: MacroTargets; sourceKey: string };
  /** Catalog rows excluded because their own macros are impossible / energy-inconsistent. */
  suspectCatalogSkipped?: number;
  /** Catalog rows excluded because an admin blocked them. */
  blockedCatalogSkipped?: number;
  /** Problems inside the model's own answer: `macros_vs_per100g`, `model_invalid_range`, `model_macro_sum_over_115`, `model_energy_mismatch`. */
  modelConsistencyIssues?: string[];
  /** The matched row is a personal product whose own macros are impossible / energy-inconsistent. */
  matchedCustomSuspect?: boolean;
  /** The model chose its own estimate / a blend while references were shown, so catalog replacement was skipped. */
  modelValueBasis?: 'own' | 'catalog' | 'blend' | 'label';
  modelRefId?: string;
  catalogOverrideSkipped?: boolean;
}

export interface AiTraceForensics {
  totalPromptChars?: number;
  sentPromptParts?: AiSentPromptPartSummary[];
  requestInputs?: Record<string, unknown>;
  geminiAttempts?: AiGeminiAttemptRecord[];
  finishReason?: string;
  safetyRatings?: unknown[];
  usageMetadata?: AiGeminiUsageMetadata;
  rawGeminiResponseText?: string;
  rawGeminiResponseTruncated?: boolean;
  rawGeminiParsedJson?: unknown;
  rawMappedItems?: LoggedFoodItem[];
  groundingDecisions?: AiGroundingDecisionRecord[];
  sanityAdjustments?: string[];
  finalResponseSnapshot?: Record<string, unknown>;
  anomalyCount?: number;
  hasAnomalies?: boolean;
}

export interface AiConversationTraceRecord {
  id: string;
  createdAt: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  mealSlotId?: string;
  mealSlotName?: string;
  mealDate?: string;
  mode: string;
  queueType: 'history' | 'crashed';
  isSaved: boolean;
  reviewStatus?: 'new' | 'resolved';
  crashStage?: 'client' | 'validation' | 'vision_api' | 'parser' | 'db_save' | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  durationMs?: number;
  model?: string;
  imageCount?: number;
  totalImageKB?: number;
  isSandboxReplay?: boolean;
  promptText?: string;
  activeChips?: string[];
  clarificationQuestions?: AiClarificationQuestion[];
  clarificationAnswers?: AiClarificationAnswer[];
  parsedItems?: LoggedFoodItem[];
  stepsTimeline: AiTraceStepItem[];
  rawResponseSummary?: string;
  hasAnomalies?: boolean;
  anomalyCount?: number;
  forensics?: AiTraceForensics;
  thumbnails?: {
    hash: string;
    angle: PhotoAngleKind;
    labelProductName?: string;
    dataUrl: string;
  }[];
}

export interface TraineeGroup {
  id: string;
  name: string;
  color: string;
  ownerCoachId: string;
  customQuickChips?: QuickContextChip[];
}

export interface TraineeFcmTokenEntry {
  token: string;
  platform: 'android';
  updatedAt: string;
  deviceLabel?: string;
}

export interface TraineeWebPushSubscriptionEntry {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  platform: 'ios-pwa' | 'web';
  updatedAt: string;
  deviceLabel?: string;
  isDeclarativeCapable?: boolean;
}

export interface TraineePushPreferences {
  aiMealReady: boolean;
  coachMessages: boolean;
  coachMealChanges?: boolean;
}

export interface TraineePushHistoryEntry {
  id: string;
  title: string;
  body: string;
  sentAt: string;
  sentByCoachName?: string;
  targetScreen?: 'meal' | 'journal' | 'saved-meals' | 'metrics' | 'profile' | 'app-update';
  targetMealSlotId?: string;
  targetDayType?: DayType;
  targetDate?: string;
  presetId?: string;
  focusChat?: boolean;
  readAt?: string;
  sourceChatKey?: string;
  sourceAlertId?: string;
  /** Written to the inbox only: the trainee had no push target or turned these pushes off. */
  inboxOnly?: boolean;
}

export type CoachAlertEventKey = 'meals' | 'weight' | 'workouts' | 'water';

export interface CoachAlertEventsConfig {
  meals: boolean;
  weight: boolean;
  workouts: boolean;
  water: boolean;
}

export interface CoachPushSubscriptionSettings {
  coachId: string;
  enabled: boolean;
  /** Defaults to true when undefined; disables chat push notifications globally for this coach. */
  chatAlertsEnabled?: boolean;
  /** Trainee IDs whose chat push notifications this coach specifically muted (default empty = all unmuted). */
  mutedChatTraineeIds?: string[];
  traineeIds: string[];
  groupIds: string[];
  events: CoachAlertEventsConfig;
  webPushSubscriptions: TraineeWebPushSubscriptionEntry[];
  fcmTokens?: TraineeFcmTokenEntry[];
  updatedAt: string;
}

export interface TraineeProfile {
  id: string;
  email: string;
  password?: string;
  status: AccountStatus;
  name: string;
  avatar: string;
  phone: string;
  goal: string;
  currentWeight: number;
  targetWeight: number;
  tolerancePercent: number;
  primaryCoachId: string;
  sharedCoachIds: string[];
  groupId?: string;
  workoutTemplate: NutritionTemplate;
  restTemplate: NutritionTemplate;
  favoriteFoodIds: string[];
  weightHistory: { date: string; weight: number }[];
  measurementsHistory?: BodyMeasurementEntry[];
  onboarding?: TraineeOnboardingData;
  activityTargets?: TraineeActivityTargets;
  enableWorkoutRestSplit?: boolean; // ברירת מחדל false - נפתח למתאמן רק אם המאמן הפעיל זאת
  coachAiNotes?: string; // הערות והנחיות מאמן שמוזרקות לפרומפט ה-AI
  aiLearnedPreferences?: string[]; // זיכרון העדפות נלמד מתגובות המתאמן להצעות AI
  showLearnedPreferencesInRecommendations?: boolean; // ברירת מחדל false - מוצג ב"מה לאכול?" רק אם המאמן הפעיל זאת
  weeklyCheckIns?: WeeklyCheckInEntry[];
  observationDates?: string[]; // תאריכי ימי תשקיף (YYYY-MM-DD)
  blockedDates?: string[]; // תאריכי ימים חסומים להזנה לחלוטין (YYYY-MM-DD)
  restrictToObservationDaysWhenTodayIsObservation?: boolean; // אם היום יום תשקיף בארץ, ננעל את הניווט אצל המתאמן לימי תשקיף בלבד
  countObservationInStats?: boolean; // בחירת מאמן בקליק אם ימי תשקיף נספרים בחישוב היעדים או לא
  activeDateRange?: TraineeActiveDateRange; // חלון התאריכים הפעילים לניווט המתאמן (מוגדר כברירת מחדל ע"י המאמן או אישית)
  /** Dated history of nutrition targets; the live plan is in force after the last entry (src/lib/targetHistory.ts). */
  targetHistory?: import('@/lib/targetHistory').TargetVersion[];
  /** Transport only (never stored): signature of the whole stored history, sent with the trimmed copy. */
  targetHistorySig?: string;
  /** Signature of pushHistory as the server holds it (sent with syncs; pushHistory is left out when the client has it). */
  pushHistorySig?: string;
  metricsSchedule?: TraineeMetricsScheduleConfig; // תזמון פתיחה נפרד לצ'ק-אין שבועי, שקילה והיקפי גוף ע"י המאמן
  mealCardShortcuts?: MealCardShortcutId[]; // עד 2 קיצורי דרך מותאמים בכרטיסיית הארוחה
  savedMeals?: SavedMealPreset[]; // ספריית ארוחות שמורות (מועדפים, נעיצה, פופולריות, התאמת AI, שאלות למאמן)
  customServingTools?: TraineeServingTool[]; // צלחות / קערות / קופסאות / כוסות מוגדרות אישית
  customFoodUnits?: TraineeCustomUnit[]; // יחידות מידה מוגדרות אישית בגרמים
  customFoods?: CustomFoodItem[]; // מוצרי מזון אישיים שהמתאמן או המאמן הגדירו במיוחד
  recentContextChips?: QuickContextChip[]; // צ'יפים מהירים פר-משתמש מסודרים לפי MRU
  recentLabelProducts?: string[]; // היסטוריית שמות מוצרים שהוזנו לתוויות ערכים להשלמה אוטומטית
  coachMealAlerts?: TraineeCoachMealAlert[]; // התראות בתוך האפליקציה על עריכת מאמן שטרם נצפתה
  pendingAiJobs?: PendingAiMealJob[]; // משימות פענוח AI שמתבצעות ברקע ומסתנכרנות אוטומטית ליומן
  fcmTokens?: TraineeFcmTokenEntry[]; // טוקנים רשומים של אפליקציית האנדרואיד (FCM)
  webPushSubscriptions?: TraineeWebPushSubscriptionEntry[]; // מנויי Web Push (אייפון במסך הבית + דפדפנים)
  pushPreferences?: TraineePushPreferences; // העדפות פושים של המתאמן
  lastForegroundState?: { isInForeground: boolean; updatedAt: string }; // מעקב חזית כדי לשלוח פוש AI רק אם יצא
  pushHistory?: TraineePushHistoryEntry[]; // היסטוריית פושים אחרונים למתאמן
  logs: Record<string, DailyLog>;
  sessionVersion?: number;
  lastSeenAt?: string;
  lastClientInfo?: UserClientVersionInfo;
  recentIdempotencyKeys?: { key: string; action: string; at: string }[];
  /** Agent (MCP) write keys. Kept apart from recentIdempotencyKeys so agent traffic cannot evict the offline-outbox keys. */
  recentMcpIdempotencyKeys?: { key: string; action: string; at: string }[];
  /** Personal agent tokens (hashes only). Server-owned: stripped from client payloads, managed via /api/agent-tokens. */
  agentTokens?: AgentTokenEntry[];
  /** Master switch: when true every agent token of this trainee is refused (instant "disconnect all"). */
  agentAccessDisabled?: boolean;
  /** Derived for the trainee's own client, never stored: news for an agent connected before it. `read` once copied or dismissed. */
  agentGuideNotice?: { version: number; at: string; read?: boolean };
  /** Images an agent uploaded recently (path + time): lets the server delete unused ones later. Server-owned, never sent to clients. */
  agentUploads?: { path: string; at: string }[];
  createdAt?: string;
}

export interface AuthSessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  status: AccountStatus;
  sv?: number;
}


export type AgentScope =
  | 'water:write'
  | 'diary:read'
  | 'diary:write'
  | 'foods:read'
  | 'prefs:read'
  | 'prefs:write'
  | 'ai:use'
  | 'media:read'
  | 'media:write'
  | 'chat:read'
  | 'chat:write';
export type AgentPreset = 'water_only' | 'diary_read' | 'food_diary' | 'full_access';

/** One personal agent token. `hash` is sha256(secret) in hex; the raw token is shown once at creation and never stored. */
export interface AgentTokenEntry {
  id: string;
  name: string;
  hash: string;
  scopes: AgentScope[];
  preset: AgentPreset;
  /** The trainee's sessionVersion when the token was created. Any later bump (coach password reset, force logout, pause, ownership change) invalidates the token. */
  sv: number;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  /** Version of the connection prompt the user has for this agent (src/lib/agentGuide.ts). Missing = 1. */
  guideVersion?: number;
}
