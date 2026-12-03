/**
 * Imports `{item, details}` lines produced by `scripts/scrape-foodiepedia.ts`:
 *  - items   -> food_catalog_items  (existing `upsertFoodCatalogItemsToSupabase`, atomic batch RPC)
 *  - details -> food_catalog_details (`upsert_food_catalog_details`, migration 20261203)
 * Both writers are injected so the logic is unit-tested without a database.
 */
import type { FoodCatalogItem } from '@/types/nutrition';
import type { FoodCatalogDetails, FoodiepediaPartial, FoodiepediaRejected } from './foodiepediaParser';

export interface FoodiepediaLine {
  item: FoodCatalogItem;
  details: FoodCatalogDetails;
}

export const FOODIEPEDIA_IMPORT_BATCH = 200;

/** Parses JSONL, skips malformed / foreign lines, keeps the LAST line per item id. */
export function parseFoodiepediaJsonl(raw: string): { lines: FoodiepediaLine[]; skipped: number } {
  const byId = new Map<string, FoodiepediaLine>();
  let skipped = 0;
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    try {
      const v = JSON.parse(row) as Partial<FoodiepediaLine>;
      if (
        !v?.item?.id ||
        v.item.sourceSiteId !== 'foodiepedia' ||
        !v.details ||
        v.details.catalogId !== v.item.id
      ) {
        skipped++;
        continue;
      }
      byId.set(v.item.id, v as FoodiepediaLine);
    } catch {
      skipped++;
    }
  }
  return { lines: [...byId.values()], skipped };
}

export interface FoodiepediaImportDeps {
  saveItems: (items: FoodCatalogItem[]) => Promise<{ ok: boolean; savedCount: number; error?: string }>;
  saveDetails: (details: FoodCatalogDetails[]) => Promise<{ ok: boolean; saved: number; error?: string }>;
}

export async function importFoodiepediaLines(
  lines: FoodiepediaLine[],
  deps: FoodiepediaImportDeps,
  batch = FOODIEPEDIA_IMPORT_BATCH
): Promise<{ items: number; details: number; error?: string }> {
  let items = 0;
  let details = 0;
  for (let i = 0; i < lines.length; i += batch) {
    const slice = lines.slice(i, i + batch);
    const a = await deps.saveItems(slice.map((l) => l.item));
    if (!a.ok) return { items, details, error: a.error || 'saveItems failed' };
    items += a.savedCount;
    // Details only for rows whose catalog item write succeeded (batch-level), never the other way round.
    const b = await deps.saveDetails(slice.map((l) => l.details));
    if (!b.ok) return { items, details, error: b.error || 'saveDetails failed' };
    details += b.saved;
  }
  return { items, details };
}

/**
 * Calories-only pages cannot be a catalog food (protein/carbs/fat unknown: a 0 would corrupt users' macro totals),
 * but everything else on the page (barcode, brand, size, ingredients, allergens, kosher, calories) is kept in
 * `food_catalog_details` under its `foodiepedia-<barcode>` id, so a later source with macros can complete it.
 */
export async function importPartialDetails(
  partials: FoodiepediaPartial[],
  deps: Pick<FoodiepediaImportDeps, 'saveDetails'>,
  batch = FOODIEPEDIA_IMPORT_BATCH
): Promise<{ details: number; error?: string }> {
  let details = 0;
  for (let i = 0; i < partials.length; i += batch) {
    const r = await deps.saveDetails(partials.slice(i, i + batch).map((p) => p.details));
    if (!r.ok) return { details, error: r.error || 'saveDetails failed' };
    details += r.saved;
  }
  return { details };
}

/** Parses rejected.jsonl; keeps the LAST line per id and ignores malformed lines. */
export function parseFoodiepediaRejectedJsonl(raw: string): { rows: FoodiepediaRejected[]; skipped: number } {
  const byId = new Map<string, FoodiepediaRejected>();
  let skipped = 0;
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    try {
      const v = JSON.parse(row) as Partial<FoodiepediaRejected>;
      if (v?.kind !== 'invalid' || !v.id || !v.name || !v.id.startsWith('foodiepedia-')) {
        skipped++;
        continue;
      }
      byId.set(v.id, v as FoodiepediaRejected);
    } catch {
      skipped++;
    }
  }
  return { rows: [...byId.values()], skipped };
}

/** Rejected rows whose id was later accepted as a real item (after a parser fix + re-crawl) must not be queued. */
export function withoutImportedIds<T extends { id: string }>(rejected: T[], lines: FoodiepediaLine[]): T[] {
  const ok = new Set(lines.map((l) => l.item.id));
  return rejected.filter((r) => !ok.has(r.id));
}

/** Shape expected by the `upsert_catalog_review_queue` RPC. */
export function rejectedToQueueRow(r: FoodiepediaRejected) {
  return {
    id: r.id,
    sourceSiteId: 'foodiepedia',
    sourceUrl: r.sourceUrl,
    barcode: r.barcode,
    name: r.name,
    brand: r.brand,
    reason: r.reason,
    extracted: r.extractedMacros,
    rawRows: r.rawNutritionRows,
    details: r.details,
  };
}

/** Parses partial.jsonl (calories-only pages); keeps the LAST line per id. */
export function parseFoodiepediaPartialJsonl(raw: string): { rows: FoodiepediaPartial[]; skipped: number } {
  const byId = new Map<string, FoodiepediaPartial>();
  let skipped = 0;
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    try {
      const v = JSON.parse(row) as Partial<FoodiepediaPartial>;
      if (v?.kind !== 'partial' || !v.id || !v.name || !v.id.startsWith('foodiepedia-')) {
        skipped++;
        continue;
      }
      byId.set(v.id, v as FoodiepediaPartial);
    } catch {
      skipped++;
    }
  }
  return { rows: [...byId.values()], skipped };
}

/** Input for `queueBarcodeIdentity` (it validates length/checksum itself and drops invalid barcodes). */
export function partialToIdentity(p: FoodiepediaPartial) {
  return {
    barcode: p.barcode ?? '',
    name: p.name,
    brand: p.brand,
    sizeText: p.sizeText,
    sourceUrl: p.sourceUrl,
    source: 'foodiepedia',
  };
}
