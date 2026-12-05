/**
 * Server side of the Foodiepedia merge log (table `catalog_merge_log`, migration 20261206).
 * - the importer records every merge (both original rows) before it writes anything;
 * - an admin reviews merges and can confirm or UNDO one: the folded-in product is inserted again as its own row,
 *   and the /product/ row gets its original barcode / units / details back.
 */
import type { FoodCatalogItem, FoodUnit } from '@/types/nutrition';
import type { FoodCatalogDetails } from '@/lib/scrapers/foodiepediaParser';
import type { MergeRecord } from '@/lib/scrapers/foodiepediaDedupe';
import { cleanSearchTerm } from './adminListShared';
import { isMergeStatus, summarizeSide, type CatalogMergeSummary, type MergeStatus } from './catalogMergeShared';

export type { CatalogMergeSummary, MergeStatus } from './catalogMergeShared';

const isMissingTable = (msg: string) => /does not exist|schema cache|could not find/i.test(msg);
const mergeId = (keptId: string, droppedId: string) => `${keptId}|${droppedId}`;

export interface MergeLogEntry extends CatalogMergeSummary {
  keptSnapshot: { item: FoodCatalogItem; details: FoodCatalogDetails };
  droppedSnapshot: { item: FoodCatalogItem; details: FoodCatalogDetails };
}

function rowToEntry(r: Record<string, unknown>): MergeLogEntry {
  const keptSnapshot = r.kept_snapshot as MergeLogEntry['keptSnapshot'];
  const droppedSnapshot = r.dropped_snapshot as MergeLogEntry['droppedSnapshot'];
  return {
    id: String(r.id),
    status: (isMergeStatus(r.status) ? r.status : 'applied') as MergeStatus,
    barcode: String(r.barcode ?? ''),
    kept: summarizeSide(keptSnapshot),
    dropped: summarizeSide(droppedSnapshot),
    createdAt: r.created_at ? String(r.created_at) : undefined,
    keptSnapshot,
    droppedSnapshot,
  };
}

const COLUMNS = 'id,kept_id,dropped_id,barcode,kept_snapshot,dropped_snapshot,status,created_at';

export async function recordMerges(
  merges: MergeRecord[]
): Promise<{ ok: boolean; tableReady: boolean; saved: number; error?: string }> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { ok: false, tableReady: false, saved: 0, error: 'Supabase is not configured' };
  let saved = 0;
  for (let i = 0; i < merges.length; i += 200) {
    const rows = merges.slice(i, i + 200).map((m) => ({
      id: mergeId(m.keptId, m.droppedId),
      kept_id: m.keptId,
      dropped_id: m.droppedId,
      barcode: m.barcode,
      kept_snapshot: { item: m.kept.item, details: m.kept.details },
      dropped_snapshot: { item: m.dropped.item, details: m.dropped.details },
    }));
    // ignoreDuplicates: a re-import never resets a merge an admin already confirmed or undid.
    const { error } = await supabase.from('catalog_merge_log').upsert(rows, { onConflict: 'id', ignoreDuplicates: true });
    if (error) {
      return { ok: false, tableReady: !isMissingTable(String(error.message)), saved, error: error.message };
    }
    saved += rows.length;
  }
  return { ok: true, tableReady: true, saved };
}

/** Pairs an admin undid: the importer must not merge them again. `tableReady:false` = migration not applied. */
export async function loadUndonePairs(): Promise<{ tableReady: boolean; pairs: Set<string> }> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { tableReady: false, pairs: new Set() };
  const pairs = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('catalog_merge_log').select('id').eq('status', 'undone').range(from, from + 999);
    if (error) {
      if (isMissingTable(String(error.message))) return { tableReady: false, pairs: new Set() };
      throw new Error(error.message);
    }
    for (const r of data || []) pairs.add(String((r as { id: string }).id));
    if (!data || data.length < 1000) break;
  }
  return { tableReady: true, pairs };
}

export async function listMerges(opts: { status?: string; limit?: number; offset?: number; q?: string } = {}): Promise<{
  tableReady: boolean;
  /** false = the search migration (20261207) is not applied yet; the list is returned without the filter. */
  searchReady: boolean;
  items: CatalogMergeSummary[];
  /** Rows matching the current status (and search): drives the pager. */
  total: number;
  counts: Record<MergeStatus, number>;
}> {
  const empty = { applied: 0, confirmed: 0, undone: 0 } as Record<MergeStatus, number>;
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { tableReady: false, searchReady: true, items: [], total: 0, counts: empty };
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const status: MergeStatus = isMergeStatus(opts.status) ? opts.status : 'applied';
  const term = cleanSearchTerm(opts.q)?.toLowerCase();
  const countFor = (s: MergeStatus) =>
    supabase.from('catalog_merge_log').select('id', { count: 'exact', head: true }).eq('status', s);
  const run = (withSearch: boolean) => {
    let list = supabase
      .from('catalog_merge_log')
      .select(COLUMNS, { count: 'exact' })
      .eq('status', status)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + limit - 1);
    if (withSearch && term) list = list.ilike('search_text', `%${term}%`);
    return Promise.all([list, countFor('applied'), countFor('confirmed'), countFor('undone')]);
  };
  let searchReady = true;
  let [rows, a, c, u] = await run(true);
  if (rows.error && term && /search_text/i.test(String(rows.error.message))) {
    searchReady = false;
    [rows, a, c, u] = await run(false);
  }
  if (rows.error) {
    if (isMissingTable(String(rows.error.message))) return { tableReady: false, searchReady, items: [], total: 0, counts: empty };
    throw new Error(rows.error.message);
  }
  const items = (rows.data || []).map((r) => {
    const { keptSnapshot: _k, droppedSnapshot: _d, ...summary } = rowToEntry(r as Record<string, unknown>);
    void _k;
    void _d;
    return summary;
  });
  return {
    tableReady: true,
    searchReady,
    items,
    total: rows.count ?? items.length,
    counts: { applied: a.count ?? 0, confirmed: c.count ?? 0, undone: u.count ?? 0 },
  };
}

export async function getMerge(id: string): Promise<MergeLogEntry | null> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return null;
  const { data } = await supabase.from('catalog_merge_log').select(COLUMNS).eq('id', id).maybeSingle();
  return data ? rowToEntry(data as Record<string, unknown>) : null;
}

export async function markMerge(id: string, from: MergeStatus[], to: MergeStatus, by: string): Promise<boolean> {
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return false;
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('catalog_merge_log')
    .update({ status: to, reviewed_at: now, reviewed_by: by, updated_at: now })
    .eq('id', id)
    .in('status', from)
    .select('id');
  return !error && Boolean(data && data.length > 0);
}

export interface UndoDeps {
  saveItems: (items: FoodCatalogItem[]) => Promise<{ ok: boolean; error?: string }>;
  saveDetails: (details: FoodCatalogDetails[]) => Promise<{ ok: boolean; error?: string }>;
  /** Remove the merged barcode from the kept row and put its original units back (only if the barcode is still the merged one). */
  restoreKeptRow: (keptId: string, mergedBarcode: string, units: FoodUnit[] | undefined) => Promise<{ ok: boolean; error?: string }>;
  /** Replace (not merge) the kept row's details with the pre-merge snapshot. */
  replaceKeptDetails: (keptId: string, details: FoodCatalogDetails) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * Undo one merge. Order matters and every step is idempotent, so a failure half-way can simply be retried
 * (the log row stays `applied` until the last step succeeds): 1) the folded-in product becomes its own row again,
 * 2) its details, 3) the kept row loses the barcode, 4) the kept row's details are restored.
 */
export async function undoCatalogMerge(entry: MergeLogEntry, deps: UndoDeps): Promise<{ ok: boolean; error?: string }> {
  const { keptSnapshot: kept, droppedSnapshot: dropped } = entry;
  const a = await deps.saveItems([dropped.item]);
  if (!a.ok) return { ok: false, error: a.error || 'saveItems failed' };
  const b = await deps.saveDetails([dropped.details]);
  if (!b.ok) return { ok: false, error: b.error || 'saveDetails failed' };
  const c = await deps.restoreKeptRow(kept.item.id, entry.barcode, kept.item.units);
  if (!c.ok) return { ok: false, error: c.error || 'restoreKeptRow failed' };
  const d = await deps.replaceKeptDetails(kept.item.id, kept.details);
  if (!d.ok) return { ok: false, error: d.error || 'replaceKeptDetails failed' };
  return { ok: true };
}

/** Production wiring of `UndoDeps` (service-role Supabase client). */
export async function supabaseUndoDeps(): Promise<UndoDeps | null> {
  const { supabase, upsertFoodCatalogItemsToSupabase } = await import('@/lib/supabase');
  if (!supabase) return null;
  return {
    saveItems: async (items) => {
      const r = await upsertFoodCatalogItemsToSupabase(items);
      return { ok: r.ok, error: r.error };
    },
    saveDetails: async (details) => {
      const { error } = await supabase.rpc('upsert_food_catalog_details', { p_items: details });
      return error ? { ok: false, error: error.message } : { ok: true };
    },
    restoreKeptRow: async (keptId, mergedBarcode, units) => {
      const { error } = await supabase
        .from('food_catalog_items')
        .update({ barcode: null, ...(units ? { units } : {}), updated_at: new Date().toISOString() })
        .eq('id', keptId)
        .eq('barcode', mergedBarcode);
      return error ? { ok: false, error: error.message } : { ok: true };
    },
    replaceKeptDetails: async (keptId, details) => {
      const del = await supabase.from('food_catalog_details').delete().eq('catalog_id', keptId);
      if (del.error) return { ok: false, error: del.error.message };
      const { error } = await supabase.rpc('upsert_food_catalog_details', { p_items: [details] });
      return error ? { ok: false, error: error.message } : { ok: true };
    },
  };
}
