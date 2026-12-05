/**
 * Admin review queue for scraped products whose nutrition values were rejected.
 * Pure helpers (`buildApprovedCatalogItem`, `parseApproveMacros`) are unit-tested; DB helpers degrade to
 * `{ tableReady: false }` when the migration has not been applied, so the app never breaks without it.
 */
import type { FoodCatalogItem, MacroTargets } from '@/types/nutrition';
import { cleanSearchTerm } from './adminListShared';
import { REVIEW_REASONS, isReviewReason, type CatalogReviewEntry, type ReviewStatus } from './catalogReviewShared';
import { isValidMacroSet, roundMacros } from '@/lib/scrapers/helpers';
import { makeCatalogItem } from '@/lib/scrapers/israeliScrapers';

export type { CatalogReviewEntry, ReviewStatus } from './catalogReviewShared';
export { macroCalorieMismatch } from './catalogReviewShared';

const SITE_NAMES: Record<string, string> = { foodiepedia: 'פודיפדיה' };

/** Validates admin-entered per-100g macros. Returns null for anything that is not a plausible per-100g set. */
export function parseApproveMacros(raw: unknown): MacroTargets | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  const m: MacroTargets = {
    calories: num(r.calories),
    protein: num(r.protein),
    carbs: num(r.carbs),
    fat: num(r.fat),
  };
  const rounded = roundMacros(m);
  if (![m.calories, m.protein, m.carbs, m.fat].every(Number.isFinite)) return null;
  return isValidMacroSet(rounded) ? rounded : null;
}

export function buildApprovedCatalogItem(entry: CatalogReviewEntry, macros: MacroTargets): FoodCatalogItem | null {
  const prefix = `${entry.sourceSiteId}-`;
  return makeCatalogItem({
    idSuffix: entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id,
    name: entry.name,
    brand: entry.brand,
    category: 'מאגר ישראלי',
    barcode: entry.barcode,
    per100g: macros,
    sourceSiteId: entry.sourceSiteId as FoodCatalogItem['sourceSiteId'] & string,
    sourceSiteName: SITE_NAMES[entry.sourceSiteId] || entry.sourceSiteId,
    sourceUrl: entry.sourceUrl,
  });
}

const rowToEntry = (r: Record<string, unknown>): CatalogReviewEntry => ({
  id: String(r.id),
  sourceSiteId: String(r.source_site_id),
  ...(r.source_url ? { sourceUrl: String(r.source_url) } : {}),
  ...(r.barcode ? { barcode: String(r.barcode) } : {}),
  name: String(r.name),
  ...(r.brand ? { brand: String(r.brand) } : {}),
  reason: String(r.reason),
  extracted: (r.extracted as CatalogReviewEntry['extracted']) || {},
  rawRows: (r.raw_rows as CatalogReviewEntry['rawRows']) || [],
  details: (r.details as CatalogReviewEntry['details']) ?? null,
  status: r.status as ReviewStatus,
  createdAt: r.created_at ? String(r.created_at) : undefined,
});

const isMissingTable = (msg: string) => /does not exist|schema cache|could not find/i.test(msg);

export async function listReviewQueue(opts: { status?: ReviewStatus; limit?: number; offset?: number; reason?: string; q?: string } = {}): Promise<{
  tableReady: boolean;
  items: CatalogReviewEntry[];
  pendingCount: number;
  /** Pending rows matching the current reason filter and search: drives the pager. */
  total: number;
  /** Pending products per known reason (for the filter tags). */
  reasonCounts: Record<string, number>;
}> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { tableReady: false, items: [], pendingCount: 0, total: 0, reasonCounts: {} };
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const status = opts.status ?? 'pending';
  const reason = isReviewReason(opts.reason) ? opts.reason : undefined;
  let listQuery = supabase
    .from('catalog_review_queue')
    .select('id,source_site_id,source_url,barcode,name,brand,reason,extracted,raw_rows,details,status,created_at', { count: 'exact' })
    .eq('status', status)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(offset, offset + limit - 1);
  if (reason) listQuery = listQuery.eq('reason', reason);
  const term = cleanSearchTerm(opts.q);
  if (term) listQuery = listQuery.or(`name.ilike.*${term}*,brand.ilike.*${term}*,barcode.ilike.*${term}*`);
  const countFor = (r?: string) => {
    let q = supabase.from('catalog_review_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending');
    if (r) q = q.eq('reason', r);
    return q;
  };
  const [rows, count, ...perReason] = await Promise.all([listQuery, countFor(), ...REVIEW_REASONS.map((r) => countFor(r))]);
  if (rows.error) {
    if (isMissingTable(String(rows.error.message))) return { tableReady: false, items: [], pendingCount: 0, total: 0, reasonCounts: {} };
    throw new Error(rows.error.message);
  }
  const reasonCounts: Record<string, number> = {};
  REVIEW_REASONS.forEach((r, i) => {
    reasonCounts[r] = perReason[i]?.count ?? 0;
  });
  const items = (rows.data || []).map(rowToEntry);
  return { tableReady: true, items, pendingCount: count.count ?? 0, total: rows.count ?? items.length, reasonCounts };
}

export async function getReviewEntry(id: string): Promise<CatalogReviewEntry | null> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return null;
  const { data } = await supabase
    .from('catalog_review_queue')
    .select('id,source_site_id,source_url,barcode,name,brand,reason,extracted,raw_rows,details,status,created_at')
    .eq('id', id)
    .maybeSingle();
  return data ? rowToEntry(data as Record<string, unknown>) : null;
}

export async function markReviewed(id: string, status: 'approved' | 'dismissed', by: string): Promise<boolean> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return false;
  const { data, error } = await supabase
    .from('catalog_review_queue')
    .update({ status, reviewed_at: new Date().toISOString(), reviewed_by: by, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select('id');
  return !error && (data?.length ?? 0) === 1;
}

/** Used by the importer script. */
export async function queueRejectedItems(rows: unknown[]): Promise<{ ok: boolean; saved: number; error?: string }> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { ok: false, saved: 0, error: 'supabase not configured' };
  let saved = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const { data, error } = await supabase.rpc('upsert_catalog_review_queue', { p_items: rows.slice(i, i + 200) });
    if (error) return { ok: false, saved, error: error.message };
    saved += Number(data) || 0;
  }
  return { ok: true, saved };
}
