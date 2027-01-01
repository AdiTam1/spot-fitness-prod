import type { MealHistoryEntry } from '@/types/nutrition';
import { mergeHistoryLists } from '@/lib/mealHistoryMerge';

/**
 * Full meal histories loaded this session (the sync sends lite ones, see mealHistoryLite.ts). Stored events never
 * change, so a cached event is never stale: a new download is needed only for a lite event that is not here yet.
 * Keeps Vercel transfer down: no download for a meal whose events are all known.
 */
const MAX_MEALS = 30;

interface CachedHistory {
  history: MealHistoryEntry[];
  /** lite event ids the last answer was asked for: an event the server no longer has is not asked for again */
  askedFor: string;
}

const cache = new Map<string, CachedHistory>();

export function mealHistoryCacheKey(traineeId: string, date: string, mealSlotId: string): string {
  return `${traineeId}|${date}|${mealSlotId}`;
}

const liteIds = (history: MealHistoryEntry[] | undefined): string =>
  (history || [])
    .filter((e) => e?.lite)
    .map((e) => e.id)
    .sort()
    .join(',');

export function putFullMealHistory(key: string, history: MealHistoryEntry[], requestedWith?: MealHistoryEntry[]): void {
  cache.delete(key); // re-insert as the newest
  cache.set(key, { history: history.filter((e) => e && !e.lite), askedFor: liteIds(requestedWith) });
  while (cache.size > MAX_MEALS) cache.delete(cache.keys().next().value!);
}

/** True when the client only has the lite copy of some event of this meal. */
export function needsFullMealHistory(key: string, clientHistory: MealHistoryEntry[] | undefined): boolean {
  const lite = (clientHistory || []).filter((e) => e?.lite);
  if (lite.length === 0) return false;
  const hit = cache.get(key);
  if (!hit) return true;
  const known = new Set(hit.history.map((e) => e.id));
  return lite.some((e) => !known.has(e.id)) && hit.askedFor !== liteIds(clientHistory);
}

/** The client's history with every event that was loaded in full; the rest stays lite. */
export function withFullMealHistory(key: string, clientHistory: MealHistoryEntry[] | undefined): MealHistoryEntry[] | undefined {
  const hit = cache.get(key);
  return hit ? mergeHistoryLists(hit.history, clientHistory) : clientHistory;
}

/** On logout: another account on this device must not see it. */
export function clearMealHistoryCache(): void {
  cache.clear();
}
