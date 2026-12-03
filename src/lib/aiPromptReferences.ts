import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import { scoreCatalogMatch, tokenOverlap } from '@/lib/aiFoodGrounding';
import { assessCatalogItemIntegrity } from '@/lib/catalogIntegrity';
import type { FoodCatalogItem } from '@/types/nutrition';

/**
 * Catalog references for the meal-analysis prompt (text part of the request only).
 *
 * Only references we are willing to stand behind are sent: the row must pass the macro integrity checks, and it
 * must be a curated row (personal product, the built-in Israeli list, Ministry of Health) or be corroborated by
 * a second row from an independent source with the same calories. Otherwise a wrong scraped row would be copied
 * by the model, and grounding (which compares the catalog with the model) would then "agree" with itself.
 */

export const PROMPT_REFERENCES_MAX = 10;
const MAX_PHRASES = 4;
const PER_PHRASE = 3;
const CORROBORATION_TOL = 0.15;

export function isPromptReferencesEnabled(): boolean {
  return process.env.AI_PROMPT_REFERENCES === '1';
}

/** "2 ביצים ופיתה עם חומוס, 150 גרם אורז" -> ["ביצים", "פיתה", "חומוס", "אורז"]-ish phrases (no quantities). */
export function splitMealPhrases(text: string): string[] {
  const cleaned = text
    .replace(/[0-9]+([.,][0-9]+)?\s*(גרם|ג'|גר'|גר|קג|ק"ג|מ"ל|מל|כפות|כפית|כף|יחידות|יחידה|פרוסות|פרוסה|כוסות|כוס)?/g, ' ')
    .replace(/[()"'״׳]/g, ' ');
  const parts = cleaned
    .split(/[,;\n+]|\sו(?=[א-ת]{2,})|\sעם\s|\sועם\s/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 2 && p.length <= 40);
  return Array.from(new Set(parts)).slice(0, MAX_PHRASES);
}

function provenance(item: FoodCatalogItem): string {
  return `${item.source || 'unknown'}:${item.sourceSiteId || ''}`;
}

function isCurated(item: FoodCatalogItem): boolean {
  return item.source === 'custom' || item.source === 'local' || item.source === 'moh' || item.sourceSiteId === 'moh_gov';
}

export function selectTrustedReferences(
  phrase: string,
  pool: FoodCatalogItem[],
  perPhrase = PER_PHRASE
): FoodCatalogItem[] {
  const scored = pool
    .map((item) => ({ item, score: scoreCatalogMatch(phrase, item) }))
    .filter((s) => s.score >= 76 && assessCatalogItemIntegrity(s.item).ok)
    .sort((a, b) => b.score - a.score);
  const out: FoodCatalogItem[] = [];
  for (const { item } of scored) {
    const ok =
      isCurated(item) ||
      scored.some(
        ({ item: o }) =>
          o.id !== item.id &&
          provenance(o) !== provenance(item) &&
          Math.abs(o.per100g.calories - item.per100g.calories) <=
            Math.max(10, CORROBORATION_TOL * Math.max(o.per100g.calories, item.per100g.calories))
      );
    if (!ok) continue;
    // Skip near-duplicates (same name) so three slots are not spent on one product.
    if (out.some((x) => x.name === item.name)) continue;
    out.push(item);
    if (out.length >= perPhrase) break;
  }
  return out;
}

export function formatReferenceLine(item: FoodCatalogItem): string {
  const p = item.per100g;
  return `${item.name}${item.brand ? ` (${item.brand})` : ''}: ${Math.round(p.calories)} קק״ל, ח׳ ${p.protein}, פ׳ ${p.carbs}, ש׳ ${p.fat} ל-100 גרם`;
}

export async function buildCatalogReferenceBlock(
  userText: string,
  deps: {
    search: (phrase: string) => Promise<FoodCatalogItem[]>;
    personal?: FoodCatalogItem[];
    blockedIds?: ReadonlySet<string>;
    timeoutMs?: number;
  }
): Promise<{ block: string; items: FoodCatalogItem[]; phrases: string[] }> {
  const phrases = splitMealPhrases(userText);
  if (phrases.length === 0) return { block: '', items: [], phrases };

  const timeoutMs = deps.timeoutMs ?? 1500;
  const withTimeout = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
    Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), timeoutMs))]);

  const perPhrase = await Promise.all(
    phrases.map(async (phrase) => {
      const sql = await withTimeout(deps.search(phrase), [] as FoodCatalogItem[]);
      const all = [...(deps.personal || []), ...ISRAELI_FOOD_CATALOG, ...sql];
      return selectTrustedReferences(
        phrase,
        deps.blockedIds ? all.filter((c) => !deps.blockedIds!.has(c.id)) : all
      );
    })
  );
  const seen = new Set<string>();
  const items: FoodCatalogItem[] = [];
  for (const group of perPhrase) {
    for (const it of group) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    }
  }
  const capped = items.slice(0, PROMPT_REFERENCES_MAX);
  if (capped.length === 0) return { block: '', items: [], phrases };

  const block =
    `ערכי ייחוס ממאגר מאומת (לעזר בלבד, לא חובה!) — חומר רקע לפריטים שהמתאמן כתב. השתמש בערכים רק אם זה בבירור אותו מאכל ואותו מצב הכנה (מבושל/יבש/מטוגן/אפוי) ואותו מותג כשצוין. ` +
    `אם הפריט שונה ממה שרואים או שהערכים נראים לך שגויים — התעלם מהם והערך לפי הידע שלך. אסור לשנות בגללם גרמים, שמות או שיטת הכנה שהמתאמן דיווח:\n` +
    capped.map((it, i) => `${i + 1}. ${formatReferenceLine(it)}`).join('\n');
  return { block, items: capped, phrases };
}

export const PERSONAL_PRODUCTS_IN_PROMPT_MAX = 35;

/**
 * Which personal products go to the model when there are more than `max`: the ones that share words with the
 * meal text first (more shared words first, list order as tie-break), then the rest in list order. Without
 * text the list order is unchanged.
 */
export function rankCustomFoodsForPrompt(
  catalog: FoodCatalogItem[],
  text: string,
  max = PERSONAL_PRODUCTS_IN_PROMPT_MAX
): FoodCatalogItem[] {
  if (catalog.length <= max && !text.trim()) return catalog.slice(0, max);
  if (!text.trim()) return catalog.slice(0, max);
  const scored = catalog.map((item, index) => ({
    item,
    index,
    overlap: tokenOverlap(text, `${item.name} ${item.brand || ''}`),
  }));
  scored.sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  return scored.slice(0, max).map((s) => s.item);
}
