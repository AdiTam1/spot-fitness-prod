import { generateSecureId } from '@/lib/serverAuth';
import { updateTraineeAtomic } from '@/lib/serverStore';
import {
  sendUnifiedPushToTrainee,
  shouldNotifyTraineeCoachMealChange,
  stripDeadPushTargetsFromTrainee,
} from '@/lib/pushDispatcher';
import { resolveTraineeMealSlotLabel } from '@/lib/mealSlots';
import type { TargetEffectiveFrom } from '@/lib/targetHistory';
import {
  DailyLog,
  DayType,
  LoggedMealEntry,
  NutritionTemplate,
  TraineeProfile,
  TraineePushHistoryEntry,
} from '@/types/nutrition';

export interface CoachLoggedMealDelta {
  date: string;
  mealSlotId: string;
  mealSlotName: string;
  changeKind: 'added' | 'updated' | 'cleared';
  itemCount: number;
  totalCalories: number;
  summaryText: string;
}

function mealFingerprint(meal?: LoggedMealEntry): string {
  if (!meal) return 'empty';
  const itemsSig = (meal.items || [])
    .map(
      (i) =>
        `${i.name}|${Math.round(i.grams || 0)}|${i.itemTime || ''}|${Math.round(i.macros?.calories || 0)}|${
          Math.round((i.macros?.protein || 0) * 10)
        }|${Math.round((i.macros?.carbs || 0) * 10)}|${Math.round((i.macros?.fat || 0) * 10)}`
    )
    .join(';');
  return `${itemsSig}::${meal.mealTime || ''}::${meal.photoNote || ''}`;
}

export function detectCoachChangedLoggedMeals(
  prevTrainee: TraineeProfile,
  nextLogs?: Record<string, DailyLog>
): CoachLoggedMealDelta[] {
  if (!nextLogs) return [];
  const prevLogs = prevTrainee.logs || {};
  const allDates = new Set([...Object.keys(prevLogs), ...Object.keys(nextLogs)]);
  const deltas: CoachLoggedMealDelta[] = [];

  for (const date of Array.from(allDates).sort((a, b) => b.localeCompare(a))) {
    const prevMeals = prevLogs[date]?.meals || {};
    const nextMeals = nextLogs[date]?.meals || {};
    const dayTypeForDate: DayType | undefined =
      nextLogs[date]?.dayType ?? prevLogs[date]?.dayType;
    const allSlots = new Set([...Object.keys(prevMeals), ...Object.keys(nextMeals)]);

    for (const slotId of Array.from(allSlots)) {
      const prevMeal = prevMeals[slotId];
      const nextMeal = nextMeals[slotId];
      if (mealFingerprint(prevMeal) === mealFingerprint(nextMeal)) continue;

      const prevCount = prevMeal?.items?.length || 0;
      const nextCount = nextMeal?.items?.length || 0;
      if (prevCount === 0 && nextCount === 0 && !nextMeal?.mealTime && !nextMeal?.photoNote) {
        continue;
      }

      const totalCalories = Math.round(
        (nextMeal?.items || []).reduce(
          (sum, it) => sum + (Number(it.macros?.calories) || 0),
          0
        )
      );
      const mealSlotName = resolveTraineeMealSlotLabel(prevTrainee, slotId, {
        date,
        dayType: dayTypeForDate,
      });

      let changeKind: CoachLoggedMealDelta['changeKind'] = 'updated';
      let summaryText = `${nextCount} מרכיבים (${totalCalories} קק״ל)`;
      if (prevCount === 0 && nextCount > 0) {
        changeKind = 'added';
        const firstNames = (nextMeal?.items || [])
          .slice(0, 2)
          .map((i) => i.name)
          .filter(Boolean)
          .join(', ');
        summaryText = firstNames
          ? `${firstNames}${nextCount > 2 ? ` ועוד ${nextCount - 2}` : ''} (${totalCalories} קק״ל)`
          : `${nextCount} מרכיבים (${totalCalories} קק״ל)`;
      } else if (prevCount > 0 && nextCount === 0) {
        changeKind = 'cleared';
        summaryText = 'המרכיבים בארוחה הוסרו';
      }

      deltas.push({
        date,
        mealSlotId: slotId,
        mealSlotName,
        changeKind,
        itemCount: nextCount,
        totalCalories,
        summaryText,
      });
    }
  }

  return deltas;
}

export function detectCoachChangedPlanMeals(
  prevTemplate: NutritionTemplate | undefined,
  nextTemplate: NutritionTemplate | undefined
): string[] {
  if (!nextTemplate) return [];
  const prevMeals = prevTemplate?.meals || [];
  const nextMeals = nextTemplate.meals || [];
  const prevById = new Map(prevMeals.map((m) => [m.id, m]));
  const changedNames: string[] = [];

  for (const nextSlot of nextMeals) {
    const prevSlot = prevById.get(nextSlot.id);
    if (!prevSlot) {
      changedNames.push(nextSlot.name);
      continue;
    }
    const optsA = (prevSlot.recommendedOptions || []).join('|');
    const optsB = (nextSlot.recommendedOptions || []).join('|');
    const changed =
      prevSlot.name !== nextSlot.name ||
      prevSlot.timeHint !== nextSlot.timeHint ||
      Math.round(prevSlot.targets?.calories || 0) !==
        Math.round(nextSlot.targets?.calories || 0) ||
      Math.round((prevSlot.targets?.protein || 0) * 10) !==
        Math.round((nextSlot.targets?.protein || 0) * 10) ||
      Math.round((prevSlot.targets?.carbs || 0) * 10) !==
        Math.round((nextSlot.targets?.carbs || 0) * 10) ||
      Math.round((prevSlot.targets?.fat || 0) * 10) !==
        Math.round((nextSlot.targets?.fat || 0) * 10) ||
      optsA !== optsB;
    if (changed) {
      changedNames.push(nextSlot.name || nextSlot.id);
    }
  }

  for (const prevSlot of prevMeals) {
    if (!nextMeals.some((m) => m.id === prevSlot.id)) {
      changedNames.push(prevSlot.name || prevSlot.id);
    }
  }

  return changedNames;
}

export interface CoachMealPushDispatchItem {
  trainee: TraineeProfile;
  coachName: string;
  title: string;
  body: string;
  screen: 'meal' | 'journal';
  mealSlotId?: string;
  date?: string;
  origin: string;
  /** Reuse this id (the inbox entry was already written with it). */
  pushId?: string;
  /** The inbox entry was written with the change itself; only send the push. */
  historyRecorded?: boolean;
}

/** Same cap as chat pushes (chatPushNotifier), so one kind never trims the other's inbox. */
export const TRAINEE_PUSH_HISTORY_MAX = 60;

export function prependTraineePushHistory(
  existing: TraineePushHistoryEntry[] | undefined,
  entry: TraineePushHistoryEntry
): TraineePushHistoryEntry[] {
  const rest = (existing || []).filter((e) => e && e.id !== entry.id);
  return [entry, ...rest].slice(0, TRAINEE_PUSH_HISTORY_MAX);
}

type PlanNoticeFields = Partial<
  Pick<TraineeProfile, 'workoutTemplate' | 'restTemplate' | 'enableWorkoutRestSplit'>
>;

interface PlanDayTotals {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

function planDayTotals(tpl: NutritionTemplate | undefined): PlanDayTotals {
  const out: PlanDayTotals = { calories: 0, protein: 0, carbs: 0, fat: 0 };
  for (const m of tpl?.meals || []) {
    out.calories += Number(m?.targets?.calories) || 0;
    out.protein += Number(m?.targets?.protein) || 0;
    out.carbs += Number(m?.targets?.carbs) || 0;
    out.fat += Number(m?.targets?.fat) || 0;
  }
  return {
    calories: Math.round(out.calories),
    protein: Math.round(out.protein),
    carbs: Math.round(out.carbs),
    fat: Math.round(out.fat),
  };
}

/** The plan rest days use: the rest template when split, else the workout one. */
function restDayPlan(t: PlanNoticeFields): NutritionTemplate | undefined {
  return t.enableWorkoutRestSplit ? t.restTemplate : t.workoutTemplate;
}

function fmtNum(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtDayMonth(key: string): string {
  const [, m, d] = key.split('-');
  return `${d}/${m}`;
}

function describePlanDay(
  label: string,
  prevTpl: NutritionTemplate | undefined,
  nextTpl: NutritionTemplate | undefined,
  changedSlots: string[]
): string | null {
  const pt = planDayTotals(prevTpl);
  const nt = planDayTotals(nextTpl);
  const parts: string[] = [];
  if (pt.calories !== nt.calories) {
    parts.push(`${fmtNum(nt.calories)} קק״ל (היה ${fmtNum(pt.calories)})`);
  }
  const macros: Array<[keyof PlanDayTotals, string]> = [
    ['protein', 'חלבון'],
    ['carbs', 'פחמימות'],
    ['fat', 'שומן'],
  ];
  for (const [key, name] of macros) {
    if (pt[key] !== nt[key]) parts.push(`${name} ${fmtNum(nt[key])} ג׳ (היה ${fmtNum(pt[key])})`);
  }
  if (parts.length > 0) return `${label}: ${parts.join(', ')}.`;
  if (changedSlots.length === 0) return null;
  const preview = changedSlots.slice(0, 3).join(', ');
  const rest = changedSlots.length > 3 ? ` ועוד ${changedSlots.length - 3}` : '';
  return `${label}: עודכנו ${preview}${rest}.`;
}

export interface PlanChangeNotice {
  pushId: string;
  title: string;
  body: string;
  /** Day the inbox opens: the effective date when it is still ahead, else the day of the change. */
  targetDate: string;
  historyEntry: TraineePushHistoryEntry;
}

/**
 * The trainee-facing notice for a coach's change of the live plan (prev -> next): new daily totals
 * against the old ones, the split change, and from when it applies. Null when nothing the trainee
 * plans by changed (e.g. only the tolerance). The inbox entry is meant to be written in the same
 * write as the plan change, whether or not a push can be delivered (GAPS H58).
 */
export function buildPlanChangeNotice(
  prev: PlanNoticeFields,
  next: PlanNoticeFields,
  opts: {
    coachName: string;
    today: string;
    effectiveFrom?: TargetEffectiveFrom;
    templateName?: string;
    inboxOnly?: boolean;
    nowIso?: string;
    pushId?: string;
  }
): PlanChangeNotice | null {
  const prevSplit = Boolean(prev.enableWorkoutRestSplit);
  const nextSplit = Boolean(next.enableWorkoutRestSplit);
  const splitChanged = prevSplit !== nextSplit;
  const workoutSlots = detectCoachChangedPlanMeals(prev.workoutTemplate, next.workoutTemplate);
  const restSlots =
    prevSplit || nextSplit ? detectCoachChangedPlanMeals(restDayPlan(prev), restDayPlan(next)) : [];
  if (!splitChanged && workoutSlots.length === 0 && restSlots.length === 0) return null;

  const sentences: string[] = [];
  const tplName = (opts.templateName || '').trim();
  if (tplName) sentences.push(`הוקצה התפריט "${tplName}".`);
  if (splitChanged) {
    sentences.push(
      nextSplit
        ? 'התפריט הופרד: יעדים נפרדים ליום אימון וליום מנוחה.'
        : 'התפריט אוחד: אותם יעדים ביום אימון וביום מנוחה.'
    );
  }
  if (nextSplit) {
    const w = describePlanDay('יום אימון', prev.workoutTemplate, next.workoutTemplate, workoutSlots);
    const r = describePlanDay('יום מנוחה', restDayPlan(prev), next.restTemplate, restSlots);
    if (w) sentences.push(w);
    if (r) sentences.push(r);
  } else {
    const d = describePlanDay('יעד יומי', prev.workoutTemplate, next.workoutTemplate, workoutSlots);
    if (d) sentences.push(d);
  }

  const from = opts.effectiveFrom ?? opts.today;
  if (from === 'all') sentences.push('השינוי חל גם על הימים הקודמים.');
  else if (from === opts.today) sentences.push('החל מהיום.');
  else sentences.push(`החל מ־${fmtDayMonth(from)}.`);

  const pushId = opts.pushId || generateSecureId('push');
  const title = `המאמן ${opts.coachName} עדכן את התפריט שלך ✨`;
  const body = sentences.join(' ');
  const targetDate = from !== 'all' && from > opts.today ? from : opts.today;
  const historyEntry: TraineePushHistoryEntry = {
    id: pushId,
    title,
    body,
    sentAt: opts.nowIso || new Date().toISOString(),
    sentByCoachName: opts.coachName,
    targetScreen: 'journal',
    targetDate,
    ...(opts.inboxOnly ? { inboxOnly: true } : {}),
  };
  return { pushId, title, body, targetDate, historyEntry };
}

/**
 * The push for a plan notice whose inbox entry is already written. It opens today's journal: the
 * journal cannot show a future day, and the body says from when the change applies.
 */
export function planNoticePushItem(
  notice: PlanChangeNotice,
  trainee: TraineeProfile,
  coachName: string,
  today: string,
  origin: string
): CoachMealPushDispatchItem {
  return {
    trainee,
    coachName,
    title: notice.title,
    body: notice.body,
    screen: 'journal',
    date: today,
    origin,
    pushId: notice.pushId,
    historyRecorded: true,
  };
}

export async function dispatchCoachMealChangePushes(
  items: CoachMealPushDispatchItem[]
): Promise<void> {
  const eligible = items.filter((item) =>
    shouldNotifyTraineeCoachMealChange(item.trainee)
  );
  if (eligible.length === 0) return;

  const results = await Promise.all(
    eligible.map(async (item) => {
      const pushId = item.pushId || generateSecureId('push');
      const sentAt = new Date().toISOString();
      try {
        const res = await sendUnifiedPushToTrainee(item.trainee, {
          pushId,
          title: item.title,
          body: item.body,
          kind: 'coach',
          screen: item.screen,
          mealSlotId: item.mealSlotId,
          date: item.date,
          origin: item.origin,
        });
        const historyEntry: TraineePushHistoryEntry | undefined =
          res.sentCount > 0 && !item.historyRecorded
            ? {
                id: pushId,
                title: item.title,
                body: item.body,
                sentAt,
                sentByCoachName: item.coachName,
                targetScreen: item.screen,
                targetMealSlotId: item.mealSlotId,
              }
            : undefined;
        return {
          traineeId: item.trainee.id,
          invalidFcmTokens: res.invalidFcmTokens,
          expiredWebEndpoints: res.expiredWebEndpoints,
          historyEntry,
        };
      } catch {
        return null;
      }
    })
  );

  const updatesByTrainee = new Map<
    string,
    {
      invalidFcm: string[];
      expiredWeb: string[];
      histories: TraineePushHistoryEntry[];
    }
  >();

  for (const r of results) {
    if (!r) continue;
    if (
      r.invalidFcmTokens.length === 0 &&
      r.expiredWebEndpoints.length === 0 &&
      !r.historyEntry
    ) {
      continue;
    }
    const prev = updatesByTrainee.get(r.traineeId) || {
      invalidFcm: [],
      expiredWeb: [],
      histories: [],
    };
    prev.invalidFcm.push(...r.invalidFcmTokens);
    prev.expiredWeb.push(...r.expiredWebEndpoints);
    if (r.historyEntry) prev.histories.push(r.historyEntry);
    updatesByTrainee.set(r.traineeId, prev);
  }

  if (updatesByTrainee.size === 0) return;

  await Promise.all(
    Array.from(updatesByTrainee.entries()).map(([traineeId, upd]) =>
      updateTraineeAtomic(traineeId, (t) => {
        const cleaned = stripDeadPushTargetsFromTrainee(
          t,
          upd.invalidFcm,
          upd.expiredWeb
        );
        return {
          ...cleaned,
          pushHistory:
            upd.histories.length > 0
              ? [...upd.histories, ...(cleaned.pushHistory || [])].slice(0, TRAINEE_PUSH_HISTORY_MAX)
              : cleaned.pushHistory || [],
        };
      }).catch(() => {})
    )
  );
}
