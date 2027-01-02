import type { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';
import type { PhotoLabel } from './mealHistory';
import {
  asStandaloneItem,
  cloneFoodItemWithFreshIds,
  derivePer100gSafe,
  hasCompositeComponents,
  isAiInvolvedItem,
  recalculateParentDish,
  removeSelectedFromItems,
  stripNestedComponents,
  withPotFactor,
} from './compositeDishes';
import { MAX_ITEMS_PER_MEAL } from './loggedItemClamp';
import { buildItemsFromSavedMeal, isPotPreset } from './savedMealLog';

/**
 * Copy / cut / paste / duplicate of diary food (pure rules, no React and no network).
 *
 * - The clipboard holds full items, so an in-app paste never depends on the text that goes to the OS clipboard.
 * - Three levels only (meal -> dish -> ingredient): a dish pasted INTO a dish becomes one ingredient with its totals.
 * - A cut never removes anything by itself: the source goes only after the target was saved (`removeCutSources`).
 * - Photos and the description belong to the meal, not to an item. What goes along with the picked food is decided in
 *   mealUploads.ts (`goesAlong`); in selection mode the user can change the photos. Only the link is pasted (the file
 *   is not copied), so the same photo can never be on a meal twice.
 */

/** As many photos as the meal page shows. */
export const MAX_PHOTOS_PER_MEAL = 8;
/** As long as the description editor allows. */
export const MAX_MEAL_NOTE_CHARS = 500;

/** Where one clipboard entry came from. `grams` / `calories` detect that the source changed after the cut. */
export interface ClipboardRef {
  id: string;
  parentId?: string;
  grams: number;
  calories: number;
}

export interface ClipboardEntry {
  item: LoggedFoodItem;
  ref?: ClipboardRef;
}

export interface MealLocation {
  traineeId: string;
  date: string;
  mealSlotId: string;
}

export interface MealClipboard {
  mode: 'copy' | 'cut';
  traineeId: string;
  title: string;
  entries: ClipboardEntry[];
  /** Photos of the source meal that go along. May come without any entry. */
  photos?: string[];
  /** "This is the nutrition label of X" and the like, for the photos that have it */
  photoLabels?: PhotoLabel[];
  /** Description of the source meal (`photoNote`) that goes along. */
  note?: string;
  /** Diary meal of the entries (absent for a saved meal). */
  source?: MealLocation;
  /** Copied from the saved-meals library: kept whole, so it can be pasted into another library as it is. */
  preset?: Pick<SavedMealPreset, 'title' | 'items' | 'presetKind' | 'recipeYieldGrams'>;
}

export type PasteError =
  | 'EMPTY'
  | 'FULL'
  | 'NOT_A_DISH'
  | 'POT_PLATE'
  | 'SELF'
  | 'POT_NEEDS_GRAMS'
  | 'PHOTOS_FULL'
  | 'PHOTOS_EXIST'
  | 'PHOTOS_NOT_IN_DISH'
  | 'PHOTOS_OTHER_TRAINEE';

export type PasteResult =
  /** `pastedIds[i]` = the new ids of clipboard entry i */
  { ok: true; items: LoggedFoodItem[]; pastedIds: string[][] } | { ok: false; error: PasteError };

/** The server keeps at most this many items / components of a saved meal and drops the rest silently. */
export const MAX_PRESET_ITEMS = 35;
export const MAX_PRESET_COMPONENTS = 30;

/** What describes the original record rather than the food: photo reasoning, coach marks, time eaten. */
function cleanItem(item: LoggedFoodItem): LoggedFoodItem {
  const {
    aiRefId: _ref,
    visualReason: _reason,
    itemTime: _time,
    coachBadge: _badge,
    coachPrevSummary: _summary,
    coachEditedAt: _at,
    coachEditedBy: _by,
    components,
    ...rest
  } = item;
  return { ...rest, ...(components ? { components: components.map(cleanItem) } : {}) };
}

/** Links to the source trainee's own library do not exist for another trainee. */
function dropPersonalLinks(item: LoggedFoodItem): LoggedFoodItem {
  const { sourcePresetId: _preset, matchedCatalogId, components, ...rest } = item;
  return {
    ...rest,
    ...(matchedCatalogId && !matchedCatalogId.startsWith('cfood') ? { matchedCatalogId } : {}),
    ...(components ? { components: components.map(dropPersonalLinks) } : {}),
  };
}

const gramsText = (g: number) => `${g % 1 === 0 ? Math.round(g) : Math.round(g * 10) / 10} גרם`;

/** A whole dish as one ingredient: its name, eaten weight and totals. */
export function collapseDishToIngredient(dish: LoggedFoodItem): LoggedFoodItem {
  if (!hasCompositeComponents(dish)) return stripNestedComponents(dish);
  const { components: _c, recipeYieldGrams: _y, potCookedPerRawGram: _f, per100g: _p, ...rest } = dish;
  const per100g = derivePer100gSafe(dish.macros, dish.grams);
  return { ...rest, quantity: 1, unitLabel: gramsText(dish.grams), ...(per100g ? { per100g } : {}) };
}

const refOf = (item: LoggedFoodItem, parentId?: string): ClipboardRef => ({
  id: item.id,
  ...(parentId ? { parentId } : {}),
  grams: item.grams,
  calories: item.macros.calories,
});

/** Selected dishes stay whole; a partial selection inside a dish gives separate items (never a shrunken dish). */
export function collectClipboardEntries(items: LoggedFoodItem[], selectedIds: Set<string>): ClipboardEntry[] {
  const out: ClipboardEntry[] = [];
  for (const item of items) {
    const comps = item.components || [];
    const picked = comps.filter((c) => selectedIds.has(c.id));
    if (selectedIds.has(item.id) || (comps.length > 1 && picked.length === comps.length)) {
      out.push({ item: cleanItem(item), ref: refOf(item) });
      continue;
    }
    for (const c of picked) out.push({ item: cleanItem(asStandaloneItem(c, item)), ref: refOf(c, item.id) });
  }
  return out;
}

export function clipboardTitle(entries: ClipboardEntry[], photoCount = 0): string {
  if (entries.length === 0) return photoCount === 1 ? 'תמונה' : `${photoCount} תמונות`;
  const names = entries.map((e) => e.item.name);
  return names.length <= 2 ? names.join(' + ') : `${names[0]} ועוד ${names.length - 1}`;
}

/** Clipboard of a saved meal. A home pot has no entries: it needs the plate weight before it can enter a diary. */
export function clipboardFromPreset(preset: SavedMealPreset, traineeId: string): MealClipboard {
  const built = isPotPreset(preset) ? null : buildItemsFromSavedMeal(preset, { idPrefix: 'clip' });
  return {
    mode: 'copy',
    traineeId,
    title: preset.title,
    entries: built?.ok ? built.items.map((item) => ({ item: cleanItem(item) })) : [],
    preset: {
      title: preset.title,
      presetKind: preset.presetKind,
      ...(isPotPreset(preset) ? { recipeYieldGrams: preset.recipeYieldGrams } : {}),
      items: preset.items.map(cleanItem),
    },
  };
}

export const needsPlateWeight = (clip: MealClipboard | null): boolean => Boolean(clip?.preset && isPotPreset(clip.preset));

export const sameMeal = (a: MealLocation | undefined, b: MealLocation | undefined): boolean =>
  Boolean(a && b && a.traineeId === b.traineeId && a.date === b.date && a.mealSlotId === b.mealSlotId);

/** A cut moves food only inside one trainee's diary; anywhere else it is pasted as a copy. */
export const isMove = (clip: MealClipboard, targetTraineeId: string): boolean =>
  clip.mode === 'cut' && Boolean(clip.source) && clip.source!.traineeId === targetTraineeId;

export interface PhotoPaste {
  /** the photos of the target meal after the paste */
  photos: string[];
  /** the ones that were not there before */
  added: string[];
  /** did not fit (the meal is full); they stay in the source */
  left: number;
  /** a photo is private to its trainee and cannot be opened from another trainee's diary */
  otherTrainee: boolean;
}

export function pastePhotos(existing: string[], clip: MealClipboard, targetTraineeId: string): PhotoPaste {
  const wanted = clip.photos || [];
  const otherTrainee = wanted.length > 0 && clip.traineeId !== targetTraineeId;
  const fresh = otherTrainee ? [] : wanted.filter((u, i) => !existing.includes(u) && wanted.indexOf(u) === i);
  const added = fresh.slice(0, Math.max(0, MAX_PHOTOS_PER_MEAL - existing.length));
  return { photos: [...existing, ...added], added, left: fresh.length - added.length, otherTrainee };
}

/** Why a clipboard that holds ONLY photos does nothing here. `moving`: a cut from another meal of this trainee. */
export function photoOnlyPasteError(clip: MealClipboard, res: PhotoPaste, moving: boolean): PasteError | null {
  if (clip.entries.length > 0 || !clip.photos?.length || res.added.length > 0) return null;
  if (res.otherTrainee) return 'PHOTOS_OTHER_TRAINEE';
  if (res.left > 0) return 'PHOTOS_FULL';
  return moving ? null : 'PHOTOS_EXIST'; // already there, but a move still has to take them out of the source
}

export interface NotePaste {
  note: string;
  /** there is no room for it; it stays in the source */
  left: boolean;
}

/** Added after a description that is already there, never instead of it, and never twice. */
export function pasteNote(existing: string | undefined, clip: MealClipboard, targetTraineeId: string): NotePaste {
  const have = (existing || '').trim();
  const add = clip.traineeId === targetTraineeId ? clip.note?.trim() || '' : '';
  if (!add || have.includes(add)) return { note: existing || '', left: false };
  const both = have ? `${have}\n${add}` : add;
  return both.length <= MAX_MEAL_NOTE_CHARS ? { note: both, left: false } : { note: existing || '', left: true };
}

/** " עם 2 תמונות ותיאור": what was taken besides the food, for the toast. */
export function extrasText(clip: Pick<MealClipboard, 'entries' | 'photos' | 'note'>): string {
  const n = clip.entries.length > 0 ? clip.photos?.length || 0 : 0;
  const pics = n === 0 ? '' : n === 1 ? 'תמונה' : `${n} תמונות`;
  if (!pics) return clip.note ? ' עם התיאור' : '';
  return ` עם ${pics}${clip.note ? ' ותיאור' : ''}`;
}

/** One sentence for the paste toast about photos that did not come along, or ''. */
export function photosLeftText(res: PhotoPaste, note?: NotePaste): string {
  const noteText = note?.left ? ' התיאור לא הועבר: אין לו מקום בתיאור הקיים.' : '';
  return photosText(res) + noteText;
}

function photosText(res: PhotoPaste): string {
  if (res.otherTrainee) return ' התמונות לא עוברות בין מתאמנים.';
  if (res.left > 0) return ` ${res.left === 1 ? 'תמונה אחת לא הועברה' : `${res.left} תמונות לא הועברו`}: אפשר עד ${MAX_PHOTOS_PER_MEAL} בארוחה.`;
  return '';
}

/**
 * A cut is pasted once; from then on its food is a copy. Its photos and description are not: pasting again must not put
 * them on a second meal. Null when nothing is left to paste.
 */
export function clipAfterCut(clip: MealClipboard): MealClipboard | null {
  const { photos: _photos, photoLabels: _labels, note: _note, ...rest } = clip;
  return rest.entries.length > 0 || rest.preset ? { ...rest, mode: 'copy' } : null;
}

/** Undo of a photo move: the photos return to their place among the ones that are there now. */
export const restoreMovedPhotos = (current: string[], before: string[], moved: string[]): string[] => [
  ...before.filter((u) => current.includes(u) || moved.includes(u)),
  ...current.filter((u) => !before.includes(u)),
];

function findLive(items: LoggedFoodItem[], id: string): { item: LoggedFoodItem; parent?: LoggedFoodItem } | null {
  for (const it of items) {
    if (it.id === id) return { item: it };
    const c = it.components?.find((x) => x.id === id);
    if (c) return { item: c, parent: it };
  }
  return null;
}

function freshCopy(item: LoggedFoodItem, clip: MealClipboard, targetTraineeId: string): LoggedFoodItem {
  const own = clip.traineeId === targetTraineeId ? item : dropPersonalLinks(item);
  return cloneFoodItemWithFreshIds(withPotFactor(own) || own, 'paste');
}

interface PasteTarget {
  traineeId: string;
  /** The clipboard was cut from this very meal: the live items move (and keep their ids) instead of being copied. */
  moveWithin?: boolean;
}

export function pasteIntoMeal(items: LoggedFoodItem[], clip: MealClipboard, target: PasteTarget): PasteResult {
  if (needsPlateWeight(clip)) return { ok: false, error: 'POT_NEEDS_GRAMS' };
  if (clip.entries.length === 0) {
    return clip.photos?.length ? { ok: true, items, pastedIds: [] } : { ok: false, error: 'EMPTY' };
  }
  const movedIds = new Set<string>();
  const pasted = clip.entries.map(({ item, ref }) => {
    const live = target.moveWithin && ref ? findLive(items, ref.id) : null;
    if (!live) return freshCopy(item, clip, target.traineeId);
    movedIds.add(live.item.id);
    return live.parent ? asStandaloneItem(live.item, live.parent) : live.item;
  });
  const next = [...removeById(items, movedIds), ...pasted];
  if (next.length > MAX_ITEMS_PER_MEAL) return { ok: false, error: 'FULL' };
  return { ok: true, items: next, pastedIds: pasted.map((p) => [p.id]) };
}

/** Why this dish cannot take the clipboard, or null when it can. */
export function dishPasteError(dish: LoggedFoodItem, clip: MealClipboard, moveWithin = false): PasteError | null {
  if (needsPlateWeight(clip)) return 'POT_NEEDS_GRAMS';
  if (clip.entries.length === 0) return clip.photos?.length ? 'PHOTOS_NOT_IN_DISH' : 'EMPTY';
  if (!hasCompositeComponents(dish)) return 'NOT_A_DISH';
  if (!withPotFactor(dish)) return 'POT_PLATE';
  if (moveWithin && clip.entries.some((e) => e.ref?.id === dish.id || e.ref?.parentId === dish.id)) return 'SELF';
  if (dish.components!.length + clip.entries.length > MAX_ITEMS_PER_MEAL) return 'FULL';
  return null;
}

export function pasteIntoDishes(
  items: LoggedFoodItem[],
  dishIds: string[],
  clip: MealClipboard,
  target: PasteTarget
): PasteResult {
  const targets = dishIds.map((id) => items.find((it) => it.id === id));
  if (targets.length === 0) return { ok: false, error: 'NOT_A_DISH' };
  for (const dish of targets) {
    const error = dish ? dishPasteError(dish, clip, target.moveWithin) : 'NOT_A_DISH';
    if (error) return { ok: false, error };
  }
  const movedIds = new Set<string>();
  const pastedIds: string[][] = clip.entries.map(() => []);
  const byDish = new Map<string, LoggedFoodItem[]>();
  dishIds.forEach((dishId, dishIdx) => {
    byDish.set(
      dishId,
      clip.entries.map(({ item, ref }, i) => {
        const live = target.moveWithin && ref ? findLive(items, ref.id) : null;
        const src = live ? (live.parent ? asStandaloneItem(live.item, live.parent) : live.item) : item;
        const copy = freshCopy(src, clip, target.traineeId);
        // the first dish receives the item itself, any further dish a copy of it
        const part = collapseDishToIngredient(live && dishIdx === 0 ? { ...(withPotFactor(src) || src) } : copy);
        if (live) movedIds.add(live.item.id);
        pastedIds[i].push(part.id);
        return part;
      })
    );
  });
  // the sources leave first: a moved ingredient keeps its id, so removing afterwards would take the pasted one too
  const next = removeById(items, movedIds).map((it) => {
    const parts = byDish.get(it.id);
    if (!parts) return it;
    const dish = withPotFactor(it)!;
    return recalculateParentDish({ ...dish, components: [...dish.components!, ...parts] });
  });
  return { ok: true, items: next, pastedIds };
}

/** Selection mode: dishes only. Null when anything that cannot hold food (an item, a lone ingredient) is selected. */
export function selectedDishTargets(items: LoggedFoodItem[], selectedIds: Set<string>): string[] | null {
  const dishIds: string[] = [];
  for (const it of items) {
    const selected = selectedIds.has(it.id);
    if (selected && !hasCompositeComponents(it)) return null;
    if (selected) dishIds.push(it.id);
    else if (it.components?.some((c) => selectedIds.has(c.id))) return null;
  }
  return dishIds.length > 0 ? dishIds : null;
}

/** Every selected item / ingredient gets a twin right under it. */
export function duplicateSelected(items: LoggedFoodItem[], selectedIds: Set<string>): PasteResult {
  const pastedIds: string[][] = [];
  const twin = (it: LoggedFoodItem) => {
    const copy = cloneFoodItemWithFreshIds(cleanItem(withPotFactor(it) || it), 'dup');
    pastedIds.push([copy.id]);
    return copy;
  };
  let full = false;
  const next = items.flatMap((it) => {
    if (selectedIds.has(it.id)) return [it, twin(it)];
    if (!it.components?.some((c) => selectedIds.has(c.id))) return [it];
    const dish = withPotFactor(it) || it;
    const components = dish.components!.flatMap((c) => (selectedIds.has(c.id) ? [c, twin(c)] : [c]));
    if (components.length > MAX_ITEMS_PER_MEAL) full = true;
    return [recalculateParentDish({ ...dish, components })];
  });
  if (pastedIds.length === 0) return { ok: false, error: 'EMPTY' };
  if (full || next.length > MAX_ITEMS_PER_MEAL) return { ok: false, error: 'FULL' };
  return { ok: true, items: next, pastedIds };
}

function removeById(items: LoggedFoodItem[], ids: Set<string>): LoggedFoodItem[] {
  if (ids.size === 0) return items;
  return removeSelectedFromItems(
    items.map((it) => (it.components?.some((c) => ids.has(c.id)) ? withPotFactor(it) || it : it)),
    ids
  );
}

export const removePasted = (items: LoggedFoodItem[], pastedIds: string[][]): LoggedFoodItem[] =>
  removeById(items, new Set(pastedIds.flat()));

/** Removes the cut originals. One that was edited since the cut stays (removing it would lose the edit). */
export function removeCutSources(
  items: LoggedFoodItem[],
  refs: ClipboardRef[]
): { items: LoggedFoodItem[]; removed: number; changed: number } {
  const ids = new Set<string>();
  let changed = 0;
  for (const ref of refs) {
    const live = findLive(items, ref.id);
    if (!live) continue;
    if (live.item.grams === ref.grams && live.item.macros.calories === ref.calories) ids.add(ref.id);
    else changed++;
  }
  return { items: removeById(items, ids), removed: ids.size, changed };
}

/** Undo of `removeCutSources`: every top-level item that held a cut original returns as it was before. */
export function restoreCutSources(
  current: LoggedFoodItem[],
  before: LoggedFoodItem[],
  refs: ClipboardRef[]
): LoggedFoodItem[] {
  const next = [...current];
  before.forEach((orig, idx) => {
    if (!refs.some((r) => r.id === orig.id || orig.components?.some((c) => c.id === r.id))) return;
    const at = next.findIndex((it) => it.id === orig.id);
    if (at >= 0) next[at] = orig;
    else next.splice(Math.min(idx, next.length), 0, orig);
  });
  return next;
}

export type PresetDraft = Pick<SavedMealPreset, 'title' | 'items' | 'presetKind' | 'recipeYieldGrams'>;

/** The clipboard as a new saved meal of `targetTraineeId`. */
export function presetFromClipboard(
  clip: MealClipboard,
  targetTraineeId: string
): { ok: true; preset: PresetDraft } | { ok: false; error: PasteError } {
  const src = clip.preset ? clip.preset.items : clip.entries.map((e) => e.item);
  if (src.length === 0) return { ok: false, error: 'EMPTY' };
  if (src.length > MAX_PRESET_ITEMS || src.some((it) => (it.components?.length || 0) > MAX_PRESET_COMPONENTS)) {
    return { ok: false, error: 'FULL' };
  }
  // A pot preset's items are the whole RAW pot, not a plate: its ids are refreshed without re-summing.
  const items = clip.preset
    ? src.map((it) => refreshIds(clip.traineeId === targetTraineeId ? it : dropPersonalLinks(it)))
    : src.map((it) => freshCopy(it, clip, targetTraineeId));
  return {
    ok: true,
    preset: {
      title: (clip.title || clipboardTitle(clip.entries)).slice(0, 90),
      presetKind: clip.preset?.presetKind || (items.length === 1 && hasCompositeComponents(items[0]) ? 'dish' : 'meal'),
      ...(clip.preset?.recipeYieldGrams ? { recipeYieldGrams: clip.preset.recipeYieldGrams } : {}),
      items,
    },
  };
}

function refreshIds(item: LoggedFoodItem): LoggedFoodItem {
  const id = () => `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    ...item,
    id: id(),
    ...(item.components ? { components: item.components.map((c) => ({ ...c, id: id() })) } : {}),
  };
}

export const PASTE_ERROR_HE: Record<PasteError, string> = {
  EMPTY: 'אין מה להדביק',
  FULL: `אין מקום: אפשר עד ${MAX_ITEMS_PER_MEAL} פריטים בארוחה או במנה`,
  NOT_A_DISH: 'אפשר להדביק רק בתוך מנה שיש בה מרכיבים',
  POT_PLATE: 'חסר למנה הזאת משקל הסיר, ולכן אי אפשר להוסיף לה מרכיבים',
  SELF: 'אי אפשר להדביק פריט גזור בתוך המנה שממנה נגזר',
  PHOTOS_FULL: `אין מקום: אפשר עד ${MAX_PHOTOS_PER_MEAL} תמונות בארוחה`,
  PHOTOS_EXIST: 'התמונות כבר נמצאות בארוחה הזאת. כדי להעתיק אותן, פתח ארוחה אחרת ולחץ שם "הדבק"',
  PHOTOS_NOT_IN_DISH: 'תמונה שייכת לארוחה כולה ולא למנה. צא ממצב הבחירה ולחץ "הדבק" בארוחה',
  PHOTOS_OTHER_TRAINEE: 'תמונות לא עוברות בין מתאמנים',
  POT_NEEDS_GRAMS: 'זה מתכון סיר ביתי. פתח את הארוחה והדבק שם כדי לבחור כמה גרם בצלחת',
};

const num = (n: number) => String(Math.round(n * 10) / 10);
const macrosLine = (m: LoggedFoodItem['macros'], short: boolean) =>
  short
    ? `${Math.round(m.calories)} קק״ל | ח ${num(m.protein)} | פ ${num(m.carbs)} | ש ${num(m.fat)}`
    : `${Math.round(m.calories)} קק״ל | חלבון ${num(m.protein)} | פחמימות ${num(m.carbs)} | שומן ${num(m.fat)}`;

function itemHeadline(item: LoggedFoodItem): string {
  const unit = (item.unitLabel || '').trim();
  const extras = [
    // a serving ("2 כפות"); a label that only repeats the grams or the ingredient count adds nothing
    unit && unit !== 'מנה' && !/גרם|\d\s*g\b/.test(unit) ? unit : '',
    item.prepState || '',
    (item.spiceDetails || []).join(', '),
    isAiInvolvedItem(item) ? 'הערכת AI' : '',
  ].filter(Boolean);
  return [item.name, gramsText(item.grams), ...extras].join(' · ');
}

/** The readable text for outside the app. Never includes the trainee, notes, chat or internal ids. */
export function clipboardText(items: LoggedFoodItem[], heading?: string): string {
  const blocks = items.map((item) => {
    const lines = [itemHeadline(item), macrosLine(item.macros, false)];
    if (hasCompositeComponents(item)) {
      lines.push('מרכיבים:');
      for (const c of item.components!) lines.push(`• ${itemHeadline(c)} · ${macrosLine(c.macros, true)}`);
    }
    return lines.join('\n');
  });
  if (items.length > 1) {
    const total = items.reduce(
      (a, { macros: m }) => ({
        calories: a.calories + m.calories,
        protein: a.protein + m.protein,
        carbs: a.carbs + m.carbs,
        fat: a.fat + m.fat,
      }),
      { calories: 0, protein: 0, carbs: 0, fat: 0 }
    );
    blocks.push(`סה״כ: ${macrosLine(total, false)}`);
  }
  return [...(heading ? [heading] : []), ...blocks].join('\n\n');
}

/** A cut whose target meal was just saved: what may now leave the source meal. */
export interface MealMove {
  source: MealLocation;
  target: MealLocation;
  /** one per cut item, with the ids it got in the target meal */
  refs: Array<ClipboardRef & { pastedIds: string[] }>;
  /** the cut photos */
  photos: string[];
  /** the cut description */
  note?: string;
}

/**
 * - `pending`: the target is still in the offline queue, so the source is left alone until it reaches the server
 * - `kept`: nothing was removed (the target does not hold the food, or the source changed since the cut)
 */
export type MealMoveOutcome = 'moved' | 'pending' | 'kept';

/** `items`: the target right after the paste. A pasted dish counts by its ingredients too (it may be split before the save). */
export function buildMealMove(
  clip: MealClipboard,
  target: MealLocation,
  pastedIds: string[][],
  items: LoggedFoodItem[]
): MealMove | null {
  if (!isMove(clip, target.traineeId) || sameMeal(clip.source, target)) return null;
  const withParts = (id: string) => [id, ...(items.find((it) => it.id === id)?.components || []).map((c) => c.id)];
  const refs = clip.entries.flatMap((e, i) => (e.ref ? [{ ...e.ref, pastedIds: (pastedIds[i] || []).flatMap(withParts) }] : []));
  const photos = clip.photos || [];
  return refs.length > 0 || photos.length > 0 ? { source: clip.source!, target, refs, photos, ...(clip.note ? { note: clip.note } : {}) } : null;
}

/** Only food that really is in the saved target may leave the source. */
export function refsPresentInTarget(move: MealMove, targetItems: LoggedFoodItem[]): ClipboardRef[] {
  const ids = new Set(targetItems.flatMap((it) => [it.id, ...(it.components || []).map((c) => c.id)]));
  return move.refs.filter((r) => r.pastedIds.some((id) => ids.has(id)));
}

/** What stays in the source: only a photo that really is on the saved target may leave. */
export function removeMovedPhotos(move: MealMove, sourcePhotos: string[], targetPhotos: string[]): string[] {
  return sourcePhotos.filter((u) => !(move.photos.includes(u) && targetPhotos.includes(u)));
}

/** The source's description: it leaves only when it is on the saved target and was not edited since the cut. */
export function noteAfterMove(move: MealMove, sourceNote: string | undefined, targetNote: string | undefined): string | undefined {
  const moved = Boolean(move.note) && (sourceNote || '').trim() === move.note && (targetNote || '').includes(move.note!);
  return moved ? '' : sourceNote;
}
