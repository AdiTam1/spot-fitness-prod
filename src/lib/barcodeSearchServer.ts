import { waitUntil } from '@vercel/functions';
import { barcodesEqual } from '@/lib/barcode';
import { compareExactMatches } from '@/lib/barcodeLookup';
import { lazySyncCatalogItemImage } from '@/lib/catalogImageSync';
import { resolveVisibleCustomCatalogForActor } from '@/lib/customFoodsServer';
import { aiKeyForBarcode, aiRowToCatalogItem, listAiRows } from '@/lib/aiBarcodeStore';
import { isValidMacroSet, mergeUniqueUnits, normalizeFoodKey } from '@/lib/scrapers/helpers';
import { lookupAllBarcodesUnified, persistCatalogItemsToDb } from '@/lib/scrapers/scraperStore';
import type { AuthSessionUser, FoodCatalogItem } from '@/types/nutrition';

/**
 * Merges lists of exact-barcode matches into the final ordered "Section A":
 *  - same id            -> keep one
 *  - same name + same kcal (a duplicate from another source) -> one card, units unioned
 *  - different values   -> kept as separate items (the owner wants to see the conflict)
 * The result is sorted with compareExactMatches, so order is deterministic.
 */
export function mergeExactMatches(code: string, ...lists: FoodCatalogItem[][]): FoodCatalogItem[] {
  const byId = new Map<string, FoodCatalogItem>();
  for (const list of lists) {
    for (const item of list) {
      if (!item?.id || !barcodesEqual(item.barcode, code)) continue;
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }

  const sorted = Array.from(byId.values()).sort(compareExactMatches);
  const byKey = new Map<string, FoodCatalogItem>();
  for (const item of sorted) {
    const key = `${normalizeFoodKey(item.name)}:${Math.round(item.per100g.calories)}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
    } else {
      byKey.set(key, {
        ...prev,
        brand: prev.brand || item.brand,
        sourceUrl: prev.sourceUrl || item.sourceUrl,
        imageDataUrl: prev.imageDataUrl || item.imageDataUrl,
        sourceImageUrl: prev.sourceImageUrl || item.sourceImageUrl,
        units: mergeUniqueUnits(prev.units || [], item.units || []),
      });
    }
  }
  // Map preserves insertion order, which is the sorted order of each key's best item.
  return Array.from(byKey.values());
}

/**
 * Custom foods can carry their photo as a base64 `data:` URL (hundreds of KB). Barcode/AI answers must
 * never ship it: the client already has its own custom foods and falls back to them for the thumbnail
 * (Fast Origin Transfer budget), so only hosted URLs (R2 / `/api/media/view`) are kept.
 */
export function stripInlineImages<T extends FoodCatalogItem>(items: T[]): T[] {
  return items.map((i) =>
    typeof i.imageDataUrl === 'string' && i.imageDataUrl.startsWith('data:') ? { ...i, imageDataUrl: undefined } : i
  );
}

/** Every exact match that needs no network call: user's custom foods + local catalog + SQL + warm cache. */
export async function findExactBarcodeMatchesDb(
  session: AuthSessionUser,
  code: string
): Promise<FoodCatalogItem[]> {
  const [custom, unified, aiRows] = await Promise.all([
    resolveVisibleCustomCatalogForActor(session).catch(() => [] as FoodCatalogItem[]),
    lookupAllBarcodesUnified(code),
    (async () => {
      const k = aiKeyForBarcode(code);
      return k ? listAiRows(k) : [];
    })(),
  ]);
  const customMatches = custom.filter((cf) => barcodesEqual(cf.barcode, code));
  // AI products confirmed by a coach/admin or 3 different users are normal exact matches (with their AI badge).
  const trustedAi = aiRows.filter((r) => r.trusted).map(aiRowToCatalogItem);
  return stripInlineImages(mergeExactMatches(code, customMatches, unified, trustedAi));
}

/** Persists live-found products (complete ones only) and syncs their images, off the request path. */
export function persistLiveBarcodeMatches(items: FoodCatalogItem[]): void {
  const complete = items.filter((i) => !i.incomplete && isValidMacroSet(i.per100g));
  if (complete.length === 0) return;
  const task = persistCatalogItemsToDb(complete)
    .then(() => Promise.all(complete.map((i) => lazySyncCatalogItemImage(i).catch(() => undefined))))
    .catch(() => undefined);
  try {
    waitUntil(task);
  } catch {
    // ignore outside the Vercel lifecycle
  }
}
