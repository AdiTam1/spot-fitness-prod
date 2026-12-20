import type { LoggedFoodItem, SavedMealPreset, TraineeProfile } from '@/types/nutrition';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { agentWrite, fail, fingerprint, isValidDateKey, projectSavedMealCore, safeText, type DiaryResult } from '@/lib/mcpDiary';
import { israelDateKey } from '@/lib/mcpWater';
import { clampLoggedItems } from '@/lib/loggedItemClamp';
import { groupItemsAsCompositeDish, hasCompositeComponents } from '@/lib/compositeDishes';
import { buildSanitizedSavedPreset, MAX_SAVED_MEALS } from '@/lib/savedMealPreset';
import { resolveMealPhotos } from '@/lib/mealHistory';
import { extractMediaPathFromUrl } from '@/lib/mediaServer';
import { MAX_RECIPE_YIELD_GRAMS } from '@/lib/itemLimits';

/**
 * Saved meals from MCP (spec C4, docs/specs/DISH_GROUPING_SPEC.md): create one from items already logged in the diary,
 * edit it, delete it. The preset itself is built by the same builder as the app's saves (src/lib/savedMealPreset.ts).
 * These writes touch no diary day, so no date lock or coach-edit gate applies; reading the source meal needs diary:read.
 */

/** Same cap as the app's item sanitizer for a saved meal. */
export const MAX_SAVED_MEAL_ITEMS = 35;

export interface UpsertSavedMealInput {
  saved_meal_id?: string;
  title?: string;
  kind?: 'dish' | 'meal';
  from_meal?: { date?: string; meal_slot_id: string; item_ids?: string[] };
  /** Home pot: cooked weight of the WHOLE pot (its items are the raw ingredients of the whole pot). 0 clears it. */
  recipe_yield_grams?: number;
  pinned?: boolean;
  favorite?: boolean;
  idempotency_key: string;
}

type SavedMealOut = ReturnType<typeof projectSavedMealCore> & { pinned: boolean; favorite: boolean };

function projectOut(p: SavedMealPreset): SavedMealOut {
  return { ...projectSavedMealCore(p), pinned: Boolean(p.isPinned), favorite: Boolean(p.isFavorite) };
}

/** A logged item copied into a saved meal: the marks that belong to one diary meal are dropped (also inside a dish). */
function stripMealMarks(it: LoggedFoodItem): LoggedFoodItem {
  const { coachBadge: _b, coachPrevSummary: _p, coachEditedAt: _a, coachEditedBy: _e, itemTime: _t, ...rest } = it;
  return hasCompositeComponents(rest as LoggedFoodItem)
    ? ({ ...rest, components: rest.components!.map(stripMealMarks) } as LoggedFoodItem)
    : (rest as LoggedFoodItem);
}

function withYield(items: LoggedFoodItem[], yieldGrams: number | undefined): LoggedFoodItem[] {
  // The library's pot keeps the yield on its one dish too (computeYieldPortionDish reads either).
  if (items.length !== 1 || !hasCompositeComponents(items[0])) return items;
  const { recipeYieldGrams: _y, ...dish } = items[0];
  return [yieldGrams ? { ...dish, recipeYieldGrams: yieldGrams } : (dish as LoggedFoodItem)];
}

const normTitle = (s: unknown) => safeText(s, 90).toLocaleLowerCase('he').replace(/\s+/g, ' ').trim();

const storedPhoto = (url: unknown): url is string => typeof url === 'string' && Boolean(extractMediaPathFromUrl(url));

export async function upsertSavedMealForAgent(
  traineeId: string,
  input: UpsertSavedMealInput,
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<{ saved_meal: SavedMealOut; created: boolean; replayed: boolean }>> {
  const editId = input.saved_meal_id === undefined ? '' : safeText(input.saved_meal_id, 60);
  if (input.saved_meal_id !== undefined && !editId) return fail('INVALID_INPUT', 'saved_meal_id is empty');
  const creating = !editId;
  const title = input.title === undefined ? undefined : safeText(input.title, 90);
  if (input.title !== undefined && (!title || title.length < 2)) return fail('INVALID_INPUT', 'title must be 2-90 characters');
  if (creating && !title) return fail('INVALID_INPUT', 'title is required to create a saved meal');
  if (creating && !input.from_meal) return fail('INVALID_INPUT', 'from_meal is required to create a saved meal: the items come from a meal already logged (get_day)');
  if (input.kind !== undefined && input.kind !== 'dish' && input.kind !== 'meal') return fail('INVALID_INPUT', "kind must be 'dish' or 'meal'");
  const yieldIn = input.recipe_yield_grams;
  if (yieldIn !== undefined && (!Number.isFinite(Number(yieldIn)) || Number(yieldIn) < 0 || Number(yieldIn) > MAX_RECIPE_YIELD_GRAMS)) {
    return fail('INVALID_INPUT', `recipe_yield_grams must be between 1 and ${MAX_RECIPE_YIELD_GRAMS} (0 clears it)`);
  }
  const src = input.from_meal;
  const srcDate = src?.date ?? israelDateKey(now);
  const srcSlot = src ? safeText(src.meal_slot_id, 60) : '';
  const srcIds = src?.item_ids?.map((id) => safeText(id, 80));
  if (src) {
    if (!isValidDateKey(srcDate)) return fail('INVALID_INPUT', 'from_meal.date must be YYYY-MM-DD');
    if (!srcSlot) return fail('INVALID_INPUT', 'from_meal.meal_slot_id is required (from get_day.slots)');
    if (srcIds && (srcIds.length === 0 || srcIds.some((id) => !id))) return fail('INVALID_INPUT', 'from_meal.item_ids must be non-empty ids, or omitted for the whole meal');
    if (srcIds && new Set(srcIds).size !== srcIds.length) return fail('INVALID_INPUT', 'An id is given twice in from_meal.item_ids');
  }
  // A new saved meal gets an id derived from the key, so a replay can find it again.
  const newId = `mealpreset-mcp-${fingerprint([traineeId, input.idempotency_key])}`;
  const action = `mcp.upsert_saved_meal:${fingerprint([editId, title ?? '', input.kind ?? '', srcDate, srcSlot, srcIds ?? '', yieldIn ?? '', input.pinned ?? '', input.favorite ?? ''])}`;
  return agentWrite<{ saved_meal: SavedMealOut; created: boolean; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action,
    ...(src ? { alsoScopes: ['diary:read' as const] } : {}),
    replay: (t) => {
      const p = (t.savedMeals || []).find((m) => m.id === (editId || newId));
      return p ? { ok: true, saved_meal: projectOut(p), created: creating, replayed: true } : fail('NOT_FOUND', 'That saved meal no longer exists');
    },
    apply: (t: TraineeProfile) => {
      const current = t.savedMeals || [];
      const existing = editId ? current.find((m) => m.id === editId) : undefined;
      if (editId && !existing) return fail('NOT_FOUND', 'No such saved meal (use search_food and its saved_meals)');
      // The new id comes from the key: a retry after the key left the replay window must not add a second copy.
      const sameKeyCopy = creating ? current.find((m) => m.id === newId) : undefined;
      if (sameKeyCopy) return { next: t, result: { ok: true, saved_meal: projectOut(sameKeyCopy), created: true, replayed: true } };
      if (creating && current.length >= MAX_SAVED_MEALS) {
        return fail('SAVED_MEALS_FULL', `The user already has ${MAX_SAVED_MEALS} saved meals, the maximum. Nothing was saved: ask which one to delete (delete_saved_meal), then try again.`);
      }
      const kind = input.kind ?? existing?.presetKind ?? 'meal';
      let items: LoggedFoodItem[] | undefined;
      let photo: string | undefined;
      if (src) {
        const meal = t.logs?.[srcDate]?.meals?.[srcSlot];
        const mealItems = meal?.items || [];
        if (mealItems.length === 0) return fail('NOT_FOUND', 'That meal has no items on that date (see get_day for the same date)');
        let picked: LoggedFoodItem[];
        if (srcIds) {
          const missing = srcIds.find((id) => !mealItems.some((it) => it.id === id));
          if (missing) return fail('NOT_FOUND', `Item not in this meal (${missing}): use top-level item ids from get_day for the same date and meal`);
          picked = mealItems.filter((it) => srcIds.includes(it.id));
        } else {
          picked = mealItems;
        }
        if (picked.length > MAX_SAVED_MEAL_ITEMS) return fail('INVALID_INPUT', `A saved meal holds at most ${MAX_SAVED_MEAL_ITEMS} items`);
        const copied = picked.map(stripMealMarks);
        // Like the app's "save as one dish": several items saved as a dish become one dish holding them.
        items = kind === 'dish' && copied.length > 1 ? [groupItemsAsCompositeDish(copied, title ?? existing?.title ?? 'מנה')] : copied;
        // Only a stored-media URL: an inline (data:) photo would copy base64 into the trainee row.
        const ph = resolveMealPhotos(meal).find(storedPhoto);
        if (ph && !existing?.photoDataUrl) photo = ph;
      }
      const baseItems = items ?? existing?.items ?? [];
      const yieldNext = yieldIn === undefined ? Number(existing?.recipeYieldGrams) || undefined : Math.round(Number(yieldIn)) || undefined;
      if (yieldNext && kind !== 'dish') return fail('INVALID_INPUT', "recipe_yield_grams (home pot) needs kind 'dish'");
      const built = buildSanitizedSavedPreset(
        {
          ...(creating ? { id: newId, useCount: 0, isPinned: false, isFavorite: false } : {}),
          ...(title ? { title } : {}),
          presetKind: kind,
          ...(src ? { mealSlotId: srcSlot } : {}),
          items: withYield(baseItems, yieldNext),
          ...(photo ? { photoDataUrl: photo, photoDataUrls: [photo] } : {}),
          ...(input.pinned !== undefined ? { isPinned: input.pinned } : {}),
          ...(input.favorite !== undefined ? { isFavorite: input.favorite } : {}),
        },
        existing,
        (raw) => clampLoggedItems((Array.isArray(raw) ? raw : []) as LoggedFoodItem[])
      );
      if (!built) return fail('INVALID_INPUT', 'A saved meal needs a title and at least one item');
      // The builder keeps the old yield when none is given; 0 from the agent clears it.
      const preset: SavedMealPreset = { ...built, recipeYieldGrams: yieldNext };
      if (!yieldNext) delete preset.recipeYieldGrams;
      const savedMeals = existing ? current.map((m) => (m.id === existing.id ? preset : m)) : [preset, ...current];
      return {
        next: { ...t, savedMeals },
        result: { ok: true, saved_meal: projectOut(preset), created: creating, replayed: false },
      };
    },
  });
}

export async function deleteSavedMealForAgent(
  traineeId: string,
  input: { saved_meal_id: string; title: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<{ deleted: { saved_meal_id: string; title: string }; replayed: boolean }>> {
  const id = safeText(input.saved_meal_id, 60);
  if (!id) return fail('INVALID_INPUT', 'saved_meal_id is required (from search_food.saved_meals)');
  const confirmTitle = normTitle(input.title);
  if (!confirmTitle) return fail('INVALID_INPUT', 'title is required: the saved meal\'s title as search_food shows it');
  return agentWrite<{ deleted: { saved_meal_id: string; title: string }; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.delete_saved_meal:${fingerprint([id])}`,
    replay: () => ({ ok: true, deleted: { saved_meal_id: id, title: '' }, replayed: true }),
    apply: (t) => {
      const hit = (t.savedMeals || []).find((m) => m.id === id);
      if (!hit) return fail('NOT_FOUND', 'No such saved meal (use search_food and its saved_meals)');
      // Deleting cannot be undone: the id and the title must name the same saved meal (a wrong or invented id fails).
      if (normTitle(hit.title) !== confirmTitle) {
        return fail('INVALID_INPUT', `That saved_meal_id is "${safeText(hit.title, 90)}", not the title given. Nothing was deleted: check with search_food which saved meal the user means.`);
      }
      return {
        next: { ...t, savedMeals: (t.savedMeals || []).filter((m) => m.id !== id) },
        result: { ok: true, deleted: { saved_meal_id: id, title: safeText(hit.title, 90) }, replayed: false },
      };
    },
  });
}
