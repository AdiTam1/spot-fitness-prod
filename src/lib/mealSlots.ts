import {
  DailyLog,
  DayType,
  LoggedFoodItem,
  LoggedMealEntry,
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
    meals: safeMeals,
  };
}

export function getActiveTraineeTemplate(
  trainee: Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'> | undefined,
  dayType?: DayType
): NutritionTemplate {
  if (!trainee) return FALLBACK_EMPTY_TEMPLATE;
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

export function getCombinedTraineeMealSlots(
  trainee: Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'> | undefined
): Array<MealTemplateSlot & { dayTypeTag?: DayType; optionLabel: string }> {
  if (!trainee) return [];
  const seen = new Set<string>();
  const out: Array<MealTemplateSlot & { dayTypeTag?: DayType; optionLabel: string }> = [];
  for (const slot of trainee.workoutTemplate?.meals || []) {
    if (!slot?.id || seen.has(slot.id)) continue;
    seen.add(slot.id);
    out.push({
      ...slot,
      dayTypeTag: 'workout',
      optionLabel: slot.name,
    });
  }
  if (trainee.enableWorkoutRestSplit) {
    for (const slot of trainee.restTemplate?.meals || []) {
      if (!slot?.id || seen.has(slot.id)) continue;
      seen.add(slot.id);
      out.push({
        ...slot,
        dayTypeTag: 'rest',
        optionLabel: `${slot.name} (יום מנוחה)`,
      });
    }
  }
  return out;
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
