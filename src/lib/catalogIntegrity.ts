import type { FoodCatalogItem, MacroTargets } from '@/types/nutrition';
import { isValidMacroSet } from '@/lib/scrapers/helpers';

/**
 * Plausibility checks for per-100 g macro sets. None of this proves a value is correct; it only rejects
 * sets that are physically or arithmetically impossible, so a scraped/OFF row with a typo cannot silently
 * override the AI estimate in grounding.
 */

/**
 * kcal must roughly match 4P + 4C + 9F. A label may be much LOWER than that sum (fibre and polyols are counted
 * inside "carbohydrates" but give 0-2.4 kcal/g; a real protein pancake label is 32 % below), so that side is
 * lenient. A value ABOVE the sum is explained by nothing except alcohol (7 kcal/g), so that side stays tight.
 */
export function isEnergyConsistent(m: MacroTargets, allowAlcohol = false): boolean {
  const expected = 4 * m.protein + 4 * m.carbs + 9 * m.fat;
  if (m.calories >= expected) {
    if (allowAlcohol) return true;
    return m.calories - expected <= Math.max(40, 0.3 * m.calories);
  }
  return expected - m.calories <= Math.max(40, 0.45 * expected);
}

const ALCOHOL_RE = /יין|בירה|ויסקי|וויסקי|וודקה|ודקה|ערק|אלכוהול|ליקר|ברנדי|בראנדי|רום\b|ג'ין|גין\b|שמפניה|קוקטייל|סיידר/;

export type IntegrityIssue =
  | 'invalid_range'
  | 'macro_sum_over_115'
  | 'energy_mismatch';

export interface MacroIntegrity {
  ok: boolean;
  issues: IntegrityIssue[];
}

export function assessMacroIntegrity(
  per100g: MacroTargets | undefined | null,
  name = '',
  category = ''
): MacroIntegrity {
  const issues: IntegrityIssue[] = [];
  if (!per100g) return { ok: false, issues: ['invalid_range'] };
  const m: MacroTargets = per100g;
  const valid = (isValidMacroSet as (x: MacroTargets) => boolean)(m);
  if (!valid) {
    // A true zero row (water, black coffee) is valid data, not an error.
    const allZero = [m.calories, m.protein, m.carbs, m.fat].every((n) => n === 0);
    return allZero ? { ok: true, issues } : { ok: false, issues: ['invalid_range'] };
  }
  if (m.protein + m.carbs + m.fat > 115) issues.push('macro_sum_over_115');
  const alcohol = ALCOHOL_RE.test(`${name} ${category}`);
  if (!isEnergyConsistent(m, alcohol)) issues.push('energy_mismatch');
  return { ok: issues.length === 0, issues };
}

export function assessCatalogItemIntegrity(item: FoodCatalogItem): MacroIntegrity {
  return assessMacroIntegrity(item.per100g, item.name, item.category);
}
