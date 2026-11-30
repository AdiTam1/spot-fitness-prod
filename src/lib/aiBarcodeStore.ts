import crypto from 'crypto';
import { canonicalBarcode } from '@/lib/barcode';
import { normalizeFoodKey, normalizeFoodSearchQuery } from '@/lib/scrapers/helpers';
import { supabase, upsertFoodCatalogItemsToSupabase } from '@/lib/supabase';
import type { FoodCatalogItem, FoodUnit, MacroTargets, UserRole } from '@/types/nutrition';

/**
 * Storage for AI-resolved products (by barcode OR by text search) (`ai_barcode_products`) and the lookup log
 * (`ai_barcode_lookups`). Uses Supabase when configured; otherwise (local dev/tests, or if the
 * migration is not applied yet) it falls back to process memory so the feature keeps working
 * for the life of the instance.
 *
 * Trust rule (owner decision): an AI product becomes TRUSTED when a coach/admin confirms it, or
 * when 3 different users confirmed it. Trusted products are shown as normal exact matches (still
 * with their AI badge) and are copied into the shared catalog so free-text search finds them too.
 */

export const AI_TRUST_USER_CONFIRMATIONS = 3;

/** What the AI was asked about: a barcode or a text query. */
export interface AiKey {
  kind: 'barcode' | 'text';
  barcode: string | null; // canonical GTIN (barcode lookups)
  queryKey: string | null; // normalized text (text lookups)
  /** Key of the lookup log: '<digits>' or 'q:<normalized text>'. */
  lookupKey: string;
  /** Prefix of the product ids: '<canonical barcode>' or 'q<8 hex>'. */
  idPrefix: string;
}

export function aiKeyForBarcode(code: string): AiKey | null {
  const barcode = canonicalBarcode(code);
  if (!barcode) return null;
  return { kind: 'barcode', barcode, queryKey: null, lookupKey: barcode, idPrefix: barcode };
}

/** Text lookups: 3-80 characters after normalization, and not just digits. */
export function aiKeyForText(query: string): AiKey | null {
  const queryKey = normalizeFoodSearchQuery(query)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
    .trim();
  if (queryKey.length < 3 || !/[^\d\s]/.test(queryKey)) return null;
  const hash = crypto.createHash('sha1').update(queryKey).digest('hex').slice(0, 8);
  return { kind: 'text', barcode: null, queryKey, lookupKey: `q:${queryKey}`, idPrefix: `q${hash}` };
}

const rowMatchesKey = (r: { barcode: string | null; queryKey: string | null }, key: AiKey) =>
  key.kind === 'barcode' ? r.barcode === key.barcode : r.queryKey === key.queryKey;

export interface AiBarcodeRow {
  id: string;
  barcode: string | null; // canonical, null for text lookups
  queryKey: string | null; // normalized text, null for barcode lookups
  name: string;
  brand: string;
  category: string;
  per100g: MacroTargets;
  units: FoodUnit[];
  confidence: 'sourced' | 'estimate';
  sourceUrls: string[];
  note: string;
  model?: string;
  createdBy?: string;
  confirmUserIds: string[];
  trusted: boolean;
  trustedBy?: string | null;
}

export type AiLookupStatus = 'found' | 'no_data' | 'error';
export interface AiLookupRecord {
  status: AiLookupStatus;
  attempts: number;
  lastAttemptAt: number; // epoch ms
}

type Mem = {
  rows: Map<string, AiBarcodeRow>;
  lookups: Map<string, AiLookupRecord>;
};
const g = globalThis as typeof globalThis & { __spotAiBarcodeMem?: Mem };
function mem(): Mem {
  if (!g.__spotAiBarcodeMem) g.__spotAiBarcodeMem = { rows: new Map(), lookups: new Map() };
  return g.__spotAiBarcodeMem;
}
/** Test hook. */
export function resetAiBarcodeStoreForTests(): void {
  g.__spotAiBarcodeMem = undefined;
}

function toRow(r: Record<string, unknown>): AiBarcodeRow {
  const units = Array.isArray(r.units) ? (r.units as FoodUnit[]) : [];
  const urls = Array.isArray(r.source_urls) ? (r.source_urls as string[]) : [];
  return {
    id: String(r.id),
    barcode: r.barcode ? String(r.barcode) : null,
    queryKey: r.query_key ? String(r.query_key) : null,
    name: String(r.name),
    brand: String(r.brand ?? ''),
    category: String(r.category ?? ''),
    per100g: {
      calories: Number(r.calories),
      protein: Number(r.protein),
      carbs: Number(r.carbs),
      fat: Number(r.fat),
    },
    units,
    confidence: r.confidence === 'sourced' ? 'sourced' : 'estimate',
    sourceUrls: urls,
    note: String(r.note ?? ''),
    model: r.model ? String(r.model) : undefined,
    createdBy: r.created_by ? String(r.created_by) : undefined,
    confirmUserIds: Array.isArray(r.confirm_user_ids) ? (r.confirm_user_ids as string[]) : [],
    trusted: Boolean(r.trusted),
    trustedBy: r.trusted_by ? String(r.trusted_by) : null,
  };
}

function toDb(row: AiBarcodeRow): Record<string, unknown> {
  return {
    id: row.id,
    barcode: row.barcode,
    query_key: row.queryKey,
    name: row.name,
    brand: row.brand,
    category: row.category,
    calories: row.per100g.calories,
    protein: row.per100g.protein,
    carbs: row.per100g.carbs,
    fat: row.per100g.fat,
    units: row.units,
    confidence: row.confidence,
    source_urls: row.sourceUrls,
    note: row.note,
    model: row.model ?? null,
    created_by: row.createdBy ?? null,
    confirm_user_ids: row.confirmUserIds,
    trusted: row.trusted,
    trusted_by: row.trustedBy ?? null,
    updated_at: new Date().toISOString(),
  };
}

export function aiRowToCatalogItem(row: AiBarcodeRow): FoodCatalogItem {
  const sourced = row.confidence === 'sourced';
  return {
    id: row.id,
    name: row.name,
    ...(row.brand ? { brand: row.brand } : {}),
    category: row.category || 'מוצר שזוהה ע״י AI',
    ...(row.barcode ? { barcode: row.barcode } : {}),
    per100g: row.per100g,
    units: row.units,
    source: 'scraper',
    sourceSiteId: sourced ? 'ai_web' : 'ai_estimate',
    sourceSiteName: sourced ? 'AI · ממקור באינטרנט' : 'השערת AI',
    ...(row.sourceUrls[0] ? { sourceUrl: row.sourceUrls[0] } : {}),
    aiOrigin: row.confidence,
    aiSourceUrls: row.sourceUrls,
    ...(row.note ? { aiNote: row.note } : {}),
    aiTrusted: row.trusted,
  };
}

/** All AI rows of a barcode (trusted and not). Never throws. */
export async function listAiRows(key: AiKey): Promise<AiBarcodeRow[]> {
  const memRows = Array.from(mem().rows.values()).filter((r) => rowMatchesKey(r, key));
  if (!supabase) return memRows;
  try {
    const base = supabase.from('ai_barcode_products').select('*');
    const { data, error } = await (key.kind === 'barcode'
      ? base.eq('barcode', key.barcode as string)
      : base.eq('query_key', key.queryKey as string)
    ).order('id', { ascending: true });
    if (error) return memRows;
    const dbRows = ((data || []) as Array<Record<string, unknown>>).map(toRow);
    const ids = new Set(dbRows.map((r) => r.id));
    return [...dbRows, ...memRows.filter((r) => !ids.has(r.id))];
  } catch {
    return memRows;
  }
}

/**
 * Saves freshly resolved products for a barcode. Ids are `ai-<canonical>-<n>`; a candidate with the
 * same normalized name + kcal as an existing row is not stored twice.
 */
export async function saveAiRows(
  key: AiKey,
  candidates: Array<
    Pick<AiBarcodeRow, 'name' | 'brand' | 'category' | 'per100g' | 'units' | 'confidence' | 'sourceUrls' | 'note'> & {
      model?: string;
      createdBy?: string;
    }
  >
): Promise<AiBarcodeRow[]> {
  if (candidates.length === 0) return [];
  const existing = await listAiRows(key);
  const seen = new Set(existing.map((r) => `${normalizeFoodKey(r.name)}:${Math.round(r.per100g.calories)}`));
  let n = existing.reduce((max, r) => Math.max(max, Number(r.id.split('-').pop()) || 0), 0);
  const created: AiBarcodeRow[] = [];
  for (const c of candidates) {
    const dedupe = `${normalizeFoodKey(c.name)}:${Math.round(c.per100g.calories)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    n += 1;
    created.push({
      ...c,
      id: `ai-${key.idPrefix}-${n}`,
      barcode: key.barcode,
      queryKey: key.queryKey,
      confirmUserIds: [],
      trusted: false,
      trustedBy: null,
    });
  }
  if (created.length === 0) return [];

  if (supabase) {
    try {
      const { error } = await supabase.from('ai_barcode_products').upsert(created.map(toDb), { onConflict: 'id' });
      if (!error) return created;
    } catch {
      // fall through to memory
    }
  }
  for (const r of created) mem().rows.set(r.id, r);
  return created;
}

export async function getAiLookup(key: AiKey): Promise<AiLookupRecord | null> {
  const local = mem().lookups.get(key.lookupKey) ?? null;
  if (!supabase) return local;
  try {
    const { data, error } = await supabase
      .from('ai_barcode_lookups')
      .select('status, attempts, last_attempt_at')
      .eq('lookup_key', key.lookupKey)
      .maybeSingle();
    if (error || !data) return local;
    return {
      status: data.status as AiLookupStatus,
      attempts: Number(data.attempts) || 1,
      lastAttemptAt: new Date(String(data.last_attempt_at)).getTime(),
    };
  } catch {
    return local;
  }
}

export async function setAiLookup(key: AiKey, status: AiLookupStatus, note?: string): Promise<void> {
  const prev = await getAiLookup(key);
  const attempts = (prev?.attempts ?? 0) + 1;
  const rec: AiLookupRecord = { status, attempts, lastAttemptAt: Date.now() };
  if (supabase) {
    try {
      const { error } = await supabase.from('ai_barcode_lookups').upsert(
        {
          lookup_key: key.lookupKey,
          status,
          attempts,
          last_attempt_at: new Date(rec.lastAttemptAt).toISOString(),
          note: note ?? null,
        },
        { onConflict: 'lookup_key' }
      );
      if (!error) return;
    } catch {
      // fall through to memory
    }
  }
  mem().lookups.set(key.lookupKey, rec);
}

/** How long a "no data" / "error" answer is remembered before the AI is asked again. */
export const AI_NO_DATA_RETRY_MS = 14 * 24 * 60 * 60 * 1000;
export const AI_ERROR_RETRY_MS = 10 * 60 * 1000;

export function isAiLookupFresh(rec: AiLookupRecord | null, now = Date.now()): boolean {
  if (!rec) return false;
  if (rec.status === 'no_data') return now - rec.lastAttemptAt < AI_NO_DATA_RETRY_MS;
  if (rec.status === 'error') return now - rec.lastAttemptAt < AI_ERROR_RETRY_MS;
  return false;
}

export interface ConfirmResult {
  found: boolean;
  trusted: boolean;
  newlyTrusted: boolean;
  confirmations: number;
}

/**
 * Records that `actor` accepted this AI product (added it to a meal). Coach/admin -> trusted at once;
 * otherwise trusted once 3 DIFFERENT users confirmed. A newly trusted product is copied into the
 * shared catalog so text search finds it as well.
 */
export async function confirmAiBarcodeRow(
  id: string,
  actor: { id: string; role: UserRole }
): Promise<ConfirmResult> {
  const m = mem();
  let row: AiBarcodeRow | undefined = m.rows.get(id);
  let inDb = false;
  if (!row && supabase) {
    try {
      const { data, error } = await supabase.from('ai_barcode_products').select('*').eq('id', id).maybeSingle();
      if (!error && data) {
        row = toRow(data as Record<string, unknown>);
        inDb = true;
      }
    } catch {
      // not found
    }
  }
  if (!row) return { found: false, trusted: false, newlyTrusted: false, confirmations: 0 };

  const wasTrusted = row.trusted;
  const confirmUserIds = row.confirmUserIds.includes(actor.id) ? row.confirmUserIds : [...row.confirmUserIds, actor.id];
  let trusted = row.trusted;
  let trustedBy = row.trustedBy ?? null;
  if (!trusted && (actor.role === 'coach' || actor.role === 'admin')) {
    trusted = true;
    trustedBy = `coach:${actor.id}`;
  } else if (!trusted && confirmUserIds.length >= AI_TRUST_USER_CONFIRMATIONS) {
    trusted = true;
    trustedBy = `users:${AI_TRUST_USER_CONFIRMATIONS}`;
  }
  const updated: AiBarcodeRow = { ...row, confirmUserIds, trusted, trustedBy };

  if (inDb && supabase) {
    try {
      await supabase.from('ai_barcode_products').update(toDb(updated)).eq('id', id);
    } catch {
      m.rows.set(id, updated);
    }
  } else {
    m.rows.set(id, updated);
  }

  const newlyTrusted = trusted && !wasTrusted;
  if (newlyTrusted) {
    // Best effort: a failure here only means text search will not find it yet; the barcode lookup
    // still returns trusted AI rows directly.
    await upsertFoodCatalogItemsToSupabase([aiRowToCatalogItem(updated)]).catch(() => undefined);
  }
  return { found: true, trusted, newlyTrusted, confirmations: confirmUserIds.length };
}
