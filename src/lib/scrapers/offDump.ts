import { FoodCatalogItem, FoodUnit, ScraperSkipReason } from '@/types/nutrition';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';
import {
  extractPackageGramsFromText,
  inferSmartUnits,
  mergeUniqueUnits,
} from './helpers';
import { normalizeHttpImageUrl } from './catalogHash';
import { makeCatalogItem } from './israeliScrapers';
import { SkippedSampleCollector } from './skippedSampleBuilder';

/**
 * Open Food Facts bulk export (openfoodfacts-products.jsonl.gz), filtered to Israel.
 * The anonymous search API rejects bots with 503 ("all our data can be freely downloaded"), so bulk import
 * from the dump is the supported route. Schema verified against a real record from the dump.
 */

export const OFF_DUMP_URL = 'https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz';
const ISRAEL_TAG = 'en:israel';

export interface OffDumpRecord {
  code?: string;
  lang?: string;
  product_name_he?: string;
  product_name?: string;
  product_name_en?: string;
  brands?: string;
  stores?: string;
  quantity?: string;
  product_quantity?: number | string;
  serving_quantity?: number | string;
  nutriments?: Record<string, unknown>;
  countries_tags?: string[];
  last_modified_t?: number | string;
  images?: {
    selected?: {
      front?: Record<string, { rev?: string | number; sizes?: Record<string, unknown> } | undefined>;
    };
  };
}

/** OFF image folder layout: code left-padded to 13 digits, split 3/3/3/rest. */
export function offImageFolder(code: string): string {
  const c = code.length < 13 ? code.padStart(13, '0') : code;
  return `${c.slice(0, 3)}/${c.slice(3, 6)}/${c.slice(6, 9)}/${c.slice(9)}`;
}

/** Front image URL (200px like the API's image_front_small_url) from images.selected.front. */
export function buildOffFrontImageUrl(rec: OffDumpRecord, code: string): string | undefined {
  const front = rec.images?.selected?.front;
  if (!front || typeof front !== 'object') return undefined;
  const langs = ['he', rec.lang, 'en', ...Object.keys(front)].filter(
    (l, i, a): l is string => Boolean(l) && a.indexOf(l) === i
  );
  for (const lang of langs) {
    const entry = front[lang];
    const rev = entry?.rev;
    if (rev === undefined || rev === null || String(rev).trim() === '' || !/^[a-z]{2,3}$/i.test(lang)) continue;
    const sizes = entry?.sizes && typeof entry.sizes === 'object' ? entry.sizes : {};
    const size = '200' in sizes ? '200' : '400' in sizes ? '400' : '100' in sizes ? '100' : '200';
    return normalizeHttpImageUrl(
      `https://images.openfoodfacts.org/images/products/${offImageFolder(code)}/front_${lang}.${String(rev).replace(/[^0-9]/g, '')}.${size}.jpg`
    );
  }
  return undefined;
}

/**
 * Cheap pre-filter + exact check. Returns the record only for real Israeli products
 * (the substring alone can also match unrelated tag fields).
 */
export function parseIsraeliOffLine(line: string): OffDumpRecord | null {
  if (!line.includes(`"${ISRAEL_TAG}"`)) return null;
  let rec: OffDumpRecord;
  try {
    rec = JSON.parse(line) as OffDumpRecord;
  } catch {
    return null;
  }
  return Array.isArray(rec.countries_tags) && rec.countries_tags.includes(ISRAEL_TAG) ? rec : null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** kcal/100g: explicit value, else converted from kJ (OFF `energy_100g` / `energy-kj_100g`; 1 kcal = 4.184 kJ). */
function offKcalPer100g(nut: Record<string, unknown>): number | null {
  const kcal = num(nut['energy-kcal_100g']);
  if (kcal !== null) return kcal;
  const kj = num(nut['energy-kj_100g']) ?? num(nut['energy_100g']);
  return kj !== null ? Math.round((kj / 4.184) * 10) / 10 : null;
}

export type OffRejectReason = 'no_code' | 'no_name' | 'no_kcal' | 'no_protein' | 'no_carbs' | 'no_fat';

/** First reason a record cannot become a catalog item (null = acceptable). */
export function classifyOffDumpRejection(rec: OffDumpRecord): OffRejectReason | null {
  if (!String(rec.code || '').replace(/[^0-9]/g, '')) return 'no_code';
  if (!String(rec.product_name_he || rec.product_name || rec.product_name_en || '').trim()) return 'no_name';
  const nut = rec.nutriments || {};
  if (offKcalPer100g(nut) === null) return 'no_kcal';
  if (num(nut.proteins_100g) === null) return 'no_protein';
  if (num(nut.carbohydrates_100g) === null) return 'no_carbs';
  if (num(nut.fat_100g) === null) return 'no_fat';
  return null;
}

/** Same rules as the API sync (code + name + all four macros), plus kJ->kcal conversion when kcal is missing. */
export function mapOffDumpRecord(rec: OffDumpRecord): FoodCatalogItem | null {
  if (classifyOffDumpRejection(rec)) return null;
  const code = String(rec.code || '').replace(/[^0-9]/g, '');
  const rawName = String(rec.product_name_he || rec.product_name || rec.product_name_en || '').trim();
  const nut = rec.nutriments || {};
  const cal = offKcalPer100g(nut) as number;
  const pro = num(nut.proteins_100g) as number;
  const carb = num(nut.carbohydrates_100g) as number;
  const fat = num(nut.fat_100g) as number;

  const rawBrand = String(rec.brands || '').split(',')[0]?.trim();
  const brand = extractRealBrandFromProduct({
    explicitBrand: rawBrand,
    productName: rawName,
    sourceSiteId: 'openfoodfacts',
  });
  const displayName = brand && !rawName.includes(brand) ? `${rawName} — ${brand}` : rawName;

  const extraUnits: FoodUnit[] = [];
  const srvG = Number(rec.serving_quantity);
  if (Number.isFinite(srvG) && srvG > 5 && srvG < 1000 && srvG !== 100) {
    extraUnits.push({ label: `מנה (${Math.round(srvG)} גרם)`, grams: Math.round(srvG) });
  }
  const rawPkg = Number(rec.product_quantity);
  const pkgG =
    (Number.isFinite(rawPkg) && rawPkg > 5 && rawPkg <= 5000 ? Math.round(rawPkg) : null) ||
    extractPackageGramsFromText(String(rec.quantity || ''));
  if (pkgG && pkgG !== 100) {
    extraUnits.push({ label: `חבילה שלמה (${pkgG} גרם)`, grams: pkgG });
  }
  const units = mergeUniqueUnits(
    extraUnits,
    inferSmartUnits(displayName, rec.stores || 'Open Food Facts ישראל')
  );

  return makeCatalogItem({
    idSuffix: code,
    name: displayName,
    brand,
    category: rec.stores
      ? `ברקוד וסופרים (${String(rec.stores).slice(0, 36)})`
      : 'ברקוד וסופרים — ישראל',
    barcode: code,
    per100g: { calories: cal, protein: pro, carbs: carb, fat },
    units,
    sourceSiteId: 'openfoodfacts',
    sourceSiteName: 'Open Food Facts ישראל',
    sourceUrl: `https://world.openfoodfacts.org/product/${code}`,
    sourceImageUrl: buildOffFrontImageUrl(rec, code),
    sourceLastmod: rec.last_modified_t ? String(rec.last_modified_t) : undefined,
    legacySource: 'openfoodfacts',
  });
}

export interface OffDumpImportStats {
  scannedLines: number;
  israeliProducts: number;
  mappedItems: number;
  rejectedIncomplete: number;
  /** Why Israeli products were rejected (first missing field). */
  rejectedReasons: Record<string, number>;
  savedCount: number;
  batches: number;
  stoppedEarly: boolean;
}

/**
 * Streams dump lines, keeps Israeli products with complete macros and hands them to `onBatch` in chunks.
 * Pure of I/O so it can be tested with an in-memory line source.
 */
export async function importOffDumpLines(opts: {
  lines: AsyncIterable<string>;
  onBatch: (items: FoodCatalogItem[]) => Promise<{ savedCount: number }>;
  batchSize?: number;
  shouldStop?: () => boolean;
  /** Stop after this many Israeli products (smoke tests / dry runs). */
  maxIsraeliProducts?: number;
  /** Called for every Israeli product that could not become a catalog item. */
  onRejected?: (rec: OffDumpRecord, reason: OffRejectReason | 'unknown') => void;
  onProgress?: (stats: OffDumpImportStats) => void;
  progressEveryLines?: number;
}): Promise<OffDumpImportStats> {
  const batchSize = Math.max(1, opts.batchSize ?? 200);
  const every = Math.max(1, opts.progressEveryLines ?? 500_000);
  const stats: OffDumpImportStats = {
    scannedLines: 0,
    israeliProducts: 0,
    mappedItems: 0,
    rejectedIncomplete: 0,
    rejectedReasons: {},
    savedCount: 0,
    batches: 0,
    stoppedEarly: false,
  };
  let batch: FoodCatalogItem[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const res = await opts.onBatch(batch);
    stats.savedCount += res.savedCount;
    stats.batches++;
    batch = [];
  };

  for await (const line of opts.lines) {
    stats.scannedLines++;
    if (stats.scannedLines % every === 0) opts.onProgress?.({ ...stats });
    if (opts.shouldStop?.()) {
      stats.stoppedEarly = true;
      break;
    }
    const rec = parseIsraeliOffLine(line);
    if (!rec) continue;
    if (opts.maxIsraeliProducts && stats.israeliProducts >= opts.maxIsraeliProducts) {
      stats.stoppedEarly = true;
      break;
    }
    stats.israeliProducts++;
    const item = mapOffDumpRecord(rec);
    if (!item) {
      stats.rejectedIncomplete++;
      const why = classifyOffDumpRejection(rec) ?? 'unknown';
      stats.rejectedReasons[why] = (stats.rejectedReasons[why] || 0) + 1;
      opts.onRejected?.(rec, why);
      continue;
    }
    stats.mappedItems++;
    batch.push(item);
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return stats;
}

/** Dashboard ("skipped items") reason for each dump rejection. */
export const OFF_REJECT_TO_SKIP_REASON: Record<OffRejectReason | 'unknown', ScraperSkipReason> = {
  no_kcal: 'no_nutrition_block',
  no_protein: 'missing_macro_labels',
  no_carbs: 'missing_macro_labels',
  no_fat: 'missing_macro_labels',
  no_name: 'parse_error',
  no_code: 'parse_error',
  unknown: 'invalid_macro_values',
};

const OFF_REJECT_DETAIL_HE: Record<OffRejectReason | 'unknown', string> = {
  no_kcal: 'אין נתוני אנרגיה (קלוריות / kJ) ב-Open Food Facts',
  no_protein: 'חסר ערך חלבון ל-100 גרם',
  no_carbs: 'חסר ערך פחמימות ל-100 גרם',
  no_fat: 'חסר ערך שומן ל-100 גרם',
  no_name: 'שם מוצר חסר ב-Open Food Facts',
  no_code: 'ברקוד חסר',
  unknown: 'ערכי המאקרו חורגים מהטווח התקין או שהפריט נפסל בבדיקת התקינות',
};

/** Records one rejected dump product into a SkippedSampleCollector (samples per reason are capped by it). */
export function recordOffDumpRejection(
  collector: SkippedSampleCollector,
  rec: OffDumpRecord,
  reason: OffRejectReason | 'unknown'
): void {
  const code = String(rec.code || '').replace(/[^0-9]/g, '');
  const name = String(rec.product_name_he || rec.product_name || rec.product_name_en || '').trim();
  const nut = rec.nutriments || {};
  const brand = String(rec.brands || '').split(',')[0]?.trim() || undefined;
  const rows: Array<{ label: string; valueText: string }> = [];
  const add = (label: string, v: unknown, suffix = '') => {
    if (v !== undefined && v !== null && String(v).trim() !== '') rows.push({ label, valueText: `${v}${suffix}` });
  };
  add('אנרגיה (kcal/100g)', nut['energy-kcal_100g'], ' קק״ל');
  add('אנרגיה (kJ/100g)', nut['energy-kj_100g'] ?? nut['energy_100g'], ' kJ');
  add('חלבונים (100g)', nut.proteins_100g, ' גרם');
  add('פחמימות (100g)', nut.carbohydrates_100g, ' גרם');
  add('שומנים (100g)', nut.fat_100g, ' גרם');
  collector.record({
    sourceSiteId: 'openfoodfacts',
    sourceSiteName: 'Open Food Facts ישראל',
    reason: OFF_REJECT_TO_SKIP_REASON[reason],
    title: name || (code ? `ברקוד ${code}` : ''),
    productCode: code || undefined,
    barcode: code || undefined,
    brand,
    categoryText: rec.stores ? String(rec.stores).slice(0, 140) : 'Open Food Facts ישראל (ייצוא מרוכז)',
    packageText: rec.quantity ? String(rec.quantity).slice(0, 140) : undefined,
    sourceUrl: code ? `https://world.openfoodfacts.org/product/${code}` : undefined,
    sourceImageUrl: code ? buildOffFrontImageUrl(rec, code) : undefined,
    extractedMacros: {
      calories: offKcalPer100g(nut),
      protein: num(nut.proteins_100g),
      carbs: num(nut.carbohydrates_100g),
      fat: num(nut.fat_100g),
    },
    rawNutritionRows: rows,
    detailError: OFF_REJECT_DETAIL_HE[reason],
  });
}
