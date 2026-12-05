/**
 * Foodiepedia (foodiepedia.co.il) product-page parser.
 *
 * Foodiepedia is primarily a supermarket PRICE comparison site; only part of its
 * product pages carry a "ערכים תזונתיים" block. Pages are server-rendered Next.js HTML:
 *   - JSON-LD `Product` block: name, gtin13, brand, manufacturer, category
 *   - `<section aria-labelledby="nut-h">`: per-100g tiles (calories / protein / carbs / sugar / fat / sodium)
 *
 * This module is PURE (no network). It is intentionally NOT part of `ISRAELI_SCRAPERS`:
 * the site sits behind a firewall, the owner agreed to a low-rate local pull only, so it must
 * never be reachable from the Vercel cron, live search or health checks.
 * See `scripts/scrape-foodiepedia.ts`.
 */
import type { FoodCatalogItem } from '@/types/nutrition';
import { decodeHtmlEntities, extractPackageGramsFromText, parseMacroNumber, stripHtmlTags } from './helpers';
import { makeCatalogItem } from './israeliScrapers';

export const FOODIEPEDIA_SOURCE_ID = 'foodiepedia' as const;
export const FOODIEPEDIA_SOURCE_NAME = 'פודיפדיה';
export const FOODIEPEDIA_ORIGIN = 'https://foodiepedia.co.il';
export const FOODIEPEDIA_SITEMAP_URL = `${FOODIEPEDIA_ORIGIN}/sitemap.xml`;

/** `/מחירים/<slug>-<8..14 digit barcode>/` — product pages only (not /יצרן/, /רשת/, /קטגוריה/ ...). */
const PRODUCT_PATH_RX = /^\/מחירים\/[^/]+-(\d{8,14})\/?$/;

export function foodiepediaBarcodeFromUrl(url: string): string | undefined {
  try {
    const path = decodeURIComponent(new URL(url).pathname);
    return PRODUCT_PATH_RX.exec(path)?.[1];
  } catch {
    return undefined;
  }
}

export function isFoodiepediaProductUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname !== 'foodiepedia.co.il') return false;
  } catch {
    return false;
  }
  return Boolean(foodiepediaBarcodeFromUrl(url));
}

export function readJsonLdProduct(html: string): Record<string, unknown> | null {
  const rx = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(html))) {
    try {
      const data = JSON.parse(m[1]);
      const list = Array.isArray(data) ? data : [data];
      for (const d of list) {
        if (d && typeof d === 'object' && (d as { '@type'?: unknown })['@type'] === 'Product') {
          return d as Record<string, unknown>;
        }
      }
    } catch {
      /* ignore a malformed block, try the next one */
    }
  }
  return null;
}

const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export const stripBidi = (v: string) => v.replace(BIDI_MARKS, '');

export function nameOf(v: unknown): string {
  if (typeof v === 'string') return stripBidi(v).trim();
  if (v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string') {
    return stripBidi(String((v as { name: string }).name)).trim();
  }
  return '';
}

function extractNutritionSection(html: string): string | null {
  const start = html.indexOf('aria-labelledby="nut-h"');
  if (start < 0) return null;
  const end = html.indexOf('</section>', start);
  return end < 0 ? null : html.slice(start, end);
}

/** Tile = `<div class="num ...">374</div><div class="...">קלוריות</div>` */
function readNutritionTiles(rawSection: string): Map<string, number> {
  const out = new Map<string, number>();
  // The server HTML splits a label like "חלבון (גרם)" with a React comment (`חלבון<!-- --> (גרם)`) or an inline
  // tag; the browser hides this after hydration, which is why pages saved from a browser looked fine.
  const section = rawSection.replace(/<!--[\s\S]*?-->/g, '');
  const rx = /<div[^>]*class="[^"]*\bnum\b[^"]*"[^>]*>([^<]*)<\/div>\s*<div[^>]*>((?:(?!<div)[\s\S])*?)<\/div>/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(section))) {
    const label = decodeHtmlEntities(m[2].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    const raw = decodeHtmlEntities(m[1]).trim();
    if (!label || !/\d/.test(raw)) continue;
    out.set(label, parseMacroNumber(raw));
  }
  return out;
}

function pick(tiles: Map<string, number>, prefix: string): number | undefined {
  for (const [label, val] of tiles) {
    if (label.startsWith(prefix)) return val;
  }
  return undefined;
}


/**
 * Everything on the page that is not one of the 4 macros kept in `food_catalog_items`.
 * Stored 1:1 in `food_catalog_details` (see migration 20261203_food_catalog_details.sql) so the hot
 * search table stays narrow. Nothing is dropped: unknown nutrient labels are kept under their Hebrew name.
 */
export interface FoodCatalogDetails {
  catalogId: string;
  sourceSiteId: typeof FOODIEPEDIA_SOURCE_ID;
  sourceUrl: string;
  barcode?: string;
  brand?: string;
  manufacturer?: string;
  originCountry?: string;
  kosher?: string;
  storage?: string;
  sizeText?: string;
  sizeGrams?: number;
  categoryPath: string[];
  ingredients?: string;
  allergensContain: string[];
  allergensMayContain: string[];
  /** Every per-100g nutrient tile, keyed `<name>_<unit>` e.g. sugar_g, sodium_mg, calories_kcal. */
  nutrients: Record<string, number>;
}

const NUTRIENT_SLUGS: Array<[string, string]> = [
  ['קלוריות', 'calories'],
  ['אנרגיה', 'calories'],
  ['חלבון', 'protein'],
  ['חלבונים', 'protein'],
  ['פחמימות', 'carbs'],
  ['מתוכן סוכר', 'sugar'],
  ['סוכר', 'sugar'],
  ['שומן רווי', 'saturated_fat'],
  ['מתוכם רווי', 'saturated_fat'],
  ['מתוכם טראנס', 'trans_fat'],
  ['שומן טראנס', 'trans_fat'],
  ['שומן', 'fat'],
  ['שומנים', 'fat'],
  ['כולסטרול', 'cholesterol'],
  ['סיבים', 'fiber'],
  ['נתרן', 'sodium'],
  ['סידן', 'calcium'],
  ['ברזל', 'iron'],
  ['אשלגן', 'potassium'],
];

/** "נתרן (מ״ג)" -> "sodium_mg"; unknown names keep the Hebrew label so no value is lost. */
export function nutrientKey(label: string): string {
  const clean = label.replace(/\s+/g, ' ').trim();
  const unitRaw = clean.match(/\(([^)]*)\)\s*$/)?.[1]?.replace(/["״”'׳]/g, '').trim() ?? '';
  const name = clean.replace(/\s*\([^)]*\)\s*$/, '').trim();
  let unit = unitRaw === 'גרם' || unitRaw === 'ג' ? 'g' : unitRaw === 'מג' ? 'mg' : unitRaw === 'מקג' ? 'mcg' : unitRaw;
  const slug = NUTRIENT_SLUGS.find(([he]) => name === he || name.startsWith(he))?.[1];
  if (slug === 'calories') unit = 'kcal';
  return `${slug ?? name}${unit ? `_${unit}` : ''}`;
}

function sliceBetween(html: string, startMarker: string, endMarker: string): string {
  const a = html.indexOf(startMarker);
  if (a < 0) return '';
  const b = html.indexOf(endMarker, a + startMarker.length);
  return b < 0 ? html.slice(a) : html.slice(a, b);
}

/** HTML following `<h3 ...>title</h3>` up to the next `<h3`. */
function h3Block(sectionHtml: string, title: string): string {
  const rx = new RegExp(`<h3[^>]*>\\s*${title}\\s*</h3>`);
  const m = rx.exec(sectionHtml);
  if (!m) return '';
  const rest = sectionHtml.slice(m.index + m[0].length);
  const next = rest.search(/<h3[\s>]/);
  return next < 0 ? rest : rest.slice(0, next);
}

export const text = (html: string) => stripBidi(decodeHtmlEntities(stripHtmlTags(html))).replace(/\s+/g, ' ').trim();
const spans = (html: string) =>
  [...html.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map((m) => text(m[1])).filter(Boolean);

function readFacts(html: string): Map<string, string> {
  const block = sliceBetween(html, 'aria-labelledby="facts-h"', '</section>');
  const out = new Map<string, string>();
  for (const m of block.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) {
    out.set(text(m[1]), text(m[2]));
  }
  return out;
}

function readDetails(
  html: string,
  p: { catalogId: string; url: string; barcode?: string; ld: Record<string, unknown>; nutrients: Record<string, number> }
): FoodCatalogDetails {
  const label = sliceBetween(html, 'aria-labelledby="label-h"', '</section>');
  const facts = readFacts(html);
  const sizeText = facts.get('גודל') || undefined;
  const para = (title: string) => text(h3Block(label, title).match(/<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? '') || undefined;
  const category = (facts.get('קטגוריה') || nameOf(p.ld.category) || '')
    .split(/\s*[›>]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    catalogId: p.catalogId,
    sourceSiteId: FOODIEPEDIA_SOURCE_ID,
    sourceUrl: p.url,
    ...(p.barcode ? { barcode: p.barcode } : {}),
    brand: nameOf(p.ld.brand) || facts.get('מותג') || undefined,
    manufacturer: nameOf(p.ld.manufacturer) || facts.get('יצרן') || undefined,
    originCountry: facts.get('ארץ ייצור') || undefined,
    kosher: para('כשרות'),
    storage: para('אחסון'),
    sizeText,
    sizeGrams: sizeText && /(גרם|ג'|ג"|ק"ג|ק״ג|קג)/.test(sizeText) && !/(מ"ל|מ״ל|מל|ליטר)/.test(sizeText)
      ? (extractPackageGramsFromText(sizeText) ?? undefined)
      : undefined,
    categoryPath: category,
    ingredients: para('רכיבים'),
    allergensContain: spans(h3Block(label, 'מכיל')),
    allergensMayContain: spans(h3Block(label, 'עלול להכיל')),
    nutrients: p.nutrients,
  };
}

/** A page that has a nutrition block we cannot trust as per-100g macros; kept for manual admin review. */
export interface FoodiepediaRejected {
  kind: 'invalid';
  reason: 'not_per_100g' | 'missing_macro_labels' | 'invalid_macro_values' | 'invalid_name';
  /** Catalog id this product would get if approved (`foodiepedia-<barcode>`). */
  id: string;
  name: string;
  barcode?: string;
  brand?: string;
  sourceUrl: string;
  /** Macros found on the page (any may be undefined), exactly as scraped. */
  extractedMacros: { calories?: number; protein?: number; carbs?: number; fat?: number };
  /** Every nutrition tile as shown on the page, for the reviewer. */
  rawNutritionRows: Array<{ label: string; valueText: string }>;
  details: FoodCatalogDetails;
}

/**
 * The page lists calories only (no protein / carbs / fat) — typical for imported products.
 * Nothing an admin could approve, so it is NOT queued for review; only barcode + name + brand + size are
 * kept (barcode_identities), the rest of the page is still saved in `details`.
 */
export interface FoodiepediaPartial {
  kind: 'partial';
  id: string;
  name: string;
  barcode?: string;
  brand?: string;
  sizeText?: string;
  sourceUrl: string;
  extractedMacros: { calories?: number; protein?: number; carbs?: number; fat?: number };
  details: FoodCatalogDetails;
}

export type FoodiepediaParseOutcome =
  | { kind: 'item'; item: FoodCatalogItem; details: FoodCatalogDetails }
  /** Valid product page without a nutrition block (price-only product, category page, ...). */
  | { kind: 'no_nutrition' }
  /** Nutrition block exists but is not usable as per-100g macros (wrong basis, impossible values). */
  | FoodiepediaRejected
  | FoodiepediaPartial;

export function parseFoodiepediaProduct(html: string, url: string): FoodiepediaParseOutcome {
  const ld = readJsonLdProduct(html);
  const section = extractNutritionSection(html);
  if (!ld || !section) return { kind: 'no_nutrition' };

  const name = decodeHtmlEntities(nameOf(ld.name) || stripHtmlTags(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || ''))
    .replace(/\s+/g, ' ')
    .trim();
  const barcode =
    (typeof ld.gtin13 === 'string' && /^\d{8,14}$/.test(ld.gtin13) ? ld.gtin13 : undefined) ||
    foodiepediaBarcodeFromUrl(url);

  const tiles = readNutritionTiles(section);
  const calories = pick(tiles, 'קלוריות');
  const protein = pick(tiles, 'חלבון');
  const carbs = pick(tiles, 'פחמימות');
  const fat = pick(tiles, 'שומן');
  const nutrients: Record<string, number> = {};
  for (const [label, val] of tiles) nutrients[nutrientKey(label)] = val;
  const id = `${FOODIEPEDIA_SOURCE_ID}-${barcode || name.slice(0, 42)}`;

  const reject = (reason: FoodiepediaRejected['reason']): FoodiepediaRejected => ({
    kind: 'invalid',
    reason,
    id,
    name,
    ...(barcode ? { barcode } : {}),
    ...(nameOf(ld.brand) ? { brand: nameOf(ld.brand) } : {}),
    sourceUrl: url,
    extractedMacros: { calories, protein, carbs, fat },
    rawNutritionRows: [...tiles].map(([label, val]) => ({ label, valueText: String(val) })),
    details: readDetails(html, { catalogId: id, url, barcode, ld, nutrients }),
  });

  // The block must be explicitly "per 100 g"; anything else (per serving) would corrupt the catalog.
  const basis = decodeHtmlEntities(stripHtmlTags(section));
  if (!/ל-?\s*100\s*גרם/.test(basis)) return reject('not_per_100g');
  if (protein === undefined && carbs === undefined && fat === undefined) {
    const r = reject('missing_macro_labels');
    return {
      kind: 'partial',
      id: r.id,
      name: r.name,
      ...(r.barcode ? { barcode: r.barcode } : {}),
      ...(r.brand ? { brand: r.brand } : {}),
      ...(r.details.sizeText ? { sizeText: r.details.sizeText } : {}),
      sourceUrl: url,
      extractedMacros: r.extractedMacros,
      details: r.details,
    };
  }
  if (calories === undefined || protein === undefined || carbs === undefined || fat === undefined) {
    return reject('missing_macro_labels');
  }

  const category = nameOf(ld.category).split('>')[0].trim() || 'מאגר ישראלי';
  const item = makeCatalogItem({
    idSuffix: barcode || name.slice(0, 42),
    name,
    brand: nameOf(ld.brand) || undefined,
    category,
    barcode,
    per100g: { calories, protein, carbs, fat },
    sourceSiteId: FOODIEPEDIA_SOURCE_ID,
    sourceSiteName: FOODIEPEDIA_SOURCE_NAME,
    sourceUrl: url,
  });
  // makeCatalogItem returns null on impossible macros (e.g. >100 g carbs per 100 g, kcal > 950)
  if (!item) return reject('invalid_macro_values');
  return {
    kind: 'item',
    item,
    details: readDetails(html, { catalogId: item.id, url, barcode, ld, nutrients }),
  };
}
