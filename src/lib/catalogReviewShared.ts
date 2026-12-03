/** Client-safe pieces of the catalog review queue (no server / scraper imports). */
import type { MacroTargets } from '@/types/nutrition';

export type ReviewStatus = 'pending' | 'approved' | 'dismissed';

export interface CatalogReviewEntry {
  id: string;
  sourceSiteId: string;
  sourceUrl?: string;
  barcode?: string;
  name: string;
  brand?: string;
  reason: string;
  extracted: Partial<Record<keyof MacroTargets, number | null>>;
  rawRows: Array<{ label: string; valueText: string }>;
  details?: Record<string, unknown> | null;
  status: ReviewStatus;
  createdAt?: string;
}

/** Atwater sanity: stated calories should roughly match 4P + 4C + 9F (warning only, never blocks). */
export function macroCalorieMismatch(m: MacroTargets): boolean {
  const est = 4 * m.protein + 4 * m.carbs + 9 * m.fat;
  return Math.abs(est - m.calories) > Math.max(60, m.calories * 0.35);
}

export type FieldIssue = { state: 'ok' } | { state: 'missing' } | { state: 'implausible'; value: number };

const FIELD_MAX: Record<keyof MacroTargets, number> = { calories: 950, protein: 100, carbs: 100, fat: 100 };

/**
 * Per field: was the value absent on the source page ("missing") or present but impossible per 100 g
 * ("implausible", e.g. protein 764)? The reviewer needs both answers, they call for different action.
 */
export function classifyReviewFields(
  extracted: Partial<Record<keyof MacroTargets, number | null>> | null | undefined
): Record<keyof MacroTargets, FieldIssue> {
  const out = {} as Record<keyof MacroTargets, FieldIssue>;
  for (const k of Object.keys(FIELD_MAX) as Array<keyof MacroTargets>) {
    const v = extracted?.[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) out[k] = { state: 'missing' };
    else if (v < 0 || v > FIELD_MAX[k]) out[k] = { state: 'implausible', value: v };
    else out[k] = { state: 'ok' };
  }
  return out;
}
