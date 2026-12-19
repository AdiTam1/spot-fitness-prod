import { traineePlanForDate } from '@/lib/targetHistory';
import {
  DailyLog,
  DayType,
  LoggedFoodItem,
  LoggedMealEntry,
  MacroTargets,
  MealTemplateSlot,
  NutritionTemplate,
  TraineeProfile,
} from '@/types/nutrition';

const FALLBACK_EMPTY_TEMPLATE: NutritionTemplate = {
  id: 'tpl-fallback',
  name: 'תפריט תזונה',
  description: '',
  dayType: 'workout',
  tolerancePercent: 10,
  meals: [],
};

export function normalizeTemplateFallback(
  raw: unknown,
  fallback: NutritionTemplate = FALLBACK_EMPTY_TEMPLATE
): NutritionTemplate {
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }
  const obj = raw as Partial<NutritionTemplate>;
  const rawMeals = Array.isArray(obj.meals) ? obj.meals : fallback.meals || [];
  const seenIds = new Set<string>();
  const safeMeals: MealTemplateSlot[] = rawMeals
    .filter((m): m is MealTemplateSlot => Boolean(m && typeof m === 'object'))
    .map((m, idx) => {
      let id = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : `meal-${idx + 1}`;
      if (seenIds.has(id)) {
        id = `${id}-${idx + 1}`;
      }
      seenIds.add(id);
      const t = (m.targets || {}) as Partial<MealTemplateSlot['targets']>;
      const cal = Number(t.calories);
      const pro = Number(t.protein);
      const carb = Number(t.carbs);
      const fat = Number(t.fat);
      const rec = Array.isArray(m.recommendedOptions)
        ? m.recommendedOptions.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12)
        : undefined;
      return {
        id,
        name: typeof m.name === 'string' && m.name.trim() ? m.name : `ארוחה ${idx + 1}`,
        ...(typeof m.timeHint === 'string' && m.timeHint.trim() ? { timeHint: m.timeHint.trim() } : {}),
        targets: {
          calories: Number.isFinite(cal) ? Math.max(0, cal) : 0,
          protein: Number.isFinite(pro) ? Math.max(0, pro) : 0,
          carbs: Number.isFinite(carb) ? Math.max(0, carb) : 0,
          fat: Number.isFinite(fat) ? Math.max(0, fat) : 0,
        },
        ...(rec && rec.length > 0 ? { recommendedOptions: rec } : {}),
      };
    });

  const tol = Number(obj.tolerancePercent);
  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallback.id,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name : fallback.name,
    description: typeof obj.description === 'string' ? obj.description : fallback.description || '',
    dayType: obj.dayType === 'rest' ? 'rest' : 'workout',
    tolerancePercent: Number.isFinite(tol) ? Math.min(30, Math.max(1, Math.round(tol))) : fallback.tolerancePercent || 10,
    ...(typeof obj.ownerCoachId === 'string' && obj.ownerCoachId.trim()
      ? { ownerCoachId: obj.ownerCoachId.trim() }
      : {}),
    ...(typeof obj.sourceTemplateId === 'string' && obj.sourceTemplateId.trim()
      ? { sourceTemplateId: obj.sourceTemplateId.trim() }
      : {}),
    ...(typeof obj.customizedAfterAssign === 'boolean'
      ? { customizedAfterAssign: obj.customizedAfterAssign }
      : {}),
    ...(typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
      ? { updatedAt: obj.updatedAt.trim() }
      : {}),
    meals: safeMeals,
  };
}

/**
 * The plan slots that apply to a day. With `date`, the plan in force on that date (target history,
 * GAPS H54); without it, the live plan.
 */
export function getActiveTraineeTemplate(
  traineeLive:
    | (Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'> & {
        targetHistory?: TraineeProfile['targetHistory'];
      })
    | undefined,
  dayType?: DayType,
  date?: string
): NutritionTemplate {
  if (!traineeLive) return FALLBACK_EMPTY_TEMPLATE;
  const trainee = date ? traineePlanForDate(traineeLive, date) : traineeLive;
  const useRest = Boolean(trainee.enableWorkoutRestSplit) && dayType === 'rest';
  const raw = useRest ? trainee.restTemplate || trainee.workoutTemplate : trainee.workoutTemplate;
  return normalizeTemplateFallback(raw, FALLBACK_EMPTY_TEMPLATE);
}

export function isMealSlotVisibleContent(entry: LoggedMealEntry | undefined): boolean {
  if (!entry || typeof entry !== 'object') return false;
  return Boolean(
    (Array.isArray(entry.items) && entry.items.length > 0) ||
      entry.photoDataUrl ||
      (Array.isArray(entry.photoDataUrls) && entry.photoDataUrls.length > 0) ||
      (Array.isArray(entry.photoStore) && entry.photoStore.length > 0) ||
      (Array.isArray(entry.chat) && entry.chat.length > 0) ||
      (entry.chatSummary && entry.chatSummary.count > 0) ||
      (typeof entry.coachFeedback === 'string' && entry.coachFeedback.trim().length > 0)
  );
}

/**
 * Sums all logged items for a day across active template slots PLUS any orphaned
 * logged slots (e.g. after template replacement, slot removal, or day-type split switch)
 * so logged calories/macros never silently disappear.
 */
export function collectDayConsumedItems(
  dayLog: DailyLog | undefined,
  activeTemplate: NutritionTemplate | undefined
): LoggedFoodItem[] {
  if (!dayLog?.meals || typeof dayLog.meals !== 'object') return [];
  const items: LoggedFoodItem[] = [];
  const seenSlots = new Set<string>();
  for (const slot of activeTemplate?.meals || []) {
    seenSlots.add(slot.id);
    const slotItems = dayLog.meals[slot.id]?.items;
    if (Array.isArray(slotItems) && slotItems.length > 0) {
      items.push(...slotItems);
    }
  }
  for (const [slotId, entry] of Object.entries(dayLog.meals)) {
    if (seenSlots.has(slotId)) continue;
    if (Array.isArray(entry?.items) && entry.items.length > 0) {
      items.push(...entry.items);
    }
  }
  return items;
}

export function countLoggedMealsInDay(dayLog: DailyLog | undefined): number {
  if (!dayLog?.meals || typeof dayLog.meals !== 'object') return 0;
  let count = 0;
  for (const entry of Object.values(dayLog.meals)) {
    if (Array.isArray(entry?.items) && entry.items.length > 0) {
      count += 1;
    }
  }
  return count;
}

export function getOrphanedLoggedSlots(
  dayLog: DailyLog | undefined,
  activeTemplate: NutritionTemplate | undefined,
  trainee?: Pick<TraineeProfile, 'workoutTemplate' | 'restTemplate'>
): Array<{ slot: MealTemplateSlot; entry: LoggedMealEntry }> {
  if (!dayLog?.meals || typeof dayLog.meals !== 'object') return [];
  const activeIds = new Set((activeTemplate?.meals || []).map((m) => m.id));
  const fallbackNames = new Map<string, string>();
  for (const s of trainee?.workoutTemplate?.meals || []) {
    if (s?.id && s?.name) fallbackNames.set(s.id, s.name);
  }
  for (const s of trainee?.restTemplate?.meals || []) {
    if (s?.id && s?.name && !fallbackNames.has(s.id)) fallbackNames.set(s.id, s.name);
  }

  const out: Array<{ slot: MealTemplateSlot; entry: LoggedMealEntry }> = [];
  for (const [slotId, entry] of Object.entries(dayLog.meals)) {
    if (!slotId || activeIds.has(slotId)) continue;
    if (!isMealSlotVisibleContent(entry)) continue;
    out.push({
      slot: {
        id: slotId,
        name: fallbackNames.get(slotId) || 'ארוחה מתפריט קודם',
        ...(entry.mealTime ? { timeHint: entry.mealTime } : {}),
        targets: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      },
      entry,
    });
  }
  return out;
}

export function encodeCombinedSlotKey(
  dayType: DayType | 'both',
  slotId: string
): string {
  return `${dayType}::${slotId}`;
}

export function decodeCombinedSlotKey(raw: string): {
  dayType?: DayType | 'both';
  slotId: string;
} {
  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('workout::')) {
    return { dayType: 'workout', slotId: trimmed.slice('workout::'.length).trim() };
  }
  if (trimmed.startsWith('rest::')) {
    return { dayType: 'rest', slotId: trimmed.slice('rest::'.length).trim() };
  }
  if (trimmed.startsWith('both::')) {
    return { dayType: 'both', slotId: trimmed.slice('both::'.length).trim() };
  }
  return { slotId: trimmed };
}

export function applyPromotedOptionToTraineeTemplates(
  trainee: Pick<
    TraineeProfile,
    'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'
  >,
  rawPromoteToSlotId: string,
  promotedOptionText: string
): {
  workoutTemplate: NutritionTemplate;
  restTemplate: NutritionTemplate;
  targetDayType?: DayType | 'both';
  slotId: string;
} {
  const { dayType, slotId } = decodeCombinedSlotKey(rawPromoteToSlotId);
  if (!slotId || !promotedOptionText) {
    return {
      workoutTemplate: trainee.workoutTemplate,
      restTemplate: trainee.restTemplate,
      slotId,
    };
  }
  const addOpt = (tpl: NutritionTemplate): NutritionTemplate => {
    const hasSlot = (tpl?.meals || []).some((slot) => slot.id === slotId);
    if (!hasSlot) return tpl;
    return {
      ...tpl,
      customizedAfterAssign: true,
      meals: (tpl?.meals || []).map((slot) =>
        slot.id === slotId
          ? {
              ...slot,
              recommendedOptions: Array.from(
                new Set([...(slot.recommendedOptions || []), promotedOptionText])
              ).slice(0, 12),
            }
          : slot
      ),
    };
  };

  if (!trainee.enableWorkoutRestSplit) {
    return {
      workoutTemplate: addOpt(trainee.workoutTemplate),
      restTemplate: addOpt(trainee.restTemplate),
      targetDayType: 'workout',
      slotId,
    };
  }

  if (dayType === 'workout') {
    return {
      workoutTemplate: addOpt(trainee.workoutTemplate),
      restTemplate: trainee.restTemplate,
      targetDayType: 'workout',
      slotId,
    };
  }
  if (dayType === 'rest') {
    return {
      workoutTemplate: trainee.workoutTemplate,
      restTemplate: addOpt(trainee.restTemplate),
      targetDayType: 'rest',
      slotId,
    };
  }
  return {
    workoutTemplate: addOpt(trainee.workoutTemplate),
    restTemplate: addOpt(trainee.restTemplate),
    targetDayType: 'both',
    slotId,
  };
}

export function getCombinedTraineeMealSlots(
  trainee: Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'> | undefined,
  opts?: { includeBoth?: boolean }
): Array<
  MealTemplateSlot & {
    dayTypeTag: DayType;
    optionKey: string;
    optionLabel: string;
    isBoth?: boolean;
  }
> {
  if (!trainee) return [];
  const hasSplit = Boolean(trainee.enableWorkoutRestSplit);
  const seenWorkout = new Set<string>();
  const seenRest = new Set<string>();
  const out: Array<
    MealTemplateSlot & {
      dayTypeTag: DayType;
      optionKey: string;
      optionLabel: string;
      isBoth?: boolean;
    }
  > = [];
  if (hasSplit && opts?.includeBoth) {
    const restById = new Map<string, MealTemplateSlot>();
    for (const rSlot of trainee.restTemplate?.meals || []) {
      if (rSlot?.id && !restById.has(rSlot.id)) restById.set(rSlot.id, rSlot);
    }
    const seenBoth = new Set<string>();
    for (const wSlot of trainee.workoutTemplate?.meals || []) {
      if (!wSlot?.id || seenBoth.has(wSlot.id)) continue;
      const rSlot = restById.get(wSlot.id);
      if (!rSlot) continue;
      seenBoth.add(wSlot.id);
      out.push({
        ...wSlot,
        dayTypeTag: 'workout',
        optionKey: encodeCombinedSlotKey('both', wSlot.id),
        optionLabel:
          wSlot.name === rSlot.name
            ? `${wSlot.name} (שני הימים: אימון + מנוחה)`
            : `${wSlot.name} / ${rSlot.name} (שני הימים)`,
        isBoth: true,
      });
    }
  }
  for (const slot of trainee.workoutTemplate?.meals || []) {
    if (!slot?.id || seenWorkout.has(slot.id)) continue;
    seenWorkout.add(slot.id);
    out.push({
      ...slot,
      dayTypeTag: 'workout',
      optionKey: encodeCombinedSlotKey('workout', slot.id),
      optionLabel: hasSplit ? `${slot.name} (יום אימון)` : slot.name,
    });
  }
  if (hasSplit) {
    for (const slot of trainee.restTemplate?.meals || []) {
      if (!slot?.id || seenRest.has(slot.id)) continue;
      seenRest.add(slot.id);
      out.push({
        ...slot,
        dayTypeTag: 'rest',
        optionKey: encodeCombinedSlotKey('rest', slot.id),
        optionLabel: `${slot.name} (יום מנוחה)`,
      });
    }
  }
  return out;
}

type TraineeSlotContext = Pick<
  TraineeProfile,
  'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'
> & { logs?: TraineeProfile['logs']; targetHistory?: TraineeProfile['targetHistory'] };

export function resolveTraineeMealSlotLabel(
  trainee: TraineeSlotContext | undefined,
  mealSlotId: string | undefined,
  opts?: { date?: string; dayType?: DayType; fallbackName?: string }
): string {
  const id = String(mealSlotId || '').trim();
  if (!id) return opts?.fallbackName || 'ארוחה';
  if (!trainee) return opts?.fallbackName || id;
  const effectiveDayType: DayType | undefined =
    opts?.dayType ?? (opts?.date ? trainee.logs?.[opts.date]?.dayType : undefined);
  // the plan in force on that date (target history), then the live plan as a name fallback
  const planT = opts?.date ? traineePlanForDate(trainee, opts.date) : trainee;
  const primary = getActiveTraineeTemplate(planT, effectiveDayType);
  const inPrimary = primary.meals.find((m) => m.id === id)?.name;
  if (inPrimary) return inPrimary;

  // Secondary lookup strictly as historical name fallback (if slot was moved or split toggled later)
  const secondary =
    Boolean(planT.enableWorkoutRestSplit) && effectiveDayType === 'rest'
      ? planT.workoutTemplate
      : planT.restTemplate;
  const inSecondary = (secondary?.meals || []).find((m) => m.id === id)?.name;
  if (inSecondary) return inSecondary;
  if (planT !== trainee) {
    const inLive = [...(trainee.workoutTemplate?.meals || []), ...(trainee.restTemplate?.meals || [])].find(
      (m) => m.id === id
    )?.name;
    if (inLive) return inLive;
  }

  return opts?.fallbackName || id;
}

export function resolveTraineeMealSlotForEditing(
  trainee: TraineeSlotContext | undefined,
  mealSlotId: string,
  opts?: { date?: string; dayType?: DayType }
): { slot: MealTemplateSlot; isOrphan: boolean } {
  const effectiveDayType: DayType | undefined =
    opts?.dayType ?? (opts?.date ? trainee?.logs?.[opts.date]?.dayType : undefined);
  const activeTpl = getActiveTraineeTemplate(trainee, effectiveDayType, opts?.date);
  const matched = activeTpl.meals.find((s) => s.id === mealSlotId);
  if (matched) {
    return { slot: matched, isOrphan: false };
  }
  const existingEntry = opts?.date
    ? trainee?.logs?.[opts.date]?.meals?.[mealSlotId]
    : undefined;
  const fallbackLabel = resolveTraineeMealSlotLabel(trainee, mealSlotId, {
    date: opts?.date,
    dayType: effectiveDayType,
    fallbackName: 'ארוחה מתפריט קודם',
  });
  return {
    slot: {
      id: mealSlotId,
      name: fallbackLabel === mealSlotId ? 'ארוחה מתפריט קודם' : fallbackLabel,
      ...(existingEntry?.mealTime ? { timeHint: existingEntry.mealTime } : {}),
      targets: { calories: 0, protein: 0, carbs: 0, fat: 0 },
    },
    isOrphan: true,
  };
}

export function findSlotsBecomingOrphanedOnDayTypeSwitch(
  dayLog: DailyLog | undefined,
  trainee:
    | Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'>
    | undefined,
  nextDayType: DayType
): MealTemplateSlot[] {
  if (!dayLog?.meals || !trainee) return [];
  const nextTpl = getActiveTraineeTemplate(trainee, nextDayType);
  const nextIds = new Set(nextTpl.meals.map((m) => m.id));
  const currentTpl = getActiveTraineeTemplate(trainee, dayLog.dayType);
  const currentNames = new Map(currentTpl.meals.map((m) => [m.id, m.name]));

  const out: MealTemplateSlot[] = [];
  for (const [slotId, entry] of Object.entries(dayLog.meals)) {
    if (!slotId || nextIds.has(slotId)) continue;
    if (!isMealSlotVisibleContent(entry)) continue;
    out.push({
      id: slotId,
      name: currentNames.get(slotId) || resolveTraineeMealSlotLabel(trainee, slotId),
      ...(entry.mealTime ? { timeHint: entry.mealTime } : {}),
      targets: { calories: 0, protein: 0, carbs: 0, fat: 0 },
    });
  }
  return out;
}

export function moveMealSlotInList(
  meals: MealTemplateSlot[],
  index: number,
  delta: -1 | 1
): MealTemplateSlot[] {
  const nextIndex = index + delta;
  if (
    !Array.isArray(meals) ||
    index < 0 ||
    index >= meals.length ||
    nextIndex < 0 ||
    nextIndex >= meals.length
  ) {
    return meals;
  }
  const copy = [...meals];
  const [moved] = copy.splice(index, 1);
  copy.splice(nextIndex, 0, moved);
  return copy;
}

export function getMacroCalorieDeviation(targets: MacroTargets | undefined): {
  expectedCalories: number;
  diffCalories: number;
  isMismatch: boolean;
} {
  if (!targets) {
    return { expectedCalories: 0, diffCalories: 0, isMismatch: false };
  }
  const cal = Math.round(Number(targets.calories) || 0);
  const p = Math.max(0, Number(targets.protein) || 0);
  const c = Math.max(0, Number(targets.carbs) || 0);
  const f = Math.max(0, Number(targets.fat) || 0);
  const expectedCalories = Math.round(4 * p + 4 * c + 9 * f);
  const diffCalories = Math.abs(cal - expectedCalories);
  const isMismatch = cal > 0 && diffCalories > Math.max(35, Math.round(cal * 0.12));
  return { expectedCalories, diffCalories, isMismatch };
}

export function normalizedTemplateBodySignature(tpl: NutritionTemplate): string {
  const mealsSig = (tpl.meals || []).map((m) => ({
    id: m.id,
    name: (m.name || '').trim(),
    c: Math.round(Number(m.targets?.calories) || 0),
    p: Math.round((Number(m.targets?.protein) || 0) * 10),
    cb: Math.round((Number(m.targets?.carbs) || 0) * 10),
    f: Math.round((Number(m.targets?.fat) || 0) * 10),
    ro: (m.recommendedOptions || []).map((s) => s.trim()).filter(Boolean),
  }));
  return JSON.stringify({
    name: (tpl.name || '').trim(),
    meals: mealsSig,
  });
}

export function isTraineePlanLikelyCustomized(
  traineePlan: NutritionTemplate | undefined,
  libraryTemplates: NutritionTemplate[]
): boolean {
  if (!traineePlan) return false;
  if (typeof traineePlan.customizedAfterAssign === 'boolean') {
    return traineePlan.customizedAfterAssign;
  }
  const planSig = normalizedTemplateBodySignature(traineePlan);
  return !libraryTemplates.some(
    (lib) => normalizedTemplateBodySignature(lib) === planSig
  );
}

export function formatMealSlotShortLabel(name: string, allNames?: string[]): string {
  const stripPrefix = (raw: string) => raw.replace(/^ארוחת\s+/, '').trim();
  const base = stripPrefix(name);
  const withoutParens = base.replace(/\s*\(.*\)\s*$/, '').trim();
  if (!withoutParens) return base || name;
  if (Array.isArray(allNames) && allNames.length > 1) {
    const matches = allNames.filter((n) => {
      const b = stripPrefix(n);
      return (b.replace(/\s*\(.*\)\s*$/, '').trim() || b) === withoutParens;
    });
    if (matches.length > 1) {
      return base;
    }
  }
  return withoutParens;
}

export function parseRecommendedOptionsText(raw: string): string[] {
  return Array.from(
    new Set(
      String(raw || '')
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ).slice(0, 12);
}

export function formatRecommendedOptionsText(opts?: string[]): string {
  return Array.isArray(opts) ? opts.join(' | ') : '';
}

function stableFnvHexDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function canonicalizeNutritionTemplateForHash(
  tpl: NutritionTemplate | undefined
): string {
  if (!tpl || typeof tpl !== 'object') return 'null';
  const tolRaw = Number(tpl.tolerancePercent ?? 10);
  const tolerancePercent = Number.isFinite(tolRaw)
    ? Math.min(30, Math.max(1, Math.round(tolRaw)))
    : 10;
  const meals = (Array.isArray(tpl.meals) ? tpl.meals : []).map((m) => ({
    id: String(m?.id || '').trim(),
    name: String(m?.name || '').trim(),
    timeHint: String(m?.timeHint || '').trim(),
    calories: Math.round(Number(m?.targets?.calories) || 0),
    protein: Math.round((Number(m?.targets?.protein) || 0) * 10) / 10,
    carbs: Math.round((Number(m?.targets?.carbs) || 0) * 10) / 10,
    fat: Math.round((Number(m?.targets?.fat) || 0) * 10) / 10,
    recommendedOptions: Array.isArray(m?.recommendedOptions)
      ? m.recommendedOptions.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
  }));
  return JSON.stringify({
    name: String(tpl.name || '').trim(),
    description: String(tpl.description || '').trim(),
    dayType: tpl.dayType === 'rest' ? 'rest' : 'workout',
    tolerancePercent,
    meals,
  });
}

export function computeNutritionTemplateConflictHash(
  tpl: NutritionTemplate | undefined
): string {
  return stableFnvHexDigest(canonicalizeNutritionTemplateForHash(tpl));
}

export function computeTraineePlanConflictHash(
  tpl: NutritionTemplate | undefined,
  tolerancePercent: number | undefined,
  enableWorkoutRestSplit: boolean | undefined
): string {
  const tolRaw = Number(tolerancePercent ?? tpl?.tolerancePercent ?? 10);
  const tol = Number.isFinite(tolRaw)
    ? Math.min(30, Math.max(1, Math.round(tolRaw)))
    : 10;
  return stableFnvHexDigest(
    `${canonicalizeNutritionTemplateForHash(tpl)}|tol:${tol}|split:${Boolean(
      enableWorkoutRestSplit
    )}`
  );
}
