/**
 * Index of admin-verified catalog rows (food_catalog_items.values_locked = true).
 *
 * A super admin can replace the values of a catalog row or publish a new SPOT-verified product
 * (migration 20261220_admin_verified_catalog.sql). Those rows are trusted facts:
 * - AI grounding accepts them directly (reason 'admin_verified'), like personal products.
 * - The 45 built-in products in src/data/israeliFoodCatalog.ts are code, so a DB row with the same id
 *   overrides their values on the server (search, barcode lookups, grounding). Offline client search still
 *   shows the shipped values until the next app release.
 *
 * The index is small (tens to hundreds of rows) and read through one RPC, cached per server instance for
 * 5 minutes and dropped right after an admin action on this instance. Without Supabase (local mode / tests)
 * an in-memory map stands in.
 */
import { supabase } from '@/lib/supabase';
import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import type { FoodCatalogItem, MacroTargets } from '@/types/nutrition';

const CACHE_TTL_MS = 5 * 60_000;

type VerifiedIndex = Map<string, MacroTargets>;

interface IndexCache {
  at: number;
  index: VerifiedIndex;
  inflight?: Promise<VerifiedIndex>;
}

declare global {
  // eslint-disable-next-line no-var
  var __spotVerifiedIndexCache: IndexCache | undefined;
  // eslint-disable-next-line no-var
  var __spotVerifiedLocal: Map<string, MacroTargets> | undefined;
}

function localMap(): Map<string, MacroTargets> {
  if (!globalThis.__spotVerifiedLocal) globalThis.__spotVerifiedLocal = new Map();
  return globalThis.__spotVerifiedLocal;
}

/** Local mode only: record (or clear) a verified row. Supabase mode reads the DB. */
export function setLocalVerifiedValues(id: string, values: MacroTargets | null): void {
  if (values) localMap().set(id, values);
  else localMap().delete(id);
  invalidateVerifiedIndex();
}

export function invalidateVerifiedIndex(): void {
  globalThis.__spotVerifiedIndexCache = undefined;
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function loadIndex(): Promise<VerifiedIndex> {
  if (!supabase) return new Map(localMap());
  try {
    const { data, error } = await supabase.rpc('catalog_verified_index');
    // Missing function (migration not applied yet) or any error: nothing is verified.
    if (error || !Array.isArray(data)) return new Map();
    const out: VerifiedIndex = new Map();
    for (const row of data as Array<Record<string, unknown>>) {
      const id = typeof row.id === 'string' ? row.id : '';
      if (!id) continue;
      out.set(id, {
        calories: num(row.calories),
        protein: num(row.protein),
        carbs: num(row.carbs),
        fat: num(row.fat),
      });
    }
    return out;
  } catch {
    return new Map();
  }
}

/** The last loaded index without waiting (empty before the first load). Call getVerifiedIndex() first to warm it. */
export function peekVerifiedIndex(): VerifiedIndex {
  return globalThis.__spotVerifiedIndexCache?.index ?? new Map();
}

export async function getVerifiedIndex(): Promise<VerifiedIndex> {
  const cache = globalThis.__spotVerifiedIndexCache;
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.index;
  if (cache?.inflight) return cache.inflight;
  const inflight = loadIndex();
  globalThis.__spotVerifiedIndexCache = { at: cache?.at ?? 0, index: cache?.index ?? new Map(), inflight };
  try {
    const index = await inflight;
    globalThis.__spotVerifiedIndexCache = { at: Date.now(), index };
    return index;
  } catch {
    globalThis.__spotVerifiedIndexCache = undefined;
    return new Map();
  }
}

/**
 * Mark verified rows (adminVerified) and give them the verified values. For DB rows the values already are the
 * admin's (the lock keeps them); the override matters for the built-in products and for stale caches.
 */
export function applyVerifiedOverridesSync(items: FoodCatalogItem[], index: VerifiedIndex): FoodCatalogItem[] {
  if (index.size === 0) return items;
  return items.map((item) => {
    const v = item?.id ? index.get(item.id) : undefined;
    if (!v) return item;
    return { ...item, per100g: { ...v }, adminVerified: true };
  });
}

export async function applyVerifiedOverrides(items: FoodCatalogItem[]): Promise<FoodCatalogItem[]> {
  if (!items.length) return items;
  return applyVerifiedOverridesSync(items, await getVerifiedIndex());
}

/** The built-in catalog with verified values applied (the shipped array itself is never mutated). */
export async function getBuiltInCatalogWithOverrides(): Promise<FoodCatalogItem[]> {
  const index = await getVerifiedIndex();
  if (index.size === 0) return ISRAELI_FOOD_CATALOG;
  return applyVerifiedOverridesSync(ISRAELI_FOOD_CATALOG, index);
}

const BUILT_IN_IDS = new Set(ISRAELI_FOOD_CATALOG.map((i) => i.id));

export function isBuiltInCatalogId(id: string): boolean {
  return BUILT_IN_IDS.has(id);
}

export function getBuiltInCatalogItem(id: string): FoodCatalogItem | undefined {
  return ISRAELI_FOOD_CATALOG.find((i) => i.id === id);
}
