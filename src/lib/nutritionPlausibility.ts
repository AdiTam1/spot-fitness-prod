/**
 * Per-100 g plausibility of nutrition values, for agents (MCP): flags values a person should check against the
 * package's nutrition label before they are logged. Pure and cheap; returns nothing for normal values, so a result
 * grows only when something is wrong. Conservative on purpose: fibre, polyols and alcohol make real labels drift from
 * 4/4/9, so only big gaps are flagged.
 */
export interface Per100g {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export type PlausibilityIssue =
  | 'KCAL_ABOVE_PURE_FAT' // more than ~900 kcal per 100 g is physically impossible
  | 'MACROS_ABOVE_100G' // protein + carbs + fat cannot weigh more than the food
  | 'KCAL_MACROS_MISMATCH' // energy far from 4 kcal/g protein and carbs + 9 kcal/g fat
  | 'NEGATIVE_OR_INVALID';

const MESSAGES: Record<PlausibilityIssue, string> = {
  KCAL_ABOVE_PURE_FAT: 'more than 900 kcal per 100 g is impossible (pure oil is ~900)',
  MACROS_ABOVE_100G: 'protein + carbs + fat add up to more than 100 g per 100 g',
  KCAL_MACROS_MISMATCH:
    'calories do not match the macros (4 kcal/g protein and carbs, 9 kcal/g fat; alcohol, fibre or sugar alcohols can explain part of a gap)',
  NEGATIVE_OR_INVALID: 'a value is missing, negative or not a number',
};

export function checkPer100g(p: Per100g | null | undefined): PlausibilityIssue[] {
  if (!p) return ['NEGATIVE_OR_INVALID'];
  const { calories: k, protein: pr, carbs: c, fat: f } = p;
  if (![k, pr, c, f].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) return ['NEGATIVE_OR_INVALID'];
  const out: PlausibilityIssue[] = [];
  if (k > 900) out.push('KCAL_ABOVE_PURE_FAT');
  if (pr + c + f > 105) out.push('MACROS_ABOVE_100G');
  const fromMacros = 4 * pr + 4 * c + 9 * f;
  // Alcohol (7 kcal/g) and polyols/fibre explain moderate gaps; flag only a large relative AND absolute gap.
  const gap = Math.abs(k - fromMacros);
  if (gap > 60 && gap > 0.35 * Math.max(k, fromMacros)) out.push('KCAL_MACROS_MISMATCH');
  return out;
}

/** One short English sentence for an agent, or undefined when the values look normal. */
export function plausibilityWarning(p: Per100g | null | undefined): string | undefined {
  const issues = checkPer100g(p);
  if (issues.length === 0) return undefined;
  return `Suspicious values: ${issues.map((i) => MESSAGES[i]).join('; ')}. Warn the user and, for a packaged product, ask them to compare with the nutrition label before logging.`;
}

/** Hard issues make the values physically impossible (refused on write); a mismatch is only a warning. */
export function hasImpossibleValues(p: Per100g | null | undefined): boolean {
  return checkPer100g(p).some((i) => i !== 'KCAL_MACROS_MISMATCH');
}

export function describeIssues(p: Per100g | null | undefined): string {
  return checkPer100g(p).map((i) => MESSAGES[i]).join('; ');
}
