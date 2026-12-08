import type { LoggedFoodItem } from '@/types/nutrition';

/** Upper bounds (itemLimits.ts) that no real logged item reaches; they only stop absurd/garbage client values from being stored. */
export const MAX_ITEMS_PER_MEAL = 100;
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL, MAX_ITEM_MACRO_GRAMS, MAX_ITEM_NAME_CHARS, MAX_ITEM_QUANTITY } from '@/lib/itemLimits';

export { MAX_ITEM_NAME_CHARS };
const LIMITS = {
  grams: MAX_ITEM_GRAMS,
  quantity: MAX_ITEM_QUANTITY,
  calories: MAX_ITEM_KCAL,
  macro: MAX_ITEM_MACRO_GRAMS,
} as const;

const isItemObject = (v: unknown): v is LoggedFoodItem => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function clampNumber(value: unknown, max: number): { value: unknown; changed: boolean } {
  if (value === undefined || value === null) return { value, changed: false };
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  const safe = Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
  return { value: safe, changed: safe !== value };
}

function clampItem(item: LoggedFoodItem, depth: number): LoggedFoodItem {
  if (!item || typeof item !== 'object') return item;
  let changed = false;
  const next: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };

  for (const [key, max] of [
    ['grams', LIMITS.grams],
    ['quantity', LIMITS.quantity],
  ] as const) {
    const r = clampNumber(next[key], max);
    if (r.changed) {
      next[key] = r.value;
      changed = true;
    }
  }

  if (typeof next.name === 'string' && next.name.length > MAX_ITEM_NAME_CHARS) {
    next.name = next.name.slice(0, MAX_ITEM_NAME_CHARS);
    changed = true;
  }

  const macros = next.macros as Record<string, unknown> | undefined;
  if (macros && typeof macros === 'object') {
    const nextMacros: Record<string, unknown> = { ...macros };
    let macrosChanged = false;
    for (const [key, max] of [
      ['calories', LIMITS.calories],
      ['protein', LIMITS.macro],
      ['carbs', LIMITS.macro],
      ['fat', LIMITS.macro],
    ] as const) {
      const r = clampNumber(nextMacros[key], max);
      if (r.changed) {
        nextMacros[key] = r.value;
        macrosChanged = true;
      }
    }
    if (macrosChanged) {
      next.macros = nextMacros;
      changed = true;
    }
  }

  if (depth < 2 && Array.isArray(next.components)) {
    const comps = (next.components as LoggedFoodItem[]).filter(isItemObject).slice(0, MAX_ITEMS_PER_MEAL);
    const clamped = comps.map((c) => clampItem(c, depth + 1));
    if (comps.length !== (next.components as unknown[]).length || clamped.some((c, i) => c !== comps[i])) {
      next.components = clamped;
      changed = true;
    }
  }

  return changed ? (next as unknown as LoggedFoodItem) : item;
}

/**
 * Bounds the numbers of a client-submitted item list and caps its length. Items that are already
 * sane are returned as the SAME objects (no copy, nothing else is touched), so normal saves are unchanged.
 */
export function clampLoggedItems(items: LoggedFoodItem[] | undefined): LoggedFoodItem[] {
  if (!Array.isArray(items)) return [];
  const allObjects = items.every((it) => isItemObject(it));
  const valid: LoggedFoodItem[] = allObjects ? items : items.filter((it) => isItemObject(it));
  const capped = valid.length > MAX_ITEMS_PER_MEAL ? valid.slice(0, MAX_ITEMS_PER_MEAL) : valid;
  let changed = capped !== items;
  const out = capped.map((it) => {
    const c = clampItem(it, 0);
    if (c !== it) changed = true;
    return c;
  });
  return changed ? out : items;
}
