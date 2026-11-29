import { FoodCatalogItem, FoodUnit } from '@/types/nutrition';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';
import {
  extractPackageGramsFromText,
  inferSmartUnits,
  mergeUniqueUnits,
} from './helpers';
import { normalizeHttpImageUrl } from './catalogHash';
import { makeCatalogItem } from './israeliScrapers';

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

/** Same rules as the API sync (syncOpenFoodFactsIsraelPage): code + name + all four macros required. */
export function mapOffDumpRecord(rec: OffDumpRecord): FoodCatalogItem | null {
  const code = String(rec.code || '').replace(/[^0-9]/g, '');
  const rawName = String(rec.product_name_he || rec.product_name || rec.product_name_en || '').trim();
  const nut = rec.nutriments || {};
  const cal = nut['energy-kcal_100g'];
  const pro = nut.proteins_100g;
  const carb = nut.carbohydrates_100g;
  const fat = nut.fat_100g;
  if (
    !code ||
    !rawName ||
    typeof cal !== 'number' ||
    typeof pro !== 'number' ||
    typeof carb !== 'number' ||
    typeof fat !== 'number'
  ) {
    return null;
  }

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
      continue;
    }
    stats.mappedItems++;
    batch.push(item);
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return stats;
}
