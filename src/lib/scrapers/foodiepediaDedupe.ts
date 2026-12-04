/**
 * Merge Foodiepedia duplicates BEFORE they reach the database.
 *
 * The same product can come from two pages: `/product/<slug>/` (full nutrition table, NO barcode, short name,
 * id `foodiepedia-p-<slug>`) and `/מחירים/<name>-<barcode>/` (barcode, long name with size, id `foodiepedia-<barcode>`).
 * When a price-page product is clearly the same as exactly one /product/ product, the barcode is attached to the
 * existing /product/ row and no second row is created.
 *
 * Deliberately conservative (a wrong merge would show wrong nutrition): same brand, same name once the brand and the
 * size are removed, and macros within a small tolerance; and the match must be 1:1. Anything ambiguous stays separate.
 * Only Foodiepedia rows are touched: rows of other sources are never modified by this importer.
 */
import type { FoodCatalogItem } from '@/types/nutrition';
import { mergeUniqueUnits, normalizeFoodKey } from './helpers';
import type { FoodiepediaLine } from './foodiepediaImport';

const SIZE_TOKEN = /\d+(?:[.,]\d+)?\s*(?:גרם|גר|ג'|ג"|ק"ג|ק״ג|קג|קילו|מ"ל|מ״ל|מל|ליטר|ל'|יחידות|יחידה|יח')(?=[\s,.)\-]|$)/g;

/** Name without brand words and without size tokens ("פסטה פוסילי מוטלו 500 גרם", brand מוטלו -> "פסטה פוסילי"). */
export function foodiepediaCoreName(name: string, brand?: string): string {
  const brandWords = new Set(normalizeFoodKey(brand || '').split(' ').filter(Boolean));
  return normalizeFoodKey(String(name || '').replace(SIZE_TOKEN, ' '))
    .split(' ')
    .filter((w) => w && !brandWords.has(w))
    .join(' ');
}

const near = (a: number, b: number, abs: number, rel: number) => Math.abs(a - b) <= Math.max(abs, rel * Math.max(a, b));

export function isSameFoodiepediaProduct(a: FoodCatalogItem, b: FoodCatalogItem): boolean {
  const brandA = normalizeFoodKey(a.brand || '');
  const brandB = normalizeFoodKey(b.brand || '');
  if (!brandA || brandA !== brandB) return false;
  const coreA = foodiepediaCoreName(a.name, a.brand);
  const coreB = foodiepediaCoreName(b.name, b.brand);
  if (coreA.length < 3 || coreA !== coreB) return false;
  return (
    near(a.per100g.calories, b.per100g.calories, 5, 0.03) &&
    near(a.per100g.protein, b.per100g.protein, 0.6, 0.08) &&
    near(a.per100g.carbs, b.per100g.carbs, 0.6, 0.08) &&
    near(a.per100g.fat, b.per100g.fat, 0.6, 0.08)
  );
}

export interface MergeRecord {
  keptId: string;
  droppedId: string;
  barcode: string;
  /** The two lines exactly as they were BEFORE the merge (needed to undo it). */
  kept: FoodiepediaLine;
  dropped: FoodiepediaLine;
}

export interface DedupeResult {
  lines: FoodiepediaLine[];
  merged: MergeRecord[];
  /** Price-page products that matched several candidates (or a candidate matched by several): left as separate rows. */
  ambiguous: number;
}

const isEncyclopedia = (l: FoodiepediaLine) => !l.item.barcode && l.item.id.startsWith('foodiepedia-p-');
const isPriced = (l: FoodiepediaLine) => Boolean(l.item.barcode) && !l.item.id.startsWith('foodiepedia-p-');

/** `skipPairs`: '<keptId>|<droppedId>' pairs an admin undid; they are never merged again. */
export function mergeBarcodeDuplicates(lines: FoodiepediaLine[], skipPairs: ReadonlySet<string> = new Set()): DedupeResult {
  const encyclopedia = lines.filter(isEncyclopedia);
  const priced = lines.filter(isPriced);

  const byKey = new Map<string, FoodiepediaLine[]>();
  for (const e of encyclopedia) {
    const k = `${normalizeFoodKey(e.item.brand || '')}|${foodiepediaCoreName(e.item.name, e.item.brand)}`;
    byKey.set(k, [...(byKey.get(k) ?? []), e]);
  }

  const candidatesOf = new Map<FoodiepediaLine, FoodiepediaLine[]>();
  const claimedBy = new Map<FoodiepediaLine, number>();
  for (const n of priced) {
    const k = `${normalizeFoodKey(n.item.brand || '')}|${foodiepediaCoreName(n.item.name, n.item.brand)}`;
    const c = (byKey.get(k) ?? []).filter((e) => !skipPairs.has(`${e.item.id}|${n.item.id}`) && isSameFoodiepediaProduct(e.item, n.item));
    if (c.length === 0) continue;
    candidatesOf.set(n, c);
    for (const e of c) claimedBy.set(e, (claimedBy.get(e) ?? 0) + 1);
  }

  const merged: DedupeResult['merged'] = [];
  const replaced = new Map<FoodiepediaLine, FoodiepediaLine>();
  const dropped = new Set<FoodiepediaLine>();
  let ambiguous = 0;
  for (const [n, c] of candidatesOf) {
    if (c.length !== 1 || claimedBy.get(c[0]) !== 1) {
      ambiguous++;
      continue;
    }
    const e = c[0];
    const item: FoodCatalogItem = {
      ...e.item,
      barcode: n.item.barcode,
      units: mergeUniqueUnits(e.item.units, n.item.units),
      ...((e.item.sourceImageUrl || n.item.sourceImageUrl) ? { sourceImageUrl: e.item.sourceImageUrl || n.item.sourceImageUrl } : {}),
    };
    // The /product/ page stays the row's source; the price page only adds what it knows. sourceUrl is left out
    // so the stored one is kept (the RPC never erases an absent field).
    const { sourceUrl: _drop, ...priceDetails } = n.details;
    void _drop;
    const details = {
      ...priceDetails,
      ...Object.fromEntries(Object.entries(e.details).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))),
      catalogId: e.item.id,
      barcode: n.item.barcode,
      nutrients: { ...n.details.nutrients, ...e.details.nutrients },
    } as FoodiepediaLine['details'];
    replaced.set(e, { item, details });
    dropped.add(n);
    merged.push({ keptId: e.item.id, droppedId: n.item.id, barcode: n.item.barcode as string, kept: e, dropped: n });
  }

  return {
    lines: lines.filter((l) => !dropped.has(l)).map((l) => replaced.get(l) ?? l),
    merged,
    ambiguous,
  };
}
