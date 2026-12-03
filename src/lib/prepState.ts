import type { LoggedFoodItem, MacroTargets, PrepAlternative } from '@/types/nutrition';

/**
 * Serving-state (raw / cooked / baked / fried) support: the model may answer with the state it believes the item
 * is in plus the same portion in the other state, and the UI swaps between them with one tap.
 * Pure helpers, safe for both client and server.
 */

const MIN_RATIO = 0.1;
const MAX_RATIO = 10;

function plausibleMacros(m: MacroTargets): boolean {
  const { calories, protein, carbs, fat } = m;
  if (![calories, protein, carbs, fat].every((x) => Number.isFinite(x) && x >= 0)) return false;
  if (calories > 950 || protein > 100 || carbs > 100 || fat > 100) return false;
  if (protein + carbs + fat > 115) return false;
  const energy = 4 * protein + 4 * carbs + 9 * fat;
  if (calories <= 15) return true;
  // Same tolerance idea as catalogIntegrity: labels may be well below 4/4/9, but not far above.
  return calories >= energy * 0.55 && calories <= energy * 1.35 + 10;
}

export interface PrepFieldDeps {
  sanitizeText: (v: unknown, max: number) => string;
  sanitizeNumber: (v: unknown, min: number, max: number, fallback: number) => number;
}

/** Reads `prepState` / `prepAlternative` from untrusted object (model answer or client payload). */
export function parsePrepFields(
  obj: Record<string, unknown>,
  deps: PrepFieldDeps
): { prepState?: string; prepAlternative?: PrepAlternative } {
  const prepState = deps.sanitizeText(obj.prepState, 24) || undefined;
  const rawAlt = obj.prepAlternative as Record<string, unknown> | undefined;
  if (!prepState || !rawAlt || typeof rawAlt !== 'object') return prepState ? { prepState } : {};
  const stateLabel = deps.sanitizeText(rawAlt.stateLabel, 24);
  const p = rawAlt.per100g as Record<string, unknown> | undefined;
  if (!stateLabel || stateLabel === prepState || !p || typeof p !== 'object') return { prepState };
  const per100g: MacroTargets = {
    calories: Math.round(deps.sanitizeNumber(p.calories, 0, 950, NaN)),
    protein: Math.round(deps.sanitizeNumber(p.protein, 0, 100, NaN) * 10) / 10,
    carbs: Math.round(deps.sanitizeNumber(p.carbs, 0, 100, NaN) * 10) / 10,
    fat: Math.round(deps.sanitizeNumber(p.fat, 0, 100, NaN) * 10) / 10,
  };
  const ratio = Number(rawAlt.gramsRatio);
  if (!plausibleMacros(per100g) || !Number.isFinite(ratio) || ratio < MIN_RATIO || ratio > MAX_RATIO) {
    return { prepState };
  }
  return {
    prepState,
    prepAlternative: { stateLabel, per100g, gramsRatio: Math.round(ratio * 1000) / 1000 },
  };
}

export function hasPrepAlternative(item: LoggedFoodItem): item is LoggedFoodItem & {
  prepState: string;
  prepAlternative: PrepAlternative;
} {
  return Boolean(item.prepState && item.prepAlternative);
}

/**
 * Switches the item to its other serving state: grams and per100g come from the alternative, macros are
 * recomputed, and the previous state becomes the new alternative (so the same button swaps back).
 */
export function swapPrepState(item: LoggedFoodItem): LoggedFoodItem {
  if (!hasPrepAlternative(item) || !item.per100g) return item;
  const alt = item.prepAlternative;
  const grams = Math.max(0.5, Math.round(item.grams * alt.gramsRatio * 10) / 10);
  const per = alt.per100g;
  const f = grams / 100;
  const prevPer100g = item.per100g;
  return {
    ...item,
    grams,
    unitLabel: `${grams % 1 === 0 ? Math.round(grams) : grams} גרם`,
    per100g: per,
    macros: {
      calories: Math.round(per.calories * f),
      protein: Math.round(per.protein * f * 10) / 10,
      carbs: Math.round(per.carbs * f * 10) / 10,
      fat: Math.round(per.fat * f * 10) / 10,
    },
    prepState: alt.stateLabel,
    prepAlternative: {
      stateLabel: item.prepState,
      per100g: prevPer100g,
      gramsRatio: Math.round((1 / alt.gramsRatio) * 1000) / 1000,
    },
  };
}
