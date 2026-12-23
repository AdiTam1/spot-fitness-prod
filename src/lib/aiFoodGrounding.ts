import {
  calculateMacrosForGrams,
  ISRAELI_FOOD_CATALOG,
} from '@/data/israeliFoodCatalog';
import {
  areDietaryAttributesCompatible,
  scoreSynonymTextMatch,
} from '@/lib/foodSynonyms';
import { getSemanticSearchEnabledFast } from '@/lib/serverStore';
import { assessCatalogItemIntegrity, assessMacroIntegrity } from '@/lib/catalogIntegrity';
import { getBlockedCatalogIds } from '@/lib/catalogGroundingBlocks';
import { applyVerifiedOverridesSync, getVerifiedIndex } from '@/lib/catalogVerifiedIndex';
import {
  getOrCreateQueryEmbeddingText,
  searchFoodCatalogSql,
} from '@/lib/supabase';
import {
  clampGrams,
  hasCompositeComponents,
  recalculateParentDish,
  stripNestedComponents,
} from '@/lib/compositeDishes';
import {
  AiGroundingDecisionRecord,
  AiGroundingSource,
  FoodCatalogItem,
  LoggedFoodItem,
  MacroTargets,
} from '@/types/nutrition';

const PREP_GROUPS: Record<string, string[]> = {
  cooked_moist: ['מבושל', 'מבושלת', 'מבושלים', 'מאודה', 'מאודים', 'שלוק', 'מוכן'],
  dry_raw: ['יבש', 'יבשה', 'גולמי', 'אבקה', 'תערובת'],
  fried: ['מטוגן', 'מטוגנת', 'מטוגנים', 'בשמן עמוק'],
  baked_grilled: ['אפוי', 'אפויה', 'אפויים', 'בתנור', 'צלוי', 'צלויה', 'גריל', 'מנגל', 'על האש'],
};

const STOP_WORDS = new Set([
  'של',
  'עם',
  'בלי',
  'ללא',
  'בתוספת',
  'ומעט',
  'קצת',
  'בצד',
  'ביתי',
  'ביתית',
  'מנה',
  'יחידה',
  'גרם',
  'כף',
  'כפות',
]);

const MODIFIER_CONFLICTS: [string, string][] = [
  ['חלב', 'מריר'],
  ['מלא', 'לבן'],
  ['דיאט', 'רגיל'],
  ['זירו', 'רגיל'],
  ['עוף', 'בקר'],
  ['עוף', 'תירס'],
  ['עוף', 'טופו'],
  ['בקר', 'טופו'],
];

const DB_LOOKUP_TIMEOUT_MS = 1400;

function normalizeFoodTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[״"'`׳(),./\\\-–—+]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function getCoreTokens(raw: string): string[] {
  return normalizeFoodTokens(raw).filter((t) => !STOP_WORDS.has(t));
}

function extractPrepSet(rawName: string): Set<string> {
  const lower = rawName.toLowerCase();
  const matched = new Set<string>();
  if (lower.includes('לא מבושל') || lower.includes('לא מבושלת')) {
    matched.add('dry_raw');
    return matched;
  }
  for (const [group, words] of Object.entries(PREP_GROUPS)) {
    if (words.some((w) => lower.includes(w))) {
      matched.add(group);
    }
  }
  return matched;
}

function extractFatPercents(rawName: string): string[] {
  const matches = rawName.match(/\d+(?:\.\d+)?%/g);
  return matches ? matches.map((m) => m.toLowerCase()) : [];
}

function areFoodVariantsCompatible(queryName: string, candidateName: string): boolean {
  const qLower = queryName.toLowerCase();
  const cLower = candidateName.toLowerCase();

  const qPrep = extractPrepSet(qLower);
  const cPrep = extractPrepSet(cLower);

  if (qPrep.has('cooked_moist') && cPrep.has('dry_raw')) return false;
  if (qPrep.has('dry_raw') && cPrep.has('cooked_moist')) return false;
  if (qPrep.has('baked_grilled') && cPrep.has('fried')) return false;
  if (qPrep.has('fried') && cPrep.has('baked_grilled')) return false;

  // אם הצרכן ביקש במפורש אפוי/מבושל, אל תתאים מועמד שצובר קלוריות מגרסה יבשה או מטוגנת שלא צוינה
  if ((qPrep.has('cooked_moist') || qPrep.has('baked_grilled')) && cPrep.size > 0) {
    const sharesPrep = Array.from(qPrep).some((p) => cPrep.has(p));
    if (!sharesPrep && (cPrep.has('dry_raw') || cPrep.has('fried'))) {
      return false;
    }
  }

  const qPercents = extractFatPercents(qLower);
  const cPercents = extractFatPercents(cLower);
  if (qPercents.length > 0 && cPercents.length > 0) {
    if (!qPercents.some((p) => cPercents.includes(p))) return false;
  }

  for (const [a, b] of MODIFIER_CONFLICTS) {
    const qHasA = qLower.includes(a);
    const qHasB = qLower.includes(b);
    const cHasA = cLower.includes(a);
    const cHasB = cLower.includes(b);
    if ((qHasA && cHasB && !qHasB) || (qHasB && cHasA && !qHasA)) {
      return false;
    }
  }

  return true;
}

const HEBREW_PREFIXES = new Set(['ב', 'ה', 'ו', 'כ', 'ל', 'מ', 'ש']);

const CALORIC_DRINK_ADDIN_WORDS = new Set([
  'חלב',
  'סוכר',
  'דבש',
  'סילאן',
  'סירופ',
  'שמנת',
  'שוקו',
  'שוקולד',
  'אבקה',
  'אבקת',
  'מגורען',
  'שיבולת',
  'שקדים',
  'סויה',
  'אגוז',
  'אגוזי',
  'חמאה',
  'חמאת',
  'גבינה',
  'קרם',
  'מיץ',
  'נקטר',
  'אייס',
  'ברד',
  'קצפת',
  'גלידה',
  'שייק',
  'גיינר',
  'חלבון',
  'רוטב',
  'טחינה',
  'ממרח',
  'לימונדה',
  'ממותק',
  'ממותקת',
  'קוקוס',
  'אלכוהול',
  'טונה',
  'עוף',
  'בשר',
  'דג',
  'ביצה',
  'סלט',
  'מרק',
  'מאפה',
  'עוגה',
  'לחם',
  'פיתה',
  'אורז',
  'פסטה',
]);

const PURE_WATER_QUALIFIER_WORDS = new Set([
  'מים',
  'חמים',
  'קרים',
  'רותחים',
  'פושרים',
  'מי',
  'ברז',
  'מינרלים',
  'מינרליים',
  'מסוננים',
  'סודה',
  'רגיל',
  'פשוט',
  'נקי',
  'נקיים',
  'ללא',
  'בלי',
  'תוספת',
  'עם',
  'קצת',
]);

const ZERO_CAL_BREW_ANCHORS = new Set([
  'תה',
  'חליטה',
  'חליטת',
  'קמומיל',
  'נענע',
  'מרווה',
  'לואיזה',
  'אספרסו',
  'אמריקנו',
]);

export interface BeverageOrWaterGuard {
  kind: 'none' | 'water' | 'zero_drink';
  maxCaloriesPer100g: number;
  maxFatPer100g: number;
  lockPer100g?: MacroTargets;
  reason?: string;
}

/**
 * מזהה משקאות בסיסיים נטולי קלוריות או דלי קלוריות ביותר (כמו מים חמים, סודה, תה או אמריקנו נקי)
 * כדי לחסום דריסה קטלוגית עוינת וכדי לכפות חסם שפיות אם מודל התבלבל.
 */
export function inspectBeverageOrWaterGuard(
  rawName: string,
  grams = 100
): BeverageOrWaterGuard {
  const normRaw = String(rawName || '')
    .toLowerCase()
    .replace(/[״"'`׳(),./\\\-–—+]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const norm = normRaw
    .replace(/(?:^|\s)(?:ללא|בלי)\s+(?:תוספת\s+)?(?:סוכר|חלב|שמן|דבש|סילאן|סירופ|שמנת|קצפת|קלוריות)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) {
    return { kind: 'none', maxCaloriesPer100g: Infinity, maxFatPer100g: Infinity };
  }

  const tokens = norm.split(/\s+/).filter(Boolean);
  if (tokens.some((t) => CALORIC_DRINK_ADDIN_WORDS.has(t))) {
    return { kind: 'none', maxCaloriesPer100g: Infinity, maxFatPer100g: Infinity };
  }

  const hasWaterWord = tokens.includes('מים') || tokens.includes('סודה');
  if (hasWaterWord && tokens.every((t) => PURE_WATER_QUALIFIER_WORDS.has(t))) {
    return {
      kind: 'water',
      maxCaloriesPer100g: 2,
      maxFatPer100g: 0.2,
      lockPer100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      reason: 'נעילת מים/סודה נקיים (0 קק״ל)',
    };
  }

  const isBareCoffeeLiquid =
    tokens.includes('קפה') &&
    (tokens.includes('שחור') ||
      tokens.includes('בוץ') ||
      tokens.includes('טורקי') ||
      tokens.includes('פילטר')) &&
    grams >= 35;

  const isBrewAnchor =
    tokens.some((t) => ZERO_CAL_BREW_ANCHORS.has(t)) || isBareCoffeeLiquid;

  if (isBrewAnchor) {
    return {
      kind: 'zero_drink',
      maxCaloriesPer100g: 15,
      maxFatPer100g: 0.5,
      reason: 'משקה חלוט נקי (תה / אספרסו / אמריקנו ללא סוכר וחלב)',
    };
  }

  return { kind: 'none', maxCaloriesPer100g: Infinity, maxFatPer100g: Infinity };
}

function areHebrewTokensCompatible(qt: string, ct: string): boolean {
  if (qt === ct) return true;
  if (qt.length < 2 || ct.length < 2) return false;

  // נטיות קידומת עברית תקניות (ב/ה/ו/כ/ל/מ/ש + מילה), בלי תת-מחרוזות אקראיות ("מים" בתוך "חמים")
  if (ct.length === qt.length + 1 && HEBREW_PREFIXES.has(ct[0]) && ct.slice(1) === qt) {
    return true;
  }
  if (qt.length === ct.length + 1 && HEBREW_PREFIXES.has(qt[0]) && qt.slice(1) === ct) {
    return true;
  }

  // נטיות רבים בעברית
  if (qt.length >= 3 && (ct === `${qt}ים` || ct === `${qt}ות`)) return true;
  if (ct.length >= 3 && (qt === `${ct}ים` || qt === `${ct}ות`)) return true;

  // התאמת תחילית למילים ארוכות בלבד (>= 5 תווים)
  if (qt.length >= 5 && ct.length >= 5 && (ct.startsWith(qt) || qt.startsWith(ct))) {
    return true;
  }
  return false;
}

/** How many core tokens of `text` match a core token of `candidateName` (Hebrew prefix / plural aware). */
export function tokenOverlap(text: string, candidateName: string): number {
  const qTokens = new Set(getCoreTokens(text));
  const cTokens = getCoreTokens(candidateName);
  if (qTokens.size === 0 || cTokens.length === 0) return 0;
  let n = 0;
  for (const qt of qTokens) {
    if (cTokens.some((ct) => areHebrewTokensCompatible(qt, ct))) n += 1;
  }
  return n;
}

function passesCaloriePlausibility(
  aiPer100g: MacroTargets | undefined,
  candidatePer100g: MacroTargets,
  skipCaloriePlausibility: boolean,
  matchedCount: number,
  qTokenCount: number
): boolean {
  if (!aiPer100g || !Number.isFinite(aiPer100g.calories) || candidatePer100g.calories < 0) {
    return true;
  }
  // גם במוצר אישי, מונעים דריסה של רכיב אפס קלוריות (>100 קק"ל) מהתאמה חלקית של מילים
  if (skipCaloriePlausibility) {
    if (aiPer100g.calories <= 10 && candidatePer100g.calories > 100 && matchedCount < qTokenCount) {
      return false;
    }
    return true;
  }
  if (aiPer100g.calories <= 10) {
    return candidatePer100g.calories <= 35;
  }
  if (aiPer100g.calories < 30) {
    return candidatePer100g.calories <= Math.max(60, aiPer100g.calories * 2.5);
  }
  const ratio = candidatePer100g.calories / aiPer100g.calories;
  return ratio >= 0.55 && ratio <= 1.75;
}

export function scoreCatalogMatch(
  queryName: string,
  candidate: FoodCatalogItem,
  aiPer100g?: MacroTargets,
  skipCaloriePlausibility = false,
  semanticEnabled = false,
  isSemanticDbPool = false
): number {
  if (!candidate.per100g || !Number.isFinite(candidate.per100g.calories)) {
    return 0;
  }
  const bevGuard = inspectBeverageOrWaterGuard(queryName);
  if (
    bevGuard.kind === 'water' ||
    (bevGuard.kind === 'zero_drink' &&
      (candidate.per100g.calories > bevGuard.maxCaloriesPer100g ||
        candidate.per100g.fat > bevGuard.maxFatPer100g))
  ) {
    return 0;
  }
  if (!areFoodVariantsCompatible(queryName, candidate.name)) {
    return 0;
  }
  if (
    semanticEnabled &&
    !areDietaryAttributesCompatible(queryName, candidate.name, candidate.category || '')
  ) {
    return 0;
  }

  const qTokens = getCoreTokens(queryName);
  const cTokens = getCoreTokens(candidate.name);
  if (qTokens.length === 0 || cTokens.length === 0) return 0;

  const matchedCount = qTokens.filter((qt) =>
    cTokens.some((ct) => areHebrewTokensCompatible(qt, ct))
  ).length;
  const synBonus = semanticEnabled
    ? scoreSynonymTextMatch(queryName, `${candidate.name} ${candidate.brand || ''}`)
    : 0;

  // במצב רגיל דרוש כיסוי טוקנים מלא; במצב סמנטי מתאפשרת התאמה נרדפת חזקה או וקטורית רק לשאילתות מרובות מילים (3+)
  if (matchedCount < qTokens.length) {
    if (!semanticEnabled) return 0;
    const semanticOk =
      synBonus >= 72 ||
      (isSemanticDbPool && qTokens.length >= 3 && matchedCount >= qTokens.length - 1);
    if (!semanticOk) return 0;
  }

  // מנע התאמה לתבשיל מורכב בעל הרבה מילים עודפות (למשל "שניצל תירס עם רוטב...")
  const extraTokens = cTokens.length - qTokens.length;
  if (extraTokens > 3) return 0;

  if (
    !passesCaloriePlausibility(
      aiPer100g,
      candidate.per100g,
      skipCaloriePlausibility,
      matchedCount,
      qTokens.length
    )
  ) {
    return 0;
  }

  let score =
    matchedCount >= qTokens.length
      ? 100 - extraTokens * 8
      : Math.max(76, synBonus) - Math.max(0, extraTokens) * 5;
  if (candidate.source === 'custom') score += 45;
  if (candidate.source === 'local') score += 15;
  if (candidate.source === 'moh' || candidate.sourceSiteId === 'moh_gov') score += 10;

  const qPrep = extractPrepSet(queryName);
  const cPrep = extractPrepSet(candidate.name);
  if (qPrep.size > 0 && Array.from(qPrep).some((p) => cPrep.has(p))) {
    score += 20;
  }

  return score;
}

function roundMacro(val: number): number {
  return Math.round(Math.max(0, val) * 10) / 10;
}

function sanitizePer100g(raw?: MacroTargets): MacroTargets | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cal = Number(raw.calories);
  const pro = Number(raw.protein);
  const carb = Number(raw.carbs);
  const fat = Number(raw.fat);
  if (!Number.isFinite(cal) || cal < 0 || cal > 950) return undefined;
  return {
    calories: Math.round(cal),
    protein: Number.isFinite(pro) ? Math.min(100, roundMacro(pro)) : 0,
    carbs: Number.isFinite(carb) ? Math.min(100, roundMacro(carb)) : 0,
    fat: Number.isFinite(fat) ? Math.min(100, roundMacro(fat)) : 0,
  };
}

function derivePer100gFromMacros(macros: MacroTargets, grams: number): MacroTargets {
  const safeGrams = grams >= 0.1 ? grams : 100;
  const factor = 100 / safeGrams;
  return {
    calories: Math.min(950, Math.round(Math.max(0, macros.calories) * factor)),
    protein: Math.min(100, roundMacro(macros.protein * factor)),
    carbs: Math.min(100, roundMacro(macros.carbs * factor)),
    fat: Math.min(100, roundMacro(macros.fat * factor)),
  };
}

export interface RankedCandidate {
  item: FoodCatalogItem;
  score: number;
  tier: AiGroundingSource;
}

/**
 * All pool members that pass the match score threshold, best first. Non-custom rows whose own macros are
 * impossible or arithmetically inconsistent (see catalogIntegrity.ts) are excluded and only counted: a scraped
 * typo must not be able to override the model.
 */
export function rankCandidates(
  queryName: string,
  pool: FoodCatalogItem[],
  tier: AiGroundingSource,
  aiPer100g?: MacroTargets,
  skipCaloriePlausibility = false,
  semanticEnabled = false,
  isSemanticDbPool = false,
  blockedIds?: ReadonlySet<string>
): { ranked: RankedCandidate[]; suspectSkipped: number; blockedSkipped: number } {
  const ranked: RankedCandidate[] = [];
  let suspectSkipped = 0;
  let blockedSkipped = 0;
  for (const cand of pool) {
    if (blockedIds && blockedIds.has(cand.id)) {
      blockedSkipped += 1;
      continue;
    }
    const score = scoreCatalogMatch(
      queryName,
      cand,
      aiPer100g,
      skipCaloriePlausibility || cand.source === 'custom',
      semanticEnabled,
      isSemanticDbPool
    );
    if (score < 76) continue;
    // Personal products are authored by a coach/user and are never skipped here; a suspect one is flagged on the
    // decision instead (see `matchedCustomSuspect`).
    if (cand.source !== 'custom' && !assessCatalogItemIntegrity(cand).ok) {
      suspectSkipped += 1;
      continue;
    }
    ranked.push({ item: cand, score, tier });
  }
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, suspectSkipped, blockedSkipped };
}

/**
 * Trust thresholds for replacing the model's per-100 g values with a catalog match. Defaults are reasoned, not
 * tuned on data (GAPS S2): use GET /api/admin/ai-grounding-stats to inspect the real ratio distribution and
 * override with env AI_GROUNDING_THRESHOLDS='{"agreeMin":0.7,"agreeMax":1.4}' (no redeploy of code, only env).
 */
export interface GroundingThresholds {
  /** Catalog kcal / model kcal inside [agreeMin, agreeMax] = "agrees with the model". */
  agreeMin: number;
  agreeMax: number;
  /** An absolute kcal difference this small is also agreement (low-calorie items). */
  agreeAbsKcal: number;
  /** Two independent catalog rows corroborate each other inside this relative band... */
  corroborateRatio: number;
  /** ...or this absolute kcal difference. */
  corroborateAbsKcal: number;
}

export const DEFAULT_GROUNDING_THRESHOLDS: GroundingThresholds = {
  agreeMin: 0.8,
  agreeMax: 1.25,
  agreeAbsKcal: 15,
  corroborateRatio: 0.15,
  corroborateAbsKcal: 10,
};

const THRESHOLD_LIMITS: Record<keyof GroundingThresholds, [number, number]> = {
  agreeMin: [0.3, 1],
  agreeMax: [1, 3],
  agreeAbsKcal: [0, 60],
  corroborateRatio: [0.02, 0.5],
  corroborateAbsKcal: [0, 40],
};

/** Parses the env override; every field is clamped, anything invalid falls back to the defaults. */
export function parseGroundingThresholds(raw: string | undefined | null): GroundingThresholds {
  const out: GroundingThresholds = { ...DEFAULT_GROUNDING_THRESHOLDS };
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return out;
    for (const key of Object.keys(THRESHOLD_LIMITS) as Array<keyof GroundingThresholds>) {
      const v = Number(parsed[key]);
      if (parsed[key] === undefined || !Number.isFinite(v)) continue;
      const [lo, hi] = THRESHOLD_LIMITS[key];
      out[key] = Math.min(hi, Math.max(lo, v));
    }
  } catch {
    return { ...DEFAULT_GROUNDING_THRESHOLDS };
  }
  return out;
}

export function getGroundingThresholds(): GroundingThresholds {
  return parseGroundingThresholds(process.env.AI_GROUNDING_THRESHOLDS);
}

export type CatalogAcceptReason =
  | 'custom'
  | 'admin_verified'
  | 'agrees_with_model'
  | 'brand_match'
  | 'corroborated'
  | 'disagrees_uncorroborated';

function caloriesClose(a: number, b: number, ratioTol: number, absTol: number): boolean {
  return Math.abs(a - b) <= Math.max(absTol, ratioTol * Math.max(a, b));
}

function provenanceKey(item: FoodCatalogItem): string {
  return `${item.source || 'unknown'}:${item.sourceSiteId || ''}`;
}

export function queryMentionsBrand(queryName: string, item: FoodCatalogItem): boolean {
  const brand = (item.brand || '').trim();
  if (brand.length < 3) return false;
  const words = queryName
    .toLowerCase()
    .split(/[\s,.;:()/\-"'׳״]+/)
    .filter(Boolean);
  const tokens = brand
    .toLowerCase()
    .split(/[\s/,\-]+/)
    .filter((t) => t.length >= 3);
  // Whole-word match (one Hebrew prefix letter allowed): a 2-letter brand token must not match inside any word.
  return tokens.some((t) =>
    words.some((w) => w === t || (w.length === t.length + 1 && HEBREW_PREFIXES.has(w[0]) && w.slice(1) === t))
  );
}

/**
 * Should a catalog match replace the model's per-100 g values? The catalog is not ground truth (scrapers, OFF
 * and AI-confirmed rows can be wrong), so a replacement needs one of: a personal product (authored by a coach
 * or the user), agreement with the model's own estimate, a brand named in the query, or a second catalog row
 * from an independent source that lands on the same calories. Otherwise the model's values are kept and the
 * disagreement is recorded for review.
 */
export function decideCatalogAcceptance(params: {
  queryName: string;
  geminiPer100g: MacroTargets;
  candidate: FoodCatalogItem;
  others: FoodCatalogItem[];
  thresholds?: GroundingThresholds;
}): { accept: boolean; reason: CatalogAcceptReason } {
  const { queryName, geminiPer100g, candidate, others } = params;
  const t = params.thresholds ?? getGroundingThresholds();
  if (candidate.source === 'custom') return { accept: true, reason: 'custom' };
  // Values a super admin set or confirmed are facts, like a personal product.
  if (candidate.adminVerified) return { accept: true, reason: 'admin_verified' };
  const cal = candidate.per100g.calories;
  const g = geminiPer100g.calories;
  const ratio = cal / Math.max(1, g);
  if (
    (ratio >= t.agreeMin && ratio <= t.agreeMax) ||
    Math.abs(cal - g) <= t.agreeAbsKcal
  ) {
    return { accept: true, reason: 'agrees_with_model' };
  }
  if (queryMentionsBrand(queryName, candidate)) return { accept: true, reason: 'brand_match' };
  const myProv = provenanceKey(candidate);
  const corroborated = others.some(
    (o) =>
      o.id !== candidate.id &&
      provenanceKey(o) !== myProv &&
      caloriesClose(o.per100g.calories, cal, t.corroborateRatio, t.corroborateAbsKcal)
  );
  if (corroborated) return { accept: true, reason: 'corroborated' };
  return { accept: false, reason: 'disagrees_uncorroborated' };
}

function pickAcceptedCandidate(
  queryName: string,
  geminiPer100g: MacroTargets,
  ranked: RankedCandidate[]
): {
  accepted?: { cand: RankedCandidate; reason: CatalogAcceptReason };
  rejected?: RankedCandidate;
} {
  const ordered = [...ranked].sort((a, b) => b.score - a.score);
  let rejected: RankedCandidate | undefined;
  for (const cand of ordered) {
    const d = decideCatalogAcceptance({
      queryName,
      geminiPer100g,
      candidate: cand.item,
      others: ordered.filter((o) => o !== cand).map((o) => o.item),
    });
    if (d.accept) return { accepted: { cand, reason: d.reason }, rejected };
    rejected = rejected || cand;
  }
  return { rejected };
}

async function querySupabaseCatalogWithTimeout(
  query: string,
  semanticEnabled = false
): Promise<{ items: FoodCatalogItem[]; usedSemanticRrf: boolean }> {
  try {
    const cleanQ = getCoreTokens(query).slice(0, 3).join(' ');
    if (cleanQ.length < 2) return { items: [], usedSemanticRrf: false };

    const execLookup = async (): Promise<{
      items: FoodCatalogItem[];
      usedSemanticRrf: boolean;
    }> => {
      let vecText: string | null = null;
      if (semanticEnabled) {
        const emb = await getOrCreateQueryEmbeddingText(cleanQ, {
          allowGeminiCall: true,
        }).catch(() => ({ vectorText: null, cacheHit: false }));
        vecText = emb.vectorText;
      }
      const res = await searchFoodCatalogSql({
        query: cleanQ,
        sourceMode: 'all',
        queryEmbeddingText: vecText,
        semanticWeight: vecText ? 0.9 : 0,
        limit: 8,
      });
      return {
        items: res.tableReady ? res.items : [],
        usedSemanticRrf: Boolean(res.usedSemanticRrf),
      };
    };

    const budgetMs = semanticEnabled ? 2400 : DB_LOOKUP_TIMEOUT_MS;
    const timeoutPromise = new Promise<{
      items: FoodCatalogItem[];
      usedSemanticRrf: boolean;
    }>((resolve) =>
      setTimeout(() => resolve({ items: [], usedSemanticRrf: false }), budgetMs)
    );
    return await Promise.race([execLookup(), timeoutPromise]);
  } catch {
    return { items: [], usedSemanticRrf: false };
  }
}

function isMacroDriftAnomalous(
  geminiPer100g: MacroTargets,
  finalPer100g: MacroTargets
): boolean {
  const delta = Math.abs(finalPer100g.calories - geminiPer100g.calories);
  if (geminiPer100g.calories < 20 && finalPer100g.calories >= 40) return true;
  if (geminiPer100g.calories >= 20 && delta >= 25) {
    const ratio = finalPer100g.calories / Math.max(1, geminiPer100g.calories);
    if (ratio >= 1.5 || ratio <= 0.65) return true;
  }
  return false;
}

/** State shared by every item of ONE grounding request. */
export interface GroundingShared {
  blockedIds?: ReadonlySet<string>;
  /** Admin-verified catalog rows (id -> values): accepted directly, and they override built-in products. */
  verified?: ReadonlyMap<string, MacroTargets>;
  /** Catalog lookups already started in this request, by normalised query (the same ingredient repeats a lot). */
  sqlCache: Map<string, Promise<{ items: FoodCatalogItem[]; usedSemanticRrf: boolean }>>;
  /** Caps parallel catalog / embedding lookups: items x components can otherwise be dozens at once. */
  run: <T>(task: () => Promise<T>) => Promise<T>;
}

export const GROUNDING_MAX_PARALLEL = 6;

export function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  const next = () => {
    active -= 1;
    const w = waiting.shift();
    if (w) w();
  };
  return async <T,>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      next();
    }
  };
}

function lookupCatalogShared(
  query: string,
  semanticEnabled: boolean,
  shared?: GroundingShared
): Promise<{ items: FoodCatalogItem[]; usedSemanticRrf: boolean }> {
  if (!shared) return querySupabaseCatalogWithTimeout(query, semanticEnabled);
  const key = `${semanticEnabled ? 's' : 'l'}|${getCoreTokens(query).slice(0, 3).join(' ')}`;
  let p = shared.sqlCache.get(key);
  if (!p) {
    p = shared.run(() => querySupabaseCatalogWithTimeout(query, semanticEnabled));
    shared.sqlCache.set(key, p);
  }
  return p;
}

/** Consistency problems inside one model answer (empty = consistent). Exported for tests. */
export function modelConsistencyIssuesOf(
  item: LoggedFoodItem,
  grams: number,
  per100g: MacroTargets
): string[] {
  const issues: string[] = [];
  if (item.per100g && sanitizePer100g(item.per100g)) {
    const derived = (per100g.calories * grams) / 100;
    const reported = Number(item.macros?.calories);
    if (Number.isFinite(reported) && Math.abs(reported - derived) > Math.max(25, 0.25 * Math.max(reported, derived))) {
      issues.push('macros_vs_per100g');
    }
  }
  const integrity = assessMacroIntegrity(per100g, item.name);
  if (!integrity.ok) issues.push(...integrity.issues.map((i) => `model_${i}`));
  return issues;
}

async function groundSingleFlatItemWithAudit(
  rawItem: LoggedFoodItem,
  priorityCatalog: FoodCatalogItem[] | undefined,
  semanticEnabled: boolean,
  path: string,
  parentName?: string,
  shared?: GroundingShared
): Promise<{ item: LoggedFoodItem; decision: AiGroundingDecisionRecord }> {
  const blockedIds = shared?.blockedIds;
  const verified = shared?.verified;
  const withVerified = (list: FoodCatalogItem[]): FoodCatalogItem[] =>
    verified && verified.size > 0 ? applyVerifiedOverridesSync(list, verified as Map<string, MacroTargets>) : list;
  // Quality flags set while mapping the model answer are for the decision record only: they are not persisted.
  const { aiQualityFlags: qualityFlags, aiValueBasis, aiRefId, ...item } = rawItem;
  // The model saw catalog references and decided its own estimate (or a blend) is better for this item:
  // only the user's personal products may still override it.
  const modelOwnsValues = aiValueBasis === 'own' || aiValueBasis === 'blend' || aiValueBasis === 'label';
  // Label / calorie-tag values the user attached beat everything, even a personal product.
  const labelLocked = aiValueBasis === 'label';
  const grams = clampGrams(item.grams, 100);
  const validAiPer100g =
    sanitizePer100g(item.per100g) || derivePer100gFromMacros(item.macros, grams);

  // תבלינים מאוחדים שומרים על חישוב המודל ופירוט השמות בלי שיחליפו אותם בתבלין בודד מהמאגר
  if (item.componentRole === 'spice-group') {
    const out: LoggedFoodItem = {
      ...item,
      grams,
      per100g: validAiPer100g,
      macros: calculateMacrosForGrams(validAiPer100g, grams),
    };
    return {
      item: out,
      decision: {
        path,
        itemName: item.name,
        parentName,
        grams,
        source: 'gemini',
        geminiPer100g: validAiPer100g,
        finalPer100g: validAiPer100g,
        calorieDeltaPer100g: 0,
        reason: 'קבוצת תבלינים — שומר חישוב מודל',
      },
    };
  }

  // The model reports per100g AND macros for the same item. Grounding recomputes macros from per100g x grams, so a
  // disagreement between the two (or a per100g that breaks 4/4/9) is the only trace of an unreliable answer.
  const modelConsistencyIssues = [
    ...(qualityFlags || []),
    ...modelConsistencyIssuesOf(item, grams, validAiPer100g),
  ];

  const bevGuard = inspectBeverageOrWaterGuard(item.name, grams);
  if (bevGuard.kind === 'water' && bevGuard.lockPer100g) {
    const locked = bevGuard.lockPer100g;
    const clampedFromModel =
      validAiPer100g.calories > bevGuard.maxCaloriesPer100g ||
      validAiPer100g.fat > bevGuard.maxFatPer100g;
    const out: LoggedFoodItem = {
      ...item,
      grams,
      per100g: locked,
      macros: calculateMacrosForGrams(locked, grams),
    };
    return {
      item: out,
      decision: {
        path,
        itemName: item.name,
        parentName,
        grams,
        source: clampedFromModel ? 'sanity_clamp' : 'water_lock',
        geminiPer100g: validAiPer100g,
        finalPer100g: locked,
        calorieDeltaPer100g: locked.calories - validAiPer100g.calories,
        isAnomalousDrift: clampedFromModel,
        reason: clampedFromModel
          ? `בלימת שפיות למים (${validAiPer100g.calories} -> 0 קק"ל/100g)`
          : bevGuard.reason,
      },
    };
  }

  let matched: { item: FoodCatalogItem; score: number } | undefined;
  let source: AiGroundingSource = 'gemini';
  let acceptReason: CatalogAcceptReason | undefined;
  let rejectedCandidate: RankedCandidate | undefined;
  let suspectSkipped = 0;
  let blockedSkipped = 0;
  const ranked: RankedCandidate[] = [];

  const evaluate = (): boolean => {
    const res = pickAcceptedCandidate(item.name, validAiPer100g, ranked);
    if (res.rejected && !rejectedCandidate) rejectedCandidate = res.rejected;
    if (!res.accepted) return false;
    matched = { item: res.accepted.cand.item, score: res.accepted.cand.score };
    source = res.accepted.cand.tier;
    acceptReason = res.accepted.reason;
    rejectedCandidate = undefined;
    return true;
  };

  if (!labelLocked && Array.isArray(priorityCatalog) && priorityCatalog.length > 0) {
    const r = rankCandidates(
      item.name,
      priorityCatalog,
      'custom_catalog',
      validAiPer100g,
      true,
      semanticEnabled,
      false,
      blockedIds
    );
    suspectSkipped += r.suspectSkipped;
    blockedSkipped += r.blockedSkipped;
    ranked.push(...r.ranked);
    evaluate();
  }

  if (!matched && !modelOwnsValues) {
    const r = rankCandidates(
      item.name,
      withVerified(ISRAELI_FOOD_CATALOG),
      'local_catalog',
      validAiPer100g,
      false,
      semanticEnabled,
      false,
      blockedIds
    );
    suspectSkipped += r.suspectSkipped;
    blockedSkipped += r.blockedSkipped;
    ranked.push(...r.ranked);
    evaluate();
  }

  // The SQL catalog is asked when nothing earlier was accepted. This now includes the case where an earlier
  // match disagreed with the model: the SQL rows may corroborate it or offer a candidate that agrees.
  if (!matched && !modelOwnsValues && bevGuard.kind === 'none') {
    const dbLookup = await lookupCatalogShared(item.name, semanticEnabled, shared);
    if (dbLookup.items.length > 0) {
      const r = rankCandidates(
        item.name,
        withVerified(dbLookup.items),
        dbLookup.usedSemanticRrf ? 'sql_semantic_rrf' : 'sql_lexical',
        validAiPer100g,
        false,
        semanticEnabled,
        dbLookup.usedSemanticRrf,
        blockedIds
      );
      suspectSkipped += r.suspectSkipped;
    blockedSkipped += r.blockedSkipped;
      ranked.push(...r.ranked);
      evaluate();
    }
  }

  let resolvedPer100g = matched
    ? sanitizePer100g(matched.item.per100g) || validAiPer100g
    : validAiPer100g;

  let clampReason: string | undefined;
  if (
    bevGuard.kind === 'zero_drink' &&
    grams >= 50 &&
    (resolvedPer100g.calories > 20 || resolvedPer100g.fat > 1)
  ) {
    clampReason = `בלימת שפיות למשקה חלוט נקי (${resolvedPer100g.calories} קק"ל -> 2 קק"ל/100g)`;
    resolvedPer100g = { calories: 2, protein: 0, carbs: 0.4, fat: 0 };
    source = 'sanity_clamp';
    matched = undefined;
  }

  // A generic match (it merely agrees with the model, or two catalog rows agree with each other) is not more
  // reliable than the model: keep the AI values and offer the catalog's as a one-tap alternative when they differ.
  // Personal products and brand matches are facts and still apply directly.
  let catalogRef: LoggedFoodItem['catalogRef'];
  let aiKept = false;
  // When the model itself said it used the catalog reference (basis "catalog"), the catalog values are its answer.
  if (
    matched &&
    source !== 'sanity_clamp' &&
    aiValueBasis !== 'catalog' &&
    (acceptReason === 'agrees_with_model' || acceptReason === 'corroborated')
  ) {
    const cat = resolvedPer100g;
    const ai = validAiPer100g;
    if (Math.abs(cat.calories - ai.calories) > Math.max(5, 0.1 * Math.max(cat.calories, ai.calories))) {
      catalogRef = { id: matched.item.id, name: String(matched.item.name || '').slice(0, 60), otherPer100g: cat, applied: false };
    }
    resolvedPer100g = ai;
    aiKept = true;
  }

  const { catalogRef: _staleRef, ...itemWithoutRef } = item;
  const out: LoggedFoodItem = {
    ...itemWithoutRef,
    grams,
    per100g: resolvedPer100g,
    macros: calculateMacrosForGrams(resolvedPer100g, grams),
    matchedCatalogId: aiKept
      ? undefined
      : matched?.item.id ?? (source === 'sanity_clamp' ? undefined : item.matchedCatalogId),
    ...(catalogRef ? { catalogRef } : {}),
  };

  const calorieDeltaPer100g = resolvedPer100g.calories - validAiPer100g.calories;
  const anomalous =
    source === 'sanity_clamp' || isMacroDriftAnomalous(validAiPer100g, resolvedPer100g);

  return {
    item: out,
    decision: {
      path,
      itemName: item.name,
      parentName,
      grams,
      // The AI values were kept: stats must not count this as a catalog replacement (the match stays listed).
      source: aiKept ? 'gemini' : source,
      geminiPer100g: validAiPer100g,
      finalPer100g: resolvedPer100g,
      ...(matched
        ? {
            matchedCatalogId: matched.item.id,
            matchedCatalogName: matched.item.name,
            matchScore: matched.score,
          }
        : {}),
      calorieDeltaPer100g,
      isAnomalousDrift: anomalous,
      ...(clampReason ? { reason: clampReason } : {}),
      ...(acceptReason && matched ? { acceptReason } : {}),
      ...(aiKept ? { reason: catalogRef ? 'ערכי AI נשמרו; ערך המאגר הוצע כחלופה' : 'ערכי AI נשמרו (המאגר כמעט זהה)' } : {}),
      ...(suspectSkipped > 0 ? { suspectCatalogSkipped: suspectSkipped } : {}),
      ...(blockedSkipped > 0 ? { blockedCatalogSkipped: blockedSkipped } : {}),
      ...(modelConsistencyIssues.length > 0 ? { modelConsistencyIssues } : {}),
      ...(aiValueBasis ? { modelValueBasis: aiValueBasis } : {}),
      ...(aiRefId ? { modelRefId: aiRefId } : {}),
      ...(modelOwnsValues && !matched ? { catalogOverrideSkipped: true } : {}),
      ...(matched && matched.item.source === 'custom' && !assessCatalogItemIntegrity(matched.item).ok
        ? { matchedCustomSuspect: true }
        : {}),
      ...(rejectedCandidate && !matched
        ? {
            needsReview: true,
            rejectedCatalog: {
              id: rejectedCandidate.item.id,
              name: rejectedCandidate.item.name,
              per100g: rejectedCandidate.item.per100g,
              sourceKey: provenanceKey(rejectedCandidate.item),
            },
            ...(clampReason
              ? {}
              : {
                  reason: `הקטלוג חולק על המודל ללא אישוש (${rejectedCandidate.item.per100g.calories} מול ${validAiPer100g.calories} קק"ל/100g) — נשמרו ערכי המודל`,
                }),
          }
        : {}),
    },
  };
}

export interface GroundingWithAuditResult {
  items: LoggedFoodItem[];
  decisions: AiGroundingDecisionRecord[];
  sanityAdjustments: string[];
  hasAnomalies: boolean;
  anomalyCount: number;
}

/**
 * שער שפיות סופי לפריטים לפני שמירה/תגובה (גם למסלולי fallback או הבהרה):
 * מוודא שמים נקיים לעולם לא יישאו קלוריות או שומן ומשקה חלוט נקי לא ינופח.
 */
export function applyPostGroundingSanityChecks(
  items: LoggedFoodItem[]
): { items: LoggedFoodItem[]; adjustments: string[] } {
  const adjustments: string[] = [];

  const sanitizeSingle = (it: LoggedFoodItem, parent?: string): LoggedFoodItem => {
    const grams = clampGrams(it.grams, 100);
    const curPer100g =
      sanitizePer100g(it.per100g) || derivePer100gFromMacros(it.macros, grams);
    const guard = inspectBeverageOrWaterGuard(it.name, grams);
    const prefix = parent ? `${parent} -> ${it.name}` : it.name;

    if (guard.kind === 'water' && (curPer100g.calories > 2 || curPer100g.fat > 0.2)) {
      adjustments.push(
        `${prefix}: אופס מ-${curPer100g.calories} ל-0 קק"ל/100g (${guard.reason})`
      );
      const locked = { calories: 0, protein: 0, carbs: 0, fat: 0 };
      return {
        ...it,
        grams,
        per100g: locked,
        macros: { calories: 0, protein: 0, carbs: 0, fat: 0 },
        matchedCatalogId: undefined,
      };
    }

    if (
      guard.kind === 'zero_drink' &&
      grams >= 50 &&
      (curPer100g.calories > 20 || curPer100g.fat > 1)
    ) {
      adjustments.push(
        `${prefix}: תוקן מ-${curPer100g.calories} ל-2 קק"ל/100g (${guard.reason})`
      );
      const locked = { calories: 2, protein: 0, carbs: 0.4, fat: 0 };
      return {
        ...it,
        grams,
        per100g: locked,
        macros: calculateMacrosForGrams(locked, grams),
        matchedCatalogId: undefined,
      };
    }

    return it;
  };

  const sanitized = (items || []).map((item) => {
    if (hasCompositeComponents(item)) {
      const nextComps = item.components!.map((comp) =>
        sanitizeSingle(stripNestedComponents(comp), item.name)
      );
      return recalculateParentDish({
        ...item,
        components: nextComps,
      });
    }
    return sanitizeSingle(item);
  });

  return { items: sanitized, adjustments };
}

/**
 * Split-Brain DB Grounding + Audit Trail מלא:
 * מחזיר גם את הפריטים המנורמלים וגם החלטה מלאה לכל פריט/מרכיב (מה המודל הציע מול מה הקטלוג שינה).
 */
export async function groundAndNormalizeAiItemsWithAudit(
  items: LoggedFoodItem[],
  priorityCatalog?: FoodCatalogItem[]
): Promise<GroundingWithAuditResult> {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      items: [],
      decisions: [],
      sanityAdjustments: [],
      hasAnomalies: false,
      anomalyCount: 0,
    };
  }
  const semanticEnabled = await getSemanticSearchEnabledFast().catch(() => false);
  const [blockedIds, verified] = await Promise.all([
    getBlockedCatalogIds().catch(() => new Set<string>()),
    getVerifiedIndex().catch(() => new Map<string, MacroTargets>()),
  ]);
  const shared: GroundingShared = {
    blockedIds,
    verified,
    sqlCache: new Map(),
    run: createLimiter(GROUNDING_MAX_PARALLEL),
  };
  const decisions: AiGroundingDecisionRecord[] = [];

  const grounded = await Promise.all(
    items.map(async (item, idx) => {
      if (hasCompositeComponents(item)) {
        const compResults = await Promise.all(
          item.components!.map((comp, cIdx) =>
            groundSingleFlatItemWithAudit(
              stripNestedComponents(comp),
              priorityCatalog,
              semanticEnabled,
              `${idx}.${cIdx}`,
              item.name,
              shared
            )
          )
        );
        for (const r of compResults) {
          decisions.push(r.decision);
        }
        const { aiQualityFlags: _parentFlags, aiValueBasis: _pb, aiRefId: _pr, ...parentRest } = item;
        void _parentFlags;
        void _pb;
        void _pr;
        return recalculateParentDish({
          ...parentRest,
          components: compResults.map((r) => r.item),
        });
      }
      const res = await groundSingleFlatItemWithAudit(
        item,
        priorityCatalog,
        semanticEnabled,
        `${idx}`,
        undefined,
        shared
      );
      decisions.push(res.decision);
      return res.item;
    })
  );

  const sanity = applyPostGroundingSanityChecks(grounded);
  const anomalyCount =
    decisions.filter((d) => d.isAnomalousDrift).length +
    sanity.adjustments.filter((adj) =>
      !decisions.some((d) => d.source === 'sanity_clamp' && adj.startsWith(d.itemName))
    ).length;

  return {
    items: sanity.items,
    decisions,
    sanityAdjustments: sanity.adjustments,
    hasAnomalies: anomalyCount > 0 || sanity.adjustments.length > 0,
    anomalyCount,
  };
}

/**
 * Split-Brain DB Grounding & Deterministic Macro Scaler:
 * נועל שמות ומצבי הכנה תואמים למאגר הישראלי המאומת (כאשר יש התאמה בביטחון גבוה),
 * עובר גם על רכיבי משנה של מנות מורכבות ומחשב את המנה הכוללת דטרמיניסטית מסך המרכיבים.
 */
export async function groundAndNormalizeAiItems(
  items: LoggedFoodItem[],
  priorityCatalog?: FoodCatalogItem[]
): Promise<LoggedFoodItem[]> {
  const res = await groundAndNormalizeAiItemsWithAudit(items, priorityCatalog);
  return res.items;
}
