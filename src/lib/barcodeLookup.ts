import { barcodesEqual, isValidGtinChecksum } from '@/lib/barcode';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';
import { lookupRetailersByBarcodeLive } from '@/lib/scrapers/israeliScrapers';
import { normalizeHttpImageUrl } from '@/lib/scrapers/catalogHash';
import {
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

export type OffLookupResult = {
  item: FoodCatalogItem | null;
  /** true only when OFF answered and said "no such product" (never on timeouts/errors). */
  definitiveMiss: boolean;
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
    if (res.status === 404) return { item: null, definitiveMiss: true };
    if (!res.ok) return { item: null, definitiveMiss: false };

    const data = await res.json();
    if (data.status !== 1 || !data.product) {
      return { item: null, definitiveMiss: data.status === 0 };
    }
    const p = data.product;
    const nutriments = p.nutriments || {};
    const name =
      p.product_name_he || p.product_name || p.generic_name_he || `מוצר בסריקת ברקוד (${code})`;
    const rawOffBrand = p.brands ? String(p.brands).split(',')[0]?.trim() : undefined;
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
    return { item, definitiveMiss: false };
  } catch {
    return { item: null, definitiveMiss: false };
  }
}

/**
 * Live phase of a barcode search: Open Food Facts and the Israeli retailers in parallel.
 * Returns every hit (they may legitimately disagree) plus whether it is safe to remember a miss.
 */
export async function lookupLiveBarcodeMatches(code: string): Promise<{
  items: FoodCatalogItem[];
  cachedMiss: boolean;
}> {
  if (isBarcodeMissCached(code)) return { items: [], cachedMiss: true };

  const [off, retail] = await Promise.all([
    fetchOffProductByBarcode(code),
    lookupRetailersByBarcodeLive(code).catch(() => [] as FoodCatalogItem[]),
  ]);

  const items: FoodCatalogItem[] = [];
  for (const candidate of [off.item, ...retail]) {
    if (!candidate || !barcodesEqual(candidate.barcode, code)) continue;
    if (!isValidMacroSet(candidate.per100g)) candidate.incomplete = true;
    items.push(candidate);
  }

  // Remember a miss only for a valid GTIN that OFF explicitly denied and retailers did not know:
  // a timeout or a camera misread must never poison the cache.
  if (items.length === 0 && off.definitiveMiss && isValidGtinChecksum(code)) {
    markBarcodeMissCached(code);
  }
  return { items, cachedMiss: false };
}
