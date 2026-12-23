import { generateSecureId, sanitizeNumber, sanitizeText } from '@/lib/serverAuth';
import { MAX_RECIPE_YIELD_GRAMS } from '@/lib/itemLimits';
import type { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';

/**
 * Saved meals (presets): the one builder used by /api/data (app saves) and MCP (upsert_saved_meal).
 * Moved out of src/app/api/data/route.ts unchanged; the item sanitizer is passed in (the route's client-input
 * sanitizer, or MCP's bound for items it copies from the stored diary).
 */

/** At most this many saved meals per trainee. A new one past the cap is refused (it used to push out the oldest). */
export const MAX_SAVED_MEALS = 120;

export function buildSanitizedSavedPreset(
  raw: Partial<SavedMealPreset>,
  existing: SavedMealPreset | undefined,
  sanitizeItems: (raw: unknown) => LoggedFoodItem[]
): SavedMealPreset | null {
  const title = sanitizeText(raw.title ?? existing?.title, 90);
  // recipeYieldGrams: a positive number sets the pot's cooked weight, an explicit 0 turns the pot back into a plain
  // saved meal, anything else keeps the stored value.
  const yieldRaw = raw.recipeYieldGrams;
  const clearsPot = yieldRaw !== undefined && yieldRaw !== null && Number(yieldRaw) === 0;
  const recipeYieldGrams =
    yieldRaw !== undefined && Number(yieldRaw) > 0
      ? sanitizeNumber(yieldRaw, 1, MAX_RECIPE_YIELD_GRAMS, 0)
      : clearsPot
        ? undefined
        : existing?.recipeYieldGrams;
  const sanitizedItems =
    raw.items !== undefined
      ? sanitizeItems(raw.items)
      : existing?.items || [];
  // The pot's dish carries the yield too (the library sets both); left there, a dish logged from the saved meal would
  // still count as a pot plate. A logged plate kept in a saved meal (it has its cooked/raw ratio) keeps its own.
  const items = clearsPot
    ? sanitizedItems.map((it) => {
        if (it.recipeYieldGrams === undefined || it.potCookedPerRawGram) return it;
        const { recipeYieldGrams: _y, ...rest } = it;
        void _y;
        return rest as LoggedFoodItem;
      })
    : sanitizedItems;
  if (!title || items.length === 0) return null;

  const totals = items.reduce(
    (acc, it) => ({
      calories: acc.calories + (Number(it.macros?.calories) || 0),
      protein: acc.protein + (Number(it.macros?.protein) || 0),
      carbs: acc.carbs + (Number(it.macros?.carbs) || 0),
      fat: acc.fat + (Number(it.macros?.fat) || 0),
    }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 }
  );

  const rawPhotos = Array.isArray(raw.photoDataUrls)
    ? raw.photoDataUrls
        .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 400000)
        .slice(0, 3)
    : existing?.photoDataUrls;
  const singlePhoto =
    typeof raw.photoDataUrl === 'string' && raw.photoDataUrl.length < 400000
      ? raw.photoDataUrl
      : rawPhotos?.[0] || existing?.photoDataUrl;

  const nowIso = new Date().toISOString();
  return {
    id: sanitizeText(raw.id, 60) || existing?.id || generateSecureId('mealpreset'),
    title,
    mealSlotId: raw.mealSlotId
      ? sanitizeText(raw.mealSlotId, 50)
      : existing?.mealSlotId,
    presetKind:
      raw.presetKind === 'dish' || raw.presetKind === 'meal'
        ? raw.presetKind
        : existing?.presetKind,
    ...(recipeYieldGrams !== undefined ? { recipeYieldGrams } : {}),
    items,
    totalCalories: Math.round(totals.calories),
    totalProtein: Math.round(totals.protein * 10) / 10,
    totalCarbs: Math.round(totals.carbs * 10) / 10,
    totalFat: Math.round(totals.fat * 10) / 10,
    photoDataUrls: rawPhotos,
    photoDataUrl: singlePhoto,
    contextSummary:
      raw.contextSummary !== undefined
        ? sanitizeText(raw.contextSummary, 240)
        : existing?.contextSummary,
    contextParams: raw.contextParams || existing?.contextParams,
    aiEngine:
      raw.aiEngine !== undefined
        ? sanitizeText(raw.aiEngine, 60)
        : existing?.aiEngine,
    isAiFallback:
      raw.isAiFallback !== undefined ? Boolean(raw.isAiFallback) : existing?.isAiFallback,
    fallbackReason:
      raw.fallbackReason !== undefined
        ? sanitizeText(raw.fallbackReason, 160)
        : existing?.fallbackReason,
    isFavorite:
      raw.isFavorite !== undefined ? Boolean(raw.isFavorite) : existing?.isFavorite ?? false,
    isPinned:
      raw.isPinned !== undefined ? Boolean(raw.isPinned) : existing?.isPinned ?? false,
    useCount:
      raw.useCount !== undefined
        ? sanitizeNumber(raw.useCount, 0, 100000, existing?.useCount ?? 1)
        : existing?.useCount ?? 1,
    lastUsedAt: raw.lastUsedAt || existing?.lastUsedAt || nowIso,
    createdAt: existing?.createdAt || raw.createdAt || nowIso,
    updatedAt: nowIso,
    coachQuestion: existing?.coachQuestion,
    ...(existing?.chat !== undefined ? { chat: existing.chat } : {}),
    ...(existing?.chatReadState !== undefined
      ? { chatReadState: existing.chatReadState }
      : {}),
  };
}
