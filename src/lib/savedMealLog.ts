import {
  cloneFoodItemWithFreshIds,
  computeYieldPortionDish,
  groupItemsAsCompositeDish,
  hasCompositeComponents,
  scaleCompositeDishByFactor,
  stripNestedComponents,
} from './compositeDishes';
import { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';

/**
 * Logging a saved meal into a meal, one rule for every path (saved-meals library, the drawer's hub and search rows,
 * MCP `log_saved_meal`).
 *
 * A "home pot" preset (`recipeYieldGrams` > 0) stores the RAW ingredients of the whole pot and the cooked weight of
 * the whole pot. It can only be logged as a plate: the grams on the plate are required, and the plate gets
 * (plate / yield) of every ingredient. Logging its items as they are would add the whole pot (the old bug).
 */

export type SavedMealLogPreset = Pick<SavedMealPreset, 'id' | 'title' | 'items' | 'presetKind' | 'recipeYieldGrams'>;

export type SavedMealLogError =
  /** a home pot needs the grams on the plate */
  | 'POT_NEEDS_SERVING_GRAMS'
  /** `servings` scales a whole preset; a home pot is logged by plate grams instead */
  | 'SERVINGS_NOT_FOR_POT'
  /** plate grams were given for a preset that is not a home pot */
  | 'SERVING_GRAMS_NOT_FOR_POT'
  | 'EMPTY';

export type SavedMealLogResult =
  | { ok: true; items: LoggedFoodItem[]; potPlateGrams?: number }
  | { ok: false; error: SavedMealLogError };

export function isPotPreset(preset: Pick<SavedMealPreset, 'recipeYieldGrams'> | null | undefined): boolean {
  return Boolean(preset) && Number(preset!.recipeYieldGrams) > 0;
}

/** The pot's raw ingredients, flat (a pot preset usually holds one dish whose components are the ingredients). */
export function potRawIngredients(preset: Pick<SavedMealPreset, 'items'>): LoggedFoodItem[] {
  return (preset.items || []).flatMap((it) =>
    hasCompositeComponents(it) ? it.components!.map(stripNestedComponents) : [stripNestedComponents(it)]
  );
}

function rand(): string {
  return Math.random().toString(36).slice(2, 6);
}

/**
 * One plate from a home pot. Components get fresh ids: `computeYieldPortionDish` keeps the preset's ingredient ids,
 * so two plates from the same pot in one meal shared component ids (selection, history and restore work by id).
 */
export function buildPotPlateFromPreset(
  preset: SavedMealLogPreset,
  servingGrams: number,
  opts: { idPrefix?: string } = {}
): LoggedFoodItem | null {
  const raw = potRawIngredients(preset);
  if (!isPotPreset(preset) || raw.length === 0) return null;
  const dish = computeYieldPortionDish({
    title: preset.title,
    rawIngredients: raw,
    cookedYieldGrams: Number(preset.recipeYieldGrams),
    servingGrams,
    source: 'manual',
    sourcePresetId: preset.id,
  });
  const prefix = opts.idPrefix || 'pot';
  const ts = Date.now();
  return {
    ...dish,
    id: `${prefix}-${ts}-${rand()}`,
    components: (dish.components || []).map((c, idx) => ({ ...c, id: `${prefix}-c-${ts}-${idx}-${rand()}` })),
  };
}

export function buildItemsFromSavedMeal(
  preset: SavedMealLogPreset,
  opts: { idPrefix: string; servings?: number; servingGrams?: number }
): SavedMealLogResult {
  if (!Array.isArray(preset.items) || preset.items.length === 0) return { ok: false, error: 'EMPTY' };

  if (isPotPreset(preset)) {
    if (opts.servings !== undefined && opts.servings !== 1) return { ok: false, error: 'SERVINGS_NOT_FOR_POT' };
    const grams = Number(opts.servingGrams);
    if (!Number.isFinite(grams) || grams <= 0) return { ok: false, error: 'POT_NEEDS_SERVING_GRAMS' };
    const plate = buildPotPlateFromPreset(preset, grams, { idPrefix: opts.idPrefix });
    if (!plate) return { ok: false, error: 'EMPTY' };
    return { ok: true, items: [plate], potPlateGrams: plate.grams };
  }

  if (opts.servingGrams !== undefined) return { ok: false, error: 'SERVING_GRAMS_NOT_FOR_POT' };
  const servings = opts.servings === undefined ? 1 : Number(opts.servings);
  const source =
    preset.presetKind === 'dish' && preset.items.length > 1
      ? [groupItemsAsCompositeDish(preset.items, preset.title, { sourcePresetId: preset.id })]
      : preset.items;
  const items = source.map((it) => {
    const cloned = cloneFoodItemWithFreshIds(it, opts.idPrefix, { sourcePresetId: preset.id });
    return servings === 1 ? cloned : scaleCompositeDishByFactor(cloned, servings);
  });
  return { ok: true, items };
}

/** The text the app shows after a pot plate is added; MCP uses the same words in the meal history. */
export function potPlateSummaryHe(title: string, grams: number): string {
  return `נוספה מנת צלחת (${Math.round(grams)}g) מתוך הסיר "${title}"`;
}
