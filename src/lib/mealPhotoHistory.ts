import type { DailyLog, LoggedMealEntry, MealHistoryEntry, TraineeProfile } from '@/types/nutrition';
import {
  formatHebrewTimeLabel,
  mergePhotoRegistries,
  prependHistoryEvent,
  registerMealPhotos,
  resolveMealPhotos,
  stripTransientCoachBadges,
} from '@/lib/mealHistory';
import { MAX_MEAL_HISTORY_ENTRIES_MERGED, isMealStateSnapshot } from '@/lib/mealHistoryMerge';

/**
 * Complete versions in the meal history (docs/specs/MEAL_HISTORY_FIX_SPEC.md).
 *
 * `meal.photoStore` is the photo registry of the meal: key -> storage URL, every photo that the meal OR one of its
 * history events uses, once. Events only hold keys (`photosSnapshot`), so a photo is never copied and keeps working
 * when an inline image is moved to storage (mediaOffload replaces the URL inside the registry).
 */

const noteOf = (meal?: LoggedMealEntry): string => (meal?.photoNote || '').trim();

/** The whole meal as it was at `ev`. What an old event did not record (photos, description) stays as it is now. */
export function mealStateAt(meal: LoggedMealEntry, ev: MealHistoryEntry): Partial<LoggedMealEntry> {
  const out: Partial<LoggedMealEntry> = {
    items: stripTransientCoachBadges(ev.itemsSnapshot || []),
    // undefined = the event predates time tracking (keep the current time); '' = the time was cleared
    mealTime: (ev.mealTimeSnapshot !== undefined ? ev.mealTimeSnapshot : meal.mealTime) || undefined,
  };
  if (ev.photosSnapshot) {
    const urls = ev.photosSnapshot.map((k) => meal.photoStore?.[k]).filter((u): u is string => Boolean(u));
    out.photoDataUrls = urls;
    out.photoDataUrl = urls[0];
  }
  if (ev.photoNoteSnapshot !== undefined) out.photoNote = ev.photoNoteSnapshot || undefined;
  return out;
}

/** Adds a conflict event, with the photos and description of the version that was set aside. */
export function withConflictEvent(
  meal: LoggedMealEntry,
  ev: MealHistoryEntry,
  setAside: { photoUrls: string[]; photoNote?: string }
): LoggedMealEntry {
  const reg = registerMealPhotos(meal.photoStore, setAside.photoUrls);
  return {
    ...meal,
    ...(Object.keys(reg.store).length > 0 ? { photoStore: reg.store } : {}),
    history: prependHistoryEvent(meal.history, {
      ...ev,
      photosSnapshot: reg.keys,
      photoNoteSnapshot: String(setAside.photoNote || '').trim().slice(0, 1000),
    }),
  };
}

function sealMeal(prev: LoggedMealEntry | undefined, next: LoggedMealEntry): LoggedMealEntry {
  // A field the client left out is unchanged, never "deleted" (granular saves omit both to save transfer).
  const history = next.history === undefined ? prev?.history : next.history;
  const nextPhotos = Array.isArray(next.photoDataUrls)
    ? resolveMealPhotos(next)
    : Array.isArray(prev?.photoDataUrls)
    ? [...new Set([...(next.photoDataUrl ? [next.photoDataUrl] : []), ...resolveMealPhotos(prev)])]
    : resolveMealPhotos(next);

  const before = registerMealPhotos(mergePhotoRegistries(prev?.photoStore, next.photoStore), resolveMealPhotos(prev));
  const live = registerMealPhotos(before.store, nextPhotos);

  const known = new Set((prev?.history || []).map((e) => e.id));
  const fresh = (history || []).filter((e) => e?.id && !known.has(e.id));
  const newest = fresh.find(isMealStateSnapshot);
  let sealed = history;
  if (newest && history) {
    sealed = history.map((e) => {
      if (known.has(e.id) || !isMealStateSnapshot(e)) return e;
      if (e === newest) return { ...e, photosSnapshot: live.keys, photoNoteSnapshot: noteOf(next) };
      // several new events in one save (offline queue): only the newest one matches the saved photos
      const { photosSnapshot: _p, photoNoteSnapshot: _n, ...rest } = e;
      return rest;
    });
    const lastVersion = (prev?.history || []).find(isMealStateSnapshot);
    // what the meal had just before this save, when no version says so (older events, or a write without an event)
    const unrecorded =
      (before.keys.length > 0 || noteOf(prev) !== '') &&
      (before.keys.join() !== lastVersion?.photosSnapshot?.join() || noteOf(prev) !== (lastVersion?.photoNoteSnapshot ?? ''));
    if (prev && ((!lastVersion && (prev.items || []).length > 0) || unrecorded)) {
      const oldestNew = fresh[fresh.length - 1];
      const timestamp = new Date((Date.parse(oldestNew.timestamp) || Date.now()) - 1).toISOString();
      const baseline: MealHistoryEntry = {
        id: `mh-base-${oldestNew.id}`.slice(0, 80),
        timestamp,
        timeLabel: formatHebrewTimeLabel(timestamp),
        kind: 'baseline',
        actorId: '',
        actorName: '',
        actorRole: 'trainee',
        summary: 'המצב לפני השינוי',
        itemsSnapshot: stripTransientCoachBadges(prev.items || []),
        mealTimeSnapshot: prev.mealTime ?? '',
        photosSnapshot: before.keys,
        photoNoteSnapshot: noteOf(prev),
      };
      const at = sealed.findIndex((e) => e.id === oldestNew.id);
      sealed = [...sealed.slice(0, at + 1), baseline, ...sealed.slice(at + 1)];
    }
    // newest first: past the limit the OLDEST version leaves (owner decision)
    sealed = sealed.slice(0, MAX_MEAL_HISTORY_ENTRIES_MERGED);
  }

  const used = new Set<string>([...live.keys, ...(next.photoMetas || []).map((m) => m?.hash)]);
  for (const e of sealed || []) {
    for (const k of e?.photosSnapshot || []) used.add(k);
    for (const p of e?.aiDetail?.photos || []) used.add(p?.hash);
  }
  const registry = Object.fromEntries(Object.entries(live.store).filter(([k]) => used.has(k)));
  const hasRegistry = Object.keys(registry).length > 0;

  const { photoStore: _store, history: _history, ...rest } = next;
  return {
    ...rest,
    // The list is written whenever there is a registry: without it a reader would take every registry photo as live.
    ...(hasRegistry || live.urls.length > 0 ? { photoDataUrl: live.urls[0], photoDataUrls: live.urls } : {}),
    ...(hasRegistry ? { photoStore: registry } : {}),
    ...(sealed !== undefined ? { history: sealed } : {}),
  };
}

/**
 * Runs at the write points of a trainee row, after `rehydrateLiteHistories`: every CHANGED meal is stored with its
 * whole history, a complete photo registry, and its new version event stamped with photos + description. Computed here
 * from the saved meal, never taken from a client. Meals that did not change are skipped by reference.
 */
export function sealMealHistories(prev: TraineeProfile | null | undefined, next: TraineeProfile): TraineeProfile {
  if (!next.logs || next.logs === prev?.logs) return next;
  let out: Record<string, DailyLog> | null = null;
  for (const [date, day] of Object.entries(next.logs)) {
    const was = prev?.logs?.[date];
    if (!day || typeof day !== 'object' || day === was || date === '__profile_meta' || !day.meals) continue;
    if (day.meals === was?.meals) continue;
    let meals: DailyLog['meals'] | null = null;
    for (const [slotId, meal] of Object.entries(day.meals)) {
      const stored = was?.meals?.[slotId];
      if (!meal || typeof meal !== 'object' || meal === stored) continue;
      meals = meals || { ...day.meals };
      meals[slotId] = sealMeal(stored, meal);
    }
    if (meals) {
      out = out || { ...next.logs };
      out[date] = { ...day, meals };
    }
  }
  return out ? { ...next, logs: out } : next;
}
