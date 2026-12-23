import { aiOriginOf } from '@/lib/aiBadge';
import type { FoodCatalogItem, MacroTargets } from '@/types/nutrition';

/** AI-resolved products live in ai_barcode_products, not in the catalog: /api/food/enrich cannot see them. */
export function isAiResolvedFood(food: Pick<FoodCatalogItem, 'id' | 'aiOrigin' | 'sourceSiteId'>): boolean {
  return /^ai-/.test(food.id) || aiOriginOf(food) !== undefined;
}

/**
 * Whether opening a catalog product should ask /api/food/enrich for package units / barcode / image.
 * Never for an AI product: the server would rebuild it from its name alone, with zero nutrition values.
 */
export function shouldEnrichCatalogFood(food: FoodCatalogItem): boolean {
  if (!food.sourceUrl || isAiResolvedFood(food)) return false;
  return !food.barcode || !food.units.some((u) => Math.round(u.grams) !== 100);
}

function hasNutritionValues(m: MacroTargets | null | undefined): m is MacroTargets {
  if (!m) return false;
  const nums = [m.calories, m.protein, m.carbs, m.fat];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return false;
  return nums.some((n) => n > 0);
}

/**
 * Applies an enrichment answer to the item the user already sees. Enrichment adds units, barcode, brand and
 * image; it must never wipe real nutrition values (the server answers from a zero-valued stand-in when the
 * item is not in the catalog), so the current values win whenever the answer carries none.
 */
export function mergeEnrichedFood(current: FoodCatalogItem, enriched: FoodCatalogItem): FoodCatalogItem {
  const keepCurrentValues = hasNutritionValues(current.per100g) && !hasNutritionValues(enriched.per100g);
  return {
    ...current,
    ...enriched,
    per100g: keepCurrentValues ? { ...current.per100g } : enriched.per100g,
    units: enriched.units?.length ? enriched.units : current.units,
  };
}
