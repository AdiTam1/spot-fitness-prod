import type { AiGroundingDecisionRecord } from '@/types/nutrition';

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
  acceptReasons: Record<string, number>;
  /** Of the replacements, the signed calorie change per 100 g relative to the model (percent buckets). */
  replacementDeltaBuckets: Record<string, number>;
  medianAbsDeltaPct: number | null;
  /** Most frequently refused / drifting catalog rows, for manual review. */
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
    acceptReasons: {},
    replacementDeltaBuckets: {},
    medianAbsDeltaPct: null,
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
