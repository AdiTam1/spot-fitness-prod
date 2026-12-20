import crypto from 'crypto';
import { canonicalBarcode } from '@/lib/barcode';
import { isValidMacroSet, normalizeFoodKey, normalizeFoodSearchQuery } from '@/lib/scrapers/helpers';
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
  /** 'flagged': failed the plausibility checks, waits for an admin. 'blocked': hidden from every user. */
  reviewStatus?: 'flagged' | 'blocked' | null;
  reviewReason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  createdAt?: string;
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
    reviewStatus: r.review_status === 'flagged' || r.review_status === 'blocked' ? r.review_status : null,
    reviewReason: r.review_reason ? String(r.review_reason) : null,
    reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
    reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null,
    createdAt: r.created_at ? String(r.created_at) : undefined,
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
    // Review columns are written only when a review state exists, so ordinary rows keep saving even before
    // migration 20261203_ai_product_review.sql is applied.
    ...(row.reviewStatus || row.reviewedAt
      ? {
          review_status: row.reviewStatus ?? null,
          review_reason: row.reviewReason ?? null,
          reviewed_by: row.reviewedBy ?? null,
          reviewed_at: row.reviewedAt ?? null,
        }
      : {}),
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
    ...(row.reviewStatus === 'flagged'
      ? { aiReview: 'flagged' as const, aiReviewReason: row.reviewReason || 'הערכים לא עברו בדיקת תקינות' }
      : {}),
  };
}

/**
 * All AI rows of a barcode / text (trusted and not). Blocked rows are hidden unless `includeBlocked`.
 * Never throws.
 */
export async function listAiRows(key: AiKey, opts: { includeBlocked?: boolean } = {}): Promise<AiBarcodeRow[]> {
  const rows = await listAiRowsRaw(key);
  return opts.includeBlocked ? rows : rows.filter((r) => r.reviewStatus !== 'blocked');
}

async function listAiRowsRaw(key: AiKey): Promise<AiBarcodeRow[]> {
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
      review?: { status: 'flagged'; reason: string };
    }
  >
): Promise<AiBarcodeRow[]> {
  if (candidates.length === 0) return [];
  const existing = await listAiRows(key, { includeBlocked: true });
  const seen = new Set(existing.map((r) => `${normalizeFoodKey(r.name)}:${Math.round(r.per100g.calories)}`));
  let n = existing.reduce((max, r) => Math.max(max, Number(r.id.split('-').pop()) || 0), 0);
  const created: AiBarcodeRow[] = [];
  for (const c of candidates) {
    const dedupe = `${normalizeFoodKey(c.name)}:${Math.round(c.per100g.calories)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    n += 1;
    const { review, ...plain } = c;
    created.push({
      ...plain,
      ...(review ? { reviewStatus: review.status, reviewReason: review.reason } : {}),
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
  // A product under review (or blocked) can never become trusted through user confirmations: only an admin can.
  if (row.reviewStatus) {
    return { found: true, trusted: false, newlyTrusted: false, confirmations: row.confirmUserIds.length };
  }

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


// ------------------------------------------------------------------ admin review

/** Per-100 g plausibility that an admin cannot override (physically impossible values). */
export function adminValuesAcceptable(m: MacroTargets): boolean {
  return isValidMacroSet(m) && m.protein + m.carbs + m.fat <= 115;
}

export interface FlaggedAiList {
  items: AiBarcodeRow[];
  /** True when the review columns do not exist yet (migration 20261203_ai_product_review.sql not applied). */
  setupRequired: boolean;
}

/** AI products waiting for an admin (flagged), newest first. */
export async function listFlaggedAiRows(limit = 50): Promise<FlaggedAiList> {
  const memFlagged = Array.from(mem().rows.values()).filter((r) => r.reviewStatus === 'flagged');
  if (!supabase) return { items: memFlagged.slice(0, limit), setupRequired: false };
  try {
    const { data, error } = await supabase
      .from('ai_barcode_products')
      .select('*')
      .eq('review_status', 'flagged')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      const missing = /review_status|does not exist|schema cache/i.test(String(error.message || ''));
      return { items: memFlagged.slice(0, limit), setupRequired: missing };
    }
    const dbRows = ((data || []) as Array<Record<string, unknown>>).map(toRow);
    const ids = new Set(dbRows.map((r) => r.id));
    return { items: [...dbRows, ...memFlagged.filter((r) => !ids.has(r.id))].slice(0, limit), setupRequired: false };
  } catch {
    return { items: memFlagged.slice(0, limit), setupRequired: false };
  }
}

export type AiReviewAction = 'approve' | 'edit' | 'block';
export interface AiReviewEdit {
  name?: string;
  brand?: string;
  per100g?: MacroTargets;
}
export type AiReviewResult =
  | { ok: true; row: AiBarcodeRow }
  | { ok: false; code: 'not_found' | 'not_flagged' | 'invalid_values' | 'save_failed'; message: string };

/**
 * Admin decision on a flagged AI product:
 *  - approve: the values are what the product really has (label-accurate); marks it trusted;
 *  - edit: corrected values/name are saved and the product is trusted;
 *  - block: hidden from every user for good (the row stays so the same answer is not stored again).
 * Approved / edited products are copied into the shared catalog like any trusted AI product.
 */
export async function reviewAiRow(
  id: string,
  action: AiReviewAction,
  admin: { id: string },
  edit?: AiReviewEdit,
  /** Catalog review: a trainee's fix of an AI product that was never flagged may still be applied by the admin. */
  opts?: { allowUnflagged?: boolean }
): Promise<AiReviewResult> {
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
  if (!row) return { ok: false, code: 'not_found', message: 'המוצר לא נמצא' };
  if (row.reviewStatus !== 'flagged' && !(opts?.allowUnflagged && action !== 'block')) {
    return { ok: false, code: 'not_flagged', message: 'המוצר אינו ממתין לבדיקה' };
  }

  const reviewedAt = new Date().toISOString();
  const reviewedBy = `admin:${admin.id}`;
  let updated: AiBarcodeRow;
  if (action === 'block') {
    updated = { ...row, reviewStatus: 'blocked', trusted: false, trustedBy: null, reviewedBy, reviewedAt };
  } else {
    const per100g = action === 'edit' && edit?.per100g ? edit.per100g : row.per100g;
    if (!adminValuesAcceptable(per100g)) {
      return {
        ok: false,
        code: 'invalid_values',
        message: 'הערכים בלתי אפשריים ל-100 גרם (מרכיב מעל 100, סכום מעל 115 או קלוריות מעל 950). יש לערוך אותם לפני אישור',
      };
    }
    const name = action === 'edit' && edit?.name ? edit.name : row.name;
    const brand = action === 'edit' && edit?.brand !== undefined ? edit.brand : row.brand;
    updated = {
      ...row,
      name,
      brand,
      per100g,
      // An admin checked the values against the product: no longer a guess.
      confidence: 'sourced',
      note: `${row.note ? row.note + ' · ' : ''}${action === 'edit' ? 'נערך ואומת ע״י מנהל' : 'אומת ע״י מנהל'}`.slice(0, 200),
      reviewStatus: null,
      reviewReason: null,
      reviewedBy,
      reviewedAt,
      trusted: true,
      trustedBy: reviewedBy,
    };
  }

  let saved = false;
  if (inDb && supabase) {
    try {
      const { error } = await supabase.from('ai_barcode_products').update(toDb(updated)).eq('id', id);
      saved = !error;
    } catch {
      saved = false;
    }
    if (!saved) return { ok: false, code: 'save_failed', message: 'השמירה נכשלה (האם המיגרציה 20261203 הורצה?)' };
  } else {
    m.rows.set(id, updated);
    saved = true;
  }

  if (action !== 'block') {
    await upsertFoodCatalogItemsToSupabase([aiRowToCatalogItem(updated)]).catch(() => undefined);
  }
  return { ok: true, row: updated };
}
