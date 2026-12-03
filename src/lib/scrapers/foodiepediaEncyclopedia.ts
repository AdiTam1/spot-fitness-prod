/**
 * Foodiepedia "nutrition encyclopedia" pages: `https://foodiepedia.co.il/product/<slug>/`.
 *
 * Unlike the price pages (`/מחירים/<slug>-<barcode>/`, see foodiepediaParser.ts) these pages carry the full
 * nutrition table but NO barcode. Server-rendered Next.js HTML, values are always for the default 100 g:
 *   - JSON-LD `Product`: name, brand
 *   - chips under <h1>: size ("240 גרם"), origin country, parve/dairy/meat, "כשרות: ..."
 *   - header tiles (calories / protein / sugar / sodium) and the "ערכים תזונתיים" rows (label + value + unit)
 *   - serving buttons ("מנה קטנה 50ג'", "אריזה 500ג'") -> FoodCatalogItem.units
 *   - "רכיבים" section (ingredients)
 *
 * PURE module (no network). Same safety rules as the price parser: not part of ISRAELI_SCRAPERS,
 * runs only from the owner's local machine (scripts/scrape-foodiepedia.ts).
 */
import type { FoodCatalogItem, FoodUnit } from '@/types/nutrition';
import { decodeHtmlEntities, parseMacroNumber } from './helpers';
import { makeCatalogItem } from './israeliScrapers';
import {
  FOODIEPEDIA_SOURCE_ID,
  FOODIEPEDIA_SOURCE_NAME,
  nameOf,
  nutrientKey,
  readJsonLdProduct,
  text,
  type FoodCatalogDetails,
  type FoodiepediaParseOutcome,
  type FoodiepediaRejected,
} from './foodiepediaParser';

export type FoodiepediaCrawlMode = 'encyclopedia' | 'prices';

/** `/product/<slug>/` — exactly one path segment after `product`. */
export function foodiepediaProductSlug(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.hostname !== 'foodiepedia.co.il') return undefined;
    const m = /^\/product\/([^/]+)\/?$/.exec(decodeURIComponent(u.pathname));
    return m?.[1];
  } catch {
    return undefined;
  }
}

export const isFoodiepediaEncyclopediaUrl = (url: string): boolean => Boolean(foodiepediaProductSlug(url));

/** Stable catalog id from the URL slug (the page has no barcode). */
export function foodiepediaEncyclopediaId(slug: string): string {
  return `${FOODIEPEDIA_SOURCE_ID}-p-${slug.slice(0, 80)}`;
}

const SIZE_CHIP = /^\d[\d.,]*\s*(גרם|ג'|ג"|ק"ג|ק״ג|קג|מ"ל|מ״ל|מל|ליטר|ל')/;
const DIETARY_CHIP = /^(פרווה|חלבי|בשרי|פרוה)$/;

function readChips(html: string): string[] {
  const a = html.indexOf('<h1');
  if (a < 0) return [];
  const end = html.indexOf('</header>', a);
  const block = end < 0 ? html.slice(a, a + 4000) : html.slice(a, end);
  return [...block.matchAll(/<span[^>]*rounded-full[^>]*>([^<]+)<\/span>/g)].map((m) => text(m[1])).filter(Boolean);
}

/** Calories tile: `<div class="num ..."><span class="num">354</span></div><div ...>קלוריות</div>` */
function readCalories(html: string): number | undefined {
  const m = /<span class="num">\s*([\d.,]+)\s*<\/span>\s*<\/div>\s*<div[^>]*>(?:<span[^>]*><\/span>)?\s*קלוריות/.exec(html);
  return m ? parseMacroNumber(m[1]) : undefined;
}

/** Rows of the "ערכים תזונתיים" card: label, value, unit. */
function readNutrientRows(html: string): Array<{ label: string; value: number; unit: string }> {
  const a = html.indexOf('>ערכים תזונתיים</h2>');
  if (a < 0) return [];
  const end = html.indexOf('* האחוזים', a);
  const block = end < 0 ? html.slice(a, a + 12000) : html.slice(a, end);
  const rows: Array<{ label: string; value: number; unit: string }> = [];
  const rx =
    /<span class="font-medium">([^<]+)<\/span>\s*<span class="font-bold"><span class="num">([\d.,]+)<\/span>\s*(?:<!--\s*-->)?\s*([^<]*)<\/span>/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(block))) {
    const label = text(m[1]);
    const value = parseMacroNumber(m[2]);
    if (!label || !Number.isFinite(value)) continue;
    rows.push({ label, value, unit: text(m[3]) });
  }
  return rows;
}

function readServings(html: string): FoodUnit[] {
  const a = html.indexOf('בחרו כמות');
  if (a < 0) return [];
  const end = html.indexOf('מחושב ל', a);
  const block = end < 0 ? html.slice(a, a + 3000) : html.slice(a, end);
  const units: FoodUnit[] = [];
  for (const m of block.matchAll(/<button[^>]*>([^<]+)<\/button>/g)) {
    const t = text(m[1]);
    const mm = /^(.+?)\s*(\d+(?:\.\d+)?)\s*(?:ג'|ג"|גרם)$/.exec(t);
    if (!mm) continue;
    const grams = Number(mm[2]);
    const label = mm[1].trim();
    if (!label || label === '100' || !Number.isFinite(grams) || grams <= 0 || grams > 5000) continue;
    units.push({ label: `${label} (${grams} גרם)`, grams });
  }
  return units;
}

function readIngredients(html: string): string | undefined {
  const m = /<h2[^>]*>\s*רכיבים\s*<\/h2>\s*<p[^>]*>([\s\S]*?)<\/p>/.exec(html);
  return (m && text(m[1])) || undefined;
}

export function parseFoodiepediaEncyclopediaPage(html: string, url: string): FoodiepediaParseOutcome {
  const slug = foodiepediaProductSlug(url);
  const ld = readJsonLdProduct(html);
  const rows = readNutrientRows(html);
  if (!slug || !ld || rows.length === 0) return { kind: 'no_nutrition' };

  const name = decodeHtmlEntities(nameOf(ld.name) || text(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || ''))
    .replace(/\s+/g, ' ')
    .trim();
  const brand = nameOf(ld.brand) || undefined;
  const id = foodiepediaEncyclopediaId(slug);

  const calories = readCalories(html);
  const nutrients: Record<string, number> = {};
  if (calories !== undefined) nutrients.calories_kcal = calories;
  for (const r of rows) nutrients[nutrientKey(r.unit ? `${r.label} (${r.unit})` : r.label)] = r.value;
  const find = (...labels: string[]) => rows.find((r) => labels.includes(r.label))?.value;
  const protein = find('חלבון', 'חלבונים');
  const carbs = find('פחמימות');
  const fat = find('שומן', 'שומנים');

  const chips = readChips(html);
  const sizeText = chips.find((c) => SIZE_CHIP.test(c));
  const dietary = chips.find((c) => DIETARY_CHIP.test(c));
  const kosherChip = chips.find((c) => c.startsWith('כשרות'))?.replace(/^כשרות:?\s*/, '');
  const originCountry = chips.find((c) => c !== sizeText && c !== dietary && !c.startsWith('כשרות'));
  const isVolume = Boolean(sizeText && /(מ"ל|מ״ל|מל|ליטר|ל')/.test(sizeText));
  const sizeGrams = sizeText && !isVolume ? Number(/^(\d[\d.,]*)/.exec(sizeText)?.[1].replace(',', '.')) * (/ק"ג|ק״ג|קג/.test(sizeText) ? 1000 : 1) : undefined;

  const details: FoodCatalogDetails = {
    catalogId: id,
    sourceSiteId: FOODIEPEDIA_SOURCE_ID,
    sourceUrl: url,
    ...(brand ? { brand } : {}),
    ...(originCountry ? { originCountry } : {}),
    ...([dietary, kosherChip].filter(Boolean).length ? { kosher: [dietary, kosherChip].filter(Boolean).join(' · ') } : {}),
    ...(sizeText ? { sizeText } : {}),
    ...(sizeGrams && Number.isFinite(sizeGrams) ? { sizeGrams } : {}),
    categoryPath: [],
    ...(readIngredients(html) ? { ingredients: readIngredients(html) } : {}),
    allergensContain: [],
    allergensMayContain: [],
    nutrients,
  };

  const reject = (reason: FoodiepediaRejected['reason']): FoodiepediaRejected => ({
    kind: 'invalid',
    reason,
    id,
    name,
    ...(brand ? { brand } : {}),
    sourceUrl: url,
    extractedMacros: { calories, protein, carbs, fat },
    rawNutritionRows: [
      ...(calories !== undefined ? [{ label: 'קלוריות', valueText: String(calories) }] : []),
      ...rows.map((r) => ({ label: r.label, valueText: `${r.value}${r.unit ? ` ${r.unit}` : ''}` })),
    ],
    details,
  });

  // Values must be for 100 g (slider default). Anything else (ml, other base) goes to manual review.
  const per100 = /מחושב ל-?\s*100\s*גרם/.test(text(html)) && /בחרו כמות[\s\S]{0,600}?value="100"/.test(html);
  if (!per100) return reject('not_per_100g');
  if (calories === undefined || protein === undefined || carbs === undefined || fat === undefined) {
    return reject('missing_macro_labels');
  }

  if (name.length < 2) return reject('invalid_name');
  const units = readServings(html);
  const item: FoodCatalogItem | null = makeCatalogItem({
    idSuffix: `p-${slug.slice(0, 80)}`,
    name,
    brand,
    category: 'פודיפדיה — ערכים תזונתיים',
    per100g: { calories, protein, carbs, fat },
    ...(units.length ? { units } : {}),
    sourceSiteId: FOODIEPEDIA_SOURCE_ID,
    sourceSiteName: FOODIEPEDIA_SOURCE_NAME,
    sourceUrl: url,
    allowAllZero: true, // real zero-calorie products (tea infusions, baking powder, spices): the table was read explicitly
  });
  if (!item) return reject('invalid_macro_values');
  // Keep the id derived from the slug even if makeCatalogItem changes its format.
  return { kind: 'item', item: { ...item, id }, details };
}

