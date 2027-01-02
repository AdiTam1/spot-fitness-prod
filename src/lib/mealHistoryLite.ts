import type { DailyLog, LoggedMealEntry, MealHistoryEntry, TraineeProfile } from '@/types/nutrition';
import { isMealStateSnapshot, mergeHistoryLists } from '@/lib/mealHistoryMerge';

/**
 * Meal history in the windowed `/api/data` payload, lite.
 *
 * Every history event stores a full items snapshot (rollback), the AI events also the scan's explanation, photo
 * metas and a retry draft. Up to 45 events per meal, for every meal of the 14-day window, on every sync: most of
 * the payload, and none of it is needed until that meal's page or history tab is open. The lite copy keeps what
 * the list and the save guards use (ids, kinds, actors, times, summaries, deltas) plus the NEWEST items snapshot
 * (the stale-save guard compares the client's newest known version). The meal page loads the full history of
 * that one meal on open (`GET /api/data?mealHistory=1`).
 *
 * Writes can never lose the full data: `rehydrateLiteHistories` (in `updateTraineeAtomic`) swaps every lite event
 * back for the stored one (history is append-only, the stored copy wins on an id collision).
 */

/** Set on a meal whose `history` is the lite copy. */
export const HISTORY_LITE_FLAG = 'historyLite' as const;

function liteEvent(ev: MealHistoryEntry, keepSnapshot: boolean): MealHistoryEntry {
  const {
    itemsSnapshot,
    itemChanges,
    aiDetail,
    photosSnapshot: _photos,
    photoNoteSnapshot: _note,
    ...rest
  } = ev;
  const out: MealHistoryEntry = { ...rest, lite: true };
  if (keepSnapshot && Array.isArray(itemsSnapshot)) out.itemsSnapshot = itemsSnapshot;
  if (Array.isArray(itemChanges) && itemChanges.length > 0) {
    out.itemChanges = itemChanges.map(({ removedItem: _r, ...c }) => c);
  }
  if (aiDetail) {
    out.aiDetail = {
      mode: aiDetail.mode,
      ...(aiDetail.jobId ? { jobId: aiDetail.jobId } : {}),
      ...(aiDetail.engine ? { engine: aiDetail.engine } : {}),
      ...(aiDetail.isFallback ? { isFallback: aiDetail.isFallback } : {}),
      // A flag instead of the text: the meal page knows a scan has an explanation before loading it.
      ...(aiDetail.explanation ? { hasExplanation: true } : {}),
    };
  }
  return out;
}

export function liteMealHistory(history: MealHistoryEntry[] | undefined): MealHistoryEntry[] | undefined {
  if (!Array.isArray(history) || history.length === 0) return history;
  // newest event that has a snapshot, by time (the array is newest-first but do not rely on it)
  let newestSnapId = '';
  let newestTs = '';
  for (const ev of history) {
    if (ev && isMealStateSnapshot(ev) && String(ev.timestamp || '') >= newestTs) {
      newestTs = String(ev.timestamp || '');
      newestSnapId = ev.id;
    }
  }
  return history.map((ev) => (ev && ev.id ? liteEvent(ev, ev.id === newestSnapId) : ev));
}

export function liteMeal(meal: LoggedMealEntry): LoggedMealEntry {
  if (!Array.isArray(meal.history) || meal.history.length === 0) return meal;
  return { ...meal, history: liteMealHistory(meal.history), [HISTORY_LITE_FLAG]: true };
}

/** The trainee as the windowed sync sends it: every meal's history lite. */
export function liteTraineeHistories(trainee: TraineeProfile): TraineeProfile {
  return { ...trainee, logs: liteLogs(trainee.logs) };
}

/** Days as the sync endpoints send them (window, month range, one day): every meal's history lite. */
export function liteLogs(logs: TraineeProfile['logs'] | undefined): TraineeProfile['logs'] {
  if (!logs) return logs as unknown as TraineeProfile['logs'];
  const out: Record<string, DailyLog> = {};
  for (const [date, day] of Object.entries(logs)) {
    if (!day || typeof day !== 'object' || date === '__profile_meta' || !day.meals) {
      out[date] = day;
      continue;
    }
    const meals: DailyLog['meals'] = {};
    for (const [slotId, meal] of Object.entries(day.meals)) {
      meals[slotId] = meal && typeof meal === 'object' ? liteMeal(meal) : meal;
    }
    out[date] = { ...day, meals };
  }
  return out;
}

function mealHasLite(meal: LoggedMealEntry | undefined): boolean {
  if (!meal) return false;
  if ((meal as LoggedMealEntry & { historyLite?: boolean }).historyLite) return true;
  return Array.isArray(meal.history) && meal.history.some((e) => e && e.lite === true);
}

/**
 * Before a trainee is written: any meal carrying a lite history (a client sent back what the sync gave it) gets
 * the stored events back. Events the client added are kept; the stored copy wins on an id collision.
 * Returns the same object when nothing was lite.
 */
export function rehydrateLiteHistories(prev: TraineeProfile | null | undefined, next: TraineeProfile): TraineeProfile {
  const logs = next.logs;
  if (!logs) return next;
  let changed = false;
  const out: Record<string, DailyLog> = { ...logs };
  for (const [date, day] of Object.entries(logs)) {
    if (!day || typeof day !== 'object' || date === '__profile_meta' || !day.meals) continue;
    let meals: DailyLog['meals'] | null = null;
    for (const [slotId, meal] of Object.entries(day.meals)) {
      if (!mealHasLite(meal)) continue;
      const stored = prev?.logs?.[date]?.meals?.[slotId];
      const merged = mergeHistoryLists(stored?.history, meal.history) || [];
      // an event that exists only as a lite copy (stored one gone, e.g. past the 45 cap) loses the marker only
      const clean = merged.map((e) => {
        if (!e?.lite) return e;
        const { lite: _l, ...rest } = e;
        return rest as MealHistoryEntry;
      });
      const { historyLite: _f, ...restMeal } = meal as LoggedMealEntry & { historyLite?: boolean };
      meals = meals || { ...day.meals };
      meals[slotId] = { ...restMeal, history: clean.length ? clean : undefined };
      changed = true;
    }
    if (meals) out[date] = { ...day, meals };
  }
  return changed ? { ...next, logs: out } : next;
}
