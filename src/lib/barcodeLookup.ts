import { queueBarcodeIdentity } from '@/lib/barcodeIdentities';
import { barcodesEqual, commonBarcodePrefixLength, isValidGtinChecksum } from '@/lib/barcode';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';
import { lookupRetailersByBarcodeLive, type RetailerBarcodeDiag } from '@/lib/scrapers/israeliScrapers';
import { normalizeHttpImageUrl } from '@/lib/scrapers/catalogHash';
import {
  decodeHtmlEntities,
  extractPackageGramsFromText,
  isValidMacroSet,
  mergeUniqueUnits,
  SPOT_OFF_USER_AGENT,
} from '@/lib/scrapers/helpers';
import { isBarcodeMissCached, markBarcodeMissCached } from '@/lib/scrapers/scraperStore';
import type { FoodCatalogItem } from '@/types/nutrition';

/** Lower number = more trusted when several sources disagree (owner decision Q5 default). */
function sourceTrustRank(item: FoodCatalogItem): number {
  if (item.source === 'custom') return 0;
  if (item.source === 'local' || item.source === 'moh' || item.sourceSiteId === 'moh_gov') return 1;
  if (item.sourceSiteId === 'ai_estimate') return 5;
  if (item.sourceSiteId === 'ai_web') return 4;
  if (item.source === 'openfoodfacts' || item.sourceSiteId === 'openfoodfacts') return 3;
  return 2; // Israeli retailer scrapers
}

function hasPackageUnit(item: FoodCatalogItem): boolean {
  return (item.units || []).some((u) => Math.round(u.grams) !== 100);
}

function hasImage(item: FoodCatalogItem): boolean {
  return Boolean(item.imageDataUrl || item.sourceImageUrl);
}

/**
 * Deterministic order for products that share one barcode:
 * custom -> complete macros -> has package unit -> has image -> source trust -> popularity -> recency -> id.
 * The final `id` tiebreak guarantees the same input set always yields the same order.
 */
export function compareExactMatches(a: FoodCatalogItem, b: FoodCatalogItem): number {
  const aCustom = a.source === 'custom' ? 0 : 1;
  const bCustom = b.source === 'custom' ? 0 : 1;
  if (aCustom !== bCustom) return aCustom - bCustom;

  const aComplete = isValidMacroSet(a.per100g) ? 0 : 1;
  const bComplete = isValidMacroSet(b.per100g) ? 0 : 1;
  if (aComplete !== bComplete) return aComplete - bComplete;

  const aPkg = hasPackageUnit(a) ? 0 : 1;
  const bPkg = hasPackageUnit(b) ? 0 : 1;
  if (aPkg !== bPkg) return aPkg - bPkg;

  const aImg = hasImage(a) ? 0 : 1;
  const bImg = hasImage(b) ? 0 : 1;
  if (aImg !== bImg) return aImg - bImg;

  const rankDiff = sourceTrustRank(a) - sourceTrustRank(b);
  if (rankDiff !== 0) return rankDiff;

  const pickDiff = (b.pickCount || 0) - (a.pickCount || 0);
  if (pickDiff !== 0) return pickDiff;

  const updDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  if (updDiff !== 0) return updDiff;

  return a.id.localeCompare(b.id);
}

export type OffOutcome = 'found' | 'incomplete' | 'not_found' | 'http_error' | 'timeout_or_error';

export type OffLookupResult = {
  item: FoodCatalogItem | null;
  /** true only when OFF answered and said "no such product" (never on timeouts/errors). */
  definitiveMiss: boolean;
  /** What actually happened, for diagnostics. */
  outcome: OffOutcome;
  httpStatus: number | null;
};

/**
 * Open Food Facts lookup by barcode. Returns the product even when its macros are
 * missing/invalid, flagged `incomplete`, so callers can show it with a warning
 * instead of letting it silently block better data from the Israeli retailers.
 */
export async function fetchOffProductByBarcode(code: string): Promise<OffLookupResult> {
  try {
    const res = await fetch(
      `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`,
      {
        headers: { 'User-Agent': SPOT_OFF_USER_AGENT },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (res.status === 404) {
      return { item: null, definitiveMiss: true, outcome: 'not_found', httpStatus: 404 };
    }
    if (!res.ok) {
      return { item: null, definitiveMiss: false, outcome: 'http_error', httpStatus: res.status };
    }

    const data = await res.json();
    if (data.status !== 1 || !data.product) {
      return {
        item: null,
        definitiveMiss: data.status === 0,
        outcome: data.status === 0 ? 'not_found' : 'http_error',
        httpStatus: res.status,
      };
    }
    const p = data.product;
    const nutriments = p.nutriments || {};
    // The OFF API returns entities such as &quot; inside names; decode like the catalog builder does.
    const name = decodeHtmlEntities(
      String(p.product_name_he || p.product_name || p.generic_name_he || `מוצר בסריקת ברקוד (${code})`)
    )
      .replace(/\s+/g, ' ')
      .trim();
    const rawOffBrand = p.brands ? decodeHtmlEntities(String(p.brands).split(',')[0] || '').trim() : undefined;
    const brand = extractRealBrandFromProduct({
      explicitBrand: rawOffBrand,
      productName: name,
      sourceSiteId: 'openfoodfacts',
    });

    const calories = Number(nutriments['energy-kcal_100g']) || Number(nutriments['energy-kcal']) || 0;
    const protein = Number(nutriments.proteins_100g) || 0;
    const carbs = Number(nutriments.carbohydrates_100g) || 0;
    const fat = Number(nutriments.fat_100g) || 0;
    const servingGrams = Number(p.serving_quantity) || 100;
    const rawPkg = Number(p.product_quantity);
    const pkgGrams =
      (Number.isFinite(rawPkg) && rawPkg > 5 && rawPkg <= 5000 ? Math.round(rawPkg) : null) ||
      extractPackageGramsFromText(String(p.quantity || ''));

    const units = mergeUniqueUnits(
      pkgGrams && pkgGrams !== 100
        ? [{ label: `חבילה שלמה (${pkgGrams} גרם)`, grams: pkgGrams }]
        : [],
      servingGrams !== 100 && servingGrams > 0
        ? [{ label: `מנה (${Math.round(servingGrams)} גרם)`, grams: Math.round(servingGrams) }]
        : [],
      [{ label: '100 גרם', grams: 100 }]
    );

    const sourceImageUrl = normalizeHttpImageUrl(p.image_front_small_url || p.image_front_url);
    const per100g = {
      calories: Math.round(calories),
      protein: Math.round(protein * 10) / 10,
      carbs: Math.round(carbs * 10) / 10,
      fat: Math.round(fat * 10) / 10,
    };
    const allMacrosPresent =
      nutriments['energy-kcal_100g'] != null &&
      nutriments.proteins_100g != null &&
      nutriments.carbohydrates_100g != null &&
      nutriments.fat_100g != null;

    const item: FoodCatalogItem = {
      id: `openfoodfacts-${code}`,
      name,
      brand,
      category: 'סריקת ברקוד (OpenFoodFacts)',
      barcode: code,
      ...(sourceImageUrl ? { sourceImageUrl } : {}),
      per100g,
      units,
      source: 'openfoodfacts',
      sourceSiteId: 'openfoodfacts',
      sourceSiteName: 'Open Food Facts ישראל',
      sourceUrl: `https://world.openfoodfacts.org/product/${code}`,
      updatedAt: new Date().toISOString(),
      ...(allMacrosPresent && isValidMacroSet(per100g) ? {} : { incomplete: true }),
    };
    return { item, definitiveMiss: false, outcome: item.incomplete ? 'incomplete' : 'found', httpStatus: res.status };
  } catch {
    return { item: null, definitiveMiss: false, outcome: 'timeout_or_error', httpStatus: null };
  }
}

/**
 * Retailers (Victory scrapes a search page and then several product pages) can take far longer than
 * Open Food Facts. They must never hold the OFF answer hostage: the client aborts the live phase
 * after 10 s, which used to turn a found OFF product into a silent "not found".
 */
let retailerBudgetMs = 5000;
const RETAILER_GRACE_AFTER_OFF_MS = 1500;
/** Test hook. */
export function setRetailerBudgetMsForTests(ms: number): void {
  retailerBudgetMs = ms;
}

export type LiveBarcodeDiag = {
  off: { outcome: OffOutcome; httpStatus: number | null };
  retail: (RetailerBarcodeDiag & { timedOut: boolean }) | { timedOut: true };
  offMs: number;
  totalMs: number;
};

/**
 * Live phase of a barcode search: Open Food Facts and the Israeli retailers in parallel, with the
 * retailers capped by a time budget. Returns every hit (they may legitimately disagree), whether it
 * is safe to remember a miss, and per-source diagnostics for the telemetry.
 */
export async function lookupLiveBarcodeMatches(code: string): Promise<{
  items: FoodCatalogItem[];
  cachedMiss: boolean;
  /** Retailer hits that are not this barcode: candidates for the "similar products" section. */
  lookalikes: FoodCatalogItem[];
  diag: LiveBarcodeDiag | null;
}> {
  if (isBarcodeMissCached(code)) return { items: [], cachedMiss: true, lookalikes: [], diag: null };

  const startedAt = Date.now();
  let offMs = 0;
  const offTask = fetchOffProductByBarcode(code).then((r) => {
    offMs = Date.now() - startedAt;
    return r;
  });

  const retailTask = lookupRetailersByBarcodeLive(code).catch(() => null);
  const off = await offTask;

  // Wait for the retailers only as long as they can still change the answer: a complete OFF product
  // gets a short grace period (they may already be done), otherwise they get the full budget.
  const elapsed = Date.now() - startedAt;
  const remaining = Math.max(300, retailerBudgetMs - elapsed);
  const waitMs = off.outcome === 'found' ? Math.min(RETAILER_GRACE_AFTER_OFF_MS, remaining) : remaining;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const TIMED_OUT = Symbol('retailer-timeout');
  const retailResult = await Promise.race([
    retailTask,
    new Promise<typeof TIMED_OUT>((resolve) => {
      budgetTimer = setTimeout(() => resolve(TIMED_OUT), waitMs);
    }),
  ]);
  if (budgetTimer) clearTimeout(budgetTimer);

  const retailTimedOut = retailResult === TIMED_OUT;
  const retail = retailResult && retailResult !== TIMED_OUT ? retailResult : null;

  const items: FoodCatalogItem[] = [];
  for (const candidate of [off.item, ...(retail?.items ?? [])]) {
    if (!candidate || !barcodesEqual(candidate.barcode, code)) continue;
    if (!isValidMacroSet(candidate.per100g)) candidate.incomplete = true;
    items.push(candidate);
    // Name + barcode are worth keeping even when the values are missing (feeds AI lookup / similar-by-name).
    if (candidate.incomplete) {
      queueBarcodeIdentity({
        barcode: code,
        name: candidate.name,
        brand: candidate.brand,
        imageUrl: candidate.sourceImageUrl,
        sourceUrl: candidate.sourceUrl,
        source: candidate.sourceSiteId || 'live',
      });
    }
  }

  // Remember a miss only for a valid GTIN that OFF explicitly denied and retailers answered
  // "nothing" in time: a timeout or a camera misread must never poison the cache.
  if (items.length === 0 && off.definitiveMiss && !retailTimedOut && isValidGtinChecksum(code)) {
    markBarcodeMissCached(code);
  }

  return {
    items,
    cachedMiss: false,
    lookalikes: retail?.lookalikes ?? [],
    diag: {
      off: { outcome: off.outcome, httpStatus: off.httpStatus },
      retail: retail ? { ...retail.diag, timedOut: false } : { timedOut: true },
      offMs,
      totalMs: Date.now() - startedAt,
    },
  };
}

/**
 * "Similar products" when the scanned barcode itself is unknown: same-manufacturer neighbours and
 * retailer look-alikes, closest barcode first (longest shared prefix), then popularity, then id.
 * Items without a barcode (look-alikes whose barcode could not be scraped) go after those with one.
 */
export function rankNoExactSimilar(
  code: string,
  candidates: FoodCatalogItem[],
  limit: number
): FoodCatalogItem[] {
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  const unique: FoodCatalogItem[] = [];
  for (const item of candidates) {
    if (!item?.id || seen.has(item.id) || barcodesEqual(item.barcode, code)) continue;
    const key = `${item.name.trim().toLowerCase()}:${Math.round(item.per100g.calories)}`;
    if (seenKeys.has(key)) continue;
    seen.add(item.id);
    seenKeys.add(key);
    unique.push(item);
  }
  const prefixLen = (i: FoodCatalogItem) => (i.barcode ? commonBarcodePrefixLength(i.barcode, code) : -1);
  return unique
    .sort(
      (a, b) =>
        prefixLen(b) - prefixLen(a) ||
        (b.pickCount || 0) - (a.pickCount || 0) ||
        a.id.localeCompare(b.id)
    )
    .slice(0, limit);
}

/**
 * Final "similar products" list for an unknown barcode, in two tiers:
 *  1. same-manufacturer neighbours and retailer look-alikes, closest barcode first (rankNoExactSimilar);
 *  2. products with a similar NAME to the look-alikes (lexical + semantic), in their own relevance order,
 *     appended after tier 1 until the limit is reached.
 */
export function mergeNoExactSimilarTiers(
  code: string,
  primary: FoodCatalogItem[],
  nameSimilar: FoodCatalogItem[],
  limit: number
): FoodCatalogItem[] {
  const tier1 = rankNoExactSimilar(code, primary, limit);
  const ids = new Set(tier1.map((i) => i.id));
  const keys = new Set(tier1.map((i) => `${i.name.trim().toLowerCase()}:${Math.round(i.per100g.calories)}`));
  const out = [...tier1];
  for (const item of nameSimilar) {
    if (out.length >= limit) break;
    if (!item?.id || ids.has(item.id) || barcodesEqual(item.barcode, code)) continue;
    const key = `${item.name.trim().toLowerCase()}:${Math.round(item.per100g.calories)}`;
    if (keys.has(key)) continue;
    ids.add(item.id);
    keys.add(key);
    out.push(item);
  }
  return out;
}
