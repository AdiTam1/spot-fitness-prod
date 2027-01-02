import type { DailyLog, LoggedMealEntry, UserRole } from '@/types/nutrition';
import { toLiteItems } from './conflictDetail';
import { buildConflictHistoryEvent, resolveMealPhotos } from './mealHistory';
import { NON_CONTENT_KINDS, isMealStateSnapshot } from './mealHistoryMerge';
import { withConflictEvent } from './mealPhotoHistory';

/**
 * Profile-level saves (`trainee-self-update`, `coach-update-trainee-log`) send every meal of the days they touch
 * exactly as the client knows it, including meals the user never changed. When the client's copy of such a meal is
 * older than the stored one, a plain overwrite silently destroys the other side's edit.
 *
 * Without a dialog on these paths the safe rules are:
 *  - the client meal is UNTOUCHED (it still equals the client's own newest known version) and the server has newer
 *    events  -> keep the stored meal as it is;
 *  - the client changed it AND the server has newer events -> the client's change is accepted (that is what was
 *    sent) but the replaced stored version is kept in the history as a restorable snapshot;
 *  - everything else is accepted unchanged.
 */

const sig = (items: LoggedMealEntry['items'] | undefined, mealTime?: string): string =>
  JSON.stringify([
    toLiteItems(items || []).map((i) => [i.id, i.name, i.grams, i.calories, i.protein, i.carbs, i.fat, i.itemTime || '', i.quantity ?? '', i.unitLabel || '']),
    (mealTime || '').trim(),
  ]);

export type StaleMealDecision = 'accept' | 'keep_stored' | 'accept_and_snapshot';

export function decideStaleMeal(stored: LoggedMealEntry | undefined, incoming: LoggedMealEntry): StaleMealDecision {
  if (!stored) return 'accept';
  // identical content: nothing to protect
  if (sig(stored.items, stored.mealTime) === sig(incoming.items, incoming.mealTime)) return 'accept';

  const clientIds = new Set((Array.isArray(incoming.history) ? incoming.history : []).map((e) => e?.id));
  const unseen = (stored.history || []).filter((e) => e && !clientIds.has(e.id) && !NON_CONTENT_KINDS.has(e.kind));
  if (unseen.length === 0) return 'accept'; // the client has seen everything the server has

  // the client's own newest known version of the meal
  const known = Array.isArray(incoming.history)
    ? [...incoming.history]
        .filter(isMealStateSnapshot)
        .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))[0]
    : undefined;
  if (known && sig(known.itemsSnapshot, known.mealTimeSnapshot) === sig(incoming.items, incoming.mealTime)) {
    return 'keep_stored';
  }
  return 'accept_and_snapshot';
}

export interface OverriddenMeal {
  date: string;
  slotId: string;
  stored: LoggedMealEntry;
}

export function reconcileIncomingLogs(
  stored: Record<string, DailyLog> | undefined,
  incoming: Record<string, DailyLog>
): { logs: Record<string, DailyLog>; overridden: OverriddenMeal[]; keptStored: number } {
  const out: Record<string, DailyLog> = { ...incoming };
  const overridden: OverriddenMeal[] = [];
  let keptStored = 0;
  for (const [date, day] of Object.entries(incoming)) {
    if (!day || date === '__profile_meta' || !day.meals) continue;
    const storedDay = stored?.[date];
    let meals = day.meals;
    for (const [slotId, meal] of Object.entries(day.meals)) {
      const decision = decideStaleMeal(storedDay?.meals?.[slotId], meal);
      if (decision === 'accept') continue;
      const storedMeal = storedDay!.meals[slotId];
      if (meals === day.meals) meals = { ...day.meals };
      if (decision === 'keep_stored') {
        meals[slotId] = storedMeal;
        keptStored += 1;
      } else {
        overridden.push({ date, slotId, stored: storedMeal });
      }
    }
    if (meals !== day.meals) out[date] = { ...day, meals };
  }
  return { logs: out, overridden, keptStored };
}

/** Adds the "replaced version" snapshot events (restorable from the meal history) to the final logs. */
export function appendOverrideEvents(
  logs: Record<string, DailyLog>,
  overridden: OverriddenMeal[],
  actor: { id: string; name: string; role: UserRole },
  nowIso: string
): Record<string, DailyLog> {
  if (overridden.length === 0) return logs;
  const out = { ...logs };
  for (const o of overridden) {
    const day = out[o.date];
    const meal = day?.meals?.[o.slotId];
    if (!day || !meal) continue;
    const ev = buildConflictHistoryEvent({
      kind: 'conflict_override',
      nowIso,
      actor,
      discardedItems: o.stored.items || [],
      discardedMealTime: o.stored.mealTime,
    });
    out[o.date] = { ...day, meals: { ...day.meals, [o.slotId]: withConflictEvent(meal, ev, { photoUrls: resolveMealPhotos(o.stored), photoNote: o.stored.photoNote }) } };
  }
  return out;
}
