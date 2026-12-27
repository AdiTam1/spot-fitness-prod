import { calculateMacrosForGrams, sumMacros } from '../data/israeliFoodCatalog';
import { MAX_RECIPE_COMPONENT_GRAMS, MAX_RECIPE_YIELD_GRAMS } from './itemLimits';
import {
  FoodInputConfidence,
  LoggedFoodItem,
  MacroTargets,
} from '@/types/nutrition';

function round1(val: number): number {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function clampGrams(val: unknown, fallback = 100): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(MAX_RECIPE_COMPONENT_GRAMS, Math.max(0.1, round1(num)));
}

/**
 * The cooked weight of a whole home pot. Bounded by MAX_RECIPE_YIELD_GRAMS (the server's limit), not by the
 * per-component limit of `clampGrams`: a 15 kg pot clamped to 10 kg made every plate 1.5x too high.
 */
export function clampYieldGrams(val: unknown, fallback = 100): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(MAX_RECIPE_YIELD_GRAMS, Math.max(0.1, round1(num)));
}

export function hasCompositeComponents(
  item?: Pick<LoggedFoodItem, 'components'> | null
): boolean {
  return Boolean(item && Array.isArray(item.components) && item.components.length > 0);
}

/**
 * אוכף עומק של עד 3 רמות בלבד (ארוחה -> מנה -> מרכיבים):
 * למרכיב בתוך מנה לעולם לא יכולים להיות תתי-מרכיבים.
 */
export function stripNestedComponents(item: LoggedFoodItem): LoggedFoodItem {
  if (!item.components) return item;
  const copy = { ...item };
  delete copy.components;
  return copy;
}

export function derivePer100gSafe(
  macros: MacroTargets,
  grams: number
): MacroTargets | undefined {
  const safeGrams = Number(grams) || 0;
  if (safeGrams < 0.1) return undefined;
  const factor = 100 / safeGrams;
  const cal100 = Math.round((Number(macros.calories) || 0) * factor);
  const p100 = round2((Number(macros.protein) || 0) * factor);
  const c100 = round2((Number(macros.carbs) || 0) * factor);
  const f100 = round2((Number(macros.fat) || 0) * factor);

  const hasAny = cal100 > 0 || p100 > 0 || c100 > 0 || f100 > 0;
  if (!hasAny || cal100 > 950 || p100 > 100 || c100 > 100 || f100 > 100) {
    return undefined;
  }
  return {
    calories: Math.max(0, cal100),
    protein: Math.max(0, p100),
    carbs: Math.max(0, c100),
    fat: Math.max(0, f100),
  };
}

/**
 * מסכם מנה מורכבת מתוך המרכיבים שלה כך שהגרמים והמאקרו של כותרת המנה תמיד תואמים ב-100%.
 */
export function recalculateParentDish(dish: LoggedFoodItem): LoggedFoodItem {
  if (!hasCompositeComponents(dish)) return dish;

  const cleanComponents = dish.components!.map(stripNestedComponents);
  // A pot plate: its pot ingredients are RAW-relative grams; the plate weighs their cooked equivalent.
  const cookedPerRaw = potPlateFactor(dish);
  const totalGrams = round1(
    cleanComponents.reduce(
      (acc, c) => acc + clampGrams(c.grams, 0) * (cookedPerRaw && c.potIngredient ? cookedPerRaw : 1),
      0
    )
  );
  const safeGrams = Math.max(0.1, totalGrams);
  const totalMacros = sumMacros(cleanComponents.map((c) => c.macros));
  const per100g = derivePer100gSafe(totalMacros, safeGrams);

  const { per100g: _staleParentPer100g, ...dishWithoutPer100g } = dish;
  void _staleParentPer100g;
  return {
    ...dishWithoutPer100g,
    grams: safeGrams,
    macros: totalMacros,
    ...(per100g ? { per100g } : {}),
    unitLabel: amountLabelForGrams({ ...dish, components: cleanComponents }, safeGrams),
    components: cleanComponents,
  };
}

/**
 * The stored `unitLabel` text of an item that now weighs `grams`. The diary prints `unitLabel` as is, so every
 * code path that changes the grams must rebuild it, or the row keeps showing the old weight.
 */
export function amountLabelForGrams(item: LoggedFoodItem, grams: number): string {
  if (hasCompositeComponents(item)) {
    const yieldG = Number(item.recipeYieldGrams) || 0;
    return potPlateFactor(item) && yieldG > 0
      ? `מנה מהסיר (${Math.round(grams)} גרם · מתוך ${Math.round(yieldG)}g)`
      : `מנה (${Math.round(grams)} גרם · ${item.components!.length} מרכיבים)`;
  }
  return `${grams % 1 === 0 ? Math.round(grams) : grams} גרם${item.potIngredient ? ' (גלם יחסי)' : ''}`;
}

/**
 * The amount text to show for a logged item. Entries saved before the MCP edit rebuilt the label still carry the old
 * weight in it ("מנה (305 גרם · 3 מרכיבים)" on a 274 g dish), and items logged by an agent carry a bare "גרם".
 * `grams` is the source of truth: a label whose weight disagrees with it is replaced by the plain weight. In
 * "2 × פרוסה (30 גרם)" the written weight is per unit, so it is compared as 60 g.
 * The text is the whole amount: never print `quantity` next to it.
 */
export function displayAmountLabel(item: LoggedFoodItem): string {
  const label = (item.unitLabel || '').trim();
  const grams = Number(item.grams) || 0;
  if (grams <= 0) return label;
  if (!label || label === 'גרם') return amountLabelForGrams(item, grams);
  const written = label.match(/(\d+(?:\.\d+)?)\s*גרם/);
  if (!written) return label;
  const units = label.match(/^(\d+(?:\.\d+)?)\s*×/);
  const labelGrams = Number(written[1]) * (units ? Number(units[1]) : 1);
  // Units may be off by the same margin add_food_item accepts (2 g / 5%); a plain weight only by rounding.
  const agrees = units
    ? Math.abs(labelGrams - grams) <= Math.max(2, labelGrams * 0.05)
    : Math.abs(labelGrams - grams) < 1;
  return agrees ? label : amountLabelForGrams(item, grams);
}

/** Bounds of a pot's cooked/raw ratio (water boiled off, or rice/pasta that soaks it up). */
export const MIN_POT_COOKED_PER_RAW = 0.05;
export const MAX_POT_COOKED_PER_RAW = 20;

function potPlateFactor(dish: LoggedFoodItem): number {
  const f = Number(dish.potCookedPerRawGram);
  return Number.isFinite(f) && f >= MIN_POT_COOKED_PER_RAW && f <= MAX_POT_COOKED_PER_RAW ? f : 0;
}

/**
 * `per100g` is the source of truth when an item is rescaled, but only while it still
 * describes the item's own macros. A manual edit of calories/protein/carbs/fat changes
 * `macros`; if `per100g` were left behind, the next grams change would recompute from the
 * old per-100g and silently throw the edit away. The tolerance only covers the rounding
 * that `calculateMacrosForGrams` itself applies (0.1 g / 1 kcal, plus per-100g rounding).
 */
export function per100gMatchesMacros(
  per100g: MacroTargets | undefined,
  macros: MacroTargets,
  grams: number
): boolean {
  if (!per100g) return false;
  const g = Math.max(0.1, Number(grams) || 0);
  const expected = calculateMacrosForGrams(per100g, g);
  const macroTol = 0.06 + 0.0005 * g;
  const calTol = 1 + 0.005 * g;
  return (
    Math.abs(expected.calories - (Number(macros.calories) || 0)) <= calTol &&
    Math.abs(expected.protein - (Number(macros.protein) || 0)) <= macroTol &&
    Math.abs(expected.carbs - (Number(macros.carbs) || 0)) <= macroTol &&
    Math.abs(expected.fat - (Number(macros.fat) || 0)) <= macroTol
  );
}

function per100gWithinBounds(p: MacroTargets): boolean {
  return p.calories <= 950 && p.protein <= 100 && p.carbs <= 100 && p.fat <= 100;
}

/**
 * Applies a manual edit of one macro and keeps `per100g` in step with it, so later
 * grams changes (stepper, typed grams, x0.5/x2) scale the EDITED value instead of
 * reverting to the catalog/AI per-100g.
 */
export function applyManualMacroEdit(
  item: LoggedFoodItem,
  field: 'calories' | 'protein' | 'carbs' | 'fat',
  value: number
): LoggedFoodItem {
  const grams = Math.max(0.1, Number(item.grams) || 0);
  const nextMacros: MacroTargets = { ...item.macros, [field]: value };

  // Keep the precise per-100g of the untouched fields; heal it first if it was already stale.
  const base = per100gMatchesMacros(item.per100g, item.macros, grams)
    ? item.per100g
    : derivePer100gSafe(item.macros, grams);
  let per100g: MacroTargets | undefined = base
    ? { ...base, [field]: round2((value * 100) / grams) }
    : undefined;
  if (!per100g || !per100gWithinBounds(per100g)) {
    per100g = derivePer100gSafe(nextMacros, grams);
  }

  const { per100g: _old, ...rest } = item;
  void _old;
  return {
    ...rest,
    macros: nextMacros,
    ...(per100g ? { per100g } : {}),
    inputConfidence: 'reported',
  };
}

function scaleSimpleItemMacros(
  item: LoggedFoodItem,
  newGrams: number
): MacroTargets {
  if (item.per100g) {
    return calculateMacrosForGrams(item.per100g, newGrams);
  }
  const prevGrams = Math.max(0.1, Number(item.grams) || 100);
  const ratio = newGrams / prevGrams;
  return {
    calories: Math.max(0, Math.round((item.macros.calories || 0) * ratio)),
    protein: round1(Math.max(0, (item.macros.protein || 0) * ratio)),
    carbs: round1(Math.max(0, (item.macros.carbs || 0) * ratio)),
    fat: round1(Math.max(0, (item.macros.fat || 0) * ratio)),
  };
}

export function scaleSimpleFoodItemGrams(
  item: LoggedFoodItem,
  targetGrams: number
): LoggedFoodItem {
  const grams = clampGrams(targetGrams, item.grams || 100);
  // A per100g that no longer matches the item's macros (manual edit, older saved data) is not trusted.
  const per100g = per100gMatchesMacros(item.per100g, item.macros, item.grams)
    ? item.per100g
    : derivePer100gSafe(item.macros, item.grams);
  const { per100g: _old, ...rest } = item;
  void _old;
  const macros = scaleSimpleItemMacros({ ...rest, ...(per100g ? { per100g } : {}) }, grams);
  return {
    ...rest,
    grams,
    ...(per100g ? { per100g } : {}),
    macros,
    unitLabel: amountLabelForGrams(item, grams),
  };
}

/**
 * משנה כמות של מנה מורכבת לפי פקטור (למשל 0.5x / 1.5x / 2x) או פריט בודד.
 */
export function scaleCompositeDishByFactor(
  item: LoggedFoodItem,
  factor: number
): LoggedFoodItem {
  return scaleDishByFactorUnbounded(item, Math.max(0.05, Math.min(20, Number(factor) || 1)));
}

function scaleDishByFactorUnbounded(
  item: LoggedFoodItem,
  safeFactor: number
): LoggedFoodItem {
  if (!hasCompositeComponents(item)) {
    return scaleSimpleFoodItemGrams(item, clampGrams(item.grams * safeFactor, item.grams));
  }
  const scaledChildren = item.components!.map((comp) =>
    scaleSimpleFoodItemGrams(comp, clampGrams(comp.grams * safeFactor, comp.grams))
  );
  return recalculateParentDish({
    ...item,
    quantity: round1((item.quantity || 1) * safeFactor),
    components: scaledChildren,
  });
}

export function scaleLoggedItemToGrams(
  item: LoggedFoodItem,
  targetGrams: number
): LoggedFoodItem {
  const nextGrams = clampGrams(targetGrams, item.grams || 100);
  if (!hasCompositeComponents(item)) {
    return scaleSimpleFoodItemGrams(item, nextGrams);
  }
  const curGrams = Math.max(0.1, Number(item.grams) || nextGrams);
  // Typed/exact grams must be honoured, so the x0.05..x20 bound of the quick-scale buttons does not apply here.
  return scaleDishByFactorUnbounded(item, Math.max(0.001, Math.min(1000, nextGrams / curGrams)));
}

/**
 * מחשבון "סיר ביתי" (גלם -> מוכן):
 * מקבל את מרכיבי הסיר המלא (לפני בישול), את משקל הסיר המוכן הכולל ואת משקל הצלחת שנלקח,
 * ומחזיר מנה מורכבת מדויקת עם היחס המדויק של שמן וכל מרכיב בצלחת.
 */
export function computeYieldPortionDish(params: {
  title: string;
  rawIngredients: LoggedFoodItem[];
  cookedYieldGrams: number;
  servingGrams: number;
  source?: LoggedFoodItem['source'];
  sourcePresetId?: string;
}): LoggedFoodItem {
  const yieldG = clampYieldGrams(params.cookedYieldGrams, 100);
  const serveG = clampGrams(params.servingGrams, yieldG);
  const ratio = serveG / yieldG;
  const rawPotGrams = params.rawIngredients.reduce((acc, r) => acc + (Number(r.grams) || 0), 0);
  const cookedPerRaw = rawPotGrams > 0 ? yieldG / rawPotGrams : 0;
  const factorOk = cookedPerRaw >= MIN_POT_COOKED_PER_RAW && cookedPerRaw <= MAX_POT_COOKED_PER_RAW;

  const portionComponents = params.rawIngredients.map((raw, idx) => {
    const clean = stripNestedComponents(raw);
    const derivedPer100 = clean.per100g || derivePer100gSafe(clean.macros, clean.grams);
    const scaledRawGrams = clampGrams(clean.grams * ratio, 0.1);
    const scaledMacros: MacroTargets = {
      calories: Math.max(0, Math.round((clean.macros.calories || 0) * ratio)),
      protein: round1(Math.max(0, (clean.macros.protein || 0) * ratio)),
      carbs: round1(Math.max(0, (clean.macros.carbs || 0) * ratio)),
      fat: round1(Math.max(0, (clean.macros.fat || 0) * ratio)),
    };
    return {
      ...clean,
      id: clean.id || `pot-${Date.now()}-${idx}`,
      grams: scaledRawGrams,
      ...(derivedPer100 ? { per100g: derivedPer100 } : {}),
      macros: scaledMacros,
      unitLabel: `${scaledRawGrams % 1 === 0 ? Math.round(scaledRawGrams) : scaledRawGrams} גרם (גלם יחסי)`,
      ...(factorOk ? { potIngredient: true } : {}),
    };
  });

  const totalMacros = sumMacros(portionComponents.map((c) => c.macros));
  const per100g = derivePer100gSafe(totalMacros, serveG);

  return {
    id: `potdish-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: params.title.trim() || 'תבשיל ביתי',
    grams: serveG,
    quantity: 1,
    macros: totalMacros,
    ...(per100g ? { per100g } : {}),
    unitLabel: `מנה מהסיר (${Math.round(serveG)} גרם · מתוך ${Math.round(yieldG)}g)`,
    source: params.source || 'manual',
    ...(params.sourcePresetId ? { sourcePresetId: params.sourcePresetId } : {}),
    recipeYieldGrams: yieldG,
    ...(factorOk ? { potCookedPerRawGram: Math.round(cookedPerRaw * 10000) / 10000 } : {}),
    components: portionComponents,
  };
}

/**
 * מאחד רשימת פריטים למנה מורכבת אחת (למשל: חלב + אספרסו + סוכר -> "קפה").
 */
export function groupItemsAsCompositeDish(
  items: LoggedFoodItem[],
  dishTitle: string,
  options?: { sourcePresetId?: string; id?: string }
): LoggedFoodItem {
  const flatChildren = items.flatMap((it) =>
    hasCompositeComponents(it)
      ? it.components!.map(stripNestedComponents)
      : [stripNestedComponents(it)]
  );
  const firstSrc = flatChildren[0]?.source || 'manual';
  const baseDish: LoggedFoodItem = {
    id: options?.id || `dish-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: dishTitle.trim() || 'מנה מורכבת',
    unitLabel: 'מנה',
    quantity: 1,
    grams: 1,
    macros: { calories: 0, protein: 0, carbs: 0, fat: 0 },
    source: firstSrc,
    ...(options?.sourcePresetId ? { sourcePresetId: options.sourcePresetId } : {}),
    components: flatChildren,
  };
  return recalculateParentDish(baseDish);
}

/**
 * מוחק פריטים שלמים או מרכיבים בודדים מתוך מנות, ומחשב מחדש מנות הורה שנותרו עם מרכיבים.
 */
export function removeSelectedFromItems(
  items: LoggedFoodItem[],
  selectedIds: Set<string>
): LoggedFoodItem[] {
  const next: LoggedFoodItem[] = [];
  for (const item of items) {
    if (selectedIds.has(item.id)) {
      continue;
    }
    if (hasCompositeComponents(item)) {
      const remainingComps = item.components!.filter((c) => !selectedIds.has(c.id));
      if (remainingComps.length === 0) {
        continue;
      }
      if (remainingComps.length !== item.components!.length) {
        next.push(recalculateParentDish({ ...item, components: remainingComps }));
        continue;
      }
    }
    next.push(item);
  }
  return next;
}

/**
 * מחלץ עותק נקי של הפריטים/מנות/מרכיבים שנבחרו לצורך שמירה בארוחות שמורות.
 */
export function extractSelectedItemsForPreset(
  items: LoggedFoodItem[],
  selectedIds: Set<string>
): LoggedFoodItem[] {
  const picked: LoggedFoodItem[] = [];
  for (const item of items) {
    if (selectedIds.has(item.id)) {
      picked.push(cloneFoodItemWithFreshIds(item, 'preset'));
      continue;
    }
    if (hasCompositeComponents(item)) {
      const pickedComps = item.components!.filter((c) => selectedIds.has(c.id));
      if (pickedComps.length > 0) {
        if (pickedComps.length === item.components!.length) {
          picked.push(cloneFoodItemWithFreshIds(item, 'preset'));
        } else if (pickedComps.length === 1) {
          picked.push(cloneFoodItemWithFreshIds(pickedComps[0], 'preset'));
        } else {
          picked.push(
            recalculateParentDish({
              ...cloneFoodItemWithFreshIds(item, 'preset'),
              components: pickedComps.map((c) =>
                cloneFoodItemWithFreshIds(stripNestedComponents(c), 'preset')
              ),
            })
          );
        }
      }
    }
  }
  return picked;
}

export interface ScopedSelectionPayload {
  selectionKind: 'whole-meal' | 'top-level' | 'partial-components';
  targetItems: LoggedFoodItem[];
  lockedContextItems: LoggedFoodItem[];
  partialParentMap: Array<{
    parentId: string;
    parentName: string;
    selectedComponentIds: string[];
    lockedComponentNames: string[];
  }>;
}

export function buildSelectiveScopedPayload(
  items: LoggedFoodItem[],
  selectedIds: Set<string>
): ScopedSelectionPayload {
  if (selectedIds.size === 0) {
    return {
      selectionKind: 'whole-meal',
      targetItems: items,
      lockedContextItems: [],
      partialParentMap: [],
    };
  }

  const targetItems: LoggedFoodItem[] = [];
  const lockedContextItems: LoggedFoodItem[] = [];
  const partialParentMap: ScopedSelectionPayload['partialParentMap'] = [];

  for (const item of items) {
    if (selectedIds.has(item.id)) {
      targetItems.push(item);
      continue;
    }
    if (hasCompositeComponents(item)) {
      const selComps = item.components!.filter((c) => selectedIds.has(c.id));
      const lockedComps = item.components!.filter((c) => !selectedIds.has(c.id));
      if (selComps.length > 0) {
        targetItems.push(...selComps);
        partialParentMap.push({
          parentId: item.id,
          parentName: item.name,
          selectedComponentIds: selComps.map((c) => c.id),
          lockedComponentNames: lockedComps.map((c) => `${c.name} (${c.grams}g)`),
        });
        if (lockedComps.length > 0) {
          lockedContextItems.push({ ...item, components: lockedComps });
        }
        continue;
      }
    }
    lockedContextItems.push(item);
  }

  return {
    selectionKind: partialParentMap.length > 0 ? 'partial-components' : 'top-level',
    targetItems,
    lockedContextItems,
    partialParentMap,
  };
}

/**
 * ממזג תשובת תיקון AI סלקטיבית חזרה לארוחה מבלי לגעת במנות או מרכיבים שלא נבחרו.
 */
export function mergeScopedAdjustmentResult(params: {
  currentItems: LoggedFoodItem[];
  selectedTargetIds: string[];
  adjustedItems: LoggedFoodItem[];
}): LoggedFoodItem[] {
  const { currentItems, selectedTargetIds, adjustedItems } = params;
  if (!Array.isArray(selectedTargetIds) || selectedTargetIds.length === 0) {
    return adjustedItems;
  }

  const selSet = new Set(selectedTargetIds);
  const scoped = buildSelectiveScopedPayload(currentItems, selSet);

  // מקרה א': נבחרו רק רכיבים חלקיים מתוך מנת אב אחת -> החלף בתוכה בלבד וחשב מחדש
  if (scoped.partialParentMap.length === 1 && scoped.targetItems.length > 0) {
    const partial = scoped.partialParentMap[0];
    const hasTopLevelSelected = currentItems.some((it) => selSet.has(it.id));
    if (!hasTopLevelSelected) {
      return currentItems.map((it) => {
        if (it.id !== partial.parentId || !it.components) return it;
        const firstSelIdx = it.components.findIndex((c) => selSet.has(c.id));
        const kept = it.components.filter((c) => !selSet.has(c.id));
        const cleanedAdjusted = adjustedItems.map(stripNestedComponents);
        const mergedComps = [
          ...kept.slice(0, Math.max(0, firstSelIdx)),
          ...cleanedAdjusted,
          ...kept.slice(Math.max(0, firstSelIdx)),
        ];
        if (mergedComps.length === 0) return it;
        return recalculateParentDish({ ...it, components: mergedComps });
      });
    }
  }

  // מקרה ב': נבחרו מנות/פריטים מלאים (ואולי גם חלקיים) -> משמר את מיקום הבחירה הראשונה
  const cleanedWithoutSelected = removeSelectedFromItems(currentItems, selSet);
  const firstTopIdx = currentItems.findIndex(
    (it) =>
      selSet.has(it.id) ||
      (hasCompositeComponents(it) && it.components!.some((c) => selSet.has(c.id)))
  );
  const insertAt = firstTopIdx >= 0 ? Math.min(firstTopIdx, cleanedWithoutSelected.length) : cleanedWithoutSelected.length;

  return [
    ...cleanedWithoutSelected.slice(0, insertAt),
    ...adjustedItems,
    ...cleanedWithoutSelected.slice(insertAt),
  ];
}

export function cloneFoodItemWithFreshIds(
  item: LoggedFoodItem,
  prefix = 'copy',
  overrides?: Partial<LoggedFoodItem>
): LoggedFoodItem {
  const rand = () => Math.random().toString(36).slice(2, 6);
  const ts = Date.now();
  const basePer100 =
    item.per100g || derivePer100gSafe(item.macros, item.grams);
  const nextComps = hasCompositeComponents(item)
    ? item.components!.map((c, idx) => {
        const stripped = stripNestedComponents(c);
        const cPer100 =
          stripped.per100g || derivePer100gSafe(stripped.macros, stripped.grams);
        return {
          ...stripped,
          ...(cPer100 ? { per100g: cPer100 } : {}),
          id: `${prefix}-c-${ts}-${idx}-${rand()}`,
        };
      })
    : undefined;

  const nextItem: LoggedFoodItem = {
    ...item,
    ...(basePer100 ? { per100g: basePer100 } : {}),
    ...(nextComps ? { components: nextComps } : {}),
    ...overrides,
    id: overrides?.id || `${prefix}-${ts}-${rand()}`,
  };
  return hasCompositeComponents(nextItem) ? recalculateParentDish(nextItem) : nextItem;
}

/**
 * The "הערכת AI" badge means the AI was involved in this entry (it came from an AI analysis / correction /
 * recommendation), whatever the origin of its amount: grams the user typed are still turned into values by the AI.
 * Not by `inputConfidence`, which only says where the AMOUNT came from (reported vs estimated).
 */
export function isAiInvolvedItem(item?: Pick<LoggedFoodItem, 'source' | 'aiEngine'> | null): boolean {
  if (!item) return false;
  return item.source === 'ai-photo' || item.source === 'ai-text' || Boolean(item.aiEngine);
}

export function resolveConfidenceLabelHe(confidence?: FoodInputConfidence): string | null {
  if (confidence === 'visual-estimate') return 'הערכת AI';
  if (confidence === 'reported') return 'מדווח';
  return null;
}

export {
  filterUnacceptedSuggestedExtras,
  normalizeSuggestedExtraName,
} from './mealHistory';

// ───────────── dish edits on a meal's item list (one implementation for the app and MCP) ─────────────
// docs/specs/DISH_GROUPING_SPEC.md: group (C1), ungroup (B1/C2), extract a component / add into a dish (B2/C3).
// Every helper keeps the ids of the items it moves, so the meal history records a move, not a delete + add.

export type DishEditError =
  | 'NOT_FOUND'
  | 'NOT_TOP_LEVEL'
  | 'NOT_A_DISH'
  | 'TOO_FEW'
  | 'DUPLICATE'
  | 'POT_PLATE'
  | 'DISH_NOT_ALLOWED';

export type DishEditResult<T = Record<string, never>> =
  | ({ ok: true; items: LoggedFoodItem[] } & T)
  | { ok: false; error: DishEditError; id?: string };

/**
 * A plate from a home pot (`computeYieldPortionDish`): its grams are the COOKED plate weight while its components
 * are raw-relative amounts. Splitting it or adding to it would mix the two, so those edits are refused.
 */
export function isPotPlate(item: LoggedFoodItem | undefined): boolean {
  return Boolean(item && hasCompositeComponents(item) && Number(item.recipeYieldGrams) > 0);
}

/**
 * A home-pot plate ready for adding / taking out ingredients: its cooked/raw ratio is known, so a re-sum keeps the
 * plate's cooked weight. Plates saved before the ratio was stored get it from the plate and ingredient weights.
 * Any other item is returned as is; null = a pot plate whose ratio cannot be worked out.
 */
export function withPotFactor(dish: LoggedFoodItem): LoggedFoodItem | null {
  if (!isPotPlate(dish) || potPlateFactor(dish)) return dish;
  const raw = dish.components!.reduce((acc, c) => acc + (Number(c.grams) || 0), 0);
  const factor = raw > 0 ? Math.round((dish.grams / raw) * 10000) / 10000 : 0;
  if (!(factor >= MIN_POT_COOKED_PER_RAW && factor <= MAX_POT_COOKED_PER_RAW)) return null;
  return {
    ...dish,
    potCookedPerRawGram: factor,
    components: dish.components!.map((c) => ({ ...c, potIngredient: true })),
  };
}

/** A component outside its dish. One from a home pot keeps its RAW weight (its values refer to it) and says so. */
export function asStandaloneItem(comp: LoggedFoodItem, dish: LoggedFoodItem): LoggedFoodItem {
  const plain = stripNestedComponents(comp);
  const isRawPotShare = isPotPlate(dish) && (plain.potIngredient || !potPlateFactor(dish));
  const { potIngredient: _pot, ...rest } = plain;
  void _pot;
  if (!isRawPotShare) return rest;
  const g = Math.round(rest.grams * 10) / 10;
  return { ...rest, prepState: rest.prepState || 'גולמי', unitLabel: `${g} גרם (גולמי)` };
}

function findTopLevel(items: LoggedFoodItem[], id: string): { idx: number; error?: DishEditError } {
  const idx = items.findIndex((it) => it.id === id);
  if (idx >= 0) return { idx };
  const inside = items.some((it) => (it.components || []).some((c) => c.id === id));
  return { idx: -1, error: inside ? 'NOT_TOP_LEVEL' : 'NOT_FOUND' };
}

/**
 * The app's "אחד למנה": the selected top-level items become one dish at the first selected item's position.
 * Selected dishes are flattened (max depth 3); `flattened` names them so the caller can say so.
 */
export function groupSelectedInMeal(
  items: LoggedFoodItem[],
  ids: string[],
  title: string
): DishEditResult<{ dish: LoggedFoodItem; flattened: string[] }> {
  if (new Set(ids).size !== ids.length) return { ok: false, error: 'DUPLICATE' };
  if (ids.length < 2) return { ok: false, error: 'TOO_FEW' };
  for (const id of ids) {
    const f = findTopLevel(items, id);
    if (f.error) return { ok: false, error: f.error, id };
  }
  const sel = new Set(ids);
  const selected = items.filter((it) => sel.has(it.id));
  const firstIdx = items.findIndex((it) => sel.has(it.id));
  const dish = groupItemsAsCompositeDish(selected, title);
  const remaining = items.filter((it) => !sel.has(it.id));
  const insertAt = Math.min(Math.max(0, firstIdx), remaining.length);
  return {
    ok: true,
    items: [...remaining.slice(0, insertAt), dish, ...remaining.slice(insertAt)],
    dish,
    flattened: selected.filter((it) => hasCompositeComponents(it)).map((it) => it.name),
  };
}

/** "בטל קבוצה": the dish is replaced by its components, in place. A dish-level time goes to components without one. */
export function ungroupDishInMeal(
  items: LoggedFoodItem[],
  dishId: string
): DishEditResult<{ released: LoggedFoodItem[] }> {
  const f = findTopLevel(items, dishId);
  if (f.error) return { ok: false, error: f.error, id: dishId };
  const dish = items[f.idx];
  if (!hasCompositeComponents(dish)) return { ok: false, error: 'NOT_A_DISH', id: dishId };
  if (isPotPlate(dish)) return { ok: false, error: 'POT_PLATE', id: dishId };
  const released = dish.components!.map((c) => {
    const clean = stripNestedComponents(c);
    return dish.itemTime && !clean.itemTime ? { ...clean, itemTime: dish.itemTime } : clean;
  });
  return { ok: true, items: [...items.slice(0, f.idx), ...released, ...items.slice(f.idx + 1)], released };
}

/**
 * Undo of `ungroupDishInMeal` (the "בטל" button of its toast). Parts still at the top level go back into the dish, at
 * the place of the first one. Untouched parts give back the original dish; parts edited meanwhile keep their edits and
 * the dish is re-summed; parts removed meanwhile stay removed.
 */
export function regroupReleasedDish(
  items: LoggedFoodItem[],
  dish: LoggedFoodItem,
  released: LoggedFoodItem[]
): LoggedFoodItem[] {
  if (items.some((it) => it.id === dish.id)) return items;
  const current = new Map(items.map((it) => [it.id, it]));
  let untouched = true;
  const components: LoggedFoodItem[] = [];
  released.forEach((rel, i) => {
    const now = current.get(rel.id);
    if (now !== rel) untouched = false;
    if (!now) return;
    components.push(now === rel ? dish.components![i] : stripNestedComponents(now));
  });
  if (components.length === 0) return items;
  const ids = new Set(components.map((c) => c.id));
  const at = items.findIndex((it) => ids.has(it.id));
  const restored = untouched ? dish : recalculateParentDish({ ...dish, components });
  // nothing before `at` is a part, so the index is the same after the parts are filtered out
  const rest = items.filter((it) => !ids.has(it.id));
  return [...rest.slice(0, at), restored, ...rest.slice(at)];
}

/**
 * "הוצא מהמנה": one component becomes a top-level item right after its dish; the dish is re-summed (or dropped when
 * empty). From a home-pot plate it leaves with its raw weight and the plate loses that share's cooked weight.
 */
export function extractComponentFromDish(
  items: LoggedFoodItem[],
  dishId: string,
  componentId: string
): DishEditResult<{ extracted: LoggedFoodItem }> {
  const f = findTopLevel(items, dishId);
  if (f.error) return { ok: false, error: f.error, id: dishId };
  if (!hasCompositeComponents(items[f.idx])) return { ok: false, error: 'NOT_A_DISH', id: dishId };
  const dish = withPotFactor(items[f.idx]);
  if (!dish) return { ok: false, error: 'POT_PLATE', id: dishId };
  const comp = dish.components!.find((c) => c.id === componentId);
  if (!comp) return { ok: false, error: 'NOT_FOUND', id: componentId };
  const extracted = asStandaloneItem(dish.itemTime && !comp.itemTime ? { ...comp, itemTime: dish.itemTime } : comp, dish);
  const rest = dish.components!.filter((c) => c.id !== componentId);
  const nextDish = rest.length > 0 ? [recalculateParentDish({ ...dish, components: rest })] : [];
  return { ok: true, items: [...items.slice(0, f.idx), ...nextDish, extracted, ...items.slice(f.idx + 1)], extracted };
}

/**
 * Adds plain items to an existing dish: top-level items of the meal (`itemIds`, "הוסף למנה") and/or new items
 * (`newItems`, MCP add_food_item into_dish_item_id). Dishes are refused as additions: no silent flattening here.
 */
export function addItemsToDish(
  items: LoggedFoodItem[],
  dishId: string,
  opts: { itemIds?: string[]; newItems?: LoggedFoodItem[] }
): DishEditResult<{ dish: LoggedFoodItem }> {
  const f = findTopLevel(items, dishId);
  if (f.error) return { ok: false, error: f.error, id: dishId };
  const dish = items[f.idx];
  if (!hasCompositeComponents(dish)) return { ok: false, error: 'NOT_A_DISH', id: dishId };
  if (isPotPlate(dish)) return { ok: false, error: 'POT_PLATE', id: dishId };
  const ids = opts.itemIds || [];
  if (new Set(ids).size !== ids.length || ids.includes(dishId)) return { ok: false, error: 'DUPLICATE' };
  const moving: LoggedFoodItem[] = [];
  for (const id of ids) {
    const m = findTopLevel(items, id);
    if (m.error) return { ok: false, error: m.error, id };
    if (hasCompositeComponents(items[m.idx])) return { ok: false, error: 'DISH_NOT_ALLOWED', id };
    moving.push(items[m.idx]);
  }
  for (const it of opts.newItems || []) {
    if (hasCompositeComponents(it)) return { ok: false, error: 'DISH_NOT_ALLOWED', id: it.id };
  }
  const added = [...moving, ...(opts.newItems || [])].map(stripNestedComponents);
  if (added.length === 0) return { ok: false, error: 'TOO_FEW' };
  const nextDish = recalculateParentDish({ ...dish, components: [...dish.components!, ...added] });
  const sel = new Set(ids);
  return { ok: true, items: items.map((it) => (it.id === dishId ? nextDish : it)).filter((it) => !sel.has(it.id)), dish: nextDish };
}

/** Removes one component of a dish (the dish row's "הסר מרכיב מהמנה"); the last component takes the dish with it. */
export function removeComponentFromDish(
  items: LoggedFoodItem[],
  dishId: string,
  componentId: string
): DishEditResult<{ removed: LoggedFoodItem; dishRemoved: boolean }> {
  const f = findTopLevel(items, dishId);
  if (f.error) return { ok: false, error: f.error, id: dishId };
  const dish = items[f.idx];
  if (!hasCompositeComponents(dish)) return { ok: false, error: 'NOT_A_DISH', id: dishId };
  const removed = dish.components!.find((c) => c.id === componentId);
  if (!removed) return { ok: false, error: 'NOT_FOUND', id: componentId };
  const rest = dish.components!.filter((c) => c.id !== componentId);
  const next = rest.length > 0 ? [recalculateParentDish({ ...dish, components: rest })] : [];
  return { ok: true, items: [...items.slice(0, f.idx), ...next, ...items.slice(f.idx + 1)], removed, dishRemoved: rest.length === 0 };
}
