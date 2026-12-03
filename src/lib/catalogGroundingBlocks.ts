import { supabase } from '@/lib/supabase';

/**
 * Catalog rows an admin blocked from AI grounding and from the AI prompt references
 * (table `catalog_grounding_blocks`, migration 20261204). The row stays in the catalog and in search.
 *
 * `getBlockedCatalogIds` is on the hot path of every AI meal analysis: it is cached for 60 s and FAILS OPEN
 * (empty set) when Supabase is not configured or the table is missing, so a missing migration can never break
 * meal analysis.
 */

export interface CatalogBlock {
  catalogId: string;
  name: string;
  reason: string;
  blockedBy: string;
  blockedAt: string | null;
}

const CACHE_TTL_MS = 60_000;
let cache: { at: number; ids: Set<string> } | null = null;

export function resetCatalogBlocksCacheForTests(): void {
  cache = null;
}

function isMissingTable(message: string | undefined): boolean {
  return /catalog_grounding_blocks|does not exist|schema cache/i.test(message || '');
}

export async function getBlockedCatalogIds(): Promise<Set<string>> {
  if (!supabase) return new Set();
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.ids;
  try {
    const { data, error } = await supabase
      .from('catalog_grounding_blocks')
      .select('catalog_id')
      .limit(2000);
    if (error) {
      cache = { at: Date.now(), ids: new Set() };
      return cache.ids;
    }
    cache = {
      at: Date.now(),
      ids: new Set((data || []).map((r) => String((r as { catalog_id: string }).catalog_id))),
    };
    return cache.ids;
  } catch {
    return new Set();
  }
}

export async function listCatalogBlocks(): Promise<{ setupRequired: boolean; blocks: CatalogBlock[] }> {
  if (!supabase) return { setupRequired: true, blocks: [] };
  const { data, error } = await supabase
    .from('catalog_grounding_blocks')
    .select('catalog_id, name, reason, blocked_by, blocked_at')
    .order('blocked_at', { ascending: false })
    .limit(200);
  if (error) {
    return isMissingTable(error.message) ? { setupRequired: true, blocks: [] } : { setupRequired: false, blocks: [] };
  }
  return {
    setupRequired: false,
    blocks: (data || []).map((r) => {
      const row = r as Record<string, unknown>;
      return {
        catalogId: String(row.catalog_id),
        name: String(row.name ?? ''),
        reason: String(row.reason ?? ''),
        blockedBy: String(row.blocked_by ?? ''),
        blockedAt: row.blocked_at ? String(row.blocked_at) : null,
      };
    }),
  };
}

export type BlockResult = { ok: true } | { ok: false; code: 'setup_required' | 'save_failed'; message: string };

export async function blockCatalogRow(
  input: { catalogId: string; name: string; reason: string; blockedBy: string }
): Promise<BlockResult> {
  if (!supabase) return { ok: false, code: 'setup_required', message: 'נדרש חיבור ל-Supabase' };
  const { error } = await supabase.from('catalog_grounding_blocks').upsert(
    {
      catalog_id: input.catalogId,
      name: input.name,
      reason: input.reason,
      blocked_by: input.blockedBy,
      blocked_at: new Date().toISOString(),
    },
    { onConflict: 'catalog_id' }
  );
  if (error) {
    cache = null;
    return isMissingTable(error.message)
      ? { ok: false, code: 'setup_required', message: 'יש להריץ את migration 20261204_grounding_row_blocks.sql' }
      : { ok: false, code: 'save_failed', message: 'שמירת החסימה נכשלה' };
  }
  cache = null;
  return { ok: true };
}

export async function unblockCatalogRow(catalogId: string): Promise<BlockResult> {
  if (!supabase) return { ok: false, code: 'setup_required', message: 'נדרש חיבור ל-Supabase' };
  const { error } = await supabase.from('catalog_grounding_blocks').delete().eq('catalog_id', catalogId);
  cache = null;
  if (error) {
    return isMissingTable(error.message)
      ? { ok: false, code: 'setup_required', message: 'יש להריץ את migration 20261204_grounding_row_blocks.sql' }
      : { ok: false, code: 'save_failed', message: 'ביטול החסימה נכשל' };
  }
  return { ok: true };
}
