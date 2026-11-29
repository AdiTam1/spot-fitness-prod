import {
  IgnoredProductTitleRule,
  ScraperDiagnosticsState,
  ScraperSkipReason,
  ScraperSkippedSampleEntry,
} from '@/types/nutrition';

export const SCRAPER_SKIPPED_REASON_LABELS: Record<ScraperSkipReason, string> = {
  http_error: 'שגיאת רשת / HTTP',
  waf_blocked: 'חסימת בוטים / WAF',
  no_nutrition_block: 'ללא טבלת ערכים תזונתיים בדף',
  not_per_100g: 'הערכים אינם ל-100 גרם/מ״ל',
  missing_macro_labels: 'חסרים חלק מ-4 ערכי המאקרו',
  zero_calories_product: 'מוצר 0 קלוריות (מים / תה / משקה דיאט)',
  invalid_macro_values: 'ערכי מאקרו חורגים מטווח תקין',
  image_sync_failed: 'כשל בהעלאת תמונה ל-R2',
  parse_error: 'כשל בפענוח תבנית הדף',
};

const MAX_DIAGNOSTIC_SAMPLES = 150;
const MAX_SAMPLES_PER_REASON = 30;
const MAX_IGNORED_TITLES = 2000;

/**
 * מנרמל כותרת מוצר לצורת השוואה אחידה ועקבית בין הדאשבורד, הסקריפט והשרת
 * עבור כללי "אל תשמור שוב מוצר זה אם הכותרת שלו אותו הדבר".
 */
export function normalizeIgnoredProductTitle(title?: string | null): string {
  return String(title || '')
    .replace(/[\u0591-\u05C7\u200E\u200F\u202A-\u202E]/g, '')
    .replace(/[׳`’‘]/g, "'")
    .replace(/[״“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 180);
}

export function buildIgnoredTitleSet(
  rules?: readonly IgnoredProductTitleRule[] | null
): Set<string> {
  const set = new Set<string>();
  for (const rule of rules || []) {
    const norm = normalizeIgnoredProductTitle(rule?.normalizedTitle || rule?.title);
    if (norm) set.add(norm);
  }
  return set;
}

/**
 * בודק התאמה של כותרת מוצר לרשימת החסימה (כולל טיפול בפורמט "<כותרת> — <מותג>" אם המותג צורף בסקריפט).
 */
export function isProductTitleIgnored(
  title: string | undefined | null,
  ignoredSet: ReadonlySet<string>,
  brand?: string | null
): boolean {
  if (!ignoredSet || ignoredSet.size === 0 || !title) return false;
  const direct = normalizeIgnoredProductTitle(title);
  if (direct && ignoredSet.has(direct)) return true;

  const cleanBrand = normalizeIgnoredProductTitle(brand);
  if (cleanBrand) {
    const suffix = ` - ${cleanBrand}`;
    if (direct.endsWith(suffix)) {
      const stripped = direct.slice(0, -suffix.length).trim();
      if (stripped && ignoredSet.has(stripped)) return true;
    }
  }
  return false;
}

export function buildSkippedSampleKey(
  sourceSiteId: string,
  reason: ScraperSkipReason,
  identifier: string
): string {
  const site = (sourceSiteId || 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const idNorm = normalizeIgnoredProductTitle(identifier).slice(0, 110) || 'item';
  return `${site}:${reason}:${idNorm}`.slice(0, 180);
}

export function createEmptyScraperDiagnosticsState(): ScraperDiagnosticsState {
  return {
    updatedAt: null,
    reasonCounts: {},
    ignoredSkippedCount: 0,
    samples: [],
    ignoredTitles: [],
  };
}

export function sanitizeDiagnosticState(raw: unknown): ScraperDiagnosticsState {
  const empty = createEmptyScraperDiagnosticsState();
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Partial<ScraperDiagnosticsState>;

  const rawReasons =
    obj.reasonCounts && typeof obj.reasonCounts === 'object' ? obj.reasonCounts : {};
  const reasonCounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawReasons)) {
    const num = Number(v);
    if (k && Number.isFinite(num) && num >= 0) {
      reasonCounts[k.slice(0, 48)] = Math.round(num);
    }
  }

  const ignoredTitles: IgnoredProductTitleRule[] = [];
  const seenIgnored = new Set<string>();
  for (const rule of Array.isArray(obj.ignoredTitles) ? obj.ignoredTitles : []) {
    if (!rule || typeof rule.title !== 'string') continue;
    const norm = normalizeIgnoredProductTitle(rule.normalizedTitle || rule.title);
    if (!norm || seenIgnored.has(norm)) continue;
    seenIgnored.add(norm);
    ignoredTitles.push({
      normalizedTitle: norm,
      title: rule.title.trim().slice(0, 180),
      ...(rule.sourceSiteId ? { sourceSiteId: String(rule.sourceSiteId).slice(0, 40) } : {}),
      ...(rule.reason ? { reason: String(rule.reason).slice(0, 120) } : {}),
      addedAt: typeof rule.addedAt === 'string' && rule.addedAt ? rule.addedAt : new Date().toISOString(),
    });
    if (ignoredTitles.length >= MAX_IGNORED_TITLES) break;
  }

  const samples: ScraperSkippedSampleEntry[] = [];
  const seenKeys = new Set<string>();
  for (const s of Array.isArray(obj.samples) ? obj.samples : []) {
    if (!s || typeof s.title !== 'string' || typeof s.reason !== 'string') continue;
    const normTitle = normalizeIgnoredProductTitle(s.normalizedTitle || s.title);
    if (!normTitle || seenIgnored.has(normTitle)) continue;
    const sampleKey =
      (typeof s.sampleKey === 'string' && s.sampleKey.trim()) ||
      buildSkippedSampleKey(s.sourceSiteId || 'unknown', s.reason, s.productCode || s.sourceUrl || s.title);
    if (seenKeys.has(sampleKey)) continue;
    seenKeys.add(sampleKey);
    samples.push({
      ...s,
      sampleKey: sampleKey.slice(0, 180),
      sourceSiteId: String(s.sourceSiteId || 'unknown').slice(0, 40),
      sourceSiteName: String(s.sourceSiteName || s.sourceSiteId || 'מקור קטלוג').slice(0, 80),
      reasonLabelHe:
        s.reasonLabelHe || SCRAPER_SKIPPED_REASON_LABELS[s.reason] || String(s.reason),
      title: s.title.trim().slice(0, 200),
      normalizedTitle: normTitle,
      seenCount: Math.max(1, Math.round(Number(s.seenCount) || 1)),
      rawNutritionRows: Array.isArray(s.rawNutritionRows) ? s.rawNutritionRows.slice(0, 16) : undefined,
      rawPageSnippet: typeof s.rawPageSnippet === 'string' ? s.rawPageSnippet.slice(0, 500) : undefined,
      firstSeenAt: typeof s.firstSeenAt === 'string' && s.firstSeenAt ? s.firstSeenAt : new Date().toISOString(),
      lastSeenAt: typeof s.lastSeenAt === 'string' && s.lastSeenAt ? s.lastSeenAt : new Date().toISOString(),
    });
    if (samples.length >= MAX_DIAGNOSTIC_SAMPLES) break;
  }

  return {
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null,
    ...(obj.lastSourceSiteId ? { lastSourceSiteId: String(obj.lastSourceSiteId).slice(0, 40) } : {}),
    reasonCounts,
    ignoredSkippedCount: Math.max(0, Math.round(Number(obj.ignoredSkippedCount) || 0)),
    samples,
    ignoredTitles,
  };
}

function rebalanceSamplesByReason(
  samples: ScraperSkippedSampleEntry[]
): ScraperSkippedSampleEntry[] {
  const sorted = [...samples].sort((a, b) => Date.parse(b.lastSeenAt || '') - Date.parse(a.lastSeenAt || ''));
  const perReason = new Map<string, number>();
  const kept: ScraperSkippedSampleEntry[] = [];
  for (const s of sorted) {
    const count = perReason.get(s.reason) || 0;
    if (count >= MAX_SAMPLES_PER_REASON) continue;
    perReason.set(s.reason, count + 1);
    kept.push(s);
    if (kept.length >= MAX_DIAGNOSTIC_SAMPLES) break;
  }
  return kept;
}

export function mergeSkippedSamplesIntoDiagnostics(
  current: ScraperDiagnosticsState,
  incoming: {
    samples?: ScraperSkippedSampleEntry[];
    reasonCounts?: Record<string, number>;
    sourceSiteId?: string;
    ignoredSkippedCount?: number;
    replaceCountsForSource?: boolean;
    nowIso?: string;
  }
): ScraperDiagnosticsState {
  const base = sanitizeDiagnosticState(current);
  const nowIso = incoming.nowIso || new Date().toISOString();
  const ignoredSet = buildIgnoredTitleSet(base.ignoredTitles);

  const byKey = new Map<string, ScraperSkippedSampleEntry>();
  for (const existing of base.samples) {
    if (!ignoredSet.has(existing.normalizedTitle)) {
      byKey.set(existing.sampleKey, existing);
    }
  }

  let extraIgnoredCount = Math.max(0, Math.round(Number(incoming.ignoredSkippedCount) || 0));

  for (const rawSample of incoming.samples || []) {
    if (!rawSample || !rawSample.title || !rawSample.reason) continue;
    const normTitle = normalizeIgnoredProductTitle(rawSample.normalizedTitle || rawSample.title);
    if (!normTitle) continue;
    if (ignoredSet.has(normTitle)) {
      extraIgnoredCount += 1;
      continue;
    }

    const key =
      rawSample.sampleKey ||
      buildSkippedSampleKey(
        rawSample.sourceSiteId || incoming.sourceSiteId || 'unknown',
        rawSample.reason,
        rawSample.productCode || rawSample.sourceUrl || normTitle
      );

    const prev = byKey.get(key);
    byKey.set(key, {
      ...rawSample,
      sampleKey: key.slice(0, 180),
      sourceSiteId: String(rawSample.sourceSiteId || incoming.sourceSiteId || 'unknown').slice(0, 40),
      sourceSiteName: String(
        rawSample.sourceSiteName || rawSample.sourceSiteId || incoming.sourceSiteId || 'מקור קטלוג'
      ).slice(0, 80),
      reasonLabelHe:
        rawSample.reasonLabelHe ||
        SCRAPER_SKIPPED_REASON_LABELS[rawSample.reason] ||
        String(rawSample.reason),
      title: rawSample.title.trim().slice(0, 200),
      normalizedTitle: normTitle,
      rawNutritionRows: Array.isArray(rawSample.rawNutritionRows)
        ? rawSample.rawNutritionRows.slice(0, 16)
        : undefined,
      rawPageSnippet:
        typeof rawSample.rawPageSnippet === 'string'
          ? rawSample.rawPageSnippet.slice(0, 500)
          : undefined,
      firstSeenAt: prev?.firstSeenAt || rawSample.firstSeenAt || nowIso,
      lastSeenAt: rawSample.lastSeenAt || nowIso,
      seenCount: (prev?.seenCount || 0) + Math.max(1, Math.round(Number(rawSample.seenCount) || 1)),
    });
  }

  const nextReasonCounts: Record<string, number> = incoming.replaceCountsForSource
    ? {}
    : { ...base.reasonCounts };
  if (incoming.reasonCounts) {
    for (const [reasonKey, countVal] of Object.entries(incoming.reasonCounts)) {
      const n = Math.max(0, Math.round(Number(countVal) || 0));
      if (!reasonKey) continue;
      if (incoming.replaceCountsForSource) {
        nextReasonCounts[reasonKey] = n;
      } else {
        nextReasonCounts[reasonKey] = (nextReasonCounts[reasonKey] || 0) + n;
      }
    }
  }

  return {
    updatedAt: nowIso,
    lastSourceSiteId: incoming.sourceSiteId || base.lastSourceSiteId,
    reasonCounts: nextReasonCounts,
    ignoredSkippedCount:
      (incoming.replaceCountsForSource ? 0 : base.ignoredSkippedCount) + extraIgnoredCount,
    samples: rebalanceSamplesByReason(Array.from(byKey.values())),
    ignoredTitles: base.ignoredTitles,
  };
}

export function addIgnoredTitleRuleToDiagnostics(
  current: ScraperDiagnosticsState,
  input: { title: string; sourceSiteId?: string; reason?: string; nowIso?: string }
): ScraperDiagnosticsState {
  const base = sanitizeDiagnosticState(current);
  const norm = normalizeIgnoredProductTitle(input.title);
  if (!norm) return base;

  const nowIso = input.nowIso || new Date().toISOString();
  const nextRules = [
    {
      normalizedTitle: norm,
      title: input.title.trim().slice(0, 180),
      ...(input.sourceSiteId ? { sourceSiteId: input.sourceSiteId.slice(0, 40) } : {}),
      ...(input.reason ? { reason: input.reason.slice(0, 120) } : {}),
      addedAt: nowIso,
    },
    ...base.ignoredTitles.filter((r) => r.normalizedTitle !== norm),
  ].slice(0, MAX_IGNORED_TITLES);

  const remainingSamples = base.samples.filter((s) => s.normalizedTitle !== norm);

  return {
    ...base,
    updatedAt: nowIso,
    samples: remainingSamples,
    ignoredTitles: nextRules,
  };
}

export function removeIgnoredTitleRuleFromDiagnostics(
  current: ScraperDiagnosticsState,
  normalizedTitle: string
): ScraperDiagnosticsState {
  const base = sanitizeDiagnosticState(current);
  const target = normalizeIgnoredProductTitle(normalizedTitle);
  return {
    ...base,
    updatedAt: new Date().toISOString(),
    ignoredTitles: base.ignoredTitles.filter((r) => r.normalizedTitle !== target),
  };
}

export function dismissSkippedSampleFromDiagnostics(
  current: ScraperDiagnosticsState,
  sampleKey: string
): ScraperDiagnosticsState {
  const base = sanitizeDiagnosticState(current);
  return {
    ...base,
    updatedAt: new Date().toISOString(),
    samples: base.samples.filter((s) => s.sampleKey !== sampleKey),
  };
}

export function clearSkippedSamplesFromDiagnostics(
  current: ScraperDiagnosticsState
): ScraperDiagnosticsState {
  const base = sanitizeDiagnosticState(current);
  return {
    ...base,
    updatedAt: new Date().toISOString(),
    reasonCounts: {},
    ignoredSkippedCount: 0,
    samples: [],
  };
}

export function filterItemsAgainstIgnoredTitles<
  T extends { name: string; brand?: string }
>(
  items: readonly T[],
  ignoredSet: ReadonlySet<string>
): { allowed: T[]; skippedCount: number } {
  if (!ignoredSet || ignoredSet.size === 0 || items.length === 0) {
    return { allowed: [...items], skippedCount: 0 };
  }
  const allowed: T[] = [];
  let skippedCount = 0;
  for (const item of items) {
    if (isProductTitleIgnored(item?.name, ignoredSet, item?.brand)) {
      skippedCount += 1;
      continue;
    }
    allowed.push(item);
  }
  return { allowed, skippedCount };
}
