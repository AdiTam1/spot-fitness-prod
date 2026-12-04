/** Client-safe pieces of the catalog merge log (no server / scraper imports). */
export type MergeStatus = 'applied' | 'confirmed' | 'undone';

export interface MergeSide {
  id: string;
  name: string;
  brand?: string;
  sourceUrl?: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

/** What the admin card needs to compare the two rows of one merge. */
export interface CatalogMergeSummary {
  id: string;
  status: MergeStatus;
  barcode: string;
  /** The /product/ row that received the barcode. */
  kept: MergeSide;
  /** The price-page product that was folded into it (not inserted as its own row). */
  dropped: MergeSide;
  createdAt?: string;
}

export const MERGE_STATUS_LABELS: Record<MergeStatus, string> = {
  applied: 'ממתינים לבדיקה',
  confirmed: 'אושרו',
  undone: 'בוטלו',
};
export const MERGE_STATUSES = Object.keys(MERGE_STATUS_LABELS) as MergeStatus[];
export const isMergeStatus = (v: unknown): v is MergeStatus => typeof v === 'string' && (MERGE_STATUSES as string[]).includes(v);

type SnapshotLike = { item?: object } | null | undefined;

export function summarizeSide(snapshot: SnapshotLike): MergeSide {
  const it = (snapshot?.item ?? {}) as Record<string, unknown>;
  const p = (it.per100g ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id: String(it.id ?? ''),
    name: String(it.name ?? ''),
    ...(typeof it.brand === 'string' && it.brand ? { brand: it.brand } : {}),
    ...(typeof it.sourceUrl === 'string' && it.sourceUrl ? { sourceUrl: it.sourceUrl } : {}),
    calories: num(p.calories),
    protein: num(p.protein),
    carbs: num(p.carbs),
    fat: num(p.fat),
  };
}
