import type { LoggedFoodItem, LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';

/**
 * Which photos and which text came with which food. Nothing on an item says so, but every AI scan leaves a history
 * event with the photos sent, the text typed and the items it added. Needs the full history (not the lite copy).
 */
export interface MealUpload {
  /** ids of the items and of their ingredients */
  itemIds: Set<string>;
  /** keys of `photoStore` */
  photoHashes: Set<string>;
  text: string;
}

const SCAN_KINDS = new Set(['ai_analyze', 'ai_clarify', 'ai_adjust', 'coach_ai']);

const withParts = (item: LoggedFoodItem): string[] => [item.id, ...(item.components || []).map((c) => c.id)];

export function mealUploads(history: MealHistoryEntry[] | undefined): MealUpload[] {
  const uploads = new Map<string, MealUpload>();
  const scans = (history || [])
    .filter((ev) => ev?.aiDetail && SCAN_KINDS.has(ev.kind))
    .reverse() // stored newest first
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  for (const ev of scans) {
    const ai = ev.aiDetail!;
    const hashes = (ai.photos || []).map((p) => p.hash);
    const snapshot = new Map((ev.itemsSnapshot || []).map((it) => [it.id, withParts(it)]));
    const idsOf = (kind: string) =>
      (ev.itemChanges || [])
        .filter((c) => c.changeKind === kind && !c.movedOutOfItemId && !c.movedIntoItemId && !c.ungrouped)
        .map((c) => ({ id: c.itemId, all: snapshot.get(c.itemId) || (c.removedItem ? withParts(c.removedItem) : [c.itemId]) }));
    const added = idsOf('added').flatMap((c) => c.all);

    if (ai.mode !== 'adjust' && ev.kind !== 'ai_adjust') {
      // a label clarification is the second half of the same job
      const key = ai.jobId || ev.id;
      const up = uploads.get(key) || { itemIds: new Set(), photoHashes: new Set(), text: '' };
      added.forEach((id) => up.itemIds.add(id));
      hashes.forEach((h) => up.photoHashes.add(h));
      up.text = up.text || (ai.prompt || '').trim();
      uploads.set(key, up);
      continue;
    }

    // A correction sends all the photos of the meal again and may replace items: the new ones take the place of the
    // old ones. Only a photo that was not there before is a new upload.
    const before = [...uploads.values()];
    const updated = idsOf('updated');
    const removed = idsOf('removed').flatMap((c) => c.all);
    const replacedIn = before.filter((up) => removed.some((id) => up.itemIds.has(id)));
    const heirs = replacedIn.length > 0 ? replacedIn : before.filter((up) => hashes.some((h) => up.photoHashes.has(h)));
    for (const up of heirs) added.forEach((id) => up.itemIds.add(id));
    for (const up of before) for (const c of updated) if (up.itemIds.has(c.id)) c.all.forEach((id) => up.itemIds.add(id));
    const fresh = hashes.filter((h) => !before.some((up) => up.photoHashes.has(h)));
    if (fresh.length > 0) {
      const touched = [...added, ...updated.flatMap((c) => c.all)];
      uploads.set(ev.id, { itemIds: new Set(touched.length > 0 ? touched : [...snapshot.values()].flat()), photoHashes: new Set(fresh), text: '' });
    }
  }
  return [...uploads.values()];
}

/**
 * What goes along with the picked food without being asked. The whole meal: every photo and the description. A part
 * of it: a photo only when ALL the food still in the meal from the same upload is picked, and the description only
 * when it is the text of such an upload. A photo or text that no upload explains goes only with the whole meal.
 */
export function goesAlong(
  meal: Pick<LoggedMealEntry, 'history' | 'photoStore'> | undefined,
  current: { items: LoggedFoodItem[]; photos: string[]; note?: string },
  pickedIds: ReadonlySet<string>
): { photos: string[]; note?: string } {
  const { items, photos } = current;
  const note = current.note?.trim() || undefined;
  const live = new Set(items.flatMap(withParts));
  const taken = new Set<string>();
  for (const it of items) {
    const comps = it.components || [];
    if (pickedIds.has(it.id) || (comps.length > 0 && comps.every((c) => pickedIds.has(c.id)))) withParts(it).forEach((id) => taken.add(id));
    else for (const c of comps) if (pickedIds.has(c.id)) taken.add(c.id);
  }
  if (taken.size === 0) return { photos: [] };
  if (items.every((it) => taken.has(it.id))) return { photos, note };

  const uploads = mealUploads(meal?.history)
    .map((up) => ({ ...up, liveIds: [...up.itemIds].filter((id) => live.has(id)) }))
    .filter((up) => up.liveIds.length > 0);
  const complete = (ups: typeof uploads) => ups.length > 0 && ups.every((up) => up.liveIds.every((id) => taken.has(id)));
  const store = Object.entries(meal?.photoStore || {});
  return {
    photos: photos.filter((url) => complete(uploads.filter((up) => store.some(([h, u]) => u === url && up.photoHashes.has(h))))),
    note: note && complete(uploads.filter((up) => up.text === note)) ? note : undefined,
  };
}
