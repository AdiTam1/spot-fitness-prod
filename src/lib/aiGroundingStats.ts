import type { AiGroundingDecisionRecord } from '@/types/nutrition';
import { DEFAULT_GROUNDING_THRESHOLDS } from '@/lib/aiFoodGrounding';

/**
 * Aggregates the per-item grounding decisions that every AI meal trace already stores
 * (`payload.forensics.groundingDecisions`) into numbers that answer: how often does the catalog replace the
 * model, how far apart are they, and how often did the trust rules (integrity / agreement / corroboration)
 * intervene.
 */
export interface GroundingStats {
  traces: number;
  items: number;
  bySource: Record<string, number>;
  replacedByCatalog: number;
  keptModelValues: number;
  /** Catalog match existed but was refused (disagreement without corroboration). */
  needsReview: number;
  anomalousDrift: number;
  suspectCatalogRowsSkipped: number;
  /** Items whose own model answer was inconsistent (macros vs per100g x grams, or per100g breaking 4/4/9). */
  /** Matches to a personal product whose own macros are impossible / inconsistent. */
  suspectCustomMatches: number;
  modelInconsistent: number;
  /** Items where the model was shown references and said what its values are based on. */
  modelBasis: { own: number; catalog: number; blend: number; label: number };
  /** Catalog replacement skipped because the model chose its own estimate / a blend. */
  catalogOverrideSkipped: number;
  modelInconsistencyReasons: Record<string, number>;
  acceptReasons: Record<string, number>;
  /** Of the replacements, the signed calorie change per 100 g relative to the model (percent buckets). */
  replacementDeltaBuckets: Record<string, number>;
  medianAbsDeltaPct: number | null;
  /** Most frequently refused / drifting catalog rows, for manual review. */
  /** Catalog kcal / model kcal for every decision that had a catalog candidate (replaced or refused). */
  ratioHistogram: Record<string, number>;
  worstRows: Array<{ catalogId: string; catalogName: string; count: number; lastModelKcal: number; catalogKcal: number }>;
}

const CATALOG_SOURCES = new Set(['custom_catalog', 'local_catalog', 'sql_lexical', 'sql_semantic_rrf']);

function bucket(pct: number): string {
  const a = Math.abs(pct);
  if (a < 10) return '<10%';
  if (a < 25) return '10-25%';
  if (a < 50) return '25-50%';
  if (a < 100) return '50-100%';
  return '>=100%';
}

export function summarizeGroundingDecisions(
  perTrace: Array<AiGroundingDecisionRecord[] | null | undefined>
): GroundingStats {
  const stats: GroundingStats = {
    traces: 0,
    items: 0,
    bySource: {},
    replacedByCatalog: 0,
    keptModelValues: 0,
    needsReview: 0,
    anomalousDrift: 0,
    suspectCatalogRowsSkipped: 0,
    suspectCustomMatches: 0,
    modelInconsistent: 0,
    modelBasis: { own: 0, catalog: 0, blend: 0, label: 0 },
    catalogOverrideSkipped: 0,
    modelInconsistencyReasons: {},
    acceptReasons: {},
    replacementDeltaBuckets: {},
    medianAbsDeltaPct: null,
    ratioHistogram: {},
    worstRows: [],
  };
  const absDeltas: number[] = [];
  const rows = new Map<string, { name: string; count: number; model: number; cat: number }>();

  for (const decisions of perTrace) {
    if (!Array.isArray(decisions) || decisions.length === 0) continue;
    stats.traces += 1;
    for (const d of decisions) {
      stats.items += 1;
      stats.bySource[d.source] = (stats.bySource[d.source] || 0) + 1;
      if (d.isAnomalousDrift) stats.anomalousDrift += 1;
      stats.suspectCatalogRowsSkipped += d.suspectCatalogSkipped || 0;
      if (d.matchedCustomSuspect) stats.suspectCustomMatches += 1;
      if (d.modelValueBasis) stats.modelBasis[d.modelValueBasis] += 1;
      if (d.catalogOverrideSkipped) stats.catalogOverrideSkipped += 1;
      if (d.modelConsistencyIssues && d.modelConsistencyIssues.length > 0) {
        stats.modelInconsistent += 1;
        for (const r of d.modelConsistencyIssues) {
          stats.modelInconsistencyReasons[r] = (stats.modelInconsistencyReasons[r] || 0) + 1;
        }
      }
      if (d.acceptReason) stats.acceptReasons[d.acceptReason] = (stats.acceptReasons[d.acceptReason] || 0) + 1;

      if (CATALOG_SOURCES.has(d.source)) {
        stats.replacedByCatalog += 1;
        const model = d.geminiPer100g?.calories;
        if (typeof model === 'number' && Number.isFinite(model)) {
          const pct = ((d.finalPer100g.calories - model) / Math.max(1, model)) * 100;
          absDeltas.push(Math.abs(pct));
          const b = bucket(pct);
          stats.replacementDeltaBuckets[b] = (stats.replacementDeltaBuckets[b] || 0) + 1;
        }
      } else if (d.source === 'gemini') {
        stats.keptModelValues += 1;
      }
      const flagged = d.needsReview ? d.rejectedCatalog : d.isAnomalousDrift && d.matchedCatalogId
        ? { id: d.matchedCatalogId, name: d.matchedCatalogName || '', per100g: d.finalPer100g }
        : undefined;
      if (d.needsReview) stats.needsReview += 1;
      if (flagged) {
        const cur = rows.get(flagged.id) || { name: flagged.name, count: 0, model: 0, cat: 0 };
        cur.count += 1;
        cur.model = d.geminiPer100g?.calories ?? 0;
        cur.cat = flagged.per100g.calories;
        rows.set(flagged.id, cur);
      }
    }
  }
  for (const c of collectComparisons(perTrace)) {
    const b = ratioBucket(c.catalog / Math.max(1, c.model));
    stats.ratioHistogram[b] = (stats.ratioHistogram[b] || 0) + 1;
  }
  if (absDeltas.length > 0) {
    absDeltas.sort((a, b) => a - b);
    const mid = Math.floor(absDeltas.length / 2);
    stats.medianAbsDeltaPct =
      Math.round((absDeltas.length % 2 ? absDeltas[mid] : (absDeltas[mid - 1] + absDeltas[mid]) / 2) * 10) / 10;
  }
  stats.worstRows = Array.from(rows.entries())
    .map(([catalogId, v]) => ({
      catalogId,
      catalogName: v.name,
      count: v.count,
      lastModelKcal: v.model,
      catalogKcal: v.cat,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  return stats;
}

export const RATIO_BUCKETS = ['<0.5', '0.5-0.7', '0.7-0.8', '0.8-0.9', '0.9-1.1', '1.1-1.25', '1.25-1.4', '1.4-1.75', '1.75-2', '>=2'];

export function ratioBucket(r: number): string {
  if (r < 0.5) return '<0.5';
  if (r < 0.7) return '0.5-0.7';
  if (r < 0.8) return '0.7-0.8';
  if (r < 0.9) return '0.8-0.9';
  if (r < 1.1) return '0.9-1.1';
  if (r < 1.25) return '1.1-1.25';
  if (r < 1.4) return '1.25-1.4';
  if (r < 1.75) return '1.4-1.75';
  if (r < 2) return '1.75-2';
  return '>=2';
}

/** [modelKcal, catalogKcal] for every decision that compared the model with a catalog row. */
export function collectComparisons(
  perTrace: Array<AiGroundingDecisionRecord[] | null | undefined>
): Array<{ model: number; catalog: number }> {
  const out: Array<{ model: number; catalog: number }> = [];
  for (const decisions of perTrace) {
    if (!Array.isArray(decisions)) continue;
    for (const d of decisions) {
      const model = d.geminiPer100g?.calories;
      if (typeof model !== 'number' || !Number.isFinite(model)) continue;
      let catalog: number | undefined;
      if (d.needsReview && d.rejectedCatalog) catalog = d.rejectedCatalog.per100g.calories;
      else if (CATALOG_SOURCES.has(d.source)) catalog = d.finalPer100g.calories;
      if (typeof catalog === 'number' && Number.isFinite(catalog)) out.push({ model, catalog });
    }
  }
  return out;
}

export interface ThresholdSimulation {
  comparisons: number;
  current: { agreeMin: number; agreeMax: number; agreeAbsKcal: number; agreed: number; notAgreed: number };
  candidate: { agreeMin: number; agreeMax: number; agreeAbsKcal: number; agreed: number; notAgreed: number };
  /** Decisions whose agreement outcome flips between current and candidate band. */
  flipped: number;
  note: string;
}

/**
 * What a different agreement band would have done on the stored decisions. Corroboration (a second catalog row
 * from another source) cannot be re-simulated because those rows are not stored: "notAgreed" rows may still be
 * accepted by corroboration or brand match in production.
 */
export function simulateAgreementBand(
  perTrace: Array<AiGroundingDecisionRecord[] | null | undefined>,
  candidate: { agreeMin: number; agreeMax: number; agreeAbsKcal: number }
): ThresholdSimulation {
  const cur = {
    agreeMin: DEFAULT_GROUNDING_THRESHOLDS.agreeMin,
    agreeMax: DEFAULT_GROUNDING_THRESHOLDS.agreeMax,
    agreeAbsKcal: DEFAULT_GROUNDING_THRESHOLDS.agreeAbsKcal,
  };
  const agrees = (band: typeof cur, model: number, catalog: number) => {
    const ratio = catalog / Math.max(1, model);
    return (ratio >= band.agreeMin && ratio <= band.agreeMax) || Math.abs(catalog - model) <= band.agreeAbsKcal;
  };
  const comps = collectComparisons(perTrace);
  let curAgreed = 0;
  let candAgreed = 0;
  let flipped = 0;
  for (const c of comps) {
    const a = agrees(cur, c.model, c.catalog);
    const b = agrees(candidate, c.model, c.catalog);
    if (a) curAgreed += 1;
    if (b) candAgreed += 1;
    if (a !== b) flipped += 1;
  }
  return {
    comparisons: comps.length,
    current: { ...cur, agreed: curAgreed, notAgreed: comps.length - curAgreed },
    candidate: { ...candidate, agreed: candAgreed, notAgreed: comps.length - candAgreed },
    flipped,
    note: 'Agreement band only. Rows counted as notAgreed may still be accepted by corroboration, brand match or as personal products.',
  };
}
