import crypto from 'node:crypto';
import { FoodUnit, MacroTargets } from '@/types/nutrition';

const REJECTED_IMAGE_SUBSTRINGS = [
  '1x1',
  'spacer',
  'blank.',
  'placeholder',
  'no-image',
  'no_image',
  'noimage',
  'default-product',
  'loading.gif',
  'spinner',
  'pixel.',
  'data:image/',
];

export function roundMacro1Decimal(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 10) / 10;
}

export function normalizeCanonicalUnits(
  units?: FoodUnit[] | null
): Array<{ label: string; grams: number }> {
  if (!Array.isArray(units) || units.length === 0) {
    return [{ label: '100 גרם', grams: 100 }];
  }
  const seen = new Set<string>();
  const clean: Array<{ label: string; grams: number }> = [];
  for (const u of units.slice(0, 8)) {
    const label = String(u?.label || '').replace(/\s+/g, ' ').trim();
    const grams = Math.round(Number(u?.grams) || 0);
    if (!label || grams <= 0 || grams > 10000) continue;
    const key = `${grams}|${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({ label, grams });
  }
  if (clean.length === 0) {
    return [{ label: '100 גרם', grams: 100 }];
  }
  clean.sort((a, b) => a.grams - b.grams || a.label.localeCompare(b.label));
  return clean;
}

/**
 * מחשב Hash דטרמיניסטי קנוני עבור נתוני המוצר (למניעת עדכוני סרק ב-Postgres).
 */
export function computeFoodCatalogContentHash(input: {
  name: string;
  brand?: string | null;
  category?: string | null;
  barcode?: string | null;
  per100g: MacroTargets;
  units?: FoodUnit[] | null;
  sourceUrl?: string | null;
}): string {
  const canonical = {
    n: String(input.name || '').replace(/\s+/g, ' ').trim(),
    b: String(input.brand || '').replace(/\s+/g, ' ').trim(),
    c: String(input.category || '').replace(/\s+/g, ' ').trim(),
    bc: String(input.barcode || '').replace(/[^0-9]/g, ''),
    cal: roundMacro1Decimal(input.per100g.calories),
    p: roundMacro1Decimal(input.per100g.protein),
    cb: roundMacro1Decimal(input.per100g.carbs),
    f: roundMacro1Decimal(input.per100g.fat),
    u: normalizeCanonicalUnits(input.units),
    su: String(input.sourceUrl || '').trim(),
  };
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 32);
}

/**
 * מנרמל כתובת תמונה שחולצה מדף או API ומבטיח שרק כתובות HTTPS תקניות ייכנסו לתור R2.
 */
export function normalizeHttpImageUrl(
  rawUrl?: string | null,
  baseUrl?: string
): string | undefined {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return undefined;

  const lower = trimmed.toLowerCase();
  if (REJECTED_IMAGE_SUBSTRINGS.some((bad) => lower.includes(bad))) {
    return undefined;
  }

  try {
    let candidate = trimmed;
    if (candidate.startsWith('//')) {
      candidate = `https:${candidate}`;
    } else if (candidate.startsWith('http://')) {
      // העדפת HTTPS בלבד עבור CDN חיצוניים
      candidate = `https://${candidate.slice(7)}`;
    }
    const parsed = baseUrl ? new URL(candidate, baseUrl) : new URL(candidate);
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (/\.svg(?:$|\?)/i.test(parsed.pathname)) return undefined;
    return parsed.toString().slice(0, 500);
  } catch {
    return undefined;
  }
}

export function computeSourceImageHashClient(rawUrl?: string | null): string | null {
  const norm = normalizeHttpImageUrl(rawUrl);
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

/**
 * חילוץ מאובטח של תמונת מוצר ראשית מדפי HTML ישראליים / WooCommerce / Next.js.
 */
export function extractImageUrlFromHtml(
  html: string,
  baseUrl: string,
  extraRegexes: RegExp[] = []
): string | undefined {
  if (!html) return undefined;

  for (const re of extraRegexes) {
    const m = html.match(re);
    if (m?.[1]) {
      const normalized = normalizeHttpImageUrl(m[1].trim(), baseUrl);
      if (normalized) return normalized;
    }
  }

  const metaPatterns = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
    /"@type"\s*:\s*"Product"[\s\S]{0,1200}?"image"\s*:\s*\[\s*"([^"]+)"/i,
    /"@type"\s*:\s*"Product"[\s\S]{0,1200}?"image"\s*:\s*"([^"]+)"/i,
  ];
  for (const re of metaPatterns) {
    const m = html.match(re);
    if (m?.[1]) {
      const normalized = normalizeHttpImageUrl(m[1].trim(), baseUrl);
      if (normalized) return normalized;
    }
  }

  return undefined;
}

export interface SitemapUrlEntry {
  url: string;
  lastmod?: string;
}

/**
 * מפענח XML Sitemap תוך שימור `<lastmod>` לצורך שכבה 1 (דילוג לפני שליפת HTML).
 */
export function parseXmlSitemapEntries(xml: string): SitemapUrlEntry[] {
  if (!xml) return [];
  const entries: SitemapUrlEntry[] = [];
  const seen = new Set<string>();

  const urlBlockRe = /<url>([\s\S]*?)<\/url>/gi;
  let m: RegExpExecArray | null;
  while ((m = urlBlockRe.exec(xml)) !== null) {
    const block = m[1];
    const loc = block.match(/<loc>\s*([^<]+?)\s*<\/loc>/i)?.[1]?.trim();
    if (!loc || seen.has(loc)) continue;
    seen.add(loc);
    const lastmod = block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/i)?.[1]?.trim();
    entries.push({ url: loc, ...(lastmod ? { lastmod } : {}) });
  }

  if (entries.length > 0) return entries;

  const locOnlyRe = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  while ((m = locOnlyRe.exec(xml)) !== null) {
    const loc = m[1]?.trim();
    if (!loc || seen.has(loc)) continue;
    seen.add(loc);
    entries.push({ url: loc });
  }

  return entries;
}

export interface ExistingCatalogCompareEntry {
  id: string;
  sourceUrl?: string;
  contentHash?: string | null;
  sourceImageHash?: string | null;
  imageStatus?: string | null;
  imageUrl?: string | null;
  dataCompleteness: number;
  sourceLastmod?: string | null;
  updatedAtMs: number;
  sourceSiteId?: string | null;
}

const DEFAULT_RESCRAPE_FRESH_MS = 30 * 24 * 60 * 60 * 1000; // 30 ימים
const TEXT_ONLY_IMAGE_SITES = new Set(['moh_gov', 'netogreen']);

/**
 * שכבה 1 (Pre-Scrape Guard): מחזירה true אם המוצר כבר שלם ועדכני ב-DB —
 * וכך הסקרייפר מדלג לחלוטין על בקשת ה-HTML של דף המוצר.
 */
export function shouldSkipProductDetailFetch(
  existing: ExistingCatalogCompareEntry | undefined,
  opts: {
    candidateLastmod?: string;
    nowMs?: number;
    freshMs?: number;
    force?: boolean;
  } = {}
): boolean {
  if (opts.force || !existing) return false;

  // אם Sitemap מפרסם תאריך lastmod זהה בול לשמור ב-DB -> אין שינוי במקור
  if (
    opts.candidateLastmod &&
    existing.sourceLastmod &&
    opts.candidateLastmod.trim() === existing.sourceLastmod.trim() &&
    (existing.dataCompleteness & 1) === 1
  ) {
    return true;
  }

  const nowMs = opts.nowMs ?? Date.now();
  const freshMs = opts.freshMs ?? DEFAULT_RESCRAPE_FRESH_MS;
  const ageMs = nowMs - existing.updatedAtMs;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > freshMs) {
    return false;
  }

  const hasMacros = (existing.dataCompleteness & 1) === 1;
  if (!hasMacros) return false;

  const isTextOnlySource = existing.sourceSiteId
    ? TEXT_ONLY_IMAGE_SITES.has(existing.sourceSiteId)
    : false;
  const imageResolved =
    isTextOnlySource ||
    existing.imageStatus === 'synced' ||
    existing.imageStatus === 'disabled';

  return imageResolved;
}

export interface CheckpointPlanSourceEntry {
  sourceId: string;
  status: string;
  completedFullCycleAt?: string | null;
  lastRunAt?: string | null;
  cycleCount?: number;
}

export interface CheckpointSyncPlanResult<T extends string = string> {
  pendingTargets: T[];
  completedSourceIds: T[];
  skippedInSessionIds: T[];
  totalSourcesCount: number;
}

/**
 * מתעדף ומסנן מקורות סנכרון כך שמקורות שטרם סיימו סבב לא יורעבו מאחורי מקורות שכבר הושלמו,
 * וממשיך קודם מקורות שנמצאים באמצע pagination (`in_progress`).
 */
export function planCheckpointSyncTargets<T extends string>(
  allSources: readonly T[],
  checkpoints: readonly CheckpointPlanSourceEntry[],
  opts: {
    cycleCutoffIso?: string;
    skipSourceIds?: readonly string[] | ReadonlySet<string>;
    force?: boolean;
  } = {}
): CheckpointSyncPlanResult<T> {
  const cpMap = new Map<string, CheckpointPlanSourceEntry>();
  for (const cp of checkpoints || []) {
    if (cp?.sourceId) cpMap.set(cp.sourceId, cp);
  }
  const skipSet =
    opts.skipSourceIds instanceof Set
      ? opts.skipSourceIds
      : new Set(opts.skipSourceIds || []);
  const cutoffMs = opts.cycleCutoffIso ? Date.parse(opts.cycleCutoffIso) : NaN;
  const hasCutoff = Number.isFinite(cutoffMs);

  const completedSourceIds: T[] = [];
  const skippedInSessionIds: T[] = [];
  const remaining: T[] = [];

  for (const sid of allSources) {
    const cp = cpMap.get(sid);
    const doneMs = cp?.completedFullCycleAt ? Date.parse(cp.completedFullCycleAt) : NaN;
    const isCompletedForCycle =
      !opts.force &&
      hasCutoff &&
      cp?.status === 'completed' &&
      (cp.cycleCount || 0) > 0 &&
      Number.isFinite(doneMs) &&
      doneMs >= cutoffMs;

    if (isCompletedForCycle) {
      completedSourceIds.push(sid);
      continue;
    }
    if (skipSet.has(sid)) {
      skippedInSessionIds.push(sid);
      continue;
    }
    remaining.push(sid);
  }

  const indexOrder = new Map<string, number>();
  allSources.forEach((s, idx) => indexOrder.set(s, idx));

  const priorityRank = (sid: T): number => {
    const st = cpMap.get(sid)?.status;
    if (st === 'in_progress') return 0;
    if (!st || st === 'idle') return 1;
    if (st === 'error') return 3;
    return 2;
  };

  remaining.sort((a, b) => {
    const rankDiff = priorityRank(a) - priorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    const aRun = cpMap.get(a)?.lastRunAt ? Date.parse(cpMap.get(a)!.lastRunAt!) : 0;
    const bRun = cpMap.get(b)?.lastRunAt ? Date.parse(cpMap.get(b)!.lastRunAt!) : 0;
    if (aRun !== bRun) return aRun - bRun;
    return (indexOrder.get(a) ?? 0) - (indexOrder.get(b) ?? 0);
  });

  return {
    pendingTargets: remaining,
    completedSourceIds,
    skippedInSessionIds,
    totalSourcesCount: allSources.length,
  };
}
