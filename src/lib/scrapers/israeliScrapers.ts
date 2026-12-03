import { createHash } from 'node:crypto';
import { barcodesEqual } from '@/lib/barcode';
import {
  FoodCatalogItem,
  FoodCatalogSourceId,
  FoodUnit,
  MacroTargets,
  ScraperHealthResult,
  ScraperSkippedSampleEntry,
  ScraperSourceId,
} from '@/types/nutrition';
import {
  assertAllowedScraperUrl,
  decodeHtmlEntities,
  encodeWin1255,
  extractBarcodeFromText,
  extractPackageGramsFromText,
  fetchWithTimeout,
  inferSmartUnits,
  isAntiBotBlocked,
  isValidMacroSet,
  mapConcurrent,
  matchAllList,
  mergeUniqueUnits,
  normalizeFoodKey,
  parseMacroNumber,
  roundMacros,
  sleepMs,
  SPOT_OFF_USER_AGENT,
  stripHtmlTags,
} from './helpers';
import {
  ExistingCatalogCompareEntry,
  extractImageUrlFromHtml,
  normalizeHttpImageUrl,
  parseXmlSitemapEntries,
  shouldSkipProductDetailFetch,
} from './catalogHash';
import {
  classifyRejectedMacrosReason,
  SkippedHtmlFailureMeta,
  SkippedSampleCollector,
} from './skippedSampleBuilder';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';

export type CatalogCompareMap = Map<string, ExistingCatalogCompareEntry>;

export interface ScraperPageSyncResult {
  items: FoodCatalogItem[];
  nextCursor: Record<string, unknown>;
  done: boolean;
  skippedPreFetch: number;
  blocked?: boolean;
  totalEstimatedInSource?: number;
  error?: string;
  skippedSamples?: ScraperSkippedSampleEntry[];
  skipReasonCounts?: Record<string, number>;
  ignoredSkippedCount?: number;
  /** Expected, non-fatal block (e.g. Shufersal WAF vs. foreign IPs) — shown as info, not as a broken source. */
  softBlocked?: boolean;
  softBlockedMessage?: string;
}

export interface ScraperPageSyncOptions {
  maxItems?: number;
  maxRequests?: number;
  force?: boolean;
  ignoredSet?: ReadonlySet<string>;
  loadCompareMap?: (keys: {
    ids?: string[];
    sourceUrls?: string[];
  }) => Promise<CatalogCompareMap>;
}

interface HtmlScrapeOutcome {
  item: FoodCatalogItem | null;
  status: number;
  latencyMs: number;
  blocked: boolean;
  skipMeta?: SkippedHtmlFailureMeta;
}

function finishHtmlScrape(
  item: FoodCatalogItem | null,
  res: { status: number; latencyMs: number; text: string; error?: string },
  url: string,
  blocked: boolean,
  extras?: Partial<SkippedHtmlFailureMeta>
): HtmlScrapeOutcome {
  if (item) {
    return { item, status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
  return {
    item: null,
    status: res.status,
    latencyMs: res.latencyMs,
    blocked,
    skipMeta: {
      url,
      html: res.text,
      httpStatus: res.status,
      blocked,
      detailError: res.error,
      ...extras,
    },
  };
}

function collectHtmlScraperFailure(
  collector: SkippedSampleCollector,
  sourceSiteId: string,
  sourceSiteName: string,
  outcome: HtmlScrapeOutcome,
  searchTerm?: string
): FoodCatalogItem | null {
  if (outcome.item) return outcome.item;
  if (outcome.skipMeta) {
    collector.recordFromHtmlFailure(sourceSiteId, sourceSiteName, {
      ...outcome.skipMeta,
      ...(searchTerm ? { searchTerm } : {}),
    });
  }
  return null;
}

const HEBREW_EXPANDED_CATALOG_TERMS: readonly string[] = [
  "קוטג'",
  'גבינה לבנה',
  'גבינה צהובה',
  'גבינה בולגרית',
  'גבינה מלוחה',
  'שמנת',
  'יוגורט',
  'יוגורט פרו',
  'מולר',
  'דנונה',
  'חלב',
  'שוקו',
  'משקה סויה',
  'משקה שקדים',
  'חזה עוף',
  'עוף',
  'הודו',
  'בשר בקר',
  'סטייק',
  'המבורגר',
  'נקניק',
  'שניצל',
  'סלמון',
  'טונה',
  'אמנון',
  'דג',
  'ביצה',
  'לחם',
  'לחם מלא',
  'לחם קל',
  'לחם כוסמין',
  'לחמנייה',
  'פיתה',
  'טורטיה',
  'חלה',
  'אורז',
  'אורז בסמטי',
  'פסטה',
  'פתיתים',
  'קוסקוס',
  'שיבולת שועל',
  'גרנולה',
  'קורנפלקס',
  'קינואה',
  'כוסמת',
  'עדשים',
  'חומוס',
  'שעועית',
  'אפונה',
  'טופו',
  'טחינה',
  'חמאת בוטנים',
  'שקדים',
  'אגוזים',
  'תמר',
  'בננה',
  'תפוח',
  'אבוקדו',
  'עגבנייה',
  'מלפפון',
  'בטטה',
  'תפוח אדמה',
  'חטיף חלבון',
  'אבקת חלבון',
  'פנקייק',
  'רוטב',
  'קטשופ',
  'שמן זית',
  'שוקולד',
  'פריכיות',
  'פלאפל',
  'שווארמה',
];

export interface IsraeliScraperMeta {
  id: ScraperSourceId;
  name: string;
  domain: string;
  category: string;
  mode: 'hybrid' | 'live' | 'sync';
  estimatedCatalogSize: string;
  description: string;
  targetUrl: string;
}

export interface IsraeliFoodScraper {
  meta: IsraeliScraperMeta;
  /** בודק חיבור אמיתי + חילוץ מאקרו מלא לפריט/דף דוגמה ומוודא שמבנה האתר לא נשבר */
  checkHealth(prevSyncedCount?: number): Promise<ScraperHealthResult>;
  /** חיפוש חי באתר (עבור אתרים התומכים בחיפוש דינמי או סינון) */
  searchLive?(query: string, limit?: number): Promise<FoodCatalogItem[]>;
  /** סנכרון מנה מרכזית של מוצרים למאגר האפליקציה */
  syncCatalog(): Promise<FoodCatalogItem[]>;
  /** סנכרון הדרגתי מבוסס Checkpoint + השוואות שכבה 1 (ללא מגבלת 60 שניות ב-Worker) */
  syncCatalogPage?(
    cursorState: Record<string, unknown>,
    opts?: ScraperPageSyncOptions
  ): Promise<ScraperPageSyncResult>;
}

/** Stable, filter-safe id fragment for records that carry no code/slug of their own. */
export function stableNameId(name: string): string {
  return `nm${createHash('sha1').update(String(name || '').trim().toLowerCase()).digest('hex').slice(0, 16)}`;
}

const MOH_RESOURCE_ID = 'c3cb0630-0650-46c1-a068-82d575c094b2';

export function makeCatalogItem(params: {
  idSuffix: string;
  name: string;
  brand?: string;
  category: string;
  barcode?: string;
  per100g: MacroTargets;
  units?: FoodUnit[];
  sourceSiteId: FoodCatalogSourceId;
  sourceSiteName: string;
  sourceUrl?: string;
  sourceImageUrl?: string;
  sourceLastmod?: string;
  legacySource?: FoodCatalogItem['source'];
  /** Accept 0/0/0/0 (zero-calorie products). Only for parsers that read an explicit per-100g table. */
  allowAllZero?: boolean;
}): FoodCatalogItem | null {
  const cleanName = decodeHtmlEntities(params.name).replace(/\s+/g, ' ').trim();
  if (!cleanName || cleanName.length < 2) return null;
  const rounded = roundMacros(params.per100g);
  if (!isValidMacroSet(rounded, { allowAllZero: params.allowAllZero })) return null;

  const baseUnits =
    params.units && params.units.length > 0
      ? params.units
      : inferSmartUnits(cleanName, params.category);

  const pkgFromName = extractPackageGramsFromText(cleanName);
  const pkgUnit =
    pkgFromName && pkgFromName !== 100
      ? [{ label: `חבילה / יחידה (${pkgFromName} גרם)`, grams: pkgFromName }]
      : [];

  const resolvedBrand = extractRealBrandFromProduct({
    explicitBrand: params.brand ? decodeHtmlEntities(params.brand).trim() : undefined,
    productName: cleanName,
    sourceSiteId: params.sourceSiteId,
  });

  const safeImageUrl = normalizeHttpImageUrl(params.sourceImageUrl, params.sourceUrl);

  return {
    id: `${params.sourceSiteId}-${params.idSuffix}`,
    name: cleanName,
    ...(resolvedBrand ? { brand: resolvedBrand } : {}),
    category: params.category || 'מאגר ישראלי',
    ...(params.barcode ? { barcode: params.barcode } : {}),
    ...(safeImageUrl ? { sourceImageUrl: safeImageUrl } : {}),
    ...(params.sourceLastmod ? { sourceLastmod: params.sourceLastmod } : {}),
    per100g: rounded,
    units: mergeUniqueUnits(params.units ? [] : pkgUnit, baseUnits),
    source: params.legacySource || 'scraper',
    sourceSiteId: params.sourceSiteId,
    sourceSiteName: params.sourceSiteName,
    sourceUrl: params.sourceUrl,
    updatedAt: new Date().toISOString(),
  };
}

function buildHealthResult(
  meta: IsraeliScraperMeta,
  opts: {
    httpStatus: number;
    latencyMs: number;
    itemsExtracted: number;
    syncedCatalogCount?: number;
    sample?: FoodCatalogItem | null;
    errorDiagnosis?: string;
    blocked?: boolean;
  }
): ScraperHealthResult {
  const schemaValid = Boolean(opts.sample && isValidMacroSet(opts.sample.per100g));
  const broken =
    opts.blocked ||
    opts.httpStatus < 200 ||
    opts.httpStatus >= 400 ||
    opts.itemsExtracted === 0 ||
    !schemaValid;

  const warning = !broken && (opts.latencyMs > 5500 || opts.itemsExtracted < 1);

  return {
    ...meta,
    status: broken ? 'broken' : warning ? 'warning' : 'healthy',
    httpStatus: opts.httpStatus,
    latencyMs: opts.latencyMs,
    checkedAt: new Date().toISOString(),
    schemaValid,
    itemsExtracted: opts.itemsExtracted,
    syncedCatalogCount: opts.syncedCatalogCount ?? 0,
    needsUpdate: broken,
    sampleItem: opts.sample
      ? {
          name: opts.sample.name,
          calories: opts.sample.per100g.calories,
          protein: opts.sample.per100g.protein,
          carbs: opts.sample.per100g.carbs,
          fat: opts.sample.per100g.fat,
          unitLabel: opts.sample.units?.[0]?.label,
        }
      : undefined,
    errorDiagnosis: broken
      ? opts.errorDiagnosis || 'לא ניתן לחלץ 4 ערכי מאקרו תקינים — ייתכן שמבנה האתר השתנה'
      : warning
        ? `זמן תגובה איטי (${opts.latencyMs}ms)`
        : undefined,
  };
}

function buildBrokenHealth(
  meta: IsraeliScraperMeta,
  httpStatus: number,
  latencyMs: number,
  diagnosis: string,
  prevSyncedCount = 0,
  blocked = false
): ScraperHealthResult {
  return buildHealthResult(meta, {
    httpStatus,
    latencyMs,
    itemsExtracted: 0,
    syncedCatalogCount: prevSyncedCount,
    sample: null,
    errorDiagnosis: diagnosis,
    blocked,
  });
}

// =============================================================================
// 1. FoodsDictionary (foodsdictionary.co.il) — ~10,000+ מותגים ומוצרי סופר
// =============================================================================

async function scrapeFoodsDictionaryProduct(
  pathOrUrl: string,
  opts?: { lastmod?: string }
): Promise<HtmlScrapeOutcome> {
  const rawUrl = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `https://www.foodsdictionary.co.il/${pathOrUrl.replace(/^\/+/, '')}`;
  const url = rawUrl.replace(/ /g, '%20');
  const res = await fetchWithTimeout(url, { encoding: 'windows-1255', timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (!res.ok || blocked) {
    return finishHtmlScrape(null, res, url, blocked);
  }

  const h1Match = res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const titleMatch = res.text.match(/<title>([\s\S]*?)<\/title>/i);
  const rawName = stripHtmlTags(h1Match?.[1] || titleMatch?.[1] || '')
    .replace(/\s*[-|]\s*FoodsDictionary.*$/i, '')
    .trim();

  const val = (idx: number) => {
    const m = res.text.match(
      new RegExp(`id=["']currentValue${idx}["'][^>]*data-start=["']([\\d.]+)["']`, 'i')
    );
    if (m) return parseMacroNumber(m[1]);
    const inner = res.text.match(
      new RegExp(`id=["']currentValue${idx}["'][^>]*>([^<]+)<`, 'i')
    );
    return inner ? parseMacroNumber(inner[1]) : NaN;
  };

  const calories = val(0);
  const protein = val(1);
  const carbs = val(2);
  const fat = val(4);

  const partialMacros = {
    calories: Number.isFinite(calories) ? calories : null,
    protein: Number.isFinite(protein) ? protein : null,
    carbs: Number.isFinite(carbs) ? carbs : null,
    fat: Number.isFinite(fat) ? fat : null,
  };

  if (!Number.isFinite(calories) || !Number.isFinite(protein) || !Number.isFinite(carbs) || !Number.isFinite(fat)) {
    return finishHtmlScrape(null, res, url, false, {
      titleHint: rawName,
      extractedMacros: partialMacros,
    });
  }

  const brandMatch = res.text.match(/יצרן\/מותג[\s\S]{0,200}?<a[^>]*>([^<]+)<\/a>/i);
  const idMatch = url.match(/Products\/(\d+)\//i);
  const slugSlug = `${idMatch?.[1] || ''}-${normalizeFoodKey(rawName).slice(0, 32)}`.replace(/\s+/g, '-');
  const barcode = extractBarcodeFromText(res.text);
  const sourceImageUrl = extractImageUrlFromHtml(res.text, url, [
    /<img[^>]+id=["'](?:mainImg|productImg|ctl00_ContentPlaceHolder1_imgProduct)["'][^>]+src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']*\/Images\/Products\/[^"']+)["']/i,
  ]);

  const item = makeCatalogItem({
    idSuffix: slugSlug || String(Date.now()),
    name: rawName,
    brand: brandMatch ? stripHtmlTags(brandMatch[1]) : undefined,
    category: 'מותגי סופר ישראליים',
    barcode,
    per100g: { calories, protein, carbs, fat },
    sourceSiteId: 'foodsdictionary',
    sourceSiteName: 'FoodsDictionary',
    sourceUrl: url,
    sourceImageUrl,
    sourceLastmod: opts?.lastmod,
  });

  return finishHtmlScrape(item, res, url, false, {
    titleHint: rawName,
    brandHint: brandMatch ? stripHtmlTags(brandMatch[1]) : undefined,
    extractedMacros: partialMacros,
  });
}

async function searchFoodsDictionary(query: string, limit = 5): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
  urlsFound: number;
}> {
  const qUrl = `https://www.foodsdictionary.co.il/FoodsSearch.php?q=${encodeWin1255(query)}`;
  const res = await fetchWithTimeout(qUrl, { encoding: 'windows-1255', timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (!res.ok || blocked) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked, urlsFound: 0 };
  }

  const rawLinks = matchAllList(
    res.text,
    /href=["']\/?(Products\/\d+\/[^"'<>]+)["']/gi
  ).map((m) => m[1]);
  const uniqueLinks = Array.from(new Set(rawLinks)).slice(0, limit);
  const parsed = await mapConcurrent(uniqueLinks, 3, async (href) => {
    const p = await scrapeFoodsDictionaryProduct(href);
    return p.item;
  });

  return {
    items: parsed.filter((x): x is FoodCatalogItem => Boolean(x)),
    status: res.status,
    latencyMs: res.latencyMs,
    blocked: false,
    urlsFound: uniqueLinks.length,
  };
}

const foodsDictionaryScraper: IsraeliFoodScraper = {
  meta: {
    id: 'foodsdictionary',
    name: 'FoodsDictionary (מילון האוכל)',
    domain: 'foodsdictionary.co.il',
    category: 'מותגי סופר ומוצרים',
    mode: 'hybrid',
    estimatedCatalogSize: '10,000+ מוצרים',
    description: 'אנציקלופדיית המזון הגדולה בישראל: תנובה, שטראוס, טרה, אסם ומותגי סופר מלאים.',
    targetUrl: 'https://www.foodsdictionary.co.il/FoodsSearch.php',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchFoodsDictionary("קוטג'", 2);
    if (res.blocked) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'זוהה דף חסימת בוטים ב-FoodsDictionary', prevSyncedCount, true);
    }
    if (res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאת HTTP ${res.status} בחיפוש FoodsDictionary`, prevSyncedCount);
    }
    if (res.urlsFound === 0) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'לא נמצאו קישורי /Products/ בתוצאות החיפוש — ייתכן שמבנה Search השתנה', prevSyncedCount);
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'שדות #currentValue0-4 לא נמצאו בדף המוצר — נדרש עדכון סלקטור', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query: string, limit = 6) {
    const res = await searchFoodsDictionary(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 64, maxRequests: 16 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(20, opts.maxRequests ?? 12));
    const maxItems = Math.max(10, opts.maxItems ?? 120);
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let skippedPreFetch = 0;
    let consecutiveBlocked = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget && items.length < maxItems) {
      const term = HEBREW_EXPANDED_CATALOG_TERMS[idx];
      const qUrl = `https://www.foodsdictionary.co.il/FoodsSearch.php?q=${encodeWin1255(term)}`;
      const res = await fetchWithTimeout(qUrl, { encoding: 'windows-1255', timeoutMs: 8500 });
      if (isAntiBotBlocked(res.status, res.text)) {
        consecutiveBlocked++;
        if (consecutiveBlocked >= 2) {
          return {
            items,
            nextCursor: { termIndex: idx },
            done: false,
            skippedPreFetch,
            blocked: true,
            ...collector.toPageDiagFields(),
          };
        }
        idx++;
        await sleepMs(900);
        continue;
      }
      consecutiveBlocked = 0;
      if (res.ok) {
        const rawLinks = Array.from(
          new Set(
            matchAllList(res.text, /href=["']\/?(Products\/\d+\/[^"'<>]+)["']/gi).map(
              (m) => `https://www.foodsdictionary.co.il/${m[1].replace(/^\/+/, '').replace(/ /g, '%20')}`
            )
          )
        ).slice(0, 12);
        const compareMap = opts.loadCompareMap
          ? await opts.loadCompareMap({ sourceUrls: rawLinks })
          : undefined;
        const toFetch: string[] = [];
        for (const u of rawLinks) {
          const existing = compareMap?.get(u);
          if (shouldSkipProductDetailFetch(existing, { force: opts.force })) {
            skippedPreFetch++;
          } else {
            toFetch.push(u);
          }
        }
        const parsed = await mapConcurrent(toFetch, 2, async (href) => {
          await sleepMs(220);
          return scrapeFoodsDictionaryProduct(href);
        });
        for (const p of parsed) {
          if (p.blocked) consecutiveBlocked++;
          const okItem = collectHtmlScraperFailure(
            collector,
            'foodsdictionary',
            'FoodsDictionary',
            p,
            term
          );
          if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
            items.push(okItem);
          } else if (okItem) {
            collector.noteIgnoredTitle();
          }
        }
      }
      idx++;
      await sleepMs(450);
    }

    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch,
      blocked: consecutiveBlocked >= 2,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 2. סוגת (sugat.com) — 139+ מוצרי יסוד ומדף ישראליים בכל הסופרים (אורז, קטניות, קמחים, דגנים)
// =============================================================================

async function scrapeSugatProduct(
  url: string,
  titleHint?: string,
  extra?: { imageHint?: string; lastmod?: string }
): Promise<HtmlScrapeOutcome> {
  const res = await fetchWithTimeout(url, { timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return finishHtmlScrape(null, res, url, blocked, {
      titleHint: stripHtmlTags(titleHint || ''),
      brandHint: 'סוגת',
      imageHint: extra?.imageHint,
    });
  }

  let calories = NaN;
  let protein = NaN;
  let carbs = NaN;
  let fat = NaN;
  const rawRows: Array<{ label: string; valueText: string }> = [];

  for (const m of matchAllList(
    res.text,
    /<div class="b-calories__td"[^>]*>([\s\S]*?)<\/div>\s*<div class="b-calories__td"[^>]*>([\s\S]*?)<\/div>/gi
  )) {
    const label = stripHtmlTags(m[1]).trim();
    const rawCell = stripHtmlTags(m[2]).trim();
    if (label && rawRows.length < 16) rawRows.push({ label, valueText: rawCell });
    const rawMain = rawCell.split(/מתוכ/i)[0].trim();
    const val = parseMacroNumber(rawMain);
    if (!Number.isFinite(val)) continue;
    if (label.startsWith('אנרגיה') || label.includes('קלוריות')) calories = val;
    else if (label.startsWith('חלבון') || label.startsWith('חלבונים')) protein = val;
    else if (label.startsWith('פחמימ')) carbs = val;
    else if (label.startsWith('שומנ') || label === 'שומן') fat = val;
  }

  const partialMacros = {
    calories: Number.isFinite(calories) ? calories : null,
    protein: Number.isFinite(protein) ? protein : null,
    carbs: Number.isFinite(carbs) ? carbs : null,
    fat: Number.isFinite(fat) ? fat : null,
  };

  if (!Number.isFinite(calories) || !Number.isFinite(protein) || !Number.isFinite(carbs) || !Number.isFinite(fat)) {
    return finishHtmlScrape(null, res, url, false, {
      titleHint: stripHtmlTags(titleHint || ''),
      brandHint: 'סוגת',
      imageHint: extra?.imageHint,
      extractedMacros: partialMacros,
      rawNutritionRows: rawRows,
    });
  }

  const h1 = res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitle = res.text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const rawName = (stripHtmlTags(h1?.[1] || '') || decodeHtmlEntities(ogTitle?.[1] || '') || stripHtmlTags(titleHint || ''))
    .replace(/\s*[-|]\s*סוגת.*$/i, '')
    .trim();
  const fullName = rawName.includes('סוגת') ? rawName : `${rawName} — סוגת`;
  const slug = decodeURIComponent(url.split('/products/')[1] || '').replace(/\//g, '');
  const barcode = extractBarcodeFromText(res.text);
  const weightSnippet = res.text.match(/(?:משקל|תכולה|גודל אריזה)[^<\n]{0,40}(\d+(?:[.,]\d+)?\s*(?:גרם|ג'|ק"ג|ק״ג|מ"ל|ליטר))/i)?.[1];
  const pkgG = extractPackageGramsFromText(`${rawName} ${weightSnippet || ''}`);
  const units = mergeUniqueUnits(
    pkgG && pkgG !== 100 ? [{ label: `אריזה שלמה (${pkgG} גרם)`, grams: pkgG }] : [],
    inferSmartUnits(fullName, 'מוצרי יסוד וסופרים — סוגת')
  );

  const sourceImageUrl =
    normalizeHttpImageUrl(extra?.imageHint, url) ||
    extractImageUrlFromHtml(res.text, url, [
      /<div[^>]*class=["'][^"']*b-product[^"']*["'][\s\S]{0,600}?<img[^>]+src=["']([^"']+)["']/i,
      /<img[^>]+class=["'][^"']*wp-post-image[^"']*["'][^>]+src=["']([^"']+)["']/i,
    ]);

  const item = makeCatalogItem({
    idSuffix: normalizeFoodKey(slug || rawName).slice(0, 48),
    name: fullName,
    brand: 'סוגת',
    category: 'מוצרי יסוד וסופרים — סוגת',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units,
    sourceSiteId: 'sugat',
    sourceSiteName: 'סוגת',
    sourceUrl: url,
    sourceImageUrl,
    sourceLastmod: extra?.lastmod,
  });

  return finishHtmlScrape(item, res, url, false, {
    titleHint: rawName,
    brandHint: 'סוגת',
    imageHint: extra?.imageHint,
    extractedMacros: partialMacros,
    rawNutritionRows: rawRows,
  });
}

async function searchSugat(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  const apiUrl = `https://www.sugat.com/wp-json/wp/v2/products?search=${encodeURIComponent(
    query
  )}&per_page=${Math.min(limit + 2, 10)}`;
  const res = await fetchWithTimeout(apiUrl, {
    timeoutMs: 8500,
    headers: { Accept: 'application/json' },
  });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  try {
    const posts = JSON.parse(res.text) as Array<{ link?: string; title?: { rendered?: string } }>;
    const valid = (Array.isArray(posts) ? posts : []).filter((p) => p.link).slice(0, limit);
    const parsed = await mapConcurrent(valid, 4, (p) => scrapeSugatProduct(p.link!, p.title?.rendered));
    return {
      items: parsed.map((p) => p.item).filter((x): x is FoodCatalogItem => Boolean(x)),
      status: res.status,
      latencyMs: res.latencyMs,
      blocked: false,
    };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
}

const sugatScraper: IsraeliFoodScraper = {
  meta: {
    id: 'sugat',
    name: 'סוגת (מוצרי מדף בסופרים)',
    domain: 'sugat.com',
    category: 'מותגי סופרים ומוצרי יסוד',
    mode: 'hybrid',
    estimatedCatalogSize: '139+ מוצרי סופרמרקט רשמיים',
    description: 'קטלוג מוצרי סוגת הנמכרים בכל רשתות השיווק — אורז, קינואה, עדשים, שיבולת שועל, קמחים, קטניות ופסטה.',
    targetUrl: 'https://www.sugat.com',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchSugat('אורז', 4);
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאת גישה (${res.status}) ב-sugat.com`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'לא חולצו 4 ערכי מאקרו מהסלקטור .b-calories__row בסוגת',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchSugat(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 100, maxRequests: 1 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startPage = Math.max(1, Number(cursorState?.page) || 1);
    const maxPages = Math.max(1, Math.min(5, opts.maxRequests ?? 2));
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let skippedPreFetch = 0;
    let page = startPage;
    let done = false;

    for (let i = 0; i < maxPages; i++) {
      const res = await fetchWithTimeout(
        `https://www.sugat.com/wp-json/wp/v2/products?_embed=wp:featuredmedia&per_page=100&page=${page}`,
        { timeoutMs: 9500, headers: { Accept: 'application/json' } }
      );
      if (res.status === 400 || res.status === 404) {
        done = true;
        break;
      }
      if (!res.ok) break;
      try {
        const posts = JSON.parse(res.text) as Array<{
          link?: string;
          modified?: string;
          title?: { rendered?: string };
          _embedded?: { 'wp:featuredmedia'?: Array<{ source_url?: string }> };
        }>;
        if (!Array.isArray(posts) || posts.length === 0) {
          done = true;
          break;
        }
        const links = posts.map((p) => p.link).filter((u): u is string => Boolean(u));
        const compareMap = opts.loadCompareMap
          ? await opts.loadCompareMap({ sourceUrls: links })
          : undefined;

        const targets: typeof posts = [];
        for (const p of posts) {
          if (!p.link) continue;
          const postTitle = stripHtmlTags(p.title?.rendered || '').trim();
          if (postTitle && collector.isIgnored(postTitle, 'סוגת')) {
            collector.noteIgnoredTitle();
            continue;
          }
          const existing = compareMap?.get(p.link);
          if (shouldSkipProductDetailFetch(existing, { candidateLastmod: p.modified, force: opts.force })) {
            skippedPreFetch++;
          } else {
            targets.push(p);
          }
        }

        const parsed = await mapConcurrent(targets, 4, (p) =>
          scrapeSugatProduct(p.link!, p.title?.rendered, {
            imageHint: p._embedded?.['wp:featuredmedia']?.[0]?.source_url,
            lastmod: p.modified,
          })
        );
        for (const pr of parsed) {
          const okItem = collectHtmlScraperFailure(collector, 'sugat', 'סוגת', pr);
          if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
            items.push(okItem);
          } else if (okItem) {
            collector.noteIgnoredTitle();
          }
        }

        if (posts.length < 100) {
          done = true;
          break;
        }
        page++;
      } catch {
        break;
      }
    }

    return {
      items,
      nextCursor: { page: done ? 1 : page },
      done,
      skippedPreFetch,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 3. ויקטורי אונליין (victoryonline.co.il) — רשת שיווק ארצית (Next.js RSC)
// =============================================================================

function extractJsonObjectAt(str: string, braceStartIdx: number): string | null {
  if (braceStartIdx < 0 || str[braceStartIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStartIdx; i < Math.min(str.length, braceStartIdx + 6000); i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return str.slice(braceStartIdx, i + 1);
    }
  }
  return null;
}

async function scrapeVictoryProduct(productPath: string): Promise<HtmlScrapeOutcome> {
  const safePath = productPath.startsWith('http')
    ? productPath
    : `https://www.victoryonline.co.il${encodeURI(decodeURIComponent(productPath))}`;
  const res = await fetchWithTimeout(safePath, { timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return finishHtmlScrape(null, res, safePath, blocked);
  }

  const unescaped = res.text.replace(/\\"/g, '"');
  let searchFrom = 0;
  let parsedItem: FoodCatalogItem | null = null;
  let lastPartialMacros:
    | { calories?: number | null; protein?: number | null; carbs?: number | null; fat?: number | null }
    | undefined;
  let lastNutritionRows: Array<{ label: string; valueText: string }> | undefined;

  while (searchFrom < unescaped.length) {
    const nfKeyIdx = unescaped.indexOf('"nutritionFacts":{', searchFrom);
    if (nfKeyIdx < 0) break;
    const objStr = extractJsonObjectAt(unescaped, nfKeyIdx + '"nutritionFacts":'.length);
    searchFrom = nfKeyIdx + 20;
    if (!objStr || objStr === '{}') continue;

    try {
      const nf = JSON.parse(objStr) as Record<
        string,
        { per100g?: string; per100ml?: string; perServing?: string; label?: string; text?: string } | undefined
      >;
      const readMetric = (k: string) => {
        const entry = nf[k];
        if (!entry) return NaN;
        return parseMacroNumber(entry.per100g || entry.per100ml || '');
      };
      const calories = readMetric('energy');
      const protein = readMetric('protein');
      const carbs = readMetric('carbs');
      const fat = readMetric('fat');

      lastPartialMacros = {
        calories: Number.isFinite(calories) ? calories : null,
        protein: Number.isFinite(protein) ? protein : null,
        carbs: Number.isFinite(carbs) ? carbs : null,
        fat: Number.isFinite(fat) ? fat : null,
      };
      lastNutritionRows = Object.entries(nf)
        .filter(([, entry]) => Boolean(entry))
        .slice(0, 12)
        .map(([k, entry]) => ({
          label: entry?.label || k,
          valueText: String(entry?.per100g || entry?.per100ml || entry?.perServing || entry?.text || '—'),
        }));

      if (!Number.isFinite(calories) || !Number.isFinite(protein) || !Number.isFinite(carbs) || !Number.isFinite(fat)) {
        continue;
      }

      const h1 = res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      const title = res.text.match(/<title>([\s\S]*?)<\/title>/i);
      const slugFallback = decodeURIComponent(safePath.split('/product/')[1] || '').replace(/-/g, ' ');
      const rawName = stripHtmlTags(h1?.[1] || title?.[1] || slugFallback)
        .replace(/\s*[-|]\s*ויקטורי.*$/i, '')
        .trim();

      const ctxStart = Math.max(0, nfKeyIdx - 3200);
      const ctxEnd = Math.min(unescaped.length, nfKeyIdx + objStr.length + 500);
      const localCtx = unescaped.slice(ctxStart, ctxEnd);

      const barcode =
        localCtx.match(/"sku"\s*:\s*"(\d{6,16})"/i)?.[1] ||
        extractBarcodeFromText(localCtx) ||
        extractBarcodeFromText(res.text);

      const weightTextRaw = localCtx.match(/"weightText"\s*:\s*"([^"]+)"/i)?.[1] || '';
      const servingNameRaw = localCtx.match(/"nutritionServingSize"\s*:\s*"([^"]+)"/i)?.[1]?.trim() || '';
      const isLiquid =
        Boolean(nf.energy?.per100ml && !nf.energy?.per100g) ||
        /מ"ל|מל|מ״ל|ליטר/.test(weightTextRaw);

      let pkgGrams =
        extractPackageGramsFromText(weightTextRaw) ||
        extractPackageGramsFromText(rawName);
      if (!pkgGrams && nf.energy?.perServing && calories > 0) {
        const srvCal = parseMacroNumber(nf.energy.perServing);
        if (srvCal > 0) {
          const est = Math.round((srvCal / calories) * 100);
          if (est >= 5 && est <= 3000 && est !== 100) pkgGrams = est;
        }
      }

      const pkgUnits: FoodUnit[] = [];
      if (pkgGrams && pkgGrams > 0 && pkgGrams !== 100) {
        const unitName = servingNameRaw && servingNameRaw !== '100 גרם' ? `${servingNameRaw} / חבילה` : 'חבילה / יחידה';
        pkgUnits.push({
          label: `${unitName} (${pkgGrams} ${isLiquid ? 'מ״ל' : 'גרם'})`,
          grams: pkgGrams,
        });
      }

      const smartUnits = inferSmartUnits(rawName, 'סופרמרקט ויקטורי');
      if (isLiquid) smartUnits.push({ label: '100 מ״ל', grams: 100 });
      const units = mergeUniqueUnits(pkgUnits, smartUnits);

      const jsonLdBrandRaw =
        res.text.match(/"@type"\s*:\s*"Brand"\s*,\s*"name"\s*:\s*"([^"]+)"/i)?.[1] ||
        unescaped.match(/"brand"\s*:\s*\{\s*"@type"\s*:\s*"Brand"\s*,\s*"name"\s*:\s*"([^"]+)"/i)?.[1] ||
        localCtx.match(/"brand(?:Name)?"\s*:\s*"([^"]+)"/i)?.[1];

      const rawImgCandidate =
        localCtx.match(/"(?:imageUrl|mainImage|thumbUrl|pic)"\s*:\s*"([^"]+)"/i)?.[1] ||
        localCtx.match(/"images"\s*:\s*\[\s*"([^"]+)"/i)?.[1];
      const sourceImageUrl =
        normalizeHttpImageUrl(rawImgCandidate, safePath) ||
        extractImageUrlFromHtml(res.text, safePath);

      parsedItem = makeCatalogItem({
        idSuffix: normalizeFoodKey(rawName).slice(0, 44),
        name: rawName,
        brand: jsonLdBrandRaw ? stripHtmlTags(jsonLdBrandRaw) : undefined,
        category: 'סופרמרקט ויקטורי',
        barcode,
        per100g: { calories, protein, carbs, fat },
        units,
        sourceSiteId: 'victory',
        sourceSiteName: 'ויקטורי אונליין',
        sourceUrl: safePath,
        sourceImageUrl,
      });
      if (parsedItem) break;
    } catch {
      continue;
    }
  }

  return finishHtmlScrape(parsedItem, res, safePath, false, {
    extractedMacros: lastPartialMacros,
    rawNutritionRows: lastNutritionRows,
  });
}

async function searchVictory(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  const url = `https://www.victoryonline.co.il/search?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, { timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  const paths = Array.from(
    new Set(matchAllList(res.text, /href="(\/product\/[^"]+)"/g).map((m) => m[1]))
  ).slice(0, limit + 5);

  const parsed = await mapConcurrent(paths, 4, (p) => scrapeVictoryProduct(p));
  return {
    items: parsed
      .map((p) => p.item)
      .filter((x): x is FoodCatalogItem => Boolean(x))
      .slice(0, limit),
    status: res.status,
    latencyMs: res.latencyMs,
    blocked: false,
  };
}

const victoryScraper: IsraeliFoodScraper = {
  meta: {
    id: 'victory',
    name: 'ויקטורי אונליין (סופרמרקט)',
    domain: 'victoryonline.co.il',
    category: 'רשת שיווק וסופרמרקט',
    mode: 'hybrid',
    estimatedCatalogSize: '12,000+ מוצרי סופרמרקט',
    description: 'רשת המזון ויקטורי אונליין — שליפה חיה מתוך נתוני המוצר (אנרגיה, חלבונים, פחמימות ושומנים ל-100 גרם/מ״ל).',
    targetUrl: 'https://www.victoryonline.co.il',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchVictory('יוגורט פרו', 6);
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאה (${res.status}) ב-victoryonline.co.il`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'שדה "nutritionFacts" ב-Next.js RSC של ויקטורי לא נמצא או שינה מבנה',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchVictory(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 50, maxRequests: 10 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(18, opts.maxRequests ?? 10));
    const maxItems = Math.max(10, opts.maxItems ?? 90);
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let skippedPreFetch = 0;
    let consecutiveBlocked = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget && items.length < maxItems) {
      const term = HEBREW_EXPANDED_CATALOG_TERMS[idx];
      const searchUrl = `https://www.victoryonline.co.il/search?q=${encodeURIComponent(term)}`;
      const res = await fetchWithTimeout(searchUrl, { timeoutMs: 8500 });
      if (isAntiBotBlocked(res.status, res.text)) {
        consecutiveBlocked++;
        if (consecutiveBlocked >= 2) {
          return {
            items,
            nextCursor: { termIndex: idx },
            done: false,
            skippedPreFetch,
            blocked: true,
            ...collector.toPageDiagFields(),
          };
        }
        idx++;
        await sleepMs(1000);
        continue;
      }
      consecutiveBlocked = 0;

      if (res.ok) {
        const productUrls = Array.from(
          new Set(
            matchAllList(res.text, /href="(\/product\/[^"]+)"/g).map(
              (m) => `https://www.victoryonline.co.il${encodeURI(decodeURIComponent(m[1]))}`
            )
          )
        ).slice(0, 12);

        const compareMap = opts.loadCompareMap
          ? await opts.loadCompareMap({ sourceUrls: productUrls })
          : undefined;
        const toFetch: string[] = [];
        for (const u of productUrls) {
          if (shouldSkipProductDetailFetch(compareMap?.get(u), { force: opts.force })) {
            skippedPreFetch++;
          } else {
            toFetch.push(u);
          }
        }
        const parsed = await mapConcurrent(toFetch, 2, async (u) => {
          await sleepMs(350);
          return scrapeVictoryProduct(u);
        });
        for (const p of parsed) {
          if (p.blocked) consecutiveBlocked++;
          const okItem = collectHtmlScraperFailure(
            collector,
            'victory',
            'ויקטורי אונליין',
            p,
            term
          );
          if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
            items.push(okItem);
          } else if (okItem) {
            collector.noteIgnoredTitle();
          }
        }
      }
      idx++;
      await sleepMs(600);
    }

    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch,
      blocked: consecutiveBlocked >= 2,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 3. משרד הבריאות הצמרת (data.gov.il) — 4,624 פריטי מזון רשמיים
// =============================================================================

async function queryMohGov(
  params: { q?: string; limit?: number; offset?: number },
  collector?: SkippedSampleCollector
) {
  const sp = new URLSearchParams({
    resource_id: MOH_RESOURCE_ID,
    limit: String(params.limit ?? 30),
  });
  if (params.q) {
    const cleanQ = params.q.replace(/['"`׳״]/g, '').trim();
    if (cleanQ) sp.set('q', cleanQ);
  }
  if (params.offset) sp.set('offset', String(params.offset));
  const url = `https://data.gov.il/api/3/action/datastore_search?${sp.toString()}`;
  const res = await fetchWithTimeout(url, {
    timeoutMs: 8500,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return { items: [], total: 0, status: res.status, latencyMs: res.latencyMs };

  try {
    const json = JSON.parse(res.text) as {
      success?: boolean;
      result?: { total?: number; records?: Array<Record<string, unknown>> };
    };
    const records = json?.result?.records || [];
    const items: FoodCatalogItem[] = [];
    for (const rec of records) {
      const name = String(rec.shmmitzrach || '').trim();
      // deterministic fallback: a random id would create a new catalog row for the same product on every run
      const code = String(rec.smlmitzrach || rec._id || stableNameId(name));
      const macros = {
        calories: Number(rec.food_energy) || 0,
        protein: Number(rec.protein) || 0,
        carbs: Number(rec.carbohydrates) || 0,
        fat: Number(rec.total_fat) || 0,
      };
      if (collector && name && collector.isIgnored(name, 'משרד הבריאות')) {
        collector.noteIgnoredTitle();
        continue;
      }
      const item = makeCatalogItem({
        idSuffix: code,
        name,
        category: 'מאגר הצמרת הלאומי',
        per100g: macros,
        sourceSiteId: 'moh_gov',
        sourceSiteName: 'משרד הבריאות',
        sourceUrl: 'https://data.gov.il/dataset/tzameret',
        legacySource: 'moh',
      });
      if (item) {
        items.push(item);
      } else if (collector && (name || code)) {
        collector.record({
          sourceSiteId: 'moh_gov',
          sourceSiteName: 'משרד הבריאות',
          reason: name ? classifyRejectedMacrosReason(macros) : 'parse_error',
          title: name || `רשומה #${code}`,
          productCode: code,
          sourceUrl: 'https://data.gov.il/dataset/tzameret',
          extractedMacros: macros,
        });
      }
    }

    return {
      items,
      total: Number(json?.result?.total) || 0,
      status: res.status,
      latencyMs: res.latencyMs,
    };
  } catch {
    return { items: [], total: 0, status: res.status, latencyMs: res.latencyMs };
  }
}

const mohGovScraper: IsraeliFoodScraper = {
  meta: {
    id: 'moh_gov',
    name: 'משרד הבריאות — מאגר הצמרת',
    domain: 'data.gov.il',
    category: 'מאגר ממשלתי רשמי',
    mode: 'hybrid',
    estimatedCatalogSize: '4,624 פריטים רשמיים',
    description: 'מאגר הנתונים הרשמי של משרד הבריאות הישראלי בפורמט CKAN JSON פתוח.',
    targetUrl: `https://data.gov.il/api/3/action/datastore_search?resource_id=${MOH_RESOURCE_ID}`,
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await queryMohGov({ q: 'חלב', limit: 5 });
    if (res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאת HTTP ${res.status} מ-data.gov.il`, prevSyncedCount);
    }
    if (res.items.length === 0 || res.total < 10) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'מבנה התשובה מ-data.gov.il חסר רשומות או ש-resource_id השתנה', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query: string, limit = 15) {
    const res = await queryMohGov({ q: query, limit });
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxRequests: 6 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startOffset = Math.max(0, Number(cursorState?.offset) || 0);
    const maxPages = Math.max(1, Math.min(8, opts.maxRequests ?? 5));
    const pageSize = 1000;
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let offset = startOffset;
    let total = 0;
    let done = false;

    for (let i = 0; i < maxPages; i++) {
      const batch = await queryMohGov({ limit: pageSize, offset }, collector);
      if (batch.status < 200 || batch.status >= 400) break;
      total = batch.total || total;
      items.push(...batch.items);
      if (batch.items.length === 0 || (total > 0 && offset + pageSize >= total)) {
        done = true;
        break;
      }
      offset += pageSize;
    }

    return {
      items,
      nextCursor: { offset: done ? 0 : offset },
      done,
      skippedPreFetch: 0,
      totalEstimatedInSource: total || undefined,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 4. Foodik (foodik.co.il) — 4,507 מוצרים ומידות ישראליות (JSON API)
// =============================================================================

async function queryFoodik(
  query: string,
  collector?: SkippedSampleCollector
): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  if (query.trim().length < 2) {
    return { items: [], status: 200, latencyMs: 0, blocked: false };
  }
  const url = `https://www.foodik.co.il/api/foods/search?q=${encodeURIComponent(query.trim())}`;
  const res = await fetchWithTimeout(url, {
    timeoutMs: 8500,
    headers: { Accept: 'application/json' },
  });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (!res.ok || blocked) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  try {
    const json = JSON.parse(res.text) as {
      results?: Array<{
        id?: number;
        slug?: string;
        name?: string;
        categorySlug?: string;
        image?: string;
        imageUrl?: string;
        thumbnail?: string;
        nutrients?: { energy?: number; protein?: number; carbs?: number; fat?: number };
        units?: Array<{ name?: string; grams?: number }>;
      }>;
    };
    const list = Array.isArray(json.results) ? json.results : [];
    const items: FoodCatalogItem[] = [];
    for (const entry of list) {
      const units: FoodUnit[] = (entry.units || [])
        .filter((u) => u.name && Number(u.grams) > 0)
        .map((u) => ({
          label: `${u.name} (${Math.round(Number(u.grams))} גרם)`,
          grams: Math.round(Number(u.grams)),
        }));
      units.push({ label: '100 גרם', grams: 100 });

      const entryName = String(entry.name || '').trim();
      const entryUrl = entry.slug
        ? `https://www.foodik.co.il/foods/${entry.slug}/`
        : 'https://www.foodik.co.il/foods';
      const imgCandidate = entry.imageUrl || entry.image || entry.thumbnail;
      const resolvedImg = normalizeHttpImageUrl(imgCandidate, 'https://www.foodik.co.il');
      const macros = {
        calories: Number(entry.nutrients?.energy) || 0,
        protein: Number(entry.nutrients?.protein) || 0,
        carbs: Number(entry.nutrients?.carbs) || 0,
        fat: Number(entry.nutrients?.fat) || 0,
      };
      if (collector && entryName && collector.isIgnored(entryName)) {
        collector.noteIgnoredTitle();
        continue;
      }
      const item = makeCatalogItem({
        idSuffix: String(entry.id || entry.slug || stableNameId(entryName)),
        name: entryName,
        category: entry.categorySlug || 'מאגר Foodik',
        per100g: macros,
        units,
        sourceSiteId: 'foodik',
        sourceSiteName: 'Foodik',
        sourceUrl: entryUrl,
        sourceImageUrl: resolvedImg,
      });
      if (item) {
        items.push(item);
      } else if (collector && entryName) {
        const missingNutrients =
          !entry.nutrients ||
          (entry.nutrients.energy === undefined &&
            entry.nutrients.protein === undefined &&
            entry.nutrients.carbs === undefined &&
            entry.nutrients.fat === undefined);
        collector.record({
          sourceSiteId: 'foodik',
          sourceSiteName: 'Foodik',
          reason: missingNutrients ? 'no_nutrition_block' : classifyRejectedMacrosReason(macros),
          title: entryName,
          productCode: String(entry.id || entry.slug || ''),
          categoryText: entry.categorySlug,
          searchTerm: query,
          sourceUrl: entryUrl,
          sourceImageUrl: resolvedImg,
          extractedMacros: {
            calories: entry.nutrients?.energy ?? null,
            protein: entry.nutrients?.protein ?? null,
            carbs: entry.nutrients?.carbs ?? null,
            fat: entry.nutrients?.fat ?? null,
          },
        });
      }
    }

    return { items, status: res.status, latencyMs: res.latencyMs, blocked: false };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
}

const foodikScraper: IsraeliFoodScraper = {
  meta: {
    id: 'foodik',
    name: 'Foodik (פודיק)',
    domain: 'foodik.co.il',
    category: 'אינדקס ומידות ישראלי',
    mode: 'hybrid',
    estimatedCatalogSize: '4,507 מוצרים',
    description: 'מאגר ישראלי מודרני עם חיפוש JSON מהיר ופירוט יחידות מידה מקומיות (גביע, כף, פרוסה).',
    targetUrl: 'https://www.foodik.co.il/api/foods/search',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await queryFoodik('קוטג');
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאת חיבור (${res.status}) אל /api/foods/search`, prevSyncedCount, res.blocked);
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'ה-API של Foodik החזיר 0 תוצאות או שינה פורמט JSON', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query: string, limit = 8) {
    const res = await queryFoodik(query);
    return res.items.slice(0, limit);
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 120, maxRequests: 20 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(30, opts.maxRequests ?? 22));
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let consecutiveBlocked = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget) {
      const cleanTerm = HEBREW_EXPANDED_CATALOG_TERMS[idx].replace(/['"`׳״]/g, '').trim();
      if (cleanTerm.length >= 2) {
        const r = await queryFoodik(cleanTerm, collector);
        if (r.blocked) {
          consecutiveBlocked++;
          if (consecutiveBlocked >= 2) {
            return {
              items,
              nextCursor: { termIndex: idx },
              done: false,
              skippedPreFetch: 0,
              blocked: true,
              ...collector.toPageDiagFields(),
            };
          }
        } else {
          consecutiveBlocked = 0;
          items.push(...r.items);
        }
        await sleepMs(250);
      }
      idx++;
    }

    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch: 0,
      blocked: consecutiveBlocked >= 2,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 5. NetoGreen (netogreen.co.il) — אלפי מוצרים via Nutrition.asmx JSON
// =============================================================================

async function queryNetoGreenFoodMacros(
  foodId: number,
  name: string,
  collector?: SkippedSampleCollector,
  searchTerm?: string
): Promise<FoodCatalogItem | null> {
  if (collector && collector.isIgnored(name)) {
    collector.noteIgnoredTitle();
    return null;
  }
  const sourceUrl = 'https://www.netogreen.co.il/Calculators/Nutrition-Calories.aspx';
  const res = await fetchWithTimeout(
    'https://www.netogreen.co.il/NutritionUC/Nutrition.asmx/GetFoodsSummeryHTML',
    {
      method: 'POST',
      timeoutMs: 8500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        pFoodRows: [
          {
            FoodCategory: 0,
            Place: 0,
            DRI: 0,
            DRI_Protein: 0,
            FoodID: foodId,
            UnitId: 1023, // 1023 = גרמים בנטוגרין
            Quantity: '100',
            MealID: 0,
            Calories: 0,
            Protein: 0,
            Carbohydrates: 0,
            FoodCode: 0,
          },
        ],
      }),
    }
  );
  if (!res.ok) {
    collector?.record({
      sourceSiteId: 'netogreen',
      sourceSiteName: 'NetoGreen',
      reason: 'http_error',
      title: name,
      productCode: String(foodId),
      searchTerm,
      sourceUrl,
      httpStatus: res.status,
      detailError: res.error || `HTTP ${res.status}`,
    });
    return null;
  }

  try {
    const json = JSON.parse(res.text) as { d?: { SummeryHTML?: string } };
    const html = json.d?.SummeryHTML || '';
    // תבנית: אנרגייה | פחמימות | חלבונים | שומן כולל בשורת summary + ערכים בשורת odd
    const numsMatch = html.match(
      /אנרגייה[\s\S]*?<tr[^>]*class=["']odd["'][^>]*>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>([^<]+)<\/td>/i
    );
    if (!numsMatch) {
      collector?.record({
        sourceSiteId: 'netogreen',
        sourceSiteName: 'NetoGreen',
        reason: 'no_nutrition_block',
        title: name,
        productCode: String(foodId),
        searchTerm,
        sourceUrl,
        httpStatus: res.status,
        rawPageSnippet: stripHtmlTags(html).slice(0, 400) || undefined,
      });
      return null;
    }

    const calories = parseMacroNumber(numsMatch[1]);
    const carbs = parseMacroNumber(numsMatch[2]);
    const protein = parseMacroNumber(numsMatch[3]);
    const fat = parseMacroNumber(numsMatch[4]);

    const item = makeCatalogItem({
      idSuffix: String(foodId),
      name,
      category: 'מחשבון תזונה ישראלי',
      per100g: { calories, protein, carbs, fat },
      sourceSiteId: 'netogreen',
      sourceSiteName: 'NetoGreen',
      sourceUrl,
    });
    if (!item && collector) {
      collector.record({
        sourceSiteId: 'netogreen',
        sourceSiteName: 'NetoGreen',
        reason: classifyRejectedMacrosReason({
          calories: Number.isFinite(calories) ? calories : null,
          protein: Number.isFinite(protein) ? protein : null,
          carbs: Number.isFinite(carbs) ? carbs : null,
          fat: Number.isFinite(fat) ? fat : null,
        }),
        title: name,
        productCode: String(foodId),
        searchTerm,
        sourceUrl,
        httpStatus: res.status,
        extractedMacros: {
          calories: Number.isFinite(calories) ? calories : null,
          protein: Number.isFinite(protein) ? protein : null,
          carbs: Number.isFinite(carbs) ? carbs : null,
          fat: Number.isFinite(fat) ? fat : null,
        },
        rawPageSnippet: stripHtmlTags(html).slice(0, 400) || undefined,
      });
    }
    return item;
  } catch {
    collector?.record({
      sourceSiteId: 'netogreen',
      sourceSiteName: 'NetoGreen',
      reason: 'parse_error',
      title: name,
      productCode: String(foodId),
      searchTerm,
      sourceUrl,
      httpStatus: res.status,
    });
    return null;
  }
}

async function searchNetoGreen(query: string, limit = 5): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  foundCount: number;
}> {
  const res = await fetchWithTimeout(
    'https://www.netogreen.co.il/NutritionUC/Nutrition.asmx/SearchFoodsFromKeywords',
    {
      method: 'POST',
      timeoutMs: 8500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ pKeyword: query }),
    }
  );
  if (!res.ok) return { items: [], status: res.status, latencyMs: res.latencyMs, foundCount: 0 };

  try {
    const json = JSON.parse(res.text) as { d?: Array<{ Value: number; Name: string }> };
    const list = (Array.isArray(json.d) ? json.d : []).slice(0, limit);
    const parsed = await mapConcurrent(list, 3, (entry) =>
      queryNetoGreenFoodMacros(entry.Value, entry.Name)
    );
    return {
      items: parsed.filter((x): x is FoodCatalogItem => Boolean(x)),
      status: res.status,
      latencyMs: res.latencyMs,
      foundCount: list.length,
    };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, foundCount: 0 };
  }
}

const netogreenScraper: IsraeliFoodScraper = {
  meta: {
    id: 'netogreen',
    name: 'NetoGreen (נטוגרין)',
    domain: 'netogreen.co.il',
    category: 'מחשבון קלוריות ותיק',
    mode: 'hybrid',
    estimatedCatalogSize: '3,000+ מזונות ומותגים',
    description: 'מחשבון התזונה הישראלי הפועל ישירות מול שירות ה-ASMX JSON של נטוגרין.',
    targetUrl: 'https://www.netogreen.co.il/Calculators/Nutrition-Calories.aspx',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchNetoGreen("קוטג'", 2);
    if (res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאת HTTP ${res.status} בשירות Nutrition.asmx`, prevSyncedCount);
    }
    if (res.foundCount === 0 || res.items.length === 0) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'שירות SearchFoodsFromKeywords / GetFoodsSummeryHTML שינה פורמט', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query: string, limit = 5) {
    const res = await searchNetoGreen(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 60, maxRequests: 17 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(25, opts.maxRequests ?? 16));
    const maxItems = Math.max(10, opts.maxItems ?? 120);
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let skippedPreFetch = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget && items.length < maxItems) {
      const term = HEBREW_EXPANDED_CATALOG_TERMS[idx];
      const res = await fetchWithTimeout(
        'https://www.netogreen.co.il/NutritionUC/Nutrition.asmx/SearchFoodsFromKeywords',
        {
          method: 'POST',
          timeoutMs: 8500,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ pKeyword: term }),
        }
      );
      if (res.ok) {
        try {
          const json = JSON.parse(res.text) as { d?: Array<{ Value: number; Name: string }> };
          const list = (Array.isArray(json.d) ? json.d : []).slice(0, 14);
          const candidateIds = list.map((e) => `netogreen-${e.Value}`);
          const compareMap = opts.loadCompareMap
            ? await opts.loadCompareMap({ ids: candidateIds })
            : undefined;
          const toFetch = list.filter((e) => {
            if (collector.isIgnored(e.Name)) {
              collector.noteIgnoredTitle();
              return false;
            }
            if (shouldSkipProductDetailFetch(compareMap?.get(`netogreen-${e.Value}`), { force: opts.force })) {
              skippedPreFetch++;
              return false;
            }
            return true;
          });
          const parsed = await mapConcurrent(toFetch, 3, (entry) =>
            queryNetoGreenFoodMacros(entry.Value, entry.Name, collector, term)
          );
          for (const it of parsed) {
            if (it) items.push(it);
          }
        } catch {
          // ignore malformed chunk
        }
      }
      idx++;
      await sleepMs(200);
    }

    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 6. ניצת הדובדבן (nizat.com) — רשת סופרים אורגניים וחנויות טבע הגדולה בישראל
// =============================================================================

async function scrapeNizatProduct(
  prodId: number | string,
  titleHint?: string
): Promise<HtmlScrapeOutcome> {
  const url = `https://www.nizat.com/productinfo.aspx?prodid=${prodId}`;
  const res = await fetchWithTimeout(url, { timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return finishHtmlScrape(null, res, url, blocked, {
      titleHint,
      productCode: String(prodId),
    });
  }

  const specsMatch = res.text.match(/id="ContentPlaceHolder1_specs"[^>]*>([\s\S]*?)<\/span>/i);
  const rawBlock = specsMatch
    ? specsMatch[1]
    : (() => {
        const idx = res.text.indexOf('סימון תזונתי');
        return idx >= 0 ? res.text.slice(idx, idx + 1500) : '';
      })();

  if (!rawBlock) {
    return finishHtmlScrape(null, res, url, false, {
      titleHint,
      productCode: String(prodId),
    });
  }

  const clean = stripHtmlTags(rawBlock);
  const calMatch = clean.match(/(?:אנרגיה\s*(?:\([^)]*\))?|קלוריות)\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);
  const fatMatch = clean.match(/(?:סך\s*ה?שומנים|שומנים)\s*(?:\([^)]*\))?\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);
  const carbMatch = clean.match(/(?:סך\s*ה?פחמימות|פחמימות)\s*(?:\([^)]*\))?\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);
  const proMatch = clean.match(/חלבונים?\s*(?:\([^)]*\))?\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);

  const partialMacros = {
    calories: calMatch ? parseMacroNumber(calMatch[1]) : null,
    protein: proMatch ? parseMacroNumber(proMatch[1]) : null,
    carbs: carbMatch ? parseMacroNumber(carbMatch[1]) : null,
    fat: fatMatch ? parseMacroNumber(fatMatch[1]) : null,
  };

  if (!calMatch || !fatMatch || !carbMatch || !proMatch) {
    return finishHtmlScrape(null, res, url, false, {
      titleHint,
      productCode: String(prodId),
      extractedMacros: partialMacros,
    });
  }

  const titleMatch = res.text.match(/<title>([\s\S]*?)<\/title>/i);
  const name = (titleHint || stripHtmlTags(titleMatch?.[1] || '')).trim();
  const weightEl = res.text.match(/id="ContentPlaceHolder1_lblweight"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '';
  const pkgGrams =
    extractPackageGramsFromText(weightEl) ||
    extractPackageGramsFromText(name) ||
    extractPackageGramsFromText(res.text.match(/תכולה\s*[:\-]?\s*<[^>]*>([^<]+)/i)?.[1] || '');
  const barcode = extractBarcodeFromText(res.text);
  const units = mergeUniqueUnits(
    pkgGrams && pkgGrams !== 100
      ? [{ label: `אריזה שלמה (${pkgGrams} גרם)`, grams: pkgGrams }]
      : [],
    inferSmartUnits(name, 'ניצת הדובדבן')
  );

  const sourceImageUrl = extractImageUrlFromHtml(res.text, url, [
    /<img[^>]+id=["']ContentPlaceHolder1_img[^"']*["'][^>]+src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']*\/images\/products\/[^"']+)["']/i,
  ]);

  const item = makeCatalogItem({
    idSuffix: String(prodId),
    name,
    category: 'טבע ואורגני — ניצת הדובדבן',
    barcode,
    per100g: {
      calories: parseMacroNumber(calMatch[1]),
      protein: parseMacroNumber(proMatch[1]),
      carbs: parseMacroNumber(carbMatch[1]),
      fat: parseMacroNumber(fatMatch[1]),
    },
    units,
    sourceSiteId: 'nizat',
    sourceSiteName: 'ניצת הדובדבן',
    sourceUrl: url,
    sourceImageUrl,
  });

  return finishHtmlScrape(item, res, url, false, {
    titleHint: name,
    productCode: String(prodId),
    extractedMacros: partialMacros,
  });
}

async function searchNizat(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  const url = `https://www.nizat.com/autosuggestproducts.ashx?term=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, {
    timeoutMs: 8500,
    headers: { Accept: 'application/json' },
  });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  try {
    const arr = JSON.parse(res.text) as Array<{ id?: number; value?: string }>;
    const candidates = (Array.isArray(arr) ? arr : [])
      .filter((x) => x.id && x.value)
      .slice(0, limit + 6);
    const parsed = await mapConcurrent(candidates, 4, (c) => scrapeNizatProduct(c.id!, c.value!));
    return {
      items: parsed
        .map((p) => p.item)
        .filter((x): x is FoodCatalogItem => Boolean(x))
        .slice(0, limit),
      status: res.status,
      latencyMs: res.latencyMs,
      blocked: false,
    };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
}

const nizatScraper: IsraeliFoodScraper = {
  meta: {
    id: 'nizat',
    name: 'ניצת הדובדבן (סופר אורגני וטבע)',
    domain: 'nizat.com',
    category: 'רשת טבע וסופרים אורגניים',
    mode: 'hybrid',
    estimatedCatalogSize: '5,000+ מוצרי טבע ואורגני',
    description: 'רשת הסופרים האורגניים וחנויות הטבע הגדולה בישראל — קמחים, טחינה, חטיפים, קטניות ומזון בריאות.',
    targetUrl: 'https://www.nizat.com',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchNizat('קמח', 5);
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאת גישה (${res.status}) ב-nizat.com`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'autosuggestproducts.ashx או #ContentPlaceHolder1_specs בניצת הדובדבן שינו מבנה',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchNizat(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 60, maxRequests: 12 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(20, opts.maxRequests ?? 12));
    const maxItems = Math.max(10, opts.maxItems ?? 110);
    const items: FoodCatalogItem[] = [];
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    let skippedPreFetch = 0;
    let consecutiveBlocked = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget && items.length < maxItems) {
      const term = HEBREW_EXPANDED_CATALOG_TERMS[idx];
      const url = `https://www.nizat.com/autosuggestproducts.ashx?term=${encodeURIComponent(term)}`;
      const res = await fetchWithTimeout(url, { timeoutMs: 8500, headers: { Accept: 'application/json' } });
      if (isAntiBotBlocked(res.status, res.text)) {
        consecutiveBlocked++;
        if (consecutiveBlocked >= 2) {
          return {
            items,
            nextCursor: { termIndex: idx },
            done: false,
            skippedPreFetch,
            blocked: true,
            ...collector.toPageDiagFields(),
          };
        }
        idx++;
        await sleepMs(800);
        continue;
      }
      consecutiveBlocked = 0;
      if (res.ok) {
        try {
          const arr = JSON.parse(res.text) as Array<{ id?: number; value?: string }>;
          const candidates = (Array.isArray(arr) ? arr : [])
            .filter((x) => x.id && x.value)
            .slice(0, 14);
          const compareMap = opts.loadCompareMap
            ? await opts.loadCompareMap({ ids: candidates.map((c) => `nizat-${c.id}`) })
            : undefined;
          const toFetch = candidates.filter((c) => {
            if (collector.isIgnored(c.value, 'ניצת הדובדבן')) {
              collector.noteIgnoredTitle();
              return false;
            }
            if (shouldSkipProductDetailFetch(compareMap?.get(`nizat-${c.id}`), { force: opts.force })) {
              skippedPreFetch++;
              return false;
            }
            return true;
          });
          const parsed = await mapConcurrent(toFetch, 2, async (c) => {
            await sleepMs(220);
            return scrapeNizatProduct(c.id!, c.value!);
          });
          for (const p of parsed) {
            if (p.blocked) consecutiveBlocked++;
            const okItem = collectHtmlScraperFailure(
              collector,
              'nizat',
              'ניצת הדובדבן',
              p,
              term
            );
            if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
              items.push(okItem);
            } else if (okItem) {
              collector.noteIgnoredTitle();
            }
          }
        } catch {
          // ignore parse error
        }
      }
      idx++;
      await sleepMs(350);
    }

    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch,
      blocked: consecutiveBlocked >= 2,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 7. טבע בריא (tevabari.co.il) — רשת חנויות טבע ותזונת ספורט (לבקשת המשתמש)
// =============================================================================

async function fetchTevaBariPage(url: string) {
  const reqOpts = {
    timeoutMs: 13500,
    retries: 2,
    ipv4Fallback: true,
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Upgrade-Insecure-Requests': '1',
      Referer: 'https://www.tevabari.co.il/',
    },
  } as const;

  const res = await fetchWithTimeout(url, reqOpts);
  if (res.status === 0 && url.startsWith('https://www.tevabari.co.il/')) {
    const apexUrl = url.replace(
      'https://www.tevabari.co.il/',
      'https://tevabari.co.il/'
    );
    const apexRes = await fetchWithTimeout(apexUrl, reqOpts);
    if (apexRes.ok || apexRes.status > 0) return apexRes;
  }
  return res;
}

async function scrapeTevaBariProduct(
  slugOrUrl: string,
  titleHint?: string
): Promise<HtmlScrapeOutcome> {
  const fullUrl = slugOrUrl.startsWith('http')
    ? slugOrUrl
    : `https://www.tevabari.co.il${slugOrUrl.startsWith('/') ? '' : '/'}${slugOrUrl}`;
  const res = await fetchTevaBariPage(fullUrl);
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return finishHtmlScrape(null, res, fullUrl, blocked, { titleHint });
  }

  const descIdx = res.text.indexOf('class="product-description"');
  if (descIdx < 0) {
    return finishHtmlScrape(null, res, fullUrl, false, { titleHint });
  }

  const rawSlice = res.text.slice(descIdx, descIdx + 8500);
  const stopCandidates = [
    rawSlice.indexOf('vm-product-details-container'),
    rawSlice.indexOf('product-neighbours'),
    rawSlice.indexOf('customer-reviews'),
  ].filter((n) => n > 50);
  const endPos = stopCandidates.length > 0 ? Math.min(...stopCandidates) : rawSlice.length;

  const cleanFull = decodeHtmlEntities(
    rawSlice
      .slice(0, endPos)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|li|tr|div|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[״”]/g, '"')
    .replace(/[’׳]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  // מתחיל חילוץ מאזור טבלת/רשימת הערכים ("מנת הגשה X ג' מכילה" / "ערכים תזונתיים") כדי להימנע ממשפטי שיווק
  const specificNutStart = cleanFull.search(
    /(?:כל מנת הגשה\s*\(?\s*\d+|למנת הגשה\s*(?:של\s*)?\(?\s*\d+|ערכים תזונתיים\s*(?:למנת|ל[\-\s]?100)|סימון תזונתי)/i
  );
  const generalNutStart = cleanFull.search(/(?:כל מנת הגשה|ערכים תזונתיים|סימון תזונתי|למנת הגשה)/i);
  const nutStart = specificNutStart >= 0 ? specificNutStart : generalNutStart;
  const focus = nutStart >= 0 ? cleanFull.slice(nutStart, nutStart + 800) : cleanFull;

  const calMatch =
    focus.match(/(\d+(?:[.,]\d+)?)\s*(?:-\s*\d+(?:[.,]\d+)?)?\s*קלוריות/i) ||
    focus.match(/(?:אנרגיה|קלוריות)\s*[:\-–]?\s*(\d+(?:[.,]\d+)?)/i);
  const proMatch =
    focus.match(/(\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|ג\b)?\s*(?:חלבונים|חלבון)/i) ||
    focus.match(/(?:חלבונים|חלבון)\s*[:\-–]?\s*(\d+(?:[.,]\d+)?)/i);
  const carbMatch =
    focus.match(/(\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|ג\b)?\s*(?:פחמימות|פחמימה|פחמימ\S*)/i) ||
    focus.match(/(?:פחמימות|פחמימה)\s*[:\-–]?\s*(\d+(?:[.,]\d+)?)/i);
  const fatMatch =
    focus.match(/(\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|ג\b)?\s*(?:שומנים|שומן)/i) ||
    focus.match(/(?:שומנים|שומן)\s*[:\-–]?\s*(\d+(?:[.,]\d+)?)/i);

  const partialMacros = {
    calories: calMatch ? parseMacroNumber(calMatch[1]) : null,
    protein: proMatch ? parseMacroNumber(proMatch[1]) : null,
    carbs: carbMatch ? parseMacroNumber(carbMatch[1]) : null,
    fat: fatMatch ? parseMacroNumber(fatMatch[1]) : null,
  };

  if (!calMatch || !proMatch || !carbMatch || !fatMatch) {
    return finishHtmlScrape(null, res, fullUrl, false, {
      titleHint,
      extractedMacros: partialMacros,
    });
  }

  let calories = parseMacroNumber(calMatch[1]);
  let protein = parseMacroNumber(proMatch[1]);
  let carbs = parseMacroNumber(carbMatch[1]);
  let fat = parseMacroNumber(fatMatch[1]);

  const h1 = res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const name = (stripHtmlTags(h1?.[1] || '') || titleHint || '').trim();

  const hasPer100 = /ל[\-\s]?100\s*(?:גרם|ג'|ג"|מ"ל|מל)/i.test(focus);
  const srvMatch = focus.match(
    /(?:מנת הגשה|למנה|במנה|מנה אחת)\s*(?:של)?\s*\(?\s*(\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|ג\b|מ"ל|מל|מ'ל)/i
  );
  const units = inferSmartUnits(name, 'טבע בריא');

  if (!hasPer100 && srvMatch) {
    const srvGrams = parseMacroNumber(srvMatch[1]);
    if (srvGrams > 0 && srvGrams !== 100) {
      const factor = 100 / srvGrams;
      calories *= factor;
      protein *= factor;
      carbs *= factor;
      fat *= factor;
      units.unshift({ label: `מנת הגשה (${srvGrams} גרם)`, grams: srvGrams });
    }
  }

  const slug = fullUrl.split('/').filter(Boolean).pop() || normalizeFoodKey(name).slice(0, 40);
  const brandMatch = name.split('|')[1]?.trim();
  const barcode = extractBarcodeFromText(res.text);
  const pkgFromTitle = extractPackageGramsFromText(name);
  const enrichedUnits = mergeUniqueUnits(
    pkgFromTitle && pkgFromTitle !== 100
      ? [{ label: `חבילה / יחידה (${pkgFromTitle} גרם)`, grams: pkgFromTitle }]
      : [],
    units
  );

  const sourceImageUrl = extractImageUrlFromHtml(res.text, fullUrl, [
    /<div[^>]*class=["'][^"']*vm-product-media-container[^"']*["'][\s\S]{0,600}?<img[^>]+src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']*\/images\/virtuemart\/product\/[^"']+)["']/i,
  ]);

  const item = makeCatalogItem({
    idSuffix: slug.slice(0, 48),
    name,
    brand: brandMatch || undefined,
    category: 'חנות טבע ותזונה — טבע בריא',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units: enrichedUnits,
    sourceSiteId: 'tevabari',
    sourceSiteName: 'טבע בריא',
    sourceUrl: fullUrl,
    sourceImageUrl,
  });

  return finishHtmlScrape(item, res, fullUrl, false, {
    titleHint: name,
    brandHint: brandMatch || undefined,
    imageHint: sourceImageUrl,
    extractedMacros: partialMacros,
  });
}

async function searchTevaBari(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
  error?: string;
}> {
  const url = `https://www.tevabari.co.il/index.php?option=com_virtuemart&view=category&search=true&keyword=${encodeURIComponent(
    query
  )}`;
  const res = await fetchTevaBariPage(url);
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return {
      items: [],
      status: res.status,
      latencyMs: res.latencyMs,
      blocked,
      error: res.error,
    };
  }

  const mainStart = res.text.indexOf('browse-view');
  const body = mainStart >= 0 ? res.text.slice(mainStart) : res.text;
  const candidates = new Map<string, string>();
  for (const m of matchAllList(
    body,
    /<div class="vm-details-button">\s*<a[^>]+href="([^"]+)"[^>]*title="([^"]+)"/gi
  )) {
    if (!candidates.has(m[1])) candidates.set(m[1], decodeHtmlEntities(m[2]));
  }

  const picked = Array.from(candidates.entries()).slice(0, limit + 6);
  const parsed = await mapConcurrent(picked, 2, ([href, title]) => scrapeTevaBariProduct(href, title));
  return {
    items: parsed
      .map((p) => p.item)
      .filter((x): x is FoodCatalogItem => Boolean(x))
      .slice(0, limit),
    status: res.status,
    latencyMs: res.latencyMs,
    blocked: false,
  };
}

const tevabariScraper: IsraeliFoodScraper = {
  meta: {
    id: 'tevabari',
    name: 'טבע בריא (חנות טבע ותזונת ספורט)',
    domain: 'tevabari.co.il',
    category: 'חנות טבע, דיאטה וחלבון',
    mode: 'hybrid',
    estimatedCatalogSize: 'מאות מוצרי דיאטה, רטבים וחלבון',
    description: 'רשת הבריאות ותזונת הספורט טבע בריא — פנקייק חלבון, רטבי זירו, חטיפי חלבון, ממרחים ותחליפי סוכר.',
    targetUrl: 'https://www.tevabari.co.il',
  },
  async checkHealth(prevSyncedCount = 0) {
    let res = await searchTevaBari('פנקייק', 4);
    if (!res.blocked && res.status >= 200 && res.status < 400 && res.items.length === 0) {
      res = await searchTevaBari('חלבון', 4);
    }
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאת גישה (${res.status}) ב-tevabari.co.il${res.error ? ` — ${res.error.slice(0, 90)}` : ''}`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'לא חולצו 4 ערכי מאקרו מהסלקטור .product-description בטבע בריא',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchTevaBari(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 36, maxRequests: 9 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startIdx = Math.max(0, Number(cursorState?.termIndex) || 0);
    const termBudget = Math.max(1, Math.min(16, opts.maxRequests ?? 9));
    const maxItems = Math.max(10, opts.maxItems ?? 70);
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    const uniqueLinks = new Map<string, string>();
    let consecutiveBlocked = 0;
    let idx = startIdx;

    while (idx < HEBREW_EXPANDED_CATALOG_TERMS.length && idx - startIdx < termBudget) {
      const q = HEBREW_EXPANDED_CATALOG_TERMS[idx];
      const r = await fetchTevaBariPage(
        `https://www.tevabari.co.il/index.php?option=com_virtuemart&view=category&search=true&keyword=${encodeURIComponent(
          q
        )}`
      );
      if (isAntiBotBlocked(r.status, r.text)) {
        consecutiveBlocked++;
        if (consecutiveBlocked >= 2) {
          return {
            items: [],
            nextCursor: { termIndex: idx },
            done: false,
            skippedPreFetch: 0,
            blocked: true,
          };
        }
      } else if (r.ok) {
        consecutiveBlocked = 0;
        const mainStart = r.text.indexOf('browse-view');
        const body = mainStart >= 0 ? r.text.slice(mainStart) : r.text;
        for (const m of matchAllList(
          body,
          /<div class="vm-details-button">\s*<a[^>]+href="([^"]+)"[^>]*title="([^"]+)"/gi
        )) {
          const fullUrl = m[1].startsWith('http')
            ? m[1]
            : `https://www.tevabari.co.il${m[1].startsWith('/') ? '' : '/'}${m[1]}`;
          if (!uniqueLinks.has(fullUrl)) uniqueLinks.set(fullUrl, decodeHtmlEntities(m[2]));
        }
      }
      idx++;
      await sleepMs(350);
    }

    const candidateUrls = Array.from(uniqueLinks.keys()).slice(0, maxItems);
    const compareMap = opts.loadCompareMap
      ? await opts.loadCompareMap({ sourceUrls: candidateUrls })
      : undefined;
    let skippedPreFetch = 0;
    const toFetch = candidateUrls.filter((u) => {
      if (collector.isIgnored(uniqueLinks.get(u))) {
        collector.noteIgnoredTitle();
        return false;
      }
      if (shouldSkipProductDetailFetch(compareMap?.get(u), { force: opts.force })) {
        skippedPreFetch++;
        return false;
      }
      return true;
    });

    const parsed = await mapConcurrent(toFetch, 2, async (u) => {
      await sleepMs(250);
      return scrapeTevaBariProduct(u, uniqueLinks.get(u));
    });
    const items: FoodCatalogItem[] = [];
    for (const p of parsed) {
      const okItem = collectHtmlScraperFailure(collector, 'tevabari', 'טבע בריא', p);
      if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
        items.push(okItem);
      } else if (okItem) {
        collector.noteIgnoredTitle();
      }
    }
    const done = idx >= HEBREW_EXPANDED_CATALOG_TERMS.length;
    return {
      items,
      nextCursor: { termIndex: done ? 0 : idx },
      done,
      skippedPreFetch,
      blocked: consecutiveBlocked >= 2,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 8. Fuder (fuder.co.il) — ~6,000 מוצרי מותגי סופרים בישראל (WP REST API + ACF)
// =============================================================================

interface FuderWpPost {
  id?: number;
  slug?: string;
  link?: string;
  modified?: string;
  title?: { rendered?: string };
  excerpt?: { rendered?: string };
  content?: { rendered?: string };
  _embedded?: {
    'wp:featuredmedia'?: Array<{
      source_url?: string;
      media_details?: {
        sizes?: Record<string, { source_url?: string }>;
      };
    }>;
  };
  acf?: {
    calories?: string | number | null;
    protein?: string | number | null;
    carbohydrates?: string | number | null;
    fat?: string | number | null;
    special_data?: Array<{
      s_name?: { label?: string; value?: string } | string;
    }> | null;
    synonyms?: Array<{ synonyms_text?: string }> | boolean | null;
  } | null;
}

function hasNumericMacroValue(raw: string | number | null | undefined): boolean {
  if (raw === undefined || raw === null) return false;
  const s = String(raw).trim();
  return s.length > 0 && /\d/.test(s);
}

function extractMetaTagContent(
  html: string,
  attrName: 'property' | 'name',
  attrVal: string
): string {
  const esc = attrVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mA = html.match(
    new RegExp(`<meta[^>]+${attrName}=["']${esc}["'][^>]+content=["']([^"']+)["']`, 'i')
  );
  if (mA?.[1]) return decodeHtmlEntities(mA[1]);
  const mB = html.match(
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${esc}["']`, 'i')
  );
  return mB?.[1] ? decodeHtmlEntities(mB[1]) : '';
}

function parseFuderSpecialDataUnits(
  specialData: NonNullable<FuderWpPost['acf']>['special_data']
): FoodUnit[] {
  const units: FoodUnit[] = [];
  if (!Array.isArray(specialData)) return units;
  for (const row of specialData) {
    const rawLabel =
      typeof row?.s_name === 'string'
        ? row.s_name
        : String(row?.s_name?.label || row?.s_name?.value || '');
    const stripped = decodeHtmlEntities(rawLabel)
      .replace(/^\s*\d+(?:[.,]\d+)?\s*:\s*/, '')
      .trim();
    if (!stripped) continue;
    const gMatch = stripped.match(
      /\((\d+(?:[.,]\d+)?)\s*(?:גרם|ג'|ג"|מ"ל|מל|מ'ל)\)/i
    );
    const grams = gMatch ? parseMacroNumber(gMatch[1]) : 0;
    if (grams > 0 && grams !== 100) {
      units.push({ label: stripped, grams });
    }
  }
  return units;
}

function parseFuderApiPost(post: FuderWpPost): FoodCatalogItem | null {
  const acf = post?.acf;
  if (
    !acf ||
    !hasNumericMacroValue(acf.calories) ||
    !hasNumericMacroValue(acf.protein) ||
    !hasNumericMacroValue(acf.carbohydrates) ||
    !hasNumericMacroValue(acf.fat)
  ) {
    return null;
  }

  const titleName = stripHtmlTags(post.title?.rendered || '').trim();
  if (!titleName) return null;

  const sourceUrl = String(post.link || '').trim() || 'https://www.fuder.co.il';
  const rawSlug =
    String(post.slug || '').trim() ||
    decodeURIComponent(sourceUrl.split('/foods/')[1] || '').replace(/\//g, '');
  const extractedUnits = parseFuderSpecialDataUnits(acf.special_data);
  const barcode = extractBarcodeFromText(
    `${post.excerpt?.rendered || ''} ${post.content?.rendered || ''}`
  );
  const units = mergeUniqueUnits(
    extractedUnits,
    inferSmartUnits(titleName, 'מוצרי סופרים')
  );

  const embeddedMedia = post._embedded?.['wp:featuredmedia']?.[0];
  const rawImage =
    embeddedMedia?.media_details?.sizes?.medium_large?.source_url ||
    embeddedMedia?.media_details?.sizes?.medium?.source_url ||
    embeddedMedia?.source_url;

  return makeCatalogItem({
    idSuffix: normalizeFoodKey(rawSlug || titleName).slice(0, 48),
    name: titleName,
    category: 'מותגי סופרים — Fuder',
    barcode,
    per100g: {
      calories: parseMacroNumber(acf.calories),
      protein: parseMacroNumber(acf.protein),
      carbs: parseMacroNumber(acf.carbohydrates),
      fat: parseMacroNumber(acf.fat),
    },
    units,
    sourceSiteId: 'fuder',
    sourceSiteName: 'Fuder מוצרי סופרים',
    sourceUrl,
    sourceImageUrl: normalizeHttpImageUrl(rawImage, sourceUrl),
    sourceLastmod: post.modified,
  });
}

async function scrapeFuderProductHtml(
  url: string,
  titleHint?: string
): Promise<{ item: FoodCatalogItem | null; status: number; latencyMs: number; blocked: boolean }> {
  const res = await fetchWithTimeout(url, { timeoutMs: 8500, retries: 1 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { item: null, status: res.status, latencyMs: res.latencyMs, blocked };
  }

  const ogTitle = extractMetaTagContent(res.text, 'property', 'og:title');
  const ogDesc = extractMetaTagContent(res.text, 'property', 'og:description');
  const metaDesc = extractMetaTagContent(res.text, 'name', 'description');

  const calMatch =
    ogTitle.match(/([\d.,]+)\s*קלוריות ל[-\s]?100/i) ||
    metaDesc.match(/ל[-\s]?100\s*גרם:\s*([\d.,]+)\s*קלוריות/i);
  const proMatch =
    ogDesc.match(/([\d.,]+)\s*גרם חלבון/i) ||
    metaDesc.match(/([\d.,]+)\s*גרם חלבון/i);
  const carbMatch =
    ogDesc.match(/([\d.,]+)\s*גרם פחמימות/i) ||
    metaDesc.match(/([\d.,]+)\s*גרם פחמימות/i);
  const fatMatch =
    ogDesc.match(/([\d.,]+)\s*גרם שומן/i) ||
    metaDesc.match(/([\d.,]+)\s*גרם שומן/i);

  if (!calMatch || !proMatch || !carbMatch || !fatMatch) {
    return { item: null, status: res.status, latencyMs: res.latencyMs, blocked: false };
  }

  const titleName = ogTitle.split('—')[0]?.trim() || stripHtmlTags(titleHint || '');
  const extractedUnits: FoodUnit[] = [];

  const portionAttrMatch = res.text.match(/data-fuder-portion=['"]([^'"]+)['"]/i);
  if (portionAttrMatch?.[1]) {
    try {
      const pJson = JSON.parse(decodeHtmlEntities(portionAttrMatch[1])) as {
        portions?: Array<{ label?: string; name?: string; grams?: number; weight?: number }>;
      };
      for (const p of pJson.portions || []) {
        const g = Math.round(Number(p.grams ?? p.weight) || 0);
        const lbl = String(p.label || p.name || '').trim();
        if (lbl && g > 0 && g !== 100) {
          extractedUnits.push({ label: `${lbl} (${g} גרם)`, grams: g });
        }
      }
    } catch {
      // ignore invalid portion json
    }
  }

  const pkgMatch = metaDesc.match(/\?\s*([^\(]+?)\s*\((\d+(?:[.,]\d+)?)\s*(?:גרם|מ"ל|מל)\)/);
  if (pkgMatch) {
    const pkgGrams = parseMacroNumber(pkgMatch[2]);
    if (pkgGrams > 0 && pkgGrams !== 100) {
      extractedUnits.push({ label: `${pkgMatch[1].trim()} (${pkgGrams} גרם)`, grams: pkgGrams });
    }
  }

  const barcode = extractBarcodeFromText(res.text);
  const units = mergeUniqueUnits(extractedUnits, inferSmartUnits(titleName, 'מוצרי סופרים'));

  const slug = decodeURIComponent(url.split('/foods/')[1] || '').replace(/\//g, '');
  const sourceImageUrl = extractImageUrlFromHtml(res.text, url, [
    /<img[^>]+class=["'][^"']*wp-post-image[^"']*["'][^>]+src=["']([^"']+)["']/i,
  ]);

  const item = makeCatalogItem({
    idSuffix: normalizeFoodKey(slug || titleName).slice(0, 48),
    name: titleName,
    category: 'מותגי סופרים — Fuder',
    barcode,
    per100g: {
      calories: parseMacroNumber(calMatch[1]),
      protein: parseMacroNumber(proMatch[1]),
      carbs: parseMacroNumber(carbMatch[1]),
      fat: parseMacroNumber(fatMatch[1]),
    },
    units,
    sourceSiteId: 'fuder',
    sourceSiteName: 'Fuder מוצרי סופרים',
    sourceUrl: url,
    sourceImageUrl,
  });

  return { item, status: res.status, latencyMs: res.latencyMs, blocked: false };
}

async function scrapeFuderProduct(
  url: string,
  titleHint?: string
): Promise<{ item: FoodCatalogItem | null; status: number; latencyMs: number; blocked: boolean }> {
  // ניסיון ראשון דרך WP REST API לפי slug (חוסך 429 Too Many Requests בדפי HTML)
  const slugSegment = url.split('/foods/')[1]?.split('/')[0]?.split('?')[0];
  if (slugSegment) {
    let decodedSlug = slugSegment;
    try {
      decodedSlug = decodeURIComponent(slugSegment);
    } catch {
      decodedSlug = slugSegment;
    }
    const apiUrl = `https://www.fuder.co.il/wp-json/wp/v2/foods?slug=${encodeURIComponent(
      decodedSlug
    )}`;
    const apiRes = await fetchWithTimeout(apiUrl, {
      timeoutMs: 8500,
      headers: { Accept: 'application/json' },
    });
    if (apiRes.ok) {
      try {
        const posts = JSON.parse(apiRes.text) as FuderWpPost[];
        const first = Array.isArray(posts) ? posts[0] : undefined;
        if (first) {
          const parsedApi = parseFuderApiPost(first);
          if (parsedApi) {
            return {
              item: parsedApi,
              status: apiRes.status,
              latencyMs: apiRes.latencyMs,
              blocked: false,
            };
          }
        }
      } catch {
        // fallback to HTML below
      }
    }
  }

  return scrapeFuderProductHtml(url, titleHint);
}

async function searchFuder(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  const apiUrl = `https://www.fuder.co.il/wp-json/wp/v2/foods?search=${encodeURIComponent(
    query
  )}&per_page=${Math.min(Math.max(limit * 2, 12), 24)}`;
  const res = await fetchWithTimeout(apiUrl, {
    timeoutMs: 9500,
    retries: 1,
    headers: { Accept: 'application/json' },
  });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  try {
    const posts = JSON.parse(res.text) as FuderWpPost[];
    const list = Array.isArray(posts) ? posts : [];
    const items: FoodCatalogItem[] = [];
    const remainingForHtml: FuderWpPost[] = [];

    for (const p of list) {
      const apiItem = parseFuderApiPost(p);
      if (apiItem) {
        items.push(apiItem);
        if (items.length >= limit) break;
      } else if (p.link) {
        remainingForHtml.push(p);
      }
    }

    let htmlStatus = res.status;
    let htmlBlocked = false;
    if (items.length < limit && remainingForHtml.length > 0) {
      for (const p of remainingForHtml.slice(0, 2)) {
        const htmlRes = await scrapeFuderProductHtml(p.link!, p.title?.rendered);
        if (htmlRes.item) {
          items.push(htmlRes.item);
          if (items.length >= limit) break;
        } else if (htmlRes.blocked || htmlRes.status >= 400 || htmlRes.status === 0) {
          htmlStatus = htmlRes.status;
          htmlBlocked = htmlRes.blocked;
          if (htmlRes.status === 429 || htmlRes.blocked) break;
        }
      }
    }

    return {
      items: items.slice(0, limit),
      status: items.length > 0 ? res.status : htmlStatus,
      latencyMs: res.latencyMs,
      blocked: items.length > 0 ? false : htmlBlocked,
    };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
}

const fuderScraper: IsraeliFoodScraper = {
  meta: {
    id: 'fuder',
    name: 'Fuder (6,000+ מוצרי סופרים)',
    domain: 'fuder.co.il',
    category: 'מאגר מותגי סופרים ישראלים',
    mode: 'hybrid',
    estimatedCatalogSize: '6,000+ מותגי סופרים (שופרסל, תנובה, שטראוס)',
    description: 'מאגר ענק של מוצרי מדף ומותגי פרטי-סופר בישראל כולל משקלי חבילה מלאים וערכי מאקרו מדויקים.',
    targetUrl: 'https://www.fuder.co.il',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchFuder('חלבון', 4);
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאת גישה (${res.status}) ב-fuder.co.il`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'לא חולצו 4 ערכי מאקרו מה-API ומתגיות ה-meta ב-Fuder',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchFuder(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxRequests: 2 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startPage = Math.max(1, Number(cursorState?.page) || 1);
    const maxPages = Math.max(1, Math.min(12, opts.maxRequests ?? 4));
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    const collected: FoodCatalogItem[] = [];
    let page = startPage;
    let done = false;

    for (let i = 0; i < maxPages; i++) {
      const res = await fetchWithTimeout(
        `https://www.fuder.co.il/wp-json/wp/v2/foods?_embed=wp:featuredmedia&per_page=100&page=${page}`,
        {
          timeoutMs: 11500,
          retries: 1,
          headers: { Accept: 'application/json' },
        }
      );
      if (res.status === 400 || res.status === 404) {
        done = true;
        break;
      }
      if (!res.ok) break;
      try {
        const posts = JSON.parse(res.text) as FuderWpPost[];
        if (!Array.isArray(posts) || posts.length === 0) {
          done = true;
          break;
        }
        for (const p of posts) {
          const rawTitle = stripHtmlTags(p.title?.rendered || '').trim();
          if (rawTitle && collector.isIgnored(rawTitle)) {
            collector.noteIgnoredTitle();
            continue;
          }
          const item = parseFuderApiPost(p);
          if (item) {
            if (collector.isIgnored(item.name, item.brand)) {
              collector.noteIgnoredTitle();
            } else {
              collected.push(item);
            }
            continue;
          }

          const acf = p.acf;
          const parseField = (raw: string | number | null | undefined) =>
            hasNumericMacroValue(raw) ? parseMacroNumber(raw) : null;
          const extractedMacros = {
            calories: parseField(acf?.calories),
            protein: parseField(acf?.protein),
            carbs: parseField(acf?.carbohydrates),
            fat: parseField(acf?.fat),
          };
          const sourceUrl = String(p.link || '').trim() || undefined;
          const embeddedMedia = p._embedded?.['wp:featuredmedia']?.[0];
          const rawImage =
            embeddedMedia?.media_details?.sizes?.medium_large?.source_url ||
            embeddedMedia?.media_details?.sizes?.medium?.source_url ||
            embeddedMedia?.source_url;
          const rawNutritionRows = acf
            ? [
                { label: 'קלוריות (ACF)', valueText: String(acf.calories ?? '—') },
                { label: 'חלבון (ACF)', valueText: String(acf.protein ?? '—') },
                { label: 'פחמימות (ACF)', valueText: String(acf.carbohydrates ?? '—') },
                { label: 'שומן (ACF)', valueText: String(acf.fat ?? '—') },
              ]
            : undefined;
          collector.record({
            sourceSiteId: 'fuder',
            sourceSiteName: 'Fuder מוצרי סופרים',
            reason: acf ? classifyRejectedMacrosReason(extractedMacros) : 'no_nutrition_block',
            title: rawTitle || String(p.slug || p.id || 'פוסט ללא כותרת'),
            productCode: p.id ? String(p.id) : p.slug || undefined,
            barcode: extractBarcodeFromText(`${p.excerpt?.rendered || ''} ${p.content?.rendered || ''}`),
            categoryText: 'מותגי סופרים — Fuder',
            sourceUrl,
            sourceImageUrl: normalizeHttpImageUrl(rawImage, sourceUrl || 'https://www.fuder.co.il'),
            httpStatus: res.status,
            extractedMacros: acf ? extractedMacros : undefined,
            rawNutritionRows,
            rawPageSnippet: stripHtmlTags(p.excerpt?.rendered || p.content?.rendered || '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 480) || undefined,
          });
        }
        if (posts.length < 100) {
          done = true;
          break;
        }
        page++;
        await sleepMs(180);
      } catch {
        break;
      }
    }
    return {
      items: collected,
      nextCursor: { page: done ? 1 : page },
      done,
      skippedPreFetch: 0,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 9. FoodGroups (foodgroups.co.il) — 402+ מוצרי מדף מרשתות השיווק והמחלבות
// =============================================================================

async function scrapeFoodGroupsProduct(
  url: string,
  titleHint?: string,
  extra?: { imageHint?: string; lastmod?: string }
): Promise<HtmlScrapeOutcome> {
  const res = await fetchWithTimeout(url, { timeoutMs: 8500 });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return finishHtmlScrape(null, res, url, blocked, {
      titleHint,
      imageHint: extra?.imageHint,
    });
  }

  let calories = NaN;
  let protein = NaN;
  let carbs = NaN;
  let fat = NaN;

  for (const m of matchAllList(
    res.text,
    /nutritional-value">\s*<div>\s*([^<]+?)(?:<span[\s\S]*?<\/span>)?\s*<\/div>\s*<div>\s*(\d+(?:[.,]\d+)?)\s*<\/div>/gi
  )) {
    const label = decodeHtmlEntities(m[1]).trim();
    const val = parseMacroNumber(m[2]);
    if (!Number.isFinite(val)) continue;
    if (label.includes('אנרגיה') || label.includes('קלוריות')) calories = val;
    else if (label.includes('חלבונים')) protein = val;
    else if (label.includes('פחמימות')) carbs = val;
    else if (label.includes('שומנים')) fat = val;
  }

  const partialMacros = {
    calories: Number.isFinite(calories) ? calories : null,
    protein: Number.isFinite(protein) ? protein : null,
    carbs: Number.isFinite(carbs) ? carbs : null,
    fat: Number.isFinite(fat) ? fat : null,
  };

  if (!Number.isFinite(calories) || !Number.isFinite(protein) || !Number.isFinite(carbs) || !Number.isFinite(fat)) {
    return finishHtmlScrape(null, res, url, false, {
      titleHint,
      imageHint: extra?.imageHint,
      extractedMacros: partialMacros,
    });
  }

  const h1 = res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitle = res.text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const name = (stripHtmlTags(h1?.[1] || '') || decodeHtmlEntities(ogTitle?.[1] || '') || stripHtmlTags(titleHint || '')).trim();
  const slug = decodeURIComponent(url.split('/product/')[1] || '').replace(/\//g, '');
  const barcode = extractBarcodeFromText(res.text);
  const doseMatches = matchAllList(
    res.text,
    /מדידה לפי מינון של\s*(\d+(?:[.,]\d+)?)\s*(?:גרם|מ"ל|מל|ג)/gi
  )
    .map((m) => Math.round(parseMacroNumber(m[1])))
    .filter((g) => g > 0 && g !== 100);
  const doseUnits: FoodUnit[] = doseMatches.map((g) => ({
    label: `אריזה / מנה (${g} גרם)`,
    grams: g,
  }));
  const pkgFromTitle = extractPackageGramsFromText(name);
  if (pkgFromTitle && pkgFromTitle !== 100) {
    doseUnits.unshift({ label: `חבילה (${pkgFromTitle} גרם)`, grams: pkgFromTitle });
  }
  const units = mergeUniqueUnits(doseUnits, inferSmartUnits(name, 'FoodGroups'));

  const sourceImageUrl =
    normalizeHttpImageUrl(extra?.imageHint, url) ||
    extractImageUrlFromHtml(res.text, url, [
      /<img[^>]+class=["'][^"']*wp-post-image[^"']*["'][^>]+src=["']([^"']+)["']/i,
    ]);

  const item = makeCatalogItem({
    idSuffix: normalizeFoodKey(slug || name).slice(0, 46),
    name,
    category: 'מוצרי מדף — FoodGroups',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units,
    sourceSiteId: 'foodgroups',
    sourceSiteName: 'FoodGroups',
    sourceUrl: url,
    sourceImageUrl,
    sourceLastmod: extra?.lastmod,
  });

  return finishHtmlScrape(item, res, url, false, {
    titleHint: name,
    imageHint: sourceImageUrl,
    extractedMacros: partialMacros,
  });
}

async function searchFoodGroups(query: string, limit = 6): Promise<{
  items: FoodCatalogItem[];
  status: number;
  latencyMs: number;
  blocked: boolean;
}> {
  const apiUrl = `https://foodgroups.co.il/wp-json/wp/v2/product?search=${encodeURIComponent(
    query
  )}&per_page=${Math.min(limit + 2, 10)}`;
  const res = await fetchWithTimeout(apiUrl, {
    timeoutMs: 8500,
    headers: { Accept: 'application/json' },
  });
  const blocked = isAntiBotBlocked(res.status, res.text);
  if (blocked || !res.ok) {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked };
  }

  try {
    const posts = JSON.parse(res.text) as Array<{ link?: string; title?: { rendered?: string } }>;
    const valid = (Array.isArray(posts) ? posts : []).filter((p) => p.link).slice(0, limit);
    const parsed = await mapConcurrent(valid, 4, (p) => scrapeFoodGroupsProduct(p.link!, p.title?.rendered));
    return {
      items: parsed.map((p) => p.item).filter((x): x is FoodCatalogItem => Boolean(x)),
      status: res.status,
      latencyMs: res.latencyMs,
      blocked: false,
    };
  } catch {
    return { items: [], status: res.status, latencyMs: res.latencyMs, blocked: false };
  }
}

const foodgroupsScraper: IsraeliFoodScraper = {
  meta: {
    id: 'foodgroups',
    name: 'FoodGroups (מוצרי מדף בסופרים)',
    domain: 'foodgroups.co.il',
    category: 'מוצרי סופרים ומחלבות',
    mode: 'hybrid',
    estimatedCatalogSize: '402+ מוצרי מדף ומותגים',
    description: 'קטלוג ישראלי של מוצרי חלב, יוגורט חלבון PRO, לחמים וגבינות מרשתות השיווק.',
    targetUrl: 'https://foodgroups.co.il',
  },
  async checkHealth(prevSyncedCount = 0) {
    const res = await searchFoodGroups('קוטג', 4);
    if (res.blocked || res.status < 200 || res.status >= 400) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        `שגיאת גישה (${res.status}) ב-foodgroups.co.il`,
        prevSyncedCount,
        res.blocked
      );
    }
    if (res.items.length === 0) {
      return buildBrokenHealth(
        this.meta,
        res.status,
        res.latencyMs,
        'לא חולצו ערכי .nutritional-value מ-FoodGroups',
        prevSyncedCount
      );
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: res.items.length,
      syncedCatalogCount: prevSyncedCount,
      sample: res.items[0],
    });
  },
  async searchLive(query, limit = 6) {
    const res = await searchFoodGroups(query, limit);
    return res.items;
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxRequests: 1 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    const startPage = Math.max(1, Number(cursorState?.page) || 1);
    const maxPages = Math.max(1, Math.min(6, opts.maxRequests ?? 3));
    const collector = new SkippedSampleCollector(opts.ignoredSet);
    const items: FoodCatalogItem[] = [];
    let skippedPreFetch = 0;
    let page = startPage;
    let done = false;

    for (let i = 0; i < maxPages; i++) {
      const res = await fetchWithTimeout(
        `https://foodgroups.co.il/wp-json/wp/v2/product?_embed=wp:featuredmedia&per_page=100&page=${page}`,
        { timeoutMs: 9500, headers: { Accept: 'application/json' } }
      );
      if (res.status === 400 || res.status === 404) {
        done = true;
        break;
      }
      if (!res.ok) break;
      try {
        const posts = JSON.parse(res.text) as Array<{
          link?: string;
          modified?: string;
          title?: { rendered?: string };
          _embedded?: { 'wp:featuredmedia'?: Array<{ source_url?: string }> };
        }>;
        if (!Array.isArray(posts) || posts.length === 0) {
          done = true;
          break;
        }
        const links = posts.map((p) => p.link).filter((u): u is string => Boolean(u));
        const compareMap = opts.loadCompareMap
          ? await opts.loadCompareMap({ sourceUrls: links })
          : undefined;
        const toFetch: typeof posts = [];
        for (const p of posts) {
          if (!p.link) continue;
          const cleanTitle = stripHtmlTags(p.title?.rendered || '').trim();
          if (cleanTitle && collector.isIgnored(cleanTitle)) {
            collector.noteIgnoredTitle();
            continue;
          }
          if (shouldSkipProductDetailFetch(compareMap?.get(p.link), { candidateLastmod: p.modified, force: opts.force })) {
            skippedPreFetch++;
          } else {
            toFetch.push(p);
          }
        }
        const parsed = await mapConcurrent(toFetch, 5, (p) =>
          scrapeFoodGroupsProduct(p.link!, p.title?.rendered, {
            imageHint: p._embedded?.['wp:featuredmedia']?.[0]?.source_url,
            lastmod: p.modified,
          })
        );
        for (const pr of parsed) {
          const okItem = collectHtmlScraperFailure(collector, 'foodgroups', 'FoodGroups', pr);
          if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
            items.push(okItem);
          } else if (okItem) {
            collector.noteIgnoredTitle();
          }
        }
        if (posts.length < 100) {
          done = true;
          break;
        }
        page++;
      } catch {
        break;
      }
    }

    return {
      items,
      nextCursor: { page: done ? 1 : page },
      done,
      skippedPreFetch,
      ...collector.toPageDiagFields(),
    };
  },
};

// =============================================================================
// 8. מחלבות טרה (tara.co.il) — 89 מוצרי חלב, קוטג', יוגורט ו-GO חלבון
// =============================================================================

async function runPaginatedSitemapSync(params: {
  sourceSiteId: string;
  sourceSiteName: string;
  brandHint?: string;
  sitemapUrl: string;
  filterUrl: (url: string) => boolean;
  parseHtml: (html: string, url: string, lastmod?: string) => FoodCatalogItem | null;
  cursorState: Record<string, unknown>;
  opts?: ScraperPageSyncOptions;
}): Promise<ScraperPageSyncResult> {
  const opts = params.opts || {};
  const collector = new SkippedSampleCollector(opts.ignoredSet);
  const headers: Record<string, string> = {};
  const prevEtag = typeof params.cursorState?.sitemapEtag === 'string' ? params.cursorState.sitemapEtag : '';
  const startIdx = Math.max(0, Number(params.cursorState?.index) || 0);
  if (!opts.force && startIdx === 0 && prevEtag) {
    headers['If-None-Match'] = prevEtag;
  }

  const sm = await fetchWithTimeout(params.sitemapUrl, { timeoutMs: 9500, headers });
  if (sm.notModified) {
    return {
      items: [],
      nextCursor: { index: 0, sitemapEtag: sm.etag || prevEtag },
      done: true,
      skippedPreFetch: 0,
    };
  }
  if (!sm.ok) {
    return {
      items: [],
      nextCursor: params.cursorState || {},
      done: false,
      skippedPreFetch: 0,
      blocked: isAntiBotBlocked(sm.status, sm.text),
      error: sm.error || `HTTP ${sm.status}`,
    };
  }

  const allEntries = parseXmlSitemapEntries(sm.text).filter((e) => params.filterUrl(e.url));
  const sliceSize = Math.max(10, Math.min(120, opts.maxItems ?? 45));
  const batchEntries = allEntries.slice(startIdx, startIdx + sliceSize);
  const nextIdx = startIdx + batchEntries.length;
  const done = nextIdx >= allEntries.length;

  let skippedPreFetch = 0;
  let toFetch = batchEntries;
  if (batchEntries.length > 0 && opts.loadCompareMap) {
    const compareMap = await opts.loadCompareMap({
      sourceUrls: batchEntries.map((e) => e.url),
    });
    toFetch = batchEntries.filter((e) => {
      if (
        shouldSkipProductDetailFetch(compareMap.get(e.url), {
          candidateLastmod: e.lastmod,
          force: opts.force,
        })
      ) {
        skippedPreFetch++;
        return false;
      }
      return true;
    });
  }

  const outcomes = await mapConcurrent(toFetch, 3, async (entry) => {
    await sleepMs(200);
    const r = await fetchWithTimeout(entry.url, { timeoutMs: 8000 });
    const blocked = isAntiBotBlocked(r.status, r.text);
    if (blocked || !r.ok) {
      return finishHtmlScrape(null, r, entry.url, blocked, {
        brandHint: params.brandHint,
      });
    }
    const item = params.parseHtml(r.text, entry.url, entry.lastmod);
    return finishHtmlScrape(item, r, entry.url, false, {
      titleHint: item?.name,
      brandHint: item?.brand || params.brandHint,
      imageHint: item?.sourceImageUrl,
    });
  });

  const items: FoodCatalogItem[] = [];
  for (const outcome of outcomes) {
    const okItem = collectHtmlScraperFailure(
      collector,
      params.sourceSiteId,
      params.sourceSiteName,
      outcome
    );
    if (okItem && !collector.isIgnored(okItem.name, okItem.brand)) {
      items.push(okItem);
    } else if (okItem) {
      collector.noteIgnoredTitle();
    }
  }

  return {
    items,
    nextCursor: {
      index: done ? 0 : nextIdx,
      ...(sm.etag ? { sitemapEtag: sm.etag } : {}),
    },
    done,
    skippedPreFetch,
    totalEstimatedInSource: allEntries.length,
    ...collector.toPageDiagFields(),
  };
}

function parseTaraProductHtml(
  html: string,
  url: string,
  lastmod?: string
): FoodCatalogItem | null {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const name = stripHtmlTags(h1?.[1] || titleMatch?.[1] || '')
    .replace(/\s*[-|]\s*(?:טרה|מחלבת טרה).*$/i, '')
    .trim();

  const pair = (labelPattern: string) => {
    const m = html.match(
      new RegExp(`<span[^>]*>[^<]*${labelPattern}[^<]*<\\/span>\\s*<span[^>]*>([^<]+)<\\/span>`, 'i')
    );
    return m ? parseMacroNumber(m[1]) : NaN;
  };

  const calories = pair('אנרגיה');
  const fat = pair('סך השומנים');
  const carbs = pair('סך הפחמימות');
  const protein = pair('חלבונים');

  if (!Number.isFinite(calories) || !Number.isFinite(fat) || !Number.isFinite(carbs) || !Number.isFinite(protein)) {
    return null;
  }

  const barcode = extractBarcodeFromText(html);
  const pkgFromNameOrHtml = extractPackageGramsFromText(name) || extractPackageGramsFromText(html.slice(0, 4000));
  const units = mergeUniqueUnits(
    pkgFromNameOrHtml && pkgFromNameOrHtml !== 100
      ? [{ label: `אריזה שלמה (${pkgFromNameOrHtml} גרם)`, grams: pkgFromNameOrHtml }]
      : [],
    inferSmartUnits(name, 'מוצרי חלב וחלבון')
  );
  const sourceImageUrl = extractImageUrlFromHtml(html, url, [
    /<div[^>]*class=["'][^"']*product[_-]?img[^"']*["'][\s\S]{0,500}?<img[^>]+src=["']([^"']+)["']/i,
  ]);

  return makeCatalogItem({
    idSuffix: normalizeFoodKey(name).slice(0, 42),
    name,
    brand: 'טרה',
    category: 'מוצרי חלב וחלבון',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units,
    sourceSiteId: 'tara',
    sourceSiteName: 'מחלבות טרה',
    sourceUrl: url,
    sourceImageUrl,
    sourceLastmod: lastmod,
  });
}

const taraScraper: IsraeliFoodScraper = {
  meta: {
    id: 'tara',
    name: 'מחלבות טרה',
    domain: 'tara.co.il',
    category: 'מחלבה ומוצרי חלבון',
    mode: 'sync',
    estimatedCatalogSize: '89 מוצרי חלב',
    description: 'קטלוג מחלבות טרה: חלב, שוקו, קוטג׳, גבינות, יוגורט יווני ו-GO חלבון.',
    targetUrl: 'https://www.tara.co.il/sitemap.xml',
  },
  async checkHealth(prevSyncedCount = 0) {
    const testUrl = 'https://www.tara.co.il/%D7%9E%D7%95%D7%A6%D7%A8%D7%99%D7%9D/%D7%92%D7%91%D7%99%D7%A0%D7%95%D7%AA-%D7%9C%D7%91%D7%A0%D7%95%D7%AA/%D7%A7%D7%95%D7%98%D7%92+5+%D7%90%D7%97%D7%95%D7%96+%D7%90%D7%91%D7%90.html';
    const res = await fetchWithTimeout(testUrl, { timeoutMs: 8500 });
    const blocked = isAntiBotBlocked(res.status, res.text);
    if (blocked || !res.ok) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאה (${res.status}) בטעינת מוצר טרה`, prevSyncedCount, blocked);
    }
    const sample = parseTaraProductHtml(res.text, testUrl);
    if (!sample) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'טבלת .ingredients_data ב-tara.co.il לא זוהתה', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: 1,
      syncedCatalogCount: prevSyncedCount,
      sample,
    });
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 65 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    return runPaginatedSitemapSync({
      sourceSiteId: 'tara',
      sourceSiteName: 'מחלבות טרה',
      brandHint: 'טרה',
      sitemapUrl: 'https://www.tara.co.il/sitemap.xml',
      filterUrl: (u) => {
        try {
          const dec = decodeURIComponent(u);
          return dec.includes('/מוצרים/') && dec.endsWith('.html');
        } catch {
          return false;
        }
      },
      parseHtml: parseTaraProductHtml,
      cursorState,
      opts,
    });
  },
};

// =============================================================================
// 9. מאפיית ברמן (berman.co.il) — לחמים, פיתות ולחמניות
// =============================================================================

function parseBermanProductHtml(
  html: string,
  url: string,
  lastmod?: string
): FoodCatalogItem | null {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const name = stripHtmlTags(h1?.[1] || titleMatch?.[1] || '')
    .replace(/\s*[-|]\s*(?:מאפיית ברמן|ברמן).*$/i, '')
    .trim();

  const thVal = (label: string) => {
    const m = html.match(new RegExp(`<th[^>]*>[^<]*${label}[^<]*<\\/th>\\s*<td[^>]*>([^<]+)<\\/td>`, 'i'));
    return m ? parseMacroNumber(m[1]) : NaN;
  };

  const calories = thVal('אנרגיה');
  const fat = thVal('סך השומנים');
  const carbs = thVal('סך הפחמימות');
  const protein = thVal('חלבונים');

  if (!Number.isFinite(calories) || !Number.isFinite(fat) || !Number.isFinite(carbs) || !Number.isFinite(protein)) {
    return null;
  }

  const barcode = extractBarcodeFromText(html);
  const pkgFromHtml = extractPackageGramsFromText(name);
  const units = mergeUniqueUnits(
    pkgFromHtml && pkgFromHtml !== 100
      ? [{ label: `חבילה שלמה (${pkgFromHtml} גרם)`, grams: pkgFromHtml }]
      : [],
    inferSmartUnits(name, 'לחמים ומאפים')
  );
  const sourceImageUrl = extractImageUrlFromHtml(html, url, [
    /<div[^>]*class=["'][^"']*woocommerce-product-gallery__image[^"']*["'][\s\S]{0,400}?<img[^>]+src=["']([^"']+)["']/i,
    /<img[^>]+class=["'][^"']*wp-post-image[^"']*["'][^>]+src=["']([^"']+)["']/i,
  ]);

  return makeCatalogItem({
    idSuffix: normalizeFoodKey(name).slice(0, 42),
    name,
    brand: 'מאפיית ברמן',
    category: 'לחמים ומאפים',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units,
    sourceSiteId: 'berman',
    sourceSiteName: 'ברמן',
    sourceUrl: url,
    sourceImageUrl,
    sourceLastmod: lastmod,
  });
}

const bermanScraper: IsraeliFoodScraper = {
  meta: {
    id: 'berman',
    name: 'מאפיית ברמן',
    domain: 'berman.co.il',
    category: 'לחמים ומאפים',
    mode: 'sync',
    estimatedCatalogSize: '56 מוצרי מאפה',
    description: 'קטלוג לחמים, לחם כוסמין, לחם קל, פיתות ולחמניות של מאפיית ברמן.',
    targetUrl: 'https://berman.co.il/product-sitemap.xml',
  },
  async checkHealth(prevSyncedCount = 0) {
    const testUrl = 'https://berman.co.il/product/%d7%9c%d7%97%d7%9d-%d7%90%d7%97%d7%99%d7%93-%d7%a4%d7%a8%d7%95%d7%a1/';
    const res = await fetchWithTimeout(testUrl, { timeoutMs: 8500 });
    const blocked = isAntiBotBlocked(res.status, res.text);
    if (blocked || !res.ok) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, `שגיאה (${res.status}) בטעינת מוצר ברמן`, prevSyncedCount, blocked);
    }
    const sample = parseBermanProductHtml(res.text, testUrl);
    if (!sample) {
      return buildBrokenHealth(this.meta, res.status, res.latencyMs, 'טבלת .food-energy__table ב-berman.co.il השתנתה', prevSyncedCount);
    }
    return buildHealthResult(this.meta, {
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      itemsExtracted: 1,
      syncedCatalogCount: prevSyncedCount,
      sample,
    });
  },
  async syncCatalog() {
    const r = await this.syncCatalogPage!({}, { maxItems: 60 });
    return r.items;
  },
  async syncCatalogPage(cursorState, opts = {}) {
    return runPaginatedSitemapSync({
      sourceSiteId: 'berman',
      sourceSiteName: 'ברמן',
      brandHint: 'מאפיית ברמן',
      sitemapUrl: 'https://berman.co.il/product-sitemap.xml',
      filterUrl: (u) => !u.includes('/en/product/'),
      parseHtml: parseBermanProductHtml,
      cursorState,
      opts,
    });
  },
};

export const ISRAELI_SCRAPERS: IsraeliFoodScraper[] = [
  victoryScraper,
  nizatScraper,
  tevabariScraper,
  fuderScraper,
  foodgroupsScraper,
  sugatScraper,
  taraScraper,
  bermanScraper,
  foodsDictionaryScraper,
  foodikScraper,
  netogreenScraper,
  mohGovScraper,
];

export function getScraperById(id: string): IsraeliFoodScraper | undefined {
  return ISRAELI_SCRAPERS.find((s) => s.meta.id === id);
}

/**
 * שולף מוצרי מדף ישראליים מאומתים עם ברקוד ו-4 ערכי מאקרו מלאים מ-Open Food Facts Israel (9,300+ מוצרים).
 * משמש להזנת טבלת food_catalog_items ב-Supabase ישירות מהענן ללא חסימת WAF.
 */
export async function fetchOpenFoodFactsIsraelItems(
  pages = 5,
  pageSize = 60,
  startPage = 1
): Promise<FoodCatalogItem[]> {
  const res = await syncOpenFoodFactsIsraelPage(
    { page: startPage },
    { maxRequests: Math.max(1, pages), maxItems: Math.max(20, pages * pageSize) }
  );
  return res.items;
}

/**
 * Open Food Facts answers heavy search queries with transient 503/429 (verified from the Hetzner worker:
 * the first request fails, the same request ~10s later succeeds). Retry with a long backoff.
 * `cache: 'default'` matters too: 'no-store' sends `Cache-Control: no-cache`, which OFF rejects outright.
 */
export const offRetryConfig = {
  delaysMs: [4_000, 10_000, 20_000] as number[],
  /** OFF documents ~10 search requests/minute per IP; stay under it across pages AND rounds. */
  minIntervalMs: 6_500,
  /**
   * Page sizes, largest first. Verified from the Hetzner worker: OFF rejects 100 and 50 with an immediate 503
   * (HTML error page) while 25 returns 200, so 25 is the default and 10 is the fallback.
   * On fallback the same item offset is kept (floor division may re-read a few items; upserts are idempotent).
   */
  pageSizes: [25, 10] as number[],
};
let lastOffRequestAt = 0;

const OFF_SEARCH_FIELDS =
  'code,product_name_he,product_name,brands,stores,serving_quantity,product_quantity,quantity,nutriments,image_front_small_url,image_front_url,last_modified_t';

function buildOffSearchUrl(page: number, pageSize: number): string {
  return `https://world.openfoodfacts.org/api/v2/search?countries_tags_en=israel&sort_by=unique_scans_n&page_size=${pageSize}&page=${page}&fields=${OFF_SEARCH_FIELDS}`;
}

/**
 * Fetches one OFF search page. If the current page size keeps failing (transient 503/401/429 after backoff),
 * falls back to smaller page sizes at the SAME item offset. The (possibly reduced) size and the converted page
 * index are returned so the caller continues consistently and persists them in the cursor.
 */
async function fetchOffSearchAdaptive(
  page: number,
  pageSize: number
): Promise<{ res: Awaited<ReturnType<typeof fetchWithTimeout>>; page: number; pageSize: number }> {
  const sizes = offRetryConfig.pageSizes;
  const startIdx = Math.max(0, sizes.indexOf(pageSize));
  const offset = (page - 1) * pageSize;
  let last: Awaited<ReturnType<typeof fetchWithTimeout>> | undefined;
  let usedPage = page;
  let usedSize = pageSize;
  for (let idx = startIdx; idx < sizes.length; idx++) {
    usedSize = sizes[idx];
    usedPage = Math.floor(offset / usedSize) + 1;
    const isLast = idx === sizes.length - 1;
    // Don't burn the whole backoff ladder on every size; the last size gets the full one.
    const delays = isLast ? offRetryConfig.delaysMs : offRetryConfig.delaysMs.slice(0, 2);
    last = await fetchOffSearchWithBackoff(buildOffSearchUrl(usedPage, usedSize), delays);
    if (last.ok) break;
    const transient = isOffTransientStatus(last.status);
    if (!transient) break;
  }
  return { res: last as Awaited<ReturnType<typeof fetchWithTimeout>>, page: usedPage, pageSize: usedSize };
}

function isOffTransientStatus(status: number): boolean {
  // OFF signals throttling with 503/429 and (observed) 401 on search; treat all as transient.
  return status === 0 || status === 401 || status === 429 || (status >= 500 && status < 600);
}

async function fetchOffSearchWithBackoff(
  url: string,
  delays: number[] = offRetryConfig.delaysMs
): Promise<Awaited<ReturnType<typeof fetchWithTimeout>>> {
  let res = await offSearchOnce(url);
  for (const delay of delays) {
    if (res.ok || !isOffTransientStatus(res.status)) break;
    await sleepMs(delay);
    res = await offSearchOnce(url);
  }
  return res;
}

async function offSearchOnce(url: string) {
  const wait = lastOffRequestAt + offRetryConfig.minIntervalMs - Date.now();
  if (wait > 0) await sleepMs(wait);
  lastOffRequestAt = Date.now();
  return fetchWithTimeout(url, {
    timeoutMs: 20_000,
    cache: 'default',
    headers: {
      'User-Agent': SPOT_OFF_USER_AGENT,
      Accept: 'application/json',
    },
  });
}

export async function syncOpenFoodFactsIsraelPage(
  cursorState: Record<string, unknown> = {},
  opts: ScraperPageSyncOptions = {}
): Promise<ScraperPageSyncResult> {
  let startPage = Math.max(1, Number(cursorState?.page) || 1);
  const cursorSize = Number(cursorState?.pageSize);
  // A cursor saved before adaptive sizing (page only) meant 100 items per page: keep its item offset.
  let pageSize = offRetryConfig.pageSizes.includes(cursorSize)
    ? cursorSize
    : cursorState?.page !== undefined && !Number.isFinite(cursorSize)
      ? 100
      : offRetryConfig.pageSizes[0];
  const maxPages = Math.max(1, Math.min(10, opts.maxRequests ?? 5));
  const collector = new SkippedSampleCollector(opts.ignoredSet);
  const collected: FoodCatalogItem[] = [];
  let page = startPage;
  let totalCount = 0;
  let done = false;

  for (let i = 0; i < maxPages; i++) {
    const fetched = await fetchOffSearchAdaptive(page, pageSize);
    const res = fetched.res;
    if (fetched.pageSize !== pageSize) {
      // fell back to a smaller page size: keep the converted offset and stay on the reduced size
      if (i === 0) startPage = fetched.page;
      page = fetched.page;
      pageSize = fetched.pageSize;
    }
    if (!res.ok) {
      // Nothing fetched yet in this step: report the failure (e.g. OFF 503/429 for this IP) instead of
      // returning an empty "success" that makes the worker loop through dozens of useless rounds.
      if (collected.length === 0 && i === 0) {
        return {
          items: [],
          nextCursor: { page: startPage, pageSize },
          done: false,
          skippedPreFetch: 0,
          error: `Open Food Facts HTTP ${res.status || 0}${res.error ? ` (${res.error})` : ''}`,
        };
      }
      break;
    }

    try {
      const data = JSON.parse(res.text) as {
        count?: number;
        products?: Array<{
          code?: string;
          product_name_he?: string;
          product_name?: string;
          brands?: string;
          stores?: string;
          serving_quantity?: number | string;
          product_quantity?: number | string;
          quantity?: string;
          image_front_small_url?: string;
          image_front_url?: string;
          last_modified_t?: number | string;
          nutriments?: Record<string, unknown>;
        }>;
      };
      if (typeof data.count === 'number' && data.count > 0) {
        totalCount = data.count;
      }
      const list = Array.isArray(data.products) ? data.products : [];
      if (list.length === 0) {
        done = true;
        break;
      }

      for (const p of list) {
        const code = String(p.code || '').replace(/[^0-9]/g, '');
        const rawName = String(p.product_name_he || p.product_name || '').trim();
        const nut = p.nutriments || {};
        const calRaw = nut['energy-kcal_100g'];
        const proRaw = nut.proteins_100g;
        const carbRaw = nut.carbohydrates_100g;
        const fatRaw = nut.fat_100g;

        const rawBrand = String(p.brands || '').split(',')[0]?.trim();
        const resolvedOffBrand = rawName
          ? extractRealBrandFromProduct({
              explicitBrand: rawBrand,
              productName: rawName,
              sourceSiteId: 'openfoodfacts',
            })
          : rawBrand || undefined;

        if (rawName && collector.isIgnored(rawName, resolvedOffBrand)) {
          collector.noteIgnoredTitle();
          continue;
        }

        const extractedMacros = {
          calories: typeof calRaw === 'number' && Number.isFinite(calRaw) ? calRaw : null,
          protein: typeof proRaw === 'number' && Number.isFinite(proRaw) ? proRaw : null,
          carbs: typeof carbRaw === 'number' && Number.isFinite(carbRaw) ? carbRaw : null,
          fat: typeof fatRaw === 'number' && Number.isFinite(fatRaw) ? fatRaw : null,
        };
        const offUrl = code ? `https://world.openfoodfacts.org/product/${code}` : undefined;
        const offImageUrl = normalizeHttpImageUrl(p.image_front_small_url || p.image_front_url);
        const buildOffRawRows = (): Array<{ label: string; valueText: string }> => {
          const rows: Array<{ label: string; valueText: string }> = [];
          const addRow = (label: string, v: unknown, suffix = '') => {
            if (v !== undefined && v !== null && String(v).trim() !== '') {
              rows.push({ label, valueText: `${v}${suffix}` });
            }
          };
          addRow('אנרגיה (kcal/100g)', nut['energy-kcal_100g'], ' קק״ל');
          addRow('אנרגיה (kJ/100g)', nut['energy-kj_100g'], ' kJ');
          addRow('חלבונים (100g)', nut.proteins_100g, ' גרם');
          addRow('פחמימות (100g)', nut.carbohydrates_100g, ' גרם');
          addRow('סוכרים (100g)', nut.sugars_100g, ' גרם');
          addRow('שומנים (100g)', nut.fat_100g, ' גרם');
          addRow('נתרן/מלח (100g)', nut.salt_100g, ' גרם');
          return rows;
        };

        if (
          !code ||
          !rawName ||
          typeof calRaw !== 'number' ||
          typeof proRaw !== 'number' ||
          typeof carbRaw !== 'number' ||
          typeof fatRaw !== 'number'
        ) {
          const fallbackTitle = rawName || (code ? `ברקוד ${code}` : '');
          if (fallbackTitle) {
            collector.record({
              sourceSiteId: 'openfoodfacts',
              sourceSiteName: 'Open Food Facts ישראל',
              reason: !rawName || !code ? 'parse_error' : classifyRejectedMacrosReason(extractedMacros),
              title: fallbackTitle,
              productCode: code || undefined,
              barcode: code || undefined,
              brand: resolvedOffBrand,
              categoryText: p.stores ? String(p.stores).slice(0, 140) : 'Open Food Facts ישראל',
              packageText: p.quantity ? String(p.quantity).slice(0, 140) : undefined,
              sourceUrl: offUrl,
              sourceImageUrl: offImageUrl,
              httpStatus: res.status,
              extractedMacros,
              rawNutritionRows: buildOffRawRows(),
              detailError: !rawName ? 'שם מוצר חסר ב-OpenFoodFacts' : !code ? 'ברקוד חסר' : undefined,
            });
          }
          continue;
        }

        const displayName =
          resolvedOffBrand && !rawName.includes(resolvedOffBrand)
            ? `${rawName} — ${resolvedOffBrand}`
            : rawName;
        if (collector.isIgnored(displayName, resolvedOffBrand)) {
          collector.noteIgnoredTitle();
          continue;
        }

        const extraUnits: FoodUnit[] = [];
        const srvG = Number(p.serving_quantity);
        if (Number.isFinite(srvG) && srvG > 5 && srvG < 1000 && srvG !== 100) {
          extraUnits.push({ label: `מנה (${Math.round(srvG)} גרם)`, grams: Math.round(srvG) });
        }
        const rawPkg = Number(p.product_quantity);
        const pkgG =
          (Number.isFinite(rawPkg) && rawPkg > 5 && rawPkg <= 5000 ? Math.round(rawPkg) : null) ||
          extractPackageGramsFromText(String(p.quantity || ''));
        if (pkgG && pkgG !== 100) {
          extraUnits.push({ label: `חבילה שלמה (${pkgG} גרם)`, grams: pkgG });
        }
        const units = mergeUniqueUnits(
          extraUnits,
          inferSmartUnits(displayName, p.stores || 'Open Food Facts ישראל')
        );

        const item = makeCatalogItem({
          idSuffix: code,
          name: displayName,
          brand: resolvedOffBrand,
          category: p.stores ? `ברקוד וסופרים (${String(p.stores).slice(0, 36)})` : 'ברקוד וסופרים — ישראל',
          barcode: code,
          per100g: { calories: calRaw, protein: proRaw, carbs: carbRaw, fat: fatRaw },
          units,
          sourceSiteId: 'openfoodfacts',
          sourceSiteName: 'Open Food Facts ישראל',
          sourceUrl: `https://world.openfoodfacts.org/product/${code}`,
          sourceImageUrl: offImageUrl,
          sourceLastmod: p.last_modified_t ? String(p.last_modified_t) : undefined,
          legacySource: 'openfoodfacts',
        });
        if (item) {
          collected.push(item);
        } else {
          collector.record({
            sourceSiteId: 'openfoodfacts',
            sourceSiteName: 'Open Food Facts ישראל',
            reason: classifyRejectedMacrosReason(extractedMacros),
            title: displayName,
            productCode: code,
            barcode: code,
            brand: resolvedOffBrand,
            categoryText: p.stores ? String(p.stores).slice(0, 140) : 'Open Food Facts ישראל',
            packageText: p.quantity ? String(p.quantity).slice(0, 140) : undefined,
            sourceUrl: offUrl,
            sourceImageUrl: offImageUrl,
            httpStatus: res.status,
            extractedMacros,
            rawNutritionRows: buildOffRawRows(),
          });
        }
      }

      if (list.length < pageSize) {
        done = true;
        break;
      }
      page++;
      await sleepMs(220);
    } catch {
      break;
    }
  }

  return {
    items: collected,
    nextCursor: done ? { page: 1 } : { page, pageSize },
    done,
    skippedPreFetch: 0,
    totalEstimatedInSource: totalCount || undefined,
    ...collector.toPageDiagFields(),
  };
}

/**
 * שליפת פרטי מוצר בשופרסל אונליין ישירות מדף מוצר / ברקוד P_{code}.
 */
async function scrapeShufersalProductPage(url: string, codeHint?: string): Promise<FoodCatalogItem | null> {
  const res = await fetchWithTimeout(url, { timeoutMs: 7500 });
  if (!res.ok || isAntiBotBlocked(res.status, res.text)) return null;

  const nlStart = res.text.indexOf('nutritionListTitle');
  if (nlStart < 0) return null;
  const block = res.text.slice(nlStart, nlStart + 6500);
  const subInfo = stripHtmlTags(block.match(/<div class="subInfo">([\s\S]*?)<\/div>/i)?.[1] || '');
  if (subInfo && !/100/.test(subInfo)) {
    return null;
  }

  let calories = NaN;
  let protein = NaN;
  let carbs = NaN;
  let fat = NaN;
  for (const m of matchAllList(
    block,
    /<div class="nutritionItem">[\s\S]*?<div class="number[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/div>[\s\S]*?<div class="text">([^<]+)<\/div>/gi
  )) {
    const val = parseMacroNumber(m[1] || m[2]);
    const label = stripHtmlTags(m[3]);
    if (!Number.isFinite(val)) continue;
    if (label === 'אנרגיה' || label === 'קלוריות') calories = val;
    else if (label === 'חלבונים' || label === 'חלבון') protein = val;
    else if (label === 'פחמימות' || label === 'סך הפחמימות') carbs = val;
    else if (label === 'שומנים' || label === 'שומן' || label === 'סך השומנים') fat = val;
  }
  if (!Number.isFinite(calories) || !Number.isFinite(protein) || !Number.isFinite(carbs) || !Number.isFinite(fat)) {
    return null;
  }

  const h1 = res.text.match(/<h1[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1]
    || res.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
    || '';
  const ogTitle = res.text.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
  const name = stripHtmlTags(h1 || ogTitle).replace(/\s*[-|]\s*שופרסל.*$/i, '').trim();
  if (!name) return null;

  const barcode =
    extractBarcodeFromText(res.text) ||
    (codeHint ? codeHint.replace(/[^0-9]/g, '') : undefined);
  const smallSizeText = res.text.match(/<div class="smallText[^"]*">([\s\S]*?)<\/div>/i)?.[1] || '';
  const subTitleHtml = res.text.match(/<h2[^>]*class=["'][^"']*subTitle[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '';
  const subBrandPart = stripHtmlTags(subTitleHtml).split('|').slice(1).pop()?.trim();
  const pkgGrams =
    extractPackageGramsFromText(smallSizeText) ||
    extractPackageGramsFromText(name);
  const isLiquid = /מ"ל|מל|מ״ל|ליטר/.test(`${subInfo} ${smallSizeText} ${name}`);
  const units = mergeUniqueUnits(
    pkgGrams && pkgGrams !== 100
      ? [{ label: `אריזה שלמה (${pkgGrams} ${isLiquid ? 'מ״ל' : 'גרם'})`, grams: pkgGrams }]
      : [],
    inferSmartUnits(name, 'שופרסל אונליין')
  );

  const sourceImageUrl = extractImageUrlFromHtml(res.text, url, [
    /<div[^>]*class=["'][^"']*imgContainer[^"']*["'][\s\S]{0,400}?<img[^>]+src=["']([^"']+)["']/i,
    /<img[^>]+class=["'][^"']*pic[^"']*["'][^>]+src=["']([^"']+)["']/i,
  ]);

  return makeCatalogItem({
    idSuffix: codeHint ? `P_${codeHint}` : normalizeFoodKey(name).slice(0, 40),
    name,
    brand: subBrandPart || undefined,
    category: 'סופרמרקט שופרסל',
    barcode,
    per100g: { calories, protein, carbs, fat },
    units,
    sourceSiteId: 'shufersal',
    sourceSiteName: 'שופרסל אונליין',
    sourceUrl: url,
    sourceImageUrl,
  });
}

/**
 * Which Victory search hit (if any) is the product for `barcode`: only an exact barcode match.
 * Victory's site search answers an unknown barcode with *some* product (observed in production:
 * a different product of the same brand), and the former "first hit" fallback showed that wrong
 * product as if it were the scan. A hit without a scraped barcode is not trusted either, for the
 * same reason; better "not found" (with the add-as-personal-product action) than a wrong product.
 */
export function pickVictoryBarcodeMatch(
  items: FoodCatalogItem[],
  barcode: string
): FoodCatalogItem | null {
  return items.find((i) => barcodesEqual(i.barcode, barcode)) || null;
}

/**
 * Live lookup in Israeli retailers (Victory + Shufersal) when the barcode is not in the DB yet.
 * Returns EVERY retailer hit (they are different sources and may disagree on values).
 * Victory hits are filtered with pickVictoryBarcodeMatch (never a product with a different barcode).
 */
export type RetailerBarcodeDiag = {
  victoryStatus: number | null;
  victoryBlocked: boolean;
  victoryHits: number;
  victoryMatched: boolean;
  shufersalFound: boolean;
};

export async function lookupRetailersByBarcodeLive(
  barcode: string
): Promise<{ items: FoodCatalogItem[]; lookalikes: FoodCatalogItem[]; diag: RetailerBarcodeDiag }> {
  const clean = barcode.replace(/[^0-9]/g, '');
  const diag: RetailerBarcodeDiag = {
    victoryStatus: null,
    victoryBlocked: false,
    victoryHits: 0,
    victoryMatched: false,
    shufersalFound: false,
  };
  if (clean.length < 6) return { items: [], lookalikes: [], diag };

  const [victoryRes, shufersalRes] = await Promise.all([
    searchVictory(clean, 3)
      .then((r) => {
        diag.victoryStatus = r.status;
        diag.victoryBlocked = r.blocked;
        return r.items;
      })
      .catch(() => [] as FoodCatalogItem[]),
    scrapeShufersalProductPage(
      `https://www.shufersal.co.il/online/he/p/P_${encodeURIComponent(clean)}`,
      clean
    ).catch(() => null),
  ]);

  const out: FoodCatalogItem[] = [];
  diag.victoryHits = victoryRes.length;
  const victoryMatch = pickVictoryBarcodeMatch(victoryRes, clean);
  if (victoryMatch) {
    diag.victoryMatched = true;
    out.push(victoryMatch.barcode ? victoryMatch : { ...victoryMatch, barcode: clean });
  }
  if (shufersalRes) {
    diag.shufersalFound = true;
    out.push(shufersalRes.barcode ? shufersalRes : { ...shufersalRes, barcode: clean });
  }
  // Victory hits that are NOT this barcode (typically other products of the same brand) are useful
  // as "similar products" when nothing matches, but must never be presented as the scan.
  const lookalikes = victoryRes.filter((i) => i !== victoryMatch);
  return { items: out, lookalikes, diag };
}

/**
 * העשרה עצלה למוצר קיים מתוך כתובת המקור שלו (משיכת ברקוד ומידות אריזה עדכניות מהסקרייפר).
 */
export async function enrichCatalogItemFromSourceUrl(item: FoodCatalogItem): Promise<FoodCatalogItem> {
  if (!item?.sourceUrl) return item;

  // הגנת SSRF קפדנית: אימות דומיין מאושר ו-HTTPS בלבד לפני כל פנייה לרשת
  const verifiedUrl = assertAllowedScraperUrl(item.sourceUrl, item.sourceSiteId);
  const host = verifiedUrl.hostname.toLowerCase();
  const isHost = (domain: string) => host === domain || host.endsWith(`.${domain}`);

  try {
    let fresh: FoodCatalogItem | null = null;
    if (item.sourceSiteId === 'victory' || isHost('victoryonline.co.il')) {
      if (!isHost('victoryonline.co.il')) throw new Error('דומיין אינו תואם ויקטורי');
      fresh = (await scrapeVictoryProduct(verifiedUrl.toString())).item;
    } else if (item.sourceSiteId === 'nizat' || isHost('nizat.com')) {
      if (!isHost('nizat.com')) throw new Error('דומיין אינו תואם ניצת');
      const m = verifiedUrl.search.match(/prodid=(\d+)/i);
      if (m?.[1]) fresh = (await scrapeNizatProduct(m[1], item.name)).item;
    } else if (item.sourceSiteId === 'fuder' || isHost('fuder.co.il')) {
      if (!isHost('fuder.co.il')) throw new Error('דומיין אינו תואם Fuder');
      fresh = (await scrapeFuderProduct(verifiedUrl.toString(), item.name)).item;
    } else if (item.sourceSiteId === 'foodgroups' || isHost('foodgroups.co.il')) {
      if (!isHost('foodgroups.co.il')) throw new Error('דומיין אינו תואם FoodGroups');
      fresh = (await scrapeFoodGroupsProduct(verifiedUrl.toString(), item.name)).item;
    } else if (item.sourceSiteId === 'sugat' || isHost('sugat.com')) {
      if (!isHost('sugat.com')) throw new Error('דומיין אינו תואם סוגת');
      fresh = (await scrapeSugatProduct(verifiedUrl.toString(), item.name)).item;
    } else if (item.sourceSiteId === 'tevabari' || isHost('tevabari.co.il')) {
      if (!isHost('tevabari.co.il')) throw new Error('דומיין אינו תואם טבע בריא');
      fresh = (await scrapeTevaBariProduct(verifiedUrl.toString(), item.name)).item;
    } else if (item.sourceSiteId === 'shufersal' || isHost('shufersal.co.il')) {
      if (!isHost('shufersal.co.il')) throw new Error('דומיין אינו תואם שופרסל');
      const codeM = item.id.match(/^shufersal-P_(\d+)/i);
      fresh = await scrapeShufersalProductPage(verifiedUrl.toString(), codeM?.[1]);
    } else if (
      (item.sourceSiteId === 'openfoodfacts' || isHost('openfoodfacts.org')) &&
      item.barcode &&
      /^[0-9]{6,16}$/.test(item.barcode)
    ) {
      const offRes = await fetchWithTimeout(
        `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(item.barcode)}.json`,
        {
          timeoutMs: 4500,
          redirect: 'manual',
          headers: { 'User-Agent': SPOT_OFF_USER_AGENT },
        }
      );
      if (offRes.ok) {
        const j = JSON.parse(offRes.text);
        const p = j?.product;
        const rawPkg = Number(p?.product_quantity);
        const pkgG =
          (Number.isFinite(rawPkg) && rawPkg > 5 && rawPkg <= 5000 ? Math.round(rawPkg) : null) ||
          extractPackageGramsFromText(String(p?.quantity || ''));
        const srvG = Number(p?.serving_quantity);
        const offUnits: FoodUnit[] = [];
        if (pkgG && pkgG !== 100) offUnits.push({ label: `חבילה שלמה (${pkgG} גרם)`, grams: pkgG });
        if (Number.isFinite(srvG) && srvG > 5 && srvG < 1000 && srvG !== 100) {
          offUnits.push({ label: `מנה (${Math.round(srvG)} גרם)`, grams: Math.round(srvG) });
        }
        if (offUnits.length > 0 || p?.image_front_small_url || p?.image_front_url) {
          const sourceImageUrl =
            normalizeHttpImageUrl(p?.image_front_small_url || p?.image_front_url) ||
            item.sourceImageUrl;
          return {
            ...item,
            ...(sourceImageUrl ? { sourceImageUrl } : {}),
            units: offUnits.length > 0 ? mergeUniqueUnits(offUnits, item.units) : item.units,
            updatedAt: new Date().toISOString(),
          };
        }
      }
    }

    if (!fresh) return item;
    const mergedUnits = mergeUniqueUnits(fresh.units, item.units);
    const barcode = fresh.barcode || item.barcode;
    const resolvedBrand = extractRealBrandFromProduct({
      explicitBrand: fresh.brand || item.brand,
      productName: item.name,
      sourceSiteId: item.sourceSiteId,
    });
    const sourceImageUrl = fresh.sourceImageUrl || item.sourceImageUrl;
    return {
      ...item,
      ...(barcode ? { barcode } : {}),
      ...(resolvedBrand ? { brand: resolvedBrand } : {}),
      ...(sourceImageUrl ? { sourceImageUrl } : {}),
      units: mergedUnits,
      updatedAt: new Date().toISOString(),
    };
  } catch {
    return item;
  }
}
