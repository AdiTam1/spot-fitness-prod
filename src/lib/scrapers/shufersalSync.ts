import { FoodCatalogItem, ScraperSkippedSampleEntry, ScraperSkipReason } from '@/types/nutrition';
import {
  decodeHtmlEntities,
  extractBarcodeFromText,
  extractPackageGramsFromText,
  fetchWithTimeout,
  inferSmartUnits,
  isAntiBotBlocked,
  isValidMacroSet,
  mapConcurrent,
  matchAllList,
  mergeUniqueUnits,
  parseMacroNumber,
  roundMacros,
  sleepMs,
  stripHtmlTags,
} from './helpers';
import {
  extractImageUrlFromHtml,
  normalizeHttpImageUrl,
  shouldSkipProductDetailFetch,
} from './catalogHash';
import {
  makeCatalogItem,
  ScraperPageSyncOptions,
  ScraperPageSyncResult,
} from './israeliScrapers';
import {
  buildSkippedSampleKey,
  isProductTitleIgnored,
  normalizeIgnoredProductTitle,
  SCRAPER_SKIPPED_REASON_LABELS,
} from './titleFilter';

export const SHUFERSAL_SOURCE_ID = 'shufersal' as const;
export const SHUFERSAL_SOURCE_NAME = 'שופרסל אונליין';

/** Same list as scripts/seed-shufersal.mjs — one cursor step walks it term by term. */
export const SHUFERSAL_SEARCH_TERMS: readonly string[] = [
  'קוטג', 'גבינה לבנה', 'גבינה צהובה', 'גבינה מלוחה', 'יוגורט חלבון', 'יוגורט', 'חלב',
  'משקה חלבון', 'מעדן', 'שמנת', 'חמאה', 'ביצים', 'חטיף חלבון', 'טונה', 'סלמון', 'דגים',
  'חזה עוף', 'שניצל', 'הודו', 'בשר טחון', 'נקניק', 'לחם', 'לחם קל', 'לחמניות', 'פיתה',
  'טורטיה', 'פריכיות', 'קרקרים', 'פסטה', 'פתיתים', 'קוסקוס', 'אורז', 'קינואה', 'עדשים',
  'שעועית', 'חומוס', 'טחינה', 'טופו', 'שיבולת שועל', 'דגני בוקר', 'גרנולה', 'חמאת בוטנים',
  'ממרח', 'ריבה', 'דבש', 'אגוזים', 'שקדים', 'שוקולד', 'עוגיות', 'במבה', 'שופרסל',
  'שופרסל green', 'רוטב', 'שמן זית', 'גלידה', 'משקה סויה', 'משקה שקדים',
];

/** Short, popular queries used only for the access probe. */
const SHUFERSAL_PROBE_TERMS: readonly string[] = ['חלב', 'לחם', 'יוגורט', 'ביצים'];

export const SHUFERSAL_PROBE_ATTEMPTS = 3;
export const SHUFERSAL_BLOCK_RETRY_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 6000;
const MAX_PAGES_PER_TERM = 2;
const MAX_SAMPLES_PER_REASON = 30;

export const SHUFERSAL_BLOCKED_MESSAGE =
  'שופרסל חסום לשרת חו״ל כרגע (WAF) — ינוסה שוב אוטומטית בסבב הבא / זמין דרך הסקריפט הביתי';

export interface ShufersalSyncOptions extends ScraperPageSyncOptions {
  ignoredTitleSet?: ReadonlySet<string>;
  /** Test hooks */
  terms?: readonly string[];
  probeAttempts?: number;
  blockCooldownMs?: number;
  nowMs?: number;
}

export type ShufersalProbeOutcome = 'ok' | 'blocked' | 'error' | 'empty';

export interface ShufersalProbeResult {
  open: boolean;
  attempts: Array<{ term: string; status: number; outcome: ShufersalProbeOutcome }>;
}

interface ShufersalSearchResult {
  code?: string;
  name?: string;
  summary?: string;
  brandName?: string;
  manufacturer?: string;
  ean?: string;
  baseProduct?: string;
  baseProductImageUrl?: string;
  imageUrl?: string;
  images?: Array<{ url?: string }>;
  categories?: Array<{ name?: string }>;
}

interface Candidate {
  code: string;
  name: string;
  summary: string;
  brandName: string;
  categoryText: string;
  searchTerm: string;
  ean: string;
  imageUrl: string;
}

function searchUrl(term: string, page: number): string {
  return `https://www.shufersal.co.il/online/he/search/results?q=${encodeURIComponent(term)}&page=${page}&format=json`;
}

function productUrl(code: string): string {
  return `https://www.shufersal.co.il/online/he/p/${encodeURIComponent(code)}`;
}

async function searchOnce(
  term: string,
  page: number,
  timeoutMs: number
): Promise<{ outcome: ShufersalProbeOutcome; status: number; results: ShufersalSearchResult[] }> {
  const res = await fetchWithTimeout(searchUrl(term, page), {
    timeoutMs,
    headers: { Accept: 'application/json' },
  });
  if (isAntiBotBlocked(res.status, res.text)) {
    return { outcome: 'blocked', status: res.status, results: [] };
  }
  if (!res.ok) {
    // status 0 = timeout / network failure (typical for geo-blocked IPs)
    return { outcome: res.status === 0 ? 'blocked' : 'error', status: res.status, results: [] };
  }
  try {
    const json = JSON.parse(res.text) as { results?: ShufersalSearchResult[] };
    const list = Array.isArray(json.results)
      ? json.results.filter((r) => r && r.code && r.name)
      : [];
    return { outcome: list.length > 0 ? 'ok' : 'empty', status: res.status, results: list };
  } catch {
    // HTML challenge page served with 200
    return { outcome: 'blocked', status: res.status, results: [] };
  }
}

/**
 * Probe: a few parallel single-shot searches. The site is "open" if at least one
 * returns real candidates. All blocked / timeout / empty => closed.
 */
export async function probeShufersalAccess(
  attempts = SHUFERSAL_PROBE_ATTEMPTS
): Promise<ShufersalProbeResult> {
  const terms = SHUFERSAL_PROBE_TERMS.slice(0, Math.max(1, Math.min(4, attempts)));
  const settled = await Promise.all(
    terms.map(async (term) => {
      try {
        const r = await searchOnce(term, 0, PROBE_TIMEOUT_MS);
        return { term, status: r.status, outcome: r.outcome };
      } catch {
        return { term, status: 0, outcome: 'error' as ShufersalProbeOutcome };
      }
    })
  );
  return { open: settled.some((a) => a.outcome === 'ok'), attempts: settled };
}

function parseCursor(raw: Record<string, unknown>) {
  const termIndex = Math.max(0, Math.floor(Number(raw?.termIndex) || 0));
  const page = Math.max(0, Math.floor(Number(raw?.page) || 0));
  const blockedAt = typeof raw?.blockedAt === 'string' ? raw.blockedAt : '';
  return { termIndex, page, blockedAt };
}

function blockedResult(
  state: { termIndex: number; page: number },
  nowMs: number,
  detail: string,
  total: number,
  blockedAtIso?: string
): ScraperPageSyncResult {
  const nowIso = new Date(nowMs).toISOString();
  const title = `${SHUFERSAL_SOURCE_NAME} — חסום משרת חו״ל (ינוסה שוב אוטומטית)`;
  const sample: ScraperSkippedSampleEntry = {
    sampleKey: buildSkippedSampleKey(SHUFERSAL_SOURCE_ID, 'waf_blocked', 'foreign-ip-block'),
    sourceSiteId: SHUFERSAL_SOURCE_ID,
    sourceSiteName: SHUFERSAL_SOURCE_NAME,
    reason: 'waf_blocked',
    reasonLabelHe: SCRAPER_SKIPPED_REASON_LABELS.waf_blocked,
    title,
    normalizedTitle: normalizeIgnoredProductTitle(title),
    detailError: detail.slice(0, 300),
    firstSeenAt: nowIso,
    lastSeenAt: nowIso,
    seenCount: 1,
  };
  return {
    items: [],
    nextCursor: { ...state, blockedAt: blockedAtIso || nowIso },
    done: false,
    skippedPreFetch: 0,
    blocked: true,
    softBlocked: true,
    softBlockedMessage: SHUFERSAL_BLOCKED_MESSAGE,
    totalEstimatedInSource: total,
    diagnostics: { reasonCounts: { waf_blocked: 1 }, samples: [sample] },
    ignoredSkippedCount: 0,
  };
}

function extractNutrition(html: string) {
  const nlStart = html.indexOf('nutritionListTitle');
  if (nlStart < 0) return null;
  const block = html.slice(nlStart, nlStart + 7000);
  const subInfo = decodeHtmlEntities(block.match(/<div class="subInfo">([\s\S]*?)<\/div>/i)?.[1] || '');
  let calories = NaN;
  let protein = NaN;
  let carbs = NaN;
  let fat = NaN;
  const rows: Array<{ label: string; valueText: string }> = [];
  for (const m of matchAllList(
    block,
    /<div class="nutritionItem">[\s\S]*?<div class="number[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/div>[\s\S]*?<div class="text">([^<]+)<\/div>/gi
  )) {
    const rawNum = decodeHtmlEntities(m[1] || m[2]).trim();
    const val = parseMacroNumber(rawNum);
    const label = decodeHtmlEntities(m[3]);
    if (label && rows.length < 16) rows.push({ label, valueText: rawNum || '—' });
    if (!Number.isFinite(val)) continue;
    if (label === 'אנרגיה' || label === 'קלוריות') calories = val;
    else if (label === 'חלבונים' || label === 'חלבון') protein = val;
    else if (label === 'פחמימות' || label === 'סך הפחמימות') carbs = val;
    else if (label === 'שומנים' || label === 'שומן' || label === 'סך השומנים') fat = val;
  }
  return { block, subInfo, calories, protein, carbs, fat, rows };
}

/**
 * One checkpoint step for Shufersal. Cursor: { termIndex, page, blockedAt? }.
 * Never throws for a blocked site — returns blocked+softBlocked so the cycle moves on.
 */
export async function syncShufersalCatalogPage(
  cursorState: Record<string, unknown> = {},
  opts: ShufersalSyncOptions = {}
): Promise<ScraperPageSyncResult> {
  const terms = opts.terms && opts.terms.length > 0 ? opts.terms : SHUFERSAL_SEARCH_TERMS;
  const nowMs = opts.nowMs ?? Date.now();
  const cooldownMs = opts.blockCooldownMs ?? SHUFERSAL_BLOCK_RETRY_MS;
  const ignoredSet = opts.ignoredTitleSet || new Set<string>();
  const state = parseCursor(cursorState);
  const total = terms.length;

  // 1) Cooldown after a recent block: no HTTP at all (force bypasses).
  if (state.blockedAt && !opts.force) {
    const blockedMs = Date.parse(state.blockedAt);
    if (Number.isFinite(blockedMs) && nowMs - blockedMs >= 0 && nowMs - blockedMs < cooldownMs) {
      return blockedResult(
        state,
        nowMs,
        `מחוץ לחלון ניסיון חוזר (${Math.round(cooldownMs / 3600_000)} שעות) — לא נשלחו בקשות`,
        total,
        state.blockedAt
      );
    }
  }

  // 2) Probe at the start of a cycle, and whenever the previous run was blocked.
  const atCycleStart = state.termIndex === 0 && state.page === 0;
  if (atCycleStart || state.blockedAt) {
    const probe = await probeShufersalAccess(opts.probeAttempts ?? SHUFERSAL_PROBE_ATTEMPTS);
    if (!probe.open) {
      const detail = probe.attempts
        .map((a) => `${a.term}:${a.outcome}${a.status ? `(${a.status})` : ''}`)
        .join(', ');
      return blockedResult(state, nowMs, `Probe נחסם בכל הניסיונות — ${detail}`, total);
    }
  }

  // 3) Paged harvest.
  const maxRequests = Math.max(1, Math.min(10, opts.maxRequests ?? 4));
  const maxItems = Math.max(1, opts.maxItems ?? 80);
  const candidates = new Map<string, Candidate>();
  let ignoredSkipped = 0;
  let termIndex = state.termIndex;
  let page = state.page;
  let blockedMidway = false;

  for (let req = 0; req < maxRequests && termIndex < terms.length; req++) {
    if (candidates.size >= maxItems) break;
    const term = terms[termIndex];
    const r = await searchOnce(term, page, 10_000);
    if (r.outcome === 'blocked') {
      blockedMidway = true;
      break;
    }
    if (r.outcome === 'ok') {
      for (const item of r.results) {
        const code = String(item.code);
        const cleanName = decodeHtmlEntities(String(item.name));
        const brandName = decodeHtmlEntities(String(item.brandName || item.manufacturer || ''));
        // Ignored-title rules are enforced BEFORE any product page is fetched.
        if (isProductTitleIgnored(cleanName, ignoredSet, brandName)) {
          ignoredSkipped++;
          continue;
        }
        if (candidates.has(code)) continue;
        const codeDigits = code.replace(/^P_/i, '').replace(/[^0-9]/g, '');
        const baseDigits = String(item.baseProduct || '').replace(/^P_/i, '').replace(/[^0-9]/g, '');
        const ean =
          (item.ean ? String(item.ean).replace(/[^0-9]/g, '') : '') ||
          (codeDigits.length >= 6 ? codeDigits : '') ||
          (baseDigits.length >= 6 ? baseDigits : '');
        candidates.set(code, {
          code,
          name: cleanName,
          summary: item.summary ? decodeHtmlEntities(item.summary) : '',
          brandName,
          categoryText: Array.isArray(item.categories)
            ? item.categories.map((c) => decodeHtmlEntities(c?.name || '')).filter(Boolean).join(' > ')
            : '',
          searchTerm: term,
          ean,
          imageUrl:
            (typeof item.baseProductImageUrl === 'string' && item.baseProductImageUrl) ||
            (typeof item.imageUrl === 'string' && item.imageUrl) ||
            (Array.isArray(item.images) && typeof item.images[0]?.url === 'string' && item.images[0].url) ||
            '',
        });
      }
    }
    // advance cursor: next page of same term, or next term when exhausted
    if (r.outcome === 'ok' && page + 1 < MAX_PAGES_PER_TERM) {
      page++;
    } else {
      termIndex++;
      page = 0;
    }
    await sleepMs(150);
  }

  const reasonCounts: Record<string, number> = {};
  const samplesByReason = new Map<string, ScraperSkippedSampleEntry[]>();
  const nowIso = new Date(nowMs).toISOString();
  const record = (
    reason: ScraperSkipReason,
    c: Candidate,
    title: string,
    extra: Partial<ScraperSkippedSampleEntry> & { url: string }
  ) => {
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
    const bucket = samplesByReason.get(reason) || [];
    samplesByReason.set(reason, bucket);
    if (bucket.length >= MAX_SAMPLES_PER_REASON || !title.trim()) return;
    bucket.push({
      sampleKey: buildSkippedSampleKey(SHUFERSAL_SOURCE_ID, reason, c.code),
      sourceSiteId: SHUFERSAL_SOURCE_ID,
      sourceSiteName: SHUFERSAL_SOURCE_NAME,
      reason,
      reasonLabelHe: SCRAPER_SKIPPED_REASON_LABELS[reason],
      title: title.trim(),
      normalizedTitle: normalizeIgnoredProductTitle(title),
      searchTerm: c.searchTerm,
      productCode: c.code,
      sourceUrl: extra.url,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      seenCount: 1,
      ...extra,
    });
  };

  // 4) Layer-1 skip (already complete & fresh in DB), then detail fetch.
  const all = Array.from(candidates.values());
  let skippedPreFetch = 0;
  let toFetch = all;
  if (opts.loadCompareMap && all.length > 0) {
    const compare = await opts.loadCompareMap({ sourceUrls: all.map((c) => productUrl(c.code)) });
    toFetch = [];
    for (const c of all) {
      if (shouldSkipProductDetailFetch(compare.get(productUrl(c.code)), { force: opts.force })) {
        skippedPreFetch++;
      } else {
        toFetch.push(c);
      }
    }
  }

  let detailBlocked = 0;
  const parsed = await mapConcurrent(toFetch, 3, async (c): Promise<FoodCatalogItem | null> => {
    await sleepMs(120);
    const url = productUrl(c.code);
    const res = await fetchWithTimeout(url, { timeoutMs: 10_000, retries: 1 });
    const html = res.text || '';

    const pageTitle =
      decodeHtmlEntities(
        stripHtmlTags(
          html.match(/<h1[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
            html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
            html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
            ''
        )
      )
        .replace(/\s*[-|]\s*שופרסל.*$/i, '')
        .trim() || c.name;
    const subTitleHtml =
      html.match(/<h2[^>]*class=["'][^"']*subTitle[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '';
    const brand =
      c.brandName ||
      stripHtmlTags(subTitleHtml).split('|').slice(1).pop()?.trim() ||
      '';

    // Re-check ignore rules against the real page title too.
    if (isProductTitleIgnored(pageTitle, ignoredSet, brand)) {
      ignoredSkipped++;
      return null;
    }

    const blocked = isAntiBotBlocked(res.status, html);
    if (!res.ok || blocked) {
      if (blocked || res.status === 0) detailBlocked++;
      record(blocked || res.status === 0 ? 'waf_blocked' : 'http_error', c, pageTitle, {
        url,
        httpStatus: res.status,
        detailError: `HTTP ${res.status}`,
      });
      return null;
    }

    const nut = extractNutrition(html);
    if (!nut) {
      record('no_nutrition_block', c, pageTitle, { url, httpStatus: res.status });
      return null;
    }
    const macrosOut = {
      calories: Number.isFinite(nut.calories) ? nut.calories : null,
      protein: Number.isFinite(nut.protein) ? nut.protein : null,
      carbs: Number.isFinite(nut.carbs) ? nut.carbs : null,
      fat: Number.isFinite(nut.fat) ? nut.fat : null,
    };
    if (nut.subInfo && !/100/.test(nut.subInfo)) {
      record('not_per_100g', c, pageTitle, {
        url,
        httpStatus: res.status,
        subInfoText: nut.subInfo,
        extractedMacros: macrosOut,
        rawNutritionRows: nut.rows,
      });
      return null;
    }
    if (
      !Number.isFinite(nut.calories) ||
      !Number.isFinite(nut.protein) ||
      !Number.isFinite(nut.carbs) ||
      !Number.isFinite(nut.fat)
    ) {
      record('missing_macro_labels', c, pageTitle, {
        url,
        httpStatus: res.status,
        extractedMacros: macrosOut,
        rawNutritionRows: nut.rows,
      });
      return null;
    }
    const per100g = roundMacros({
      calories: nut.calories,
      protein: nut.protein,
      carbs: nut.carbs,
      fat: nut.fat,
    });
    if (per100g.calories === 0 && per100g.protein === 0 && per100g.carbs === 0 && per100g.fat === 0) {
      record('zero_calories_product', c, pageTitle, { url, httpStatus: res.status, extractedMacros: per100g });
      return null;
    }
    if (!isValidMacroSet(per100g)) {
      record('invalid_macro_values', c, pageTitle, { url, httpStatus: res.status, extractedMacros: per100g });
      return null;
    }

    const smallText = decodeHtmlEntities(
      html.match(/<div[^>]*class=["'][^"']*smallText[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || ''
    );
    const fullName = c.brandName && !c.name.includes(c.brandName) ? `${c.name} — ${c.brandName}` : c.name;
    const isLiquid = /מ"ל|מל|מ״ל|ליטר/.test(`${nut.subInfo} ${smallText} ${c.summary}`);
    const pkgGrams = extractPackageGramsFromText(`${smallText} ${c.summary} ${c.name}`);
    const units = mergeUniqueUnits(
      pkgGrams && pkgGrams !== 100
        ? [{ label: `אריזה שלמה (${pkgGrams} ${isLiquid ? 'מ״ל' : 'גרם'})`, grams: pkgGrams }]
        : [],
      inferSmartUnits(fullName, 'שופרסל אונליין')
    );
    const barcodeRaw = c.ean || extractBarcodeFromText(html) || '';
    const imageUrl =
      extractImageUrlFromHtml(html, url, [
        /<div[^>]*class=["'][^"']*imgContainer[^"']*["'][\s\S]{0,400}?<img[^>]+src=["']([^"']+)["']/i,
        /<img[^>]+class=["'][^"']*pic[^"']*["'][^>]+src=["']([^"']+)["']/i,
      ]) || normalizeHttpImageUrl(c.imageUrl, url);

    return makeCatalogItem({
      idSuffix: c.code.replace(/[^a-zA-Z0-9_-]/g, ''),
      name: fullName,
      brand: brand || undefined,
      category: 'סופרמרקט שופרסל',
      barcode: barcodeRaw.length >= 6 ? barcodeRaw : undefined,
      per100g,
      units,
      sourceSiteId: SHUFERSAL_SOURCE_ID,
      sourceSiteName: SHUFERSAL_SOURCE_NAME,
      sourceUrl: url,
      sourceImageUrl: imageUrl,
    });
  });

  const items = parsed.filter((x): x is FoodCatalogItem => Boolean(x));
  const samples = Array.from(samplesByReason.values()).flat();
  const finished = termIndex >= terms.length;
  const nothingGathered = items.length === 0 && candidates.size === 0 && skippedPreFetch === 0;
  const allDetailsBlocked = toFetch.length > 0 && detailBlocked === toFetch.length;

  // Blocked mid-cycle (search or every product page) without any progress => soft block.
  if ((blockedMidway && nothingGathered) || allDetailsBlocked) {
    const res = blockedResult(
      { termIndex: state.termIndex, page: state.page },
      nowMs,
      blockedMidway ? 'חסימה באמצע סבב (בקשת חיפוש נחסמה)' : 'כל דפי המוצר נחסמו (WAF)',
      total
    );
    res.diagnostics = {
      reasonCounts: { ...reasonCounts, waf_blocked: Math.max(1, reasonCounts.waf_blocked || 0) },
      samples: [...(res.diagnostics?.samples || []), ...samples],
    };
    return res;
  }

  return {
    items,
    nextCursor: finished ? {} : { termIndex, page },
    done: finished && !blockedMidway,
    skippedPreFetch,
    totalEstimatedInSource: total,
    ignoredSkippedCount: ignoredSkipped,
    diagnostics: { reasonCounts, samples },
  };
}
