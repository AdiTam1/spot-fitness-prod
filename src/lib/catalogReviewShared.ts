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
