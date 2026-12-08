import {
  CoachAlertEventKey,
  LoggedFoodItem,
  TraineeProfile,
} from '@/types/nutrition';
import { formatCardioSession, getCardioSessions } from '@/lib/cardio';
import { resolveTraineeMealSlotLabel } from '@/lib/mealSlots';

export interface DetectedCoachAlertEvent {
  type: CoachAlertEventKey;
  emoji: string;
  text: string;
  date: string;
}

export function formatMealSlotNameForCoachAlert(
  trainee: TraineeProfile,
  slotId: string,
  dateKey: string,
  fallbackName?: string
): string {
  const dayType = trainee.logs?.[dateKey]?.dayType;
  const resolved = resolveTraineeMealSlotLabel(trainee, slotId, {
    date: dateKey,
    dayType,
    fallbackName,
  });
  if (!trainee.enableWorkoutRestSplit) {
    return resolved;
  }
  const dayLabel = dayType === 'rest' ? 'יום מנוחה' : 'יום אימון';
  return `${resolved} (${dayLabel})`;
}

function buildMealItemsSignature(items?: LoggedFoodItem[]): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map(
      (i) =>
        `${i.id}:${i.name}:${Number(i.grams) || 0}:${Math.round(Number(i.macros?.calories) || 0)}`
    )
    .join('|');
}

function formatDishLabel(items: LoggedFoodItem[]): string {
  const names = items.map((i) => i.name).filter(Boolean);
  if (names.length === 0) return 'ארוחה';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} ו${names[1]}`;
  return `${names[0]}, ${names[1]} ועוד ${names.length - 2}`;
}

export function buildMealAlertEvent(params: {
  slotName: string;
  items: LoggedFoodItem[];
  date: string;
}): DetectedCoachAlertEvent {
  const totalCal = Math.round(
    params.items.reduce((s, i) => s + (Number(i.macros?.calories) || 0), 0)
  );
  return {
    type: 'meals',
    emoji: '🍽️',
    text: `${params.slotName}: ${formatDishLabel(params.items)} (${totalCal} קק״ל)`,
    date: params.date,
  };
}

/**
 * משווה בין מצב המתאמן לפני השמירה למצב אחרי השמירה ומזהה אילו סוגי פעילות הוזנו הרגע
 */
export function detectTraineeActivityEvents(
  prevTrainee: TraineeProfile,
  nextTrainee: TraineeProfile
): DetectedCoachAlertEvent[] {
  const events: DetectedCoachAlertEvent[] = [];

  const nextLogs = nextTrainee.logs || {};
  const prevLogs = prevTrainee.logs || {};

  // 1. משקל (בדיקה לפי currentWeight או weightHistory)
  const prevHistLen = prevTrainee.weightHistory?.length || 0;
  const nextHist = nextTrainee.weightHistory || [];
  if (
    nextTrainee.currentWeight !== prevTrainee.currentWeight ||
    nextHist.length > prevHistLen
  ) {
    const latest = nextHist[nextHist.length - 1];
    const displayWeight = latest?.weight ?? nextTrainee.currentWeight;
    events.push({
      type: 'weight',
      emoji: '⚖️',
      text: `עדכון משקל: ${displayWeight} ק״ג`,
      date: latest?.date || '',
    });
  }

  for (const [dateKey, newDay] of Object.entries(nextLogs)) {
    if (!newDay || dateKey === '__profile_meta') continue;
    const prevDay = prevLogs[dateKey];

    // 2. ארוחות חדשות / שהשתנו (לא מתריע כשהמתאמן רק מחק פריט מהארוחה)
    for (const [slotId, newMeal] of Object.entries(newDay.meals || {})) {
      const items = newMeal?.items || [];
      if (items.length === 0) continue;
      const prevItems = prevDay?.meals?.[slotId]?.items || [];
      if (buildMealItemsSignature(items) !== buildMealItemsSignature(prevItems)) {
        const prevById = new Map(prevItems.map((x) => [x.id, x]));
        const changedOrAdded = items.filter((x) => {
          const p = prevById.get(x.id);
          if (!p) return true;
          return (
            Math.round(p.macros?.calories || 0) !== Math.round(x.macros?.calories || 0) ||
            Math.round(p.grams || 0) !== Math.round(x.grams || 0)
          );
        });
        if (changedOrAdded.length === 0) continue;
        const slotName = formatMealSlotNameForCoachAlert(
          nextTrainee,
          slotId,
          dateKey
        );
        events.push(
          buildMealAlertEvent({
            slotName,
            items: changedOrAdded,
            date: dateKey,
          })
        );
      }
    }

    // 3. אימון כוח / פעילות אימון
    const wPrev = prevDay?.workoutLog;
    const wNext = newDay.workoutLog;
    if (
      wNext?.completed &&
      (!wPrev?.completed ||
        (wNext.workoutTypeId && wPrev.workoutTypeId
          ? wNext.workoutTypeId !== wPrev.workoutTypeId
          : (wNext.workoutType || '').trim().toLowerCase() !== (wPrev.workoutType || '').trim().toLowerCase()) ||
        wNext.durationMinutes !== wPrev.durationMinutes)
    ) {
      events.push({
        type: 'workouts',
        emoji: '🏋️',
        text: `אימון הושלם: ${wNext.workoutType || 'אימון כוח'}${
          wNext.durationMinutes ? ` (${wNext.durationMinutes} דק׳)` : ''
        }`,
        date: dateKey,
      });
    }

    // אימון אירובי (הליכה / ריצה): מתריע רק על פעילות חדשה, לא על עריכה או מחיקה
    const nextCardioIsLegacy =
      Boolean(newDay.cardioLog?.completed) && !Array.isArray(newDay.cardioLog?.sessions);
    const cPrevSessions = getCardioSessions(prevDay?.cardioLog);
    const cNextSessions = nextCardioIsLegacy ? [] : getCardioSessions(newDay.cardioLog);
    const cPrevById = new Map(cPrevSessions.map((s) => [s.id, s]));
    const cAdded = cNextSessions.filter((s) => {
      const p = cPrevById.get(s.id);
      return !p; // edits of an existing session do not re-alert the coach
    });
    if (cAdded.length > 0) {
      events.push({
        type: 'workouts',
        emoji: '🏃',
        text: `אירובי הושלם: ${cAdded.map(formatCardioSession).join(', ')}`,
        date: dateKey,
      });
    } else if (
      nextCardioIsLegacy &&
      newDay.cardioLog &&
      (!prevDay?.cardioLog?.completed ||
        newDay.cardioLog.label !== prevDay.cardioLog.label ||
        newDay.cardioLog.durationMinutes !== prevDay.cardioLog.durationMinutes)
    ) {
      // Legacy single-entry format from a stale client.
      events.push({
        type: 'workouts',
        emoji: '🏃',
        text: `אירובי הושלם: ${newDay.cardioLog.label || 'פעילות אירובית'}${
          newDay.cardioLog.durationMinutes ? ` (${newDay.cardioLog.durationMinutes} דק׳)` : ''
        }`,
        date: dateKey,
      });
    }

    // 4. שתייה (כוסות מים) — מתריע רק בעלייה משמעותית (יעד יומי או כפולה של 4) כדי למנוע ספאם על כל כוס בודדת
    const prevWater = prevDay?.waterCups || 0;
    const nextWater = newDay.waterCups || 0;
    const waterGoal = Math.max(4, newDay.waterGoal || 12);
    if (
      nextWater > prevWater &&
      ((prevWater < waterGoal && nextWater >= waterGoal) ||
        (nextWater >= 4 && nextWater % 4 === 0))
    ) {
      events.push({
        type: 'water',
        emoji: '💧',
        text: `שתייה: ${Number(nextWater.toFixed(1))}/${waterGoal} כוסות מים`,
        date: dateKey,
      });
    }
  }

  return events;
}
