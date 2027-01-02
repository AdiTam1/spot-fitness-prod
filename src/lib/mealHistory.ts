import { MAX_MEAL_HISTORY_ENTRIES_MERGED, mergeHistoryLists } from '@/lib/mealHistoryMerge';
import { historyTime } from '@/lib/historyTime';
import {
  CoachDeletedItemNotice,
  LoggedFoodItem,
  LoggedMealEntry,
  MealHistoryAiDetail,
  MealHistoryEntry,
  MealHistoryEventKind,
  MealHistoryItemChange,
  PhotoAngleKind,
  SubmittedMealPhotoMeta,
  UserRole,
} from '@/types/nutrition';

const MAX_MEAL_PHOTO_STORE_ENTRIES = 20;

export function computeShortPhotoHash(dataUrl: string): string {
  if (!dataUrl) return 'img_empty';
  let h = 2166136261;
  const step = Math.max(1, Math.floor(dataUrl.length / 256));
  for (let i = 0; i < dataUrl.length; i += step) {
    h ^= dataUrl.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `img_${dataUrl.length.toString(36)}_${(h >>> 0).toString(36)}`;
}

export function formatHebrewTimeLabel(iso = new Date().toISOString()): string {
  try {
    return new Date(iso).toLocaleTimeString('he-IL', {
      timeZone: 'Asia/Jerusalem',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '12:00';
  }
}

export function stripTransientCoachBadges(
  items: LoggedFoodItem[]
): LoggedFoodItem[] {
  return (items || []).map((item) => {
    const cleanComps = item.components?.length
      ? stripTransientCoachBadges(item.components)
      : undefined;
    return {
      ...item,
      coachBadge: undefined,
      coachPrevSummary: undefined,
      coachEditedAt: undefined,
      coachEditedBy: undefined,
      ...(cleanComps ? { components: cleanComps } : {}),
    };
  });
}

/**
 * The trainee saw the coach's changes to this meal: badges and banner off, and the removals seen so far stop counting
 * as unseen. The pending removals themselves stay: they drive the app's "removed by the coach, tap to restore" cards.
 */
export function markCoachMealEditsSeen(meal: LoggedMealEntry, nowIso: string): LoggedMealEntry {
  const cleared = clearCoachEditBadgesOnMeal(meal);
  const state = cleared.coachEditState ?? { unreadBanner: false, unreadBadges: false, lastCoachName: '', lastEditedAt: nowIso, summaryText: '' };
  return { ...cleared, coachEditState: { ...state, removedSeenAt: nowIso } };
}

/** Dismisses the coach-change alerts of one meal, as the app does when the meal's badges are cleared. */
export function dismissCoachMealAlerts<T extends { coachMealAlerts?: { date: string; mealSlotId: string; dismissed?: boolean; shownOnJournalVisit?: boolean }[] }>(
  t: T,
  date: string,
  slotId: string
): T {
  if (!t.coachMealAlerts?.some((a) => a.date === date && a.mealSlotId === slotId && !a.dismissed)) return t;
  return {
    ...t,
    coachMealAlerts: t.coachMealAlerts.map((a) => (a.date === date && a.mealSlotId === slotId ? { ...a, dismissed: true, shownOnJournalVisit: true } : a)),
  };
}

export function clearCoachEditBadgesOnMeal(
  meal: LoggedMealEntry
): LoggedMealEntry {
  return {
    ...meal,
    items: stripTransientCoachBadges(meal.items || []),
    coachEditState: meal.coachEditState
      ? {
          ...meal.coachEditState,
          unreadBadges: false,
          unreadBanner: false,
        }
      : undefined,
  };
}

export function mergeMealPhotoStore(
  existingStore: Record<string, string> | undefined,
  photos: {
    dataUrl: string;
    angle?: PhotoAngleKind;
    labelProductName?: string;
  }[]
): {
  photoStore: Record<string, string>;
  metas: SubmittedMealPhotoMeta[];
} {
  const nextStore: Record<string, string> = { ...(existingStore || {}) };
  const metas: SubmittedMealPhotoMeta[] = [];

  for (const p of photos) {
    if (!p?.dataUrl) continue;
    // a photo already in the registry keeps its key (after an offload its URL no longer hashes to it)
    let hash = Object.keys(nextStore).find((k) => nextStore[k] === p.dataUrl) || computeShortPhotoHash(p.dataUrl);
    // The short hash samples the data URL: if a DIFFERENT image already owns it, store this one under a suffixed key
    // instead of silently keeping the old photo (existing keys stay valid, they are never recomputed).
    for (let n = 2; nextStore[hash] && nextStore[hash] !== p.dataUrl && n < 50; n++) {
      hash = `${computeShortPhotoHash(p.dataUrl)}_${n}`;
    }
    if (!nextStore[hash]) {
      nextStore[hash] = p.dataUrl;
    }
    metas.push({
      hash,
      angle: p.angle || 'unset',
      ...(p.labelProductName?.trim()
        ? { labelProductName: p.labelProductName.trim().slice(0, 80) }
        : {}),
    });
  }

  const keys = Object.keys(nextStore);
  if (keys.length > MAX_MEAL_PHOTO_STORE_ENTRIES) {
    const referencedInCurrent = new Set(metas.map((m) => m.hash));
    for (const k of keys) {
      if (Object.keys(nextStore).length <= MAX_MEAL_PHOTO_STORE_ENTRIES) break;
      if (!referencedInCurrent.has(k)) {
        delete nextStore[k];
      }
    }
  }

  return { photoStore: nextStore, metas };
}

/** What the user said about a photo (angle, nutrition label of which product). Keyed by the photo itself. */
export interface PhotoLabel {
  dataUrl: string;
  angle: PhotoAngleKind;
  labelProductName?: string;
}

/** The metas of the newest photos, plus those of older photos that they do not mention. */
export function keepPhotoMetas(
  older: SubmittedMealPhotoMeta[] | undefined,
  newer: SubmittedMealPhotoMeta[] | undefined
): SubmittedMealPhotoMeta[] | undefined {
  if (!older?.length || !newer?.length) return newer?.length ? newer : older;
  const known = new Set(newer.map((m) => m.hash));
  return [...newer, ...older.filter((m) => !known.has(m.hash))].slice(0, MAX_MEAL_PHOTO_STORE_ENTRIES);
}

/** The labels of these photos, for the ones that have any. */
export function photoLabelsOf(
  meal: Pick<LoggedMealEntry, 'photoStore' | 'photoMetas' | 'history'> | undefined,
  urls: string[]
): PhotoLabel[] {
  // the scan event remembers the label also when the meal's own list was replaced by a later scan
  const metas = [...(meal?.photoMetas || []), ...(meal?.history || []).flatMap((ev) => ev?.aiDetail?.photos || [])];
  const store = Object.entries(meal?.photoStore || {});
  return urls.flatMap((dataUrl) => {
    const hashes = store.filter(([, u]) => u === dataUrl).map(([h]) => h);
    const meta = metas.find((m) => hashes.includes(m.hash) && (m.angle !== 'unset' || m.labelProductName));
    return meta ? [{ dataUrl, angle: meta.angle, ...(meta.labelProductName ? { labelProductName: meta.labelProductName } : {}) }] : [];
  });
}

/** The fields that make `labels` known on a meal the photos were moved or copied to. */
export function photoLabelFields(
  meal: Pick<LoggedMealEntry, 'photoStore' | 'photoMetas'> | undefined,
  labels: PhotoLabel[]
): Pick<LoggedMealEntry, 'photoStore' | 'photoMetas'> {
  if (labels.length === 0) return {};
  const { photoStore, metas } = mergeMealPhotoStore(meal?.photoStore, labels);
  return { photoStore, photoMetas: keepPhotoMetas(meal?.photoMetas, metas) };
}

function sumMacros(items: LoggedFoodItem[]) {
  let calories = 0;
  let protein = 0;
  let carbs = 0;
  let fat = 0;
  for (const it of items || []) {
    calories += Number(it?.macros?.calories) || 0;
    protein += Number(it?.macros?.protein) || 0;
    carbs += Number(it?.macros?.carbs) || 0;
    fat += Number(it?.macros?.fat) || 0;
  }
  return {
    calories: Math.round(calories),
    protein: Math.round(protein * 10) / 10,
    carbs: Math.round(carbs * 10) / 10,
    fat: Math.round(fat * 10) / 10,
  };
}

export function formatItemBrief(item: LoggedFoodItem): string {
  const grams = Math.round(Number(item.grams) || 0);
  const kcal = Math.round(Number(item.macros?.calories) || 0);
  const compCount = item.components?.length || 0;
  const compText = compCount > 0 ? ` · ${compCount} מרכיבים` : '';
  return `${grams}g · ${kcal} קק״ל${compText}`;
}

function itemContentSignature(item: LoggedFoodItem): string {
  const comps = (item.components || [])
    .map((c) => `${c.id}:${c.name}:${Math.round((Number(c.grams) || 0) * 10)}:${Math.round(Number(c.macros?.calories) || 0)}:${c.itemTime || ''}`)
    .sort() // order alone is not a change (matches the rollback comparison)
    .join('|');
  return [
    (item.name || '').trim(),
    Math.round((Number(item.grams) || 0) * 10),
    Math.round((Number(item.quantity) || 0) * 10),
    item.unitLabel || '',
    Math.round(Number(item.macros?.calories) || 0),
    Math.round((Number(item.macros?.protein) || 0) * 10),
    Math.round((Number(item.macros?.carbs) || 0) * 10),
    Math.round((Number(item.macros?.fat) || 0) * 10),
    item.itemTime || '',
    comps,
  ].join('::');
}

const TIME_CLEARED_TEXT = 'השעה חזרה לברירת המחדל';

/** The line of an event as shown. Events stored before 2027-01 say "שעה ← 12:30" also when nobody changed the time. */
export function historySummaryText(ev: Pick<MealHistoryEntry, 'summary'>): string {
  const parts = String(ev.summary || '').split(' · ');
  const rest = parts.filter((p) => !p.startsWith('שעה ← '));
  if (rest.length === parts.length || rest.length > 0) return rest.join(' · ');
  const time = parts[0].slice('שעה ← '.length);
  return time === 'ברירת מחדל' ? TIME_CLEARED_TEXT : `נקבעה שעת הארוחה: ${time}`;
}

/**
 * The items of a version that its change lines do not already show. `unchanged` = the same as in the version before;
 * `other` = there is nothing to compare with, or the item differs although no change line says so.
 */
export function splitVersionItems(
  ev: MealHistoryEntry,
  older: MealHistoryEntry | undefined
): { unchanged: LoggedFoodItem[]; other: LoggedFoodItem[] } {
  const listed = new Set((ev.itemChanges || []).filter((c) => c.changeKind !== 'removed').map((c) => c.itemId));
  const rest = (ev.itemsSnapshot || []).filter((it) => !listed.has(it.id));
  const comparable = ev.kind !== 'baseline' && ev.kind !== 'conflict_override' && ev.kind !== 'conflict_discard';
  if (!comparable || (!older?.itemsSnapshot && !ev.itemChanges?.length)) return { unchanged: [], other: rest };
  const before = older?.itemsSnapshot && new Map(older.itemsSnapshot.map((it) => [it.id, itemContentSignature(it)]));
  const same = (it: LoggedFoodItem) => !before || before.get(it.id) === itemContentSignature(it);
  return { unchanged: rest.filter(same), other: rest.filter((it) => !same(it)) };
}

export function computeMealItemChanges(
  prevItems: LoggedFoodItem[],
  nextItems: LoggedFoodItem[]
): MealHistoryItemChange[] {
  const prevById = new Map((prevItems || []).map((it) => [it.id, it]));
  const nextById = new Map((nextItems || []).map((it) => [it.id, it]));
  const changes: MealHistoryItemChange[] = [];

  // Dish edits keep item ids (src/lib/compositeDishes.ts): a top-level item that disappears and shows up as a NEW
  // component of a dish was moved into it (grouping), and a component that shows up as a new top-level item was
  // taken out of its dish (ungroup / extract). Neither is a delete + add.
  const prevComponentOwner = new Map<string, LoggedFoodItem>();
  for (const it of prevItems || []) for (const c of it.components || []) if (!prevComponentOwner.has(c.id)) prevComponentOwner.set(c.id, it);
  const nextComponentIds = new Set<string>();
  const nextComponentOwner = new Map<string, LoggedFoodItem>();
  for (const it of nextItems || []) {
    for (const c of it.components || []) {
      nextComponentIds.add(c.id);
      if (!prevComponentOwner.has(c.id) && !nextComponentOwner.has(c.id)) nextComponentOwner.set(c.id, it);
    }
  }
  const movedOutOf = (id: string): LoggedFoodItem | undefined =>
    !prevById.has(id) && !nextComponentIds.has(id) ? prevComponentOwner.get(id) : undefined;

  for (const nextIt of nextItems || []) {
    const prevIt = prevById.get(nextIt.id);
    const outOf = prevIt ? undefined : movedOutOf(nextIt.id);
    if (outOf) {
      changes.push({
        itemId: nextIt.id,
        name: nextIt.name,
        changeKind: 'added',
        summary: `הוצא מהמנה "${outOf.name}" (${formatItemBrief(nextIt)})`,
        movedOutOfItemId: outOf.id,
        movedOutOfName: outOf.name,
      });
      continue;
    }
    if (!prevIt) {
      changes.push({
        itemId: nextIt.id,
        name: nextIt.name,
        changeKind: 'added',
        summary: formatItemBrief(nextIt),
      });
    } else if (itemContentSignature(prevIt) !== itemContentSignature(nextIt)) {
      let summary = formatItemBrief(nextIt);
      let prevSummary = formatItemBrief(prevIt);
      if (summary === prevSummary) {
        if ((prevIt.itemTime || '') !== (nextIt.itemTime || '')) {
          summary = `${summary} · שעה ${nextIt.itemTime || 'ברירת מחדל'}`;
          prevSummary = `${prevSummary} · שעה ${prevIt.itemTime || 'ברירת מחדל'}`;
        } else if (
          Math.round((Number(prevIt.macros?.protein) || 0) * 10) !==
            Math.round((Number(nextIt.macros?.protein) || 0) * 10) ||
          Math.round((Number(prevIt.macros?.carbs) || 0) * 10) !==
            Math.round((Number(nextIt.macros?.carbs) || 0) * 10) ||
          Math.round((Number(prevIt.macros?.fat) || 0) * 10) !==
            Math.round((Number(nextIt.macros?.fat) || 0) * 10)
        ) {
          summary = `${summary} (ח׳ ${nextIt.macros?.protein ?? 0}g · פ׳ ${nextIt.macros?.carbs ?? 0}g · ש׳ ${nextIt.macros?.fat ?? 0}g)`;
          prevSummary = `${prevSummary} (ח׳ ${prevIt.macros?.protein ?? 0}g · פ׳ ${prevIt.macros?.carbs ?? 0}g · ש׳ ${prevIt.macros?.fat ?? 0}g)`;
        } else if ((prevIt.unitLabel || '') !== (nextIt.unitLabel || '')) {
          summary = `${summary} · ${nextIt.unitLabel || '—'}`;
          prevSummary = `${prevSummary} · ${prevIt.unitLabel || '—'}`;
        } else if ((prevIt.name || '').trim() !== (nextIt.name || '').trim()) {
          summary = `${summary} · ${nextIt.name}`;
          prevSummary = `${prevSummary} · ${prevIt.name}`;
        }
      }
      changes.push({
        itemId: nextIt.id,
        name: nextIt.name,
        changeKind: 'updated',
        summary,
        prevSummary,
      });
    }
  }

  for (const prevIt of prevItems || []) {
    if (!nextById.has(prevIt.id)) {
      const owner = nextComponentOwner.get(prevIt.id);
      // a dish whose components are now top-level items was split, not deleted (restoring it would count them twice)
      const split = !owner && (prevIt.components || []).some((c) => nextById.has(c.id) && !prevById.has(c.id));
      if (split) {
        changes.push({
          itemId: prevIt.id,
          name: prevIt.name,
          changeKind: 'removed',
          summary: 'פורקה למרכיבים',
          prevSummary: formatItemBrief(prevIt),
          ungrouped: true,
        });
        continue;
      }
      if (owner) {
        changes.push({
          itemId: prevIt.id,
          name: prevIt.name,
          changeKind: 'removed',
          summary: `הועבר למנה "${owner.name}"`,
          prevSummary: formatItemBrief(prevIt),
          movedIntoItemId: owner.id,
          movedIntoName: owner.name,
        });
        continue;
      }
      changes.push({
        itemId: prevIt.id,
        name: prevIt.name,
        changeKind: 'removed',
        summary: `הוסר (${formatItemBrief(prevIt)})`,
        prevSummary: formatItemBrief(prevIt),
        removedItem: stripTransientCoachBadges([prevIt])[0],
      });
    }
  }

  return changes;
}

/** `MealHistoryEntry.deviceId` of edits made through an MCP agent (any agent: they are one "other device" to the app). */
export const AGENT_DEVICE_ID = 'agent';

/** A client-supplied install id: 8-64 chars of [A-Za-z0-9_-]; anything else is dropped (no device tracking). */
export function sanitizeDeviceId(raw: unknown): string {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : '';
}

export function appendMealHistoryEntry(
  prevMeal: LoggedMealEntry | undefined,
  nextItems: LoggedFoodItem[],
  params: {
    id?: string;
    timestamp?: string;
    kind: MealHistoryEventKind;
    actorId: string;
    actorName: string;
    actorRole: UserRole;
    summary?: string;
    prevMealTime?: string;
    nextMealTime?: string;
    aiDetail?: MealHistoryAiDetail;
    includeSnapshot?: boolean;
    /** the writing install (see MealHistoryEntry.deviceId) */
    deviceId?: string;
  }
): {
  history: MealHistoryEntry[];
  entry: MealHistoryEntry | null;
  itemChanges: MealHistoryItemChange[];
} {
  const prevItems = prevMeal?.items || [];
  const itemChanges = computeMealItemChanges(prevItems, nextItems);
  // A caller that does not pass `nextMealTime` at all does not touch the time. Passing the key with
  // `undefined`/'' means "no explicit time" (cleared), which IS a change when a time was set.
  const timeProvided = 'nextMealTime' in params;
  const mealTimeChanged =
    timeProvided &&
    (params.nextMealTime || '') !== (params.prevMealTime ?? prevMeal?.mealTime ?? '');

  if (
    itemChanges.length === 0 &&
    !mealTimeChanged &&
    !params.aiDetail &&
    params.kind !== 'coach_feedback' &&
    params.kind !== 'ai_failed' &&
    params.kind !== 'rollback_snapshot'
  ) {
    return {
      history: prevMeal?.history || [],
      entry: null,
      itemChanges: [],
    };
  }

  const prevTotals = sumMacros(prevItems);
  const nextTotals = sumMacros(nextItems);
  const timestamp = params.timestamp || new Date().toISOString();
  const timeLabel = formatHebrewTimeLabel(timestamp);

  let autoSummary = params.summary || '';
  if (!autoSummary) {
    const addedCount = itemChanges.filter((c) => c.changeKind === 'added').length;
    const updatedCount = itemChanges.filter((c) => c.changeKind === 'updated').length;
    const moved = itemChanges.filter((c) => c.changeKind === 'removed' && c.movedIntoItemId);
    const split = itemChanges.filter((c) => c.changeKind === 'removed' && c.ungrouped);
    const outCount = itemChanges.filter((c) => c.changeKind === 'added' && c.movedOutOfItemId).length;
    const removedCount = itemChanges.filter((c) => c.changeKind === 'removed' && !c.movedIntoItemId && !c.ungrouped).length;
    const movedInto = new Set(moved.map((c) => c.movedIntoItemId));
    const parts: string[] = [];
    if (split.length > 0) parts.push(split.length === 1 ? `פורקה המנה "${split[0].name}"` : `פורקו ${split.length} מנות`);
    else if (outCount > 0) parts.push(outCount === 1 ? 'פריט הוצא ממנה' : `${outCount} פריטים הוצאו ממנה`);
    if (moved.length > 0) {
      // the new dish itself is an 'added' change: the grouping line already says it
      parts.push(
        movedInto.size === 1
          ? `אוחדו ${moved.length} למנה "${moved[0].movedIntoName || ''}"`
          : `אוחדו ${moved.length} פריטים ל-${movedInto.size} מנות`
      );
    }
    const addedNotDish =
      addedCount - itemChanges.filter((c) => c.changeKind === 'added' && (movedInto.has(c.itemId) || c.movedOutOfItemId)).length;
    if (addedNotDish > 0) parts.push(`נוספו ${addedNotDish}`);
    if (updatedCount > 0) parts.push(`עודכנו ${updatedCount}`);
    if (removedCount > 0) parts.push(`הוסרו ${removedCount}`);
    if (mealTimeChanged) {
      const before = params.prevMealTime ?? prevMeal?.mealTime;
      const after = params.nextMealTime;
      if (before && after) parts.push(`השעה שונתה מ-${before} ל-${after}`);
      else if (before) parts.push(TIME_CLEARED_TEXT);
      // no time before: the app fills in the slot's default on the first save, which nobody "changed"
      else if (parts.length === 0) parts.push(`נקבעה שעת הארוחה: ${after}`);
    }
    autoSummary =
      parts.length > 0
        ? parts.join(' · ')
        : params.kind === 'coach_feedback'
        ? 'המאמן הוסיף משוב לארוחה'
        : 'הארוחה עודכנה';
  }

  const entry: MealHistoryEntry = {
    id:
      params.id ||
      `mh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp,
    timeLabel,
    kind: params.kind,
    actorId: params.actorId,
    actorName: params.actorName,
    actorRole: params.actorRole,
    ...(params.deviceId ? { deviceId: params.deviceId } : {}),
    summary: autoSummary,
    deltaCalories: nextTotals.calories - prevTotals.calories,
    deltaProtein: Math.round((nextTotals.protein - prevTotals.protein) * 10) / 10,
    deltaCarbs: Math.round((nextTotals.carbs - prevTotals.carbs) * 10) / 10,
    deltaFat: Math.round((nextTotals.fat - prevTotals.fat) * 10) / 10,
    totalCaloriesAfter: nextTotals.calories,
    itemChanges: itemChanges.length > 0 ? itemChanges : undefined,
    aiDetail: params.aiDetail,
    itemsSnapshot:
      params.includeSnapshot !== false
        ? stripTransientCoachBadges(nextItems)
        : undefined,
    // '' = explicitly cleared (JSON drops `undefined`, which would read as "unknown" on rollback)
    mealTimeSnapshot: timeProvided ? params.nextMealTime ?? '' : prevMeal?.mealTime,
  };

  return { history: prependHistoryEvent(prevMeal?.history, entry), entry, itemChanges };
}

export function applyCoachDiffToMeal(params: {
  prevMeal?: LoggedMealEntry;
  nextMeal: LoggedMealEntry;
  coachId: string;
  coachName: string;
  nowIso?: string;
  slotName?: string;
  /**
   * History that already contains the event describing this change (e.g. a rollback entry built by
   * the caller). It is kept as is and no second coach_edit event is appended.
   */
  presetHistory?: MealHistoryEntry[];
  /** Overrides the text shown to the trainee in the coach-edit banner/alert. */
  summaryText?: string;
  /** the coach's install (see MealHistoryEntry.deviceId) */
  deviceId?: string;
}): {
  meal: LoggedMealEntry;
  changed: boolean;
  addedOrUpdatedCount: number;
  removedCount: number;
} {
  const { prevMeal, nextMeal, coachId, coachName, nowIso = new Date().toISOString() } = params;
  const prevItems = prevMeal?.items || [];
  const nextItems = nextMeal.items || [];
  const itemChanges = computeMealItemChanges(prevItems, nextItems);
  const feedbackChanged =
    (nextMeal.coachFeedback || '') !== (prevMeal?.coachFeedback || '') &&
    Boolean(nextMeal.coachFeedback?.trim());
  const mealTimeChanged =
    (nextMeal.mealTime || '') !== (prevMeal?.mealTime || '');

  if (itemChanges.length === 0 && !feedbackChanged && !mealTimeChanged) {
    const explicitEmptyPhotos =
      Array.isArray(nextMeal.photoDataUrls) &&
      nextMeal.photoDataUrls.length === 0 &&
      !nextMeal.photoDataUrl;
    const preservedPhotos = resolveMealPhotos(nextMeal);
    const fallbackPhotos = explicitEmptyPhotos
      ? []
      : preservedPhotos.length > 0
      ? preservedPhotos
      : resolveMealPhotos(prevMeal);
    const { chatSummary: _omitSummary, ...restNextMeal } = nextMeal;
    // union with the stored history (server copy wins): a stale coach copy must not drop the trainee's newest events
    const keptHistory = nextMeal.history?.length ? mergeHistoryLists(prevMeal?.history, nextMeal.history) : prevMeal?.history;
    const hasOwnEvent = (keptHistory || []).some((e) => !prevMeal?.history?.some((p) => p.id === e.id));
    const detailsEvent = hasOwnEvent
      ? null
      : buildDetailsEditEvent(
          prevMeal,
          { ...nextMeal, photoDataUrls: fallbackPhotos, photoDataUrl: fallbackPhotos[0] },
          { id: coachId, name: coachName, role: 'coach', deviceId: params.deviceId },
          nowIso
        );
    return {
      meal: {
        ...restNextMeal,
        ...(fallbackPhotos.length > 0
          ? {
              photoDataUrl: nextMeal.photoDataUrl || fallbackPhotos[0],
              photoDataUrls:
                nextMeal.photoDataUrls && nextMeal.photoDataUrls.length > 0
                  ? nextMeal.photoDataUrls
                  : fallbackPhotos,
            }
          : { photoDataUrl: undefined, photoDataUrls: [] }),
        history: detailsEvent ? prependHistoryEvent(keptHistory, detailsEvent) : keptHistory,
        photoStore: mergePhotoRegistries(prevMeal?.photoStore, nextMeal.photoStore),
        photoMetas: nextMeal.photoMetas ? keepPhotoMetas(prevMeal?.photoMetas, nextMeal.photoMetas) : prevMeal?.photoMetas,
        coachEditState: nextMeal.coachEditState ?? prevMeal?.coachEditState,
        pendingCoachDeletedItems:
          nextMeal.pendingCoachDeletedItems ?? prevMeal?.pendingCoachDeletedItems,
        chat: prevMeal?.chat !== undefined ? prevMeal.chat : nextMeal.chat,
        chatReadState:
          prevMeal?.chatReadState !== undefined
            ? prevMeal.chatReadState
            : nextMeal.chatReadState,
      },
      changed: false,
      addedOrUpdatedCount: 0,
      removedCount: 0,
    };
  }

  const changeById = new Map(itemChanges.map((c) => [c.itemId, c]));
  const badgedItems: LoggedFoodItem[] = nextItems.map((it) => {
    const ch = changeById.get(it.id);
    if (ch?.changeKind === 'added' && ch.movedOutOfItemId) {
      // taken out of a dish by the coach: the food was already there, so it is an edit, not a new item
      return {
        ...it,
        coachBadge: 'edited' as const,
        coachPrevSummary: `בתוך המנה "${ch.movedOutOfName || ''}"`,
        coachEditedAt: nowIso,
        coachEditedBy: coachName,
      };
    }
    if (ch?.changeKind === 'added') {
      return {
        ...it,
        coachBadge: 'new' as const,
        coachEditedAt: nowIso,
        coachEditedBy: coachName,
      };
    }
    if (ch?.changeKind === 'updated') {
      return {
        ...it,
        coachBadge: 'edited' as const,
        coachPrevSummary: ch.prevSummary,
        coachEditedAt: nowIso,
        coachEditedBy: coachName,
      };
    }
    return it;
  });

  let histRes: { history: MealHistoryEntry[]; entry: MealHistoryEntry | null };
  if (params.presetHistory && params.presetHistory.length > 0) {
    histRes = { history: params.presetHistory, entry: params.presetHistory[0] };
  } else {
    histRes = appendMealHistoryEntry(prevMeal, badgedItems, {
      timestamp: nowIso,
      kind: feedbackChanged && itemChanges.length === 0 ? 'coach_feedback' : 'coach_edit',
      actorId: coachId,
      actorName: coachName,
      actorRole: 'coach',
      deviceId: params.deviceId,
      prevMealTime: prevMeal?.mealTime,
      nextMealTime: nextMeal.mealTime,
      summary:
        itemChanges.length > 0
          ? `המאמן ${coachName} ערך את הארוחה`
          : feedbackChanged
          ? `המאמן ${coachName} הוסיף משוב`
          : `המאמן ${coachName} עדכן שעה ל-${nextMeal.mealTime || 'ברירת מחדל'}`,
    });
  }

  const existingDeleted = prevMeal?.pendingCoachDeletedItems || [];
  const newDeleted: CoachDeletedItemNotice[] = itemChanges
    .filter((c) => c.changeKind === 'removed' && c.removedItem)
    .map((c) => ({
      id: `cdel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      item: c.removedItem!,
      coachName,
      deletedAt: nowIso,
      historyEventId: histRes.entry?.id || '',
    }));

  const summaryText =
    params.summaryText || histRes.entry?.summary || `המאמן ${coachName} ערך את הארוחה`;

  const explicitEmptyPhotosAfterEdit =
    Array.isArray(nextMeal.photoDataUrls) &&
    nextMeal.photoDataUrls.length === 0 &&
    !nextMeal.photoDataUrl;
  const preservedAfterEdit = resolveMealPhotos(nextMeal);
  const fallbackAfterEdit = explicitEmptyPhotosAfterEdit
    ? []
    : preservedAfterEdit.length > 0
    ? preservedAfterEdit
    : resolveMealPhotos(prevMeal);

  const { chatSummary: _omitSummaryAfter, ...restNextMealAfter } = nextMeal;
  return {
    meal: {
      ...restNextMealAfter,
      ...(fallbackAfterEdit.length > 0
        ? {
            photoDataUrl: nextMeal.photoDataUrl || fallbackAfterEdit[0],
            photoDataUrls:
              nextMeal.photoDataUrls && nextMeal.photoDataUrls.length > 0
                ? nextMeal.photoDataUrls
                : fallbackAfterEdit,
          }
        : { photoDataUrl: undefined, photoDataUrls: [] }),
      items: badgedItems,
      photoStore: mergePhotoRegistries(prevMeal?.photoStore, nextMeal.photoStore),
      photoMetas: nextMeal.photoMetas ? keepPhotoMetas(prevMeal?.photoMetas, nextMeal.photoMetas) : prevMeal?.photoMetas,
      history: histRes.history,
      pendingCoachDeletedItems: [...newDeleted, ...existingDeleted].slice(0, 15),
      chat: prevMeal?.chat !== undefined ? prevMeal.chat : nextMeal.chat,
      chatReadState:
        prevMeal?.chatReadState !== undefined
          ? prevMeal.chatReadState
          : nextMeal.chatReadState,
      coachEditState: {
        unreadBanner: true,
        unreadBadges: true,
        lastCoachName: coachName,
        lastCoachId: coachId,
        lastEditedAt: nowIso,
        summaryText,
        // Keep when the trainee saw earlier removals: only removals after it count as unseen (new ones are later).
        ...(prevMeal?.coachEditState?.removedSeenAt ? { removedSeenAt: prevMeal.coachEditState.removedSeenAt } : {}),
      },
    },
    changed: true,
    addedOrUpdatedCount: itemChanges.filter((c) => c.changeKind !== 'removed').length,
    removedCount: newDeleted.length,
  };
}

/**
 * בונה סיכום טקסטואלי-מובנה של היסטוריית הארוחה להזנה למודל ה-AI בצ'אט חדש
 * (ללא שכפול תמונות כבדות כברירת מחדל, ועם הצגת המצב החי הנוכחי למניעת כפילויות).
 */
export function buildCompactMealTimelineForAi(
  meal?: LoggedMealEntry
): string {
  if (!meal) return '';
  const sections: string[] = [];

  if (meal.items && meal.items.length > 0) {
    const liveLines = meal.items.map((it) => {
      const comps =
        it.components && it.components.length > 0
          ? ` [מורכב מ: ${it.components
              .map((c) => `${c.name} ${Math.round(c.grams)}g`)
              .join(', ')}]`
          : '';
      return `- ${it.name}: ${Math.round(it.grams)}g (${Math.round(
        it.macros?.calories || 0
      )} קק"ל, ח ${Math.round(it.macros?.protein || 0)}g, פ ${Math.round(
        it.macros?.carbs || 0
      )}g, ש ${Math.round(it.macros?.fat || 0)}g)${comps}`;
    });
    sections.push(
      `[מצב נוכחי ביומן הארוחה - כבר נשמר וספור, אין להכפיל אלא אם התבקש תיקון מפורש]:\n${liveLines.join(
        '\n'
      )}`
    );
  }

  const pastEvents = (meal.history || [])
    .filter((ev) => ev.kind !== 'details_edit' && ev.kind !== 'baseline')
    .slice(0, 8)
    .reverse();
  if (pastEvents.length > 0) {
    const histLines = pastEvents.map((ev) => {
      const extras: string[] = [];
      if (ev.aiDetail?.prompt) extras.push(`טקסט: "${ev.aiDetail.prompt.slice(0, 140)}"`);
      if (ev.aiDetail?.adjustmentPrompt) {
        extras.push(`בקשת תיקון: "${ev.aiDetail.adjustmentPrompt.slice(0, 140)}"`);
      }
      if (ev.aiDetail?.chips?.length) {
        extras.push(`תגיות: ${ev.aiDetail.chips.join(', ')}`);
      }
      if (ev.aiDetail?.photos?.length) {
        const labelNotes = ev.aiDetail.photos
          .map((p, idx) =>
            p.labelProductName
              ? `תמונה ${idx + 1}=תווית(${p.labelProductName})`
              : `תמונה ${idx + 1}=${p.angle}`
          )
          .join(', ');
        extras.push(`מדיה: ${labelNotes}`);
      }
      if (ev.aiDetail?.clarificationAnswers?.length) {
        const ans = ev.aiDetail.clarificationAnswers
          .map(
            (a) =>
              `בחירה: "${a.customProductName || a.selectedOption}"${
                a.gramsOrPortionText ? ` (${a.gramsOrPortionText})` : ''
              }`
          )
          .join('; ');
        extras.push(`הבהרת משתמש: ${ans}`);
      }
      const deltaStr =
        typeof ev.deltaCalories === 'number' && ev.deltaCalories !== 0
          ? ` (${ev.deltaCalories > 0 ? '+' : ''}${ev.deltaCalories} קק"ל)`
          : '';
      return `• [${historyTime(ev)}] ${ev.actorName} (${ev.kind}): ${ev.summary}${deltaStr}${
        extras.length > 0 ? ` | ${extras.join(' | ')}` : ''
      }`;
    });
    sections.push(
      `[היסטוריית עריכות ושליחות קודמות בארוחה זו (מהישן לחדש)]:\n${histLines.join(
        '\n'
      )}`
    );
  }

  return sections.join('\n\n');
}

export function isInlineImage(u: unknown): boolean {
  return typeof u === 'string' && u.startsWith('data:');
}

/** Stored photo keys plus the sent ones. A stored value wins, except an inline image that was moved to storage. */
export function mergePhotoRegistries(
  stored: Record<string, string> | undefined,
  sent: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = { ...(stored || {}) };
  for (const [k, v] of Object.entries(sent || {})) {
    if (typeof v !== 'string' || !v) continue;
    if (!out[k] || (isInlineImage(out[k]) && !isInlineImage(v))) out[k] = v;
  }
  return out;
}

/**
 * Registry keys of the given photos, adding the ones that are missing. The same photo always gets the key it already
 * has, also when a client resends the inline bytes of a photo that was moved to storage meanwhile (`urls` then has
 * the storage URL).
 */
export function registerMealPhotos(
  registry: Record<string, string> | undefined,
  photoUrls: string[]
): { store: Record<string, string>; keys: string[]; urls: string[] } {
  const store: Record<string, string> = { ...(registry || {}) };
  const byUrl = new Map(Object.entries(store).map(([k, v]) => [v, k]));
  const keys: string[] = [];
  for (const url of photoUrls) {
    let key = byUrl.get(url);
    if (!key) {
      const hash = computeShortPhotoHash(url);
      key = hash;
      const movedToStorage = isInlineImage(url) && store[hash] && !isInlineImage(store[hash]);
      if (!movedToStorage) {
        // the short hash samples the URL: a different photo may own it
        for (let n = 2; store[key]; n++) key = `${hash}_${n}`;
        store[key] = url;
      }
      byUrl.set(url, key);
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return { store, keys, urls: keys.map((k) => store[k]) };
}

/** The event of a save that changed only the photos and / or the description. null = nothing of that changed. */
export function buildDetailsEditEvent(
  prev: LoggedMealEntry | undefined,
  next: LoggedMealEntry,
  actor: { id: string; name: string; role: UserRole; deviceId?: string },
  nowIso = new Date().toISOString()
): MealHistoryEntry | null {
  const before = registerMealPhotos(mergePhotoRegistries(prev?.photoStore, next.photoStore), resolveMealPhotos(prev));
  const after = registerMealPhotos(before.store, resolveMealPhotos(next));
  const added = after.keys.filter((k) => !before.keys.includes(k)).length;
  const removed = before.keys.filter((k) => !after.keys.includes(k)).length;
  const noteChanged = (prev?.photoNote || '').trim() !== (next.photoNote || '').trim();
  if (!added && !removed && !noteChanged) return null;
  const summary = [
    added ? (added === 1 ? 'נוספה תמונה' : `נוספו ${added} תמונות`) : '',
    removed ? (removed === 1 ? 'הוסרה תמונה' : `הוסרו ${removed} תמונות`) : '',
    noteChanged ? 'התיאור השתנה' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    id: `mh-d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: nowIso,
    timeLabel: formatHebrewTimeLabel(nowIso),
    kind: 'details_edit',
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    ...(actor.deviceId ? { deviceId: actor.deviceId } : {}),
    summary,
    deltaCalories: 0,
    totalCaloriesAfter: sumMacros(next.items || []).calories,
    itemsSnapshot: stripTransientCoachBadges(next.items || []),
    mealTimeSnapshot: next.mealTime ?? '',
  };
}

/**
 * The photos that are on the meal now. A `photoDataUrls` array (also an empty one) is the whole answer: `photoStore`
 * also keeps photos that were removed or moved to another meal, for the history thumbnails. It is only a fallback for
 * an entry without the array.
 */
export function resolveMealPhotos(
  meal?:
    | Pick<
        LoggedMealEntry,
        'photoDataUrl' | 'photoDataUrls' | 'photoStore' | 'photoMetas'
      >
    | null
): string[] {
  if (!meal) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  const pushValid = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return;
    if (raw.endsWith(',DEMO')) return;
    if (seen.has(raw)) return;
    seen.add(raw);
    urls.push(raw);
  };

  if (Array.isArray(meal.photoDataUrls)) {
    for (const u of meal.photoDataUrls) pushValid(u);
  }
  pushValid(meal.photoDataUrl);
  if (meal.photoStore && !Array.isArray(meal.photoDataUrls)) {
    if (Array.isArray(meal.photoMetas)) {
      for (const m of meal.photoMetas) {
        if (m?.hash) pushValid(meal.photoStore[m.hash]);
      }
    }
    for (const storedUrl of Object.values(meal.photoStore)) {
      pushValid(storedUrl);
    }
  }
  return urls;
}

function snapshotItemComparisonKey(item: LoggedFoodItem): string {
  const comps = (item.components || [])
    .map((c) => snapshotItemComparisonKey(c))
    .sort()
    .join('|');
  return [
    (item.name || '').trim(),
    Math.round((Number(item.grams) || 0) * 10),
    Math.round((Number(item.quantity) || 0) * 10),
    item.unitLabel || '',
    Math.round(Number(item.macros?.calories) || 0),
    Math.round((Number(item.macros?.protein) || 0) * 10),
    Math.round((Number(item.macros?.carbs) || 0) * 10),
    Math.round((Number(item.macros?.fat) || 0) * 10),
    (item.itemTime || '').trim(),
    comps,
  ].join('::');
}

export function doesMealMatchHistorySnapshot(
  meal: LoggedMealEntry | undefined,
  entry: MealHistoryEntry
): boolean {
  if (!Array.isArray(entry.itemsSnapshot)) return false;
  // Events written before the snapshot recorded a time have `mealTimeSnapshot === undefined`: unknown, so do not compare.
  if (entry.mealTimeSnapshot !== undefined) {
    const liveTime = (meal?.mealTime || '').trim();
    const snapTime = (entry.mealTimeSnapshot || '').trim();
    if (liveTime !== snapTime) return false;
  }

  if (entry.photoNoteSnapshot !== undefined && entry.photoNoteSnapshot !== (meal?.photoNote || '').trim()) return false;
  if (entry.photosSnapshot) {
    const then = entry.photosSnapshot.map((k) => meal?.photoStore?.[k]).filter(Boolean);
    const now = resolveMealPhotos(meal);
    if (then.length !== now.length || then.some((u, i) => u !== now[i])) return false;
  }

  const liveItems = meal?.items || [];
  const snapItems = entry.itemsSnapshot;
  if (liveItems.length !== snapItems.length) return false;

  const liveSigs = liveItems.map(snapshotItemComparisonKey).sort();
  const snapSigs = snapItems.map(snapshotItemComparisonKey).sort();
  for (let i = 0; i < liveSigs.length; i++) {
    if (liveSigs[i] !== snapSigs[i]) return false;
  }
  return true;
}

export function normalizeSuggestedExtraName(raw?: string): string {
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * מסנן הצעות AI נוספות שכבר אושרו ונוספו לרשימת הפריטים בארוחה (לפי מזהה או שם מנורמל)
 * או שסומנו כהתעלמות בסשן הפעיל, ומונע כפילויות.
 */
export function filterUnacceptedSuggestedExtras(
  extras: LoggedFoodItem[] | undefined,
  currentItems: LoggedFoodItem[] | undefined,
  dismissedKeys?: Set<string>
): LoggedFoodItem[] {
  if (!Array.isArray(extras) || extras.length === 0) return [];

  const existingIds = new Set<string>();
  const existingNames = new Set<string>();
  for (const item of currentItems || []) {
    if (!item) continue;
    if (item.id) existingIds.add(item.id);
    const normName = normalizeSuggestedExtraName(item.name);
    if (normName) existingNames.add(normName);
    if (Array.isArray(item.components) && item.components.length > 0) {
      for (const comp of item.components) {
        if (comp.id) existingIds.add(comp.id);
        const compNorm = normalizeSuggestedExtraName(comp.name);
        if (compNorm) existingNames.add(compNorm);
      }
    }
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const filtered: LoggedFoodItem[] = [];
  for (const ex of extras) {
    if (!ex) continue;
    if (ex.id && (existingIds.has(ex.id) || seenIds.has(ex.id) || dismissedKeys?.has(`id:${ex.id}`))) {
      continue;
    }
    const exNorm = normalizeSuggestedExtraName(ex.name);
    if (
      exNorm &&
      (existingNames.has(exNorm) || seenNames.has(exNorm) || dismissedKeys?.has(`name:${exNorm}`))
    ) {
      continue;
    }
    if (ex.id) seenIds.add(ex.id);
    if (exNorm) seenNames.add(exNorm);
    filtered.push(ex);
  }
  return filtered;
}

/**
 * State a meal editor should hold after the SERVER replaced the meal (rollback to a history
 * snapshot): the server copy is the source of truth, so the local draft is replaced, never merged.
 * Returns fresh arrays so callers can hand them straight to React state.
 */
export function adoptServerMealState(
  meal: Pick<LoggedMealEntry, 'items' | 'mealTime'> | undefined | null,
  fallbackMealTime = ''
): { items: LoggedFoodItem[]; mealTime: string } {
  return {
    items: Array.isArray(meal?.items) ? [...meal!.items] : [],
    mealTime: meal?.mealTime || fallbackMealTime,
  };
}

/**
 * Photo to show for a history event's attached photo. The meal's current photo list is used only for the
 * NEWEST event that has photos: for older events its positional index belongs to a different submission,
 * so a photo evicted from the store must show nothing rather than an unrelated picture.
 */
export function pickHistoryPhotoUrl(params: {
  hash: string;
  idx: number;
  photoStore: Record<string, string>;
  retryDataUrl?: string;
  mealPhotoUrls?: string[];
  isLatestPhotoEvent: boolean;
}): string | undefined {
  return (
    params.photoStore[params.hash] ||
    params.retryDataUrl ||
    (params.isLatestPhotoEvent ? params.mealPhotoUrls?.[params.idx] : undefined) ||
    undefined
  );
}

/** New history list with `event` first, capped like every other history write. */
export function prependHistoryEvent(
  history: MealHistoryEntry[] | undefined,
  event: MealHistoryEntry
): MealHistoryEntry[] {
  return [event, ...(history || [])].slice(0, MAX_MEAL_HISTORY_ENTRIES_MERGED);
}

/**
 * History event for a resolved edit conflict. It stores the version that was NOT kept (items + meal time) as a
 * snapshot, so it stays in the meal history and can be brought back with "החזר למצב זה".
 * - 'conflict_override': the actor kept their own version; the other side's version was replaced.
 * - 'conflict_discard':  the actor took the other side's version; the actor's own version was set aside.
 */
export function buildConflictHistoryEvent(params: {
  kind: 'conflict_override' | 'conflict_discard';
  nowIso: string;
  actor: { id: string; name: string; role: UserRole };
  discardedItems: LoggedFoodItem[];
  discardedMealTime?: string;
}): MealHistoryEntry {
  const other = params.actor.role === 'trainee' ? 'המאמן' : 'המתאמן';
  const totals = sumMacros(params.discardedItems);
  const brief = `${(params.discardedItems || []).length} פריטים, ${totals.calories} קק"ל`;
  const summary =
    params.kind === 'conflict_override'
      ? `${params.actor.name} בחר לשמור את הגרסה שלו. הגרסה של ${other} (${brief}) נשמרה בהיסטוריה וניתן להחזיר אותה.`
      : `${params.actor.name} בחר בגרסה של ${other}. הגרסה שלו (${brief}) נשמרה בהיסטוריה וניתן להחזיר אותה.`;
  return {
    id: `mh-cf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: params.nowIso,
    timeLabel: formatHebrewTimeLabel(params.nowIso),
    kind: params.kind,
    actorId: params.actor.id,
    actorName: params.actor.name,
    actorRole: params.actor.role,
    summary,
    itemsSnapshot: stripTransientCoachBadges(params.discardedItems || []),
    // '' = no explicit time (JSON drops undefined, which would read as "unknown" on rollback)
    mealTimeSnapshot: params.discardedMealTime ?? '',
  };
}
