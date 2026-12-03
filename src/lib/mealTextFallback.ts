import { ISRAELI_FOOD_CATALOG, calculateMacrosForGrams } from '@/data/israeliFoodCatalog';
import { inspectBeverageOrWaterGuard } from '@/lib/aiFoodGrounding';
import { assessCatalogItemIntegrity } from '@/lib/catalogIntegrity';
import type { FoodCatalogItem, LoggedFoodItem, TraineeCustomUnit } from '@/types/nutrition';

/**
 * Built-in Hebrew meal text parser: the fallback when Gemini is unavailable. Recognises quantities and foods in
 * free text ("2 ביצים, כף טחינה, פסטה") from a keyword map and the catalog.
 *
 * Matching is by WHOLE WORD (one Hebrew prefix letter and the plural endings ים/ות allowed), never by substring:
 * `דג` must not match `דגנים`, `חלב` must not match `חלבה`, `פרו` must not match `פרוסת`. A bare ו is split off as
 * "and" only when what follows is a known food, so words that start with ו (`וניל`) stay intact.
 */

const PREFIXES = new Set(['ב', 'ה', 'ו', 'כ', 'ל', 'מ', 'ש']);

/** Lower-cases, drops geresh/quotes (קוטג׳ == קוטג') and splits into letter/digit tokens. */
export function tokenizeMealText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[׳'’"״`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** `word` is `kw`, optionally with one prefix letter and/or a plural ending. */
export function matchesKeywordWord(word: string, kw: string): boolean {
  if (word === kw) return true;
  const bases = [word];
  if (word.length > 1 && PREFIXES.has(word[0])) bases.push(word.slice(1));
  for (const base of bases) {
    if (base === kw) return true;
    if (kw.length >= 2 && (base === `${kw}ים` || base === `${kw}ות`)) return true;
  }
  return false;
}

/** All tokens of `phrase` occur consecutively in `tokens` (each by whole-word match). */
export function containsKeywordPhrase(tokens: string[], phrase: string): boolean {
  const kws = tokenizeMealText(phrase);
  if (kws.length === 0) return false;
  for (let i = 0; i + kws.length <= tokens.length; i++) {
    if (kws.every((kw, j) => matchesKeywordWord(tokens[i + j], kw))) return true;
  }
  return false;
}

interface KeywordEntry {
  keywords: string[];
  catalogId: string;
  defaultUnitIdx: number;
}

const KEYWORD_MAP: KeywordEntry[] = [
    { keywords: ['פסטה', 'מקרוני', 'פנה', 'ריגטוני', 'ספגטי', 'פוזילי', 'פטוציני', 'אטריות', 'פתיתים', 'קוסקוס'], catalogId: 'pasta-cooked', defaultUnitIdx: 0 },
    { keywords: ['קרמבו'], catalogId: 'krembo-strauss', defaultUnitIdx: 0 },
    { keywords: ['קוטג׳ 3', "קוטג' 3"], catalogId: 'cottage-tnuva-3', defaultUnitIdx: 1 },
    { keywords: ['קוטג', 'קוטג׳', "קוטג'"], catalogId: 'cottage-tnuva-5', defaultUnitIdx: 1 },
    { keywords: ['גבינה לבנה'], catalogId: 'white-cheese-tnuva-5', defaultUnitIdx: 0 },
    { keywords: ['שניצל'], catalogId: 'schnitzel-homemade', defaultUnitIdx: 0 },
    { keywords: ['חזה עוף', 'עוף', 'פרגית'], catalogId: 'chicken-breast-grilled', defaultUnitIdx: 0 },
    { keywords: ['אורז'], catalogId: 'basmati-rice-cooked', defaultUnitIdx: 0 },
    { keywords: ['ביצים', 'ביצה', 'חביתה', 'מקושקשת'], catalogId: 'egg-whole', defaultUnitIdx: 0 },
    { keywords: ['טחינה גולמית'], catalogId: 'raw-tahini', defaultUnitIdx: 0 },
    { keywords: ['טחינה'], catalogId: 'prepared-tahini', defaultUnitIdx: 0 },
    { keywords: ['לחם קל'], catalogId: 'light-bread', defaultUnitIdx: 1 },
    { keywords: ['לחם', 'כוסמין', 'פרוסות', 'פרוסה', 'טוסט'], catalogId: 'spelt-bread-sliced', defaultUnitIdx: 0 },
    { keywords: ['במבה'], catalogId: 'bamba-osem', defaultUnitIdx: 0 },
    { keywords: ['מילקי'], catalogId: 'milky-strauss', defaultUnitIdx: 0 },
    { keywords: ['דנונה', 'יוגורט', 'פרו', 'pro'], catalogId: 'danone-pro-20', defaultUnitIdx: 0 },
    { keywords: ['משקה חלבון', 'go'], catalogId: 'go-protein-milkshake', defaultUnitIdx: 0 },
    { keywords: ['טונה בשמן'], catalogId: 'tuna-in-oil', defaultUnitIdx: 0 },
    { keywords: ['טונה'], catalogId: 'tuna-in-water', defaultUnitIdx: 0 },
    { keywords: ['שיבולת שועל', 'קוואקר', 'דייסה'], catalogId: 'oats-quaker', defaultUnitIdx: 1 },
    { keywords: ['סלמון', 'דג'], catalogId: 'salmon-fillet-baked', defaultUnitIdx: 0 },
    { keywords: ['שמן זית', 'שמן'], catalogId: 'olive-oil', defaultUnitIdx: 1 },
    { keywords: ['אבוקדו'], catalogId: 'avocado-fresh', defaultUnitIdx: 1 },
    { keywords: ['בטטה'], catalogId: 'sweet-potato-baked', defaultUnitIdx: 0 },
    { keywords: ['גבינה צהובה 28', 'עמק 28'], catalogId: 'emek-cheese-28', defaultUnitIdx: 0 },
    { keywords: ['גבינה צהובה', 'עמק'], catalogId: 'emek-cheese-9', defaultUnitIdx: 0 },
    { keywords: ['שוקולד מריר'], catalogId: 'dark-chocolate-70', defaultUnitIdx: 0 },
    { keywords: ['שוקולד'], catalogId: 'chocolate-para-milk', defaultUnitIdx: 0 },
    { keywords: ['עוגייה', 'עוגיות'], catalogId: 'chocolate-chip-cookie', defaultUnitIdx: 0 },
    { keywords: ['סקופ', 'אבקת חלבון', 'שייק חלבון', 'חלבון'], catalogId: 'whey-protein-scoop', defaultUnitIdx: 0 },
    { keywords: ['בננה'], catalogId: 'banana-fresh', defaultUnitIdx: 0 },
    { keywords: ['תפוח'], catalogId: 'apple-fresh', defaultUnitIdx: 0 },
    { keywords: ['שקדים', 'אגוזים'], catalogId: 'almonds-natural', defaultUnitIdx: 0 },
    { keywords: ['סלט', 'ירקות'], catalogId: 'israeli-salad', defaultUnitIdx: 0 },
    { keywords: ['בקר', 'סטייק', 'סינטה'], catalogId: 'Beef-lean-steak', defaultUnitIdx: 0 },
    { keywords: ['יין אדום יבש'], catalogId: 'red-wine-dry', defaultUnitIdx: 0 },
    { keywords: ['יין לבן'], catalogId: 'white-wine', defaultUnitIdx: 0 },
    { keywords: ['יין חצי יבש', 'יין אדום', 'יין'], catalogId: 'red-wine-semi-dry', defaultUnitIdx: 0 },
    { keywords: ['בירה'], catalogId: 'beer-lager', defaultUnitIdx: 0 },
    { keywords: ['חלב'], catalogId: 'milk-tnuva-3', defaultUnitIdx: 0 },
  ];

function entryForSegment(seg: string): KeywordEntry | undefined {
  const tokens = tokenizeMealText(seg);
  return KEYWORD_MAP.find((entry) => entry.keywords.some((kw) => containsKeywordPhrase(tokens, kw)));
}

/** "a ו b" -> two segments only if b is a known food; otherwise the ו belongs to the word (וניל, ויטמין). */
function splitAnd(part: string): string[] {
  const pieces = part.split(/\s+ו(?=\S)/g);
  const out: string[] = [];
  pieces.forEach((piece, i) => {
    if (i === 0) {
      out.push(piece);
      return;
    }
    if (entryForSegment(piece)) out.push(piece);
    else out[out.length - 1] = `${out[out.length - 1]} ו${piece}`;
  });
  return out;
}

export function smartHebrewMealParser(
  text: string,
  sourceType: 'ai-photo' | 'ai-text',
  customUnits?: TraineeCustomUnit[],
  catalogPool: FoodCatalogItem[] = ISRAELI_FOOD_CATALOG
): LoggedFoodItem[] {
  const normalized = text.trim();
  if (!normalized) return [];

  const matchedItems: LoggedFoodItem[] = [];

  const segments = normalized
    .split(/[,+\n]/g)
    .flatMap(splitAnd)
    .map((s) => s.trim())
    .filter(Boolean);

  const usedCatalogIds = new Set<string>();

  for (const seg of segments.length > 0 ? segments : [normalized]) {
    const segLower = seg.toLowerCase();
    let matchedCatalogId: string | undefined = entryForSegment(seg)?.catalogId;

    // Generic fallback: every word of the (quantity-stripped) segment must match a word of a catalog name.
    // Beverage guard keeps plain water/tea from matching a caloric row.
    if (!matchedCatalogId) {
      const segGuard = inspectBeverageOrWaterGuard(segLower);
      const cleanedWord = segLower
        .replace(/\d+(?:\.\d+)?/g, '')
        .replace(/(?:גרם|ק"ג|מ"ל|מ׳ל|מ״ל|מל|יחידות|יחידה|כוסות|כוס|כפות|כף|פרוסות|פרוסה|גביע|חצי|ml)/gi, '')
        .trim();
      if (cleanedWord.length >= 3 && segGuard.kind === 'none') {
        const qTokens = tokenizeMealText(cleanedWord);
        const directMatch =
          qTokens.length > 0
            ? catalogPool.find((c) => {
                if (c.source !== 'custom' && !assessCatalogItemIntegrity(c).ok) return false;
                const nameTokens = tokenizeMealText(c.name);
                return qTokens.every((q) => nameTokens.some((n) => matchesKeywordWord(n, q) || matchesKeywordWord(q, n)));
              })
            : undefined;
        matchedCatalogId = directMatch?.id;
      }
    }

    if (!matchedCatalogId) continue;
    if (usedCatalogIds.has(`${matchedCatalogId}-${seg}`)) continue;
    const catalogItem = catalogPool.find((c) => c.id === matchedCatalogId);
    if (!catalogItem) continue;
    // A row with impossible / inconsistent macros is not used for a fallback meal either.
    if (catalogItem.source !== 'custom' && !assessCatalogItemIntegrity(catalogItem).ok) continue;

    usedCatalogIds.add(`${matchedCatalogId}-${seg}`);

    // בדיקה אם צוין משקל/נפח מפורש בגרמים או במ"ל (למשל "200 גרם יין" / "200 מ״ל חלב")
    const gramsOrMlMatch = seg.match(/(\d+)\s*(?:(גרם|ג'|ג׳|gr|g)|(מ"ל|מ׳ל|מ״ל|מל|ml))/i);
    if (gramsOrMlMatch) {
      const rawAmount = Number(gramsOrMlMatch[1]);
      const isMl = Boolean(gramsOrMlMatch[3]);
      // שמן בצפיפות ~0.92g/ml אם הוזן במ"ל; נוזלים מימיים/יין/בירה/חלב קרובים ל-1g/ml
      const explicitGrams =
        isMl && catalogItem.id === 'olive-oil'
          ? Math.max(1, Math.round(rawAmount * 0.92))
          : rawAmount;
      matchedItems.push({
        id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: catalogItem.name,
        unitLabel: isMl ? `${rawAmount} מ"ל (${explicitGrams} גרם)` : `${explicitGrams} גרם`,
        quantity: 1,
        grams: explicitGrams,
        macros: calculateMacrosForGrams(catalogItem.per100g, explicitGrams),
        source: sourceType,
      });
      continue;
    }

    // בדיקה אם צוין מספר יחידות
    let multiplier = 1;
    const numMatch = seg.match(/(?:^|\s)(\d+(?:\.\d+)?)\s+/);
    if (numMatch) {
      multiplier = Number(numMatch[1]);
    } else if (seg.includes('שתי ') || seg.includes('שני ') || seg.includes('פעמיים')) {
      multiplier = 2;
    } else if (seg.includes('שלוש ') || seg.includes('שלושה ')) {
      multiplier = 3;
    } else if (seg.includes('חצי ')) {
      multiplier = 0.5;
    }

    const baseUnit = catalogItem.units[0];
    const matchedCustomUnit = (customUnits || []).find(
      (u) =>
        (u.unitName && segLower.includes(u.unitName.toLowerCase())) ||
        (u.foodNameKeyword &&
          segLower.includes(u.foodNameKeyword.toLowerCase()) &&
          (!u.unitName || segLower.includes('צלחת') || segLower.includes('קערה') || segLower.includes('קופס')))
    );
    const unitGrams = matchedCustomUnit ? matchedCustomUnit.grams : baseUnit.grams;
    const unitNameLabel = matchedCustomUnit ? matchedCustomUnit.unitName : baseUnit.label;
    const totalGrams = Math.round(unitGrams * multiplier);

    matchedItems.push({
      id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: catalogItem.name,
      unitLabel:
        multiplier === 1
          ? unitNameLabel.includes('גרם')
            ? unitNameLabel
            : `${unitNameLabel} (${totalGrams} גרם)`
          : `${multiplier} × ${unitNameLabel.replace(/\s*\(\d+\s*גרם\)/, '')} (${totalGrams} גרם)`,
      quantity: multiplier,
      grams: totalGrams,
      macros: calculateMacrosForGrams(catalogItem.per100g, totalGrams),
      source: sourceType,
    });
  }

  return matchedItems;
}
