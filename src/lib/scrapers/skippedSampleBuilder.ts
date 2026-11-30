import {
  MacroTargets,
  ScraperSkippedSampleEntry,
  ScraperSkipReason,
} from '@/types/nutrition';
import {
  decodeHtmlEntities,
  extractBarcodeFromText,
  extractPackageGramsFromText,
  isValidMacroSet,
  matchAllList,
  parseMacroNumber,
  roundMacros,
  stripHtmlTags,
} from './helpers';
import { extractImageUrlFromHtml, normalizeHttpImageUrl } from './catalogHash';
import { queueBarcodeIdentity } from '@/lib/barcodeIdentities';
import {
  buildSkippedSampleKey,
  isProductTitleIgnored,
  normalizeIgnoredProductTitle,
  SCRAPER_SKIPPED_REASON_LABELS,
} from './titleFilter';

export interface SkippedHtmlFailureMeta {
  url: string;
  html?: string;
  httpStatus: number;
  blocked?: boolean;
  titleHint?: string;
  brandHint?: string;
  imageHint?: string;
  searchTerm?: string;
  productCode?: string;
  categoryText?: string;
  subInfoText?: string;
  extractedMacros?: {
    calories?: number | null;
    protein?: number | null;
    carbs?: number | null;
    fat?: number | null;
  };
  rawNutritionRows?: Array<{ label: string; valueText: string }>;
  detailError?: string;
}

export function classifyRejectedMacrosReason(
  macros?: Partial<Record<keyof MacroTargets, number | null>> | null
): ScraperSkipReason {
  if (!macros) return 'missing_macro_labels';
  const { calories, protein, carbs, fat } = macros;
  if (
    calories === undefined ||
    calories === null ||
    !Number.isFinite(calories) ||
    protein === undefined ||
    protein === null ||
    !Number.isFinite(protein) ||
    carbs === undefined ||
    carbs === null ||
    !Number.isFinite(carbs) ||
    fat === undefined ||
    fat === null ||
    !Number.isFinite(fat)
  ) {
    return 'missing_macro_labels';
  }
  const rounded = roundMacros({ calories, protein, carbs, fat });
  if (
    rounded.calories === 0 &&
    rounded.protein === 0 &&
    rounded.carbs === 0 &&
    rounded.fat === 0
  ) {
    return 'zero_calories_product';
  }
  if (!isValidMacroSet(rounded)) {
    return 'invalid_macro_values';
  }
  return 'parse_error';
}

function extractGenericHtmlNutritionRows(
  html: string
): Array<{ label: string; valueText: string }> {
  if (!html) return [];
  const rows: Array<{ label: string; valueText: string }> = [];
  const seen = new Set<string>();
  const pushRow = (rawLabel: string, rawValue: string) => {
    const label = stripHtmlTags(rawLabel).replace(/\s+/g, ' ').trim().slice(0, 60);
    const valueText = stripHtmlTags(rawValue).replace(/\s+/g, ' ').trim().slice(0, 40) || '—';
    if (!label || label.length < 2 || seen.has(label)) return;
    seen.add(label);
    rows.push({ label, valueText });
  };

  const patterns: RegExp[] = [
    /<tr[^>]*>\s*<th[^>]*>([\s\S]{1,120}?)<\/th>\s*<td[^>]*>([\s\S]{1,120}?)<\/td>/gi,
    /<tr[^>]*>\s*<td[^>]*>([\s\S]{1,120}?)<\/td>\s*<td[^>]*>([\s\S]{1,120}?)<\/td>/gi,
    /<div class="nutritionItem">[\s\S]*?<div class="number[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/div>[\s\S]*?<div class="text">([^<]+)<\/div>/gi,
    /<div class="b-calories__td"[^>]*>([\s\S]{1,120}?)<\/div>\s*<div class="b-calories__td"[^>]*>([\s\S]{1,120}?)<\/div>/gi,
    /nutritional-value">\s*<div>\s*([\s\S]{1,80}?)\s*<\/div>\s*<div>\s*([\s\S]{1,60}?)\s*<\/div>/gi,
  ];

  for (let pIdx = 0; pIdx < patterns.length && rows.length < 16; pIdx++) {
    for (const m of matchAllList(html, patterns[pIdx])) {
      if (pIdx === 2) {
        pushRow(m[3], m[1] || m[2]);
      } else {
        pushRow(m[1], m[2]);
      }
      if (rows.length >= 16) break;
    }
  }
  return rows;
}

function extractNutritionSnippet(html: string): string | undefined {
  if (!html) return undefined;
  for (const marker of ['סימון תזונתי', 'ערכים תזונתיים', 'nutrition', 'קלוריות', 'אנרגיה']) {
    const idx = html.toLowerCase().indexOf(marker.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 80);
      const cleaned = stripHtmlTags(html.slice(start, start + 1400))
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) return cleaned.slice(0, 480);
    }
  }
  const metaDesc =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    '';
  const cleanedDesc = decodeHtmlEntities(metaDesc).replace(/\s+/g, ' ').trim();
  return cleanedDesc ? cleanedDesc.slice(0, 480) : undefined;
}

function deriveTitleFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '')
      .replace(/[-_]+/g, ' ')
      .replace(/\.(?:html?|aspx?|php)$/i, '')
      .trim();
    return seg || u.hostname;
  } catch {
    return rawUrl.slice(0, 80);
  }
}

/** Reasons where the page was fine and the product is real, only the nutrition values are unusable. */
const IDENTITY_REASONS: ReadonlySet<ScraperSkipReason> = new Set<ScraperSkipReason>([
  'no_nutrition_block',
  'not_per_100g',
  'missing_macro_labels',
  'invalid_macro_values',
  'zero_calories_product',
]);

export class SkippedSampleCollector {
  readonly reasonCounts: Record<string, number> = {};
  readonly samples: ScraperSkippedSampleEntry[] = [];
  ignoredSkippedCount = 0;

  private readonly perReason = new Map<string, number>();
  private readonly ignoredSet?: ReadonlySet<string>;
  private readonly maxPerReason: number;
  private readonly maxTotal: number;

  constructor(
    ignoredSet?: ReadonlySet<string>,
    opts?: { maxPerReason?: number; maxTotal?: number }
  ) {
    this.ignoredSet = ignoredSet;
    this.maxPerReason = opts?.maxPerReason ?? 25;
    this.maxTotal = opts?.maxTotal ?? 100;
  }

  isIgnored(title?: string | null, brand?: string | null): boolean {
    if (!title || !this.ignoredSet || this.ignoredSet.size === 0) return false;
    return isProductTitleIgnored(title, this.ignoredSet, brand);
  }

  noteIgnoredTitle(): void {
    this.ignoredSkippedCount += 1;
  }

  record(input: {
    sourceSiteId: string;
    sourceSiteName: string;
    reason: ScraperSkipReason;
    title: string;
    productCode?: string;
    barcode?: string;
    brand?: string;
    categoryText?: string;
    packageText?: string;
    searchTerm?: string;
    sourceUrl?: string;
    sourceImageUrl?: string;
    httpStatus?: number;
    subInfoText?: string;
    extractedMacros?: {
      calories?: number | null;
      protein?: number | null;
      carbs?: number | null;
      fat?: number | null;
    };
    rawNutritionRows?: Array<{ label: string; valueText: string }>;
    rawPageSnippet?: string;
    detailError?: string;
  }): boolean {
    const cleanTitle = decodeHtmlEntities(String(input.title || '')).replace(/\s+/g, ' ').trim();
    if (!cleanTitle) return false;
    if (this.isIgnored(cleanTitle, input.brand)) {
      this.ignoredSkippedCount += 1;
      return false;
    }

    this.reasonCounts[input.reason] = (this.reasonCounts[input.reason] || 0) + 1;

    // Keep barcode + name even though the nutrition values are unusable (before the sample caps below).
    if (input.barcode && IDENTITY_REASONS.has(input.reason)) {
      queueBarcodeIdentity({
        barcode: input.barcode,
        name: cleanTitle,
        brand: input.brand,
        sizeText: input.packageText,
        imageUrl: input.sourceImageUrl,
        sourceUrl: input.sourceUrl,
        source: input.sourceSiteId,
      });
    }

    if (this.samples.length >= this.maxTotal) return true;
    const reasonCount = this.perReason.get(input.reason) || 0;
    if (reasonCount >= this.maxPerReason) return true;
    this.perReason.set(input.reason, reasonCount + 1);

    const nowIso = new Date().toISOString();
    const normTitle = normalizeIgnoredProductTitle(cleanTitle);
    const idForKey = input.productCode || input.barcode || input.sourceUrl || normTitle;

    this.samples.push({
      sampleKey: buildSkippedSampleKey(input.sourceSiteId, input.reason, idForKey),
      sourceSiteId: input.sourceSiteId,
      sourceSiteName: input.sourceSiteName,
      reason: input.reason,
      reasonLabelHe: SCRAPER_SKIPPED_REASON_LABELS[input.reason] || input.reason,
      title: cleanTitle.slice(0, 200),
      normalizedTitle: normTitle,
      ...(input.searchTerm ? { searchTerm: input.searchTerm.slice(0, 80) } : {}),
      ...(input.productCode ? { productCode: input.productCode.slice(0, 80) } : {}),
      ...(input.barcode ? { barcode: input.barcode.slice(0, 24) } : {}),
      ...(input.brand ? { brand: input.brand.slice(0, 80) } : {}),
      ...(input.categoryText ? { categoryText: input.categoryText.slice(0, 140) } : {}),
      ...(input.packageText ? { packageText: input.packageText.slice(0, 140) } : {}),
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl.slice(0, 500) } : {}),
      ...(input.sourceImageUrl ? { sourceImageUrl: input.sourceImageUrl.slice(0, 500) } : {}),
      ...(input.httpStatus !== undefined && input.httpStatus > 0
        ? { httpStatus: input.httpStatus }
        : {}),
      ...(input.subInfoText ? { subInfoText: input.subInfoText.slice(0, 120) } : {}),
      ...(input.extractedMacros ? { extractedMacros: input.extractedMacros } : {}),
      ...(input.rawNutritionRows?.length
        ? { rawNutritionRows: input.rawNutritionRows.slice(0, 16) }
        : {}),
      ...(input.rawPageSnippet ? { rawPageSnippet: input.rawPageSnippet.slice(0, 480) } : {}),
      ...(input.detailError ? { detailError: input.detailError.slice(0, 300) } : {}),
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      seenCount: 1,
    });
    return true;
  }

  recordFromHtmlFailure(
    sourceSiteId: string,
    sourceSiteName: string,
    meta: SkippedHtmlFailureMeta
  ): boolean {
    const html = meta.html || '';
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '';
    const ogTitle =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ||
      '';
    const rawTitle =
      stripHtmlTags(meta.titleHint || h1 || ogTitle).trim() ||
      deriveTitleFromUrl(meta.url);

    const barcode = html ? extractBarcodeFromText(html) : undefined;
    const sourceImageUrl =
      normalizeHttpImageUrl(meta.imageHint, meta.url) ||
      extractImageUrlFromHtml(html, meta.url);
    const rawNutritionRows =
      meta.rawNutritionRows && meta.rawNutritionRows.length > 0
        ? meta.rawNutritionRows
        : extractGenericHtmlNutritionRows(html);

    const pkgGrams = extractPackageGramsFromText(`${rawTitle} ${html.slice(0, 3000)}`);
    const packageText = pkgGrams ? `${pkgGrams} גרם` : undefined;
    const breadcrumbHtml =
      html.match(
        /<(?:ol|ul|nav)[^>]*class=["'][^"']*breadcrumb[^"']*["'][^>]*>([\s\S]{0,800}?)<\/(?:ol|ul|nav)>/i
      )?.[1] || '';
    const categoryText =
      meta.categoryText ||
      (breadcrumbHtml ? stripHtmlTags(breadcrumbHtml).replace(/\s+/g, ' ').trim() : undefined);

    let reason: ScraperSkipReason;
    if (meta.blocked) {
      reason = 'waf_blocked';
    } else if (meta.httpStatus < 200 || meta.httpStatus >= 400) {
      reason = 'http_error';
    } else if (meta.extractedMacros) {
      reason = classifyRejectedMacrosReason(meta.extractedMacros);
    } else if (meta.subInfoText && !/100/.test(meta.subInfoText)) {
      reason = 'not_per_100g';
    } else {
      const hasNutritionMarkers =
        rawNutritionRows.length > 0 ||
        /סימון תזונתי|ערכים תזונתיים|אנרגיה|קלוריות|חלבונ|nutrition/i.test(html);
      reason = hasNutritionMarkers ? 'missing_macro_labels' : 'no_nutrition_block';
    }

    let extractedMacros = meta.extractedMacros;
    if (!extractedMacros && rawNutritionRows.length > 0) {
      const findVal = (rx: RegExp): number | null => {
        const hit = rawNutritionRows.find((r) => rx.test(r.label));
        if (!hit) return null;
        const n = parseMacroNumber(hit.valueText);
        return Number.isFinite(n) ? n : null;
      };
      const cal = findVal(/אנרגיה|קלוריות/i);
      const pro = findVal(/חלבונ/i);
      const carb = findVal(/פחמימ/i);
      const fat = findVal(/שומנ|שומן/i);
      if (cal !== null || pro !== null || carb !== null || fat !== null) {
        extractedMacros = { calories: cal, protein: pro, carbs: carb, fat };
        if (reason === 'missing_macro_labels') {
          reason = classifyRejectedMacrosReason(extractedMacros);
        }
      }
    }

    return this.record({
      sourceSiteId,
      sourceSiteName,
      reason,
      title: rawTitle,
      productCode: meta.productCode,
      barcode,
      brand: meta.brandHint,
      categoryText,
      packageText,
      searchTerm: meta.searchTerm,
      sourceUrl: meta.url,
      sourceImageUrl,
      httpStatus: meta.httpStatus,
      subInfoText: meta.subInfoText,
      extractedMacros,
      rawNutritionRows,
      rawPageSnippet: extractNutritionSnippet(html),
      detailError:
        meta.detailError ||
        (meta.httpStatus >= 400 || meta.httpStatus === 0 ? `HTTP ${meta.httpStatus}` : undefined),
    });
  }

  toPageDiagFields(): {
    skippedSamples?: ScraperSkippedSampleEntry[];
    skipReasonCounts?: Record<string, number>;
    ignoredSkippedCount?: number;
  } {
    return {
      ...(this.samples.length > 0 ? { skippedSamples: this.samples } : {}),
      ...(Object.keys(this.reasonCounts).length > 0 ? { skipReasonCounts: this.reasonCounts } : {}),
      ...(this.ignoredSkippedCount > 0 ? { ignoredSkippedCount: this.ignoredSkippedCount } : {}),
    };
  }
}
